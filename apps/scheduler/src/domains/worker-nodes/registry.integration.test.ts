import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import Fastify from "fastify";
import { inspectDockerSecurity } from "../../opensandbox-security.fixture.js";

process.env.DEEPSONAR_VERSION = "0.5.6";
const identity = { protocolVersion: 1, platformVersion: "0.5.6", deploymentGeneration: "" };
const wireIdentity = { protocol_version: 1, platform_version: "0.5.6", deployment_generation: "" };

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (testDatabaseUrl && !process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN) {
  process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN = `it-${randomUUID()}`;
}

async function seedDispatchWorker(nodeId: string, maxSandboxes: number) {
  const { applyLocalWorkerSeed } = await import("./registry.js");
  const { localWorkerFromEnv } = await import("./model.js");
  await applyLocalWorkerSeed(localWorkerFromEnv({
    nodeId, endpoint: "127.0.0.1:18081", protocol: "http", apiKey: randomUUID(), maxSandboxes,
  }));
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
        nodeId: `${prefix}-remote-b`,
        endpoint: "10.0.0.11:18081",
        apiKey: "worker-b-key",
        capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
      });
      await registerRemoteWorker({ ...identity,
        nodeId: `${prefix}-remote-a`,
        endpoint: "10.0.0.12:18081",
        apiKey: "worker-a-key",
        capacity: { maxSandboxes: 1, memoryMib: 1024, cpu: 1 },
      });
      assert.match(first.nodeToken, /^deepsonar_wnode_/);
      const beat = await heartbeatWorker({ ...identity, token: first.nodeToken, apiKey: "worker-b-key" });
      assert.equal(beat?.id, `${prefix}-remote-b`);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null, "在线远端也不能替代宿主回执");
      for (const id of ids) await seedDispatchWorker(id, 1);

      const picked1 = await claimWorkerForDispatch({ placement: "isolated" });
      const picked2 = await claimWorkerForDispatch({ placement: "isolated" });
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
      const [{ paused: pausedRows }] = await sql<{ paused: number }[]>`
        SELECT count(*)::int AS paused FROM worker_nodes WHERE dispatch_paused_at IS NOT NULL`;
      assert.equal(pausedRows, 0, "请求检查不等于暂停派发");
      await sql`DELETE FROM worker_nodes WHERE id = ${ids[1]!}`;
      const claimed = await claimWorkerForDispatch({ placement: "isolated", now: now + 500 });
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
    } = await import("./registry.js");
    await migrate();

    const prefix = `wnc-${randomUUID().slice(0, 8)}`;
    const nodeId = `${prefix}-cap`;
    try {
      clearWorkerApiKeysForTests();
      await seedDispatchWorker(nodeId, 3);

      const results = await Promise.all(Array.from({ length: 10 }, () => claimWorkerForDispatch({ placement: "isolated" })));
      const won = results.filter((row) => row != null);
      assert.equal(won.length, 3);
      assert.equal(new Set(won.map((row) => row.reservationId)).size, 3);
      const [{ n }] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      assert.equal(n, 3);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);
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
      recordSandboxLease, workerPlaneCandidates, finalizeSandboxLease, clearWorkerApiKeysForTests } = await import("./registry.js");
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
      const candidates = async () => (await workerPlaneCandidates(sql, "admission")).map(node => node.id);
      assert.deepEqual(await candidates(), [nodeId]);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);
      // 维护过程中仍须允许原宿主结算已发出的历史创建。
      const reservationId = `reserve:${randomUUID()}`;
      await recordSandboxLease({ sandboxId: reservationId, workerId: nodeId });
      await sql`UPDATE worker_nodes SET last_heartbeat_at = now() - interval '1 minute' WHERE id = ${nodeId}`;
      await sql`UPDATE platform_upgrade_state SET generation = ${generation}, phase = 'preparing',
        target_version = '0.5.7', runtime_role = 'scheduler', worker_generation_token_hash = ${hashWorkerToken(generationToken)} WHERE id = 'global'`;
      const stale = await heartbeatWorker({ token: original.nodeToken });
      assert.equal(stale?.status, "unavailable");
      assert.ok(stale!.lastHeartbeatAt > Date.now() - 10_000, "fenced authenticated heartbeat retains liveness");
      assert.deepEqual(await candidates(), []);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);
      await assert.rejects(() => registerRemoteWorker({ ...registration, ...next, generationToken }), /paused/);
      // A late provisioning result settles its existing lease during maintenance.
      await finalizeSandboxLease({ reservationId, sandboxId: `${nodeId}-late`, workerId: nodeId });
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
      assert.deepEqual(await candidates(), []);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);
      const enrolled = await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      assert.equal(enrolled.nodeToken, original.nodeToken);
      assert.equal(enrolled.node.deploymentGeneration, generation);
      assert.equal(enrolled.node.status, "online");
      assert.equal(enrolled.node.activeSandboxes, 1);
      assert.equal((await heartbeatWorker({ ...next, generationToken, token: original.nodeToken }))?.status, "online");
      assert.deepEqual(await candidates(), [nodeId]);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null, "代次恢复不能代替权限回执");
      const leases = await sql`SELECT sandbox_id FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      assert.ok(leases.some(row => row.sandbox_id === `${nodeId}-late`));
      // Public release/generation values do not authorize a retired agent.
      assert.equal((await heartbeatWorker({ ...next, token: original.nodeToken }))?.status, "unavailable");
      assert.deepEqual(await candidates(), []);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);
      await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      assert.equal((await heartbeatWorker({ ...next, generationToken: "wrong", token: original.nodeToken }))?.status, "unavailable");
      await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      // A subsequent old heartbeat fences again, and a good heartbeat cannot clear it.
      assert.equal((await heartbeatWorker({ ...identity, token: original.nodeToken }))?.status, "unavailable");
      assert.equal((await heartbeatWorker({ ...next, generationToken, token: original.nodeToken }))?.status, "unavailable");
      assert.deepEqual(await candidates(), []);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);
      await registerRemoteWorker({ ...registration, ...next, generationToken, existingNodeToken: original.nodeToken });
      let pendingClaim: ReturnType<typeof claimWorkerForDispatch> | undefined;
      let settled = false;
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM platform_upgrade_state WHERE id = 'global' FOR UPDATE`;
        pendingClaim = claimWorkerForDispatch({ placement: "isolated" }).finally(() => { settled = true; });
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

  test("#1339 停派落库：一次通过不恢复、失败重计、并发交错结果作废", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const {
      applyWorkerHealthCheck,
      claimWorkerForDispatch,
      clearWorkerApiKeysForTests,
      listDispatchPausedWorkerIds,
      claimWorkerHealthProbe,
    } = await import("./registry.js");
    await migrate();
    const nodeId = `wn-pause-${randomUUID().slice(0, 8)}`;
    // 第二条独立连接：模拟另一个调度器副本在同一时间改状态。
    const otherDb = (await import("postgres")).default(testDatabaseUrl, { max: 1 });
    try {
      clearWorkerApiKeysForTests();
      await seedDispatchWorker(nodeId, 2);
      assert.equal((await claimWorkerForDispatch({ placement: "isolated" }))?.id, nodeId, "未停派时可以领单");

      // 未停派的宿主验证通过：只算「验证过了」，并立即释放探针租约，
      // 否则这台宿主接下来一整个租约窗口都领不到下一次复查。
      const roundOk = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundOk);
      assert.equal(roundOk.paused, false);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundOk, 2), "verified");
      const roundAgain = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundAgain, "未停派宿主验证健康后应能立即再领探针租约");
      // 再用一次健康结果把这份租约还回去，后面的用例才能接着领。
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundAgain, 2), "verified");

      // 不健康：写入停派（这就是另一个调度器/上一进程看到的状态）。
      const round0 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(round0);
      assert.equal(await applyWorkerHealthCheck(nodeId, false, round0, 2), "paused");
      assert.deepEqual(await listDispatchPausedWorkerIds(), [nodeId]);
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null, "库里有停派记录就不能再派新任务");

      // 一次通过只计数，从真实领取入口看仍然领不到。
      const round1 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(round1);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, round1, 2), "counted");
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null, "一次通过不得恢复接单");

      // 夹一次失败要重计：这一次通过又不能顶数。
      const round2 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(round2);
      assert.equal(await applyWorkerHealthCheck(nodeId, false, round2, 2), "paused");
      const round3 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(round3);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, round3, 2), "counted");
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null, "失败之后的第一次通过不算连续通过");

      // 连续第二次通过才解除接单。
      const round4 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(round4);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, round4, 2), "resumed");
      assert.deepEqual(await listDispatchPausedWorkerIds(), []);
      assert.equal((await claimWorkerForDispatch({ placement: "isolated" }))?.id, nodeId, "连续通过后恢复接单");

      // 并发交错 1：检查 A 读到轮次后，副本 B 先写入新失败；A 的「通过」必须作废，
      // 不能只按 id 把 B 刚写的停派清掉。
      const roundA = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundA);
      // 另一副本写新失败，并在自己的检查结束后释放探针租约。
      await otherDb`
        UPDATE worker_nodes SET dispatch_paused_at = now(), dispatch_resume_passes = 0,
          dispatch_check_token = dispatch_check_token + 1, dispatch_probe_started_at = NULL
        WHERE id = ${nodeId}`;
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundA, 2), "stale", "A 的旧轮次结果不得清除 B 的新停派");
      assert.deepEqual(await listDispatchPausedWorkerIds(), [nodeId], "B 写的停派必须保留");
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null);

      // 并发交错 2：恢复之后，恢复前那一轮的失败结果不得再把宿主停派。
      const roundPass1 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundPass1);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundPass1, 2), "counted");
      const roundPass2 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundPass2);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundPass2, 2), "resumed");
      assert.equal(await applyWorkerHealthCheck(nodeId, false, roundPass1, 2), "stale", "恢复前的失败结果不得重新停派");
      assert.deepEqual(await listDispatchPausedWorkerIds(), []);

      // 心跳不会清除停派。
      const round5 = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(round5);
      await applyWorkerHealthCheck(nodeId, false, round5, 2);
      await sql`UPDATE worker_nodes SET last_heartbeat_at = now() WHERE id = ${nodeId}`;
      assert.equal(await claimWorkerForDispatch({ placement: "isolated" }), null, "心跳不得让停派失效");

      // 探针结果未知：宿主级未知标记挡住自动领取，人工清除后才恢复。
      const roundUnknown = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundUnknown);
      const { markWorkerProbeUnknown, markWorkerProbeAttempted, clearWorkerProbeUnknown } = await import("./registry.js");
      assert.equal(await markWorkerProbeUnknown(nodeId, roundUnknown), true);
      assert.equal(
        await claimWorkerHealthProbe(nodeId, 60_000), null,
        "结果未知后谁都不自动建探针，直到人工确认宿主已结束那次创建",
      );
      assert.equal(await clearWorkerProbeUnknown(nodeId, "999999"), false, "迟到的旧清除不能抹掉下一轮未知");
      assert.equal(await clearWorkerProbeUnknown(nodeId, roundUnknown.token), true);
      const resumed = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(resumed, "人工按轮次令牌清除后恢复自动检查");
      // 先把这份租约还掉，后面才有「未持租约」的干净起点。
      const { releaseWorkerHealthProbe } = await import("./registry.js");
      await releaseWorkerHealthProbe(nodeId, resumed);

      // 最小复检间隔必须落库：另一台调度器自己的计时器不能立刻再领一次。
      // 释放租约与写入复检窗口是同一条 UPDATE：另一副本不能在中间领到。
      const roundWindow = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundWindow);
      assert.equal(await releaseWorkerHealthProbe(nodeId, roundWindow, 60_000), true);
      assert.equal(
        await claimWorkerHealthProbe(nodeId, 60_000), null,
        "最小复检窗口写在库上，跨副本也要生效",
      );
      await sql`UPDATE worker_nodes SET dispatch_reprobe_after = now() - interval '1 second' WHERE id = ${nodeId}`;
      const afterWindow = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(afterWindow, "窗口过去后才允许再领");
      await releaseWorkerHealthProbe(nodeId, afterWindow);

      // 已停派宿主的「通过计数」也要写入复检窗口：否则副本 A 记下第一次通过后，
      // 副本 B 能立刻领到第二次并恢复派单。
      const roundWindowPause = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundWindowPause);
      assert.equal(await applyWorkerHealthCheck(nodeId, false, roundWindowPause, 2), "paused");
      const roundWindowFirst = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundWindowFirst);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundWindowFirst, 2, 30_000), "counted");
      assert.equal(
        await claimWorkerHealthProbe(nodeId, 60_000), null,
        "通过计数这一条 UPDATE 也必须写复检窗口，B 不能立刻领第二次",
      );
      await sql`UPDATE worker_nodes SET dispatch_reprobe_after = now() - interval '1 second' WHERE id = ${nodeId}`;
      const roundWindowSecond = await claimWorkerHealthProbe(nodeId, 60_000);
      assert.ok(roundWindowSecond);
      assert.equal(await applyWorkerHealthCheck(nodeId, true, roundWindowSecond, 2, 30_000), "resumed", "窗口到期后第二次通过才恢复派单");
      // 这段用例验证的是复检窗口，清掉它，后面的「创建后崩溃」用例才能按 1ms 租约领取。
      await sql`UPDATE worker_nodes SET dispatch_reprobe_after = NULL WHERE id = ${nodeId}`;

      // 已发起但没写回就退出（A 崩溃）：租约过期也不允许 B 接手。
      const roundSent = await claimWorkerHealthProbe(nodeId, 1);
      assert.ok(roundSent);
      assert.equal(await markWorkerProbeAttempted(nodeId, roundSent), true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(
        await claimWorkerHealthProbe(nodeId, 1), null,
        "已发出的创建请求过期后不证明宿主没有沙箱，必须人工确认",
      );
      // 进程崩在 create 之后、写未知之前：只有 attempted 有值，维护流程也必须能看见并处理。
      assert.equal(await clearWorkerProbeUnknown(nodeId, "999999"), false);
      // 只读入口要能看到卡在哪一轮，维护者据此判断能否清理。
      const { readWorkerProbeState } = await import("./registry.js");
      const stuck = await readWorkerProbeState(nodeId);
      assert.ok(stuck, "worker 存在时必须返回状态");
      assert.ok(stuck!.probe_attempted_at, "已发起未写回的轮次必须可见");
      assert.equal(stuck!.probe_unknown_at, null);
      assert.equal(stuck!.check_token, roundSent.token);
      assert.equal(await readWorkerProbeState("wn-missing"), null);
      assert.equal(await clearWorkerProbeUnknown(nodeId, roundSent.token), true);
      assert.ok(await claimWorkerHealthProbe(nodeId, 60_000), "确认宿主已结束之后恢复自动检查");
    } finally {
      await otherDb.end({ timeout: 5 });
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id = ${nodeId}`;
      await sql`DELETE FROM worker_nodes WHERE id = ${nodeId}`;
      clearWorkerApiKeysForTests();
    }
  });

  test("#1339 真实 PG 双宿主：A 前置 list 报 ECONNREFUSED 停派且不锁 unknown，期间稳定选 B，空闲定时复检两次通过后恢复 A", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("../../db.js");
    const {
      claimWorkerForDispatch,
      clearWorkerApiKeysForTests,
      listDispatchPausedWorkerIds,
      readWorkerProbeState,
    } = await import("./registry.js");
    const { resetWorkerPtyCircuitForTests, workerPtyCircuit } = await import("./pty-circuit.js");
    const {
      probeWorkerHealth,
      resetWorkerHealthProbeStateForTests,
      runPendingWorkerHealthChecks,
      startWorkerHealthCheckLoop,
    } = await import("./health.js");
    await migrate();
    const prefix = `wn-dual-${randomUUID().slice(0, 8)}`;
    const workerA = `${prefix}-a`;
    const workerB = `${prefix}-b`;
    let stopLoop: (() => void) | null = null;
    try {
      clearWorkerApiKeysForTests();
      resetWorkerPtyCircuitForTests();
      resetWorkerHealthProbeStateForTests();
      await seedDispatchWorker(workerA, 2);
      await seedDispatchWorker(workerB, 2);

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
      workerPtyCircuit.recordObservation(workerA, ptyFail, now, randomUUID());
      workerPtyCircuit.recordObservation(workerA, ptyFail, now + 50, randomUUID());

      let hostARefused = true;
      let createCalls = 0;
      const liveProbesA: Array<{ resourceId: string }> = [];
      const createClient = () => ({
        list: async () => {
          if (hostARefused) throw new Error("connect ECONNREFUSED 10.0.0.41:18081");
          return [...liveProbesA];
        },
        create: async () => {
          createCalls += 1;
          const id = `probe-${createCalls}`;
          liveProbesA.push({ resourceId: id });
          return {
            id, inspectSecurity: inspectDockerSecurity,
            runAsync: async () => ({
              getTerminationDiagnostic: () => ({ termination: "process_exit" }),
              async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok" }; },
            }),
            kill: async () => {
              const idx = liveProbesA.findIndex((item) => item.resourceId === id);
              if (idx >= 0) liveProbesA.splice(idx, 1);
            },
            close: async () => undefined,
          };
        },
      }) as never;

      const runCheck = () => runPendingWorkerHealthChecks({
        probe: (workerId, options) => probeWorkerHealth(workerId, 1_000, {
          createClient,
          probeImage: "docker.io/library/busybox@sha256:test",
          beforeCreate: options?.beforeCreate,
        }),
        minReprobeIntervalMs: 10,
      });

      assert.equal(await runCheck(), 1, "A 应完成首轮检查并停派");
      assert.equal(createCalls, 0, "前置 list() 报 ECONNREFUSED 时不得调用 create()");
      const pausedState = await readWorkerProbeState(workerA);
      assert.ok(pausedState?.paused_at, "A 应已落库停派");
      assert.equal(pausedState?.probe_attempted_at, null, "未进入 create() 时 attempted 保持 NULL");
      assert.equal(pausedState?.probe_unknown_at, null, "明确不可达不得误锁 unknown");
      assert.equal(pausedState?.probe_started_at, null, "停派写回后租约已清");
      assert.deepEqual(await listDispatchPausedWorkerIds(), [workerA]);
      assert.deepEqual(workerPtyCircuit.workersNeedingHealthCheck(), [], "落库停派后应清掉内存待检标记");

      // A 停派期间，连续领取任务稳定落在 B。
      const claim1 = await claimWorkerForDispatch({ placement: "isolated" });
      const claim2 = await claimWorkerForDispatch({ placement: "isolated" });
      assert.equal(claim1?.id, workerB, "A 停派后应稳定选 B");
      assert.equal(claim2?.id, workerB, "A 停派后第二次领取仍应选 B");
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;

      // A 恢复：无新任务事件，仅靠定时复检循环连续两次通过后自动恢复接单。
      hostARefused = false;
      stopLoop = startWorkerHealthCheckLoop({ intervalMs: 15, run: runCheck });
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const current = await readWorkerProbeState(workerA);
        if (current && current.paused_at === null) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      stopLoop();
      stopLoop = null;

      const resumedState = await readWorkerProbeState(workerA);
      assert.equal(resumedState?.paused_at, null, "空闲定时复检两次通过后 A 应自动解除停派");
      assert.equal(resumedState?.resume_passes, 0);
      assert.equal(resumedState?.probe_attempted_at, null);
      assert.equal(resumedState?.probe_unknown_at, null);
      assert.equal(createCalls, 2, "恢复需要精确连续两次探针通过");
      assert.deepEqual(await listDispatchPausedWorkerIds(), []);

      const afterResume1 = await claimWorkerForDispatch({ placement: "isolated" });
      const afterResume2 = await claimWorkerForDispatch({ placement: "isolated" });
      assert.deepEqual([afterResume1?.id, afterResume2?.id].sort(), [workerA, workerB].sort(), "A 恢复后应重新参与轮询接单");
    } finally {
      if (stopLoop) stopLoop();
      resetWorkerHealthProbeStateForTests();
      resetWorkerPtyCircuitForTests();
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${prefix}%`}`;
      clearWorkerApiKeysForTests();
    }
  });

  test("countAvailableWorkerPlaneSlots excludes live warm-pool leases, counts inflight/unleased jobs, and lease release notifies", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { default: postgres } = await import("postgres");
    const { migrate, sql } = await import("../../db.js");
    const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
    const {
      clearWorkerApiKeysForTests,
      recordSandboxLease,
      registerWarmPoolLeaseProtectionProvider,
      releaseSandboxLease,
    } = await import("./registry.js");
    await migrate();

    const { readWorkerAdmission } = await import("../../dispatch-worker-capacity.js");
    const countIsolatedSlots = async () => (await readWorkerAdmission(sql)).countAvailableWorkerPlaneSlots("isolated");
    const prefix = `wn-cap-${randomUUID().slice(0, 8)}`;
    const nodeA = `${prefix}-a`;
    const nodePaused = `${prefix}-paused`;
    const projectId = randomUUID();
    const canvasId = `${prefix}-canvas`;
    const unleasedJobId = randomUUID();
    const leasedJobId = randomUUID();
    const receivedNotifications: string[] = [];
    const listenSql = postgres(testDatabaseUrl, { max: 1 });
    let unlisten: (() => Promise<void>) | null = null;
    try {
      clearWorkerApiKeysForTests();
      const listener = await listenSql.listen("deepsonar_jobs", (payload) => {
        receivedNotifications.push(payload);
      });
      unlisten = () => listener.unlisten();

      await seedDispatchWorker(nodeA, 3);
      await seedDispatchWorker(nodePaused, 5);
      await sql`UPDATE worker_nodes SET dispatch_paused_at = now() WHERE id = ${nodePaused}`;
      assert.equal(await countIsolatedSlots(), 3);

      // 真实租约占 1 槽
      await recordSandboxLease({ sandboxId: `${prefix}-real-1`, workerId: nodeA, jobId: leasedJobId, attemptId: randomUUID() });
      assert.equal(await countIsolatedSlots(), 2);

      // 活预热池容器可复用/可驱逐，不阻塞认领容量；在途补池 reserve 行仍计为占用
      await recordSandboxLease({ sandboxId: `${prefix}-warm-live`, workerId: nodeA, jobId: "warm-pool", attemptId: randomUUID() });
      await recordSandboxLease({ sandboxId: `reserve:${prefix}-warm-inflight`, workerId: nodeA, jobId: "warm-pool", attemptId: randomUUID() });
      registerWarmPoolLeaseProtectionProvider(() => ({
        sandboxIds: [`${prefix}-warm-live`],
        idleSandboxIds: [`${prefix}-warm-live`],
        inflightAttemptIds: [],
      }));
      assert.equal(await countIsolatedSlots(), 1);

      // 已 claimed 但尚未写入租约行的 Job 扣减 1 槽；一旦写入租约行就不重复扣减
      const snapshot = { agent_cli: "pi", credential_id: null, credential_provider: null, model: null };
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, ${prefix}, ${sql.json({})})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'cap', ${sql.json({})})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${unleasedJobId}, ${projectId}, ${canvasId}, 'offline_fixture', 'claimed', ${sql.json(snapshot as never)})`;
      assert.equal(await countIsolatedSlots(), 0);

      await recordSandboxLease({ sandboxId: `reserve:${prefix}-unleased-job`, workerId: nodeA, jobId: unleasedJobId, attemptId: randomUUID() });
      assert.equal(await countIsolatedSlots(), 0);

      // 释放租约后必须收到 worker_capacity_available 通知；但 unleasedJobId 仍为 claimed 且已无租约行，槽位仍为 0
      receivedNotifications.length = 0;
      await releaseSandboxLease(`reserve:${prefix}-unleased-job`);
      const deadline1 = Date.now() + 2_000;
      while (!receivedNotifications.includes("worker_capacity_available") && Date.now() < deadline1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(receivedNotifications.includes("worker_capacity_available"));
      assert.equal(await countIsolatedSlots(), 0);

      // unleasedJobId 进入终态后，槽位恢复为 1
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${unleasedJobId}`;
      assert.equal(await countIsolatedSlots(), 1);

      // 释放真实租约后必须再次收到 worker_capacity_available 通知，槽位恢复为 2
      receivedNotifications.length = 0;
      await releaseSandboxLease(`${prefix}-real-1`);
      const deadline2 = Date.now() + 2_000;
      while (!receivedNotifications.includes("worker_capacity_available") && Date.now() < deadline2) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(receivedNotifications.includes("worker_capacity_available"));
      assert.equal(await countIsolatedSlots(), 2);
    } finally {
      registerWarmPoolLeaseProtectionProvider(() => ({ sandboxIds: [], idleSandboxIds: [], inflightAttemptIds: [] }));
      if (unlisten) await unlisten().catch(() => {});
      await listenSql.end({ timeout: 2 }).catch(() => {});
      await sql`DELETE FROM worker_sandbox_leases WHERE worker_id LIKE ${`${prefix}%`}`;
      await sql`DELETE FROM worker_nodes WHERE id LIKE ${`${prefix}%`}`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]).catch(() => {});
      clearWorkerApiKeysForTests();
    }
  });

  after(async () => {
    const { sql } = await import("../../db.js");
    await sql.end({ timeout: 5 });
  });
}
