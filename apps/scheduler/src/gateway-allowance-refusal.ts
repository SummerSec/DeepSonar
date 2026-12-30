/**
 * #1338：调度器侧的 allowance 拒绝分布。
 *
 * 只按「拒绝码所属家族」聚合成固定的四类：既不逐个枚举具体码（避免与
 * gateway-request-budget / repair-token-budget 的实现漂移），也绝不把上游
 * 正文或任意字符串写进指标标签（高基数与泄漏风险，见 #1348 的同类边界）。
 */
export const ALLOWANCE_REFUSAL_GROUPS = ["job", "repair", "gateway", "other"] as const;

export type AllowanceRefusalGroup = (typeof ALLOWANCE_REFUSAL_GROUPS)[number];

export function allowanceRefusalGroup(code: unknown): AllowanceRefusalGroup {
  if (typeof code !== "string") return "other";
  if (code.startsWith("JOB_TOKEN_") || code.startsWith("JOB_REQUEST_")) return "job";
  if (code.startsWith("REPAIR_")) return "repair";
  if (code.startsWith("GATEWAY_")) return "gateway";
  return "other";
}

export const ALLOWANCE_SLOW_STAGE_SECONDS = 2;

export function warnSlowAllowanceStage(stage: "lookup" | "budget", durationSeconds: number): void {
  if (durationSeconds < ALLOWANCE_SLOW_STAGE_SECONDS) return;
  console.warn("[gateway] slow allowance stage", {
    route: "/gateway/_allowance",
    stage,
    duration_ms: Math.round(durationSeconds * 1000),
  });
}
