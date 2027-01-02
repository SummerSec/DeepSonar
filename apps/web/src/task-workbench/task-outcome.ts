import { isOpenDisposition } from "@deepsonar/shared-types";
import type { TaskLifecycleProjection } from "../task-lifecycle";
import type {
  TaskCognitionStatus,
  TaskDeliveryStatus,
  TaskOutcomeSummary,
  TaskStatusLines,
} from "./types";

// 卡片计数与"点进去列出来的行"必须共用同一份状态集合，否则会出现"计入了却看不到"。
export const PENDING_FINDING_STATUSES = ["pending", "verifying"] as const;
const PENDING_VERIFY = new Set<string>(PENDING_FINDING_STATUSES);
const CONFIRMED = new Set(["confirmed"]);
export const REFUTED_FINDING_STATUSES = ["false_positive", "rejected", "refuted"] as const;
const REFUTED = new Set<string>(REFUTED_FINDING_STATUSES);

export type OutcomeFinding = {
  id: string;
  title?: string | null;
  verify_status?: string | null;
  disposition?: string | null;
  profile?: string | null;
  category?: string | null;
  location?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type OutcomeFact = {
  id: string;
  verification_status?: string | null;
  verification?: { finding_id?: string | null; outcome?: string | null } | null;
  finding?: { id?: string | null } | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type OutcomeReport = {
  version: number;
  status: string;
  generated_at?: string | null;
  updated_at?: string;
  created_at?: string;
};

export type TaskFindingsSummaryInput = {
  total?: number;
  open_needs_human_count: number;
  latest_updated_at?: string | null;
  verify_status: ReadonlyArray<{ key: string; count: number }>;
};

export type TaskFactsSummaryInput = {
  total?: number;
  verification_status: ReadonlyArray<{ key: string; count: number }>;
  conflict_count: number;
  latest_updated_at?: string | null;
};

export type TaskOutcomeInput = {
  objective: string;
  lifecycle: Pick<TaskLifecycleProjection, "status" | "label" | "activeCount">;
  findings?: readonly OutcomeFinding[];
  facts?: readonly OutcomeFact[];
  findingsSummary?: TaskFindingsSummaryInput | null;
  factsSummary?: TaskFactsSummaryInput | null;
  freshnessCheckFailed?: boolean;
  findingsStatsUnavailable?: boolean;
  factsStatsUnavailable?: boolean;
  report?: OutcomeReport | null;
  now?: string;
  canvasUpdatedAt?: string | null;
};

function bucketCount(
  buckets: ReadonlyArray<{ key: string; count: number }> | null | undefined,
  keys: ReadonlySet<string>,
): number {
  if (!Array.isArray(buckets)) return 0;
  let sum = 0;
  for (const bucket of buckets) {
    if (typeof bucket?.key === "string" && keys.has(bucket.key.trim().toLowerCase())) {
      sum += Math.max(0, Math.trunc(bucket.count || 0));
    }
  }
  return sum;
}

export function findingVerifyStatus(finding: OutcomeFinding): string {
  return (finding.verify_status ?? "pending").trim().toLowerCase();
}

export function conflictFindingIds(facts: readonly OutcomeFact[] = []): Set<string> {
  const outcomes = new Map<string, Set<string>>();
  for (const fact of facts) {
    const findingId = fact.verification?.finding_id ?? fact.finding?.id;
    const outcome = fact.verification?.outcome;
    if (!findingId || !outcome) continue;
    const bucket = outcomes.get(findingId) ?? new Set<string>();
    bucket.add(outcome);
    outcomes.set(findingId, bucket);
  }
  const conflicts = new Set<string>();
  for (const [findingId, set] of outcomes) {
    if (set.has("supports") && set.has("refutes")) conflicts.add(findingId);
  }
  return conflicts;
}

function latestTimestamp(values: Array<string | null | undefined>, fallback: string): string {
  let best: string | null = null;
  let bestMs = Number.NaN;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
      best = new Date(ms).toISOString();
      bestMs = ms;
    }
  }
  return best ?? fallback;
}

function scopeLabel(kind: string, value: string | null | undefined): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? `${kind}：${text}` : null;
}

export function projectCoveredScope(findings: readonly OutcomeFinding[]): string[] {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const finding of findings) {
    if (!CONFIRMED.has(findingVerifyStatus(finding))) continue;
    for (const label of [
      scopeLabel("领域", finding.profile),
      scopeLabel("类别", finding.category),
      scopeLabel("位置", finding.location),
    ]) {
      if (!label || seen.has(label)) continue;
      seen.add(label);
      rows.push(label);
    }
  }
  return rows;
}

export function projectUncoveredScope(
  findings: readonly OutcomeFinding[],
  covered: readonly string[],
): string[] {
  const coveredSet = new Set(covered);
  const seen = new Set<string>();
  const rows: string[] = [];
  const push = (label: string | null) => {
    if (!label || coveredSet.has(label) || seen.has(label)) return;
    seen.add(label);
    rows.push(label);
  };
  for (const finding of findings) {
    const status = findingVerifyStatus(finding);
    if (CONFIRMED.has(status) || REFUTED.has(status)) continue;
    const title = finding.title?.trim();
    push(title ? `待验证：${title}` : null);
    push(scopeLabel("领域", finding.profile));
    push(scopeLabel("类别", finding.category));
  }
  return rows;
}

export function isReportStale(
  report: OutcomeReport | null | undefined,
  findings: readonly OutcomeFinding[] = [],
  facts: readonly OutcomeFact[] = [],
  extraTimestamps: ReadonlyArray<string | null | undefined> = [],
): boolean {
  if (!report || report.status !== "succeeded") return false;
  const generatedAt = report.generated_at ?? report.updated_at ?? report.created_at;
  if (!generatedAt) return false;
  const generatedMs = Date.parse(generatedAt);
  if (!Number.isFinite(generatedMs)) return false;
  const stamps = [
    ...findings.map((row) => row.updated_at ?? row.created_at),
    ...facts.map((row) => row.updated_at ?? row.created_at),
    ...extraTimestamps,
  ];
  return stamps.some((stamp) => {
    if (!stamp) return false;
    const ms = Date.parse(stamp);
    return Number.isFinite(ms) && ms > generatedMs;
  });
}

export function projectLifecycleReason(
  lifecycle: Pick<TaskLifecycleProjection, "status" | "label" | "activeCount">,
  counts: Pick<TaskOutcomeSummary, "confirmed_count" | "pending_verification_count" | "needs_human_count" | "conflict_count" | "report_stale">,
  statsIncomplete = false,
): string {
  const parts = [`当前${lifecycle.label}`];
  if (lifecycle.activeCount > 0) parts.push(`仍有 ${lifecycle.activeCount} 个活动运行`);
  if (counts.conflict_count > 0) parts.push(`${counts.conflict_count} 处证据冲突`);
  if (counts.needs_human_count > 0) parts.push(`${counts.needs_human_count} 项待人工`);
  if (counts.pending_verification_count > 0) parts.push(`${counts.pending_verification_count} 条待验证`);
  if (counts.confirmed_count > 0) parts.push(`已确认 ${counts.confirmed_count} 条`);
  if (counts.report_stale) parts.push("报告已被新证据标为过时");
  if (statsIncomplete) parts.push("待人工统计不完整");
  if (parts.length === 1) {
    if (lifecycle.status === "idle") return "尚未形成可交付结论，系统还在等待第一批证据";
    if (lifecycle.status === "completed") return "执行已结束，当前没有待处理的验证或人工事项";
  }
  return parts.join(" · ");
}

export function projectCognitionStatus(input: {
  confirmed_count: number;
  pending_verification_count: number;
  needs_human_count: number;
  conflict_count: number;
  refuted_count: number;
}): TaskCognitionStatus {
  if (input.needs_human_count > 0) return "needs_human";
  if (input.conflict_count > 0) return "conflict";
  if (input.confirmed_count > 0 && input.pending_verification_count === 0) return "supported";
  if (input.refuted_count > 0 && input.confirmed_count === 0) return "refuted";
  return "unknown";
}

const COGNITION_LABEL: Record<TaskCognitionStatus, string> = {
  unknown: "未知",
  supported: "支持",
  conflict: "冲突",
  refuted: "反驳",
  needs_human: "待人工",
};

const DELIVERY_LABEL: Record<TaskDeliveryStatus, string> = {
  none: "未生成",
  draft: "报告草稿",
  stale: "报告过时",
  delivered: "已交付",
  unverified: "时效暂未核实",
};

export function projectDeliveryStatus(report: OutcomeReport | null | undefined, stale: boolean, unknown = false): TaskDeliveryStatus {
  if (!report) return "none";
  if (stale) return "stale";
  if (report.status === "succeeded") return unknown ? "unverified" : "delivered";
  return "draft";
}

export function projectTaskStatusLines(
  lifecycle: Pick<TaskLifecycleProjection, "status" | "label">,
  cognition: TaskCognitionStatus,
  delivery: TaskDeliveryStatus,
): TaskStatusLines {
  return {
    execution: { status: lifecycle.status, label: lifecycle.label },
    cognition: { status: cognition, label: COGNITION_LABEL[cognition] },
    delivery: { status: delivery, label: DELIVERY_LABEL[delivery] },
  };
}

export function projectTaskOutcomeSummary(input: TaskOutcomeInput): TaskOutcomeSummary {
  const findings = input.findings ?? [];
  const facts = input.facts ?? [];
  const confirmedCount = input.findingsSummary
    ? bucketCount(input.findingsSummary.verify_status, CONFIRMED)
    : findings.filter((finding) => CONFIRMED.has(findingVerifyStatus(finding))).length;
  const pendingCount = input.findingsSummary
    ? bucketCount(input.findingsSummary.verify_status, PENDING_VERIFY)
    : findings.filter((finding) => PENDING_VERIFY.has(findingVerifyStatus(finding))).length;
  const loadedHumanFindings = findings.filter(finding =>
    findingVerifyStatus(finding) === "needs_human" && isOpenDisposition(finding.disposition ?? "open")).length;
  const loadedHumanFacts = facts.filter(fact => fact.verification_status === "needs_human").length;
  const humanFindingsCount = input.findingsSummary?.open_needs_human_count ?? loadedHumanFindings;
  const humanFactsCount = input.factsSummary
    ? bucketCount(input.factsSummary.verification_status, new Set(["needs_human"]))
    : loadedHumanFacts;
  const conflictCount = input.factsSummary
    ? Math.max(0, Math.trunc(input.factsSummary.conflict_count || 0))
    : conflictFindingIds(facts).size;
  const covered_scope = projectCoveredScope(findings);
  const uncovered_scope = projectUncoveredScope(findings, covered_scope);
  const report_stale = isReportStale(
    input.report,
    findings,
    facts,
    [input.factsSummary?.latest_updated_at, input.findingsSummary?.latest_updated_at],
  );
  // A successful summary of an empty set needs no update timestamp.
  const hasWatermark = (summary?: { total?: number; latest_updated_at?: string | null } | null) =>
    summary?.total === 0 || Boolean(summary?.latest_updated_at && Number.isFinite(Date.parse(summary.latest_updated_at)));
  const generated = input.report?.generated_at ?? input.report?.updated_at ?? input.report?.created_at;
  const reportFreshnessUnknown = input.report?.status === "succeeded" && !report_stale && Boolean(
    input.freshnessCheckFailed || input.findingsStatsUnavailable || input.factsStatsUnavailable
    || !generated || !Number.isFinite(Date.parse(generated))
    || !hasWatermark(input.findingsSummary) || !hasWatermark(input.factsSummary),
  );
  const counts = {
    confirmed_count: confirmedCount,
    pending_verification_count: pendingCount,
    // 任务级合计必须两类都算：生命周期原因与状态判定都读它，漏掉 Finding 会漏报。
    needs_human_count: humanFindingsCount + humanFactsCount,
    // 卡片点进去是 facts 的"人工信任状态=needs_human"列表，所以卡片用这个独立计数。
    needs_human_fact_count: humanFactsCount,
    conflict_count: conflictCount,
    report_stale,
  };
  const now = input.now ?? new Date().toISOString();
  return {
    objective: input.objective.trim() || "尚未写明目标",
    lifecycle: input.lifecycle.status,
    lifecycle_reason: projectLifecycleReason(input.lifecycle, counts, input.findingsStatsUnavailable || input.factsStatsUnavailable),
    unloaded_human_findings: Math.max(0, humanFindingsCount - loadedHumanFindings),
    unloaded_human_facts: Math.max(0, humanFactsCount - loadedHumanFacts),
    ...counts,
    report_freshness_unknown: reportFreshnessUnknown,
    findings_stats_unavailable: Boolean(input.findingsStatsUnavailable),
    facts_stats_unavailable: Boolean(input.factsStatsUnavailable),
    covered_scope,
    uncovered_scope,
    current_report_version: input.report?.version ?? null,
    current_report_status: input.report?.status ?? null,
    report_stale,
    last_updated_at: latestTimestamp(
      [
        input.canvasUpdatedAt,
        input.report?.updated_at,
        input.report?.generated_at,
        input.factsSummary?.latest_updated_at,
        input.findingsSummary?.latest_updated_at,
        ...findings.map((row) => row.updated_at ?? row.created_at),
        ...facts.map((row) => row.updated_at ?? row.created_at),
      ],
      now,
    ),
  };
}
