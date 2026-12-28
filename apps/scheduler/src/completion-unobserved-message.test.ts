import assert from "node:assert/strict";
import test from "node:test";
import { completionUnobservedMessage, platformCompletionBlockedMessage } from "./completion-unobserved-message.js";
import { createCompletionFailureDiagnostics } from "./completion-failure-diagnostic.js";
import { completionInputDigest, completionReceiptId } from "./domains/event-ingestion/completion-receipt.js";
import { completionRecoveryIdentity } from "./domains/job-attempt/recovery.js";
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

test("#1624 结束前存在分析收口门拒绝时，诊断持久保留并透传脱敏操作码与白名单收口门阻塞项", async () => {
  const message = completionUnobservedMessage({
    jobId: "job-1624",
    attemptId: "attempt-1624",
    diagnostic: "persisted",
    completionState: "no_durable_receipt_observed",
    acceptedReceiptEventId: null,
    analysisGateRejection: {
      operation: "submit_hub_decision",
      code: "invalid_payload",
      gateBlockers: ["unsettled_effect", "active_attempt", "bad;inject"],
      sequence: 1,
    },
  });
  assert.match(message, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交/);
  assert.match(message, /completion_state=no_durable_receipt_observed/);
  assert.match(message, /analysis_gate_rejection=submit_hub_decision:invalid_payload/);
  assert.match(message, /gate_blockers=unsettled_effect,active_attempt/);
  assert.doesNotMatch(message, /bad;inject/);
  assert.doesNotMatch(message, /结束前最后一次宿主拒绝/);
  assert.match(message, /会话曾触发分析收口门阻塞（submit_hub_decision:invalid_payload，收口门阻塞：unsettled_effect, active_attempt）/);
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
  assert.equal(persisted.length, 1);
  const gateRecord = persisted[0].analysis_gate_rejection as Record<string, unknown>;
  assert.equal(gateRecord.operation, "submit_hub_decision");
  assert.equal(gateRecord.code, "invalid_payload");
  assert.deepEqual(gateRecord.gateBlockers, ["unsettled_effect"]);
  assert.equal(gateRecord.sequence, 1);
  assert.equal(typeof gateRecord.observed_at, "string");
  const err = diagnostics.missingCompletionError();
  assert.match(err.message, /analysis_gate_rejection=submit_hub_decision:invalid_payload/);
  assert.match(err.message, /gate_blockers=unsettled_effect/);
  assert.doesNotMatch(err.message, /unknown_extra|结束前最后一次宿主拒绝/);
});

test("#1624 / #1751 后续核心工具拒绝按真实顺序写入 last_host_rejection，同时独立保留早先的 analysis_complete_gate 阻塞项（含 plan_unknown_effect）", async () => {
  const rejectedWithGate = completionUnobservedMessage({
    jobId: "job-1624-rej",
    attemptId: "attempt-1624-rej",
    diagnostic: "persisted",
    completionState: "rejected",
    acceptedReceiptEventId: null,
    rejectedReceiptEventId: "receipt-rej-1624",
    rejectionCode: "hub_decision_required",
    analysisGateRejection: {
      operation: "submit_hub_decision",
      code: "invalid_payload",
      gateBlockers: ["unsettled_effect", "plan_unknown_effect"],
      sequence: 1,
    },
    lastHostRejection: {
      operation: "mark_job_done",
      code: "hub_decision_required",
      sequence: 2,
    },
  });
  assert.match(rejectedWithGate, /completion_state=rejected/);
  assert.match(rejectedWithGate, /rejection_code=hub_decision_required/);
  assert.match(rejectedWithGate, /analysis_gate_rejection=submit_hub_decision:invalid_payload/);
  assert.match(rejectedWithGate, /gate_blockers=unsettled_effect,plan_unknown_effect/);
  assert.match(rejectedWithGate, /last_tool_handler_rejection=mark_job_done:hub_decision_required/);
  assert.match(rejectedWithGate, /最近一次工具 handler 拒绝（非完成回执主因）来自 mark_job_done（hub_decision_required）/);
  assert.doesNotMatch(rejectedWithGate, /结束前最后一次宿主拒绝/);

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

  // 持久化断言：last_host_rejection 必须按真实顺序为 seq=2 的 mark_job_done，而 analysis_gate_rejection 独立保留 seq=1 的阻塞项。
  const saved = persisted[0]!;
  const lastHost = saved.last_host_rejection as Record<string, unknown>;
  const analysisGate = saved.analysis_gate_rejection as Record<string, unknown>;
  assert.equal(lastHost.operation, "mark_job_done");
  assert.equal(lastHost.code, "hub_decision_required");
  assert.equal(lastHost.sequence, 2);
  assert.equal(typeof lastHost.observed_at, "string");
  assert.equal(analysisGate.operation, "submit_hub_decision");
  assert.equal(analysisGate.code, "invalid_payload");
  assert.deepEqual(analysisGate.gateBlockers, ["unsettled_effect", "plan_unknown_effect"]);
  assert.equal(analysisGate.sequence, 1);

  const err = diagnostics.missingCompletionError();
  assert.match(err.message, /analysis_gate_rejection=submit_hub_decision:invalid_payload/);
  assert.match(err.message, /gate_blockers=unsettled_effect,plan_unknown_effect/);
  assert.match(err.message, /last_tool_handler_rejection=mark_job_done:hub_decision_required/);
  assert.doesNotMatch(err.message, /结束前最后一次宿主拒绝/);
});

test("#1751 可选收尾工具（知识建议）拒绝仅写入独立辅助字段，不覆盖核心工具拒绝，也不混入完成失败诊断文案", async () => {
  const jobId = "11111111-1111-4111-8111-111111111751";
  const attemptId = "22222222-2222-4222-8222-222222221751";
  const receiptKey = "33333333-3333-4333-8333-333333331751";
  const snapshot = { name: "hub_reason" };
  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId,
    attemptId,
    snapshot,
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: jobId }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 1, findings: 1, facts: 2, unattributed_job_artifacts: 0 }]);
      if (text.includes("operation'='mark_job_done'")) {
        return Promise.resolve([{
          event_id: completionReceiptId(jobId, receiptKey),
          payload_json: {
            v: 1,
            operation: "mark_job_done",
            idempotency_key: receiptKey,
            proposal_revision: 0,
            attempt_id: attemptId,
            snapshot_digest: completionInputDigest(snapshot),
            status: "rejected",
            result: { statusCode: 409, body: { accepted: false, error_code: "invalid_done" } },
          },
        }]);
      }
      return Promise.resolve([]);
    }) as never,
  });

  const baseCtx = {
    jobId,
    projectId: "44444444-4444-4444-8444-444444441751",
    canvasId: "canvas-1751",
    input: {},
    eventId: "55555555-5555-4555-8555-555555551751",
    tokenId: "66666666-6666-4666-8666-666666661751",
    idempotencyKey: "77777777-7777-4777-8777-777777771751",
  };

  // seq=1：分析收口门拒绝
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Hub complete rejected", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
      category: "model_correctable",
      details: { expected: { kind: "analysis_complete_gate", observed_counts: { unsettled_effect: 1 } } },
    });
  })({ ...baseCtx, operationId: "submit_hub_decision" }));

  // seq=2：可选知识建议拒绝（与完成门无因果关系）
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Knowledge scope denied", {
      statusCode: 409,
      errorCode: "KNOWLEDGE_SCOPE_DENIED",
      retryable: false,
    });
  })({ ...baseCtx, operationId: "submit_task_knowledge_suggestion" }));

  // seq=3：更新的核心工具 handler 拒绝
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Fact schema rejected", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
    });
  })({ ...baseCtx, operationId: "emit_fact" }));

  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });

  // 持久化断言：三类拒绝严格分离，顺序准确。
  const saved = persisted[0]!;
  assert.equal((saved.analysis_gate_rejection as Record<string, unknown>).operation, "submit_hub_decision");
  assert.equal((saved.analysis_gate_rejection as Record<string, unknown>).sequence, 1);
  assert.equal((saved.optional_tool_rejection as Record<string, unknown>).operation, "submit_task_knowledge_suggestion");
  assert.equal((saved.optional_tool_rejection as Record<string, unknown>).code, "KNOWLEDGE_SCOPE_DENIED");
  assert.equal((saved.optional_tool_rejection as Record<string, unknown>).sequence, 2);
  assert.equal((saved.last_host_rejection as Record<string, unknown>).operation, "emit_fact");
  assert.equal((saved.last_host_rejection as Record<string, unknown>).code, "invalid_payload");
  assert.equal((saved.last_host_rejection as Record<string, unknown>).sequence, 3);

  // 文案断言：主因为已核验回执 invalid_done，分列历史收口门与最新核心工具拒绝，不含可选知识建议拒绝或“结束前最后一次宿主拒绝”。
  const err = diagnostics.missingCompletionError();
  assert.equal((err as Error & { code?: string }).code, "AGENT_COMPLETION_UNOBSERVED");
  assert.match(err.message, /completion_state=rejected/);
  assert.match(err.message, /rejection_code=invalid_done/);
  assert.match(err.message, /analysis_gate_rejection=submit_hub_decision:invalid_payload gate_blockers=unsettled_effect/);
  assert.match(err.message, /last_tool_handler_rejection=emit_fact:invalid_payload/);
  assert.doesNotMatch(err.message, /submit_task_knowledge_suggestion|KNOWLEDGE_SCOPE_DENIED|结束前最后一次宿主拒绝/);

  // 防御性纯函数断言：直接将可选工具拒绝传入 completionUnobservedMessage 也不会混入展示文案。
  const direct = completionUnobservedMessage({
    jobId,
    attemptId,
    diagnostic: "persisted",
    completionState: "no_durable_receipt_observed",
    acceptedReceiptEventId: null,
    lastHostRejection: { operation: "submit_task_knowledge_suggestion", code: "KNOWLEDGE_SCOPE_DENIED" },
  });
  assert.doesNotMatch(direct, /submit_task_knowledge_suggestion|KNOWLEDGE_SCOPE_DENIED/);
});

test("#1749 / #1751 COMPLETION_EFFECT_UNKNOWN + 先前知识建议/收口门拒绝必须归因为平台阻塞与受治理恢复，不报 AGENT_COMPLETION_UNOBSERVED 且不含知识建议拒绝", async () => {
  const jobId = "11111111-1111-4111-8111-111111111749";
  const attemptId = "22222222-2222-4222-8222-222222221749";
  const receiptKey = "33333333-3333-4333-8333-333333331749";
  const effectRef = "44444444-4444-4444-8444-444444441749";
  const snapshot = { name: "audit" };
  const snapshotDigest = completionInputDigest(snapshot);
  const recoveryRef = completionRecoveryIdentity(jobId, attemptId);
  const receiptEventId = completionReceiptId(jobId, receiptKey);

  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId,
    attemptId,
    snapshot,
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: jobId }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 3, findings: 2, facts: 4, unattributed_job_artifacts: 0 }]);
      if (text.includes("operation'='mark_job_done'")) {
        return Promise.resolve([{
          event_id: receiptEventId,
          payload_json: {
            v: 1,
            operation: "mark_job_done",
            idempotency_key: receiptKey,
            proposal_revision: 0,
            attempt_id: attemptId,
            snapshot_digest: snapshotDigest,
            status: "rejected",
            recovery_ref: recoveryRef,
            result: { statusCode: 409, body: { accepted: false, error_code: "COMPLETION_EFFECT_UNKNOWN" } },
          },
        }]);
      }
      if (text.includes("subtype'='completion_recovery'")) {
        return Promise.resolve([{
          job_seq: 9,
          payload_json: {
            v: 1,
            authority: "scheduler",
            subtype: "completion_recovery",
            kind: "state",
            recovery_ref: recoveryRef,
            target_job_id: jobId,
            target_attempt_id: attemptId,
            project_id: "55555555-5555-4555-8555-555555551749",
            canvas_id: "canvas-1749",
            snapshot_sha256: snapshotDigest,
            recovery_revision: 9,
            evidence_sha256: "a".repeat(64),
            status: "needed",
            code: "COMPLETION_EFFECT_UNKNOWN",
            receipt_ref: receiptEventId,
            first_observed_at: "2026-12-22T09:00:00.000Z",
            deadline: "2026-12-22T10:00:00.000Z",
            wake_limit: 3,
            wakes_used: 0,
            blocking: { unknown: 1, pending: 0 },
            effects: [{ effect_ref: effectRef, effect_kind: "gateway_model_request", status: "unknown" }],
            truncated: false,
            remaining: 0,
            private_secret: "must-never-leak",
          },
        }]);
      }
      return Promise.resolve([]);
    }) as never,
  });

  const baseCtx = {
    jobId,
    projectId: "55555555-5555-4555-8555-555555551749",
    canvasId: "canvas-1749",
    input: {},
    eventId: "66666666-6666-4666-8666-666666661749",
    tokenId: "77777777-7777-4777-8777-777777771749",
    idempotencyKey: "88888888-8888-4888-8888-888888881749",
  };

  // 先有一次无关的可选知识建议拒绝
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Knowledge scope denied", {
      statusCode: 409,
      errorCode: "KNOWLEDGE_SCOPE_DENIED",
      retryable: false,
    });
  })({ ...baseCtx, operationId: "submit_task_knowledge_suggestion" }));

  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });

  // 持久化诊断断言
  assert.equal(persisted.length, 1);
  const saved = persisted[0]!;
  assert.equal(saved.completion_state, "rejected");
  assert.equal(saved.next_action, "wait_for_governed_completion_recovery");
  assert.equal(saved.last_host_rejection, null);
  assert.equal((saved.optional_tool_rejection as Record<string, unknown>).operation, "submit_task_knowledge_suggestion");
  assert.equal((saved.optional_tool_rejection as Record<string, unknown>).code, "KNOWLEDGE_SCOPE_DENIED");
  assert.equal((saved.optional_tool_rejection as Record<string, unknown>).sequence, 1);
  const savedRecovery = saved.completion_recovery as Record<string, unknown>;
  assert.equal(savedRecovery.recovery_ref, recoveryRef);
  assert.equal(savedRecovery.status, "needed");
  assert.deepEqual(savedRecovery.effects, [{ effect_kind: "gateway_model_request", status: "unknown" }]);
  assert.doesNotMatch(JSON.stringify(saved), /must-never-leak/);

  // 平台阻塞移交信号断言
  const blocker = diagnostics.platformCompletionBlocker();
  assert.ok(blocker);
  assert.equal(blocker.recoveryRef, recoveryRef);
  assert.equal(blocker.status, "needed");
  assert.equal(blocker.code, "COMPLETION_EFFECT_UNKNOWN");

  // 错误对象与显示文案断言：明确归因为平台阻塞，绝不报 AGENT_COMPLETION_UNOBSERVED，绝不含知识建议拒绝。
  const err = diagnostics.missingCompletionError();
  assert.equal((err as Error & { code?: string }).code, "PLATFORM_COMPLETION_BLOCKED");
  assert.match(err.message, /^PLATFORM_COMPLETION_BLOCKED: Scheduler 因平台未决外部效果拒绝完成提交/);
  assert.match(err.message, /非 Agent 完成缺失/);
  assert.match(err.message, new RegExp(`receipt_event=${receiptEventId}`));
  assert.match(err.message, /rejection_code=COMPLETION_EFFECT_UNKNOWN/);
  assert.match(err.message, new RegExp(`recovery_ref=${recoveryRef}`));
  assert.match(err.message, /recovery_status=needed/);
  assert.match(err.message, /blocking=unknown:1,pending:0/);
  assert.match(err.message, /effects=gateway_model_request:unknown/);
  assert.match(err.message, /新执行代际/);
  assert.match(err.message, /不得更换 key 重放未知效果/);
  assert.doesNotMatch(err.message, /AGENT_COMPLETION_UNOBSERVED|submit_task_knowledge_suggestion|KNOWLEDGE_SCOPE_DENIED|结束前最后一次宿主拒绝|must-never-leak/);

  // 纯函数直接调用 REPAIR_USAGE_UNKNOWN 同样归类为平台阻塞且剥离无关知识建议拒绝。
  const usageBlocked = completionUnobservedMessage({
    jobId,
    attemptId,
    diagnostic: "persisted",
    completionState: "rejected",
    acceptedReceiptEventId: null,
    rejectedReceiptEventId: receiptEventId,
    rejectionCode: "REPAIR_USAGE_UNKNOWN",
    lastHostRejection: { operation: "submit_task_knowledge_suggestion", code: "KNOWLEDGE_SCOPE_DENIED" },
    completionRecovery: {
      recoveryRef,
      status: "needed",
      code: "REPAIR_USAGE_UNKNOWN",
      blocking: { unknown: 1, pending: 0 },
      effects: [{ effectKind: "gateway_model_request", status: "unknown" }],
    },
  });
  assert.equal(usageBlocked, platformCompletionBlockedMessage({
    jobId,
    attemptId,
    diagnostic: "persisted",
    completionState: "rejected",
    acceptedReceiptEventId: null,
    rejectedReceiptEventId: receiptEventId,
    rejectionCode: "REPAIR_USAGE_UNKNOWN",
    completionRecovery: {
      recoveryRef,
      status: "needed",
      code: "REPAIR_USAGE_UNKNOWN",
      blocking: { unknown: 1, pending: 0 },
      effects: [{ effectKind: "gateway_model_request", status: "unknown" }],
    },
  }));
  assert.match(usageBlocked, /^PLATFORM_COMPLETION_BLOCKED:/);
  assert.doesNotMatch(usageBlocked, /AGENT_COMPLETION_UNOBSERVED|KNOWLEDGE_SCOPE_DENIED/);
});

test("#1938 连续 submit_hub_decision HANDLER_FAILED 不被后续 submit_plan 覆盖，且不再误报 AGENT_COMPLETION_UNOBSERVED", async () => {
  const jobId = "b6b71698-c8a6-45e7-b468-b8cfcafde03e";
  const attemptId = "7f7f4be7-5cef-4e9b-98e0-54abed27c3df";
  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId,
    attemptId,
    snapshot: { name: "hub_reason" },
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: jobId }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 0, findings: 1, facts: 2, unattributed_job_artifacts: 0 }]);
      return Promise.resolve([]);
    }) as never,
  });

  const baseCtx = {
    jobId,
    projectId: "33333333-3333-4333-8333-333333331938",
    canvasId: "f0ffaeac-7b79-44a3-a1c6-391aed6321bc",
    input: {},
    eventId: "44444444-4444-4444-8444-444444441938",
    tokenId: "55555555-5555-4555-8555-555555551938",
    idempotencyKey: "66666666-6666-4666-8666-666666661938",
  };

  // 4 次 submit_hub_decision 未分类异常
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(diagnostics.wrapControlHandler(async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'id')");
    })({ ...baseCtx, operationId: "submit_hub_decision" }));
  }
  // 后续 1 次 submit_plan 异常不得覆盖 submit_hub_decision 主因
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new RangeError("plan validation boom");
  })({ ...baseCtx, operationId: "submit_plan" }));

  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });
  assert.equal(persisted.length, 1);
  const saved = persisted[0]!;
  assert.equal(saved.failure_classification, "platform_handler_failed");
  assert.equal(saved.next_action, "inspect_platform_handler_failure_and_reconcile");
  assert.equal((saved.last_host_rejection as Record<string, unknown>).operation, "submit_hub_decision");
  assert.equal((saved.last_host_rejection as Record<string, unknown>).code, "HANDLER_FAILED");
  const primary = saved.platform_handler_failure as Record<string, unknown>;
  assert.equal(primary.operation, "submit_hub_decision");
  assert.equal(primary.code, "HANDLER_FAILED");
  assert.equal(primary.repair_category, "unknown_external_effect");
  assert.equal(primary.count, 4);
  assert.equal(primary.error_name, "TypeError");

  const err = diagnostics.missingCompletionError();
  assert.equal((err as Error & { code?: string }).code, "PLATFORM_HANDLER_FAILED");
  assert.match(err.message, /^PLATFORM_HANDLER_FAILED:/);
  assert.match(err.message, /platform_handler_failure=submit_hub_decision:HANDLER_FAILED category=unknown_external_effect count=4 error_name=TypeError/);
  assert.match(err.message, /related_handler_failures=submit_plan:HANDLER_FAILED\(1\)/);
  assert.doesNotMatch(err.message, /AGENT_COMPLETION_UNOBSERVED|UNCLASSIFIED/);

  // 通过 pure function 检查存在已接受回执时不会错误覆盖为 PLATFORM_HANDLER_FAILED
  const acceptedMsg = completionUnobservedMessage({
    jobId,
    attemptId,
    diagnostic: "persisted",
    completionState: "accepted_awaiting_settlement",
    acceptedReceiptEventId: "88888888-8888-4888-8888-888888881938",
    platformHandlerFailure: {
      operation: "submit_hub_decision",
      code: "HANDLER_FAILED",
      repairCategory: "unknown_external_effect",
      count: 2,
    },
  });
  assert.match(acceptedMsg, /^AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执/);

  // 通过 dispatcher 分类确认返回稳定 reason（不依赖数据库）
  assert.equal(err.message.startsWith("PLATFORM_HANDLER_FAILED:"), true);
});

test("#1946 先 mark_job_done 422 invalid_done 后连续 submit_hub_decision HANDLER_FAILED + submit_plan 500 仍归类为 PLATFORM_HANDLER_FAILED", async () => {
  const jobId = "9c3a2913-210f-411e-a424-8acc49a60147";
  const attemptId = "7f7f4be7-5cef-4e9b-98e0-54abed27c3df";
  const rejectedKey = "11111111-1111-4111-8111-111111111946";
  const snapshot = { name: "hub_reason" };
  const snapshotDigest = completionInputDigest(snapshot);
  const receiptEventId = completionReceiptId(jobId, rejectedKey);
  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId,
    attemptId,
    snapshot,
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: jobId }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 0, findings: 0, facts: 1, unattributed_job_artifacts: 0 }]);
      if (text.includes("type='control_receipt'") && text.includes("mark_job_done")) {
        return Promise.resolve([{
          event_id: receiptEventId,
          created_at: new Date("2026-12-28T07:38:29.000Z"),
          payload_json: {
            v: 1,
            operation: "mark_job_done",
            idempotency_key: rejectedKey,
            proposal_revision: 0,
            attempt_id: attemptId,
            snapshot_digest: snapshotDigest,
            status: "rejected",
            result: { statusCode: 422, body: { accepted: false, error_code: "invalid_done" } },
          },
        }]);
      }
      return Promise.resolve([]);
    }) as never,
  });

  const baseCtx = {
    jobId,
    projectId: "33333333-3333-4333-8333-333333331946",
    canvasId: "f0ffaeac-7b79-44a3-a1c6-391aed6321bc",
    input: {},
    eventId: "44444444-4444-4444-8444-444444441946",
    tokenId: "55555555-5555-4555-8555-555555551946",
    idempotencyKey: "66666666-6666-4666-8666-666666661946",
  };

  // 07:37:11 submit_hub_decision 500
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new TypeError("first decision boom");
  })({ ...baseCtx, operationId: "submit_hub_decision" }));

  // 07:38:29 mark_job_done 422 invalid_done
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "done rejected", {
      statusCode: 422,
      errorCode: "invalid_done",
      retryable: true,
    });
  })({ ...baseCtx, operationId: "mark_job_done" }));

  // 07:38:39 / 07:39:01 / 07:40:34 submit_hub_decision 500 x3
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(diagnostics.wrapControlHandler(async () => {
      throw new TypeError("decision boom after invalid_done");
    })({ ...baseCtx, operationId: "submit_hub_decision" }));
  }

  // 07:41:44 submit_plan 500
  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new RangeError("plan boom");
  })({ ...baseCtx, operationId: "submit_plan" }));

  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]!.failure_classification, "platform_handler_failed");
  assert.equal(persisted[0]!.next_action, "inspect_platform_handler_failure_and_reconcile");
  const primary = persisted[0]!.platform_handler_failure as Record<string, unknown>;
  assert.equal(primary.operation, "submit_hub_decision");
  assert.equal(primary.count, 4);

  const err = diagnostics.missingCompletionError();
  assert.equal((err as Error & { code?: string }).code, "PLATFORM_HANDLER_FAILED");
  assert.match(err.message, /^PLATFORM_HANDLER_FAILED:/);
  assert.match(err.message, /platform_handler_failure=submit_hub_decision:HANDLER_FAILED category=unknown_external_effect count=4 error_name=TypeError/);
  assert.match(err.message, /related_handler_failures=submit_plan:HANDLER_FAILED\(1\)/);
  assert.match(err.message, new RegExp(`prior_completion_receipt=${receiptEventId}`));
  assert.match(err.message, /prior_completion_rejection=invalid_done/);
  assert.doesNotMatch(err.message, /AGENT_COMPLETION_UNOBSERVED|submit_plan:UNCLASSIFIED/);
});

test("#1946 反向守卫：先 HANDLER_FAILED 后 mark_job_done 业务拒绝且无后续关键 500 时保持 AGENT_COMPLETION_UNOBSERVED", async () => {
  const jobId = "9c3a2913-210f-411e-a424-8acc49a60148";
  const attemptId = "7f7f4be7-5cef-4e9b-98e0-54abed27c3df";
  const rejectedKey = "22222222-2222-4222-8222-222222221946";
  const snapshot = { name: "hub_reason" };
  const snapshotDigest = completionInputDigest(snapshot);
  const receiptEventId = completionReceiptId(jobId, rejectedKey);
  const persisted: Record<string, unknown>[] = [];
  const diagnostics = createCompletionFailureDiagnostics({
    jobId,
    attemptId,
    snapshot,
    writer: {
      appendNormalized: async (entry) => {
        persisted.push(entry);
        return persisted.length;
      },
    },
    database: ((strings: TemplateStringsArray) => {
      const text = strings.join(" ");
      if (text.includes("FROM jobs j JOIN job_attempts a")) return Promise.resolve([{ id: jobId }]);
      if (text.includes("FROM artifacts a JOIN events")) return Promise.resolve([{ artifacts: 0, findings: 0, facts: 1, unattributed_job_artifacts: 0 }]);
      if (text.includes("type='control_receipt'") && text.includes("mark_job_done")) {
        return Promise.resolve([{
          event_id: receiptEventId,
          created_at: new Date("2026-12-28T07:38:29.000Z"),
          payload_json: {
            v: 1,
            operation: "mark_job_done",
            idempotency_key: rejectedKey,
            proposal_revision: 0,
            attempt_id: attemptId,
            snapshot_digest: snapshotDigest,
            status: "rejected",
            result: { statusCode: 422, body: { accepted: false, error_code: "invalid_done" } },
          },
        }]);
      }
      return Promise.resolve([]);
    }) as never,
  });

  const baseCtx = {
    jobId,
    projectId: "33333333-3333-4333-8333-333333331946",
    canvasId: "f0ffaeac-7b79-44a3-a1c6-391aed6321bc",
    input: {},
    eventId: "44444444-4444-4444-8444-444444441946",
    tokenId: "55555555-5555-4555-8555-555555551946",
    idempotencyKey: "66666666-6666-4666-8666-666666661946",
  };

  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new TypeError("earlier boom");
  })({ ...baseCtx, operationId: "submit_hub_decision" }));

  await assert.rejects(diagnostics.wrapControlHandler(async () => {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "done rejected", {
      statusCode: 422,
      errorCode: "invalid_done",
      retryable: true,
    });
  })({ ...baseCtx, operationId: "mark_job_done" }));

  await diagnostics.capture({ phase: "completion_missing", host_done_observed: false });
  assert.equal(persisted[0]!.failure_classification, undefined);
  const err = diagnostics.missingCompletionError();
  assert.equal((err as Error & { code?: string }).code, "AGENT_COMPLETION_UNOBSERVED");
  assert.match(err.message, /completion_state=rejected/);
  assert.match(err.message, /rejection_code=invalid_done/);
});
