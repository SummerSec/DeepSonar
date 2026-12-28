import { z } from "zod";

/**
 * #1957 镜像工具资产观测、Agent 工具需求提报与人工审议共享契约。
 * 任何反馈数量或审议状态都不会自动安装、删除或修改镜像、授权或运行中任务。
 */

export const SUBMIT_RUNTIME_TOOL_REQUEST_OPERATION = "submit_runtime_tool_request" as const;

export const RuntimeToolKindSchema = z.enum([
  "cli",
  "python_package",
  "script",
  "security_tool",
  "other",
]);
export type RuntimeToolKind = z.infer<typeof RuntimeToolKindSchema>;

export const RuntimeToolRequestStatusSchema = z.enum([
  "open",
  "under_review",
  "planned",
  "implemented",
  "rejected",
  "merged",
]);
export type RuntimeToolRequestStatus = z.infer<typeof RuntimeToolRequestStatusSchema>;

export const RuntimeToolObservationStatusSchema = z.enum([
  "observed_used",
  "no_direct_usage_observed",
  "partial_no_usage_observed",
  "uncollected",
  "no_runs",
]);
export type RuntimeToolObservationStatus = z.infer<typeof RuntimeToolObservationStatusSchema>;

export const RUNTIME_IMAGE_KEY_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;

/**
 * 规范化工具需求键：去首尾空白、转小写、去掉控制字符，并将空白/下划线折叠为连字符。
 * 若结果为空串，调用方必须拒绝该请求（fail closed）。
 */
export function normalizeRuntimeToolRequestKey(raw: string): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length <= 128 ? cleaned : cleaned.slice(0, 128).replace(/-+$/g, "");
}

/** Agent 经 Control API 提交的非阻塞镜像工具需求载荷。 */
export const SubmitRuntimeToolRequestPayload = z.object({
  tool_name: z.string().trim().min(1).max(128),
  tool_kind: RuntimeToolKindSchema.default("cli"),
  target_image_key: z.string().trim().regex(RUNTIME_IMAGE_KEY_PATTERN).optional(),
  reason: z.string().trim().min(4).max(500),
  suggested_source: z.string().trim().min(1).max(256).optional(),
}).strict();
export type SubmitRuntimeToolRequestPayload = z.infer<typeof SubmitRuntimeToolRequestPayload>;

/** 管理端人工提交工具需求载荷。 */
export const CreateHumanToolRequestBody = z.object({
  target_image_key: z.string().trim().regex(RUNTIME_IMAGE_KEY_PATTERN),
  tool_name: z.string().trim().min(1).max(128),
  tool_kind: RuntimeToolKindSchema.default("cli"),
  reason: z.string().trim().min(4).max(500),
  suggested_source: z.string().trim().min(1).max(256).optional(),
}).strict();
export type CreateHumanToolRequestBody = z.infer<typeof CreateHumanToolRequestBody>;

/** 管理端维护者认同（点赞）工具需求载荷。 */
export const SupportToolRequestBody = z.object({
  reason: z.string().trim().min(1).max(500).optional(),
  suggested_source: z.string().trim().min(1).max(256).optional(),
}).strict();
export type SupportToolRequestBody = z.infer<typeof SupportToolRequestBody>;

/** 管理端人工审议载荷（仅记录决定，不修改任何镜像、角色或运行中任务）。 */
export const ReviewToolRequestBody = z.object({
  status: z.enum(["open", "under_review", "planned", "implemented", "rejected", "merged"]),
  decision_reason: z.string().trim().min(1).max(1000).optional(),
  resolved_in_version: z.string().trim().min(1).max(100).optional(),
  merged_into_id: z.string().uuid().optional(),
}).strict();
export type ReviewToolRequestBody = z.infer<typeof ReviewToolRequestBody>;

export interface RuntimeImageToolObservationEntry {
  runtime_image_id: string;
  image_key: string;
  image_name: string;
  official: boolean;
  runtime_image_version_id: string;
  version: string;
  is_current_latest_trusted: boolean;
  trust_status: string;
  tools_manifest_sha256: string | null;
  tool_name: string;
  tool_version: string;
  source: string | null;
  capabilities: string[];
  observation_status: RuntimeToolObservationStatus;
  /** 当 observation_status 为 uncollected 或 no_runs 时必须为 null，严禁用 0 代替未知。 */
  invocation_count: number | null;
  used_jobs: number | null;
  used_projects: number | null;
  total_jobs_on_version: number;
  observed_jobs_on_version: number;
  uncollected_jobs_on_version: number;
  last_observed_at: string | null;
}

export interface RuntimeImageVersionObservationSummary {
  runtime_image_id: string;
  image_key: string;
  image_name: string;
  official: boolean;
  runtime_image_version_id: string;
  version: string;
  is_current_latest_trusted: boolean;
  trust_status: string;
  tools_manifest_sha256: string | null;
  tool_count: number;
  total_jobs: number;
  observed_jobs: number;
  uncollected_jobs: number;
  coverage_ratio: number | null;
}

export interface RuntimeImageToolsObservabilityResponse {
  scope: "global" | "project";
  project_id: string | null;
  generated_at: string;
  summary: {
    version_count: number;
    tool_entry_count: number;
    observed_used_count: number;
    no_direct_usage_observed_count: number;
    partial_no_usage_observed_count: number;
    uncollected_count: number;
    no_runs_count: number;
    total_jobs: number;
    observed_jobs: number;
    coverage_ratio: number | null;
  };
  versions: RuntimeImageVersionObservationSummary[];
  items: RuntimeImageToolObservationEntry[];
  data_notes: string[];
}

export interface RuntimeImageToolRequestReasonEntry {
  voter_kind: "agent" | "human";
  project_id: string | null;
  job_id: string | null;
  actor_id: string | null;
  reason: string;
  suggested_source: string | null;
  created_at: string;
}

export interface RuntimeImageToolRequestItem {
  id: string;
  target_image_key: string;
  target_image_name: string | null;
  tool_name: string;
  normalized_tool_key: string;
  tool_kind: RuntimeToolKind;
  suggested_source: string | null;
  status: RuntimeToolRequestStatus;
  decision_reason: string | null;
  resolved_in_version: string | null;
  merged_into_id: string | null;
  merged_children_count: number;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_by_kind: "agent" | "human";
  created_at: string;
  updated_at: string;
  support_job_count: number;
  support_project_count: number;
  human_support_count: number;
  total_support_count: number;
  current_actor_supported: boolean;
  recent_reasons: RuntimeImageToolRequestReasonEntry[];
  reasons_truncated: boolean;
}

export interface RuntimeImageToolRequestsResponse {
  scope: "global" | "project";
  project_id: string | null;
  generated_at: string;
  summary: {
    total_count: number;
    open_count: number;
    under_review_count: number;
    planned_count: number;
    implemented_count: number;
    rejected_count: number;
  };
  items: RuntimeImageToolRequestItem[];
  data_notes: string[];
}
