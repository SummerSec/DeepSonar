/** Finding 技术验证、严重度与人工处置的统一显示字典（纯数据模块，可供无 DOM 单测与各页面共用）。 */
export const FINDING_VERIFY_OPTIONS = [
  { value: "pending", label: "待验证" },
  { value: "verifying", label: "验证中" },
  { value: "confirmed", label: "已确认" },
  { value: "false_positive", label: "已排除" },
  { value: "needs_human", label: "待人工" },
  { value: "refuted", label: "已反驳" },
  { value: "inconclusive", label: "无定论" },
] as const;

export const FINDING_VERIFY_LABELS: Record<string, string> = Object.fromEntries(
  FINDING_VERIFY_OPTIONS.map(option => [option.value, option.label]),
);

/** 与后端 FINDING_SEVERITY_KEYS / `/dashboard/ops` (`COALESCE(NULLIF(severity, ''), 'unset')`) 对齐。 */
export const FINDING_SEVERITY_LABELS: Record<string, string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "信息",
  unset: "未分级",
};

/** 与后端 FINDING_DISPOSITIONS / `/dashboard/ops` (`COALESCE(NULLIF(disposition, ''), 'open')`) 对齐。 */
export const FINDING_DISPOSITION_LABELS: Record<string, string> = {
  open: "待处置",
  accepted: "已接受",
  human_reproducing: "人工复现中",
  confirmed_vuln: "漏洞存在",
  rejected_fp: "拒绝误报",
  resolved: "处理完成",
  duplicate: "重复（已提交）",
  archived: "已归档",
  expired: "已过期",
};

export function normalizeFindingSeverityKey(value: string | null | undefined): string {
  const key = (value ?? "").trim().toLowerCase();
  return key || "unset";
}

export function normalizeFindingVerifyKey(value: string | null | undefined): string {
  const key = (value ?? "").trim().toLowerCase();
  return key || "pending";
}

export function normalizeFindingDispositionKey(value: string | null | undefined): string {
  const key = (value ?? "").trim().toLowerCase();
  return key || "open";
}
