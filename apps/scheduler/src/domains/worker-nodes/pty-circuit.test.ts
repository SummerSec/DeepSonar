import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeProcessObservation } from "@deepsonar/runtime-sandbox";
import {
  isWorkerPtyStreamTransportFailure,
  normalizeObservedWorkerId,
  WorkerPtyCircuitRegistry,
} from "./pty-circuit.js";

function obs(
  overrides: Partial<RuntimeProcessObservation["diagnostic"]> = {},
): Pick<RuntimeProcessObservation, "diagnostic"> {
  return {
    diagnostic: {
      source: "opensandbox_pty",
      phase: "stream",
      termination: "transport_error",
      exit_frame: null,
      websocket_close: { code: 1006, reason: "not-used", was_clean: false },
      websocket_error: null,
      connection_lifetime_ms: 4200,
      host_kill_requested: false,
      close_requested: false,
      ...overrides,
    },
  };
}

test("#1339 normalizeObservedWorkerId accepts platform worker IDs and rejects URLs or free text", () => {
  assert.equal(normalizeObservedWorkerId("worker-a"), "worker-a");
  assert.equal(normalizeObservedWorkerId("local"), "local");
  assert.equal(normalizeObservedWorkerId("node_01.prod:west"), "node_01.prod:west");
  assert.equal(normalizeObservedWorkerId(null), null);
  assert.equal(normalizeObservedWorkerId(""), null);
  assert.equal(normalizeObservedWorkerId("http://10.0.0.1:8080/v1"), null);
  assert.equal(normalizeObservedWorkerId("worker with spaces"), null);
  assert.equal(normalizeObservedWorkerId("a".repeat(65)), null);
});

test("#1339 classifier accepts only post-connect unrequested PTY stream transport terminations", () => {
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "transport_error", close_requested: false })), true);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "transport_closed", close_requested: false })), true);
  // Intentional host close must NOT count as a worker transport failure.
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "transport_closed", close_requested: true })), false);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "transport_error", close_requested: true })), false);
  // Pre-connect / create errors, normal exits, host kills, and protocol errors are excluded.
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "create", termination: "create_error" })), false);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "connect", termination: "connect_timeout" })), false);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "connect", termination: "transport_error" })), false);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "process_exit" })), false);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "host_kill" })), false);
  assert.equal(isWorkerPtyStreamTransportFailure(obs({ phase: "stream", termination: "protocol_error" })), false);
});

test("#1339 阈值观测只记录归因：worker-a 越过阈值不改动 worker-b，也不代表任何隔离动作", () => {
  const circuit = new WorkerPtyCircuitRegistry({
    failuresToTrip: 3,
    windowMs: 60_000,
    cooldownMs: 30_000,
    maxCooldownMs: 120_000,
  });
  let now = 10_000;

  circuit.recordObservation("worker-a", obs({ termination: "transport_error" }), now);
  now += 1_000;
  circuit.recordObservation("worker-a", obs({ termination: "transport_closed" }), now);
  assert.equal(circuit.statusFor("worker-a", now).state, "closed", "阈值前保持 closed");

  now += 1_000;
  const tripped = circuit.recordObservation("worker-a", obs({ termination: "transport_error" }), now);
  assert.equal(tripped?.state, "open", "越过阈值只把归因状态标成 open");
  assert.equal(tripped?.recent_failures, 3);

  // 对照 worker：完全不受影响，也不存在任何"跳过/隔离"接口可被调用。
  assert.equal(circuit.statusFor("worker-b", now).state, "closed");
  assert.equal(circuit.statusFor("worker-b", now).recent_failures, 0);
});

test("#1339 unknown host (worker_id=null) is observed read-only and NEVER attributed to any worker", () => {
  const circuit = new WorkerPtyCircuitRegistry({ failuresToTrip: 2, windowMs: 60_000, cooldownMs: 30_000 });
  let now = 1_000;

  for (let i = 0; i < 5; i++) {
    assert.equal(circuit.recordObservation(null, obs({ termination: "transport_error" }), now), null);
    assert.equal(circuit.recordObservation("http://proxy:8080/sandboxes", obs({ termination: "transport_closed" }), now), null);
    now += 500;
  }

  assert.equal(circuit.unknownRecentFailures(now), 10);
  assert.equal(circuit.statusFor("worker-a", now).state, "closed");
  assert.equal(circuit.statusFor("local", now).state, "closed");
});

test("#1339 冷却期只体现为只读视图的 half_open，正常 process_exit 关闭归因", () => {
  const circuit = new WorkerPtyCircuitRegistry({
    failuresToTrip: 2,
    windowMs: 60_000,
    cooldownMs: 10_000,
    maxCooldownMs: 40_000,
  });
  let now = 100_000;

  circuit.recordObservation("worker-a", obs(), now);
  circuit.recordObservation("worker-a", obs(), now + 100);
  assert.equal(circuit.statusFor("worker-a", now + 100).state, "open");

  // 冷却期结束后只读视图显示 half_open；没有探针座位、也没有任何派发决策。
  now += 10_200;
  assert.equal(circuit.statusFor("worker-a", now).state, "half_open");

  // 归因层不再有"半开探针失败翻倍冷却"这种熔断机制：冷却到期后再次失败，
  // 视图仍按已过冷却期显示 half_open，cooldown_until 为 null（没有真实隔离窗口）。
  circuit.recordObservation("worker-a", obs({ termination: "transport_closed" }), now + 1_000);
  const afterExpiry = circuit.statusFor("worker-a", now + 1_000);
  assert.equal(afterExpiry.state, "half_open", "冷却已过，视图不回到 open");
  assert.equal(afterExpiry.cooldown_until, null, "half_open 没有冷却截止时间");
  assert.equal(afterExpiry.recent_failures, 3, "失败仍如实计数");

  // 正常结束（process_exit）关闭归因。
  circuit.recordObservation("worker-a", obs({ termination: "process_exit" }), now + 25_000);
  assert.equal(circuit.statusFor("worker-a", now + 25_000).state, "closed");
});

test("#1339 sliding window prunes old failures so isolated glitches do not reach the observation threshold", () => {
  const circuit = new WorkerPtyCircuitRegistry({ failuresToTrip: 3, windowMs: 10_000, cooldownMs: 30_000 });
  circuit.recordObservation("worker-a", obs(), 1_000);
  circuit.recordObservation("worker-a", obs(), 2_000);
  // Third failure occurs after the first two expired out of the 10s window.
  circuit.recordObservation("worker-a", obs(), 15_000);
  assert.equal(circuit.statusFor("worker-a", 15_000).state, "closed");
  assert.equal(circuit.statusFor("worker-a", 15_000).recent_failures, 1);
});

test("#1339 移除的派发/探针接口不再存在：归因层没有任何跳过或重试入口", () => {
  const circuit = new WorkerPtyCircuitRegistry({ failuresToTrip: 1, windowMs: 60_000, cooldownMs: 5_000 });
  circuit.recordObservation("worker-a", obs(), 1_000);
  for (const name of ["canDispatch", "tryAcquireDispatch", "releaseHalfOpenProbe"] as const) {
    assert.equal(name in circuit, false, `${name} 必须已删除，避免被误当成隔离能力`);
  }
});