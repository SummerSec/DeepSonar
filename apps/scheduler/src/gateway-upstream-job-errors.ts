// 上游 4xx/5xx 的平台稳定码在 Job 维度的只读投影（#1346）。
// 数据源是网关写入的审计行：查看历史不需要模型上下文，也不回显任何上游正文。
import type { sql } from "./db.js";

export const GATEWAY_UPSTREAM_ERROR_LIMIT = 10;

export type GatewayUpstreamBodyState = "observed" | "not_counted" | "incomplete";
export type GatewayUpstreamCode = "gateway_upstream_queue_reported" | "gateway_upstream_rejected" | "gateway_upstream_unavailable";

export interface GatewayUpstreamErrorRow {
  status: number;
  code: GatewayUpstreamCode;
  body_state: GatewayUpstreamBodyState;
  caller_request_id: string | null;
  attempt_id: string | null;
  at: string;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uuidOf(value: unknown): string | null {
  return typeof value === "string" && UUID_SHAPE.test(value) ? value.toLowerCase() : null;
}

function bodyStateOf(value: unknown): GatewayUpstreamBodyState | null {
  return value === "observed" || value === "not_counted" || value === "incomplete" ? value : null;
}

function observedAtOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return null;
}

// 只有平台定义的稳定值可以出站：未知状态码、未登记的 code、缺失观测时间都整行丢弃，
// 不猜成因，也不把上游正文或未校验的值带进响应。
export function projectGatewayUpstreamError(value: unknown, at: unknown): GatewayUpstreamErrorRow | null {
  if (!isRecord(value)) return null;
  const status = value.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return null;
  const code = value.code;
  if (code === "gateway_upstream_queue_reported") {
    if ((status !== 406 && status !== 429) || value.body_state === "incomplete") return null;
  } else if (code !== "gateway_upstream_rejected" && code !== "gateway_upstream_unavailable") return null;
  const bodyState = bodyStateOf(value.body_state);
  if (bodyState === null) return null;
  const observedAt = observedAtOf(at);
  if (observedAt === null) return null;
  return {
    status,
    code,
    body_state: bodyState,
    caller_request_id: uuidOf(value.caller_request_id),
    attempt_id: uuidOf(value.attempt_id),
    at: observedAt,
  };
}

// 三个参数共同把扫描限制在一条有界区间上：
// - projectId 让查询走 audit_logs_project_idx(project_id, at DESC)，并排除与本 Job 项目不一致的审计行；
// - since（Job 自身的 created_at）给出时间下界：本 Job 的审计不可能早于它被创建，
//   于是索引只需范围扫描这段时间，而不是整条项目时间线。
export async function readGatewayUpstreamErrors(
  db: typeof sql,
  jobId: string,
  projectId: string,
  since: Date | string,
): Promise<GatewayUpstreamErrorRow[]> {
  const rows = await db<Array<{ after_json: unknown; at: unknown }>>`
    SELECT after_json, at FROM audit_logs
    WHERE action = 'gateway.upstream_error' AND resource_type = 'job'
      AND project_id = ${projectId} AND resource_id = ${jobId} AND at >= ${since}
    ORDER BY at DESC, id DESC LIMIT ${GATEWAY_UPSTREAM_ERROR_LIMIT}`;
  const projected: GatewayUpstreamErrorRow[] = [];
  for (const row of rows) {
    const item = projectGatewayUpstreamError(row.after_json, row.at);
    if (item !== null) projected.push(item);
  }
  return projected;
}
