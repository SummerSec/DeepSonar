import { Activity, CircleCheck, ShieldAlert, TriangleAlert } from "kubai-icons-react";
import type { DashboardOps, DashboardOverview } from "../../api";
import {
  CONCURRENCY_WARN_RATIO,
  THROUGHPUT_TARGET_RATIO,
  type DashboardSignalTab,
  type DashboardWindowSummary,
} from "../../dashboard-overview";
import { resolveVulnologyInterceptSummary } from "./dashboard-finding-slice";

export type DashboardKpiSelection = DashboardSignalTab | "failed_jobs";

function TickBar({
  count,
  fillCount,
  markerIndex = -1,
  toneAt,
}: {
  count: number;
  fillCount: number;
  markerIndex?: number;
  toneAt: (index: number, total: number) => "down" | "high" | "warn" | "accent" | "ok";
}) {
  return (
    <div className="ds-sb-ticks" aria-hidden="true">
      {Array.from({ length: count }, (_, idx) => {
        if (idx === markerIndex) {
          return <i key={idx} className="is-marker" />;
        }
        const active = idx < fillCount;
        return <i key={idx} className={active ? `is-${toneAt(idx, count)}` : undefined} />;
      })}
    </div>
  );
}

export function DashboardKpiGrid({
  overview,
  ops,
  metrics,
  humanFocusCount,
  blockerFocusCount,
  loadedFocusCount,
  selectedKpi,
  onSelectKpi,
}: {
  overview: DashboardOverview;
  ops: DashboardOps | null;
  metrics: DashboardWindowSummary;
  humanFocusCount: number;
  blockerFocusCount: number;
  loadedFocusCount: number;
  selectedKpi: DashboardKpiSelection;
  onSelectKpi: (selection: DashboardKpiSelection, options?: { focusQueue?: boolean }) => void;
}) {
  const hr = metrics.openHighRisk;
  const hrAlert = hr.count > 0 || hr.windowPartial;
  const hrTicksFill = hr.count > 0
    ? Math.min(28, Math.max(4, Math.round((hr.count / Math.max(1, overview.totals.findings)) * 28) + 3))
    : 0;
  const critTicks = hr.criticalCount > 0
    ? Math.min(hrTicksFill, Math.max(2, Math.round((hr.criticalCount / Math.max(1, hr.count)) * hrTicksFill)))
    : 0;
  const vulnologySummary = resolveVulnologyInterceptSummary(ops);
  const hrTooltip = [
    `严重 ${hr.criticalCount} · 高危 ${hr.highCount}`,
    `已确认 ${metrics.confirmedFindingCount}/${overview.totals.findings}`,
    ops?.findings.coverage
      ? `覆盖 ${ops.findings.coverage.projects_with_findings}/${ops.findings.coverage.projects} 项目`
      : null,
    vulnologySummary ? vulnologySummary.tooltip : null,
    hr.windowPartial ? `当前仅统计近 ${metrics.findingsLoaded} 条发现` : null,
  ].filter(Boolean).join(" · ");

  const attentionTone = blockerFocusCount > 0 || metrics.outsideWindowFailedJobs > 0
    ? "down"
    : humanFocusCount > 0 || metrics.hasOutsideWindowAttention
      ? "warn"
      : "neutral";
  const attentionTicksFill = loadedFocusCount === 0 && metrics.hasOutsideWindowAttention
    ? Math.min(28, Math.max(6, metrics.outsideWindowAttentionCount * 2))
    : Math.min(28, loadedFocusCount * 4);
  const blockerTickEnd = loadedFocusCount === 0 && metrics.hasOutsideWindowAttention
    ? Math.round(attentionTicksFill * (metrics.outsideWindowFailedJobs / Math.max(1, metrics.outsideWindowAttentionCount)))
    : Math.min(attentionTicksFill, blockerFocusCount * 4);
  const otherFocusCount = Math.max(0, loadedFocusCount - humanFocusCount - blockerFocusCount);
  const attentionTooltip = metrics.hasOutsideWindowAttention
    ? `近 ${metrics.jobsLoaded}/${metrics.jobsTotal} 条运行 · 窗口内 ${loadedFocusCount} · 窗口外待人工 ${metrics.outsideWindowWaitingHuman} · 异常 ${metrics.outsideWindowFailedJobs} · 待人工发现 ${metrics.outsideWindowNeedsHumanFindings}`
    : `待人工 ${humanFocusCount} · 阻塞 ${blockerFocusCount}${otherFocusCount > 0 ? ` · 恢复 ${otherFocusCount}` : ""}${metrics.jobsTruncated ? ` · 全量 ${metrics.jobsTotal} 条运行` : ""}`;

  const cap = ops?.jobs.concurrency.global_cap ?? null;
  const utilization = cap && cap > 0
    ? Math.min(1, ops?.jobs.concurrency.utilization ?? (metrics.activeJobCount / cap))
    : null;
  const utilPct = utilization != null ? Math.round(utilization * 100) : null;
  const nearCap = utilization != null && utilization >= CONCURRENCY_WARN_RATIO;
  const concTicksFill = utilization != null
    ? Math.round(utilization * 32)
    : metrics.activeJobCount > 0
      ? Math.min(32, Math.max(3, metrics.activeJobCount * 3))
      : 0;
  const concTooltip = [
    `执行 ${metrics.runningJobCount} · 待人工 ${metrics.waitingHumanCount} · 排队 ${metrics.pendingJobCount}`,
    cap ? `全局上限 ${cap}（警戒 80%）` : `累计运行 ${overview.totals.jobs}`,
  ].join(" · ");

  const tp = metrics.throughput;
  const tpTicksFill = tp.rateNum != null && tp.finished > 0 ? Math.round(tp.rateNum * 32) : 0;
  const tpTooltip = [
    `${tp.title}：终态 ${tp.finished} 次（成 ${tp.succeeded} · 败 ${tp.failed}）`,
    tp.p50Text ? `P50 ${tp.p50Text}` : null,
    tp.p95Text ? `P95 ${tp.p95Text}` : null,
    `目标 ≥ ${Math.round(THROUGHPUT_TARGET_RATIO * 100)}%`,
  ].filter(Boolean).join(" · ");

  return (
    <section className="ds-sb-kpi-grid" role="group" aria-label="核心运行指标">
      <button
        type="button"
        className="ds-sb-kpi-tile"
        aria-pressed={selectedKpi === "high_risk"}
        title={hrTooltip}
        onClick={(event) => onSelectKpi("high_risk", { focusQueue: event.detail === 0 })}
      >
        <div className="ds-sb-kpi-top">
          <span className="ds-sb-kpi-label">
            <span className="ds-sb-kpi-ico" aria-hidden="true"><ShieldAlert size={13} trigger="none" /></span>
            <span>高危未闭环</span>
          </span>
          <span className="ds-sb-kpi-scope">{hr.windowPartial ? `近 ${metrics.findingsLoaded} 条` : "全量发现"}</span>
        </div>
        <div className="ds-sb-kpi-inner">
          <div className="ds-sb-kpi-num-row">
            <div className="ds-sb-kpi-num">
              <strong className={hr.count > 0 ? "is-down" : hr.windowPartial ? "is-warn" : undefined}>
                {hr.displayValue}
              </strong>
              {hr.exact && <small>/ {overview.totals.findings} 发现</small>}
            </div>
            <span className={`ds-sb-badge${hrAlert ? (hr.count > 0 ? " is-down" : " is-warn") : ""}`}>
              {hr.count > 0 ? "▲ 需处置" : hr.windowPartial ? "◆ 未全量" : "清零"}
            </span>
          </div>
          <TickBar
            count={28}
            fillCount={hrTicksFill}
            toneAt={(idx) => (idx < critTicks ? "down" : "high")}
          />
          <div className="ds-sb-kpi-foot">
            <span>严重 {hr.criticalCount} · 高危 {hr.highCount}</span>
            <b>
              {vulnologySummary && (vulnologySummary.blocking > 0 || vulnologySummary.would_block > 0)
                ? `已确认 ${metrics.confirmedFindingCount} · ${vulnologySummary.badgeText}`
                : `已确认 ${metrics.confirmedFindingCount}`}
            </b>
          </div>
        </div>
      </button>

      <button
        type="button"
        className="ds-sb-kpi-tile"
        aria-pressed={selectedKpi === "attention"}
        title={attentionTooltip}
        onClick={(event) => onSelectKpi("attention", { focusQueue: event.detail === 0 })}
      >
        <div className="ds-sb-kpi-top">
          <span className="ds-sb-kpi-label">
            <span className="ds-sb-kpi-ico" aria-hidden="true"><TriangleAlert size={13} trigger="none" /></span>
            <span>待人工与阻塞</span>
          </span>
          <span className="ds-sb-kpi-scope">{metrics.attentionWindowPartial ? `近 ${metrics.jobsLoaded} 条` : "实时队列"}</span>
        </div>
        <div className="ds-sb-kpi-inner">
          <div className="ds-sb-kpi-num-row">
            <div className="ds-sb-kpi-num">
              <strong
                className={`${attentionTone === "down" ? "is-down" : attentionTone === "warn" ? "is-warn" : ""}${loadedFocusCount === 0 && metrics.hasOutsideWindowAttention ? " is-compact-val" : ""}`}
              >
                {metrics.attentionDisplayValue}
              </strong>
              {loadedFocusCount > 0 && <small>项待处理</small>}
            </div>
            <span className={`ds-sb-badge${attentionTone !== "neutral" ? ` is-${attentionTone}` : ""}`}>
              {attentionTone === "down" ? "▲ 阻塞" : attentionTone === "warn" ? "◆ 待人工" : "畅通"}
            </span>
          </div>
          <TickBar
            count={28}
            fillCount={attentionTicksFill}
            toneAt={(idx) => (idx < blockerTickEnd ? "down" : "warn")}
          />
          <div className="ds-sb-kpi-foot">
            <span>
              {metrics.hasOutsideWindowAttention
                ? `窗口外更早 ${metrics.outsideWindowAttentionCount} 项`
                : `待人工 ${humanFocusCount} · 阻塞 ${blockerFocusCount}${otherFocusCount > 0 ? ` · 恢复 ${otherFocusCount}` : ""}`}
            </span>
            <b className={attentionTone === "down" ? "is-down" : attentionTone === "warn" ? "is-warn" : undefined}>
              {metrics.hasOutsideWindowAttention ? "查看全量" : loadedFocusCount > 0 ? "优先处理" : "正常"}
            </b>
          </div>
        </div>
      </button>

      <button
        type="button"
        className="ds-sb-kpi-tile"
        aria-pressed={selectedKpi === "jobs"}
        title={concTooltip}
        onClick={(event) => onSelectKpi("jobs", { focusQueue: event.detail === 0 })}
      >
        <div className="ds-sb-kpi-top">
          <span className="ds-sb-kpi-label">
            <span className="ds-sb-kpi-ico" aria-hidden="true"><Activity size={13} trigger="none" /></span>
            <span>当前执行并发</span>
          </span>
          <span className="ds-sb-kpi-scope">{cap ? "警戒 80%" : `总运行 ${overview.totals.jobs}`}</span>
        </div>
        <div className="ds-sb-kpi-inner">
          <div className="ds-sb-kpi-num-row">
            <div className="ds-sb-kpi-num">
              <strong className={nearCap ? "is-warn" : undefined}>{metrics.activeJobCount}</strong>
              <small>{cap ? `/ ${cap} 配额` : "运行中"}</small>
            </div>
            <span className={`ds-sb-badge${nearCap ? " is-warn" : metrics.activeJobCount > 0 ? " is-accent" : ""}`}>
              {utilPct != null ? `${utilPct}%` : metrics.activeJobCount > 0 ? "活跃" : "空闲"}
            </span>
          </div>
          <TickBar
            count={32}
            fillCount={concTicksFill}
            markerIndex={cap ? Math.round(CONCURRENCY_WARN_RATIO * 32) : -1}
            toneAt={(idx, total) => (cap && idx / total >= CONCURRENCY_WARN_RATIO ? "warn" : "accent")}
          />
          <div className="ds-sb-kpi-foot">
            <span>执行 {metrics.runningJobCount} · 排队 {metrics.pendingJobCount}</span>
            <b className={nearCap ? "is-warn" : undefined}>
              {cap
                ? nearCap
                  ? "接近上限"
                  : `余 ${Math.max(0, cap - metrics.activeJobCount)} 槽`
                : `待人工 ${metrics.waitingHumanCount}`}
            </b>
          </div>
        </div>
      </button>

      <button
        type="button"
        className="ds-sb-kpi-tile"
        aria-pressed={selectedKpi === "failed_jobs"}
        title={tpTooltip}
        onClick={(event) => onSelectKpi("failed_jobs", { focusQueue: event.detail === 0 })}
      >
        <div className="ds-sb-kpi-top">
          <span className="ds-sb-kpi-label">
            <span className="ds-sb-kpi-ico" aria-hidden="true"><CircleCheck size={13} trigger="none" /></span>
            <span>{tp.title}</span>
          </span>
          <span className="ds-sb-kpi-scope">目标 {Math.round(THROUGHPUT_TARGET_RATIO * 100)}%</span>
        </div>
        <div className="ds-sb-kpi-inner">
          <div className="ds-sb-kpi-num-row">
            <div className="ds-sb-kpi-num">
              <strong className={tp.belowTarget ? "is-warn" : undefined}>{tp.rateText}</strong>
              {tp.p50Text && <small>P50 {tp.p50Text}</small>}
            </div>
            <span className={`ds-sb-badge${tp.belowTarget ? " is-warn" : ""}`}>
              {tp.finished === 0 ? "无终态" : tp.tinyBase ? "小样本" : tp.belowTarget && tp.gapPp != null ? `▼ 差 ${tp.gapPp}pp` : "达标"}
            </span>
          </div>
          <TickBar
            count={32}
            fillCount={tpTicksFill}
            markerIndex={Math.round(THROUGHPUT_TARGET_RATIO * 32)}
            toneAt={() => (tp.belowTarget ? "warn" : "ok")}
          />
          <div className="ds-sb-kpi-foot">
            <span>成 {tp.succeeded} · 败 {tp.failed}</span>
            <b>{tp.p95Text ? `P95 ${tp.p95Text}` : `任务 ${overview.totals.tasks}`}</b>
          </div>
        </div>
      </button>
    </section>
  );
}
