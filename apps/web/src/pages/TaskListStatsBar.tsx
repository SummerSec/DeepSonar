import { HelpTip } from "../ui";
import {
  RUNNING_METRIC_HELP_TEXT,
  type RunningCanvasSummary,
  type TaskListFilter,
  type TaskListStatus,
} from "../task-running-summary";

export interface TaskListStatsBarProps {
  listStatus: TaskListStatus;
  listLabel: string;
  filter: TaskListFilter;
  loading: boolean;
  hasData: boolean;
  visibleCount: number;
  activeCount: number;
  runningSummary: RunningCanvasSummary;
  tasksWithFindingsCount: number;
  onSelectFilter: (next: TaskListFilter) => void;
}

export function TaskListStatsBar({
  listStatus,
  listLabel,
  filter,
  loading,
  hasData,
  visibleCount,
  activeCount,
  runningSummary,
  tasksWithFindingsCount,
  onSelectFilter,
}: TaskListStatsBarProps) {
  if (loading) {
    const placeholderLabels = listStatus === "active"
      ? [listLabel, "正在推进", "实际运行中", "有发现的任务"]
      : [listLabel, "正在推进", "有发现的任务"];
    return (
      <div
        className="ds-task-stats-bar is-loading"
        aria-hidden="true"
        data-testid="task-list-stats-skeleton"
      >
        {placeholderLabels.map((label) => (
          <span key={label} className="ds-task-stat-chip is-placeholder">
            <span className="ds-task-stat-label">{label}</span>
            <span className="ds-task-stat-placeholder skeleton-line" />
          </span>
        ))}
      </div>
    );
  }

  if (!hasData) return null;

  if (listStatus !== "active") {
    return (
      <div role="group" aria-label="任务列表统计" className="ds-task-stats-bar is-readonly">
        <span className="ds-task-stat-chip">
          <span className="ds-task-stat-label">{listLabel}</span>
          <strong className="ds-task-stat-value">{visibleCount}</strong>
        </span>
        <span className="ds-task-stat-chip is-active-tone">
          <span className="ds-task-stat-dot is-active" aria-hidden="true" />
          <span className="ds-task-stat-label">正在推进</span>
          <strong className="ds-task-stat-value">{activeCount}</strong>
        </span>
        <span className="ds-task-stat-chip is-finding-tone">
          <span className="ds-task-stat-dot is-finding" aria-hidden="true" />
          <span className="ds-task-stat-label">有发现的任务</span>
          <strong className="ds-task-stat-value">{tasksWithFindingsCount}</strong>
        </span>
      </div>
    );
  }

  const runningKnown = runningSummary.status === "known";
  const runningDisplay = runningKnown ? String(runningSummary.count) : "—";
  const runningAriaLabel = runningKnown
    ? `实际运行中 ${runningSummary.count} 个画布`
    : "实际运行中 状态未知";

  return (
    <div role="group" aria-label="任务列表统计" className="ds-task-stats-bar">
      <button
        type="button"
        className={`ds-task-stat-btn ${filter === "" ? "is-selected" : ""}`}
        aria-pressed={filter === ""}
        onClick={() => onSelectFilter("")}
      >
        <span className="ds-task-stat-label">全部任务</span>
        <strong className="ds-task-stat-value">{visibleCount}</strong>
      </button>

      <button
        type="button"
        className={`ds-task-stat-btn is-active-tone ${filter === "active" ? "is-selected" : ""}`}
        aria-pressed={filter === "active"}
        onClick={() => onSelectFilter(filter === "active" ? "" : "active")}
      >
        <span className="ds-task-stat-dot is-active" aria-hidden="true" />
        <span className="ds-task-stat-label">正在推进</span>
        <strong className="ds-task-stat-value">{activeCount}</strong>
      </button>

      <div
        className={`ds-task-stat-group is-running-tone ${filter === "running" ? "is-selected" : ""} ${!runningKnown ? "is-unknown" : ""}`}
      >
        <button
          type="button"
          className="ds-task-stat-btn is-grouped"
          aria-pressed={filter === "running"}
          aria-label={runningAriaLabel}
          title={runningKnown ? undefined : "部分或全部画布缺少实际执行状态，暂无法确认准确数量"}
          onClick={() => onSelectFilter(filter === "running" ? "" : "running")}
        >
          <span
            className={`ds-task-stat-dot ${
              !runningKnown
                ? "is-unknown"
                : (runningSummary.count ?? 0) > 0
                  ? "is-running is-live"
                  : "is-running"
            }`}
            aria-hidden="true"
          />
          <span className="ds-task-stat-label">实际运行中</span>
          <strong className="ds-task-stat-value">{runningDisplay}</strong>
        </button>
        <HelpTip label="实际运行中统计说明">{RUNNING_METRIC_HELP_TEXT}</HelpTip>
      </div>

      <button
        type="button"
        className={`ds-task-stat-btn is-finding-tone ${filter === "findings" ? "is-selected" : ""}`}
        aria-pressed={filter === "findings"}
        onClick={() => onSelectFilter(filter === "findings" ? "" : "findings")}
      >
        <span className="ds-task-stat-dot is-finding" aria-hidden="true" />
        <span className="ds-task-stat-label">有发现的任务</span>
        <strong className="ds-task-stat-value">{tasksWithFindingsCount}</strong>
      </button>
    </div>
  );
}
