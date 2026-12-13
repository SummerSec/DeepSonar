import type { CaptureStatus, TrafficClass, TrafficProtocol } from "./contract.js";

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
  blob_sha256?: unknown;
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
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
 * Returns `{ match: true }` for identical retries, server-quota-truncated retries, and
 * single-record metadata-only fallback probes targeting an already-persisted complete row;
 * returns `{ match: false, mismatchedFields }` when the same seq carries different traffic.
 */
export function compareExistingTrafficRecord(
  existing: ExistingTrafficRecordSnapshot,
  incoming: IncomingTrafficRecordFingerprint,
): { match: true } | { match: false; mismatchedFields: string[] } {
  const mismatchedFields: string[] = [];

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
  const incomingSha = incoming.blobSha256;

  const exactPayloadMatch = existingSha === incomingSha
    && existingStatus === incoming.captureStatus
    && existingReason === incoming.visibilityReason;

  // Retry resending the full record after the server already truncated it on storage quota.
  const quotaTruncatedRetry = existingStatus === "truncated"
    && (existingReason === "attempt_storage_quota_exceeded" || existingReason === "project_storage_quota_exceeded")
    && existingSha === null
    && incomingSha !== null;

  // Shipper fell back to a metadata-only probe after the intact record already committed
  // on an attempt whose HTTP 200 response was lost in transit.
  const metadataOnlyFallbackRetry = incoming.captureStatus === "truncated"
    && incoming.visibilityReason === "ingest_payload_too_large"
    && incomingSha === null
    && (existingStatus === "complete" || existingSha !== null);

  if (!exactPayloadMatch && !quotaTruncatedRetry && !metadataOnlyFallbackRetry) {
    if (existingSha !== incomingSha) mismatchedFields.push("blob_sha256");
    if (existingStatus !== incoming.captureStatus) mismatchedFields.push("capture_status");
    if (existingReason !== incoming.visibilityReason) mismatchedFields.push("visibility_reason");
  }

  return mismatchedFields.length === 0
    ? { match: true }
    : { match: false, mismatchedFields };
}
