import assert from "node:assert/strict";
import test from "node:test";
import { parseHubDecisionPayload } from "./graph.js";
import { completionRecoveryInstruction } from "./completion-recovery-instruction.js";

const bound = { project_id: "44444444-4444-4444-8444-444444444444", canvas_id: "task-1326" };

const grant = {
  ...bound,
  snapshot_sha256: "b".repeat(64),
  recovery_ref: "11111111-1111-4111-8111-111111111111",
  target_job_id: "22222222-2222-4222-8222-222222222222",
  target_attempt_id: "33333333-3333-4333-8333-333333333333",
  recovery_revision: 2,
  evidence_sha256: "a".repeat(64),
};

function recoveryExample() {
  const prompt = completionRecoveryInstruction([grant], bound);
  const example = /```json\n([\s\S]+?)\n```/u.exec(prompt);
  assert.ok(example?.[1], "提示必须包含可提交的 JSON 示例");
  return { prompt, payload: JSON.parse(example[1]) };
}

test("#1326 宿主提示的完整示例可直接通过真实提交解析器", () => {
  const { prompt, payload } = recoveryExample();
  const decision = parseHubDecisionPayload(payload);
  assert.deepEqual(decision, {
    recovery: {
      recovery_ref: grant.recovery_ref,
      target_job_id: grant.target_job_id,
      target_attempt_id: grant.target_attempt_id,
      expected_recovery_revision: grant.recovery_revision,
      expected_evidence_sha256: grant.evidence_sha256,
      action: "reconcile_effects",
      reason: "请求 Scheduler 用已有宿主证据对账未知效果。",
    },
  });
  for (const secret of [grant.project_id, grant.canvas_id, grant.snapshot_sha256]) {
    assert.ok(!prompt.includes(secret));
  }
  for (const action of ["stop", "release_stale"]) {
    assert.ok(prompt.includes(action));
    const recovery = { ...payload.recovery, action, reason: "按当前恢复状态提出动作。" };
    assert.deepEqual(parseHubDecisionPayload({ recovery }), { recovery });
  }
  assert.match(prompt, /仅收到 recovery_stale 后用原冻结字段提交 release_stale/u);
});

test("#1326 真实提交解析器拒绝旧字段、grant 专属字段及非法提案", () => {
  const { payload: { recovery } } = recoveryExample();
  const { expected_recovery_revision, expected_evidence_sha256, ...withoutExpected } = recovery;
  for (const bad of [
    { recovery: { ...withoutExpected, recovery_revision: expected_recovery_revision, evidence_sha256: expected_evidence_sha256 } },
    { recovery: { ...recovery, project_id: grant.project_id } },
    { recovery: { ...recovery, canvas_id: grant.canvas_id } },
    { recovery: { ...recovery, snapshot_sha256: grant.snapshot_sha256 } },
    { recovery: { ...recovery, reason: undefined } },
    { recovery: { ...recovery, reason: "  " } },
    { recovery: { ...recovery, reason: "x".repeat(501) } },
    { recovery: { ...recovery, action: "unknown" } },
    { recovery, payload_file: "proposal.json" },
  ]) {
    assert.throws(() => parseHubDecisionPayload(bad));
  }
});

function assertHidden(refs: unknown, binding: Parameters<typeof completionRecoveryInstruction>[1]) {
  const prompt = completionRecoveryInstruction(refs, binding);
  assert.match(prompt, /request_human/u);
  assert.doesNotMatch(prompt, /"recovery"\s*:/u);
  for (const identifier of [grant.recovery_ref, grant.target_job_id, grant.target_attempt_id]) {
    assert.ok(!prompt.includes(identifier), "不得回显目标标识");
  }
}

test("#1326 缺失、不唯一、格式非法或跨项目或 Canvas 的 grant 不展示目标", () => {
  for (const refs of [
    undefined, "x", [], [grant, grant],
    [{ ...grant, project_id: undefined }],
    [{ ...grant, canvas_id: undefined }],
    [{ ...grant, snapshot_sha256: undefined }],
    [{ ...grant, recovery_revision: 0 }],
    [{ ...grant, evidence_sha256: "A".repeat(64) }],
    [{ ...grant, target_job_id: "not-a-uuid" }],
    [{ ...grant, project_id: "66666666-6666-4666-8666-666666666666" }],
    [{ ...grant, canvas_id: "another-task" }],
  ]) {
    assertHidden(refs, bound);
  }
});

test("#1326 缺少可信绑定或绑定并非逐字匹配时不展示目标", () => {
  for (const binding of [
    undefined, {}, { project_id: bound.project_id }, { canvas_id: bound.canvas_id },
    { ...bound, project_id: " " }, { ...bound, canvas_id: " " },
    { ...bound, canvas_id: bound.canvas_id + " " },
  ]) {
    assertHidden([grant], binding);
  }
});
