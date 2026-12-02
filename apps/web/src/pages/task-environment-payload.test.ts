import assert from "node:assert/strict";
import test from "node:test";
import { taskEnvironmentPayload } from "./task-environment-payload.js";

test("#1320 任务页提交的目标环境：留空不声明，填写才带字段", () => {
  assert.deepEqual(taskEnvironmentPayload("", ""), {}, "两者都留空不得产生空 environment 对象");
  assert.deepEqual(taskEnvironmentPayload("   ", "  "), {}, "只有空白等同留空");
  assert.deepEqual(taskEnvironmentPayload(" openharmony ", ""), { environment: { software: "openharmony" } },
    "只填软件时只带 software");
  assert.deepEqual(taskEnvironmentPayload("", " 16.0 "), { environment: { version: "16.0" } },
    "只填版本时只带 version");
  assert.deepEqual(taskEnvironmentPayload("openharmony", " 2.0 "),
    { environment: { software: "openharmony", version: "2.0" } }, "两者都填时原样提交并裁剪空白");
});
