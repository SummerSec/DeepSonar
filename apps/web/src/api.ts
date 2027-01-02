import {
  assetFacets, DeviceLeaseReleaseResponse, type AssetClassification, type AssetClassificationDetail, type AssetClassificationOverride,
  type AttemptFailureCode, type AttemptRecovery,
  type AssetSelections, type FindingAttentionScope, type FindingInconclusiveBody, type FindingVerificationControl,
  type SharedAssetArtifactRole, type SharedAssetDirectorySort, type SharedAssetLifecycle, type SharedAssetListStatus,
  type SharedAssetRetentionAction, type SharedAssetRetentionProjection, type SharedAssetRetentionSweepResult,
  type SharedAssetUsageSummary, type SharedAssetVersionUsageSummary,
} from "@deepsonar/shared-types";
import { AssetWriteError } from "./shared-asset-display";
/** 调度器 API 类型与请求（vite proxy /api → :3100） */

import type { PlatformClaimsStatus } from "./platform-claims";
import type { FactUsage } from "./fact-usage-model";
import type { PlatformUpdateStatus } from "./platform-updates";
import type {
  CanvasLifecycleRollup,
  ControlCheckDiagnosis,
  ControlCheckDiagnosisStatus,
  ControlCheckErrorCode,
  CurrentAgentCli,
  EffectiveFindingProtocol,
  FindingProtocolConfig,
  HumanPayload,
  HumanRequestGuidance,
  ProviderAccountCatalogItem,
  PlatformToolConfig,
  ReadinessResponse,
  TaskExecutionControlResult,
  TaskContract,
  TaskExecutionState,
  UnfinishedTaskDiagnostic,
  ModelDescriptor as SharedModelDescriptor,
} from "@deepsonar/shared-types";

import { ApiRequestError, parseRetryAfterSec, type ApiErrorBody } from "./login-error";
import {
  ApiResponseFormatError,
  extractJsonErrorDetail,
  isDataImportRowShape,
  isFindingCandidatePageShape,
  isFindingLexicalSearchShape,
  isMessageAttachmentPreviewShape,
  isReportCitationsShape,
  isSavedAssetShape,
  isSharedAssetPageShape,
  isSharedAssetPreviewShape,
  isTaskReportShape,
  parseValidatedJson,
  parseValidatedJsonRecord,
  readOptionalJsonRecord,
  unwrapPageItems,
} from "./api-response-guard";
export { ApiResponseFormatError } from "./api-response-guard";
import {
  authFetch,
  getApiAccessToken,
  getLocalToken,
  getSessionToken,
  isUserSessionToken,
  maskTokenForDisplay,
  setApiAccessToken,
  setLocalToken,
  setSessionToken,
} from "./auth-session";

export {
  getApiAccessToken,
  getLocalToken,
  getSessionToken,
  isUserSessionToken,
  maskTokenForDisplay,
  setApiAccessToken,
  setLocalToken,
  setSessionToken,
};

export type { ModuleSelectorKind, ParsedModuleSelector } from "@deepsonar/shared-types";
export type { EffectiveFindingProtocol, FindingProtocolConfig } from "@deepsonar/shared-types";
export type { ControlCheckDiagnosis, ControlCheckDiagnosisStatus, ControlCheckErrorCode };
export type {
  TaskAction,
  TaskActionKind,
  TaskActionPriority,
  TaskCognitionStatus,
  TaskDeliveryStatus,
  TaskOutcomeSummary,
  TaskStatusLines,
  TaskTraceEntry,
  TaskTraceKind,
} from "./task-workbench/types";

export type TaskKind = "standard" | "compose";

export interface DashboardStatusBucket {
  key: string;
  count: number;
}

export interface DashboardPeriodCounts {
  new_tasks: number;
  completed_tasks: number;
  new_findings: number;
}

export interface DashboardTrendDay extends DashboardPeriodCounts {
  date: string;
}

export interface DashboardActiveProject {
  id: string;
  name: string;
  status: "active" | "archived";
  active_jobs: number;
  task_count: number;
  finding_count: number;
  last_activity_at: string | null;
}

export interface DashboardActivityItem {
  id: string;
  kind: "task" | "job" | "finding";
  title: string;
  at: string;
  project_id: string;
  project_name: string;
  canvas_id: string | null;
  status?: string;
}

/** `GET /dashboard/overview` — P0 运营总览聚合，不受 Job/Finding 列表窗口截断。 */
export interface DashboardOverview {
  generated_at: string;
  calendar_timezone: string;
  totals: {
    projects: number;
    tasks: number;
    jobs: number;
    findings: number;
    open_needs_human_findings: number;
    below_threshold_findings?: number;
    excluded_or_archived_findings?: number;
  };
  distributions: {
    projects: DashboardStatusBucket[];
    tasks: DashboardStatusBucket[];
    jobs: DashboardStatusBucket[];
    findings: DashboardStatusBucket[];
  };
  periods: {
    today: DashboardPeriodCounts;
    last_7d: DashboardPeriodCounts;
  };
  trend_7d: DashboardTrendDay[];
  active_projects: DashboardActiveProject[];
  recent_activity: DashboardActivityItem[];
}

/** `GET /dashboard/ops` — P1/P2 服务端运营指标，不替代 overview。 */
export interface DashboardOpsHighRiskItem {
  id: string;
  title: string;
  severity: string;
  verify_status: string;
  disposition: string;
  project_id: string;
  project_name: string;
  canvas_id: string | null;
  created_at: string;
}

export interface DashboardOps {
  generated_at: string;
  calendar_timezone: string;
  query_planes: { snapshot: "current"; throughput: "history" };
  totals: {
    projects: number;
    tasks: number;
    jobs: number;
    findings: number;
    below_threshold_findings?: number;
    excluded_or_archived_findings?: number;
  };
  findings: {
    severity: DashboardStatusBucket[];
    disposition: DashboardStatusBucket[];
    verify_status: DashboardStatusBucket[];
    open_high_risk: {
      total: number;
      truncated: boolean;
      limit: number;
      items: DashboardOpsHighRiskItem[];
    };
    coverage: {
      projects_with_findings: number;
      projects: number;
      tasks_with_findings: number;
      tasks: number;
    };
    vulnology?: {
      total: number;
      proved: number;
      rejected: number;
      deduction_only: number;
      unavailable: number;
      would_block: number;
      blocking: number;
    };
  };
  jobs: {
    statuses: DashboardStatusBucket[];
    throughput: {
      window: "last_7d";
      timezone: string;
      finished: number;
      succeeded: number;
      failed: number;
      cancelled: number;
      success_rate: number | null;
    };
    duration: { count: number; avg_ms: number | null; p50_ms: number | null; p95_ms: number | null };
    by_role: Array<{
      key: string;
      finished: number;
      succeeded: number;
      failed: number;
      cancelled: number;
      avg_duration_ms: number | null;
    }>;
    concurrency: {
      active: number;
      waiting_human: number;
      global_cap: number | null;
      utilization: number | null;
    };
    failure_reasons: DashboardStatusBucket[];
    manual_recovery: { manual_rerun: number; recovered: number; ratio: number | null };
  };
}

export type UsagePeriod = "day" | "week" | "month" | "custom";
export type UsageWorkload = "main" | "observational_memory";

export interface UsageTokenTotals {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  jobs: number;
  projects: number;
  tasks: number;
  settled: number;
  unknown: number;
  not_reported: number;
}

type UsageTokenCounts = Pick<
  UsageTokenTotals,
  "requests" | "input_tokens" | "output_tokens" | "total_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens"
>;

export interface DashboardUsage {
  generated_at: string;
  calendar_timezone: string;
  period: UsagePeriod;
  range: { start: string; end: string; days: string[] };
  totals: UsageTokenTotals;
  workloads: Record<UsageWorkload, UsageTokenTotals>;
  series: Array<UsageTokenCounts & Pick<UsageTokenTotals, "settled" | "unknown" | "not_reported"> & { date: string }>;
  reconciliation: {
    settled_zero: number;
    prior: { unknown: number; not_reported: number };
    unconfirmed_jobs: number;
    unconfirmed_tasks: number;
    affected_tasks: Array<{
      project_id: string;
      project_name: string;
      canvas_id: string | null;
      title: string;
      jobs: number;
      unknown: number;
      not_reported: number;
      last_observed_at: string;
    }>;
  };
  projects: Array<UsageTokenCounts & { id: string; name: string; jobs: number; tasks: number }>;
  task_details_visible: boolean;
  tasks: Array<UsageTokenCounts & {
    canvas_id: string | null;
    title: string;
    project_id: string;
    project_name: string;
    jobs: number;
  }>;
  models: Array<UsageTokenCounts & Pick<UsageTokenTotals, "settled" | "unknown" | "not_reported"> & {
    provider: string; model: string; workload: UsageWorkload;
  }>;
  unconfirmed_models: DashboardUsage["models"];
}

export type SummarySectionKey =
  | "canvases"
  | "waiting_human_tasks"
  | "goal_messages"
  | "findings_summary"
  | "recent_confirmed_findings"
  | "active_shared_assets"
  | "recent_decisions";

export interface SummaryAuditSizeMeasurement {
  status: "recorded" | "unavailable";
  bytes: number | null;
  chars: number | null;
  basis: "persisted_dispatched_prompt" | "reserialized_persisted_project_summary" | "not_recorded";
}

export interface SummaryAuditSectionMetric {
  key: SummarySectionKey;
  count: number | null;
  bytes: number;
}

export interface SummaryAuditSummarySizeMeasurement extends SummaryAuditSizeMeasurement {
  sections: SummaryAuditSectionMetric[];
}

export interface SummaryAuditProviderUsage {
  status: "complete" | "partial" | "unknown" | "unavailable";
  basis: "provider_usage_ledger" | "gateway_effect_without_ledger" | "not_recorded";
  requests: number;
  settled: number;
  unknown: number;
  not_reported: number;
  gateway_error: number;
  missing_ledger_effects: number;
  input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
}

export interface SummaryAuditProviderCost {
  status: "unavailable";
  amount_usd: null;
  currency: null;
  basis: "provider_cost_not_recorded";
}

export type SummaryAuditIntegrityCategory = "truncated" | "omitted" | "stale" | "failed";

export interface SummaryAuditIntegrityFlag {
  category: SummaryAuditIntegrityCategory;
  code: string;
}

export interface SummaryAuditSizeAggregate {
  recorded_runs: number;
  unavailable_runs: number;
  total_bytes: number | null;
  max_bytes: number | null;
}

export interface SummaryAuditIntegrityCounts {
  complete_runs: number;
  truncated_runs: number;
  omitted_runs: number;
  stale_runs: number;
  failed_runs: number;
}

export interface SummaryAuditAggregateMetrics {
  runs: number;
  request_input: SummaryAuditSizeAggregate;
  summary_size: SummaryAuditSizeAggregate;
  provider_usage: SummaryAuditProviderUsage;
  provider_cost: SummaryAuditProviderCost;
  integrity_counts: SummaryAuditIntegrityCounts;
}

export interface SummaryAuditRun {
  job_id: string;
  project_id: string;
  project_name: string;
  recorded_at: string;
  job_created_at: string;
  job_started_at: string | null;
  job_finished_at: string | null;
  goal_round_number: number | null;
  goal_revision: number | null;
  trigger_signal: string | null;
  job_status: string;
  decision_outcome: string | null;
  decision_reason_code: string | null;
  request_input: SummaryAuditSizeMeasurement;
  summary_size: SummaryAuditSummarySizeMeasurement;
  provider_usage: SummaryAuditProviderUsage;
  provider_cost: SummaryAuditProviderCost;
  integrity: {
    status: "complete" | "incomplete" | "stale" | "failed";
    flags: SummaryAuditIntegrityFlag[];
  };
}

export interface DashboardSummaryAudit {
  generated_at: string;
  calendar_timezone: string;
  period: UsagePeriod;
  range: { start: string; end: string; days: string[] };
  read_only: true;
  integrity_scope: "all_sections" | "visible_sections_only";
  totals: SummaryAuditAggregateMetrics;
  series: Array<SummaryAuditAggregateMetrics & { date: string }>;
  projects: Array<SummaryAuditAggregateMetrics & {
    id: string;
    name: string;
    latest_recorded_at: string;
  }>;
  run_details_visible: boolean;
  runs: SummaryAuditRun[];
}

export interface Project {
  id: string;
  name: string;
  description: string;
  status: "active" | "archived";
  created_at?: string;
  updated_at?: string;
  archived_at?: string | null;
  active_jobs?: number;
  max_concurrent_jobs?: number | null;
  max_concurrent_jobs_source?: "project" | "global";
  /** #1320：项目默认目标环境（只读投影），创建页用来显示"沿用"。 */
  target_environment?: { software?: string; version?: string } | null;
}

export interface ProjectCoverageCounts {
  untested: number;
  in_progress: number;
  tested: number;
  blocked: number;
  ruled_out: number;
  total: number;
}

export interface ProjectCoverageItem {
  id: string;
  project_id: string;
  canvas_id: string;
  item_key: string;
  surface_kind: import("@deepsonar/shared-types").CoverageSurfaceKind;
  title: string;
  status: import("@deepsonar/shared-types").CoverageItemStatus;
  source_job_id: string | null;
  last_job_id: string | null;
  evidence_fact_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ProjectCoverageDedupeHint {
  item_key: string;
  surface_kind: import("@deepsonar/shared-types").CoverageSurfaceKind;
  canvas_count: number;
  canvas_ids: string[];
  status_counts: ProjectCoverageCounts;
  already_covered: boolean;
  latest_updated_at: string;
}

export interface ProjectCoverageResponse {
  project_id: string;
  items: ProjectCoverageItem[];
  summary: ProjectCoverageCounts;
  dedupe_hints: ProjectCoverageDedupeHint[];
  filtered_total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}

export interface SharedAsset {
  version_origin: "human" | "agent" | "system";
  classification: AssetClassification;
  id: string;
  scope_type: "platform" | "project" | "finding";
  project_id: string | null;
  finding_id: string | null;
  logical_key: string;
  origin: "human" | "agent" | "system";
  immutable: boolean;
  labels_json: Record<string, string>;
  lifecycle?: SharedAssetLifecycle;
  source_canvas_id?: string | null;
  artifact_role?: SharedAssetArtifactRole;
  domain_tags?: string[];
  reuse_heat?: number;
  last_used_at?: string | null;
  status: "active" | "archived" | "quarantined";
  archived_at?: string | null;
  restored_at?: string | null;
  current_version: number;
  review_hold?: boolean;
  metadata_etag: string;
  version_id: string;
  version: number;
  content_sha256: string;
  bytes: number;
  content_type: string;
  created_by_job_id: string | null;
  created_at: string;
  updated_at?: string;
  usage?: SharedAssetUsageSummary;
  retention?: SharedAssetRetentionProjection;
}

export type SavedAsset = SharedAsset & {
  classification: AssetClassificationDetail;
  versions_usage?: SharedAssetVersionUsageSummary[];
};

export interface SharedAssetPreview {
  version_id: string;
  id: string;
  logical_key: string;
  version: number;
  metadata_etag: string;
  content_sha256: string;
  content_type: string;
  total_bytes: number;
  previewable: boolean;
  format: "markdown" | "json" | "text" | "binary";
  truncated: boolean;
  preview_bytes: number;
  reason: string | null;
  content: string | null;
}

export type MessageAttachmentPreview = Omit<SharedAssetPreview, "id" | "logical_key" | "metadata_etag"> & {
  version_id: string;
  filename: string;
};

export class AssetReadError extends Error {
  constructor(message: string, readonly action?: "retry" | "refresh") { super(message); }

  static from(reason: unknown) {
    return reason instanceof AssetReadError ? reason : new AssetReadError("暂时无法复查，请稍后重试。", "retry");
  }
}

// 原件校验失败不影响元数据可见性。只有明确失权或文件下架才清理旧结果。
export class AssetUnavailableError extends AssetReadError {
  constructor(message: string, readonly scope: "directory" | "file") { super(message); }
}

// 写入被拒不能单独证明读取资格消失。只采信明确的失权或文件下架结果。
function checkAssetVisibility(operation: "read" | "write", status: number, code?: string | null) {
  if (status === 401) throw new AssetUnavailableError("登录已失效，请重新登录。", "directory");
  if (status === 403 && (operation === "read" || code === "ASSETS_READ_REQUIRED")) {
    throw new AssetUnavailableError("当前账号无权查看此文件。", "directory");
  }
  if ((status === 404 || status === 410) && (operation === "read" || code === "asset_not_found")) {
    throw new AssetUnavailableError("找不到对应的文件记录。", "file");
  }
  if (status === 409 && code === "asset_quarantined") throw new AssetUnavailableError("文件已隔离，暂时无法查看或下载。", "file");
  if (status === 409 && code === "asset_archived") throw new AssetUnavailableError("文件已归档。可从原消息或报告的引用查看。", "file");
}

async function readReportPart(reportId: string, part: "citations" | "markdown" | "openui", signal: AbortSignal) {
  const res = await authFetch(`/reports/${encodeURIComponent(reportId)}/${part}`, { cache: "no-store", signal });
  if (res.ok) return res;
  if (res.status === 401) throw new AssetReadError("登录已失效，请重新登录。");
  if (res.status === 403) throw new AssetReadError("当前账号无权读取这版报告。");
  const label = part === "markdown" ? "报告正文" : part === "openui" ? "交互报告数据" : "引用清单";
  if (res.status === 404) throw new AssetReadError(`找不到该版${label}。`);
  throw new AssetReadError(`${label}暂时无法读取。`, "retry");
}

async function readAsset(path: string, signal?: AbortSignal): Promise<Response> {
  const res = await authFetch(path, { cache: "no-store", signal });
  if (res.ok) return res;
  const body = [401, 403, 404, 410].includes(res.status) ? null : await readOptionalJsonRecord(res);
  const errorCode = typeof body?.error === "string" ? body.error : undefined;
  checkAssetVisibility("read", res.status, errorCode);
  switch (errorCode) {
    case "asset_read_busy": throw new AssetReadError("文件读取繁忙，请稍后重试。", "retry");
    case "asset_version_conflict": throw new AssetReadError("文件已更新，请刷新目录后重新选择。", "refresh");
    case "asset_integrity_mismatch": throw new AssetReadError("内容校验不一致，已停止读取。请联系项目管理员。");
    default: throw new AssetReadError("暂时无法复查，请稍后重试。", "retry");
  }
}

export type AttachmentOwner = { reportId: string } | { canvasId: string; messageId: string };

export function attachmentPath(owner: AttachmentOwner, versionId: string) {
  const version = encodeURIComponent(versionId);
  return "reportId" in owner
    ? `/reports/${encodeURIComponent(owner.reportId)}/citations/${version}`
    : `/canvases/${encodeURIComponent(owner.canvasId)}/messages/${encodeURIComponent(owner.messageId)}/attachments/${version}`;
}

export type SharedAssetFilter = Partial<AssetSelections> & {
  query?: string;
  labels?: Record<string, string>;
  origin?: "human" | "agent" | "system";
  lifecycle?: SharedAssetLifecycle;
  artifact_role?: SharedAssetArtifactRole;
  domain_tag?: string;
  source_canvas_id?: string;
  status?: SharedAssetListStatus;
  sort?: SharedAssetDirectorySort;
};
type SharedAssetQuery = SharedAssetFilter & { limit?: number; offset?: number };
export type AssetVersionGuard = Pick<SharedAsset, "id" | "version" | "metadata_etag">;

export interface SharedAssetCorrection {
  version_id: string;
  expected_classification_revision: number;
  classification_override: AssetClassificationOverride;
}

export interface SharedAssetUpdateBody {
  expected_version: number;
  expected_metadata_etag: string;
  content?: string;
  content_type?: string;
  summary?: string | null;
  labels?: Record<string, string>;
  lifecycle?: SharedAssetLifecycle;
  artifact_role?: SharedAssetArtifactRole;
  domain_tags?: string[];
}

export interface SharedAssetDeleteResult {
  deleted: true;
  mode: "deleted" | "archived";
  id: string;
  version_id: string;
  reason: string | null;
}

export interface SharedAssetPolicy {
  purge_enabled?: boolean;
  project_id: string;
  platform_enabled: boolean;
  retention_enabled?: boolean;
  retention_days?: number | null;
  canvas_artifact_retention_days?: number;
  archived_purge_days?: number;
  retention_action?: SharedAssetRetentionAction;
  revision: number;
  updated_by?: string | null;
  updated_at?: string;
}

export type SharedAssetPolicyPatch = {
  platform_enabled?: boolean;
  purge_enabled?: boolean;
  retention_enabled?: boolean;
  retention_days?: number | null;
  canvas_artifact_retention_days?: number;
  archived_purge_days?: number;
};

export type SharedAssetCounts = {
  total: number;
  kinds: Record<string, number>;
  platforms: Record<string, number>;
  roles: Record<string, number>;
  domain_tags: Record<string, number>;
};
export interface SharedAssetPage { items: SharedAsset[]; limit: number; offset: number; result_revision: string; counts: SharedAssetCounts }

export interface CanvasNode {
  id: string;
  node_type: "root" | "job" | "finding" | "note" | "human" | "intent" | "fact" | "report" | "knowledge_closeout";
  title: string;
  body_json: Record<string, unknown>;
  x: number;
  y: number;
  w: number;
  h: number;
  status: string | null;
  /** fact 节点的可信状态（独立于 status 执行状态）：unverified/verifying/verified/rejected/needs_human */
  verification_status: FactVerificationStatus | null;
  job_id: string | null;
  updated_at: string;
}

export interface CanvasEdge {
  id: string;
  from_node_id: string;
  to_node_id: string;
  edge_type: "child" | "produces" | "verifies" | "reviewed_by" | "tested_by" | "next" | "from" | "to" | "depends_on" | "derived_from";
}

export interface CanvasData {
  canvas?: CanvasLifecycle & {
    id: string;
    title: string;
    target_json: Record<string, unknown>;
    project_id?: string | null;
    change_revision?: string;
    change_floor_revision?: string;
    /** 等待态细分计数（#1918）：仅在列表与详情响应返回。 */
    open_human_request_count?: number;
    answered_human_resume_count?: number;
    platform_recovery_wait_count?: number;
    /** 任务级只读未收尾/中断诊断（#1822）；严禁视作重试授权。 */
    unfinished_diagnostic?: UnfinishedTaskDiagnostic | null;
  };
  canvas_id: string;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  convergence?: CanvasConvergence;
  /** Durable L0 projection revision returned by /summary. */
  revision?: string;
  floor_revision?: string;
}

export interface CanvasDelta {
  canvas_id: string;
  since: string;
  upper_revision: string;
  floor_revision: string;
  upsert_nodes: CanvasNode[];
  delete_node_ids: string[];
  upsert_edges: CanvasEdge[];
  delete_edge_ids: string[];
  upsert_meta: Array<{
    id: string;
    title?: string;
    target_json?: Record<string, unknown>;
    project_id?: string | null;
    status?: string;
    archived_at?: string | null;
  }>;
  /** Authoritative lifecycle rollup; null/zero values are meaningful. */
  active_count: CanvasLifecycleRollup["active_count"];
  execution_active_count?: number;
  pending_count?: number;
  /** 仅当画布存在至少 1 项 jobs.status='running' 的工作时为 true；缺失时保留未知。 */
  has_running_job?: boolean;
  execution_state?: TaskExecutionState;
  job_count: CanvasLifecycleRollup["job_count"];
  started_at: CanvasLifecycleRollup["started_at"];
  ended_at: CanvasLifecycleRollup["ended_at"];
  root_status: CanvasLifecycleRollup["root_status"];
  report_status: CanvasLifecycleRollup["report_status"];
  last_terminal_job_id: CanvasLifecycleRollup["last_terminal_job_id"];
  last_terminal_job_status: CanvasLifecycleRollup["last_terminal_job_status"];
  projection?: "L0_DELTA";
  live?: boolean;
}

export type CanvasBroadcastDeliveryStatus = "planned" | "injected" | "failed" | "unknown";

export interface CanvasBroadcastItem {
  id: string;
  source_job_id: string;
  source_node_id: string;
  source_node_type: "fact" | "finding";
  target_job_id: string;
  target_node_id: string | null;
  target_node_type: "intent" | "job" | "report" | null;
  target_node_title: string | null;
  target_role: string | null;
  target_role_kind: string | null;
  attempt: number;
  delivery_status: CanvasBroadcastDeliveryStatus;
  title: string;
  error: string | null;
  planned_at: string;
  delivered_at: string | null;
}

export interface CanvasBroadcastPage {
  canvas_id: string;
  items: CanvasBroadcastItem[];
  total: number;
  truncated: boolean;
}

export type CanvasHumanMessageStatus = "planned" | "injected" | "acknowledged" | "unknown" | "failed";

export interface HistoricalFile {
  version_id: string;
  filename: string;
  content_sha256: string;
  bytes: number;
  version?: number;
  reference_only?: boolean;
  source_instance_id?: string | null;
  source_project_id?: string | null;
  source_version_id?: string | null;
}

export interface CanvasHumanMessageAttachment extends HistoricalFile {
  workspace_path: string;
}

export interface CanvasHubResumeInfo {
  source_job_id: string;
  mode: "restricted_native" | "structured_excerpt";
  status: "supported" | "unsupported" | "rejected";
  reason: string;
  scope?: "selected_hub_only";
}

/** Durable human-to-runtime ledger. `injected` is transport-only; only `acknowledged` is an Agent ACK. */
export interface CanvasHumanMessage {
  id: string;
  canvas_id: string;
  human_node_id: string;
  target_kind: "hub" | "job";
  target_node_id: string | null;
  target_job_id: string;
  body: string;
  attachments: CanvasHumanMessageAttachment[];
  status: CanvasHumanMessageStatus;
  delivery_blocked_reason?: "no_active_attempt" | "runtime_unavailable" | "resume_pending" | "planned_timeout";
  delivery_status?: CanvasHumanMessageStatus;
  planned_at: string;
  delivered_at: string | null;
  acknowledged_at: string | null;
  ack_summary: string | null;
  error: string | null;
  canvas_paused?: boolean;
  hub_resume?: CanvasHubResumeInfo | null;
  parallel_dispatch?: boolean;
}

type CanvasHumanMessageWire = Omit<CanvasHumanMessage, "status"> & {
  status?: CanvasHumanMessageStatus;
  delivery_status?: CanvasHumanMessageStatus;
};

export interface CanvasHumanMessagePage {
  canvas_id: string;
  items: CanvasHumanMessage[];
  total: number;
  truncated: boolean;
}

export interface CreateCanvasHumanMessage {
  message_id: string;
  target:
    | { kind: "hub"; hub_mode?: "auto" | "fresh" | "resume"; resume_from_job_id?: string; parallel_dispatch?: boolean }
    | { kind: "job"; node_id: string }
    | { kind: "request"; request_id: string; expected_revision: number };
  body: string;
  attachment_version_ids: string[];
}

/** Bounded keyset response shared by jobs, findings, events, and evidence. */
export interface PageEnvelope<T> {
  items: T[];
  after: string | null;
  next_cursor: string | null;
  has_more: boolean;
  watermark: string;
  live: boolean;
  truncated?: boolean;
  gap?: boolean;
  query_plane?: "current" | "history" | "live";
  source?: "evidence";
  visibility?: "local" | "unavailable";
  unpersisted?: boolean;
}

export type FactVerificationStatus = "unverified" | "verifying" | "verified" | "rejected" | "needs_human";

export interface FactVerification {
  finding_id: string;
  evidence_kind: "review" | "test";
  outcome: "supports" | "refutes" | "inconclusive";
  subject_revision: string;
}

export interface FactSummary {
  usage: FactUsage;
  id: string;
  canvas_id: string;
  title: string;
  description: string;
  verification_status: FactVerificationStatus;
  job_id: string | null;
  created_at: string;
  updated_at: string;
  verification: FactVerification | null;
  finding: {
    id: string;
    node_id: string | null;
    title: string;
    severity: string | null;
    verify_status: string;
  } | null;
  job: {
    execution_state?: JobExecutionState | null;
    id: string;
    type: string;
    status: string;
  } | null;
}

export interface CanvasFactsSummary {
  canvas_id: string;
  total: number;
  verification_status: Array<{ key: string; count: number }>;
  conflict_count: number;
  latest_updated_at: string | null;
}

export interface FactTraceNode {
  id: string;
  node_type: string;
  title: string;
  status: string | null;
  verification_status?: string | null;
  job_id: string | null;
}

export interface FactTraceEdge {
  id: string;
  from_node_id: string;
  to_node_id: string;
  edge_type: string;
}

export interface FactDetail {
  fact: Omit<FactSummary, "finding" | "job"> & { body_json: Record<string, unknown> };
  finding: FactSummary["finding"];
  job: FactSummary["job"];
  control_check_diagnosis?: ControlCheckDiagnosis | null;
  trace: { nodes: FactTraceNode[]; edges: FactTraceEdge[] };
}

/** 任务画布的生命周期聚合（由调度器按 Job 时间戳计算）。 */
export type CanvasLifecycle = CanvasLifecycleRollup & {
  /** 画布创建时间，是任务生命周期的起点。 */
  created_at: string;
  /** 所有 Job 中第一个实际开始执行的时间；pending 尚未开始时为 null。 */
  started_at: string | null;
  /** 无活动 Job 后的最后完成时间；存在活动 Job 时始终为 null。 */
  ended_at: string | null;
  /** 活动 Job 数量（pending 也算活动工作）。 */
  active_count: number;
  /** Execution pause drain count; pending Jobs are counted separately. */
  execution_active_count: number;
  pending_count: number;
  /** 画布是否存在至少 1 项 status='running' 的工作；缺值时按未知处理，不得误作 false。 */
  has_running_job?: boolean;
  execution_state: TaskExecutionState;
  /** 画布上累计 Job 数量。 */
  job_count: number;
  /** 当前根节点阶段（由 Scheduler 从画布投影中治理）。 */
  root_status: string | null;
  /** 当前报告节点阶段（由 Scheduler 从画布投影中治理）。 */
  report_status: string | null;
};

/** 任务画布列表项（一任务一画布；聚合最近一次 job 得任务状态） */
export type CanvasSummary = CanvasLifecycleRollup & {
  id: string;
  title: string;
  target_json: Record<string, unknown>;
  trigger_source?: string | null;
  created_at: string;
  status: "active" | "archived";
  archived_at: string | null;
  /** 首个实际开始、终态结束与活动 Job 数量，均由服务端 rollup。 */
  started_at: string | null;
  ended_at: string | null;
  job_count: number;
  active_count: number;
  execution_active_count: number;
  pending_count: number;
  /** 画布是否存在至少 1 项 status='running' 的工作；缺值时按未知处理，不得误作 false。 */
  has_running_job?: boolean;
  execution_state: TaskExecutionState;
  /** 当前根节点/报告阶段，避免列表从 last_job_status 推断任务终态。 */
  root_status: string | null;
  report_status: string | null;
  finding_count: number;
  confirmed_count: number;
  /** 注意力收敛只读统计（#1940）；缺省时前端按安全兼容口径回退。 */
  confirmed_open_count?: number;
  needs_human_finding_count?: number;
  below_threshold_finding_count?: number;
  excluded_or_archived_finding_count?: number;
  succeeded_report_count?: number;
  last_job_id: string | null;
  last_job_status: string | null;
  last_job_priority: number | null;
  last_job_at: string | null;
  /** 等待态细分计数（#1918）：严禁回退到 last_job_status 推断待人工。 */
  open_human_request_count?: number;
  answered_human_resume_count?: number;
  platform_recovery_wait_count?: number;
  /** 任务级只读未收尾/中断诊断（#1822）；严禁视作重试授权。 */
  unfinished_diagnostic?: UnfinishedTaskDiagnostic | null;
};

export interface JobEvent {
  id: string;
  job_seq: number;
  type: string;
  payload_json: Record<string, unknown>;
  created_at: string;
}

export interface ContextDiagnostics {
  context_id: string;
  context_revision: number;
  attempt_id: string | null;
  adapter_id: string;
  adapter_version: string;
  runtime_identity: string;
  transform_chain_digest: string;
  transforms: Array<{
    stage: string;
    version: number;
    revision: number;
    input_digest: string;
    output_digest: string;
    budget: { unit: string; limit: number; observed: number | null } | null;
    omission: { kind: string; count: number | null; reason: string; truncated: boolean } | null;
    source: string;
  }>;
  compaction: {
    observation: "observed" | "unknown" | "unsupported";
    source: string;
    policy: string;
    reason: string | null;
    last_event_id: string | null;
  };
}

export interface AttemptDiagnostic {
  failure_reason: AttemptFailureCode | null;
  recovery: AttemptRecovery | null;
}

export interface JobAttemptSummary extends AttemptDiagnostic {
  id: string;
  attempt_no: number;
  status: string;
  phase: string;
  replay_policy: string;
  cancel_requested: boolean;
  sandbox_id: string | null;
  session_id: string | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobEffectSummary {
  id: string;
  attempt_id: string;
  effect_id: string;
  effect_kind: string;
  replay_policy?: string;
  status: "planned" | "effect_pending" | "settled" | "unknown";
  error: string | null;
  effect_started_at: string | null;
  settled_at: string | null;
  ledger_settlement_status?: string | null;
  usage_awaiting_verification?: boolean;
}

export interface EffectReconciliationItem {
  effect_row_id: string;
  effect_id: string;
  job_id: string;
  job_type: string;
  job_status: string;
  attempt_id: string;
  effect_kind: string;
  status: "effect_pending" | "unknown";
  replay_policy: string;
  ledger_settlement_status: string | null;
  missing_evidence: string;
  owner_role: "admin" | "platform_administrator";
  diagnostics_path: string;
  settlement_path: string | null;
}

export interface JobEffectReconciliationSummary {
  blocking_effects: EffectReconciliationItem[];
  usage_awaiting_verification: EffectReconciliationItem[];
}

export type OperatorEffectSettlementOutcome =
  | "not_applied"
  | "applied_run_terminated"
  | "delivered";

export interface OperatorEffectSettlementResult {
  job_id: string;
  effect_id: string;
  effect_status: "settled";
  outcome: OperatorEffectSettlementOutcome;
  operation_id: string;
  replayed: boolean;
  job_requeued: false;
  effects_replayed: false;
  usage_ledger_changed: false;
}

export interface CanvasBroadcastSummary {
  id: string;
  effect_id: string;
  delivery_status: "planned" | "injected" | "failed" | "unknown";
  source_node_type: string;
  title: string;
  planned_at: string;
  delivered_at: string | null;
}

export interface JobUsageSummary {
  id: string;
  attempt_id?: string;
  job_token_id?: string | null;
  effect_id: string;
  request_no: number;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  adjustment_tokens: number;
  settlement_status: "settled" | "unknown" | "not_reported";
  source?: string;
  workload?: UsageWorkload;
  observed_at: string;
}

export interface JobExecutionState {
  authority: "scheduler";
  status: string;
  allowed_actions: string[];
  blocker: string | null;
  accepted_terminal?: string | null;
  accepted_history_ref?: string | null;
}

export interface JobHumanRequest {
  event_id: string;
  attempt_id: string | null;
  created_at: string;
  current: boolean;
  payload: {
    reason?: string;
    subject?: HumanPayload["subject"] | null;
    guidance?: HumanRequestGuidance | null;
    openui_form?: string | null;
  };
}

export interface HumanContinuation {
  id: string;
  revision: number;
  status: "open" | "answered" | "dismissed" | "closed";
  checkpoint_status: "preparing" | "ready" | "blocked";
  checkpoint_error_code: string | null;
  resume_error_code: string | null;
  overdue_at: string | null;
  answered_at: string | null;
  resumed_at: string | null;
  mode: "structured";
  remaining_execution_ms: number | null;
  reply_message_id?: string | null;
}

export interface JobDetail {
  device_binding?: import("./DeviceBindingView").DeviceBinding;
  process_diagnostics?: import("./RuntimeProcessEvidence").RuntimeProcessEvidence[];
  gateway_stream_diagnostic?: import("./GatewayStreamDiagnosticView").GatewayStreamFailureDiagnostic | null;
  skill_observability?: import("./ProjectKnowledgeApi").JobSkillObservabilitySummary | null;
  job: {
    execution_state?: JobExecutionState | null;
    id: string;
    /** Returned by the Job detail API; older projections may omit it. */
    project_id?: string;
    canvas_id?: string | null;
    type: string;
    status: string;
    error: string | null;
    started_at: string | null;
    finished_at: string | null;
    payload_json: Record<string, unknown>;
    agent_snapshot_json: Record<string, unknown>;
    /** 冻结的通用客户端上下文预算；Claude 仅展示。 */
    context_window_tokens?: number | null;
  };
  events: JobEvent[];
  human_request: JobHumanRequest | null;
  human_continuation?: HumanContinuation | null;
  findings: { id: string; severity: string; title: string; verify_status: string }[];
  attempts: JobAttemptSummary[];
  effects: JobEffectSummary[];
  effect_reconciliation?: JobEffectReconciliationSummary;
  broadcasts: CanvasBroadcastSummary[];
  usage: JobUsageSummary[];
  /** Structured module omissions copied from the frozen snapshot (old jobs: []). */
  missing_modules: unknown[];
  /** 结果页下发 prompt：冻结 dispatched_prompt，否则从 intent/画布目标回填。 */
  dispatched_prompt: string | null;
  /** 上下文生命周期的有界摘要；缺失表示旧 Job 尚未记录。 */
  context_diagnostics: ContextDiagnostics | null;
}

/** 全局 / 项目 Job 列表 */
export interface JobSummary {
  id: string;
  project_id: string;
  canvas_id: string | null;
  /** 派生来源父 Job ID（如 Hub 派发 Worker、Worker 派生 Verify）；顶层或旧数据为 null。 */
  parent_job_id?: string | null;
  type: string;
  status: string;
  /** Scheduler authority for current waiting_human recovery and authorization. */
  execution_state?: JobExecutionState | null;
  priority: number;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  project_name?: string;
  canvas_title?: string;
  /** 冻结快照：所用 Agent CLI（claude-code / pi / dsh，历史 leftover 可能为 codex / open-code） */
  agent_cli?: string | null;
  /** 冻结快照：所用模型 ID */
  model?: string | null;
  /** 解析 CLI 别名后实际发送给上游的模型 ID；旧 Job 可能为空。 */
  upstream_model?: string | null;
  /** 冻结快照：角色名 */
  role_name?: string | null;
  /** 冻结快照：凭据 Provider */
  credential_provider?: string | null;
  /** 冻结快照：RoleConfig 版本号 */
  role_config_version?: number | null;
  /** 冻结快照：所用运行时镜像 key */
  runtime_image_key?: string | null;
}

/** 人工处置态（验证完成后的业务闭环） */
export type FindingDisposition =
  | "open"
  | "accepted"
  | "human_reproducing"
  | "confirmed_vuln"
  | "rejected_fp"
  | "resolved"
  | "duplicate"
  | "archived";

export type FindingDispositionChange =
  | { disposition: "duplicate"; duplicate_of: string }
  | { disposition: Exclude<FindingDisposition, "duplicate">; duplicate_of?: never };

export type ListTimeRange = { time_from: string; time_before: string };

export interface FindingQueryFilters extends Partial<ListTimeRange> {
  project_id?: string;
  severity?: string;
  profile?: string;
  category?: string;
  verify_status?: string;
  disposition?: string;
  canvas_id?: string;
  q?: string;
  attention_scope?: FindingAttentionScope;
}

export interface ProjectFindingsSummary {
  project_id: string;
  total: number;
  project_total: number;
  project_all_total?: number;
  min_verify_severity?: string;
  below_threshold_count?: number;
  excluded_or_archived_count?: number;
  list_window: number;
  truncated: boolean;
  profiles: Array<{ key: string; count: number }>;
  severity: Array<{ key: string; count: number }>;
  verify_status: Array<{ key: string; count: number }>;
  disposition: Array<{ key: string; count: number }>;
  canvases: Array<{ id: string; title: string; count: number }>;
}

export interface FindingResearch {
  dedupe_cluster_id: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean | null;
  dedupe_reason: string | null;
  priority_score: number | null;
  priority_reason: string | null;
  priority_model: string | null;
  priority_prompt_revision: string | null;
  last_run_id: string | null;
}

/** 发现清单 */
export interface FindingSummary {
  id: string;
  project_id: string;
  job_id: string;
  node_id: string | null;
  fingerprint: string;
  title: string;
  severity: string | null;
  profile: string;
  category: string | null;
  tags_json: string[];
  evidence_refs_json: string[];
  scoring_json: Record<string, unknown>;
  location: string | null;
  summary: string | null;
  verify_status: string;
  disposition?: FindingDisposition | string;
  duplicate_of?: string | null;
  disposition_note?: string | null;
  disposition_by?: string | null;
  disposition_at?: string | null;
  created_at: string;
  updated_at?: string;
  project_name?: string;
  canvas_id?: string | null;
  canvas_title?: string | null;
  has_waiting_human?: boolean;
  dedupe_cluster_id?: string | null;
  canonical_finding_id?: string | null;
  is_canonical?: boolean | null;
  dedupe_reason?: string | null;
  priority_score?: number | null;
  priority_reason?: string | null;
  priority_model?: string | null;
  priority_prompt_revision?: string | null;
  last_run_id?: string | null;
  research?: FindingResearch | null;
}

export interface FindingComment {
  id: string;
  finding_id: string;
  body: string;
  author_type: string;
  author_id: string | null;
  author_name: string;
  created_at: string;
}

export interface FindingLink {
  id: string;
  finding_id: string;
  url: string;
  title: string;
  link_type: "related" | "ticket" | "pr" | "doc" | "evidence" | string;
  created_by: string | null;
  created_at: string;
}

/** Git 模块源（§8.2） */
export type SkillTrustStatus = "quarantined" | "trusted" | "disabled";

export interface SkillSourceCandidate {
  schema: "deepsonar.skill-source-candidate/v1";
  source_instance_id: string;
  repo_url: string;
  branch: string;
  revocation_epoch: string;
  commit_sha: string | null;
  content_hash: string;
  module_count: number;
  synced_at: string;
  synced_by: string | null;
}

export type SkillSourceAutoUpdateMode = "default" | "on" | "off";

export interface SkillSource {
  id: string;
  official?: boolean;
  official_catalog_version?: number | null;
  name: string;
  repo_url: string;
  branch: string;
  synced_at: string | null;
  created_at: string;
  module_count?: number;
  trust_status?: SkillTrustStatus;
  enabled?: boolean;
  auto_update?: SkillSourceAutoUpdateMode;
  effective_auto_update?: boolean;
  last_commit_sha?: string | null;
  last_content_hash?: string | null;
  synced_by?: string | null;
  source_instance_id?: string;
  revocation_epoch?: string;
  catalog_snapshot_hash?: string | null;
  candidate_hash?: string | null;
  candidate_json?: SkillSourceCandidate | null;
  last_checked_at?: string | null;
  last_sync_error?: string | null;
  /** #954/#960：距已批准 live 目录成功核验的秒数；null = 从未核验。 */
  age_seconds?: number | null;
  /** #954：超过 2×refreshIntervalSec（或 Job 快照阈值）未同步。 */
  stale?: boolean;
}


export interface ProjectSkillSourceBinding {
  skill_source_id: string;
  official?: boolean;
  official_catalog_version?: number | null;
  name: string;
  repo_url: string;
  branch: string;
  trust_status: SkillTrustStatus;
  source_instance_id?: string;
  revocation_epoch?: string;
  catalog_snapshot_hash?: string | null;
  candidate_hash?: string | null;
  candidate_json?: SkillSourceCandidate | null;
  last_checked_at?: string | null;
  last_sync_error?: string | null;
  source_enabled: boolean;
  project_enabled: boolean;
  auto_update?: SkillSourceAutoUpdateMode;
  effective_auto_update?: boolean;
  module_count: number;
  last_commit_sha: string | null;
  last_content_hash: string | null;
  synced_at: string | null;
}

export interface ProjectSkillSourcesResponse {
  configured: boolean;
  sources: ProjectSkillSourceBinding[];
}


export interface SourceModuleEntry {
  id: string;
  kind: "skill" | "command";
  plugin: string;
  name: string;
  description: string;
  file_count?: number;
}

export interface SkillSourceDetail {
  id: string;
  name: string;
  repo_url: string;
  branch: string;
  synced_at: string | null;
  catalog_json: SourceModuleEntry[];
}

export interface EffectiveRules {
  /** 唯一策略：最低关注级别（high = critical+high 自动验/等Hub/停自驱） */
  minVerifySeverity: "critical" | "high" | "medium" | "low" | "info";
  maxFollowupsPerJob: number;
  maxFollowupDepth: number;
  maxAutoRetries: number;
  /** wait_evidence 门禁结论不变的连续轮次上限；0 关闭该刹车。 */
  maxNoProgressRounds: number;
  auditTimeoutSec: number;
  verifyTimeoutSec: number;
  stallSec: number;
  jobTokenMaxRequests: number;
  provisionTimeoutSec: number;
  shellCommandTimeoutSec: number;
  hubEnabled: boolean;
  /** Hub 决策轮次上限；0 = unlimited，正整数才是可选护栏。 */
  maxHubRounds: number;
  maxIntentsPerDecision: number;
  allowEgress: boolean;
  /** Scheduler-wide hard caps. Persisted global rules are authoritative; env only bootstraps defaults. */
  maxGlobalJobs: number | null;
  maxJobsPerProject: number | null;
  /** Claim-time effective active-job cap for this project. */
  maxConcurrentJobs: number | null;
  maxConcurrentJobsSource: "project" | "global";
  /** Scheduler 全局 provisioning admission 上限，项目规则不得覆盖。 */
  maxConcurrentProvisioning: number | null;
  /** Provider 总并发；优先级高于 Credential / Model / Agent CLI。 */
  maxConcurrentByProvider: Record<string, number>;
  /** 全局按 Agent CLI 的并发配额；项目层只读继承。 */
  maxConcurrentByAgentCli: Record<string, number>;
}

export interface EvidenceFileMeta {
  name: string;
  path: string;
  kind: "main" | "subagent" | "vendor_export" | "stream" | "otlp";
  bytes: number;
  sha256: string | null;
  inflight?: boolean;
}

export interface JobSession {
  meta: EvidenceFileMeta;
  projection?: { kind: "pi-memory-redacted"; bytes: number; sha256: string };
  artifacts?: EvidenceFileMeta[];
  text: string;
  truncated: boolean;
}

export interface JobEvidence {
  transcript_uri: string | null;
  manifest: {
    v: 1;
    job_id: string;
    cli: string;
    session_id: string | null;
    created_at: string;
    finalized_at: string | null;
    files: EvidenceFileMeta[];
    capture_error?: string;
    synthetic?: boolean;
    inflight?: boolean;
    truncated?: boolean;
  };
}

export interface StreamPage {
  items: Array<Record<string, unknown>>;
  after: string | null;
  next_cursor: string | null;
  has_more: boolean;
  watermark: string;
  live: boolean;
  truncated?: boolean;
  gap?: boolean;
  source?: "evidence";
  visibility?: "local" | "unavailable";
  unpersisted?: boolean;
}

export interface WsTicket {
  ticket: string;
  expires_at: string;
  job_id: string;
  purpose?: "stream" | "terminal";
}

export interface DispositionEvidenceTarget {
  evidence_id: string;
  artifact_id: string;
  job_id: string;
  canvas_id: string | null;
  statement: string | null;
  kind: string;
}

/** #1264：逐次人工处置与那一次追加的证据目标（来自 finding.disposition 审计记录） */
export interface DispositionHistoryEntry {
  disposition: FindingDisposition | string;
  duplicate_of?: string | null;
  by: string | null;
  at: string | null;
  note: string | null;
  evidence: DispositionEvidenceTarget[];
}

export interface DerivedFromFindingSummary {
  id: string;
  title: string;
  severity: string | null;
  verify_status: string;
  disposition: string;
  canvas_id: string | null;
}

export interface FindingFactEvidenceTraceItem {
  ref_id: string;
  ref_kind: string;
  exists: boolean;
  source: {
    job_id: string | null;
    job_status: string | null;
    role: string | null;
  };
  subject_revision: string | null;
  readable: boolean;
  error_code: string | null;
  error_message: string | null;
  execution_assurance: "not_attested";
  runtime_claim_structured: boolean;
  retained_bytes_verified: boolean;
  control_check_diagnosis?: ControlCheckDiagnosis | null;
}

export interface FindingFactEvidenceTrace {
  finding_id: string;
  subject_revision: string | null;
  used_fact_ids: string[];
  facts: FindingFactEvidenceTraceItem[];
  replay: {
    kind: "evidence_integrity_check";
    ok: boolean;
    steps: string[];
    blockers: string[];
  };
}

export interface FindingDetail {
  verification_control: FindingVerificationControl | null;
  /** 仅在调用方具备 tasks:read 时返回；无权限整段省略 */
  disposition_history?: DispositionHistoryEntry[];
  /** 只读组合来源发现摘要（同项目作用域，不改写来源发现状态） */
  derived_from_findings?: DerivedFromFindingSummary[];
  fact_evidence_trace?: FindingFactEvidenceTrace | null;
  finding: FindingSummary & {
    raw_json: Record<string, unknown>;
    source_job_type: string;
    source_job_status: string;
    canvas_title?: string | null;
  };
  verification_jobs: Array<{
    id: string;
    type: string;
    status: string;
    error: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
  }>;
  source_events: JobEvent[];
  verification_rounds: FindingTraceRound[];
  trace: FindingTrace;
  comments?: FindingComment[];
  links?: FindingLink[];
  research?: FindingResearch | null;
  cluster_members?: Array<{
    finding_id: string;
    is_canonical: boolean;
    canonical_finding_id: string | null;
    dedupe_reason: string | null;
    priority_score: number | null;
    title: string;
    verify_status: string;
    severity: string | null;
    job_id: string;
  }>;
  last_research_run?: {
    id: string;
    kind: string;
    status: string;
    model: string | null;
    prompt_revision: string | null;
    error: string | null;
    created_at: string;
    finished_at: string | null;
  } | null;
}

export interface FindingTraceEvidence {
  node_id: string;
  job_id: string;
  job_type: string;
  job_status: string;
  outcome: string;
  title: string;
  at: string;
}

export interface FindingTraceRound {
  attempt: number;
  status: string;
  outcome: string | null;
  verify_job_id: string | null;
  missing: string[];
  summary: string | null;
  proposed_verdict: string | null;
  at: string;
  finished_at: string | null;
}

export interface FindingTrace {
  source: {
    job_id: string;
    job_type: string;
    job_status: string;
    node_id: string | null;
    job_node_id: string | null;
    canvas_id: string;
    at: string;
  };
  evidence: { review: FindingTraceEvidence[]; test: FindingTraceEvidence[] };
  rounds: FindingTraceRound[];
  intents: Array<{
    node_id: string;
    role: string;
    status: string | null;
    job_id: string;
    description: string;
    at: string;
  }>;
  hubs: Array<{
    job_id: string;
    node_id: string | null;
    trigger_kind: string;
    status: string;
    at: string;
    confidence: "exact";
  }>;
  flow: {
    nodes: Array<{
      node_id: string;
      node_type: string;
      title: string;
      status: string | null;
      job_id: string | null;
      role: string | null;
      at: string;
    }>;
    edges: Array<{
      edge_id: string;
      from_node_id: string;
      to_node_id: string;
      edge_type: string;
    }>;
  };
  gaps: string[];
  node_ids: string[];
  edge_ids: string[];
}

export interface CanvasConvergence {
  hub_paused: boolean;
  paused_reason?: string;
  paused_at?: string;
  auto_stopped: boolean;
  pending_confirmed_ids?: string[];
}

export interface ProjectSettings {
  rules: Record<string, unknown>;
  effective_rules: EffectiveRules;
  finding_protocol: FindingProtocolConfig | null;
  effective_finding_protocol: EffectiveFindingProtocol;
  /** 项目启用的 Agent CLI 白名单（组合积木）。 */
  enabled_agent_clis: Array<"pi" | "dsh">;
  /** 项目启用的 Provider Credential 白名单。 */
  enabled_credential_ids: string[];
  credential_ids_configured: boolean;
  /** Hub 省略时的软缺省 CLI。 */
  default_agent_cli: "pi" | "dsh" | null;
  /** Hub 省略时的软缺省 Provider。 */
  default_credential_id: string | null;
  default_model_ref: string | null;
  fallback_model_refs: string[];
  allow_model_catalog_passthrough: boolean;
  agent_allowlist_configured?: boolean;
  /** claimed / provisioning / running；waiting_human 不占调度额度。 */
  active_jobs: number;
}

export type ProjectImageStrategy = "inherit_global" | "project_managed";

/** 角色注册表条目（§8.3）：kind='role' = hub 可下发角色；kind='hub' = 唯一决策中枢；kind='system' = 系统角色（verify/report 等） */
export interface AgentRole {
  id: string;
  name: string;
  title: string;
  description: string;
  builtin: boolean;
  kind: "hub" | "system" | "role";
  ui_color: string | null;
}

/** 项目视角的角色启用状态。 */
export interface ProjectRole extends AgentRole {
  enabled: boolean;
  default_enabled: boolean;
}

export type RoleInput = {
  name: string;
  title: string;
  description: string;
};

/** 全局设置（所有配置落库：规则默认值 → global_settings 单例行） */
export interface GlobalSettings {
  rules: Record<string, unknown>;
  effective_rules: EffectiveRules;
  finding_protocol: FindingProtocolConfig | null;
  effective_finding_protocol: EffectiveFindingProtocol;
  active_by_agent_cli: Record<string, number>;
  active_by_provider: Record<string, number>;
  effective_traffic_audit_retention_days?: number;
  default_traffic_audit_retention_days?: number;
}

export interface DataExportRow {
  asset_history?: AssetHistorySummary | null;
  download_allowed?: boolean;
  id: string;
  project_id: string;
  preset: string;
  modules_json: string[];
  status: string;
  artifact_sha256?: string | null;
  artifact_size?: number | null;
  expires_at?: string | null;
  error?: string | null;
  error_code?: string | null;
  created_at: string;
  finished_at?: string | null;
}

export interface DataImportRow {
  id: string;
  source_sha256: string;
  source_manifest_json?: Record<string, unknown> | null;
  target_project_id?: string | null;
  mode?: string | null;
  preview_json?: ImportPreview | null;
  status: string;
  error?: string | null;
  created_at: string;
}

export interface AssetHistorySummary {
  mode: "references_only" | "with_originals";
  messages: number;
  reports: number;
  unrecorded_reports: number;
  references: number;
  originals: number;
  original_bytes: number;
}

export interface ProjectExportBody {
  preset: "configuration" | "project_full" | "evidence_archive" | "custom";
  modules?: string[];
  allow_active_jobs?: boolean;
  include_blobs?: boolean;
  credentials?: { mode?: "excluded" | "metadata" };
}

export interface ImportPreview {
  asset_history?: AssetHistorySummary;
  compatible: boolean;
  kind?: "platform" | string;
  source: { project_name?: string; project_id?: string; app_version?: string };
  selected_modules: string[];
  counts: Record<string, number | boolean>;
  conflicts: { module: string; key: string; message: string }[];
  warnings: string[];
  credential_mappings_required: { source_id: string; name: string; provider: string }[];
  environment_keys_required?: string[];
}

/** 平台 API Token（§6.1）：列表永不返回哈希/明文；明文仅创建/轮换响应里出现一次 */
export interface ApiToken {
  id: string;
  name: string;
  subject_type: string;
  subject_id: string | null;
  project_id: string | null;
  token_prefix: string;
  scopes: string[];
  expires_at: string | null;
  last_used_at: string | null;
  last_ip: string | null;
  revoked_at: string | null;
  created_at: string;
  created_by: string | null;
}

export interface CredentialImpact {
  credential_id: string;
  usage_history: { token_generations: number; ledger_entries: number };
  role_configs: { count: number; items: Array<Record<string, unknown>> };
  jobs: {
    pending_unclaimed: { count: number; items: Array<Record<string, unknown>> };
    active_frozen: { count: number; items: Array<Record<string, unknown>> };
    recoverable: { count: number; items: Array<Record<string, unknown>> };
    terminal_historical: { count: number; items: Array<Record<string, unknown>> };
  };
  scans: {
    active: { count: number; items: Array<Record<string, unknown>> };
  };
  /** Actor-visible project config references; count includes items beyond the bounded list. */
  project_references: {
    count: number;
    items: Array<{ project_id: string; project_name: string | null; enabled: boolean; default: boolean }>;
  };
}

export type ProviderAccountCatalogItemView = ProviderAccountCatalogItem;

export interface BindableRoleConfig {
  id: string;
  role_id: string;
  role_name: string;
  role_title: string;
  /** hub | system | role — system = 调度内核系统角色 */
  role_kind: "hub" | "system" | "role";
  role_builtin: boolean;
  role_ui_color?: string | null;
  project_id: string | null;
  project_name: string | null;
  agent_cli?: "pi" | "dsh" | null;
  dsh_task_mode: "standard" | "ptc";
  model?: string | null;
  context_window_tokens: number | null;
  scope: "global" | "project";
  /** #674: 恒为 null；保留字段兼容旧客户端。 */
  image_strategy?: ProjectImageStrategy | null;
  /** null = 系统默认底座（deepsonar-base） */
  runtime_image_key: string | null;
  version: number;
  credential_id: string | null;
  credential_name: string | null;
  credential_kind: ProviderCredential["kind"] | null;
  credential_provider: string | null;
  credential_provider_valid: boolean | null;
  credential_status: string | null;
  credential_project_id: string | null;
  credential_project_name: string | null;
  /** Project-scoped actors may inspect global RoleConfigs but cannot mutate/bind them. */
  can_bind: boolean;
}

export interface ApiTokenCreated extends ApiToken {
  /** 仅此一次可见，请立即复制保存 */
  token: string;
  rotated_from?: string;
}

export type ModelCapabilityDescriptor = SharedModelDescriptor;

export interface CredentialModels {
  models: string[];
  model_descriptors?: ModelCapabilityDescriptor[];
  source_url?: string | null;
  fetched_at: string | null;
  /** ModelCatalogHealthStatus for the catalog as a whole (verified/stale/probe_failed/…). */
  state?: string;
  catalog_health_status?: string;
  catalog_revision?: string | null;
  gateway_vendor?: "magpie" | "generic";
  gateway_version?: string | null;
  detail?: string;
  error_category?: string;
  /** Credential connection probe — distinct from catalog health_status. */
  connection_health?: {
    status: "unknown" | "ok" | "error";
    last_tested_at: string | null;
    error_category: string | null;
    detail: string | null;
  };
}

/** Provider Credential（§6.2）：ciphertext 不返回；settings_config_json 可含明文 API Key（#689） */
export interface ProviderCredential {
  id: string;
  name: string;
  kind: "llm_provider" | "git" | "oci_registry";
  provider: string;
  project_id: string | null;
  key_version: number;
  public_metadata_json: Record<string, unknown>;
  model_catalog_json?: string[];
  model_descriptors?: ModelCapabilityDescriptor[];
  selectable_models?: string[];
  compatible_agent_clis?: string[];
  adapter?: {
    adapter_id: string;
    adapter_version: string;
    provider: string;
    label: string;
    compatible_agent_clis: string[];
    gateway: Record<string, unknown>;
  } | null;
  /** Exclusive Agent CLI pin for this saved account (#658). */
  agent_cli?: "claude-code" | "pi" | "dsh" | "codex" | "open-code" | null;
  /** CLI settingsConfig（含明文 API Key，供编辑回显；#689）。 */
  settings_config_json?: Record<string, unknown>;
  /** Manager-only meta (apiFormat, fullUrl, …). */
  meta_json?: Record<string, unknown>;
  fingerprint: string;
  last4: string;
  status: "active" | "disabled" | "rotation_required";
  last_used_at: string | null;
  rotated_at: string | null;
  created_at: string;
  created_by: string | null;
  scope?: "global" | "project";
  provider_valid?: boolean;
  bound_role_config_count?: number;
  health?: {
    status: "unknown" | "ok" | "error";
    last_tested_at: string | null;
    error_category: string | null;
    detail: string | null;
    model_catalog: string[];
    model_descriptors?: ModelCapabilityDescriptor[];
    model_catalog_fetched_at: string | null;
    catalog_revision?: string | null;
  };
  /** Claim-lock 同口径占用（#707 Phase 2）。 */
  active_concurrency?: {
    in_use: number;
    max_concurrent: number | null;
    model_in_use?: Record<string, number>;
  };
}

export type RuntimeImageTrustStatus = "quarantined" | "scanning" | "trusted" | "disabled" | "rejected" | "revoked";

export interface RuntimeImageSummary {
  id: string;
  image_key: string;
  name: string;
  description: string;
  publisher: string;
  source_url: string | null;
  source_kind: "official" | "third_party";
  official: boolean;
  project_opt_in: boolean;
  enabled: boolean;
  project_enabled: boolean | null;
  selected_version_id: string | null;
  selected_version: string | null;
  selected_trust_status: RuntimeImageTrustStatus | null;
  pin_stale: boolean;
  below_platform_min?: boolean;
  pin_policy?: "follow" | "hold" | null;
  latest_version_id: string | null;
  latest_version: string | null;
  digest: string | null;
  resolved_ref: string | null;
  platforms_json: string[] | null;
  tools_json: Array<{ name: string; version: string; capabilities?: string[] }> | null;
  tools_manifest_sha256: string | null;
  trust_status: RuntimeImageTrustStatus | null;
  scan_summary_json: Record<string, unknown> | null;
  size_bytes: number | null;
  scanned_at: string | null;
  approved_at: string | null;
  promoted_at: string | null;
}

export interface RuntimeImageScan {
  id: string;
  status: "queued" | "claimed" | "running" | "succeeded" | "failed";
  worker_id: string | null;
  result_json: Record<string, unknown>;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface RuntimeImageVersion {
  id: string;
  version: string;
  image_ref: string;
  resolved_ref: string | null;
  digest: string | null;
  contract_version: string;
  platforms_json: string[];
  tools_json: Array<{ name: string; version: string; capabilities?: string[] }>;
  tools_manifest_sha256: string | null;
  sbom_json: Record<string, unknown> | null;
  signature_json: Record<string, unknown> | null;
  scan_summary_json: Record<string, unknown>;
  size_bytes: number | null;
  trust_status: RuntimeImageTrustStatus;
  status_reason: string | null;
  scanned_at: string | null;
  approved_at: string | null;
  promoted_at: string | null;
  created_at: string;
  scans: RuntimeImageScan[];
}

export interface RuntimeImageDetail {
  image: RuntimeImageSummary;
  versions: RuntimeImageVersion[];
}

/** 本地 Docker 镜像检测结果；检测只返回候选，不改变市场信任状态。 */
export interface RuntimeImageLocalCandidate {
  exists: boolean;
  image_ref: string;
  image_id: string | null;
  repo_digests: string[];
  os: string | null;
  architecture: string | null;
  labels: Record<string, string>;
  contract_valid: boolean;
  product_match: boolean;
  adoptable: boolean;
  immutable_ref: string | null;
  reasons: string[];
  /** Optional diagnostics emitted by newer schedulers. */
  tool_manifest_valid?: boolean;
  error?: string | null;
  product_id?: string;
  product_key?: string;
}

export interface RuntimeImageLocalAdoptionResult {
  adopted?: boolean;
  local_only?: boolean;
  immutable_ref?: string;
  image: { id: string; image_key: string; official: boolean; enabled: boolean };
  version: RuntimeImageVersion;
  inspection?: RuntimeImageLocalCandidate;
}

export const RUNTIME_IMAGE_REGISTRY_CHANNELS = ["github", "dockerhub", "aliyun-acr"] as const;
export type RuntimeImageRegistryChannel = typeof RUNTIME_IMAGE_REGISTRY_CHANNELS[number];

export interface RuntimeImageRegistryVersion {
  version: string;
  /** Legacy/current reference retained for v1 catalogs. */
  image_ref?: string;
  digest?: string;
  platforms?: string[];
  size_bytes?: number;
  registry_refs?: Partial<Record<RuntimeImageRegistryChannel, string>>;
  tools_manifest_sha256?: string;
}

export interface RuntimeImageRegistry {
  schema: "deepsonar.registry/v1" | "deepsonar.registry/v2";
  schema_version?: 1 | 2;
  platform_version?: string;
  min_runtime_image?: { version: string; by_image_key?: Record<string, string> };
  images: Array<{
    image_key: string;
    name: string;
    description: string;
    publisher: string;
    source_kind: "official";
    source_url?: string;
    project_opt_in: boolean;
    default_role?: string;
    versions: RuntimeImageRegistryVersion[];
  }>;
  /** 目录获取诊断；旧服务端没有这些字段时仍可正常渲染。 */
  metadata?: Record<string, unknown> | null;
  source?: "remote" | "bundled" | "upload" | string | { kind?: string; url?: string; fetched_at?: string; [key: string]: unknown } | null;
  fallback?: boolean;
  error?: string | null;
  /** #761：本次拉取瞬时失败，响应仍为上次成功清单。 */
  stale?: boolean;
  /** #761：连续拉取失败次数。 */
  consecutive_failures?: number;
  /** #761：最近一次成功拉取时间。 */
  last_success_at?: string;
  checked_at?: string;
  selected_channel: RuntimeImageRegistryChannel;
  image_status?: RuntimeImageStatusEntry[];
}

export type RuntimeImageReadiness = "ready" | "preparing" | "unavailable" | "error";

export interface RuntimeImageStatusEntry {
  image_key: string;
  immutable_ref?: string | null;
  readiness: RuntimeImageReadiness;
  preparing: boolean;
  error_code?: string | null;
  error?: string | null;
  checked_at: string;
  task_id?: string | null;
  phase: string;
}

export interface RuntimeImageRegistryChannelUpdate {
  selected_channel: RuntimeImageRegistryChannel;
  previous_channel: RuntimeImageRegistryChannel;
}

export interface RuntimeImagePreparingResponse {
  status: "preparing";
  saved: false;
  task: RuntimeImagePullTask;
  selected_channel?: RuntimeImageRegistryChannel;
  proposed_channel?: RuntimeImageRegistryChannel;
}

export type RuntimeImageRegistryCatalog = Omit<
  RuntimeImageRegistry,
  "metadata" | "fallback" | "error" | "stale" | "consecutive_failures" | "last_success_at" | "checked_at" | "selected_channel" | "image_status"
>;

/** Project a GET response back to the strict catalog payload accepted by apply. */
export function runtimeImageRegistryCatalog(registry: RuntimeImageRegistry): RuntimeImageRegistryCatalog {
  const {
    metadata: _metadata,
    fallback: _fallback,
    error: _error,
    stale: _stale,
    consecutive_failures: _consecutiveFailures,
    last_success_at: _lastSuccessAt,
    checked_at: _checkedAt,
    selected_channel: _selectedChannel,
    image_status: _imageStatus,
    ...catalog
  } = registry;
  return catalog;
}

export function isSupportedRuntimeImageRegistryEnvelope(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const envelope = value as { schema?: unknown; schema_version?: unknown };
  const schemaVersion = envelope.schema === "deepsonar.registry/v1"
    ? 1
    : envelope.schema === "deepsonar.registry/v2"
      ? 2
      : undefined;
  const numericVersion = envelope.schema_version === 1 || envelope.schema_version === 2
    ? envelope.schema_version
    : undefined;
  if (envelope.schema !== undefined && schemaVersion === undefined) return false;
  if (envelope.schema_version !== undefined && numericVersion === undefined) return false;
  if (schemaVersion === undefined && numericVersion === undefined) return false;
  return schemaVersion === undefined || numericVersion === undefined || schemaVersion === numericVersion;
}

export interface RuntimeImageCatalogSyncResult {
  /** Sync/apply responses return the catalog payload; read selected_channel from the GET response. */
  registry: Omit<RuntimeImageRegistry, "selected_channel">;
  product_count: number;
  version_count: number;
  synced_at: string;
  pin_rolls?: Array<{
    project_id: string;
    image_id: string;
    image_key: string;
    from_version_id: string;
    from_version: string | null;
    to_version_id: string;
    to_version: string | null;
  }>;
}

export interface RuntimeImagePullItem {
  image_key: string;
  image_ref: string;
  target_digest?: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  phase?: string;
  error: string | null;
  error_code?: string | null;
  failure_class?: string | null;
  attempts?: number;
  retry_count?: number;
  timeout_budget_sec?: number | null;
  started_at?: string | null;
  finished_at?: string | null;
}

export interface RuntimeImagePullTask {
  task_id: string | null;
  purpose?: string;
  status: "idle" | "queued" | "running" | "succeeded" | "failed" | "interrupted";
  phase?: string;
  started_at: string | null;
  finished_at: string | null;
  interrupted_at?: string | null;
  interrupt_reason?: string | null;
  error_code?: string | null;
  error?: string | null;
  total: number;
  completed: number;
  succeeded?: number;
  failed?: number;
  items: RuntimeImagePullItem[];
  checked_at?: string;
}

// ---------- 角色即配置（RoleConfig，migration 0017）：全局缺省 + 项目覆盖 ----------

/** RoleConfig 保存体（全量声明式：每次 PUT 整体替换 Credential 绑定与配置文件） */
/** Project-only numeric sandbox resource overrides. Capability flags are server-owned. */
export interface SandboxLimitsOverride {
  cpu?: number;
  memoryMiB?: number;
  pidsLimit?: number;
}

/** Role-level overlay for batch-1 runtime knobs. Null/omit inherits the next layer. */
export interface RuntimeKnobOverride {
  stallSec?: number | null;
  jobTokenMaxRequests?: number | null;
  timeoutSec?: number | null;
  shellCommandTimeoutSec?: number | null;
}

export type RoleConfigInput = {
  expected_config_id?: string | null;
  expected_version?: number;
  agent_cli?: "pi" | "dsh" | null;
  dsh_task_mode?: "standard" | "ptc";
  model?: string | null;
  /** #570：关闭凭据模型目录 fail-closed（alias 直通） */
  allow_model_catalog_passthrough?: boolean;
  /** 通用客户端上下文预算；不会提升上游模型能力。 */
  context_window_tokens?: number | null;
  /** 非敏感环境变量（疑似密钥名会被后端拒绝，引导改用 Credential） */
  env_keys: string[];
  env_vars: Record<string, string>;
  /** 原始模块 selector：source:module（兼容）/source:plugin:path/source:source:*。 */
  modules: string[];
  skills: Record<string, unknown>[];
  commands: Record<string, unknown>[];
  mcps: Record<string, unknown>[];
  subagents: Record<string, unknown>[];
  /** 本角色平台工具开关；未声明的合法工具默认启用。 */
  platform_tools: PlatformToolConfig;
  instructions_mode?: "append" | "replace";
  instructions_markdown?: string | null;
  /** 只能引用服务端可信镜像目录，不是任意 OCI 地址 */
  runtime_image_key?: string | null;
  /** Project-only CPU/memory/PID overrides; blank fields inherit server defaults. */
  sandbox_limits?: SandboxLimitsOverride | null;
  runtime_knobs?: RuntimeKnobOverride | null;
  /** Provider 配置文件：路径按 CLI 固定白名单（首期每角色最多 1 个） */
  config_files: { path: string; content: string }[];
};

/** RoleConfig 视图 = role_configs 行 + 配置文件（含 sha256）；#690 不再含凭据绑定 */
export interface RoleConfigView {
  id: string;
  role_id: string;
  project_id: string | null;
  agent_cli?: "pi" | "dsh" | null;
  dsh_task_mode: "standard" | "ptc";
  model?: string | null;
  allow_model_catalog_passthrough?: boolean;
  context_window_tokens: number | null;
  env_keys: string[];
  env_vars_json: Record<string, string>;
  modules_json: string[];
  skills_json: Record<string, unknown>[];
  commands_json: Record<string, unknown>[];
  mcps_json: Record<string, unknown>[];
  subagents_json: Record<string, unknown>[];
  platform_tools_json: PlatformToolConfig;
  instructions_mode?: "append" | "replace";
  instructions_markdown: string | null;
  builtin_instructions_markdown?: string | null;
  builtin_instructions_sha256?: string | null;
  acknowledged_builtin_sha256?: string | null;
  acknowledged_builtin_markdown?: string | null;
  builtin_baseline_status?: "current" | "updated" | "unacknowledged";
  has_builtin_update?: boolean;
  effective_instructions_markdown?: string | null;
  runtime_image_key: string | null;
  sandbox_limits_json: SandboxLimitsOverride;
  runtime_knobs_json?: RuntimeKnobOverride;
  version: number;
  created_at: string;
  updated_at: string;
  config_files: { path: string; content: string; content_sha256: string }[];
}

/** 全量 PUT 更新已有配置时，按读取版本原样带回由配置中心管理的字段。 */
export function roleConfigUpdateFields(view: RoleConfigView) {
  return {
    expected_config_id: view.id,
    expected_version: view.version,
    context_window_tokens: view.context_window_tokens,
    sandbox_limits: view.sandbox_limits_json,
    runtime_knobs: view.runtime_knobs_json,
  };
}

/** 全局缺省配置清单项（GET /role-configs/global 附带角色名/标题/kind） */
export interface GlobalRoleConfigEntry extends RoleConfigView {
  role_name: string;
  role_title: string;
  role_kind: "hub" | "system" | "role";
}

/** 项目视角的角色配置清单项（GET /projects/:id/role-configs） */
export interface ProjectRoleConfigEntry {
  role_id: string;
  name: string;
  title: string;
  kind: "hub" | "system" | "role";
  builtin: boolean;
  project_config_id: string | null;
  project_config_version: number | null;
  global_config_id: string | null;
  global_config_version: number | null;
  /** project=项目覆盖 / global=全局缺省 / none=未配置 */
  config_source: "project" | "global" | "none";
  /** 当前项目覆盖的实时完整配置；没有覆盖时为 null。 */
  project_config: RoleConfigView | null;
}

// ---------- 任务报告（migration 0017，§8） ----------

export interface TaskReport {
  id: string;
  canvas_id: string;
  project_id: string;
  version: number;
  report_job_id: string | null;
  status: "pending" | "generating" | "succeeded" | "failed";
  input_uri: string;
  input_sha256: string;
  /** 结构化摘要：confirmed / refuted / inconclusive / needs_human / 未自动验证分栏，SARIF 只含 confirmed */
  summary_json: {
    confirmed_count?: number;
    needs_human_count?: number;
    refuted_count?: number;
    inconclusive_count?: number;
    excluded_count?: number;
    findings_total?: number;
    confirmed_by_severity?: Record<string, number>;
    generated_at?: string;
    openui_source?: "agent" | "deterministic";
  };
  markdown_uri: string | null;
  markdown_sha256: string | null;
  sarif_uri: string | null;
  sarif_sha256: string | null;
  openui_uri?: string | null;
  openui_sha256?: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export type TaskReportAvailabilityReason =
  | "canvas_not_found"
  | "root_not_found"
  | "root_not_ready"
  | "active_work"
  | "unsettled_effect"
  | "no_role_work"
  | "plan_not_ready"
  | "findings_not_converged"
  | "report_not_dispatched"
  | "report_failed";

export interface TaskReportBlockingFinding {
  finding_id: string;
  title: string;
  severity: string | null;
  verify_status: string;
  issue: string;
}

export interface TaskReportAvailability {
  reason: TaskReportAvailabilityReason;
  root_status: string | null;
  min_verify_severity: string | null;
  blockers: string[];
  blocking_findings: TaskReportBlockingFinding[];
  blocking_effects?: EffectReconciliationItem[];
  blocking_effects_truncated?: boolean;
  usage_awaiting_verification?: EffectReconciliationItem[];
  usage_awaiting_verification_truncated?: boolean;
}

export class TaskReportUnavailableError extends Error {
  readonly availability: TaskReportAvailability;

  constructor(availability: TaskReportAvailability) {
    super("任务报告尚未生成");
    this.name = "TaskReportUnavailableError";
    this.availability = availability;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface FindingCandidatePage {
  subject_id: string; project_id: string; subject_digest: string;
  status: "pending" | "running" | "succeeded" | "failed" | "stale";
  rebuilding: boolean; active_generation: string | null; rule_version: string;
  processed_at: string | null; error_code: string | null; attempts: number;
  examined: number; scan_limit: 25; limit: 25; next_cursor: string | null;
  window_limited: true; stale_results_omitted: boolean;
  source_window: { examined: number | null; scan_limit: 128; limit: 25; rank_truncated: boolean | null };
  identity_status: "insufficient_information"; query_plane: "durable_candidates";
  items: Array<{
    finding_id: string; job_id: string; canvas_id: string; title: string; lexical_digest: string;
    kind: "similar" | "insufficient_information"; matched_fields: string[]; score: number;
    processed_at: string; text_truncated: boolean;
  }>;
}

export interface FindingLexicalSearchResult {
  subject_id: string;
  project_id: string;
  subject_digest: string;
  subject_text_truncated: boolean;
  rule_version: string;
  normalization_version: string;
  computed_at: string;
  examined: number;
  scan_limit: 128;
  limit: 25;
  next_cursor: string | null;
  window_limited: true;
  rank_truncated: boolean;
  identity_status: "insufficient_information";
  query_plane: "current";
  items: Array<{
    finding_id: string; job_id: string; canvas_id: string; title: string;
    lexical_digest: string; text_truncated: boolean; kind: "similar" | "insufficient_information";
    matched_fields: string[]; score: number;
  }>;
}

export interface FindingReport {
  id: string;
  finding_id: string;
  canvas_id: string;
  project_id: string;
  version: number;
  report_job_id: string | null;
  status: "pending" | "generating" | "succeeded" | "failed";
  input_uri: string;
  input_sha256: string;
  summary_json: {
    finding_id?: string;
    fingerprint?: string;
    severity?: string;
    verification_attempts?: number;
    report_version?: number;
    frozen_at?: string;
    generated_at?: string;
    openui_source?: "agent" | "deterministic";
  };
  markdown_uri: string | null;
  markdown_sha256: string | null;
  openui_uri?: string | null;
  openui_sha256?: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectFindingReportItem {
  finding_id: string;
  title: string;
  severity: string | null;
  verify_status: string;
  disposition?: string | null;
  report: FindingReport | null;
}

export interface ProjectReportTaskGroup {
  canvas_id: string;
  title: string;
  kind: "standard" | "compose";
  status: string;
  created_at: string;
  archived_at: string | null;
  task_reports: TaskReport[];
  finding_reports: ProjectFindingReportItem[];
}

export interface ProjectReportAggregation {
  project_id: string;
  tasks: ProjectReportTaskGroup[];
}

async function get<T>(
  path: string,
  signalOrOpts?: AbortSignal | { signal?: AbortSignal; cache?: RequestCache },
): Promise<T> {
  const opts = signalOrOpts && "aborted" in signalOrOpts ? { signal: signalOrOpts } : signalOrOpts;
  const res = await authFetch(path, {
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.cache ? { cache: opts.cache } : {}),
  });
  if (!res.ok) {
    const { detail, errorCode } = extractJsonErrorDetail(await readOptionalJsonRecord(res));
    throw Object.assign(
      new Error(detail ? `${path} -> ${res.status}: ${detail}` : `${path} -> ${res.status}`),
      { status: res.status, errorCode },
    );
  }
  return parseValidatedJson<T>(res, path);
}

async function getTaskReport(path: string, signal?: AbortSignal): Promise<TaskReport> {
  const res = await authFetch(path, signal ? { signal } : undefined);
  if (!res.ok) {
    const body = await readOptionalJsonRecord(res);
    if (res.status === 404) {
      try {
        const availability = await get<TaskReportAvailability>(`${path}/availability`, signal);
        throw new TaskReportUnavailableError(availability);
      } catch (availabilityError) {
        if (availabilityError instanceof TaskReportUnavailableError) throw availabilityError;
        if (signal?.aborted) throw availabilityError;
        if (
          body &&
          "reason" in body &&
          "blocking_findings" in body &&
          Array.isArray(body.blocking_findings)
        ) {
          throw new TaskReportUnavailableError(body as unknown as TaskReportAvailability);
        }
      }
    }
    const { detail } = extractJsonErrorDetail(body);
    throw Object.assign(
      new Error(detail ? `${path} -> ${res.status}: ${detail}` : `${path} -> ${res.status}`),
      { status: res.status },
    );
  }
  return parseValidatedJsonRecord<TaskReport>(res, path, isTaskReportShape, "任务报告对象");
}

async function readDirectory(path: string, signal?: AbortSignal) {
  const res = await authFetch(path, { cache: "no-store", signal });
  if (res.status === 401 || res.status === 403) throw new AssetUnavailableError("当前账号无权查看这个文件目录。", "directory");
  if (res.status === 404 || res.status === 410) throw new AssetUnavailableError("该文件目录已不可用。", "directory");
  if (!res.ok) {
    const temporary = res.status === 408 || res.status === 429 || res.status >= 500;
    throw new AssetReadError(temporary ? "目录暂时无法加载。" : "无法读取当前目录，请检查筛选条件。", temporary ? "retry" : undefined);
  }
  let page: SharedAssetPage;
  try {
    page = await parseValidatedJsonRecord<SharedAssetPage>(res, path, isSharedAssetPageShape, "共享资产目录分页");
  } catch (error) {
    if (error instanceof ApiResponseFormatError) throw new AssetReadError("无法核对目录版本，请刷新页面。");
    throw error;
  }
  if (!/^[0-9a-f]{64}$/.test(page.result_revision)) {
    throw new AssetReadError("无法核对目录版本，请刷新页面。");
  }
  return page;
}

function directoryQuery(page: SharedAssetQuery) {
  const params = new URLSearchParams();
  for (const key of ["query", "origin", "lifecycle", "artifact_role", "domain_tag", "source_canvas_id", "status", "sort", "offset", "limit"] as const) {
    if (page[key] != null && page[key] !== "") params.set(key, String(page[key]));
  }
  for (const key of assetFacets) for (const value of page[key] ?? []) params.append(key, value);
  for (const [key, value] of Object.entries(page.labels ?? {})) {
    if (key && value) params.append("label", `${key}=${value}`);
  }
  return params.size ? `?${params}` : "";
}

async function writeAsset<T = SavedAsset>(path: string, method: "POST" | "PATCH" | "DELETE", headers: Record<string, string>, body?: File | string) {
  const res = await authFetch(path, { method, headers, body });
  if (!res.ok) {
    const problem = await readOptionalJsonRecord(res);
    checkAssetVisibility("write", res.status, typeof problem?.error === "string" ? problem.error : undefined);
    throw new AssetWriteError(res.status, problem);
  }
  return parseValidatedJson<T>(res, path);
}

export interface SharedAssetUploadMetadata {
  lifecycle?: SharedAssetLifecycle;
  artifactRole?: SharedAssetArtifactRole;
  domainTags?: string[];
}

async function uploadSharedAsset(
  path: string,
  file: File,
  key: string,
  labels: Record<string, string> = {},
  metadata?: SharedAssetUploadMetadata,
): Promise<SharedAsset> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "x-asset-key": encodeURIComponent(key),
    "x-asset-key-encoding": "percent",
  };
  if (file.type) headers["x-asset-content-type"] = file.type;
  if (metadata?.lifecycle) headers["x-asset-lifecycle"] = metadata.lifecycle;
  if (metadata?.artifactRole) headers["x-asset-role"] = metadata.artifactRole;
  if (metadata?.domainTags?.length) headers["x-asset-tags"] = JSON.stringify(metadata.domainTags);
  if (Object.keys(labels).length) {
    headers["x-asset-labels"] = JSON.stringify(labels).replace(
      /[^\x20-\x7e]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  return writeAsset(path, "POST", headers, file);
}

/**
 * Keep browser downloads on the same authenticated fetch path as every other
 * API request.  Native links cannot attach the Bearer token kept in
 * localStorage, and would also happily save a JSON 401/403 response as a
 * report file.
 */
export function safeDownloadFilename(candidate: string | null | undefined, fallback: string): string {
  const value = candidate?.trim() ?? "";
  if (!value || value === "." || value === ".." || /[\u0000-\u001f\u007f\\/:*?"<>|]/.test(value)) return fallback;
  // Strip bidi controls and keep the resulting name bounded before handing it
  // to the browser's download attribute.
  const clean = value.replace(/[\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return clean && clean !== "." && clean !== ".." ? clean.slice(0, 240) : fallback;
}

/** Parse RFC 6266 filename / filename* without allowing path traversal. */
export function parseContentDispositionFilename(disposition: string, fallback: string): string {
  const encoded = disposition.match(/(?:^|;)\s*filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]*)/i)?.[1];
  if (encoded) {
    try {
      return safeDownloadFilename(decodeURIComponent(encoded.trim().replace(/^"|"$/g, "")), fallback);
    } catch {
      return fallback;
    }
  }
  const quoted = disposition.match(/(?:^|;)\s*filename\s*=\s*"([^"]*)"/i)?.[1];
  const unquoted = disposition.match(/(?:^|;)\s*filename\s*=\s*([^;\s]+)/i)?.[1];
  return safeDownloadFilename(quoted ?? unquoted, fallback);
}

async function responseErrorDetail(res: Response): Promise<string> {
  let detail = "";
  try {
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("json")) {
      detail = extractJsonErrorDetail(await readOptionalJsonRecord(res)).detail;
    } else {
      detail = (await res.text()).trim();
    }
  } catch {
    // Some proxies return an empty or malformed body for auth failures.
  }
  if (res.status === 401) return detail ? `登录已失效或未登录：${detail}` : "登录已失效或未登录，请重新登录后再下载";
  if (res.status === 403) return detail ? `当前账号无权下载该报告：${detail}` : "当前账号无权下载该报告";
  return detail || `下载请求失败（HTTP ${res.status}）`;
}

/** Fetch an authenticated binary and trigger a local browser download. */
export async function downloadAuthenticatedFile(path: string, fallbackFilename: string): Promise<void> {
  const res = await authFetch(path);
  if (!res.ok) throw new Error(await responseErrorDetail(res));
  return saveFileResponse(res, fallbackFilename);
}

async function saveFileResponse(res: Response, fallbackFilename: string, signal?: AbortSignal): Promise<void> {
  const safeFallback = safeDownloadFilename(fallbackFilename, "download");
  signal?.throwIfAborted();
  const blob = await res.blob();
  // 响应头到达后可能失权。直到交给浏览器前，取消都必须生效。
  signal?.throwIfAborted();
  const filename = parseContentDispositionFilename(res.headers.get("content-disposition") ?? "", safeFallback);
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body?.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Let the browser start the navigation before releasing the object URL;
    // revoking synchronously can cancel downloads in Chromium/WebKit.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }
}

export interface AuthStatus {
  auth_required: boolean;
  has_users: boolean;
  bootstrap_available: boolean;
  default_admin_credentials_active: boolean;
  session_ttl_days: number;
}

export interface PublicUser {
  id: string;
  username: string;
  display_name: string;
  role: "admin" | "operator" | "viewer";
  status: "active" | "disabled";
  last_login_at: string | null;
  created_at: string;
}

export interface AuthMe {
  auth_required: boolean;
  authenticated: boolean;
  actor: {
    type: string;
    name: string;
    role: string | null;
    project_id?: string | null;
    scopes: string[];
  } | null;
  user: PublicUser | null;
}

export interface LoginResult {
  user: PublicUser;
  token: string;
  expires_at: string;
}

async function send<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  // 无 body 时不要带 application/json，否则 Fastify 会因空 JSON body 直接 400
  // （FST_ERR_CTP_EMPTY_JSON_BODY）—— 凭据测试/同步/取消/归档等无参 POST 都会踩中
  const headers: Record<string, string> = {};
  let payload: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await authFetch(path, { method, headers, body: payload, signal });
  if (!res.ok) {
    const errorBody = (await readOptionalJsonRecord(res)) as ApiErrorBody | null;
    throw new ApiRequestError({
      method,
      path,
      status: res.status,
      errorCode: errorBody?.error_code ?? null,
      serverMessage: errorBody?.error ?? errorBody?.message ?? null,
      jobStatus: typeof errorBody?.status === "string" ? errorBody.status : null,
      retryAfterSec: parseRetryAfterSec(errorBody, res.headers.get("retry-after")),
      taskContractFeedback: errorBody ?? undefined,
      retryFeedback: errorBody ?? undefined,
      sharedAssetInputFeedback: errorBody ?? undefined,
    });
  }
  return parseValidatedJson<T>(res, path);
}

function qs(params: Record<string, string | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) sp.set(k, v);
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function unwrapPage<T>(payload: T[] | PageEnvelope<T>, path = "list"): T[] {
  return unwrapPageItems<T>(payload, path);
}

export interface DeviceSummary {
  id: string;
  project_id: string | null;
  key: string;
  model: string | null;
  transport: string;
  broker_ref: string | null;
  /** 归属 rig；`default` = 平台默认 rig（DEEPSONAR_DEVICE_BROKER_URL）。 */
  rig_id: string;
  status: string;
  created_at: string;
  updated_at: string;
  lease_id: string | null;
  lease_job_id: string | null;
  lease_state: string | null;
  lease_expires_at: string | null;
}

/** 设备租约（#495/#505）：绑 Job/Attempt，`pending`/`active` 才占用设备。 */
export interface DeviceLease {
  id: string;
  device_id: string;
  job_id: string;
  state: string;
  granted_by: string | null;
  granted_at: string | null;
  expires_at: string | null;
  released_at: string | null;
  release_reason: string | null;
  device_key: string;
  device_transport: string;
}

export interface DeviceEvent {
  id: string;
  device_id: string | null;
  lease_id: string | null;
  job_id: string | null;
  actor: string;
  action: string;
  payload_json: unknown;
  created_at: string;
}

/** 单个 rig 的准入状态；`admission` 为 null 表示该 rig 的 broker 不可达（不猜）。 */
export interface DeviceRigStatus {
  id: string;
  broker_configured: boolean;
  admission: { revision: number; reconciled: boolean; mode: string; usable: string[] } | null;
}

/** 登记列表 + 逐 rig 准入摘要；`invalid_entries` 是被丢弃的 DEEPSONAR_DEVICE_RIGS 条目原因。 */
export interface DeviceRegistry {
  devices: DeviceSummary[];
  rig: {
    enabled: boolean;
    broker_configured: boolean;
    transports: string[];
    rigs: DeviceRigStatus[];
    invalid_entries: string[];
  };
}

/** 一次写操作向每个已配置 rig 的推送结果。 */
export type DeviceRigPush = DeviceLeaseReleaseResponse["rig_pushes"][number];

export interface DeviceRegistrationBody {
  key: string;
  transport: string;
  model?: string | null;
  project_id?: string | null;
  /** 目标 rig；缺省 = 平台默认 rig。 */
  rig_id?: string;
  enabled?: boolean;
}

export type DeviceStatusAction = "enable" | "maintenance" | "revoke";

export const api = {
  /** 设备准入与管理面（#505）：平台是权威，写操作后会把期望集合整集重推给 rig。 */
  deviceRegistry: (signal?: AbortSignal) => get<DeviceRegistry>("/devices", signal),
  deviceLeases: (signal?: AbortSignal) => get<{ leases: DeviceLease[] }>("/device-leases", signal),
  deviceEvents: (id: string) =>
    get<{ device: { id: string; key: string }; events: DeviceEvent[] }>(`/devices/${id}/events`),
  registerDevice: (body: DeviceRegistrationBody) =>
    send<{ device: DeviceSummary; rig_pushes: DeviceRigPush[] }>("POST", "/devices", body),
  setDeviceStatus: (id: string, action: DeviceStatusAction) =>
    send<{
      device: { id: string; key: string; status: string };
      rig_pushes: DeviceRigPush[];
    }>("PATCH", `/devices/${id}`, { action }),
  deleteDevice: (id: string) =>
    send<{ deleted: boolean; device_key: string; rig_pushes: DeviceRigPush[] }>(
      "DELETE",
      `/devices/${id}`,
    ),
  releaseDeviceLease: async (id: string) => {
    const path = `/device-leases/${id}/release`;
    const receipt = DeviceLeaseReleaseResponse.safeParse(await send<unknown>("POST", path));
    if (!receipt.success) throw new ApiResponseFormatError({
      path, status: 200, reason: "invalid_shape", message: "租约释放结果不完整，请刷新列表核对。",
    });
    return receipt.data;
  },

  dashboardOverview: () => get<DashboardOverview>("/dashboard/overview"),
  dashboardOps: () => get<DashboardOps>("/dashboard/ops"),
  dashboardUsage: (query: {
    period?: UsagePeriod;
    from?: string;
    to?: string;
    project_id?: string;
    canvas_id?: string;
  } = {}) => get<DashboardUsage>(`/dashboard/usage${qs({
    period: query.period,
    from: query.from,
    to: query.to,
    project_id: query.project_id,
    canvas_id: query.canvas_id,
  })}`),
  dashboardSummaryAudit: (query: {
    period?: UsagePeriod;
    from?: string;
    to?: string;
    project_id?: string;
  } = {}) => get<DashboardSummaryAudit>(`/dashboard/summary-audit${qs({
    period: query.period,
    from: query.from,
    to: query.to,
    project_id: query.project_id,
  })}`),
  projects: (signal?: AbortSignal) => get<Project[]>("/projects", signal),
  project: (id: string) => get<Project>(`/projects/${id}`),
  projectCoverage: (
    projectId: string,
    params: {
      status?: import("@deepsonar/shared-types").CoverageItemStatus;
      surface_kind?: import("@deepsonar/shared-types").CoverageSurfaceKind;
      canvas_id?: string;
      exclude_canvas_id?: string;
      q?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ) =>
    get<ProjectCoverageResponse>(
      `/projects/${encodeURIComponent(projectId)}/coverage${qs({
        status: params.status,
        surface_kind: params.surface_kind,
        canvas_id: params.canvas_id,
        exclude_canvas_id: params.exclude_canvas_id,
        q: params.q?.trim() || undefined,
        limit: params.limit != null ? String(params.limit) : undefined,
        offset: params.offset != null ? String(params.offset) : undefined,
      })}`,
      signal,
    ),
  createProject: (p: {
    name: string;
    description?: string;
    traffic_audit?: { enabled: boolean; allow_tls_decryption?: boolean };
  }) =>
    send<Project>("POST", "/projects", p),
  updateProject: (id: string, p: { name?: string; description?: string; status?: "active" | "archived" }) =>
    send<Project>("PATCH", `/projects/${id}`, p),
  archiveProject: (id: string) =>
    send<{ id: string; status: string }>("POST", `/projects/${id}/archive`),
  /** 就地更新任务标题与内容；不改写已冻结 Job 快照 */
  updateTask: (
    canvasId: string,
    t: { title?: string; content?: string },
  ) =>
    send<{
      id: string;
      project_id: string;
      title: string;
      status: string;
      archived_at: string | null;
      target_json: Record<string, unknown>;
      has_active_jobs: boolean;
      snapshot_rewritten: false;
      message: string;
    }>("PATCH", `/tasks/${canvasId}`, t),
  /** 语义化任务创建（同事务建画布 + root + pending job） */
  createTask: (
    projectId: string,
    t: {
      title: string;
      content: string;
      task_contract?: TaskContract;
      device?: import("@deepsonar/shared-types").DeviceRequirement;
      /** #1320：目标运行环境（软件与版本），创建期冻结进 Job 快照。 */
      environment?: { software?: string; version?: string };
      /** 省略则继承项目设置；服务端在任务创建时冻结。 */
      allow_egress?: boolean;
      finding_protocol?: FindingProtocolConfig;
      kind?: TaskKind;
      seed_finding_ids?: string[];
      /** ISO-8601；到点前不领取 Job。与 schedule_beijing_8am 同时给出时本字段优先。 */
      scheduled_start_at?: string;
      /** 下一北京时间 08:00（Asia/Shanghai）开始。 */
      schedule_beijing_8am?: boolean;
      runtime_profile?: {
        model_ref?: string | null;
        reasoning_effort?: string | null;
        context_window_tokens?: number | null;
      };
      /** 可选精确共享资产版本引用（用户从「用于任务」指定，不增加默认必填项）。 */
      shared_asset_inputs?: Array<{ version_id: string; content_sha256: string }>;
    },
  ) =>
    send<{ canvas_id: string; job: { id: string; status: string }; scheduled_start_at?: string | null } & import("./task-contract-editor").TaskContractFeedback>(
      "POST",
      `/projects/${projectId}/tasks`,
      t,
    ),
  /** 任务创建前的 Scheduler 权威就绪检查；网络覆盖只作用于本次任务。 */
  readiness: (projectId: string, opts?: { allow_egress?: boolean; material_source?: string }) =>
    get<ReadinessResponse>(
      `/projects/${projectId}/readiness${qs({
        allow_egress: opts?.allow_egress === undefined ? undefined : String(opts.allow_egress),
        material_source: opts?.material_source,
      })}`,
    ),
  /** 继续执行：默认旧冻结快照；身份漂移时服务端返回 SNAPSHOT_STALE */
  resumeTaskSession: (canvasId: string) =>
    send<{
      canvas_id: string;
      action: "already_running" | "rerun_interrupted_jobs" | "resume_job" | "wake_hub" | "start_now";
      jobs?: Array<{ id: string; type: string; status: string }>;
      job?: { id: string; status: string } | null;
      effects_replayed?: boolean;
      message?: string;
    }>("POST", `/tasks/${canvasId}/resume-session`),
  /** Drain-pause: block future claim while current work safely finishes. */
  pauseTask: (canvasId: string) =>
    send<TaskExecutionControlResult>("POST", `/tasks/${canvasId}/pause`),
  /** Clear only the execution pause gate; schedules and failed/orphan Jobs are untouched. */
  startTask: (canvasId: string) =>
    send<TaskExecutionControlResult>("POST", `/tasks/${canvasId}/start`),
  /** 重试任务：清空本画布历史后从意图重新执行 */
  retryTask: (canvasId: string) => send<{ id: string; status: string }>("POST", `/tasks/${canvasId}/retry`),
  taskRetryAvailability: (canvasId: string, signal?: AbortSignal) => get<ApiErrorBody & { allowed: boolean }>(`/tasks/${canvasId}/retry-availability`, signal),
  /** 归档任务（软删除，历史保留） */
  archiveTask: (canvasId: string) =>
    send<{ id: string; status: string; archived_at: string | null; cancelled_jobs: number }>(
      "POST",
      `/tasks/${canvasId}/archive`,
    ),
  /** 取消归档 */
  unarchiveTask: (canvasId: string) =>
    send<{ id: string; status: string; archived_at: string | null }>(
      "POST",
      `/tasks/${canvasId}/unarchive`,
    ),
  /** 硬删除任务及全部运行数据（不可恢复） */
  deleteTask: (canvasId: string) =>
    send<{ ok: boolean; id: string; deleted: boolean; cancelled_jobs: number }>(
      "DELETE",
      `/tasks/${canvasId}`,
    ),
  setJobPriority: (jobId: string, priority: number) =>
    send<{ id: string; status: string; priority: number }>("PATCH", `/jobs/${jobId}/priority`, { priority }),
  canvases: (projectId: string, opts?: { status?: "active" | "archived" | "all" | "knowledge_history"; range?: ListTimeRange }, signal?: AbortSignal) =>
    get<CanvasSummary[]>(
      `/projects/${projectId}/canvases${qs({ status: opts?.status, ...opts?.range })}`,
      signal,
    ),
  canvas: (canvasId: string) => get<CanvasData>(`/canvases/${canvasId}`),
  /** L0 graph projection; node body_json is a bounded summary. */
  canvasSummary: (canvasId: string, signal?: AbortSignal) => get<CanvasData & { projection?: "L0"; watermark?: string; live?: boolean }>(`/canvases/${canvasId}/summary`, signal),
  canvasDelta: (canvasId: string, since: string, signal?: AbortSignal) =>
    get<CanvasDelta>(`/canvases/${canvasId}/delta?since=${encodeURIComponent(since)}`, signal),
  canvasBroadcasts: (canvasId: string, limit = 500, signal?: AbortSignal) =>
    get<CanvasBroadcastPage>(
      `/canvases/${canvasId}/broadcasts${qs({ limit: String(Math.min(1_000, Math.max(1, Math.trunc(limit)))) })}`,
      { cache: "no-store", signal },
    ),
  canvasMessages: async (canvasId: string, limit = 100, signal?: AbortSignal) => {
    const page = await get<Omit<CanvasHumanMessagePage, "items"> & { items: CanvasHumanMessageWire[] }>(
      `/canvases/${canvasId}/messages${qs({ limit: String(Math.min(500, Math.max(1, Math.trunc(limit)))) })}`,
      { cache: "no-store", signal },
    );
    return {
      ...page,
      items: page.items.map((item) => ({
        ...item,
        // The database field is delivery_status. Keep the UI contract on one status key.
        status: item.status ?? item.delivery_status ?? "unknown",
        attachments: Array.isArray(item.attachments) ? item.attachments : [],
      })),
    };
  },
  previewAttachment: async (path: string, signal: AbortSignal) => {
    const res = await readAsset(`${path}/preview`, signal);
    return parseValidatedJsonRecord<MessageAttachmentPreview>(res, `${path}/preview`, isMessageAttachmentPreviewShape, "附件预览对象");
  },
  downloadAttachment: async (path: string, signal: AbortSignal) => {
    const res = await readAsset(`${path}/content`, signal);
    return saveFileResponse(res, "attachment", signal);
  },
  createCanvasMessage: async (canvasId: string, message: CreateCanvasHumanMessage) => {
    const created = await send<CanvasHumanMessageWire>("POST", `/canvases/${canvasId}/messages`, message);
    return {
      ...created,
      status: created.status ?? created.delivery_status ?? "unknown",
      attachments: Array.isArray(created.attachments) ? created.attachments : [],
    };
  },
  createHistoricalContinuation: (jobId: string, input: {
    mutation_id: string; request_id: string; expected_revision: number;
    reply?: { message_id: string; body: string; attachment_version_ids: string[] };
    saved_reply_message_id?: string;
  }) => send<{ job_id: string; source_job_id: string; execution_state: "queued" }>(
    "POST", `/jobs/${jobId}/continuations`, input),
  ignoreHumanIntervention: (canvasId: string, nodeId: string) =>
    send<{
      node_id: string;
      status: "ignored";
      job_id: string | null;
      job_resumed: boolean;
      already_ignored: boolean;
    }>("POST", `/canvases/${canvasId}/human-nodes/${nodeId}/ignore`),
  canvasNode: (canvasId: string, nodeId: string) =>
    get<{ node: CanvasNode; projection: "L1" }>(`/canvases/${canvasId}/nodes/${nodeId}`),
  factsPage: (
    canvasId: string,
    opts?: {
      verification_status?: readonly FactVerificationStatus[];
      evidence_kind?: readonly FactVerification["evidence_kind"][];
      finding_id?: readonly string[];
      job_id?: readonly string[];
      after?: string | null;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => get<PageEnvelope<FactSummary>>(
    `/canvases/${canvasId}/facts${qs({
      verification_status: opts?.verification_status?.join(","),
      evidence_kind: opts?.evidence_kind?.join(","),
      finding_id: opts?.finding_id?.join(","),
      job_id: opts?.job_id?.join(","),
      after: opts?.after,
      limit: opts?.limit ? String(opts.limit) : undefined,
    })}`,
    signal,
  ),
  factsSummary: (canvasId: string, signal?: AbortSignal) =>
    get<CanvasFactsSummary>(`/canvases/${canvasId}/facts/summary`, signal),
  fact: (canvasId: string, nodeId: string, signal?: AbortSignal) =>
    get<FactDetail>(`/canvases/${canvasId}/facts/${nodeId}`, signal),
  setFactVerification: (
    canvasId: string,
    nodeId: string,
    status: "verified" | "rejected" | "needs_human",
    note?: string,
  ) => send<{ fact: FactSummary }>(
    "PATCH",
    `/canvases/${canvasId}/facts/${nodeId}/verification`,
    { status, note },
  ),
  canvasConvergence: (canvasId: string) =>
    get<{
      canvas_id: string;
      convergence: CanvasConvergence;
      minVerifySeverity: string;
      careSeverities: string[];
    }>(`/canvases/${canvasId}/convergence`),
  pauseCanvasDecision: (canvasId: string, reason?: string) =>
    send<{ canvas_id: string; convergence: CanvasConvergence }>(
      "POST",
      `/canvases/${canvasId}/convergence/pause`,
      { reason },
    ),
  resumeCanvasDecision: (canvasId: string, force_hub?: boolean) =>
    send<{ canvas_id: string; convergence: CanvasConvergence; hub_triggered: boolean }>(
      "POST",
      `/canvases/${canvasId}/convergence/resume`,
      { force_hub },
    ),
  stopCanvasAfterGate: (canvasId: string) =>
    send<{ canvas_id: string; convergence: CanvasConvergence }>(
      "POST",
      `/canvases/${canvasId}/convergence/stop-after-gate`,
    ),
  drainCanvasPriority: (canvasId: string) =>
    send<{ canvas_id: string; cancelled: number; careSeverities: string[] }>(
      "POST",
      `/canvases/${canvasId}/convergence/drain-priority`,
    ),
  runCanvasHubNow: (canvasId: string) =>
    send<{ canvas_id: string; ok: boolean; convergence: CanvasConvergence }>(
      "POST",
      `/canvases/${canvasId}/convergence/run-hub-now`,
    ),
  job: (jobId: string, signal?: AbortSignal) => get<JobDetail>(`/jobs/${jobId}`, signal),
  jobEvidence: (jobId: string) => get<JobEvidence>(`/jobs/${jobId}/evidence`),
  jobStreamPage: (jobId: string, opts?: { after?: string | null; limit?: number; tail?: boolean }, signal?: AbortSignal) =>
    get<StreamPage>(`/jobs/${jobId}/evidence/stream${qs({ after: opts?.after, limit: opts?.limit ? String(opts.limit) : undefined, tail: opts?.tail ? "1" : undefined })}`, signal),
  jobEventsPage: (jobId: string, opts?: { after?: string | null; limit?: number }, signal?: AbortSignal) =>
    get<PageEnvelope<JobEvent>>(`/jobs/${jobId}/events${qs({ after: opts?.after, limit: opts?.limit ? String(opts.limit) : undefined })}`, signal),
  jobSession: (jobId: string, opts?: { path?: string }) =>
    get<JobSession>(`/jobs/${jobId}/evidence/session${qs({ path: opts?.path })}`),
  downloadJobSession: async (jobId: string, opts?: { path?: string; filename?: string }): Promise<void> => {
    await downloadAuthenticatedFile(
      `/jobs/${encodeURIComponent(jobId)}/evidence/session/download${qs({ path: opts?.path })}`,
      safeDownloadFilename(opts?.filename ?? `${jobId}.jsonl`, "session.jsonl"),
    );
  },
  jobsPage: (opts?: { project_id?: string; canvas_id?: string; status?: string; after?: string | null; limit?: number }, signal?: AbortSignal) =>
    get<PageEnvelope<JobSummary>>(`/jobs${qs({ project_id: opts?.project_id, canvas_id: opts?.canvas_id, status: opts?.status, after: opts?.after, limit: opts?.limit ? String(opts.limit) : undefined })}`, signal),
  jobs: async (opts?: { project_id?: string; canvas_id?: string; status?: string }, signal?: AbortSignal) =>
    unwrapPage(await get<JobSummary[] | PageEnvelope<JobSummary>>(`/jobs${qs({ project_id: opts?.project_id, canvas_id: opts?.canvas_id, status: opts?.status })}`, signal), "/jobs"),
  findingsPage: (opts?: FindingQueryFilters & {
    after?: string | null;
    limit?: number;
  }, signal?: AbortSignal) => get<PageEnvelope<FindingSummary>>(
      `/findings${qs({
        ...opts,
        limit: opts?.limit ? String(opts.limit) : undefined,
      })}`,
      signal,
    ),
  findings: async (opts?: {
    project_id?: string;
    severity?: string;
    profile?: string;
    category?: string;
    verify_status?: string;
    disposition?: string;
    canvas_id?: string;
    attention_scope?: FindingAttentionScope;
  }) => unwrapPage(await get<FindingSummary[] | PageEnvelope<FindingSummary>>(`/findings${qs({
    project_id: opts?.project_id,
    severity: opts?.severity,
    profile: opts?.profile,
    category: opts?.category,
    verify_status: opts?.verify_status,
    disposition: opts?.disposition,
    canvas_id: opts?.canvas_id,
    attention_scope: opts?.attention_scope,
  })}`)),
  projectFindingsSummary: (projectId: string, opts?: Omit<FindingQueryFilters, "project_id">, signal?: AbortSignal) =>
    get<ProjectFindingsSummary>(`/projects/${projectId}/findings/summary${qs({ ...opts })}`, signal),
  finding: (id: string, signal?: AbortSignal) => get<FindingDetail>(`/findings/${id}`, signal),
  findingDuplicates: (id: string, signal?: AbortSignal) =>
    get<{ items: Pick<FindingSummary, "id" | "project_id" | "title" | "canvas_title">[] }>(`/findings/${encodeURIComponent(id)}/duplicates`, signal),
  findingTrace: (id: string, signal?: AbortSignal) => get<{ trace: FindingTrace }>(`/findings/${id}?view=trace`, signal),
  findingCandidates: async (id: string, cursor?: string | null, signal?: AbortSignal): Promise<FindingCandidatePage> => {
    const path = `/findings/${encodeURIComponent(id)}/candidates${qs({ cursor })}`;
    const response = await authFetch(path, { signal });
    if (!response.ok) throw Object.assign(new Error("候选读取失败"), { status: response.status });
    return parseValidatedJsonRecord<FindingCandidatePage>(response, path, isFindingCandidatePageShape, "候选检索分页");
  },
  findingLexicalSearch: async (id: string, cursor?: string | null, signal?: AbortSignal): Promise<FindingLexicalSearchResult> => {
    const path = `/findings/${encodeURIComponent(id)}/lexical-search${qs({ cursor })}`;
    const response = await authFetch(path, { signal });
    if (!response.ok) throw Object.assign(new Error("词法检索读取失败"), { status: response.status });
    return parseValidatedJsonRecord<FindingLexicalSearchResult>(response, path, isFindingLexicalSearchShape, "词法检索结果");
  },
  projectSharedAssets: (projectId: string, page: SharedAssetQuery = {}, signal?: AbortSignal) =>
    readDirectory(`/projects/${projectId}/shared-assets${directoryQuery(page)}`, signal),
  findingSharedAssets: (findingId: string, page: SharedAssetQuery = {}, signal?: AbortSignal) =>
    readDirectory(`/findings/${findingId}/shared-assets${directoryQuery(page)}`, signal),
  platformSharedAssets: (page: SharedAssetQuery = {}, signal?: AbortSignal) =>
    readDirectory(`/platform/shared-assets${directoryQuery(page)}`, signal),
  sharedAssetPolicy: (projectId: string) => get<SharedAssetPolicy>(`/projects/${projectId}/shared-assets/policy`),
  updateSharedAssetPolicy: (projectId: string, input: boolean | SharedAssetPolicyPatch) =>
    send<SharedAssetPolicy>(
      "PATCH",
      `/projects/${projectId}/shared-assets/policy`,
      typeof input === "boolean" ? { platform_enabled: input } : input,
    ),
  setSharedAssetReviewHold: (id: string, review_hold: boolean) =>
    send<{ id: string; review_hold: boolean }>("PATCH", `/shared-assets/${encodeURIComponent(id)}/review-hold`, { review_hold }),
  sweepSharedAssetRetention: (projectId: string, body: {
    dry_run?: boolean;
    limit?: number;
    confirm_archive?: { asset_id: string; current_version: number }[];
    confirm_purge?: SharedAssetRetentionSweepResult["purge_candidates"];
  } = { dry_run: true }) =>
    send<SharedAssetRetentionSweepResult>("POST", `/projects/${projectId}/shared-assets/retention/sweep`, body),
  restoreSharedAsset: (id: string) => writeAsset<SharedAsset>(`/shared-assets/${encodeURIComponent(id)}/restore`, "POST", {}),
  uploadProjectSharedAsset: (projectId: string, file: File, key: string, labels?: Record<string, string>, metadata?: SharedAssetUploadMetadata) =>
    uploadSharedAsset(`/projects/${projectId}/shared-assets`, file, key, labels, metadata),
  uploadFindingSharedAsset: (findingId: string, file: File, key: string, labels?: Record<string, string>, metadata?: SharedAssetUploadMetadata) =>
    uploadSharedAsset(`/findings/${findingId}/shared-assets`, file, key, labels, metadata),
  uploadPlatformSharedAsset: (file: File, key: string, labels?: Record<string, string>, metadata?: SharedAssetUploadMetadata) =>
    uploadSharedAsset("/platform/shared-assets", file, key, labels, metadata),
  sharedAssetDetails: async (id: string, signal?: AbortSignal) => {
    const path = `/shared-assets/${id}`;
    return parseValidatedJsonRecord<SavedAsset>(await readAsset(path, signal), path, isSavedAssetShape, "共享资产详情");
  },
  previewSharedAsset: async (asset: SharedAsset, signal?: AbortSignal) => {
    const path = `/shared-assets/${asset.id}/preview`;
    const res = await readAsset(path, signal);
    let preview: SharedAssetPreview;
    try {
      preview = await parseValidatedJsonRecord<SharedAssetPreview>(res, path, isSharedAssetPreviewShape, "共享资产预览");
    } catch (error) {
      if (error instanceof ApiResponseFormatError) throw new AssetReadError("无法核对文件预览内容，请刷新页面。", "refresh");
      throw error;
    }
    if (preview.version_id !== asset.version_id || preview.version !== asset.version ||
        preview.content_sha256 !== asset.content_sha256 || preview.metadata_etag !== asset.metadata_etag) {
      throw new AssetReadError("文件或说明已更新，请刷新目录后重新选择。", "refresh");
    }
    return preview;
  },
  correctSharedAsset: (id: string, body: SharedAssetCorrection) =>
    writeAsset(`/shared-assets/${id}/classification`, "PATCH", { "content-type": "application/json" }, JSON.stringify(body)),
  updateSharedAsset: (id: string, body: SharedAssetUpdateBody) =>
    writeAsset(`/shared-assets/${id}`, "PATCH", { "content-type": "application/json" }, JSON.stringify(body)),
  uploadSharedAssetVersion: (asset: AssetVersionGuard, file: File) =>
    writeAsset(`/shared-assets/${asset.id}/versions`, "POST", {
      "content-type": "application/octet-stream",
      "x-expected-version": String(asset.version),
      "x-asset-content-type": file.type || "application/octet-stream",
    }, file),
  deleteSharedAsset: async ({ id, version_id }: Pick<SharedAsset, "id" | "version_id">) => {
    const result = await writeAsset<SharedAssetDeleteResult>(`/shared-assets/${id}`, "DELETE", {
      "x-expected-version-id": version_id,
    });
    if (result?.deleted !== true || result.id !== id || result.version_id !== version_id ||
        (result.mode !== "deleted" && result.mode !== "archived")) {
      throw new Error("无法确认这份文件的删除结果。");
    }
    return result;
  },
  archiveSharedAsset: (id: string) => send<SharedAsset>("POST", `/shared-assets/${id}/archive`),
  promoteSharedAsset: (id: string) => send<SharedAsset>("POST", `/shared-assets/${id}/promote`),
  downloadSharedAsset: async (asset: SharedAsset, signal: AbortSignal) => {
    const res = await readAsset(`/shared-assets/${asset.id}/content`, signal);
    if (res.headers.get("x-shared-asset-version-id") !== asset.version_id) {
      throw new AssetReadError("文件已更新，请刷新目录后重新选择。", "refresh");
    }
    await saveFileResponse(res, safeDownloadFilename(asset.logical_key.split("/").at(-1), "asset"), signal);
  },
  findingReports: (id: string, signal?: AbortSignal) =>
    get<Pick<FindingReport, "id" | "version" | "status" | "summary_json" | "created_at" | "error" | "openui_uri" | "openui_sha256">[]>(`/findings/${encodeURIComponent(id)}/reports`, signal),
  createFindingReport: (id: string) =>
    send<{ dispatched: boolean; reason?: string; report_id?: string; job_id?: string; version?: number }>(
      "POST",
      `/findings/${id}/report`,
    ),
  setFindingDisposition: (
    id: string,
    body: FindingDispositionChange & { note?: string },
  ) => send<FindingSummary>("PATCH", `/findings/${id}/disposition`, body),
  setFindingNeedsHuman: (id: string, body?: { verify_status: "needs_human"; reason?: string }) =>
    send<FindingSummary>("PATCH", `/findings/${id}/verify-status`, body ?? { verify_status: "needs_human" }),
  closeFindingInconclusive: (id: string, body: FindingInconclusiveBody) =>
    send<{ finding_id: string; verify_status: string; round_id: string; mutation_id: string }>("PATCH", `/findings/${id}/verify-status`, body),
  overrideFindingVulnology: (id: string, body: { reason: string; subject_revision: string }) =>
    send<{
      finding_id: string;
      verify_status: string;
      formal_verified: boolean;
      blocking: boolean;
      override: {
        actor_id: string;
        actor_type: string;
        reason: string;
        overridden_at: string;
        subject_revision: string | null;
        prior_status: string | null;
      };
      vulnology: Record<string, unknown> | null;
    }>("POST", `/findings/${encodeURIComponent(id)}/vulnology/override`, body),
  forceFindingVerify: (id: string, body?: { reason?: string }) =>
    send<{
      finding_id: string;
      verify_job_id: string;
      round_id: string;
      attempt: number;
      resumed_job_id: string | null;
    }>("POST", `/findings/${id}/verify`, body ?? {}),
  createFindingEvidenceJob: (id: string, role: "review" | "test") =>
    send<{
      finding_id: string;
      job_id: string;
      role: "review" | "test";
      resumed_job_id: string | null;
    }>("POST", `/findings/${id}/evidence-jobs`, { role }),
  addFindingComment: (id: string, body: string, request_hub = true) =>
    send<
      FindingComment & {
        hub?: { hub_queued: boolean; reason?: string; canvas_id?: string; hub_job_id?: string };
      }
    >("POST", `/findings/${id}/comments`, { body, request_hub }),
  deleteFindingComment: (id: string, commentId: string) =>
    send<{ ok: boolean }>("DELETE", `/findings/${id}/comments/${commentId}`),
  addFindingLink: (
    id: string,
    body: { url: string; title?: string; link_type?: FindingLink["link_type"] },
  ) => send<FindingLink>("POST", `/findings/${id}/links`, body),
  deleteFindingLink: (id: string, linkId: string) =>
    send<{ ok: boolean }>("DELETE", `/findings/${id}/links/${linkId}`),
  cancelJob: (id: string, opts?: { force?: boolean; reason?: string }) =>
    send<{ id: string; status: string; force?: boolean; reason?: string }>(
      "POST",
      `/jobs/${id}/cancel`,
      opts ?? {},
    ),
  /** 强制退出画布上全部活动 Job */
  cancelCanvasActiveJobs: (canvasId: string, reason?: string) =>
    send<{ canvas_id: string; cancelled: number; reason: string }>(
      "POST",
      `/canvases/${canvasId}/jobs/cancel-active`,
      reason ? { reason } : {},
    ),
  /** 同 Job、新 Attempt，严格使用旧冻结快照；身份漂移时 409 SNAPSHOT_STALE。 */
  resumeJob: (id: string) =>
    send<{ id: string; status: string; execution: "frozen_snapshot"; snapshot_refreshed: false }>(
      "POST",
      `/jobs/${id}/resume`,
    ),
  /** 同 Job、新 Attempt，按当前 RoleConfig/Credential/项目策略完整重冻快照。 */
  rerunJobCurrent: (id: string) =>
    send<{ id: string; status: string; execution: "current_snapshot"; snapshot_refreshed: true }>(
      "POST",
      `/jobs/${id}/rerun-current`,
    ),
  settings: (projectId: string) => get<ProjectSettings>(`/projects/${projectId}/settings`),
  patchSettings: (
    projectId: string,
    body: {
      rules?: Record<string, unknown>;
      finding_protocol?: FindingProtocolConfig | null;
      enabled_agent_clis?: Array<"pi" | "dsh">;
      enabled_credential_ids?: string[];
      default_agent_cli?: "pi" | "dsh" | null;
      default_credential_id?: string | null;
      default_model_ref?: string | null;
      fallback_model_refs?: string[];
      allow_model_catalog_passthrough?: boolean;
    },
  ) => send<ProjectSettings>("PATCH", `/projects/${projectId}/settings`, body),
  agentRoles: () => get<AgentRole[]>("/agent-roles"),
  createRole: (r: RoleInput) => send<AgentRole>("POST", "/agent-roles", r),
  updateRole: (id: string, r: Partial<Omit<RoleInput, "name">>) =>
    send<AgentRole>("PATCH", `/agent-roles/${id}`, r),
  deleteRole: (id: string) => send<{ ok: boolean }>("DELETE", `/agent-roles/${id}`),
  /** 角色即配置（§4.2）：全局缺省 / 项目覆盖，全量声明式 PUT */
  globalRoleConfigs: () => get<GlobalRoleConfigEntry[]>("/role-configs/global"),
  putGlobalRoleConfig: (roleId: string, body: RoleConfigInput) =>
    send<RoleConfigView>("PUT", `/role-configs/global/${roleId}`, body),
  projectRoleConfigs: (projectId: string) =>
    get<ProjectRoleConfigEntry[]>(`/projects/${projectId}/role-configs`),
  putProjectRoleConfig: (projectId: string, roleId: string, body: RoleConfigInput) =>
    send<RoleConfigView>("PUT", `/projects/${projectId}/role-configs/${roleId}`, body),
  deleteProjectRoleConfig: (projectId: string, roleId: string) =>
    send<{ ok: boolean }>("DELETE", `/projects/${projectId}/role-configs/${roleId}`),
  acknowledgeRoleConfigBuiltin: (
    roleConfigId: string,
    body: { expected_builtin_sha256: string; expected_version?: number },
  ) =>
    send<RoleConfigView>("POST", `/role-configs/${roleConfigId}/acknowledge-builtin`, body),
  resetRoleConfigInstructions: (
    roleConfigId: string,
    body: { expected_version: number },
  ) =>
    send<RoleConfigView>("POST", `/role-configs/${roleConfigId}/reset-instructions`, body),
  /** 任务报告（§8）：404 返回服务端完成门阻塞原因 */
  canvasReport: (canvasId: string, signal?: AbortSignal) => getTaskReport(`/canvases/${canvasId}/report`, signal),
  canvasReports: (canvasId: string) => get<TaskReport[]>(`/canvases/${canvasId}/reports`),
  projectReports: (projectId: string, opts?: { canvas_id?: string; range?: ListTimeRange }, signal?: AbortSignal) =>
    get<ProjectReportAggregation>(`/projects/${projectId}/reports${qs({ canvas_id: opts?.canvas_id, ...opts?.range })}`, signal),
  canvasReportAvailability: (canvasId: string) =>
    get<TaskReportAvailability>(`/canvases/${canvasId}/report/availability`),
  settleJobEffect: (
    jobId: string,
    effectRowId: string,
    body: {
      outcome: OperatorEffectSettlementOutcome;
      evidence: string;
      operation_id: string;
    },
  ) => send<OperatorEffectSettlementResult>(
    "POST",
    `/jobs/${encodeURIComponent(jobId)}/effects/${encodeURIComponent(effectRowId)}/settlement`,
    body,
  ),
  retryReport: (canvasId: string) =>
    send<{ ok: boolean; report_id: string }>("POST", `/canvases/${canvasId}/report/retry`),
  refreshReport: (canvasId: string) =>
    send<{ ok: boolean; report_id?: string; reason?: string }>("POST", `/canvases/${canvasId}/report/refresh`),
  reportCitations: async (id: string, signal: AbortSignal) =>
    parseValidatedJsonRecord<{ recorded: boolean; items: HistoricalFile[] }>(
      await readReportPart(id, "citations", signal),
      `/reports/${id}/citations`,
      isReportCitationsShape,
      "报告引用清单",
    ),
  reportMarkdown: async (id: string, signal: AbortSignal) => (await readReportPart(id, "markdown", signal)).text(),
  reportOpenUI: async (id: string, signal: AbortSignal) => (await readReportPart(id, "openui", signal)).text(),
  /** 报告二进制下载（Bearer 不进 URL，成功后才触发 Blob 下载）。 */
  downloadReport: (reportId: string, format: "markdown" | "sarif" | "openui" | "html"): Promise<void> => {
    const extMap: Record<"markdown" | "sarif" | "openui" | "html", string> = {
      markdown: "md",
      sarif: "sarif",
      openui: "openui",
      html: "html",
    };
    return downloadAuthenticatedFile(
      `/reports/${encodeURIComponent(reportId)}/${format}`,
      `report-${safeDownloadFilename(reportId, "unknown")}.${extMap[format]}`,
    );
  },
  projectRoles: (projectId: string) => get<ProjectRole[]>(`/projects/${projectId}/roles`),
  /** 项目数据包导出 */
  previewExport: (projectId: string, body: ProjectExportBody, signal: AbortSignal) =>
    send<{ modules: string[]; asset_history: AssetHistorySummary | null }>("POST", `/projects/${projectId}/exports/preview`, body, signal),
  createExport: (projectId: string, body: ProjectExportBody) =>
    send<DataExportRow>("POST", `/projects/${projectId}/exports`, body),
  listExports: (projectId: string, signal?: AbortSignal) => get<DataExportRow[]>(`/projects/${projectId}/exports`, signal),
  /** 平台配置导出（全局规则 / 角色 / Skill 源等） */
  createPlatformExport: (body?: {
    preset?: "platform_full" | "custom";
    modules?: string[];
    credentials?: { mode?: "excluded" | "metadata" };
  }) => send<DataExportRow>("POST", `/platform/exports`, body ?? { preset: "platform_full" }),
  listPlatformExports: (signal?: AbortSignal) => get<DataExportRow[]>(`/platform/exports`, signal),
  getExport: (id: string) => get<DataExportRow>(`/exports/${id}`),
  downloadExport: async (id: string): Promise<void> => {
    const res = await authFetch(`/exports/${id}/download`, { cache: "no-store" });
    if (res.status === 403) throw new Error("当前账号无权下载该数据包。");
    if (res.status === 410) throw new Error("数据包已过期，请重新导出。");
    if (res.status === 409) {
      const data = await readOptionalJsonRecord(res);
      throw new Error(data?.error_code === "ASSET_HISTORY_INVALID" && typeof data.error === "string"
        ? data.error
        : "数据包暂时不可下载，请检查状态或重新导出。");
    }
    if (!res.ok) throw new Error(await responseErrorDetail(res));
    return saveFileResponse(res, `export-${id}.deepsonarpack`);
  },
  cancelExport: (id: string) => send<DataExportRow>("POST", `/exports/${id}/cancel`),
  deleteExport: (id: string) => send<{ ok: boolean }>("DELETE", `/exports/${id}`),
  /** 上传 .deepsonarpack（raw body） */
  uploadImport: async (file: Blob): Promise<DataImportRow> => {
    const res = await authFetch(`/imports`, {
      method: "POST",
      headers: {
        "content-type": "application/x-deepsonarpack",
      },
      body: file,
    });
    if (!res.ok) {
      const { message } = extractJsonErrorDetail(await readOptionalJsonRecord(res));
      throw new Error(message || `upload -> ${res.status}`);
    }
    return parseValidatedJsonRecord<DataImportRow>(res, "/imports", isDataImportRowShape, "导入任务记录");
  },
  getImport: (id: string) => get<DataImportRow>(`/imports/${id}`),
  previewImport: (id: string) => send<ImportPreview>("POST", `/imports/${id}/preview`),
  applyImport: (
    id: string,
    body: {
      mode?: "create_new" | "merge_configuration" | "merge_platform";
      project_name?: string;
      target_project_id?: string;
      conflict_policy?: "rename" | "keep_target" | "use_source";
      credential_mappings?: Record<string, string>;
    },
  ) =>
    send<{
      project_id?: string;
      id_map?: Record<string, unknown>;
      warnings?: string[];
      ok?: boolean;
      summary?: Record<string, number>;
    }>(
      "POST",
      `/imports/${id}/apply`,
      body,
    ),
  cancelImport: (id: string) => send<DataImportRow>("POST", `/imports/${id}/cancel`),
  deleteImport: (id: string) => send<{ ok: boolean }>("DELETE", `/imports/${id}`),
  globalSettings: () => get<GlobalSettings>("/global-settings"),
  platformClaims: (signal?: AbortSignal) => get<PlatformClaimsStatus>("/platform/claims", signal),
  platformUpdates: (signal?: AbortSignal) => get<PlatformUpdateStatus>("/platform/updates", signal),
  patchGlobalSettings: (body: { rules?: Record<string, unknown>; finding_protocol?: FindingProtocolConfig | null }) =>
    send<GlobalSettings>("PATCH", "/global-settings", body),
  projectSkillSources: (projectId: string) =>
    get<ProjectSkillSourcesResponse>(`/projects/${projectId}/skill-sources`),
  setProjectSkillSourceEnabled: (projectId: string, sourceId: string, enabled: boolean) =>
    send<ProjectSkillSourceBinding>("PUT", `/projects/${projectId}/skill-sources/${sourceId}`, { enabled }),
  skillSources: () => get<SkillSource[]>("/skill-sources"),
  skillSource: (id: string) => get<SkillSourceDetail>(`/skill-sources/${id}`),
  createSkillSource: (s: { name: string; repo_url: string; branch: string }) =>
    send<SkillSource & { existing: boolean }>("POST", "/skill-sources", s),
  syncSkillSource: (id: string) =>
    send<{
      ok: boolean;
      modules: number;
      changed: boolean;
      candidate_hash?: string | null;
      auto_published?: boolean;
      previous_commit_sha: string | null;
      last_commit_sha: string | null;
      previous_content_hash: string | null;
      last_content_hash: string | null;
      synced_at: string;
    }>("POST", `/skill-sources/${id}/sync`),
  deleteSkillSource: (id: string) => send<{ ok: boolean }>("DELETE", `/skill-sources/${id}`),
  trustSkillSource: (id: string, trust_status: SkillTrustStatus, options: {
    expected_epoch: string;
    expected_instance_id: string;
    candidate_hash?: string;
    enabled?: boolean;
  }) => send<SkillSource>("POST", `/skill-sources/${id}/trust`, { trust_status, ...options }),
  setSkillSourceAutoUpdate: (id: string, auto_update: SkillSourceAutoUpdateMode, options: {
    expected_epoch: string;
    expected_instance_id: string;
  }) => send<SkillSource & { sync_result?: { modules: number; changed: boolean; auto_published?: boolean; candidate_hash?: string | null } | null; sync_error?: string | null }>(
    "PATCH",
    `/skill-sources/${id}/auto-update`,
    { auto_update, ...options },
  ),
  /** 用户认证 */
  authStatus: (signal?: AbortSignal) => get<AuthStatus>("/auth/status", signal),
  authMe: (signal?: AbortSignal) => get<AuthMe>("/auth/me", signal),
  createWsTicket: (jobId: string, purpose: "stream" | "terminal" = "stream") =>
    send<WsTicket>("POST", "/auth/ws-ticket", { job_id: jobId, purpose }),
  login: (body: { username: string; password: string }) =>
    send<LoginResult>("POST", "/auth/login", body),
  bootstrap: (body: { username: string; password: string; display_name?: string }) =>
    send<LoginResult>("POST", "/auth/bootstrap", body),
  logout: () => send<{ ok: boolean }>("POST", "/auth/logout"),
  changePassword: (body: { current_password: string; new_password: string }) =>
    send<LoginResult & { ok: boolean }>("POST", "/auth/change-password", body),
  changeUsername: (body: { current_password: string; new_username: string }) =>
    send<LoginResult & { ok: boolean }>("POST", "/auth/change-username", body),
  listUsers: () => get<PublicUser[]>("/users"),
  createUser: (body: {
    username: string;
    password: string;
    display_name?: string;
    role?: "admin" | "operator" | "viewer";
  }) => send<PublicUser>("POST", "/users", body),
  updateUser: (
    id: string,
    body: { display_name?: string; role?: "admin" | "operator" | "viewer"; status?: "active" | "disabled" },
  ) => send<PublicUser>("PATCH", `/users/${id}`, body),
  resetUserPassword: (id: string, password: string) =>
    send<{ ok: boolean }>("POST", `/users/${id}/password`, { password }),
  runtimeImages: (projectId?: string, search?: string, signal?: AbortSignal) =>
    get<RuntimeImageSummary[]>(`/runtime-images${qs({ project_id: projectId, search })}`, signal),
  runtimeImagesRegistry: () => get<RuntimeImageRegistry>("/runtime-images/registry"),
  setRuntimeImagesRegistryChannel: (channel: RuntimeImageRegistryChannel) =>
    send<RuntimeImageRegistryChannelUpdate | RuntimeImagePreparingResponse>("PATCH", "/runtime-images/registry/channel", { channel }),
  syncRuntimeImagesRegistry: () => send<RuntimeImageCatalogSyncResult>("POST", "/runtime-images/registry/sync"),
  /** 手动上传 runtime-image-registry.json 并写入市场（schema deepsonar.registry/v1/v2） */
  applyRuntimeImagesRegistry: (registry: RuntimeImageRegistry | Record<string, unknown>) =>
    send<RuntimeImageCatalogSyncResult>("POST", "/runtime-images/registry/apply", registry),
  pullRuntimeImagesRegistry: (body?: {
    image_keys?: string[];
    items?: Array<{ image_key: string; image_ref: string }>;
  }) => send<{ task: RuntimeImagePullTask }>("POST", "/runtime-images/registry/pull", body ?? {}),
  runtimeImagesPullStatus: (signal?: AbortSignal) => get<RuntimeImagePullTask>("/runtime-images/registry/pull-status", signal),
  reconcileRuntimeImagesRegistry: (body?: { repair?: boolean }) =>
    send<{
      checked_at: string;
      needs: unknown[];
      nodes: Array<{
        node_id: string;
        node_kind: "local" | "remote";
        inspect: string;
        missing: Array<{ image_key: string; image_ref: string; digest: string }>;
      }>;
      repair_task: RuntimeImagePullTask | null;
    }>("POST", "/runtime-images/registry/reconcile", body ?? {}),
  runtimeImage: (id: string, signal?: AbortSignal) => get<RuntimeImageDetail>(`/runtime-images/${id}`, signal),
  detectLocalRuntimeImage: (imageId: string, image_ref: string) =>
    send<RuntimeImageLocalCandidate>("POST", `/runtime-images/${imageId}/detect-local`, { image_ref }),
  adoptLocalRuntimeImage: (imageId: string, body: { image_ref: string; expected_image_id: string }) =>
    send<RuntimeImageLocalAdoptionResult>("POST", `/runtime-images/${imageId}/adopt-local`, body),
  importRuntimeImage: (body: {
    image_key: string;
    name: string;
    description?: string;
    publisher: string;
    source_url?: string;
    image_ref: string;
    version?: string;
    registry_credential_id?: string;
  }) => send<{ image: RuntimeImageSummary; version: RuntimeImageVersion; scan: RuntimeImageScan }>(
    "POST", "/runtime-images/import", body,
  ),
  /** 官方镜像登记 @sha256 digest 为 trusted（无版本时可用；等价 env bootstrap） */
  registerOfficialRuntimeDigest: (
    imageId: string,
    body: { image_ref: string; version?: string; source?: "registry" | "local-build" },
  ) => send<{ image: RuntimeImageSummary; version: RuntimeImageVersion }>(
    "POST", `/runtime-images/${imageId}/official-digest`, body,
  ),
  registerManualRuntimeDigest: (body: {
    image_key: string;
    name: string;
    description?: string;
    publisher: string;
    source_url?: string;
    image_ref: string;
    version?: string;
  }) => send<{ image: RuntimeImageSummary; version: RuntimeImageVersion }>("POST", "/runtime-images/manual-digest", body),
  setRuntimeImageVersionStatus: (
    id: string,
    status: "trusted" | "rejected" | "disabled" | "revoked",
    reason?: string,
  ) => send<RuntimeImageVersion>("POST", `/runtime-image-versions/${id}/status`, { status, reason }),
  rescanRuntimeImageVersion: (id: string) =>
    send<RuntimeImageScan>("POST", `/runtime-image-versions/${id}/rescan`),
  bindProjectRuntimeImage: (
    projectId: string,
    imageId: string,
    enabled: boolean,
  ) => send<{ project_id: string; runtime_image_id: string; enabled: boolean } | RuntimeImagePreparingResponse>(
    "PUT", `/projects/${projectId}/runtime-images/${imageId}`, { enabled },
  ),
  patchRuntimeImageVisibility: (imageId: string, visibleProjectIds: string[]) =>
    send<RuntimeImageSummary>("PATCH", `/runtime-images/${imageId}/visibility`, {
      visible_project_ids: visibleProjectIds,
    }),
  /** 平台 API Token 管理（§6.4，与 Provider Credential 分离） */
  tokens: () => get<ApiToken[]>("/tokens"),
  createToken: (t: { name: string; scopes: string[]; project_id?: string | null; expires_in_days?: number }) =>
    send<ApiTokenCreated>("POST", "/tokens", t),
  revokeToken: (id: string) => send<ApiToken>("POST", `/tokens/${id}/revoke`),
  rotateToken: (id: string) => send<ApiTokenCreated>("POST", `/tokens/${id}/rotate`),
  /** Provider Credential（§6.4，与 API Token 分离） */
  credentials: (signal?: AbortSignal) => get<ProviderCredential[]>("/credentials", signal),
  credentialImpact: (id: string) => get<CredentialImpact>(`/credentials/${id}/impact`),
  credentialProviders: (signal?: AbortSignal) => get<ProviderAccountCatalogItemView[]>("/credentials/providers", signal),
  bindableRoleConfigs: () => get<BindableRoleConfig[]>("/role-configs/bindable"),
  /** Provider 绑定列表：仅改 RoleConfig.agent_cli，不整表替换 */
  updateRoleConfigAgentCli: (roleConfigId: string, agent_cli: CurrentAgentCli | null) =>
    send<{ id: string; agent_cli: string; version: number; role_id: string; project_id: string | null }>(
      "PATCH",
      `/role-configs/${roleConfigId}/agent-cli`,
      { agent_cli },
    ),
  /** Provider 绑定列表：仅改 RoleConfig.runtime_image_key；null = 系统底座 */
  updateRoleConfigRuntimeImage: (roleConfigId: string, runtime_image_key: string | null) =>
    send<{ id: string; runtime_image_key: string | null; version: number; role_id: string; project_id: string | null }>(
      "PATCH",
      `/role-configs/${roleConfigId}/runtime-image`,
      { runtime_image_key },
    ),
  createCredential: (c: {
    name: string;
    kind?: string;
    provider: string;
    secret: string;
    project_id?: string | null;
    metadata?: Record<string, unknown>;
    agent_cli?: CurrentAgentCli | null;
    settings_config?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  }) => send<ProviderCredential>("POST", "/credentials", c),
  /** 更新凭据。协议或 CLI 绑定变更遇到未结束任务时返回 409，原任务保留冻结配置。 */
  updateCredential: (
    id: string,
    patch: {
      name?: string;
      provider?: string;
      project_id: string | null;
      metadata?: Record<string, unknown>;
      settings_config?: Record<string, unknown>;
      meta?: Record<string, unknown>;
    },
  ) => send<ProviderCredential>("PATCH", `/credentials/${id}`, patch),
  rotateCredential: (id: string, secret: string) =>
    send<ProviderCredential>("POST", `/credentials/${id}/rotate`, { secret }),
  setCredentialStatus: (id: string, status: "active" | "disabled" | "rotation_required") =>
    send<ProviderCredential>("POST", `/credentials/${id}/status`, { status }),
  deleteCredential: (id: string) =>
    send<{ ok: boolean; id: string; unbound_role_config_count: number; revoked_job_token_count: number }>(
      "DELETE",
      `/credentials/${id}`,
    ),
  testCredential: (id: string) =>
    send<{
      ok: boolean;
      detail: string;
      category?: string;
      fetched_at?: string;
      model_catalog?: string[];
      model_descriptors?: ModelCapabilityDescriptor[];
      gateway_vendor?: "magpie" | "generic";
      gateway_version?: string | null;
    }>("POST", `/credentials/${id}/test`),
  credentialModelsPreview: (input: {
    agent_cli?: CurrentAgentCli | null;
    provider: string;
    secret: string;
    base_url?: string;
    metadata?: Record<string, unknown>;
    settings_config?: Record<string, unknown>;
  }) => send<CredentialModels>("POST", "/credentials/models/preview", input),
  credentialCompatibility: (id: string, agent_cli: string, model?: string | null) => {
    const query = new URLSearchParams({ agent_cli });
    if (model) query.set("model", model);
    return get<{
      credential_id: string;
      provider: string;
      provider_valid: boolean;
      agent_cli: string;
      model: string | null;
      upstream_model: string | null;
      model_source: "role_override" | "credential_settings" | "none";
      compatible: boolean;
      error: string | null;
    }>(`/credentials/${id}/compatibility?${query.toString()}`);
  },
  health: (withStartup = false, signal?: AbortSignal) => get<{
    ok: boolean;
    ready: boolean;
    version: string;
    runtime_images: import("./health-status").WarmupHealth;
    dispatcher: { enabled: boolean; started_at: string | null };
    /** null object means unavailable; null individual limits mean unlimited. */
    concurrency_limits?: Pick<EffectiveRules, "maxGlobalJobs" | "maxJobsPerProject" | "maxConcurrentProvisioning"> | null;
    opensandbox: import("./health-status").HealthOpenSandbox & { error: string | null; checkedAt: string | null };
    ts: number;
  }>(withStartup ? "/health/startup" : "/health", { cache: "no-store", signal }),
  /** API schema 文档（OpenAPI 3 JSON；调度器豁免鉴权） */
  openApi: () => get<Record<string, unknown>>("/openapi.json"),
  /** schema 入口：format=openapi|summary|markdown */
  apiSchema: (format: "openapi" | "summary" | "markdown" = "openapi") =>
    get<Record<string, unknown>>(`/schema?format=${format}`),
};
