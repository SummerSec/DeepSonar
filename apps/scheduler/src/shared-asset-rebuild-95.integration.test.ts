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
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";

const baseUrl = process.env.TEST_DATABASE_URL?.trim();
const LEGACY_SCHEMA_COMMIT = "7c9417c98";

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

if (!baseUrl) {
  test("schema 94 → 95 shared asset rebuild requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL 未设置" }, () => {});
} else {
  test("schema 94 → 95 保留共享资产历史并在当前库完成分类补算", async () => {
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = await createDatabase(admin);
    const db = postgres(target.url.toString(), { max: 1 });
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
      const legacySchema = execFileSync("git", ["show", `${LEGACY_SCHEMA_COMMIT}:database/schema.sql`], {
        cwd: process.cwd(), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
      });
      await db.unsafe(legacySchema);
      const [legacyVersion] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(legacyVersion?.version), 94);

      await db`INSERT INTO projects(id,name) VALUES(${projectId}, '旧版共享资产升级')`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'历史复查')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${jobId},${projectId},${canvasId},'audit','succeeded',${db.json({
          shared_assets: [{ version_id: versionId, content_sha256: sha, mount_path: "/workspace/.deepsonar/shared/legacy.yaml" }],
        })})`;
      await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${sha},${bytes.byteLength},'application/json',${blobUri})`;
      await db`INSERT INTO shared_assets(id,scope_type,project_id,logical_key,origin,status,current_version)
        VALUES(${assetId},'project',${projectId},'legacy/openapi.json','human','active',1)`;
      await db`INSERT INTO shared_asset_versions(id,asset_id,version,content_sha256,bytes,content_type,origin)
        VALUES(${versionId},${assetId},1,${sha},${bytes.byteLength},'application/json','human')`;
      await db`INSERT INTO shared_asset_project_policies(project_id,platform_enabled,revision)
        VALUES(${projectId},true,4)`;
      await db`INSERT INTO job_shared_asset_versions(job_id,version_id,mount_path,content_sha256)
        VALUES(${jobId},${versionId},'/workspace/.deepsonar/shared/legacy.yaml',${sha})`;
      await db`INSERT INTO task_reports(id,canvas_id,project_id,version,status,input_uri,input_sha256)
        VALUES(${reportId},${canvasId},${projectId},1,'succeeded','test://legacy-report',${sha})`;
      await db`INSERT INTO report_asset_citations(task_report_id,section,version_id,scope_type,version,filename,content_sha256,bytes,position)
        VALUES(${reportId},'technical_context',${versionId},'project',1,'legacy/openapi.json',${sha},${bytes.byteLength},0)`;
      await db`INSERT INTO canvas_nodes(id,canvas_id,node_type,title) VALUES(${nodeId},${canvasId},'human','历史消息')`;
      await db`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body,delivery_status)
        VALUES(${messageId},${canvasId},${nodeId},'job',${jobId},'复查旧版原件','planned')`;
      await db`INSERT INTO human_message_attachments(message_id,version_id,filename,workspace_path,content_sha256,bytes)
        VALUES(${messageId},${versionId},'openapi.json',${workspacePath},${sha},${bytes.byteLength})`;

      const result = await rebuildSchemaOnReservedSession(
        () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
        { mode: "apply", force: true, dump: false, keepStaging: true, terminateScheduler: false },
      );
      assert.equal(result.applied, true);
      assert.equal(result.plan.currentVersion, 94);
      assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
      assert.ok(result.copiedTables.includes("shared_assets"));
      assert.ok(result.copiedTables.includes("human_message_attachments"));

      const [meta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(meta?.version), SCHEMA_VERSION);
      const [asset] = await db`SELECT logical_key,status,current_version FROM shared_assets WHERE id=${assetId}`;
      assert.deepEqual({ ...asset }, { logical_key: "legacy/openapi.json", status: "active", current_version: 1 });
      const [attachment] = await db`SELECT version_id,filename,content_sha256 FROM human_message_attachments WHERE message_id=${messageId}`;
      assert.deepEqual({ ...attachment }, { version_id: versionId, filename: "openapi.json", content_sha256: sha });
      const [citation] = await db`SELECT version_id,filename,content_sha256 FROM report_asset_citations WHERE task_report_id=${reportId}`;
      assert.deepEqual({ ...citation }, { version_id: versionId, filename: "legacy/openapi.json", content_sha256: sha });
      const [frozen] = await db`SELECT version_id,content_sha256 FROM job_shared_asset_versions WHERE job_id=${jobId}`;
      assert.deepEqual({ ...frozen }, { version_id: versionId, content_sha256: sha });

      process.env.DATABASE_URL = target.url.toString();
      process.env.BLOB_DIR = blobDir;
      process.env.BLOB_STORE = "fs";
      blobStoreModule = await import("./blob-store/index.js");
      const { LocalBlobStore } = blobStoreModule;
      await new LocalBlobStore(blobDir).put(blobUri, bytes);
      const [{ sql }, { backfillAssetClassifications }, { ASSET_RULE_REVISION }] = await Promise.all([
        import("./db.js"), import("./domains/shared-assets/classification-backfill.js"), import("./domains/shared-assets/recognition.js"),
      ]);
      endSql = () => sql.end({ timeout: 5 });
      blobStoreModule.setSharedAssetBlobStoreForTests(new LocalBlobStore(blobDir));
      const [before] = await sql`SELECT COUNT(*)::int AS count FROM shared_asset_version_classifications`;
      assert.equal(Number(before?.count), 0);
      assert.equal(await backfillAssetClassifications(new AbortController().signal), 0);
      const [classification] = await sql`SELECT rule_revision,revision,effective_json FROM shared_asset_version_classifications WHERE version_id=${versionId}`;
      assert.equal(Number(classification?.rule_revision), ASSET_RULE_REVISION);
      assert.equal(Number(classification?.revision), 1);
      assert.deepEqual(classification?.effective_json.kinds, []);
      assert.deepEqual(classification?.effective_json.suggestions.kinds, ["api"]);
    } finally {
      blobStoreModule?.setSharedAssetBlobStoreForTests(null);
      await endSql?.().catch(() => {});
      restoreEnv("DATABASE_URL", previousDatabaseUrl);
      restoreEnv("BLOB_DIR", previousBlobDir);
      restoreEnv("BLOB_STORE", previousBlobStore);
      await db.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${target.name}"`);
      await admin.end();
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
