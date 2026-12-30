import { ArrowRight, TriangleAlert } from "kubai-icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { DashboardKpiGrid, type DashboardKpiSelection } from "../components/dashboard/DashboardKpiGrid";
import { DashboardSkillSummaryCard } from "../components/dashboard/DashboardSkillSummaryCard";
import {
  DashboardSignalDrawer,
  type DashboardInspectedItem,
} from "../components/dashboard/DashboardSignalDrawer";
import { DashboardUptimeStrip } from "../components/dashboard/DashboardUptimeStrip";
import { ActionButton } from "../components/interactions/ActionPrimitives";
import {
  DistributionBreakdownCard,
  RoleExecutionLeaderboard,
  TrendChart,
  type SegmentedDistributionGroup,
} from "../dashboard-charts";
import {
  dashboardEmptyKind,
  defaultDashboardSignalTab,
  formatFreshClock,
  newProjectHref,
  summarizeDashboardMetrics,
  toSlices,
  type DashboardSignalTab,
  type DashboardSlice,
} from "../dashboard-overview";
import { projectDashboardActions } from "../task-workbench/task-actions";
import { startSequentialPolling } from "../polling";
import { ApiRequestError } from "../login-error";
import { UsageLedgerBoard } from "../UsageLedgerBoard";
import { EmptyState, PageSkeleton, PrimaryButton } from "../ui";

const ACTIVE = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);
const FAILURE = new Set(["failed", "timeout", "orphan"]);

function isAccessDeniedError(err: unknown): boolean {
  if (err instanceof ApiRequestError) return err.status === 401 || err.status === 403;
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

function SectionLink({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <Link to={to} className="ds-sb-inline-link group">
      <span>{children}</span>
      <ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

/**
 * 运行态势页（Status board 布局，遵循 dashboard-design 规范）：
 * 1. 核心问题：平台当前有无高危未闭环、待人工或失败阻塞，下一步点哪一项；
 * 2. 首屏（1440×900）依次呈现 4 张刻度指标卡、近 24 次运行状态条与优先待处理队列；
 * 3. 下方承接 7 日趋势、分段占比结构、角色执行排行与可收起用量账本；
 * 4. 沿用 DeepSonar 既有深浅主题令牌与蓝鲸标识，不修改后端接口。
 */
type SliceStatus = { loaded: boolean; error: string | null };
const INITIAL_SLICE: SliceStatus = { loaded: false, error: null };

export function DashboardPage() {
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [ops, setOps] = useState<DashboardOps | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [findings, setFindings] = useState<FindingSummary[]>([]);
  const [opsStatus, setOpsStatus] = useState<SliceStatus>(INITIAL_SLICE);
  const [projectsStatus, setProjectsStatus] = useState<SliceStatus>(INITIAL_SLICE);
  const [jobsStatus, setJobsStatus] = useState<SliceStatus>(INITIAL_SLICE);
  const [findingsStatus, setFindingsStatus] = useState<SliceStatus>(INITIAL_SLICE);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [userTab, setUserTab] = useState<DashboardSignalTab | null>(null);
  const [selectedKpi, setSelectedKpi] = useState<DashboardKpiSelection | null>(null);
  const [sliceFilter, setSliceFilter] = useState<DashboardSliceFilter | null>(null);
  const [inspected, setInspected] = useState<DashboardInspectedItem | null>(null);
  const seqRef = useRef(0);
  const stopPollingRef = useRef<(() => void) | null>(null);
  const signalsRef = useRef<HTMLDivElement>(null);

  const handleAccessDenied = useCallback(() => {
    stopPollingRef.current?.();
    stopPollingRef.current = null;
    seqRef.current += 1;
    setOverview(null);
    setOps(null);
    setProjects([]);
    setJobs([]);
    setFindings([]);
    setOpsStatus(INITIAL_SLICE);
    setProjectsStatus(INITIAL_SLICE);
    setJobsStatus(INITIAL_SLICE);
    setFindingsStatus(INITIAL_SLICE);
    setInspected(null);
    setSliceFilter(null);
    setAccessDenied(true);
    setError("当前会话无权查看运行态势，已清除缓存数据并停止自动刷新。");
    setLoading(false);
  }, []);

  const loadSnapshot = useCallback(() => {
    const seq = ++seqRef.current;
    const isCurrent = () => seq === seqRef.current;
    let denied = false;
    let roundError: string | null = null;
    const track = <T,>(
      promise: Promise<T>,
      onValue: (value: T) => void,
      onStatus: React.Dispatch<React.SetStateAction<SliceStatus>>,
      optional = false,
    ): Promise<void> =>
      promise.then(
        (value) => {
          if (!isCurrent() || denied) return;
          setAccessDenied(false);
          onValue(value);
          onStatus({ loaded: true, error: null });
        },
        (reason: unknown) => {
          if (!isCurrent() || denied) return;
          if (isAccessDeniedError(reason)) {
            denied = true;
            handleAccessDenied();
            return;
          }
          const message = reason instanceof Error ? reason.message : String(reason);
          onStatus((prev) => ({ loaded: prev.loaded, error: message }));
          if (!optional) {
            roundError ??= message;
            setError(message);
          }
        },
      );

    const overviewTask = api.dashboardOverview().then(
      (value) => {
        if (!isCurrent() || denied) return;
        setAccessDenied(false);
        setOverview(value);
        setLoading(false);
      },
      (reason: unknown) => {
        if (!isCurrent() || denied) return;
        if (isAccessDeniedError(reason)) {
          denied = true;
          handleAccessDenied();
          return;
        }
        const message = reason instanceof Error ? reason.message : String(reason);
        roundError ??= message;
        setAccessDenied(false);
        setError(message);
        setLoading(false);
      },
    );

    // 5 个接口并发推进，各自独立就绪与报错；首屏只等 overview，避免非必要慢请求阻塞整页。
    // 任一必选请求失败时保留告警，直到整轮必选请求全部成功后再清除。
    return Promise.allSettled([
      overviewTask,
      track(api.dashboardOps(), setOps, setOpsStatus, true),
      track(api.projects(), setProjects, setProjectsStatus),
      track(api.jobs(), setJobs, setJobsStatus),
      track(api.findings(), setFindings, setFindingsStatus),
    ]).then((results) => {
      if (isCurrent() && !denied && !roundError) setError(null);
      return results;
    });
  }, [handleAccessDenied]);

  useEffect(() => {
    const stopPolling = startSequentialPolling(loadSnapshot, 5000);
    stopPollingRef.current = stopPolling;
    return () => {
      stopPollingRef.current?.();
      stopPollingRef.current = null;
      seqRef.current += 1;
    };
  }, [loadSnapshot]);

  // 诚实口径：保留全量待处理动作总数，不在数据源层提前截断；同时对照服务端全量聚合识别 200 条列表窗口外的更早待办。
  const allFocusItems = useMemo(() => projectDashboardActions({ jobs, findings }), [jobs, findings]);
  const humanFocusCount = useMemo(
    () => allFocusItems.filter((item) => item.kind === "human_decision").length,
    [allFocusItems],
  );
  const blockerFocusCount = useMemo(
    () => allFocusItems.filter((item) => item.kind === "platform_blocker" || item.kind === "unknown_effect").length,
    [allFocusItems],
  );
  const metrics = useMemo(
    () => (overview ? summarizeDashboardMetrics({ overview, ops, jobs, findings, loadedFocusCount: allFocusItems.length }) : null),
    [allFocusItems.length, findings, jobs, ops, overview],
  );

  const notableJobCount = useMemo(
    () => jobs.filter((job) => FAILURE.has(job.status) || ACTIVE.has(job.status)).length,
    [jobs],
  );
  const activeTab: DashboardSignalTab = userTab ?? defaultDashboardSignalTab({
    highRisk: metrics?.openHighRisk.count ?? 0,
    attention: allFocusItems.length + (metrics?.outsideWindowAttentionCount ?? 0),
    notableJobs: notableJobCount,
  });
  const effectiveSelectedKpi: DashboardKpiSelection = selectedKpi ?? activeTab;
  const emptyKind = overview ? dashboardEmptyKind(overview.totals) : "none";
  const freshClock = formatFreshClock(overview?.generated_at, overview?.calendar_timezone);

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

  const [pendingQueueFocusTab, setPendingQueueFocusTab] = useState<DashboardSignalTab | null>(null);

  useEffect(() => {
    if (!pendingQueueFocusTab) return;
    const activeTabButton = signalsRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    activeTabButton?.focus({ preventScroll: true });
    setPendingQueueFocusTab(null);
  }, [pendingQueueFocusTab, activeTab]);

  function scrollQueueIntoView() {
    const reducedMotion = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    signalsRef.current?.scrollIntoView?.({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "nearest",
    });
  }

  function handleSelectKpi(selection: DashboardKpiSelection, options?: { focusQueue?: boolean }) {
    setSelectedKpi(selection);
    const targetTab: DashboardSignalTab = selection === "failed_jobs" ? "jobs" : selection;
    if (selection === "failed_jobs") {
      setUserTab("jobs");
      setSliceFilter(
        (metrics?.throughput.failed ?? 0) > 0
          ? { group: "jobs", key: "failed", label: "异常" }
          : null,
      );
    } else {
      setUserTab(selection);
      setSliceFilter(null);
    }
    scrollQueueIntoView();
    if (options?.focusQueue) setPendingQueueFocusTab(targetTab);
  }

  function toggleSliceFilter(
    group: DashboardSliceFilter["group"],
    key: string,
    label: string,
    targetTab: DashboardSignalTab,
  ) {
    setUserTab(targetTab);
    setSelectedKpi(targetTab);
    setSliceFilter((current) => (
      current && current.group === group && current.key === key
        ? null
        : { group, key, label }
    ));
    scrollQueueIntoView();
  }

  const distributionGroups = useMemo<SegmentedDistributionGroup[]>(() => {
    if (!overview) return [];
    const items: SegmentedDistributionGroup[] = [];
    if (ops) {
      items.push({
        groupKey: "severity",
        title: "严重度",
        total: ops.totals.findings,
        slices: toSlices("severity", ops.findings.severity),
        activeSliceKey: sliceFilter?.group === "severity" ? sliceFilter.key : null,
        onSelectSlice: (slice: DashboardSlice) => toggleSliceFilter("severity", slice.key, slice.label, "high_risk"),
      });
    } else {
      items.push({
        groupKey: "tasks",
        title: "任务状态",
        total: overview.totals.tasks,
        slices: toSlices("tasks", overview.distributions.tasks),
      });
    }
    items.push({
      groupKey: "findings",
      title: "验证状态",
      total: overview.totals.findings,
      slices: toSlices("findings", ops?.findings.verify_status ?? overview.distributions.findings),
      activeSliceKey: sliceFilter?.group === "findings" ? sliceFilter.key : null,
      onSelectSlice: (slice: DashboardSlice) => toggleSliceFilter("findings", slice.key, slice.label, "high_risk"),
    });
    return items;
  }, [ops, overview, sliceFilter]);

  if (loading) return <PageSkeleton />;
  if (error && !overview) return (
    <div className="page-scroll flex items-center justify-center">
      <div className="surface-shell max-w-xl">
        <div className="surface-core p-7">
          <h1 className="mt-5 text-2xl font-medium text-[var(--text-strong)]">{accessDenied ? "无权查看运行态势" : "调度器暂时不可达"}</h1>
          <p className="mt-2 text-[13px] leading-6 text-[var(--text-muted)]">
            {accessDenied
              ? "当前账号或会话已失去查看权限，已清除历史数据并停止自动刷新。"
              : "请检查调度器服务和网络连接。连接恢复后会自动刷新。"}
          </p>
          <code className="theme-input-surface mt-5 block rounded-xl px-4 py-3 text-[11px] text-[var(--badge-failed)]">{error}</code>
        </div>
      </div>
    </div>
  );

  return (
    <div className="page-scroll overview-page ds-dashboard">
      <div className="ds-sb-wrap">
        <header className="ds-dash-header">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <h1>运行态势</h1>
          </div>
          <div className="ds-sb-head-actions">
            {overview && (
              <span
                className={`ds-sb-fresh-pill${error ? " is-error" : ""}`}
                title={`每 5 秒轮询 · 时区 ${overview.calendar_timezone}`}
              >
                <i className={`ds-sb-live-dot${error ? " is-error" : ""}`} aria-hidden="true" />
                <span>{error ? `刷新失败 · ${freshClock}` : `更新于 ${freshClock}`}</span>
              </span>
            )}
            <SectionLink to="/projects">管理项目</SectionLink>
            <Link to={newProjectHref()} className="no-underline">
              <ActionButton variant="primary" size="sm">新建项目</ActionButton>
            </Link>
          </div>
        </header>

        {error && (
          <div className="ds-sb-alert-bar is-error" role="alert">
            <span className="ds-sb-alert-l">
              <TriangleAlert size={15} trigger="none" className="shrink-0 text-[var(--badge-failed)]" />
              <span>刷新失败 · 保留 {freshClock} 数据</span>
            </span>
            <button type="button" className="ds-sb-inline-link" onClick={() => void loadSnapshot()}>
              立即重试
            </button>
          </div>
        )}

        {overview && (
          <>
            {emptyKind !== "none" && (
              <p className="theme-text-muted text-[13px] font-mono">
                项目 {overview.totals.projects} · 任务 {overview.totals.tasks} · 运行 {overview.totals.jobs} · 发现 {overview.totals.findings}
              </p>
            )}
            {emptyKind === "no_projects" && (
              <EmptyState
                title="还没有项目"
                hint="创建项目后，运行态势、风险发现与执行记录会显示在此页。"
                action={<Link to={newProjectHref()}><PrimaryButton>创建项目</PrimaryButton></Link>}
              />
            )}
            {emptyKind === "no_runs" && (
              <EmptyState
                title="还没有任务"
                hint="进入项目空间后可以发起第一项安全审计任务。"
                action={<SectionLink to="/projects">前往项目</SectionLink>}
              />
            )}

            {/* 第一层（1440×900 首屏）：4 张刻度指标卡 + 24 次运行状态条 */}
            {emptyKind === "none" && metrics && (
              <section className="ds-sb-monitor-core" aria-label="运行态势核心监控">
                <DashboardKpiGrid
                  overview={overview}
                  ops={ops}
                  metrics={metrics}
                  humanFocusCount={humanFocusCount}
                  blockerFocusCount={blockerFocusCount}
                  loadedFocusCount={allFocusItems.length}
                  selectedKpi={effectiveSelectedKpi}
                  onSelectKpi={handleSelectKpi}
                  jobsLoading={!jobsStatus.loaded && !jobsStatus.error}
                  findingsLoading={!findingsStatus.loaded && !findingsStatus.error}
                  opsLoading={!opsStatus.loaded && !opsStatus.error}
                  jobsError={jobsStatus.loaded ? null : jobsStatus.error}
                  findingsError={findingsStatus.loaded ? null : findingsStatus.error}
                />
                {((overview.totals.below_threshold_findings ?? 0) > 0
                  || (overview.totals.excluded_or_archived_findings ?? 0) > 0) && (
                  <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-[var(--text-muted)]" aria-label="次级发现入口">
                    {(overview.totals.below_threshold_findings ?? 0) > 0 && (
                      <Link
                        to="/findings?view=below_threshold"
                        className="tabular-nums hover:text-[var(--text-strong)] hover:underline"
                      >
                        低于门槛的原语 {overview.totals.below_threshold_findings}
                      </Link>
                    )}
                    {(overview.totals.excluded_or_archived_findings ?? 0) > 0 && (
                      <Link
                        to="/findings?view=excluded"
                        className="tabular-nums hover:text-[var(--text-strong)] hover:underline"
                      >
                        已驳回 / 归档 / 误报 {overview.totals.excluded_or_archived_findings}
                      </Link>
                    )}
                  </div>
                )}
                <DashboardUptimeStrip
                  jobs={jobs}
                  freshClock={freshClock}
                  selectedJobId={inspected?.kind === "job" ? inspected.item.id : null}
                  onSelectJob={(job) => setInspected({ kind: "job", item: job })}
                  loading={!jobsStatus.loaded && !jobsStatus.error}
                  error={jobsStatus.loaded ? null : jobsStatus.error}
                  onRetry={() => void loadSnapshot()}
                />
              </section>
            )}

            {/* 首屏承接：优先待处理与关键队列 */}
            {emptyKind !== "no_projects" && metrics && (
              <div ref={signalsRef}>
                <DashboardKeySignals
                  activeTab={activeTab}
                  onSelectTab={(tab) => {
                    setUserTab(tab);
                    setSelectedKpi(tab);
                    setSliceFilter(null);
                  }}
                  sliceFilter={sliceFilter}
                  onClearSliceFilter={() => setSliceFilter(null)}
                  ops={ops}
                  windowSummary={metrics}
                  findings={findings}
                  jobs={jobs}
                  focusItems={allFocusItems}
                  projects={unifiedProjects}
                  recentActivity={overview.recent_activity}
                  inspected={inspected}
                  onInspect={setInspected}
                  queuesLoading={{
                    jobs: !jobsStatus.loaded && !jobsStatus.error,
                    findings: !findingsStatus.loaded && !findingsStatus.error,
                    projects: !projectsStatus.loaded && !projectsStatus.error,
                  }}
                  queuesError={{
                    jobs: jobsStatus.loaded ? null : jobsStatus.error,
                    findings: findingsStatus.loaded ? null : findingsStatus.error,
                    projects: projectsStatus.loaded ? null : projectsStatus.error,
                  }}
                  onRetry={() => void loadSnapshot()}
                />
              </div>
            )}

            {/* 第二层：近 7 日趋势 + 分段占比分布 + 角色执行排行 */}
            {emptyKind === "none" && metrics && (
              <section className="ds-sb-analytics-grid" aria-label="趋势与结构分析">
                <TrendChart days={overview.trend_7d} periods={overview.periods} />
                <div className="ds-sb-analytics-side">
                  <DistributionBreakdownCard
                    title={ops ? "发现结构" : "状态分布"}
                    subtitle={
                      ops?.findings.coverage
                        ? `覆盖 ${ops.findings.coverage.projects_with_findings}/${ops.findings.coverage.projects} 项目`
                        : `共 ${overview.totals.findings} 发现`
                    }
                    groups={distributionGroups}
                  />
                  <RoleExecutionLeaderboard
                    roles={ops?.jobs.by_role ?? []}
                    totalFinished={metrics.throughput.finished}
                    activeRoleKey={sliceFilter?.group === "role" ? sliceFilter.key : null}
                    onSelectRole={(roleKey) => toggleSliceFilter("role", roleKey, roleKey, "jobs")}
                    fallbackSlices={toSlices("jobs", overview.distributions.jobs)}
                    fallbackTitle="运行状态分布"
                    fallbackTotal={overview.totals.jobs}
                    activeFallbackKey={sliceFilter?.group === "jobs" ? sliceFilter.key : null}
                    onSelectFallback={(slice) => toggleSliceFilter("jobs", slice.key, slice.label, "jobs")}
                  />
                </div>
              </section>
            )}

            {/* 全局 Skill 态势概览（第二层分析区，下钻至 /agents?tab=observability） */}
            {emptyKind === "none" && <DashboardSkillSummaryCard />}

            {/* 底部资源与消耗明细：复用 UsageLedgerBoard 自带收起能力 */}
            {emptyKind === "none" && <UsageLedgerBoard scope="global" />}
          </>
        )}
      </div>

      {/* 第三层：就地速览抽屉（保持既有运行详情与异常块，不改后端契约） */}
      <DashboardSignalDrawer inspected={inspected} onClose={() => setInspected(null)} />
    </div>
  );
}
