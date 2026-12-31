import { ControlInputError, invalidControlPayload } from "./control-input.js";

/** 同一个 U+0000 写入 JSONB 会触发 22P05，写入 TEXT 则触发 22021。 */
export const EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON = "event_payload_control_characters";

export const EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE =
  `${EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON}: 事件载荷含 U+0000 控制字符，请替换为可打印文本后重新提交。`;

// 端口、耗时也可能是 22021。仅认完整裸码、数据库标记或写入失败后缀。
const PG_INPUT_RE = /\b22P05\b|unsupported Unicode escape sequence|^\s*22021\s*$|\b(?:SQLSTATE|PG|Postgres(?:ql)?)[:=]?\s*22021\b|(?:写入失败|入库失败|insert failed|write failed)\s*\(22021\)\s*$/iu;
const INVALID_UTF8_BYTE = /invalid byte sequence for encoding "UTF-?8":\s*(0x[\da-f]{2})\b/iu;

function matchesPgInput(message: unknown, code?: unknown): boolean {
  if (typeof message === "string") {
    // PostgreSQL 的 22021 也用于其他非法编码，明确的字节值优先于通用错误码。
    const byte = INVALID_UTF8_BYTE.exec(message)?.[1];
    if (byte) return byte.toLowerCase() === "0x00";
    if (PG_INPUT_RE.test(message) || message.includes(`${EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON}:`)) return true;
  }
  return code === "22P05" || code === "22021";
}

export function isPgInputErrorMessage(error: unknown): boolean {
  const seen = new WeakSet<object>();
  function visit(value: unknown, depth: number): boolean {
    if (depth > 8) return false;
    if (!value || typeof value !== "object") return matchesPgInput(value);
    if (seen.has(value)) return false;
    seen.add(value);
    return matchesPgInput("message" in value ? value.message : undefined, "code" in value ? value.code : undefined)
      || ("cause" in value && visit(value.cause, depth + 1))
      || ("error" in value && visit(value.error, depth + 1));
  }
  return visit(error, 0);
}

export function pgInputRejection(error: unknown): ControlInputError | undefined {
  if (!(error instanceof ControlInputError) && isPgInputErrorMessage(error)) {
    return invalidControlPayload(EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE, "payload");
  }
}