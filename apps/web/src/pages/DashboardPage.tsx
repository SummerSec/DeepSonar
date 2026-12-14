import { CaretDown, CheckCircle } from "@phosphor-icons/react";
import { ArrowRight, ArrowUpRight, Folder, TriangleAlert } from "kubai-icons-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, type DashboardOverview, type FindingSummary, type JobSummary, type Project } from "../api";
import { ActionButton, SemanticChip, SmoothCollapse } from "../components/interactions/ActionPrimitives";
import { HealthTelemetryStrip } from "../components/interactions/HealthTelemetryStrip";
import { DistributionChart, TrendChart } from "../dashboard-charts";
import {
  activityHref,
  activityKindLabel,
  dashboardEmptyKind,
  newProjectHref,
  toSlices,
} from "../dashboard-overview";
import { TaskActionCard } from "../task-workbench/TaskActionCard";
import { projectDashboardActions } from "../task-workbench/task-actions";
import { UsageLedgerBoard } from "../UsageLedgerBoard";
import { EmptyState, PageSkeleton, PrimaryButton, SeverityBadge, StatusBadge, relativeTime } from "../ui";

const ACTIVE = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const FAILURE = new Set(["failed", "timeout", "orphan"]);
const DEFAULT_FOCUS_VISIBLE = 6;

const VERIFY_STATUS_LABEL: Record<string, string> = {
  confirmed: "已确认",
  verifying: "验证中",
  pending: "待验证",
  needs_human: "待人工",
  false_positive: "已排除",
};

function SectionLink({ to, children }: { to: string; children: React.ReactNode }) {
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

export function DashboardPage() {
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [findings, setFindings] = useState<FindingSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAllFocus, setShowAllFocus] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  useEffect(() => {
    let stop = false;
    const tick = () => Promise.all([api.dashboardOverview(), api.projects(), api.jobs(), api.findings()])
      .then(([board, ps, js, fs]) => { if (!stop) { setOverview(board); setProjects(ps); setJobs(js); setFindings(fs); setError(null); setLoading(false); } })
      .catch((e) => { if (!stop) { setError(String(e)); setLoading(false); } });
    tick();
    const timer = setInterval(tick, 5000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  // 诚实口径：保留全量待处理动作总数，展示层按默认上限分页展开，不把截断条数冒充总数。
  const allFocusItems = useMemo(() => projectDashboardActions({ jobs, findings }), [jobs, findings]);
  const visibleFocusItems = showAllFocus ? allFocusItems : allFocusItems.slice(0, DEFAULT_FOCUS_VISIBLE);
  const humanFocusCount = useMemo(
    () => allFocusItems.filter((item) => item.kind === "human_decision").length,
    [allFocusItems],
  );
  const blockerFocusCount = useMemo(
    () => allFocusItems.filter((item) => item.kind === "platform_blocker" || item.kind === "unknown_effect").length,
    [allFocusItems],
  );
  const activeJobCount = useMemo(() => jobs.filter((job) => ACTIVE.has(job.status)).length, [jobs]);
  const confirmedFindingCount = useMemo(
    () => findings.filter((finding) => (finding.verify_status ?? "").toLowerCase() === "confirmed").length,
    [findings],
  );
  const emptyKind = overview ? dashboardEmptyKind(overview.totals) : "none";

  // 合并「活跃项目」与「项目空间」为单一按活跃度排序的列表，消除重复卡片堆叠。
  const unifiedProjects = useMemo(() => {
    const activeById = new Map((overview?.active_projects ?? []).map((item) => [item.id, item]));
    const rows = projects.map((project) => {
      const summary = activeById.get(project.id);
      const projectJobs = jobs.filter((job) => job.project_id === project.id);
      const activeJobs = summary?.active_jobs ?? projectJobs.filter((job) => ACTIVE.has(job.status)).length;
      const failedJobs = projectJobs.filter((job) => FAILURE.has(job.status)).length;
      const findingCount = summary?.finding_count ?? findings.filter((finding) => finding.project_id === project.id).length;
      const taskCount = summary?.task_count ?? null;
      const lastAt = summary?.last_activity_at ?? project.created_at ?? "";
      return {
        id: project.id,
        name: project.name,
        activeJobs,
        failedJobs,
        taskCount,
        findingCount,
        lastAt,
      };
    });
    rows.sort((a, b) => (
      b.activeJobs - a.activeJobs
      || b.failedJobs - a.failedJobs
      || b.lastAt.localeCompare(a.lastAt)
    ));
    return rows.slice(0, 8);
  }, [findings, jobs, overview?.active_projects, projects]);

  if (loading) return <PageSkeleton />;
  if (error && !overview) return (
    <div className="page-scroll flex items-center justify-center">
      <div className="surface-shell max-w-xl">
        <div className="surface-core p-7">
          <h1 className="mt-5 text-2xl font-medium text-[var(--text-strong)]">调度器暂时不可达</h1>
          <p className="mt-2 text-[13px] leading-6 text-[var(--text-muted)]">请检查调度器服务和网络连接。连接恢复后会自动刷新。</p>
          <code className="theme-input-surface mt-5 block rounded-xl px-4 py-3 text-[11px] text-[var(--badge-failed)]">{error}</code>
        </div>
      </div>
    </div>
  );

  return (
    <div className="page-scroll overview-page ds-dashboard">
      <header className="ds-dash-header">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <h1>运行态势</h1>
          {overview && emptyKind === "none" && (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="全局实时摘要">
              <SemanticChip
                label="运行中"
                value={activeJobCount}
                tone={activeJobCount > 0 ? "running" : "neutral"}
                dot={activeJobCount > 0}
                live={activeJobCount > 0}
                compact
              />
              <SemanticChip
                label="待处理"
                value={allFocusItems.length}
                tone={allFocusItems.length > 0 ? (blockerFocusCount > 0 ? "danger" : "warn") : "neutral"}
                dot={allFocusItems.length > 0}
                live={humanFocusCount > 0}
                compact
              />
              <SemanticChip
                label="已确认发现"
                value={confirmedFindingCount}
                tone={confirmedFindingCount > 0 ? "success" : "neutral"}
                dot={confirmedFindingCount > 0}
                compact
              />
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <SectionLink to="/projects">管理项目</SectionLink>
          <Link to={newProjectHref()} className="no-underline">
            <ActionButton variant="primary" size="sm">新建项目</ActionButton>
          </Link>
        </div>
      </header>

      {error && <p className="app-feedback is-error" role="alert">刷新失败，当前保留上次数据。连接恢复后会自动更新。</p>}

      {overview && (
        <>
          {/* 第一屏优先回答：哪些事要我处理 */}
          {emptyKind === "none" && (
            <section id="attention" className="ds-dash-section" tabIndex={-1} aria-label="优先处理">
              {allFocusItems.length > 0 ? (
                <>
                  <div className="ds-dash-section-head">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2>优先处理（{allFocusItems.length}）</h2>
                      {humanFocusCount > 0 && (
                        <SemanticChip tone="warn" dot live compact value={`${humanFocusCount} 项需你判断`} />
                      )}
                      {blockerFocusCount > 0 && (
                        <SemanticChip tone="danger" dot compact value={`${blockerFocusCount} 项阻塞/异常`} />
                      )}
                    </div>
                    {allFocusItems.length > DEFAULT_FOCUS_VISIBLE && (
                      <ActionButton
                        variant="warn"
                        size="xs"
                        aria-expanded={showAllFocus}
                        onClick={() => setShowAllFocus((current) => !current)}
                      >
                        {showAllFocus ? "收起其余事项" : `展开其余 ${allFocusItems.length - DEFAULT_FOCUS_VISIBLE} 项`}
                      </ActionButton>
                    )}
                  </div>
                  <div className={`ds-action-grid${visibleFocusItems.length === 2 || visibleFocusItems.length === 4 ? " is-pair-grid" : ""}`}>
                    {visibleFocusItems.map((item) => <TaskActionCard key={item.id} action={item} />)}
                  </div>
                </>
              ) : (
                <div className="ds-dash-calm-bar" role="status">
                  <CheckCircle size={15} className="shrink-0 text-[var(--live)]" />
                  <span>当前没有需要人工介入或处理的异常事项。</span>
                  <span className="ml-auto font-mono text-[11px] text-[var(--text-muted)]">
                    项目 {overview.totals.projects} · 任务 {overview.totals.tasks} · 运行 {overview.totals.jobs}
                  </span>
                </div>
              )}
            </section>
          )}

          {emptyKind !== "none" && (
            <p className="theme-text-muted mb-4 text-[13px]">
              项目 {overview.totals.projects} · 任务 {overview.totals.tasks} · 运行 {overview.totals.jobs} · 发现 {overview.totals.findings}
            </p>
          )}
          {emptyKind === "no_projects" && (
            <EmptyState
              title="还没有项目"
              hint="创建项目后即可发起安全审计任务。"
              action={<Link to={newProjectHref()}><PrimaryButton>创建项目</PrimaryButton></Link>}
            />
          )}
          {emptyKind === "no_runs" && (
            <EmptyState
              title="还没有任务"
              hint="进入项目空间后可以发起第一项任务。"
              action={<SectionLink to="/projects">前往项目</SectionLink>}
            />
          )}

          {/* 第二屏：近 7 日趋势 + 最近活动 */}
          {emptyKind === "none" && (
            <div className="overview-lead ds-dash-lead">
              <section className="ds-dash-panel overview-trend">
                <TrendChart days={overview.trend_7d} periods={overview.periods} />
              </section>
              <section className="ds-dash-panel overview-activity">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h2>最近活动</h2>
                  <SectionLink to="/jobs">全部运行</SectionLink>
                </div>
                {!overview.recent_activity.length && <p className="py-6 text-[13px] text-[var(--text-muted)]">暂无活动记录</p>}
                {overview.recent_activity.map((item) => (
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

          {/* 第三屏：单一项目工作区列表 + 最新风险发现（消除重复项目卡片与嵌套边框） */}
          {emptyKind !== "no_projects" && (
            <div className="ds-dash-columns">
              <section className="ds-dash-panel" aria-label="项目工作区">
                <div className="ds-dash-panel-head">
                  <div className="flex items-center gap-2">
                    <h2>项目工作区</h2>
                    <SemanticChip tone="neutral" compact value={`${projects.length} 个`} />
                  </div>
                  <SectionLink to="/projects">全部项目</SectionLink>
                </div>
                {unifiedProjects.length ? (
                  <ul className="ds-overview-list">
                    {unifiedProjects.map((project) => (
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
                            {project.activeJobs > 0 && (
                              <SemanticChip tone="running" dot live compact value={`${project.activeJobs} 运行中`} />
                            )}
                            {project.failedJobs > 0 && (
                              <SemanticChip
                                tone="danger"
                                compact
                                value={(
                                  <span className="inline-flex items-center gap-1">
                                    <TriangleAlert size={11} trigger="none" />
                                    {project.failedJobs} 异常
                                  </span>
                                )}
                              />
                            )}
                            <ArrowUpRight size={14} trigger="auto" className="text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--accent)]" />
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState
                    title="从一个项目空间开始"
                    hint="创建项目后即可下达第一项任务。"
                    action={<Link to={newProjectHref()}><PrimaryButton>创建项目</PrimaryButton></Link>}
                  />
                )}
              </section>

              <section className="ds-dash-panel" aria-label="最新风险发现">
                <div className="ds-dash-panel-head">
                  <div className="flex items-center gap-2">
                    <h2>最新风险发现</h2>
                    {findings.length > 0 && (
                      <SemanticChip tone={confirmedFindingCount > 0 ? "success" : "neutral"} compact value={`${overview.totals.findings} 条`} />
                    )}
                  </div>
                  <SectionLink to="/findings">全部发现</SectionLink>
                </div>
                {findings.length ? (
                  <ul className="ds-overview-list">
                    {findings.slice(0, 8).map((finding) => (
                      <li key={finding.id}>
                        <Link
                          to={finding.canvas_id ? `/projects/${finding.project_id}/tasks/${finding.canvas_id}` : `/projects/${finding.project_id}/findings`}
                          className="ds-dash-row group"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <SeverityBadge severity={finding.severity} />
                              {finding.verify_status && (
                                <SemanticChip
                                  tone={
                                    finding.verify_status === "confirmed"
                                      ? "success"
                                      : finding.verify_status === "needs_human"
                                        ? "warn"
                                        : finding.verify_status === "verifying"
                                          ? "running"
                                          : "neutral"
                                  }
                                  compact
                                  value={VERIFY_STATUS_LABEL[finding.verify_status] ?? finding.verify_status}
                                />
                              )}
                              <strong className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text-strong)] group-hover:text-[var(--accent)]">
                                {finding.title}
                              </strong>
                            </span>
                            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                              <span className="truncate">{finding.project_name}</span>
                              {finding.location && <><span>·</span><span className="truncate">{finding.location}</span></>}
                              <span>·</span>
                              <span>{relativeTime(finding.created_at)}</span>
                            </span>
                          </span>
                          <ArrowUpRight size={14} trigger="auto" className="shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--accent)]" />
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState title="还没有风险发现" hint="任务产出发现后，会按时间汇总显示在此。" />
                )}
              </section>
            </div>
          )}

          {/* 低频诊断视角：按需展开状态分布、全局用量账本与服务遥测 */}
          {emptyKind === "none" && (
            <section className="ds-dash-diagnostics" aria-label="运行诊断与用量明细">
              <button
                type="button"
                aria-expanded={diagnosticsOpen}
                onClick={() => setDiagnosticsOpen((open) => !open)}
                className="ds-dash-diagnostics-trigger"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <strong className="text-[13px] font-semibold text-[var(--text-strong)]">运行诊断与用量明细</strong>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    项目 {overview.totals.projects} · 任务 {overview.totals.tasks} · 运行 {overview.totals.jobs} · 发现 {overview.totals.findings}
                  </span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--accent)]">
                  {diagnosticsOpen ? "收起详情" : "展开分布、用量与遥测"}
                  <CaretDown size={13} className={`transition-transform ${diagnosticsOpen ? "rotate-180" : ""}`} />
                </span>
              </button>
              <SmoothCollapse open={diagnosticsOpen}>
                <div className="ds-dash-diagnostics-body">
                  <div className="dashboard-chart-grid">
                    <DistributionChart totalCount={overview.totals.projects} title="项目状态" slices={toSlices("projects", overview.distributions.projects)} />
                    <DistributionChart totalCount={overview.totals.tasks} title="任务状态" slices={toSlices("tasks", overview.distributions.tasks)} />
                    <DistributionChart title="运行状态" totalCount={overview.totals.jobs} slices={toSlices("jobs", overview.distributions.jobs)} />
                    <DistributionChart title="发现验证" totalCount={overview.totals.findings} slices={toSlices("findings", overview.distributions.findings)} />
                  </div>
                  <UsageLedgerBoard scope="global" />
                  <HealthTelemetryStrip jobs={jobs} />
                </div>
              </SmoothCollapse>
            </section>
          )}
        </>
      )}
    </div>
  );
}
