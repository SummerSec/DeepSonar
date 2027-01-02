import { ArrowRight, CaretDown, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { UnfinishedTaskDiagnostic } from "@deepsonar/shared-types";
import type { FindingSummary } from "../api";
import { ActionButton, SemanticChip, type SemanticTone } from "../components/interactions/ActionPrimitives";
import { SeverityBadge, relativeTime } from "../ui";
import { TaskActionCard } from "./TaskActionCard";
import type { TaskWorkbenchView } from "./task-workbench-tabs";
import type { TaskAction, TaskOutcomeSummary, TaskTraceEntry } from "./types";

const TRACE_LABEL: Record<Exclude<TaskTraceEntry["kind"], "intent">, string> = {
  plan: "计划",
  capability: "能力",
  run: "运行",
  evidence: "证据",
  decision: "判断",
  report: "报告",
};

const TRACE_STATUS_LABEL: Record<string, string> = {
  active: "已使用",
  cancelled: "已取消",
  failed: "失败",
  idle: "暂无运行",
  none: "未生成",
  pending: "待开始",
  projected: "已汇总",
  provisioning: "准备中",
  ready: "已就绪",
  running: "进行中",
  succeeded: "成功",
  timeout: "超时",
  waiting_human: "等待人工",
  claimed: "已领取",
  orphan: "待对账",
  draft: "草稿",
};

export type OverviewStatKind = "confirmed" | "pending" | "needs_human" | "human_findings";

function traceStatusLabel(status: string): string {
  return TRACE_STATUS_LABEL[status.toLowerCase()] ?? status;
}

function traceStatusTone(status: string): "live" | "warn" | "crit" | "muted" {
  const key = status.toLowerCase();
  if (key === "running" || key === "succeeded" || key === "ready" || key === "active" || key === "projected") {
    return "live";
  }
  if (key === "waiting_human" || key === "provisioning" || key === "claimed" || key === "orphan") {
    return "warn";
  }
  if (key === "failed" || key === "timeout" || key === "cancelled") {
    return "crit";
  }
  return "muted";
}

function reportSummaryText(outcome: TaskOutcomeSummary): { heading: string; detail: string } {
  if (outcome.current_report_version == null) {
    return {
      heading: "尚未生成",
      detail: "达成验证与交付条件后生成报告，也可前往报告视图查看阻塞原因。",
    };
  }
  const heading = `v${outcome.current_report_version}`;
  const status = (outcome.current_report_status ?? "").toLowerCase();
  if (status === "failed") {
    return {
      heading: `${heading}（生成失败）`,
      detail: "该版本报告生成失败，请前往报告视图查看原因或重新生成。",
    };
  }
  if (status === "pending" || status === "generating" || status === "running") {
    return {
      heading: `${heading}（生成中）`,
      detail: "报告正在生成，完成后会同步最新汇总证据。",
    };
  }
  if (status && status !== "succeeded") {
    return {
      heading: `${heading}（${traceStatusLabel(status)}）`,
      detail: "当前版本尚未完成交付，请前往报告视图查看最新状态。",
    };
  }
  return {
    heading,
    detail: outcome.report_stale
      ? "已有新证据产出，当前版本已标记为过时。"
      : outcome.report_freshness_unknown
        ? "已保留当前报告，暂时无法核实最新证据。"
        : "当前版本已与已汇总证据同步。",
  };
}

function reportStatusBadge(outcome: TaskOutcomeSummary): { label: string; tone: SemanticTone } {
  if (outcome.current_report_version == null) return { label: "未生成", tone: "neutral" };
  const status = (outcome.current_report_status ?? "").toLowerCase();
  if (status === "failed") return { label: "生成失败", tone: "danger" };
  if (status === "pending" || status === "generating" || status === "running") return { label: "生成中", tone: "running" };
  if (status && status !== "succeeded") return { label: traceStatusLabel(status), tone: "warn" };
  if (outcome.report_stale) return { label: "已过时", tone: "warn" };
  if (outcome.report_freshness_unknown) return { label: "时效暂未核实", tone: "neutral" };
  return { label: "已同步", tone: "success" };
}

const DEFAULT_VISIBLE_ACTIONS = 6;

export function TaskOverview({
  outcome,
  actions,
  trace,
  confirmedFindings,
  unfinishedDiagnostic,
  reportError,
  reportLoading = false,
  loading = false,
  loadError,
  onRetry,
  onOpenFinding,
  onOpenAction,
  onOpenView,
  onOpenStat,
}: {
  outcome: TaskOutcomeSummary;
  actions: readonly TaskAction[];
  trace: readonly TaskTraceEntry[];
  confirmedFindings: readonly FindingSummary[];
  unfinishedDiagnostic?: UnfinishedTaskDiagnostic | null;
  reportError?: string | null;
  reportLoading?: boolean;
  loading?: boolean;
  loadError?: string | null;
  onRetry?: () => void;
  onOpenFinding?: (findingId: string) => void;
  onOpenAction?: (action: TaskAction) => void;
  onOpenView?: (view: TaskWorkbenchView) => void;
  onOpenStat?: (kind: OverviewStatKind) => void;
}) {
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [goalTruncated, setGoalTruncated] = useState(false);
  const [showAllActions, setShowAllActions] = useState(false);
  const goalRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    setGoalExpanded(false);
  }, [outcome.objective]);

  useEffect(() => {
    if (actions.length <= DEFAULT_VISIBLE_ACTIONS) setShowAllActions(false);
  }, [actions.length]);

  // Goal 常是整段 markdown（取证步骤 / 包名 / 渠道…），默认只留 1 行。是否被截断用实测
  // 判定（任何屏宽都准确），并随容器宽度变化复测；展开态不再复测，否则 scrollHeight 等于
  // clientHeight 会把自己“收起”入口也藏掉。
  useEffect(() => {
    if (loading || loadError) return;
    if (goalExpanded) return;
    const node = goalRef.current;
    if (!node) return;
    const measure = () => {
      setGoalTruncated(node.scrollHeight > node.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading, loadError, goalExpanded, outcome.objective]);

  if (loadError) return <TaskOverviewLoadError error={loadError} onRetry={onRetry} />;

  if (loading) return <TaskOverviewLoadingSkeleton />;

  const stages = trace.filter(
    (item): item is TaskTraceEntry & { kind: Exclude<TaskTraceEntry["kind"], "intent"> } => item.kind !== "intent",
  );
  const reportUnavailable = Boolean(reportError) && outcome.current_report_version == null;
  const reportPlaceholder = reportLoading ? "加载中" : reportUnavailable ? "暂不可用" : null;
  const reportCopy = reportSummaryText(outcome);
  const reportBadge = reportStatusBadge(outcome);
  const shownConfirmed = Math.min(8, confirmedFindings.length);
  const confirmedTotal = outcome.findings_stats_unavailable ? null : outcome.confirmed_count;
  const missingFindings = outcome.unloaded_human_findings ?? 0;
  const missingFacts = outcome.unloaded_human_facts ?? 0;
  const partialFindings = outcome.findings_stats_unavailable || missingFindings > 0;
  const partialFacts = outcome.facts_stats_unavailable || missingFacts > 0;
  const partial = partialFindings || partialFacts;
  const humanActionCount = actions.filter((item) => item.kind === "human_decision").length;
  const blockerActionCount = actions.filter((item) => item.kind === "platform_blocker" || item.kind === "unknown_effect").length;
  const heroSubtitle = outcome.lifecycle === "unfinished" && unfinishedDiagnostic?.stop_reason
    ? unfinishedDiagnostic.stop_reason
    : outcome.lifecycle_reason;
  const showUnfinishedDiagnostic = !["running", "scheduled", "pausing", "completed"].includes(outcome.lifecycle)
    && Boolean(unfinishedDiagnostic && (unfinishedDiagnostic.kind !== "none" || unfinishedDiagnostic.blocker));
  const gapItems: string[] = [...outcome.uncovered_scope.slice(0, 8)];
  if (outcome.uncovered_scope.length === 0 && outcome.pending_verification_count > 0) {
    gapItems.push(`${outcome.pending_verification_count} 条发现仍在等待验证证据`);
  }
  if (outcome.conflict_count > 0) {
    gapItems.push(`${outcome.conflict_count} 处支持/反驳冲突，需要先裁决`);
  }

  return (
    <div className="task-overview flex h-full min-h-0 min-w-0 flex-col gap-5 overflow-x-hidden overflow-y-auto overscroll-contain p-4 sm:p-6">
      <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-5">
        <header className="task-overview-hero">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="task-overview-kicker">任务目标</span>
            <span className="task-overview-timestamp">更新 {relativeTime(outcome.last_updated_at)}</span>
          </div>
          <h1
            ref={goalRef}
            className={`task-overview-title mt-1.5 whitespace-pre-line text-[17px] font-medium leading-7 tracking-[-0.02em] sm:text-[18px]${goalExpanded ? "" : " line-clamp-1"}`}
          >
            {outcome.objective}
          </h1>
          {goalTruncated && (
            <button
              type="button"
              aria-expanded={goalExpanded}
              onClick={() => setGoalExpanded((value) => !value)}
              className="task-overview-link mt-1.5 inline-flex items-center gap-1 rounded text-[11px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              {goalExpanded ? "收起任务目标" : `展开完整目标（${outcome.objective.length} 字）`}
              <CaretDown size={11} className={`transition-transform${goalExpanded ? " rotate-180" : ""}`} />
            </button>
          )}
          <p className="task-overview-subtitle mt-2 text-[13px] leading-6">{heroSubtitle}</p>
        </header>

        <OverviewBlock
          title={actions.length > 0 ? `当前需要处理（${actions.length}）` : "当前状态"}
          badge={actions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {humanActionCount > 0 && (
                <SemanticChip tone="warn" dot live compact value={`${humanActionCount} 项需你判断`} />
              )}
              {blockerActionCount > 0 && (
                <SemanticChip tone="danger" dot compact value={`${blockerActionCount} 项阻塞/异常`} />
              )}
              {humanActionCount === 0 && blockerActionCount === 0 && (
                <SemanticChip tone="running" dot compact value={`${actions.length} 项待处理`} />
              )}
            </div>
          ) : null}
          action={
            (actions.length > 0 || (partial && !showUnfinishedDiagnostic)) && onOpenView ? (
              <ViewLink onClick={() => onOpenView("jobs")}>查看任务运行</ViewLink>
            ) : null
          }
          compact={actions.length === 0}
          frameless={actions.length > 0}
        >
          {partial && (
            <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-[var(--text)]">
              <span>待办仅显示部分结果。</span>
              {partialFindings && <>
                <span>{outcome.findings_stats_unavailable ? "待人工发现数量暂不可用。" : `还有 ${missingFindings} 条待人工发现未显示。`}</span>
                {onOpenStat && <ViewLink onClick={() => onOpenStat("human_findings")}>查看待人工发现</ViewLink>}
              </>}
              {partialFacts && <>
                <span>{outcome.facts_stats_unavailable ? "待人工事实数量暂不可用。" : `还有 ${missingFacts} 条待人工事实未显示。`}</span>
                {onOpenStat && <ViewLink onClick={() => onOpenStat("needs_human")}>查看待人工事实</ViewLink>}
              </>}
            </div>
          )}
          {actions.length === 0 ? (
            showUnfinishedDiagnostic ? (
              <div
                aria-label="只读未收尾诊断"
                className="flex flex-wrap items-center justify-between gap-2 text-[12px] leading-5"
              >
                <span className="inline-flex min-w-0 flex-1 items-center gap-2 text-[var(--text)]">
                  <WarningCircle size={15} className="shrink-0 text-[var(--badge-warn)]" />
                  <span className="min-w-0 break-words">
                    {unfinishedDiagnostic!.stop_reason}
                    {unfinishedDiagnostic!.owner && unfinishedDiagnostic!.owner !== "无需处理"
                      ? ` · ${unfinishedDiagnostic!.owner}`
                      : ""}
                  </span>
                </span>
                {onOpenView && <ViewLink onClick={() => onOpenView("jobs")}>查看任务运行</ViewLink>}
              </div>
            ) : partial ? null : (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] leading-5">
                <span className="inline-flex items-center gap-2 text-[var(--text-muted)]">
                  <CheckCircle size={15} className="shrink-0 text-[var(--live)]" />
                  当前没有待处理事项。
                </span>
                {onOpenView && <ViewLink onClick={() => onOpenView("jobs")}>查看任务运行</ViewLink>}
              </div>
            )
          ) : (
            <>
              <div
                className={`ds-action-grid${
                  (showAllActions ? actions.length : Math.min(actions.length, DEFAULT_VISIBLE_ACTIONS)) === 2
                  || (showAllActions ? actions.length : Math.min(actions.length, DEFAULT_VISIBLE_ACTIONS)) === 4
                    ? " is-pair-grid"
                    : ""
                }`}
              >
                {(showAllActions ? actions : actions.slice(0, DEFAULT_VISIBLE_ACTIONS)).map((action) => (
                  <TaskActionCard key={action.id} action={action} onOpen={onOpenAction} />
                ))}
              </div>
              {actions.length > DEFAULT_VISIBLE_ACTIONS && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {showAllActions
                      ? `已按优先级展示${partial ? "已加载的" : "全部"} ${actions.length} 项待处理。`
                      : `按优先级显示前 ${DEFAULT_VISIBLE_ACTIONS} 项，另有 ${actions.length - DEFAULT_VISIBLE_ACTIONS} 项待处理。`}
                  </span>
                  <ActionButton
                    variant="warn"
                    size="xs"
                    aria-expanded={showAllActions}
                    onClick={() => setShowAllActions((v) => !v)}
                  >
                    {showAllActions ? "收起其余事项" : `展开其余 ${actions.length - DEFAULT_VISIBLE_ACTIONS} 项`}
                  </ActionButton>
                </div>
              )}
            </>
          )}
        </OverviewBlock>

        <section className="grid grid-cols-2 gap-3 xl:grid-cols-4" aria-label="验证结果统计">
          <OverviewStat
            label="已确认"
            value={outcome.findings_stats_unavailable ? "暂不可用" : outcome.confirmed_count}
            hint={outcome.findings_stats_unavailable ? "任务级发现统计读取失败" : "证据成立的结论"}
            tone={!outcome.findings_stats_unavailable && outcome.confirmed_count > 0 ? "live" : "neutral"}
            onClick={onOpenStat ? () => onOpenStat("confirmed") : undefined}
          />
          <OverviewStat
            label="待验证"
            value={outcome.findings_stats_unavailable ? "暂不可用" : outcome.pending_verification_count}
            hint={outcome.findings_stats_unavailable ? "任务级发现统计读取失败" : "还缺验证"}
            tone={!outcome.findings_stats_unavailable && outcome.pending_verification_count > 0 ? "accent" : "neutral"}
            onClick={onOpenStat ? () => onOpenStat("pending") : undefined}
          />
          <OverviewStat
            label="待人工"
            value={outcome.facts_stats_unavailable ? "暂不可用" : outcome.needs_human_fact_count}
            hint={outcome.facts_stats_unavailable ? "任务级事实统计读取失败" : "Facts 里等人工信任判定（任务级合计见状态）"}
            tone={!outcome.facts_stats_unavailable && outcome.needs_human_fact_count > 0 ? "warn" : "neutral"}
            onClick={onOpenStat ? () => onOpenStat("needs_human") : undefined}
          />
          <OverviewStat
            label="冲突"
            value={outcome.facts_stats_unavailable ? "暂不可用" : outcome.conflict_count}
            hint={outcome.facts_stats_unavailable ? "任务级事实统计读取失败" : "支持与反驳并存（暂无可下钻的冲突视图）"}
            tone={!outcome.facts_stats_unavailable && outcome.conflict_count > 0 ? "crit" : "neutral"}
          />
        </section>

        {/* 两栏都放真实内容：过去这层网格只塞了一个子列，0.8fr 那一路永远空白。 */}
        <div className="grid gap-4 lg:grid-cols-2">
          <OverviewBlock
            title="得到了什么"
            badge={confirmedTotal === null || confirmedTotal < shownConfirmed
              ? <SemanticChip tone="neutral" compact value="已确认总数暂不可用" />
              : confirmedTotal > 0 && <SemanticChip tone="success" dot compact
                value={shownConfirmed < confirmedTotal ? `已展示 ${shownConfirmed} / ${confirmedTotal} 条已确认` : `${confirmedTotal} 条已确认`} />}
            action={onOpenStat && confirmedTotal !== 0
              ? <ViewLink onClick={() => onOpenStat("confirmed")}>查看已确认发现</ViewLink>
              : onOpenView ? <ViewLink onClick={() => onOpenView("findings")}>全部发现</ViewLink> : null}
          >
            {confirmedFindings.length === 0 ? (
              <div className="task-overview-empty">
                <div className="text-[13px] font-medium text-[var(--text-strong)]">
                  {confirmedTotal === null ? "暂时无法确认是否已有结论" : confirmedTotal > 0
                    ? "已确认的发现不在当前加载的记录中" : "还没有已确认结论"}
                </div>
              </div>
            ) : (
              <ul className="ds-overview-list">
                {confirmedFindings.slice(0, 8).map((finding) => (
                  <li key={finding.id}>
                    <button
                      type="button"
                      onClick={() => onOpenFinding?.(finding.id)}
                      className="task-overview-item is-confirmed is-flat w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0 flex-1 break-words text-[13px] font-medium leading-5 text-[var(--text-strong)]">
                          {finding.title}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <SemanticChip tone="success" dot compact value="已确认" />
                          {finding.severity && <SeverityBadge severity={finding.severity} />}
                        </div>
                      </div>
                      <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {[finding.profile, finding.location].filter(Boolean).join(" · ") || finding.id.slice(0, 8)}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </OverviewBlock>

          <OverviewBlock
            title="还缺什么"
            badge={gapItems.length > 0 ? (
              <SemanticChip
                tone={outcome.conflict_count > 0 ? "danger" : "warn"}
                dot
                compact
                value={`${gapItems.length} 项缺口`}
              />
            ) : null}
            action={
              gapItems.length > 0 && onOpenView ? (
                <ViewLink onClick={() => onOpenView("facts")}>查看事实证据</ViewLink>
              ) : null
            }
          >
            {gapItems.length === 0 ? (
              <div className="task-overview-empty">
                <div className="text-[13px] font-medium text-[var(--text-strong)]">当前没有明显的证据缺口</div>
                <p className="mt-1 text-[12px] leading-5 text-[var(--text-muted)]">
                  未验证发现、待核查范围或支持/反驳冲突会实时汇总在这里。
                </p>
              </div>
            ) : (
              <ul className="ds-overview-list text-[13px] leading-6 text-[var(--text)]">
                {gapItems.map((item) => (
                  <li key={item} className="task-overview-gap-item is-flat">
                    <WarningCircle size={14} className="mt-1 shrink-0 text-[var(--badge-warn)]" />
                    <span className="min-w-0 flex-1 break-words">{item}</span>
                  </li>
                ))}
              </ul>
            )}
            {outcome.covered_scope.length > 0 && (
              <p className="mt-3 border-t border-[var(--line)] pt-2.5 font-mono text-[10px] leading-5 text-[var(--text-muted)]">
                已覆盖 {outcome.covered_scope.slice(0, 6).join(" · ")}
              </p>
            )}
          </OverviewBlock>
        </div>

        <div className="grid gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(17rem,0.85fr)]">
          <OverviewBlock title="任务阶段">
            <ol className="ds-overview-stage-grid grid gap-x-5 gap-y-0 sm:grid-cols-2 xl:grid-cols-3">
              {stages.map((item, index) => {
                const stagePendingReport = item.kind === "report" ? reportPlaceholder : null;
                const tone = stagePendingReport ? "muted" : traceStatusTone(item.status);
                return (
                  <li key={item.id} className="task-overview-stage is-flat min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                        <span className="task-overview-stage-index font-mono">{String(index + 1).padStart(2, "0")}</span>
                        {TRACE_LABEL[item.kind]}
                      </span>
                      <span className={`task-overview-stage-status is-${tone}`}>
                        <span className="task-overview-dot" aria-hidden="true" />
                        {stagePendingReport ?? traceStatusLabel(item.status)}
                      </span>
                    </div>
                    <div className="mt-1.5 break-words text-[12px] leading-5 text-[var(--text)]">
                      {stagePendingReport ? (reportLoading ? "加载报告状态…" : "报告状态暂不可用") : item.title}
                    </div>
                    {!stagePendingReport && ["failed", "waiting_human", "cancelled", "timeout"].includes(item.status.toLowerCase()) && item.reason && (
                      <div className="mt-1 break-words text-[11px] leading-4 text-[var(--text-muted)]">{item.reason}</div>
                    )}
                  </li>
                );
              })}
            </ol>
          </OverviewBlock>

          <OverviewBlock
            title="报告"
            badge={reportPlaceholder ? null : <SemanticChip tone={reportBadge.tone} dot={reportBadge.tone !== "neutral"} compact value={reportBadge.label} />}
            action={onOpenView ? <ViewLink onClick={() => onOpenView("report")}>打开报告</ViewLink> : null}
          >
            {reportLoading ? (
              <div aria-busy="true" aria-label="加载报告状态…" className="flex flex-col gap-2">
                <div className="h-5 w-24 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
                <div className="h-4 w-48 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
              </div>
            ) : reportUnavailable ? (
              <p role="alert" className="text-[12px] text-[var(--badge-failed)]">报告状态暂不可用：{reportError}</p>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--text-strong)]">
                    {reportCopy.heading}
                  </strong>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    更新 {relativeTime(outcome.last_updated_at)}
                  </span>
                </div>
                <p className="text-[12px] leading-5 text-[var(--text-muted)]">{reportCopy.detail}</p>
                {reportError && (
                  <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] leading-4 text-[var(--badge-failed)]">
                    报告状态刷新失败：{reportError}
                  </p>
                )}
              </div>
            )}
          </OverviewBlock>
        </div>
      </div>
    </div>
  );
}

function OverviewStat({
  label,
  value,
  hint,
  tone,
  onClick,
}: {
  label: string;
  value: number | string;
  hint: string;
  tone: "neutral" | "live" | "accent" | "warn" | "crit";
  onClick?: () => void;
}) {
  const valueClass = typeof value === "number"
    ? `task-overview-stat-value is-${tone} mt-1.5 font-mono text-[24px] font-semibold leading-none tracking-[-0.03em]`
    : "mt-1.5 font-mono text-[15px] font-medium leading-6 text-[var(--text-muted)]";
  const pulseDot = tone === "warn" || tone === "crit";
  const inner = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[var(--text-muted)]">{label}</span>
        <span
          className={`task-overview-stat-dot is-${tone}${pulseDot ? " deepsonar-live-dot" : ""}`}
          aria-hidden="true"
        />
      </div>
      <div className={valueClass}>
        {value}
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
        <span className="truncate" title={hint}>{hint}</span>
        {onClick && (
          <span className="task-overview-stat-cta inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium">
            {tone === "warn" ? "去处理" : "查看"}
            <ArrowRight size={11} className="task-overview-stat-arrow shrink-0" />
          </span>
        )}
      </div>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`task-overview-stat is-interactive is-${tone} text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]`}
      >
        {inner}
      </button>
    );
  }
  return <div className={`task-overview-stat is-${tone}`}>{inner}</div>;
}

function OverviewBlock({
  title,
  badge,
  description,
  action,
  compact = false,
  frameless = false,
  className,
  children,
}: {
  title: string;
  badge?: ReactNode;
  description?: string;
  action?: ReactNode;
  compact?: boolean;
  frameless?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={
        frameless
          ? `task-overview-section${className ? ` ${className}` : ""}`
          : `task-overview-card${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`
      }
    >
      <div className={`flex flex-wrap items-start justify-between gap-3${compact ? " mb-2" : " mb-3"}`}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-strong)]">{title}</h2>
            {badge}
          </div>
          {description && <p className="mt-0.5 text-[11px] leading-5 text-[var(--text-muted)]">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function ViewLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="task-overview-link inline-flex shrink-0 items-center gap-1 rounded text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
    >
      {children}
      <ArrowRight size={11} />
    </button>
  );
}

function TaskOverviewLoadError({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div
      className="task-overview flex h-full min-h-0 min-w-0 flex-col gap-5 overflow-x-hidden overflow-y-auto overscroll-contain p-4 sm:p-6"
      role="alert"
    >
      <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-4">
        <section className="task-overview-card flex flex-col gap-3">
          <div className="flex items-center gap-2 text-[var(--badge-failed)]">
            <WarningCircle size={16} className="shrink-0" />
            <h1 className="text-[14px] font-semibold">任务信息加载失败</h1>
          </div>
          <p className="break-words text-[12px] leading-5 text-[var(--text-muted)]">{error}</p>
          {onRetry && (
            <div>
              <ActionButton variant="secondary" size="xs" onClick={onRetry}>
                重试
              </ActionButton>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function TaskOverviewLoadingSkeleton() {
  return (
    <div
      className="task-overview flex h-full min-h-0 min-w-0 flex-col gap-5 overflow-x-hidden overflow-y-auto overscroll-contain p-4 sm:p-6"
      aria-busy="true"
      aria-label="加载任务总览…"
    >
      <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-5">
        <header className="task-overview-hero">
          <span className="task-overview-kicker">任务目标</span>
          <div className="mt-2 h-5 w-72 max-w-full rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
          <div className="mt-2 h-4 w-56 max-w-full rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
        </header>

        <OverviewBlock title="当前状态" compact>
          <div className="h-4 w-48 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
        </OverviewBlock>

        <section className="grid grid-cols-2 gap-3 xl:grid-cols-4" aria-label="验证结果统计">
          {["已确认", "待验证", "待人工", "冲突"].map((label) => (
            <div key={label} className="task-overview-stat is-neutral">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--text-muted)]">{label}</span>
                <span className="task-overview-stat-dot is-neutral" aria-hidden="true" />
              </div>
              <div className="mt-1.5 h-6 w-14 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
              <div className="mt-1.5 h-3.5 w-24 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
            </div>
          ))}
        </section>

        <div className="grid gap-4 lg:grid-cols-2">
          <OverviewBlock title="得到了什么">
            <div className="h-16 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
          </OverviewBlock>
          <OverviewBlock title="还缺什么">
            <div className="h-16 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
          </OverviewBlock>
        </div>

        <div className="grid gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(17rem,0.85fr)]">
          <OverviewBlock title="任务阶段">
            <div className="h-16 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
          </OverviewBlock>
          <OverviewBlock title="报告">
            <div className="h-16 rounded bg-[var(--surface-hover)] motion-safe:animate-pulse" aria-hidden="true" />
          </OverviewBlock>
        </div>
      </div>
    </div>
  );
}
