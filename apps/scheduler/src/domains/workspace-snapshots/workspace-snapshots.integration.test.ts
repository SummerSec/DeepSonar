import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test(
    "workspace snapshots PG integration requires TEST_DATABASE_URL",
    { skip: "TEST_DATABASE_URL is not set" },
    () => {},
  );
} else {
  test(
    "workspace snapshots PG integration: freeze isolation, cross-canvas block, revoke, active-ref guard, and quota",
    async () => {
      const adminUrl = new URL(testDatabaseUrl);
      adminUrl.pathname = "/postgres";
      adminUrl.search = "";
      const admin = postgres(adminUrl.toString(), { max: 1 });
      const databaseName = `deepsonar_ws_snapshots_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const targetUrl = new URL(testDatabaseUrl);
      targetUrl.pathname = `/${databaseName}`;
      targetUrl.search = "";
      const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-pg-blob-"));
      let databaseCreated = false;
      let endSql: (() => Promise<unknown>) | null = null;
      let resetBlobStore: (() => void) | null = null;

      try {
        await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
        databaseCreated = true;
        process.env.DATABASE_URL = targetUrl.toString();
        process.env.BLOB_DIR = blobDir;
        process.env.BLOB_STORE = "fs";

        const [dbModule, blobStoreModule, wsModule] = await Promise.all([
          import("../../db.js"),
          import("../../blob-store/index.js"),
          import("./index.js"),
        ]);
        const { sql, migrate } = dbModule;
        endSql = () => sql.end({ timeout: 5 });
        blobStoreModule.setSharedAssetBlobStoreForTests(new blobStoreModule.LocalBlobStore(blobDir));
        resetBlobStore = () => blobStoreModule.setSharedAssetBlobStoreForTests(null);
        await migrate();

        const {
          archiveCanvasWorkspaceSnapshot,
          authorizeCanvasWorkspaceSnapshotAccess,
          downloadCanvasWorkspaceSnapshotArchive,
          listCanvasWorkspaceSnapshots,
          listProjectWorkspaceSnapshots,
          packFilesToWorkspaceSnapshotArchive,
          publishWorkspaceSnapshot,
          reapInactiveWorkspaceSnapshotsAndBlobs,
          recordJobWorkspaceSnapshots,
          resolveAndFreezeWorkspaceSnapshotForJob,
          resolveAndFreezeWorkspaceSnapshotsForJob,
          revokeCanvasWorkspaceSnapshot,
          workspaceSnapshotLimitsForKind,
          WorkspaceSnapshotError,
        } = wsModule;

        const projectA = randomUUID();
        const projectB = randomUUID();
        const canvasA = `ws-canvas-a-${randomUUID()}`;
        const canvasB = `ws-canvas-b-${randomUUID()}`;
        const job1 = randomUUID();
        const job2 = randomUUID();
        const attempt1 = randomUUID();
        const limits = workspaceSnapshotLimitsForKind("source_baseline");

        await sql`INSERT INTO projects (id, name) VALUES (${projectA}, 'ws-proj-a'), (${projectB}, 'ws-proj-b')`;
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasA}, ${projectA}, 'Canvas A'), (${canvasB}, ${projectA}, 'Canvas B')`;

        const archiveV1 = packFilesToWorkspaceSnapshotArchive(
          [{ path: "src/app.ts", bytes: Buffer.from("export const version = 1;\n") }],
          limits,
        );
        const v1 = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          rawArchive: archiveV1.archiveBytes,
          origin: "human",
          actor: "tester",
          sourceRevision: "rev-1",
        });
        assert.equal(v1.snapshot_version, 1);

        // 冻结 v1 到 job1（独立快照引用）
        const frozenV1 = await resolveAndFreezeWorkspaceSnapshotForJob(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotId: v1.id,
          expectedSha256: v1.content_sha256,
          roleKind: "role",
          roleName: "audit",
        });
        assert.equal(frozenV1.snapshot_version, 1);

        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${job1}, ${projectA}, ${canvasA}, 'audit', 'running', ${sql.json({ workspace_snapshots: [frozenV1] } as never)})`;
        await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${attempt1}, ${job1}, 1, 'active', 'agent.ready')`;
        await recordJobWorkspaceSnapshots(sql, job1, [frozenV1]);

        // 发布 v2 不影响已冻结 v1
        const archiveV2 = packFilesToWorkspaceSnapshotArchive(
          [{ path: "src/app.ts", bytes: Buffer.from("export const version = 2;\n") }],
          limits,
        );
        const v2 = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          rawArchive: archiveV2.archiveBytes,
          origin: "human",
          actor: "tester",
          sourceRevision: "rev-2",
        });
        assert.equal(v2.snapshot_version, 2);

        // 跨 Canvas 与跨项目越权硬拒
        await assert.rejects(
          () =>
            authorizeCanvasWorkspaceSnapshotAccess(sql, {
              projectId: projectA,
              canvasId: canvasB,
              snapshotId: v1.id,
              mode: "metadata",
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_scope_forbidden",
        );
        await assert.rejects(
          () =>
            authorizeCanvasWorkspaceSnapshotAccess(sql, {
              projectId: projectB,
              canvasId: canvasA,
              snapshotId: v1.id,
              mode: "content",
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_scope_forbidden",
        );

        // review / verify 可以冻结只读 source_baseline，且不会写入 findings/facts
        const reviewFrozen = await resolveAndFreezeWorkspaceSnapshotForJob(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotId: v1.id,
          roleKind: "system",
          roleName: "verify",
        });
        assert.equal(reviewFrozen.kind, "source_baseline");
        const [{ count: findingCount }] = await sql`SELECT COUNT(*)::int AS count FROM findings WHERE project_id = ${projectA}`;
        assert.equal(Number(findingCount), 0);

        // 活跃引用未结束时禁止归档与裸删除
        await assert.rejects(
          () => archiveCanvasWorkspaceSnapshot(sql, { projectId: projectA, canvasId: canvasA, snapshotId: v1.id }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_active_refs",
        );
        await assert.rejects(() => sql`DELETE FROM canvas_workspace_snapshots WHERE id = ${v1.id}`);

        // 撤销后立即阻断新冻结、新 provision 与正文下载，但如实返回不收回已运行 Job 副本
        const revoked = await revokeCanvasWorkspaceSnapshot(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotId: v1.id,
          reason: "leak_check",
        });
        assert.equal(revoked.new_delivery_blocked, true);
        assert.equal(revoked.existing_running_jobs_not_recalled, true);
        assert.equal(revoked.active_ref_count, 1);

        await assert.rejects(
          () =>
            downloadCanvasWorkspaceSnapshotArchive(sql, {
              projectId: projectA,
              canvasId: canvasA,
              snapshotId: v1.id,
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_revoked",
        );
        await assert.rejects(
          () =>
            resolveAndFreezeWorkspaceSnapshotForJob(sql, {
              projectId: projectA,
              canvasId: canvasA,
              snapshotId: v1.id,
              roleKind: "role",
              roleName: "audit",
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_revoked",
        );

        // 即使 Job 已终态，活跃 Attempt 仍阻止释放已撤销版本。
        await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${job1}`;
        const protectedGc = await reapInactiveWorkspaceSnapshotsAndBlobs({ retentionHours: 0 });
        assert.equal(protectedGc.purgedSnapshots, 0);
        assert.equal((await sql`SELECT job_id FROM job_workspace_snapshots WHERE snapshot_id=${v1.id}`).length, 1);
        await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${attempt1}`;
        const archivedV2 = await archiveCanvasWorkspaceSnapshot(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotId: v2.id,
        });
        assert.equal(archivedV2.snapshot.status, "archived");

        await assert.rejects(
          () =>
            publishWorkspaceSnapshot({
              projectId: projectA,
              canvasId: canvasA,
              rawArchive: archiveV2.archiveBytes,
              origin: "human",
              actor: "tester",
              canvasQuotaBytes: 1,
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_quota_exceeded",
        );

        // Slice 2: 发布 build_and_index_cache（human 与 agent 来源）与 analysis_context，并验证多类别冻结、盲审隔离与版本数上限
        const cacheArchive = packFilesToWorkspaceSnapshotArchive(
          [{ path: "compile_commands.json", bytes: Buffer.from("[]\n") }],
          workspaceSnapshotLimitsForKind("build_and_index_cache"),
        );
        const humanCache = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          kind: "build_and_index_cache",
          rawArchive: cacheArchive.archiveBytes,
          origin: "human",
          actor: "ci-preprocessor",
          toolchainDigest: "c".repeat(64),
          toolVersion: "clangd-18.1",
        });
        assert.equal(humanCache.kind, "build_and_index_cache");

        const contextArchive = packFilesToWorkspaceSnapshotArchive(
          [{ path: "attack-surface.md", bytes: Buffer.from("# Route Matrix\n") }],
          workspaceSnapshotLimitsForKind("analysis_context"),
        );
        const analysisCtx = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          kind: "analysis_context",
          rawArchive: contextArchive.archiveBytes,
          origin: "human",
          actor: "tester",
        });
        assert.equal(analysisCtx.kind, "analysis_context");

        // 版本数上限返回 413
        await assert.rejects(
          () =>
            publishWorkspaceSnapshot({
              projectId: projectA,
              canvasId: canvasA,
              kind: "analysis_context",
              rawArchive: contextArchive.archiveBytes,
              origin: "human",
              actor: "tester",
              maxVersionsPerKind: 1,
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_version_limit_exceeded",
        );

        // Worker 同时冻结多类只读快照；同类别重复冻结硬拒
        const v3Baseline = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          kind: "source_baseline",
          rawArchive: archiveV2.archiveBytes,
          origin: "human",
          actor: "tester",
        });
        const multiFrozen = await resolveAndFreezeWorkspaceSnapshotsForJob(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotIds: [v3Baseline.id, humanCache.id, analysisCtx.id],
          roleKind: "role",
          roleName: "audit",
        });
        assert.equal(multiFrozen.length, 3);
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${job2}, ${projectA}, ${canvasA}, 'audit', 'succeeded', ${sql.json({ workspace_snapshots: multiFrozen } as never)})`;
        await recordJobWorkspaceSnapshots(sql, job2, multiFrozen);

        const v4Baseline = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          kind: "source_baseline",
          rawArchive: archiveV2.archiveBytes,
          origin: "human",
          actor: "tester",
        });
        await assert.rejects(
          () =>
            resolveAndFreezeWorkspaceSnapshotsForJob(sql, {
              projectId: projectA,
              canvasId: canvasA,
              snapshotIds: [v3Baseline.id, v4Baseline.id],
              roleKind: "role",
              roleName: "audit",
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_duplicate_kind",
        );

        // 独立 verify/review 禁止挂载 analysis_context，但允许 human 预处理的 build_and_index_cache
        await assert.rejects(
          () =>
            resolveAndFreezeWorkspaceSnapshotsForJob(sql, {
              projectId: projectA,
              canvasId: canvasA,
              snapshotIds: [v3Baseline.id, analysisCtx.id],
              roleKind: "system",
              roleName: "verify",
            }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_role_forbidden",
        );
        const verifyWithHumanCache = await resolveAndFreezeWorkspaceSnapshotsForJob(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotIds: [v3Baseline.id, humanCache.id],
          roleKind: "system",
          roleName: "verify",
        });
        assert.equal(verifyWithHumanCache.length, 2);

        // 列表返回按 kind 筛选与引用统计
        const listedCaches = await listCanvasWorkspaceSnapshots(sql, {
          projectId: projectA,
          canvasId: canvasA,
          kind: "build_and_index_cache",
          includeInactive: true,
        });
        assert.equal(listedCaches.items.length, 1);
        assert.equal(listedCaches.items[0]?.total_ref_count, 1);
        assert.equal(listedCaches.items[0]?.active_ref_count, 0);

        // 项目级跨 Canvas 快照列表：分页、筛选、canvas_title、空态、绝不暴露 blob_uri (#2016)
        const canvasBArchive = packFilesToWorkspaceSnapshotArchive(
          [{ path: "b/index.ts", bytes: Buffer.from("export const b = 1;\n") }],
          workspaceSnapshotLimitsForKind("source_baseline"),
        );
        const canvasBSnap = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasB,
          kind: "source_baseline",
          rawArchive: canvasBArchive.archiveBytes,
          origin: "human",
          actor: "tester",
        });
        const projectAllPage1 = await listProjectWorkspaceSnapshots(sql, {
          projectId: projectA,
          limit: 2,
          offset: 0,
        });
        assert.equal(projectAllPage1.project_id, projectA);
        assert.equal(projectAllPage1.items.length, 2);
        assert.ok(projectAllPage1.total >= 3);
        assert.equal(projectAllPage1.has_more, true);
        assert.equal("blob_uri" in projectAllPage1.items[0]!, false);
        const projectAllPage2 = await listProjectWorkspaceSnapshots(sql, {
          projectId: projectA,
          limit: 2,
          offset: 2,
        });
        const page1Ids = new Set(projectAllPage1.items.map((item) => item.id));
        assert.ok(projectAllPage2.items.length >= 1);
        assert.equal(
          projectAllPage2.items.some((item) => page1Ids.has(item.id)),
          false,
          "second page must not repeat snapshot IDs from first page",
        );
        const unionIds = new Set([
          ...projectAllPage1.items.map((item) => item.id),
          ...projectAllPage2.items.map((item) => item.id),
        ]);
        assert.ok(unionIds.has(canvasBSnap.id), "paginated union must include canvas B snapshot");
        assert.equal(
          unionIds.size,
          projectAllPage1.items.length + projectAllPage2.items.length,
        );
        const projectCanvasBOnly = await listProjectWorkspaceSnapshots(sql, {
          projectId: projectA,
          canvasId: canvasB,
        });
        assert.equal(projectCanvasBOnly.total, 1);
        assert.equal(projectCanvasBOnly.items[0]?.id, canvasBSnap.id);
        assert.equal(projectCanvasBOnly.items[0]?.canvas_title, "Canvas B");
        assert.equal(projectCanvasBOnly.has_more, false);
        const projectCachesOnly = await listProjectWorkspaceSnapshots(sql, {
          projectId: projectA,
          kind: "build_and_index_cache",
          status: "active",
        });
        assert.equal(projectCachesOnly.total, 1);
        assert.equal(projectCachesOnly.items[0]?.canvas_title, "Canvas A");
        const projectEmpty = await listProjectWorkspaceSnapshots(sql, {
          projectId: projectB,
        });
        assert.equal(projectEmpty.total, 0);
        assert.equal(projectEmpty.items.length, 0);
        assert.equal(projectEmpty.has_more, false);

        // 已撤销版本和已归档版本都不占额度；最高版本被物理回收后也不能复用编号。
        const publish = (limits: { canvasQuotaBytes?: number; maxVersionsPerKind?: number }) => publishWorkspaceSnapshot({
          projectId: projectA, canvasId: canvasB, origin: "human", actor: "测试",
          rawArchive: canvasBArchive.archiveBytes, ...limits,
        });
        const quota = { canvasQuotaBytes: 2 * canvasBSnap.archive_bytes, maxVersionsPerKind: 2 };
        const second = await publish(quota);
        await assert.rejects(() => publish({ canvasQuotaBytes: quota.canvasQuotaBytes }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_canvas_quota_exceeded");
        await assert.rejects(() => publish({ maxVersionsPerKind: quota.maxVersionsPerKind }),
          (err: unknown) => err instanceof WorkspaceSnapshotError && err.code === "workspace_snapshot_version_limit_exceeded");
        await archiveCanvasWorkspaceSnapshot(sql, { projectId: projectA, canvasId: canvasB, snapshotId: second.id });
        const third = await publish(quota);
        assert.equal(third.snapshot_version, 3);
        await revokeCanvasWorkspaceSnapshot(sql, { projectId: projectA, canvasId: canvasB, snapshotId: third.id, reason: "测试" });
        const fourth = await publish(quota);
        assert.equal(fourth.snapshot_version, 4);
        await archiveCanvasWorkspaceSnapshot(sql, { projectId: projectA, canvasId: canvasB, snapshotId: fourth.id });

        // 超过宽限期、没有活跃引用和残留卷时回收快照与孤儿内容。
        const ephemeralArchive = packFilesToWorkspaceSnapshotArchive(
          [{ path: "ephemeral.txt", bytes: Buffer.from(`gc-target-${randomUUID()}\n`) }],
          workspaceSnapshotLimitsForKind("analysis_context"),
        );
        const ephemeralSnap = await publishWorkspaceSnapshot({
          projectId: projectA,
          canvasId: canvasA,
          kind: "analysis_context",
          rawArchive: ephemeralArchive.archiveBytes,
          origin: "human",
          actor: "tester",
        });
        await archiveCanvasWorkspaceSnapshot(sql, {
          projectId: projectA,
          canvasId: canvasA,
          snapshotId: ephemeralSnap.id,
        });
        const blobStore = blobStoreModule.getSharedAssetBlobStore();
        assert.equal(await blobStore.exists(ephemeralSnap.blob_uri), true);

        // 受管卷未释放时，GC 保留对应快照。
        const skippedGc = await reapInactiveWorkspaceSnapshotsAndBlobs({
          db: sql,
          blobStore,
          retentionHours: 0,
          liveVolumeSnapshotIds: new Set([v1.id, v2.id, ephemeralSnap.id, second.id, third.id, fourth.id]),
        });
        assert.equal(skippedGc.purgedSnapshots, 0);
        const [ephemeralBeforeRelease] = await sql`SELECT id FROM canvas_workspace_snapshots WHERE id = ${ephemeralSnap.id}`;
        assert.ok(ephemeralBeforeRelease);
        assert.equal(await blobStore.exists(ephemeralSnap.blob_uri), true);

        // 仅清理无挂载的过期快照。历史 Job 的挂载、元数据与内容须完整保留。
        const gcResult = await reapInactiveWorkspaceSnapshotsAndBlobs({
          db: sql,
          blobStore,
          retentionHours: 0,
        });
        assert.ok(gcResult.purgedSnapshots >= 1);
        assert.ok(gcResult.reclaimedBlobs >= 1);
        assert.equal(await blobStore.exists(ephemeralSnap.blob_uri), false);
        assert.equal((await sql`SELECT id FROM canvas_workspace_snapshots WHERE id = ${fourth.id}`).length, 0);
        const [v1StillExists] = await sql`SELECT id FROM canvas_workspace_snapshots WHERE id = ${v1.id}`;
        assert.ok(v1StillExists, "有历史 Job 引用的快照元数据不得被 GC 物理删除");
        assert.equal((await sql`SELECT 1 FROM job_workspace_snapshots WHERE snapshot_id = ${v1.id} AND job_id = ${job1}`).length, 1);
        assert.equal(await blobStore.exists(v1.blob_uri), true);
        const [history] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${job1}`;
        assert.deepEqual(history.agent_snapshot_json.workspace_snapshots, [frozenV1]);
        assert.equal((await publish(quota)).snapshot_version, 5);

        // 升级前清理审计没有类别和版本；上传与发布的成功审计仍能分别恢复历史高水位。
        const { insertAuditLog } = await import("../../audit.js");
        for (const [action, version] of [["workspace_snapshot.upload", 7], ["workspace_snapshot.publish", 9]] as const) {
          const base = { projectId: projectA, resourceType: "workspace_snapshot", resourceId: randomUUID(), result: "ok" } as const;
          const after = { canvas_id: canvasB, kind: "source_baseline", snapshot_version: version };
          await insertAuditLog(sql, { ...base, action, after });
          await insertAuditLog(sql, { ...base, action: "workspace_snapshot.purge_metadata",
            after: { canvas_id: canvasB, prior_status: "archived", content_sha256: canvasBSnap.content_sha256 } });
          await insertAuditLog(sql, { ...base, action, after: { ...after, kind: "analysis_context", snapshot_version: 99 } });
          await insertAuditLog(sql, { ...base, action, after: { ...after, snapshot_version: "损坏" } });
          await insertAuditLog(sql, { ...base, action, after: { ...after, snapshot_version: 1e15 } });
          assert.equal((await publish({})).snapshot_version, version + 1);
        }

        // 前一批刚核查过的隔离对象必须让位给尚未处理的孤儿，不能按创建时间反复占满批次。
        await sql`INSERT INTO workspace_snapshot_blobs
          (content_sha256, archive_bytes, unpacked_bytes, file_count, blob_uri, gc_pending, created_at, gc_checked_at)
          SELECT sha, 0, 0, 0, 'workspace-snapshots/sha256/00/' || sha, i <= 100,
                 now() - make_interval(mins => 102 - i), CASE WHEN i <= 100 THEN now() END
          FROM (SELECT i, lpad(to_hex(i), 64, '0') AS sha FROM generate_series(1, 101) i) hashes`;
        const batch = await reapInactiveWorkspaceSnapshotsAndBlobs();
        assert.equal(batch.reclaimedBlobs, 100);
        const [remaining] = await sql`SELECT gc_pending FROM workspace_snapshot_blobs WHERE content_sha256 LIKE '0000000000%'`;
        assert.equal(remaining.gc_pending, true);
        assert.equal((await reapInactiveWorkspaceSnapshotsAndBlobs()).reclaimedBlobs, 1);

        const invalidSha = "f".repeat(64);
        await sql`INSERT INTO workspace_snapshot_blobs(content_sha256, archive_bytes, unpacked_bytes, file_count, blob_uri)
          VALUES (${invalidSha}, 0, 0, 0, ${"workspace-snapshots/sha256/aa/" + invalidSha})`;
        assert.equal((await reapInactiveWorkspaceSnapshotsAndBlobs()).blobDeleteFailures, 1);
        const [invalid] = await sql`SELECT gc_checked_at, gc_pending FROM workspace_snapshot_blobs WHERE content_sha256 = ${invalidSha}`;
        assert.ok(invalid.gc_checked_at);
        assert.equal(invalid.gc_pending, false);
      } finally {
        resetBlobStore?.();
        if (endSql) await endSql();
        await rm(blobDir, { recursive: true, force: true });
        if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
        await admin.end();
      }
    },
  );
}
