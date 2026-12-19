/**
 * Pure deterministic delivery baseline checker, orthogonal verdict evaluator,
 * and shared platform blocker aggregator (#1689 Phase 2).
 *
 * Strictly read-only:
 *  - Never substitutes catalog current_version for an undeclared baseline
 *  - Never equates version match (v2 == v2) with acceptance (verdict stays orthogonal)
 *  - Never equates platform service recovery with historical task recovery
 *  - Never mutates historical reports, artifacts, or Plan v2 state
 */

import {
  canonicalDeliveryVersionKey,
  parseNumericVersionToken,
  type DeliveryBaselineStatus,
  type DeliveryCitationEvidence,
  type DeliverySummaryItem,
  type DeliveryVerdict,
  type SharedBlockerTaskRef,
  type SharedPlatformBlockerGroup,
} from "@deepsonar/shared-types";

export interface ExpectedBaselineInput {
  declared: boolean;
  target_asset_id: string | null;
  object_key: string | null;
  target_version: string | null;
  source: "task_contract_delivery" | "task_contract_baseline" | "none";
}

export interface CatalogAssetSnapshot {
  id: string;
  logical_key: string;
  current_version: number;
}

export interface BaselineEvaluationResult {
  baseline_status: DeliveryBaselineStatus;
  baseline_reason: string;
  actual_citation: DeliverySummaryItem["actual_citation"];
  catalog_latest: DeliverySummaryItem["catalog_latest"];
}

const CITATION_SOURCE_RANK: Record<DeliveryCitationEvidence["source"], number> = {
  report_citation: 0,
  job_shared_asset: 1,
};

function sortCitations(citations: readonly DeliveryCitationEvidence[]): DeliveryCitationEvidence[] {
  return [...citations].sort((a, b) => {
    const rankDiff = CITATION_SOURCE_RANK[a.source] - CITATION_SOURCE_RANK[b.source];
    if (rankDiff !== 0) return rankDiff;
    const ta = a.created_at ? Date.parse(a.created_at) : 0;
    const tb = b.created_at ? Date.parse(b.created_at) : 0;
    if (ta !== tb) return tb - ta;
    return a.source_id.localeCompare(b.source_id);
  });
}

function findCatalogAsset(
  expected: ExpectedBaselineInput,
  catalogById: ReadonlyMap<string, CatalogAssetSnapshot>,
  catalogByKey: ReadonlyMap<string, CatalogAssetSnapshot>,
): CatalogAssetSnapshot | null {
  if (expected.target_asset_id) {
    const byId = catalogById.get(expected.target_asset_id.toLowerCase());
    if (byId) return byId;
  }
  if (expected.object_key) {
    const byKey = catalogByKey.get(expected.object_key);
    if (byKey) return byKey;
  }
  return null;
}

function formatVersionLabel(citation: DeliveryCitationEvidence): string | null {
  if (citation.version !== null && Number.isInteger(citation.version)) {
    return `v${citation.version}`;
  }
  return citation.version_label;
}

function matchesExpectedAsset(expected: ExpectedBaselineInput, citation: DeliveryCitationEvidence): boolean {
  const expectedAssetId = expected.target_asset_id?.toLowerCase() ?? null;
  const citationAssetId = citation.asset_id?.toLowerCase() ?? null;
  if (expectedAssetId) {
    if (citationAssetId) return citationAssetId === expectedAssetId;
    if (expected.object_key && citation.logical_key) return citation.logical_key === expected.object_key;
    return false;
  }
  if (expected.object_key) {
    return citation.logical_key === expected.object_key;
  }
  return true;
}

/**
 * Evaluate material version compliance strictly against the task's frozen expected baseline.
 * Only verifiable report_citation records explicitly bound to the task's frozen contract and delivery result
 * participate in matching; workspace mounts, unbound/stale reports, and self-declared task.result baselines
 * NEVER satisfy baseline_status='matched'.
 */
export function evaluateTaskBaselineStatus(input: {
  expected: ExpectedBaselineInput;
  citations: readonly DeliveryCitationEvidence[];
  catalogById: ReadonlyMap<string, CatalogAssetSnapshot>;
  catalogByKey: ReadonlyMap<string, CatalogAssetSnapshot>;
  /** True only when the caller holds assets:read permission to inspect shared assets & citations. */
  assetsReadable?: boolean;
  /** Informational self-declared baseline from task.result proposal; NEVER used for matching. */
  declaredBaseline?: string | null;
  /** True when other/failed jobs on the same canvas mounted assets (background only, not attributable to result). */
  hasContextAssetBindings?: boolean;
}): BaselineEvaluationResult {
  const assetsReadable = input.assetsReadable !== false;
  // Strictly enforce that ONLY explicit report_citation records bound to the delivery result
  // participate in baseline matching; workspace mounts (job_shared_asset) NEVER satisfy baseline_status.
  const sorted = assetsReadable
    ? sortCitations(input.citations.filter((c) => c.source === "report_citation"))
    : [];
  const expected = input.expected;
  const catalogAsset = assetsReadable
    ? findCatalogAsset(expected, input.catalogById, input.catalogByKey)
    : null;
  const expectedVersionNumeric = parseNumericVersionToken(expected.target_version);
  const expectedVersionCanonical = canonicalDeliveryVersionKey(expected.target_version);

  const catalog_latest: DeliverySummaryItem["catalog_latest"] = {
    asset_id: catalogAsset?.id ?? null,
    logical_key: catalogAsset?.logical_key ?? null,
    current_version: catalogAsset?.current_version ?? null,
    newer_than_expected:
      catalogAsset !== null
      && expectedVersionNumeric !== null
      && catalogAsset.current_version > expectedVersionNumeric,
  };

  const makeActual = (chosen: DeliveryCitationEvidence | null): DeliverySummaryItem["actual_citation"] => ({
    asset_id: chosen?.asset_id ?? null,
    logical_key: chosen?.logical_key ?? null,
    version: chosen?.version ?? null,
    version_label: chosen ? formatVersionLabel(chosen) : null,
    source: chosen?.source ?? null,
    source_id: chosen?.source_id ?? null,
    citations: sorted,
  });

  // 1. Baseline undeclared: stay unverified, never substitute catalog latest, never block other items.
  if (!expected.declared || !expectedVersionCanonical) {
    const primary = sorted[0] ?? null;
    return {
      baseline_status: "unverified_missing_baseline",
      baseline_reason: "本期未显式声明基线版本，保持未核实（不以目录最新版代填，且不阻塞已声明基线的其他条目）。",
      actual_citation: makeActual(primary),
      catalog_latest,
    };
  }

  // 1b. Caller lacks assets:read permission: fail closed without leaking whether citations/assets exist.
  if (!assetsReadable) {
    return {
      baseline_status: "unverified_missing_version",
      baseline_reason: "当前凭据缺少 assets:read 权限，未读取共享资产与版本引用，保持未核实（不表示引用或资产不存在）。",
      actual_citation: makeActual(null),
      catalog_latest,
    };
  }

  // 2. No verifiable recorded citations explicitly bound to the delivery result -> unverified_missing_version.
  // Self-declared task.result baseline, workspace job mounts, and unbound reports never substitute for result citations.
  if (sorted.length === 0) {
    const reason = input.hasContextAssetBindings
      ? "任务作业挂载或未绑定本次验收的报告（含缺失、格式错误或契约摘要不匹配的报告）存在共享材料记录（仅作背景展示），但本次验收结果本身缺少明确绑定的固定版本引用，保持未核实。"
      : input.declaredBaseline
        ? `任务仅自述基线 ${input.declaredBaseline}，缺少明确绑定到本次结果的固定版本引用；自述版本不参与基线匹配，保持未核实。`
        : "历史结果未固定资产或版本引用，保持未核实（不改写历史报告或 Plan 状态）。";
    return {
      baseline_status: "unverified_missing_version",
      baseline_reason: reason,
      actual_citation: makeActual(null),
      catalog_latest,
    };
  }

  const requiresAssetIdentity = Boolean(expected.target_asset_id || expected.object_key);

  if (requiresAssetIdentity) {
    const citationsWithAssetIdentity = sorted.filter((c) => Boolean(c.asset_id || c.logical_key));
    if (citationsWithAssetIdentity.length === 0) {
      // #1689 Comment 3: Historical entries lacking asset identity remain unverified.
      return {
        baseline_status: "unverified_missing_version",
        baseline_reason: "历史条目缺少资产身份引用，无法核对目标对象归属，保持未核实。",
        actual_citation: makeActual(sorted[0] ?? null),
        catalog_latest,
      };
    }

    const sameAssetCitations = citationsWithAssetIdentity.filter((c) => matchesExpectedAsset(expected, c));
    if (sameAssetCitations.length === 0) {
      // #1689 Comment 3: Asset A/v2 expected, result cited Asset B/v2 -> object_mismatch!
      const citedOther = citationsWithAssetIdentity[0];
      const expectedDesc = expected.object_key ?? expected.target_asset_id ?? "指定资产";
      const actualDesc = citedOther.logical_key ?? citedOther.asset_id ?? "未知资产";
      return {
        baseline_status: "object_mismatch",
        baseline_reason: `引用对象不符：目标指定 ${expectedDesc}（${expectedVersionCanonical}），但结果引用了 ${actualDesc}（${formatVersionLabel(citedOther) ?? "未知版本"}）；版本序号仅在同一资产内唯一。`,
        actual_citation: makeActual(citedOther),
        catalog_latest,
      };
    }

    const primary = sameAssetCitations[0];
    const actualCanonical = canonicalDeliveryVersionKey(primary.version ?? primary.version_label);
    if (!actualCanonical) {
      return {
        baseline_status: "unverified_missing_version",
        baseline_reason: "目标对象引用缺少固定版本号，保持未核实。",
        actual_citation: makeActual(primary),
        catalog_latest,
      };
    }
    if (actualCanonical === expectedVersionCanonical) {
      const catalogNote = catalog_latest.newer_than_expected
        ? `（目录已后续更新至 v${catalog_latest.current_version}，不影响本期冻结基线 ${expectedVersionCanonical} 达标判定）`
        : "";
      return {
        baseline_status: "matched",
        baseline_reason: `结果引用 ${primary.logical_key ?? primary.asset_id} 的 ${actualCanonical}，符合本期冻结基线 ${expectedVersionCanonical}${catalogNote}。`,
        actual_citation: makeActual(primary),
        catalog_latest,
      };
    }
    return {
      baseline_status: "version_mismatch",
      baseline_reason: `版本不符（缺口）：本期冻结基线为 ${expectedVersionCanonical}，结果实际引用 ${actualCanonical}；保留原记录且不计入本期达标成果。`,
      actual_citation: makeActual(primary),
      catalog_latest,
    };
  }

  // Fallback when baseline declared a version string without pinning a specific shared asset:
  // ONLY explicit bound report_citation records carrying a fixed integer version qualify.
  const withVersion = sorted.filter(
    (c) => c.source === "report_citation"
      && c.version !== null
      && Number.isInteger(c.version)
      && canonicalDeliveryVersionKey(c.version) !== null,
  );
  if (withVersion.length === 0) {
    return {
      baseline_status: "unverified_missing_version",
      baseline_reason: "缺少固定版本号的可核对资产或报告引用，保持未核实。",
      actual_citation: makeActual(sorted[0] ?? null),
      catalog_latest,
    };
  }
  const primary = withVersion[0];
  const actualCanonical = canonicalDeliveryVersionKey(primary.version)!;
  if (actualCanonical === expectedVersionCanonical) {
    return {
      baseline_status: "matched",
      baseline_reason: `结果引用版本 ${actualCanonical}，符合本期冻结基线 ${expectedVersionCanonical}。`,
      actual_citation: makeActual(primary),
      catalog_latest,
    };
  }
  return {
    baseline_status: "version_mismatch",
    baseline_reason: `版本不符（缺口）：本期冻结基线为 ${expectedVersionCanonical}，结果实际引用 ${actualCanonical}；保留原记录且不计入本期达标成果。`,
    actual_citation: makeActual(primary),
    catalog_latest,
  };
}

export interface GoalReviewSummaryInput {
  artifactId: string;
  jobId: string;
  /** Host-verified maker & evidence job IDs frozen in TaskGoalReviewAssignment.forbidden_job_ids. */
  sourceJobIds?: readonly string[];
  /** Finding explicitly reviewed by this frozen goal_review assignment (null for task.result reviews or when caller lacks findings:read). */
  findingId?: string | null;
  blockedReasons: readonly string[];
  criteria: ReadonlyArray<{
    criterion_id: string;
    assessment: "satisfied" | "contradicted" | "insufficient";
    evidence_refs: readonly string[];
    limitations: readonly string[];
  }>;
}

export interface TaskResultSummaryInput {
  artifactId: string;
  jobId: string;
  kind: "delivery" | "negative_result" | "blocked" | "not_executed";
  target: string;
  baseline: string | null;
}

export interface VerdictEvaluationInput {
  expectedCriteriaIds: readonly string[];
  goalReviews: readonly GoalReviewSummaryInput[];
  goalReviewBlockedReasons: readonly string[];
  taskResults: readonly TaskResultSummaryInput[];
  findings: ReadonlyArray<{ id: string; job_id?: string; verify_status: string; severity: string; updated_at?: string }>;
  jobs: ReadonlyArray<{ id: string; type: string; status: string; error: string | null }>;
  rootStatus: string | null;
  hubPaused: boolean;
  hubPausedReason: string | null;
  planAttestationPending: boolean;
  /** True only when the caller holds findings:read permission; false omits Finding queries without implying absence. */
  findingsReadable?: boolean;
}

export interface VerdictEvaluationResult {
  delivery_verdict: DeliveryVerdict;
  verdict_reason: string;
  verdict_sources: DeliverySummaryItem["verdict_sources"];
  needs_human_reason: string | null;
  /** How accepted verdict was established: goal_review, finding_verify, or none. */
  acceptance_basis: "goal_review" | "finding_verify" | "none";
  /** Accepted finding IDs when acceptance_basis='finding_verify'. */
  accepted_finding_ids: string[];
  /** Number of satisfied criteria when acceptance_basis='goal_review'. */
  satisfied_criteria_count: number;
  /** Accepted goal_review artifact IDs when acceptance_basis='goal_review'. */
  accepted_review_artifact_ids: string[];
}

/**
 * Evaluate independent delivery verdict strictly separated from material version matching (#1689 Comment 2).
 * Follows docs/TASK_RESULT_REVIEW.md: same version != accepted.
 */
export function evaluateTaskDeliveryVerdict(input: VerdictEvaluationInput): VerdictEvaluationResult {
  const sources: DeliverySummaryItem["verdict_sources"] = [];

  const validReviews = input.goalReviews.filter((r) => r.blockedReasons.length === 0 && r.criteria.length > 0);
  const invalidReviews = input.goalReviews.filter((r) => r.blockedReasons.length > 0);

  const criterionAssessments = new Map<string, Set<"satisfied" | "contradicted" | "insufficient">>();
  for (const review of validReviews) {
    const assessments = [...new Set(review.criteria.map((c) => c.assessment))].join("/");
    sources.push({
      kind: "goal_review",
      id: review.artifactId,
      label: `独立判据评审（Job ${review.jobId.slice(0, 8)}）`,
      status: assessments,
    });
    for (const c of review.criteria) {
      let set = criterionAssessments.get(c.criterion_id);
      if (!set) {
        set = new Set();
        criterionAssessments.set(c.criterion_id, set);
      }
      set.add(c.assessment);
    }
  }
  for (const review of invalidReviews) {
    sources.push({
      kind: "goal_review",
      id: review.artifactId,
      label: `失效评审记录（${review.blockedReasons[0]}）`,
      status: "invalidated",
    });
  }
  for (const res of input.taskResults) {
    sources.push({
      kind: "task_result",
      id: res.artifactId,
      label: `任务声明（${res.kind}）`,
      status: res.kind,
    });
  }

  // 1. Check contradictions / conflicts from independent goal_review first (never masked by version match).
  const contradictedCriteria: string[] = [];
  const conflictedCriteria: string[] = [];
  const insufficientCriteria: string[] = [];
  const satisfiedCriteria: string[] = [];
  for (const [cid, set] of criterionAssessments.entries()) {
    if (set.has("contradicted") && set.has("satisfied")) {
      conflictedCriteria.push(cid);
    } else if (set.has("contradicted")) {
      contradictedCriteria.push(cid);
    } else if (set.has("insufficient")) {
      insufficientCriteria.push(cid);
    } else if (set.has("satisfied")) {
      satisfiedCriteria.push(cid);
    }
  }

  const noAcceptanceMeta = {
    acceptance_basis: "none" as const,
    accepted_finding_ids: [] as string[],
    satisfied_criteria_count: 0,
    accepted_review_artifact_ids: [] as string[],
  };

  if (contradictedCriteria.length > 0 || conflictedCriteria.length > 0) {
    const detail = conflictedCriteria.length > 0
      ? `独立复核存在正反冲突（${conflictedCriteria.join(", ")}）`
      : `独立复核给出反证（${contradictedCriteria.join(", ")}）`;
    return {
      delivery_verdict: "not_satisfied",
      verdict_reason: `${detail}，交付判据不满足。`,
      verdict_sources: sources,
      needs_human_reason: null,
      ...noAcceptanceMeta,
    };
  }

  const findingsReadable = input.findingsReadable !== false;
  const visibleFindings = findingsReadable ? input.findings : [];

  // 2. Check active human decision requirements.
  const waitingHumanJob = input.jobs.find((j) => j.status === "waiting_human");
  const needsHumanFinding = visibleFindings.find((f) => f.verify_status === "needs_human");
  if (waitingHumanJob || input.hubPaused || needsHumanFinding || input.planAttestationPending) {
    const reasons: string[] = [];
    if (waitingHumanJob) {
      reasons.push(`Job ${waitingHumanJob.id.slice(0, 8)} 等待人工回复`);
      sources.push({ kind: "human_wait", id: waitingHumanJob.id, label: "等待人工介入", status: "waiting_human" });
    }
    if (input.hubPaused) {
      reasons.push(input.hubPausedReason ? `Hub 已暂停：${input.hubPausedReason}` : "Hub 收敛暂停待人工处理");
    }
    if (needsHumanFinding) {
      reasons.push("存在待人工裁决的 Finding 验证");
      sources.push({ kind: "finding_verify", id: needsHumanFinding.id, label: "Finding 验证待人工", status: "needs_human" });
    }
    if (input.planAttestationPending) {
      reasons.push("Plan v2 需要操作员验签确认");
    }
    const summary = reasons.join("；");
    return {
      delivery_verdict: "needs_human",
      verdict_reason: summary,
      verdict_sources: sources,
      needs_human_reason: summary,
      ...noAcceptanceMeta,
    };
  }

  // 3. Check in-progress jobs.
  const activeJob = input.jobs.find((j) =>
    j.status === "pending" || j.status === "claimed" || j.status === "provisioning" || j.status === "running",
  );
  if (activeJob) {
    sources.push({ kind: "job_state", id: activeJob.id, label: `活跃运行（${activeJob.type}）`, status: activeJob.status });
    return {
      delivery_verdict: "in_progress",
      verdict_reason: `任务仍在执行中（${activeJob.type}: ${activeJob.status}），尚未收敛。`,
      verdict_sources: sources,
      needs_human_reason: null,
      ...noAcceptanceMeta,
    };
  }

  // 4. Check blocked / not_executed declarations or terminal failures without satisfied independent review.
  const blockedResults = input.taskResults.filter((r) => r.kind === "blocked" || r.kind === "not_executed");
  if (blockedResults.length > 0 && satisfiedCriteria.length === 0) {
    return {
      delivery_verdict: "not_satisfied",
      verdict_reason: `任务声明为 ${blockedResults.map((r) => r.kind).join("/")}，保留执行缺口且未满足交付判据。`,
      verdict_sources: sources,
      needs_human_reason: null,
      ...noAcceptanceMeta,
    };
  }

  const failedJob = input.jobs.find((j) => j.status === "failed" || j.status === "timeout" || j.status === "orphan");
  const hasAnySucceededReview = validReviews.length > 0 && satisfiedCriteria.length > 0;
  if (failedJob && !hasAnySucceededReview && input.rootStatus !== "succeeded") {
    sources.push({ kind: "job_state", id: failedJob.id, label: `异常终态（${failedJob.type}）`, status: failedJob.status });
    return {
      delivery_verdict: "not_satisfied",
      verdict_reason: `运行异常终止（${failedJob.status}${failedJob.error ? `: ${failedJob.error.slice(0, 120)}` : ""}），未通过交付判据。`,
      verdict_sources: sources,
      needs_human_reason: null,
      ...noAcceptanceMeta,
    };
  }

  // 5. Positive acceptance requires explicit independent acceptance with zero truncation/gaps.
  const hasReviewScanGap = input.goalReviewBlockedReasons.length > 0 || invalidReviews.length > 0;
  if (validReviews.length > 0) {
    const missingExpected = input.expectedCriteriaIds.filter((cid) => !satisfiedCriteria.includes(cid));
    if (!hasReviewScanGap && insufficientCriteria.length === 0 && missingExpected.length === 0 && satisfiedCriteria.length > 0) {
      const confirmedFindingIds = new Set(
        visibleFindings.filter((f) => f.verify_status === "confirmed").map((f) => f.id),
      );
      const reviewAcceptedFindingIds = findingsReadable
        ? [...new Set(validReviews.map((r) => r.findingId).filter((id): id is string => Boolean(id && confirmedFindingIds.has(id))))]
        : [];
      return {
        delivery_verdict: "accepted",
        verdict_reason: `独立判据评审已通过全部 ${satisfiedCriteria.length} 项判据，且留存证据完整。`,
        verdict_sources: sources,
        needs_human_reason: null,
        acceptance_basis: "goal_review",
        accepted_finding_ids: reviewAcceptedFindingIds,
        satisfied_criteria_count: satisfiedCriteria.length,
        accepted_review_artifact_ids: validReviews.map((r) => r.artifactId),
      };
    }
    const gaps: string[] = [];
    if (insufficientCriteria.length > 0) gaps.push(`证据不足判据：${insufficientCriteria.join(", ")}`);
    if (missingExpected.length > 0) gaps.push(`未覆盖判据：${missingExpected.join(", ")}`);
    if (hasReviewScanGap) gaps.push(`存在失效或截断评审（${[...input.goalReviewBlockedReasons, ...invalidReviews.flatMap((r) => r.blockedReasons)].slice(0, 2).join(", ")}）`);
    return {
      delivery_verdict: "insufficient_evidence",
      verdict_reason: `独立评审尚未满足全部交付判据（${gaps.join("；")}）。`,
      verdict_sources: sources,
      needs_human_reason: null,
      ...noAcceptanceMeta,
    };
  }

  // 6. Security Finding independent verify path when no explicit contract acceptance criteria require goal_review.
  const confirmedFindings = visibleFindings.filter((f) => f.verify_status === "confirmed");
  const pendingFindings = visibleFindings.filter((f) => f.verify_status === "pending" || f.verify_status === "verifying");
  if (
    findingsReadable
    && input.expectedCriteriaIds.length === 0
    && !hasReviewScanGap
    && confirmedFindings.length > 0
    && pendingFindings.length === 0
    && input.rootStatus === "succeeded"
    && blockedResults.length === 0
  ) {
    for (const f of confirmedFindings.slice(0, 5)) {
      sources.push({ kind: "finding_verify", id: f.id, label: `独立 Verify 确认（${f.severity}）`, status: "confirmed" });
    }
    return {
      delivery_verdict: "accepted",
      verdict_reason: `已有 ${confirmedFindings.length} 条 Finding 通过独立 Verify 确认且任务已收敛。`,
      verdict_sources: sources,
      needs_human_reason: null,
      acceptance_basis: "finding_verify",
      accepted_finding_ids: confirmedFindings.map((f) => f.id),
      satisfied_criteria_count: 0,
      accepted_review_artifact_ids: [],
    };
  }

  // 7. Fail closed: even if material version matches or task_result exists, lack of independent verification = insufficient_evidence.
  const findingScopeHint = !findingsReadable
    ? "（当前凭据缺少 findings:read 权限，未读取 Finding 来源，不表示不存在 Finding）"
    : "";
  const reason = input.taskResults.length > 0
    ? `已有任务声明但尚缺独立判据复核结果${findingScopeHint}，不能仅凭版本相符或自述计为已验收。`
    : `缺少独立验收证据或判据评审记录${findingScopeHint}，保持证据不足。`;
  return {
    delivery_verdict: "insufficient_evidence",
    verdict_reason: reason,
    verdict_sources: sources,
    needs_human_reason: null,
    ...noAcceptanceMeta,
  };
}

export interface PlatformStateSnapshot {
  claimsPaused: boolean;
  claimsPauseReason: string | null;
  claimsPausedAt: string | null;
  lastPauseWindowStart: string | null;
  lastPauseWindowEnd: string | null;
  pausedWorkerCount: number;
  pausedWorkerNames: string[];
  opensandboxHealthLevel: string;
  opensandboxHealthError: string | null;
  opensandboxCreateCircuitState: string;
  opensandboxUploadCircuitState: string;
  hostDiskLevel: string;
}

export interface TaskBlockerInput {
  canvas_id: string;
  project_id: string;
  project_name: string;
  title: string;
  canvas_paused: boolean;
  hub_paused: boolean;
  hub_paused_reason: string | null;
  jobs: ReadonlyArray<{
    id: string;
    status: string;
    error: string | null;
    created_at: string;
    claimed_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    attempt_error_code: string | null;
  }>;
}

function classifyJobPlatformCause(errorText: string | null, attemptErrorCode: string | null): { code: string; label: string } | null {
  const combined = `${attemptErrorCode ?? ""} ${errorText ?? ""}`.toLowerCase();
  if (!combined.trim()) return null;
  if (combined.includes("opensandbox_create_circuit") || combined.includes("create_circuit")) {
    return { code: "opensandbox_create_circuit_open", label: "OpenSandbox 沙箱创建熔断" };
  }
  if (combined.includes("opensandbox_pty_transport") || combined.includes("pty_transport")) {
    return { code: "opensandbox_pty_transport_error", label: "OpenSandbox PTY 传输中断" };
  }
  if (combined.includes("opensandbox") || combined.includes("sandbox_unavailable") || combined.includes("host_unavailable") || combined.includes("provision")) {
    return { code: "opensandbox_unavailable", label: "OpenSandbox 沙箱宿主不可用" };
  }
  if (combined.includes("runtime_image_not_ready") || combined.includes("image_not_ready") || combined.includes("image_unapproved")) {
    return { code: "runtime_image_not_ready", label: "运行时镜像未就绪" };
  }
  if (combined.includes("gateway") || combined.includes("model_queue") || combined.includes("provider_unavailable") || combined.includes("credential_capacity")) {
    return { code: "provider_gateway_unavailable", label: "模型网关或上游凭据不可用" };
  }
  if (combined.includes("host_disk") || combined.includes("disk_pressure")) {
    return { code: "host_disk_pressure", label: "宿主机磁盘压力停派" };
  }
  return null;
}

const ACTIVE_PROGRESSION_STATUSES = new Set(["claimed", "provisioning", "running", "succeeded"]);

/**
 * Aggregate shared platform blockers across authorized tasks without conflating
 * platform service recovery with individual task recovery (#1689 Phase 2).
 */
export function aggregateSharedPlatformBlockers(
  platform: PlatformStateSnapshot,
  tasks: readonly TaskBlockerInput[],
): SharedPlatformBlockerGroup[] {
  const groups = new Map<string, {
    cause_code: string;
    cause_label: string;
    platform_status: "active" | "recovered";
    platform_evidence: Set<string>;
    still_blocked: Map<string, SharedBlockerTaskRef>;
    resumed: Map<string, SharedBlockerTaskRef>;
  }>();

  const ensureGroup = (
    causeCode: string,
    causeLabel: string,
    platformStatus: "active" | "recovered",
    evidence: string,
  ) => {
    let g = groups.get(causeCode);
    if (!g) {
      g = {
        cause_code: causeCode,
        cause_label: causeLabel,
        platform_status: platformStatus,
        platform_evidence: new Set<string>(),
        still_blocked: new Map(),
        resumed: new Map(),
      };
      groups.set(causeCode, g);
    }
    if (platformStatus === "active") g.platform_status = "active";
    if (evidence) g.platform_evidence.add(evidence);
    return g;
  };

  // 1. Global platform claims pause (active OR recently recovered pause window).
  if (platform.claimsPaused) {
    const evidence = `全局暂停领取生效中（reason=${platform.claimsPauseReason ?? "maintenance"}${platform.claimsPausedAt ? `, since=${platform.claimsPausedAt}` : ""}）`;
    const g = ensureGroup("platform_claims_paused", "平台全局暂停领取", "active", evidence);
    for (const task of tasks) {
      const pendingJob = task.jobs.find((j) => j.status === "pending");
      if (!pendingJob) continue;
      g.still_blocked.set(task.canvas_id, {
        canvas_id: task.canvas_id,
        project_id: task.project_id,
        project_name: task.project_name,
        title: task.title,
        job_id: pendingJob.id,
        job_status: pendingJob.status,
        detail: "任务处于 pending 等待领取，受平台全局暂停领取影响。",
        updated_at: pendingJob.created_at,
      });
    }
  } else if (platform.lastPauseWindowStart && platform.lastPauseWindowEnd) {
    const pauseStartMs = Date.parse(platform.lastPauseWindowStart);
    const pauseEndMs = Date.parse(platform.lastPauseWindowEnd);
    const evidence = `平台全局暂停领取已于 ${platform.lastPauseWindowEnd} 恢复（原暂停区间 ${platform.lastPauseWindowStart} ~ ${platform.lastPauseWindowEnd}）`;
    for (const task of tasks) {
      // Find jobs that existed before pause ended and were not already finished before pause started.
      const affectedJobs = task.jobs.filter((j) => {
        const createdMs = Date.parse(j.created_at);
        const finishedMs = j.finished_at ? Date.parse(j.finished_at) : null;
        return Number.isFinite(createdMs)
          && createdMs <= pauseEndMs
          && (finishedMs === null || finishedMs >= pauseStartMs);
      });
      if (affectedJobs.length === 0) continue;
      const latestJob = [...task.jobs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (!latestJob) continue;
      const g = ensureGroup("platform_claims_paused", "平台全局暂停领取", "recovered", evidence);
      const progressedAfterResume =
        ACTIVE_PROGRESSION_STATUSES.has(latestJob.status)
        && !task.canvas_paused
        && !task.hub_paused
        && (
          (latestJob.claimed_at !== null && Date.parse(latestJob.claimed_at) >= pauseEndMs)
          || (latestJob.started_at !== null && Date.parse(latestJob.started_at) >= pauseEndMs)
          || (latestJob.finished_at !== null && Date.parse(latestJob.finished_at) >= pauseEndMs && latestJob.status === "succeeded")
        );
      if (progressedAfterResume) {
        g.resumed.set(task.canvas_id, {
          canvas_id: task.canvas_id,
          project_id: task.project_id,
          project_name: task.project_name,
          title: task.title,
          job_id: latestJob.id,
          job_status: latestJob.status,
          detail: `平台恢复领取后已推进至 ${latestJob.status}。`,
          updated_at: latestJob.finished_at ?? latestJob.started_at ?? latestJob.claimed_at ?? latestJob.created_at,
        });
      } else if (!ACTIVE_PROGRESSION_STATUSES.has(latestJob.status) || task.canvas_paused || task.hub_paused) {
        const blockDetail = task.canvas_paused
          ? "平台已恢复，但该任务画布仍处于手动暂停状态。"
          : task.hub_paused
            ? `平台已恢复，但 Hub 仍暂停（${task.hub_paused_reason ?? "待人工处理"}）。`
            : `平台已恢复，但任务最新 Job 仍停留在 ${latestJob.status}（未自动恢复推进）。`;
        g.still_blocked.set(task.canvas_id, {
          canvas_id: task.canvas_id,
          project_id: task.project_id,
          project_name: task.project_name,
          title: task.title,
          job_id: latestJob.id,
          job_status: latestJob.status,
          detail: blockDetail,
          updated_at: latestJob.finished_at ?? latestJob.created_at,
        });
      }
    }
  }

  // 2. Worker node dispatch paused.
  if (platform.pausedWorkerCount > 0) {
    const g = ensureGroup(
      "worker_dispatch_paused",
      "执行节点（Worker）停派",
      "active",
      `当前有 ${platform.pausedWorkerCount} 个执行节点停派（${platform.pausedWorkerNames.slice(0, 5).join(", ")}）`,
    );
    for (const task of tasks) {
      const pendingJob = task.jobs.find((j) => j.status === "pending");
      if (!pendingJob) continue;
      g.still_blocked.set(task.canvas_id, {
        canvas_id: task.canvas_id,
        project_id: task.project_id,
        project_name: task.project_name,
        title: task.title,
        job_id: pendingJob.id,
        job_status: pendingJob.status,
        detail: "受执行节点停派影响，任务处于待领取状态。",
        updated_at: pendingJob.created_at,
      });
    }
  }

  // 3. Task-level historical/active platform fault classification (OpenSandbox, image, gateway, disk).
  const isPlatformCauseCurrentlyActive = (code: string): boolean => {
    if (code === "opensandbox_create_circuit_open") return platform.opensandboxCreateCircuitState !== "closed";
    if (code === "opensandbox_unavailable") return platform.opensandboxHealthLevel === "error" || platform.opensandboxUploadCircuitState !== "closed";
    if (code === "host_disk_pressure") return platform.hostDiskLevel === "error" || platform.hostDiskLevel === "unknown";
    return false;
  };

  for (const task of tasks) {
    const orderedJobs = [...task.jobs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const latestJob = orderedJobs[orderedJobs.length - 1];
    if (!latestJob) continue;

    // Find the latest job that suffered a platform-classified failure/stall.
    let lastPlatformFault: { job: TaskBlockerInput["jobs"][number]; cause: { code: string; label: string }; index: number } | null = null;
    for (let i = orderedJobs.length - 1; i >= 0; i--) {
      const job = orderedJobs[i];
      if (job.status === "failed" || job.status === "timeout" || job.status === "orphan" || (job.status !== "succeeded" && job.error)) {
        const cause = classifyJobPlatformCause(job.error, job.attempt_error_code);
        if (cause) {
          lastPlatformFault = { job, cause, index: i };
          break;
        }
      }
    }
    if (!lastPlatformFault) continue;

    const active = isPlatformCauseCurrentlyActive(lastPlatformFault.cause.code);
    const evidence = active
      ? `平台当前仍检测到 ${lastPlatformFault.cause.label} 异常`
      : `平台健康探针/熔断器当前已恢复正常，以下任务曾受 ${lastPlatformFault.cause.label} 影响`;
    const g = ensureGroup(
      lastPlatformFault.cause.code,
      lastPlatformFault.cause.label,
      active ? "active" : "recovered",
      evidence,
    );

    const laterProgressed =
      lastPlatformFault.index < orderedJobs.length - 1
      && ACTIVE_PROGRESSION_STATUSES.has(latestJob.status)
      && !task.canvas_paused
      && !task.hub_paused;

    if (laterProgressed) {
      g.resumed.set(task.canvas_id, {
        canvas_id: task.canvas_id,
        project_id: task.project_id,
        project_name: task.project_name,
        title: task.title,
        job_id: latestJob.id,
        job_status: latestJob.status,
        detail: `故障后已通过后续运行 ${latestJob.id.slice(0, 8)} 恢复至 ${latestJob.status}。`,
        updated_at: latestJob.finished_at ?? latestJob.started_at ?? latestJob.created_at,
      });
    } else {
      g.still_blocked.set(task.canvas_id, {
        canvas_id: task.canvas_id,
        project_id: task.project_id,
        project_name: task.project_name,
        title: task.title,
        job_id: latestJob.id,
        job_status: latestJob.status,
        detail: `${active ? "平台异常持续中" : "平台已恢复但该任务仍停滞"}（${latestJob.status}${lastPlatformFault.job.error ? `: ${lastPlatformFault.job.error.slice(0, 120)}` : ""}）。`,
        updated_at: latestJob.finished_at ?? latestJob.created_at,
      });
    }
  }

  const result: SharedPlatformBlockerGroup[] = [];
  for (const g of groups.values()) {
    const stillBlocked = [...g.still_blocked.values()];
    const resumed = [...g.resumed.values()];
    const affectedTotal = stillBlocked.length + resumed.length;
    // Always surface active platform blockers even with 0 pending tasks, or any group with >=1 affected task.
    if (affectedTotal === 0 && g.platform_status !== "active") continue;
    result.push({
      cause_code: g.cause_code,
      cause_label: g.cause_label,
      platform_status: g.platform_status,
      platform_evidence: [...g.platform_evidence],
      affected_total: affectedTotal,
      still_blocked_count: stillBlocked.length,
      resumed_count: resumed.length,
      still_blocked_tasks: stillBlocked,
      resumed_tasks: resumed,
    });
  }

  return result.sort((a, b) => {
    if (a.platform_status !== b.platform_status) return a.platform_status === "active" ? -1 : 1;
    if (a.still_blocked_count !== b.still_blocked_count) return b.still_blocked_count - a.still_blocked_count;
    return b.affected_total - a.affected_total;
  });
}

const TASK_CONTRACT_SHA256_RE = /^sha256:[a-f0-9]{64}$/;

export function isValidTaskContractSha256(value: string | null | undefined): value is string {
  return typeof value === "string" && TASK_CONTRACT_SHA256_RE.test(value);
}

export interface AcceptedFindingBindingMeta {
  id: string;
  fingerprint: string;
  created_at: string;
  confirmed_at: string | null;
  source_contract_sha256: string | null;
  source_contract_invalid: boolean;
  admission_contract_sha256: string | null;
}

export interface TaskReportBindingInput {
  report: {
    status: string;
    summary_json: Record<string, unknown>;
    created_at: string;
  };
  contractSha256: string | null;
  contractInvalid: boolean;
  acceptanceBasis: VerdictEvaluationResult["acceptance_basis"];
  satisfiedCriteriaCount: number;
  latestReviewMs: number;
  acceptedFindings: readonly AcceptedFindingBindingMeta[];
}

export interface FindingReportBindingInput {
  report: {
    finding_id: string;
    status: string;
    summary_json: Record<string, unknown>;
    created_at: string;
  };
  contractSha256: string | null;
  contractInvalid: boolean;
  acceptanceBasis: VerdictEvaluationResult["acceptance_basis"];
  latestReviewMs?: number;
  acceptedFinding: AcceptedFindingBindingMeta | null;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function matchesContractDigest(
  expectedContractSha: string | null,
  contractInvalid: boolean,
  reportContractSha: string | null,
): boolean {
  if (contractInvalid) return false;
  if (expectedContractSha !== null) {
    return (
      isValidTaskContractSha256(expectedContractSha)
      && isValidTaskContractSha256(reportContractSha)
      && reportContractSha === expectedContractSha
    );
  }
  if (reportContractSha !== null && !isValidTaskContractSha256(reportContractSha)) {
    return false;
  }
  return true;
}

function findingMatchesFrozenContract(
  finding: AcceptedFindingBindingMeta,
  expectedContractSha: string | null,
  contractInvalid: boolean,
): boolean {
  if (contractInvalid || finding.source_contract_invalid) return false;
  if (expectedContractSha !== null) {
    if (!isValidTaskContractSha256(expectedContractSha)) return false;
    if (!isValidTaskContractSha256(finding.source_contract_sha256)) return false;
    if (finding.source_contract_sha256 !== expectedContractSha) return false;
    if (finding.admission_contract_sha256 !== null && finding.admission_contract_sha256 !== expectedContractSha) {
      return false;
    }
    return true;
  }
  if (finding.source_contract_sha256 !== null && !isValidTaskContractSha256(finding.source_contract_sha256)) {
    return false;
  }
  if (finding.admission_contract_sha256 !== null && !isValidTaskContractSha256(finding.admission_contract_sha256)) {
    return false;
  }
  return true;
}

/**
 * Determine whether the latest task_report is cryptographically & structurally bound
 * to the canvas's frozen task_contract and current delivery/acceptance result.
 * Any missing, malformed, or mismatched contract digest fails closed (moves citations to background).
 */
export function isTaskReportBoundToDelivery(input: TaskReportBindingInput): boolean {
  const { report, contractSha256, contractInvalid, acceptanceBasis, satisfiedCriteriaCount, latestReviewMs, acceptedFindings } = input;
  if (report.status !== "succeeded") return false;
  if (report.summary_json.asset_citations_recorded !== true) return false;

  const reportOutcome = asPlainRecord(report.summary_json.task_outcome);
  const reportContractSha = asNonEmptyString(reportOutcome.task_contract_sha256);
  if (!matchesContractDigest(contractSha256, contractInvalid, reportContractSha)) return false;

  const reportMs = Date.parse(report.created_at);
  if (!Number.isFinite(reportMs)) return false;

  if (acceptanceBasis === "goal_review") {
    if (reportOutcome.result_semantics !== "task_outcome_review") return false;
    if (Number(reportOutcome.satisfied_criterion_count ?? 0) < satisfiedCriteriaCount) return false;
    if (latestReviewMs > 0 && reportMs < latestReviewMs) return false;
    return true;
  }

  if (acceptanceBasis === "finding_verify") {
    if (acceptedFindings.length === 0) return false;
    if (!acceptedFindings.every((f) => findingMatchesFrozenContract(f, contractSha256, contractInvalid))) return false;
    if (Number(report.summary_json.confirmed_count ?? 0) < acceptedFindings.length) return false;
    const latestFindingMs = acceptedFindings.reduce((maxMs, f) => {
      const ts = f.confirmed_at ?? f.created_at;
      const ms = Date.parse(ts);
      return Number.isFinite(ms) ? Math.max(maxMs, ms) : maxMs;
    }, 0);
    if (latestFindingMs > 0 && reportMs < latestFindingMs) return false;
    return true;
  }

  // Non-accepted delivery (e.g., insufficient_evidence / not_satisfied):
  // still requires succeeded + asset_citations_recorded=true + exact contract digest match above.
  return true;
}

/**
 * Determine whether a finding_report is strictly bound to an accepted Finding's
 * result identity (finding_id + fingerprint) AND frozen task_contract digest.
 * Any missing, malformed, or mismatched digest or identity fails closed (moves citations to background).
 */
export function isFindingReportBoundToDelivery(input: FindingReportBindingInput): boolean {
  const { report, contractSha256, contractInvalid, acceptanceBasis, acceptedFinding } = input;
  if (acceptanceBasis !== "finding_verify" && acceptanceBasis !== "goal_review") return false;
  if (!acceptedFinding || report.finding_id !== acceptedFinding.id) return false;
  if (report.status !== "succeeded") return false;
  if (report.summary_json.asset_citations_recorded !== true) return false;

  if (asNonEmptyString(report.summary_json.finding_id) !== acceptedFinding.id) return false;
  if (asNonEmptyString(report.summary_json.fingerprint) !== acceptedFinding.fingerprint) return false;

  const reportMs = Date.parse(report.created_at);
  if (!Number.isFinite(reportMs)) return false;
  const findingAcceptanceMs = Date.parse(acceptedFinding.confirmed_at ?? acceptedFinding.created_at);
  if (Number.isFinite(findingAcceptanceMs) && reportMs < findingAcceptanceMs) return false;
  if (acceptanceBasis === "goal_review" && (input.latestReviewMs ?? 0) > 0 && reportMs < (input.latestReviewMs ?? 0)) {
    return false;
  }

  if (!findingMatchesFrozenContract(acceptedFinding, contractSha256, contractInvalid)) return false;

  const reportOutcome = asPlainRecord(report.summary_json.task_outcome);
  const reportContractSha = asNonEmptyString(reportOutcome.task_contract_sha256);
  const requiredContractSha = contractSha256 ?? acceptedFinding.source_contract_sha256;
  if (!matchesContractDigest(requiredContractSha, contractInvalid, reportContractSha)) return false;

  return true;
}
