import {
  AirplaneTakeoff,
  Archive,
  ArrowClockwise,
  ArrowUpRight,
  GitMerge,
  Pause,
  Play,
  Trash,
} from "@phosphor-icons/react";
import { Link } from "react-router-dom";
import type { CanvasSummary } from "../api";
import { ActionButton, SemanticChip } from "../components/interactions/ActionPrimitives";
import { targetLine } from "../TaskList";
import {
  ACTIVE_TASK_JOB_STATUSES,
  deriveCanvasLifecycle,
  readScheduledStartAt,
} from "../task-lifecycle";
import { formatBeijingTime } from "../task-schedule";
import { STATUS_LABEL, formatDate, formatElapsed, formatTime, relativeTime } from "../ui";

export function TaskListCard({
  projectId,
  canvas,
  index,
  clock,
  onToggleExecution,
  onCancelLastJob,
  onStartNow,
  onResume,
  onRetry,
  onArchive,
  onUnarchive,
  onDelete,
}: {
  projectId: string;
  canvas: CanvasSummary;
  index: number;
  clock: number;
  onToggleExecution: (canvas: CanvasSummary, paused: boolean) => void;
  onCancelLastJob: (jobId: string) => void;
  onStartNow: (canvasId: string) => void;
  onResume: (canvasId: string) => void;
  onRetry: (canvas: CanvasSummary, isCompose: boolean) => void;
  onArchive: (canvasId: string) => void;
  onUnarchive: (canvasId: string) => void;
  onDelete: (canvas: CanvasSummary) => void;
}) {
  const scheduledStartAt = readScheduledStartAt(canvas.target_json);
  const lifecycle = deriveCanvasLifecycle(canvas, clock);
  const isActive = lifecycle.isActive;
  const isScheduled = lifecycle.status === "scheduled";
  const isArchived = lifecycle.status === "archived";
  const executionState = canvas.execution_state;
  const executionPausing = executionState === "pausing";
  const executionPaused = executionState === "paused";
  const isCompose = canvas.target_json?.kind === "compose";
  const isGoalAutodispatch = canvas.trigger_source === "goal_autodispatch";
  const waitingHuman = (canvas.open_human_request_count ?? 0) > 0;
  const hasCancellableJob = Boolean(
    !isArchived && canvas.last_job_id && canvas.last_job_status && ACTIVE_TASK_JOB_STATUSES.has(canvas.last_job_status),
  );
  const canRecover = !isArchived && !isActive && !executionPaused && canvas.job_count > 0;
  const executionElapsed = canvas.started_at
    ? formatElapsed(canvas.started_at, lifecycle.isActive ? null : lifecycle.endedAt, clock)
    : "未开始";
  const startExecValue = canvas.started_at
    ? relativeTime(canvas.started_at)
    : isScheduled && scheduledStartAt
      ? (formatBeijingTime(scheduledStartAt) ?? "定时等待")
      : isActive
        ? "等待启动"
        : "—";
  const startExecTitle = canvas.started_at
    ? `实际开始 ${formatTime(canvas.started_at)}`
    : isScheduled && scheduledStartAt
      ? `计划开始 ${formatBeijingTime(scheduledStartAt) ?? scheduledStartAt}`
      : "尚未有 Job 实际开始";
  const scheduleLabel = isScheduled ? formatBeijingTime(scheduledStartAt) : null;
  const targetText = targetLine(canvas.target_json).trim();
  const isUnfinished = lifecycle.status === "unfinished";
  const showLastCreatedRun = Boolean(
    canvas.last_job_status && (
      canvas.last_job_id !== canvas.last_terminal_job_id
      || canvas.last_job_status !== canvas.last_terminal_job_status
    ),
  );
  const diagnostic = canvas.unfinished_diagnostic;
  // 只要服务端给出了非 none 诊断或存在阻塞码（含 stalePhaseNote 兜底与归档未结清风险），就必须展示，不能被旧阶段标签或归档状态隐藏。
  const showDiagnosticSummary = Boolean(
    diagnostic && (diagnostic.kind !== "none" || Boolean(diagnostic.blocker)),
  );
  // 无开放人工请求时，最近运行文案不得再沿用「待人工」，避免与恢复等待或待核对归因冲突（#1918）。
  const lastJobStatusLabel = canvas.last_job_status === "waiting_human" && !waitingHuman
    ? (diagnostic?.kind === "platform_recovery_wait"
      ? "平台恢复等待"
      : diagnostic?.kind === "answered_human_resuming"
        ? "已回复 · 待续接"
        : "等待核对")
    : canvas.last_job_status
      ? (STATUS_LABEL[canvas.last_job_status] ?? canvas.last_job_status)
      : null;

  return (
    <article
      className="surface-shell deepsonar-reveal"
      style={{ animationDelay: `${index * 40}ms` }}
    >
      <div className="surface-core flex flex-col gap-2.5 p-3.5">
        <div className="flex items-start gap-2.5">
          <div
            className={`relative mt-0.5 grid size-6 shrink-0 place-items-center rounded-md ring-1 ${
              isArchived
                ? "bg-zinc-500/[.08] text-zinc-500 ring-white/[.06]"
                : waitingHuman
                  ? "bg-amber-400/[.12] text-[var(--badge-warn)] ring-amber-400/25"
                  : isScheduled
                    ? "bg-violet-400/[.08] text-violet-300 ring-violet-400/15"
                    : isActive
                      ? "bg-run-400/[.08] text-run-400 ring-run-400/15"
                      : "bg-white/[.03] text-zinc-500 ring-white/[.055]"
            }`}
          >
            {(isActive || waitingHuman) && !isArchived
              ? <span className="deepsonar-live-dot size-1.5 rounded-full bg-current" />
              : <span className="size-1.5 rounded-full bg-current" />}
          </div>
          <div className="min-w-0 flex-1">
            <Link
              to={`/projects/${projectId}/tasks/${canvas.id}`}
              className="line-clamp-1 text-[13px] font-semibold leading-5 tracking-[-.01em] text-[var(--text-strong)] hover:text-[var(--accent)]"
            >
              {canvas.title}
            </Link>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="theme-chip rounded border px-1.5 py-0.5 font-mono text-[9px] text-zinc-500" title={`完整任务编号：${canvas.id}`}>
                编号 · {canvas.id.slice(0, 8)}
              </span>
              {waitingHuman && (
                <SemanticChip tone="warn" dot live compact value="待人工" />
              )}
              {isGoalAutodispatch && (
                <SemanticChip tone="running" compact value="目标驱动" />
              )}
              {isCompose && (
                <SemanticChip
                  tone="warn"
                  compact
                  value={(
                    <span className="inline-flex items-center gap-1">
                      <GitMerge size={9} aria-hidden="true" />
                      组合续挖
                    </span>
                  )}
                />
              )}
            </div>
            {(scheduleLabel || targetText || !isUnfinished) && (
              <p className="mt-1 line-clamp-1 text-[11px] leading-4 text-zinc-500">
                {scheduleLabel
                  ? `计划 ${scheduleLabel} 开始`
                  : targetText || (canvas.ended_at ? lifecycle.reason : "任务正在等待范围解析")}
              </p>
            )}
            {isUnfinished && (
              <p className="mt-1 text-[11px] leading-4 text-[var(--badge-warn)]">
                {lifecycle.reason}
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ring-1"
              title={lifecycle.reason}
              style={{ color: lifecycle.color, background: `${lifecycle.color}18`, borderColor: `${lifecycle.color}38` }}
            >
              {lifecycle.label}
            </span>
            {lifecycle.interrupted && canvas.last_terminal_job_id ? (
              <Link className="text-[12px] text-[var(--accent)] hover:underline"
                to={`/projects/${projectId}/tasks/${canvas.id}?job=${encodeURIComponent(canvas.last_terminal_job_id)}`}>
                查看中断详情
              </Link>
            ) : isUnfinished ? (
              <>
                {canvas.last_terminal_job_id && (
                  <Link className="text-[12px] text-[var(--accent)] hover:underline"
                    to={`/projects/${projectId}/tasks/${canvas.id}?job=${encodeURIComponent(canvas.last_terminal_job_id)}`}>
                    查看运行详情
                  </Link>
                )}
                {showLastCreatedRun && lastJobStatusLabel && (
                  <span className="font-mono text-[9px] text-zinc-500">
                    最后创建的运行 · {lastJobStatusLabel}
                  </span>
                )}
              </>
            ) : lastJobStatusLabel && (
              <span className="font-mono text-[9px] text-zinc-500">
                最近运行 · {lastJobStatusLabel}
              </span>
            )}
          </div>
        </div>

        {showDiagnosticSummary && diagnostic && (
          <div
            aria-label="只读未收尾诊断"
            title={diagnostic.missing_evidence ?? undefined}
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2 text-[11px] leading-4 text-[var(--muted)]"
          >
            <span className="min-w-0 truncate text-[var(--text)]">{diagnostic.stop_reason}</span>
            <span className="shrink-0 rounded-full border border-[var(--line)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--muted)]">
              {diagnostic.owner}
            </span>
          </div>
        )}

        <div className="grid grid-cols-3 gap-1.5">
          <Metric label="运行" value={canvas.job_count} />
          <Metric label="发现" value={canvas.finding_count} tone={canvas.finding_count ? "var(--badge-high)" : undefined} />
          <Metric label="已确认" value={canvas.confirmed_count} tone={canvas.confirmed_count ? "var(--badge-success)" : undefined} />
        </div>

        <div className="grid grid-cols-3 gap-x-2 gap-y-1 border-t border-[var(--line)] pt-2">
          <LifecycleValue label="创建" value={formatDate(canvas.created_at)} title={formatTime(canvas.created_at)} />
          <LifecycleValue
            label="开始执行"
            value={startExecValue}
            title={startExecTitle}
            tone={isScheduled ? "#a78bfa" : canvas.started_at && isActive ? "var(--badge-success)" : undefined}
          />
          <LifecycleValue
            label="生命周期"
            value={executionElapsed}
            title={
              canvas.started_at
                ? (lifecycle.isActive ? "从实际开始执行到现在" : "从实际开始执行到终态结束")
                : "生命周期从实际开始执行起算；尚未开始"
            }
            tone={canvas.started_at && isActive ? "var(--badge-success)" : undefined}
          />
        </div>

        <div className="ds-task-card-footer">
          <span className="font-mono text-[9px] text-zinc-500">
            P{canvas.last_job_priority ?? "—"}
          </span>
          <div className="ds-task-card-ops">
            {!isArchived && (
              <ActionButton
                variant={executionPaused ? "primary" : "warn"}
                size="xs"
                disabled={executionPausing}
                title={executionPausing
                  ? `暂停中，尚有 ${canvas.execution_active_count} 个 Job 安全收尾`
                  : executionPaused
                    ? "解除任务暂停；不会清除定时计划或重试失败 Job"
                    : "阻止领取新 Job；已运行 Job 会安全收尾"}
                onClick={() => !executionPausing && onToggleExecution(canvas, executionPaused)}
                icon={executionPaused ? <Play size={11} /> : <Pause size={11} />}
              >
                {executionPausing
                  ? `暂停中 · ${canvas.execution_active_count} 个收尾`
                  : executionPaused
                    ? "开始"
                    : "暂停"}
              </ActionButton>
            )}
            {!isArchived && isScheduled && (
              <ActionButton
                variant="primary"
                size="xs"
                title="清除定时门禁，立即进入调度"
                onClick={() => onStartNow(canvas.id)}
                icon={<AirplaneTakeoff size={11} />}
              >
                立即开始
              </ActionButton>
            )}
            {canRecover && (
              <ActionButton
                variant="secondary"
                size="xs"
                title="优先重新执行全部启动中断 Worker（同 Job ID、新 Attempt）；否则恢复单个 Job 或唤醒 Hub"
                onClick={() => onResume(canvas.id)}
                icon={<ArrowClockwise size={11} />}
              >
                恢复
              </ActionButton>
            )}
            {!isArchived ? (
              <ActionButton
                variant="ghost"
                size="xs"
                title="归档任务：停止调度，历史保留，列表默认隐藏"
                onClick={() => onArchive(canvas.id)}
                icon={<Archive size={11} />}
              >
                归档
              </ActionButton>
            ) : (
              <ActionButton
                variant="secondary"
                size="xs"
                title="取消归档，恢复为可调度任务（需手动继续执行）"
                onClick={() => onUnarchive(canvas.id)}
                icon={<Archive size={11} />}
              >
                取消归档
              </ActionButton>
            )}
            <span className="ds-task-card-sep" aria-hidden="true" />
            {hasCancellableJob && (
              <ActionButton
                variant="danger"
                size="xs"
                title="取消当前活动运行"
                onClick={() => onCancelLastJob(canvas.last_job_id!)}
                icon={<Pause size={11} />}
              >
                取消
              </ActionButton>
            )}
            {canRecover && (
              <ActionButton
                variant="danger"
                size="xs"
                title="清空历史后从意图重新执行"
                onClick={() => onRetry(canvas, isCompose)}
                icon={<ArrowClockwise size={11} />}
              >
                重试
              </ActionButton>
            )}
            <ActionButton
              variant="danger"
              size="xs"
              title="永久删除任务及全部运行数据（不可恢复）"
              onClick={() => onDelete(canvas)}
              icon={<Trash size={11} />}
            >
              删除
            </ActionButton>
            <Link
              to={`/projects/${projectId}/tasks/${canvas.id}`}
              className="ds-action-btn group ml-0.5"
              data-variant="secondary"
              data-size="xs"
            >
              打开
              <ArrowUpRight
                size={11}
                className="transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
              />
            </Link>
          </div>
        </div>
      </div>
    </article>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="rounded-lg bg-white/[.02] px-2.5 py-1.5 ring-1 ring-[var(--line)]">
      <span className="block font-mono text-[8px] tracking-[.1em] text-zinc-500">{label}</span>
      <strong className="mt-0.5 block text-[14px] font-semibold tabular-nums leading-none text-[var(--text-strong)]" style={{ color: tone }}>{value}</strong>
    </div>
  );
}

function LifecycleValue({ label, value, title, tone }: { label: string; value: string; title?: string; tone?: string }) {
  return (
    <div className="min-w-0">
      <span className="block font-mono text-[8px] uppercase tracking-[.08em] text-zinc-500">{label}</span>
      <strong className="mt-0.5 block truncate text-[10px] font-medium tabular-nums text-zinc-400" style={{ color: tone }} title={title}>{value}</strong>
    </div>
  );
}
