import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

/**
 * #1314 并发回归：创建侧（读 registry channel 的 FOR SHARE + 插 Job 的 projects 外键）
 * 与领取侧（真实 `claimPendingJobs`：拿到项目锁但本轮不领取，随后推进游标）并发。
 *
 * 两条独立连接 + 可观测同步点：创建侧持全局共享锁插入 Job 后**不**等待领取返回，
 * 而是先确认「领取侧已在等 global_settings 行锁」，再独立提交创建侧，最后验证领取完成
 * 且游标确实推进到本项目。这样不会出现「创建事务在 JS 里等领取、领取又在等创建锁」的自锁。
 *
 * 边界（刻意说明）：创建侧用的是创建事务里真实执行的两条语句/锁
 * （`readRuntimeRegistryChannel` 的 `SELECT … FOR SHARE` 与 `INSERT INTO jobs` 的 FK），
 * 不是 `createJob()` 函数本身；完整函数级并发需要预置真实镜像注册表与可用凭据，单列后续切片。
 */
test("#1314 创建侧持全局共享锁时，真实领取入口仍能推进游标且不退化为 40P01", async (t) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) {
    t.skip("未设置 TEST_DATABASE_URL，跳过真实 PostgreSQL 并发回归");
    return;
  }
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = databaseUrl;
  process.env.AGENT_MODE ??= "fake";
  process.env.DEEPSONAR_AUTH_REQUIRED ??= "false";

  const { sql } = await import("./db.js");
  const { claimPendingJobs } = await import("./dispatcher.js");

  const projectId = randomUUID();
  const canvasId = `lock-order-${randomUUID()}`;
  const pendingJobId = randomUUID();
  const createdJobId = randomUUID();
  const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };

  let created: Awaited<ReturnType<typeof sql.reserve>> | null = null;
  try {
    await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, ${`lock-order-${projectId}`}, ${sql.json({})})`;
    await sql`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${canvasId}, ${projectId}, 'lock order', ${sql.json({})})`;
    // 一个可正常领取的 pending Job：领取侧会先拿项目行锁、随后更新全局游标。
    await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
      VALUES (${pendingJobId}, ${projectId}, ${canvasId}, 'audit', 'pending', 0, ${sql.json(snapshot)})`;
    await sql`UPDATE global_settings SET dispatch_scan_served = NULL, dispatch_scan_project_id = NULL WHERE id = 'global'`;

    created = await sql.reserve();
    let claim: { id: string }[] | null = null;
    let claimError: unknown = null;

    await created`BEGIN`;
    // 与创建期镜像解析完全同模：持全局共享锁。
    await created`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR SHARE`;

    // 领取侧：真实入口，独立连接。
    const claimPromise = claimPendingJobs().then(
      (rows) => { claim = rows; return rows; },
      (error: unknown) => { claimError = error; return null; },
    );

    // 观测同步点：等「另一个 pid 正在等 global_settings 行锁」，再独立提交创建侧。
    let waiting = 0;
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await created<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE '%global_settings%'`;
      waiting = Number(row?.n ?? 0);
      if (waiting > 0) break;
      assert.ok(Date.now() < deadline, "领取侧必须走到推进游标并等待全局行（观测点未出现）");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // 关键时刻：领取侧已持项目行锁并等全局行，此时创建侧才插入 Job（projects 外键 FOR KEY SHARE）。
    // 锁模式仍是 FOR UPDATE 时，这里就是报告里的 40P01；修复后应当直接成功。
    await created`INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
      VALUES (${createdJobId}, ${projectId}, ${canvasId}, 'explore', 'pending', 0, ${sql.json(snapshot)})`;
    await created`COMMIT`;
    await Promise.race([
      claimPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("领取侧 10s 内未完成")), 10_000)),
    ]);

    assert.equal(claimError, null, `领取侧不得报错：${claimError instanceof Error ? claimError.message : ""}`);
    assert.ok(claim, "领取侧必须正常返回（本轮不领取该项目的 Job）");

    const [pendingRow] = await sql`SELECT status FROM jobs WHERE id = ${pendingJobId}`;
    assert.equal(pendingRow?.status, "claimed", "并发期间领取侧必须正常领到该 Job（不得因锁失败而跳过）");
    const [attemptCount] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM job_attempts WHERE job_id = ${pendingJobId}`;
    assert.equal(Number(attemptCount?.n ?? 0), 1, "领取成功后必须只生成一个 Attempt");
    const createdRows = await sql`SELECT id::text AS id FROM jobs WHERE id = ${createdJobId}`;
    assert.equal(createdRows.length, 1, "创建侧插入的 Job 必须恰好一条（不得重复插入）");
    // 游标必须真的被这次扫描推进到本项目，而不是「全局行还在」这类空洞断言。
    const [scan] = await sql<{ served: string | null; project: string | null }[]>`
      SELECT dispatch_scan_served::text AS served, dispatch_scan_project_id::text AS project
        FROM global_settings WHERE id = 'global'`;
    assert.equal(scan?.project, projectId, "游标必须推进到本轮扫描的项目");
  } catch (error) {
    if (created) await created`ROLLBACK`.catch(() => {});
    throw error;
  } finally {
    created?.release();
    await sql`DELETE FROM jobs WHERE project_id = ${projectId}`.catch(() => {});
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`.catch(() => {});
    await sql`UPDATE global_settings SET dispatch_scan_served = NULL, dispatch_scan_project_id = NULL WHERE id = 'global'`.catch(() => {});
    // 仓库守卫：集成测试不得硬删 projects（audit_logs 可能引用），走统一 teardown。
    await deleteProjectsLeavingAuditShells(sql, [projectId]).catch(() => {});
  }
});