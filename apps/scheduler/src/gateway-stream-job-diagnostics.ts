// #1677: Job 失败详情中的同 Attempt、同请求网关流诊断只读投影。
// 仅消费 gateway.usage_unconfirmed 的固定词表脱敏字段，不回显任何上游正文，
// 无法唯一匹配当前 Attempt 末次主请求时返回 unknown，绝不挪用其他请求的原因。
import type { sql } from "./db.js";
import type { UsageScanReason } from "./gateway-usage-shape.js";

const VALID_SCAN_REASONS = new Set<UsageScanReason>([
  "complete",
  "unsupported_protocol",
  "invalid_usage",
  "usage_regression",
  "invalid_json",
  "invalid_envelope",
  "event_mismatch",
  "unknown_event",
  "upstream_error",
  "missing_final_usage",
  "invalid_sequence",
  "truncated",
  "invalid_utf8",
  "frame_limit",
  "response_limit",
  "push_after_finish",
]);

const FAILED_ATTEMPT_STATUSES = new Set(["failed", "timeout", "orphan", "interrupted", "unknown"]);
const GATEWAY_STREAM_CONFLICT_PROBE_LIMIT = 2;

export type GatewayStreamDiagnosticCategory =
  | "upstream_queue_reported"
  | "upstream_error"
  | "stream_truncated"
  | "malformed_json"
  | "other_stream_diagnostic"
  | "unknown";

export type ClientStreamErrorCategory =
  | "malformed_sse_json"
  | "compaction_failed"
  | "runner_error"
  | "none";

export interface GatewayUsageUnconfirmedAuditRow {
  attempt_id: string;
  effect_id: string;
  request_no: number | null;
  workload: "main" | "observational_memory" | "unknown";
  http_status: number | null;
  protocol: string | null;
  sse: boolean | null;
  reason: UsageScanReason;
  queue_reported: boolean;
  observed_bytes: number | null;
  scanned_frames: number | null;
  final_usage_seen: boolean | null;
  stopped_early: boolean | null;
  at: string;
}

export interface GatewayStreamFailureDiagnostic {
  match_status: "matched" | "unknown";
  attempt_id: string;
  effect_id: string | null;
  request_no: number | null;
  workload: "main" | "observational_memory" | "unknown";
  http_status: number | null;
  gateway_reason: UsageScanReason | "unknown";
  category: GatewayStreamDiagnosticCategory;
  protocol: string | null;
  sse: boolean | null;
  observed_bytes: number | null;
  scanned_frames: number | null;
  final_usage_seen: boolean | null;
  stopped_early: boolean | null;
  effect_status: string | null;
  ledger_settlement_status: string | null;
  client_error_category: ClientStreamErrorCategory;
  observed_at: string | null;
  unmatched_reason?: "no_attempt_gateway_request" | "no_matching_gateway_diagnostic" | "ambiguous_gateway_diagnostic";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function observedAtOf(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return null;
}

export function classifyGatewayStreamCategory(reason: UsageScanReason): Exclude<GatewayStreamDiagnosticCategory, "unknown"> {
  if (reason === "upstream_error") return "upstream_error";
  if (reason === "truncated") return "stream_truncated";
  if (reason === "invalid_json") return "malformed_json";
  return "other_stream_diagnostic";
}

export function classifyClientStreamError(error: unknown): ClientStreamErrorCategory {
  if (typeof error !== "string" || !error.trim()) return "none";
  // A summary can fail with the same SSE parser error as a main response.
  if (/Auto-compaction failed: (?:Turn prefix summarization|Summarization) failed:/iu.test(error)) return "compaction_failed";
  if (/malformed server-sent event JSON/iu.test(error)) return "malformed_sse_json";
  if (/compaction/iu.test(error)) return "compaction_failed";
  return "runner_error";
}

export function projectGatewayUsageUnconfirmedAudit(value: unknown, at: unknown): GatewayUsageUnconfirmedAuditRow | null {
  if (!isRecord(value)) return null;
  const attemptId = typeof value.attempt_id === "string" && value.attempt_id ? value.attempt_id : null;
  const effectId = typeof value.effect_id === "string" && value.effect_id ? value.effect_id : null;
  const scan = isRecord(value.scan) ? value.scan : null;
  const observedAt = observedAtOf(at);
  if (!attemptId || !effectId || !scan || !observedAt) return null;
  const reason = typeof scan.reason === "string" && VALID_SCAN_REASONS.has(scan.reason as UsageScanReason)
    ? scan.reason as UsageScanReason
    : null;
  if (!reason) return null;
  const observedBytes = nonNegInt(scan.observed_bytes);
  const scannedFrames = nonNegInt(scan.scanned_frames);
  const workload = value.workload === "main" || value.workload === "observational_memory" ? value.workload : "unknown";
  const httpStatus = typeof value.http_status === "number" && Number.isInteger(value.http_status)
    && value.http_status >= 100 && value.http_status <= 599
    ? value.http_status
    : null;
  const protocol = typeof scan.protocol === "string" && scan.protocol.trim().length > 0 ? scan.protocol : null;
  const sse = typeof scan.sse === "boolean" ? scan.sse : null;
  const finalUsageSeen = typeof scan.final_usage_seen === "boolean" ? scan.final_usage_seen : null;
  const stoppedEarly = typeof scan.stopped_early === "boolean" ? scan.stopped_early : null;
  return {
    attempt_id: attemptId,
    effect_id: effectId,
    request_no: nonNegInt(value.request_no),
    workload,
    http_status: httpStatus,
    protocol,
    sse,
    reason,
    queue_reported: value.queue_reported === true && reason === "upstream_error"
      && (httpStatus === 406 || httpStatus === 429),
    observed_bytes: observedBytes,
    scanned_frames: scannedFrames,
    final_usage_seen: finalUsageSeen,
    stopped_early: stoppedEarly,
    at: observedAt,
  };
}

function selectLastMainRequest(
  attemptId: string,
  effects: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  // Job 详情按 step、created_at 升序读取。只跳过网关明确标记的观察记忆请求。
  // 身份不明的后续请求也可能属于主会话，不能越过它借用较早的排队提示。
  for (let i = effects.length - 1; i >= 0; i--) {
    const effect = effects[i]!;
    if (effect.attempt_id !== attemptId || effect.effect_kind !== "gateway_model_request") continue;
    const workload = isRecord(effect.intent_json) ? effect.intent_json.workload : undefined;
    if (workload === "observational_memory") continue;
    return workload === "main" ? effect : undefined;
  }
  return undefined;
}

function unknownGatewayStreamDiagnostic(input: {
  attemptId: string;
  effectId: string | null;
  effectStatus: string | null;
  ledgerStatus: string | null;
  clientCategory: ClientStreamErrorCategory;
  unmatchedReason: NonNullable<GatewayStreamFailureDiagnostic["unmatched_reason"]>;
}): GatewayStreamFailureDiagnostic {
  return {
    match_status: "unknown",
    attempt_id: input.attemptId,
    effect_id: input.effectId,
    request_no: null,
    workload: "unknown",
    http_status: null,
    gateway_reason: "unknown",
    category: "unknown",
    protocol: null,
    sse: null,
    observed_bytes: null,
    scanned_frames: null,
    final_usage_seen: null,
    stopped_early: null,
    effect_status: input.effectStatus,
    ledger_settlement_status: input.ledgerStatus,
    client_error_category: input.clientCategory,
    observed_at: null,
    unmatched_reason: input.unmatchedReason,
  };
}

export function correlateGatewayStreamFailureDiagnostic(input: {
  attempt: { id: string; status: string; error?: string | null };
  jobError?: string | null;
  effects: ReadonlyArray<Record<string, unknown>>;
  audits: readonly GatewayUsageUnconfirmedAuditRow[];
  ambiguous?: boolean;
}): GatewayStreamFailureDiagnostic | null {
  if (!FAILED_ATTEMPT_STATUSES.has(input.attempt.status)) return null;
  const clientCategory = classifyClientStreamError(input.attempt.error ?? input.jobError ?? null);
  const lastEffect = selectLastMainRequest(input.attempt.id, input.effects);
  if (!lastEffect) {
    return unknownGatewayStreamDiagnostic({
      attemptId: input.attempt.id,
      effectId: null,
      effectStatus: null,
      ledgerStatus: null,
      clientCategory,
      unmatchedReason: "no_attempt_gateway_request",
    });
  }
  const effectId = String(lastEffect.effect_id);
  const effectStatus = String(lastEffect.status);
  const ledgerStatus = lastEffect.ledger_settlement_status == null ? null : String(lastEffect.ledger_settlement_status);
  if (input.ambiguous) {
    return unknownGatewayStreamDiagnostic({
      attemptId: input.attempt.id,
      effectId,
      effectStatus,
      ledgerStatus,
      clientCategory,
      unmatchedReason: "ambiguous_gateway_diagnostic",
    });
  }
  const matched = input.audits.filter((a) => a.attempt_id === input.attempt.id && a.effect_id === effectId);
  if (matched.length !== 1 || matched[0]?.workload !== "main") {
    return unknownGatewayStreamDiagnostic({
      attemptId: input.attempt.id,
      effectId,
      effectStatus,
      ledgerStatus,
      clientCategory,
      unmatchedReason: matched.length === 0 ? "no_matching_gateway_diagnostic" : "ambiguous_gateway_diagnostic",
    });
  }
  const audit = matched[0]!;
  return {
    match_status: "matched",
    attempt_id: input.attempt.id,
    effect_id: effectId,
    request_no: audit.request_no,
    workload: audit.workload,
    http_status: audit.http_status,
    gateway_reason: audit.reason,
    category: audit.queue_reported ? "upstream_queue_reported" : classifyGatewayStreamCategory(audit.reason),
    protocol: audit.protocol,
    sse: audit.sse,
    observed_bytes: audit.observed_bytes,
    scanned_frames: audit.scanned_frames,
    final_usage_seen: audit.final_usage_seen,
    stopped_early: audit.stopped_early,
    effect_status: effectStatus,
    ledger_settlement_status: ledgerStatus,
    client_error_category: clientCategory,
    observed_at: audit.at,
  };
}

export async function readGatewayStreamFailureDiagnostic(
  db: typeof sql,
  input: {
    jobId: string;
    projectId: string;
    since: Date | string;
    jobError?: string | null;
    attempts: ReadonlyArray<Record<string, unknown>>;
    effects: ReadonlyArray<Record<string, unknown>>;
  },
): Promise<GatewayStreamFailureDiagnostic | null> {
  const latest = input.attempts[0];
  if (!latest) return null;
  const attempt = {
    id: String(latest.id),
    status: String(latest.status),
    error: typeof latest.error === "string" ? latest.error : null,
  };
  if (!FAILED_ATTEMPT_STATUSES.has(attempt.status)) return null;
  const lastEffect = selectLastMainRequest(attempt.id, input.effects);
  if (!lastEffect) {
    return correlateGatewayStreamFailureDiagnostic({
      attempt,
      jobError: input.jobError,
      effects: input.effects,
      audits: [],
    });
  }
  const effectId = String(lastEffect.effect_id);
  // 在 LIMIT 之前按同项目、同 Job、同 Attempt、同 effect 收窄：
  // 防止同 Job 的其他请求挤出目标记录，也防止两条冲突记录只有一条落入窗口而被误判为 matched。
  const rows = await db<Array<{ after_json: unknown; at: unknown }>>`
    SELECT after_json, at FROM audit_logs
    WHERE action = 'gateway.usage_unconfirmed' AND resource_type = 'job'
      AND project_id = ${input.projectId} AND resource_id = ${input.jobId} AND at >= ${input.since}
      AND after_json->>'attempt_id' = ${attempt.id} AND after_json->>'effect_id' = ${effectId}
    ORDER BY at DESC, id DESC LIMIT ${GATEWAY_STREAM_CONFLICT_PROBE_LIMIT}`;
  if (rows.length > 1) {
    return correlateGatewayStreamFailureDiagnostic({
      attempt,
      jobError: input.jobError,
      effects: input.effects,
      audits: [],
      ambiguous: true,
    });
  }
  const audits: GatewayUsageUnconfirmedAuditRow[] = [];
  for (const row of rows) {
    const projected = projectGatewayUsageUnconfirmedAudit(row.after_json, row.at);
    if (projected !== null) audits.push(projected);
  }
  return correlateGatewayStreamFailureDiagnostic({
    attempt,
    jobError: input.jobError,
    effects: input.effects,
    audits,
  });
}
