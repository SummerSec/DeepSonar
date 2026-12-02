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

test("#1339 synthetic 2-worker isolation: tripping worker-a never blocks healthy worker-b", () => {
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
  assert.equal(circuit.canDispatch("worker-a", now), true, "below threshold remains closed");

  now += 1_000;
  const tripped = circuit.recordObservation("worker-a", obs({ termination: "transport_error" }), now);
  assert.equal(tripped?.state, "open");
  assert.equal(circuit.canDispatch("worker-a", now), false, "tripped worker-a is skipped");
  assert.equal(circuit.tryAcquireDispatch("worker-a", now), false);

  // Control domain: worker-b is completely unaffected.
  assert.equal(circuit.statusFor("worker-b", now).state, "closed");
  assert.equal(circuit.canDispatch("worker-b", now), true);
  assert.equal(circuit.tryAcquireDispatch("worker-b", now), true);
});

test("#1339 unknown host (worker_id=null) is observed read-only and NEVER trips any worker", () => {
  const circuit = new WorkerPtyCircuitRegistry({ failuresToTrip: 2, windowMs: 60_000, cooldownMs: 30_000 });
  let now = 1_000;

  for (let i = 0; i < 5; i++) {
    assert.equal(circuit.recordObservation(null, obs({ termination: "transport_error" }), now), null);
    assert.equal(circuit.recordObservation("http://proxy:8080/sandboxes", obs({ termination: "transport_closed" }), now), null);
    now += 500;
  }

  assert.equal(circuit.unknownRecentFailures(now), 10);
  assert.equal(circuit.canDispatch("worker-a", now), true);
  assert.equal(circuit.canDispatch("local", now), true);
  assert.equal(circuit.statusFor("worker-a", now).state, "closed");
  assert.equal(circuit.statusFor("local", now).state, "closed");
});

test("#1339 cooldown -> single half-open probe -> recovery or doubled cooldown", () => {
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
  assert.equal(circuit.tryAcquireDispatch("worker-a", now + 5_000), false);

  // After cooldown: half-open admits exactly one probe when occupied=0.
  now += 10_200;
  assert.equal(circuit.statusFor("worker-a", now).state, "half_open");
  assert.equal(circuit.tryAcquireDispatch("worker-a", now, 1), false, "occupied worker waits before probe");
  assert.equal(circuit.tryAcquireDispatch("worker-a", now, 0), true, "first half-open probe admitted");
  assert.equal(circuit.tryAcquireDispatch("worker-a", now, 0), false, "second concurrent probe blocked");

  // Failed probe reopens with doubled cooldown (20s).
  now += 1_000;
  circuit.recordObservation("worker-a", obs({ termination: "transport_closed" }), now);
  assert.equal(circuit.statusFor("worker-a", now).state, "open");
  assert.equal(circuit.tryAcquireDispatch("worker-a", now + 15_000, 0), false, "doubled cooldown still open at 15s");

  // Next half-open probe succeeds via normal process_exit -> circuit closes.
  now += 20_100;
  assert.equal(circuit.tryAcquireDispatch("worker-a", now, 0), true);
  circuit.recordObservation("worker-a", obs({ termination: "process_exit" }), now + 500);
  assert.equal(circuit.statusFor("worker-a", now + 500).state, "closed");
  assert.equal(circuit.tryAcquireDispatch("worker-a", now + 600, 0), true);
});

test("#1339 sliding window prunes old failures so isolated glitches do not trip", () => {
  const circuit = new WorkerPtyCircuitRegistry({ failuresToTrip: 3, windowMs: 10_000, cooldownMs: 30_000 });
  circuit.recordObservation("worker-a", obs(), 1_000);
  circuit.recordObservation("worker-a", obs(), 2_000);
  // Third failure occurs after the first two expired out of the 10s window.
  circuit.recordObservation("worker-a", obs(), 15_000);
  assert.equal(circuit.statusFor("worker-a", 15_000).state, "closed");
  assert.equal(circuit.statusFor("worker-a", 15_000).recent_failures, 1);
});

test("#1339 releaseHalfOpenProbe frees the probe seat when create fails before PTY starts", () => {
  const circuit = new WorkerPtyCircuitRegistry({ failuresToTrip: 1, windowMs: 60_000, cooldownMs: 5_000 });
  circuit.recordObservation("worker-a", obs(), 1_000);
  assert.equal(circuit.tryAcquireDispatch("worker-a", 6_500, 0), true);
  assert.equal(circuit.tryAcquireDispatch("worker-a", 6_500, 0), false);
  circuit.releaseHalfOpenProbe("worker-a");
  assert.equal(circuit.tryAcquireDispatch("worker-a", 6_600, 0), true);
});
