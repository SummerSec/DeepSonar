import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("dispatch claim against concurrent creation (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  // #1431 验收一：建单（项目外键 FOR KEY SHARE）与真实领取（项目行 FOR NO KEY UPDATE SKIP LOCKED）
  // 并发时不产生 40P01，领取照常成功，被领取 Job 恰好一个 Attempt，游标前进。
  test("#1431 成功领取与并发建单同时发生：两边都完成且只建一个 Attempt", { timeout: 120_000 }, async () => {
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
    const claimed: Array<{ id: string }> = [];
    let creator: Awaited<ReturnType<typeof sql.reserve>> | undefined;

    const insertJob = async (status = "pending"): Promise<string> => {
      const id = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
        VALUES (${id}, ${projectId}, ${canvasId}, 'audit', ${status}, 0, ${sql.json(snapshot as never)})`;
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
      const before = await sql`SELECT COALESCE(dispatch_last_served, 0)::int AS served FROM projects WHERE id = ${projectId}`;
      const servedBefore = Number(before[0]?.served ?? 0);

      // 并发建单：在同一项目内开启独立事务并插入 Job，持有项目行的 FOR KEY SHARE 外键锁。
      creator = await sql.reserve();
      await creator`BEGIN`;
      const concurrentId = randomUUID();
      await creator`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
        VALUES (${concurrentId}, ${projectId}, ${canvasId}, 'audit', 'pending', 0,
          ${creator.json(snapshot as never)})`;
      jobIds.push(concurrentId);

      // 建单事务尚未提交时，真实领取入口必须照常成功（FOR NO KEY UPDATE 与 FOR KEY SHARE 兼容）。
      const claimedRows = await claimPendingJobs();
      claimed.push(...claimedRows.map((row) => ({ id: String(row.id) })));

      await creator`COMMIT`;
      creator.release();
      creator = undefined;

      assert.deepEqual(claimed.map((row) => row.id), [pendingId],
        "建单未提交时只能领到已提交的那条：并发 Job 对本轮领取不可见");
      const attempts = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${pendingId}`;
      assert.equal(Number(attempts[0]?.n ?? 0), 1, "被领取的 Job 必须恰好一个 Attempt");
      const concurrentAttempts = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${concurrentId}`;
      assert.equal(Number(concurrentAttempts[0]?.n ?? 0), 0, "并发建单的 Job 本轮不得被领取");
      const after = await sql`SELECT COALESCE(dispatch_last_served, 0)::int AS served FROM projects WHERE id = ${projectId}`;
      assert.ok(Number(after[0]?.served ?? 0) > servedBefore, "成功领取必须让该项目的 dispatch_last_served 前进一步");
      const statuses = await sql`SELECT id, status FROM jobs WHERE id = ANY(${[pendingId, concurrentId]}::uuid[]) ORDER BY id`;
      assert.deepEqual(statuses.map((row) => String(row.status)).sort(), ["claimed", "pending"],
        "一条被领取、一条保持 pending，两边都完成且不互相判死");
    } finally {
      creator?.release();
      await sql`UPDATE global_settings SET rules_json = ${sql.json(originalRules as never)}, updated_at = now() WHERE id = 'global'`.catch(() => undefined);
      if (jobIds.length) await sql`DELETE FROM jobs WHERE id = ANY(${jobIds}::uuid[])`.catch(() => undefined);
      await deleteProjectsLeavingAuditShells(sql as never, [projectId]).catch(() => undefined);
      await sql.end({ timeout: 5 });
    }
  });
}
