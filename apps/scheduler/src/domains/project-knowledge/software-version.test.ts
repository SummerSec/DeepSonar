import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateApplicability } from "./software-version.js";

test("#1219 没有声明适用范围的条目对所有环境适用", () => {
  assert.equal(evaluateApplicability(["巡检"], { software: "openharmony", version: "16.0" }), "applicable");
  assert.equal(evaluateApplicability(undefined, {}), "applicable");
});

test("#1219 带软件标识的声明只在软件与版本都一致时适用", () => {
  const keywords = ["巡检", "sw:openharmony:16.0"];
  assert.equal(evaluateApplicability(keywords, { software: "openharmony", version: "16.0" }), "applicable");
  assert.equal(evaluateApplicability(keywords, { software: "openharmony", version: "15.0" }), "inapplicable");
  // 同一项目里两个都叫 16.0 的软件必须能区分开。
  assert.equal(evaluateApplicability(keywords, { software: "android", version: "16.0" }), "inapplicable");
});

test("#1219 有版本约束但上下文未知时是 applicability=unknown，不冒充适用", () => {
  assert.equal(evaluateApplicability(["sw:openharmony:16.0"], {}), "unknown");
  assert.equal(evaluateApplicability(["sw:openharmony:16.0"], { software: "openharmony" }), "unknown");
});

test("#1219 历史写法 sw:<version> 只约束版本，但仍需软件上下文才算命中", () => {
  assert.equal(evaluateApplicability(["sw:16.0"], { software: "android", version: "16.0" }), "applicable");
  assert.equal(evaluateApplicability(["sw:16.0"], { software: "android", version: "15.0" }), "inapplicable");
  // 评审反例：只有版本、没有软件标识时不能当通配——Android 16 与 OpenHarmony 16
  // 都会命中，等于什么都没区分。
  assert.equal(evaluateApplicability(["sw:16.0"], { version: "16.0" }), "unknown");
});

test("#1219 只变模型不改变适用性（模型不在匹配键里）", () => {
  assert.equal(evaluateApplicability(["sw:openharmony:16.0"], { software: "openharmony", version: "16.0" }), "applicable");
});

test("#1219 已知目标软件不同即不适用，不必等版本上下文", () => {
  // 评审反例：目标是 OpenHarmony（缺版本），Android 专用知识仍出现。
  assert.equal(evaluateApplicability(["sw:android:16.0"], { software: "openharmony" }), "inapplicable");
  assert.equal(evaluateApplicability(["sw:android:16.0"], { software: "openharmony", version: "16.0" }), "inapplicable");
  // 历史写法只约束版本：软件不明时仍是未知，而不是不适用。
  assert.equal(evaluateApplicability(["sw:16.0"], { software: "openharmony" }), "unknown");
});

test("#1219 创建期冻结的目标环境只接受字符串键，非法结构返回 null", async () => {
  const { readFrozenEnvironment } = await import("../../snapshot-environment.js");
  assert.deepEqual(readFrozenEnvironment({ software: "openharmony", version: "16.0" }),
    { software: "openharmony", version: "16.0" });
  assert.deepEqual(readFrozenEnvironment({ software: " 16 " }), { software: "16" });
  assert.equal(readFrozenEnvironment({ software: 16 }), null);
  assert.equal(readFrozenEnvironment({}), null);
  assert.equal(readFrozenEnvironment("openharmony"), null);
});

test("#1219 普通任务创建路径确实冻结目标环境", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  // 两个主要创建入口都必须调用冻结，否则任务拿不到可信目标版本（评审 r4）。
  for (const path of ["../../core.ts", "../project-task/routes.ts"]) {
    assert.match(read(path), /freezeSnapshotEnvironment\(/u, `${path} 必须冻结目标环境`);
  }
});

test("#1219 声明写错不等于没有声明：按未知处理，不当通用知识", () => {
  // 空声明与缺段声明都是「写错」，与「完全没有声明」必须区分开。
  assert.equal(evaluateApplicability(["sw:"], { software: "openharmony", version: "16.0" }), "unknown");
  assert.equal(evaluateApplicability(["sw::16.0"], { software: "openharmony", version: "16.0" }), "unknown");
  assert.equal(evaluateApplicability(["SW:"], { software: "openharmony", version: "16.0" }), "unknown");
  // 真正没有声明仍是通用；大写但合法的声明按规范形式判定。
  assert.equal(evaluateApplicability([], { software: "openharmony", version: "16.0" }), "applicable");
  assert.equal(evaluateApplicability(["SW:openharmony:16.0"], { software: "openharmony", version: "16.0" }), "applicable");
  assert.equal(evaluateApplicability(["SW:openharmony:15.0"], { software: "openharmony", version: "16.0" }), "inapplicable");
});
