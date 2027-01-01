import { authFetch } from "./auth-session";
import { extractJsonErrorDetail, parseValidatedJson, readOptionalJsonRecord } from "./api-response-guard";

export type KnowledgeListSort =
  | "helpful"
  | "updated"
  | "human_up"
  | "human_down"
  | "adoptions"
  | "hits"
  | "reads"
  | "inapplicable"
  | "failure"
  | "unrated";
export type KnowledgeListOrder = "desc" | "asc";
export const DEFAULT_KNOWLEDGE_LIST_SORT: KnowledgeListSort = "helpful";
export const DEFAULT_KNOWLEDGE_LIST_ORDER: KnowledgeListOrder = "desc";
export type KnowledgeHumanVote = "up" | "down";

export interface KnowledgeHumanReviewSummary {
  up: number;
  down: number;
  comment_count: number;
  my_vote: KnowledgeHumanVote | null;
  my_comment: string | null;
}

export interface KnowledgeHumanReviewItem {
  id: string;
  actor_name: string;
  vote: KnowledgeHumanVote;
  comment: string | null;
  is_mine: boolean;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeHumanReviewPage {
  summary: KnowledgeHumanReviewSummary;
  items: KnowledgeHumanReviewItem[];
  next_offset: number | null;
}

/** #1321：每版本的只读使用统计；统计失败时 available=false 且各项为 null（不是零）。 */
export interface KnowledgeUsage {
  available: boolean;
  reads: number | null;
  adoptions: number | null;
  /** #1321：该精确版本的搜索命中次数；命中不是阅读也不是采纳，统计不可用时为 null。 */
  hits?: number | null;
}

export interface KnowledgeFeedbackCounts {
  total: number;
  success: number;
  failure: number;
  inapplicable: number;
  unrated: number;
}

export type KnowledgeFeedbackOutcome = "success" | "failure" | "inapplicable" | "unrated";

export interface KnowledgeFeedbackItem {
  id: string;
  created_at: string;
  outcome: "success" | "failure" | "inapplicable" | null;
  reason: string | null;
  job_id: string | null;
}

export interface KnowledgeFeedbackPage {
  counts: KnowledgeFeedbackCounts;
  items?: KnowledgeFeedbackItem[];
  next_offset?: number | null;
}

export interface KnowledgeEligibility {
  negative_distinct_tasks: number;
  confirmed_negative_distinct_tasks: number;
  last_success_feedback_at: string | null;
  idle_status: "elapsed" | "not_elapsed" | "unproven";
  idle_days: number | null;
  idle_basis: "provisional" | "confirmed";
}

export interface KnowledgeRetirementProtection {
  status: string;
  retired_reason: string | null;
  grace: {
    retired_at: string;
    grace_days: number;
    grace_until: string;
    in_grace_period: boolean;
  } | null;
  restorable: boolean;
  restore_block_reason: string | null;
}

export interface KnowledgeItem {
  id: string;
  project_id: string;
  kind: "memory" | "skill";
  logical_key: string;
  title: string;
  keywords_json: string[];
  status: string;
  active_version_id: string | null;
  version: number | null;
  content_sha256: string | null;
  generation: number;
  updated_at: string;
  /** 当前生效版本的一句话短文（服务端截断），没有正文或非 memory 时为 null。 */
  summary?: string | null;
  /** 按本条当前版本聚合的评价计数；没有记录时各计数为 0。 */
  feedback?: KnowledgeFeedbackCounts;
  /** 本条当前版本的读取/确认采纳/搜索命中计数。 */
  usage?: KnowledgeUsage | null;
  /** 活跃版本的只读淘汰风险统计。 */
  eligibility?: KnowledgeEligibility | null;
  /** 条目人工点赞/踩/评语摘要（与 Agent 使用反馈与自动淘汰隔离）。 */
  human_reviews?: KnowledgeHumanReviewSummary | null;
}

export interface GlobalKnowledgeItem extends KnowledgeItem {
  project_name: string;
}

export type TaskKnowledgeItem = {
  id: string;
  project_id: string;
  project_name: string;
  canvas_id: string;
  kind: "memory" | "skill";
  logical_key: string;
  pinned_version_id: string;
  pinned_version: number;
  pinned_content_sha256: string;
  pinned_created_at: string;
  pinned_revoked_at: string | null;
  current_title: string | null;
  current_status: string | null;
  current_active_version_id: string | null;
  current_version: number | null;
  generation: number | null;
  updated_at: string | null;
  relations: Array<"created" | "revised" | "used">;
  adopted: boolean;
  linked_at: string;
} & (
  | { pinned_content_missing: false; title: string; pinned_title: string; pinned_summary: string | null }
  | { pinned_content_missing: true; title: null; pinned_title: null; pinned_summary: null }
);

export interface KnowledgeVersion {
  id: string;
  version: number;
  content_sha256: string;
  /** 人工维护的版本没有 Job/Attempt，这里两列为 null。 */
  creator_job_id: string | null;
  creator_attempt_id?: string | null;
  created_by_type?: "job" | "human";
  created_by?: string | null;
  /** 可选的人工修订原因，与这一版一起保存。 */
  revision_reason?: string | null;
  sources_json: Array<{ kind: string; ref: string; content_hash: string }>;
  revoked_at: string | null;
  revoked_reason: string | null;
  created_at: string;
  /** 该版本的读取/确认采纳/搜索命中计数（历史版本各自计数）。 */
  usage?: KnowledgeUsage | null;
}

export interface KnowledgeGrant {
  id: string;
  grantee_project_id: string;
  version_id: string;
  revoked_at: string | null;
  created_at: string;
}

export interface KnowledgeDetail extends KnowledgeItem {
  retired_reason?: string | null;
  retirement?: KnowledgeRetirementProtection | null;
  versions: KnowledgeVersion[];
  versions_next_offset: number | null;
  proposals: Array<{ id: string; action: string; state: string; revision: number; reason: string; created_at: string }>;
  evaluations: Array<{ id: string; kind: string; result_json: Record<string, unknown>; created_at: string }>;
  usages: Array<{ id: string; job_id: string; selector: string; feedback_json: Record<string, unknown> | null; created_at: string }>;
}

export interface KnowledgeVersionDetail extends KnowledgeVersion {
  human_access?: { search_hits: number; reads: number } | null;
  item: { id: string; kind: string; title: string | null; logical_key: string };
  candidate: { kind: "memory" | "skill"; content?: string; files?: Record<string, string> };
}

type Page<T> = { items: T[]; next_offset: number | null };

export type KnowledgeCloseoutStatus = "suggestions_available" | "no_new" | "not_submitted" | "restricted";

export interface KnowledgeCloseoutEvaluation {
  work_ref: string;
  status: "queued" | "running" | "passed" | "failed" | "blocked" | "cancelled";
  reason?: string;
}

export interface KnowledgeCloseoutSuggestion {
  candidate_ref: string;
  evaluation?: KnowledgeCloseoutEvaluation;
  kind: "memory" | "skill";
  title: string;
  scope: string;
  content: string;
  evidence_refs: Array<{ kind: "fact" | "evidence"; ref: string }>;
  target?: { item_ref: string; version_ref: string };
}

export interface KnowledgeCloseout {
  status: KnowledgeCloseoutStatus;
  can_evaluate?: boolean;
  evaluation_source_unavailable?: boolean;
  items?: KnowledgeCloseoutSuggestion[];
  next_offset: number | null;
}

export interface KnowledgeActivityWork {
  id: string;
  state: string;
  stage: string;
  reason: string | null;
  job_count: number;
  run_seconds: number;
  active_job_id: string | null;
  canvas_id: string | null;
  created_at: string;
  updated_at: string;
  latest_proposal_state?: string | null;
  source_count: number;
}

export interface KnowledgeActivity extends Page<KnowledgeActivityWork> {
  summary: {
    registered_sources: number;
    collected_sources: number;
    skipped_sources: number;
    pending_sources: number;
    active_memory: number;
    active_skills: number;
    draft_items: number;
    completed_work: number;
    blocked_work: number;
    usage_count: number;
    feedback_count: number;
    successful_feedback: number;
  };
  skipped_sources: Array<{ job_id: string; reason: string; at: string }>;
}

async function request<T>(path: string, method = "GET", body?: unknown, readOptions?: Pick<RequestInit, "cache" | "signal">): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await authFetch(path, { ...readOptions, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) {
    const { errorCode, message } = extractJsonErrorDetail(await readOptionalJsonRecord(response));
    throw Object.assign(new Error(errorCode ?? message ?? `HTTP ${response.status}`), { status: response.status });
  }
  return parseValidatedJson<T>(response, path);
}

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/knowledge`;

export type SkillObservabilityReadability = boolean | "unknown";
export type SkillObservabilityCountOrUnknown = number | "unknown";
export type SkillObservabilitySection = "full" | "summary" | "core" | "details";

export interface SkillObservabilitySkillCounts {
  total_count: number;
  attention_count: number;
  unused_count: number;
  pull_errors_count: number;
  unhelpful_feedback_count: number;
  high_drop_off_count: number;
}

export interface SkillObservabilityLoadedSections {
  core: boolean;
  skill_items: boolean;
  platform_api: boolean;
}

export interface SkillObservabilityQuery {
  since?: string;
  until?: string;
  version?: string;
  job_type?: string;
  section?: SkillObservabilitySection;
}

export type SkillSourceKind = "project" | "external" | "builtin";

export type SkillOptimizationSignal =
  | "pull_errors"
  | "unhelpful_feedback"
  | "high_drop_off"
  | "evidence_insufficient"
  | "healthy"
  | "unused_in_catalog";

export interface SkillObservabilitySkillItem {
  selector: string;
  display_name?: string;
  source_name?: string | null;
  source_kind: SkillSourceKind;
  search_hit_count: number | null;
  browse_hit_count?: number | null;
  pull_count: number;
  dedup_pull_count?: number;
  pull_count_source: "exact" | "dedup";
  pulled_jobs: number;
  searched_not_pulled_count: number | null;
  pull_denied_count: number;
  pull_failed_count: number;
  adopted_count: number;
  feedback_recorded_count: number;
  feedback_unhelpful_count: number;
  feedback_unrated_count?: number;
  project_coverage_count?: number;
  last_used_at: string | null;
  optimization_signal: SkillOptimizationSignal;
}

export interface SkillObservabilityFunnel {
  authorized_jobs: number;
  discovered_jobs: number | null;
  searched_jobs: number | null;
  browsed_jobs: number | null;
  pulled_jobs: number;
  feedback_jobs: number;
  adopted_jobs: number;
  unhelpful_jobs: number;
}

export interface SkillObservabilityPullRateBuckets {
  high: number;
  medium: number;
  low: number;
  zero: number;
}

export interface SkillObservabilityProjectSummary {
  project_id: string;
  project_name: string;
  authorized_jobs: number;
  observed_group_jobs: number;
  observed_group_pulled_jobs: number;
  observed_group_pull_rate: number | null;
  unpulled_authorized_jobs: number;
  business_skill_dedup_records: number;
  adopted_jobs: number;
  unhelpful_count: number;
  pull_error_count: number;
  pulled_skill_count: number;
  catalog_skill_count: number;
}

export interface PlatformApiOperationSummary {
  operation: string;
  total_calls: number;
  ok_calls: number;
  denied_calls: number;
  error_calls: number;
  avg_duration_ms: number | null;
  last_called_at: string | null;
}

export interface JobSkillRecord {
  selector: string;
  source_kind: SkillSourceKind;
  search_hits: number;
  pulled: boolean;
  pull_requests: number;
  pull_denied: number;
  pull_failed: number;
  adopted: boolean | null;
  feedback_outcome: string | null;
  status: "adopted" | "pulled" | "searched_only" | "denied" | "failed";
  last_at: string | null;
}

export interface JobPlatformApiCall {
  operation: string;
  status: "ok" | "denied" | "error";
  status_code: number | null;
  error_code: string | null;
  duration_ms: number | null;
  at: string;
}

export interface SkillObservabilitySummary {
  project_id: string;
  sampling_snapshot_at: string;
  filters: {
    since: string | null;
    until: string | null;
    version: string | null;
    job_type: string | null;
  };
  catalog_scope: {
    project_skill_count: number;
    project_memory_count: number;
    external_source_count: number;
    external_module_count: number;
    snapshot_at: string | null;
    live_readable: SkillObservabilityReadability;
    global_catalog_empty: SkillObservabilityReadability;
  };
  job_counts: {
    total_jobs: number;
    authorized_jobs: number;
    observed_group_jobs: number;
    observed_group_pulled_jobs: number;
    business_skill_pulled_jobs: number;
    observed_group_pull_rate: number | null;
    archive_covered_jobs: number;
    archive_missing_jobs: number;
    archive_coverage_rate: number | null;
  };
  usage_counts: {
    business_skill_dedup_records: number;
    business_skill_request_count: number | null;
    business_skill_request_count_status: "exact" | "unknown";
    project_memory_records: number;
    builtin_instruction_reads: SkillObservabilityCountOrUnknown;
    business_skill_feedback_recorded: number;
    business_skill_feedback_unknown: number;
    business_skill_adopted_confirmed: number;
  };
  stage_breakdown: {
    server_recorded_jobs: number;
    authorized_without_usage_jobs: number;
    evidence_insufficient_jobs: number;
    query_no_match_jobs: SkillObservabilityCountOrUnknown;
    pull_denied_jobs: SkillObservabilityCountOrUnknown;
    pull_failed_jobs: SkillObservabilityCountOrUnknown;
    client_read_confirmed_jobs: SkillObservabilityCountOrUnknown;
    client_read_unknown_jobs: number;
  };
  funnel?: SkillObservabilityFunnel;
  skill_counts?: SkillObservabilitySkillCounts;
  loaded_sections?: SkillObservabilityLoadedSections;
  skill_items?: SkillObservabilitySkillItem[];
  platform_api_summary?: PlatformApiOperationSummary[];
  data_notes: string[];
}

export interface SkillObservabilityDetailsSummary {
  scope: "global" | "project";
  project_id?: string;
  sampling_snapshot_at: string;
  filters: SkillObservabilitySummary["filters"];
  loaded_sections: SkillObservabilityLoadedSections;
  platform_api_summary: PlatformApiOperationSummary[];
  data_notes?: string[];
}

export interface GlobalSkillObservabilitySummary extends Omit<SkillObservabilitySummary, "project_id"> {
  scope: "global";
  funnel: SkillObservabilityFunnel;
  project_scope_summary: {
    total_projects: number;
    active_projects: number;
    pulled_projects: number;
    pull_rate_buckets: SkillObservabilityPullRateBuckets;
  };
  project_summaries: SkillObservabilityProjectSummary[];
}

export interface JobSkillObservabilitySummary {
  authorized: boolean;
  catalog_scope: {
    project_skill_count: number;
    project_memory_count: number;
    external_source_count: number;
    external_module_count: number;
    snapshot_at: string | null;
    live_readable: SkillObservabilityReadability;
  };
  query_status: "matched" | "no_match" | "unknown";
  pull_status: "server_returned" | "denied" | "failed" | "unknown";
  client_read_evidence: "confirmed" | "unknown";
  feedback_status: "recorded" | "unknown";
  archive_present: boolean;
  business_skill_dedup_records: number;
  business_skill_request_count: number | null;
  business_skill_request_count_status: "exact" | "unknown";
  project_memory_records: number;
  builtin_instruction_reads: SkillObservabilityCountOrUnknown;
  evidence_label: string;
  adoption_label: "已确认采用" | "未知";
  skill_records?: JobSkillRecord[];
  platform_api_calls?: JobPlatformApiCall[];
  platform_api_summary?: PlatformApiOperationSummary[];
  data_notes?: string[];
}

export class SkillObservabilityHttpError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | null,
    message: string,
  ) {
    super(message);
    this.name = "SkillObservabilityHttpError";
  }
}

function buildSkillObservabilitySearch(query: SkillObservabilityQuery): string {
  const params = new URLSearchParams();
  if (query.since) params.set("since", query.since);
  if (query.until) params.set("until", query.until);
  if (query.version) params.set("version", query.version);
  if (query.job_type) params.set("job_type", query.job_type);
  if (query.section) params.set("section", query.section);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

async function fetchSkillObservability<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await authFetch(path, { method: "GET", cache: "no-store", signal });
  if (!response.ok) {
    const { errorCode, message } = extractJsonErrorDetail(await readOptionalJsonRecord(response));
    throw new SkillObservabilityHttpError(
      response.status,
      errorCode,
      message ?? errorCode ?? `HTTP ${response.status}`,
    );
  }
  return parseValidatedJson<T>(response, path);
}

export const projectKnowledgeApi = {
  skillObservability: (
    projectId: string,
    query: SkillObservabilityQuery = {},
    signal?: AbortSignal,
  ): Promise<SkillObservabilitySummary> => {
    const path = `/projects/${encodeURIComponent(projectId)}/skill-observability${buildSkillObservabilitySearch(query)}`;
    return fetchSkillObservability<SkillObservabilitySummary>(path, signal);
  },
  globalSkillObservability: (
    query: SkillObservabilityQuery = {},
    signal?: AbortSignal,
  ): Promise<GlobalSkillObservabilitySummary> => {
    const path = `/skill-observability${buildSkillObservabilitySearch(query)}`;
    return fetchSkillObservability<GlobalSkillObservabilitySummary>(path, signal);
  },
  skillObservabilityDetails: (
    projectId: string,
    query: SkillObservabilityQuery = {},
    signal?: AbortSignal,
  ): Promise<SkillObservabilityDetailsSummary> => {
    const path = `/projects/${encodeURIComponent(projectId)}/skill-observability${buildSkillObservabilitySearch({ ...query, section: "details" })}`;
    return fetchSkillObservability<SkillObservabilityDetailsSummary>(path, signal);
  },
  globalSkillObservabilityDetails: (
    query: SkillObservabilityQuery = {},
    signal?: AbortSignal,
  ): Promise<SkillObservabilityDetailsSummary> => {
    const path = `/skill-observability${buildSkillObservabilitySearch({ ...query, section: "details" })}`;
    return fetchSkillObservability<SkillObservabilityDetailsSummary>(path, signal);
  },
  evaluateCloseout: (projectId: string, rootId: string, candidateRef: string) =>
    request<{ work_ref: string }>(`${base(projectId)}/closeout/${encodeURIComponent(rootId)}/evaluate`,
      "POST", { candidate_ref: candidateRef }),
  closeout: (projectId: string, rootId: string, offset: number, signal?: AbortSignal) =>
    request<KnowledgeCloseout>(`${base(projectId)}/closeout/${encodeURIComponent(rootId)}?limit=10&offset=${offset}`,
      "GET", undefined, { cache: "no-store", signal }),
  activity: (projectId: string, input: { limit?: number; offset?: number } = {}) =>
    request<KnowledgeActivity>(`${base(projectId)}/activity?limit=${input.limit ?? 10}&offset=${input.offset ?? 0}`),
  listGlobal: (
    input: {
      project_id?: string;
      kind?: string;
      status?: string;
      query?: string;
      sort?: KnowledgeListSort;
      order?: KnowledgeListOrder;
      offset?: number;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (input.project_id) params.set("project_id", input.project_id);
    if (input.kind) params.set("kind", input.kind);
    if (input.status) params.set("status", input.status);
    if (input.query) params.set("query", input.query);
    if (input.sort) params.set("sort", input.sort);
    if (input.order) params.set("order", input.order);
    params.set("offset", String(input.offset ?? 0));
    params.set("limit", String(input.limit ?? 20));
    return request<Page<GlobalKnowledgeItem>>(`/knowledge?${params}`, "GET", undefined, { signal });
  },
  listCanvas: (
    canvasId: string,
    input: { kind?: string; query?: string; offset?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (input.kind) params.set("kind", input.kind);
    if (input.query) params.set("query", input.query);
    params.set("offset", String(input.offset ?? 0));
    params.set("limit", String(input.limit ?? 20));
    return request<Page<TaskKnowledgeItem> & { search_incomplete?: true }>(`/canvases/${encodeURIComponent(canvasId)}/knowledge?${params}`, "GET", undefined, { signal });
  },
  list: (
    projectId: string,
    input: {
      kind?: string;
      status?: string;
      query?: string;
      sort?: KnowledgeListSort;
      order?: KnowledgeListOrder;
      offset?: number;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (input.kind) params.set("kind", input.kind);
    if (input.status) params.set("status", input.status);
    if (input.query) params.set("query", input.query);
    if (input.sort) params.set("sort", input.sort);
    if (input.order) params.set("order", input.order);
    params.set("offset", String(input.offset ?? 0));
    params.set("limit", String(input.limit ?? 20));
    return request<Page<KnowledgeItem>>(`${base(projectId)}?${params}`, "GET", undefined, { signal });
  },
  detail: (projectId: string, itemId: string, signal?: AbortSignal) =>
    request<KnowledgeDetail>(`${base(projectId)}/${encodeURIComponent(itemId)}`, "GET", undefined, { signal }),
  versions: (projectId: string, itemId: string, offset: number, signal?: AbortSignal) =>
    request<Page<KnowledgeVersion>>(`${base(projectId)}/${encodeURIComponent(itemId)}/versions?offset=${offset}&limit=50`, "GET", undefined, { signal }),
  version: (projectId: string, itemId: string, versionId: string, signal?: AbortSignal) =>
    request<KnowledgeVersionDetail>(`${base(projectId)}/${encodeURIComponent(itemId)}/versions/${encodeURIComponent(versionId)}`, "GET", undefined, { signal }),
  versionFeedback: (
    projectId: string,
    itemId: string,
    versionId: string,
    input: { outcome?: KnowledgeFeedbackOutcome; limit?: number; offset?: number } = {},
  ) => {
    const params = new URLSearchParams();
    params.set("limit", String(input.limit ?? 10));
    if (input.offset) params.set("offset", String(input.offset));
    if (input.outcome) params.set("outcome", input.outcome);
    return request<KnowledgeFeedbackPage>(
      `${base(projectId)}/${encodeURIComponent(itemId)}/versions/${encodeURIComponent(versionId)}/feedback?${params}`);
  },
  grants: (projectId: string, itemId: string, versionId: string) =>
    request<KnowledgeGrant[]>(`${base(projectId)}/${encodeURIComponent(itemId)}/versions/${encodeURIComponent(versionId)}/grants`),
  grant: (projectId: string, itemId: string, versionId: string, granteeProjectId: string) =>
    request<KnowledgeGrant>(`${base(projectId)}/${encodeURIComponent(itemId)}/versions/${encodeURIComponent(versionId)}/grants`, "POST", { grantee_project_id: granteeProjectId }),
  revokeGrant: (projectId: string, grantId: string) =>
    request<KnowledgeGrant>(`${base(projectId)}/grants/${encodeURIComponent(grantId)}/revoke`, "POST"),
  revokeVersion: (projectId: string, itemId: string, versionId: string, reason: string) =>
    request<KnowledgeVersion>(`${base(projectId)}/${encodeURIComponent(itemId)}/versions/${encodeURIComponent(versionId)}/revoke`, "POST", { reason }),
  create: (projectId: string, body: { kind: "memory" | "skill"; logical_key: string; title: string; keywords?: string[]; files?: Record<string, string>; content?: string }) =>
    request<{ item_ref: string; version_ref: string; version: number }>(base(projectId), "POST", body),
  revise: (projectId: string, itemId: string, body: { expected_version: number; title: string; keywords?: string[]; files?: Record<string, string>; content?: string; reason?: string }) =>
    request<{ item_ref: string; version_ref: string; version: number }>(`${base(projectId)}/${encodeURIComponent(itemId)}/versions`, "POST", body),
  archive: (projectId: string, itemId: string) =>
    request<{ item_ref: string; status: string }>(`${base(projectId)}/${encodeURIComponent(itemId)}/archive`, "POST", {}),
  restore: (projectId: string, itemId: string) =>
    request<{ item_ref: string; status: string }>(`${base(projectId)}/${encodeURIComponent(itemId)}/restore`, "POST", {}),
  humanReviews: (
    projectId: string,
    itemId: string,
    input: { limit?: number; offset?: number } = {},
  ) => {
    const params = new URLSearchParams();
    params.set("limit", String(input.limit ?? 20));
    if (input.offset) params.set("offset", String(input.offset));
    return request<KnowledgeHumanReviewPage>(
      `${base(projectId)}/${encodeURIComponent(itemId)}/human-reviews?${params}`,
    );
  },
  upsertHumanReview: (
    projectId: string,
    itemId: string,
    body: { vote: KnowledgeHumanVote; comment?: string | null },
  ) => request<{ summary: KnowledgeHumanReviewSummary; review: KnowledgeHumanReviewItem }>(
    `${base(projectId)}/${encodeURIComponent(itemId)}/human-review`,
    "PUT",
    body,
  ),
  deleteHumanReview: (projectId: string, itemId: string) =>
    request<{ summary: KnowledgeHumanReviewSummary; removed: boolean }>(
      `${base(projectId)}/${encodeURIComponent(itemId)}/human-review`,
      "DELETE",
    ),
  receipts: (projectId: string, jobId: string) =>
    request<Page<{ id: string; operation: string; result_json: Record<string, unknown>; created_at: string }>>(
      `${base(projectId)}/receipts?job_id=${encodeURIComponent(jobId)}`),
};
