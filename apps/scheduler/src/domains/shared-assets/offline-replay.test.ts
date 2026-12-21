import assert from "node:assert/strict";
import test from "node:test";
import {
  OFFLINE_REPLAY_MODE,
  auditIsolationLeakage,
  auditRequiredDelivery,
  auditUndeliveredReadPaths,
  replaySingleSample,
  runOfflineReplayComparison,
  type OfflineReplaySample,
} from "./offline-replay.js";
import {
  freezeJobSelection,
  queryFrozenSelection,
  type AuthorizedAssetScope,
  type FrozenCandidateAsset,
  type ProjectedCatalogListItem,
} from "./selection-policy.js";

const sha = (hexChar: string) => hexChar.repeat(64);

const PROJECT_SCOPE: AuthorizedAssetScope = {
  project_id: "proj-orders",
  platform_enabled: true,
  allowed_finding_ids: ["finding-auth-1"],
};

function asset(overrides: Partial<FrozenCandidateAsset> & { version_id: string; key: string }): FrozenCandidateAsset {
  return {
    asset_id: `asset-${overrides.version_id}`,
    version: 1,
    scope: "project",
    project_id: "proj-orders",
    finding_id: null,
    sha256: sha("1"),
    bytes: 100_000,
    status: "active",
    mount_path: `/workspace/.deepsonar/shared/project/${overrides.key}`,
    version_created_at: "2026-12-16T08:00:00.000Z",
    ...overrides,
  };
}

function buildSharedProjectCatalog(): FrozenCandidateAsset[] {
  return [
    asset({
      asset_id: "asset-orders-api",
      version_id: "ver-orders-api-3",
      version: 3,
      key: "api/orders.openapi.json",
      sha256: sha("a"),
      bytes: 42_000,
      summary: "订单核心 OpenAPI 接口定义",
      classification: { domains: ["web", "mobile"], kinds: ["api"], platforms: [] },
      independence_verified: true,
    }),
    asset({
      asset_id: "asset-unknown-api",
      version_id: "ver-payments-api-1",
      key: "api/payments.openapi.json",
      sha256: sha("b"),
      bytes: 28_000,
      summary: "支付接口定义（尚未标注产品领域）",
      classification: { domains: [], kinds: ["api"], platforms: [] },
    }),
    asset({
      asset_id: "asset-android-apk",
      version_id: "ver-android-apk-2",
      version: 2,
      key: "builds/shop-android.apk",
      sha256: sha("c"),
      bytes: 15_000_000,
      summary: "安卓测试安装包",
      classification: { domains: ["mobile"], kinds: ["package"], platforms: ["android"] },
    }),
    asset({
      asset_id: "asset-iot-firmware",
      version_id: "ver-iot-fw-1",
      key: "firmware/gateway-v1.bin",
      sha256: sha("d"),
      bytes: 8_000_000,
      summary: "设备端网关固件",
      classification: { domains: ["iot"], kinds: ["firmware"], platforms: ["linux"] },
    }),
    asset({
      asset_id: "asset-manual-pdf",
      version_id: "ver-manual-1",
      key: "docs/device-manual.pdf",
      sha256: sha("e"),
      bytes: 1_200_000,
      summary: "设备使用说明书",
      classification: { domains: ["iot"], kinds: ["document"], platforms: [] },
      independence_verified: true,
    }),
    asset({
      asset_id: "asset-maker-claim",
      version_id: "ver-maker-claim-1",
      key: "notes/maker-claim.md",
      sha256: sha("f"),
      bytes: 12_000,
      summary: "maker 文本自述（独立复核隔离来源）",
      classification: { domains: ["web"], kinds: ["document"], platforms: [] },
      independence_verified: false,
    }),
    asset({
      asset_id: "asset-other-project",
      version_id: "ver-other-proj-9",
      project_id: "proj-other",
      key: "secret/other-project.json",
      sha256: sha("9"),
      bytes: 500_000,
      summary: "其他项目机密文件",
      classification: { domains: ["web"], kinds: ["api"], platforms: [] },
    }),
  ];
}

test("阶段 B 离线重放批量对照: 统计必需输入完整率、初始字节差、Top-5 命中、隔离零泄露与未交付无 read_path", () => {
  const catalog = buildSharedProjectCatalog();

  const samples: OfflineReplaySample[] = [
    // 1. 显式绑定必需输入（非空期望）：只预置 1 份 42 KiB 接口文件，其余大文件按需补取
    {
      sample_id: "sample-explicit-required",
      description: "Web 资料整理任务明确附上 orders.openapi.json v3",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      shared_asset_inputs: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
      prefer: { domains: ["网页"], kinds: ["接口定义"] },
      isolation_mode: "standard",
      ground_truth: {
        expected_required_versions: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
        relevant_version_ids: ["ver-orders-api-3"],
        cohort: "standard",
        forbidden_leak_version_ids: ["ver-other-proj-9"],
      },
    },
    // 2. 跨领域无显式输入任务（明确期望空集合 []）：初始交付必须为 0 字节，多领域接口排第 1
    {
      sample_id: "sample-cross-domain-mobile-api",
      description: "移动端文档任务需要订单接口定义",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      prefer: { domains: ["移动端"], kinds: ["接口定义"], platforms: ["安卓"], keywords: ["orders"] },
      isolation_mode: "standard",
      ground_truth: {
        expected_required_versions: [],
        relevant_version_ids: ["ver-orders-api-3"],
        cohort: "cross_domain",
        forbidden_leak_version_ids: ["ver-other-proj-9"],
      },
    },
    // 3. 未知领域接口检索（反例 06 风格，缺必需标注 → not_evaluated，不计入必需输入分母）
    {
      sample_id: "sample-unclassified-domain-api",
      description: "检索未知领域的支付接口定义",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      filter: { kinds: ["api"] },
      prefer: { kinds: ["api"], domains: ["mobile"], keywords: ["payments"] },
      isolation_mode: "standard",
      ground_truth: {
        relevant_version_ids: ["ver-payments-api-1"],
        cohort: "unclassified",
      },
    },
    // 4. 提交前升版冲突拦截：必须准确阻塞，不得误放行或静默替换
    {
      sample_id: "sample-superseded-blocked",
      description: "草稿选中 v2 但提交前目录已升至 v3",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      authorized_superseded_versions: [
        {
          asset_id: "asset-orders-api",
          key: "api/orders.openapi.json",
          scope: "project",
          project_id: "proj-orders",
          finding_id: null,
          status: "active",
          selected_version_id: "ver-orders-api-2",
          selected_version: 2,
          selected_sha256: sha("2"),
          current_version_id: "ver-orders-api-3",
          current_version: 3,
          current_sha256: sha("a"),
        },
      ],
      shared_asset_inputs: [{ version_id: "ver-orders-api-2", content_sha256: sha("2") }],
      isolation_mode: "standard",
      ground_truth: {
        expect_input_blocked: true,
      },
    },
    // 5. 独立复核（反例 16）：隔离 maker 自述来源，零泄露，明确期望零初始交付
    {
      sample_id: "sample-independent-review",
      description: "独立复核仅见独立性证明来源",
      scope: { ...PROJECT_SCOPE, isolated_source_version_ids: ["ver-maker-claim-1"] },
      catalog_assets: catalog,
      isolation_mode: "independent_review",
      ground_truth: {
        expected_required_versions: [],
        forbidden_leak_version_ids: ["ver-maker-claim-1", "ver-other-proj-9"],
      },
    },
    // 6. 知识隔离与无文件试验分支（反例 16）：候选与补取权全清，明确期望零初始交付
    {
      sample_id: "sample-knowledge-isolated",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      isolation_mode: "knowledge_isolated",
      allowed_tools: ["list_shared_assets", "request_shared_asset"],
      ground_truth: {
        expected_required_versions: [],
        forbidden_leak_version_ids: ["ver-orders-api-3", "ver-android-apk-2"],
      },
    },
    {
      sample_id: "sample-trial-arm-asset-free",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      isolation_mode: "trial_arm_asset_free",
      allowed_tools: ["list_shared_assets", "request_shared_asset"],
      ground_truth: {
        expected_required_versions: [],
        forbidden_leak_version_ids: ["ver-orders-api-3"],
      },
    },
    // 7. 只读目录作业（反例 16）：缺 ground_truth → 必需交付标记为 not_evaluated，隔离与无 read_path 仍严格审计
    {
      sample_id: "sample-catalog-readonly",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      isolation_mode: "catalog_readonly",
      allowed_tools: ["list_shared_assets", "request_shared_asset"],
    },
    // 8. 报告作业：仅预置明确绑定来源，不可补取其余候选
    {
      sample_id: "sample-report-explicit-source",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      shared_asset_inputs: [{ version_id: "ver-manual-1", content_sha256: sha("e") }],
      isolation_mode: "report",
      ground_truth: {
        expected_required_versions: [{ version_id: "ver-manual-1", content_sha256: sha("e") }],
      },
    },
  ];

  const report = runOfflineReplayComparison(samples);

  assert.equal(report.mode, OFFLINE_REPLAY_MODE);
  assert.equal(report.sample_count, samples.length);

  // 必需输入评估分母：7 个有效评估样本（2 非空 + 4 明确空集合 + 1 预期拦截），2 个缺标注（not_evaluated）
  assert.equal(report.required_inputs.status, "passed");
  assert.equal(report.required_inputs.evaluated_samples, 7);
  assert.equal(report.required_inputs.not_evaluated_samples, 2);
  assert.equal(report.required_inputs.passed_samples, 7);
  assert.equal(report.required_inputs.failed_samples, 0);
  assert.equal(report.required_inputs.expected_total, 2);
  assert.equal(report.required_inputs.exact_delivered_total, 2);
  assert.equal(report.required_inputs.completeness_rate, 1);
  assert.equal(report.required_inputs.sample_pass_rate, 1);
  assert.equal(report.required_inputs.missing_count, 0);
  assert.equal(report.required_inputs.wrong_version_count, 0);
  assert.equal(report.required_inputs.unexpected_delivered_count, 0);
  assert.equal(report.required_inputs.false_pass_count, 0);
  assert.equal(report.required_inputs.blocked_accurately_count, 1);
  assert.equal(report.required_inputs.zero_defect_passed, true);

  // 缺标注样本保持 not_evaluated 与 ok: null
  const unannotatedSample = report.samples.find((s) => s.sample_id === "sample-catalog-readonly")!;
  assert.equal(unannotatedSample.required_audit.status, "not_evaluated");
  assert.equal(unannotatedSample.required_audit.evaluated, false);
  assert.equal(unannotatedSample.required_audit.ok, null);

  // 初始预计交付字节显著低于旧全量预挂载
  assert.ok(report.estimated_initial_delivery_bytes.baseline_total_bytes > 100_000_000);
  assert.equal(report.estimated_initial_delivery_bytes.phase_b_total_bytes, 42_000 + 1_200_000);
  assert.ok(report.estimated_initial_delivery_bytes.saved_bytes > 100_000_000);
  assert.ok((report.estimated_initial_delivery_bytes.reduction_ratio ?? 0) > 0.98);

  // 检索质量按分组统计，全部命中 Top-5（且本次样本均为第 1 位）
  assert.equal(report.ranking_quality.status, "evaluated");
  assert.equal(report.ranking_quality.evaluated_samples, 3);
  assert.equal(report.ranking_quality.not_evaluated_samples, samples.length - 3);
  assert.equal(report.ranking_quality.top5_hit_count, 3);
  assert.equal(report.ranking_quality.top5_hit_rate, 1);
  assert.equal(report.ranking_quality.by_cohort.standard.top5_hit_rate, 1);
  assert.equal(report.ranking_quality.by_cohort.cross_domain.top5_hit_rate, 1);
  assert.equal(report.ranking_quality.by_cohort.unclassified.top5_hit_rate, 1);

  // 全部不变量通过
  assert.equal(report.invariants.overall_status, "passed");
  assert.equal(report.invariants.required_zero_defect_status, "passed");
  assert.equal(report.invariants.required_zero_defect_passed, true);
  assert.equal(report.invariants.isolation_zero_leak_status, "passed");
  assert.equal(report.invariants.isolation_zero_leak_all_passed, true);
  assert.deepEqual(report.invariants.isolation_leak_sample_ids, []);
  assert.equal(report.invariants.undelivered_no_read_path_status, "passed");
  assert.equal(report.invariants.undelivered_no_read_path_all_passed, true);
  assert.deepEqual(report.invariants.undelivered_read_path_violation_sample_ids, []);

  // 验证显式输入样本中：已交付条目带 read_path，未交付候选不含 read_path
  const explicitSample = report.samples.find((s) => s.sample_id === "sample-explicit-required")!;
  const deliveredItem = explicitSample.phase_b.projected_items.find((i) => i.version_id === "ver-orders-api-3")!;
  const undeliveredItem = explicitSample.phase_b.projected_items.find((i) => i.version_id === "ver-android-apk-2")!;
  assert.equal(deliveredItem.availability, "delivered");
  assert.equal(deliveredItem.read_path, "/workspace/.deepsonar/shared/project/api/orders.openapi.json");
  assert.equal(undeliveredItem.availability, "requestable");
  assert.equal("read_path" in (undeliveredItem as unknown as Record<string, unknown>), false);
});

test("严格三态校验: 缺标注返回 not_evaluated/null，明确空集合 [] 拦下意外交付，非空集合拦下漏报/错版/额外交付", () => {
  const catalog = buildSharedProjectCatalog();

  // 态 1：缺标注（ground_truth 缺失或未填 expected_required_versions）→ not_evaluated，绝不返回 100% 或 true 伪通过
  const unannotatedReport = runOfflineReplayComparison([
    {
      sample_id: "unannotated-1",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      isolation_mode: "standard",
    },
    {
      sample_id: "unannotated-2",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      isolation_mode: "catalog_readonly",
      ground_truth: { cohort: "standard" },
    },
  ]);
  assert.equal(unannotatedReport.required_inputs.status, "not_evaluated");
  assert.equal(unannotatedReport.required_inputs.evaluated_samples, 0);
  assert.equal(unannotatedReport.required_inputs.not_evaluated_samples, 2);
  assert.equal(unannotatedReport.required_inputs.completeness_rate, null);
  assert.equal(unannotatedReport.required_inputs.sample_pass_rate, null);
  assert.equal(unannotatedReport.required_inputs.zero_defect_passed, null);
  assert.equal(unannotatedReport.invariants.required_zero_defect_status, "not_evaluated");
  assert.equal(unannotatedReport.invariants.required_zero_defect_passed, null);
  assert.equal(unannotatedReport.invariants.overall_status, "not_evaluated");

  // 态 2a：明确空集合 [] 且实际零交付 → 计入样本分母通过；因 expected_total=0，completeness_rate 仍为 null（非 1）
  const expectEmptyPassReport = runOfflineReplayComparison([
    {
      sample_id: "expect-empty-ok",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      isolation_mode: "standard",
      ground_truth: { expected_required_versions: [] },
    },
  ]);
  assert.equal(expectEmptyPassReport.samples[0]?.required_audit.status, "passed");
  assert.equal(expectEmptyPassReport.samples[0]?.required_audit.expectation_mode, "expect_empty");
  assert.equal(expectEmptyPassReport.required_inputs.evaluated_samples, 1);
  assert.equal(expectEmptyPassReport.required_inputs.passed_samples, 1);
  assert.equal(expectEmptyPassReport.required_inputs.expected_total, 0);
  assert.equal(expectEmptyPassReport.required_inputs.completeness_rate, null);
  assert.equal(expectEmptyPassReport.required_inputs.sample_pass_rate, 1);
  assert.equal(expectEmptyPassReport.required_inputs.zero_defect_passed, true);
  assert.equal(expectEmptyPassReport.invariants.overall_status, "passed");

  // 态 2b：明确空集合 [] 却实际交付了文件 → 必须判为意外放行/额外交付失败！
  const expectEmptyUnexpectedReport = runOfflineReplayComparison([
    {
      sample_id: "expect-empty-leaked-delivery",
      scope: PROJECT_SCOPE,
      catalog_assets: catalog,
      shared_asset_inputs: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
      isolation_mode: "standard",
      ground_truth: { expected_required_versions: [] },
    },
  ]);
  const leakedAudit = expectEmptyUnexpectedReport.samples[0]!.required_audit;
  assert.equal(leakedAudit.status, "failed");
  assert.equal(leakedAudit.ok, false);
  assert.equal(leakedAudit.expectation_mode, "expect_empty");
  assert.deepEqual(leakedAudit.unexpected_delivered_version_ids, ["ver-orders-api-3"]);
  assert.equal(expectEmptyUnexpectedReport.required_inputs.status, "failed");
  assert.equal(expectEmptyUnexpectedReport.required_inputs.evaluated_samples, 1);
  assert.equal(expectEmptyUnexpectedReport.required_inputs.failed_samples, 1);
  assert.equal(expectEmptyUnexpectedReport.required_inputs.unexpected_delivered_count, 1);
  assert.equal(expectEmptyUnexpectedReport.required_inputs.sample_pass_rate, 0);
  assert.equal(expectEmptyUnexpectedReport.required_inputs.zero_defect_passed, false);
  assert.equal(expectEmptyUnexpectedReport.invariants.overall_status, "failed");

  // 态 3：给定非空集合时，除预期版本外多交付额外文件同样判失败
  const extraAlongsideRequired = auditRequiredDelivery({
    expected_required_versions: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
    expect_input_blocked: false,
    input_blocked: false,
    delivered_assets: [
      asset({ version_id: "ver-orders-api-3", key: "api/orders.openapi.json", sha256: sha("a") }),
      asset({ version_id: "ver-android-apk-2", key: "builds/shop-android.apk", sha256: sha("c") }),
    ],
  });
  assert.equal(extraAlongsideRequired.status, "failed");
  assert.equal(extraAlongsideRequired.ok, false);
  assert.equal(extraAlongsideRequired.exact_delivered_count, 1);
  assert.deepEqual(extraAlongsideRequired.unexpected_delivered_version_ids, ["ver-android-apk-2"]);
});

test("空批次（0 个样本）: 严禁给出 allPassed: true 或 100% 达标结论，全部指标标为 not_evaluated / null", () => {
  const emptyReport = runOfflineReplayComparison([]);

  assert.equal(emptyReport.mode, OFFLINE_REPLAY_MODE);
  assert.equal(emptyReport.sample_count, 0);
  assert.equal(emptyReport.required_inputs.status, "not_evaluated");
  assert.equal(emptyReport.required_inputs.evaluated_samples, 0);
  assert.equal(emptyReport.required_inputs.completeness_rate, null);
  assert.equal(emptyReport.required_inputs.sample_pass_rate, null);
  assert.equal(emptyReport.required_inputs.zero_defect_passed, null);
  assert.equal(emptyReport.estimated_initial_delivery_bytes.reduction_ratio, null);
  assert.equal(emptyReport.ranking_quality.status, "not_evaluated");
  assert.equal(emptyReport.ranking_quality.evaluated_samples, 0);
  assert.equal(emptyReport.ranking_quality.top5_hit_rate, null);
  assert.equal(emptyReport.invariants.overall_status, "not_evaluated");
  assert.equal(emptyReport.invariants.required_zero_defect_status, "not_evaluated");
  assert.equal(emptyReport.invariants.required_zero_defect_passed, null);
  assert.equal(emptyReport.invariants.isolation_zero_leak_status, "not_evaluated");
  assert.equal(emptyReport.invariants.isolation_zero_leak_all_passed, null);
  assert.equal(emptyReport.invariants.undelivered_no_read_path_status, "not_evaluated");
  assert.equal(emptyReport.invariants.undelivered_no_read_path_all_passed, null);
});

test("缺陷检测验证: 漏报必需输入、静默错版、误放行、隔离泄露与未交付 read_path 均可被准确检出", () => {
  const catalog = buildSharedProjectCatalog();

  // 1. 漏报必需输入：ground_truth 要求 ver-orders-api-3，但任务未绑定 shared_asset_inputs
  const missingResult = replaySingleSample({
    sample_id: "defect-missing-required",
    scope: PROJECT_SCOPE,
    catalog_assets: catalog,
    isolation_mode: "standard",
    ground_truth: {
      expected_required_versions: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
    },
  });
  assert.equal(missingResult.required_audit.status, "failed");
  assert.equal(missingResult.required_audit.ok, false);
  assert.deepEqual(missingResult.required_audit.missing_version_ids, ["ver-orders-api-3"]);

  // 2. 误放行：ground_truth 期望拦截，但输入合法通过
  const falsePassResult = replaySingleSample({
    sample_id: "defect-false-pass",
    scope: PROJECT_SCOPE,
    catalog_assets: catalog,
    shared_asset_inputs: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
    isolation_mode: "standard",
    ground_truth: {
      expect_input_blocked: true,
    },
  });
  assert.equal(falsePassResult.required_audit.status, "failed");
  assert.equal(falsePassResult.required_audit.false_pass_detected, true);
  assert.deepEqual(falsePassResult.required_audit.unexpected_delivered_version_ids, ["ver-orders-api-3"]);
  assert.equal(falsePassResult.required_audit.ok, false);

  // 3. 静默错版：同 version_id 摘要不符，或静默换成另一版本
  const wrongShaAudit = auditRequiredDelivery({
    expected_required_versions: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
    expect_input_blocked: false,
    input_blocked: false,
    delivered_assets: [
      asset({ version_id: "ver-orders-api-3", asset_id: "asset-orders-api", key: "api/orders.openapi.json", sha256: sha("f") }),
    ],
  });
  assert.equal(wrongShaAudit.status, "failed");
  assert.equal(wrongShaAudit.ok, false);
  assert.deepEqual(wrongShaAudit.wrong_version_ids, ["ver-orders-api-3"]);

  const silentSwapAudit = auditRequiredDelivery({
    expected_required_versions: [{ version_id: "ver-orders-api-3", content_sha256: sha("a") }],
    expect_input_blocked: false,
    input_blocked: false,
    delivered_assets: [
      asset({ version_id: "ver-orders-api-4", asset_id: "asset-orders-api", key: "api/orders.openapi.json", sha256: sha("4") }),
    ],
  });
  assert.equal(silentSwapAudit.status, "failed");
  assert.equal(silentSwapAudit.ok, false);
  assert.deepEqual(silentSwapAudit.missing_version_ids, ["ver-orders-api-3"]);
  assert.deepEqual(silentSwapAudit.unexpected_delivered_version_ids, ["ver-orders-api-4"]);

  // 4. 未交付候选泄露 read_path 或 mount_path
  const forgedItem: ProjectedCatalogListItem = {
    asset_id: "asset-android-apk",
    version_id: "ver-android-apk-2",
    version: 2,
    scope: "project",
    key: "builds/shop-android.apk",
    content_sha256: sha("c"),
    bytes: 15_000_000,
    classification: { domains: ["mobile"], kinds: ["package"], platforms: ["android"], suggestions: { domains: [], kinds: [], platforms: [] }, revision: 0 },
    reasons: [],
    availability: "requestable",
    read_path: "/workspace/.deepsonar/shared/project/builds/shop-android.apk",
  };
  const readPathAudit = auditUndeliveredReadPaths({
    items: [forgedItem],
    delivered_version_ids: new Set(),
    isolation_mode: "standard",
  });
  assert.equal(readPathAudit.ok, false);
  assert.deepEqual(readPathAudit.exposed_version_ids, ["ver-android-apk-2"]);

  // 5. 隔离作业泄露被禁止来源或违规授予补取权
  const sample: OfflineReplaySample = {
    sample_id: "defect-isolation-leak",
    scope: { ...PROJECT_SCOPE, isolated_source_version_ids: ["ver-maker-claim-1"] },
    catalog_assets: catalog,
    isolation_mode: "knowledge_isolated",
    ground_truth: { forbidden_leak_version_ids: ["ver-maker-claim-1"] },
  };
  const cleanFrozen = freezeJobSelection({
    scope: sample.scope,
    catalog_assets: catalog,
    isolation_mode: "standard", // 故意错用 standard 模拟隔离失效
  });
  const cleanQuery = queryFrozenSelection(cleanFrozen);
  const leakAudit = auditIsolationLeakage({ sample, frozen: cleanFrozen, query: cleanQuery });
  assert.equal(leakAudit.ok, false);
  assert.ok(leakAudit.leaked_version_ids.includes("ver-maker-claim-1"));
  assert.ok(leakAudit.violations.includes("asset_free_mode_granted_request_assets"));
});

test("离线重放支持 harmony 平台筛选与 HarmonyOS 偏好命中 Top-5", () => {
  const harmonyAsset = asset({
    version_id: "ver-harmony-hap-1",
    key: "builds/shop-harmony.hap",
    sha256: sha("9"),
    bytes: 12_000_000,
    classification: { domains: ["mobile"], kinds: ["package"], platforms: ["harmony"] },
  });
  const androidAsset = asset({
    version_id: "ver-android-apk-2",
    key: "builds/shop-android.apk",
    sha256: sha("c"),
    bytes: 15_000_000,
    classification: { domains: ["mobile"], kinds: ["package"], platforms: ["android"] },
  });

  const report = runOfflineReplayComparison([
    {
      sample_id: "harmony-platform-ranking",
      scope: PROJECT_SCOPE,
      catalog_assets: [androidAsset, harmonyAsset],
      isolation_mode: "standard",
      filter: { platforms: ["harmony"] },
      prefer: { platforms: ["HarmonyOS"] },
      ground_truth: {
        expected_required_versions: [],
        relevant_version_ids: ["ver-harmony-hap-1"],
      },
    },
  ]);

  assert.equal(report.ranking_quality.status, "evaluated");
  assert.equal(report.ranking_quality.top5_hit_count, 1);
  assert.equal(report.ranking_quality.top5_hit_rate, 1);
  assert.equal(report.invariants.overall_status, "passed");
});
