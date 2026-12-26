import assert from "node:assert/strict";
import test from "node:test";
import { UnfinishedTaskDiagnostic } from "@deepsonar/shared-types";
import { deriveUnfinishedTaskDiagnostic } from "./unfinished-diagnostic.js";

const JOB_A = "00000000-0000-4000-8000-00000000000a";
const JOB_B = "00000000-0000-4000-8000-00000000000b";

test("#1822 只读诊断：区分创建顺序与结束顺序，并明确无完成记录的成功态", () => {
  // A 先创建后结束（succeeded），B 后创建先结束（failed）
  const diag = deriveUnfinishedTaskDiagnostic({
    status: "active",
    execution_state: "running",
    active_count: 0,
    job_count: 2,
    started_at: "2026-12-20T01:00:00Z",
    ended_at: "2026-12-20T01:10:00Z",
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_A,
    last_terminal_job_status: "succeeded",
    last_job_id: JOB_B,
    last_job_status: "failed",
  });
  UnfinishedTaskDiagnostic.parse(diag);
  assert.equal(diag.kind, "succeeded_unreported");
  assert.equal(diag.created_vs_finished_diverged, true);
  assert.equal(diag.last_terminal_job_id, JOB_A);
  assert.equal(diag.last_terminal_job_status, "succeeded");
  assert.equal(diag.last_created_job_id, JOB_B);
  assert.equal(diag.last_created_job_status, "failed");
  assert.equal(diag.read_only, true);
  assert.equal(diag.authorizes_retry, false);
  assert.match(diag.stop_reason, /最后结束的运行成功.*尚无完成记录/);
  assert.match(diag.last_progress_source, /00000000.*成功.*最后创建的运行.*失败/);
  assert.match(diag.missing_evidence ?? "", /root_status=succeeded|report_status=succeeded/);
});

test("#1822 只读诊断：覆盖失败/失联/超时/取消/从未开始失败/暂停/等待人工/未结清外部效果", () => {
  const base = {
    status: "active",
    execution_state: "running",
    active_count: 0,
    job_count: 1,
    started_at: "2026-12-20T01:00:00Z",
    ended_at: "2026-12-20T01:10:00Z",
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_A,
    last_job_id: JOB_A,
  };

  for (const [status, blocker] of [
    ["failed", "EXECUTION_FAILED"],
    ["orphan", "EXECUTION_ORPHANED"],
    ["timeout", "EXECUTION_TIMEOUT"],
  ] as const) {
    const diag = deriveUnfinishedTaskDiagnostic({
      ...base,
      last_terminal_job_status: status,
      last_job_status: status,
    });
    assert.equal(diag.kind, "interrupted");
    assert.equal(diag.blocker, blocker);
    assert.equal(diag.authorizes_retry, false);
    assert.equal(diag.read_only, true);
    assert.ok(diag.missing_evidence && diag.missing_evidence.length > 0);
  }

  const cancelled = deriveUnfinishedTaskDiagnostic({
    ...base,
    last_terminal_job_status: "cancelled",
    last_job_status: "cancelled",
  });
  assert.equal(cancelled.kind, "cancelled_unreported");
  assert.equal(cancelled.blocker, "EXECUTION_CANCELLED");
  assert.match(cancelled.stop_reason, /不得自动重放/);
  assert.equal(cancelled.authorizes_retry, false);

  const neverStarted = deriveUnfinishedTaskDiagnostic({
    ...base,
    started_at: null,
    last_terminal_job_status: "failed",
    last_job_status: "failed",
  });
  assert.equal(neverStarted.kind, "never_started_failed");
  assert.equal(neverStarted.blocker, "NEVER_STARTED_TERMINAL");
  assert.equal(neverStarted.authorizes_retry, false);

  const paused = deriveUnfinishedTaskDiagnostic({
    ...base,
    execution_state: "paused",
    last_terminal_job_status: "failed",
    last_job_status: "failed",
  });
  assert.equal(paused.kind, "paused");
  assert.equal(paused.owner, "操作员");

  const pausing = deriveUnfinishedTaskDiagnostic({
    ...base,
    execution_state: "pausing",
    execution_active_count: 2,
    active_count: 2,
    ended_at: null,
    last_terminal_job_status: null,
    last_job_status: "running",
  });
  assert.equal(pausing.kind, "paused");
  assert.match(pausing.stop_reason, /2 个运行/);

  const waiting = deriveUnfinishedTaskDiagnostic({
    ...base,
    active_count: 1,
    ended_at: null,
    waiting_human_count: 1,
    last_terminal_job_status: "failed",
    last_job_status: "waiting_human",
  });
  assert.equal(waiting.kind, "waiting_human");
  assert.equal(waiting.owner, "任务负责人");

  // 即使最后结束运行成功，存在未结清外部效果时必须优先告警且严禁重放
  const unsettled = deriveUnfinishedTaskDiagnostic({
    ...base,
    has_unsettled_effect: true,
    last_terminal_job_status: "succeeded",
    last_job_status: "succeeded",
  });
  assert.equal(unsettled.kind, "unsettled_effect");
  assert.equal(unsettled.owner, "平台管理员");
  assert.equal(unsettled.blocker, "EXTERNAL_EFFECT_UNSETTLED");
  assert.equal(unsettled.authorizes_retry, false);

  // 补入有效报告或归档后收口为 none
  const completed = deriveUnfinishedTaskDiagnostic({
    ...base,
    report_status: "succeeded",
    last_terminal_job_status: "succeeded",
    last_job_status: "succeeded",
  });
  assert.equal(completed.kind, "none");
  assert.equal(completed.blocker, null);

  const archived = deriveUnfinishedTaskDiagnostic({
    ...base,
    status: "archived",
    last_terminal_job_status: "failed",
    last_job_status: "failed",
  });
  assert.equal(archived.kind, "none");
  assert.match(archived.stop_reason, /不代表所有账目已结清/);

  // 归档但仍存在未结清外部效果：必须保留风险提示，不得等同于已结清
  const archivedUnsettled = deriveUnfinishedTaskDiagnostic({
    ...base,
    status: "archived",
    has_unsettled_effect: true,
    last_terminal_job_status: "succeeded",
    last_job_status: "succeeded",
  });
  assert.equal(archivedUnsettled.kind, "unsettled_effect");
  assert.equal(archivedUnsettled.owner, "平台管理员");
  assert.match(archivedUnsettled.stop_reason, /归档不代表已结清/);
  assert.equal(archivedUnsettled.authorizes_retry, false);

  // active_count=0 时历史 generating / reporting 标签不得再判为「正在生成报告」「无需处理」
  const staleGeneratingFailed = deriveUnfinishedTaskDiagnostic({
    ...base,
    report_status: "generating",
    last_terminal_job_status: "failed",
    last_job_status: "failed",
  });
  assert.equal(staleGeneratingFailed.kind, "interrupted");
  assert.notEqual(staleGeneratingFailed.owner, "无需处理");
  assert.doesNotMatch(staleGeneratingFailed.stop_reason, /正在生成报告/);
  assert.match(staleGeneratingFailed.missing_evidence ?? "", /generating.*不能证明报告仍在生成/);

  const staleGeneratingSucceeded = deriveUnfinishedTaskDiagnostic({
    ...base,
    root_status: "reporting",
    report_status: "generating",
    last_terminal_job_status: "succeeded",
    last_job_status: "succeeded",
  });
  assert.equal(staleGeneratingSucceeded.kind, "succeeded_unreported");
  assert.equal(staleGeneratingSucceeded.owner, "任务负责人");
  assert.doesNotMatch(staleGeneratingSucceeded.stop_reason, /正在生成报告/);
  assert.match(staleGeneratingSucceeded.missing_evidence ?? "", /不能证明报告仍在生成/);

  const stalePhaseNoTerminal = deriveUnfinishedTaskDiagnostic({
    ...base,
    job_count: 0,
    started_at: null,
    ended_at: null,
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    last_job_id: null,
    last_job_status: null,
    report_status: "generating",
  });
  assert.notEqual(stalePhaseNoTerminal.owner, "无需处理");
  assert.equal(stalePhaseNoTerminal.blocker, "MISSING_COMPLETION_OR_REPORT");
  assert.doesNotMatch(stalePhaseNoTerminal.stop_reason, /正在生成报告/);
});
