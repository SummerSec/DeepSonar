import { insertAuditLog } from "./audit-write.js";
import type { SqlExecutor } from "./db-types.js";
import { inc } from "./metrics.js";
import { VerificationEscalationRule } from "./verification-escalation-rule.js";
import { isVerifyPolicyGapReason, type VerifySettleTerminal } from "./verify-terminal.js";

const action = "finding.verification_escalation";

export function escalationCategory(reason: string) {
  switch (reason.trim()) {
    case "verify_needs_human":
    case "business_decision": return "risk_acceptance";
    case "credential":
    case "external_authorization": return "external_input_missing";
    case "missing_device":
    case "capability_limit": return "capability_limit";
    case "verify_no_progress": return "evidence_unobtainable";
    default: return isVerifyPolicyGapReason(reason) ? "policy_gap" : null;
  }
}

async function threshold(tx: SqlExecutor) {
  const [row] = await tx`SELECT rules_json->'verification_escalation' AS rule,
    rules_json ? 'verification_escalation' AS configured FROM global_settings WHERE id='global'`;
  if (!row?.configured) return 5;
  return VerificationEscalationRule.parse(row.rule).policy_gap_promote_threshold;
}

export type EscalationDecision = {
  category: NonNullable<ReturnType<typeof escalationCategory>>;
  outcome: "needs_human" | "policy_gap";
  fresh: boolean;
};

export function observeEscalation(decision: EscalationDecision | null | undefined) {
  if (!decision?.fresh || decision.outcome !== "policy_gap") return;
  inc("deepsonar_verify_policy_gap_total");
  inc("deepsonar_verify_policy_gap_by_category_total", { category: decision.category });
}

export function escalationFields(decision: EscalationDecision | null | undefined) {
  return decision ? { escalation_category: decision.category, escalation_outcome: decision.outcome } : {};
}

type Sample = { projectId: string; findingId: string; roundId?: string; reason: string; status: VerifySettleTerminal };

// Call inside the same transaction as the round and blocker. Serialize even across
// different canvases in a project. Manual operator decisions do not enter this path.
export async function assessEscalation(tx: SqlExecutor, sample: Sample): Promise<EscalationDecision | null> {
  const { projectId, findingId, roundId, reason, status } = sample;
  const category = escalationCategory(reason);
  if (!category || (status !== "needs_human" && category !== "policy_gap")) return null;
  await tx`SELECT pg_advisory_xact_lock(hashtextextended('verify-escalation:' || ${projectId}::text, 0))`;
  const event = roundId ?? findingId;
  const [prior] = await tx`SELECT after_json->>'outcome' AS outcome
    FROM audit_logs WHERE project_id=${projectId} AND action=${action} AND result='ok'
      AND resource_id=${findingId} AND after_json->>'event_id'=${event}
      AND after_json->>'category'=${category} ORDER BY id DESC LIMIT 1`;
  if (prior) return { category, outcome: prior.outcome === "needs_human" ? "needs_human" : "policy_gap", fresh: false };

  const limit = await threshold(tx);
  const [row] = await tx`SELECT count(*)::int AS count FROM audit_logs
    WHERE project_id=${projectId} AND action=${action} AND result='ok'
      AND at >= date_trunc('day',now(),'UTC') AND at < date_trunc('day',now(),'UTC') + interval '24 hours'
      AND after_json->>'category'=${category}`;
  const count = Number(row.count) + 1;
  const gap = category === "policy_gap" || count >= limit;
  const outcome = gap ? "policy_gap" : "needs_human";
  await insertAuditLog(tx, {
    action, projectId, resourceType: "finding", resourceId: findingId,
    after: { category, event_id: event, round_id: roundId ?? null, count, threshold: limit, outcome },
  });
  return { category, outcome, fresh: true };
}

export async function readEscalations(tx: SqlExecutor, projectId: string) {
  const categories = await tx`WITH samples AS (
    SELECT resource_id, after_json->>'category' AS category, after_json->>'outcome' AS outcome,
      row_number() OVER (PARTITION BY after_json->>'category' ORDER BY id DESC) AS position
    FROM audit_logs WHERE project_id=${projectId} AND action=${action} AND result='ok'
      AND at >= date_trunc('day',now(),'UTC') AND at < date_trunc('day',now(),'UTC') + interval '24 hours'
  ) SELECT category, count(*)::int AS instances,
      (count(*) FILTER (WHERE outcome='policy_gap'))::int AS policy_gaps,
      jsonb_agg(resource_id ORDER BY position) FILTER (WHERE position <= 5) AS sample_finding_ids
    FROM samples GROUP BY category ORDER BY category`;
  return { window: "utc_day", policy_gap_promote_threshold: await threshold(tx), categories };
}
