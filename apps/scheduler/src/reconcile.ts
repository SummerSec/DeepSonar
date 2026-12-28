import {
  isManagedRuntimeResource,
  type ManagedSharedAssetVolume,
  type WarmPoolOrphanCleanupResult,
} from "@deepsonar/runtime-sandbox";
import { sharedAssetsVolumeManager, runner } from "./runtime.js";
import { sql } from "./db.js";
import { withOperationConflictRetry } from "./db-conflict-retry.js";
import { inc, setGauge } from "./metrics.js";
import { createSqlJobLifecycleApplication } from "./domains/job-lifecycle/index.js";
import {
  advanceCanvasAfterTerminalJob,
  advancePlanTaskAfterTerminalJob,
  lockCanvasForConvergence,
  recoverVerifyJobTerminal,
} from "./core.js";
import { finalizeReportJob } from "./report.js";
import { config } from "./config.js";
import { cleanupManagedResourcesOnce, loadProtectedWarmPoolSandboxIds } from "./resource-cleanup.js";
import {
  cleanupSharedAssetsForJob,
  classifyScannedSharedAssetOwnership,
  cleanupScannedSharedAssetsForJob,
  cleanupSandboxResourceForJob,
  isCanonicalSharedAssetId,
  verifyRecordedVolumeAllocation,
} from "./shared-asset-lifecycle.js";
import { releaseOrphanSandboxLeases } from "./domains/worker-nodes/registry.js";
import { recoverPlatformStatusSummaries } from "./domains/job-lifecycle/platform-status-summary.js";
import { recoverNativeStatusSummaries } from "./domains/job-lifecycle/native-status-recovery.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./domains/job-lifecycle/replay-licence.js";
import { onGoalDispatcherJobTerminal } from "./domains/project-goal-autopilot/index.js";
import {
  countStaleActiveTrafficCaptureSessions,
  reconcileTerminatedTrafficCaptureSessions,
} from "./domains/traffic-audit/store.js";

/**
 * 重启 reconcile（JOB-04）：进程重启后内存沙箱注册表清空，DB 与 docker 引擎可能不一致：
 * 1. 非活动容器只有本库 Job/Attempt 的精确资源绑定可证明归属时才回收；未知归属保留。
 * 2. 只有 Attempt 仍处于 preparing 且没有效果记录时才可重置回 pending；
 *    provision effect_pending/unknown 无法证明外部效果未发生，必须标记 orphan，禁止重放
 * 3. job running → 执行上下文随进程丢失 → orphan（可人工 resume），残留容器一并销毁
 *
 * 必须在 dispatcher/reaper 启动前执行完，避免新调度与旧残留交错。
 */
export async function reconcileOnBoot(): Promise<void> {
  await recoverPlatformStatusSummaries();
  const lifecycle = createSqlJobLifecycleApplication();
  const managesReal = config.runtime.agentMode === "real";
  const containers = managesReal
    ? (await runner.listResources())
        .filter(isManagedRuntimeResource)
        .map((resource) => ({
          containerId: resource.resourceId,
          jobId: resource.jobId,
          attemptId: resource.attemptId,
          state: resource.state ?? "",
        }))
    : [];
  const activeJobs = await sql`
    SELECT j.id, j.status, j.sandbox_id, a.id AS attempt_id
      FROM jobs j
      LEFT JOIN job_attempts a ON a.job_id = j.id AND a.status = 'active'
     WHERE j.status IN ('claimed','provisioning','running')`;
  const activeJobIds = new Set(activeJobs.map((j) => String(j.id).toLowerCase()));
  const activeAttemptIds = new Map(activeJobs.map((j) => [String(j.id).toLowerCase(), j.attempt_id ? String(j.attempt_id).toLowerCase() : null]));
  const destroyOwned = async (resourceId: string, jobId: string, attemptId?: string) =>
    cleanupSandboxResourceForJob({ jobId, attemptId, resourceId }, async (assertCurrent) => {
      await assertCurrent();
      await runner.destroyResource({ resourceId, jobId, attemptId: attemptId ?? "" });
    });
  const cleanupOrphanSandboxes = async (job: Record<string, unknown>) => {
    const jobId = String(job.id);
    // A Job pointer is a candidate, not a substitute for the locked DB binding check.
    const candidates = new Map<string, string | undefined>();
    if (job.sandbox_id) candidates.set(String(job.sandbox_id), undefined);
    for (const container of containers) {
      if (container.jobId === jobId && !candidates.has(container.containerId)) {
        candidates.set(container.containerId, container.attemptId);
      }
    }
    for (const [resourceId, attemptId] of candidates) {
      await destroyOwned(resourceId, jobId, attemptId)
        .catch((e) => console.error(`[reconcile] 容器回收失败 ${resourceId}:`, e instanceof Error ? e.message : e));
    }
  };

  for (const volume of await sharedAssetsVolumeManager.listManaged()) {
    if (activeJobIds.has(volume.jobId.toLowerCase())) continue;
    await cleanupScannedSharedAssetsForJob({ jobId: volume.jobId, generation: volume.generation, allocationReceipt: volume.allocationReceipt },
      (assertCurrent) => sharedAssetsVolumeManager.removeForJob(volume.jobId, volume.generation, assertCurrent, volume.allocationReceipt))
      .then((removed) => { if (removed) console.warn(`[reconcile] 回收孤儿共享资产卷 ${volume.volumeName}`); })
      .catch((e) => {
        inc("deepsonar_shared_assets_cleanup_failed_total");
        console.error(`[reconcile] 共享资产卷回收失败 ${volume.volumeName}:`, e instanceof Error ? e.message : e);
      });
  }

  // 1. 孤儿容器（标签指向的 job 已非活动）
  for (const c of containers) {
    if (activeJobIds.has(c.jobId.toLowerCase()) && activeAttemptIds.get(c.jobId.toLowerCase()) === c.attemptId.toLowerCase()) continue;
    await destroyOwned(c.containerId, c.jobId, c.attemptId)
      .then((removed) => { if (removed) console.warn(`[reconcile] 回收本库孤儿容器 ${c.containerId}`); })
      .catch((e) => console.error(`[reconcile] 容器回收失败 ${c.containerId}:`, e instanceof Error ? e.message : e));
  }

  // 2. provision 恢复由 Attempt 效果账本决定：未知效果进入 orphan，只有明确未开始才重排。
  const provisionRecovery = await lifecycle.reconcileProvisioning();
  if (provisionRecovery.requeued.length > 0) {
    console.warn(`[reconcile] ${provisionRecovery.requeued.length} 个 provision 尚未开始的 job 已重置回 pending`);
  }
  for (const job of provisionRecovery.requeued) {
    const jobId = String(job.id);
    await cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)).catch(() => {
      inc("deepsonar_shared_assets_cleanup_failed_total");
    });
  }

  // provision 外部效果未知的 Job 已由生命周期事务标记 orphan；执行与 running
  // orphan 相同的资源、Token、画布、报告收口，禁止它们静默留在半终态。
  for (const job of provisionRecovery.orphaned) {
    const jobId = String(job.id);
    await cleanupOrphanSandboxes(job);
    await cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)).catch(() => {
      inc("deepsonar_shared_assets_cleanup_failed_total");
    });
  }
  await finalizeBootOrphanJobs(provisionRecovery.orphaned);

  // sendMessage 前进程退出会留下 planned；启动后只把超过截止时间的记录
  // 标记 unknown，绝不自动重新注入同一事实。
  await sql`
    UPDATE canvas_broadcasts
       SET delivery_status = 'unknown',
           error = COALESCE(error, 'ack_lost'),
           updated_at = now()
     WHERE delivery_status = 'planned'
       AND (deadline_at IS NULL OR deadline_at < now())`;

  // 3. running 中断 → orphan + 销毁残留容器 + 画布节点同步
  const orphaned = await lifecycle.reconcileRunning();
  for (const j of orphaned) {
    const jobId = j.id as string;
    await cleanupOrphanSandboxes(j);
    await cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)).catch(() => {
      inc("deepsonar_shared_assets_cleanup_failed_total");
    });
  }
  await finalizeBootOrphanJobs(orphaned);
  if (orphaned.length > 0) {
    console.warn(`[reconcile] ${orphaned.length} 个 running job 已标记 orphan（可 resume）`);
  }

  if (managesReal) {
    const warmPoolRunner = runner as {
      cleanupWarmPoolOrphans?: (activeIds: ReadonlySet<string>) => Promise<WarmPoolOrphanCleanupResult>;
    };
    if (warmPoolRunner.cleanupWarmPoolOrphans) {
      try {
        // 受保护集合严格覆盖 claimed/provisioning/running/waiting_human 与待 host_cleanup 沙箱，
        // 且即使当前 warmPoolSize === 0 仍会清退上次开启预热池遗留的无主 warm-pool 容器。
        const protectedWarmSandboxIds = await loadProtectedWarmPoolSandboxIds();
        const warmCleanup = await warmPoolRunner.cleanupWarmPoolOrphans(protectedWarmSandboxIds);
        if (warmCleanup.removed > 0) {
          console.warn(`[reconcile] 回收 ${warmCleanup.removed} 个异常退出遗留的 warm-pool 沙箱`);
        }
        if (warmCleanup.failed > 0) {
          inc("deepsonar_sandbox_cleanup_failed_total", undefined, warmCleanup.failed);
          console.error(`[reconcile] ${warmCleanup.failed} 个 warm-pool 孤儿沙箱回收失败`);
        }
      } catch (error) {
        inc("deepsonar_sandbox_cleanup_failed_total");
        console.error("[reconcile] warm-pool 孤儿沙箱清理异常:", error instanceof Error ? error.message : error);
      }
    }
  }

  const releasedLeases = await releaseOrphanSandboxLeases();
  if (releasedLeases > 0) {
    console.warn(`[reconcile] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);
  }

  const staleTrafficSessions = await countStaleActiveTrafficCaptureSessions(sql).catch(() => null);
  if (staleTrafficSessions !== null && staleTrafficSessions > 0) {
    console.warn(`[reconcile] 检测到 ${staleTrafficSessions} 条已终止任务遗留的 active 流量采集会话`);
  }

  await refreshSharedAssetsOrphanMetrics();
  if (managesReal) {
    const cleanup = await cleanupManagedResourcesOnce();
    if (cleanup.removedContainers + cleanup.removedVolumes + cleanup.failures > 0) {
      console.log("[reconcile] desired-state cleanup:", cleanup);
    }
    await recoverNativeStatusSummaries(sql);
  }

  if (containers.length > 0 || provisionRecovery.requeued.length > 0 || provisionRecovery.orphaned.length > 0 || orphaned.length > 0) {
    console.log(`[reconcile] 完成：容器 ${containers.length}，重置 ${provisionRecovery.requeued.length}，provision orphan ${provisionRecovery.orphaned.length}，running orphan ${orphaned.length}`);
  }
}

export interface SharedAssetsOrphanMetricsDependencies {
  loadActiveJobIds: () => Promise<Set<string>>;
  listManagedVolumes: () => Promise<ManagedSharedAssetVolume[]>;
  hasJobRow: (jobId: string) => Promise<boolean>;
  verifyVolumeReceipt: (volume: { jobId: string; generation?: string; allocationReceipt?: string }) => Promise<boolean>;
}

export interface SharedAssetsOrphanMetricsSummary {
  total: number;
  reclaimable: number;
  untracked: number;
  conflict: number;
  reclaimableAgeSeconds: number;
  untrackedAgeSeconds: number;
  conflictAgeSeconds: number;
}

function defaultOrphanMetricsDependencies(): SharedAssetsOrphanMetricsDependencies {
  return {
    loadActiveJobIds: async () => {
      const activeJobs = await sql<Array<{ id: string }>>`
        SELECT id FROM jobs
         WHERE status IN ('pending','claimed','provisioning','running','waiting_human')`;
      return new Set(activeJobs.map((job) => String(job.id).toLowerCase()));
    },
    listManagedVolumes: () => sharedAssetsVolumeManager.listManaged(),
    hasJobRow: async (jobId) => {
      if (!isCanonicalSharedAssetId(jobId)) return false;
      const [row] = await sql<Array<{ exists: boolean }>>`
        SELECT EXISTS (SELECT 1 FROM jobs WHERE id = ${jobId.toLowerCase()}::uuid) AS exists`;
      return row?.exists === true;
    },
    verifyVolumeReceipt: (volume) => verifyRecordedVolumeAllocation(volume),
  };
}

type OrphanVolumeOwnership = "reclaimable" | "untracked" | "conflict";

/** 逐卷核对 daemon 清单和本库归属。结果是快照，不能授权删除。 */
export async function inspectSharedAssetsOrphanVolumes(
  dependencies: SharedAssetsOrphanMetricsDependencies = defaultOrphanMetricsDependencies(),
): Promise<Array<ManagedSharedAssetVolume & { ownership: OrphanVolumeOwnership }>> {
  const activeJobIds = await dependencies.loadActiveJobIds();
  const inventory: Array<ManagedSharedAssetVolume & { ownership: OrphanVolumeOwnership }> = [];
  for (const volume of await dependencies.listManagedVolumes()) {
    if (activeJobIds.has(volume.jobId.toLowerCase())) continue;
    const ownership = await classifyScannedSharedAssetOwnership(volume,
      () => dependencies.hasJobRow(volume.jobId), () => dependencies.verifyVolumeReceipt(volume));
    inventory.push({ ...volume, ownership: ownership === "owned" ? "reclaimable" : ownership });
  }
  return inventory;
}

/** 启动对账复用只读清单。运行期积压由周期扫描独立统计。 */
export async function refreshSharedAssetsOrphanMetrics(
  dependencies: SharedAssetsOrphanMetricsDependencies = defaultOrphanMetricsDependencies(),
  clock: () => number = Date.now,
): Promise<SharedAssetsOrphanMetricsSummary> {
  const remainingOrphans = await inspectSharedAssetsOrphanVolumes(dependencies);
  const now = clock();
  const oldestAgeSeconds = (volumes: Array<{ createdAt?: string }>) => volumes.reduce((maximum, volume) => {
    if (!volume.createdAt) return maximum;
    const createdAt = Date.parse(volume.createdAt);
    if (!Number.isFinite(createdAt)) return maximum;
    return Math.max(maximum, (now - createdAt) / 1_000);
  }, 0);
  const reclaimable = remainingOrphans.filter((volume) => volume.ownership === "reclaimable");
  const untracked = remainingOrphans.filter((volume) => volume.ownership === "untracked");
  const conflict = remainingOrphans.filter((volume) => volume.ownership === "conflict");
  const reclaimableAgeSeconds = Math.max(0, oldestAgeSeconds(reclaimable));
  const untrackedAgeSeconds = Math.max(0, oldestAgeSeconds(untracked));
  const conflictAgeSeconds = Math.max(0, oldestAgeSeconds(conflict));
  setGauge("deepsonar_shared_assets_orphan_volumes", remainingOrphans.length);
  setGauge("deepsonar_shared_assets_orphan_volumes_reclaimable", reclaimable.length);
  setGauge("deepsonar_shared_assets_orphan_volumes_untracked", untracked.length);
  setGauge("deepsonar_shared_assets_orphan_volumes_conflict", conflict.length);
  setGauge("deepsonar_shared_assets_orphan_volume_age_seconds", reclaimableAgeSeconds);
  setGauge("deepsonar_shared_assets_orphan_untracked_age_seconds", untrackedAgeSeconds);
  setGauge("deepsonar_shared_assets_orphan_conflict_age_seconds", conflictAgeSeconds);
  return {
    total: remainingOrphans.length,
    reclaimable: reclaimable.length,
    untracked: untracked.length,
    conflict: conflict.length,
    reclaimableAgeSeconds,
    untrackedAgeSeconds,
    conflictAgeSeconds,
  };
}

/**
 * Finish boot-orphan side effects after the lifecycle adapter has atomically
 * marked the whole interrupted set. Role Workers deliberately stop at this
 * recovery boundary: deriving a Hub here would be newer than the siblings and
 * steal the task-level resume entry point.
 */
export async function finalizeBootOrphanJobs(jobs: readonly Record<string, unknown>[]): Promise<void> {
  if (jobs.length === 0) return;
  const roleRows = await sql<Array<{ name: string }>>`
    SELECT name FROM agent_roles WHERE kind = 'role'`;
  const roleNames = new Set(roleRows.map((row) => String(row.name)));
  for (const job of jobs) {
    const snapshot = job.agent_snapshot_json && typeof job.agent_snapshot_json === "object"
      ? job.agent_snapshot_json as Record<string, unknown>
      : {};
    const type = String(job.type);
    const isRoleWorker = roleNames.has(type)
      || (snapshot.role_kind === "role" && !["hub_reason", "verify_finding", "report"].includes(type));
    await closeOrphanJob(job, { deferCanvasAdvance: isRoleWorker });
  }
  const jobIds = [...new Set(jobs.map((job) => String(job.id)).filter(Boolean))];
  if (jobIds.length > 0) {
    const closedTrafficSessions = await reconcileTerminatedTrafficCaptureSessions(sql, {
      reason: "boot_reconcile",
      jobIds,
    }).catch((error) => {
      console.error("[reconcile] traffic capture session closeout failed:", error);
      return [];
    });
    if (closedTrafficSessions.length > 0) {
      console.warn(`[reconcile] 补结 ${closedTrafficSessions.length} 个 orphan 任务的残留流量采集会话`);
    }
  }
}

async function closeOrphanJob(
  job: Record<string, unknown>,
  options: { deferCanvasAdvance: boolean },
): Promise<void> {
  const jobId = String(job.id);
  const recoveryDenied = job.recovery_denied === true || job.type === NATIVE_PLATFORM_STATUS_SUMMARY;
  // 终态事务已吊销凭据。这里按已提交的状态推进画布。
  await withOperationConflictRetry("close_orphan_job", () => sql.begin(async (txRaw) => {
    // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
    const tx = txRaw as unknown as typeof sql;
    if (!(await lockCanvasForConvergence(tx, (job.canvas_id as string | null) ?? null))) return;
    const [lockedJob] = await tx`SELECT canvas_id, status, project_id, payload_json, error FROM jobs WHERE id = ${jobId} FOR UPDATE`;
    if (!lockedJob || lockedJob.status !== "orphan") return;
    if (lockedJob.canvas_id !== job.canvas_id) throw new Error("orphan recovery Canvas changed");
    await tx`SELECT id FROM job_attempts WHERE job_id = ${jobId} ORDER BY attempt_no, id FOR UPDATE`;
    await tx`
      UPDATE canvas_nodes SET status = 'failed', updated_at = now()
      WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})`;
    if (!recoveryDenied) await advancePlanTaskAfterTerminalJob(tx, jobId);
    if (job.type === "goal_dispatcher") {
      await onGoalDispatcherJobTerminal(
        tx,
        {
          id: jobId,
          project_id: lockedJob.project_id ?? job.project_id,
          payload_json: lockedJob.payload_json ?? job.payload_json,
        },
        "orphan",
        (lockedJob.error as string | null) ?? (job.error as string | null) ?? "orphan_reconcile",
      );
    } else if (job.type === "report") {
      await finalizeReportJob(tx, jobId, {
        failed: true,
        error: (job.error as string) ?? "orphan_reconcile",
      });
    } else if (!recoveryDenied && job.canvas_id && job.type !== "report" && (!options.deferCanvasAdvance || Boolean((job.agent_snapshot_json as Record<string, unknown> | undefined)?.knowledge_assignment))) {
      await advanceCanvasAfterTerminalJob(tx, job, "orphan");
    }
  })).catch((error) => console.error(`[reconcile] terminal canvas advance failed:`, error));
  if (job.type === "verify_finding") {
    await recoverVerifyJobTerminal(jobId, "orphan", (job.error as string) ?? null, { deferHub: recoveryDenied }).catch((error) =>
      console.error(`[reconcile] verify recovery failed:`, error),
    );
  }
}
