import { ChevronRight, Download, Eye, FileText, Layers, RotateCw, Search } from "kubai-icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, type ProjectReportAggregation, type ListTimeRange } from "../api";
import { ApiRequestError } from "../login-error";
import { startSequentialPolling } from "../polling";
import { ClearDateFilter, ProjectDateFilter } from "../components/ProjectDateFilter";
import { ReportAttentionToolbar, ReportFoldedBuckets } from "../components/ReportAttentionSummaryBar";
import { ReportContent } from "../components/ReportContent";
import { readDates, timeQuery } from "../project-dates";
import {
  applyReportUrlState,
  partitionReportDeliverablesByAttention,
  readReportUrlState,
  shouldAutoBypassReportFocus,
  type ReportAttentionViewMode,
  type ReportFoldBucketId,
  type ReportKindFilter,
  type ReportLayoutMode,
  type ReportStatusFilter,
} from "../report-attention-view";
import {
  DELIVERABLE_KIND_LABEL,
  DELIVERABLE_NEXT_ACTION_LABEL,
  PROJECT_REPORTS_EMPTY,
  countReportDeliverables,
  defaultExpandedTaskIds,
  projectReportDeliverables,
  projectReportsWorkbenchKind,
  projectTaskContexts,
  sortHistoricalReportDeliverables,
  sortReportDeliverables,
  type ReportDeliverable,
  type ReportDeliverableNextAction,
  type ReportDeliverableStatus,
} from "../report-views";
import { EmptyState, PageHeader, SeverityBadge, StatusBadge, formatTime } from "../ui";

function matchesStatusFilter(status: ReportDeliverableStatus, filter: ReportStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "pending_or_stale") return status === "not_yet_generated" || status === "stale";
  return status === filter;
}

function DeliverableActions({
  row,
  busy,
  onRead,
  reading,
  isHistory,
  onAction,
}: {
  row: ReportDeliverable;
  busy: boolean;
  onRead?: () => void;
  reading: boolean;
  isHistory: boolean;
  onAction: (row: ReportDeliverable, action: ReportDeliverableNextAction) => void;
}) {
  return (
    <div className="rpt-actions">
      {row.nextActions.map((action) => {
        if (action === "read" && onRead && row.reportId) {
          return (
            <button
              type="button"
              key={action}
              onClick={onRead}
              aria-expanded={reading}
              className={`rpt-action-btn ${reading ? "is-active" : ""}`}
            >
              <Eye size={13} trigger="auto" />
              {reading ? "收起正文" : isHistory ? "查看此版本" : "预览正文"}
            </button>
          );
        }
        if (action === "read" || action === "view_finding") {
          return (
            <Link key={action} to={row.href} className="rpt-action-btn">
              {action === "read" ? "打开任务" : DELIVERABLE_NEXT_ACTION_LABEL[action]}
              <ChevronRight size={13} trigger="auto" />
            </Link>
          );
        }
        return (
          <button
            key={action}
            type="button"
            disabled={busy}
            onClick={() => onAction(row, action)}
            className={`rpt-action-btn ${action === "retry" || action === "generate" ? "is-primary" : ""}`}
          >
            {action === "download" && <Download size={13} trigger="auto" />}
            {action === "retry" && <RotateCw size={13} trigger="auto" className={busy ? "animate-spin" : ""} />}
            {DELIVERABLE_NEXT_ACTION_LABEL[action]}
          </button>
        );
      })}
    </div>
  );
}

export function ProjectReportsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { projectId } = useParams<{ projectId: string }>();
  const [params] = useSearchParams();
  const dateValue = params.get("report_date");
  // 全部时间也有独立的查询标识，切回同一日期时不复用上一轮结果。
  const query = useMemo(() => ({ range: timeQuery(readDates(dateValue)) }), [dateValue]);
  if (!projectId) return null;
  const body = (
    <div className="rpt-page">
      {!embedded && <PageHeader title="项目报告" />}
      <ReportResults key={projectId} projectId={projectId} query={query} />
    </div>
  );
  return embedded ? body : <div className="page-scroll">{body}</div>;
}

const REPORTS_PAGE_SIZE = 20;

function isReportsAccessDenied(err: unknown): boolean {
  if (err instanceof ApiRequestError) return err.status === 401 || err.status === 403;
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

type ReportQuery = { range: ListTimeRange | undefined };

function ReportResults({ projectId, query }: { projectId: string; query: ReportQuery }) {
  const { range } = query;
  const [searchParams, setSearchParams] = useSearchParams();
  const urlState = useMemo(() => readReportUrlState(searchParams), [searchParams]);
  const [readingId, setReadingId] = useState<string | null>(null);
  const [result, setResult] = useState<{
    query: ReportQuery;
  } & (
    | { kind: "ready"; data: ProjectReportAggregation }
    | { kind: "denied" | "failed"; error: string }
  )>();
  // 日期改变的首帧就隔离旧结果，保留搜索词和展开的报告 ID。
  const current = result?.query === query ? result : undefined;
  const data = current?.kind === "ready" ? current.data : null;
  const error = current && current.kind !== "ready" ? current.error : null;
  const accessDenied = current?.kind === "denied";
  const loading = !current;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const { viewMode: attentionView, statusFilter, kindFilter, layoutMode: viewMode, expandedBuckets } = urlState;
  const [visibleLimit, setVisibleLimit] = useState(REPORTS_PAGE_SIZE);
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const stopPollingRef = useRef<(() => void) | null>(null);
  const expandedTaskIds = defaultExpandedTaskIds(data?.tasks ?? []);

  const updateUrl = (patch: Parameters<typeof applyReportUrlState>[1]) => {
    setSearchParams((prev) => applyReportUrlState(prev, patch), { replace: true });
  };
  const setStatusFilter = (next: ReportStatusFilter) => updateUrl({ report_status: next });
  const setKindFilter = (next: ReportKindFilter) => updateUrl({ report_kind: next });
  const setViewMode = (next: ReportLayoutMode) => updateUrl({ report_mode: next });
  const toggleBucket = (bucketId: ReportFoldBucketId) => {
    const next = new Set(expandedBuckets);
    if (next.has(bucketId)) next.delete(bucketId);
    else next.add(bucketId);
    updateUrl({ report_expanded: next });
  };

  useEffect(() => {
    setVisibleLimit(REPORTS_PAGE_SIZE);
  }, [projectId, range, statusFilter, kindFilter, keyword, attentionView]);

  const loadReports = useCallback(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++seqRef.current;
    return api.projectReports(projectId, { range }, controller.signal)
      .then((next) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setResult({ query, kind: "ready", data: next });
      })
      .catch((e) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if (isReportsAccessDenied(e)) {
          stopPollingRef.current?.();
          stopPollingRef.current = null;
          seqRef.current += 1;
          setReadingId(null);
          setResult({ query, kind: "denied", error: "无权查看项目报告" });
          return;
        }
        setResult({ query, kind: "failed", error: String(e) });
      });
  }, [projectId, query, range]);

  useEffect(() => {
    const stopPolling = startSequentialPolling(loadReports, 8000);
    stopPollingRef.current = stopPolling;
    return () => {
      stopPollingRef.current?.();
      stopPollingRef.current = null;
      seqRef.current += 1;
      controllerRef.current?.abort();
    };
  }, [loadReports]);

  const deliverables = useMemo(
    () => {
      const rows = projectReportDeliverables(projectId, data?.tasks ?? [], range ? "history" : "queue");
      return range ? sortHistoricalReportDeliverables(rows) : sortReportDeliverables(rows);
    },
    [data, projectId, range],
  );
  useEffect(() => {
    if (data && readingId && !deliverables.some(row => row.reportId === readingId)) setReadingId(null);
  }, [data, deliverables, readingId]);

  const taskDispositionsByCanvas = useMemo(() => {
    const byCanvas = new Map<string, Map<string, string | null | undefined>>();
    for (const task of data?.tasks ?? []) {
      const map = new Map<string, string | null | undefined>();
      for (const item of task.finding_reports) {
        map.set(item.finding_id, item.disposition ?? null);
      }
      byCanvas.set(task.canvas_id, map);
    }
    return byCanvas;
  }, [data]);

  const counts = useMemo(() => countReportDeliverables(deliverables), [deliverables]);
  const taskContexts = useMemo(
    () => projectTaskContexts(projectId, data?.tasks ?? [], deliverables),
    [data, deliverables, projectId],
  );
  const workbench = projectReportsWorkbenchKind({
    loading,
    error,
    taskCount: data?.tasks.length ?? 0,
    deliverableCount: deliverables.length,
  });
  const latestAt = deliverables.reduce<string | null>((latest, row) => {
    const stamp = row.updatedAt ?? row.evidenceSnapshotAt;
    if (!stamp) return latest;
    if (!latest || Date.parse(stamp) > Date.parse(latest)) return stamp;
    return latest;
  }, null);

  const normalizedQuery = keyword.trim().toLowerCase();
  const visibleDeliverables = useMemo(() => deliverables.filter((row) => {
    if (!matchesStatusFilter(row.status, statusFilter)) return false;
    if (kindFilter !== "all" && row.kind !== kindFilter) return false;
    if (normalizedQuery) {
      const hay = `${row.title} ${row.task.title} ${row.summary ?? ""}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) return false;
    }
    return true;
  }), [deliverables, statusFilter, kindFilter, normalizedQuery]);
  const focusBypassed = shouldAutoBypassReportFocus({
    hasDateRange: Boolean(range),
    statusFilter,
    kindFilter,
    keyword,
  });
  const setAttentionView = (next: ReportAttentionViewMode) => {
    if (next !== "focus" || !focusBypassed) {
      updateUrl({ report_view: next });
      return;
    }
    setKeyword("");
    setSearchParams((prev) => {
      const params = applyReportUrlState(prev, { report_view: "focus", report_status: "all", report_kind: "all" });
      params.delete("report_date");
      return params;
    }, { replace: true });
  };
  const attentionPartition = useMemo(
    () => partitionReportDeliverablesByAttention(visibleDeliverables),
    [visibleDeliverables],
  );

  const visibleTaskContexts = useMemo(() => {
    if (!normalizedQuery) return taskContexts;
    return taskContexts.filter((task) => task.title.toLowerCase().includes(normalizedQuery));
  }, [taskContexts, normalizedQuery]);

  const runAction = async (row: ReportDeliverable, action: ReportDeliverableNextAction) => {
    setActionError(null);
    setBusyId(row.id);
    try {
      if (action === "download" && row.reportId) {
        await api.downloadReport(row.reportId, "markdown");
        return;
      }
      if (action === "retry" && row.kind === "task_report") {
        await api.retryReport(row.task.canvasId);
        return;
      }
      if ((action === "retry" || action === "generate") && row.findingId) {
        await api.createFindingReport(row.findingId);
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const pendingOrStaleCount = counts.not_yet_generated + counts.stale;
  const kpiCards: Array<{ key: Exclude<ReportStatusFilter, "all">; label: string; value: number; tone: string }> = [
    { key: "readable", label: "可阅读", value: counts.readable, tone: counts.readable > 0 ? "is-ok" : "" },
    { key: "failed", label: "失败", value: counts.failed, tone: counts.failed > 0 ? "is-danger" : "" },
    { key: "generating", label: "生成中", value: counts.generating, tone: counts.generating > 0 ? "is-running" : "" },
    { key: "pending_or_stale", label: "待生成 / 过时", value: pendingOrStaleCount, tone: pendingOrStaleCount > 0 ? "is-warn" : "" },
  ];

  const hasFilters = statusFilter !== "all" || kindFilter !== "all" || Boolean(normalizedQuery);
  const toggleStatus = (key: Exclude<ReportStatusFilter, "all">) => {
    setStatusFilter(statusFilter === key ? "all" : key);
  };
  const renderDeliverableList = (rows: readonly ReportDeliverable[]) => (
    <>
      <ul className="rpt-list">
        {rows.slice(0, visibleLimit).map((row) => {
          const isReading = Boolean(readingId && readingId === row.reportId);
          const metaParts = [
            row.kind === "task_report" && row.title === row.task.title ? null : row.task.title,
            row.summary,
            row.version != null ? `v${row.version}` : null,
            range && row.generatedAt ? `生成 ${formatTime(row.generatedAt)}` : null,
            !range && row.evidenceSnapshotAt ? `更新 ${formatTime(row.evidenceSnapshotAt)}` : null,
          ].filter(Boolean);
          return (
            <li key={row.id} className={`rpt-row ${isReading ? "is-expanded" : ""}`}>
              <div className="rpt-row-main">
                <div className="rpt-row-leading">
                  <span className={`rpt-kind-pill ${row.kind === "finding_report" ? "is-finding" : ""}`}>
                    <FileText size={13} trigger="none" />
                    {DELIVERABLE_KIND_LABEL[row.kind]}
                  </span>
                  {row.severity && <SeverityBadge severity={row.severity} />}
                </div>
                <div className="rpt-row-body">
                  <div className="rpt-row-title">{row.title}</div>
                  {metaParts.length > 0 && (
                    <div className="rpt-row-meta">{metaParts.join(" · ")}</div>
                  )}
                </div>
                <div className="rpt-row-trailing">
                  {!range && <StatusBadge status={row.status} />}
                  <DeliverableActions
                    row={row}
                    busy={busyId === row.id}
                    reading={isReading}
                    isHistory={Boolean(range)}
                    onRead={row.reportId ? () => setReadingId(isReading ? null : row.reportId) : undefined}
                    onAction={(item, action) => void runAction(item, action)}
                  />
                </div>
              </div>
              {isReading && readingId && (
                <div className="rpt-reader">
                  <ReportContent
                    reportId={readingId}
                    reportKind={row.kind}
                    taskReport={row.kind === "task_report" ? data?.tasks.find(task => task.canvas_id === row.task.canvasId)?.task_reports[0] : undefined}
                    snapshotAt={row.generatedAt ?? row.evidenceSnapshotAt}
                    findingDispositions={row.kind === "task_report" ? taskDispositionsByCanvas.get(row.task.canvasId) : undefined}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {rows.length > visibleLimit && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="rpt-action-btn"
            onClick={() => setVisibleLimit((prev) => prev + REPORTS_PAGE_SIZE)}
          >
            加载更多（已显示 {Math.min(visibleLimit, rows.length)} / {rows.length} 份）
          </button>
          <button
            type="button"
            className="rpt-action-btn"
            onClick={() => setVisibleLimit(rows.length)}
          >
            显示全部 {rows.length} 份
          </button>
        </div>
      )}
    </>
  );

  return (
    <>
      <div className="rpt-toolbar">
        <div className="rpt-toolbar-left">
          <ProjectDateFilter dateKey="report_date" />
        </div>
        <div className="rpt-toolbar-right">
          <div className="ds-segmented" role="group" aria-label="报告类型">
            {([
              ["all", "全部"],
              ["task_report", "任务总报告"],
              ["finding_report", "漏洞报告"],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="ds-segmented-btn"
                aria-pressed={kindFilter === value}
                onClick={() => setKindFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="rpt-search" aria-label="搜索报告">
            <Search size={14} trigger="none" />
            <input
              type="search"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索标题或任务"
            />
          </label>
          <div className="ds-segmented" role="group" aria-label="视图切换">
            <button
              type="button"
              className="ds-segmented-btn"
              aria-pressed={viewMode === "list"}
              onClick={() => setViewMode("list")}
            >
              交付列表
            </button>
            <button
              type="button"
              className="ds-segmented-btn"
              aria-pressed={viewMode === "tasks"}
              onClick={() => setViewMode("tasks")}
            >
              按任务
            </button>
          </div>
        </div>
      </div>

      {data && range && (
        <div className="rpt-history-meta" aria-label="交付物摘要">
          <span>共 <strong className="tabular-nums">{counts.total}</strong> 份报告</span>
          {latestAt && <span className="rpt-meta-dot">更新 {formatTime(latestAt)}</span>}
        </div>
      )}

      {data && !range && (
        <div className="rpt-kpi-strip" aria-label="交付物摘要">
          {kpiCards.map((card) => {
            const active = statusFilter === card.key;
            return (
              <button
                key={card.key}
                type="button"
                aria-pressed={active}
                onClick={() => toggleStatus(card.key)}
                className={`rpt-kpi-card ${card.tone} ${active ? "is-active" : ""}`}
              >
                <span className="rpt-kpi-label">{card.label}</span>
                <span className="rpt-kpi-value tabular-nums">{card.value}</span>
              </button>
            );
          })}
          {latestAt && (
            <div className="rpt-kpi-updated">
              <span>最近更新</span>
              <strong className="tabular-nums">{formatTime(latestAt)}</strong>
            </div>
          )}
        </div>
      )}

      {error && <div className="rpt-alert is-danger">{error}</div>}
      {actionError && <div className="rpt-alert is-danger">{actionError}</div>}

      {workbench === "loading" ? (
        <EmptyState title={PROJECT_REPORTS_EMPTY.loading.title} />
      ) : accessDenied ? (
        <EmptyState title="无权查看项目报告" />
      ) : range && !error && !deliverables.length ? (
        <EmptyState title="当前时间范围内没有生成的报告" action={<ClearDateFilter dateKey="report_date" />} />
      ) : workbench === "no_tasks" ? (
        <EmptyState title={PROJECT_REPORTS_EMPTY.no_tasks.title} hint={PROJECT_REPORTS_EMPTY.no_tasks.hint} />
      ) : workbench === "no_confirmed_finding" ? (
        <EmptyState
          title={PROJECT_REPORTS_EMPTY.no_confirmed_finding.title}
          hint={PROJECT_REPORTS_EMPTY.no_confirmed_finding.hint}
        />
      ) : workbench === "ready" ? (
        <div className="flex flex-col gap-5">
          {viewMode === "list" && (
            <section aria-label="交付物队列" className="flex min-w-0 flex-col gap-3">
              <div className="rpt-section-head">
                <h2>{range ? "历史报告" : "交付物队列"}</h2>
                <span className="rpt-section-count tabular-nums">
                  {hasFilters ? `${visibleDeliverables.length} / ${deliverables.length}` : deliverables.length}
                </span>
                {hasFilters && (
                  <button
                    type="button"
                    className="rpt-clear-btn"
                    onClick={() => {
                      updateUrl({ report_status: "all", report_kind: "all" });
                      setKeyword("");
                    }}
                  >
                    清空筛选
                  </button>
                )}
              </div>
              {visibleDeliverables.length > 0 && (
                <ReportAttentionToolbar
                  viewMode={attentionView}
                  bypassed={focusBypassed}
                  partition={attentionPartition}
                  onViewModeChange={setAttentionView}
                  onExpandAll={() => setAttentionView("all")}
                />
              )}
              {visibleDeliverables.length === 0 ? (
                <EmptyState title="没有匹配的报告" hint="调整或清空筛选条件。" />
              ) : !focusBypassed && attentionView === "focus" ? (
                <>
                  {attentionPartition.primary.length > 0 ? (
                    renderDeliverableList(attentionPartition.primary)
                  ) : (
                    <EmptyState
                      title="当前没有需要重点关注的报告"
                      hint={`共 ${attentionPartition.foldedCount} 项已处置或 7 天前历史报告已收敛到下方。`}
                    />
                  )}
                  <ReportFoldedBuckets
                    partition={attentionPartition}
                    expandedBuckets={expandedBuckets}
                    onToggleBucket={toggleBucket}
                    renderRows={renderDeliverableList}
                  />
                </>
              ) : (
                renderDeliverableList(attentionPartition.primary.concat(attentionPartition.disposedFindings, attentionPartition.olderHistory))
              )}
            </section>
          )}

          <section aria-label="任务上下文" data-expanded-count={expandedTaskIds.length} className="min-w-0">
            {viewMode === "tasks" ? (
              <>
                <div className="rpt-section-head">
                  <h2>按任务汇总</h2>
                  <span className="rpt-section-count tabular-nums">{visibleTaskContexts.length}</span>
                </div>
                <TaskContextList items={visibleTaskContexts} range={range} />
              </>
            ) : (
              <details className="rpt-context-details">
                <summary>
                  <Layers size={14} trigger="none" />
                  <span>任务汇总</span>
                  <span className="rpt-section-count tabular-nums">{visibleTaskContexts.length}</span>
                </summary>
                <div className="mt-3">
                  <TaskContextList items={visibleTaskContexts} range={range} />
                </div>
              </details>
            )}
          </section>
        </div>
      ) : null}
    </>
  );
}

function TaskContextList({
  items,
  range,
}: {
  items: ReturnType<typeof projectTaskContexts>;
  range?: ListTimeRange;
}) {
  if (items.length === 0) {
    return <EmptyState title="没有匹配的任务" />;
  }
  return (
    <ul className="rpt-list">
      {items.map((task) => {
        const metaParts = [
          task.kind,
          `${task.taskReportCount} 个总报告`,
          `${task.confirmedFindingCount} 条漏洞报告`,
          !range && task.pendingCount > 0 ? `${task.pendingCount} 项待处理` : null,
          !task.hasOutput ? "无产出" : null,
        ].filter(Boolean);
        return (
          <li key={task.canvasId} className="rpt-row">
            <div className="rpt-row-main">
              <div className="rpt-row-body">
                <div className="rpt-row-title">{task.title}</div>
                <div className="rpt-row-meta">{metaParts.join(" · ")}</div>
              </div>
              <div className="rpt-row-trailing">
                {task.archived && <span className="rpt-mini-badge">已归档</span>}
                <Link to={task.href} className="rpt-action-btn">
                  打开任务报告
                  <ChevronRight size={13} trigger="auto" />
                </Link>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
