import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";
import { asSqlExecutor } from "./db-types.js";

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

      const directory = `/projects/${projectId}/shared-assets`;
      const policy = async (payload: Record<string, unknown>) => {
        const res = await app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth, payload });
        assert.equal(res.statusCode, 200, res.payload);
        return res.json();
      };
      const sweep = async (payload: Record<string, unknown>) => {
        const res = await app.inject({ method: "POST", url: `${directory}/retention/sweep`, headers: auth, payload });
        assert.equal(res.statusCode, 200, res.payload);
        return res.json();
      };
      const hold = async (id: string, review_hold: boolean) => {
        const res = await app.inject({ method: "PATCH", url: `/shared-assets/${id}/review-hold`, headers: auth, payload: { review_hold } });
        assert.equal(res.statusCode, 200, res.payload);
      };
      assert.equal((await policy({ retention_enabled: true })).purge_enabled, false);
      const unapproved = await upload("tmp/retained.txt", "未授权时保留", {
        "x-asset-lifecycle": "canvas_artifact", "x-asset-source-canvas-id": canvasA,
      });
      const deleteCanvas = async (id: string) => {
        const res = await app.inject({ method: "DELETE", url: `/tasks/${id}`, headers: auth });
        assert.equal(res.statusCode, 200, res.payload);
      };
      await deleteCanvas(canvasA);
      assert.equal((await sql`SELECT id FROM shared_assets WHERE id = ${unapproved.id}`).length, 1);
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasA}, ${projectId}, '重置测试')`;
      assert.equal((await policy({ purge_enabled: true })).purge_enabled, true);

      // 删除任务保留已提升和人工保留的工件。
      const heldArtifact = await upload("tmp/review.txt", "人工审核", {
        "x-asset-lifecycle": "canvas_artifact", "x-asset-source-canvas-id": canvasA,
      });
      await hold(heldArtifact.id, true);
      const tempArtifact = await upload("tmp/canvas-only.txt", "canvas-temp-unique", {
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": canvasA,
      });
      const promotedArtifact = await upload("reusable/promoted.txt", "promoted-unique", {
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": canvasA,
      });
      await hold(promotedArtifact.id, true);
      const promoteRes = await app.inject({
        method: "POST",
        url: `/shared-assets/${promotedArtifact.id}/promote`,
        headers: auth,
      });
      assert.equal(promoteRes.statusCode, 200, promoteRes.payload);
      assert.equal(promoteRes.json().review_hold, true);

      await deleteCanvas(canvasA);
      assert.equal((await sql`SELECT id FROM shared_assets WHERE id = ${heldArtifact.id} AND review_hold`).length, 1);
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
      const archivedAssetIds = archivedList.json().items.map((item: { id: string }) => item.id);
      assert.ok(archivedAssetIds.includes(citedOld.id));
      assert.ok(archivedAssetIds.includes(msgOld.id));
      assert.ok(archivedAssetIds.includes(orphanReusable.id));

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
      assert.equal((await sweep({ dry_run: false })).archived_purged_count, 0);
      const archivePreview = await sweep({ dry_run: true });
      assert.deepEqual(archivePreview.purge_candidates.map((item: { asset_id: string }) => item.asset_id), [orphanReusable.id]);
      await hold(orphanReusable.id, true);
      const approved = { dry_run: false, confirm_purge: archivePreview.purge_candidates };
      assert.equal((await sweep(approved)).archived_purged_count, 0);
      const protectedList = await app.inject({ method: "GET", url: `${directory}?status=archived`, headers: auth });
      const byId = (id: string) => protectedList.json().items.find((item: { id: string }) => item.id === id);
      assert.ok(byId(orphanReusable.id).retention.hold_reasons.includes("review_hold"));
      assert.equal(byId(msgOld.id).usage.observation_state, "observed");
      assert.ok(byId(msgOld.id).retention.hold_reasons.includes("attached_to_message"));
      await hold(orphanReusable.id, false);
      assert.equal((await sweep({ ...approved, confirm_purge: [{ ...archivePreview.purge_candidates[0], current_version: 2 }] })).archived_purged_count, 0);
      assert.equal((await sweep(approved)).archived_purged_count, 1);
      const [purgedRow] = await sql`SELECT id FROM shared_assets WHERE id = ${orphanReusable.id}`;
      assert.equal(purgedRow, undefined);
      const keptRows = await sql`SELECT id FROM shared_assets WHERE id IN (${citedOld.id}, ${msgOld.id})`;
      assert.equal(keptRows.length, 2);

      // 同一批数据库事实在目录、预览、执行和后台巡检下保持一致。
      const cases = [
        ["完成", {}, "succeeded", "completed", true],
        ["归档手动", {}, null, null, true],
        ["归档巡检", {}, null, null, true],
        ["归档未到期", {}, null, null, false],
        ["归档审核", {}, null, null, false],
        ["归档在途", {}, null, null, false],
        ["归档后恢复", {}, "succeeded", "completed", false],
        ["缺少终态", {}, "succeeded", null, false],
        ["未知", {}, "succeeded", "unknown", false],
        ["待调度", {}, "succeeded", "analysis_complete", false],
        ["失败", {}, "failed", "completed", false],
        ["暂停", { hub_paused: true }, "succeeded", "completed", false],
        ["收敛暂停", { convergence: { hub_paused: true } }, "succeeded", "completed", false],
        ["人工暂停", { execution_control: { paused: true } }, "succeeded", "completed", false],
        ["自动停止", { convergence: { auto_stopped: true } }, "succeeded", "completed", false],
        ["未来调度", { schedule: { start_at: "2099-01-01T00:00:00Z" } }, "succeeded", "completed", false],
        ["等待确认", { convergence: { pending_confirmed_ids: [randomUUID()] } }, "succeeded", "completed", false],
      ] as const;
      const ids = new Map<string, boolean>();
      const archivedIds = new Map<string, string>();
      for (const [title, target, job, root, eligible] of cases) {
        const id = randomUUID();
        await sql`INSERT INTO canvases(id, project_id, title, target_json)
          VALUES (${id}, ${projectId}, ${title}, ${sql.json(target)})`;
        if (job) await sql`INSERT INTO jobs(project_id, canvas_id, type, status, agent_snapshot_json, started_at, finished_at)
          VALUES (${projectId}, ${id}, 'audit', ${job}, '{}', now() - interval '9 days', now() - interval '8 days')`;
        if (root) await sql`INSERT INTO canvas_nodes(canvas_id, node_type, title, status, updated_at)
          VALUES (${id}, 'root', ${title}, ${root}, now() - interval '8 days')`;
        const item = await upload(`tmp/${id}.txt`, title, {
          "x-asset-lifecycle": "canvas_artifact", "x-asset-source-canvas-id": id,
        });
        await sql`UPDATE shared_asset_versions SET created_at = now() - interval '8 days' WHERE asset_id = ${item.id}`;
        if (title.startsWith("归档")) {
          archivedIds.set(title, item.id);
          const archive = await app.inject({ method: "POST", url: `/tasks/${id}/archive`, headers: auth });
          assert.equal(archive.statusCode, 200, archive.payload);
          if (title === "归档后恢复") {
            const restore = await app.inject({ method: "POST", url: `/tasks/${id}/unarchive`, headers: auth });
            assert.equal(restore.statusCode, 200, restore.payload);
          } else if (title !== "归档未到期") {
            await sql`UPDATE canvases SET archived_at = now() - interval '8 days' WHERE id = ${id}`;
          }
          const [canvas] = await sql`SELECT status, archived_at, target_json FROM canvases WHERE id = ${id}`;
          assert.equal(canvas.status, title === "归档后恢复" ? "active" : "archived");
          assert.equal(canvas.archived_at === null, title === "归档后恢复");
          assert.equal(canvas.target_json.convergence.hub_paused, true);
          if (title === "归档审核") await hold(item.id, true);
          if (title === "归档在途") await sql`INSERT INTO jobs(project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${projectId}, ${id}, 'audit', 'pending', '{}')`;
        }
        ids.set(item.id, eligible);
      }
      await policy({ purge_enabled: false });
      assert.equal((await sweep({ dry_run: true })).canvas_artifacts_eligible_count, 0);
      assert.equal((await retentionModule.runSharedAssetRetentionCleanupPass({ runBlobGc: false })).canvasArtifactsPurgedCount, 0);
      await policy({ purge_enabled: true });
      const preview = await sweep({ dry_run: true });
      assert.equal(preview.canvas_artifacts_eligible_count, 3);
      const listed = await app.inject({ method: "GET", url: `${directory}?lifecycle=canvas_artifact&limit=100`, headers: auth });
      assert.equal(listed.statusCode, 200, listed.payload);
      const detached = listed.json().items.find((item: { id: string }) => item.id === unapproved.id);
      assert.deepEqual(detached.retention.hold_reasons, ["canvas_unfinished"]);
      assert.equal(detached.retention.eligible, false);
      for (const [title, reason] of [
        ["归档未到期", "within_retention_window"], ["归档审核", "review_hold"],
        ["归档在途", "active_job_candidate"], ["归档后恢复", "canvas_unfinished"],
      ]) {
        const asset = listed.json().items.find((item: { id: string }) => item.id === archivedIds.get(title));
        assert.deepEqual(asset.retention.hold_reasons, [reason], title);
      }
      for (const [id, eligible] of ids) {
        assert.equal(preview.purge_candidates.some((item: { asset_id: string }) => item.asset_id === id), eligible);
        const projection = listed.json().items.find((item: { id: string }) => item.id === id).retention;
        assert.equal(projection.action, "purge");
        assert.equal(projection.eligible, eligible);
      }
      const first = await sweep({ dry_run: true, limit: 1 });
      assert.equal(first.candidates.length + first.purge_candidates.length, 1);
      assert.equal((await sweep({ dry_run: false })).canvas_artifacts_purged_count, 0);
      const later = await upload("docs/newly-expired.txt", "预览后才到期");
      await sql`UPDATE shared_asset_versions SET created_at = now() - interval '120 days' WHERE asset_id = ${later.id}`;
      const manual = preview.purge_candidates.filter((item: { asset_id: string }) => item.asset_id === archivedIds.get("归档手动"));
      assert.equal(manual.length, 1);
      const confirmed = await sweep({ dry_run: false, limit: 1, confirm_archive: [], confirm_purge: manual });
      assert.equal(confirmed.canvas_artifacts_purged_count, 1);
      assert.equal(confirmed.archived_count, 0);
      assert.equal((await sql`SELECT status FROM shared_assets WHERE id = ${later.id}`)[0]?.status, "active");
      const remaining = await sql`SELECT id FROM shared_assets WHERE id = ANY(${[...archivedIds.values()]}::uuid[])`;
      assert.equal(remaining.some(row => row.id === archivedIds.get("归档手动")), false);
      assert.equal(remaining.some(row => row.id === archivedIds.get("归档巡检")), true);
      assert.equal((await retentionModule.runSharedAssetRetentionCleanupPass({ runBlobGc: false })).canvasArtifactsPurgedCount, 2);
      for (const [id, eligible] of ids) {
        assert.equal((await sql`SELECT id FROM shared_assets WHERE id = ${id}`).length, eligible ? 0 : 1);
      }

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

      // 并发 GC 在发布事务提交前看到旧孤儿；二次核查必须等待同一摘要锁。
      const { persistSkillSourceManifest } = await import("./job-skill-catalog.js");
      const manifest = { sourceId: randomUUID(), commitSha: null, catalog: [] };
      const hash = await sql.begin(tx => persistSkillSourceManifest(tx, manifest));
      await sql`UPDATE shared_asset_blobs SET created_at = now() - interval '2 hours' WHERE content_sha256 = ${hash}`;
      let racingGc: ReturnType<typeof blobGcModule.reclaimOrphanSharedAssetBlobs> | undefined;
      await sql.begin(async tx => {
        assert.equal(await persistSkillSourceManifest(tx, manifest), hash);
        let start!: () => void;
        const scanned = new Promise<void>(resolve => { start = resolve; });
        racingGc = blobGcModule.reclaimOrphanSharedAssetBlobs({
          db: sql, store, onBeforeVerifyCandidate: async key => { if (key === hash) start(); },
        });
        await Promise.race([scanned, racingGc.then(() => assert.fail("未命中并发窗口"))]);
        const [held] = await sql`SELECT NOT pg_try_advisory_xact_lock(hashtextextended(${"shared-asset-blob:" + hash}, 0)) AS blocked`;
        assert.equal(held.blocked, true);
        await tx`INSERT INTO skill_sources(id,name,repo_url,catalog_snapshot_hash)
          VALUES (${manifest.sourceId}, 'GC 并发发布', 'http://127.0.0.1/catalog', ${hash})`;
      });
      assert.ok((await racingGc)?.skippedReferenced);
      assert.equal(await store.exists(blobStoreModule.sharedAssetBlobUri(hash)), true);

      const knowledge = { title: "复用旧知识" };
      const reuse = await knowledgeBlobsModule.writeKnowledgeBlob(sql, knowledge);
      await sql.begin(tx => knowledgeBlobsModule.registerKnowledgeBlob(asSqlExecutor(tx), reuse.hash, reuse.bytes));
      await sql`UPDATE shared_asset_blobs SET created_at = now() - interval '2 hours' WHERE content_sha256 = ${reuse.hash}`;
      const refreshed = await blobGcModule.reclaimOrphanSharedAssetBlobs({
        db: sql, store, onBeforeVerifyCandidate: async key => {
          if (key === reuse.hash) await knowledgeBlobsModule.writeKnowledgeBlob(sql, knowledge);
        },
      });
      assert.ok(refreshed.skippedTooYoung);
      await sql.begin(tx => knowledgeBlobsModule.registerKnowledgeBlob(asSqlExecutor(tx), reuse.hash, reuse.bytes));

      // 对象已删但响应丢失，或延迟约束导致元数据提交失败：下一轮只对账，不再次删除。
      for (const failure of ["响应丢失", "提交失败"]) {
        const orphan = await knowledgeBlobsModule.writeKnowledgeBlob(sql, { failure });
        await sql.begin(tx => knowledgeBlobsModule.registerKnowledgeBlob(asSqlExecutor(tx), orphan.hash, orphan.bytes));
        const uri = blobStoreModule.sharedAssetBlobUri(orphan.hash);
        const originalBytes = await store.get(uri);
        await sql`UPDATE shared_asset_blobs SET created_at = now() - interval '2 hours' WHERE content_sha256 = ${orphan.hash}`;
        if (failure === "提交失败") {
          await sql.unsafe(`
            CREATE FUNCTION reject_gc_commit() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN RAISE EXCEPTION 'gc_commit_failed'; END $$;
            CREATE CONSTRAINT TRIGGER reject_gc_commit AFTER DELETE ON shared_asset_blobs
              DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_gc_commit()`);
        }
        let attempts = 0;
        const failingStore = {
          kind: store.kind, get: store.get.bind(store), put: store.put.bind(store),
          materializeLocal: store.materializeLocal.bind(store), exists: store.exists.bind(store),
          delete: async (key: string) => {
            attempts++;
            const deleted = await store.delete!(key);
            if (failure === "响应丢失") throw new Error("对象删除响应丢失");
            return deleted;
          },
        };
        const failed = await blobGcModule.reclaimOrphanSharedAssetBlobs({ store: failingStore });
        assert.equal(failed.failedCount, 1);
        assert.equal(await store.exists(uri), false);
        assert.equal((await sql`SELECT gc_pending FROM shared_asset_blobs WHERE content_sha256 = ${orphan.hash}`)[0]?.gc_pending, true);
        const blocked = await app.inject({
          method: "POST", url: directory, headers: {
            ...auth, "content-type": "application/octet-stream", "x-asset-key": "blocked.json",
            "x-asset-content-type": "application/json",
          }, payload: originalBytes,
        });
        assert.equal(blocked.statusCode, 503, blocked.payload);
        assert.equal(blocked.json().error, "asset_blob_gc_pending");
        if (failure === "提交失败") await sql.unsafe("DROP TRIGGER reject_gc_commit ON shared_asset_blobs; DROP FUNCTION reject_gc_commit()");
        const recovered = await blobGcModule.reclaimOrphanSharedAssetBlobs({ store: failingStore });
        assert.deepEqual(recovered.deletedHashes, [orphan.hash]);
        assert.equal(attempts, 1);
      }

      // 一个项目的写入失败不阻塞其他项目和全库回收。
      const broken = await upload("tmp/trigger.txt", "注入归档故障");
      const healthyId = randomUUID();
      const healthyAsset = randomUUID();
      await sql`INSERT INTO projects(id, name) VALUES (${healthyId}, '正常项目')`;
      await sql`INSERT INTO shared_assets(id,scope_type,project_id,logical_key,origin,status,current_version)
        VALUES (${healthyAsset},'project',${healthyId},'ok.txt','human','active',1)`;
      await sql`INSERT INTO shared_asset_versions(asset_id,version,content_sha256,bytes,content_type,origin)
        SELECT ${healthyAsset},1,content_sha256,bytes,content_type,origin FROM shared_asset_versions WHERE asset_id = ${broken.id}`;
      await sql`UPDATE shared_asset_versions SET created_at = now() - interval '120 days' WHERE asset_id IN (${healthyAsset},${broken.id})`;
      await sql.unsafe(`
        CREATE FUNCTION reject_project_archive() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF OLD.logical_key = 'tmp/trigger.txt' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER reject_project_archive BEFORE UPDATE ON shared_assets FOR EACH ROW EXECUTE FUNCTION reject_project_archive()`);
      const isolated = await retentionModule.runSharedAssetRetentionCleanupPass();
      assert.ok(isolated.blobGc);
      assert.equal((await sql`SELECT status FROM shared_assets WHERE id = ${healthyAsset}`)[0]?.status, "archived");
      assert.equal((await sql`SELECT status FROM shared_assets WHERE id = ${broken.id}`)[0]?.status, "active");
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
