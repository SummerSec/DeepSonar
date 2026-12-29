import type { sql } from "./db.js";
import {
  gatewayRecoveryUnresolvedEffectConditionSql,
  strictUnsettledEffectConditionSql,
} from "./domains/job-attempt/effect-status-predicates.js";
import { readNoEffectReceipt } from "./gateway-admission-receipt.js";
import { GatewayWorkloadPolicyError, type GatewayWorkload } from "./gateway-om-budget.js";
import { GATEWAY_MODEL_RECOVERY_LIMIT } from "./runtime-knobs.js";
import { continuationBudgetScope } from "./domains/job-control/continuation-budget.js";
import { readPtyContinuationConsent } from "./domains/job-lifecycle/pty-continuation-consent.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./domains/job-lifecycle/replay-licence.js";

type Database = typeof sql;

export type GatewayRecoveryErrorCode =
  | "gateway_recovery_budget_missing"
  | "gateway_recovery_owner_inactive"
  | "gateway_recovery_history_unproven"
  | "gateway_recovery_budget_exhausted"
  | "gateway_recovery_already_consumed"
  | "gateway_recovery_effect_unresolved"
  | "gateway_recovery_no_start_unproven";

/** 返回清晰、非敏感的 403 拒绝文案；不改变 error.type，不放宽任何安全检查。 */
export function gatewayRecoveryDenialMessage(
  code: GatewayRecoveryErrorCode,
  detail?: { spent?: number; limit?: number },
): string {
  switch (code) {
    case "gateway_recovery_budget_missing":
      return "模型恢复被拒绝：任务冻结快照缺少有效的 gateway_model_retries 恢复预算（历史快照不补造重试额度）";
    case "gateway_recovery_owner_inactive":
      return "模型恢复被拒绝：原任务或当前 Attempt 已非活动状态、已申请取消、租约过期或已超过截止时间";
    case "gateway_recovery_history_unproven":
      return "模型恢复被拒绝：历史模型请求缺少可验证的恢复计数版本（recovery_policy_version），无法确认已消耗预算";
    case "gateway_recovery_budget_exhausted":
      return detail?.spent !== undefined && detail?.limit !== undefined
        ? `模型恢复被拒绝：任务级模型瞬时重试预算已耗尽（已用 ${detail.spent}/${detail.limit} 次）`
        : "模型恢复被拒绝：任务级模型瞬时重试预算已耗尽";
    case "gateway_recovery_already_consumed":
      return "模型恢复被拒绝：原失败请求（gateway_retry_of）已消费过一次恢复机会，禁止重复恢复";
    case "gateway_recovery_effect_unresolved":
      return "模型恢复被拒绝：任务存在未结清的 unknown 或 pending 外部效果，禁止自动恢复";
    case "gateway_recovery_no_start_unproven":
      return "模型恢复被拒绝：未找到原请求同归属且零用量的未开始证明（never_started / gateway_transient）";
  }
}

export type GatewayTransientSettlementReason =
  | "gateway_transient"
  | "recovery_budget_exhausted"
  | "unresolved_effect";

/**
 * 判断任务是否存在未结清的外部效果（与恢复准入门共用唯一判定口径）：
 * - 存在 `status='unknown'`；
 * - 存在 `status='effect_pending'`，且当传入当前活动 `attemptId` 时排除本 Attempt 自身的 `agent_run` / `agent_resume`；
 *   未传入 `attemptId` 时 fail closed，将任意 `effect_pending` 均视为未结清。
 */
async function hasUnresolvedJobEffects(
  db: Database,
  jobId: string,
  attemptId?: string | null,
): Promise<boolean> {
  const [unresolved] = attemptId
    ? await db`SELECT e.effect_id FROM job_attempt_effects e WHERE e.job_id=${jobId}
      AND ${gatewayRecoveryUnresolvedEffectConditionSql(db, attemptId)} LIMIT 1`
    : await db`SELECT e.effect_id FROM job_attempt_effects e WHERE e.job_id=${jobId}
      AND ${strictUnsettledEffectConditionSql(db)} LIMIT 1`;
  return Boolean(unresolved);
}

/**
 * `/gateway/_settlement/:id` 对 `main` workload 的瞬时失败回执判定（覆盖已结算与 noEffect 两条路径）：
 * - 若冻结预算缺失、存在 unversioned 历史或已达 `spent >= limit`，返回 `recovery_budget_exhausted`；
 * - 若同任务存在未结清 `unknown` 或非当前 Attempt `agent_run` / `agent_resume` 的 `effect_pending`，返回 `unresolved_effect`；
 * 以上两种情况均通知客户端停止重试并保留原始上游 503。`observational_memory` 不受 `main` 恢复限制影响。
 */
export async function resolveGatewayTransientSettlement(
  db: Database,
  jobId: string,
  workload: GatewayWorkload,
  snapshot: Record<string, unknown> | null | undefined,
  attemptId: string | null = null,
): Promise<{ status: "not_started"; reason: GatewayTransientSettlementReason }> {
  if (workload !== "main") return { status: "not_started", reason: "gateway_transient" };
  const knobs = snapshot?.runtime_knobs as Record<string, unknown> | undefined;
  const limit = knobs?.gateway_model_retries;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0 || limit > GATEWAY_MODEL_RECOVERY_LIMIT) {
    return { status: "not_started", reason: "recovery_budget_exhausted" };
  }
  const { jobIds } = await continuationBudgetScope(db, jobId);
  const [history] = await db`SELECT count(*) FILTER (WHERE intent_json ? 'gateway_retry_of') AS spent,
    count(*) FILTER (WHERE intent_json->>'recovery_policy_version' IS DISTINCT FROM '1') AS unversioned
    FROM job_attempt_effects WHERE job_id=ANY(${jobIds}::uuid[]) AND effect_kind='gateway_model_request'`;
  const spent = Number(history?.spent);
  if (Number(history?.unversioned) !== 0 || !Number.isSafeInteger(spent) || spent < 0 || spent >= limit) {
    return { status: "not_started", reason: "recovery_budget_exhausted" };
  }
  if (await hasUnresolvedJobEffects(db, jobId, attemptId)) {
    return { status: "not_started", reason: "unresolved_effect" };
  }
  return { status: "not_started", reason: "gateway_transient" };
}

/** Model Gateway 持有 Job 锁，在原生摘要的请求入账前核对当前执行和授权。 */
export async function canAdmitNativeSummaryRequest(db: Database, type: unknown, jobId: string, attemptId: string) {
  if (type !== NATIVE_PLATFORM_STATUS_SUMMARY) return true;
  const [owner] = await db`SELECT a.attempt_no FROM jobs j JOIN job_attempts a ON a.job_id=j.id
    WHERE j.id=${jobId} AND j.status='running' AND j.execution_deadline_at>clock_timestamp()
      AND j.lease_expires_at>clock_timestamp() AND a.id=${attemptId}
      AND a.status='active' AND NOT a.cancel_requested AND a.attempt_no IN (1,2)`;
  return Boolean(owner && await readPtyContinuationConsent(db, jobId, owner.attempt_no === 2 ? attemptId : undefined, true));
}

/** A new, linked model request in the original live Job/session, never replay of an effect. */
export async function assertGatewayRecoveryAllowed(db: Database, input: {
  jobId: string; attemptId: string; tokenId: string; requestId: string;
  retryOf: string; provider: string; model: string; method: string; upstreamPath: string; inputDigest: string;
}, snapshot: Record<string, unknown>): Promise<void> {
  const reject = (code: GatewayRecoveryErrorCode, detail?: { spent?: number; limit?: number }): never => {
    throw new GatewayWorkloadPolicyError(code, gatewayRecoveryDenialMessage(code, detail));
  };
  const knobs = snapshot.runtime_knobs as Record<string, unknown> | undefined;
  const limit = knobs?.gateway_model_retries;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0 || limit > GATEWAY_MODEL_RECOVERY_LIMIT) {
    reject("gateway_recovery_budget_missing");
  }
  const [job] = await db`SELECT status, project_id, lease_expires_at>clock_timestamp() AS leased,
    COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second')>clock_timestamp() AS timely
    FROM jobs WHERE id=${input.jobId}`;
  const attempts = await db`SELECT id,status,cancel_requested FROM job_attempts
    WHERE job_id=${input.jobId} ORDER BY attempt_no DESC FOR UPDATE`;
  if (!job || job.status !== "running" || !job.leased || !job.timely
    || String(attempts[0]?.id) !== input.attemptId || attempts[0]?.status !== "active"
    || attempts[0]?.cancel_requested || attempts.filter(a => a.status === "active").length !== 1) {
    reject("gateway_recovery_owner_inactive");
  }
  // Counts span token generations and Attempts. A different key/owner cannot reset them.
  const { jobIds } = await continuationBudgetScope(db, input.jobId);
  const [history] = await db`SELECT count(*) FILTER (WHERE intent_json ? 'gateway_retry_of') AS spent,
    count(*) FILTER (WHERE intent_json->>'recovery_policy_version' IS DISTINCT FROM '1') AS unversioned
    FROM job_attempt_effects WHERE job_id=ANY(${jobIds}::uuid[]) AND effect_kind='gateway_model_request'`;
  if (Number(history?.unversioned) !== 0) reject("gateway_recovery_history_unproven");
  const spent = Number(history?.spent);
  if (!Number.isSafeInteger(spent) || spent < 0) reject("gateway_recovery_budget_missing");
  if (spent >= (limit as number)) reject("gateway_recovery_budget_exhausted", { spent, limit: limit as number });
  const [used] = await db`SELECT effect_id FROM job_attempt_effects WHERE job_id=${input.jobId}
    AND intent_json->>'gateway_retry_of'=${input.retryOf}`;
  if (used || input.requestId === input.retryOf) reject("gateway_recovery_already_consumed");
  if (await hasUnresolvedJobEffects(db, input.jobId, input.attemptId)) reject("gateway_recovery_effect_unresolved");
  const rows = await db`SELECT e.*, l.settlement_status AS ledger_status, l.source AS ledger_source,
    l.total_tokens,l.input_tokens,l.output_tokens,l.cache_read_input_tokens,l.cache_creation_input_tokens,l.adjustment_tokens,
    l.job_id AS ledger_job,l.project_id AS ledger_project,l.job_token_id AS ledger_token,l.workload AS ledger_workload
    FROM job_attempt_effects e LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
    WHERE e.job_id=${input.jobId} AND e.attempt_id=${input.attemptId}
    AND e.resource_identity_json->>'job_token_id'=${input.tokenId}
    AND e.intent_json->>'gateway_request_id'=${input.retryOf}`;
  if (rows.length === 0) {
    const receipt = await readNoEffectReceipt(db, { ...input, workload: "main", requestId: input.retryOf });
    if (receipt?.status === "not_started" && receipt.reason === "gateway_transient") return;
    reject("gateway_recovery_no_start_unproven");
  }
  const e = rows[0]!;
  const zero = [e.total_tokens,e.input_tokens,e.output_tokens,e.cache_read_input_tokens,
    e.cache_creation_input_tokens,e.adjustment_tokens].every(v => v !== null && v !== undefined && Number(v) === 0);
  if (rows.length !== 1 || e.effect_kind !== "gateway_model_request" || e.status !== "settled"
    || e.settlement_json?.external_effect !== false || e.settlement_json?.result !== "never_started"
    || e.input_digest !== input.inputDigest || e.intent_json?.provider !== input.provider
    || e.intent_json?.model !== input.model.slice(0,200) || e.intent_json?.method !== input.method
    || e.intent_json?.upstream_path !== input.upstreamPath || e.intent_json?.workload !== "main"
    || String(e.ledger_job) !== input.jobId || String(e.ledger_project) !== String(job.project_id)
    || String(e.ledger_token) !== input.tokenId || e.ledger_workload !== "main"
    || e.ledger_status !== "settled" || e.ledger_source !== "gateway_error" || !zero) {
    reject("gateway_recovery_no_start_unproven");
  }
}
