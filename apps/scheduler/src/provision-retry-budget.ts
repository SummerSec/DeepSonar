/**
 * Sidecar / CONTAINER_START_FAILED 自动重试预算按本 Job 已消耗的
 * provision_retry 次数计算，不看 attempt_no。
 * 40P01 / rerun-current 用掉的 Attempt 不占用这笔预算。
 */
export const MAX_AUTOMATIC_PROVISION_RETRIES = 1;
export const PROVISION_RETRY_REASON = "provision_retry";

export interface AutomaticProvisionRetryPlan {
  retry: boolean;
  nextRetryCount: number;
}

export function readProvisionRetryReason(outcome: unknown): string | null {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const reason = (outcome as Record<string, unknown>).reason;
  return typeof reason === "string" && reason.trim() ? reason.trim() : null;
}

export function isConsumedProvisionRetry(row: {
  status?: unknown;
  outcome_json?: unknown;
  state_json?: unknown;
}): boolean {
  if (String(row.status ?? "") === "active") return false;
  if (readProvisionRetryReason(row.outcome_json) === PROVISION_RETRY_REASON) return true;
  const state = row.state_json;
  if (state && typeof state === "object" && !Array.isArray(state)) {
    return readProvisionRetryReason((state as Record<string, unknown>).outcome) === PROVISION_RETRY_REASON;
  }
  return false;
}

export function countConsumedProvisionRetries(
  rows: Array<{ status?: unknown; outcome_json?: unknown; state_json?: unknown }>,
): number {
  return rows.reduce((n, row) => n + (isConsumedProvisionRetry(row) ? 1 : 0), 0);
}

export function planAutomaticProvisionRetry(consumedProvisionRetries: number): AutomaticProvisionRetryPlan {
  const consumed = Number.isFinite(consumedProvisionRetries) ? Math.max(0, Math.floor(consumedProvisionRetries)) : 0;
  if (consumed < MAX_AUTOMATIC_PROVISION_RETRIES) {
    return { retry: true, nextRetryCount: consumed + 1 };
  }
  return { retry: false, nextRetryCount: consumed };
}

/**
 * #1473 第二部分：这次失败后来是怎么恢复的。
 *
 * - `auto_provision_retry`：平台自动重试过（该 attempt 的 outcome 记为 provision_retry）；
 * - `manual_rerun`：本 Job 之后还有 Attempt，但不是自动重试（人工 rerun-current 或人工重派）；
 * - `none`：之后没有 Attempt，没人接手。
 *
 * 只读已记录事实，不看错误文本，也不推测「以后会不会恢复」。
 */
export type AttemptRecovery = "auto_provision_retry" | "manual_rerun" | "none" | "unknown";

/**
 * #1473 第二部分：这次失败后来是怎么恢复的。
 *
 * - `auto_provision_retry`：平台按 provision 重试预算自动重试过（该 Attempt 记为 provision_retry）；
 * - `manual_rerun`：本 Job 之后还有 Attempt，**且有一笔 `job.rerun_current` 审计落在这次失败结束与下一个 Attempt 创建之间**；
 * - `unknown`：之后还有 Attempt，但既不是 provision 自动重试、也没有按次可绑定的 rerun 证据
 *   （可能是别的自动重排路径）——不猜成人工；
 * - `none`：后面没有 Attempt，没人接手。
 */
export function describeAttemptRecovery(
  attempt: { attempt_no?: unknown; outcome_json?: unknown; state_json?: unknown },
  latestAttemptNo: number,
  evidence: { manualRerunAfter?: boolean } = {},
): AttemptRecovery {
  if (isConsumedProvisionRetry(attempt)) return "auto_provision_retry";
  const attemptNo = Number(attempt.attempt_no);
  const latest = Number(latestAttemptNo);
  if (!Number.isFinite(attemptNo) || !Number.isFinite(latest) || attemptNo >= latest) return "none";
  return evidence.manualRerunAfter === true ? "manual_rerun" : "unknown";
}
