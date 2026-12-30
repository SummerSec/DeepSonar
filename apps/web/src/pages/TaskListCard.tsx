import {
  Archive,
  ArrowUpRight,
  Ban,
  GitMerge,
  Pause,
  Play,
  Rocket,
  RotateCw,
  Trash,
} from "kubai-icons-react";
import { Link } from "react-router-dom";
import type { CanvasSummary } from "../api";
import { ActionButton, SemanticChip } from "../components/interactions/ActionPrimitives";
import { RunActions } from "../components/RunActions";
import { targetLine } from "../TaskList";
import {
  ACTIVE_TASK_JOB_STATUSES,
  deriveCanvasLifecycle,
  readScheduledStartAt,
} from "../task-lifecycle";
import { formatBeijingTime } from "../task-schedule";
import { STATUS_LABEL, formatDate, formatElapsed, formatTime, relativeTime } from "../ui";

const MAX_TARGET_PREVIEW_LEN = 120;
const PRESERVED_LAST_JOB_LABELS = new Set([
  "等待核对",
  "平台恢复等待",
  "已回复 · 待续接",
  "待人工",
]);

function compactTargetPreview(raw: string, maxLen = MAX_TARGET_PREVIEW_LEN): string {
  const cleaned = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:任务目标|目标|审计目标|背景)[：:]\s*/, "");
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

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
  const timeTitleParts = [`创建：${formatTime(canvas.created_at)}`];
  if (canvas.started_at) {
    timeTitleParts.push(`开始：${formatTime(canvas.started_at)}`);
  } else if (isScheduled && scheduledStartAt) {
    timeTitleParts.push(`计划开始：${formatBeijingTime(scheduledStartAt) ?? scheduledStartAt}`);
  }
  if (!lifecycle.isActive && lifecycle.endedAt) {
    timeTitleParts.push(`结束：${formatTime(lifecycle.endedAt)}`);
  }
  const timeTitle = timeTitleParts.join(" · ");
  const scheduleLabel = isScheduled ? formatBeijingTime(scheduledStartAt) : null;
  const isUnfinished = lifecycle.status === "unfinished";
  const targetPreview = isUnfinished ? compactTargetPreview(targetLine(canvas.target_json)) : "";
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
  const isRedundantLastJobLabel = Boolean(
    lastJobStatusLabel
    && !PRESERVED_LAST_JOB_LABELS.has(lastJobStatusLabel)
    && (
      lastJobStatusLabel === lifecycle.label
      || (lifecycle.status === "running" && canvas.last_job_status === "running")
    ),
  );
  const showInlinePause = !isArchived && (executionPausing || executionPaused || (!isScheduled && isActive));
  const showSchedulePauseInMenu = !isArchived && isScheduled;
  const belowThresholdCount = canvas.below_threshold_finding_count ?? 0;
  const excludedCount = canvas.excluded_or_archived_finding_count ?? 0;
  const secondaryFindingTitleParts: string[] = [];
  if (belowThresholdCount > 0) secondaryFindingTitleParts.push(`低于门槛原语 ${belowThresholdCount}`);
  if (excludedCount > 0) secondaryFindingTitleParts.push(`已驳回/归档/误报 ${excludedCount}`);
  const secondaryFindingTitle = secondaryFindingTitleParts.join(" · ");

  return (
    <article
      className="surface-shell deepsonar-reveal"
      style={{ animationDelay: `${index * 40}ms` }}
    >
      <div className="surface-core flex flex-col gap-2 p-3">
        <div className="flex items-start gap-2">
          <div
            className={`relative mt-0.5 grid size-5 shrink-0 place-items-center rounded-md ring-1 ${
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
              title={canvas.title}
              className="line-clamp-2 text-[13px] font-semibold leading-[1.35] tracking-[-.01em] text-[var(--text-strong)] hover:text-[var(--accent)]"
            >
              {canvas.title}
            </Link>
            <div className="mt-1 flex flex-wrap items-center gap-1">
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
                      <GitMerge size={9} trigger="none" aria-hidden="true" />
                      组合续挖
                    </span>
                  )}
                />
              )}
            </div>
            {scheduleLabel && (
              <p className="mt-1 line-clamp-1 text-[11px] leading-4 text-zinc-500">
                计划 {scheduleLabel} 开始
              </p>
            )}
            {isUnfinished && (
              <p className="mt-1 text-[11px] leading-4 text-[var(--badge-warn)]">
                {lifecycle.reason}
              </p>
            )}
            {isUnfinished && targetPreview && (
              <p className="mt-0.5 line-clamp-1 text-[11px] leading-4 text-zinc-500" title={targetPreview}>
                {targetPreview}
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
              <Link className="text-[11px] text-[var(--accent)] hover:underline"
                to={`/projects/${projectId}/tasks/${canvas.id}?job=${encodeURIComponent(canvas.last_terminal_job_id)}`}>
                查看中断详情
              </Link>
            ) : isUnfinished ? (
              <>
                {canvas.last_terminal_job_id && (
                  <Link className="text-[11px] text-[var(--accent)] hover:underline"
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
            ) : lastJobStatusLabel && !isRedundantLastJobLabel && (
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
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-1.5 text-[11px] leading-4 text-[var(--muted)]"
          >
            <span className="min-w-0 truncate text-[var(--text)]">{diagnostic.stop_reason}</span>
            <span className="shrink-0 rounded-full border border-[var(--line)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--muted)]">
              {diagnostic.owner}
            </span>
          </div>
        )}

        <div className="ds-task-card-meta">
          <div className="ds-task-card-stats tabular-nums">
            <span>
              运行 <strong>{canvas.job_count}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              发现{" "}
              <strong style={canvas.finding_count ? { color: "var(--badge-high)" } : undefined}>
                {canvas.finding_count}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              已确认{" "}
              <strong style={canvas.confirmed_count ? { color: "var(--badge-success)" } : undefined}>
                {canvas.confirmed_count}
              </strong>
            </span>
            {secondaryFindingTitle && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[var(--text-muted)]" title={secondaryFindingTitle}>
                  已折叠 {belowThresholdCount + excludedCount}
                </span>
              </>
            )}
          </div>
          <div className="ds-task-card-time tabular-nums" title={timeTitle}>
            <span>{formatDate(canvas.created_at)}</span>
            <span aria-hidden="true">·</span>
            <span>
              {isScheduled
                ? `计划 ${startExecValue}`
                : `耗时 ${executionElapsed}`}
            </span>
          </div>
        </div>

        <div className="ds-task-card-footer">
          <div className="ds-task-card-primary">
            {!isArchived && isScheduled ? (
              <ActionButton
                variant="primary"
                size="xs"
                title="清除定时门禁，立即进入调度"
                onClick={() => onStartNow(canvas.id)}
                icon={<Rocket size={12} trigger="auto" aria-hidden="true" />}
              >
                立即开始
              </ActionButton>
            ) : showInlinePause ? (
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
                icon={executionPaused
                  ? <Play size={12} trigger="auto" aria-hidden="true" />
                  : <Pause size={12} trigger="none" aria-hidden="true" />}
              >
                {executionPausing
                  ? `暂停中 · ${canvas.execution_active_count} 个收尾`
                  : executionPaused
                    ? "开始"
                    : "暂停"}
              </ActionButton>
            ) : null}
          </div>
          <div className="ds-task-card-ops">
            <RunActions label="更多任务操作" menuLabel="任务操作" compact>
              {showSchedulePauseInMenu && (
                <ActionButton
                  variant="ghost"
                  size="xs"
                  title="阻止领取新 Job；已运行 Job 会安全收尾"
                  onClick={() => onToggleExecution(canvas, false)}
                  icon={<Pause size={12} trigger="none" aria-hidden="true" />}
                >
                  暂停
                </ActionButton>
              )}
              {canRecover && (
                <ActionButton
                  variant="ghost"
                  size="xs"
                  title="优先重新执行全部启动中断 Worker（同 Job ID、新 Attempt）；否则恢复单个 Job 或唤醒 Hub"
                  onClick={() => onResume(canvas.id)}
                  icon={<RotateCw size={12} trigger="auto" aria-hidden="true" />}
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
                  icon={<Archive size={12} trigger="auto" aria-hidden="true" />}
                >
                  归档
                </ActionButton>
              ) : (
                <ActionButton
                  variant="ghost"
                  size="xs"
                  title="取消归档，恢复为可调度任务（需手动继续执行）"
                  onClick={() => onUnarchive(canvas.id)}
                  icon={<Archive size={12} trigger="auto" aria-hidden="true" />}
                >
                  取消归档
                </ActionButton>
              )}
              <div className="ds-menu-divider" role="separator" />
              {hasCancellableJob && (
                <ActionButton
                  variant="ghost"
                  size="xs"
                  data-tone="danger"
                  title="取消当前活动运行"
                  onClick={() => onCancelLastJob(canvas.last_job_id!)}
                  icon={<Ban size={12} trigger="auto" aria-hidden="true" />}
                >
                  取消
                </ActionButton>
              )}
              {canRecover && (
                <ActionButton
                  variant="ghost"
                  size="xs"
                  data-tone="danger"
                  title="清空历史后从意图重新执行"
                  onClick={() => onRetry(canvas, isCompose)}
                  icon={<RotateCw size={12} trigger="auto" aria-hidden="true" />}
                >
                  重试
                </ActionButton>
              )}
              <ActionButton
                variant="ghost"
                size="xs"
                data-tone="danger"
                title="永久删除任务及全部运行数据（不可恢复）"
                onClick={() => onDelete(canvas)}
                icon={<Trash size={12} trigger="auto" aria-hidden="true" />}
              >
                删除
              </ActionButton>
            </RunActions>
            <Link
              to={`/projects/${projectId}/tasks/${canvas.id}`}
              className="ds-action-btn group shrink-0 whitespace-nowrap"
              data-variant="secondary"
              data-size="xs"
            >
              打开
              <ArrowUpRight
                size={12}
                trigger="auto"
                aria-hidden="true"
                className="transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
              />
            </Link>
          </div>
        </div>
      </div>
    </article>
  );
}
