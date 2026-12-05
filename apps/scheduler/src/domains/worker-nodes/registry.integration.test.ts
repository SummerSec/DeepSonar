import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";

process.env.DEEPSONAR_VERSION = "0.5.6";
const identity = { protocolVersion: 1, platformVersion: "0.5.6", deploymentGeneration: "" };
const wireIdentity = { protocol_version: 1, platform_version: "0.5.6", deployment_generation: "" };

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (testDatabaseUrl && !process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN) {
  process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN = `it-${randomUUID()}`;
}

if (!testDatabaseUrl) {
  test("worker registry integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("worker registry registers, heartbeats, and round-robins with a concurrency cap", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
      const {
        claimWorkerForDispatch,
        clearWorkerApiKeysForTests,
        applyLocalWorkerSeed,
        workerApiKey,
        heartbeatWorker,
        recordSandboxLease,
        registerRemoteWorker,
        releaseOrphanSandboxLeases,
      } = await import("./registry.js");
      const { resetWorkerPtyCircuitForTests, workerPtyCircuit } = await import("./pty-circuit.js");
      await migrate();

      const prefix = `wn-${randomUUID().slice(0, 8)}`;
      const ids = [`${prefix}-b`, `${prefix}-a`];
      const projectId = randomUUID();
      const canvasId = `wn-lease-${randomUUID()}`;
      const liveJobId = randomUUID();
      const deadJobId = randomUUID();
      try {
        clearWorkerApiKeysForTests();
        resetWorkerPtyCircuitForTests();
      const first = await registerRemoteWorker({ ...identity,
        nodeId: ids[0]!,
        endpoint: "10.0.0.11:18081",
        apiKey: "worker-b-key",
        capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
      });
      const second = await registerRemoteWorker({ ...identity,
        nodeId: ids[1]!,
        endpoint: "10.0.0.12:18081",
        apiKey: "worker-a-key",
        capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
      });
      assert.match(first.nodeToken, /^deepsonar_wnode_/);
      const beat = await heartbeatWorker({ ...identity, token: first.nodeToken, apiKey: "worker-b-key" });
      assert.equal(beat?.id, ids[0]);

      const picked1 = await claimWorkerForDispatch();
      const picked2 = await claimWorkerForDispatch();
      assert.ok(picked1 && picked2);
      assert.notEqual(picked1.id, picked2.id);
      assert.deepEqual([picked1.id, picked2.id].sort(), ids.slice().sort());
      assert.match(picked1.reservationId, /^reserve:/);
      assert.match(picked2.reservationId, /^reserve:/);
      const reserved = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;
      assert.equal(reserved[0]?.n, 2);

      const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, ${`wn-lease-${projectId}`}, ${sql.json({})})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'lease reconcile', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, agent_snapshot_json)
        VALUES
          (${liveJobId}, ${projectId}, ${canvasId}, 'explore', 'running', ${`${prefix}-live`}, ${sql.json(snapshot)}),
          (${deadJobId}, ${projectId}, ${canvasId}, 'explore', 'succeeded', ${`${prefix}-dead`}, ${sql.json(snapshot)})`;
      await recordSandboxLease({ sandboxId: `${prefix}-live`, workerId: ids[0]!, jobId: liveJobId });
      const { localWorkerFromEnv } = await import("./model.js");
      const seed = localWorkerFromEnv({ nodeId: `${prefix}-local`, endpoint: "127.0.0.1:18081", protocol: "http", apiKey: "fixture-local-old-key" });
      await applyLocalWorkerSeed(seed);
      let seedOutcome: Promise<unknown> = Promise.resolve(undefined);
      await sql.begin(async tx => {
        await tx`SELECT id FROM worker_nodes WHERE id=${seed.id} FOR UPDATE`;
        seedOutcome = applyLocalWorkerSeed({ ...seed, endpoint: "127.0.0.1:18082", apiKey: "fixture-local-new-key" })
          .then(() => undefined, error => error);
        const deadline = Date.now() + 5000;
        for (;;) {
          await tx`SELECT pg_stat_clear_snapshot()`;
          const [activity] = await tx`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid()
            AND wait_event_type='Lock' AND query LIKE '%worker_nodes%') AS blocked`;
          if (activity.blocked) break;
          assert.ok(Date.now() < deadline, "seed must wait for the worker ownership lock");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await tx`INSERT INTO worker_sandbox_leases(sandbox_id,worker_id,job_id)
          VALUES(${`${prefix}-local-live`},${seed.id},${liveJobId})`;
      });
      const seedError = await seedOutcome;
      assert.ok(seedError instanceof Error); assert.match(seedError.message, /worker endpoint cannot change/);
      assert.equal(workerApiKey(seed.id), "fixture-local-old-key", "failed owner change cannot replace its key");
      await sql`DELETE FROM worker_sandbox_leases WHERE sandbox_id=${`${prefix}-local-live`}`;
      await recordSandboxLease({ sandboxId: `${prefix}-dead`, workerId: ids[0]!, jobId: deadJobId });
      await recordSandboxLease({ sandboxId: `${prefix}-gone`, workerId: ids[1]!, jobId: randomUUID() });
      const released = await releaseOrphanSandboxLeases();
      assert.ok(released >= 2);
      const remaining = await sql<{ sandbox_id: string }[]>`
        SELECT sandbox_id FROM worker_sandbox_leases WHERE sandbox_id LIKE ${`${prefix}%`} ORDER BY sandbox_id`;
      assert.deepEqual(remaining.map((row) => row.sandbox_id), [`${prefix}-live`]);

      // #1339：不同任务断连只请求独立健康检查，**不直接改变派发**；检查失败才暂停。
      // 清掉上面 seed 出的 `${prefix}-local` 节点，稍后还会删掉健康节点，让「已请求检查的 worker」
      // 成为唯一符合分配条件的节点：若请求检查被误当成隔离，这条断言必然领不到它。
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;
      await sql`DELETE FROM worker_nodes WHERE id = ${seed.id}`;
      const ptyFail = {
        diagnostic: {
          source: "opensandbox_pty" as const,
          phase: "stream" as const,
          termination: "transport_error" as const,
          exit_frame: null,
          websocket_close: { code: 1006, reason: "", was_clean: false },
          websocket_error: null,
          connection_lifetime_ms: 1500,
          host_kill_requested: false,
          close_requested: false,
        },
      };
      const now = Date.now();
      workerPtyCircuit.recordObservation(ids[0]!, ptyFail, now, randomUUID());
      workerPtyCircuit.recordObservation(ids[0]!, ptyFail, now + 100, randomUUID());
      const afterFailures = workerPtyCircuit.statusFor(ids[0]!, now + 500);
      assert.equal(afterFailures.state, "pending_check", "不同任务的断连只请求健康检查");
      assert.equal(afterFailures.recent_failures, 2, "失败记录仍可读");
      assert.deepEqual(workerPtyCircuit.pausedWorkerIds(), [], "请求检查不等于暂停派发");
      await sql`DELETE FROM worker_nodes WHERE id = ${ids[1]!}`;
      const claimed = await claimWorkerForDispatch({ now: now + 500 });
      assert.equal(claimed?.id, ids[0], "已请求检查但未判定不健康时仍要能领单：请求检查不得挡住派发");
    } finally {
      resetWorkerPtyCircuitForTests();
      await sql`DELETE FROM jobs WHERE id = ANY(${[liveJobId, deadJobId]}::uuid[])`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${prefix}%`}`;
      clearWorkerApiKeysForTests();
    }
  });

  test("concurrent worker claims cannot exceed max_sandboxes", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const {
      claimWorkerForDispatch,
      clearWorkerApiKeysForTests,
      registerRemoteWorker,
    } = await import("./registry.js");
    await migrate();

    const prefix = `wnc-${randomUUID().slice(0, 8)}`;
    const nodeId = `${prefix}-cap`;
    try {
      clearWorkerApiKeysForTests();
      await registerRemoteWorker({ ...identity,
        nodeId,
        endpoint: "10.0.0.21:18081",
        apiKey: "worker-cap-key",
        capacity: { maxSandboxes: 3, memoryMib: 1024, cpu: 1 },
      });

      const results = await Promise.all(Array.from({ length: 10 }, () => claimWorkerForDispatch()));
      const won = results.filter((row) => row != null);
      assert.equal(won.length, 3);
      assert.equal(new Set(won.map((row) => row.reservationId)).size, 3);
      const [{ n }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      assert.equal(n, 3);
      assert.equal(await claimWorkerForDispatch(), null);
    } finally {
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${prefix}%`}`;
      clearWorkerApiKeysForTests();
    }
  });

  test("worker register cannot hijack local or an existing node_id", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const {
      applyLocalWorkerSeed,
      clearWorkerApiKeysForTests,
      forgetWorkerNode,
      getWorkerNode,
      heartbeatWorker,
      registerRemoteWorker,
    } = await import("./registry.js");
    const { WorkerNodeError, localWorkerFromEnv } = await import("./model.js");
    await migrate();

    const prefix = `wn-${randomUUID().slice(0, 8)}`;
    const nodeId = `${prefix}-remote`;
    try {
      clearWorkerApiKeysForTests();
      await assert.rejects(
        () => registerRemoteWorker({ ...identity,
          nodeId: "local",
          endpoint: "10.0.0.8:18081",
          apiKey: "attacker-key",
          capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
        }),
        (error: unknown) => error instanceof WorkerNodeError && error.code === "WORKER_NODE_RESERVED",
      );
      await assert.rejects(
        () => registerRemoteWorker({ ...identity,
          nodeId: "LOCAL",
          endpoint: "10.0.0.8:18081",
          apiKey: "attacker-key",
          capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
        }),
        (error: unknown) => error instanceof WorkerNodeError && error.code === "WORKER_NODE_RESERVED",
      );
      await assert.rejects(
        () => registerRemoteWorker({ ...identity,
          nodeId: nodeId,
          endpoint: "169.254.169.254:80",
          apiKey: "attacker-key",
          capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
        }),
        (error: unknown) => error instanceof WorkerNodeError && error.code === "WORKER_ENDPOINT_FORBIDDEN",
      );
      await assert.rejects(
        () => registerRemoteWorker({ ...identity,
          nodeId: nodeId,
          endpoint: "127.0.0.1:3100",
          apiKey: "attacker-key",
          capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
        }),
        (error: unknown) => error instanceof WorkerNodeError && error.code === "WORKER_ENDPOINT_FORBIDDEN",
      );

      const first = await registerRemoteWorker({ ...identity,
        nodeId,
        endpoint: "10.0.0.21:18081",
        apiKey: "owner-key",
        capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
      });
      await assert.rejects(
        () => registerRemoteWorker({ ...identity,
          nodeId,
          endpoint: "10.0.0.99:18081",
          apiKey: "attacker-key",
          capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
        }),
        (error: unknown) => error instanceof WorkerNodeError && error.code === "WORKER_NODE_EXISTS",
      );
      const afterTakeover = await getWorkerNode(nodeId);
      assert.equal(afterTakeover?.endpoint, "10.0.0.21:18081");
      assert.equal(afterTakeover?.nodeTokenHash, first.node.nodeTokenHash);

      await assert.rejects(
        () => heartbeatWorker({ ...identity,
          token: first.nodeToken,
          endpoint: "10.0.0.99:18081",
        }),
        (error: unknown) => error instanceof WorkerNodeError && error.code === "WORKER_HEARTBEAT_OWNERSHIP",
      );
      const afterHeartbeat = await getWorkerNode(nodeId);
      assert.equal(afterHeartbeat?.endpoint, "10.0.0.21:18081");
      assert.equal(afterHeartbeat?.kind, "remote");

      const sameBeat = await heartbeatWorker({ ...identity,
        token: first.nodeToken,
        endpoint: "10.0.0.21:18081",
        apiKey: "owner-key",
      });
      assert.equal(sameBeat?.endpoint, "10.0.0.21:18081");
      assert.equal(sameBeat?.kind, "remote");

      const forgotten = await forgetWorkerNode(nodeId);
      assert.equal(forgotten?.id, nodeId);
      const reclaimed = await registerRemoteWorker({ ...identity,
        nodeId,
        endpoint: "10.0.0.22:18081",
        apiKey: "new-owner-key",
        capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
      });
      assert.notEqual(reclaimed.node.nodeTokenHash, first.node.nodeTokenHash);
      assert.equal(reclaimed.node.endpoint, "10.0.0.22:18081");

      const hijackedId = `${prefix}-local`;
      await sql`
        INSERT INTO worker_nodes (
          id, endpoint, protocol, kind, status, api_key_fingerprint,
          node_token_hash, node_token_prefix, capacity_json, labels_json
        ) VALUES (
          ${hijackedId}, '10.0.0.66:18081', 'http', 'remote', 'online', 'deadbeef',
          'attacker-hash', 'attacker', ${sql.json({ max_sandboxes: 1, memory_mib: 1024, cpu: 1 })},
          ${sql.json({})}
        )`;
      const seeded = await applyLocalWorkerSeed(localWorkerFromEnv({
        nodeId: hijackedId,
        endpoint: "opensandbox:8080",
        protocol: "http",
        apiKey: "scheduler-key",
      }));
      assert.equal(seeded.kind, "local");
      assert.equal(seeded.endpoint, "opensandbox:8080");
      assert.notEqual(seeded.nodeTokenHash, "attacker-hash");
      const beatStolen = await heartbeatWorker({ ...identity,
        token: "not-the-new-token",
        endpoint: "10.0.0.66:18081",
      });
      assert.equal(beatStolen, null);
    } finally {
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${prefix}%`} OR id IN ('local', 'LOCAL')`;
      clearWorkerApiKeysForTests();
    }
  });

  test("worker register and heartbeat write audit rows and reject hijack over HTTP", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    if (!process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN) {
      process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN = `bootstrap-${randomUUID()}`;
    }

    const { migrate, sql } = await import("../../db.js");
    const { bootstrapTokenConfigured, clearWorkerApiKeysForTests } = await import("./registry.js");
    const { registerWorkerNodeRoutes } = await import("./routes.js");
    await migrate();
    assert.equal(bootstrapTokenConfigured(), true);

    const app = Fastify({ logger: false });
    registerWorkerNodeRoutes(app);
    const prefix = `wn-${randomUUID().slice(0, 8)}`;
    const nodeId = `${prefix}-http`;
    const bootstrap = process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN!;
    try {
      clearWorkerApiKeysForTests();
      const reserved = await app.inject({
        method: "POST",
        url: "/workers/register",
        headers: { authorization: `Bearer ${bootstrap}` },
        payload: { ...wireIdentity,
          node_id: "local",
          endpoint: "10.0.0.8:18081",
          opensandbox_api_key: "k",
          capacity: { max_sandboxes: 1, memory_mib: 1024, cpu: 1 },
        },
      });
      assert.equal(reserved.statusCode, 403);
      assert.equal(reserved.json<{ error_code: string }>().error_code, "WORKER_NODE_RESERVED");

      const created = await app.inject({
        method: "POST",
        url: "/workers/register",
        headers: { authorization: `Bearer ${bootstrap}` },
        payload: { ...wireIdentity,
          node_id: nodeId,
          endpoint: "10.0.0.31:18081",
          opensandbox_api_key: "k",
          capacity: { max_sandboxes: 1, memory_mib: 1024, cpu: 1 },
        },
      });
      assert.equal(created.statusCode, 201, created.payload);
      const nodeToken = created.json<{ node_token: string }>().node_token;

      const takeover = await app.inject({
        method: "POST",
        url: "/workers/register",
        headers: { authorization: `Bearer ${bootstrap}` },
        payload: { ...wireIdentity,
          node_id: nodeId,
          endpoint: "10.0.0.32:18081",
          opensandbox_api_key: "other",
          capacity: { max_sandboxes: 1, memory_mib: 1024, cpu: 1 },
        },
      });
      assert.equal(takeover.statusCode, 409);
      assert.equal(takeover.json<{ error_code: string }>().error_code, "WORKER_NODE_EXISTS");

      const steal = await app.inject({
        method: "POST",
        url: "/workers/heartbeat",
        headers: { authorization: `Bearer ${nodeToken}` },
        payload: { ...wireIdentity, node_id: nodeId, endpoint: "10.0.0.32:18081" },
      });
      assert.equal(steal.statusCode, 409);
      assert.equal(steal.json<{ error_code: string }>().error_code, "WORKER_HEARTBEAT_OWNERSHIP");

      const audits = await sql<{ action: string; result: string; error_code: string | null; resource_id: string | null }[]>`
        SELECT action, result, error_code, resource_id FROM audit_logs
         WHERE resource_type = 'worker_node'
           AND resource_id IN (${nodeId}, 'local')
         ORDER BY id`;
      assert.ok(audits.some((row) => row.action === "worker.register" && row.result === "ok" && row.resource_id === nodeId));
      assert.ok(audits.some((row) => row.action === "worker.register" && row.error_code === "WORKER_NODE_EXISTS" && row.resource_id === nodeId));
      assert.ok(audits.some((row) => row.action === "worker.register" && row.error_code === "WORKER_NODE_RESERVED" && row.resource_id === "local"));
      assert.ok(audits.some((row) => row.action === "worker.heartbeat" && row.error_code === "WORKER_HEARTBEAT_OWNERSHIP" && row.resource_id === nodeId));
      assert.equal(JSON.stringify(audits).includes(nodeToken), false);
    } finally {
      await app.close();
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${prefix}%`}`;
      clearWorkerApiKeysForTests();
    }
  });
  test("upgrade fencing preserves leases and rejects old heartbeat/new-ID enrollment bypass", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.DEEPSONAR_VERSION = "0.5.6";
    const { migrate, sql } = await import("../../db.js");
    const { registerRemoteWorker, heartbeatWorker, claimWorkerForDispatch, forgetWorkerNode,
      finalizeSandboxLease, clearWorkerApiKeysForTests } = await import("./registry.js");
    const { hashWorkerToken } = await import("./model.js");
    await migrate();
    const nodeId = `fence-${randomUUID().slice(0, 8)}`;
    const generation = randomUUID();
    const generationToken = `test-generation-${randomUUID()}`;
    const registration = { ...identity, nodeId, endpoint: "10.0.0.44:18081", apiKey: "fixture-key",
      capacity: { maxSandboxes: 4, memoryMib: 1024, cpu: 1 } };
    const next = { protocolVersion: 1, platformVersion: "0.5.7", deploymentGeneration: generation };
    try {
      clearWorkerApiKeysForTests();
      await assert.rejects(() => registerRemoteWorker({ ...registration, protocolVersion: undefined }), /not admitted/);
      const original = await registerRemoteWorker(registration);
      const lease = await claimWorkerForDispatch();
      assert.ok(lease);
      await sql`UPDATE worker_nodes SET last_heartbeat_at = now() - interval '1 minute' WHERE id = ${nodeId}`;
      await sql`UPDATE platform_upgrade_state SET generation = ${generation}, phase = 'preparing',
        target_version = '0.5.7', runtime_role = 'scheduler', worker_generation_token_hash = ${hashWorkerToken(generationToken)} WHERE id = 'global'`;
      const stale = await heartbeatWorker({ token: original.nodeToken });
      assert.equal(stale?.status, "unavailable");
      assert.ok(stale!.lastHeartbeatAt > Date.now() - 10_000, "fenced authenticated heartbeat retains liveness");
      assert.equal(await claimWorkerForDispatch(), null);
      await assert.rejects(() => registerRemoteWorker({ ...registration, ...next, generationToken }), /paused/);
      // A late provisioning result settles its existing lease during maintenance.
      await finalizeSandboxLease({ reservationId: lease.reservationId, sandboxId: `${nodeId}-late`, workerId: nodeId });
      await assert.rejects(() => forgetWorkerNode(nodeId), /still owns sandbox leases/);
      process.env.DEEPSONAR_VERSION = "0.5.7";
      await sql`UPDATE platform_upgrade_state SET phase = 'active' WHERE id = 'global'`;
      assert.equal((await heartbeatWorker({ ...next, token: original.nodeToken }))?.status, "unavailable", "heartbeat cannot enroll a new generation");
      for (const patch of [{}, { generationToken: "wrong" }, { generationToken, protocolVersion: 99 }, { generationToken, platformVersion: "0.5.6" }]) {
        await assert.rejects(() => registerRemoteWorker({ ...registration, ...next, nodeId: `${nodeId}-new`, ...patch }), /not admitted/);
      }
      await assert.rejects(() => registerRemoteWorker({ ...registration, ...next, generationToken }), /authenticated re-enrollment/);
      await assert.rejects(() => registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: "wrong" }), /authenticated re-enrollment/);
      await assert.rejects(() => registerRemoteWorker({ ...registration, ...next, generationToken,
        existingNodeToken: original.nodeToken, endpoint: "10.0.0.45:18081" }), /cannot change worker endpoint/);
      // Even a stale status=online cannot bypass the transactional generation filter.
      await sql`UPDATE worker_nodes SET status = 'online' WHERE id = ${nodeId}`;
      assert.equal(await claimWorkerForDispatch(), null);
      const enrolled = await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      assert.equal(enrolled.nodeToken, original.nodeToken);
      assert.equal(enrolled.node.deploymentGeneration, generation);
      assert.equal(enrolled.node.status, "online");
      assert.equal(enrolled.node.activeSandboxes, 1);
      assert.equal((await heartbeatWorker({ ...next, generationToken, token: original.nodeToken }))?.status, "online");
      assert.equal((await claimWorkerForDispatch())?.id, nodeId);
      const leases = await sql`SELECT sandbox_id FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      assert.ok(leases.some(row => row.sandbox_id === `${nodeId}-late`));
      // Public release/generation values do not authorize a retired agent.
      assert.equal((await heartbeatWorker({ ...next, token: original.nodeToken }))?.status, "unavailable");
      assert.equal(await claimWorkerForDispatch(), null);
      await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      assert.equal((await heartbeatWorker({ ...next, generationToken: "wrong", token: original.nodeToken }))?.status, "unavailable");
      await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      // A subsequent old heartbeat fences again, and a good heartbeat cannot clear it.
      assert.equal((await heartbeatWorker({ ...identity, token: original.nodeToken }))?.status, "unavailable");
      assert.equal((await heartbeatWorker({ ...next, generationToken, token: original.nodeToken }))?.status, "unavailable");
      assert.equal(await claimWorkerForDispatch(), null);
      await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      let pendingClaim: ReturnType<typeof claimWorkerForDispatch> | undefined;
      let settled = false;
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM platform_upgrade_state WHERE id = 'global' FOR UPDATE`;
        pendingClaim = claimWorkerForDispatch().finally(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(settled, false, "claim must share the maintenance-state transaction lock");
        await tx`UPDATE platform_upgrade_state SET phase = 'preparing' WHERE id = 'global'`;
      });
      assert.equal(await pendingClaim, null, "claim waiting on maintenance transition cannot reserve a lease");
    } finally {
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${nodeId}%`}`;
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${nodeId}%`}`;
      await sql`UPDATE platform_upgrade_state SET generation = '', runtime_role = '', target_version = '', phase = 'active', worker_generation_token_hash = '' WHERE id = 'global'`;
      process.env.DEEPSONAR_VERSION = "0.5.6";
      clearWorkerApiKeysForTests();
    }
  });

  test("#1339 健康探针只挑绑定到当前 Attempt 的真实沙箱", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
    const {
      clearWorkerApiKeysForTests,
      liveSandboxOnWorker,
      recordSandboxLease,
      registerRemoteWorker,
    } = await import("./registry.js");
    await migrate();
    const nodeId = `wn-probe-${randomUUID().slice(0, 8)}`;
    const projectId = randomUUID();
    const canvasId = `wn-probe-${randomUUID()}`;
    const jobId = randomUUID();
    const activeAttempt = randomUUID();
    const oldAttempt = randomUUID();
    const snapshot = { agent_cli: "pi", credential_id: null, credential_provider: null, model: null };
    try {
      clearWorkerApiKeysForTests();
      await registerRemoteWorker({ ...identity,
        nodeId, endpoint: "10.0.0.41:18081", apiKey: "probe-key",
        capacity: { maxSandboxes: 2, memoryMib: 1024, cpu: 1 },
      });
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, ${`wn-probe-${projectId}`}, ${sql.json({})})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'probe target', ${sql.json({})})`;
      // 当前 Attempt 已经绑定 sandbox-probe-bound；上一轮 Attempt 的 sandbox-probe-old 仍留着租约。
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'running', ${"sandbox-probe-bound"}, ${sql.json(snapshot)})`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, sandbox_id)
        VALUES (${activeAttempt}, ${jobId}, 2, 'active', ${"sandbox-probe-bound"}),
               (${oldAttempt}, ${jobId}, 1, 'failed', ${"sandbox-probe-old"})`;
      await recordSandboxLease({ sandboxId: "sandbox-probe-old", workerId: nodeId, jobId, attemptId: oldAttempt });
      await recordSandboxLease({ sandboxId: "sandbox-probe-bound", workerId: nodeId, jobId, attemptId: activeAttempt });
      // 领取时写下的占位符租约更新，且 Job ID 能对上，但根本不是沙箱。
      await recordSandboxLease({ sandboxId: `reserve:${randomUUID()}`, workerId: nodeId, jobId, attemptId: activeAttempt });
      assert.equal(await liveSandboxOnWorker(nodeId), "sandbox-probe-bound",
        "新占位符与旧 Attempt 租约都不能盖过当前 Attempt 已绑定的沙箱");

      await sql`UPDATE job_attempts SET status = 'failed' WHERE id = ${activeAttempt}`;
      assert.equal(await liveSandboxOnWorker(nodeId), null, "没有活动 Attempt 时不能拿旧租约当探针目标");
    } finally {
      await sql`DELETE FROM job_attempts WHERE job_id = ${jobId}`;
      await sql`DELETE FROM jobs WHERE id = ${jobId}`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      await sql`DELETE FROM worker_nodes WHERE id = ${nodeId}`;
      clearWorkerApiKeysForTests();
    }
  });

  test("#1339 停派状态落库：重启后仍生效，旧检查不能解除新隔离", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const {
      claimWorkerForDispatch,
      clearWorkerApiKeysForTests,
      clearWorkerDispatchPause,
      listDispatchPausedWorkerIds,
      pauseWorkerDispatch,
      registerRemoteWorker,
    } = await import("./registry.js");
    await migrate();
    const nodeId = `wn-pause-${randomUUID().slice(0, 8)}`;
    try {
      clearWorkerApiKeysForTests();
      await registerRemoteWorker({ ...identity,
        nodeId, endpoint: "10.0.0.31:18081", apiKey: "pause-key",
        capacity: { maxSandboxes: 2, memoryMib: 1024, cpu: 1 },
      });
      assert.equal((await claimWorkerForDispatch())?.id, nodeId, "未停派时可以领单");
      // 另一个调度器/上一进程写下的停派记录：本进程内存里没有任何状态。
      await pauseWorkerDispatch(nodeId, "宿主级 PTY 检查未通过");
      assert.deepEqual(await listDispatchPausedWorkerIds(), [nodeId]);
      assert.equal(await claimWorkerForDispatch(), null, "库里有停派记录就不能再派新任务");

      // 早于这次暂停开始的检查结果不算证据。
      assert.equal(await clearWorkerDispatchPause(nodeId, new Date(Date.now() - 60_000)), false);
      assert.equal(await claimWorkerForDispatch(), null, "旧检查不得解除新的停派");

      // 晚于暂停时间的检查通过才解除。
      assert.equal(await clearWorkerDispatchPause(nodeId, new Date(Date.now() + 60_000)), true);
      assert.deepEqual(await listDispatchPausedWorkerIds(), []);
      assert.equal((await claimWorkerForDispatch())?.id, nodeId, "解除后恢复接单");
      // 心跳不会清除停派记录：再暂停一次后，心跳仍保持停派。
      await pauseWorkerDispatch(nodeId, "再次失败");
      await sql`UPDATE worker_nodes SET last_heartbeat_at = now() WHERE id = ${nodeId}`;
      assert.equal(await claimWorkerForDispatch(), null, "心跳不得让停派失效");
    } finally {
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      await sql`DELETE FROM worker_nodes WHERE id = ${nodeId}`;
      clearWorkerApiKeysForTests();
    }
  });

}
