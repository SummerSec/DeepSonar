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

export const KNOWLEDGE_RETIRE_NEGATIVE_TASKS = 5;
export const KNOWLEDGE_RETIRE_IDLE_DAYS = 365;
export const KNOWLEDGE_RETIRE_GRACE_DAYS = 30;
export const KNOWLEDGE_RETIRE_BOUNDS = Object.freeze({
  negativeTasks: { min: 1, max: 1000, default: KNOWLEDGE_RETIRE_NEGATIVE_TASKS },
  idleDays: { min: 1, max: 3650, default: KNOWLEDGE_RETIRE_IDLE_DAYS },
  graceDays: { min: 1, max: 365, default: KNOWLEDGE_RETIRE_GRACE_DAYS },
});

export function isValidRetirementEffectiveAt(value: unknown, now: Date = new Date()): value is string {
  if (typeof value !== "string" || !ISO_DATE.test(value.trim())) return false;
  const text = value.trim();
  const at = new Date(text);
  // 回读一致才算合法：`2026-02-30` 这类值能被 Date 接受但会滚到 3 月，正则与非 NaN 都拦不住。
  return !Number.isNaN(at.getTime()) && at.toISOString() === text && at.getTime() <= now.getTime();
}

/**
 * #1321：把「规则启用日」从写死的常量改成可核实的记录。
 *
 * 只有平台侧写入的 ISO 时间串、且不晚于现在的值才算已核实（`provisional = false`）；
 * 缺失、形状不对、不可解析或落在未来的值一律回退常量并标 `provisional = true`——
 * 未来时间不能当启用日，否则闲置天数会凭空变大。
 */
export function resolveRetirementEffectiveAt(value: unknown, now: Date = new Date()): EffectiveAt {
  if (isValidRetirementEffectiveAt(value, now)) {
    return { at: new Date(value.trim()), provisional: false };
  }
  return { at: KNOWLEDGE_RETIREMENT_EFFECTIVE_AT, provisional: true };
}

export type RetirementPolicy = {
  effectiveAt: EffectiveAt;
  negativeTasksThreshold: number;
  idleDaysThreshold: number;
  graceDays: number;
};

function resolveBoundedInt(value: unknown, bound: { min: number; max: number; default: number }): number {
  return typeof value === "number" && Number.isInteger(value) && value >= bound.min && value <= bound.max
    ? value
    : bound.default;
}

/** #1321：从 `global_settings.rules_json` 解析全局淘汰策略，缺省或异常值 fail closed 回退默认值。 */
export function resolveRetirementPolicy(
  rulesJson: Record<string, unknown> | null | undefined,
  now: Date = new Date(),
): RetirementPolicy {
  const rules = rulesJson && typeof rulesJson === "object" && !Array.isArray(rulesJson) ? rulesJson : {};
  return {
    effectiveAt: resolveRetirementEffectiveAt(rules.knowledge_retirement_enabled_at, now),
    negativeTasksThreshold: resolveBoundedInt(rules.knowledge_retirement_negative_tasks, KNOWLEDGE_RETIRE_BOUNDS.negativeTasks),
    idleDaysThreshold: resolveBoundedInt(rules.knowledge_retirement_idle_days, KNOWLEDGE_RETIRE_BOUNDS.idleDays),
    graceDays: resolveBoundedInt(rules.knowledge_retirement_grace_days, KNOWLEDGE_RETIRE_BOUNDS.graceDays),
  };
}

/** #1321：把项目级 `config_json.knowledge_retirement` 覆盖合并到全局 rules 上（纯函数，便于单测）。 */
export function mergeRetirementRules(
  globalRules: Record<string, unknown> | null | undefined,
  projectConfig: unknown,
): Record<string, unknown> {
  const global = globalRules && typeof globalRules === "object" && !Array.isArray(globalRules)
    ? globalRules as Record<string, unknown> : {};
  const config = projectConfig && typeof projectConfig === "object" && !Array.isArray(projectConfig)
    ? projectConfig as Record<string, unknown> : {};
  const overrides = config.knowledge_retirement && typeof config.knowledge_retirement === "object"
    && !Array.isArray(config.knowledge_retirement)
    ? config.knowledge_retirement as Record<string, unknown> : {};
  // #1321 评审 r6：全局 rules 用扁平带前缀的键（knowledge_retirement_idle_days 等），
  // 项目侧允许写短名（idle_days / negative_tasks / grace_days / enabled_at），这里统一映射成前缀键，
  // 否则项目覆盖会被解析器忽略（曾导致 40 天没用的条目在 30 天阈值下不下架）。
  const PREFIX = "knowledge_retirement_";
  // 只允许这些键按项目覆盖（短名与全名共用同一允许列表，#1321 评审 r9）：
  // 宽限期始终全局，因此 grace_days 及 knowledge_retirement_grace_days 都不在列表里，
  // 用全名也绕不过过滤。
  const ALLOWED: Record<string, string> = {
    idle_days: `${PREFIX}idle_days`,
    negative_tasks: `${PREFIX}negative_tasks`,
    enabled_at: `${PREFIX}enabled_at`,
    [`${PREFIX}idle_days`]: `${PREFIX}idle_days`,
    [`${PREFIX}negative_tasks`]: `${PREFIX}negative_tasks`,
    [`${PREFIX}enabled_at`]: `${PREFIX}enabled_at`,
  };
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(overrides)) {
    const target = ALLOWED[key];
    if (target) mapped[target] = value;
  }
  return { ...global, ...mapped };
}

export type IdleStatus = "elapsed" | "not_elapsed" | "unproven";

export type EligibilityInput = {
  /** 建议下架的独立根任务数（含仅阅读/未显式确认采用的建议）。 */
  negativeDistinctTasks: number;
  /** 明确采用该版本后判为无用且带证据与可核实时间的独立根任务数（自动下架唯一依据）。 */
  confirmedNegativeDistinctTasks?: number;
  /** 活跃版本（或其润色队列起点）的落地时间；缺失表示无法定位，按未证实处理。 */
  versionCreatedAt: Date | null;
  /**
   * 最近一次显式「成功」评价的**记录时间**（feedback_json.recorded_at，不是 usages.created_at
   * 的读取时间，也不是采用时间）。它把闲置起算点推后；缺失时结论保持未证实。
   */
  lastSuccessAt: Date | null;
  /**
   * 最近一次**实际使用**该版本的时间（读取记录或任意反馈，含「需要修订」）。
   * #1321 评审：刚用过但只留了修订建议的条目，不能被当成闲置下架。
   */
  lastUseAt?: Date | null;
  /** 该版本是否存在任何显式评价（不是阅读/搜索记录）。 */
  hasFeedback: boolean;
  /** 启用日来源；缺省时回退常量并标未核实（见 resolveRetirementEffectiveAt）。 */
  effectiveAt?: EffectiveAt;
  /** 全局闲置阈值（天）；缺省为 365。 */
  idleDaysThreshold?: number;
  /** 宽限期内最近一次恢复时间；把闲置起算点推后，避免恢复后立即被再次自动下架。 */
  restoredAt?: Date | null;
  now?: Date;
};

export type Eligibility = {
  /** 建议下架的独立根任务数（feedback: failure + next_action=retire + 有效原因 + 可核实时间）；不代表已确认采用。 */
  negative_distinct_tasks: number;
  /** 已确认采用后判为无用的独立根任务数（adopted=true + 有效证据 + failure + next_action=retire + 有效原因 + 可核实时间）；可触发自动下架。 */
  confirmed_negative_distinct_tasks: number;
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
  const idleDaysThreshold = input.idleDaysThreshold ?? KNOWLEDGE_RETIRE_IDLE_DAYS;
  // 起算点必须纳入「最后一次显式成功评价」与「最近一次恢复时间」：刚成功使用或刚恢复的版本不能算闲置。
  const candidates: number[] = [effective.at.getTime()];
  if (input.versionCreatedAt) candidates.push(input.versionCreatedAt.getTime());
  if (input.lastSuccessAt) candidates.push(input.lastSuccessAt.getTime());
  if (input.lastUseAt) candidates.push(input.lastUseAt.getTime());
  if (input.restoredAt) candidates.push(input.restoredAt.getTime());
  const anchor = input.versionCreatedAt || input.lastSuccessAt || input.lastUseAt
    ? new Date(Math.max(...candidates))
    : null;
  const idleDays = anchor ? Math.floor((now.getTime() - anchor.getTime()) / DAY_MS) : null;
  // 启用日是 provisional、且没有可靠采用时间时，闲置一律未证实：只给出天数供观察，
  // 不据此产出「确定闲置」的结论，也不影响候选布尔值（评审 r4）。
  const provisional = effective.provisional;
  // 门槛是「有显式成功评价」（采用证据），不是「有任何反馈」：只读过或只提过建议都不算采用（评审 r5）。
  const idleStatus: IdleStatus = provisional || anchor === null
    // 用 == null 同时覆盖 undefined：调用方通常不传 lastUseAt，漏掉它会误判成「有过近期使用」。
    || (input.lastSuccessAt == null && input.lastUseAt == null)
    ? "unproven" : idleDays !== null && idleDays >= idleDaysThreshold ? "elapsed" : "not_elapsed";
  return {
    negative_distinct_tasks: input.negativeDistinctTasks,
    confirmed_negative_distinct_tasks: input.confirmedNegativeDistinctTasks ?? 0,
    last_success_feedback_at: input.lastSuccessAt ? input.lastSuccessAt.toISOString() : null,
    idle_status: idleStatus,
    idle_days: idleDays,
    idle_basis: effective.provisional ? "provisional" : "confirmed",
  };
}

export type GraceWindow = {
  retired_at: string;
  grace_days: number;
  grace_until: string;
  in_grace_period: boolean;
};

/** #1321：计算下架后的宽限期（默认 30 天）；仅用于保护期与可恢复性判定，不授权物理删除。 */
export function computeGraceWindow(retiredAt: Date, graceDays: number = KNOWLEDGE_RETIRE_GRACE_DAYS, now: Date = new Date()): GraceWindow {
  const safeDays = resolveBoundedInt(graceDays, KNOWLEDGE_RETIRE_BOUNDS.graceDays);
  const until = new Date(retiredAt.getTime() + safeDays * DAY_MS);
  return {
    retired_at: retiredAt.toISOString(),
    grace_days: safeDays,
    grace_until: until.toISOString(),
    in_grace_period: now.getTime() <= until.getTime(),
  };
}

/**
 * #1321：规范化知识实质正文，保守区分「仅元数据调整（只改标题或关键词）」与「实质修订」。
 *
 * 严禁折叠正文或 Skill 附件中的空白与缩进（Python/YAML/Shell/Markdown 代码块的缩进与换行变化
 * 都会改变可执行语义）：正文和附件只有逐字完全一致时才算润色并继承旧票；任何不能证明等价的
 * 正文/附件变化一律开启新一轮版本票池。
 */
export function normalizeKnowledgeBody(candidate: {
  kind: "memory" | "skill";
  content?: string;
  files?: Record<string, string>;
}): string {
  if (candidate.kind === "memory") {
    return JSON.stringify({ kind: "memory", content: candidate.content ?? "" });
  }
  const files = candidate.files ?? {};
  const entries = Object.keys(files).sort().map((path) => [path, files[path] ?? ""]);
  return JSON.stringify({ kind: "skill", files: entries });
}
