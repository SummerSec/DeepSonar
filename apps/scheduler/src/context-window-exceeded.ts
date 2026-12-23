/**
 * Provider 上下文窗口超限（Prompt is too long 等）分类与一次压缩重试预算。
 * 预算按本 Job 已消耗的 context_window_exceeded 次数计，不看 attempt_no。
 * 真压缩动作见 compactPromptForContextWindowRetry；同会话 resume 不自动续跑。
 */
export const MAX_AUTOMATIC_CONTEXT_WINDOW_RETRIES = 1;
export const CONTEXT_WINDOW_EXCEEDED_REASON = "context_window_exceeded";
export const CONTEXT_WINDOW_COMPACT_RETRY_PAYLOAD_KEY = "context_window_compact_retry";

const CONTEXT_WINDOW_EXCEEDED_RE =
  /prompt\s+is\s+too\s+long|context_length_exceeded|maximum\s+context\s+length|context\s+window/i;

/** ~4 chars / token；给 system / tools / 会话余量后目标占用比例。 */
const CHARS_PER_TOKEN = 4;
const COMPACT_TARGET_RATIO = 0.55;
const COMPACT_HEAD_RATIO = 0.4;
const COMPACT_TAIL_RATIO = 0.2;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

export interface AutomaticContextWindowRetryPlan {
  retry: boolean;
  nextRetryCount: number;
}

export interface ContextWindowCompactRetryMarker {
  requested: true;
  reason: typeof CONTEXT_WINDOW_EXCEEDED_REASON;
  requested_at: string;
  source_error?: string;
}

export interface CompactPromptResult {
  prompt: string;
  compacted: boolean;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  budgetTokens: number;
}

/** Protected task rules must fail visibly rather than disappear during retry. */
export class TaskContractPromptBudgetExceededError extends Error {
  readonly code = "task_contract_prompt_budget_exceeded";
  constructor(readonly requiredTokens: number, readonly targetTokens: number) {
    super(`task_contract_prompt_budget_exceeded: frozen task rules require approximately ${requiredTokens} tokens; compact input budget is ${targetTokens}. Reduce the contract or select a larger model budget before a new dispatch.`);
  }
}

export function isContextWindowExceededMessage(text: string): boolean {
  return CONTEXT_WINDOW_EXCEEDED_RE.test(text);
}

export function readContextWindowExceededReason(outcome: unknown): string | null {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const reason = (outcome as Record<string, unknown>).reason;
  return typeof reason === "string" && reason.trim() ? reason.trim() : null;
}

export function isConsumedContextWindowRetry(row: {
  status?: unknown;
  outcome_json?: unknown;
  state_json?: unknown;
}): boolean {
  if (String(row.status ?? "") === "active") return false;
  if (readContextWindowExceededReason(row.outcome_json) === CONTEXT_WINDOW_EXCEEDED_REASON) return true;
  const state = row.state_json;
  if (state && typeof state === "object" && !Array.isArray(state)) {
    return readContextWindowExceededReason((state as Record<string, unknown>).outcome) === CONTEXT_WINDOW_EXCEEDED_REASON;
  }
  return false;
}

export function countConsumedContextWindowRetries(
  rows: Array<{ status?: unknown; outcome_json?: unknown; state_json?: unknown }>,
): number {
  return rows.reduce((n, row) => n + (isConsumedContextWindowRetry(row) ? 1 : 0), 0);
}

export function planAutomaticContextWindowRetry(
  consumedRetries: number,
): AutomaticContextWindowRetryPlan {
  const consumed = Number.isFinite(consumedRetries)
    ? Math.max(0, Math.floor(consumedRetries))
    : 0;
  if (consumed < MAX_AUTOMATIC_CONTEXT_WINDOW_RETRIES) {
    return { retry: true, nextRetryCount: consumed + 1 };
  }
  return { retry: false, nextRetryCount: consumed };
}

export function estimatePromptTokens(text: string): number {
  const chars = text.length;
  if (chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function resolveContextWindowBudgetTokens(contextWindowTokens: number | null | undefined): number {
  if (typeof contextWindowTokens === "number" && Number.isFinite(contextWindowTokens) && contextWindowTokens >= 1024) {
    return Math.floor(contextWindowTokens);
  }
  return DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/**
 * 一次压缩重试：保留首尾、丢弃中间证据/历史大段，并写入明确截断标记。
 * 供 executor 在 payload 带 compact_retry 标记时调用。冻结契约作为独立尾段，
 * 先预留预算再压缩普通上下文；无法完整容纳时明确失败，绝不静默裁剪规则。
 */
export function compactPromptForContextWindowRetry(
  prompt: string,
  contextWindowTokens?: number | null,
  protectedTaskContract = "",
): CompactPromptResult {
  const budgetTokens = resolveContextWindowBudgetTokens(contextWindowTokens);
  const targetTokens = Math.max(1024, Math.floor(budgetTokens * COMPACT_TARGET_RATIO));
  const fullPrompt = prompt + protectedTaskContract;
  const estimatedTokensBefore = estimatePromptTokens(fullPrompt);
  if (estimatedTokensBefore <= targetTokens) {
    return {
      prompt: fullPrompt,
      compacted: false,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      budgetTokens,
    };
  }
  const targetChars = targetTokens * CHARS_PER_TOKEN;
  const marker = `\n\n[deepsonar:context_window_compact_retry omitted_middle chars=${prompt.length} estimated_tokens=${estimatedTokensBefore} budget_tokens=${budgetTokens}]\n\n`;
  const remainingChars = targetChars - marker.length - protectedTaskContract.length;
  if (protectedTaskContract && remainingChars < 256) {
    throw new TaskContractPromptBudgetExceededError(
      estimatePromptTokens(protectedTaskContract + marker) + 64,
      targetTokens,
    );
  }
  const available = Math.max(256, remainingChars);
  const headLen = Math.max(128, Math.floor(available * COMPACT_HEAD_RATIO));
  const tailLen = Math.max(64, Math.floor(available * COMPACT_TAIL_RATIO));
  const head = prompt.slice(0, headLen);
  const tail = prompt.slice(Math.max(headLen, prompt.length - tailLen));
  const compactedPrompt = `${head}${marker}${tail}${protectedTaskContract}`;
  return {
    prompt: compactedPrompt,
    compacted: true,
    estimatedTokensBefore,
    estimatedTokensAfter: estimatePromptTokens(compactedPrompt),
    budgetTokens,
  };
}

export function buildContextWindowCompactRetryMarker(sourceError?: string): ContextWindowCompactRetryMarker {
  return {
    requested: true,
    reason: CONTEXT_WINDOW_EXCEEDED_REASON,
    requested_at: new Date().toISOString(),
    ...(sourceError?.trim() ? { source_error: sourceError.trim().slice(0, 500) } : {}),
  };
}

export function readContextWindowCompactRetryMarker(payload: unknown): ContextWindowCompactRetryMarker | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>)[CONTEXT_WINDOW_COMPACT_RETRY_PAYLOAD_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.requested !== true) return null;
  if (value.reason !== CONTEXT_WINDOW_EXCEEDED_REASON) return null;
  if (typeof value.requested_at !== "string" || !value.requested_at.trim()) return null;
  return {
    requested: true,
    reason: CONTEXT_WINDOW_EXCEEDED_REASON,
    requested_at: value.requested_at.trim(),
    ...(typeof value.source_error === "string" && value.source_error.trim()
      ? { source_error: value.source_error.trim().slice(0, 500) }
      : {}),
  };
}

/** 终态失败时的可操作文案；含估算 token / role context_window_tokens。 */
export function formatContextWindowExceededMessage(input: {
  errorMessage: string;
  contextWindowTokens?: number | null;
  estimatedPromptTokens?: number | null;
  compactRetryExhausted?: boolean;
}): string {
  const budget = input.contextWindowTokens == null
    ? null
    : resolveContextWindowBudgetTokens(input.contextWindowTokens);
  const estimated = typeof input.estimatedPromptTokens === "number" && Number.isFinite(input.estimatedPromptTokens)
    ? Math.max(0, Math.floor(input.estimatedPromptTokens))
    : null;
  const parts = [
    `${CONTEXT_WINDOW_EXCEEDED_REASON}: prompt exceeds model context window`,
    estimated != null ? `estimated_tokens≈${estimated}` : null,
    budget != null ? `context_window_tokens=${budget}` : "context_window_tokens=unknown",
    input.compactRetryExhausted
      ? "compaction retry exhausted — reduce evidence/history or raise role context_window_tokens"
      : "one-shot compaction retry available when budget remains",
  ].filter(Boolean);
  const detail = parts.join("; ");
  const original = input.errorMessage.trim();
  if (!original) return detail;
  if (original.includes(CONTEXT_WINDOW_EXCEEDED_REASON)) return original;
  return `${detail} | ${original.slice(0, 400)}`;
}

export interface SameSessionCompactionResumePlan {
  resume: boolean;
  cause:
    | "same_session_compaction_ready"
    | "missing_session_id"
    | "adapter_compaction_unsupported"
    | "unsettled_effects_block_resume"
    | "compaction_budget_exhausted";
  nextCompactionCount: number;
  targetTokens: number;
  deltaSinceRevision: string | null;
  deltaInstruction: string | null;
}

const CANVAS_REVISION_RE = /^\d+$/;

function normalizeCanvasRevision(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && CANVAS_REVISION_RE.test(value.trim())) return value.trim();
  return null;
}

/** 构造同会话压缩续接时的增量图查询提示，避免压缩后重复拉取整图。 */
export function buildContextCompactionDeltaPrompt(canvasRevision: string | null | undefined): string {
  const rev = normalizeCanvasRevision(canvasRevision);
  if (rev) {
    return `[Scheduler context compaction resume] 会话已完成上下文压缩；先调用 graph_query({"kind":"delta","since_revision":"${rev}","limit":50}) 读取自修订 ${rev} 以来的增量画布变化（若返回 resync_required=true 再回退 overview），不要重复拉取全图。`;
  }
  return `[Scheduler context compaction resume] 会话已完成上下文压缩；请先调用 graph_query({"kind":"overview"}) 获取当前 canvas_revision 后按需增量查询，不要重复拉取全图。`;
}

/**
 * 同会话上下文压缩后安全续跑决策：
 * - 必须具备有效 session_id 且当前 CLI adapter 支持压缩；
 * - 存在未决外部效果（effect_pending / unknown）时严禁自动续跑；
 * - 复用一次自动压缩预算，并透传 `canvas_revision` 走增量 `graph_query(kind="delta")`。
 */
export function planSameSessionContextCompactionResume(input: {
  hasSessionId: boolean;
  adapterSupportsCompaction: boolean;
  hasUnsettledEffects?: boolean;
  consumedCompactionResumes?: number;
  contextWindowTokens?: number | null;
  canvasRevision?: string | number | null;
}): SameSessionCompactionResumePlan {
  const consumed = Number.isFinite(input.consumedCompactionResumes)
    ? Math.max(0, Math.floor(input.consumedCompactionResumes ?? 0))
    : 0;
  const budgetTokens = resolveContextWindowBudgetTokens(input.contextWindowTokens);
  const targetTokens = Math.max(1024, Math.floor(budgetTokens * COMPACT_TARGET_RATIO));
  const deltaSinceRevision = normalizeCanvasRevision(input.canvasRevision);

  if (!input.hasSessionId) {
    return {
      resume: false,
      cause: "missing_session_id",
      nextCompactionCount: consumed,
      targetTokens,
      deltaSinceRevision,
      deltaInstruction: null,
    };
  }
  if (!input.adapterSupportsCompaction) {
    return {
      resume: false,
      cause: "adapter_compaction_unsupported",
      nextCompactionCount: consumed,
      targetTokens,
      deltaSinceRevision,
      deltaInstruction: null,
    };
  }
  if (input.hasUnsettledEffects === true) {
    return {
      resume: false,
      cause: "unsettled_effects_block_resume",
      nextCompactionCount: consumed,
      targetTokens,
      deltaSinceRevision,
      deltaInstruction: null,
    };
  }
  if (consumed >= MAX_AUTOMATIC_CONTEXT_WINDOW_RETRIES) {
    return {
      resume: false,
      cause: "compaction_budget_exhausted",
      nextCompactionCount: consumed,
      targetTokens,
      deltaSinceRevision,
      deltaInstruction: null,
    };
  }
  return {
    resume: true,
    cause: "same_session_compaction_ready",
    nextCompactionCount: consumed + 1,
    targetTokens,
    deltaSinceRevision,
    deltaInstruction: buildContextCompactionDeltaPrompt(deltaSinceRevision),
  };
}
