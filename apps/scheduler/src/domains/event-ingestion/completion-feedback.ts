export interface AnalysisGateEffectReconciliation {
  blocking_count: number;
  truncated: boolean;
  requires_admin_settlement: boolean;
  owner_role: "admin";
  verdict: "requires_admin_settlement" | "active_attempt_owned";
}

/** Fixed-size projection of the existing gate result; never copy finding text or identifiers. */
export function analysisCompleteGateExpected(gate: {
  blockers: readonly string[];
  coverage_frontier?: {
    untested: number;
    in_progress: number;
    tested: number;
    blocked: number;
    ruled_out: number;
    total: number;
  };
  effect_reconciliation?: AnalysisGateEffectReconciliation;
}) {
  const counts = {
    active_work: 0, active_attempt: 0, unsettled_effect: 0, plan_unknown_effect: 0, no_role_work: 0, coverage_frontier_incomplete: 0, finding_not_converged: 0,
    missing_verification_round: 0, missing_human_blocker: 0, open_round: 0, other: 0,
  };
  const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
  const finding = new RegExp(`^finding:${uuid}:(pending|verifying|false_positive|confirmed_without_round|refuted_without_round|inconclusive_without_round|needs_human_without_blocker)$`);
  const round = new RegExp(`^open_round:${uuid}$`);
  let countCapped = false;
  for (const blocker of gate.blockers) {
    let key: keyof typeof counts = "other";
    if (
      blocker === "active_work" ||
      blocker === "active_attempt" ||
      blocker === "unsettled_effect" ||
      blocker === "plan_unknown_effect" ||
      blocker === "no_role_work" ||
      blocker === "coverage_frontier_incomplete"
    ) key = blocker;
    else if (round.test(blocker)) key = "open_round";
    else {
      const match = finding.exec(blocker);
      if (match) key = match[1].endsWith("_without_round") ? "missing_verification_round"
        : match[1] === "needs_human_without_blocker" ? "missing_human_blocker" : "finding_not_converged";
    }
    if (counts[key] < 1000) counts[key]++;
    else countCapped = true;
  }
  const requiresAdminSettlement = gate.effect_reconciliation?.requires_admin_settlement === true;
  return {
    kind: "analysis_complete_gate", observed_counts: counts, count_cap: 1000, count_capped: countCapped,
    counts_scope: "gate_observations_not_inventory",
    ...(gate.coverage_frontier ? { coverage_frontier: gate.coverage_frontier } : {}),
    ...(gate.effect_reconciliation ? { effect_reconciliation: gate.effect_reconciliation } : {}),
    action: requiresAdminSettlement
      ? "当前存在无法自动对账的阻塞外部效果（requires_admin_settlement）：Hub 与人工回复 reconcile 均不能自动结清或重放，须由管理员按宿主证据通过单条见证结清接口处置后再用新 Idempotency-Key 重提；切勿重复空转重提 complete。"
      : "按当前 Job 已有权限补充工作、覆盖前沿验证或人工处理；不得改写结论凑门。缺失项解决后用新 Idempotency-Key 重提；预检不是版本锁，最终写入仍重验。",
  };
}
