import type {
  AutodispatchDecisionOutcome,
  AutodispatchTriggerSignal,
  InFlightDecisionJobStatus,
  ProjectAutodispatchDecisionItem,
  ProjectGoalDispatchedTaskRef,
  ProjectGoalInFlightDecisionJob,
  ProjectGoalRecentDecisionJob,
  ProjectGoalUiMode,
  ProjectGoalWriteResponse,
} from "@deepsonar/shared-types";
import {
  isProjectGoalWriteReceipt,
  MAX_MAX_DISPATCH_PER_WAKE,
  MIN_MAX_DISPATCH_PER_WAKE,
} from "@deepsonar/shared-types";
import { ApiRequestError } from "../../login-error";

export const SIGNAL_LABELS: Record<AutodispatchTriggerSignal, string> = {
  task_completed: "任务完成",
  task_failed: "任务失败",
  task_idle: "任务空闲",
  task_blocked: "任务待人工",
  project_idle: "槽位空闲",
  goal_updated: "目标更新",
  goal_round_started: "新一轮开始",
  human_replied: "人工已回复",
  asset_published: "资产更新",
  platform_recovered: "平台恢复",
  manual_recheck: "手动重评",
};

export const OUTCOME_META: Record<AutodispatchDecisionOutcome, { label: string; tone: "ok" | "info" | "warn" | "danger" | "muted" }> = {
  dispatched: { label: "已派发", tone: "ok" },
  slept: { label: "已休眠", tone: "info" },
  suspended_platform: { label: "平台挂起", tone: "danger" },
  skipped_no_change: { label: "无变化", tone: "muted" },
  rejected_preflight: { label: "预检未通过", tone: "warn" },
  failed: { label: "调度异常", tone: "danger" },
};

export const JOB_STATUS_LABELS: Record<string, string> = {
  pending: "排队中",
  claimed: "已认领",
  provisioning: "启动沙箱中",
  running: "运行中",
  waiting_human: "等待人工",
  succeeded: "运行成功",
  failed: "运行失败",
  timeout: "运行超时",
  cancelled: "已取消",
  orphan: "运行中断",
};

export const IN_FLIGHT_PHASE_META: Record<
  InFlightDecisionJobStatus,
  { label: string; elapsedPrefix: string; hint: string }
> = {
  pending: {
    label: "评估补位 · 排队等待调度",
    elapsedPrefix: "已等待",
    hint: "调度任务已入队，等待 Worker 认领执行。",
  },
  claimed: {
    label: "评估补位 · 已认领，准备启动",
    elapsedPrefix: "已运行",
    hint: "Worker 已认领调度任务，正在准备运行环境。",
  },
  provisioning: {
    label: "评估补位 · 正在启动沙箱",
    elapsedPrefix: "已运行",
    hint: "正在拉起隔离沙箱并注入项目只读状态摘要。",
  },
  running: {
    label: "评估补位 · 正在评估并规划任务",
    elapsedPrefix: "已运行",
    hint: "正在分析项目目标与当前任务状态，尚未提交最终决策。",
  },
};

const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed", "timeout", "cancelled", "orphan"]);

export const MODE_BADGE: Record<ProjectGoalUiMode, { label: string; tone: "accent" | "muted" | "ok" | "warn" | "danger" }> = {
  unset: { label: "未设目标", tone: "muted" },
  active: { label: "自动推进中", tone: "accent" },
  paused: { label: "已暂停", tone: "muted" },
  achieved: { label: "本轮已达成", tone: "ok" },
  waiting_human: { label: "等待人工处理", tone: "warn" },
  platform_blocked: { label: "平台暂不可用", tone: "danger" },
};

export function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  if (safe < 1000) return "< 1 秒";
  const totalSec = Math.floor(safe / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
}

export function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatRunDuration(startedAt: string | null | undefined, finishedAt: string | null | undefined): string | null {
  const startMs = parseTimestampMs(startedAt);
  const endMs = parseTimestampMs(finishedAt);
  if (startMs === null || endMs === null || endMs < startMs) return null;
  return `用时 ${formatDurationMs(endMs - startMs)}`;
}

export function formatInFlightElapsed(job: ProjectGoalInFlightDecisionJob, nowMs: number): string | null {
  const anchor = job.status === "pending"
    ? parseTimestampMs(job.created_at)
    : (parseTimestampMs(job.started_at) ?? parseTimestampMs(job.claimed_at) ?? parseTimestampMs(job.created_at));
  if (anchor === null) return null;
  const phase = IN_FLIGHT_PHASE_META[job.status] ?? IN_FLIGHT_PHASE_META.running;
  return `${phase.elapsedPrefix} ${formatDurationMs(nowMs - anchor)}`;
}

export function resolveDispatchedTasks(item: ProjectAutodispatchDecisionItem): ProjectGoalDispatchedTaskRef[] {
  if (Array.isArray(item.dispatched_tasks) && item.dispatched_tasks.length > 0) {
    return item.dispatched_tasks;
  }
  return item.dispatched_canvas_ids.map((canvasId) => ({
    canvas_id: canvasId,
    title: `任务 ${canvasId.slice(0, 8)}`,
  }));
}

export function formatDecisionResultLabel(item: ProjectAutodispatchDecisionItem): string {
  const tasks = resolveDispatchedTasks(item);
  if (item.outcome === "dispatched") {
    return tasks.length > 0 ? `运行成功 · 已派发 ${tasks.length} 项任务` : "运行成功 · 已派发";
  }
  if (item.outcome === "slept") {
    return item.reason_code === "goal_achieved" ? "运行成功 · 本轮已达成" : "运行成功 · 已休眠";
  }
  if (item.outcome === "skipped_no_change") {
    return item.decision_job_status === "succeeded" ? "运行成功 · 无变化" : "无变化";
  }
  if (item.outcome === "failed") {
    const jobLabel = item.decision_job_status ? JOB_STATUS_LABELS[item.decision_job_status] : null;
    return jobLabel && item.decision_job_status !== "succeeded" ? `评估${jobLabel}` : "评估运行失败";
  }
  return OUTCOME_META[item.outcome]?.label ?? item.outcome;
}

export function decisionStripClass(outcome: AutodispatchDecisionOutcome): string {
  if (outcome === "dispatched") return "is-ok";
  if (outcome === "failed" || outcome === "suspended_platform") return "is-danger";
  if (outcome === "rejected_preflight") return "is-warn";
  return "is-neutral";
}

export function findUnrecordedTerminalJob(
  job: ProjectGoalRecentDecisionJob | null | undefined,
  currentRoundId: string | null,
  currentRoundLatestDecision: ProjectAutodispatchDecisionItem | null,
): ProjectGoalRecentDecisionJob | null {
  if (!job || !TERMINAL_JOB_STATUSES.has(job.status)) return null;
  if (currentRoundId && job.goal_round_id && job.goal_round_id !== currentRoundId) return null;
  if (currentRoundLatestDecision?.decision_job_id === job.id) return null;
  if (currentRoundLatestDecision) {
    const jobCreatedMs = parseTimestampMs(job.created_at) ?? 0;
    const decisionCreatedMs = parseTimestampMs(currentRoundLatestDecision.created_at) ?? 0;
    if (jobCreatedMs < decisionCreatedMs) return null;
  }
  return job;
}

export function isAccessDeniedError(err: unknown): boolean {
  if (err instanceof ApiRequestError) return err.status === 401 || err.status === 403;
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

export function clampTaskCount(value: number): number {
  return Math.max(MIN_MAX_DISPATCH_PER_WAKE, Math.min(MAX_MAX_DISPATCH_PER_WAKE, Math.trunc(value)));
}

export function formatGoalReplyFeedback(updated: ProjectGoalWriteResponse): string {
  if (isProjectGoalWriteReceipt(updated)) {
    if (!updated.autopilot_enabled) {
      return "已保存补充回复；自动推进当前已暂停，恢复后将纳入评估。";
    }
    return updated.woke
      ? "已发送补充回复，已触发新一轮评估。"
      : "已保存补充回复，后续评估将纳入最新内容。";
  }
  if (updated.ui_mode === "paused") {
    return "已保存补充回复；自动推进当前已暂停，恢复后将纳入评估。";
  }
  if (updated.in_flight_decision_job) {
    return "已保存补充回复；当前评估结束后将按最新内容重新评估。";
  }
  if (updated.slots.free_slots <= 0) {
    return "已保存补充回复；并发槽位空出后将自动纳入评估。";
  }
  return "已发送补充回复，已触发新一轮评估。";
}
