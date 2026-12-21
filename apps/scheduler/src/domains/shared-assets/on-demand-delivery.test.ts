import assert from "node:assert/strict";
import test from "node:test";
import {
  REQUEST_SHARED_ASSET_OPERATION,
  RequestSharedAssetPayload,
  allowedPlatformTools,
  resolvePlatformTools,
} from "@deepsonar/shared-types";
import { EFFECT_KINDS, SAFE_REPLAY_EFFECT_KINDS } from "../job-attempt/model.js";
import { classifyEffect } from "../job-attempt/reconcile-effects.js";
import { buildPlatformOpenApiDocument } from "../platform-api/operations.js";
import { controlRuntimeRejection } from "../platform-api/repair.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import { buildSharedAssetExecutorProjection } from "../../shared-asset-executor-projection.js";
import { planAttemptSharedAssetsPreparation } from "../../shared-asset-request-control.js";
import {
  SHARED_ASSET_DELIVER_EFFECT_KIND,
  canSnapshotListSharedAssets,
  canSnapshotRequestSharedAssets,
  resolveSnapshotSharedAssetIsolationMode,
  selectInitialDeliveredSharedAssets,
} from "./on-demand-delivery.js";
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

  // 4. Hub：仅目录只读，禁止 request_shared_asset，零卷。
  const hub = baseSnapshot({ name: "hub_reason", role_kind: "hub", platform_tools: ["list_shared_assets", "request_shared_asset"] });
  assert.equal(resolveSnapshotSharedAssetIsolationMode(hub, "hub_reason"), "catalog_readonly");
  assert.equal(canSnapshotListSharedAssets(hub, "hub_reason"), true);
  assert.equal(canSnapshotRequestSharedAssets(hub, "hub_reason"), false);
  assert.equal(planAttemptSharedAssetsPreparation(hub, { type: "hub_reason" }).createVolume, false);

  // 5. knowledge_isolated 与 trial_arm_asset_free：目录与按需请求全部禁用，且不暴露提示词与目录。
  for (const isolated of [
    baseSnapshot({ knowledge_assignment: { source_mode: "project_collection" } as never }),
    baseSnapshot({ knowledge_assignment: { stage: "trial" } as never }),
  ]) {
    assert.equal(canSnapshotListSharedAssets(isolated, "audit"), false);
    assert.equal(canSnapshotRequestSharedAssets(isolated, "audit"), false);
    const projection = buildSharedAssetExecutorProjection(isolated, { type: "audit" });
    assert.equal(projection.promptHint, null);
    assert.equal(projection.workspaceCatalog, null);
    assert.equal(projection.candidateCount, 0);
    assert.equal(projection.initialDeliveredCount, 0);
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
});

test("executor projection distinguishes candidate_count from initial_delivered_count honestly", () => {
  const worker = baseSnapshot();
  const projection = buildSharedAssetExecutorProjection(worker, { type: "audit" });
  assert.equal(projection.candidateCount, 2);
  assert.equal(projection.initialDeliveredCount, 0);
  assert.equal(projection.manifestSection.candidate_count, 2);
  assert.equal(projection.manifestSection.initial_delivered_count, 0);
  assert.equal(projection.manifestSection.count, 0);
  assert.equal(projection.manifestSection.access, "on_demand_readonly");
  assert.equal(projection.runtimeEvidenceFields.shared_asset_candidate_count, 2);
  assert.equal(projection.runtimeEvidenceFields.shared_asset_initial_delivered_count, 0);
  assert.equal(projection.runtimeEvidenceFields.shared_asset_count, 0);
  assert.ok(projection.promptHint);
  assert.match(projection.promptHint, /2 个共享资产候选/);
  assert.match(projection.promptHint, /已初始交付 0 个/);
  assert.match(projection.promptHint, /request_shared_asset/);
  assert.doesNotMatch(projection.promptHint, /预挂载到/);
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
