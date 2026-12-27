import {
  ChartBar,
  Clock,
  Library,
  Lock,
  RotateCw,
  Search,
  Terminal,
  TriangleAlert,
} from "kubai-icons-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  SkillObservabilityHttpError,
  projectKnowledgeApi,
  type PlatformApiOperationSummary,
  type SkillObservabilityCountOrUnknown,
  type SkillObservabilityQuery,
  type SkillObservabilityReadability,
  type SkillObservabilitySkillItem,
  type SkillObservabilitySummary,
  type SkillOptimizationSignal,
} from "../../ProjectKnowledgeApi";
import { toolDisplayName } from "./JobSkillObservabilitySection";

export { JobSkillObservabilitySection } from "./JobSkillObservabilitySection";

export type SkillObservabilityLoadState =
  | { kind: "idle" | "loading" }
  | { kind: "ready"; requestKey: string; projectId: string; data: SkillObservabilitySummary }
  | { kind: "forbidden"; requestKey: string; message: string }
  | { kind: "unavailable"; requestKey: string; message: string };

function formatReadability(value: SkillObservabilityReadability): string {
  if (value === true) return "可读";
  if (value === false) return "不可读";
  return "未知";
}

function formatCountOrUnknown(value: SkillObservabilityCountOrUnknown): string {
  return value === "unknown" ? "未知" : String(value);
}

function formatSnapshotTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatPercent(rate: number | null): string | null {
  if (rate === null || !Number.isFinite(rate)) return null;
  const pct = rate * 100;
  if (pct === 0) return "0%";
  if (pct < 0.1) return `${pct.toFixed(2)}%`;
  return `${pct.toFixed(1)}%`;
}

function isValidNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 观察组占比分子严格 fail-closed 校验：
 * 缺失/非整数/越界时直接展示「未知」且隐藏组内外拆分，绝不沿用旧 observed_group_pull_rate。
 */
function resolveCohortStats(jobCounts: SkillObservabilitySummary["job_counts"]): {
  valid: boolean;
  valueText: string;
  rate: number | null;
  pctText: string | null;
  splitHint: string | undefined;
  outOfCohortHint: string | undefined;
} {
  const cohortPulled = jobCounts.observed_group_pulled_jobs;
  const cohortTotal = jobCounts.observed_group_jobs;
  const totalPulled = jobCounts.business_skill_pulled_jobs;
  const validCounts =
    isValidNonNegativeInt(cohortPulled) &&
    isValidNonNegativeInt(cohortTotal) &&
    isValidNonNegativeInt(totalPulled) &&
    cohortPulled <= totalPulled &&
    cohortPulled <= cohortTotal;
  if (!validCounts) {
    return {
      valid: false,
      valueText: "未知",
      rate: null,
      pctText: null,
      splitHint: undefined,
      outOfCohortHint: undefined,
    };
  }
  const rate = cohortTotal > 0 ? cohortPulled / cohortTotal : null;
  const outCount = totalPulled - cohortPulled;
  return {
    valid: true,
    valueText: `${cohortPulled} / ${cohortTotal}`,
    rate,
    pctText: formatPercent(rate),
    splitHint: outCount > 0 ? `组内 ${cohortPulled} / 组外 ${outCount}` : undefined,
    outOfCohortHint: outCount > 0 ? `含组外 ${outCount} 次` : undefined,
  };
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

const SIGNAL_META: Record<
  SkillOptimizationSignal,
  { label: string; tip: string; tone: "danger" | "warn" | "ok" | "muted"; needsAction: boolean }
> = {
  pull_errors: { label: "拉取异常", tip: "检查源可用性或权限", tone: "danger", needsAction: true },
  unhelpful_feedback: { label: "反馈无用", tip: "精炼内容与适用边界", tone: "warn", needsAction: true },
  high_drop_off: { label: "高流失", tip: "搜中未用，优化标题/描述", tone: "warn", needsAction: true },
  healthy: { label: "使用健康", tip: "转化稳定", tone: "ok", needsAction: false },
  unused_in_catalog: { label: "暂未命中", tip: "尚未被检索命中", tone: "muted", needsAction: false },
};

function DetailItem({ label, value, hint, unknown = false }: {
  label: string;
  value: string;
  hint?: string;
  unknown?: boolean;
}) {
  return (
    <div className="so-detail-item">
      <div className="so-detail-label">{label}</div>
      <div className={`so-detail-value${unknown ? " is-unknown" : ""}`}>{value}</div>
      {hint && <div className="so-metric-hint">{hint}</div>}
    </div>
  );
}

export interface SkillObservabilityPanelProps {
  projectId: string;
  query?: SkillObservabilityQuery;
  refreshKey?: number;
  /** 仅用于测试或外层预注入，默认通过只读 API 加载。 */
  loadFn?: (projectId: string, query: SkillObservabilityQuery, signal: AbortSignal) => Promise<SkillObservabilitySummary>;
}

/**
 * 项目级 Skill 使用与平台 API 观测面板（用于 Agent 工作台「使用观测」视图）：
 * - 突出「实际使用、搜中未用、转化率、优化建议与平台 API 调用分布」；
 * - 401/403 立即清空旧状态，绝不保留失权数据；
 * - 5xx/网络错误显式展示未知，绝不回填 0。
 */
export function SkillObservabilityPanel({
  projectId,
  query,
  refreshKey = 0,
  loadFn = projectKnowledgeApi.skillObservability,
}: SkillObservabilityPanelProps) {
  const [state, setState] = useState<SkillObservabilityLoadState>({ kind: "loading" });
  const [localRefresh, setLocalRefresh] = useState(0);
  const [skillQuery, setSkillQuery] = useState("");
  const [onlyNeedsAction, setOnlyNeedsAction] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const since = query?.since;
  const until = query?.until;
  const version = query?.version;
  const jobType = query?.job_type;
  const requestKey = `${projectId}\0${since ?? ""}\0${until ?? ""}\0${version ?? ""}\0${jobType ?? ""}\0${refreshKey}\0${localRefresh}`;

  const reload = useCallback(() => {
    setLocalRefresh((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({ kind: "loading" });
    loadFn(projectId, { since, until, version, job_type: jobType }, controller.signal)
      .then((data) => {
        if (!active || controller.signal.aborted) return;
        if (data.project_id !== projectId) {
          setState({ kind: "unavailable", requestKey, message: "统计暂不可用（未知）" });
          return;
        }
        setState({ kind: "ready", requestKey, projectId, data });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted || isAbortError(error)) return;
        const status = error instanceof SkillObservabilityHttpError ? error.status : null;
        if (status === 401 || status === 403) {
          setState({ kind: "forbidden", requestKey, message: "无权查看项目技能统计" });
          return;
        }
        setState({ kind: "unavailable", requestKey, message: "统计暂不可用（未知）" });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectId, since, until, version, jobType, refreshKey, localRefresh, requestKey, loadFn]);

  // 渲染当帧即按 projectId + requestKey 门控，防止切换项目或刷新当帧闪现旧项目数据。
  const visibleState: SkillObservabilityLoadState =
    state.kind === "ready"
      ? state.projectId === projectId && state.data.project_id === projectId && state.requestKey === requestKey
        ? state
        : { kind: "loading" }
      : state.kind === "forbidden" || state.kind === "unavailable"
        ? state.requestKey === requestKey
          ? state
          : { kind: "loading" }
        : state;

  const readyData = visibleState.kind === "ready" ? visibleState.data : null;
  const allSkillItems: SkillObservabilitySkillItem[] = readyData?.skill_items ?? [];
  const apiSummary: PlatformApiOperationSummary[] = readyData?.platform_api_summary ?? [];

  const filteredSkillItems = useMemo(() => {
    const needle = skillQuery.trim().toLowerCase();
    return allSkillItems.filter((item) => {
      if (onlyNeedsAction && !SIGNAL_META[item.optimization_signal].needsAction) return false;
      if (needle && !item.selector.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [allSkillItems, skillQuery, onlyNeedsAction]);

  const actionNeededCount = useMemo(
    () => allSkillItems.filter((item) => SIGNAL_META[item.optimization_signal].needsAction).length,
    [allSkillItems],
  );

  const funnelTotals = useMemo(() => {
    let hasSearchEvidence = false;
    let totalSearchHits = 0;
    let totalSearchedNotPulled = 0;
    let totalPulledJobs = 0;
    for (const item of allSkillItems) {
      if (item.search_hit_count !== null) {
        hasSearchEvidence = true;
        totalSearchHits += item.search_hit_count;
      }
      if (item.searched_not_pulled_count !== null) {
        totalSearchedNotPulled += item.searched_not_pulled_count;
      }
      totalPulledJobs += item.pulled_jobs;
    }
    const totalAttempts = totalPulledJobs + totalSearchedNotPulled;
    const rate = hasSearchEvidence && totalAttempts > 0 ? totalPulledJobs / totalAttempts : null;
    return {
      hasSearchEvidence,
      totalSearchHits,
      totalSearchedNotPulled,
      totalPulledJobs,
      rate,
    };
  }, [allSkillItems]);

  const apiTotals = useMemo(() => {
    let total = 0;
    let ok = 0;
    let denied = 0;
    let error = 0;
    for (const row of apiSummary) {
      total += row.total_calls;
      ok += row.ok_calls;
      denied += row.denied_calls;
      error += row.error_calls;
    }
    return { total, ok, denied, error };
  }, [apiSummary]);

  return (
    <section aria-label="Skill 使用与平台 API 观测" className="so-panel shrink-0">
      <div className="so-head">
        <div className="so-head-left">
          <ChartBar size={15} trigger="none" />
          <h3 className="so-title">Skill 使用与平台 API 观测</h3>
          {readyData && (
            <span className="so-time" title={readyData.sampling_snapshot_at}>
              {formatSnapshotTime(readyData.sampling_snapshot_at)}
            </span>
          )}
        </div>
        <div className="so-head-actions">
          <button type="button" className="kb-btn is-compact" onClick={reload}>
            <RotateCw size={13} trigger="auto" />
            <span>刷新统计</span>
          </button>
        </div>
      </div>

      {visibleState.kind === "loading" && (
        <p className="mt-3 text-[12px]" style={{ color: "var(--muted)" }}>
          正在读取统计…
        </p>
      )}

      {visibleState.kind === "forbidden" && (
        <div role="alert" className="mt-3 flex items-center gap-2 text-[12px]" style={{ color: "var(--text)" }}>
          <Lock size={14} trigger="none" />
          <span>{visibleState.message}</span>
        </div>
      )}

      {visibleState.kind === "unavailable" && (
        <div role="status" className="mt-3 flex items-center gap-2 text-[12px]" style={{ color: "var(--muted)" }}>
          <TriangleAlert size={14} trigger="none" />
          <span>{visibleState.message}</span>
        </div>
      )}

      {readyData && (() => {
        const { catalog_scope, job_counts, usage_counts, stage_breakdown, data_notes } = readyData;
        const cohortStats = resolveCohortStats(job_counts);
        const archivePct = formatPercent(job_counts.archive_coverage_rate);
        const cohortWidth = cohortStats.rate !== null
          ? Math.max(0, Math.min(100, cohortStats.rate * 100))
          : 0;
        const funnelPct = formatPercent(funnelTotals.rate);
        const funnelWidth = funnelTotals.rate !== null
          ? Math.max(0, Math.min(100, funnelTotals.rate * 100))
          : 0;
        const catalogHintParts = [
          `${catalog_scope.external_source_count} 源 / ${catalog_scope.external_module_count} 条`,
          `项目 ${catalog_scope.project_skill_count}`,
          `实时${formatReadability(catalog_scope.live_readable)}`,
        ];
        if (catalog_scope.global_catalog_empty === true) {
          catalogHintParts.push("全局空");
        }
        const requestLabel = usage_counts.business_skill_request_count === null
          ? `${usage_counts.business_skill_dedup_records} 条`
          : `${usage_counts.business_skill_request_count} 次`;
        const apiIssues = apiTotals.denied + apiTotals.error;

        return (
          <div className="so-body">
            {/* 顶部 4 张核心行动指标 */}
            <div className="so-grid">
              <div className="so-metric">
                <div className="so-metric-label">Skill 实际使用</div>
                <div className="so-metric-row">
                  <div className="so-metric-value">{cohortStats.valueText}</div>
                  {cohortStats.pctText && <span className="so-metric-pct">{cohortStats.pctText}</span>}
                </div>
                {cohortStats.valid && (
                  <div className="so-bar" aria-hidden="true">
                    <div className="so-bar-fill" style={{ width: `${cohortWidth}%` }} />
                  </div>
                )}
                <div className="so-metric-hint">
                  {[
                    `累计 ${requestLabel}`,
                    cohortStats.outOfCohortHint,
                    catalogHintParts.join(" · "),
                  ].filter(Boolean).join(" · ")}
                </div>
              </div>

              <div className="so-metric">
                <div className="so-metric-label">搜中→使用转化</div>
                <div className="so-metric-row">
                  <div className="so-metric-value">
                    {funnelTotals.hasSearchEvidence
                      ? `命中 ${funnelTotals.totalSearchHits}`
                      : "待采集"}
                  </div>
                  {funnelPct && <span className="so-metric-pct">{funnelPct}</span>}
                </div>
                {funnelTotals.hasSearchEvidence && (
                  <div className="so-bar" aria-hidden="true">
                    <div
                      className={`so-bar-fill${funnelTotals.totalSearchedNotPulled > 0 ? " is-warn" : ""}`}
                      style={{ width: `${funnelWidth}%` }}
                    />
                  </div>
                )}
                <div className="so-metric-hint">
                  {funnelTotals.hasSearchEvidence
                    ? `搜中未用 ${funnelTotals.totalSearchedNotPulled} 次 · 已拉取 ${funnelTotals.totalPulledJobs}`
                    : "新运行将自动记录检索命中明细"}
                </div>
              </div>

              <div className="so-metric">
                <div className="so-metric-label">已确认采用</div>
                <div className="so-metric-row">
                  <div className="so-metric-value">{usage_counts.business_skill_adopted_confirmed}</div>
                </div>
                <div className="so-metric-hint">
                  已记录反馈 {usage_counts.business_skill_feedback_recorded} · 待反馈 {usage_counts.business_skill_feedback_unknown}
                </div>
              </div>

              <div className="so-metric">
                <div className="so-metric-label">平台 API 调用</div>
                <div className="so-metric-row">
                  <div className="so-metric-value">{apiTotals.total > 0 ? `${apiTotals.total} 次` : "暂无记录"}</div>
                  {apiTotals.total > 0 && (
                    <span className={`so-metric-pct${apiIssues > 0 ? " is-danger" : ""}`}>
                      {formatPercent(apiTotals.ok / apiTotals.total)}
                    </span>
                  )}
                </div>
                <div className="so-metric-hint">
                  {apiTotals.total > 0
                    ? `已记录 · 成功 ${apiTotals.ok} · 被拒 ${apiTotals.denied} · 报错 ${apiTotals.error}`
                    : "暂无调用审计记录"}
                </div>
              </div>
            </div>

            {/* 主区 1：逐 Skill 优化明细表 */}
            <div className="so-section">
              <div className="so-section-head">
                <div className="so-section-title">
                  <Library size={14} trigger="none" />
                  <span>Skill 使用与优化明细</span>
                  <span className="so-count-pill">{allSkillItems.length}</span>
                  {actionNeededCount > 0 && (
                    <span className="so-count-pill is-warn">{actionNeededCount} 项需优化</span>
                  )}
                </div>
                <div className="so-toolbar">
                  <div className="so-search">
                    <Search size={13} trigger="none" />
                    <input
                      type="search"
                      value={skillQuery}
                      onChange={(e) => setSkillQuery(e.target.value)}
                      placeholder="筛选 Skill 名称"
                      aria-label="筛选 Skill"
                    />
                  </div>
                  <label className="so-filter-check">
                    <input
                      type="checkbox"
                      checked={onlyNeedsAction}
                      onChange={(e) => setOnlyNeedsAction(e.target.checked)}
                    />
                    <span>仅看需优化</span>
                  </label>
                </div>
              </div>

              {allSkillItems.length === 0 ? (
                <div className="so-empty">当前筛选范围内暂无逐条 Skill 使用或搜索记录。</div>
              ) : filteredSkillItems.length === 0 ? (
                <div className="so-empty">没有符合筛选条件的 Skill。</div>
              ) : (
                <div className="so-table-wrap">
                  <table className="so-table">
                    <thead>
                      <tr>
                        <th>Skill</th>
                        <th className="is-num">搜索命中</th>
                        <th className="is-num">实际使用</th>
                        <th className="is-num">搜中未用</th>
                        <th>转化率</th>
                        <th className="is-num">采用 / 反馈</th>
                        <th>优化建议</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredSkillItems.map((item) => {
                        const sig = SIGNAL_META[item.optimization_signal];
                        const denom = item.searched_not_pulled_count !== null
                          ? item.pulled_jobs + item.searched_not_pulled_count
                          : 0;
                        const convRate = denom > 0 ? item.pulled_jobs / denom : null;
                        const convPct = formatPercent(convRate);
                        const convWidth = convRate !== null ? Math.max(0, Math.min(100, convRate * 100)) : 0;
                        const hasErrors = item.pull_denied_count + item.pull_failed_count > 0;
                        return (
                          <tr key={item.selector}>
                            <td>
                              <div className="so-skill-cell">
                                <code className="so-skill-name">{item.selector}</code>
                                <span className={`so-src-tag is-${item.source_kind}`}>
                                  {item.source_kind === "project" ? "项目" : "外部"}
                                </span>
                              </div>
                              {hasErrors && (
                                <div className="so-skill-sub is-danger">
                                  被拒 {item.pull_denied_count} · 失败 {item.pull_failed_count}
                                </div>
                              )}
                            </td>
                            <td className="is-num tabular-nums">
                              {item.search_hit_count === null ? "—" : item.search_hit_count}
                            </td>
                            <td className="is-num tabular-nums">
                              <span>{item.pull_count}</span>
                              {item.pull_count_source === "dedup" && (
                                <span className="so-inline-muted" title="按去重记录计">去重</span>
                              )}
                            </td>
                            <td className={`is-num tabular-nums${(item.searched_not_pulled_count ?? 0) > 0 ? " is-warn-num" : ""}`}>
                              {item.searched_not_pulled_count === null ? "—" : item.searched_not_pulled_count}
                            </td>
                            <td>
                              {convPct ? (
                                <div className="so-conv-cell">
                                  <div className="so-bar is-inline" aria-hidden="true">
                                    <div
                                      className={`so-bar-fill${(convRate ?? 0) < 0.35 ? " is-warn" : ""}`}
                                      style={{ width: `${convWidth}%` }}
                                    />
                                  </div>
                                  <span className="tabular-nums">{convPct}</span>
                                </div>
                              ) : (
                                <span className="so-inline-muted">—</span>
                              )}
                            </td>
                            <td className="is-num tabular-nums">
                              <span>{item.adopted_count} / {item.feedback_recorded_count}</span>
                              {item.feedback_unhelpful_count > 0 && (
                                <span className="so-inline-warn">（无用 {item.feedback_unhelpful_count}）</span>
                              )}
                            </td>
                            <td>
                              <span className={`so-signal is-${sig.tone}`}>
                                <strong>{sig.label}</strong>
                                <span>{sig.tip}</span>
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* 主区 2：平台 API 调用分布 */}
            <div className="so-section">
              <div className="so-section-head">
                <div className="so-section-title">
                  <Terminal size={14} trigger="none" />
                  <span>平台 API 调用分布</span>
                  <span className="so-count-pill">{apiSummary.length}</span>
                </div>
              </div>

              {apiSummary.length === 0 ? (
                <div className="so-empty">当前筛选范围内暂无平台 API 调用记录。</div>
              ) : (
                <div className="so-api-grid">
                  {apiSummary.map((row) => {
                    const issueCount = row.denied_calls + row.error_calls;
                    return (
                      <div key={row.operation} className={`so-api-card${issueCount > 0 ? " has-issue" : ""}`} title={row.operation}>
                        <div className="so-api-card-head">
                          <div className="min-w-0">
                            <div className="so-api-name">{toolDisplayName(row.operation)}</div>
                          </div>
                          <span className="so-api-total tabular-nums">{row.total_calls}</span>
                        </div>
                        <div className="so-api-meta tabular-nums">
                          <span className="is-ok">成功 {row.ok_calls}</span>
                          {row.denied_calls > 0 && <span className="is-danger">被拒 {row.denied_calls}</span>}
                          {row.error_calls > 0 && <span className="is-danger">报错 {row.error_calls}</span>}
                          {row.avg_duration_ms !== null && (
                            <span className="so-api-dur">
                              <Clock size={11} trigger="none" />
                              {row.avg_duration_ms}ms
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 底层统计与归档覆盖：默认折叠且不挂载 DOM，避免噪声干扰主视图 */}
            <div className="so-details-disclosure">
              <button
                type="button"
                className="so-details-toggle"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((prev) => !prev)}
              >
                {showDetails ? "收起底层统计与归档覆盖" : "查看底层统计与归档覆盖"}
              </button>
              {showDetails && (
              <div className="so-details">
                <div className="so-detail-grid">
                  <DetailItem
                    label="会话归档覆盖"
                    value={`${job_counts.archive_covered_jobs} / ${job_counts.total_jobs}`}
                    hint={[archivePct, job_counts.archive_missing_jobs > 0 ? `缺归档 ${job_counts.archive_missing_jobs}` : null].filter(Boolean).join(" · ") || undefined}
                  />
                  <DetailItem
                    label="服务端有记录 Job"
                    value={String(stage_breakdown.server_recorded_jobs)}
                    hint={cohortStats.splitHint}
                  />
                  <DetailItem
                    label="获授权无记录"
                    value={String(stage_breakdown.authorized_without_usage_jobs)}
                    hint={`证据不足 ${stage_breakdown.evidence_insufficient_jobs}`}
                  />
                  <DetailItem
                    label="查询无匹配"
                    value={formatCountOrUnknown(stage_breakdown.query_no_match_jobs)}
                    unknown={stage_breakdown.query_no_match_jobs === "unknown"}
                  />
                  <DetailItem
                    label="请求被拒 / 传输失败"
                    value={`${formatCountOrUnknown(stage_breakdown.pull_denied_jobs)} / ${formatCountOrUnknown(stage_breakdown.pull_failed_jobs)}`}
                    unknown={stage_breakdown.pull_denied_jobs === "unknown" && stage_breakdown.pull_failed_jobs === "unknown"}
                  />
                  <DetailItem
                    label="客户端读取确认 / 未知"
                    value={`${formatCountOrUnknown(stage_breakdown.client_read_confirmed_jobs)} / ${stage_breakdown.client_read_unknown_jobs}`}
                  />
                  <DetailItem
                    label="Memory / 内置说明"
                    value={`${usage_counts.project_memory_records} / ${formatCountOrUnknown(usage_counts.builtin_instruction_reads)}`}
                  />
                  <DetailItem
                    label="总运行 / 获授权"
                    value={`${job_counts.total_jobs} / ${job_counts.authorized_jobs}`}
                  />
                </div>

                {data_notes.length > 0 && (
                  <details className="so-notes-details">
                    <summary>统计说明</summary>
                    <ul className="so-notes-list">
                      {data_notes.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
              )}
            </div>
          </div>
        );
      })()}
    </section>
  );
}
