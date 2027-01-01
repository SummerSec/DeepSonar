import type { CanvasHumanMessage, CanvasHumanMessageStatus, CanvasNode } from "./api.js";
import type { HumanRequestGuidance } from "@deepsonar/shared-types";

export const HUMAN_MESSAGE_MAX_LENGTH = 8_000;
export const HUMAN_MESSAGE_ACTIVE_STATUSES = new Set([
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
]);

export type HumanMessageTarget = { kind: "hub" } | { kind: "job"; node_id: string };

export const HUMAN_MESSAGE_STATUS_META: Record<CanvasHumanMessageStatus, { label: string; tone: string }> = {
  planned: { label: "等待注入会话", tone: "planned" },
  injected: { label: "已注入会话，等待 Agent 确认", tone: "injected" },
  acknowledged: { label: "Agent 已确认", tone: "acknowledged" },
  unknown: { label: "投递结果未知", tone: "unknown" },
  failed: { label: "投递失败", tone: "failed" },
};

export function humanMessageStatusLabel(status: CanvasHumanMessageStatus): string {
  return HUMAN_MESSAGE_STATUS_META[status].label;
}

export function humanMessageDeliveryReason(message: Pick<CanvasHumanMessage, "status" | "delivery_blocked_reason">): string | null {
  if (message.status === "planned") {
    switch (message.delivery_blocked_reason) {
      case "no_active_attempt": return "目标当前没有活跃运行";
      case "runtime_unavailable": return "会话尚未就绪";
      case "resume_pending": return "等待会话恢复";
    }
  }
  if (message.status === "failed" && message.delivery_blocked_reason === "planned_timeout") {
    return "10 分钟内未能开始投递";
  }
  return null;
}

export const ACTIVE_ATTEMPT_JOB_STATUSES = new Set(["claimed", "provisioning", "running"]);

/**
 * 仅陈述已观测到的事实（已保存、是否已注入、是否已获 Agent 确认、任务是否处于暂停状态），
 * 不替暂停系统承诺未保证的调度或唤醒行为，也不将非 Hub 目标误称为 Hub 队列。
 */
export function formatHumanMessageSubmitFeedback(input: {
  targetKind: "hub" | "job" | "request";
  targetLabel?: string | null;
  status: CanvasHumanMessageStatus;
  canvasPaused?: boolean;
  hasActiveAttempt?: boolean;
  parallelDispatch?: boolean;
}): string {
  const recipient = input.targetKind === "hub" ? "Hub" : (input.targetLabel?.trim() || "目标成员");
  const statusFact = input.status === "injected"
    ? "已注入"
    : input.status === "acknowledged"
      ? "已确认"
      : input.status === "planned"
        ? "尚未注入"
        : humanMessageStatusLabel(input.status);
  const confirmFact = input.status === "acknowledged" ? "Agent 已确认" : "尚未获 Agent 确认";
  const parallelFact = input.targetKind === "hub" && input.parallelDispatch ? "已标记并行增派，" : "";
  const base = input.targetKind === "request"
    ? `回复已保存（${statusFact}，${confirmFact}）。`
    : `消息已保存至 ${recipient}（${parallelFact}${statusFact}，${confirmFact}）。`;
  if (!input.canvasPaused) return base;
  if (input.hasActiveAttempt || input.status === "injected") {
    return `${base}当前任务处于暂停状态，目标存在活跃运行，实际投递结果以账本状态为准。`;
  }
  return `${base}当前任务处于暂停状态，目标当前无活跃运行，实际投递结果以队列与账本状态为准。`;
}

export function isActiveHumanMessageTarget(node: CanvasNode | null | undefined): node is CanvasNode {
  return Boolean(
    node
      && (node.node_type === "intent" || node.node_type === "job" || node.node_type === "report")
      && node.job_id
      && node.status
      && HUMAN_MESSAGE_ACTIVE_STATUSES.has(node.status),
  );
}

export type HumanMessageJobRef = {
  id: string;
  type?: string | null;
  status?: string | null;
  created_at?: string | null;
};

/** 对齐后端 target.kind="hub" 的活跃 Hub 解析顺序，返回处于 waiting_human 的最新活跃 Hub。 */
export function waitingHumanHubJob(
  jobs?: readonly HumanMessageJobRef[] | null,
): HumanMessageJobRef | null {
  if (!jobs || jobs.length === 0) return null;
  let latestActiveHub: HumanMessageJobRef | null = null;
  for (const job of jobs) {
    if (job.type !== "hub_reason" || !job.status || !HUMAN_MESSAGE_ACTIVE_STATUSES.has(job.status)) continue;
    if (!latestActiveHub) {
      latestActiveHub = job;
      continue;
    }
    const nextCreated = job.created_at ?? "";
    const prevCreated = latestActiveHub.created_at ?? "";
    if (nextCreated && (!prevCreated || nextCreated.localeCompare(prevCreated) > 0)) {
      latestActiveHub = job;
    }
  }
  return latestActiveHub?.status === "waiting_human" ? latestActiveHub : null;
}

/** 节点本身可投，或账本 Job 仍为 waiting_human（画布节点被刷成 failed 时仍可回复）。 */
export function isReplyableHumanMessageTarget(
  node: CanvasNode | null | undefined,
  jobs?: readonly HumanMessageJobRef[] | null,
): node is CanvasNode {
  if (!node || (node.node_type !== "intent" && node.node_type !== "job" && node.node_type !== "report")) return false;
  if (node.job_id && node.status && HUMAN_MESSAGE_ACTIVE_STATUSES.has(node.status)) return true;
  const jobId = jobIdFromNode(node);
  return Boolean(jobId && jobs?.some((job) => job.id === jobId && job.status === "waiting_human"));
}

export function humanMessageTargetForNode(
  node: CanvasNode | null | undefined,
  jobs?: readonly HumanMessageJobRef[] | null,
): HumanMessageTarget | null {
  return isReplyableHumanMessageTarget(node, jobs) ? { kind: "job", node_id: node.id } : null;
}

function jobIdFromNode(node: CanvasNode | null | undefined): string | null {
  if (!node) return null;
  if (node.job_id) return node.job_id;
  return typeof node.body_json?.job_id === "string" ? node.body_json.job_id : null;
}

/** human 节点本身不能投递；解析到同 Job 的可回复 intent/job/report，否则没有目标。 */
export function humanMessageTargetNodeFromContext(
  selected: CanvasNode | null | undefined,
  nodes: readonly CanvasNode[],
  jobs?: readonly HumanMessageJobRef[] | null,
): CanvasNode | null {
  if (isReplyableHumanMessageTarget(selected, jobs)) return selected;
  const jobId = jobIdFromNode(selected);
  if (!jobId) return null;
  return nodes.find((node) => node.job_id === jobId && isReplyableHumanMessageTarget(node, jobs)) ?? null;
}

export function humanMessageTargetNodeForJobId(
  jobId: string | null | undefined,
  nodes: readonly CanvasNode[],
  jobs?: readonly HumanMessageJobRef[] | null,
): CanvasNode | null {
  if (!jobId) return null;
  return nodes.find((node) => node.job_id === jobId && isReplyableHumanMessageTarget(node, jobs)) ?? null;
}

/** 本次运行列表只给正在等待人工的 Job 直接回复；human 是节点类型，不是 Job 类型。 */
export function jobCanReceiveHumanReply(job: { type?: string | null; status?: string | null }): boolean {
  return job.status === "waiting_human";
}

export function humanMessageTargetLabel(message: CanvasHumanMessage, nodes: readonly CanvasNode[]): string {
  if (message.target_kind === "hub") return "Hub";
  const target = nodes.find((node) => node.id === message.target_node_id);
  return target?.title || `运行节点 ${message.target_node_id ?? message.target_job_id}`;
}

export function safeHumanMessageFileName(value: string): string {
  const base = value.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const safe = base
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 160);
  return safe || "attachment";
}

export function humanMessageAssetKey(messageId: string, fileName: string, index: number): string {
  const ordinal = String(Math.max(0, Math.trunc(index)) + 1).padStart(3, "0");
  return `human-messages/${messageId}/${ordinal}-${safeHumanMessageFileName(fileName)}`;
}

export function messagesForCanvasNode(
  messages: readonly CanvasHumanMessage[],
  nodeId: string,
): CanvasHumanMessage[] {
  return messages.filter((message) => message.human_node_id === nodeId || message.target_node_id === nodeId);
}

/** Open request_human / comment / blocker nodes still waiting for an operator. */
export const HUMAN_INTERVENTION_PENDING_STATUSES = new Set(["open", ""]);
export const HUMAN_INTERVENTION_PREF_PREFIX = "deepsonar:human-intervention";

export interface HumanInterventionItem {
  node: CanvasNode;
  reason: string;
  findingId: string | null;
  jobId: string | null;
  pending: boolean;
  guidance?: HumanRequestGuidance | null;
  openuiForm?: string | null;
  guidanceStatus?: "loading" | "error" | "available" | "missing";
  detailStatus?: "loading" | "error" | "loaded";
  detailVersionMatches?: boolean;
  detailError?: string;
}

export interface HumanInterventionPrefs {
  bannerCollapsed: boolean;
  hideProcessed: boolean;
  expandedIds: string[];
  messagesCollapsed: boolean;
  /** Request nodes the current user has already answered through a matching Job reply. */
  repliedIds: string[];
  /** Request nodes the current user explicitly hid without changing scheduler state. */
  hiddenIds: string[];
}

export function defaultHumanInterventionPrefs(): HumanInterventionPrefs {
  return { bannerCollapsed: true, hideProcessed: true, expandedIds: [], messagesCollapsed: true, repliedIds: [], hiddenIds: [] };
}

export function humanInterventionPrefKey(userKey: string, canvasId: string): string {
  return `${HUMAN_INTERVENTION_PREF_PREFIX}:${userKey || "local"}:${canvasId}`;
}

export function readHumanInterventionPrefs(userKey: string, canvasId: string): HumanInterventionPrefs {
  const fallback = defaultHumanInterventionPrefs();
  try {
    const raw = globalThis.localStorage?.getItem(humanInterventionPrefKey(userKey, canvasId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<HumanInterventionPrefs>;
    return {
      bannerCollapsed: parsed.bannerCollapsed !== false,
      hideProcessed: parsed.hideProcessed !== false,
      expandedIds: Array.isArray(parsed.expandedIds) ? parsed.expandedIds.filter((id): id is string => typeof id === "string") : [],
      messagesCollapsed: parsed.messagesCollapsed !== false,
      repliedIds: Array.isArray(parsed.repliedIds) ? parsed.repliedIds.filter((id): id is string => typeof id === "string") : [],
      hiddenIds: Array.isArray(parsed.hiddenIds) ? parsed.hiddenIds.filter((id): id is string => typeof id === "string") : [],
    };
  } catch {
    return fallback;
  }
}

export function writeHumanInterventionPrefs(userKey: string, canvasId: string, prefs: HumanInterventionPrefs): void {
  try {
    globalThis.localStorage?.setItem(humanInterventionPrefKey(userKey, canvasId), JSON.stringify(prefs));
  } catch {
    /* quota / private mode */
  }
}

export function toggleExpandedId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
}

export function subjectFindingId(node: CanvasNode): string | null {
  const subject = node.body_json?.subject;
  if (subject && typeof subject === "object" && typeof (subject as Record<string, unknown>).finding_id === "string") {
    return String((subject as Record<string, unknown>).finding_id);
  }
  return typeof node.body_json?.finding_id === "string" ? node.body_json.finding_id : null;
}

export function isIgnoredHumanIntervention(node: CanvasNode): boolean {
  return node.status === "ignored" || node.body_json?.resolution === "ignored";
}

export function isPendingHumanIntervention(node: CanvasNode): boolean {
  if (node.node_type !== "human" || isIgnoredHumanIntervention(node)) return false;
  if (node.status === "expired" || node.body_json?.resolution === "expired") return false;
  return HUMAN_INTERVENTION_PENDING_STATUSES.has(node.status ?? "");
}

/** 忽略只处理人工节点。关联运行状态尚未加载时，不猜测它是否仍需回复。 */
export function canIgnoreHumanIntervention(node: CanvasNode, jobs: readonly HumanMessageJobRef[]): boolean {
  if (!isPendingHumanIntervention(node)) return false;
  if (!node.job_id) return true;
  const job = jobs.find(row => row.id === node.job_id);
  return Boolean(job?.status && !jobCanReceiveHumanReply(job));
}

export function humanInterventionJobId(node: CanvasNode): string | null {
  if (node.job_id) return node.job_id;
  return typeof node.body_json?.job_id === "string" ? node.body_json.job_id : null;
}

export function listHumanInterventions(nodes: readonly CanvasNode[], limit = 12): HumanInterventionItem[] {
  const ordered = nodes
    .filter((node) => node.node_type === "human")
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  const seenPendingJobs = new Set<string>();
  const pending: CanvasNode[] = [];
  const processed: CanvasNode[] = [];
  for (const node of ordered) {
    if (!isPendingHumanIntervention(node)) {
      processed.push(node);
      continue;
    }
    const jobId = humanInterventionJobId(node);
    if (jobId && seenPendingJobs.has(jobId)) continue;
    if (jobId) seenPendingJobs.add(jobId);
    pending.push(node);
  }
  return [...pending, ...processed].slice(0, limit).map((node) => ({
      node,
      reason: typeof node.body_json?.reason === "string" ? node.body_json.reason : node.title || "等待人工判断",
      findingId: subjectFindingId(node),
      jobId: humanInterventionJobId(node),
      pending: isPendingHumanIntervention(node),
    }));
}

export function countPendingHumanInterventions(nodes: readonly CanvasNode[]): number {
  return listHumanInterventions(nodes, nodes.length).filter((item) => item.pending).length;
}

export function visibleHumanInterventions(
  items: readonly HumanInterventionItem[],
  hideProcessed: boolean,
  repliedIds: readonly string[] = [],
  hiddenIds: readonly string[] = [],
): HumanInterventionItem[] {
  if (!hideProcessed) return [...items];
  const hidden = new Set(hiddenIds);
  return items.filter((item) => item.pending && !hidden.has(item.node.id));
}

export function countVisiblePendingHumanInterventions(
  items: readonly HumanInterventionItem[],
  _repliedIds: readonly string[] = [],
  hiddenIds: readonly string[] = [],
): number {
  return visibleHumanInterventions(items, true, [], hiddenIds).length;
}

export function openHumanInterventionForJob(nodes: readonly CanvasNode[], jobId: string | null | undefined): CanvasNode | null {
  if (!jobId) return null;
  return listHumanInterventions(nodes, nodes.length).find((item) => item.pending && item.jobId === jobId)?.node ?? null;
}

export function humanInterventionKindLabel(node: CanvasNode): string {
  const subject = node.body_json?.subject;
  if (!subject || typeof subject !== "object" || Array.isArray(subject)) return "人工请求";
  const value = subject as Record<string, unknown>;
  if (value.type === "finding") return "证据判断";
  if (value.type !== "platform_blocker") return "人工请求";
  switch (humanInterventionSubjectKind(node)) {
    case "credential": return "凭据配置";
    case "authorization": return "授权确认";
    case "high_risk_action": return "高风险操作确认";
    case "business_decision": return "业务决定";
    default: return "人工请求";
  }
}

export function humanInterventionSubjectKind(node: CanvasNode): string | null {
  const subject = node.body_json?.subject;
  if (!subject || typeof subject !== "object" || Array.isArray(subject)) return null;
  const value = subject as Record<string, unknown>;
  return value.type === "platform_blocker" && typeof value.kind === "string" ? value.kind : null;
}

export function humanInterventionUiPrefUserKey(me: { user?: { id?: string | null } | null; actor?: { name?: string | null } | null } | null | undefined): string {
  return me?.user?.id || me?.actor?.name || "local";
}
