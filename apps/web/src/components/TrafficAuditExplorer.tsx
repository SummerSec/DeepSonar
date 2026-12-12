import { Fragment, useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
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
  INITIAL_BURP_FILTER,
  STATIC_EXTENSIONS_CSV,
  TrafficBurpFilterBar,
  type BurpFilterState,
} from "./TrafficBurpFilterBar";
import { TrafficEvidenceDetailPane } from "./TrafficEvidenceDetailPane";

const MATCH_LOCATION_LABEL: Record<string, string> = {
  url: "URL",
  req_headers: "请求头",
  req_body: "请求体",
  resp_headers: "响应头",
  resp_body: "响应体",
};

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
  const [filter, setFilter] = useState<BurpFilterState>(INITIAL_BURP_FILTER);
  const [limit, setLimit] = useState(50);
  const [refreshTick, setRefreshTick] = useState(0);

  const [data, setData] = useState<TrafficQueryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(initialEvidenceId ?? null);
  const [detail, setDetail] = useState<TrafficEvidenceRecord | null>(null);
  const [rawPayload, setRawPayload] = useState<TrafficRawPayloadResponse | null>(null);
  const [rawError, setRawError] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);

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
        job_id: filter.jobFilter.trim() || undefined,
        attempt_id: filter.attemptFilter.trim() || undefined,
        from: filter.fromTime.trim() || undefined,
        to: filter.toTime.trim() || undefined,
        limit,
      })
      .then((res) => {
        if (!cancelled) setData(res);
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
  }, [scope, projectId, canvasId, filter, limit, refreshTick]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setRawPayload(null);
      setRawError(null);
      return;
    }
    let cancelled = false;
    setRawLoading(true);
    setRawError(null);
    setRawPayload(null);
    trafficAuditApi
      .detail(selectedId)
      .then(async (rec) => {
        if (cancelled) return;
        setDetail(rec);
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
        if (!cancelled) setRawError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setRawLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, refreshTick]);

  const resetFilters = () => {
    setFilter(INITIAL_BURP_FILTER);
    setLimit(50);
  };

  const stateMeta = data ? CAPTURE_STATE_COPY[data.capture_state] : null;
  const incompleteCount = data ? data.items.filter((i) => i.capture_status !== "complete").length : 0;
  const unknownAttributionCount = data ? data.items.filter((i) => i.attribution_status === "unknown").length : 0;
  const totalBytesCaptured = data ? data.sessions.reduce((sum, s) => sum + s.bytes_captured, 0) : 0;
  const alertedSessions = data ? data.sessions.filter((s) => s.alert_code || s.records_dropped > 0) : [];

  return (
    <div className="flex flex-col gap-4">
      {/* KPI Dashboard Strip */}
      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        <div className="theme-surface rounded-xl px-3.5 py-3 ring-1 ring-white/[.07]">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">采集状态</div>
          <div className={`mt-1 text-[13px] font-medium ${stateMeta?.tone === "danger" ? "text-red-300" : stateMeta?.tone === "warn" ? "text-amber-300" : "text-zinc-100"}`}>
            {stateMeta?.label ?? "加载中…"}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-500">{stateMeta?.hint ?? ""}</div>
        </div>
        <div className="theme-surface rounded-xl px-3.5 py-3 ring-1 ring-white/[.07]">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">匹配流量记录</div>
          <div className="mt-1 font-mono text-[18px] font-semibold text-zinc-100">{data ? data.total : "—"}</div>
          <div className="mt-0.5 text-[11px] text-zinc-500">
            当前页展示 {data?.items.length ?? 0} 条 · 归属未知 {unknownAttributionCount} 条
          </div>
        </div>
        <div className="theme-surface rounded-xl px-3.5 py-3 ring-1 ring-white/[.07]">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">缺口与异常记录</div>
          <div className={`mt-1 font-mono text-[18px] font-semibold ${incompleteCount > 0 ? "text-amber-300" : "text-emerald-300"}`}>
            {data ? incompleteCount : "—"}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-500">含中断、截断、明文不可见与失败</div>
        </div>
        <div className="theme-surface rounded-xl px-3.5 py-3 ring-1 ring-white/[.07]">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">采集会话与原文占用</div>
          <div className="mt-1 font-mono text-[18px] font-semibold text-zinc-100">
            {data ? `${data.sessions.length} 会话` : "—"}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-500">
            已落盘 {formatBytesCompact(totalBytesCaptured)} · 告警 {alertedSessions.length} 项
          </div>
        </div>
      </div>

      {alertedSessions.length > 0 && (
        <div className="rounded-xl bg-amber-500/10 px-4 py-2.5 text-[12px] text-amber-200 ring-1 ring-amber-500/30">
          {alertedSessions.map((s) => (
            <div key={s.id} className="font-mono text-[11px]">
              [会话告警 {s.status}] job:{s.job_id.slice(0, 8)} / att:{s.attempt_id.slice(0, 8)} — {s.alert_message ?? s.alert_code}（丢弃 {s.records_dropped} 条）
            </div>
          ))}
        </div>
      )}

      {/* Burp-Aligned Filter & Search Bar */}
      <TrafficBurpFilterBar
        value={filter}
        facets={data?.facets}
        onChange={setFilter}
        onReset={resetFilters}
        onRefresh={loadList}
        total={data?.total ?? null}
      />

      {error ? (
        <div className="rounded-xl bg-red-500/10 p-4 text-[12px] text-red-300 ring-1 ring-red-500/25">
          流量证据加载失败：{error}
        </div>
      ) : loading ? (
        <div className="p-8 text-center font-mono text-[12px] text-zinc-500">正在加载网络流量证据…</div>
      ) : !data || data.items.length === 0 ? (
        <div className="theme-surface rounded-xl p-8 text-center text-[12px] text-zinc-500 ring-1 ring-white/[.06]">
          {stateMeta ? `${stateMeta.label}：${stateMeta.hint}` : "当前筛选下没有流量记录"}
        </div>
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl ring-1 ring-white/[.07]">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead className="bg-white/[.03] font-mono text-[10px] uppercase text-zinc-500">
                <tr>
                  <th className="px-2.5 py-2">时间</th>
                  <th className="px-2.5 py-2">协议</th>
                  <th className="px-2.5 py-2">请求目标</th>
                  <th className="px-2.5 py-2">状态</th>
                  <th className="px-2.5 py-2">归属</th>
                  <th className="px-2.5 py-2">采集</th>
                  <th className="px-2.5 py-2">路径（目标 → 出口）</th>
                  <th className="px-2.5 py-2">任务</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[.05]">
                {data.items.map((item) => {
                  const active = selectedId === item.id;
                  return (
                    <Fragment key={item.id}>
                      <tr
                        onClick={() => setSelectedId(active ? null : item.id)}
                        className={`cursor-pointer transition-colors ${active ? "bg-white/[.07]" : "hover:bg-white/[.03]"}`}
                      >
                        <td title={item.observed_at} className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px] text-zinc-400">
                          {item.observed_at.slice(11, 19)}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px]">
                          <span className="rounded bg-white/[.06] px-1.5 py-0.5 text-zinc-200">{item.protocol.toUpperCase()}</span>
                          <div className="mt-0.5 text-[10px] text-zinc-500">{item.traffic_class}</div>
                        </td>
                        <td
                          title={`${item.method ? `${item.method} ` : ""}${item.target_host ?? ""}${item.target_port ? `:${item.target_port}` : ""}${item.path_query ?? ""}`}
                          className="max-w-[230px] px-2.5 py-2 font-mono text-[11px] text-zinc-200"
                        >
                          <div className="truncate">
                            {item.method ? `${item.method} ` : ""}
                            {item.target_host ?? "—"}
                            {item.target_port ? `:${item.target_port}` : ""}
                            {item.path_query ? item.path_query : ""}
                          </div>
                          {item.matched_in && item.matched_in.length > 0 && (
                            <div className="mt-0.5 flex flex-wrap gap-1">
                              {item.matched_in.map((loc) => (
                                <span key={loc} className="rounded bg-acc-400/20 px-1 py-0.5 text-[9px] text-acc-300">
                                  命中:{MATCH_LOCATION_LABEL[loc] ?? loc}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px] text-zinc-300">
                          {item.status_code ?? (item.dns_evidence ? String(item.dns_evidence.rcode ?? "—") : "—")}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px] text-zinc-400">
                          <div className={item.attribution_status === "unknown" ? "text-amber-300" : "text-zinc-200"}>
                            {item.agent_instance_id ?? "归属未知"}
                          </div>
                          <div className="text-[10px] text-zinc-500">
                            {item.job_id.slice(0, 8)}/{item.attempt_id.slice(0, 6)}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px]">
                          <span className={item.capture_status === "complete" ? "text-emerald-300" : "text-amber-300"}>
                            {item.capture_status}
                          </span>
                          {item.visibility_reason && <div className="max-w-[130px] truncate text-[10px] text-zinc-500">{item.visibility_reason}</div>}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px] text-zinc-400">
                          <span className={item.observed_target_ip === "unknown" ? "text-amber-300" : ""}>
                            {item.observed_target_ip}
                          </span>
                          {" → "}
                          {item.observed_egress_ip}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2 text-[11px]" onClick={(e) => e.stopPropagation()}>
                          <Link
                            to={buildTrafficEvidenceTaskLink(item.project_id, item.canvas_id, item.id)}
                            className="text-acc-300 hover:underline"
                          >
                            打开
                          </Link>
                        </td>
                      </tr>
                      {active && (
                        <tr>
                          <td colSpan={8} className="p-3">
                            <TrafficEvidenceDetailPane
                              detail={detail}
                              rawPayload={rawPayload}
                              rawLoading={rawLoading}
                              rawError={rawError}
                              onClose={() => setSelectedId(null)}
                              onDeleted={loadList}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {data.has_more && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setLimit((n) => Math.min(200, n + 50))}
                className="rounded-full bg-white/[.05] px-4 py-1.5 font-mono text-[11px] text-acc-300 ring-1 ring-acc-400/25 hover:bg-white/[.1]"
              >
                加载更多（当前 {data.items.length} / {data.total}）
              </button>
            </div>
          )}
        </>
      )}

      {selectedId && (!data || !data.items.some((i) => i.id === selectedId)) && (
        <TrafficEvidenceDetailPane
          detail={detail}
          rawPayload={rawPayload}
          rawLoading={rawLoading}
          rawError={rawError}
          onClose={() => setSelectedId(null)}
          onDeleted={loadList}
        />
      )}
    </div>
  );
}
