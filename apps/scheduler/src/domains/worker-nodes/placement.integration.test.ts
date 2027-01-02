import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { inspectDockerSecurity } from "../../opensandbox-security.fixture.js";
import type { WorkerJob } from "../../dispatch-worker-capacity.js";
import { CleanSandboxPool, OpenSandboxRunner, WorkerPlaneNoCapacityError, type OpenSandboxClient, type OpenSandboxCreateInput, type ProvisionInput } from "@deepsonar/runtime-sandbox";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
const gatewayIp = "10.42.0.19";
const endpoint = "10.42.0.8:18081";
const gatewayWorker = `gateway-${randomUUID()}`;

// 只替代外部 OpenSandbox 传输；选点、预留、网关校验、移交与销毁均走生产实现。
function sandboxTransport(domain: string, creates: OpenSandboxCreateInput[], commands: string[], resolvedIp = gatewayIp): OpenSandboxClient {
  const live = new Map<string, { jobId: string; attemptId: string }>();
  return {
    async create(input) {
      if (input.metadata["deepsonar.job"] !== "warm-pool") assert.equal(domain, endpoint);
      creates.push(input);
      const id = randomUUID();
      live.set(id, { jobId: input.metadata["deepsonar.job"]!, attemptId: input.metadata["deepsonar.attempt"]! });
      return {
        id,
        inspectSecurity: inspectDockerSecurity,
        async run(command) {
          commands.push(command);
          if (command.includes("tool-manifest.json")) return { exitCode: 0, stdout: '{"contract":"deepsonar.runtime/v1"}', stderr: "" };
          if (command.includes("/_deepsonar_health")) return { exitCode: 0, stdout: resolvedIp, stderr: "" };
          if (command === "printf ready") return { exitCode: 0, stdout: "ready", stderr: "" };
          if (command === "true") return { exitCode: 0, stdout: "", stderr: "" };
          throw new Error(`出现非预期的沙箱操作：${command}`);
        },
        async runAsync() { throw new Error("未请求 PTY"); },
        async readFile() { throw new Error("未请求读文件"); },
        async writeFile() { throw new Error("未请求写文件"); },
        async getState() { return "running"; },
        async kill() { live.delete(id); },
        async close() {},
      };
    },
    async connect() { return undefined; },
    async destroy(id) { live.delete(id); },
    async list(filter) {
      return [...live].filter(([, owner]) => (!filter?.jobId || owner.jobId === filter.jobId)
        && (!filter?.attemptId || owner.attemptId === filter.attemptId))
        .map(([resourceId, owner]) => ({ resourceId, ...owner, state: "running" }));
    },
  };
}

if (testDatabaseUrl) test("#2036 真实领单与 Worker 租约按同一网络和本地资源约束分配", async t => {
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.AGENT_MODE = "real";
  process.env.SANDBOX_PROVIDER = "opensandbox";
  process.env.DEEPSONAR_VERSION = "0.5.6";
  process.env.DEEPSONAR_WORKER_GATEWAYS = `${gatewayWorker}=${gatewayIp}`;
  const { migrate, sql } = await import("../../db.js");
  const { claimPendingJobs } = await import("../../dispatcher.js");
  const { hasHumanOrRepairBoundary } = await import("../job-control/human-continuation-dispatch.js");
  const { localWorkerFromEnv } = await import("./model.js");
  const { createWorkerPlaneOpenSandboxClient } = await import("./multiplex-client.js");
  const registry = await import("./registry.js");
  const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
  await migrate();
  const project = randomUUID();
  const canvas = randomUUID();
  const local = `local-${project}`;
  const plain = `plain-${project}`;
  const workers = [local, plain, gatewayWorker];
  const identity = { protocolVersion: 1, platformVersion: "0.5.6", deploymentGeneration: "" };
  const capacity = { maxSandboxes: 1, memoryMib: 2048, cpu: 2 };
  const [{ rules_json: original }] = await sql`SELECT rules_json FROM global_settings WHERE id='global'`;
  const jobIds = new Set<string>();
  const enqueue = async (priority: number, egress = false, volume = false) => {
    const id = randomUUID();
    const snapshot = {
      name: "audit", agent_cli: "pi", credential_id: randomUUID(), credential_provider: "anthropic", model: "worker-placement",
      network_policy: { allow_egress: egress },
      workspace_snapshots: volume ? [{
        snapshot_id: randomUUID(), project_id: project, canvas_id: canvas, kind: "source_baseline", snapshot_version: 1,
        content_sha256: "a".repeat(64), manifest_sha256: "b".repeat(64), archive_bytes: 1, unpacked_bytes: 1,
        file_count: 1, mount_path: "/workspace/.deepsonar/snapshots/source_baseline",
      }] : [],
    };
    await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
      VALUES (${id}, ${project}, ${canvas}, 'audit', 'pending', ${priority}, ${sql.json(snapshot)})`;
    jobIds.add(id);
    return id;
  };
  const claim = async () => (await claimPendingJobs()).filter(row => jobIds.has(row.id));
  try {
    await sql`UPDATE global_settings SET rules_json = ${sql.json({ maxGlobalJobs: 16, maxJobsPerProject: 16, maxConcurrentProvisioning: 8 })} WHERE id='global'`;
    await sql`INSERT INTO projects (id,name) VALUES (${project}, ${project})`;
    await sql`INSERT INTO canvases (id,project_id,title) VALUES (${canvas},${project},'节点准入')`;
    await registry.applyLocalWorkerSeed(localWorkerFromEnv({ nodeId: local, endpoint: "127.0.0.1:18081", protocol: "http", apiKey: randomUUID(), ...capacity }));
    await registry.recordSandboxLease({ sandboxId: project, workerId: local });
    await registry.registerRemoteWorker({ ...identity, nodeId: plain, endpoint: "10.42.0.7:18081", apiKey: randomUUID(), capacity });
    const waiting = await enqueue(90, false, true);
    const restricted = await enqueue(80);

    const addHumanBoundary = async (jobId: string) => {
      const previous = randomUUID();
      await sql`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase) VALUES (${previous},${jobId},1,'interrupted','interrupted')`;
      await sql`INSERT INTO events(job_id,event_id,job_seq,type,attempt_id) VALUES (${jobId},'human',1,'human_request',${previous})`;
      await sql`INSERT INTO human_requests(id,source_event_id,project_id,canvas_id,job_id,attempt_id,status,payload_json)
        VALUES (${randomUUID()},'human',${project},${canvas},${jobId},${previous},'answered','{}')`;
      assert.ok(await hasHumanOrRepairBoundary(sql, jobId));
    };
    await addHumanBoundary(waiting);
    await t.test("本地满载、远端未声明网关时，重复唤醒不创建新 Attempt", async () => {
      for (let i = 0; i < 3; i++) assert.deepEqual(await claim(), []);
      assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id IN (${waiting},${restricted})`).length, 1);
    });
    const remote = await registry.registerRemoteWorker({ ...identity, nodeId: gatewayWorker, endpoint, apiKey: randomUUID(), capacity,
      labels: { gateway_ipv4: gatewayIp } });
    const assets = await enqueue(98);
    await t.test("网关节点不能接收有宿主审计或共享卷的任务", async () => {
      const audited = await enqueue(99, true);
      await sql`UPDATE jobs SET agent_snapshot_json = agent_snapshot_json || ${sql.json({
        platform_tools: ["request_shared_asset"], shared_assets_catalog_summary: { total_count: 2 },
      })}::jsonb WHERE id=${assets}`;
      const { readWorkerAdmission } = await import("../../dispatch-worker-capacity.js");
      const gate = await readWorkerAdmission(sql);
      const jobs = await sql<WorkerJob[]>`SELECT * FROM jobs WHERE id IN (${audited}, ${assets})`;
      assert.equal(jobs.length, 2);
      for (const job of jobs) assert.equal(await gate.placementFor(job), "local");
      await sql`DELETE FROM jobs WHERE id = ${audited}`;
    });
    const creates: OpenSandboxCreateInput[] = [];
    const commands: string[] = [];
    const client = createWorkerPlaneOpenSandboxClient({ createClient(connection) {
      assert.equal(connection.useServerProxy, true);
      return sandboxTransport(connection.domain, creates, commands);
    } });
    const gateway = { bind: async () => assert.fail("远端不得调用本机 Docker 网关") };
    const runner = new OpenSandboxRunner(client, gateway);
    const provision = (jobId: string, attemptId: string, network: ProvisionInput["network"]): ProvisionInput => ({
      jobId, attemptId, network, image: `fixture@sha256:${"a".repeat(64)}`, gatewayUpstreamUrl: "http://scheduler:3100/gateway",
      limits: { cpu: 1, memoryMiB: 1024, pidsLimit: 128, capDropAll: true, noNewPrivileges: true },
    });
    for (const network of ["restricted", "egress"] as const) {
      await t.test(`${network} 跳过本地独占任务，并发领单不重复占用远端唯一槽位`, async () => {
        if (network === "egress") {
          await sql`INSERT INTO project_traffic_audit_policies(project_id,enabled,allow_tls_decryption) VALUES (${project},false,false)`;
        }
        const target = network === "restricted" ? restricted : await enqueue(100, true);
        const extra = await enqueue(10);
        const rows = (await Promise.all([claim(), claim()])).flat();
        assert.deepEqual(rows.map(row => row.id), [target]);
        assert.deepEqual(await claim(), []);
        commands.length = 0;
        assert.equal(await registry.claimWorkerForDispatch({ jobId: "warm-pool", placement: "gateway" }), null);
        const handle = await runner.provision(provision(target, rows[0]!.attemptId, network));
        assert.equal(await registry.lookupSandboxLease(handle.sandboxId), gatewayWorker);
        assert.deepEqual(creates.at(-1)?.networkPolicy, network === "egress" ? { defaultAction: "allow", egress: [] }
          : { defaultAction: "deny", egress: [{ action: "allow", target: "deepsonar-gateway-proxy" }] });
        assert.ok(commands.some(command => command.includes("/_deepsonar_health")));
        assert.equal((await (await runner.ensureHost(handle)).run("printf ready")).stdout, "ready");
        await sql`UPDATE jobs SET status='running' WHERE id=${target}`;
        assert.deepEqual(await claim(), []);
        await runner.destroy(handle);
        assert.equal(await registry.lookupSandboxLease(handle.sandboxId), null);
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${target}`;
        await sql`DELETE FROM jobs WHERE id=${extra}`;
      });
    }
    await t.test("来宾解析到其它地址时准备失败，回收原宿主租约且不调用本机网关", async () => {
      const target = await enqueue(100);
      const rows = await claim();
      assert.deepEqual(rows.map(row => row.id), [target]);
      const wrongDns = createWorkerPlaneOpenSandboxClient({
        createClient: connection => sandboxTransport(connection.domain, creates, [], "10.42.0.20"),
      });
      const isolated = new OpenSandboxRunner(wrongDns, gateway);
      await assert.rejects(isolated.provision(provision(target, rows[0]!.attemptId, "restricted")), /远端沙箱无法确认/);
      assert.equal((await sql`SELECT worker_id FROM worker_sandbox_leases WHERE job_id=${target}`).length, 0);
      await sql`UPDATE jobs SET status='failed' WHERE id=${target}`;
    });
    const protectPool = (pool: CleanSandboxPool) => registry.registerWarmPoolLeaseProtectionProvider(() => ({
      ...pool.listProtectedLeaseHandles(), idleSandboxIds: pool.listIdleSandboxIds(),
    }));
    const clearPool = () => registry.registerWarmPoolLeaseProtectionProvider(() => ({
      sandboxIds: [], idleSandboxIds: [], inflightAttemptIds: [],
    }));
    await t.test("过期预热占满网关唯一槽时，人工续做等待慢销毁释放租约后冷创建", async () => {
      let now = Date.now();
      const slow = createWorkerPlaneOpenSandboxClient({
        createClient: connection => sandboxTransport(connection.domain, [], []),
      });
      const destroy = slow.destroy!;
      let delayed: Promise<void> | undefined;
      slow.destroy = id => {
        delayed = new Promise<void>(resolve => setTimeout(resolve, 150)).then(() => destroy(id));
        return delayed;
      };
      const pool = new CleanSandboxPool(slow, {
        maxSizePerBucket: 1, maxTotalSize: 1, idleTtlMs: 1000, now: () => now, sweepIntervalMs: 0,
      });
      protectPool(pool);
      const target = await enqueue(100);
      try {
        await addHumanBoundary(target);
        const input = provision(target, randomUUID(), "restricted");
        assert.equal(await pool.warm(input), 1);
        const [expired] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(expired!), gatewayWorker);
        now += 1001;
        const claimed = await claim();
        assert.deepEqual(claimed.map(row => row.id), [target]);
        const warmRunner = new OpenSandboxRunner(slow, gateway, { warmPool: pool });
        const handle = await warmRunner.provision({ ...input, attemptId: claimed[0]!.attemptId });
        assert.ok(delayed);
        assert.equal(await registry.lookupSandboxLease(expired!), null);
        assert.ok(!pool.listProtectedLeaseHandles().sandboxIds.includes(expired!));
        assert.notEqual(handle.sandboxId, expired);
        assert.equal(await registry.lookupSandboxLease(handle.sandboxId), gatewayWorker);
        assert.equal((await sql`SELECT status FROM jobs WHERE id=${target}`)[0]?.status, "claimed");
        assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${target}`).length, 2);
        await warmRunner.destroy(handle);
      } finally {
        await delayed;
        await pool.close();
        clearPool();
        await sql`DELETE FROM events WHERE job_id=${target}`;
        await sql`DELETE FROM jobs WHERE id=${target}`;
      }
    });
    await t.test("本机无余量时，本地卷冷创建不驱逐远端预热", async () => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
      protectPool(pool);
      const input = provision(randomUUID(), randomUUID(), "restricted");
      try {
        assert.equal(await pool.warm(input), 1);
        const [remoteId] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(remoteId!), gatewayWorker);
        const warmRunner = new OpenSandboxRunner(client, gateway, { warmPool: pool });
        await assert.rejects(warmRunner.provision({ ...input, workspaceSnapshotMounts: [{
          volumeName: "deepsonar-ws-snap-g1", snapshotId: randomUUID(), kind: "source_baseline",
          contentSha256: "a".repeat(64), mountPath: "/workspace/.deepsonar/snapshots/source_baseline",
        }] }), WorkerPlaneNoCapacityError);
        assert.deepEqual(pool.listIdleSandboxIds(), [remoteId]);
        assert.equal(await registry.lookupSandboxLease(remoteId!), gatewayWorker);
      } finally {
        await pool.close();
        clearPool();
      }
    });
    await t.test("网关有空槽但满池仅有断网节点预热时，跳过换桶", async t => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
      protectPool(pool);
      try {
        assert.equal(await pool.warm(provision(randomUUID(), randomUUID(), "none")), 1);
        const [unrelated] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(unrelated!), plain);
        const next = provision(randomUUID(), randomUUID(), "restricted");
        assert.equal(await pool.acquire(next), undefined);
        await t.waitFor(() => assert.equal(pool.stats().inflightRefills, 0));
        assert.equal(await pool.warm(next), 0);
        assert.deepEqual(pool.listIdleSandboxIds(), [unrelated]);
        assert.equal(await registry.lookupSandboxLease(unrelated!), plain);
      } finally {
        await pool.close();
        clearPool();
      }
    });
    await t.test("网关有物理余量时满池冷创建后定向换桶，再次创建命中新预热", async t => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, maxTotalSize: 2, sweepIntervalMs: 0 });
      protectPool(pool);
      const old = provision(randomUUID(), randomUUID(), "restricted");
      const next = { ...old, image: `fixture@sha256:${"b".repeat(64)}` };
      const warmRunner = new OpenSandboxRunner(client, gateway, { warmPool: pool });
      try {
        await registry.heartbeatWorker({ ...identity, nodeId: gatewayWorker, token: remote.nodeToken,
          labels: { gateway_ipv4: gatewayIp }, capacity: { ...capacity, maxSandboxes: 8 } });
        assert.equal(await pool.warm(old, 2), 2);
        const [oldest, kept] = pool.listIdleSandboxIds();
        const cold = await warmRunner.provision(next);
        await t.waitFor(() => assert.equal(pool.stats().inflightRefills, 0));
        await warmRunner.destroy(cold);
        assert.equal(await registry.lookupSandboxLease(oldest!), null);
        assert.equal(await registry.lookupSandboxLease(kept!), gatewayWorker);
        const warmed = pool.listIdleSandboxIds().find(id => id !== kept);
        assert.ok(warmed);
        const hit = await warmRunner.provision({ ...next, jobId: randomUUID(), attemptId: randomUUID() });
        assert.equal(hit.sandboxId, warmed);
        await warmRunner.destroy(hit);
      } finally {
        await pool.close();
        clearPool();
        await registry.heartbeatWorker({ ...identity, nodeId: gatewayWorker, token: remote.nodeToken,
          labels: { gateway_ipv4: gatewayIp }, capacity });
      }
    });
    await t.test("网关冷创建只驱逐同档预热，保留更早的本机预热", async () => {
      const destroyed: string[] = [];
      let now = Date.now();
      const plane = createWorkerPlaneOpenSandboxClient({ createClient(connection) {
        const transport = sandboxTransport(connection.domain, [], []);
        return {
          ...transport,
          async destroy(id) {
            destroyed.push(id);
            await transport.destroy!(id);
          },
        };
      } });
      const pool = new CleanSandboxPool(plane, {
        maxSizePerBucket: 1, maxTotalSize: 2, now: () => now, sweepIntervalMs: 0,
      });
      protectPool(pool);
      const input = provision(randomUUID(), randomUUID(), "restricted");
      const setGateway = (enabled: boolean) => registry.heartbeatWorker({
        ...identity, nodeId: gatewayWorker, token: remote.nodeToken, labels: enabled ? { gateway_ipv4: gatewayIp } : {},
      });
      try {
        await sql`UPDATE worker_nodes SET capacity_json=jsonb_set(capacity_json,'{max_sandboxes}','8') WHERE id=${local}`;
        await setGateway(false);
        assert.equal(await pool.warm({ ...input, image: `fixture@sha256:${"b".repeat(64)}` }), 1);
        const [older] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(older!), local);
        await setGateway(true);
        now += 100;
        assert.equal(await pool.warm({ ...input, image: `fixture@sha256:${"c".repeat(64)}` }), 1);
        const newer = pool.listIdleSandboxIds().find(id => id !== older)!;
        assert.equal(await registry.lookupSandboxLease(newer), gatewayWorker);
        const warmRunner = new OpenSandboxRunner(plane, gateway, { warmPool: pool });
        const handle = await warmRunner.provision(input);
        try {
          assert.equal(await registry.lookupSandboxLease(handle.sandboxId), gatewayWorker);
          assert.deepEqual([...destroyed], [newer]);
          assert.deepEqual(pool.listIdleSandboxIds(), [older]);
          assert.equal(await registry.lookupSandboxLease(older!), local);
        } finally {
          await warmRunner.destroy(handle);
        }
      } finally {
        await pool.close();
        clearPool();
        await setGateway(true);
        await sql`UPDATE worker_nodes SET capacity_json=jsonb_set(capacity_json,'{max_sandboxes}','1') WHERE id=${local}`;
      }
    });
    await t.test("预热池按相同网关准入移交，能力撤回后不复用旧容器", async () => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
      protectPool(pool);
      try {
        const target = await enqueue(100);
        const input = provision(target, randomUUID(), "restricted");
        assert.equal(await pool.warm(input), 1);
        const [warmId] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(warmId!), gatewayWorker);
        const rows = await claim();
        assert.deepEqual(rows.map(row => row.id), [target]);
        const warmRunner = new OpenSandboxRunner(client, gateway, { warmPool: pool });
        const handle = await warmRunner.provision({ ...input, attemptId: rows[0]!.attemptId });
        assert.equal(handle.sandboxId, warmId);
        assert.equal((await sql`SELECT job_id FROM worker_sandbox_leases WHERE sandbox_id=${handle.sandboxId}`)[0]?.job_id, target);
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${target}`;
        await warmRunner.destroy(handle);
        assert.equal(await pool.warm(input), 1);
        await registry.heartbeatWorker({ ...identity, nodeId: gatewayWorker, token: remote.nodeToken, labels: {} });
        assert.equal(await pool.acquire(input), undefined);
        assert.deepEqual(pool.listIdleSandboxIds(), []);
      } finally {
        await pool.close();
        clearPool();
      }
    });
    const next = await enqueue(100);
    assert.deepEqual(await claim(), []);
    await registry.heartbeatWorker({ ...identity, nodeId: gatewayWorker, token: remote.nodeToken, labels: { gateway_ipv4: "10.42.0.20" } });
    assert.deepEqual(await claim(), []);
    await t.test("本地与网关同时空闲时，各扣一槽，先申请网关的任务不抢占本机", async () => {
      await registry.heartbeatWorker({ ...identity, nodeId: gatewayWorker, token: remote.nodeToken, labels: { gateway_ipv4: gatewayIp } });
      await registry.releaseSandboxLease(project);
      const rows = (await Promise.all([claim(), claim()])).flat();
      assert.deepEqual(rows.map(row => row.id).sort(), [next, assets].sort());
      assert.deepEqual(await claim(), []);
      const networkJob = await registry.claimWorkerForDispatch({ placement: "gateway", jobId: next });
      assert.equal(networkJob?.id, gatewayWorker);
      assert.deepEqual(await claim(), []);
      const localJob = await registry.claimWorkerForDispatch({ placement: "local", jobId: assets });
      assert.equal(localJob?.id, local);
      assert.deepEqual(await claim(), []);
      await sql`UPDATE worker_nodes SET status='unavailable' WHERE id=ANY(${workers})`;
      await registry.releaseSandboxLease(localJob.reservationId);
      assert.deepEqual(await claim(), []);
    });
    assert.equal((await sql`SELECT status FROM jobs WHERE id=${waiting}`)[0]?.status, "pending");
    assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${waiting}`).length, 1);
  } finally {
    await sql`DELETE FROM worker_sandbox_leases WHERE worker_id=ANY(${workers})`;
    await sql`DELETE FROM worker_nodes WHERE id=ANY(${workers})`;
    await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE project_id=${project})`;
    await sql`DELETE FROM jobs WHERE project_id=${project}`;
    await sql`DELETE FROM canvases WHERE project_id=${project}`;
    await deleteProjectsLeavingAuditShells(sql, [project]);
    await sql`UPDATE global_settings SET rules_json=${sql.json(original)} WHERE id='global'`;
    registry.clearWorkerApiKeysForTests();
    await sql.end();
  }
});
