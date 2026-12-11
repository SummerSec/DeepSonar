import { Fragment, useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { SearchableSelect } from "../SearchableSelect";
import {
  CAPTURE_STATE_COPY,
  buildTrafficEvidenceTaskLink,
  formatBytesCompact,
  trafficAuditApi,
  type TrafficEvidenceRecord,
  type TrafficQueryResponse,
  type TrafficRawPayloadResponse,
} from "../traffic-audit-api";
import { TrafficEvidenceDetailPane } from "./TrafficEvidenceDetailPane";

const PROTOCOL_OPTIONS = [
  { value: "", label: "全部协议" },
  { value: "http", label: "HTTP" },
  { value: "https", label: "HTTPS" },
  { value: "sse", label: "SSE" },
  { value: "ws", label: "WS" },
  { value: "wss", label: "WSS" },
  { value: "dns_udp", label: "DNS (UDP)" },
  { value: "dns_tcp", label: "DNS (TCP)" },
  { value: "doh_dot", label: "DoH / DoT" },
  { value: "unknown", label: "未知协议" },
];

const CAPTURE_STATUS_OPTIONS = [
  { value: "", label: "全部采集状态" },
  { value: "complete", label: "完整 (complete)" },
  { value: "truncated", label: "截断 (truncated)" },
  { value: "interrupted", label: "中断 (interrupted)" },
  { value: "plaintext_unavailable", label: "明文不可见" },
  { value: "capture_failed", label: "采集失败" },
  { value: "expired", label: "已过期" },
  { value: "deleted", label: "已删除" },
];

const TRAFFIC_CLASS_OPTIONS = [
  { value: "", label: "全部流量类型" },
  { value: "target", label: "目标流量" },
  { value: "platform_control", label: "平台控制面" },
  { value: "model_gateway", label: "模型网关" },
  { value: "dns", label: "DNS" },
  { value: "other", label: "其他" },
];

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
  const [protocol, setProtocol] = useState("");
  const [captureStatus, setCaptureStatus] = useState("");
  const [trafficClass, setTrafficClass] = useState("");
  const [targetHost, setTargetHost] = useState("");
  const [proxyOrEgressIp, setProxyOrEgressIp] = useState("");
  const [jobFilter, setJobFilter] = useState("");
  const [attemptFilter, setAttemptFilter] = useState("");
  const [agentFilter, setAgentFilter] = useState("");
  const [fromTime, setFromTime] = useState("");
  const [toTime, setToTime] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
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
    trafficAuditApi
      .list(scope, { projectId, canvasId }, {
        protocol: protocol || undefined,
        capture_status: captureStatus || undefined,
        traffic_class: trafficClass || undefined,
        target_host: targetHost || undefined,
        proxy_or_egress_ip: proxyOrEgressIp || undefined,
        job_id: jobFilter || undefined,
        attempt_id: attemptFilter || undefined,
        agent_instance_id: agentFilter || undefined,
        from: fromTime || undefined,
        to: toTime || undefined,
        q: searchQuery || undefined,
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
  }, [scope, projectId, canvasId, protocol, captureStatus, trafficClass, targetHost, proxyOrEgressIp, jobFilter, attemptFilter, agentFilter, fromTime, toTime, searchQuery, limit, refreshTick]);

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
    setProtocol("");
    setCaptureStatus("");
    setTrafficClass("");
    setTargetHost("");
    setProxyOrEgressIp("");
    setJobFilter("");
    setAttemptFilter("");
    setAgentFilter("");
    setFromTime("");
    setToTime("");
    setSearchQuery("");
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

      {/* Filter Bar */}
      <div className="theme-surface flex flex-wrap items-center gap-2 rounded-xl p-3 ring-1 ring-white/[.07]">
        <SearchableSelect label="协议" placeholder="全部协议" value={protocol} onChange={setProtocol} options={PROTOCOL_OPTIONS} />
        <SearchableSelect label="采集状态" placeholder="全部状态" value={captureStatus} onChange={setCaptureStatus} options={CAPTURE_STATUS_OPTIONS} />
        <SearchableSelect label="流量类型" placeholder="全部类型" value={trafficClass} onChange={setTrafficClass} options={TRAFFIC_CLASS_OPTIONS} />
        <input value={targetHost} onChange={(e) => setTargetHost(e.target.value)} placeholder="目标域名" className="theme-input-surface h-8 w-32 rounded-lg px-2.5 text-[12px] text-zinc-200" />
        <input value={proxyOrEgressIp} onChange={(e) => setProxyOrEgressIp(e.target.value)} placeholder="代理 / 出口 IP" className="theme-input-surface h-8 w-32 rounded-lg px-2.5 text-[12px] text-zinc-200" />
        <input value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)} placeholder="Agent / __unknown__" className="theme-input-surface h-8 w-36 rounded-lg px-2.5 text-[12px] text-zinc-200" />
        <input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="搜索路径 / Job / 证据 ID" className="theme-input-surface h-8 min-w-[160px] flex-1 rounded-lg px-2.5 text-[12px] text-zinc-200" />
        <details className="contents">
          <summary className="cursor-pointer list-none rounded-lg bg-white/[.05] px-2.5 py-1.5 text-[11px] text-zinc-300 hover:bg-white/[.1]">
            高级筛选
          </summary>
          <input value={jobFilter} onChange={(e) => setJobFilter(e.target.value)} placeholder="Job UUID" className="theme-input-surface h-8 w-36 rounded-lg px-2.5 text-[12px] text-zinc-200" />
          <input value={attemptFilter} onChange={(e) => setAttemptFilter(e.target.value)} placeholder="Attempt UUID" className="theme-input-surface h-8 w-36 rounded-lg px-2.5 text-[12px] text-zinc-200" />
          <input value={fromTime} onChange={(e) => setFromTime(e.target.value)} placeholder="起始 ISO 时间" className="theme-input-surface h-8 w-40 rounded-lg px-2.5 text-[12px] text-zinc-200" />
          <input value={toTime} onChange={(e) => setToTime(e.target.value)} placeholder="结束 ISO 时间" className="theme-input-surface h-8 w-40 rounded-lg px-2.5 text-[12px] text-zinc-200" />
        </details>
        <button type="button" onClick={resetFilters} className="h-8 rounded-lg bg-white/[.05] px-3 text-[11px] text-zinc-300 hover:bg-white/[.1]">
          重置
        </button>
        <button type="button" onClick={loadList} className="h-8 rounded-lg bg-white/[.05] px-3 text-[11px] text-zinc-300 hover:bg-white/[.1]">
          刷新
        </button>
      </div>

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
                          className="max-w-[210px] truncate px-2.5 py-2 font-mono text-[11px] text-zinc-200"
                        >
                          {item.method ? `${item.method} ` : ""}
                          {item.target_host ?? "—"}
                          {item.target_port ? `:${item.target_port}` : ""}
                          {item.path_query ? item.path_query : ""}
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
