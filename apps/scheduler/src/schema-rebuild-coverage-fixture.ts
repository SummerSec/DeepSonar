import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { MIGRATE_LOCK_ID, runMigrations, type MigrationConnection } from "./migration-runner.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";

const V89_BASELINE_COMMIT = "af9fd67db806589623751a07cb3e210acea7fb5c";

/**
 * #1579：从主线真实 v89 基线（af9fd67d）构建非空库，演练受控全量重建至 v90，
 * 验证历史项目/画布/Job/Fact/Finding 数据保真，且新建 canvas_coverage_items 表及约束与索引可用。
 */
export async function runCoverageSchema89To90RebuildFixture(databaseUrl: string): Promise<void> {
  const baseline89 = execFileSync("git", ["show", `${V89_BASELINE_COMMIT}:database/schema.sql`], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";
  adminUrl.search = "";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const dbName = `deepsonar_v89_v90_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const targetUrl = new URL(databaseUrl);
  targetUrl.pathname = `/${dbName}`;
  targetUrl.search = "";
  const db = postgres(targetUrl.toString(), { max: 1 });

  try {
    await db.unsafe(baseline89);
    const [beforeMeta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(beforeMeta?.version), 89, "基线提交必须是 schema v89");
    const [beforeTable] = await db`SELECT to_regclass('public.canvas_coverage_items') AS reg`;
    assert.equal(beforeTable?.reg ?? null, null, "v89 基线不得预先存在 canvas_coverage_items");

    const projectId = randomUUID();
    const canvasId = `v89-canvas-${randomUUID().slice(0, 8)}`;
    const jobId = randomUUID();
    const rootNodeId = randomUUID();
    const factNodeId = randomUUID();
    const findingNodeId = randomUUID();
    const findingId = randomUUID();
    const frozenSnapshot = { name: "explore", kind: "role", frozen_baseline: "v89" };

    await db`
      INSERT INTO projects (id, name, config_json)
      VALUES (${projectId}, 'v89 non-empty rebuild project', ${db.json({ rules: { hubEnabled: true } })})`;
    await db`
      INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${canvasId}, ${projectId}, 'v89 historical canvas', ${db.json({ content: "v89 audit intent" })})`;
    await db`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'succeeded', ${db.json(frozenSnapshot)})`;
    await db`
      INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status)
      VALUES (${rootNodeId}, ${canvasId}, NULL, 'root', 'v89 root', ${db.json({})}, 'active')`;
    await db`
      INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
      VALUES (
        ${factNodeId}, ${canvasId}, ${jobId}, 'fact', 'v89 verified fact',
        ${db.json({ description: "preserved across v89->v90 rebuild" })}, 'open', 'verified'
      )`;
    await db`
      INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status)
      VALUES (${findingNodeId}, ${canvasId}, ${jobId}, 'finding', 'v89 historical finding', ${db.json({ severity: "high" })}, 'open')`;
    await db`
      INSERT INTO findings (id, project_id, job_id, node_id, title, severity, fingerprint, verify_status)
      VALUES (${findingId}, ${projectId}, ${jobId}, ${findingNodeId}, 'v89 historical finding', 'high', 'fp-v89-rebuild', 'confirmed')`;

    const result = await rebuildSchemaOnReservedSession(
      () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
      { mode: "apply", dump: false, terminateScheduler: false },
    );
    assert.equal(result.plan.currentVersion, 89);
    assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
    assert.equal(result.applied, true);
    const coveragePlan = result.plan.tables.find((table) => table.table === "canvas_coverage_items");
    assert.equal(coveragePlan?.action, "new-empty");

    const reserved = await db.reserve();
    await reserved`SELECT pg_advisory_lock(${MIGRATE_LOCK_ID})`;
    try {
      await runMigrations(reserved as unknown as MigrationConnection);
    } finally {
      await reserved`SELECT pg_advisory_unlock(${MIGRATE_LOCK_ID})`.catch(() => { /* best-effort: test fixture unlock */ });
      reserved.release();
    }

    const [afterMeta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(afterMeta?.version), SCHEMA_VERSION);

    // 验证 v89 非空历史数据与冻结快照全部无损保留
    const [preservedProject] = await db`SELECT name FROM projects WHERE id = ${projectId}`;
    assert.equal(preservedProject?.name, "v89 non-empty rebuild project");
    const [preservedCanvas] = await db`SELECT title, target_json FROM canvases WHERE id = ${canvasId}`;
    assert.equal(preservedCanvas?.title, "v89 historical canvas");
    assert.deepEqual(preservedCanvas?.target_json, { content: "v89 audit intent" });
    const [preservedJob] = await db`SELECT status, agent_snapshot_json FROM jobs WHERE id = ${jobId}`;
    assert.equal(preservedJob?.status, "succeeded");
    assert.deepEqual(preservedJob?.agent_snapshot_json, frozenSnapshot);
    const [preservedFact] = await db`SELECT title, verification_status FROM canvas_nodes WHERE id = ${factNodeId}`;
    assert.equal(preservedFact?.title, "v89 verified fact");
    assert.equal(preservedFact?.verification_status, "verified");
    const [preservedFinding] = await db`SELECT title, verify_status FROM findings WHERE id = ${findingId}`;
    assert.equal(preservedFinding?.title, "v89 historical finding");
    assert.equal(preservedFinding?.verify_status, "confirmed");

    // 验证重建后的 canvas_coverage_items 可引用历史实体，且唯一键、状态 CHECK 与 FK 索引齐全
    await db`
      INSERT INTO canvas_coverage_items (
        project_id, canvas_id, item_key, surface_kind, title, status, source_job_id, last_job_id, evidence_fact_id
      ) VALUES (
        ${projectId}, ${canvasId}, 'POST /api/v89-preserved', 'endpoint', 'Preserved endpoint',
        'tested', ${jobId}, ${jobId}, ${factNodeId}
      )`;
    const [coverageRow] = await db`
      SELECT item_key, status, source_job_id::text, last_job_id::text, evidence_fact_id::text
      FROM canvas_coverage_items
      WHERE canvas_id = ${canvasId}`;
    assert.deepEqual(coverageRow, {
      item_key: "POST /api/v89-preserved",
      status: "tested",
      source_job_id: jobId,
      last_job_id: jobId,
      evidence_fact_id: factNodeId,
    });

    await assert.rejects(
      () =>
        db`
          INSERT INTO canvas_coverage_items (project_id, canvas_id, item_key, surface_kind, status)
          VALUES (${projectId}, ${canvasId}, 'POST /api/v89-preserved', 'endpoint', 'untested')`,
      (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "23505"),
    );
    await assert.rejects(
      () =>
        db`
          INSERT INTO canvas_coverage_items (project_id, canvas_id, item_key, surface_kind, status)
          VALUES (${projectId}, ${canvasId}, 'GET /api/bad-status', 'endpoint', 'invalid_status')`,
      (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "23514"),
    );

    const indexes = await db<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'canvas_coverage_items'`;
    const indexSet = new Set(indexes.map((row) => row.indexname));
    for (const expectedIndex of [
      "canvas_coverage_items_canvas_status_idx",
      "canvas_coverage_items_project_idx",
      "canvas_coverage_items_evidence_fact_idx",
      "canvas_coverage_items_source_job_idx",
      "canvas_coverage_items_last_job_idx",
    ]) {
      assert.ok(indexSet.has(expectedIndex), `missing index ${expectedIndex}`);
    }
  } finally {
    await db.end({ timeout: 5 }).catch(() => { /* best-effort: test fixture db close */ });
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => { /* best-effort: test fixture db cleanup */ });
    await admin.end({ timeout: 5 }).catch(() => { /* best-effort: test fixture admin close */ });
  }
}
