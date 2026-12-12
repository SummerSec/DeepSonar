/**
 * Verify 证据快照类型、证据签名与 verification_state 投影构造。
 */
import {
  strategyAuditFields,
  type FactFirstGateResult,
  type FactFirstRecord,
  type VerificationStrategyDecision,
} from "./verify-fact-gate.js";

export interface EvidenceSnapshot {
  review: Array<Record<string, unknown>>;
  test: Array<Record<string, unknown>>;
  facts: FactFirstRecord[];
  missing: string[];
  conflicting_node_ids: string[];
  qualified: boolean;
  reason?: string;
  gate?: FactFirstGateResult;
  strategy?: Record<string, unknown>;
  confirmation_context?: Record<string, unknown>;
  vulnology?: Record<string, unknown>;
}

export type VerificationEligibility =
  | "eligible"
  | "waiting_evidence"
  | "blocked"
  | "below_min_verify_severity";

export function evidenceSignature(
  evidence: Pick<EvidenceSnapshot, "review" | "test" | "missing">,
): string {
  return JSON.stringify({
    review: evidence.review.map((row) => row.node_id).sort(),
    test: evidence.test.map((row) => row.node_id).sort(),
    missing: [...evidence.missing].sort(),
  });
}

export function verificationState(
  eligibility: VerificationEligibility,
  evidence: EvidenceSnapshot,
  strategy: VerificationStrategyDecision,
): Record<string, unknown> {
  return {
    eligibility,
    strategy: strategyAuditFields(strategy),
    missing_evidence: strategy.required_missing,
    advisory_missing: strategy.advisory_missing,
    evidence_signature: evidenceSignature({
      review: evidence.review,
      test: evidence.test,
      missing: strategy.required_missing,
    }),
    ...(evidence.vulnology ? { vulnology: evidence.vulnology } : {}),
    strategy_id: strategy.strategy_id,
    strategy_version: strategy.strategy_version,
    updated_at: new Date().toISOString(),
  };
}
