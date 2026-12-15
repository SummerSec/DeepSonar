import assert from "node:assert/strict";
import test from "node:test";
import { completionUnobservedMessage } from "./completion-unobserved-message.js";
import { createCompletionFailureDiagnostics } from "./completion-failure-diagnostic.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";

test("#1457 有接受回执时措辞指向 commit 未落地，而不是「未观察到提交」", () => {
  const message = completionUnobservedMessage({ jobId: "job-1", attemptId: "attempt-1",
    diagnostic: "persisted", acceptedReceiptEventId: "3f1d2c4b-5a69-4e78-9b01-2c3d4e5f6a7b" });
  assert.match(message, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执/);
  assert.match(message, /但未观察到 done 事件落地/);
  assert.match(message, /receipt_event=3f1d2c4b-5a69-4e78-9b01-2c3d4e5f6a7b/);
  assert.match(message, /不得更换 key 重放或重置额度/);
  assert.doesNotMatch(message, /未观察到已接受的完成提交/);
});

test("#1457 没有回执时保留原措辞，并不得凭空引用回执", () => {
  const message = completionUnobservedMessage({ jobId: "job-2", attemptId: "attempt-2",
    diagnostic: "unavailable", acceptedReceiptEventId: null });
  assert.match(message, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交/);
  assert.match(message, /diagnostic=unavailable/);
  assert.doesNotMatch(message, /receipt_event=/);
  assert.doesNotMatch(message, /但未观察到 done 事件落地/);
});

test("#1498 明确区分未观察到持久回执、已拒绝、已接受未结算与未知兜底四类用户可见状态", () => {
  const unobserved = completionUnobservedMessage({
    jobId: "job-3", attemptId: "attempt-3", diagnostic: "persisted",
    completionState: "no_durable_receipt_observed", acceptedReceiptEventId: null,
  });
  assert.match(unobserved, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交/);
  assert.match(unobserved, /completion_state=no_durable_receipt_observed/);
  assert.match(unobserved, /不等于证明从未尝试提交/);
  assert.doesNotMatch(unobserved, /receipt_event=|已收到完成提交但已拒绝|已接受完成回执/);

  const rejected = completionUnobservedMessage({
    jobId: "job-3", attemptId: "attempt-3", diagnostic: "persisted",
    completionState: "rejected", acceptedReceiptEventId: null,
    rejectedReceiptEventId: "receipt-rej-1", rejectionCode: "invalid_done",
  });
  assert.match(rejected, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 已收到完成提交但已拒绝/);
  assert.match(rejected, /completion_state=rejected/);
  assert.match(rejected, /receipt_event=receipt-rej-1/);
  assert.match(rejected, /rejection_code=invalid_done/);
  assert.match(rejected, /不得更换 key 重放或重置额度/);
  assert.doesNotMatch(rejected, /未观察到已接受的完成提交|已接受完成回执|但未观察到 done 事件落地/);

  const awaiting = completionUnobservedMessage({
    jobId: "job-3", attemptId: "attempt-3", diagnostic: "persisted",
    completionState: "accepted_awaiting_settlement", acceptedReceiptEventId: "receipt-acc-1",
  });
  assert.match(awaiting, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执，但未观察到 done 事件落地/);
  assert.match(awaiting, /completion_state=accepted_awaiting_settlement/);
  assert.match(awaiting, /receipt_event=receipt-acc-1/);
  assert.doesNotMatch(awaiting, /已收到完成提交但已拒绝|未观察到已接受的完成提交/);

  const unknown = completionUnobservedMessage({
    jobId: "job-3", attemptId: "attempt-3", diagnostic: "unavailable",
    completionState: "unknown", acceptedReceiptEventId: null,
  });
  assert.match(unknown, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 未能核验完成回执状态/);
  assert.match(unknown, /completion_state=unknown/);
  assert.match(unknown, /无法证明未提交，也不能推定已接受或成功/);
  assert.doesNotMatch(unknown, /receipt_event=|已收到完成提交但已拒绝|已接受完成回执/);
});

test("#1624 结束前存在宿主控制面拒绝时，AGENT_COMPLETION_UNOBSERVED 必须透传脱敏操作码与收口门阻塞项", async () => {
  const message = completionUnobservedMessage({
    jobId: "job-1624",
    attemptId: "attempt-1624",
    diagnostic: "persisted",
    completionState: "no_durable_receipt_observed",
    acceptedReceiptEventId: null,
    lastHostRejection: {
      operation: "submit_hub_decision",
      code: "invalid_payload",
      gateBlockers: ["unsettled_effect", "active_attempt", "bad;inject"],
    },
  });
  assert.match(message, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交/);
  assert.match(message, /completion_state=no_durable_receipt_observed/);
  assert.match(message, /last_host_rejection=submit_hub_decision:invalid_payload/);
  assert.match(message, /gate_blockers=unsettled_effect,active_attempt/);
  assert.doesNotMatch(message, /bad;inject/);
  assert.match(message, /结束前最后一次宿主拒绝来自 submit_hub_decision（invalid_payload，收口门阻塞：unsettled_effect, active_attempt）/);
  assert.match(message, /不得更换 key 重放或重置额度/);

  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    snapshot: { name: "hub_reason" },
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: "11111111-1111-4111-8111-111111111111" }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 0, findings: 0, facts: 0, unattributed_job_artifacts: 0 }]);
      return Promise.resolve([]);
    }) as never,
  });

  const wrapped = diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Hub complete rejected", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
      category: "model_correctable",
      details: {
        expected: {
          kind: "analysis_complete_gate",
          observed_counts: { unsettled_effect: 1, active_work: 0, unknown_extra: 99 },
        },
      },
    });
  });

  await assert.rejects(
    wrapped({
      jobId: "11111111-1111-4111-8111-111111111111",
      projectId: "33333333-3333-4333-8333-333333333333",
      canvasId: "canvas-1624",
      operationId: "submit_hub_decision",
      input: {},
      eventId: "44444444-4444-4444-8444-444444444444",
      tokenId: "55555555-5555-4555-8555-555555555555",
      idempotencyKey: "66666666-6666-4666-8666-666666666666",
    }),
  );

  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });
  const err = diagnostics.missingCompletionError();
  assert.match(err.message, /last_host_rejection=submit_hub_decision:invalid_payload/);
  assert.match(err.message, /gate_blockers=unsettled_effect/);
  assert.doesNotMatch(err.message, /unknown_extra/);
});

test("#1624 rejected 完成态与后续 mark_job_done 拒绝不得覆盖早先的 analysis_complete_gate 阻塞项（含 plan_unknown_effect）", async () => {
  const rejectedWithGate = completionUnobservedMessage({
    jobId: "job-1624-rej",
    attemptId: "attempt-1624-rej",
    diagnostic: "persisted",
    completionState: "rejected",
    acceptedReceiptEventId: null,
    rejectedReceiptEventId: "receipt-rej-1624",
    rejectionCode: "hub_decision_required",
    lastHostRejection: {
      operation: "submit_hub_decision",
      code: "invalid_payload",
      gateBlockers: ["unsettled_effect", "plan_unknown_effect"],
    },
  });
  assert.match(rejectedWithGate, /completion_state=rejected/);
  assert.match(rejectedWithGate, /rejection_code=hub_decision_required/);
  assert.match(rejectedWithGate, /last_host_rejection=submit_hub_decision:invalid_payload/);
  assert.match(rejectedWithGate, /gate_blockers=unsettled_effect,plan_unknown_effect/);

  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    snapshot: { name: "hub_reason" },
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: "11111111-1111-4111-8111-111111111111" }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 0, findings: 0, facts: 0, unattributed_job_artifacts: 0 }]);
      return Promise.resolve([]);
    }) as never,
  });

  const wrappedGate = diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Hub complete rejected", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
      category: "model_correctable",
      details: {
        expected: {
          kind: "analysis_complete_gate",
          observed_counts: { unsettled_effect: 1, plan_unknown_effect: 1 },
        },
      },
    });
  });
  const wrappedDone = diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Done rejected", {
      statusCode: 409,
      errorCode: "hub_decision_required",
      retryable: false,
      category: "model_correctable",
    });
  });

  const baseCtx = {
    jobId: "11111111-1111-4111-8111-111111111111",
    projectId: "33333333-3333-4333-8333-333333333333",
    canvasId: "canvas-1624",
    input: {},
    eventId: "44444444-4444-4444-8444-444444444444",
    tokenId: "55555555-5555-4555-8555-555555555555",
    idempotencyKey: "66666666-6666-4666-8666-666666666666",
  };
  await assert.rejects(wrappedGate({ ...baseCtx, operationId: "submit_hub_decision" }));
  await assert.rejects(wrappedDone({ ...baseCtx, operationId: "mark_job_done" }));
  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });
  const err = diagnostics.missingCompletionError();
  assert.match(err.message, /last_host_rejection=submit_hub_decision:invalid_payload/);
  assert.match(err.message, /gate_blockers=unsettled_effect,plan_unknown_effect/);
});
