import type { Dispatch, SetStateAction } from "react";
import { api, type CanvasSummary } from "../api";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { composeDeleteErrorMessage, composeRetryErrorMessage } from "../composeTaskModel";
import type { TaskListFilter } from "../task-running-summary";
import type { ToastKind } from "../toast";
import { useTaskRetry } from "../use-task-retry";

export function useTaskListActions({
  projectId,
  filter,
  setCanvases,
  flash,
}: {
  projectId: string | undefined;
  filter: TaskListFilter;
  setCanvases: Dispatch<SetStateAction<CanvasSummary[]>>;
  flash: (message: string, kind?: ToastKind) => void;
}) {
  const confirm = useConfirmDialog();
  const retryAction = useTaskRetry(projectId, confirm);

  const handleToggleExecution = async (canvas: CanvasSummary, executionPaused: boolean) => {
    try {
      const result = executionPaused
        ? await api.startTask(canvas.id)
        : await api.pauseTask(canvas.id);
      setCanvases((list) => list.map((item) => item.id === canvas.id ? {
        ...item,
        execution_state: result.execution_state,
        execution_active_count: result.active_count,
        pending_count: result.pending_count,
        ...(result.active_count === 0 && typeof item.has_running_job === "boolean"
          ? { has_running_job: false }
          : {}),
      } : item));
      if (result.execution_state === "pausing") {
        flash(`暂停中，尚有 ${result.active_count} 个 Job 安全收尾`, "warn");
      } else {
        flash(result.execution_state === "paused" ? "任务已暂停" : "任务已开始");
      }
    } catch (e) {
      flash(`任务控制失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleCancelLastJob = async (canvas: CanvasSummary) => {
    const jobId = canvas.last_job_id;
    if (!jobId || !await confirm({
      title: `取消「${canvas.title}」的本次运行？`,
      description: "将请求停止这次运行，尚未完成的工作会中断。任务和已有记录会保留。",
      confirmLabel: "确认取消运行",
      cancelLabel: "保留运行",
      tone: "danger",
    })) return;
    try {
      await api.cancelJob(jobId);
      flash("已提交取消请求");
    } catch (e) {
      flash(`取消失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleStartNow = async (canvasId: string) => {
    try {
      const r = await api.resumeTaskSession(canvasId);
      if (r.action === "start_now") flash(r.message ?? "已立即开始");
      else if (r.action === "already_running") flash(r.message ?? "任务已在执行");
      else flash("已提交启动请求");
    } catch (e) {
      flash(`立即开始失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleResume = async (canvasId: string) => {
    try {
      const r = await api.resumeTaskSession(canvasId);
      if (r.action === "already_running") flash(r.message ?? "任务已在执行");
      else if (r.action === "rerun_interrupted_jobs") {
        flash(r.message ?? `已重新入队 ${r.jobs?.length ?? 0} 个中断 Worker（同 Job ID、新 Attempt）`);
      }
      else if (r.action === "resume_job") flash("已恢复单个可恢复 Job");
      else if (r.action === "start_now") flash(r.message ?? "已立即开始");
      else flash("没有中断 Worker；已唤醒 Hub 继续决策");
    } catch (e) {
      flash(`继续执行失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleRetry = async (canvas: CanvasSummary, isCompose: boolean) => {
    try {
      if (!await retryAction.run(canvas.id, {
        title: `清空「${canvas.title}」的历史并重新执行？`,
        description: isCompose
          ? "将清空本画布的运行数据，并按冻结种子重新投影后执行。项目历史 Finding 库存不会删除；若种子已失效，系统会拒绝重试。"
          : "将删除本任务的全部运行历史和本轮 Finding，并按原意图从零重跑。此操作不可撤销。",
        confirmLabel: "清空并重试",
        tone: "danger",
      })) return;
      flash("已清空历史并重新开始执行");
    } catch (e) {
      flash(composeRetryErrorMessage(e), "error");
    }
  };

  const handleArchive = async (canvasId: string) => {
    if (!await confirm({
      title: "归档该任务？",
      description: "任务将停止调度并从默认列表隐藏。工作区快照将一并归档，释放配额并回收只读卷。已有挂载记录的快照保留供只读审计，无作业引用的快照和未共享的内容将在宽限期后永久清理。取消归档不会恢复快照。",
      confirmLabel: "归档任务",
      tone: "danger",
    })) return;
    try {
      const r = await api.archiveTask(canvasId);
      flash(r.cancelled_jobs > 0 ? `已归档（取消 ${r.cancelled_jobs} 个活动 Job）` : "已归档");
      setCanvases((list) =>
        filter === "archived"
          ? list
          : list.filter((c) => c.id !== canvasId),
      );
    } catch (e) {
      flash(`归档失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleUnarchive = async (canvasId: string) => {
    try {
      await api.unarchiveTask(canvasId);
      flash("已取消归档");
      setCanvases((list) =>
        filter === "archived"
          ? list.filter((c) => c.id !== canvasId)
          : list.map((c) => (c.id === canvasId ? { ...c, status: "active" as const, archived_at: null } : c)),
      );
    } catch (e) {
      flash(`取消归档失败：${e instanceof Error ? e.message : e}`, "error");
    }
  };

  const handleDelete = async (canvas: CanvasSummary) => {
    if (!await confirm({
      title: `永久删除任务「${canvas.title}」？`,
      description: "任务、执行记录、发现、画布、报告和全部工作区快照都将永久删除，无法恢复。系统还会清理没有其他快照引用的内容。",
      confirmLabel: "永久删除",
      tone: "danger",
    })) return;
    try {
      await api.deleteTask(canvas.id);
      flash("任务已永久删除");
      setCanvases((list) => list.filter((c) => c.id !== canvas.id));
    } catch (e) {
      flash(composeDeleteErrorMessage(e), "error");
    }
  };

  return {
    handleToggleExecution,
    handleCancelLastJob,
    handleStartNow,
    handleResume,
    handleRetry,
    handleArchive,
    handleUnarchive,
    handleDelete,
  };
}
