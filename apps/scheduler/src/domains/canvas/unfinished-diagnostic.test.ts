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
  assert.match(diag.stop_reason, /最后结束的运行成功.*暂无完成记录或报告/);
  assert.match(diag.last_progress_source, /00000000.*成功.*最后创建的运行.*失败/);
  assert.match(diag.missing_evidence ?? "", /缺少完成记录或有效报告/);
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
  assert.match(cancelled.stop_reason, /已取消/);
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
    open_human_request_count: 1,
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
  assert.match(archived.stop_reason, /任务已归档/);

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
  assert.match(archivedUnsettled.stop_reason, /已归档，仍有未结清外部操作/);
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
  assert.match(staleGeneratingFailed.missing_evidence ?? "", /generating.*当前无活动运行/);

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
  assert.match(staleGeneratingSucceeded.missing_evidence ?? "", /当前无活动运行/);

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

test("#1918 只读诊断：区分开放人工请求、已回复待自动续接、平台完成恢复移交与未归因等待", () => {
  const base = {
    status: "active",
    execution_state: "running",
    active_count: 1,
    job_count: 2,
    started_at: "2026-12-28T01:00:00Z",
    ended_at: null,
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_A,
    last_terminal_job_status: "succeeded",
    last_job_id: JOB_B,
    last_job_status: "running",
  };

  // 1) 真实开放人工请求（正例）
  const openHuman = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 1,
    answered_human_resume_count: 0,
    platform_recovery_wait_count: 0,
  });
  UnfinishedTaskDiagnostic.parse(openHuman);
  assert.equal(openHuman.kind, "waiting_human");
  assert.equal(openHuman.blocker, "WAITING_HUMAN_RESPONSE");
  assert.equal(openHuman.owner, "任务负责人");
  assert.equal(openHuman.authorizes_retry, false);

  // 1b) 开放人工请求叠加真实未结清外部操作：不隐藏未结清事实，也不丢失待人工入口
  const openHumanWithUnsettled = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 1,
    has_unsettled_effect: true,
  });
  UnfinishedTaskDiagnostic.parse(openHumanWithUnsettled);
  assert.equal(openHumanWithUnsettled.kind, "waiting_human");
  assert.equal(openHumanWithUnsettled.owner, "任务负责人");
  assert.match(openHumanWithUnsettled.stop_reason, /未结清外部操作/);
  assert.match(openHumanWithUnsettled.missing_evidence ?? "", /外部操作结算回执/);

  // 2) 已回复等待自动续接
  const answered = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 0,
    answered_human_resume_count: 1,
    platform_recovery_wait_count: 0,
    last_job_status: "waiting_human",
  });
  UnfinishedTaskDiagnostic.parse(answered);
  assert.equal(answered.kind, "answered_human_resuming");
  assert.equal(answered.blocker, "HUMAN_RESPONSE_PENDING_RESUME");
  assert.equal(answered.owner, "平台自动恢复");
  assert.match(answered.stop_reason, /已回复.*自动续接/);

  // 3) 平台完成恢复移交（无人工请求，含未结清外部效果时仍归平台自动恢复并明确严禁重放）
  const recovery = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 0,
    answered_human_resume_count: 0,
    platform_recovery_wait_count: 1,
    has_unsettled_effect: true,
    last_job_status: "waiting_human",
  });
  UnfinishedTaskDiagnostic.parse(recovery);
  assert.equal(recovery.kind, "platform_recovery_wait");
  assert.equal(recovery.blocker, "PLATFORM_COMPLETION_RECOVERY");
  assert.equal(recovery.owner, "平台自动恢复");
  assert.match(recovery.missing_evidence ?? "", /严禁自动重放/);

  // 4) 暂停叠加开放人工请求：仍突出待人工，避免漏掉可回复问题
  const pausedOpen = deriveUnfinishedTaskDiagnostic({
    ...base,
    execution_state: "pausing",
    execution_active_count: 1,
    waiting_human_count: 1,
    open_human_request_count: 1,
  });
  UnfinishedTaskDiagnostic.parse(pausedOpen);
  assert.equal(pausedOpen.kind, "waiting_human");
  assert.equal(pausedOpen.owner, "任务负责人");

  // 5) 并发较早 Job 等待人工、最新 Job 运行中或已结束
  const concurrentEarlierWaiting = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 1,
    last_job_status: "running",
  });
  UnfinishedTaskDiagnostic.parse(concurrentEarlierWaiting);
  assert.equal(concurrentEarlierWaiting.kind, "waiting_human");
  assert.equal(concurrentEarlierWaiting.owner, "任务负责人");

  // 6a) 纯网关用量待核实（has_unsettled_effect=false）+ 未归因 waiting_human：不得误报自动恢复或待人工
  const unattributed = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 0,
    answered_human_resume_count: 0,
    platform_recovery_wait_count: 0,
    has_unsettled_effect: false,
    last_job_status: "waiting_human",
  });
  UnfinishedTaskDiagnostic.parse(unattributed);
  assert.equal(unattributed.kind, "waiting_state_unattributed");
  assert.equal(unattributed.blocker, "WAITING_STATE_UNATTRIBUTED");
  assert.equal(unattributed.owner, "平台管理员");
  assert.match(unattributed.stop_reason, /待核对/);
  assert.doesNotMatch(unattributed.stop_reason, /自动恢复/);

  // 6b) Issue #1918 回放：无开放问题 + 无恢复移交回执 + 存在未结清外部操作 -> 平台管理员核对回执
  const replay = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 1,
    open_human_request_count: 0,
    answered_human_resume_count: 0,
    platform_recovery_wait_count: 0,
    has_unsettled_effect: true,
    last_job_status: "waiting_human",
  });
  UnfinishedTaskDiagnostic.parse(replay);
  assert.equal(replay.kind, "unsettled_effect");
  assert.equal(replay.blocker, "EXTERNAL_EFFECT_UNSETTLED");
  assert.equal(replay.owner, "平台管理员");

  // 6c) 仅 last_job_status='waiting_human' 但等待计数均为 0 -> 不得伪造待人工
  const staleLastStatus = deriveUnfinishedTaskDiagnostic({
    ...base,
    waiting_human_count: 0,
    open_human_request_count: 0,
    last_job_status: "waiting_human",
  });
  assert.equal(staleLastStatus.kind, "none");
});

test("Plan v2 stopped state preserves terminal state and missing_evidence alongside Chinese stop_reason", () => {
  const missingOutput = deriveUnfinishedTaskDiagnostic({
    status: "active",
    execution_state: "running",
    active_count: 0,
    job_count: 2,
    started_at: "2026-12-28T01:00:00Z",
    ended_at: "2026-12-28T01:10:00Z",
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_A,
    last_terminal_job_status: "succeeded",
    last_job_id: JOB_A,
    last_job_status: "succeeded",
    target_json: {
      plan_objective: { status: "stopped" },
      plan_execution: { stop_reason: "missing_output" },
    },
  });
  UnfinishedTaskDiagnostic.parse(missingOutput);
  assert.equal(missingOutput.kind, "succeeded_unreported");
  assert.equal(missingOutput.blocker, "MISSING_COMPLETION_OR_REPORT");
  assert.equal(
    missingOutput.stop_reason,
    "最后结束的运行成功，暂无完成记录或报告；历史计划状态：前置子任务缺少留存输出，后续阶段已停止",
  );
  assert.equal(missingOutput.missing_evidence, "缺少完成记录或有效报告");
  assert.doesNotMatch(missingOutput.stop_reason, /missing_output/);

  const cancelledWithEarlierPlanStop = deriveUnfinishedTaskDiagnostic({
    status: "active",
    execution_state: "running",
    active_count: 0,
    job_count: 2,
    started_at: "2026-12-28T01:00:00Z",
    ended_at: "2026-12-28T01:10:00Z",
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_B,
    last_terminal_job_status: "cancelled",
    last_job_id: JOB_B,
    last_job_status: "cancelled",
    target_json: {
      plan_objective: { status: "stopped" },
      plan_execution: { stop_reason: "missing_output" },
    },
  });
  UnfinishedTaskDiagnostic.parse(cancelledWithEarlierPlanStop);
  assert.equal(cancelledWithEarlierPlanStop.kind, "cancelled_unreported");
  assert.equal(cancelledWithEarlierPlanStop.blocker, "EXECUTION_CANCELLED");
  assert.equal(
    cancelledWithEarlierPlanStop.stop_reason,
    "最后结束的运行已取消，暂无有效报告；历史计划状态：前置子任务缺少留存输出，后续阶段已停止",
  );
  assert.equal(cancelledWithEarlierPlanStop.missing_evidence, "缺少取消后处置决定或有效报告");

  const failedWithPlanStop = deriveUnfinishedTaskDiagnostic({
    status: "active",
    execution_state: "running",
    active_count: 0,
    job_count: 2,
    started_at: "2026-12-28T01:00:00Z",
    ended_at: "2026-12-28T01:10:00Z",
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_B,
    last_terminal_job_status: "failed",
    last_job_id: JOB_B,
    last_job_status: "failed",
    target_json: {
      plan_objective: { status: "stopped" },
      plan_execution: { stop_reason: "budget_exhausted" },
    },
  });
  UnfinishedTaskDiagnostic.parse(failedWithPlanStop);
  assert.equal(failedWithPlanStop.kind, "interrupted");
  assert.equal(failedWithPlanStop.blocker, "EXECUTION_FAILED");
  assert.equal(
    failedWithPlanStop.stop_reason,
    "最后结束的运行失败，当前无后续运行；历史计划状态：执行预算已耗尽，后续阶段已停止",
  );
  assert.equal(failedWithPlanStop.missing_evidence, "待核对运行回执与权限预算");

  const unknownReasonNoTerminal = deriveUnfinishedTaskDiagnostic({
    status: "active",
    execution_state: "running",
    active_count: 0,
    job_count: 0,
    started_at: null,
    ended_at: null,
    root_status: "active",
    report_status: null,
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    last_job_id: null,
    last_job_status: null,
    target_json: {
      plan_objective: { status: "stopped" },
      plan_execution: { stop_reason: "custom_internal_code" },
    },
  });
  UnfinishedTaskDiagnostic.parse(unknownReasonNoTerminal);
  assert.equal(
    unknownReasonNoTerminal.stop_reason,
    "当前无活动运行；历史计划状态：执行计划已停止，后续阶段未继续派发",
  );
  assert.equal(unknownReasonNoTerminal.missing_evidence, "缺少有效报告或任务完成记录。");
  assert.doesNotMatch(unknownReasonNoTerminal.stop_reason, /custom_internal_code/);
});
