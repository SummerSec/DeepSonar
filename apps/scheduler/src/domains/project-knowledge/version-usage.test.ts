import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_VERSION_USAGE, UNAVAILABLE_VERSION_USAGE, versionUsageFromRows,
} from "./version-usage.js";

test("#1321 版本使用统计：计数收敛、采纳不超过阅读、非法 id 丢弃", () => {
  const usage = versionUsageFromRows([
    { version_id: "v-1", reads: 4, adoptions: 2, hits: 7 },
    { version_id: "v-2", reads: "3", adoptions: "9", hits: "5" },
    { version_id: "v-3", reads: -5, adoptions: 1, hits: -1 },
    { version_id: "v-4", reads: 2.9, adoptions: 0 },
    { version_id: "", reads: 1, adoptions: 1 },
    { version_id: null, reads: 1, adoptions: 1 },
  ]);
  assert.deepEqual(usage.get("v-1"), { available: true, reads: 4, adoptions: 2, hits: 7 });
  assert.deepEqual(usage.get("v-2"), { available: true, reads: 3, adoptions: 3, hits: 5 }, "采纳数不得超过阅读数；命中与阅读分列");
  assert.deepEqual(usage.get("v-3"), { available: true, reads: 0, adoptions: 0, hits: 0 }, "负数不得变成计数");
  assert.deepEqual(usage.get("v-4"), { available: true, reads: 2, adoptions: 0, hits: 0 }, "小数向下取整；缺 hits 视为 0");
  assert.equal(usage.has(""), false);
  assert.equal(usage.size, 4);
});

test("#1321 真实零次与统计不可用必须可区分", () => {
  assert.deepEqual(EMPTY_VERSION_USAGE, { available: true, reads: 0, adoptions: 0, hits: 0 }, "零次使用是已知的 0");
  assert.deepEqual(UNAVAILABLE_VERSION_USAGE, { available: false, reads: null, adoptions: null, hits: null }, "统计失败不得报成 0");
  assert.equal(versionUsageFromRows([]).size, 0);
});
