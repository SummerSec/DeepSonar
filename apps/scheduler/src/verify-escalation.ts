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

type Sample = { projectId: string; findingId: string; roundId?: string; reason: string; status: VerifySettleTerminal };

// Call inside the same transaction as the round and blocker. Serialize even across
// different canvases in a project. Manual operator decisions do not enter this path.
export async function assessEscalation(tx: SqlExecutor, sample: Sample) {
  const { projectId, findingId, roundId, reason, status } = sample;
  const category = escalationCategory(reason);
  if (!category || (status !== "needs_human" && category !== "policy_gap")) return null;
  await tx`SELECT pg_advisory_xact_lock(hashtextextended('verify-escalation:' || ${projectId}::text, 0))`;
  const event = roundId ?? findingId;
  const [prior] = await tx`SELECT after_json->>'outcome' AS outcome
    FROM audit_logs WHERE project_id=${projectId} AND action=${action} AND result='ok'
      AND resource_id=${findingId} AND after_json->>'event_id'=${event}
      AND after_json->>'category'=${category} ORDER BY id DESC LIMIT 1`;
  if (prior) return prior.outcome === "policy_gap" ? category : null;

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
  if (roundId) {
    await tx`UPDATE finding_verification_rounds SET requirements_json = requirements_json ||
      jsonb_build_object('escalation_category', ${category}::text, 'escalation_outcome', ${outcome}::text)
      WHERE id=${roundId} AND finding_id=${findingId}`;
  }
  if (gap) {
    inc("deepsonar_verify_policy_gap_total");
    inc("deepsonar_verify_policy_gap_by_category_total", { category });
  }
  return gap ? category : null;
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
