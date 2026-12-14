import type {
  DashboardActivityItem,
  DashboardOverview,
  DashboardPeriodCounts,
  DashboardStatusBucket,
} from "./api";
import { newProjectIntentSearch } from "./dashboard-quick-start";
import { SEVERITY_COLOR, STATUS_COLOR } from "./semantics";
import { TASK_LIFECYCLE_META } from "./task-lifecycle";

export type DashboardEmptyKind = "none" | "no_projects" | "no_runs";

export interface DashboardSlice {
  key: string;
  label: string;
  count: number;
  color: string;
}

export interface DonutSegment extends DashboardSlice {
  dash: number;
  offset: number;
}

const PROJECT_LABELS: Record<string, string> = { active: "活跃", archived: "已归档" };
const SEVERITY_LABELS: Record<string, string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "信息",
  unclassified: "未分级",
};
const FINDING_LABELS: Record<string, string> = {
  pending: "待验证",
  verifying: "验证中",
  confirmed: "已确认",
  needs_human: "待人工",
  false_positive: "已排除",
};
const JOB_LABELS: Record<string, string> = {
  pending: "等待中",
  claimed: "已领取",
  provisioning: "准备环境",
  running: "执行中",
  waiting_human: "待人工",
  succeeded: "已完成",
  failed: "失败",
  timeout: "已超时",
  orphan: "已失联",
  cancelled: "已取消",
};
const ACTIVITY_KIND_LABELS: Record<DashboardActivityItem["kind"], string> = {
  task: "任务",
  job: "运行",
  finding: "发现",
};

export function dashboardEmptyKind(totals: Pick<DashboardOverview["totals"], "projects" | "tasks" | "jobs">): DashboardEmptyKind {
  if (totals.projects <= 0) return "no_projects";
  if (totals.tasks <= 0 && totals.jobs <= 0) return "no_runs";
  return "none";
}

export function newProjectHref(): string {
  return `/projects${newProjectIntentSearch("", true)}`;
}

export function activityHref(item: Pick<DashboardActivityItem, "kind" | "project_id" | "canvas_id">): string {
  if (item.canvas_id) return `/projects/${item.project_id}/tasks/${item.canvas_id}`;
  if (item.kind === "finding") return `/projects/${item.project_id}/findings`;
  return `/projects/${item.project_id}/tasks`;
}

export function activityKindLabel(kind: DashboardActivityItem["kind"]): string {
  return ACTIVITY_KIND_LABELS[kind];
}

export type DashboardDistributionGroup = "projects" | "tasks" | "jobs" | "findings" | "severity";

export function distributionLabel(group: DashboardDistributionGroup, key: string): string {
  if (group === "projects") return PROJECT_LABELS[key] ?? key;
  if (group === "severity") return SEVERITY_LABELS[key.toLowerCase()] ?? key;
  if (group === "tasks") return TASK_LIFECYCLE_META[key as keyof typeof TASK_LIFECYCLE_META]?.label ?? JOB_LABELS[key] ?? key;
  if (group === "findings") return FINDING_LABELS[key] ?? key;
  return JOB_LABELS[key] ?? key;
}

export function distributionColor(group: DashboardDistributionGroup, key: string): string {
  if (group === "severity") return SEVERITY_COLOR[key.toLowerCase()] ?? "#7f8796";
  if (group === "tasks") return TASK_LIFECYCLE_META[key as keyof typeof TASK_LIFECYCLE_META]?.color ?? "#7f8796";
  if (group === "findings") {
    if (key === "confirmed") return STATUS_COLOR.confirmed;
    if (key === "needs_human") return STATUS_COLOR.needs_human;
    if (key === "false_positive") return STATUS_COLOR.false_positive;
    if (key === "verifying") return STATUS_COLOR.verifying;
    return STATUS_COLOR.pending;
  }
  return STATUS_COLOR[key] ?? (key === "archived" ? "#71717a" : "#6fbbe8");
}

export function toSlices(
  group: DashboardDistributionGroup,
  buckets: readonly DashboardStatusBucket[],
): DashboardSlice[] {
  return buckets
    .filter((bucket) => bucket.count > 0)
    .map((bucket) => ({
      key: bucket.key,
      label: distributionLabel(group, bucket.key),
      count: bucket.count,
      color: distributionColor(group, bucket.key),
    }));
}

export function donutSegments(slices: readonly DashboardSlice[], circumference: number): DonutSegment[] {
  const total = slices.reduce((sum, slice) => sum + slice.count, 0);
  let cursor = circumference * 0.25;
  return slices.map((slice) => {
    const dash = total > 0 ? (slice.count / total) * circumference : 0;
    const offset = cursor;
    cursor -= dash;
    return { ...slice, dash, offset };
  });
}

export function stackedPercents(slices: readonly DashboardSlice[]): Array<DashboardSlice & { percent: number }> {
  const total = slices.reduce((sum, slice) => sum + slice.count, 0);
  return slices.map((slice) => ({
    ...slice,
    percent: total > 0 ? (slice.count / total) * 100 : 0,
  }));
}

export function trendPeak(days: readonly DashboardPeriodCounts[], metric: keyof DashboardPeriodCounts): number {
  return Math.max(1, ...days.map(day => day[metric]));
}

export function trendBarHeight(value: number, peak: number, maxHeight: number): number {
  return peak > 0 ? (Math.max(0, value) / peak) * maxHeight : 0;
}

export function formatTrendDay(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${Number(match[2])}/${Number(match[3])}` : date;
}

export function periodHint(today: number, week: number): string {
  return `今日 ${today} · 近 7 日 ${week}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hour = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hour}h ${remMin}m` : `${hour}h`;
}

export type DashboardSignalTab = "high_risk" | "attention" | "jobs" | "projects";

export function defaultDashboardSignalTab(counts: {
  highRisk: number;
  attention: number;
  notableJobs: number;
}): DashboardSignalTab {
  if (counts.highRisk > 0) return "high_risk";
  if (counts.attention > 0) return "attention";
  if (counts.notableJobs > 0) return "jobs";
  return "projects";
}

/** P1/P2 服务端契约已由 GET /dashboard/ops 提供（#400）；已交付 Dashboard UI 不重建。 */
export const DASHBOARD_FOLLOW_UPS = {
  p1: "GET /dashboard/ops findings.* — severity/disposition/verify、open_high_risk、coverage",
  p2: "GET /dashboard/ops jobs.* — throughput/duration/by_role/concurrency/failure_reasons",
} as const;
