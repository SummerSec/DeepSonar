import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useInfiniteScrollTrigger } from "../hooks/useInfiniteScrollTrigger";
import {
  TRAFFIC_PAGE_SIZE,
  buildTrafficQueryParams,
  describeTrafficCaptureState,
  detectTrafficPreset,
  formatBytesCompact,
  mergeTrafficQueryPage,
  preferredTrafficScrollBehavior,
  trafficAuditApi,
  type TrafficEvidenceRecord,
  type TrafficFacetsResponse,
  type TrafficQueryResponse,
  type TrafficRawPayloadResponse,
} from "../traffic-audit-api";
import {
  EMPTY_TRAFFIC_SCOPE,
  hasTrafficScopeSelection,
  readTrafficScopeFromParams,
  summarizeTrafficScopeChips,
  writeTrafficScopeToParams,
  type TrafficScopeSelection,
} from "../traffic-scope-filter";
import {
  INITIAL_BURP_FILTER,
  STATIC_EXTENSIONS_CSV,
  TrafficBurpFilterBar,
  type BurpFilterState,
} from "./TrafficBurpFilterBar";
import { TrafficScopeFilterBar } from "./TrafficScopeFilterBar";
import { TrafficEvidenceDetailPane } from "./TrafficEvidenceDetailPane";
import { TrafficEvidenceTable } from "./TrafficEvidenceTable";
import {
  TRAFFIC_SESSION_SAMPLE_LIMIT,
  TrafficSessionAlertBanner,
  isAlertedTrafficSession,
} from "./TrafficSessionAlertBanner";
import {
  TrafficPaginationDriftNotice,
  TrafficSearchWindowNotice,
  formatTrafficEmptyStateMessage,
} from "./TrafficSearchWindowNotice";
import { SplitPane } from "./interactions/SplitPane";
import {
  ColumnToggleMenu,
  RowDensityToggle,
  SavedViewPresetTabs,
  type TableColumnToggleOption,
  type TableDensity,
} from "./interactions/TableViewControls";
import { UndoBar } from "./interactions/UndoBar";

function columnsForScope(scope: "task" | "project" | "global"): readonly TableColumnToggleOption[] {
  const sourceCol: TableColumnToggleOption[] = scope === "global"
    ? [{ key: "source", label: "来源" }]
    : scope === "project"
      ? [{ key: "source", label: "来源任务" }]
      : [];
  return [
    { key: "time", label: "时间", required: true },
    { key: "protocol", label: "协议" },
    { key: "target", label: "请求目标", required: true },
    { key: "status", label: "状态" },
    ...sourceCol,
    { key: "attribution", label: "归属" },
    { key: "capture", label: "采集" },
    { key: "path", label: "路径（目标 → 出口）" },
    { key: "actions", label: "操作", required: true },
  ];
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: string }).name === "AbortError");
}

export interface TrafficAuditExplorerProps {
  scope: "task" | "project" | "global";
  projectId?: string;
  canvasId?: string;
  initialEvidenceId?: string | null;
}

export function TrafficAuditExplorer({
  scope,
  projectId,
  canvasId,
  initialEvidenceId,
}: TrafficAuditExplorerProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const scopeSelection = useMemo(
    () => readTrafficScopeFromParams(searchParams, scope),
    [searchParams, scope],
  );
  const scopeKey = useMemo(
    () => JSON.stringify(scopeSelection),
    [scopeSelection],
  );
  const [filter, setFilter] = useState<BurpFilterState>(INITIAL_BURP_FILTER);
  const [debouncedQ, setDebouncedQ] = useState("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [renderedSortDir, setRenderedSortDir] = useState<"asc" | "desc">("desc");
  const [refreshTick, setRefreshTick] = useState(0);

  const [data, setData] = useState<TrafficQueryResponse | null>(null);
  const [facetsData, setFacetsData] = useState<TrafficFacetsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadedPages, setLoadedPages] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const queryEpochRef = useRef(0);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const baselineTotalRef = useRef<number | null>(null);

  useEffect(() => {
    if (filter.q === "") {
      setDebouncedQ("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQ(filter.q), 220);
    return () => window.clearTimeout(timer);
  }, [filter.q]);

  const effectiveFilter = useMemo(
    () => (filter.q === debouncedQ ? filter : { ...filter, q: debouncedQ }),
    [filter, debouncedQ],
  );

  const detailPanelId = useId();
  const detailSectionRef = useRef<HTMLElement | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastTriggerIdRef = useRef<string | null>(initialEvidenceId ?? null);
  const pendingRestoreFocusIdRef = useRef<string | null>(null);
  const pendingLoadedScrollIdRef = useRef<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(initialEvidenceId ?? null);
  useEffect(() => {
    if (initialEvidenceId) setSelectedId(initialEvidenceId);
  }, [initialEvidenceId]);
  const [detailFocusSeq, setDetailFocusSeq] = useState(0);
  const [detail, setDetail] = useState<TrafficEvidenceRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [rawPayload, setRawPayload] = useState<TrafficRawPayloadResponse | null>(null);
  const [rawError, setRawError] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [density, setDensity] = useState<TableDensity>("comfortable");
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());
  const [detailLayout, setDetailLayout] = useState<"inline" | "split">(() => {
    if (typeof window === "undefined") return "inline";
    try {
      return window.localStorage.getItem(`deepsonar:traffic-layout:${scope}`) === "split" ? "split" : "inline";
    } catch {
      return "inline";
    }
  });
  const [undoFilter, setUndoFilter] = useState<{ filter: BurpFilterState; scope: TrafficScopeSelection } | null>(null);

  const updateScope = useCallback((next: TrafficScopeSelection) => {
    setSearchParams((prev) => writeTrafficScopeToParams(prev, scope, next), { replace: true });
  }, [scope, setSearchParams]);

  const switchDetailLayout = useCallback((next: "inline" | "split") => {
    setDetailLayout(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(`deepsonar:traffic-layout:${scope}`, next);
      } catch {
        // ignore storage quota errors
      }
    }
    if (next === "split" && !selectedId && data?.items[0]) {
      setSelectedId(data.items[0].id);
    }
  }, [data, scope, selectedId]);

  const openDetail = useCallback((id: string) => {
    lastTriggerIdRef.current = id;
    pendingRestoreFocusIdRef.current = null;
    pendingLoadedScrollIdRef.current = id;
    setSelectedId(id);
    setDetailFocusSeq((seq) => seq + 1);
  }, []);

  const closeDetail = useCallback((options?: { restoreFocus?: boolean }) => {
    pendingLoadedScrollIdRef.current = null;
    pendingRestoreFocusIdRef.current = options?.restoreFocus === false
      ? null
      : (lastTriggerIdRef.current ?? selectedId);
    setSelectedId(null);
  }, [selectedId]);

  const loadList = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  const listQueryParams = useMemo(
    () => buildTrafficQueryParams({
      scope,
      scopeSelection,
      filter: effectiveFilter,
      staticExtensionsCsv: STATIC_EXTENSIONS_CSV,
      sortDir,
      limit: TRAFFIC_PAGE_SIZE,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scopeKey tracks deep scopeSelection changes
    [scope, scopeKey, effectiveFilter, sortDir],
  );

  const facetsQueryParams = useMemo(
    () => buildTrafficQueryParams({
      scope,
      scopeSelection,
      filter: effectiveFilter,
      staticExtensionsCsv: STATIC_EXTENSIONS_CSV,
      sortDir: "desc",
      limit: TRAFFIC_PAGE_SIZE,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scopeKey tracks deep scopeSelection changes
    [scope, scopeKey, effectiveFilter],
  );

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    const epoch = queryEpochRef.current + 1;
    queryEpochRef.current = epoch;
    nextCursorRef.current = null;
    baselineTotalRef.current = null;
    setLoadedPages(1);
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);

    trafficAuditApi
      .list(
        scope,
        { projectId, canvasId },
        { ...listQueryParams, include_facets: false, include_total: false },
        controller.signal,
      )
      .then((res) => {
        if (cancelled || controller.signal.aborted || queryEpochRef.current !== epoch) return;
        nextCursorRef.current = res.has_more && res.next_cursor ? res.next_cursor : null;
        if (res.total !== null) baselineTotalRef.current = res.total;
        setData(res);
        setRenderedSortDir(sortDir);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted || isAbortError(err) || queryEpochRef.current !== epoch) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted && queryEpochRef.current === epoch) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [scope, projectId, canvasId, listQueryParams, sortDir, refreshTick]);

  // 独立异步加载分面、采集会话与精确总条数，避免阻塞首屏与翻页渲染
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setFacetsData(null);
    trafficAuditApi
      .facets(scope, { projectId, canvasId }, facetsQueryParams, controller.signal)
      .then((res) => {
        if (cancelled || controller.signal.aborted) return;
        setFacetsData(res);
        if (baselineTotalRef.current === null && typeof res.total === "number") {
          baselineTotalRef.current = res.total;
        }
      })
      .catch(() => {
        // 分面请求失败或被取消时不打断已渲染的主列表
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [scope, projectId, canvasId, facetsQueryParams, refreshTick]);

  const loadMore = useCallback(() => {
    const cursor = nextCursorRef.current;
    if (!data?.has_more || !cursor || loading || loadingMore) return;
    const epoch = queryEpochRef.current;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);
    trafficAuditApi
      .list(
        scope,
        { projectId, canvasId },
        { ...listQueryParams, cursor, include_facets: false, include_total: false },
        controller.signal,
      )
      .then((nextPage) => {
        if (controller.signal.aborted || queryEpochRef.current !== epoch) return;
        nextCursorRef.current = nextPage.items.length > 0 && nextPage.has_more && nextPage.next_cursor
          ? nextPage.next_cursor
          : null;
        setLoadedPages((n) => n + 1);
        setData((current) => (current ? mergeTrafficQueryPage(current, nextPage) : nextPage));
      })
      .catch((err) => {
        if (controller.signal.aborted || isAbortError(err) || queryEpochRef.current !== epoch) return;
        setLoadMoreError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (loadMoreControllerRef.current === controller) loadMoreControllerRef.current = null;
        if (!controller.signal.aborted && queryEpochRef.current === epoch) setLoadingMore(false);
      });
  }, [canvasId, data?.has_more, listQueryParams, loading, loadingMore, projectId, scope]);

  const canAutoLoadMore = Boolean(
    data?.has_more
    && nextCursorRef.current
    && !loading
    && !loadingMore
    && !loadMoreError,
  );
  const loadMoreSentinelRef = useInfiniteScrollTrigger({
    enabled: canAutoLoadMore,
    onLoadMore: loadMore,
  });

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailLoading(false);
      setRawPayload(null);
      setRawError(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setDetail(null);
    setDetailLoading(true);
    setRawLoading(true);
    setRawError(null);
    setRawPayload(null);
    trafficAuditApi
      .detail(selectedId, controller.signal)
      .then(async (rec) => {
        if (cancelled || controller.signal.aborted) return;
        setDetail(rec);
        setDetailLoading(false);
        if (rec.raw_visibility === "available") {
          try {
            const raw = await trafficAuditApi.raw(selectedId, controller.signal);
            if (!cancelled && !controller.signal.aborted) setRawPayload(raw);
          } catch (err) {
            if (!cancelled && !controller.signal.aborted && !isAbortError(err)) {
              setRawError(err instanceof Error ? err.message : String(err));
            }
          }
        }
      })
      .catch((err) => {
        if (!cancelled && !controller.signal.aborted && !isAbortError(err)) {
          setDetailLoading(false);
          setRawError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted) setRawLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedId, refreshTick]);

  // 激活某行详情后，将焦点交接至紧随该行展开的详情标题，仅在详情超出视口边缘时轻柔对齐
  useEffect(() => {
    if (!selectedId || detailFocusSeq === 0) return;
    const section = detailSectionRef.current;
    const heading = detailHeadingRef.current;
    section?.scrollIntoView?.({ behavior: preferredTrafficScrollBehavior(), block: "nearest" });
    heading?.focus?.({ preventScroll: true });
  }, [selectedId, detailFocusSeq]);

  // 详情与原文加载完成高度变化后，若底部贴近视口外沿则顺带对齐
  useEffect(() => {
    if (!selectedId || detailLoading || rawLoading) return;
    if (detail?.id !== selectedId && !rawError) return;
    if (pendingLoadedScrollIdRef.current !== selectedId) return;
    pendingLoadedScrollIdRef.current = null;
    detailSectionRef.current?.scrollIntoView?.({ behavior: preferredTrafficScrollBehavior(), block: "nearest" });
  }, [selectedId, detail?.id, detailLoading, rawLoading, rawError]);

  // 收起详情后将焦点交还至原触发行按钮
  useEffect(() => {
    if (selectedId !== null) return;
    const targetId = pendingRestoreFocusIdRef.current;
    if (!targetId) return;
    pendingRestoreFocusIdRef.current = null;
    const trigger = triggerRefs.current.get(targetId);
    if (!trigger || !trigger.isConnected) return;
    trigger.scrollIntoView?.({ behavior: preferredTrafficScrollBehavior(), block: "nearest" });
    trigger.focus?.({ preventScroll: true });
  }, [selectedId]);

  const resetFilters = () => {
    setUndoFilter({ filter, scope: scopeSelection });
    setFilter(INITIAL_BURP_FILTER);
    if (hasTrafficScopeSelection(scopeSelection)) {
      setSearchParams((prev) => writeTrafficScopeToParams(prev, scope, EMPTY_TRAFFIC_SCOPE), { replace: true });
    }
  };

  const applyPreset = (presetId: string) => {
    if (presetId === "target_errors") {
      setFilter({ ...INITIAL_BURP_FILTER, trafficClasses: ["target"], statusClasses: ["4xx", "5xx"] });
    } else if (presetId === "target_only") {
      setFilter({ ...INITIAL_BURP_FILTER, trafficClasses: ["target"] });
    } else if (presetId === "capture_issues") {
      setFilter({ ...INITIAL_BURP_FILTER, captureStatuses: ["truncated", "interrupted", "capture_failed", "plaintext_unavailable"] });
    } else {
      setFilter(INITIAL_BURP_FILTER);
    }
  };

  const toggleCol = (key: string) => setHiddenCols((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const columns = useMemo(() => columnsForScope(scope), [scope]);
  const effectiveFacets = facetsData?.facets ?? data?.facets;
  const effectiveSessions = useMemo(() => {
    if (data?.sessions && data.sessions.length > 0) return data.sessions;
    return facetsData?.sessions ?? data?.sessions ?? [];
  }, [data?.sessions, facetsData?.sessions]);
  const effectiveTotal = data?.total ?? facetsData?.total ?? null;
  const effectiveCaptureState = (() => {
    if (data && data.sessions.length > 0) return data.capture_state;
    if (facetsData) {
      if (facetsData.capture_state === "no_traffic_observed" && (data?.items.length ?? 0) > 0) {
        return "observed";
      }
      return facetsData.capture_state;
    }
    return data?.capture_state ?? null;
  })();

  const scopeChips = useMemo(
    () => summarizeTrafficScopeChips(scope, scopeSelection, effectiveFacets),
    [scope, scopeSelection, effectiveFacets],
  );
  const activePreset = useMemo(() => detectTrafficPreset(filter), [filter]);
  const showCol = (key: string) => !hiddenCols.has(key);
  const visibleColCount = columns.filter((col) => showCol(col.key)).length;

  const stateMeta = useMemo(
    () => (data || facetsData ? describeTrafficCaptureState(effectiveCaptureState, effectiveSessions) : null),
    [data, facetsData, effectiveCaptureState, effectiveSessions],
  );
  const incompleteCount = data ? data.items.filter((i) => i.capture_status !== "complete").length : 0;
  const unknownAttributionCount = data ? data.items.filter((i) => i.attribution_status === "unknown").length : 0;
  const totalBytesCaptured = effectiveSessions.reduce((sum, s) => sum + s.bytes_captured, 0);
  const alertedSessions = effectiveSessions.filter(isAlertedTrafficSession);
  const sessionWindowCapped = effectiveSessions.length >= TRAFFIC_SESSION_SAMPLE_LIMIT;
  const selectedInVisibleList = Boolean(selectedId && data?.items.some((item) => item.id === selectedId));

  return (
    <div className="traffic-explorer flex min-w-0 flex-col gap-4">
      {/* 单表面指标条 */}
      <div className="traffic-kpi-strip">
        <div className="traffic-kpi-cell">
          <span className="traffic-kpi-label">采集状态</span>
          <span
            className={`traffic-kpi-value ${
              stateMeta?.tone === "danger"
                ? "is-danger"
                : stateMeta?.tone === "warn"
                  ? "is-warn"
                  : stateMeta?.tone === "ok"
                    ? "is-ok"
                    : ""
            }`}
            title={stateMeta?.hint}
          >
            {stateMeta?.label ?? "加载中…"}
          </span>
        </div>
        <div className="traffic-kpi-cell">
          <span className="traffic-kpi-label">匹配记录</span>
          <span className="traffic-kpi-value">
            {effectiveTotal !== null
              ? effectiveTotal
              : data
                ? `${data.items.length}${data.has_more ? "+" : ""}`
                : "—"}
          </span>
          {(unknownAttributionCount > 0 || (data && effectiveTotal !== null && data.items.length < effectiveTotal)) && (
            <span className="traffic-kpi-meta">
              {[
                data && effectiveTotal !== null && data.items.length < effectiveTotal ? `已载 ${data.items.length}` : null,
                unknownAttributionCount > 0 ? `未知归属 ${unknownAttributionCount}` : null,
              ].filter(Boolean).join(" · ")}
            </span>
          )}
        </div>
        <div className="traffic-kpi-cell" title="中断、截断或明文不可见">
          <span className="traffic-kpi-label">缺口与异常</span>
          <span className={`traffic-kpi-value ${data ? (incompleteCount > 0 ? "is-warn" : "is-ok") : ""}`}>
            {data ? incompleteCount : "—"}
          </span>
        </div>
        <div className="traffic-kpi-cell">
          <span className="traffic-kpi-label">采集会话</span>
          <span
            className="traffic-kpi-value"
            title={sessionWindowCapped ? `仅统计按开始时间倒序返回的最近 ${TRAFFIC_SESSION_SAMPLE_LIMIT} 个采集会话` : undefined}
          >
            {(data || facetsData)
              ? (sessionWindowCapped ? `最近 ${effectiveSessions.length} 会话` : `${effectiveSessions.length} 会话`)
              : "—"}
          </span>
          <span className="traffic-kpi-meta">
            {sessionWindowCapped
              ? `窗口内 ${formatBytesCompact(totalBytesCaptured)} · 告警 ${alertedSessions.length}`
              : `${formatBytesCompact(totalBytesCaptured)} · 告警 ${alertedSessions.length}`}
          </span>
        </div>
      </div>

      <TrafficSessionAlertBanner sessions={effectiveSessions} />
      <TrafficSearchWindowNotice window={data?.search_window} />
      <TrafficPaginationDriftNotice
        baselineTotal={loadedPages > 1 ? baselineTotalRef.current : null}
        currentTotal={data?.total ?? null}
        loadedCount={data?.items.length ?? 0}
        onRefresh={loadList}
      />

      <TrafficBurpFilterBar
        value={filter}
        facets={effectiveFacets}
        scopeHeader={(
          <TrafficScopeFilterBar
            scope={scope}
            value={scopeSelection}
            facets={effectiveFacets}
            onChange={updateScope}
          />
        )}
        scopeChips={scopeChips}
        hasScopeFilter={hasTrafficScopeSelection(scopeSelection)}
        onChange={setFilter}
        onReset={resetFilters}
        onRefresh={loadList}
        total={effectiveTotal}
      />

      <div className="ds-table-toolbar">
        <SavedViewPresetTabs
          layoutId={`traffic-preset-${scope}`}
          activeId={activePreset}
          onSelect={applyPreset}
          ariaLabel="流量筛选视图预设"
          presets={[
            { id: "all", label: "全部流量", count: effectiveTotal ?? undefined },
            { id: "target_errors", label: "目标 4xx / 5xx" },
            { id: "target_only", label: "仅目标流量" },
            { id: "capture_issues", label: "采集异常", count: incompleteCount || undefined },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          <div className="ds-split-snap-bar" role="group" aria-label="详情展开方式">
            <button
              type="button"
              aria-pressed={detailLayout === "inline"}
              onClick={() => switchDetailLayout("inline")}
              className={`ds-split-snap-btn${detailLayout === "inline" ? " is-active" : ""}`}
            >
              行内展开
            </button>
            <button
              type="button"
              aria-pressed={detailLayout === "split"}
              onClick={() => switchDetailLayout("split")}
              className={`ds-split-snap-btn${detailLayout === "split" ? " is-active" : ""}`}
            >
              上下分屏
            </button>
          </div>
          <RowDensityToggle density={density} onChange={setDensity} />
          <ColumnToggleMenu
            columns={columns}
            hiddenKeys={hiddenCols}
            onToggle={toggleCol}
            onReset={() => setHiddenCols(new Set())}
          />
        </div>
      </div>

      {error ? (
        <div role="alert" className="ds-inline-alert">
          流量证据加载失败：{error}
        </div>
      ) : loading && !data ? (
        <div role="status" className="traffic-empty">正在加载流量证据…</div>
      ) : !data || data.items.length === 0 ? (
        <div className="traffic-empty">
          {formatTrafficEmptyStateMessage(data, stateMeta)}
        </div>
      ) : (() => {
        const tableSection = (
          <TrafficEvidenceTable
            scope={scope}
            items={data.items}
            showCol={showCol}
            visibleColCount={visibleColCount}
            density={density}
            sortDir={sortDir}
            renderedSortDir={renderedSortDir}
            onToggleSortDir={() => setSortDir((cur) => (cur === "desc" ? "asc" : "desc"))}
            selectedId={selectedId}
            detailLayout={detailLayout}
            detailPanelId={detailPanelId}
            detailSectionRef={detailSectionRef}
            detailHeadingRef={detailHeadingRef}
            triggerRefs={triggerRefs}
            detail={detail}
            detailLoading={detailLoading}
            rawPayload={rawPayload}
            rawLoading={rawLoading}
            rawError={rawError}
            onOpenDetail={openDetail}
            onCloseDetail={closeDetail}
            onReloadList={loadList}
            loadMoreError={loadMoreError}
            hasMore={data.has_more}
            hasNextCursor={Boolean(nextCursorRef.current)}
            loadingMore={loadingMore}
            effectiveTotal={effectiveTotal}
            loadedPages={loadedPages}
            loadMoreSentinelRef={loadMoreSentinelRef}
            onLoadMore={loadMore}
          />
        );

        if (detailLayout === "split") {
          return (
            <SplitPane
              direction="vertical"
              storageKey={`deepsonar:traffic-vsplit:${scope}`}
              defaultRatio={44}
              minDesktopWidth={640}
              dividerLabel="调整流量列表与报文详情高度"
              primary={tableSection}
              secondary={selectedId ? (
                <TrafficEvidenceDetailPane
                  id={detailPanelId}
                  sectionRef={detailSectionRef}
                  headingRef={detailHeadingRef}
                  detail={detail}
                  loading={detailLoading}
                  rawPayload={rawPayload}
                  rawLoading={rawLoading}
                  rawError={rawError}
                  onClose={() => closeDetail({ restoreFocus: true })}
                  onDeleted={loadList}
                  standalone
                />
              ) : (
                <div className="ds-traffic-empty-inspector">
                  点击上方任意一条流量记录，在此并排查看请求与响应报文。
                </div>
              )}
            />
          );
        }

        return tableSection;
      })()}

      {selectedId && detailLayout === "inline" && !selectedInVisibleList && (
        <TrafficEvidenceDetailPane
          id={detailPanelId}
          sectionRef={detailSectionRef}
          headingRef={detailHeadingRef}
          detail={detail}
          loading={detailLoading}
          rawPayload={rawPayload}
          rawLoading={rawLoading}
          rawError={rawError}
          onClose={() => closeDetail({ restoreFocus: true })}
          onDeleted={loadList}
          standalone
        />
      )}

      <UndoBar
        open={undoFilter !== null}
        message="已重置流量筛选条件"
        onUndo={() => {
          if (undoFilter) {
            setFilter(undoFilter.filter);
            setSearchParams((prev) => writeTrafficScopeToParams(prev, scope, undoFilter.scope), { replace: true });
          }
        }}
        onDismiss={() => setUndoFilter(null)}
      />
    </div>
  );
}
