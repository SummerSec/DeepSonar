/**
 * #1256 复核：卡片评价行必须按契约语义显示。
 * - `inapplicable` 是「不适用」，不是「部分有用」；
 * - `total` 统计的是读过这条版本的使用记录（含未评价），不能叫「使用次数」；
 * - 没有记录写「当前版本暂无评价」，有阅读但都没评价要明确「均未评价」。
 */
export type KnowledgeFeedbackCounts = {
  total: number;
  success: number;
  failure: number;
  inapplicable: number;
  unrated?: number;
};

export function feedbackLine(feedback?: KnowledgeFeedbackCounts | null): string {
  if (!feedback || feedback.total === 0) return "当前版本暂无评价";
  const unrated = feedback.unrated ?? 0;
  const rated = feedback.success + feedback.failure + feedback.inapplicable;
  const prefix = `${feedback.total} 条阅读记录`;
  if (rated === 0) return `${prefix}，均未评价`;
  const parts = [`有用 ${feedback.success}`, `不适用 ${feedback.inapplicable}`, `无用 ${feedback.failure}`];
  return unrated > 0 ? `${prefix}：${parts.join(" · ")} · 未评价 ${unrated}` : `${prefix}：${parts.join(" · ")}`;
}

/**
 * #1321：使用统计行。读取与「确认采纳」是两个不同数字，不能用同一个词混写；
 * 统计不可用（available=false）必须如实显示不可用，不能显示成 0 次。
 */
export type KnowledgeUsageView = {
  available: boolean;
  reads: number | null;
  adoptions: number | null;
  /** 搜索命中：命中不是阅读也不是采纳，单独一列；字段缺失或统计不可用时为 null。 */
  hits?: number | null;
};

export function usageLine(usage?: KnowledgeUsageView | null): string {
  if (!usage) return "";
  if (!usage.available) return "使用统计暂不可用";
  if (usage.reads === null || usage.adoptions === null) return "使用统计暂不可用";
  if (usage.hits === null) return "使用统计暂不可用";
  const base = `读取 ${usage.reads} 次 · 确认采纳 ${usage.adoptions} 次`;
  // 命中数是独立统计，只有服务端真的给出数字时才显示，避免把旧响应补成假的 0。
  return typeof usage.hits === "number" ? `${base} · 搜索命中 ${usage.hits} 次` : base;
}
