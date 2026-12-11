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
export const DEFAULT_MAX_BYTES_PER_ATTEMPT = 64 * 1024 * 1024;
export const DEFAULT_MAX_BYTES_PER_PROJECT = 1024 * 1024 * 1024;

export interface TrafficAuditPolicy {
  project_id: string;
  enabled: boolean;
  allow_tls_decryption: boolean;
  authorized_scope: {
    environment_label?: string;
    targets?: string[];
    upstream_proxy?: string | null;
  };
  retention_days: number;
  max_bytes_per_attempt: number;
  max_bytes_per_project: number;
  updated_by: string | null;
  updated_at: string | null;
}

export interface FrozenTrafficAuditSnapshot {
  enabled: boolean;
  allow_tls_decryption: boolean;
  retention_days: number;
  max_bytes_per_attempt: number;
  max_bytes_per_project: number;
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

export const TrafficAuditPolicyPatchSchema = z.object({
  enabled: z.boolean().optional(),
  allow_tls_decryption: z.boolean().optional(),
  authorized_scope: z.object({
    environment_label: z.string().trim().max(200).optional(),
    targets: z.array(z.string().trim().min(1).max(255)).max(200).optional(),
    upstream_proxy: z.string().trim().max(512).nullable().optional(),
  }).strict().optional(),
  retention_days: z.number().int().min(1).max(3650).optional(),
  max_bytes_per_attempt: z.number().int().min(1024).max(2 * 1024 * 1024 * 1024).optional(),
  max_bytes_per_project: z.number().int().min(10240).max(100 * 1024 * 1024 * 1024).optional(),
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

export interface RawTrafficPayload {
  kind: "http" | "https" | "sse" | "ws" | "wss" | "dns" | "transport";
  request?: {
    method?: string;
    url?: string;
    headers?: Array<[string, string]>;
    body_base64?: string | null;
  };
  response?: {
    status_code?: number | null;
    headers?: Array<[string, string]>;
    body_base64?: string | null;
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
  /** Platform secrets belonging to this execution that must never enter storage or index. */
  platformSecrets?: readonly string[];
}

const SENSITIVE_PLATFORM_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-deepsonar-job-token",
  "x-deepsonar-gateway-token",
  "cookie",
  "set-cookie",
]);

const PLATFORM_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bdeepsonar_(?:dev|prod|test|staging)_[a-f0-9]{8}_[A-Za-z0-9_-]{12,}\b/g,
  /\bds_job_[A-Za-z0-9._-]{16,}\b/g,
  /\bds_gw_[A-Za-z0-9._-]{16,}\b/g,
];

export function stripPlatformSecretsFromText(
  text: string | null | undefined,
  extraSecrets: readonly string[] = [],
): string | null {
  if (text === null || text === undefined) return null;
  let cleaned = text;
  for (const pattern of PLATFORM_TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED_PLATFORM_CREDENTIAL]");
  }
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join("[REDACTED_PLATFORM_CREDENTIAL]");
    }
  }
  return cleaned;
}

export function scrubHeadersForPlatform(
  headers: Array<[string, string]> | undefined,
  trafficClass: TrafficClass,
  extraSecrets: readonly string[] = [],
): Array<[string, string]> | undefined {
  if (!headers) return headers;
  const isPlatform = trafficClass === "platform_control" || trafficClass === "model_gateway";
  return headers.map(([name, value]) => {
    if (isPlatform && SENSITIVE_PLATFORM_HEADER_NAMES.has(name.toLowerCase())) {
      return [name, "[REDACTED_PLATFORM_CREDENTIAL]"];
    }
    if (isPlatform || extraSecrets.some((s) => s.length >= 8 && value.includes(s))) {
      return [name, stripPlatformSecretsFromText(value, extraSecrets) ?? ""];
    }
    // Authorized target traffic stays unredacted when it does not carry platform-issued secrets.
    return [name, value];
  });
}

export function scrubRawPayload(
  payload: RawTrafficPayload | null | undefined,
  trafficClass: TrafficClass,
  extraSecrets: readonly string[] = [],
): RawTrafficPayload | null {
  if (!payload) return null;
  const isPlatform = trafficClass === "platform_control" || trafficClass === "model_gateway";
  const next: RawTrafficPayload = { ...payload };
  if (next.request) {
    next.request = {
      ...next.request,
      url: isPlatform
        ? stripPlatformSecretsFromText(next.request.url?.split("?")[0] ?? "", extraSecrets) ?? undefined
        : stripPlatformSecretsFromText(next.request.url, extraSecrets) ?? undefined,
      headers: scrubHeadersForPlatform(next.request.headers, trafficClass, extraSecrets),
      // Never retain platform control or model gateway bodies in the target evidence store.
      body_base64: isPlatform ? null : next.request.body_base64 ?? null,
    };
  }
  if (next.response) {
    next.response = {
      ...next.response,
      headers: scrubHeadersForPlatform(next.response.headers, trafficClass, extraSecrets),
      body_base64: isPlatform ? null : next.response.body_base64 ?? null,
    };
  }
  if (isPlatform) {
    delete next.ws_frames;
    delete next.sse_events;
  } else if (extraSecrets.length > 0) {
    // Defense in depth: even on target payloads, never allow platform-issued tokens to persist.
    if (next.request?.body_base64) {
      const decoded = Buffer.from(next.request.body_base64, "base64").toString("utf8");
      const scrubbed = stripPlatformSecretsFromText(decoded, extraSecrets);
      if (scrubbed !== null && scrubbed !== decoded) {
        next.request.body_base64 = Buffer.from(scrubbed, "utf8").toString("base64");
      }
    }
  }
  return next;
}

export function scrubJsonValue(value: unknown, extraSecrets: readonly string[] = []): unknown {
  if (typeof value === "string") return stripPlatformSecretsFromText(value, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubJsonValue(item, extraSecrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_PLATFORM_HEADER_NAMES.has(key.toLowerCase())) {
        out[key] = "[REDACTED_PLATFORM_CREDENTIAL]";
      } else {
        out[key] = scrubJsonValue(val, extraSecrets);
      }
    }
    return out;
  }
  return value;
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
