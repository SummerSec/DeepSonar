/**
 * #1181: durable PTY recovery facts. Only the real requeue transaction may
 * consume this admission; a cleanup receipt is not permission to replay.
 */
import type { sql } from "../../db.js";
import { decideReplay, jobReplayPolicyDenial, type ReplayVerdict } from "./replay-licence.js";
import { readPtyContinuationConsent } from "./pty-continuation-consent.js";
import { readPtyCheckpoint } from "./pty-checkpoint.js";

export const RECOVERY_RESUMED_ACTION = "job.recovery_resumed";
export const RECOVERY_CLAIMED_ACTION = "job.recovery_claimed";
export const RECOVERY_RELEASED_ACTION = "job.recovery_claim_released";

export interface RecoveryFacts {
  type: string;
  attemptId: string | null;
  currentPty: boolean;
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
      WHERE observation->>'source' = 'opensandbox_pty'
        AND observation->>'phase' = 'stream'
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
      COALESCE(j.status = 'failed' AND latest.status = j.status AND NOT latest.cancel_requested
        AND j.sandbox_id IS NULL AND j.execution_deadline_at > now(), false) AS eligible_state,
      COALESCE(latest.replay_policy = 'safe' AND NOT EXISTS (
        SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id AND e.replay_policy <> 'safe'
      ), false) AS replay_authorized,
      -- #1181：续做是「新 Attempt」，历史效果不需要可重放；只要求没有未结算/未知效果。
      NOT EXISTS (
        SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id
          AND (e.status IN ('effect_pending','unknown')
            OR e.settlement_json->>'result' = 'unknown_effect')
      ) AS effect_kinds_authorized,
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
  const consent = await readPtyContinuationConsent(db, jobId);
  const checkpoint = consent && row.current_pty && row.cleanup_confirmed && row.attempt_id && row.sandbox_id && row.session_id
    ? await readPtyCheckpoint(db, {jobId,attemptId:row.attempt_id,sandboxId:row.sandbox_id,sessionId:row.session_id}) : null;
  return {
    type: String(row.type),
    attemptId: row.attempt_id,
    currentPty: row.current_pty === true,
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

/**
 * #1181：唯一消费入口。持有 Job 级 advisory lock 判准入，先落 claim 审计，
 * 再用 host-only 的 requeuePtyRecovery 在同一 Job 上开新 Attempt（不换画布、不重置预算/截止）。
 * 入队被拒时写 released 审计，让一次性许可不被静默烧掉。
 */
export async function resumePtyRecovery(db: typeof sql, jobId: string, attemptId: string):
  Promise<{ resumed: boolean; reason?: string }> {
  if (!attemptId) return { resumed: false, reason: "PTY_RECOVERY_ATTEMPT_REQUIRED" };
  const { recordDurableSystemAudit } = await import("../../audit.js");
  const decision = await db.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`pty-recovery:${jobId}`}))`;
    // SAFETY: postgres.js 事务句柄与 sql 标签暴露同一套 tagged-template 接口；仅用于把
    // readRecoveryFacts 的 db 参数收窄，不改变任何 SQL 语义或事务边界。
    const txDb = tx as unknown as typeof sql;
    const facts = await readRecoveryFacts(txDb, jobId);
    const verdict = recoveryAdmission(facts, attemptId);
    if (verdict.action !== "resume_once") return { ok: false as const, reason: verdict.reason };
    const [job] = await tx`SELECT project_id FROM jobs WHERE id = ${jobId}`;
    if (!job) return { ok: false as const, reason: "执行归属已改变" };
    // SAFETY: 同事务写审计必须复用同一连接；断言只收窄类型，不新建事务。
    const txAudit = tx as unknown as typeof sql;
    await recordDurableSystemAudit({ action: RECOVERY_CLAIMED_ACTION, projectId: String(job.project_id),
      resourceType: "job", resourceId: jobId, after: { attempt_id: attemptId } }, txAudit);
    return { ok: true as const, projectId: String(job.project_id) };
  });
  if (!decision.ok) return { resumed: false, reason: decision.reason };
  const { requeuePtyRecovery } = await import("../job-control/rerun.js");
  const result = await requeuePtyRecovery(db, jobId, attemptId);
  if (result.kind !== "ok") {
    await recordDurableSystemAudit({ action: RECOVERY_RELEASED_ACTION, projectId: decision.projectId,
      resourceType: "job", resourceId: jobId, after: { attempt_id: attemptId, kind: result.kind } },
    db).catch(() => undefined);
    return { resumed: false, reason: `入队被拒（${result.kind}）` };
  }
  return { resumed: true };
}

/** #1181：每轮最多尝试的自动续做数（有界，避免一次扫全表）。 */
export const PTY_RECOVERY_SWEEP_LIMIT = 4;

/**
 * #1181 有界自动触发：只挑「已 failed、sandbox 已清空、持有创建期许可、且尚未续做/未占用许可」的 Job，
 * 逐个走同一消费入口。单个 Job 的失败不影响其它 Job，也不抛出到 reaper 主流程。
 */
export async function reconcilePtyRecoveries(db: typeof sql, limit = PTY_RECOVERY_SWEEP_LIMIT):
  Promise<{ resumed: string[]; denied: number }> {
  const { PTY_CONSENT_ACTION, PTY_CONSENT_REVOKED } = await import("./pty-continuation-consent.js");
  const { PTY_CHECKPOINT_ACTION } = await import("./pty-checkpoint.js");
  const rows = await db`
    SELECT j.id::text AS job_id, a.id::text AS attempt_id
    FROM jobs j
    JOIN LATERAL (SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) a ON true
    WHERE j.status = 'failed' AND j.sandbox_id IS NULL
      AND EXISTS (SELECT 1 FROM audit_logs c WHERE c.resource_type = 'job' AND c.resource_id = j.id::text
        AND c.result = 'ok' AND c.action = ${PTY_CONSENT_ACTION})
      -- 许可被撤销后准入必拒；这类 Job 不再进入候选，避免每轮空转。
      AND NOT EXISTS (SELECT 1 FROM audit_logs rv WHERE rv.resource_type = 'job' AND rv.resource_id = j.id::text
        AND rv.result = 'ok' AND rv.action = ${PTY_CONSENT_REVOKED})
      -- 只有真的封存过断点的 Job 才值得尝试；有许可无断点的会在准入处拒绝，不每轮重试。
      AND EXISTS (SELECT 1 FROM audit_logs s2 WHERE s2.resource_type = 'job' AND s2.resource_id = j.id::text
        AND s2.result = 'ok' AND s2.action = ${PTY_CHECKPOINT_ACTION})
      AND NOT EXISTS (SELECT 1 FROM audit_logs r WHERE r.resource_type = 'job' AND r.resource_id = j.id::text
        AND r.result = 'ok' AND r.action = ${RECOVERY_RESUMED_ACTION})
      AND NOT EXISTS (SELECT 1 FROM audit_logs k WHERE k.resource_type = 'job' AND k.resource_id = j.id::text
        AND k.result = 'ok' AND k.action = ${RECOVERY_CLAIMED_ACTION}
        AND NOT EXISTS (SELECT 1 FROM audit_logs rel WHERE rel.resource_type = 'job' AND rel.resource_id = j.id::text
          AND rel.result = 'ok' AND rel.action = ${RECOVERY_RELEASED_ACTION} AND rel.id > k.id
          AND rel.after_json->>'claim_id' = k.id::text))
    ORDER BY j.finished_at DESC NULLS LAST, j.id
    LIMIT ${limit}`;
  const resumed: string[] = [];
  let denied = 0;
  for (const row of rows) {
    const outcome = await resumePtyRecovery(db, String(row.job_id), String(row.attempt_id))
      .catch(() => ({ resumed: false }));
    if (outcome.resumed) resumed.push(String(row.job_id)); else denied += 1;
  }
  return { resumed, denied };
}

/** Caller holds Dispatcher admission, Canvas, budget root, Job, Attempt and effect locks. */
export function recoveryAdmission(facts: RecoveryFacts | null, expectedAttemptId: string): ReplayVerdict {
  const denied = (reason: string): ReplayVerdict => ({ action: "needs_human", reason });
  if (!facts || facts.attemptId !== expectedAttemptId) return denied("执行归属已改变");
  if (!facts.currentPty) return denied("无法确认当前执行因 PTY 传输中断");
  if (!facts.eligibleState) return denied("任务状态、取消标记、资源或截止时间不允许恢复");
  // #1181：受阻路径只有两类之一才允许继续——显式创建期许可 + 已校验断点。
  const consentedResume = facts.continuationConsent && facts.checkpointVerified;
  if (!facts.replayAuthorized && !consentedResume) return denied("缺少持久重放许可（replay_policy=never 或未授权）");
  const verdict = decideReplay(facts);
  if (verdict.action !== "resume_once") return verdict;
  // A SQL row cannot override the effect-kind contract. In particular the
  // current kernel does not declare agent_run safe, even if a fixture sets it.
  if (!facts.effectKindsAuthorized) return denied("效果类型未声明安全重放能力");
  // Even matching type declarations and safe flags cannot authorize a new
  // execution without a separate host-owned checkpoint/grant protocol.
  if (consentedResume && !facts.unknownExternalEffect) {
    return { action: "resume_once", reason: "创建期许可有效且断点已校验，接续一次" };
  }
  return denied(facts.jobReplayPolicyDenial);
}

/** The durable receipt applies to one successor, not a future manual rerun. */
export async function ptyRecoveryDeadline(db: typeof sql, jobId: string, attemptId: string): Promise<number | null> {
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
