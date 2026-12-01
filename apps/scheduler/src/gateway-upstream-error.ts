/**
 * 上游 4xx/5xx 的**平台稳定码**投影（#1346 评审：只持久化平台定义的稳定码、HTTP 状态与安全关联标识）。
 *
 * 上游错误体是外部可控内容：即使字段长得像标识符也可能含敏感值，所以这里**完全不读正文**，
 * 只根据 HTTP 状态产出平台自己的稳定码，并带上字节数（不保留内容）与网关请求 id。
 */
/** 字节数是「实际观测」的语义：压缩体不计数、中断只算部分，必须显式区分。 */
export type UpstreamBodyState = "observed" | "not_counted" | "incomplete";

export type UpstreamErrorDetail = {
  status: number;
  code: string;
  body_bytes: number;
  body_state: UpstreamBodyState;
  /** 调用方经 x-deepsonar-request-id 传入的 ID：**不是网关签发**，不能单独作为可信归因。 */
  caller_request_id: string | null;
};

/** 平台稳定码：4xx=客户端请求被上游拒绝，5xx=上游不可用；其它返回 null。 */
export function stableUpstreamCode(status: number): string | null {
  if (!Number.isInteger(status)) return null;
  if (status >= 500 && status <= 599) return "gateway_upstream_unavailable";
  if (status >= 400 && status <= 499) return "gateway_upstream_rejected";
  return null;
}

/** 固定字段的一行日志；不含上游 type/code/param/正文，也不含凭据。 */
export function formatUpstreamError(detail: UpstreamErrorDetail): string {
  return `[gateway] upstream_error status=${detail.status} code=${detail.code} bytes=${detail.body_bytes} body_state=${detail.body_state} caller_request_id=${detail.caller_request_id ?? "-"}`;
}
