import { Funnel, TextAlignLeft, X } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type CanvasHumanMessage, type StreamPage } from "./api";
import { reverifyActiveUserSession } from "./auth-session";
import { useStreamScope } from "./use-stream-scope";
import { SlidingTabPill, ThinkingPill } from "./components/interactions/ActionPrimitives";
import {
  classifyWsTicketFailure,
  describeProcessStreamPage,
  describeStartingJobStatus,
  filterStreamBlocks,
  isStartingJobStatus,
  reduceStreamItem,
  type StreamBlock,
  type StreamItem,
  type StreamKindFilter,
} from "./live-stream-model";
import { MarkdownView } from "./MarkdownView";
import {
  AssistantTurnHeader,
  countStreamKinds,
  groupStreamBlocks,
  ReasoningAccordionCard,
  ToolTraceGroupCard,
  UserMessageCard,
} from "./components/interactions/StreamTraceBlocks";

export {
  classifyWsTicketFailure,
  describeProcessStreamPage,
  describeStartingJobStatus,
  filterStreamBlocks,
  isStartingJobStatus,
  recordsToStreamBlocks,
  redactToolValue,
  reduceStreamItem,
  streamItemKey,
  type StreamBlock,
  type StreamItem,
  type StreamKindFilter,
} from "./live-stream-model";

/**
 * Agent 过程流视图：HTTP 补读只认 evidence，WS 只投递已落盘帧。
 * - 先 GET /jobs/:id/evidence/stream，再订 /api/ws
 * - 终态 4409 后再补一次归档；跨副本不可见 4415 / visibility=unavailable 显式停 WS；未落盘要显式报告
 */

const KIND_OPTIONS: { value: StreamKindFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "user", label: "消息" },
  { value: "text", label: "文本" },
  { value: "reasoning", label: "思考" },
  { value: "tool", label: "工具" },
  { value: "meta", label: "系统" },
];

/** 过程流筛选条 + Pi 风格对话列表（实时 / 归档共用） */
export function StreamView({
  blocks,
  live,
  connected,
  runEnded = false,
  hasMore = false,
  emptyHint,
  agentLabel,
  modelLabel,
  dispatchedPrompt,
  humanMessages,
  composer,
  pendingStatusLabel,
}: {
  blocks: StreamBlock[];
  live?: boolean;
  connected?: boolean;
  runEnded?: boolean;
  hasMore?: boolean;
  emptyHint?: string;
  agentLabel?: string;
  modelLabel?: string;
  dispatchedPrompt?: string | null;
  humanMessages?: readonly CanvasHumanMessage[];
  composer?: ReactNode;
  pendingStatusLabel?: string | null;
}) {
  const filterLayoutId = useId();
  const [kind, setKind] = useState<StreamKindFilter>("all");
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [expandedReasoning, setExpandedReasoning] = useState<Set<string>>(() => new Set());

  const humanById = useMemo(() => {
    const map = new Map<string, CanvasHumanMessage>();
    for (const msg of humanMessages ?? []) map.set(msg.id, msg);
    return map;
  }, [humanMessages]);

  const enrichedBlocks = useMemo(() => {
    const streamMessageIds = new Set<string>();
    for (const b of blocks) {
      if (b.kind === "user" && b.messageId) streamMessageIds.add(b.messageId);
    }
    const prefix: StreamBlock[] = [];
    if (dispatchedPrompt?.trim()) {
      prefix.push({
        kind: "user",
        key: "prompt:initial",
        source: "prompt",
        sender: "任务下发",
        text: dispatchedPrompt.trim(),
      });
    }
    const extraMessages: StreamBlock[] = (humanMessages ?? [])
      .filter((msg) => !streamMessageIds.has(msg.id))
      .sort((a, b) => a.planned_at.localeCompare(b.planned_at))
      .map((msg) => ({
        kind: "user" as const,
        key: `human-ledger:${msg.id}`,
        source: "human" as const,
        sender: "人工",
        messageId: msg.id,
        text: msg.body,
        at: Date.parse(msg.planned_at) || undefined,
      }));
    return [...prefix, ...blocks, ...extraMessages];
  }, [blocks, dispatchedPrompt, humanMessages]);

  const counts = useMemo(() => countStreamKinds(enrichedBlocks), [enrichedBlocks]);
  const visible = useMemo(() => filterStreamBlocks(enrichedBlocks, kind, query), [enrichedBlocks, kind, query]);
  const grouped = useMemo(() => groupStreamBlocks(visible), [visible]);
  const activeRunningTool = useMemo(() => {
    if (runEnded) return null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === "tool" && !b.done && !b.endedWithoutResult) return b;
    }
    return null;
  }, [blocks, runEnded]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [visible, follow]);

  const toggleToolStep = (key: string) => setExpanded((before) => {
    const next = new Set(before);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const toggleReasoning = (key: string) => setExpandedReasoning((before) => {
    const next = new Set(before);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-white/[.06] px-3 py-2">
        {live && (
          <>
            <span
              className={`inline-block size-1.5 rounded-full ${connected ? "deepsonar-live-dot bg-acc-500" : "bg-zinc-600"}`}
            />
            <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-zinc-500">
              {connected ? "live" : pendingStatusLabel ? "启动中" : "已断开"}
            </span>
            <span className="mx-0.5 h-3 w-px bg-white/[.08]" />
          </>
        )}
        <Funnel size={12} className="shrink-0 text-zinc-600" />
        <div className="flex flex-wrap gap-1" role="group" aria-label="日志级别筛选">
          {KIND_OPTIONS.map((opt) => {
            const count = counts[opt.value];
            const hasToolErrors = opt.value === "tool" && counts.failedTools > 0;
            const selected = kind === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={selected}
                onClick={() => setKind(opt.value)}
                className={`relative inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[10px] transition-colors ${
                  selected
                    ? "text-[var(--text-strong)]"
                    : "text-zinc-500 hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                }`}
              >
                {selected && <SlidingTabPill layoutId={`stream-filter-${filterLayoutId}`} />}
                <span className="relative z-[1]">{opt.label}</span>
                <span className="relative z-[1] opacity-70">{count}</span>
                {hasToolErrors && (
                  <span className="relative z-[1] rounded-full bg-red-500/20 px-1 text-[9px] text-[var(--badge-failed)]">
                    {counts.failedTools} 错
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <input
          aria-label="搜索实时流"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索文本 / 思考 / 工具…"
          className="theme-input-surface min-h-8 min-w-[8rem] flex-1 rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-zinc-300 ring-1 placeholder:text-zinc-700"
        />
        {(kind !== "all" || query) && (
          <button
            type="button"
            onClick={() => {
              setKind("all");
              setQuery("");
            }}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 font-mono text-[10px] text-zinc-500 ring-1 ring-white/[.08] hover:text-zinc-200"
          >
            <X size={10} /> 清除
          </button>
        )}
        <span className="font-mono text-[10px] text-zinc-600">
          {visible.length}/{enrichedBlocks.length}
        </span>
        {!follow && (
          <button
            type="button"
            onClick={() => setFollow(true)}
            className="rounded-md border border-ink-700 px-2 py-0.5 font-mono text-[11px] text-zinc-400 transition-colors hover:border-ink-600 hover:text-zinc-200"
          >
            回到底部
          </button>
        )}
      </div>
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-2"
      >
        {enrichedBlocks.length === 0 && (
          <div className="py-8 text-center font-mono text-[13px] text-zinc-600">
            {emptyHint ?? "等待 agent 事件…"}
          </div>
        )}
        {enrichedBlocks.length > 0 && visible.length === 0 && (
          <div className="py-8 text-center font-mono text-[13px] text-zinc-600">没有匹配当前筛选的过程</div>
        )}
        {grouped.map((entry, idx) => {
          const prev = idx > 0 ? grouped[idx - 1] : null;
          const isAssistantEntry = entry.kind === "tool-group" || entry.block.kind === "text";
          const prevWasAssistant = prev != null && (prev.kind === "tool-group" || prev.block.kind === "text");
          const isLastEntry = idx === grouped.length - 1;
          const showTurnHead = isAssistantEntry && !prevWasAssistant;

          if (entry.kind === "tool-group") {
            return (
              <div key={entry.key} className="ds-pi-turn-item">
                {showTurnHead && (
                  <AssistantTurnHeader
                    agentLabel={agentLabel}
                    modelLabel={modelLabel}
                    streaming={Boolean(live && !runEnded && isLastEntry)}
                    phaseLabel={activeRunningTool ? `调用 ${activeRunningTool.name}` : "输出中"}
                  />
                )}
                <ToolTraceGroupCard
                  steps={entry.steps}
                  expandedStepKeys={expanded}
                  onToggleStep={toggleToolStep}
                  runEnded={runEnded}
                  hasMore={hasMore}
                />
              </div>
            );
          }
          const b = entry.block;
          if (b.kind === "user") {
            return (
              <UserMessageCard
                key={b.key}
                block={b}
                ledgerMessage={b.messageId ? humanById.get(b.messageId) : undefined}
                defaultCollapsed={b.source === "prompt"}
              />
            );
          }
          if (b.kind === "text") {
            return (
              <div key={b.key} className="ds-pi-turn-item">
                {showTurnHead && (
                  <AssistantTurnHeader
                    agentLabel={agentLabel}
                    modelLabel={modelLabel}
                    streaming={Boolean(live && !runEnded && isLastEntry)}
                    phaseLabel={b.reasoning ? "思考中" : "生成回复"}
                  />
                )}
                {b.reasoning ? (
                  <ReasoningAccordionCard
                    block={b}
                    expanded={expandedReasoning.has(b.key)}
                    streaming={Boolean(live && !runEnded && isLastEntry)}
                    onToggle={() => toggleReasoning(b.key)}
                  />
                ) : (
                  <div className="ds-pi-assistant-body">
                    <MarkdownView markdown={b.text} controls={false} scrollable={false} />
                  </div>
                )}
              </div>
            );
          }
          return (
            <div key={b.key} className="ds-pi-meta-line">
              <TextAlignLeft size={11} />
              <span>{b.text}</span>
            </div>
          );
        })}
        {live && !runEnded && blocks.length > 0 && (() => {
          const lastBlock = blocks[blocks.length - 1];
          const phase = activeRunningTool
            ? `执行 ${activeRunningTool.action || activeRunningTool.name}`
            : lastBlock?.kind === "text" && lastBlock.reasoning
              ? "正在推理…"
              : "正在生成回复…";
          return (
            <div className="mt-2 pb-1">
              <ThinkingPill compact label={phase} />
            </div>
          );
        })()}
      </div>
      {live && (
        <div className="ds-pi-status-footer">
          <span className={`inline-block size-1.5 rounded-full ${!runEnded && connected ? "deepsonar-live-dot bg-acc-500" : "bg-zinc-600"}`} />
          <span className="min-w-0 flex-1 truncate">
            {runEnded
              ? "会话已结束"
              : activeRunningTool
                ? `正在执行工具：${activeRunningTool.action || activeRunningTool.name}`
                : connected
                  ? "对话实时同步中"
                  : pendingStatusLabel || "连接重连中…"}
          </span>
          {modelLabel && <span className="shrink-0 opacity-75">{modelLabel}</span>}
        </div>
      )}
      {composer}
    </div>
  );
}

type LiveStreamProps = {
  jobId: string;
  active: boolean;
  jobStatus?: string | null;
  canvasPaused?: boolean;
  agentLabel?: string;
  modelLabel?: string;
  dispatchedPrompt?: string | null;
  humanMessages?: readonly CanvasHumanMessage[];
  composer?: ReactNode;
};

export function LiveStream(props: LiveStreamProps) {
  const scope = useStreamScope();
  // 只有读取父层数据的组件也完成换代，才能接收其提示词和消息。
  const [parentScope] = useState(scope);
  const sameOwner = parentScope === scope;
  return props.active ? (
    <StreamSession
      key={JSON.stringify([props.jobId, scope])}
      {...props}
      dispatchedPrompt={sameOwner ? props.dispatchedPrompt : null}
      humanMessages={sameOwner ? props.humanMessages : undefined}
      composer={sameOwner ? props.composer : undefined}
    />
  ) : null;
}

function StreamSession({
  jobId,
  jobStatus,
  canvasPaused,
  agentLabel,
  modelLabel,
  dispatchedPrompt,
  humanMessages,
  composer,
}: LiveStreamProps) {
  const waitingForStart = isStartingJobStatus(jobStatus);
  const startingNotice = waitingForStart ? describeStartingJobStatus(jobStatus, { canvasPaused }) : null;
  const jobStatusRef = useRef(jobStatus);
  const canvasPausedRef = useRef(canvasPaused);
  jobStatusRef.current = jobStatus;
  canvasPausedRef.current = canvasPaused;

  const [blocks, setBlocks] = useState<StreamBlock[]>([]);
  const [denied, setDenied] = useState(false);
  // 父层可能仍持有上个身份的数据。WS 建连早于服务端项目校验，等首个快照或归档读成功。
  const [streamVerified, setStreamVerified] = useState(false);
  const [connected, setConnected] = useState(false);
  const [runEnded, setRunEnded] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [status, setStatus] = useState(() => startingNotice ?? "正在申请实时流凭证…");

  useEffect(() => {
    if (!waitingForStart || denied) return;
    setConnected(false);
    setRunEnded(false);
    setStatus(startingNotice ?? "正在启动运行，等待连接实时流…");
  }, [denied, waitingForStart, startingNotice]);

  useEffect(() => {
    if (denied || waitingForStart) return;
    let alive = true;
    let ws: WebSocket | null = null;
    let retryTimer: number | undefined;
    let retry = 0;
    let cursor: string | null = null;
    const seen = new Set<string>();
    setStreamVerified(false);
    setBlocks([]);
    setConnected(false);
    setRunEnded(false);
    setHasMore(false);

    const deny = (status: 401 | 403) => {
      alive = false;
      setDenied(true);
      setConnected(false);
      setBlocks([]);
      setHasMore(false);
      setStatus(status === 401 ? "实时流鉴权失败，请重新登录" : "当前账号无权查看实时流");
    };
    const handleHttpDenial = (error: unknown) => {
      if (!error || typeof error !== "object" || !("status" in error)) return false;
      if (error.status !== 401 && error.status !== 403) return false;
      deny(error.status);
      return true;
    };

    const appendPage = (page: StreamPage) => {
      const items = page.items ?? [];
      const fresh = items.filter((item) => {
        const streamItem = item as unknown as StreamItem;
        const key = `${streamItem.attempt_id ?? "legacy"}:${streamItem.seq}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      setBlocks((before) => fresh.reduce((next, item) => reduceStreamItem(next, item as unknown as StreamItem), before));
      if (page.next_cursor) cursor = page.next_cursor;
      setHasMore(Boolean(page.has_more));
      if (page.live === false) setRunEnded(true);
      const notice = describeProcessStreamPage(page);
      if (notice) setStatus(notice);
    };

    const drainTerminalArchive = async () => {
      let lastNotice: string | null = null;
      for (let pageNo = 0; pageNo < 20; pageNo += 1) {
        const previousCursor = cursor;
        const last = await api.jobStreamPage(jobId, { after: cursor, limit: 50 });
        if (!alive) return;
        appendPage(last);
        setStreamVerified(last.visibility !== "unavailable");
        lastNotice = describeProcessStreamPage(last);
        if (!last.has_more || !last.next_cursor || last.next_cursor === previousCursor) break;
      }
      if (!alive) return;
      setRunEnded(true);
      setStatus(lastNotice ?? "Job 已结束，实时流已关闭；可查看归档过程");
    };

    const connect = async () => {
      if (!alive) return;
      try {
        // Reconnects first backfill the durable/active evidence tail.  The bus
        // itself is best-effort and may have evicted frames while disconnected.
        const backfill = await api.jobStreamPage(jobId, {
          after: cursor,
          limit: 50,
          tail: cursor === null,
        });
        if (!alive) return;
        appendPage(backfill);
        // Non-owner / missing local evidence: do not open WS just to receive 4415.
        if (backfill.visibility === "unavailable") {
          setConnected(false);
          setStatus(describeProcessStreamPage(backfill) ?? "本副本看不到已确认的过程证据");
          return;
        }
        if (backfill.live === false) setStreamVerified(true);
        setStatus("正在申请实时流凭证…");
        const ticket = await api.createWsTicket(jobId);
        if (!alive) return;
        const proto = location.protocol === "https:" ? "wss" : "ws";
        const query = new URLSearchParams({ job_id: jobId, ticket: ticket.ticket });
        if (cursor) query.set("after", cursor);
        const socket = new WebSocket(`${proto}://${location.host}/api/ws?${query.toString()}`);
        ws = socket;
        socket.onopen = () => {
          if (!alive || ws !== socket) return;
          retry = 0;
          setConnected(true);
          setStatus("实时流已连接");
        };
        socket.onclose = (event) => {
          if (!alive || ws !== socket) return;
          ws = null;
          setConnected(false);
          const terminal = event.code === 4400 || event.code === 4410 || event.code === 4404 || event.code === 4409 || event.code === 4415;
          if (event.code === 4400) setStatus("实时流游标 INVALID_CURSOR，请刷新归档");
          else if (event.code === 4410) setStatus("实时流游标 CURSOR_GAP，请刷新归档");
          else if (event.code === 4401) {
            deny(401);
            void reverifyActiveUserSession();
            return;
          }
          else if (event.code === 4403) {
            deny(403);
            return;
          }
          else if (event.code === 4404) setStatus("Job 不存在，无法读取实时流");
          else if (event.code === 4415) setStatus("本副本看不到已确认的过程证据（未共享 BLOB_DIR，或 Job 在其他 Scheduler）");
          else if (event.code === 1013) setStatus("实时流背压，正在通过 HTTP 补齐…");
          else if (event.code !== 4409) setStatus("实时流已断开，正在重连…");
          if (event.code === 4409) {
            void drainTerminalArchive().catch((error) => {
              if (alive && !handleHttpDenial(error)) {
                setRunEnded(true);
                setStatus("Job 已结束，实时流已关闭；可查看归档过程");
              }
            });
            return;
          }
          if (terminal) { alive = false; return; }
          retryTimer = window.setTimeout(connect, Math.min(5000, 500 * 2 ** retry++));
        };
        socket.onerror = () => {
          if (alive && ws === socket) setStatus("实时流连接错误，正在重连…");
        };
        socket.onmessage = (ev) => {
          if (!alive || ws !== socket) return;
          try {
            const payload = JSON.parse(String(ev.data)) as StreamPage | StreamItem;
            if (Array.isArray((payload as StreamPage).items)) {
              setStreamVerified((payload as StreamPage).visibility !== "unavailable");
              appendPage(payload as StreamPage);
              return;
            }
            const item = payload as StreamItem;
            if (!Number.isFinite(item.seq)) return;
            setStreamVerified(true);
            const key = `${item.attempt_id ?? "legacy"}:${item.seq}`;
            if (!seen.has(key)) {
              seen.add(key);
              setBlocks((before) => reduceStreamItem(before, item));
            }
            if (item.cursor) cursor = item.cursor;
          } catch {
            // 非 JSON 帧忽略
          }
        };
      } catch (error) {
        if (!alive || handleHttpDenial(error)) return;
        setConnected(false);
        const failure = classifyWsTicketFailure(error, {
          jobStatus: jobStatusRef.current,
          canvasPaused: canvasPausedRef.current,
        });
        if (failure.runEnded) setRunEnded(true);
        setStatus(failure.statusText);
        if (failure.retryable) {
          retryTimer = window.setTimeout(connect, Math.min(5000, 500 * 2 ** retry++));
        }
      }
    };
    void connect();
    return () => {
      alive = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [denied, jobId, waitingForStart]);

  if (denied) return <div role="status" className="px-3 py-2 text-xs text-[var(--muted)]">{status}</div>;
  const showStatusNotice = status !== "实时流已连接";
  return <div className="flex h-full min-h-0 flex-col">
    {showStatusNotice && (
      <div
        role="status"
        className={`border-b border-[var(--line)] px-3 py-1.5 font-mono text-[10px] ${
          runEnded ? "text-[var(--muted)]" : "text-[var(--badge-warn)]"
        }`}
      >
        {status}
      </div>
    )}
    <div className="min-h-0 flex-1">
      <StreamView
        blocks={blocks}
        live
        connected={connected}
        runEnded={runEnded}
        hasMore={hasMore}
        agentLabel={agentLabel}
        modelLabel={modelLabel}
        dispatchedPrompt={streamVerified && !waitingForStart ? dispatchedPrompt : null}
        humanMessages={streamVerified && !waitingForStart ? humanMessages : undefined}
        composer={composer}
        pendingStatusLabel={waitingForStart ? startingNotice : null}
        emptyHint={startingNotice ?? "等待 agent 事件…（实时流与归档会自动补齐）"}
      />
    </div>
  </div>;
}
