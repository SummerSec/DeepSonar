import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeEnvironment, sameEnvironment } from "./target-environment-merge.js";

test("#1320 全部来源一致才可继承", () => {
  const env = { software: "openharmony", version: "2.0" };
  assert.deepEqual(sameEnvironment([env, { ...env }, { version: " 2.0 ", software: "openharmony" }]), env);
});

test("#1320 来源矛盾或缺失时一律不继承", () => {
  assert.equal(sameEnvironment([{ software: "openharmony", version: "2.0" }, { software: "openharmony", version: "1.0" }]), null);
  assert.equal(sameEnvironment([{ software: "openharmony", version: "2.0" }, null]), null, "有一个来源没有环境就不继承");
  assert.equal(sameEnvironment([]), null);
  assert.equal(sameEnvironment([{}]), null, "空对象不算声明");
  assert.equal(sameEnvironment([{ software: 16 }]), null, "非字符串字段不合法");
  assert.deepEqual(sameEnvironment([{ version: "2.0" }, { version: "2.0" }]), normalizeEnvironment({ version: "2.0" }));
});
