import assert from "node:assert/strict";
import test from "node:test";
import {
  OpenSandboxRunner,
  WorkerPlaneNoCapacityError,
  type OpenSandboxClient,
  type OpenSandboxConnection,
  type OpenSandboxCreateInput,
  type OpenSandboxSession,
} from "@deepsonar/runtime-sandbox";
import { inspectDockerSecurity } from "../../opensandbox-security.fixture.js";
import { createPlacement } from "./placement.js";
import { createWorkerPlaneOpenSandboxClient } from "./multiplex-client.js";
import {
  invalidateWarmPoolImageRef,
  isWarmPoolLeaseProtected,
  registerWarmPoolImageInvalidator,
  registerWarmPoolLeaseProtectionProvider,
} from "./registry.js";
import type { DispatchableWorker } from "./model.js";

function worker(id: string, extra: Partial<DispatchableWorker> = {}): DispatchableWorker {
  return {
    protocolVersion: 1, platformVersion: "0.5.6", deploymentGeneration: "",
    id,
    endpoint: `${id}.example:8080`,
    protocol: "http",
    kind: id === "local" ? "local" : "remote",
    status: "online",
    apiKeyFingerprint: "fp",
    nodeTokenHash: "hash",
    nodeTokenPrefix: "pref",
    capacity: { maxSandboxes: 4, memoryMib: 4096, cpu: 2 },
    labels: {},
    lastHeartbeatAt: Date.now(),
    lastDispatchAt: extra.lastDispatchAt ?? null,
    createdAt: 1,
    updatedAt: 1,
    activeSandboxes: 0,
    hasApiKey: true,
    ...extra,
  };
}

function fakeSession(id: string): OpenSandboxSession {
  return {
    id,
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => ({ write: async () => {}, closeStdin: async () => {}, kill: async () => {}, [Symbol.asyncIterator]: async function* () {} }),
    writeFile: async () => {},
    readFile: async () => Buffer.from(""),
    getState: async () => "running",
    kill: async () => {},
    close: async () => {},
  };
}

function emptyCreate(): OpenSandboxCreateInput {
  return {
    image: "img",
    env: {},
    metadata: { "deepsonar.job": "11111111-1111-4111-8111-111111111111", "deepsonar.attempt": "22222222-2222-4222-8222-222222222222" },
    resource: { cpu: "1", memory: "512Mi" },
    timeoutSeconds: null,
    networkPolicy: { defaultAction: "deny", egress: [] },
    volumes: [],
  };
}

test("只允许标准策略使用远端网关；卷、宿主审计和自定义网络锁本地", () => {
  const input = emptyCreate();
  assert.equal(createPlacement(input), "isolated");
  input.networkPolicy.egress.push({ action: "allow", target: "deepsonar-gateway-proxy" });
  assert.equal(createPlacement(input), "gateway");
  input.networkPolicy.egress.push({ action: "allow", target: "other" });
  assert.equal(createPlacement(input), "local");
  input.networkPolicy = { defaultAction: "allow", egress: [] };
  assert.equal(createPlacement(input), "gateway");
  assert.equal(createPlacement({ ...input, metadata: { "deepsonar.traffic_audit": "enabled" } }), "local");
  input.volumes.push({ name: "vol", mountPath: "/x", readOnly: true, pvc: { claimName: "vol", createIfNotExists: false } });
  assert.equal(createPlacement(input), "local");
});

test("#2069 远端缺宿主回执时释放预留，不越过出站创建围栏", async () => {
  const calls: string[] = [];
  const client = createWorkerPlaneOpenSandboxClient({
    claimWorker: async () => ({ ...worker("w1"), reservationId: "reserve-w1" }),
    createClient() { calls.push("client"); throw new Error("不得出站"); },
    apiKeyOf: () => "unit-key",
    releaseLease: async id => { calls.push(id); },
  });
  await assert.rejects(client.create({ ...emptyCreate(), onBeforeOutboundCreate: () => calls.push("fence") }), WorkerPlaneNoCapacityError);
  assert.deepEqual(calls, ["reserve-w1"]);
});

test("worker plane round-robins eligible nodes and pins sandbox traffic to server-proxy", async () => {
  const nodes = [worker("w1", { kind: "local", lastDispatchAt: 20 }), worker("w2", { kind: "local", lastDispatchAt: 10 })];
  const seen: string[] = [];
  const leases = new Map<string, string>();
  const client: OpenSandboxClient = createWorkerPlaneOpenSandboxClient({
    createClient(connection) {
      assert.equal(connection.useServerProxy, true);
      assert.equal(connection.securityBackend, "docker");
      seen.push(connection.domain);
      return {
        create: async () => fakeSession(`sb-${connection.domain}`),
        connect: async (id) => fakeSession(id),
        list: async () => [],
        destroy: async () => {},
      };
    },
    listWorkers: async () => nodes,
    claimWorker: async () => {
      const next = nodes.slice().sort((a, b) => (a.lastDispatchAt ?? 0) - (b.lastDispatchAt ?? 0))[0]!;
      next.lastDispatchAt = Date.now();
      return { ...next, reservationId: `reserve-${next.id}-${seen.length}` };
    },
    finalizeLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    recordLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    lookupLease: async (sandboxId) => leases.get(sandboxId) ?? null,
    releaseLease: async (sandboxId) => { leases.delete(sandboxId); },
    apiKeyOf: () => "node-key",
  });

  const first = await client.create(emptyCreate());
  assert.equal(first.id, "sb-w2.example:8080");
  const second = await client.create(emptyCreate());
  assert.equal(second.id, "sb-w1.example:8080");
  assert.deepEqual(seen, ["w2.example:8080", "w1.example:8080"]);
  assert.equal(leases.get(first.id), "w2");
});

test("single local worker remains the only dispatch target", async () => {
  const local = worker("local");
  const client = createWorkerPlaneOpenSandboxClient({
    createClient(connection) {
      assert.equal(connection.domain, "local.example:8080");
      assert.equal(connection.securityBackend, "docker");
      assert.equal(connection.useServerProxy, true);
      return {
        create: async () => fakeSession("local-sb"),
        connect: async () => fakeSession("local-sb"),
        list: async () => [{ resourceId: "local-sb", jobId: "j", attemptId: "a", state: "running" }],
        destroy: async () => {},
      };
    },
    listWorkers: async () => [local],
    claimWorker: async () => ({ ...local, reservationId: "reserve-local" }),
    finalizeLease: async () => {},
    recordLease: async () => {},
    lookupLease: async () => "local",
    releaseLease: async () => {},
    apiKeyOf: () => "local-key",
  });
  const session = await client.create(emptyCreate());
  assert.equal(session.id, "local-sb");
  assert.equal((await client.list())[0]?.resourceId, "local-sb");
});

test("no dispatchable worker fails closed", async () => {
  const client = createWorkerPlaneOpenSandboxClient({
    createClient() { throw new Error("must not connect"); },
    listWorkers: async () => [worker("stale-but-listed")],
    claimWorker: async () => null,
    finalizeLease: async () => {},
    recordLease: async () => {},
    lookupLease: async () => null,
    releaseLease: async () => {},
    apiKeyOf: () => undefined,
  });
  await assert.rejects(() => client.create(emptyCreate()), /WORKER_PLANE_NO_CAPACITY/);
});

test("create failure releases the claim reservation and does not fall back to a second pick", async () => {
  const released: string[] = [];
  let claims = 0;
  const client = createWorkerPlaneOpenSandboxClient({
    createClient() {
      return {
        create: async () => { throw new Error("remote create failed"); },
        connect: async () => undefined,
        list: async () => [],
      };
    },
    listWorkers: async () => [worker("w1", { kind: "local" })],
    claimWorker: async () => {
      claims += 1;
      return { ...worker("w1", { kind: "local" }), reservationId: "reserve-w1" };
    },
    finalizeLease: async () => { throw new Error("must not finalize"); },
    recordLease: async () => { throw new Error("must not record"); },
    lookupLease: async () => null,
    releaseLease: async (id) => { released.push(id); },
    apiKeyOf: () => "node-key",
  });
  await assert.rejects(() => client.create(emptyCreate()), /remote create failed/);
  assert.equal(claims, 1);
  assert.deepEqual(released, ["reserve-w1"]);
});

test("worker plane destroy retains ownership when the exact node destroy throws", async () => {
  const local = worker("local");
  const leases = new Map<string, string>();
  const client = createWorkerPlaneOpenSandboxClient({
    createClient() {
      return {
        create: async () => fakeSession("boom-sb"),
        connect: async () => fakeSession("boom-sb"),
        list: async () => [],
        destroy: async () => {
          throw new Error("node destroy failed");
        },
      };
    },
    listWorkers: async () => [local],
    claimWorker: async () => ({ ...local, reservationId: "reserve-boom" }),
    finalizeLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    recordLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    lookupLease: async (sandboxId) => leases.get(sandboxId) ?? null,
    releaseLease: async (sandboxId) => { leases.delete(sandboxId); },
    apiKeyOf: () => "local-key",
  });
  const session = await client.create(emptyCreate());
  assert.equal(leases.size, 1);
  await assert.rejects(() => client.destroy!(session.id), /node destroy failed/);
  assert.equal(leases.get(session.id), local.id);
});

test("missing keys, missing owner, live resources and incomplete owner queries never prove destroy", async () => {
  for (const mode of ["key", "owner", "node", "alive", "list", "unsupported"] as const) {
    let released = 0, destroys = 0;
    const client = createWorkerPlaneOpenSandboxClient({
      createClient: () => ({
        create: async () => fakeSession("remote-sb"), connect: async () => undefined,
        destroy: mode === "unsupported" ? undefined : async () => { destroys++; },
        list: async () => {
          if (mode === "list") throw new Error("synthetic owner query failed");
          return mode === "alive" ? [{ resourceId: "remote-sb", jobId: "j", attemptId: "a" }] : [];
        },
      }),
      listWorkers: async () => mode === "node" ? [] : [worker("w1")],
      lookupLease: async () => mode === "owner" ? null : "w1",
      releaseLease: async () => { released++; }, apiKeyOf: () => mode === "key" ? undefined : "fixture-node-key",
    });
    await assert.rejects(() => client.destroy!("remote-sb"));
    assert.equal(released, 0, mode); assert.equal(destroys, mode === "alive" || mode === "list" ? 1 : 0, mode);
  }
});

test("destroy refreshes cached clients when the owner endpoint or key changes", async () => {
  for (const change of ["endpoint", "key"] as const) {
    let node = worker("w1"), key = "fixture-old-key", released = 0;
    const connections: OpenSandboxConnection[] = [];
    const client = createWorkerPlaneOpenSandboxClient({
      createClient: connection => {
        connections.push(connection);
        const current = connection.domain === "127.0.0.1:18082" || connection.apiKey === "fixture-new-key";
        return {
          create: async () => fakeSession("historical-sb"), connect: async () => fakeSession("historical-sb"),
          destroy: async () => {},
          list: async () => current ? [{ resourceId: "current-sb", jobId: "j", attemptId: "a" }] : [],
        };
      },
      listWorkers: async () => [node], lookupLease: async () => node.id,
      apiKeyOf: () => key, releaseLease: async () => { released++; },
    });
    await client.connect("historical-sb");
    if (change === "endpoint") node = { ...node, endpoint: "127.0.0.1:18082" }; else key = "fixture-new-key";
    await assert.rejects(() => client.destroy!("current-sb"), /WORKER_PLANE_RESOURCE_STILL_PRESENT/);
    assert.equal(connections.length, 2, change); assert.equal(released, 0, change);
    assert.equal(connections[1]!.domain, node.endpoint); assert.equal(connections[1]!.apiKey, key);
  }
});

function contractSession(id: string): OpenSandboxSession {
  return {
    ...fakeSession(id),
    inspectSecurity: inspectDockerSecurity,
    async run(command) {
      if (command.includes("tool-manifest.json") && command.includes("cat ")) {
        return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" };
      }
      if (command.includes("sha256sum")) return { exitCode: 0, stdout: "aa".repeat(32), stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

test("OpenSandboxRunner provision then destroy returns worker-plane lease count to zero", async () => {
  const local = worker("local", { capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 } });
  const leases = new Map<string, string>();
  let present = false;
  let reservations = 0;
  const plane = createWorkerPlaneOpenSandboxClient({
    createClient() {
      const session = contractSession("local-sb");
      return {
        create: async () => {
          present = true;
          return session;
        },
        connect: async (id) => (id === session.id ? session : undefined),
        list: async () => (present
          ? [{ resourceId: session.id, jobId: "11111111-1111-4111-8111-111111111111", attemptId: "22222222-2222-4222-8222-222222222222", state: "running" }]
          : []),
        destroy: async () => {
          present = false;
        },
      };
    },
    listWorkers: async () => [{ ...local, activeSandboxes: leases.size }],
    claimWorker: async () => (leases.size >= local.capacity.maxSandboxes
      ? null
      : { ...local, reservationId: `reserve-${++reservations}` }),
    finalizeLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    recordLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    lookupLease: async (sandboxId) => leases.get(sandboxId) ?? null,
    releaseLease: async (sandboxId) => { leases.delete(sandboxId); },
    apiKeyOf: () => "local-key",
  });

  const runner = new OpenSandboxRunner(plane);
  const input = {
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: "img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    network: "none" as const,
    limits: { cpu: 1, memoryMiB: 512, pidsLimit: 64, capDropAll: true, noNewPrivileges: true },
  };

  const first = await runner.provision(input);
  assert.equal(first.sandboxId, "local-sb");
  assert.equal(leases.size, 1);
  await assert.rejects(() => plane.create(emptyCreate()), /WORKER_PLANE_NO_CAPACITY/);

  await runner.destroy(first);
  assert.equal(leases.size, 0, "destroyResource cache path must release the worker-plane lease");

  const second = await runner.provision(input);
  assert.equal(leases.size, 1);
  await runner.destroy(second);
  assert.equal(leases.size, 0);
});

test("#1309 worker-plane verifyAbsent queries ONLY the exact attempted worker and fails closed when unavailable", async () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const w1 = worker("w1", { kind: "local" });
  const w2 = worker("w2");
  let w1HasLeftover = false;
  let w1Key: string | undefined = "w1-key";
  let w2Queried = 0;

  const plane = createWorkerPlaneOpenSandboxClient({
    createClient(connection) {
      if (connection.domain === w1.endpoint) {
        return {
          create: async () => { throw Object.assign(new Error("Egress sidecar failed"), { statusCode: 500 }); },
          connect: async () => undefined,
          list: async () => w1HasLeftover ? [{ resourceId: "leftover-1", jobId, attemptId, state: "failed" }] : [],
          verifyAbsent: async () => !w1HasLeftover,
        };
      }
      return {
        create: async () => fakeSession("w2-sb"),
        connect: async () => undefined,
        list: async () => { w2Queried += 1; return []; },
      };
    },
    listWorkers: async () => [w1, w2],
    claimWorker: async () => ({ ...w1, reservationId: "reserve-w1" }),
    finalizeLease: async () => {},
    recordLease: async () => {},
    lookupLease: async () => null,
    releaseLease: async () => {},
    apiKeyOf: (id) => (id === "w1" ? w1Key : "w2-key"),
  });

  // Unknown (never attempted) job/attempt -> false
  assert.equal(await plane.verifyAbsent!({ jobId, attemptId }), false);

  // Attempt on w1 fails, w1 confirms absent -> true (w2 never queried)
  await assert.rejects(() => plane.create(emptyCreate()), /Egress sidecar/);
  assert.equal(await plane.verifyAbsent!({ jobId, attemptId }), true);
  assert.equal(w2Queried, 0);

  // Attempt on w1 fails, w1 has a leftover -> false
  w1HasLeftover = true;
  await assert.rejects(() => plane.create(emptyCreate()), /Egress sidecar/);
  assert.equal(await plane.verifyAbsent!({ jobId, attemptId }), false);

  // Attempt on w1 fails, w1 API key disappears before verifyAbsent -> fail closed false
  w1HasLeftover = false;
  await assert.rejects(() => plane.create(emptyCreate()), /Egress sidecar/);
  w1Key = undefined;
  assert.equal(await plane.verifyAbsent!({ jobId, attemptId }), false);
});

test("createWorkerPlaneOpenSandboxClient forwards rebindLease for warm-pool handoff", async () => {
  const rebound: Array<{ sandboxId: string; jobId: string; attemptId: string }> = [];
  const plane = createWorkerPlaneOpenSandboxClient({
    createClient: () => { throw new Error("unexpected createClient"); },
    rebindLease: async (input) => { rebound.push(input); },
  });
  await plane.rebindLease!({
    sandboxId: "sbx-warm-1",
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
  });
  assert.deepEqual(rebound, [{
    sandboxId: "sbx-warm-1",
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
  }]);
});

test("warm-pool 租约保护覆盖补池在途 attempt_id 与移交在途 sandbox_id，镜像失效回调可穿透调用", async () => {
  registerWarmPoolLeaseProtectionProvider(() => ({
    sandboxIds: ["sbx-idle-1", "sbx-handoff-1"],
    idleSandboxIds: ["sbx-idle-1"],
    inflightAttemptIds: ["warm-12345678-1"],
  }));
  try {
    assert.equal(isWarmPoolLeaseProtected({ jobId: "warm-pool", sandboxId: "reserve:uuid-1", attemptId: "warm-12345678-1" }), true);
    assert.equal(isWarmPoolLeaseProtected({ jobId: "warm-pool", sandboxId: "sbx-handoff-1", attemptId: "warm-12345678-0" }), true);
    assert.equal(isWarmPoolLeaseProtected({ jobId: "warm-pool", sandboxId: "sbx-orphan-9", attemptId: "warm-dead-1" }), false);
    assert.equal(isWarmPoolLeaseProtected({ jobId: "11111111-1111-4111-8111-111111111111", sandboxId: "sbx-idle-1", attemptId: "warm-12345678-1" }), false);
  } finally {
    registerWarmPoolLeaseProtectionProvider(() => ({ sandboxIds: [], idleSandboxIds: [], inflightAttemptIds: [] }));
  }

  const seen: string[] = [];
  registerWarmPoolImageInvalidator(async (ref) => {
    seen.push(ref);
    return 2;
  });
  try {
    assert.equal(await invalidateWarmPoolImageRef("ghcr.io/summersec/deepsonar-base@sha256:" + "a".repeat(64)), 2);
    assert.equal(seen.length, 1);
  } finally {
    registerWarmPoolImageInvalidator(null);
  }
  assert.equal(await invalidateWarmPoolImageRef("sha256:" + "a".repeat(64)), 0);
});

test("#2069 采纳须核对整个宿主回执，不能按列表长度或错误标识绑定", async () => {
  const input = emptyCreate();
  const filter = { jobId: input.metadata["deepsonar.job"], attemptId: input.metadata["deepsonar.attempt"] };
  const local = worker("local");
  const exact = { ...filter, resourceId: "owned" };
  const unrelated = { ...filter, jobId: "unrelated", resourceId: "other" };
  const foreign = { ...filter, resourceId: "other" };
  let items = [unrelated, foreign];
  const plane = createWorkerPlaneOpenSandboxClient({
    createClient: () => ({ create: async () => fakeSession("owned"), list: async () => items, connect: async () => undefined }),
    claimWorker: async () => ({ ...local, reservationId: "reserve-test" }),
    finalizeLease: async () => {}, lookupLease: async () => local.id, apiKeyOf: () => "unit",
    lookupProvisionLease: async () => ({ workerId: local.id, sandboxId: exact.resourceId }),
    listWorkers: async () => [local],
  });
  await plane.create(input);
  for (const receipt of [[unrelated, foreign], [foreign, exact], [{ ...exact, resourceId: "bad/id" }], [exact, exact], [exact, { ...unrelated, resourceId: exact.resourceId }]]) {
    items = receipt;
    assert.equal(await plane.listOnCreateHost!(filter), null);
    assert.equal(await plane.recordAdoptedLease!({ ...filter, sandboxId: "owned" }), false);
  }
  items = [unrelated];
  assert.deepEqual(await plane.listOnCreateHost!(filter), []);
  assert.equal(await plane.recordAdoptedLease!({ ...filter, sandboxId: "owned" }), false);
  items = [unrelated, exact];
  assert.deepEqual(await plane.listOnCreateHost!(filter), [exact]);
  assert.equal(await plane.recordAdoptedLease!({ ...filter, sandboxId: "owned" }), true);
});

test("#1838 worker-plane verifyAbsent preserves create-host mapping for late orphan adoption and recordAdoptedLease enables destroy", async () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const w1 = worker("w1", { kind: "local" });
  const w2 = worker("w2");
  const leases = new Map<string, string>();
  const w1Sandboxes: Array<{ resourceId: string; jobId: string; attemptId: string; state: string }> = [];
  let destroyedIds: string[] = [];
  let w2Queried = 0;

  const plane = createWorkerPlaneOpenSandboxClient({
    createClient(connection) {
      if (connection.domain === w1.endpoint) {
        return {
          create: async () => { throw new Error("OpenSandbox create request timed out after 180s"); },
          connect: async () => undefined,
          list: async () => [...w1Sandboxes],
          verifyAbsent: async () => w1Sandboxes.length === 0,
          destroy: async (id) => {
            destroyedIds.push(id);
            const idx = w1Sandboxes.findIndex((item) => item.resourceId === id);
            if (idx >= 0) w1Sandboxes.splice(idx, 1);
          },
        };
      }
      return {
        create: async () => fakeSession("w2-sb"),
        connect: async () => undefined,
        list: async () => { w2Queried += 1; return []; },
      };
    },
    listWorkers: async () => [w1, w2],
    claimWorker: async () => ({ ...w1, reservationId: "reserve-w1" }),
    finalizeLease: async () => {},
    recordLease: async ({ sandboxId, workerId }) => { leases.set(sandboxId, workerId); },
    lookupLease: async (sandboxId) => leases.get(sandboxId) ?? null,
    lookupProvisionLease: async () => leases.has("sbx-late-orphan")
      ? { workerId: "w1", sandboxId: "sbx-late-orphan" } : undefined,
    releaseLease: async (sandboxId) => { leases.delete(sandboxId); },
    apiKeyOf: (id) => `${id}-key`,
  });

  // Unknown (never attempted) -> recordAdoptedLease fails closed
  assert.equal(await plane.recordAdoptedLease!({ sandboxId: "sbx-forged", jobId, attemptId }), false);
  assert.equal(leases.size, 0);

  // Create times out on w1, immediate verifyAbsent sees empty host (pull still in progress)
  await assert.rejects(() => plane.create(emptyCreate()), /timed out after 180s/);
  assert.equal(await plane.verifyAbsent!({ jobId, attemptId }), true);
  assert.equal(w2Queried, 0);

  // Two minutes later, w1 finishes pulling and starts the orphan sandbox
  w1Sandboxes.push({ resourceId: "sbx-late-orphan", jobId, attemptId, state: "Running" });
  const scoped = await plane.listOnCreateHost!({ jobId, attemptId });
  assert.equal(w2Queried, 0, "late host-scoped lookup must still query ONLY w1");
  assert.deepEqual(scoped?.map((item) => item.resourceId), ["sbx-late-orphan"]);

  // Recording adopted lease must never hijack an existing lease on another worker
  leases.set("sbx-owned-by-w2", "w2");
  assert.equal(await plane.recordAdoptedLease!({ sandboxId: "sbx-owned-by-w2", jobId, attemptId }), false);
  assert.equal(leases.get("sbx-owned-by-w2"), "w2");
  leases.delete("sbx-owned-by-w2");

  // 即便同一节点已有句柄，也不能把另一轮的租约移到当前任务。
  const existing = { resourceId: "different-job", jobId, attemptId, state: "Running" };
  const original = w1Sandboxes.splice(0, 1, existing);
  leases.set(existing.resourceId, "w1");
  assert.equal(await plane.recordAdoptedLease!({ sandboxId: existing.resourceId, jobId, attemptId }), false);
  leases.delete(existing.resourceId);
  w1Sandboxes.splice(0, 1, ...original);

  // Recording adopted lease binds w1 so destroy() succeeds instead of throwing WORKER_PLANE_SANDBOX_OWNER_UNKNOWN
  assert.equal(await plane.recordAdoptedLease!({ sandboxId: "sbx-late-orphan", jobId, attemptId }), true);
  assert.equal(leases.get("sbx-late-orphan"), "w1");
  // Idempotent refresh for same worker succeeds without altering ownership
  assert.equal(await plane.recordAdoptedLease!({ sandboxId: "sbx-late-orphan", jobId, attemptId }), true);
  assert.equal(leases.get("sbx-late-orphan"), "w1");
  await plane.destroy!("sbx-late-orphan");
  assert.deepEqual(destroyedIds, ["sbx-late-orphan"]);
  assert.equal(leases.size, 0);
});

test("worker plane client manages outbound create fence strictly after claim and API key check", async () => {
  const local = worker("local");

  // 1) 无容量 -> 抛出 WorkerPlaneNoCapacityError 且不得触发 onBeforeOutboundCreate
  let noCapFence = 0;
  const fullClient = createWorkerPlaneOpenSandboxClient({
    createClient() { throw new Error("must not create"); },
    listWorkers: async () => [local],
    claimWorker: async () => null,
    finalizeLease: async () => {},
    recordLease: async () => {},
    lookupLease: async () => null,
    releaseLease: async () => {},
    apiKeyOf: () => "local-key",
  });
  assert.equal(fullClient.managesOutboundCreateFence, true);
  await assert.rejects(
    () => fullClient.create({ ...emptyCreate(), onBeforeOutboundCreate: () => { noCapFence += 1; } }),
    (error) => error instanceof WorkerPlaneNoCapacityError,
  );
  assert.equal(noCapFence, 0);

  // 2) 缺 API key -> 不得触发 onBeforeOutboundCreate，并释放 reservation
  let missingKeyFence = 0;
  const released: string[] = [];
  const missingKeyClient = createWorkerPlaneOpenSandboxClient({
    createClient() { throw new Error("must not create"); },
    listWorkers: async () => [local],
    claimWorker: async () => ({ ...local, reservationId: "reserve-missing-key" }),
    finalizeLease: async () => {},
    recordLease: async () => {},
    lookupLease: async () => null,
    releaseLease: async (id) => { released.push(id); },
    apiKeyOf: () => undefined,
  });
  await assert.rejects(
    () => missingKeyClient.create({ ...emptyCreate(), onBeforeOutboundCreate: () => { missingKeyFence += 1; } }),
    /WORKER_PLANE_API_KEY_MISSING/,
  );
  assert.equal(missingKeyFence, 0);
  assert.deepEqual(released, ["reserve-missing-key"]);

  // 3) 真正发起下游 client.create 前触发围栏，且下游不收到内部回调字段；失败后围栏保持已触发
  const order: string[] = [];
  const failingOutbound = createWorkerPlaneOpenSandboxClient({
    createClient() {
      return {
        create: async (outboundInput) => {
          assert.equal("onBeforeOutboundCreate" in outboundInput, false);
          order.push("downstream_create");
          throw new Error("boom");
        },
        connect: async () => undefined,
        list: async () => [],
      };
    },
    listWorkers: async () => [local],
    claimWorker: async () => ({ ...local, reservationId: "reserve-ok" }),
    finalizeLease: async () => {},
    recordLease: async () => {},
    lookupLease: async () => null,
    releaseLease: async () => {},
    apiKeyOf: () => "local-key",
  });
  await assert.rejects(
    () => failingOutbound.create({ ...emptyCreate(), onBeforeOutboundCreate: () => { order.push("fence"); } }),
    /boom/,
  );
  assert.deepEqual(order, ["fence", "downstream_create"]);
});
