/**
 * Pure presentation labels, filter options, and helpers for the read-only
 * delivery baseline summary UI.
 */

import type {
  DeliveryBaselineStatus,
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
