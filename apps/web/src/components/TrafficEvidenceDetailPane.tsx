import { useEffect, useId, useMemo, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import {
  buildTrafficEvidenceTaskLink,
  decodeBase64Payload,
  formatBytesCompact,
  trafficAuditApi,
  type TrafficDownloadPart,
  type TrafficEvidenceRecord,
  type TrafficRawPayloadResponse,
} from "../traffic-audit-api";
import { CopyMorphButton } from "./interactions/CopyMorphButton";

export interface TrafficEvidenceDetailPaneProps {
  id?: string;
  sectionRef?: RefObject<HTMLElement | null>;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  detail: TrafficEvidenceRecord | null;
  loading?: boolean;
  rawPayload: TrafficRawPayloadResponse | null;
  rawLoading: boolean;
  rawError: string | null;
  onClose: () => void;
  onDeleted: () => void;
  standalone?: boolean;
}

type DecodedHttpPart = {
  method?: string;
  url?: string;
  status_code?: number | null;
  headers?: Array<[string, string]>;
  body_base64?: string | null;
  body_blob?: {
    sha256: string;
    bytes: number;
    content_type?: string | null;
    truncated?: boolean;
  } | null;
  body_bytes?: number;
  body_truncated?: boolean;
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
  if (!code) return "is-muted";
  if (code >= 200 && code < 300) return "is-ok";
  if (code >= 300 && code < 400) return "is-info";
  if (code >= 400 && code < 500) return "is-warn";
  return "is-danger";
}

function sourceBadge(src: string | undefined): { text: string; tone: string } {
  if (src === "observed") return { text: "实测", tone: "is-ok" };
  if (src === "dns") return { text: "DNS", tone: "is-info" };
  if (src === "config") return { text: "配置", tone: "" };
  if (src === "none") return { text: "无", tone: "is-muted" };
  return { text: "未知", tone: "is-warn" };
}

function HeaderTable({ headers }: { headers?: Array<[string, string]> }) {
  if (!headers || headers.length === 0) {
    return <div className="ds-field-hint">无报文头</div>;
  }
  return (
    <div className="traffic-header-table">
      {headers.map(([k, v], idx) => (
        <div key={`${k}-${idx}`} className="traffic-header-row">
          <span className="min-w-0 break-words font-medium text-[var(--muted)]" title={k}>{k}</span>
          <span className="min-w-0 break-all text-[var(--text)]">{v}</span>
        </div>
      ))}
    </div>
  );
}

function DecodedBodyBlock({
  label,
  base64,
  totalBytes,
  truncated = false,
  onDownload,
  downloading = false,
}: {
  label: string;
  base64?: string | null;
  totalBytes?: number;
  truncated?: boolean;
  onDownload?: () => void;
  downloading?: boolean;
}) {
  const decoded = useMemo(() => (base64 ? decodeBase64Payload(base64) : null), [base64]);
  const displayTotalBytes = typeof totalBytes === "number" && totalBytes > 0
    ? totalBytes
    : (decoded?.byteLength ?? 0);

  if (!base64 || !decoded) {
    return (
      <div className="flex min-h-0 flex-col gap-1.5">
        <div className="flex min-h-[28px] items-center justify-between gap-2">
          <span className="ds-field-meta font-medium">{label}</span>
          {truncated && onDownload && (
            <button type="button" disabled={downloading} onClick={onDownload} className="traffic-btn is-compact">
              {downloading ? "下载中…" : `下载完整${label}（${formatBytesCompact(displayTotalBytes)}）`}
            </button>
          )}
        </div>
        <div className="traffic-code-box flex-1 text-[var(--muted)]">
          {truncated ? `正文已外置归档（${formatBytesCompact(displayTotalBytes)}），请流式下载查看完整内容。` : "（空）"}
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-col gap-1.5">
      <div className="flex min-h-[28px] flex-wrap items-center justify-between gap-2">
        <span className="ds-field-meta font-medium">{label}</span>
        <div className="flex flex-wrap items-center gap-2">
          <span className="ds-pill font-mono">
            {decoded.isBinary ? "HEX" : "UTF-8"} · {truncated
              ? `预览 ${formatBytesCompact(decoded.byteLength)} / 共 ${formatBytesCompact(displayTotalBytes)}`
              : formatBytesCompact(decoded.byteLength)}
          </span>
          {truncated && onDownload && (
            <button type="button" disabled={downloading} onClick={onDownload} className="traffic-btn is-compact">
              {downloading ? "下载中…" : "下载完整正文"}
            </button>
          )}
          <CopyMorphButton text={decoded.text} label="复制" copiedLabel="已复制" ariaLabel={`复制${label}`} />
        </div>
      </div>
      {truncated && (
        <div role="status" className="ds-field-hint">
          正文超过在线预览上限，当前仅展示前 {formatBytesCompact(decoded.byteLength)}；完整 {formatBytesCompact(displayTotalBytes)} 已全量保存，可随时流式下载。
        </div>
      )}
      <pre className="traffic-code-box flex-1">{decoded.text || "（空）"}</pre>
    </div>
  );
}

export function TrafficEvidenceDetailPane({
  id,
  sectionRef,
  headingRef,
  detail,
  loading = false,
  rawPayload,
  rawLoading,
  rawError,
  onClose,
  onDeleted,
  standalone = false,
}: TrafficEvidenceDetailPaneProps) {
  const headingId = useId();
  const [activeTab, setActiveTab] = useState<InspectorTab>("payload");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  const [downloadingPart, setDownloadingPart] = useState<TrafficDownloadPart | null>(null);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);

  useEffect(() => {
    setDeleteOpen(false);
    setDeleteReason("");
    setDeleteArmed(false);
    setDeleteErr(null);
    setDownloadingPart(null);
    setDownloadErr(null);
  }, [detail?.id]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    if (deleteOpen) {
      setDeleteOpen(false);
      return;
    }
    onClose();
  };

  const payload = (rawPayload?.payload ?? null) as Record<string, unknown> | null;
  const reqPart = (payload?.request ?? null) as DecodedHttpPart | null;
  const respPart = (payload?.response ?? null) as DecodedHttpPart | null;
  const sseEvents = (payload?.sse_events ?? null) as SseEvent[] | null;
  const wsFrames = (payload?.ws_frames ?? null) as WsFrame[] | null;
  const wsClose = (payload?.ws_close ?? null) as { code: number | null; reason: string; abnormal: boolean } | null;
  const dnsData = (payload?.dns ?? detail?.dns_evidence ?? null) as Record<string, unknown> | null;
  const transportData = (payload?.transport ?? null) as { protocol_hint?: string; bytes_sent: number; bytes_received: number } | null;

  const downloadPart = async (part: TrafficDownloadPart) => {
    if (!detail || downloadingPart) return;
    setDownloadingPart(part);
    setDownloadErr(null);
    try {
      await trafficAuditApi.download(detail.id, part);
    } catch (err) {
      setDownloadErr(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloadingPart(null);
    }
  };

  const rawJsonText = useMemo(() => {
    if (activeTab !== "json") return "";
    return JSON.stringify({ detail, raw: rawPayload?.payload ?? null }, null, 2);
  }, [activeTab, detail, rawPayload]);

  const confirmDelete = async () => {
    if (!detail) return;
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

  const pe = detail?.path_evidence;
  const canDelete = detail ? detail.capture_status !== "deleted" : false;
  const egressBadge = sourceBadge(pe?.evidence_sources?.observed_egress_ip);
  const proxyBadge = sourceBadge(pe?.evidence_sources?.observed_proxy_entry);
  const targetBadge = sourceBadge(pe?.evidence_sources?.observed_target_ip);
  const dnsBadge = sourceBadge(pe?.evidence_sources?.dns_candidates);
  const detailReady = Boolean(detail && !loading);

  return (
    <section
      id={id}
      ref={sectionRef}
      aria-labelledby={headingId}
      onKeyDown={handleKeyDown}
      className={`traffic-detail ${standalone ? "is-standalone" : ""}`}
    >
      {/* 头部信息与操作（加载中与已加载共用同一持久化标题节点，避免异步加载完成丢失焦点） */}
      <div className="traffic-detail-head">
        <h2 id={headingId} ref={headingRef} tabIndex={-1} className="traffic-detail-heading">
          {detailReady && detail ? (
            <>
              <span className="traffic-badge">{detail.protocol.toUpperCase()}</span>
              {detail.method && <span className="traffic-badge is-info">{detail.method}</span>}
              {detail.status_code !== null && (
                <span className={`traffic-badge ${statusTone(detail.status_code)}`}>{detail.status_code}</span>
              )}
              <span className={`traffic-badge ${detail.capture_status === "complete" ? "is-ok" : "is-warn"}`}>
                {detail.capture_status}
              </span>
              <span className="truncate font-mono text-[12px] font-normal text-[var(--text)]">
                {detail.target_host ?? "—"}{detail.target_port ? `:${detail.target_port}` : ""}{detail.path_query ?? ""}
              </span>
            </>
          ) : (
            <span>网络流量证据详情</span>
          )}
        </h2>

        <div className="flex flex-wrap items-center gap-1.5">
          {detailReady && detail && (
            <>
              <CopyMorphButton
                text={detail.id}
                label={detail.id.slice(0, 8)}
                copiedLabel="已复制"
                title={detail.id}
                ariaLabel="复制流量证据 ID"
              />
              <Link to={buildTrafficEvidenceTaskLink(detail.project_id, detail.canvas_id, detail.id)} className="traffic-btn is-compact">
                来源任务
              </Link>
              {(rawPayload || detail.raw_visibility === "available") && (
                <button
                  type="button"
                  disabled={downloadingPart !== null}
                  onClick={() => void downloadPart("envelope")}
                  className="traffic-btn is-compact"
                >
                  {downloadingPart === "envelope" ? "下载中…" : "下载原件"}
                </button>
              )}
              {canDelete && (
                <button
                  type="button"
                  onClick={() => {
                    setDeleteOpen((v) => !v);
                    setDeleteArmed(false);
                  }}
                  className="traffic-btn is-compact is-danger"
                >
                  删除原文
                </button>
              )}
            </>
          )}
          <button type="button" onClick={onClose} className="traffic-btn is-compact">
            收起
          </button>
        </div>
      </div>

      {!detailReady || !detail || !pe ? (
        <div role="status" className="p-5 text-[13px] text-[var(--muted)]">
          {rawError ? `证据详情加载失败：${rawError}` : "正在加载证据详情…"}
        </div>
      ) : (
        <>

      {/* 删除确认栏：不可逆操作采用二步解锁 */}
      {deleteOpen && (
        <div className="flex flex-col gap-2 border-b border-[var(--line)] bg-[color-mix(in_srgb,var(--badge-failed)_8%,transparent)] px-4 py-3 text-[12px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[var(--badge-failed)]">删除原文不可恢复（保留元数据与审计）：</span>
            <input
              value={deleteReason}
              onChange={(e) => setDeleteReason(e.target.value)}
              placeholder="填写删除原因（必填）"
              className="theme-input-surface ds-input min-h-8 min-w-[200px] flex-1 py-1 text-[12px]"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={deleteArmed}
              onClick={() => setDeleteArmed((current) => !current)}
              className="ds-danger-arm-switch"
            >
              {deleteArmed ? "步骤 1：已解锁" : "步骤 1：解锁不可逆删除"}
            </button>
            <button
              type="button"
              disabled={deleteBusy || !deleteArmed || !deleteReason.trim()}
              onClick={() => void confirmDelete()}
              className="traffic-btn is-compact is-danger disabled:opacity-40"
            >
              {deleteBusy ? "删除中…" : "步骤 2：确认删除"}
            </button>
            {deleteErr && <span className="ds-field-error">{deleteErr}</span>}
          </div>
        </div>
      )}

      {/* 路径条 */}
      <div className="traffic-hop-strip">
        <div className="flex items-center gap-1.5">
          <span>出口</span>
          <code className="font-mono text-[var(--text)]">{pe.observed_egress_ip}</code>
          <span className={`traffic-badge text-[10px] ${egressBadge.tone}`}>{egressBadge.text}</span>
        </div>
        <span>→</span>
        <div className="flex items-center gap-1.5">
          <span>代理</span>
          <code className="font-mono text-[var(--text)]">{pe.observed_proxy_entry ?? "直连"}</code>
          <span className={`traffic-badge text-[10px] ${proxyBadge.tone}`}>{proxyBadge.text}</span>
        </div>
        <span>→</span>
        <div className="flex items-center gap-1.5">
          <span>目标 IP</span>
          <code className={`font-mono ${pe.observed_target_ip === "unknown" ? "text-[var(--badge-warn)]" : "text-[var(--text)]"}`}>
            {pe.observed_target_ip === "unknown" ? "未知（代理代连）" : pe.observed_target_ip}
          </code>
          <span className={`traffic-badge text-[10px] ${targetBadge.tone}`}>{targetBadge.text}</span>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 font-mono">
          <span className="ds-pill">Agent {detail.agent_instance_id ?? "未知"}</span>
          <span className="ds-pill">原文 {detail.raw_visibility ?? "unknown"} · {formatBytesCompact(detail.blob_bytes)}</span>
        </div>
      </div>

      {/* 视图切换 */}
      <div className="traffic-detail-tabs">
        <div className="ds-segmented" role="tablist" aria-label="流量详情视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "payload"}
            onClick={() => setActiveTab("payload")}
            className={`ds-segmented-btn ${activeTab === "payload" ? "is-active" : ""}`}
          >
            报文与协议
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "path"}
            onClick={() => setActiveTab("path")}
            className={`ds-segmented-btn ${activeTab === "path" ? "is-active" : ""}`}
          >
            路径与归属
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "json"}
            onClick={() => setActiveTab("json")}
            className={`ds-segmented-btn ${activeTab === "json" ? "is-active" : ""}`}
          >
            原始 JSON
          </button>
        </div>
        {detail.visibility_reason && (
          <span className="traffic-badge is-warn font-mono">{detail.visibility_reason}</span>
        )}
      </div>

      {/* 内容区 */}
      <div className="traffic-detail-body">
        {activeTab === "path" && (
          <div className="ds-grid-3 text-[12px]">
            <div className="traffic-payload-pane">
              <div className="ds-field-label">归属实体</div>
              <div className="space-y-1 font-mono text-[12px] text-[var(--text)]">
                <div>Job: {detail.job_id}</div>
                <div>Attempt: {detail.attempt_id}</div>
                <div>Agent: {detail.agent_instance_id ?? "归属未知"} ({detail.attribution_status})</div>
              </div>
            </div>
            <div className="traffic-payload-pane">
              <div className="flex items-center justify-between gap-2">
                <span className="ds-field-label">DNS 与代理跳</span>
                <span className={`traffic-badge text-[10px] ${dnsBadge.tone}`}>{dnsBadge.text}</span>
              </div>
              <div className="space-y-1 font-mono text-[12px] text-[var(--text)]">
                <div>目标：{pe.target_host ?? "未知"}{pe.target_port ? `:${pe.target_port}` : ""}</div>
                <div>DNS：{pe.dns_candidates?.length ? pe.dns_candidates.join(", ") : "无"}</div>
                <div>代理：{pe.configured_proxy_hops?.length ? pe.configured_proxy_hops.join(" → ") : "无"}</div>
              </div>
            </div>
            <div className="traffic-payload-pane">
              <div className="ds-field-label">留存与哈希</div>
              <div className="space-y-1 font-mono text-[12px] text-[var(--text)]">
                <div>观测：{detail.observed_at}</div>
                <div>到期：{detail.expires_at}</div>
                <div>SHA-256：{detail.blob_sha256 ? `${detail.blob_sha256.slice(0, 16)}…` : "无原文"}</div>
              </div>
            </div>
          </div>
        )}

        {activeTab === "json" && (
          <pre className="traffic-code-box">
            {rawJsonText}
          </pre>
        )}

        {activeTab === "payload" && (
          rawLoading ? (
            <div className="ds-field-hint">正在加载原文载荷…</div>
          ) : rawError ? (
            <div role="alert" className="ds-inline-warn">原文不可读取：{rawError}</div>
          ) : !rawPayload ? (
            <div className="ds-field-hint">
              {detail.capture_status === "deleted"
                ? `原文已由 ${detail.deleted_by ?? "操作员"} 删除（原因：${detail.deletion_reason ?? "无"}）。`
                : detail.capture_status === "expired"
                  ? "原文超过保留期，已按策略清理。"
                  : "仅保留连接与路径元数据（未解密、截断或不支持的协议）。"}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {downloadErr && (
                <div role="alert" className="ds-inline-alert">
                  流式下载失败：{downloadErr}
                </div>
              )}
              {detail.traffic_class !== "target" && detail.traffic_class !== "dns" && (
                <div className="ds-field-hint">
                  属于 {detail.traffic_class} 平台通信，正文与凭据已按安全边界剥离。
                </div>
              )}

              {(reqPart || respPart) && (
                <div className="traffic-payload-grid">
                  <div className="traffic-payload-pane">
                    <div className="flex min-h-[26px] min-w-0 items-start gap-2 font-mono text-[12px]">
                      <span className="shrink-0 whitespace-nowrap font-semibold text-[var(--accent)]">请求 {reqPart?.method ?? detail.method ?? "—"}</span>
                      <span className="min-w-0 flex-1 break-all leading-relaxed text-[var(--muted)]" title={reqPart?.url ?? detail.path_query ?? ""}>
                        {reqPart?.url ?? detail.path_query ?? ""}
                      </span>
                    </div>
                    <HeaderTable headers={reqPart?.headers} />
                    <DecodedBodyBlock
                      label="请求正文"
                      base64={reqPart?.body_base64}
                      totalBytes={reqPart?.body_bytes ?? reqPart?.body_blob?.bytes}
                      truncated={Boolean(reqPart?.body_truncated || reqPart?.body_blob?.truncated)}
                      downloading={downloadingPart === "request"}
                      onDownload={reqPart?.body_blob ? () => void downloadPart("request") : undefined}
                    />
                  </div>
                  <div className="traffic-payload-pane">
                    <div className="flex min-h-[26px] items-center justify-between gap-2 font-mono text-[12px]">
                      <span className="font-semibold text-[var(--badge-success)]">响应</span>
                      <span className={`traffic-badge ${statusTone(respPart?.status_code ?? detail.status_code)}`}>
                        HTTP {respPart?.status_code ?? detail.status_code ?? "无响应"}
                      </span>
                    </div>
                    <HeaderTable headers={respPart?.headers} />
                    <DecodedBodyBlock
                      label="响应正文"
                      base64={respPart?.body_base64}
                      totalBytes={respPart?.body_bytes ?? respPart?.body_blob?.bytes}
                      truncated={Boolean(respPart?.body_truncated || respPart?.body_blob?.truncated)}
                      downloading={downloadingPart === "response"}
                      onDownload={respPart?.body_blob ? () => void downloadPart("response") : undefined}
                    />
                  </div>
                </div>
              )}

              {sseEvents && sseEvents.length > 0 && (
                <div className="traffic-payload-pane">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="ds-field-label">SSE 事件流（{sseEvents.length} 条）</span>
                    {detail.capture_status === "interrupted" && (
                      <span className="traffic-badge is-warn">流中断</span>
                    )}
                  </div>
                  <div className="flex flex-col gap-2 border-l-2 border-[var(--accent)] pl-3 font-mono text-[12px]">
                    {sseEvents.map((ev, idx) => (
                      <div key={idx} className="rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2">
                        <div className="flex items-center gap-2 text-[11px] text-[var(--muted)]">
                          <span>#{idx + 1}</span>
                          {ev.id && <span className="traffic-badge">id={ev.id}</span>}
                          {ev.event && <span className="traffic-badge is-info">event={ev.event}</span>}
                        </div>
                        <pre className="mt-1 whitespace-pre-wrap break-all text-[var(--text)]">{ev.data}</pre>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {wsFrames && (
                <div className="traffic-payload-pane">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                    <span className="ds-field-label">WebSocket 帧（{wsFrames.length} 帧）</span>
                    {wsClose && (
                      <span className={`traffic-badge ${wsClose.abnormal ? "is-warn" : "is-ok"}`}>
                        关闭码 {wsClose.code ?? "异常断开"}{wsClose.reason ? ` · ${wsClose.reason}` : ""}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col gap-2 font-mono text-[12px]">
                    {wsFrames.map((frame, idx) => {
                      const dec = decodeBase64Payload(frame.payload_base64);
                      return (
                        <div
                          key={idx}
                          className="rounded-lg border border-[var(--line)] border-l-2 bg-[var(--bg)] px-3 py-2"
                          style={{ borderLeftColor: frame.from_client ? "var(--accent)" : "var(--badge-success)" }}
                        >
                          <div className="flex items-center gap-2 text-[11px]">
                            <span style={{ color: frame.from_client ? "var(--accent)" : "var(--badge-success)" }}>
                              {frame.from_client ? "→ 客户端" : "← 服务端"}
                            </span>
                            <span className="traffic-badge uppercase">{frame.opcode}</span>
                            <span className="text-[var(--muted)]">{formatBytesCompact(dec.byteLength)}</span>
                          </div>
                          <pre className="mt-1 whitespace-pre-wrap break-all text-[var(--text)]">{dec.text}</pre>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {dnsData && (
                <div className="traffic-payload-pane font-mono text-[12px]">
                  <div className="ds-field-label">DNS 问答记录</div>
                  <div className="ds-grid-2 text-[var(--text)]">
                    <div>查询：{String(dnsData.query_name ?? "—")} ({String(dnsData.query_type ?? "A")})</div>
                    <div>解析器：{String(dnsData.resolver ?? "—")} ({String(dnsData.transport ?? "udp")})</div>
                    <div>结果码：<span className={dnsData.rcode === "NOERROR" ? "text-[var(--badge-success)]" : "text-[var(--badge-warn)]"}>{String(dnsData.rcode ?? "—")}</span></div>
                    <div>应答：{Array.isArray(dnsData.answers) && dnsData.answers.length > 0 ? dnsData.answers.join(", ") : "无"}</div>
                  </div>
                </div>
              )}

              {transportData && (
                <div className="traffic-payload-pane font-mono text-[12px] text-[var(--text)]">
                  传输层（{transportData.protocol_hint ?? "unknown"}）：发送 {formatBytesCompact(transportData.bytes_sent)} / 接收 {formatBytesCompact(transportData.bytes_received)}
                </div>
              )}
            </div>
          )
        )}
      </div>
        </>
      )}
    </section>
  );
}
