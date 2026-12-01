/**
 * 上游 4xx/5xx 的结构化摘要（#1346）。
 *
 * 只投影**已知枚举**与布尔形状：上游错误体是外部可控内容，按字符形状放行会把凭据、
 * 私有资源名或用户内容原样带进日志，所以：
 * - `type` 只认白名单里的已知错误类型，其余记 `unlisted`；
 * - `code` / `param` 只记「有没有」，不记值（`param` 常含用户字段路径）；
 * - 正文、`message`、请求头一律不读。
 */
export const UPSTREAM_ERROR_BODY_LIMIT = 8 * 1024;

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error",
  "rate_limit_error", "api_error", "overloaded_error", "insufficient_quota",
  "invalid_api_key", "model_not_found", "context_length_exceeded",
]);

export type UpstreamErrorShape = {
  status: number;
  type: "absent" | "unlisted" | string;
  code: "present" | "absent";
  param: "present" | "absent";
  body_bytes: number;
};

const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** status < 400 或非法状态码返回 null；正文不可解析时只保留状态与字节数。 */
export function summarizeUpstreamError(status: number, body: Buffer): UpstreamErrorShape | null {
  if (!Number.isInteger(status) || status < 400) return null;
  let type: UpstreamErrorShape["type"] = "absent";
  let code: UpstreamErrorShape["code"] = "absent";
  let param: UpstreamErrorShape["param"] = "absent";
  if (body.length) {
    try {
      const root = record(JSON.parse(body.toString("utf8")));
      const error = record(root?.error) ?? root;
      const declared = text(error?.type) ?? text(root?.type);
      type = declared === null ? "absent" : KNOWN_TYPES.has(declared) ? declared : "unlisted";
      code = text(error?.code) ?? text(root?.code) ? "present" : "absent";
      param = text(error?.param) ?? text(root?.param) ? "present" : "absent";
    } catch {
      /* 非 JSON 错误体：只保留状态与字节数，不猜成因。 */
    }
  }
  return { status, type, code, param, body_bytes: body.length };
}

/** 固定词表的一行日志，便于检索；不含正文、字段值、请求头。 */
export function formatUpstreamError(shape: UpstreamErrorShape): string {
  return `[gateway] upstream_error status=${shape.status} type=${shape.type}`
    + ` code=${shape.code} param=${shape.param} bytes=${shape.body_bytes}`;
}
