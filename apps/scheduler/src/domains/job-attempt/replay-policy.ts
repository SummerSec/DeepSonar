/**
 * #1181：Attempt 创建期的重放策略。
 *
 * job_attempts.replay_policy 的默认值是 never，若不在这里显式写入，真实 Job 的 Attempt
 * 永远是 never，自动恢复的 replay_authorized 就永远为 false（评审指出的「生产执行类型
 * 仍被门禁拒绝」）。策略与 job-lifecycle/replay-licence 的规则表同源，避免两处漂移。
 */
import type { ReplayPolicy } from "./model.js";

/** 已核验可在旧执行确认退出后接续一次的类型。 */
const SAFE_REPLAY_JOB_TYPES: ReadonlySet<string> = new Set(["explore", "analyze", "review"]);

export function replayPolicyForJobType(type: unknown): ReplayPolicy {
  return typeof type === "string" && SAFE_REPLAY_JOB_TYPES.has(type) ? "safe" : "never";
}
