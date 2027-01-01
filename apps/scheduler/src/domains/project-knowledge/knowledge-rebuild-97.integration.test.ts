import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import postgres from "postgres";
import type { Actor } from "../../auth.js";
import { LocalBlobStore, setSharedAssetBlobStoreForTests, sharedAssetBlobUri } from "../../blob-store/index.js";
import { SCHEMA_FILE, type MigrationConnection } from "../../migration-runner.js";
import { restoreFindingSourceBackup } from "../../schema-rebuild-finding-fixture.js";
import { rebuildSchemaOnReservedSession } from "../../schema-rebuild.js";
import { SCHEMA_VERSION } from "../../schema-version.js";
import { readClassification } from "../shared-assets/classification.js";
import { ASSET_RULE_REVISION } from "../shared-assets/recognition.js";
import { registerProjectKnowledgeRoutes } from "./routes.js";

const V97_COMMIT = "23c2d47563003b26cb41a0f5defe84a8c35cc000";
const REPO_ROOT = resolve(dirname(SCHEMA_FILE), "..");

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required for the v97→v98 rebuild integration test");
}

const HISTORY_TABLES = [
  ["projects", 1],
  ["canvases", 1],
  ["jobs", 1],
  ["job_attempts", 1],
  ["shared_asset_blobs", 3],
  ["shared_assets", 1],
  ["shared_asset_versions", 1],
  ["shared_asset_project_policies", 1],
  ["shared_asset_version_classifications", 1],
  ["shared_asset_uploads", 1],
  ["job_shared_asset_versions", 1],
  ["task_reports", 1],
  ["report_asset_citations", 1],
  ["canvas_nodes", 1],
  ["human_messages", 1],
  ["human_message_attachments", 1],
  ["project_knowledge_items", 2],
  ["project_knowledge_versions", 2],
  ["project_knowledge_usages", 1],
  ["project_knowledge_search_hits", 1],
] as const;

type SqlClient = ReturnType<typeof postgres>;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function sha256Hex(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function loadPinnedV97SchemaSql(): string {
  return execFileSync("git", ["show", `${V97_COMMIT}:database/schema.sql`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

async function createDatabase(admin: SqlClient, suffix: string): Promise<{ name: string; url: URL }> {
  const name = `deepsonar_kb_rebuild97_${process.pid}_${Date.now()}_${suffix}_${randomUUID().slice(0, 6)}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(databaseUrl!);
  url.pathname = `/${name}`;
  url.search = "";
  return { name, url };
}

async function captureHistory(db: SqlClient): Promise<Record<string, unknown[]>> {
  const snapshot: Record<string, unknown[]> = {};
  for (const [table, expectedCount] of HISTORY_TABLES) {
    const rows = await db`SELECT to_jsonb(t) AS row FROM ${db(table)} t ORDER BY to_jsonb(t)::text`;
    assert.equal(rows.length, expectedCount, `${table} 应保留 ${expectedCount} 条历史记录`);
    snapshot[table] = rows.map((entry) => entry.row);
  }
  return snapshot;
}

test(`schema 97 (${V97_COMMIT.slice(0, 8)}) → ${SCHEMA_VERSION} 非空基线受控重建、独立备份恢复并验证新人工评价表`, async () => {
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";
  adminUrl.search = "";
  const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
  const target = await createDatabase(admin, "target");
  const db = postgres(target.url.toString(), { max: 2, onnotice: () => {} });
  let backup: { name: string; url: URL } | undefined;
  const workDir = await mkdtemp(join(tmpdir(), "deepsonar-kb-rebuild97-"));
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const app = Fastify();

  try {
    // 1. 固定本 PR 合入前的主线基线 23c2d475（schema v97）建库。
    // database/schema.sql 含显式 BEGIN/COMMIT，连接池 max > 1 时必须通过保留单连接执行。
    const bootstrap = await db.reserve();
    try {
      await bootstrap.unsafe(loadPinnedV97SchemaSql());
    } finally {
      bootstrap.release();
    }
    const [v97Meta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(v97Meta?.version), 97, "起点基线必须为 schema 97");
    const [v97Check] = await db`
      SELECT
        to_regclass('public.shared_asset_version_classifications')::text AS classifications,
        to_regclass('public.shared_asset_uploads')::text AS uploads,
        to_regclass('public.project_knowledge_human_reviews')::text AS human_reviews`;
    assert.equal(v97Check?.classifications, "shared_asset_version_classifications");
    assert.equal(v97Check?.uploads, "shared_asset_uploads");
    assert.equal(v97Check?.human_reviews, null, "v97 基线不得预先存在 project_knowledge_human_reviews");

    // 2. 写入非空 v97 历史数据：共享资产分类与上传预留、报告原件引用与消息附件、项目知识/使用/命中记录。
    const projectId = randomUUID();
    const canvasId = `v97-rebuild-${randomUUID()}`;
    const jobId = randomUUID();
    const attemptId = randomUUID();
    const assetId = randomUUID();
    const assetVersionId = randomUUID();
    const uploadId = randomUUID();
    const reportId = randomUUID();
    const humanNodeId = randomUUID();
    const messageId = randomUUID();
    const memoryItemId = randomUUID();
    const memoryVersionId = randomUUID();
    const skillItemId = randomUUID();
    const skillVersionId = randomUUID();

    const assetBytes = Buffer.from(JSON.stringify({
      openapi: "3.1.0",
      info: { title: "v97-baseline-api", version: "1.0.0" },
      paths: { "/health": { get: {} } },
    }), "utf8");
    const assetSha = sha256Hex(assetBytes);
    const assetBlobUri = sharedAssetBlobUri(assetSha);
    const assetMountPath = "/workspace/.deepsonar/shared/project/v97/openapi.json";
    const inboxPath = `/workspace/.deepsonar/inbox/${messageId}/openapi.json`;

    const memoryCandidate = {
      kind: "memory",
      logical_key: "v97-memory-auth",
      title: "v97 历史鉴权记忆",
      keywords: ["auth", "v97"],
      content: "v97 鉴权记忆正文",
    };
    const memoryBytes = Buffer.from(JSON.stringify(memoryCandidate), "utf8");
    const memorySha = sha256Hex(memoryBytes);
    const memoryBlobUri = sharedAssetBlobUri(memorySha);

    const skillCandidate = {
      kind: "skill",
      logical_key: "v97-skill-openapi",
      title: "v97 历史接口排查技巧",
      keywords: ["openapi", "v97"],
      content: "v97 接口排查正文",
    };
    const skillBytes = Buffer.from(JSON.stringify(skillCandidate), "utf8");
    const skillSha = sha256Hex(skillBytes);
    const skillBlobUri = sharedAssetBlobUri(skillSha);
    const searchQuerySha = sha256Hex("v97-auth-query");

    const store = new LocalBlobStore(workDir);
    await store.put(assetBlobUri, assetBytes, { contentType: "application/json" });
    await store.put(memoryBlobUri, memoryBytes, { contentType: "application/json" });
    await store.put(skillBlobUri, skillBytes, { contentType: "application/json" });
    setSharedAssetBlobStoreForTests(store);

    await db`INSERT INTO projects (id, name) VALUES (${projectId}, 'v97 非空重建回归项目')`;
    await db`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'v97 历史复查画布')`;
    await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, finished_at)
      VALUES (
        ${jobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded',
        ${db.json({ shared_assets: [{ version_id: assetVersionId, content_sha256: assetSha, mount_path: assetMountPath }] })},
        now(), now()
      )`;
    await db`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, session_id, started_at, finished_at)
      VALUES (${attemptId}, ${jobId}, 1, 'succeeded', 'terminal', ${`session-${jobId}`}, now(), now())`;

    await db`INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri) VALUES
      (${assetSha}, ${assetBytes.byteLength}, 'application/json', ${assetBlobUri}),
      (${memorySha}, ${memoryBytes.byteLength}, 'application/json', ${memoryBlobUri}),
      (${skillSha}, ${skillBytes.byteLength}, 'application/json', ${skillBlobUri})`;

    await db`INSERT INTO shared_assets (id, scope_type, project_id, logical_key, origin, status, current_version)
      VALUES (${assetId}, 'project', ${projectId}, 'v97/openapi.json', 'human', 'active', 1)`;
    await db`INSERT INTO shared_asset_versions (id, asset_id, version, content_sha256, bytes, content_type, origin)
      VALUES (${assetVersionId}, ${assetId}, 1, ${assetSha}, ${assetBytes.byteLength}, 'application/json', 'human')`;
    await db`INSERT INTO shared_asset_project_policies (project_id, platform_enabled, revision)
      VALUES (${projectId}, false, 4)`;

    const observations = {
      format: "json" as const,
      evidence: "openapi" as const,
      domains: [] as const,
      kinds: ["api"] as const,
      platforms: [] as const,
    };
    const corrections = {
      domains: { add: ["web" as const], remove: [] as const },
      kinds: { add: ["api" as const], remove: [] as const },
    };
    const effective = {
      domains: ["web"] as const,
      kinds: ["api"] as const,
      platforms: [] as const,
      suggestions: { domains: [] as const, kinds: [] as const, platforms: [] as const },
    };
    await db`INSERT INTO shared_asset_version_classifications (
        version_id, rule_revision, revision, observations_json, corrections_json, effective_json
      ) VALUES (
        ${assetVersionId}, ${ASSET_RULE_REVISION}, 2,
        ${db.json(observations)}, ${db.json(corrections)}, ${db.json(effective)}
      )`;
    await db`INSERT INTO shared_asset_uploads (id, quota_scope, content_sha256, bytes, expires_at)
      VALUES (${uploadId}, ${`project:${projectId}`}, ${assetSha}, ${assetBytes.byteLength}, '2027-01-01T00:00:00.000Z'::timestamptz)`;

    await db`INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
      VALUES (${jobId}, ${assetVersionId}, ${assetMountPath}, ${assetSha})`;
    await db`INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json)
      VALUES (${reportId}, ${canvasId}, ${projectId}, 1, 'succeeded', 'test://v97-report', ${assetSha}, ${db.json({ asset_citations_recorded: true })})`;
    await db`INSERT INTO report_asset_citations (
        task_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position
      ) VALUES (
        ${reportId}, 'technical_context', ${assetVersionId}, 'project', 1,
        'v97/openapi.json', ${assetSha}, ${assetBytes.byteLength}, 0
      )`;
    await db`INSERT INTO canvas_nodes (id, canvas_id, node_type, title)
      VALUES (${humanNodeId}, ${canvasId}, 'human', 'v97 历史消息节点')`;
    await db`INSERT INTO human_messages (id, canvas_id, human_node_id, target_kind, target_job_id, body, delivery_status)
      VALUES (${messageId}, ${canvasId}, ${humanNodeId}, 'job', ${jobId}, '复查 v97 共享资产原件引用', 'planned')`;
    await db`INSERT INTO human_message_attachments (message_id, version_id, filename, workspace_path, content_sha256, bytes)
      VALUES (${messageId}, ${assetVersionId}, 'openapi.json', ${inboxPath}, ${assetSha}, ${assetBytes.byteLength})`;

    await db`INSERT INTO project_knowledge_items (id, project_id, kind, logical_key, title, keywords_json, status) VALUES
      (${memoryItemId}, ${projectId}, 'memory', 'v97-memory-auth', 'v97 历史鉴权记忆', ${db.json(["auth", "v97"])}, 'draft'),
      (${skillItemId}, ${projectId}, 'skill', 'v97-skill-openapi', 'v97 历史接口排查技巧', ${db.json(["openapi", "v97"])}, 'draft')`;
    await db`INSERT INTO project_knowledge_versions (
        id, project_id, item_id, version, content_sha256, creator_job_id, creator_attempt_id,
        created_by_type, sources_json, governance_hash
      ) VALUES
      (${memoryVersionId}, ${projectId}, ${memoryItemId}, 1, ${memorySha}, ${jobId}, ${attemptId}, 'job', ${db.json([])}, ${memorySha}),
      (${skillVersionId}, ${projectId}, ${skillItemId}, 1, ${skillSha}, ${jobId}, ${attemptId}, 'job', ${db.json([])}, ${skillSha})`;
    await db`UPDATE project_knowledge_items SET status = 'active', active_version_id = ${memoryVersionId} WHERE id = ${memoryItemId}`;
    await db`UPDATE project_knowledge_items SET status = 'active', active_version_id = ${skillVersionId} WHERE id = ${skillItemId}`;
    await db`INSERT INTO project_knowledge_usages (
        project_id, job_id, attempt_id, selector, content_sha256, owner_project_id, version_id, feedback_json
      ) VALUES (
        ${projectId}, ${jobId}, ${attemptId}, 'project-memory:v97-memory-auth@1', ${memorySha},
        ${projectId}, ${memoryVersionId},
        ${db.json({ outcome: "success", adopted: true, evidence_refs: ["fact-v97-1"], reason: "v97 历史成功采纳" })}
      )`;
    await db`INSERT INTO project_knowledge_search_hits (
        project_id, owner_project_id, job_id, attempt_id, item_id, version_id, version, kind, page_offset, ordinal, query_sha256
      ) VALUES (
        ${projectId}, ${projectId}, ${jobId}, ${attemptId}, ${memoryItemId}, ${memoryVersionId}, 1, 'memory', 0, 0, ${searchQuerySha}
      )`;

    const history = await captureHistory(db);
    const expectedPostRebuildHistory = {
      ...history,
      jobs: history.jobs.map((row) => ({
        ...(row as Record<string, unknown>),
        runtime_image_version_id: null,
        skill_observability_meta_json: {
          authorized: false,
          project_skill_count: 0,
          external_module_count: 0,
        },
      })),
      shared_asset_blobs: history.shared_asset_blobs.map(row => ({ ...(row as Record<string, unknown>), gc_pending: false })),
      shared_assets: history.shared_assets.map((row) => ({
        review_hold: false,
        ...(row as Record<string, unknown>),
        lifecycle: "project_reusable",
        source_canvas_id: null,
        artifact_role: "other",
        domain_tags_json: [],
        restored_at: null,
      })),
      shared_asset_project_policies: history.shared_asset_project_policies.map((row) => ({
        purge_enabled: false,
        ...(row as Record<string, unknown>),
        retention_enabled: true,
        retention_days: 90,
        canvas_artifact_retention_days: 7,
        archived_purge_days: 30,
        retention_action: "archive",
      })),
      shared_asset_version_classifications: history.shared_asset_version_classifications.map((row) => {
        const { corrections_json: _dropped, ...rest } = row as Record<string, unknown>;
        return { ...rest, source: "auto", manual_override_json: null };
      }),
      task_reports: history.task_reports.map((row) => ({
        ...(row as Record<string, unknown>),
        openui_uri: null,
        openui_sha256: null,
      })),
    };

    // 3. 只读 plan：确认 v97 → v99 新增知识人工评审与项目目标驱动表、精确退役旧手工自动化三表，不改历史。
    process.env.DATABASE_URL = target.url.toString();
    const reserve = () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>;
    const preview = await rebuildSchemaOnReservedSession(reserve, { mode: "plan", terminateScheduler: false });
    assert.equal(preview.applied, false);
    assert.equal(preview.plan.currentVersion, 97);
    assert.equal(preview.plan.targetVersion, SCHEMA_VERSION);
    assert.equal(preview.plan.alreadyCurrent, false);
    assert.deepEqual(preview.plan.droppedTables, [
      "project_automation_events",
      "project_automation_receipts",
      "project_automation_rules",
    ]);
    assert.deepEqual(preview.plan.newTables, [
      "shared_asset_cas_idle",
      "shared_asset_usages",
      "shared_asset_frozen_catalogs",
      "runtime_image_tool_usage_runs",
      "runtime_image_tool_usages",
      "runtime_image_tool_requests",
      "runtime_image_tool_request_votes",
      "project_knowledge_human_access",
      "project_knowledge_human_reviews",
      "project_goal_rounds",
      "project_goal_revisions",
      "project_autodispatch_decisions",
      "project_goal_messages",
    ]);
    assert.deepEqual(await captureHistory(db), history, "plan 预览不得改写 v97 历史记录");
    const [afterPlan] = await db`SELECT to_regclass('public.project_knowledge_human_reviews')::text AS human_reviews`;
    assert.equal(afterPlan?.human_reviews, null);

    // 4. 执行受控重建 apply 并生成真实 PGDMP 备份。
    const result = await rebuildSchemaOnReservedSession(reserve, {
      mode: "apply",
      dumpDir: workDir,
      keepStaging: true,
      terminateScheduler: false,
    });
    assert.equal(result.applied, true);
    assert.equal(result.plan.currentVersion, 97);
    assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
    for (const table of [
      "shared_asset_version_classifications",
      "shared_asset_uploads",
      "report_asset_citations",
      "human_message_attachments",
      "project_knowledge_items",
      "project_knowledge_versions",
      "project_knowledge_usages",
      "project_knowledge_search_hits",
    ]) {
      assert.ok(result.copiedTables.includes(table), `v97→v98 必须复制 ${table}`);
    }
    const [v98Meta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(v98Meta?.version), SCHEMA_VERSION);
    const [afterApply] = await db`SELECT to_regclass('public.project_knowledge_human_reviews')::text AS human_reviews`;
    assert.equal(afterApply?.human_reviews, "project_knowledge_human_reviews");
    const [access] = await db`SELECT count(*)::int AS n FROM project_knowledge_human_access`;
    assert.equal(access.n, 0, "旧库不回填人工访问记录");
    assert.deepEqual(
      await captureHistory(db),
      expectedPostRebuildHistory,
      "v97→v102 重建必须逐行保留共享资产分类、原件引用与知识记录，并为项目策略补齐默认保留列",
    );
    assert.deepEqual(await store.get(assetBlobUri), assetBytes);

    const preservedClassification = await readClassification(db as never, assetVersionId);
    assert.deepEqual(preservedClassification.kinds, ["api"]);
    assert.equal(preservedClassification.source, "auto");
    assert.equal(preservedClassification.manual_override, null);
    assert.equal(preservedClassification.revision, 2);
    assert.equal(preservedClassification.rule_revision, ASSET_RULE_REVISION);

    // 5. 将重建前生成的 PGDMP 备份独立恢复到全新空白库，核对原 v97 结构与全部历史一致。
    assert.ok(result.dumpPath, "受控重建必须生成真实 PGDMP 备份");
    assert.equal(readFileSync(result.dumpPath).subarray(0, 5).toString(), "PGDMP");
    backup = await createDatabase(admin, "backup");
    restoreFindingSourceBackup(backup.url, result.dumpPath);
    const restored = postgres(backup.url.toString(), { max: 1, onnotice: () => {} });
    try {
      const [restoredMeta] = await restored`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(restoredMeta?.version), 97, "独立恢复备份必须还原到 schema 97");
      const [restoredTable] = await restored`SELECT to_regclass('public.project_knowledge_human_reviews')::text AS human_reviews`;
      assert.equal(restoredTable?.human_reviews, null, "v97 备份不得包含 v98 新表");
      assert.deepEqual(await captureHistory(restored), history, "独立备份恢复必须完整还原 v97 历史记录");
    } finally {
      await restored.end({ timeout: 5 });
    }

    // 6. 在重建后的 v98 库上验证新表 project_knowledge_human_reviews 写入、读取、排序、删除可用，且不改写既有历史。
    const actor: Actor = {
      type: "api_token",
      id: randomUUID(),
      name: "v97-rebuild-maintainer",
      projectId,
      scopes: ["projects:read", "projects:write", "tasks:read"],
    };
    app.addHook("onRequest", async (req) => { req.actor = actor; });
    registerProjectKnowledgeRoutes(app, { db: db as never, recordAudit: (async () => {}) as never });

    const upvote = await app.inject({
      method: "PUT",
      url: `/projects/${projectId}/knowledge/${skillItemId}/human-review`,
      payload: { vote: "up", comment: "v97 重建后验证人工点赞与评语" },
    });
    assert.equal(upvote.statusCode, 200, upvote.body);
    const upvoteBody = upvote.json() as {
      summary: { up: number; down: number; comment_count: number; my_vote: string | null; my_comment: string | null };
      review: { vote: string; comment: string | null; is_mine: boolean };
    };
    assert.equal(upvoteBody.summary.up, 1);
    assert.equal(upvoteBody.summary.down, 0);
    assert.equal(upvoteBody.summary.comment_count, 1);
    assert.equal(upvoteBody.summary.my_vote, "up");
    assert.equal(upvoteBody.summary.my_comment, "v97 重建后验证人工点赞与评语");
    assert.equal(upvoteBody.review.is_mine, true);

    const listDesc = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/knowledge?sort=human_up&order=desc`,
    });
    assert.equal(listDesc.statusCode, 200, listDesc.body);
    const descItems = (listDesc.json() as {
      items: Array<{
        id: string;
        summary: string | null;
        feedback: { success: number };
        usage: { reads: number; adoptions: number; hits: number };
        human_reviews: { up: number; down: number };
      }>;
    }).items;
    assert.deepEqual(descItems.map((item) => item.id), [skillItemId, memoryItemId]);
    assert.equal(descItems[0]!.human_reviews.up, 1);
    assert.equal(descItems[0]!.summary, "v97 接口排查正文");
    assert.equal(descItems[1]!.human_reviews.up, 0);
    assert.equal(descItems[1]!.summary, "v97 鉴权记忆正文");
    assert.equal(descItems[1]!.feedback.success, 1);
    assert.equal(descItems[1]!.usage.reads, 1);
    assert.equal(descItems[1]!.usage.adoptions, 1);
    assert.equal(descItems[1]!.usage.hits, 1);

    const listAsc = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/knowledge?sort=human_up&order=asc`,
    });
    assert.equal(listAsc.statusCode, 200, listAsc.body);
    const ascItems = (listAsc.json() as { items: Array<{ id: string }> }).items;
    assert.deepEqual(ascItems.map((item) => item.id), [memoryItemId, skillItemId]);

    const reviewsList = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/knowledge/${skillItemId}/human-reviews`,
    });
    assert.equal(reviewsList.statusCode, 200, reviewsList.body);
    const reviewsBody = reviewsList.json() as {
      summary: { up: number };
      items: Array<{ comment: string | null; is_mine: boolean }>;
    };
    assert.equal(reviewsBody.summary.up, 1);
    assert.equal(reviewsBody.items.length, 1);
    assert.equal(reviewsBody.items[0]!.comment, "v97 重建后验证人工点赞与评语");
    assert.equal(reviewsBody.items[0]!.is_mine, true);

    const removed = await app.inject({
      method: "DELETE",
      url: `/projects/${projectId}/knowledge/${skillItemId}/human-review`,
    });
    assert.equal(removed.statusCode, 200, removed.body);
    const removedBody = removed.json() as { removed: boolean; summary: { up: number; my_vote: string | null } };
    assert.equal(removedBody.removed, true);
    assert.equal(removedBody.summary.up, 0);
    assert.equal(removedBody.summary.my_vote, null);

    assert.deepEqual(
      await captureHistory(db),
      expectedPostRebuildHistory,
      "人工评价读写与删除不得改写历史资产分类、原件引用或知识记录",
    );
  } finally {
    await app.close().catch(() => {});
    setSharedAssetBlobStoreForTests(null);
    restoreEnv("DATABASE_URL", previousDatabaseUrl);
    await db.end({ timeout: 5 });
    if (backup) await admin.unsafe(`DROP DATABASE IF EXISTS "${backup.name}" WITH (FORCE)`);
    await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}" WITH (FORCE)`);
    await admin.end({ timeout: 5 });
    await rm(workDir, { recursive: true, force: true });
  }
});
