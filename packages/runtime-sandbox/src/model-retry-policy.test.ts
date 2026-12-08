import assert from "node:assert/strict";
import test from "node:test";
import { PI_MAIN_REQUEST_BUDGET_SOURCE } from "./pi-main-request-budget.js";
import { readModelRetryPolicy, retriesForAttempts, modelRetryDelayMs, MODEL_RETRY_DEFAULT_ATTEMPTS, MODEL_RETRY_MAX_DELAY_MS } from "./model-retry-policy.js";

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
test("#1476 生成的扩展源码自带同一份重试读取逻辑", () => {
  // 模板里必须字面包含实现（不能用函数源码插值，否则镜像与编译产物字节不一致）。
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS"), "扩展源码要读同一个环境变量");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("MODEL_RETRY_DEFAULT_ATTEMPTS = 30"), "默认值必须写死成 30");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("retries < maxAttempts"), "重试循环按配置次数走");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("MODEL_RETRY_MAX_DELAY_MS = 60_000"), "退避上限也要写进扩展源码");
  assert.ok(PI_MAIN_REQUEST_BUDGET_SOURCE.includes("modelRetryDelayMs(retries)"), "重试循环必须走封顶后的间隔");
  assert.ok(!PI_MAIN_REQUEST_BUDGET_SOURCE.includes("readModelRetryPolicy.toString"), "不得再用源码插值");
});

test("#1476 退避间隔指数增长但有单次上限", () => {
  assert.equal(modelRetryDelayMs(0), 100);
  assert.equal(modelRetryDelayMs(5), 3_200);
  assert.equal(modelRetryDelayMs(9), 51_200);
  assert.equal(modelRetryDelayMs(10), 60_000, "第 10 次重试就该到上限");
  assert.equal(modelRetryDelayMs(25), MODEL_RETRY_MAX_DELAY_MS, "不封顶时第 25 次要等几天");
  assert.equal(modelRetryDelayMs(-3), 100);
  assert.equal(modelRetryDelayMs(Number.NaN), 100);
});
