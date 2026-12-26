import type { DashboardOps, FindingSummary } from "../../api";
import {
  FINDING_SEVERITY_LABELS,
  FINDING_VERIFY_LABELS,
  normalizeFindingSeverityKey,
  normalizeFindingVerifyKey,
} from "../../finding-verification";
import { toInspectedFinding, type InspectedFinding } from "./DashboardSignalDrawer";

export interface DashboardSliceFilter {
  group: "severity" | "findings" | "jobs" | "role";
  key: string;
  label: string;
}

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export const SEVERITY_TONE: Record<string, "down" | "high" | "warn" | "neutral"> = {
  critical: "down",
  high: "high",
  medium: "warn",
  low: "neutral",
  info: "neutral",
  unset: "neutral",
};

export const VERIFY_TONE: Record<string, "live" | "accent" | "warn" | "down" | "neutral"> = {
  confirmed: "live",
  verifying: "accent",
  pending: "neutral",
  needs_human: "warn",
  inconclusive: "warn",
  refuted: "down",
  false_positive: "neutral",
};

export function resolveFindingSeverityBadge(severity: string | null | undefined) {
  const key = normalizeFindingSeverityKey(severity);
  return {
    label: FINDING_SEVERITY_LABELS[key] ?? severity?.trim() ?? "未分级",
    tone: SEVERITY_TONE[key] ?? ("neutral" as const),
  };
}

export function resolveFindingVerifyBadge(verifyStatus: string) {
  const key = normalizeFindingVerifyKey(verifyStatus);
  return {
    label: FINDING_VERIFY_LABELS[key] ?? verifyStatus,
    tone: VERIFY_TONE[key] ?? ("neutral" as const),
  };
}

export function buildRankedFindings(
  openHighRiskItems: readonly NonNullable<DashboardOps["findings"]["open_high_risk"]["items"]>[number][],
  findings: readonly FindingSummary[],
  findingById: ReadonlyMap<string, FindingSummary>,
): InspectedFinding[] {
  const map = new Map<string, InspectedFinding>();
  for (const item of openHighRiskItems) {
    map.set(item.id, toInspectedFinding(item, findingById.get(item.id)));
  }
  for (const item of findings) {
    if (!map.has(item.id)) map.set(item.id, toInspectedFinding(item, item));
  }
  const list = Array.from(map.values());
  list.sort((a, b) => {
    const sevDiff = (SEVERITY_RANK[(b.severity ?? "").toLowerCase()] ?? -1) - (SEVERITY_RANK[(a.severity ?? "").toLowerCase()] ?? -1);
    if (sevDiff !== 0) return sevDiff;
    const aNeeds = a.verify_status === "needs_human" ? 2 : a.verify_status === "confirmed" ? 1 : 0;
    const bNeeds = b.verify_status === "needs_human" ? 2 : b.verify_status === "confirmed" ? 1 : 0;
    if (bNeeds !== aNeeds) return bNeeds - aNeeds;
    return b.created_at.localeCompare(a.created_at);
  });
  return list;
}

export function filterFindingsBySlice(
  rankedFindings: InspectedFinding[],
  sliceFilter: DashboardSliceFilter | null,
): InspectedFinding[] {
  if (sliceFilter?.group === "severity") {
    const target = sliceFilter.key.trim().toLowerCase();
    return rankedFindings.filter((item) => normalizeFindingSeverityKey(item.severity) === target);
  }
  if (sliceFilter?.group === "findings") {
    const target = sliceFilter.key.trim().toLowerCase();
    return rankedFindings.filter((item) => normalizeFindingVerifyKey(item.verify_status) === target);
  }
  return rankedFindings;
}

export function resolveSelectedFindingSliceTotal(
  ops: DashboardOps | null,
  sliceFilter: DashboardSliceFilter | null,
): number | null {
  if (!sliceFilter) return null;
  const target = sliceFilter.key.trim().toLowerCase();
  if (sliceFilter.group === "severity") {
    return (ops?.findings.severity ?? [])
      .filter((item) => normalizeFindingSeverityKey(item.key) === target)
      .reduce((sum, item) => sum + item.count, 0);
  }
  if (sliceFilter.group === "findings") {
    return (ops?.findings.verify_status ?? [])
      .filter((item) => normalizeFindingVerifyKey(item.key) === target)
      .reduce((sum, item) => sum + item.count, 0);
  }
  return null;
}

export interface VulnologyInterceptSummary {
  total: number;
  proved: number;
  rejected: number;
  deduction_only: number;
  unavailable: number;
  would_block: number;
  blocking: number;
  badgeText: string | null;
  tooltip: string;
}

export function resolveVulnologyInterceptSummary(
  ops: DashboardOps | null,
): VulnologyInterceptSummary | null {
  const v = ops?.findings.vulnology;
  if (!v || !Number.isFinite(v.total) || v.total <= 0) return null;
  const badgeText =
    v.blocking > 0
      ? `形式化拦截 ${v.blocking}`
      : v.would_block > 0
        ? `观察待拦 ${v.would_block}`
        : `形式化已证 ${v.proved}`;
  const tooltip = [
    `形式化核验 ${v.total}`,
    `已证 ${v.proved}`,
    `拒绝 ${v.rejected}`,
    v.deduction_only > 0 ? `仅推导 ${v.deduction_only}` : null,
    v.unavailable > 0 ? `不可用 ${v.unavailable}` : null,
    v.blocking > 0 ? `已拦截 ${v.blocking}` : null,
    v.would_block > 0 ? `观察待拦 ${v.would_block}` : null,
  ].filter(Boolean).join(" · ");
  return {
    total: v.total,
    proved: v.proved,
    rejected: v.rejected,
    deduction_only: v.deduction_only,
    unavailable: v.unavailable,
    would_block: v.would_block,
    blocking: v.blocking,
    badgeText,
    tooltip,
  };
}
