import assert from "node:assert/strict";
import test from "node:test";
import { completionUnobservedMessage } from "./completion-unobserved-message.js";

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
