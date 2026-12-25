/**
 * Single-surface frosted glass "项目目标条" for TasksPage.
 *
 * Covers all 6 goal autopilot states (unset / active / paused / achieved /
 * waiting_human / platform_blocked), inline goal editing & new-round creation
 * with inline "任务数量" stepper (1..5, default 1), collapsible decision/round
 * history, and background polling that never disrupts active typing or focus.
 */

import {
  ChevronDown,
  CircleCheck,
  History,
  MessagesSquare,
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
import type { ProjectGoalAutopilotResponse, ProjectGoalWriteResponse } from "@deepsonar/shared-types";
import { DEFAULT_MAX_DISPATCH_PER_WAKE, isProjectGoalWriteReceipt } from "@deepsonar/shared-types";
import { createClientUuid } from "../../client-uuid";
import { goalAutopilotApi } from "./goal-autopilot-api";
import {
  errorMessage,
  findUnrecordedTerminalJob,
  formatGoalReplyFeedback,
  formatInFlightElapsed,
  isAccessDeniedError,
  MODE_BADGE,
  SIGNAL_LABELS,
} from "./goal-autopilot-view-model";
import {
  GoalDecisionHistoryPanel,
  GoalReplyComposer,
  GoalStatusStrips,
  TaskCountStepper,
} from "./ProjectGoalBarPanels";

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

  // Inline reply state for goal_dispatcher (isolated from background polling)
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const replySubmissionRef = useRef<{ id: string; body: string } | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [inspectJobId, setInspectJobId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const inFlightLoadRef = useRef(false);
  const isEvaluatingRef = useRef(false);
  const accessDeniedRef = useRef(false);
  const lastDispatchedDecisionIdRef = useRef<string | null | undefined>(undefined);
  const onTaskDispatchedRef = useRef(onTaskDispatched);
  onTaskDispatchedRef.current = onTaskDispatched;

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      globalThis.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const syncDispatchedNotice = useCallback((next: ProjectGoalAutopilotResponse, isInitial: boolean) => {
    const latestDispatched = next.decisions.find((d) => d.outcome === "dispatched");
    const nextId = latestDispatched?.id ?? null;
    if (!isInitial && lastDispatchedDecisionIdRef.current !== undefined && nextId && nextId !== lastDispatchedDecisionIdRef.current) {
      onTaskDispatchedRef.current?.();
    }
    lastDispatchedDecisionIdRef.current = nextId;
  }, []);

  const loadRef = useRef<(isInitial: boolean) => Promise<void>>(async () => {});

  const scheduleNextPoll = useCallback((evaluating: boolean) => {
    clearPollTimer();
    if (!mountedRef.current || accessDeniedRef.current) return;
    const delayMs = evaluating ? EVAL_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
    pollTimerRef.current = globalThis.setTimeout(() => {
      pollTimerRef.current = null;
      void loadRef.current(false);
    }, delayMs);
  }, [clearPollTimer]);

  const handleAccessDenied = useCallback((message: string) => {
    accessDeniedRef.current = true; isEvaluatingRef.current = false; requestSeqRef.current += 1;
    clearPollTimer(); abortRef.current?.abort(); inFlightLoadRef.current = false;
    setData(null); setEditorMode("closed"); setEditorText(""); setReplyOpen(false); setReplyDraft("");
    replySubmissionRef.current = null; setHistoryOpen(false); setInspectJobId(null);
    setActionError(null); setFeedback(null); setAccessDenied(true); setError(message);
  }, [clearPollTimer]);

  const load = useCallback(async (isInitial: boolean) => {
    clearPollTimer();
    const seq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightLoadRef.current = true;

    if (isInitial) {
      setLoading(true);
      setError(null);
    }

    let nextEvaluating = isEvaluatingRef.current;
    let denied = false;
    try {
      const next = await goalAutopilotApi.get(projectId, controller.signal);
      if (seq !== requestSeqRef.current) return;
      accessDeniedRef.current = false;
      setAccessDenied(false);
      setError(null);
      setData(next);
      nextEvaluating = Boolean(next.in_flight_decision_job);
      isEvaluatingRef.current = nextEvaluating;
      syncDispatchedNotice(next, isInitial);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isAccessDeniedError(err)) {
        denied = true;
        handleAccessDenied("无权查看当前项目的目标推进状态，已停止展示历史数据。");
      } else {
        setError(errorMessage(err, "加载项目目标状态失败"));
      }
    } finally {
      if (seq === requestSeqRef.current) {
        inFlightLoadRef.current = false;
        setLoading(false);
        if (mountedRef.current && !denied && !accessDeniedRef.current) {
          scheduleNextPoll(nextEvaluating);
        }
      }
    }
  }, [clearPollTimer, handleAccessDenied, projectId, scheduleNextPoll, syncDispatchedNotice]);
  loadRef.current = load;

  const applyUpdatedResponse = useCallback((updated: ProjectGoalWriteResponse) => {
    if (isProjectGoalWriteReceipt(updated)) {
      handleAccessDenied("操作已保存，但当前账号无权查看项目目标推进状态，已停止展示历史数据。");
      return;
    }
    setData(updated);
    const nextEvaluating = Boolean(updated.in_flight_decision_job);
    isEvaluatingRef.current = nextEvaluating;
    syncDispatchedNotice(updated, false);
    if (!inFlightLoadRef.current && mountedRef.current && !accessDeniedRef.current) {
      scheduleNextPoll(nextEvaluating);
    }
  }, [handleAccessDenied, scheduleNextPoll, syncDispatchedNotice]);

  useEffect(() => {
    mountedRef.current = true;
    // Reset local state cleanly on project switch
    setData(null);
    setError(null);
    setAccessDenied(false);
    setEditorMode("closed");
    setReplyOpen(false);
    setReplyDraft("");
    replySubmissionRef.current = null;
    setHistoryOpen(false);
    setInspectJobId(null);
    setUnsetDraft("");
    setUnsetTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
    setActionError(null);
    setFeedback(null);
    accessDeniedRef.current = false;
    isEvaluatingRef.current = false;
    lastDispatchedDecisionIdRef.current = undefined;

    void load(true);
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      clearPollTimer();
      abortRef.current?.abort();
      inFlightLoadRef.current = false;
    };
  }, [clearPollTimer, load, projectId]);

  const inFlightJob = data?.in_flight_decision_job ?? null;
  const isEvaluating = Boolean(inFlightJob);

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
    setReplyOpen(false);
    setEditorText(data.current_round.goal_text);
    setEditorTaskCount(data.current_round.max_dispatch_per_wake);
    setEditorInitialTaskCount(data.current_round.max_dispatch_per_wake);
    setActionError(null);
    setFeedback(null);
  };

  const openNewRound = () => {
    setEditorMode("new_round");
    setReplyOpen(false);
    setEditorText("");
    setEditorTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
    setEditorInitialTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
    setActionError(null);
    setFeedback(null);
  };

  const toggleReplyPanel = () => {
    setEditorMode("closed");
    setReplyOpen((open) => !open);
    setActionError(null);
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
      applyUpdatedResponse(updated);
      setUnsetDraft("");
      setUnsetTaskCount(DEFAULT_MAX_DISPATCH_PER_WAKE);
      if (!isProjectGoalWriteReceipt(updated)) setFeedback("已设定项目目标并开启自动推进。");
    } catch (err) {
      if (isAccessDeniedError(err)) handleAccessDenied("无权修改当前项目的目标推进状态，已停止展示历史数据。");
      else setActionError(errorMessage(err, "保存项目目标失败"));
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
      let updated: ProjectGoalWriteResponse;
      let nextFeedback: string;
      if (editorMode === "new_round") {
        updated = await goalAutopilotApi.startRound(projectId, {
          goal_text: goalText,
          ...(editorTaskCount !== DEFAULT_MAX_DISPATCH_PER_WAKE ? { max_dispatch_per_wake: editorTaskCount } : {}),
        });
        nextFeedback = `已开启第 ${isProjectGoalWriteReceipt(updated) ? updated.round_number : (updated.current_round?.round_number ?? "")} 轮目标并自动推进。`;
      } else {
        const capChanged = editorTaskCount !== editorInitialTaskCount;
        updated = await goalAutopilotApi.saveGoal(projectId, {
          goal_text: goalText,
          ...(capChanged ? { max_dispatch_per_wake: editorTaskCount } : {}),
        });
        nextFeedback = "目标已更新并按最新内容继续推进。";
      }
      applyUpdatedResponse(updated);
      if (!isProjectGoalWriteReceipt(updated)) { setFeedback(nextFeedback); setEditorMode("closed"); }
    } catch (err) {
      if (isAccessDeniedError(err)) handleAccessDenied("无权修改当前项目的目标推进状态，已停止展示历史数据。");
      else setActionError(errorMessage(err, "保存目标失败"));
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
      applyUpdatedResponse(updated);
      if (!isProjectGoalWriteReceipt(updated)) setFeedback(action === "pause" ? "已暂停自动补位，在途任务继续运行。" : action === "resume" ? "已恢复自动推进。" : "已触发重新评估。");
    } catch (err) {
      if (isAccessDeniedError(err)) handleAccessDenied("无权操作当前项目的目标推进状态，已停止展示历史数据。");
      else setActionError(errorMessage(err, "更新自动推进状态失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitReply = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const text = replyDraft.trim();
    if (!text || submitting || !projectActive || !data?.current_round) return;
    setSubmitting(true);
    setActionError(null);
    setFeedback(null);
    try {
      if (!replySubmissionRef.current || replySubmissionRef.current.body !== text) {
        replySubmissionRef.current = { id: createClientUuid(), body: text };
      }
      const updated = await goalAutopilotApi.sendMessage(projectId, {
        body: text,
        message_id: replySubmissionRef.current.id,
        goal_round_id: data.current_round.id,
      });
      applyUpdatedResponse(updated);
      setReplyDraft("");
      replySubmissionRef.current = null;
      setReplyOpen(false);
      if (!isProjectGoalWriteReceipt(updated)) setFeedback(formatGoalReplyFeedback(updated));
    } catch (err) {
      if (isAccessDeniedError(err)) handleAccessDenied("无权向当前项目目标发送回复，已停止展示历史数据。");
      else setActionError(errorMessage(err, "发送补充回复失败"));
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
  const historyCount = data.decisions.length + data.past_rounds.length + (data.messages?.length ?? 0);
  const showInlineWaitingReply = Boolean(
    mode === "waiting_human"
    && data.waiting_human_tasks.length === 0
    && projectActive
    && editorMode === "closed",
  );
  const currentRoundLatestDecision = data.latest_decision && (!round || data.latest_decision.goal_round_id === round.id)
    ? data.latest_decision
    : null;
  const unrecordedTerminalJob = findUnrecordedTerminalJob(
    data.latest_decision_job,
    round?.id ?? null,
    currentRoundLatestDecision,
  );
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
                    {projectActive && !showInlineWaitingReply && (
                      <button
                        type="button"
                        className="ds-goal-btn"
                        aria-expanded={replyOpen}
                        disabled={submitting}
                        onClick={toggleReplyPanel}
                      >
                        <MessagesSquare size={13} trigger="auto" />
                        发消息
                      </button>
                    )}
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

            {replyOpen && !showInlineWaitingReply && editorMode === "closed" && projectActive && mode !== "achieved" && (
              <GoalReplyComposer
                value={replyDraft}
                submitting={submitting}
                inline={false}
                paused={mode === "paused"}
                inFlight={isEvaluating}
                onChange={setReplyDraft}
                onSubmit={(event) => void handleSubmitReply(event)}
                onCancel={() => {
                  setReplyOpen(false);
                  setActionError(null);
                }}
              />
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

            <GoalStatusStrips
              projectId={projectId}
              projectActive={projectActive}
              data={data}
              inFlightJob={inFlightJob}
              inFlightElapsed={inFlightElapsed}
              inFlightSignalLabel={inFlightSignalLabel}
              unrecordedTerminalJob={unrecordedTerminalJob}
              currentRoundLatestDecision={currentRoundLatestDecision}
              showAchievedResultStrip={showAchievedResultStrip}
              showLatestDecisionStrip={showLatestDecisionStrip}
              showIdleWaitingHint={showIdleWaitingHint}
              showWaitingHumanDecisionButton={showWaitingHumanDecisionButton}
              showInlineWaitingReply={showInlineWaitingReply}
              replyOpen={replyOpen}
              replyDraft={replyDraft}
              canRecheckNow={canRecheckNow}
              submitting={submitting}
              onInspectJob={setInspectJobId}
              onRecheck={() => void handleStateAction("recheck")}
              onOpenReply={() => {
                setEditorMode("closed");
                setReplyOpen(true);
                setActionError(null);
              }}
              onReplyDraftChange={setReplyDraft}
              onReplySubmit={(event) => void handleSubmitReply(event)}
            />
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
        <GoalDecisionHistoryPanel
          projectId={projectId}
          data={data}
          onInspectJob={setInspectJobId}
        />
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
