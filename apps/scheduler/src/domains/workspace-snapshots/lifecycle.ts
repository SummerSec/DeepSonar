import postgres from "postgres";
import { getSharedAssetBlobStore, workspaceSnapshotBlobUri, type BlobStore } from "../../blob-store/index.js";
import type { SqlExecutor } from "../../db-types.js";
import { warnSwallowedError } from "../../safe-error-log.js";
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
  query: (strings: TemplateStringsArray, ...values: string[]) => Promise<Array<Record<string, unknown>>>,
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

export type WorkspaceSnapshotCleanupTarget = { id: string; content_sha256: string };

/** 发布和回收同一份内容必须串行，不能在发布检查字节存在后再删掉它。 */
export async function lockWorkspaceSnapshotBlob(tx: SqlExecutor, sha: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`workspace-snapshot-blob:${sha}`}, 0))`;
}

/** 宽限期后只清理无挂载记录的非活跃快照。历史挂载与快照一起保留。 */
export async function reapInactiveWorkspaceSnapshotsAndBlobs(options: {
  targets?: readonly WorkspaceSnapshotCleanupTarget[];
  db?: typeof sql;
  blobStore?: BlobStore;
  retentionHours?: number;
  liveVolumeSnapshotIds?: ReadonlySet<string>;
  connect?: OpenSession;
} = {}): Promise<WorkspaceSnapshotBlobGcResult> {
  const db = options.db ?? sql;
  const blobStore = options.blobStore ?? getSharedAssetBlobStore();
  const retentionHours = Math.max(0, options.retentionHours ?? config.workspaceSnapshots.inactiveBlobRetentionHours);
  const { targets } = options;
  const connect = options.connect ?? openSession;
  // 请求提交后的定向清理只处理已失去引用的内容，过期元数据由定期清扫处理。
  if (targets) return { purgedSnapshots: 0, ...await reapOrphanBlobs(db, blobStore, connect, targets) };
  const liveVolumeIds = [...(options.liveVolumeSnapshotIds ?? [])].map(id => id.toLowerCase());

  const candidates = await db<Array<{ id: string; canvas_id: string }>>`
    SELECT s.id, s.canvas_id
      FROM canvas_workspace_snapshots s
     WHERE s.status IN ('archived', 'revoked')
       AND COALESCE(s.archived_at, s.revoked_at) <= now() - make_interval(hours => ${retentionHours})
       AND s.id <> ALL(${liveVolumeIds}::uuid[])
       AND NOT EXISTS (SELECT 1 FROM job_workspace_snapshots m WHERE m.snapshot_id = s.id)
     ORDER BY COALESCE(s.archived_at, s.revoked_at) ASC
     LIMIT 100`;

  let purgedSnapshots = 0;
  for (const candidate of candidates) {
    const lock = await acquireLock(candidate.id, connect);
    try {
      const purged = await db.begin(async tx => {
        await tx`SELECT id FROM canvases WHERE id = ${candidate.canvas_id} FOR UPDATE`;
        const [snapshot] = await tx`
          SELECT project_id, kind, snapshot_version, status, content_sha256
          FROM canvas_workspace_snapshots WHERE id = ${candidate.id}
            AND status IN ('archived', 'revoked')
            AND COALESCE(archived_at, revoked_at) <= now() - make_interval(hours => ${retentionHours})
          FOR UPDATE`;
        if (!snapshot || await countActiveWorkspaceSnapshotRefs(tx, candidate.id) > 0) return false;
        const [deleted] = await tx`DELETE FROM canvas_workspace_snapshots s WHERE id = ${candidate.id}
          AND NOT EXISTS (SELECT 1 FROM job_workspace_snapshots m WHERE m.snapshot_id = s.id) RETURNING id`;
        if (!deleted) return false;
        await insertAuditLog(tx, {
          actorType: "internal",
          actorId: "reaper",
          action: "workspace_snapshot.purge_metadata",
          projectId: snapshot.project_id,
          resourceType: "workspace_snapshot",
          resourceId: candidate.id,
          after: {
            canvas_id: candidate.canvas_id,
            kind: snapshot.kind,
            snapshot_version: snapshot.snapshot_version,
            prior_status: snapshot.status,
            content_sha256: snapshot.content_sha256,
          },
          result: "ok",
        });
        return true;
      });
      if (purged) purgedSnapshots += 1;
    } finally {
      await lock.release();
    }
  }

  return { purgedSnapshots, ...await reapOrphanBlobs(db, blobStore, connect) };
}

/** 同一摘要的清扫互斥，避免另一个清扫器在首次删除尚未发出时提前解除隔离。 */
async function reclaimBlob(db: typeof sql, store: BlobStore, query: WorkspaceSnapshotLifecycleSession["query"], sha: string) {
  const key = workspaceSnapshotBlobUri(sha);
  const [lock] = await query`SELECT pg_try_advisory_lock(hashtextextended(${key}, 0)) AS acquired`;
  if (!lock?.acquired) return false;
  try {
    const claim = await db.begin(async tx => {
      await lockWorkspaceSnapshotBlob(tx, sha);
      const [blob] = await tx`SELECT blob_uri, gc_pending FROM workspace_snapshot_blobs b
        WHERE content_sha256 = ${sha}
          AND NOT EXISTS (SELECT 1 FROM canvas_workspace_snapshots s WHERE s.content_sha256 = b.content_sha256)
        FOR UPDATE`;
      if (!blob) return null;
      if (blob.blob_uri !== key) {
        await tx`UPDATE workspace_snapshot_blobs SET gc_checked_at = clock_timestamp() WHERE content_sha256 = ${sha}`;
        return { invalidUri: true } as const;
      }
      await tx`UPDATE workspace_snapshot_blobs SET gc_pending = true, gc_checked_at = clock_timestamp()
        WHERE content_sha256 = ${sha}`;
      return { pending: blob.gc_pending };
    });
    if (!claim) return false;
    if ("invalidUri" in claim) throw new Error("工作区快照内容地址与摘要不一致");
    // 提交意图后只发一次删除。超时、断连或重启后只读核实，不重放删除。
    if (!claim.pending) await store.delete?.(key);
    if (await store.exists(key)) throw new Error("工作区快照内容仍在，保留清理隔离");
    return await db.begin(async tx => {
      await lockWorkspaceSnapshotBlob(tx, sha);
      const [deleted] = await tx`DELETE FROM workspace_snapshot_blobs b
        WHERE content_sha256 = ${sha} AND blob_uri = ${key} AND gc_pending
          AND NOT EXISTS (SELECT 1 FROM canvas_workspace_snapshots s WHERE s.content_sha256 = b.content_sha256)
        RETURNING content_sha256`;
      return Boolean(deleted);
    });
  } finally {
    await query`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
  }
}

async function reapOrphanBlobs(db: typeof sql, blobStore: BlobStore, connect: OpenSession, targets?: readonly WorkspaceSnapshotCleanupTarget[]) {
  const orphanBlobs = await db<Array<{ content_sha256: string }>>`
    SELECT b.content_sha256
      FROM workspace_snapshot_blobs b
     WHERE NOT EXISTS (
       SELECT 1 FROM canvas_workspace_snapshots s WHERE s.content_sha256 = b.content_sha256
     )
       ${targets ? db`AND b.content_sha256 = ANY(${targets.map(t => t.content_sha256)}::text[])` : db``}
     ORDER BY COALESCE(b.gc_checked_at, b.created_at), b.content_sha256
     LIMIT ${targets?.length ?? 100}`;

  let reclaimedBlobs = 0;
  let blobDeleteFailures = 0;
  if (!orphanBlobs.length || !blobStore.delete) return { reclaimedBlobs, blobDeleteFailures };
  const session = await connect();
  try {
    for (const { content_sha256: sha } of orphanBlobs) {
      try {
        if (!await reclaimBlob(db, blobStore, session.query, sha)) continue;
        reclaimedBlobs += 1;
        inc("deepsonar_workspace_snapshot_blobs_reclaimed_total", {});
      } catch (error) {
        blobDeleteFailures += 1;
        warnSwallowedError("workspace-snapshots", "delete_blob", error, { sha });
      }
    }
  } finally {
    await session.close();
  }

  return { reclaimedBlobs, blobDeleteFailures };
}
