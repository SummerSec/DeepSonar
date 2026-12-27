import {
  Activity,
  ArrowRight,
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
} from "@deepsonar/shared-types";
import { MAX_MAX_DISPATCH_PER_WAKE, MIN_MAX_DISPATCH_PER_WAKE } from "@deepsonar/shared-types";
import { formatTime } from "../../ui";
import { SlidingTabPill } from "../interactions/ActionPrimitives";
import {
  buildGoalAutopilotMarkdown,
  buildGoalAutopilotOpenUI,
} from "../openui-report/goal-autopilot-openui";
import { OpenUIReportRenderer } from "../openui-report/OpenUIReportRenderer";
import {
  clampTaskCount,
  decisionStripClass,
  formatDecisionResultLabel,
  formatRunDuration,
  IN_FLIGHT_PHASE_META,
  JOB_STATUS_LABELS,
  OUTCOME_META,
  resolveDispatchedTasks,
  SIGNAL_LABELS,
} from "./goal-autopilot-view-model";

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

export function DecisionRow({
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
  onRecheck: () => void;
  onOpenReply: () => void;
  onReplyDraftChange: (next: string) => void;
  onReplySubmit: (event?: React.FormEvent) => void;
}) {
  const mode = data.ui_mode;
  const round = data.current_round;
  const inFlightPhase = inFlightJob ? (IN_FLIGHT_PHASE_META[inFlightJob.status] ?? IN_FLIGHT_PHASE_META.running) : null;

  return (
    <>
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
                onClick={() => onInspectJob(inFlightJob.id)}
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
                  onClick={() => onInspectJob(currentRoundLatestDecision.decision_job_id!)}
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

export function GoalDecisionHistoryPanel({
  projectId,
  data,
  onInspectJob,
}: {
  projectId: string;
  data: ProjectGoalAutopilotResponse;
  onInspectJob: (jobId: string) => void;
}) {
  const [viewMode, setViewMode] = useState<"timeline" | "brief">("timeline");
  const messages = data.messages ?? [];
  const briefOpenUI = useMemo(() => buildGoalAutopilotOpenUI(data), [data]);
  const briefMarkdown = useMemo(() => buildGoalAutopilotMarkdown(data), [data]);
  const decisionJobIds = useMemo(
    () =>
      new Set(
        data.decisions
          .map((d) => d.decision_job_id)
          .filter((id): id is string => Boolean(id)),
      ),
    [data.decisions],
  );
  const handleDecisionRef = (ref: string) => {
    if (decisionJobIds.has(ref)) onInspectJob(ref);
  };

  return (
    <div className="ds-goal-history" aria-label="目标推进记录">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="目标推进视图模式"
          className="openui-inline-tabs inline-flex items-center gap-1 rounded-full border p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "timeline"}
            onClick={() => setViewMode("timeline")}
            className={`relative rounded-full px-3 py-1 text-[12px] font-medium transition-colors ${
              viewMode === "timeline"
                ? "text-[var(--text)]"
                : "text-[var(--muted)] hover:text-[var(--text)]"
            }`}
          >
            {viewMode === "timeline" && (
              <SlidingTabPill layoutId={`goal-history-mode-pill-${projectId}`} />
            )}
            <span className="relative z-10">记录时间线</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "brief"}
            onClick={() => setViewMode("brief")}
            className={`relative rounded-full px-3 py-1 text-[12px] font-medium transition-colors ${
              viewMode === "brief"
                ? "text-[var(--text)]"
                : "text-[var(--muted)] hover:text-[var(--text)]"
            }`}
          >
            {viewMode === "brief" && (
              <SlidingTabPill layoutId={`goal-history-mode-pill-${projectId}`} />
            )}
            <span className="relative z-10">推进简报</span>
          </button>
        </div>
      </div>

      {viewMode === "brief" ? (
        <OpenUIReportRenderer
          source={briefOpenUI}
          fallbackMarkdown={briefMarkdown}
          onOpenFinding={handleDecisionRef}
          onOpenFact={handleDecisionRef}
        />
      ) : (
        <>
          {messages.length > 0 && (
        <div className="ds-goal-history-section">
          <h3 className="ds-goal-history-title">本轮补充回复</h3>
          <ul className="ds-goal-history-list">
            {messages.slice(0, 10).map((msg) => (
              <li key={msg.id} className="ds-goal-history-item">
                <div className="ds-goal-history-head">
                  <span className="ds-goal-pill" data-tone="info">人工回复</span>
                  <span className="ds-goal-history-meta">v{msg.goal_revision}</span>
                  {msg.sent_by && <span className="ds-goal-history-meta">{msg.sent_by}</span>}
                  <time className="ds-goal-history-time" dateTime={msg.created_at}>
                    {formatTime(msg.created_at)}
                  </time>
                </div>
                <p className="ds-goal-history-detail">{msg.body}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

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
                onInspectJob={onInspectJob}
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
        </>
      )}
    </div>
  );
}
