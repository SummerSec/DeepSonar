import type { sql } from "../../db.js";

/**
 * 活动且未取消 Attempt 在运行态 Job 下正常在途的 `effect_pending` 效果种类（#1518 / #1753）。
 * 严禁扩充到 `provision`、`shared_asset_deliver`、`canvas_delivery`、`sandbox_destroy` 或任何 `unknown` 效果。
 */
export const ACTIVE_INFLIGHT_PENDING_EFFECT_KINDS = [
  "agent_run",
  "agent_resume",
  "gateway_model_request",
] as const;

export type ActiveInflightPendingEffectKind = (typeof ACTIVE_INFLIGHT_PENDING_EFFECT_KINDS)[number];

const ACTIVE_INFLIGHT_PENDING_EFFECT_KIND_SET: ReadonlySet<string> = new Set(
  ACTIVE_INFLIGHT_PENDING_EFFECT_KINDS,
);

export interface ActiveRunningAttemptInput {
  jobStatus: unknown;
  attemptStatus: unknown;
  attemptCancelRequested: unknown;
}

export interface ActiveInflightPendingEffectInput extends ActiveRunningAttemptInput {
  effectStatus: unknown;
  effectKind: unknown;
  effectAttemptId: unknown;
  attemptId: unknown;
}

/**
 * 判断 Job 与 Attempt 是否同时满足「运行态 Job + 活动 Attempt + 未请求取消」前提。
 * 终态/非运行 Job、已中断或终态 Attempt、已标记 `cancel_requested` 的 Attempt 均返回 false。
 */
export function isActiveRunningAttempt(input: ActiveRunningAttemptInput): boolean {
  return (
    input.jobStatus === "running"
    && input.attemptStatus === "active"
    && input.attemptCancelRequested === false
  );
}

/**
 * 与下方 SQL 谓词同源的纯函数核对：
 * 仅当 `effectStatus === 'effect_pending'`、属于当前运行态 Job 的活动未取消 Attempt，
 * 且 `effectKind` 属于 `agent_run` / `agent_resume` / `gateway_model_request` 时返回 true。
 */
export function isActiveInflightPendingEffect(input: ActiveInflightPendingEffectInput): boolean {
  if (input.effectStatus !== "effect_pending") return false;
  if (typeof input.effectKind !== "string" || !ACTIVE_INFLIGHT_PENDING_EFFECT_KIND_SET.has(input.effectKind)) {
    return false;
  }
  if (!isActiveRunningAttempt(input)) return false;
  if (typeof input.effectAttemptId !== "string" || input.effectAttemptId.length === 0) return false;
  if (typeof input.attemptId !== "string" || input.attemptId.length === 0) return false;
  return input.effectAttemptId === input.attemptId;
}

/**
 * SQL 片段（表别名 `e`）：调用方已读取当前 Job 与目标 Attempt 状态并计算 `activeRunningAttempt`。
 * 使用 `COALESCE(..., false)` 避免 `attemptId` 为 `NULL` 时三值逻辑在 `NOT (...)` 下漏判阻塞。
 */
export function activeInflightPendingEffectForAttemptSql(
  db: typeof sql,
  activeRunningAttempt: boolean,
  attemptId: string | null,
) {
  return db`COALESCE(${activeRunningAttempt} AND e.attempt_id=${attemptId}
    AND e.effect_kind IN ('agent_run','agent_resume','gateway_model_request'),false)`;
}

/**
 * SQL 片段（表别名 `e` 为 `job_attempt_effects`，`owner` 为所属 `jobs`）：
 * 用于跨 Job 恢复准入与恢复 Hub 门禁，严格绑定运行态 Job 的活动未取消 Attempt。
 */
export function activeInflightPendingEffectForOwnerSql(db: typeof sql) {
  return db`COALESCE(owner.status='running'
    AND e.effect_kind IN ('agent_run','agent_resume','gateway_model_request')
    AND EXISTS (SELECT 1 FROM job_attempts active
      WHERE active.id=e.attempt_id AND active.job_id=e.job_id
        AND active.status='active' AND NOT active.cancel_requested),false)`;
}

/**
 * SQL 片段（表别名 `e` 为 `job_attempt_effects`，`j` 为所属 `jobs`，`a` 为已连接的目标 `job_attempts`）：
 * 用于 `mark_job_done` 持久接受后的 commit 准入门。
 */
export function activeInflightPendingEffectForJoinedAttemptSql(db: typeof sql) {
  return db`COALESCE(j.status='running' AND a.status='active' AND NOT a.cancel_requested
    AND e.attempt_id=a.id
    AND e.effect_kind IN ('agent_run','agent_resume','gateway_model_request'),false)`;
}
