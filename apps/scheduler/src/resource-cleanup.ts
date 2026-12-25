import {
  type DeepSonarContainer,
  type ManagedSharedAssetVolume,
  type SharedAssetsVolumeManager,
  type WarmPoolOrphanCleanupResult,
  isManagedRuntimeResource,
} from "@deepsonar/runtime-sandbox";
import { sql } from "./db.js";
import { inc, setGauge } from "./metrics.js";
import { adoptLateOrphanProvisionSandbox, type LateOrphanAdoptionOutcome } from "./provision-adoption.js";
import { runner, sharedAssetsVolumeManager, workspaceSnapshotVolumeManager } from "./runtime.js";
import { reapOrphanWorkspaceSnapshotVolumes } from "./domains/workspace-snapshots/index.js";
import {
  cleanupSandboxResourceForJob,
  cleanupScannedSharedAssetsForJobOutcome,
  type ScannedSharedAssetCleanupOutcome,
} from "./shared-asset-lifecycle.js";

const ACTIVE_JOB_STATUSES = ["claimed", "provisioning", "running", "waiting_human"] as const;

/**
 * 加载所有不可被 warm-pool 孤儿清理回收的受保护沙箱 ID：
 * - 处于 claimed / provisioning / running / waiting_human 的 Job 当前绑定的 sandbox_id；
 * - 仍存在未结清 host_cleanup 效果的 agent_run 沙箱（避免绕过宿主机进程清理栅栏）；
 * - worker_sandbox_leases 中已改绑到活跃 Job 的在途租约（覆盖 rebindLease 后、jobs.sandbox_id 落库前窗口）。
 */
export async function loadProtectedWarmPoolSandboxIds(db: typeof sql = sql): Promise<Set<string>> {
  const [jobRows, effectRows, leaseRows] = await Promise.all([
    db<Array<{ sandbox_id: string }>>`
      SELECT DISTINCT sandbox_id
        FROM jobs
       WHERE status = ANY(${[...ACTIVE_JOB_STATUSES]})
         AND sandbox_id IS NOT NULL
         AND sandbox_id <> ''`,
    db<Array<{ sandbox_id: string }>>`
      SELECT DISTINCT e.resource_identity_json->>'sandbox_id' AS sandbox_id
        FROM job_attempt_effects e
       WHERE e.effect_kind = 'agent_run'
         AND e.resource_identity_json->>'sandbox_id' IS NOT NULL
         AND e.resource_identity_json->>'sandbox_id' <> ''
         AND (
           (e.intent_json->'host_cleanup'->>'schema' = 'deepsonar.runtime-cleanup/v1'
             AND e.intent_json->'host_cleanup'->>'state' = 'pending')
           OR (jsonb_array_length(COALESCE(e.intent_json->'host_process_audits', '[]'::jsonb)) > 0
             AND COALESCE(e.intent_json->'host_cleanup'->>'state', 'pending') = 'pending')
         )`,
    db<Array<{ sandbox_id: string }>>`
      SELECT DISTINCT l.sandbox_id
        FROM worker_sandbox_leases l
        JOIN jobs j ON j.id::text = l.job_id
       WHERE j.status = ANY(${[...ACTIVE_JOB_STATUSES]})
         AND l.sandbox_id IS NOT NULL
         AND l.sandbox_id <> ''`,
  ]);
  const ids = new Set<string>();
  for (const row of jobRows) if (row.sandbox_id) ids.add(String(row.sandbox_id));
  for (const row of effectRows) if (row.sandbox_id) ids.add(String(row.sandbox_id));
  for (const row of leaseRows) if (row.sandbox_id) ids.add(String(row.sandbox_id));
  return ids;
}

export type ManagedVolume = ManagedSharedAssetVolume;
export type VolumeCleanupResult = ScannedSharedAssetCleanupOutcome | boolean | void;

export interface DesiredStateCleanupDependencies {
  loadActiveResources: () => Promise<Array<{ jobId: string; attemptId: string | null }>>;
  listContainers: () => Promise<DeepSonarContainer[]>;
  removeContainer: (containerId: string, jobId: string, attemptId: string) => Promise<boolean | void>;
  listVolumes: () => Promise<ManagedVolume[]>;
  removeVolumeForJob: (jobId: string, expectedGeneration?: string, allocationReceipt?: string) => Promise<VolumeCleanupResult>;
  cleanupWorkspaceSnapshots?: () => Promise<unknown>;
  cleanupWarmPoolOrphans?: () => Promise<WarmPoolOrphanCleanupResult>;
}

export interface DesiredStateCleanupResult {
  skipped: boolean;
  removedContainers: number;
  removedVolumes: number;
  skippedContainers: number;
  skippedVolumes: number;
  untrackedVolumes: number;
  residualContainers: number;
  residualVolumes: number;
  failures: number;
}

export function shouldCleanupManagedResources(runtime: { agentMode: string; provider: string }): boolean {
  return runtime.agentMode === "real";
}

export async function removeOrAdoptLateOrphanContainer(input: {
  removeOnce: () => Promise<boolean>;
  adoptLateOrphan: () => Promise<LateOrphanAdoptionOutcome>;
}): Promise<boolean> {
  const removed = await input.removeOnce();
  if (removed) return true;
  const adopted = await input.adoptLateOrphan();
  if (adopted !== "adopted_late_orphan") return false;
  return input.removeOnce();
}

function defaultDependencies(volumeManager: SharedAssetsVolumeManager): DesiredStateCleanupDependencies {
  return {
    loadActiveResources: async () => {
      const rows = await sql<Array<{ job_id: string; attempt_id: string | null }>>`
        SELECT j.id AS job_id, a.id AS attempt_id
        FROM jobs j
        LEFT JOIN job_attempts a ON a.job_id = j.id AND a.status = 'active'
        WHERE j.status = ANY(${[...ACTIVE_JOB_STATUSES]})`;
      return rows.map((row) => ({
        jobId: String(row.job_id).toLowerCase(),
        attemptId: row.attempt_id ? String(row.attempt_id).toLowerCase() : null,
      }));
    },
    listContainers: async () => (await runner.listResources()).map((resource) => ({
      containerId: resource.resourceId,
      jobId: resource.jobId,
      attemptId: resource.attemptId,
      state: resource.state ?? "",
    })),
    // Initial scans are only hints. Hold the same Job lifecycle boundary as
    // prepare/mount and re-read active ownership before destructive cleanup.
    removeContainer: (containerId, jobId, attemptId) => {
      const removeOnce = () => cleanupSandboxResourceForJob({ jobId, attemptId, resourceId: containerId },
        async (assertCurrent) => {
          await assertCurrent();
          await runner.destroyResource({ resourceId: containerId, jobId, attemptId });
        });
      return removeOrAdoptLateOrphanContainer({
        removeOnce,
        adoptLateOrphan: () => adoptLateOrphanProvisionSandbox({
          runner,
          jobId,
          attemptId,
          resourceId: containerId,
        }),
      });
    },
    listVolumes: () => volumeManager.listManaged(),
    removeVolumeForJob: (jobId, generation, allocationReceipt) => cleanupScannedSharedAssetsForJobOutcome({ jobId, generation, allocationReceipt },
      (assertCurrent) => volumeManager.removeForJob(jobId, generation, assertCurrent, allocationReceipt)),
    cleanupWorkspaceSnapshots: () => reapOrphanWorkspaceSnapshotVolumes(workspaceSnapshotVolumeManager),
    cleanupWarmPoolOrphans: async () => {
      const warmRunner = runner as {
        cleanupWarmPoolOrphans?: (activeIds: ReadonlySet<string>) => Promise<WarmPoolOrphanCleanupResult>;
      };
      if (!warmRunner.cleanupWarmPoolOrphans) return { removed: 0, failed: 0 };
      const protectedIds = await loadProtectedWarmPoolSandboxIds();
      return warmRunner.cleanupWarmPoolOrphans(protectedIds);
    },
  };
}

let cleanupRunning = false;
let consecutiveFailures = 0;

/**
 * DB Job/Attempt state is desired state; exact managed labels/names are observed state.
 * No prune or prefix-only container ownership inference is permitted here.
 */
export async function cleanupManagedResourcesOnce(
  dependencies: DesiredStateCleanupDependencies = defaultDependencies(sharedAssetsVolumeManager),
): Promise<DesiredStateCleanupResult> {
  if (cleanupRunning) {
    return {
      skipped: true,
      removedContainers: 0,
      removedVolumes: 0,
      skippedContainers: 0,
      skippedVolumes: 0,
      untrackedVolumes: 0,
      residualContainers: 0,
      residualVolumes: 0,
      failures: 0,
    };
  }
  cleanupRunning = true;
  try {
    const active = await dependencies.loadActiveResources();
    const activeJobIds = new Set(active.map((row) => row.jobId));
    const activeAttempts = new Set(
      active
        .filter((row): row is { jobId: string; attemptId: string } => Boolean(row.attemptId))
        .map((row) => `${row.jobId}:${row.attemptId}`),
    );
    const [containers, volumes] = await Promise.all([
      dependencies.listContainers(),
      dependencies.listVolumes(),
    ]);
    const orphanContainers = containers.filter(
      (container) =>
        isManagedRuntimeResource(container)
        && !activeAttempts.has(`${container.jobId.toLowerCase()}:${container.attemptId.toLowerCase()}`),
    );
    const orphanVolumes = volumes.filter((volume) => !activeJobIds.has(volume.jobId.toLowerCase()));

    let removedContainers = 0;
    let removedVolumes = 0;
    let skippedContainers = 0;
    let skippedVolumes = 0;
    let untrackedVolumes = 0;
    let containerFailures = 0;
    let volumeFailures = 0;
    for (const container of orphanContainers) {
      try {
        const removed = await dependencies.removeContainer(container.containerId, container.jobId, container.attemptId);
        if (removed === false) { skippedContainers += 1; continue; }
        removedContainers += 1;
      } catch (error) {
        containerFailures += 1;
        inc("deepsonar_sandbox_cleanup_failed_total");
        inc("deepsonar_desired_state_cleanup_failures_total", { resource: "container" });
        console.error(
          `[cleanup] container removal failed ${container.containerId}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    for (const volume of orphanVolumes) {
      try {
        const outcome = await dependencies.removeVolumeForJob(volume.jobId, volume.generation, volume.allocationReceipt);
        if (outcome === "untracked") { untrackedVolumes += 1; continue; }
        if (outcome === false || outcome === "skipped") { skippedVolumes += 1; continue; }
        removedVolumes += 1;
      } catch (error) {
        volumeFailures += 1;
        inc("deepsonar_shared_assets_cleanup_failed_total");
        inc("deepsonar_desired_state_cleanup_failures_total", { resource: "volume" });
        console.error(
          `[cleanup] volume removal failed ${volume.volumeName}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }

    if (dependencies.cleanupWarmPoolOrphans) {
      try {
        const warmResult = await dependencies.cleanupWarmPoolOrphans();
        removedContainers += warmResult.removed;
        if (warmResult.failed > 0) {
          containerFailures += warmResult.failed;
          inc("deepsonar_sandbox_cleanup_failed_total", undefined, warmResult.failed);
          inc("deepsonar_desired_state_cleanup_failures_total", { resource: "container" }, warmResult.failed);
        }
      } catch (error) {
        containerFailures += 1;
        inc("deepsonar_sandbox_cleanup_failed_total");
        inc("deepsonar_desired_state_cleanup_failures_total", { resource: "container" });
        console.error("[cleanup] warm-pool orphan cleanup failed:", error instanceof Error ? error.message : error);
      }
    }

    if (dependencies.cleanupWorkspaceSnapshots) {
      await dependencies.cleanupWorkspaceSnapshots().catch((error) => {
        console.error("[cleanup] workspace snapshot volume sweep failed:", error instanceof Error ? error.message : error);
      });
    }

    const failures = containerFailures + volumeFailures;
    consecutiveFailures = failures > 0 ? consecutiveFailures + 1 : 0;
    setGauge("deepsonar_cleanup_residual_containers", containerFailures);
    setGauge("deepsonar_cleanup_residual_volumes", volumeFailures);
    setGauge("deepsonar_cleanup_skipped_volumes", skippedVolumes);
    setGauge("deepsonar_cleanup_untracked_volumes", untrackedVolumes);
    setGauge("deepsonar_cleanup_consecutive_failures", consecutiveFailures);
    return {
      skipped: false,
      removedContainers,
      removedVolumes,
      skippedContainers,
      skippedVolumes,
      untrackedVolumes,
      residualContainers: containerFailures,
      residualVolumes: volumeFailures,
      failures,
    };
  } catch (error) {
    consecutiveFailures += 1;
    inc("deepsonar_desired_state_cleanup_failures_total", { resource: "reconcile" });
    setGauge("deepsonar_cleanup_consecutive_failures", consecutiveFailures);
    throw error;
  } finally {
    cleanupRunning = false;
  }
}

export function resetResourceCleanupStateForTests(): void {
  cleanupRunning = false;
  consecutiveFailures = 0;
}
