import {
  Activity,
  ArrowRight,
  ChevronDown,
  CircleCheck,
  MessagesSquare,
  RotateCw,
  Send,
  ShieldAlert,
  TriangleAlert,
} from "kubai-icons-react";
import { useMemo, useState } from "react";
import type React from "react";
import { Link } from "react-router-dom";
import type {
  ProjectAutodispatchDecisionItem,
  ProjectGoalAutopilotResponse,
  ProjectGoalInFlightDecisionJob,
  ProjectGoalRecentDecisionJob,
  ProjectGoalUiMode,
} from "@deepsonar/shared-types";
import { MAX_MAX_CONCURRENT_TASKS, MIN_MAX_CONCURRENT_TASKS } from "@deepsonar/shared-types";
import { formatTime } from "../../ui";
import {
  buildGoalEvaluationMarkdown,
  buildGoalEvaluationOpenUI,
  extractCompactSummary,
} from "../openui-report/goal-autopilot-openui";
import { OpenUIReportRenderer } from "../openui-report/OpenUIReportRenderer";
import {
  clampTaskCount,
  decisionStripClass,
  formatDecisionResultLabel,
  formatRunDuration,
  IN_FLIGHT_PHASE_META,
  JOB_STATUS_LABELS,
  resolveDispatchedTasks,
  SIGNAL_LABELS,
} from "./goal-autopilot-view-model";

export { DecisionRow, GoalDecisionHistoryPanel } from "./GoalDecisionHistoryPanel";

export function TaskCountStepper({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  return (
    <div className="ds-goal-stepper" role="group" aria-label="并发任务">
      <span className="ds-goal-stepper-label">并发任务</span>
      <div className="ds-goal-stepper-controls">
        <button
          type="button"
          className="ds-goal-step-btn"
          aria-label="减少并发任务"
          disabled={disabled || value <= MIN_MAX_CONCURRENT_TASKS}
          onClick={() => onChange(clampTaskCount(value - 1))}
        >
          −
        </button>
        <output className="ds-goal-step-val" aria-live="polite">{value}</output>
        <button
          type="button"
          className="ds-goal-step-btn"
          aria-label="增加并发任务"
          disabled={disabled || value >= MAX_MAX_CONCURRENT_TASKS}
          onClick={() => onChange(clampTaskCount(value + 1))}
        >
          +
        </button>
      </div>
    </div>
  );
}

export function GoalReplyComposer({
  value,
  submitting,
  inline = false,
  paused = false,
  inFlight = false,
  onChange,
  onSubmit,
  onCancel,
}: {
  value: string;
  submitting: boolean;
  inline?: boolean;
  paused?: boolean;
  inFlight?: boolean;
  onChange: (next: string) => void;
  onSubmit: (event?: React.FormEvent) => void;
  onCancel?: () => void;
}) {
  const submitLabel = paused
    ? "保存补充回复"
    : inFlight
      ? "发送回复"
      : "发送并重评";

  return (
    <form
      className={`ds-goal-reply-form${inline ? " is-inline" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && onCancel) {
          event.preventDefault();
          onCancel();
        } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          onSubmit();
        }
      }}
    >
      <div className="ds-goal-reply-row">
        <textarea
          className="ds-goal-reply-textarea"
          aria-label="向目标调度器发送补充回复"
          placeholder="补充缺失信息、范围说明或下一步指引（⌘/Ctrl + Enter 发送）…"
          rows={2}
          maxLength={4000}
          value={value}
          disabled={submitting}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
      <div className="ds-goal-reply-footer">
        <span className="ds-goal-reply-hint">
          {paused
            ? "自动推进当前已暂停；保存后将在恢复时纳入评估。"
            : inFlight
              ? "当前评估运行中；发送后将在下轮评估自动纳入。"
              : "发送后将写入本轮上下文并唤醒新一轮评估。"}
        </span>
        <div className="ds-goal-editor-actions">
          {onCancel && (
            <button
              type="button"
              className="ds-goal-btn ds-goal-btn-ghost ds-goal-btn-sm"
              disabled={submitting}
              onClick={onCancel}
            >
              取消
            </button>
          )}
          <button
            type="submit"
            className="ds-goal-btn ds-goal-btn-primary ds-goal-btn-sm"
            disabled={!value.trim() || submitting}
          >
            <Send size={13} trigger="auto" />
            {submitLabel}
          </button>
        </div>
      </div>
    </form>
  );
}

function shouldAutoExpandEval(
  uiMode: ProjectGoalUiMode,
  decision: ProjectAutodispatchDecisionItem | null,
): boolean {
  if (uiMode === "achieved" || uiMode === "waiting_human") return true;
  if (!decision) return false;
  return (
    decision.outcome === "failed"
    || decision.outcome === "suspended_platform"
    || decision.outcome === "rejected_preflight"
  );
}

function sanitizeRunningMessage(raw: string): string {
  return raw
    .replace(/[（(]\s*role\s*=\s*[a-zA-Z0-9_.-]+\s*[）)]/gi, "")
    .replace(/\brole\s*=\s*[a-zA-Z0-9_.-]+\s*[·,;，；|/-]?\s*/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[·,;，；|/]\s*$/g, "")
    .trim();
}

export function GoalStatusStrips({
  projectId,
  projectActive,
  data,
  inFlightJob,
  inFlightElapsed,
  inFlightSignalLabel,
  unrecordedTerminalJob,
  currentRoundLatestDecision,
  showAchievedResultStrip,
  showLatestDecisionStrip,
  showIdleWaitingHint,
  showWaitingHumanDecisionButton,
  showInlineWaitingReply,
  replyOpen,
  replyDraft,
  canRecheckNow,
  submitting,
  onInspectJob,
  onOpenFinding,
  onRecheck,
  onOpenReply,
  onReplyDraftChange,
  onReplySubmit,
}: {
  projectId: string;
  projectActive: boolean;
  data: ProjectGoalAutopilotResponse;
  inFlightJob: ProjectGoalInFlightDecisionJob | null;
  inFlightElapsed: string | null;
  inFlightSignalLabel: string | null;
  unrecordedTerminalJob: ProjectGoalRecentDecisionJob | null;
  currentRoundLatestDecision: ProjectAutodispatchDecisionItem | null;
  showAchievedResultStrip: boolean;
  showLatestDecisionStrip: boolean;
  showIdleWaitingHint: boolean;
  showWaitingHumanDecisionButton: boolean;
  showInlineWaitingReply: boolean;
  replyOpen: boolean;
  replyDraft: string;
  canRecheckNow: boolean;
  submitting: boolean;
  onInspectJob: (jobId: string) => void;
  onOpenFinding: (findingId: string) => void;
  onRecheck: () => void;
  onOpenReply: () => void;
  onReplyDraftChange: (next: string) => void;
  onReplySubmit: (event?: React.FormEvent) => void;
}) {
  const mode = data.ui_mode;
  const round = data.current_round;
  const inFlightPhase = inFlightJob ? (IN_FLIGHT_PHASE_META[inFlightJob.status] ?? IN_FLIGHT_PHASE_META.running) : null;
  const latestDecisionForOpenUI = currentRoundLatestDecision;
  const decisionJobIds = useMemo(
    () =>
      new Set(
        data.decisions
          .map((d) => d.decision_job_id)
          .filter((id): id is string => Boolean(id)),
      ),
    [data.decisions],
  );
  const handleEvalRef = (ref: string) => {
    if (decisionJobIds.has(ref)) onInspectJob(ref);
    else onOpenFinding(ref);
  };
  const evalDecisionKey = currentRoundLatestDecision
    ? `${mode}:${currentRoundLatestDecision.id}`
    : `${mode}:none`;
  const [evalToggleState, setEvalToggleState] = useState<{ key: string; expanded: boolean } | null>(null);
  const defaultEvalExpanded = shouldAutoExpandEval(mode, currentRoundLatestDecision);
  const evalExpanded = evalToggleState?.key === evalDecisionKey
    ? evalToggleState.expanded
    : defaultEvalExpanded;
  const evalOpenUI = useMemo(
    () => (evalExpanded && latestDecisionForOpenUI ? buildGoalEvaluationOpenUI(data, latestDecisionForOpenUI) : null),
    [evalExpanded, data, latestDecisionForOpenUI],
  );
  const evalMarkdown = useMemo(
    () => (evalExpanded && latestDecisionForOpenUI ? buildGoalEvaluationMarkdown(data, latestDecisionForOpenUI) : null),
    [evalExpanded, data, latestDecisionForOpenUI],
  );
  const toggleEvalExpanded = () => {
    setEvalToggleState({ key: evalDecisionKey, expanded: !evalExpanded });
  };
  const inFlightEngine = inFlightJob
    ? [inFlightJob.agent_cli, inFlightJob.model].filter(Boolean).join(" / ")
    : "";
  const inFlightEventClean = inFlightJob?.latest_event_message
    ? sanitizeRunningMessage(inFlightJob.latest_event_message)
    : "";

  return (
    <>
      {inFlightJob && inFlightPhase && (
        <div className="ds-goal-strip is-running" role="status" aria-live="polite">
          <div className="ds-goal-strip-top">
            <div
              className="ds-goal-strip-head"
              title={inFlightEngine ? `执行引擎：${inFlightEngine}` : undefined}
            >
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
            </div>
            <div className="ds-goal-strip-actions">
              <button
                type="button"
                className="ds-goal-btn ds-goal-btn-sm"
                onClick={() => onInspectJob(inFlightJob.id)}
              >
                <Activity size={13} trigger="auto" />
                查看实时过程
              </button>
            </div>
          </div>
          <p
            className="ds-goal-strip-detail is-clamped"
            title={inFlightJob.latest_event_message ?? undefined}
          >
            {inFlightEventClean
              ? `最新动态：${inFlightEventClean}`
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
                  ? "最近评估运行已结束（未写入目标驱动决策）"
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
                onClick={() => onInspectJob(unrecordedTerminalJob.id)}
              >
                <Activity size={13} trigger="auto" />
                {unrecordedTerminalJob.status === "succeeded" ? "查看执行详情" : "查看失败日志"}
              </button>
              {canRecheckNow && (
                <button
                  type="button"
                  className="ds-goal-btn ds-goal-btn-sm"
                  disabled={submitting}
                  onClick={onRecheck}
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

      {showAchievedResultStrip && (() => {
        const achievedDuration = currentRoundLatestDecision
          ? formatRunDuration(
            currentRoundLatestDecision.decision_job_started_at,
            currentRoundLatestDecision.decision_job_finished_at,
          )
          : null;
        const achievedSummary = round?.sleep_reason_detail ?? currentRoundLatestDecision?.reason_detail;
        const showingAchievedOpenUI = Boolean(evalOpenUI && evalExpanded);
        return (
          <div className="ds-goal-strip is-ok" role="status">
            <div className="ds-goal-strip-top">
              <div className="ds-goal-strip-head">
                <CircleCheck size={14} trigger="none" />
                <strong>{showingAchievedOpenUI ? "评估详情" : "最近评估 · 本轮已达成"}</strong>
                {achievedDuration && (
                  <span className="ds-goal-strip-mono">{achievedDuration}</span>
                )}
                {currentRoundLatestDecision && (
                  <time className="ds-goal-strip-mono" dateTime={currentRoundLatestDecision.created_at}>
                    {formatTime(currentRoundLatestDecision.created_at)}
                  </time>
                )}
              </div>
              <div className="ds-goal-strip-actions">
                {latestDecisionForOpenUI && (
                  <button
                    type="button"
                    className="ds-goal-btn ds-goal-btn-sm"
                    aria-expanded={evalExpanded}
                    onClick={toggleEvalExpanded}
                  >
                    <ChevronDown
                      size={13}
                      trigger="none"
                      className={`ds-goal-chevron${evalExpanded ? " is-open" : ""}`}
                    />
                    {evalExpanded ? "收起评估详情" : "展开评估详情"}
                  </button>
                )}
                {currentRoundLatestDecision?.decision_job_id && (
                  <button
                    type="button"
                    className="ds-goal-btn ds-goal-btn-sm"
                    onClick={() => onInspectJob(currentRoundLatestDecision.decision_job_id!)}
                  >
                    <Activity size={13} trigger="auto" />
                    查看执行详情
                  </button>
                )}
              </div>
            </div>
            {showingAchievedOpenUI && evalOpenUI ? (
              <div className="ds-goal-openui-surface">
                <OpenUIReportRenderer
                  source={evalOpenUI}
                  fallbackMarkdown={evalMarkdown}
                  onOpenFinding={handleEvalRef}
                  onOpenFact={handleEvalRef}
                />
              </div>
            ) : achievedSummary && (
              <p className="ds-goal-strip-detail is-clamped" title={achievedSummary}>
                {extractCompactSummary(achievedSummary, achievedSummary)}
              </p>
            )}
          </div>
        );
      })()}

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
        const showingLatestOpenUI = Boolean(evalOpenUI && evalExpanded);
        return (
          <div className={`ds-goal-strip ${decisionStripClass(latest.outcome)}`} role="status">
            <div className="ds-goal-strip-top">
              <div className="ds-goal-strip-head">
                {latest.outcome === "dispatched" && <CircleCheck size={14} trigger="none" />}
                {isFailedOutcome && <TriangleAlert size={14} trigger="none" />}
                {showingLatestOpenUI ? (
                  <>
                    <strong>评估详情</strong>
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
                  </>
                ) : (
                  <>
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
                  </>
                )}
              </div>
              <div className="ds-goal-strip-actions">
                {latestDecisionForOpenUI && (
                  <button
                    type="button"
                    className="ds-goal-btn ds-goal-btn-sm"
                    aria-expanded={evalExpanded}
                    onClick={toggleEvalExpanded}
                  >
                    <ChevronDown
                      size={13}
                      trigger="none"
                      className={`ds-goal-chevron${evalExpanded ? " is-open" : ""}`}
                    />
                    {evalExpanded ? "收起评估详情" : "展开评估详情"}
                  </button>
                )}
                {latest.decision_job_id && (
                  <button
                    type="button"
                    className="ds-goal-btn ds-goal-btn-sm"
                    onClick={() => onInspectJob(latest.decision_job_id!)}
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
                    onClick={onRecheck}
                  >
                    <RotateCw size={13} trigger="auto" />
                    立即重评
                  </button>
                )}
              </div>
            </div>
            {showingLatestOpenUI && evalOpenUI ? (
              <div className="ds-goal-openui-surface">
                <OpenUIReportRenderer
                  source={evalOpenUI}
                  fallbackMarkdown={evalMarkdown}
                  onOpenFinding={handleEvalRef}
                  onOpenFact={handleEvalRef}
                />
              </div>
            ) : latestDetail && (
              <p className="ds-goal-strip-detail is-clamped" title={latestDetail}>
                {extractCompactSummary(latestDetail, latestDetail)}
              </p>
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
              <span>空闲槽位 {data.slots.free_slots} · 暂无评估</span>
            </div>
            {projectActive && (
              <div className="ds-goal-strip-actions">
                <button
                  type="button"
                  className="ds-goal-btn ds-goal-btn-sm"
                  disabled={submitting}
                  onClick={onRecheck}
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
            <div className="ds-goal-strip-actions">
              {data.waiting_human_tasks.length > 0 && projectActive && !replyOpen && (
                <button
                  type="button"
                  className="ds-goal-btn ds-goal-btn-sm"
                  disabled={submitting}
                  onClick={onOpenReply}
                >
                  <MessagesSquare size={13} trigger="auto" />
                  补充回复
                </button>
              )}
              {projectActive && !inFlightJob && (
                <button
                  type="button"
                  className="ds-goal-btn ds-goal-btn-sm"
                  disabled={submitting}
                  onClick={onRecheck}
                >
                  <RotateCw size={13} trigger="auto" />
                  立即重评
                </button>
              )}
              {showWaitingHumanDecisionButton && currentRoundLatestDecision?.decision_job_id && (
                <button
                  type="button"
                  className="ds-goal-btn ds-goal-btn-sm"
                  onClick={() => onInspectJob(currentRoundLatestDecision.decision_job_id!)}
                >
                  <Activity size={13} trigger="auto" />
                  查看评估详情
                </button>
              )}
            </div>
          </div>
          {data.waiting_human_tasks.length > 0 && round?.sleep_reason_detail && (
            <p className="ds-goal-strip-detail">{round.sleep_reason_detail}</p>
          )}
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
          {showInlineWaitingReply && (
            <GoalReplyComposer
              value={replyDraft}
              submitting={submitting}
              inline={true}
              paused={false}
              inFlight={Boolean(inFlightJob)}
              onChange={onReplyDraftChange}
              onSubmit={onReplySubmit}
            />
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
  );
}
