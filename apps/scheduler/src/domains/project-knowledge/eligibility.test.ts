import assert from "node:assert/strict";
import test from "node:test";
import { KNOWLEDGE_RETIREMENT_EFFECTIVE_AT, knowledgeEligibility, resolveRetirementEffectiveAt } from "./eligibility.js";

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
  assert.equal(d364.idle_status, "unproven", "只有阅读、没有确认采用时只给天数，不给满期结论");
  const d365 = knowledgeEligibility({ ...base, now: new Date(enabledAt.getTime() + 365 * day) });
  assert.equal(d365.idle_days, 365);
  assert.equal(d365.idle_status, "unproven", "没有成功评价证据时，满 365 天也不得判为确定闲置");
  // 反向对照：一次显式成功评价会把时钟推到评价时间，之后重新计时。
  const recent = knowledgeEligibility({
    ...base, lastSuccessAt: new Date(enabledAt.getTime() + 360 * day),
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

test("#1321 建议下架计数如实透传，本片不产出候选结论", () => {
  const four = knowledgeEligibility({ negativeDistinctTasks: 4, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  const five = knowledgeEligibility({ negativeDistinctTasks: 5, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(four.negative_distinct_tasks, 4);
  assert.equal(five.negative_distinct_tasks, 5);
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

test("#1321 昨天刚被显式成功使用的版本不能算闲置", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const effectiveAt = { at: new Date("2026-01-01T00:00:00.000Z"), provisional: false };
  const out = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: new Date("2027-05-31T00:00:00.000Z"),
    hasFeedback: true,
    effectiveAt,
    now,
  });
  assert.equal(out.idle_status, "not_elapsed", "成功使用时间必须把起算点推后");
  assert.equal(out.idle_days, 1);
});

test("#1321 只有一般反馈、没有显式成功评价时保持未证实", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  const out = knowledgeEligibility({
    negativeDistinctTasks: 0,
    versionCreatedAt: new Date("2026-01-02T00:00:00.000Z"),
    lastSuccessAt: null,
    hasFeedback: true,
    effectiveAt: { at: new Date("2026-01-01T00:00:00.000Z"), provisional: false },
    now,
  });
  assert.equal(out.idle_status, "unproven", "任何反馈不等于采用证据");
});

test("#1321 会滚到下个月的非法日期也必须回退", () => {
  const now = new Date("2027-06-01T00:00:00.000Z");
  for (const bad of ["2026-02-30T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "2026-04-31T00:00:00.000Z"]) {
    const got = resolveRetirementEffectiveAt(bad, now);
    assert.equal(got.provisional, true, bad + " 不得被当成合法启用日");
  }
});
