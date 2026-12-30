import { isDismissedOrArchivedFinding, isOpenDisposition, isOpenHighRiskFinding } from "@deepsonar/shared-types";
import type {
  DashboardActivityItem,
  DashboardOps,
  DashboardOverview,
  DashboardPeriodCounts,
  DashboardStatusBucket,
  FindingSummary,
  JobSummary,
} from "./api";
import { newProjectIntentSearch } from "./dashboard-quick-start";
import {
  FINDING_DISPOSITION_LABELS,
  FINDING_SEVERITY_LABELS,
  FINDING_VERIFY_LABELS,
} from "./finding-verification";
import { SEVERITY_COLOR, STATUS_COLOR } from "./semantics";
import { TASK_LIFECYCLE_META } from "./task-lifecycle";

export type DashboardEmptyKind = "none" | "no_projects" | "no_runs";

export interface DashboardSlice {
  key: string;
  label: string;
  count: number;
  color: string;
}

const PROJECT_LABELS: Record<string, string> = { active: "活跃", archived: "已归档" };
const JOB_LABELS: Record<string, string> = {
  pending: "排队中",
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

export type DashboardDistributionGroup = "projects" | "tasks" | "jobs" | "findings" | "severity" | "disposition";

const SEVERITY_DISTRIBUTION_COLOR: Record<string, string> = {
  ...SEVERITY_COLOR,
  info: STATUS_COLOR.verifying,
  unset: "#5b6678",
};

const FINDING_DISTRIBUTION_COLOR: Record<string, string> = {
  confirmed: STATUS_COLOR.confirmed,
  verifying: STATUS_COLOR.verifying,
  needs_human: STATUS_COLOR.needs_human,
  inconclusive: "#a78bfa",
  refuted: STATUS_COLOR.rejected,
  false_positive: "#c479a5",
  pending: STATUS_COLOR.pending,
};

const DISPOSITION_DISTRIBUTION_COLOR: Record<string, string> = {
  open: STATUS_COLOR.open,
  accepted: STATUS_COLOR.verifying,
  human_reproducing: "#22d3ee",
  confirmed_vuln: STATUS_COLOR.rejected,
  rejected_fp: "#c479a5",
  resolved: STATUS_COLOR.confirmed,
  duplicate: "#a78bfa",
  archived: "#71717a",
  expired: STATUS_COLOR.pending,
};

export function distributionLabel(group: DashboardDistributionGroup, key: string): string {
  const normalized = key.trim().toLowerCase();
  if (group === "projects") return PROJECT_LABELS[normalized] ?? key;
  if (group === "severity") return FINDING_SEVERITY_LABELS[normalized] ?? key;
  if (group === "tasks") return TASK_LIFECYCLE_META[key as keyof typeof TASK_LIFECYCLE_META]?.label ?? JOB_LABELS[key] ?? key;
  if (group === "findings") return FINDING_VERIFY_LABELS[normalized] ?? key;
  if (group === "disposition") return FINDING_DISPOSITION_LABELS[normalized] ?? key;
  return JOB_LABELS[key] ?? key;
}

export function distributionColor(group: DashboardDistributionGroup, key: string): string {
  const normalized = key.trim().toLowerCase();
  if (group === "severity") return SEVERITY_DISTRIBUTION_COLOR[normalized] ?? "#7f8796";
  if (group === "tasks") return TASK_LIFECYCLE_META[key as keyof typeof TASK_LIFECYCLE_META]?.color ?? "#7f8796";
  if (group === "findings") return FINDING_DISTRIBUTION_COLOR[normalized] ?? STATUS_COLOR.pending;
  if (group === "disposition") return DISPOSITION_DISTRIBUTION_COLOR[normalized] ?? STATUS_COLOR.pending;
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

/** 整数型 Y 轴刻度（避免任务/发现数量出现 2.5 等小数刻度）。 */
export function niceIntegerTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / Math.max(1, count);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const candidate = [1, 2, 3, 4, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? pow * 10;
  const step = Math.max(1, Math.ceil(candidate));
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}

/** 占比格式化：极小正占比显示 `<0.1%`，避免误报 `0.0%` 或 `1.0%`。 */
export function formatSharePercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0%";
  if (percent < 0.1) return "<0.1%";
  if (percent < 0.95) return `${percent.toFixed(1)}%`;
  return `${Math.round(percent)}%`;
}

export function trendPeak(days: readonly DashboardPeriodCounts[], metric: keyof DashboardPeriodCounts): number {
  return Math.max(1, ...days.map((day) => day[metric]));
}

export function formatTrendDay(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${Number(match[2])}/${Number(match[3])}` : date;
}

export function formatFreshClock(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  try {
    return parsed.toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    return parsed.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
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

export type DashboardSignalTab = "attention" | "high_risk" | "jobs" | "projects";

/** 状态看板默认优先聚焦需立即介入的待人工与阻塞，其次高危发现、活跃运行与项目工作区。 */
export function defaultDashboardSignalTab(counts: {
  highRisk: number;
  attention: number;
  notableJobs: number;
}): DashboardSignalTab {
  if (counts.attention > 0) return "attention";
  if (counts.highRisk > 0) return "high_risk";
  if (counts.notableJobs > 0) return "jobs";
  return "projects";
}

function bucketCount(buckets: readonly DashboardStatusBucket[], keys: readonly string[]): number {
  const wanted = new Set(keys);
  return buckets.reduce((sum, item) => (wanted.has(item.key) ? sum + item.count : sum), 0);
}

export interface DashboardWindowSummary {
  jobsLoaded: number;
  jobsTotal: number;
  jobsTruncated: boolean;
  findingsLoaded: number;
  findingsTotal: number;
  findingsTruncated: boolean;
  activeJobCount: number;
  runningJobCount: number;
  pendingJobCount: number;
  waitingHumanCount: number;
  confirmedFindingCount: number;
  outsideWindowWaitingHuman: number;
  outsideWindowFailedJobs: number;
  outsideWindowNeedsHumanFindings: number;
  outsideWindowAttentionCount: number;
  hasOutsideWindowAttention: boolean;
  attentionDisplayValue: string;
  attentionWindowPartial: boolean;
  openHighRisk: {
    count: number;
    criticalCount: number;
    highCount: number;
    displayValue: string;
    exact: boolean;
    windowPartial: boolean;
  };
  throughput: {
    title: string;
    rateText: string;
    rateNum: number | null;
    tinyBase: boolean;
    belowTarget: boolean;
    gapPp: number | null;
    succeeded: number;
    failed: number;
    finished: number;
    p50Text: string | null;
    p95Text: string | null;
  };
}

export const CONCURRENCY_WARN_RATIO = 0.8;
export const THROUGHPUT_TARGET_RATIO = 0.85;
export const THROUGHPUT_MIN_SAMPLE = 5;

/**
 * 严格区分服务端同权限全量聚合（overview / ops）与前端有限列表窗口（jobs 最多 200 条、findings 窗口）：
 * 不把窗口截断后的 0 冒充全局无待办，并显式暴露窗口外更早的待人工与异常数量。
 */
export function summarizeDashboardMetrics(input: {
  overview: Pick<DashboardOverview, "totals" | "distributions">;
  ops: DashboardOps | null;
  jobs: readonly Pick<JobSummary, "status">[];
  findings: readonly Pick<FindingSummary, "severity" | "verify_status" | "disposition">[];
  loadedFocusCount: number;
}): DashboardWindowSummary {
  const { overview, ops, jobs, findings, loadedFocusCount } = input;
  const jobsTotal = overview.totals.jobs;
  const findingsTotal = overview.totals.findings;
  const jobsTruncated = jobsTotal > jobs.length;
  const findingsTruncated = findingsTotal > findings.length;
  const verifyBuckets = ops?.findings.verify_status ?? overview.distributions.findings;

  const activeJobCount = ops?.jobs.concurrency.active
    ?? bucketCount(overview.distributions.jobs, ["claimed", "provisioning", "running"]);
  const waitingHumanCount = ops?.jobs.concurrency.waiting_human
    ?? bucketCount(overview.distributions.jobs, ["waiting_human"]);
  const pendingJobCount = bucketCount(ops?.jobs.statuses ?? overview.distributions.jobs, ["pending"]);
  const runningJobCount = activeJobCount;
  const confirmedFindingCount = bucketCount(verifyBuckets, ["confirmed"]);

  const serverWaitingHumanJobs = bucketCount(overview.distributions.jobs, ["waiting_human"]);
  const serverFailedJobs = bucketCount(overview.distributions.jobs, ["failed", "timeout", "orphan"]);
  // 与前端待办过滤统一使用开放处置口径，防止窗口外已归档/已关闭的 needs_human 误显示“窗口外 +1”。
  const serverNeedsHumanFindings = overview.totals.open_needs_human_findings;

  const loadedWaitingHumanJobs = jobs.filter((job) => job.status === "waiting_human").length;
  const loadedFailedJobs = jobs.filter((job) => ["failed", "timeout", "orphan"].includes(job.status)).length;
  const loadedNeedsHumanFindings = findings.filter(
    (finding) => finding.verify_status === "needs_human"
      && isOpenDisposition(String(finding.disposition ?? "open"))
      && !isDismissedOrArchivedFinding(finding),
  ).length;

  const outsideWindowWaitingHuman = Math.max(0, serverWaitingHumanJobs - loadedWaitingHumanJobs);
  const outsideWindowFailedJobs = Math.max(0, serverFailedJobs - loadedFailedJobs);
  const outsideWindowNeedsHumanFindings = Math.max(0, serverNeedsHumanFindings - loadedNeedsHumanFindings);
  const outsideWindowAttentionCount = outsideWindowWaitingHuman + outsideWindowFailedJobs + outsideWindowNeedsHumanFindings;
  const hasOutsideWindowAttention = outsideWindowAttentionCount > 0;
  const attentionWindowPartial = jobsTruncated || findingsTruncated;

  const attentionDisplayValue = loadedFocusCount === 0 && hasOutsideWindowAttention
    ? `窗口外 +${outsideWindowAttentionCount}`
    : hasOutsideWindowAttention
      ? `${loadedFocusCount}+`
      : String(loadedFocusCount);

  const openHighRisk = (() => {
    if (ops?.findings.open_high_risk) {
      const items = ops.findings.open_high_risk.items;
      const criticalCount = items.filter((item) => item.severity.toLowerCase() === "critical").length;
      const highCount = items.filter((item) => item.severity.toLowerCase() === "high").length;
      return {
        count: ops.findings.open_high_risk.total,
        criticalCount,
        highCount,
        displayValue: String(ops.findings.open_high_risk.total),
        exact: true,
        windowPartial: false,
      };
    }
    const loadedHighRiskItems = findings.filter((f) => isOpenHighRiskFinding(f));
    const criticalCount = loadedHighRiskItems.filter((f) => (f.severity ?? "").toLowerCase() === "critical").length;
    const highCount = loadedHighRiskItems.filter((f) => (f.severity ?? "").toLowerCase() === "high").length;
    const loadedHighRisk = loadedHighRiskItems.length;
    if (findingsTruncated) {
      return {
        count: loadedHighRisk,
        criticalCount,
        highCount,
        displayValue: loadedHighRisk > 0 ? `${loadedHighRisk}+` : "未全量加载",
        exact: false,
        windowPartial: true,
      };
    }
    return {
      count: loadedHighRisk,
      criticalCount,
      highCount,
      displayValue: String(loadedHighRisk),
      exact: true,
      windowPartial: false,
    };
  })();

  const buildThroughput = (
    title: string,
    succeeded: number,
    failed: number,
    finished: number,
    rateNum: number | null,
    p50Ms: number | null,
    p95Ms: number | null,
  ) => {
    const tinyBase = finished > 0 && finished < THROUGHPUT_MIN_SAMPLE;
    const ratePct = rateNum != null ? Math.round(rateNum * 100) : null;
    const rateText = finished === 0 || rateNum == null
      ? "—"
      : tinyBase
        ? `样本 ${finished}`
        : `${ratePct}%`;
    const belowTarget = !tinyBase && rateNum != null && rateNum < THROUGHPUT_TARGET_RATIO;
    const gapPp = belowTarget && ratePct != null ? Math.max(1, Math.round(THROUGHPUT_TARGET_RATIO * 100) - ratePct) : null;
    return {
      title,
      rateText,
      rateNum,
      tinyBase,
      belowTarget,
      gapPp,
      succeeded,
      failed,
      finished,
      p50Text: p50Ms != null ? formatDurationMs(p50Ms) : null,
      p95Text: p95Ms != null ? formatDurationMs(p95Ms) : null,
    };
  };

  const throughput = (() => {
    if (ops?.jobs.throughput) {
      const t = ops.jobs.throughput;
      return buildThroughput(
        "近 7 日通过率",
        t.succeeded,
        t.failed,
        t.finished,
        t.success_rate,
        ops.jobs.duration.p50_ms,
        ops.jobs.duration.p95_ms,
      );
    }
    const succeeded = bucketCount(overview.distributions.jobs, ["succeeded", "completed"]);
    const failed = serverFailedJobs;
    const cancelled = bucketCount(overview.distributions.jobs, ["cancelled"]);
    const finished = succeeded + failed + cancelled;
    const rateNum = finished > 0 ? succeeded / finished : null;
    return buildThroughput("全量终态通过率", succeeded, failed, finished, rateNum, null, null);
  })();

  return {
    jobsLoaded: jobs.length,
    jobsTotal,
    jobsTruncated,
    findingsLoaded: findings.length,
    findingsTotal,
    findingsTruncated,
    activeJobCount,
    runningJobCount,
    pendingJobCount,
    waitingHumanCount,
    confirmedFindingCount,
    outsideWindowWaitingHuman,
    outsideWindowFailedJobs,
    outsideWindowNeedsHumanFindings,
    outsideWindowAttentionCount,
    hasOutsideWindowAttention,
    attentionDisplayValue,
    attentionWindowPartial,
    openHighRisk,
    throughput,
  };
}

/** P1/P2 服务端契约已由 GET /dashboard/ops 提供（#400）；已交付 Dashboard UI 不重建。 */
export const DASHBOARD_FOLLOW_UPS = {
  p1: "GET /dashboard/ops findings.* — severity/disposition/verify、open_high_risk、coverage",
  p2: "GET /dashboard/ops jobs.* — throughput/duration/by_role/concurrency/failure_reasons",
} as const;
