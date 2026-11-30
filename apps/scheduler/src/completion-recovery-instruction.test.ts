import assert from "node:assert/strict";
import test from "node:test";
import { completionRecoveryInstruction } from "./completion-recovery-instruction.js";

const grant = {
  recovery_ref: "11111111-1111-4111-8111-111111111111",
  target_job_id: "22222222-2222-4222-8222-222222222222",
  target_attempt_id: "33333333-3333-4333-8333-333333333333",
  recovery_revision: 2,
  evidence_sha256: "a".repeat(64),
};

test("#1326 冻结授权逐字注入，六个字段都在提示里", () => {
  const text = completionRecoveryInstruction([grant]);
  for (const value of [grant.recovery_ref, grant.target_job_id, grant.target_attempt_id, String(grant.recovery_revision), grant.evidence_sha256]) {
    assert.ok(text.includes(value), "提示必须包含冻结字段：" + value);
  }
  assert.match(text, /"action": "reconcile_effects"/u);
  assert.match(text, /recovery_not_authorized/u, "必须说明普通 intents 会被拒绝");
});

test("#1326 授权缺失或不唯一时不给可提交字段，只要求人工核对", () => {
  for (const refs of [[], [grant, grant], [{ ...grant, evidence_sha256: "" }], [{ ...grant, recovery_revision: 1.5 }], "x", undefined]) {
    const text = completionRecoveryInstruction(refs);
    assert.match(text, /request_human/u, "缺授权时必须要求人工核对");
    assert.ok(!text.includes(grant.recovery_ref), "缺授权时不得回显任何目标标识");
  }
});
