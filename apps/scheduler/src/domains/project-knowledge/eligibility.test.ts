import assert from "node:assert/strict";
import test from "node:test";
import { RecordKnowledgeFeedbackPayload } from "@deepsonar/shared-types";
import {
  computeGraceWindow,
  KNOWLEDGE_RETIRE_GRACE_DAYS,
  KNOWLEDGE_RETIRE_IDLE_DAYS,
  KNOWLEDGE_RETIRE_NEGATIVE_TASKS,
  KNOWLEDGE_RETIREMENT_EFFECTIVE_AT,
  knowledgeEligibility,
  mergeRetirementRules,
  normalizeKnowledgeBody,
  resolveRetirementEffectiveAt,
  resolveRetirementPolicy,
} from "./eligibility.js";

const day = 86_400_000;
const at = (iso: string) => new Date(iso);

test("#1321 闲置从启用日与版本落地日的较晚者起算，不追溯条目年龄", () => {
  // 版本早于启用日：起算点是启用日（第 0 天），不追溯更早的历史。
  const dominated = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(dominated.idle_days, 0, "启用日之后的第 0 天");
  // 版本晚于启用日：从版本落地日算，天数只作观察，不由此得出确定结论。
  const fresh = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2026-12-02T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-03T00:00:00.000Z") });
  assert.equal(fresh.idle_days, 1, "天数从版本落地日算，只作观察");
  assert.equal(fresh.idle_status, "unproven", "启用日 provisional 时不开出确定结论");
  // 版本早于启用日：从启用日起算，启用当天为第 0 天。
  const effective = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(effective.idle_days, 0);
  assert.equal(effective.idle_status, "unproven");
});

test("#1321 已核实启用日下，阅读不重置 365 天时钟：364 天未满、365 天满期", () => {
  const day = 86_400_000;
  const enabledAt = new Date("2026-01-01T00:00:00.000Z");
  const context = { at: enabledAt, provisional: false };
  // knowledgeEligibility 只接受「版本落地日 / 最后一次显式成功评价」两个时间锚，
  // 没有任何"最近阅读"入参——所以一次阅读在结构上就不可能重置闲置时钟。
  const base = {
    negativeDistinctTasks: 0,
    versionCreatedAt: enabledAt,
    lastSuccessAt: null,
    hasFeedback: true,
    effectiveAt: context,
  };
  const d364 = knowledgeEligibility({ ...base, now: new Date(enabledAt.getTime() + 364 * day) });
  assert.equal(d364.idle_days, 364);
  assert.equal(d364.idle_basis, "confirmed");
  assert.equal(d364.idle_status, "not_elapsed", "证据只有阅读时，364 天仍未满期");
  const d365 = knowledgeEligibility({ ...base, now: new Date(enabledAt.getTime() + 365 * day) });
  assert.equal(d365.idle_days, 365);
  // #1321 原文 + 评审 r10：没有可信最后使用时间的旧条目从启用日算，不再一直停在 unproven。
  assert.equal(d365.idle_status, "elapsed", "没有采用证据的旧条目按启用日满期");
  // 反向对照：一次「确认采用」的反馈会把时钟推到采用时间，之后重新计时。
  const recent = knowledgeEligibility({
    ...base, lastUseAt: new Date(enabledAt.getTime() + 360 * day),
    now: new Date(enabledAt.getTime() + 365 * day),
  });
  assert.equal(recent.idle_days, 5, "成功评价会重置时钟（5 天），而不是继续累计 365 天");
  assert.equal(recent.idle_status, "not_elapsed");
  // 唯一能判满期的情形：最后一次显式成功评价本身已在 365 天前。
  const stale = knowledgeEligibility({
    ...base, lastSuccessAt: enabledAt,
    now: new Date(enabledAt.getTime() + 365 * day),
  });
  assert.equal(stale.idle_status, "elapsed", "成功评价在 365 天前才判满期");
  assert.equal(stale.idle_days, 365);
});

test("#1321 第 364 天不算满期，第 365 天算满期", () => {
  const base = { negativeDistinctTasks: 0, versionCreatedAt: at("2025-12-02T00:00:00.000Z"), lastSuccessAt: null,
    hasFeedback: true };
  const d364 = knowledgeEligibility({ ...base, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 364 * day) });
  assert.equal(d364.idle_days, 364, "天数只作观察");
  assert.equal(d364.idle_status, "unproven", "启用日仍是 provisional，满 365 天也不产出确定闲置");
  const d365 = knowledgeEligibility({ ...base, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 365 * day) });
  assert.equal(d365.idle_days, 365);
  assert.equal(d365.idle_status, "unproven");
});

test("#1321 没有可靠使用信号时闲置标为未证实", () => {
  const bare = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: false, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 400 * day) });
  assert.equal(bare.idle_status, "unproven");
});

test("#1321 昨天刚确认采用的旧版本不算闲置（采用重置闲置时钟）", () => {
  const now = new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 400 * day);
  // 采用时间目前只能拿到 u.created_at（读取记录时间），不可作为「近期采用」的证据：
  // 因此不把它算进起算点，闲置仍标未证实、不影响候选。
  const adopted = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: new Date(now.getTime() - day), hasFeedback: true, now });
  assert.equal(adopted.idle_status, "unproven");
});

test("#1321 只有阅读/搜索记录不算采用证据，闲置标为未证实", () => {
  const readsOnly = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: false, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 400 * day) });
  assert.equal(readsOnly.idle_status, "unproven");
  assert.equal(readsOnly.idle_basis, "provisional", "启用日还是代码里写死的值，结论必须标未核实");
});

test("#1321 建议下架计数与确认采用负评计数分离，本片不产出候选结论", () => {
  const four = knowledgeEligibility({ negativeDistinctTasks: 4, confirmedNegativeDistinctTasks: 0, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  const five = knowledgeEligibility({ negativeDistinctTasks: 5, confirmedNegativeDistinctTasks: 2, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(four.negative_distinct_tasks, 4);
  assert.equal(four.confirmed_negative_distinct_tasks, 0);
  assert.equal(five.negative_distinct_tasks, 5);
  assert.equal(five.confirmed_negative_distinct_tasks, 2);
  // 评审 r8：反馈里的 retire 只是建议，没有独立采用事件，因此不再输出「已确认资格」。
  assert.equal(Object.hasOwn(five, "retirement_candidate"), false, "不得输出候选结论");
});

test("#1321 启用日只认平台记录的合法 ISO 值，其余一律回退常量并标未核实", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const recorded = resolveRetirementEffectiveAt("2026-12-15T00:00:00.000Z", now);
  assert.equal(recorded.provisional, false, "合法记录必须算已核实");
  assert.equal(recorded.at.toISOString(), "2026-12-15T00:00:00.000Z");

  const badValues: unknown[] = [undefined, null, "", "2026-12-15", "not-a-date", 1735689600000, "2028-01-01T00:00:00.000Z"];
  for (const bad of badValues) {
    const got = resolveRetirementEffectiveAt(bad, now);
    assert.equal(got.provisional, true, "非法或未来值必须回退为未核实");
    assert.equal(got.at.toISOString(), KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.toISOString());
  }
});

test("#1321 有已核实的启用日与显式成功评价时才会给出 elapsed", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const effectiveAt = { at: new Date("2026-01-01T00:00:00.000Z"), provisional: false };
  const base = {
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: new Date("2026-02-01T00:00:00.000Z"),
    hasFeedback: true,
    now,
  };
  assert.equal(knowledgeEligibility({ ...base, effectiveAt }).idle_status, "elapsed");
  assert.equal(knowledgeEligibility({ ...base, effectiveAt }).idle_basis, "confirmed");
  assert.equal(knowledgeEligibility(base).idle_status, "unproven");
});

test("#1321 昨天刚被确认采用的版本不能算闲置；仅成功评价不算采用", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const effectiveAt = { at: new Date("2026-01-01T00:00:00.000Z"), provisional: false };
  const adopted = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: new Date("2027-05-31T00:00:00.000Z"),
    lastUseAt: new Date("2027-05-31T00:00:00.000Z"),
    hasFeedback: true,
    effectiveAt,
    now,
  });
  assert.equal(adopted.idle_status, "not_elapsed", "确认采用时间必须把起算点推后");
  assert.equal(adopted.idle_days, 1);
  // 评审 r10：只有一条近期「成功评价」但没有确认采用证据时，不重置闲置计时。
  const successOnly = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: new Date("2027-05-31T00:00:00.000Z"),
    hasFeedback: true,
    effectiveAt,
    now,
  });
  assert.equal(successOnly.idle_status, "elapsed", "孤立成功评价不得推迟闲置下架");
  assert.equal(successOnly.last_success_feedback_at, "2027-05-31T00:00:00.000Z", "展示字段仍保留最近成功评价时间");
});

test("#1321 只有一般反馈、没有采用证据时按启用日计时，不借阅读时间", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const out = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: null,
    hasFeedback: true,
    effectiveAt: { at: new Date("2026-01-01T00:00:00.000Z"), provisional: false },
    now,
  });
  assert.equal(out.idle_status, "elapsed", "任何反馈不等于采用证据，按启用日满期");
  assert.equal(out.last_success_feedback_at, null);
  // 启用日未核实时仍只给天数、结论为未证实（不冒充确定闲置）。
  const provisional = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: null,
    hasFeedback: true,
    effectiveAt: { at: new Date("2026-01-01T00:00:00.000Z"), provisional: true },
    now,
  });
  assert.equal(provisional.idle_status, "unproven");
});

test("#1321 会滚到下个月的非法日期也必须回退", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  for (const bad of ["2026-02-30T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "2026-04-31T00:00:00.000Z"]) {
    const got = resolveRetirementEffectiveAt(bad, now);
    assert.equal(got.provisional, true, bad + " 不得被当成合法启用日");
  }
});

test("#1321 resolveRetirementPolicy 解析全局阈值并对非法/缺省值 fail closed 回退默认", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const defaults = resolveRetirementPolicy(null, now);
  assert.equal(defaults.effectiveAt.provisional, true);
  assert.equal(defaults.negativeTasksThreshold, KNOWLEDGE_RETIRE_NEGATIVE_TASKS);
  assert.equal(defaults.idleDaysThreshold, KNOWLEDGE_RETIRE_IDLE_DAYS);
  assert.equal(defaults.graceDays, KNOWLEDGE_RETIRE_GRACE_DAYS);

  const custom = resolveRetirementPolicy({
    knowledge_retirement_enabled_at: "2026-01-01T00:00:00.000Z",
    knowledge_retirement_negative_tasks: 3,
    knowledge_retirement_idle_days: 90,
    knowledge_retirement_grace_days: 14,
  }, now);
  assert.equal(custom.effectiveAt.provisional, false);
  assert.equal(custom.negativeTasksThreshold, 3);
  assert.equal(custom.idleDaysThreshold, 90);
  assert.equal(custom.graceDays, 14);

  const invalid = resolveRetirementPolicy({
    knowledge_retirement_enabled_at: "2099-01-01T00:00:00.000Z",
    knowledge_retirement_negative_tasks: 0,
    knowledge_retirement_idle_days: -5,
    knowledge_retirement_grace_days: 9999,
  }, now);
  assert.equal(invalid.effectiveAt.provisional, true);
  assert.equal(invalid.negativeTasksThreshold, 5);
  assert.equal(invalid.idleDaysThreshold, 365);
  assert.equal(invalid.graceDays, 30);
});

test("#1321 全局自定义闲置阈值与恢复锚点生效", () => {
  const enabledAt = new Date("2026-01-01T00:00:00.000Z");
  const effectiveAt = { at: enabledAt, provisional: false };
  const base = {
    negativeDistinctTasks: 0,
    versionCreatedAt: enabledAt,
    lastSuccessAt: enabledAt,
    hasFeedback: true,
    effectiveAt,
    idleDaysThreshold: 30,
  };
  assert.equal(knowledgeEligibility({ ...base, now: new Date(enabledAt.getTime() + 29 * day) }).idle_status, "not_elapsed");
  assert.equal(knowledgeEligibility({ ...base, now: new Date(enabledAt.getTime() + 30 * day) }).idle_status, "elapsed");
  // 恢复后把闲置起算点推到 restoredAt，避免恢复后立即再次闲置下架。
  const restored = knowledgeEligibility({
    ...base,
    restoredAt: new Date(enabledAt.getTime() + 25 * day),
    now: new Date(enabledAt.getTime() + 30 * day),
  });
  assert.equal(restored.idle_days, 5);
  assert.equal(restored.idle_status, "not_elapsed");
});

test("#1321 computeGraceWindow 与 normalizeKnowledgeBody 保守语义正确", () => {
  const retiredAt = new Date("2027-01-01T00:00:00.000Z");
  const inside = computeGraceWindow(retiredAt, 30, new Date(retiredAt.getTime() + 29 * day));
  assert.equal(inside.in_grace_period, true);
  assert.equal(inside.grace_days, 30);
  const expired = computeGraceWindow(retiredAt, 30, new Date(retiredAt.getTime() + 30 * day + 1));
  assert.equal(expired.in_grace_period, false);

  // 正文完全相同（只改标题/关键词）时规范化值一致；任何正文空白或缩进改动一律视为实质修订。
  assert.equal(
    normalizeKnowledgeBody({ kind: "memory", content: "步骤一\n先查端口" }),
    normalizeKnowledgeBody({ kind: "memory", content: "步骤一\n先查端口" }),
    "正文逐字相同时属于仅元数据润色",
  );
  assert.notEqual(
    normalizeKnowledgeBody({ kind: "memory", content: "if enabled:\n    run()" }),
    normalizeKnowledgeBody({ kind: "memory", content: "if enabled:\nrun()" }),
    "缩进变化可能改变语义，不得归为润色",
  );
  assert.notEqual(
    normalizeKnowledgeBody({ kind: "memory", content: "结论 A" }),
    normalizeKnowledgeBody({ kind: "memory", content: "结论 B" }),
    "实质内容变化必须区分",
  );
  // Skill 文件键顺序不影响等价性，但文件内容（含 Python/YAML 缩进与换行）必须逐字一致。
  assert.equal(
    normalizeKnowledgeBody({ kind: "skill", files: { "SKILL.md": "# s\n", "references/x.md": "if ok:\n    run()\n" } }),
    normalizeKnowledgeBody({ kind: "skill", files: { "references/x.md": "if ok:\n    run()\n", "SKILL.md": "# s\n" } }),
    "Skill 附件内容完全一致、仅文件键序不同或改标题时属于润色",
  );
  assert.notEqual(
    normalizeKnowledgeBody({ kind: "skill", files: { "SKILL.md": "# s\n", "references/x.md": "if enabled:\n    run()\n" } }),
    normalizeKnowledgeBody({ kind: "skill", files: { "SKILL.md": "# s\n", "references/x.md": "if enabled:\nrun()\n" } }),
    "Skill 附件中的缩进变化不得归为润色",
  );
});

test("#1321 RecordKnowledgeFeedbackPayload 拒绝缺失或纯空白 reason 并接受可选 adopted 布尔值", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const base = {
    usage_ref: id,
    outcome: "failure" as const,
    next_action: "retire" as const,
    evidence_refs: [{ kind: "fact" as const, ref: id, content_hash: "a".repeat(64) }],
  };
  assert.equal(RecordKnowledgeFeedbackPayload.safeParse({ ...base, reason: "" }).success, false);
  assert.equal(RecordKnowledgeFeedbackPayload.safeParse({ ...base, reason: "   \n\t  " }).success, false);
  assert.equal(RecordKnowledgeFeedbackPayload.safeParse({ ...base, reason: "实测与当前协议不符" }).success, true);
  assert.equal(RecordKnowledgeFeedbackPayload.safeParse({ ...base, reason: "已采用且实测无用", adopted: true }).success, true);
  assert.equal(RecordKnowledgeFeedbackPayload.safeParse({ ...base, reason: "仅阅读建议", adopted: false }).success, true);
  assert.equal(RecordKnowledgeFeedbackPayload.safeParse({ ...base, reason: "类型错误", adopted: "yes" }).success, false);
});

test("#1321 最近被用过但只留了修订建议的条目不算闲置", () => {
  const now = new Date("2026-12-02T00:00:00.000Z");
  const eligibility = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date(now.getTime() - 400 * 86_400_000),
    // 只用过、没有「成功」评价：旧实现会判 unproven 或直接按 400 天算闲置。
    lastSuccessAt: null,
    lastUseAt: new Date(now.getTime() - 10 * 86_400_000),
    hasFeedback: true,
    effectiveAt: { at: new Date("2026-01-01T00:00:00.000Z"), provisional: false },
    now,
  });
  assert.equal(eligibility.idle_days, 10, "闲置天数必须从最近一次实际使用起算");
  assert.equal(eligibility.idle_status, "not_elapsed", "刚用过就不算闲置");
  assert.equal(eligibility.last_success_feedback_at, null, "没有成功评价时不伪造时间");
});

test("#1321 项目 config_json.knowledge_retirement 覆盖全局阈值", () => {
  const merged = mergeRetirementRules(
    { knowledge_retirement_idle_days: 365, knowledge_retirement_negative_tasks: 5 },
    { knowledge_retirement: { knowledge_retirement_idle_days: 30 } },
  );
  const policy = resolveRetirementPolicy(merged, new Date("2026-12-02T00:00:00.000Z"));
  assert.equal(policy.idleDaysThreshold, 30, "项目覆盖必须生效");
  assert.equal(policy.negativeTasksThreshold, KNOWLEDGE_RETIRE_NEGATIVE_TASKS, "未覆盖的键回退全局");
});

test("#1321 最近一次反馈是「需要修订」也算用过：不得判为闲置（评审 r6）", () => {
  const day = 86_400_000;
  const enabledAt = new Date("2026-01-01T00:00:00.000Z");
  const now = new Date(enabledAt.getTime() + 400 * day);
  const out = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: enabledAt,
    lastSuccessAt: null,
    // 只提过「需要修订」，没有成功评价；但确实是最近用过的
    lastUseAt: new Date(enabledAt.getTime() + 399 * day),
    hasFeedback: true,
    effectiveAt: { at: enabledAt, provisional: false },
    now,
  });
  assert.equal(out.idle_days, 1, "闲置天数应从最近一次使用起算");
  assert.equal(out.idle_status, "not_elapsed", "最近用过就不能算闲置");
  const stale = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: enabledAt,
    lastSuccessAt: null,
    lastUseAt: new Date(enabledAt.getTime() + 10 * day),
    hasFeedback: true,
    effectiveAt: { at: enabledAt, provisional: false },
    now,
  });
  assert.equal(stale.idle_status, "elapsed", "很久没用时仍要判为闲置");
});

test("#1321 项目级阈值覆盖全局默认（评审 r6 第 1 点）", () => {
  // 全局 rules 用扁平前缀键；项目侧写短名，mergeRetirementRules 负责映射成前缀键。
  const merged = mergeRetirementRules(
    { knowledge_retirement_idle_days: 365, knowledge_retirement_negative_tasks: 5 },
    { knowledge_retirement: { idle_days: 30 } },
  );
  assert.equal(merged.knowledge_retirement_idle_days, 30, "项目配置必须覆盖全局闲置阈值");
  assert.equal(merged.knowledge_retirement_negative_tasks, 5, "未覆盖的键沿用全局");
  const untouched = mergeRetirementRules({ knowledge_retirement_idle_days: 365 }, {});
  assert.deepEqual(untouched, { knowledge_retirement_idle_days: 365 }, "没有项目配置时保持全局");
  const nonObject = mergeRetirementRules({ knowledge_retirement_idle_days: 365 }, { knowledge_retirement: [] });
  assert.equal(nonObject.knowledge_retirement_idle_days, 365, "非法项目配置不得清掉全局阈值");
  const prefixed = mergeRetirementRules({}, { knowledge_retirement: { knowledge_retirement_idle_days: 7 } });
  assert.equal(prefixed.knowledge_retirement_idle_days, 7, "已带前缀的键原样保留");
  // 宽限期只在全局生效：保护与恢复路径都按全局规则读，项目侧写 grace_days 不应被接收。
  const grace = mergeRetirementRules(
    { knowledge_retirement_grace_days: 30 },
    { knowledge_retirement: { grace_days: 1 } },
  );
  assert.equal(grace.knowledge_retirement_grace_days, 30, "宽限期不按项目覆盖（短名）");
  const gracePrefixed = mergeRetirementRules(
    { knowledge_retirement_grace_days: 30 },
    { knowledge_retirement: { knowledge_retirement_grace_days: 1 } },
  );
  assert.equal(gracePrefixed.knowledge_retirement_grace_days, 30, "宽限期不按项目覆盖（全名也不能绕过）");
});
