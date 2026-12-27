import {
  ActivityAlert,
  ArrowRight,
  ChevronRight,
  CircleCheck,
  Globe,
  RotateCw,
  ShieldAlert,
  TriangleAlert,
} from "kubai-icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  renderOfflineInteractiveReportHtml,
  type DeliveryBaselineStatus,
  type DeliverySummaryItem,
  type DeliverySummaryResponse,
  type DeliveryVerdict,
} from "@deepsonar/shared-types";
import { deliveryAutomationApi } from "../../delivery-automation-api";
import { FilterBar } from "../FilterBar";
import { SlidingTabPill } from "../interactions/ActionPrimitives";
import {
  buildDeliverySummaryMarkdown,
  buildDeliverySummaryOpenUI,
} from "../openui-report/delivery-summary-openui";
import { OpenUIReportRenderer } from "../openui-report/OpenUIReportRenderer";
import { SearchableSelect } from "../../SearchableSelect";
import { EmptyState, PageSkeleton, SecondaryButton } from "../../ui";
import {
  BASELINE_FILTER_OPTIONS,
  BASELINE_STATUS_META,
  CITATION_SOURCE_LABELS,
  DELIVERY_VERDICT_META,
  VERDICT_FILTER_OPTIONS,
  formatShortTimestamp,
  isAccessDeniedError,
} from "./delivery-automation-model";

interface ProjectDeliverySummaryPanelProps {
  projectId: string;
}

export function ProjectDeliverySummaryPanel({ projectId }: ProjectDeliverySummaryPanelProps) {
  const [summary, setSummary] = useState<DeliverySummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);

  const [batchFilter, setBatchFilter] = useState("");
  const [baselineFilter, setBaselineFilter] = useState<DeliveryBaselineStatus | "">("");
  const [verdictFilter, setVerdictFilter] = useState<DeliveryVerdict | "">("");
  const [search, setSearch] = useState("");
  const [loadedFilterKey, setLoadedFilterKey] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"detail" | "brief">("detail");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const currentFilterKey = useMemo(
    () =>
      JSON.stringify({
        projectId,
        batchFilter,
        baselineFilter,
        verdictFilter,
        search: search.trim(),
      }),
    [projectId, batchFilter, baselineFilter, verdictFilter, search],
  );

  const load = useCallback(async (isRefresh = false) => {
    const seq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestFilterKey = currentFilterKey;

    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);

    try {
      const data = await deliveryAutomationApi.getProjectDeliverySummary(
        projectId,
        {
          delivery_batch: batchFilter || undefined,
          baseline_status: baselineFilter || undefined,
          delivery_verdict: verdictFilter || undefined,
          search: search.trim() || undefined,
        },
        controller.signal,
      );
      if (seq !== requestSeqRef.current) return;
      setAccessDenied(false);
      setSummary(data);
      setLoadedFilterKey(requestFilterKey);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isAccessDeniedError(err)) {
        setSummary(null);
        setLoadedFilterKey(null);
        setAccessDenied(true);
        setError(err instanceof Error ? err.message : "无权读取本项目的交付核对摘要");
      } else {
        setError(err instanceof Error ? err.message : "加载交付核对摘要失败");
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [projectId, batchFilter, baselineFilter, verdictFilter, search, currentFilterKey]);

  useEffect(() => {
    void load(summary !== null);
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  const batchOptions = useMemo(() => {
    const list = summary?.available_batches ?? [];
    return list.map((b) => ({ value: b, label: b }));
  }, [summary]);

  const hasFilters = Boolean(batchFilter || baselineFilter || verdictFilter || search.trim());

  const summarySynced = Boolean(summary) && loadedFilterKey === currentFilterKey && !loading && !refreshing && !error;

  const briefOpenUI = useMemo(() => (summary ? buildDeliverySummaryOpenUI(summary) : ""), [summary]);
  const briefMarkdown = useMemo(() => (summary ? buildDeliverySummaryMarkdown(summary) : ""), [summary]);

  const exportOfflineHtml = () => {
    if (!summary || !summarySynced) return;
    const html = renderOfflineInteractiveReportHtml({
      reportId: `delivery-summary-${projectId.slice(0, 8)}`,
      title: summary.scope.delivery_batch
        ? `项目交付核对简报 · ${summary.scope.delivery_batch}`
        : "项目交付核对简报",
      version: 1,
      generatedAt: summary.generated_at,
      markdown: briefMarkdown,
      openuiSource: briefOpenUI,
    });
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `delivery-summary-${projectId.slice(0, 8)}.html`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const toggleExpand = (canvasId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(canvasId)) next.delete(canvasId);
      else next.add(canvasId);
      return next;
    });
  };

  const clearFilters = () => {
    setBatchFilter("");
    setBaselineFilter("");
    setVerdictFilter("");
    setSearch("");
  };

  if (accessDenied) {
    return (
      <section className="ds-surface p-6" role="alert" aria-label="权限受限提示">
        <div className="flex items-start gap-3">
          <ShieldAlert size={20} trigger="none" />
          <div className="da-stack" style={{ gap: 8 }}>
            <h2 className="da-surface-title">无权查看交付核对摘要</h2>
            <p className="da-surface-subtitle">
              {error ?? "当前凭据缺少查看权限或不属于此项目，已清空受限视图内容。"}
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (loading && !summary) {
    return (
      <div role="status" aria-label="正在加载项目交付核对摘要">
        <PageSkeleton rows={4} />
      </div>
    );
  }

  if (!summary && error) {
    return (
      <section className="ds-surface p-6" role="alert">
        <div className="da-stack" style={{ gap: 12 }}>
          <h2 className="da-surface-title">加载交付核对摘要失败</h2>
          <p className="da-surface-subtitle">{error}</p>
          <div>
            <SecondaryButton onClick={() => void load(false)}>重试加载</SecondaryButton>
          </div>
        </div>
      </section>
    );
  }

  const counts = summary!.counts;
  const sourceAccess = summary!.source_access ?? {
    assets_readable: true,
    findings_readable: true,
    platform_ops_readable: true,
  };
  const missingScopeLabels: string[] = [];
  if (!sourceAccess.assets_readable) missingScopeLabels.push("共享资产与版本引用（assets:read）");
  if (!sourceAccess.findings_readable) missingScopeLabels.push("Finding 验证来源（findings:read）");
  if (!sourceAccess.platform_ops_readable) missingScopeLabels.push("平台级共同阻塞状态（非项目限定凭据）");
  const mismatchTotal = counts.baseline_version_mismatch + counts.baseline_object_mismatch;
  const unverifiedTotal =
    counts.baseline_unverified_missing_version + counts.baseline_unverified_missing_baseline;
  const filterSummary = summary!.truncated
    ? `当前筛选展示 ${counts.total_tasks} 项任务（已达单次只读扫描上限）`
    : `当前筛选共 ${counts.total_tasks} 项任务，其中 ${counts.period_compliant} 项符合基线且已验收`;

  return (
    <div className="da-stack">
      {missingScopeLabels.length > 0 && (
        <div className="da-alert-banner" role="status" aria-label="来源权限范围提示">
          <span>
            当前凭据未覆盖以下来源权限，已按源权限跳过读取且不视作数据不存在：{missingScopeLabels.join("、")}。
          </span>
        </div>
      )}

      {error && summary && (
        <div className="da-alert-banner" role="alert">
          <span>刷新失败，已保留上一份有效核对结果：{error}</span>
          <button
            type="button"
            className="da-link-btn"
            onClick={() => void load(true)}
            disabled={refreshing}
          >
            <RotateCw size={14} trigger="auto" />
            重新刷新
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="交付核对视图模式"
          data-glass="thin"
          className="inline-flex items-center gap-1 rounded-full border p-1"
          style={{ borderColor: "var(--line)" }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "detail"}
            onClick={() => setViewMode("detail")}
            className={`relative rounded-full px-3 py-1 text-[12px] font-medium transition-colors ${
              viewMode === "detail"
                ? "text-[var(--text)]"
                : "text-[var(--muted)] hover:text-[var(--text)]"
            }`}
          >
            {viewMode === "detail" && (
              <SlidingTabPill layoutId={`delivery-summary-mode-pill-${projectId}`} />
            )}
            <span className="relative z-10">核对明细</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "brief"}
            onClick={() => setViewMode("brief")}
            className={`relative rounded-full px-3 py-1 text-[12px] font-medium transition-colors ${
              viewMode === "brief"
                ? "text-[var(--text)]"
                : "text-[var(--muted)] hover:text-[var(--text)]"
            }`}
          >
            {viewMode === "brief" && (
              <SlidingTabPill layoutId={`delivery-summary-mode-pill-${projectId}`} />
            )}
            <span className="relative z-10">交付简报</span>
          </button>
        </div>
        <button
          type="button"
          className="ds-chip-btn"
          onClick={exportOfflineHtml}
          disabled={!summarySynced}
          title={
            summarySynced
              ? "导出离线 HTML（本地副本无法撤权）"
              : "筛选条件变更或刷新未完成，暂不可导出"
          }
        >
          <Globe size={13} trigger="auto" />
          导出离线 HTML
        </button>
      </div>

      {/* 筛选栏：核对明细与交付简报共享同一筛选条件与计数口径 */}
      <FilterBar
        label="交付核对筛选"
        summary={filterSummary}
        onClear={hasFilters ? clearFilters : undefined}
      >
        <div className="filter-control">
          <label className="da-field-label" htmlFor="da-summary-search">关键词</label>
          <input
            id="da-summary-search"
            type="search"
            className="da-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="任务标题、对象或批次"
          />
        </div>
        <SearchableSelect
          label="交付批次"
          placeholder="全部批次"
          value={batchFilter}
          onChange={setBatchFilter}
          options={batchOptions}
          clearable
          searchable={batchOptions.length > 6}
          emptyText="暂无声明批次"
        />
        <SearchableSelect
          label="材料版本核对"
          placeholder="全部核对状态"
          value={baselineFilter}
          onChange={(v) => setBaselineFilter(v as DeliveryBaselineStatus | "")}
          options={BASELINE_FILTER_OPTIONS}
          clearable
          searchable={false}
        />
        <SearchableSelect
          label="交付判据"
          placeholder="全部判据状态"
          value={verdictFilter}
          onChange={(v) => setVerdictFilter(v as DeliveryVerdict | "")}
          options={VERDICT_FILTER_OPTIONS}
          clearable
          searchable={false}
        />
      </FilterBar>

      {viewMode === "brief" ? (
        <OpenUIReportRenderer
          source={briefOpenUI}
          fallbackMarkdown={briefMarkdown}
        />
      ) : (
        <>
          {/* 核心计数总览：数字严格对齐当前筛选视图 */}
          <section className="da-kpi-grid" aria-label="交付核对核心计数">
        <div className="da-kpi-cell">
          <span className="da-kpi-label">符合基线且已验收</span>
          <strong className="da-kpi-value" data-tone="ok">{counts.period_compliant}</strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">版本或对象不符</span>
          <strong className="da-kpi-value" data-tone={mismatchTotal > 0 ? "danger" : undefined}>
            {mismatchTotal}
          </strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">待人工决定</span>
          <strong className="da-kpi-value" data-tone={counts.verdict_needs_human > 0 ? "accent" : undefined}>
            {counts.verdict_needs_human}
          </strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">材料未核实</span>
          <strong className="da-kpi-value" data-tone={unverifiedTotal > 0 ? "warn" : undefined}>
            {unverifiedTotal}
          </strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">平台阻塞仍滞留</span>
          <strong
            className="da-kpi-value"
            data-tone={counts.shared_blocker_still_blocked_tasks > 0 ? "danger" : undefined}
          >
            {counts.shared_blocker_still_blocked_tasks}
          </strong>
        </div>
      </section>

      {/* 共同平台阻塞聚合：平台恢复不等于旧任务已恢复 */}
      {summary!.shared_blockers.length > 0 && (
        <section className="ds-surface" aria-label="共同平台阻塞归并">
          <div className="da-surface-header">
            <div className="da-surface-heading">
              <h2 className="da-surface-title">共同平台阻塞归并</h2>
            </div>
          </div>
          <div className="da-list">
            {summary!.shared_blockers.map((group) => (
              <div key={group.cause_code} className="da-row">
                <div className="da-row-top">
                  <div className="da-row-title-wrap">
                    <div className="da-actions-row">
                      {group.platform_status === "active"
                        ? <ActivityAlert size={16} trigger="none" />
                        : <CircleCheck size={16} trigger="none" />}
                      <strong className="da-surface-title" style={{ fontSize: 14 }}>
                        {group.cause_label}
                      </strong>
                      <span
                        className="da-badge"
                        data-tone={group.platform_status === "active" ? "danger" : "ok"}
                      >
                        {group.platform_status === "active" ? "平台当前受阻" : "平台服务已恢复"}
                      </span>
                      <span className="da-badge" data-tone="muted">
                        影响 {group.affected_total} 项（仍受阻 {group.still_blocked_count} / 已推进 {group.resumed_count}）
                      </span>
                    </div>
                    {group.platform_evidence.map((ev, idx) => (
                      <span key={idx} className="da-surface-subtitle">{ev}</span>
                    ))}
                  </div>
                </div>
                {(group.still_blocked_tasks.length > 0 || group.resumed_tasks.length > 0) && (
                  <div className="da-blocker-columns">
                    <div>
                      <h3 className="da-blocker-col-title">
                        仍受阻任务（{group.still_blocked_count}）
                      </h3>
                      {group.still_blocked_tasks.length === 0 ? (
                        <p className="da-surface-subtitle">暂无滞留任务。</p>
                      ) : (
                        <ul className="da-blocker-task-list">
                          {group.still_blocked_tasks.map((task) => (
                            <li key={task.canvas_id} className="da-blocker-task-item">
                              <Link
                                to={`/projects/${task.project_id}/tasks/${task.canvas_id}`}
                                className="da-row-title-link"
                              >
                                {task.title}
                              </Link>
                              <span className="da-surface-subtitle">{task.detail}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <div>
                      <h3 className="da-blocker-col-title">
                        平台恢复后已恢复推进（{group.resumed_count}）
                      </h3>
                      {group.resumed_tasks.length === 0 ? (
                        <p className="da-surface-subtitle">尚未观测到恢复推进的任务。</p>
                      ) : (
                        <ul className="da-blocker-task-list">
                          {group.resumed_tasks.map((task) => (
                            <li key={task.canvas_id} className="da-blocker-task-item">
                              <Link
                                to={`/projects/${task.project_id}/tasks/${task.canvas_id}`}
                                className="da-row-title-link"
                              >
                                {task.title}
                              </Link>
                              <span className="da-surface-subtitle">{task.detail}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 逐任务交付核对清单 */}
      <section className="ds-surface" aria-label="逐任务基线与判据核对列表">
        <div className="da-surface-header">
          <div className="da-surface-heading">
            <h2 className="da-surface-title">只读交付基线核对</h2>
          </div>
          <div className="da-actions-row">
            <button
              type="button"
              className="da-link-btn"
              onClick={() => void load(true)}
              disabled={refreshing}
            >
              <RotateCw size={14} trigger="auto" />
              {refreshing ? "刷新中…" : "刷新"}
            </button>
          </div>
        </div>

        {summary!.items.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title={hasFilters ? "没有符合当前筛选条件的任务" : "本项目尚无活跃交付任务"}
              hint={
                hasFilters
                  ? "清空筛选条件可查看本项目全部交付核对记录。"
                  : "创建带基线契约的任务后，这里会汇总本期材料核对与验收状态。"
              }
              action={
                hasFilters ? (
                  <SecondaryButton onClick={clearFilters}>清空筛选</SecondaryButton>
                ) : (
                  <Link to={`/projects/${projectId}/tasks`} className="da-link-btn">
                    前往任务工作台
                  </Link>
                )
              }
            />
          </div>
        ) : (
          <div className="da-list">
            {summary!.items.map((item) => (
              <DeliverySummaryRow
                key={item.canvas_id}
                item={item}
                assetsReadable={sourceAccess.assets_readable}
                expanded={expandedIds.has(item.canvas_id)}
                onToggle={() => toggleExpand(item.canvas_id)}
              />
            ))}
          </div>
        )}
      </section>
        </>
      )}
    </div>
  );
}

function DeliverySummaryRow({
  item,
  assetsReadable,
  expanded,
  onToggle,
}: {
  item: DeliverySummaryItem;
  assetsReadable: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const baselineMeta = BASELINE_STATUS_META[item.baseline_status];
  const verdictMeta = DELIVERY_VERDICT_META[item.delivery_verdict];

  const expectedLabel = item.expected_baseline.declared
    ? [
        item.expected_baseline.object_key ?? item.expected_baseline.target_asset_id ?? "未限定对象",
        item.expected_baseline.target_version ?? "",
      ].filter(Boolean).join(" · ")
    : "未声明基线（不代填目录最新版）";

  const actualLabel = !assetsReadable
    ? "未获 assets:read 授权（未核对）"
    : item.actual_citation.version_label
      ? [
          item.actual_citation.logical_key ?? item.actual_citation.asset_id ?? "未绑定资产",
          item.actual_citation.version_label,
          item.actual_citation.source ? `（${CITATION_SOURCE_LABELS[item.actual_citation.source] ?? item.actual_citation.source}）` : "",
        ].filter(Boolean).join(" ")
      : "无固定可核对版本引用";

  const catalogLabel = !assetsReadable
    ? "未获 assets:read 授权（未读取目录）"
    : item.catalog_latest.current_version !== null
      ? `${item.catalog_latest.logical_key ?? "资产"} 当前目录 v${item.catalog_latest.current_version}${
          item.catalog_latest.newer_than_expected ? "（高于本期基线，不改写本期达标判定）" : ""
        }`
      : "无关联目录版本";

  return (
    <article className="da-row" aria-label={`交付核对项：${item.title}`}>
      <div className="da-row-top">
        <div className="da-row-title-wrap">
          <Link
            to={`/projects/${item.project_id}/tasks/${item.canvas_id}`}
            className="da-row-title-link"
          >
            {item.title}
          </Link>
          <div className="da-row-meta">
            <span>创建时间 {formatShortTimestamp(item.created_at)}</span>
            {item.delivery_batch && <span className="da-mono">批次 {item.delivery_batch}</span>}
            {item.check_item_key && <span className="da-mono">核对项 {item.check_item_key}</span>}
            {item.automation_origin && (
              <span>
                {item.automation_origin.trigger_kind === "goal_autodispatch" ? "由目标自动补位派发" : "由自动规则派发"}
              </span>
            )}
          </div>
        </div>
        <div className="da-actions-row">
          <span className="da-badge" data-tone={baselineMeta.tone}>
            材料：{baselineMeta.label}
          </span>
          <span className="da-badge" data-tone={verdictMeta.tone}>
            判据：{verdictMeta.label}
          </span>
          <button
            type="button"
            className="da-link-btn"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <ChevronRight
              size={14}
              trigger="none"
              style={{ transform: expanded ? "rotate(90deg)" : undefined }}
            />
            {expanded ? "收起依据" : "查看依据"}
          </button>
        </div>
      </div>

      <div className="da-compare-grid">
        <div className="da-compare-col">
          <span className="da-compare-label">本期显式指定基线</span>
          <span className="da-compare-value da-mono">{expectedLabel}</span>
        </div>
        <div className="da-compare-col">
          <span className="da-compare-label">结果实际引用</span>
          <span className="da-compare-value">{actualLabel}</span>
        </div>
        <div className="da-compare-col">
          <span className="da-compare-label">目录当前版本（只读参考）</span>
          <span className="da-compare-value">{catalogLabel}</span>
        </div>
      </div>

      {item.needs_human_reason && (
        <div className="da-row-meta">
          <TriangleAlert size={14} trigger="none" />
          <span>待人工决定：{item.needs_human_reason}</span>
        </div>
      )}

      {expanded && (
        <div className="da-detail-box">
          <div>
            <strong>材料核对说明：</strong>
            <span>{item.baseline_reason}</span>
          </div>
          {item.declared_baseline && (
            <div>
              <strong>任务结果自述基线：</strong>
              <span className="da-mono">{item.declared_baseline}</span>
            </div>
          )}
          {item.context_asset_bindings && item.context_asset_bindings.length > 0 && (
            <div>
              <strong>作业挂载与未绑定报告背景：</strong>
              <span className="da-mono">
                {item.context_asset_bindings
                  .map((b) => `${b.logical_key ?? b.asset_id ?? "资产"} ${b.version_label ?? ""}`.trim())
                  .join("、")}
              </span>
            </div>
          )}
          <div>
            <strong>交付判据说明：</strong>
            <span>{item.verdict_reason}</span>
          </div>
          {item.verdict_sources.length > 0 && (
            <div>
              <strong>独立验收与证据来源：</strong>
              <span>
                {item.verdict_sources.map((s) => `${s.label}（${s.status}）`).join("、")}
              </span>
            </div>
          )}
          <div>
            <Link
              to={`/projects/${item.project_id}/tasks/${item.canvas_id}`}
              className="da-link-btn"
            >
              前往任务工作台核对原文
              <ArrowRight size={14} trigger="auto" />
            </Link>
          </div>
        </div>
      )}
    </article>
  );
}
