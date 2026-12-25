import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  TASK_RUNNING_JOB_STATUS,
  canvasExecutionIsPaused,
  projectHasRunningJob,
  projectTaskExecution,
  readTaskExecutionControl,
  setTaskExecutionControl,
  taskExecutionProjection,
  taskExecutionState,
} from "./task-execution-control.js";

test("execution control is absent-by-default and preserves unrelated target fields", () => {
  assert.equal(canvasExecutionIsPaused({ goal: "audit" }), false);
  assert.deepEqual(readTaskExecutionControl({}), {
    paused: false,
    paused_at: null,
    paused_by: null,
    reason: null,
  });

  const paused = setTaskExecutionControl(
    { goal: "audit", schedule: { start_at: "2026-08-20T00:00:00.000Z" } },
    true,
    "user-1",
    new Date("2026-08-18T09:00:00.000Z"),
  );
  assert.deepEqual(paused, {
    goal: "audit",
    schedule: { start_at: "2026-08-20T00:00:00.000Z" },
    execution_control: {
      paused: true,
      paused_at: "2026-08-18T09:00:00.000Z",
      paused_by: "user-1",
      reason: "manual_pause",
    },
  });
});

test("paused execution drains only running-side statuses, not durable pending jobs", () => {
  const target = setTaskExecutionControl({}, true, "operator");
  assert.equal(taskExecutionState(target, 2), "pausing");
  assert.equal(taskExecutionState(target, 0), "paused");
  assert.deepEqual(taskExecutionProjection("4a74cfad-f6f8-4772-9e6d-3a303d2f2fe4", target, 0, 3, true), {
    canvas_id: "4a74cfad-f6f8-4772-9e6d-3a303d2f2fe4",
    execution_state: "paused",
    active_count: 0,
    pending_count: 3,
    changed: true,
  });
});

test("start clears only execution control and does not clear a schedule", () => {
  const scheduled = {
    schedule: { start_at: "2026-08-20T00:00:00.000Z" },
    execution_control: {
      paused: true,
      paused_at: "2026-08-18T09:00:00.000Z",
      paused_by: "operator",
      reason: "manual_pause",
    },
  };
  const started = setTaskExecutionControl(scheduled, false, "operator");
  assert.deepEqual(started.schedule, scheduled.schedule);
  assert.deepEqual(readTaskExecutionControl(started), {
    paused: false,
    paused_at: null,
    paused_by: null,
    reason: null,
  });
  assert.equal(taskExecutionState(started, 0), "running");
});

test("#1761 projectTaskExecution distinguishes actual running jobs from waiting, preparing, pausing, and unknown", () => {
  assert.equal(TASK_RUNNING_JOB_STATUS, "running");

  // 成对回归：同画布最新一项均为 waiting_human、execution_active_count 均为 2、execution_state 均为 running
  const runningAndWaiting = projectTaskExecution({
    id: "canvas-running-and-waiting",
    target_json: {},
    active_count: 2,
    execution_active_count: 2,
    pending_count: 0,
    last_job_status: "waiting_human",
    has_running_job: true,
  });
  const waitingOnly = projectTaskExecution({
    id: "canvas-waiting-only",
    target_json: {},
    active_count: 2,
    execution_active_count: 2,
    pending_count: 0,
    last_job_status: "waiting_human",
    has_running_job: false,
  });
  assert.equal(runningAndWaiting.execution_state, "running");
  assert.equal(waitingOnly.execution_state, "running");
  assert.equal(runningAndWaiting.execution_active_count, 2);
  assert.equal(waitingOnly.execution_active_count, 2);
  assert.equal(runningAndWaiting.has_running_job, true);
  assert.equal(waitingOnly.has_running_job, false);

  // 反例：仅 claimed / provisioning 不得计为实际运行中
  const preparingOnly = projectTaskExecution({
    id: "canvas-preparing",
    target_json: {},
    active_count: 2,
    execution_active_count: 2,
    pending_count: 0,
    last_job_status: "provisioning",
    has_running_job: false,
  });
  assert.equal(preparingOnly.execution_state, "running");
  assert.equal(preparingOnly.execution_active_count, 2);
  assert.equal(preparingOnly.has_running_job, false);

  // 已请求暂停，但仍有工作处于 running：保留 pausing 与 has_running_job=true
  const pausedTarget = setTaskExecutionControl({}, true, "operator");
  const pausingWithRunning = projectTaskExecution({
    id: "canvas-pausing-running",
    target_json: pausedTarget,
    active_count: 2,
    execution_active_count: 2,
    pending_count: 0,
    has_running_job: true,
  });
  assert.equal(pausingWithRunning.execution_state, "pausing");
  assert.equal(pausingWithRunning.has_running_job, true);

  // 已请求暂停，仅剩等待人工/准备收尾且无 running：has_running_job=false
  const pausingWithoutRunning = projectTaskExecution({
    id: "canvas-pausing-waiting",
    target_json: pausedTarget,
    active_count: 1,
    execution_active_count: 1,
    pending_count: 0,
    has_running_job: false,
  });
  assert.equal(pausingWithoutRunning.execution_state, "pausing");
  assert.equal(pausingWithoutRunning.has_running_job, false);

  // 已暂停且无执行：has_running_job=false
  const pausedSettled = projectTaskExecution({
    id: "canvas-paused",
    target_json: pausedTarget,
    active_count: 1,
    execution_active_count: 0,
    pending_count: 1,
    has_running_job: false,
  });
  assert.equal(pausedSettled.execution_state, "paused");
  assert.equal(pausedSettled.has_running_job, false);

  // 缺值或 null 必须保留未知，严禁静默伪造为 false
  assert.equal(projectHasRunningJob(undefined), undefined);
  assert.equal(projectHasRunningJob(null), undefined);
  assert.equal(projectHasRunningJob(1), undefined);
  assert.equal(projectHasRunningJob(true), true);
  assert.equal(projectHasRunningJob(false), false);

  const missingField = projectTaskExecution({
    id: "canvas-missing",
    target_json: {},
    active_count: 1,
    execution_active_count: 1,
    pending_count: 0,
  });
  assert.equal(Object.hasOwn(missingField, "has_running_job"), false);
  assert.equal(missingField.has_running_job, undefined);

  const nullField = projectTaskExecution({
    id: "canvas-null",
    target_json: {},
    active_count: 1,
    execution_active_count: 1,
    pending_count: 0,
    has_running_job: null,
  });
  assert.equal(nullField.has_running_job, null);
});

test("#1761 canvas list/detail/summary/delta SQL projections compute has_running_job strictly from status='running'", () => {
  const routesSource = readFileSync(
    path.resolve(import.meta.dirname, "./domains/canvas/routes.ts"),
    "utf8",
  );
  const matches = routesSource.match(
    /EXISTS\s*\(\s*SELECT 1 FROM jobs j\s+WHERE j\.canvas_id = (?:c|canvases)\.id AND j\.status = 'running'\s*\)\s+AS has_running_job/gu,
  );
  assert.equal(matches?.length, 4, "list/detail/summary/delta 四处画布只读查询均须严格按 status='running' 投影 has_running_job");
});

test("#1821 canvas list/detail/summary/delta and dashboard SQL projections compute last_terminal_job_status deterministically", () => {
  const pattern =
    /\(SELECT j\.status FROM jobs j\s+WHERE j\.canvas_id = (?:c|canvases)\.id\s+AND j\.status NOT IN \('pending','claimed','provisioning','running','waiting_human'\)\s+ORDER BY\s+COALESCE\(j\.finished_at, j\.created_at\) DESC,\s+CASE j\.status WHEN 'orphan' THEN 0 WHEN 'failed' THEN 1 WHEN 'timeout' THEN 2 WHEN 'cancelled' THEN 3 ELSE 4 END ASC,\s+j\.created_at DESC,\s+j\.id DESC\s+LIMIT 1\) AS last_terminal_job_status/gu;
  const routesSource = readFileSync(
    path.resolve(import.meta.dirname, "./domains/canvas/routes.ts"),
    "utf8",
  );
  const dashboardSource = readFileSync(
    path.resolve(import.meta.dirname, "./domains/dashboard/overview.ts"),
    "utf8",
  );
  assert.equal(routesSource.match(pattern)?.length, 4, "list/detail/summary/delta 四处画布只读查询均须投影 last_terminal_job_status");
  assert.equal(dashboardSource.match(pattern)?.length, 1, "仪表盘任务概览查询须使用一致的 last_terminal_job_status 投影");
});
