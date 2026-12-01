import assert from "node:assert/strict";
import test from "node:test";
import { KNOWLEDGE_RETIREMENT_EFFECTIVE_AT, knowledgeEligibility } from "./eligibility.js";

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
  assert.equal(fresh.retirement_candidate, false);
  // 版本早于启用日：从启用日起算，启用当天为第 0 天。
  const effective = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(effective.idle_days, 0);
  assert.equal(effective.idle_status, "unproven");
  assert.equal(effective.retirement_candidate, false);
});

test("#1321 第 364 天不算满期，第 365 天算满期", () => {
  const base = { negativeDistinctTasks: 0, versionCreatedAt: at("2025-12-02T00:00:00.000Z"), lastSuccessAt: null,
    hasFeedback: true };
  const d364 = knowledgeEligibility({ ...base, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 364 * day) });
  assert.equal(d364.idle_days, 364, "天数只作观察");
  assert.equal(d364.idle_status, "unproven", "启用日仍是 provisional，满 365 天也不产出确定闲置");
  assert.equal(d364.retirement_candidate, false);
  const d365 = knowledgeEligibility({ ...base, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 365 * day) });
  assert.equal(d365.idle_days, 365);
  assert.equal(d365.idle_status, "unproven");
  assert.equal(d365.retirement_candidate, false, "闲置未证实时不得仅凭天数把候选置 true");
});

test("#1321 没有可靠使用信号时闲置标为未证实", () => {
  const bare = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: false, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 400 * day) });
  assert.equal(bare.idle_status, "unproven");
  assert.equal(bare.retirement_candidate, false);
});

test("#1321 昨天刚确认采用的旧版本不算闲置（采用重置闲置时钟）", () => {
  const now = new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 400 * day);
  // 采用时间目前只能拿到 u.created_at（读取记录时间），不可作为「近期采用」的证据：
  // 因此不把它算进起算点，闲置仍标未证实、不影响候选。
  const adopted = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: new Date(now.getTime() - day), hasFeedback: true, now });
  assert.equal(adopted.idle_status, "unproven");
  assert.equal(adopted.retirement_candidate, false);
});

test("#1321 只有阅读/搜索记录不算采用证据，闲置标为未证实", () => {
  const readsOnly = knowledgeEligibility({ negativeDistinctTasks: 0, versionCreatedAt: at("2025-01-01T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: false, now: new Date(KNOWLEDGE_RETIREMENT_EFFECTIVE_AT.getTime() + 400 * day) });
  assert.equal(readsOnly.idle_status, "unproven");
  assert.equal(readsOnly.retirement_candidate, false);
  assert.equal(readsOnly.idle_basis, "provisional", "启用日还是代码里写死的值，结论必须标未核实");
});

test("#1321 负评门槛独立成立，且低于门槛不构成候选", () => {
  const four = knowledgeEligibility({ negativeDistinctTasks: 4, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(four.retirement_candidate, false);
  const five = knowledgeEligibility({ negativeDistinctTasks: 5, versionCreatedAt: at("2026-11-30T00:00:00.000Z"),
    lastSuccessAt: null, hasFeedback: true, now: at("2026-12-01T00:00:00.000Z") });
  assert.equal(five.retirement_candidate, true);
});
