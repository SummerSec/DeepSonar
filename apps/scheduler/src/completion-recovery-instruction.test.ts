import assert from "node:assert/strict";
import test from "node:test";
import { completionRecoveryInstruction } from "./completion-recovery-instruction.js";

const bound = { project_id: "44444444-4444-4444-8444-444444444444", canvas_id: "55555555-5555-4555-8555-555555555555" };

const grant = {
  recovery_ref: "11111111-1111-4111-8111-111111111111",
  target_job_id: "22222222-2222-4222-8222-222222222222",
  target_attempt_id: "33333333-3333-4333-8333-333333333333",
  recovery_revision: 2,
  evidence_sha256: "a".repeat(64),
};

test("#1326 冻结授权逐字注入，六个字段都在提示里", () => {
  const text = completionRecoveryInstruction([grant], bound);
  for (const value of [grant.recovery_ref, grant.target_job_id, grant.target_attempt_id, String(grant.recovery_revision), grant.evidence_sha256]) {
    assert.ok(text.includes(value), "提示必须包含冻结字段：" + value);
  }
  assert.match(text, /"action": "reconcile_effects"/u);
  assert.match(text, /recovery_not_authorized/u, "必须说明普通 intents 会被拒绝");
});

test("#1326 授权缺失或不唯一时不给可提交字段，只要求人工核对", () => {
  for (const refs of [[], [grant, grant], [{ ...grant, evidence_sha256: "" }], [{ ...grant, recovery_revision: 1.5 }], "x", undefined]) {
    const text = completionRecoveryInstruction(refs, bound);
    assert.match(text, /request_human/u, "缺授权时必须要求人工核对");
    assert.ok(!text.includes(grant.recovery_ref), "缺授权时不得回显任何目标标识");
  }
});

test("#1326 跨项目或跨 Canvas 的引用不展示可提交字段", () => {
  const ok = completionRecoveryInstruction([{ ...grant, ...bound }], bound);
  assert.ok(ok.includes(grant.recovery_ref), "同项目同 Canvas 必须展示");
  for (const other of [{ project_id: "66666666-6666-4666-8666-666666666666", canvas_id: bound.canvas_id },
    { project_id: bound.project_id, canvas_id: "77777777-7777-4777-8777-777777777777" }]) {
    const text = completionRecoveryInstruction([{ ...grant, ...other }], bound);
    assert.match(text, /request_human/u, "跨项目/跨 Canvas 必须拒绝展示并请人工核对");
    assert.ok(!text.includes(grant.recovery_ref), "不得回显他处的目标标识");
  }
});

test("#1326 调用方缺少可信绑定时不得展示任何授权引用", () => {
  const full = { ...grant, ...bound };
  for (const binding of [undefined, {}, { project_id: bound.project_id }, { canvas_id: bound.canvas_id },
    { project_id: "  ", canvas_id: bound.canvas_id }]) {
    const text = completionRecoveryInstruction([full], binding as never);
    assert.match(text, /request_human/u, "缺绑定必须要求人工核对：" + JSON.stringify(binding));
    assert.ok(!text.includes(grant.recovery_ref), "缺绑定时不得回显目标标识");
  }
});
