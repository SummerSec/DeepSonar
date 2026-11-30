import { config } from "./config.js";
import { globalRules } from "./core.js";
import { sql } from "./db.js";
import { reconcileAutoRecovery } from "./domains/job-lifecycle/auto-recovery.js";
import { inc } from "./metrics.js";
import { runner, sharedAssetsVolumeManager } from "./runtime.js";
import { createSqlJobLifecycleApplication } from "./domains/job-lifecycle/index.js";
import {
  advanceCanvasAfterTerminalJob,
  advancePlanTaskAfterTerminalJob,
  lockCanvasForConvergence,
  recoverVerifyJobTerminal,
} from "./core.js";
import { revokeJobTokens } from "./gateway.js";
import { revokeJobCapabilityTokens } from "./domains/platform-api/tokens.js";
import { finalizeReportJob } from "./report.js";
import { cleanupManagedResourcesOnce, shouldCleanupManagedResources } from "./resource-cleanup.js";
import { releaseOrphanSandboxLeases } from "./domains/worker-nodes/registry.js";
import { reapExpiredDeviceLeases } from "./domains/device/index.js";
import { expireDanglingHumanNodes, reapExpiredHumanNodes } from "./domains/canvas/human-node-expire.js";
import { recoverTaskKnowledgeCloseouts } from "./domains/canvas/task-knowledge-closeout.js";
import { cleanupSharedAssetsForJob } from "./shared-asset-lifecycle.js";
import { pumpCompletionRecoveries } from "./domains/job-attempt/recovery.js";
import { settleAttemptTerminal } from "./domains/job-attempt/index.js";
import { revokeJobTokensInTransaction } from "./gateway-token-revocation.js";
import { triggerCompletionRecovery } from "./core.js";
import { stopPlatformBlockedHubs } from "./domains/job-lifecycle/hub-platform-stop.js";

/**
 * Reaper（§3.3 兜底）：调度器唯一可信的终局判定者
 * - 超时：started_at + timeout_sec 到期 → timeout
 * - 孤儿：lease 过期 → orphan（沙箱可能已死/调度器崩溃后恢复）
 * - waiting_human：最近一次 human 事件超过独立预算且无未结清效果/本轮对账进展 → failed(human_timeout)
 * - dangling human 投影：无类型/无目标/无处理入口的 open 节点 → expired
 */

export async function reapOnce(recoveryCursor: string | null = null, platformStopCursor: string | null = null): Promise<{
  timeouts: number;
  orphans: number;
  provisionStuck: number;
  stalled: number;
  humanTimeouts: number;
  expiredHumanNodes: number;
  recoveryStops: number;
  recoveryWakes: number;
  recoveryCursor: string | null;
  platformStops: number;
  platformStopCursor: string | null;
}> {
  const recovery = await pumpCompletionRecoveries({
    cursor: recoveryCursor,
    wake: triggerCompletionRecovery,
    stop: async (tx, job, request) => {
      // The pump already owns Canvas → Job → current Attempt and revalidates
      // scope/deadline. Reuse lifecycle/effect/token truth in this transaction;
      // pending effects become unknown, never a guessed safe settlement.
      const stopped = await createSqlJobLifecycleApplication(tx).failExecution(request.jobId, request.reason);
      if (!stopped) return null;
      await settleAttemptTerminal(tx, request.jobId, "failed", {
        reason: request.reason, recovery_ref: request.recoveryRef,
      }, request.reason);
      await revokeJobTokensInTransaction(tx, request.jobId, request.reason);
      await revokeJobCapabilityTokens(request.jobId, request.reason, tx);
      return { ...job, ...stopped, status: "failed", error: request.reason };
    },
  });
  const lifecycle = createSqlJobLifecycleApplication();
  const timedOut = await lifecycle.reapExecutionTimeout();
  const liveRules = await globalRules(sql);

  // provision 卡死（§8.3）：claimed/provisioning 超过 provision 独立超时 → failed
  const provisionStuck = await lifecycle.reapProvisionTimeout(liveRules.provisionTimeoutSec);

  const orphaned = await lifecycle.reapLeaseOrphans();
  // #1181：已收口且清理确认的 Job 走对账式自动恢复（只接续一次，沿用原画布与截止时间）。
  const autoRecovery = await reconcileAutoRecovery(sql, 4).catch((error: unknown) => {
    console.warn("[reaper] 自动恢复对账失败：", error instanceof Error ? error.message : error);
    return { resumed: [], skipped: [] };
  });
  const stalled = await lifecycle.reapStalledExecution(liveRules.stallSec);
  const waitingHumanTimedOut = await lifecycle.reapWaitingHumanTimeout(config.timeouts.waitingHumanSec);
  const platformStops = await stopPlatformBlockedHubs({ afterJobId: platformStopCursor });

  const recoveryStoppedIds = new Set(recovery.stoppedJobs.map((job) => String(job.id)));
  const platformStoppedIds = new Set(platformStops.stoppedJobs.map((job) => String(job.id)));
  // 已自动恢复的 Job 刚重新入队，不能再走一次沙箱回收/资产清理。
  const autoRecoveredIds = new Set(autoRecovery.resumed.map((id) => String(id)));
  if (autoRecovery.resumed.length || autoRecovery.skipped.length) {
    console.log(`[reaper] 自动恢复 resumed=${autoRecovery.resumed.length} skipped=${autoRecovery.skipped.length}`);
  }
  for (const j of [...timedOut, ...provisionStuck, ...orphaned, ...stalled, ...waitingHumanTimedOut, ...recovery.stoppedJobs, ...platformStops.stoppedJobs]
    .filter((job) => !autoRecoveredIds.has(String(job.id)))) {
    const jobId = j.id as string;
    const sandboxId = j.sandbox_id as string | null | undefined;
    if (sandboxId) {
      await runner.destroy({ sandboxId }).catch((e) => {
        inc("deepsonar_sandbox_cleanup_failed_total");
        console.error(`[reaper] 沙箱回收失败 ${sandboxId}:`, e);
      });
    }
    await cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)).catch((e) => {
      inc("deepsonar_shared_assets_cleanup_failed_total");
      console.error(`[reaper] 共享资产卷回收失败 ${jobId}:`, e);
    });
    // §13.1 指标：终局原因计数
    const isTimeout = timedOut.some((x) => x.id === jobId);
    const isProvision = provisionStuck.some((x) => x.id === jobId);
    const isStalled = stalled.some((x) => x.id === jobId);
    const isHumanTimeout = waitingHumanTimedOut.some((x) => x.id === jobId);
    const isRecoveryStop = recoveryStoppedIds.has(jobId);
    const isPlatformStop = platformStoppedIds.has(jobId);
    if (isPlatformStop) inc("deepsonar_jobs_failed_total", { reason: "platform_stop" });
    else if (isRecoveryStop) inc("deepsonar_jobs_failed_total", { reason: "recovery_stop" });
    else if (isTimeout) inc("deepsonar_jobs_failed_total", { reason: "timeout" });
    else if (isProvision) inc("deepsonar_jobs_failed_total", { reason: "provision_stuck" });
    else if (isStalled) inc("deepsonar_jobs_failed_total", { reason: "stalled" });
    else if (isHumanTimeout) inc("deepsonar_jobs_failed_total", { reason: "human_timeout" });
    else inc("deepsonar_jobs_orphan_total");
    // §6.3：终局判定即吊销短期模型 Token
    await revokeJobTokens(jobId, "reaper").catch(() => {});
    await revokeJobCapabilityTokens(jobId, "reaper").catch(() => {});
    const terminalStatus = isTimeout ? "timeout" : isProvision || isStalled || isHumanTimeout || isRecoveryStop || isPlatformStop ? "failed" : "orphan";
    const [meta] = await sql<{
      id: string;
      type: string;
      error: string | null;
      canvas_id: string | null;
      project_id: string | null;
      priority: number | null;
    }[]>`SELECT type, error, canvas_id, project_id, priority, id FROM jobs WHERE id = ${jobId}`;
    await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      await lockCanvasForConvergence(tx, meta?.canvas_id ?? null);
      await tx`
        UPDATE canvas_nodes SET status = 'failed', updated_at = now()
        WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})`;
      if (!isPlatformStop) await advancePlanTaskAfterTerminalJob(tx, jobId);
      if (!isPlatformStop && meta?.canvas_id) await expireDanglingHumanNodes(tx, meta.canvas_id);
      if (meta?.type === "report") {
        await finalizeReportJob(tx, jobId, {
          failed: true,
          error: (meta.error as string) ?? "reaper",
        });
      } else if (!isPlatformStop && meta?.canvas_id && meta.type !== "report") {
        await advanceCanvasAfterTerminalJob(
          tx,
          {
            id: meta.id,
            project_id: meta.project_id,
            canvas_id: meta.canvas_id,
            type: meta.type,
            priority: meta.priority ?? 0,
          },
          terminalStatus,
        );
      }
    }).catch((e) => console.error(`[reaper] terminal canvas advance failed:`, e));
    if (meta?.type === "verify_finding") {
      await recoverVerifyJobTerminal(jobId, terminalStatus, (meta.error as string) ?? null).catch((e) =>
        console.error(`[reaper] verify recovery failed:`, e),
      );
    }

  }

  const releasedLeases = await releaseOrphanSandboxLeases();
  if (releasedLeases > 0) {
    console.warn(`[reaper] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);
  }

  // 设备租约（#495）的兼底：过期租约 → expired 且设备回 idle；broker 不可达时只记日志，
  // 由 broker 自身租约 TTL 与下一次 reap 继续收敛。
  const expiredDeviceLeases = await reapExpiredDeviceLeases().catch((error: unknown) => {
    console.error(`[reaper] 设备租约回收失败:`, error instanceof Error ? error.message : error);
    return 0;
  });
  if (expiredDeviceLeases > 0) {
    console.warn(`[reaper] 回收 ${expiredDeviceLeases} 条过期设备租约`);
  }

  const expiredHumanNodes = await reapExpiredHumanNodes().catch((error: unknown) => {
    console.error(`[reaper] human 节点收口失败:`, error instanceof Error ? error.message : error);
    return 0;
  });
  if (expiredHumanNodes > 0) {
    console.warn(`[reaper] 收口 ${expiredHumanNodes} 个 dangling human 节点`);
  }

  return {
    timeouts: timedOut.length,
    orphans: orphaned.length,
    provisionStuck: provisionStuck.length,
    stalled: stalled.length,
    humanTimeouts: waitingHumanTimedOut.length,
    expiredHumanNodes,
    recoveryStops: recovery.stoppedJobs.length,
    recoveryWakes: recovery.woken,
    recoveryCursor: recovery.cursor,
    platformStops: platformStops.stoppedJobs.length,
    platformStopCursor: platformStops.nextJobId,
  };
}

export function startReaper() {
  let running = false;
  let recoveryCursor: string | null = null;
  let platformStopCursor: string | null = null;
  let knowledgeCloseoutCursor: string | null = null;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      const result = await reapOnce(recoveryCursor, platformStopCursor);
      recoveryCursor = result.recoveryCursor;
      platformStopCursor = result.platformStopCursor;
      knowledgeCloseoutCursor = await recoverTaskKnowledgeCloseouts(sql, knowledgeCloseoutCursor)
        .then(batch => batch.nextCursor).catch(() => {
          console.warn("[task-knowledge-closeout] recovery scan deferred");
          return knowledgeCloseoutCursor;
        });
      if (result.timeouts + result.orphans + result.provisionStuck + result.stalled + result.humanTimeouts + result.expiredHumanNodes + result.recoveryStops + result.recoveryWakes + result.platformStops > 0) {
        console.log("[reaper]", result);
      }
      if (shouldCleanupManagedResources(config.runtime)) {
        const cleanup = await cleanupManagedResourcesOnce();
        if (cleanup.removedContainers + cleanup.removedVolumes + cleanup.failures > 0) {
          console.log("[cleanup]", cleanup);
        }
      }
    })()
      .catch((e) => console.error("[reaper]", e))
      .finally(() => {
        running = false;
      });
  }, config.timeouts.reaperIntervalSec * 1000);
  return () => clearInterval(timer);
}
