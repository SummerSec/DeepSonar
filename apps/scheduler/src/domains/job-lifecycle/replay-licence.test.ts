import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  REPLAY_KEEPS_CANVAS,
  REPLAY_RESETS_BUDGET,
  decideReplay,
  replayRuleFor,
} from "./replay-licence.js";

test("#1181 已声明的类型只接续一次", () => {
  assert.equal(replayRuleFor("explore"), "once");
  assert.deepEqual(
    decideReplay({ type: "explore", oldExecutionExited: true, alreadyResumed: false, unknownExternalEffect: false }),
    { action: "resume_once", reason: decideReplay({ type: "explore", oldExecutionExited: true, alreadyResumed: false, unknownExternalEffect: false }).reason },
  );
  assert.equal(
    decideReplay({ type: "explore", oldExecutionExited: true, alreadyResumed: false, unknownExternalEffect: false }).action,
    "resume_once",
  );
});

test("#1181 第二次恢复许可被拒，转人工", () => {
  const verdict = decideReplay({ type: "explore", oldExecutionExited: true, alreadyResumed: true, unknownExternalEffect: false });
  assert.equal(verdict.action, "needs_human");
  assert.match(verdict.reason, /已接续过一次/u);
});

test("#1181 无法确认旧执行退出时不得重跑", () => {
  const verdict = decideReplay({ type: "analyze", oldExecutionExited: false, alreadyResumed: false, unknownExternalEffect: false });
  assert.equal(verdict.action, "needs_human");
  assert.match(verdict.reason, /无法确认旧执行已退出/u);
});

test("#1181 未知外部效果不得重跑", () => {
  const verdict = decideReplay({ type: "review", oldExecutionExited: true, alreadyResumed: false, unknownExternalEffect: true });
  assert.equal(verdict.action, "needs_human");
  assert.match(verdict.reason, /未知外部效果/u);
});

test("#1181 未声明重放规则的类型一律拒绝", () => {
  for (const type of ["report", "hub_reason", "verify_finding", "code", "constructor", "__proto__", "toString", "", " explore"]) {
    assert.equal(replayRuleFor(type), "never", `${type} 必须 fail closed`);
    assert.equal(
      decideReplay({ type, oldExecutionExited: true, alreadyResumed: false, unknownExternalEffect: false }).action,
      "needs_human",
    );
  }
});

test("#1181 重放保留原画布且不重置预算与截止时间", () => {
  assert.equal(REPLAY_KEEPS_CANVAS, true);
  assert.equal(REPLAY_RESETS_BUDGET, false);
  const verdict = decideReplay({ type: "explore", oldExecutionExited: true, alreadyResumed: false, unknownExternalEffect: false });
  assert.equal(verdict.action, "resume_once");
  assert.match(verdict.reason, /保留原画布/u);
  assert.match(verdict.reason, /不重置预算与截止时间/u);
});

test("#1181 自动恢复不清空截止时间，人工重跑照旧", () => {
  const source = readFileSync(new URL("../job-control/rerun.ts", import.meta.url), "utf8");
  assert.match(source, /if \(!options\?\.preserveDeadline\) await tx`UPDATE jobs SET execution_deadline_at=NULL/u);
});

test("malformed replay type fails closed", () => {
  for (const type of [null, undefined, {}, []]) {
    assert.equal(replayRuleFor(type as unknown as string), "never");
  }
});
