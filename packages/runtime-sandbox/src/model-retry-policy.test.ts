import assert from "node:assert/strict";
import test from "node:test";
import { readModelRetryPolicy, retriesForAttempts, MODEL_RETRY_DEFAULT_ATTEMPTS } from "./model-retry-policy.js";

test("#1476 未配置时默认 30 次尝试", () => {
  const warnings: string[] = [];
  const policy = readModelRetryPolicy({}, (message) => warnings.push(message));
  assert.equal(policy.maxAttempts, MODEL_RETRY_DEFAULT_ATTEMPTS);
  assert.equal(policy.maxAttempts, 30);
  assert.equal(policy.invalid, false);
  assert.deepEqual(warnings, []);
});

test("#1476 合法值直接生效，0 表示只发一次请求", () => {
  assert.equal(readModelRetryPolicy({ DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "5" }).maxAttempts, 5);
  assert.equal(readModelRetryPolicy({ DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: " 7 " }).maxAttempts, 7);
  assert.equal(readModelRetryPolicy({ DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "0" }).maxAttempts, 0);
  assert.equal(readModelRetryPolicy({ DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: "100" }).maxAttempts, 100);
});

test("#1476 非法值按默认处理，并记一次可观测告警", () => {
  for (const raw of ["-1", "1.5", "abc", "", "  ", "101", "1e9"]) {
    const warnings: string[] = [];
    const policy = readModelRetryPolicy({ DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS: raw }, (message) => warnings.push(message));
    assert.equal(policy.maxAttempts, MODEL_RETRY_DEFAULT_ATTEMPTS, `raw=${JSON.stringify(raw)}`);
    if (raw.trim() === "") {
      assert.deepEqual(warnings, [], "空串等同未配置，不告警");
      continue;
    }
    assert.equal(warnings.length, 1, `raw=${JSON.stringify(raw)} 必须告警一次`);
    assert.match(warnings[0]!, /DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS/u);
    assert.equal(policy.invalid, true);
  }
});

test("#1476 DSH 的 maxRetries 不含第一次", () => {
  assert.equal(retriesForAttempts(30), 29);
  assert.equal(retriesForAttempts(1), 0);
  assert.equal(retriesForAttempts(0), 0);
});