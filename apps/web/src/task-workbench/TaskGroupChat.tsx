import { ArrowLeft, ArrowSquareOut, CaretDown, File, UploadSimple, X } from "@phosphor-icons/react";
import { AtSign, Bot, MessagesSquare, Send, Users } from "kubai-icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type CanvasBroadcastItem,
  type CanvasHumanMessage,
  type CanvasNode,
  type CreateCanvasHumanMessage,
  type JobSummary,
} from "../api";
import { createClientUuid } from "../client-uuid";
import { InlineJobMessageComposer } from "../components/InlineJobMessageComposer";
import { HUMAN_MESSAGE_MAX_LENGTH, humanMessageAssetKey } from "../human-messages";
import { LiveStream } from "../LiveStream";
import { STATUS_COLOR } from "../semantics";
import { STATUS_LABEL } from "../ui";
import { useHumanMessageRequest } from "../use-human-message-request";
import {
  buildGroupChatMembers,
  buildGroupChatTimeline,
  filterGroupChatTimeline,
  mergeOptimisticHubJobs,
  parseGroupChatMention,
  resolveNextChannelAfterHubSend,
  type GroupChatFilter,
  type GroupChatMember,
} from "./task-group-chat-model";
import { ArchivedMemberChat, GroupTimelineCard } from "./TaskGroupChatViews";

const MAX_ATTACHMENTS = 20;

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
  canvasPaused?: boolean;
  findingIdByNodeId?: ReadonlyMap<string, string>;
  onOpenJob: (jobId: string) => void;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
  onRefreshJobs?: () => void;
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
  canvasPaused = false,
  findingIdByNodeId,
  onOpenJob,
  onOpenFinding,
  onOpenFact,
  onRefreshJobs,
  onMessageCreated,
}: TaskGroupChatProps) {
  const [selectedChannel, setSelectedChannel] = useState<"group" | string>("group");
  const [optimisticHubJobs, setOptimisticHubJobs] = useState<JobSummary[]>([]);
  const [messages, setMessages] = useState<CanvasHumanMessage[]>([]);
  const [broadcasts, setBroadcasts] = useState<CanvasBroadcastItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<GroupChatFilter>("all");
  const [query, setQuery] = useState("");
  const [showEndedMembers, setShowEndedMembers] = useState(false);

  // 群聊输入状态
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);

  const refreshFeed = useCallback(async () => {
    try {
      const [msgPage, bcastPage] = await Promise.all([
        api.canvasMessages(canvasId, 200),
        api.canvasBroadcasts(canvasId, 500),
      ]);
      setMessages(msgPage.items);
      setBroadcasts(bcastPage.items);
      setLoadError(null);
    } catch (err) {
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
        id: msg.target_job_id,
        project_id: projectId ?? "",
        canvas_id: canvasId,
        type: "hub_reason",
        status: "pending",
        priority: 0,
        created_at: msg.planned_at || new Date().toISOString(),
        started_at: null,
        finished_at: null,
        role_name: "Hub",
        agent_cli: null,
        model: null,
        runtime_image_key: null,
        credential_provider: null,
        error: null,
      }, ...prev];
    });
  }, [canvasId, jobs, projectId]);

  const handleMemberMessageSent = useCallback((msg: CanvasHumanMessage) => {
    setMessages((prev) => [...prev, msg]);
    registerAwakenedHub(msg);
    const nextChannel = resolveNextChannelAfterHubSend({
      currentChannel: selectedChannel,
      currentMember: selectedMember,
      sentMessage: msg,
    });
    if (nextChannel !== selectedChannel) setSelectedChannel(nextChannel);
    onRefreshJobs?.();
    onMessageCreated?.(msg);
    void refreshFeed();
  }, [onMessageCreated, onRefreshJobs, refreshFeed, registerAwakenedHub, selectedChannel, selectedMember]);

  const timeline = useMemo(
    () => buildGroupChatTimeline({ messages, broadcasts, nodes, members, findingIdByNodeId, canvasPaused }),
    [messages, broadcasts, nodes, members, findingIdByNodeId, canvasPaused],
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
  const boundRequest = useHumanMessageRequest(canvasId, waitingRequestJobId);

  const resolvedTarget: CreateCanvasHumanMessage["target"] | null = useMemo(() => {
    if (mention.error || !mention.target) return null;
    if (mention.target.kind === "hub") return { kind: "hub" };
    if (mention.target.kind === "job") return { kind: "job", node_id: mention.target.node_id };
    return boundRequest.target;
  }, [boundRequest.target, mention.error, mention.target]);

  const canSendGroup = Boolean(
    projectId && resolvedTarget && mention.body.length >= 1 && mention.body.length <= HUMAN_MESSAGE_MAX_LENGTH && !busy,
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

  const addFiles = (incoming: FileList | null) => {
    if (!incoming) return;
    setFiles((cur) => [...cur, ...Array.from(incoming)].slice(0, MAX_ATTACHMENTS));
    if (fileRef.current) fileRef.current.value = "";
  };

  const submitGroupMessage = async () => {
    if (!canSendGroup || !projectId || !resolvedTarget) return;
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
      const normalized: CanvasHumanMessage = {
        ...created,
        status: created.status ?? created.delivery_status ?? "planned",
        attachments: created.attachments ?? [],
      };
      setMessages((prev) => [...prev, normalized]);
      registerAwakenedHub(normalized);
      setDraft("");
      setFiles([]);
      setFeedback({
        tone: "ok",
        text: normalized.canvas_paused
          ? "消息已写入投递账本，但任务当前已暂停；恢复执行后将自动启动 Hub 并注入（已注入不代表 Agent 已确认）。"
          : resolvedTarget.kind === "hub"
            ? "已发送至 Hub（无活跃 Hub 时已入队唤醒，可在消息卡片查看实时阶段并跳转实时流；已注入不代表 Agent 已确认）。"
            : `已写入 ${mention.mentionToken ?? "目标成员"} 的投递账本（已注入不代表 Agent 已确认）。`,
      });
      onRefreshJobs?.();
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
    return (
      <div key={member.jobId} className={`ds-chat-member${selected ? " is-selected" : ""}`}>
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
              <span className="shrink-0 font-mono text-[9px] text-[var(--muted)]">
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
    <div className="ds-chat-shell">
      <aside className="ds-chat-rail" aria-label="群聊成员栏">
        <button
          type="button"
          onClick={() => setSelectedChannel("group")}
          aria-pressed={selectedChannel === "group"}
          className={`ds-chat-room-btn${selectedChannel === "group" ? " is-selected" : ""}`}
        >
          <MessagesSquare size={15} trigger="auto" />
          <span className="min-w-0 flex-1 text-left">
            <strong className="block text-[12px] text-[var(--text)]"># 任务群聊</strong>
            <span className="block font-mono text-[10px] text-[var(--muted)]">
              {activeWorkers.length + hubMembers.filter((m) => m.active).length} 活跃 · {members.length} 成员
            </span>
          </span>
          {pendingInterventions > 0 && (
            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
              {pendingInterventions}
            </span>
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
                <CaretDown size={11} className={showEndedMembers ? "" : "-rotate-90"} />
                <span>已结束成员 ({endedWorkers.length})</span>
              </button>
              {showEndedMembers && endedWorkers.map(renderMemberRow)}
            </div>
          )}
        </div>
      </aside>

      <section className="ds-chat-main" aria-label={selectedMember ? `成员 ${selectedMember.handle} 单聊` : "任务群聊"}>
        {selectedMember ? (
          <>
            <header className="ds-chat-header">
              <button
                type="button"
                onClick={() => setSelectedChannel("group")}
                className="ds-chat-inline-btn"
              >
                <ArrowLeft size={12} />
                返回群聊
              </button>
              <span
                className={`inline-block size-2 rounded-full ${selectedMember.active ? "deepsonar-live-dot" : ""}`}
                style={{ background: STATUS_COLOR[selectedMember.status] ?? "#71717a" }}
              />
              <strong className="font-mono text-[13px] text-[var(--text)]">
                {selectedMember.isHub ? "Hub" : `@${selectedMember.handle}`}
              </strong>
              <span className="font-mono text-[11px] text-[var(--muted)]">
                {STATUS_LABEL[selectedMember.status] ?? selectedMember.status}
                {selectedMember.cli ? ` · ${selectedMember.cli}` : ""}
                {selectedMember.model ? ` · ${selectedMember.model}` : ""}
              </span>
              <button
                type="button"
                onClick={() => onOpenJob(selectedMember.jobId)}
                className="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--line)] px-2 py-1 font-mono text-[10px] text-[var(--muted)] hover:text-[var(--text)]"
              >
                <ArrowSquareOut size={12} />
                完整详情
              </button>
            </header>
            {selectedMember.active ? (
              <div className="min-h-0 flex-1 overflow-hidden">
                <LiveStream
                  jobId={selectedMember.jobId}
                  active
                  jobStatus={selectedMember.status}
                  canvasPaused={canvasPaused}
                  agentLabel={`${selectedMember.cli ?? "agent"} · ${selectedMember.role}`}
                  modelLabel={selectedMember.model ?? undefined}
                  humanMessages={memberMessages}
                  composer={
                    <InlineJobMessageComposer
                      canvasId={canvasId}
                      projectId={projectId}
                      jobId={selectedMember.jobId}
                      jobType={selectedMember.jobType}
                      jobStatus={selectedMember.status}
                      targetNodeId={selectedMember.nodeId}
                      targetLabel={selectedMember.isHub ? "Hub" : `@${selectedMember.handle}`}
                      allowWakeHub={selectedMember.isHub}
                      onSent={handleMemberMessageSent}
                    />
                  }
                />
              </div>
            ) : (
              <ArchivedMemberChat
                member={selectedMember}
                canvasId={canvasId}
                projectId={projectId}
                humanMessages={memberMessages}
                onSent={handleMemberMessageSent}
              />
            )}
          </>
        ) : (
          <>
            <header className="ds-chat-header">
              <div className="flex items-center gap-2">
                <MessagesSquare size={15} trigger="none" className="text-[var(--accent)]" />
                <strong className="text-[13px] text-[var(--text)]"># 任务群聊</strong>
                <span className="font-mono text-[10px] text-[var(--muted)]">
                  汇聚人工消息、跨 Agent 广播、人工求助与关键产出；点左侧成员切换 Pi 单聊
                </span>
              </div>
              <div className="mt-2 flex w-full flex-wrap items-center gap-1.5">
                {FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={filter === opt.key}
                    onClick={() => setFilter(opt.key)}
                    className={`rounded-full px-2.5 py-1 font-mono text-[10px] transition-colors ${
                      filter === opt.key
                        ? "bg-white/[.12] text-[var(--text)] ring-1 ring-[var(--line-strong)]"
                        : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="搜索群聊消息"
                  placeholder="搜索消息 / 广播 / 产出…"
                  className="theme-input-surface ml-auto min-h-7 min-w-[10rem] rounded-lg px-2.5 py-1 font-mono text-[11px] ring-1"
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

              {waitingRequestJobId && (
                <div className="ds-pi-composer-request">
                  <span className="font-mono text-[10px] uppercase text-amber-400">绑定人工请求</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text)]">
                    {boundRequest.status === "loading"
                      ? "正在核对当前请求版本…"
                      : boundRequest.error
                        ? `读取失败：${boundRequest.error}`
                        : boundRequest.request?.payload.reason ?? "回复后将由平台核验并恢复该运行"}
                  </span>
                </div>
              )}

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
                  <button
                    type="button"
                    disabled={!canSendGroup}
                    onClick={() => void submitGroupMessage()}
                    className="ds-pi-composer-send"
                  >
                    <Send size={13} trigger="auto" />
                    <span>{busy ? "发送中…" : "发送"}</span>
                  </button>
                </div>
              </div>

              <div className="ds-pi-composer-meta">
                <span>
                  {mention.error
                    ? <span className="text-red-400">{mention.error}</span>
                    : mention.target?.kind === "hub"
                      ? "路由：Hub（无活跃 Hub 时自动唤醒）"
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
