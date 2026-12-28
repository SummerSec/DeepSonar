/**
 * 任务级只读未收尾/中断诊断（#1822）。
 *
 * 严格遵循以下不变量：
 * 1. 纯只读派生，不写入数据库，不触发任何重试、派发、会话恢复或外部请求；
 * 2. 清晰区分按结束时间选取的 `last_terminal_job_*` 与按创建时间选取的 `last_job_*`；
 * 3. 错误字符串与历史成功记录均绝不构成自动重试或重放授权。
 */
import type { UnfinishedTaskDiagnostic } from "@deepsonar/shared-types";

export interface UnfinishedTaskDiagnosticInput {
  status?: string | null;
  execution_state?: string | null;
  execution_active_count?: number | null;
  active_count?: number | null;
  job_count?: number | null;
  started_at?: string | Date | null;
  ended_at?: string | Date | null;
  root_status?: string | null;
  report_status?: string | null;
  last_terminal_job_id?: string | null;
  last_terminal_job_status?: string | null;
  last_job_id?: string | null;
  last_job_status?: string | null;
  waiting_human_count?: number | null;
  open_human_request_count?: number | null;
  answered_human_resume_count?: number | null;
  platform_recovery_wait_count?: number | null;
  has_unsettled_effect?: boolean | null;
  target_json?: unknown;
}

const PLAN_STOP_REASON_ZH: Record<string, string> = {
  missing_output: "前置子任务缺少留存输出，后续阶段已停止",
  budget_exhausted: "执行预算已耗尽，后续阶段已停止",
  dependency_failed: "前置依赖未成功，后续阶段已停止",
  upstream_failed: "前置依赖未成功，后续阶段已停止",
  attestation_failed: "结果核验未通过，后续阶段已停止",
  no_progress: "连续无新进展，后续阶段已停止",
  unknown_effect: "存在未确认外部操作，后续阶段已停止",
  cancelled: "子任务已取消，后续阶段已停止",
  timeout: "子任务超时，后续阶段已停止",
  failed: "子任务执行失败，后续阶段已停止",
};

function readStoppedPlanMessage(targetJson: unknown): string | null {
  if (!targetJson || typeof targetJson !== "object" || Array.isArray(targetJson)) return null;
  const target = targetJson as Record<string, unknown>;
  const execution = target.plan_execution && typeof target.plan_execution === "object" && !Array.isArray(target.plan_execution)
    ? target.plan_execution as Record<string, unknown>
    : null;
  const objective = target.plan_objective && typeof target.plan_objective === "object" && !Array.isArray(target.plan_objective)
    ? target.plan_objective as Record<string, unknown>
    : null;
  const stopReason = typeof execution?.stop_reason === "string" ? execution.stop_reason.trim().toLowerCase() : "";
  const objectiveStatus = typeof objective?.status === "string" ? objective.status.trim().toLowerCase() : "";
  if (stopReason && stopReason !== "complete") {
    return PLAN_STOP_REASON_ZH[stopReason] ?? "执行计划已停止，后续阶段未继续派发";
  }
  if (objectiveStatus === "stopped") {
    return "执行计划已停止，后续阶段未继续派发";
  }
  return null;
}

const JOB_STATUS_ZH: Record<string, string> = {
  pending: "排队中",
  claimed: "已领取",
  provisioning: "准备中",
  running: "运行中",
  waiting_human: "等待人工",
  succeeded: "成功",
  failed: "失败",
  timeout: "超时",
  cancelled: "已取消",
  orphan: "失联",
};

function norm(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isSuccess(value: string): boolean {
  return ["succeeded", "success", "completed", "complete"].includes(value);
}

function isReportPhase(value: string): boolean {
  return ["reporting", "pending", "generating"].includes(value);
}

function count(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function formatStatus(value: string | null | undefined): string {
  const key = norm(value);
  return JOB_STATUS_ZH[key] ?? (key || "未知");
}

function buildProgressSource(input: {
  lastTerminalJobId: string | null;
  lastTerminalJobStatus: string | null;
  lastCreatedJobId: string | null;
  lastCreatedJobStatus: string | null;
  diverged: boolean;
  jobCount: number;
}): string {
  if (input.lastTerminalJobId) {
    const base = `最后结束的运行（${input.lastTerminalJobId.slice(0, 8)}）状态为「${formatStatus(input.lastTerminalJobStatus)}」`;
    if (input.diverged && input.lastCreatedJobId) {
      return `${base}；另有一项最后创建的运行（${input.lastCreatedJobId.slice(0, 8)}）状态为「${formatStatus(input.lastCreatedJobStatus)}」，两者顺序不同`;
    }
    return base;
  }
  if (input.lastCreatedJobId) {
    return `尚无已结束运行；最后创建的运行（${input.lastCreatedJobId.slice(0, 8)}）状态为「${formatStatus(input.lastCreatedJobStatus)}」`;
  }
  return input.jobCount > 0 ? "存在运行记录，但缺少可用的运行编号" : "尚无运行记录";
}

export function deriveUnfinishedTaskDiagnostic(
  input: UnfinishedTaskDiagnosticInput,
): UnfinishedTaskDiagnostic {
  const canvasStatus = norm(input.status);
  const executionState = norm(input.execution_state);
  const activeCount = count(input.active_count);
  const executionActiveCount = count(input.execution_active_count);
  const jobCount = count(input.job_count);
  const waitingHumanCount = count(input.waiting_human_count);
  const openHumanRequestCount = count(input.open_human_request_count);
  const answeredHumanResumeCount = count(input.answered_human_resume_count);
  const platformRecoveryWaitCount = count(input.platform_recovery_wait_count);
  const unattributedWaitingCount = Math.max(
    0,
    waitingHumanCount - openHumanRequestCount - answeredHumanResumeCount - platformRecoveryWaitCount,
  );
  const hasUnsettledEffect = input.has_unsettled_effect === true;
  const hasStarted = Boolean(input.started_at);
  const hasEnded = Boolean(input.ended_at);
  const rootStatus = norm(input.root_status);
  const reportStatus = norm(input.report_status);
  const lastTerminalJobId = input.last_terminal_job_id ? String(input.last_terminal_job_id) : null;
  const lastTerminalJobStatus = input.last_terminal_job_status ? norm(input.last_terminal_job_status) : null;
  const lastCreatedJobId = input.last_job_id ? String(input.last_job_id) : null;
  const lastCreatedJobStatus = input.last_job_status ? norm(input.last_job_status) : null;
  const diverged = Boolean(lastTerminalJobId && lastCreatedJobId && lastTerminalJobId !== lastCreatedJobId);

  const base = {
    created_vs_finished_diverged: diverged,
    last_terminal_job_id: lastTerminalJobId,
    last_terminal_job_status: lastTerminalJobStatus,
    last_created_job_id: lastCreatedJobId,
    last_created_job_status: lastCreatedJobStatus,
    last_progress_source: buildProgressSource({
      lastTerminalJobId,
      lastTerminalJobStatus,
      lastCreatedJobId,
      lastCreatedJobStatus,
      diverged,
      jobCount,
    }),
    read_only: true as const,
    authorizes_retry: false as const,
  };

  // 归档任务仅在存在未结清外部操作时保留风险提醒；严禁自动重放。
  if (canvasStatus === "archived") {
    if (hasUnsettledEffect) {
      return {
        ...base,
        kind: "unsettled_effect",
        stop_reason: "已归档，仍有未结清外部操作",
        blocker: "EXTERNAL_EFFECT_UNSETTLED",
        available_actions: ["核对外部操作执行回执", "查看运行详情"],
        owner: "平台管理员",
        missing_evidence: "缺少外部操作结算回执",
      };
    }
    return {
      ...base,
      kind: "none",
      stop_reason: "任务已归档，停止调度",
      blocker: null,
      available_actions: ["查看历史记录"],
      owner: "无需处理",
      missing_evidence: null,
    };
  }

  // 真实开放人工请求优先于平台恢复、暂停与普通进行中标签，确保用户不漏掉可回复问题。
  if (openHumanRequestCount > 0) {
    return {
      ...base,
      kind: "waiting_human",
      stop_reason: hasUnsettledEffect
        ? "存在待回复的人工请求，且有未结清外部操作待核对回执"
        : "存在运行正在等待人工回复，任务尚未结束。",
      blocker: "WAITING_HUMAN_RESPONSE",
      available_actions: hasUnsettledEffect
        ? ["查看并回复人工请求", "核对外部操作执行回执", "查看运行详情"]
        : ["查看并回复人工请求", "查看运行详情"],
      owner: "任务负责人",
      missing_evidence: hasUnsettledEffect
        ? "缺少待处理人工问题的正式回复记录；同时缺少外部操作结算回执。"
        : "缺少待处理人工问题的正式回复记录。",
    };
  }

  // 仅存在权威 completion_recovery handoff 回执时才报告平台自动恢复，不得凭缺失人工请求推断。
  if (platformRecoveryWaitCount > 0) {
    return {
      ...base,
      kind: "platform_recovery_wait",
      stop_reason: hasUnsettledEffect
        ? "平台正在核对未结清外部操作并等待自动恢复，无需人工回复。"
        : "已移交平台完成恢复等待，正在按计划自动核对，无需人工回复。",
      blocker: "PLATFORM_COMPLETION_RECOVERY",
      available_actions: ["查看运行详情", "等待平台自动恢复"],
      owner: "平台自动恢复",
      missing_evidence: hasUnsettledEffect
        ? "缺少外部操作结算回执，严禁自动重放。"
        : "等待平台完成恢复核对回执。",
    };
  }

  // 非平台自动恢复场景下，外部效果未知/待结算始终要求平台管理员核对回执，严禁自动重放。
  if (hasUnsettledEffect) {
    return {
      ...base,
      kind: "unsettled_effect",
      stop_reason: "存在未结清外部操作，请核对回执",
      blocker: "EXTERNAL_EFFECT_UNSETTLED",
      available_actions: ["核对外部操作执行回执", "查看运行详情"],
      owner: "平台管理员",
      missing_evidence: "缺少外部操作结算回执",
    };
  }

  if (answeredHumanResumeCount > 0) {
    return {
      ...base,
      kind: "answered_human_resuming",
      stop_reason: "人工请求已回复，正在等待平台自动续接执行。",
      blocker: "HUMAN_RESPONSE_PENDING_RESUME",
      available_actions: ["查看运行详情", "等待平台自动续接"],
      owner: "平台自动恢复",
      missing_evidence: "尚未记录自动续接执行回执。",
    };
  }

  if (unattributedWaitingCount > 0) {
    return {
      ...base,
      kind: "waiting_state_unattributed",
      stop_reason: "运行处于等待状态，但缺少可回复问题或恢复移交依据，待核对。",
      blocker: "WAITING_STATE_UNATTRIBUTED",
      available_actions: ["核对运行状态与事件记录", "查看运行详情"],
      owner: "平台管理员",
      missing_evidence: "缺少开放人工请求、待续接回复或平台完成恢复移交回执。",
    };
  }

  if (executionState === "pausing" || executionState === "paused") {
    return {
      ...base,
      kind: "paused",
      stop_reason:
        executionState === "pausing"
          ? `已请求暂停，仍有 ${executionActiveCount} 个运行在安全收尾。`
          : "任务执行门禁已暂停，不会领取新的运行。",
      blocker: "TASK_EXECUTION_PAUSED",
      available_actions: ["查看运行详情", "由操作员确认是否解除暂停"],
      owner: "操作员",
      missing_evidence: null,
    };
  }

  if (activeCount > 0) {
    return {
      ...base,
      kind: "none",
      stop_reason: `当前仍有 ${activeCount} 个活动运行。`,
      blocker: null,
      available_actions: ["查看运行进度"],
      owner: "无需处理",
      missing_evidence: null,
    };
  }

  const hasCompletion = hasJobsEndedWithCompletion(jobCount, hasStarted, hasEnded, rootStatus, reportStatus);
  if (hasCompletion) {
    return {
      ...base,
      kind: "none",
      stop_reason: "已有实际执行且根节点或报告已成功收口。",
      blocker: null,
      available_actions: ["查看任务结果或报告"],
      owner: "无需处理",
      missing_evidence: null,
    };
  }

  // active_count === 0 时，历史 reporting/pending/generating/analysis_complete 标签不能证明此刻仍在执行。
  const stalePhaseNote =
    rootStatus === "reporting" || isReportPhase(reportStatus) || rootStatus === "analysis_complete"
      ? `历史标签「${rootStatus === "reporting" || rootStatus === "analysis_complete" ? rootStatus : reportStatus}」，当前无活动运行。`
      : null;
  const planStopMessage = readStoppedPlanMessage(input.target_json);

  if (jobCount > 0 && hasEnded && !hasStarted) {
    return {
      ...base,
      kind: "never_started_failed",
      stop_reason: "运行在进入执行前已终态结束",
      blocker: "NEVER_STARTED_TERMINAL",
      available_actions: ["查看最后结束的运行详情", "核对授权、预算与环境准入"],
      owner: "平台管理员",
      missing_evidence: stalePhaseNote
        ? `${stalePhaseNote}缺少实际启动记录`
        : "缺少实际启动记录",
    };
  }

  if (lastTerminalJobStatus === "failed" || lastTerminalJobStatus === "orphan" || lastTerminalJobStatus === "timeout") {
    const label = formatStatus(lastTerminalJobStatus);
    const baseStopReason = `最后结束的运行${label}，当前无后续运行`;
    return {
      ...base,
      kind: "interrupted",
      stop_reason: planStopMessage ? `${baseStopReason}；历史计划状态：${planStopMessage}` : baseStopReason,
      blocker:
        lastTerminalJobStatus === "orphan"
          ? "EXECUTION_ORPHANED"
          : lastTerminalJobStatus === "timeout"
            ? "EXECUTION_TIMEOUT"
            : "EXECUTION_FAILED",
      available_actions: ["查看中断运行详情", "核对执行回执、权限与预算后再决定是否人工恢复"],
      owner: lastTerminalJobStatus === "orphan" ? "平台管理员" : "操作员",
      missing_evidence: stalePhaseNote
        ? `${stalePhaseNote}待核对运行回执与权限预算`
        : "待核对运行回执与权限预算",
    };
  }

  if (lastTerminalJobStatus === "cancelled") {
    const baseStopReason = "最后结束的运行已取消，暂无有效报告";
    return {
      ...base,
      kind: "cancelled_unreported",
      stop_reason: planStopMessage ? `${baseStopReason}；历史计划状态：${planStopMessage}` : baseStopReason,
      blocker: "EXECUTION_CANCELLED",
      available_actions: ["查看运行详情与取消事件"],
      owner: "任务负责人",
      missing_evidence: stalePhaseNote
        ? `${stalePhaseNote}缺少取消后处置决定或有效报告`
        : "缺少取消后处置决定或有效报告",
    };
  }

  if (jobCount > 0 && hasStarted && hasEnded && lastTerminalJobStatus === "succeeded") {
    const baseStopReason = "最后结束的运行成功，暂无完成记录或报告";
    return {
      ...base,
      kind: "succeeded_unreported",
      stop_reason: planStopMessage ? `${baseStopReason}；历史计划状态：${planStopMessage}` : baseStopReason,
      blocker: "MISSING_COMPLETION_OR_REPORT",
      available_actions: ["查看最后结束的运行详情", "核对任务总览与既有结果"],
      owner: "任务负责人",
      missing_evidence: stalePhaseNote
        ? `${stalePhaseNote}缺少完成记录或有效报告`
        : "缺少完成记录或有效报告",
    };
  }

  if (stalePhaseNote || planStopMessage) {
    const baseStopReason = stalePhaseNote
      ? "历史记录停留在报告/分析阶段，但当前无活动运行，无法确认报告是否仍在生成。"
      : "当前无活动运行";
    return {
      ...base,
      kind: "none",
      stop_reason: planStopMessage ? `${baseStopReason}；历史计划状态：${planStopMessage}` : baseStopReason,
      blocker: "MISSING_COMPLETION_OR_REPORT",
      available_actions: ["查看任务总览与历史运行记录"],
      owner: "任务负责人",
      missing_evidence: stalePhaseNote
        ? `${stalePhaseNote}缺少有效报告或任务完成记录。`
        : "缺少有效报告或任务完成记录。",
    };
  }

  return {
    ...base,
    kind: "none",
    stop_reason: "还没有活动运行，也尚未进入完成或失败。",
    blocker: null,
    available_actions: ["查看任务总览"],
    owner: "无需处理",
    missing_evidence: null,
  };
}

function hasJobsEndedWithCompletion(
  jobCount: number,
  hasStarted: boolean,
  hasEnded: boolean,
  rootStatus: string,
  reportStatus: string,
): boolean {
  return jobCount > 0 && hasStarted && hasEnded && (isSuccess(rootStatus) || isSuccess(reportStatus));
}
