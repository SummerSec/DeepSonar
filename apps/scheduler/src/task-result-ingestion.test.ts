import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTaskContract, type ArtifactInput } from "@deepsonar/shared-types";
import type { sql } from "./db.js";
import { prepareTaskResult } from "./task-result-ingestion.js";
import { ControlInputError } from "./control-input.js";
import { controlRuntimeRejection } from "./domains/platform-api/repair.js";
import { assertNoGoalReviewAuthority } from "./task-goal-review-input.js";
import { taskContractDigest } from "./task-outcome-snapshot.js";
import { goalReviewDigest } from "./task-goal-review-source.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const contract = normalizeTaskContract({ schema_version: 1, template_id: "engineering", template_version: 1,
  objective: "Test parser", targets: ["parser"], scope: ["Selected parser cases"], evidence: ["Retained test output"], acceptance: ["Record outcomes"] });
const job = { id: id(1), project_id: id(2), canvas_id: "canvas", status: "running", agent_snapshot_json: { task_contract: contract } };
const proposal = { schema_version: 1, kind: "delivery", task_contract_sha256: taskContractDigest(contract), target: "parser",
  criterion_ids: ["acceptance:0"], method: "Run selected parser cases", observed: "The selected cases produced the retained output", limitations: [], evidence_refs: [id(4)] };
function fixture() {
  const state = { latest: id(3), unsafe: false, forbidden: false };
  const db = (async (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    if (query.includes("FROM job_attempts")) return [{ status: "active", latest_id: state.latest, unsafe_effect: state.unsafe }];
    if (query.includes("FROM canvas_nodes n")) return [{ id: id(4), artifact_id: id(5), revision: 1, body_json: {} }];
    if (query.includes("FROM artifact_evidence")) return [{ id: id(6), uri: `attempts/${id(3)}/proof.txt`, sha256: "a".repeat(64) }];
    if (query.includes("FROM artifacts a JOIN canvas_nodes")) return state.forbidden ? [{ id: id(5) }] : [];
    throw new Error("unexpected query");
  }) as unknown as typeof sql;
  return { db, state };
}
test("task declarations bind their own evidence metadata without asserting satisfaction", async () => {
  const { db } = fixture();
  const value = await prepareTaskResult(db, job, id(3), "event", proposal);
  assert.equal(value.extension.proposal.kind, "delivery");
  assert.equal(value.extension.evidence_bindings[0].fact_id, id(4));
  const { submission_sha256, ...body } = value.extension;
  assert.equal(submission_sha256, goalReviewDigest(body));
  assert.equal("assessment" in value.extension, false);
  assert.deepEqual(await prepareTaskResult(db, job, id(3), "event", proposal), value);
});
test("blocked and not executed remain explicit observations even when effects are unknown", async () => {
  const { db, state } = fixture(); state.unsafe = true;
  for (const kind of ["blocked", "not_executed"]) {
    const result = await prepareTaskResult(db, job, id(3), kind, { ...proposal, kind, evidence_refs: [], limitations: ["Environment unavailable"] });
    assert.equal(result.extension.proposal.kind, kind);
    assert.deepEqual(result.extension.evidence_bindings, []);
  }
  await assert.rejects(prepareTaskResult(db, job, id(3), "negative", { ...proposal, kind: "negative_result" }), /attempt_not_current_or_unsafe/);
});
test("declarations reject wrong scope, stale execution and evaluation-as-evidence", async () => {
  const { db, state } = fixture();
  for (const override of [{ target: "outside" }, { baseline: "invented" }, { criterion_ids: ["acceptance:99"] }, { task_contract_sha256: `sha256:${"b".repeat(64)}` }]) {
    await assert.rejects(prepareTaskResult(db, job, id(3), "event", { ...proposal, ...override }));
  }
  state.latest = id(8);
  await assert.rejects(prepareTaskResult(db, job, id(3), "event", proposal), /attempt_not_current/);
  state.latest = id(3); state.forbidden = true;
  await assert.rejects(prepareTaskResult(db, job, id(3), "event", proposal), /evidence_is_evaluation_or_declaration/);
});
test("task result host namespaces and mixed review identity cannot be forged", () => {
  for (const input of [{ kind: "task.result" }, { artifact_key: "task-result:forged" }, { extensions: { task_result: {} } },
    { task_result: proposal, artifact_key: "user-key" }, { task_result: proposal, goal_review: {} }]) {
    assert.throws(() => assertNoGoalReviewAuthority(input as ArtifactInput));
  }
});

test("无冻结契约时按宿主前置条件拒绝，而不是要求 Agent 改写 payload", async () => {
  const { db } = fixture();
  const withoutContract = { ...job, agent_snapshot_json: {} };
  await assert.rejects(prepareTaskResult(db, withoutContract, id(3), "event", proposal), (error: unknown) => {
    assert.ok(error instanceof ControlInputError);
    assert.equal(error.code, "task_result_contract_missing");
    assert.equal(error.retryable, false, "宿主冻结的契约缺失不是 Agent 可修复的输入错误");
    assert.equal(error.path, "artifact.task_result");
    assert.match(error.message, /普通 Fact 记录本次有界结果/u);
    assert.doesNotMatch(error.message, /expected/u);
    return true;
  });
});

test("存在但无效的冻结契约与正常省略分别拒绝", async () => {
  const { db } = fixture();
  for (const value of [null, {}, { ...contract, schema_version: 99 }]) {
    await assert.rejects(prepareTaskResult(db, { ...job, agent_snapshot_json: { task_contract: value } }, id(3), "event", proposal), (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      assert.equal(error.code, "task_result_contract_invalid");
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message, /没有 task_contract/);
      return true;
    });
  }
});

test("契约未声明 baseline 却提交 baseline 时给出可定位 RepairFeedback，按反馈删除后接受", async () => {
  const { db } = fixture();
  const secretLikeBaseline = "invented-baseline-should-not-echo";
  const badProposal = { ...proposal, baseline: secretLikeBaseline };
  let caught: ControlInputError | undefined;
  await assert.rejects(prepareTaskResult(db, job, id(3), "event", badProposal), (error: unknown) => {
    assert.ok(error instanceof ControlInputError);
    caught = error;
    return true;
  });
  assert.ok(caught);
  assert.equal(caught.code, "invalid_payload");
  assert.equal(caught.retryable, true);
  assert.equal(caught.path, "artifact.task_result.baseline");
  assert.match(caught.message, /task_result_scope_mismatch/);
  assert.match(caught.message, /必须省略 baseline 字段/);
  assert.equal(caught.message.includes(secretLikeBaseline), false, "不得将不可信输入回显到宿主错误中");
  assert.deepEqual(caught.details?.task_result, { code: "task_result_scope_mismatch", field: "baseline" });
  assert.deepEqual(caught.details?.expected, { baseline_required: false, baseline: null });

  const body = controlRuntimeRejection({
    operation: "emit_fact",
    code: caught.code,
    message: caught.message,
    retryable: caught.retryable,
    path: caught.path,
    details: caught.details,
    rawInput: { artifact: { task_result: badProposal } },
    idempotencyKey: id(9),
  });
  assert.equal(body.repair.category, "model_correctable");
  assert.equal(body.repair.path, "artifact.task_result.baseline");
  assert.deepEqual(body.repair.expected, { baseline_required: false, baseline: null });
  assert.deepEqual(body.details?.task_result, { code: "task_result_scope_mismatch", field: "baseline" });

  // 按反馈省略 baseline 后重新提交被接受
  const fixed = await prepareTaskResult(db, job, id(3), "event-fixed", proposal);
  assert.equal(fixed.extension.proposal.baseline, undefined);
});

test("target、已声明 baseline、criterion_ids 与契约摘要不匹配时均返回精确修正字段与期望值", async () => {
  const { db } = fixture();
  const withBaselineContract = normalizeTaskContract({
    ...contract,
    baseline: "commit-abc123",
  });
  const withBaselineDigest = taskContractDigest(withBaselineContract);
  const withBaselineJob = { ...job, agent_snapshot_json: { task_contract: withBaselineContract } };
  const baseValid = { ...proposal, task_contract_sha256: withBaselineDigest, baseline: "commit-abc123" };

  // 1) target 不匹配
  await assert.rejects(
    prepareTaskResult(db, withBaselineJob, id(3), "e1", { ...baseValid, target: "untrusted-outside-target" }),
    (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      assert.equal(error.path, "artifact.task_result.target");
      assert.match(error.message, /parser/);
      assert.equal(error.message.includes("untrusted-outside-target"), false);
      assert.deepEqual(error.details?.task_result, { code: "task_result_scope_mismatch", field: "target" });
      assert.deepEqual(error.details?.expected, { targets: "parser" });
      return true;
    },
  );

  // 2) 契约已声明 baseline 但提案缺失/不匹配
  await assert.rejects(
    prepareTaskResult(db, withBaselineJob, id(3), "e2", { ...proposal, task_contract_sha256: withBaselineDigest }),
    (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      assert.equal(error.path, "artifact.task_result.baseline");
      assert.match(error.message, /commit-abc123/);
      assert.deepEqual(error.details?.task_result, { code: "task_result_scope_mismatch", field: "baseline" });
      assert.deepEqual(error.details?.expected, { baseline_required: true, baseline: "commit-abc123" });
      return true;
    },
  );

  // 3) criterion_ids 含未知 ID
  await assert.rejects(
    prepareTaskResult(db, withBaselineJob, id(3), "e3", { ...baseValid, criterion_ids: ["acceptance:99"] }),
    (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      assert.equal(error.path, "artifact.task_result.criterion_ids");
      assert.match(error.message, /goal_review_criterion_unknown/);
      assert.match(error.message, /acceptance:0/);
      assert.deepEqual(error.details?.task_result, { code: "goal_review_criterion_unknown" });
      return true;
    },
  );

  // 4) task_contract_sha256 不匹配
  await assert.rejects(
    prepareTaskResult(db, withBaselineJob, id(3), "e4", { ...baseValid, task_contract_sha256: `sha256:${"b".repeat(64)}` }),
    (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      assert.equal(error.path, "artifact.task_result.task_contract_sha256");
      assert.match(error.message, /task_result_contract_mismatch/);
      assert.deepEqual(error.details?.task_result, { code: "task_result_contract_mismatch" });
      assert.deepEqual(error.details?.expected, { task_contract_sha256: withBaselineDigest });
      return true;
    },
  );

  // 按反馈修正后成功提交
  const accepted = await prepareTaskResult(db, withBaselineJob, id(3), "e5", baseValid);
  assert.equal(accepted.extension.proposal.baseline, "commit-abc123");
});
