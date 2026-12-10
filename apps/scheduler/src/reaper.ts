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
 * #1508：
 * - 关键生命周期扫描（执行截止、租约孤儿、语义停摆、provision 超时）在独立守卫泳道运行，
 *   不被挂起的前置恢复泵、慢清理队列、知识收口或容器/卷清理拖死，且不借 Promise.race 重入旧事务。
 * - 后置单 Job 清理与画布收口按总时限分批推进，并按 jobId:terminal_at 去重，避免重复结算。
 * - 每个关键扫描成功（含空批）独立刷新最近成功时间指标，失败按低基数原因暴露。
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

const DEFAULT_REAPER_CLEANUP_TIMEOUT_MS = 5_000;
const DEFAULT_REAPER_POST_REAP_BUDGET_MS = 15_000;
const MAX_PROCESSED_POST_REAP_KEYS = 4_096;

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
  setGauge("deepsonar_reaper_execution_timeout_last_success_timestamp_seconds", 0);
  setGauge("deepsonar_reaper_lease_orphans_last_success_timestamp_seconds", 0);
  setGauge("deepsonar_reaper_stalled_execution_last_success_timestamp_seconds", 0);
  setGauge("deepsonar_reaper_provision_timeout_last_success_timestamp_seconds", 0);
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

export type ReaperTerminalStatus = "timeout" | "failed" | "orphan";
type ReaperTerminalReason = "platform_stop" | "recovery_stop" | "timeout" | "provision_stuck" | "stalled" | "human_timeout" | "orphan";

export interface PostReapWorkItem {
  key: string;
  job: Record<string, unknown>;
  terminalStatus: ReaperTerminalStatus;
  reason: ReaperTerminalReason;
  isPlatformStop: boolean;
}

export interface ReaperDependencies {
  pumpCompletionRecoveries?: typeof pumpCompletionRecoveries;
  createLifecycle?: typeof createSqlJobLifecycleApplication;
  loadGlobalRules?: () => Promise<Pick<Awaited<ReturnType<typeof globalRules>>, "provisionTimeoutSec" | "stallSec">>;
  stopPlatformBlockedHubs?: typeof stopPlatformBlockedHubs;
  destroySandbox?: (sandboxId: string) => Promise<void>;
  cleanupSharedAssets?: (jobId: string) => Promise<unknown>;
  convergeTerminalJob?: (job: Record<string, unknown>, terminalStatus: ReaperTerminalStatus, isPlatformStop: boolean) => Promise<void>;
  releaseOrphanSandboxLeases?: typeof releaseOrphanSandboxLeases;
  reapExpiredDeviceLeases?: typeof reapExpiredDeviceLeases;
  reapExpiredHumanNodes?: typeof reapExpiredHumanNodes;
  recoverNativeStatusSummaries?: () => Promise<void>;
  agentMode?: string;
  waitingHumanSec?: number;
  cleanupTimeoutMs?: number;
  postReapBudgetMs?: number;
  now?: () => number;
}

async function defaultConvergeTerminalJob(
  j: Record<string, unknown>,
  terminalStatus: ReaperTerminalStatus,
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

function makePostReapItem(
  job: Record<string, unknown>,
  terminalStatus: ReaperTerminalStatus,
  reason: ReaperTerminalReason,
  isPlatformStop: boolean,
): PostReapWorkItem {
  const jobId = String(job.id);
  const terminalAt = String(job.terminal_at ?? "");
  return {
    key: `${jobId}:${terminalStatus}:${terminalAt}`,
    job,
    terminalStatus,
    reason,
    isPlatformStop,
  };
}

function recordTerminalMetric(reason: ReaperTerminalReason): void {
  if (reason === "orphan") inc("deepsonar_jobs_orphan_total");
  else inc("deepsonar_jobs_failed_total", { reason });
}

function createStepRunner(now: () => number, failedSteps: ReaperStepFailure[]) {
  return async <T>(
    step: ReaperStepName,
    work: () => Promise<T>,
    fallback: T,
    successGauge?: string,
  ): Promise<T> => {
    try {
      const value = await work();
      if (successGauge) setGauge(successGauge, Math.floor(now() / 1000));
      return value;
    } catch (error) {
      const reason = classifyReaperError(error);
      failedSteps.push({ step, reason });
      reaperLastFailure = { step, reason, atMs: now() };
      inc("deepsonar_reaper_step_failures_total", { step, reason });
      console.error(`[reaper] step=${step} reason=${reason}:`, error instanceof Error ? error.message : error);
      return fallback;
    }
  };
}

async function processPostReapItem(
  item: PostReapWorkItem,
  deps: {
    destroySandbox: (sandboxId: string) => Promise<void>;
    cleanupSharedAssets: (jobId: string) => Promise<unknown>;
    convergeTerminalJob: (job: Record<string, unknown>, terminalStatus: ReaperTerminalStatus, isPlatformStop: boolean) => Promise<void>;
    cleanupTimeoutMs: number;
    skipExternalCleanup?: boolean;
  },
): Promise<void> {
  const jobId = String(item.job.id);
  const sandboxId = item.job.sandbox_id as string | null | undefined;
  if (!deps.skipExternalCleanup) {
    if (sandboxId) {
      await withReaperTimeout(deps.destroySandbox(sandboxId), deps.cleanupTimeoutMs, `sandbox destroy ${sandboxId}`).catch((e) => {
        inc("deepsonar_sandbox_cleanup_failed_total");
        console.error(`[reaper] 沙箱回收失败 ${sandboxId}:`, e);
      });
    }
    await withReaperTimeout(deps.cleanupSharedAssets(jobId), deps.cleanupTimeoutMs, `shared assets cleanup ${jobId}`).catch((e) => {
      inc("deepsonar_shared_assets_cleanup_failed_total");
      console.error(`[reaper] 共享资产卷回收失败 ${jobId}:`, e);
    });
  }
  await deps.convergeTerminalJob(item.job, item.terminalStatus, item.isPlatformStop).catch((e) =>
    console.error(`[reaper] terminal convergence failed for ${jobId}:`, e),
  );
}

function recordCoreTickOutcome(now: () => number, failedSteps: ReaperStepFailure[]): void {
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
}

async function runCoreLifecycleScan(deps: ReaperDependencies = {}): Promise<{
  timeouts: number;
  orphans: number;
  provisionStuck: number;
  stalled: number;
  humanTimeouts: number;
  items: PostReapWorkItem[];
  failedSteps: ReaperStepFailure[];
}> {
  const now = deps.now ?? Date.now;
  const failedSteps: ReaperStepFailure[] = [];
  const runStep = createStepRunner(now, failedSteps);
  const lifecycle = deps.createLifecycle ? deps.createLifecycle() : createSqlJobLifecycleApplication();

  const timedOut = await runStep(
    "execution_timeout",
    () => lifecycle.reapExecutionTimeout(),
    [],
    "deepsonar_reaper_execution_timeout_last_success_timestamp_seconds",
  );
  const orphaned = await runStep(
    "lease_orphans",
    () => lifecycle.reapLeaseOrphans(),
    [],
    "deepsonar_reaper_lease_orphans_last_success_timestamp_seconds",
  );
  const liveRules = await runStep(
    "global_rules",
    () => (deps.loadGlobalRules ? deps.loadGlobalRules() : globalRules(sql)),
    null,
  );
  // provision 卡死（§8.3）与停滞扫描依赖 global_settings；读取失败时 fail-closed 跳过，
  // 不伪造默认 stallSec，也不阻断已独立完成的执行截止与租约孤儿扫描。
  const provisionStuck = liveRules
    ? await runStep(
      "provision_timeout",
      () => lifecycle.reapProvisionTimeout(liveRules.provisionTimeoutSec),
      [],
      "deepsonar_reaper_provision_timeout_last_success_timestamp_seconds",
    )
    : [];
  // #1181: whole-Job replay remains disabled until atomic Dispatcher admission is proven.
  const stalled = liveRules
    ? await runStep(
      "stalled_execution",
      () => lifecycle.reapStalledExecution(liveRules.stallSec),
      [],
      "deepsonar_reaper_stalled_execution_last_success_timestamp_seconds",
    )
    : [];
  const waitingHumanSec = deps.waitingHumanSec ?? config.timeouts.waitingHumanSec;
  const waitingHumanTimedOut = await runStep(
    "waiting_human_timeout",
    () => lifecycle.reapWaitingHumanTimeout(waitingHumanSec),
    [],
  );

  const items: PostReapWorkItem[] = [
    ...timedOut.map((j) => makePostReapItem(j as Record<string, unknown>, "timeout", "timeout", false)),
    ...provisionStuck.map((j) => makePostReapItem(j as Record<string, unknown>, "failed", "provision_stuck", false)),
    ...orphaned.map((j) => makePostReapItem(j as Record<string, unknown>, "orphan", "orphan", false)),
    ...stalled.map((j) => makePostReapItem(j as Record<string, unknown>, "failed", "stalled", false)),
    ...waitingHumanTimedOut.map((j) => makePostReapItem(j as Record<string, unknown>, "failed", "human_timeout", false)),
  ];
  for (const item of items) recordTerminalMetric(item.reason);

  return {
    timeouts: timedOut.length,
    orphans: orphaned.length,
    provisionStuck: provisionStuck.length,
    stalled: stalled.length,
    humanTimeouts: waitingHumanTimedOut.length,
    items,
    failedSteps,
  };
}

function defaultCompletionRecoveryPumpArgs(recoveryCursor: string | null) {
  return {
    cursor: recoveryCursor,
    wake: triggerCompletionRecovery,
    stop: async (tx: typeof sql, job: Record<string, unknown>, request: { jobId: string; attemptId: string; reason: string; recoveryRef: string }) => {
      // The pump already owns Canvas → Job → current Attempt and revalidates
      // scope/deadline. Reuse lifecycle/effect/token truth in this transaction;
      // pending effects become unknown, never a guessed safe settlement.
      const stopped = await createSqlJobLifecycleApplication(tx).failExecution(request.jobId, request.attemptId, request.reason,
        { reason: request.reason, recovery_ref: request.recoveryRef });
      if (!stopped) return null;
      return { ...job, ...stopped, status: "failed", error: request.reason };
    },
  };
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
  const runStep = createStepRunner(now, failedSteps);

  reaperInFlight = true;
  setGauge("deepsonar_reaper_in_flight", 1);
  try {
    const core = await runCoreLifecycleScan(deps);
    failedSteps.push(...core.failedSteps);

    const runRecoveryPump = deps.pumpCompletionRecoveries ?? pumpCompletionRecoveries;
    const recovery = await runStep(
      "completion_recovery",
      () => runRecoveryPump(defaultCompletionRecoveryPumpArgs(recoveryCursor) as Parameters<typeof pumpCompletionRecoveries>[0]),
      { cursor: recoveryCursor, scanned: 0, woken: 0, failed: 0, stoppedJobs: [] as Record<string, unknown>[] },
    );

    const runPlatformStops = deps.stopPlatformBlockedHubs ?? stopPlatformBlockedHubs;
    const platformStops = await runStep(
      "platform_blocked_hubs",
      () => runPlatformStops({ afterJobId: platformStopCursor }),
      { stoppedJobs: [] as Record<string, unknown>[], nextJobId: platformStopCursor },
    );

    const recoveryItems = recovery.stoppedJobs.map((j) => makePostReapItem(j, "failed", "recovery_stop", false));
    const platformItems = platformStops.stoppedJobs.map((j) => makePostReapItem(j, "failed", "platform_stop", true));
    for (const item of [...recoveryItems, ...platformItems]) recordTerminalMetric(item.reason);

    const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_REAPER_CLEANUP_TIMEOUT_MS;
    const postReapBudgetMs = deps.postReapBudgetMs ?? DEFAULT_REAPER_POST_REAP_BUDGET_MS;
    const destroySandbox = deps.destroySandbox ?? ((sandboxId: string) => runner.destroy({ sandboxId }));
    const cleanupSharedAssets = deps.cleanupSharedAssets
      ?? ((jobId: string) => cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)));
    const convergeTerminalJob = deps.convergeTerminalJob ?? defaultConvergeTerminalJob;

    const postReapDeadline = Number.isFinite(postReapBudgetMs) && postReapBudgetMs > 0
      ? now() + postReapBudgetMs
      : Number.POSITIVE_INFINITY;
    const seenKeys = new Set<string>();
    for (const item of [...core.items, ...recoveryItems, ...platformItems]) {
      if (seenKeys.has(item.key)) continue;
      seenKeys.add(item.key);
      const remainingMs = postReapDeadline - now();
      const skipExternalCleanup = remainingMs <= 0;
      const itemTimeoutMs = skipExternalCleanup ? 0 : Math.min(cleanupTimeoutMs, Math.max(1, remainingMs));
      await processPostReapItem(item, {
        destroySandbox,
        cleanupSharedAssets,
        convergeTerminalJob,
        cleanupTimeoutMs: itemTimeoutMs,
        skipExternalCleanup,
      });
    }

    const releasedLeases = await runStep(
      "orphan_sandbox_leases",
      () => (deps.releaseOrphanSandboxLeases ? deps.releaseOrphanSandboxLeases() : releaseOrphanSandboxLeases()),
      0,
    );
    if (releasedLeases > 0) {
      console.warn(`[reaper] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);
    }

    // 设备租约（#495）的兼底：过期租约 → expired 且设备回 idle；broker 不可达时只记日志，
    // 由 broker 自身租约 TTL 与下一次 reap 继续收敛。
    const expiredDeviceLeases = await runStep(
      "device_leases",
      () => (deps.reapExpiredDeviceLeases ? deps.reapExpiredDeviceLeases() : reapExpiredDeviceLeases()),
      0,
    );
    if (expiredDeviceLeases > 0) {
      console.warn(`[reaper] 回收 ${expiredDeviceLeases} 条过期设备租约`);
    }

    const expiredHumanNodes = await runStep(
      "human_nodes",
      () => (deps.reapExpiredHumanNodes ? deps.reapExpiredHumanNodes() : reapExpiredHumanNodes()),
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

    recordCoreTickOutcome(now, failedSteps);

    return {
      timeouts: core.timeouts,
      orphans: core.orphans,
      provisionStuck: core.provisionStuck,
      stalled: core.stalled,
      humanTimeouts: core.humanTimeouts,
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

export interface StartReaperDependencies extends ReaperDependencies {
  intervalMs?: number;
  recoverKnowledgeCloseouts?: (cursor: string | null) => Promise<{ nextCursor: string | null }>;
  shouldCleanup?: () => boolean;
  cleanupResources?: typeof cleanupManagedResourcesOnce;
}

export function startReaper(deps: StartReaperDependencies = {}) {
  let coreScanRunning = false;
  let postReapRunning = false;
  let recoveryPumpRunning = false;
  let auxiliaryRunning = false;
  let cleanupRunning = false;
  let stopped = false;

  let recoveryCursor: string | null = null;
  let platformStopCursor: string | null = null;
  let knowledgeCloseoutCursor: string | null = null;

  const pendingPostReap = new Map<string, PostReapWorkItem>();
  const completedPostReapKeys = new Set<string>();

  const now = deps.now ?? Date.now;
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_REAPER_CLEANUP_TIMEOUT_MS;
  const postReapBudgetMs = deps.postReapBudgetMs ?? DEFAULT_REAPER_POST_REAP_BUDGET_MS;
  const destroySandbox = deps.destroySandbox ?? ((sandboxId: string) => runner.destroy({ sandboxId }));
  const cleanupSharedAssets = deps.cleanupSharedAssets
    ?? ((jobId: string) => cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)));
  const convergeTerminalJob = deps.convergeTerminalJob ?? defaultConvergeTerminalJob;
  const runRecoveryPump = deps.pumpCompletionRecoveries ?? pumpCompletionRecoveries;
  const runPlatformStops = deps.stopPlatformBlockedHubs ?? stopPlatformBlockedHubs;
  const runKnowledgeCloseouts = deps.recoverKnowledgeCloseouts
    ?? ((cursor: string | null) => recoverTaskKnowledgeCloseouts(sql, cursor));
  const shouldCleanup = deps.shouldCleanup ?? (() => shouldCleanupManagedResources(config.runtime));
  const runCleanup = deps.cleanupResources ?? cleanupManagedResourcesOnce;
  const intervalMs = deps.intervalMs ?? config.timeouts.reaperIntervalSec * 1000;

  const enqueuePostReap = (items: readonly PostReapWorkItem[]) => {
    for (const item of items) {
      if (completedPostReapKeys.has(item.key) || pendingPostReap.has(item.key)) continue;
      pendingPostReap.set(item.key, item);
    }
  };

  const rememberCompletedPostReap = (key: string) => {
    completedPostReapKeys.add(key);
    if (completedPostReapKeys.size > MAX_PROCESSED_POST_REAP_KEYS) {
      const oldest = completedPostReapKeys.values().next().value;
      if (oldest !== undefined) completedPostReapKeys.delete(oldest);
    }
  };

  const kickPostReapDrain = () => {
    if (stopped || postReapRunning || pendingPostReap.size === 0) return;
    postReapRunning = true;
    void (async () => {
      const deadline = Number.isFinite(postReapBudgetMs) && postReapBudgetMs > 0
        ? now() + postReapBudgetMs
        : Number.POSITIVE_INFINITY;
      while (!stopped && pendingPostReap.size > 0) {
        const remainingMs = deadline - now();
        if (remainingMs <= 0) break;
        const first = pendingPostReap.entries().next().value as [string, PostReapWorkItem] | undefined;
        if (!first) break;
        const [key, item] = first;
        pendingPostReap.delete(key);
        rememberCompletedPostReap(key);
        const itemTimeoutMs = Math.min(cleanupTimeoutMs, Math.max(1, remainingMs));
        await processPostReapItem(item, {
          destroySandbox,
          cleanupSharedAssets,
          convergeTerminalJob,
          cleanupTimeoutMs: itemTimeoutMs,
        });
      }
    })()
      .catch((e) => console.error("[reaper] post-reap drain failed:", e))
      .finally(() => {
        postReapRunning = false;
      });
  };

  const timer = setInterval(() => {
    if (stopped) return;

    // 泳道 1（最高优先）：关键生命周期扫描，绝不被前置恢复泵、慢清理队列或知识收口阻断。
    if (coreScanRunning) {
      inc("deepsonar_reaper_skipped_ticks_total");
      console.warn("[reaper] previous core scan still in flight; skipping scheduled core scan");
    } else {
      coreScanRunning = true;
      reaperInFlight = true;
      setGauge("deepsonar_reaper_in_flight", 1);
      void (async () => {
        const core = await runCoreLifecycleScan(deps);
        enqueuePostReap(core.items);
        kickPostReapDrain();
        recordCoreTickOutcome(now, core.failedSteps);
        if (core.timeouts + core.orphans + core.provisionStuck + core.stalled + core.humanTimeouts > 0) {
          console.log("[reaper]", {
            timeouts: core.timeouts,
            orphans: core.orphans,
            provisionStuck: core.provisionStuck,
            stalled: core.stalled,
            humanTimeouts: core.humanTimeouts,
          });
        }
      })()
        .catch((e) => {
          const reason = classifyReaperError(e);
          reaperConsecutiveFailures += 1;
          setGauge("deepsonar_reaper_consecutive_failures", reaperConsecutiveFailures);
          inc("deepsonar_reaper_step_failures_total", { step: "tick", reason });
          inc("deepsonar_reaper_ticks_total", { result: "error" });
          console.error(`[reaper] core scan failed (reason=${reason}):`, e);
        })
        .finally(() => {
          coreScanRunning = false;
          reaperInFlight = false;
          setGauge("deepsonar_reaper_in_flight", 0);
        });
    }

    // 泳道 2：有界总时限的后置清理与画布收口队列（跨 tick 分批推进，不阻塞核心扫描）。
    kickPostReapDrain();

    // 泳道 3：完成恢复泵（独立守卫；挂起时不重入自身，也不阻断泳道 1 的截止/租约/停摆扫描）。
    if (!recoveryPumpRunning) {
      recoveryPumpRunning = true;
      void (async () => {
        const recovery = await runRecoveryPump(defaultCompletionRecoveryPumpArgs(recoveryCursor) as Parameters<typeof pumpCompletionRecoveries>[0]);
        recoveryCursor = recovery.cursor;
        const recoveryItems = recovery.stoppedJobs.map((j) => makePostReapItem(j, "failed", "recovery_stop", false));
        for (const item of recoveryItems) recordTerminalMetric(item.reason);
        enqueuePostReap(recoveryItems);
        kickPostReapDrain();
      })()
        .catch((e) => {
          const reason = classifyReaperError(e);
          reaperLastFailure = { step: "completion_recovery", reason, atMs: now() };
          inc("deepsonar_reaper_step_failures_total", { step: "completion_recovery", reason });
          console.error(`[reaper] step=completion_recovery reason=${reason}:`, e instanceof Error ? e.message : e);
        })
        .finally(() => {
          recoveryPumpRunning = false;
        });
    }

    // 泳道 4：平台阻断 Hub、租约/设备/human 节点巡检、原生摘要恢复与任务知识收口（独立守卫）。
    if (!auxiliaryRunning) {
      auxiliaryRunning = true;
      void (async () => {
        const auxFailures: ReaperStepFailure[] = [];
        const runAux = createStepRunner(now, auxFailures);
        const platformStops = await runAux(
          "platform_blocked_hubs",
          () => runPlatformStops({ afterJobId: platformStopCursor }),
          { stoppedJobs: [] as Record<string, unknown>[], nextJobId: platformStopCursor },
        );
        platformStopCursor = platformStops.nextJobId;
        const platformItems = platformStops.stoppedJobs.map((j) => makePostReapItem(j, "failed", "platform_stop", true));
        for (const item of platformItems) recordTerminalMetric(item.reason);
        enqueuePostReap(platformItems);
        kickPostReapDrain();

        const releasedLeases = await runAux(
          "orphan_sandbox_leases",
          () => (deps.releaseOrphanSandboxLeases ? deps.releaseOrphanSandboxLeases() : releaseOrphanSandboxLeases()),
          0,
        );
        if (releasedLeases > 0) console.warn(`[reaper] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);

        const expiredDeviceLeases = await runAux(
          "device_leases",
          () => (deps.reapExpiredDeviceLeases ? deps.reapExpiredDeviceLeases() : reapExpiredDeviceLeases()),
          0,
        );
        if (expiredDeviceLeases > 0) console.warn(`[reaper] 回收 ${expiredDeviceLeases} 条过期设备租约`);

        const expiredHumanNodes = await runAux(
          "human_nodes",
          () => (deps.reapExpiredHumanNodes ? deps.reapExpiredHumanNodes() : reapExpiredHumanNodes()),
          0,
        );
        if (expiredHumanNodes > 0) console.warn(`[reaper] 收口 ${expiredHumanNodes} 个 dangling human 节点`);

        if ((deps.agentMode ?? config.runtime.agentMode) === "real") {
          await runAux(
            "native_status_recovery",
            () => (deps.recoverNativeStatusSummaries ? deps.recoverNativeStatusSummaries() : recoverNativeStatusSummaries(sql)),
            undefined,
          );
        }

        const closeout = await runAux(
          "knowledge_closeout",
          () => runKnowledgeCloseouts(knowledgeCloseoutCursor),
          { nextCursor: knowledgeCloseoutCursor },
        );
        knowledgeCloseoutCursor = closeout.nextCursor;
      })()
        .finally(() => {
          auxiliaryRunning = false;
        });
    }

    // 泳道 5：容器/卷期望状态清理（独立并发守卫）。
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
  }, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
