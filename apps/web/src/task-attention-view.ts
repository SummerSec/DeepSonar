import type { CanvasSummary } from "./api";
import { deriveCanvasLifecycle } from "./task-lifecycle";
import { TASK_LIST_FILTERS, type TaskListFilter, type TaskListStatus } from "./task-running-summary";

export const TASK_FOCUS_WINDOW_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type TaskAttentionViewMode = "focus" | "all";
export type TaskFoldBucketId = "recent_no_findings" | "recent_pending_only" | "older_history";
export type TaskAttentionClass =
  | "urgent"
  | "recent_with_results"
  | TaskFoldBucketId;

export const TASK_FOLD_BUCKET_LABEL: Record<TaskFoldBucketId, string> = {
  recent_no_findings: "近期无发现",
  recent_pending_only: "仅待验证发现",
  older_history: "7 天前历史",
};

function countOrFallback(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function taskRecencyTimestampMs(canvas: CanvasSummary): number {
  const raw = canvas.ended_at ?? canvas.last_job_at ?? canvas.created_at;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

const URGENT_DIAGNOSTIC_KINDS = new Set([
  "interrupted",
  "waiting_human",
  "answered_human_resuming",
  "platform_recovery_wait",
  "waiting_state_unattributed",
  "unsettled_effect",
  "never_started_failed",
]);

export function isUrgentTask(canvas: CanvasSummary, nowMs: number): boolean {
  if (
    canvas.active_count > 0
    || canvas.execution_active_count > 0
    || canvas.pending_count > 0
    || canvas.has_running_job === true
  ) {
    return true;
  }
  const lifecycle = deriveCanvasLifecycle(canvas, nowMs);
  if (lifecycle.isActive) return true;
  if (lifecycle.interrupted || lifecycle.status === "unfinished") return true;
  if (countOrFallback(canvas.open_human_request_count, 0) > 0) return true;
  if (countOrFallback(canvas.answered_human_resume_count, 0) > 0) return true;
  if (countOrFallback(canvas.platform_recovery_wait_count, 0) > 0) return true;
  if (canvas.unfinished_diagnostic && URGENT_DIAGNOSTIC_KINDS.has(canvas.unfinished_diagnostic.kind)) return true;
  if (
    (canvas.last_terminal_job_status === "failed"
      || canvas.last_terminal_job_status === "orphan"
      || canvas.last_terminal_job_status === "timeout")
    && canvas.report_status !== "succeeded"
    && canvas.root_status !== "succeeded"
  ) {
    return true;
  }
  return false;
}

export function taskHasConfirmedOrReportResults(canvas: CanvasSummary): boolean {
  const confirmedOpenCount = countOrFallback(canvas.confirmed_open_count, canvas.confirmed_count);
  const needsHumanFindingCount = countOrFallback(canvas.needs_human_finding_count, 0);
  if (confirmedOpenCount > 0 || needsHumanFindingCount > 0) return true;
  const hiddenCount = countOrFallback(canvas.below_threshold_finding_count, 0)
    + countOrFallback(canvas.excluded_or_archived_finding_count, 0);
  if (canvas.finding_count === 0 && hiddenCount > 0) return false;
  const succeededReportCount = countOrFallback(
    canvas.succeeded_report_count,
    canvas.report_status === "succeeded" ? 1 : 0,
  );
  return succeededReportCount > 0;
}

export function classifyTaskAttention(
  canvas: CanvasSummary,
  nowMs: number = Date.now(),
  windowDays: number = TASK_FOCUS_WINDOW_DAYS,
): TaskAttentionClass {
  if (isUrgentTask(canvas, nowMs)) return "urgent";
  const cutoffMs = nowMs - windowDays * MS_PER_DAY;
  const ts = taskRecencyTimestampMs(canvas);
  const isOlder = ts > 0 && ts < cutoffMs;
  if (isOlder) return "older_history";
  if (taskHasConfirmedOrReportResults(canvas)) return "recent_with_results";
  if (canvas.finding_count > 0) return "recent_pending_only";
  return "recent_no_findings";
}

export type TaskAttentionPartition = {
  primary: CanvasSummary[];
  recentNoFindings: CanvasSummary[];
  recentPendingOnly: CanvasSummary[];
  olderHistory: CanvasSummary[];
  total: number;
  urgentCount: number;
  recentWithResultsCount: number;
  foldedCount: number;
};

export function partitionTasksByAttention(
  canvases: readonly CanvasSummary[],
  nowMs: number = Date.now(),
  windowDays: number = TASK_FOCUS_WINDOW_DAYS,
): TaskAttentionPartition {
  const primary: CanvasSummary[] = [];
  const recentNoFindings: CanvasSummary[] = [];
  const recentPendingOnly: CanvasSummary[] = [];
  const olderHistory: CanvasSummary[] = [];
  let urgentCount = 0;
  let recentWithResultsCount = 0;

  for (const canvas of canvases) {
    const cls = classifyTaskAttention(canvas, nowMs, windowDays);
    if (cls === "urgent") {
      urgentCount += 1;
      primary.push(canvas);
    } else if (cls === "recent_with_results") {
      recentWithResultsCount += 1;
      primary.push(canvas);
    } else if (cls === "recent_no_findings") {
      recentNoFindings.push(canvas);
    } else if (cls === "recent_pending_only") {
      recentPendingOnly.push(canvas);
    } else {
      olderHistory.push(canvas);
    }
  }

  return {
    primary,
    recentNoFindings,
    recentPendingOnly,
    olderHistory,
    total: canvases.length,
    urgentCount,
    recentWithResultsCount,
    foldedCount: recentNoFindings.length + recentPendingOnly.length + olderHistory.length,
  };
}

const VALID_BUCKETS = new Set<TaskFoldBucketId>([
  "recent_no_findings",
  "recent_pending_only",
  "older_history",
]);

export function readTaskAttentionUrlState(params: URLSearchParams): {
  filter: TaskListFilter;
  viewMode: TaskAttentionViewMode;
  expandedBuckets: Set<TaskFoldBucketId>;
} {
  const rawView = params.get("task_view");
  const viewMode: TaskAttentionViewMode = rawView === "all" ? "all" : "focus";
  const expandedBuckets = new Set<TaskFoldBucketId>();
  const rawExpanded = params.get("task_expanded");
  if (rawExpanded) {
    for (const part of rawExpanded.split(",")) {
      const trimmed = part.trim() as TaskFoldBucketId;
      if (VALID_BUCKETS.has(trimmed)) expandedBuckets.add(trimmed);
    }
  }
  const rawFilter = params.get("task_filter");
  const filter = TASK_LIST_FILTERS.find(value => value === rawFilter) ?? "";
  return { viewMode, expandedBuckets, filter };
}

export function applyTaskAttentionUrlState(
  current: URLSearchParams,
  patch: Partial<{
    task_filter: TaskListFilter;
    task_view: TaskAttentionViewMode;
    task_expanded: ReadonlySet<TaskFoldBucketId>;
  }>,
): URLSearchParams {
  const next = new URLSearchParams(current);
  if (patch.task_filter !== undefined) {
    if (patch.task_filter) next.set("task_filter", patch.task_filter);
    else next.delete("task_filter");
  }
  if (patch.task_view !== undefined) {
    if (patch.task_view === "focus") next.delete("task_view");
    else next.set("task_view", patch.task_view);
  }
  if (patch.task_expanded !== undefined) {
    const serialized = [...patch.task_expanded].sort().join(",");
    if (!serialized) next.delete("task_expanded");
    else next.set("task_expanded", serialized);
  }
  return next;
}

export function shouldAutoBypassTaskFocus(input: {
  listStatus: TaskListStatus;
  filter: TaskListFilter;
  hasDateRange: boolean;
}): boolean {
  return input.listStatus !== "active" || input.filter !== "" || input.hasDateRange;
}
