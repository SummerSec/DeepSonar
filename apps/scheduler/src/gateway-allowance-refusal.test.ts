import assert from "node:assert/strict";
import test from "node:test";

import { ALLOWANCE_REFUSAL_GROUPS, allowanceRefusalGroup } from "./gateway-allowance-refusal.js";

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
