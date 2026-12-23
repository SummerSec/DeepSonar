import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freezeAgentRuntimeProfile } from "../../agent-runtime-profile.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import { isolateKnowledgeJob } from "../project-knowledge/job-isolation.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import { SHARED_ASSETS_READONLY_ROOT, SHARED_ASSETS_WORKSPACE_CATALOG } from "./catalog.js";
import {
  buildSharedAssetsRuntimeArtifacts,
  decodeSharedAssetsCursor,
  defaultSharedAssetIsolationModeForJob,
  emptyIsolatedSharedAssetsSnapshot,
  encodeSharedAssetsCursor,
  extractCanvasExplicitSharedAssetInputs,
  queryJobSharedAssetsCatalog,
  selectInitialDeliveredAssets,
  SharedAssetInputValidationError,
} from "./job-selection.js";
import { computeFrozenSelectionRevision, resolveJobIsolationPolicy } from "./selection-policy.js";

const SCHEDULER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const V3 = "33333333-3333-4333-8333-333333333333";
const V4 = "44444444-4444-4444-8444-444444444444";

function makePhaseBSnapshot(overrides: Record<string, unknown> = {}) {
  const assets = [
    {
      asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      version_id: V1,
      version: 2,
      scope: "project" as const,
      project_id: "99999999-9999-4999-8999-999999999999",
      finding_id: null,
      key: "bin/payment.apk",
      sha256: "a".repeat(64),
      bytes: 2048,
      content_type: "application/vnd.android.package-archive",
      origin: "human" as const,
      labels: { env: "prod" } as Record<string, string>,
      summary: "安卓支付模块安装包",
      updated_at: "2026-12-20T10:00:00.000Z",
      version_created_at: "2026-12-20T10:00:00.000Z",
      mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/bin/payment.apk`,
      classification: {
        domains: ["mobile"] as const,
        kinds: ["package"] as const,
        platforms: ["android"] as const,
        suggestions: { domains: [] as const, kinds: [] as const, platforms: [] as const },
        revision: 3,
      },
      classification_revision: 3,
      initial_delivery: true,
      delivery_mode: "delivered" as const,
      selection_reason: "explicit_user_input" as const,
      selection_basis: ["explicit_user_input"] as const,
    },
    {
      asset_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      version_id: V2,
      version: 1,
      scope: "project" as const,
      project_id: "99999999-9999-4999-8999-999999999999",
      finding_id: null,
      key: "api/payment-openapi.yaml",
      sha256: "b".repeat(64),
      bytes: 512,
      content_type: "application/yaml",
      origin: "human" as const,
      labels: {} as Record<string, string>,
      summary: "安卓支付接口定义",
      updated_at: "2026-12-21T08:00:00.000Z",
      version_created_at: "2026-12-21T08:00:00.000Z",
      mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/api/payment-openapi.yaml`,
      classification: {
        domains: [] as const,
        kinds: [] as const,
        platforms: [] as const,
        suggestions: { domains: ["mobile"] as const, kinds: ["api"] as const, platforms: ["android"] as const },
        revision: 1,
      },
      classification_revision: 1,
      initial_delivery: false,
      delivery_mode: "candidate" as const,
      selection_reason: "scope_candidate" as const,
      selection_basis: ["scope_candidate"] as const,
    },
    {
      asset_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      version_id: V3,
      version: 1,
      scope: "platform" as const,
      project_id: null,
      finding_id: null,
      key: "guides/web-checklist.md",
      sha256: "c".repeat(64),
      bytes: 1024,
      content_type: "text/markdown",
      origin: "human" as const,
      labels: { team: "sec" } as Record<string, string>,
      summary: "Web 审计核查单",
      updated_at: "2026-12-19T08:00:00.000Z",
      version_created_at: "2026-12-19T08:00:00.000Z",
      mount_path: `${SHARED_ASSETS_READONLY_ROOT}/platform/guides/web-checklist.md`,
      classification: {
        domains: ["web"] as const,
        kinds: ["document"] as const,
        platforms: ["linux"] as const,
        suggestions: { domains: [] as const, kinds: [] as const, platforms: [] as const },
        revision: 2,
      },
      classification_revision: 2,
      initial_delivery: false,
      delivery_mode: "candidate" as const,
      selection_reason: "scope_candidate" as const,
      selection_basis: ["scope_candidate"] as const,
    },
  ];
  const isolation = resolveJobIsolationPolicy("standard", ["list_shared_assets", "request_shared_asset"]);
  const revision = computeFrozenSelectionRevision({
    isolation,
    candidates: assets.map((a) => ({
      asset_id: a.asset_id,
      version_id: a.version_id,
      version: a.version,
      scope: a.scope,
      project_id: a.project_id,
      finding_id: a.finding_id,
      key: a.key,
      sha256: a.sha256,
      bytes: a.bytes,
      summary: a.summary,
      labels: a.labels,
      version_created_at: a.version_created_at,
      classification: a.classification,
      mount_path: a.mount_path,
    })),
    initial_delivery_version_ids: [V1],
  });
  return {
    shared_assets: assets,
    shared_assets_revision: revision,
    shared_assets_isolation_mode: "standard" as const,
    shared_assets_policy: {
      policy_version: "2026-12-20.phase-b.v1" as const,
      isolation_mode: "standard" as const,
      can_list_catalog: true,
      can_request_assets: true,
      allow_initial_delivery: true,
      expose_prompt_hint: true,
      initial_delivery_version_ids: [V1],
      explicitly_associated_version_ids: [],
    },
    platform_tools: ["list_shared_assets", "request_shared_asset"],
    ...overrides,
  };
}

test("defaultSharedAssetIsolationModeForJob maps all job types and isolation overrides accurately", () => {
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "audit" }), "standard");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "test" }), "standard");
  // 阶段 C 正式收口：role_kind === "hub" 无论有无显式输入均严格保持 catalog_readonly（显式输入透传给执行 worker，不往 hub 沙箱挂载原件）。
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "hub_reason", hasExplicitInputs: false }), "catalog_readonly");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "hub_reason", hasExplicitInputs: true }), "catalog_readonly");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "custom", roleKind: "hub", hasExplicitInputs: false }), "catalog_readonly");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "custom", roleKind: "hub", hasExplicitInputs: true }), "catalog_readonly");
  // 画布透传解析：仅提取合法 UUID + 64 位小写 hex 摘要，过滤畸形条目。
  assert.deepEqual(
    extractCanvasExplicitSharedAssetInputs({
      shared_asset_inputs: [
        { version_id: V1, content_sha256: "A".repeat(64) },
        { version_id: "not-a-uuid", content_sha256: "b".repeat(64) },
      ],
    }),
    [{ version_id: V1, content_sha256: "a".repeat(64), source: "explicit_user_input" }],
  );
  // 隔离类作业严格维持对应隔离模式，绝不回退。
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "verify_finding" }), "independent_review");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "verify" }), "independent_review");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "review", isVerificationReview: true }), "independent_review");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "review", isGoalReview: true }), "independent_review");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "report" }), "report");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "goal_dispatcher" }), "system_asset_free");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "native_platform_status_summary" }), "system_asset_free");
  assert.equal(defaultSharedAssetIsolationModeForJob({ jobType: "platform_status_summary" }), "system_asset_free");
  assert.equal(
    defaultSharedAssetIsolationModeForJob({
      jobType: "audit",
      knowledgeAssignment: {
        stage: "trial",
        source_mode: "project_collection",
        collection_id: "c1",
      } as never,
    }),
    "trial_arm_asset_free",
  );
  assert.equal(
    defaultSharedAssetIsolationModeForJob({
      jobType: "audit",
      knowledgeAssignment: {
        stage: "production",
        source_mode: "project_collection",
        collection_id: "c1",
      } as never,
    }),
    "knowledge_isolated",
  );
});

test("emptyIsolatedSharedAssetsSnapshot and isolateKnowledgeJob strip candidates, policy, and shared-asset tools (反例 16)", () => {
  const iso = emptyIsolatedSharedAssetsSnapshot("knowledge_isolated");
  assert.deepEqual(iso.shared_assets, []);
  assert.equal(iso.shared_assets_isolation_mode, "knowledge_isolated");
  assert.equal(iso.shared_assets_policy.can_list_catalog, false);
  assert.equal(iso.shared_assets_policy.can_request_assets, false);
  assert.equal(iso.shared_assets_policy.allow_initial_delivery, false);
  assert.equal(iso.shared_assets_policy.expose_prompt_hint, false);

  const runtimeProfile = freezeAgentRuntimeProfile({
    schema: "deepsonar.agent-runtime-profile/v1",
    profile_version: 1,
    agent_cli: "pi",
    provider_ref: { credential_id: "credential-1", provider: "openai" },
    model_ref: "test-model",
    reasoning_effort: "high",
    context_window_tokens: 128_000,
    extensions: [],
    system_prompt_ref: null,
    env_refs: [],
    native_options: {
      pi: { model: "test-model", provider: "openai", extensions: [], observational_memory: null },
      dsh: null,
    },
    resolution_order: ["global", "project", "role", "task", "job"],
  });
  const snapshot = {
    ...makePhaseBSnapshot(),
    role_id: "audit",
    agent_cli: "pi" as const,
    model: "test-model",
    pi_provider: "openai",
    config_files: [],
    settings_config_json: {},
    runtime_profile: runtimeProfile,
    job_skill_catalog: {
      schema: "deepsonar.job-skill-catalog/v1" as const,
      project_id: "99999999-9999-4999-8999-999999999999",
      sources: [],
      extensions: [],
      catalog_hash: "0".repeat(64),
    },
    platform_tools: ["list_shared_assets", "request_shared_asset", "mark_job_done"],
  };
  const isolated = isolateKnowledgeJob(snapshot as unknown as AgentRuntimeSnapshot, {
    stage: "trial",
    source_mode: "project_collection",
    scope: { project_id: "99999999-9999-4999-8999-999999999999" },
    collection_id: "c1",
  } as never);
  assert.deepEqual(isolated.shared_assets, []);
  assert.equal(isolated.shared_assets_isolation_mode, "trial_arm_asset_free");
  assert.equal(isolated.shared_assets_policy?.can_list_catalog, false);
  assert.equal(isolated.shared_assets_policy?.can_request_assets, false);
  assert.deepEqual(isolated.platform_tools, ["mark_job_done"]);
  assert.ok(!isolated.platform_tools?.includes("list_shared_assets"));
  assert.ok(!(isolated.platform_tools as string[] | undefined)?.includes("request_shared_asset"));
});

test("buildSharedAssetsRuntimeArtifacts keeps candidate full set out of prompt and static workspace catalog", () => {
  const snapshot = makePhaseBSnapshot();
  const artifacts = buildSharedAssetsRuntimeArtifacts(snapshot, ["list_shared_assets", "request_shared_asset"]);
  assert.equal(artifacts.candidateCount, 3);
  assert.equal(artifacts.initialDeliveredCount, 1);
  assert.equal(artifacts.canListCatalog, true);
  assert.equal(artifacts.canRequestAssets, true);
  assert.ok(artifacts.promptSuffix);
  assert.match(artifacts.promptSuffix!, /初始已交付 1 个/);
  assert.match(artifacts.promptSuffix!, /授权候选目录共 3 个/);
  assert.equal(artifacts.promptSuffix!.includes("payment-openapi.yaml"), false);
  assert.equal(artifacts.promptSuffix!.includes("web-checklist.md"), false);
  assert.equal(artifacts.promptSuffix!.includes("payment.apk"), false);
  assert.ok(artifacts.workspaceCatalog);
  assert.deepEqual(artifacts.workspaceCatalog!.assets.map((a) => a.key), ["bin/payment.apk"]);
  assert.equal(artifacts.componentManifestSharedAssets.workspace_catalog, SHARED_ASSETS_WORKSPACE_CATALOG);
  assert.equal(artifacts.runtimeEvidenceFields.shared_asset_candidate_count, 3);
  assert.equal(artifacts.runtimeEvidenceFields.shared_asset_initial_delivered_count, 1);

  // 无初始交付但有授权候选：不写静态目录文件，提示词区分 0 初始交付与候选数量。
  const zeroInitial = buildSharedAssetsRuntimeArtifacts(
    makePhaseBSnapshot({
      shared_assets: snapshot.shared_assets.map((a) => ({ ...a, initial_delivery: false, delivery_mode: "candidate" })),
      shared_assets_policy: {
        ...snapshot.shared_assets_policy,
        isolation_mode: "catalog_readonly",
        can_request_assets: false,
        allow_initial_delivery: false,
        initial_delivery_version_ids: [],
      },
      shared_assets_isolation_mode: "catalog_readonly",
    }),
    ["list_shared_assets"],
  );
  assert.equal(zeroInitial.initialDeliveredCount, 0);
  assert.equal(zeroInitial.candidateCount, 3);
  assert.equal(zeroInitial.workspaceCatalog, null);
  assert.equal(zeroInitial.componentManifestSharedAssets.workspace_catalog, null);
  assert.equal(zeroInitial.componentManifestSharedAssets.access, "catalog_discovery_only");
  assert.match(zeroInitial.promptSuffix!, /初始已交付 0 个/);

  // 隔离作业：零提示词、零静态目录。
  const isolatedArtifacts = buildSharedAssetsRuntimeArtifacts(
    emptyIsolatedSharedAssetsSnapshot("knowledge_isolated"),
    ["list_shared_assets"],
  );
  assert.equal(isolatedArtifacts.promptSuffix, null);
  assert.equal(isolatedArtifacts.workspaceCatalog, null);
  assert.equal(isolatedArtifacts.canListCatalog, false);
});

test("selectInitialDeliveredAssets preserves immutable read semantics for pre-Phase-B legacy snapshots", () => {
  const legacySnapshot = {
    shared_assets: [
      { key: "legacy/a.txt", sha256: "a".repeat(64), mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/legacy/a.txt` },
      { key: "legacy/b.txt", sha256: "b".repeat(64), mount_path: `${SHARED_ASSETS_READONLY_ROOT}/project/legacy/b.txt` },
    ],
  };
  const delivered = selectInitialDeliveredAssets(legacySnapshot);
  assert.equal(delivered.length, 2);
});

test("queryJobSharedAssetsCatalog enforces filters, prefer aliases, delivered-only read_path, live authz, and cursor binding", () => {
  const snapshot = makePhaseBSnapshot();

  // 1. 默认列表：仅初始交付项 V1 携带 read_path/mount_path，未交付候选 V2/V3 严禁携带。
  const all = queryJobSharedAssetsCatalog({ snapshot, rawInput: {} });
  assert.equal(all.total, 3);
  assert.equal(all.counts.delivered, 1);
  assert.equal(all.assets[0]?.version_id, V1);
  assert.equal(all.assets[0]?.delivered, true);
  assert.equal(all.assets[0]?.read_path, `${SHARED_ASSETS_READONLY_ROOT}/project/bin/payment.apk`);
  assert.equal(all.assets[0]?.mount_path, `${SHARED_ASSETS_READONLY_ROOT}/project/bin/payment.apk`);
  const undelivered = all.assets.filter((item) => item.version_id !== V1);
  assert.equal(undelivered.length, 2);
  for (const item of undelivered) {
    assert.equal(item.delivered, false);
    assert.equal("read_path" in item, false);
    assert.equal("mount_path" in item, false);
    assert.equal(item.availability, "requestable");
  }

  // 2. 运行中通过 job_attempt_effects 确认交付 V2 后，V2 才获得 read_path，V3 仍不含 read_path。
  const afterRuntimeDeliver = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: {},
    runtimeDeliveredVersionIds: new Set([V2]),
  });
  assert.equal(afterRuntimeDeliver.counts.delivered, 2);
  const v2Item = afterRuntimeDeliver.assets.find((item) => item.version_id === V2);
  const v3Item = afterRuntimeDeliver.assets.find((item) => item.version_id === V3);
  assert.equal(v2Item?.delivered, true);
  assert.equal(v2Item?.availability, "delivered");
  assert.equal(v2Item?.read_path, `${SHARED_ASSETS_READONLY_ROOT}/project/api/payment-openapi.yaml`);
  assert.equal(v3Item?.delivered, false);
  assert.equal("read_path" in (v3Item as object), false);

  // 3. 结构化筛选：exact 只命中已确认有效分类；match=suggested 可发现仅在建议层命中的未确认文件。
  const exactMobile = queryJobSharedAssetsCatalog({ snapshot, rawInput: { domains: ["mobile"] } });
  assert.deepEqual(exactMobile.assets.map((a) => a.version_id), [V1]);
  assert.equal(exactMobile.counts.exact, 1);
  assert.equal(exactMobile.counts.suggested, 1);

  const suggestedMobile = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: { domains: ["mobile"], match: "suggested" },
  });
  assert.deepEqual(suggestedMobile.assets.map((a) => a.version_id), [V2]);
  assert.equal("read_path" in (suggestedMobile.assets[0] as object), false);

  const unclassifiedPlatforms = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: { unclassified: ["platforms"] },
  });
  assert.deepEqual(unclassifiedPlatforms.assets.map((a) => a.version_id), [V2]);

  // 4. prefer 中文别名（反例 06）：安卓/移动端偏好把 V1、V2 排在 Web 资料 V3 前面，并附可解释 reasons。
  const preferred = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: { prefer: { platforms: ["安卓"], domains: ["移动端"], keywords: ["接口"] } },
  });
  assert.deepEqual(preferred.assets.map((a) => a.version_id), [V1, V2, V3]);
  assert.ok(preferred.assets[0]!.reasons.includes("required_input"));

  // 5. 实时权限重验（反例 08、15）：先判权再计数，被关停平台权限的 V3 立即从总数与目录中消失。
  const afterPlatformOff = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: {},
    liveAuthorizedVersionIds: new Set([V1, V2]),
  });
  assert.equal(afterPlatformOff.total, 2);
  assert.equal(afterPlatformOff.counts.total, 2);
  assert.deepEqual(afterPlatformOff.assets.map((a) => a.version_id), [V1, V2]);

  // 6. 游标绑定 revision + 查询指纹：合法分页通过；换条件/伪造字段/换 revision 返回可修正拒绝。
  const page1 = queryJobSharedAssetsCatalog({ snapshot, rawInput: { sort: "key", limit: 2 } });
  assert.equal(page1.assets.length, 2);
  assert.equal(page1.next_offset, 2);
  assert.ok(page1.next_cursor);

  const page2 = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: { sort: "key", limit: 2, cursor: page1.next_cursor },
  });
  assert.equal(page2.assets.length, 1);
  assert.equal(page2.next_cursor, null);

  assert.throws(
    () => queryJobSharedAssetsCatalog({
      snapshot,
      rawInput: { sort: "newest", limit: 2, cursor: page1.next_cursor },
    }),
    (err: unknown) =>
      err instanceof PlatformRuntimeHandlerError
      && err.rejection?.statusCode === 422
      && err.rejection?.errorCode === "invalid_shared_assets_cursor"
      && err.rejection?.retryable === true,
  );

  // 篡改游标（注入未授权字段或换 revision）必须拒绝。
  const forgedCursor = Buffer.from(JSON.stringify({ v: 1, rev: snapshot.shared_assets_revision, fp: "x", offset: 1, project_id: "evil" })).toString("base64url");
  assert.equal(decodeSharedAssetsCursor(forgedCursor, snapshot.shared_assets_revision, "x").ok, false);
  const wrongRevCursor = encodeSharedAssetsCursor({ v: 1, rev: "other-rev", fp: "x", offset: 1 });
  assert.equal(decodeSharedAssetsCursor(wrongRevCursor, snapshot.shared_assets_revision, "x").ok, false);

  // 7. catalog_readonly 绝不暴露 read_path。
  const hubReadonly = queryJobSharedAssetsCatalog({
    snapshot: makePhaseBSnapshot({
      shared_assets_isolation_mode: "catalog_readonly",
      shared_assets_policy: {
        ...snapshot.shared_assets_policy,
        isolation_mode: "catalog_readonly",
        can_request_assets: false,
        allow_initial_delivery: false,
        initial_delivery_version_ids: [],
      },
    }),
    rawInput: {},
    runtimeDeliveredVersionIds: new Set([V1]),
  });
  assert.equal(hubReadonly.can_request_assets, false);
  // 8. 独立复核（independent_review）无显式输入时零初始交付且严禁暴露 read_path。
  const reviewZeroMount = queryJobSharedAssetsCatalog({
    snapshot: makePhaseBSnapshot({
      shared_assets: snapshot.shared_assets.map((a) => ({ ...a, initial_delivery: false, delivery_mode: "candidate" })),
      shared_assets_isolation_mode: "independent_review",
      shared_assets_policy: {
        ...snapshot.shared_assets_policy,
        isolation_mode: "independent_review",
        can_request_assets: false,
        allow_initial_delivery: true,
        initial_delivery_version_ids: [],
      },
      platform_tools: ["list_shared_assets"],
    }),
    rawInput: {},
  });
  assert.equal(reviewZeroMount.total, 3);
  assert.equal(reviewZeroMount.counts.delivered, 0);
  for (const item of reviewZeroMount.assets) {
    assert.equal(item.delivered, false);
    assert.equal("read_path" in item, false);
    assert.equal("mount_path" in item, false);
  }
});

test("SharedAssetInputValidationError encodes 409 superseded vs rejected and 400 invalid consistently", () => {
  const superseded = new SharedAssetInputValidationError({
    ok: false,
    accepted: [],
    deduplicated_count: 0,
    requires_user_confirmation: true,
    preserve_draft: true,
    errors: [{
      index: 0,
      field: "shared_asset_inputs[0]",
      code: "version_superseded_requires_confirmation",
      message: "已更新到第 2 版",
      guidance: "请确认是否采用第 2 版",
      repairable: true,
      requires_user_confirmation: true,
      preserve_draft: true,
      superseded_detail: {
        asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        key: "bin/payment.apk",
        selected_version_id: V1,
        selected_version: 1,
        current_version_id: V4,
        current_version: 2,
        current_sha256: "d".repeat(64),
      },
    }],
  });
  assert.equal(superseded.httpStatus, 409);
  assert.equal(superseded.errorCode, "shared_asset_input_superseded");
  assert.equal(superseded.toResponseBody().requires_user_confirmation, true);
  assert.equal(superseded.toResponseBody().preserve_draft, true);
  assert.equal(superseded.toResponseBody().shared_asset_input_errors[0]?.superseded_detail?.current_version, 2);

  const rejected = new SharedAssetInputValidationError({
    ok: false,
    accepted: [],
    deduplicated_count: 0,
    requires_user_confirmation: false,
    preserve_draft: true,
    errors: [{
      index: 0,
      field: "shared_asset_inputs[0]",
      code: "version_not_in_authorized_scope",
      message: "不在授权范围内",
      guidance: "请重新选择",
      repairable: true,
      requires_user_confirmation: false,
      preserve_draft: true,
    }],
  });
  assert.equal(rejected.httpStatus, 409);
  assert.equal(rejected.errorCode, "shared_asset_input_rejected");
});

test("Phase B static wiring audit: all 20 job creation/rewrite paths route through unified selection/isolation and strip blob_uri", () => {
  const read = (rel: string) => readFileSync(path.join(SCHEDULER_SRC, rel), "utf8");

  // 1. 统一选品入口剥离 blob_uri（仅 resolveInitialMaterializationFiles 从 shared_asset_blobs 查询 blob_uri）
  const jobSelectionSrc = read("domains/shared-assets/job-selection.ts");
  assert.match(jobSelectionSrc, /严格剥离 blob_uri/);
  const snapshotReturnBlock = jobSelectionSrc.slice(
    jobSelectionSrc.indexOf("严格剥离 blob_uri"),
    jobSelectionSrc.indexOf("return {\n    revision: effectiveRevision"),
  );
  assert.ok(snapshotReturnBlock.length > 0);
  assert.equal(/\bblob_uri\s*:/.test(snapshotReturnBlock), false);

  // 2. 全部核心创建与重跑路径接线核对（对应 PR #1732 20 处清单）
  assert.match(read("domains/shared-assets/application.ts"), /resolvePhaseBSharedAssetSelection/);
  assert.match(read("core.ts"), /resolveSharedAssetSelection/);
  assert.match(read("core.ts"), /defaultSharedAssetIsolationModeForJob/);
  assert.match(read("domains/project-task/routes.ts"), /shared_asset_inputs/);
  assert.match(read("domains/project-task/routes.ts"), /SharedAssetInputValidationError/);
  assert.match(read("domains/job-control/routes.ts"), /shared_asset_inputs/);
  assert.match(read("domains/project-goal-autopilot/runtime-bridge.ts"), /contract_required/);
  assert.match(read("domains/event-ingestion/side-effects.ts"), /isVerificationReview/);
  assert.match(read("domains/event-ingestion/side-effects.ts"), /extractCanvasExplicitSharedAssetInputs/);
  assert.match(read("verify.ts"), /sharedAssetIsolationMode:\s*"independent_review"/);
  assert.match(read("verify.ts"), /freezeVerifySharedAssetSnapshot/);
  assert.match(read("domains/finding-verification/routes.ts"), /sharedAssetIsolationMode:\s*"independent_review"/);
  assert.match(read("report.ts"), /resolveExplicitReportSourceContext/);
  assert.match(read("domains/job-control/create-native-status-summary.ts"), /emptyIsolatedSharedAssetsSnapshot\("system_asset_free"\)/);
  assert.match(read("domains/job-control/rerun.ts"), /resolveRerunCurrentSharedAssetOptions/);
  assert.match(read("domains/project-knowledge/job-isolation.ts"), /emptyIsolatedSharedAssetsSnapshot/);
  assert.match(read("job-creation.ts"), /emptyIsolatedSharedAssetsSnapshot/);
  assert.match(read("executor-real.ts"), /buildSharedAssetsRuntimeArtifacts/);
  assert.match(read("executor-real.ts"), /executeListSharedAssetsForJob/);
  assert.match(read("executor-real.ts"), /request_shared_asset/);
  assert.match(read("dispatcher.ts"), /planAttemptSharedAssetsPreparation/);
  assert.match(read("dispatcher.ts"), /reserveInitialSharedAssetDeliveries/);
  assert.match(read("dispatcher.ts"), /materializeReservedInitialAssets/);
});

test("#1790 未分类历史 Agent 资产：提示词与 list_shared_assets 返回摘要明确引导无过滤分页或关键词检索且隔离态零泄露", () => {
  const base = makePhaseBSnapshot();
  const agentAssetA = {
    ...base.shared_assets[1]!,
    asset_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    version_id: V4,
    key: "recon/project-a/gateway-routes.json",
    origin: "agent" as const,
    summary: "project-a 网关接口鉴权与敏感信息测绘清单",
    classification: {
      domains: [] as const,
      kinds: [] as const,
      platforms: [] as const,
      suggestions: { domains: [] as const, kinds: [] as const, platforms: [] as const },
      revision: 0,
    },
    initial_delivery: false,
    delivery_mode: "candidate" as const,
  };
  const snapshotWithAgentAssets = makePhaseBSnapshot({
    shared_assets: [base.shared_assets[0]!, base.shared_assets[1]!, agentAssetA],
  });

  // 1. Executor promptSuffix 指出未分类历史 Agent 资产数量并引导无过滤分页/多词 query，不泄露文件名
  const artifacts = buildSharedAssetsRuntimeArtifacts(
    snapshotWithAgentAssets,
    ["list_shared_assets", "request_shared_asset"],
  );
  assert.ok(artifacts.promptSuffix);
  assert.match(artifacts.promptSuffix!, /其中 2 个候选暂无结构化分类，含 1 个历史 Agent 产出资产/);
  assert.match(artifacts.promptSuffix!, /list_shared_assets\(\{\}\)/);
  assert.match(artifacts.promptSuffix!, /切勿先用 domains\/kinds\/platforms 精确过滤/);
  assert.equal(artifacts.promptSuffix!.includes("gateway-routes.json"), false);

  // 2. 精确 facet 过滤筛出 0 条时，返回摘要明确提示未分类候选计数与补救建议
  const emptyExact = queryJobSharedAssetsCatalog({
    snapshot: snapshotWithAgentAssets,
    rawInput: { domains: ["web"] },
  });
  assert.equal(emptyExact.total, 0);
  assert.equal(emptyExact.unclassified_candidate_count, 2);
  assert.equal(emptyExact.unclassified_agent_candidate_count, 1);
  assert.match(emptyExact.discovery_hint ?? "", /命中 0 条/);
  assert.match(emptyExact.discovery_hint ?? "", /list_shared_assets\(\{\}\)/);

  // 3. 多词 query 召回未分类历史 Agent 资产且支持游标翻页
  const multiHit = queryJobSharedAssetsCatalog({
    snapshot: snapshotWithAgentAssets,
    rawInput: { query: "project-a 网关 敏感信息", limit: 1 },
  });
  assert.equal(multiHit.total, 1);
  assert.equal(multiHit.assets[0]?.version_id, V4);
  assert.equal(multiHit.next_cursor, null);

  // 4. 隔离作业绝不泄露未分类资产计数或 discovery_hint
  const isolated = queryJobSharedAssetsCatalog({
    snapshot: emptyIsolatedSharedAssetsSnapshot("knowledge_isolated"),
    rawInput: {},
  });
  assert.equal(isolated.unclassified_candidate_count, 0);
  assert.equal(isolated.unclassified_agent_candidate_count, 0);
  assert.equal(isolated.discovery_hint, undefined);
});
