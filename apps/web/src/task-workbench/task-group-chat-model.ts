import type { CanvasBroadcastItem, CanvasHubResumeInfo, CanvasHumanMessage, CanvasNode, CreateCanvasHumanMessage, JobSummary } from "../api";
import { HUMAN_MESSAGE_ACTIVE_STATUSES, isPendingHumanIntervention } from "../human-messages";

export interface GroupChatMember {
  jobId: string;
  nodeId: string | null;
  handle: string;
  displayName: string;
  role: string;
  jobType: string;
  status: string;
  active: boolean;
  waitingHuman: boolean;
  isHub: boolean;
  cli?: string | null;
  model?: string | null;
  lastAction?: string | null;
  createdAt: string;
}

export type GroupChatMentionResolution = {
  target:
    | { kind: "hub" }
    | { kind: "job"; node_id: string; jobId: string }
    | { kind: "waiting_request"; jobId: string }
    | null;
  member: GroupChatMember | null;
  body: string;
  mentionToken: string | null;
  error: string | null;
};

export type GroupChatFilter = "all" | "human" | "broadcast" | "intervention" | "milestone";

export type GroupChatTargetStageTone = "active" | "waiting" | "paused" | "ended";

export interface GroupChatTargetStage {
  label: string;
  tone: GroupChatTargetStageTone;
  openLabel: string;
  active: boolean;
}

export type GroupChatTimelineEntry =
  | {
      kind: "human";
      id: string;
      at: string;
      sender: string;
      targetLabel: string;
      targetJobId: string | null;
      targetStage: GroupChatTargetStage | null;
      message: CanvasHumanMessage;
    }
  | {
      kind: "broadcast";
      id: string;
      at: string;
      sender: string;
      sourceJobId: string | null;
      sourceNodeId: string;
      sourceNodeType: string;
      title: string;
      preview: string;
      deliveries: Array<{
        id: string;
        targetLabel: string;
        targetJobId: string;
        status: CanvasBroadcastItem["delivery_status"];
      }>;
    }
  | {
      kind: "intervention";
      id: string;
      at: string;
      sender: string;
      jobId: string | null;
      node: CanvasNode;
      reason: string;
      pending: boolean;
      status: string;
    }
  | {
      kind: "milestone";
      id: string;
      at: string;
      sender: string;
      jobId: string | null;
      nodeType: "finding" | "fact" | "report";
      nodeId: string;
      title: string;
      summary: string;
      severity?: string | null;
      status?: string | null;
      findingId?: string | null;
    };

function sanitizeHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\u4e00-\u9fa5-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "agent";
}

function rankMember(job: JobSummary): number {
  const isHub = job.type === "hub_reason";
  const active = HUMAN_MESSAGE_ACTIVE_STATUSES.has(job.status);
  if (isHub && active) return 0;
  if (isHub) return 1;
  if (job.status === "waiting_human") return 2;
  if (active) return 3;
  return 4;
}

/** 构造任务群聊成员列表：Hub 置顶，其次待人工/运行中 Worker，最后已结束成员；同名角色自动消歧。 */
export function buildGroupChatMembers(
  jobs: readonly JobSummary[],
  nodes: readonly CanvasNode[],
): GroupChatMember[] {
  const nodeByJobId = new Map<string, CanvasNode>();
  for (const node of nodes) {
    if (!node.job_id) continue;
    if (node.node_type !== "intent" && node.node_type !== "job" && node.node_type !== "report") continue;
    const prev = nodeByJobId.get(node.job_id);
    if (!prev || node.node_type === "job") nodeByJobId.set(node.job_id, node);
  }

  const ordered = [...jobs].sort((a, b) => {
    const rankDiff = rankMember(a) - rankMember(b);
    if (rankDiff !== 0) return rankDiff;
    return b.created_at.localeCompare(a.created_at);
  });

  const usedHandles = new Set<string>();
  return ordered.map((job) => {
    const isHub = job.type === "hub_reason";
    const node = nodeByJobId.get(job.id) ?? null;
    const role = isHub ? "Hub" : (job.role_name?.trim() || job.type);
    const baseHandle = isHub ? "hub" : sanitizeHandle(role);
    let handle = baseHandle;
    if (usedHandles.has(handle)) {
      handle = `${baseHandle}-${job.id.slice(0, 4).toLowerCase()}`;
      let suffix = 2;
      while (usedHandles.has(handle)) {
        handle = `${baseHandle}-${suffix++}`;
      }
    }
    usedHandles.add(handle);
    const lastActionRaw = node?.body_json?.last_progress as { message?: string } | undefined;
    return {
      jobId: job.id,
      nodeId: node?.id ?? null,
      handle,
      displayName: node?.title?.trim() || role,
      role,
      jobType: job.type,
      status: job.status,
      active: HUMAN_MESSAGE_ACTIVE_STATUSES.has(job.status),
      waitingHuman: job.status === "waiting_human",
      isHub,
      cli: job.agent_cli ?? null,
      model: job.model ?? null,
      lastAction: typeof lastActionRaw?.message === "string" ? lastActionRaw.message : null,
      createdAt: job.created_at,
    };
  });
}

/**
 * 解析群聊输入框的 `@目标` 路由规则：
 * - 不带 `@`：默认发给 Hub（Hub 处于 waiting_human 时自动走人工请求绑定；无活跃 Hub 时由后端自动唤醒）
 * - `@hub`：发给 Hub（waiting_human 时同样走请求绑定）
 * - `@all` / `@everyone` / `@所有人`：显式拒绝，避免打断全部并行 Worker
 * - `@<活跃成员handle>`：定向注入该成员（waiting_human 走请求绑定）
 */
export function parseGroupChatMention(
  rawText: string,
  members: readonly GroupChatMember[],
): GroupChatMentionResolution {
  const trimmed = rawText.trim();
  const latestHub = members.find((member) => member.isHub) ?? null;
  const hubResolutionTarget = (hub: GroupChatMember | null): NonNullable<GroupChatMentionResolution["target"]> =>
    hub?.waitingHuman ? { kind: "waiting_request", jobId: hub.jobId } : { kind: "hub" };
  const match = trimmed.match(/^@([^\s@]+)(?:\s+([\s\S]*))?$/u);
  if (!match) {
    return {
      target: hubResolutionTarget(latestHub),
      member: latestHub,
      body: trimmed,
      mentionToken: null,
      error: null,
    };
  }
  const token = match[1]!;
  const lower = token.toLowerCase();
  const rest = (match[2] ?? "").trim();
  const mentionToken = `@${token}`;

  if (lower === "all" || lower === "everyone" || lower === "所有人") {
    return {
      target: null,
      member: null,
      body: rest,
      mentionToken,
      error: "群聊不支持 @all 全员打断群发；请直接发给 Hub 统筹，或 @单个活跃成员定向注入。",
    };
  }
  if (lower === "hub") {
    return {
      target: hubResolutionTarget(latestHub),
      member: latestHub,
      body: rest,
      mentionToken,
      error: null,
    };
  }
  const found = members.find((member) => member.handle.toLowerCase() === lower);
  if (!found) {
    return {
      target: null,
      member: null,
      body: rest,
      mentionToken,
      error: `未找到成员 ${mentionToken}；请选择活跃成员，或去掉 @ 默认发给 Hub。`,
    };
  }
  if (found.waitingHuman) {
    return {
      target: { kind: "waiting_request", jobId: found.jobId },
      member: found,
      body: rest,
      mentionToken,
      error: null,
    };
  }
  if (found.isHub) {
    const waitingHub = latestHub?.waitingHuman ? latestHub : null;
    return {
      target: waitingHub ? { kind: "waiting_request", jobId: waitingHub.jobId } : { kind: "hub" },
      member: waitingHub ?? found,
      body: rest,
      mentionToken,
      error: null,
    };
  }
  if (!found.active) {
    return {
      target: null,
      member: found,
      body: rest,
      mentionToken,
      error: `@${found.handle} 已结束，无法定向注入；请改为发给 Hub 或选择活跃成员。`,
    };
  }
  if (!found.nodeId) {
    return {
      target: null,
      member: found,
      body: rest,
      mentionToken,
      error: `@${found.handle} 尚未绑定画布运行节点，请稍候或发给 Hub。`,
    };
  }
  return {
    target: { kind: "job", node_id: found.nodeId, jobId: found.jobId },
    member: found,
    body: rest,
    mentionToken,
    error: null,
  };
}

export function mergeOptimisticHubJobs(
  jobs: readonly JobSummary[],
  optimisticHubJobs: readonly JobSummary[],
): JobSummary[] {
  if (optimisticHubJobs.length === 0) return [...jobs];
  const existingIds = new Set(jobs.map((job) => job.id));
  const pendingOnly = optimisticHubJobs.filter((job) => !existingIds.has(job.id));
  return pendingOnly.length > 0 ? [...pendingOnly, ...jobs] : [...jobs];
}

export function resolveNextChannelAfterHubSend(input: {
  currentChannel: "group" | string;
  currentMember: GroupChatMember | null;
  sentMessage: Pick<CanvasHumanMessage, "target_kind" | "target_job_id">;
}): "group" | string {
  const nextJobId = input.sentMessage.target_job_id?.trim() ?? "";
  if (
    input.currentMember?.isHub &&
    !input.currentMember.active &&
    input.sentMessage.target_kind === "hub" &&
    nextJobId &&
    nextJobId !== input.currentMember.jobId
  ) {
    return nextJobId;
  }
  return input.currentChannel;
}

const TERMINAL_STAGE_LABELS: Readonly<Record<string, string>> = {
  succeeded: "已完成",
  failed: "失败",
  timeout: "超时",
  cancelled: "已取消",
  orphan: "孤儿",
};

export function describeHumanMessageTargetStage(input: {
  message: Pick<CanvasHumanMessage, "target_kind" | "target_job_id" | "canvas_paused">;
  targetMember: GroupChatMember | null;
  canvasPaused?: boolean;
}): GroupChatTargetStage | null {
  if (!input.message.target_job_id) return null;
  const paused = Boolean(input.canvasPaused || input.message.canvas_paused);
  const pausedSuffix = paused ? "（任务已暂停）" : "";
  const isHub = input.targetMember ? input.targetMember.isHub : input.message.target_kind === "hub";
  const prefix = isHub ? "Hub" : (input.targetMember ? `@${input.targetMember.handle}` : "目标成员");
  const status = input.targetMember?.status ?? "pending";
  if (status === "pending") {
    return paused
      ? { label: `${prefix} 待调度（任务已暂停）`, tone: "paused", openLabel: isHub ? "查看 Hub 会话" : "查看目标会话", active: true }
      : { label: `${prefix} 待调度`, tone: "waiting", openLabel: isHub ? "查看 Hub 实时流" : "查看成员实时流", active: true };
  }
  if (status === "claimed") {
    return { label: `${prefix} 已认领${pausedSuffix}`, tone: "waiting", openLabel: isHub ? "查看 Hub 实时流" : "查看成员实时流", active: true };
  }
  if (status === "provisioning") {
    return { label: `${prefix} 准备沙箱中${pausedSuffix}`, tone: "waiting", openLabel: isHub ? "查看 Hub 实时流" : "查看成员实时流", active: true };
  }
  if (status === "running") {
    return { label: `${isHub ? "Hub 思考运行中" : `${prefix} 运行中`}${pausedSuffix}`, tone: "active", openLabel: isHub ? "查看 Hub 实时流" : "查看成员实时流", active: true };
  }
  if (status === "waiting_human") {
    return { label: `${prefix} 等待人工回复${pausedSuffix}`, tone: "waiting", openLabel: isHub ? "查看 Hub 实时流" : "查看成员实时流", active: true };
  }
  const terminalLabel = TERMINAL_STAGE_LABELS[status] ?? status;
  return {
    label: `${prefix} 已结束（${terminalLabel}）`,
    tone: "ended",
    openLabel: "查看该轮对话",
    active: false,
  };
}

/** 将人工消息、跨 Agent 广播、人工求助与关键产出汇聚为按时间升序排列的群聊主时间线。 */
export function buildGroupChatTimeline(input: {
  messages: readonly CanvasHumanMessage[];
  broadcasts: readonly CanvasBroadcastItem[];
  nodes: readonly CanvasNode[];
  members: readonly GroupChatMember[];
  findingIdByNodeId?: ReadonlyMap<string, string>;
  canvasPaused?: boolean;
}): GroupChatTimelineEntry[] {
  const nodeById = new Map<string, CanvasNode>();
  for (const node of input.nodes) nodeById.set(node.id, node);
  const memberByJobId = new Map<string, GroupChatMember>();
  for (const m of input.members) memberByJobId.set(m.jobId, m);
  const labelForJob = (jobId: string | null | undefined, fallback?: string | null): string => {
    if (jobId && memberByJobId.has(jobId)) {
      const m = memberByJobId.get(jobId)!;
      return m.isHub ? "Hub" : `@${m.handle}`;
    }
    return fallback?.trim() || "Agent";
  };

  const entries: GroupChatTimelineEntry[] = [];

  for (const msg of input.messages) {
    const targetMember = msg.target_job_id ? memberByJobId.get(msg.target_job_id) ?? null : null;
    entries.push({
      kind: "human",
      id: `human:${msg.id}`,
      at: msg.planned_at,
      sender: "人工",
      targetLabel: msg.target_kind === "hub" ? "Hub" : labelForJob(msg.target_job_id, "运行节点"),
      targetJobId: msg.target_job_id ?? null,
      targetStage: describeHumanMessageTargetStage({
        message: msg,
        targetMember,
        canvasPaused: input.canvasPaused,
      }),
      message: msg,
    });
  }

  const broadcastGroups = new Map<string, CanvasBroadcastItem[]>();
  for (const row of input.broadcasts) {
    const bucket = broadcastGroups.get(row.source_node_id);
    if (bucket) bucket.push(row);
    else broadcastGroups.set(row.source_node_id, [row]);
  }
  for (const [sourceNodeId, rows] of broadcastGroups) {
    const sorted = [...rows].sort((a, b) => a.planned_at.localeCompare(b.planned_at));
    const first = sorted[0]!;
    const latestByTarget = new Map<string, CanvasBroadcastItem>();
    for (const row of sorted) latestByTarget.set(row.target_job_id, row);
    const sourceNode = nodeById.get(sourceNodeId);
    const sourceSummary = sourceNode
      ? String(sourceNode.body_json?.summary ?? sourceNode.body_json?.description ?? sourceNode.body_json?.content ?? "").trim().slice(0, 600)
      : "";
    entries.push({
      kind: "broadcast",
      id: `broadcast:${sourceNodeId}`,
      at: first.planned_at,
      sender: labelForJob(first.source_job_id, "协同 Agent"),
      sourceJobId: first.source_job_id ?? null,
      sourceNodeId,
      sourceNodeType: first.source_node_type,
      title: first.title || "未命名线索",
      preview: sourceSummary,
      deliveries: [...latestByTarget.values()].map((item) => ({
        id: item.id,
        targetLabel: labelForJob(item.target_job_id, item.target_role ?? item.target_node_title),
        targetJobId: item.target_job_id,
        status: item.delivery_status,
      })),
    });
  }

  for (const node of input.nodes) {
    if (node.node_type === "human" && !node.body_json?.message_id) {
      const jobId = node.job_id ?? (typeof node.body_json?.job_id === "string" ? node.body_json.job_id : null);
      const reason = typeof node.body_json?.reason === "string" ? node.body_json.reason : node.title || "等待人工判断";
      entries.push({
        kind: "intervention",
        id: `intervention:${node.id}`,
        at: node.updated_at,
        sender: labelForJob(jobId, "Agent"),
        jobId,
        node,
        reason,
        pending: isPendingHumanIntervention(node),
        status: node.status ?? "open",
      });
      continue;
    }
    if (node.node_type === "finding" || node.node_type === "fact" || node.node_type === "report") {
      if (node.node_type === "finding" && node.body_json?.origin === "seed" && node.body_json?.readonly === true) {
        continue;
      }
      const summaryRaw = node.body_json?.summary ?? node.body_json?.description ?? node.body_json?.content ?? "";
      const summary = typeof summaryRaw === "string" ? summaryRaw.trim().slice(0, 260) : "";
      entries.push({
        kind: "milestone",
        id: `milestone:${node.id}`,
        at: node.updated_at,
        sender: labelForJob(node.job_id, node.node_type === "report" ? "Report" : "Agent"),
        jobId: node.job_id ?? null,
        nodeType: node.node_type,
        nodeId: node.id,
        title: node.title || "未命名产出",
        summary,
        severity: typeof node.body_json?.severity === "string" ? node.body_json.severity : null,
        status: node.node_type === "finding"
          ? String(node.body_json?.verify_status ?? node.status ?? "")
          : (node.verification_status ?? node.status ?? null),
        findingId: input.findingIdByNodeId?.get(node.id) ?? null,
      });
    }
  }

  entries.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return entries;
}

export function filterGroupChatTimeline(
  entries: readonly GroupChatTimelineEntry[],
  filter: GroupChatFilter,
  query: string,
): GroupChatTimelineEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter !== "all" && entry.kind !== filter) return false;
    if (!needle) return true;
    if (entry.kind === "human") {
      return `${entry.sender} ${entry.targetLabel} ${entry.message.body}`.toLowerCase().includes(needle);
    }
    if (entry.kind === "broadcast") {
      return `${entry.sender} ${entry.title} ${entry.preview}`.toLowerCase().includes(needle);
    }
    if (entry.kind === "intervention") {
      return `${entry.sender} ${entry.reason}`.toLowerCase().includes(needle);
    }
    return `${entry.sender} ${entry.title} ${entry.summary}`.toLowerCase().includes(needle);
  });
}

export type HubWakeSelectionMode = "fresh" | "resume";

/** Describe expected continuation fidelity and strict scope honestly before sending to a historical Hub. */
export function describeHubResumeHint(cli?: string | null): string {
  if (cli === "dsh") {
    return "摘录续接：DSH 不支持原生会话导入，仅携带所选历史 Hub 自身对话摘录与该轮消息启动新 Hub（不混入其他成员或轮次消息，不修改旧记录）。";
  }
  return "原生续接优先：仅导入所选历史 Hub 自身受限对话与该轮消息（不混入其他成员或轮次消息）；若该轮含压缩或 OM 记录，将自动降级为摘录续接并如实标注。";
}

/** Format post-send factual continuation note appended to standard submit receipt. */
export function formatHubResumeFeedback(resume?: CanvasHubResumeInfo | null): string | null {
  if (!resume) return null;
  const shortId = resume.source_job_id.slice(0, 8);
  const scopeNote = "仅导入该历史 Hub 自身记录，不含其他成员或轮次，不修改历史";
  if (resume.mode === "restricted_native") {
    return `续接模式：基于旧 Hub（${shortId}）的原生受限对话续接（${scopeNote}）。`;
  }
  return `续接模式：基于旧 Hub（${shortId}）的结构化摘录续接（降级原因：${resume.reason}；${scopeNote}）。`;
}

/** Build the strict POST /canvases/:id/messages Hub target from user dual-mode selection. */
export function resolveHubMessageTarget(input: {
  hasActiveHub: boolean;
  mode: HubWakeSelectionMode;
  resumeFromJobId?: string | null;
  parallelDispatch?: boolean;
}): Extract<CreateCanvasHumanMessage["target"], { kind: "hub" }> {
  if (input.hasActiveHub) return { kind: "hub" };
  const parallel = input.parallelDispatch ? { parallel_dispatch: true as const } : {};
  const sourceId = input.resumeFromJobId?.trim() ?? "";
  if (input.mode === "resume" && sourceId) {
    return { kind: "hub", hub_mode: "resume", resume_from_job_id: sourceId, ...parallel };
  }
  return { kind: "hub", hub_mode: "fresh", ...parallel };
}

/**
 * 仅当消息指向 Hub、画布无活跃 Hub、存在活跃 Worker、且无待回复人工请求或暂停态时，
 * 才提供显式「授权并行增派给 Hub」开关（默认关闭，普通消息始终遵守 canvas_busy 门禁）。
 */
export function canOfferParallelHubDispatch(input: {
  targetKind?: string | null;
  hasActiveHub: boolean;
  activeWorkerCount: number;
  hasWaitingHuman: boolean;
  executionPaused: boolean;
}): boolean {
  return (
    input.targetKind === "hub"
    && !input.hasActiveHub
    && input.activeWorkerCount > 0
    && !input.hasWaitingHuman
    && !input.executionPaused
  );
}

export interface GroupDraftRequestRef {
  jobId: string;
  request_id: string;
  expected_revision: number;
}

export interface GroupDraftRequestLock {
  jobId: string;
  versionHint?: string;
  hintChanged?: boolean;
  request: GroupDraftRequestRef | null;
}

export type GroupDraftRequestGuard =
  | { blocked: false; kind: "none" }
  | { blocked: true; kind: "changed" }
  | { blocked: true; kind: "ended" };

/** Derive a stable version key from open human intervention nodes for the waiting Job so A→B replacement re-reads authority. */
export function waitingRequestVersionForJob(nodes: readonly CanvasNode[], jobId: string | null): string | undefined {
  if (!jobId) return undefined;
  const versions = nodes
    .filter((node) => node.node_type === "human" && !node.body_json?.message_id
      && (node.job_id ?? (typeof node.body_json?.job_id === "string" ? node.body_json.job_id : null)) === jobId
      && isPendingHumanIntervention(node))
    .map((node) => `${node.id}:${node.updated_at}`)
    .sort();
  return versions.length > 0 ? versions.join("|") : undefined;
}

/**
 * Reconcile the group-chat draft lock against the active waiting Job, canvas version hint, and authoritative request read.
 * While the initial authoritative request is still loading (`request === null`), any change in `versionHint` latches
 * `hintChanged: true` so a replacement request B on the same Job is never silently bound into A's draft.
 */
export function reconcileGroupDraftRequestLock(input: {
  current: GroupDraftRequestLock | null;
  hasDraftContent: boolean;
  waitingRequestJobId: string | null;
  versionHint?: string;
  boundTarget: Extract<CreateCanvasHumanMessage["target"], { kind: "request" }> | null;
}): GroupDraftRequestLock | null {
  const { current, hasDraftContent, waitingRequestJobId, versionHint, boundTarget } = input;
  if (!hasDraftContent) return null;
  if (!waitingRequestJobId) return current;
  const nextReq = boundTarget ? { jobId: waitingRequestJobId, ...boundTarget } : null;
  if (!current) {
    return { jobId: waitingRequestJobId, versionHint, hintChanged: false, request: nextReq };
  }
  if (current.jobId !== waitingRequestJobId) return current;
  if (!current.request) {
    if (current.hintChanged || current.versionHint !== versionHint) {
      return current.hintChanged ? current : { ...current, hintChanged: true };
    }
    if (nextReq) {
      return { jobId: waitingRequestJobId, versionHint, hintChanged: false, request: nextReq };
    }
  }
  return current;
}

/**
 * Guard a group-chat draft that was started while targeting a waiting_human request.
 * Prevents silently redirecting the draft to a replacement request/revision or downgrading to a generic Hub/Job message.
 */
export function evaluateGroupDraftRequestGuard(input: {
  lock: GroupDraftRequestLock | null;
  hasDraftContent: boolean;
  waitingRequestJobId: string | null;
  versionHint?: string;
  boundTarget: Extract<CreateCanvasHumanMessage["target"], { kind: "request" }> | null;
}): GroupDraftRequestGuard {
  const { lock, hasDraftContent, waitingRequestJobId, versionHint, boundTarget } = input;
  if (!hasDraftContent || !lock) return { blocked: false, kind: "none" };
  if (!waitingRequestJobId) return { blocked: true, kind: "ended" };
  if (waitingRequestJobId !== lock.jobId) return { blocked: true, kind: "changed" };
  if (!lock.request && (lock.hintChanged || lock.versionHint !== versionHint)) {
    return { blocked: true, kind: "changed" };
  }
  if (
    lock.request
    && boundTarget
    && (boundTarget.request_id !== lock.request.request_id || boundTarget.expected_revision !== lock.request.expected_revision)
  ) {
    return { blocked: true, kind: "changed" };
  }
  return { blocked: false, kind: "none" };
}
