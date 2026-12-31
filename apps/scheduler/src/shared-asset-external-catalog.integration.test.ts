import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";

const base = process.env.TEST_DATABASE_URL;

test(
  "#2013 外置冻结目录、画布工件隔离/提升、Barry04 保留与删除保护及 SummerSec 跨实例迁移",
  { skip: !base && "需要 TEST_DATABASE_URL" },
  async (t) => {
    const admin = postgres(base!, { max: 1 });
    const dbName = `shared_asset_ext_cat_${randomUUID().replaceAll("-", "")}`;
    const blobDir = await mkdtemp(join(tmpdir(), "ext-cat-blob-"));
    const transferDir = await mkdtemp(join(tmpdir(), "ext-cat-xfer-"));
    const url = new URL(base!);
    url.pathname = `/${dbName}`;
    await admin`CREATE DATABASE ${admin(dbName)}`;

    Object.assign(process.env, {
      DATABASE_URL: url.href,
      AGENT_MODE: "fake",
      BLOB_DIR: blobDir,
      BLOB_STORE: "fs",
      TRANSFER_DIR: transferDir,
      DEEPSONAR_AUTH_REQUIRED: "true",
    });

    const { sql, migrate } = await import("./db.js");
    const { default: Fastify } = await import("fastify");
    const app = Fastify();
    t.after(async () => {
      await app.close();
      await sql.end({ timeout: 5 });
      await admin`DROP DATABASE ${admin(dbName)}`;
      await admin.end();
      await rm(blobDir, { recursive: true, force: true });
      await rm(transferDir, { recursive: true, force: true });
    });

    await migrate();
    const { authHook, generateToken } = await import("./auth.js");
    const { registerRoutes } = await import("./routes.js");
    const {
      createSharedAsset,
      deleteSharedAsset,
      executeListSharedAssetsForJob,
      loadSharedAssetUsageProjections,
      resolveSharedAssetSelection,
    } = await import("./domains/shared-assets/index.js");
    const { runExport } = await import("./transfer/export.js");
    const { applyImport, buildPreview } = await import("./transfer/import.js");

    app.addHook("onRequest", authHook);
    await app.register((await import("@fastify/websocket")).default);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const canvasA = `canvas-a-${randomUUID().slice(0, 8)}`;
    const canvasB = `canvas-b-${randomUUID().slice(0, 8)}`;
    await sql`INSERT INTO projects(id, name) VALUES (${projectId}, '外置冻结目录验收项目')`;
    await sql`INSERT INTO canvases(id, project_id, title, target_json) VALUES
      (${canvasA}, ${projectId}, '画布A', '{"network_policy":{"allow_egress":false}}'::jsonb),
      (${canvasB}, ${projectId}, '画布B', '{"network_policy":{"allow_egress":false}}'::jsonb)`;

    const mintToken = async (pid: string | null, scopes: string[]) => {
      const key = generateToken();
      await sql`INSERT INTO api_tokens(name, project_id, token_prefix, token_hash, scopes)
        VALUES (${randomUUID()}, ${pid}, ${key.prefix}, ${key.hash}, ${scopes})`;
      return { authorization: `Bearer ${key.plaintext}` };
    };
    const writeHeaders = await mintToken(projectId, ["assets:read", "assets:write"]);

    // 1. 创建项目复用资产 + 画布A专属工件 + 一份旧内联引用专属资产
    const reusableAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "docs/reusable.txt",
      contentType: "text/plain",
      bytes: Buffer.from("reusable-content"),
      origin: "human",
      actor: "tester",
      lifecycle: "project_reusable",
      artifactRole: "config",
      domainTags: ["api", "baseline"],
    });
    const producerJob = randomUUID();
    const producerAttempt = randomUUID();
    const producerSandbox = `sbx-${randomUUID()}`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
      VALUES (${producerJob}, ${projectId}, ${canvasA}, 'audit', 'running', ${producerSandbox}, now() + interval '10 minutes', ${sql.json({ name: "audit", role_kind: "role" } as never)})`;
    await sql`INSERT INTO job_attempts(id, job_id, attempt_no, status, cancel_requested)
      VALUES (${producerAttempt}, ${producerJob}, 1, 'active', false)`;
    const canvasArtifact = await createSharedAsset({
      scope: "project",
      projectId,
      key: "tmp/canvas-a-note.txt",
      contentType: "text/plain",
      bytes: Buffer.from("canvas-a-only"),
      origin: "agent",
      actor: "agent-a",
      jobId: producerJob,
      attemptId: producerAttempt,
      sandboxId: producerSandbox,
      sourceCanvasId: canvasA,
      artifactRole: "evidence",
      domainTags: ["auth"],
    });
    assert.equal(canvasArtifact.lifecycle, "canvas_artifact");
    assert.equal(canvasArtifact.source_canvas_id, canvasA);

    // 2. 非 UUID 文本画布A可见该 canvas_artifact，画布B不可见；列表筛选与上传请求头接受文本画布 ID
    const uploadByCanvasRes = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/shared-assets`,
      headers: {
        ...writeHeaders,
        "content-type": "application/octet-stream",
        "x-asset-content-type": "text/plain",
        "x-asset-key": "tmp/header-canvas-text.txt",
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": canvasA,
      },
      payload: Buffer.from("header-canvas-text"),
    });
    assert.equal(uploadByCanvasRes.statusCode, 201, uploadByCanvasRes.body);
    assert.equal(uploadByCanvasRes.json().source_canvas_id, canvasA);
    const uploadedCanvasArtifactVersionId = String(uploadByCanvasRes.json().version_id);

    const listByCanvasRes = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/shared-assets?source_canvas_id=${encodeURIComponent(canvasA)}`,
      headers: writeHeaders,
    });
    assert.equal(listByCanvasRes.statusCode, 200);
    assert.ok(listByCanvasRes.json().items.some((item: { id: string }) => item.id === canvasArtifact.id));

    const selA = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasA,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    const selB = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasB,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.ok(selA.assets.some((a) => a.version_id === canvasArtifact.version_id));
    assert.ok(selA.assets.some((a) => a.version_id === uploadedCanvasArtifactVersionId));
    assert.equal(selB.assets.some((a) => a.version_id === canvasArtifact.version_id), false);
    assert.equal(selB.assets.some((a) => a.version_id === uploadedCanvasArtifactVersionId), false);
    assert.ok(selA.catalogRef);
    assert.equal(selA.compactAssets.length, 0);
    assert.equal(selA.catalogSummary.total_count, 3);
    assert.equal(selB.catalogSummary.total_count, 1);

    // 3. promote 后画布B可见，且新目录键与旧目录键不同（旧作业保留 canvas_artifact，新作业看到 project_reusable，第三作业复用新目录）
    const promoteRes = await app.inject({
      method: "POST",
      url: `/shared-assets/${canvasArtifact.id}/promote`,
      headers: writeHeaders,
    });
    assert.equal(promoteRes.statusCode, 200);
    const promotedBody = promoteRes.json();
    assert.equal(promotedBody.lifecycle, "project_reusable");

    const selAAfter = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasA,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    const selAAfter2 = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasA,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.notEqual(selAAfter.catalogRef, selA.catalogRef);
    assert.equal(selAAfter.catalogRef, selAAfter2.catalogRef);

    const oldJobList = await executeListSharedAssetsForJob(sql, {
      jobId: randomUUID(),
      attemptId: null,
      projectId,
      findingIds: [],
      snapshot: {
        shared_assets: selA.compactAssets,
        shared_assets_revision: selA.revision,
        shared_assets_catalog_ref: selA.catalogRef,
        shared_assets_isolation_mode: selA.isolationMode,
        shared_assets_policy: selA.policy,
      } as never,
      rawInput: { lifecycle: "project_reusable" },
    });
    const newJobList = await executeListSharedAssetsForJob(sql, {
      jobId: randomUUID(),
      attemptId: null,
      projectId,
      findingIds: [],
      snapshot: {
        shared_assets: selAAfter.compactAssets,
        shared_assets_revision: selAAfter.revision,
        shared_assets_catalog_ref: selAAfter.catalogRef,
        shared_assets_isolation_mode: selAAfter.isolationMode,
        shared_assets_policy: selAAfter.policy,
      } as never,
      rawInput: { lifecycle: "project_reusable" },
    });
    assert.equal(oldJobList.assets.some((a) => a.version_id === canvasArtifact.version_id), false);
    assert.ok(newJobList.assets.some((a) => a.version_id === canvasArtifact.version_id));

    const selBAfter = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasB,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.ok(selBAfter.assets.some((a) => a.version_id === canvasArtifact.version_id));

    // 4. 两个活跃 Job 共享同一外置冻结目录（去重验证 + Barry04 未绑定到期候选 2 -> 1 -> 0）
    const selShared1 = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasB,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    const selShared2 = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasB,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.equal(selShared1.catalogRef, selShared2.catalogRef);
    const [{ cat_count }] = await sql<[{ cat_count: number }]>`
      SELECT COUNT(*)::int AS cat_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${selShared1.catalogRef!}`;
    assert.equal(cat_count, 1);

    const job1 = randomUUID();
    const job2 = randomUUID();
    const snapCompact = {
      name: "audit",
      role_kind: "role",
      platform_tools: ["list_shared_assets", "request_shared_asset"],
      shared_assets: selShared1.compactAssets,
      shared_assets_revision: selShared1.revision,
      shared_assets_catalog_ref: selShared1.catalogRef,
      shared_assets_catalog_summary: selShared1.catalogSummary,
      shared_assets_isolation_mode: selShared1.isolationMode,
      shared_assets_policy: selShared1.policy,
    };
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
      (${job1}, ${projectId}, ${canvasB}, 'audit', 'running', ${sql.json(snapCompact as never)}),
      (${job2}, ${projectId}, ${canvasB}, 'audit', 'pending', ${sql.json(snapCompact as never)})`;

    // 把 reusableAsset 版本创建日期设为 120 天前，验证 Barry04 保留计数 2 -> 1 -> 0
    await sql`UPDATE shared_asset_versions SET created_at = now() - interval '120 days' WHERE id = ${String(reusableAsset.version_id)}`;
    const checkRetention = async () => {
      const map = await loadSharedAssetUsageProjections(sql, [{
        id: String(reusableAsset.id),
        scope_type: "project",
        project_id: projectId,
        status: "active",
      }]);
      return map.get(String(reusableAsset.id))!.retention;
    };
    let r = await checkRetention();
    assert.ok(r.hold_reasons.includes("active_job_candidate"));
    assert.equal(r.eligible, false);

    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${job1}`;
    r = await checkRetention();
    assert.ok(r.hold_reasons.includes("active_job_candidate"));
    assert.equal(r.eligible, false);

    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${job2}`;
    r = await checkRetention();
    assert.equal(r.hold_reasons.includes("active_job_candidate"), false);
    assert.equal(r.eligible, true);

    // 5. 混合历史内联快照与外置目录快照：deleteSharedAsset 均应归档保护
    const legacyOnly = await createSharedAsset({
      scope: "project",
      projectId,
      key: "legacy/inline.txt",
      contentType: "text/plain",
      bytes: Buffer.from("legacy-inline"),
      origin: "human",
      actor: "tester",
    });
    const legacyJob = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
      (${legacyJob}, ${projectId}, ${canvasA}, 'audit', 'succeeded', ${sql.json({
        name: "audit",
        shared_assets: [{ asset_id: legacyOnly.id, version_id: legacyOnly.version_id }],
      } as never)})`;
    const delLegacy = await deleteSharedAsset(String(legacyOnly.id), { expectedVersionId: String(legacyOnly.version_id) });
    assert.equal(delLegacy.mode, "archived");
    const delExternal = await deleteSharedAsset(String(reusableAsset.id), { expectedVersionId: String(reusableAsset.version_id) });
    assert.equal(delExternal.mode, "archived");

    // 6. 归档后，list_shared_assets 实时隐藏已归档候选（不泄露）
    const listedAfterArchive = await executeListSharedAssetsForJob(sql, {
      jobId: job1,
      attemptId: null,
      projectId,
      findingIds: [],
      snapshot: snapCompact as never,
      rawInput: {},
    });
    assert.equal(listedAfterArchive.assets.some((a) => a.version_id === reusableAsset.version_id), false);

    // 7. SummerSec 跨实例导出 -> 导入 -> 核对历史外置目录且不写入目标活跃 shared_assets；缺失目录标 unavailable
    // 导出前结束生产工件用的 producerJob 与关联 attempt，满足 custom+tasks 静默项目一致性检查。
    await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${producerAttempt}`;
    await sql`UPDATE jobs SET status = 'succeeded', finished_at = now(), lease_expires_at = null WHERE id = ${producerJob}`;
    const [{ active_job_count }] = await sql<[{ active_job_count: number }]>`
      SELECT COUNT(*)::int AS active_job_count FROM jobs
      WHERE project_id = ${projectId} AND status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')`;
    assert.equal(active_job_count, 0, "导出前项目活动作业数必须为 0");

    const missingRefJob = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
      (${missingRefJob}, ${projectId}, ${canvasB}, 'audit', 'succeeded', ${sql.json({
        name: "audit",
        shared_assets: [],
        shared_assets_catalog_ref: "rev-does-not-exist",
        shared_assets_catalog_summary: {
          total_count: 7,
          initial_delivery_count: 0,
          explicit_count: 0,
          unclassified_count: 0,
          unclassified_agent_count: 0,
        },
      } as never)})`;

    const exportId = randomUUID();
    await sql`INSERT INTO data_exports(id, project_id, scope, preset, modules_json, status, options_json)
      VALUES (${exportId}, ${projectId}, 'project', 'custom', ${sql.json(["tasks"] as never)}, 'pending', '{}'::jsonb)`;
    await runExport(exportId);
    const [exp] = await sql`SELECT status, artifact_uri, artifact_sha256, error FROM data_exports WHERE id = ${exportId}`;
    assert.equal(exp.status, "succeeded", String(exp.error ?? ""));

    const importId = randomUUID();
    await sql`INSERT INTO data_imports(id, status, source_artifact_uri, source_sha256, selected_modules_json)
      VALUES (${importId}, 'uploaded', ${exp.artifact_uri}, ${exp.artifact_sha256}, ${sql.json(["tasks"] as never)})`;
    const preview = await buildPreview(importId);
    assert.ok((preview.counts.shared_asset_frozen_catalogs as number) >= 1);
    assert.ok(preview.warnings.some((w) => w.includes("unavailable")));

    const imported = await applyImport(importId, { mode: "create_new", project_name: "导入项目-2013" }, true);
    const [{ live_count }] = await sql<[{ live_count: number }]>`
      SELECT COUNT(*)::int AS live_count FROM shared_assets
      WHERE project_id = ${imported.project_id} AND status = 'active'`;
    assert.equal(live_count, 0);

    const [{ imported_cat_count }] = await sql<[{ imported_cat_count: number }]>`
      SELECT COUNT(*)::int AS imported_cat_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${imported.project_id} AND selection_revision = ${selShared1.catalogRef!}`;
    assert.equal(imported_cat_count, 1);

    const [importedMissingJob] = await sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
      SELECT agent_snapshot_json FROM jobs
      WHERE project_id = ${imported.project_id}
        AND agent_snapshot_json->>'shared_assets_catalog_ref' = 'rev-does-not-exist'`;
    assert.ok(importedMissingJob);
    assert.equal(importedMissingJob.agent_snapshot_json.shared_assets_catalog_resolution, "unavailable");
    assert.equal(
      (importedMissingJob.agent_snapshot_json.shared_assets_catalog_summary as Record<string, unknown>).total_count,
      7,
    );

    // 8. 导入项目重新导出后仍保留 unavailable 与历史声明计数
    const reExportId = randomUUID();
    await sql`INSERT INTO data_exports(id, project_id, scope, preset, modules_json, status, options_json)
      VALUES (${reExportId}, ${imported.project_id}, 'project', 'custom', ${sql.json(["tasks"] as never)}, 'pending', '{}'::jsonb)`;
    await runExport(reExportId);
    const [reExp] = await sql`SELECT status, error, artifact_uri FROM data_exports WHERE id = ${reExportId}`;
    assert.equal(reExp.status, "succeeded", String(reExp.error ?? ""));
    assert.ok(reExp.artifact_uri, "重导出必须生成归档文件 URI");

    const { loadPackFile, openDeepsonarPack, readJsonl, writeDeepsonarPack } = await import("./transfer/pack.js");
    const origPack = await openDeepsonarPack(await loadPackFile(String(reExp.artifact_uri)));
    const reExportedJobs = readJsonl(origPack.files, "data/jobs.jsonl");
    const reExportedMissingJob = reExportedJobs.find((row) => {
      const snap = row.agent_snapshot_json as Record<string, unknown> | undefined;
      return snap?.shared_assets_catalog_ref === "rev-does-not-exist";
    });
    assert.ok(reExportedMissingJob, "重导出归档必须保留引用缺失目录的作业");
    const reExportedSnap = reExportedMissingJob.agent_snapshot_json as Record<string, unknown>;
    assert.equal(reExportedSnap.shared_assets_catalog_resolution, "unavailable");
    assert.equal((reExportedSnap.shared_assets_catalog_summary as Record<string, unknown>).total_count, 7);

    // 9. 导入包中 item_count 不符的冻结目录须被拒绝并标引用作业为 unavailable
    const reExportedCanvases = readJsonl(origPack.files, "data/canvases.jsonl");
    const reExportedCanvasId = String(reExportedCanvases[0]?.source_id ?? "");
    assert.ok(reExportedCanvasId, "重导出归档必须包含画布记录");
    const badRev = "rev-corrupted-count";
    const badFiles = new Map(origPack.files);
    badFiles.delete("checksums.sha256");
    badFiles.delete("manifest.json");
    const catKey = "data/shared_asset_frozen_catalogs.jsonl";
    const prevCats = badFiles.get(catKey)?.toString("utf8") ?? "";
    badFiles.set(
      catKey,
      Buffer.from(`${prevCats}${prevCats && !prevCats.endsWith("\n") ? "\n" : ""}${JSON.stringify({ selection_revision: badRev, item_count: 2, items_json: [{ asset_id: "a1", version_id: "v1" }] })}\n`),
    );
    const jobsKey = "data/jobs.jsonl";
    const prevJobs = badFiles.get(jobsKey)?.toString("utf8") ?? "";
    badFiles.set(
      jobsKey,
      Buffer.from(`${prevJobs}${prevJobs && !prevJobs.endsWith("\n") ? "\n" : ""}${JSON.stringify({
        source_id: randomUUID(),
        source_canvas_id: reExportedCanvasId,
        type: "audit",
        status: "succeeded",
        agent_snapshot_json: {
          name: "audit",
          shared_assets: [],
          shared_assets_catalog_ref: badRev,
          shared_assets_catalog_summary: { total_count: 2, initial_delivery_count: 0, explicit_count: 0, unclassified_count: 0, unclassified_agent_count: 0 },
        },
      })}\n`),
    );
    const badPackPath = join(transferDir, "bad-catalog.deepsonarpack");
    const badWritten = await writeDeepsonarPack(
      [...badFiles.entries()].map(([path, content]) => ({ path, content })),
      origPack.manifest,
      badPackPath,
    );
    const badImportId = randomUUID();
    await sql`INSERT INTO data_imports(id, status, source_artifact_uri, source_sha256, selected_modules_json)
      VALUES (${badImportId}, 'uploaded', ${badPackPath}, ${badWritten.sha256}, ${sql.json(["tasks"] as never)})`;
    const badPreview = await buildPreview(badImportId);
    assert.ok(badPreview.warnings.some((w) => w.includes("校验失败")));
    assert.ok(badPreview.warnings.some((w) => w.includes("unavailable")));
    const badApplied = await applyImport(badImportId, { mode: "create_new", project_name: "损坏目录导入-2013" }, true);
    assert.ok(badApplied.warnings.some((w) => w.includes("校验失败")));
    const [{ bad_cat_count }] = await sql<[{ bad_cat_count: number }]>`
      SELECT COUNT(*)::int AS bad_cat_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${badApplied.project_id} AND selection_revision = ${badRev}`;
    assert.equal(bad_cat_count, 0);
    const [badJob] = await sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
      SELECT agent_snapshot_json FROM jobs
      WHERE project_id = ${badApplied.project_id}
        AND agent_snapshot_json->>'shared_assets_catalog_ref' = ${badRev}`;
    assert.ok(badJob);
    assert.equal(badJob.agent_snapshot_json.shared_assets_catalog_resolution, "unavailable");

    // 9b. 导入包中同 revision 内容冲突或「先坏后好」重复目录均须在预览阶段报 conflict/unavailable，并在落库时整组拒收
    const conflictRev = "rev-conflict-dup";
    const badFirstRev = "rev-conflict-bad-first";
    const conflictFiles = new Map(origPack.files);
    conflictFiles.delete("checksums.sha256");
    conflictFiles.delete("manifest.json");
    const prevConflictCats = conflictFiles.get(catKey)?.toString("utf8") ?? "";
    conflictFiles.set(
      catKey,
      Buffer.from(
        `${prevConflictCats}${prevConflictCats && !prevConflictCats.endsWith("\n") ? "\n" : ""}`
        + `${JSON.stringify({ selection_revision: conflictRev, item_count: 1, items_json: [{ asset_id: "a1", version_id: "v1" }] })}\n`
        + `${JSON.stringify({ selection_revision: conflictRev, item_count: 1, items_json: [{ asset_id: "a2", version_id: "v2" }] })}\n`
        + `${JSON.stringify({ selection_revision: badFirstRev, item_count: 99, items_json: [{ asset_id: "bad", version_id: "bad" }] })}\n`
        + `${JSON.stringify({ selection_revision: badFirstRev, item_count: 1, items_json: [{ asset_id: "ok", version_id: "ok" }] })}\n`,
      ),
    );
    const prevConflictJobs = conflictFiles.get(jobsKey)?.toString("utf8") ?? "";
    conflictFiles.set(
      jobsKey,
      Buffer.from(`${prevConflictJobs}${prevConflictJobs && !prevConflictJobs.endsWith("\n") ? "\n" : ""}${JSON.stringify({
        source_id: randomUUID(),
        source_canvas_id: reExportedCanvasId,
        type: "audit",
        status: "succeeded",
        agent_snapshot_json: {
          name: "audit",
          shared_assets: [],
          shared_assets_catalog_ref: conflictRev,
          shared_assets_catalog_summary: { total_count: 1, initial_delivery_count: 0, explicit_count: 0, unclassified_count: 0, unclassified_agent_count: 0 },
        },
      })}\n${JSON.stringify({
        source_id: randomUUID(),
        source_canvas_id: reExportedCanvasId,
        type: "audit",
        status: "succeeded",
        agent_snapshot_json: {
          name: "audit",
          shared_assets: [],
          shared_assets_catalog_ref: badFirstRev,
          shared_assets_catalog_summary: { total_count: 1, initial_delivery_count: 0, explicit_count: 0, unclassified_count: 0, unclassified_agent_count: 0 },
        },
      })}\n`),
    );
    const conflictPackPath = join(transferDir, "conflict-catalog.deepsonarpack");
    const conflictWritten = await writeDeepsonarPack(
      [...conflictFiles.entries()].map(([path, content]) => ({ path, content })),
      origPack.manifest,
      conflictPackPath,
    );
    const conflictImportId = randomUUID();
    await sql`INSERT INTO data_imports(id, status, source_artifact_uri, source_sha256, selected_modules_json)
      VALUES (${conflictImportId}, 'uploaded', ${conflictPackPath}, ${conflictWritten.sha256}, ${sql.json(["tasks"] as never)})`;
    const conflictPreview = await buildPreview(conflictImportId);
    assert.ok(conflictPreview.conflicts.some((c) => c.key === `shared_asset_frozen_catalog:${conflictRev}` && c.message.includes("拒收")));
    assert.ok(conflictPreview.conflicts.some((c) => c.key === `shared_asset_frozen_catalog:${badFirstRev}` && c.message.includes("拒收")));
    assert.ok(conflictPreview.warnings.some((w) => w.includes("unavailable")));
    const conflictApplied = await applyImport(conflictImportId, { mode: "create_new", project_name: "冲突目录导入-2013" }, true);
    const [{ conflict_cat_count }] = await sql<[{ conflict_cat_count: number }]>`
      SELECT COUNT(*)::int AS conflict_cat_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${conflictApplied.project_id} AND selection_revision IN (${conflictRev}, ${badFirstRev})`;
    assert.equal(conflict_cat_count, 0);
    const [conflictJob] = await sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
      SELECT agent_snapshot_json FROM jobs
      WHERE project_id = ${conflictApplied.project_id}
        AND agent_snapshot_json->>'shared_assets_catalog_ref' = ${conflictRev}`;
    assert.ok(conflictJob);
    assert.equal(conflictJob.agent_snapshot_json.shared_assets_catalog_resolution, "unavailable");
    const [badFirstJob] = await sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
      SELECT agent_snapshot_json FROM jobs
      WHERE project_id = ${conflictApplied.project_id}
        AND agent_snapshot_json->>'shared_assets_catalog_ref' = ${badFirstRev}`;
    assert.ok(badFirstJob);
    assert.equal(badFirstJob.agent_snapshot_json.shared_assets_catalog_resolution, "unavailable");

    // 9c. 跨实例导出遇到数据库内损坏的冻结目录时须严格跳过并标 unavailable，不得静默洗白导出
    const corruptExportProjectId = randomUUID();
    const corruptExportCanvasId = `canvas-corrupt-${randomUUID().slice(0, 8)}`;
    const corruptExportRev = "rev-corrupt-export";
    const corruptSummary = { total_count: 2, initial_delivery_count: 1, explicit_count: 1, unclassified_count: 0, unclassified_agent_count: 0 };
    await sql`INSERT INTO projects(id, name) VALUES (${corruptExportProjectId}, '损坏目录导出校验项目')`;
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES (${corruptExportCanvasId}, ${corruptExportProjectId}, '损坏目录画布', '{"network_policy":{"allow_egress":false}}'::jsonb)`;
    await sql`INSERT INTO shared_asset_frozen_catalogs(project_id, selection_revision, item_count, items_json)
      VALUES (${corruptExportProjectId}, ${corruptExportRev}, 2, ${sql.json([{ key: "missing-identity.txt" }] as never)})`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, finished_at, agent_snapshot_json)
      VALUES (${randomUUID()}, ${corruptExportProjectId}, ${corruptExportCanvasId}, 'audit', 'succeeded', now(), ${sql.json({
        name: "audit",
        shared_assets: [],
        shared_assets_catalog_ref: corruptExportRev,
        shared_assets_catalog_summary: corruptSummary,
      } as never)})`;
    const corruptExportId = randomUUID();
    await sql`INSERT INTO data_exports(id, project_id, scope, preset, modules_json, status, options_json)
      VALUES (${corruptExportId}, ${corruptExportProjectId}, 'project', 'custom', ${sql.json(["tasks"] as never)}, 'pending', '{}'::jsonb)`;
    await runExport(corruptExportId);
    const [corruptExp] = await sql<Array<{ status: string; artifact_uri: string; artifact_sha256: string; error: string | null }>>`
      SELECT status, artifact_uri, artifact_sha256, error FROM data_exports WHERE id = ${corruptExportId}`;
    assert.equal(corruptExp?.status, "succeeded", String(corruptExp?.error ?? ""));
    const corruptExportPack = await openDeepsonarPack(await loadPackFile(String(corruptExp.artifact_uri)));
    const corruptExportCats = corruptExportPack.files.get(catKey)?.toString("utf8") ?? "";
    assert.equal(corruptExportCats.includes(corruptExportRev), false, "损坏的冻结目录不得被洗白导出");
    const corruptWarnings = Array.isArray(corruptExportPack.manifest.warnings) ? corruptExportPack.manifest.warnings.map(String) : [];
    assert.ok(corruptWarnings.some((w) => w.includes("校验失败") && w.includes("unavailable")));
    const corruptExportedJob = readJsonl(corruptExportPack.files, jobsKey).find((row) => {
      const snap = row.agent_snapshot_json as Record<string, unknown> | undefined;
      return snap?.shared_assets_catalog_ref === corruptExportRev;
    });
    assert.ok(corruptExportedJob);
    const corruptExportedSnap = corruptExportedJob.agent_snapshot_json as Record<string, unknown>;
    assert.equal(corruptExportedSnap.shared_assets_catalog_resolution, "unavailable");
    assert.deepEqual(corruptExportedSnap.shared_assets_catalog_summary, corruptSummary);
    const corruptReimportId = randomUUID();
    await sql`INSERT INTO data_imports(id, status, source_artifact_uri, source_sha256, selected_modules_json)
      VALUES (${corruptReimportId}, 'uploaded', ${corruptExp.artifact_uri}, ${corruptExp.artifact_sha256}, ${sql.json(["tasks"] as never)})`;
    const corruptReimportPreview = await buildPreview(corruptReimportId);
    assert.ok(corruptReimportPreview.warnings.some((w) => w.includes("unavailable")));
    const corruptReimported = await applyImport(corruptReimportId, { mode: "create_new", project_name: "损坏目录回导-2013" }, true);
    const [{ corrupt_reimport_cat_count }] = await sql<[{ corrupt_reimport_cat_count: number }]>`
      SELECT COUNT(*)::int AS corrupt_reimport_cat_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${corruptReimported.project_id} AND selection_revision = ${corruptExportRev}`;
    assert.equal(corrupt_reimport_cat_count, 0);
    const [corruptReimportedJob] = await sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
      SELECT agent_snapshot_json FROM jobs
      WHERE project_id = ${corruptReimported.project_id}
        AND agent_snapshot_json->>'shared_assets_catalog_ref' = ${corruptExportRev}`;
    assert.ok(corruptReimportedJob);
    assert.equal(corruptReimportedJob.agent_snapshot_json.shared_assets_catalog_resolution, "unavailable");
    assert.deepEqual(corruptReimportedJob.agent_snapshot_json.shared_assets_catalog_summary, corruptSummary);

    // 10. 大目录（≥200 候选）精简快照保持 KB 级，summary.total_count >= 200
    const largeProjectId = randomUUID();
    const largeCanvasId = `canvas-large-${randomUUID().slice(0, 8)}`;
    await sql`INSERT INTO projects(id, name) VALUES (${largeProjectId}, '大目录精简快照测试项目')`;
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES (${largeCanvasId}, ${largeProjectId}, '大目录画布', '{"network_policy":{"allow_egress":false}}'::jsonb)`;
    const dummySha = "a".repeat(64);
    await sql`INSERT INTO shared_asset_blobs(content_sha256, bytes, content_type, blob_uri)
      VALUES (${dummySha}, 16, 'text/plain', 'blobs/dummy-large')
      ON CONFLICT (content_sha256) DO NOTHING`;
    for (let i = 0; i < 205; i += 1) {
      const aid = randomUUID();
      const vid = randomUUID();
      const key = `bulk/item-${String(i).padStart(3, "0")}.txt`;
      await sql`INSERT INTO shared_assets(id, scope_type, project_id, logical_key, origin, immutable, status, current_version, lifecycle, artifact_role, domain_tags_json, created_by)
        VALUES (${aid}, 'project', ${largeProjectId}, ${key}, 'human', true, 'active', 1, 'project_reusable', 'evidence', ${sql.json(["bulk"] as never)}, 'tester')`;
      await sql`INSERT INTO shared_asset_versions(id, asset_id, version, content_sha256, bytes, content_type, origin, created_by)
        VALUES (${vid}, ${aid}, 1, ${dummySha}, 16, 'text/plain', 'human', 'tester')`;
    }
    const largeSel = await resolveSharedAssetSelection(sql, largeProjectId, [], {
      canvasId: largeCanvasId,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.ok(largeSel.catalogSummary.total_count >= 200);
    assert.ok(Buffer.byteLength(JSON.stringify(largeSel.compactAssets), "utf8") < 4096);
    assert.ok(largeSel.catalogRef);

    // 11. 归档后 request_shared_asset 实时拒绝；跨画布 canvas_artifact 拒绝；跨画布 superseded 防泄露；跨画布同名覆盖与人工降级拒绝；publisher 同会话闭环
    const { executeRequestSharedAsset, SharedAssetInputValidationError, updateSharedAsset } = await import("./domains/shared-assets/index.js");
    const { SharedAssetDeliveryRejectionError } = await import("./domains/shared-assets/on-demand-delivery.js");
    const { beginEffect, createAttempt } = await import("./domains/job-attempt/application.js");
    const { CONTROL_INPUT_ERROR_CODES, ControlInputError } = await import("./control-input.js");
    const { createSharedAssetPublisher, sharedAssetPublishControlError, sharedAssetSourceReadControlError } = await import("./shared-asset-publish-control.js");
    const reqJob = randomUUID();
    const reqGen = randomUUID();
    const reqCanvas = `canvas-req-${randomUUID().slice(0, 8)}`;
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES (${reqCanvas}, ${projectId}, '按需请求画布', '{"network_policy":{"allow_egress":false}}'::jsonb)`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${reqJob}, ${projectId}, ${reqCanvas}, 'audit', 'running', ${sql.json(snapCompact as never)})`;
    const reqAttemptRow = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, reqJob));
    const reqAttempt = String(reqAttemptRow.id);
    await sql.begin((tx) => beginEffect(tx as unknown as typeof sql, reqAttempt, {
      effectId: "provision:1",
      kind: "provision",
      resourceIdentity: {
        job_id: reqJob,
        attempt_id: reqAttempt,
        shared_assets_generation: reqGen,
      },
      intent: { image_ref: "test", network: "none" },
    }));
    const noopRuntime = {
      publish: async () => {
        throw new Error("should_not_publish_denied_asset");
      },
      reconcile: async () => {
        throw new Error("should_not_reconcile_denied_asset");
      },
    };
    await assert.rejects(
      () => executeRequestSharedAsset({
        db: sql,
        jobId: reqJob,
        jobType: "audit",
        attemptId: reqAttempt,
        projectId,
        snapshot: snapCompact as never,
        volumeGeneration: reqGen,
        runtime: noopRuntime,
        materializeBlob: async () => {
          throw new Error("should_not_materialize_denied_asset");
        },
      }, {
        rawPayload: {
          version_id: String(reusableAsset.version_id),
          content_sha256: String(reusableAsset.content_sha256),
          reason: "已归档资产应拒绝交付",
        },
        idempotencyKey: randomUUID(),
      }),
      (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
        && err.rejection.errorCode === CONTROL_INPUT_ERROR_CODES.sharedAssetUnavailable,
    );
    const crossCanvasAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "tmp/cross-canvas-only.txt",
      contentType: "text/plain",
      bytes: Buffer.from("cross-canvas-secret"),
      origin: "human",
      actor: "tester",
      lifecycle: "canvas_artifact",
      sourceCanvasId: canvasA,
    });
    const reqCanvasSel = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: reqCanvas,
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.equal(reqCanvasSel.assets.some((a) => a.version_id === crossCanvasAsset.version_id), false);
    const reqCanvasSnap = {
      name: "audit",
      role_kind: "role",
      platform_tools: ["list_shared_assets", "request_shared_asset"],
      shared_assets: reqCanvasSel.compactAssets,
      shared_assets_revision: reqCanvasSel.revision,
      shared_assets_catalog_ref: reqCanvasSel.catalogRef,
      shared_assets_catalog_summary: reqCanvasSel.catalogSummary,
      shared_assets_isolation_mode: reqCanvasSel.isolationMode,
      shared_assets_policy: reqCanvasSel.policy,
    };
    const crossReqJob = randomUUID();
    const crossReqGen = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${crossReqJob}, ${projectId}, ${reqCanvas}, 'audit', 'running', ${sql.json(reqCanvasSnap as never)})`;
    const crossAttemptRow = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, crossReqJob));
    const crossAttempt = String(crossAttemptRow.id);
    await sql.begin((tx) => beginEffect(tx as unknown as typeof sql, crossAttempt, {
      effectId: "provision:1",
      kind: "provision",
      resourceIdentity: {
        job_id: crossReqJob,
        attempt_id: crossAttempt,
        shared_assets_generation: crossReqGen,
      },
      intent: { image_ref: "test", network: "none" },
    }));
    await assert.rejects(
      () => executeRequestSharedAsset({
        db: sql,
        jobId: crossReqJob,
        jobType: "audit",
        attemptId: crossAttempt,
        projectId,
        snapshot: reqCanvasSnap as never,
        volumeGeneration: crossReqGen,
        runtime: noopRuntime,
        materializeBlob: async () => {
          throw new Error("should_not_materialize_denied_asset");
        },
      }, {
        rawPayload: {
          version_id: String(crossCanvasAsset.version_id),
          content_sha256: String(crossCanvasAsset.content_sha256),
          reason: "跨画布工件应拒绝交付",
        },
        idempotencyKey: randomUUID(),
      }),
      (err: unknown) => err instanceof ControlInputError
        && err.code === CONTROL_INPUT_ERROR_CODES.invalidSharedAssetRef,
    );

    // 跨画布 Agent 不得覆写或隐式提升其他画布的专属 canvas_artifact
    const agentCanvasAJob = randomUUID();
    const agentCanvasASandbox = `sbx-${randomUUID()}`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
      VALUES (${agentCanvasAJob}, ${projectId}, ${canvasA}, 'audit', 'running', ${agentCanvasASandbox}, now() + interval '10 minutes', ${sql.json({ name: "audit", role_kind: "role" } as never)})`;
    const agentCanvasAAttempt = String((await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, agentCanvasAJob))).id);
    const canvasAExclusiveV1 = await createSharedAsset({
      scope: "project",
      projectId,
      key: "tmp/canvas-a-exclusive.txt",
      contentType: "text/plain",
      bytes: Buffer.from("canvas-a-private"),
      origin: "agent",
      actor: "agent-a",
      jobId: agentCanvasAJob,
      attemptId: agentCanvasAAttempt,
      sandboxId: agentCanvasASandbox,
      sourceCanvasId: canvasA,
      lifecycle: "canvas_artifact",
    });
    // 为画布A专属工件发布 v2，验证画布B引用旧版本 v1 时不会收到 shared_asset_input_superseded 且不泄露 key / current_version_id
    const canvasAExclusiveV2 = await createSharedAsset({
      scope: "project",
      projectId,
      key: "tmp/canvas-a-exclusive.txt",
      contentType: "text/plain",
      bytes: Buffer.from("canvas-a-private-v2"),
      origin: "agent",
      actor: "agent-a",
      jobId: agentCanvasAJob,
      attemptId: agentCanvasAAttempt,
      sandboxId: agentCanvasASandbox,
      sourceCanvasId: canvasA,
      lifecycle: "canvas_artifact",
    });
    await assert.rejects(
      () => resolveSharedAssetSelection(sql, projectId, [], {
        canvasId: canvasB,
        sharedAssetInputs: [{
          version_id: String(canvasAExclusiveV1.version_id),
          content_sha256: String(canvasAExclusiveV1.content_sha256),
        }],
      }),
      (err: unknown) => {
        if (!(err instanceof SharedAssetInputValidationError)) return false;
        const body = JSON.stringify(err.toResponseBody());
        return err.errorCode !== "shared_asset_input_superseded"
          && !err.requiresUserConfirmation
          && !body.includes("tmp/canvas-a-exclusive.txt")
          && !body.includes(String(canvasAExclusiveV2.version_id));
      },
    );
    const agentCanvasBJob = randomUUID();
    const agentCanvasBSandbox = `sbx-${randomUUID()}`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
      VALUES (${agentCanvasBJob}, ${projectId}, ${canvasB}, 'audit', 'running', ${agentCanvasBSandbox}, now() + interval '10 minutes', ${sql.json({ name: "audit", role_kind: "role" } as never)})`;
    const agentCanvasBAttempt = String((await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, agentCanvasBJob))).id);
    await assert.rejects(
      () => createSharedAsset({
        scope: "project",
        projectId,
        key: "tmp/canvas-a-exclusive.txt",
        contentType: "text/plain",
        bytes: Buffer.from("cross-canvas-overwrite"),
        origin: "agent",
        actor: "agent-b",
        jobId: agentCanvasBJob,
        attemptId: agentCanvasBAttempt,
        sandboxId: agentCanvasBSandbox,
        sourceCanvasId: canvasB,
        lifecycle: "canvas_artifact",
      }),
      /asset_canvas_artifact_conflict/,
    );
    await assert.rejects(
      () => createSharedAsset({
        scope: "project",
        projectId,
        key: "tmp/canvas-a-exclusive.txt",
        contentType: "text/plain",
        bytes: Buffer.from("cross-canvas-promote-attempt"),
        origin: "agent",
        actor: "agent-b",
        jobId: agentCanvasBJob,
        attemptId: agentCanvasBAttempt,
        sandboxId: agentCanvasBSandbox,
        sourceCanvasId: canvasB,
        lifecycle: "project_reusable",
      }),
      /asset_canvas_artifact_conflict/,
    );
    // 同会话 createSharedAssetPublisher 闭环：先冲突拒绝返回中文可行动提示，再换新 key 与新 UUID Idempotency-Key 成功
    const publisher = createSharedAssetPublisher({
      jobId: agentCanvasBJob,
      attemptId: agentCanvasBAttempt,
      projectId,
      sandboxId: agentCanvasBSandbox,
      findingId: null,
      canvasId: canvasB,
      assertCanPublish: async () => {},
      sourceReadError: sharedAssetSourceReadControlError,
      classifyError: sharedAssetPublishControlError,
    });
    await assert.rejects(
      () => publisher(
        {
          scope: "project",
          key: "tmp/canvas-a-exclusive.txt",
          content_type: "text/plain",
          source_path: "/workspace/out.txt",
        },
        randomUUID(),
        async () => Buffer.from("publisher-conflict"),
      ),
      (err: unknown) => err instanceof ControlInputError
        && err.retryable === true
        && err.path === "key"
        && !err.message.includes("asset_canvas_artifact_conflict")
        && err.message.includes("Idempotency-Key"),
    );
    const recoveredPublish = await publisher(
      {
        scope: "project",
        key: "tmp/canvas-b-recovered.txt",
        content_type: "text/plain",
        source_path: "/workspace/out.txt",
      },
      randomUUID(),
      async () => Buffer.from("publisher-recovered"),
    );
    assert.match(recoveredPublish.asset.id, /^[0-9a-f-]{36}$/i);
    assert.match(recoveredPublish.version.id, /^[0-9a-f-]{36}$/i);
    assert.equal(recoveredPublish.lifecycle, "canvas_artifact");
    // 人工更新不得将已提升的 project_reusable 降级回 canvas_artifact
    await assert.rejects(
      () => updateSharedAsset({
        id: String(canvasArtifact.id),
        actor: "tester",
        expectedVersion: Number(promotedBody.current_version),
        expectedMetadataEtag: String(promotedBody.metadata_etag),
        lifecycle: "canvas_artifact",
      }),
      /asset_lifecycle_downgrade_forbidden/,
    );
    // Agent 省略 lifecycle（默认归一化为 canvas_artifact）撞到已提升的 project_reusable 同名 key 时，必须返回可修正拒绝且不得改写原资产
    const [beforeOmittedRow] = await sql<Array<{ current_version: number; artifact_role: string; domain_tags_json: unknown }>>`
      SELECT current_version, artifact_role, domain_tags_json FROM shared_assets WHERE id = ${String(canvasArtifact.id)}`;
    assert.ok(beforeOmittedRow);
    await assert.rejects(
      () => publisher(
        {
          scope: "project",
          key: "tmp/canvas-a-note.txt",
          content_type: "text/plain",
          source_path: "/workspace/omitted-lifecycle.txt",
          role: "other",
          tags: ["hijack"],
        },
        randomUUID(),
        async () => Buffer.from("should-not-overwrite-promoted"),
      ),
      (err: unknown) => err instanceof ControlInputError
        && err.retryable === true
        && err.path === "lifecycle"
        && !err.message.includes("asset_lifecycle_downgrade_forbidden")
        && err.message.includes("project_reusable")
        && err.message.includes("Idempotency-Key"),
    );
    const [afterOmittedRow] = await sql<Array<{ current_version: number; artifact_role: string; domain_tags_json: unknown }>>`
      SELECT current_version, artifact_role, domain_tags_json FROM shared_assets WHERE id = ${String(canvasArtifact.id)}`;
    assert.deepEqual(afterOmittedRow, beforeOmittedRow);
    const omittedRetryPublish = await publisher(
      {
        scope: "project",
        key: "tmp/canvas-b-after-downgrade-reject.txt",
        content_type: "text/plain",
        source_path: "/workspace/omitted-lifecycle.txt",
      },
      randomUUID(),
      async () => Buffer.from("canvas-b-own-artifact"),
    );
    assert.equal(omittedRetryPublish.lifecycle, "canvas_artifact");
    assert.notEqual(omittedRetryPublish.asset.id, String(canvasArtifact.id));

    // 12. 报告超预算裁剪经 alignFrozenReportCatalogSnapshot 落库外置目录后可精确回读，且 job_shared_asset_versions 不绑定被裁剪项
    const { alignFrozenReportCatalogSnapshot } = await import("./report-citations.js");
    const { hydrateSnapshotSharedAssets, recordSnapshotSharedAssets } = await import("./domains/shared-assets/index.js");
    const reportKeepAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "reports/keep-source.txt",
      contentType: "text/plain",
      bytes: Buffer.from("report-keep-content"),
      origin: "human",
      actor: "tester",
      lifecycle: "project_reusable",
    });
    const reportTrimAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "reports/trimmed-source.txt",
      contentType: "text/plain",
      bytes: Buffer.from("report-trimmed-content"),
      origin: "human",
      actor: "tester",
      lifecycle: "project_reusable",
    });
    const keepVersionId = String(reportKeepAsset.version_id);
    const trimVersionId = String(reportTrimAsset.version_id);
    const reportSel = await resolveSharedAssetSelection(sql, projectId, [], {
      canvasId: canvasA,
      isolationMode: "report",
      explicitlyAssociatedVersionIds: [keepVersionId, trimVersionId],
      allowedTools: ["list_shared_assets", "request_shared_asset"],
    });
    const keepSelected = reportSel.assets.find((item) => item.version_id === keepVersionId);
    const trimSelected = reportSel.assets.find((item) => item.version_id === trimVersionId);
    assert.ok(keepSelected && trimSelected);
    const baseReportSnapshot = {
      name: "report",
      role_kind: "role" as const,
      platform_tools: ["list_shared_assets"],
      shared_assets: reportSel.compactAssets,
      shared_assets_revision: reportSel.revision,
      shared_assets_catalog_ref: reportSel.catalogRef,
      shared_assets_catalog_summary: reportSel.catalogSummary,
      shared_assets_isolation_mode: reportSel.isolationMode,
      shared_assets_policy: {
        ...reportSel.policy,
        initial_delivery_version_ids: [keepVersionId, trimVersionId],
      },
    } as unknown as Parameters<typeof alignFrozenReportCatalogSnapshot>[2];
    const reportCandidates = reportSel.assets.map((asset) => ({
      ...asset,
      initial_delivery: asset.version_id === keepVersionId || asset.version_id === trimVersionId,
      delivery_mode: (asset.version_id === keepVersionId || asset.version_id === trimVersionId) ? "delivered" as const : "candidate" as const,
    }));
    const trimmedInputJson = JSON.stringify({
      shared_asset_sources: [{ version_id: keepVersionId, content_sha256: keepSelected.sha256 }],
    });
    const alignedSnapshot = await alignFrozenReportCatalogSnapshot(
      sql,
      projectId,
      baseReportSnapshot,
      reportCandidates,
      trimmedInputJson,
    );
    assert.notEqual(alignedSnapshot.shared_assets_catalog_ref, reportSel.catalogRef);
    assert.deepEqual(alignedSnapshot.shared_assets_policy?.initial_delivery_version_ids, [keepVersionId]);
    assert.equal(alignedSnapshot.shared_assets?.some((item) => item.version_id === keepVersionId), true);
    assert.equal(alignedSnapshot.shared_assets?.some((item) => item.version_id === trimVersionId), false);
    assert.equal(alignedSnapshot.shared_assets_catalog_summary?.explicit_count, 1);
    assert.equal(alignedSnapshot.shared_assets_catalog_summary?.initial_delivery_count, 1);
    const hydratedAligned = await hydrateSnapshotSharedAssets(sql, projectId, alignedSnapshot);
    const hydratedKeep = hydratedAligned.find((item) => item.version_id === keepVersionId);
    const hydratedTrimmed = hydratedAligned.find((item) => item.version_id === trimVersionId);
    assert.equal(hydratedKeep?.initial_delivery, true);
    assert.equal(hydratedKeep?.delivery_mode, "delivered");
    assert.equal(hydratedTrimmed?.initial_delivery, false);
    assert.equal(hydratedTrimmed?.delivery_mode, "candidate");
    assert.notEqual(hydratedTrimmed?.selection_reason, "report_bound_source");
    assert.equal(Array.isArray(hydratedTrimmed?.selection_basis) && hydratedTrimmed.selection_basis.includes("report_bound_source"), false);

    const reportJobId = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${reportJobId}, ${projectId}, ${canvasA}, 'report', 'pending', ${sql.json(alignedSnapshot as never)})`;
    await recordSnapshotSharedAssets(sql, reportJobId, alignedSnapshot);
    const boundReportRows = await sql<Array<{ version_id: string }>>`
      SELECT version_id::text AS version_id
      FROM job_shared_asset_versions
      WHERE job_id = ${reportJobId}
      ORDER BY version_id`;
    assert.deepEqual(boundReportRows.map((row) => row.version_id), [keepVersionId]);

    // 13. 只读预检传入 persistFrozenCatalog=false 时不产生孤儿外置目录，回调后可在最终事务内补写落库
    const { resolveAgentSnapshotForJob } = await import("./core.js");
    const { upsertSharedAssetFrozenCatalog } = await import("./domains/shared-assets/index.js");
    const ephemeralAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "preflight/ephemeral.txt",
      contentType: "text/plain",
      bytes: Buffer.from("preflight-zero-orphan"),
      origin: "human",
      actor: "tester",
      lifecycle: "project_reusable",
    });
    const captured: { value: { revision: string; assets: readonly unknown[] } | null } = { value: null };
    const preflightSnap = await resolveAgentSnapshotForJob(sql, projectId, "audit", [], {
      canvasId: canvasA,
      persistFrozenCatalog: false,
      onFrozenCatalogResolved: (catalog) => {
        captured.value = catalog;
      },
    });
    assert.ok(preflightSnap.shared_assets_catalog_ref);
    assert.ok(captured.value);
    const preflightRef = preflightSnap.shared_assets_catalog_ref!;
    assert.equal(captured.value.revision, preflightRef);
    const [{ preflight_cat_before }] = await sql<[{ preflight_cat_before: number }]>`
      SELECT COUNT(*)::int AS preflight_cat_before FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${preflightRef}`;
    assert.equal(preflight_cat_before, 0, "persistFrozenCatalog=false 不得提前写入外置目录");
    await upsertSharedAssetFrozenCatalog(
      sql,
      projectId,
      preflightRef,
      captured.value.assets as Parameters<typeof upsertSharedAssetFrozenCatalog>[3],
    );
    const hydratedPreflight = await hydrateSnapshotSharedAssets(sql, projectId, preflightSnap);
    assert.equal(hydratedPreflight.some((item) => item.version_id === String(ephemeralAsset.version_id)), true);

    // 14. rerun 只读探测、verify 策略改写、report 对齐延后落库均不产生孤儿外置目录
    const { frozenSnapshotStaleDetail } = await import("./domains/job-control/rerun.js");
    const { freezeVerifySharedAssetSnapshot } = await import("./domains/shared-assets/index.js");
    const { persistResolvedFrozenCatalog } = await import("./report-citations.js");
    const orphanProbeAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "preflight/orphan-probe.txt",
      contentType: "text/plain",
      bytes: Buffer.from("orphan-probe-content"),
      origin: "human",
      actor: "tester",
      lifecycle: "project_reusable",
    });
    const [{ cat_count_before_probe }] = await sql<[{ cat_count_before_probe: number }]>`
      SELECT COUNT(*)::int AS cat_count_before_probe FROM shared_asset_frozen_catalogs WHERE project_id = ${projectId}`;
    const probeJobId = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${probeJobId}, ${projectId}, ${canvasA}, 'audit', 'failed', ${sql.json(preflightSnap as never)})`;
    const [probeJobRow] = await sql`SELECT * FROM jobs WHERE id = ${probeJobId}`;
    assert.ok(probeJobRow);
    const staleDetail = await frozenSnapshotStaleDetail(sql, probeJobRow as Record<string, unknown>);
    assert.equal(
      Boolean(staleDetail?.stale_fields.includes("current_snapshot_unresolvable")),
      false,
      `frozenSnapshotStaleDetail 不得提前解析失败: ${staleDetail?.resolution_error ?? ""}`,
    );
    const { resolveCurrentSnapshotForExistingJob } = await import("./domains/job-control/rerun.js");
    const probeResolved: { value: { revision: string; assets: readonly { version_id: string }[] } | null } = { value: null };
    const probeCurrentSnap = await resolveCurrentSnapshotForExistingJob(sql, probeJobRow as Record<string, unknown>, {
      onFrozenCatalogResolved: (catalog) => {
        probeResolved.value = catalog;
      },
    });
    assert.ok(probeResolved.value, "resolveCurrentSnapshotForExistingJob 必须触发只读目录回调");
    const probeNewRev = probeResolved.value.revision;
    assert.ok(probeNewRev);
    assert.notEqual(probeNewRev, preflightSnap.shared_assets_catalog_ref);
    assert.equal(probeCurrentSnap.shared_assets_catalog_ref, probeNewRev);
    assert.equal(
      probeResolved.value.assets.some((item) => item.version_id === String(orphanProbeAsset.version_id)),
      true,
      "探测快照候选必须包含新增的 orphanProbeAsset",
    );
    const [{ probe_new_rev_count }] = await sql<[{ probe_new_rev_count: number }]>`
      SELECT COUNT(*)::int AS probe_new_rev_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${probeNewRev}`;
    assert.equal(probe_new_rev_count, 0, "新增探测 revision 在只读路径下不得落库");
    const [{ cat_count_after_stale_detail }] = await sql<[{ cat_count_after_stale_detail: number }]>`
      SELECT COUNT(*)::int AS cat_count_after_stale_detail FROM shared_asset_frozen_catalogs WHERE project_id = ${projectId}`;
    assert.equal(cat_count_after_stale_detail, cat_count_before_probe, "frozenSnapshotStaleDetail 只读探测不得写入外置目录");

    // 14b. verify 传入 candidateAssets 时仅落库策略改写后的最终版本，不写改写前预检版本
    const verifyCaptured: { value: { revision: string; assets: readonly unknown[] } | null } = { value: null };
    const verifyBaseSnap = await resolveAgentSnapshotForJob(sql, projectId, "verify_finding", [], {
      sharedAssetIsolationMode: "independent_review",
      canvasId: canvasA,
      persistFrozenCatalog: false,
      onFrozenCatalogResolved: (catalog) => {
        verifyCaptured.value = catalog;
      },
    });
    const preVerifyRef = verifyCaptured.value?.revision ?? "";
    const verifyFinalSnap = await freezeVerifySharedAssetSnapshot(sql, verifyBaseSnap, {
      projectId,
      findingId: randomUUID(),
      subjectArtifactRefs: [{ uri: `shared-asset-version:${orphanProbeAsset.version_id}` }],
      evidence: { review: [], test: [] },
      candidateAssets: (verifyCaptured.value?.assets ?? []) as Parameters<typeof freezeVerifySharedAssetSnapshot>[2]["candidateAssets"],
    });
    const finalVerifyRef = verifyFinalSnap.shared_assets_catalog_ref ?? "";
    assert.ok(preVerifyRef);
    assert.ok(finalVerifyRef);
    assert.notEqual(finalVerifyRef, preVerifyRef);
    const [{ verify_cat_delta }] = await sql<[{ verify_cat_delta: number }]>`
      SELECT COUNT(*)::int AS verify_cat_delta FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${preVerifyRef}`;
    assert.equal(verify_cat_delta, 0, "verify 改写后不得残留改写前预检外置目录");
    const [{ verify_final_cat_count }] = await sql<[{ verify_final_cat_count: number }]>`
      SELECT COUNT(*)::int AS verify_final_cat_count FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${finalVerifyRef}`;
    assert.equal(verify_final_cat_count, 1);

    // 14c. report alignFrozenReportCatalogSnapshot 在 persistFrozenCatalog=false 时不提前落库，调用 persistResolvedFrozenCatalog 后才落库
    const reportDeferCaptured: { value: { revision: string; assets: readonly unknown[] } | null } = { value: null };
    const deferredAligned = await alignFrozenReportCatalogSnapshot(
      sql,
      projectId,
      baseReportSnapshot,
      reportCandidates,
      trimmedInputJson,
      {
        persistFrozenCatalog: false,
        onFrozenCatalogResolved: (catalog) => {
          reportDeferCaptured.value = catalog;
        },
      },
    );
    const deferredAlignedRef = deferredAligned.shared_assets_catalog_ref ?? "";
    assert.ok(deferredAlignedRef);
    assert.equal(reportDeferCaptured.value?.revision, deferredAlignedRef);
    // 清理 section 12 同 rev 记录以独立验证 section 14c 不提前落库
    await sql`DELETE FROM shared_asset_frozen_catalogs WHERE project_id = ${projectId} AND selection_revision = ${deferredAlignedRef}`;
    await alignFrozenReportCatalogSnapshot(
      sql,
      projectId,
      baseReportSnapshot,
      reportCandidates,
      trimmedInputJson,
      { persistFrozenCatalog: false },
    );
    const [{ deferred_report_before }] = await sql<[{ deferred_report_before: number }]>`
      SELECT COUNT(*)::int AS deferred_report_before FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${deferredAlignedRef}`;
    assert.equal(deferred_report_before, 0, "alignFrozenReportCatalogSnapshot persistFrozenCatalog=false 不得提前落库");
    await persistResolvedFrozenCatalog(
      sql,
      projectId,
      reportDeferCaptured.value as Parameters<typeof persistResolvedFrozenCatalog>[2],
    );
    const [{ deferred_report_after }] = await sql<[{ deferred_report_after: number }]>`
      SELECT COUNT(*)::int AS deferred_report_after FROM shared_asset_frozen_catalogs
      WHERE project_id = ${projectId} AND selection_revision = ${deferredAlignedRef}`;
    assert.equal(deferred_report_after, 1);

    // 15. POST /shared-assets/:id/promote 权限审计与拒绝分支回归（独立项目夹具，不影响前序断言）
    const promoteRejProjectId = randomUUID();
    const promoteRejCanvasId = `canvas-prom-${randomUUID().slice(0, 8)}`;
    await sql`INSERT INTO projects(id, name) VALUES (${promoteRejProjectId}, 'promote 拒绝回归项目')`;
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES (${promoteRejCanvasId}, ${promoteRejProjectId}, 'promote 拒绝画布', '{"network_policy":{"allow_egress":false}}'::jsonb)`;
    const promWriteOnlyHeaders = await mintToken(promoteRejProjectId, ["assets:write"]);
    const promReadWriteHeaders = await mintToken(promoteRejProjectId, ["assets:read", "assets:write"]);
    const promAdminHeaders = await mintToken(null, ["assets:read", "assets:write", "assets:manage", "admin"]);
    const promFindingJobId = randomUUID();
    const promFindingId = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${promFindingJobId}, ${promoteRejProjectId}, ${promoteRejCanvasId}, 'audit', 'succeeded', '{"name":"audit"}'::jsonb)`;
    await sql`INSERT INTO findings(id, project_id, job_id, fingerprint, title)
      VALUES (${promFindingId}, ${promoteRejProjectId}, ${promFindingJobId}, 'prom-rej-f1', 'Promote Reject Finding')`;

    const promArchivedAsset = await createSharedAsset({
      scope: "project",
      projectId: promoteRejProjectId,
      key: "tmp/prom-archived.txt",
      contentType: "text/plain",
      bytes: Buffer.from("archived-canvas-artifact"),
      origin: "human",
      actor: "tester",
      lifecycle: "canvas_artifact",
      sourceCanvasId: promoteRejCanvasId,
    });
    await sql`UPDATE shared_assets SET status = 'archived' WHERE id = ${String(promArchivedAsset.id)}`;

    const deniedPromoteRes = await app.inject({
      method: "POST",
      url: `/shared-assets/${promArchivedAsset.id}/promote`,
      headers: promWriteOnlyHeaders,
    });
    assert.equal(deniedPromoteRes.statusCode, 403);
    assert.equal(deniedPromoteRes.json().error, "ASSETS_READ_REQUIRED");
    const deniedPromoteAudits = await sql<Array<{ id: string }>>`
      SELECT id::text FROM audit_logs
      WHERE action = 'auth.denied'
        AND resource_id = '/shared-assets/:id/promote'
        AND result = 'denied'
        AND error_code = 'ASSETS_READ_REQUIRED'`;
    assert.ok(deniedPromoteAudits.length >= 1, "promote 缺少 assets:read 拒绝时必须写入 auth.denied 审计");

    const promPlatformAsset = await createSharedAsset({
      scope: "platform",
      key: `platform/prom-rej-${randomUUID().slice(0, 8)}.txt`,
      contentType: "text/plain",
      bytes: Buffer.from("platform-promote-forbidden"),
      origin: "human",
      actor: "admin",
    });
    const platformPromoteRes = await app.inject({
      method: "POST",
      url: `/shared-assets/${promPlatformAsset.id}/promote`,
      headers: promAdminHeaders,
    });
    assert.equal(platformPromoteRes.statusCode, 403);
    assert.equal(platformPromoteRes.json().error, "asset_platform_lifecycle_forbidden");

    const promFindingAsset = await createSharedAsset({
      scope: "finding",
      projectId: promoteRejProjectId,
      findingId: promFindingId,
      key: "finding/prom-rej.txt",
      contentType: "text/plain",
      bytes: Buffer.from("finding-promote-forbidden"),
      origin: "human",
      actor: "tester",
    });
    const findingPromoteRes = await app.inject({
      method: "POST",
      url: `/shared-assets/${promFindingAsset.id}/promote`,
      headers: promReadWriteHeaders,
    });
    assert.equal(findingPromoteRes.statusCode, 403);
    assert.equal(findingPromoteRes.json().error, "asset_scope_forbidden");

    const archivedPromoteRes = await app.inject({
      method: "POST",
      url: `/shared-assets/${promArchivedAsset.id}/promote`,
      headers: promReadWriteHeaders,
    });
    assert.equal(archivedPromoteRes.statusCode, 409);
    assert.equal(archivedPromoteRes.json().error, "asset_archived");

    // 15b. finding 作用域禁止写入 canvas_artifact（HTTP 上传、Agent 控制面重试闭环、PATCH 拒绝）
    const findingCanvasUploadRes = await app.inject({
      method: "POST",
      url: `/findings/${promFindingId}/shared-assets`,
      headers: {
        ...promReadWriteHeaders,
        "content-type": "application/octet-stream",
        "x-asset-content-type": "text/plain",
        "x-asset-key": "finding/canvas-forbidden.txt",
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": promoteRejCanvasId,
      },
      payload: Buffer.from("finding-cannot-be-canvas-artifact"),
    });
    assert.equal(findingCanvasUploadRes.statusCode, 403, findingCanvasUploadRes.body);
    assert.equal(findingCanvasUploadRes.json().error, "asset_finding_lifecycle_forbidden");

    const promAgentJobId = randomUUID();
    const promAgentAttemptId = randomUUID();
    const promAgentSandbox = `sbx-${randomUUID()}`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, finding_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
      VALUES (${promAgentJobId}, ${promoteRejProjectId}, ${promoteRejCanvasId}, ${promFindingId}, 'review', 'running', ${promAgentSandbox}, now() + interval '10 minutes', ${sql.json({ name: "review", role_kind: "role" } as never)})`;
    await sql`INSERT INTO job_attempts(id, job_id, attempt_no, status, cancel_requested)
      VALUES (${promAgentAttemptId}, ${promAgentJobId}, 1, 'active', false)`;
    const promFindingPublisher = createSharedAssetPublisher({
      jobId: promAgentJobId,
      attemptId: promAgentAttemptId,
      projectId: promoteRejProjectId,
      sandboxId: promAgentSandbox,
      findingId: promFindingId,
      canvasId: promoteRejCanvasId,
      assertCanPublish: async () => {},
      sourceReadError: sharedAssetSourceReadControlError,
      classifyError: sharedAssetPublishControlError,
    });
    await assert.rejects(
      () => promFindingPublisher(
        {
          scope: "finding",
          key: "finding/agent-canvas-forbidden.txt",
          content_type: "text/plain",
          source_path: "/workspace/finding-note.txt",
          lifecycle: "canvas_artifact",
        },
        randomUUID(),
        async () => Buffer.from("finding-agent-forbidden"),
      ),
      (err: unknown) => err instanceof ControlInputError
        && err.retryable === true
        && err.path === "lifecycle"
        && !err.message.includes("asset_finding_lifecycle_forbidden")
        && err.message.includes("Idempotency-Key"),
    );
    const recoveredFindingPub = await promFindingPublisher(
      {
        scope: "finding",
        key: "finding/agent-canvas-forbidden.txt",
        content_type: "text/plain",
        source_path: "/workspace/finding-note.txt",
        lifecycle: "project_reusable",
      },
      randomUUID(),
      async () => Buffer.from("finding-agent-reusable"),
    );
    assert.equal(recoveredFindingPub.lifecycle, "project_reusable");

    const findingDetailRes = await app.inject({
      method: "GET",
      url: `/shared-assets/${promFindingAsset.id}`,
      headers: promReadWriteHeaders,
    });
    assert.equal(findingDetailRes.statusCode, 200);
    const findingDetail = findingDetailRes.json();
    const patchFindingLifecycleRes = await app.inject({
      method: "PATCH",
      url: `/shared-assets/${promFindingAsset.id}`,
      headers: promReadWriteHeaders,
      payload: {
        expected_version: findingDetail.current_version,
        expected_metadata_etag: findingDetail.metadata_etag,
        lifecycle: "project_reusable",
      },
    });
    assert.equal(patchFindingLifecycleRes.statusCode, 403, patchFindingLifecycleRes.body);
    assert.equal(patchFindingLifecycleRes.json().error, "asset_finding_lifecycle_forbidden");

    // 15c. PATCH /shared-assets/:id 提升 lifecycle 与修改角色/标签必须写入 shared_asset.update 持久审计
    const patchTargetAsset = await createSharedAsset({
      scope: "project",
      projectId: promoteRejProjectId,
      key: "tmp/patch-audit-lifecycle.txt",
      contentType: "text/plain",
      bytes: Buffer.from("patch-audit-content"),
      origin: "human",
      actor: "tester",
      lifecycle: "canvas_artifact",
      sourceCanvasId: promoteRejCanvasId,
      artifactRole: "evidence",
      domainTags: ["initial"],
    });
    const patchDetailRes = await app.inject({
      method: "GET",
      url: `/shared-assets/${patchTargetAsset.id}`,
      headers: promReadWriteHeaders,
    });
    assert.equal(patchDetailRes.statusCode, 200);
    const patchDetail = patchDetailRes.json();
    const patchPromoteRes = await app.inject({
      method: "PATCH",
      url: `/shared-assets/${patchTargetAsset.id}`,
      headers: promReadWriteHeaders,
      payload: {
        expected_version: patchDetail.current_version,
        expected_metadata_etag: patchDetail.metadata_etag,
        lifecycle: "project_reusable",
        artifact_role: "harness",
        domain_tags: ["patched"],
      },
    });
    assert.equal(patchPromoteRes.statusCode, 200, patchPromoteRes.body);
    const [patchAudit] = await sql<Array<{ before_json: Record<string, unknown>; after_json: Record<string, unknown> }>>`
      SELECT before_json, after_json FROM audit_logs
      WHERE action = 'shared_asset.update'
        AND resource_id = ${String(patchTargetAsset.id)}
        AND result = 'ok'
      ORDER BY id DESC LIMIT 1`;
    assert.ok(patchAudit);
    assert.equal(patchAudit.before_json.lifecycle, "canvas_artifact");
    assert.equal(patchAudit.before_json.artifact_role, "evidence");
    assert.deepEqual(patchAudit.before_json.domain_tags, ["initial"]);
    assert.equal(patchAudit.after_json.lifecycle, "project_reusable");
    assert.equal(patchAudit.after_json.artifact_role, "harness");
    assert.deepEqual(patchAudit.after_json.domain_tags, ["patched"]);

    // 15d. shared_asset.publish 与 shared_asset.upload 审计必须包含元数据字段，同 key 提升记录 before.lifecycle
    const [findingPublishAudit] = await sql<Array<{ before_json: Record<string, unknown> | null; after_json: Record<string, unknown> }>>`
      SELECT before_json, after_json FROM audit_logs
      WHERE action = 'shared_asset.publish'
        AND resource_id = ${String(recoveredFindingPub.asset.id)}
        AND result = 'ok'
      ORDER BY id DESC LIMIT 1`;
    assert.ok(findingPublishAudit);
    assert.equal(findingPublishAudit.after_json.lifecycle, "project_reusable");
    assert.equal(findingPublishAudit.after_json.source_canvas_id, promoteRejCanvasId);
    assert.equal(findingPublishAudit.after_json.artifact_role, "other");
    assert.ok(Array.isArray(findingPublishAudit.after_json.domain_tags));

    const firstCanvasPub = await promFindingPublisher(
      {
        scope: "project",
        key: "tmp/agent-promote-audit.txt",
        content_type: "text/plain",
        source_path: "/workspace/agent-promote.txt",
        role: "evidence",
        tags: ["audit-tag"],
      },
      randomUUID(),
      async () => Buffer.from("agent-promote-v1"),
    );
    assert.equal(firstCanvasPub.lifecycle, "canvas_artifact");
    const promotedCanvasPub = await promFindingPublisher(
      {
        scope: "project",
        key: "tmp/agent-promote-audit.txt",
        content_type: "text/plain",
        source_path: "/workspace/agent-promote.txt",
        lifecycle: "project_reusable",
        role: "harness",
        tags: ["audit-tag", "reusable"],
      },
      randomUUID(),
      async () => Buffer.from("agent-promote-v2"),
    );
    assert.equal(promotedCanvasPub.lifecycle, "project_reusable");
    const [promotePublishAudit] = await sql<Array<{ before_json: Record<string, unknown> | null; after_json: Record<string, unknown> }>>`
      SELECT before_json, after_json FROM audit_logs
      WHERE action = 'shared_asset.publish'
        AND resource_id = ${String(promotedCanvasPub.asset.id)}
        AND result = 'ok'
      ORDER BY id DESC LIMIT 1`;
    assert.ok(promotePublishAudit);
    assert.equal(promotePublishAudit.before_json?.lifecycle, "canvas_artifact");
    assert.equal(promotePublishAudit.after_json.lifecycle, "project_reusable");
    assert.equal(promotePublishAudit.after_json.source_canvas_id, promoteRejCanvasId);
    assert.equal(promotePublishAudit.after_json.artifact_role, "harness");
    assert.deepEqual(promotePublishAudit.after_json.domain_tags, ["audit-tag", "reusable"]);

    const uploadAuditRes = await app.inject({
      method: "POST",
      url: `/projects/${promoteRejProjectId}/shared-assets`,
      headers: {
        ...promReadWriteHeaders,
        "content-type": "application/octet-stream",
        "x-asset-content-type": "text/plain",
        "x-asset-key": "tmp/upload-audit-meta.txt",
        "x-asset-lifecycle": "canvas_artifact",
        "x-asset-source-canvas-id": promoteRejCanvasId,
        "x-asset-role": "evidence",
        "x-asset-tags": JSON.stringify(["upload-meta"]),
      },
      payload: Buffer.from("upload-audit-content"),
    });
    assert.equal(uploadAuditRes.statusCode, 201, uploadAuditRes.body);
    const uploadedAuditAssetId = String(uploadAuditRes.json().id);
    const [uploadAudit] = await sql<Array<{ after_json: Record<string, unknown> }>>`
      SELECT after_json FROM audit_logs
      WHERE action = 'shared_asset.upload'
        AND resource_id = ${uploadedAuditAssetId}
        AND result = 'ok'
      ORDER BY id DESC LIMIT 1`;
    assert.ok(uploadAudit);
    assert.equal(uploadAudit.after_json.lifecycle, "canvas_artifact");
    assert.equal(uploadAudit.after_json.source_canvas_id, promoteRejCanvasId);
    assert.equal(uploadAudit.after_json.artifact_role, "evidence");
    assert.deepEqual(uploadAudit.after_json.domain_tags, ["upload-meta"]);

    // 15e. P1 回归：project-goal-autopilot 隔离 canvas_artifact、提升补发 asset_published、Agent 省略 tags 保活（含同内容提升审计）
    const {
      GOAL_AUTOPILOT_NOTIFY_CHANNEL,
      readProjectAutopilotSnapshot,
    } = await import("./domains/project-goal-autopilot/store.js");
    const { buildBoundedProjectSummary } = await import("./domains/project-goal-autopilot/evaluator.js");

    const isoProjectId = randomUUID();
    const isoCanvasA = `canvas-iso-a-${randomUUID().slice(0, 8)}`;
    const isoCanvasB = `canvas-iso-b-${randomUUID().slice(0, 8)}`;
    await sql`INSERT INTO projects(id, name) VALUES (${isoProjectId}, 'autopilot 隔离回归项目')`;
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES (${isoCanvasA}, ${isoProjectId}, '画布 A', '{"network_policy":{"allow_egress":true},"target_environment":"linux"}'::jsonb)`;
    const isoRoundId = randomUUID();
    await sql`INSERT INTO canvases(id, project_id, title, trigger_source, target_json)
      VALUES (${isoCanvasB}, ${isoProjectId}, '画布 B', 'goal_autodispatch', ${sql.json({
        network_policy: { allow_egress: true }, goal_autopilot_origin: { kind: "goal_autodispatch", goal_round_id: isoRoundId },
      })})`;
    await sql`INSERT INTO project_goal_rounds(id, project_id, round_number, revision, goal_text, max_concurrent_tasks, status, autopilot_enabled)
      VALUES (${isoRoundId}, ${isoProjectId}, 1, 1, '验证共享资产生命周期隔离', 2, 'active', true)`;
    const isoJobA = randomUUID();
    const isoAttemptA = randomUUID();
    const isoSandboxA = `sbx-${randomUUID()}`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
      VALUES (${isoJobA}, ${isoProjectId}, ${isoCanvasA}, 'review', 'running', ${isoSandboxA}, now() + interval '10 minutes', ${sql.json({ name: "review", role_kind: "role" } as never)})`;
    await sql`INSERT INTO job_attempts(id, job_id, attempt_no, status, cancel_requested)
      VALUES (${isoAttemptA}, ${isoJobA}, 1, 'active', false)`;
    const isoJobB = randomUUID();
    const isoAttemptB = randomUUID();
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${isoJobB}, ${isoProjectId}, ${isoCanvasB}, 'review', 'waiting_human', ${sql.json({ name: "review", role_kind: "role" } as never)})`;
    await sql`INSERT INTO job_attempts(id, job_id, attempt_no, status, cancel_requested)
      VALUES (${isoAttemptB}, ${isoJobB}, 1, 'active', false)`;
    const isoEventId = `evt-${randomUUID()}`;
    const isoBlocker = { reason: "等待共享资产", subject: { type: "platform_blocker", kind: "authorization" } };
    await sql`INSERT INTO events(job_id, event_id, job_seq, attempt_id, type, payload_json)
      VALUES (${isoJobB}, ${isoEventId}, 1, ${isoAttemptB}, 'human_request', ${sql.json(isoBlocker)})`;
    await sql`INSERT INTO human_requests(id, source_event_id, project_id, canvas_id, job_id, attempt_id, status, payload_json)
      VALUES (${randomUUID()}, ${isoEventId}, ${isoProjectId}, ${isoCanvasB}, ${isoJobB}, ${isoAttemptB}, 'open', ${sql.json(isoBlocker)})`;
    const isoHeaders = await mintToken(isoProjectId, ["assets:read", "assets:write"]);

    const notifyEvents: Array<{ project_id: string; signal: string }> = [];
    const listener = postgres(url.href, { max: 1 });
    const sub = await listener.listen(GOAL_AUTOPILOT_NOTIFY_CHANNEL, (payload) => {
      try {
        const parsed = JSON.parse(payload) as { project_id: string; signal: string };
        if (parsed.project_id === isoProjectId) notifyEvents.push(parsed);
      } catch {
        // ignore unrelated payloads
      }
    });
    const waitNotify = () => new Promise((resolve) => setTimeout(resolve, 120));
    try {
      const isoPublisher = createSharedAssetPublisher({
        jobId: isoJobA,
        attemptId: isoAttemptA,
        projectId: isoProjectId,
        sandboxId: isoSandboxA,
        findingId: null,
        canvasId: isoCanvasA,
        targetJson: { target_environment: "linux" },
        runtimeImageKey: "deepsonar-kali-minimal",
        assertCanPublish: async () => {},
        sourceReadError: sharedAssetSourceReadControlError,
        classifyError: sharedAssetPublishControlError,
      });

      const baseSnap = await readProjectAutopilotSnapshot(sql, isoProjectId);
      assert.ok(baseSnap?.stateFingerprint);

      // 1) 发布 canvas_artifact 不得进入摘要、不得改动指纹、不得触发 asset_published 唤醒
      const isoArtifact1 = await isoPublisher(
        {
          scope: "project",
          key: "tmp/iso-same-content.txt",
          content_type: "text/plain",
          source_path: "/workspace/iso-1.txt",
          tags: ["keep-explicit"],
        },
        randomUUID(),
        async () => Buffer.from("iso-same-content-bytes"),
      );
      assert.deepEqual(isoArtifact1.domain_tags, ["keep-explicit", "env:linux", "image:deepsonar-kali-minimal"]);
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 0, "canvas_artifact 不得发送 asset_published");
      const snapAfterCanvasArtifact = await readProjectAutopilotSnapshot(sql, isoProjectId);
      assert.equal(snapAfterCanvasArtifact?.stateFingerprint, baseSnap.stateFingerprint, "canvas_artifact 不得改动 autopilot 指纹");
      const summaryBeforePromote = await buildBoundedProjectSummary(sql, snapAfterCanvasArtifact!);
      assert.deepEqual(summaryBeforePromote.active_shared_assets, []);
      const waitingBefore = (summaryBeforePromote.waiting_human_tasks as Array<Record<string, unknown>>)[0];
      assert.ok(waitingBefore, "画布 B 的 waiting_human 任务必须进入摘要");
      assert.equal(waitingBefore.dispatched_by_goal_autopilot, true);
      assert.equal(waitingBefore.has_unbound_project_assets, false);
      assert.equal(waitingBefore.self_heal_eligible, false);

      // 2) Agent 省略 tags 更新 v2（新内容）与同内容重试 -> 原有显式 tags（含 PATCH 修改后）必须保留且不漂移 etag
      const detailBeforePatch = (await app.inject({
        method: "GET",
        url: `/shared-assets/${isoArtifact1.asset.id}`,
        headers: isoHeaders,
      })).json();
      const patchTagsRes = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${isoArtifact1.asset.id}`,
        headers: isoHeaders,
        payload: {
          expected_version: detailBeforePatch.current_version,
          expected_metadata_etag: detailBeforePatch.metadata_etag,
          domain_tags: ["patched-keep", "manual-tag"],
        },
      });
      assert.equal(patchTagsRes.statusCode, 200, patchTagsRes.body);
      const isoV2 = await isoPublisher(
        {
          scope: "project",
          key: "tmp/iso-same-content.txt",
          content_type: "text/plain",
          source_path: "/workspace/iso-1.txt",
        },
        randomUUID(),
        async () => Buffer.from("iso-v2-bytes"),
      );
      assert.deepEqual(isoV2.domain_tags, ["patched-keep", "manual-tag"]);
      const detailAfterV2 = (await app.inject({
        method: "GET",
        url: `/shared-assets/${isoArtifact1.asset.id}`,
        headers: isoHeaders,
      })).json();
      assert.equal(detailAfterV2.current_version, 2);
      assert.deepEqual(detailAfterV2.domain_tags, ["patched-keep", "manual-tag"]);
      await isoPublisher(
        {
          scope: "project",
          key: "tmp/iso-same-content.txt",
          content_type: "text/plain",
          source_path: "/workspace/iso-1.txt",
        },
        randomUUID(),
        async () => Buffer.from("iso-v2-bytes"),
      );
      const detailAfterRetry = (await app.inject({
        method: "GET",
        url: `/shared-assets/${isoArtifact1.asset.id}`,
        headers: isoHeaders,
      })).json();
      assert.equal(detailAfterRetry.current_version, 2);
      assert.deepEqual(detailAfterRetry.domain_tags, ["patched-keep", "manual-tag"]);
      assert.equal(detailAfterRetry.metadata_etag, detailAfterV2.metadata_etag, "同内容且省略 tags 重试不得导致 metadata_etag 漂移");
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 0, "canvas_artifact 更新、重试与非提升 PATCH 均不得发送 asset_published");

      // 3) 同内容提升（canvas_artifact -> project_reusable）：版本号不变、保留 before.lifecycle 审计、补发 asset_published 并更新指纹
      const sameContentPromoted = await isoPublisher(
        {
          scope: "project",
          key: "tmp/iso-same-content.txt",
          content_type: "text/plain",
          source_path: "/workspace/iso-1.txt",
          lifecycle: "project_reusable",
        },
        randomUUID(),
        async () => Buffer.from("iso-v2-bytes"),
      );
      assert.equal(sameContentPromoted.lifecycle, "project_reusable");
      await waitNotify();
      const [sameContentRow] = await sql<Array<{ current_version: number; lifecycle: string }>>`
        SELECT current_version, lifecycle FROM shared_assets WHERE id = ${isoArtifact1.asset.id}`;
      assert.equal(Number(sameContentRow?.current_version), 2, "同内容提升不得递增版本号");
      assert.equal(sameContentRow?.lifecycle, "project_reusable");
      const [sameContentAudit] = await sql<Array<{ before_json: Record<string, unknown> | null; after_json: Record<string, unknown> }>>`
        SELECT before_json, after_json FROM audit_logs
        WHERE action = 'shared_asset.publish'
          AND resource_id = ${isoArtifact1.asset.id}
          AND result = 'ok'
        ORDER BY id DESC LIMIT 1`;
      assert.equal(sameContentAudit?.before_json?.lifecycle, "canvas_artifact");
      assert.equal(sameContentAudit?.after_json.lifecycle, "project_reusable");
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 1, "同内容提升必须精确补发 1 条 asset_published");
      const snapAfterSamePromote = await readProjectAutopilotSnapshot(sql, isoProjectId);
      assert.notEqual(snapAfterSamePromote?.stateFingerprint, snapAfterCanvasArtifact?.stateFingerprint);
      const summaryAfterPromote = await buildBoundedProjectSummary(sql, snapAfterSamePromote!);
      assert.equal((summaryAfterPromote.active_shared_assets as Array<unknown>).length, 1);
      const waitingAfter = (summaryAfterPromote.waiting_human_tasks as Array<Record<string, unknown>>)[0];
      assert.equal(waitingAfter?.has_unbound_project_assets, true);
      assert.equal(waitingAfter?.self_heal_eligible, true);

      // 4) PATCH 仅改元数据提升与 POST /promote 提升均须补发 asset_published 并更新指纹
      const isoArtifact2 = await isoPublisher(
        {
          scope: "project",
          key: "tmp/iso-patch-promote.txt",
          content_type: "text/plain",
          source_path: "/workspace/iso-2.txt",
        },
        randomUUID(),
        async () => Buffer.from("iso-patch-promote-bytes"),
      );
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 1, "新建 canvas_artifact 不得发送 asset_published");
      const detail2 = (await app.inject({
        method: "GET",
        url: `/shared-assets/${isoArtifact2.asset.id}`,
        headers: isoHeaders,
      })).json();
      const patchPromote2 = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${isoArtifact2.asset.id}`,
        headers: isoHeaders,
        payload: {
          expected_version: detail2.current_version,
          expected_metadata_etag: detail2.metadata_etag,
          lifecycle: "project_reusable",
        },
      });
      assert.equal(patchPromote2.statusCode, 200, patchPromote2.body);
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 2, "PATCH 提升必须精确补发 1 条 asset_published");
      const snapAfterPatchPromote = await readProjectAutopilotSnapshot(sql, isoProjectId);
      assert.notEqual(snapAfterPatchPromote?.stateFingerprint, snapAfterSamePromote?.stateFingerprint);

      const isoArtifact3 = await isoPublisher(
        {
          scope: "project",
          key: "tmp/iso-post-promote.txt",
          content_type: "text/plain",
          source_path: "/workspace/iso-3.txt",
        },
        randomUUID(),
        async () => Buffer.from("iso-post-promote-bytes"),
      );
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 2, "新建 canvas_artifact 不得发送 asset_published");
      const postPromote3 = await app.inject({
        method: "POST",
        url: `/shared-assets/${isoArtifact3.asset.id}/promote`,
        headers: isoHeaders,
      });
      assert.equal(postPromote3.statusCode, 200, postPromote3.body);
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 3, "POST /promote 提升必须精确补发 1 条 asset_published");
      const postPromote3Repeat = await app.inject({
        method: "POST",
        url: `/shared-assets/${isoArtifact3.asset.id}/promote`,
        headers: isoHeaders,
      });
      assert.equal(postPromote3Repeat.statusCode, 200, postPromote3Repeat.body);
      await waitNotify();
      assert.equal(notifyEvents.filter((e) => e.signal === "asset_published").length, 3, "重复 POST /promote 不得重复发送 asset_published");
      const snapAfterPostPromote = await readProjectAutopilotSnapshot(sql, isoProjectId);
      assert.notEqual(snapAfterPostPromote?.stateFingerprint, snapAfterPatchPromote?.stateFingerprint);
    } finally {
      await sub.unlisten();
      await listener.end({ timeout: 2 });
    }
  },
);
