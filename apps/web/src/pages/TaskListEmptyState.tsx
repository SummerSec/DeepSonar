import { ClearDateFilter } from "../components/ProjectDateFilter";
import type { RunningCanvasSummary, TaskListFilter, TaskListStatus } from "../task-running-summary";
import { EmptyState, PrimaryButton, SecondaryButton } from "../ui";

export function TaskListEmptyState({
  canvasesCount,
  hasRange,
  filter,
  listStatus,
  runningSummaryStatus,
  projectActive,
  onClearFilter,
  onStartGoal,
  onCreateStandardTask,
}: {
  canvasesCount: number;
  hasRange: boolean;
  filter: TaskListFilter;
  listStatus: TaskListStatus;
  runningSummaryStatus: RunningCanvasSummary["status"];
  projectActive: boolean;
  onClearFilter: () => void;
  onStartGoal: () => void;
  onCreateStandardTask: () => void;
}) {
  if (canvasesCount === 0 && hasRange) {
    return (
      <EmptyState
        title="当前时间范围内没有匹配的任务"
        action={<ClearDateFilter dateKey="task_date" />}
      />
    );
  }
  if (filter === "unfinished") {
    return (
      <EmptyState
        title="当前没有未收尾的任务"
        action={<SecondaryButton type="button" onClick={onClearFilter}>查看全部任务</SecondaryButton>}
      />
    );
  }
  if (filter === "running") {
    return runningSummaryStatus === "unknown" ? (
      <EmptyState
        title="当前无法确认实际运行中的画布"
        hint="列表数据缺少实际执行状态，暂不能确认是否为 0；请刷新重试或查看全部任务。"
        action={<SecondaryButton type="button" onClick={onClearFilter}>查看全部任务</SecondaryButton>}
      />
    ) : (
      <EmptyState
        title="当前没有实际运行中的画布"
        hint="正在排队、等待人工回复或准备环境的画布不计入实际运行中。"
        action={<SecondaryButton type="button" onClick={onClearFilter}>查看全部任务</SecondaryButton>}
      />
    );
  }
  if (listStatus === "knowledge_history") {
    return (
      <EmptyState
        title="暂无知识整理历史"
        hint="切换筛选条件查看其它任务。"
        action={<SecondaryButton type="button" onClick={onClearFilter}>查看全部任务</SecondaryButton>}
      />
    );
  }
  if (listStatus === "archived") {
    return (
      <EmptyState
        title="暂无已归档任务"
        hint="切换筛选条件查看其它任务。"
        action={<SecondaryButton type="button" onClick={onClearFilter}>查看全部任务</SecondaryButton>}
      />
    );
  }
  if (canvasesCount > 0) {
    return (
      <EmptyState
        title="没有匹配当前筛选的任务"
        hint="切换筛选条件查看其它任务。"
        action={<SecondaryButton type="button" onClick={onClearFilter}>查看全部任务</SecondaryButton>}
      />
    );
  }
  return (
    <EmptyState
      title="开启目标驱动或下达单次任务"
      hint="设定项目目标由系统持续推进，或直接创建单次任务。"
      action={projectActive && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <PrimaryButton onClick={onStartGoal}>开启目标驱动</PrimaryButton>
          <SecondaryButton onClick={onCreateStandardTask}>下达单次任务</SecondaryButton>
        </div>
      )}
    />
  );
}
