import { ControlInputError, invalidControlPayload } from "./control-input.js";

/** 同一个 U+0000 写入 JSONB 会触发 22P05，写入 TEXT 则触发 22021。 */
export const EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON = "event_payload_control_characters";

export const EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE =
  `${EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON}: 事件载荷含 U+0000 控制字符，请替换为可打印文本后重新提交。`;

// 22021 也是合法端口号。文本中只认独立错误码和带数据库错误标记的数字。
const PG_INPUT_RE = /\b22P05\b|(?:^|\(|\b(?:SQLSTATE|PG|Postgres(?:ql)?|code|error)[:=]?\s*)22021\b|unsupported Unicode escape sequence|invalid byte sequence for encoding "UTF8": 0x00\b/iu;

export function isPgInputErrorMessage(error: unknown): boolean {
  if (error && typeof error === "object") {
    if ("code" in error && (error.code === "22P05" || error.code === "22021")) return true;
    error = "message" in error ? error.message : undefined;
  }
  return typeof error === "string" && (PG_INPUT_RE.test(error) || error.includes(`${EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON}:`));
}

export function pgInputRejection(error: unknown): ControlInputError | undefined {
  if (!(error instanceof ControlInputError) && isPgInputErrorMessage(error)) {
    return invalidControlPayload(EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE, "payload");
  }
}