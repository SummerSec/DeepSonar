import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  effectiveWorkerStatus,
  fingerprintApiKey,
  generateWorkerNodeToken,
  hashWorkerToken,
  isReservedWorkerNodeId,
  localWorkerFromEnv,
  parseWorkerCapacity,
  parseWorkerEndpoint,
  parseWorkerNodeId,
  pickRoundRobinWorker,
  shouldReuseLocalWorkerToken,
  WorkerNodeError,
  workerIsDispatchable,
  workerTokensEqual,
  type DispatchableWorker,
} from "./model.js";
import { parseRemoteWorkerEndpoint, parseWorkerCidr } from "./endpoint.js";

function worker(partial: Partial<DispatchableWorker> & Pick<DispatchableWorker, "id">): DispatchableWorker {
  return {
    protocolVersion: 1, platformVersion: "0.5.6", deploymentGeneration: "",
    endpoint: "127.0.0.1:18081",
    protocol: "http",
    kind: "remote",
    status: "online",
    apiKeyFingerprint: "abc",
    nodeTokenHash: "hash",
    nodeTokenPrefix: "pref",
    capacity: { maxSandboxes: 2, memoryMib: 4096, cpu: 4 },
    labels: {},
    lastHeartbeatAt: 1_000,
    lastDispatchAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    activeSandboxes: 0,
    hasApiKey: true,
    ...partial,
  };
}

test("worker endpoint and capacity reject unsafe values", () => {
  assert.equal(parseWorkerEndpoint("10.0.0.8:18081"), "10.0.0.8:18081");
  assert.equal(parseWorkerEndpoint("[fd00::1]:18081"), "[fd00::1]:18081");
  assert.throws(() => parseWorkerEndpoint("http://10.0.0.8:18081"), /invalid worker endpoint/);
  assert.throws(() => parseWorkerEndpoint("10.0.0.8:18081/v1"), /invalid worker endpoint/);
  assert.throws(() => parseWorkerEndpoint("10.0.0.8"), /invalid worker endpoint/);
  assert.throws(() => parseWorkerNodeId("bad id"), /invalid worker node id/);
  assert.deepEqual(parseWorkerCapacity({ maxSandboxes: 3, memoryMib: 1024, cpu: 2 }), {
    maxSandboxes: 3,
    memoryMib: 1024,
    cpu: 2,
  });
  assert.throws(() => parseWorkerCapacity({ maxSandboxes: 0 }), /invalid worker max_sandboxes/);
});

test("remote register rejects reserved local ids and hijack-friendly endpoints", () => {
  assert.equal(isReservedWorkerNodeId("local"), true);
  assert.equal(isReservedWorkerNodeId("LOCAL"), true);
  assert.equal(isReservedWorkerNodeId("box-1", ["box-1"]), true);
  assert.equal(isReservedWorkerNodeId("worker-a"), false);
  assert.equal(parseRemoteWorkerEndpoint("10.0.0.8:18081"), "10.0.0.8:18081");
  assert.equal(parseRemoteWorkerEndpoint("192.168.1.9:18081"), "192.168.1.9:18081");
  for (const endpoint of [
    "127.0.0.1:3100",
    "127.0.0.1:18081",
    "169.254.169.254:80",
    "169.254.1.1:8080",
    "0.0.0.0:8080",
    "255.255.255.255:80",
    "224.0.0.1:80",
    "[::1]:8080",
    "[fe80::1]:8080",
    "localhost:8080",
    "metadata.google.internal:80",
    "worker.local:8080",
    "[::ffff:127.0.0.1]:80",
  ]) {
    assert.throws(
      () => parseRemoteWorkerEndpoint(endpoint),
      (error: unknown) => error instanceof WorkerNodeError && (
        error.code === "WORKER_ENDPOINT_FORBIDDEN" || error.code === "WORKER_ENDPOINT_INVALID"
      ),
      endpoint,
    );
  }
});

test("optional CIDR/hostname allowlist is fail-closed for remotes", () => {
  const policy = { allowlistConfigured: true, allowCidrs: ["10.0.0.0/8"], allowHosts: ["worker.internal"] };
  assert.equal(parseRemoteWorkerEndpoint("10.1.2.3:18081", policy), "10.1.2.3:18081");
  assert.equal(parseRemoteWorkerEndpoint("worker.internal:18081", policy), "worker.internal:18081");
  assert.throws(() => parseRemoteWorkerEndpoint("192.168.1.9:18081", policy), /not allowed/);
  assert.throws(() => parseRemoteWorkerEndpoint("other.internal:18081", policy), /not allowed/);
  assert.deepEqual(parseWorkerCidr("10.0.0.0/8"), { ip: "10.0.0.0", bits: 8, kind: "ipv4" });
});

test("local seed reuses a token only when kind and endpoint still belong to the scheduler", () => {
  assert.equal(shouldReuseLocalWorkerToken(null, "opensandbox:8080"), false);
  assert.equal(shouldReuseLocalWorkerToken({ kind: "remote", endpoint: "10.0.0.8:18081" }, "opensandbox:8080"), false);
  assert.equal(shouldReuseLocalWorkerToken({ kind: "local", endpoint: "10.0.0.8:18081" }, "opensandbox:8080"), false);
  assert.equal(shouldReuseLocalWorkerToken({ kind: "local", endpoint: "opensandbox:8080" }, "opensandbox:8080"), true);
});

test("node tokens hash and compare without leaking length mismatches", () => {
  const token = generateWorkerNodeToken();
  assert.match(token.plaintext, /^deepsonar_wnode_[0-9a-f]{8}_/);
  assert.equal(hashWorkerToken(token.plaintext), token.hash);
  assert.equal(workerTokensEqual(token.hash, token.hash), true);
  assert.equal(workerTokensEqual("aa", "bb"), false);
  assert.equal(workerTokensEqual("a", "aa"), false);
});

test("local worker from OPEN_SANDBOX_DOMAIN stays dispatchable without heartbeats", () => {
  const seeded = localWorkerFromEnv({
    endpoint: "opensandbox:8080",
    protocol: "http",
    apiKey: "scheduler-key",
    now: 5_000,
  });
  assert.equal(seeded.id, "local");
  assert.equal(seeded.kind, "local");
  assert.equal(seeded.endpoint, "opensandbox:8080");
  assert.equal(seeded.apiKeyFingerprint, fingerprintApiKey("scheduler-key"));
  assert.match(seeded.apiKeyFingerprint, /^[a-f0-9]{16}$/u);
  assert.notEqual(fingerprintApiKey("scheduler-key"), fingerprintApiKey("other-key"));
  assert.notEqual(seeded.apiKeyFingerprint, createHash("sha256").update("scheduler-key").digest("hex").slice(0, 16));
  const node = worker({
    id: seeded.id,
    kind: "local",
    lastHeartbeatAt: 0,
    hasApiKey: true,
  });
  assert.equal(effectiveWorkerStatus(node, 60_000, 45_000), "online");
  assert.equal(workerIsDispatchable(node, 60_000, 45_000, "isolated"), true);
});

test("round-robin skips stale, full, and keyless workers then prefers oldest dispatch", () => {
  const now = 50_000;
  const staleAfterMs = 45_000;
  const picked = pickRoundRobinWorker([
    worker({ id: "full", kind: "local", activeSandboxes: 2, lastDispatchAt: 1 }),
    worker({ id: "stale", lastHeartbeatAt: 1_000 }),
    worker({ id: "nokey", kind: "local", hasApiKey: false, lastDispatchAt: 1 }),
    worker({ id: "a", kind: "local", lastHeartbeatAt: now, lastDispatchAt: 20 }),
    worker({ id: "b", kind: "local", lastHeartbeatAt: now, lastDispatchAt: 10 }),
  ], now, staleAfterMs, "isolated");
  assert.equal(picked?.id, "b");
});

test("#2069 远端无可信权限回执，断网与网关任务均不计远端容量", () => {
  const now = 10_000;
  const remote = worker({ id: "remote-a", lastHeartbeatAt: now });
  const local = worker({ id: "local", kind: "local", lastDispatchAt: 9_000 });
  assert.equal(pickRoundRobinWorker([remote, local], now, 45_000, "isolated")?.id, "local");
  assert.equal(pickRoundRobinWorker([remote], now, 45_000, "isolated"), null);
  assert.equal(pickRoundRobinWorker([remote, local], now, 45_000, "local")?.id, "local");
  assert.equal(pickRoundRobinWorker([remote], now, 45_000, "local"), null);
  assert.equal(pickRoundRobinWorker([remote], now, 45_000, "gateway"), null);
  remote.labels.gateway_ipv4 = "10.42.0.19";
  assert.equal(pickRoundRobinWorker([remote, local], now, 45_000, "gateway")?.id, "local");
});

test("single-node mode always returns the only ready worker", () => {
  const now = 10_000;
  const only = worker({ id: "local", kind: "local" });
  assert.equal(pickRoundRobinWorker([only], now, 45_000, "isolated")?.id, "local");
  assert.equal(pickRoundRobinWorker([worker({ id: "full", kind: "local", activeSandboxes: 2 })], now, 45_000, "isolated"), null);
});


test("worker admission requires active state and exact agent protocol, release and generation", async () => {
  const { workerAdmissionMatches, workerGenerationTokenMatches } = await import("./admission.js");
  const state = { generation: "gen", runtime_role: "scheduler", target_version: "0.5.7", phase: "active" as const,
    worker_generation_token_hash: hashWorkerToken("enrollment") };
  const current = { protocolVersion: 1, platformVersion: "0.5.7", deploymentGeneration: "gen" };
  assert.equal(workerAdmissionMatches(state, current, "0.5.7"), true);
  for (const patch of [{ protocolVersion: undefined }, { protocolVersion: 99 }, { platformVersion: "0.5.6" }, { deploymentGeneration: "old" }]) {
    assert.equal(workerAdmissionMatches(state, { ...current, ...patch }, "0.5.7"), false);
  }
  assert.equal(workerAdmissionMatches(undefined, current, "0.5.7"), false);
  assert.equal(workerAdmissionMatches({ ...state, phase: "preparing" }, current, "0.5.7"), false);
  assert.equal(workerAdmissionMatches(state, current, "0.5.6"), false);
  assert.equal(workerAdmissionMatches(state, current, ""), false);
  assert.equal(workerGenerationTokenMatches(state, "enrollment"), true);
  assert.equal(workerGenerationTokenMatches(state, "old-bootstrap"), false);
  assert.equal(workerGenerationTokenMatches(state, undefined), false);
  assert.equal(workerGenerationTokenMatches({ ...state, generation: "" }, undefined), true);
});
