import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { OnDemandPublishError, type OnDemandPublishErrorCode } from "@deepsonar/runtime-sandbox";
import {
  REQUEST_SHARED_ASSET_OPERATION,
  RequestSharedAssetPayload,
  allowedPlatformTools,
  resolvePlatformTools,
} from "@deepsonar/shared-types";
import { EFFECT_KINDS, SAFE_REPLAY_EFFECT_KINDS } from "../job-attempt/model.js";
import { classifyEffect } from "../job-attempt/reconcile-effects.js";
import { buildPlatformOpenApiDocument } from "../platform-api/operations.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import { controlRuntimeRejection, withScopedReferenceRefresh } from "../platform-api/repair.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import { buildSharedAssetsRuntimeArtifacts } from "./index.js";
import {
  createSharedAssetRequester,
  planAttemptSharedAssetsPreparation,
  resolveInitialPrepareFailureOutcome,
  settleFailedInitialSharedAssetsPreparation,
} from "../../shared-asset-request-control.js";
import {
  PROVEN_PRE_PUBLISH_ERROR_CODES,
  SHARED_ASSET_DELIVER_EFFECT_KIND,
  SharedAssetDeliveryRejectionError,
  applyIndependentVerifySharedAssetPolicy,
  canSnapshotListSharedAssets,
  canSnapshotRequestSharedAssets,
  executeRequestSharedAsset,
  extractVerifyEvidenceAssetApprovals,
  freezeVerifySharedAssetSnapshot,
  reserveInitialSharedAssetDeliveries,
  resolveSnapshotSharedAssetIsolationMode,
  selectInitialDeliveredSharedAssets,
  verifyLiveSharedAssetDeliveryAccess,
  type SharedAssetDeliveryRuntime,
} from "./on-demand-delivery.js";
import { alignReportSnapshotInitialDelivery, freezeReportSources, resolveReportCitations } from "../../report-citations.js";
import type { SharedAssetSelection } from "./application.js";
import { SHARED_ASSETS_READONLY_ROOT } from "./catalog.js";

function sampleCandidate(overrides: Partial<SharedAssetSelection> = {}): SharedAssetSelection {
  return {
    asset_id: "11111111-1111-4111-8111-111111111111",
    version_id: "22222222-2222-4222-8222-222222222222",
    scope: "project",
    project_id: "00000000-0000-4000-8000-000000000001",
    key: "specs/auth.md",
    version: 1,
    sha256: "a".repeat(64),
    bytes: 4096,
    content_type: "text/markdown",
    labels: { summary: "认证规格" },
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/specs/auth.md`,
    finding_id: null,
    origin: "human",
    classification: {
      kinds: [],
      platforms: [],
      source: "auto",
      revision: 0,
    },
    classification_revision: 0,
    initial_delivery: false,
    delivery_mode: "candidate",
    selection_reason: "scope_candidate",
    selection_basis: ["scope_candidate"],
    ...overrides,
  };
}

function baseSnapshot(overrides: Partial<AgentRuntimeSnapshot> = {}): AgentRuntimeSnapshot {
  return {
    name: "audit",
    role_kind: "role",
    platform_tools: ["list_shared_assets", "request_shared_asset", "emit_fact", "mark_job_done"],
    shared_assets_revision: "rev-001",
    shared_assets: [
      sampleCandidate(),
      sampleCandidate({
        asset_id: "11111111-1111-4111-8111-111111111112",
        version_id: "22222222-2222-4222-8222-222222222223",
        key: "scripts/repro.sh",
        sha256: "b".repeat(64),
        bytes: 8192,
        mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/scripts/repro.sh`,
      }),
    ],
    ...overrides,
  } as AgentRuntimeSnapshot;
}

test("RequestSharedAssetPayload schema is strict on version_id, lowercase sha256, reason, and unknown fields", () => {
  const valid = RequestSharedAssetPayload.safeParse({
    version_id: "22222222-2222-4222-8222-222222222222",
    content_sha256: "a".repeat(64),
    reason: "核对认证规则",
  });
  assert.equal(valid.success, true);

  for (const invalid of [
    { version_id: "not-a-uuid", content_sha256: "a".repeat(64) },
    { version_id: "22222222-2222-4222-8222-222222222222", content_sha256: "A".repeat(64) },
    { version_id: "22222222-2222-4222-8222-222222222222", content_sha256: "a".repeat(63) },
    { version_id: "22222222-2222-4222-8222-222222222222", content_sha256: "a".repeat(64), extra: 1 },
    { version_id: "22222222-2222-4222-8222-222222222222", content_sha256: "a".repeat(64), reason: "x".repeat(201) },
  ]) {
    assert.equal(RequestSharedAssetPayload.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("minimum-privilege allowlist grants request_shared_asset ONLY to worker roleKind=role", () => {
  assert.equal(allowedPlatformTools("audit", "role").includes(REQUEST_SHARED_ASSET_OPERATION), true);
  assert.equal(resolvePlatformTools("audit", "role", {}).includes(REQUEST_SHARED_ASSET_OPERATION), true);
  assert.equal(resolvePlatformTools("audit", "role", { request_shared_asset: false }).includes(REQUEST_SHARED_ASSET_OPERATION), false);

  for (const [role, kind] of [
    ["hub_reason", "hub"],
    ["verify", "system"],
    ["report", "system"],
    ["custom_sys", "system"],
  ] as const) {
    assert.equal(
      allowedPlatformTools(role, kind).includes(REQUEST_SHARED_ASSET_OPERATION),
      false,
      `${role}/${kind} must never allow request_shared_asset`,
    );
    assert.equal(
      resolvePlatformTools(role, kind, { request_shared_asset: true }).includes(REQUEST_SHARED_ASSET_OPERATION),
      false,
      `${role}/${kind} must ignore explicit request_shared_asset:true`,
    );
  }
});

test("isolation modes and initial delivery selection enforce zero initial bytes for ordinary candidates and block isolated jobs", () => {
  // 1. 普通 Worker：2 个候选默认 0 初始交付，但建按需卷供运行中补取。
  const worker = baseSnapshot();
  assert.equal(resolveSnapshotSharedAssetIsolationMode(worker, "audit"), "standard");
  assert.equal(canSnapshotListSharedAssets(worker, "audit"), true);
  assert.equal(canSnapshotRequestSharedAssets(worker, "audit"), true);
  assert.deepEqual(selectInitialDeliveredSharedAssets(worker, { type: "audit" }), []);
  const workerPlan = planAttemptSharedAssetsPreparation(worker, { type: "audit" });
  assert.equal(workerPlan.createVolume, true);
  assert.equal(workerPlan.candidateCount, 2);
  assert.equal(workerPlan.initialAssets.length, 0);
  assert.equal(workerPlan.onDemandEnabled, true);

  // 2. 无候选 Worker：不建空卷。
  const emptyWorker = baseSnapshot({ shared_assets: [] });
  assert.equal(planAttemptSharedAssetsPreparation(emptyWorker, { type: "audit" }).createVolume, false);

  // 3. 显式 initial_delivery=true 的候选会进入初始必需交付。
  const requiredAsset = sampleCandidate({ initial_delivery: true });
  const withRequired = baseSnapshot({ shared_assets: [requiredAsset, sampleCandidate({ version_id: "33333333-3333-4333-8333-333333333333" })] });
  assert.deepEqual(
    selectInitialDeliveredSharedAssets(withRequired, { type: "audit" }).map((item) => item.version_id),
    [requiredAsset.version_id],
  );

  // 4. Hub：阶段 C 最终口径严格 catalog_readonly（仅查目录元数据、禁止 request_shared_asset、零卷；
  // 即使快照携带显式 initial_delivery / initial_delivery_version_ids 亦不向 hub 沙箱挂载原件）。
  const hubRequired = sampleCandidate({ initial_delivery: true });
  const hub = baseSnapshot({
    name: "hub_reason",
    role_kind: "hub",
    platform_tools: ["list_shared_assets", "request_shared_asset"],
    shared_assets: [hubRequired],
    shared_assets_policy: {
      policy_version: "phase-b.selection-policy/v1",
      isolation_mode: "standard",
      can_list_catalog: true,
      can_request_assets: true,
      allow_initial_delivery: true,
      expose_prompt_hint: true,
      initial_delivery_version_ids: [hubRequired.version_id],
      explicitly_associated_version_ids: [],
    },
  });
  assert.equal(resolveSnapshotSharedAssetIsolationMode(hub, "hub_reason"), "catalog_readonly");
  assert.equal(canSnapshotListSharedAssets(hub, "hub_reason"), true);
  assert.equal(canSnapshotRequestSharedAssets(hub, "hub_reason"), false);
  assert.deepEqual(selectInitialDeliveredSharedAssets(hub, { type: "hub_reason" }), []);
  const hubPlan = planAttemptSharedAssetsPreparation(hub, { type: "hub_reason" });
  assert.equal(hubPlan.createVolume, false);
  assert.equal(hubPlan.onDemandEnabled, false);
  assert.deepEqual(hubPlan.initialAssets, []);

  // 5. knowledge_isolated 与 trial_arm_asset_free：目录与按需请求全部禁用，且不暴露提示词与目录。
  for (const isolated of [
    baseSnapshot({ knowledge_assignment: { source_mode: "project_collection" } as never }),
    baseSnapshot({ knowledge_assignment: { stage: "trial" } as never }),
  ]) {
    assert.equal(canSnapshotListSharedAssets(isolated, "audit"), false);
    assert.equal(canSnapshotRequestSharedAssets(isolated, "audit"), false);
    const runtime = buildSharedAssetsRuntimeArtifacts(isolated, isolated.platform_tools ?? [], { type: "audit" });
    assert.equal(runtime.promptSuffix, null);
    assert.equal(runtime.workspaceCatalog, null);
    assert.equal(runtime.candidateCount, 0);
    assert.equal(runtime.initialDeliveredCount, 0);
  }

  // 6. Report 作业只初始交付显式绑定的 shared_asset_sources，且禁止 request_shared_asset。
  const reportAsset = sampleCandidate();
  const reportSnapshot = baseSnapshot({
    name: "report",
    role_kind: "system",
    platform_tools: ["list_shared_assets", "mark_job_done"],
    shared_assets: [
      reportAsset,
      sampleCandidate({ version_id: "44444444-4444-4444-8444-444444444444", key: "unbound.txt" }),
    ],
  });
  const reportJob = {
    type: "report",
    payload_json: {
      report_input_json: JSON.stringify({
        shared_asset_sources: [{ version_id: reportAsset.version_id, content_sha256: reportAsset.sha256 }],
      }),
    },
  };
  assert.equal(canSnapshotRequestSharedAssets(reportSnapshot, "report"), false);
  assert.deepEqual(
    selectInitialDeliveredSharedAssets(reportSnapshot, reportJob).map((item) => item.version_id),
    [reportAsset.version_id],
  );
  const reportWithSourcePlan = planAttemptSharedAssetsPreparation(reportSnapshot, reportJob);
  assert.equal(reportWithSourcePlan.createVolume, true);
  assert.equal(reportWithSourcePlan.isolationMode, "report");
  assert.equal(reportWithSourcePlan.skipReason, "none");
  assert.equal(reportWithSourcePlan.onDemandEnabled, false);
});

test("Target B: hub_reason、system_asset_free 与未显式声明输入资产的 report 严格跳过建卷（零冗余挂载）", () => {
  const candidate = sampleCandidate({ initial_delivery: true });

  // 1. hub_reason 即使快照缺失 role_kind=hub 且携带 request_shared_asset / initial_delivery，仍 fail-closed 为 catalog_readonly 零建卷。
  const degradedHubSnapshot = baseSnapshot({
    name: "hub_reason",
    role_kind: "role",
    platform_tools: ["list_shared_assets", "request_shared_asset"],
    shared_assets: [candidate],
    shared_assets_isolation_mode: "standard",
  });
  assert.equal(resolveSnapshotSharedAssetIsolationMode(degradedHubSnapshot, "hub_reason"), "catalog_readonly");
  assert.equal(resolveSnapshotSharedAssetIsolationMode({ ...degradedHubSnapshot, name: "custom" }, "hub_reason"), "catalog_readonly");
  const hubPlan = planAttemptSharedAssetsPreparation(degradedHubSnapshot, { type: "hub_reason" });
  assert.equal(hubPlan.createVolume, false);
  assert.equal(hubPlan.isolationMode, "catalog_readonly");
  assert.equal(hubPlan.skipReason, "catalog_readonly_no_mount");
  assert.equal(hubPlan.onDemandEnabled, false);
  assert.deepEqual(hubPlan.initialAssets, []);

  // 2. goal_dispatcher / platform_status_summary / native_platform_status_summary 即使缺失 role_kind=system 也强制 system_asset_free 零建卷。
  for (const sysType of ["goal_dispatcher", "platform_status_summary", "native_platform_status_summary"] as const) {
    const sysSnap = baseSnapshot({
      name: sysType,
      role_kind: "role",
      shared_assets: [candidate],
      platform_tools: ["list_shared_assets", "request_shared_asset"],
    });
    const sysPlan = planAttemptSharedAssetsPreparation(sysSnap, { type: sysType });
    assert.equal(sysPlan.createVolume, false, `${sysType} must never create a shared-assets volume`);
    assert.equal(sysPlan.isolationMode, "system_asset_free");
    assert.equal(sysPlan.skipReason, "asset_free_isolation");
    assert.equal(sysPlan.candidateCount, 0);
    assert.equal(sysPlan.onDemandEnabled, false);
    assert.deepEqual(sysPlan.initialAssets, []);
  }

  // 3. report 未显式声明 shared_asset_sources（缺失、空数组、摘要非法或不匹配）时跳过建卷与 busybox 拷贝。
  const reportSnap = baseSnapshot({
    name: "report",
    role_kind: "system",
    platform_tools: ["list_shared_assets", "request_shared_asset", "mark_job_done"],
    shared_assets: [candidate],
  });
  for (const jobPayload of [
    undefined,
    {},
    { report_input_json: JSON.stringify({ summary_only: true }) },
    { report_input_json: JSON.stringify({ shared_asset_sources: [] }) },
    { report_input_json: JSON.stringify({ shared_asset_sources: [{ version_id: candidate.version_id, content_sha256: "not-a-sha" }] }) },
    { report_input_json: JSON.stringify({ shared_asset_sources: [{ version_id: candidate.version_id, content_sha256: "f".repeat(64) }] }) },
  ]) {
    const plan = planAttemptSharedAssetsPreparation(reportSnap, { type: "report", payload_json: jobPayload });
    assert.equal(plan.createVolume, false, `report without matching explicit sources must skip volume: ${JSON.stringify(jobPayload)}`);
    assert.equal(plan.isolationMode, "report");
    assert.equal(plan.skipReason, "report_without_explicit_sources");
    assert.equal(plan.onDemandEnabled, false);
    assert.deepEqual(plan.initialAssets, []);
  }
});

test("executor runtime artifacts distinguish candidate_count from initial_delivered_count honestly", () => {
  const worker = baseSnapshot();
  const runtime = buildSharedAssetsRuntimeArtifacts(worker, worker.platform_tools ?? [], { type: "audit" });
  assert.equal(runtime.candidateCount, 2);
  assert.equal(runtime.initialDeliveredCount, 0);
  assert.equal(runtime.componentManifestSharedAssets.candidate_count, 2);
  assert.equal(runtime.componentManifestSharedAssets.initial_delivered_count, 0);
  assert.equal(runtime.componentManifestSharedAssets.count, 0);
  assert.equal(runtime.componentManifestSharedAssets.access, "on_demand_readonly");
  assert.equal(runtime.runtimeEvidenceFields.shared_asset_candidate_count, 2);
  assert.equal(runtime.runtimeEvidenceFields.shared_asset_initial_delivered_count, 0);
  assert.equal(runtime.runtimeEvidenceFields.shared_asset_count, 0);
  assert.ok(runtime.promptSuffix);
  assert.match(runtime.promptSuffix, /2 个共享资产候选/);
  assert.match(runtime.promptSuffix, /初始已交付 0 个/);
  assert.match(runtime.promptSuffix, /request_shared_asset/);
  assert.doesNotMatch(runtime.promptSuffix, /预挂载到/);
});

test("shared_asset_deliver effect is strictly replay_policy=never and undecided on DB-only reconcile", () => {
  assert.equal(EFFECT_KINDS.includes(SHARED_ASSET_DELIVER_EFFECT_KIND), true);
  assert.equal(SAFE_REPLAY_EFFECT_KINDS.has(SHARED_ASSET_DELIVER_EFFECT_KIND), false);
  const classification = classifyEffect({
    id: "eff-1",
    effectKind: SHARED_ASSET_DELIVER_EFFECT_KIND,
    attemptStatus: "failed",
    sandboxId: "sbx-1",
    usageRows: 0,
    canvasNodeId: null,
    canvasReceiptPresent: false,
    canvasDeliveryDelivered: null,
  });
  assert.equal(classification.decision, "undecided");
  if (classification.decision === "undecided") {
    assert.equal(classification.rule, "shared_asset_deliver_unverified");
    assert.ok(classification.missing.includes("runtime_published_subtree_verification"));
  }
});

test("RepairFeedback classification and Control OpenAPI document cover request_shared_asset", () => {
  const refErr = controlRuntimeRejection({
    operation: REQUEST_SHARED_ASSET_OPERATION,
    code: "invalid_shared_asset_ref",
    message: "version_id 不在候选集",
    statusCode: 422,
    retryable: true,
  });
  assert.equal(refErr.repair.category, "model_correctable");
  assert.match(refErr.repair.next_action ?? "", /list_shared_assets/);

  const unknownErr = controlRuntimeRejection({
    operation: REQUEST_SHARED_ASSET_OPERATION,
    code: "shared_asset_delivery_unknown",
    message: "交付状态未证实",
    statusCode: 409,
    retryable: false,
  });
  assert.equal(unknownErr.repair.category, "unknown_external_effect");
  assert.match(unknownErr.repair.next_action ?? "", /严禁.*自动重放|不得.*自动重放|不要.*重放|对账/);

  const storageErr = controlRuntimeRejection({
    operation: REQUEST_SHARED_ASSET_OPERATION,
    code: "shared_asset_storage_unavailable",
    message: "对象存储暂时不可用",
    statusCode: 503,
    retryable: true,
  });
  assert.equal(storageErr.repair.category, "transient_retryable");

  const doc = buildPlatformOpenApiDocument({
    jobId: "11111111-1111-4111-8111-111111111111",
    jobType: "audit",
    operationIds: ["list_shared_assets", "request_shared_asset", "mark_job_done"],
  });
  const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;
  const opPath = paths["/control/v1/jobs/{jobId}/operations/request_shared_asset"];
  assert.ok(opPath?.post, "OpenAPI must expose POST request_shared_asset");
  assert.ok(opPath?.get, "OpenAPI must expose GET request_shared_asset");
  const getParams = opPath.get.parameters as Array<{ name: string }> | undefined;
  assert.ok(getParams?.some((param) => param.name === "receipt_key"), "GET request_shared_asset must document receipt_key");
});

/** 轻量级 postgres.Sql 夹具：记录 SQL 语句并按模式分发结果，供无数据库环境测试控制面核心状态转移。 */
function createMockSql(handler: (query: string, params: unknown[]) => unknown[]) {
  const updates: Array<{ query: string; params: unknown[] }> = [];
  const fn = ((strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
    // 兼容 tx({ ... }) 标识符对象助手
    if (!Array.isArray(strings)) {
      return { __valuesObject: strings };
    }
    const query = strings.join("?").replace(/\s+/gu, " ").trim();
    if (/^UPDATE\s+job_attempt_effects/iu.test(query)) {
      updates.push({ query, params: values });
    }
    return Promise.resolve(handler(query, values));
  }) as unknown as {
    (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
    json: (value: unknown) => unknown;
    begin: <T>(cb: (tx: unknown) => Promise<T>) => Promise<T>;
  };
  fn.json = (value: unknown) => value;
  fn.begin = async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb(fn);
  return { db: fn as unknown as typeof import("../../db.js").sql, updates };
}

test("#34 P1-1：PROVEN_PRE_PUBLISH_ERROR_CODES 严禁包含任何 link() 后可能抛出的错误码，发布后失败必须落 unknown", async () => {
  const mustStayUnknown: OnDemandPublishErrorCode[] = [
    "VOLUME_LAYOUT_INVALID",
    "SYMLINK_TRAVERSAL_REJECTED",
    "PATH_PREFIX_CONFLICT",
    "VOLUME_GENERATION_MISMATCH",
    "VOLUME_OWNERSHIP_MISMATCH",
    "TARGET_CONTENT_CONFLICT",
    "TARGET_VERSION_CONFLICT",
    "TARGET_ATTEMPT_CONFLICT",
    "TARGET_PROVENANCE_UNVERIFIED",
  ];
  for (const code of mustStayUnknown) {
    assert.equal(
      PROVEN_PRE_PUBLISH_ERROR_CODES.has(code),
      false,
      `${code} 可能在 link() 后抛出，绝不可归入 PROVEN_PRE_PUBLISH_ERROR_CODES`,
    );
  }
  assert.deepEqual(
    [...PROVEN_PRE_PUBLISH_ERROR_CODES].sort(),
    [
      "BYTE_LENGTH_MISMATCH",
      "INVALID_INPUT",
      "INVALID_RELATIVE_PATH",
      "PRE_PUBLISH_CHECK_REJECTED",
      "SHA256_MISMATCH",
      "SOURCE_INVALID",
      "STAGING_INSIDE_GUEST_MOUNT",
      "VOLUME_METADATA_MISSING",
    ],
  );

  const jobId = "10000000-0000-4000-8000-000000000001";
  const attemptId = "10000000-0000-4000-8000-000000000002";
  const projectId = "00000000-0000-4000-8000-000000000001";
  const generation = "10000000-0000-4000-8000-000000000003";
  const candidate = sampleCandidate();

  const buildMockDb = () => createMockSql((query) => {
    if (query.includes("FROM jobs j JOIN job_attempts a")) {
      return [{
        job_status: "running",
        leased: true,
        attempt_status: "active",
        cancel_requested: false,
        recorded_generation: generation,
      }];
    }
    if (query.includes("FROM shared_asset_versions v")) {
      return [{
        asset_id: candidate.asset_id,
        scope_type: "project",
        project_id: projectId,
        finding_id: null,
        asset_status: "active",
        version_id: candidate.version_id,
        content_sha256: candidate.sha256,
        bytes: candidate.bytes,
        blob_uri: "fs://blob-1",
        platform_enabled: true,
        finding_valid: true,
      }];
    }
    if (query.includes("FOR NO KEY UPDATE OF a")) {
      return [{
        id: attemptId,
        status: "active",
        cancel_requested: false,
        job_status: "running",
        leased: true,
      }];
    }
    if (query.includes("FROM job_attempt_effects WHERE attempt_id")) {
      return [];
    }
    if (query.includes("INSERT INTO job_attempt_effects")) {
      return [{
        id: "eff-row-1",
        attempt_id: attemptId,
        job_id: jobId,
        effect_id: `shared_asset_deliver:${candidate.version_id}`,
        status: "effect_pending",
        resource_identity_json: {
          version_id: candidate.version_id,
          content_sha256: candidate.sha256,
          bytes: candidate.bytes,
          relative_path: "project/specs/auth.md",
          mount_path: candidate.mount_path,
          volume_generation: generation,
        },
        intent_json: { reserved_bytes: candidate.bytes },
        settlement_json: {},
      }];
    }
    return [];
  });

  // 1) 模拟 link() 后 recordOrVerifyDelivered 抛出 VOLUME_LAYOUT_INVALID -> 必须落 status='unknown' 且禁自动重放。
  const postLinkDb = buildMockDb();
  const postLinkRuntime: SharedAssetDeliveryRuntime = {
    publish: async () => {
      throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
    },
    reconcile: async () => {
      throw new Error("reconcile should not be called on initial publish error");
    },
  };
  await assert.rejects(
    executeRequestSharedAsset(
      {
        db: postLinkDb.db,
        jobId,
        jobType: "audit",
        attemptId,
        projectId,
        snapshot: baseSnapshot(),
        volumeGeneration: generation,
        runtime: postLinkRuntime,
        materializeBlob: async () => "/tmp/source.bin",
      },
      {
        rawPayload: { version_id: candidate.version_id, content_sha256: candidate.sha256 },
        idempotencyKey: "55555555-5555-4555-8555-555555555551",
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof SharedAssetDeliveryRejectionError);
      assert.equal(err.rejection.statusCode, 409);
      assert.equal(err.rejection.errorCode, "shared_asset_delivery_unknown");
      assert.equal(err.rejection.category, "unknown_external_effect");
      assert.equal(err.rejection.details?.auto_replay_allowed, false);
      return true;
    },
  );
  assert.equal(postLinkDb.updates.length, 1);
  assert.match(postLinkDb.updates[0]!.query, /SET status = 'unknown'/u);
  assert.equal((postLinkDb.updates[0]!.params[0] as Record<string, unknown>).outcome, "unknown");
  assert.equal((postLinkDb.updates[0]!.params[0] as Record<string, unknown>).auto_replay_allowed, false);

  // 2) 对照：发布前临界区复核拒绝（PRE_PUBLISH_CHECK_REJECTED）可安全结算 not_delivered 并释放额度。
  const preLinkDb = buildMockDb();
  const preLinkRuntime: SharedAssetDeliveryRuntime = {
    publish: async () => {
      throw new OnDemandPublishError("PRE_PUBLISH_CHECK_REJECTED", "代际不匹配", { reason: "generation_mismatch" });
    },
    reconcile: async () => {
      throw new Error("not expected");
    },
  };
  await assert.rejects(
    executeRequestSharedAsset(
      {
        db: preLinkDb.db,
        jobId,
        jobType: "audit",
        attemptId,
        projectId,
        snapshot: baseSnapshot(),
        volumeGeneration: generation,
        runtime: preLinkRuntime,
        materializeBlob: async () => "/tmp/source.bin",
      },
      {
        rawPayload: { version_id: candidate.version_id, content_sha256: candidate.sha256 },
        idempotencyKey: "55555555-5555-4555-8555-555555555552",
      },
    ),
    (err: unknown) => err instanceof SharedAssetDeliveryRejectionError && err.rejection.errorCode === "job_not_running",
  );
  assert.equal(preLinkDb.updates.length, 1);
  assert.match(preLinkDb.updates[0]!.query, /SET status = 'settled'/u);
  assert.equal((preLinkDb.updates[0]!.params[0] as Record<string, unknown>).outcome, "not_delivered");
});

test("#34 P1-2：running 阶段 provision 缺少 shared_assets_generation 时必须 fail closed 为 generation_mismatch", async () => {
  const jobId = "10000000-0000-4000-8000-000000000011";
  const attemptId = "10000000-0000-4000-8000-000000000012";
  const projectId = "00000000-0000-4000-8000-000000000001";
  const expectedGen = "10000000-0000-4000-8000-000000000013";
  const candidate = sampleCandidate();

  let assetQueries = 0;
  const makeDb = (jobStatus: "running" | "provisioning", recordedGeneration: string | null) => createMockSql((query) => {
    if (query.includes("FROM jobs j JOIN job_attempts a")) {
      return [{
        job_status: jobStatus,
        leased: true,
        attempt_status: "active",
        cancel_requested: false,
        recorded_generation: recordedGeneration,
      }];
    }
    if (query.includes("FROM shared_asset_versions v")) {
      assetQueries += 1;
      return [{
        asset_id: candidate.asset_id,
        scope_type: "project",
        project_id: projectId,
        finding_id: null,
        asset_status: "active",
        version_id: candidate.version_id,
        content_sha256: candidate.sha256,
        bytes: candidate.bytes,
        blob_uri: "fs://blob-1",
        platform_enabled: true,
        finding_valid: true,
      }];
    }
    return [];
  });

  // running 阶段 recorded_generation 为 null -> fail closed，禁止穿透到资产查询。
  const deniedMissing = await verifyLiveSharedAssetDeliveryAccess(makeDb("running", null).db, {
    jobId,
    attemptId,
    projectId,
    expectedJobStatus: "running",
    expectedVolumeGeneration: expectedGen,
    candidate,
  });
  assert.deepEqual(deniedMissing, { ok: false, reason: "generation_mismatch" });
  assert.equal(assetQueries, 0);

  // running 阶段 recorded_generation 为旧代际 -> 同样 fail closed。
  const deniedStale = await verifyLiveSharedAssetDeliveryAccess(
    makeDb("running", "10000000-0000-4000-8000-000000000099").db,
    {
      jobId,
      attemptId,
      projectId,
      expectedJobStatus: "running",
      expectedVolumeGeneration: expectedGen,
      candidate,
    },
  );
  assert.deepEqual(deniedStale, { ok: false, reason: "generation_mismatch" });
  assert.equal(assetQueries, 0);

  // provisioning 阶段尚未写 provision effect（recorded_generation 为 null）仍可合法通过前置核验。
  const allowedProvisioning = await verifyLiveSharedAssetDeliveryAccess(makeDb("provisioning", null).db, {
    jobId,
    attemptId,
    projectId,
    expectedJobStatus: "provisioning",
    expectedVolumeGeneration: expectedGen,
    candidate,
  });
  assert.equal(allowedProvisioning.ok, true);
  assert.equal(assetQueries, 1);
});

test("#34 P1-3：初始卷 prepare 失败在拷贝启动后必须经权威 volume_absent 核验才允许结算 not_delivered，其余一律 unknown", async () => {
  const jobId = "10000000-0000-4000-8000-000000000021";
  const attemptId = "10000000-0000-4000-8000-000000000022";
  const generation = "10000000-0000-4000-8000-000000000023";
  const item = {
    asset: sampleCandidate(),
    relativePath: "project/specs/auth.md",
    effectId: `shared_asset_deliver:${sampleCandidate().version_id}`,
  };

  // 1) 未开始拷贝：直接安全结算 not_delivered。
  assert.equal(
    await resolveInitialPrepareFailureOutcome({
      copyStarted: false,
      prepareError: new Error("stage failed before copy"),
    }),
    "not_delivered",
  );

  // 2) Docker 拷贝后 helper/staging 清理抛普通 Error（非 AggregateError）且卷仍存在 -> 必须结算 unknown。
  const dockerBusyDb = createMockSql(() => []);
  const dockerBusyOutcome = await settleFailedInitialSharedAssetsPreparation({
    casPreparation: false,
    db: dockerBusyDb.db,
    jobId,
    attemptId,
    volumeGeneration: generation,
    items: [item],
    copyStarted: true,
    prepareError: new Error("helper cleanup failed while volume stays busy"),
    volumeManager: {
      reconcileOnDemand: async () => ({
        status: "unknown",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: "volume_unaccessible",
        volumeGeneration: generation,
        relativePath: item.relativePath,
      }),
    },
  });
  assert.equal(dockerBusyOutcome, "unknown");
  assert.match(dockerBusyDb.updates[0]!.query, /SET status = 'unknown'/u);

  // 3) Kubernetes PVC 删除失败抛 AggregateError -> 直接结算 unknown，不信任任何缺失断言。
  let reconcileCalledOnAggregate = false;
  const k8sFailOutcome = await resolveInitialPrepareFailureOutcome({
    copyStarted: true,
    prepareError: new AggregateError([new Error("cp failed"), new Error("delete pvc failed")], "k8s cleanup failed"),
    confirmVolumeAbsent: async () => {
      reconcileCalledOnAggregate = true;
      return true;
    },
  });
  assert.equal(k8sFailOutcome, "unknown");
  assert.equal(reconcileCalledOnAggregate, false);

  // 4) 核验器抛异常或未提供卷管理器 -> fail closed 为 unknown。
  assert.equal(
    await resolveInitialPrepareFailureOutcome({
      copyStarted: true,
      prepareError: new Error("cp failed"),
      confirmVolumeAbsent: async () => { throw new Error("daemon unreachable"); },
    }),
    "unknown",
  );
  assert.equal(
    await resolveInitialPrepareFailureOutcome({
      copyStarted: true,
      prepareError: new Error("cp failed"),
    }),
    "unknown",
  );

  // 5) 拷贝启动后抛非 AggregateError，且运行时只读对账权威证实 volume_absent -> 允许结算 not_delivered。
  const absentDb = createMockSql(() => []);
  for (const copyStarted of [false, true]) {
    const casDb = createMockSql(() => []);
    let probes = 0;
    const result = await settleFailedInitialSharedAssetsPreparation({
      db: casDb.db, jobId, attemptId, volumeGeneration: generation,
      casPreparation: true, copyStarted, items: [item], prepareError: new Error("CAS 交接未确认"),
      confirmVolumeAbsent: async () => { probes++; return true; },
    });
    assert.equal(result, "unknown");
    assert.equal(probes, 0);
    assert.match(casDb.updates[0]!.query, /SET status = 'unknown'/u);
  }
  const absentOutcome = await settleFailedInitialSharedAssetsPreparation({
    casPreparation: false,
    db: absentDb.db,
    jobId,
    attemptId,
    volumeGeneration: generation,
    items: [item],
    copyStarted: true,
    prepareError: new Error("cp failed and volume deleted cleanly"),
    volumeManager: {
      reconcileOnDemand: async () => ({
        status: "not_visible",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: "volume_absent",
        volumeGeneration: generation,
        relativePath: item.relativePath,
      }),
    },
  });
  assert.equal(absentOutcome, "not_delivered");
  assert.match(absentDb.updates[0]!.query, /SET status = 'settled'/u);
  assert.equal((absentDb.updates[0]!.params[0] as Record<string, unknown>).outcome, "not_delivered");
});

test("#34 P2：Attempt 行锁必须使用 FOR NO KEY UPDATE OF a，避免无谓阻塞并发外键写路径", async () => {
  const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "on-demand-delivery.ts");
  const source = await readFile(sourcePath, "utf8");
  const noKeyLocks = source.match(/FOR\s+NO\s+KEY\s+UPDATE\s+OF\s+a\b/gu) ?? [];
  assert.equal(noKeyLocks.length, 2, "reserveInitialSharedAssetDeliveries 与 executeRequestSharedAsset 均须使用 FOR NO KEY UPDATE OF a");
  assert.equal(/\bFOR\s+UPDATE\b/u.test(source), false, "不得在 on-demand-delivery.ts 中使用过重的裸 FOR UPDATE");
});

test("#74：verify_finding 仅对经独立性核准的客观归档初始只读挂载，未核准候选与 request_shared_asset 严格拒绝", async () => {
  const findingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const otherFindingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const reaArchive = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111121",
    version_id: "22222222-2222-4222-8222-222222222121",
    key: "rea-e2e/maker-job/observation.json",
    sha256: "1".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/rea-e2e/maker-job/observation.json`,
  });
  const findingArchive = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111122",
    version_id: "22222222-2222-4222-8222-222222222122",
    scope: "finding",
    finding_id: findingId,
    key: "poc/crash.bin",
    sha256: "2".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/finding/${findingId}/poc/crash.bin`,
  });
  const unapprovedProject = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111123",
    version_id: "22222222-2222-4222-8222-222222222123",
    key: "internal/unapproved-notes.md",
    sha256: "3".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/internal/unapproved-notes.md`,
  });
  const unapprovedOtherFinding = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111124",
    version_id: "22222222-2222-4222-8222-222222222124",
    scope: "finding",
    finding_id: otherFindingId,
    key: "poc/other.bin",
    sha256: "4".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/finding/${otherFindingId}/poc/other.bin`,
  });

  const rawVerifySnapshot = baseSnapshot({
    name: "verify",
    role_kind: "system",
    platform_tools: ["emit_progress", "mark_job_done", "request_shared_asset"],
    shared_assets: [reaArchive, findingArchive, unapprovedProject, unapprovedOtherFinding],
  });

  // 1) 未经核准原始 verify 快照：禁止全量预挂载且禁止按需补取。
  assert.deepEqual(selectInitialDeliveredSharedAssets(rawVerifySnapshot, { type: "verify_finding" }), []);
  assert.equal(canSnapshotRequestSharedAssets(rawVerifySnapshot, "verify_finding"), false);
  assert.equal(planAttemptSharedAssetsPreparation(rawVerifySnapshot, { type: "verify_finding" }).createVolume, false);

  // 2) 经 applyIndependentVerifySharedAssetPolicy 冻结后：仅核准的客观归档进入初始只读挂载，未核准候选全部剥离。
  const approvals = extractVerifyEvidenceAssetApprovals(
    [{ uri: "shared://poc/unused-missing.bin" }],
    {
      review: [{ node_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", artifact_refs: [{ uri: reaArchive.mount_path, sha256: reaArchive.sha256 }] }],
      test: [],
    },
  );
  const frozenVerify = applyIndependentVerifySharedAssetPolicy(rawVerifySnapshot, {
    findingId,
    artifactRefs: approvals.artifactRefs,
    observedDigests: approvals.observedDigests,
  });

  assert.equal(frozenVerify.shared_assets_isolation_mode, "independent_review");
  assert.equal(frozenVerify.shared_assets_policy?.can_request_assets, false);
  assert.equal(frozenVerify.shared_assets_policy?.can_list_catalog, false);
  assert.equal(frozenVerify.shared_assets_policy?.allow_initial_delivery, true);
  assert.deepEqual(
    (frozenVerify.shared_assets ?? []).map((item) => item.version_id),
    [reaArchive.version_id, findingArchive.version_id],
  );
  assert.deepEqual(
    frozenVerify.shared_assets_policy?.initial_delivery_version_ids,
    [reaArchive.version_id, findingArchive.version_id],
  );
  assert.equal((frozenVerify.shared_assets ?? []).every((item) => item.initial_delivery === true), true);

  const initial = selectInitialDeliveredSharedAssets(frozenVerify, { type: "verify_finding" });
  assert.deepEqual(initial.map((item) => item.version_id), [reaArchive.version_id, findingArchive.version_id]);

  const plan = planAttemptSharedAssetsPreparation(frozenVerify, { type: "verify_finding" });
  assert.equal(plan.createVolume, true);
  assert.equal(plan.onDemandEnabled, false);
  assert.equal(plan.candidateCount, 2);
  assert.deepEqual(plan.initialAssets.map((item) => item.version_id), [reaArchive.version_id, findingArchive.version_id]);

  // 3) 即使已核准部分初始只读归档，verify_finding 仍严禁调用 request_shared_asset。
  assert.equal(canSnapshotRequestSharedAssets(frozenVerify, "verify_finding"), false);
  await assert.rejects(
    executeRequestSharedAsset(
      {
        db: createMockSql(() => []).db,
        jobId: "10000000-0000-4000-8000-000000000091",
        jobType: "verify_finding",
        attemptId: "10000000-0000-4000-8000-000000000092",
        projectId: "00000000-0000-4000-8000-000000000001",
        snapshot: frozenVerify,
        volumeGeneration: "10000000-0000-4000-8000-000000000093",
        runtime: null,
        materializeBlob: async () => "/tmp/unused",
      },
      {
        rawPayload: { version_id: reaArchive.version_id, content_sha256: reaArchive.sha256 },
        idempotencyKey: "55555555-5555-4555-8555-555555555599",
      },
    ),
    (err: unknown) => err instanceof SharedAssetDeliveryRejectionError
      && err.rejection.errorCode === "shared_asset_request_forbidden",
  );

  // 4) 无任何核准归档时不建空卷；若叠加 knowledge_isolated / trial 则强制零资产。
  const noApproved = applyIndependentVerifySharedAssetPolicy(
    baseSnapshot({ name: "verify", role_kind: "system", shared_assets: [unapprovedProject] }),
    { findingId },
  );
  assert.deepEqual(noApproved.shared_assets, []);
  assert.equal(noApproved.shared_assets_policy?.allow_initial_delivery, false);
  assert.equal(planAttemptSharedAssetsPreparation(noApproved, { type: "verify_finding" }).createVolume, false);

  const trialVerify = applyIndependentVerifySharedAssetPolicy(
    baseSnapshot({
      name: "verify",
      role_kind: "system",
      knowledge_assignment: { stage: "trial" } as never,
      shared_assets: [reaArchive, findingArchive],
    }),
    { findingId, approvedVersionIds: [reaArchive.version_id] },
  );
  assert.deepEqual(trialVerify.shared_assets, []);
  assert.equal(planAttemptSharedAssetsPreparation(trialVerify, { type: "verify_finding" }).createVolume, false);

  // 5) 已由阶段 B independent_review 预过滤（去除 maker 产物、保留人工来源候选）的快照：
  // 保留人工来源候选为 initial_delivery=false（零挂载），同时仅将经客观证据核准的归档升级为 initial_delivery=true。
  const preFilteredVerify = applyIndependentVerifySharedAssetPolicy(
    baseSnapshot({
      name: "verify",
      role_kind: "system",
      platform_tools: ["emit_progress", "mark_job_done"],
      shared_assets: [reaArchive, unapprovedProject],
      shared_assets_isolation_mode: "independent_review",
      shared_assets_policy: {
        policy_version: "phase-b.selection-policy/v1",
        isolation_mode: "independent_review",
        can_list_catalog: false,
        can_request_assets: false,
        allow_initial_delivery: true,
        expose_prompt_hint: false,
        initial_delivery_version_ids: [],
        explicitly_associated_version_ids: [],
      },
    }),
    { findingId, approvedVersionIds: [reaArchive.version_id] },
  );
  assert.equal(preFilteredVerify.shared_assets?.length, 2);
  assert.deepEqual(preFilteredVerify.shared_assets_policy?.initial_delivery_version_ids, [reaArchive.version_id]);
  assert.equal(
    preFilteredVerify.shared_assets?.find((a) => a.version_id === reaArchive.version_id)?.initial_delivery,
    true,
  );
  assert.equal(
    preFilteredVerify.shared_assets?.find((a) => a.version_id === unapprovedProject.version_id)?.initial_delivery,
    false,
  );
});

test("#86：createSharedAssetRequester 必须将 ControlInputError 映射为 422 model_correctable（绝不漏出 500 HANDLER_FAILED）", async () => {
  const jobId = "10000000-0000-4000-8000-000000000101";
  const attemptId = "10000000-0000-4000-8000-000000000102";
  const projectId = "00000000-0000-4000-8000-000000000001";
  const generation = "10000000-0000-4000-8000-000000000103";
  const candidate = sampleCandidate();

  const mock = createMockSql((query) => {
    if (query.includes("FROM jobs j JOIN job_attempts a")) {
      return [{
        job_status: "running",
        leased: true,
        attempt_status: "active",
        cancel_requested: false,
        recorded_generation: generation,
      }];
    }
    if (query.includes("effect_kind = 'provision'")) {
      return [{ generation, allocation_receipt: "11" }];
    }
    if (query.includes("FROM shared_asset_versions v")) {
      return [{
        asset_id: candidate.asset_id,
        scope_type: "project",
        project_id: projectId,
        finding_id: null,
        asset_status: "active",
        version_id: candidate.version_id,
        content_sha256: candidate.sha256,
        bytes: candidate.bytes,
        blob_uri: "fs://blob-1",
        platform_enabled: true,
        finding_valid: true,
      }];
    }
    return [];
  });

  const requester = createSharedAssetRequester({
    db: mock.db,
    jobId,
    jobType: "audit",
    attemptId,
    projectId,
    snapshot: baseSnapshot(),
    runtime: null,
    materializeBlob: async () => "/tmp/unused",
  });

  // 1) 非候选/跨项目 version_id -> PlatformRuntimeHandlerError(OPERATION_REJECTED, 422, model_correctable) + list_shared_assets 刷新指引。
  let nonCandidateErr: unknown;
  try {
    await requester(
      { version_id: "99999999-9999-4999-8999-999999999999", content_sha256: "e".repeat(64) },
      "55555555-5555-4555-8555-555555555601",
    );
  } catch (err) {
    nonCandidateErr = err;
  }
  assert.ok(nonCandidateErr instanceof PlatformRuntimeHandlerError);
  assert.equal(nonCandidateErr.code, "OPERATION_REJECTED");
  assert.equal(nonCandidateErr.rejection?.statusCode, 422);
  assert.equal(nonCandidateErr.rejection?.errorCode, "invalid_shared_asset_ref");
  assert.equal(nonCandidateErr.rejection?.category, "model_correctable");
  assert.equal(nonCandidateErr.rejection?.retryable, true);
  const refreshedBody = withScopedReferenceRefresh(
    controlRuntimeRejection({
      operation: REQUEST_SHARED_ASSET_OPERATION,
      code: nonCandidateErr.rejection!.errorCode,
      message: nonCandidateErr.message,
      retryable: nonCandidateErr.rejection!.retryable,
      category: nonCandidateErr.rejection!.category,
      statusCode: nonCandidateErr.rejection!.statusCode,
      path: nonCandidateErr.rejection!.path,
      details: nonCandidateErr.rejection!.details,
    }),
    { jobId, canvasId: null, operationIds: ["list_shared_assets", "request_shared_asset"] },
  );
  assert.equal(refreshedBody.repair.category, "model_correctable");
  assert.equal(refreshedBody.repair.current_state_ref, `/control/v1/jobs/${jobId}/operations/list_shared_assets`);
  assert.match(refreshedBody.repair.next_action ?? "", /list_shared_assets/);

  // 2) content_sha256 不匹配 -> 同样映射为 422 model_correctable（shared_asset_sha256_mismatch）。
  await assert.rejects(
    requester(
      { version_id: candidate.version_id, content_sha256: "f".repeat(64) },
      "55555555-5555-4555-8555-555555555602",
    ),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError
      && err.code === "OPERATION_REJECTED"
      && err.rejection?.statusCode === 422
      && err.rejection?.errorCode === "shared_asset_sha256_mismatch"
      && err.rejection?.category === "model_correctable",
  );
});

test("#101：freezeVerifySharedAssetSnapshot 仅查 artifacts.extensions_json 与 artifact_evidence.uri/sha256，不查不存在列", async () => {
  const findingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01";
  const nodeId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01";
  const reaAsset = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111201",
    version_id: "22222222-2222-4222-8222-222222222201",
    key: "rea-e2e/tool-out.json",
    sha256: "1".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/rea-e2e/tool-out.json`,
  });
  const uriAsset = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111202",
    version_id: "22222222-2222-4222-8222-222222222202",
    key: "traces/crash.log",
    sha256: "2".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/traces/crash.log`,
  });
  const shaAsset = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111203",
    version_id: "22222222-2222-4222-8222-222222222203",
    key: "captures/dump.bin",
    sha256: "3".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/captures/dump.bin`,
  });
  const unapproved = sampleCandidate({
    asset_id: "11111111-1111-4111-8111-111111111204",
    version_id: "22222222-2222-4222-8222-222222222204",
    key: "internal/unapproved.txt",
    sha256: "4".repeat(64),
    mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/internal/unapproved.txt`,
  });

  const seenQueries: string[] = [];
  const mock = createMockSql((query) => {
    seenQueries.push(query);
    assert.equal(query.includes("evidence_json"), false, "artifacts 表不存在 evidence_json 列");
    if (query.includes("FROM artifacts a LEFT JOIN artifact_evidence ae ON ae.artifact_id = a.id")) {
      return [
        {
          extensions_json: { "binary.rea-cli": { evidence_version_id: reaAsset.version_id } },
          evidence_uri: `shared-asset-version:${uriAsset.version_id}`,
          evidence_sha256: null,
        },
        {
          extensions_json: {},
          evidence_uri: "file:///tmp/other.bin",
          evidence_sha256: shaAsset.sha256,
        },
      ];
    }
    return [];
  });

  const frozen = await freezeVerifySharedAssetSnapshot(
    mock.db,
    baseSnapshot({
      name: "verify",
      role_kind: "system",
      platform_tools: ["emit_progress", "mark_job_done"],
      shared_assets: [reaAsset, uriAsset, shaAsset, unapproved],
    }),
    {
      projectId: "00000000-0000-4000-8000-000000000001",
      findingId,
      subjectArtifactRefs: [],
      evidence: { review: [{ node_id: nodeId }], test: [] },
    },
  );

  assert.equal(seenQueries.length, 2);
  assert.match(seenQueries[0]!, /LEFT JOIN artifact_evidence ae ON ae\.artifact_id = a\.id/u);
  assert.match(seenQueries[1]!, /INSERT INTO shared_asset_frozen_catalogs/u);
  assert.deepEqual(
    (frozen.shared_assets ?? []).map((item) => item.version_id),
    [reaAsset.version_id, uriAsset.version_id, shaAsset.version_id],
  );
  assert.equal((frozen.shared_assets ?? []).every((item) => item.initial_delivery === true), true);
  assert.equal(frozen.shared_assets_policy?.can_request_assets, false);
});

function makeIndexedReportAsset(index: number, overrides: Partial<SharedAssetSelection> = {}): SharedAssetSelection {
  const hex = index.toString(16).padStart(4, "0");
  return sampleCandidate({
    asset_id: `aaaaaaaa-0000-4000-8000-00000000${hex}`,
    version_id: `bbbbbbbb-0000-4000-8000-00000000${hex}`,
    key: `evidence/item-${String(index).padStart(3, "0")}.txt`,
    mount_path: `/workspace/.deepsonar/shared/project/evidence/item-${String(index).padStart(3, "0")}.txt`,
    sha256: `${hex}${"c".repeat(60)}`,
    bytes: 1024,
    initial_delivery: true,
    delivery_mode: "delivered",
    ...overrides,
  });
}

test("报告共享资产 100 超过 64：发布资产全部保留，补充交付资产按配额裁剪并对齐快照", () => {
  const published = Array.from({ length: 11 }, (_, i) => makeIndexedReportAsset(i + 1));
  const supplemental = Array.from({ length: 89 }, (_, i) => makeIndexedReportAsset(i + 12));
  const allAssets = [...supplemental, ...published]; // 故意乱序验证分层优先级

  const reportInputJson = freezeReportSources({ summary: "ok" }, allAssets, {
    maxFiles: 64,
    maxBytes: 256 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    publishedVersionIds: new Set(published.map((a) => a.version_id)),
  });
  const parsed = JSON.parse(reportInputJson) as {
    shared_asset_sources: Array<{ version_id: string }>;
    shared_asset_sources_omitted: number;
  };
  assert.equal(parsed.shared_asset_sources.length, 64);
  assert.equal(parsed.shared_asset_sources_omitted, 36);

  const selectedIds = new Set(parsed.shared_asset_sources.map((s) => s.version_id));
  for (const item of published) {
    assert.equal(selectedIds.has(item.version_id), true, `published asset ${item.version_id} must be retained`);
  }
  assert.deepEqual(
    parsed.shared_asset_sources.slice(0, 11).map((s) => s.version_id),
    published.map((a) => a.version_id),
  );
  assert.deepEqual(
    parsed.shared_asset_sources.slice(11).map((s) => s.version_id),
    supplemental.slice(0, 53).map((a) => a.version_id),
  );

  const snapshot = baseSnapshot({
    name: "report",
    role_kind: "system",
    platform_tools: ["list_shared_assets", "mark_job_done"],
    shared_assets: allAssets,
    shared_assets_policy: {
      policy_version: "phase-b.selection-policy/v1",
      isolation_mode: "report",
      can_list_catalog: true,
      can_request_assets: false,
      allow_initial_delivery: true,
      expose_prompt_hint: true,
      initial_delivery_version_ids: allAssets.map((a) => a.version_id),
      explicitly_associated_version_ids: allAssets.map((a) => a.version_id),
    },
  });
  const aligned = alignReportSnapshotInitialDelivery(snapshot, reportInputJson);
  const initial = selectInitialDeliveredSharedAssets(aligned, {
    type: "report",
    payload_json: { report_input_json: reportInputJson },
  });
  assert.equal(initial.length, 64);
  assert.equal(aligned.shared_assets_policy?.initial_delivery_version_ids.length, 64);
  assert.equal(
    (aligned.shared_assets ?? []).filter((a) => a.initial_delivery === false && a.delivery_mode === "candidate").length,
    36,
  );
});

test("报告补充资产超单文件或累计字节上限时跳过超大项，保留其余预算内项", () => {
  const smallA = makeIndexedReportAsset(1, { bytes: 400 });
  const tooLargeSingle = makeIndexedReportAsset(2, { bytes: 900 });
  const overflowsTotal = makeIndexedReportAsset(3, { bytes: 700 });
  const smallB = makeIndexedReportAsset(4, { bytes: 500 });

  const reportInputJson = freezeReportSources({ summary: "ok" }, [smallA, tooLargeSingle, overflowsTotal, smallB], {
    maxFiles: 10,
    maxFileBytes: 800,
    maxBytes: 1000,
  });
  const parsed = JSON.parse(reportInputJson) as {
    shared_asset_sources: Array<{ version_id: string }>;
    shared_asset_sources_omitted: number;
  };
  assert.deepEqual(
    parsed.shared_asset_sources.map((s) => s.version_id),
    [smallA.version_id, smallB.version_id],
  );
  assert.equal(parsed.shared_asset_sources_omitted, 2);
});

test("报告必需来源优先保留，必需数量超上限时拒绝静默截断并 fail closed", async () => {
  // 场景 A：2 份必需（1 份 requiredVersionIds + 1 份 finding）+ 5 份发布 + 70 份补充
  const requiredInput = makeIndexedReportAsset(1);
  const findingAsset = makeIndexedReportAsset(2, {
    scope: "finding",
    finding_id: "ffffffff-0000-4000-8000-000000000001",
    mount_path: "/workspace/.deepsonar/shared/finding/ffffffff-0000-4000-8000-000000000001/evidence/item-002.txt",
  });
  const published = Array.from({ length: 5 }, (_, i) => makeIndexedReportAsset(i + 3));
  const supplemental = Array.from({ length: 70 }, (_, i) => makeIndexedReportAsset(i + 8));
  const mixedJson = freezeReportSources({ summary: "ok" }, [...supplemental, ...published, findingAsset, requiredInput], {
    maxFiles: 64,
    maxBytes: 256 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    requiredVersionIds: new Set([requiredInput.version_id]),
    publishedVersionIds: new Set(published.map((a) => a.version_id)),
  });
  const mixedParsed = JSON.parse(mixedJson) as {
    shared_asset_sources: Array<{ version_id: string }>;
    shared_asset_sources_omitted: number;
  };
  assert.equal(mixedParsed.shared_asset_sources.length, 64);
  assert.equal(mixedParsed.shared_asset_sources_omitted, 13);
  assert.deepEqual(
    mixedParsed.shared_asset_sources.slice(0, 7).map((s) => s.version_id),
    [findingAsset.version_id, requiredInput.version_id, ...published.map((a) => a.version_id)],
  );

  // 场景 B：必需来源本身 65 份 > 64，不得静默省略，准备阶段仍抛出 shared_asset_initial_quota_exceeded
  const requiredOverQuota = Array.from({ length: 65 }, (_, i) => makeIndexedReportAsset(i + 1));
  const overJson = freezeReportSources({ summary: "ok" }, requiredOverQuota, {
    maxFiles: 64,
    maxBytes: 256 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    requiredVersionIds: new Set(requiredOverQuota.map((a) => a.version_id)),
  });
  const overParsed = JSON.parse(overJson) as {
    shared_asset_sources: Array<{ version_id: string }>;
    shared_asset_sources_omitted: number;
  };
  assert.equal(overParsed.shared_asset_sources.length, 65);
  assert.equal(overParsed.shared_asset_sources_omitted, 0);

  await assert.rejects(
    reserveInitialSharedAssetDeliveries({
      jobId: "10000000-0000-4000-8000-000000000001",
      attemptId: "10000000-0000-4000-8000-000000000002",
      projectId: "10000000-0000-4000-8000-000000000003",
      volumeGeneration: "10000000-0000-4000-8000-000000000004",
      assets: requiredOverQuota,
      quotas: {
        maxJobDeliveredFiles: 64,
        maxJobDeliveredBytes: 256 * 1024 * 1024,
        maxFileBytes: 64 * 1024 * 1024,
        maxConcurrentDeliveriesPerJob: 4,
      },
    }),
    /shared_asset_initial_quota_exceeded/,
  );
});

test("紧凑字符预算下必需来源超限时禁止补充来源挤入并显式标记依据不完整", () => {
  const requiredLong = makeIndexedReportAsset(1, {
    mount_path: `/workspace/.deepsonar/shared/docs/${"required-evidence-segment-".repeat(8)}spec.md`,
  });
  const supplementalShort = makeIndexedReportAsset(2, {
    mount_path: "/w/note.md",
  });
  const originalLimitations = ["existing_limit"];
  const input = { summary: "ok", limitations: originalLimitations };
  const baseWithEmpty = JSON.stringify({
    ...input,
    shared_asset_sources: [],
    shared_asset_sources_omitted: 2,
    shared_asset_sources_required_omitted: 1,
    shared_asset_evidence_incomplete: true,
    limitations: [...originalLimitations, "required_shared_assets_omitted:1"],
  });
  // 给足空骨架加缺失标记以及短补充文档的空间，但不足以容纳长路径必需文档
  const shortSourceLen = JSON.stringify({
    version_id: supplementalShort.version_id,
    content_sha256: supplementalShort.sha256,
    mount_path: supplementalShort.mount_path,
  }).length;
  const maxChars = baseWithEmpty.length + shortSourceLen + 10;
  const json = freezeReportSources(input, [requiredLong, supplementalShort], {
    maxChars,
    requiredVersionIds: new Set([requiredLong.version_id]),
  });
  assert.ok(json.length <= maxChars, `输出长度 ${json.length} 不得超过 maxChars ${maxChars}`);
  assert.deepEqual(originalLimitations, ["existing_limit"], "不得原地修改调用方 limitations");

  const parsed = JSON.parse(json) as {
    shared_asset_sources: Array<{ version_id: string }>;
    shared_asset_sources_omitted: number;
    shared_asset_sources_required_omitted: number;
    shared_asset_evidence_incomplete: boolean;
    limitations: string[];
  };
  assert.deepEqual(parsed.shared_asset_sources, [], "必需来源缺失时禁止补充来源挤入");
  assert.equal(parsed.shared_asset_sources_omitted, 2);
  assert.equal(parsed.shared_asset_sources_required_omitted, 1);
  assert.equal(parsed.shared_asset_evidence_incomplete, true);
  assert.deepEqual(parsed.limitations, ["existing_limit", "required_shared_assets_omitted:1"]);

  const aligned = alignReportSnapshotInitialDelivery(
    {
      shared_assets: [
        { ...requiredLong, initial_delivery: true, delivery_mode: "delivered" },
        { ...supplementalShort, initial_delivery: true, delivery_mode: "delivered" },
      ],
      shared_assets_policy: {
        initial_delivery_version_ids: [requiredLong.version_id, supplementalShort.version_id],
      },
    } as unknown as AgentRuntimeSnapshot,
    json,
  );
  assert.equal(aligned.shared_assets?.every((item) => item.initial_delivery === false), true);
  assert.deepEqual(aligned.shared_assets_policy?.initial_delivery_version_ids, []);
});

test("必需来源部分装入后附加缺失标记超预算时自动回退至严格不超过 maxChars", () => {
  const requiredA = makeIndexedReportAsset(1, { mount_path: "/docs/req-a.md" });
  const requiredB = makeIndexedReportAsset(2, { mount_path: "/docs/req-b.md" });
  const input = { summary: "ok", limitations: [] as string[] };
  const oneIncludedNoMarker = JSON.stringify({
    ...input,
    shared_asset_sources: [
      {
        version_id: requiredA.version_id,
        content_sha256: requiredA.sha256,
        mount_path: requiredA.mount_path,
      },
    ],
    shared_asset_sources_omitted: 1,
  });
  // 恰好能放下 1 份必需文档但放不下“1 份必需文档 + 缺失标记”，必须回退弹出 requiredA
  const maxChars = oneIncludedNoMarker.length + 10;
  const json = freezeReportSources(input, [requiredA, requiredB], {
    maxChars,
    requiredVersionIds: new Set([requiredA.version_id, requiredB.version_id]),
  });
  assert.ok(json.length <= maxChars, `输出长度 ${json.length} 不得超过 maxChars ${maxChars}`);
  const parsed = JSON.parse(json) as {
    shared_asset_sources: Array<{ version_id: string }>;
    shared_asset_sources_omitted: number;
    shared_asset_sources_required_omitted: number;
    shared_asset_evidence_incomplete: boolean;
    limitations: string[];
  };
  assert.deepEqual(parsed.shared_asset_sources, []);
  assert.equal(parsed.shared_asset_sources_omitted, 2);
  assert.equal(parsed.shared_asset_sources_required_omitted, 2);
  assert.equal(parsed.shared_asset_evidence_incomplete, true);
  assert.deepEqual(parsed.limitations, ["required_shared_assets_omitted:2"]);
});

test("极小字符预算无法容纳必需来源缺失标记时 fail closed，仅可选来源时仍返回 base", () => {
  const doc = makeIndexedReportAsset(1, { mount_path: "/docs/note.md" });
  const input = { summary: "ok" };
  const tinyMaxChars = 30;
  assert.throws(
    () =>
      freezeReportSources(input, [doc], {
        maxChars: tinyMaxChars,
        requiredVersionIds: new Set([doc.version_id]),
      }),
    /report_required_shared_assets_budget_exceeded/,
  );
  const fallback = freezeReportSources(input, [doc], { maxChars: tinyMaxChars });
  assert.equal(fallback, JSON.stringify(input));
});

test("resolveReportCitations 按报告类型区分 finding 资产授权范围（task_report 按同项目同画布归属，finding_report 仅限自身 finding_id）", async () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const projectId = randomUUID();
  const canvasId = randomUUID();
  const findingId = randomUUID();
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const assetId = randomUUID();
  const versionId = randomUUID();
  const contentSha = "b".repeat(64);
  const mountPath = `${SHARED_ASSETS_READONLY_ROOT}/finding/${findingId}/proof.json`;

  const runCheck = async (kind: "task_report" | "finding_report", jobFindingId: string | null, allowAssetRow: boolean) => {
    const uri = kind === "finding_report"
      ? `finding-reports/${jobFindingId}/v1/report-input.json`
      : `reports/${canvasId}/v1/report-input.json`;
    const frozenInput = kind === "finding_report"
      ? {
          scope: "finding",
          report_version: 1,
          project: { id: projectId },
          task: { canvas_id: canvasId },
          finding: { id: jobFindingId },
          shared_asset_sources: [{ version_id: versionId, content_sha256: contentSha, mount_path: mountPath }],
        }
      : {
          task: { canvas_id: canvasId, project_id: projectId },
          shared_asset_sources: [{ version_id: versionId, content_sha256: contentSha, mount_path: mountPath }],
        };
    const reportInputJson = JSON.stringify(frozenInput);
    const reportInputSha = sha(reportInputJson);
    const capturedAuthSql: string[] = [];

    const mockDb = ((parts: TemplateStringsArray, ...values: unknown[]) => {
      const q = parts.join("?");
      if (q.includes("FROM jobs WHERE id=")) {
        return Promise.resolve([{
          id: jobId,
          type: "report",
          canvas_id: canvasId,
          project_id: projectId,
          finding_id: jobFindingId,
          payload_json: {
            kind,
            report_version: 1,
            finding_report_id: kind === "finding_report" ? randomUUID() : null,
            finding_id: jobFindingId,
            report_input_json: reportInputJson,
            report_input_sha256: reportInputSha,
            report_input_uri: uri,
          },
          agent_snapshot_json: {
            shared_assets: [sampleCandidate({
              asset_id: assetId,
              version_id: versionId,
              scope: "finding",
              project_id: projectId,
              finding_id: findingId,
              key: "proof.json",
              version: 1,
              sha256: contentSha,
              bytes: 128,
              mount_path: mountPath,
              initial_delivery: true,
              delivery_mode: "delivered",
            })],
          },
        }]);
      }
      if (q.includes("FROM finding_reports") || q.includes("FROM task_reports")) {
        return Promise.resolve([{ input_uri: uri, input_sha256: reportInputSha, version: 1 }]);
      }
      if (q.includes("FROM job_attempt_effects")) {
        return Promise.resolve([{ version_id: versionId, content_sha256: contentSha, read_path: mountPath }]);
      }
      if (q.includes("FROM job_shared_asset_versions")) {
        const rendered = parts.map((part, idx) => {
          const val = values[idx];
          if (val && typeof val === "object" && "__sqlFragment" in val) {
            return part + String((val as { __sqlFragment: string }).__sqlFragment);
          }
          return part + (idx < values.length ? "?" : "");
        }).join("");
        capturedAuthSql.push(rendered);
        return Promise.resolve(allowAssetRow ? [{
          id: versionId,
          asset_id: assetId,
          version: 1,
          content_sha256: contentSha,
          bytes: 128,
          mount_path: mountPath,
          scope_type: "finding",
        }] : []);
      }
      if (q.includes("a.finding_id=")) {
        return { __sqlFragment: "a.finding_id=?" };
      }
      if (q.includes("FROM findings f")) {
        return { __sqlFragment: q };
      }
      return Promise.resolve([]);
    }) as unknown as Parameters<typeof resolveReportCitations>[0];

    const result = await resolveReportCitations(mockDb, jobId, {
      report_version: 1,
      assets: [{ section: "technical_context", version_id: versionId, content_sha256: contentSha }],
    }, attemptId);
    return { result, capturedAuthSql };
  };

  // task_report（finding_id 为 null）必须按同项目同画布 Finding 归属校验并允许引用
  const taskOk = await runCheck("task_report", null, true);
  assert.equal(taskOk.result.length, 1);
  assert.equal(taskOk.result[0]!.scope_type, "finding");
  assert.equal(taskOk.result[0]!.version_id, versionId);
  assert.match(taskOk.capturedAuthSql[0] ?? "", /EXISTS\s*\(\s*SELECT 1\s+FROM findings f\s+JOIN jobs fj ON fj\.id = f\.job_id/i);
  assert.match(taskOk.capturedAuthSql[0] ?? "", /fj\.canvas_id = \?/i);

  // task_report 遇到跨画布 / 未匹配 Finding 资产时依然 fail closed
  await assert.rejects(
    () => runCheck("task_report", null, false),
    /报告冻结来源与作业清单不一致/,
  );

  // finding_report 严格只按自身 job.finding_id 校验
  const findingOk = await runCheck("finding_report", findingId, true);
  assert.equal(findingOk.result.length, 1);
  assert.match(findingOk.capturedAuthSql[0] ?? "", /a\.finding_id=\?/);
  assert.doesNotMatch(findingOk.capturedAuthSql[0] ?? "", /FROM findings f/i);
});
