import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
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
      assert.equal(domain, process.env.OPEN_SANDBOX_DOMAIN, "业务创建只能使用具有宿主回执的本机连接");
      creates.push(input);
      const id = randomUUID();
      live.set(id, { jobId: input.metadata["deepsonar.job"]!, attemptId: input.metadata["deepsonar.attempt"]! });
      return {
        id,
        inspectSecurity: inspectDockerSecurity,
        async run(command) {
          commands.push(command);
          if (command.includes("tool-manifest.json")) return { exitCode: 0, stdout: '{"contract":"deepsonar.runtime/v1"}', stderr: "" };
          if (command.startsWith("getent hosts")) return { exitCode: resolvedIp === gatewayIp ? 0 : 1, stdout: resolvedIp, stderr: "" };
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
  const key = randomUUID();
  const management = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/v1/sandboxes?page=1&pageSize=1" || req.headers["open-sandbox-api-key"] !== key) {
      res.writeHead(403).end();
      return;
    }
    res.end('{"items":[]}');
  });
  await new Promise<void>(resolve => management.listen(0, "127.0.0.1", resolve));
  t.after(() => { management.close(); });
  const address = management.address();
  assert.ok(address && typeof address !== "string");
  process.env.OPEN_SANDBOX_DOMAIN = `127.0.0.1:${address.port}`;
  process.env.OPEN_SANDBOX_API_KEY = key;
  process.env.OPEN_SANDBOX_PROTOCOL = "http";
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
    await registry.applyLocalWorkerSeed(localWorkerFromEnv({ nodeId: local, endpoint: process.env.OPEN_SANDBOX_DOMAIN, protocol: "http", apiKey: key, ...capacity }));
    await registry.recordSandboxLease({ sandboxId: project, workerId: local });
    await registry.registerRemoteWorker({ ...identity, nodeId: plain, endpoint: "10.42.0.7:18081", apiKey: randomUUID(), capacity });
    const waiting = await enqueue(90, false, true);
    const restricted = await enqueue(100);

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
    const gateway = { bind: async () => ({ hostname: "deepsonar-gateway-proxy", ip: gatewayIp }) };
    const localHosts = { injectGatewayHosts: async () => ({ method: "docker-exec" as const, exitCode: 0, uid: 0, gid: 0, stdout: "", stderr: "" }) };
    const runner = new OpenSandboxRunner(client, gateway, localHosts);
    const provision = (jobId: string, attemptId: string, network: ProvisionInput["network"]): ProvisionInput => ({
      jobId, attemptId, network, image: `fixture@sha256:${"a".repeat(64)}`, gatewayUpstreamUrl: "http://scheduler:3100/gateway",
      limits: { cpu: 1, memoryMiB: 1024, pidsLimit: 128, capDropAll: true, noNewPrivileges: true },
    });
    await t.test("#2069 网关获准也不能替代远端宿主回执，缺本机槽位时既不领取也不创建", async () => {
      const { readWorkerAdmission } = await import("../../dispatch-worker-capacity.js");
      const gate = await readWorkerAdmission(sql);
      for (const placement of ["isolated", "gateway", "local"] as const) {
        assert.equal(gate.countAvailableWorkerPlaneSlots(placement), 0);
        assert.equal(await registry.claimWorkerForDispatch({ placement }), null);
      }
      assert.deepEqual(await claim(), []);
      assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${restricted}`).length, 0);
      await assert.rejects(runner.provision(provision(restricted, randomUUID(), "restricted")), WorkerPlaneNoCapacityError);
      assert.deepEqual(creates, []);
    });
    await registry.releaseSandboxLease(project);
    await t.test("#2069 冷建拒绝：清理成功释放租约，未确认时仍能按创建宿主查到并回收", async () => {
      for (const failed of [false, true]) {
        const input = provision(randomUUID(), randomUUID(), "none");
        const created: OpenSandboxCreateInput[] = [];
        let rejectCleanup = failed;
        let sandboxId = "";
        const plane = createWorkerPlaneOpenSandboxClient({ createClient(connection) {
          const transport = sandboxTransport(connection.domain, created, []);
          return {
            ...transport,
            async create(request) {
              const session = await transport.create(request);
              sandboxId = session.id;
              session.inspectSecurity = async () => undefined;
              const kill = session.kill;
              session.kill = async () => { if (rejectCleanup) throw new Error("gone unknown"); await kill(); };
              return session;
            },
            async destroy(id) {
              if (rejectCleanup) throw new Error("gone unknown");
              await transport.destroy!(id);
            },
          };
        } });
        const denied = new OpenSandboxRunner(plane);
        await assert.rejects(denied.provision(input), {
          message: "OPENSANDBOX_SECURITY_REJECTED: docker inspect" + (failed ? "; cleanup_failed" : ""),
        });
        assert.equal(created.length, 1);
        assert.equal(await registry.lookupSandboxLease(sandboxId), failed ? local : null);
        if (!failed) continue;
        const filter = { jobId: input.jobId, attemptId: input.attemptId };
        try {
          const scoped = await denied.listOnCreateHost(filter);
          assert.deepEqual(scoped?.map(item => item.resourceId), [sandboxId]);
          assert.equal(await denied.recordAdoptedLease({ ...filter, sandboxId }), true);
          assert.equal(await denied.recordAdoptedLease({ ...filter, sandboxId: randomUUID() }), false);
        } finally {
          rejectCleanup = false;
          await denied.destroyResource({ ...filter, resourceId: sandboxId });
        }
        assert.equal(await registry.lookupSandboxLease(sandboxId), null);
        assert.deepEqual(await plane.list(filter), []);
      }
    });
    for (const network of ["restricted", "egress"] as const) {
      await t.test(`${network} 并发领取仅扣本机唯一槽位，不把业务交给远端`, async () => {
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
        assert.equal(await registry.lookupSandboxLease(handle.sandboxId), local);
        assert.deepEqual(creates.at(-1)?.networkPolicy, network === "egress" ? { defaultAction: "allow", egress: [] }
          : { defaultAction: "deny", egress: [{ action: "allow", target: "deepsonar-gateway-proxy" }] });
        assert.ok(commands.some(command => command.includes("getent hosts")));
        assert.equal((await (await runner.ensureHost(handle)).run("printf ready")).stdout, "ready");
        await sql`UPDATE jobs SET status='running' WHERE id=${target}`;
        assert.deepEqual(await claim(), []);
        await runner.destroy(handle);
        assert.equal(await registry.lookupSandboxLease(handle.sandboxId), null);
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${target}`;
        await sql`DELETE FROM jobs WHERE id=${extra}`;
      });
    }
    await t.test("本机网关解析失败时定向回收原宿主租约", async () => {
      const target = await enqueue(100);
      const rows = await claim();
      assert.deepEqual(rows.map(row => row.id), [target]);
      const wrongDns = createWorkerPlaneOpenSandboxClient({
        createClient: connection => sandboxTransport(connection.domain, creates, [], "10.42.0.20"),
      });
      const isolated = new OpenSandboxRunner(wrongDns, gateway, localHosts);
      await assert.rejects(isolated.provision(provision(target, rows[0]!.attemptId, "restricted")), /gateway hosts bind did not resolve/);
      assert.equal((await sql`SELECT worker_id FROM worker_sandbox_leases WHERE job_id=${target}`).length, 0);
      await sql`UPDATE jobs SET status='failed' WHERE id=${target}`;
    });
    const protectPool = (pool: CleanSandboxPool) => registry.registerWarmPoolLeaseProtectionProvider(() => ({
      ...pool.listProtectedLeaseHandles("active"), idleSandboxIds: pool.listIdleSandboxIds(),
      onReleased: id => pool.confirmRemoval(id),
    }));
    const clearPool = () => registry.registerWarmPoolLeaseProtectionProvider(() => ({
      sandboxIds: [], idleSandboxIds: [], inflightAttemptIds: [],
    }));
    const startProvision = async () => {
      const { createAttempt, beginEffect } = await import("../job-attempt/index.js");
      const { asSqlExecutor } = await import("../../db-types.js");
      const jobId = await enqueue(5);
      await sql`UPDATE jobs SET status='provisioning' WHERE id=${jobId}`;
      const attempt = await sql.begin(tx => createAttempt(asSqlExecutor(tx), jobId));
      assert.ok(typeof attempt.id === "string");
      const attemptId = attempt.id;
      await sql.begin(tx => beginEffect(asSqlExecutor(tx), attemptId, {
        effectId: "provision:1", kind: "provision", step: 1, replayPolicy: "never",
        resourceIdentity: { job_id: jobId, attempt_id: attemptId },
      }));
      return { jobId, attemptId };
    };
    const assertSlotRestored = async () => {
      const claim = await registry.claimWorkerForDispatch({ placement: "local" });
      assert.ok(claim && claim.id === local);
      await registry.releaseSandboxLease(claim.reservationId);
    };
    await t.test("#2069 重启清除冷建占位，不改写未知效果，不提前释放在途预留", async () => {
      const { createSqlJobLifecycleApplication } = await import("../job-lifecycle/index.js");
      const owner = await startProvision();
      const reservation = await registry.claimWorkerForDispatch({ placement: "local", ...owner });
      assert.ok(reservation);
      try {
        await registry.releaseOrphanSandboxLeases(client);
        assert.equal(await registry.lookupSandboxLease(reservation.reservationId), local);
        const { orphaned } = await createSqlJobLifecycleApplication(sql).reconcileProvisioning();
        assert.ok(orphaned.some(row => row.id === owner.jobId));
        assert.equal(await registry.releaseOrphanSandboxLeases(client), 1);
        assert.equal(await registry.releaseOrphanSandboxLeases(client), 0);
        const [effect] = await sql`SELECT status, settlement_json FROM job_attempt_effects WHERE attempt_id=${owner.attemptId}`;
        assert.ok(effect.status === "unknown" || effect.settlement_json?.result === "unknown_effect");
        await assertSlotRestored();
      } finally {
        await registry.releaseSandboxLease(reservation.reservationId);
        await sql`DELETE FROM jobs WHERE id=${owner.jobId}`;
      }
    });
    await t.test("#2069 取消后创建仍在途时保留本次预留，迟到句柄只清理一次", async () => {
      const owner = await startProvision();
      const transport = sandboxTransport(process.env.OPEN_SANDBOX_DOMAIN!, [], []);
      const create = transport.create;
      let entered!: () => void, resume!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { resume = resolve; });
      transport.create = async input => { entered(); await held; return create(input); };
      const destroy = transport.destroy!;
      let destroyed = 0;
      transport.destroy = async id => { destroyed++; await destroy(id); };
      const plane = createWorkerPlaneOpenSandboxClient({ createClient: () => transport });
      const active = new OpenSandboxRunner(plane);
      const { interruptProvision, registerProvisionCancellation } = await import("../job-attempt/index.js");
      const abort = new AbortController();
      const unregister = registerProvisionCancellation(owner.jobId, {
        attemptId: owner.attemptId, abortController: abort, cancelProvision: () => active.cancelProvision(owner),
      });
      const rejected = assert.rejects(active.provision({ ...provision(owner.jobId, owner.attemptId, "none"), signal: abort.signal }), /取消/);
      await started;
      await sql`UPDATE jobs SET status='cancelled' WHERE id=${owner.jobId}`;
      let returned = false;
      const cancelling = interruptProvision(owner.jobId, owner.attemptId).then(result => { returned = true; return result; });
      try {
        await registry.releaseOrphanSandboxLeases(plane);
        assert.equal(abort.signal.aborted, true);
        assert.equal(returned, false);
        assert.equal(await registry.claimWorkerForDispatch({ placement: "local" }), null);
      } finally {
        resume();
        assert.equal(await cancelling, true);
        await rejected;
        unregister();
        await sql`DELETE FROM jobs WHERE id=${owner.jobId}`;
      }
      assert.equal(destroyed, 1);
      await assertSlotRestored();
    });
    for (const warm of [false, true]) {
      await t.test(`#2069 重启后仅凭原宿主完整列表回收消失的${warm ? "预热" : "冷建未知"}句柄`, async () => {
        const owner = warm ? { jobId: "warm-pool", attemptId: `warm-${randomUUID()}` } : await startProvision();
        const sandboxId = randomUUID();
        const lease = { ...owner, workerId: local, sandboxId };
        await registry.recordSandboxLease(lease);
        const transport = sandboxTransport(process.env.OPEN_SANDBOX_DOMAIN!, [], []);
        const queries: string[] = [];
        let destroyed = 0;
        transport.destroy = async () => { destroyed++; };
        const restarted = createWorkerPlaneOpenSandboxClient({ createClient: connection => {
          queries.push(connection.domain);
          return transport;
        } });
        const reconcile = () => registry.releaseOrphanSandboxLeases(restarted);
        try {
          if (!warm) {
            assert.equal(await reconcile(), 0, "活跃任务仍占用容量");
            await sql`UPDATE jobs SET status='orphan' WHERE id=${owner.jobId}`;
            await sql`UPDATE job_attempt_effects SET status='unknown' WHERE attempt_id=${owner.attemptId}`;
          }
          const unavailable = createWorkerPlaneOpenSandboxClient({
            listWorkers: async () => (await registry.listWorkerNodes()).filter(node => node.id !== local),
            createClient: () => transport,
          });
          assert.equal(await registry.releaseOrphanSandboxLeases(unavailable), 0, "其他宿主空列表不能证明回收");
          const noKey = createWorkerPlaneOpenSandboxClient({ createClient: () => transport, apiKeyOf: () => undefined });
          assert.equal(await registry.releaseOrphanSandboxLeases(noKey), 0, "缺少原宿主凭据不能释放");
          transport.list = async () => { throw new Error("原宿主暂时不可查"); };
          assert.equal(await reconcile(), 0);
          const exact = { ...owner, resourceId: sandboxId };
          for (const items of [[exact], [{ ...exact, jobId: "other" }], [{ ...exact, resourceId: randomUUID() }], [exact, exact]]) {
            transport.list = async () => items;
            assert.equal(await reconcile(), 0);
          }
          transport.list = async filter => { assert.equal(filter, undefined); return []; };
          const other = randomUUID();
          await registry.recordSandboxLease({ ...lease, sandboxId: other, workerId: plain });
          try {
            assert.equal(await reconcile(), 0, "同轮存在多条真实租约");
          } finally {
            await registry.releaseSandboxLease(other);
          }
          assert.equal(await registry.lookupSandboxLease(sandboxId), local);
          assert.equal(await registry.claimWorkerForDispatch({ placement: "local" }), null);
          transport.list = async () => {
            await registry.releaseSandboxLease(sandboxId);
            await registry.recordSandboxLease(lease);
            return [];
          };
          assert.equal(await reconcile(), 0, "查询期间重建的同名租约不能沿用旧回执");
          transport.list = async () => [];
          assert.equal(await reconcile(), 1);
          assert.equal(await reconcile(), 0);
          assert.equal(await registry.lookupSandboxLease(sandboxId), null);
          assert.deepEqual(queries, [process.env.OPEN_SANDBOX_DOMAIN]);
          assert.equal(destroyed, 0);
          await assertSlotRestored();
        } finally {
          await registry.releaseSandboxLease(sandboxId);
          if (!warm) await sql`DELETE FROM jobs WHERE id=${owner.jobId}`;
        }
      });
    }
    await t.test("#2069 预热清理复核前容器退出，只在原宿主确认同名资源也消失后回收", async () => {
      const resource = { jobId: "warm-pool", attemptId: `warm-${randomUUID()}`, resourceId: randomUUID() };
      const transport = sandboxTransport(process.env.OPEN_SANDBOX_DOMAIN!, [], []);
      const destroyed: string[] = [];
      transport.destroy = async id => { destroyed.push(id); };
      const plane = createWorkerPlaneOpenSandboxClient({
        listWorkers: async () => (await registry.listWorkerNodes()).filter(node => node.id === local),
        createClient: () => transport,
      });
      await registry.recordSandboxLease({ ...resource, sandboxId: resource.resourceId, workerId: local });
      try {
        const foreign = createWorkerPlaneOpenSandboxClient({
          createClient: connection => connection.domain === process.env.OPEN_SANDBOX_DOMAIN
            ? transport : { ...transport, list: async () => [resource] },
          listWorkers: async () => (await registry.listWorkerNodes()).filter(node => node.id === local || node.id === plain),
        });
        await new OpenSandboxRunner(foreign).cleanupWarmPoolOrphans();
        assert.deepEqual(destroyed, [], "异主列表不能授权向原宿主发起删除");
        assert.equal(await registry.lookupSandboxLease(resource.resourceId), local);
        transport.list = async filter => filter ? [] : [{ ...resource, jobId: "other" }];
        await assert.rejects(plane.destroy!(resource.resourceId, resource), /OWNER_UNKNOWN/);
        assert.deepEqual(destroyed, []);
        assert.equal(await registry.lookupSandboxLease(resource.resourceId), local);
        transport.list = async filter => filter?.jobId && !filter.attemptId ? [resource] : [];
        const restarted = new OpenSandboxRunner(plane);
        assert.deepEqual(await restarted.cleanupWarmPoolOrphans(), { removed: 1, failed: 0 });
        assert.equal(await registry.lookupSandboxLease(resource.resourceId), null);
        assert.deepEqual(destroyed, [resource.resourceId]);
        await assertSlotRestored();
      } finally {
        await registry.releaseSandboxLease(resource.resourceId);
      }
    });
    await t.test("#2069 预热交接失败后，原宿主确认缺席才清除未确认标记和租约", async () => {
      const transport = sandboxTransport(process.env.OPEN_SANDBOX_DOMAIN!, [], []);
      const plane = createWorkerPlaneOpenSandboxClient({
        createClient: () => transport,
        rebindLease: async () => { throw new Error("模拟改绑失败"); },
      });
      const pool = new CleanSandboxPool(plane, { maxSizePerBucket: 1, sweepIntervalMs: 0 });
      protectPool(pool);
      const input = provision(randomUUID(), randomUUID(), "none");
      try {
        assert.equal(await pool.warm(input), 1);
        const [id] = pool.listIdleSandboxIds();
        assert.ok(id);
        let queries = 0;
        transport.list = async () => { queries++; return []; };
        assert.equal(await registry.releaseOrphanSandboxLeases(plane), 0, "活池持有的句柄不得释放");
        assert.equal(queries, 0);
        transport.destroy = async () => { throw new Error("未收到回执"); };
        const warmRunner = new OpenSandboxRunner(plane, undefined, { warmPool: pool });
        await assert.rejects(warmRunner.provision(input), /模拟改绑失败/);
        assert.ok(pool.listProtectedLeaseHandles().sandboxIds.includes(id));
        assert.equal(await registry.lookupSandboxLease(id), local);
        assert.equal(await registry.releaseOrphanSandboxLeases(plane), 1);
        assert.equal(queries, 1);
        assert.ok(!pool.listProtectedLeaseHandles().sandboxIds.includes(id));
        assert.equal(await registry.lookupSandboxLease(id), null);
        await assertSlotRestored();
      } finally {
        await pool.close();
        clearPool();
      }
    });
    for (const scenario of ["冷建", "预热移交", "补池"]) {
      await t.test(`#2069 ${scenario}拒绝后跨清理周期和重启保留归属与容量，确认回收后才释放`, async () => {
        const warm = scenario !== "冷建";
        const { jobId, attemptId } = await startProvision();
        const input = provision(jobId, attemptId, "none");
        const created: OpenSandboxCreateInput[] = [];
        const commands: string[] = [];
        const transport = sandboxTransport(process.env.OPEN_SANDBOX_DOMAIN!, created, commands);
        const create = transport.create.bind(transport);
        const destroy = transport.destroy!;
        let sandboxId = "";
        let mayDestroy = false;
        let deny = scenario !== "预热移交";
        let confirmed = 0;
        transport.create = async request => {
          const session = await create(request);
          sandboxId = session.id;
          session.inspectSecurity = async () => deny ? undefined : inspectDockerSecurity.call(session);
          session.kill = async () => { throw new Error("未确认"); };
          return session;
        };
        transport.destroy = async id => {
          if (!mayDestroy) throw new Error("未确认");
          assert.equal(id, sandboxId);
          await destroy(id);
          confirmed++;
        };
        const plane = () => createWorkerPlaneOpenSandboxClient({
          createClient: connection => connection.domain === process.env.OPEN_SANDBOX_DOMAIN
            ? transport : sandboxTransport(connection.domain, [], []),
        });
        const original = plane();
        const pool = new CleanSandboxPool(original, { maxSizePerBucket: 1, sweepIntervalMs: 0 });
        protectPool(pool);
        try {
          if (warm) {
            await sql`UPDATE jobs SET status='pending' WHERE id=${jobId}`;
            assert.equal(await pool.warm(input), deny ? 0 : 1);
            await sql`UPDATE jobs SET status='provisioning' WHERE id=${jobId}`;
            deny = true;
          }
          const failed = new OpenSandboxRunner(original, undefined, warm ? { warmPool: pool } : {});
          if (scenario !== "补池") await assert.rejects(failed.provision(input), /cleanup_failed/);
          assert.deepEqual(commands, []);
          assert.equal(created.length, 1);
          await sql`UPDATE jobs SET status='failed',finished_at=now() WHERE id=${jobId}`;
          await sql`UPDATE job_attempts SET status='failed',finished_at=now() WHERE id=${attemptId}`;
          await registry.releaseOrphanSandboxLeases(original);
          assert.equal(await registry.lookupSandboxLease(sandboxId), local);
          if (warm) assert.ok(pool.listProtectedLeaseHandles().sandboxIds.includes(sandboxId));
          await pool.close();
          clearPool();
          await sql`UPDATE job_attempt_effects SET status='unknown' WHERE attempt_id=${attemptId}`;
          const afterRestart = plane();
          await registry.releaseOrphanSandboxLeases(afterRestart);
          assert.equal(await registry.lookupSandboxLease(sandboxId), local);
          assert.equal(await registry.claimWorkerForDispatch({ placement: "isolated" }), null);
          const restarted = new OpenSandboxRunner(afterRestart);
          mayDestroy = true;
          if (warm) {
            assert.deepEqual(await restarted.cleanupWarmPoolOrphans(), { removed: 1, failed: 0 });
            assert.deepEqual(await restarted.cleanupWarmPoolOrphans(), { removed: 0, failed: 0 });
          } else {
            const { adoptLateOrphanProvisionSandbox } = await import("../../provision-adoption.js");
            const resource = { jobId, attemptId, resourceId: sandboxId };
            const other = randomUUID();
            await registry.recordSandboxLease({ sandboxId: other, workerId: local, jobId, attemptId });
            try {
              assert.equal(await failed.listOnCreateHost(resource), null, "进程内记录不能覆盖冲突租约");
              assert.equal(await restarted.listOnCreateHost(resource), null);
              assert.equal(await restarted.recordAdoptedLease({ jobId, attemptId, sandboxId }), false);
              assert.equal(confirmed, 0);
            } finally {
              await registry.releaseSandboxLease(other);
            }
            assert.equal(await adoptLateOrphanProvisionSandbox({ runner: restarted, ...resource }), "adopted");
            assert.equal(await adoptLateOrphanProvisionSandbox({ runner: restarted, ...resource }), "already_bound");
            await restarted.destroyResource(resource);
          }
          assert.equal(confirmed, 1);
          assert.equal(await registry.lookupSandboxLease(sandboxId), null);
        } finally {
          await pool.close();
          clearPool();
          await sql`DELETE FROM worker_sandbox_leases WHERE sandbox_id=${sandboxId}`;
          await sql`DELETE FROM jobs WHERE id=${jobId}`;
        }
      });
    }
    await t.test("过期预热占满本机唯一槽时，人工续做等待慢销毁释放租约后冷创建", async () => {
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
        assert.equal(await registry.lookupSandboxLease(expired!), local);
        now += 1001;
        const claimed = await claim();
        assert.deepEqual(claimed.map(row => row.id), [target]);
        const warmRunner = new OpenSandboxRunner(slow, gateway, { ...localHosts, warmPool: pool });
        const handle = await warmRunner.provision({ ...input, attemptId: claimed[0]!.attemptId });
        assert.ok(delayed);
        assert.equal(await registry.lookupSandboxLease(expired!), null);
        assert.ok(!pool.listProtectedLeaseHandles().sandboxIds.includes(expired!));
        assert.notEqual(handle.sandboxId, expired);
        assert.equal(await registry.lookupSandboxLease(handle.sandboxId), local);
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
    await t.test("本机无余量时，本地卷冷创建不驱逐远端历史预热租约", async () => {
      const remoteId = randomUUID();
      await registry.recordSandboxLease({ sandboxId: project, workerId: local });
      await registry.recordSandboxLease({ sandboxId: remoteId, workerId: gatewayWorker, jobId: "warm-pool" });
      registry.registerWarmPoolLeaseProtectionProvider(() => ({
        sandboxIds: [remoteId], idleSandboxIds: [remoteId], inflightAttemptIds: [],
      }));
      const input = provision(randomUUID(), randomUUID(), "restricted");
      try {
        const warmRunner = new OpenSandboxRunner(client, gateway, localHosts);
        await assert.rejects(warmRunner.provision({ ...input, workspaceSnapshotMounts: [{
          volumeName: "deepsonar-ws-snap-g1", snapshotId: randomUUID(), kind: "source_baseline",
          contentSha256: "a".repeat(64), mountPath: "/workspace/.deepsonar/snapshots/source_baseline",
        }] }), WorkerPlaneNoCapacityError);
        assert.equal(await registry.lookupSandboxLease(remoteId), gatewayWorker);
      } finally {
        await registry.releaseSandboxLease(remoteId);
        await registry.releaseSandboxLease(project);
        clearPool();
      }
    });
    await t.test("本机停派后即使远端网关有空槽也不换桶", async t => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
      protectPool(pool);
      try {
        assert.equal(await pool.warm(provision(randomUUID(), randomUUID(), "none")), 1);
        const [unrelated] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(unrelated!), local);
        await sql`UPDATE worker_nodes SET status='unavailable' WHERE id=${local}`;
        const next = provision(randomUUID(), randomUUID(), "restricted");
        assert.equal(await pool.acquire(next), undefined);
        await t.waitFor(() => assert.equal(pool.stats().inflightRefills, 0));
        assert.equal(await pool.warm(next), 0);
        assert.deepEqual(pool.listIdleSandboxIds(), [unrelated]);
        assert.equal(await registry.lookupSandboxLease(unrelated!), local);
      } finally {
        await sql`UPDATE worker_nodes SET status='online' WHERE id=${local}`;
        await pool.close();
        clearPool();
      }
    });
    await t.test("本机有余量时满池冷创建后定向换桶，再次创建命中新预热", async t => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, maxTotalSize: 2, sweepIntervalMs: 0 });
      protectPool(pool);
      const old = provision(randomUUID(), randomUUID(), "restricted");
      const next = { ...old, image: `fixture@sha256:${"b".repeat(64)}` };
      const warmRunner = new OpenSandboxRunner(client, gateway, { ...localHosts, warmPool: pool });
      try {
        await sql`UPDATE worker_nodes SET capacity_json=jsonb_set(capacity_json,'{max_sandboxes}','8') WHERE id=${local}`;
        assert.equal(await pool.warm(old, 2), 2);
        const [oldest, kept] = pool.listIdleSandboxIds();
        const cold = await warmRunner.provision(next);
        await t.waitFor(() => assert.equal(pool.stats().inflightRefills, 0));
        await warmRunner.destroy(cold);
        assert.equal(await registry.lookupSandboxLease(oldest!), null);
        assert.equal(await registry.lookupSandboxLease(kept!), local);
        const warmed = pool.listIdleSandboxIds().find(id => id !== kept);
        assert.ok(warmed);
        const hit = await warmRunner.provision({ ...next, jobId: randomUUID(), attemptId: randomUUID() });
        assert.equal(hit.sandboxId, warmed);
        await warmRunner.destroy(hit);
      } finally {
        await pool.close();
        clearPool();
        await sql`UPDATE worker_nodes SET capacity_json=jsonb_set(capacity_json,'{max_sandboxes}','1') WHERE id=${local}`;
      }
    });
    await t.test("网关撤回与恢复都不增加可派容量，冷创建驱逐最早的本机预热", async () => {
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
        await sql`UPDATE worker_nodes SET capacity_json=jsonb_set(capacity_json,'{max_sandboxes}','2') WHERE id=${local}`;
        await setGateway(false);
        assert.equal(await pool.warm({ ...input, image: `fixture@sha256:${"b".repeat(64)}` }), 1);
        const [older] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(older!), local);
        await setGateway(true);
        now += 100;
        assert.equal(await pool.warm({ ...input, image: `fixture@sha256:${"c".repeat(64)}` }), 1);
        const newer = pool.listIdleSandboxIds().find(id => id !== older)!;
        assert.equal(await registry.lookupSandboxLease(newer), local);
        const warmRunner = new OpenSandboxRunner(plane, gateway, { ...localHosts, warmPool: pool });
        const handle = await warmRunner.provision(input);
        try {
          assert.equal(await registry.lookupSandboxLease(handle.sandboxId), local);
          assert.deepEqual([...destroyed], [older]);
          assert.deepEqual(pool.listIdleSandboxIds(), [newer]);
          assert.equal(await registry.lookupSandboxLease(newer), local);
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
    await t.test("本机预热池按同一准入移交，撤权后不复用旧容器", async () => {
      const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
      protectPool(pool);
      try {
        const target = await enqueue(100);
        const input = provision(target, randomUUID(), "restricted");
        assert.equal(await pool.warm(input), 1);
        const [warmId] = pool.listIdleSandboxIds();
        assert.equal(await registry.lookupSandboxLease(warmId!), local);
        const rows = await claim();
        assert.deepEqual(rows.map(row => row.id), [target]);
        const warmRunner = new OpenSandboxRunner(client, gateway, { ...localHosts, warmPool: pool });
        const handle = await warmRunner.provision({ ...input, attemptId: rows[0]!.attemptId });
        assert.equal(handle.sandboxId, warmId);
        assert.equal((await sql`SELECT job_id FROM worker_sandbox_leases WHERE sandbox_id=${handle.sandboxId}`)[0]?.job_id, target);
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${target}`;
        await warmRunner.destroy(handle);
        assert.equal(await pool.warm(input), 1);
        await sql`UPDATE worker_nodes SET status='unavailable' WHERE id=${local}`;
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
    await t.test("本地与网关同时空闲时，只按本机容量发放租约", async () => {
      await registry.heartbeatWorker({ ...identity, nodeId: gatewayWorker, token: remote.nodeToken, labels: { gateway_ipv4: gatewayIp } });
      await sql`UPDATE worker_nodes SET status='online' WHERE id=${local}`;
      const rows = (await Promise.all([claim(), claim()])).flat();
      assert.deepEqual(rows.map(row => row.id), [next]);
      assert.deepEqual(await claim(), []);
      const networkJob = await registry.claimWorkerForDispatch({ placement: "gateway", jobId: next });
      assert.equal(networkJob?.id, local);
      assert.deepEqual(await claim(), []);
      const localJob = await registry.claimWorkerForDispatch({ placement: "local", jobId: assets });
      assert.equal(localJob, null);
      assert.deepEqual(await claim(), []);
      await sql`UPDATE worker_nodes SET status='unavailable' WHERE id=ANY(${workers})`;
      await registry.releaseSandboxLease(networkJob.reservationId);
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
