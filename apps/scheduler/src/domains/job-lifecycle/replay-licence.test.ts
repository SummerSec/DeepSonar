import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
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

test("malformed replay type fails closed", () => {
  for (const type of [null, undefined, {}, []]) {
    assert.equal(replayRuleFor(type as unknown as string), "never");
  }
});

// #1181 评审：生产执行类型不能因为 job_attempts.replay_policy 默认 never 而被永久门禁拒绝。
test("#1181 Attempt 创建期写入重放策略，声明类型才是 safe", async () => {
  const { replayPolicyForJobType } = await import("../job-attempt/replay-policy.js");
  assert.equal(replayPolicyForJobType("explore"), "safe");
  assert.equal(replayPolicyForJobType("analyze"), "safe");
  assert.equal(replayPolicyForJobType("review"), "safe");
  for (const other of ["report", "hub_reason", "verify_finding", "code", "", undefined, 42]) {
    assert.equal(replayPolicyForJobType(other), "never", `非声明类型必须 fail closed：${String(other)}`);
  }
  // 判定与持久化同源：createAttempt 必须真的写入该列，否则默认 never 仍然挡住真实 Job。
  const source = readFileSync(new URL("../job-attempt/application.ts", import.meta.url), "utf8");
  assert.match(source, /replay_policy: replayPolicyForJobType\(/u, "createAttempt 必须显式写入 replay_policy");
  assert.match(source, /SELECT id, type FROM jobs/u, "createAttempt 需要读取 Job 类型才能定策");
});
