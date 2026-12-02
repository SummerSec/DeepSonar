/**
 * #1181: durable PTY recovery facts. Only the real requeue transaction may
 * consume this admission; a cleanup receipt is not permission to replay.
 */
import type { sql } from "../../db.js";
import { SAFE_REPLAY_EFFECT_KINDS } from "../job-attempt/model.js";
import { decideReplay, jobReplayPolicyDenial, type ReplayVerdict } from "./replay-licence.js";
import { readPtyContinuationConsent } from "./pty-continuation-consent.js";
import { readPtyCheckpoint, readPtyCheckpointManifest } from "./pty-checkpoint.js";

export const RECOVERY_RESUMED_ACTION = "job.recovery_resumed";
export const RECOVERY_CLAIMED_ACTION = "job.recovery_claimed";
export const RECOVERY_RELEASED_ACTION = "job.recovery_claim_released";
export const PTY_RECOVERY_EXECUTION_UNAUTHORIZED = "PTY_RECOVERY_EXECUTION_UNAUTHORIZED";

export interface RecoveryFacts {
  type: string;
  attemptId: string | null;
  currentPty: boolean;
  trustedHostKill: boolean;
  eligibleState: boolean;
  replayAuthorized: boolean;
  effectKindsAuthorized: boolean;
  oldExecutionExited: boolean;
  alreadyResumed: boolean;
  unknownExternalEffect: boolean;
  jobReplayPolicyDenial: string;
  /** Independent consent is not an executable grant until checkpoint admission exists. */
  continuationConsent: boolean;
  /** Byte-verified checkpoint for the exact failed predecessor, not an execution grant. */
  checkpointVerified: boolean;
}

interface FactRow {
  type: string;
  attempt_id: string | null;
  attempt_no: number | null;
  current_pty: boolean;
  trusted_host_kill: boolean;
  eligible_state: boolean;
  replay_authorized: boolean;
  effect_kinds_authorized: boolean;
  cleanup_confirmed: boolean;
  unknown_effect: boolean;
  resumed: boolean;
  agent_snapshot_json: unknown;
  sandbox_id: string | null;
  session_id: string | null;
}

export async function readRecoveryFacts(db: typeof sql, jobId: string, checkpointMode: "material" | "manifest" = "material"): Promise<RecoveryFacts | null> {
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
        AND l.after_json->>'source' = 'opensandbox_pty'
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
        AND e.intent_json->'host_cleanup'->>'state' = 'confirmed'
        AND e.intent_json->'host_cleanup'->>'schema' = 'deepsonar.runtime-cleanup/v1'
        AND e.intent_json->'host_cleanup'->>'sandbox_id' = p.sandbox_id
        AND e.intent_json->'host_cleanup'->>'attempt_id' = p.id::text
        AND e.intent_json->'host_cleanup'->>'observation_audit_id' = l.id::text
        AND e.status = 'settled'
        AND e.settlement_json->>'result' = 'applied_run_terminated'
        AND e.settlement_json->>'reconciled_by' = 'runtime-process-cleanup'
        AND e.settlement_json->'sandbox_destroyed' = 'true'::jsonb
        AND e.settlement_json->'runtime_grants_revoked' = 'true'::jsonb
        AND e.settlement_json->>'cleanup_audit_id' = c.id::text
        AND NOT EXISTS (SELECT 1 FROM worker_sandbox_leases w WHERE w.sandbox_id=p.sandbox_id
          OR w.job_id=j.id::text OR w.attempt_id=p.id::text)
        AND NOT EXISTS (SELECT 1 FROM job_tokens t WHERE t.job_id=j.id AND t.status='active')
        AND NOT EXISTS (SELECT 1 FROM job_capability_tokens t WHERE t.job_id=j.id AND t.revoked_at IS NULL)
    ), interrupted AS (
      SELECT * FROM evidence
      WHERE observation->>'phase' = 'stream'
        AND observation->>'termination' IN ('transport_closed', 'transport_error')
        AND observation->>'host_kill_requested' = 'false'
        AND observation->>'close_requested' = 'false'
        AND observation->>'exit_code' IS NULL
    )
    SELECT j.type, j.agent_snapshot_json, latest.id::text AS attempt_id, latest.attempt_no,
      latest.sandbox_id, latest.session_id,
      COALESCE(latest.status = 'failed' AND latest.phase = 'terminal'
        AND (COALESCE(latest.error, '') ~ '^OPENSANDBOX_PTY_TRANSPORT_(ERROR|CLOSED)(:|$)'
          OR COALESCE(latest.outcome_json->>'reason', '') ~ '^OPENSANDBOX_PTY_TRANSPORT_(ERROR|CLOSED)(:|$)')
        AND EXISTS (SELECT 1 FROM interrupted), false) AS current_pty,
      EXISTS (SELECT 1 FROM evidence WHERE observation->>'termination' = 'host_kill'
        AND observation->'host_kill_requested' = 'true'::jsonb) AS trusted_host_kill,
      COALESCE(j.status = 'failed' AND latest.status = j.status AND NOT latest.cancel_requested
        AND j.sandbox_id IS NULL AND j.execution_deadline_at > now(), false) AS eligible_state,
      COALESCE(latest.replay_policy = 'safe' AND NOT EXISTS (
        SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id AND e.replay_policy <> 'safe'
      ), false) AS replay_authorized,
      NOT EXISTS (
        SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id
          AND e.effect_kind <> ALL(${[...SAFE_REPLAY_EFFECT_KINDS]}::text[])
      ) AS effect_kinds_authorized,
      EXISTS (SELECT 1 FROM evidence WHERE cleanup IS NOT NULL) AS cleanup_confirmed,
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
  const trustedHostKill = row.trusted_host_kill === true;
  const currentPty = row.current_pty === true && !trustedHostKill;
  const consent = await readPtyContinuationConsent(db, jobId);
  const checkpoint = consent && currentPty && row.cleanup_confirmed && row.attempt_id && row.sandbox_id && row.session_id
    ? await (checkpointMode === "manifest" ? readPtyCheckpointManifest : readPtyCheckpoint)(db,
      {jobId,attemptId:row.attempt_id,sandboxId:row.sandbox_id,sessionId:row.session_id}) : null;
  return {
    type: String(row.type),
    attemptId: row.attempt_id,
    currentPty,
    trustedHostKill,
    eligibleState: row.eligible_state === true,
    replayAuthorized: row.replay_authorized === true,
    effectKindsAuthorized: row.effect_kinds_authorized === true,
    oldExecutionExited: row.cleanup_confirmed === true,
    alreadyResumed: row.resumed === true || Number(row.attempt_no ?? 1) > 1,
    unknownExternalEffect: row.unknown_effect === true,
    jobReplayPolicyDenial: checkpoint ? "断点已校验，但尚未接入受治理的续做消费协议" : consent ? "已记录独立续做许可，但无可校验自动 checkpoint" : jobReplayPolicyDenial(row.agent_snapshot_json, String(row.type)),
    continuationConsent: consent !== null,
    checkpointVerified: checkpoint !== null,
  };
}

/** Caller holds Dispatcher admission, Canvas, budget root, Job, Attempt and effect locks. */
export function recoveryAdmission(facts: RecoveryFacts | null, expectedAttemptId: string): ReplayVerdict {
  const denied = (reason: string): ReplayVerdict => ({ action: "needs_human", reason });
  if (!facts || facts.attemptId !== expectedAttemptId) return denied("执行归属已改变");
  if (facts.trustedHostKill) return denied("宿主主动终止，不得自动恢复");
  if (!facts.currentPty) return denied("无法确认当前执行因 PTY 传输中断");
  if (!facts.eligibleState) return denied("任务状态、取消标记、资源或截止时间不允许恢复");
  if (!facts.replayAuthorized) return denied("缺少持久重放许可（replay_policy=never 或未授权）");
  const verdict = decideReplay(facts);
  if (verdict.action !== "resume_once") return verdict;
  // A SQL row cannot override the effect-kind contract. In particular the
  // current kernel does not declare agent_run safe, even if a fixture sets it.
  if (!facts.effectKindsAuthorized) return denied("效果类型未声明安全重放能力");
  // Even matching type declarations and safe flags cannot authorize a new
  // execution without a separate host-owned checkpoint/grant protocol.
  return denied(facts.jobReplayPolicyDenial);
}

async function readPtyRecoveryReceipt(db: typeof sql, jobId: string, attemptId: string) {
  const [receipt] = await db`
    SELECT l.after_json->>'deadline' AS deadline, j.execution_deadline_at
    FROM jobs j JOIN job_attempts a ON a.job_id=j.id AND a.id=${attemptId}
    JOIN audit_logs l ON l.project_id=j.project_id AND l.resource_type='job' AND l.resource_id=j.id::text
      AND l.actor_type='system' AND l.actor_id='scheduler' AND l.result='ok'
      AND l.action=${RECOVERY_RESUMED_ACTION}
      AND l.after_json->>'schema'='deepsonar.pty-recovery/v1'
      AND l.after_json->>'job_id'=j.id::text
      AND l.after_json->>'target_attempt_no'=a.attempt_no::text
      AND EXISTS (SELECT 1 FROM job_attempts predecessor WHERE predecessor.job_id=j.id
        AND predecessor.attempt_no=a.attempt_no-1 AND predecessor.id::text=l.after_json->>'attempt_id')
    WHERE j.id=${jobId}
    ORDER BY l.id DESC LIMIT 1`;
  return receipt;
}

export class UnauthorizedPtyRecoveryError extends Error {
  constructor() { super(PTY_RECOVERY_EXECUTION_UNAUTHORIZED); }
}

export async function hasPtyRecoveryReceipt(db: typeof sql, jobId: string, attemptId: string): Promise<boolean> {
  return Boolean(await readPtyRecoveryReceipt(db, jobId, attemptId));
}

/** 当前调度器缺少后继授权消费协议。恢复审计只能识别续做来源。 */
export async function assertPtyRecoveryExecutionAuthorized(db: typeof sql, jobId: string, attemptId: string): Promise<void> {
  if (await hasPtyRecoveryReceipt(db, jobId, attemptId)) throw new UnauthorizedPtyRecoveryError();
}

/** The durable receipt applies to one successor, not a future manual rerun. */
export async function ptyRecoveryDeadline(db: typeof sql, jobId: string, attemptId: string): Promise<number | null> {
  const receipt = await readPtyRecoveryReceipt(db, jobId, attemptId);
  if (!receipt) return null;
  const deadline = Date.parse(String(receipt.deadline));
  const stored = receipt.execution_deadline_at ? new Date(receipt.execution_deadline_at).getTime() : NaN;
  if (!Number.isFinite(deadline) || !Number.isFinite(stored) || stored > deadline) {
    throw new Error("PTY_RECOVERY_DEADLINE_INVALID");
  }
  const hardDeadline = Math.min(deadline, stored);
  if (hardDeadline <= Date.now()) throw new Error("PTY_RECOVERY_DEADLINE_EXHAUSTED");
  return hardDeadline;
}
