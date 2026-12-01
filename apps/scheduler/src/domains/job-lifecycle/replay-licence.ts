/**
 * #1181：PTY 中断后的受治理自动恢复 —— 重放许可判据（第一片，纯逻辑）。
 *
 * 已定的规则：
 * - 按 Job 类型声明是否允许重放，未声明的类型一律 fail closed；
 * - 重放保留原画布；
 * - 允许恢复的任务只接续一次，且不重置预算与截止时间；
 * - 无法确认旧执行已退出、或旧执行存在未知外部效果时，不得重跑。
 *
 * 本模块只做判定，不触发任何副作用；执行侧（清理确认 + 重新入队）另行接入。
 */

import { replayPolicyForJobType } from "../job-attempt/replay-policy.js";

export type ReplayRule = "once" | "never";

/** 重放沿用原画布，不新建任务画布。 */
export const REPLAY_KEEPS_CANVAS = true;

/** 重放不重置预算与截止时间。 */
export const REPLAY_RESETS_BUDGET = false;

export function replayRuleFor(type: string): ReplayRule {
  // 与 Attempt 创建期写入 replay_policy 的策略同一张表，避免判定与持久化漂移。
  return replayPolicyForJobType(type) === "safe" ? "once" : "never";
}

export interface ReplayFacts {
  type: string;
  /** 已确认旧执行退出：沙箱销毁确认 + 宿主进程审计一致。 */
  oldExecutionExited: boolean;
  /** 该 Job 已用掉一次恢复许可。 */
  alreadyResumed: boolean;
  /** 旧执行可能已产生外部效果且无法结算。 */
  unknownExternalEffect: boolean;
}

export type ReplayVerdict =
  | { action: "resume_once"; reason: string }
  | { action: "needs_human"; reason: string };

export function decideReplay(facts: ReplayFacts): ReplayVerdict {
  if (replayRuleFor(facts.type) !== "once") {
    return { action: "needs_human", reason: `Job 类型 ${facts.type} 未声明可重放` };
  }
  if (facts.alreadyResumed) {
    return { action: "needs_human", reason: "该任务已接续过一次，不得再次重跑" };
  }
  if (!facts.oldExecutionExited) {
    return { action: "needs_human", reason: "无法确认旧执行已退出，不得重跑" };
  }
  if (facts.unknownExternalEffect) {
    return { action: "needs_human", reason: "旧执行存在未知外部效果，不得重跑" };
  }
  return {
    action: "resume_once",
    reason: "旧执行已确认退出且无未知外部效果，允许接续一次（保留原画布，不重置预算与截止时间）",
  };
}