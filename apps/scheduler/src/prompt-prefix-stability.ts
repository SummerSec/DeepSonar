/**
 * 提示词前缀稳定性工具（#1580）。
 * - 递归按键名排序序列化 JSON，消除对象键序抖动对上游 Prompt Cache 的破坏；
 * - 统一把静态协议/角色约束/冻结任务目标置顶，把动态画布 YAML 与当轮触发上下文置底，
 *   确保同一任务多轮调用间静态前缀逐字节稳定。
 */
import { createHash } from "node:crypto";

export const PROMPT_DYNAMIC_BOUNDARY = "\n\n---\n";

/** 递归规范化普通对象键序（数组保序、原始值与 null 原样保留）。 */
export function canonicalizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item, depth + 1));
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  const source = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    const entry = source[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJsonValue(entry, depth + 1);
    }
  }
  return sorted;
}

/** 确定性 JSON 序列化：等价对象无论原键序如何均输出逐字节一致字符串。 */
export function stableJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

function cleanSegment(segment: string): string {
  return segment.replace(/\r\n/g, "\n").trim();
}

/**
 * 组合「静态前缀 + 动态后缀」提示词。
 * 仅保留非空段，确保静态段严格位于动态段之前。
 */
export function composeStablePrompt(input: {
  staticPrefix: readonly string[];
  dynamicSuffix: readonly string[];
}): {
  prompt: string;
  staticPrefix: string;
  dynamicSuffix: string;
  prefixSha256: string;
} {
  const staticParts = input.staticPrefix.map(cleanSegment).filter((part) => part.length > 0);
  const dynamicParts = input.dynamicSuffix.map(cleanSegment).filter((part) => part.length > 0);
  const staticPrefix = staticParts.join("\n\n");
  const dynamicSuffix = dynamicParts.join("\n\n");
  const prompt =
    staticPrefix && dynamicSuffix
      ? `${staticPrefix}${PROMPT_DYNAMIC_BOUNDARY}${dynamicSuffix}`
      : staticPrefix || dynamicSuffix;
  const prefixSha256 = createHash("sha256").update(staticPrefix, "utf8").digest("hex");
  return { prompt, staticPrefix, dynamicSuffix, prefixSha256 };
}

/** 从由 `composeStablePrompt` 生成的文本中切出静态前缀与摘要（用于回归测试与诊断）。 */
export function extractStaticPromptPrefix(prompt: string): { staticPrefix: string; prefixSha256: string } {
  const normalized = prompt.replace(/\r\n/g, "\n");
  const idx = normalized.indexOf(PROMPT_DYNAMIC_BOUNDARY);
  const staticPrefix = idx >= 0 ? normalized.slice(0, idx) : normalized;
  return {
    staticPrefix,
    prefixSha256: createHash("sha256").update(staticPrefix, "utf8").digest("hex"),
  };
}
