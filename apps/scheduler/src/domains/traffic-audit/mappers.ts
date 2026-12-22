import type {
  BurpHistoryTab,
  BurpMimeType,
  BurpSearchLocation,
  BurpStatusClass,
} from "./burp-filter.js";
import {
  DEFAULT_RETENTION_DAYS,
  type CaptureMode,
  type CaptureSessionStatus,
  type CaptureStatus,
  type PathEvidence,
  type TrafficAuditPolicy,
  type TrafficClass,
  type TrafficProtocol,
  type TrafficSearchWindowMeta,
  type TrafficSortDir,
} from "./contract.js";
import type {
  TrafficScopeAttemptFacet,
  TrafficScopeCanvasFacet,
  TrafficScopeJobFacet,
  TrafficScopeProjectFacet,
} from "./scope-facets.js";

export interface TrafficCaptureSessionRecord {
  id: string;
  project_id: string;
  canvas_id: string;
  job_id: string;
  attempt_id: string;
  agent_instance_id: string | null;
  agent_role: string;
  capture_mode: CaptureMode;
  status: CaptureSessionStatus;
  decryption_authorized: boolean;
  records_captured: number;
  records_dropped: number;
  bytes_captured: number;
  alert_code: string | null;
  alert_message: string | null;
  started_at: string;
  ended_at: string | null;
  updated_at: string;
}

export interface TrafficEvidenceSummary {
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
  traffic_class: TrafficClass;
  protocol: TrafficProtocol;
  capture_status: CaptureStatus;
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
  path_evidence: PathEvidence;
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
  created_at: string;
  /** Non-empty when a Burp search query matched specific sections (url, req_headers, req_body, resp_headers, resp_body). */
  matched_in?: BurpSearchLocation[];
}

export interface TrafficEvidenceDetail extends TrafficEvidenceSummary {
  raw_visibility: "available" | "unavailable" | "expired" | "deleted" | "metadata_only";
}

export interface TrafficQueryFilters {
  actorProjectId?: string | null;
  lockedProjectId?: string;
  lockedCanvasId?: string;
  projectId?: string;
  projectIds?: string[];
  canvasId?: string;
  canvasIds?: string[];
  jobId?: string;
  jobIds?: string[];
  attemptId?: string;
  attemptIds?: string[];
  agentInstanceId?: string;
  attributionStatus?: string;
  trafficClass?: string;
  trafficClasses?: string[];
  protocol?: string;
  protocols?: string[];
  captureStatus?: string;
  captureStatuses?: string[];
  targetHost?: string;
  targetHosts?: string[];
  targetIps?: string[];
  egressIps?: string[];
  agentInstanceIds?: string[];
  proxyOrEgressIp?: string;
  historyTab?: BurpHistoryTab;
  inScopeOnly?: boolean;
  hasParams?: boolean;
  methods?: string[];
  statusClasses?: BurpStatusClass[];
  mimeTypes?: BurpMimeType[];
  showExtensions?: string[];
  hideExtensions?: string[];
  q?: string;
  searchIn?: BurpSearchLocation[];
  regex?: boolean;
  caseSensitive?: boolean;
  negativeSearch?: boolean;
  from?: string;
  to?: string;
  sortDir?: TrafficSortDir;
  limit?: number;
  offset?: number;
  cursor?: string;
  /** 为 false 时跳过高开销聚合 facet 查询（默认 true 以兼容既有调用，懒加载列表传 false 并改调 /facets）。 */
  includeFacets?: boolean;
  /** 为 false 时跳过全量 COUNT(*)（游标翻页和懒加载默认可跳过，避免百万行全扫）。 */
  includeTotal?: boolean;
}

export type TaskTrafficCaptureState =
  | "observed"
  | "no_traffic_observed"
  | "not_attached"
  | "incomplete"
  | "failed";

export interface TrafficQueryFacets {
  target_ips: string[];
  egress_ips: string[];
  proxy_entries: string[];
  target_hosts: string[];
  agent_instance_ids: string[];
  job_ids: string[];
  attempt_ids: string[];
  projects: TrafficScopeProjectFacet[];
  canvases: TrafficScopeCanvasFacet[];
  jobs: TrafficScopeJobFacet[];
  attempts: TrafficScopeAttemptFacet[];
}

export interface TrafficQueryResult {
  items: TrafficEvidenceSummary[];
  /** 当 include_total=false 时为 null（由独立 /facets 接口或调用方按需获取），避免主列表全表 COUNT(*)。 */
  total: number | null;
  has_more: boolean;
  next_cursor: string | null;
  capture_state: TaskTrafficCaptureState;
  sessions: TrafficCaptureSessionRecord[];
  facets?: TrafficQueryFacets;
  search_window?: TrafficSearchWindowMeta;
}

export interface TrafficFacetsResult {
  total: number;
  capture_state: TaskTrafficCaptureState;
  sessions: TrafficCaptureSessionRecord[];
  facets: TrafficQueryFacets;
}

export function defaultTrafficAuditPolicy(
  projectId: string,
  globalRetentionDays = DEFAULT_RETENTION_DAYS,
): TrafficAuditPolicy {
  return {
    project_id: projectId,
    enabled: true,
    allow_tls_decryption: true,
    authorized_scope: {},
    retention_days: globalRetentionDays,
    retention_days_override: null,
    global_retention_days: globalRetentionDays,
    retention_days_source: "global",
    updated_by: null,
    updated_at: null,
  };
}

export function mapPolicyRow(
  projectId: string,
  row: Record<string, unknown> | undefined,
  globalRetentionDays = DEFAULT_RETENTION_DAYS,
): TrafficAuditPolicy {
  if (!row) return defaultTrafficAuditPolicy(projectId, globalRetentionDays);
  const rawOverride = row.retention_days;
  const override = rawOverride === null || rawOverride === undefined ? null : Number(rawOverride);
  const hasOverride = override !== null && Number.isFinite(override) && override >= 1;
  return {
    project_id: String(row.project_id),
    enabled: Boolean(row.enabled),
    allow_tls_decryption: Boolean(row.allow_tls_decryption),
    authorized_scope: (row.authorized_scope_json ?? {}) as TrafficAuditPolicy["authorized_scope"],
    retention_days: hasOverride ? override : globalRetentionDays,
    retention_days_override: hasOverride ? override : null,
    global_retention_days: globalRetentionDays,
    retention_days_source: hasOverride ? "project" : "global",
    updated_by: row.updated_by ? String(row.updated_by) : null,
    updated_at: row.updated_at ? new Date(String(row.updated_at)).toISOString() : null,
  };
}

export function mapSessionRow(row: Record<string, unknown>): TrafficCaptureSessionRecord {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    canvas_id: String(row.canvas_id),
    job_id: String(row.job_id),
    attempt_id: String(row.attempt_id),
    agent_instance_id: row.agent_instance_id ? String(row.agent_instance_id) : null,
    agent_role: String(row.agent_role ?? "unknown"),
    capture_mode: String(row.capture_mode) as CaptureMode,
    status: String(row.status) as CaptureSessionStatus,
    decryption_authorized: Boolean(row.decryption_authorized),
    records_captured: Number(row.records_captured ?? 0),
    records_dropped: Number(row.records_dropped ?? 0),
    bytes_captured: Number(row.bytes_captured ?? 0),
    alert_code: row.alert_code ? String(row.alert_code) : null,
    alert_message: row.alert_message ? String(row.alert_message) : null,
    started_at: new Date(String(row.started_at)).toISOString(),
    ended_at: row.ended_at ? new Date(String(row.ended_at)).toISOString() : null,
    updated_at: new Date(String(row.updated_at)).toISOString(),
  };
}

export function mapEvidenceRow(row: Record<string, unknown>): TrafficEvidenceSummary {
  const pathEvidence = (row.path_evidence_json ?? {}) as PathEvidence;
  const expired = new Date(String(row.expires_at)).getTime() <= Date.now();
  const effectiveStatus: CaptureStatus = row.deleted_at
    ? "deleted"
    : expired && row.capture_status !== "deleted"
      ? "expired"
      : (String(row.capture_status) as CaptureStatus);

  return {
    id: String(row.id),
    project_id: String(row.project_id),
    canvas_id: String(row.canvas_id),
    job_id: String(row.job_id),
    attempt_id: String(row.attempt_id),
    project_name: row.project_name ? String(row.project_name) : null,
    canvas_title: row.canvas_title ? String(row.canvas_title) : null,
    job_type: row.job_type ? String(row.job_type) : null,
    job_role_name: row.job_role_name ? String(row.job_role_name) : null,
    attempt_no: row.attempt_no === null || row.attempt_no === undefined ? null : Number(row.attempt_no),
    seq: Number(row.seq),
    agent_instance_id: row.agent_instance_id ? String(row.agent_instance_id) : null,
    agent_role: String(row.agent_role ?? "unknown"),
    attribution_status: String(row.attribution_status) as TrafficEvidenceSummary["attribution_status"],
    traffic_class: String(row.traffic_class) as TrafficClass,
    protocol: String(row.protocol) as TrafficProtocol,
    capture_status: effectiveStatus,
    visibility_reason: row.visibility_reason ? String(row.visibility_reason) : null,
    method: row.method ? String(row.method) : null,
    scheme: row.scheme ? String(row.scheme) : null,
    target_host: row.target_host ? String(row.target_host) : null,
    target_port: row.target_port === null || row.target_port === undefined ? null : Number(row.target_port),
    path_query: row.path_query ? String(row.path_query) : null,
    status_code: row.status_code === null || row.status_code === undefined ? null : Number(row.status_code),
    observed_proxy_entry: row.observed_proxy_entry ? String(row.observed_proxy_entry) : null,
    observed_target_ip: row.observed_target_ip ? String(row.observed_target_ip) : "unknown",
    observed_egress_ip: row.observed_egress_ip ? String(row.observed_egress_ip) : "unknown",
    path_evidence: pathEvidence,
    dns_evidence: (row.dns_evidence_json ?? null) as Record<string, unknown> | null,
    summary: (row.summary_json ?? {}) as Record<string, unknown>,
    has_raw_payload: Boolean(row.blob_key) && !row.deleted_at && !expired,
    blob_sha256: row.blob_sha256 ? String(row.blob_sha256) : null,
    blob_bytes: Number(row.blob_bytes ?? 0),
    expires_at: new Date(String(row.expires_at)).toISOString(),
    deleted_at: row.deleted_at ? new Date(String(row.deleted_at)).toISOString() : null,
    deleted_by: row.deleted_by ? String(row.deleted_by) : null,
    deletion_reason: row.deletion_reason ? String(row.deletion_reason) : null,
    observed_at: new Date(String(row.observed_at)).toISOString(),
    created_at: new Date(String(row.created_at)).toISOString(),
  };
}
