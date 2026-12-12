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

type InspectorTab = "payload" | "path" | "json";

function statusTone(code: number | null | undefined): string {
  if (!code) return "bg-white/[.06] text-zinc-400";
  if (code >= 200 && code < 300) return "bg-emerald-500/15 text-emerald-300";
  if (code >= 300 && code < 400) return "bg-sky-500/15 text-sky-300";
  if (code >= 400 && code < 500) return "bg-amber-500/15 text-amber-300";
  return "bg-red-500/15 text-red-300";
}

function sourceBadge(src: string | undefined): { text: string; cls: string } {
  if (src === "observed") return { text: "实测", cls: "bg-emerald-500/15 text-emerald-300" };
  if (src === "dns") return { text: "DNS", cls: "bg-sky-500/15 text-sky-300" };
  if (src === "config") return { text: "配置", cls: "bg-white/[.08] text-zinc-300" };
  if (src === "none") return { text: "无", cls: "bg-white/[.05] text-zinc-500" };
  return { text: "未知", cls: "bg-amber-500/15 text-amber-300" };
}

function HeaderTable({ headers }: { headers?: Array<[string, string]> }) {
  if (!headers || headers.length === 0) {
    return <div className="rounded-md bg-white/[.02] px-3 py-2 text-[11px] text-zinc-500">无报文头</div>;
  }
  return (
    <div className="max-h-48 overflow-y-auto rounded-lg border border-white/[.07] font-mono text-[11px]">
      {headers.map(([k, v], idx) => (
        <div
          key={`${k}-${idx}`}
          className={`grid grid-cols-[minmax(110px,160px)_1fr] gap-2 px-2.5 py-1.5 ${idx % 2 === 0 ? "bg-white/[.015]" : "bg-transparent"}`}
        >
          <span className="truncate font-medium text-zinc-400" title={k}>{k}</span>
          <span className="break-all text-zinc-200">{v}</span>
        </div>
      ))}
    </div>
  );
}

function DecodedBodyBlock({ label, base64 }: { label: string; base64?: string | null }) {
  const [copied, setCopied] = useState(false);
  if (!base64) {
    return (
      <div className="mt-2.5 rounded-lg bg-white/[.02] px-3 py-2 text-[11px] text-zinc-500 ring-1 ring-white/[.05]">
        {label}：空（或平台流量已按安全边界剥离正文）
      </div>
    );
  }
  const decoded = decodeBase64Payload(base64);
  const copyBody = async () => {
    try {
      await navigator.clipboard.writeText(decoded.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };
  return (
    <div className="mt-2.5">
      <div className="mb-1.5 flex items-center justify-between text-[10px] text-zinc-400">
        <span className="font-medium">{label}</span>
        <div className="flex items-center gap-2">
          <span className="rounded bg-white/[.06] px-1.5 py-0.5 font-mono">
            {decoded.isBinary ? "HEX 二进制" : "UTF-8"} · {formatBytesCompact(decoded.byteLength)}
          </span>
          <button
            type="button"
            onClick={() => void copyBody()}
            className="rounded bg-white/[.06] px-1.5 py-0.5 text-zinc-300 hover:bg-white/[.12]"
          >
            {copied ? "已复制" : "复制正文"}
          </button>
        </div>
      </div>
      <pre className="theme-surface max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg p-3 font-mono text-[11px] leading-5 text-zinc-100 ring-1 ring-white/[.08]">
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
  const [activeTab, setActiveTab] = useState<InspectorTab>("payload");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState(false);

  if (!detail) {
    return (
      <section aria-label="网络流量证据详情" className="theme-surface rounded-xl p-4 font-mono text-[12px] text-zinc-500 ring-1 ring-white/[.1]">
        正在加载证据详情…
      </section>
    );
  }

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
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1500);
    } catch {
      // ignore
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
  const egressBadge = sourceBadge(pe.evidence_sources?.observed_egress_ip);
  const proxyBadge = sourceBadge(pe.evidence_sources?.observed_proxy_entry);
  const targetBadge = sourceBadge(pe.evidence_sources?.observed_target_ip);
  const dnsBadge = sourceBadge(pe.evidence_sources?.dns_candidates);

  return (
    <section aria-label="网络流量证据详情" className="theme-surface rounded-xl p-4 ring-1 ring-acc-400/25">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[.08] pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-md bg-white/[.08] px-2 py-0.5 font-mono text-[11px] font-semibold text-zinc-100">
            {detail.protocol.toUpperCase()}
          </span>
          {detail.method && (
            <span className="rounded-md bg-sky-500/15 px-2 py-0.5 font-mono text-[11px] font-medium text-sky-300">
              {detail.method}
            </span>
          )}
          {detail.status_code !== null && (
            <span className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-medium ${statusTone(detail.status_code)}`}>
              {detail.status_code}
            </span>
          )}
          <span className={`rounded-md px-2 py-0.5 font-mono text-[11px] ${detail.capture_status === "complete" ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"}`}>
            {detail.capture_status}
          </span>
          <span className="rounded-md bg-white/[.04] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
            {detail.traffic_class}
          </span>
          <span className="font-mono text-[11px] text-zinc-300">
            {detail.target_host ?? "—"}{detail.target_port ? `:${detail.target_port}` : ""}{detail.path_query ?? ""}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void copyId()}
            className="rounded-md bg-white/[.05] px-2 py-1 font-mono text-[10px] text-zinc-300 hover:bg-white/[.1]"
            title={detail.id}
          >
            {copiedId ? "已复制 ID" : `ID ${detail.id.slice(0, 8)}`}
          </button>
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
              下载原件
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
            className="rounded-md bg-white/[.05] px-2.5 py-1 text-[11px] text-zinc-400 hover:text-zinc-100"
          >
            收起
          </button>
        </div>
      </div>

      {/* Delete Confirmation Bar */}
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

      {/* Visual Hop Chain Strip */}
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-white/[.02] px-3 py-2 text-[11px] ring-1 ring-white/[.06]">
        <div className="flex items-center gap-1.5">
          <span className="text-zinc-500">出口</span>
          <code className="font-mono text-zinc-200">{pe.observed_egress_ip}</code>
          <span className={`rounded px-1 py-0.5 font-mono text-[9px] ${egressBadge.cls}`}>{egressBadge.text}</span>
        </div>
        <span className="text-zinc-600">→</span>
        <div className="flex items-center gap-1.5">
          <span className="text-zinc-500">代理</span>
          <code className="font-mono text-zinc-200">{pe.observed_proxy_entry ?? "直连"}</code>
          <span className={`rounded px-1 py-0.5 font-mono text-[9px] ${proxyBadge.cls}`}>{proxyBadge.text}</span>
        </div>
        <span className="text-zinc-600">→</span>
        <div className="flex items-center gap-1.5">
          <span className="text-zinc-500">目标 IP</span>
          <code className={`font-mono ${pe.observed_target_ip === "unknown" ? "text-amber-300" : "text-zinc-200"}`}>
            {pe.observed_target_ip === "unknown" ? "未知（代理代连）" : pe.observed_target_ip}
          </code>
          <span className={`rounded px-1 py-0.5 font-mono text-[9px] ${targetBadge.cls}`}>{targetBadge.text}</span>
        </div>
        <span className="ml-auto flex flex-wrap items-center gap-2 text-[10px] text-zinc-400">
          <span className="rounded bg-white/[.05] px-1.5 py-0.5 font-mono">
            Agent: {detail.agent_instance_id ? `${detail.agent_instance_id}` : "归属未知"}
          </span>
          <span className="rounded bg-white/[.05] px-1.5 py-0.5 font-mono">
            原文: {detail.raw_visibility ?? "unknown"} · {formatBytesCompact(detail.blob_bytes)}
          </span>
        </span>
      </div>

      {detail.visibility_reason && (
        <div className="mt-2 rounded-lg bg-amber-500/10 px-3 py-1.5 font-mono text-[11px] text-amber-200 ring-1 ring-amber-500/25">
          缺口说明：{detail.visibility_reason}
        </div>
      )}

      {/* Inspector Tabs */}
      <div className="mt-3 flex items-center gap-1 border-b border-white/[.07] pb-2">
        <button
          type="button"
          onClick={() => setActiveTab("payload")}
          className={`rounded-full px-3 py-1 text-[11px] ${activeTab === "payload" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
        >
          报文与协议明细
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("path")}
          className={`rounded-full px-3 py-1 text-[11px] ${activeTab === "path" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
        >
          路径与归属证据
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("json")}
          className={`rounded-full px-3 py-1 text-[11px] ${activeTab === "json" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
        >
          原始 JSON
        </button>
      </div>

      {/* Tab Content */}
      <div className="mt-3">
        {activeTab === "path" && (
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 text-[11px]">
            <div className="rounded-lg bg-white/[.025] p-3 ring-1 ring-white/[.06]">
              <div className="text-[10px] text-zinc-500">归属实体</div>
              <div className="mt-1.5 space-y-1 font-mono text-zinc-200">
                <div>Job: {detail.job_id}</div>
                <div>Attempt: {detail.attempt_id}</div>
                <div>Agent: {detail.agent_instance_id ?? "归属未知"} ({detail.attribution_status})</div>
              </div>
            </div>
            <div className="rounded-lg bg-white/[.025] p-3 ring-1 ring-white/[.06]">
              <div className="flex items-center justify-between text-[10px] text-zinc-500">
                <span>DNS 候选与配置代理跳</span>
                <span className={`rounded px-1.5 py-0.5 font-mono text-[9px] ${dnsBadge.cls}`}>{dnsBadge.text}</span>
              </div>
              <div className="mt-1.5 space-y-1 font-mono text-zinc-200">
                <div>目标：{pe.target_host ?? "未知"}{pe.target_port ? `:${pe.target_port}` : ""}</div>
                <div>DNS 候选：{pe.dns_candidates?.length ? pe.dns_candidates.join(", ") : "无"}</div>
                <div>配置代理：{pe.configured_proxy_hops?.length ? pe.configured_proxy_hops.join(" → ") : "无"}</div>
              </div>
            </div>
            <div className="rounded-lg bg-white/[.025] p-3 ring-1 ring-white/[.06]">
              <div className="text-[10px] text-zinc-500">留存与生命周期</div>
              <div className="mt-1.5 space-y-1 font-mono text-zinc-200">
                <div>观测时间：{detail.observed_at}</div>
                <div>保留到期：{detail.expires_at}</div>
                <div>SHA-256：{detail.blob_sha256 ? `${detail.blob_sha256.slice(0, 16)}…` : "无原文"}</div>
              </div>
            </div>
          </div>
        )}

        {activeTab === "json" && (
          <pre className="theme-surface max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg p-3 font-mono text-[11px] text-zinc-200 ring-1 ring-white/[.07]">
            {JSON.stringify({ detail, raw: rawPayload?.payload ?? null }, null, 2)}
          </pre>
        )}

        {activeTab === "payload" && (
          rawLoading ? (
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
          ) : (
            <div className="space-y-3">
              {detail.traffic_class !== "target" && detail.traffic_class !== "dns" && (
                <div className="rounded-lg bg-white/[.03] px-3 py-2 text-[11px] text-zinc-400 ring-1 ring-white/[.07]">
                  此记录属于 {detail.traffic_class} 平台通信：保留连接与调用记录，平台签发凭据与请求/响应体均不落入目标证据库。
                </div>
              )}

              {(reqPart || respPart) && (
                <div className="grid gap-3 lg:grid-cols-2">
                  <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.07]">
                    <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="font-semibold text-sky-300">请求 {reqPart?.method ?? detail.method ?? "—"}</span>
                      <span className="truncate text-zinc-400" title={reqPart?.url ?? detail.path_query ?? ""}>
                        {reqPart?.url ?? detail.path_query ?? ""}
                      </span>
                    </div>
                    <HeaderTable headers={reqPart?.headers} />
                    <DecodedBodyBlock label="请求正文" base64={reqPart?.body_base64} />
                  </div>
                  <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.07]">
                    <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="font-semibold text-emerald-300">响应</span>
                      <span className={`rounded px-1.5 py-0.5 text-[10px] ${statusTone(respPart?.status_code ?? detail.status_code)}`}>
                        HTTP {respPart?.status_code ?? detail.status_code ?? "无响应"}
                      </span>
                    </div>
                    <HeaderTable headers={respPart?.headers} />
                    <DecodedBodyBlock label="响应正文" base64={respPart?.body_base64} />
                  </div>
                </div>
              )}

              {sseEvents && sseEvents.length > 0 && (
                <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.07]">
                  <div className="mb-2 flex items-center justify-between text-[11px]">
                    <span className="font-medium text-zinc-200">SSE 事件流（共 {sseEvents.length} 条）</span>
                    {detail.capture_status === "interrupted" && (
                      <span className="font-mono text-amber-300">流在 EOF 前中断（不完整）</span>
                    )}
                  </div>
                  <div className="space-y-1.5 border-l-2 border-acc-400/30 pl-3 font-mono text-[11px]">
                    {sseEvents.map((ev, idx) => (
                      <div key={idx} className="rounded-md bg-white/[.03] px-2.5 py-1.5">
                        <div className="flex items-center gap-2 text-[10px]">
                          <span className="text-zinc-500">#{idx + 1}</span>
                          {ev.id && <span className="rounded bg-white/[.06] px-1.5 py-0.5 text-zinc-300">id={ev.id}</span>}
                          {ev.event && <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">event={ev.event}</span>}
                        </div>
                        <pre className="mt-1 whitespace-pre-wrap break-all text-zinc-200">{ev.data}</pre>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {wsFrames && (
                <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.07]">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="font-medium text-zinc-200">WebSocket 双向帧（共 {wsFrames.length} 帧）</span>
                    {wsClose && (
                      <span className={`rounded px-2 py-0.5 font-mono text-[10px] ${wsClose.abnormal ? "bg-amber-500/15 text-amber-300" : "bg-emerald-500/15 text-emerald-300"}`}>
                        关闭码：{wsClose.code ?? "无（异常断开）"}{wsClose.reason ? ` · ${wsClose.reason}` : ""}
                      </span>
                    )}
                  </div>
                  <div className="space-y-2 font-mono text-[11px]">
                    {wsFrames.map((frame, idx) => {
                      const dec = decodeBase64Payload(frame.payload_base64);
                      return (
                        <div
                          key={idx}
                          className={`rounded-md border-l-2 bg-white/[.025] px-3 py-2 ${frame.from_client ? "border-sky-400/60" : "border-emerald-400/60"}`}
                        >
                          <div className="flex items-center gap-2 text-[10px]">
                            <span className={frame.from_client ? "font-medium text-sky-300" : "font-medium text-emerald-300"}>
                              {frame.from_client ? "→ 客户端发送" : "← 服务端返回"}
                            </span>
                            <span className="rounded bg-white/[.07] px-1.5 py-0.5 uppercase text-zinc-200">{frame.opcode}</span>
                            <span className="text-zinc-500">{formatBytesCompact(dec.byteLength)}</span>
                          </div>
                          <pre className="mt-1 whitespace-pre-wrap break-all text-zinc-100">{dec.text}</pre>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {dnsData && (
                <div className="rounded-lg bg-white/[.02] p-3 font-mono text-[11px] ring-1 ring-white/[.07]">
                  <div className="mb-2 font-medium text-zinc-200">DNS 问答记录</div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div>查询域名：<span className="text-zinc-100">{String(dnsData.query_name ?? "—")}</span> ({String(dnsData.query_type ?? "A")})</div>
                    <div>解析器：<span className="text-zinc-100">{String(dnsData.resolver ?? "—")}</span> ({String(dnsData.transport ?? "udp")})</div>
                    <div>结果码：<span className={dnsData.rcode === "NOERROR" ? "text-emerald-300" : "text-amber-300"}>{String(dnsData.rcode ?? "—")}</span></div>
                    <div>应答记录：{Array.isArray(dnsData.answers) && dnsData.answers.length > 0 ? dnsData.answers.join(", ") : "无"}</div>
                  </div>
                </div>
              )}

              {transportData && (
                <div className="rounded-lg bg-white/[.02] p-3 font-mono text-[11px] text-zinc-200 ring-1 ring-white/[.07]">
                  传输层元数据（{transportData.protocol_hint ?? "unknown"}）：发送 {formatBytesCompact(transportData.bytes_sent)} / 接收 {formatBytesCompact(transportData.bytes_received)}
                </div>
              )}
            </div>
          )
        )}
      </div>
    </section>
  );
}
