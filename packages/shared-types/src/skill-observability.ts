import { z } from "zod";

export const SkillObservabilityReadabilitySchema = z.union([z.boolean(), z.literal("unknown")]);
export type SkillObservabilityReadability = z.infer<typeof SkillObservabilityReadabilitySchema>;

export const SkillObservabilityCountOrUnknownSchema = z.union([
  z.number().int().min(0),
  z.literal("unknown"),
]);
export type SkillObservabilityCountOrUnknown = z.infer<typeof SkillObservabilityCountOrUnknownSchema>;

export const SkillObservabilityQueryStatusSchema = z.enum(["matched", "no_match", "unknown"]);
export type SkillObservabilityQueryStatus = z.infer<typeof SkillObservabilityQueryStatusSchema>;

export const SkillObservabilityPullStatusSchema = z.enum(["server_returned", "denied", "failed", "unknown"]);
export type SkillObservabilityPullStatus = z.infer<typeof SkillObservabilityPullStatusSchema>;

export const SkillObservabilityClientReadEvidenceSchema = z.enum(["confirmed", "unknown"]);
export type SkillObservabilityClientReadEvidence = z.infer<typeof SkillObservabilityClientReadEvidenceSchema>;

export const SkillObservabilityFeedbackStatusSchema = z.enum(["recorded", "unknown"]);
export type SkillObservabilityFeedbackStatus = z.infer<typeof SkillObservabilityFeedbackStatusSchema>;

export const SkillSourceKindSchema = z.enum(["project", "external", "builtin"]);
export type SkillSourceKind = z.infer<typeof SkillSourceKindSchema>;

export const SkillObservabilitySectionSchema = z.enum(["full", "summary", "core", "details"]);
export type SkillObservabilitySection = z.infer<typeof SkillObservabilitySectionSchema>;

export const SkillObservabilityFiltersSchema = z
  .object({
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    version: z.string().trim().min(1).max(128).optional(),
    job_type: z.string().trim().min(1).max(64).optional(),
    section: SkillObservabilitySectionSchema.optional(),
  })
  .strict();
export type SkillObservabilityFilters = z.infer<typeof SkillObservabilityFiltersSchema>;

export const SkillObservabilitySkillCountsSchema = z.object({
  total_count: z.number().int().min(0),
  attention_count: z.number().int().min(0),
  unused_count: z.number().int().min(0),
  pull_errors_count: z.number().int().min(0),
  unhelpful_feedback_count: z.number().int().min(0),
  high_drop_off_count: z.number().int().min(0),
});
export type SkillObservabilitySkillCounts = z.infer<typeof SkillObservabilitySkillCountsSchema>;

export const SkillObservabilityLoadedSectionsSchema = z.object({
  core: z.boolean(),
  skill_items: z.boolean(),
  platform_api: z.boolean(),
});
export type SkillObservabilityLoadedSections = z.infer<typeof SkillObservabilityLoadedSectionsSchema>;

export const SkillObservabilityCatalogScopeSchema = z.object({
  project_skill_count: z.number().int().min(0),
  project_memory_count: z.number().int().min(0),
  external_source_count: z.number().int().min(0),
  external_module_count: z.number().int().min(0),
  snapshot_at: z.string().nullable(),
  live_readable: SkillObservabilityReadabilitySchema,
  global_catalog_empty: SkillObservabilityReadabilitySchema,
});
export type SkillObservabilityCatalogScope = z.infer<typeof SkillObservabilityCatalogScopeSchema>;

export const SkillOptimizationSignalSchema = z.enum([
  "pull_errors",
  "unhelpful_feedback",
  "high_drop_off",
  "evidence_insufficient",
  "healthy",
  "unused_in_catalog",
]);
export type SkillOptimizationSignal = z.infer<typeof SkillOptimizationSignalSchema>;

export const SkillObservabilitySkillItemSchema = z.object({
  selector: z.string(),
  display_name: z.string(),
  source_name: z.string().nullable(),
  source_kind: SkillSourceKindSchema,
  search_hit_count: z.number().int().min(0).nullable(),
  browse_hit_count: z.number().int().min(0).nullable(),
  pull_count: z.number().int().min(0),
  dedup_pull_count: z.number().int().min(0),
  pull_count_source: z.enum(["exact", "dedup"]),
  pulled_jobs: z.number().int().min(0),
  searched_not_pulled_count: z.number().int().min(0).nullable(),
  pull_denied_count: z.number().int().min(0),
  pull_failed_count: z.number().int().min(0),
  adopted_count: z.number().int().min(0),
  feedback_recorded_count: z.number().int().min(0),
  feedback_unhelpful_count: z.number().int().min(0),
  feedback_unrated_count: z.number().int().min(0),
  project_coverage_count: z.number().int().min(0).optional(),
  last_used_at: z.string().nullable(),
  optimization_signal: SkillOptimizationSignalSchema,
});
export type SkillObservabilitySkillItem = z.infer<typeof SkillObservabilitySkillItemSchema>;

export const PlatformApiOperationSummarySchema = z.object({
  operation: z.string(),
  total_calls: z.number().int().min(0),
  ok_calls: z.number().int().min(0),
  denied_calls: z.number().int().min(0),
  error_calls: z.number().int().min(0),
  avg_duration_ms: z.number().int().min(0).nullable(),
  last_called_at: z.string().nullable(),
});
export type PlatformApiOperationSummary = z.infer<typeof PlatformApiOperationSummarySchema>;

export const JobSkillRecordSchema = z.object({
  selector: z.string(),
  source_kind: SkillSourceKindSchema,
  search_hits: z.number().int().min(0),
  pulled: z.boolean(),
  pull_requests: z.number().int().min(0),
  pull_denied: z.number().int().min(0),
  pull_failed: z.number().int().min(0),
  adopted: z.boolean().nullable(),
  feedback_outcome: z.string().nullable(),
  status: z.enum(["adopted", "pulled", "searched_only", "denied", "failed"]),
  last_at: z.string().nullable(),
});
export type JobSkillRecord = z.infer<typeof JobSkillRecordSchema>;

export const JobPlatformApiCallSchema = z.object({
  operation: z.string(),
  status: z.enum(["ok", "denied", "error"]),
  status_code: z.number().int().min(100).max(599).nullable(),
  error_code: z.string().nullable(),
  duration_ms: z.number().int().min(0).nullable(),
  at: z.string(),
});
export type JobPlatformApiCall = z.infer<typeof JobPlatformApiCallSchema>;

export const SkillObservabilityFunnelSchema = z.object({
  authorized_jobs: z.number().int().min(0),
  discovered_jobs: z.number().int().min(0).nullable(),
  searched_jobs: z.number().int().min(0).nullable(),
  browsed_jobs: z.number().int().min(0).nullable(),
  pulled_jobs: z.number().int().min(0),
  feedback_jobs: z.number().int().min(0),
  adopted_jobs: z.number().int().min(0),
  unhelpful_jobs: z.number().int().min(0),
});
export type SkillObservabilityFunnel = z.infer<typeof SkillObservabilityFunnelSchema>;

export const SkillObservabilityJobCountsSchema = z.object({
  total_jobs: z.number().int().min(0),
  authorized_jobs: z.number().int().min(0),
  observed_group_jobs: z.number().int().min(0),
  observed_group_pulled_jobs: z.number().int().min(0),
  business_skill_pulled_jobs: z.number().int().min(0),
  observed_group_pull_rate: z.number().min(0).max(1).nullable(),
  archive_covered_jobs: z.number().int().min(0),
  archive_missing_jobs: z.number().int().min(0),
  archive_coverage_rate: z.number().min(0).max(1).nullable(),
});
export type SkillObservabilityJobCounts = z.infer<typeof SkillObservabilityJobCountsSchema>;

export const SkillObservabilityUsageCountsSchema = z.object({
  business_skill_dedup_records: z.number().int().min(0),
  business_skill_request_count: z.number().int().min(0).nullable(),
  business_skill_request_count_status: z.enum(["exact", "unknown"]),
  project_memory_records: z.number().int().min(0),
  builtin_instruction_reads: SkillObservabilityCountOrUnknownSchema,
  business_skill_feedback_recorded: z.number().int().min(0),
  business_skill_feedback_unknown: z.number().int().min(0),
  business_skill_adopted_confirmed: z.number().int().min(0),
});
export type SkillObservabilityUsageCounts = z.infer<typeof SkillObservabilityUsageCountsSchema>;

export const SkillObservabilityStageBreakdownSchema = z.object({
  server_recorded_jobs: z.number().int().min(0),
  authorized_without_usage_jobs: z.number().int().min(0),
  evidence_insufficient_jobs: z.number().int().min(0),
  query_no_match_jobs: SkillObservabilityCountOrUnknownSchema,
  pull_denied_jobs: SkillObservabilityCountOrUnknownSchema,
  pull_failed_jobs: SkillObservabilityCountOrUnknownSchema,
  client_read_confirmed_jobs: SkillObservabilityCountOrUnknownSchema,
  client_read_unknown_jobs: z.number().int().min(0),
});
export type SkillObservabilityStageBreakdown = z.infer<typeof SkillObservabilityStageBreakdownSchema>;

export const SkillObservabilityFilterStateSchema = z.object({
  since: z.string().nullable(),
  until: z.string().nullable(),
  version: z.string().nullable(),
  job_type: z.string().nullable(),
});

export const SkillObservabilitySummarySchema = z.object({
  project_id: z.string().uuid(),
  sampling_snapshot_at: z.string(),
  filters: SkillObservabilityFilterStateSchema,
  catalog_scope: SkillObservabilityCatalogScopeSchema,
  job_counts: SkillObservabilityJobCountsSchema,
  usage_counts: SkillObservabilityUsageCountsSchema,
  stage_breakdown: SkillObservabilityStageBreakdownSchema,
  funnel: SkillObservabilityFunnelSchema,
  skill_counts: SkillObservabilitySkillCountsSchema.optional(),
  loaded_sections: SkillObservabilityLoadedSectionsSchema.optional(),
  skill_items: z.array(SkillObservabilitySkillItemSchema).default([]),
  platform_api_summary: z.array(PlatformApiOperationSummarySchema).default([]),
  data_notes: z.array(z.string()),
});
export type SkillObservabilitySummary = z.infer<typeof SkillObservabilitySummarySchema>;

export const SkillObservabilityPullRateBucketsSchema = z.object({
  high: z.number().int().min(0),
  medium: z.number().int().min(0),
  low: z.number().int().min(0),
  zero: z.number().int().min(0),
});
export type SkillObservabilityPullRateBuckets = z.infer<typeof SkillObservabilityPullRateBucketsSchema>;

export const SkillObservabilityProjectSummarySchema = z.object({
  project_id: z.string().uuid(),
  project_name: z.string(),
  authorized_jobs: z.number().int().min(0),
  observed_group_jobs: z.number().int().min(0),
  observed_group_pulled_jobs: z.number().int().min(0),
  observed_group_pull_rate: z.number().min(0).max(1).nullable(),
  unpulled_authorized_jobs: z.number().int().min(0),
  business_skill_dedup_records: z.number().int().min(0),
  adopted_jobs: z.number().int().min(0),
  unhelpful_count: z.number().int().min(0),
  pull_error_count: z.number().int().min(0),
  pulled_skill_count: z.number().int().min(0),
  catalog_skill_count: z.number().int().min(0),
});
export type SkillObservabilityProjectSummary = z.infer<typeof SkillObservabilityProjectSummarySchema>;

export const GlobalSkillObservabilitySummarySchema = z.object({
  scope: z.literal("global"),
  sampling_snapshot_at: z.string(),
  filters: SkillObservabilityFilterStateSchema,
  catalog_scope: SkillObservabilityCatalogScopeSchema,
  job_counts: SkillObservabilityJobCountsSchema,
  usage_counts: SkillObservabilityUsageCountsSchema,
  stage_breakdown: SkillObservabilityStageBreakdownSchema,
  funnel: SkillObservabilityFunnelSchema,
  skill_counts: SkillObservabilitySkillCountsSchema.optional(),
  loaded_sections: SkillObservabilityLoadedSectionsSchema.optional(),
  project_scope_summary: z.object({
    total_projects: z.number().int().min(0),
    active_projects: z.number().int().min(0),
    pulled_projects: z.number().int().min(0),
    pull_rate_buckets: SkillObservabilityPullRateBucketsSchema,
  }),
  project_summaries: z.array(SkillObservabilityProjectSummarySchema).default([]),
  skill_items: z.array(SkillObservabilitySkillItemSchema).default([]),
  platform_api_summary: z.array(PlatformApiOperationSummarySchema).default([]),
  data_notes: z.array(z.string()),
});
export type GlobalSkillObservabilitySummary = z.infer<typeof GlobalSkillObservabilitySummarySchema>;

export const SkillObservabilityDetailsSummarySchema = z.object({
  scope: z.enum(["global", "project"]),
  project_id: z.string().uuid().optional(),
  sampling_snapshot_at: z.string(),
  filters: SkillObservabilityFilterStateSchema,
  loaded_sections: SkillObservabilityLoadedSectionsSchema,
  platform_api_summary: z.array(PlatformApiOperationSummarySchema).default([]),
  data_notes: z.array(z.string()).default([]),
});
export type SkillObservabilityDetailsSummary = z.infer<typeof SkillObservabilityDetailsSummarySchema>;

export const JobSkillObservabilitySummarySchema = z.object({
  authorized: z.boolean(),
  catalog_scope: z.object({
    project_skill_count: z.number().int().min(0),
    project_memory_count: z.number().int().min(0),
    external_source_count: z.number().int().min(0),
    external_module_count: z.number().int().min(0),
    snapshot_at: z.string().nullable(),
    live_readable: SkillObservabilityReadabilitySchema,
  }),
  query_status: SkillObservabilityQueryStatusSchema,
  pull_status: SkillObservabilityPullStatusSchema,
  client_read_evidence: SkillObservabilityClientReadEvidenceSchema,
  feedback_status: SkillObservabilityFeedbackStatusSchema,
  archive_present: z.boolean(),
  business_skill_dedup_records: z.number().int().min(0),
  business_skill_request_count: z.number().int().min(0).nullable(),
  business_skill_request_count_status: z.enum(["exact", "unknown"]),
  project_memory_records: z.number().int().min(0),
  builtin_instruction_reads: SkillObservabilityCountOrUnknownSchema,
  evidence_label: z.string(),
  adoption_label: z.enum(["已确认采用", "未知"]),
  skill_records: z.array(JobSkillRecordSchema).default([]),
  platform_api_calls: z.array(JobPlatformApiCallSchema).default([]),
  platform_api_summary: z.array(PlatformApiOperationSummarySchema).default([]),
  data_notes: z.array(z.string()).optional(),
});
export type JobSkillObservabilitySummary = z.infer<typeof JobSkillObservabilitySummarySchema>;
