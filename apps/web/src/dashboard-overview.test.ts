import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  activityHref,
  dashboardEmptyKind,
  defaultDashboardSignalTab,
  distributionLabel,
  donutSegments,
  formatDurationMs,
  formatTrendDay,
  newProjectHref,
  periodHint,
  stackedPercents,
  summarizeDashboardMetrics,
  toSlices,
  trendBarHeight,
  trendPeak,
} from "./dashboard-overview.js";

test("empty states distinguish no projects from waiting for the first audit", () => {
  assert.equal(dashboardEmptyKind({ projects: 0, tasks: 0, jobs: 0 }), "no_projects");
  assert.equal(dashboardEmptyKind({ projects: 2, tasks: 0, jobs: 0 }), "no_runs");
  assert.equal(dashboardEmptyKind({ projects: 1, tasks: 1, jobs: 0 }), "none");
  assert.equal(dashboardEmptyKind({ projects: 1, tasks: 0, jobs: 3 }), "none");
});

test("create-project empty state opens the project form, not a task rail", () => {
  assert.equal(newProjectHref(), "/projects?intent=new-project");
  assert.equal(activityHref({ kind: "task", project_id: "p1", canvas_id: "c1" }), "/projects/p1/tasks/c1");
  assert.equal(activityHref({ kind: "finding", project_id: "p1", canvas_id: null }), "/projects/p1/findings");
  assert.equal(activityHref({ kind: "job", project_id: "p1", canvas_id: null }), "/projects/p1/tasks");
});

test("distribution slices drop zeros and keep readable labels for light/dark charts", () => {
  const slices = toSlices("jobs", [
    { key: "running", count: 2 },
    { key: "succeeded", count: 0 },
    { key: "failed", count: 1 },
  ]);
  assert.deepEqual(slices.map((slice) => slice.label), ["执行中", "失败"]);
  assert.equal(distributionLabel("tasks", "completed"), "已完成");
  assert.equal(distributionLabel("findings", "needs_human"), "待人工");
  assert.equal(distributionLabel("projects", "active"), "活跃");
  const donut = donutSegments(slices, 100);
  assert.equal(Math.round((donut[0]?.dash ?? 0) * 100) / 100, 66.67);
  assert.equal(donut[0]?.offset, 25);
  assert.equal(Math.round((stackedPercents(slices)[0]?.percent ?? 0) * 100) / 100, 66.67);
  assert.equal(periodHint(1, 4), "今日 1 · 近 7 日 4");
});

test("趋势按选中指标缩放，空序列不除以零", () => {
  const days = [
    { new_tasks: 0, completed_tasks: 2, new_findings: 1 },
    { new_tasks: 4, completed_tasks: 0, new_findings: 0 },
  ];
  assert.equal(trendPeak(days, "new_tasks"), 4);
  assert.equal(trendPeak(days, "completed_tasks"), 2);
  assert.equal(trendPeak([], "new_findings"), 1);
  assert.equal(trendBarHeight(2, 4, 80), 40);
  assert.equal(trendBarHeight(0, 4, 80), 0);
  assert.equal(formatTrendDay("2026-08-19"), "8/19");
});

test("severity distribution, duration formatting, and default signal tab prioritize key signals", () => {
  const sev = toSlices("severity", [
    { key: "critical", count: 1 },
    { key: "high", count: 3 },
    { key: "low", count: 0 },
  ]);
  assert.deepEqual(sev.map((slice) => slice.label), ["严重", "高危"]);
  assert.equal(formatDurationMs(null), "—");
  assert.equal(formatDurationMs(450), "450ms");
  assert.equal(formatDurationMs(125_000), "2m 5s");
  assert.equal(defaultDashboardSignalTab({ highRisk: 2, attention: 3, notableJobs: 1 }), "high_risk");
  assert.equal(defaultDashboardSignalTab({ highRisk: 0, attention: 2, notableJobs: 1 }), "attention");
  assert.equal(defaultDashboardSignalTab({ highRisk: 0, attention: 0, notableJobs: 3 }), "jobs");
  assert.equal(defaultDashboardSignalTab({ highRisk: 0, attention: 0, notableJobs: 0 }), "projects");
});

test("dashboard leads with data board, links chart slices to key signals, and opens an inspection drawer", () => {
  const page = readFileSync(new URL("./pages/DashboardPage.tsx", import.meta.url), "utf8");
  const signals = readFileSync(new URL("./components/dashboard/DashboardKeySignals.tsx", import.meta.url), "utf8");
  assert.match(page, /api\.dashboardOps\(\)/);
  assert.match(page, /summarizeDashboardMetrics/);
  assert.match(page, /projectDashboardActions/);
  assert.match(signals, /<TaskActionCard/);
  assert.doesNotMatch(page, /type: "人工介入"/);
  assert.doesNotMatch(page, /projectDashboardActions\([^)]*\)\.slice\(/, "待处理总数不得被提前静默截断");
  // 数据看板（核心指标 + 趋势图 + 分布图）位于关键内容发现与速览抽屉之前
  const boardIdx = page.indexOf('aria-label="运行态势数据看板"');
  const trendIdx = page.indexOf("<TrendChart");
  const distIdx = page.indexOf("<DistributionChart");
  const signalsIdx = page.indexOf("<DashboardKeySignals");
  const drawerIdx = page.indexOf("<DashboardSignalDrawer");
  assert.ok(boardIdx > 0 && trendIdx > boardIdx && distIdx > trendIdx, "数据看板必须展示核心指标、趋势与状态分布");
  assert.ok(signalsIdx > distIdx, "关键内容发现必须承接在数据看板下方并受图表筛选驱动");
  assert.ok(drawerIdx > signalsIdx, "关键内容速览抽屉必须接线");
  // 消除重复的「活跃项目」与「项目空间」双列表
  assert.doesNotMatch(page, /title="活跃项目"/);
  assert.doesNotMatch(page, /title="项目空间"/);
  assert.match(signals, /aria-label="项目工作区"/);
});

test("older pending/failed items outside the 200-job window are never reported as zero and fallback metrics use server aggregates", () => {
  const recent200Succeeded = Array.from({ length: 200 }, () => ({ status: "succeeded" }));
  const summary = summarizeDashboardMetrics({
    overview: {
      totals: { projects: 2, tasks: 12, jobs: 250, findings: 45 },
      distributions: {
        projects: [{ key: "active", count: 2 }],
        tasks: [{ key: "running", count: 2 }, { key: "completed", count: 10 }],
        jobs: [
          { key: "succeeded", count: 240 },
          { key: "running", count: 5 },
          { key: "waiting_human", count: 2 },
          { key: "failed", count: 3 },
        ],
        findings: [
          { key: "confirmed", count: 9 },
          { key: "needs_human", count: 1 },
          { key: "pending", count: 35 },
        ],
      },
    },
    ops: null,
    jobs: recent200Succeeded,
    findings: [{ severity: "low", verify_status: "pending", disposition: "open" }],
    loadedFocusCount: 0,
  });

  assert.equal(summary.jobsTruncated, true);
  assert.equal(summary.findingsTruncated, true);
  assert.equal(summary.activeJobCount, 7, "降级并发计数必须来自服务端全量分布，而非 200 条窗口");
  assert.equal(summary.waitingHumanCount, 2);
  assert.equal(summary.confirmedFindingCount, 9);
  assert.equal(summary.outsideWindowWaitingHuman, 2);
  assert.equal(summary.outsideWindowFailedJobs, 3);
  assert.equal(summary.outsideWindowNeedsHumanFindings, 1);
  assert.equal(summary.outsideWindowAttentionCount, 6);
  assert.equal(summary.hasOutsideWindowAttention, true);
  assert.equal(summary.attentionDisplayValue, "窗口外 +6", "窗口外存在更早待办时不得显示为 0");
  assert.equal(summary.openHighRisk.exact, false);
  assert.equal(summary.openHighRisk.displayValue, "未全量加载", "ops 缺失且发现截断时不得将 0 冒充全局无高危");
  assert.equal(summary.throughput.title, "全量终态通过率");
  assert.equal(summary.throughput.succeeded, 240);
  assert.equal(summary.throughput.failed, 3);
});
