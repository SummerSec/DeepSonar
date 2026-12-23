/**
 * Single-surface frosted glass "项目目标条" for TasksPage.
 *
 * Covers all 6 goal autopilot states (unset / active / paused / achieved /
 * waiting_human / platform_blocked), inline goal editing & new-round creation
 * with inline "任务数量" stepper (1..5, default 1), collapsible decision/round
 * history, and background polling that never disrupts active typing or focus.
 */

import {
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
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type {
  AutodispatchDecisionOutcome,
  AutodispatchTriggerSignal,
  ProjectAutodispatchDecisionItem,
  ProjectGoalAutopilotResponse,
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

export interface ProjectGoalBarProps {
  projectId: string;
  projectActive: boolean;
  onTaskDispatched?: () => void;
}

type EditorMode = "closed" | "edit" | "new_round";

const POLL_INTERVAL_MS = 6000;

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

const MODE_BADGE: Record<ProjectGoalUiMode, { label: string; tone: "accent" | "muted" | "ok" | "warn" | "danger" }> = {
  unset: { label: "未设目标", tone: "muted" },
  active: { label: "自动推进中", tone: "accent" },
  paused: { label: "已暂停", tone: "muted" },
  achieved: { label: "本轮已达成", tone: "ok" },
  waiting_human: { label: "等待人工处理", tone: "warn" },
  platform_blocked: { label: "平台暂不可用", tone: "danger" },
};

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
}: {
  projectId: string;
  item: ProjectAutodispatchDecisionItem;
}) {
  const meta = OUTCOME_META[item.outcome] ?? { label: item.outcome, tone: "muted" as const };
  const signalLabel = SIGNAL_LABELS[item.trigger_signal] ?? item.trigger_signal;
  return (
    <li className="ds-goal-history-item">
      <div className="ds-goal-history-head">
        <span className="ds-goal-pill" data-tone={meta.tone}>{meta.label}</span>
        <span className="ds-goal-history-signal">{signalLabel}</span>
        <span className="ds-goal-history-meta">v{item.goal_revision}</span>
        <time className="ds-goal-history-time" dateTime={item.created_at}>
          {formatTime(item.created_at)}
        </time>
      </div>
      {item.reason_detail && (
        <p className="ds-goal-history-detail">{item.reason_detail}</p>
      )}
      {item.dispatched_canvas_ids.length > 0 && (
        <div className="ds-goal-history-links">
          {item.dispatched_canvas_ids.map((canvasId) => (
            <Link
              key={canvasId}
              to={`/projects/${projectId}/tasks/${canvasId}`}
              className="ds-goal-inline-link"
            >
              任务 {canvasId.slice(0, 8)}
              <ArrowRight size={12} trigger="auto" />
            </Link>
          ))}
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
  const isEvaluating = Boolean(data.in_flight_decision_job_id);
  const badgeLabel = mode === "active" && isEvaluating ? "评估补位中" : badge.label;
  const historyCount = data.decisions.length + data.past_rounds.length;

  return (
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
              {mode === "achieved" && round?.sleep_reason_detail && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{round.sleep_reason_detail}</span>
                </>
              )}
            </div>

            {mode === "waiting_human" && (
              <div className="ds-goal-strip is-warn" role="status">
                <div className="ds-goal-strip-head">
                  <TriangleAlert size={14} trigger="none" />
                  <span>
                    {data.waiting_human_tasks.length > 0
                      ? `有 ${data.waiting_human_tasks.length} 项任务等待人工回复`
                      : round?.sleep_reason_detail ?? "当前需要补充输入后才能继续自动推进"}
                  </span>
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
                  <DecisionRow key={item.id} projectId={projectId} item={item} />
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
  );
}
