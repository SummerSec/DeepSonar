import { CaretDown } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type DashboardUsage, type JobUsageSummary, type UsagePeriod } from "./api";
import { useAuth } from "./auth";
import { getAuthGeneration } from "./auth-session";
import { ApiRequestError } from "./login-error";
import { canAccessAnyScope } from "./permissions";
import { formatTrendDay } from "./dashboard-overview";
import { humanInterventionUiPrefUserKey } from "./human-messages";
import { formatTokenCount } from "./session-viewer/parseAgentSession";
import { SegmentedBar } from "./components/interactions/SegmentedBar";
import { SlidingTabPill } from "./components/interactions/ActionPrimitives";
import { ProjectSummaryAuditPanel } from "./components/dashboard/ProjectSummaryAuditPanel";
import {
  USAGE_PERIOD_OPTIONS,
  defaultCustomRange,
  formatCacheHitRate,
  readUsageLedgerCollapsed,
  shanghaiYmd,
  usageEmpty,
  usageLedgerPageKey,
  writeUsageLedgerCollapsed,
} from "./usage-ledger";

type Scope = "global" | "project" | "task";
type TokenRow = {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

export function JobUsageLedgerView({ usage }: { usage: readonly JobUsageSummary[] }) {
  if (!usage.length) return null;
  return (
    <section aria-label="模型用量账本" className="space-y-3 font-mono text-[11px] text-zinc-400">
      {(["main", "observational_memory"] as const).map((workload) => {
        const rows = usage.filter((row) => (row.workload ?? "main") === workload);
        const sum = (key: Exclude<keyof TokenRow, "requests">) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);
        const inputTokens = sum("input_tokens");
        const outputTokens = sum("output_tokens");
        const cacheRead = sum("cache_read_input_tokens");
        const cacheWrite = sum("cache_creation_input_tokens");
        const totalTokens = sum("total_tokens");
        const unknown = rows.filter((row) => row.settlement_status !== "settled").length;
        return (
          <div key={workload} className="space-y-2">
            <p>
              <span className="text-zinc-300">{workload === "main" ? "主任务" : "记忆后台"}：</span>
              {rows.length} 次 · 输入 {formatTokenCount(inputTokens)} / 输出 {formatTokenCount(outputTokens)}
              {" · "}缓存读/写 {formatTokenCount(cacheRead)}/{formatTokenCount(cacheWrite)}
              {" · "}合计 {formatTokenCount(totalTokens)}
              {unknown > 0 && <span className="ml-2 text-amber-300">用量待对账 {unknown} 条</span>}
            </p>
            {rows.length > 0 && (
              <SegmentedBar
                title={workload === "main" ? "主任务用量占比" : "记忆后台用量占比"}
                summary={`${rows.length} 次请求 · 合计 ${formatTokenCount(totalTokens)} tokens`}
                warningNote={unknown > 0 ? `用量待对账 ${unknown} 条` : null}
                segments={[
                  { key: "input", label: "输入", value: inputTokens, displayValue: formatTokenCount(inputTokens), color: "var(--accent)" },
                  { key: "output", label: "输出", value: outputTokens, displayValue: formatTokenCount(outputTokens), color: "var(--badge-success)" },
                  { key: "cache_read", label: "缓存读", value: cacheRead, displayValue: formatTokenCount(cacheRead), color: "var(--badge-running)" },
                  { key: "cache_write", label: "缓存写", value: cacheWrite, displayValue: formatTokenCount(cacheWrite), color: "var(--badge-warn)" },
                ]}
              />
            )}
          </div>
        );
      })}
      <details>
        <summary className="cursor-pointer">最近 {usage.length} 条模型请求（最多 100 条）</summary>
        <ol className="mt-2 space-y-1">
          {usage.map((row) => (
            <li key={row.id} className="flex flex-wrap gap-x-2 border-l border-white/[.08] pl-3">
              <span>{row.workload === "observational_memory" ? "记忆后台" : "主任务"}</span>
              <span>{row.provider} / {row.model}</span>
              <span>{row.settlement_status !== "settled" && row.total_tokens === 0
                ? "数量待确认" : `${formatTokenCount(row.total_tokens)} tokens`}</span>
              <span>{row.settlement_status === "settled" ? "已结算" : row.settlement_status === "unknown" ? "用量未知" : "未报告用量"}</span>
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

export function UsageReconciliation({ totals, reconciliation, taskDetailsVisible }: {
  totals: Pick<DashboardUsage["totals"], "requests" | "settled" | "unknown" | "not_reported">;
  reconciliation: DashboardUsage["reconciliation"];
  taskDetailsVisible: boolean;
}) {
  const pending = totals.unknown + totals.not_reported;
  const prior = reconciliation.prior;
  const earlier = prior.unknown + prior.not_reported;
  if (pending === 0 && earlier === 0) return null;
  const ratio = totals.requests ? `（${(pending / totals.requests * 100).toFixed(2)}%）` : "";
  const heading = [
    `已结算 ${totals.settled} 笔`,
    `未确认 ${pending} 笔${ratio}`,
    earlier > 0 ? `期前 ${earlier} 笔` : null,
  ].filter(Boolean).join(" · ");
  return (
    <div className="usage-ledger__note">
      <details className="usage-ledger__affected">
        <summary>对账明细：{heading}</summary>
        <p>
          零用量 {reconciliation.settled_zero} 笔 · 涉及 {reconciliation.unconfirmed_tasks} 个任务、{reconciliation.unconfirmed_jobs} 个 Job · 未知 {totals.unknown} · 未上报 {totals.not_reported}
          {earlier > 0 ? ` · 期前未知 ${prior.unknown} / 未上报 ${prior.not_reported}` : ""}
        </p>
        {pending > 0 && taskDetailsVisible && reconciliation.affected_tasks.length > 0 && (
          <ol>
            {reconciliation.affected_tasks.map(item => (
              <li key={JSON.stringify([item.project_id, item.canvas_id])}>
                <span>{item.project_name} · {item.canvas_id
                  ? <Link to={`/projects/${item.project_id}/tasks/${item.canvas_id}`}>{item.title}</Link>
                  : item.title}</span>
                <span>最近 {shanghaiYmd(new Date(item.last_observed_at))} · {item.jobs} Job · 未知 {item.unknown} · 未上报 {item.not_reported}</span>
              </li>
            ))}
          </ol>
        )}
      </details>
    </div>
  );
}

type UsageBoardProps = {
  scope?: Scope;
  projectId?: string;
  canvasId?: string;
  defaultView?: "usage" | "summary-audit";
};

export function UsageLedgerBoard(props: UsageBoardProps) {
  const { me } = useAuth();
  const canReadTasks = canAccessAnyScope(me, ["tasks:read"]);
  const actorProject = me?.actor?.project_id;
  if (!canAccessAnyScope(me, ["projects:read"])
    || (actorProject && props.projectId && actorProject !== props.projectId)
    || ((props.scope === "task" || props.canvasId !== undefined) && !canReadTasks)) {
    return <p className="usage-ledger__note">无权查看该范围的用量账本。</p>;
  }
  const userKey = humanInterventionUiPrefUserKey(me);
  // 身份、权限或查询对象变化时直接卸载旧账本，迟到的响应也不会进入新页面。
  const key = JSON.stringify([getAuthGeneration(), userKey, actorProject, canReadTasks, props.scope, props.projectId, props.canvasId]);
  return <UsageBoardContent key={key} {...props} userKey={userKey} canReadTasks={canReadTasks} />;
}

function isUsageAccessDenied(cause: unknown): boolean {
  if (cause instanceof ApiRequestError) return cause.status === 401 || cause.status === 403;
  if (typeof cause === "object" && cause !== null && "status" in cause) {
    const status = (cause as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

function UsageBoardContent({ scope = "global", projectId, canvasId, defaultView = "usage", userKey, canReadTasks }:
  UsageBoardProps & { userKey: string; canReadTasks: boolean }) {
  const pageKey = usageLedgerPageKey(scope, projectId, canvasId);
  const initialCustom = useMemo(() => defaultCustomRange(), []);
  const [period, setPeriod] = useState<UsagePeriod>("week");
  const [customFrom, setCustomFrom] = useState(initialCustom.from);
  const [customTo, setCustomTo] = useState(initialCustom.to);
  const [activeView, setActiveView] = useState<"usage" | "summary-audit">(
    scope === "task" ? "usage" : defaultView,
  );
  const [usage, setUsage] = useState<DashboardUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const fetchedSignatureRef = useRef<string | null>(null);
  const [collapsed, setCollapsed] = useState(() =>
    defaultView === "summary-audit" && scope !== "task" ? false : readUsageLedgerCollapsed(userKey, pageKey),
  );
  const [breakdownTab, setBreakdownTab] = useState<"projects" | "tasks" | "models" | "unconfirmed">(
    scope === "global" ? "projects" : scope === "project" ? "tasks" : "models",
  );

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    writeUsageLedgerCollapsed(userKey, pageKey, next);
  }

  const invalidCustom = period === "custom" && (!customFrom || !customTo || customFrom > customTo);
  const queryKey = JSON.stringify([period, period === "custom" ? customFrom : "", period === "custom" ? customTo : "", projectId ?? "", canvasId ?? ""]);
  const requestSignature = `${queryKey}#${retryNonce}`;

  useEffect(() => {
    if (invalidCustom) {
      fetchedSignatureRef.current = null;
      setUsage(null);
      setLoadedQueryKey(null);
      setAccessDenied(false);
      setError(customFrom && customTo ? "开始日期不能晚于结束日期" : "请选择开始与结束日期");
      setLoading(false);
      return;
    }
    if (fetchedSignatureRef.current !== requestSignature) {
      setUsage(null);
      setLoadedQueryKey(null);
      setError(null);
      setAccessDenied(false);
    }
    // 折叠态或处于状态摘要审计视图时不提前发出账本汇总请求。
    if (collapsed || activeView !== "usage") {
      if (fetchedSignatureRef.current && !fetchedSignatureRef.current.startsWith(`${queryKey}#`)) {
        fetchedSignatureRef.current = null;
      }
      setLoading(false);
      return;
    }
    if (fetchedSignatureRef.current === requestSignature) {
      setLoading(false);
      return;
    }
    let stop = false;
    const query = period === "custom"
      ? { period, from: customFrom, to: customTo, project_id: projectId, canvas_id: canvasId }
      : { period, project_id: projectId, canvas_id: canvasId };
    setUsage(null);
    setLoadedQueryKey(null);
    setError(null);
    setAccessDenied(false);
    setLoading(true);
    api.dashboardUsage(query)
      .then((board) => {
        if (stop) return;
        fetchedSignatureRef.current = requestSignature;
        setUsage(board);
        setLoadedQueryKey(queryKey);
        setError(null);
        setAccessDenied(false);
        setLoading(false);
      })
      .catch((cause) => {
        if (stop) return;
        fetchedSignatureRef.current = null;
        setUsage(null);
        setLoadedQueryKey(null);
        if (isUsageAccessDenied(cause)) {
          setAccessDenied(true);
          setError("无权查看该范围的用量账本。");
        } else {
          setAccessDenied(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
        setLoading(false);
      });
    return () => { stop = true; };
  }, [collapsed, activeView, invalidCustom, queryKey, requestSignature, period, customFrom, customTo, projectId, canvasId]);

  const peak = Math.max(1, ...(usage?.series.map((day) => day.total_tokens) ?? [0]));
  const taskDetailsVisible = canReadTasks && usage?.task_details_visible === true;
  const mainWorkload = usage?.workloads.main;
  const memoryWorkload = usage?.workloads.observational_memory;
  const title = scope === "task" ? "本任务用量账本" : scope === "project" ? "项目账本" : "用量账本";

  if (accessDenied) {
    return <p className="usage-ledger__note">无权查看该范围的用量账本。</p>;
  }

  return (
    <section className={`usage-ledger surface-shell${collapsed ? " is-collapsed" : ""}`}>
      <div className="surface-core usage-ledger__core">
        <div className="usage-ledger__head">
          <div>
            <h2>{title}</h2>
          </div>
          <div className="usage-ledger__toolbar">
            {!collapsed && (
              <div className="usage-ledger__periods" role="tablist" aria-label="用量时间范围">
                {USAGE_PERIOD_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="tab"
                    aria-selected={period === option.value}
                    className={period === option.value ? "is-active" : ""}
                    onClick={() => setPeriod(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              className="usage-ledger__toggle"
              aria-expanded={!collapsed}
              aria-label={collapsed ? "展开账本" : "收起账本"}
              onClick={toggleCollapsed}
            >
              <CaretDown size={12} className={collapsed ? "is-collapsed" : ""} />
              {collapsed ? "展开" : "收起"}
            </button>
          </div>
        </div>

        {collapsed ? (
          <p className="usage-ledger__note">
            {usage && loadedQueryKey === queryKey
              ? `${usage.totals.requests} 请求 · 本期未确认 ${usage.totals.unknown + usage.totals.not_reported} 笔 · 已记录 ${formatTokenCount(usage.totals.total_tokens)} tokens · 主任务 ${formatTokenCount(usage.workloads.main.total_tokens)} · 记忆后台 ${formatTokenCount(usage.workloads.observational_memory.total_tokens)}`
              : loading ? "正在汇总账本…" : error ?? "账本已收起 · 展开后加载用量明细"}
          </p>
        ) : (
          <>
            {scope !== "task" && (
              <div className="usage-ledger__subtabs mb-3" role="tablist" aria-label="账本视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === "usage"}
                  className={`usage-ledger__subtab${activeView === "usage" ? " is-active" : ""}`}
                  onClick={() => setActiveView("usage")}
                >
                  {activeView === "usage" && <SlidingTabPill layoutId={`usage-view-${pageKey}`} className="usage-ledger__subtab-pill" />}
                  <span className="relative z-10">用量明细</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === "summary-audit"}
                  className={`usage-ledger__subtab${activeView === "summary-audit" ? " is-active" : ""}`}
                  onClick={() => setActiveView("summary-audit")}
                >
                  {activeView === "summary-audit" && <SlidingTabPill layoutId={`usage-view-${pageKey}`} className="usage-ledger__subtab-pill" />}
                  <span className="relative z-10">状态摘要审计</span>
                </button>
              </div>
            )}
            {period === "custom" && (
              <div className="usage-ledger__custom">
                <label>
                  <span>开始日期</span>
                  <input className="usage-ledger__date" type="date" value={customFrom} max={customTo || shanghaiYmd()} onChange={(event) => setCustomFrom(event.target.value)} />
                </label>
                <label>
                  <span>结束日期</span>
                  <input className="usage-ledger__date" type="date" value={customTo} min={customFrom} max={shanghaiYmd()} onChange={(event) => setCustomTo(event.target.value)} />
                </label>
                <small>按北京时间日历日，含首尾，最长 366 天。</small>
              </div>
            )}

            {activeView === "summary-audit" && scope !== "task" ? (
              <ProjectSummaryAuditPanel
                scope={scope}
                projectId={projectId}
                period={period}
                customFrom={customFrom}
                customTo={customTo}
                invalidCustom={invalidCustom}
                canReadTasks={canReadTasks}
              />
            ) : (
              <>
            {error && (
              <div className="usage-ledger__error flex flex-wrap items-center gap-3" role="alert">
                <span>{error}</span>
                {!invalidCustom && (
                  <button
                    type="button"
                    className="usage-ledger__toggle"
                    onClick={() => setRetryNonce((prev) => prev + 1)}
                  >
                    重试
                  </button>
                )}
              </div>
            )}
            {loading && !usage && <p className="usage-ledger__note">正在汇总账本…</p>}

            {usage && (
              <>
                <dl className="usage-ledger__totals">
                  <UsageStat label="请求" value={String(usage.totals.requests)} />
                  <UsageStat label="输入" value={formatTokenCount(usage.totals.input_tokens)} raw={usage.totals.input_tokens} />
                  <UsageStat label="输出" value={formatTokenCount(usage.totals.output_tokens)} raw={usage.totals.output_tokens} />
                  <UsageStat label="缓存读" value={formatTokenCount(usage.totals.cache_read_input_tokens ?? 0)} raw={usage.totals.cache_read_input_tokens ?? 0} />
                  <UsageStat label="缓存写" value={formatTokenCount(usage.totals.cache_creation_input_tokens ?? 0)} raw={usage.totals.cache_creation_input_tokens ?? 0} />
                  <UsageStat
                    label="缓存命中率"
                    value={formatCacheHitRate(usage.totals.cache_read_input_tokens ?? 0, usage.totals.cache_creation_input_tokens ?? 0)}
                  />
                  <UsageStat label="已记录合计" value={formatTokenCount(usage.totals.total_tokens)} raw={usage.totals.total_tokens} />
                  <UsageStat label="主任务请求" value={String(mainWorkload?.requests ?? 0)} />
                  <UsageStat label="记忆后台请求" value={String(memoryWorkload?.requests ?? 0)} />
                  <UsageStat label="主任务 tokens" value={formatTokenCount(mainWorkload?.total_tokens ?? 0)} raw={mainWorkload?.total_tokens ?? 0} />
                  <UsageStat label="记忆后台 tokens" value={formatTokenCount(memoryWorkload?.total_tokens ?? 0)} raw={memoryWorkload?.total_tokens ?? 0} />
                  <UsageStat label="Job" value={String(usage.totals.jobs)} />
                  {scope === "global" && <UsageStat label="项目" value={String(usage.totals.projects)} />}
                  {scope !== "task" && <UsageStat label="任务" value={String(usage.totals.tasks)} />}
                </dl>
                <p className="usage-ledger__note">
                  {usage.range.days[0]} → {usage.range.days.at(-1)} · 北京时间
                </p>
                <UsageReconciliation totals={usage.totals} reconciliation={usage.reconciliation} taskDetailsVisible={taskDetailsVisible} />
                <div className="my-3">
                  <SegmentedBar
                    title="Token 构成占比"
                    summary={`合计 ${formatTokenCount(usage.totals.total_tokens)} · 缓存命中率 ${formatCacheHitRate(usage.totals.cache_read_input_tokens ?? 0, usage.totals.cache_creation_input_tokens ?? 0)}`}
                    warningNote={
                      usage.totals.unknown || usage.totals.not_reported
                        ? "未确认部分的实际用量未知"
                        : null
                    }
                    segments={[
                      { key: "input", label: "输入", value: usage.totals.input_tokens, displayValue: formatTokenCount(usage.totals.input_tokens), color: "var(--accent)" },
                      { key: "output", label: "输出", value: usage.totals.output_tokens, displayValue: formatTokenCount(usage.totals.output_tokens), color: "var(--badge-success)" },
                      { key: "cache_read", label: "缓存读", value: usage.totals.cache_read_input_tokens ?? 0, displayValue: formatTokenCount(usage.totals.cache_read_input_tokens ?? 0), color: "var(--badge-running)" },
                      { key: "cache_write", label: "缓存写", value: usage.totals.cache_creation_input_tokens ?? 0, displayValue: formatTokenCount(usage.totals.cache_creation_input_tokens ?? 0), color: "var(--badge-warn)" },
                    ]}
                  />
                </div>

                {usageEmpty(usage) ? (
                  <p className="usage-ledger__empty">该时间范围内没有 Gateway 用量行。</p>
                ) : (
                  <>
                    <div className="usage-ledger__series-box">
                      <div className="usage-ledger__series-head">
                        <span>按日记录的 Token</span>
                        <small>峰值 {formatTokenCount(peak)}</small>
                      </div>
                      <div
                        className={`usage-ledger__series${usage.series.length > 14 ? " is-dense" : ""}`}
                        aria-label="按日消耗"
                      >
                        {usage.series.map((day) => {
                          const pct = peak > 0 ? Math.max(6, Math.round((day.total_tokens / peak) * 100)) : 6;
                          return (
                            <div
                              key={day.date}
                              className="usage-ledger__col"
                              title={`${day.date} · ${day.requests} 次请求 · 已结算 ${day.settled} · 用量未知 ${day.unknown} · 未上报 ${day.not_reported} · 已记录 ${day.total_tokens} tokens`}
                            >
                              {usage.series.length <= 14 && (
                                <span className="usage-ledger__val">
                                  {day.total_tokens > 0 ? formatTokenCount(day.total_tokens) : day.unknown || day.not_reported ? "待确认" : "0"}
                                </span>
                              )}
                              <div className="usage-ledger__bar">
                                <span style={{ height: `${day.total_tokens > 0 ? pct : 3}%` }} />
                              </div>
                              <small>{formatTrendDay(day.date)}</small>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {(() => {
                      const breakdownTabs: Array<{
                        key: "projects" | "tasks" | "models" | "unconfirmed";
                        label: string;
                        count: number;
                      }> = [
                        ...(scope === "global" ? [{ key: "projects" as const, label: "项目（主任务）", count: usage.projects.length }] : []),
                        ...(scope !== "task" && taskDetailsVisible ? [{ key: "tasks" as const, label: "任务（主任务）", count: usage.tasks.length }] : []),
                        { key: "models" as const, label: "模型", count: usage.models.length },
                        ...(usage.unconfirmed_models.length > 0
                          ? [{ key: "unconfirmed" as const, label: "待确认模型", count: usage.unconfirmed_models.length }]
                          : []),
                      ];
                      const activeBreakdown = breakdownTabs.some((t) => t.key === breakdownTab)
                        ? breakdownTab
                        : breakdownTabs[0]!.key;
                      return (
                        <div className="usage-ledger__tables">
                          {breakdownTabs.length > 1 && (
                            <div className="usage-ledger__subtabs" role="tablist" aria-label="用量明细维度">
                              {breakdownTabs.map((tab) => {
                                const selected = activeBreakdown === tab.key;
                                return (
                                  <button
                                    key={tab.key}
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    className={`usage-ledger__subtab${selected ? " is-active" : ""}`}
                                    onClick={() => setBreakdownTab(tab.key)}
                                  >
                                    {selected && <SlidingTabPill layoutId={`usage-subtab-${pageKey}`} className="usage-ledger__subtab-pill" />}
                                    <span className="relative z-10 inline-flex items-center gap-1.5">
                                      <span>{tab.label}</span>
                                      <small>{tab.count}</small>
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {activeBreakdown === "projects" && scope === "global" && (
                            <UsageTable
                              title="项目（主任务）"
                              empty="该窗口没有项目主任务消耗"
                              rows={usage.projects.map((item) => ({
                                key: item.id,
                                name: item.name,
                                href: `/projects/${item.id}/usage`,
                                meta: `${item.jobs} Job · ${item.tasks} 任务`,
                                tokens: item,
                              }))}
                            />
                          )}
                          {activeBreakdown === "tasks" && taskDetailsVisible && scope !== "task" && (
                            <UsageTable
                              title="任务（主任务）"
                              empty="该窗口没有任务主任务消耗"
                              rows={usage.tasks.map((item) => ({
                                key: item.canvas_id ?? item.title,
                                name: item.title,
                                href: item.canvas_id ? `/projects/${item.project_id}/tasks/${item.canvas_id}` : `/projects/${item.project_id}/usage`,
                                meta: `${item.project_name} · ${item.jobs} Job`,
                                tokens: item,
                              }))}
                            />
                          )}
                          {activeBreakdown === "models" && (
                            <UsageTable
                              title="模型"
                              empty="该窗口没有模型拆分"
                              rows={usage.models.map((item) => ({
                                key: `${item.workload}:${item.provider}:${item.model}`,
                                name: `${item.provider} / ${item.model}`,
                                meta: `${item.workload === "observational_memory" ? "记忆后台" : "主任务"} · ${item.requests} 次请求 · 未上报 ${item.not_reported} · 待对账 ${item.unknown}`,
                                tokens: item,
                              }))}
                            />
                          )}
                          {activeBreakdown === "unconfirmed" && (
                            <UnconfirmedModelUsage rows={usage.unconfirmed_models} />
                          )}
                        </div>
                      );
                    })()}
                  </>
                )}
              </>
            )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function UnconfirmedModelUsage({ rows }: { rows: DashboardUsage["unconfirmed_models"] }) {
  if (!rows.length) return null;
  return (
    <UsageTable
      title="用量待确认的模型（最多 8 项）"
      empty=""
      rows={rows.map((item) => ({
        key: `${item.workload}:${item.provider}:${item.model}`,
        name: `${item.provider} / ${item.model}`,
        meta: `${item.workload === "observational_memory" ? "记忆后台" : "主任务"} · 未上报 ${item.not_reported} · 待对账 ${item.unknown} · ${item.requests} 次请求`,
        tokens: item,
      }))}
    />
  );
}

function UsageStat({ label, value, raw }: { label: string; value: string; raw?: number }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd title={raw == null ? undefined : String(raw)}>{value}</dd>
    </div>
  );
}

function UsageTable({
  title,
  empty,
  rows,
}: {
  title: string;
  empty: string;
  rows: Array<{
    key: string;
    name: string;
    href?: string;
    meta: string;
    tokens: TokenRow;
  }>;
}) {
  return (
    <section>
      <h3>{title}</h3>
      {rows.length === 0 ? <p className="usage-ledger__empty">{empty}</p> : (
        <div className="usage-ledger__table-wrap">
          <table>
            <thead>
              <tr>
                <th>{title}</th>
                <th>请求</th>
                <th>输入</th>
                <th>输出</th>
                <th>缓存读</th>
                <th>缓存写</th>
                <th>合计</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>
                    {row.href ? <Link to={row.href}>{row.name}</Link> : row.name}
                    <small>{row.meta}</small>
                  </td>
                  <td>{row.tokens.requests}</td>
                  <td>{formatTokenCount(row.tokens.input_tokens)}</td>
                  <td>{formatTokenCount(row.tokens.output_tokens)}</td>
                  <td>{formatTokenCount(row.tokens.cache_read_input_tokens ?? 0)}</td>
                  <td>{formatTokenCount(row.tokens.cache_creation_input_tokens ?? 0)}</td>
                  <td>{formatTokenCount(row.tokens.total_tokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
