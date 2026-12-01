import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyProjectEnvironment, normalizeEnvironment, sameEnvironment } from "./target-environment-merge.js";

test("#1320 全部来源逐字段一致才可继承", () => {
  const env = { software: "openharmony", version: "2.0" };
  assert.deepEqual(sameEnvironment([env, { ...env }, { version: " 2.0 ", software: "openharmony" }]), env);
});

test("#1320 来源矛盾或缺失时一律不继承", () => {
  assert.equal(sameEnvironment([{ software: "openharmony", version: "2.0" }, { software: "openharmony", version: "1.0" }]), null);
  assert.equal(sameEnvironment([{ software: "openharmony", version: "2.0" }, null]), null, "有一个来源没有环境就不继承");
  assert.equal(sameEnvironment([]), null);
  assert.equal(sameEnvironment([{}]), null, "空对象不算声明");
});

test("#1320 有值但不是字符串的字段必须拒绝整条记录", () => {
  assert.equal(normalizeEnvironment({ software: 16 }), null, "非字符串已被写过，不能静默丢弃");
  assert.equal(sameEnvironment([{ software: "openharmony", version: 2 }]), null);
  assert.equal(sameEnvironment([{ software: "openharmony", version: "2.0" }, { software: "openharmony", version: 2 }]), null,
    "一条非法记录不能被当成与另一条一致");
});

test("#1320 字段值含分隔符时不得拼串比较", () => {
  // 若实现拼成 `${software}|${version}`，这两条会得到同一个键 ('a|b' + 'c' 与 'a' + 'b|c')。
  const left = { software: "a|b", version: "c" };
  const right = { software: "a", version: "b|c" };
  assert.equal(sameEnvironment([left, right]), null, "字段拆分不同就不是同一个环境");
  assert.deepEqual(sameEnvironment([left, { ...left }]), left);
});

test("#1320 项目默认环境三态：已配置 / 未配置", () => {
  assert.deepEqual(classifyProjectEnvironment({ software: "openharmony", version: "2.0" }),
    { state: "configured", value: { software: "openharmony", version: "2.0" } });
  assert.deepEqual(classifyProjectEnvironment(undefined), { state: "absent" });
  assert.deepEqual(classifyProjectEnvironment(null), { state: "absent" });
  assert.deepEqual(classifyProjectEnvironment({}), { state: "absent" });
  assert.deepEqual(classifyProjectEnvironment({ software: 16 }), { state: "absent" },
    "形状非法按未配置处理，不当作已配置");
});
