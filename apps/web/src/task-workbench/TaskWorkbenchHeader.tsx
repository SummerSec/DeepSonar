import { ArrowLeft, CaretDown, CaretUp } from "@phosphor-icons/react";
import { useCallback, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { EffectiveFindingProtocol } from "../api";
import {
  SemanticChip,
  SmoothCollapse,
  type SemanticTone,
} from "../components/interactions/ActionPrimitives";
import type { TaskLifecycleStatus } from "../task-lifecycle";
import { formatDate, formatTime } from "../ui";
import type { OverviewStatKind } from "./TaskOverview";
import type {
  TaskCognitionStatus,
  TaskDeliveryStatus,
  TaskOutcomeSummary,
  TaskStatusLines,
} from "./types";

const TASK_HEADER_COLLAPSE_KEY = "deepsonar:task-header-collapsed";

export function useTaskHeaderCollapsed(): readonly [boolean, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return typeof window !== "undefined" && window.localStorage.getItem(TASK_HEADER_COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggle = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        if (typeof window !== "undefined") window.localStorage.setItem(TASK_HEADER_COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        // 忽略受限环境存储异常
      }
      return next;
    });
  }, []);
  return [collapsed, toggle] as const;
}

export function executionChipTone(status: TaskLifecycleStatus): SemanticTone {
  if (status === "running" || status === "reporting") return "running";
  if (status === "pausing" || status === "paused") return "warn";
  if (status === "failed") return "danger";
  if (status === "completed" || status === "analysis_complete") return "success";
  return "neutral";
}

export function cognitionChipTone(status: TaskCognitionStatus): SemanticTone {
  if (status === "needs_human") return "warn";
  if (status === "conflict") return "danger";
  if (status === "supported") return "success";
  return "neutral";
}

export function deliveryChipTone(status: TaskDeliveryStatus): SemanticTone {
  if (status === "delivered") return "success";
  if (status === "stale") return "warn";
  if (status === "draft") return "running";
  return "neutral";
}

export function decisionChipTone(decisionLabel: string | null | undefined, lifecycleActive: boolean): SemanticTone {
  if (!decisionLabel) return "neutral";
  if (decisionLabel.includes("暂停")) return "warn";
  if (lifecycleActive && decisionLabel.includes("自驱")) return "running";
  return "neutral";
}

export function TaskWorkbenchHeader({
  projectId,
  title,
  outcome,
  statusLines,
  findingProtocol,
  decisionLabel,
  createdAt,
  startExecValue,
  startExecTitle,
  lifecycleActive,
  countsReady = true,
  loadFailed = false,
  reportState = "ready",
  executionElapsed,
  startedAt,
  endValue,
  endTitle,
  onOpenStat,
  onOpenReport,
  collapsed = false,
  onToggleCollapsed,
  actions,
}: {
  projectId: string;
  title: string;
  outcome: TaskOutcomeSummary;
  statusLines: TaskStatusLines;
  findingProtocol?: EffectiveFindingProtocol | null;
  decisionLabel?: string | null;
  createdAt?: string;
  startExecValue: string;
  startExecTitle?: string;
  lifecycleActive: boolean;
  countsReady?: boolean;
  loadFailed?: boolean;
  reportState?: "loading" | "unavailable" | "ready";
  executionElapsed: string;
  startedAt?: string | null;
  endValue: string;
  endTitle?: string;
  onOpenStat?: (kind: OverviewStatKind) => void;
  onOpenReport?: () => void;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  actions?: ReactNode;
}) {
  const execTone = executionChipTone(statusLines.execution.status);
  const cogTone = cognitionChipTone(statusLines.cognition.status);
  const reportPlaceholder = reportState === "loading" ? "加载中…" : reportState === "unavailable" ? "暂不可用" : null;
  const delTone = reportPlaceholder ? "neutral" : deliveryChipTone(statusLines.delivery.status);
  const execLive = statusLines.execution.status === "running" || statusLines.execution.status === "reporting";
  const decisionText = decisionLabel
    ? lifecycleActive
      ? decisionLabel
      : `${decisionLabel}（本任务已无活动执行）`
    : null;
  const decisionTone = decisionChipTone(decisionLabel, lifecycleActive);

  const confirmedText = outcome.findings_stats_unavailable ? "暂不可用" : outcome.confirmed_count;
  const pendingText = outcome.findings_stats_unavailable ? "暂不可用" : outcome.pending_verification_count;
  const needsHumanText = outcome.findings_stats_unavailable || outcome.facts_stats_unavailable
    ? "暂不可用"
    : outcome.needs_human_count;
  const confirmedTone: SemanticTone = !outcome.findings_stats_unavailable && outcome.confirmed_count > 0 ? "success" : "neutral";
  const pendingTone: SemanticTone = !outcome.findings_stats_unavailable && outcome.pending_verification_count > 0 ? "running" : "neutral";
  const needsHumanTone: SemanticTone = !(outcome.findings_stats_unavailable || outcome.facts_stats_unavailable) && outcome.needs_human_count > 0
    ? "warn"
    : "neutral";
  const reportText = outcome.current_report_version == null
    ? "报告未生成"
    : outcome.report_stale
      ? `报告 v${outcome.current_report_version}（已过时）`
      : outcome.report_freshness_unknown
        ? `报告 v${outcome.current_report_version}（时效暂未核实）`
        : `报告 v${outcome.current_report_version}`;

  return (
    <div className={`task-workbench-header mx-3 mt-3 flex shrink-0 flex-wrap items-start gap-2 rounded-[20px] bg-white/[.03] px-3 ring-1 ring-white/[.06] sm:items-center sm:gap-3 ${collapsed ? "is-collapsed py-1.5" : "min-h-14 py-2.5"}`}>
      <Link
        to={`/projects/${projectId}/tasks`}
        className={`order-1 flex items-center gap-1.5 rounded-full theme-surface px-3 text-[11px] text-zinc-400 transition-colors hover:bg-[var(--surface-tint-strong)] hover:text-zinc-100 sm:order-none ${collapsed ? "py-1" : "py-1.5 sm:py-2"}`}
      >
        <ArrowLeft size={14} weight="light" /> 任务列表
      </Link>
      <div className="order-3 min-w-0 w-full flex-none sm:order-none sm:w-auto sm:flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-words text-[14px] font-semibold text-[var(--text-strong)] sm:truncate">{title}</span>
          {collapsed && !loadFailed && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5" role="group" aria-label="任务紧凑状态">
              <SemanticChip label="执行" value={statusLines.execution.label} tone={execTone} dot live={execLive} compact />
              {cogTone === "danger" && (
                <SemanticChip label="认知" value={statusLines.cognition.label} tone="danger" dot compact />
              )}
              {countsReady && needsHumanTone === "warn" && (
                <SemanticChip
                  label="待人工"
                  value={needsHumanText}
                  tone="warn"
                  dot
                  live
                  compact
                  onClick={onOpenStat ? () => onOpenStat("needs_human") : undefined}
                  title="点击查看需要人工处理的条目"
                />
              )}
            </div>
          )}
        </div>
        <SmoothCollapse open={!collapsed}>
          {!loadFailed && <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 sm:mt-2 sm:gap-2" role="group" aria-label="任务核心状态">
            <SemanticChip
              label="执行"
              value={statusLines.execution.label}
              tone={execTone}
              dot
              live={execLive}
            />
            <SemanticChip
              label="认知"
              value={statusLines.cognition.label}
              tone={cogTone}
              dot={cogTone !== "neutral"}
            />
            <SemanticChip
              label="交付"
              value={reportPlaceholder ?? statusLines.delivery.label}
              tone={delTone}
              dot={delTone !== "neutral"}
            />
            {findingProtocol && (
              <span
                className="ds-protocol-chip break-words"
                title={`允许 ${findingProtocol.allowed_profiles.join(", ")}`}
              >
                Finding 协议：{findingProtocol.display_name} · {findingProtocol.source === "task" ? "任务配置" : findingProtocol.source === "project" ? "继承项目" : "继承全局"}
              </span>
            )}
          </div>}
          {countsReady ? (
            <div className="ds-header-metrics-row" role="group" aria-label="任务关键指标">
              {decisionText && (
                <>
                  <SemanticChip
                    value={decisionText}
                    tone={decisionTone}
                    dot
                    live={decisionTone === "running"}
                    compact
                  />
                  <span className="ds-header-metrics-sep" aria-hidden="true" />
                </>
              )}
              <SemanticChip
                label="已确认"
                value={confirmedText}
                tone={confirmedTone}
                dot={confirmedTone !== "neutral"}
                compact
                onClick={onOpenStat ? () => onOpenStat("confirmed") : undefined}
                title="点击查看已确认的发现"
              />
              <SemanticChip
                label="待验证"
                value={pendingText}
                tone={pendingTone}
                dot={pendingTone !== "neutral"}
                compact
                onClick={onOpenStat ? () => onOpenStat("pending") : undefined}
                title="点击查看待验证的发现"
              />
              <SemanticChip
                label="待人工"
                value={needsHumanText}
                tone={needsHumanTone}
                dot={needsHumanTone !== "neutral"}
                live={needsHumanTone === "warn"}
                compact
                onClick={onOpenStat ? () => onOpenStat("needs_human") : undefined}
                title="点击查看需要人工处理的条目"
              />
              <SemanticChip
                value={reportPlaceholder ? `报告${reportPlaceholder}` : reportText}
                tone={delTone}
                dot={delTone !== "neutral"}
                compact
                onClick={onOpenReport}
                title="点击打开任务报告视图"
              />
            </div>
          ) : (
            <span className="mt-1.5 block font-mono text-[10px] text-zinc-500">{loadFailed ? "状态暂不可用" : "状态加载中…"}</span>
          )}
          {createdAt && (
            <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[10px] text-zinc-500 sm:grid-cols-4 sm:gap-x-4">
              <LifecycleDatum label="创建" value={formatDate(createdAt)} title={formatTime(createdAt)} />
              <LifecycleDatum label="开始执行" value={startExecValue} title={startExecTitle} active={Boolean(startedAt) && lifecycleActive} />
              <LifecycleDatum
                label="生命周期"
                value={executionElapsed}
                title={startedAt ? (lifecycleActive ? "从实际开始执行到现在" : "从实际开始执行到终态结束") : "生命周期从实际开始执行起算；尚未开始"}
                active={Boolean(startedAt) && lifecycleActive}
              />
              <LifecycleDatum label="结束" value={endValue} title={endTitle} />
            </div>
          )}
        </SmoothCollapse>
      </div>
      {(actions || onToggleCollapsed) && (
        <div className="order-2 ml-auto flex shrink-0 items-center gap-1.5 sm:order-none sm:ml-0">
          {actions}
          {onToggleCollapsed && (
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-expanded={!collapsed}
              aria-label={collapsed ? "展开任务抬头" : "收起任务抬头"}
              title={collapsed ? "展开任务抬头与状态详情" : "收起任务抬头，释放更多工作空间"}
              className="ds-chat-rail-toggle"
            >
              {collapsed ? <CaretDown size={12} /> : <CaretUp size={12} />}
              <span>{collapsed ? "展开" : "收起"}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function LifecycleDatum({ label, value, title, active = false }: { label: string; value: string; title?: string; active?: boolean }) {
  return (
    <span className="min-w-0 truncate" title={title}>
      <span className="text-zinc-600">{label} </span>
      <strong className={active ? "font-medium text-run-400" : "font-medium text-zinc-400"}>{value}</strong>
    </span>
  );
}
