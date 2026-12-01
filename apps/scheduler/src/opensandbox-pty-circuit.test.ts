import assert from "node:assert/strict";
import test from "node:test";
import {
  PTY_WINDOW_FAILURES_TO_FLAG,
  PTY_WINDOW_MS,
  isOpenSandboxPtyTransportError,
  notePtyTransportFailure,
  ptyHostSnapshot,
  ptyHostStatus,
  resetPtyCircuitForTests,
} from "./opensandbox-pty-circuit.js";

test("#1339 只认结构化 PTY 标识，不看文案", () => {
  assert.equal(isOpenSandboxPtyTransportError({ code: "OPENSANDBOX_PTY_TRANSPORT_ERROR" }), true);
  assert.equal(isOpenSandboxPtyTransportError({ name: "OPENSANDBOX_PTY_TERMINATION" }), true);
  // 文案即使带 PTY 字样也不算，避免误判。
  assert.equal(isOpenSandboxPtyTransportError(new Error("OPENSANDBOX_PTY_TRANSPORT_ERROR: x")), false);
  assert.equal(isOpenSandboxPtyTransportError({ code: "OPENSANDBOX_CREATE_SERVER_ERROR" }), false);
  assert.equal(isOpenSandboxPtyTransportError("OPENSANDBOX_PTY_TRANSPORT_ERROR"), false);
});

test("#1339 计数按宿主隔离，一个宿主抖动不影响另一个", () => {
  resetPtyCircuitForTests();
  const t0 = 1_000_000;
  for (let i = 0; i < PTY_WINDOW_FAILURES_TO_FLAG; i += 1) notePtyTransportFailure("host-a", t0 + i);
  assert.equal(ptyHostStatus("host-a", t0).flagged, true);
  assert.equal(ptyHostStatus("host-b", t0).flagged, false, "健康宿主不得被牵连");
  assert.equal(ptyHostStatus("host-b", t0).failures, 0);
  assert.equal(ptyHostStatus("unknown", t0).failures, 0);
  assert.deepEqual(ptyHostSnapshot(t0).map((item) => item.host), ["host-a"]);
});

test("#1339 窗口外的旧失败不累加，且不改任何任务状态", () => {
  resetPtyCircuitForTests();
  const t0 = 2_000_000;
  notePtyTransportFailure("host-a", t0);
  const later = t0 + PTY_WINDOW_MS + 1;
  assert.equal(ptyHostStatus("host-a", later).failures, 0, "窗口外计数必须过期");
  assert.equal(ptyHostStatus("host-a", later).flagged, false);
  // 观测模块不持有任务状态：快照只含宿主维度字段。
  const keys = Object.keys(ptyHostStatus("host-a", later)).sort();
  assert.deepEqual(keys, ["failures", "flagged", "host", "last_at"]);
});
