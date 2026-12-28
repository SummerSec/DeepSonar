import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  rebuildSchemaOnReservedSession,
} from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for the snapshot upgrade drill");

/** 取 v0.6.28（schema 80）的基线 DDL；仓库只保留单一基线，只能从发布 tag 读。 */
function schema80Sql(): string | undefined {
  const read = (): string | undefined => {
    try {
      return execFileSync("git", ["show", "v0.6.28:database/schema.sql"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    } catch { return undefined; }
  };
  const direct = read();
  if (direct) return direct;
  try {
    execFileSync("git", ["fetch", "--depth", "1", "origin", "tag", "v0.6.28"], { stdio: "ignore", timeout: 60_000 });
  } catch { return undefined; }
  return read();
}

test("#1260 非空 schema 80 库升级到最新基线后保留 Job 快照，并可直接归档", async () => {
  const schemaSql = schema80Sql();
  assert.ok(schemaSql, "必须提供 v0.6.28 的 database/schema.sql 作为 80 基线；缺失即失败");

  const adminUrl = new URL(databaseUrl);
  const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
  const databaseName = `deepsonar_upgrade80_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const targetUrl = new URL(databaseUrl);
  targetUrl.pathname = `/${databaseName}`;
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
  // max: 1：重建会占用一条保留连接，postgres.js 不允许此时再从池里取第二条（UNSAFE_TRANSACTION）。
  const legacy = (await import("postgres")).default(targetUrl.toString(), { max: 1 });
  try {
    await legacy.unsafe(schemaSql);
    const [baseline] = await legacy<{ version: number }[]>`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(baseline?.version), 80, "基线必须是 schema 80");

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const jobId = randomUUID();
    const snapshot = { model: "gpt-upgrade", credential_id: randomUUID() };
    await legacy`INSERT INTO projects (id, name) VALUES (${projectId}, ${"upgrade-80"})`;
    await legacy`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, ${"升级前任务"}, ${legacy.json({})})`;
    await legacy`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, ${"explore"}, ${"running"}, ${legacy.json({})}, ${legacy.json(snapshot as never)})`;
    const [beforeTable] = await legacy<{ n: number }[]>`
      SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'job_snapshots'`;
    assert.equal(Number(beforeTable?.n), 0, "schema 80 还没有 job_snapshots");

    // 负向对照：库里有活动 Job 时，不带 force 的重建必须被拒绝，且基线不动。
    await assert.rejects(
      rebuildSchemaOnReservedSession(() => legacy.reserve() as never, { dump: false }),
      /refusing to rebuild while \d+ job\(s\) are active/u,
      "有活动 Job 时必须拒绝重建",
    );
    const [still80] = await legacy<{ version: number }[]>`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(still80?.version), 80, "被拒绝的重建不得改变基线");
    // 按常规停机路径收尾：无活动任务后再重建（仍不带 force，不绕过前置检查）。
    await legacy`UPDATE jobs SET status = 'succeeded', finished_at = now(), lease_expires_at = NULL WHERE id = ${jobId}`;
    const result = await rebuildSchemaOnReservedSession(() => legacy.reserve() as never, { dump: false });
    assert.equal(result.applied, true, "受控重建必须实际应用");

    const [after] = await legacy<{ version: number }[]>`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(after?.version), SCHEMA_VERSION, "重建后基线应为最新 schema");
    const [kept] = await legacy<{ status: string; agent_snapshot_json: unknown }[]>`
      SELECT status, agent_snapshot_json FROM jobs WHERE id = ${jobId}`;
    assert.equal(kept?.status, "succeeded", "收尾后的 Job 状态必须保留");
    assert.deepEqual(kept?.agent_snapshot_json, snapshot, "冻结快照不得在升级中丢失或改写");

    const [{ createSqlJobLifecycleApplication }, { hashJobSnapshot }] = await Promise.all([
      import("./domains/job-lifecycle/index.js"),
      import("./domains/platform-api/tokens.js"),
    ]);
    // 重建要求没有活跃 Job；升级后再新建一条运行中任务，验证新表能在升级后的库上归档。
    const postUpgradeJobId = randomUUID();
    await legacy`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${postUpgradeJobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${legacy.json(snapshot as never)})`;
    const app = createSqlJobLifecycleApplication(legacy as never);
    await app.transitionJob(postUpgradeJobId, "failed");
    const [archived] = await legacy<{ sha256: string }[]>`SELECT sha256 FROM job_snapshots WHERE job_id = ${postUpgradeJobId}`;
    assert.equal(archived?.sha256, hashJobSnapshot(snapshot), "升级后的库必须能归档，且哈希与冻结快照一致");
  } finally {
    await legacy.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
});