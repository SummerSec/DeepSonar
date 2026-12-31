import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("shared asset two-stage cleanup integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("#2014 two-stage cleanup, canvas_artifact purge, ADR-0032 read after archive, restore conflicts, and safe orphan Blob GC", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_sa_2014_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = path.resolve(process.cwd(), `data/sa-2014-test-${process.pid}-${Date.now()}`);
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.BLOB_DIR = blobDir;
      process.env.BLOB_STORE = "fs";
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_ADMIN_TOKEN = "sa-2014-admin";
      process.env.AGENT_MODE = "fake";

      const [
        { default: Fastify },
        websocketModule,
        dbModule,
        routesModule,
        authModule,
        blobStoreModule,
        retentionModule,
        blobGcModule,
        knowledgeBlobsModule,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./auth.js"),
        import("./blob-store/index.js"),
        import("./domains/shared-assets/usage-retention.js"),
        import("./domains/shared-assets/blob-gc.js"),
        import("./domains/project-knowledge/blobs.js"),
      ]);

      blobStoreModule.resetSharedAssetBlobStoreForTests();
      const store = blobStoreModule.getSharedAssetBlobStore();
      const { sql, migrate } = dbModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      app.addHook("onRequest", authModule.authHook);
      await app.register(websocketModule.default);
      routesModule.registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID();
      const canvasA = randomUUID();
      const canvasB = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'sa-2014')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES
        (${canvasA}, ${projectId}, 'canvas-a', ${sql.json({ network_policy: { allow_egress: false } })}),
        (${canvasB}, ${projectId}, 'canvas-b', ${sql.json({ network_policy: { allow_egress: false } })})`;

      const token = authModule.generateToken();
      await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('sa-2014-writer', ${projectId}, ${token.prefix}, ${token.hash}, ${["assets:read", "assets:write", "tasks:read", "tasks:write"]})`;
      const auth = { authorization: `Bearer ${token.plaintext}` };

      const upload = async (key: string, text: string, extraHeaders: Record<string, string> = {}) => {
        const res = await app.inject({
          method: "POST",
          url: `/projects/${projectId}/shared-assets`,
          headers: {
            ...auth,
            "content-type": "application/octet-stream",
            "x-asset-key": key,
            "x-asset-content-type": "text/plain",
            ...extraHeaders,
          },
          payload: Buffer.from(text, "utf8"),
        });
        assert.equal(res.statusCode, 201, res.payload);
        return res.json() as { id: string; version_id: string; content_sha256: string };
      };

      // 1. wipeCanvasRuntimeData 即时删除未提升无引用 canvas_artifact，保留 promoted 与被引用工件。
      const tempArtifact = await upload("tmp/canvas-only.txt", "canvas-temp-unique", {
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": canvasA,
      });
      const promotedArtifact = await upload("reusable/promoted.txt", "promoted-unique", {
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": canvasA,
      });
      const promoteRes = await app.inject({
        method: "POST",
        url: `/shared-assets/${promotedArtifact.id}/promote`,
        headers: auth,
      });
      assert.equal(promoteRes.statusCode, 200, promoteRes.payload);

      const purgedByWipe = await retentionModule.purgeCanvasArtifactsForCanvas(sql, canvasA);
      assert.equal(purgedByWipe, 1);
      const [tempAfterWipe] = await sql`SELECT id FROM shared_assets WHERE id = ${tempArtifact.id}`;
      assert.equal(tempAfterWipe, undefined);
      const [promotedAfterWipe] = await sql`SELECT id, lifecycle FROM shared_assets WHERE id = ${promotedArtifact.id}`;
      assert.equal(promotedAfterWipe?.lifecycle, "project_reusable");

      // 2. Stage 1：超过 90 天的历史引用资产可逻辑归档，归档后经 ADR-0032 报告引用与消息附件端点仍可读。
      const citedOld = await upload("docs/cited-old.txt", "cited-old-body-unique");
      const msgOld = await upload("docs/msg-old.txt", "msg-old-body-unique");
      const completedJob = randomUUID();
      const humanNodeId = randomUUID();
      const reportId = randomUUID();
      const msgId = randomUUID();
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, finished_at)
        VALUES (${completedJob}, ${projectId}, ${canvasB}, 'audit', 'succeeded', ${sql.json({})}, now() - interval '120 days', now() - interval '120 days')`;
      await sql`INSERT INTO canvas_nodes (id, canvas_id, node_type, title)
        VALUES (${humanNodeId}, ${canvasB}, 'human', 'human')`;
      await sql`INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256, created_at)
        VALUES (${reportId}, ${canvasB}, ${projectId}, 1, 'succeeded', 'r.json', ${citedOld.content_sha256}, now() - interval '120 days')`;
      await sql`INSERT INTO report_asset_citations (task_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
        VALUES (${reportId}, 'summary', ${citedOld.version_id}, 'project', 1, 'cited-old.txt', ${citedOld.content_sha256}, ${Buffer.byteLength("cited-old-body-unique")}, 0)`;
      await sql`INSERT INTO human_messages (id, canvas_id, human_node_id, target_kind, target_job_id, body, created_at)
        VALUES (${msgId}, ${canvasB}, ${humanNodeId}, 'job', ${completedJob}, 'old attachment', now() - interval '120 days')`;
      await sql`INSERT INTO human_message_attachments (message_id, version_id, filename, workspace_path, content_sha256, bytes)
        VALUES (${msgId}, ${msgOld.version_id}, 'msg-old.txt', '/workspace/.deepsonar/inbox/msg-old.txt', ${msgOld.content_sha256}, ${Buffer.byteLength("msg-old-body-unique")})`;
      await sql`UPDATE shared_asset_versions SET created_at = now() - interval '120 days' WHERE asset_id IN (${citedOld.id}, ${msgOld.id})`;

      // 普通无引用旧资产 + 旧已完成作业绑定
      const orphanReusable = await upload("docs/orphan-reusable.txt", "orphan-reusable-body-unique");
      await sql`INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
        VALUES (${completedJob}, ${orphanReusable.version_id}, '/workspace/.deepsonar/shared/project/docs/orphan-reusable.txt', ${orphanReusable.content_sha256})`;
      await sql`UPDATE shared_asset_versions SET created_at = now() - interval '120 days' WHERE asset_id = ${orphanReusable.id}`;

      const sweep1 = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/shared-assets/retention/sweep`,
        headers: auth,
        payload: { dry_run: false },
      });
      assert.equal(sweep1.statusCode, 200, sweep1.payload);
      assert.equal(sweep1.json().archived_count, 3);

      // 目录支持 status=archived
      const archivedList = await app.inject({
        method: "GET",
        url: `/projects/${projectId}/shared-assets?status=archived`,
        headers: auth,
      });
      assert.equal(archivedList.statusCode, 200, archivedList.payload);
      const archivedIds = archivedList.json().items.map((item: { id: string }) => item.id);
      assert.ok(archivedIds.includes(citedOld.id));
      assert.ok(archivedIds.includes(msgOld.id));
      assert.ok(archivedIds.includes(orphanReusable.id));

      // ADR-0032：归档后普通下载返回 409，但报告引用与消息附件端点仍可读。
      const directDownload = await app.inject({ method: "GET", url: `/shared-assets/${citedOld.id}/content`, headers: auth });
      assert.equal(directDownload.statusCode, 409);
      const citationRead = await app.inject({
        method: "GET",
        url: `/reports/${reportId}/citations/${citedOld.version_id}/content`,
        headers: auth,
      });
      assert.equal(citationRead.statusCode, 200, citationRead.payload);
      assert.equal(citationRead.body, "cited-old-body-unique");
      const attachmentRead = await app.inject({
        method: "GET",
        url: `/canvases/${canvasB}/messages/${msgId}/attachments/${msgOld.version_id}/content`,
        headers: auth,
      });
      assert.equal(attachmentRead.statusCode, 200, attachmentRead.payload);
      assert.equal(attachmentRead.body, "msg-old-body-unique");

      // 3. 恢复与冲突（精确键 + 前缀路径冲突）
      const conflictExact = await upload("docs/orphan-reusable.txt", "new-active-same-key");
      assert.ok(conflictExact.id);
      const restoreExactFail = await app.inject({
        method: "POST",
        url: `/shared-assets/${orphanReusable.id}/restore`,
        headers: auth,
      });
      assert.equal(restoreExactFail.statusCode, 409);
      assert.equal(restoreExactFail.json().error, "asset_restore_key_conflict");

      // 归档一个路径前缀冲突示例
      const prefixArchived = await upload("dir-conflict", "prefix-archived-body");
      const archRes = await app.inject({ method: "POST", url: `/shared-assets/${prefixArchived.id}/archive`, headers: auth });
      assert.equal(archRes.statusCode, 200, archRes.payload);
      await upload("dir-conflict/child.txt", "prefix-child-body");
      const restorePrefixFail = await app.inject({
        method: "POST",
        url: `/shared-assets/${prefixArchived.id}/restore`,
        headers: auth,
      });
      assert.equal(restorePrefixFail.statusCode, 409);
      assert.equal(restorePrefixFail.json().error, "asset_restore_key_conflict");

      // 4. Stage 2：满 30 天宽限期的归档资产仅删除无报告/无消息/无活跃作业引用者
      await sql`UPDATE shared_assets SET archived_at = now() - interval '35 days' WHERE id IN (${citedOld.id}, ${msgOld.id}, ${orphanReusable.id})`;
      const sweep2 = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/shared-assets/retention/sweep`,
        headers: auth,
        payload: { dry_run: false },
      });
      assert.equal(sweep2.statusCode, 200, sweep2.payload);
      assert.equal(sweep2.json().archived_purged_count, 1);
      const [purgedRow] = await sql`SELECT id FROM shared_assets WHERE id = ${orphanReusable.id}`;
      assert.equal(purgedRow, undefined);
      const keptRows = await sql`SELECT id FROM shared_assets WHERE id IN (${citedOld.id}, ${msgOld.id})`;
      assert.equal(keptRows.length, 2);

      // 5. 安全孤儿 Blob GC：保护知识/技能共享对象，删除真正孤儿对象，并验证并发上传复用竞态
      const knowledgeObj = await knowledgeBlobsModule.writeKnowledgeBlob(sql, { title: "protected-knowledge" });
      await knowledgeBlobsModule.registerKnowledgeBlob(sql, knowledgeObj.hash, knowledgeObj.bytes);
      const itemId = randomUUID();
      await sql`INSERT INTO project_knowledge_items (id, project_id, kind, logical_key, title)
        VALUES (${itemId}, ${projectId}, 'memory', 'gc-keep', 'protected-knowledge')`;
      await sql`INSERT INTO project_knowledge_versions (project_id, item_id, version, content_sha256, created_by_type, created_by, sources_json, governance_hash)
        VALUES (${projectId}, ${itemId}, 1, ${knowledgeObj.hash}, 'human', 'fixture', ${sql.json([])}, ${knowledgeObj.hash})`;
      await sql`UPDATE shared_asset_blobs SET created_at = now() - interval '2 hours'`;

      const blobRows = await sql`
        SELECT content_sha256, blob_uri
          FROM shared_asset_blobs
         WHERE content_sha256 IN (${tempArtifact.content_sha256}, ${orphanReusable.content_sha256}, ${knowledgeObj.hash})`;
      const blobUriByHash = new Map(blobRows.map((row) => [String(row.content_sha256), String(row.blob_uri)]));
      const tempBlobUri = blobUriByHash.get(tempArtifact.content_sha256);
      const orphanBlobUri = blobUriByHash.get(orphanReusable.content_sha256);
      const knowledgeBlobUri = blobUriByHash.get(knowledgeObj.hash);
      assert.ok(tempBlobUri);
      assert.ok(orphanBlobUri);
      assert.ok(knowledgeBlobUri);
      assert.equal(await store.exists(tempBlobUri), true);
      assert.equal(await store.exists(orphanBlobUri), true);
      assert.equal(await store.exists(knowledgeBlobUri), true);

      const gcRes = await blobGcModule.reclaimOrphanSharedAssetBlobs({ db: sql, store });
      assert.equal(gcRes.abortedDueToUnresolvedRoots, false);
      assert.ok(gcRes.deletedHashes.includes(tempArtifact.content_sha256));
      assert.ok(gcRes.deletedHashes.includes(orphanReusable.content_sha256));
      assert.equal(gcRes.deletedHashes.includes(knowledgeObj.hash), false);
      assert.equal(await store.exists(tempBlobUri), false);
      assert.equal(await store.exists(orphanBlobUri), false);
      assert.equal(await store.exists(knowledgeBlobUri), true);

      // 并发上传复用竞态：在 onBeforeVerifyCandidate 窗口内新插入 shared_asset_uploads 指向候选 hash
      const raceObj = await knowledgeBlobsModule.writeKnowledgeBlob(sql, { title: "race-protected" });
      await knowledgeBlobsModule.registerKnowledgeBlob(sql, raceObj.hash, raceObj.bytes);
      await sql`UPDATE shared_asset_blobs SET created_at = now() - interval '2 hours' WHERE content_sha256 = ${raceObj.hash}`;
      const raceGc = await blobGcModule.reclaimOrphanSharedAssetBlobs({
        db: sql,
        store,
        onBeforeVerifyCandidate: async (sha) => {
          if (sha === raceObj.hash) {
            await sql`INSERT INTO shared_asset_uploads (id, quota_scope, content_sha256, bytes, expires_at)
              VALUES (${randomUUID()}, ${`project:${projectId}`}, ${raceObj.hash}, ${raceObj.bytes}, now() + interval '10 minutes')`;
          }
        },
      });
      assert.equal(raceGc.skippedReferenced, 1);
      assert.equal(raceGc.deletedCount, 0);
      assert.equal(await store.exists(blobStoreModule.sharedAssetBlobUri(raceObj.hash)), true);
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
      await rm(blobDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
