import postgres from "postgres";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { inc } from "../../metrics.js";

const SNAPSHOT_DOCKER_ALLOCATION_ACTION = "workspace_snapshot.allocate_docker_volume";
const SNAPSHOT_LOCK_TIMEOUT_MS = 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECEIPT_ID_RE = /^[1-9]\d{0,18}$/;
const MAX_PG_BIGINT = 9223372036854775807n;

export type WorkspaceSnapshotVolumeOwnership = "owned" | "untracked" | "conflict";
export type WorkspaceSnapshotCleanupOutcome = "removed" | "skipped_active_refs" | "skipped_conflict" | "untracked";

export interface ScannedWorkspaceSnapshotVolume {
  snapshotId: string;
  volumeName: string;
  generation?: string;
  allocationReceipt?: string;
}

export interface WorkspaceSnapshotLifecycleSession {
  query: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Array<Record<string, unknown>>>;
  close: () => Promise<void>;
}

type OpenSession = () => Promise<WorkspaceSnapshotLifecycleSession>;

export class WorkspaceSnapshotLifecycleConflictError extends Error {
  readonly code = "WORKSPACE_SNAPSHOT_LIFECYCLE_CONFLICT";
  constructor(
    readonly reason: "lock_timeout" | "lock_lost" | "snapshot_revoked" | "snapshot_inactive" | "active_refs" | "unknown_owner",
  ) {
    super(`workspace snapshot lifecycle conflict: ${reason}`);
    this.name = "WorkspaceSnapshotLifecycleConflictError";
  }
}

function canonicalUuid(value: string, label: string): string {
  if (!UUID_RE.test(value)) throw new Error(`invalid workspace-snapshot ${label}`);
  return value.toLowerCase();
}

function normalizeReceipt(input: { snapshotId: string; generation?: string; allocationReceipt?: string }) {
  const { snapshotId, generation, allocationReceipt } = input;
  if (
    !UUID_RE.test(snapshotId)
    || !generation
    || !UUID_RE.test(generation)
    || !allocationReceipt
    || !RECEIPT_ID_RE.test(allocationReceipt)
    || BigInt(allocationReceipt) > MAX_PG_BIGINT
  ) {
    return null;
  }
  return {
    snapshotId: snapshotId.toLowerCase(),
    generation: generation.toLowerCase(),
    allocationReceipt,
  };
}

/** 复用 #1489 三分类语义：带回执时不得回退到普通记录。 */
export async function classifyScannedWorkspaceSnapshotVolume(
  volume: Pick<ScannedWorkspaceSnapshotVolume, "generation" | "allocationReceipt">,
  hasLocalSnapshot: () => boolean | Promise<boolean>,
  ownsReceipt: () => Promise<boolean>,
): Promise<WorkspaceSnapshotVolumeOwnership> {
  if (volume.allocationReceipt !== undefined) return (await ownsReceipt()) ? "owned" : "conflict";
  return (await hasLocalSnapshot()) ? "owned" : "untracked";
}

/** 仅核验本库 audit_logs 分配回执，不单独授予删除许可（仍须通过活跃内容引用门）。 */
export async function verifyRecordedWorkspaceSnapshotVolume(
  input: { snapshotId: string; generation?: string; allocationReceipt?: string },
  query: WorkspaceSnapshotLifecycleSession["query"] = sql as unknown as WorkspaceSnapshotLifecycleSession["query"],
): Promise<boolean> {
  const normalized = normalizeReceipt(input);
  if (!normalized) return false;
  const [row] = await query`
    SELECT EXISTS (
      SELECT 1 FROM audit_logs
       WHERE id = ${normalized.allocationReceipt}::bigint
         AND actor_type = 'internal'
         AND actor_id = 'scheduler'
         AND action = ${SNAPSHOT_DOCKER_ALLOCATION_ACTION}
         AND result = 'ok'
         AND resource_type = 'workspace_snapshot'
         AND resource_id = ${normalized.snapshotId}
         AND after_json->>'generation' = ${normalized.generation}
    ) AS owned`;
  return row?.owned === true;
}

/** 在创建只读快照受管卷之前落库不可伪造的分配回执。 */
export async function recordWorkspaceSnapshotVolumeAllocation(
  snapshotId: string,
  generation: string,
  query: WorkspaceSnapshotLifecycleSession["query"] = sql as unknown as WorkspaceSnapshotLifecycleSession["query"],
): Promise<string> {
  const canonicalSnapshotId = canonicalUuid(snapshotId, "snapshot id");
  const canonicalGeneration = canonicalUuid(generation, "generation");
  const [receipt] = await query`
    INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, after_json)
    SELECT 'internal', 'scheduler', ${SNAPSHOT_DOCKER_ALLOCATION_ACTION}, s.project_id, 'workspace_snapshot', s.id::text,
           jsonb_build_object('generation', ${canonicalGeneration}::text, 'canvas_id', s.canvas_id, 'content_sha256', s.content_sha256)
      FROM canvas_workspace_snapshots s
     WHERE s.id = ${canonicalSnapshotId}
       AND s.status = 'active'
    RETURNING id::text`;
  if (!receipt) throw new WorkspaceSnapshotLifecycleConflictError("snapshot_inactive");
  return String(receipt.id);
}

/**
 * 内容引用门（门 1）：任何未终态 Job 或活跃 Attempt 引用该 snapshot_id 时禁止回收。
 */
export async function countActiveWorkspaceSnapshotRefs(
  query: WorkspaceSnapshotLifecycleSession["query"],
  snapshotId: string,
): Promise<number> {
  const canonicalSnapshotId = canonicalUuid(snapshotId, "snapshot id");
  const [row] = await query`
    SELECT COUNT(DISTINCT r.job_id)::int AS active_refs
      FROM job_workspace_snapshots r
      JOIN jobs j ON j.id = r.job_id
     WHERE r.snapshot_id = ${canonicalSnapshotId}
       AND (
         j.status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')
         OR EXISTS (
           SELECT 1 FROM job_attempts a
            WHERE a.job_id = j.id
              AND a.status = 'active'
         )
       )`;
  return Number(row?.active_refs ?? 0);
}

async function openSession(): Promise<WorkspaceSnapshotLifecycleSession> {
  const db = postgres(config.databaseUrl, {
    max: 1,
    connect_timeout: config.db.connectTimeoutSec,
    connection: {
      application_name: "deepsonar-workspace-snapshots",
      statement_timeout: SNAPSHOT_LOCK_TIMEOUT_MS,
      lock_timeout: SNAPSHOT_LOCK_TIMEOUT_MS,
    },
  });
  try {
    const session = await db.reserve();
    return {
      query: session as unknown as WorkspaceSnapshotLifecycleSession["query"],
      close: async () => {
        session.release();
        await db.end({ timeout: 0 });
      },
    };
  } catch (error) {
    try {
      await db.end({ timeout: 0 });
    } catch (closeError) {
      throw new AggregateError([error, closeError], "workspace snapshots session close failed", { cause: error });
    }
    throw error;
  }
}

async function acquireLock(snapshotId: string, connect: OpenSession) {
  const canonicalSnapshotId = canonicalUuid(snapshotId, "snapshot id");
  const session = await connect();
  const key = `deepsonar:ws-snapshot:${canonicalSnapshotId}`;
  let backendPid: unknown;
  try {
    const [locked] = await session.query`
      SELECT pg_backend_pid() AS backend_pid, pg_advisory_lock(hashtextextended(${key}, 0))`;
    backendPid = locked?.backend_pid;
    if (!Number.isInteger(backendPid)) throw new WorkspaceSnapshotLifecycleConflictError("lock_lost");
  } catch (error) {
    await session.close().catch(() => undefined);
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "55P03" || code === "57014") throw new WorkspaceSnapshotLifecycleConflictError("lock_timeout");
    throw error;
  }

  let released = false;
  async function assertSameBackend(): Promise<void> {
    if (released) throw new WorkspaceSnapshotLifecycleConflictError("lock_lost");
    const [row] = await session.query`SELECT pg_backend_pid() AS backend_pid`;
    if (!row || row.backend_pid !== backendPid) {
      throw new WorkspaceSnapshotLifecycleConflictError("lock_lost");
    }
  }

  return {
    query: session.query,
    async assertSnapshotActive(expectedSha256?: string): Promise<{ status: string; content_sha256: string }> {
      await assertSameBackend();
      const [row] = await session.query`
        SELECT status, content_sha256 FROM canvas_workspace_snapshots WHERE id = ${canonicalSnapshotId}`;
      if (!row) throw new WorkspaceSnapshotLifecycleConflictError("snapshot_inactive");
      if (row.status === "revoked") throw new WorkspaceSnapshotLifecycleConflictError("snapshot_revoked");
      if (row.status !== "active") throw new WorkspaceSnapshotLifecycleConflictError("snapshot_inactive");
      if (expectedSha256 && row.content_sha256 !== expectedSha256) {
        throw new WorkspaceSnapshotLifecycleConflictError("snapshot_inactive");
      }
      return { status: String(row.status), content_sha256: String(row.content_sha256) };
    },
    async activeRefCount(): Promise<number> {
      await assertSameBackend();
      return countActiveWorkspaceSnapshotRefs(session.query, canonicalSnapshotId);
    },
    async ownsReceipt(volume: { generation?: string; allocationReceipt?: string }): Promise<boolean> {
      await assertSameBackend();
      return verifyRecordedWorkspaceSnapshotVolume({ snapshotId: canonicalSnapshotId, ...volume }, session.query);
    },
    async hasLocalSnapshot(): Promise<boolean> {
      await assertSameBackend();
      const [row] = await session.query`SELECT 1 FROM canvas_workspace_snapshots WHERE id = ${canonicalSnapshotId}`;
      return Boolean(row);
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      try {
        await session.query`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
      } finally {
        await session.close();
      }
    },
  };
}

/**
 * Provision 准备阶段锁：在持快照级会话锁期间重验快照仍处于 active 状态，
 * 阻止撤销后的快照继续交付新字节。
 */
export async function withWorkspaceSnapshotMountLock<T>(
  snapshotId: string,
  expectedSha256: string,
  fn: (ctx: {
    assertActive: () => Promise<void>;
    recordAllocation: (generation: string) => Promise<string>;
  }) => Promise<T>,
  connect: OpenSession = openSession,
): Promise<T> {
  const lock = await acquireLock(snapshotId, connect);
  try {
    await lock.assertSnapshotActive(expectedSha256);
    return await fn({
      assertActive: async () => {
        await lock.assertSnapshotActive(expectedSha256);
      },
      recordAllocation: (generation) => recordWorkspaceSnapshotVolumeAllocation(snapshotId, generation, lock.query),
    });
  } finally {
    await lock.release();
  }
}

/**
 * 双门回收（内容引用门 + 卷归属回执门）：
 * - 任一活跃 Job/Attempt 引用该 snapshot_id 时禁止回收；
 * - 分配回执冲突记 conflict 跳过；无回执且无本地快照记 untracked 保留。
 */
export async function cleanupWorkspaceSnapshotVolume(
  volume: ScannedWorkspaceSnapshotVolume,
  removeVolume: (assertPermitted: () => Promise<void>) => Promise<void>,
  connect: OpenSession = openSession,
): Promise<WorkspaceSnapshotCleanupOutcome> {
  const lock = await acquireLock(volume.snapshotId, connect);
  try {
    const ownership = await classifyScannedWorkspaceSnapshotVolume(
      volume,
      () => lock.hasLocalSnapshot(),
      () => lock.ownsReceipt(volume),
    );
    if (ownership === "untracked") {
      inc("deepsonar_workspace_snapshot_cleanup_skipped_total", { reason: "untracked" });
      return "untracked";
    }
    if (ownership === "conflict") {
      inc("deepsonar_workspace_snapshot_cleanup_skipped_total", { reason: "conflict" });
      return "skipped_conflict";
    }
    const activeRefs = await lock.activeRefCount();
    if (activeRefs > 0) {
      inc("deepsonar_workspace_snapshot_cleanup_skipped_total", { reason: "active_refs" });
      return "skipped_active_refs";
    }
    await removeVolume(async () => {
      const recheckedRefs = await lock.activeRefCount();
      if (recheckedRefs > 0) throw new WorkspaceSnapshotLifecycleConflictError("active_refs");
      const stillOwned = await classifyScannedWorkspaceSnapshotVolume(
        volume,
        () => lock.hasLocalSnapshot(),
        () => lock.ownsReceipt(volume),
      );
      if (stillOwned !== "owned") throw new WorkspaceSnapshotLifecycleConflictError("unknown_owner");
    });
    inc("deepsonar_workspace_snapshot_cleanup_removed_total", {});
    return "removed";
  } finally {
    await lock.release();
  }
}
