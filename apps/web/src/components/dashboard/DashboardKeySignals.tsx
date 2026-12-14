import { CheckCircle, X } from "@phosphor-icons/react";
import { ArrowRight, ArrowUpRight, Folder, TriangleAlert } from "kubai-icons-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type {
  DashboardActivityItem,
  DashboardOps,
  FindingSummary,
  JobSummary,
} from "../../api";
import {
  activityHref,
  activityKindLabel,
  formatDurationMs,
  type DashboardSignalTab,
  type DashboardWindowSummary,
} from "../../dashboard-overview";
import { TaskActionCard } from "../../task-workbench/TaskActionCard";
import type { TaskAction } from "../../task-workbench/types";
import { EmptyState, SeverityBadge, StatusBadge, relativeTime } from "../../ui";
import { ActionButton, SemanticChip, SlidingTabPill, type SemanticTone } from "../interactions/ActionPrimitives";
import { toInspectedFinding, type DashboardInspectedItem, type InspectedFinding } from "./DashboardSignalDrawer";

export interface DashboardSliceFilter {
  group: "severity" | "findings" | "jobs";
  key: string;
  label: string;
}

export interface UnifiedProjectRow {
  id: string;
  name: string;
  activeJobs: number;
  failedJobs: number;
  taskCount: number | null;
  findingCount: number;
  lastAt: string;
}

const DEFAULT_FOCUS_VISIBLE = 6;
const FAILURE_STATUSES = new Set(["failed", "timeout", "orphan"]);
const ACTIVE_STATUSES = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

const VERIFY_CHIP: Record<string, { label: string; tone: SemanticTone }> = {
  confirmed: { label: "已确认", tone: "success" },
  verifying: { label: "验证中", tone: "running" },
  pending: { label: "待验证", tone: "neutral" },
  needs_human: { label: "待人工", tone: "warn" },
  false_positive: { label: "已排除", tone: "neutral" },
};

function PanelLink({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <Link
      to={to}
      className="group inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-[var(--accent)] transition-opacity hover:opacity-80"
    >
      {children}
      <ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

export function DashboardKeySignals({
  activeTab,
  onSelectTab,
  sliceFilter,
  onClearSliceFilter,
  ops,
  windowSummary,
  findings,
  jobs,
  focusItems,
  projects,
  recentActivity,
  onInspect,
}: {
  activeTab: DashboardSignalTab;
  onSelectTab: (tab: DashboardSignalTab) => void;
  sliceFilter: DashboardSliceFilter | null;
  onClearSliceFilter: () => void;
  ops: DashboardOps | null;
  windowSummary: DashboardWindowSummary;
  findings: readonly FindingSummary[];
  jobs: readonly JobSummary[];
  focusItems: readonly TaskAction[];
  projects: readonly UnifiedProjectRow[];
  recentActivity: readonly DashboardActivityItem[];
  onInspect: (item: DashboardInspectedItem) => void;
}) {
  const [showAllFocus, setShowAllFocus] = useState(false);

  const findingById = useMemo(
    () => new Map(findings.map((finding) => [finding.id, finding])),
    [findings],
  );

  // 合并服务端 open_high_risk 与当前发现列表，保证高危/待人工/已确认关键发现全部可下钻检视。
  const rankedFindings = useMemo<InspectedFinding[]>(() => {
    const map = new Map<string, InspectedFinding>();
    for (const item of ops?.findings.open_high_risk.items ?? []) {
      map.set(item.id, toInspectedFinding(item, findingById.get(item.id)));
    }
    for (const item of findings) {
      if (!map.has(item.id)) map.set(item.id, toInspectedFinding(item, item));
    }
    const list = Array.from(map.values());
    list.sort((a, b) => {
      const sevDiff = (SEVERITY_RANK[(b.severity ?? "").toLowerCase()] ?? -1) - (SEVERITY_RANK[(a.severity ?? "").toLowerCase()] ?? -1);
      if (sevDiff !== 0) return sevDiff;
      const aNeeds = a.verify_status === "needs_human" ? 2 : a.verify_status === "confirmed" ? 1 : 0;
      const bNeeds = b.verify_status === "needs_human" ? 2 : b.verify_status === "confirmed" ? 1 : 0;
      if (bNeeds !== aNeeds) return bNeeds - aNeeds;
      return b.created_at.localeCompare(a.created_at);
    });
    return list;
  }, [findingById, findings, ops?.findings.open_high_risk.items]);

  const visibleFindings = useMemo(() => {
    if (sliceFilter?.group === "severity") {
      return rankedFindings.filter((item) => (item.severity ?? "unclassified").toLowerCase() === sliceFilter.key.toLowerCase());
    }
    if (sliceFilter?.group === "findings") {
      return rankedFindings.filter((item) => item.verify_status === sliceFilter.key);
    }
    return rankedFindings;
  }, [rankedFindings, sliceFilter]);

  const notableJobs = useMemo(() => {
    const filtered = sliceFilter?.group === "jobs"
      ? jobs.filter((job) => job.status === sliceFilter.key)
      : jobs.filter((job) => FAILURE_STATUSES.has(job.status) || ACTIVE_STATUSES.has(job.status));
    const list = filtered.length > 0 || sliceFilter?.group === "jobs" ? filtered : jobs;
    return [...list].sort((a, b) => {
      const rank = (status: string) => (
        FAILURE_STATUSES.has(status) ? 3 : status === "waiting_human" ? 2 : ACTIVE_STATUSES.has(status) ? 1 : 0
      );
      return rank(b.status) - rank(a.status) || b.created_at.localeCompare(a.created_at);
    });
  }, [jobs, sliceFilter]);

  const highRiskCount = ops?.findings.open_high_risk.total
    ?? rankedFindings.filter((f) => ["critical", "high"].includes((f.severity ?? "").toLowerCase())).length;
  const visibleFocusItems = showAllFocus ? focusItems : focusItems.slice(0, DEFAULT_FOCUS_VISIBLE);
  const humanFocusCount = focusItems.filter((item) => item.kind === "human_decision").length;
  const blockerFocusCount = focusItems.filter((item) => item.kind === "platform_blocker" || item.kind === "unknown_effect").length;

  const tabs: Array<{ key: DashboardSignalTab; label: string; count: string | number; alert?: "danger" | "warn" }> = [
    {
      key: "high_risk",
      label: "关键风险发现",
      count: sliceFilter?.group === "severity" || sliceFilter?.group === "findings"
        ? visibleFindings.length
        : windowSummary.openHighRisk.exact
          ? highRiskCount || rankedFindings.length
          : windowSummary.openHighRisk.displayValue,
      alert: highRiskCount > 0 || windowSummary.openHighRisk.windowPartial ? "danger" : undefined,
    },
    {
      key: "attention",
      label: "待人工与阻塞",
      count: windowSummary.attentionDisplayValue,
      alert: blockerFocusCount > 0 || windowSummary.outsideWindowFailedJobs > 0
        ? "danger"
        : humanFocusCount > 0 || windowSummary.hasOutsideWindowAttention
          ? "warn"
          : undefined,
    },
    {
      key: "jobs",
      label: "异常与活跃运行",
      count: windowSummary.jobsTruncated ? `${notableJobs.length}/${windowSummary.jobsLoaded}` : notableJobs.length,
      alert: jobs.some((j) => FAILURE_STATUSES.has(j.status)) || windowSummary.outsideWindowFailedJobs > 0 ? "danger" : undefined,
    },
    {
      key: "projects",
      label: "项目与最近活动",
      count: projects.length,
    },
  ];

  return (
    <section id="key-signals" className="ds-dash-section" tabIndex={-1} aria-label="数据中发现的关键内容">
      <div className="ds-dash-section-head">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2>关键内容发现</h2>
          <span className="text-[12px] text-[var(--text-muted)]">
            点击上方指标卡、分布图切片或稳定性柱条，直接定位并检视详情
          </span>
        </div>
        {sliceFilter && (
          <button
            type="button"
            className="ds-dash-filter-pill"
            onClick={onClearSliceFilter}
          >
            <span>
              数据筛选：
              {sliceFilter.group === "severity" ? "严重度" : sliceFilter.group === "findings" ? "发现验证" : "运行状态"}
              {" · "}
              <strong>{sliceFilter.label}</strong>
            </span>
            <X size={12} />
          </button>
        )}
      </div>

      <div className="ds-dash-tab-bar" role="tablist" aria-label="关键内容维度">
        {tabs.map((tab) => {
          const selected = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={selected}
              className={`ds-dash-tab-btn${selected ? " is-active" : ""}`}
              onClick={() => onSelectTab(tab.key)}
            >
              {selected && <SlidingTabPill layoutId="dash-signal-tab" className="ds-dash-tab-pill" />}
              <span className="relative z-10 inline-flex items-center gap-1.5">
                {tab.alert && <span className={`ds-dash-tab-dot is-${tab.alert}`} aria-hidden="true" />}
                <span>{tab.label}</span>
                <span className="font-mono text-[11px] opacity-80">{tab.count}</span>
              </span>
            </button>
          );
        })}
      </div>

      {activeTab === "high_risk" && (
        <div className="ds-dash-panel">
          <div className="ds-dash-panel-head">
            <div className="flex flex-wrap items-center gap-2">
              <h3>{sliceFilter?.group === "severity" || sliceFilter?.group === "findings" ? `筛选命中发现（${visibleFindings.length}）` : "高危与重点发现"}</h3>
              {ops?.findings.open_high_risk.truncated && !sliceFilter && (
                <SemanticChip tone="warn" compact value={`高危未闭环共 ${ops.findings.open_high_risk.total} 条，先看前 ${ops.findings.open_high_risk.items.length} 条`} />
              )}
            </div>
            <PanelLink to="/findings">全部发现</PanelLink>
          </div>
          {visibleFindings.length > 0 ? (
            <ul className="ds-overview-list">
              {visibleFindings.slice(0, 12).map((finding) => {
                const verifyMeta = VERIFY_CHIP[finding.verify_status] ?? { label: finding.verify_status, tone: "neutral" as SemanticTone };
                const directHref = finding.canvas_id
                  ? `/projects/${finding.project_id}/tasks/${finding.canvas_id}`
                  : `/projects/${finding.project_id}/findings`;
                return (
                  <li key={finding.id} className="ds-dash-inspect-row">
                    <button
                      type="button"
                      className="ds-dash-row flex-1 text-left group"
                      onClick={() => onInspect({ kind: "finding", item: finding })}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <SeverityBadge severity={finding.severity} />
                          <SemanticChip tone={verifyMeta.tone} compact value={verifyMeta.label} />
                          <strong className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-strong)] group-hover:text-[var(--accent)]">
                            {finding.title}
                          </strong>
                        </span>
                        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                          <span className="truncate">{finding.project_name || finding.project_id.slice(0, 8)}</span>
                          {finding.location && <><span>·</span><span className="truncate">{finding.location}</span></>}
                          <span>·</span>
                          <span>{relativeTime(finding.created_at)}</span>
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-[var(--accent)] opacity-80 group-hover:opacity-100">
                        速览
                      </span>
                    </button>
                    <Link
                      to={directHref}
                      title="进入所属任务"
                      aria-label={`进入 ${finding.title} 所属任务`}
                      className="ds-dash-jump-link"
                    >
                      <ArrowUpRight size={14} trigger="auto" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState
              title={sliceFilter ? "当前筛选条件下没有匹配发现" : "暂无高危或重点发现"}
              hint={sliceFilter ? "可清除数据筛选查看全部发现。" : "任务产出发现后，会按严重度与验证优先级汇总于此。"}
            />
          )}
        </div>
      )}

      {activeTab === "attention" && (
        <div id="attention" className="space-y-3">
          {windowSummary.hasOutsideWindowAttention && (
            <div className="ds-dash-calm-bar border-[var(--badge-warn)]/40 text-[var(--text)]" role="status">
              <TriangleAlert size={15} trigger="none" className="shrink-0 text-[var(--badge-warn)]" />
              <span className="min-w-0 flex-1">
                当前仅加载最近 {windowSummary.jobsLoaded} 条运行（共 {windowSummary.jobsTotal} 条）；窗口外仍有 {windowSummary.outsideWindowAttentionCount} 项更早的待人工或异常记录（待人工运行 {windowSummary.outsideWindowWaitingHuman} · 异常运行 {windowSummary.outsideWindowFailedJobs} · 待人工发现 {windowSummary.outsideWindowNeedsHumanFindings}）。
              </span>
              <span className="flex shrink-0 items-center gap-3">
                <PanelLink to="/jobs">全部运行</PanelLink>
                <PanelLink to="/findings">全部发现</PanelLink>
              </span>
            </div>
          )}
          {focusItems.length > 0 ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-semibold text-[var(--text-strong)]">
                    优先处理（{windowSummary.attentionDisplayValue}）
                  </span>
                  {windowSummary.attentionWindowPartial && (
                    <SemanticChip tone="neutral" compact value={`最近 ${windowSummary.jobsLoaded} 条运行窗口`} />
                  )}
                  {humanFocusCount > 0 && <SemanticChip tone="warn" dot live compact value={`${humanFocusCount} 项需人工判断`} />}
                  {blockerFocusCount > 0 && <SemanticChip tone="danger" dot compact value={`${blockerFocusCount} 项异常阻塞`} />}
                </div>
                {focusItems.length > DEFAULT_FOCUS_VISIBLE && (
                  <ActionButton
                    variant="warn"
                    size="xs"
                    aria-expanded={showAllFocus}
                    onClick={() => setShowAllFocus((current) => !current)}
                  >
                    {showAllFocus ? "收起其余事项" : `展开其余 ${focusItems.length - DEFAULT_FOCUS_VISIBLE} 项`}
                  </ActionButton>
                )}
              </div>
              <div className={`ds-action-grid${visibleFocusItems.length === 2 || visibleFocusItems.length === 4 ? " is-pair-grid" : ""}`}>
                {visibleFocusItems.map((item) => <TaskActionCard key={item.id} action={item} />)}
              </div>
            </>
          ) : !windowSummary.hasOutsideWindowAttention ? (
            <div className="ds-dash-calm-bar" role="status">
              <CheckCircle size={15} className="shrink-0 text-[var(--live)]" />
              <span>
                {windowSummary.attentionWindowPartial
                  ? `最近 ${windowSummary.jobsLoaded} 条运行窗口与全量状态聚合均未发现待人工决策或异常阻塞。`
                  : "当前没有待人工决策或阻塞异常。"}
              </span>
            </div>
          ) : null}
        </div>
      )}

      {activeTab === "jobs" && (
        <div className="ds-dash-panel space-y-4">
          <div className="ds-dash-panel-head">
            <div className="flex flex-wrap items-center gap-2">
              <h3>{sliceFilter?.group === "jobs" ? `状态为「${sliceFilter.label}」的运行（${notableJobs.length}）` : "异常与活跃运行"}</h3>
              {windowSummary.jobsTruncated && (
                <SemanticChip tone="neutral" compact value={`基于最近 ${windowSummary.jobsLoaded} 条运行（共 ${windowSummary.jobsTotal} 条）`} />
              )}
              {ops && ops.jobs.failure_reasons.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {ops.jobs.failure_reasons.slice(0, 4).map((reason) => (
                    <SemanticChip
                      key={reason.key}
                      tone="danger"
                      compact
                      label={reason.key}
                      value={reason.count}
                    />
                  ))}
                </div>
              )}
            </div>
            <PanelLink to="/jobs">全部运行</PanelLink>
          </div>

          {ops && ops.jobs.by_role.length > 0 && (
            <div className="ds-dash-role-strip" aria-label="近 7 日角色执行效能">
              {ops.jobs.by_role.slice(0, 6).map((role) => (
                <div key={role.key} className="ds-dash-role-pill">
                  <strong className="text-[var(--text-strong)]">{role.key}</strong>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    成 {role.succeeded} · 败 <span className={role.failed > 0 ? "text-[var(--badge-failed)] font-semibold" : ""}>{role.failed}</span>
                    {role.avg_duration_ms != null ? ` · 均 ${formatDurationMs(role.avg_duration_ms)}` : ""}
                  </span>
                </div>
              ))}
            </div>
          )}

          {notableJobs.length > 0 ? (
            <ul className="ds-overview-list">
              {notableJobs.slice(0, 12).map((job) => {
                const directHref = job.canvas_id ? `/projects/${job.project_id}/tasks/${job.canvas_id}` : `/projects/${job.project_id}/tasks`;
                return (
                  <li key={job.id} className="ds-dash-inspect-row">
                    <button
                      type="button"
                      className="ds-dash-row flex-1 text-left group"
                      onClick={() => onInspect({ kind: "job", item: job })}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge status={job.status} />
                          <SemanticChip tone="neutral" compact value={job.role_name || job.type} />
                          <strong className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-strong)] group-hover:text-[var(--accent)]">
                            {job.canvas_title || `#${job.id.slice(0, 8)}`}
                          </strong>
                        </span>
                        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                          <span className="truncate">{job.project_name || job.project_id.slice(0, 8)}</span>
                          {job.model && <><span>·</span><span className="truncate">{job.model}</span></>}
                          <span>·</span>
                          <span>{relativeTime(job.finished_at ?? job.started_at ?? job.created_at)}</span>
                        </span>
                        {job.error && (
                          <span className="mt-1 flex items-center gap-1 truncate font-mono text-[11px] text-[var(--badge-failed)]">
                            <TriangleAlert size={11} trigger="none" />
                            <span className="truncate">{job.error}</span>
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-[var(--accent)] opacity-80 group-hover:opacity-100">
                        速览
                      </span>
                    </button>
                    <Link
                      to={directHref}
                      title="进入所属任务"
                      aria-label={`进入 ${job.canvas_title || job.id} 所属任务`}
                      className="ds-dash-jump-link"
                    >
                      <ArrowUpRight size={14} trigger="auto" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState title="没有匹配的运行记录" hint="可清除数据筛选，或进入「全部运行」查看完整历史。" />
          )}
        </div>
      )}

      {activeTab === "projects" && (
        <div className="ds-dash-columns">
          <section className="ds-dash-panel" aria-label="项目工作区">
            <div className="ds-dash-panel-head">
              <div className="flex items-center gap-2">
                <h3>项目工作区</h3>
                <SemanticChip tone="neutral" compact value={`${projects.length} 个`} />
              </div>
              <PanelLink to="/projects">全部项目</PanelLink>
            </div>
            {projects.length > 0 ? (
              <ul className="ds-overview-list">
                {projects.map((project) => (
                  <li key={project.id}>
                    <Link to={`/projects/${project.id}/tasks`} className="ds-dash-row group">
                      <span className="ds-dash-row-icon" aria-hidden="true">
                        <Folder size={17} trigger="auto" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <strong className="block truncate text-[13px] font-medium text-[var(--text-strong)] group-hover:text-[var(--accent)]">
                          {project.name}
                        </strong>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                          {project.taskCount !== null && <span>{project.taskCount} 任务</span>}
                          <span>{project.findingCount} 发现</span>
                          <span>更新 {relativeTime(project.lastAt)}</span>
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {project.activeJobs > 0 && <SemanticChip tone="running" dot live compact value={`${project.activeJobs} 运行中`} />}
                        {project.failedJobs > 0 && <SemanticChip tone="danger" compact value={`${project.failedJobs} 异常`} />}
                        <ArrowUpRight size={14} trigger="auto" className="text-[var(--text-muted)] group-hover:text-[var(--accent)]" />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="暂无项目" hint="创建项目后即可发起审计任务。" />
            )}
          </section>

          <section className="ds-dash-panel overview-activity" aria-label="最近活动">
            <div className="ds-dash-panel-head">
              <h3>最近活动</h3>
              <PanelLink to="/jobs">全部运行</PanelLink>
            </div>
            {!recentActivity.length && <p className="py-6 text-[13px] text-[var(--text-muted)]">暂无活动记录</p>}
            {recentActivity.map((item) => (
              <Link key={`${item.kind}-${item.id}`} to={activityHref(item)}>
                <span className="min-w-0 flex-1">
                  <strong className="block truncate text-[var(--text-strong)]">{item.title}</strong>
                  <small className="block truncate">{activityKindLabel(item.kind)} · {item.project_name} · {relativeTime(item.at)}</small>
                </span>
                {item.status && <StatusBadge status={item.status} />}
              </Link>
            ))}
          </section>
        </div>
      )}
    </section>
  );
}
