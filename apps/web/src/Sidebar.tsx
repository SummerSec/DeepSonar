import { PaperPlaneTilt, Prohibit, SealCheck, Stop, TreeStructure, X } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api, type CanvasBroadcastItem, type CanvasHumanMessage, type CanvasNode, type JobDetail } from "./api";
import { factHumanActions } from "./fact-verification";
import { broadcastStatusLabel, BROADCAST_STATUS_COLOR } from "./canvas-broadcasts";
import { LiveStream } from "./LiveStream";
import { getAuthGeneration } from "./auth-session";
import { useOptionalAuth } from "./auth";
import { humanInterventionUiPrefUserKey } from "./human-messages";
import { InlineJobMessageComposer } from "./components/InlineJobMessageComposer";
import { KnowledgeCloseoutDetails } from "./KnowledgeCloseoutDetails";
import { useConfirmDialog } from "./components/ConfirmDialog";
import { MarkdownView } from "./MarkdownView";
import { HumanEventSummary } from "./HumanEventSummary";
import { HumanMessageList } from "./HumanMessageList";
import { SEVERITY_COLOR, VERIFICATION_META } from "./semantics";
import { StatusBadge } from "./ui";

const CANCELLABLE_NODE = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);

const EVENT_COLOR: Record<string, string> = {
  progress: "#38bdf8",
  finding: "#f97316",
  done: "#34d399",
  human: "#fbbf24",
  error: "#f87171",
};

function StatusDot({ status }: { status: string }) {
  return <StatusBadge status={status} />;
}

function Field({ k, v, markdown = true }: { k: string; v: string; markdown?: boolean }) {
  return (
    <div className="py-1.5">
      <div className="font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">{k}</div>
      <div className="mt-1 break-words text-[14px] leading-relaxed text-zinc-300">
        {markdown ? <MarkdownView markdown={v} scrollable={false} /> : <span className="font-mono">{v}</span>}
      </div>
    </div>
  );
}

type Tab = "overview" | "stream" | "events";
const TABS: { key: Tab; label: string }[] = [
  { key: "overview", label: "概览" },
  { key: "stream", label: "实时流" },
  { key: "events", label: "事件" },
];

/** 节点详情侧栏：概览 / 实时流（WS）/ 事件时间线 */
type SidebarProps = {
  canvasId: string;
  projectId?: string | null;
  node: CanvasNode;
  onClose: () => void;
  onTraceFinding?: () => void;
  broadcastItems?: readonly CanvasBroadcastItem[];
  messages?: readonly CanvasHumanMessage[];
  onSendMessage?: () => void;
};

export function Sidebar(props: SidebarProps) {
  const userKey = humanInterventionUiPrefUserKey(useOptionalAuth()?.me);
  const key = JSON.stringify([props.canvasId, props.node.id, props.node.job_id, userKey, getAuthGeneration()]);
  return <NodeSidebar key={key} {...props} />;
}

function NodeSidebar({
  canvasId,
  projectId,
  node,
  onClose,
  onTraceFinding,
  broadcastItems = [],
  messages = [],
  onSendMessage,
}: SidebarProps) {
  const confirm = useConfirmDialog();
  const [job, setJob] = useState<JobDetail | null>(null);
  const [expandedMessageIds, setExpandedMessageIds] = useState<string[]>([]);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [forceBusy, setForceBusy] = useState(false);
  const [forceMsg, setForceMsg] = useState<string | null>(null);
  // running 的 job 节点默认落到实时流 tab，其余落概览
  const [tab, setTab] = useState<Tab>(
    node.job_id && node.status === "running" ? "stream" : "overview",
  );
  const [streamOpened, setStreamOpened] = useState(tab === "stream");
  const jobStatus = job?.job.status ?? node.status ?? "";
  const canForceExit = Boolean(node.job_id && CANCELLABLE_NODE.has(jobStatus));

  useEffect(() => {
    setJob(null);
    const showStream = Boolean(node.job_id && node.status === "running");
    setTab(showStream ? "stream" : "overview");
    if (showStream) setStreamOpened(true);
    if (!node.job_id) return;
    const controller = new AbortController();
    api
      .job(node.job_id, controller.signal)
      .then((detail) => {
        if (!controller.signal.aborted) setJob(detail);
      })
      .catch(() => { /* best-effort: keep node summary visible when job fetch fails or aborts */ });
    return () => controller.abort();
  }, [node.id, node.job_id, node.status]);

  // 正文优先字段（fact.description / finding.summary 等）置顶；其余 body 字段跟后
  const PRIMARY_BODY_KEYS = ["description", "summary", "reason", "content"] as const;
  const body = node.body_json ?? {};
  const isCloseout = node.node_type === "knowledge_closeout";
  const closeoutRoot = typeof body.root_node_id === "string" ? body.root_node_id : null;
  const primaryEntries = PRIMARY_BODY_KEYS
    .filter((k) => body[k] != null && String(body[k]).trim() !== "")
    .map((k) => [k, body[k]] as const);
  const bodyEntries = Object.entries(body).filter(
    ([k]) => !["last_progress", "severity", ...PRIMARY_BODY_KEYS].includes(k),
  );
  const runtimeImage = (job?.job.agent_snapshot_json?.runtime_image ?? null) as Record<string, unknown> | null;
  const runtimeEvidence = (job?.job.payload_json?.runtime_evidence ?? null) as Record<string, unknown> | null;

  // fact 节点验证状态（needs_human 时提供人工确认 / 明确排除）
  const verification =
    node.node_type === "fact" && node.verification_status
      ? (VERIFICATION_META[node.verification_status] ?? {
          label: node.verification_status,
          color: "#71717a",
        })
      : null;

  /** 人工处理事实：确认 / 排除后关闭侧栏（画布轮询会反映新状态并推进报告） */
  const setVerification = async (status: "verified" | "rejected") => {
    setVerifyBusy(true);
    try {
      await api.setFactVerification(canvasId, node.id, status);
      onClose();
    } catch {
      // 失败由画布轮询呈现
    } finally {
      setVerifyBusy(false);
    }
  };

  const forceExit = async () => {
    if (!node.job_id || !canForceExit) return;
    if (!await confirm({
      title: node.node_type === "human" ? "强制退出此人工请求对应的 Job？" : `强制退出「${node.title}」对应的 Job？`,
      description: "将立即取消调度、回收沙箱并标记为 cancelled，当前执行不可恢复。",
      confirmLabel: "强制退出",
      tone: "danger",
    })) return;
    setForceBusy(true);
    setForceMsg(null);
    try {
      await api.cancelJob(node.job_id, { force: true, reason: "强制退出" });
      setForceMsg("已强制退出");
      const next = await api.job(node.job_id);
      setJob(next);
    } catch (e) {
      setForceMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setForceBusy(false);
    }
  };

  return (
    <aside className="theme-drawer deepsonar-sidebar absolute inset-y-2 right-2 z-20 flex min-h-0 min-w-0 w-[calc(100%-1rem)] max-w-[420px] flex-col overflow-hidden rounded-[22px] ring-1 ring-[var(--line-strong)]">
      {/* 头部 */}
      <div className="flex min-w-0 shrink-0 flex-wrap items-start gap-3 border-b border-white/[.05] px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">
              {isCloseout ? "任务收尾" : node.node_type}
            </span>
            {!isCloseout && node.node_type !== "fact" && node.status && <StatusDot status={jobStatus || node.status} />}
            {verification && (
              <span
                className="rounded border px-1 font-mono text-[11px]"
                style={{ color: verification.color, borderColor: `${verification.color}66` }}
              >
                {verification.label}
              </span>
            )}
          </div>
          <h2 className="mt-1 break-words text-[16px] font-semibold leading-snug text-zinc-100">
            {node.node_type === "human" ? "人工请求" : node.title}
          </h2>
          {forceMsg && (
            <div className={`mt-1.5 break-words font-mono text-[11px] ${forceMsg === "已强制退出" ? "text-acc-300" : "text-red-300"}`}>
              {forceMsg}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onTraceFinding && (
            <button
              type="button"
              onClick={onTraceFinding}
              title="只看此 Finding 的验证链路"
              className="inline-flex items-center gap-1 rounded-md border border-acc-500/25 px-2 py-1 font-mono text-[11px] text-acc-300 transition-colors hover:bg-acc-500/[.08]"
            >
              <TreeStructure size={12} />
              查看链路
            </button>
          )}
          {onSendMessage && (
            <button type="button" onClick={onSendMessage} className="human-message-inline-action" title="向此活动运行发送消息">
              <PaperPlaneTilt size={12} /> 发消息
            </button>
          )}
          {canForceExit && (
            <button
              type="button"
              disabled={forceBusy}
              onClick={() => void forceExit()}
              title="强制退出运行中的 Job"
              className="inline-flex items-center gap-1 rounded-md border border-red-900/50 px-2 py-1 font-mono text-[11px] text-red-300 transition-colors hover:bg-red-950/40 disabled:opacity-50"
            >
              <Stop size={12} weight="fill" />
              {forceBusy ? "退出中…" : "强制退出"}
            </button>
          )}
          <button
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-1 text-zinc-500 transition-colors hover:bg-ink-800 hover:text-zinc-200"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* tab 栏（实时流只对 job 节点有意义） */}
      <div className="flex min-w-0 shrink-0 gap-1 overflow-x-auto overscroll-contain border-b border-white/[.05] px-4 py-2">
        {TABS.filter((t) => t.key !== "stream" || node.job_id).map((t) => (
          <button
            key={t.key}
            onClick={() => { setTab(t.key); if (t.key === "stream") setStreamOpened(true); }}
            className={`shrink-0 rounded-full px-3 py-1.5 text-[11px] transition-colors ${
              tab === t.key
                ? "bg-white/[.08] text-zinc-100"
                : "text-zinc-600 hover:bg-white/[.04] hover:text-zinc-300"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* 实时流：常驻挂载，切 tab 不断连，只隐藏 */}
      {node.job_id && (
        <div className={`min-h-0 min-w-0 flex-1 overflow-hidden ${tab === "stream" ? "" : "hidden"}`}>
          <LiveStream
            jobId={node.job_id}
            active={streamOpened}
            jobStatus={jobStatus}
            agentLabel={node.title}
            humanMessages={messages}
            composer={
              <InlineJobMessageComposer
                canvasId={canvasId}
                projectId={projectId}
                jobId={node.job_id}
                jobType={job?.job.type ?? String(node.body_json?.type ?? "")}
                jobStatus={jobStatus}
                targetNodeId={node.id}
                targetLabel={node.title}
              />
            }
          />
        </div>
      )}

      {/* 概览 / 事件 */}
      {tab !== "stream" && (
        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-3">
          {tab === "overview" && isCloseout && (projectId && closeoutRoot
            ? <KnowledgeCloseoutDetails key={`${projectId}:${closeoutRoot}`} projectId={projectId} rootId={closeoutRoot} allowEvaluation />
            : <p className="text-sm text-zinc-400">暂未取得知识沉淀详情。</p>)}
          {tab === "overview" && !isCloseout && (
            <>
              {/* 待人工处理事实：人工确认 / 明确排除（§5.2-6；处理后调度器会尝试推进报告） */}
              {node.node_type === "fact" && node.verification_status && factHumanActions(node.verification_status).includes("verified") && (
                <div className="mb-3 rounded-lg border border-amber-800/50 bg-amber-950/20 px-3 py-2.5">
                  <div className="text-[13px] leading-relaxed text-amber-200/90">
                    该事实的证据信任态需要人工收口；确认或排除不会改写 Finding 技术验证。
                  </div>
                  <div className="mt-2 flex gap-2">
                    <button
                      onClick={() => setVerification("verified")}
                      disabled={verifyBusy}
                      className="flex items-center gap-1 rounded-md border border-emerald-900/60 px-2.5 py-1 font-mono text-[12px] text-emerald-300 transition-colors hover:bg-emerald-950/40 disabled:opacity-50"
                    >
                      <SealCheck size={12} /> 标记已验证
                    </button>
                    <button
                      onClick={() => setVerification("rejected")}
                      disabled={verifyBusy}
                      className="flex items-center gap-1 rounded-md border border-red-900/60 px-2.5 py-1 font-mono text-[12px] text-red-300 transition-colors hover:bg-red-950/40 disabled:opacity-50"
                    >
                      <Prohibit size={12} /> 排除
                    </button>
                  </div>
                </div>
              )}
              <HumanMessageList
                messages={messages}
                heading={node.node_type === "human" ? "人工消息" : "发往此节点"}
                expandedIds={expandedMessageIds}
                onExpandedIdsChange={setExpandedMessageIds}
              />
              {(node.node_type === "fact" || node.node_type === "finding") && (
                <section className="broadcast-sidebar-section mb-3" aria-label="广播目标明细">
                  <div className="broadcast-sidebar-heading">
                    <span>广播目标投递</span>
                    <strong>{broadcastItems.length}</strong>
                  </div>
                  {broadcastItems.length === 0 ? (
                    <p className="broadcast-sidebar-empty">账本中暂无目标投递。</p>
                  ) : (
                    <ol className="broadcast-sidebar-list">
                      {broadcastItems.map((item) => (
                        <li key={item.id}>
                          <span
                            className="broadcast-status-dot"
                            style={{ background: BROADCAST_STATUS_COLOR[item.delivery_status] }}
                          />
                          <div>
                            <strong>{item.target_node_title ?? item.target_role ?? "目标节点暂不可见"}</strong>
                            <span>{item.target_role_kind ?? item.target_node_type ?? "运行目标"} · 第 {item.attempt} 次</span>
                            <span style={{ color: BROADCAST_STATUS_COLOR[item.delivery_status] }}>
                              {broadcastStatusLabel(item.delivery_status)}
                            </span>
                            {item.error && <small>{item.error}</small>}
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                  <p className="broadcast-sidebar-note">“已注入 Agent 会话”仅表示传输完成，不表示 Agent 已阅读或处理。</p>
                </section>
              )}
              {node.node_type === "human" && <details className="mb-3">
                <summary>查看节点原文（未经核验）</summary>
                <blockquote className="whitespace-pre-wrap break-words">{node.title}{"\n"}{JSON.stringify(body, null, 2)}</blockquote>
              </details>}
              {node.node_type !== "human" && Boolean(node.body_json?.severity) && (
                <div className="mb-2 flex items-center gap-2 rounded-lg border border-ink-800 bg-ink-850 px-3 py-2">
                  <span className="font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">severity</span>
                  <span
                    className="ml-auto font-mono text-[14px] font-medium uppercase"
                    style={{ color: SEVERITY_COLOR[String(node.body_json.severity)] ?? "#71717a" }}
                  >
                    {String(node.body_json.severity)}
                  </span>
                </div>
              )}
              {/* 正文优先：fact.description / finding.summary 等 */}
              {node.node_type !== "human" && primaryEntries.length > 0 && (
                <div className="mb-3 divide-y divide-ink-800/70 rounded-lg border border-ink-800/80 bg-ink-900/40 px-3">
                  {primaryEntries.map(([k, v]) => (
                    <Field key={k} k={k} v={typeof v === "string" ? v : JSON.stringify(v, null, 2)} />
                  ))}
                </div>
              )}
              <div className="divide-y divide-ink-800/70">
                {node.node_type !== "human" && bodyEntries.map(([k, v]) => (
                  <Field key={k} k={k} v={typeof v === "string" ? v : JSON.stringify(v, null, 2)} />
                ))}
              </div>
              {node.node_type !== "human" && primaryEntries.length === 0 && bodyEntries.length === 0 && (
                <div className="py-6 text-center font-mono text-[13px] text-zinc-600">
                  该节点暂无正文内容
                </div>
              )}
              {job && (
                <div className="mt-3 divide-y divide-ink-800/70 border-t border-ink-800 pt-1">
                  {runtimeImage && <Field k="runtime image" v={String(runtimeImage.image_key ?? runtimeImage.image_ref ?? "unknown")} markdown={false} />}
                  {Boolean(runtimeImage?.image_digest) && <Field k="image digest" v={String(runtimeImage?.image_digest)} markdown={false} />}
                  {Boolean(runtimeImage?.tools_manifest_sha256) && <Field k="tools manifest" v={String(runtimeImage?.tools_manifest_sha256)} markdown={false} />}
                  {Boolean(runtimeEvidence?.admission_scan_id) && <Field k="admission scan" v={String(runtimeEvidence?.admission_scan_id)} markdown={false} />}
                  {job.job.started_at && <Field k="started" v={new Date(job.job.started_at).toLocaleString()} markdown={false} />}
                  {job.job.finished_at && <Field k="finished" v={new Date(job.job.finished_at).toLocaleString()} markdown={false} />}
                </div>
              )}
              {job?.job.error && (
                <div className="mt-3 break-words rounded-lg border border-red-900/60 bg-red-950/40 px-3 py-2 text-red-300"><MarkdownView markdown={job.job.error} scrollable={false} /></div>
              )}
            </>
          )}

          {tab === "events" &&
            (job && job.events.length > 0 ? (
              <ol className="relative ml-1 border-l border-ink-700 pl-4">
                {job.events.map((e) => (
                  <li key={e.id} className="relative pb-3 last:pb-0">
                    <span
                      className="absolute -left-[21px] top-1.5 inline-block size-2 rounded-full border border-ink-950"
                      style={{ background: EVENT_COLOR[e.type] ?? "#71717a" }}
                    />
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-[12px] text-zinc-600">#{e.job_seq}</span>
                      <span
                        className="font-mono text-[13px] font-medium"
                        style={{ color: EVENT_COLOR[e.type] ?? "#a1a1aa" }}
                      >
                        {e.type}
                      </span>
                    </div>
                    {e.type === "human" ? <HumanEventSummary text={summarize(e.payload_json)} />
                      : <MarkdownView markdown={summarize(e.payload_json)} controls={false} scrollable={false} className="mt-0.5 text-zinc-400" />}
                  </li>
                ))}
              </ol>
            ) : (
              <div className="py-8 text-center font-mono text-[13px] text-zinc-600">
                {node.job_id ? "加载事件中…" : "该节点无关联 job 事件"}
              </div>
            ))}
        </div>
      )}
    </aside>
  );
}

function summarize(p: Record<string, unknown>): string {
  const s = (p.message as string) ?? (p.title as string) ?? (p.summary as string) ?? JSON.stringify(p);
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
}
