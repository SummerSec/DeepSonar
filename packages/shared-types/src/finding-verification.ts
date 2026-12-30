import { z } from "zod";

/** 人工决定绑定用户实际看到的技术状态、对象版本与最后轮次。 */
export const FindingVerificationControl = z.object({
  verify_status: z.string(),
  subject_revision: z.string().nullable(),
  latest_round_id: z.string().uuid().nullable(),
}).strict();

export const FindingInconclusiveBody = z.object({
  verify_status: z.literal("inconclusive"),
  reason: z.string().trim().min(1).max(2000),
  expected: FindingVerificationControl,
  mutation_id: z.string().uuid(),
}).strict();

export const FindingVerifyStatusBody = z.discriminatedUnion("verify_status", [
  z.object({
    verify_status: z.literal("needs_human"),
    reason: z.string().trim().min(1).max(2000).optional(),
  }).strict(),
  FindingInconclusiveBody,
]);

export type FindingVerificationControl = z.infer<typeof FindingVerificationControl>;
export type FindingInconclusiveBody = z.infer<typeof FindingInconclusiveBody>;

/** Finding 处置与高风险未闭环唯一真相源，前后端共用，禁止各层维护副本。 */
export const CLOSED_DISPOSITIONS = ["rejected_fp", "resolved", "duplicate", "archived"] as const;
export const OPEN_DISPOSITIONS = ["open", "accepted", "human_reproducing"] as const;
export const HIGH_RISK_SEVERITIES = ["critical", "high"] as const;

export const FINDING_SEVERITY_RANKS = ["critical", "high", "medium", "low", "info"] as const;
export type FindingSeverityRank = (typeof FINDING_SEVERITY_RANKS)[number];

/** 被驳回 / 历史误报技术状态与归档 / 确认误报人工处置，默认从人类关注统计与展示中移出。 */
export const DISMISSED_VERIFY_STATUSES = ["refuted", "false_positive"] as const;
export const DISMISSED_DISPOSITIONS = ["archived", "rejected_fp"] as const;

export const FINDING_ATTENTION_SCOPES = ["default", "below_threshold", "excluded_or_archived", "all"] as const;
export type FindingAttentionScope = (typeof FINDING_ATTENTION_SCOPES)[number];
export type FindingAttentionBucket = "default" | "below_threshold" | "excluded_or_archived";

export function isClosedDisposition(disposition: string): boolean {
  return (CLOSED_DISPOSITIONS as readonly string[]).includes(disposition);
}

export function isOpenDisposition(disposition: string): boolean {
  return (OPEN_DISPOSITIONS as readonly string[]).includes(disposition);
}

export function isHighRiskSeverity(severity: string | null | undefined): boolean {
  return (HIGH_RISK_SEVERITIES as readonly string[]).includes(String(severity ?? "").toLowerCase());
}

export function findingSeverityRankIndex(severity: string | null | undefined): number {
  const normalized = String(severity ?? "").trim().toLowerCase();
  return (FINDING_SEVERITY_RANKS as readonly string[]).indexOf(normalized);
}

/** 缺失、空串或未知严重度保守视为达到门槛（与自动验证语义一致）。 */
export function meetsMinVerifySeverity(
  severity: string | null | undefined,
  minVerifySeverity: string,
): boolean {
  const thresholdIndex = findingSeverityRankIndex(minVerifySeverity);
  if (thresholdIndex < 0) return true;
  const severityIndex = findingSeverityRankIndex(severity);
  if (severityIndex < 0) return true;
  return severityIndex <= thresholdIndex;
}

/** 被驳回（refuted/false_positive）、归档（archived）或确认误报（rejected_fp）。 */
export function isDismissedOrArchivedFinding(input: {
  verify_status?: string | null;
  disposition?: string | null;
}): boolean {
  const verifyStatus = String(input.verify_status ?? "").trim().toLowerCase();
  if ((DISMISSED_VERIFY_STATUSES as readonly string[]).includes(verifyStatus)) return true;
  const disposition = String(input.disposition ?? "open").trim().toLowerCase();
  return (DISMISSED_DISPOSITIONS as readonly string[]).includes(disposition);
}

/** 严格三互斥分区：excluded_or_archived > below_threshold > default。 */
export function classifyFindingAttentionBucket(
  input: {
    severity?: string | null;
    verify_status?: string | null;
    disposition?: string | null;
  },
  minVerifySeverity: string,
): FindingAttentionBucket {
  if (isDismissedOrArchivedFinding(input)) return "excluded_or_archived";
  if (!meetsMinVerifySeverity(input.severity, minVerifySeverity)) return "below_threshold";
  return "default";
}

export function isDefaultHumanAttentionFinding(
  input: {
    severity?: string | null;
    verify_status?: string | null;
    disposition?: string | null;
  },
  minVerifySeverity: string,
): boolean {
  return classifyFindingAttentionBucket(input, minVerifySeverity) === "default";
}

/** 高风险未闭环：明确 critical/high，处置仍需跟进，排除驳回/归档/确认误报，且可选按项目门槛收敛。 */
export function isOpenHighRiskFinding(
  input: {
    severity?: string | null;
    verify_status?: string | null;
    disposition?: string | null;
  },
  minVerifySeverity?: string,
): boolean {
  const disposition = String(input.disposition ?? "open");
  if (!isHighRiskSeverity(input.severity) || !isOpenDisposition(disposition)) return false;
  if (isDismissedOrArchivedFinding(input)) return false;
  if (minVerifySeverity && !meetsMinVerifySeverity(input.severity, minVerifySeverity)) return false;
  return true;
}
