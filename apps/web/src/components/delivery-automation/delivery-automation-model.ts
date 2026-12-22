/**
 * Pure presentation labels, filter options, and validation helpers for
 * delivery baseline summary and server-side automation rules UI.
 */

import type {
  AutomationEventType,
  AutomationReceiptOutcome,
  AutomationReceiptTriggerKind,
  AutomationWorkDedupeMode,
  DeliveryBaselineStatus,
  DeliveryBatchMode,
  DeliveryVerdict,
} from "@deepsonar/shared-types";

export type BadgeTone = "ok" | "warn" | "danger" | "accent" | "info" | "muted";

export const BASELINE_STATUS_META: Record<DeliveryBaselineStatus, { label: string; shortLabel: string; tone: BadgeTone }> = {
  matched: { label: "符合基线", shortLabel: "符合基线", tone: "ok" },
  version_mismatch: { label: "版本不符", shortLabel: "版本不符", tone: "warn" },
  object_mismatch: { label: "对象不符", shortLabel: "对象不符", tone: "danger" },
  unverified_missing_version: { label: "未核实（无版本）", shortLabel: "无版本", tone: "muted" },
  unverified_missing_baseline: { label: "未核实（未声明基线）", shortLabel: "未声明基线", tone: "muted" },
};

export const DELIVERY_VERDICT_META: Record<DeliveryVerdict, { label: string; tone: BadgeTone }> = {
  accepted: { label: "已验收", tone: "ok" },
  insufficient_evidence: { label: "证据不足", tone: "warn" },
  not_satisfied: { label: "不满足", tone: "danger" },
  needs_human: { label: "待人工决定", tone: "accent" },
  in_progress: { label: "进行中", tone: "info" },
};

export const RECEIPT_OUTCOME_META: Record<AutomationReceiptOutcome, { label: string; tone: BadgeTone }> = {
  created: { label: "已建单", tone: "ok" },
  deduplicated: { label: "去重复用", tone: "info" },
  skipped: { label: "已跳过", tone: "muted" },
  blocked: { label: "已阻断", tone: "danger" },
  missed_slot: { label: "错过槽位", tone: "warn" },
  failed: { label: "建单失败", tone: "danger" },
};

export const EVENT_TYPE_LABELS: Record<AutomationEventType, string> = {
  "shared_asset.version_published": "共享资产发布新版本",
  "project_task.converged": "任务收敛完成",
  "project_task.blocked": "任务进入阻塞",
};

export const TRIGGER_KIND_LABELS: Record<AutomationReceiptTriggerKind, string> = {
  schedule: "周期触发",
  event: "事件触发",
  manual_override: "人工放行",
};

export const WORK_DEDUPE_LABELS: Record<AutomationWorkDedupeMode, string> = {
  per_rule: "按规则独立去重",
  shared_delivery_unit: "跨规则同交付单元去重",
};

export const BATCH_MODE_LABELS: Record<DeliveryBatchMode, string> = {
  static: "固定批次号",
  iso_week: "按周自动生成（ISO 周）",
  iso_date: "按日自动生成（日期）",
};

export const CITATION_SOURCE_LABELS: Record<string, string> = {
  report_citation: "定稿报告引用",
  job_shared_asset: "作业冻结挂载",
};

export const BASELINE_FILTER_OPTIONS = [
  { value: "matched", label: "符合基线" },
  { value: "version_mismatch", label: "版本不符" },
  { value: "object_mismatch", label: "对象不符" },
  { value: "unverified_missing_version", label: "未核实（无版本）" },
  { value: "unverified_missing_baseline", label: "未核实（未声明基线）" },
] as const;

export const VERDICT_FILTER_OPTIONS = [
  { value: "accepted", label: "已验收" },
  { value: "insufficient_evidence", label: "证据不足" },
  { value: "not_satisfied", label: "不满足" },
  { value: "needs_human", label: "待人工决定" },
  { value: "in_progress", label: "进行中" },
] as const;

export const RECEIPT_OUTCOME_OPTIONS = [
  { value: "created", label: "已建单" },
  { value: "deduplicated", label: "去重复用" },
  { value: "skipped", label: "已跳过" },
  { value: "blocked", label: "已阻断" },
  { value: "missed_slot", label: "错过槽位" },
  { value: "failed", label: "建单失败" },
] as const;

export const CRON_PRESET_OPTIONS = [
  { value: "0 * * * *", label: "每小时整点" },
  { value: "0 9,21 * * *", label: "每半天 09:00、21:00" },
  { value: "0 8 * * *", label: "每天 08:00" },
  { value: "0 9 * * 1", label: "每周一 09:00" },
  { value: "0 9 * * 1-5", label: "工作日 09:00" },
  { value: "0 20 * * 5", label: "每周五 20:00" },
] as const;

export const TIMEZONE_OPTIONS = [
  { value: "Asia/Shanghai", label: "北京时间（Asia/Shanghai）" },
  { value: "UTC", label: "协调世界时（UTC）" },
  { value: "America/New_York", label: "美东时间（America/New_York）" },
  { value: "Europe/London", label: "伦敦时间（Europe/London）" },
] as const;

export const EVENT_TYPE_OPTIONS = [
  { value: "shared_asset.version_published", label: "共享资产发布新版本" },
  { value: "project_task.converged", label: "任务收敛完成" },
  { value: "project_task.blocked", label: "任务进入阻塞" },
] as const;

export const CONTRACT_TEMPLATE_OPTIONS = [
  { value: "engineering", label: "工程任务" },
  { value: "whitebox", label: "白盒审查" },
  { value: "graybox", label: "灰盒验证" },
  { value: "blackbox", label: "黑盒验证" },
] as const;

export function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(d);
}

export function isAccessDeniedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: number }).status;
  return status === 401 || status === 403;
}
