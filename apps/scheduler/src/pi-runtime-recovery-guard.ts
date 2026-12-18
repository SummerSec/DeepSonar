import { readMainTokenAllowance } from "./domains/event-ingestion/model-token-allowance.js";
import { readHistoricalRequestBudget } from "./gateway-request-budget.js";
import { inspectGatewayRequestBudget } from "./gateway-request-policy.js";
import type { sql } from "./db.js";
import { readCompletionExecutionState } from "./domains/platform-api/completion-state.js";

export type PiRecoveryPermission = { allowed: boolean; reason?: string; streamVerified?: true };
type ExecutionState = Awaited<ReturnType<typeof readCompletionExecutionState>>;
type LocalTerminal = { done: unknown; human: unknown; prepared: boolean };

/** Reuse the existing completion/repair authority; never grant new budgets or replay. */
export function piRecoveryPermission(state: ExecutionState, attemptId: string): PiRecoveryPermission {
  if (!attemptId.trim()) return { allowed: false, reason: "attempt_identity_missing" };
  if (!state) return { allowed: false, reason: "inactive" };
  if (state.accepted_terminal === "human") return { allowed: false, reason: "waiting_human" };
  if (state.accepted_terminal === "done") return { allowed: false, reason: "completion_accepted" };
  if (state.blocker === "effects_require_reconciliation") return { allowed: false, reason: "unknown_external_effect" };
  if (state.blocker === "repair_deadline_exhausted" || state.status === "timeout") return { allowed: false, reason: "timeout" };
  if (state.blocker === "repair_budget_exhausted") return { allowed: false, reason: "budget_exhausted" };
  if (state.status === "cancelled") return { allowed: false, reason: "cancelled" };
  if (state.active_attempt_id && state.active_attempt_id !== attemptId) return { allowed: false, reason: "attempt_identity_mismatch" };
  return state.active_attempt_id === attemptId && state.status === "running" && state.blocker === null && state.allowed_actions.includes("correct_proposal")
    ? { allowed: true } : { allowed: false, reason: "inactive" };
}

export function createPiRuntimeRecoveryGuard(
  db: typeof sql, jobId: string, attemptId: string, localTerminal: () => LocalTerminal, gatewayTokenId?: string,
): (kind?: "stream_interrupted") => Promise<PiRecoveryPermission> {
  const local = (): PiRecoveryPermission | undefined => {
    const state = localTerminal();
    if (state.human) return { allowed: false, reason: "waiting_human" };
    if (state.done) return { allowed: false, reason: "completion_accepted" };
    if (state.prepared) return { allowed: false, reason: "terminal_prepared" };
    return undefined;
  };
  return async (kind) => {
    const terminal = local();
    if (terminal) return terminal;
    if (!attemptId.trim()) return { allowed: false, reason: "attempt_identity_missing" };
    if (kind === "stream_interrupted") {
      const verified = gatewayTokenId && await verifiedInterruptedStream(db, jobId, attemptId, gatewayTokenId)
        .catch(() => false);
      if (!verified) return { allowed: false, reason: "stream_unverified" };
    }
    const state = await readCompletionExecutionState(db, jobId);
    // A terminal callback may have committed while the SQL projection was read.
    const permission = local() ?? piRecoveryPermission(state, attemptId);
    return kind === "stream_interrupted" && permission.allowed ? { ...permission, streamVerified: true } : permission;
  };
}

// Only a new turn is eligible. No retry-of, replay or change to the original ledger.
// Match the live main token's current counter, never search backwards for a usable error.
async function verifiedInterruptedStream(db: typeof sql, jobId: string, attemptId: string, tokenId: string): Promise<boolean> {
  const rows = await db`
    SELECT j.agent_snapshot_json, a.after_json AS observation, a.actor_type, a.actor_id,
           l.request_no
    FROM jobs j
    JOIN job_tokens t ON t.job_id=j.id AND t.project_id=j.project_id
    JOIN job_usage_ledger l ON l.job_id=j.id AND l.project_id=j.project_id AND l.job_token_id=t.id
      AND l.attempt_id=${attemptId} AND l.request_no=t.used_requests
    JOIN job_attempt_effects e ON e.job_id=j.id AND e.attempt_id=l.attempt_id AND e.effect_id=l.effect_id
    JOIN audit_logs a ON a.project_id=j.project_id AND a.at>=j.created_at AND a.resource_type='job'
      AND a.resource_id=j.id::text AND a.action='gateway.usage_unconfirmed'
      AND a.after_json->>'attempt_id'=e.attempt_id::text AND a.after_json->>'effect_id'=e.effect_id
    WHERE j.id=${jobId} AND j.agent_snapshot_json->>'agent_cli'='pi'
      AND t.id=${tokenId} AND t.status='active' AND t.expires_at>clock_timestamp() AND t.workload='main'
      AND l.workload='main' AND l.source='gateway_stream' AND l.settlement_status='not_reported'
      AND e.effect_kind='gateway_model_request' AND e.status='settled'
      AND e.intent_json->>'workload'='main' AND e.intent_json->>'upstream_path' IN ('responses','v1/responses','/v1/responses','/responses')
      AND e.resource_identity_json->>'job_token_id'=t.id::text
      AND NOT EXISTS (SELECT 1 FROM job_attempt_effects other WHERE other.job_id=j.id
        AND (other.status='unknown' OR (other.status='effect_pending' AND NOT
          (other.attempt_id=e.attempt_id AND other.effect_kind IN ('agent_run','agent_resume')))
          OR (other.effect_kind='gateway_model_request' AND other.id<>e.id AND other.created_at>=e.created_at)))
    LIMIT 2`;
  const [row] = rows;
  if (!row || rows.length !== 1) return false;
  const audit = row.observation;
  const scan = audit?.scan;
  if (row.actor_type !== "system" || row.actor_id !== "scheduler" || audit?.job_id !== jobId
    || audit.job_token_id !== tokenId || audit.request_no !== row.request_no || audit.workload !== "main"
    || audit.http_status !== 200 || scan?.protocol !== "responses" || scan.sse !== true
    || scan.final_usage_seen !== false || !["upstream_error", "truncated", "invalid_json"].includes(scan.reason)) return false;
  const snapshot = row.agent_snapshot_json;
  const plan = await inspectGatewayRequestBudget(db, jobId, snapshot);
  if ((await readHistoricalRequestBudget(db, jobId, "main", plan, { lock: false })).exhausted) return false;
  await readMainTokenAllowance(db, jobId, snapshot);
  return true; // Gateway still performs authoritative admission under the Job lock.
}
