import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  activityHref,
  dashboardEmptyKind,
  defaultDashboardSignalTab,
  distributionColor,
  distributionLabel,
  formatDurationMs,
  formatFreshClock,
  formatSharePercent,
  formatTrendDay,
  newProjectHref,
  niceIntegerTicks,
  summarizeDashboardMetrics,
  toSlices,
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

test("distribution slices drop zeros and share/integer-tick helpers stay honest", () => {
  const slices = toSlices("jobs", [
    { key: "running", count: 2 },
    { key: "succeeded", count: 0 },
    { key: "failed", count: 1 },
  ]);
  assert.deepEqual(slices.map((slice) => slice.label), ["执行中", "失败"]);
  assert.equal(distributionLabel("tasks", "completed"), "已完成");
  assert.equal(distributionLabel("findings", "needs_human"), "待人工");
  assert.equal(distributionLabel("projects", "active"), "活跃");

  // 整数型刻度不得出现 2.5 等小数
  assert.deepEqual(niceIntegerTicks(9, 4), [0, 3, 6, 9]);
  assert.deepEqual(niceIntegerTicks(11, 4), [0, 3, 6, 9, 12]);
  assert.deepEqual(niceIntegerTicks(0, 4), [0, 1]);

  // 占比格式：不输出 0.0% 或 1.0%
  assert.equal(formatSharePercent(0), "0%");
  assert.equal(formatSharePercent(0.04), "<0.1%");
  assert.equal(formatSharePercent(0.52), "0.5%");
  assert.equal(formatSharePercent(0.96), "1%");
  assert.equal(formatSharePercent(33.4), "33%");
});

test("趋势峰值、日期与刷新时间格式化可靠处理边界值", () => {
  const days = [
    { new_tasks: 0, completed_tasks: 2, new_findings: 1 },
    { new_tasks: 4, completed_tasks: 0, new_findings: 0 },
  ];
  assert.equal(trendPeak(days, "new_tasks"), 4);
  assert.equal(trendPeak(days, "completed_tasks"), 2);
  assert.equal(trendPeak([], "new_findings"), 1);
  assert.equal(formatTrendDay("2026-08-19"), "8/19");
  assert.equal(formatFreshClock("2026-12-18T11:28:00.000Z", "Asia/Shanghai"), "19:28");
  assert.equal(formatFreshClock(null), "—");
});

test("severity distribution, duration formatting, and status-board default tab prioritize actionable work", () => {
  const sev = toSlices("severity", [
    { key: "critical", count: 1 },
    { key: "high", count: 3 },
    { key: "low", count: 0 },
  ]);
  assert.deepEqual(sev.map((slice) => slice.label), ["严重", "高危"]);
  assert.equal(formatDurationMs(null), "—");
  assert.equal(formatDurationMs(450), "450ms");
  assert.equal(formatDurationMs(125_000), "2m 5s");

  // Status board 优先响应待人工与阻塞，再看高危、活跃运行与项目
  assert.equal(defaultDashboardSignalTab({ highRisk: 2, attention: 3, notableJobs: 1 }), "attention");
  assert.equal(defaultDashboardSignalTab({ highRisk: 2, attention: 0, notableJobs: 1 }), "high_risk");
  assert.equal(defaultDashboardSignalTab({ highRisk: 0, attention: 0, notableJobs: 3 }), "jobs");
  assert.equal(defaultDashboardSignalTab({ highRisk: 0, attention: 0, notableJobs: 0 }), "projects");
});

test("dashboard follows Status-board hierarchy: KPIs + 24-run uptime + priority queue above analytics, without duplicate chips or donuts", () => {
  const page = readFileSync(new URL("./pages/DashboardPage.tsx", import.meta.url), "utf8");
  const signals = readFileSync(new URL("./components/dashboard/DashboardKeySignals.tsx", import.meta.url), "utf8");
  const charts = readFileSync(new URL("./dashboard-charts.tsx", import.meta.url), "utf8");

  assert.match(page, /api\.dashboardOps\(\)/);
  assert.match(page, /summarizeDashboardMetrics/);
  assert.match(page, /projectDashboardActions/);
  assert.doesNotMatch(page, /projectDashboardActions\([^)]*\)\.slice\(/, "待处理总数不得被提前静默截断");
  assert.doesNotMatch(page, /HealthTelemetryStrip/, "不得保留重复的 24 格点与 24 柱双视图");
  assert.doesNotMatch(page, /aria-label="全局实时摘要"/, "顶栏不得重复渲染与 KPI 相同的数字芯片");
  assert.doesNotMatch(charts, /dashboard-donut/, "分布面板不得回退为甜甜圈图");
  assert.doesNotMatch(signals, /点击上方指标卡/, "队列标题不得保留解释性操作说明句");

  // 状态看板首屏顺序：KPI 指标卡 → 近 24 次运行状态条 → 优先待处理队列 → 趋势与结构分析 → 速览抽屉
  const kpiIdx = page.indexOf("<DashboardKpiGrid");
  const uptimeIdx = page.indexOf("<DashboardUptimeStrip");
  const signalsIdx = page.indexOf("<DashboardKeySignals");
  const trendIdx = page.indexOf("<TrendChart");
  const distIdx = page.indexOf("<DistributionBreakdownCard");
  const roleIdx = page.indexOf("<RoleExecutionLeaderboard");
  const drawerIdx = page.indexOf("<DashboardSignalDrawer");

  assert.ok(kpiIdx > 0 && uptimeIdx > kpiIdx && signalsIdx > uptimeIdx, "首屏必须依次展示指标卡、24 次运行状态条与优先待处理队列");
  assert.ok(trendIdx > signalsIdx && distIdx > trendIdx && roleIdx > distIdx, "趋势、分段占比与角色排行必须承接在优先队列下方");
  assert.ok(drawerIdx > roleIdx, "就地速览抽屉必须接线");
  assert.match(signals, /aria-label="项目工作区"/);
});

test("low-base throughput hides noisy percentages while larger samples evaluate against 85% target", () => {
  const tiny = summarizeDashboardMetrics({
    overview: {
      totals: { projects: 1, tasks: 2, jobs: 3, findings: 0, open_needs_human_findings: 0 },
      distributions: {
        projects: [{ key: "active", count: 1 }],
        tasks: [{ key: "completed", count: 2 }],
        jobs: [{ key: "succeeded", count: 2 }, { key: "failed", count: 1 }],
        findings: [],
      },
    },
    ops: null,
    jobs: [{ status: "succeeded" }, { status: "succeeded" }, { status: "failed" }],
    findings: [],
    loadedFocusCount: 1,
  });
  assert.equal(tiny.throughput.tinyBase, true);
  assert.equal(tiny.throughput.belowTarget, false, "终态样本小于 5 时不得触发低通过率告警");
  assert.equal(tiny.throughput.rateText, "样本 3");
});

test("older pending/failed items outside the 200-job window are never reported as zero and fallback metrics use server aggregates", () => {
  const recent200Succeeded = Array.from({ length: 200 }, () => ({ status: "succeeded" }));
  const summary = summarizeDashboardMetrics({
    overview: {
      totals: { projects: 2, tasks: 12, jobs: 250, findings: 45, open_needs_human_findings: 1 },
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
  assert.equal(summary.activeJobCount, 5, "降级并发计数必须仅计入执行槽位且来自服务端全量分布，而非 200 条窗口");
  assert.equal(summary.runningJobCount, 5);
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
  assert.equal(summary.throughput.belowTarget, false);
});

test("#1805 发现结构对全部 7 种 verify_status、6 种 severity（含 unset）与 disposition 给出唯一中文标签与独立配色，并保留原始键、计数与未知枚举兜底", () => {
  const verifyBuckets = [
    { key: "pending", count: 93 },
    { key: "verifying", count: 2 },
    { key: "confirmed", count: 77 },
    { key: "false_positive", count: 4 },
    { key: "needs_human", count: 3 },
    { key: "refuted", count: 9 },
    { key: "inconclusive", count: 26 },
  ];
  const verifySlices = toSlices("findings", verifyBuckets);
  assert.deepEqual(
    verifySlices.map((slice) => ({ key: slice.key, label: slice.label, count: slice.count })),
    [
      { key: "pending", label: "待验证", count: 93 },
      { key: "verifying", label: "验证中", count: 2 },
      { key: "confirmed", label: "已确认", count: 77 },
      { key: "false_positive", label: "已排除", count: 4 },
      { key: "needs_human", label: "待人工", count: 3 },
      { key: "refuted", label: "已反驳", count: 9 },
      { key: "inconclusive", label: "无定论", count: 26 },
    ],
  );
  assert.equal(new Set(verifySlices.map((slice) => slice.label)).size, 7, "false_positive 与 refuted 不得重名");
  assert.equal(new Set(verifySlices.map((slice) => slice.color)).size, 7, "7 种验证状态在分布图内必须各自区分颜色");

  const severityBuckets = [
    { key: "critical", count: 1 },
    { key: "high", count: 20 },
    { key: "medium", count: 125 },
    { key: "low", count: 60 },
    { key: "info", count: 5 },
    { key: "unset", count: 2 },
  ];
  const severitySlices = toSlices("severity", severityBuckets);
  assert.deepEqual(
    severitySlices.map((slice) => ({ key: slice.key, label: slice.label, count: slice.count })),
    [
      { key: "critical", label: "严重", count: 1 },
      { key: "high", label: "高危", count: 20 },
      { key: "medium", label: "中危", count: 125 },
      { key: "low", label: "低危", count: 60 },
      { key: "info", label: "信息", count: 5 },
      { key: "unset", label: "未分级", count: 2 },
    ],
  );
  assert.equal(new Set(severitySlices.map((slice) => slice.color)).size, 6, "6 种严重度（含 unset）必须各自区分颜色");

  const dispositionBuckets = [
    { key: "open", count: 10 },
    { key: "accepted", count: 2 },
    { key: "human_reproducing", count: 3 },
    { key: "confirmed_vuln", count: 4 },
    { key: "rejected_fp", count: 5 },
    { key: "resolved", count: 6 },
    { key: "duplicate", count: 1 },
    { key: "archived", count: 7 },
  ];
  const dispositionSlices = toSlices("disposition", dispositionBuckets);
  assert.deepEqual(
    dispositionSlices.map((slice) => ({ key: slice.key, label: slice.label, count: slice.count })),
    [
      { key: "open", label: "待处置", count: 10 },
      { key: "accepted", label: "已接受", count: 2 },
      { key: "human_reproducing", label: "人工复现中", count: 3 },
      { key: "confirmed_vuln", label: "漏洞存在", count: 4 },
      { key: "rejected_fp", label: "拒绝误报", count: 5 },
      { key: "resolved", label: "处理完成", count: 6 },
      { key: "duplicate", label: "重复（已提交）", count: 1 },
      { key: "archived", label: "已归档", count: 7 },
    ],
  );

  // 未知新枚举保留原始键、计数与兜底色，不静默丢弃
  const unknownVerify = toSlices("findings", [{ key: "future_state", count: 3 }]);
  assert.deepEqual(unknownVerify, [{
    key: "future_state",
    label: "future_state",
    count: 3,
    color: distributionColor("findings", "pending"),
  }]);
  assert.equal(distributionLabel("severity", "future_sev"), "future_sev");
  assert.equal(distributionLabel("disposition", "future_disp"), "future_disp");
});

test("#1988 summarizeDashboardMetrics keeps execution slots separate from pending and waiting_human", () => {
  const overview = {
    totals: { projects: 1, tasks: 1, jobs: 16, findings: 0, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "running", count: 1 }],
      jobs: [
        { key: "running", count: 4 },
        { key: "waiting_human", count: 8 },
        { key: "pending", count: 4 },
      ],
      findings: [],
    },
  };
  const opsSummary = summarizeDashboardMetrics({
    overview,
    ops: {
      generated_at: "2026-12-29T11:00:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      query_planes: { snapshot: "current", throughput: "history" },
      totals: overview.totals,
      findings: {
        severity: [],
        disposition: [],
        verify_status: [],
        open_high_risk: { total: 0, truncated: false, limit: 20, items: [] },
        coverage: { projects_with_findings: 0, projects: 1, tasks_with_findings: 0, tasks: 1 },
      },
      jobs: {
        statuses: overview.distributions.jobs,
        throughput: {
          window: "last_7d",
          timezone: "Asia/Shanghai",
          finished: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          success_rate: null,
        },
        duration: { count: 0, avg_ms: null, p50_ms: null, p95_ms: null },
        by_role: [],
        concurrency: { active: 4, waiting_human: 8, global_cap: 12, utilization: 0.3333 },
        failure_reasons: [],
        manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
      },
    },
    jobs: [],
    findings: [],
    loadedFocusCount: 0,
  });
  assert.equal(opsSummary.activeJobCount, 4);
  assert.equal(opsSummary.runningJobCount, 4);
  assert.equal(opsSummary.waitingHumanCount, 8);
  assert.equal(opsSummary.pendingJobCount, 4);

  const fallbackSummary = summarizeDashboardMetrics({
    overview,
    ops: null,
    jobs: [],
    findings: [],
    loadedFocusCount: 0,
  });
  assert.equal(fallbackSummary.activeJobCount, 4);
  assert.equal(fallbackSummary.runningJobCount, 4);
  assert.equal(fallbackSummary.waitingHumanCount, 8);
  assert.equal(fallbackSummary.pendingJobCount, 4);

  const emptySlotFallback = summarizeDashboardMetrics({
    overview: {
      ...overview,
      totals: { projects: 1, tasks: 1, jobs: 12, findings: 0, open_needs_human_findings: 0 },
      distributions: {
        ...overview.distributions,
        jobs: [
          { key: "pending", count: 4 },
          { key: "waiting_human", count: 8 },
        ],
      },
    },
    ops: null,
    jobs: [],
    findings: [],
    loadedFocusCount: 0,
  });
  assert.equal(emptySlotFallback.activeJobCount, 0);
  assert.equal(emptySlotFallback.runningJobCount, 0);
  assert.equal(emptySlotFallback.waitingHumanCount, 8);
  assert.equal(emptySlotFallback.pendingJobCount, 4);

  const mixedSlotFallback = summarizeDashboardMetrics({
    overview: {
      ...overview,
      totals: { projects: 1, tasks: 1, jobs: 16, findings: 0, open_needs_human_findings: 0 },
      distributions: {
        ...overview.distributions,
        jobs: [
          { key: "claimed", count: 1 },
          { key: "provisioning", count: 1 },
          { key: "running", count: 2 },
          { key: "pending", count: 4 },
          { key: "waiting_human", count: 8 },
        ],
      },
    },
    ops: null,
    jobs: [],
    findings: [],
    loadedFocusCount: 0,
  });
  assert.equal(mixedSlotFallback.activeJobCount, 4);
  assert.equal(mixedSlotFallback.runningJobCount, 4);
  assert.equal(mixedSlotFallback.waitingHumanCount, 8);
  assert.equal(mixedSlotFallback.pendingJobCount, 4);
});

test("#1995 fallback openHighRisk uses isOpenHighRiskFinding and outsideWindowNeedsHumanFindings excludes archived/closed items", () => {
  // 场景 1：窗口外唯一一条 needs_human 已归档 -> overview.totals.open_needs_human_findings=0，即使 distributions.findings 仍有 needs_human=1
  const archivedOutsideWindow = summarizeDashboardMetrics({
    overview: {
      totals: { projects: 1, tasks: 1, jobs: 1, findings: 10, open_needs_human_findings: 0 },
      distributions: {
        projects: [{ key: "active", count: 1 }],
        tasks: [{ key: "completed", count: 1 }],
        jobs: [{ key: "succeeded", count: 1 }],
        findings: [{ key: "needs_human", count: 1 }, { key: "pending", count: 9 }],
      },
    },
    ops: null,
    jobs: [{ status: "succeeded" }],
    findings: [
      { severity: "critical", verify_status: "pending", disposition: "archived" },
      { severity: "high", verify_status: "pending", disposition: "rejected_fp" },
      { severity: "high", verify_status: "pending", disposition: "resolved" },
      { severity: "high", verify_status: "pending", disposition: "duplicate" },
      { severity: "critical", verify_status: "pending", disposition: "confirmed_vuln" },
      { severity: "critical", verify_status: "pending", disposition: "open" },
      { severity: "high", verify_status: "verifying", disposition: "accepted" },
      { severity: "high", verify_status: "needs_human", disposition: "archived" },
      { severity: "medium", verify_status: "pending", disposition: "open" },
    ],
    loadedFocusCount: 0,
  });
  assert.equal(archivedOutsideWindow.outsideWindowNeedsHumanFindings, 0, "窗口外已归档的 needs_human 不得误报 +1");
  assert.equal(archivedOutsideWindow.outsideWindowAttentionCount, 0);
  assert.equal(archivedOutsideWindow.attentionDisplayValue, "0");
  assert.equal(archivedOutsideWindow.openHighRisk.count, 2, "仅开放处置的 critical/high 计入 openHighRisk");
  assert.equal(archivedOutsideWindow.openHighRisk.criticalCount, 1);
  assert.equal(archivedOutsideWindow.openHighRisk.highCount, 1);
  assert.equal(archivedOutsideWindow.openHighRisk.displayValue, "2+");

  // 场景 2：窗口外确有 1 条开放 needs_human，窗口内已加载 1 条开放 + 1 条已归档 needs_human -> 仍准确计出窗口外 +1
  const openOutsideWindow = summarizeDashboardMetrics({
    overview: {
      totals: { projects: 1, tasks: 1, jobs: 1, findings: 5, open_needs_human_findings: 2 },
      distributions: {
        projects: [{ key: "active", count: 1 }],
        tasks: [{ key: "completed", count: 1 }],
        jobs: [{ key: "succeeded", count: 1 }],
        findings: [{ key: "needs_human", count: 3 }, { key: "pending", count: 2 }],
      },
    },
    ops: null,
    jobs: [{ status: "succeeded" }],
    findings: [
      { severity: "medium", verify_status: "needs_human", disposition: "open" },
      { severity: "high", verify_status: "needs_human", disposition: "archived" },
    ],
    loadedFocusCount: 1,
  });
  assert.equal(openOutsideWindow.outsideWindowNeedsHumanFindings, 1);
  assert.equal(openOutsideWindow.attentionDisplayValue, "1+");
});

test("#2011 summarizeDashboardMetrics excludes refuted/false_positive/archived from fallback counts and preserves ops parity", () => {
  const baseOverview = {
    totals: {
      projects: 1,
      tasks: 1,
      jobs: 1,
      findings: 2,
      open_needs_human_findings: 1,
      below_threshold_findings: 3,
      excluded_or_archived_findings: 4,
    },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "completed", count: 1 }],
      jobs: [{ key: "succeeded", count: 1 }],
      findings: [
        { key: "confirmed", count: 1 },
        { key: "needs_human", count: 1 },
        { key: "refuted", count: 0 },
        { key: "inconclusive", count: 0 },
      ],
    },
  };
  const delayed = summarizeDashboardMetrics({
    overview: baseOverview,
    ops: null,
    jobs: [{ status: "succeeded" }],
    findings: [
      { severity: "high", verify_status: "confirmed", disposition: "open" },
      { severity: "high", verify_status: "refuted", disposition: "open" },
      { severity: "critical", verify_status: "false_positive", disposition: "open" },
      { severity: "medium", verify_status: "needs_human", disposition: "open" },
      { severity: "medium", verify_status: "needs_human", disposition: "rejected_fp" },
    ],
    loadedFocusCount: 1,
  });
  assert.equal(delayed.confirmedFindingCount, 1);
  assert.equal(delayed.outsideWindowNeedsHumanFindings, 0);
  assert.equal(delayed.openHighRisk.count, 1);
  const normal = summarizeDashboardMetrics({
    overview: baseOverview,
    ops: {
      generated_at: "2026-12-30T00:00:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      query_planes: { snapshot: "current", throughput: "history" },
      totals: { projects: 1, tasks: 1, jobs: 1, findings: 2, below_threshold_findings: 3, excluded_or_archived_findings: 4 },
      findings: {
        severity: [{ key: "high", count: 1 }, { key: "medium", count: 1 }],
        disposition: [{ key: "open", count: 2 }],
        verify_status: [
          { key: "confirmed", count: 1 },
          { key: "needs_human", count: 1 },
          { key: "refuted", count: 0 },
          { key: "inconclusive", count: 0 },
        ],
        open_high_risk: { total: 1, truncated: false, limit: 20, items: [] },
        coverage: { projects_with_findings: 1, projects: 1, tasks_with_findings: 1, tasks: 1 },
      },
      jobs: {
        statuses: [{ key: "succeeded", count: 1 }],
        throughput: { window: "last_7d", timezone: "Asia/Shanghai", finished: 1, succeeded: 1, failed: 0, cancelled: 0, success_rate: 1 },
        duration: { count: 1, avg_ms: 100, p50_ms: 100, p95_ms: 100 },
        by_role: [],
        concurrency: { active: 0, waiting_human: 0, global_cap: null, utilization: null },
        failure_reasons: [],
        manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
      },
    },
    jobs: [{ status: "succeeded" }],
    findings: [],
    loadedFocusCount: 1,
  });
  assert.equal(normal.confirmedFindingCount, delayed.confirmedFindingCount);
  assert.equal(normal.openHighRisk.count, delayed.openHighRisk.count);
});
