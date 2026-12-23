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

// ---------- 2. 查询筛选与 unclassified 互斥校验 + match=suggested 边界 ----------

test("查询筛选: 同维度指定值与 unclassified 同传时拒绝并给出可修正反馈，修正后仅匹配有效集合为空的条目", () => {
  // 拒绝：domains 与 unclassified=domains 互斥
  const invalid = validateAndNormalizeQueryFilter({
    domains: ["web"],
    unclassified: ["domains"],
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors[0]?.code, "unclassified_facet_conflict");
  assert.equal(invalid.errors[0]?.field, "domains");

  // 拒绝：match=suggested 未提供具体分类值
  const badSuggested = validateAndNormalizeQueryFilter({
    query: "orders",
    unclassified: ["domains"],
    match: "suggested",
  });
  assert.equal(badSuggested.ok, false);
  assert.equal(badSuggested.errors[0]?.code, "suggested_match_requires_facet_value");

  // 修正后执行查询：即使存在 suggestions.domains=["mobile"]，有效 domains 为空仍属于 unclassified=domains
  const frozen = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: [
      makeAsset({
        version_id: "ver-unknown-domain-with-sug",
        key: "orders.openapi.json",
        classification: {
          domains: [],
          kinds: ["api"],
          platforms: [],
          suggestions: { domains: ["mobile"] },
        },
      }),
      makeAsset({
        version_id: "ver-confirmed-mobile",
        key: "mobile-guide.md",
        classification: { domains: ["mobile"], kinds: ["document"], platforms: ["android"] },
      }),
    ],
  });

  const unclassifiedResult = queryFrozenSelection(frozen, {
    filter: { kinds: ["api"], unclassified: ["domains"] },
  });
  assert.equal(unclassifiedResult.ok, true);
  assert.deepEqual(
    unclassifiedResult.items.map((i) => i.version_id),
    ["ver-unknown-domain-with-sug"],
  );

  // 精确筛选 mobile 不混入仅有建议的条目；suggested 仅返回靠建议成立且与 exact 互斥的条目
  const exactMobile = queryFrozenSelection(frozen, { filter: { domains: ["mobile"], match: "exact" } });
  assert.equal(exactMobile.ok, true);
  assert.deepEqual(exactMobile.items.map((i) => i.version_id), ["ver-confirmed-mobile"]);
  assert.equal(exactMobile.counts.exact, 1);
  assert.equal(exactMobile.counts.suggested, 1);

  const suggestedMobile = queryFrozenSelection(frozen, { filter: { domains: ["mobile"], match: "suggested" } });
  assert.equal(suggestedMobile.ok, true);
  assert.deepEqual(suggestedMobile.items.map((i) => i.version_id), ["ver-unknown-domain-with-sug"]);
});

// ---------- 3. prefer 偏好归一化与中文别名映射 ----------

test("prefer 归一化: 支持中文别名且顺序无关，超长关键词与未受控值返回可修正错误", () => {
  const normA = normalizePreferences({
    domains: ["网页"],
    platforms: ["安卓", "苹果"],
    kinds: ["接口定义"],
    keywords: ["订单", "iOS", "安卓"],
  });
  assert.equal(normA.ok, true);
  assert.deepEqual(normA.preferences.domains, ["web"]);
  assert.deepEqual(normA.preferences.platforms, ["android", "ios"]);
  assert.deepEqual(normA.preferences.kinds, ["api"]);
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
        classification: { domains: ["mobile"], kinds: ["document"], platforms: ["ios"] },
      }),
      makeAsset({
        version_id: "ver-android",
        key: "m-android-sdk.md",
        classification: { domains: ["mobile"], kinds: ["document"], platforms: ["android"] },
      }),
      makeAsset({
        version_id: "ver-web",
        key: "a-web-portal.md",
        classification: { domains: ["web"], kinds: ["document"], platforms: [] },
      }),
      // 越权平台资产即使完全命中「安卓」，也严禁被别名放行
      makeAsset({
        version_id: "ver-blocked-platform",
        scope: "platform",
        project_id: null,
        key: "android-platform-secret.md",
        classification: { domains: ["mobile"], kinds: ["document"], platforms: ["android"] },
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

  const webQuery = queryFrozenSelection(frozen, { prefer: { domains: ["网页"] } });
  assert.equal(webQuery.ok, true);
  assert.equal(webQuery.items[0]?.version_id, "ver-web");
});

// ---------- 4. 第 5.4 节 5 级确定性相关性排序（含多领域不重复加分与显式最新排序） ----------

test("第 5.4 节 5 级排序: ① 必需/明确关联置顶 > ② 类型 > ③ 平台优先于领域且未知优于不匹配、多领域不重复加分 > ④ 关键词与低可靠建议 > ⑤ 稳定破平", () => {
  const candidates: FrozenCandidateAsset[] = [
    makeAsset({
      version_id: "ver-required",
      key: "z-required.bin",
      classification: { domains: ["desktop"], kinds: ["firmware"], platforms: ["windows"] },
    }),
    makeAsset({
      version_id: "ver-explicit",
      key: "z-explicit.bin",
      classification: { domains: ["desktop"], kinds: ["firmware"], platforms: ["windows"] },
    }),
    makeAsset({
      version_id: "ver-kind-platform-domain",
      key: "d-api.json",
      classification: { domains: ["mobile"], kinds: ["api"], platforms: ["android"] },
    }),
    makeAsset({
      version_id: "ver-kind-platform-unknown-domain",
      key: "e-api.json",
      classification: { domains: [], kinds: ["api"], platforms: ["android"] },
    }),
    makeAsset({
      version_id: "ver-kind-unknown-platform-mobile-domain",
      key: "b-api.json",
      classification: { domains: ["mobile"], kinds: ["api"], platforms: [] },
    }),
    makeAsset({
      version_id: "ver-kind-mismatched-platform-mobile-domain",
      key: "a-api.json",
      classification: { domains: ["mobile"], kinds: ["api"], platforms: ["ios"] },
    }),
    makeAsset({
      version_id: "ver-unknown-kind-with-keyword",
      key: "orders-notes.txt",
      summary: "订单接口补充",
      classification: { domains: [], kinds: [], platforms: [] },
    }),
    makeAsset({
      version_id: "ver-unknown-kind-with-suggestion",
      key: "misc-draft.txt",
      classification: { domains: [], kinds: [], platforms: [], suggestions: { kinds: ["api"] } },
    }),
    makeAsset({
      version_id: "ver-mismatched-kind-package",
      key: "orders-mobile.apk",
      classification: { domains: ["mobile"], kinds: ["package"], platforms: ["android"] },
    }),
  ];

  const pref = normalizePreferences({
    kinds: ["api"],
    platforms: ["android"],
    domains: ["mobile"],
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
      "ver-required",                              // ① 必需输入单独置顶
      "ver-explicit",                              // ① 明确业务关联
      "ver-kind-platform-domain",                  // ② api + ③ android + mobile
      "ver-kind-platform-unknown-domain",          // ② api + ③ android + 领域未确定
      "ver-kind-unknown-platform-mobile-domain",   // ② api + ③ 平台未确定优于平台不匹配
      "ver-kind-mismatched-platform-mobile-domain",// ② api + ③ 平台明确不匹配
      "ver-unknown-kind-with-keyword",             // ② 类型未确定 + ④ 路径关键词命中
      "ver-unknown-kind-with-suggestion",          // ② 类型未确定 + ④ 低可靠建议命中
      "ver-mismatched-kind-package",               // ② 类型明确不匹配（即使平台与领域全中）
    ],
  );
  assert.ok(ranked[0]?.reasons.includes("required_input"));
  assert.ok(ranked[1]?.reasons.includes("explicit_association"));
  assert.ok(ranked[7]?.reasons.includes("suggestion_kind_matched"));
});

test("多领域命中不重复加分 & 显式 prefer_newest 仅按冻结时间破平且绝不换版", () => {
  const prefMultiDomain = normalizePreferences({ domains: ["web", "mobile"] });
  assert.equal(prefMultiDomain.ok, true);

  const dualDomainLaterPath = makeAsset({
    version_id: "ver-dual",
    key: "b-shared-doc.md",
    classification: { domains: ["web", "mobile"], kinds: ["document"], platforms: [] },
    version_created_at: "2026-12-10T00:00:00.000Z",
  });
  const singleDomainEarlierPath = makeAsset({
    version_id: "ver-single",
    key: "a-mobile-doc.md",
    classification: { domains: ["mobile"], kinds: ["document"], platforms: [] },
    version_created_at: "2026-12-16T00:00:00.000Z",
  });

  // 两者均命中领域交集（不按命中个数重复加分），故按第 ⑤ 级规范化路径 a < b 稳定破平
  const rankedNoNewest = rankFrozenCandidates({
    candidates: [dualDomainLaterPath, singleDomainEarlierPath],
    preferences: prefMultiDomain.preferences,
  });
  assert.deepEqual(
    rankedNoNewest.map((r) => r.candidate.version_id),
    ["ver-single", "ver-dual"],
  );

  // 显式 prefer_newest 时按冻结版本创建时间降序；若 ver-dual 更晚创建则排前，但不改变其冻结版本
  const newerDual = { ...dualDomainLaterPath, version_created_at: "2026-12-18T00:00:00.000Z" };
  const prefNewest = normalizePreferences({ domains: ["web", "mobile"], prefer_newest: true });
  assert.equal(prefNewest.ok, true);
  const rankedNewest = rankFrozenCandidates({
    candidates: [singleDomainEarlierPath, newerDual],
    preferences: prefNewest.preferences,
  });
  assert.deepEqual(
    rankedNewest.map((r) => r.candidate.version_id),
    ["ver-dual", "ver-single"],
  );
  assert.equal(rankedNewest[0]?.candidate.version, 1);
});

// ---------- 5. 工程反例 06、09、16 ----------

test("工程反例 06: 双领域联合筛选去重不重复计数；任务仅要求接口定义时明确类型优先且找到未知领域接口文件", () => {
  const sharedApi = makeAsset({
    version_id: "ver-shared-api",
    key: "shared-orders.openapi.json",
    classification: { domains: ["web", "mobile"], kinds: ["api"], platforms: [] },
  });
  const unknownDomainApi = makeAsset({
    version_id: "ver-unknown-domain-api",
    key: "payments.openapi.json",
    classification: { domains: [], kinds: ["api"], platforms: [] },
  });
  const mobileApk = makeAsset({
    version_id: "ver-mobile-apk",
    key: "app-release.apk",
    classification: { domains: ["mobile"], kinds: ["package"], platforms: ["android"] },
  });

  const frozen = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: [sharedApi, unknownDomainApi, mobileApk],
  });

  // 1) 用户筛两个领域（web + mobile）：shared-orders.openapi.json 只返回一次且 total 不重复计数
  const dualFilter = queryFrozenSelection(frozen, {
    filter: { domains: ["web", "mobile"] },
  });
  assert.equal(dualFilter.ok, true);
  assert.equal(dualFilter.counts.total, 2);
  assert.deepEqual(
    dualFilter.items.map((i) => i.version_id),
    ["ver-mobile-apk", "ver-shared-api"],
  );
  // 分项计数可交叉（web=1, mobile=2），不得简单相加充当总数
  assert.equal(dualFilter.counts.facets.domains.web, 1);
  assert.equal(dualFilter.counts.facets.domains.mobile, 2);

  // 2) 任务要求接口定义并偏好移动端/安卓：未知领域接口文件仍可由类型找到，且排在无关安装包之前
  const apiTaskFilter = queryFrozenSelection(frozen, {
    filter: { kinds: ["api"] },
    prefer: { kinds: ["api"], domains: ["mobile"], platforms: ["android"] },
  });
  assert.equal(apiTaskFilter.ok, true);
  assert.deepEqual(
    apiTaskFilter.items.map((i) => i.version_id),
    ["ver-shared-api", "ver-unknown-domain-api"],
  );

  // 3) 不加硬过滤仅给偏好时：两个接口定义（含未知领域接口文件）均排在 mobile+android 安装包之前
  const apiTaskPreferOnly = queryFrozenSelection(frozen, {
    prefer: { kinds: ["api"], domains: ["mobile"], platforms: ["android"] },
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
      classification: { domains: [], kinds: ["api"], platforms: [] },
    }),
    makeAsset({
      asset_id: "asset-guide",
      version_id: "ver-guide-1",
      version: 1,
      key: "mobile-guide.md",
      sha256: sha("1"),
      version_created_at: "2026-12-12T10:00:00.000Z",
      classification: { domains: ["mobile"], kinds: ["document"], platforms: ["android"] },
    }),
  ];

  // t0 冻结作业快照
  const frozenAtT0 = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: mutableCatalog,
    shared_asset_inputs: [{ version_id: "ver-orders-3", content_sha256: sha("3") }],
  });
  const queryBeforeMutation = queryFrozenSelection(frozenAtT0, {
    prefer: { domains: ["mobile"], prefer_newest: true },
  });

  // t1 目录上传 orders v4 并更改分类为 mobile，且就地修改外部输入数组
  const catalogAtT1: FrozenCandidateAsset[] = [
    makeAsset({
      asset_id: "asset-orders",
      version_id: "ver-orders-4",
      version: 4,
      key: "orders.openapi.json",
      sha256: sha("4"),
      version_created_at: "2026-12-18T10:00:00.000Z",
      classification: { domains: ["mobile", "web"], kinds: ["api"], platforms: ["android"] },
    }),
    mutableCatalog[1]!,
  ];
  mutableCatalog.splice(0, mutableCatalog.length, ...catalogAtT1);

  // 按旧快照重试（resume-frozen）：候选版本、分类、顺序与选择修订完全固定，绝不换版到 v4
  const retryOldSnapshot = queryFrozenSelection(frozenAtT0, {
    prefer: { domains: ["mobile"], prefer_newest: true },
  });
  assert.equal(retryOldSnapshot.selection_revision, queryBeforeMutation.selection_revision);
  assert.deepEqual(
    retryOldSnapshot.items.map((i) => ({ id: i.version_id, ver: i.version, domains: i.classification.domains })),
    queryBeforeMutation.items.map((i) => ({ id: i.version_id, ver: i.version, domains: i.classification.domains })),
  );
  assert.equal(retryOldSnapshot.items[0]?.version_id, "ver-orders-3");

  // 按当前配置重跑（rerun-current）：从 t1 目录重新冻结，获得 v4、新分类与新 selection_revision
  const rerunCurrent = freezeJobSelection({
    scope: BASE_SCOPE,
    catalog_assets: catalogAtT1,
  });
  assert.notEqual(rerunCurrent.selection_revision, frozenAtT0.selection_revision);
  const rerunQuery = queryFrozenSelection(rerunCurrent, { prefer: { domains: ["mobile"] } });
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
        classification: { domains: ["mobile"], kinds: ["document"], platforms: ["android"] },
      }),
      makeAsset({
        version_id: "ver-harmony",
        key: "z-harmony-app.hap",
        classification: { domains: ["mobile"], kinds: ["package"], platforms: ["harmony"] },
      }),
      makeAsset({
        version_id: "ver-blocked-harmony",
        scope: "platform",
        project_id: null,
        key: "platform-harmony-secret.hap",
        classification: { domains: ["mobile"], kinds: ["package"], platforms: ["harmony"] },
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
        classification: { domains: [], kinds: [], platforms: [] },
      }),
      makeAsset({
        version_id: "ver-partial-one",
        key: "recon/project-a/sitemap.txt",
        origin: "agent",
        summary: "主站静态路径列表",
        classification: { domains: [], kinds: [], platforms: [] },
      }),
      makeAsset({
        version_id: "ver-android-alias",
        key: "mobile/payment-openapi.yaml",
        origin: "human",
        summary: "支付接口定义",
        classification: { domains: ["mobile"], kinds: ["api"], platforms: ["android"] },
      }),
      makeAsset({
        version_id: "ver-unrelated",
        key: "ops/backup-schedule.txt",
        origin: "agent",
        summary: "数据库归档计划",
        classification: { domains: [], kinds: [], platforms: [] },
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
