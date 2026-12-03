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

export type ReplayRule = "once" | "never";

/** 固定的 Scheduler 内部文本摘要任务。普通角色不得借用此身份。 */
export const NATIVE_PLATFORM_STATUS_SUMMARY = "platform_status_native_summary";

/** 类型候选上限，不是 Job 授权；角色名称不能证明业务幂等或断点可用。 */
const REPLAY_RULES: Readonly<Record<string, ReplayRule>> = Object.freeze({
  [NATIVE_PLATFORM_STATUS_SUMMARY]: "once",
  explore: "once",
  analyze: "once",
  review: "once",
});

/** 重放沿用原画布，不新建任务画布。 */
export const REPLAY_KEEPS_CANVAS = true;

/** 重放不重置预算与截止时间。 */
export const REPLAY_RESETS_BUDGET = false;

export function replayRuleFor(type: string): ReplayRule {
  return typeof type === "string" && Object.hasOwn(REPLAY_RULES, type) && REPLAY_RULES[type] === "once"
    ? "once" : "never";
}

/** Scheduler-owned declaration; type ceiling is not authority. V1 has no
 * automatic checkpoint/consume protocol, so effective permission is never.
 * Independent operator consent lives in a scoped append-only receipt. */
export interface FrozenJobReplayPolicy {
  v: 1;
  job_type: string;
  type_ceiling: ReplayRule;
  replay_policy: "never";
}
export function freezeJobReplayPolicy(type: string): FrozenJobReplayPolicy {
  return { v: 1, job_type: type, type_ceiling: replayRuleFor(type), replay_policy: "never" };
}
export function readFrozenJobReplayPolicy(snapshot: unknown, type: string): FrozenJobReplayPolicy | undefined {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined;
  const value = (snapshot as Record<string, unknown>).job_replay_policy;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (Object.keys(p).length !== 4 || !["v", "job_type", "type_ceiling", "replay_policy"].every(k => Object.hasOwn(p, k))
    || p.v !== 1 || p.job_type !== type || p.replay_policy !== "never"
    || (p.type_ceiling !== "never" && p.type_ceiling !== "once")) return undefined;
  return { v: 1, job_type: type, type_ceiling: p.type_ceiling, replay_policy: "never" };
}
export function jobReplayPolicyDenial(snapshot: unknown, type: string): string {
  const policy = readFrozenJobReplayPolicy(snapshot, type);
  if (!policy) return "缺少与当前 Job 类型绑定的创建期恢复声明";
  if (policy.type_ceiling !== "once" || replayRuleFor(type) !== "once") return "Job 类型未声明可接续候选";
  return "缺少独立的自动续做授权与可信 checkpoint（Job replay_policy=never）";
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

/** Candidate-only evaluation; the durable admission owns the final decision. */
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
