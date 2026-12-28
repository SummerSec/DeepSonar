/**
 * ADR-0033 / 提案 #1668 阶段 C 按需只读交付控制面 PostgreSQL 集成回归。
 * 覆盖反例：08、09、10、11、12、13、14、16、17。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";
import {
  OnDemandPublishError,
  initializeOnDemandVolumeLayout,
  publishFrozenAssetOnce,
  reconcilePendingPublish,
} from "@deepsonar/runtime-sandbox";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import type { SharedAssetDeliveryRuntime } from "./domains/shared-assets/on-demand-delivery.js";

const base = process.env.TEST_DATABASE_URL;

test("ADR-0033 阶段 C：request_shared_asset 按需交付、幂等、RepairFeedback、撤权、未知对账与引用核对", {
  skip: !base && "需要 TEST_DATABASE_URL",
}, async (t) => {
  const admin = postgres(base!, { max: 1 });
  const dbName = `shared_asset_ondemand_${randomUUID().replaceAll("-", "")}`;
  const blobDir = await mkdtemp(join(tmpdir(), "deepsonar-ondemand-blobs-"));
  const volumeRoot = await mkdtemp(join(tmpdir(), "deepsonar-ondemand-vol-"));
  const dbUrl = new URL(base!);
  dbUrl.pathname = `/${dbName}`;
  await admin`CREATE DATABASE ${admin(dbName)}`;
  Object.assign(process.env, {
    DATABASE_URL: dbUrl.href,
    AGENT_MODE: "fake",
    BLOB_DIR: blobDir,
    BLOB_STORE: "fs",
    DEEPSONAR_AUTH_REQUIRED: "true",
    DEEPSONAR_SHARED_ASSET_MAX_JOB_FILES: "64",
    DEEPSONAR_SHARED_ASSET_MAX_JOB_BYTES: String(256 * 1024 * 1024),
  });

  const { sql, migrate } = await import("./db.js");
  const { default: Fastify } = await import("fastify");
  const control = Fastify();
  t.after(async () => {
    await control.close();
    await sql.end({ timeout: 5 });
    await admin`DROP DATABASE ${admin(dbName)}`;
    await admin.end();
    await rm(blobDir, { recursive: true, force: true });
    await rm(volumeRoot, { recursive: true, force: true });
  });

  await migrate();
  const api = await import("./domains/platform-api/index.js");
  const { createAttempt, beginEffect } = await import("./domains/job-attempt/application.js");
  const {
    SHARED_ASSETS_READONLY_ROOT,
    createSharedAsset,
    materializeSharedAssetBlob,
    updateSharedAsset,
    executeListSharedAssetsForJob,
    executeRequestSharedAsset,
    readSharedAssetDeliveryReceipt,
    SharedAssetDeliveryRejectionError,
  } = await import("./domains/shared-assets/index.js");
  const { createSharedAssetRequester } = await import("./shared-asset-request-control.js");
  const { resolveReportCitations } = await import("./report-citations.js");
  const { maybeDispatchReport } = await import("./report.js");
  const { ControlInputError } = await import("./control-input.js");

  const localVolumeRuntime = (root: string): SharedAssetDeliveryRuntime => ({
    publish: (input) => publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: input.jobId,
      attemptId: input.attemptId,
      volumeGeneration: input.generation,
      versionId: input.versionId,
      relativePath: input.relativePath,
      expectedSha256: input.expectedSha256,
      expectedByteLength: input.expectedByteLength,
      source: { kind: "file", sourcePath: input.sourcePath },
      verifyBeforePublish: input.verifyBeforePublish,
    }),
    reconcile: (input) => reconcilePendingPublish({
      volumeRoot: root,
      jobId: input.jobId,
      attemptId: input.attemptId,
      expectedVolumeGeneration: input.generation,
      observedVolumeGeneration: input.generation,
      versionId: input.versionId,
      relativePath: input.relativePath,
      expectedSha256: input.expectedSha256,
      expectedByteLength: input.expectedByteLength,
    }),
  });

  const sharedRuntime = localVolumeRuntime(volumeRoot);
  api.registerPlatformControlRoutes(control, { sharedAssetDeliveryRuntime: sharedRuntime });
  await control.ready();

  const projectA = randomUUID();
  const projectB = randomUUID();
  const canvasA = randomUUID();
  await sql`INSERT INTO projects(id, name) VALUES (${projectA}, '项目甲'), (${projectB}, '项目乙')`;
  await sql`INSERT INTO canvases(id, project_id, title, target_json)
    VALUES (${canvasA}, ${projectA}, '按需交付验证', ${sql.json({ network_policy: { allow_egress: false } })})`;
  await sql`INSERT INTO shared_asset_project_policies(project_id, platform_enabled) VALUES (${projectA}, true)`;

  const asset1 = await createSharedAsset({
    key: "specs/auth-v1.md",
    bytes: Buffer.from("auth-spec-v1-body\n"),
    scope: "project",
    projectId: projectA,
    origin: "human",
    actor: "测试者",
    contentType: "text/markdown",
    labels: { summary: "认证规格 v1" },
  });
  const asset2 = await createSharedAsset({
    key: "scripts/check.sh",
    bytes: Buffer.from("#!/bin/sh\necho ok\n"),
    scope: "project",
    projectId: projectA,
    origin: "human",
    actor: "测试者",
    contentType: "text/x-shellscript",
    labels: { summary: "复现脚本" },
  });
  const platformAsset = await createSharedAsset({
    key: "rules/platform-baseline.txt",
    bytes: Buffer.from("platform-baseline-secret\n"),
    scope: "platform",
    origin: "human",
    actor: "管理员",
    contentType: "text/plain",
    labels: { summary: "平台基线规则" },
  });
  const foreignAsset = await createSharedAsset({
    key: "foreign/secret.txt",
    bytes: Buffer.from("foreign-project-secret\n"),
    scope: "project",
    projectId: projectB,
    origin: "human",
    actor: "他方测试者",
    contentType: "text/plain",
  });

  const makeCandidate = (
    row: Record<string, unknown>,
    scope: "project" | "platform" | "finding",
    findingId: string | null = null,
  ) => {
    const key = String(row.logical_key ?? row.key ?? "");
    assert.ok(key && key !== "undefined", `shared asset row 缺少 logical_key: ${JSON.stringify(row)}`);
    const mountPath = scope === "finding"
      ? `${SHARED_ASSETS_READONLY_ROOT}/finding/${findingId}/${key}`
      : `${SHARED_ASSETS_READONLY_ROOT}/${scope}/${key}`;
    return {
      asset_id: String(row.id),
      version_id: String(row.version_id),
      scope,
      project_id: scope === "platform" ? null : projectA,
      key,
      version: Number(row.current_version ?? 1),
      sha256: String(row.content_sha256),
      bytes: Number(row.bytes),
      content_type: String(row.content_type ?? "application/octet-stream"),
      labels: (row.labels_json as Record<string, string> | undefined) ?? {},
      mount_path: mountPath,
      finding_id: findingId,
      origin: "human" as const,
      classification: {
        domains: [],
        kinds: [],
        platforms: [],
        suggestions: { domains: [], kinds: [], platforms: [] },
        revision: 0,
      },
      classification_revision: 0,
      initial_delivery: false,
      delivery_mode: "candidate" as const,
      selection_reason: "scope_candidate" as const,
      selection_basis: ["scope_candidate"] as Array<"scope_candidate">,
    };
  };

  const snapshot = {
    name: "audit",
    role_kind: "role",
    platform_tools: ["list_shared_assets", "request_shared_asset", "emit_fact", "mark_job_done"],
    shared_assets_revision: "rev-stage-c",
    // 故意省略 blob_uri，验证阶段 C 始终从 shared_asset_blobs 实时解析。
    shared_assets: [
      makeCandidate(asset1, "project"),
      makeCandidate(asset2, "project"),
      makeCandidate(platformAsset, "platform"),
    ],
  } as unknown as AgentRuntimeSnapshot;

  const jobId = randomUUID();
  const generation = randomUUID();
  await sql`
    INSERT INTO jobs(id, project_id, canvas_id, type, status, started_at, lease_expires_at, agent_snapshot_json)
    VALUES (${jobId}, ${projectA}, ${canvasA}, 'audit', 'running', now(), now() + interval '1 hour', ${sql.json(snapshot as never)})`;
  const attempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, jobId));
  const attemptId = String(attempt.id);
  await sql.begin((tx) => beginEffect(tx as unknown as typeof sql, attemptId, {
    effectId: "provision:1",
    kind: "provision",
    resourceIdentity: {
      job_id: jobId,
      attempt_id: attemptId,
      shared_assets_generation: generation,
      shared_assets_volume_name: `deepsonar-assets-g${generation.replaceAll("-", "")}`,
    },
    intent: { image_ref: "test", network: "none" },
  }));
  await initializeOnDemandVolumeLayout({ volumeRoot, jobId, attemptId, volumeGeneration: generation });

  const requester = createSharedAssetRequester({
    db: sql,
    jobId,
    jobType: "audit",
    attemptId,
    projectId: projectA,
    snapshot,
    runtime: sharedRuntime,
  });

  api.registerRuntimeHandler(jobId, async (context) => {
    if (context.operationId === "list_shared_assets") {
      const findingIds = [...new Set(
        (snapshot.shared_assets ?? [])
          .filter((item) => item.scope === "finding" && typeof item.finding_id === "string" && item.finding_id)
          .map((item) => item.finding_id as string),
      )];
      const rawInput = context.input && typeof context.input === "object" && !Array.isArray(context.input)
        ? context.input as Record<string, unknown>
        : {};
      return {
        accepted: true,
        operation: "list_shared_assets",
        ...await executeListSharedAssetsForJob(sql, {
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          findingIds,
          snapshot,
          rawInput,
        }),
      };
    }
    if (context.operationId === "request_shared_asset") {
      return { ...await requester(context.input, context.idempotencyKey) };
    }
    return {};
  }, ["list_shared_assets", "request_shared_asset"]);

  const grant = await api.mintJobCapabilityToken(jobId, {
    operationIds: ["list_shared_assets", "request_shared_asset"],
  });
  const authHeaders = (key = randomUUID()) => ({
    authorization: `Bearer ${grant.token}`,
    "idempotency-key": key,
  });

  await t.test("反例 10 + 09：零初始交付按需交付单文件，升版 v2 后同 Job 仍锁定交付冻结 v1", async () => {
    // 初始 list_shared_assets：3 个候选全部 delivered=false 且无 read_path。
    const listBefore = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/list_shared_assets`,
      headers: authHeaders(),
      payload: {},
    });
    assert.equal(listBefore.statusCode, 200, listBefore.payload);
    const beforeJson = listBefore.json();
    assert.equal(beforeJson.candidate_count, 3);
    assert.equal(beforeJson.delivered_count, 0);
    for (const item of beforeJson.assets as Array<Record<string, unknown>>) {
      assert.equal(item.delivered, false);
      assert.equal("read_path" in item, false);
      assert.equal("mount_path" in item, false);
    }

    // 资产 1 升版至 v2 后，原冻结 v1 仍可被本 Job 按需交付且内容保持 v1（反例 09）。
    await updateSharedAsset({
      id: String(asset1.id),
      expectedVersion: 1,
      expectedMetadataEtag: String(asset1.metadata_etag),
      actor: "维护者",
      content: "auth-spec-v2-changed\n",
      summary: "新版 v2",
    });

    const deliveredKey = randomUUID();
    const res = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(deliveredKey),
      payload: {
        version_id: String(asset1.version_id),
        content_sha256: String(asset1.content_sha256),
        reason: "核对认证规格 v1",
      },
    });
    assert.equal(res.statusCode, 200, res.payload);
    const body = res.json();
    assert.equal(body.accepted, true);
    assert.equal(body.status, "delivered");
    assert.equal(body.already_delivered, false);
    assert.equal(body.counted_bytes, Number(asset1.bytes));
    assert.equal(body.read_path, `${SHARED_ASSETS_READONLY_ROOT}/project/specs/auth-v1.md`);

    // 仅该 1 份文件存在于 published/，未请求候选与 staging 均无残留。
    const onDisk = await readFile(join(volumeRoot, "published", "project", "specs", "auth-v1.md"), "utf8");
    assert.equal(onDisk, "auth-spec-v1-body\n");
    await assert.rejects(lstat(join(volumeRoot, "published", "project", "scripts", "check.sh")));
    assert.deepEqual(await readdir(join(volumeRoot, "staging")), []);

    // list_shared_assets 现在仅 asset1 为 delivered=true 且带 read_path。
    const listAfter = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/list_shared_assets`,
      headers: authHeaders(),
      payload: {},
    });
    assert.equal(listAfter.statusCode, 200, listAfter.payload);
    const afterJson = listAfter.json();
    assert.equal(afterJson.delivered_count, 1);
    const deliveredEntry = (afterJson.assets as Array<Record<string, unknown>>).find((a) => a.version_id === String(asset1.version_id))!;
    const pendingEntry = (afterJson.assets as Array<Record<string, unknown>>).find((a) => a.version_id === String(asset2.version_id))!;
    assert.equal(deliveredEntry.delivered, true);
    assert.equal(deliveredEntry.read_path, `${SHARED_ASSETS_READONLY_ROOT}/project/specs/auth-v1.md`);
    assert.equal(pendingEntry.delivered, false);
    assert.equal("read_path" in pendingEntry, false);
  });

  await t.test("反例 11：并发与重复请求同一 version_id 幂等去重、仅扣一次额度，同 key 改载荷返回 409", async () => {
    const k1 = randomUUID();
    const k2 = randomUUID();
    const payload = {
      version_id: String(asset1.version_id),
      content_sha256: String(asset1.content_sha256),
    };
    const [r1, r2] = await Promise.all([
      control.inject({
        method: "POST",
        url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
        headers: authHeaders(k1),
        payload,
      }),
      control.inject({
        method: "POST",
        url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
        headers: authHeaders(k2),
        payload,
      }),
    ]);
    assert.equal(r1.statusCode, 200, r1.payload);
    assert.equal(r2.statusCode, 200, r2.payload);
    assert.equal(r1.json().already_delivered, true);
    assert.equal(r1.json().counted_bytes, 0);
    assert.equal(r2.json().counted_bytes, 0);

    const rows = await sql`
      SELECT id, replay_policy, status
        FROM job_attempt_effects
       WHERE attempt_id = ${attemptId} AND effect_kind = 'shared_asset_deliver'`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.replay_policy, "never");
    assert.equal(rows[0]!.status, "settled");

    // 复用已绑定 asset1 的 Idempotency-Key 请求 asset2，必须返回 409 IDEMPOTENCY_KEY_CONFLICT。
    const conflict = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(k1),
      payload: {
        version_id: String(asset2.version_id),
        content_sha256: String(asset2.content_sha256),
      },
    });
    assert.equal(conflict.statusCode, 409, conflict.payload);
    assert.equal(conflict.json().error_code, "IDEMPOTENCY_KEY_CONFLICT");
  });

  await t.test("反例 12：RepairFeedback 同会话闭环（未知字段→非候选/跨项目→错摘要→超额度→修正成功，Job 保持 running）", async () => {
    // 1. 未知字段 -> 422 model_correctable
    const badField = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(),
      payload: { version_id: String(asset2.version_id), content_sha256: String(asset2.content_sha256), unexpected: true },
    });
    assert.equal(badField.statusCode, 422);
    assert.equal(badField.json().repair.category, "model_correctable");

    // 2. 跨项目资产 -> 422 不披露存在 + 引导刷新 list_shared_assets
    const crossProject = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(),
      payload: { version_id: String(foreignAsset.version_id), content_sha256: String(foreignAsset.content_sha256) },
    });
    assert.equal(crossProject.statusCode, 422, crossProject.payload);
    assert.equal(crossProject.json().repair.category, "model_correctable");
    assert.doesNotMatch(crossProject.payload, /项目乙|foreign|cross/i);
    assert.match(crossProject.json().repair.next_action, /list_shared_assets/);

    // 3. 摘要不匹配 -> 422 model_correctable
    const badSha = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(),
      payload: { version_id: String(asset2.version_id), content_sha256: "f".repeat(64) },
    });
    assert.equal(badSha.statusCode, 422, badSha.payload);
    assert.equal(badSha.json().error_code, "shared_asset_sha256_mismatch");
    assert.equal(badSha.json().repair.category, "model_correctable");

    // 4. 超字节额度 -> 422 model_correctable 且不落盘
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot,
          volumeGeneration: generation,
          runtime: sharedRuntime,
          materializeBlob: materializeSharedAssetBlob,
          quotas: { maxFileBytes: 1024, maxJobDeliveredFiles: 64, maxJobDeliveredBytes: 10, maxConcurrentDeliveriesPerJob: 2 },
        },
        {
          rawPayload: { version_id: String(asset2.version_id), content_sha256: String(asset2.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof ControlInputError
        && err.code === "shared_asset_delivery_quota_exceeded"
        && err.retryable === true,
    );

    // 5. 修正为正确 (version_id, content_sha256) -> 200 交付成功且 Job 仍 running
    const fixed = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(),
      payload: { version_id: String(asset2.version_id), content_sha256: String(asset2.content_sha256) },
    });
    assert.equal(fixed.statusCode, 200, fixed.payload);
    assert.equal(fixed.json().status, "delivered");
    const [jobRow] = await sql`SELECT status FROM jobs WHERE id = ${jobId}`;
    assert.equal(jobRow!.status, "running");
  });

  await t.test("反例 08 + 13：关闭 platform_enabled 或运行中隔离均阻断目录与发布，不披露隔离状态并释放额度", async () => {
    await sql`UPDATE shared_asset_project_policies SET platform_enabled = false WHERE project_id = ${projectA}`;
    const listHidden = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/list_shared_assets`,
      headers: authHeaders(),
      payload: {},
    });
    assert.equal(listHidden.statusCode, 200, listHidden.payload);
    assert.equal(
      (listHidden.json().assets as Array<{ version_id: string }>).some((a) => a.version_id === String(platformAsset.version_id)),
      false,
      "关闭 platform_enabled 后 list_shared_assets 不得暴露平台资产",
    );
    const reqDisabled = await control.inject({
      method: "POST",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset`,
      headers: authHeaders(),
      payload: { version_id: String(platformAsset.version_id), content_sha256: String(platformAsset.content_sha256) },
    });
    assert.equal(reqDisabled.statusCode, 409, reqDisabled.payload);
    assert.equal(reqDisabled.json().error_code, "shared_asset_unavailable");
    assert.doesNotMatch(reqDisabled.payload, /quarantined|platform_enabled/i);
    await assert.rejects(lstat(join(volumeRoot, "published", "platform", "rules", "platform-baseline.txt")));

    // 恢复 platform_enabled，但在短临界区发布前将平台资产设为 quarantined，验证拦截且结算 not_delivered。
    await sql`UPDATE shared_asset_project_policies SET platform_enabled = true WHERE project_id = ${projectA}`;
    const midFlightRuntime: SharedAssetDeliveryRuntime = {
      publish: async (input) => {
        await sql`UPDATE shared_assets SET status = 'quarantined' WHERE id = ${String(platformAsset.id)}`;
        return sharedRuntime.publish(input);
      },
      reconcile: sharedRuntime.reconcile,
    };
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot,
          volumeGeneration: generation,
          runtime: midFlightRuntime,
          materializeBlob: materializeSharedAssetBlob,
        },
        {
          rawPayload: { version_id: String(platformAsset.version_id), content_sha256: String(platformAsset.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof SharedAssetDeliveryRejectionError && err.rejection.errorCode === "shared_asset_unavailable",
    );
    await assert.rejects(lstat(join(volumeRoot, "published", "platform", "rules", "platform-baseline.txt")));
    const [eff] = await sql`
      SELECT status, settlement_json
        FROM job_attempt_effects
       WHERE attempt_id = ${attemptId} AND effect_id = ${`shared_asset_deliver:${String(platformAsset.version_id)}`}`;
    assert.equal(eff!.status, "settled");
    assert.equal((eff!.settlement_json as Record<string, unknown>).outcome, "not_delivered");
    assert.equal((eff!.settlement_json as Record<string, unknown>).external_effect, false);
  });

  await t.test("反例 14：存储故障 503 释放额度；effect_pending / unknown 仅走只读对账且严禁自动重放", async () => {
    const asset3 = await createSharedAsset({
      key: "docs/reconcile.txt",
      bytes: Buffer.from("reconcile-bytes-14\n"),
      scope: "project",
      projectId: projectA,
      origin: "human",
      actor: "测试者",
      contentType: "text/plain",
    });
    const asset4 = await createSharedAsset({
      key: "docs/unknown-absent.txt",
      bytes: Buffer.from("never-published-bytes\n"),
      scope: "project",
      projectId: projectA,
      origin: "human",
      actor: "测试者",
      contentType: "text/plain",
    });
    const snap2: AgentRuntimeSnapshot = {
      ...snapshot,
      shared_assets: [
        ...snapshot.shared_assets!,
        makeCandidate(asset3, "project"),
        makeCandidate(asset4, "project"),
      ],
    };

    // 1. BlobStore 临时故障 -> 503 transient_retryable，结算 not_delivered 释放额度。
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot: snap2,
          volumeGeneration: generation,
          runtime: sharedRuntime,
          materializeBlob: async () => { throw new Error("S3 temporary 503"); },
        },
        {
          rawPayload: { version_id: String(asset3.version_id), content_sha256: String(asset3.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
        && err.rejection.statusCode === 503
        && err.rejection.errorCode === "shared_asset_storage_unavailable"
        && err.rejection.category === "transient_retryable",
    );

    // 2. 模拟发布成功落盘但写回 DB 结算前进程中断（留下 effect_pending）-> GET ?receipt_key 只读对账收敛 delivered。
    const source3 = await materializeSharedAssetBlob(String((await sql`SELECT blob_uri FROM shared_asset_blobs WHERE content_sha256 = ${String(asset3.content_sha256)}`)[0]!.blob_uri));
    await sharedRuntime.publish({
      jobId,
      attemptId,
      generation,
      versionId: String(asset3.version_id),
      relativePath: "project/docs/reconcile.txt",
      expectedSha256: String(asset3.content_sha256),
      expectedByteLength: Number(asset3.bytes),
      sourcePath: source3,
      verifyBeforePublish: async () => ({ ok: true }),
    });
    const receiptKey3 = randomUUID();
    await sql`
      UPDATE job_attempt_effects
         SET status = 'effect_pending',
             intent_json = ${sql.json({ idempotency_key: receiptKey3, idempotency_keys: [receiptKey3], reserved_bytes: Number(asset3.bytes) })},
             settlement_json = '{}'::jsonb,
             settled_at = NULL
       WHERE attempt_id = ${attemptId} AND effect_id = ${`shared_asset_deliver:${String(asset3.version_id)}`}`;

    const receiptRes = await control.inject({
      method: "GET",
      url: `/control/v1/jobs/${jobId}/operations/request_shared_asset?receipt_key=${receiptKey3}`,
      headers: { authorization: `Bearer ${grant.token}` },
    });
    assert.equal(receiptRes.statusCode, 200, receiptRes.payload);
    assert.equal(receiptRes.json().status, "delivered");
    assert.equal(receiptRes.json().reconciled, true);
    assert.equal(receiptRes.json().auto_replay_allowed, false);

    // 3. 模拟 unknown 且磁盘未落盘 -> 仅只读对账、保持 unknown、绝不自动重放。
    const receiptKey4 = randomUUID();
    let publishCalled = 0;
    const spyRuntime: SharedAssetDeliveryRuntime = {
      publish: async (input) => { publishCalled += 1; return sharedRuntime.publish(input); },
      reconcile: sharedRuntime.reconcile,
    };
    await sql`
      INSERT INTO job_attempt_effects (
        attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
        resource_identity_json, intent_json, settlement_json
      ) VALUES (
        ${attemptId}, ${jobId}, ${`shared_asset_deliver:${String(asset4.version_id)}`},
        'shared_asset_deliver', 'never', 'unknown',
        ${sql.json({
          version_id: String(asset4.version_id),
          content_sha256: String(asset4.content_sha256),
          relative_path: "project/docs/unknown-absent.txt",
          mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/docs/unknown-absent.txt`,
          volume_generation: generation,
          bytes: Number(asset4.bytes),
        })},
        ${sql.json({ idempotency_key: receiptKey4, idempotency_keys: [receiptKey4], reserved_bytes: Number(asset4.bytes) })},
        ${sql.json({ outcome: "unknown", auto_replay_allowed: false })}
      )`;

    const lookup4 = await readSharedAssetDeliveryReceipt({
      db: sql,
      jobId,
      receiptKey: receiptKey4,
      runtime: spyRuntime,
    });
    assert.equal(lookup4.found, true);
    if (lookup4.found) {
      assert.equal(lookup4.body.status, "unknown");
      assert.equal(lookup4.body.auto_replay_allowed, false);
    }
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot: snap2,
          volumeGeneration: generation,
          runtime: spyRuntime,
          materializeBlob: materializeSharedAssetBlob,
        },
        {
          rawPayload: { version_id: String(asset4.version_id), content_sha256: String(asset4.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
        && err.rejection.errorCode === "shared_asset_delivery_unknown"
        && err.rejection.category === "unknown_external_effect",
    );
    assert.equal(publishCalled, 0, "unknown 效果严禁自动重放 publish");
  });

  await t.test("反例 16 + 17：隔离/只读角色禁止 request_shared_asset；report_citations 仅接纳本 Attempt 已确认交付", async () => {
    for (const [label, restrictedSnap, restrictedType] of [
      ["hub", { ...snapshot, name: "hub_reason", role_kind: "hub" as const }, "hub_reason"],
      ["knowledge_isolated", { ...snapshot, knowledge_assignment: { source_mode: "project_collection" } as never }, "audit"],
      ["trial_arm", { ...snapshot, knowledge_assignment: { stage: "trial" } as never }, "audit"],
      ["verify", { ...snapshot, name: "verify", role_kind: "system" as const }, "verify_finding"],
      ["report", { ...snapshot, name: "report", role_kind: "system" as const }, "report"],
    ] as const) {
      await assert.rejects(
        executeRequestSharedAsset(
          {
            db: sql,
            jobId,
            jobType: restrictedType,
            attemptId,
            projectId: projectA,
            snapshot: restrictedSnap as AgentRuntimeSnapshot,
            volumeGeneration: generation,
            runtime: sharedRuntime,
            materializeBlob: materializeSharedAssetBlob,
          },
          {
            rawPayload: { version_id: String(asset1.version_id), content_sha256: String(asset1.content_sha256) },
            idempotencyKey: randomUUID(),
          },
        ),
        (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
          && err.rejection.errorCode === "shared_asset_request_forbidden",
        `${label} must be denied request_shared_asset`,
      );
    }

    // 反例 17：通过真实 maybeDispatchReport 生成报告作业（使用独立已收敛画布避免受 canvasA 运行中 jobId 阻塞），
    // 冻结多条来源，仅 1 条在 job_attempt_effects 结算 delivered。
    const reportCanvas = randomUUID();
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES (${reportCanvas}, ${projectA}, '按需交付报告引用验证', ${sql.json({
        network_policy: { allow_egress: false },
        shared_asset_inputs: [
          { version_id: String(asset1.version_id), content_sha256: String(asset1.content_sha256) },
          { version_id: String(asset2.version_id), content_sha256: String(asset2.content_sha256) },
        ],
      })})`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${randomUUID()}, ${projectA}, ${reportCanvas}, 'audit', 'succeeded', '{}')`;
    await sql`INSERT INTO canvas_nodes(canvas_id, node_type, title, status) VALUES (${reportCanvas}, 'root', '按需交付报告引用验证', 'analysis_complete')`;
    const dispatched = await sql.begin((tx) => maybeDispatchReport(tx as unknown as typeof sql, reportCanvas));
    assert.equal(dispatched.dispatched, true, JSON.stringify(dispatched));
    const [reportRow] = await sql`SELECT id, report_job_id, version FROM task_reports WHERE canvas_id = ${reportCanvas} ORDER BY version DESC LIMIT 1`;
    const reportJobId = String(reportRow!.report_job_id);
    const [reportJob] = await sql`SELECT payload_json FROM jobs WHERE id = ${reportJobId}`;
    const reportInput = JSON.parse(String((reportJob!.payload_json as Record<string, unknown>).report_input_json)) as {
      shared_asset_sources: Array<{ version_id: string; content_sha256: string; mount_path: string }>;
    };
    assert.ok(reportInput.shared_asset_sources.length >= 2);
    const deliveredSource = reportInput.shared_asset_sources[0]!;
    const pendingSource = reportInput.shared_asset_sources[1]!;
    const reportAttempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, reportJobId));
    const reportAttemptId = String(reportAttempt.id);
    await sql`
      INSERT INTO job_attempt_effects (
        attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
        resource_identity_json, intent_json, settlement_json, settled_at
      ) VALUES (
        ${reportAttemptId}, ${reportJobId}, ${`shared_asset_deliver:${deliveredSource.version_id}`},
        'shared_asset_deliver', 'never', 'settled',
        ${sql.json({ version_id: deliveredSource.version_id, content_sha256: deliveredSource.content_sha256, mount_path: deliveredSource.mount_path, bytes: 0 })},
        ${sql.json({ mode: "initial" })},
        ${sql.json({ outcome: "delivered", external_effect: true, read_path: deliveredSource.mount_path, delivered_bytes: 0 })},
        now()
      ), (
        ${reportAttemptId}, ${reportJobId}, ${`shared_asset_deliver:${pendingSource.version_id}`},
        'shared_asset_deliver', 'never', 'effect_pending',
        ${sql.json({ version_id: pendingSource.version_id, content_sha256: pendingSource.content_sha256, mount_path: pendingSource.mount_path, bytes: 0 })},
        ${sql.json({ mode: "initial" })},
        '{}'::jsonb,
        NULL
      )`;

    await assert.rejects(
      () => resolveReportCitations(sql, reportJobId, {
        report_version: Number(reportRow!.version),
        assets: [{ section: "technical_context", version_id: pendingSource.version_id, content_sha256: pendingSource.content_sha256 }],
      }, reportAttemptId),
      (err: unknown) => err instanceof ControlInputError && /确认交付/.test(err.message),
    );

    const acceptedDelivered = await resolveReportCitations(sql, reportJobId, {
      report_version: Number(reportRow!.version),
      assets: [{ section: "technical_context", version_id: deliveredSource.version_id, content_sha256: deliveredSource.content_sha256 }],
    }, reportAttemptId);
    assert.equal(acceptedDelivered.length, 1);
    assert.equal(acceptedDelivered[0]!.version_id, deliveredSource.version_id);

    // P0-2 回归：task_report（job.finding_id = null）可引用同项目同画布 finding 资产，
    // 跨画布 finding 资产必须 fail closed；finding_report 仅允许引用自身 finding_id 的资产。
    const findingCanvas = randomUUID();
    const otherCanvas = randomUUID();
    const findingJobId = randomUUID();
    const otherFindingJobId = randomUUID();
    const sameFindingId = randomUUID();
    const siblingFindingId = randomUUID();
    const otherFindingId = randomUUID();
    await sql`INSERT INTO canvases(id, project_id, title, target_json)
      VALUES
        (${findingCanvas}, ${projectA}, '同画布 finding 资产报告引用', ${sql.json({ network_policy: { allow_egress: false } })}),
        (${otherCanvas}, ${projectA}, '跨画布 finding 资产隔离', ${sql.json({ network_policy: { allow_egress: false } })})`;
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES
        (${findingJobId}, ${projectA}, ${findingCanvas}, 'audit', 'succeeded', '{}'),
        (${otherFindingJobId}, ${projectA}, ${otherCanvas}, 'audit', 'succeeded', '{}')`;
    await sql`INSERT INTO findings(id, project_id, job_id, fingerprint, title, severity, verify_status, disposition)
      VALUES
        (${sameFindingId}, ${projectA}, ${findingJobId}, 'fp-same-finding', '同画布漏洞甲', 'high', 'confirmed', 'open'),
        (${siblingFindingId}, ${projectA}, ${findingJobId}, 'fp-sibling-finding', '同画布漏洞乙', 'medium', 'confirmed', 'open'),
        (${otherFindingId}, ${projectA}, ${otherFindingJobId}, 'fp-other-finding', '跨画布漏洞丙', 'high', 'confirmed', 'open')`;
    await sql`INSERT INTO finding_verification_rounds(finding_id, attempt, status, proposed_verdict, final_outcome, finished_at)
      VALUES
        (${sameFindingId}, 1, 'confirmed', 'confirmed', 'confirmed', now()),
        (${siblingFindingId}, 1, 'confirmed', 'confirmed', 'confirmed', now()),
        (${otherFindingId}, 1, 'confirmed', 'confirmed', 'confirmed', now())`;
    const sameFindingAsset = await createSharedAsset({
      key: "proof/same-canvas.json",
      bytes: Buffer.from("{\"same\":true}\n"),
      scope: "finding",
      projectId: projectA,
      findingId: sameFindingId,
      origin: "human",
      actor: "测试者",
      contentType: "application/json",
    });
    const otherFindingAsset = await createSharedAsset({
      key: "proof/other-canvas.json",
      bytes: Buffer.from("{\"other\":true}\n"),
      scope: "finding",
      projectId: projectA,
      findingId: otherFindingId,
      origin: "human",
      actor: "测试者",
      contentType: "application/json",
    });
    await sql`INSERT INTO canvas_nodes(canvas_id, node_type, title, status) VALUES (${findingCanvas}, 'root', '同画布 finding 资产报告引用', 'analysis_complete')`;
    const dispatchedFindingCanvas = await sql.begin((tx) => maybeDispatchReport(tx as unknown as typeof sql, findingCanvas));
    assert.equal(dispatchedFindingCanvas.dispatched, true, JSON.stringify(dispatchedFindingCanvas));
    const [taskReportRow] = await sql`SELECT id, report_job_id, version FROM task_reports WHERE canvas_id = ${findingCanvas} ORDER BY version DESC LIMIT 1`;
    const taskReportJobId = String(taskReportRow!.report_job_id);
    const [taskReportJob] = await sql`SELECT payload_json, agent_snapshot_json FROM jobs WHERE id = ${taskReportJobId}`;
    const taskReportInput = JSON.parse(String((taskReportJob!.payload_json as Record<string, unknown>).report_input_json)) as {
      shared_asset_sources: Array<{ version_id: string; content_sha256: string; mount_path: string }>;
    };
    const sameFindingSource = taskReportInput.shared_asset_sources.find((s) => s.version_id === String(sameFindingAsset.version_id));
    assert.ok(sameFindingSource, "task_report 冻结来源应包含同画布 finding 资产");
    const taskReportAttempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, taskReportJobId));
    const taskReportAttemptId = String(taskReportAttempt.id);
    await sql`
      INSERT INTO job_attempt_effects (
        attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
        resource_identity_json, intent_json, settlement_json, settled_at
      ) VALUES (
        ${taskReportAttemptId}, ${taskReportJobId}, ${`shared_asset_deliver:${sameFindingSource.version_id}`},
        'shared_asset_deliver', 'never', 'settled',
        ${sql.json({ version_id: sameFindingSource.version_id, content_sha256: sameFindingSource.content_sha256, mount_path: sameFindingSource.mount_path, bytes: 0 })},
        ${sql.json({ mode: "initial" })},
        ${sql.json({ outcome: "delivered", external_effect: true, read_path: sameFindingSource.mount_path, delivered_bytes: 0 })},
        now()
      )`;
    const acceptedTaskFinding = await resolveReportCitations(sql, taskReportJobId, {
      report_version: Number(taskReportRow!.version),
      assets: [{ section: "technical_context", version_id: sameFindingSource.version_id, content_sha256: sameFindingSource.content_sha256 }],
    }, taskReportAttemptId);
    assert.equal(acceptedTaskFinding.length, 1);
    assert.equal(acceptedTaskFinding[0]!.scope_type, "finding");
    assert.equal(acceptedTaskFinding[0]!.version_id, String(sameFindingAsset.version_id));

    // 跨画布 finding 资产即使强行注入冻结输入/快照/绑定/交付，仍必须 fail closed 拒绝
    const { createHash: createSha256 } = await import("node:crypto");
    const otherMountPath = `${SHARED_ASSETS_READONLY_ROOT}/finding/${otherFindingId}/proof/other-canvas.json`;
    const tamperedTaskInputJson = JSON.stringify({
      ...taskReportInput,
      shared_asset_sources: [
        ...taskReportInput.shared_asset_sources,
        { version_id: String(otherFindingAsset.version_id), content_sha256: String(otherFindingAsset.content_sha256), mount_path: otherMountPath },
      ],
    });
    const tamperedTaskInputSha = createSha256("sha256").update(tamperedTaskInputJson).digest("hex");
    const tamperedTaskPayload = {
      ...(taskReportJob!.payload_json as Record<string, unknown>),
      report_input_json: tamperedTaskInputJson,
      report_input_sha256: tamperedTaskInputSha,
    };
    const tamperedTaskSnapshot = {
      ...(taskReportJob!.agent_snapshot_json as Record<string, unknown>),
      shared_assets: [
        ...((taskReportJob!.agent_snapshot_json as { shared_assets?: unknown[] }).shared_assets ?? []),
        makeCandidate(otherFindingAsset, "finding", otherFindingId),
      ],
    };
    await sql`UPDATE task_reports SET input_sha256 = ${tamperedTaskInputSha} WHERE id = ${taskReportRow!.id}`;
    await sql`UPDATE jobs SET payload_json = ${sql.json(tamperedTaskPayload as never)}, agent_snapshot_json = ${sql.json(tamperedTaskSnapshot as never)} WHERE id = ${taskReportJobId}`;
    await sql`INSERT INTO job_shared_asset_versions(job_id, version_id, mount_path, content_sha256)
      VALUES (${taskReportJobId}, ${String(otherFindingAsset.version_id)}, ${otherMountPath}, ${String(otherFindingAsset.content_sha256)})
      ON CONFLICT DO NOTHING`;
    await sql`
      INSERT INTO job_attempt_effects (
        attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
        resource_identity_json, intent_json, settlement_json, settled_at
      ) VALUES (
        ${taskReportAttemptId}, ${taskReportJobId}, ${`shared_asset_deliver:${String(otherFindingAsset.version_id)}`},
        'shared_asset_deliver', 'never', 'settled',
        ${sql.json({ version_id: String(otherFindingAsset.version_id), content_sha256: String(otherFindingAsset.content_sha256), mount_path: otherMountPath, bytes: 0 })},
        ${sql.json({ mode: "initial" })},
        ${sql.json({ outcome: "delivered", external_effect: true, read_path: otherMountPath, delivered_bytes: 0 })},
        now()
      )`;
    await assert.rejects(
      () => resolveReportCitations(sql, taskReportJobId, {
        report_version: Number(taskReportRow!.version),
        assets: [{ section: "technical_context", version_id: String(otherFindingAsset.version_id), content_sha256: String(otherFindingAsset.content_sha256) }],
      }, taskReportAttemptId),
      /报告冻结来源与作业清单不一致/,
    );

    // finding_report 仅允许自身 finding_id，即使强行注入同画布其他 finding 资产也必须 fail closed 拒绝
    const frJobId = randomUUID();
    const frId = randomUUID();
    const frInputUri = `finding-reports/${siblingFindingId}/v1/report-input.json`;
    const frInputJson = JSON.stringify({
      scope: "finding",
      report_version: 1,
      project: { id: projectA },
      task: { canvas_id: findingCanvas },
      finding: { id: siblingFindingId },
      shared_asset_sources: [{ version_id: String(sameFindingAsset.version_id), content_sha256: String(sameFindingAsset.content_sha256), mount_path: sameFindingSource.mount_path }],
    });
    const frInputSha = createSha256("sha256").update(frInputJson).digest("hex");
    await sql`INSERT INTO jobs(id, project_id, canvas_id, finding_id, type, status, payload_json, agent_snapshot_json)
      VALUES (${frJobId}, ${projectA}, ${findingCanvas}, ${siblingFindingId}, 'report', 'running',
        ${sql.json({
          kind: "finding_report",
          finding_report_id: frId,
          finding_id: siblingFindingId,
          report_version: 1,
          report_input_uri: frInputUri,
          report_input_json: frInputJson,
          report_input_sha256: frInputSha,
        })},
        ${sql.json({ shared_assets: [makeCandidate(sameFindingAsset, "finding", sameFindingId)] })})`;
    await sql`INSERT INTO finding_reports(id, finding_id, project_id, canvas_id, version, report_job_id, status, input_uri, input_sha256)
      VALUES (${frId}, ${siblingFindingId}, ${projectA}, ${findingCanvas}, 1, ${frJobId}, 'generating', ${frInputUri}, ${frInputSha})`;
    await sql`INSERT INTO job_shared_asset_versions(job_id, version_id, mount_path, content_sha256)
      VALUES (${frJobId}, ${String(sameFindingAsset.version_id)}, ${sameFindingSource.mount_path}, ${String(sameFindingAsset.content_sha256)})`;
    const frAttempt = await sql.begin((tx) => createAttempt(tx as unknown as typeof sql, frJobId));
    await sql`
      INSERT INTO job_attempt_effects (
        attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
        resource_identity_json, intent_json, settlement_json, settled_at
      ) VALUES (
        ${String(frAttempt.id)}, ${frJobId}, ${`shared_asset_deliver:${sameFindingSource.version_id}`},
        'shared_asset_deliver', 'never', 'settled',
        ${sql.json({ version_id: sameFindingSource.version_id, content_sha256: sameFindingSource.content_sha256, mount_path: sameFindingSource.mount_path, bytes: 0 })},
        ${sql.json({ mode: "initial" })},
        ${sql.json({ outcome: "delivered", external_effect: true, read_path: sameFindingSource.mount_path, delivered_bytes: 0 })},
        now()
      )`;
    await assert.rejects(
      () => resolveReportCitations(sql, frJobId, {
        report_version: 1,
        assets: [{ section: "technical_context", version_id: sameFindingSource.version_id, content_sha256: sameFindingSource.content_sha256 }],
      }, String(frAttempt.id)),
      /报告冻结来源与作业清单不一致/,
    );
  });

  await t.test("#34 回归：link() 后抛 VOLUME_LAYOUT_INVALID 必须落 unknown 保留额度；running 缺 provision generation 必须阻断", async () => {
    const asset5 = await createSharedAsset({
      key: "docs/post-link-corrupt.txt",
      bytes: Buffer.from("post-link-visible-bytes\n"),
      scope: "project",
      projectId: projectA,
      origin: "human",
      actor: "测试者",
      contentType: "text/plain",
    });
    const asset6 = await createSharedAsset({
      key: "docs/quota-probe.txt",
      bytes: Buffer.from("quota-probe-bytes\n"),
      scope: "project",
      projectId: projectA,
      origin: "human",
      actor: "测试者",
      contentType: "text/plain",
    });
    const snap3: AgentRuntimeSnapshot = {
      ...snapshot,
      shared_assets: [
        ...snapshot.shared_assets!,
        makeCandidate(asset5, "project"),
        makeCandidate(asset6, "project"),
      ],
    };

    // 1) P1-1：模拟文件已硬链接进 published/ 后在落盘记录阶段抛出 VOLUME_LAYOUT_INVALID -> 必须置 unknown 且保留额度。
    const postLinkCorruptRuntime: SharedAssetDeliveryRuntime = {
      publish: async (input) => {
        await sharedRuntime.publish(input);
        throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
      },
      reconcile: sharedRuntime.reconcile,
    };
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot: snap3,
          volumeGeneration: generation,
          runtime: postLinkCorruptRuntime,
          materializeBlob: materializeSharedAssetBlob,
        },
        {
          rawPayload: { version_id: String(asset5.version_id), content_sha256: String(asset5.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
        && err.rejection.errorCode === "shared_asset_delivery_unknown"
        && err.rejection.category === "unknown_external_effect"
        && err.rejection.details?.auto_replay_allowed === false,
    );
    const [eff5] = await sql`
      SELECT status, settlement_json
        FROM job_attempt_effects
       WHERE attempt_id = ${attemptId} AND effect_id = ${`shared_asset_deliver:${String(asset5.version_id)}`}`;
    assert.equal(eff5!.status, "unknown");
    assert.equal((eff5!.settlement_json as Record<string, unknown>).auto_replay_allowed, false);

    // 验证该 unknown 记录仍占用文件数额度（若把上限设成当前已占数，再请求 asset6 必须因超额度被拒）。
    const [{ occupied }] = await sql`
      SELECT count(*)::int AS occupied
        FROM job_attempt_effects
       WHERE attempt_id = ${attemptId}
         AND effect_kind = 'shared_asset_deliver'
         AND (status IN ('effect_pending', 'unknown') OR settlement_json->>'outcome' = 'delivered')`;
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot: snap3,
          volumeGeneration: generation,
          runtime: sharedRuntime,
          materializeBlob: materializeSharedAssetBlob,
          quotas: {
            maxFileBytes: 1024 * 1024,
            maxJobDeliveredFiles: Number(occupied),
            maxJobDeliveredBytes: 256 * 1024 * 1024,
            maxConcurrentDeliveriesPerJob: 4,
          },
        },
        {
          rawPayload: { version_id: String(asset6.version_id), content_sha256: String(asset6.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof ControlInputError
        && err.code === "shared_asset_delivery_quota_exceeded"
        && err.retryable === true,
    );

    // 验证对已落 unknown 的 asset5 再次请求时绝不自动重放 publish，只通过只读对账收敛结果。
    let replayPublishCalls = 0;
    const noReplayRuntime: SharedAssetDeliveryRuntime = {
      publish: async (input) => {
        replayPublishCalls += 1;
        return sharedRuntime.publish(input);
      },
      reconcile: sharedRuntime.reconcile,
    };
    const reconciled5 = await executeRequestSharedAsset(
      {
        db: sql,
        jobId,
        jobType: "audit",
        attemptId,
        projectId: projectA,
        snapshot: snap3,
        volumeGeneration: generation,
        runtime: noReplayRuntime,
        materializeBlob: materializeSharedAssetBlob,
      },
      {
        rawPayload: { version_id: String(asset5.version_id), content_sha256: String(asset5.content_sha256) },
        idempotencyKey: randomUUID(),
      },
    );
    assert.equal(replayPublishCalls, 0, "对 unknown 交付再次请求严禁自动重放 publish");
    assert.equal(reconciled5.status, "delivered");
    assert.equal(reconciled5.reconciled, true);

    // 2) P1-2：抹除 provision effect 中的 shared_assets_generation -> running 阶段请求必须以 job_not_running 拒绝且不写盘。
    await sql`
      UPDATE job_attempt_effects
         SET resource_identity_json = resource_identity_json - 'shared_assets_generation'
       WHERE attempt_id = ${attemptId} AND effect_kind = 'provision'`;
    await assert.rejects(
      executeRequestSharedAsset(
        {
          db: sql,
          jobId,
          jobType: "audit",
          attemptId,
          projectId: projectA,
          snapshot: snap3,
          volumeGeneration: generation,
          runtime: sharedRuntime,
          materializeBlob: materializeSharedAssetBlob,
        },
        {
          rawPayload: { version_id: String(asset6.version_id), content_sha256: String(asset6.content_sha256) },
          idempotencyKey: randomUUID(),
        },
      ),
      (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
        && err.rejection.errorCode === "job_not_running",
    );
    await assert.rejects(lstat(join(volumeRoot, "published", "project", "docs", "quota-probe.txt")));
  });
});
