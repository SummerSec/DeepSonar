import postgres from "postgres";
import { assertWorkspaceSnapshotBlobUri, getSharedAssetBlobStore, type BlobStore } from "../../blob-store/index.js";
import { config } from "../../config.js";
import { insertAuditLog } from "../../audit.js";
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

export interface WorkspaceSnapshotBlobGcResult {
  purgedSnapshots: number;
  reclaimedBlobs: number;
  blobDeleteFailures: number;
}

/**
 * 第三层确定性回收（CAS BlobStore GC）：
 * 1. 仅对已归档/撤销、超过保留宽限期、无任何 `job_workspace_snapshots` 引用且无残留受管卷的快照执行元数据清理并写入审计；
 * 2. 仅对已无任何 `canvas_workspace_snapshots` 引用的孤儿 `workspace_snapshot_blobs` 删除索引行并清理 BlobStore 字节；
 * 3. 若并发发布重新引用同一 `content_sha256`，受外键 `ON DELETE RESTRICT` 保护自动跳过，不删除在用对象。
 */
export async function reapInactiveWorkspaceSnapshotsAndBlobs(options: {
  db?: typeof sql;
  blobStore?: BlobStore;
  retentionHours?: number;
  liveVolumeSnapshotIds?: ReadonlySet<string>;
  connect?: OpenSession;
} = {}): Promise<WorkspaceSnapshotBlobGcResult> {
  const db = options.db ?? sql;
  const blobStore = options.blobStore ?? getSharedAssetBlobStore();
  const retentionHours = Math.max(0, options.retentionHours ?? config.workspaceSnapshots.inactiveBlobRetentionHours);
  const liveVolumeIds = new Set(
    [...(options.liveVolumeSnapshotIds ?? [])].map((id) => id.toLowerCase()),
  );
  const connect = options.connect ?? openSession;

  const candidates = await db<Array<{ id: string; project_id: string; canvas_id: string; status: string; content_sha256: string }>>`
    SELECT s.id, s.project_id, s.canvas_id, s.status, s.content_sha256
      FROM canvas_workspace_snapshots s
     WHERE s.status IN ('archived', 'revoked')
       AND COALESCE(s.archived_at, s.revoked_at) <= now() - make_interval(hours => ${retentionHours})
       AND NOT EXISTS (
         SELECT 1 FROM job_workspace_snapshots r WHERE r.snapshot_id = s.id
       )
     ORDER BY COALESCE(s.archived_at, s.revoked_at) ASC
     LIMIT 100`;

  let purgedSnapshots = 0;
  for (const candidate of candidates) {
    const idLower = String(candidate.id).toLowerCase();
    if (liveVolumeIds.has(idLower)) continue;
    const lock = await acquireLock(idLower, connect);
    try {
      const [refRow] = await lock.query`
        SELECT EXISTS (SELECT 1 FROM job_workspace_snapshots WHERE snapshot_id = ${idLower}) AS has_refs`;
      if (refRow?.has_refs === true) continue;
      const [deleted] = await lock.query`
        DELETE FROM canvas_workspace_snapshots
         WHERE id = ${idLower}
           AND status IN ('archived', 'revoked')
           AND NOT EXISTS (SELECT 1 FROM job_workspace_snapshots r WHERE r.snapshot_id = canvas_workspace_snapshots.id)
         RETURNING id, project_id, canvas_id, status, content_sha256`;
      if (deleted) {
        purgedSnapshots += 1;
        await insertAuditLog(lock.query, {
          actorType: "internal",
          actorId: "reaper",
          action: "workspace_snapshot.purge_metadata",
          projectId: String(deleted.project_id),
          resourceType: "workspace_snapshot",
          resourceId: String(deleted.id),
          after: {
            canvas_id: String(deleted.canvas_id),
            prior_status: String(deleted.status),
            content_sha256: String(deleted.content_sha256),
          },
          result: "ok",
        });
      }
    } finally {
      await lock.release();
    }
  }

  const orphanBlobs = await db<Array<{ content_sha256: string; blob_uri: string }>>`
    SELECT b.content_sha256, b.blob_uri
      FROM workspace_snapshot_blobs b
     WHERE NOT EXISTS (
       SELECT 1 FROM canvas_workspace_snapshots s WHERE s.content_sha256 = b.content_sha256
     )
     ORDER BY b.created_at ASC
     LIMIT 100`;

  let reclaimedBlobs = 0;
  let blobDeleteFailures = 0;
  for (const blob of orphanBlobs) {
    let deletedRow: { content_sha256: string; blob_uri: string } | undefined;
    try {
      const rows = await db<Array<{ content_sha256: string; blob_uri: string }>>`
        DELETE FROM workspace_snapshot_blobs
         WHERE content_sha256 = ${blob.content_sha256}
           AND NOT EXISTS (
             SELECT 1 FROM canvas_workspace_snapshots s WHERE s.content_sha256 = workspace_snapshot_blobs.content_sha256
           )
         RETURNING content_sha256, blob_uri`;
      deletedRow = rows[0];
    } catch {
      // 并发发布若在删除瞬间写入新快照，ON DELETE RESTRICT 自动阻止删除，保守跳过。
      continue;
    }
    if (!deletedRow) continue;
    try {
      const key = assertWorkspaceSnapshotBlobUri(deletedRow.blob_uri);
      await blobStore.delete?.(key);
      reclaimedBlobs += 1;
      inc("deepsonar_workspace_snapshot_blobs_reclaimed_total", {});
    } catch {
      blobDeleteFailures += 1;
    }
  }

  return { purgedSnapshots, reclaimedBlobs, blobDeleteFailures };
}
