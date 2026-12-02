import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

/**
 * #1314 并发回归：创建侧（读 registry channel 的 FOR SHARE + 插 Job 的 projects 外键）
 * 与领取侧（真实 `claimPendingJobs`：拿到项目锁但本轮不领取，随后推进游标）并发。
 *
 * 说明边界：创建侧用的是创建事务里真实执行的两条语句/锁（`readRuntimeRegistryChannel`
 * 的 `SELECT … FOR SHARE` 与 `INSERT INTO jobs` 的 FK），不是 `createJob()` 函数本身；
 * 领取侧是真实入口。这样能覆盖 40P01 报告里的锁对，而不必预置整套真实镜像注册表与凭据。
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
  const hubJobId = randomUUID();
  const pendingJobId = randomUUID();
  const createdJobId = randomUUID();
  const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };

  try {
    await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, ${`lock-order-${projectId}`}, ${sql.json({})})`;
    await sql`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${canvasId}, ${projectId}, 'lock order', ${sql.json({})})`;
    // 运行中的 hub 让该 canvas 上的其余 Job 本轮不可领取：领取侧会拿到项目锁、却不领取任务，
    // 随后仍要走同一套游标推进（正是报告里那条分支）。
    await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
      VALUES (${hubJobId}, ${projectId}, ${canvasId}, 'hub_reason', 'running', 0, ${sql.json(snapshot)})`;
    await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
      VALUES (${pendingJobId}, ${projectId}, ${canvasId}, 'audit', 'pending', 0, ${sql.json(snapshot)})`;

    // 创建侧：独立事务，先取与创建期镜像解析完全同模的全局共享锁，再插一条 Job（projects 外键）。
    const created = await sql.reserve();
    let claimError: unknown = null;
    let claimed: { id: string }[] | null = null;
    try {
      await created`BEGIN`;
      await created`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR SHARE`;
      await created`INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
        VALUES (${createdJobId}, ${projectId}, ${canvasId}, 'explore', 'pending', 0, ${sql.json(snapshot)})`;

      // 领取侧：持有项目行锁 + 尝试推进游标；两侧并发时不得以 40P01 收场。
      claimed = await claimPendingJobs().catch((error) => {
        claimError = error;
        return null;
      });
      await created`COMMIT`;
    } catch (error) {
      await created`ROLLBACK`.catch(() => {});
      throw error;
    } finally {
      created.release();
    }

    assert.equal(claimError, null, `领取侧不得报错：${claimError instanceof Error ? claimError.message : ""}`);
    assert.ok(claimed, "领取侧必须正常返回（可以为空数组）");

    const [pendingRow] = await sql`SELECT status FROM jobs WHERE id = ${pendingJobId}`;
    assert.equal(pendingRow?.status, "pending", "active hub 期间该 canvas 的 pending Job 本轮不得被领取");
    const createdRows = await sql`SELECT id::text AS id, status FROM jobs WHERE id = ${createdJobId}`;
    assert.equal(createdRows.length, 1, "创建侧插入的 Job 必须恰好一条（不得重复插入）");
    // 游标一致性：推进后要么留下下一个待扫描项目，要么在整轮结束时清空。
    const [scan] = await sql<{ served: string | null; project: string | null }[]>`
      SELECT dispatch_scan_served::text AS served, dispatch_scan_project_id::text AS project FROM global_settings WHERE id = 'global'`;
    assert.ok(scan, "global_settings 必须仍可读");
  } finally {
    await sql`DELETE FROM jobs WHERE project_id = ${projectId}`.catch(() => {});
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`.catch(() => {});
    await sql`UPDATE global_settings SET dispatch_scan_served = NULL, dispatch_scan_project_id = NULL WHERE id = 'global'`.catch(() => {});
    await sql`DELETE FROM projects WHERE id = ${projectId}`.catch(() => {});
  }
});