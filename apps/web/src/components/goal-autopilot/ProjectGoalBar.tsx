/**
 * Single-surface frosted glass "项目目标条" for TasksPage.
 *
 * Covers all 6 goal autopilot states (unset / active / paused / achieved /
 * waiting_human / platform_blocked), inline goal editing & new-round creation
 * with inline "任务数量" stepper (1..5, default 1), collapsible decision/round
 * history, and background polling that never disrupts active typing or focus.
 */

import {
  Activity,
  ArrowRight,
  ChevronDown,
  CircleCheck,
  History,
  Pause,
  Pencil,
  Play,
  RotateCw,
  ShieldAlert,
  Sparkles,
  Target,
  TriangleAlert,
} from "kubai-icons-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type {
  AutodispatchDecisionOutcome,
  AutodispatchTriggerSignal,
  InFlightDecisionJobStatus,
  ProjectAutodispatchDecisionItem,
  ProjectGoalAutopilotResponse,
  ProjectGoalDispatchedTaskRef,
  ProjectGoalInFlightDecisionJob,
  ProjectGoalRecentDecisionJob,
  ProjectGoalUiMode,
} from "@deepsonar/shared-types";
import {
  DEFAULT_MAX_DISPATCH_PER_WAKE,
  MAX_MAX_DISPATCH_PER_WAKE,
  MIN_MAX_DISPATCH_PER_WAKE,
} from "@deepsonar/shared-types";
import { ApiRequestError } from "../../login-error";
import { formatTime } from "../../ui";
import { goalAutopilotApi } from "./goal-autopilot-api";

const JobDetailPanel = lazy(() =>
  import("../../JobDetailPanel").then((module) => ({ default: module.JobDetailPanel })),
);

export interface ProjectGoalBarProps {
  projectId: string;
  projectActive: boolean;
  onTaskDispatched?: () => void;
}

type EditorMode = "closed" | "edit" | "new_round";

const POLL_INTERVAL_MS = 6000;
const EVAL_POLL_INTERVAL_MS = 2500;
const CLOCK_TICK_INTERVAL_MS = 1000;

const SIGNAL_LABELS: Record<AutodispatchTriggerSignal, string> = {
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

const OUTCOME_META: Record<AutodispatchDecisionOutcome, { label: string; tone: "ok" | "info" | "warn" | "danger" | "muted" }> = {
  dispatched: { label: "已派发", tone: "ok" },
  slept: { label: "已休眠", tone: "info" },
  suspended_platform: { label: "平台挂起", tone: "danger" },
  skipped_no_change: { label: "无变化", tone: "muted" },
  rejected_preflight: { label: "预检未通过", tone: "warn" },
  failed: { label: "调度异常", tone: "danger" },
};

const JOB_STATUS_LABELS: Record<string, string> = {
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

const IN_FLIGHT_PHASE_META: Record<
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

const MODE_BADGE: Record<ProjectGoalUiMode, { label: string; tone: "accent" | "muted" | "ok" | "warn" | "danger" }> = {
  unset: { label: "未设目标", tone: "muted" },
  active: { label: "自动推进中", tone: "accent" },
  paused: { label: "已暂停", tone: "muted" },
  achieved: { label: "本轮已达成", tone: "ok" },
  waiting_human: { label: "等待人工处理", tone: "warn" },
  platform_blocked: { label: "平台暂不可用", tone: "danger" },
};

function formatDurationMs(ms: number): string {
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

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatRunDuration(startedAt: string | null | undefined, finishedAt: string | null | undefined): string | null {
  const startMs = parseTimestampMs(startedAt);
  const endMs = parseTimestampMs(finishedAt);
  if (startMs === null || endMs === null || endMs < startMs) return null;
  return `用时 ${formatDurationMs(endMs - startMs)}`;
}

function formatInFlightElapsed(job: ProjectGoalInFlightDecisionJob, nowMs: number): string | null {
  const anchor = job.status === "pending"
    ? parseTimestampMs(job.created_at)
    : (parseTimestampMs(job.started_at) ?? parseTimestampMs(job.claimed_at) ?? parseTimestampMs(job.created_at));
  if (anchor === null) return null;
  const phase = IN_FLIGHT_PHASE_META[job.status] ?? IN_FLIGHT_PHASE_META.running;
  return `${phase.elapsedPrefix} ${formatDurationMs(nowMs - anchor)}`;
}

function resolveDispatchedTasks(item: ProjectAutodispatchDecisionItem): ProjectGoalDispatchedTaskRef[] {
  if (Array.isArray(item.dispatched_tasks) && item.dispatched_tasks.length > 0) {
    return item.dispatched_tasks;
  }
  return item.dispatched_canvas_ids.map((canvasId) => ({
    canvas_id: canvasId,
    title: `任务 ${canvasId.slice(0, 8)}`,
  }));
}

function formatDecisionResultLabel(item: ProjectAutodispatchDecisionItem): string {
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

function decisionStripClass(outcome: AutodispatchDecisionOutcome): string {
  if (outcome === "dispatched") return "is-ok";
  if (outcome === "failed" || outcome === "suspended_platform") return "is-danger";
  if (outcome === "rejected_preflight") return "is-warn";
  return "is-neutral";
}

function findUnrecordedTerminalJob(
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

function isAccessDeniedError(err: unknown): boolean {
  if (err instanceof ApiRequestError) return err.status === 401 || err.status === 403;
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function clampTaskCount(value: number): number {
  return Math.max(MIN_MAX_DISPATCH_PER_WAKE, Math.min(MAX_MAX_DISPATCH_PER_WAKE, Math.trunc(value)));
}

function TaskCountStepper({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  return (
    <div className="ds-goal-stepper" role="group" aria-label="任务数量">
      <span className="ds-goal-stepper-label">任务数量</span>
      <div className="ds-goal-stepper-controls">
        <button
          type="button"
          className="ds-goal-step-btn"
          aria-label="减少任务数量"
          disabled={disabled || value <= MIN_MAX_DISPATCH_PER_WAKE}
          onClick={() => onChange(clampTaskCount(value - 1))}
        >
          −
        </button>
        <output className="ds-goal-step-val" aria-live="polite">{value}</output>
        <button
          type="button"
          className="ds-goal-step-btn"
          aria-label="增加任务数量"
          disabled={disabled || value >= MAX_MAX_DISPATCH_PER_WAKE}
          onClick={() => onChange(clampTaskCount(value + 1))}
        >
          +
        </button>
      </div>
    </div>
  );
}

function DecisionRow({
  projectId,
  item,
  onInspectJob,
}: {
  projectId: string;
  item: ProjectAutodispatchDecisionItem;
  onInspectJob: (jobId: string) => void;
}) {
  const meta = OUTCOME_META[item.outcome] ?? { label: item.outcome, tone: "muted" as const };
  const signalLabel = SIGNAL_LABELS[item.trigger_signal] ?? item.trigger_signal;
  const tasks = resolveDispatchedTasks(item);
  const jobStatusLabel = item.decision_job_status ? (JOB_STATUS_LABELS[item.decision_job_status] ?? item.decision_job_status) : null;
  const durationLabel = formatRunDuration(item.decision_job_started_at, item.decision_job_finished_at);
  const detailText = item.reason_detail || item.decision_job_error;
  return (
    <li className="ds-goal-history-item">
      <div className="ds-goal-history-head">
        <span className="ds-goal-pill" data-tone={meta.tone}>{meta.label}</span>
        <span className="ds-goal-history-signal">{signalLabel}</span>
        <span className="ds-goal-history-meta">v{item.goal_revision}</span>
        {jobStatusLabel && (
          <span className="ds-goal-history-meta">
            {jobStatusLabel}{durationLabel ? ` · ${durationLabel}` : ""}
          </span>
        )}
        <time className="ds-goal-history-time" dateTime={item.created_at}>
          {formatTime(item.created_at)}
        </time>
      </div>
      {detailText && (
        <p className="ds-goal-history-detail">{detailText}</p>
      )}
      {(tasks.length > 0 || item.decision_job_id) && (
        <div className="ds-goal-history-links">
          {tasks.map((task) => (
            <Link
              key={task.canvas_id}
              to={`/projects/${projectId}/tasks/${task.canvas_id}`}
              className="ds-goal-inline-link"
            >
              {task.title}
              <ArrowRight size={12} trigger="auto" />
            </Link>
          ))}
          {item.decision_job_id && (
            <button
              type="button"
              className="ds-goal-inline-action"
              onClick={() => onInspectJob(item.decision_job_id!)}
            >
              <Activity size={12} trigger="auto" />
              查看执行详情
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function ProjectGoalBar({
  projectId,
  projectActive,
  onTaskDispatched,
}: ProjectGoalBarProps) {
  const [data, setData] = useState<ProjectGoalAutopilotResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);

  // Unset quick-create form draft (isolated from background polling)
  const [unsetDraft, setUnsetDraft] = useState("");
  const [unsetTaskCount, setUnsetTaskCount] = useState<number>(DEFAULT_MAX_DISPATCH_PER_WAKE);

  // Inline edit / new-round editor state (isolated from background polling)
  const [editorMode, setEditorMode] = useState<EditorMode>("closed");
  const [editorText, setEditorText] = useState("");
  const [editorTaskCount, setEditorTaskCount] = useState<number>(DEFAULT_MAX_DISPATCH_PER_WAKE);
  const [editorInitialTaskCount, setEditorInitialTaskCount] = useState<number>(DEFAULT_MAX_DISPATCH_PER_WAKE);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [inspectJobId, setInspectJobId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastDispatchedDecisionIdRef = useRef<string | null | undefined>(undefined);
  const onTaskDispatchedRef = useRef(onTaskDispatched);
  onTaskDispatchedRef.current = onTaskDispatched;

  const syncDispatchedNotice = useCallback((next: ProjectGoalAutopilotResponse, isInitial: boolean) => {
    const latestDispatched = next.decisions.find((d) => d.outcome === "dispatched");
    const nextId = latestDispatched?.id ?? null;
    if (!isInitial && lastDispatchedDecisionIdRef.current !== undefined && nextId && nextId !== lastDispatchedDecisionIdRef.current) {
      onTaskDispatchedRef.current?.();
    }
    lastDispatchedDecisionIdRef.current = nextId;
  }, []);

  const load = useCallback(async (isInitial: boolean) => {
    const seq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (isInitial) {
      setLoading(true);
      setError(null);
    }

    try {
      const next = await goalAutopilotApi.get(projectId, controller.signal);
      if (seq !== requestSeqRef.current) return;
      setAccessDenied(false);
      setError(null);
      setData(next);
      syncDispatchedNotice(next, isInitial);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isAccessDeniedError(err)) {
        setData(null);
        setAccessDenied(true);
        setError("无权查看当前项目的目标推进状态，已停止展示历史数据。");
      } else {
        setError(errorMessage(err, "加载项目目标状态失败"));
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [projectId, syncDispatchedNotice]);

  useEffect(() => {
    // Reset local state cleanly on project switch
    setData(null);
    setError(null);
    setAccessDenied(false);
    setEditorMode("closed");
    setHistoryOpen(false);
    setInspectJobId(null);
    setUnsetDraft("");
    setUnsetTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
    setActionError(null);
    setFeedback(null);
    lastDispatchedDecisionIdRef.current = undefined;

    void load(true);
    const timer = globalThis.setInterval(() => {
      void load(false);
    }, POLL_INTERVAL_MS);
    return () => {
      globalThis.clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [load, projectId]);

  const inFlightJob = data?.in_flight_decision_job ?? null;
  const isEvaluating = Boolean(inFlightJob);

  useEffect(() => {
    if (!isEvaluating || accessDenied) return;
    const fastPoll = globalThis.setInterval(() => {
      void load(false);
    }, EVAL_POLL_INTERVAL_MS);
    return () => {
      globalThis.clearInterval(fastPoll);
    };
  }, [accessDenied, isEvaluating, load]);

  useEffect(() => {
    if (!isEvaluating) return;
    setNowMs(Date.now());
    const tick = globalThis.setInterval(() => {
      setNowMs(Date.now());
    }, CLOCK_TICK_INTERVAL_MS);
    return () => {
      globalThis.clearInterval(tick);
    };
  }, [isEvaluating]);

  const openEditGoal = () => {
    if (!data?.current_round) return;
    setEditorMode("edit");
    setEditorText(data.current_round.goal_text);
    setEditorTaskCount(data.current_round.max_dispatch_per_wake);
    setEditorInitialTaskCount(data.current_round.max_dispatch_per_wake);
    setActionError(null);
    setFeedback(null);
  };

  const openNewRound = () => {
    setEditorMode("new_round");
    setEditorText("");
    setEditorTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
    setEditorInitialTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
    setActionError(null);
    setFeedback(null);
  };

  const handleSubmitUnset = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const goalText = unsetDraft.trim();
    if (!goalText || submitting || !projectActive) return;
    setSubmitting(true);
    setActionError(null);
    setFeedback(null);
    try {
      const updated = await goalAutopilotApi.saveGoal(projectId, {
        goal_text: goalText,
        ...(unsetTaskCount !== DEFAULT_MAX_DISPATCH_PER_WAKE ? { max_dispatch_per_wake: unsetTaskCount } : {}),
      });
      setData(updated);
      setUnsetDraft("");
      setUnsetTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
      setFeedback("已设定项目目标并开启自动推进。");
      syncDispatchedNotice(updated, false);
    } catch (err) {
      setActionError(errorMessage(err, "保存项目目标失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitEditor = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const goalText = editorText.trim();
    if (!goalText || submitting || !projectActive) return;
    setSubmitting(true);
    setActionError(null);
    setFeedback(null);
    try {
      let updated: ProjectGoalAutopilotResponse;
      if (editorMode === "new_round") {
        updated = await goalAutopilotApi.startRound(projectId, {
          goal_text: goalText,
          ...(editorTaskCount !== DEFAULT_MAX_DISPATCH_PER_WAKE ? { max_dispatch_per_wake: editorTaskCount } : {}),
        });
        setFeedback(`已开启第 ${updated.current_round?.round_number ?? ""} 轮目标并自动推进。`);
      } else {
        const capChanged = editorTaskCount !== editorInitialTaskCount;
        updated = await goalAutopilotApi.saveGoal(projectId, {
          goal_text: goalText,
          ...(capChanged ? { max_dispatch_per_wake: editorTaskCount } : {}),
        });
        setFeedback("目标已更新并按最新内容继续推进。");
      }
      setData(updated);
      setEditorMode("closed");
      syncDispatchedNotice(updated, false);
    } catch (err) {
      setActionError(errorMessage(err, "保存目标失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStateAction = async (action: "pause" | "resume" | "recheck") => {
    if (submitting) return;
    setSubmitting(true);
    setActionError(null);
    setFeedback(null);
    try {
      const updated = await goalAutopilotApi.updateState(projectId, action);
      setData(updated);
      setFeedback(
        action === "pause"
          ? "已暂停自动补位，在途任务继续运行。"
          : action === "resume"
            ? "已恢复自动推进。"
            : "已触发重新评估。",
      );
      syncDispatchedNotice(updated, false);
    } catch (err) {
      setActionError(errorMessage(err, "更新自动推进状态失败"));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !data) {
    return (
      <section className="ds-goal-surface ds-goal-skeleton" aria-label="正在加载项目目标">
        <div className="ds-goal-skeleton-bar" />
      </section>
    );
  }

  if (accessDenied) {
    return (
      <section className="ds-goal-surface" aria-label="项目目标权限受限">
        <div className="ds-goal-main">
          <div className="ds-goal-alert is-danger" role="alert">
            <ShieldAlert size={15} trigger="none" />
            <span>{error}</span>
          </div>
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="ds-goal-surface" aria-label="项目目标加载失败">
        <div className="ds-goal-main">
          <div className="ds-goal-alert is-danger" role="alert">
            <TriangleAlert size={15} trigger="none" />
            <span>{error ?? "项目目标加载失败"}</span>
            <button type="button" className="ds-goal-btn" onClick={() => void load(true)}>
              重试
            </button>
          </div>
        </div>
      </section>
    );
  }

  const mode = data.ui_mode;
  const round = data.current_round;
  const badge = MODE_BADGE[mode];
  const badgeLabel = mode === "active" && isEvaluating ? "评估补位中" : badge.label;
  const historyCount = data.decisions.length + data.past_rounds.length;
  const currentRoundLatestDecision = data.latest_decision && (!round || data.latest_decision.goal_round_id === round.id)
    ? data.latest_decision
    : null;
  const unrecordedTerminalJob = findUnrecordedTerminalJob(
    data.latest_decision_job,
    round?.id ?? null,
    currentRoundLatestDecision,
  );
  const inFlightPhase = inFlightJob
    ? (IN_FLIGHT_PHASE_META[inFlightJob.status] ?? IN_FLIGHT_PHASE_META.running)
    : null;
  const inFlightElapsed = inFlightJob ? formatInFlightElapsed(inFlightJob, nowMs) : null;
  const inFlightSignalLabel = inFlightJob?.trigger_signal
    ? (SIGNAL_LABELS[inFlightJob.trigger_signal] ?? inFlightJob.trigger_signal)
    : null;
  const showWaitingHumanDecisionButton = Boolean(
    mode === "waiting_human"
    && currentRoundLatestDecision?.decision_job_id
    && currentRoundLatestDecision.outcome === "slept",
  );
  const showAchievedResultStrip = Boolean(
    mode === "achieved"
    && (currentRoundLatestDecision || round?.sleep_reason_detail),
  );
  const showLatestDecisionStrip = Boolean(
    !unrecordedTerminalJob
    && currentRoundLatestDecision
    && mode !== "achieved"
    && !(mode === "waiting_human" && currentRoundLatestDecision.outcome === "slept")
    && !(mode === "platform_blocked" && currentRoundLatestDecision.outcome === "suspended_platform"),
  );
  const showIdleWaitingHint = Boolean(
    mode === "active"
    && !isEvaluating
    && !currentRoundLatestDecision
    && !unrecordedTerminalJob
    && data.slots.free_slots > 0,
  );
  const canRecheckNow = Boolean(
    mode === "active"
    && projectActive
    && !isEvaluating
    && data.slots.free_slots > 0,
  );

  return (
    <>
    <section
      className="ds-goal-surface"
      data-goal-mode={mode}
      aria-label="项目目标与自动推进"
    >
      <div className="ds-goal-main">
        {mode === "unset" ? (
          <form className="ds-goal-empty-row" onSubmit={(e) => void handleSubmitUnset(e)}>
            <span className="ds-goal-empty-icon" aria-hidden="true">
              <Target size={16} trigger="none" />
            </span>
            <input
              type="text"
              className="ds-goal-inline-input"
              aria-label="项目目标"
              placeholder={projectActive ? "设定本项目目标，系统将自动推进并补位…" : "项目已归档，无法设定新目标"}
              value={unsetDraft}
              disabled={!projectActive || submitting}
              maxLength={4000}
              onChange={(e) => setUnsetDraft(e.target.value)}
            />
            {projectActive && (
              <>
                <TaskCountStepper
                  value={unsetTaskCount}
                  disabled={submitting}
                  onChange={setUnsetTaskCount}
                />
                <button
                  type="submit"
                  className="ds-goal-btn ds-goal-btn-primary"
                  disabled={!unsetDraft.trim() || submitting}
                >
                  <Sparkles size={14} trigger="auto" />
                  设定目标并开启
                </button>
              </>
            )}
          </form>
        ) : (
          <>
            <div className="ds-goal-header">
              <div className="ds-goal-header-left">
                <span className="ds-goal-pill" data-tone={badge.tone}>
                  {mode === "active" && (
                    <span className={`ds-goal-live-dot${isEvaluating ? " is-pulsing" : ""}`} aria-hidden="true" />
                  )}
                  {mode === "achieved" && <CircleCheck size={13} trigger="none" />}
                  {mode === "waiting_human" && <TriangleAlert size={13} trigger="none" />}
                  {mode === "platform_blocked" && <ShieldAlert size={13} trigger="none" />}
                  {badgeLabel}
                </span>
                {round && (
                  <span className="ds-goal-round-tag">
                    第 {round.round_number} 轮 · v{round.revision}
                  </span>
                )}
              </div>

              <div className="ds-goal-actions">
                {mode === "achieved" ? (
                  projectActive && (
                    <button
                      type="button"
                      className="ds-goal-btn ds-goal-btn-primary"
                      disabled={submitting}
                      onClick={openNewRound}
                    >
                      <Sparkles size={14} trigger="auto" />
                      开启下一轮目标
                    </button>
                  )
                ) : (
                  <>
                    {projectActive && (
                      <button
                        type="button"
                        className="ds-goal-btn"
                        disabled={submitting}
                        onClick={openEditGoal}
                      >
                        <Pencil size={13} trigger="auto" />
                        修改目标
                      </button>
                    )}
                    {mode === "paused" ? (
                      projectActive && (
                        <button
                          type="button"
                          className="ds-goal-btn ds-goal-btn-primary"
                          disabled={submitting}
                          onClick={() => void handleStateAction("resume")}
                        >
                          <Play size={13} trigger="auto" />
                          恢复自动推进
                        </button>
                      )
                    ) : mode === "platform_blocked" ? (
                      projectActive && (
                        <button
                          type="button"
                          className="ds-goal-btn"
                          disabled={submitting}
                          onClick={() => void handleStateAction("recheck")}
                        >
                          <RotateCw size={13} trigger="auto" />
                          立即重评
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        className="ds-goal-btn"
                        disabled={submitting}
                        onClick={() => void handleStateAction("pause")}
                      >
                        <Pause size={13} trigger="auto" />
                        暂停
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  className="ds-goal-btn ds-goal-btn-ghost"
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen((open) => !open)}
                >
                  <History size={13} trigger="auto" />
                  记录{historyCount > 0 ? ` (${historyCount})` : ""}
                  <ChevronDown
                    size={13}
                    trigger="none"
                    className={`ds-goal-chevron${historyOpen ? " is-open" : ""}`}
                  />
                </button>
              </div>
            </div>

            {round && editorMode === "closed" && (
              <p className="ds-goal-text">{round.goal_text}</p>
            )}

            {editorMode !== "closed" && (
              <form
                className="ds-goal-editor"
                onSubmit={(e) => void handleSubmitEditor(e)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setEditorMode("closed");
                    setActionError(null);
                  } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleSubmitEditor();
                  }
                }}
              >
                <textarea
                  className="ds-goal-textarea"
                  aria-label={editorMode === "new_round" ? "新一轮项目目标" : "编辑项目目标"}
                  placeholder={editorMode === "new_round" ? "输入下一轮项目目标…" : "更新当前项目目标…"}
                  rows={3}
                  maxLength={4000}
                  value={editorText}
                  disabled={submitting}
                  onChange={(e) => setEditorText(e.target.value)}
                />
                <div className="ds-goal-editor-footer">
                  <TaskCountStepper
                    value={editorTaskCount}
                    disabled={submitting}
                    onChange={setEditorTaskCount}
                  />
                  <div className="ds-goal-editor-actions">
                    <button
                      type="button"
                      className="ds-goal-btn ds-goal-btn-ghost"
                      disabled={submitting}
                      onClick={() => {
                        setEditorMode("closed");
                        setActionError(null);
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="ds-goal-btn ds-goal-btn-primary"
                      disabled={!editorText.trim() || submitting}
                    >
                      {editorMode === "new_round" ? "开启并推进" : "保存并推进"}
                    </button>
                  </div>
                </div>
              </form>
            )}

            <div className="ds-goal-meta-row">
              <span>槽位 {data.slots.occupied_slots}/{data.slots.project_limit}</span>
              <span aria-hidden="true">·</span>
              <span>运行中 {data.slots.running_count}</span>
              <span aria-hidden="true">·</span>
              <span>已完成 {data.slots.completed_count}</span>
              {round && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>任务数量 {round.max_dispatch_per_wake}</span>
                </>
              )}
              {mode === "paused" && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>在途任务继续运行</span>
                </>
              )}
              {mode === "active" && !isEvaluating && data.slots.free_slots === 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>并发槽位已满，任务空出后自动评估补位</span>
                </>
              )}
            </div>

            {inFlightJob && inFlightPhase && (
              <div className="ds-goal-strip is-running" role="status" aria-live="polite">
                <div className="ds-goal-strip-top">
                  <div className="ds-goal-strip-head">
                    <span className="ds-goal-live-dot is-pulsing" aria-hidden="true" />
                    <strong>{inFlightPhase.label}</strong>
                    {inFlightElapsed && (
                      <>
                        <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                        <span className="ds-goal-strip-mono">{inFlightElapsed}</span>
                      </>
                    )}
                    {inFlightSignalLabel && (
                      <>
                        <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                        <span className="ds-goal-strip-meta">触发：{inFlightSignalLabel}</span>
                      </>
                    )}
                    {(inFlightJob.agent_cli || inFlightJob.model) && (
                      <>
                        <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                        <span className="ds-goal-strip-mono">
                          {[inFlightJob.agent_cli, inFlightJob.model].filter(Boolean).join(" / ")}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="ds-goal-strip-actions">
                    <button
                      type="button"
                      className="ds-goal-btn ds-goal-btn-sm"
                      onClick={() => setInspectJobId(inFlightJob.id)}
                    >
                      <Activity size={13} trigger="auto" />
                      查看实时过程
                    </button>
                  </div>
                </div>
                <p className="ds-goal-strip-detail">
                  {inFlightJob.latest_event_message
                    ? `最新动态：${inFlightJob.latest_event_message}`
                    : inFlightPhase.hint}
                </p>
              </div>
            )}

            {unrecordedTerminalJob && (
              <div
                className={`ds-goal-strip ${unrecordedTerminalJob.status === "succeeded" ? "is-neutral" : "is-danger"}`}
                role="status"
              >
                <div className="ds-goal-strip-top">
                  <div className="ds-goal-strip-head">
                    {unrecordedTerminalJob.status === "succeeded"
                      ? <CircleCheck size={14} trigger="none" />
                      : <TriangleAlert size={14} trigger="none" />}
                    <strong>
                      {unrecordedTerminalJob.status === "succeeded"
                        ? "最近评估运行已结束（未写入补位决策）"
                        : `最近评估${JOB_STATUS_LABELS[unrecordedTerminalJob.status] ?? unrecordedTerminalJob.status}`}
                    </strong>
                    {formatRunDuration(unrecordedTerminalJob.started_at, unrecordedTerminalJob.finished_at) && (
                      <>
                        <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                        <span className="ds-goal-strip-mono">
                          {formatRunDuration(unrecordedTerminalJob.started_at, unrecordedTerminalJob.finished_at)}
                        </span>
                      </>
                    )}
                    <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                    <time
                      className="ds-goal-strip-mono"
                      dateTime={unrecordedTerminalJob.finished_at ?? unrecordedTerminalJob.created_at}
                    >
                      {formatTime(unrecordedTerminalJob.finished_at ?? unrecordedTerminalJob.created_at)}
                    </time>
                  </div>
                  <div className="ds-goal-strip-actions">
                    <button
                      type="button"
                      className="ds-goal-btn ds-goal-btn-sm"
                      onClick={() => setInspectJobId(unrecordedTerminalJob.id)}
                    >
                      <Activity size={13} trigger="auto" />
                      {unrecordedTerminalJob.status === "succeeded" ? "查看执行详情" : "查看失败日志"}
                    </button>
                    {canRecheckNow && (
                      <button
                        type="button"
                        className="ds-goal-btn ds-goal-btn-sm"
                        disabled={submitting}
                        onClick={() => void handleStateAction("recheck")}
                      >
                        <RotateCw size={13} trigger="auto" />
                        立即重评
                      </button>
                    )}
                  </div>
                </div>
                <p className="ds-goal-strip-detail">
                  {unrecordedTerminalJob.error ?? "该次调度运行未产生决策记录，可打开详情排查运行日志。"}
                </p>
              </div>
            )}

            {showAchievedResultStrip && (
              <div className="ds-goal-strip is-ok" role="status">
                <div className="ds-goal-strip-top">
                  <div className="ds-goal-strip-head">
                    <CircleCheck size={14} trigger="none" />
                    <strong>最近评估 · 本轮已达成</strong>
                    {currentRoundLatestDecision && formatRunDuration(
                      currentRoundLatestDecision.decision_job_started_at,
                      currentRoundLatestDecision.decision_job_finished_at,
                    ) && (
                      <span className="ds-goal-strip-mono">
                        {formatRunDuration(
                          currentRoundLatestDecision.decision_job_started_at,
                          currentRoundLatestDecision.decision_job_finished_at,
                        )}
                      </span>
                    )}
                    {currentRoundLatestDecision && (
                      <time className="ds-goal-strip-mono" dateTime={currentRoundLatestDecision.created_at}>
                        {formatTime(currentRoundLatestDecision.created_at)}
                      </time>
                    )}
                  </div>
                  {currentRoundLatestDecision?.decision_job_id && (
                    <div className="ds-goal-strip-actions">
                      <button
                        type="button"
                        className="ds-goal-btn ds-goal-btn-sm"
                        onClick={() => setInspectJobId(currentRoundLatestDecision.decision_job_id!)}
                      >
                        <Activity size={13} trigger="auto" />
                        查看执行详情
                      </button>
                    </div>
                  )}
                </div>
                {(round?.sleep_reason_detail || currentRoundLatestDecision?.reason_detail) && (
                  <p className="ds-goal-strip-detail">
                    {round?.sleep_reason_detail ?? currentRoundLatestDecision?.reason_detail}
                  </p>
                )}
              </div>
            )}

            {showLatestDecisionStrip && currentRoundLatestDecision && (() => {
              const latest = currentRoundLatestDecision;
              const latestTasks = resolveDispatchedTasks(latest);
              const latestDuration = formatRunDuration(latest.decision_job_started_at, latest.decision_job_finished_at);
              const latestSignal = SIGNAL_LABELS[latest.trigger_signal] ?? latest.trigger_signal;
              const latestDetail = latest.reason_detail || latest.decision_job_error;
              const isFailedOutcome = latest.outcome === "failed";
              const showRecheckBtn = canRecheckNow && (
                latest.outcome === "failed"
                || latest.outcome === "rejected_preflight"
                || latest.outcome === "skipped_no_change"
              );
              return (
                <div className={`ds-goal-strip ${decisionStripClass(latest.outcome)}`} role="status">
                  <div className="ds-goal-strip-top">
                    <div className="ds-goal-strip-head">
                      {latest.outcome === "dispatched" && <CircleCheck size={14} trigger="none" />}
                      {isFailedOutcome && <TriangleAlert size={14} trigger="none" />}
                      <strong>最近评估 · {formatDecisionResultLabel(latest)}</strong>
                      <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                      <span className="ds-goal-strip-meta">触发：{latestSignal}</span>
                      {latestDuration && (
                        <>
                          <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                          <span className="ds-goal-strip-mono">{latestDuration}</span>
                        </>
                      )}
                      <span className="ds-goal-strip-sep" aria-hidden="true">·</span>
                      <time className="ds-goal-strip-mono" dateTime={latest.created_at}>
                        {formatTime(latest.created_at)}
                      </time>
                    </div>
                    <div className="ds-goal-strip-actions">
                      {latest.decision_job_id && (
                        <button
                          type="button"
                          className="ds-goal-btn ds-goal-btn-sm"
                          onClick={() => setInspectJobId(latest.decision_job_id!)}
                        >
                          <Activity size={13} trigger="auto" />
                          {isFailedOutcome ? "查看失败日志" : "查看执行详情"}
                        </button>
                      )}
                      {showRecheckBtn && (
                        <button
                          type="button"
                          className="ds-goal-btn ds-goal-btn-sm"
                          disabled={submitting}
                          onClick={() => void handleStateAction("recheck")}
                        >
                          <RotateCw size={13} trigger="auto" />
                          立即重评
                        </button>
                      )}
                    </div>
                  </div>
                  {latestDetail && (
                    <p className="ds-goal-strip-detail">{latestDetail}</p>
                  )}
                  {latestTasks.length > 0 && (
                    <div className="ds-goal-strip-links">
                      {latestTasks.map((task) => (
                        <Link
                          key={task.canvas_id}
                          to={`/projects/${projectId}/tasks/${task.canvas_id}`}
                          className="ds-goal-inline-link"
                        >
                          {task.title}
                          <ArrowRight size={12} trigger="auto" />
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {showIdleWaitingHint && (
              <div className="ds-goal-strip is-neutral" role="status">
                <div className="ds-goal-strip-top">
                  <div className="ds-goal-strip-head">
                    <span>当前空余 {data.slots.free_slots} 个并发槽位，尚未产生补位评估结果。</span>
                  </div>
                  {projectActive && (
                    <div className="ds-goal-strip-actions">
                      <button
                        type="button"
                        className="ds-goal-btn ds-goal-btn-sm"
                        disabled={submitting}
                        onClick={() => void handleStateAction("recheck")}
                      >
                        <RotateCw size={13} trigger="auto" />
                        立即评估
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {mode === "waiting_human" && (
              <div className="ds-goal-strip is-warn" role="status">
                <div className="ds-goal-strip-top">
                  <div className="ds-goal-strip-head">
                    <TriangleAlert size={14} trigger="none" />
                    <span>
                      {data.waiting_human_tasks.length > 0
                        ? `有 ${data.waiting_human_tasks.length} 项任务等待人工回复`
                        : round?.sleep_reason_detail ?? "当前需要补充输入后才能继续自动推进"}
                    </span>
                  </div>
                  {showWaitingHumanDecisionButton && currentRoundLatestDecision?.decision_job_id && (
                    <div className="ds-goal-strip-actions">
                      <button
                        type="button"
                        className="ds-goal-btn ds-goal-btn-sm"
                        onClick={() => setInspectJobId(currentRoundLatestDecision.decision_job_id!)}
                      >
                        <Activity size={13} trigger="auto" />
                        查看评估详情
                      </button>
                    </div>
                  )}
                </div>
                {data.waiting_human_tasks.length > 0 && (
                  <div className="ds-goal-strip-links">
                    {data.waiting_human_tasks.map((task) => (
                      <Link
                        key={task.canvas_id}
                        to={`/projects/${projectId}/tasks/${task.canvas_id}`}
                        className="ds-goal-inline-link"
                      >
                        {task.title}：去处理
                        <ArrowRight size={12} trigger="auto" />
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            )}

            {mode === "platform_blocked" && (
              <div className="ds-goal-strip is-danger" role="status">
                <div className="ds-goal-strip-head">
                  <ShieldAlert size={14} trigger="none" />
                  <strong>{data.platform_blocker.cause_label ?? "平台暂不可用"}</strong>
                  <span>{data.platform_blocker.detail ?? "平台恢复后自动继续推进。"}</span>
                </div>
              </div>
            )}
          </>
        )}

        {error && (
          <div className="ds-goal-alert is-warn" role="alert">
            <span>刷新失败，显示上次结果：{error}</span>
            <button type="button" className="ds-goal-btn ds-goal-btn-ghost" onClick={() => void load(false)}>
              重试
            </button>
          </div>
        )}

        {actionError && (
          <div className="ds-goal-alert is-danger" role="alert">
            <span>{actionError}</span>
          </div>
        )}

        {feedback && !actionError && (
          <div className="ds-goal-feedback" role="status">
            {feedback}
          </div>
        )}
      </div>

      {historyOpen && mode !== "unset" && (
        <div className="ds-goal-history" aria-label="目标推进记录">
          <div className="ds-goal-history-section">
            <h3 className="ds-goal-history-title">近期调度记录</h3>
            {data.decisions.length === 0 ? (
              <p className="ds-goal-history-empty">暂无调度记录。</p>
            ) : (
              <ul className="ds-goal-history-list">
                {data.decisions.slice(0, 8).map((item) => (
                  <DecisionRow
                    key={item.id}
                    projectId={projectId}
                    item={item}
                    onInspectJob={setInspectJobId}
                  />
                ))}
              </ul>
            )}
          </div>

          {data.past_rounds.length > 0 && (
            <div className="ds-goal-history-section">
              <h3 className="ds-goal-history-title">往期目标轮次</h3>
              <ul className="ds-goal-history-list">
                {data.past_rounds.map((past) => (
                  <li key={past.id} className="ds-goal-history-item">
                    <div className="ds-goal-history-head">
                      <span className="ds-goal-round-tag">第 {past.round_number} 轮</span>
                      <span
                        className="ds-goal-pill"
                        data-tone={past.status === "achieved" ? "ok" : "muted"}
                      >
                        {past.status === "achieved" ? "已达成" : "已切换"}
                      </span>
                      <span className="ds-goal-history-meta">任务数量 {past.max_dispatch_per_wake}</span>
                    </div>
                    <p className="ds-goal-history-detail">{past.goal_text}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
    {inspectJobId && (
      <Suspense fallback={null}>
        <JobDetailPanel
          jobId={inspectJobId}
          onClose={() => {
            setInspectJobId(null);
            void load(false);
          }}
        />
      </Suspense>
    )}
    </>
  );
}
