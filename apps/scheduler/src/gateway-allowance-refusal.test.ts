import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWANCE_REFUSAL_GROUPS,
  ALLOWANCE_SLOW_STAGE_SECONDS,
  allowanceRefusalGroup,
  warnSlowAllowanceStage,
} from "./gateway-allowance-refusal.js";

test("#1338 allowance 拒绝按家族分组，不对具体码做枚举", () => {
  assert.deepEqual(ALLOWANCE_REFUSAL_GROUPS, ["job", "repair", "gateway", "other"]);
  assert.equal(allowanceRefusalGroup("JOB_REQUEST_EXHAUSTED"), "job");
  assert.equal(allowanceRefusalGroup("JOB_TOKEN_EXHAUSTED"), "job");
  assert.equal(allowanceRefusalGroup("REPAIR_TOKEN_EXHAUSTED"), "repair");
  assert.equal(allowanceRefusalGroup("REPAIR_DEADLINE_EXHAUSTED"), "repair");
  assert.equal(allowanceRefusalGroup("GATEWAY_REQUEST_BUDGET_HISTORY_MISSING"), "gateway");
  assert.equal(allowanceRefusalGroup("credential_inactive"), "other");
});

test("#1338 非字符串或空码一律归入 other，标签里不出现任意文本", () => {
  assert.equal(allowanceRefusalGroup(undefined), "other");
  assert.equal(allowanceRefusalGroup(null), "other");
  assert.equal(allowanceRefusalGroup(7), "other");
  assert.equal(allowanceRefusalGroup(""), "other");
  assert.equal(allowanceRefusalGroup("Bearer sk-secret"), "other");
});

test("#1997 allowance 慢阶段日志仅在达到阈值时输出脱敏字段", context => {
  const warn = context.mock.method(console, "warn", () => {});
  warnSlowAllowanceStage("lookup", ALLOWANCE_SLOW_STAGE_SECONDS - 0.01);
  assert.equal(warn.mock.callCount(), 0);
  warnSlowAllowanceStage("lookup", ALLOWANCE_SLOW_STAGE_SECONDS);
  warnSlowAllowanceStage("budget", 2.3456);
  assert.equal(warn.mock.callCount(), 2);
  assert.deepEqual(warn.mock.calls[0]?.arguments, [
    "[gateway] slow allowance stage",
    { route: "/gateway/_allowance", stage: "lookup", duration_ms: Math.round(ALLOWANCE_SLOW_STAGE_SECONDS * 1000) },
  ]);
  assert.deepEqual(warn.mock.calls[1]?.arguments, [
    "[gateway] slow allowance stage",
    { route: "/gateway/_allowance", stage: "budget", duration_ms: 2346 },
  ]);
});
