import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";
import { sharedAssetBlobUri } from "./blob-store/keys.js";
import type { MigrationConnection } from "./migration-runner.js";
import { restoreFindingSourceBackup as restoreBackup } from "./schema-rebuild-finding-fixture.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";

const baseUrl = process.env.TEST_DATABASE_URL?.trim();

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function createDatabase(admin: ReturnType<typeof postgres>) {
  const name = `deepsonar_asset_rebuild_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(baseUrl!);
  url.pathname = `/${name}`;
  url.search = "";
  return { name, url };
}

async function captureHistory(db: ReturnType<typeof postgres>) {
  const history: Record<string, unknown> = {};
  for (const table of [
    "shared_assets", "shared_asset_blobs", "shared_asset_versions", "shared_asset_project_policies",
    "jobs", "job_shared_asset_versions", "task_reports", "report_asset_citations", "human_messages", "human_message_attachments",
  ]) {
    const rows = await db`SELECT to_jsonb(t) AS row FROM ${db(table)} t ORDER BY to_jsonb(t)::text`;
    assert.equal(rows.length, 1, `${table} 应保留原记录`);
    history[table] = rows[0]!.row;
  }
  return history;
}

// 每个起始版本单独启动测试进程，避免调度器连接池复用上一个临时库。
export function testSharedAssetRebuild(version: number, commit: string) {
  test(`schema ${version} → ${SCHEMA_VERSION} 重建、恢复备份并保留共享资产历史`, async (t) => {
    if (!baseUrl) return t.skip("TEST_DATABASE_URL 未设置");
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url.toString(), { max: 1 });
    let backup: Awaited<ReturnType<typeof createDatabase>> | undefined;
    const blobDir = await mkdtemp(join(tmpdir(), "deepsonar-asset-rebuild-"));
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousBlobDir = process.env.BLOB_DIR;
    const previousBlobStore = process.env.BLOB_STORE;
    let endSql: (() => Promise<unknown>) | undefined;
    let blobStoreModule: typeof import("./blob-store/index.js") | undefined;
    const bytes = Buffer.from(JSON.stringify({ openapi: "3.1.0", info: { title: "legacy", version: "1.0.0" }, paths: {} }));
    const sha = createHash("sha256").update(bytes).digest("hex");
    const blobUri = sharedAssetBlobUri(sha);
    const projectId = randomUUID();
    const canvasId = `asset-rebuild-${randomUUID()}`;
    const jobId = randomUUID();
    const versionId = randomUUID();
    const assetId = randomUUID();
    const reportId = randomUUID();
    const messageId = randomUUID();
    const nodeId = randomUUID();
    const workspacePath = `/workspace/.deepsonar/inbox/${messageId}/openapi.json`;
    try {
      const legacySchema = execFileSync("git", ["show", `${commit}:database/schema.sql`], {
        cwd: process.cwd(), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
      });
      await db.unsafe(legacySchema);
      const [legacyVersion] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(legacyVersion?.version), version);

      await db`INSERT INTO projects(id,name) VALUES(${projectId}, '旧版共享资产升级')`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'历史复查')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${jobId},${projectId},${canvasId},'audit','succeeded',${db.json({
          shared_assets: [{ version_id: versionId, content_sha256: sha, mount_path: "/workspace/.deepsonar/shared/project/legacy/openapi.json" }],
        })})`;
      await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${sha},${bytes.byteLength},'application/json',${blobUri})`;
      await db`INSERT INTO shared_assets(id,scope_type,project_id,logical_key,origin,status,current_version)
        VALUES(${assetId},'project',${projectId},'legacy/openapi.json','human','active',1)`;
      await db`INSERT INTO shared_asset_versions(id,asset_id,version,content_sha256,bytes,content_type,origin)
        VALUES(${versionId},${assetId},1,${sha},${bytes.byteLength},'application/json','human')`;
      await db`INSERT INTO shared_asset_project_policies(project_id,platform_enabled,revision)
        VALUES(${projectId},false,4)`;
      await db`INSERT INTO job_shared_asset_versions(job_id,version_id,mount_path,content_sha256)
        VALUES(${jobId},${versionId},'/workspace/.deepsonar/shared/project/legacy/openapi.json',${sha})`;
      await db`INSERT INTO task_reports(id,canvas_id,project_id,version,status,input_uri,input_sha256)
        VALUES(${reportId},${canvasId},${projectId},1,'succeeded','test://legacy-report',${sha})`;
      await db`INSERT INTO report_asset_citations(task_report_id,section,version_id,scope_type,version,filename,content_sha256,bytes,position)
        VALUES(${reportId},'technical_context',${versionId},'project',1,'legacy/openapi.json',${sha},${bytes.byteLength},0)`;
      await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title) VALUES(${nodeId},${canvasId},'human','历史消息')`;
      await db`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body,delivery_status)
        VALUES(${messageId},${canvasId},${nodeId},'job',${jobId},'复查旧版原件','planned')`;
      await db`INSERT INTO human_message_attachments(message_id,version_id,filename,workspace_path,content_sha256,bytes)
        VALUES(${messageId},${versionId},'openapi.json',${workspacePath},${sha},${bytes.byteLength})`;

      process.env.DATABASE_URL = target.url.toString();
      process.env.BLOB_DIR = blobDir;
      process.env.BLOB_STORE = "fs";
      blobStoreModule = await import("./blob-store/index.js");
      const store = new blobStoreModule.LocalBlobStore(blobDir);
      await store.put(blobUri, bytes);
      const history = await captureHistory(db);
      const reserve = () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>;
      const preview = await rebuildSchemaOnReservedSession(reserve, { mode: "plan", terminateScheduler: false });
      assert.equal(preview.applied, false);
      assert.equal(preview.plan.currentVersion, version);
      assert.equal(preview.plan.targetVersion, SCHEMA_VERSION);
      assert.equal(preview.plan.alreadyCurrent, false);
      // ADR-0034 (v99) 退役旧手工交付自动化三表，仅允许移除该三张已退役表（原库完整备份由 pg_dump 保留）。
      assert.deepEqual(preview.plan.droppedTables, [
        "project_automation_events",
        "project_automation_receipts",
        "project_automation_rules",
      ]);
      assert.ok(preview.plan.newTables.includes("shared_asset_uploads"));
      assert.ok(preview.plan.newTables.includes("shared_asset_version_classifications"));
      assert.ok(preview.plan.newTables.includes("shared_asset_usages"));
      assert.deepEqual(await captureHistory(db), history, "预览不得改写历史");
      const result = await rebuildSchemaOnReservedSession(reserve, {
        mode: "apply", dumpDir: blobDir, keepStaging: true, terminateScheduler: false,
      });
      assert.equal(result.applied, true);
      assert.equal(result.plan.currentVersion, version);
      assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
      assert.ok(result.copiedTables.includes("shared_assets"));
      assert.ok(result.copiedTables.includes("human_message_attachments"));

      const [meta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(meta?.version), SCHEMA_VERSION);
      const expectedAfterRebuild = {
        ...history,
        jobs: {
          ...(history.jobs as Record<string, unknown>),
          runtime_image_version_id: null,
          skill_observability_meta_json: {
            authorized: false,
            project_skill_count: 0,
            external_module_count: 0,
          },
        },
        shared_assets: {
          ...(history.shared_assets as Record<string, unknown>),
          restored_at: null,
          lifecycle: "project_reusable",
          source_canvas_id: null,
          artifact_role: "other",
          domain_tags_json: [],
        },
        shared_asset_project_policies: {
          ...(history.shared_asset_project_policies as Record<string, unknown>),
          retention_enabled: true,
          retention_days: 90,
          canvas_artifact_retention_days: 7,
          archived_purge_days: 30,
          retention_action: "archive",
        },
        task_reports: {
          ...(history.task_reports as Record<string, unknown>),
          openui_uri: null,
          openui_sha256: null,
        },
      };
      assert.deepEqual(await captureHistory(db), expectedAfterRebuild, "重建须保留文件、策略和引用");
      assert.deepEqual(await store.get(blobUri), bytes);
      assert.ok(result.dumpPath, "重建须生成可恢复的备份");
      backup = await createDatabase(admin);
      restoreBackup(backup.url, result.dumpPath);
      const restored = postgres(backup.url.toString(), { max: 1 });
      try {
        const [original] = await restored`SELECT version FROM schema_meta WHERE id = 'global'`;
        assert.equal(Number(original?.version), version);
        assert.deepEqual(await captureHistory(restored), history, "备份须能独立恢复原库历史");
      } finally {
        await restored.end();
      }

      const [{ sql }, { backfillAssetClassifications }, { ASSET_RULE_REVISION }] = await Promise.all([
        import("./db.js"), import("./domains/shared-assets/classification-backfill.js"), import("./domains/shared-assets/recognition.js"),
      ]);
      endSql = () => sql.end({ timeout: 5 });
      blobStoreModule.setSharedAssetBlobStoreForTests(store);
      const [before] = await sql`SELECT COUNT(*)::int AS count FROM shared_asset_version_classifications`;
      assert.equal(Number(before?.count), 0);
      assert.equal(await backfillAssetClassifications(new AbortController().signal), 0);
      const [classification] = await sql`SELECT rule_revision,revision,effective_json FROM shared_asset_version_classifications WHERE version_id=${versionId}`;
      assert.equal(Number(classification?.rule_revision), ASSET_RULE_REVISION);
      assert.equal(Number(classification?.revision), 1);
      assert.deepEqual(classification?.effective_json.kinds, []);
      assert.deepEqual(classification?.effective_json.suggestions.kinds, ["api"]);
      assert.deepEqual(await captureHistory(db), expectedAfterRebuild, "分类补算不得改写原记录");
    } finally {
      blobStoreModule?.setSharedAssetBlobStoreForTests(null);
      await endSql?.().catch(() => { /* best-effort: test fixture sql close */ });
      restoreEnv("DATABASE_URL", previousDatabaseUrl);
      restoreEnv("BLOB_DIR", previousBlobDir);
      restoreEnv("BLOB_STORE", previousBlobStore);
      await db.end();
      if (backup) await admin.unsafe(`DROP DATABASE IF EXISTS "${backup.name}"`);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
