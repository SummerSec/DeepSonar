import assert from "node:assert/strict";
import test from "node:test";
import { deriveTaskLifecycle } from "./task-lifecycle.js";

test("active rollup wins over a newer succeeded Job", () => {
  const lifecycle = deriveTaskLifecycle({
    activeCount: 1,
    jobCount: 2,
    jobs: [{ status: "running" }, { status: "succeeded" }],
    rootStatus: "succeeded",
    endedAt: "2026-08-04T00:00:00.000Z",
  });
  assert.equal(lifecycle.status, "running");
  assert.equal(lifecycle.isActive, true);
  assert.equal(lifecycle.activeCount, 1);
  assert.equal(lifecycle.endedAt, "2026-08-04T00:00:00.000Z");
});

test("root completion is still running while active_count is non-zero", () => {
  assert.equal(
    deriveTaskLifecycle({ activeCount: 2, jobCount: 3, rootStatus: "succeeded" }).status,
    "running",
  );
});

test("authoritative zero active_count clears a stale visible running Job", () => {
  const lifecycle = deriveTaskLifecycle({
    activeCount: 0,
    jobCount: 1,
    jobs: [{ status: "running" }],
    rootStatus: "succeeded",
    startedAt: "2026-08-04T00:00:00.000Z",
    endedAt: "2026-08-04T00:00:00.000Z",
  });
  assert.equal(lifecycle.status, "completed");
  assert.equal(lifecycle.activeCount, 0);
});

test("current active Job is detected when the rollup is stale", () => {
  const lifecycle = deriveTaskLifecycle({ jobs: [{ status: "waiting_human" }], jobCount: 1 });
  assert.equal(lifecycle.status, "running");
  assert.equal(lifecycle.activeCount, 1);
  assert.match(lifecycle.reason, /等待人工/);
});

test("completed tasks retain their ended timestamp", () => {
  const lifecycle = deriveTaskLifecycle({
    activeCount: 0,
    jobCount: 2,
    rootStatus: "succeeded",
    startedAt: "2026-08-04T01:00:00.000Z",
    endedAt: "2026-08-04T01:02:03.000Z",
  });
  assert.equal(lifecycle.status, "completed");
  assert.equal(lifecycle.isActive, false);
  assert.equal(lifecycle.endedAt, "2026-08-04T01:02:03.000Z");
});

test("a never-started terminal rollup is failed, not completed", () => {
  const lifecycle = deriveTaskLifecycle({ jobCount: 1, endedAt: "2026-08-04T01:02:03.000Z" });
  assert.equal(lifecycle.status, "failed");
  assert.equal(lifecycle.isActive, false);
});

test("issue 292 sample: provision failure without started_at is not completed", () => {
  const lifecycle = deriveTaskLifecycle({
    activeCount: 0,
    jobCount: 1,
    startedAt: null,
    endedAt: "2026-08-22T08:00:00.000Z",
    rootStatus: "active",
    jobs: [{ status: "failed" }],
  });
  assert.equal(lifecycle.status, "failed");
  assert.equal(lifecycle.label, "失败");
  assert.equal(lifecycle.isActive, false);
});

test("governed completion still requires a real started_at", () => {
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 0,
      jobCount: 1,
      rootStatus: "succeeded",
      startedAt: null,
      endedAt: "2026-08-04T01:02:03.000Z",
    }).status,
    "failed",
  );
});

test("archived always wins over every execution signal", () => {
  assert.equal(
    deriveTaskLifecycle({
      status: "archived",
      activeCount: 1,
      rootStatus: "failed",
      executionState: "pausing",
    }).status,
    "archived",
  );
});

test("execution pause projects draining and settled phases without counting pending as drain work", () => {
  const pausing = deriveTaskLifecycle({
    activeCount: 3,
    executionState: "pausing",
    executionActiveCount: 1,
    pendingCount: 2,
  });
  assert.equal(pausing.status, "pausing");
  assert.equal(pausing.label, "暂停中");
  assert.equal(pausing.isActive, true);

  const paused = deriveTaskLifecycle({
    activeCount: 2,
    executionState: "paused",
    executionActiveCount: 0,
    pendingCount: 2,
  });
  assert.equal(paused.status, "paused");
  assert.equal(paused.label, "已暂停");
  assert.equal(paused.isActive, false);
});

test("a canvas with no Jobs is idle", () => {
  const lifecycle = deriveTaskLifecycle({ rootStatus: null, reportStatus: null, jobCount: 0 });
  assert.equal(lifecycle.status, "idle");
  assert.equal(lifecycle.hasJobs, false);
});

test("a no-job root success marker remains idle", () => {
  const lifecycle = deriveTaskLifecycle({ rootStatus: "succeeded", reportStatus: "succeeded", jobCount: 0 });
  assert.equal(lifecycle.status, "idle");
  assert.equal(lifecycle.hasJobs, false);
  assert.equal(lifecycle.endedAt, null);
});

test("a success marker without a terminal timestamp is not completed", () => {
  assert.equal(deriveTaskLifecycle({ rootStatus: "succeeded", jobCount: 1, activeCount: 0 }).status, "idle");
});

test("a pending root before first execution is not mislabeled as reporting", () => {
  assert.equal(deriveTaskLifecycle({ rootStatus: "pending", jobCount: 1 }).status, "idle");
});

test("report and root failures are surfaced before terminal success", () => {
  assert.equal(deriveTaskLifecycle({ jobCount: 1, rootStatus: "failed" }).status, "failed");
  assert.equal(deriveTaskLifecycle({ jobCount: 1, rootStatus: "succeeded", reportStatus: "failed" }).status, "failed");
});

test("report_failed root with active=0 is failed, not stuck reporting", () => {
  const lifecycle = deriveTaskLifecycle({
    activeCount: 0,
    jobCount: 2,
    rootStatus: "report_failed",
    reportStatus: "failed",
    startedAt: "2026-09-14T10:00:00.000Z",
    endedAt: "2026-09-14T10:09:30.000Z",
  });
  assert.equal(lifecycle.status, "failed");
  assert.equal(lifecycle.label, "失败");
  assert.equal(lifecycle.isActive, false);
});

test("a failure is not hidden when the canvas has no visible Jobs", () => {
  assert.equal(deriveTaskLifecycle({ jobCount: 0, rootStatus: "failed" }).status, "failed");
});

test("report generation outranks a successful root phase", () => {
  assert.equal(
    deriveTaskLifecycle({ jobCount: 2, rootStatus: "succeeded", reportStatus: "pending" }).status,
    "reporting",
  );
});

test("ended_at after a real start is not completed without root or report success", () => {
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 0,
      jobCount: 1,
      startedAt: "2026-08-04T00:00:00.000Z",
      endedAt: "2026-08-04T01:02:03.000Z",
      rootStatus: "active",
    }).status,
    "idle",
  );
});

test("never-started cancelled or timed-out Jobs are failed even without a rollup end", () => {
  assert.equal(
    deriveTaskLifecycle({
      jobCount: 1,
      startedAt: null,
      jobs: [{ status: "timeout" }],
    }).status,
    "failed",
  );
  assert.equal(
    deriveTaskLifecycle({
      jobCount: 1,
      startedAt: null,
      endedAt: "2026-08-04T01:02:03.000Z",
      jobs: [{ status: "cancelled" }],
    }).status,
    "failed",
  );
  assert.equal(
    deriveTaskLifecycle({
      jobCount: 1,
      startedAt: null,
      endedAt: "2026-08-04T01:02:03.000Z",
      jobs: [{ status: "orphan" }],
    }).status,
    "failed",
  );
});

test("ended_at never converts a failed phase into completed", () => {
  assert.equal(
    deriveTaskLifecycle({
      jobCount: 1,
      rootStatus: "failed",
      endedAt: "2026-08-04T01:02:03.000Z",
    }).status,
    "failed",
  );
});

test("list summary root/report fields map to the same task phase as the workbench", () => {
  const summary = {
    status: "active",
    active_count: 0,
    job_count: 2,
    root_status: "succeeded",
    report_status: "pending",
    ended_at: null,
  };
  assert.equal(
    deriveTaskLifecycle({
      status: summary.status,
      activeCount: summary.active_count,
      jobCount: summary.job_count,
      rootStatus: summary.root_status,
      reportStatus: summary.report_status,
      endedAt: summary.ended_at,
    }).status,
    "reporting",
  );
});

test("analysis complete and report generation remain explicit phases", () => {
  assert.equal(
    deriveTaskLifecycle({ jobCount: 1, rootStatus: "analysis_complete" }).status,
    "analysis_complete",
  );
  assert.equal(
    deriveTaskLifecycle({ jobCount: 1, rootStatus: "analysis_complete", reportStatus: "generating" }).status,
    "reporting",
  );
  assert.equal(
    deriveTaskLifecycle({ jobCount: 1, rootStatus: "reporting", reportStatus: "generating" }).status,
    "reporting",
  );
});

test("pending jobs before schedule start_at show scheduled (still active)", () => {
  const lifecycle = deriveTaskLifecycle({
    activeCount: 1,
    jobCount: 1,
    startedAt: null,
    scheduledStartAt: "2026-08-14T00:00:00.000Z",
    executionState: "paused",
    nowMs: Date.parse("2026-08-13T12:00:00.000Z"),
  });
  assert.equal(lifecycle.status, "scheduled");
  assert.equal(lifecycle.label, "定时等待");
  assert.equal(lifecycle.isActive, true);
});

test("schedule gate opens after start_at even without started_at", () => {
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 1,
      jobCount: 1,
      startedAt: null,
      scheduledStartAt: "2026-08-14T00:00:00.000Z",
      nowMs: Date.parse("2026-08-14T00:00:00.000Z"),
    }).status,
    "running",
  );
});

test("#1821 started task with no active work and failed/orphan/timeout terminal job is failed, not idle", () => {
  const base = {
    status: "active",
    activeCount: 0,
    jobCount: 1,
    executionState: "running" as const,
    rootStatus: "active",
    reportStatus: null,
    startedAt: "2026-12-20T01:00:00.000Z",
    endedAt: "2026-12-20T01:05:00.000Z",
  };

  const failed = deriveTaskLifecycle({ ...base, lastTerminalJobStatus: "failed" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.label, "运行失败");
  assert.equal(failed.isActive, false);
  assert.match(failed.reason, /失败/);

  const orphan = deriveTaskLifecycle({ ...base, lastTerminalJobStatus: "orphan" });
  assert.equal(orphan.status, "failed");
  assert.equal(orphan.label, "运行失联");
  assert.match(orphan.reason, /失联/);

  const timeout = deriveTaskLifecycle({ ...base, lastTerminalJobStatus: "timeout" });
  assert.equal(timeout.status, "failed");
  assert.equal(timeout.label, "运行超时");
  assert.match(timeout.reason, /超时/);

  // Never-started failure (#292) preserves its specific never-started reason even with lastTerminalJobStatus.
  const neverStarted = deriveTaskLifecycle({
    ...base,
    startedAt: null,
    lastTerminalJobStatus: "failed",
  });
  assert.equal(neverStarted.status, "failed");
  assert.match(neverStarted.reason, /真正开始前/);
});

test("#1821 negative cases: empty, paused, active concurrent, cancelled, rerun succeeded, and valid report are not overridden", () => {
  const startedBase = {
    status: "active",
    activeCount: 0,
    jobCount: 2,
    executionState: "running" as const,
    rootStatus: "active",
    reportStatus: null,
    startedAt: "2026-12-20T01:00:00.000Z",
    endedAt: "2026-12-20T01:10:00.000Z",
  };

  // Normal empty canvas stays idle.
  assert.equal(
    deriveTaskLifecycle({ status: "active", activeCount: 0, jobCount: 0, rootStatus: "active", lastTerminalJobStatus: null }).status,
    "idle",
  );
  // Paused / pausing stay paused / pausing even if latest terminal job failed.
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, executionState: "paused", lastTerminalJobStatus: "failed" }).status,
    "paused",
  );
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, executionState: "pausing", executionActiveCount: 1, lastTerminalJobStatus: "failed" }).status,
    "pausing",
  );
  // Active concurrent job or waiting_human stays running.
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, activeCount: 1, endedAt: null, lastTerminalJobStatus: "failed" }).status,
    "running",
  );
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, activeCount: 1, jobs: [{ status: "waiting_human" }], endedAt: null, lastTerminalJobStatus: "orphan" }).status,
    "running",
  );
  // Started then manually cancelled is not misclassified as abnormal failure.
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, lastTerminalJobStatus: "cancelled" }).status,
    "idle",
  );
  // Failed then rerun succeeded has latest terminal job succeeded -> not failed.
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, lastTerminalJobStatus: "succeeded" }).status,
    "unfinished",
  );
  // Valid report / governed completion is NEVER overridden by historical or auxiliary failed/orphan/timeout jobs.
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, rootStatus: "succeeded", lastTerminalJobStatus: "failed" }).status,
    "completed",
  );
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, reportStatus: "succeeded", lastTerminalJobStatus: "orphan" }).status,
    "completed",
  );
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, rootStatus: "succeeded", reportStatus: "succeeded", lastTerminalJobStatus: "timeout" }).status,
    "completed",
  );
  // activeCount=0 且 endedAt 已落账时，历史 reporting/analysis_complete 标签不得掩盖真实中断（#1822）。
  const staleReporting = deriveTaskLifecycle({ ...startedBase, rootStatus: "reporting", lastTerminalJobStatus: "failed" });
  assert.equal(staleReporting.status, "failed");
  assert.equal(staleReporting.interrupted, true);
  assert.equal(staleReporting.label, "运行失败");
  const staleAnalysis = deriveTaskLifecycle({ ...startedBase, rootStatus: "analysis_complete", lastTerminalJobStatus: "timeout" });
  assert.equal(staleAnalysis.status, "failed");
  assert.equal(staleAnalysis.interrupted, true);
  assert.equal(staleAnalysis.label, "运行超时");
  // 未进入终态且无权威零活动汇总时，reporting 与 analysis_complete 阶段仍被保留。
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, endedAt: null, rootStatus: "reporting", lastTerminalJobStatus: "failed" }).status,
    "reporting",
  );
  assert.equal(
    deriveTaskLifecycle({ ...startedBase, endedAt: null, rootStatus: "analysis_complete", lastTerminalJobStatus: "timeout" }).status,
    "analysis_complete",
  );
});


test("#1828 并发运行中一项成功不能证明整个任务已收尾", () => {
  const input = {
    activeCount: 0, jobCount: 2, rootStatus: "active", reportStatus: null,
    startedAt: "2026-12-01T00:00:00Z", endedAt: "2026-12-01T00:15:00Z",
    jobs: [{ status: "failed" }, { status: "succeeded" }], lastTerminalJobStatus: "succeeded",
  };
  for (const jobs of [input.jobs, [input.jobs[1]], []]) {
    const value = deriveTaskLifecycle({ ...input, jobs });
    assert.equal(value.status, "unfinished");
    assert.equal(value.label, "未收尾");
    assert.equal(value.interrupted, false);
    assert.equal(value.reason, "最后结束的运行成功，任务尚无完成记录或有效报告。");
  }
  assert.equal(deriveTaskLifecycle({ ...input, rootStatus: "succeeded" }).status, "completed");
  assert.equal(deriveTaskLifecycle({ ...input, reportStatus: "succeeded" }).status, "completed");
  assert.equal(deriveTaskLifecycle({ ...input, activeCount: 1 }).status, "running");
});

test("#1916 暂停排空与过期阶段判定与仪表盘口径一致", () => {
  const endedBase = {
    status: "active",
    activeCount: 0,
    executionActiveCount: 0,
    pendingCount: 0,
    jobCount: 1,
    startedAt: "2026-08-19T02:10:00.000Z",
    endedAt: "2026-08-19T03:00:00.000Z",
    rootStatus: "active",
    reportStatus: null,
    lastTerminalJobStatus: null,
  };

  assert.equal(
    deriveTaskLifecycle({
      activeCount: 1,
      executionActiveCount: 0,
      pendingCount: 1,
      jobCount: 1,
      startedAt: null,
      endedAt: null,
      executionState: "paused",
    }).status,
    "paused",
  );
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 0,
      executionActiveCount: 0,
      pendingCount: 0,
      jobCount: 0,
      startedAt: null,
      endedAt: null,
      executionState: "paused",
    }).status,
    "paused",
  );
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 1,
      executionActiveCount: 1,
      pendingCount: 0,
      jobCount: 1,
      jobs: [{ status: "waiting_human" }],
      executionState: "pausing",
    }).status,
    "pausing",
  );
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 3,
      executionActiveCount: 1,
      pendingCount: 2,
      jobCount: 3,
      executionState: "pausing",
    }).status,
    "pausing",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      reportStatus: "generating",
      lastTerminalJobStatus: "failed",
    }).status,
    "failed",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      rootStatus: "analysis_complete",
      reportStatus: null,
      lastTerminalJobStatus: "succeeded",
    }).status,
    "unfinished",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      rootStatus: "succeeded",
      reportStatus: "pending",
      lastTerminalJobStatus: "succeeded",
    }).status,
    "completed",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      endedAt: null,
      reportStatus: "generating",
      lastTerminalJobStatus: "succeeded",
    }).status,
    "reporting",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      endedAt: null,
      rootStatus: "analysis_complete",
      lastTerminalJobStatus: "succeeded",
    }).status,
    "analysis_complete",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      reportStatus: "succeeded",
      lastTerminalJobStatus: "succeeded",
    }).status,
    "completed",
  );
  assert.equal(
    deriveTaskLifecycle({
      activeCount: 1,
      executionActiveCount: 0,
      pendingCount: 1,
      jobCount: 1,
      startedAt: null,
      endedAt: null,
      scheduledStartAt: "2026-08-20T00:00:00.000Z",
      executionState: "paused",
      nowMs: Date.parse("2026-08-19T10:00:00.000+08:00"),
    }).status,
    "scheduled",
  );
  assert.equal(
    deriveTaskLifecycle({
      ...endedBase,
      lastTerminalJobStatus: "cancelled",
    }).status,
    "idle",
  );
});
