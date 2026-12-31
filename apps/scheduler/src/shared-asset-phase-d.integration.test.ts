import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("阶段 D 共享资产反例集成回归需要 TEST_DATABASE_URL", { skip: "需要 TEST_DATABASE_URL" }, () => {});
} else {
  test("提案 #1668 阶段 D 多任务复用、隔离边界与重跑回归（反例 01/02/04a/07/08/09/16/18）", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const dbName = `deepsonar_phase_d_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${dbName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-phase-d-blobs-"));

    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    process.env.DATABASE_URL = targetUrl.toString();
    process.env.BLOB_DIR = blobDir;
    process.env.BLOB_STORE = "fs";
    process.env.DEEPSONAR_AUTH_REQUIRED = "true";
    process.env.DEEPSONAR_ADMIN_TOKEN = "phase-d-admin-token";
    process.env.AGENT_MODE = "fake";

    const [
      { default: Fastify },
      websocketModule,
      dbModule,
      routesModule,
      authModule,
      sharedModule,
      coreModule,
      rerunModule,
      blobStoreModule,
      humanMessagesModule,
      jobCreationModule,
      roleSnapshotModule,
    ] = await Promise.all([
      import("fastify"),
      import("@fastify/websocket"),
      import("./db.js"),
      import("./routes.js"),
      import("./auth.js"),
      import("./domains/shared-assets/index.js"),
      import("./core.js"),
      import("./domains/job-control/rerun.js"),
      import("./blob-store/index.js"),
      import("./domains/canvas/human-messages.js"),
      import("./job-creation.js"),
      import("./domains/role-runtime-snapshot/index.js"),
    ]);

    blobStoreModule.resetSharedAssetBlobStoreForTests();
    const { sql, migrate } = dbModule;
    await migrate();

    const app = Fastify({ logger: false });
    app.addHook("onRequest", authModule.authHook);
    await app.register(websocketModule.default);
    routesModule.registerRoutes(app);
    await app.ready();

    t.after(async () => {
      await app.close();
      await sql.end({ timeout: 5 });
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      await rm(blobDir, { recursive: true, force: true });
    });

    const projectA = randomUUID();
    const projectB = randomUUID();
    const canvasA = randomUUID();
    const canvasB = randomUUID();
    const finding1 = randomUUID();
    const finding2 = randomUUID();
    const seedJobA = randomUUID();
    const msgJobA = randomUUID();
    const msgNodeA = randomUUID();

    await sql`INSERT INTO projects (id, name) VALUES (${projectA}, '阶段D项目甲'), (${projectB}, '阶段D项目乙')`;
    await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES
      (${canvasA}, ${projectA}, '项目甲画布', ${sql.json({ network_policy: { allow_egress: false } })}),
      (${canvasB}, ${projectB}, '项目乙画布', ${sql.json({ network_policy: { allow_egress: false } })})`;
    await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
      (${seedJobA}, ${projectA}, ${canvasA}, 'audit', 'succeeded', ${sql.json({})}),
      (${msgJobA}, ${projectA}, ${canvasA}, 'explore', 'running', ${sql.json({})})`;
    await sql`INSERT INTO canvas_nodes (id, canvas_id, node_type, title, job_id) VALUES
      (${msgNodeA}, ${canvasA}, 'job', '附件接收节点', ${msgJobA})`;
    await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title) VALUES
      (${finding1}, ${projectA}, ${seedJobA}, 'phase-d-f1', 'Finding 1'),
      (${finding2}, ${projectA}, ${seedJobA}, 'phase-d-f2', 'Finding 2')`;

    const issueToken = async (projectId: string | null, scopes: string[]) => {
      const generated = authModule.generateToken();
      await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES (${randomUUID()}, ${projectId}, ${generated.prefix}, ${generated.hash}, ${scopes})`;
      return { authorization: `Bearer ${generated.plaintext}` };
    };

    const headersA = await issueToken(projectA, ["assets:read", "assets:write", "tasks:read", "tasks:write"]);
    const headersB = await issueToken(projectB, ["assets:read", "assets:write", "tasks:read", "tasks:write"]);
    const adminHeaders = { authorization: "Bearer phase-d-admin-token" };

    // 反例 01 & 02 & 04a：空摘要无前缀上传、双领域联合去重、双任务共享同一 version_id 且分类不扰动阶段 A 快照
    const openApiV1 = Buffer.from(JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Orders Service", version: "1.0.0" },
      paths: { "/orders": { get: {} } },
    }), "utf8");
    const openApiV1Sha = createHash("sha256").update(openApiV1).digest("hex");

    const uploadRes = await app.inject({
      method: "POST",
      url: `/projects/${projectA}/shared-assets`,
      headers: {
        ...headersA,
        "content-type": "application/octet-stream",
        "x-asset-key": "orders.openapi.json",
        "x-asset-content-type": "application/json",
      },
      payload: openApiV1,
    });
    assert.equal(uploadRes.statusCode, 201, uploadRes.payload);
    const ordersAsset = uploadRes.json() as {
      id: string;
      version_id: string;
      content_sha256: string;
      current_version: number;
      metadata_etag: string;
    };
    assert.equal(ordersAsset.content_sha256, openApiV1Sha);

    const beforeSelection = await sharedModule.resolveSharedAssetSelection(sql, projectA, []);
    const jobBeforeCls = await coreModule.createJob({ projectId: projectA, canvasId: canvasA, type: "audit", payload: { task_tag: "before-cls" } });
    assert.ok(jobBeforeCls.job);
    const [beforeJobSnap] = await sql`
      SELECT agent_snapshot_json->'shared_assets' AS files,
             agent_snapshot_json->>'shared_assets_revision' AS revision
      FROM jobs
      WHERE id = ${String(jobBeforeCls.job.id)}`;

    await t.test("反例 01 & 02 & 04a：无前缀上传可按名称检索，双领域更正去重，双任务共享同一 version_id", async () => {
      const searchByName = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/shared-assets?query=orders.openapi.json`,
        headers: headersA,
      });
      assert.equal(searchByName.statusCode, 200, searchByName.payload);
      const foundList = searchByName.json() as { items: Array<{ id: string; classification: { kinds: string[]; platforms: string[]; source: string; revision: number } }> };
      assert.equal(foundList.items.length, 1);
      assert.equal(foundList.items[0]!.id, ordersAsset.id);
      assert.deepEqual(foundList.items[0]!.classification.kinds, ["api"]);
      assert.equal(foundList.items[0]!.classification.source, "auto");

      // 人工覆盖为 api + android/linux 平台
      const patchCls = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${ordersAsset.id}/classification`,
        headers: { ...headersA, "content-type": "application/json" },
        payload: {
          version_id: ordersAsset.version_id,
          expected_classification_revision: foundList.items[0]!.classification.revision,
          classification_override: {
            kinds: ["api"],
            platforms: ["android", "linux"],
          },
        },
      });
      assert.equal(patchCls.statusCode, 200, patchCls.payload);

      // 联合筛选多平台严格去重，只返回同一 version_id 一次
      const unionRes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/shared-assets?platforms=android&platforms=linux`,
        headers: headersA,
      });
      assert.equal(unionRes.statusCode, 200, unionRes.payload);
      const unionBody = unionRes.json() as { items: Array<{ version_id: string }>; counts: { total: number } };
      assert.equal(unionBody.items.length, 1);
      assert.equal(unionBody.counts.total, 1);
      assert.equal(unionBody.items[0]!.version_id, ordersAsset.version_id);

      // 阶段 B 冻结边界：更正前已创建的作业冻结快照与修订保持不可变；新建选择保留完全相同的版本身份，同时冻结更新后的有效分类与新修订。
      const [reReadBeforeJobSnap] = await sql`
        SELECT agent_snapshot_json->'shared_assets' AS files,
               agent_snapshot_json->>'shared_assets_revision' AS revision
        FROM jobs
        WHERE id = ${String(jobBeforeCls.job!.id)}`;
      assert.deepEqual(reReadBeforeJobSnap, beforeJobSnap);

      const afterSelection = await sharedModule.resolveSharedAssetSelection(sql, projectA, []);
      assert.notEqual(afterSelection.revision, beforeSelection.revision);
      const identityOf = (items: typeof beforeSelection.assets) =>
        items.map((item) => ({
          asset_id: item.asset_id,
          version_id: item.version_id,
          version: item.version,
          sha256: item.sha256,
          key: item.key,
          mount_path: item.mount_path,
        }));
      assert.deepEqual(identityOf(afterSelection.assets), identityOf(beforeSelection.assets));
      const updatedOrders = afterSelection.assets.find((item) => item.version_id === ordersAsset.version_id);
      assert.deepEqual(updatedOrders?.classification?.platforms, ["android", "linux"]);
      assert.deepEqual(updatedOrders?.classification?.kinds, ["api"]);
      assert.equal(updatedOrders?.classification?.source, "manual");

      // 两项独立任务共用同一 version_id，各自保留冻结记录
      const jobWeb = await coreModule.createJob({ projectId: projectA, canvasId: canvasA, type: "audit", payload: { task_tag: "web-docs" } });
      const jobMobile = await coreModule.createJob({ projectId: projectA, canvasId: canvasA, type: "audit", payload: { task_tag: "mobile-docs" } });
      assert.ok(jobWeb.job && jobMobile.job);
      const refsWeb = await sql`SELECT version_id, content_sha256 FROM job_shared_asset_versions WHERE job_id = ${String(jobWeb.job.id)}`;
      const refsMobile = await sql`SELECT version_id, content_sha256 FROM job_shared_asset_versions WHERE job_id = ${String(jobMobile.job.id)}`;
      assert.ok(refsWeb.some((r) => r.version_id === ordersAsset.version_id && r.content_sha256 === openApiV1Sha));
      assert.ok(refsMobile.some((r) => r.version_id === ordersAsset.version_id && r.content_sha256 === openApiV1Sha));
    });

    await t.test("反例 07：跨项目同字节零合并，同项目不同 Finding 零泄露", async () => {
      // 项目乙上传完全相同字节与相同逻辑路径
      const uploadB = await app.inject({
        method: "POST",
        url: `/projects/${projectB}/shared-assets`,
        headers: {
          ...headersB,
          "content-type": "application/octet-stream",
          "x-asset-key": "orders.openapi.json",
          "x-asset-content-type": "application/json",
        },
        payload: openApiV1,
      });
      assert.equal(uploadB.statusCode, 201, uploadB.payload);
      const assetB = uploadB.json() as { id: string; version_id: string; content_sha256: string };
      assert.equal(assetB.content_sha256, openApiV1Sha);
      assert.notEqual(assetB.id, ordersAsset.id);
      assert.notEqual(assetB.version_id, ordersAsset.version_id);

      // 项目乙读取项目甲资产必须 403 且不泄露存在性
      const crossRead = await app.inject({
        method: "GET",
        url: `/shared-assets/${ordersAsset.id}`,
        headers: headersB,
      });
      assert.equal(crossRead.statusCode, 403);

      // 项目甲下 Finding 1 专属资产绝不泄露给未绑定或绑定 Finding 2 的作业
      const f1Upload = await app.inject({
        method: "POST",
        url: `/findings/${finding1}/shared-assets`,
        headers: {
          ...headersA,
          "content-type": "application/octet-stream",
          "x-asset-key": "poc/f1-only.txt",
          "x-asset-content-type": "text/plain",
        },
        payload: Buffer.from("finding-1-exclusive-evidence", "utf8"),
      });
      assert.equal(f1Upload.statusCode, 201, f1Upload.payload);
      const f1VersionId = (f1Upload.json() as { version_id: string }).version_id;

      const selF2 = await sharedModule.resolveSharedAssetSelection(sql, projectA, [finding2]);
      assert.equal(selF2.assets.some((item) => item.version_id === f1VersionId), false);
      const selF1 = await sharedModule.resolveSharedAssetSelection(sql, projectA, [finding1]);
      assert.equal(selF1.assets.some((item) => item.version_id === f1VersionId), true);
    });

    await t.test("反例 08：关闭 platform_enabled 后停止新发现与新冻结，既有冻结引用身份不变", async () => {
      const platformUpload = await app.inject({
        method: "POST",
        url: "/platform/shared-assets",
        headers: {
          ...adminHeaders,
          "content-type": "application/octet-stream",
          "x-asset-key": "baseline/platform-guide.md",
          "x-asset-content-type": "text/markdown",
        },
        payload: Buffer.from("# Platform Guide\n\nShared baseline.\n", "utf8"),
      });
      assert.equal(platformUpload.statusCode, 201, platformUpload.payload);
      const platformVersionId = (platformUpload.json() as { version_id: string }).version_id;

      const enablePolicy = await app.inject({
        method: "PATCH",
        url: `/projects/${projectA}/shared-assets/policy`,
        headers: { ...headersA, "content-type": "application/json" },
        payload: { platform_enabled: true },
      });
      assert.equal(enablePolicy.statusCode, 200, enablePolicy.payload);

      const jobBeforeDisable = await coreModule.createJob({ projectId: projectA, canvasId: canvasA, type: "audit", payload: {} });
      assert.ok(jobBeforeDisable.job);
      const refsBefore = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${String(jobBeforeDisable.job.id)}`;
      assert.ok(refsBefore.some((r) => r.version_id === platformVersionId));

      // 关闭平台开关
      const disablePolicy = await app.inject({
        method: "PATCH",
        url: `/projects/${projectA}/shared-assets/policy`,
        headers: { ...headersA, "content-type": "application/json" },
        payload: { platform_enabled: false },
      });
      assert.equal(disablePolicy.statusCode, 200, disablePolicy.payload);

      // 新选择立即可见范围收窄（不再包含平台版本）
      const selAfterDisable = await sharedModule.resolveSharedAssetSelection(sql, projectA, []);
      assert.equal(selAfterDisable.assets.some((item) => item.version_id === platformVersionId), false);

      // 既有作业的冻结引用记录完整保持不变
      const refsPreserved = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${String(jobBeforeDisable.job.id)}`;
      assert.ok(refsPreserved.some((r) => r.version_id === platformVersionId));
    });

    await t.test("反例 09 & 18：上传新版与修改摘要后，旧消息附件与 resume-frozen 锁定 v1，rerun-current 才切 v2", async () => {
      // 绑定 v1 到人类消息附件
      const messageId = randomUUID();
      await humanMessagesModule.createHumanMessage({
        id: messageId,
        canvasId: canvasA,
        target: { kind: "job", node_id: msgNodeA },
        body: "附带 v1 接口文档供复查",
        attachmentVersionIds: [ordersAsset.version_id],
      });

      // 创建作业并冻结 v1
      const created = await coreModule.createJob({ projectId: projectA, canvasId: canvasA, type: "audit", payload: {} });
      assert.ok(created.job);
      const rerunTargetJobId = String(created.job.id);
      const initialRefs = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${rerunTargetJobId}`;
      assert.ok(initialRefs.some((r) => r.version_id === ordersAsset.version_id));

      // 原地上传新版本 v2（二进制端点）并修改摘要
      const openApiV2 = Buffer.from(JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Orders Service", version: "2.0.0" },
        paths: { "/orders": { get: {}, post: {} } },
      }), "utf8");
      const v2Res = await app.inject({
        method: "POST",
        url: `/shared-assets/${ordersAsset.id}/versions`,
        headers: {
          ...headersA,
          "content-type": "application/octet-stream",
          "x-expected-version": "1",
          "x-asset-content-type": "application/json",
        },
        payload: openApiV2,
      });
      assert.equal(v2Res.statusCode, 200, v2Res.payload);
      const ordersV2 = v2Res.json() as { version_id: string; current_version: number; metadata_etag: string };
      assert.equal(ordersV2.current_version, 2);
      assert.notEqual(ordersV2.version_id, ordersAsset.version_id);

      const summaryPatch = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${ordersAsset.id}`,
        headers: { ...headersA, "content-type": "application/json" },
        payload: {
          expected_version: 2,
          expected_metadata_etag: ordersV2.metadata_etag,
          summary: "今天的新版说明不得污染历史消息",
        },
      });
      assert.equal(summaryPatch.statusCode, 200, summaryPatch.payload);

      // 反例 18：原消息附件始终锁定 v1 原件字节，不改版
      const msgContent = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA}/messages/${messageId}/attachments/${ordersAsset.version_id}/content`,
        headers: headersA,
      });
      assert.equal(msgContent.statusCode, 200);
      assert.deepEqual(msgContent.rawPayload, openApiV1);

      // 反例 09：标记失败后按旧快照 resume-frozen 重试，仍严格锁定 v1
      await sql`UPDATE jobs SET status = 'failed', finished_at = now() WHERE id = ${rerunTargetJobId}`;
      const resumed = await rerunModule.requeueJob(rerunTargetJobId, "resume-frozen");
      assert.equal(resumed.kind, "ok", JSON.stringify(resumed));
      assert.equal(resumed.snapshot_refreshed, false, JSON.stringify(resumed));
      const refsAfterResume = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${rerunTargetJobId}`;
      assert.ok(refsAfterResume.some((r) => r.version_id === ordersAsset.version_id));
      assert.equal(refsAfterResume.some((r) => r.version_id === ordersV2.version_id), false);

      // 按当前配置 rerun-current 重跑，才会重新选中 v2
      await sql`UPDATE jobs SET status = 'failed', finished_at = now() WHERE id = ${rerunTargetJobId}`;
      const rerunCurrent = await rerunModule.requeueJob(rerunTargetJobId, "rerun-current");
      assert.equal(rerunCurrent.kind, "ok", JSON.stringify(rerunCurrent));
      assert.equal(rerunCurrent.snapshot_refreshed, true, JSON.stringify(rerunCurrent));
      const refsAfterRerun = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${rerunTargetJobId}`;
      assert.ok(refsAfterRerun.some((r) => r.version_id === ordersV2.version_id));
      assert.equal(refsAfterRerun.some((r) => r.version_id === ordersAsset.version_id), false);
    });

    await t.test("反例 16：隔离知识作业与 trial 试验分支严格清空共享资产与关系表", async () => {
      const sel = await sharedModule.resolveSharedAssetSelection(sql, projectA, []);
      assert.ok(sel.assets.length >= 1, "隔离前项目必须存在至少一份共享资产");
      const baseSnapshot = {
        ...(await roleSnapshotModule.resolveAgentSnapshotForJob(undefined, projectA, "audit")),
        shared_assets: sel.assets,
        shared_assets_revision: sel.revision,
      };

      const trialResult = await sql.begin(async (rawTx) => {
        const tx = rawTx as unknown as typeof sql;
        return jobCreationModule.persistPreparedJob(
          tx,
          { projectId: projectA, canvasId: canvasA, type: "audit", payload: {} },
          {
            snapshot: baseSnapshot,
            payload: {},
            priority: 100,
            assignment: {
              work_id: randomUUID(),
              stage: "trial",
              source_mode: "project_collection",
              inputs: [],
              governance_hash: createHash("sha256").update("phase-d-trial").digest("hex"),
            },
          },
        );
      });
      assert.deepEqual(trialResult.snapshotWithKnobs.shared_assets, []);
      const trialRows = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${String(trialResult.created.id)}`;
      assert.equal(trialRows.length, 0);
    });
  });
}
