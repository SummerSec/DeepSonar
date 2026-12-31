import { api, type AuthMe, type DerivedFromFindingSummary, type FindingSummary } from "./api";
import { ApiRequestError, type TaskRetryFeedback } from "./login-error";

export const MAX_COMPOSE_SEEDS = 8;
export const MIN_COMPOSE_CHAIN_SEEDS = 2;
export const MAX_COMPOSE_CHAIN_SEEDS = MAX_COMPOSE_SEEDS;
export const COMPOSE_SEED_DISPOSITIONS = new Set(["open", "accepted", "human_reproducing", "confirmed_vuln"]);
export const COMPOSE_SEED_VERIFY_OPTIONS = [
  { value: "pending", label: "待验证" },
  { value: "verifying", label: "验证中" },
  { value: "needs_human", label: "待人工" },
  { value: "confirmed", label: "已确认" },
] as const;

export function isComposeSeedCandidate(finding: FindingSummary): boolean {
  return COMPOSE_SEED_DISPOSITIONS.has(String(finding.disposition ?? "open"));
}

export interface ComposeSeedFilters {
  search?: string;
  severities?: readonly string[];
  profiles?: readonly string[];
  dispositions?: readonly string[];
  verifyStatuses?: readonly string[];
  canvasIds?: readonly string[];
}

export function filterComposeSeedCandidates(
  findings: readonly FindingSummary[],
  filters: ComposeSeedFilters = {},
): FindingSummary[] {
  const needle = filters.search?.trim().toLowerCase() ?? "";
  return findings.filter((finding) => {
    if (!isComposeSeedCandidate(finding)) return false;
    if (filters.severities?.length && !filters.severities.some((value) => value.toLowerCase() === String(finding.severity ?? "").toLowerCase())) return false;
    if (filters.profiles?.length && !filters.profiles.includes(finding.profile)) return false;
    if (filters.dispositions?.length && !filters.dispositions.includes(String(finding.disposition ?? "open"))) return false;
    if (filters.verifyStatuses?.length && !filters.verifyStatuses.includes(String(finding.verify_status ?? "pending"))) return false;
    if (filters.canvasIds?.length && !filters.canvasIds.includes(finding.canvas_id ?? "")) return false;
    if (!needle) return true;
    return [
      finding.title,
      finding.summary,
      finding.location,
      finding.canvas_title,
      ...finding.tags_json,
    ].filter(Boolean).join(" ").toLowerCase().includes(needle);
  });
}

export function parseComposeSeedQuery(value: string | null): string[] {
  return [...new Set((value ?? "").split(",").map((id) => id.trim()).filter(Boolean))]
    .slice(0, MAX_COMPOSE_SEEDS);
}

export function composeSeedTaskUrl(projectId: string, ids: readonly string[]): string {
  const concreteIds = [...new Set(ids)].slice(0, MAX_COMPOSE_SEEDS);
  return `/projects/${projectId}/tasks?compose=${concreteIds.join(",")}`;
}

export function composeChainTaskUrl(projectId: string, ids: readonly string[]): string {
  const concreteIds = [...new Set(ids)].slice(0, MAX_COMPOSE_CHAIN_SEEDS);
  return `/projects/${projectId}/tasks?compose=${concreteIds.join(",")}&mode=chain`;
}

export function isComposeChainMode(value: string | null): boolean {
  return value === "chain";
}

export function isComposeChainSelectionValid(count: number): boolean {
  return count >= MIN_COMPOSE_CHAIN_SEEDS && count <= MAX_COMPOSE_CHAIN_SEEDS;
}

/**
 * 显式串链组合入口权限判定：需同时具备 tasks:write 与 findings:read（或 admin / operator / 关闭鉴权）。
 * 若为单项目 API Token，还必须匹配当前 projectId。
 */
export function canLaunchComposeChain(me: AuthMe | null, projectId?: string | null): boolean {
  if (!me || !me.authenticated || !me.actor) return false;
  if (!me.auth_required) return true;
  if (me.actor.project_id && projectId && me.actor.project_id.toLowerCase() !== projectId.toLowerCase()) {
    return false;
  }
  if (me.actor.role === "admin" || me.actor.role === "operator") return true;
  const scopes = new Set(me.actor.scopes);
  if (scopes.has("admin")) return true;
  return scopes.has("tasks:write") && scopes.has("findings:read");
}

export function defaultComposeTaskTemplate(seedCount: number, chainMode: boolean): { title: string; content: string } {
  if (seedCount <= 0) return { title: "", content: "" };
  if (chainMode) {
    return {
      title: `串链组合分析（${seedCount} 条发现）`,
      content: [
        `请围绕已冻结的 ${seedCount} 条来源发现开展显式串链组合分析：`,
        "1. 核对各来源发现的前置条件、上下文边界与可衔接原语，验证能否组合成完整利用链或更高影响面问题；",
        "2. 仅当形成可独立复现或有明确组合依据的新复合问题时，作为独立 Finding 提交，并在 emit_finding 中填写 derived_from_finding_ids 关联来源发现；",
        "3. 新复合 Finding 将独立进入 Fact-first 验证，严禁改写任何来源发现的严重度、验证状态或处置结论；若无法形成有效组合链，请如实记录边界与负向事实后正常收口。",
      ].join("\n"),
    };
  }
  return {
    title: "围绕选中 Finding 继续深挖",
    content: "围绕选中 Finding 做确认、补证或组合链分析。",
  };
}

export function derivedFromFindingHref(
  projectId: string,
  item: Pick<DerivedFromFindingSummary, "id" | "canvas_id">,
): string {
  if (item.canvas_id) {
    return `/projects/${projectId}/tasks/${item.canvas_id}?tab=findings&finding=${item.id}`;
  }
  return `/projects/${projectId}/findings?finding=${item.id}`;
}

export function composeRetryErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError && error.status === 409 && error.errorCode === "TASK_DELETE_KNOWLEDGE_RETAINED") {
    return retryRetentionMessage(error.retryFeedback);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/COMPOSE_SEEDS_STALE|种子必须全部属于当前项目|冻结种子/.test(message)) {
    return "冻结种子当前已不可用。请回到 Findings 重新选择可代入项并新建组合任务。";
  }
  return `重试失败：${message}`;
}

function retentionReason(feedback: TaskRetryFeedback): string {
  const labels: Record<string, string> = {
    device_lease: "设备使用历史", knowledge: "知识治理记录", continuation_budget: "续做预算记录",
    quality_observation: "质量观测记录", external_duplicate: "其他任务的重复处置记录",
    external_reference: "其他任务的执行或报告引用", workspace_snapshot: "工作区快照",
  };
  return (feedback.retained_kinds ?? []).filter(kind => Object.hasOwn(labels, kind)).map(kind => labels[kind]).join("、") || "治理或审计记录";
}

export function composeDeleteErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError && error.status === 409 && error.errorCode === "TASK_DELETE_KNOWLEDGE_RETAINED") {
    return `该任务需要保留${retentionReason(error.retryFeedback)}，无法永久删除。请保留原任务或将其归档。`;
  }
  return `删除失败：${error instanceof Error ? error.message : error}`;
}

function retryRetentionMessage(feedback: TaskRetryFeedback): string {
  const next = feedback.next_action ?? "请保留原任务，通过「下达任务」按原目标新建任务。";
  return `该任务需要保留${retentionReason(feedback)}，无法清空历史重试。${next}`;
}

export async function requireTaskRetryAllowed(canvasId: string, signal?: AbortSignal): Promise<void> {
  const result = await api.taskRetryAvailability(canvasId, signal);
  if (result.allowed) return;
  throw new Error(result.error_code === "TASK_DELETE_KNOWLEDGE_RETAINED"
    ? retryRetentionMessage(result) : result.error ?? "当前任务无法清空重试。");
}

export const SEED_SEVERITY_OPTIONS = [
  { value: "critical", label: "严重" },
  { value: "high", label: "高危" },
  { value: "medium", label: "中危" },
  { value: "low", label: "低危" },
  { value: "info", label: "信息" },
] as const;
