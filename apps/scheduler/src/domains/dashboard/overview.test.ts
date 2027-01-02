import assert from "node:assert/strict";
import test from "node:test";
import { projectTaskExecution } from "../../task-execution-control.js";
import { dashboardWindow, dayKey, shanghaiStartUtc, shanghaiYmd, shiftYmd } from "./calendar.js";
import {
  buildDashboardOverview,
  classifyDashboardTask,
  fillDistribution,
  type DashboardTaskRow,
} from "./overview.js";

const NOW = new Date("2026-08-19T10:00:00.000+08:00");

function task(overrides: Partial<DashboardTaskRow> = {}): DashboardTaskRow {
  return {
    id: "canvas-1",
    project_id: "project-1",
    title: "审计登录",
    status: "active",
    created_at: "2026-08-19T02:00:00.000Z",
    started_at: "2026-08-19T02:10:00.000Z",
    ended_at: null,
    job_count: 1,
    active_count: 1,
    execution_active_count: 1,
    root_status: "running",
    report_status: null,
    last_terminal_job_status: null,
    ...overrides,
  };
}

test("Shanghai calendar windows cover today and the previous six days", () => {
  const window = dashboardWindow(NOW);
  assert.equal(shanghaiYmd(NOW), "2026-08-19");
  assert.deepEqual(window.days, [
    "2026-08-13",
    "2026-08-14",
    "2026-08-15",
    "2026-08-16",
    "2026-08-17",
    "2026-08-18",
    "2026-08-19",
  ]);
  assert.equal(window.todayStart.toISOString(), shanghaiStartUtc("2026-08-19").toISOString());
  assert.equal(window.last7Start.toISOString(), shanghaiStartUtc("2026-08-13").toISOString());
  assert.equal(shiftYmd("2026-08-19", -1), "2026-08-18");
  assert.equal(dayKey("2026-08-18T16:30:00.000Z"), "2026-08-19");
  assert.equal(dayKey("2026-08-18T15:59:59.000Z"), "2026-08-18");
});

test("task classification follows active_count and does not treat last job success as complete", () => {
  assert.equal(classifyDashboardTask(task(), NOW), "running");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    ended_at: "2026-08-19T03:00:00.000Z",
    root_status: "succeeded",
  }), NOW), "completed");
  assert.equal(classifyDashboardTask(task({
    active_count: 1,
    ended_at: "2026-08-19T03:00:00.000Z",
    root_status: "succeeded",
  }), NOW), "running");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    job_count: 0,
    started_at: null,
    ended_at: null,
    root_status: "succeeded",
  }), NOW), "idle");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    ended_at: "2026-08-19T03:00:00.000Z",
    root_status: "failed",
  }), NOW), "failed");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    ended_at: "2026-09-14T10:09:30.000Z",
    root_status: "report_failed",
    report_status: "failed",
  }), NOW), "failed");
  assert.equal(classifyDashboardTask(task({
    status: "archived",
    active_count: 1,
  }), NOW), "archived");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    job_count: 1,
    started_at: null,
    ended_at: "2026-08-22T08:00:00.000Z",
    root_status: "active",
  }), NOW), "failed");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    job_count: 1,
    started_at: "2026-08-19T02:10:00.000Z",
    ended_at: "2026-08-19T03:00:00.000Z",
    root_status: "active",
  }), NOW), "idle");
  assert.equal(classifyDashboardTask(task({
    active_count: 0,
    execution_active_count: 0,
    target_json: { execution_control: { paused: true } },
  }), NOW), "paused");
});

test("overview aggregates totals, 7-day trend, top projects, and recent activity", () => {
  const overview = buildDashboardOverview({
    now: NOW,
    projects: [{ key: "active", count: 2 }, { key: "archived", count: 1 }],
    jobs: [{ key: "running", count: 2 }, { key: "succeeded", count: 5 }],
    findings: [{ key: "pending", count: 3 }, { key: "confirmed", count: 1 }],
    openNeedsHumanFindings: 0,
    tasks: [
      task({ id: "new-today", created_at: "2026-08-19T01:00:00.000Z", active_count: 1 }),
      task({
        id: "done-today",
        created_at: "2026-08-18T02:00:00.000Z",
        ended_at: "2026-08-19T01:30:00.000Z",
        active_count: 0,
        root_status: "succeeded",
      }),
      task({
        id: "old-idle",
        created_at: "2026-08-01T02:00:00.000Z",
        started_at: null,
        ended_at: null,
        job_count: 0,
        active_count: 0,
        root_status: null,
      }),
    ],
    findingCreatedAt: [
      "2026-08-19T01:10:00.000Z",
      "2026-08-13T02:00:00.000Z",
      "2026-08-01T02:00:00.000Z",
    ],
    activeProjects: [
      { id: "p-quiet", name: "静默", status: "active", active_jobs: 0, task_count: 4, finding_count: 9, last_activity_at: "2026-08-18T00:00:00.000Z" },
      { id: "p-hot", name: "热点", status: "active", active_jobs: 3, task_count: 2, finding_count: 1, last_activity_at: "2026-08-19T00:00:00.000Z" },
    ],
    recentActivity: [
      { id: "a1", kind: "finding", title: "旧发现", at: "2026-08-18T00:00:00.000Z", project_id: "p-quiet", project_name: "静默", canvas_id: "c1" },
      { id: "a2", kind: "job", title: "新运行", at: "2026-08-19T03:00:00.000Z", project_id: "p-hot", project_name: "热点", canvas_id: "c2", status: "running" },
    ],
  });

  assert.deepEqual(overview.totals, {
    projects: 3,
    tasks: 3,
    jobs: 7,
    findings: 4,
    open_needs_human_findings: 0,
    below_threshold_findings: 0,
    excluded_or_archived_findings: 0,
  });
  assert.equal(overview.distributions.tasks.find((item) => item.key === "running")?.count, 1);
  assert.equal(overview.distributions.tasks.find((item) => item.key === "completed")?.count, 1);
  assert.equal(overview.distributions.tasks.find((item) => item.key === "idle")?.count, 1);
  assert.deepEqual(overview.periods.today, { new_tasks: 1, completed_tasks: 1, new_findings: 1 });
  assert.deepEqual(overview.periods.last_7d, { new_tasks: 2, completed_tasks: 1, new_findings: 2 });
  assert.deepEqual(overview.trend_7d.find((day) => day.date === "2026-08-19"), {
    date: "2026-08-19",
    new_tasks: 1,
    completed_tasks: 1,
    new_findings: 1,
  });
  assert.deepEqual(overview.trend_7d.find((day) => day.date === "2026-08-13"), {
    date: "2026-08-13",
    new_tasks: 0,
    completed_tasks: 0,
    new_findings: 1,
  });
  assert.deepEqual(overview.active_projects.map((project) => project.id), ["p-hot", "p-quiet"]);
  assert.deepEqual(overview.recent_activity.map((item) => item.id), ["a2", "a1"]);
  assert.equal(fillDistribution(["a", "b"], [{ key: "b", count: 2 }, { key: "c", count: 9 }]).find((item) => item.key === "a")?.count, 0);
});

test("#1995 open_needs_human_findings stays separate from raw findings verify_status distribution", () => {
  const overview = buildDashboardOverview({
    now: NOW,
    projects: [{ key: "active", count: 1 }],
    jobs: [],
    findings: [
      { key: "needs_human", count: 3 },
      { key: "confirmed", count: 1 },
    ],
    openNeedsHumanFindings: 1,
    tasks: [],
    findingCreatedAt: [],
    activeProjects: [],
    recentActivity: [],
  });
  assert.equal(overview.totals.findings, 4);
  assert.equal(overview.totals.open_needs_human_findings, 1);
  assert.equal(
    overview.distributions.findings.find((item) => item.key === "needs_human")?.count,
    3,
    "原始 verify_status 分布必须保留全部 3 条 needs_human",
  );
});

test("#1821 dashboard task classification matches web lifecycle for started abnormal terminal jobs and negative cases", () => {
  const startedTerminal = {
    active_count: 0,
    execution_active_count: 0,
    job_count: 1,
    started_at: "2026-08-19T02:10:00.000Z",
    ended_at: "2026-08-19T03:00:00.000Z",
    root_status: "active",
    report_status: null,
  };
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, last_terminal_job_status: "failed" }), NOW), "failed");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, last_terminal_job_status: "orphan" }), NOW), "failed");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, last_terminal_job_status: "timeout" }), NOW), "failed");

  // Negative cases: cancelled, rerun succeeded, valid report, paused, active concurrent job.
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, last_terminal_job_status: "cancelled" }), NOW), "idle");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, job_count: 2, last_terminal_job_status: "succeeded" }), NOW), "unfinished");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, report_status: "succeeded", last_terminal_job_status: "failed" }), NOW), "completed");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, root_status: "succeeded", last_terminal_job_status: "orphan" }), NOW), "completed");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, target_json: { execution_control: { paused: true } }, last_terminal_job_status: "failed" }), NOW), "paused");
  assert.equal(classifyDashboardTask(task({ ...startedTerminal, active_count: 1, ended_at: null, last_terminal_job_status: "failed" }), NOW), "running");
});

test("#1916 dashboard task classification aligns pause drain and stale phase precedence with task list/detail", () => {
  const pausedTarget = { execution_control: { paused: true } };
  const endedBase = {
    active_count: 0,
    execution_active_count: 0,
    job_count: 1,
    started_at: "2026-08-19T02:10:00.000Z",
    ended_at: "2026-08-19T03:00:00.000Z",
    root_status: "active",
    report_status: null,
    last_terminal_job_status: null,
  };

  const cases: Array<{
    name: string;
    row: Partial<DashboardTaskRow>;
    expectedDashboard: string;
    expectedExecutionState: "running" | "pausing" | "paused";
  }> = [
    {
      name: "paused + pending=1, execution_active_count=0",
      row: {
        active_count: 1,
        execution_active_count: 0,
        started_at: null,
        ended_at: null,
        target_json: pausedTarget,
      },
      expectedDashboard: "paused",
      expectedExecutionState: "paused",
    },
    {
      name: "paused + pending=0, execution_active_count=0",
      row: {
        active_count: 0,
        execution_active_count: 0,
        job_count: 0,
        started_at: null,
        ended_at: null,
        root_status: null,
        target_json: pausedTarget,
      },
      expectedDashboard: "paused",
      expectedExecutionState: "paused",
    },
    {
      name: "paused + waiting_human=1 (execution_active_count=1)",
      row: {
        active_count: 1,
        execution_active_count: 1,
        ended_at: null,
        target_json: pausedTarget,
      },
      expectedDashboard: "pausing",
      expectedExecutionState: "pausing",
    },
    {
      name: "parallel drain: paused + pending=2, execution_active_count=1",
      row: {
        job_count: 3,
        active_count: 3,
        execution_active_count: 1,
        ended_at: null,
        target_json: pausedTarget,
      },
      expectedDashboard: "pausing",
      expectedExecutionState: "pausing",
    },
    {
      name: "failed + stale report_status=generating",
      row: {
        ...endedBase,
        report_status: "generating",
        last_terminal_job_status: "failed",
      },
      expectedDashboard: "failed",
      expectedExecutionState: "running",
    },
    {
      name: "failed + stale report_status=pending",
      row: {
        ...endedBase,
        report_status: "pending",
        last_terminal_job_status: "failed",
      },
      expectedDashboard: "failed",
      expectedExecutionState: "running",
    },
    {
      name: "failed + stale root_status=reporting",
      row: {
        ...endedBase,
        root_status: "reporting",
        last_terminal_job_status: "failed",
      },
      expectedDashboard: "failed",
      expectedExecutionState: "running",
    },
    {
      name: "succeeded + stale root_status=analysis_complete + no report",
      row: {
        ...endedBase,
        root_status: "analysis_complete",
        report_status: null,
        last_terminal_job_status: "succeeded",
      },
      expectedDashboard: "unfinished",
      expectedExecutionState: "running",
    },
    {
      name: "succeeded + stale root_status=reporting + no report",
      row: {
        ...endedBase,
        root_status: "reporting",
        report_status: null,
        last_terminal_job_status: "succeeded",
      },
      expectedDashboard: "unfinished",
      expectedExecutionState: "running",
    },
    {
      name: "succeeded + root_status=succeeded + stale report_status=pending",
      row: {
        ...endedBase,
        root_status: "succeeded",
        report_status: "pending",
        last_terminal_job_status: "succeeded",
      },
      expectedDashboard: "completed",
      expectedExecutionState: "running",
    },
    {
      name: "active report generation without ended_at stays reporting",
      row: {
        ...endedBase,
        ended_at: null,
        report_status: "generating",
        last_terminal_job_status: "succeeded",
      },
      expectedDashboard: "reporting",
      expectedExecutionState: "running",
    },
    {
      name: "analysis_complete without ended_at stays analysis_complete",
      row: {
        ...endedBase,
        ended_at: null,
        root_status: "analysis_complete",
        last_terminal_job_status: "succeeded",
      },
      expectedDashboard: "analysis_complete",
      expectedExecutionState: "running",
    },
    {
      name: "completed report",
      row: {
        ...endedBase,
        report_status: "succeeded",
        last_terminal_job_status: "succeeded",
      },
      expectedDashboard: "completed",
      expectedExecutionState: "running",
    },
    {
      name: "scheduled waiting counts as running on dashboard even when paused gate is set",
      row: {
        active_count: 1,
        execution_active_count: 0,
        started_at: null,
        ended_at: null,
        target_json: {
          schedule: { start_at: "2026-08-20T00:00:00.000Z" },
          execution_control: { paused: true },
        },
      },
      expectedDashboard: "running",
      expectedExecutionState: "paused",
    },
    {
      name: "cancelled started job stays idle",
      row: {
        ...endedBase,
        last_terminal_job_status: "cancelled",
      },
      expectedDashboard: "idle",
      expectedExecutionState: "running",
    },
  ];

  for (const item of cases) {
    const row = task(item.row);
    assert.equal(classifyDashboardTask(row, NOW), item.expectedDashboard, item.name);
    assert.equal(
      projectTaskExecution({
        target_json: row.target_json,
        execution_active_count: row.execution_active_count,
        pending_count: Math.max(0, row.active_count - row.execution_active_count),
      }).execution_state,
      item.expectedExecutionState,
      `${item.name} execution_state`,
    );
  }
});
