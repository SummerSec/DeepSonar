import { CaretDown, CaretLeft, CaretRight, File, UploadSimple, X } from "@phosphor-icons/react";
import { AtSign, Bot, MessagesSquare, Send, Users } from "kubai-icons-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  api,
  type CanvasBroadcastItem,
  type CanvasHumanMessage,
  type CanvasNode,
  type CreateCanvasHumanMessage,
  type JobSummary,
} from "../api";
import { createClientUuid } from "../client-uuid";
import {
  ActionButton,
  SemanticChip,
  SlidingTabPill,
  SmoothCollapse,
  type SemanticTone,
} from "../components/interactions/ActionPrimitives";
import {
  ACTIVE_ATTEMPT_JOB_STATUSES,
  formatHumanMessageSubmitFeedback,
  HUMAN_MESSAGE_MAX_LENGTH,
  humanMessageAssetKey,
} from "../human-messages";
import { STATUS_COLOR } from "../semantics";
import { STATUS_LABEL } from "../ui";
import {
  buildGroupChatMembers,
  buildGroupChatTimeline,
  canOfferParallelHubDispatch,
  filterGroupChatTimeline,
  formatHubResumeFeedback,
  mergeOptimisticHubJobs,
  parseGroupChatMention,
  resolveHubMessageTarget,
  resolveNextChannelAfterHubSend,
  type GroupChatFilter,
  type GroupChatMember,
  type HubWakeSelectionMode,
} from "./task-group-chat-model";
import { GroupDraftRequestBanner, GroupHubWakeModePicker, GroupTimelineCard, SelectedMemberChatPane, useGroupDraftRequestGuard } from "./TaskGroupChatViews";

const MAX_ATTACHMENTS = 20;
const CHAT_RAIL_COLLAPSE_KEY = "deepsonar:chat-rail-collapsed";

export function memberStatusTone(status: string): SemanticTone {
  if (status === "running" || status === "claimed" || status === "provisioning") return "running";
  if (status === "waiting_human") return "warn";
  if (status === "succeeded") return "success";
  if (status === "failed" || status === "timeout" || status === "orphan") return "danger";
  return "neutral";
}

const FILTER_OPTIONS: ReadonlyArray<{ key: GroupChatFilter; label: string }> = [
  { key: "all", label: "全部" },
  { key: "human", label: "人工消息" },
  { key: "broadcast", label: "跨 Agent 广播" },
  { key: "intervention", label: "人工求助" },
  { key: "milestone", label: "关键产出" },
];

export interface TaskGroupChatProps {
  canvasId: string;
  projectId: string | null;
  jobs: readonly JobSummary[];
  nodes: readonly CanvasNode[];
  findingIdByNodeId?: ReadonlyMap<string, string>;
  executionPaused?: boolean;
  onOpenJob: (jobId: string) => void;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
  onMessageCreated?: (message?: CanvasHumanMessage) => void;
}

/**
 * 任务工作台「群聊」视图（参考 Orca 协调模式）：
 * - 左侧成员栏：# 任务群聊 + Hub 置顶 + 活跃/已结束 Worker；点成员切换至 Pi 风格单聊
 * - 右侧群聊主时间线：聚合人工消息、跨 Agent 广播、人工求助与关键产出，避免并行工具流刷屏
 * - 底部输入框：默认发给 Hub（无活跃 Hub 时自动唤醒），输入 `@活跃成员` 定向注入，禁止 `@all` 群发打断
 */
export function TaskGroupChat({
  canvasId,
  projectId,
  jobs,
  nodes,
  findingIdByNodeId,
  executionPaused = false,
  onOpenJob,
  onOpenFinding,
  onOpenFact,
  onMessageCreated,
}: TaskGroupChatProps) {
  const filterLayoutId = useId();
  const railLayoutId = useId();
  const [selectedChannel, setSelectedChannel] = useState<"group" | string>("group");
  const [optimisticHubJobs, setOptimisticHubJobs] = useState<JobSummary[]>([]);
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try {
      return typeof window !== "undefined" && window.localStorage.getItem(CHAT_RAIL_COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggleRailCollapsed = useCallback(() => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        if (typeof window !== "undefined") window.localStorage.setItem(CHAT_RAIL_COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        // 忽略受限环境存储异常
      }
      return next;
    });
  }, []);
  const [messages, setMessages] = useState<CanvasHumanMessage[]>([]);
  const [broadcasts, setBroadcasts] = useState<CanvasBroadcastItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<GroupChatFilter>("all");
  const [query, setQuery] = useState("");
  const [showEndedMembers, setShowEndedMembers] = useState(false);

  // 群聊输入状态
  const [draft, setDraft] = useState("");
  const [groupHubMode, setGroupHubMode] = useState<HubWakeSelectionMode>("fresh");
  const [resumeHubJobId, setResumeHubJobId] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [parallelDispatch, setParallelDispatch] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const feedReqSeqRef = useRef(0);
  const appliedFeedSeqRef = useRef(0);

  const refreshFeed = useCallback(async () => {
    const seq = ++feedReqSeqRef.current;
    try {
      const [msgPage, bcastPage] = await Promise.all([
        api.canvasMessages(canvasId, 200),
        api.canvasBroadcasts(canvasId, 500),
      ]);
      if (seq < appliedFeedSeqRef.current) return;
      appliedFeedSeqRef.current = seq;
      setMessages(msgPage.items);
      setBroadcasts(bcastPage.items);
      setLoadError(null);
    } catch (err) {
      if (seq < appliedFeedSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [canvasId]);

  useEffect(() => {
    void refreshFeed();
    const timer = window.setInterval(() => void refreshFeed(), 4000);
    return () => window.clearInterval(timer);
  }, [refreshFeed]);

  useEffect(() => {
    const known = new Set(jobs.map((job) => job.id));
    setOptimisticHubJobs((prev) => {
      const remaining = prev.filter((job) => job.canvas_id === canvasId && !known.has(job.id));
      return remaining.length === prev.length ? prev : remaining;
    });
  }, [canvasId, jobs]);

  const effectiveJobs = useMemo(
    () => mergeOptimisticHubJobs(jobs, optimisticHubJobs),
    [jobs, optimisticHubJobs],
  );
  const members = useMemo(() => buildGroupChatMembers(effectiveJobs, nodes), [effectiveJobs, nodes]);
  const hubMembers = useMemo(() => members.filter((m) => m.isHub), [members]);
  const hasActiveHub = useMemo(() => hubMembers.some((m) => m.active), [hubMembers]);
  const endedHubs = useMemo(() => hubMembers.filter((m) => !m.active), [hubMembers]);
  const selectedResumeHub = useMemo(
    () => endedHubs.find((m) => m.jobId === resumeHubJobId) ?? endedHubs[0] ?? null,
    [endedHubs, resumeHubJobId],
  );
  const activeWorkers = useMemo(() => members.filter((m) => !m.isHub && m.active), [members]);
  const endedWorkers = useMemo(() => members.filter((m) => !m.isHub && !m.active), [members]);
  const selectedMember = useMemo(
    () => (selectedChannel === "group" ? null : members.find((m) => m.jobId === selectedChannel) ?? null),
    [members, selectedChannel],
  );

  const registerAwakenedHub = useCallback((msg: CanvasHumanMessage) => {
    if (msg.target_kind !== "hub" || !msg.target_job_id) return;
    if (jobs.some((job) => job.id === msg.target_job_id)) return;
    setOptimisticHubJobs((prev) => {
      if (prev.some((job) => job.id === msg.target_job_id)) return prev;
      return [{
        id: msg.target_job_id, project_id: projectId ?? "", canvas_id: canvasId, type: "hub_reason", status: "pending",
        priority: 0, created_at: msg.planned_at || new Date().toISOString(), started_at: null, finished_at: null,
        role_name: "Hub", agent_cli: null, model: null, runtime_image_key: null, credential_provider: null, error: null,
      }, ...prev];
    });
  }, [canvasId, jobs, projectId]);

  const handleMemberMessageSent = useCallback((msg: CanvasHumanMessage) => {
    // 推进局部代际序号，防止早于本次发送发出的在途轮询响应覆盖新写入消息。
    appliedFeedSeqRef.current = ++feedReqSeqRef.current;
    setMessages((prev) => (prev.some((item) => item.id === msg.id) ? prev : [...prev, msg]));
    registerAwakenedHub(msg);
    const nextChannel = resolveNextChannelAfterHubSend({
      currentChannel: selectedChannel,
      currentMember: selectedMember,
      sentMessage: msg,
    });
    if (nextChannel !== selectedChannel) setSelectedChannel(nextChannel);
    onMessageCreated?.(msg);
    void refreshFeed();
  }, [onMessageCreated, refreshFeed, registerAwakenedHub, selectedChannel, selectedMember]);

  const timeline = useMemo(
    () => buildGroupChatTimeline({ messages, broadcasts, nodes, members, findingIdByNodeId, canvasPaused: executionPaused }),
    [messages, broadcasts, nodes, members, findingIdByNodeId, executionPaused],
  );
  const visibleTimeline = useMemo(() => filterGroupChatTimeline(timeline, filter, query), [timeline, filter, query]);
  const pendingInterventions = useMemo(
    () => timeline.filter((e) => e.kind === "intervention" && e.pending).length,
    [timeline],
  );

  useEffect(() => {
    if (selectedChannel !== "group" || !follow) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleTimeline.length, selectedChannel, follow]);

  const mention = useMemo(() => parseGroupChatMention(draft, members), [draft, members]);
  const waitingRequestJobId = mention.target?.kind === "waiting_request" ? mention.target.jobId : null;
  const requestGuard = useGroupDraftRequestGuard({
    canvasId,
    nodes,
    waitingRequestJobId,
    hasDraftContent: mention.body.length > 0 || files.length > 0,
  });
  const hasWaitingHuman = useMemo(() => members.some((m) => m.status === "waiting_human"), [members]);
  const offerParallelDispatch = useMemo(() => canOfferParallelHubDispatch({
    targetKind: mention.target?.kind ?? null, hasActiveHub, activeWorkerCount: activeWorkers.length, hasWaitingHuman, executionPaused,
  }), [activeWorkers.length, executionPaused, hasActiveHub, hasWaitingHuman, mention.target?.kind]);
  const offerArchivedHubParallelDispatch = useMemo(() => canOfferParallelHubDispatch({
    targetKind: "hub", hasActiveHub, activeWorkerCount: activeWorkers.length, hasWaitingHuman, executionPaused,
  }), [activeWorkers.length, executionPaused, hasActiveHub, hasWaitingHuman]);

  useEffect(() => {
    if (!offerParallelDispatch) setParallelDispatch(false);
  }, [offerParallelDispatch]);

  const resolvedTarget: CreateCanvasHumanMessage["target"] | null = useMemo(() => {
    if (requestGuard.guard.blocked || mention.error || !mention.target) return null;
    if (mention.target.kind === "hub") {
      return resolveHubMessageTarget({
        hasActiveHub,
        mode: groupHubMode,
        resumeFromJobId: selectedResumeHub?.jobId ?? null,
        parallelDispatch: offerParallelDispatch && parallelDispatch,
      });
    }
    if (mention.target.kind === "job") return { kind: "job", node_id: mention.target.node_id };
    return requestGuard.matchedRequestTarget;
  }, [groupHubMode, hasActiveHub, mention.error, mention.target, offerParallelDispatch, parallelDispatch, requestGuard.guard.blocked, requestGuard.matchedRequestTarget, selectedResumeHub?.jobId]);

  const canSendGroup = Boolean(
    projectId && resolvedTarget && !requestGuard.guard.blocked && mention.body.length >= 1 && mention.body.length <= HUMAN_MESSAGE_MAX_LENGTH && !busy,
  );

  const insertMention = (handle: string) => {
    setSelectedChannel("group");
    setDraft((current) => {
      const stripped = current.replace(/^@[^\s@]+\s*/u, "");
      return `@${handle} ${stripped}`;
    });
    setFeedback(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const handleMentionJob = (jobId: string | null) => {
    const member = jobId ? members.find((m) => m.jobId === jobId) : null;
    insertMention(member ? member.handle : "hub");
  };

  const handoffEndedMemberToHub = (member: GroupChatMember) => {
    setSelectedChannel("group");
    setDraft(`@hub 请结合已结束成员 @${member.handle}（Job ${member.jobId.slice(0, 8)}）的产出与可用工作区快照，继续：`);
    setFeedback(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const addFiles = (incoming: FileList | null) => {
    if (!incoming) return;
    setFiles((cur) => [...cur, ...Array.from(incoming)].slice(0, MAX_ATTACHMENTS));
    if (fileRef.current) fileRef.current.value = "";
  };

  const submitGroupMessage = async () => {
    if (!canSendGroup || !projectId || !resolvedTarget || requestGuard.guard.blocked) return;
    setBusy(true);
    setFeedback({ tone: "info", text: files.length ? `正在上传 0 / ${files.length} 个附件…` : "正在写入群聊消息账本…" });
    let messageId: string;
    try {
      messageId = createClientUuid();
    } catch (err) {
      setFeedback({ tone: "error", text: `消息编号生成失败：${err instanceof Error ? err.message : String(err)}` });
      setBusy(false);
      return;
    }
    const versionIds: string[] = [];
    for (let i = 0; i < files.length; i += 1) {
      try {
        const file = files[i]!;
        const asset = await api.uploadProjectSharedAsset(
          projectId,
          file,
          humanMessageAssetKey(messageId, file.name, i),
          { purpose: "human-message", message_id: messageId },
        );
        versionIds.push(asset.version_id);
        setFeedback({ tone: "info", text: `正在上传 ${i + 1} / ${files.length} 个附件…` });
      } catch (err) {
        setFeedback({
          tone: "error",
          text: `附件上传失败（${i + 1}/${files.length}）：${err instanceof Error ? err.message : String(err)}。消息未发送。`,
        });
        setBusy(false);
        return;
      }
    }
    try {
      const created = await api.createCanvasMessage(canvasId, {
        message_id: messageId,
        target: resolvedTarget,
        body: mention.body,
        attachment_version_ids: versionIds,
      });
      const normalizedStatus = created.status ?? created.delivery_status ?? "planned";
      const normalized: CanvasHumanMessage = {
        ...created,
        status: normalizedStatus,
        attachments: created.attachments ?? [],
      };
      appliedFeedSeqRef.current = ++feedReqSeqRef.current;
      setMessages((prev) => (prev.some((item) => item.id === normalized.id) ? prev : [...prev, normalized]));
      registerAwakenedHub(normalized);
      setDraft("");
      setFiles([]);
      requestGuard.reset();
      setParallelDispatch(false);
      const targetJobHasActiveAttempt = Boolean(
        (created.target_job_id
          && jobs.some((job) => job.id === created.target_job_id && ACTIVE_ATTEMPT_JOB_STATUSES.has(job.status)))
        || (resolvedTarget.kind === "hub" && hubMembers.some((member) => ACTIVE_ATTEMPT_JOB_STATUSES.has(member.status)))
        || (resolvedTarget.kind === "job" && members.some((member) => member.nodeId === resolvedTarget.node_id && ACTIVE_ATTEMPT_JOB_STATUSES.has(member.status))),
      );
      const baseFeedback = formatHumanMessageSubmitFeedback({
        targetKind: resolvedTarget.kind,
        targetLabel: mention.mentionToken ?? "目标成员",
        status: normalizedStatus,
        canvasPaused: Boolean(created.canvas_paused || executionPaused),
        hasActiveAttempt: targetJobHasActiveAttempt,
        parallelDispatch: Boolean(created.parallel_dispatch),
      });
      const resumeFeedback = formatHubResumeFeedback(created.hub_resume);
      setFeedback({
        tone: "ok",
        text: resumeFeedback ? `${baseFeedback}${resumeFeedback}` : baseFeedback,
      });
      onMessageCreated?.(normalized);
      void refreshFeed();
    } catch (err) {
      setFeedback({
        tone: "error",
        text: `发送失败：${err instanceof Error ? err.message : String(err)}。不会自动重发。`,
      });
    } finally {
      setBusy(false);
    }
  };

  const memberMessages = useMemo(
    () => (selectedMember ? messages.filter((m) => m.target_job_id === selectedMember.jobId) : []),
    [messages, selectedMember],
  );

  const renderMemberRow = (member: GroupChatMember) => {
    const selected = selectedChannel === member.jobId;
    const dotColor = STATUS_COLOR[member.status] ?? "#71717a";
    const statusTone = memberStatusTone(member.status);
    return (
      <div key={member.jobId} className={`ds-chat-member${selected ? " is-selected" : ""}`}>
        {selected && <SlidingTabPill layoutId={`chat-rail-${railLayoutId}`} className="ds-chat-rail-selection" />}
        <button
          type="button"
          onClick={() => setSelectedChannel(member.jobId)}
          className="ds-chat-member-main"
          aria-pressed={selected}
        >
          <span
            className={`inline-block size-2 shrink-0 rounded-full ${member.active ? "deepsonar-live-dot" : ""}`}
            style={{ background: dotColor }}
          />
          <span className="min-w-0 flex-1 text-left">
            <span className="flex items-center gap-1.5">
              <strong className="truncate font-mono text-[12px] text-[var(--text)]">
                {member.isHub ? "Hub" : `@${member.handle}`}
              </strong>
              <span className="ds-chat-member-status" data-tone={statusTone}>
                {STATUS_LABEL[member.status] ?? member.status}
              </span>
            </span>
            <span className="block truncate font-mono text-[10px] text-[var(--muted)]">
              {member.lastAction || member.model || member.role}
            </span>
          </span>
        </button>
        {(member.active || member.isHub) && (
          <button
            type="button"
            title={`在群聊中 @${member.handle}`}
            aria-label={`在群聊中 @${member.handle}`}
            onClick={() => insertMention(member.handle)}
            className="ds-chat-member-at"
          >
            <AtSign size={12} trigger="none" />
          </button>
        )}
      </div>
    );
  };

  return (
    <div className={`ds-chat-shell${railCollapsed ? " is-rail-collapsed" : ""}`}>
      {!railCollapsed && (
        <aside className="ds-chat-rail" aria-label="群聊成员栏">
          <div className="ds-chat-rail-head">
            <span className="ds-chat-rail-title px-0.5">成员频道</span>
            <button
              type="button"
              onClick={toggleRailCollapsed}
              aria-expanded={true}
              aria-label="收起成员栏"
              title="收起成员栏，扩大对话阅读区域"
              className="ds-chat-rail-toggle"
            >
              <CaretLeft size={11} />
              <span>收起</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => setSelectedChannel("group")}
            aria-pressed={selectedChannel === "group"}
            className={`ds-chat-room-btn${selectedChannel === "group" ? " is-selected" : ""}`}
          >
            {selectedChannel === "group" && (
              <SlidingTabPill layoutId={`chat-rail-${railLayoutId}`} className="ds-chat-rail-selection" />
            )}
            <MessagesSquare size={15} trigger="auto" />
            <span className="min-w-0 flex-1 text-left">
              <strong className="block text-[12px] text-[var(--text)]"># 任务群聊</strong>
              <span className="block font-mono text-[10px] text-[var(--muted)]">
                {activeWorkers.length + hubMembers.filter((m) => m.active).length} 活跃 · {members.length} 成员
              </span>
            </span>
            {pendingInterventions > 0 && (
              <SemanticChip tone="warn" dot live compact value={pendingInterventions} />
            )}
          </button>

          <div className="ds-chat-rail-scroll">
            <div className="ds-chat-rail-section">
              <div className="ds-chat-rail-title">
                <Bot size={12} trigger="none" />
                <span>协调中枢</span>
              </div>
              {hubMembers.length > 0 ? hubMembers.map(renderMemberRow) : (
                <div className="px-2 py-1.5 font-mono text-[10px] text-[var(--muted)]">暂无 Hub 运行；发消息可自动唤醒</div>
              )}
            </div>

            <div className="ds-chat-rail-section">
              <div className="ds-chat-rail-title">
                <Users size={12} trigger="none" />
                <span>活跃成员 ({activeWorkers.length})</span>
              </div>
              {activeWorkers.length > 0 ? activeWorkers.map(renderMemberRow) : (
                <div className="px-2 py-1.5 font-mono text-[10px] text-[var(--muted)]">当前无运行中 Worker</div>
              )}
            </div>

            {endedWorkers.length > 0 && (
              <div className="ds-chat-rail-section">
                <button
                  type="button"
                  onClick={() => setShowEndedMembers((v) => !v)}
                  className="ds-chat-rail-title w-full cursor-pointer hover:text-[var(--text)]"
                  aria-expanded={showEndedMembers}
                >
                  <CaretDown size={11} className={`transition-transform ${showEndedMembers ? "" : "-rotate-90"}`} />
                  <span>已结束成员 ({endedWorkers.length})</span>
                </button>
                <SmoothCollapse open={showEndedMembers}>
                  <div className="flex flex-col gap-1">{endedWorkers.map(renderMemberRow)}</div>
                </SmoothCollapse>
              </div>
            )}
          </div>
        </aside>
      )}

      <section className="ds-chat-main" aria-label={selectedMember ? `成员 ${selectedMember.handle} 单聊` : "任务群聊"}>
        {selectedMember ? (
          <SelectedMemberChatPane
            member={selectedMember}
            memberCount={members.length}
            railCollapsed={railCollapsed}
            toggleRailCollapsed={toggleRailCollapsed}
            canvasId={canvasId}
            projectId={projectId}
            executionPaused={executionPaused}
            memberMessages={memberMessages}
            offerParallelDispatch={selectedMember.isHub && offerArchivedHubParallelDispatch}
            onBackToGroup={() => setSelectedChannel("group")}
            onOpenJob={onOpenJob}
            onHandoffToHub={handoffEndedMemberToHub}
            onSent={handleMemberMessageSent}
          />
        ) : (
          <>
            <header className="ds-chat-header">
              <div className="flex min-w-0 w-full flex-wrap items-center gap-x-2 gap-y-1">
                {railCollapsed && (
                  <button
                    type="button"
                    onClick={toggleRailCollapsed}
                    aria-expanded={false}
                    aria-label="展开成员栏"
                    title="展开群聊成员栏"
                    className="ds-chat-rail-toggle shrink-0"
                  >
                    <CaretRight size={11} />
                    <span>成员 ({members.length})</span>
                    {pendingInterventions > 0 && (
                      <SemanticChip tone="warn" dot live compact value={pendingInterventions} />
                    )}
                  </button>
                )}
                <MessagesSquare size={15} trigger="none" className="shrink-0 text-[var(--accent)]" />
                <strong className="shrink-0 text-[13px] text-[var(--text)]"># 任务群聊</strong>
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--muted)]" title="汇聚人工消息、跨 Agent 广播、人工求助与关键产出；点左侧成员切换 Pi 单聊">
                  汇聚人工消息、跨 Agent 广播、人工求助与关键产出；点左侧成员切换 Pi 单聊
                </span>
              </div>
              <div className="mt-1.5 flex w-full min-w-0 flex-wrap items-center gap-1.5">
                {FILTER_OPTIONS.map((opt) => {
                  const selected = filter === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setFilter(opt.key)}
                      className={`relative rounded-full px-2.5 py-1 font-mono text-[10px] transition-colors ${
                        selected
                          ? "text-[var(--text-strong)]"
                          : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                      }`}
                    >
                      {selected && <SlidingTabPill layoutId={`chat-filter-${filterLayoutId}`} />}
                      <span className="relative z-[1]">{opt.label}</span>
                    </button>
                  );
                })}
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="搜索群聊消息"
                  placeholder="搜索消息 / 广播 / 产出…"
                  className="theme-input-surface ml-auto min-h-7 min-w-0 w-full max-w-[14rem] rounded-lg px-2.5 py-1 font-mono text-[11px] ring-1 sm:w-48"
                />
              </div>
            </header>

            {loadError && (
              <div className="border-b border-red-900/40 bg-red-950/20 px-4 py-1.5 font-mono text-[11px] text-red-300">
                群聊消息刷新失败：{loadError}
              </div>
            )}

            <div
              ref={scrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
              }}
              className="ds-chat-timeline"
            >
              {visibleTimeline.length === 0 ? (
                <div className="py-12 text-center font-mono text-[12px] text-[var(--muted)]">
                  暂无群聊记录。在下方直接发消息可通知 Hub，输入 @活跃成员 可定向注入。
                </div>
              ) : (
                visibleTimeline.map((entry) => (
                  <GroupTimelineCard
                    key={entry.id}
                    entry={entry}
                    onMentionJob={handleMentionJob}
                    onSelectMember={(jobId) => setSelectedChannel(jobId)}
                    onOpenFinding={onOpenFinding}
                    onOpenFact={onOpenFact}
                  />
                ))
              )}
            </div>

            <div className="ds-pi-composer" aria-label="群聊消息输入框">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-[10px] text-[var(--muted)]">快捷定向：</span>
                <button type="button" onClick={() => insertMention("hub")} className="ds-chat-mention-chip">
                  @hub
                </button>
                {activeWorkers.map((w) => (
                  <button key={w.jobId} type="button" onClick={() => insertMention(w.handle)} className="ds-chat-mention-chip">
                    @{w.handle}
                  </button>
                ))}
              </div>

              {mention.target?.kind === "hub" && !hasActiveHub && endedHubs.length > 0 && (
                <GroupHubWakeModePicker
                  mode={groupHubMode}
                  endedHubs={endedHubs}
                  selectedResumeHub={selectedResumeHub}
                  onChangeMode={setGroupHubMode}
                  onSelectResumeHub={setResumeHubJobId}
                />
              )}

              <GroupDraftRequestBanner
                waitingRequestJobId={waitingRequestJobId}
                boundStatus={requestGuard.bound.status}
                boundError={requestGuard.bound.error}
                boundReason={requestGuard.bound.request?.payload.reason}
                hasBoundTarget={Boolean(requestGuard.bound.target)}
                showRetry={feedback?.tone === "error"}
                guard={requestGuard.guard}
                canRepurposeOrdinary={Boolean(mention.target && !mention.error)}
                busy={busy}
                onRetry={requestGuard.bound.retry}
                onConfirmChanged={requestGuard.confirmChanged}
                onConfirmEnded={requestGuard.confirmEnded}
              />

              {files.length > 0 && (
                <div className="ds-pi-composer-files">
                  {files.map((file, idx) => (
                    <span key={`${file.name}:${file.lastModified}:${idx}`} className="ds-pi-file-chip">
                      <File size={12} />
                      <span className="max-w-[14rem] truncate">{file.name}</span>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`移除 ${file.name}`}
                        onClick={() => setFiles((cur) => cur.filter((_, i) => i !== idx))}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {offerParallelDispatch && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--line)] bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-[10px]">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={parallelDispatch}
                    disabled={busy}
                    onClick={() => setParallelDispatch((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 transition-colors ${
                      parallelDispatch
                        ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40"
                        : "text-[var(--muted)] hover:text-[var(--text)] ring-1 ring-[var(--line)]"
                    }`}
                  >
                    <span>{parallelDispatch ? "已授权并行增派（单次生效）" : "授权并行增派给 Hub"}</span>
                  </button>
                  <span className="text-[var(--muted)]">
                    {parallelDispatch
                      ? "本次消息将授权 Hub 豁免活跃 Worker 忙碌门禁并立即调度增派"
                      : "默认普通消息遵守画布忙碌门禁，不立即发起新并行工作"}
                  </span>
                </div>
              )}

              {mention.target?.kind === "hub" && !hasActiveHub && activeWorkers.length > 0 && hasWaitingHuman && (
                <div className="font-mono text-[10px] text-amber-400">
                  当前存在待回复人工请求，Hub 保持等待人工门禁，直到对应请求处理完成。
                </div>
              )}

              <div className="ds-pi-composer-row">
                <span className="ds-pi-prompt-sigil" aria-hidden="true">›</span>
                <textarea
                  ref={inputRef}
                  aria-label="在任务群聊发送消息"
                  value={draft}
                  disabled={busy}
                  maxLength={HUMAN_MESSAGE_MAX_LENGTH}
                  rows={2}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    if (feedback?.tone === "ok") setFeedback(null);
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void submitGroupMessage();
                    }
                  }}
                  placeholder="直接输入默认发给 Hub；输入 @活跃成员 定向注入（⌘/Ctrl + Enter 发送）…"
                  className="ds-pi-composer-input"
                />
                <div className="ds-pi-composer-actions">
                  <input
                    ref={fileRef}
                    type="file"
                    multiple
                    className="hidden"
                    disabled={busy || files.length >= MAX_ATTACHMENTS}
                    onChange={(e) => addFiles(e.target.files)}
                    aria-label="添加群聊附件"
                  />
                  <button
                    type="button"
                    disabled={busy || files.length >= MAX_ATTACHMENTS}
                    onClick={() => fileRef.current?.click()}
                    title="添加附件（先上传至项目共享资产）"
                    aria-label="添加附件"
                    className="ds-pi-composer-icon-btn"
                  >
                    <UploadSimple size={14} />
                  </button>
                  <ActionButton
                    variant="primary"
                    size="xs"
                    busy={busy}
                    busyLabel="发送中…"
                    disabled={!canSendGroup}
                    onClick={() => void submitGroupMessage()}
                    icon={<Send size={13} trigger="auto" />}
                    className="ds-pi-composer-send"
                  >
                    发送
                  </ActionButton>
                </div>
              </div>

              <div className="ds-pi-composer-meta">
                <span>
                  {mention.error
                    ? <span className="text-red-400">{mention.error}</span>
                    : mention.target?.kind === "hub"
                      ? `${
                          hasActiveHub
                            ? "路由：当前活跃 Hub"
                            : groupHubMode === "resume" && selectedResumeHub
                              ? `路由：续接旧 Hub（${selectedResumeHub.jobId.slice(0, 8)}）`
                              : "路由：新开干净 Hub"
                        }${executionPaused ? "（当前任务已暂停；消息先保存至账本）" : ""}`
                      : mention.member
                        ? `路由：定向注入 @${mention.member.handle}（${STATUS_LABEL[mention.member.status] ?? mention.member.status}）`
                        : "路由：Hub"}
                </span>
                <span>{mention.body.length}/{HUMAN_MESSAGE_MAX_LENGTH}</span>
              </div>

              {feedback && (
                <div role={feedback.tone === "error" ? "alert" : "status"} className={`ds-pi-composer-feedback is-${feedback.tone}`}>
                  {feedback.text}
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
