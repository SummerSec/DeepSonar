import { ArrowLeft, ArrowSquareOut, CaretDown, CaretRight } from "@phosphor-icons/react";
import { MessageAttachments } from "../components/MessageAttachments";
import { Bot, Radio, ShieldAlert, User, UserAlert } from "kubai-icons-react";
import { useEffect, useMemo, useState } from "react";
import { api, type CanvasHumanMessage, type CanvasNode } from "../api";
import { broadcastStatusLabel } from "../canvas-broadcasts";
import { InlineJobMessageComposer } from "../components/InlineJobMessageComposer";
import { ActionButton, SemanticChip, SmoothCollapse } from "../components/interactions/ActionPrimitives";
import { humanMessageDeliveryReason, humanMessageStatusLabel } from "../human-messages";
import { LiveStream, StreamView } from "../LiveStream";
import { describeProcessStreamPage, mergeStreamRecords, recordsToStreamBlocks } from "../live-stream-model";
import { MarkdownView } from "../MarkdownView";
import { STATUS_COLOR, VERIFICATION_META } from "../semantics";
import { SeverityBadge, STATUS_LABEL } from "../ui";
import { useHumanMessageRequest } from "../use-human-message-request";
import {
  describeHubResumeHint,
  evaluateGroupDraftRequestGuard,
  reconcileGroupDraftRequestLock,
  waitingRequestVersionForJob,
  type GroupChatMember,
  type GroupChatTimelineEntry,
  type GroupDraftRequestGuard,
  type GroupDraftRequestLock,
  type HubWakeSelectionMode,
} from "./task-group-chat-model";

function shortTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

/** 已结束成员的归档 Pi 对话视图（支持按页加载与 Hub 唤醒续聊）。 */
export function ArchivedMemberChat({
  member,
  canvasId,
  projectId,
  humanMessages,
  offerParallelDispatch = false,
  onHandoffToHub,
  onSent,
}: {
  member: GroupChatMember;
  canvasId: string;
  projectId: string | null;
  humanMessages: readonly CanvasHumanMessage[];
  offerParallelDispatch?: boolean;
  onHandoffToHub?: (member: GroupChatMember) => void;
  onSent: (msg: CanvasHumanMessage) => void;
}) {
  const [records, setRecords] = useState<Array<Record<string, unknown>>>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setRecords([]);
    setCursor(null);
    setHasMore(false);
    setNotice(null);
    setLoading(true);
    void api.jobStreamPage(member.jobId, { limit: 50 }).then((page) => {
      if (!alive) return;
      setRecords(page.items);
      setCursor(page.next_cursor);
      setHasMore(page.has_more);
      setNotice(describeProcessStreamPage(page));
      setLoading(false);
    }).catch((err) => {
      if (!alive) return;
      setNotice(err instanceof Error ? err.message : String(err));
      setLoading(false);
    });
    return () => { alive = false; };
  }, [member.jobId]);

  const loadMore = async () => {
    if (!cursor || !hasMore) return;
    try {
      const next = await api.jobStreamPage(member.jobId, { after: cursor, limit: 50 });
      setRecords((before) => mergeStreamRecords(before, next.items));
      setCursor(next.next_cursor);
      setHasMore(next.has_more);
      setNotice(describeProcessStreamPage(next));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const blocks = useMemo(() => recordsToStreamBlocks(records), [records]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] px-3 py-1.5 font-mono text-[10px] text-[var(--muted)]">
        <span>{loading ? "正在加载归档对话…" : `运行已结束 · 已加载 ${records.length} 条归档帧`}</span>
        <div className="flex items-center gap-2">
          {notice && <span className="text-amber-400">{notice}</span>}
          {hasMore && (
            <button type="button" onClick={() => void loadMore()} className="text-acc-300 hover:underline">
              加载更多
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        <StreamView
          blocks={blocks}
          runEnded
          hasMore={hasMore}
          agentLabel={`${member.cli ?? "agent"} · ${member.role}`}
          modelLabel={member.model ?? undefined}
          humanMessages={humanMessages}
          composer={
            <InlineJobMessageComposer
              canvasId={canvasId}
              projectId={projectId}
              jobId={member.jobId}
              jobType={member.jobType}
              jobStatus={member.status}
              agentCli={member.cli}
              targetNodeId={member.nodeId}
              targetLabel={member.label}
              allowWakeHub={member.isHub}
              offerParallelDispatch={member.isHub && offerParallelDispatch}
              onHandoffToHub={!member.isHub && onHandoffToHub ? () => onHandoffToHub(member) : undefined}
              onSent={onSent}
            />
          }
          emptyHint="此成员没有归档过程流"
        />
      </div>
    </div>
  );
}

/** 群聊单条时间线卡片。 */
export function GroupTimelineCard({
  entry,
  onMentionJob,
  onSelectMember,
  onOpenFinding,
  onOpenFact,
}: {
  entry: GroupChatTimelineEntry;
  onMentionJob: (jobId: string | null) => void;
  onSelectMember: (jobId: string) => void;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (entry.kind === "human") {
    const msg = entry.message;
    const label = humanMessageStatusLabel(msg.status);
    const reason = humanMessageDeliveryReason(msg);
    const badge = (
      <span className={`ds-pi-delivery-badge is-${msg.status}`} title={reason ? `${label} · ${reason}` : label}>
        {label}
      </span>
    );
    const stage = entry.targetStage;
    const stageToneClass = stage?.tone === "active"
      ? "text-emerald-400"
      : stage?.tone === "paused"
        ? "text-amber-400"
        : stage?.tone === "waiting"
          ? "text-sky-400"
          : "text-[var(--muted)]";
    return (
      <article className="ds-chat-card ds-chat-card--human">
        <header className="ds-chat-card-head">
          <span className="ds-chat-sender">
            <User size={12} trigger="none" />
            <span>{entry.sender}</span>
          </span>
          <span className="ds-chat-target-pill">→ {entry.targetLabel}</span>
          {reason ? (
            <details key={`${msg.id}:${msg.status}:${msg.delivery_blocked_reason}`} className="min-w-0 max-w-full">
              <summary className="cursor-pointer rounded px-1 py-2 text-xs focus-visible:outline-2 focus-visible:outline-offset-2">
                {badge} 投递原因
              </summary>
              <p className="pb-1 text-xs text-[var(--text)]">{reason}</p>
            </details>
          ) : badge}
          {stage && (
            <span className={`font-mono text-[10px] ${stageToneClass}`}>
              · {stage.label}
            </span>
          )}
          <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{shortTime(entry.at)}</span>
        </header>
        <div className="ds-chat-card-body">
          <MarkdownView markdown={msg.body} controls={false} scrollable={false} />
          <MessageAttachments message={msg} />
          {msg.ack_summary && (
            <div className="mt-1.5 font-mono text-[10px] text-emerald-400/90">
              Agent 确认摘要：{msg.ack_summary}
            </div>
          )}
          {msg.error && !reason && (
            <div className="mt-1.5 font-mono text-[10px] text-red-400">投递异常：{msg.error}</div>
          )}
          {entry.targetJobId && stage && (
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onSelectMember(entry.targetJobId!)}
                className={`ds-chat-inline-btn${stage.active ? " is-accent" : ""}`}
              >
                {stage.openLabel}
              </button>
            </div>
          )}
        </div>
      </article>
    );
  }

  if (entry.kind === "broadcast") {
    return (
      <article className="ds-chat-card ds-chat-card--broadcast">
        <header className="ds-chat-card-head">
          <button
            type="button"
            disabled={!entry.sourceJobId}
            onClick={() => entry.sourceJobId && onSelectMember(entry.sourceJobId)}
            className="ds-chat-sender hover:underline disabled:no-underline"
          >
            <Radio size={12} trigger="none" />
            <span>{entry.sender}</span>
          </button>
          <span className="font-mono text-[10px] text-[var(--muted)]">广播 {entry.sourceNodeType}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text)]">{entry.title}</span>
          <span className="font-mono text-[10px] text-[var(--muted)]">{shortTime(entry.at)}</span>
        </header>
        <div className="ds-chat-card-body">
          <div className="flex flex-wrap items-center gap-1.5">
            {entry.deliveries.map((d) => (
              <button
                key={d.id}
                type="button"
                onClick={() => onSelectMember(d.targetJobId)}
                className="ds-chat-delivery-chip"
                title={broadcastStatusLabel(d.status)}
              >
                <span>→ {d.targetLabel}</span>
                <span className="opacity-75">· {broadcastStatusLabel(d.status)}</span>
              </button>
            ))}
            {entry.preview && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="ml-auto inline-flex items-center gap-1 font-mono text-[10px] text-[var(--muted)] hover:text-[var(--text)]"
              >
                <CaretDown size={11} className={`transition-transform ${expanded ? "" : "-rotate-90"}`} />
                {expanded ? "收起载荷" : "查看载荷"}
              </button>
            )}
          </div>
          <SmoothCollapse open={expanded && Boolean(entry.preview)}>
            {entry.preview && <pre className="ds-pi-tool-live-out mt-2">{entry.preview}</pre>}
          </SmoothCollapse>
        </div>
      </article>
    );
  }

  if (entry.kind === "intervention") {
    const showBody = entry.pending || expanded;
    return (
      <article className={`ds-chat-card ds-chat-card--intervention${entry.pending ? " is-pending" : " is-resolved"}`}>
        <header className="ds-chat-card-head">
          <button
            type="button"
            disabled={!entry.jobId}
            onClick={() => entry.jobId && onSelectMember(entry.jobId)}
            className="ds-chat-sender hover:underline disabled:no-underline"
          >
            <UserAlert size={12} trigger="none" />
            <span>{entry.sender}</span>
          </button>
          <SemanticChip
            tone={entry.pending ? "warn" : "neutral"}
            dot={entry.pending}
            live={entry.pending}
            compact
            value={entry.pending ? "等待人工回复" : `人工请求 · ${STATUS_LABEL[entry.status] ?? entry.status}`}
          />
          {!entry.pending && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--muted)] hover:text-[var(--text)]"
            >
              <CaretDown size={11} className={`transition-transform ${expanded ? "" : "-rotate-90"}`} />
              {expanded ? "收起" : "查看详情"}
            </button>
          )}
          <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{shortTime(entry.at)}</span>
        </header>
        <SmoothCollapse open={showBody}>
          <div className="ds-chat-card-body">
            <p className="text-[13px] leading-relaxed text-[var(--text)]">{entry.reason}</p>
            <div className="mt-2.5 flex flex-wrap gap-2">
              {entry.pending && entry.jobId && (
                <ActionButton
                  variant="warn"
                  size="xs"
                  onClick={() => onMentionJob(entry.jobId)}
                >
                  @ 回复此请求
                </ActionButton>
              )}
              {entry.jobId && (
                <ActionButton
                  variant="secondary"
                  size="xs"
                  onClick={() => onSelectMember(entry.jobId!)}
                >
                  进入单聊查看上下文
                </ActionButton>
              )}
            </div>
          </div>
        </SmoothCollapse>
      </article>
    );
  }

  return (
    <article className="ds-chat-card ds-chat-card--milestone">
      <header className="ds-chat-card-head">
        <button
          type="button"
          disabled={!entry.jobId}
          onClick={() => entry.jobId && onSelectMember(entry.jobId)}
          className="ds-chat-sender hover:underline disabled:no-underline"
        >
          {entry.nodeType === "finding" ? <ShieldAlert size={12} trigger="none" /> : <Bot size={12} trigger="none" />}
          <span>{entry.sender}</span>
        </button>
        <span className="font-mono text-[10px] uppercase text-[var(--muted)]">{entry.nodeType}</span>
        {entry.severity && <SeverityBadge severity={entry.severity} />}
        {entry.status && (
          <SemanticChip
            tone="neutral"
            compact
            value={
              entry.nodeType === "fact"
                ? (VERIFICATION_META[entry.status]?.label ?? VERIFICATION_META.unverified.label)
                : (STATUS_LABEL[entry.status] ?? entry.status)
            }
          />
        )}
        <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{shortTime(entry.at)}</span>
      </header>
      <div className="ds-chat-card-body">
        <div className="text-[13px] font-medium text-[var(--text)]">{entry.title}</div>
        {entry.summary && <p className="mt-1 line-clamp-3 text-[12px] text-[var(--muted)]">{entry.summary}</p>}
        <div className="mt-2.5 flex flex-wrap gap-2">
          {entry.nodeType === "finding" && entry.findingId && onOpenFinding && (
            <ActionButton variant="secondary" size="xs" onClick={() => onOpenFinding(entry.findingId!)}>
              查看发现详情
            </ActionButton>
          )}
          {entry.nodeType === "fact" && onOpenFact && (
            <ActionButton variant="secondary" size="xs" onClick={() => onOpenFact(entry.nodeId)}>
              查看事实详情
            </ActionButton>
          )}
          {entry.jobId && (
            <ActionButton variant="ghost" size="xs" onClick={() => onSelectMember(entry.jobId!)}>
              打开成员单聊
            </ActionButton>
          )}
        </div>
      </div>
    </article>
  );
}

/** 成员单聊视图（含顶栏、活跃流与归档对话）。 */
export function SelectedMemberChatPane({
  member,
  memberCount,
  memberCountLabel,
  railCollapsed,
  toggleRailCollapsed,
  canvasId,
  projectId,
  executionPaused,
  memberMessages,
  offerParallelDispatch = false,
  onBackToGroup,
  onOpenJob,
  onHandoffToHub,
  onSent,
}: {
  member: GroupChatMember;
  memberCount: number;
  memberCountLabel?: string;
  railCollapsed: boolean;
  toggleRailCollapsed: () => void;
  canvasId: string;
  projectId: string | null;
  executionPaused: boolean;
  memberMessages: readonly CanvasHumanMessage[];
  offerParallelDispatch?: boolean;
  onBackToGroup: () => void;
  onOpenJob: (jobId: string) => void;
  onHandoffToHub?: (member: GroupChatMember) => void;
  onSent: (msg: CanvasHumanMessage) => void;
}) {
  return (
    <>
      <header className="ds-chat-header">
        {railCollapsed && (
          <button
            type="button"
            onClick={toggleRailCollapsed}
            aria-expanded={false}
            aria-label="展开成员栏"
            title="展开群聊成员栏"
            className="ds-chat-rail-toggle"
          >
            <CaretRight size={11} />
            <span>成员 ({memberCountLabel ?? memberCount})</span>
          </button>
        )}
        <button
          type="button"
          onClick={onBackToGroup}
          className="ds-chat-inline-btn"
        >
          <ArrowLeft size={12} />
          返回群聊
        </button>
        <span
          className={`inline-block size-2 rounded-full ${member.active ? "deepsonar-live-dot" : ""}`}
          style={{ background: STATUS_COLOR[member.status] ?? "#71717a" }}
        />
        <strong className="font-mono text-[13px] text-[var(--text)]">
          {member.label}
        </strong>
        {member.roundNumber !== null && (
          <span className="ds-chat-round-pill">第 {member.roundNumber} 轮</span>
        )}
        <span className="font-mono text-[11px] text-[var(--muted)]">
          {STATUS_LABEL[member.status] ?? member.status}
          {member.cli ? ` · ${member.cli}` : ""}
          {member.model ? ` · ${member.model}` : ""}
        </span>
        <button
          type="button"
          onClick={() => onOpenJob(member.jobId)}
          className="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--line)] px-2 py-1 font-mono text-[10px] text-[var(--muted)] hover:text-[var(--text)]"
        >
          <ArrowSquareOut size={12} />
          完整详情
        </button>
      </header>
      {member.active ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <LiveStream
            jobId={member.jobId}
            active
            jobStatus={member.status}
            canvasPaused={executionPaused}
            agentLabel={`${member.cli ?? "agent"} · ${member.role}`}
            modelLabel={member.model ?? undefined}
            humanMessages={memberMessages}
            composer={
              <InlineJobMessageComposer
                canvasId={canvasId}
                projectId={projectId}
                jobId={member.jobId}
                jobType={member.jobType}
                jobStatus={member.status}
                targetNodeId={member.nodeId}
                targetLabel={member.label}
                allowWakeHub={member.isHub}
                onSent={onSent}
              />
            }
          />
        </div>
      ) : (
        <ArchivedMemberChat
          member={member}
          canvasId={canvasId}
          projectId={projectId}
          humanMessages={memberMessages}
          offerParallelDispatch={member.isHub && offerParallelDispatch}
          onHandoffToHub={onHandoffToHub}
          onSent={onSent}
        />
      )}
    </>
  );
}
/** 群聊无活跃 Hub 时的双模式唤醒选择器（新开干净 Hub / 续接指定历史 Hub）。 */
export function GroupHubWakeModePicker({
  mode,
  endedHubs,
  selectedResumeHub,
  onChangeMode,
  onSelectResumeHub,
}: {
  mode: HubWakeSelectionMode;
  endedHubs: readonly GroupChatMember[];
  selectedResumeHub: GroupChatMember | null;
  onChangeMode: (mode: HubWakeSelectionMode) => void;
  onSelectResumeHub: (jobId: string) => void;
}) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px]" role="group" aria-label="群聊 Hub 唤醒方式">
      <span className="text-[var(--muted)]">Hub 唤醒：</span>
      <button
        type="button"
        aria-pressed={mode === "fresh"}
        onClick={() => onChangeMode("fresh")}
        className={`rounded-full px-2 py-0.5 transition-colors ${
          mode === "fresh"
            ? "bg-white/[.12] text-[var(--text)] ring-1 ring-[var(--line-strong)]"
            : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
        }`}
      >
        新开干净 Hub
      </button>
      <button
        type="button"
        aria-pressed={mode === "resume"}
        onClick={() => {
          onChangeMode("resume");
          if (!selectedResumeHub && endedHubs[0]) onSelectResumeHub(endedHubs[0].jobId);
        }}
        className={`rounded-full px-2 py-0.5 transition-colors ${
          mode === "resume"
            ? "bg-white/[.12] text-[var(--text)] ring-1 ring-[var(--line-strong)]"
            : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
        }`}
      >
        续接旧 Hub
      </button>
      {mode === "resume" && endedHubs.slice(0, 5).map((hub) => {
        const picked = selectedResumeHub?.jobId === hub.jobId;
        return (
          <button
            key={hub.jobId}
            type="button"
            aria-pressed={picked}
            onClick={() => onSelectResumeHub(hub.jobId)}
            className={`rounded-md border px-1.5 py-0.5 transition-colors ${
              picked
                ? "border-[var(--accent)] text-[var(--text)]"
                : "border-[var(--line)] text-[var(--muted)] hover:text-[var(--text)]"
            }`}
          >
            {hub.label} · {hub.jobId.slice(0, 8)}{hub.cli ? ` · ${hub.cli}` : ""}
          </button>
        );
      })}
      {mode === "resume" && selectedResumeHub && (
        <span className="w-full text-[var(--muted)]">{describeHubResumeHint(selectedResumeHub.cli)}</span>
      )}
    </div>
  );
}

/** 锁定群聊草稿针对的人工请求身份与版本，避免静默改投或降级为普通消息（#1670）。 */
export function useGroupDraftRequestGuard(input: {
  canvasId: string;
  nodes: readonly CanvasNode[];
  waitingRequestJobId: string | null;
  hasDraftContent: boolean;
}) {
  const { canvasId, nodes, waitingRequestJobId, hasDraftContent } = input;
  const [lock, setLock] = useState<GroupDraftRequestLock | null>(null);
  const version = useMemo(() => waitingRequestVersionForJob(nodes, waitingRequestJobId), [nodes, waitingRequestJobId]);
  const bound = useHumanMessageRequest(canvasId, waitingRequestJobId, version);
  useEffect(() => { setLock(null); }, [canvasId]);
  useEffect(() => {
    setLock((cur) => reconcileGroupDraftRequestLock({
      current: cur,
      hasDraftContent,
      waitingRequestJobId,
      versionHint: version,
      boundTarget: bound.target,
    }));
  }, [bound.target, hasDraftContent, version, waitingRequestJobId]);
  const guard = useMemo(
    () => evaluateGroupDraftRequestGuard({ lock, hasDraftContent, waitingRequestJobId, versionHint: version, boundTarget: bound.target }),
    [bound.target, hasDraftContent, lock, version, waitingRequestJobId],
  );
  const matchedRequestTarget = useMemo(() => {
    if (guard.blocked || !waitingRequestJobId || !bound.target) return null;
    if (lock && (lock.jobId !== waitingRequestJobId
      || (!lock.request && (lock.hintChanged || lock.versionHint !== version))
      || (lock.request && (lock.request.request_id !== bound.target.request_id
        || lock.request.expected_revision !== bound.target.expected_revision)))) {
      return null;
    }
    return bound.target;
  }, [bound.target, guard.blocked, lock, version, waitingRequestJobId]);
  return {
    bound,
    guard,
    matchedRequestTarget,
    confirmChanged: () => {
      if (waitingRequestJobId && bound.target) {
        setLock({
          jobId: waitingRequestJobId,
          versionHint: version,
          hintChanged: false,
          request: { jobId: waitingRequestJobId, ...bound.target },
        });
      }
    },
    confirmEnded: () => setLock(null),
    reset: () => setLock(null),
  };
}

/** 群聊人工请求绑定提示与草稿防静默改投/降级护栏（#1670）。 */
export function GroupDraftRequestBanner({
  waitingRequestJobId,
  boundStatus,
  boundError,
  boundReason,
  hasBoundTarget,
  showRetry = false,
  guard,
  canRepurposeOrdinary,
  busy,
  onRetry,
  onConfirmChanged,
  onConfirmEnded,
}: {
  waitingRequestJobId: string | null;
  boundStatus: "loading" | "loaded" | "error";
  boundError?: string;
  boundReason?: string;
  hasBoundTarget: boolean;
  showRetry?: boolean;
  guard: GroupDraftRequestGuard;
  canRepurposeOrdinary: boolean;
  busy: boolean;
  onRetry: () => void;
  onConfirmChanged: () => void;
  onConfirmEnded: () => void;
}) {
  return (
    <>
      {waitingRequestJobId && (
        <div className="ds-pi-composer-request">
          <span className="font-mono text-[10px] uppercase text-amber-400">绑定人工请求</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text)]">
            {boundStatus === "loading"
              ? "正在核对当前请求版本…"
              : boundError
                ? `读取失败：${boundError}`
                : boundReason ?? "回复后将由平台核验并恢复该运行"}
          </span>
          {(boundError || showRetry) && (
            <button
              type="button"
              disabled={busy}
              onClick={onRetry}
              className="rounded border border-amber-400/40 px-2 py-0.5 font-mono text-[10px] text-amber-300 hover:bg-amber-400/10"
            >
              重新读取当前请求
            </button>
          )}
        </div>
      )}
      {guard.blocked && guard.kind === "changed" && (
        <div role="alert" className="ds-pi-composer-feedback is-error flex flex-wrap items-center justify-between gap-2">
          <span>人工请求或版本已变化，已暂停发送。草稿和附件已保留，请核对上方当前请求，确认后再手动发送。</span>
          <button
            type="button"
            disabled={busy || !hasBoundTarget}
            onClick={onConfirmChanged}
            className="rounded border border-amber-400/50 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
          >
            确认用此草稿回复当前请求
          </button>
        </div>
      )}
      {guard.blocked && guard.kind === "ended" && (
        <div role="alert" className="ds-pi-composer-feedback is-error flex flex-wrap items-center justify-between gap-2">
          <span>当前运行已不再等待人工回复，已暂停发送。草稿和附件已保留，不会自动作为普通消息发送；请核对运行状态后再确认。</span>
          {canRepurposeOrdinary && (
            <button
              type="button"
              disabled={busy}
              onClick={onConfirmEnded}
              className="rounded border border-amber-400/50 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
            >
              确认改作普通消息
            </button>
          )}
        </div>
      )}
    </>
  );
}
