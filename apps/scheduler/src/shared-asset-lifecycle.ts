import postgres from "postgres";
import { config } from "./config.js";
import { inc } from "./metrics.js";
import { sql } from "./db.js";

const DOCKER_ALLOCATION_ACTION = "shared_assets.allocate_docker_volume";
type ScannedVolume = { generation?: string; allocationReceipt?: string };

type ScannedVolumeOwnership = "owned" | "untracked" | "conflict";

/** 只分类归属证据，不授予删除许可。带回执时不得回退到 Job 记录。 */
export async function classifyScannedSharedAssetOwnership(
  volume: ScannedVolume,
  hasLocalJob: () => boolean | Promise<boolean>,
  ownsReceipt: () => Promise<boolean>,
): Promise<ScannedVolumeOwnership> {
  if (volume.allocationReceipt !== undefined) return await ownsReceipt() ? "owned" : "conflict";
  return await hasLocalJob() ? "owned" : "untracked";
}

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECEIPT_ID_RE = /^[1-9]\d{0,18}$/;
const MAX_PG_BIGINT = 9223372036854775807n;

export function isCanonicalSharedAssetId(value: string): boolean {
  return ID_RE.test(value);
}

function normalizeRecordedVolumeReceipt(
  jobId: string,
  volume: ScannedVolume,
): { jobId: string; generation: string; allocationReceipt: string } | null {
  const { generation, allocationReceipt } = volume;
  if (!ID_RE.test(jobId) || !generation || !ID_RE.test(generation)
    || !allocationReceipt || !RECEIPT_ID_RE.test(allocationReceipt)
    || BigInt(allocationReceipt) > MAX_PG_BIGINT) {
    return null;
  }
  return {
    jobId: jobId.toLowerCase(),
    generation: generation.toLowerCase(),
    allocationReceipt,
  };
}

/**
 * Read-only receipt ownership verification shared by metrics classification and
 * aligned with locked `ownsRecordedVolume` semantics (never authorizes deletion alone).
 */
export async function verifyRecordedVolumeAllocation(
  input: { jobId: string; generation?: string; allocationReceipt?: string },
  // SAFETY: postgres.js sql exposes the same tagged-template query interface.
  query: SharedAssetLifecycleSession["query"] = sql as unknown as SharedAssetLifecycleSession["query"],
): Promise<boolean> {
  const normalized = normalizeRecordedVolumeReceipt(input.jobId, input);
  if (!normalized) return false;
  const [row] = await query`
    SELECT EXISTS (
      SELECT 1 FROM audit_logs WHERE id = ${normalized.allocationReceipt}::bigint
        AND actor_type = 'internal' AND actor_id = 'scheduler' AND action = ${DOCKER_ALLOCATION_ACTION}
        AND result = 'ok' AND resource_type = 'job' AND resource_id = ${normalized.jobId}
        AND after_json->>'generation' = ${normalized.generation}
    ) AS owned`;
  return row?.owned === true;
}
export const SHARED_ASSET_LOCK_TIMEOUT_MS = 60_000;
type Operation = "prepare" | "cleanup";
type Conflict = "lock_timeout" | "lock_lost" | "stale_attempt" | "active_attempt" | "unknown_owner";
export type ScannedSharedAssetCleanupOutcome = "removed" | "skipped" | "untracked";

export interface SharedAssetLifecycleScope {
  jobId: string;
  attemptId?: string | null;
  canvasId?: string | null;
}

export interface SharedAssetLifecycleSession {
  query: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Array<Record<string, unknown>>>;
  close: () => Promise<void>;
}

type OpenSession = () => Promise<SharedAssetLifecycleSession>;

export class SharedAssetLifecycleConflictError extends Error {
  readonly code = "SHARED_ASSET_LIFECYCLE_CONFLICT";
  constructor(readonly reason: Conflict) {
    super(`shared assets lifecycle conflict: ${reason}`);
    this.name = "SharedAssetLifecycleConflictError";
  }
}

/** A dedicated connection avoids exhausting the business pool while provision uses SQL. */
async function openSession(): Promise<SharedAssetLifecycleSession> {
  const db = postgres(config.databaseUrl, {
    max: 1,
    connect_timeout: config.db.connectTimeoutSec,
    connection: {
      application_name: "deepsonar-shared-assets",
      statement_timeout: SHARED_ASSET_LOCK_TIMEOUT_MS,
      lock_timeout: SHARED_ASSET_LOCK_TIMEOUT_MS,
    },
  });
  try {
    const session = await db.reserve();
    return {
      // SAFETY: postgres.js reserved sessions expose the same tagged-template query interface.
      query: session as unknown as SharedAssetLifecycleSession["query"],
      close: async () => {
        session.release();
        // Never return a possibly still locked session to the shared business pool.
        await db.end({ timeout: 0 });
      },
    };
  } catch (error) {
    try { await db.end({ timeout: 0 }); }
    catch (closeError) {
      throw new AggregateError([error, closeError], "shared assets session acquisition and close failed", { cause: error });
    }
    throw error;
  }
}

function canonicalId(value: string, label = "Job/Attempt id"): string {
  if (!ID_RE.test(value)) throw new Error(`invalid shared-assets ${label}`);
  return value.toLowerCase();
}

/** Called under the preparation lease, before Docker can create this generation. */
export async function recordDockerVolumeAllocation(
  jobId: string,
  attemptId: string,
  generation: string,
  // SAFETY: postgres.js sql exposes the same tagged-template query interface.
  query: SharedAssetLifecycleSession["query"] = sql as unknown as SharedAssetLifecycleSession["query"],
): Promise<string> {
  const canonicalJobId = canonicalId(jobId);
  const canonicalAttemptId = canonicalId(attemptId);
  const canonicalGeneration = canonicalId(generation, "generation");
  const [receipt] = await query`
    INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, after_json)
    SELECT 'internal', 'scheduler', ${DOCKER_ALLOCATION_ACTION}, j.project_id, 'job', j.id::text,
           jsonb_build_object('generation', ${canonicalGeneration}::text, 'attempt_id', a.id)
      FROM jobs j JOIN job_attempts a ON a.job_id = j.id
     WHERE j.id = ${canonicalJobId} AND j.status = 'provisioning' AND a.id = ${canonicalAttemptId}
       AND a.status = 'active' AND a.phase = 'preparing' AND NOT a.cancel_requested
    RETURNING id::text`;
  if (!receipt) throw new SharedAssetLifecycleConflictError("stale_attempt");
  return String(receipt.id);
}

function canonicalScope(scope: SharedAssetLifecycleScope): SharedAssetLifecycleScope {
  return {
    ...scope,
    jobId: canonicalId(scope.jobId),
    attemptId: scope.attemptId != null ? canonicalId(scope.attemptId) : undefined,
  };
}

function conflict(scope: SharedAssetLifecycleScope, operation: Operation, reason: Conflict, state?: Record<string, unknown>): void {
  inc("deepsonar_shared_assets_lifecycle_conflicts_total", { operation, reason });
  console.warn("[shared-assets] lifecycle conflict", {
    operation, reason, job_id: scope.jobId, attempt_id: scope.attemptId ?? null,
    canvas_id: state?.canvas_id ?? scope.canvasId ?? null,
    active_attempt_id: state?.active_attempt_id ?? null,
    latest_attempt_id: state?.latest_attempt_id ?? null,
  });
}

async function acquireLock(scope: SharedAssetLifecycleScope, operation: Operation, connect: OpenSession) {
  const session = await connect();
  const key = `deepsonar:shared-assets:${scope.jobId}`;
  let backendPid: unknown;
  const started = performance.now();
  try {
    const [locked] = await session.query`
      SELECT pg_backend_pid() AS backend_pid, pg_advisory_lock(hashtextextended(${key}, 0))`;
    backendPid = locked?.backend_pid;
    if (!Number.isInteger(backendPid)) throw new SharedAssetLifecycleConflictError("lock_lost");
  } catch (error) {
    try {
      await session.close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "shared assets lock acquisition and close failed", { cause: error });
    }
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "55P03" || code === "57014") {
      conflict(scope, operation, "lock_timeout");
      throw new SharedAssetLifecycleConflictError("lock_timeout");
    }
    throw error;
  } finally {
    inc("deepsonar_shared_assets_lifecycle_lock_wait_seconds_sum", { operation }, (performance.now() - started) / 1000);
    inc("deepsonar_shared_assets_lifecycle_lock_wait_seconds_count", { operation });
  }
  let released = false;
  return {
    async state(): Promise<Record<string, unknown>> {
      if (released) {
        conflict(scope, operation, "lock_lost");
        throw new SharedAssetLifecycleConflictError("lock_lost");
      }
      const [state] = await session.query`
        SELECT pg_backend_pid() AS backend_pid, j.id AS job_id, j.status AS job_status, j.canvas_id,
               latest.id AS latest_attempt_id, active.id AS active_attempt_id, active.cancel_requested, active.phase AS attempt_phase
        FROM (VALUES (1)) AS singleton(n)
        LEFT JOIN jobs j ON j.id = ${scope.jobId}
        LEFT JOIN LATERAL (
          SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1
        ) latest ON true
        LEFT JOIN job_attempts active ON active.job_id = j.id AND active.status = 'active'`;
      // A reconnected socket is not the session that owns our advisory lock.
      if (!state || state.backend_pid !== backendPid) {
        conflict(scope, operation, "lock_lost");
        throw new SharedAssetLifecycleConflictError("lock_lost");
      }
      return state;
    },
    async reserveCasVolume(volumeName: string): Promise<void> {
      if (released) throw new SharedAssetLifecycleConflictError("lock_lost");
      // 本会话在交接结束后关闭；共享锁允许并发复用，排斥回收事务。
      const { query } = session;
      const [row] = await query`SELECT pg_backend_pid() AS backend_pid,
        pg_advisory_lock_shared(hashtextextended(${"shared-asset-cas:" + volumeName}, 0))`;
      if (row?.backend_pid !== backendPid) throw new SharedAssetLifecycleConflictError("lock_lost");
      await query`DELETE FROM shared_asset_cas_idle WHERE volume_name = ${volumeName}`;
    },
    async ownsRecordedVolume(volume: ScannedVolume): Promise<boolean> {
      if (released) {
        conflict(scope, operation, "lock_lost");
        throw new SharedAssetLifecycleConflictError("lock_lost");
      }
      const normalized = normalizeRecordedVolumeReceipt(scope.jobId, volume);
      if (!normalized) return false;
      const [row] = await session.query`
        SELECT pg_backend_pid() AS backend_pid, EXISTS (
          SELECT 1 FROM audit_logs WHERE id = ${normalized.allocationReceipt}::bigint
            AND actor_type = 'internal' AND actor_id = 'scheduler' AND action = ${DOCKER_ALLOCATION_ACTION}
            AND result = 'ok' AND resource_type = 'job' AND resource_id = ${normalized.jobId}
            AND after_json->>'generation' = ${normalized.generation}
        ) AS owned`;
      if (!row || row.backend_pid !== backendPid) {
        conflict(scope, operation, "lock_lost");
        throw new SharedAssetLifecycleConflictError("lock_lost");
      }
      return row.owned === true;
    },
    async sandboxState(resourceId: string): Promise<Record<string, unknown>> {
      if (released) throw new SharedAssetLifecycleConflictError("lock_lost");
      const rows = await session.query`
        SELECT pg_backend_pid() AS backend_pid, j.id AS job_id, j.status AS job_status, j.canvas_id,
               j.sandbox_id AS job_sandbox_id, latest.id AS latest_attempt_id,
               active.id AS active_attempt_id, active.sandbox_id AS active_sandbox_id,
               owned.id AS owner_attempt_id, owned.status AS owner_attempt_status
        FROM (VALUES (1)) AS singleton(n)
        LEFT JOIN jobs j ON j.id = ${scope.jobId}
        LEFT JOIN LATERAL (
          SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1
        ) latest ON true
        LEFT JOIN job_attempts active ON active.job_id = j.id AND active.status = 'active'
        LEFT JOIN job_attempts owned ON owned.job_id = j.id
          AND (${scope.attemptId ?? null}::uuid IS NULL OR owned.id = ${scope.attemptId ?? null}::uuid)
          AND (owned.sandbox_id = ${resourceId} OR (owned.sandbox_id IS NULL AND (
            (owned.id = latest.id AND j.sandbox_id = ${resourceId}) OR EXISTS (
              SELECT 1 FROM job_attempt_effects e
              WHERE e.job_id = j.id AND e.attempt_id = owned.id AND e.effect_kind = 'provision'
                AND e.status = 'settled' AND e.settlement_json->>'sandbox_id' = ${resourceId}
                AND e.settlement_json->>'result' IS DISTINCT FROM 'never_started'
                AND e.settlement_json->'external_effect' IS DISTINCT FROM 'false'::jsonb
            )
          )))`;
      if (!rows.length || rows.some(row => row.backend_pid !== backendPid)) {
        throw new SharedAssetLifecycleConflictError("lock_lost");
      }
      // More than one persisted owner is ambiguous, not permission to pick one.
      return rows.length === 1 ? rows[0]! : { ...rows[0], owner_attempt_id: null };
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      let failed = false;
      let failure: unknown;
      try {
        const [row] = await session.query`SELECT pg_backend_pid() AS backend_pid, pg_advisory_unlock(hashtextextended(${key}, 0)) AS unlocked`;
        if (row?.backend_pid !== backendPid || row.unlocked !== true) {
          conflict(scope, operation, "lock_lost");
          throw new SharedAssetLifecycleConflictError("lock_lost");
        }
      } catch (error) {
        failed = true;
        failure = error;
        throw error;
      } finally {
        try { await session.close(); }
        catch (error) {
          if (failed) throw new AggregateError([failure, error], "shared assets lock release and close failed", { cause: failure });
          throw error;
        }
      }
    },
  };
}

export interface SharedAssetPreparationLease {
  reserveCasVolume: (volumeName: string) => Promise<void>;
  assertCurrent: () => Promise<void>;
  release: () => Promise<void>;
}

/** Hold through prepare AND sandbox mount handoff; callers must release in finally. No SQL transaction is held/replayed. */
export async function acquireSharedAssetPreparation(
  input: SharedAssetLifecycleScope & { attemptId: string },
  connect: OpenSession = openSession,
): Promise<SharedAssetPreparationLease> {
  const scope = canonicalScope(input);
  const lock = await acquireLock(scope, "prepare", connect);
  const assertCurrent = async (preparingOnly = false) => {
    const state = await lock.state();
    const allowedPhase = preparingOnly ? state.attempt_phase === "preparing"
      : ["preparing", "provision.effect_pending"].includes(String(state.attempt_phase));
    if (state.job_status !== "provisioning" || state.active_attempt_id !== scope.attemptId
      || state.latest_attempt_id !== scope.attemptId || state.cancel_requested !== false || !allowedPhase
      || (scope.canvasId !== undefined && state.canvas_id !== scope.canvasId)) {
      conflict(scope, "prepare", "stale_attempt", state);
      throw new SharedAssetLifecycleConflictError("stale_attempt");
    }
  };
  try {
    await assertCurrent(true); // An existing pending/unknown effect is never prepared/replayed.
    return { assertCurrent: () => assertCurrent(), reserveCasVolume: lock.reserveCasVolume, release: lock.release };
  } catch (error) {
    try {
      await lock.release();
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], "shared assets fencing and lock release failed", { cause: error });
    }
    throw error;
  }
}

/**
 * Re-read ownership AFTER the cross-process lock, not from a reaper scan or an old finally.
 * false means skipped, not removed. The callback must still validate daemon-owned labels.
 */
export async function cleanupSharedAssetsForJob(
  input: SharedAssetLifecycleScope,
  remove: (assertCurrent: () => Promise<void>) => Promise<void>,
  connect: OpenSession = openSession,
): Promise<boolean> {
  return (await cleanupSharedAssets(input, remove, connect)) === "removed";
}

/** Inventory labels are untrusted; distinguishes active/conflict skips from untracked legacy/external volumes. */
export async function cleanupScannedSharedAssetsForJobOutcome(
  input: SharedAssetLifecycleScope & ScannedVolume,
  remove: (assertCurrent: () => Promise<void>) => Promise<void>,
  connect: OpenSession = openSession,
): Promise<ScannedSharedAssetCleanupOutcome> {
  return cleanupSharedAssets(input, remove, connect, input);
}

/** Inventory labels are untrusted; unlike an explicit lifecycle callback, absence is not ownership. */
export async function cleanupScannedSharedAssetsForJob(
  input: SharedAssetLifecycleScope & ScannedVolume,
  remove: (assertCurrent: () => Promise<void>) => Promise<void>,
  connect: OpenSession = openSession,
): Promise<boolean> {
  return (await cleanupScannedSharedAssetsForJobOutcome(input, remove, connect)) === "removed";
}

async function cleanupSharedAssets(
  input: SharedAssetLifecycleScope,
  remove: (assertCurrent: () => Promise<void>) => Promise<void>,
  connect: OpenSession,
  scanned?: ScannedVolume,
): Promise<ScannedSharedAssetCleanupOutcome> {
  const scope = canonicalScope(input);
  return withCleanupLock(scope, connect, async (lock) => {
    const state = await lock.state();
    let reason: Conflict | undefined;
    if (scanned) {
      const ownership = await classifyScannedSharedAssetOwnership(scanned,
        () => state.job_id !== null, () => lock.ownsRecordedVolume(scanned));
      // 没有本库归属证据的卷待核实保留，不按扫描轮次累计冲突。
      if (ownership === "untracked") return "untracked";
      if (ownership === "conflict") reason = "unknown_owner";
    }
    if (!reason) {
      if (scanned && state.job_id !== null && state.job_id !== scope.jobId) reason = "unknown_owner";
      else if (scope.canvasId !== undefined && state.canvas_id !== scope.canvasId) reason = "unknown_owner";
      else if (scope.attemptId && state.latest_attempt_id !== scope.attemptId) reason = "stale_attempt";
      else if (state.active_attempt_id) reason = "active_attempt";
      else if (["claimed", "provisioning", "running", "waiting_human"].includes(String(state.job_status))) reason = "unknown_owner";
    }
    if (reason) {
      conflict(scope, "cleanup", reason, state);
      return "skipped";
    }
    await remove(async () => {
      const current = await lock.state();
      if (current.job_id !== state.job_id || current.job_status !== state.job_status || current.canvas_id !== state.canvas_id
        || current.latest_attempt_id !== state.latest_attempt_id || current.active_attempt_id
        || current.cancel_requested !== state.cancel_requested) {
        conflict(scope, "cleanup", "stale_attempt", current);
        throw new SharedAssetLifecycleConflictError("stale_attempt");
      }
    });
    return "removed";
  });
}

/** Delete only a DB-bound sandbox; copied Job/Attempt labels never establish ownership. */
export async function cleanupSandboxResourceForJob(
  input: SharedAssetLifecycleScope & { resourceId: string },
  remove: (assertCurrent: () => Promise<void>) => Promise<void>,
  connect: OpenSession = openSession,
): Promise<boolean> {
  const scope = canonicalScope(input);
  const resourceId = input.resourceId;
  if (!resourceId.trim() || resourceId.length > 255) throw new Error("invalid sandbox resource id");
  return withCleanupLock(scope, connect, async (lock) => {
    const state = await lock.sandboxState(resourceId);
    const allowed = (current: Record<string, unknown>) => current.job_id === scope.jobId
      && (scope.canvasId === undefined || current.canvas_id === scope.canvasId)
      && typeof current.owner_attempt_id === "string" && current.owner_attempt_status !== "active"
      && current.active_sandbox_id !== resourceId
      && !(current.active_attempt_id && current.job_sandbox_id === resourceId)
      && !(current.owner_attempt_id === current.latest_attempt_id
        && ["claimed", "provisioning", "running", "waiting_human"].includes(String(current.job_status)));
    if (!allowed(state)) {
      conflict(scope, "cleanup", "unknown_owner", state);
      return false;
    }
    await remove(async () => {
      const current = await lock.sandboxState(resourceId);
      if (!allowed(current) || Object.keys(state).some(key => current[key] !== state[key])) {
        conflict(scope, "cleanup", "stale_attempt", current);
        throw new SharedAssetLifecycleConflictError("stale_attempt");
      }
    });
    return true;
  });
}

async function withCleanupLock<T>(
  scope: SharedAssetLifecycleScope,
  connect: OpenSession,
  run: (lock: Awaited<ReturnType<typeof acquireLock>>) => Promise<T>,
): Promise<T> {
  const lock = await acquireLock(scope, "cleanup", connect);
  let failed = false;
  let failure: unknown;
  try {
    return await run(lock);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await lock.release();
    } catch (error) {
      if (failed) throw new AggregateError([failure, error], "shared assets cleanup and lock release failed", { cause: failure });
      throw error;
    }
  }
}
