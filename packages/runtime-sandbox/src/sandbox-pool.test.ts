import assert from "node:assert/strict";
import test from "node:test";
import type { ProvisionInput } from "./index.js";
import type { OpenSandboxClient, OpenSandboxCreateInput, OpenSandboxSession } from "./opensandbox.js";
import {
  CleanSandboxPool,
  WARM_POOL_JOB_META,
  resolveCleanPoolBucket,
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
        async run(command) {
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
    assert.equal(removed, 1);
    assert.deepEqual(client.destroyed, ["stale-warm-1"]);
    assert.equal(pool.stats().idleCount, 1);
  } finally {
    await pool.close();
  }
  assert.ok(client.destroyed.includes("warm-sbx-1"), "close() 必须销毁全部空闲池容器");
});
