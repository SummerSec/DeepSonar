/**
 * #1181: staged recovery admission. No background scan or default production
 * enqueue port: until the Dispatcher transaction/checkpoint contract is proven,
 * callers must supply an explicitly scoped set of Jobs and a database-local port.
 * Cleanup evidence is not replay authorization.
 */
import type { sql } from "../../db.js";
import { decideReplay, replayRuleFor, type ReplayVerdict } from "./replay-licence.js";

export const RECOVERY_RESUMED_ACTION = "job.recovery_resumed";
export const RECOVERY_CLAIMED_ACTION = "job.recovery_claimed";
export const RECOVERY_RELEASED_ACTION = "job.recovery_claim_released";

export interface RecoveryFacts {
  type: string;
  attemptId: string | null;
  currentPty: boolean;
  eligibleState: boolean;
  replayAuthorized: boolean;
  oldExecutionExited: boolean;
  alreadyResumed: boolean;
  unknownExternalEffect: boolean;
}

interface FactRow {
  type: string;
  attempt_id: string | null;
  attempt_no: number | null;
  current_pty: boolean;
  eligible_state: boolean;
  replay_authorized: boolean;
  cleanup_confirmed: boolean;
  unknown_effect: boolean;
  resumed: boolean;
}

export async function readRecoveryFacts(db: typeof sql, jobId: string): Promise<RecoveryFacts | null> {
  const [row] = await db<FactRow[]>`
    WITH latest AS (
      SELECT * FROM job_attempts WHERE job_id = ${jobId}
      ORDER BY attempt_no DESC LIMIT 1
    ), evidence AS (
      SELECT l.after_json AS observation, c.after_json AS cleanup
      FROM latest p
      JOIN jobs j ON j.id = p.job_id
      JOIN job_attempt_effects e ON e.job_id = j.id AND e.attempt_id = p.id
        AND e.effect_kind = 'agent_run' AND e.effect_id = 'agent_run:' || p.attempt_no::text
        AND e.resource_identity_json->>'sandbox_id' = p.sandbox_id
      JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.intent_json->'host_process_audits') = 'array'
          THEN e.intent_json->'host_process_audits' ELSE '[]'::jsonb END
      ) ref ON true
      JOIN audit_logs l ON l.id::text = ref->>'audit_id'
        AND l.actor_type = 'system' AND l.actor_id = 'scheduler'
        AND l.action = 'job.runtime_process' AND l.result = 'ok'
        AND l.project_id = j.project_id AND l.resource_type = 'job' AND l.resource_id = j.id::text
        AND l.after_json->>'schema' = 'deepsonar.runtime-process/v1'
        AND l.after_json->>'job_id' = j.id::text AND l.after_json->>'attempt_id' = p.id::text
        AND l.after_json->>'sandbox_id' = p.sandbox_id AND l.after_json->>'effect_id' = e.effect_id
        AND l.after_json->>'process_sequence' = ref->>'sequence'
        AND l.after_json->'process_id' = ref->'process_id'
      LEFT JOIN audit_logs c ON c.id::text = e.intent_json->>'host_cleanup_audit_id'
        AND c.actor_type = 'system' AND c.actor_id = 'scheduler'
        AND c.action = 'job.runtime_cleanup' AND c.result = 'ok'
        AND c.project_id = j.project_id AND c.resource_type = 'job' AND c.resource_id = j.id::text
        AND c.after_json->>'schema' = 'deepsonar.runtime-cleanup/v1'
        AND c.after_json->>'job_id' = j.id::text AND c.after_json->>'attempt_id' = p.id::text
        AND c.after_json->>'sandbox_id' = p.sandbox_id AND c.after_json->>'effect_id' = e.effect_id
        AND c.after_json->>'observation_audit_id' = l.id::text
        AND c.after_json->>'outcome' = 'confirmed'
    ), interrupted AS (
      SELECT * FROM evidence
      WHERE observation->>'source' = 'opensandbox_pty'
        AND observation->>'phase' = 'stream'
        AND observation->>'termination' IN ('transport_closed', 'transport_error')
        AND observation->>'host_kill_requested' = 'false'
        AND observation->>'close_requested' = 'false'
        AND observation->>'exit_code' IS NULL
    )
    SELECT j.type, latest.id::text AS attempt_id, latest.attempt_no,
      COALESCE(latest.status = 'failed' AND latest.phase = 'terminal'
        AND (COALESCE(latest.error, '') ~ '^OPENSANDBOX_PTY_TRANSPORT_(ERROR|CLOSED)(:|$)'
          OR COALESCE(latest.outcome_json->>'reason', '') ~ '^OPENSANDBOX_PTY_TRANSPORT_(ERROR|CLOSED)(:|$)')
        AND EXISTS (SELECT 1 FROM interrupted), false) AS current_pty,
      COALESCE(j.status = 'failed' AND latest.status = j.status AND NOT latest.cancel_requested
        AND j.sandbox_id IS NULL AND j.execution_deadline_at > now(), false) AS eligible_state,
      COALESCE(latest.replay_policy = 'safe' AND NOT EXISTS (
        SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id AND e.replay_policy <> 'safe'
      ), false) AS replay_authorized,
      EXISTS (SELECT 1 FROM interrupted WHERE cleanup IS NOT NULL) AS cleanup_confirmed,
      EXISTS (SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id
        AND e.status IN ('effect_pending','unknown')) AS unknown_effect,
      EXISTS (
        SELECT 1 FROM audit_logs a WHERE a.resource_type = 'job' AND a.resource_id = j.id::text
          AND a.actor_type = 'system' AND a.actor_id = 'scheduler'
          AND a.result = 'ok' AND (
            a.action = ${RECOVERY_RESUMED_ACTION} OR
            (a.action = ${RECOVERY_CLAIMED_ACTION} AND NOT EXISTS (
              SELECT 1 FROM audit_logs r WHERE r.resource_type = 'job' AND r.resource_id = j.id::text
                AND r.actor_type = 'system' AND r.actor_id = 'scheduler' AND r.result = 'ok'
                AND r.action = ${RECOVERY_RELEASED_ACTION} AND r.id > a.id
                AND r.after_json->>'claim_id' = a.id::text
                AND r.after_json->>'attempt_id' = a.after_json->>'attempt_id'
            ))
          )
      ) AS resumed
    FROM jobs j LEFT JOIN latest ON true WHERE j.id = ${jobId}`;
  if (!row) return null;
  return {
    type: String(row.type),
    attemptId: row.attempt_id,
    currentPty: row.current_pty === true,
    eligibleState: row.eligible_state === true,
    replayAuthorized: row.replay_authorized === true,
    oldExecutionExited: row.cleanup_confirmed === true,
    alreadyResumed: row.resumed === true || Number(row.attempt_no ?? 1) > 1,
    unknownExternalEffect: row.unknown_effect === true,
  };
}

export interface RecoveryDecision {
  verdict: ReplayVerdict;
  facts: RecoveryFacts;
  claimId?: string;
}

function admission(facts: RecoveryFacts): ReplayVerdict {
  const denied = (reason: string): ReplayVerdict => ({ action: "needs_human", reason });
  if (!facts.currentPty) return denied("无法确认当前执行因 PTY 传输中断");
  if (!facts.eligibleState) return denied("任务状态、取消标记、资源或截止时间不允许恢复");
  if (!facts.replayAuthorized) return denied("缺少持久重放许可（replay_policy=never 或未授权）");
  return decideReplay(facts);
}

export async function decideAndClaimRecovery(db: typeof sql, jobId: string): Promise<RecoveryDecision | null> {
  return db.begin(async raw => {
    const tx = raw as unknown as typeof sql;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`recovery-licence:${jobId}`}))`;
    // Follow canonical Canvas -> Job -> Attempt -> effects order.
    const [locator] = await tx`SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
    if (!locator?.canvas_id) return null;
    await tx`SELECT id FROM canvases WHERE id = ${String(locator.canvas_id)} FOR UPDATE`;
    await tx`SELECT id FROM jobs WHERE id = ${jobId} FOR UPDATE`;
    await tx`SELECT id FROM job_attempts WHERE job_id = ${jobId} ORDER BY attempt_no FOR UPDATE`;
    await tx`SELECT id FROM job_attempt_effects WHERE job_id = ${jobId} ORDER BY id FOR UPDATE`;
    const facts = await readRecoveryFacts(tx, jobId);
    if (!facts) return null;
    const verdict = admission(facts);
    if (verdict.action !== "resume_once") return { verdict, facts };
    const [claimed] = await tx`
      INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
      VALUES ('system', 'scheduler', ${RECOVERY_CLAIMED_ACTION}, 'job', ${jobId}, 'ok',
        ${tx.json({ job_id: jobId, attempt_id: facts.attemptId, type: facts.type, rule: replayRuleFor(facts.type) })})
      RETURNING id`;
    if (!claimed) throw new Error("RECOVERY_CLAIM_MISSING");
    return { verdict, facts, claimId: String(claimed.id) };
  });
}

export interface AutoRecoveryResult {
  resumed: boolean;
  reason: string;
}

export type RequeueOutcome = { kind?: string } & Record<string, unknown>;
/** Explicit staging port; must operate on the supplied isolated DB and attempt. */
export type RequeuePort = (jobId: string, attemptId: string) => Promise<RequeueOutcome | void>;
const REJECTED_KINDS = new Set(["not_found", "not_resumable", "snapshot_stale", "target_authorization_blocked"]);

export async function autoRecoverJob(db: typeof sql, jobId: string, requeue: RequeuePort): Promise<AutoRecoveryResult> {
  const decision = await decideAndClaimRecovery(db, jobId);
  if (!decision) return { resumed: false, reason: "任务不存在或缺少 Canvas" };
  if (decision.verdict.action !== "resume_once") return { resumed: false, reason: decision.verdict.reason };
  const { claimId, facts } = decision;
  if (!claimId || !facts.attemptId) return { resumed: false, reason: "结果不明，需人工确认" };

  const writeAudit = async (action: string) => {
    await db`INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
      VALUES ('system', 'scheduler', ${action}, 'job', ${jobId}, 'ok',
        ${db.json({ job_id: jobId, attempt_id: facts.attemptId, claim_id: claimId })})`;
  };
  try {
    const outcome = await requeue(jobId, facts.attemptId);
    const kind = outcome?.kind;
    if (kind && REJECTED_KINDS.has(kind)) {
      await writeAudit(RECOVERY_RELEASED_ACTION);
      return { resumed: false, reason: `入队被拒：${typeof outcome?.error_code === "string" ? outcome.error_code : kind}` };
    }
    if (kind !== "ok") return { resumed: false, reason: "结果不明，需人工确认：返回不是 kind=ok" };
    // A fake success receipt cannot be used as evidence of a state transition.
    const [state] = await db`SELECT j.status, (SELECT id::text FROM job_attempts
      WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) AS attempt_id
      FROM jobs j WHERE j.id = ${jobId}`;
    if (state?.status !== "pending" || state.attempt_id !== facts.attemptId) {
      return { resumed: false, reason: "结果不明，需人工确认：未确认原执行入队" };
    }
    await writeAudit(RECOVERY_RESUMED_ACTION);
    return { resumed: true, reason: decision.verdict.reason };
  } catch {
    // Unknown commit or audit outcome must retain the claim; never imply success.
    return { resumed: false, reason: "结果不明，需人工确认" };
  }
}

/** No historical sweep. The caller must supply a bounded, explicitly authorized scope. */
export async function reconcileAutoRecovery(
  db: typeof sql, jobIds: readonly string[], requeue: RequeuePort,
): Promise<{ resumed: string[]; skipped: { jobId: string; reason: string }[] }> {
  const resumed: string[] = [];
  const skipped: { jobId: string; reason: string }[] = [];
  for (const jobId of new Set(jobIds)) {
    const facts = await readRecoveryFacts(db, jobId);
    if (!facts?.currentPty || facts.alreadyResumed) continue;
    const result = await autoRecoverJob(db, jobId, requeue);
    if (result.resumed) resumed.push(jobId);
    else skipped.push({ jobId, reason: result.reason });
  }
  return { resumed, skipped };
}
