import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  activityHref,
  dashboardEmptyKind,
  distributionLabel,
  donutSegments,
  formatTrendDay,
  newProjectHref,
  periodHint,
  stackedPercents,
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

test("attention queue uses the shared TaskAction card, leads the page, reports honest totals, and merges duplicate project lists", () => {
  const page = readFileSync(new URL("./pages/DashboardPage.tsx", import.meta.url), "utf8");
  assert.match(page, /projectDashboardActions/);
  assert.match(page, /<TaskActionCard/);
  assert.doesNotMatch(page, /type: "人工介入"/);
  // 优先处理必须排在趋势图之前，且不再静默 slice(0, 5) 掩盖真实待办总数
  const attentionIdx = page.indexOf('id="attention"');
  const trendIdx = page.indexOf("<TrendChart");
  assert.ok(attentionIdx > 0 && trendIdx > attentionIdx, "优先处理必须位于近 7 日趋势之前");
  assert.doesNotMatch(page, /projectDashboardActions\([^)]*\)\.slice\(/, "待处理总数不得被提前静默截断");
  // 消除重复的「活跃项目」与「项目空间」双列表
  assert.doesNotMatch(page, /title="活跃项目"/);
  assert.doesNotMatch(page, /title="项目空间"/);
  assert.match(page, /aria-label="项目工作区"/);
  assert.match(page, /aria-label="运行诊断与用量明细"/);
});
