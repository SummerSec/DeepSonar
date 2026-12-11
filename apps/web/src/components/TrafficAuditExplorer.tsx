import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { SearchableSelect } from "../SearchableSelect";
import {
  CAPTURE_STATE_COPY,
  buildTrafficEvidenceTaskLink,
  trafficAuditApi,
  type TrafficEvidenceRecord,
  type TrafficQueryResponse,
  type TrafficRawPayloadResponse,
} from "../traffic-audit-api";

const PROTOCOL_OPTIONS = [
  { value: "", label: "全部协议" },
  { value: "http", label: "HTTP" },
  { value: "https", label: "HTTPS" },
  { value: "sse", label: "SSE" },
  { value: "ws", label: "WS" },
  { value: "wss", label: "WSS" },
  { value: "dns_udp", label: "DNS (UDP)" },
  { value: "dns_tcp", label: "DNS (TCP)" },
  { value: "doh_dot", label: "DoH/DoT" },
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
  const [agentFilter, setAgentFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [data, setData] = useState<TrafficQueryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(initialEvidenceId ?? null);
  const [detail, setDetail] = useState<TrafficEvidenceRecord | null>(null);
  const [rawPayload, setRawPayload] = useState<TrafficRawPayloadResponse | null>(null);
  const [rawError, setRawError] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);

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
        agent_instance_id: agentFilter || undefined,
        q: searchQuery || undefined,
        limit: 50,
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
  }, [scope, projectId, canvasId, protocol, captureStatus, trafficClass, targetHost, proxyOrEgressIp, agentFilter, searchQuery]);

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
  }, [selectedId]);

  const stateMeta = data ? CAPTURE_STATE_COPY[data.capture_state] : null;

  return (
    <div className="flex flex-col gap-4">
      {stateMeta && (
        <div
          className={`rounded-xl px-4 py-3 text-[12px] ring-1 ${
            stateMeta.tone === "danger"
              ? "bg-red-500/10 text-red-200 ring-red-500/30"
              : stateMeta.tone === "warn"
                ? "bg-amber-500/10 text-amber-200 ring-amber-500/30"
                : "bg-white/[.03] text-zinc-300 ring-white/[.08]"
          }`}
        >
          <div className="font-medium">{stateMeta.label}</div>
          <div className="mt-0.5 text-[11px] opacity-80">{stateMeta.hint}</div>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <div className="w-40">
          <SearchableSelect label="协议" placeholder="全部协议" value={protocol} onChange={setProtocol} options={PROTOCOL_OPTIONS} />
        </div>
        <div className="w-44">
          <SearchableSelect label="采集状态" placeholder="全部采集状态" value={captureStatus} onChange={setCaptureStatus} options={CAPTURE_STATUS_OPTIONS} />
        </div>
        <div className="w-40">
          <SearchableSelect label="流量类型" placeholder="全部流量类型" value={trafficClass} onChange={setTrafficClass} options={TRAFFIC_CLASS_OPTIONS} />
        </div>
        <input
          value={targetHost}
          onChange={(e) => setTargetHost(e.target.value)}
          placeholder="目标域名 / Host"
          className="theme-input-surface h-9 rounded-lg px-3 text-[12px] text-zinc-200"
        />
        <input
          value={proxyOrEgressIp}
          onChange={(e) => setProxyOrEgressIp(e.target.value)}
          placeholder="代理或出口 IP"
          className="theme-input-surface h-9 rounded-lg px-3 text-[12px] text-zinc-200"
        />
        <input
          value={agentFilter}
          onChange={(e) => setAgentFilter(e.target.value)}
          placeholder="Agent 实例（__unknown__ 查未知）"
          className="theme-input-surface h-9 rounded-lg px-3 text-[12px] text-zinc-200"
        />
        <input
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索路径或证据 ID"
          className="theme-input-surface h-9 rounded-lg px-3 text-[12px] text-zinc-200"
        />
        {data && <span className="ml-auto font-mono text-[11px] text-zinc-500">共 {data.total} 条</span>}
      </div>

      {error ? (
        <div className="rounded-xl bg-red-500/10 p-4 text-[12px] text-red-300 ring-1 ring-red-500/25">
          流量证据加载失败：{error}
        </div>
      ) : loading ? (
        <div className="p-8 text-center font-mono text-[12px] text-zinc-500">正在加载网络流量证据…</div>
      ) : !data || data.items.length === 0 ? (
        <div className="rounded-xl bg-white/[.02] p-8 text-center text-[12px] text-zinc-500 ring-1 ring-white/[.06]">
          {stateMeta ? `${stateMeta.label}：${stateMeta.hint}` : "当前筛选下没有流量记录"}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl ring-1 ring-white/[.07]">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead className="bg-white/[.03] font-mono text-[10px] uppercase text-zinc-500">
              <tr>
                <th className="px-3 py-2">时间</th>
                <th className="px-3 py-2">协议 / 类型</th>
                <th className="px-3 py-2">目标</th>
                <th className="px-3 py-2">归属（Job / Agent）</th>
                <th className="px-3 py-2">采集状态</th>
                <th className="px-3 py-2">路径（目标 IP / 出口 IP）</th>
                <th className="px-3 py-2">来源任务</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[.05]">
              {data.items.map((item) => {
                const active = selectedId === item.id;
                return (
                  <tr
                    key={item.id}
                    onClick={() => setSelectedId(active ? null : item.id)}
                    className={`cursor-pointer transition-colors ${active ? "bg-white/[.06]" : "hover:bg-white/[.03]"}`}
                  >
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-zinc-400">
                      {item.observed_at}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px]">
                      <span className="text-zinc-200">{item.protocol.toUpperCase()}</span>
                      <span className="ml-1.5 text-zinc-500">{item.traffic_class}</span>
                    </td>
                    <td className="max-w-[260px] truncate px-3 py-2 font-mono text-[11px] text-zinc-200">
                      {item.method ? `${item.method} ` : ""}
                      {item.target_host ?? "—"}
                      {item.target_port ? `:${item.target_port}` : ""}
                      {item.path_query ? item.path_query : ""}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-zinc-400">
                      <div>job:{item.job_id.slice(0, 8)} / att:{item.attempt_id.slice(0, 8)}</div>
                      <div className="text-[10px] text-zinc-500">
                        {item.agent_instance_id ? `${item.agent_instance_id} (${item.attribution_status})` : "归属未知"}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px]">
                      <span className={item.capture_status === "complete" ? "text-emerald-300" : "text-amber-300"}>
                        {item.capture_status}
                      </span>
                      {item.visibility_reason && <div className="text-[10px] text-zinc-500">{item.visibility_reason}</div>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-zinc-400">
                      {item.observed_target_ip} → {item.observed_egress_ip}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-[11px]" onClick={(e) => e.stopPropagation()}>
                      <Link
                        to={buildTrafficEvidenceTaskLink(item.project_id, item.canvas_id, item.id)}
                        className="text-acc-300 hover:underline"
                      >
                        打开任务证据
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {selectedId && (
        <div className="rounded-xl bg-white/[.025] p-4 ring-1 ring-white/[.08]">
          <div className="flex items-center justify-between gap-2">
            <div className="font-mono text-[12px] text-zinc-200">证据 ID：{selectedId}</div>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="rounded-md bg-white/[.05] px-2.5 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
            >
              收起
            </button>
          </div>
          {detail && (
            <div className="mt-3 grid gap-3 text-[11px] text-zinc-300 md:grid-cols-2">
              <div className="theme-surface rounded-lg p-3 font-mono">
                <div className="mb-1 text-zinc-500">路径证据（域名 / 代理 / 目标 IP / 出口 IP 分开标注）</div>
                <pre className="overflow-x-auto whitespace-pre-wrap">{JSON.stringify(detail.path_evidence, null, 2)}</pre>
              </div>
              <div className="theme-surface rounded-lg p-3 font-mono">
                <div className="mb-1 text-zinc-500">
                  原文可见性：{detail.raw_visibility ?? "unknown"}（{detail.blob_bytes} bytes）
                </div>
                {rawLoading ? (
                  <div className="text-zinc-500">正在加载原文…</div>
                ) : rawError ? (
                  <div className="text-amber-300">原文不可读取：{rawError}</div>
                ) : rawPayload ? (
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap">{JSON.stringify(rawPayload.payload, null, 2)}</pre>
                ) : (
                  <div className="text-zinc-500">本条记录仅保留元数据或原文已过期/删除。</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
