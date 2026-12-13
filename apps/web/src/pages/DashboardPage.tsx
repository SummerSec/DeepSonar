import { ArrowRight, ArrowUpRight, Folder, TriangleAlert } from "kubai-icons-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, type DashboardOverview, type FindingSummary, type JobSummary, type Project } from "../api";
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
import { EmptyState, PageSkeleton, PrimaryButton, SectionHeading, SeverityBadge, StatusBadge, formatTime, relativeTime } from "../ui";

const ACTIVE = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const FAILURE = new Set(["failed", "timeout", "orphan"]);

function SectionLink({ to, children }: { to: string; children: React.ReactNode }) {
  return <Link to={to} className="group inline-flex items-center gap-2 text-[11px] text-zinc-500 transition-colors hover:text-acc-300">{children}<ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-1" /></Link>;
}

export function DashboardPage() {
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [findings, setFindings] = useState<FindingSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAllFocus, setShowAllFocus] = useState(false);

  useEffect(() => {
    let stop = false;
    const tick = () => Promise.all([api.dashboardOverview(), api.projects(), api.jobs(), api.findings()])
      .then(([board, ps, js, fs]) => { if (!stop) { setOverview(board); setProjects(ps); setJobs(js); setFindings(fs); setError(null); setLoading(false); } })
      .catch((e) => { if (!stop) { setError(String(e)); setLoading(false); } });
    tick();
    const timer = setInterval(tick, 5000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  const focusItems = useMemo(() => projectDashboardActions({ jobs, findings }).slice(0, 5), [jobs, findings]);
  const visibleFocusItems = showAllFocus ? focusItems : focusItems.slice(0, 2);
  const emptyKind = overview ? dashboardEmptyKind(overview.totals) : "none";

  if (loading) return <PageSkeleton />;
  if (error && !overview) return (
    <div className="page-scroll flex items-center justify-center">
      <div className="surface-shell max-w-xl"><div className="surface-core p-7"><h1 className="mt-5 text-2xl font-medium text-zinc-100">调度器暂时不可达</h1><p className="mt-2 text-[13px] leading-6 text-zinc-500">请检查调度器服务和网络连接。连接恢复后会自动刷新。</p><code className="theme-input-surface mt-5 block rounded-xl px-4 py-3 text-[11px] text-red-300">{error}</code></div></div>
    </div>
  );

  return (
    <div className="page-scroll overview-page">
      <header className="overview-title">
        <h1>运行态势</h1>
        {focusItems.length > 0 && <a className="focus-jump" href="#attention">查看待办 <ArrowRight size={14} trigger="auto" /></a>}
        <SectionLink to="/projects">查看项目</SectionLink>
      </header>
      {error && <p className="app-feedback is-error" role="alert">刷新失败，当前保留上次数据。连接恢复后会自动更新。</p>}
      {overview && (
        <>
          <div className="overview-lead">
            {emptyKind === "none" && <section className="overview-trend">
              <TrendChart days={overview.trend_7d} periods={overview.periods} />
            </section>}
            {(emptyKind === "none" || overview.recent_activity.length > 0) && <section className="overview-activity">
              <h2>最近活动</h2>
              {!overview.recent_activity.length && <p>暂无活动记录</p>}
              {overview.recent_activity.map(item => (
                <Link key={`${item.kind}-${item.id}`} to={activityHref(item)}>
                  <span className="min-w-0 flex-1">
                    <strong className="block truncate">{item.title}</strong>
                    <small className="block truncate">{activityKindLabel(item.kind)} · {item.project_name} · {relativeTime(item.at)}</small>
                  </span>
                  {item.status && <StatusBadge status={item.status} />}
                </Link>
              ))}
            </section>}
          </div>
          {focusItems.length > 0 && <section id="attention" className="overview-focus" tabIndex={-1}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2>优先处理</h2>
                <span className="ds-pill font-mono">{focusItems.length} 项</span>
              </div>
              {focusItems.length > 2 && (
                <button
                  type="button"
                  onClick={() => setShowAllFocus((current) => !current)}
                  className="ds-field-link text-[12px]"
                  aria-expanded={showAllFocus}
                >
                  {showAllFocus ? "收起" : `展开其余 ${focusItems.length - 2} 项`}
                </button>
              )}
            </div>
            <div className="overview-focus-list">
              {visibleFocusItems.map(item => <TaskActionCard key={item.id} action={item} />)}
            </div>
          </section>}
          {emptyKind !== "none" && <p className="theme-text-muted">项目 {overview.totals.projects} · 任务 {overview.totals.tasks} · 运行 {overview.totals.jobs} · 发现 {overview.totals.findings}</p>}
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
          {emptyKind === "none" && (
            <>
              <h2 className="overview-aggregate">状态分布</h2>
              <div className="dashboard-chart-grid">
                <DistributionChart totalCount={overview.totals.projects} title="项目状态" slices={toSlices("projects", overview.distributions.projects)} />
                <DistributionChart totalCount={overview.totals.tasks} title="任务状态" slices={toSlices("tasks", overview.distributions.tasks)} />
                <DistributionChart title="运行状态" totalCount={overview.totals.jobs} slices={toSlices("jobs", overview.distributions.jobs)} />
                <DistributionChart title="发现验证" totalCount={overview.totals.findings} slices={toSlices("findings", overview.distributions.findings)} />
              </div>
              <UsageLedgerBoard scope="global" />
              <HealthTelemetryStrip jobs={jobs} />
              {/* TODO(#242 P1): Finding severity/disposition 分布、未闭环高风险列表、按项目/资产仓覆盖 */}
              {/* TODO(#242 P2): Job 成功率与耗时、角色对比、并发水位、失败原因摘要 */}
            </>
          )}
        </>
      )}

      {overview && emptyKind === "none" && (
        <>
          <SectionHeading title="活跃项目" meta="按运行数与产出排序" action={<SectionLink to="/projects">管理全部项目</SectionLink>} />
          {overview.active_projects.length ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {overview.active_projects.map((project) => (
                <Link key={project.id} to={`/projects/${project.id}/tasks`} className="surface-shell group">
                  <article className="surface-core p-4">
                    <div className="flex items-start gap-4">
                      <div className="theme-chip grid size-10 shrink-0 place-items-center rounded-[14px] text-zinc-400 ring-1"><Folder size={20} trigger="auto" /></div>
                      <div className="min-w-0 flex-1">
                        <h3 className="truncate text-[13px] font-medium text-zinc-200 transition-colors group-hover:text-[var(--text)]">{project.name}</h3>
                        <p className="mt-1 truncate font-mono text-[9px] text-zinc-600">{relativeTime(project.last_activity_at)}</p>
                      </div>
                    </div>
                    <div className="mt-5 flex gap-5 font-mono text-[10px] text-zinc-600">
                      <span className={project.active_jobs ? "text-run-400" : ""}>{project.active_jobs} 运行中</span>
                      <span>{project.task_count} 任务</span>
                      <span>{project.finding_count} 发现</span>
                      <ArrowUpRight size={13} trigger="auto" className="ml-auto transition-transform group-hover:translate-x-1 group-hover:-translate-y-0.5" />
                    </div>
                  </article>
                </Link>
              ))}
            </div>
          ) : <EmptyState title="暂无活跃项目" hint="恢复或新建项目后可在这里查看。" />}
        </>
      )}

      {emptyKind !== "no_projects" && (
        <>
          <SectionHeading title="风险证据" meta="按最近产出排序" action={<SectionLink to="/projects">进入项目查看</SectionLink>} />
          {findings.length ? <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">{findings.slice(0, 6).map((finding) => <Link key={finding.id} to={finding.canvas_id ? `/projects/${finding.project_id}/tasks/${finding.canvas_id}` : `/projects/${finding.project_id}/findings`} className="surface-shell group"><article className="surface-core flex min-h-[154px] flex-col p-4"><div className="flex items-start justify-between gap-3"><SeverityBadge severity={finding.severity} /><span className="font-mono text-[9px] text-zinc-700">{relativeTime(finding.created_at)}</span></div><h3 className="mt-4 line-clamp-2 text-[13px] font-medium leading-6 text-zinc-200 transition-colors group-hover:text-[var(--text)]">{finding.title}</h3><div className="mt-auto flex items-center gap-2 pt-4 text-[10px] text-zinc-600"><span className="truncate">{finding.project_name}</span><span>·</span><span className="truncate font-mono">{finding.location || finding.verify_status}</span></div></article></Link>)}</div> : <EmptyState title="还没有风险证据" hint="任务产出发现后，可以在这里查看详情。" />}
        </>
      )}

      <SectionHeading title="项目空间" meta="任务与证据的长期归属" action={<SectionLink to="/projects">管理全部项目</SectionLink>} />
      {projects.length ? <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">{projects.slice(0, 6).map((project) => {
        const projectJobs = jobs.filter((job) => job.project_id === project.id);
        const active = projectJobs.filter((job) => ACTIVE.has(job.status)).length;
        const projectFindings = findings.filter((finding) => finding.project_id === project.id).length;
        const failed = projectJobs.filter((job) => FAILURE.has(job.status)).length;
        return <Link key={project.id} to={`/projects/${project.id}/tasks`} className="surface-shell group"><article className="surface-core p-4"><div className="flex items-start gap-4"><div className="theme-chip grid size-10 shrink-0 place-items-center rounded-[14px] text-zinc-400 ring-1"><Folder size={20} trigger="auto" /></div><div className="min-w-0 flex-1"><h3 className="truncate text-[13px] font-medium text-zinc-200 transition-colors group-hover:text-[var(--text)]">{project.name}</h3><p className="mt-1 truncate font-mono text-[9px] text-zinc-600">{formatTime(project.created_at)}</p></div>{failed > 0 && <TriangleAlert size={15} trigger="none" className="text-crit-500" />}</div><div className="mt-5 flex gap-5 font-mono text-[10px] text-zinc-600"><span className={active ? "text-run-400" : ""}>{active} 运行中</span><span>{projectFindings} 发现</span><ArrowUpRight size={13} trigger="auto" className="ml-auto transition-transform group-hover:translate-x-1 group-hover:-translate-y-0.5" /></div></article></Link>;
      })}</div> : <EmptyState title="从一个项目空间开始" hint="项目负责长期边界，任务负责一次明确意图。创建项目后即可下达第一项任务。" action={<Link to={newProjectHref()}><PrimaryButton>创建项目</PrimaryButton></Link>} />}
    </div>
  );
}
