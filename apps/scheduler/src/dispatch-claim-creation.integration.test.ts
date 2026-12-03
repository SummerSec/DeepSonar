import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (testDatabaseUrl) {
  // #1431 验收一：真实建单（持 global_settings 共享锁 + 项目外键 FOR KEY SHARE）与真实领取
  //（项目行 FOR NO KEY UPDATE SKIP LOCKED，成功领取要写回全局服务序号）并发时不产生 40P01。
  // 有界放行后断言：本轮确实被阻塞过、领取完成、本项目 dispatch_last_served 落在
  // (本轮前序号, 本轮后序号] 区间内且该序号独占、每个被领取 Job 恰好一个 Attempt。
  // 注意不能假设「全库只 +1」：同一隔离库里其它可领取项目也会各写一个序号。
  test("#1431 建单持全局共享锁时成功领取仍完成，本项目拿到本轮新分配的序号", { timeout: 120_000 }, async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("./db.js");
    const { claimPendingJobs } = await import("./dispatcher.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `claim-creation-${randomUUID()}`;
    const credentialId = randomUUID();
    const snapshot = {
      agent_cli: "claude-code",
      credential_provider: "anthropic",
      credential_id: credentialId,
      model: "claim-creation-test-model",
    };
    const rulesBefore = await sql`SELECT rules_json FROM global_settings WHERE id = 'global'`;
    const originalRules = rulesBefore[0]?.rules_json ?? {};
    const jobIds: string[] = [];
    let creator: Awaited<ReturnType<typeof sql.reserve>> | undefined;
    let creatorOpen = false;

    const insertJob = async (): Promise<string> => {
      const id = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
        VALUES (${id}, ${projectId}, ${canvasId}, 'audit', 'pending', 0, ${sql.json(snapshot as never)})`;
      jobIds.push(id);
      return id;
    };

    try {
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, ${`claim-creation-${projectId.slice(0, 8)}`})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, '并发建单', '{}'::jsonb)`;
      await sql`UPDATE global_settings SET rules_json = ${sql.json({
        maxGlobalJobs: 4, maxJobsPerProject: 4, maxConcurrentProvisioning: 4,
        maxConcurrentByAgentCli: { "claude-code": 4 },
      } as never)}, updated_at = now() WHERE id = 'global'`;

      const pendingId = await insertJob();
      const before = await sql`SELECT dispatch_service_sequence::text AS seq, COALESCE(p.dispatch_last_served, 0)::text AS served
        FROM global_settings g, projects p WHERE g.id = 'global' AND p.id = ${projectId}`;
      const sequenceBefore = Number(before[0]?.seq ?? 0);
      const servedBefore = Number(before[0]?.served ?? 0);
      assert.ok(Number.isFinite(sequenceBefore), "全局服务序号必须可读");
      assert.ok(Number.isFinite(servedBefore), "该项目的 dispatch_last_served 必须可读");

      // 真实建单侧：独立连接 BEGIN → 取 global_settings 共享锁（真实建单解析运行镜像时持此锁）
      // → 插入 Job（项目外键 FOR KEY SHARE），保持未提交以与领取争用。
      creator = await sql.reserve();
      await creator`BEGIN`;
      creatorOpen = true;
      await creator`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR SHARE`;
      const creatorPid = Number((await creator`SELECT pg_backend_pid() AS pid`)[0]?.pid ?? 0);
      const concurrentId = randomUUID();
      await creator`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
        VALUES (${concurrentId}, ${projectId}, ${canvasId}, 'audit', 'pending', 0,
          ${creator.json(snapshot as never)})`;
      jobIds.push(concurrentId);

      // 领取不 await：成功领取必须在项目锁与全局序号写回处排队，等建单侧放行。
      const claimPromise = claimPendingJobs();
      let claimedRows: Awaited<ReturnType<typeof claimPendingJobs>> | undefined;
      let claimError: unknown;
      const settled = claimPromise.then((rows) => { claimedRows = rows; }, (error) => { claimError = error; });

      // 可观测点：本轮领取线程确实被本连接阻塞（wait_event_type='Lock'）。
      let blockedByUs = 0;
      for (let attempt = 0; attempt < 100 && blockedByUs === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const blocked = await sql`SELECT count(*)::int AS n FROM pg_stat_activity a
          WHERE a.pid <> pg_backend_pid() AND a.wait_event_type = 'Lock'
            AND pg_blocking_pids(a.pid) @> ARRAY[${creatorPid}]::int[]`;
        blockedByUs = Number(blocked[0]?.n ?? 0);
      }

      // 有界放行：提交建单，领取随后完成。
      await creator`COMMIT`;
      creatorOpen = false;
      creator.release();
      creator = undefined;
      await Promise.race([
        settled,
        new Promise((_, reject) => setTimeout(() => reject(new Error("放行后领取仍未在 15s 内完成")), 15_000)),
      ]);

      assert.equal(claimError, undefined, `领取不得报错：${String(claimError)}`);
      const claimedIds = (claimedRows ?? []).map((row) => String(row.id));
      // 领取的候选查询可能在放行后才执行，所以并发那条「本轮可能也可见」；这里断言的是
      // 与放行时机无关的不变量，而不是把某一种时序当成唯一正确结果。
      assert.ok(claimedIds.includes(pendingId), "已提交的那条必须被本轮领取");
      for (const id of claimedIds) {
        const rows = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${id}`;
        assert.equal(Number(rows[0]?.n ?? 0), 1, `被领取的 Job ${id} 必须恰好一个 Attempt`);
      }
      const concurrentAttempts = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${concurrentId}`;
      const concurrentClaimed = claimedIds.includes(concurrentId);
      assert.equal(Number(concurrentAttempts[0]?.n ?? 0), concurrentClaimed ? 1 : 0,
        "并发建单的 Job 只有在同一轮被领取时才允许有 Attempt（且仍只一个）");

      const after = await sql`SELECT dispatch_service_sequence::text AS seq, p.dispatch_last_served::text AS served
        FROM global_settings g, projects p WHERE g.id = 'global' AND p.id = ${projectId}`;
      const sequenceAfter = Number(after[0]?.seq ?? 0);
      const servedAfter = Number(after[0]?.served ?? 0);
      // 同一隔离库里可能还有别的可领取项目，一轮扫描会为每个项目各写一个序号，
      // 所以「全局 +1」不是环境无关的事实。这里断言的是本项目确实被写入本轮序号：
      assert.ok(sequenceAfter > sequenceBefore, "成功领取必须推进全局服务序号");
      assert.ok(servedAfter > servedBefore, "该项目的 dispatch_last_served 必须前进一步");
      assert.ok(sequenceBefore < servedAfter && servedAfter <= sequenceAfter,
        "该项目的 dispatch_last_served 必须落在本轮新分配的序号区间 (前, 后] 内，而不是某个无人占用的旧序号");
      const holders = await sql`SELECT count(*)::int AS n FROM projects WHERE dispatch_last_served = ${servedAfter}::bigint`;
      assert.equal(Number(holders[0]?.n ?? 0), 1, "本轮序号只应归属一个项目，本项目拿到的必须是独占序号");
      assert.ok(blockedByUs >= 1, "本轮领取必须真的被建单连接阻塞过，而不是被跳过");
    } finally {
      if (creatorOpen && creator) await creator`ROLLBACK`.catch(() => undefined);
      creator?.release();
      if (jobIds.length) await sql`DELETE FROM jobs WHERE id = ANY(${jobIds}::uuid[])`.catch(() => undefined);
      await sql`UPDATE global_settings SET rules_json = ${sql.json(originalRules as never)}, updated_at = now() WHERE id = 'global'`.catch(() => undefined);
      await deleteProjectsLeavingAuditShells(sql as never, [projectId]).catch(() => undefined);
      await sql.end({ timeout: 5 });
    }
  });
} else {
  test("dispatch claim against concurrent creation (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
}
