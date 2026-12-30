import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";

const base = process.env.TEST_DATABASE_URL;

test(
  "阶段 B 端到端接线：任务指定资料、20 处隔离边界、重跑与 list_shared_assets 实时判权",
  { skip: !base && "需要 TEST_DATABASE_URL" },
  async (t) => {
    const admin = postgres(base!, { max: 1 });
    const dbName = `phase_b_wiring_${randomUUID().replaceAll("-", "")}`;
    const blobDir = await mkdtemp(join(tmpdir(), "phase-b-wiring-"));
    const url = new URL(base!);
    url.pathname = `/${dbName}`;
    await admin`CREATE DATABASE ${admin(dbName)}`;

    Object.assign(process.env, {
      DATABASE_URL: url.href,
      AGENT_MODE: "fake",
      BLOB_DIR: blobDir,
      BLOB_STORE: "fs",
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
    });

    await migrate();
    const { authHook, generateToken } = await import("./auth.js");
    const { registerRoutes } = await import("./routes.js");
    const { createAttempt } = await import("./domains/job-attempt/application.js");
    const { createVerifyRound } = await import("./verify.js");
    const {
      createSharedAsset,
      deleteSharedAsset,
      executeListSharedAssetsForJob,
      hydrateSnapshotSharedAssets,
      resolveInitialMaterializationFiles,
      updateSharedAsset,
    } = await import("./domains/shared-assets/index.js");

    app.addHook("onRequest", authHook);
    await app.register((await import("@fastify/websocket")).default);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    await sql`INSERT INTO projects(id, name) VALUES (${projectId}, '阶段B主项目'), (${otherProjectId}, '阶段B隔离项目')`;
    await sql`INSERT INTO shared_asset_project_policies(project_id, platform_enabled)
      VALUES (${projectId}, true) ON CONFLICT (project_id) DO UPDATE SET platform_enabled = true`;

    const mintToken = async (pid: string | null, scopes: string[]) => {
      const key = generateToken();
      await sql`INSERT INTO api_tokens(name, project_id, token_prefix, token_hash, scopes)
        VALUES (${randomUUID()}, ${pid}, ${key.prefix}, ${key.hash}, ${scopes})`;
      return { authorization: `Bearer ${key.plaintext}` };
    };

    const fullHeaders = await mintToken(projectId, [
      "tasks:read", "tasks:write", "jobs:read", "jobs:write", "jobs:control",
      "assets:read", "assets:write", "events:write", "findings:read", "findings:write",
    ]);

    // 准备资产：2 个项目资产 + 1 个平台资产 + 1 个跨项目资产 + 1 个待归档资产
    const apkV1 = await createSharedAsset({
      scope: "project",
      projectId,
      key: "bin/payment.apk",
      contentType: "application/vnd.android.package-archive",
      bytes: Buffer.from("apk-v1-content"),
      origin: "human",
      actor: "tester",
      labels: { summary: "安卓支付安装包 v1" },
    });
    await updateSharedAsset({
      id: String(apkV1.id),
      actor: "tester",
      classification: {
        version_id: String(apkV1.version_id),
        expected_classification_revision: 1,
        classification_changes: {
          domains: { add: ["mobile"], remove: [] },
          kinds: { add: ["package"], remove: [] },
          platforms: { add: ["android"], remove: [] },
        },
      },
    });

    const apiSpec = await createSharedAsset({
      scope: "project",
      projectId,
      key: "api/payment-openapi.json",
      contentType: "application/json",
      bytes: Buffer.from(JSON.stringify({ openapi: "3.0.3", info: { title: "Payment", version: "1.0" }, paths: {} })),
      origin: "human",
      actor: "tester",
      labels: { summary: "支付接口定义文档" },
    });

    const platformDoc = await createSharedAsset({
      scope: "platform",
      key: "guides/web-checklist.md",
      contentType: "text/markdown",
      bytes: Buffer.from("# Web 审计核查单"),
      origin: "human",
      actor: "admin",
      labels: { summary: "平台 Web 审计核查单" },
    });
    await updateSharedAsset({
      id: String(platformDoc.id),
      actor: "admin",
      classification: {
        version_id: String(platformDoc.version_id),
        expected_classification_revision: 1,
        classification_changes: {
          domains: { add: ["web"], remove: [] },
          kinds: { add: ["document"], remove: [] },
          platforms: { add: ["linux"], remove: [] },
        },
      },
    });

    const foreignAsset = await createSharedAsset({
      scope: "project",
      projectId: otherProjectId,
      key: "secret/foreign.txt",
      contentType: "text/plain",
      bytes: Buffer.from("foreign-secret"),
      origin: "human",
      actor: "other",
    });

    const archivedAsset = await createSharedAsset({
      scope: "project",
      projectId,
      key: "obsolete/old.txt",
      contentType: "text/plain",
      bytes: Buffer.from("archived-data"),
      origin: "human",
      actor: "tester",
    });
    await deleteSharedAsset(String(archivedAsset.id), {
      expectedVersionId: String(archivedAsset.version_id),
    });

    await t.test("POST /projects/:id/tasks 默认不传 shared_asset_inputs 时 Hub 严格 catalog_readonly（零挂载、无 read_path、不扩权）", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/tasks`,
        headers: fullHeaders,
        payload: { title: "默认任务 Hub 仅目录只读", content: "读取项目已授权合成资料", allow_egress: false },
      });
      assert.equal(res.statusCode, 201, res.payload);
      const created = res.json() as { canvas_id: string; job: { id: string } };
      const [row] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${created.job.id}`;
      const snap = row.agent_snapshot_json as Record<string, unknown>;
      assert.equal(snap.shared_assets_isolation_mode, "catalog_readonly");
      const policy = snap.shared_assets_policy as Record<string, unknown>;
      assert.equal(policy.allow_initial_delivery, false);
      assert.equal(policy.can_request_assets, false);
      assert.equal(policy.can_list_catalog, true);
      const assets = await hydrateSnapshotSharedAssets(sql, projectId, snap) as unknown as Array<Record<string, unknown>>;
      assert.equal(assets.length, 3);
      assert.ok(assets.every((a) => !("blob_uri" in a)));
      assert.ok(assets.every((a) => a.initial_delivery === false && a.delivery_mode === "candidate" && a.selection_reason === "scope_candidate"));
      // 严禁突破跨项目与归档边界。
      assert.equal(assets.some((a) => a.version_id === String(foreignAsset.version_id)), false);
      assert.equal(assets.some((a) => a.version_id === String(archivedAsset.version_id)), false);

      // Hub 处于 catalog_readonly，Dispatcher 严禁物化任何初始文件。
      const mat = await resolveInitialMaterializationFiles(sql, snap as never);
      assert.equal(mat.deliveredAssets.length, 0);
      assert.equal(mat.blobUrisBySha256.size, 0);

      // list_shared_assets 仅暴露授权候选元数据，绝不返回 read_path，且不包含跨项目或已归档文件。
      const listed = await executeListSharedAssetsForJob(sql, {
        jobId: created.job.id,
        attemptId: null,
        projectId,
        findingIds: [],
        snapshot: snap as never,
        rawInput: {},
      });
      assert.equal(listed.total, 3);
      assert.equal(listed.counts.delivered, 0);
      assert.ok(listed.assets.every((a) => a.delivered === false && !("read_path" in a) && !("mount_path" in a)));
      assert.equal(listed.assets.some((a) => a.version_id === String(foreignAsset.version_id)), false);
      assert.equal(listed.assets.some((a) => a.version_id === String(archivedAsset.version_id)), false);
    });

    let explicitCanvasId = "";
    let explicitJobId = "";
    await t.test("POST /projects/:id/tasks 传 shared_asset_inputs 去重并冻结到画布（Hub 仍 catalog_readonly 零挂载，透传执行 worker 才初始交付）", async () => {
      const inputRef = { version_id: String(apkV1.version_id), content_sha256: String(apkV1.content_sha256) };
      const res = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/tasks`,
        headers: fullHeaders,
        payload: {
          title: "指定安装包任务",
          content: "分析支付安装包",
          allow_egress: false,
          shared_asset_inputs: [inputRef, inputRef],
        },
      });
      assert.equal(res.statusCode, 201, res.payload);
      const created = res.json() as { canvas_id: string; job: { id: string } };
      explicitCanvasId = created.canvas_id;
      explicitJobId = created.job.id;

      // 1. Hub 自身仍严格 catalog_readonly（不向 hub 沙箱挂载原件，仅校验/去重并记录 explicit_user_input 语义）。
      const [row] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${explicitJobId}`;
      const snap = row.agent_snapshot_json as Record<string, unknown>;
      assert.equal(snap.shared_assets_isolation_mode, "catalog_readonly");
      const assets = await hydrateSnapshotSharedAssets(sql, projectId, snap) as unknown as Array<Record<string, unknown>>;
      assert.ok(assets.every((a) => !("blob_uri" in a)));
      assert.ok(assets.every((a) => a.initial_delivery === false));
      const explicitEntry = assets.find((a) => a.version_id === String(apkV1.version_id));
      assert.equal(explicitEntry?.selection_reason, "explicit_user_input");
      const hubMat = await resolveInitialMaterializationFiles(sql, snap as never);
      assert.equal(hubMat.deliveredAssets.length, 0);

      // 2. 画布 target_json.shared_asset_inputs 冻结去重后的手选输入；执行 worker（role_kind=role）按需/透传仅初始交付该项并从 shared_asset_blobs 查 blob_uri。
      const [canvasRow] = await sql`SELECT target_json FROM canvases WHERE id = ${explicitCanvasId}`;
      assert.deepEqual(
        (canvasRow.target_json as Record<string, unknown>).shared_asset_inputs,
        [inputRef, inputRef],
      );
      const workerRes = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: fullHeaders,
        payload: {
          project_id: projectId,
          canvas_id: explicitCanvasId,
          type: "audit",
          payload: {},
          shared_asset_inputs: [inputRef, inputRef],
        },
      });
      assert.equal(workerRes.statusCode, 201, workerRes.payload);
      const [workerRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${String(workerRes.json().id)}`;
      const workerSnap = workerRow.agent_snapshot_json as Record<string, unknown>;
      assert.equal(workerSnap.shared_assets_isolation_mode, "standard");
      const workerAssets = await hydrateSnapshotSharedAssets(sql, projectId, workerSnap) as unknown as Array<Record<string, unknown>>;
      assert.ok(workerAssets.every((a) => !("blob_uri" in a)));
      const delivered = workerAssets.filter((a) => a.initial_delivery === true);
      const candidates = workerAssets.filter((a) => a.initial_delivery === false);
      assert.deepEqual(delivered.map((a) => a.version_id), [String(apkV1.version_id)]);
      assert.equal(delivered[0]?.selection_reason, "explicit_user_input");
      assert.equal(candidates.length, 2);

      const mat = await resolveInitialMaterializationFiles(sql, workerSnap as never);
      assert.deepEqual(mat.deliveredAssets.map((a) => a.version_id), [String(apkV1.version_id)]);
      assert.ok(mat.blobUrisBySha256.get(String(apkV1.content_sha256)));
      assert.equal(mat.blobUrisBySha256.size, 1);
    });

    await t.test("POST /projects/:id/tasks 拒绝跨项目、已归档与摘要不匹配输入且不泄露存在性", async () => {
      const beforeCount = (await sql`SELECT id FROM canvases WHERE project_id = ${projectId}`).length;
      for (const badInput of [
        { version_id: String(foreignAsset.version_id), content_sha256: String(foreignAsset.content_sha256) },
        { version_id: String(archivedAsset.version_id), content_sha256: String(archivedAsset.content_sha256) },
        { version_id: String(apkV1.version_id), content_sha256: "0".repeat(64) },
      ]) {
        const res = await app.inject({
          method: "POST",
          url: `/projects/${projectId}/tasks`,
          headers: fullHeaders,
          payload: {
            title: "非法指定资料",
            content: "应拒绝且不建单",
            allow_egress: false,
            shared_asset_inputs: [badInput],
          },
        });
        assert.equal(res.statusCode, 409, res.payload);
        const body = res.json() as Record<string, unknown>;
        assert.equal(body.error_code, "shared_asset_input_rejected");
        assert.equal(body.requires_user_confirmation, false);
        assert.equal(res.payload.includes("foreign.txt"), false);
        assert.equal(res.payload.includes("old.txt"), false);
      }
      assert.equal((await sql`SELECT id FROM canvases WHERE project_id = ${projectId}`).length, beforeCount);
    });

    let apkV2VersionId = "";
    let apkV2Sha = "";
    await t.test("提交前升版冲突返 409 shared_asset_input_superseded 保留草稿，且 /tasks/:id/retry 冲突时不清空画布", async () => {
      const updated = await updateSharedAsset({
        id: String(apkV1.id),
        expectedVersion: 1,
        expectedMetadataEtag: String(apkV1.metadata_etag),
        actor: "tester",
        content: "apk-v2-content",
        summary: "安卓支付安装包 v2",
      });
      apkV2VersionId = String(updated.version_id);
      apkV2Sha = String(updated.content_sha256);

      // 1. 仍用 v1 提交新任务 -> 409 superseded，附 v2 信息，绝不静默替换。
      const conflictRes = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/tasks`,
        headers: fullHeaders,
        payload: {
          title: "旧版冲突任务",
          content: "需用户确认新版",
          allow_egress: false,
          shared_asset_inputs: [{ version_id: String(apkV1.version_id), content_sha256: String(apkV1.content_sha256) }],
        },
      });
      assert.equal(conflictRes.statusCode, 409, conflictRes.payload);
      const conflictBody = conflictRes.json() as {
        error_code: string;
        requires_user_confirmation: boolean;
        preserve_draft: boolean;
        shared_asset_input_errors: Array<{ superseded_detail?: { current_version: number; current_version_id: string } }>;
      };
      assert.equal(conflictBody.error_code, "shared_asset_input_superseded");
      assert.equal(conflictBody.requires_user_confirmation, true);
      assert.equal(conflictBody.preserve_draft, true);
      assert.equal(conflictBody.shared_asset_input_errors[0]?.superseded_detail?.current_version, 2);
      assert.equal(conflictBody.shared_asset_input_errors[0]?.superseded_detail?.current_version_id, apkV2VersionId);

      // 2. 用户显式改为 v2 重新提交 -> 201 接受。
      const acceptedRes = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/tasks`,
        headers: fullHeaders,
        payload: {
          title: "确认新版任务",
          content: "显式采用 v2",
          allow_egress: false,
          shared_asset_inputs: [{ version_id: apkV2VersionId, content_sha256: apkV2Sha }],
        },
      });
      assert.equal(acceptedRes.statusCode, 201, acceptedRes.payload);

      // 3. 对仍绑定 v1 的已完成画布发起 /tasks/:canvasId/retry -> 409 且清空前拦截，原 Job 仍在。
      await sql`UPDATE jobs SET status = 'failed' WHERE id = ${explicitJobId}`;
      const retryRes = await app.inject({
        method: "POST",
        url: `/tasks/${explicitCanvasId}/retry`,
        headers: fullHeaders,
      });
      assert.equal(retryRes.statusCode, 409, retryRes.payload);
      assert.equal(retryRes.json().error_code, "shared_asset_input_superseded");
      const [stillThere] = await sql`SELECT id FROM jobs WHERE id = ${explicitJobId}`;
      assert.ok(stillThere, "retry 发生升版冲突时绝不得清空原画布 Job");
    });

    await t.test("反例 09：resume-frozen 保持冻结 v1 与旧修订，rerun-current 重选 v2 并更新关系表", async () => {
      const [beforeRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${explicitJobId}`;
      const beforeSnap = beforeRow.agent_snapshot_json as Record<string, unknown>;
      const beforeRevision = String(beforeSnap.shared_assets_revision);

      // resume-frozen：维持旧快照 v1 与原修订。
      const resumeRes = await app.inject({
        method: "POST",
        url: `/jobs/${explicitJobId}/resume`,
        headers: fullHeaders,
      });
      assert.equal(resumeRes.statusCode, 200, resumeRes.payload);
      const [afterResume] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${explicitJobId}`;
      assert.equal(afterResume.agent_snapshot_json.shared_assets_revision, beforeRevision);
      const resumedApk = (await hydrateSnapshotSharedAssets(sql, projectId, afterResume.agent_snapshot_json as Record<string, unknown>))
        .find((a) => a.asset_id === String(apkV1.id));
      assert.equal(resumedApk?.version_id, String(apkV1.version_id));

      // rerun-current：按当前目录重选 v2、更新修订与 job_shared_asset_versions。
      await sql`UPDATE jobs SET status = 'failed' WHERE id = ${explicitJobId}`;
      const rerunRes = await app.inject({
        method: "POST",
        url: `/jobs/${explicitJobId}/rerun-current`,
        headers: fullHeaders,
      });
      assert.equal(rerunRes.statusCode, 200, rerunRes.payload);
      const [afterRerun] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${explicitJobId}`;
      assert.notEqual(afterRerun.agent_snapshot_json.shared_assets_revision, beforeRevision);
      const rerunApk = (await hydrateSnapshotSharedAssets(sql, projectId, afterRerun.agent_snapshot_json as Record<string, unknown>))
        .find((a) => a.asset_id === String(apkV1.id));
      assert.equal(rerunApk?.version_id, apkV2VersionId);
      assert.equal(rerunApk?.selection_reason, "explicit_user_input");
      assert.equal(rerunApk?.initial_delivery, false, "Hub 重跑仍保持 catalog_readonly 零初始挂载");
      const boundRows = await sql`SELECT version_id::text AS version_id FROM job_shared_asset_versions WHERE job_id = ${explicitJobId}`;
      assert.ok(boundRows.some((r) => r.version_id === apkV2VersionId));
      assert.ok(!boundRows.some((r) => r.version_id === String(apkV1.version_id)));
    });

    let makerJobId = "";
    await t.test("POST /jobs、/projects/:id/events 与 verify_finding 独立复核零挂载隔离边界", async () => {
      // 1. /projects/:id/events 创建 hub_reason：严格 catalog_readonly、零初始挂载且禁止按需补取。
      const evtRes = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/events`,
        headers: fullHeaders,
        payload: { event_id: "evt-1", source: "ci", event_type: "build" },
      });
      assert.equal(evtRes.statusCode, 201, evtRes.payload);
      const [evtJob] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${evtRes.json().job.id as string}`;
      assert.equal(evtJob.agent_snapshot_json.shared_assets_isolation_mode, "catalog_readonly");
      assert.equal(evtJob.agent_snapshot_json.shared_assets_policy.can_request_assets, false);
      const evtAssets = await hydrateSnapshotSharedAssets(sql, projectId, evtJob.agent_snapshot_json as Record<string, unknown>);
      assert.ok(evtAssets.every((a) => a.initial_delivery === false));
      assert.equal(evtAssets.some((a) => a.version_id === String(foreignAsset.version_id)), false);

      // 2. POST /jobs 无 shared_asset_inputs 的普通 audit：零初始挂载、允许运行期 request_shared_asset 按需补取。
      const plainAuditRes = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: fullHeaders,
        payload: {
          project_id: projectId,
          canvas_id: explicitCanvasId,
          type: "audit",
          payload: {},
        },
      });
      assert.equal(plainAuditRes.statusCode, 201, plainAuditRes.payload);
      const [plainAuditRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${String(plainAuditRes.json().id)}`;
      assert.equal(plainAuditRow.agent_snapshot_json.shared_assets_isolation_mode, "standard");
      assert.equal(plainAuditRow.agent_snapshot_json.shared_assets_policy.can_request_assets, true);
      const plainAuditMat = await resolveInitialMaterializationFiles(sql, plainAuditRow.agent_snapshot_json as never);
      assert.equal(plainAuditMat.deliveredAssets.length, 0);

      // 3. POST /jobs 传 shared_asset_inputs -> 仅初始交付指定版本，其余候选不含 read_path 且支持按需补取。
      const auditRes = await app.inject({
        method: "POST",
        url: "/jobs",
        headers: fullHeaders,
        payload: {
          project_id: projectId,
          canvas_id: explicitCanvasId,
          type: "audit",
          payload: {},
          shared_asset_inputs: [{ version_id: apkV2VersionId, content_sha256: apkV2Sha }],
        },
      });
      assert.equal(auditRes.statusCode, 201, auditRes.payload);
      makerJobId = String(auditRes.json().id);
      const [makerJobRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${makerJobId}`;
      assert.equal(makerJobRow.agent_snapshot_json.shared_assets_isolation_mode, "standard");
      assert.equal(makerJobRow.agent_snapshot_json.shared_assets_policy.can_request_assets, true);
      const makerDelivered = (await hydrateSnapshotSharedAssets(sql, projectId, makerJobRow.agent_snapshot_json as Record<string, unknown>))
        .filter((a) => a.initial_delivery === true);
      assert.deepEqual(makerDelivered.map((a) => a.version_id), [apkV2VersionId]);

      // 4. verify_finding 独立复核（反例 16）：严格隔离 maker 发布的 agent 资产，且始终保持零初始挂载与零 read_path。
      const makerSandboxId = "phase-b-maker-sb";
      await sql`UPDATE jobs SET status = 'running', sandbox_id = ${makerSandboxId}, lease_expires_at = now() + interval '10 minutes'
        WHERE id = ${makerJobId}`;
      const makerAttempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, makerJobId));
      const makerArtifact = await createSharedAsset({
        scope: "project",
        projectId,
        key: "maker/self-note.md",
        contentType: "text/markdown",
        bytes: Buffer.from("maker 自述结论"),
        origin: "agent",
        actor: `job:${makerJobId}`,
        jobId: makerJobId,
        attemptId: String(makerAttempt.id),
        sandboxId: makerSandboxId,
      });
      const findingId = randomUUID();
      await sql`INSERT INTO findings(id, project_id, job_id, fingerprint, title, severity, verify_status)
        VALUES (${findingId}, ${projectId}, ${makerJobId}, 'fp-phase-b', '待独立验证缺陷', 'high', 'pending')`;
      const [findingRow] = await sql`SELECT * FROM findings WHERE id = ${findingId}`;
      const verifyRound = await sql.begin((tx) =>
        createVerifyRound(tx as unknown as typeof sql, {
          projectId,
          canvasId: explicitCanvasId,
          finding: findingRow as Record<string, unknown>,
          parentJobId: makerJobId,
          followupDepth: 0,
          priorityBase: 50,
          manualOverride: true,
        }),
      );
      assert.ok(verifyRound);
      const [verifyJob] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${verifyRound.jobId}`;
      assert.equal(verifyJob.agent_snapshot_json.shared_assets_isolation_mode, "independent_review");
      const verifyAssets = await hydrateSnapshotSharedAssets(sql, projectId, verifyJob.agent_snapshot_json as Record<string, unknown>);
      const verifyVersionIds = verifyAssets.map((a) => a.version_id);
      assert.equal(verifyVersionIds.includes(String(makerArtifact.version_id)), false, "独立复核必须隔离 maker 发布的 Agent 资产");
      assert.equal(verifyVersionIds.includes(apkV2VersionId), true, "独立复核保留人工来源资产候选");
      assert.ok(verifyAssets.every((a) => a.initial_delivery === false), "独立复核严格保持零初始挂载");
      const verifyMat = await resolveInitialMaterializationFiles(sql, verifyJob.agent_snapshot_json as never);
      assert.equal(verifyMat.deliveredAssets.length, 0, "独立复核 Dispatcher 不得物化初始文件");
      const verifyList = await executeListSharedAssetsForJob(sql, {
        jobId: verifyRound.jobId,
        attemptId: null,
        projectId,
        findingIds: [findingId],
        snapshot: verifyJob.agent_snapshot_json as never,
        rawInput: {},
      });
      assert.equal(verifyList.counts.delivered, 0);
      assert.ok(verifyList.assets.every((a) => !("read_path" in a)));
    });

    await t.test("反例 06/08/15：executeListSharedAssetsForJob 实时重验权限、游标绑定与已确认交付 read_path 门禁", async () => {
      // 使用普通执行 worker（makerJobId，standard 模式，初始交付 apkV2）；同时验证 Hub（explicitJobId，catalog_readonly）绝不暴露 read_path。
      const [hubRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${explicitJobId}`;
      const hubList = await executeListSharedAssetsForJob(sql, {
        jobId: explicitJobId,
        attemptId: null,
        projectId,
        findingIds: [],
        snapshot: hubRow.agent_snapshot_json as never,
        rawInput: {},
      });
      assert.equal(hubList.isolation_mode, "catalog_readonly");
      assert.equal(hubList.counts.delivered, 0);
      assert.ok(hubList.assets.every((a) => !("read_path" in a)));

      const [jobRow] = await sql`SELECT id, agent_snapshot_json FROM jobs WHERE id = ${makerJobId}`;
      const snapshot = jobRow.agent_snapshot_json as Record<string, unknown>;
      const attempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, makerJobId));
      const attemptId = String(attempt.id);

      // 1. 初始状态：仅 apkV2 为 initial_delivery=true 携带 read_path；未交付的 apiSpec 与 platformDoc 严禁携带 read_path。
      const initialList = await executeListSharedAssetsForJob(sql, {
        jobId: makerJobId,
        attemptId,
        projectId,
        findingIds: [],
        snapshot: snapshot as never,
        rawInput: { prefer: { domains: ["移动端"], kinds: ["接口定义"] } },
      });
      assert.equal(initialList.total, 3);
      assert.equal(initialList.counts.delivered, 1);
      const deliveredItem = initialList.assets.find((a) => a.version_id === apkV2VersionId);
      const apiItem = initialList.assets.find((a) => a.version_id === String(apiSpec.version_id));
      const platItem = initialList.assets.find((a) => a.version_id === String(platformDoc.version_id));
      assert.ok(deliveredItem?.read_path);
      assert.equal("read_path" in (apiItem as object), false);
      assert.equal("mount_path" in (apiItem as object), false);
      assert.equal("read_path" in (platItem as object), false);

      // 2. 写入一条 outcome='not_delivered' 与一条 outcome='delivered' 的 job_attempt_effects：仅后者解锁 read_path。
      await sql`
        INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, replay_policy, status, resource_identity_json, settlement_json)
        VALUES
          (${attemptId}, ${makerJobId}, 'deliver-denied', 'shared_asset_deliver', 1, 'never', 'settled',
            ${sql.json({ version_id: String(platformDoc.version_id) })}, ${sql.json({ outcome: "not_delivered" })}),
          (${attemptId}, ${makerJobId}, 'deliver-ok', 'shared_asset_deliver', 2, 'never', 'settled',
            ${sql.json({ version_id: String(apiSpec.version_id) })}, ${sql.json({ outcome: "delivered" })})`;

      const afterDeliver = await executeListSharedAssetsForJob(sql, {
        jobId: makerJobId,
        attemptId,
        projectId,
        findingIds: [],
        snapshot: snapshot as never,
        rawInput: { limit: 2, sort: "key" },
      });
      assert.equal(afterDeliver.total, 3);
      assert.equal(afterDeliver.counts.delivered, 2);
      assert.ok(afterDeliver.next_cursor);
      const fullAfterDeliver = await executeListSharedAssetsForJob(sql, {
        jobId: makerJobId,
        attemptId,
        projectId,
        findingIds: [],
        snapshot: snapshot as never,
        rawInput: {},
      });
      assert.ok(fullAfterDeliver.assets.find((a) => a.version_id === String(apiSpec.version_id))?.read_path);
      assert.equal("read_path" in (fullAfterDeliver.assets.find((a) => a.version_id === String(platformDoc.version_id)) as object), false);

      // 3. 分页中途关闭平台开关（反例 08、15）：下一页立即先判权再计数，platformDoc 消失且总数降为 2。
      await sql`UPDATE shared_asset_project_policies SET platform_enabled = false WHERE project_id = ${projectId}`;
      const afterToggleOff = await executeListSharedAssetsForJob(sql, {
        jobId: makerJobId,
        attemptId,
        projectId,
        findingIds: [],
        snapshot: snapshot as never,
        rawInput: { limit: 2, sort: "key", cursor: afterDeliver.next_cursor },
      });
      assert.equal(afterToggleOff.total, 2);
      assert.equal(afterToggleOff.counts.total, 2);
      assert.equal(afterToggleOff.assets.some((a) => a.version_id === String(platformDoc.version_id)), false);
    });
  },
);
