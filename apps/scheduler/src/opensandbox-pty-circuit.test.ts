import assert from "node:assert/strict";
import test from "node:test";
import {
  OPENSANDBOX_PTY_CIRCUIT_OPEN,
  PTY_CIRCUIT_COOLDOWN_MS,
  PTY_CIRCUIT_FAILURES_TO_TRIP,
  PTY_CIRCUIT_WINDOW_MS,
  isOpenSandboxPtyTransportFailure,
  notePtyTransportFailure,
  ptyCircuitAllowsClaim,
  ptyCircuitStatus,
  resetPtyCircuitForTests,
} from "./opensandbox-pty-circuit.js";

test("#1339 只有 PTY 传输类错误进入熔断", () => {
  assert.equal(isOpenSandboxPtyTransportFailure("OPENSANDBOX_PTY_TRANSPORT_ERROR: reset"), true);
  assert.equal(isOpenSandboxPtyTransportFailure("OPENSANDBOX_PTY_TERMINATION"), true);
  assert.equal(isOpenSandboxPtyTransportFailure("OPENSANDBOX_CREATE_SERVER_ERROR"), false);
  assert.equal(isOpenSandboxPtyTransportFailure("Sandbox health check timed out"), false);
});

test("#1339 窗口内达到阈值即熔断，冷却后自动恢复", () => {
  resetPtyCircuitForTests();
  const t0 = 1_000_000;
  assert.equal(ptyCircuitAllowsClaim(t0), true, "初始应放行");
  for (let i = 0; i < PTY_CIRCUIT_FAILURES_TO_TRIP - 1; i += 1) {
    notePtyTransportFailure(t0 + i);
    assert.equal(ptyCircuitAllowsClaim(t0 + i), true, "未达阈值前仍放行");
  }
  notePtyTransportFailure(t0 + 10);
  assert.equal(ptyCircuitAllowsClaim(t0 + 10), false, `${OPENSANDBOX_PTY_CIRCUIT_OPEN}: 达到阈值必须暂停领取`);
  assert.equal(ptyCircuitStatus(t0 + 10).state, "open");
  // 冷却到期自动闭合，窗口计数清零。
  const after = t0 + 10 + PTY_CIRCUIT_COOLDOWN_MS + 1;
  assert.equal(ptyCircuitAllowsClaim(after), true, "冷却后应恢复");
  assert.equal(ptyCircuitStatus(after).failures, 0, "恢复后窗口计数必须清零");
});

test("#1339 窗口外的旧失败不累加", () => {
  resetPtyCircuitForTests();
  const t0 = 2_000_000;
  for (let i = 0; i < PTY_CIRCUIT_FAILURES_TO_TRIP; i += 1) {
    notePtyTransportFailure(t0);
  }
  assert.equal(ptyCircuitAllowsClaim(t0), false);
  // 越过冷却并越过窗口之后，旧计数既不放行也不残留。
  const later = t0 + PTY_CIRCUIT_COOLDOWN_MS + PTY_CIRCUIT_WINDOW_MS + 1;
  assert.equal(ptyCircuitAllowsClaim(later), true);
  assert.equal(ptyCircuitStatus(later).failures, 0);
});
