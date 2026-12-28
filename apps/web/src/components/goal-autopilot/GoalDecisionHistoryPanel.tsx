import { Activity, ArrowRight } from "kubai-icons-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type {
  ProjectAutodispatchDecisionItem,
  ProjectGoalAutopilotResponse,
} from "@deepsonar/shared-types";
import { formatTime } from "../../ui";
import { SlidingTabPill } from "../interactions/ActionPrimitives";
import {
  buildGoalAutopilotMarkdown,
  buildGoalAutopilotOpenUI,
} from "../openui-report/goal-autopilot-openui";
import { OpenUIReportRenderer } from "../openui-report/OpenUIReportRenderer";
import {
  formatRunDuration,
  JOB_STATUS_LABELS,
  OUTCOME_META,
  resolveDispatchedTasks,
  SIGNAL_LABELS,
} from "./goal-autopilot-view-model";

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

export function GoalDecisionHistoryPanel({
  projectId,
  data,
  onInspectJob,
  onOpenFinding,
}: {
  projectId: string;
  data: ProjectGoalAutopilotResponse;
  onInspectJob: (jobId: string) => void;
  onOpenFinding?: (findingId: string) => void;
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
    else onOpenFinding?.(ref);
  };

  return (
    <div className={`ds-goal-history${viewMode === "brief" ? " is-brief" : ""}`} aria-label="目标推进记录">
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
