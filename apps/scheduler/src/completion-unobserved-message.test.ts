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
