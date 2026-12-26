import type {
  KnowledgeEligibility,
  KnowledgeListOrder,
  KnowledgeListSort,
  KnowledgeRetirementProtection,
} from "./ProjectKnowledgeApi";

/**
 * 项目知识状态与展示口径的唯一映射：
 * - `inapplicable` 是「不适用」，不是「部分有用」；
 * - 零样本写「暂无评价」，有阅读但都未评写「未评价」，不冒充「无用」；
 * - 搜索命中、读取与确认采纳各自独立计数，统计不可用时如实标注，不伪造 0。
 */
export type KnowledgeFeedbackCounts = {
  total: number;
  success: number;
  failure: number;
  inapplicable: number;
  unrated?: number;
};

export type KnowledgeUsageView = {
  available: boolean;
  reads: number | null;
  adoptions: number | null;
  hits?: number | null;
};

export const KNOWLEDGE_STATUS_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "active", label: "生效中" },
  { value: "retired", label: "已下架" },
  { value: "draft", label: "草稿" },
  { value: "stale", label: "待更新" },
  { value: "revoked", label: "已撤销" },
];

export { DEFAULT_KNOWLEDGE_LIST_ORDER, DEFAULT_KNOWLEDGE_LIST_SORT } from "./ProjectKnowledgeApi";

export const KNOWLEDGE_SORT_OPTIONS: ReadonlyArray<{ value: KnowledgeListSort; label: string }> = [
  { value: "helpful", label: "Agent 有用" },
  { value: "updated", label: "更新时间" },
  { value: "human_up", label: "人工点赞" },
  { value: "human_down", label: "人工点踩" },
  { value: "adoptions", label: "确认采纳" },
  { value: "hits", label: "搜索命中" },
  { value: "reads", label: "读取次数" },
  { value: "inapplicable", label: "不适用" },
  { value: "failure", label: "无用负评" },
  { value: "unrated", label: "未评价" },
];

const SORT_LABELS: Record<KnowledgeListSort, string> = {
  updated: "更新时间",
  human_up: "人工点赞",
  human_down: "人工点踩",
  adoptions: "确认采纳",
  hits: "搜索命中",
  reads: "读取次数",
  helpful: "Agent 有用",
  inapplicable: "不适用",
  failure: "无用负评",
  unrated: "未评价",
};

const ORDER_LABELS: Record<KnowledgeListOrder, string> = {
  desc: "降序",
  asc: "升序",
};

export function isKnowledgeListSort(value: string | null | undefined): value is KnowledgeListSort {
  return (
    value === "updated"
    || value === "human_up"
    || value === "human_down"
    || value === "adoptions"
    || value === "hits"
    || value === "reads"
    || value === "helpful"
    || value === "inapplicable"
    || value === "failure"
    || value === "unrated"
  );
}

export function isKnowledgeListOrder(value: string | null | undefined): value is KnowledgeListOrder {
  return value === "desc" || value === "asc";
}

export function knowledgeSortLabel(sort: KnowledgeListSort): string {
  return SORT_LABELS[sort];
}

export function knowledgeOrderLabel(order: KnowledgeListOrder): string {
  return ORDER_LABELS[order];
}

export function knowledgeStatusToneClass(status: string): "is-ok" | "is-warn" | "is-danger" | "is-muted" {
  if (status === "active") return "is-ok";
  if (status === "stale") return "is-warn";
  if (status === "revoked") return "is-danger";
  return "is-muted";
}

/** 将输入框中的逗号/空格/换行分隔标签归一化为最多 20 个去重标签，单标签不超过 80 字。 */
export function parseKnowledgeKeywords(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,，、;；]+/u)) {
    const trimmed = part.trim().slice(0, 80);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

export function formatKnowledgeKeywords(keywords?: readonly string[] | null): string {
  if (!keywords || keywords.length === 0) return "";
  return keywords.join(", ");
}

const STATUS_LABELS: Record<string, string> = {
  active: "生效中",
  retired: "已下架",
  draft: "草稿",
  stale: "待更新",
  revoked: "已撤销",
};

const STATUS_TONES: Record<string, string> = {
  active: "var(--badge-success, #65e6b4)",
  draft: "var(--badge-pending, #7f8796)",
  stale: "var(--badge-warn, #e8bd70)",
  retired: "var(--badge-pending, #7f8796)",
  revoked: "var(--badge-failed, #ed6a7f)",
};

const PROPOSAL_ACTIONS: Record<string, string> = {
  create: "新建",
  revise: "修订",
  reuse: "复用",
  merge: "合并",
  retire: "下架",
};

const PROPOSAL_STATES: Record<string, string> = {
  candidate: "候选",
  evaluating: "评测中",
  review_pending: "待审查",
  active: "已生效",
  needs_eval: "待补评测",
  blocked: "受阻",
  rejected: "已拒绝",
  retired: "已退役",
};

const OUTCOME_LABELS: Record<string, string> = {
  success: "有用",
  inapplicable: "不适用",
  failure: "无用",
  unrated: "未评价",
};

const ERROR_MESSAGES: Record<string, string> = {
  KNOWLEDGE_VERSION_CONFLICT: "该条目已被其他修改更新，请刷新后基于当前版本重试。",
  KNOWLEDGE_BASE_CONFLICT: "同名标识的知识已存在，请编辑已有条目或重试。",
  KNOWLEDGE_ITEM_ARCHIVED: "该条目已下架，请先恢复生效后再编辑。",
  KNOWLEDGE_REVOKED: "该条目或版本已被安全撤回，无法继续维护。",
  KNOWLEDGE_RESTORE_DENIED: "该条目不可直接恢复，如需重新启用请新建条目。",
  KNOWLEDGE_GRACE_EXPIRED: "已超过自动下架宽限期，无法直接恢复，请新建条目。",
  KNOWLEDGE_SCOPE_DENIED: "没有当前项目的知识操作权限。",
  KNOWLEDGE_ITEM_NOT_FOUND: "知识条目不存在或已不可见，请刷新列表。",
  KNOWLEDGE_VERSION_NOT_FOUND: "所选版本不存在或无权查看。",
  KNOWLEDGE_GRANT_DENIED: "无法授予此跨项目权限，请检查版本状态与目标项目。",
};

export function knowledgeStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export function knowledgeStatusTone(status: string): string {
  return STATUS_TONES[status] ?? "var(--badge-pending, #7f8796)";
}

export function knowledgeKindLabel(kind: string): string {
  return kind === "skill" ? "Skill" : "记忆";
}

export function proposalActionLabel(action: string): string {
  return PROPOSAL_ACTIONS[action] ?? action;
}

export function proposalStateLabel(state: string): string {
  return PROPOSAL_STATES[state] ?? state;
}

export function feedbackOutcomeLabel(outcome: string | null | undefined): string {
  return outcome ? OUTCOME_LABELS[outcome] ?? outcome : "未评价";
}

export function formatKnowledgeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return ERROR_MESSAGES[raw] ?? raw;
}

export function feedbackLine(feedback?: KnowledgeFeedbackCounts | null): string {
  if (!feedback || feedback.total === 0) return "暂无评价";
  const unrated = feedback.unrated ?? 0;
  const rated = feedback.success + feedback.failure + feedback.inapplicable;
  if (rated === 0) return `${feedback.total} 条未评价`;
  const parts = [`有用 ${feedback.success}`, `不适用 ${feedback.inapplicable}`, `无用 ${feedback.failure}`];
  if (unrated > 0) parts.push(`未评价 ${unrated}`);
  return parts.join(" · ");
}

export function usageLine(usage?: KnowledgeUsageView | null): string {
  if (!usage) return "";
  if (!usage.available) return "使用统计暂不可用";
  if (usage.reads === null || usage.adoptions === null) return "使用统计暂不可用";
  if (usage.hits === null) return "使用统计暂不可用";
  const base = `读取 ${usage.reads} 次 · 确认采纳 ${usage.adoptions} 次`;
  return typeof usage.hits === "number" ? `${base} · 搜索命中 ${usage.hits} 次` : base;
}

export function retiredSummary(
  retirement: KnowledgeRetirementProtection | null | undefined,
  retiredReason?: string | null,
): { headline: string; detail: string | null } {
  const reason = retirement?.retired_reason ?? retiredReason ?? null;
  let headline = "该条目已下架，不再对任务生效。";
  if (reason === "archived_by_user") headline = "该条目已人工下架，不再对任务生效。";
  else if (reason === "auto_retired_negative_feedback") headline = "该条目因多次负评自动下架，不再对任务生效。";
  else if (reason === "auto_retired_idle") headline = "该条目因长期闲置自动下架，不再对任务生效。";

  if (!retirement) return { headline, detail: null };
  if (retirement.restorable) {
    if (retirement.grace && (reason === "auto_retired_negative_feedback" || reason === "auto_retired_idle")) {
      const until = new Date(retirement.grace.grace_until).toLocaleDateString("zh-CN");
      return { headline, detail: `宽限期至 ${until}，期内可恢复生效。` };
    }
    return { headline, detail: "可随时恢复生效。" };
  }
  switch (retirement.restore_block_reason) {
    case "grace_period_expired":
      return { headline, detail: "已超过自动下架宽限期，不可直接恢复；如需重新启用请新建条目。" };
    case "governance_retired_not_restorable":
      return { headline, detail: "评测淘汰条目不可直接恢复；如需重新启用请新建条目。" };
    case "active_version_unavailable_or_revoked":
      return { headline, detail: "活跃版本已撤回或不可用，无法恢复；请新建条目。" };
    default:
      return { headline, detail: "该条目当前不可直接恢复。" };
  }
}

export function eligibilityHint(eligibility?: KnowledgeEligibility | null): string | null {
  if (!eligibility) return null;
  const notices: string[] = [];
  if (eligibility.confirmed_negative_distinct_tasks > 0) {
    notices.push(`已有 ${eligibility.confirmed_negative_distinct_tasks} 个任务确认采用后评为无用`);
  } else if (eligibility.negative_distinct_tasks > 0) {
    notices.push(`已有 ${eligibility.negative_distinct_tasks} 个任务建议下架`);
  }
  if (eligibility.idle_status === "elapsed" && eligibility.idle_days !== null) {
    notices.push(`已闲置 ${eligibility.idle_days} 天`);
  }
  return notices.length > 0 ? `淘汰提醒：${notices.join("；")}。` : null;
}
