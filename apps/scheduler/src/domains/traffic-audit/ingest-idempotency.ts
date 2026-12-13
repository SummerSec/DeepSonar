import type { AttributionStatus, CaptureStatus, TrafficClass, TrafficProtocol } from "./contract.js";

export class TrafficAuditSeqConflictError extends Error {
  readonly statusCode = 409;
  readonly errorCode = "TRAFFIC_SEQ_CONFLICT";

  constructor(
    public readonly jobId: string,
    public readonly attemptId: string,
    public readonly seq: number,
    public readonly mismatchedFields: string[],
  ) {
    super(`traffic evidence seq ${seq} already exists with different content (${mismatchedFields.join(", ")})`);
    this.name = "TrafficAuditSeqConflictError";
  }
}

export interface IncomingTrafficRecordFingerprint {
  agentInstanceId: string | null;
  agentRole: string;
  attributionStatus: AttributionStatus;
  observedAt: string | null;
  trafficClass: TrafficClass;
  protocol: TrafficProtocol;
  captureStatus: CaptureStatus;
  visibilityReason: string | null;
  method: string | null;
  scheme: string | null;
  targetHost: string | null;
  targetPort: number | null;
  pathQuery: string | null;
  statusCode: number | null;
  dnsEvidence: Record<string, unknown> | null;
  blobSha256: string | null;
}

export interface ExistingTrafficRecordSnapshot {
  agent_instance_id?: unknown;
  agent_role?: unknown;
  attribution_status?: unknown;
  observed_at?: unknown;
  traffic_class?: unknown;
  protocol?: unknown;
  capture_status?: unknown;
  visibility_reason?: unknown;
  method?: unknown;
  scheme?: unknown;
  target_host?: unknown;
  target_port?: unknown;
  path_query?: unknown;
  status_code?: unknown;
  dns_evidence_json?: unknown;
  summary_json?: unknown;
  blob_sha256?: unknown;
}

export type TrafficRecordRetryComparison =
  | { kind: "exact_duplicate" }
  | { kind: "degraded_duplicate" }
  | { kind: "conflict"; mismatchedFields: string[] };

function normalizeNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function normalizeEpochMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function readUnpersistedPayloadSha256(summaryJson: unknown): string | null {
  const parsed = parseMaybeJson(summaryJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = (parsed as Record<string, unknown>).unpersisted_payload_sha256;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Compare an incoming retry against an already-committed `(job_id, attempt_id, seq)` row.
 * Separates three verdicts:
 * - `exact_duplicate`: provably identical attribution, explicit observed_at, metadata, and payload digest
 *   (including server-quota-truncated rows verified via `summary_json.unpersisted_payload_sha256`).
 * - `degraded_duplicate`: metadata/attribution/observed_at all match an already-committed row, while the
 *   retry is a stripped `ingest_payload_too_large` fallback probe that cannot prove body equality.
 * - `conflict`: any identity, attribution, explicit observed_at, or payload digest mismatch.
 */
export function compareExistingTrafficRecord(
  existing: ExistingTrafficRecordSnapshot,
  incoming: IncomingTrafficRecordFingerprint,
): TrafficRecordRetryComparison {
  const mismatchedFields: string[] = [];

  if (normalizeNullableString(existing.agent_instance_id) !== incoming.agentInstanceId) {
    mismatchedFields.push("agent_instance_id");
  }
  if (String(existing.agent_role ?? "unknown") !== incoming.agentRole) {
    mismatchedFields.push("agent_role");
  }
  if (String(existing.attribution_status ?? "") !== incoming.attributionStatus) {
    mismatchedFields.push("attribution_status");
  }
  if (incoming.observedAt !== null) {
    const existingMs = normalizeEpochMs(existing.observed_at);
    const incomingMs = normalizeEpochMs(incoming.observedAt);
    if (existingMs === null || incomingMs === null || existingMs !== incomingMs) {
      mismatchedFields.push("observed_at");
    }
  }

  if (String(existing.traffic_class ?? "") !== incoming.trafficClass) mismatchedFields.push("traffic_class");
  if (String(existing.protocol ?? "") !== incoming.protocol) mismatchedFields.push("protocol");
  if (normalizeNullableString(existing.method) !== incoming.method) mismatchedFields.push("method");
  if (normalizeNullableString(existing.scheme) !== incoming.scheme) mismatchedFields.push("scheme");
  if (normalizeNullableString(existing.target_host) !== incoming.targetHost) mismatchedFields.push("target_host");
  if (normalizeNullableNumber(existing.target_port) !== incoming.targetPort) mismatchedFields.push("target_port");
  if (normalizeNullableString(existing.path_query) !== incoming.pathQuery) mismatchedFields.push("path_query");
  if (normalizeNullableNumber(existing.status_code) !== incoming.statusCode) mismatchedFields.push("status_code");

  const existingDns = canonicalJson(parseMaybeJson(existing.dns_evidence_json));
  const incomingDns = canonicalJson(incoming.dnsEvidence ?? null);
  if (existingDns !== incomingDns) mismatchedFields.push("dns_evidence");

  const existingStatus = String(existing.capture_status ?? "");
  const existingReason = normalizeNullableString(existing.visibility_reason);
  const existingSha = normalizeNullableString(existing.blob_sha256);
  const existingUnpersistedSha = readUnpersistedPayloadSha256(existing.summary_json);
  const incomingSha = incoming.blobSha256;

  const exactPayloadMatch = existingSha === incomingSha
    && existingStatus === incoming.captureStatus
    && existingReason === incoming.visibilityReason;

  // Retry resending the full record after the server truncated it on storage quota:
  // only provable when the original payload digest persisted in summary_json matches exactly.
  const isQuotaTruncatedRow = existingStatus === "truncated"
    && (existingReason === "attempt_storage_quota_exceeded" || existingReason === "project_storage_quota_exceeded")
    && existingSha === null;
  const quotaTruncatedExactMatch = isQuotaTruncatedRow
    && incomingSha !== null
    && existingUnpersistedSha !== null
    && existingUnpersistedSha === incomingSha;

  // Shipper fell back to a stripped metadata-only probe after the intact record already committed.
  // Body equality cannot be proven without the stripped payload, so report degraded_duplicate distinctly.
  const degradedFallbackProbe = incoming.captureStatus === "truncated"
    && incoming.visibilityReason === "ingest_payload_too_large"
    && incomingSha === null
    && (existingStatus === "complete" || existingSha !== null || existingUnpersistedSha !== null);

  if (exactPayloadMatch || quotaTruncatedExactMatch) {
    return mismatchedFields.length === 0
      ? { kind: "exact_duplicate" }
      : { kind: "conflict", mismatchedFields };
  }

  if (degradedFallbackProbe) {
    return mismatchedFields.length === 0
      ? { kind: "degraded_duplicate" }
      : { kind: "conflict", mismatchedFields };
  }

  if (isQuotaTruncatedRow && incomingSha !== null) {
    mismatchedFields.push("payload_sha256");
  } else {
    if (existingSha !== incomingSha) mismatchedFields.push("blob_sha256");
    if (existingStatus !== incoming.captureStatus) mismatchedFields.push("capture_status");
    if (existingReason !== incoming.visibilityReason) mismatchedFields.push("visibility_reason");
  }

  return { kind: "conflict", mismatchedFields };
}
