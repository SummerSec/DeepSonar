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
      { status: "failed", state_json: { outcome: { reason: PROVISION_RETRY_REASON } } },
    ]),
    1,
  );
});

test("#1473 失败后的恢复方式：自动重试 / 人工 rerun / 无法证明 / 没人接手", () => {
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1, outcome_json: { reason: "provision_retry" } }, 1),
    "auto_provision_retry",
    "平台自动重试过的 attempt 记成自动恢复",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1, outcome_json: { reason: "sandbox_start_failed" } }, 2, { manualRerunAfter: true }),
    "manual_rerun",
    "这次失败与下一个 Attempt 之间有 job.rerun_current 审计才算人工 rerun",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1, outcome_json: { reason: "sandbox_start_failed" } }, 2, { manualRerunAfter: false }),
    "unknown",
    "同一个 Job 里别处有过人工 rerun 也不能给这次失败算人工：必须按次绑定",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 1, outcome_json: { reason: "sandbox_start_failed" } }, 2),
    "unknown",
    "之后还有 Attempt 但没有人工证据：可能是别的自动重排路径，不能记成人工",
  );
  assert.equal(
    describeAttemptRecovery({ attempt_no: 2, outcome_json: { reason: "egress_port_conflict" } }, 2),
    "none",
    "最后一个 Attempt 失败、之后没人接手",
  );
});
