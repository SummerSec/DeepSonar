/**
 * #913/#947/#1045/#1393/#1740：完成拒绝码全仓唯一真相源。
 * - 只定义稳定完成拒绝码及各运行时允许的精确外壳；
 * - 每层严格 ^...$ 锚定，拒绝多余前缀、尾随诊断与未拆壳 JSON 伪造；
 * - Pi 与 process 路径保持 ASCII /i（禁止 /iu Unicode 折叠，防止长 s U+017F 绕过 #1393）。
 */
export const COMPLETION_ALREADY_ACCEPTED_CODE = "COMPLETION_ALREADY_ACCEPTED" as const;

export type StructuredRunnerErrorCode = typeof COMPLETION_ALREADY_ACCEPTED_CODE;

const COMPLETION_REFUSAL_CODE =
  `(?:409:? )?(?:${COMPLETION_ALREADY_ACCEPTED_CODE}|Completion already accepted; reconcile its receipt|A completion is already durably accepted; read its receipt)`;

const refusalPattern = (shells: readonly string[], flags = "iu"): RegExp =>
  new RegExp(`^(?:${shells.join("|")})${COMPLETION_REFUSAL_CODE}$`, flags);

const PI_COMPACTION_SHELLS = [
  "(?:Auto-compaction|Context overflow recovery|Compaction) failed: (?:(?:Turn prefix summarization|Summarization) failed: )?",
  "(?:Turn prefix summarization|Summarization) failed: ",
] as const;

const COMPLETION_REFUSAL_PATTERNS = {
  piBare: refusalPattern([""], "i"),
  piMessage: refusalPattern(["", "Pi message ended: error: "], "i"),
  piCompaction: refusalPattern(PI_COMPACTION_SHELLS, "i"),
  dsh: refusalPattern(["DSH turn ended: error: "], "iu"),
  piProcessInner: refusalPattern(["", "Pi message ended: error: "], "i"),
  piCompactionProcessInner: refusalPattern(["", "Pi message ended: error: ", ...PI_COMPACTION_SHELLS], "i"),
};

/** 匹配 Pi 原始消息错误中的裸完成拒绝码（不接受重复前缀或 JSON 外壳）。 */
export function isPiBareCompletionRefusal(raw: unknown): boolean {
  return typeof raw === "string" && COMPLETION_REFUSAL_PATTERNS.piBare.test(raw);
}

/** 匹配 Pi 结构化消息终态（含空外壳或 Pi message ended: error: 外壳）。 */
export function isPiMessageCompletionRefusal(raw: unknown): boolean {
  return typeof raw === "string" && COMPLETION_REFUSAL_PATTERNS.piMessage.test(raw);
}

/** 匹配 Pi 自动压缩/摘要失败精确包装的完成拒绝（必须带合法压缩或摘要外壳）。 */
export function isPiCompactionCompletionRefusal(raw: unknown): boolean {
  return typeof raw === "string" && COMPLETION_REFUSAL_PATTERNS.piCompaction.test(raw);
}

/** 匹配 Pi 全部结构化终态完成拒绝（消息终态或压缩包装终态）。 */
export function isPiStructuredCompletionRefusal(raw: unknown): boolean {
  return isPiMessageCompletionRefusal(raw) || isPiCompactionCompletionRefusal(raw);
}

/** 匹配 DSH 结构化 turn 终态完成拒绝。 */
export function isDshCompletionRefusal(raw: unknown): boolean {
  return typeof raw === "string" && COMPLETION_REFUSAL_PATTERNS.dsh.test(raw);
}

/**
 * 校验 structured_terminal 来源的完成拒绝：
 * - Pi 消息终态与 DSH turn 终态保持精确锚定；
 * - Pi 压缩包装终态必须同时具备适配器产出的结构化错误码与精确压缩外壳。
 */
export function matchesStructuredCompletionRefusal(
  error: string,
  runnerErrorCode?: StructuredRunnerErrorCode,
): boolean {
  if (COMPLETION_REFUSAL_PATTERNS.piMessage.test(error) || COMPLETION_REFUSAL_PATTERNS.dsh.test(error)) {
    return true;
  }
  return runnerErrorCode === COMPLETION_ALREADY_ACCEPTED_CODE
    && COMPLETION_REFUSAL_PATTERNS.piCompaction.test(error);
}

/**
 * 校验 process 来源本地退出框架（agent CLI 退出码 [1-127]: <inner>）内层：
 * - 不接受 DSH 终态包装（#1393）；
 * - Pi 压缩包装内层必须同时具备适配器经安全退出传递的稳定错误码。
 */
export function matchesProcessInnerCompletionRefusal(
  innerError: string,
  runnerErrorCode?: StructuredRunnerErrorCode,
): boolean {
  if (COMPLETION_REFUSAL_PATTERNS.piProcessInner.test(innerError)) return true;
  return runnerErrorCode === COMPLETION_ALREADY_ACCEPTED_CODE
    && COMPLETION_REFUSAL_PATTERNS.piCompactionProcessInner.test(innerError);
}
