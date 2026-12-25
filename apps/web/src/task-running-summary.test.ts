import assert from "node:assert/strict";
import test from "node:test";
import type { CanvasSummary } from "./api";
import { ApiRequestError } from "./login-error";
import {
  RUNNING_METRIC_HELP_TEXT,
  classifyCanvasActualRunning,
  filterActualRunningCanvases,
  isTaskListAccessDeniedError,
  summarizeRunningCanvases,
} from "./task-running-summary";

function makeCanvas(
  id: string,
  overrides: Partial<CanvasSummary> = {},
): CanvasSummary {
  return {
    id,
    title: id,
    target_json: {},
    created_at: "2026-12-22T00:00:00.000Z",
    status: "active",
    archived_at: null,
    started_at: null,
    ended_at: null,
    job_count: 1,
    active_count: 1,
    execution_active_count: 1,
    pending_count: 0,
    has_running_job: false,
    execution_state: "running",
    root_status: null,
    report_status: null,
    latest_finished_job_id: null, latest_finished_job_status: null,
    finding_count: 0,
    confirmed_count: 0,
    last_job_id: null,
    last_job_status: null,
    last_job_priority: null,
    last_job_at: null,
    ...overrides,
  };
}

test("#1761 统计口径表：按画布精确区分实际运行中、等待、准备、暂停收尾、已暂停、空闲与结束", () => {
  assert.equal(
    RUNNING_METRIC_HELP_TEXT,
    "按画布计数。同一画布里多项工作同时执行，只计 1 个。只在等待的画布不计入。",
  );

  // 五画布验收样例 + 扩展反例
  const singleRunning = makeCanvas("A", {
    has_running_job: true,
    active_count: 1,
    execution_active_count: 1,
    last_job_status: "running",
  });
  const multiRunning = makeCanvas("B", {
    has_running_job: true,
    job_count: 3,
    active_count: 3,
    execution_active_count: 3,
    last_job_status: "running",
  });
  const runningPlusWaitingHuman = makeCanvas("R+W", {
    has_running_job: true,
    job_count: 2,
    active_count: 2,
    execution_active_count: 2,
    execution_state: "running",
    last_job_status: "waiting_human",
  });
  const waitingHumanOnly = makeCanvas("W+W", {
    has_running_job: false,
    job_count: 2,
    active_count: 2,
    execution_active_count: 2,
    execution_state: "running",
    last_job_status: "waiting_human",
  });
  const pendingOnly = makeCanvas("C", {
    has_running_job: false,
    active_count: 1,
    execution_active_count: 0,
    pending_count: 1,
    last_job_status: "pending",
  });
  const scheduledOnly = makeCanvas("E", {
    has_running_job: false,
    active_count: 1,
    execution_active_count: 0,
    pending_count: 1,
    target_json: { schedule: { start_at: "2099-01-01T00:00:00.000Z" } },
    last_job_status: "pending",
  });
  const preparingOnly = makeCanvas("Prep", {
    has_running_job: false,
    active_count: 2,
    execution_active_count: 2,
    execution_state: "running",
    last_job_status: "provisioning",
  });
  const pausingWithRunning = makeCanvas("PausingRun", {
    has_running_job: true,
    active_count: 1,
    execution_active_count: 1,
    execution_state: "pausing",
    last_job_status: "running",
  });
  const pausedWithoutRunning = makeCanvas("Paused", {
    has_running_job: false,
    active_count: 1,
    execution_active_count: 0,
    pending_count: 1,
    execution_state: "paused",
    last_job_status: "pending",
  });
  const idleOrEnded = makeCanvas("Ended", {
    has_running_job: false,
    active_count: 0,
    execution_active_count: 0,
    ended_at: "2026-12-22T01:00:00.000Z",
    root_status: "succeeded",
    last_job_status: "succeeded",
  });

  assert.equal(classifyCanvasActualRunning(singleRunning), "running");
  assert.equal(classifyCanvasActualRunning(multiRunning), "running");
  assert.equal(classifyCanvasActualRunning(runningPlusWaitingHuman), "running");
  assert.equal(classifyCanvasActualRunning(waitingHumanOnly), "not_running");
  assert.equal(classifyCanvasActualRunning(pendingOnly), "not_running");
  assert.equal(classifyCanvasActualRunning(scheduledOnly), "not_running");
  assert.equal(classifyCanvasActualRunning(preparingOnly), "not_running");
  assert.equal(classifyCanvasActualRunning(pausingWithRunning), "running");
  assert.equal(classifyCanvasActualRunning(pausedWithoutRunning), "not_running");
  assert.equal(classifyCanvasActualRunning(idleOrEnded), "not_running");

  const all = [
    singleRunning,
    multiRunning,
    runningPlusWaitingHuman,
    waitingHumanOnly,
    pendingOnly,
    scheduledOnly,
    preparingOnly,
    pausingWithRunning,
    pausedWithoutRunning,
    idleOrEnded,
  ];
  assert.deepEqual(summarizeRunningCanvases(all), {
    status: "known",
    count: 4,
    confirmedRunningCount: 4,
    unknownCount: 0,
  });
  assert.deepEqual(
    filterActualRunningCanvases(all).map((c) => c.id),
    ["A", "B", "R+W", "PausingRun"],
  );
});

test("#1761 合法空列表与全部非运行画布准确返回 0，而字段缺失或非布尔必须保持 unknown", () => {
  assert.deepEqual(summarizeRunningCanvases([]), {
    status: "known",
    count: 0,
    confirmedRunningCount: 0,
    unknownCount: 0,
  });

  const allWaiting = [
    makeCanvas("w1", { has_running_job: false, active_count: 2, execution_active_count: 2 }),
    makeCanvas("w2", { has_running_job: false, active_count: 1, pending_count: 1 }),
  ];
  assert.deepEqual(summarizeRunningCanvases(allWaiting), {
    status: "known",
    count: 0,
    confirmedRunningCount: 0,
    unknownCount: 0,
  });

  // 缺字段或 null 时绝不回退到 execution_active_count / last_job_status 冒充，也不得返回 0
  const missing = makeCanvas("missing", {
    has_running_job: undefined,
    active_count: 3,
    execution_active_count: 3,
    execution_state: "running",
    last_job_status: "running",
  });
  const nullish = {
    ...makeCanvas("nullish", { active_count: 1, execution_active_count: 1 }),
    has_running_job: null as unknown as boolean,
  };
  assert.equal(classifyCanvasActualRunning(missing), "unknown");
  assert.equal(classifyCanvasActualRunning(nullish), "unknown");
  assert.deepEqual(summarizeRunningCanvases([missing, nullish]), {
    status: "unknown",
    count: null,
    confirmedRunningCount: 0,
    unknownCount: 2,
  });
  assert.deepEqual(filterActualRunningCanvases([missing, nullish]), []);

  // 部分画布已知、部分未知时，总数保持 unknown（不能给出假精确数量），仅已确认集合可筛选
  const confirmed = makeCanvas("ok", { has_running_job: true });
  assert.deepEqual(summarizeRunningCanvases([confirmed, missing]), {
    status: "unknown",
    count: null,
    confirmedRunningCount: 1,
    unknownCount: 1,
  });
  assert.deepEqual(filterActualRunningCanvases([confirmed, missing]).map((c) => c.id), ["ok"]);
});

test("#1761 isTaskListAccessDeniedError 识别 401/403 鉴权与权限拒绝，不误判普通 500/网络失败", () => {
  assert.equal(
    isTaskListAccessDeniedError(new ApiRequestError({ method: "GET", path: "/projects/A/canvases", status: 403 })),
    true,
  );
  assert.equal(
    isTaskListAccessDeniedError(new ApiRequestError({ method: "GET", path: "/projects/A/canvases", status: 401 })),
    true,
  );
  assert.equal(
    isTaskListAccessDeniedError(Object.assign(new Error("/projects/A/canvases -> 403"), { status: 403 })),
    true,
  );
  assert.equal(
    isTaskListAccessDeniedError(new Error("/projects/A/canvases -> 403: PROJECT_SCOPE_FORBIDDEN")),
    true,
  );
  assert.equal(
    isTaskListAccessDeniedError(new Error("/projects/A/canvases -> 401: UNAUTHORIZED")),
    true,
  );
  assert.equal(
    isTaskListAccessDeniedError(Object.assign(new Error("/projects/A/canvases -> 500"), { status: 500 })),
    false,
  );
  assert.equal(isTaskListAccessDeniedError(new Error("刷新暂不可用")), false);
  assert.equal(isTaskListAccessDeniedError(new Error("network timeout")), false);
});
