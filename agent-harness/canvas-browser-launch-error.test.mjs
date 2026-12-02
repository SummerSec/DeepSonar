import assert from "node:assert/strict";
import test from "node:test";

import { DEVTOOLS_WAIT_TIMEOUT_MS, browserStartFailure, devToolsFailureMessage } from "./test-canvas-browser.mjs";

const LIMIT = 600;

test("提前退出：只保留限额尾部，不夹带全量输出", () => {
  const noise = "x".repeat(5000) + "TAIL-MARK";
  const message = devToolsFailureMessage("Browser exited early (code=1, signal=-)", noise);
  assert.ok(message.startsWith("Browser exited early (code=1, signal=-) | browser output tail: "));
  assert.ok(message.includes("TAIL-MARK"), "尾部必须保留最后一段");
  assert.ok(message.length <= "Browser exited early (code=1, signal=-) | browser output tail: ".length + LIMIT);
  assert.ok(!message.includes("x".repeat(LIMIT + 1)), "不得带全量输出");
});

test("等待超时：同一出口同样限长", () => {
  const reason = "Timed out after 30000ms waiting for DevTools listening port (last=null)";
  const message = devToolsFailureMessage(reason, "y".repeat(1200));
  assert.match(message, /\| browser output tail: y+$/u);
  assert.ok(message.includes(reason), "原因原样保留");
  assert.ok(message.length <= reason.length + " | browser output tail: ".length + LIMIT);
});

test("浏览器没有任何输出时明确写成 <empty>", () => {
  assert.equal(
    devToolsFailureMessage("Timed out after 30000ms waiting for DevTools listening port (last=null)", ""),
    "Timed out after 30000ms waiting for DevTools listening port (last=null) | browser output tail: <empty>",
  );
  assert.equal(devToolsFailureMessage("reason", "   \n\t "), "reason | browser output tail: <empty>");
});

test("短输出整体保留并去空白", () => {
  assert.equal(devToolsFailureMessage("reason", "  boom  \n"), "reason | browser output tail: boom");
});

test("被信号终止也算提前退出：exitCode 为 null 时不能等满超时", () => {
  assert.equal(browserStartFailure(null, "SIGKILL"), "Browser exited early (code=-, signal=SIGKILL)");
  assert.equal(browserStartFailure(null, "SIGTERM"), "Browser exited early (code=-, signal=SIGTERM)");
});

test("退出码出现即提前退出", () => {
  assert.equal(browserStartFailure(1, null), "Browser exited early (code=1, signal=-)");
  assert.equal(browserStartFailure(0, null), "Browser exited early (code=0, signal=-)");
});

test("仍在运行时不判定为提前退出", () => {
  assert.equal(browserStartFailure(null, null), null);
});

test("启动等待上限 30s，超时文案带限长尾部", () => {
  assert.equal(DEVTOOLS_WAIT_TIMEOUT_MS, 30000);
  const message = devToolsFailureMessage(
    `Timed out after ${DEVTOOLS_WAIT_TIMEOUT_MS}ms waiting for DevTools listening port (last=null)`,
    "",
  );
  assert.match(message, /Timed out after 30000ms waiting for DevTools listening port \(last=null\) \| browser output tail: <empty>$/u);
});
