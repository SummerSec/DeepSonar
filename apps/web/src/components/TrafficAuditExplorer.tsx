import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  CAPTURE_STATE_COPY,
  buildTrafficEvidenceTaskLink,
  formatBytesCompact,
  trafficAuditApi,
  type TrafficEvidenceRecord,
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
import {
  TRAFFIC_SESSION_SAMPLE_LIMIT,
  TrafficSessionAlertBanner,
  isAlertedTrafficSession,
} from "./TrafficSessionAlertBanner";
import { TrafficSearchWindowNotice, formatTrafficEmptyStateMessage } from "./TrafficSearchWindowNotice";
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

type TrafficPresetId = "all" | "target_errors" | "target_only" | "capture_issues";

function detectTrafficPreset(filter: BurpFilterState): TrafficPresetId {
  if (filter.captureStatuses.length > 0 && filter.captureStatuses.includes("truncated")) return "capture_issues";
  if (filter.trafficClasses.length === 1 && filter.trafficClasses[0] === "target" && filter.statusClasses.includes("4xx") && filter.statusClasses.includes("5xx")) return "target_errors";
  if (filter.trafficClasses.length === 1 && filter.trafficClasses[0] === "target" && filter.statusClasses.length === 0) return "target_only";
  return "all";
}

const MATCH_LOCATION_LABEL: Record<string, string> = {
  url: "URL",
  req_headers: "请求头",
  req_body: "请求体",
  resp_headers: "响应头",
  resp_body: "响应体",
};

const CAPTURE_STATUS_LABEL: Record<string, string> = {
  complete: "完整",
  truncated: "截断",
  interrupted: "中断",
  handshake_only: "仅握手",
  control_frames_omitted: "略控制帧",
  capture_failed: "采集失败",
  plaintext_unavailable: "明文不可见",
  expired: "已过期",
  deleted: "已删除",
};

const TRAFFIC_CLASS_LABEL: Record<string, string> = {
  target: "目标流量",
  platform_control: "平台控制",
  model_gateway: "模型网关",
  dns: "DNS",
  other: "其他",
};

function statusBadgeTone(code: number | null): string {
  if (code === null) return "is-muted";
  if (code >= 200 && code < 300) return "is-ok";
  if (code >= 300 && code < 400) return "is-info";
  if (code >= 400 && code < 500) return "is-warn";
  return "is-danger";
}

function preferredScrollBehavior(): ScrollBehavior {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return "auto";
  }
  return "smooth";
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
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [renderedSortDir, setRenderedSortDir] = useState<"asc" | "desc">("desc");
  const [limit, setLimit] = useState(50);
  const [refreshTick, setRefreshTick] = useState(0);

  const [data, setData] = useState<TrafficQueryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
    setLimit(50);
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

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const mergedHideExt = [
      filter.hideStatic ? STATIC_EXTENSIONS_CSV : "",
      filter.hideExtensions.trim(),
    ].filter(Boolean).join(",");

    trafficAuditApi
      .list(scope, { projectId, canvasId }, {
        history_tab: filter.historyTab !== "all" ? filter.historyTab : undefined,
        in_scope_only: filter.inScopeOnly || undefined,
        has_params: filter.hasParams || undefined,
        methods: filter.methods.length ? filter.methods.join(",") : undefined,
        status_classes: filter.statusClasses.length ? filter.statusClasses.join(",") : undefined,
        mime_types: filter.mimeTypes.length ? filter.mimeTypes.join(",") : undefined,
        show_extensions: filter.showExtensions.trim() || undefined,
        hide_extensions: mergedHideExt || undefined,
        q: filter.q.trim() || undefined,
        search_in: filter.q.trim() ? filter.searchIn.join(",") : undefined,
        regex: filter.q.trim() && filter.regex ? true : undefined,
        case_sensitive: filter.q.trim() && filter.caseSensitive ? true : undefined,
        negative_search: filter.q.trim() && filter.negativeSearch ? true : undefined,
        protocols: filter.protocols.length ? filter.protocols.join(",") : undefined,
        capture_statuses: filter.captureStatuses.length ? filter.captureStatuses.join(",") : undefined,
        traffic_classes: filter.trafficClasses.length ? filter.trafficClasses.join(",") : undefined,
        target_hosts: filter.targetHosts.length ? filter.targetHosts.join(",") : undefined,
        target_ips: filter.targetIps.length ? filter.targetIps.join(",") : undefined,
        egress_ips: filter.egressIps.length ? filter.egressIps.join(",") : undefined,
        agent_instance_ids: filter.agentInstanceIds.length ? filter.agentInstanceIds.join(",") : undefined,
        project_ids: scope === "global" && scopeSelection.projectIds.length ? scopeSelection.projectIds.join(",") : undefined,
        canvas_ids: scope !== "task" && scopeSelection.canvasIds.length ? scopeSelection.canvasIds.join(",") : undefined,
        job_ids: scopeSelection.jobIds.length ? scopeSelection.jobIds.join(",") : undefined,
        attempt_ids: scopeSelection.attemptIds.length ? scopeSelection.attemptIds.join(",") : undefined,
        from: filter.fromTime.trim() || undefined,
        to: filter.toTime.trim() || undefined,
        sort_dir: sortDir,
        limit,
      })
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setRenderedSortDir(sortDir);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, projectId, canvasId, scopeKey, filter, sortDir, limit, refreshTick]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailLoading(false);
      setRawPayload(null);
      setRawError(null);
      return;
    }
    let cancelled = false;
    setDetail(null);
    setDetailLoading(true);
    setRawLoading(true);
    setRawError(null);
    setRawPayload(null);
    trafficAuditApi
      .detail(selectedId)
      .then(async (rec) => {
        if (cancelled) return;
        setDetail(rec);
        setDetailLoading(false);
        if (rec.raw_visibility === "available") {
          try {
            const raw = await trafficAuditApi.raw(selectedId);
            if (!cancelled) setRawPayload(raw);
          } catch (err) {
            if (!cancelled) setRawError(err instanceof Error ? err.message : String(err));
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailLoading(false);
          setRawError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setRawLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, refreshTick]);

  // 激活某行详情后，将焦点交接至紧随该行展开的详情标题，仅在详情超出视口边缘时轻柔对齐
  useEffect(() => {
    if (!selectedId || detailFocusSeq === 0) return;
    const section = detailSectionRef.current;
    const heading = detailHeadingRef.current;
    section?.scrollIntoView?.({ behavior: preferredScrollBehavior(), block: "nearest" });
    heading?.focus?.({ preventScroll: true });
  }, [selectedId, detailFocusSeq]);

  // 详情与原文加载完成高度变化后，若底部贴近视口外沿则顺带对齐
  useEffect(() => {
    if (!selectedId || detailLoading || rawLoading) return;
    if (detail?.id !== selectedId && !rawError) return;
    if (pendingLoadedScrollIdRef.current !== selectedId) return;
    pendingLoadedScrollIdRef.current = null;
    detailSectionRef.current?.scrollIntoView?.({ behavior: preferredScrollBehavior(), block: "nearest" });
  }, [selectedId, detail?.id, detailLoading, rawLoading, rawError]);

  // 收起详情后将焦点交还至原触发行按钮
  useEffect(() => {
    if (selectedId !== null) return;
    const targetId = pendingRestoreFocusIdRef.current;
    if (!targetId) return;
    pendingRestoreFocusIdRef.current = null;
    const trigger = triggerRefs.current.get(targetId);
    if (!trigger || !trigger.isConnected) return;
    trigger.scrollIntoView?.({ behavior: preferredScrollBehavior(), block: "nearest" });
    trigger.focus?.({ preventScroll: true });
  }, [selectedId]);

  const resetFilters = () => {
    setUndoFilter({ filter, scope: scopeSelection });
    setFilter(INITIAL_BURP_FILTER);
    if (hasTrafficScopeSelection(scopeSelection)) {
      setSearchParams((prev) => writeTrafficScopeToParams(prev, scope, EMPTY_TRAFFIC_SCOPE), { replace: true });
    }
    setLimit(50);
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
  const scopeChips = useMemo(
    () => summarizeTrafficScopeChips(scope, scopeSelection, data?.facets),
    [scope, scopeSelection, data?.facets],
  );
  const activePreset = useMemo(() => detectTrafficPreset(filter), [filter]);
  const showCol = (key: string) => !hiddenCols.has(key);
  const visibleColCount = columns.filter((col) => showCol(col.key)).length;

  const stateMeta = data ? CAPTURE_STATE_COPY[data.capture_state] : null;
  const incompleteCount = data ? data.items.filter((i) => i.capture_status !== "complete").length : 0;
  const unknownAttributionCount = data ? data.items.filter((i) => i.attribution_status === "unknown").length : 0;
  const totalBytesCaptured = data ? data.sessions.reduce((sum, s) => sum + s.bytes_captured, 0) : 0;
  const alertedSessions = data ? data.sessions.filter(isAlertedTrafficSession) : [];
  const sessionWindowCapped = (data?.sessions.length ?? 0) >= TRAFFIC_SESSION_SAMPLE_LIMIT;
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
          >
            {stateMeta?.label ?? "加载中…"}
          </span>
          {stateMeta?.hint && <span className="traffic-kpi-meta">{stateMeta.hint}</span>}
        </div>
        <div className="traffic-kpi-cell">
          <span className="traffic-kpi-label">匹配记录</span>
          <span className="traffic-kpi-value">{data ? data.total : "—"}</span>
          <span className="traffic-kpi-meta">
            当前页 {data?.items.length ?? 0} · 未知归属 {unknownAttributionCount}
          </span>
        </div>
        <div className="traffic-kpi-cell">
          <span className="traffic-kpi-label">缺口与异常</span>
          <span className={`traffic-kpi-value ${data ? (incompleteCount > 0 ? "is-warn" : "is-ok") : ""}`}>
            {data ? incompleteCount : "—"}
          </span>
          <span className="traffic-kpi-meta">中断、截断或明文不可见</span>
        </div>
        <div className="traffic-kpi-cell">
          <span className="traffic-kpi-label">采集会话</span>
          <span
            className="traffic-kpi-value"
            title={sessionWindowCapped ? `仅统计按开始时间倒序返回的最近 ${TRAFFIC_SESSION_SAMPLE_LIMIT} 个采集会话` : undefined}
          >
            {data
              ? (sessionWindowCapped ? `最近 ${data.sessions.length} 会话` : `${data.sessions.length} 会话`)
              : "—"}
          </span>
          <span className="traffic-kpi-meta">
            {sessionWindowCapped
              ? `窗口内 ${formatBytesCompact(totalBytesCaptured)} · 告警 ${alertedSessions.length}`
              : `${formatBytesCompact(totalBytesCaptured)} · 告警 ${alertedSessions.length}`}
          </span>
        </div>
      </div>

      <TrafficSessionAlertBanner sessions={data?.sessions ?? []} />
      <TrafficSearchWindowNotice window={data?.search_window} />

      <TrafficBurpFilterBar
        value={filter}
        facets={data?.facets}
        scopeHeader={(
          <TrafficScopeFilterBar
            scope={scope}
            value={scopeSelection}
            facets={data?.facets}
            onChange={updateScope}
          />
        )}
        scopeChips={scopeChips}
        hasScopeFilter={hasTrafficScopeSelection(scopeSelection)}
        onChange={setFilter}
        onReset={resetFilters}
        onRefresh={loadList}
        total={data?.total ?? null}
      />

      <div className="ds-table-toolbar">
        <SavedViewPresetTabs
          layoutId={`traffic-preset-${scope}`}
          activeId={activePreset}
          onSelect={applyPreset}
          ariaLabel="流量筛选视图预设"
          presets={[
            { id: "all", label: "全部流量", count: data?.total },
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
          <div className={`flex flex-col gap-3${density === "compact" ? " ds-density-compact" : ""}`}>
            <div className="traffic-table-wrap">
              <div className="traffic-table-scroll">
                <table className="traffic-table">
                  <thead>
                    <tr>
                      <th aria-sort={renderedSortDir === "asc" ? "ascending" : "descending"}>
                        <button
                          type="button"
                          className="traffic-sort-btn"
                          onClick={() => setSortDir((cur) => (cur === "desc" ? "asc" : "desc"))}
                          aria-label={sortDir === "desc" ? "按时间降序排列，点击切换升序" : "按时间升序排列，点击切换降序"}
                          title={sortDir === "desc" ? "当前按时间倒序（最新在前），点击切为升序" : "当前按时间升序（最早在前），点击切为倒序"}
                        >
                          <span>时间</span>
                          <span aria-hidden="true" className="font-mono text-[11px]">{sortDir === "desc" ? "↓" : "↑"}</span>
                        </button>
                      </th>
                      {showCol("protocol") && <th>协议</th>}
                      <th>请求目标</th>
                      {showCol("status") && <th>状态</th>}
                      {scope !== "task" && showCol("source") && <th>{scope === "global" ? "来源" : "来源任务"}</th>}
                      {showCol("attribution") && <th>归属</th>}
                      {showCol("capture") && <th>采集</th>}
                      {showCol("path") && <th>路径（目标 → 出口）</th>}
                      <th className="traffic-col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => {
                      const active = selectedId === item.id;
                      const targetDisplay = `${item.method ? `${item.method} ` : ""}${item.target_host ?? "—"}${item.target_port ? `:${item.target_port}` : ""}${item.path_query ?? ""}`;
                      const pathDisplay = `${item.observed_target_ip} → ${item.observed_egress_ip}`;
                      return (
                        <Fragment key={item.id}>
                          <tr
                            onClick={() => {
                              if (typeof window !== "undefined" && window.getSelection?.()?.toString()) return;
                              if (active) closeDetail({ restoreFocus: true });
                              else openDetail(item.id);
                            }}
                            aria-selected={active}
                            className={`traffic-table-row ${active ? "is-selected" : ""}`}
                          >
                            <td title={item.observed_at} className="whitespace-nowrap font-mono text-[12px] text-[var(--muted)]">
                              {item.observed_at.slice(11, 19)}
                            </td>
                            {showCol("protocol") && (
                              <td className="whitespace-nowrap">
                                <span className="traffic-badge">{item.protocol.toUpperCase()}</span>
                                <div className="mt-1 text-[11px] text-[var(--muted)]">
                                  {TRAFFIC_CLASS_LABEL[item.traffic_class] ?? item.traffic_class}
                                </div>
                              </td>
                            )}
                            <td title={targetDisplay} className="traffic-col-target">
                              <div className="truncate font-mono text-[12px] text-[var(--text)]">
                                {item.method && <span className="mr-1.5 font-semibold text-[var(--accent)]">{item.method}</span>}
                                {item.target_host ?? "—"}
                                {item.target_port ? `:${item.target_port}` : ""}
                                {item.path_query ?? ""}
                              </div>
                              {item.matched_in && item.matched_in.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {item.matched_in.map((loc) => (
                                    <span key={loc} className="traffic-badge is-info text-[10px]">
                                      命中 {MATCH_LOCATION_LABEL[loc] ?? loc}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </td>
                            {showCol("status") && (
                              <td className="whitespace-nowrap">
                                <span className={`traffic-badge ${statusBadgeTone(item.status_code)}`}>
                                  {item.status_code ?? (item.dns_evidence ? String(item.dns_evidence.rcode ?? "—") : "—")}
                                </span>
                              </td>
                            )}
                            {scope !== "task" && showCol("source") && (
                              <td className="traffic-col-source" onClick={(e) => e.stopPropagation()}>
                                {scope === "global" && (
                                  <div className="truncate text-[12px] font-medium text-[var(--text)]" title={item.project_name ?? item.project_id}>
                                    {item.project_name ?? item.project_id.slice(0, 8)}
                                  </div>
                                )}
                                <Link
                                  to={buildTrafficEvidenceTaskLink(item.project_id, item.canvas_id, item.id)}
                                  className="block truncate text-[11px] text-[var(--muted)] hover:text-[var(--accent)]"
                                  title={item.canvas_title ?? item.canvas_id}
                                >
                                  {item.canvas_title ?? item.canvas_id.slice(0, 8)}
                                </Link>
                              </td>
                            )}
                            {showCol("attribution") && (
                              <td
                                className="whitespace-nowrap"
                                title={`Job ${item.job_id} / Attempt ${item.attempt_id}`}
                              >
                                <div className={`font-mono text-[12px] ${item.attribution_status === "unknown" ? "text-[var(--badge-warn)]" : "text-[var(--text)]"}`}>
                                  {item.agent_instance_id ?? "归属未知"}
                                </div>
                                <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
                                  {item.job_role_name ?? item.job_type ?? item.job_id.slice(0, 8)}
                                  {" · "}
                                  {item.attempt_no != null ? `#${item.attempt_no}` : item.attempt_id.slice(0, 6)}
                                </div>
                              </td>
                            )}
                            {showCol("capture") && (
                              <td className="whitespace-nowrap" title={item.capture_status}>
                                <span className={`traffic-badge ${item.capture_status === "complete" ? "is-ok" : "is-warn"}`}>
                                  {CAPTURE_STATUS_LABEL[item.capture_status] ?? item.capture_status}
                                </span>
                                {item.visibility_reason && (
                                  <div className="mt-0.5 max-w-[120px] truncate text-[11px] text-[var(--muted)]" title={item.visibility_reason}>
                                    {item.visibility_reason}
                                  </div>
                                )}
                              </td>
                            )}
                            {showCol("path") && (
                              <td title={pathDisplay} className="traffic-col-path whitespace-nowrap font-mono text-[12px] text-[var(--muted)]">
                                <div className="truncate">
                                  <span className={item.observed_target_ip === "unknown" ? "text-[var(--badge-warn)]" : "text-[var(--text)]"}>
                                    {item.observed_target_ip}
                                  </span>
                                  {" → "}
                                  <span>{item.observed_egress_ip}</span>
                                </div>
                              </td>
                            )}
                            <td className="traffic-col-actions" onClick={(e) => e.stopPropagation()}>
                              <div className="traffic-row-actions">
                                <button
                                  type="button"
                                  ref={(el) => {
                                    if (el) triggerRefs.current.set(item.id, el);
                                    else triggerRefs.current.delete(item.id);
                                  }}
                                  aria-expanded={active}
                                  aria-controls={active ? detailPanelId : undefined}
                                  aria-label={`${active ? "收起" : "查看"}流量详情：${targetDisplay}`}
                                  onClick={() => {
                                    if (active) closeDetail({ restoreFocus: false });
                                    else openDetail(item.id);
                                  }}
                                  className={`traffic-row-detail-btn ${active ? "is-active" : ""}`}
                                >
                                  {active ? "收起" : "详情"}
                                </button>
                                <Link
                                  to={buildTrafficEvidenceTaskLink(item.project_id, item.canvas_id, item.id)}
                                  className="ds-field-link text-[12px]"
                                  title="跳转到来源任务"
                                >
                                  任务
                                </Link>
                              </div>
                            </td>
                          </tr>
                          {active && detailLayout === "inline" && (
                            <tr className="traffic-detail-row">
                              <td colSpan={visibleColCount} className="traffic-detail-cell">
                                <div className="traffic-detail-inline-frame">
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
                                  />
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
            </div>

            {data.has_more && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => setLimit((n) => Math.min(200, n + 50))}
                  className="traffic-btn"
                >
                  加载更多（{data.items.length} / {data.total}）
                </button>
              </div>
            )}
          </div>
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
