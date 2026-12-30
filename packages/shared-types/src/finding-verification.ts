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

export function isClosedDisposition(disposition: string): boolean {
  return (CLOSED_DISPOSITIONS as readonly string[]).includes(disposition);
}

export function isOpenDisposition(disposition: string): boolean {
  return (OPEN_DISPOSITIONS as readonly string[]).includes(disposition);
}

export function isHighRiskSeverity(severity: string | null | undefined): boolean {
  return (HIGH_RISK_SEVERITIES as readonly string[]).includes(String(severity ?? "").toLowerCase());
}

/** 高风险未闭环：明确 critical/high，且处置仍需跟进（不含 confirmed_vuln）。 */
export function isOpenHighRiskFinding(input: {
  severity?: string | null;
  disposition?: string | null;
}): boolean {
  const disposition = String(input.disposition ?? "open");
  return isHighRiskSeverity(input.severity) && isOpenDisposition(disposition);
}
