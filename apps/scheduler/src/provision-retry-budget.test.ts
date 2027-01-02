import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_AUTOMATIC_PROVISION_RETRIES,
  countConsumedProvisionRetries,
  planAutomaticProvisionRetry,
  PROVISION_RETRY_REASON, describeAttemptRecovery,
} from "./provision-retry-budget.js";

test("provision retry budget is one and ignores attempt_no", () => {
  assert.equal(MAX_AUTOMATIC_PROVISION_RETRIES, 1);
  assert.deepEqual(planAutomaticProvisionRetry(0), { retry: true, nextRetryCount: 1 });
  assert.deepEqual(planAutomaticProvisionRetry(1), { retry: false, nextRetryCount: 1 });
  assert.deepEqual(planAutomaticProvisionRetry(2), { retry: false, nextRetryCount: 2 });
});

test("40P01 / rerun-current attempts do not consume the sidecar retry budget", () => {
  const afterDeadlock = countConsumedProvisionRetries([
    { status: "failed", outcome_json: { reason: "exception" } },
    { status: "active", outcome_json: {} },
  ]);
  assert.equal(afterDeadlock, 0);
  assert.equal(planAutomaticProvisionRetry(afterDeadlock).retry, true);
});

test("a prior provision_retry consumes the budget even on attempt 2+", () => {
  const consumed = countConsumedProvisionRetries([
    { status: "failed", outcome_json: { reason: PROVISION_RETRY_REASON, retry_scheduled: true } },
    { status: "active", outcome_json: {} },
  ]);
  assert.equal(consumed, 1);
  assert.equal(planAutomaticProvisionRetry(consumed).retry, false);
});

test("active attempts and non-provision outcomes are not counted", () => {
  assert.equal(
    countConsumedProvisionRetries([
      { status: "active", outcome_json: { reason: PROVISION_RETRY_REASON } },
      { status: "failed", outcome_json: { reason: "reaper_timeout" } },
      { status: "failed", outcome_json: { reason: "provision_admission_deferred", retry_scheduled: true } },
      { status: "failed", outcome_json: { reason: "pi_stream_truncated", retry_scheduled: true } },
      { status: "failed", state_json: { outcome: { reason: PROVISION_RETRY_REASON } } },
    ]),
    1,
  );
});

test("#1473 按执行证据区分自动重试、人工重跑、未确认来源和未记录后继", () => {
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1 }, 2, { automatic: "auto_provision_retry", manualRerunAfter: true }),
    "auto_provision_retry",
    "有自动重试证据的执行不归为人工恢复",
  );
  assert.equal(describeAttemptRecovery({ attempt_no: 1 }, 2, { automatic: "auto_retry" }), "auto_retry");
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1 }, 1, { automatic: "auto_retry" }), "none",
    "未观察到后继时，不能仅凭调度记录断言发生重试",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1 }, 2, { manualRerunAfter: true }),
    "manual_rerun",
    "人工 rerun 需要能关联到本次失败 Attempt 的证据",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1 }, 2, { manualRerunAfter: false }),
    "unknown",
    "同一个 Job 里别处有过人工 rerun 也不能给这次失败算人工：必须按次绑定",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1 }, 2),
    "unknown",
    "之后还有 Attempt 但没有人工证据：可能是别的自动重排路径，不能记成人工",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 2 }, 2),
    "none",
    "最后一次执行失败，尚未记录后续执行",
  );
});
