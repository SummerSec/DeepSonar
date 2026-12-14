import { ArrowRight } from "kubai-icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  api,
  type DashboardOps,
  type DashboardOverview,
  type FindingSummary,
  type JobSummary,
  type Project,
} from "../api";
import {
  DashboardKeySignals,
  type DashboardSliceFilter,
  type UnifiedProjectRow,
} from "../components/dashboard/DashboardKeySignals";
import {
  DashboardSignalDrawer,
  type DashboardInspectedItem,
} from "../components/dashboard/DashboardSignalDrawer";
import { ActionButton, SemanticChip } from "../components/interactions/ActionPrimitives";
import { HealthTelemetryStrip } from "../components/interactions/HealthTelemetryStrip";
import { DistributionChart, TrendChart } from "../dashboard-charts";
import {
  dashboardEmptyKind,
  defaultDashboardSignalTab,
  formatDurationMs,
  newProjectHref,
  toSlices,
  type DashboardSignalTab,
  type DashboardSlice,
} from "../dashboard-overview";
import { projectDashboardActions } from "../task-workbench/task-actions";
import { UsageLedgerBoard } from "../UsageLedgerBoard";
import { EmptyState, PageSkeleton, PrimaryButton } from "../ui";

const ACTIVE = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const FAILURE = new Set(["failed", "timeout", "orphan"]);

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
  const [ops, setOps] = useState<DashboardOps | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [findings, setFindings] = useState<FindingSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [userTab, setUserTab] = useState<DashboardSignalTab | null>(null);
  const [sliceFilter, setSliceFilter] = useState<DashboardSliceFilter | null>(null);
  const [inspected, setInspected] = useState<DashboardInspectedItem | null>(null);
  const signalsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop = false;
    const tick = () => Promise.all([
      api.dashboardOverview(),
      api.dashboardOps().catch(() => null),
      api.projects(),
      api.jobs(),
      api.findings(),
    ])
      .then(([board, opsBoard, ps, js, fs]) => {
        if (!stop) {
          setOverview(board);
          setOps(opsBoard);
          setProjects(ps);
          setJobs(js);
          setFindings(fs);
          setError(null);
          setLoading(false);
        }
      })
      .catch((e) => { if (!stop) { setError(String(e)); setLoading(false); } });
    tick();
    const timer = setInterval(tick, 5000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  // 诚实口径：保留全量待处理动作总数，不在数据源层提前截断。
  const allFocusItems = useMemo(() => projectDashboardActions({ jobs, findings }), [jobs, findings]);
  const humanFocusCount = useMemo(
    () => allFocusItems.filter((item) => item.kind === "human_decision").length,
    [allFocusItems],
  );
  const blockerFocusCount = useMemo(
    () => allFocusItems.filter((item) => item.kind === "platform_blocker" || item.kind === "unknown_effect").length,
    [allFocusItems],
  );
  const activeJobCount = useMemo(
    () => ops?.jobs.concurrency.active ?? jobs.filter((job) => ACTIVE.has(job.status)).length,
    [jobs, ops?.jobs.concurrency.active],
  );
  const waitingHumanCount = useMemo(
    () => ops?.jobs.concurrency.waiting_human ?? jobs.filter((job) => job.status === "waiting_human").length,
    [jobs, ops?.jobs.concurrency.waiting_human],
  );
  const confirmedFindingCount = useMemo(
    () => findings.filter((finding) => (finding.verify_status ?? "").toLowerCase() === "confirmed").length,
    [findings],
  );
  const openHighRiskCount = useMemo(
    () => ops?.findings.open_high_risk.total
      ?? findings.filter((f) => ["critical", "high"].includes((f.severity ?? "").toLowerCase()) && f.disposition !== "false_positive").length,
    [findings, ops?.findings.open_high_risk.total],
  );

  const throughputStats = useMemo(() => {
    if (ops?.jobs.throughput) {
      const t = ops.jobs.throughput;
      return {
        rateText: t.success_rate == null ? "暂无终态" : `${Math.round(t.success_rate * 100)}%`,
        rateNum: t.success_rate,
        succeeded: t.succeeded,
        failed: t.failed,
        finished: t.finished,
        p50Text: ops.jobs.duration.p50_ms != null ? formatDurationMs(ops.jobs.duration.p50_ms) : null,
      };
    }
    const settled = jobs.filter((j) => ["succeeded", "completed", "failed", "timeout", "orphan", "cancelled"].includes(j.status));
    const succeeded = settled.filter((j) => ["succeeded", "completed"].includes(j.status)).length;
    const failed = settled.filter((j) => FAILURE.has(j.status)).length;
    const rateNum = settled.length > 0 ? succeeded / settled.length : null;
    return {
      rateText: rateNum == null ? "暂无终态" : `${Math.round(rateNum * 100)}%`,
      rateNum,
      succeeded,
      failed,
      finished: settled.length,
      p50Text: null,
    };
  }, [jobs, ops?.jobs.duration.p50_ms, ops?.jobs.throughput]);

  const notableJobCount = useMemo(
    () => jobs.filter((job) => FAILURE.has(job.status) || ACTIVE.has(job.status)).length,
    [jobs],
  );
  const activeTab: DashboardSignalTab = userTab ?? defaultDashboardSignalTab({
    highRisk: openHighRiskCount,
    attention: allFocusItems.length,
    notableJobs: notableJobCount,
  });

  const emptyKind = overview ? dashboardEmptyKind(overview.totals) : "none";

  const unifiedProjects = useMemo<UnifiedProjectRow[]>(() => {
    const activeById = new Map((overview?.active_projects ?? []).map((item) => [item.id, item]));
    const rows = projects.map((project) => {
      const summary = activeById.get(project.id);
      const projectJobs = jobs.filter((job) => job.project_id === project.id);
      const activeJobs = summary?.active_jobs ?? projectJobs.filter((job) => ACTIVE.has(job.status)).length;
      const failedJobs = projectJobs.filter((job) => FAILURE.has(job.status)).length;
      const findingCount = summary?.finding_count ?? findings.filter((finding) => finding.project_id === project.id).length;
      const taskCount = summary?.task_count ?? null;
      const lastAt = summary?.last_activity_at ?? project.created_at ?? "";
      return { id: project.id, name: project.name, activeJobs, failedJobs, taskCount, findingCount, lastAt };
    });
    rows.sort((a, b) => b.activeJobs - a.activeJobs || b.failedJobs - a.failedJobs || b.lastAt.localeCompare(a.lastAt));
    return rows.slice(0, 8);
  }, [findings, jobs, overview?.active_projects, projects]);

  function drillToSignals(tab: DashboardSignalTab, filter: DashboardSliceFilter | null = null) {
    setUserTab(tab);
    setSliceFilter(filter);
    signalsRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function toggleSliceFilter(group: DashboardSliceFilter["group"], slice: DashboardSlice, targetTab: DashboardSignalTab) {
    setUserTab(targetTab);
    setSliceFilter((current) => (
      current && current.group === group && current.key === slice.key
        ? null
        : { group, key: slice.key, label: slice.label }
    ));
    signalsRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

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
                onClick={() => drillToSignals("jobs")}
              />
              <SemanticChip
                label="高危未闭环"
                value={openHighRiskCount}
                tone={openHighRiskCount > 0 ? "danger" : "neutral"}
                dot={openHighRiskCount > 0}
                compact
                onClick={() => drillToSignals("high_risk")}
              />
              <SemanticChip
                label="待人工与阻塞"
                value={allFocusItems.length}
                tone={allFocusItems.length > 0 ? (blockerFocusCount > 0 ? "danger" : "warn") : "neutral"}
                dot={allFocusItems.length > 0}
                live={humanFocusCount > 0}
                compact
                onClick={() => drillToSignals("attention")}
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
          {emptyKind !== "none" && (
            <p className="theme-text-muted mb-2 text-[13px]">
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

          {/* 第一层：数据看板（核心指标 + 趋势与稳定性 + 可下钻状态分布） */}
          {emptyKind === "none" && (
            <section className="ds-dash-section" aria-label="运行态势数据看板">
              <div className="ds-dash-kpi-grid" role="group" aria-label="核心运行指标">
                <button
                  type="button"
                  className={`ds-dash-kpi-card${openHighRiskCount > 0 ? " is-danger" : " is-live"}${activeTab === "high_risk" ? " is-active" : ""}`}
                  onClick={() => drillToSignals("high_risk")}
                >
                  <span className="ds-dash-kpi-label">高危未闭环</span>
                  <strong className="ds-dash-kpi-value">{openHighRiskCount}</strong>
                  <span className="ds-dash-kpi-meta">
                    已确认 {confirmedFindingCount} · 总发现 {overview.totals.findings}
                    {ops?.findings.coverage ? ` · 覆盖 ${ops.findings.coverage.projects_with_findings}/${ops.findings.coverage.projects} 项目` : ""}
                  </span>
                </button>

                <button
                  type="button"
                  className={`ds-dash-kpi-card${blockerFocusCount > 0 ? " is-danger" : humanFocusCount > 0 ? " is-warn" : " is-neutral"}${activeTab === "attention" ? " is-active" : ""}`}
                  onClick={() => drillToSignals("attention")}
                >
                  <span className="ds-dash-kpi-label">待人工与阻塞</span>
                  <strong className="ds-dash-kpi-value">{allFocusItems.length}</strong>
                  <span className="ds-dash-kpi-meta">
                    待人工 {humanFocusCount} · 异常阻塞 {blockerFocusCount} · 点击查看
                  </span>
                </button>

                <button
                  type="button"
                  className={`ds-dash-kpi-card${activeJobCount > 0 ? " is-running" : " is-neutral"}${activeTab === "jobs" && !sliceFilter ? " is-active" : ""}`}
                  onClick={() => drillToSignals("jobs")}
                >
                  <span className="ds-dash-kpi-label">当前执行并发</span>
                  <strong className="ds-dash-kpi-value">{activeJobCount}</strong>
                  <span className="ds-dash-kpi-meta">
                    待人工 {waitingHumanCount}
                    {ops?.jobs.concurrency.global_cap
                      ? ` · 配额 ${activeJobCount}/${ops.jobs.concurrency.global_cap} (${Math.round((ops.jobs.concurrency.utilization ?? 0) * 100)}%)`
                      : ` · 累计运行 ${overview.totals.jobs}`}
                  </span>
                </button>

                <button
                  type="button"
                  className={`ds-dash-kpi-card${throughputStats.failed > 0 ? " is-warn" : throughputStats.rateNum != null && throughputStats.rateNum >= 0.85 ? " is-live" : " is-neutral"}`}
                  onClick={() => drillToSignals(
                    "jobs",
                    throughputStats.failed > 0 ? { group: "jobs", key: "failed", label: "失败" } : null,
                  )}
                >
                  <span className="ds-dash-kpi-label">近 7 日执行通过率</span>
                  <strong className="ds-dash-kpi-value">{throughputStats.rateText}</strong>
                  <span className="ds-dash-kpi-meta">
                    成 {throughputStats.succeeded} · 败 {throughputStats.failed}
                    {throughputStats.p50Text ? ` · P50 ${throughputStats.p50Text}` : ` · 任务 ${overview.totals.tasks}`}
                  </span>
                </button>
              </div>

              <div className="ds-dash-board-lead">
                <article className="ds-dash-panel overview-trend">
                  <TrendChart days={overview.trend_7d} periods={overview.periods} />
                </article>
                <div className="ds-dash-telemetry-col">
                  <HealthTelemetryStrip
                    jobs={jobs}
                    stacked
                    selectedJobId={inspected?.kind === "job" ? inspected.item.id : null}
                    onSelectJob={(job) => setInspected({ kind: "job", item: job })}
                  />
                </div>
              </div>

              <div className="dashboard-chart-grid ds-dash-dist-grid">
                {ops ? (
                  <DistributionChart
                    title="发现严重度"
                    hint="点击筛选下钻"
                    totalCount={ops.totals.findings}
                    slices={toSlices("severity", ops.findings.severity)}
                    activeSliceKey={sliceFilter?.group === "severity" ? sliceFilter.key : null}
                    onSelectSlice={(slice) => toggleSliceFilter("severity", slice, "high_risk")}
                  />
                ) : (
                  <DistributionChart
                    title="项目状态"
                    totalCount={overview.totals.projects}
                    slices={toSlices("projects", overview.distributions.projects)}
                  />
                )}
                <DistributionChart
                  title="发现验证"
                  hint="点击筛选下钻"
                  totalCount={overview.totals.findings}
                  slices={toSlices("findings", overview.distributions.findings)}
                  activeSliceKey={sliceFilter?.group === "findings" ? sliceFilter.key : null}
                  onSelectSlice={(slice) => toggleSliceFilter("findings", slice, "high_risk")}
                />
                <DistributionChart
                  title="运行状态"
                  hint="点击筛选下钻"
                  totalCount={overview.totals.jobs}
                  slices={toSlices("jobs", overview.distributions.jobs)}
                  activeSliceKey={sliceFilter?.group === "jobs" ? sliceFilter.key : null}
                  onSelectSlice={(slice) => toggleSliceFilter("jobs", slice, "jobs")}
                />
                <DistributionChart
                  title="任务状态"
                  totalCount={overview.totals.tasks}
                  slices={toSlices("tasks", overview.distributions.tasks)}
                />
              </div>
            </section>
          )}

          {/* 第二层：从数据中发现关键内容（按视角切换 + 分布图切片联动下钻） */}
          {emptyKind !== "no_projects" && (
            <div ref={signalsRef}>
              <DashboardKeySignals
                activeTab={activeTab}
                onSelectTab={(tab) => { setUserTab(tab); setSliceFilter(null); }}
                sliceFilter={sliceFilter}
                onClearSliceFilter={() => setSliceFilter(null)}
                ops={ops}
                findings={findings}
                jobs={jobs}
                focusItems={allFocusItems}
                projects={unifiedProjects}
                recentActivity={overview.recent_activity}
                onInspect={setInspected}
              />
            </div>
          )}

          {/* 底部资源与消耗明细：复用 UsageLedgerBoard 自带收起能力，避免双层折叠 */}
          {emptyKind === "none" && <UsageLedgerBoard scope="global" />}
        </>
      )}

      {/* 第三层：就地速览抽屉，查看关键内容详情并一键直达所属任务 */}
      <DashboardSignalDrawer inspected={inspected} onClose={() => setInspected(null)} />
    </div>
  );
}
