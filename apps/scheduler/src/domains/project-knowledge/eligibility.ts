/**
 * 知识条目「只读资格」判定（#1321）。
 *
 * 两条独立条件，不互相要求：
 * 1. 负评：独立根任务的失败评价数达到门槛；
 * 2. 闲置：自「启用日、版本落地日、最后一次显式成功评价」三者中最晚者起满 365 天
 *    （不得用条目创建日追溯；旧条目上刚发布的 v2 不继承旧年龄；昨天刚被确认采用的版本
 *    也不会立刻算闲置）。普通阅读/搜索不是采用证据：没有显式评价时闲置一律标为未证实。
 */

/**
 * 规则启用日。**当前是提交里写死的临时值**：等真正的规则启用记录接好后改为读配置，
 * 在那之前引出结论都带 `idle_basis = "provisional"`，不当成已核实的闲置。
 */
export const KNOWLEDGE_RETIREMENT_EFFECTIVE_AT = new Date("2026-12-01T00:00:00.000Z");
export const KNOWLEDGE_RETIREMENT_EFFECTIVE_AT_PROVISIONAL = true;
export const KNOWLEDGE_RETIRE_NEGATIVE_TASKS = 5;
export const KNOWLEDGE_RETIRE_IDLE_DAYS = 365;

export type IdleStatus = "elapsed" | "not_elapsed" | "unproven";

export type EligibilityInput = {
  negativeDistinctTasks: number;
  /** 活跃版本的落地时间；缺失表示无法定位，按未证实处理。 */
  versionCreatedAt: Date | null;
  /** 最近一次显式「成功」评价时间：它既是采用证据，也把闲置起算点推后。 */
  lastSuccessAt: Date | null;
  /** 该版本是否存在任何显式评价（不是阅读/搜索记录）。 */
  hasFeedback: boolean;
  now?: Date;
};

export type Eligibility = {
  negative_distinct_tasks: number;
  last_success_feedback_at: string | null;
  idle_status: IdleStatus;
  idle_days: number | null;
  /** 启用日仍是代码里写死的临时值时为 provisional，不得当成已核实结论。 */
  idle_basis: "provisional" | "confirmed";
  retirement_candidate: boolean;
};

const DAY_MS = 86_400_000;

export function knowledgeEligibility(input: EligibilityInput): Eligibility {
  const now = input.now ?? new Date();
  // 起算点：启用日与版本落地日的较晚者。**不把 u.created_at 当采用时间**——一条很旧的读取
  // 记录也可能昨天才被评价，用它会伪造「近期采用」；真正的采用时间字段接通后再纳入。
  const anchor = input.versionCreatedAt
    ? new Date(Math.max(input.versionCreatedAt.getTime(), KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime()))
    : null;
  const idleDays = anchor ? Math.floor((now.getTime() - anchor.getTime()) / DAY_MS) : null;
  // 启用日是 provisional、且没有可靠采用时间时，闲置一律未证实：只给出天数供观察，
  // 不据此产出「确定闲置」的结论，也不影响候选布尔值（评审 r4）。
  const provisional = KNOWLEDGE_RETIREMENT_EFFECTIVE_AT_PROVISIONAL;
  const idleStatus: IdleStatus = provisional || anchor === null || !input.hasFeedback
    ? "unproven" : idleDays !== null && idleDays >= KNOWLEDGE_RETIRE_IDLE_DAYS ? "elapsed" : "not_elapsed";
  return {
    negative_distinct_tasks: input.negativeDistinctTasks,
    last_success_feedback_at: input.lastSuccessAt ? input.lastSuccessAt.toISOString() : null,
    idle_status: idleStatus,
    idle_days: idleDays,
    idle_basis: KNOWLEDGE_RETIREMENT_EFFECTIVE_AT_PROVISIONAL ? "provisional" : "confirmed",
    // 闲置未证实时不参与候选：只保留独立、可靠的负评门槛（评审 r4）。
    retirement_candidate: input.negativeDistinctTasks >= KNOWLEDGE_RETIRE_NEGATIVE_TASKS
      || (idleStatus === "elapsed" && !provisional),
  };
}
