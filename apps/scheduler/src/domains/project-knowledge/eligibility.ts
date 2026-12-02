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

export type EffectiveAt = { at: Date; provisional: boolean };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

/**
 * #1321：把「规则启用日」从写死的常量改成可核实的记录。
 *
 * 只有平台侧写入的 ISO 时间串、且不晚于现在的值才算已核实（`provisional = false`）；
 * 缺失、形状不对、不可解析或落在未来的值一律回退常量并标 `provisional = true`——
 * 未来时间不能当启用日，否则闲置天数会凭空变大。
 */
export function resolveRetirementEffectiveAt(value: unknown, now: Date = new Date()): EffectiveAt {
  if (typeof value === "string" && ISO_DATE.test(value.trim())) {
    const text = value.trim();
    const at = new Date(text);
    // 回读一致才算合法：`2026-02-30` 这类值能被 Date 接受但会滚到 3 月，正则与非 NaN 都拦不住。
    if (!Number.isNaN(at.getTime()) && at.toISOString() === text && at.getTime() <= now.getTime()) {
      return { at, provisional: false };
    }
  }
  return { at: KNOWLEDGE_RETIREMENT_EFFECTIVE_AT, provisional: true };
}
export const KNOWLEDGE_RETIRE_NEGATIVE_TASKS = 5;
export const KNOWLEDGE_RETIRE_IDLE_DAYS = 365;

export type IdleStatus = "elapsed" | "not_elapsed" | "unproven";

export type EligibilityInput = {
  negativeDistinctTasks: number;
  /** 活跃版本的落地时间；缺失表示无法定位，按未证实处理。 */
  versionCreatedAt: Date | null;
  /**
   * 最近一次显式「成功」评价的**记录时间**（feedback_json.recorded_at，不是 usages.created_at
   * 的读取时间，也不是采用时间）。它把闲置起算点推后；缺失时结论保持未证实。
   */
  lastSuccessAt: Date | null;
  /** 该版本是否存在任何显式评价（不是阅读/搜索记录）。 */
  hasFeedback: boolean;
  /** 启用日来源；缺省时回退常量并标未核实（见 resolveRetirementEffectiveAt）。 */
  effectiveAt?: EffectiveAt;
  now?: Date;
};

export type Eligibility = {
  /** 建议下架的独立根任务数（feedback: failure + next_action=retire + 有效原因）；不代表已确认采用。 */
  negative_distinct_tasks: number;
  last_success_feedback_at: string | null;
  idle_status: IdleStatus;
  idle_days: number | null;
  /** 启用日仍是代码里写死的临时值时为 provisional，不得当成已核实结论。 */
  idle_basis: "provisional" | "confirmed";
};

const DAY_MS = 86_400_000;

export function knowledgeEligibility(input: EligibilityInput): Eligibility {
  const now = input.now ?? new Date();
  // 起算点：启用日与版本落地日的较晚者。**不把 u.created_at 当采用时间**——一条很旧的读取
  // 记录也可能昨天才被评价，用它会伪造「近期采用」；真正的采用时间字段接通后再纳入。
  const effective = input.effectiveAt ?? {
    at: KNOWLEDGE_RETIREMENT_EFFECTIVE_AT,
    provisional: KNOWLEDGE_RETIREMENT_EFFECTIVE_AT_PROVISIONAL,
  };
  // 起算点必须纳入「最后一次显式成功评价」：昨天刚被成功使用的版本不能算闲置（评审 r5）。
  const candidates: number[] = [effective.at.getTime()];
  if (input.versionCreatedAt) candidates.push(input.versionCreatedAt.getTime());
  if (input.lastSuccessAt) candidates.push(input.lastSuccessAt.getTime());
  const anchor = input.versionCreatedAt || input.lastSuccessAt
    ? new Date(Math.max(...candidates))
    : null;
  const idleDays = anchor ? Math.floor((now.getTime() - anchor.getTime()) / DAY_MS) : null;
  // 启用日是 provisional、且没有可靠采用时间时，闲置一律未证实：只给出天数供观察，
  // 不据此产出「确定闲置」的结论，也不影响候选布尔值（评审 r4）。
  const provisional = effective.provisional;
  // 门槛是「有显式成功评价」（采用证据），不是「有任何反馈」：只读过或只提过建议都不算采用（评审 r5）。
  const idleStatus: IdleStatus = provisional || anchor === null || input.lastSuccessAt === null
    ? "unproven" : idleDays !== null && idleDays >= KNOWLEDGE_RETIRE_IDLE_DAYS ? "elapsed" : "not_elapsed";
  return {
    negative_distinct_tasks: input.negativeDistinctTasks,
    last_success_feedback_at: input.lastSuccessAt ? input.lastSuccessAt.toISOString() : null,
    idle_status: idleStatus,
    idle_days: idleDays,
    idle_basis: effective.provisional ? "provisional" : "confirmed",

  };
}
