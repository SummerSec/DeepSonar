/**
 * #1938：Control API `HANDLER_FAILED` 结构化服务端错误证据与连续失败计数告警。
 * 复用 `safe-error-log` 脱敏规则，绝不记录凭据、token、私钥、私有主机或完整请求体。
 */
import { inc } from "../../metrics.js";
import { redactErrorMessageForLog, summarizeErrorForLog } from "../../safe-error-log.js";

const MAX_TRACKED_KEYS = 2048;
const SAFE_STACK_FRAME_MAX = 3;
const SAFE_ID_MAX = 128;

const consecutiveHandlerFailures = new Map<string, number>();

export interface PlatformHandlerFailureAuditDetail {
  error_name: string;
  cause_code?: string;
  stack_top: string | null;
  consecutive_count: number;
}

export interface LogPlatformHandlerFailureInput {
  jobId: string;
  attemptId?: string | null;
  operation: string;
  eventId?: string | null;
  idempotencyKey?: string | null;
  error: unknown;
  phase?: string | null;
}

function safeId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? redactErrorMessageForLog(trimmed).slice(0, SAFE_ID_MAX) : null;
}

function safeLabel(value: string | null | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim();
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(cleaned) ? cleaned : fallback;
}

function failureCounterKey(jobId: string, operation: string): string {
  return `${jobId}:${operation}`;
}

function unwrapHandlerFailureCause(error: unknown): unknown {
  if (
    error
    && typeof error === "object"
    && (error as { name?: unknown }).name === "PlatformRuntimeHandlerError"
    && (error as { code?: unknown }).code === "HANDLER_FAILED"
    && "cause" in error
    && (error as { cause?: unknown }).cause !== undefined
  ) {
    return (error as { cause?: unknown }).cause;
  }
  return error;
}

/** 仅提取跳过首行原始消息后的前 N 条 `at ...` 栈帧并逐帧脱敏，避免泄露内联消息或凭据。 */
export function extractSanitizedStackFrames(error: unknown, maxFrames = SAFE_STACK_FRAME_MAX): string[] {
  const root = unwrapHandlerFailureCause(error);
  const stack = root instanceof Error
    ? root.stack
    : root && typeof root === "object" && typeof (root as { stack?: unknown }).stack === "string"
      ? (root as { stack: string }).stack
      : undefined;
  if (!stack || maxFrames <= 0) return [];
  const frames: string[] = [];
  for (const rawLine of stack.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("at ")) continue;
    frames.push(redactErrorMessageForLog(trimmed));
    if (frames.length >= maxFrames) break;
  }
  return frames;
}

export function recordConsecutiveHandlerFailure(jobId: string, operation: string): number {
  const key = failureCounterKey(jobId, operation);
  const existing = consecutiveHandlerFailures.get(key) ?? 0;
  const next = existing + 1;
  if (consecutiveHandlerFailures.has(key)) {
    consecutiveHandlerFailures.delete(key);
  } else if (consecutiveHandlerFailures.size >= MAX_TRACKED_KEYS) {
    const oldest = consecutiveHandlerFailures.keys().next().value;
    if (oldest !== undefined) consecutiveHandlerFailures.delete(oldest);
  }
  consecutiveHandlerFailures.set(key, next);
  return next;
}

export function resetConsecutiveHandlerFailure(jobId: string, operation?: string): void {
  if (operation !== undefined) {
    consecutiveHandlerFailures.delete(failureCounterKey(jobId, operation));
    return;
  }
  const prefix = `${jobId}:`;
  for (const key of consecutiveHandlerFailures.keys()) {
    if (key.startsWith(prefix)) consecutiveHandlerFailures.delete(key);
  }
}

export function logPlatformHandlerFailure(
  input: LogPlatformHandlerFailureInput,
): PlatformHandlerFailureAuditDetail {
  const root = unwrapHandlerFailureCause(input.error);
  const summary = summarizeErrorForLog(root);
  const stackFrames = extractSanitizedStackFrames(root);
  const consecutiveCount = recordConsecutiveHandlerFailure(input.jobId, input.operation);
  const opLabel = safeLabel(input.operation, "unknown");
  const errLabel = safeLabel(summary.error_name, "Error");

  inc("deepsonar_platform_api_handler_failed_total", {
    operation: opLabel,
    error_name: errLabel,
  });
  if (consecutiveCount >= 2) {
    inc("deepsonar_platform_api_handler_repeated_failed_total", {
      operation: opLabel,
    });
  }

  const record: Record<string, unknown> = {
    job_id: safeId(input.jobId),
    attempt_id: safeId(input.attemptId),
    operation: opLabel,
    event_id: safeId(input.eventId),
    idempotency_key: safeId(input.idempotencyKey),
    ...(input.phase ? { phase: safeLabel(input.phase, "invoke") } : {}),
    error_name: summary.error_name,
    ...(summary.error_code ? { error_code: summary.error_code } : {}),
    ...(summary.error_status !== undefined ? { error_status: summary.error_status } : {}),
    error_message: summary.error_message,
    stack_frames: stackFrames,
    consecutive_count: consecutiveCount,
    ...(consecutiveCount >= 2 ? { alert: "repeated_handler_failed" } : {}),
  };
  console.error("[platform-api] HANDLER_FAILED", JSON.stringify(record));

  return {
    error_name: summary.error_name,
    ...(summary.error_code ? { cause_code: summary.error_code } : {}),
    stack_top: stackFrames[0] ?? null,
    consecutive_count: consecutiveCount,
  };
}
