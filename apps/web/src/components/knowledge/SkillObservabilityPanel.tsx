import { ArrowLeft, ChevronDown, RotateCw, Search } from "kubai-icons-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  projectKnowledgeApi,
  SkillObservabilityHttpError,
  type GlobalSkillObservabilitySummary,
  type SkillObservabilityDetailsSummary,
  type SkillObservabilityQuery,
  type SkillObservabilitySkillItem,
  type SkillObservabilitySummary,
  type SkillOptimizationSignal,
  type SkillSourceKind,
} from "../../ProjectKnowledgeApi";
import {
  ATTENTION_SIGNALS,
  deriveFunnel,
  formatCountOrUnknown,
  formatPct,
  formatRate,
  formatShortTime,
  isLowSample,
  platformOpLabel,
  resolveCohortStats,
  SIGNAL_META,
  sinceIsoForWindow,
  skillDisplayName,
  SOURCE_KIND_META,
  TIME_WINDOW_OPTIONS,
  type TimeWindowKey,
} from "./skill-observability-format";
import { SkillObservabilityMultiProjectSection } from "./SkillObservabilityMultiProjectSection";

export { JobSkillObservabilitySection, toolDisplayName } from "./JobSkillObservabilitySection";

type StatusFilter = "all" | "attention" | "used" | "unused";
type SourceFilter = "all" | SkillSourceKind;
type PanelSummary = SkillObservabilitySummary | GlobalSkillObservabilitySummary;

function isGlobalSummary(data: PanelSummary): data is GlobalSkillObservabilitySummary {
  return "scope" in data && data.scope === "global";
}

function formatReadability(value: boolean | "unknown"): string {
  if (value === true) return "实时可读";
  if (value === false) return "不可读";
  return "可读性未知";
}

function normalizeInitialStatus(
  signal: SkillOptimizationSignal | "all" | "attention" | undefined,
): StatusFilter {
  if (!signal || signal === "all") return "all";
  if (signal === "attention" || ATTENTION_SIGNALS.has(signal)) return "attention";
  if (signal === "unused_in_catalog") return "unused";
  return "all";
}

const SKILL_BATCH_SIZE = 25;

export function SkillObservabilityPanel({
  projectId,
  projectName,
  onSelectProject,
  initialSignalFilter,
  refreshKey,
  loadFn,
  loadGlobalFn,
  loadDetailsFn,
}: {
  projectId: string | null;
  projectName?: string | null;
  onSelectProject?: (projectId: string | null) => void;
  initialSignalFilter?: SkillOptimizationSignal | "all" | "attention";
  refreshKey?: number;
  loadFn?: (
    projectId: string,
    query: SkillObservabilityQuery,
    signal: AbortSignal,
  ) => Promise<SkillObservabilitySummary>;
  loadGlobalFn?: (
    query: SkillObservabilityQuery,
    signal: AbortSignal,
  ) => Promise<GlobalSkillObservabilitySummary>;
  loadDetailsFn?: (
    projectId: string | null,
    query: SkillObservabilityQuery,
    signal: AbortSignal,
  ) => Promise<SkillObservabilityDetailsSummary>;
}) {
  const [timeWindow, setTimeWindow] = useState<TimeWindowKey>("30d");
  const [data, setData] = useState<PanelSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsData, setDetailsData] = useState<SkillObservabilityDetailsSummary | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState(false);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() => normalizeInitialStatus(initialSignalFilter));
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [visibleSkillCount, setVisibleSkillCount] = useState(SKILL_BATCH_SIZE);
  const [expandedSelector, setExpandedSelector] = useState<string | null>(null);
  const seqRef = useRef(0);
  const dataSeqRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const detailsSeqRef = useRef(0);
  const autoDetailsAttemptedSeqRef = useRef<number | null>(null);
  const detailsAbortRef = useRef<AbortController | null>(null);
  const activeQueryRef = useRef<SkillObservabilityQuery>({});

  useEffect(() => {
    setStatusFilter(normalizeInitialStatus(initialSignalFilter));
  }, [initialSignalFilter]);

  useEffect(() => {
    setVisibleSkillCount(SKILL_BATCH_SIZE);
    setExpandedSelector(null);
  }, [projectId, timeWindow, statusFilter, sourceFilter, query]);

  const resetDetails = useCallback(() => {
    detailsAbortRef.current?.abort();
    detailsSeqRef.current += 1;
    autoDetailsAttemptedSeqRef.current = null;
    setDetailsOpen(false);
    setDetailsData(null);
    setDetailsLoading(false);
    setDetailsError(false);
  }, []);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    // 同帧清空旧范围数据，杜绝切换项目或刷新时闪现旧值。
    dataSeqRef.current = null;
    setData(null);
    resetDetails();
    setLoading(true);
    setForbidden(false);
    setUnavailable(false);
    const params: SkillObservabilityQuery = { section: "core" };
    const since = sinceIsoForWindow(timeWindow);
    if (since) params.since = since;
    activeQueryRef.current = since ? { since } : {};
    try {
      const next = projectId
        ? await (loadFn ?? projectKnowledgeApi.skillObservability)(projectId, params, controller.signal)
        : await (loadGlobalFn ?? projectKnowledgeApi.globalSkillObservability)(params, controller.signal);
      if (seq !== seqRef.current || controller.signal.aborted) return;
      if (projectId && (!("project_id" in next) || next.project_id !== projectId)) {
        dataSeqRef.current = null;
        setData(null);
        setUnavailable(true);
        return;
      }
      if (!projectId && !isGlobalSummary(next)) {
        dataSeqRef.current = null;
        setData(null);
        setUnavailable(true);
        return;
      }
      dataSeqRef.current = seq;
      setData(next);
    } catch (error) {
      if (seq !== seqRef.current || controller.signal.aborted) return;
      // 401/403 立即清空旧统计状态；503 展示未知且绝不回填 0。
      if (error instanceof SkillObservabilityHttpError && (error.status === 401 || error.status === 403)) {
        dataSeqRef.current = null;
        setData(null);
        setForbidden(true);
      } else {
        dataSeqRef.current = null;
        setData(null);
        setUnavailable(true);
      }
    } finally {
      if (seq === seqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [projectId, timeWindow, loadFn, loadGlobalFn, resetDetails]);

  const loadDetails = useCallback(async () => {
    detailsAbortRef.current?.abort();
    const controller = new AbortController();
    detailsAbortRef.current = controller;
    const seq = ++detailsSeqRef.current;
    setDetailsLoading(true);
    setDetailsError(false);
    const params: SkillObservabilityQuery = { ...activeQueryRef.current, section: "details" };
    try {
      const fetcher = loadDetailsFn
        ? (pid: string | null, q: SkillObservabilityQuery, sig: AbortSignal) => loadDetailsFn(pid, q, sig)
        : (pid: string | null, q: SkillObservabilityQuery, sig: AbortSignal) =>
          pid
            ? projectKnowledgeApi.skillObservabilityDetails(pid, q, sig)
            : projectKnowledgeApi.globalSkillObservabilityDetails(q, sig);
      const next = await fetcher(projectId, params, controller.signal);
      if (seq !== detailsSeqRef.current || controller.signal.aborted) return;
      if (projectId && next.project_id && next.project_id !== projectId) {
        setDetailsError(true);
        return;
      }
      setDetailsData(next);
    } catch (error) {
      if (seq !== detailsSeqRef.current || controller.signal.aborted) return;
      if (error instanceof SkillObservabilityHttpError && (error.status === 401 || error.status === 403)) {
        dataSeqRef.current = null;
        setData(null);
        setDetailsData(null);
        setDetailsOpen(false);
        setForbidden(true);
        return;
      }
      setDetailsError(true);
    } finally {
      if (seq === detailsSeqRef.current && !controller.signal.aborted) {
        setDetailsLoading(false);
      }
    }
  }, [projectId, loadDetailsFn]);

  useEffect(() => {
    void load();
    return () => {
      abortRef.current?.abort();
      detailsAbortRef.current?.abort();
    };
  }, [load, refreshKey]);

  const detailsAlreadyLoaded = Boolean(
    data && (data.loaded_sections?.platform_api === true || data.loaded_sections === undefined),
  );
  const detailsReady = detailsAlreadyLoaded || detailsData !== null;

  useEffect(() => {
    if (
      detailsOpen &&
      data &&
      dataSeqRef.current === seqRef.current &&
      autoDetailsAttemptedSeqRef.current !== seqRef.current &&
      !detailsAlreadyLoaded &&
      !detailsData &&
      !detailsLoading &&
      !detailsError
    ) {
      autoDetailsAttemptedSeqRef.current = seqRef.current;
      void loadDetails();
    }
  }, [detailsOpen, data, detailsAlreadyLoaded, detailsData, detailsLoading, detailsError, loadDetails]);

  const handleToggleDetails = useCallback(() => {
    const next = !detailsOpen;
    if (next && detailsError) {
      autoDetailsAttemptedSeqRef.current = null;
      setDetailsError(false);
    }
    setDetailsOpen(next);
  }, [detailsOpen, detailsError]);

  const skillItems = useMemo<SkillObservabilitySkillItem[]>(() => data?.skill_items ?? [], [data]);
  const apiSummary = useMemo(
    () => detailsData?.platform_api_summary ?? data?.platform_api_summary ?? [],
    [detailsData, data],
  );
  const mergedNotes = useMemo(() => {
    const base = data?.data_notes ?? [];
    const extra = detailsData?.data_notes ?? [];
    return extra.length > 0 ? Array.from(new Set([...base, ...extra])) : base;
  }, [data, detailsData]);
  const isGlobal = Boolean(data && isGlobalSummary(data));

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skillItems.filter((item) => {
      if (sourceFilter !== "all" && item.source_kind !== sourceFilter) return false;
      if (statusFilter === "attention" && !ATTENTION_SIGNALS.has(item.optimization_signal)) return false;
      if (statusFilter === "used" && item.pull_count <= 0) return false;
      if (statusFilter === "unused" && item.optimization_signal !== "unused_in_catalog") return false;
      if (q) {
        const hay = `${skillDisplayName(item)} ${item.selector} ${item.source_name ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [skillItems, sourceFilter, statusFilter, query]);

  const unusedCount = useMemo(
    () => skillItems.filter((i) => i.optimization_signal === "unused_in_catalog").length,
    [skillItems],
  );
  const attentionCount = useMemo(
    () => skillItems.filter((i) => ATTENTION_SIGNALS.has(i.optimization_signal)).length,
    [skillItems],
  );

  const funnel = useMemo(() => (data ? deriveFunnel(data) : null), [data]);
  const cohort = data ? resolveCohortStats(data.job_counts) : null;
  const pullRateLow = isLowSample(cohort?.total);
  const feedbackLow = isLowSample(funnel?.pulled_jobs ?? 0);

  return (
    <section
      className="so-panel"
      aria-label={projectId ? "Skill 使用概览" : "全局 Skill 使用观测"}
    >
      <div className="so-head">
        <div className="so-head-left">
          {projectId && onSelectProject && (
            <button
              type="button"
              className="so-back-btn"
              onClick={() => onSelectProject(null)}
            >
              <ArrowLeft size={13} trigger="none" />
              <span>全部项目</span>
            </button>
          )}
          <h3 className="so-title">
            {projectId ? (projectName ? `${projectName}` : "Skill 使用概览") : "全局 Skill 使用观测"}
          </h3>
          {data && (
            <span className="so-count-pill tabular-nums">
              {data.catalog_scope.external_source_count} 源 / {data.catalog_scope.external_module_count} 条
            </span>
          )}
          {data && (
            <span className="so-time tabular-nums">
              {formatShortTime(data.sampling_snapshot_at)}
            </span>
          )}
        </div>
        <div className="so-head-actions">
          <div className="so-seg" role="group" aria-label="时间范围">
            {TIME_WINDOW_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                className={`so-seg-btn${timeWindow === opt.key ? " is-active" : ""}`}
                aria-pressed={timeWindow === opt.key}
                onClick={() => setTimeWindow(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="so-refresh-btn"
            onClick={() => void load()}
            disabled={loading}
          >
            <RotateCw size={13} trigger="none" className={loading ? "animate-spin" : undefined} />
            <span>刷新统计</span>
          </button>
        </div>
      </div>

      {forbidden && (
        <div className="so-state is-error" role="alert">
          无权查看{projectId ? "项目" : "全局"}技能统计
        </div>
      )}
      {unavailable && (
        <div className="so-state" role="status">
          统计暂不可用（未知）
        </div>
      )}

      {!forbidden && !unavailable && loading && !data && (
        <div className="so-body">
          <div className="so-state" role="status">
            正在加载技能观测统计…
          </div>
          <div className="so-funnel" role="region" aria-label="任务口径生效漏斗" aria-busy="true">
            {["可调用任务", "目录发现", "已拉取任务", "反馈落地"].map((label) => (
              <div key={label} className="so-funnel-step">
                <span className="so-funnel-label">{label}</span>
                <span className="so-funnel-value tabular-nums">—</span>
                <span className="so-funnel-sub">加载中</span>
              </div>
            ))}
          </div>
          <div className="so-details-disclosure">
            <button
              type="button"
              className="so-details-toggle"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((prev) => !prev)}
            >
              <span>平台接口与统计明细</span>
              <ChevronDown size={13} trigger="none" className={detailsOpen ? "rotate-180" : undefined} />
            </button>
            {detailsOpen && (
              <div className="so-details-body">
                <div className="so-state" role="status">核心统计就绪后自动展示明细</div>
              </div>
            )}
          </div>
        </div>
      )}

      {!forbidden && !unavailable && data && funnel && (
        <div className="so-body">
          {/* 1. 统一任务口径 4 步漏斗 */}
          <div className="so-funnel" role="region" aria-label="任务口径生效漏斗">
            <div className="so-funnel-step">
              <span className="so-funnel-label">可调用任务</span>
              <span className="so-funnel-value tabular-nums">{cohort?.total ?? "未知"}</span>
              <span className="so-funnel-sub tabular-nums">
                授权 {data.job_counts.authorized_jobs} · 总任务 {data.job_counts.total_jobs}
              </span>
            </div>
            <div className="so-funnel-step">
              <span className="so-funnel-label">目录发现</span>
              <span className="so-funnel-value tabular-nums">
                {funnel.discovered_jobs === null ? "—" : funnel.discovered_jobs}
              </span>
              <span className="so-funnel-sub tabular-nums">
                搜索 {funnel.searched_jobs === null ? "—" : funnel.searched_jobs} · 浏览{" "}
                {funnel.browsed_jobs === null ? "—" : funnel.browsed_jobs}
              </span>
            </div>
            <div className="so-funnel-step">
              <span className="so-funnel-label">已拉取任务</span>
              <div className="so-funnel-val-row">
                <span className="so-funnel-value tabular-nums">
                  {cohort ? `${cohort.pulled} / ${cohort.total}` : "未知"}
                </span>
                <span className={`so-funnel-pct tabular-nums${pullRateLow ? " is-muted" : ""}`}>
                  {formatPct(cohort?.rate)}
                </span>
              </div>
              <span className="so-funnel-sub tabular-nums">
                记录 {data.usage_counts.business_skill_dedup_records} 条
                {cohort && cohort.outside > 0 ? ` · 含组外 ${cohort.outside} 个任务` : ""}
              </span>
            </div>
            <div className="so-funnel-step">
              <span className="so-funnel-label">反馈落地</span>
              <div className="so-funnel-val-row">
                <span className="so-funnel-value tabular-nums">
                  {funnel.adopted_jobs}
                </span>
                <span className={`so-funnel-pct tabular-nums${feedbackLow ? " is-muted" : ""}`}>
                  {formatRate(funnel.adopted_jobs, funnel.pulled_jobs)}
                </span>
              </div>
              <span className="so-funnel-sub tabular-nums">
                已记录反馈 {data.usage_counts.business_skill_feedback_recorded} · 待反馈{" "}
                {data.usage_counts.business_skill_feedback_unknown}
              </span>
            </div>
          </div>

          {/* 2. 全局多项目分布条与 Top 5 重点关注项目 */}
          {isGlobalSummary(data) && (
            <SkillObservabilityMultiProjectSection
              totalProjects={data.project_scope_summary.total_projects}
              activeProjects={data.project_scope_summary.active_projects}
              pulledProjects={data.project_scope_summary.pulled_projects}
              buckets={data.project_scope_summary.pull_rate_buckets}
              projects={data.project_summaries}
              onSelectProject={onSelectProject ? (pid) => onSelectProject(pid) : undefined}
            />
          )}

          {/* 3. 全量目录 Skill 生效表 */}
          <section className="so-section" aria-label="Skill 生效清单">
            <div className="so-section-head">
              <div className="so-section-title">
                <span>Skill 生效清单</span>
                <span className="so-count-pill tabular-nums">{skillItems.length} 项</span>
                {attentionCount > 0 && (
                  <span className="so-count-pill is-warn tabular-nums">需关注 {attentionCount}</span>
                )}
                {unusedCount > 0 && (
                  <span className="so-count-pill tabular-nums">未启用 {unusedCount}</span>
                )}
              </div>
              <div className="so-toolbar">
                <div className="so-seg" role="group" aria-label="状态筛选">
                  {([
                    ["all", "全部"],
                    ["attention", "需关注"],
                    ["used", "已使用"],
                    ["unused", "未启用"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`so-seg-btn${statusFilter === key ? " is-active" : ""}`}
                      aria-pressed={statusFilter === key}
                      onClick={() => setStatusFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="so-seg" role="group" aria-label="来源筛选">
                  {([
                    ["all", "全部来源"],
                    ["builtin", "内置"],
                    ["external", "外部"],
                    ["project", "项目"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`so-seg-btn${sourceFilter === key ? " is-active" : ""}`}
                      aria-pressed={sourceFilter === key}
                      onClick={() => setSourceFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <label className="so-search">
                  <Search size={13} trigger="none" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索名称或标识"
                    aria-label="搜索 Skill"
                  />
                </label>
              </div>
            </div>

            {filteredSkills.length === 0 ? (
              <div className="so-empty">
                {skillItems.length === 0 ? "当前范围暂无 Skill 记录" : "当前筛选下无匹配 Skill"}
              </div>
            ) : (
              <>
              <div className="so-table-wrap">
                <table className="so-table">
                  <thead>
                    <tr>
                      <th>Skill</th>
                      <th className="is-num">搜索命中</th>
                      <th className="is-num">已拉取</th>
                      {isGlobal && <th className="is-num">覆盖项目</th>}
                      <th className="is-num">反馈</th>
                      <th className="is-num">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSkills.slice(0, visibleSkillCount).map((item) => {
                      const sig = SIGNAL_META[item.optimization_signal];
                      const src = SOURCE_KIND_META[item.source_kind];
                      const expanded = expandedSelector === item.selector;
                      const colSpan = isGlobal ? 6 : 5;
                      return (
                        <Fragment key={item.selector}>
                          <tr
                            className={`so-skill-row${expanded ? " is-expanded" : ""}`}
                            onClick={() =>
                              setExpandedSelector((prev) => (prev === item.selector ? null : item.selector))
                            }
                          >
                            <td>
                              <div className="so-skill-cell">
                                <span className="so-skill-title">{skillDisplayName(item)}</span>
                                <span className={`so-src-tag ${src.className}`}>{src.label}</span>
                              </div>
                            </td>
                            <td className="is-num tabular-nums">
                              {item.search_hit_count === null ? "—" : item.search_hit_count}
                            </td>
                            <td className="is-num tabular-nums">
                              {item.pull_count}
                              <span className="so-inline-muted">({item.pulled_jobs} 任务)</span>
                            </td>
                            {isGlobal && (
                              <td className="is-num tabular-nums">
                                {item.project_coverage_count ?? 0}
                              </td>
                            )}
                            <td className="is-num tabular-nums">
                              {item.feedback_recorded_count > 0 ? (
                                <span>
                                  {item.adopted_count} / {item.feedback_recorded_count}
                                  {item.feedback_unhelpful_count > 0 && (
                                    <span className="so-inline-warn">
                                      无用 {item.feedback_unhelpful_count}
                                    </span>
                                  )}
                                </span>
                              ) : (
                                <span className="so-inline-muted">—</span>
                              )}
                            </td>
                            <td className="is-num">
                              <span className={`so-signal is-${sig.tone}`}>{sig.label}</span>
                            </td>
                          </tr>
                          {expanded && (
                            <tr className="so-detail-row">
                              <td colSpan={colSpan}>
                                <div className="so-row-detail tabular-nums">
                                  <span>
                                    标识：<code className="so-skill-name">{item.selector}</code>
                                  </span>
                                  {item.source_name && <span>来源：{item.source_name}</span>}
                                  <span>
                                    目录浏览：{item.browse_hit_count === null || item.browse_hit_count === undefined ? "—" : item.browse_hit_count}
                                  </span>
                                  <span>去重记录：{item.dedup_pull_count ?? item.pull_count}</span>
                                  <span>待反馈：{item.feedback_unrated_count ?? Math.max(0, item.pull_count - item.feedback_recorded_count)}</span>
                                  {item.searched_not_pulled_count !== null && (
                                    <span>搜中未拉：{item.searched_not_pulled_count}</span>
                                  )}
                                  {item.pull_denied_count + item.pull_failed_count > 0 && (
                                    <span className="is-danger">
                                      拒读 {item.pull_denied_count} / 失败 {item.pull_failed_count}
                                    </span>
                                  )}
                                  <span>最近使用：{formatShortTime(item.last_used_at)}</span>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {filteredSkills.length > visibleSkillCount && (
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <button
                    type="button"
                    className="so-refresh-btn"
                    onClick={() => setVisibleSkillCount((prev) => prev + SKILL_BATCH_SIZE)}
                  >
                    显示更多（已显示 {Math.min(visibleSkillCount, filteredSkills.length)} / {filteredSkills.length} 项）
                  </button>
                  <button
                    type="button"
                    className="so-refresh-btn"
                    onClick={() => setVisibleSkillCount(filteredSkills.length)}
                  >
                    展开全部
                  </button>
                </div>
              )}
              </>
            )}
          </section>

          {/* 4. 底层平台接口、目录范围、归档覆盖与口径说明（默认折叠，展开按需加载 section=details） */}
          <div className="so-details-disclosure">
            <button
              type="button"
              className="so-details-toggle"
              aria-expanded={detailsOpen}
              onClick={handleToggleDetails}
            >
              <span>平台接口与统计明细</span>
              <ChevronDown size={13} trigger="none" className={detailsOpen ? "rotate-180" : undefined} />
            </button>
            {detailsOpen && (
              <div className="so-details-body">
                <div className="so-meta-grid tabular-nums">
                  <div>
                    <span className="so-metric-label">目录范围</span>
                    <div className="so-meta-val">
                      项目 {data.catalog_scope.project_skill_count} · {formatReadability(data.catalog_scope.live_readable)}
                    </div>
                  </div>
                  <div>
                    <span className="so-metric-label">归档覆盖率</span>
                    <div className="so-meta-val">
                      {data.job_counts.archive_covered_jobs} / {data.job_counts.total_jobs}（
                      {formatPct(data.job_counts.archive_coverage_rate)}）· 缺归档{" "}
                      {data.job_counts.archive_missing_jobs}
                    </div>
                  </div>
                  <div>
                    <span className="so-metric-label">异常与证据</span>
                    <div className="so-meta-val">
                      无匹配 {formatCountOrUnknown(data.stage_breakdown.query_no_match_jobs)} · 拒读{" "}
                      {formatCountOrUnknown(data.stage_breakdown.pull_denied_jobs)} · 失败{" "}
                      {formatCountOrUnknown(data.stage_breakdown.pull_failed_jobs)} · 证据不足{" "}
                      {data.stage_breakdown.evidence_insufficient_jobs}
                    </div>
                  </div>
                  <div>
                    <span className="so-metric-label">记忆 / 内置说明</span>
                    <div className="so-meta-val">
                      {data.usage_counts.project_memory_records} /{" "}
                      {formatCountOrUnknown(data.usage_counts.builtin_instruction_reads)}
                    </div>
                  </div>
                </div>

                {!detailsAlreadyLoaded && detailsLoading && (
                  <div className="so-state" role="status">正在加载平台接口明细…</div>
                )}

                {!detailsAlreadyLoaded && !detailsLoading && detailsError && (
                  <div className="flex flex-wrap items-center justify-between gap-2 so-state" role="status">
                    <span>平台接口明细暂不可用（未知）</span>
                    <button type="button" className="so-refresh-btn" onClick={() => void loadDetails()}>
                      重试明细
                    </button>
                  </div>
                )}

                {detailsReady && !detailsLoading && !detailsError && apiSummary.length === 0 && (
                  <div className="so-empty">当前范围暂无平台接口调用记录</div>
                )}

                {apiSummary.length > 0 && (
                  <div className="so-table-wrap">
                    <table className="so-table">
                      <thead>
                        <tr>
                          <th>能力</th>
                          <th className="is-num">调用</th>
                          <th className="is-num">成功</th>
                          <th className="is-num">拒读/异常</th>
                          <th className="is-num">均耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {apiSummary.map((row) => (
                          <tr key={row.operation}>
                            <td title={row.operation}>{platformOpLabel(row.operation)}</td>
                            <td className="is-num tabular-nums">{row.total_calls}</td>
                            <td className="is-num tabular-nums">{row.ok_calls}</td>
                            <td className="is-num tabular-nums">
                              {row.denied_calls + row.error_calls}
                            </td>
                            <td className="is-num tabular-nums">
                              {row.avg_duration_ms === null ? "—" : `${row.avg_duration_ms}ms`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {mergedNotes.length > 0 && (
                  <details className="so-notes-details">
                    <summary>统计口径</summary>
                    <ul>
                      {mergedNotes.map((note, idx) => (
                        <li key={idx}>{note}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
