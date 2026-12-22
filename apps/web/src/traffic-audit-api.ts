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
  total: number | null;
  has_more: boolean;
  next_cursor?: string | null;
  capture_state: "observed" | "no_traffic_observed" | "not_attached" | "incomplete" | "failed";
  sessions: TrafficCaptureSessionItem[];
  facets?: TrafficQueryFacets;
  search_window?: TrafficSearchWindowMeta;
}

export interface TrafficFacetsResponse {
  total: number;
  capture_state: TrafficQueryResponse["capture_state"];
  sessions: TrafficCaptureSessionItem[];
  facets: TrafficQueryFacets;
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
  retention_days_override: number | null;
  global_retention_days: number;
  retention_days_source: "project" | "global";
  updated_by: string | null;
  updated_at: string | null;
}

export interface TrafficAuditPolicyPatch {
  enabled?: boolean;
  allow_tls_decryption?: boolean;
  authorized_scope?: TrafficAuditPolicyDto["authorized_scope"];
  retention_days?: number | null;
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
  cursor?: string;
  include_facets?: boolean;
  include_total?: boolean;
}

export const CAPTURE_STATE_COPY: Record<
  TrafficQueryResponse["capture_state"],
  { label: string; hint: string; tone: "neutral" | "warn" | "danger" | "ok" }
> = {
  observed: { label: "已采集流量证据", hint: "以下展示当前权限范围内已留存的网络记录。", tone: "ok" },
  no_traffic_observed: { label: "未观察到流量", hint: "审计已接入，当前范围内没有记录到出站连接。", tone: "neutral" },
  not_attached: { label: "未接入流量采集", hint: "该项目未开启流量审计，或该运行关闭了出网；空列表不代表零出站流量。", tone: "warn" },
  incomplete: { label: "采集不完整", hint: "存在截断、丢弃或采集重启，部分原文未留存。", tone: "warn" },
  failed: { label: "采集失败", hint: "采集会话出现失败，当前记录不可视为完整流量账。", tone: "danger" },
};

export const TRAFFIC_MATCH_LOCATION_LABEL: Record<string, string> = {
  url: "URL",
  req_headers: "请求头",
  req_body: "请求体",
  resp_headers: "响应头",
  resp_body: "响应体",
};

export const TRAFFIC_CAPTURE_STATUS_LABEL: Record<string, string> = {
  complete: "完整",
  truncated: "截断",
  interrupted: "中断",
  handshake_only: "仅握手",
  control_frames_omitted: "略控制帧",
  capture_failed: "采集失败",
  plaintext_unavailable: "明文不可见",
  expired: "已过期",
  deleted: "已删除",
};

export const TRAFFIC_CLASS_LABEL: Record<string, string> = {
  target: "目标流量",
  platform_control: "平台控制",
  model_gateway: "模型网关",
  dns: "DNS",
  other: "其他",
};

export const TRAFFIC_PAGE_SIZE = 50;

export type TrafficPresetId = "all" | "target_errors" | "target_only" | "capture_issues";

export function detectTrafficPreset(filter: Pick<TrafficExplorerFilterInput, "captureStatuses" | "trafficClasses" | "statusClasses">): TrafficPresetId {
  if (filter.captureStatuses.length > 0 && filter.captureStatuses.includes("truncated")) return "capture_issues";
  if (filter.trafficClasses.length === 1 && filter.trafficClasses[0] === "target" && filter.statusClasses.includes("4xx") && filter.statusClasses.includes("5xx")) return "target_errors";
  if (filter.trafficClasses.length === 1 && filter.trafficClasses[0] === "target" && filter.statusClasses.length === 0) return "target_only";
  return "all";
}

export function trafficStatusBadgeTone(code: number | null): string {
  if (code === null) return "is-muted";
  if (code >= 200 && code < 300) return "is-ok";
  if (code >= 300 && code < 400) return "is-info";
  if (code >= 400 && code < 500) return "is-warn";
  return "is-danger";
}

export function preferredTrafficScrollBehavior(): ScrollBehavior {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return "auto";
  }
  return "smooth";
}

export interface TrafficExplorerFilterInput {
  historyTab: "all" | "http" | "websocket" | "dns" | "other";
  inScopeOnly: boolean;
  hasParams: boolean;
  hideStatic: boolean;
  methods: string[];
  statusClasses: string[];
  mimeTypes: string[];
  showExtensions: string;
  hideExtensions: string;
  q: string;
  searchIn: string[];
  regex: boolean;
  caseSensitive: boolean;
  negativeSearch: boolean;
  protocols: string[];
  captureStatuses: string[];
  trafficClasses: string[];
  targetHosts: string[];
  targetIps: string[];
  egressIps: string[];
  agentInstanceIds: string[];
  fromTime: string;
  toTime: string;
}

export interface TrafficExplorerScopeInput {
  projectIds: string[];
  canvasIds: string[];
  jobIds: string[];
  attemptIds: string[];
}

export function buildTrafficQueryParams(input: {
  scope: "task" | "project" | "global";
  scopeSelection: TrafficExplorerScopeInput;
  filter: TrafficExplorerFilterInput;
  staticExtensionsCsv: string;
  sortDir: "asc" | "desc";
  limit?: number;
  cursor?: string | null;
}): TrafficQueryParams {
  const { scope, scopeSelection, filter, staticExtensionsCsv, sortDir } = input;
  const mergedHideExt = [
    filter.hideStatic ? staticExtensionsCsv : "",
    filter.hideExtensions.trim(),
  ].filter(Boolean).join(",");
  const cursor = input.cursor?.trim();
  return {
    history_tab: filter.historyTab !== "all" ? filter.historyTab : undefined,
    in_scope_only: filter.inScopeOnly || undefined,
    has_params: filter.hasParams || undefined,
    methods: filter.methods.length ? filter.methods.join(",") : undefined,
    status_classes: filter.statusClasses.length ? filter.statusClasses.join(",") : undefined,
    mime_types: filter.mimeTypes.length ? filter.mimeTypes.join(",") : undefined,
    show_extensions: filter.showExtensions.trim() || undefined,
    hide_extensions: mergedHideExt || undefined,
    q: filter.q.trim() || undefined,
    search_in: filter.q.trim() ? filter.searchIn.join(",") : undefined,
    regex: filter.q.trim() && filter.regex ? true : undefined,
    case_sensitive: filter.q.trim() && filter.caseSensitive ? true : undefined,
    negative_search: filter.q.trim() && filter.negativeSearch ? true : undefined,
    protocols: filter.protocols.length ? filter.protocols.join(",") : undefined,
    capture_statuses: filter.captureStatuses.length ? filter.captureStatuses.join(",") : undefined,
    traffic_classes: filter.trafficClasses.length ? filter.trafficClasses.join(",") : undefined,
    target_hosts: filter.targetHosts.length ? filter.targetHosts.join(",") : undefined,
    target_ips: filter.targetIps.length ? filter.targetIps.join(",") : undefined,
    egress_ips: filter.egressIps.length ? filter.egressIps.join(",") : undefined,
    agent_instance_ids: filter.agentInstanceIds.length ? filter.agentInstanceIds.join(",") : undefined,
    project_ids: scope === "global" && scopeSelection.projectIds.length ? scopeSelection.projectIds.join(",") : undefined,
    canvas_ids: scope !== "task" && scopeSelection.canvasIds.length ? scopeSelection.canvasIds.join(",") : undefined,
    job_ids: scopeSelection.jobIds.length ? scopeSelection.jobIds.join(",") : undefined,
    attempt_ids: scopeSelection.attemptIds.length ? scopeSelection.attemptIds.join(",") : undefined,
    from: filter.fromTime.trim() || undefined,
    to: filter.toTime.trim() || undefined,
    sort_dir: sortDir,
    limit: input.limit ?? TRAFFIC_PAGE_SIZE,
    ...(cursor ? { cursor } : {}),
  };
}

export function mergeTrafficQueryPage(
  previous: TrafficQueryResponse,
  nextPage: TrafficQueryResponse,
): TrafficQueryResponse {
  const seen = new Set(previous.items.map((item) => item.id));
  const mergedItems = [...previous.items];
  for (const item of nextPage.items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      mergedItems.push(item);
    }
  }
  const nextCursor = nextPage.items.length > 0 && nextPage.has_more && nextPage.next_cursor
    ? nextPage.next_cursor
    : null;
  const total = nextPage.total === null
    ? previous.total
    : nextPage.items.length === 0 && nextPage.total === 0 && previous.items.length > 0
      ? previous.total
      : nextPage.total;
  const sessions = nextPage.sessions.length > 0 ? nextPage.sessions : previous.sessions;
  return {
    ...nextPage,
    items: mergedItems,
    total,
    sessions,
    has_more: Boolean(nextCursor),
    next_cursor: nextCursor,
    facets: nextPage.facets ?? previous.facets,
    search_window: nextPage.search_window ?? previous.search_window,
  };
}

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

const FACETS_EXCLUDED_KEYS = new Set(["limit", "offset", "cursor", "sort_dir", "include_facets", "include_total"]);

export function buildTrafficFacetsEndpoint(
  scope: "task" | "project" | "global",
  ids: { projectId?: string; canvasId?: string },
  params: TrafficQueryParams,
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (FACETS_EXCLUDED_KEYS.has(k)) continue;
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      qs.set(k, String(v).trim());
    }
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  if (scope === "task") return `/canvases/${encodeURIComponent(ids.canvasId ?? "")}/traffic/facets${suffix}`;
  if (scope === "project") return `/projects/${encodeURIComponent(ids.projectId ?? "")}/traffic/facets${suffix}`;
  return `/traffic-audit/facets${suffix}`;
}

export type TrafficDownloadPart = "envelope" | "request" | "response";

export function buildTrafficDownloadEndpoint(
  evidenceId: string,
  part: TrafficDownloadPart = "envelope",
): string {
  return `/traffic-audit/${encodeURIComponent(evidenceId)}/download?part=${encodeURIComponent(part)}`;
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
    if (bytes.length <= 256 * 1024) {
      try {
        const parsed = JSON.parse(decoded);
        return { text: JSON.stringify(parsed, null, 2), isBinary: false, byteLength: bytes.length };
      } catch {
        return { text: decoded, isBinary: false, byteLength: bytes.length };
      }
    }
    return { text: decoded, isBinary: false, byteLength: bytes.length };
  } catch {
    return { text: base64, isBinary: false, byteLength: base64.length };
  }
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export const trafficAuditApi = {
  list(
    scope: "task" | "project" | "global",
    ids: { projectId?: string; canvasId?: string },
    params: TrafficQueryParams,
    signal?: AbortSignal,
  ): Promise<TrafficQueryResponse> {
    return trafficFetch<TrafficQueryResponse>(buildTrafficListEndpoint(scope, ids, params), { signal });
  },
  facets(
    scope: "task" | "project" | "global",
    ids: { projectId?: string; canvasId?: string },
    params: TrafficQueryParams,
    signal?: AbortSignal,
  ): Promise<TrafficFacetsResponse> {
    return trafficFetch<TrafficFacetsResponse>(buildTrafficFacetsEndpoint(scope, ids, params), { signal });
  },
  detail(evidenceId: string, signal?: AbortSignal): Promise<TrafficEvidenceRecord> {
    return trafficFetch<TrafficEvidenceRecord>(`/traffic-audit/${encodeURIComponent(evidenceId)}`, { signal });
  },
  raw(evidenceId: string, signal?: AbortSignal): Promise<TrafficRawPayloadResponse> {
    return trafficFetch<TrafficRawPayloadResponse>(`/traffic-audit/${encodeURIComponent(evidenceId)}/raw`, { signal });
  },
  async download(evidenceId: string, part: TrafficDownloadPart = "envelope"): Promise<void> {
    const token = getLocalToken();
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    const path = buildTrafficDownloadEndpoint(evidenceId, part);
    const res = await fetch(`/api${path}`, { headers });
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
    const blob = await res.blob();
    const ext = part === "envelope" ? "json" : "bin";
    const filename = `traffic-evidence-${evidenceId.slice(0, 8)}-${part}.${ext}`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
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
  updatePolicy(projectId: string, body: TrafficAuditPolicyPatch): Promise<TrafficAuditPolicyDto> {
    return trafficFetch<TrafficAuditPolicyDto>(`/projects/${encodeURIComponent(projectId)}/traffic-audit-policy`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },
};
