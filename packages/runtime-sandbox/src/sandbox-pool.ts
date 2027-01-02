import { createHash, randomUUID } from "node:crypto";
import type { ProvisionInput } from "./index.js";
import { hostSecurityBackend } from "./opensandbox-security.js";
import {
  admitOpenSandboxSession,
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
const IMAGE_DIGEST_SUFFIX_RE = /@?(sha256:[0-9a-f]{64})$/i;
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

export interface WarmPoolLeaseProtection {
  readonly sandboxIds: string[];
  readonly inflightAttemptIds: string[];
}

export interface WarmPoolOrphanCleanupResult {
  readonly removed: number;
  readonly failed: number;
}

export interface CleanSandboxPoolOptions {
  kubernetesResources?: boolean;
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
  /** 销毁或孤儿清理失败回调（用于指标与告警，禁止静默吞错）。 */
  onCleanupFailure?: (sandboxId: string, error: unknown) => void;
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

function extractDigest(imageRefOrDigest: string): string | null {
  const match = IMAGE_DIGEST_SUFFIX_RE.exec(imageRefOrDigest.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

function imageMatchesInvalidationTarget(image: string, target: string, targetDigest: string | null): boolean {
  if (image === target) return true;
  if (!targetDigest) return false;
  return extractDigest(image) === targetDigest;
}

export const WORKER_PLANE_NO_CAPACITY_CODE = "WORKER_PLANE_NO_CAPACITY";

export class WorkerPlaneNoCapacityError extends Error {
  readonly code = WORKER_PLANE_NO_CAPACITY_CODE;
  constructor(message = WORKER_PLANE_NO_CAPACITY_CODE) {
    super(message);
    this.name = "WorkerPlaneNoCapacityError";
  }
}

/** 识别 Worker 平面容量不足错误（用于冷创建触发空闲预热容器主动让位与延后准入）。 */
export function isWorkerPlaneNoCapacityError(error: unknown): boolean {
  if (error instanceof WorkerPlaneNoCapacityError) return true;
  if ((error as { code?: unknown } | null)?.code === WORKER_PLANE_NO_CAPACITY_CODE) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes(WORKER_PLANE_NO_CAPACITY_CODE);
}

/**
 * 按 Worker 节点单机沙箱容量上限计算预热池总容量封顶，确保至少为非预热任务
 * （含共享资产/快照/流量审计/设备租约/新镜像）保留不少于一半且至少 1 个槽位。
 */
export function resolveWarmPoolMaxTotalSize(input: {
  requestedPerBucket: number;
  workerMaxSandboxes: number;
}): number {
  const perBucket = Math.max(0, Math.min(MAX_WARM_POOL_SIZE_PER_BUCKET, Math.trunc(input.requestedPerBucket)));
  const workerCap = Math.max(0, Math.trunc(input.workerMaxSandboxes));
  if (perBucket <= 0 || workerCap <= 1) return 0;
  const reservedHeadroom = Math.max(1, Math.ceil(workerCap / 2));
  const allowedTotal = Math.max(0, workerCap - reservedHeadroom);
  return Math.min(perBucket * 2, allowedTotal);
}

/**
 * 清理单个无主 warm-pool 容器：
 * - 优先走 client.destroy（连同 worker 租约一并校验释放）；
 * - 若因租约已缺失等原因失败，则回退 connect + kill + close（并在可重建租约时补调 destroy）；
 * - 任一步无法证实已销毁一律抛出错误，绝不静默吞错或谎报成功。
 */
async function destroyOrphanWarmPoolResource(
  client: OpenSandboxClient,
  resourceId: string,
): Promise<void> {
  if (client.destroy) {
    try {
      await client.destroy(resourceId);
      return;
    } catch (destroyError) {
      let connected: OpenSandboxSession | undefined;
      try {
        connected = await client.connect(resourceId);
      } catch {
        throw destroyError;
      }
      if (!connected) {
        const remaining = await client.list({ jobId: WARM_POOL_JOB_META }).catch(() => null);
        if (remaining && !remaining.some((item) => item.resourceId === resourceId)) {
          return;
        }
        throw destroyError;
      }
      let killError: unknown;
      try {
        await connected.kill();
      } catch (error) {
        killError = error;
      }
      await connected.close().catch((error) => {
        console.warn(`[sandbox-pool] 关闭孤儿预热容器连接失败 sandbox=${resourceId}:`, error instanceof Error ? error.message : error);
      });
      if (killError) throw killError;
      try {
        await client.destroy(resourceId);
        return;
      } catch (retryDestroyError) {
        const remaining = await client.list({ jobId: WARM_POOL_JOB_META }).catch(() => null);
        if (remaining && !remaining.some((item) => item.resourceId === resourceId)) {
          return;
        }
        throw retryDestroyError;
      }
    }
  }
  const session = await client.connect(resourceId);
  if (!session) {
    const remaining = await client.list({ jobId: WARM_POOL_JOB_META }).catch(() => null);
    if (remaining && !remaining.some((item) => item.resourceId === resourceId)) {
      return;
    }
    throw new Error(`WARM_POOL_ORPHAN_UNREACHABLE: ${resourceId}`);
  }
  await session.kill();
  await session.close().catch((error) => {
    console.warn(`[sandbox-pool] 关闭孤儿预热容器连接失败 sandbox=${resourceId}:`, error instanceof Error ? error.message : error);
  });
}

/**
 * 清理无主 warm-pool 容器（支持在 warmPoolSize === 0 或进程重启后无活池实例时直接调用）。
 * 严格跳过受保护集合中的空闲池容器、移交中容器、在途补池容器及活跃/waiting_human/待清理 Job 沙箱。
 */
export async function cleanupWarmPoolOrphansWithClient(
  client: OpenSandboxClient,
  options: {
    protectedSandboxIds?: ReadonlySet<string>;
    protectedAttemptIds?: ReadonlySet<string>;
    onCleanupFailure?: (sandboxId: string, error: unknown) => void;
  } = {},
): Promise<WarmPoolOrphanCleanupResult> {
  const protectedIds = options.protectedSandboxIds ?? new Set<string>();
  const protectedAttempts = options.protectedAttemptIds ?? new Set<string>();
  const listed = await client.list({ jobId: WARM_POOL_JOB_META });
  let removed = 0;
  let failed = 0;
  for (const resource of listed) {
    if (resource.jobId !== WARM_POOL_JOB_META) continue;
    if (protectedIds.has(resource.resourceId)) continue;
    if (resource.attemptId && protectedAttempts.has(resource.attemptId)) continue;
    try {
      await destroyOrphanWarmPoolResource(client, resource.resourceId);
      removed += 1;
    } catch (error) {
      failed += 1;
      console.warn(
        `[sandbox-pool] 清理无主 warm-pool 容器失败 sandbox=${resource.resourceId}:`,
        error instanceof Error ? error.message : error,
      );
      options.onCleanupFailure?.(resource.resourceId, error);
    }
  }
  return { removed, failed };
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
  private readonly kubernetes: boolean;
  private readonly maxSizePerBucket: number;
  private readonly maxTotalSize: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: CleanSandboxPoolEvent) => void;
  private readonly onCleanupFailure?: (sandboxId: string, error: unknown) => void;
  private readonly instanceId = randomUUID();
  private readonly buckets = new Map<string, PooledSandboxEntry[]>();
  private readonly inflightByBucket = new Map<string, Set<Promise<void>>>();
  private readonly inflightAttemptIds = new Set<string>();
  private readonly handingOffIds = new Set<string>();
  private readonly imageInvalidationEpoch = new Map<string, number>();
  private refillSeq = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(
    private readonly client: OpenSandboxClient,
    options: CleanSandboxPoolOptions,
  ) {
    this.kubernetes = options.kubernetesResources ?? false;
    const requestedPerBucket = Math.max(0, Math.min(MAX_WARM_POOL_SIZE_PER_BUCKET, Math.trunc(options.maxSizePerBucket)));
    const resolvedTotal = options.maxTotalSize !== undefined
      ? Math.max(0, Math.trunc(options.maxTotalSize))
      : requestedPerBucket * 2;
    this.maxTotalSize = resolvedTotal;
    this.maxSizePerBucket = Math.min(requestedPerBucket, this.maxTotalSize);
    this.idleTtlMs = Math.max(1_000, Math.trunc(options.idleTtlMs ?? DEFAULT_WARM_POOL_IDLE_TTL_MS));
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.onCleanupFailure = options.onCleanupFailure;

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

  /** 返回当前进程预热池持有的空闲容器 ID（不含已移交出池的容器）。 */
  listIdleSandboxIds(): string[] {
    const ids: string[] = [];
    for (const entries of this.buckets.values()) {
      for (const entry of entries) ids.push(entry.session.id);
    }
    return ids;
  }

  /**
   * 返回当前所有需要保护免受孤儿租约清理的预热池句柄：
   * - sandboxIds：空闲桶容器 + 移交/销毁在途容器；
   * - inflightAttemptIds：补池创建与落桶前在途 reservation / 刚 finalize 租约。
   */
  listProtectedLeaseHandles(): WarmPoolLeaseProtection {
    const sandboxIds = new Set<string>(this.listIdleSandboxIds());
    for (const id of this.handingOffIds) sandboxIds.add(id);
    return {
      sandboxIds: [...sandboxIds],
      inflightAttemptIds: [...this.inflightAttemptIds],
    };
  }

  /** 在移交完成（rebindLease 成功或失败销毁结束）后释放移交保护标记。 */
  completeHandoff(sandboxId: string): void {
    this.handingOffIds.delete(sandboxId);
  }

  /**
   * 尝试按请求规格从预热池原子取出一个洁净容器（一次性消费，绝不归还）。
   * 不符合洁净池准入条件时直接返回 undefined（fail-closed），不触发该请求的预热。
   * 取出后该容器 ID 留在 handingOffIds 直至调用方执行 completeHandoff(session.id)。
   */
  async acquire(input: ProvisionInput, options?: { refillOnMiss?: boolean }): Promise<OpenSandboxSession | undefined> {
    const backend = hostSecurityBackend(this.kubernetes, input.kubernetesResources);
    input = { ...input, kubernetesResources: this.kubernetes };
    if (this.closed || this.maxSizePerBucket <= 0 || input.signal?.aborted) {
      this.onEvent?.("bypass");
      return undefined;
    }
    const spec = resolveCleanPoolBucket(input);
    if (!spec) {
      this.onEvent?.("bypass");
      return undefined;
    }

    const queue = this.buckets.get(spec.bucketKey);
    while (queue && queue.length > 0) {
      const head = queue[0]!;
      // 先登记移交保护集再移出空闲桶，消除 queue.shift 与 probe/rebind 间的孤儿租约竞态窗口。
      this.handingOffIds.add(head.session.id);
      queue.shift();
      if (queue.length === 0) this.buckets.delete(spec.bucketKey);

      const eligible = !input.signal?.aborted && !this.closed && head.expiresAt > this.now()
        && await this.canReuseRunningSession(head.session, input);
      if (eligible) {
        try {
          await admitOpenSandboxSession(this.client, head.session, input, backend, {
            onReject: input.onExternalCreateStart, onCleanupFailure: this.onCleanupFailure,
          });
        } catch (error) {
          this.completeHandoff(head.session.id);
          throw error;
        }
      }
      const reusable = eligible && !input.signal?.aborted && !this.closed
        && await head.session.run("true", { timeoutMs: LIVENESS_PROBE_TIMEOUT_MS })
          .then(probe => probe.exitCode === 0, () => false);
      if (!reusable || input.signal?.aborted || this.closed) {
        this.onEvent?.("evict");
        // 领取时已将该槽计作可用，冷创建前必须等销毁及租约释放结束。
        await this.destroyProtectedSession(head.session);
        if (input.signal?.aborted || this.closed) return undefined;
        continue;
      }

      this.onEvent?.("hit");
      this.scheduleRefill(spec);
      return head.session;
    }

    this.onEvent?.("miss");
    if (options?.refillOnMiss !== false) this.scheduleRefill(spec);
    return undefined;
  }

  /** 主动预热指定规格的一个或多个洁净容器（用于测试或启动预热）。 */
  async warm(input: ProvisionInput, count = 1): Promise<number> {
    hostSecurityBackend(this.kubernetes, input.kubernetesResources);
    if (this.closed || this.maxSizePerBucket <= 0) return 0;
    const spec = resolveCleanPoolBucket({ ...input, kubernetesResources: this.kubernetes });
    if (!spec) return 0;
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

  /** 只有未提供候选过滤的客户端才允许全池驱逐。 */
  async evictOldestIdle(input: OpenSandboxCreateInput): Promise<boolean> {
    if (this.buckets.size === 0) return false;
    const preferred = await this.client.preferredEvictions?.(input, this.listIdleSandboxIds());
    if (input.signal?.aborted || this.closed || preferred?.size === 0) return false;
    const victim = this.popOldestIdleEntry(undefined, preferred);
    if (!victim) return false;
    this.onEvent?.("evict");
    await this.destroyProtectedSession(victim.session);
    return true;
  }

  /** 清理已过期的空闲容器。 */
  async sweepExpired(): Promise<number> {
    const now = this.now();
    const expired: OpenSandboxSession[] = [];
    for (const [bucketKey, entries] of this.buckets.entries()) {
      const kept: PooledSandboxEntry[] = [];
      for (const entry of entries) {
        if (entry.expiresAt <= now) {
          this.handingOffIds.add(entry.session.id);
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
      await this.destroyProtectedSession(session);
    }
    return expired.length;
  }

  /**
   * 立即销毁指定镜像（完整引用或 sha256 摘要）在池中的所有空闲容器，
   * 并推进该镜像的失效代次（epoch），阻止任何早于此次失效发起的在途补池回填。
   */
  async invalidateImage(imageRefOrDigest: string): Promise<number> {
    const target = imageRefOrDigest.trim();
    if (!target) return 0;
    const targetDigest = extractDigest(target);
    this.bumpInvalidationEpoch(target);
    if (targetDigest) this.bumpInvalidationEpoch(targetDigest);

    const doomed: OpenSandboxSession[] = [];
    for (const [bucketKey, entries] of this.buckets.entries()) {
      const kept = entries.filter((entry) => {
        if (imageMatchesInvalidationTarget(entry.image, target, targetDigest)) {
          this.handingOffIds.add(entry.session.id);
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
        await this.destroyProtectedSession(session);
      }),
    );
    return doomed.length;
  }

  /**
   * 清理遗留的无主 warm-pool 容器（仅销毁不属于当前空闲池、移交中、在途补池且不被受保护 Job 引用的资源）。
   */
  async cleanupOrphans(activeSandboxIds: ReadonlySet<string> = new Set()): Promise<WarmPoolOrphanCleanupResult> {
    const live = this.listProtectedLeaseHandles();
    const protectedIds = new Set<string>(activeSandboxIds);
    for (const id of live.sandboxIds) protectedIds.add(id);
    const protectedAttempts = new Set<string>(live.inflightAttemptIds);
    return cleanupWarmPoolOrphansWithClient(this.client, {
      protectedSandboxIds: protectedIds,
      protectedAttemptIds: protectedAttempts,
    });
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
      for (const entry of entries) {
        this.handingOffIds.add(entry.session.id);
        doomed.push(entry.session);
      }
    }
    this.buckets.clear();
    const inflight: Promise<void>[] = [];
    for (const tasks of this.inflightByBucket.values()) {
      for (const task of tasks) inflight.push(task);
    }
    await Promise.allSettled([
      ...doomed.map((session) => this.destroyProtectedSession(session)),
      ...inflight,
    ]);
    this.handingOffIds.clear();
  }

  private bumpInvalidationEpoch(key: string): void {
    this.imageInvalidationEpoch.set(key, (this.imageInvalidationEpoch.get(key) ?? 0) + 1);
  }

  private currentInvalidationEpochs(image: string): { imageEpoch: number; digestEpoch: number; digest: string | null } {
    const digest = extractDigest(image);
    return {
      imageEpoch: this.imageInvalidationEpoch.get(image) ?? 0,
      digestEpoch: digest ? (this.imageInvalidationEpoch.get(digest) ?? 0) : 0,
      digest,
    };
  }

  private hasInvalidationAdvanced(
    image: string,
    snapshot: { imageEpoch: number; digestEpoch: number; digest: string | null },
  ): boolean {
    if ((this.imageInvalidationEpoch.get(image) ?? 0) !== snapshot.imageEpoch) return true;
    if (snapshot.digest && (this.imageInvalidationEpoch.get(snapshot.digest) ?? 0) !== snapshot.digestEpoch) {
      return true;
    }
    return false;
  }

  private totalCapacityInUse(): number {
    let total = 0;
    for (const entries of this.buckets.values()) total += entries.length;
    for (const tasks of this.inflightByBucket.values()) total += tasks.size;
    return total;
  }

  private popOldestIdleEntry(excludeBucketKey?: string, candidates?: ReadonlySet<string>): PooledSandboxEntry | null {
    let victimBucketKey: string | null = null;
    let victimIndex = -1;
    let victimCreatedAt = Number.POSITIVE_INFINITY;
    for (const [bucketKey, entries] of this.buckets.entries()) {
      if (excludeBucketKey !== undefined && bucketKey === excludeBucketKey) continue;
      for (let idx = 0; idx < entries.length; idx += 1) {
        const entry = entries[idx]!;
        if (candidates && !candidates.has(entry.session.id)) continue;
        if (entry.createdAt < victimCreatedAt) {
          victimCreatedAt = entry.createdAt;
          victimBucketKey = bucketKey;
          victimIndex = idx;
        }
      }
    }
    if (victimBucketKey === null || victimIndex < 0) return null;
    const entries = this.buckets.get(victimBucketKey)!;
    const [victim] = entries.splice(victimIndex, 1);
    if (!victim) return null;
    if (entries.length === 0) this.buckets.delete(victimBucketKey);
    this.handingOffIds.add(victim.session.id);
    return victim;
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

    const full = this.totalCapacityInUse() >= this.maxTotalSize;
    if (full && this.buckets.size === 0) return null;

    const bucketTasks = inflightSet ?? new Set<Promise<void>>();
    this.inflightByBucket.set(spec.bucketKey, bucketTasks);

    const attemptId = `warm-${this.instanceId.slice(0, 8)}-${++this.refillSeq}`;
    this.inflightAttemptIds.add(attemptId);
    const epochSnapshot = this.currentInvalidationEpochs(spec.image);

    const createInput: OpenSandboxCreateInput = mapOpenSandboxCreateInput({
      ...spec.createTemplate,
      attemptId,
      resourceLabels: { [WARM_POOL_INSTANCE_META]: this.instanceId },
    });
    createInput.metadata[OPENSANDBOX_JOB_META] = WARM_POOL_JOB_META;
    createInput.metadata[OPENSANDBOX_ATTEMPT_META] = attemptId;

    const task = (async () => {
      let session: OpenSandboxSession | undefined;
      try {
        if (full) {
          const preferred = this.client.preferredEvictions
            ? await this.client.preferredEvictions(createInput, this.listIdleSandboxIds())
            : undefined;
          if (this.closed || this.hasInvalidationAdvanced(spec.image, epochSnapshot)) return;
          const victim = this.popOldestIdleEntry(spec.bucketKey, preferred);
          if (!victim) return;
          this.onEvent?.("evict");
          await this.destroyProtectedSession(victim.session);
        }
        if (this.closed || this.hasInvalidationAdvanced(spec.image, epochSnapshot)) {
          return;
        }
        const created = await this.client.create(createInput);
        await admitOpenSandboxSession(this.client, created, spec.createTemplate, hostSecurityBackend(this.kubernetes), {
          onCleanupFailure: this.onCleanupFailure,
        });
        session = created;
        const currentBucket = this.buckets.get(spec.bucketKey) ?? [];
        if (
          this.closed
          || this.hasInvalidationAdvanced(spec.image, epochSnapshot)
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
      } catch (error) {
        // 补池失败属于后台优化失效，不得影响主调度路径；已建半成品仍须销毁并记告警。
        console.warn(
          `[sandbox-pool] 后台预热补池失败 attempt=${attemptId}:`,
          error instanceof Error ? error.message : error,
        );
        if (session) await this.destroySession(session);
      }
    })().finally(() => {
      this.inflightAttemptIds.delete(attemptId);
      bucketTasks.delete(task);
      if (bucketTasks.size === 0) this.inflightByBucket.delete(spec.bucketKey);
    });

    bucketTasks.add(task);
    return task;
  }

  private async canReuseRunningSession(session: OpenSandboxSession, input: ProvisionInput): Promise<boolean> {
    try {
      if (this.client.canReuse && !await this.client.canReuse(session, mapOpenSandboxCreateInput(input))) return false;
      return /^running$/i.test(await session.getState());
    } catch {
      return false;
    }
  }

  private async destroyProtectedSession(session: OpenSandboxSession): Promise<boolean> {
    try {
      return await this.destroySession(session);
    } finally {
      this.handingOffIds.delete(session.id);
    }
  }

  private async destroySession(session: OpenSandboxSession): Promise<boolean> {
    let killError: unknown;
    try {
      await session.kill();
    } catch (error) {
      killError = error;
    }
    await session.close().catch((error) => {
      console.warn(`[sandbox-pool] 关闭预热容器连接失败 sandbox=${session.id}:`, error instanceof Error ? error.message : error);
    });
    if (this.client.destroy) {
      try {
        await this.client.destroy(session.id);
        return true;
      } catch (error) {
        console.warn(`[sandbox-pool] 销毁预热容器失败 sandbox=${session.id}:`, error instanceof Error ? error.message : error);
        this.onCleanupFailure?.(session.id, error);
        return false;
      }
    }
    if (killError) {
      console.warn(`[sandbox-pool] 终止预热容器失败 sandbox=${session.id}:`, killError instanceof Error ? killError.message : killError);
      this.onCleanupFailure?.(session.id, killError);
      return false;
    }
    return true;
  }
}
