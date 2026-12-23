import { createHash, randomUUID } from "node:crypto";
import type { ProvisionInput } from "./index.js";
import {
  mapOpenSandboxCreateInput,
  requireOpenSandboxLimits,
  type OpenSandboxClient,
  type OpenSandboxCreateInput,
  type OpenSandboxSession,
} from "./opensandbox.js";
import { OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META } from "./opensandbox-version.js";

/** 预热池容器在 metadata[deepsonar.job] 中使用的固定哨兵值（非 UUID，不触发业务 Job 孤儿误杀）。 */
export const WARM_POOL_JOB_META = "warm-pool";
export const WARM_POOL_INSTANCE_META = "deepsonar.warm_pool_instance";
export const DEFAULT_WARM_POOL_IDLE_TTL_MS = 300_000;
export const MAX_WARM_POOL_SIZE_PER_BUCKET = 8;

const IMMUTABLE_IMAGE_DIGEST_RE = /^.+@sha256:[0-9a-f]{64}$/;
const LIVENESS_PROBE_TIMEOUT_MS = 3_000;

/**
 * 允许参与预热池桶键的非敏感静态环境变量白名单。
 * 任何不在此白名单（且非仅进程级注入键）的自定义 env（如设备租约、凭据、覆盖配置）
 * 一律 fail-closed 绕过预热池，走常规冷创建。
 */
const POOL_BUCKET_ENV_KEYS = new Set([
  "DEEPSONAR_ALLOW_EGRESS",
  "DEEPSONAR_API_BASE_URL",
  "DEEPSONAR_TRAFFIC_AUDIT_TLS_IMPERSONATE",
  "MITM_CA_STABILIZE_WINDOW",
]);

/**
 * 仅由 runRealAgent 在进程级 cliEnv 中注入、容器启动期不读取的按 Job 标识键。
 * 预热容器创建时严禁携带这些键，确保池内容器零 Job 标识与零凭据。
 */
const POOL_PROCESS_ONLY_ENV_KEYS = new Set(["DEEPSONAR_JOB_ID"]);

export type CleanSandboxPoolEvent = "hit" | "miss" | "bypass" | "evict";

export interface CleanSandboxPoolOptions {
  /** 每个桶保留的最大空闲洁净容器数（0 表示禁用，范围 0..8）。 */
  maxSizePerBucket: number;
  /** 全部桶合计保留的最大空闲容器数（默认 maxSizePerBucket * 2，防止多镜像内存膨胀）。 */
  maxTotalSize?: number;
  /** 空闲容器最大存活毫秒数（默认 300_000ms）。 */
  idleTtlMs?: number;
  /** 空闲扫描周期毫秒数（默认 min(30_000, max(1_000, idleTtlMs / 4))；0 表示关闭定时器）。 */
  sweepIntervalMs?: number;
  /** 时钟注入（单测用）。 */
  now?: () => number;
  /** 观测事件回调（用于指标计数）。 */
  onEvent?: (event: CleanSandboxPoolEvent) => void;
}

export interface CleanSandboxPoolStats {
  idleCount: number;
  bucketCount: number;
  inflightRefills: number;
  closed: boolean;
}

interface PoolBucketSpec {
  bucketKey: string;
  image: string;
  createTemplate: ProvisionInput;
}

interface PooledSandboxEntry {
  session: OpenSandboxSession;
  image: string;
  bucketKey: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * 计算预热池洁净桶规格。
 * 不满足不可变摘要、零挂载、零流量审计、纯静态环境白名单任一条件时返回 null（fail-closed）。
 */
export function resolveCleanPoolBucket(input: ProvisionInput): PoolBucketSpec | null {
  if (!IMMUTABLE_IMAGE_DIGEST_RE.test(input.image)) return null;
  if (input.sharedAssetsMount) return null;
  if ((input.workspaceSnapshotMounts?.length ?? 0) > 0) return null;
  if (input.trafficAudit?.enabled) return null;

  let limits: { cpu: number; memoryMiB: number; pidsLimit: number };
  try {
    limits = requireOpenSandboxLimits(input.limits);
  } catch {
    return null;
  }

  const staticEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (POOL_PROCESS_ONLY_ENV_KEYS.has(key)) continue;
    if (!POOL_BUCKET_ENV_KEYS.has(key)) return null;
    staticEnv[key] = value;
  }

  const sortedEnv = Object.fromEntries(
    Object.keys(staticEnv).sort().map((key) => [key, staticEnv[key]!]),
  );

  const canonical = JSON.stringify({
    image: input.image,
    network: input.network,
    gatewayUpstreamUrl: input.gatewayUpstreamUrl ?? "",
    kubernetesResources: Boolean(input.kubernetesResources),
    limits,
    env: sortedEnv,
  });
  const bucketKey = createHash("sha256").update(canonical, "utf8").digest("hex");

  const createTemplate: ProvisionInput = {
    jobId: WARM_POOL_JOB_META,
    attemptId: bucketKey.slice(0, 32),
    image: input.image,
    env: sortedEnv,
    network: input.network,
    gatewayUpstreamUrl: input.gatewayUpstreamUrl,
    limits: input.limits,
    kubernetesResources: input.kubernetesResources,
    provisionTimeoutSec: input.provisionTimeoutSec,
  };

  return { bucketKey, image: input.image, createTemplate };
}

/**
 * 洁净预热沙箱池（Strict One-Shot Consume-and-Destroy）：
 * - 池内仅存放从未运行过业务命令、零挂载、零凭据的全新容器；
 * - 按不可变镜像摘要、网络策略、资源硬限制与静态环境白名单分桶隔离；
 * - 每次取出后立即移出池并移交单次 Job，绝不回收复用，用完即销毁。
 */
export class CleanSandboxPool {
  private readonly maxSizePerBucket: number;
  private readonly maxTotalSize: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: CleanSandboxPoolEvent) => void;
  private readonly instanceId = randomUUID();
  private readonly buckets = new Map<string, PooledSandboxEntry[]>();
  private readonly inflightByBucket = new Map<string, Set<Promise<void>>>();
  private readonly invalidatedImages = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(
    private readonly client: OpenSandboxClient,
    options: CleanSandboxPoolOptions,
  ) {
    this.maxSizePerBucket = Math.max(0, Math.min(MAX_WARM_POOL_SIZE_PER_BUCKET, Math.trunc(options.maxSizePerBucket)));
    this.maxTotalSize = Math.max(
      this.maxSizePerBucket,
      Math.trunc(options.maxTotalSize ?? this.maxSizePerBucket * 2),
    );
    this.idleTtlMs = Math.max(1_000, Math.trunc(options.idleTtlMs ?? DEFAULT_WARM_POOL_IDLE_TTL_MS));
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;

    const sweepMs = options.sweepIntervalMs ?? Math.min(30_000, Math.max(1_000, Math.floor(this.idleTtlMs / 4)));
    if (this.maxSizePerBucket > 0 && sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpired();
      }, sweepMs);
      this.sweepTimer.unref();
    }
  }

  stats(): CleanSandboxPoolStats {
    let idleCount = 0;
    for (const entries of this.buckets.values()) idleCount += entries.length;
    let inflightRefills = 0;
    for (const tasks of this.inflightByBucket.values()) inflightRefills += tasks.size;
    return {
      idleCount,
      bucketCount: this.buckets.size,
      inflightRefills,
      closed: this.closed,
    };
  }

  /** 返回当前进程预热池持有的空闲容器 ID，用于保护其在运行期不被误判为孤儿租约。 */
  listIdleSandboxIds(): string[] {
    const ids: string[] = [];
    for (const entries of this.buckets.values()) {
      for (const entry of entries) ids.push(entry.session.id);
    }
    return ids;
  }

  /**
   * 尝试按请求规格从预热池原子取出一个洁净容器（一次性消费，绝不归还）。
   * 不符合洁净池准入条件时直接返回 undefined（fail-closed），不触发该请求的预热。
   */
  async acquire(input: ProvisionInput): Promise<OpenSandboxSession | undefined> {
    if (this.closed || this.maxSizePerBucket <= 0 || input.signal?.aborted) {
      this.onEvent?.("bypass");
      return undefined;
    }
    const spec = resolveCleanPoolBucket(input);
    if (!spec) {
      this.onEvent?.("bypass");
      return undefined;
    }
    this.invalidatedImages.delete(spec.image);

    const queue = this.buckets.get(spec.bucketKey);
    while (queue && queue.length > 0) {
      const entry = queue.shift()!;
      if (queue.length === 0) this.buckets.delete(spec.bucketKey);

      if (input.signal?.aborted || this.closed || entry.expiresAt <= this.now()) {
        this.onEvent?.("evict");
        void this.destroySession(entry.session);
        if (input.signal?.aborted || this.closed) return undefined;
        continue;
      }

      const healthy = await this.probeHealthy(entry.session);
      if (!healthy) {
        this.onEvent?.("evict");
        void this.destroySession(entry.session);
        continue;
      }

      if (input.signal?.aborted || this.closed) {
        this.onEvent?.("evict");
        void this.destroySession(entry.session);
        return undefined;
      }

      this.onEvent?.("hit");
      this.scheduleRefill(spec);
      return entry.session;
    }

    this.onEvent?.("miss");
    this.scheduleRefill(spec);
    return undefined;
  }

  /** 主动预热指定规格的一个或多个洁净容器（用于测试或启动预热）。 */
  async warm(input: ProvisionInput, count = 1): Promise<number> {
    if (this.closed || this.maxSizePerBucket <= 0) return 0;
    const spec = resolveCleanPoolBucket(input);
    if (!spec) return 0;
    this.invalidatedImages.delete(spec.image);
    const desired = Math.max(0, Math.min(this.maxSizePerBucket, Math.trunc(count)));
    const created: Promise<void>[] = [];
    for (let i = 0; i < desired; i += 1) {
      const task = this.spawnRefillTask(spec);
      if (!task) break;
      created.push(task);
    }
    await Promise.allSettled(created);
    return this.buckets.get(spec.bucketKey)?.length ?? 0;
  }

  /** 清理已过期的空闲容器。 */
  async sweepExpired(): Promise<number> {
    const now = this.now();
    const expired: OpenSandboxSession[] = [];
    for (const [bucketKey, entries] of this.buckets.entries()) {
      const kept: PooledSandboxEntry[] = [];
      for (const entry of entries) {
        if (entry.expiresAt <= now) {
          expired.push(entry.session);
        } else {
          kept.push(entry);
        }
      }
      if (kept.length === 0) this.buckets.delete(bucketKey);
      else this.buckets.set(bucketKey, kept);
    }
    for (const session of expired) {
      this.onEvent?.("evict");
      await this.destroySession(session);
    }
    return expired.length;
  }

  /** 立即销毁指定镜像摘要在池中的所有空闲容器，并阻止进行中的旧补池回填。 */
  async invalidateImage(imageRef: string): Promise<number> {
    this.invalidatedImages.add(imageRef);
    const doomed: OpenSandboxSession[] = [];
    for (const [bucketKey, entries] of this.buckets.entries()) {
      const kept = entries.filter((entry) => {
        if (entry.image === imageRef) {
          doomed.push(entry.session);
          return false;
        }
        return true;
      });
      if (kept.length === 0) this.buckets.delete(bucketKey);
      else this.buckets.set(bucketKey, kept);
    }
    await Promise.allSettled(
      doomed.map(async (session) => {
        this.onEvent?.("evict");
        await this.destroySession(session);
      }),
    );
    return doomed.length;
  }

  /**
   * 清理上次异常退出遗留的 warm-pool 容器（仅销毁不属于当前空闲池且不被活跃 Job 引用的资源）。
   */
  async cleanupOrphans(activeSandboxIds: ReadonlySet<string> = new Set()): Promise<number> {
    const ownedIdle = new Set(this.listIdleSandboxIds());
    const listed = await this.client.list({ jobId: WARM_POOL_JOB_META });
    let removed = 0;
    for (const resource of listed) {
      if (resource.jobId !== WARM_POOL_JOB_META) continue;
      if (ownedIdle.has(resource.resourceId) || activeSandboxIds.has(resource.resourceId)) continue;
      await this.destroyById(resource.resourceId);
      removed += 1;
    }
    return removed;
  }

  /** 关闭预热池并销毁所有空闲与在途补池容器。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const doomed: OpenSandboxSession[] = [];
    for (const entries of this.buckets.values()) {
      for (const entry of entries) doomed.push(entry.session);
    }
    this.buckets.clear();
    const inflight: Promise<void>[] = [];
    for (const tasks of this.inflightByBucket.values()) {
      for (const task of tasks) inflight.push(task);
    }
    await Promise.allSettled([
      ...doomed.map((session) => this.destroySession(session)),
      ...inflight,
    ]);
  }

  private totalCapacityInUse(): number {
    let total = 0;
    for (const entries of this.buckets.values()) total += entries.length;
    for (const tasks of this.inflightByBucket.values()) total += tasks.size;
    return total;
  }

  private scheduleRefill(spec: PoolBucketSpec): void {
    if (this.closed || this.maxSizePerBucket <= 0) return;
    void this.spawnRefillTask(spec);
  }

  private spawnRefillTask(spec: PoolBucketSpec): Promise<void> | null {
    if (this.closed || this.maxSizePerBucket <= 0) return null;
    const idleInBucket = this.buckets.get(spec.bucketKey)?.length ?? 0;
    const inflightSet = this.inflightByBucket.get(spec.bucketKey);
    const inflightInBucket = inflightSet?.size ?? 0;
    if (idleInBucket + inflightInBucket >= this.maxSizePerBucket) return null;
    if (this.totalCapacityInUse() >= this.maxTotalSize) return null;

    const bucketTasks = inflightSet ?? new Set<Promise<void>>();
    this.inflightByBucket.set(spec.bucketKey, bucketTasks);

    const createInput: OpenSandboxCreateInput = mapOpenSandboxCreateInput({
      ...spec.createTemplate,
      resourceLabels: { [WARM_POOL_INSTANCE_META]: this.instanceId },
    });
    createInput.metadata[OPENSANDBOX_JOB_META] = WARM_POOL_JOB_META;
    createInput.metadata[OPENSANDBOX_ATTEMPT_META] = spec.bucketKey.slice(0, 32);

    const task = (async () => {
      let session: OpenSandboxSession | undefined;
      try {
        session = await this.client.create(createInput);
        const currentBucket = this.buckets.get(spec.bucketKey) ?? [];
        if (
          this.closed
          || this.invalidatedImages.has(spec.image)
          || currentBucket.length >= this.maxSizePerBucket
        ) {
          await this.destroySession(session);
          return;
        }
        const createdAt = this.now();
        currentBucket.push({
          session,
          image: spec.image,
          bucketKey: spec.bucketKey,
          createdAt,
          expiresAt: createdAt + this.idleTtlMs,
        });
        this.buckets.set(spec.bucketKey, currentBucket);
      } catch {
        // 补池失败属于后台优化失效，不得影响主调度路径；已建半成品仍须销毁。
        if (session) await this.destroySession(session);
      }
    })().finally(() => {
      bucketTasks.delete(task);
      if (bucketTasks.size === 0) this.inflightByBucket.delete(spec.bucketKey);
    });

    bucketTasks.add(task);
    return task;
  }

  private async probeHealthy(session: OpenSandboxSession): Promise<boolean> {
    try {
      const state = await session.getState();
      if (!/^running$/i.test(state)) return false;
      const probe = await session.run("true", { timeoutMs: LIVENESS_PROBE_TIMEOUT_MS });
      return probe.exitCode === 0;
    } catch {
      return false;
    }
  }

  private async destroySession(session: OpenSandboxSession): Promise<void> {
    await session.kill().catch(() => {});
    await session.close().catch(() => {});
    if (this.client.destroy) {
      await this.client.destroy(session.id).catch(() => {});
    }
  }

  private async destroyById(resourceId: string): Promise<void> {
    if (this.client.destroy) {
      await this.client.destroy(resourceId).catch(() => {});
      return;
    }
    const session = await this.client.connect(resourceId).catch(() => undefined);
    if (!session) return;
    await session.kill().catch(() => {});
    await session.close().catch(() => {});
  }
}
