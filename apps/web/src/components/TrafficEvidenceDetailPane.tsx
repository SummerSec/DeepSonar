import { useState } from "react";
import { Link } from "react-router-dom";
import {
  buildTrafficEvidenceTaskLink,
  decodeBase64Payload,
  formatBytesCompact,
  trafficAuditApi,
  type TrafficEvidenceRecord,
  type TrafficRawPayloadResponse,
} from "../traffic-audit-api";

export interface TrafficEvidenceDetailPaneProps {
  detail: TrafficEvidenceRecord | null;
  rawPayload: TrafficRawPayloadResponse | null;
  rawLoading: boolean;
  rawError: string | null;
  onClose: () => void;
  onDeleted: () => void;
}

type DecodedHttpPart = {
  method?: string;
  url?: string;
  status_code?: number | null;
  headers?: Array<[string, string]>;
  body_base64?: string | null;
};

type WsFrame = {
  from_client: boolean;
  opcode: string;
  payload_base64: string;
};

type SseEvent = {
  event?: string;
  id?: string;
  data: string;
};

function HeaderTable({ headers }: { headers?: Array<[string, string]> }) {
  if (!headers || headers.length === 0) {
    return <div className="text-[11px] text-zinc-500">无报文头</div>;
  }
  return (
    <div className="divide-y divide-white/[.05] rounded-md border border-white/[.06] font-mono text-[11px]">
      {headers.map(([k, v], idx) => (
        <div key={`${k}-${idx}`} className="grid grid-cols-[minmax(120px,180px)_1fr] gap-2 px-2.5 py-1">
          <span className="truncate text-zinc-400">{k}</span>
          <span className="break-all text-zinc-200">{v}</span>
        </div>
      ))}
    </div>
  );
}

function DecodedBodyBlock({ label, base64 }: { label: string; base64?: string | null }) {
  if (!base64) return <div className="text-[11px] text-zinc-500">{label}：空（或平台流量已剥离正文）</div>;
  const decoded = decodeBase64Payload(base64);
  return (
    <div className="mt-2">
      <div className="mb-1 flex items-center justify-between text-[10px] text-zinc-500">
        <span>{label}</span>
        <span>{decoded.isBinary ? "HEX 二进制" : "UTF-8"} · {formatBytesCompact(decoded.byteLength)}</span>
      </div>
      <pre className="theme-surface max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md p-2.5 font-mono text-[11px] text-zinc-200 ring-1 ring-white/[.06]">
        {decoded.text || "（空）"}
      </pre>
    </div>
  );
}

export function TrafficEvidenceDetailPane({
  detail,
  rawPayload,
  rawLoading,
  rawError,
  onClose,
  onDeleted,
}: TrafficEvidenceDetailPaneProps) {
  const [viewMode, setViewMode] = useState<"decoded" | "json">("decoded");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (!detail) return null;

  const payload = (rawPayload?.payload ?? null) as Record<string, unknown> | null;
  const reqPart = (payload?.request ?? null) as DecodedHttpPart | null;
  const respPart = (payload?.response ?? null) as DecodedHttpPart | null;
  const sseEvents = (payload?.sse_events ?? null) as SseEvent[] | null;
  const wsFrames = (payload?.ws_frames ?? null) as WsFrame[] | null;
  const wsClose = (payload?.ws_close ?? null) as { code: number | null; reason: string; abnormal: boolean } | null;
  const dnsData = (payload?.dns ?? detail.dns_evidence ?? null) as Record<string, unknown> | null;
  const transportData = (payload?.transport ?? null) as { protocol_hint?: string; bytes_sent: number; bytes_received: number } | null;

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(detail.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const downloadRaw = () => {
    if (!rawPayload) return;
    const blob = new Blob([JSON.stringify(rawPayload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `traffic-evidence-${detail.id.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const confirmDelete = async () => {
    const trimmed = deleteReason.trim();
    if (!trimmed) {
      setDeleteErr("请填写删除原因");
      return;
    }
    setDeleteBusy(true);
    setDeleteErr(null);
    try {
      await trafficAuditApi.deleteEvidence(detail.id, trimmed);
      setDeleteOpen(false);
      setDeleteReason("");
      onDeleted();
    } catch (err) {
      setDeleteErr(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteBusy(false);
    }
  };

  const pe = detail.path_evidence;
  const canDelete = detail.capture_status !== "deleted";

  return (
    <section aria-label="网络流量证据详情" className="theme-surface rounded-xl p-4 ring-1 ring-white/[.1]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[.07] pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-md bg-white/[.06] px-2 py-0.5 font-mono text-[11px] font-medium text-zinc-100">
            {detail.protocol.toUpperCase()}
          </span>
          <span className="rounded-md bg-white/[.04] px-2 py-0.5 font-mono text-[11px] text-zinc-400">
            {detail.traffic_class}
          </span>
          <span className={`rounded-md px-2 py-0.5 font-mono text-[11px] ${detail.capture_status === "complete" ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"}`}>
            {detail.capture_status}
          </span>
          <span className="font-mono text-[11px] text-zinc-400">ID: {detail.id}</span>
          <button
            type="button"
            onClick={() => void copyId()}
            className="rounded-md bg-white/[.05] px-2 py-0.5 text-[10px] text-zinc-300 hover:bg-white/[.1]"
          >
            {copied ? "已复制" : "复制 ID"}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={buildTrafficEvidenceTaskLink(detail.project_id, detail.canvas_id, detail.id)}
            className="rounded-md bg-white/[.05] px-2.5 py-1 text-[11px] text-acc-300 hover:bg-white/[.1]"
          >
            跳回来源任务
          </Link>
          {rawPayload && (
            <button
              type="button"
              onClick={downloadRaw}
              className="rounded-md bg-white/[.05] px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-white/[.1]"
            >
              下载原件 JSON
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={() => setDeleteOpen((v) => !v)}
              className="rounded-md bg-red-500/15 px-2.5 py-1 text-[11px] text-red-300 hover:bg-red-500/25"
            >
              删除原文
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-white/[.05] px-2.5 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
          >
            收起
          </button>
        </div>
      </div>

      {deleteOpen && (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-red-500/10 p-3 text-[12px] ring-1 ring-red-500/25">
          <span className="text-red-200">删除将清除 Blob 原文并写入审计日志（保留墓碑）：</span>
          <input
            value={deleteReason}
            onChange={(e) => setDeleteReason(e.target.value)}
            placeholder="填写删除原因（必填）"
            className="theme-input-surface h-8 min-w-[220px] flex-1 rounded-md px-2.5 text-[12px] text-zinc-100"
          />
          <button
            type="button"
            disabled={deleteBusy}
            onClick={() => void confirmDelete()}
            className="rounded-md bg-red-500/25 px-3 py-1 text-[11px] text-red-100 hover:bg-red-500/35 disabled:opacity-50"
          >
            {deleteBusy ? "删除中…" : "确认删除"}
          </button>
          {deleteErr && <span className="text-[11px] text-red-300">{deleteErr}</span>}
        </div>
      )}

      {/* Separated Path Evidence Grid */}
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-lg bg-white/[.025] p-2.5 ring-1 ring-white/[.06]">
          <div className="text-[10px] text-zinc-500">目标域名与端口</div>
          <div className="mt-1 truncate font-mono text-[11px] text-zinc-200">
            {pe.target_host ?? "未知"}{pe.target_port ? `:${pe.target_port}` : ""}
          </div>
        </div>
        <div className="rounded-lg bg-white/[.025] p-2.5 ring-1 ring-white/[.06]">
          <div className="flex items-center justify-between text-[10px] text-zinc-500">
            <span>DNS 候选</span>
            <span className="font-mono uppercase">{pe.evidence_sources?.dns_candidates ?? "none"}</span>
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-zinc-200">
            {pe.dns_candidates?.length ? pe.dns_candidates.join(", ") : "无记录"}
          </div>
        </div>
        <div className="rounded-lg bg-white/[.025] p-2.5 ring-1 ring-white/[.06]">
          <div className="flex items-center justify-between text-[10px] text-zinc-500">
            <span>配置代理跳 / 实测入口</span>
            <span className="font-mono uppercase">{pe.evidence_sources?.observed_proxy_entry ?? "unknown"}</span>
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-zinc-200">
            {pe.observed_proxy_entry ?? (pe.configured_proxy_hops?.length ? pe.configured_proxy_hops.join(" → ") : "直连 / 无")}
          </div>
        </div>
        <div className="rounded-lg bg-white/[.025] p-2.5 ring-1 ring-white/[.06]">
          <div className="flex items-center justify-between text-[10px] text-zinc-500">
            <span>实测目标 IP</span>
            <span className={`font-mono uppercase ${pe.observed_target_ip === "unknown" ? "text-amber-300" : "text-emerald-300"}`}>
              {pe.evidence_sources?.observed_target_ip ?? "unknown"}
            </span>
          </div>
          <div className={`mt-1 truncate font-mono text-[11px] ${pe.observed_target_ip === "unknown" ? "text-amber-300" : "text-zinc-200"}`}>
            {pe.observed_target_ip === "unknown" ? "未知（代理代连或未观测）" : pe.observed_target_ip}
          </div>
        </div>
        <div className="rounded-lg bg-white/[.025] p-2.5 ring-1 ring-white/[.06]">
          <div className="flex items-center justify-between text-[10px] text-zinc-500">
            <span>实测出口 IP</span>
            <span className="font-mono uppercase">{pe.evidence_sources?.observed_egress_ip ?? "unknown"}</span>
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-zinc-200">
            {pe.observed_egress_ip === "unknown" ? "未知" : pe.observed_egress_ip}
          </div>
        </div>
      </div>

      {/* Attribution + Visibility Metadata */}
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-zinc-400">
        <span>Job: <code className="text-zinc-200">{detail.job_id}</code></span>
        <span>Attempt: <code className="text-zinc-200">{detail.attempt_id}</code></span>
        <span>
          Agent 归属：<code className="text-zinc-200">{detail.agent_instance_id ? `${detail.agent_instance_id} (${detail.attribution_status})` : "归属未知"}</code>
        </span>
        <span>原文状态：<code className="text-zinc-200">{detail.raw_visibility ?? "unknown"}</code>（{formatBytesCompact(detail.blob_bytes)}）</span>
        <span>到期时间：<code className="text-zinc-200">{detail.expires_at}</code></span>
        {detail.visibility_reason && <span className="text-amber-300">缺口说明：{detail.visibility_reason}</span>}
      </div>

      {/* Protocol-Aware Raw Inspector */}
      <div className="mt-4">
        <div className="mb-2 flex items-center justify-between">
          <div className="text-[12px] font-medium text-zinc-200">原文证据与协议明细</div>
          {rawPayload && (
            <div className="flex items-center gap-1 rounded-full bg-white/[.04] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode("decoded")}
                className={`rounded-full px-2.5 py-0.5 ${viewMode === "decoded" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
              >
                协议解码视图
              </button>
              <button
                type="button"
                onClick={() => setViewMode("json")}
                className={`rounded-full px-2.5 py-0.5 ${viewMode === "json" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
              >
                原始 JSON
              </button>
            </div>
          )}
        </div>

        {rawLoading ? (
          <div className="rounded-lg bg-white/[.02] p-4 font-mono text-[11px] text-zinc-500">正在加载原文载荷…</div>
        ) : rawError ? (
          <div className="rounded-lg bg-amber-500/10 p-3 text-[12px] text-amber-200 ring-1 ring-amber-500/25">
            原文不可读取：{rawError}
          </div>
        ) : !rawPayload ? (
          <div className="rounded-lg bg-white/[.02] p-4 text-[12px] text-zinc-400 ring-1 ring-white/[.06]">
            {detail.capture_status === "deleted"
              ? `该条原文已被 ${detail.deleted_by ?? "操作员"} 删除（原因：${detail.deletion_reason ?? "无"}）。`
              : detail.capture_status === "expired"
                ? "该条原文超过保留期，已按策略清理。"
                : "本条记录仅保留连接与路径元数据（未解密、超上限截断或不支持的 L7 协议）。"}
          </div>
        ) : viewMode === "json" ? (
          <pre className="theme-surface max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg p-3 font-mono text-[11px] text-zinc-200 ring-1 ring-white/[.06]">
            {JSON.stringify(rawPayload.payload, null, 2)}
          </pre>
        ) : (
          <div className="space-y-3">
            {detail.traffic_class !== "target" && detail.traffic_class !== "dns" && (
              <div className="rounded-lg bg-white/[.03] px-3 py-2 text-[11px] text-zinc-400 ring-1 ring-white/[.07]">
                此记录属于 {detail.traffic_class} 平台通信：保留连接与调用记录，平台签发凭据与请求/响应体均不落入目标证据库。
              </div>
            )}

            {(reqPart || respPart) && (
              <div className="grid gap-3 lg:grid-cols-2">
                <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
                  <div className="mb-2 font-mono text-[11px] font-medium text-zinc-200">
                    请求：{reqPart?.method ?? detail.method ?? "—"} {reqPart?.url ?? detail.path_query ?? ""}
                  </div>
                  <HeaderTable headers={reqPart?.headers} />
                  <DecodedBodyBlock label="请求体" base64={reqPart?.body_base64} />
                </div>
                <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
                  <div className="mb-2 font-mono text-[11px] font-medium text-zinc-200">
                    响应：HTTP {respPart?.status_code ?? detail.status_code ?? "无响应"}
                  </div>
                  <HeaderTable headers={respPart?.headers} />
                  <DecodedBodyBlock label="响应体" base64={respPart?.body_base64} />
                </div>
              </div>
            )}

            {sseEvents && sseEvents.length > 0 && (
              <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
                <div className="mb-2 text-[11px] font-medium text-zinc-200">SSE 事件流（共 {sseEvents.length} 条）</div>
                <div className="space-y-1.5 font-mono text-[11px]">
                  {sseEvents.map((ev, idx) => (
                    <div key={idx} className="rounded-md bg-white/[.03] px-2.5 py-1.5">
                      <span className="text-zinc-500">#{idx + 1}</span>
                      {ev.id && <span className="ml-2 text-zinc-400">id={ev.id}</span>}
                      {ev.event && <span className="ml-2 text-acc-300">event={ev.event}</span>}
                      <div className="mt-0.5 whitespace-pre-wrap text-zinc-200">{ev.data}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {wsFrames && (
              <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-medium text-zinc-200">WebSocket 双向帧（共 {wsFrames.length} 帧）</span>
                  {wsClose && (
                    <span className={`font-mono ${wsClose.abnormal ? "text-amber-300" : "text-emerald-300"}`}>
                      关闭码：{wsClose.code ?? "无（异常断开）"} {wsClose.reason ? `· ${wsClose.reason}` : ""}
                    </span>
                  )}
                </div>
                <div className="space-y-1.5 font-mono text-[11px]">
                  {wsFrames.map((frame, idx) => {
                    const dec = decodeBase64Payload(frame.payload_base64);
                    return (
                      <div key={idx} className="rounded-md bg-white/[.03] px-2.5 py-1.5">
                        <div className="flex items-center gap-2 text-[10px]">
                          <span className={frame.from_client ? "text-sky-300" : "text-emerald-300"}>
                            {frame.from_client ? "→ 客户端发送" : "← 服务端返回"}
                          </span>
                          <span className="rounded bg-white/[.06] px-1.5 py-0.5 uppercase text-zinc-300">{frame.opcode}</span>
                          <span className="text-zinc-500">{formatBytesCompact(dec.byteLength)}</span>
                        </div>
                        <pre className="mt-1 whitespace-pre-wrap break-all text-zinc-200">{dec.text}</pre>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {dnsData && (
              <div className="rounded-lg bg-white/[.02] p-3 font-mono text-[11px] ring-1 ring-white/[.06]">
                <div className="mb-1 text-zinc-200">DNS 问答记录</div>
                <div className="grid gap-1 sm:grid-cols-2">
                  <div>域名：{String(dnsData.query_name ?? "—")} ({String(dnsData.query_type ?? "A")})</div>
                  <div>解析器：{String(dnsData.resolver ?? "—")} ({String(dnsData.transport ?? "udp")})</div>
                  <div>结果码：<span className={dnsData.rcode === "NOERROR" ? "text-emerald-300" : "text-amber-300"}>{String(dnsData.rcode ?? "—")}</span></div>
                  <div>应答：{Array.isArray(dnsData.answers) && dnsData.answers.length > 0 ? dnsData.answers.join(", ") : "无"}</div>
                </div>
              </div>
            )}

            {transportData && (
              <div className="rounded-lg bg-white/[.02] p-3 font-mono text-[11px] ring-1 ring-white/[.06]">
                <div>传输层元数据（{transportData.protocol_hint ?? "unknown"}）：发送 {formatBytesCompact(transportData.bytes_sent)} / 接收 {formatBytesCompact(transportData.bytes_received)}</div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
