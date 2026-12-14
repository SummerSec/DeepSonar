import { getLocalToken } from "./api";

export interface TrafficPathEvidence {
  target_host: string | null;
  target_port: number | null;
  dns_candidates: string[];
  configured_proxy_hops: string[];
  observed_proxy_entry: string | null;
  observed_target_ip: string | "unknown";
  observed_egress_ip: string | "unknown";
  evidence_sources?: {
    dns_candidates: "dns" | "none";
    configured_proxy_hops: "config" | "none";
    observed_proxy_entry: "observed" | "unknown";
    observed_target_ip: "observed" | "unknown";
    observed_egress_ip: "observed" | "unknown";
  };
}

export interface TrafficCaptureSessionItem {
  id: string;
  project_id: string;
  canvas_id: string;
  job_id: string;
  attempt_id: string;
  agent_instance_id: string | null;
  agent_role: string;
  capture_mode: "disabled" | "mitmproxy_transparent" | "metadata_only" | "unavailable";
  status: "active" | "complete" | "incomplete" | "failed" | "storage_full" | "restarted" | "not_attached";
  decryption_authorized: boolean;
  records_captured: number;
  records_dropped: number;
  bytes_captured: number;
  bytes_limit: number;
  alert_code: string | null;
  alert_message: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface TrafficEvidenceRecord {
  id: string;
  project_id: string;
  canvas_id: string;
  job_id: string;
  attempt_id: string;
  project_name?: string | null;
  canvas_title?: string | null;
  job_type?: string | null;
  job_role_name?: string | null;
  attempt_no?: number | null;
  seq: number;
  agent_instance_id: string | null;
  agent_role: string;
  attribution_status: "verified" | "sandbox_shared" | "unknown";
  traffic_class: "target" | "platform_control" | "model_gateway" | "dns" | "other";
  protocol: "http" | "https" | "ws" | "wss" | "sse" | "dns_udp" | "dns_tcp" | "doh_dot" | "tcp" | "udp" | "unknown";
  capture_status:
    | "complete"
    | "truncated"
    | "interrupted"
    | "handshake_only"
    | "control_frames_omitted"
    | "capture_failed"
    | "plaintext_unavailable"
    | "expired"
    | "deleted";
  visibility_reason: string | null;
  method: string | null;
  scheme: string | null;
  target_host: string | null;
  target_port: number | null;
  path_query: string | null;
  status_code: number | null;
  observed_proxy_entry: string | null;
  observed_target_ip: string | "unknown";
  observed_egress_ip: string | "unknown";
  path_evidence: TrafficPathEvidence;
  dns_evidence: Record<string, unknown> | null;
  summary: Record<string, unknown>;
  has_raw_payload: boolean;
  blob_sha256: string | null;
  blob_bytes: number;
  expires_at: string;
  deleted_at: string | null;
  deleted_by: string | null;
  deletion_reason: string | null;
  observed_at: string;
  raw_visibility?: "available" | "unavailable" | "expired" | "deleted" | "metadata_only";
  matched_in?: Array<"url" | "req_headers" | "req_body" | "resp_headers" | "resp_body">;
}

export interface TrafficScopeProjectFacet {
  id: string;
  name: string;
  record_count: number;
}

export interface TrafficScopeCanvasFacet {
  id: string;
  project_id: string;
  project_name: string;
  title: string;
  record_count: number;
}

export interface TrafficScopeJobFacet {
  id: string;
  project_id: string;
  canvas_id: string;
  canvas_title: string;
  type: string;
  role_name: string | null;
  status: string | null;
  created_at: string | null;
  record_count: number;
}

export interface TrafficScopeAttemptFacet {
  id: string;
  project_id: string;
  canvas_id: string;
  job_id: string;
  attempt_no: number | null;
  status: string | null;
  started_at: string | null;
  record_count: number;
}

export interface TrafficQueryFacets {
  target_ips: string[];
  egress_ips: string[];
  proxy_entries: string[];
  target_hosts: string[];
  agent_instance_ids: string[];
  job_ids: string[];
  attempt_ids: string[];
  projects?: TrafficScopeProjectFacet[];
  canvases?: TrafficScopeCanvasFacet[];
  jobs?: TrafficScopeJobFacet[];
  attempts?: TrafficScopeAttemptFacet[];
}

export interface TrafficSearchWindowMeta {
  truncated: boolean;
  scanned_records: number;
  total_candidates: number;
  scan_limit: number;
  window_order: "newest_first";
}

export interface TrafficQueryResponse {
  items: TrafficEvidenceRecord[];
  total: number;
  has_more: boolean;
  capture_state: "observed" | "no_traffic_observed" | "not_attached" | "incomplete" | "failed";
  sessions: TrafficCaptureSessionItem[];
  facets?: TrafficQueryFacets;
  search_window?: TrafficSearchWindowMeta;
}

export interface TrafficRawPayloadResponse {
  id: string;
  project_id: string;
  canvas_id: string;
  job_id: string;
  attempt_id: string;
  capture_status: string;
  visibility: string;
  sha256: string;
  payload: Record<string, unknown>;
}

export interface TrafficAuditPolicyDto {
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

export interface TrafficQueryParams {
  project_id?: string;
  project_ids?: string;
  canvas_id?: string;
  canvas_ids?: string;
  job_id?: string;
  job_ids?: string;
  attempt_id?: string;
  attempt_ids?: string;
  agent_instance_id?: string;
  agent_instance_ids?: string;
  protocol?: string;
  protocols?: string;
  capture_status?: string;
  capture_statuses?: string;
  traffic_class?: string;
  traffic_classes?: string;
  target_host?: string;
  target_hosts?: string;
  target_ips?: string;
  egress_ips?: string;
  proxy_or_egress_ip?: string;
  history_tab?: "all" | "http" | "websocket" | "dns" | "other";
  in_scope_only?: boolean;
  has_params?: boolean;
  methods?: string;
  status_classes?: string;
  mime_types?: string;
  show_extensions?: string;
  hide_extensions?: string;
  q?: string;
  search_in?: string;
  regex?: boolean;
  case_sensitive?: boolean;
  negative_search?: boolean;
  from?: string;
  to?: string;
  sort_dir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export const CAPTURE_STATE_COPY: Record<
  TrafficQueryResponse["capture_state"],
  { label: string; hint: string; tone: "neutral" | "warn" | "danger" | "ok" }
> = {
  observed: { label: "已采集流量证据", hint: "以下展示当前权限范围内已留存的网络记录。", tone: "ok" },
  no_traffic_observed: { label: "未观察到流量", hint: "审计已接入，当前范围内没有记录到出站连接。", tone: "neutral" },
  not_attached: { label: "未接入流量采集", hint: "该项目未开启流量审计，或该运行关闭了出网；空列表不代表零出站流量。", tone: "warn" },
  incomplete: { label: "采集不完整", hint: "存在截断、丢弃、重启或存储上限触发，部分原文未留存。", tone: "warn" },
  failed: { label: "采集失败", hint: "采集会话出现失败，当前记录不可视为完整流量账。", tone: "danger" },
};

export function buildTrafficEvidenceTaskLink(projectId: string, canvasId: string, evidenceId: string): string {
  const qs = new URLSearchParams({ tab: "traffic", evidence: evidenceId });
  return `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(canvasId)}?${qs.toString()}`;
}

export function buildTrafficListEndpoint(
  scope: "task" | "project" | "global",
  ids: { projectId?: string; canvasId?: string },
  params: TrafficQueryParams,
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      qs.set(k, String(v).trim());
    }
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  if (scope === "task") return `/canvases/${encodeURIComponent(ids.canvasId ?? "")}/traffic${suffix}`;
  if (scope === "project") return `/projects/${encodeURIComponent(ids.projectId ?? "")}/traffic${suffix}`;
  return `/traffic-audit${suffix}`;
}

async function trafficFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getLocalToken();
  const headers: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
  };
  const res = await fetch(`/api${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) } });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { error?: string; error_code?: string };
      detail = [err.error_code, err.error].filter(Boolean).join(": ") || detail;
    } catch {
      // ignore non-json error body
    }
    throw new Error(detail);
  }
  return res.json() as Promise<T>;
}

export function decodeBase64Payload(base64: string | null | undefined): { text: string; isBinary: boolean; byteLength: number } {
  if (!base64) return { text: "", isBinary: false, byteLength: 0 };
  try {
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    let nonPrintable = 0;
    for (const b of bytes) {
      if (b === 0 || (b < 0x09 || (b > 0x0d && b < 0x20))) nonPrintable += 1;
    }
    const isBinary = bytes.length > 0 && nonPrintable / bytes.length > 0.15;
    if (isBinary) {
      const hex = [...bytes.slice(0, 256)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
      return { text: bytes.length > 256 ? `${hex} … (+${bytes.length - 256} bytes)` : hex, isBinary: true, byteLength: bytes.length };
    }
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    try {
      const parsed = JSON.parse(decoded);
      return { text: JSON.stringify(parsed, null, 2), isBinary: false, byteLength: bytes.length };
    } catch {
      return { text: decoded, isBinary: false, byteLength: bytes.length };
    }
  } catch {
    return { text: base64, isBinary: false, byteLength: base64.length };
  }
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export const trafficAuditApi = {
  list(scope: "task" | "project" | "global", ids: { projectId?: string; canvasId?: string }, params: TrafficQueryParams): Promise<TrafficQueryResponse> {
    return trafficFetch<TrafficQueryResponse>(buildTrafficListEndpoint(scope, ids, params));
  },
  detail(evidenceId: string): Promise<TrafficEvidenceRecord> {
    return trafficFetch<TrafficEvidenceRecord>(`/traffic-audit/${encodeURIComponent(evidenceId)}`);
  },
  raw(evidenceId: string): Promise<TrafficRawPayloadResponse> {
    return trafficFetch<TrafficRawPayloadResponse>(`/traffic-audit/${encodeURIComponent(evidenceId)}/raw`);
  },
  deleteEvidence(evidenceId: string, reason: string): Promise<{ id: string; capture_status: string; blob_deleted: boolean }> {
    return trafficFetch(`/traffic-audit/${encodeURIComponent(evidenceId)}`, {
      method: "DELETE",
      body: JSON.stringify({ reason }),
    });
  },
  getPolicy(projectId: string): Promise<TrafficAuditPolicyDto> {
    return trafficFetch<TrafficAuditPolicyDto>(`/projects/${encodeURIComponent(projectId)}/traffic-audit-policy`);
  },
  updatePolicy(projectId: string, body: Partial<TrafficAuditPolicyDto>): Promise<TrafficAuditPolicyDto> {
    return trafficFetch<TrafficAuditPolicyDto>(`/projects/${encodeURIComponent(projectId)}/traffic-audit-policy`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },
};
