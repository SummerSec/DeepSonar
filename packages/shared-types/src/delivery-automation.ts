/**
 * Shared types for strictly read-only delivery baseline summaries (#1689 Phase 2).
 * Manual trigger rule contracts were retired in favor of ADR-0034 project goal autopilot.
 */

export const DELIVERY_BASELINE_STATUSES = [
  "matched",
  "version_mismatch",
  "object_mismatch",
  "unverified_missing_version",
  "unverified_missing_baseline",
] as const;
export type DeliveryBaselineStatus = typeof DELIVERY_BASELINE_STATUSES[number];

export const DELIVERY_VERDICTS = [
  "accepted",
  "insufficient_evidence",
  "not_satisfied",
  "needs_human",
  "in_progress",
] as const;
export type DeliveryVerdict = typeof DELIVERY_VERDICTS[number];

export interface DeliveryCitationEvidence {
  source: "report_citation" | "job_shared_asset";
  asset_id: string | null;
  logical_key: string | null;
  version: number | null;
  version_label: string | null;
  source_id: string;
  job_id: string | null;
  created_at: string | null;
}

export interface DeliverySummaryItem {
  canvas_id: string;
  project_id: string;
  project_name: string;
  title: string;
  canvas_status: string;
  created_at: string;
  delivery_batch: string | null;
  check_item_key: string | null;
  expected_baseline: {
    declared: boolean;
    target_asset_id: string | null;
    object_key: string | null;
    target_version: string | null;
    source: "task_contract_delivery" | "task_contract_baseline" | "none";
  };
  /** Self-declared baseline from task.result proposal; informational only and never used to satisfy baseline_status. */
  declared_baseline: string | null;
  /** Asset bindings from failed/running/unrelated jobs on the same canvas; background context only, never used for matching. */
  context_asset_bindings: DeliveryCitationEvidence[];
  actual_citation: {
    asset_id: string | null;
    logical_key: string | null;
    version: number | null;
    version_label: string | null;
    source: DeliveryCitationEvidence["source"] | null;
    source_id: string | null;
    citations: DeliveryCitationEvidence[];
  };
  catalog_latest: {
    asset_id: string | null;
    logical_key: string | null;
    current_version: number | null;
    newer_than_expected: boolean;
  };
  baseline_status: DeliveryBaselineStatus;
  baseline_reason: string;
  delivery_verdict: DeliveryVerdict;
  verdict_reason: string;
  verdict_sources: Array<{
    kind: "goal_review" | "task_result" | "finding_verify" | "human_wait" | "job_state";
    id: string;
    label: string;
    status: string;
  }>;
  period_compliant: boolean;
  needs_human_reason: string | null;
  latest_job_id: string | null;
  latest_job_status: string | null;
  automation_origin: {
    rule_id: string | null;
    receipt_id: string | null;
    trigger_kind: string | null;
  } | null;
}

export interface SharedBlockerTaskRef {
  canvas_id: string;
  project_id: string;
  project_name: string;
  title: string;
  job_id: string | null;
  job_status: string | null;
  detail: string;
  updated_at: string | null;
}

export interface SharedPlatformBlockerGroup {
  cause_code: string;
  cause_label: string;
  platform_status: "active" | "recovered";
  platform_evidence: string[];
  affected_total: number;
  still_blocked_count: number;
  resumed_count: number;
  still_blocked_tasks: SharedBlockerTaskRef[];
  resumed_tasks: SharedBlockerTaskRef[];
}

export interface DeliverySummarySourceAccess {
  assets_readable: boolean;
  findings_readable: boolean;
  platform_ops_readable: boolean;
}

export interface DeliverySummaryResponse {
  generated_at: string;
  scope: {
    mode: "project" | "global";
    project_id: string | null;
    delivery_batch: string | null;
  };
  source_access: DeliverySummarySourceAccess;
  counts: {
    total_tasks: number;
    period_compliant: number;
    baseline_matched: number;
    baseline_version_mismatch: number;
    baseline_object_mismatch: number;
    baseline_unverified_missing_version: number;
    baseline_unverified_missing_baseline: number;
    verdict_accepted: number;
    verdict_insufficient_evidence: number;
    verdict_not_satisfied: number;
    verdict_needs_human: number;
    verdict_in_progress: number;
    shared_blocker_still_blocked_tasks: number;
  };
  available_batches: string[];
  shared_blockers: SharedPlatformBlockerGroup[];
  items: DeliverySummaryItem[];
  truncated: boolean;
}
