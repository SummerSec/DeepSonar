import assert from "node:assert/strict";
import test from "node:test";
import { assetPlatforms } from "@deepsonar/shared-types";
import {
  ASSET_PLATFORMS,
  MAX_PREFER_KEYWORDS,
  MAX_PREFER_KEYWORD_LENGTH,
  freezeJobSelection,
  normalizePreferences,
  queryFrozenSelection,
  rankFrozenCandidates,
  resolveJobIsolationPolicy,
  validateAndNormalizeQueryFilter,
  validateSharedAssetInputs,
  type AuthorizedAssetScope,
  type FrozenCandidateAsset,
  type SupersededAssetVersion,
} from "./selection-policy.js";

const sha = (hexChar: string) => hexChar.repeat(64);

const BASE_SCOPE: AuthorizedAssetScope = {
  project_id: "proj-1",
  platform_enabled: true,
  allowed_finding_ids: ["finding-1"],
};

function makeAsset(overrides: Partial<FrozenCandidateAsset> & { version_id: string; key: string }): FrozenCandidateAsset {
  return {
    asset_id: `asset-${overrides.version_id}`,
    version: 1,
    scope: "project",
    project_id: "proj-1",
    finding_id: null,
    sha256: sha("a"),
    bytes: 4096,
    status: "active",
    mount_path: `/workspace/.deepsonar/shared/project/${overrides.key}`,
    version_created_at: "2026-12-15T10:00:00.000Z",
    ...overrides,
  };
}

// ---------- 1. shared_asset_inputs[] 校验、去重、越权不猜测、升版冲突与可修正闭环 ----------

test("shared_asset_inputs: 同版本合并去重，同 version_id 冲突摘要拒绝", () => {
  const apiDoc = makeAsset({ version_id: "ver-api-3", version: 3, key: "orders.openapi.json", sha256: sha("1") });

  const deduped = validateSharedAssetInputs({
    inputs: [
      { version_id: "ver-api-3", content_sha256: sha("1") },
      { version_id: "ver-api-3", content_sha256: sha("1").toUpperCase() },
    ],
    scope: BASE_SCOPE,
    catalog_assets: [apiDoc],
  });
  assert.equal(deduped.ok, true);
  assert.equal(deduped.accepted.length, 1);
  assert.equal(deduped.deduplicated_count, 1);
  assert.equal(deduped.accepted[0]?.version_id, "ver-api-3");

  const conflicted = validateSharedAssetInputs({
    inputs: [
      { version_id: "ver-api-3", content_sha256: sha("1") },
      { version_id: "ver-api-3", content_sha256: sha("2") },
    ],
    scope: BASE_SCOPE,
    catalog_assets: [apiDoc],
  });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.accepted.length, 0);
  assert.equal(conflicted.errors[0]?.code, "conflicting_shared_asset_input");
  assert.equal(conflicted.errors[0]?.repairable, true);
});

test("shared_asset_inputs: 版本不在授权范围时拒绝且不猜同名、同摘要或最新版，不泄露存在性", () => {
  const authorizedSameNameAndSha = makeAsset({
    asset_id: "asset-local",
    version_id: "ver-local-2",
    version: 2,
    key: "orders.openapi.json",
    sha256: sha("9"),
  });
  const otherProjectAsset = makeAsset({
    asset_id: "asset-other-proj",
    version_id: "ver-other-proj-1",
    project_id: "proj-other",
    key: "secret.openapi.json",
    sha256: sha("8"),
  });
  const platformAsset = makeAsset({
    asset_id: "asset-platform",
    version_id: "ver-platform-1",
    scope: "platform",
    project_id: null,
    key: "platform/common.json",
    sha256: sha("7"),
  });
  const archivedAsset = makeAsset({
    asset_id: "asset-archived",
    version_id: "ver-archived-1",
    status: "archived",
    key: "legacy.json",
    sha256: sha("6"),
  });
  const unauthorizedSuperseded: SupersededAssetVersion = {
    asset_id: "asset-other-proj",
    key: "secret.openapi.json",
    scope: "project",
    project_id: "proj-other",
    finding_id: null,
    status: "active",
    selected_version_id: "ver-other-old",
    selected_version: 1,
    selected_sha256: sha("5"),
    current_version_id: "ver-other-proj-1",
    current_version: 2,
    current_sha256: sha("8"),
  };

  const result = validateSharedAssetInputs({
    inputs: [
      // 与授权资产同内容摘要但 version_id 不同：严禁按摘要猜中 ver-local-2
      { version_id: "ver-nonexistent", content_sha256: sha("9") },
      // 其他项目资产
      { version_id: "ver-other-proj-1", content_sha256: sha("8") },
      // 平台开关关闭时的平台资产
      { version_id: "ver-platform-1", content_sha256: sha("7") },
      // 已归档资产
      { version_id: "ver-archived-1", content_sha256: sha("6") },
      // 无权访问的已升版资产：不得泄露最新版本信息
      { version_id: "ver-other-old", content_sha256: sha("5") },
    ],
    scope: { project_id: "proj-1", platform_enabled: false },
    catalog_assets: [authorizedSameNameAndSha, otherProjectAsset, platformAsset, archivedAsset],
    authorized_superseded_versions: [unauthorizedSuperseded],
  });

  assert.equal(result.ok, false);
  assert.equal(result.accepted.length, 0);
  assert.equal(result.errors.length, 5);
  assert.equal(result.requires_user_confirmation, false);
  for (const err of result.errors) {
    assert.equal(err.code, "version_not_in_authorized_scope");
    assert.equal(err.superseded_detail, undefined);
    assert.equal(err.message.includes("secret.openapi.json"), false);
  }
});

test("shared_asset_inputs: 提交前升版冲突返回需用户确认的结构化错误且不静默替换（拒绝→反馈→修正→接受）", () => {
  const latestV4 = makeAsset({
    asset_id: "asset-orders",
    version_id: "ver-orders-4",
    version: 4,
    key: "orders.openapi.json",
    sha256: sha("4"),
  });
  const supersededV3: SupersededAssetVersion = {
    asset_id: "asset-orders",
    key: "orders.openapi.json",
    scope: "project",
    project_id: "proj-1",
    finding_id: null,
    status: "active",
    selected_version_id: "ver-orders-3",
    selected_version: 3,
    selected_sha256: sha("3"),
    current_version_id: "ver-orders-4",
    current_version: 4,
    current_sha256: sha("4"),
  };

  // 第 1 步：拒绝 — 提交草稿中的 v3 触发升版冲突，不静默替换成 v4
  const rejected = validateSharedAssetInputs({
    inputs: [{ version_id: "ver-orders-3", content_sha256: sha("3") }],
    scope: BASE_SCOPE,
    catalog_assets: [latestV4],
    authorized_superseded_versions: [supersededV3],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.accepted.length, 0);
  assert.equal(rejected.requires_user_confirmation, true);
  assert.equal(rejected.preserve_draft, true);
  assert.equal(rejected.errors.length, 1);
  assert.equal(rejected.errors[0]?.code, "version_superseded_requires_confirmation");
  assert.deepEqual(rejected.errors[0]?.superseded_detail, {
    asset_id: "asset-orders",
    key: "orders.openapi.json",
    selected_version_id: "ver-orders-3",
    selected_version: 3,
    current_version_id: "ver-orders-4",
    current_version: 4,
    current_sha256: sha("4"),
  });

  // 第 2 步：按反馈由用户显式确认采用 v4 后重新提交 → 接受
  const detail = rejected.errors[0]!.superseded_detail!;
  const repaired = validateSharedAssetInputs({
    inputs: [{ version_id: detail.current_version_id, content_sha256: detail.current_sha256 }],
    scope: BASE_SCOPE,
    catalog_assets: [latestV4],
    authorized_superseded_versions: [supersededV3],
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.accepted.length, 1);
  assert.equal(repaired.accepted[0]?.version_id, "ver-orders-4");
  assert.equal(repaired.accepted[0]?.version, 4);
});

test("shared_asset_inputs: 校验值不匹配返回可修正错误，修正后接受", () => {
  const apiDoc = makeAsset({ version_id: "ver-api-1", key: "api/orders.json", sha256: sha("b") });
  const rejected = validateSharedAssetInputs({
    inputs: [{ version_id: "ver-api-1", content_sha256: sha("c") }],
    scope: BASE_SCOPE,
    catalog_assets: [apiDoc],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errors[0]?.code, "content_sha256_mismatch");
  assert.equal(rejected.errors[0]?.field, "shared_asset_inputs[0].content_sha256");

  const repaired = validateSharedAssetInputs({
    inputs: [{ version_id: "ver-api-1", content_sha256: sha("b") }],
    scope: BASE_SCOPE,
    catalog_assets: [apiDoc],
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.accepted[0]?.version_id, "ver-api-1");
});

// ---------- 2. 单轨查询筛选校验 ----------

test("查询筛选: 非法 kinds/platforms 返回可修正错误，合法单轨筛选直接命中", () => {
  const invalid = validateAndNormalizeQueryFilter({
    kinds: ["unknown_kind"],
    platforms: ["symbian"],
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors[0]?.code, "invalid_filter_value");

  const frozen = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: [
      makeAsset({
        version_id: "ver-api-auto",
        key: "orders.openapi.json",
        classification: { kinds: ["api"], platforms: [], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-mobile-manual",
        key: "mobile-guide.md",
        classification: { kinds: ["document"], platforms: ["android"], source: "manual" },
      }),
    ],
  });

  const apiOnly = queryFrozenSelection(frozen, { filter: { kinds: ["api"] } });
  assert.equal(apiOnly.ok, true);
  assert.equal(apiOnly.counts.total, 1);
  assert.deepEqual(apiOnly.items.map((i) => i.version_id), ["ver-api-auto"]);

  const androidOnly = queryFrozenSelection(frozen, { filter: { platforms: ["android"] } });
  assert.equal(androidOnly.ok, true);
  assert.deepEqual(androidOnly.items.map((i) => i.version_id), ["ver-mobile-manual"]);
});

// ---------- 3. prefer 偏好归一化与中文别名映射 ----------

test("prefer 归一化: 支持中文别名且顺序无关，超长关键词与未受控值返回可修正错误", () => {
  const normA = normalizePreferences({
    platforms: ["安卓", "苹果"],
    kinds: ["接口定义"],
    roles: ["spec"],
    tags: ["web"],
    keywords: ["订单", "iOS", "安卓"],
  });
  assert.equal(normA.ok, true);
  assert.deepEqual(normA.preferences.platforms, ["android", "ios"]);
  assert.deepEqual(normA.preferences.kinds, ["api"]);
  assert.deepEqual(normA.preferences.roles, ["spec"]);
  assert.deepEqual(normA.preferences.tags, ["web"]);
  assert.equal(normA.preferences.has_preferences, true);

  // 顺序无关合并：["android", "安卓"] 与 ["安卓", "android"] 产出同一词项，不重复加分
  const order1 = normalizePreferences({ keywords: ["android", "安卓"] });
  const order2 = normalizePreferences({ keywords: ["安卓", "android"] });
  assert.equal(order1.ok, true);
  assert.equal(order2.ok, true);
  assert.equal(order1.preferences.keywords.length, 1);
  assert.deepEqual(order1.preferences.keywords[0]?.tokens, ["android", "安卓"]);
  assert.deepEqual(order2.preferences.keywords[0]?.tokens, ["android", "安卓"]);

  // 未受控取值与超限关键词拒绝并提示修正
  const bad = normalizePreferences({
    platforms: ["symbian"],
    keywords: ["x".repeat(MAX_PREFER_KEYWORD_LENGTH + 1)],
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.errors.map((e) => e.code),
    ["invalid_preference_value", "invalid_preference_keyword"],
  );

  const tooMany = normalizePreferences({
    keywords: Array.from({ length: MAX_PREFER_KEYWORDS + 1 }, (_, i) => `kw${i}`),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.errors[0]?.code, "invalid_preference_keyword");
});

test("中文别名排序: 仅服务检索排序，不扩权、不编造置信分", () => {
  const frozen = freezeJobSelection({
    scope: { project_id: "proj-1", platform_enabled: false },
    catalog_assets: [
      makeAsset({
        version_id: "ver-ios",
        key: "z-ios-sdk.md",
        classification: { kinds: ["document"], platforms: ["ios"], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-android",
        key: "m-android-sdk.md",
        classification: { kinds: ["document"], platforms: ["android"], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-web",
        key: "a-web-portal.md",
        domain_tags: ["web"],
        classification: { kinds: ["document"], platforms: [], source: "auto" },
      }),
      // 越权平台资产即使完全命中「安卓」，也严禁被别名放行
      makeAsset({
        version_id: "ver-blocked-platform",
        scope: "platform",
        project_id: null,
        key: "android-platform-secret.md",
        classification: { kinds: ["document"], platforms: ["android"], source: "auto" },
      }),
    ],
  });

  const androidQuery = queryFrozenSelection(frozen, { prefer: { keywords: ["安卓"] } });
  assert.equal(androidQuery.ok, true);
  assert.deepEqual(
    androidQuery.items.map((i) => i.version_id),
    ["ver-android", "ver-web", "ver-ios"],
  );
  assert.equal(androidQuery.items.some((i) => i.version_id === "ver-blocked-platform"), false);
  assert.equal("score" in (androidQuery.items[0] as unknown as Record<string, unknown>), false);

  const iosQuery = queryFrozenSelection(frozen, { prefer: { platforms: ["苹果"] } });
  assert.equal(iosQuery.ok, true);
  assert.equal(iosQuery.items[0]?.version_id, "ver-ios");

  const webQuery = queryFrozenSelection(frozen, { prefer: { tags: ["web"] } });
  assert.equal(webQuery.ok, true);
  assert.equal(webQuery.items[0]?.version_id, "ver-web");
});

// ---------- 4. 单轨上下文 + 热度确定性软排序 ----------

test("软排序: ① 必需/明确关联置顶 > ② 类型 > ③ 平台/角色/开放标签且未知优于不匹配 > ④ 关键词 > ⑤ 复用热度 > ⑥ 时间与路径破平", () => {
  const candidates: FrozenCandidateAsset[] = [
    makeAsset({
      version_id: "ver-required",
      key: "z-required.bin",
      classification: { kinds: ["firmware"], platforms: ["windows"], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-explicit",
      key: "z-explicit.bin",
      classification: { kinds: ["firmware"], platforms: ["windows"], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-kind-platform-tag",
      key: "d-api.json",
      domain_tags: ["mobile"],
      classification: { kinds: ["api"], platforms: ["android"], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-kind-platform-unknown-tag",
      key: "e-api.json",
      classification: { kinds: ["api"], platforms: ["android"], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-kind-unknown-platform-mobile-tag",
      key: "b-api.json",
      domain_tags: ["mobile"],
      classification: { kinds: ["api"], platforms: [], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-kind-mismatched-platform-mobile-tag",
      key: "a-api.json",
      domain_tags: ["mobile"],
      classification: { kinds: ["api"], platforms: ["ios"], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-unknown-kind-hot",
      key: "notes-hot.txt",
      reuse_heat: 10,
      classification: { kinds: [], platforms: [], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-unknown-kind-with-keyword",
      key: "orders-notes.txt",
      summary: "订单接口补充",
      classification: { kinds: [], platforms: [], source: "auto" },
    }),
    makeAsset({
      version_id: "ver-mismatched-kind-package",
      key: "orders-mobile.apk",
      domain_tags: ["mobile"],
      classification: { kinds: ["package"], platforms: ["android"], source: "auto" },
    }),
  ];

  const pref = normalizePreferences({
    kinds: ["api"],
    platforms: ["android"],
    tags: ["mobile"],
    keywords: ["orders"],
  });
  assert.equal(pref.ok, true);

  const ranked = rankFrozenCandidates({
    candidates,
    preferences: pref.preferences,
    required_version_ids: ["ver-required"],
    explicitly_associated_version_ids: ["ver-explicit"],
  });

  assert.deepEqual(
    ranked.map((r) => r.candidate.version_id),
    [
      "ver-required",
      "ver-explicit",
      "ver-kind-platform-tag",
      "ver-kind-platform-unknown-tag",
      "ver-kind-unknown-platform-mobile-tag",
      "ver-kind-mismatched-platform-mobile-tag",
      "ver-unknown-kind-with-keyword",
      "ver-unknown-kind-hot",
      "ver-mismatched-kind-package",
    ],
  );
  assert.ok(ranked[0]?.reasons.includes("required_input"));
  assert.ok(ranked[1]?.reasons.includes("explicit_association"));
  assert.ok(ranked[7]?.reasons.includes("reuse_heat_boost"));
});

test("多标签命中不重复加分 & 显式 prefer_newest 仅按冻结时间破平且绝不换版", () => {
  const prefMultiTag = normalizePreferences({ tags: ["web", "mobile"] });
  assert.equal(prefMultiTag.ok, true);

  const dualTagLaterPath = makeAsset({
    version_id: "ver-dual",
    key: "b-shared-doc.md",
    domain_tags: ["web", "mobile"],
    classification: { kinds: ["document"], platforms: [], source: "auto" },
    version_created_at: "2026-12-10T00:00:00.000Z",
  });
  const singleTagEarlierPath = makeAsset({
    version_id: "ver-single",
    key: "a-mobile-doc.md",
    domain_tags: ["mobile"],
    classification: { kinds: ["document"], platforms: [], source: "auto" },
    version_created_at: "2026-12-10T00:00:00.000Z",
  });

  const rankedNoNewest = rankFrozenCandidates({
    candidates: [dualTagLaterPath, singleTagEarlierPath],
    preferences: prefMultiTag.preferences,
  });
  assert.deepEqual(
    rankedNoNewest.map((r) => r.candidate.version_id),
    ["ver-single", "ver-dual"],
  );

  const newerDual = { ...dualTagLaterPath, version_created_at: "2026-12-18T00:00:00.000Z" };
  const prefNewest = normalizePreferences({ tags: ["web", "mobile"], prefer_newest: true });
  assert.equal(prefNewest.ok, true);
  const rankedNewest = rankFrozenCandidates({
    candidates: [singleTagEarlierPath, newerDual],
    preferences: prefNewest.preferences,
  });
  assert.deepEqual(
    rankedNewest.map((r) => r.candidate.version_id),
    ["ver-dual", "ver-single"],
  );
  assert.equal(rankedNewest[0]?.candidate.version, 1);
});

// ---------- 5. 工程反例 06、09、16 ----------

test("工程反例 06: 开放标签软匹配不硬隔离跨领域资产，并准确统计分项计数", () => {
  const sharedApi = makeAsset({
    version_id: "ver-shared-api",
    key: "shared-orders.openapi.json",
    domain_tags: ["web", "mobile"],
    classification: { kinds: ["api"], platforms: [], source: "auto" },
  });
  const unknownTagApi = makeAsset({
    version_id: "ver-unknown-domain-api",
    key: "payments.openapi.json",
    classification: { kinds: ["api"], platforms: [], source: "auto" },
  });
  const mobileApk = makeAsset({
    version_id: "ver-mobile-apk",
    key: "app-release.apk",
    domain_tags: ["mobile"],
    classification: { kinds: ["package"], platforms: ["android"], source: "auto" },
  });

  const frozen = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: [sharedApi, unknownTagApi, mobileApk],
  });

  const all = queryFrozenSelection(frozen);
  assert.equal(all.ok, true);
  assert.equal(all.counts.total, 3);
  assert.equal(all.counts.facets.domain_tags.web, 1);
  assert.equal(all.counts.facets.domain_tags.mobile, 2);

  const apiTaskFilter = queryFrozenSelection(frozen, {
    filter: { kinds: ["api"] },
    prefer: { kinds: ["api"], tags: ["mobile"], platforms: ["android"] },
  });
  assert.equal(apiTaskFilter.ok, true);
  assert.deepEqual(
    apiTaskFilter.items.map((i) => i.version_id),
    ["ver-shared-api", "ver-unknown-domain-api"],
  );

  const apiTaskPreferOnly = queryFrozenSelection(frozen, {
    prefer: { kinds: ["api"], tags: ["mobile"], platforms: ["android"] },
  });
  assert.equal(apiTaskPreferOnly.ok, true);
  assert.deepEqual(
    apiTaskPreferOnly.items.map((i) => i.version_id),
    ["ver-shared-api", "ver-unknown-domain-api", "ver-mobile-apk"],
  );
});

test("工程反例 09: 创建任务后目录升版与修改分类，按旧快照重试候选与顺序不变，仅按当前配置重跑才重选", () => {
  const mutableCatalog: FrozenCandidateAsset[] = [
    makeAsset({
      asset_id: "asset-orders",
      version_id: "ver-orders-3",
      version: 3,
      key: "orders.openapi.json",
      sha256: sha("3"),
      version_created_at: "2026-12-10T10:00:00.000Z",
      classification: { kinds: ["api"], platforms: [], source: "auto" },
    }),
    makeAsset({
      asset_id: "asset-guide",
      version_id: "ver-guide-1",
      version: 1,
      key: "mobile-guide.md",
      sha256: sha("1"),
      version_created_at: "2026-12-12T10:00:00.000Z",
      domain_tags: ["mobile"],
      classification: { kinds: ["document"], platforms: ["android"], source: "auto" },
    }),
  ];

  const frozenAtT0 = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: mutableCatalog,
    shared_asset_inputs: [{ version_id: "ver-orders-3", content_sha256: sha("3") }],
  });
  const queryBeforeMutation = queryFrozenSelection(frozenAtT0, {
    prefer: { tags: ["mobile"], prefer_newest: true },
  });

  const catalogAtT1: FrozenCandidateAsset[] = [
    makeAsset({
      asset_id: "asset-orders",
      version_id: "ver-orders-4",
      version: 4,
      key: "orders.openapi.json",
      sha256: sha("4"),
      version_created_at: "2026-12-18T10:00:00.000Z",
      domain_tags: ["mobile", "web"],
      classification: { kinds: ["api"], platforms: ["android"], source: "auto" },
    }),
    mutableCatalog[1]!,
  ];
  mutableCatalog.splice(0, mutableCatalog.length, ...catalogAtT1);

  const retryOldSnapshot = queryFrozenSelection(frozenAtT0, {
    prefer: { tags: ["mobile"], prefer_newest: true },
  });
  assert.equal(retryOldSnapshot.selection_revision, queryBeforeMutation.selection_revision);
  assert.deepEqual(
    retryOldSnapshot.items.map((i) => ({ id: i.version_id, ver: i.version, kinds: i.classification.kinds })),
    queryBeforeMutation.items.map((i) => ({ id: i.version_id, ver: i.version, kinds: i.classification.kinds })),
  );
  assert.equal(retryOldSnapshot.items[0]?.version_id, "ver-orders-3");

  const rerunCurrent = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: catalogAtT1,
  });
  assert.notEqual(rerunCurrent.selection_revision, frozenAtT0.selection_revision);
  const rerunQuery = queryFrozenSelection(rerunCurrent, { prefer: { tags: ["mobile"] } });
  assert.equal(rerunQuery.items.some((i) => i.version_id === "ver-orders-4"), true);
  assert.equal(rerunQuery.items.some((i) => i.version_id === "ver-orders-3"), false);
});

test("工程反例 16: 独立复核、知识隔离、无文件试验分支与只读目录作业严格满足零泄露与权限边界", () => {
  const independentAsset = makeAsset({
    version_id: "ver-ind-1",
    key: "evidence/independent-spec.json",
    summary: "独立第三方规范",
    independence_verified: true,
    sha256: sha("a"),
  });
  const makerIsolatedAsset = makeAsset({
    version_id: "ver-maker-secret",
    key: "maker/self-claim.md",
    summary: "maker 内部自述，独立复核严禁可见",
    independence_verified: false,
    sha256: sha("b"),
  });
  const unprovenAsset = makeAsset({
    version_id: "ver-unproven",
    key: "misc/unproven.txt",
    sha256: sha("c"),
  });
  const catalog = [independentAsset, makerIsolatedAsset, unprovenAsset];

  // A. 独立复核：仅保留独立性允许来源，被隔离来源与无法证明独立来源全量遮蔽（连同数量、搜索与显式输入）
  const reviewScope: AuthorizedAssetScope = {
    ...BASE_SCOPE,
    isolated_source_version_ids: ["ver-maker-secret"],
  };
  const reviewFrozen = freezeJobSelection({
    scope: reviewScope,
    catalog_assets: catalog,
    shared_asset_inputs: [{ version_id: "ver-maker-secret", content_sha256: sha("b") }],
    isolation_mode: "independent_review",
  });
  assert.equal(reviewFrozen.input_validation.ok, false);
  assert.equal(reviewFrozen.input_validation.errors[0]?.code, "version_not_in_authorized_scope");
  assert.deepEqual(reviewFrozen.candidates.map((c) => c.version_id), ["ver-ind-1"]);

  const reviewSearchLeaked = queryFrozenSelection(reviewFrozen, { filter: { query: "maker" } });
  assert.equal(reviewSearchLeaked.counts.total, 0);
  assert.equal(reviewSearchLeaked.items.length, 0);

  const reviewAll = queryFrozenSelection(reviewFrozen);
  assert.equal(reviewAll.counts.total, 1);
  assert.equal(reviewAll.items[0]?.version_id, "ver-ind-1");
  assert.equal("read_path" in (reviewAll.items[0] as unknown as Record<string, unknown>), false);

  // B. 知识隔离 & 无文件试验分支 & 无文件系统作业：即使工具白名单给了目录与补取工具，也一律清空
  for (const mode of ["knowledge_isolated", "trial_arm_asset_free", "system_asset_free"] as const) {
    const policy = resolveJobIsolationPolicy(mode, ["list_shared_assets", "request_shared_asset"]);
    assert.equal(policy.clear_candidates, true);
    assert.equal(policy.can_list_catalog, false);
    assert.equal(policy.can_request_assets, false);
    assert.equal(policy.expose_prompt_hint, false);

    const isolatedFrozen = freezeJobSelection({
      scope: BASE_SCOPE,
      catalog_assets: catalog,
      isolation_mode: mode,
      allowed_tools: ["list_shared_assets", "request_shared_asset"],
    });
    assert.equal(isolatedFrozen.candidates.length, 0);
    assert.equal(isolatedFrozen.initial_delivery_version_ids.length, 0);
    const isolatedQuery = queryFrozenSelection(isolatedFrozen);
    assert.equal(isolatedQuery.items.length, 0);
    assert.equal(isolatedQuery.counts.total, 0);
  }

  // C. 只读目录作业：允许 list_shared_assets，严禁补取权，严禁初始交付，严禁暴露 read_path
  const readonlyFrozen = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: [independentAsset],
    shared_asset_inputs: [{ version_id: "ver-ind-1", content_sha256: sha("a") }],
    isolation_mode: "catalog_readonly",
    allowed_tools: ["list_shared_assets", "request_shared_asset"],
  });
  assert.equal(readonlyFrozen.isolation.can_list_catalog, true);
  assert.equal(readonlyFrozen.isolation.can_request_assets, false);
  assert.equal(readonlyFrozen.initial_delivery_version_ids.length, 0);

  const readonlyQuery = queryFrozenSelection(readonlyFrozen, {
    delivered_version_ids: ["ver-ind-1"], // 即使误传入已交付列表，只读目录作业也不得暴露 read_path
  });
  assert.equal(readonlyQuery.items.length, 1);
  assert.equal(readonlyQuery.items[0]?.availability, "catalog_only");
  assert.equal("read_path" in (readonlyQuery.items[0] as unknown as Record<string, unknown>), false);

  // D. 报告作业：仅保留明确绑定来源且无运行中补取权
  const reportFrozen = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: [independentAsset, unprovenAsset],
    shared_asset_inputs: [{ version_id: "ver-ind-1", content_sha256: sha("a") }],
    isolation_mode: "report",
    allowed_tools: ["list_shared_assets", "request_shared_asset"],
  });
  assert.equal(reportFrozen.isolation.can_request_assets, false);
  assert.deepEqual(reportFrozen.candidates.map((c) => c.version_id), ["ver-ind-1"]);
  assert.deepEqual(reportFrozen.initial_delivery_version_ids, ["ver-ind-1"]);
  const reportQuery = queryFrozenSelection(reportFrozen);
  assert.equal(reportQuery.items[0]?.availability, "delivered");
  assert.equal(reportQuery.items[0]?.read_path, independentAsset.mount_path);
});

test("harmony（HarmonyOS）动态词表筛选与别名排序: 与共享词表一致且不扩权", () => {
  assert.deepEqual([...ASSET_PLATFORMS], [...assetPlatforms]);
  assert.ok(ASSET_PLATFORMS.includes("harmony"));

  const frozen = freezeJobSelection({
    scope: { project_id: "proj-1", platform_enabled: false },
    catalog_assets: [
      makeAsset({
        version_id: "ver-android",
        key: "a-android-client.md",
        classification: { kinds: ["document"], platforms: ["android"], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-harmony",
        key: "z-harmony-app.hap",
        classification: { kinds: ["package"], platforms: ["harmony"], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-blocked-harmony",
        scope: "platform",
        project_id: null,
        key: "platform-harmony-secret.hap",
        classification: { kinds: ["package"], platforms: ["harmony"], source: "auto" },
      }),
    ],
  });

  const filtered = queryFrozenSelection(frozen, { filter: { platforms: ["harmony"] } });
  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.items.map((item) => item.version_id), ["ver-harmony"]);
  assert.equal(filtered.counts.total, 1);

  for (const prefer of [
    { platforms: ["鸿蒙"] },
    { platforms: ["HarmonyOS"] },
    { keywords: ["开源鸿蒙"] },
  ]) {
    const ranked = queryFrozenSelection(frozen, { prefer });
    assert.equal(ranked.ok, true);
    assert.equal(ranked.items[0]?.version_id, "ver-harmony");
    assert.equal(ranked.items.some((item) => item.version_id === "ver-blocked-harmony"), false);
  }
});

test("#1790 filter.query 支持中英文多词分词召回、相关性排序与中文别名一致且不扩权", () => {
  const frozen = freezeJobSelection({
    scope: { project_id: "proj-1", platform_enabled: false },
    catalog_assets: [
      makeAsset({
        version_id: "ver-best-unclassified",
        key: "recon/project-a/pre-auth-gateway.json",
        origin: "agent",
        summary: "project-a 网关登录前敏感信息测绘结果",
        classification: { kinds: [], platforms: [], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-partial-one",
        key: "recon/project-a/sitemap.txt",
        origin: "agent",
        summary: "主站静态路径列表",
        classification: { kinds: [], platforms: [], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-android-alias",
        key: "mobile/payment-openapi.yaml",
        origin: "human",
        summary: "支付接口定义",
        classification: { kinds: ["api"], platforms: ["android"], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-unrelated",
        key: "ops/backup-schedule.txt",
        origin: "agent",
        summary: "数据库归档计划",
        classification: { kinds: [], platforms: [], source: "auto" },
      }),
      makeAsset({
        version_id: "ver-blocked-platform",
        scope: "platform",
        project_id: null,
        key: "recon/project-a/pre-auth-secret.json",
        summary: "越权平台资产不得因多词检索泄露",
      }),
    ],
  });

  // 1. 多词空格中英文 query 召回未分类历史 Agent 资产并按命中词数排序
  const multi = queryFrozenSelection(frozen, {
    filter: { query: "project-a pre-auth 网关 敏感信息" },
  });
  assert.equal(multi.ok, true);
  assert.deepEqual(
    multi.items.map((item) => item.version_id),
    ["ver-best-unclassified", "ver-partial-one"],
  );
  assert.ok(multi.items[0]!.reasons.includes("path_keyword_matched"));
  assert.ok(multi.items[0]!.reasons.includes("summary_keyword_matched"));
  assert.equal(multi.items.some((item) => item.version_id === "ver-blocked-platform"), false);

  // 2. 与 prefer.keywords 一致的中文别名（"安卓" -> android）+ 多词匹配
  const aliasQuery = queryFrozenSelection(frozen, {
    filter: { query: "安卓 payment openapi" },
  });
  assert.equal(aliasQuery.ok, true);
  assert.deepEqual(aliasQuery.items.map((item) => item.version_id), ["ver-android-alias"]);
});
