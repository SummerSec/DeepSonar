import { config } from "./config.js";
import { globalRules } from "./core.js";
import { sql } from "./db.js";
import { inc, setGauge } from "./metrics.js";
import { runner, sharedAssetsVolumeManager } from "./runtime.js";
import { createSqlJobLifecycleApplication } from "./domains/job-lifecycle/index.js";
import {
  advanceCanvasAfterTerminalJob,
  advancePlanTaskAfterTerminalJob,
  lockCanvasForConvergence,
  recoverVerifyJobTerminal,
} from "./core.js";
import { finalizeReportJob } from "./report.js";
import { cleanupManagedResourcesOnce, shouldCleanupManagedResources } from "./resource-cleanup.js";
import { releaseOrphanSandboxLeases } from "./domains/worker-nodes/registry.js";
import { reapExpiredDeviceLeases } from "./domains/device/index.js";
import { expireDanglingHumanNodes, reapExpiredHumanNodes } from "./domains/canvas/human-node-expire.js";
import { recoverTaskKnowledgeCloseouts } from "./domains/canvas/task-knowledge-closeout.js";
import { cleanupSharedAssetsForJob } from "./shared-asset-lifecycle.js";
import { pumpCompletionRecoveries } from "./domains/job-attempt/recovery.js";
import { triggerCompletionRecovery } from "./core.js";
import { stopPlatformBlockedHubs } from "./domains/job-lifecycle/hub-platform-stop.js";
import { recoverNativeStatusSummaries } from "./domains/job-lifecycle/native-status-recovery.js";

/**
 * Reaper（§3.3 兜底）：调度器唯一可信的终局判定者
 * - 超时：started_at + timeout_sec 到期 → timeout
 * - 孤儿：lease 过期 → orphan（沙箱可能已死/调度器崩溃后恢复）
 * - waiting_human：人工答复到期只登记 overdue，保留答复入口
 * - dangling human 投影：无类型/无目标/无处理入口的 open 节点 → expired
 *
 * #1508：各独立步骤做故障隔离，外置资源清理与 Reaper 主循环解耦，避免单步锁/超时/慢清理
 * 拖死整个收口循环；每步失败通过低基数 Prometheus 指标持续暴露。
 */

export type ReaperErrorReason = "lock_timeout" | "statement_timeout" | "deadlock" | "pool_or_connection" | "error";

export type ReaperStepName =
  | "completion_recovery"
  | "execution_timeout"
  | "global_rules"
  | "provision_timeout"
  | "lease_orphans"
  | "stalled_execution"
  | "waiting_human_timeout"
  | "platform_blocked_hubs"
  | "orphan_sandbox_leases"
  | "device_leases"
  | "human_nodes"
  | "native_status_recovery"
  | "knowledge_closeout"
  | "tick";

export interface ReaperStepFailure {
  step: ReaperStepName;
  reason: ReaperErrorReason;
}

export interface ReaperRuntimeStatus {
  inFlight: boolean;
  consecutiveFailures: number;
  lastTickAtMs: number | null;
  lastSuccessAtMs: number | null;
  lastFailure: { step: ReaperStepName; reason: ReaperErrorReason; atMs: number } | null;
}

const DEFAULT_REAPER_CLEANUP_TIMEOUT_MS = 30_000;

let reaperInFlight = false;
let reaperConsecutiveFailures = 0;
let reaperLastTickAtMs: number | null = null;
let reaperLastSuccessAtMs: number | null = null;
let reaperLastFailure: { step: ReaperStepName; reason: ReaperErrorReason; atMs: number } | null = null;

export function reaperRuntimeStatus(): ReaperRuntimeStatus {
  return {
    inFlight: reaperInFlight,
    consecutiveFailures: reaperConsecutiveFailures,
    lastTickAtMs: reaperLastTickAtMs,
    lastSuccessAtMs: reaperLastSuccessAtMs,
    lastFailure: reaperLastFailure ? { ...reaperLastFailure } : null,
  };
}

export function resetReaperRuntimeStatusForTest(): void {
  reaperInFlight = false;
  reaperConsecutiveFailures = 0;
  reaperLastTickAtMs = null;
  reaperLastSuccessAtMs = null;
  reaperLastFailure = null;
  setGauge("deepsonar_reaper_in_flight", 0);
  setGauge("deepsonar_reaper_consecutive_failures", 0);
  setGauge("deepsonar_reaper_last_tick_timestamp_seconds", 0);
  setGauge("deepsonar_reaper_last_success_timestamp_seconds", 0);
}

/** 将 Reaper 内部错误归类为固定低基数枚举，供指标与告警使用（不透传原始错误文本）。 */
export function classifyReaperError(error: unknown): ReaperErrorReason {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === "string" ? record.code : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (code === "55P03" || /lock timeout|could not obtain lock/iu.test(message)) return "lock_timeout";
  if (code === "57014" || /statement timeout|canceling statement due to/iu.test(message)) return "statement_timeout";
  if (code === "40P01" || /deadlock detected/iu.test(message)) return "deadlock";
  if (
    code.startsWith("08")
    || code === "53300"
    || code === "CONNECT_TIMEOUT"
    || code === "CONNECTION_ENDED"
    || code === "CONNECTION_CLOSED"
    || code === "ECONNREFUSED"
    || code === "ECONNRESET"
    || code === "ETIMEDOUT"
    || /too many clients|connection.*(?:closed|ended|refused|reset|timeout)|connect_timeout/iu.test(message)
  ) {
    return "pool_or_connection";
  }
  return "error";
}

async function withReaperTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  // 若超时先返回，避免延迟失败的外部清理 Promise 触发 unhandledRejection。
  void work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface ReaperDependencies {
  pumpCompletionRecoveries?: typeof pumpCompletionRecoveries;
  createLifecycle?: typeof createSqlJobLifecycleApplication;
  loadGlobalRules?: () => Promise<Pick<Awaited<ReturnType<typeof globalRules>>, "provisionTimeoutSec" | "stallSec">>;
  stopPlatformBlockedHubs?: typeof stopPlatformBlockedHubs;
  destroySandbox?: (sandboxId: string) => Promise<void>;
  cleanupSharedAssets?: (jobId: string) => Promise<unknown>;
  convergeTerminalJob?: (job: Record<string, unknown>, terminalStatus: "timeout" | "failed" | "orphan", isPlatformStop: boolean) => Promise<void>;
  releaseOrphanSandboxLeases?: typeof releaseOrphanSandboxLeases;
  reapExpiredDeviceLeases?: typeof reapExpiredDeviceLeases;
  reapExpiredHumanNodes?: typeof reapExpiredHumanNodes;
  recoverNativeStatusSummaries?: () => Promise<void>;
  agentMode?: string;
  waitingHumanSec?: number;
  cleanupTimeoutMs?: number;
  now?: () => number;
}

async function defaultConvergeTerminalJob(
  j: Record<string, unknown>,
  terminalStatus: "timeout" | "failed" | "orphan",
  isPlatformStop: boolean,
): Promise<void> {
  const jobId = j.id as string;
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
    const [current] = await tx`SELECT id FROM jobs WHERE id=${jobId} AND status=${terminalStatus}
      AND EXTRACT(EPOCH FROM finished_at)::text=${String(j.terminal_at)} AND canvas_id IS NOT DISTINCT FROM ${meta?.canvas_id ?? null} FOR UPDATE`;
    if (!current) return;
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

export async function reapOnce(
  recoveryCursor: string | null = null,
  platformStopCursor: string | null = null,
  deps: ReaperDependencies = {},
): Promise<{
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
  failedSteps: ReaperStepFailure[];
}> {
  const now = deps.now ?? Date.now;
  const failedSteps: ReaperStepFailure[] = [];
  const runStep = async <T>(step: ReaperStepName, work: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      const reason = classifyReaperError(error);
      failedSteps.push({ step, reason });
      reaperLastFailure = { step, reason, atMs: now() };
      inc("deepsonar_reaper_step_failures_total", { step, reason });
      console.error(`[reaper] step=${step} reason=${reason}:`, error instanceof Error ? error.message : error);
      return fallback;
    }
  };

  reaperInFlight = true;
  setGauge("deepsonar_reaper_in_flight", 1);
  try {
    const runRecoveryPump = deps.pumpCompletionRecoveries ?? pumpCompletionRecoveries;
    const recovery = await runStep(
      "completion_recovery",
      () => runRecoveryPump({
        cursor: recoveryCursor,
        wake: triggerCompletionRecovery,
        stop: async (tx, job, request) => {
          // The pump already owns Canvas → Job → current Attempt and revalidates
          // scope/deadline. Reuse lifecycle/effect/token truth in this transaction;
          // pending effects become unknown, never a guessed safe settlement.
          const stopped = await createSqlJobLifecycleApplication(tx).failExecution(request.jobId, request.attemptId, request.reason,
            { reason: request.reason, recovery_ref: request.recoveryRef });
          if (!stopped) return null;
          return { ...job, ...stopped, status: "failed", error: request.reason };
        },
      }),
      { cursor: recoveryCursor, scanned: 0, woken: 0, failed: 0, stoppedJobs: [] as Record<string, unknown>[] },
    );

    const lifecycle = deps.createLifecycle ? deps.createLifecycle() : createSqlJobLifecycleApplication();
    const timedOut = await runStep("execution_timeout", () => lifecycle.reapExecutionTimeout(), []);
    const liveRules = await runStep(
      "global_rules",
      () => (deps.loadGlobalRules ? deps.loadGlobalRules() : globalRules(sql)),
      null,
    );

    // provision 卡死（§8.3）：claimed/provisioning 超过 provision 独立超时 → failed
    // global_settings 读取失败时 fail-closed 跳过依赖规则的项，不阻断不依赖规则的租约/截止收口。
    const provisionStuck = liveRules
      ? await runStep("provision_timeout", () => lifecycle.reapProvisionTimeout(liveRules.provisionTimeoutSec), [])
      : [];

    const orphaned = await runStep("lease_orphans", () => lifecycle.reapLeaseOrphans(), []);
    // #1181: whole-Job replay remains disabled until atomic Dispatcher admission is proven.
    const stalled = liveRules
      ? await runStep("stalled_execution", () => lifecycle.reapStalledExecution(liveRules.stallSec), [])
      : [];
    const waitingHumanSec = deps.waitingHumanSec ?? config.timeouts.waitingHumanSec;
    const waitingHumanTimedOut = await runStep(
      "waiting_human_timeout",
      () => lifecycle.reapWaitingHumanTimeout(waitingHumanSec),
      [],
    );
    const runPlatformStops = deps.stopPlatformBlockedHubs ?? stopPlatformBlockedHubs;
    const platformStops = await runStep(
      "platform_blocked_hubs",
      () => runPlatformStops({ afterJobId: platformStopCursor }),
      { stoppedJobs: [] as Record<string, unknown>[], nextJobId: platformStopCursor },
    );

    const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_REAPER_CLEANUP_TIMEOUT_MS;
    const destroySandbox = deps.destroySandbox ?? ((sandboxId: string) => runner.destroy({ sandboxId }));
    const cleanupSharedAssets = deps.cleanupSharedAssets
      ?? ((jobId: string) => cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)));
    const convergeTerminalJob = deps.convergeTerminalJob ?? defaultConvergeTerminalJob;

    const recoveryStoppedIds = new Set(recovery.stoppedJobs.map((job) => String(job.id)));
    const platformStoppedIds = new Set(platformStops.stoppedJobs.map((job) => String(job.id)));
    for (const j of [...timedOut, ...provisionStuck, ...orphaned, ...stalled, ...waitingHumanTimedOut, ...recovery.stoppedJobs, ...platformStops.stoppedJobs]) {
      const jobId = j.id as string;
      const sandboxId = j.sandbox_id as string | null | undefined;
      if (sandboxId) {
        await withReaperTimeout(destroySandbox(sandboxId), cleanupTimeoutMs, `sandbox destroy ${sandboxId}`).catch((e) => {
          inc("deepsonar_sandbox_cleanup_failed_total");
          console.error(`[reaper] 沙箱回收失败 ${sandboxId}:`, e);
        });
      }
      await withReaperTimeout(cleanupSharedAssets(jobId), cleanupTimeoutMs, `shared assets cleanup ${jobId}`).catch((e) => {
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
      const terminalStatus = isTimeout ? "timeout" : isProvision || isStalled || isHumanTimeout || isRecoveryStop || isPlatformStop ? "failed" : "orphan";
      await convergeTerminalJob(j as Record<string, unknown>, terminalStatus, isPlatformStop).catch((e) =>
        console.error(`[reaper] terminal convergence failed for ${jobId}:`, e),
      );
    }

    const releasedLeases = await runStep(
      "orphan_sandbox_leases",
      () => (deps.releaseOrphanSandboxLeases ?? releaseOrphanSandboxLeases)(),
      0,
    );
    if (releasedLeases > 0) {
      console.warn(`[reaper] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);
    }

    // 设备租约（#495）的兼底：过期租约 → expired 且设备回 idle；broker 不可达时只记日志，
    // 由 broker 自身租约 TTL 与下一次 reap 继续收敛。
    const expiredDeviceLeases = await runStep(
      "device_leases",
      () => (deps.reapExpiredDeviceLeases ?? reapExpiredDeviceLeases)(),
      0,
    );
    if (expiredDeviceLeases > 0) {
      console.warn(`[reaper] 回收 ${expiredDeviceLeases} 条过期设备租约`);
    }

    const expiredHumanNodes = await runStep(
      "human_nodes",
      () => (deps.reapExpiredHumanNodes ?? reapExpiredHumanNodes)(),
      0,
    );
    if ((deps.agentMode ?? config.runtime.agentMode) === "real") {
      await runStep(
        "native_status_recovery",
        () => (deps.recoverNativeStatusSummaries ? deps.recoverNativeStatusSummaries() : recoverNativeStatusSummaries(sql)),
        undefined,
      );
    }
    if (expiredHumanNodes > 0) {
      console.warn(`[reaper] 收口 ${expiredHumanNodes} 个 dangling human 节点`);
    }

    const finishedAtMs = now();
    const finishedAtSec = Math.floor(finishedAtMs / 1000);
    reaperLastTickAtMs = finishedAtMs;
    setGauge("deepsonar_reaper_last_tick_timestamp_seconds", finishedAtSec);
    if (failedSteps.length === 0) {
      reaperConsecutiveFailures = 0;
      reaperLastSuccessAtMs = finishedAtMs;
      setGauge("deepsonar_reaper_consecutive_failures", 0);
      setGauge("deepsonar_reaper_last_success_timestamp_seconds", finishedAtSec);
      inc("deepsonar_reaper_ticks_total", { result: "ok" });
    } else {
      reaperConsecutiveFailures += 1;
      setGauge("deepsonar_reaper_consecutive_failures", reaperConsecutiveFailures);
      inc("deepsonar_reaper_ticks_total", { result: "partial_error" });
      console.error("[reaper] tick finished with step failures", {
        consecutiveFailures: reaperConsecutiveFailures,
        failedSteps,
      });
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
      failedSteps,
    };
  } finally {
    reaperInFlight = false;
    setGauge("deepsonar_reaper_in_flight", 0);
  }
}

export interface StartReaperDependencies {
  intervalMs?: number;
  reap?: typeof reapOnce;
  recoverKnowledgeCloseouts?: (cursor: string | null) => Promise<{ nextCursor: string | null }>;
  shouldCleanup?: () => boolean;
  cleanupResources?: typeof cleanupManagedResourcesOnce;
}

export function startReaper(deps: StartReaperDependencies = {}) {
  let reapRunning = false;
  let cleanupRunning = false;
  let stopped = false;
  let recoveryCursor: string | null = null;
  let platformStopCursor: string | null = null;
  let knowledgeCloseoutCursor: string | null = null;
  const runReap = deps.reap ?? reapOnce;
  const runKnowledgeCloseouts = deps.recoverKnowledgeCloseouts
    ?? ((cursor: string | null) => recoverTaskKnowledgeCloseouts(sql, cursor));
  const shouldCleanup = deps.shouldCleanup ?? (() => shouldCleanupManagedResources(config.runtime));
  const runCleanup = deps.cleanupResources ?? cleanupManagedResourcesOnce;
  const intervalMs = deps.intervalMs ?? config.timeouts.reaperIntervalSec * 1000;

  const timer = setInterval(() => {
    if (stopped) return;
    // #1508：容器/卷清理在独立并发守卫下运行，绝不占住 reapRunning 锁导致超时/租约收口饿死。
    if (shouldCleanup() && !cleanupRunning) {
      cleanupRunning = true;
      void runCleanup()
        .then((cleanup) => {
          if (cleanup.removedContainers + cleanup.removedVolumes + cleanup.failures > 0) {
            console.log("[cleanup]", cleanup);
          }
        })
        .catch((e) => console.error("[cleanup]", e))
        .finally(() => {
          cleanupRunning = false;
        });
    }

    if (reapRunning) {
      inc("deepsonar_reaper_skipped_ticks_total");
      console.warn("[reaper] previous tick still in flight; skipping scheduled tick");
      return;
    }
    reapRunning = true;
    void (async () => {
      const result = await runReap(recoveryCursor, platformStopCursor);
      recoveryCursor = result.recoveryCursor;
      platformStopCursor = result.platformStopCursor;
      knowledgeCloseoutCursor = await runKnowledgeCloseouts(knowledgeCloseoutCursor)
        .then((batch) => batch.nextCursor)
        .catch((e) => {
          const reason = classifyReaperError(e);
          inc("deepsonar_reaper_step_failures_total", { step: "knowledge_closeout", reason });
          console.warn(`[task-knowledge-closeout] recovery scan deferred (reason=${reason})`);
          return knowledgeCloseoutCursor;
        });
      if (result.timeouts + result.orphans + result.provisionStuck + result.stalled + result.humanTimeouts + result.expiredHumanNodes + result.recoveryStops + result.recoveryWakes + result.platformStops > 0) {
        console.log("[reaper]", result);
      }
    })()
      .catch((e) => {
        const reason = classifyReaperError(e);
        reaperConsecutiveFailures += 1;
        setGauge("deepsonar_reaper_consecutive_failures", reaperConsecutiveFailures);
        inc("deepsonar_reaper_step_failures_total", { step: "tick", reason });
        inc("deepsonar_reaper_ticks_total", { result: "error" });
        console.error(`[reaper] tick failed (reason=${reason}):`, e);
      })
      .finally(() => {
        reapRunning = false;
      });
  }, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
