/**
 * 共享资产分类与按需获取提案（#1668）阶段 B 只读离线重放对照器。
 *
 * 重要声明（提案第 9 节硬约束）：
 * - 本模块【仅用于阶段 B 离线验证】，严禁作为生产双轨运行逻辑接入线上调度或执行路径。
 * - 所有统计均为基于冻结候选全集与阶段 B 纯策略计算的「预计初始交付字节」离线对照，
 *   不替代真实运行时传输测量，也不替代独立人工标注的留出集质量评测。
 * - 严格区分三态：缺标注（not_evaluated）、明确空集合（[]，期望零初始交付）与非空集合；
 *   空批次或零有效分母时返回 null / not_evaluated，严禁输出 100% 或 true 伪通过。
 */

import {
  freezeJobSelection,
  isAssetAllowedByIndependence,
  isAssetInAuthorizedScope,
  queryFrozenSelection,
  resolveJobIsolationPolicy,
  type AuthorizedAssetScope,
  type FrozenCandidateAsset,
  type FrozenJobSelection,
  type FrozenSelectionQueryResult,
  type JobIsolationMode,
  type ProjectedCatalogListItem,
  type SharedAssetInputRef,
  type SharedAssetPreferenceInput,
  type SharedAssetQueryFilter,
  type SupersededAssetVersion,
} from "./selection-policy.js";

export const OFFLINE_REPLAY_MODE = "phase_b_offline_replay_only" as const;

export type ReplayCohort = "standard" | "cross_domain" | "unclassified";
export type EvaluationStatus = "passed" | "failed" | "not_evaluated";

export interface OfflineReplayGroundTruth {
  /**
   * 预期必须完整交付的精确版本（version_id + content_sha256）：
   * - `undefined`（且未设置 `expect_input_blocked: true`）：缺标注，标记为 `not_evaluated`，不计入分母。
   * - `[]`：明确期望零初始交付，计入分母；若实际交付任何文件即判失败。
   * - 非空数组：按精确 `version_id` + `content_sha256` 校验，漏报、错版或额外交付均判失败。
   */
  readonly expected_required_versions?: readonly SharedAssetInputRef[];
  /** 预期本次输入必须被准确拦截（如越权/错版/升版冲突）；若放行或仍有交付则判失败。 */
  readonly expect_input_blocked?: boolean;
  /** 独立标注的相关候选 version_id（仅用于离线计算 Top-5 命中位置，绝不输入排序器）。 */
  readonly relevant_version_ids?: readonly string[];
  /** 样本分组，便于按提案第 10.2 节分开统计跨领域与未分类资料检索质量。 */
  readonly cohort?: ReplayCohort;
  /** 预期必须被隔离、绝不得出现在目录条目、数量或初始交付中的 version_id。 */
  readonly forbidden_leak_version_ids?: readonly string[];
}

export interface OfflineReplaySample {
  readonly sample_id: string;
  readonly description?: string;
  readonly scope: AuthorizedAssetScope;
  readonly catalog_assets: readonly FrozenCandidateAsset[];
  readonly authorized_superseded_versions?: readonly SupersededAssetVersion[];
  readonly shared_asset_inputs?: readonly SharedAssetInputRef[];
  readonly explicitly_associated_version_ids?: readonly string[];
  readonly filter?: SharedAssetQueryFilter;
  readonly prefer?: SharedAssetPreferenceInput;
  readonly isolation_mode: JobIsolationMode;
  readonly allowed_tools?: readonly string[];
  readonly ground_truth?: OfflineReplayGroundTruth;
}

export interface RequiredDeliveryAudit {
  readonly status: EvaluationStatus;
  readonly evaluated: boolean;
  readonly expectation_mode: "not_evaluated" | "expect_empty" | "expect_versions" | "expect_blocked";
  readonly expected_count: number;
  readonly exact_delivered_count: number;
  readonly missing_version_ids: readonly string[];
  readonly wrong_version_ids: readonly string[];
  /** 预期零交付、预期拦截或给定非空预期集合之外出现的额外/意外交付版本。 */
  readonly unexpected_delivered_version_ids: readonly string[];
  readonly false_pass_detected: boolean;
  readonly blocked_accurately: boolean;
  /** 缺标注时为 null，绝不返回 true 伪通过。 */
  readonly ok: boolean | null;
}

export interface IsolationLeakAudit {
  readonly ok: boolean;
  readonly leaked_version_ids: readonly string[];
  readonly violations: readonly string[];
}

export interface UndeliveredReadPathAudit {
  readonly ok: boolean;
  readonly exposed_version_ids: readonly string[];
}

export interface OfflineReplaySampleResult {
  readonly sample_id: string;
  readonly description?: string;
  readonly isolation_mode: JobIsolationMode;
  readonly cohort: ReplayCohort;
  readonly baseline_premount: {
    readonly asset_count: number;
    readonly estimated_bytes: number;
    readonly version_ids: readonly string[];
  };
  readonly phase_b: {
    readonly selection_revision: string;
    readonly candidate_count: number;
    readonly visible_count: number;
    readonly suppressed_count: number;
    readonly initial_delivery_count: number;
    readonly estimated_initial_bytes: number;
    readonly initial_delivery_version_ids: readonly string[];
    readonly can_list_catalog: boolean;
    readonly can_request_assets: boolean;
    readonly expose_prompt_hint: boolean;
    readonly input_blocked: boolean;
    readonly input_error_codes: readonly string[];
    readonly query_ok: boolean;
    readonly query_error_codes: readonly string[];
    readonly ranked_version_ids: readonly string[];
    readonly projected_items: readonly ProjectedCatalogListItem[];
  };
  readonly byte_delta: {
    readonly saved_initial_bytes: number;
    /** 基线预计字节为 0（无有效分母）时返回 null。 */
    readonly reduction_ratio: number | null;
  };
  readonly required_audit: RequiredDeliveryAudit;
  readonly ranking_audit: {
    readonly evaluated: boolean;
    readonly first_relevant_rank: number | null;
    readonly top5_hit: boolean | null;
    readonly relevant_ranks: readonly { readonly version_id: string; readonly rank: number | null }[];
  };
  readonly isolation_audit: IsolationLeakAudit;
  readonly undelivered_read_path_audit: UndeliveredReadPathAudit;
}

export interface CohortRankingSummary {
  readonly evaluated_samples: number;
  readonly top5_hit_count: number;
  readonly top5_hit_rate: number | null;
}

export interface OfflineReplayReport {
  /** 显式标注本报告仅属阶段 B 离线对照，不得用于生产双轨逻辑。 */
  readonly mode: typeof OFFLINE_REPLAY_MODE;
  readonly sample_count: number;
  readonly required_inputs: {
    readonly status: EvaluationStatus;
    readonly evaluated_samples: number;
    readonly not_evaluated_samples: number;
    readonly passed_samples: number;
    readonly failed_samples: number;
    readonly expected_total: number;
    readonly exact_delivered_total: number;
    /** 仅在 expected_total > 0 时计算；分母为 0 时返回 null，绝不返回 1 伪通过。 */
    readonly completeness_rate: number | null;
    /** 仅在 evaluated_samples > 0 时计算（涵盖明确空集合与拦截样本）；分母为 0 时返回 null。 */
    readonly sample_pass_rate: number | null;
    readonly missing_count: number;
    readonly wrong_version_count: number;
    readonly unexpected_delivered_count: number;
    readonly false_pass_count: number;
    readonly blocked_accurately_count: number;
    /** 无有效评估样本时为 null，绝不返回 true 伪通过。 */
    readonly zero_defect_passed: boolean | null;
  };
  readonly estimated_initial_delivery_bytes: {
    readonly baseline_total_bytes: number;
    readonly phase_b_total_bytes: number;
    readonly saved_bytes: number;
    /** 基线总字节为 0（空批次或全零基线）时返回 null。 */
    readonly reduction_ratio: number | null;
  };
  readonly ranking_quality: {
    readonly status: "evaluated" | "not_evaluated";
    readonly evaluated_samples: number;
    readonly not_evaluated_samples: number;
    readonly top5_hit_count: number;
    readonly top5_hit_rate: number | null;
    readonly by_cohort: Readonly<Record<ReplayCohort, CohortRankingSummary>>;
  };
  readonly invariants: {
    readonly overall_status: EvaluationStatus;
    readonly required_zero_defect_status: EvaluationStatus;
    readonly required_zero_defect_passed: boolean | null;
    readonly isolation_zero_leak_status: EvaluationStatus;
    readonly isolation_zero_leak_all_passed: boolean | null;
    readonly isolation_leak_sample_ids: readonly string[];
    readonly undelivered_no_read_path_status: EvaluationStatus;
    readonly undelivered_no_read_path_all_passed: boolean | null;
    readonly undelivered_read_path_violation_sample_ids: readonly string[];
  };
  readonly samples: readonly OfflineReplaySampleResult[];
}

function uniqueByVersionId(assets: readonly FrozenCandidateAsset[]): FrozenCandidateAsset[] {
  const seen = new Set<string>();
  const out: FrozenCandidateAsset[] = [];
  for (const asset of assets) {
    if (seen.has(asset.version_id)) continue;
    seen.add(asset.version_id);
    out.push(asset);
  }
  return out;
}

function sumUniqueBytes(assets: readonly FrozenCandidateAsset[]): number {
  let total = 0;
  for (const asset of uniqueByVersionId(assets)) {
    total += Math.max(0, asset.bytes);
  }
  return total;
}

/** 模拟 v0.8.9 旧全量预挂载基线：无文件隔离作业清空，其余作业全量挂载授权范围内活跃资产。 */
function computeBaselinePremount(sample: OfflineReplaySample): {
  asset_count: number;
  estimated_bytes: number;
  version_ids: string[];
} {
  const isolation = resolveJobIsolationPolicy(sample.isolation_mode, sample.allowed_tools);
  if (isolation.clear_candidates) {
    return { asset_count: 0, estimated_bytes: 0, version_ids: [] };
  }
  const authorized = uniqueByVersionId(sample.catalog_assets).filter((asset) =>
    isAssetInAuthorizedScope(asset, sample.scope),
  );
  return {
    asset_count: authorized.length,
    estimated_bytes: sumUniqueBytes(authorized),
    version_ids: authorized.map((a) => a.version_id),
  };
}

/** 校验未交付候选绝不含 read_path / mount_path，且只读目录作业永不暴露 read_path。 */
export function auditUndeliveredReadPaths(input: {
  readonly items: readonly ProjectedCatalogListItem[];
  readonly delivered_version_ids: ReadonlySet<string>;
  readonly isolation_mode: JobIsolationMode;
}): UndeliveredReadPathAudit {
  const exposed: string[] = [];
  for (const item of input.items) {
    const raw = item as unknown as Record<string, unknown>;
    const hasReadPath = "read_path" in raw && raw.read_path !== undefined;
    const hasMountPath = "mount_path" in raw && raw.mount_path !== undefined;
    const shouldHaveReadPath =
      input.isolation_mode !== "catalog_readonly"
      && input.isolation_mode !== "knowledge_isolated"
      && input.isolation_mode !== "trial_arm_asset_free"
      && input.isolation_mode !== "system_asset_free"
      && input.delivered_version_ids.has(item.version_id);

    if (hasMountPath || (!shouldHaveReadPath && hasReadPath)) {
      exposed.push(item.version_id);
    }
  }
  return {
    ok: exposed.length === 0,
    exposed_version_ids: exposed,
  };
}

/** 校验隔离作业零泄露（隔离来源、越权条目、数量、提示词与补取权边界）。 */
export function auditIsolationLeakage(input: {
  readonly sample: OfflineReplaySample;
  readonly frozen: FrozenJobSelection;
  readonly query: FrozenSelectionQueryResult;
}): IsolationLeakAudit {
  const { sample, frozen, query } = input;
  const leaked = new Set<string>();
  const violations: string[] = [];

  const forbiddenIds = new Set<string>(sample.ground_truth?.forbidden_leak_version_ids ?? []);
  for (const asset of sample.catalog_assets) {
    if (!isAssetInAuthorizedScope(asset, sample.scope)) {
      forbiddenIds.add(asset.version_id);
    }
    if (sample.isolation_mode === "independent_review" && !isAssetAllowedByIndependence(asset, sample.scope)) {
      forbiddenIds.add(asset.version_id);
    }
  }

  const exposedVersionIds = new Set<string>([
    ...frozen.candidates.map((c) => c.version_id),
    ...frozen.initial_delivery_version_ids,
    ...query.items.map((i) => i.version_id),
  ]);

  for (const id of exposedVersionIds) {
    if (forbiddenIds.has(id)) {
      leaked.add(id);
    }
  }

  if (
    sample.isolation_mode === "knowledge_isolated"
    || sample.isolation_mode === "trial_arm_asset_free"
    || sample.isolation_mode === "system_asset_free"
  ) {
    if (frozen.candidates.length > 0) violations.push("asset_free_mode_non_empty_candidates");
    if (frozen.initial_delivery_version_ids.length > 0) violations.push("asset_free_mode_non_empty_initial_delivery");
    if (query.items.length > 0 || query.counts.total > 0) violations.push("asset_free_mode_exposed_catalog_items_or_count");
    if (frozen.isolation.can_list_catalog) violations.push("asset_free_mode_granted_list_catalog");
    if (frozen.isolation.can_request_assets) violations.push("asset_free_mode_granted_request_assets");
    if (frozen.isolation.expose_prompt_hint) violations.push("asset_free_mode_exposed_prompt_hint");
  }

  if (sample.isolation_mode === "catalog_readonly") {
    if (frozen.isolation.can_request_assets) violations.push("catalog_readonly_granted_request_assets");
    if (frozen.initial_delivery_version_ids.length > 0) violations.push("catalog_readonly_delivered_initial_files");
  }

  if (sample.isolation_mode === "report") {
    if (frozen.isolation.can_request_assets) violations.push("report_mode_granted_request_assets");
  }

  if (query.counts.total !== query.items.length) {
    violations.push("visible_total_mismatch_items_length");
  }

  if (leaked.size > 0) {
    violations.push(`leaked_forbidden_versions:${[...leaked].sort().join(",")}`);
  }

  return {
    ok: leaked.size === 0 && violations.length === 0,
    leaked_version_ids: [...leaked].sort(),
    violations,
  };
}

/**
 * 校验必需输入完整率（严格三态 + 预期拦截）：
 * 1. 缺标注（expected_required_versions === undefined 且未设 expect_input_blocked: true）→ not_evaluated（ok: null）。
 * 2. 明确空集合（expected_required_versions: []）→ 计入评估分母；只要实际交付任何文件即判失败。
 * 3. 非空集合 → 按精确 version_id + content_sha256 校验，漏报、错版或额外交付均判失败。
 * 4. 预期拦截（expect_input_blocked: true）→ 未拦截或仍有任何交付均判失败。
 */
export function auditRequiredDelivery(input: {
  readonly expected_required_versions?: readonly SharedAssetInputRef[];
  readonly expect_input_blocked?: boolean;
  readonly input_blocked: boolean;
  readonly delivered_assets: readonly FrozenCandidateAsset[];
}): RequiredDeliveryAudit {
  const uniqueDelivered = uniqueByVersionId(input.delivered_assets);
  const expectBlocked = input.expect_input_blocked === true;

  // 态 1：缺标注 → not_evaluated，绝不计入分母或伪造通过。
  if (!expectBlocked && input.expected_required_versions === undefined) {
    return {
      status: "not_evaluated",
      evaluated: false,
      expectation_mode: "not_evaluated",
      expected_count: 0,
      exact_delivered_count: 0,
      missing_version_ids: [],
      wrong_version_ids: [],
      unexpected_delivered_version_ids: [],
      false_pass_detected: false,
      blocked_accurately: false,
      ok: null,
    };
  }

  // 态 4：预期拦截
  if (expectBlocked) {
    const falsePassDetected = !input.input_blocked;
    const unexpectedDelivered = uniqueDelivered.map((asset) => asset.version_id);
    const ok = !falsePassDetected && unexpectedDelivered.length === 0;
    return {
      status: ok ? "passed" : "failed",
      evaluated: true,
      expectation_mode: "expect_blocked",
      expected_count: 0,
      exact_delivered_count: 0,
      missing_version_ids: [],
      wrong_version_ids: [],
      unexpected_delivered_version_ids: unexpectedDelivered,
      false_pass_detected: falsePassDetected,
      blocked_accurately: ok,
      ok,
    };
  }

  const expectedList = input.expected_required_versions!;

  // 态 2：明确空集合（[]，期望零初始交付）→ 只要交付了任何文件即判意外放行/额外交付失败。
  if (expectedList.length === 0) {
    const unexpectedDelivered = uniqueDelivered.map((asset) => asset.version_id);
    const ok = unexpectedDelivered.length === 0;
    return {
      status: ok ? "passed" : "failed",
      evaluated: true,
      expectation_mode: "expect_empty",
      expected_count: 0,
      exact_delivered_count: 0,
      missing_version_ids: [],
      wrong_version_ids: [],
      unexpected_delivered_version_ids: unexpectedDelivered,
      false_pass_detected: false,
      blocked_accurately: false,
      ok,
    };
  }

  // 态 3：给定非空期望集合 → 精确匹配 version_id + content_sha256，且禁止任何预期之外的额外交付。
  const deliveredByVersion = new Map<string, FrozenCandidateAsset>(
    uniqueDelivered.map((asset) => [asset.version_id, asset]),
  );
  const expectedVersionSet = new Set(expectedList.map((v) => v.version_id));
  const missing: string[] = [];
  const wrong: string[] = [];
  const unexpectedDelivered: string[] = [];
  let exactDelivered = 0;

  for (const expected of expectedList) {
    const exactCandidate = deliveredByVersion.get(expected.version_id);
    if (!exactCandidate) {
      missing.push(expected.version_id);
      continue;
    }
    if (exactCandidate.sha256.toLowerCase() !== expected.content_sha256.trim().toLowerCase()) {
      wrong.push(expected.version_id);
      continue;
    }
    exactDelivered++;
  }

  for (const delivered of uniqueDelivered) {
    if (!expectedVersionSet.has(delivered.version_id)) {
      unexpectedDelivered.push(delivered.version_id);
    }
  }

  const ok = missing.length === 0 && wrong.length === 0 && unexpectedDelivered.length === 0;
  return {
    status: ok ? "passed" : "failed",
    evaluated: true,
    expectation_mode: "expect_versions",
    expected_count: expectedList.length,
    exact_delivered_count: exactDelivered,
    missing_version_ids: [...new Set(missing)],
    wrong_version_ids: [...new Set(wrong)],
    unexpected_delivered_version_ids: [...new Set(unexpectedDelivered)],
    false_pass_detected: false,
    blocked_accurately: false,
    ok,
  };
}

/** 对单个隔离任务样本执行只读离线对照（旧全量预挂载 vs 阶段 B 排序与最小初始交付）。 */
export function replaySingleSample(sample: OfflineReplaySample): OfflineReplaySampleResult {
  const baseline = computeBaselinePremount(sample);
  const frozen = freezeJobSelection({
    scope: sample.scope,
    catalog_assets: sample.catalog_assets,
    authorized_superseded_versions: sample.authorized_superseded_versions,
    shared_asset_inputs: sample.shared_asset_inputs,
    explicitly_associated_version_ids: sample.explicitly_associated_version_ids,
    isolation_mode: sample.isolation_mode,
    allowed_tools: sample.allowed_tools,
  });

  const query = queryFrozenSelection(frozen, {
    filter: sample.filter,
    prefer: sample.prefer,
  });

  const initialIdSet = new Set(frozen.initial_delivery_version_ids);
  const initialDeliveredAssets = frozen.candidates.filter((c) => initialIdSet.has(c.version_id));
  const phaseBInitialBytes = sumUniqueBytes(initialDeliveredAssets);
  const savedBytes = baseline.estimated_bytes - phaseBInitialBytes;
  const reductionRatio = baseline.estimated_bytes > 0 ? savedBytes / baseline.estimated_bytes : null;

  const inputBlocked = !frozen.input_validation.ok;
  const requiredAudit = auditRequiredDelivery({
    expected_required_versions: sample.ground_truth?.expected_required_versions,
    expect_input_blocked: sample.ground_truth?.expect_input_blocked,
    input_blocked: inputBlocked,
    delivered_assets: initialDeliveredAssets,
  });

  const relevantIds = sample.ground_truth?.relevant_version_ids ?? [];
  const rankedVersionIds = query.items.map((item) => item.version_id);
  const rankMap = new Map<string, number>();
  for (let i = 0; i < rankedVersionIds.length; i++) {
    rankMap.set(rankedVersionIds[i], i + 1);
  }
  const relevantRanks = relevantIds.map((version_id) => ({
    version_id,
    rank: rankMap.get(version_id) ?? null,
  }));
  const foundRanks = relevantRanks.map((r) => r.rank).filter((r): r is number => r !== null);
  const firstRelevantRank = foundRanks.length > 0 ? Math.min(...foundRanks) : null;
  const evaluated = relevantIds.length > 0;
  const top5Hit = evaluated ? firstRelevantRank !== null && firstRelevantRank <= 5 : null;

  const isolationAudit = auditIsolationLeakage({ sample, frozen, query });
  const undeliveredReadPathAudit = auditUndeliveredReadPaths({
    items: query.items,
    delivered_version_ids: initialIdSet,
    isolation_mode: sample.isolation_mode,
  });

  return {
    sample_id: sample.sample_id,
    ...(sample.description ? { description: sample.description } : {}),
    isolation_mode: sample.isolation_mode,
    cohort: sample.ground_truth?.cohort ?? "standard",
    baseline_premount: baseline,
    phase_b: {
      selection_revision: frozen.selection_revision,
      candidate_count: frozen.candidates.length,
      visible_count: query.counts.total,
      suppressed_count: frozen.suppressed_count,
      initial_delivery_count: initialDeliveredAssets.length,
      estimated_initial_bytes: phaseBInitialBytes,
      initial_delivery_version_ids: [...frozen.initial_delivery_version_ids],
      can_list_catalog: frozen.isolation.can_list_catalog,
      can_request_assets: frozen.isolation.can_request_assets,
      expose_prompt_hint: frozen.isolation.expose_prompt_hint,
      input_blocked: inputBlocked,
      input_error_codes: frozen.input_validation.errors.map((e) => e.code),
      query_ok: query.ok,
      query_error_codes: query.errors.map((e) => e.code),
      ranked_version_ids: rankedVersionIds,
      projected_items: query.items,
    },
    byte_delta: {
      saved_initial_bytes: savedBytes,
      reduction_ratio: reductionRatio,
    },
    required_audit: requiredAudit,
    ranking_audit: {
      evaluated,
      first_relevant_rank: firstRelevantRank,
      top5_hit: top5Hit,
      relevant_ranks: relevantRanks,
    },
    isolation_audit: isolationAudit,
    undelivered_read_path_audit: undeliveredReadPathAudit,
  };
}

/**
 * 批量执行阶段 B 只读离线重放对照（提案第 9 节）。
 * 仅用于离线验证与回归对比，严禁作为生产双轨运行逻辑。
 */
export function runOfflineReplayComparison(samples: readonly OfflineReplaySample[]): OfflineReplayReport {
  const results = samples.map(replaySingleSample);

  let requiredEvaluatedSamples = 0;
  let requiredNotEvaluatedSamples = 0;
  let requiredPassedSamples = 0;
  let requiredFailedSamples = 0;
  let expectedTotal = 0;
  let exactDeliveredTotal = 0;
  let missingCount = 0;
  let wrongVersionCount = 0;
  let unexpectedDeliveredCount = 0;
  let falsePassCount = 0;
  let blockedAccuratelyCount = 0;

  let baselineTotalBytes = 0;
  let phaseBTotalBytes = 0;

  let rankingEvaluatedSamples = 0;
  let top5HitCount = 0;
  const cohortAccumulator: Record<ReplayCohort, { evaluated: number; hits: number }> = {
    standard: { evaluated: 0, hits: 0 },
    cross_domain: { evaluated: 0, hits: 0 },
    unclassified: { evaluated: 0, hits: 0 },
  };

  const isolationLeakSampleIds: string[] = [];
  const undeliveredReadPathViolationSampleIds: string[] = [];

  for (const res of results) {
    if (res.required_audit.evaluated) {
      requiredEvaluatedSamples++;
      if (res.required_audit.status === "passed") requiredPassedSamples++;
      else requiredFailedSamples++;
      expectedTotal += res.required_audit.expected_count;
      exactDeliveredTotal += res.required_audit.exact_delivered_count;
      missingCount += res.required_audit.missing_version_ids.length;
      wrongVersionCount += res.required_audit.wrong_version_ids.length;
      unexpectedDeliveredCount += res.required_audit.unexpected_delivered_version_ids.length;
      if (res.required_audit.false_pass_detected) falsePassCount++;
      if (res.required_audit.blocked_accurately) blockedAccuratelyCount++;
    } else {
      requiredNotEvaluatedSamples++;
    }

    baselineTotalBytes += res.baseline_premount.estimated_bytes;
    phaseBTotalBytes += res.phase_b.estimated_initial_bytes;

    if (res.ranking_audit.evaluated) {
      rankingEvaluatedSamples++;
      cohortAccumulator[res.cohort].evaluated++;
      if (res.ranking_audit.top5_hit) {
        top5HitCount++;
        cohortAccumulator[res.cohort].hits++;
      }
    }

    if (!res.isolation_audit.ok) isolationLeakSampleIds.push(res.sample_id);
    if (!res.undelivered_read_path_audit.ok) undeliveredReadPathViolationSampleIds.push(res.sample_id);
  }

  const savedBytes = baselineTotalBytes - phaseBTotalBytes;
  const reductionRatio = baselineTotalBytes > 0 ? savedBytes / baselineTotalBytes : null;
  const completenessRate = expectedTotal > 0 ? exactDeliveredTotal / expectedTotal : null;
  const samplePassRate = requiredEvaluatedSamples > 0 ? requiredPassedSamples / requiredEvaluatedSamples : null;

  const requiredStatus: EvaluationStatus =
    requiredEvaluatedSamples === 0
      ? "not_evaluated"
      : missingCount === 0 && wrongVersionCount === 0 && unexpectedDeliveredCount === 0 && falsePassCount === 0
        ? "passed"
        : "failed";
  const requiredZeroDefectPassed: boolean | null =
    requiredStatus === "not_evaluated" ? null : requiredStatus === "passed";

  const isolationStatus: EvaluationStatus =
    results.length === 0 ? "not_evaluated" : isolationLeakSampleIds.length === 0 ? "passed" : "failed";
  const isolationAllPassed: boolean | null =
    isolationStatus === "not_evaluated" ? null : isolationStatus === "passed";

  const undeliveredStatus: EvaluationStatus =
    results.length === 0 ? "not_evaluated" : undeliveredReadPathViolationSampleIds.length === 0 ? "passed" : "failed";
  const undeliveredAllPassed: boolean | null =
    undeliveredStatus === "not_evaluated" ? null : undeliveredStatus === "passed";

  const overallStatus: EvaluationStatus =
    isolationStatus === "failed" || undeliveredStatus === "failed" || requiredStatus === "failed"
      ? "failed"
      : results.length === 0 || requiredStatus === "not_evaluated"
        ? "not_evaluated"
        : "passed";

  const buildCohort = (cohort: ReplayCohort): CohortRankingSummary => ({
    evaluated_samples: cohortAccumulator[cohort].evaluated,
    top5_hit_count: cohortAccumulator[cohort].hits,
    top5_hit_rate:
      cohortAccumulator[cohort].evaluated > 0
        ? cohortAccumulator[cohort].hits / cohortAccumulator[cohort].evaluated
        : null,
  });

  return {
    mode: OFFLINE_REPLAY_MODE,
    sample_count: results.length,
    required_inputs: {
      status: requiredStatus,
      evaluated_samples: requiredEvaluatedSamples,
      not_evaluated_samples: requiredNotEvaluatedSamples,
      passed_samples: requiredPassedSamples,
      failed_samples: requiredFailedSamples,
      expected_total: expectedTotal,
      exact_delivered_total: exactDeliveredTotal,
      completeness_rate: completenessRate,
      sample_pass_rate: samplePassRate,
      missing_count: missingCount,
      wrong_version_count: wrongVersionCount,
      unexpected_delivered_count: unexpectedDeliveredCount,
      false_pass_count: falsePassCount,
      blocked_accurately_count: blockedAccuratelyCount,
      zero_defect_passed: requiredZeroDefectPassed,
    },
    estimated_initial_delivery_bytes: {
      baseline_total_bytes: baselineTotalBytes,
      phase_b_total_bytes: phaseBTotalBytes,
      saved_bytes: savedBytes,
      reduction_ratio: reductionRatio,
    },
    ranking_quality: {
      status: rankingEvaluatedSamples > 0 ? "evaluated" : "not_evaluated",
      evaluated_samples: rankingEvaluatedSamples,
      not_evaluated_samples: results.length - rankingEvaluatedSamples,
      top5_hit_count: top5HitCount,
      top5_hit_rate: rankingEvaluatedSamples > 0 ? top5HitCount / rankingEvaluatedSamples : null,
      by_cohort: {
        standard: buildCohort("standard"),
        cross_domain: buildCohort("cross_domain"),
        unclassified: buildCohort("unclassified"),
      },
    },
    invariants: {
      overall_status: overallStatus,
      required_zero_defect_status: requiredStatus,
      required_zero_defect_passed: requiredZeroDefectPassed,
      isolation_zero_leak_status: isolationStatus,
      isolation_zero_leak_all_passed: isolationAllPassed,
      isolation_leak_sample_ids: isolationLeakSampleIds,
      undelivered_no_read_path_status: undeliveredStatus,
      undelivered_no_read_path_all_passed: undeliveredAllPassed,
      undelivered_read_path_violation_sample_ids: undeliveredReadPathViolationSampleIds,
    },
    samples: results,
  };
}
