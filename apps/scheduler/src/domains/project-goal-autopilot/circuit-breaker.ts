/**
 * ADR-0034 连续同错熔断器：防止 `goal_dispatcher` 在不可自动恢复错误
 * （如 FROZEN_FINDING_PROTOCOL_MISSING / SNAPSHOT_STALE / 凭据缺失等）上无限重试空转。
 *
 * 保持纯函数零 DB/core 依赖，供 terminal、slot-model、evaluator 与 store 共用。
 */

import { createHash } from "node:crypto";

export const GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD = 3;
export const GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE = "same_error_circuit_broken";
export const GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE = "circuit_breaker_reset";

/** 可自动恢复的瞬时故障码：不触发同错自动暂停熔断（仍受 MAX_CONSECUTIVE_NO_PROGRESS 有界约束）。 */
const AUTO_RECOVERABLE_ERROR_CODES = new Set([
  "TRANSIENT_RATE_LIMIT",
  "UPSTREAM_5XX",
  "NETWORK_TIMEOUT",
  "GATEWAY_TRANSIENT",
  "OPENSANDBOX_TRANSIENT",
  "REAPER_TIMEOUT",
  "HTTP_429",
  "HTTP_502",
  "HTTP_503",
  "HTTP_504",
]);

const EMBEDDED_ERROR_CODE_RE = /\[error_code=([A-Z0-9_]{2,64})\]/u;
const CANONICAL_CODE_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/u;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const ISO_TS_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu;
const HEX_LONG_RE = /\b[0-9a-f]{16,}\b/giu;

export interface GoalDispatcherCircuitDecisionSample {
  goal_round_id?: string | null;
  goal_revision?: number | null;
  outcome: string;
  reason_code?: string | null;
  reason_detail?: string | null;
  decision_job_error?: string | null;
}

export interface GoalDispatcherCircuitEvaluation {
  tripped: boolean;
  errorCode: string | null;
  consecutiveFailures: number;
  threshold: number;
  autoRecoverable: boolean;
  detail: string | null;
}

/**
 * 将 `goal_dispatcher` 的原始失败文本或终态归一化为稳定的大写错误码，
 * 剥离动态 UUID / 时间戳 / 长十六进制串，使相同根因失败始终归一为同一错误码。
 */
export function normalizeGoalDispatcherErrorCode(
  error: string | null | undefined,
  status?: string | null,
): string | null {
  const raw = typeof error === "string" ? error.trim() : "";
  if (raw) {
    const embedded = EMBEDDED_ERROR_CODE_RE.exec(raw);
    if (embedded?.[1]) return embedded[1];

    if (/reaper_timeout/iu.test(raw)) return "REAPER_TIMEOUT";
    if (/\b(?:429|rate[_ -]?limit|too many requests)\b/iu.test(raw)) return "TRANSIENT_RATE_LIMIT";
    if (/\b(?:502|503|504|bad gateway|service unavailable|gateway timeout)\b/iu.test(raw)) return "UPSTREAM_5XX";
    if (/\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network timeout)\b/iu.test(raw)) {
      return "NETWORK_TIMEOUT";
    }
    if (/gateway[_ -]?transient/iu.test(raw)) return "GATEWAY_TRANSIENT";
    if (/opensandbox[_ -]?transient/iu.test(raw)) return "OPENSANDBOX_TRANSIENT";

    const canonical = CANONICAL_CODE_RE.exec(raw);
    if (canonical?.[1]) return canonical[1];

    if (/operator_cancel/iu.test(raw)) return "OPERATOR_CANCELLED";
    if (/缺少冻结的\s*Agent\s*运行快照/u.test(raw)) return "FROZEN_SNAPSHOT_MISSING";
    if (/RoleConfig\s*绑定的凭据不可用/u.test(raw)) return "CREDENTIAL_UNAVAILABLE";
    if (/不支持\s*Job-scoped control API/u.test(raw)) return "CONTROL_API_UNSUPPORTED";
    if (/没有冻结的平台控制\s*operation/u.test(raw)) return "CONTROL_OPERATIONS_MISSING";
    if (/项目未启用任何角色/u.test(raw)) return "NO_ENABLED_ROLES";

    const normalizedText = raw
      .replace(UUID_RE, "<uuid>")
      .replace(ISO_TS_RE, "<ts>")
      .replace(HEX_LONG_RE, "<hex>")
      .replace(/\b\d+\b/gu, "<n>")
      .replace(/\s+/gu, " ")
      .trim()
      .toLowerCase();
    if (normalizedText) {
      const digest = createHash("sha256").update(normalizedText).digest("hex").slice(0, 10).toUpperCase();
      return `ERR_${digest}`;
    }
  }

  const normalizedStatus = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (normalizedStatus === "timeout") return "REAPER_TIMEOUT";
  if (normalizedStatus === "cancelled") return "OPERATOR_CANCELLED";
  if (normalizedStatus && normalizedStatus !== "succeeded") {
    return `TERMINAL_${normalizedStatus.replace(/[^a-z0-9]+/giu, "_").toUpperCase()}`;
  }
  return null;
}

export function isAutoRecoverableGoalDispatcherError(errorCode: string | null | undefined): boolean {
  if (!errorCode) return false;
  return AUTO_RECOVERABLE_ERROR_CODES.has(errorCode);
}

/** 生成带有稳定 `[error_code=...]` 标记的失败明细，供同错连续熔断器精确匹配。 */
export function formatGoalDispatcherFailureDetail(input: {
  status: string;
  error?: string | null;
  errorCode?: string | null;
}): string {
  const code = input.errorCode ?? normalizeGoalDispatcherErrorCode(input.error, input.status);
  const clippedError = typeof input.error === "string" && input.error.trim()
    ? `: ${input.error.trim().slice(0, 200)}`
    : "";
  const codeSuffix = code ? ` [error_code=${code}]` : "";
  return `目标调度 Job 异常结束（${input.status}${clippedError}）${codeSuffix}。`;
}

/** 从历史决策记录提取归一化错误码（优先 reason_detail 内嵌标记，其次 decision_job_error）。 */
export function extractGoalDispatcherErrorCodeFromDecision(
  decision: Pick<GoalDispatcherCircuitDecisionSample, "reason_detail" | "decision_job_error" | "reason_code">,
): string | null {
  if (typeof decision.reason_detail === "string") {
    const embedded = EMBEDDED_ERROR_CODE_RE.exec(decision.reason_detail);
    if (embedded?.[1]) return embedded[1];
  }
  if (typeof decision.decision_job_error === "string" && decision.decision_job_error.trim()) {
    return normalizeGoalDispatcherErrorCode(decision.decision_job_error);
  }
  if (typeof decision.reason_detail === "string" && decision.reason_detail.trim()) {
    // 提取括号内「目标调度 Job 异常结束（status: error）」中的 error 片段，避免把中文外壳哈希化。
    const inner = /目标调度 Job 异常结束（([^）]+)）/u.exec(decision.reason_detail)?.[1];
    if (inner) {
      const colonIdx = inner.indexOf(":");
      const statusPart = colonIdx >= 0 ? inner.slice(0, colonIdx).trim() : inner.trim();
      const errPart = colonIdx >= 0 ? inner.slice(colonIdx + 1).trim() : "";
      return normalizeGoalDispatcherErrorCode(errPart || null, statusPart);
    }
    return normalizeGoalDispatcherErrorCode(decision.reason_detail);
  }
  return null;
}

export function formatSameErrorCircuitDetail(errorCode: string, consecutiveFailures: number): string {
  return `目标自动调度因不可自动恢复错误 ${errorCode} 连续失败 ${consecutiveFailures} 次，已触发同错连续熔断并自动暂停本轮 autopilot。请先排查并修复 ${errorCode} 对应配置或运行前置条件后，手动恢复以重置熔断。`;
}

/**
 * 扫描当前目标轮次（同一 goal_round_id + goal_revision）按时间倒序排列的最近决策：
 * - 遇到任意非 `failed` 决策（含 `dispatched` / `slept` / 人工恢复写入的 `circuit_breaker_reset`）立即截断；
 * - 若开头连续 `threshold`（默认 3）次均因同一不可自动恢复错误码失败，触发熔断并要求自动暂停该轮 autopilot。
 */
export function evaluateConsecutiveSameErrorCircuit(
  recentDecisionsDesc: readonly GoalDispatcherCircuitDecisionSample[],
  options: {
    goalRoundId?: string | null;
    goalRevision?: number | null;
    threshold?: number;
  } = {},
): GoalDispatcherCircuitEvaluation {
  const threshold = Math.max(2, Math.trunc(options.threshold ?? GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD));
  const targetRoundId = options.goalRoundId ?? null;
  const targetRevision = typeof options.goalRevision === "number" && Number.isFinite(options.goalRevision)
    ? options.goalRevision
    : null;

  let headErrorCode: string | null = null;
  let consecutiveFailures = 0;

  for (const decision of recentDecisionsDesc) {
    if (targetRoundId && decision.goal_round_id && decision.goal_round_id !== targetRoundId) {
      continue;
    }
    if (targetRevision !== null && typeof decision.goal_revision === "number" && decision.goal_revision !== targetRevision) {
      continue;
    }
    if (decision.outcome !== "failed") {
      break;
    }
    const code = extractGoalDispatcherErrorCodeFromDecision(decision);
    if (!code) {
      break;
    }
    if (headErrorCode === null) {
      if (isAutoRecoverableGoalDispatcherError(code)) {
        return {
          tripped: false,
          errorCode: code,
          consecutiveFailures: 0,
          threshold,
          autoRecoverable: true,
          detail: null,
        };
      }
      headErrorCode = code;
      consecutiveFailures = 1;
    } else if (code === headErrorCode) {
      consecutiveFailures += 1;
    } else {
      break;
    }
    if (consecutiveFailures >= threshold) {
      return {
        tripped: true,
        errorCode: headErrorCode,
        consecutiveFailures,
        threshold,
        autoRecoverable: false,
        detail: formatSameErrorCircuitDetail(headErrorCode, consecutiveFailures),
      };
    }
  }

  return {
    tripped: false,
    errorCode: headErrorCode,
    consecutiveFailures,
    threshold,
    autoRecoverable: false,
    detail: null,
  };
}
