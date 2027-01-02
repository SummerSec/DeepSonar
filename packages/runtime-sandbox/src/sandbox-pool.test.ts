import assert from "node:assert/strict";
import test from "node:test";
import { dockerSecurity } from "./opensandbox-session.fixture.js";
import type { ProvisionInput } from "./index.js";
import {
  OpenSandboxRunner,
  mapOpenSandboxCreateInput,
  type OpenSandboxClient,
  type OpenSandboxCreateInput,
  type OpenSandboxSession,
} from "./opensandbox.js";
import {
  CleanSandboxPool,
  WARM_POOL_JOB_META,
  WorkerPlaneNoCapacityError,
  isWorkerPlaneNoCapacityError,
  resolveCleanPoolBucket,
  resolveWarmPoolMaxTotalSize,
  type CleanSandboxPoolEvent,
} from "./sandbox-pool.js";

const DIGEST_A = "ghcr.io/summersec/deepsonar-base@sha256:" + "a".repeat(64);
const DIGEST_B = "ghcr.io/summersec/deepsonar-base@sha256:" + "b".repeat(64);
const LIMITS = { cpu: 2, memoryMiB: 2048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true };

function baseInput(overrides: Partial<ProvisionInput> = {}): ProvisionInput {
  return {
    jobId: "11111111-1111-4111-8111-111111111111",
    attemptId: "22222222-2222-4222-8222-222222222222",
    image: DIGEST_A,
    network: "egress",
    limits: LIMITS,
    env: {
      DEEPSONAR_ALLOW_EGRESS: "1",
      DEEPSONAR_API_BASE_URL: "http://deepsonar-gateway-proxy:3100/control/v1",
      DEEPSONAR_JOB_ID: "11111111-1111-4111-8111-111111111111",
    },
    ...overrides,
  };
}

function createFakePoolClient(options?: {
  healthyOf?: (id: string) => boolean;
  onCreate?: (id: string, input: OpenSandboxCreateInput) => Promise<void> | void;
}): OpenSandboxClient & {
  created: Array<{ id: string; input: OpenSandboxCreateInput }>;
  destroyed: string[];
  listedItems: Array<{ resourceId: string; jobId: string; attemptId: string }>;
} {
  let seq = 0;
  const created: Array<{ id: string; input: OpenSandboxCreateInput }> = [];
  const destroyed: string[] = [];
  const listedItems: Array<{ resourceId: string; jobId: string; attemptId: string }> = [];

  return {
    created,
    destroyed,
    listedItems,
    async create(input) {
      seq += 1;
      const id = `warm-sbx-${seq}`;
      await options?.onCreate?.(id, input);
      created.push({ id, input });
      listedItems.push({
        resourceId: id,
        jobId: input.metadata["deepsonar.job"] ?? "",
        attemptId: input.metadata["deepsonar.attempt"] ?? "",
      });
      const session: OpenSandboxSession = {
        id,
        async inspectSecurity() {
          const receipt = dockerSecurity(id);
          receipt.State.Running = options?.healthyOf?.(id) ?? true;
          return receipt;
        },
        async run(command) {
          if (command.includes("tool-manifest.json")) return { exitCode: 0, stdout: '{"contract":"deepsonar.runtime/v1"}', stderr: "" };
          if (command === "true") {
            const healthy = options?.healthyOf ? options.healthyOf(id) : true;
            return { exitCode: healthy ? 0 : 1, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runAsync() {
          throw new Error("not used");
        },
        async writeFile() {},
        async readFile() { return Buffer.alloc(0); },
        async getState() {
          const healthy = options?.healthyOf ? options.healthyOf(id) : true;
          return healthy ? "Running" : "Stopped";
        },
        async kill() {},
        async close() {},
      };
      return session;
    },
    async connect() { return undefined; },
    async list(filter) {
      return listedItems.filter((item) => (!filter?.jobId || item.jobId === filter.jobId));
    },
    async destroy(id) {
      destroyed.push(id);
      const idx = listedItems.findIndex((item) => item.resourceId === id);
      if (idx >= 0) listedItems.splice(idx, 1);
    },
  };
}

test("resolveCleanPoolBucket 对可变镜像、挂载、流量审计、自定义凭据 env 全部 fail-closed 拒绝", () => {
  assert.equal(resolveCleanPoolBucket(baseInput({ image: "ghcr.io/summersec/deepsonar-base:latest" })), null);
  assert.equal(resolveCleanPoolBucket(baseInput({ sharedAssetsMount: { volumeName: "deepsonar-assets-g1", subPath: "published" } })), null);
  assert.equal(resolveCleanPoolBucket(baseInput({
    workspaceSnapshotMounts: [{
      volumeName: "deepsonar-ws-snap-g1",
      snapshotId: "snap-1",
      kind: "source_baseline",
      contentSha256: "c".repeat(64),
      mountPath: "/workspace/.deepsonar/snapshots/source_baseline",
    }],
  })), null);
  assert.equal(resolveCleanPoolBucket(baseInput({ trafficAudit: { enabled: true, allowTlsDecryption: false } })), null);
  assert.equal(resolveCleanPoolBucket(baseInput({ env: { DEEPSONAR_ALLOW_EGRESS: "1", CUSTOM_SECRET: "leak" } })), null);
  assert.equal(resolveCleanPoolBucket(baseInput({ env: { DEEPSONAR_DEVICE_BROKER_TOKEN: "tok" } })), null);

  const specA1 = resolveCleanPoolBucket(baseInput({ jobId: "11111111-1111-4111-8111-111111111111" }));
  const specA2 = resolveCleanPoolBucket(baseInput({
    jobId: "33333333-3333-4333-8333-333333333333",
    env: {
      DEEPSONAR_ALLOW_EGRESS: "1",
      DEEPSONAR_API_BASE_URL: "http://deepsonar-gateway-proxy:3100/control/v1",
      DEEPSONAR_JOB_ID: "33333333-3333-4333-8333-333333333333",
    },
  }));
  const specB = resolveCleanPoolBucket(baseInput({ image: DIGEST_B }));
  const specRestricted = resolveCleanPoolBucket(baseInput({ network: "restricted" }));
  const specMem = resolveCleanPoolBucket(baseInput({ limits: { ...LIMITS, memoryMiB: 4096 } }));

  assert.ok(specA1 && specA2 && specB && specRestricted && specMem);
  assert.equal(specA1.bucketKey, specA2.bucketKey);
  assert.equal(specA1.createTemplate.env?.DEEPSONAR_JOB_ID, undefined, "池模板绝不携带任何 Job ID");
  assert.notEqual(specA1.bucketKey, specB.bucketKey);
  assert.notEqual(specA1.bucketKey, specRestricted.bucketKey);
  assert.notEqual(specA1.bucketKey, specMem.bucketKey);
});

test("CleanSandboxPool 严格一次性消费且绝不复用，命中后异步补池并带 MITM_CA_STABILIZE_WINDOW=0", async () => {
  const events: CleanSandboxPoolEvent[] = [];
  const client = createFakePoolClient();
  const pool = new CleanSandboxPool(client, {
    maxSizePerBucket: 1,
    sweepIntervalMs: 0,
    onEvent: (event) => events.push(event),
  });
  try {
    const warmed = await pool.warm(baseInput(), 1);
    assert.equal(warmed, 1);
    assert.equal(client.created[0]?.input.metadata["deepsonar.job"], WARM_POOL_JOB_META);
    assert.equal(client.created[0]?.input.env.MITM_CA_STABILIZE_WINDOW, "0");
    assert.equal(client.created[0]?.input.env.DEEPSONAR_JOB_ID, undefined);

    const first = await pool.acquire(baseInput());
    assert.equal(first?.id, "warm-sbx-1");
    assert.equal(events[0], "hit");
    assert.ok(!pool.listIdleSandboxIds().includes("warm-sbx-1"), "已取出的容器必须立即移出池，绝不复用");

    // 等待后台补池完成，下一次 acquire 拿到全新的 warm-sbx-2
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await pool.acquire(baseInput());
    assert.equal(second?.id, "warm-sbx-2");
    assert.notEqual(second?.id, first?.id);
  } finally {
    await pool.close();
  }
});

test("移交复核失败时等待销毁，未确认前保护租约，取消后不冷创建", async () => {
  const fixture = createFakePoolClient();
  const abort = new AbortController();
  const client: OpenSandboxClient = {
    ...fixture,
    async canReuse() { return false; },
    async destroy() {
      await new Promise(resolve => setImmediate(resolve));
      abort.abort();
      throw new Error("模拟远端未确认销毁");
    },
  };
  const errors: string[] = [];
  const pool = new CleanSandboxPool(client, {
    maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0, onCleanupFailure: id => errors.push(id),
  });
  try {
    const input = baseInput({ signal: abort.signal });
    assert.equal(await pool.warm(input), 1);
    const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
    await assert.rejects(runner.provision(input), /取消/);
    assert.deepEqual(errors, ["warm-sbx-1"]);
    assert.deepEqual(pool.listProtectedLeaseHandles().sandboxIds, ["warm-sbx-1"]);
    assert.deepEqual(pool.listIdleSandboxIds(), []);
    client.destroy = fixture.destroy;
    assert.deepEqual(await pool.cleanupOrphans(), { removed: 1, failed: 0 });
    assert.deepEqual(pool.listProtectedLeaseHandles().sandboxIds, []);
    assert.equal(fixture.created.length, 1);
  } finally {
    await pool.close();
  }
});

test("#2069 先驱逐撤权槽位，再核验可复用槽位，越界不得执行探活或冷创建", async () => {
  const fixture = createFakePoolClient();
  const steps: string[] = [];
  let handoff = false;
  const client: OpenSandboxClient = {
    ...fixture,
    async create(input) {
      const session = await fixture.create(input);
      const { id } = session;
      session.inspectSecurity = async () => {
        const data = dockerSecurity(id);
        if (!handoff) return data;
        steps.push(`inspect:${id}`);
        return { ...data, HostConfig: { ...data.HostConfig, CapAdd: ["NET_ADMIN"] } };
      };
      session.run = async () => { steps.push("guest"); throw new Error("不得执行"); };
      return session;
    },
    async canReuse(session) { steps.push(`reuse:${session.id}`); return session.id !== "warm-sbx-1"; },
  };
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, maxTotalSize: 2 });
  try {
    assert.equal(await pool.warm(baseInput(), 2), 2);
    handoff = true;
    await assert.rejects(new OpenSandboxRunner(client, undefined, { warmPool: pool }).provision(baseInput()), /docker CapAdd/);
    assert.deepEqual(steps, ["reuse:warm-sbx-1", "reuse:warm-sbx-2", "inspect:warm-sbx-2"]);
    assert.deepEqual(fixture.destroyed, ["warm-sbx-1", "warm-sbx-2"]);
    assert.equal(fixture.created.length, 2);
    assert.deepEqual(pool.listProtectedLeaseHandles().sandboxIds, []);
  } finally {
    await pool.close();
  }
});

test("CleanSandboxPool 驱逐过期或不健康容器，invalidateImage 与 close 销毁全部归属资源", async () => {
  let now = 1_000_000;
  let unhealthyId = "";
  const client = createFakePoolClient({ healthyOf: (id) => id !== unhealthyId });
  const pool = new CleanSandboxPool(client, {
    maxSizePerBucket: 2,
    idleTtlMs: 10_000,
    sweepIntervalMs: 0,
    now: () => now,
  });

  try {
    await pool.warm(baseInput({ image: DIGEST_A }), 2);
    await pool.warm(baseInput({ image: DIGEST_B }), 1);
    assert.equal(pool.stats().idleCount, 3);

    // 第一个容器不健康，acquire 自动驱逐并跳过拿到第二个健康容器
    unhealthyId = "warm-sbx-1";
    const acquired = await pool.acquire(baseInput({ image: DIGEST_A }));
    assert.equal(acquired?.id, "warm-sbx-2");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(client.destroyed.includes("warm-sbx-1"));

    // invalidateImage 只销毁 DIGEST_B
    const invalidated = await pool.invalidateImage(DIGEST_B);
    assert.equal(invalidated, 1);
    assert.ok(client.destroyed.includes("warm-sbx-3"));

    // TTL 过期后 sweepExpired 清理剩余容器
    now += 20_000;
    const swept = await pool.sweepExpired();
    assert.ok(swept >= 1);
    assert.equal(pool.stats().idleCount, 0);
  } finally {
    await pool.close();
  }
});

test("CleanSandboxPool cleanupOrphans 仅清理无主 warm-pool 容器，不误删活池或活跃 Job 容器", async () => {
  const client = createFakePoolClient();
  const pool = new CleanSandboxPool(client, {
    maxSizePerBucket: 1,
    sweepIntervalMs: 0,
  });
  try {
    await pool.warm(baseInput(), 1);
    client.listedItems.push(
      { resourceId: "stale-warm-1", jobId: WARM_POOL_JOB_META, attemptId: "dead-bucket" },
      { resourceId: "handed-off-active", jobId: WARM_POOL_JOB_META, attemptId: "old-bucket" },
    );

    const removed = await pool.cleanupOrphans(new Set(["handed-off-active"]));
    assert.deepEqual(removed, { removed: 1, failed: 0 });
    assert.deepEqual(client.destroyed, ["stale-warm-1"]);
    assert.equal(pool.stats().idleCount, 1);
  } finally {
    await pool.close();
  }
  assert.ok(client.destroyed.includes("warm-sbx-1"), "close() 必须销毁全部空闲池容器");
});

test("缺陷 1：补池在途唯一 attempt_id 与移交保护集防止孤儿租约误删，rebindLease 失败必销毁活容器", async () => {
  let releaseCreate!: () => void;
  let seenAttemptIds: string[] = [];
  let protectedDuringCreate: { sandboxIds: string[]; inflightAttemptIds: string[] } | undefined;
  const client = createFakePoolClient({
    async onCreate(_id, input) {
      seenAttemptIds.push(input.metadata["deepsonar.attempt"] ?? "");
      protectedDuringCreate = pool.listProtectedLeaseHandles();
      if (seenAttemptIds.length === 1) {
        await new Promise<void>((resolve) => { releaseCreate = resolve; });
      }
    },
  });
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, sweepIntervalMs: 0 });
  try {
    const warmPromise = pool.warm(baseInput(), 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(seenAttemptIds.length, 1);
    assert.match(seenAttemptIds[0]!, /^warm-[0-9a-f]{8}-1$/);
    assert.ok(
      protectedDuringCreate?.inflightAttemptIds.includes(seenAttemptIds[0]!),
      "补池 create 在途期间唯一 attempt_id 必须受保护",
    );
    releaseCreate();
    await warmPromise;
    assert.deepEqual(pool.listProtectedLeaseHandles().inflightAttemptIds, []);
    assert.deepEqual(pool.listProtectedLeaseHandles().sandboxIds, ["warm-sbx-1"]);

    // 改绑失败且属主未确认回收，即使本地 kill 成功也必须保留租约保护。
    let killed = 0;
    const unconfirmed: string[] = [];
    const origRun = client.create;
    void origRun;
    let releaseRebind!: (err: Error) => void;
    const handoffClient: OpenSandboxClient = {
      async create() {
        const s = await client.create({
          image: DIGEST_A,
          env: {},
          metadata: { "deepsonar.job": WARM_POOL_JOB_META, "deepsonar.attempt": "a" },
          resource: { cpu: "1", memory: "512Mi" },
          timeoutSeconds: null,
          networkPolicy: { defaultAction: "deny", egress: [] },
          volumes: [],
        });
        s.kill = async () => { killed += 1; };
        return s;
      },
      async connect() { return undefined; },
      async list() { return []; },
      async destroy() { throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNKNOWN"); },
      async rebindLease() {
        await new Promise<void>((_resolve, reject) => { releaseRebind = reject; });
      },
    };
    const handoffPool = new CleanSandboxPool(handoffClient, {
      maxSizePerBucket: 1, sweepIntervalMs: 0, onCleanupFailure: id => unconfirmed.push(id),
    });
    const runner = new OpenSandboxRunner(handoffClient, undefined, { warmPool: handoffPool });
    try {
      await handoffPool.warm(baseInput(), 1);
      const id = handoffPool.listIdleSandboxIds()[0]!;
      const provisionPromise = runner.provision(baseInput());
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(
        handoffPool.listProtectedLeaseHandles().sandboxIds.includes(id),
        "移交期间（queue.shift 至 rebindLease 完成前）必须仍在保护集中",
      );
      releaseRebind(new Error("WORKER_PLANE_LEASE_MISSING"));
      await assert.rejects(provisionPromise, /WORKER_PLANE_LEASE_MISSING/);
      assert.equal(killed, 1, "rebindLease 失败即使 client.destroy 缺租约报错，也必须通过 sessions.kill() 终止容器");
      assert.deepEqual(unconfirmed, [id]);
      assert.ok(handoffPool.listProtectedLeaseHandles().sandboxIds.includes(id));
    } finally {
      await runner.close();
    }
  } finally {
    await pool.close();
  }
});

test("缺陷 1/2：cancelProvision 覆盖预热移交在途，warmPoolSize=0 按确认归属回收，属主不明时不跨宿主重连", async () => {
  let killed = 0;
  let releaseRebind!: () => void;
  let startRebind!: () => void;
  const rebinding = new Promise<void>(resolve => { startRebind = resolve; });
  const warmSession: OpenSandboxSession = {
    id: "warm-cancel-1",
    async inspectSecurity() { return dockerSecurity(this.id); },
    async run() { return { exitCode: 0, stdout: JSON.stringify({ contract: "deepsonar.runtime/v1" }), stderr: "" }; },
    async runAsync() { throw new Error("unused"); },
    async writeFile() {},
    async readFile() { return Buffer.alloc(0); },
    async getState() { return "Running"; },
    async kill() { killed += 1; },
    async close() {},
  };
  const client: OpenSandboxClient = {
    async create() { return warmSession; },
    async connect() { return undefined; },
    async list() { return []; },
    async destroy() {},
    async rebindLease() { startRebind(); await new Promise<void>((resolve) => { releaseRebind = resolve; }); },
  };
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, sweepIntervalMs: 0 });
  const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
  try {
    await pool.warm(baseInput(), 1);
    const req = baseInput();
    const rejected = assert.rejects(runner.provision(req), /取消/);
    await rebinding;
    let returned = false;
    const cancel = runner.cancelProvision(req).then(() => { returned = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(returned, false, "租约改绑尚未结束");
    assert.equal(killed, 0, "不能在改绑期间销毁");
    releaseRebind();
    await Promise.all([cancel, rejected]);
    assert.equal(killed, 1);
  } finally {
    await runner.close();
  }

  // warmPool 未启用（warmPoolSize === 0）时，OpenSandboxRunner.cleanupWarmPoolOrphans 仍清理遗留孤儿：
  // - 无租约或无效句柄不跨节点重连，只有属主确认销毁才计入 removed；
  // - 真正销毁失败计 failed 且不谎报 removed；
  // - waiting_human / host_cleanup 受保护沙箱绝不被误删。
  const listed = [
    { resourceId: "orphan-confirmed", jobId: WARM_POOL_JOB_META, attemptId: "old-0" },
    { resourceId: "orphan-no-lease", jobId: WARM_POOL_JOB_META, attemptId: "old-1" },
    { resourceId: "bad/id", jobId: WARM_POOL_JOB_META, attemptId: "old-4" },
    { resourceId: "ambiguous", jobId: WARM_POOL_JOB_META, attemptId: "old-5" },
    { resourceId: "ambiguous", jobId: WARM_POOL_JOB_META, attemptId: "old-6" },
    { resourceId: "orphan-broken", jobId: WARM_POOL_JOB_META, attemptId: "old-2" },
    { resourceId: "waiting-human-sbx", jobId: WARM_POOL_JOB_META, attemptId: "old-3" },
  ];
  const attempted: string[] = [];
  const zeroPoolClient: OpenSandboxClient = {
    async create() { throw new Error("unused"); },
    async list() { return [...listed]; },
    async destroy(id) {
      attempted.push(id);
      if (id === "orphan-confirmed") return;
      throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNKNOWN");
    },
    async connect() { attempted.push("connect"); return undefined; },
  };
  const zeroPoolRunner = new OpenSandboxRunner(zeroPoolClient);
  const cleanupResult = await zeroPoolRunner.cleanupWarmPoolOrphans(new Set(["waiting-human-sbx"]));
  assert.deepEqual(cleanupResult, { removed: 1, failed: 2 });
  assert.deepEqual(attempted, ["orphan-confirmed", "orphan-no-lease", "orphan-broken"]);
  assert.ok(listed.some((item) => item.resourceId === "waiting-human-sbx"), "waiting_human 沙箱绝不可被误杀");
});

for (const [reason, ids] of [["空集", []], ["候选已移交", ["gone"]]] as const) {
  test(`定向驱逐${reason}时不删其它节点，冷创建只尝试一次`, async () => {
    const client = createFakePoolClient();
    const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, maxTotalSize: 2, sweepIntervalMs: 0 });
    const next = baseInput({ image: DIGEST_B });
    let attempts = 0;
    try {
      await pool.warm(baseInput(), 2);
      const original = pool.listIdleSandboxIds();
      client.preferredEvictions = async () => new Set(ids);
      client.create = async () => { attempts++; throw new WorkerPlaneNoCapacityError(); };
      const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
      await assert.rejects(runner.provision(next), WorkerPlaneNoCapacityError);
      assert.equal(attempts, 1);
      assert.equal(await pool.evictOldestIdle(mapOpenSandboxCreateInput(next)), false);
      assert.deepEqual(client.destroyed, []);
      assert.deepEqual(pool.listIdleSandboxIds(), original);
    } finally {
      await pool.close();
    }
  });

  test(`满池补池遇到${reason}时不跨档换桶`, async () => {
    const client = createFakePoolClient();
    client.preferredEvictions = async () => new Set(ids);
    const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, maxTotalSize: 2, sweepIntervalMs: 0 });
    try {
      assert.equal(await pool.warm(baseInput(), 2), 2);
      assert.equal(await pool.warm(baseInput({ image: DIGEST_B })), 0);
      assert.deepEqual(client.destroyed, []);
      assert.equal(pool.stats().idleCount, 2);
    } finally {
      await pool.close();
    }
  });
}

test("等待定向候选期间发生镜像失效，不再驱逐旧桶或回填失效镜像", async () => {
  const client = createFakePoolClient();
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
  let release!: (ids: ReadonlySet<string>) => void;
  const candidates = new Promise<ReadonlySet<string>>(resolve => { release = resolve; });
  client.preferredEvictions = () => candidates;
  try {
    await pool.warm(baseInput());
    const idle = pool.listIdleSandboxIds();
    const pending = pool.warm(baseInput({ image: DIGEST_B }));
    await pool.invalidateImage(DIGEST_B);
    release(new Set(idle));
    assert.equal(await pending, 0);
    assert.deepEqual(client.destroyed, []);
    assert.deepEqual(pool.listIdleSandboxIds(), idle);
  } finally {
    release(new Set());
    await pool.close();
  }
});

for (const path of ["直接取用", "业务冷创建"] as const) {
  test(`${path}：满池时按同档 LRU 换桶，下一次取用命中新镜像`, async t => {
    const order: string[] = [];
    const client = createFakePoolClient({
      onCreate: (_id, input) => {
        if (input.image === DIGEST_B) order.push(input.metadata["deepsonar.job"] === WARM_POOL_JOB_META ? "补池" : "冷创建");
      },
    });
    const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, maxTotalSize: 2, sweepIntervalMs: 0 });
    const next = baseInput({ image: DIGEST_B });
    try {
      await pool.warm(baseInput(), 2);
      const [unrelated, target] = pool.listIdleSandboxIds();
      client.preferredEvictions = async (_input, idleIds) => {
        order.push("选择");
        assert.deepEqual(idleIds, [unrelated, target]);
        return new Set([target!]);
      };
      if (path === "直接取用") {
        assert.equal(await pool.acquire(next), undefined);
      } else {
        const runner = new OpenSandboxRunner(client, undefined, { warmPool: pool });
        const handle = await runner.provision(next);
        await runner.destroy(handle);
      }
      await t.waitFor(() => assert.equal(pool.stats().inflightRefills, 0));
      assert.deepEqual(order, path === "直接取用" ? ["选择", "补池"] : ["冷创建", "选择", "补池"]);
      assert.ok(client.destroyed.includes(target!));
      assert.ok(pool.listIdleSandboxIds().includes(unrelated!));
      const warmed = await pool.acquire(next);
      assert.ok(warmed);
      assert.equal(client.created.find(row => row.id === warmed.id)?.input.image, DIGEST_B);
      pool.completeHandoff(warmed.id);
      await client.destroy!(warmed.id);
    } finally {
      await pool.close();
    }
  });
}

test("缺陷 3：按 workerMaxSandboxes 限顶预热池总容量，满容 LRU 驱逐旧桶，冷创建缺槽主动驱逐空闲预热容器重试", async () => {
  assert.equal(resolveWarmPoolMaxTotalSize({ requestedPerBucket: 4, workerMaxSandboxes: 8 }), 4);
  assert.equal(resolveWarmPoolMaxTotalSize({ requestedPerBucket: 8, workerMaxSandboxes: 8 }), 4);
  assert.equal(resolveWarmPoolMaxTotalSize({ requestedPerBucket: 2, workerMaxSandboxes: 2 }), 1);
  assert.equal(resolveWarmPoolMaxTotalSize({ requestedPerBucket: 2, workerMaxSandboxes: 1 }), 0);

  // 多桶满额时，新镜像补池必须 LRU 驱逐旧桶最老空闲容器，不锁死新镜像预热。
  let now = 1_000;
  const client = createFakePoolClient();
  const pool = new CleanSandboxPool(client, {
    maxSizePerBucket: 2,
    maxTotalSize: 2,
    sweepIntervalMs: 0,
    now: () => { now += 100; return now; },
  });
  try {
    await pool.warm(baseInput({ image: DIGEST_A }), 2);
    assert.equal(pool.stats().idleCount, 2);
    const warmedB = await pool.warm(baseInput({ image: DIGEST_B }), 1);
    assert.equal(warmedB, 1, "满总容量时新桶必须通过 LRU 驱逐旧桶最老容器腾出名额");
    assert.ok(client.destroyed.includes("warm-sbx-1"), "应优先驱逐最旧空闲容器 warm-sbx-1");
    assert.equal(pool.stats().idleCount, 2);
  } finally {
    await pool.close();
  }

  // 非预热任务冷创建遭遇 WORKER_PLANE_NO_CAPACITY 时，必须主动驱逐最旧空闲预热容器并重试成功。
  const capacity = 1;
  const activeLeases = new Set<string>();
  let seq = 0;
  const manifestBody = JSON.stringify({ contract: "deepsonar.runtime/v1" });
  const cappedClient: OpenSandboxClient = {
    async create() {
      if (activeLeases.size >= capacity) {
        throw new Error("WORKER_PLANE_NO_CAPACITY");
      }
      seq += 1;
      const id = `capped-sbx-${seq}`;
      activeLeases.add(id);
      return {
        id,
        inspectSecurity: async () => dockerSecurity(id),
        async run(cmd) {
          if (cmd.includes("tool-manifest.json") && cmd.includes("cat ")) {
            return { exitCode: 0, stdout: manifestBody, stderr: "" };
          }
          if (cmd === "cat /proc/mounts") {
            return { exitCode: 0, stdout: "overlay /workspace/.deepsonar/shared overlay ro 0 0\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runAsync() { throw new Error("unused"); },
        async writeFile() {},
        async readFile() { return Buffer.alloc(0); },
        async getState() { return "Running"; },
        async kill() {},
        async close() {},
      };
    },
    async connect() { return undefined; },
    async list() { return []; },
    async destroy(id) { activeLeases.delete(id); },
  };
  const cappedPool = new CleanSandboxPool(cappedClient, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
  const runner = new OpenSandboxRunner(cappedClient, undefined, {
    warmPool: cappedPool,
  });
  try {
    await cappedPool.warm(baseInput({ image: DIGEST_A }), 1);
    assert.equal(activeLeases.size, 1);
    const coldHandle = await runner.provision(baseInput({
      image: DIGEST_A,
      // 携带非白名单自定义 env 强制绕过预热池走冷创建
      env: { DEEPSONAR_ALLOW_EGRESS: "1", DEEPSONAR_DEVICE_BROKER_TOKEN: "tok" },
    }));
    assert.equal(coldHandle.sandboxId, "capped-sbx-2");
    assert.equal(cappedPool.stats().idleCount, 0, "冷创建缺槽时必须已驱逐空闲预热容器释放租约");
  } finally {
    await runner.close();
  }
});

test("缺陷 4：invalidateImage 按代次拦截旧在途补池回填，即使期间并发 acquire 也不得解除失效保护", async () => {
  let releaseOldRefill!: () => void;
  let createCalls = 0;
  const client = createFakePoolClient({
    async onCreate() {
      createCalls += 1;
      if (createCalls === 1) {
        await new Promise<void>((resolve) => { releaseOldRefill = resolve; });
      }
    },
  });
  const pool = new CleanSandboxPool(client, { maxSizePerBucket: 2, sweepIntervalMs: 0 });
  try {
    // 1. 触发旧补池（挂起在 create 中）
    const oldWarm = pool.warm(baseInput({ image: DIGEST_A }), 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(createCalls, 1);

    // 2. 按裸 sha256 摘要触发镜像失效，推进代次
    const digestOnly = DIGEST_A.slice(DIGEST_A.indexOf("sha256:"));
    await pool.invalidateImage(digestOnly);

    // 3. 在旧补池返回前，模拟一个旧冻结快照 Job 调用 acquire（绝不得清除失效代次）
    const missed = await pool.acquire(baseInput({ image: DIGEST_A }));
    assert.equal(missed, undefined);

    // 4. 放行旧补池：必须因 epoch 过期而被销毁，绝不入桶！
    releaseOldRefill();
    await oldWarm;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(client.destroyed.includes("warm-sbx-1"), "失效前发起的旧在途补池必须被销毁，绝不入桶");
    assert.ok(!pool.listIdleSandboxIds().includes("warm-sbx-1"));
  } finally {
    await pool.close();
  }
});

test("WorkerPlaneNoCapacityError 与 onExternalCreateStart 围栏在冷创建、驱逐重试、未托管 client 和预热移交下的语义", async () => {
  assert.equal(isWorkerPlaneNoCapacityError(new WorkerPlaneNoCapacityError()), true);
  assert.equal(isWorkerPlaneNoCapacityError(Object.assign(new Error("saturated"), { code: "WORKER_PLANE_NO_CAPACITY" })), true);
  assert.equal(isWorkerPlaneNoCapacityError(new Error("WORKER_PLANE_NO_CAPACITY")), true);
  assert.equal(isWorkerPlaneNoCapacityError(new Error("ECONNRESET")), false);

  const manifestBody = JSON.stringify({ contract: "deepsonar.runtime/v1" });
  const makeSession = (id: string): OpenSandboxSession => ({
    id,
    inspectSecurity: async () => dockerSecurity(id),
    async run(cmd) {
      if (cmd.includes("tool-manifest.json") && cmd.includes("cat ")) {
        return { exitCode: 0, stdout: manifestBody, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runAsync() { throw new Error("unused"); },
    async writeFile() {},
    async readFile() { return Buffer.alloc(0); },
    async getState() { return "Running"; },
    async kill() {},
    async close() {},
  });

  // 1) managesOutboundCreateFence=true 且驱逐后仍无容量 -> onExternalCreateStart 必须保持 0 次。
  let warmIdle = new Set<string>(["warm-1"]);
  let createCalls = 0;
  let fenceCalls = 0;
  const managedAlwaysFull: OpenSandboxClient = {
    managesOutboundCreateFence: true,
    async create() {
      createCalls += 1;
      throw new WorkerPlaneNoCapacityError();
    },
    async connect() { return undefined; },
    async list() { return []; },
    async destroy(id) { warmIdle.delete(id); },
  };
  const poolAlwaysFull = new CleanSandboxPool(managedAlwaysFull, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
  const runnerFull = new OpenSandboxRunner(managedAlwaysFull, undefined, { warmPool: poolAlwaysFull });
  assert.equal(runnerFull.supportsExternalCreateFence, true);
  try {
    warmIdle = new Set();
    await assert.rejects(
      () => runnerFull.provision(baseInput({
        image: DIGEST_A,
        env: { DEEPSONAR_ALLOW_EGRESS: "1", DEEPSONAR_DEVICE_BROKER_TOKEN: "tok" },
        onExternalCreateStart: () => { fenceCalls += 1; },
      })),
      (err) => err instanceof WorkerPlaneNoCapacityError,
    );
    assert.equal(fenceCalls, 0);
    assert.equal(createCalls, 1);
  } finally {
    await runnerFull.close();
  }

  // 2) managesOutboundCreateFence=true：先无容量再驱逐重试成功 -> 仅在真正发出 create 前触发 1 次。
  const events: string[] = [];
  let attempt = 0;
  let warmCreated = false;
  const retryClient: OpenSandboxClient = {
    managesOutboundCreateFence: true,
    async create(input) {
      if (!warmCreated && input.metadata["deepsonar.job"] === WARM_POOL_JOB_META) {
        warmCreated = true;
        return makeSession("warm-evict-me");
      }
      attempt += 1;
      if (attempt === 1) {
        events.push("no_capacity");
        throw new WorkerPlaneNoCapacityError();
      }
      input.onBeforeOutboundCreate?.();
      events.push("outbound_create");
      return makeSession("cold-ok");
    },
    async connect() { return undefined; },
    async list() { return []; },
    async destroy() { events.push("evict"); },
  };
  const retryPool = new CleanSandboxPool(retryClient, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
  const runnerRetry = new OpenSandboxRunner(retryClient, undefined, { warmPool: retryPool });
  try {
    await retryPool.warm(baseInput({ image: DIGEST_A }), 1);
    const handle = await runnerRetry.provision(baseInput({
      image: DIGEST_A,
      // 强制绕过预热池走冷创建，触发驱逐重试路径
      env: { DEEPSONAR_ALLOW_EGRESS: "1", DEEPSONAR_DEVICE_BROKER_TOKEN: "tok" },
      onExternalCreateStart: () => { events.push("fence"); },
    }));
    assert.equal(handle.sandboxId, "cold-ok");
    assert.deepEqual(events, ["no_capacity", "evict", "fence", "outbound_create"]);
  } finally {
    await runnerRetry.close();
  }

  // 3) 未声明 managesOutboundCreateFence 的 client -> fail-closed 在调用 client.create 前触发围栏。
  const unmanagedEvents: string[] = [];
  const unmanagedClient: OpenSandboxClient = {
    async create(input) {
      assert.equal(input.onBeforeOutboundCreate, undefined);
      unmanagedEvents.push("outbound_create");
      throw new WorkerPlaneNoCapacityError();
    },
    async connect() { return undefined; },
    async list() { return []; },
  };
  const runnerUnmanaged = new OpenSandboxRunner(unmanagedClient);
  try {
    await assert.rejects(() => runnerUnmanaged.provision(baseInput({
      image: DIGEST_A,
      onExternalCreateStart: () => { unmanagedEvents.push("fence"); },
    })));
    assert.deepEqual(unmanagedEvents, ["fence", "outbound_create"]);
  } finally {
    await runnerUnmanaged.close();
  }

  // 4) 命中预热池 -> 在 rebindLease 之前同步触发 onExternalCreateStart。
  const warmEvents: string[] = [];
  const warmClient: OpenSandboxClient = {
    async create() { return makeSession("warm-hit-1"); },
    async connect() { return undefined; },
    async list() { return []; },
    async destroy() {},
    async rebindLease() { warmEvents.push("rebind"); },
  };
  const warmPool = new CleanSandboxPool(warmClient, { maxSizePerBucket: 1, maxTotalSize: 1, sweepIntervalMs: 0 });
  const runnerWarm = new OpenSandboxRunner(warmClient, undefined, { warmPool });
  try {
    await warmPool.warm(baseInput({ image: DIGEST_A }), 1);
    const handle = await runnerWarm.provision(baseInput({
      image: DIGEST_A,
      onExternalCreateStart: () => { warmEvents.push("fence"); },
    }));
    assert.equal(handle.sandboxId, "warm-hit-1");
    assert.deepEqual(warmEvents, ["fence", "rebind"]);
  } finally {
    await runnerWarm.close();
  }
});
