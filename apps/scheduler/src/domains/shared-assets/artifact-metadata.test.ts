import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveContextDomainTags,
  normalizeSharedAssetDomainTags,
  normalizeSharedAssetLifecycle,
  normalizeSharedAssetRole,
} from "./artifact-metadata.js";
import {
  buildCompactSnapshotSharedAssets,
  computeFrozenCatalogRevision,
  hydrateSnapshotSharedAssets,
  SharedAssetFrozenCatalogUnavailableError,
} from "./frozen-catalog-store.js";
import { shouldExposeSharedAssetPromptHint } from "./on-demand-delivery.js";
import { queryJobSharedAssetsCatalog } from "./job-selection.js";
import { alignReportCandidatesInitialDelivery } from "../../report-citations.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import type { SharedAssetSelection } from "./application.js";
import { extractFrozenHubReuseCounts } from "../../hub-project-reuse-baseline.js";
import { sanitizeAgentSnapshot, sanitizeFrozenSharedAssetCatalogItems, sanitizeFrozenSharedAssetCatalogItemsStrict } from "../../transfer/sanitize.js";

function makeAsset(overrides: Partial<SharedAssetSelection> = {}): SharedAssetSelection {
  return {
    asset_id: "11111111-1111-4111-8111-111111111111",
    version_id: "22222222-2222-4222-8222-222222222222",
    version: 1,
    scope: "project",
    project_id: "33333333-3333-4333-8333-333333333333",
    finding_id: null,
    key: "scripts/check.sh",
    sha256: "a".repeat(64),
    bytes: 128,
    content_type: "text/plain",
    origin: "human",
    labels: { summary: "检查脚本" },
    mount_path: "/workspace/.deepsonar/shared/project/scripts/check.sh",
    initial_delivery: false,
    delivery_mode: "candidate",
    selection_reason: "scope_candidate",
    selection_basis: ["scope_candidate"],
    lifecycle: "project_reusable",
    source_canvas_id: null,
    artifact_role: "harness",
    domain_tags: ["web"],
    classification: {
      domains: [],
      kinds: [],
      platforms: [],
      suggestions: { domains: [], kinds: [], platforms: [] },
      revision: 0,
    },
    classification_revision: 0,
    ...overrides,
  };
}

test("normalizeSharedAssetLifecycle: Agent 画布内默认 canvas_artifact，平台资产禁止 canvas_artifact", () => {
  assert.deepEqual(
    normalizeSharedAssetLifecycle({ scope: "project", origin: "agent", canvasId: "44444444-4444-4444-8444-444444444444" }),
    { lifecycle: "canvas_artifact", sourceCanvasId: "44444444-4444-4444-8444-444444444444" },
  );
  assert.deepEqual(
    normalizeSharedAssetLifecycle({ scope: "project", origin: "agent", canvasId: null }),
    { lifecycle: "project_reusable", sourceCanvasId: null },
  );
  assert.deepEqual(
    normalizeSharedAssetLifecycle({ scope: "project", origin: "human", canvasId: "44444444-4444-4444-8444-444444444444" }),
    { lifecycle: "project_reusable", sourceCanvasId: "44444444-4444-4444-8444-444444444444" },
  );
  assert.throws(
    () => normalizeSharedAssetLifecycle({ scope: "platform", origin: "human", lifecycle: "canvas_artifact" }),
    /asset_platform_lifecycle_forbidden/,
  );
  assert.throws(
    () => normalizeSharedAssetLifecycle({ scope: "finding", origin: "agent", lifecycle: "canvas_artifact", canvasId: "44444444-4444-4444-8444-444444444444" }),
    /asset_finding_lifecycle_forbidden/,
  );
  assert.deepEqual(
    normalizeSharedAssetLifecycle({ scope: "finding", origin: "agent", canvasId: "44444444-4444-4444-8444-444444444444" }),
    { lifecycle: "project_reusable", sourceCanvasId: "44444444-4444-4444-8444-444444444444" },
  );
  assert.throws(
    () => normalizeSharedAssetLifecycle({ scope: "project", origin: "agent", lifecycle: "unknown" }),
    /invalid_asset_lifecycle/,
  );
});

test("normalizeSharedAssetRole / DomainTags / deriveContextDomainTags 规范化与去重", () => {
  assert.equal(normalizeSharedAssetRole(undefined), "other");
  assert.equal(normalizeSharedAssetRole("HARNESS"), "harness");
  assert.throws(() => normalizeSharedAssetRole("arbitrary_role"), /invalid_asset_role/);

  assert.deepEqual(normalizeSharedAssetDomainTags(["Web", "web", "android-14"]), ["web", "android-14"]);
  assert.throws(() => normalizeSharedAssetDomainTags(["bad tag with space"]), /invalid_asset_domain_tags/);
  assert.throws(
    () => normalizeSharedAssetDomainTags(Array.from({ length: 17 }, (_, i) => `tag-${i}`)),
    /invalid_asset_domain_tags/,
  );

  const derived = deriveContextDomainTags({
    explicitTags: ["auth", "Auth"],
    targetJson: {
      target_environment: { software: "OpenHarmony", version: "16.0" },
      domain_tags: ["harmony"],
      tags: ["payment", "api"],
    },
    runtimeImageKey: "deepsonar-reverse",
  });
  assert.deepEqual(derived, [
    "auth",
    "env:openharmony",
    "env:openharmony-16.0",
    "harmony",
    "payment",
    "api",
    "image:deepsonar-reverse",
  ]);

  const derivedStringEnv = deriveContextDomainTags({
    explicitTags: Array.from({ length: 18 }, (_, i) => `t-${i}`),
    targetJson: { target_environment: "linux-arm64" },
    runtimeImageKey: "deepsonar-kali-minimal",
  });
  assert.equal(derivedStringEnv.length, 16);
  assert.equal(derivedStringEnv[0], "t-0");
  assert.equal(derivedStringEnv[15], "t-15");
});

test("buildCompactSnapshotSharedAssets 仅保留显式/初始交付项并准确计算摘要", () => {
  const explicit = makeAsset({
    version_id: "22222222-2222-4222-8222-222222222201",
    initial_delivery: true,
    delivery_mode: "delivered",
    selection_reason: "explicit_user_input",
    selection_basis: ["explicit_user_input"],
    blob_uri: "blobs/should-strip",
    classification: {
      domains: ["web"],
      kinds: ["source"],
      platforms: [],
      suggestions: { domains: [], kinds: [], platforms: [] },
      revision: 1,
    },
  });
  const candidateAgent = makeAsset({
    version_id: "22222222-2222-4222-8222-222222222202",
    origin: "agent",
    initial_delivery: false,
    delivery_mode: "candidate",
    selection_reason: "scope_candidate",
    selection_basis: ["scope_candidate"],
    classification: {
      domains: [],
      kinds: [],
      platforms: [],
      suggestions: { domains: [], kinds: [], platforms: [] },
      revision: 0,
    },
  });

  const built = buildCompactSnapshotSharedAssets([explicit, candidateAgent], "rev-abc");
  assert.equal(built.catalogRef, "rev-abc");
  assert.equal(built.compactAssets.length, 1);
  assert.equal(built.compactAssets[0]?.version_id, explicit.version_id);
  assert.equal("blob_uri" in (built.compactAssets[0] as unknown as Record<string, unknown>), false);
  assert.deepEqual(built.catalogSummary, {
    total_count: 2,
    initial_delivery_count: 1,
    explicit_count: 1,
    unclassified_count: 1,
    unclassified_agent_count: 1,
  });
});

test("hydrateSnapshotSharedAssets: 外置缺失 fail-closed，历史内联只读兼容", async () => {
  const legacyAsset = makeAsset();
  const legacyDb = async () => {
    throw new Error("should not query DB for legacy inline snapshot");
  };
  const legacyResult = await hydrateSnapshotSharedAssets(
    legacyDb as never,
    "33333333-3333-4333-8333-333333333333",
    { shared_assets: [legacyAsset], shared_assets_catalog_ref: null },
  );
  assert.equal(legacyResult.length, 1);

  const missingDb = async () => [];
  await assert.rejects(
    () => hydrateSnapshotSharedAssets(
      missingDb as never,
      "33333333-3333-4333-8333-333333333333",
      { shared_assets: [], shared_assets_catalog_ref: "rev-missing" },
    ),
    (err: unknown) => err instanceof SharedAssetFrozenCatalogUnavailableError && err.selectionRevision === "rev-missing",
  );
});

test("精简快照消费者（prompt hint、hub reuse baseline）从 catalog_summary 读取完整计数", () => {
  const compactSnapshot = {
    name: "audit",
    role_kind: "role" as const,
    platform_tools: ["list_shared_assets", "request_shared_asset"] as ("list_shared_assets" | "request_shared_asset")[],
    shared_assets: [],
    shared_assets_catalog_ref: "rev-123",
    shared_assets_catalog_summary: {
      total_count: 5,
      initial_delivery_count: 0,
      explicit_count: 0,
      unclassified_count: 2,
      unclassified_agent_count: 1,
    },
    shared_assets_isolation_mode: "standard" as const,
    shared_assets_policy: {
      policy_version: "1",
      isolation_mode: "standard" as const,
      can_list_catalog: true,
      can_request_assets: true,
      allow_initial_delivery: false,
      expose_prompt_hint: true,
      initial_delivery_version_ids: [],
      explicitly_associated_version_ids: [],
    },
  };
  assert.equal(shouldExposeSharedAssetPromptHint(compactSnapshot, "audit"), true);

  const counts = extractFrozenHubReuseCounts(
    {
      ...compactSnapshot,
      role_kind: "hub",
      shared_assets_isolation_mode: "catalog_readonly",
      shared_assets_policy: {
        isolation_mode: "catalog_readonly",
        can_list_catalog: true,
        expose_prompt_hint: true,
      },
    },
    ["list_shared_assets"],
    "33333333-3333-4333-8333-333333333333",
  );
  assert.equal(counts.sharedAssetCandidateCount, 5);
  assert.equal(counts.unclassifiedSharedAssetCount, 2);
  assert.equal(counts.unclassifiedAgentSharedAssetCount, 1);
});

test("transfer sanitize 保留外置引用与摘要并严格剥离 blob_uri/labels/classification", () => {
  const items = sanitizeFrozenSharedAssetCatalogItems([
    {
      ...makeAsset(),
      blob_uri: "s3://secret-bucket/blob",
      labels: { internal: "drop-me" },
      classification: { domains: ["web"] },
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.artifact_role, "harness");
  assert.equal(items[0]?.lifecycle, "project_reusable");
  assert.deepEqual(items[0]?.domain_tags, ["web"]);
  assert.equal("blob_uri" in items[0]!, false);
  assert.equal("labels" in items[0]!, false);
  assert.equal("classification" in items[0]!, false);

  const snap = sanitizeAgentSnapshot({
    shared_assets: [],
    shared_assets_catalog_ref: "rev-x",
    shared_assets_catalog_summary: {
      total_count: 3,
      initial_delivery_count: 1,
      explicit_count: 1,
      unclassified_count: 0,
      unclassified_agent_count: 0,
      extra_field: 999,
    },
    shared_assets_catalog_resolution: "unavailable",
  });
  assert.equal(snap.shared_assets_catalog_ref, "rev-x");
  assert.equal(snap.shared_assets_catalog_resolution, "unavailable");
  assert.equal("extra_field" in (snap.shared_assets_catalog_summary as Record<string, unknown>), false);
});

test("computeFrozenCatalogRevision 对 lifecycle、source_canvas_id、artifact_role 与 domain_tags 变更生成新键", () => {
  const base = makeAsset({ lifecycle: "canvas_artifact", source_canvas_id: "canvas-text-a", artifact_role: "evidence", domain_tags: ["web"] });
  const r1 = computeFrozenCatalogRevision("base-rev", [base]);
  const rSame = computeFrozenCatalogRevision("base-rev", [{ ...base, domain_tags: ["Web", "web"] }]);
  const rPromoted = computeFrozenCatalogRevision("base-rev", [{ ...base, lifecycle: "project_reusable" }]);
  const rRole = computeFrozenCatalogRevision("base-rev", [{ ...base, artifact_role: "harness" }]);
  const rTag = computeFrozenCatalogRevision("base-rev", [{ ...base, domain_tags: ["api"] }]);
  const rExplicit = computeFrozenCatalogRevision("base-rev", [{
    ...base,
    initial_delivery: false,
    selection_reason: "explicit_user_input",
    selection_basis: ["explicit_user_input"],
  }]);
  const rDeliveryMode = computeFrozenCatalogRevision("base-rev", [{
    ...base,
    initial_delivery: false,
    delivery_mode: "delivered",
  }]);
  assert.equal(r1, rSame);
  assert.notEqual(r1, rPromoted);
  assert.notEqual(r1, rRole);
  assert.notEqual(r1, rTag);
  assert.notEqual(r1, rExplicit);
  assert.notEqual(r1, rDeliveryMode);
});

test("normalizeSharedAssetLifecycle 拒绝无来源画布的 canvas_artifact", () => {
  assert.throws(
    () => normalizeSharedAssetLifecycle({
      lifecycle: "canvas_artifact",
      scope: "project",
      origin: "human",
      canvasId: null,
    }),
    /asset_source_canvas_required/,
  );
});

test("alignReportCandidatesInitialDelivery 将预算裁剪项降回 candidate", () => {
  const kept = makeAsset({
    version_id: "22222222-2222-4222-8222-222222222211",
    initial_delivery: true,
    delivery_mode: "delivered",
  });
  const trimmed = makeAsset({
    version_id: "22222222-2222-4222-8222-222222222212",
    initial_delivery: true,
    delivery_mode: "delivered",
  });
  const { alignedCandidates, alignedVersionIds } = alignReportCandidatesInitialDelivery(
    [kept, trimmed],
    JSON.stringify({ shared_asset_sources: [{ version_id: kept.version_id }] }),
  );
  assert.deepEqual(alignedVersionIds, [kept.version_id]);
  assert.equal(alignedCandidates[0]?.initial_delivery, true);
  assert.equal(alignedCandidates[0]?.delivery_mode, "delivered");
  assert.equal(alignedCandidates[1]?.initial_delivery, false);
  assert.equal(alignedCandidates[1]?.delivery_mode, "candidate");
});

test("queryJobSharedAssetsCatalog 拒绝非法 lifecycle/role、保持未过滤统计并规范化 tags 游标指纹", () => {
  const emptyClassification = {
    domains: [],
    kinds: [],
    platforms: [],
    suggestions: { domains: [], kinds: [], platforms: [] },
    revision: 0,
  };
  const a1 = makeAsset({
    asset_id: "11111111-1111-4111-8111-111111111101",
    version_id: "22222222-2222-4222-8222-222222222201",
    key: "evidence/a1.txt",
    origin: "agent",
    lifecycle: "canvas_artifact",
    artifact_role: "evidence",
    domain_tags: ["api", "web"],
    classification: emptyClassification,
  });
  const a2 = makeAsset({
    asset_id: "11111111-1111-4111-8111-111111111102",
    version_id: "22222222-2222-4222-8222-222222222202",
    key: "config/a2.json",
    origin: "human",
    lifecycle: "project_reusable",
    artifact_role: "config",
    domain_tags: ["api", "web"],
    classification: emptyClassification,
  });
  const a3 = makeAsset({
    asset_id: "11111111-1111-4111-8111-111111111103",
    version_id: "22222222-2222-4222-8222-222222222203",
    key: "config/a3.json",
    origin: "agent",
    lifecycle: "project_reusable",
    artifact_role: "config",
    domain_tags: ["api", "web"],
    classification: emptyClassification,
  });
  const snapshot = {
    shared_assets: [a1, a2, a3],
    shared_assets_revision: "rev-filter-test",
    platform_tools: ["list_shared_assets"],
  };

  assert.throws(
    () => queryJobSharedAssetsCatalog({ snapshot, rawInput: { lifecycle: "invalid_lc" } }),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError
      && err.rejection?.statusCode === 422
      && err.rejection?.errorCode === "invalid_asset_lifecycle"
      && err.rejection?.retryable === true
      && err.rejection?.category === "model_correctable",
  );
  assert.throws(
    () => queryJobSharedAssetsCatalog({ snapshot, rawInput: { role: "patch" } }),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError
      && err.rejection?.statusCode === 422
      && err.rejection?.errorCode === "invalid_asset_role"
      && err.rejection?.retryable === true
      && err.rejection?.category === "model_correctable",
  );

  const page1 = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: { lifecycle: "project_reusable", role: "config", tags: ["Web", "api", "web"], limit: 1 },
  });
  assert.equal(page1.total, 2);
  assert.equal(page1.candidate_count, 3);
  assert.equal(page1.unclassified_candidate_count, 3);
  assert.equal(page1.unclassified_agent_candidate_count, 2);
  assert.ok(page1.discovery_hint);
  assert.ok(page1.next_cursor);

  const page2 = queryJobSharedAssetsCatalog({
    snapshot,
    rawInput: { lifecycle: "project_reusable", role: "config", tags: ["api", "web"], limit: 1, cursor: page1.next_cursor! },
  });
  assert.equal(page2.assets.length, 1);
  assert.notEqual(page2.assets[0]?.version_id, page1.assets[0]?.version_id);
});

test("sanitizeFrozenSharedAssetCatalogItemsStrict 拒绝非数组、缺损条目、缺标识与数量不符", () => {
  const ok = sanitizeFrozenSharedAssetCatalogItemsStrict([makeAsset()], 1);
  assert.equal(ok.valid, true);
  assert.equal(ok.items.length, 1);

  assert.equal(sanitizeFrozenSharedAssetCatalogItemsStrict("not-array", 1).valid, false);
  assert.equal(sanitizeFrozenSharedAssetCatalogItemsStrict([makeAsset(), "bad"], 2).valid, false);
  assert.equal(sanitizeFrozenSharedAssetCatalogItemsStrict([{ key: "no-id" }], 1).valid, false);
  assert.equal(sanitizeFrozenSharedAssetCatalogItemsStrict([makeAsset()], 2).valid, false);
});

test("OpenAPI /shared-assets/{id}/promote 声明 assets:read 要求与全部 4xx 错误体 Schema", async () => {
  const { buildOpenApiDocument } = await import("../../openapi.js");
  const doc = buildOpenApiDocument() as {
    paths: Record<string, { post?: { description?: string; responses?: Record<string, { content?: Record<string, { schema?: unknown }> }> } }>;
  };
  const promoteOp = doc.paths["/shared-assets/{id}/promote"]?.post;
  assert.ok(promoteOp);
  assert.match(promoteOp.description ?? "", /assets:read/);
  for (const status of ["400", "403", "404", "409"]) {
    assert.ok(
      promoteOp.responses?.[status]?.content?.["application/json"]?.schema,
      `promote ${status} 响应必须声明 application/json ErrorSchema`,
    );
  }
});
