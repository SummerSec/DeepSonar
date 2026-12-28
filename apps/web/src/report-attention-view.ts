import type { ProjectFindingReportItem } from "./api";
import type { ReportDeliverable, ReportDeliverableKind, ReportDeliverableStatus } from "./report-views";

export const REPORT_FOCUS_WINDOW_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type ReportAttentionViewMode = "focus" | "all";
export type ReportStatusFilter = "all" | "readable" | "failed" | "generating" | "pending_or_stale";
export type ReportKindFilter = "all" | ReportDeliverableKind;
export type ReportLayoutMode = "list" | "tasks";
export type ReportFoldBucketId = "disposed_findings" | "older_history";

export const REPORT_FOLD_BUCKET_LABEL: Record<ReportFoldBucketId, string> = {
  disposed_findings: "已处置漏洞报告",
  older_history: "7 天前历史报告",
};

const DISPOSED_FINDING_DISPOSITIONS = new Set(["archived", "rejected_fp"]);

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

const STATUS_ATTENTION_RANK: Record<ReportDeliverableStatus, number> = {
  failed: 0,
  generating: 1,
  not_yet_generated: 2,
  stale: 3,
  readable: 4,
};

export function isDisposedFindingDisposition(disposition: string | null | undefined): boolean {
  return typeof disposition === "string" && DISPOSED_FINDING_DISPOSITIONS.has(disposition);
}

export function isActionableReportStatus(status: ReportDeliverableStatus): boolean {
  return status === "failed" || status === "generating" || status === "not_yet_generated" || status === "stale";
}

function deliverableTimestampMs(row: Pick<ReportDeliverable, "generatedAt" | "evidenceSnapshotAt" | "updatedAt">): number {
  const raw = row.generatedAt ?? row.evidenceSnapshotAt ?? row.updatedAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortDeliverablesByAttention(items: readonly ReportDeliverable[]): ReportDeliverable[] {
  return [...items].sort((left, right) => {
    const statusDiff = STATUS_ATTENTION_RANK[left.status] - STATUS_ATTENTION_RANK[right.status];
    if (statusDiff !== 0) return statusDiff;
    if (left.kind === "finding_report" && right.kind === "finding_report") {
      const leftSev = SEVERITY_RANK[(left.severity ?? "").toLowerCase()] ?? 5;
      const rightSev = SEVERITY_RANK[(right.severity ?? "").toLowerCase()] ?? 5;
      if (leftSev !== rightSev) return leftSev - rightSev;
    } else if (left.status === "readable" && right.status === "readable") {
      if (left.kind !== right.kind) return left.kind === "finding_report" ? -1 : 1;
    }
    const timeDiff = deliverableTimestampMs(right) - deliverableTimestampMs(left);
    if (timeDiff !== 0) return timeDiff;
    return left.id.localeCompare(right.id);
  });
}

export type ReportAttentionPartition = {
  primary: ReportDeliverable[];
  disposedFindings: ReportDeliverable[];
  olderHistory: ReportDeliverable[];
  total: number;
  actionableCount: number;
  foldedCount: number;
};

export function partitionReportDeliverablesByAttention(
  items: readonly ReportDeliverable[],
  nowMs: number = Date.now(),
  windowDays: number = REPORT_FOCUS_WINDOW_DAYS,
): ReportAttentionPartition {
  const cutoffMs = nowMs - windowDays * MS_PER_DAY;
  const primary: ReportDeliverable[] = [];
  const disposedFindings: ReportDeliverable[] = [];
  const olderHistory: ReportDeliverable[] = [];
  let actionableCount = 0;

  for (const row of items) {
    if (isActionableReportStatus(row.status)) {
      actionableCount += 1;
      primary.push(row);
      continue;
    }
    if (row.kind === "finding_report") {
      if (isDisposedFindingDisposition(row.disposition)) {
        disposedFindings.push(row);
      } else {
        primary.push(row);
      }
      continue;
    }
    const ts = deliverableTimestampMs(row);
    if (ts > 0 && ts < cutoffMs) {
      olderHistory.push(row);
    } else {
      primary.push(row);
    }
  }

  return {
    primary: sortDeliverablesByAttention(primary),
    disposedFindings: sortDeliverablesByAttention(disposedFindings),
    olderHistory: sortDeliverablesByAttention(olderHistory),
    total: items.length,
    actionableCount,
    foldedCount: disposedFindings.length + olderHistory.length,
  };
}

export function partitionFindingReportsByDisposition(items: readonly ProjectFindingReportItem[]): {
  active: ProjectFindingReportItem[];
  disposed: ProjectFindingReportItem[];
} {
  const active: ProjectFindingReportItem[] = [];
  const disposed: ProjectFindingReportItem[] = [];
  for (const item of items) {
    if (isDisposedFindingDisposition(item.disposition)) {
      disposed.push(item);
    } else {
      active.push(item);
    }
  }
  return { active, disposed };
}

export type ReportUrlState = {
  viewMode: ReportAttentionViewMode;
  statusFilter: ReportStatusFilter;
  kindFilter: ReportKindFilter;
  layoutMode: ReportLayoutMode;
  expandedBuckets: Set<ReportFoldBucketId>;
};

const VALID_STATUS_FILTERS = new Set<ReportStatusFilter>(["all", "readable", "failed", "generating", "pending_or_stale"]);
const VALID_KIND_FILTERS = new Set<ReportKindFilter>(["all", "task_report", "finding_report"]);
const VALID_BUCKETS = new Set<ReportFoldBucketId>(["disposed_findings", "older_history"]);

export function readReportUrlState(params: URLSearchParams): ReportUrlState {
  const rawView = params.get("report_view");
  const viewMode: ReportAttentionViewMode = rawView === "all" ? "all" : "focus";
  const rawStatus = params.get("report_status") as ReportStatusFilter | null;
  const statusFilter: ReportStatusFilter = rawStatus && VALID_STATUS_FILTERS.has(rawStatus) ? rawStatus : "all";
  const rawKind = params.get("report_kind") as ReportKindFilter | null;
  const kindFilter: ReportKindFilter = rawKind && VALID_KIND_FILTERS.has(rawKind) ? rawKind : "all";
  const layoutMode: ReportLayoutMode = params.get("report_mode") === "tasks" ? "tasks" : "list";
  const expandedBuckets = new Set<ReportFoldBucketId>();
  const rawExpanded = params.get("report_expanded");
  if (rawExpanded) {
    for (const part of rawExpanded.split(",")) {
      const trimmed = part.trim() as ReportFoldBucketId;
      if (VALID_BUCKETS.has(trimmed)) expandedBuckets.add(trimmed);
    }
  }
  return { viewMode, statusFilter, kindFilter, layoutMode, expandedBuckets };
}

export function applyReportUrlState(
  current: URLSearchParams,
  patch: Partial<{
    report_view: ReportAttentionViewMode;
    report_status: ReportStatusFilter;
    report_kind: ReportKindFilter;
    report_mode: ReportLayoutMode;
    report_expanded: ReadonlySet<ReportFoldBucketId>;
  }>,
): URLSearchParams {
  const next = new URLSearchParams(current);
  if (patch.report_view !== undefined) {
    if (patch.report_view === "focus") next.delete("report_view");
    else next.set("report_view", patch.report_view);
  }
  if (patch.report_status !== undefined) {
    if (patch.report_status === "all") next.delete("report_status");
    else next.set("report_status", patch.report_status);
  }
  if (patch.report_kind !== undefined) {
    if (patch.report_kind === "all") next.delete("report_kind");
    else next.set("report_kind", patch.report_kind);
  }
  if (patch.report_mode !== undefined) {
    if (patch.report_mode === "list") next.delete("report_mode");
    else next.set("report_mode", patch.report_mode);
  }
  if (patch.report_expanded !== undefined) {
    const serialized = [...patch.report_expanded].sort().join(",");
    if (!serialized) next.delete("report_expanded");
    else next.set("report_expanded", serialized);
  }
  return next;
}

export function shouldAutoBypassReportFocus(input: {
  hasDateRange: boolean;
  statusFilter: ReportStatusFilter;
  kindFilter: ReportKindFilter;
  keyword: string;
}): boolean {
  return input.hasDateRange
    || input.statusFilter !== "all"
    || input.kindFilter !== "all"
    || input.keyword.trim().length > 0;
}
