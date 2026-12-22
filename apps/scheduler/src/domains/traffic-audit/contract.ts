import { z } from "zod";

export const TRAFFIC_CLASSES = [
  "target",
  "platform_control",
  "model_gateway",
  "dns",
  "other",
] as const;
export type TrafficClass = (typeof TRAFFIC_CLASSES)[number];

export const TRAFFIC_PROTOCOLS = [
  "http",
  "https",
  "ws",
  "wss",
  "sse",
  "dns_udp",
  "dns_tcp",
  "doh_dot",
  "tcp",
  "udp",
  "unknown",
] as const;
export type TrafficProtocol = (typeof TRAFFIC_PROTOCOLS)[number];

export const CAPTURE_STATUSES = [
  "complete",
  "truncated",
  "interrupted",
  "handshake_only",
  "control_frames_omitted",
  "capture_failed",
  "plaintext_unavailable",
  "expired",
  "deleted",
] as const;
export type CaptureStatus = (typeof CAPTURE_STATUSES)[number];

export const ATTRIBUTION_STATUSES = [
  "verified",
  "sandbox_shared",
  "unknown",
] as const;
export type AttributionStatus = (typeof ATTRIBUTION_STATUSES)[number];

export const CAPTURE_MODES = [
  "disabled",
  "mitmproxy_transparent",
  "metadata_only",
  "unavailable",
] as const;
export type CaptureMode = (typeof CAPTURE_MODES)[number];

export const CAPTURE_SESSION_STATUSES = [
  "active",
  "complete",
  "incomplete",
  "failed",
  "storage_full",
  "restarted",
  "not_attached",
] as const;
export type CaptureSessionStatus = (typeof CAPTURE_SESSION_STATUSES)[number];

export const DEFAULT_RETENTION_DAYS = 30;
export const TRAFFIC_AUDIT_RETENTION_BOUNDS = {
  min: 1,
  max: 3650,
  default: DEFAULT_RETENTION_DAYS,
} as const;
/** Sidecar batch ingest route ceiling (24 MiB) for batched metadata + small inline payloads; large bodies stream via `/blobs`. */
export const TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES = 24 * 1024 * 1024;
/** Preview byte cap for request/response bodies returned inline by `GET /traffic-audit/:id/raw`; full bytes stream via `/download`. */
export const TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES = 256 * 1024;

export function resolveGlobalTrafficAuditRetentionDays(rulesJson: unknown): number {
  if (!rulesJson || typeof rulesJson !== "object" || Array.isArray(rulesJson)) {
    return DEFAULT_RETENTION_DAYS;
  }
  const raw = (rulesJson as Record<string, unknown>).traffic_audit_retention_days;
  if (
    typeof raw === "number"
    && Number.isInteger(raw)
    && raw >= TRAFFIC_AUDIT_RETENTION_BOUNDS.min
    && raw <= TRAFFIC_AUDIT_RETENTION_BOUNDS.max
  ) {
    return raw;
  }
  return DEFAULT_RETENTION_DAYS;
}

export const TRAFFIC_SORT_DIRS = ["asc", "desc"] as const;
export type TrafficSortDir = (typeof TRAFFIC_SORT_DIRS)[number];

/** Maximum candidate rows inspected per post-filtered traffic query (newest-first fixed window). */
export const TRAFFIC_POST_FILTER_SCAN_LIMIT = 500;

export interface TrafficSearchWindowMeta {
  truncated: boolean;
  scanned_records: number;
  total_candidates: number;
  scan_limit: number;
  window_order: "newest_first";
}

export function parseTrafficSortDir(raw: string | undefined): TrafficSortDir | null {
  if (raw === undefined || raw === "") return "desc";
  if (raw === "asc" || raw === "desc") return raw;
  return null;
}

export interface TrafficAuditPolicy {
  project_id: string;
  enabled: boolean;
  allow_tls_decryption: boolean;
  authorized_scope: {
    environment_label?: string;
    targets?: string[];
    upstream_proxy?: string | null;
  };
  /** 生效保留天数（项目显式覆盖值，未覆盖时继承全局配置，默认 30 天）。 */
  retention_days: number;
  /** 项目级保留天数覆盖；null 表示继承全局配置。 */
  retention_days_override: number | null;
  /** 当前全局默认保留天数（来自 global_settings.rules_json.traffic_audit_retention_days，默认 30 天）。 */
  global_retention_days: number;
  /** 当前生效保留天数的来源。 */
  retention_days_source: "project" | "global";
  updated_by: string | null;
  updated_at: string | null;
}

export interface FrozenTrafficAuditSnapshot {
  enabled: boolean;
  allow_tls_decryption: boolean;
  retention_days: number;
  retention_days_source: "project" | "global";
  authorized_scope: TrafficAuditPolicy["authorized_scope"];
}

export interface PathEvidence {
  target_host: string | null;
  target_port: number | null;
  dns_candidates: string[];
  configured_proxy_hops: string[];
  observed_proxy_entry: string | null;
  /** Explicitly "unknown" when proxy-chained without direct target IP proof. */
  observed_target_ip: string | "unknown";
  observed_egress_ip: string | "unknown";
  evidence_sources: {
    dns_candidates: "dns" | "none";
    configured_proxy_hops: "config" | "none";
    observed_proxy_entry: "observed" | "unknown";
    observed_target_ip: "observed" | "unknown";
    observed_egress_ip: "observed" | "unknown";
  };
}

export const CreateProjectTrafficAuditSchema = z.object({
  enabled: z.boolean(),
  allow_tls_decryption: z.boolean().optional(),
}).strict().refine(
  (value) => value.enabled || value.allow_tls_decryption !== true,
  {
    message: "allow_tls_decryption requires enabled=true",
    path: ["allow_tls_decryption"],
  },
);
export type CreateProjectTrafficAuditInput = z.infer<typeof CreateProjectTrafficAuditSchema>;

export const TrafficAuditPolicyPatchSchema = z.object({
  enabled: z.boolean().optional(),
  allow_tls_decryption: z.boolean().optional(),
  authorized_scope: z.object({
    environment_label: z.string().trim().max(200).optional(),
    targets: z.array(z.string().trim().min(1).max(255)).max(200).optional(),
    upstream_proxy: z.string().trim().max(512).nullable().optional(),
  }).strict().optional(),
  retention_days: z.number().int().min(1).max(3650).nullable().optional(),
}).strict();

export const TrafficDeleteBodySchema = z.object({
  reason: z.string().trim().min(1).max(500),
}).strict();

export const PathEvidenceInputSchema = z.object({
  target_host: z.string().trim().max(255).nullable().optional(),
  target_port: z.number().int().min(0).max(65535).nullable().optional(),
  dns_candidates: z.array(z.string().trim().min(1).max(255)).max(64).optional(),
  configured_proxy_hops: z.array(z.string().trim().min(1).max(512)).max(16).optional(),
  observed_proxy_entry: z.string().trim().max(512).nullable().optional(),
  observed_target_ip: z.string().trim().max(128).nullable().optional(),
  observed_egress_ip: z.string().trim().max(128).nullable().optional(),
  via_upstream_proxy: z.boolean().optional(),
  target_ip_verified: z.boolean().optional(),
}).strict();

export const DnsEvidenceSchema = z.object({
  query_name: z.string().trim().min(1).max(255),
  query_type: z.string().trim().min(1).max(32),
  resolver: z.string().trim().max(255).nullable().optional(),
  transport: z.enum(["udp", "tcp", "doh", "dot", "unknown"]),
  rcode: z.string().trim().max(64),
  answers: z.array(z.string().trim().max(255)).max(64).default([]),
  encrypted: z.boolean().default(false),
  error: z.string().trim().max(500).nullable().optional(),
}).strict();

export interface TrafficBodyBlobRef {
  blob_key: string;
  sha256: string;
  bytes: number;
  content_type?: string | null;
}

export interface RawTrafficPayload {
  kind: "http" | "https" | "sse" | "ws" | "wss" | "dns" | "transport";
  request?: {
    method?: string;
    url?: string;
    headers?: Array<[string, string]>;
    body_base64?: string | null;
    body_blob?: TrafficBodyBlobRef | null;
    body_bytes?: number;
    body_truncated?: boolean;
  };
  response?: {
    status_code?: number | null;
    headers?: Array<[string, string]>;
    body_base64?: string | null;
    body_blob?: TrafficBodyBlobRef | null;
    body_bytes?: number;
    body_truncated?: boolean;
  } | null;
  sse_events?: Array<{ event?: string; id?: string; data: string }>;
  ws_frames?: Array<{
    from_client: boolean;
    opcode: "text" | "binary" | "close" | "ping" | "pong" | "other";
    payload_base64: string;
  }>;
  ws_close?: { code: number | null; reason: string; abnormal: boolean };
  dns?: z.infer<typeof DnsEvidenceSchema>;
  transport?: {
    protocol_hint?: string;
    bytes_sent: number;
    bytes_received: number;
    sample_base64?: string | null;
  };
}

export interface IngestTrafficRecordInput {
  projectId: string;
  canvasId: string;
  jobId: string;
  attemptId: string;
  seq: number;
  agentInstanceId?: string | null;
  agentRole?: string;
  attributionStatus?: AttributionStatus;
  trafficClass: TrafficClass;
  protocol: TrafficProtocol;
  captureStatus: CaptureStatus;
  visibilityReason?: string | null;
  method?: string | null;
  scheme?: string | null;
  targetHost?: string | null;
  targetPort?: number | null;
  pathQuery?: string | null;
  statusCode?: number | null;
  pathEvidence?: z.infer<typeof PathEvidenceInputSchema>;
  dnsEvidence?: z.infer<typeof DnsEvidenceSchema> | null;
  summary?: Record<string, unknown>;
  rawPayload?: RawTrafficPayload | null;
  observedAt?: string;
}

export function normalizePathEvidence(
  input: z.infer<typeof PathEvidenceInputSchema> | undefined,
  fallbackHost?: string | null,
  fallbackPort?: number | null,
): PathEvidence {
  const targetHost = input?.target_host ?? fallbackHost ?? null;
  const targetPort = input?.target_port ?? fallbackPort ?? null;
  const dnsCandidates = [...new Set((input?.dns_candidates ?? []).filter(Boolean))];
  const configuredProxyHops = [...new Set((input?.configured_proxy_hops ?? []).filter(Boolean))];
  const observedProxyEntry = input?.observed_proxy_entry?.trim() || null;

  // Proxy-chained requests cannot claim verified origin target IP without independent proof.
  const canVerifyTargetIp = input?.via_upstream_proxy ? input.target_ip_verified === true : true;
  const rawTargetIp = canVerifyTargetIp ? input?.observed_target_ip?.trim() || null : null;
  const observedTargetIp: string | "unknown" = rawTargetIp && rawTargetIp !== "unknown" ? rawTargetIp : "unknown";

  const rawEgressIp = input?.observed_egress_ip?.trim() || null;
  const observedEgressIp: string | "unknown" = rawEgressIp && rawEgressIp !== "unknown" ? rawEgressIp : "unknown";

  return {
    target_host: targetHost,
    target_port: targetPort,
    dns_candidates: dnsCandidates,
    configured_proxy_hops: configuredProxyHops,
    observed_proxy_entry: observedProxyEntry,
    observed_target_ip: observedTargetIp,
    observed_egress_ip: observedEgressIp,
    evidence_sources: {
      dns_candidates: dnsCandidates.length > 0 ? "dns" : "none",
      configured_proxy_hops: configuredProxyHops.length > 0 ? "config" : "none",
      observed_proxy_entry: observedProxyEntry ? "observed" : "unknown",
      observed_target_ip: observedTargetIp !== "unknown" ? "observed" : "unknown",
      observed_egress_ip: observedEgressIp !== "unknown" ? "observed" : "unknown",
    },
  };
}

export function resolveAttribution(
  agentInstanceId: string | null | undefined,
  requestedStatus: AttributionStatus | undefined,
): { agentInstanceId: string | null; attributionStatus: AttributionStatus } {
  const normalized = agentInstanceId?.trim() || null;
  if (!normalized) {
    return { agentInstanceId: null, attributionStatus: "unknown" };
  }
  return {
    agentInstanceId: normalized,
    attributionStatus: requestedStatus ?? "verified",
  };
}

export const TrafficAuditAttachBodySchema = z.object({
  sidecar_id: z.string().trim().min(1).max(200).optional(),
  capture_mode: z.enum(CAPTURE_MODES).optional(),
  started_at: z.string().trim().min(1).max(64).optional(),
}).strict();

export const TrafficAuditIngestBatchBodySchema = z.object({
  records: z.array(z.record(z.string(), z.unknown())).max(100).default([]),
  dropped_delta: z.number().int().min(0).max(1_000_000).optional(),
  dropped_total: z.number().int().min(0).max(1_000_000).optional(),
  alert_code: z.string().trim().min(1).max(120).optional(),
  alert_message: z.string().trim().min(1).max(1000).optional(),
  session_status: z.enum(["incomplete", "failed", "storage_full", "restarted"]).optional(),
}).strict();
