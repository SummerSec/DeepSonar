import { config } from "./config.js";
import { globalRules } from "./core.js";
import { sql } from "./db.js";
import { asSqlExecutor } from "./db-types.js";
import { inc, setGauge } from "./metrics.js";
import { runner, sharedAssetsVolumeManager } from "./runtime.js";
import {
  createSqlJobLifecycleApplication,
  listPendingTerminalCloseouts,
  recordCompletedTerminalCloseout,
  recordPendingTerminalCloseout,
  recordTerminalCleanupDone,
  type PendingTerminalCloseoutRecord,
  type ReaperCloseoutReason,
  type ReaperCloseoutTerminalStatus,
} from "./domains/job-lifecycle/index.js";
import {
  advanceCanvasAfterTerminalJob,
  advancePlanTaskAfterTerminalJob,
  lockCanvasForConvergence,
  recoverVerifyJobTerminal,
} from "./core.js";
import { finalizeReportJob } from "./report.js";
import { cleanupManagedResourcesOnce, shouldCleanupManagedResources } from "./resource-cleanup.js";
import { destroyObservedRuntime } from "./runtime-process-cleanup.js";
import { releaseOrphanSandboxLeases } from "./domains/worker-nodes/registry.js";
import { reapExpiredDeviceLeases } from "./domains/device/index.js";
import { expireDanglingHumanNodes, reapExpiredHumanNodes } from "./domains/canvas/human-node-expire.js";
import { recoverTaskKnowledgeCloseouts } from "./domains/canvas/task-knowledge-closeout.js";
import { cleanupSharedAssetsForJob } from "./shared-asset-lifecycle.js";
import { pumpCompletionRecoveries } from "./domains/job-attempt/recovery.js";
import { triggerCompletionRecovery } from "./core.js";
import { stopPlatformBlockedHubs } from "./domains/job-lifecycle/hub-platform-stop.js";
import { recoverNativeStatusSummaries } from "./domains/job-lifecycle/native-status-recovery.js";
import { onGoalDispatcherJobTerminal } from "./domains/project-goal-autopilot/index.js";
import {
  listActiveDrainingTrafficAuditAttemptIds,
  revokeTrafficAuditIngestToken,
} from "./domains/traffic-audit/ingest-auth.js";
import { reconcileTerminatedTrafficCaptureSessions } from "./domains/traffic-audit/store.js";

/** 周期 Reaper 补结残留流量采集会话前的宽限期（秒），避开刚结束任务的正向排空窗口。 */
export const REAPER_TRAFFIC_SESSION_GRACE_SEC = 90;

/**
 * Reaper（§3.3 兜底）：调度器唯一可信的终局判定者
 * - 超时：started_at + timeout_sec 到期 → timeout
 * - 孤儿：lease 过期 → orphan（沙箱可能已死/调度器崩溃后恢复）
 * - waiting_human：人工答复到期只登记 overdue，保留答复入口
 * - dangling human 投影：无类型/无目标/无处理入口的 open 节点 → expired
 *
 * #1508：
 * - 每项核心扫描（执行截止、租约孤儿、规则读取、provision 超时、语义停摆、人工等待超时）拥有独立并发守卫，
 *   任一阶段或辅助工作挂起均不阻断其余扫描，且绝不借 Promise.race 重入挂起中的旧事务。
 * - 终态画布/计划/报告收尾与终态事务同事务落盘待收尾凭证，仅在收尾成功后标记完成，重启或首次事务失败均可幂等续跑。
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
  | "post_reap_closeout"
  | "orphan_sandbox_leases"
  | "stale_traffic_sessions"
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
  void work.catch(() => { /* best-effort: avoid unhandledRejection if work settles after timeout; pre-timeout rejections propagate via Promise.race */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type ReaperTerminalStatus = ReaperCloseoutTerminalStatus;
type ReaperTerminalReason = ReaperCloseoutReason;

export interface PostReapWorkItem {
  key: string;
  job: Record<string, unknown>;
  terminalStatus: ReaperTerminalStatus;
  reason: ReaperTerminalReason;
  isPlatformStop: boolean;
  cleanupDone?: boolean;
}

export interface ReaperDependencies {
  pumpCompletionRecoveries?: typeof pumpCompletionRecoveries;
  createLifecycle?: typeof createSqlJobLifecycleApplication;
  loadGlobalRules?: () => Promise<Pick<Awaited<ReturnType<typeof globalRules>>, "provisionTimeoutSec" | "stallSec">>;
  stopPlatformBlockedHubs?: typeof stopPlatformBlockedHubs;
  listPendingCloseouts?: () => Promise<PendingTerminalCloseoutRecord[]>;
  markCloseoutCompleted?: (record: PendingTerminalCloseoutRecord) => Promise<void>;
  destroySandbox?: (sandboxId: string) => Promise<void>;
  cleanupSharedAssets?: (jobId: string) => Promise<unknown>;
  convergeTerminalJob?: (
    job: Record<string, unknown>,
    terminalStatus: ReaperTerminalStatus,
    isPlatformStop: boolean,
    reason?: ReaperTerminalReason,
  ) => Promise<void>;
  releaseOrphanSandboxLeases?: typeof releaseOrphanSandboxLeases;
  reconcileTerminatedTrafficSessions?: (opts: {
    reason: "reaper";
    jobIds?: readonly string[];
    minTerminatedAgeSec?: number;
    excludeAttemptIds?: readonly string[];
  }) => Promise<number>;
  reapExpiredDeviceLeases?: typeof reapExpiredDeviceLeases;
  reapExpiredHumanNodes?: typeof reapExpiredHumanNodes;
  recoverNativeStatusSummaries?: () => Promise<void>;
  agentMode?: string;
  waitingHumanSec?: number;
  cleanupTimeoutMs?: number;
  postReapBudgetMs?: number;
  now?: () => number;
}

function toCloseoutRecord(item: PostReapWorkItem): PendingTerminalCloseoutRecord {
  return {
    jobId: String(item.job.id),
    terminalStatus: item.terminalStatus,
    terminalAt: String(item.job.terminal_at ?? ""),
    reason: item.reason,
    isPlatformStop: item.isPlatformStop,
    sandboxId: item.job.sandbox_id ? String(item.job.sandbox_id) : null,
  };
}

function fromCloseoutRecord(record: PendingTerminalCloseoutRecord): PostReapWorkItem {
  return {
    key: `${record.jobId}:${record.terminalStatus}:${record.terminalAt}`,
    job: {
      id: record.jobId,
      sandbox_id: record.sandboxId,
      terminal_at: record.terminalAt,
    },
    terminalStatus: record.terminalStatus,
    reason: record.reason,
    isPlatformStop: record.isPlatformStop,
    cleanupDone: record.cleanupDone,
  };
}

/**
 * 数据库侧幂等终态收尾：推进画布、计划与报告状态，并在收尾成功后落盘 completed 凭证。
 * 事务或 verify 恢复失败时向上抛出，不提前标记完成，确保后续 tick 或重启后可重建并收口。
 */
export async function defaultConvergeTerminalJob(
  j: Record<string, unknown>,
  terminalStatus: ReaperTerminalStatus,
  isPlatformStop: boolean,
  reason: ReaperTerminalReason = "timeout",
): Promise<void> {
  const jobId = String(j.id);
  const terminalAt = String(j.terminal_at ?? "");
  const closeoutRecord: PendingTerminalCloseoutRecord = {
    jobId,
    terminalStatus,
    terminalAt,
    reason,
    isPlatformStop,
    sandboxId: j.sandbox_id ? String(j.sandbox_id) : null,
  };
  const [meta] = await sql<{
    id: string;
    type: string;
    error: string | null;
    canvas_id: string | null;
    project_id: string | null;
    priority: number | null;
    followup_depth: number | null;
    payload_json: unknown;
    agent_snapshot_json: unknown;
  }[]>`SELECT type, error, canvas_id, project_id, priority, followup_depth, payload_json, agent_snapshot_json, id FROM jobs WHERE id = ${jobId}`;

  const converged = await sql.begin(async (txRaw) => {
    const tx = asSqlExecutor(txRaw);
    await lockCanvasForConvergence(tx, meta?.canvas_id ?? null);
    const [current] = await tx`SELECT id,payload_json->'reaper_terminal_closeout'->>'status' AS closeout
      FROM jobs WHERE id=${jobId} AND status=${terminalStatus}
      AND EXTRACT(EPOCH FROM finished_at)::text=${terminalAt} AND canvas_id IS NOT DISTINCT FROM ${meta?.canvas_id ?? null} FOR UPDATE`;
    if (current?.closeout === "completed") return false;
    if (!current) {
      await recordCompletedTerminalCloseout(tx, closeoutRecord);
      return false;
    }
    await tx`
      UPDATE canvas_nodes SET status = 'failed', updated_at = now()
      WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
        AND status NOT IN ('succeeded', 'cancelled')`;
    if (!isPlatformStop) await advancePlanTaskAfterTerminalJob(tx, jobId);
    if (!isPlatformStop && meta?.canvas_id) await expireDanglingHumanNodes(tx, meta.canvas_id);
    if (meta?.type === "goal_dispatcher") {
      await onGoalDispatcherJobTerminal(
        tx,
        { id: meta.id, project_id: meta.project_id, payload_json: meta.payload_json },
        terminalStatus,
        (meta.error as string | null) ?? reason,
      );
    } else if (meta?.type === "report") {
      await finalizeReportJob(tx, jobId, {
        failed: true,
        error: (meta.error as string) ?? "reaper",
      });
    } else if (!isPlatformStop && meta?.canvas_id && meta.type !== "report") {
      let authStopped = false;
      if (meta.type !== "verify_finding" && meta.project_id) {
        const { triggerIndependentVerificationAfterCreatorExit } = await import("./verify-independent-trigger.js");
        const trig = await triggerIndependentVerificationAfterCreatorExit(tx as unknown as Parameters<typeof triggerIndependentVerificationAfterCreatorExit>[0], {
          job: {
            id: meta.id,
            project_id: meta.project_id,
            canvas_id: meta.canvas_id,
            type: meta.type,
            priority: meta.priority ?? 0,
            followup_depth: meta.followup_depth ?? 0,
            payload_json: meta.payload_json,
            agent_snapshot_json: meta.agent_snapshot_json,
          },
          terminalStatus,
          isPlatformStop,
        });
        authStopped = trig.auth_stopped;
      }
      if (!authStopped) {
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
    }
    if (meta?.type !== "verify_finding") {
      await recordCompletedTerminalCloseout(tx, closeoutRecord);
    }
    return true;
  });

  if (converged && meta?.type === "verify_finding") {
    await recoverVerifyJobTerminal(jobId, terminalStatus, (meta.error as string) ?? null);
    await recordCompletedTerminalCloseout(sql, closeoutRecord);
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
  else if (reason === "human_timeout") inc("deepsonar_jobs_failed_total", { reason: "human_timeout" });
  else inc("deepsonar_jobs_failed_total", { reason });
}

function recordStepFailure(now: () => number, step: ReaperStepName, error: unknown, failedSteps?: ReaperStepFailure[]): void {
  const reason = classifyReaperError(error);
  failedSteps?.push({ step, reason });
  reaperLastFailure = { step, reason, atMs: now() };
  inc("deepsonar_reaper_step_failures_total", { step, reason });
  console.error(`[reaper] step=${step} reason=${reason}:`, error instanceof Error ? error.message : error);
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
      recordStepFailure(now, step, error, failedSteps);
      return fallback;
    }
  };
}

async function closeTerminatedTrafficSessionsForReaper(opts: {
  jobIds?: readonly string[];
  minTerminatedAgeSec?: number;
  excludeAttemptIds?: readonly string[];
} = {}): Promise<number> {
  const closed = await reconcileTerminatedTrafficCaptureSessions(sql, {
    reason: "reaper",
    ...(opts.jobIds ? { jobIds: opts.jobIds } : {}),
    ...(opts.minTerminatedAgeSec !== undefined ? { minTerminatedAgeSec: opts.minTerminatedAgeSec } : {}),
    ...(opts.excludeAttemptIds !== undefined ? { excludeAttemptIds: opts.excludeAttemptIds } : {}),
  });
  for (const session of closed) {
    revokeTrafficAuditIngestToken(session.attempt_id);
  }
  return closed.length;
}

// 回收凭证可能与 Dispatcher 或宿主对账同时到达。已观测的执行共用精确归属校验和销毁结果。
async function destroyReapedSandbox(sandboxId: string, jobId: string): Promise<void> {
  const [owner] = await sql`SELECT a.id AS attempt_id, EXISTS (
      SELECT 1 FROM job_attempt_effects e WHERE e.attempt_id=a.id AND e.effect_kind='agent_run'
        AND jsonb_array_length(COALESCE(e.intent_json->'host_process_audits','[]'::jsonb))>0) AS observed
    FROM jobs j LEFT JOIN job_attempts a ON a.job_id=j.id
    WHERE j.id=${jobId} AND j.sandbox_id=${sandboxId} AND j.status IN ('timeout','orphan','failed')
    ORDER BY a.attempt_no DESC LIMIT 1`;
  if (!owner) return;
  if (owner.observed) {
    const confirmed = await destroyObservedRuntime(sql, runner, { jobId, attemptId: owner.attempt_id, sandboxId });
    if (!confirmed) throw new Error("沙箱销毁未确认");
  } else {
    await runner.destroy({ sandboxId });
  }
}

async function processPostReapItem(
  item: PostReapWorkItem,
  deps: {
    destroySandbox: (sandboxId: string, jobId: string) => Promise<void>;
    cleanupSharedAssets: (jobId: string) => Promise<unknown>;
    reconcileTrafficSessions?: (opts: {
      reason: "reaper";
      jobIds?: readonly string[];
      minTerminatedAgeSec?: number;
      excludeAttemptIds?: readonly string[];
    }) => Promise<number>;
    convergeTerminalJob: (
      job: Record<string, unknown>,
      terminalStatus: ReaperTerminalStatus,
      isPlatformStop: boolean,
      reason?: ReaperTerminalReason,
    ) => Promise<void>;
    markCloseoutCompleted?: (record: PendingTerminalCloseoutRecord) => Promise<void>;
    cleanupTimeoutMs: number;
    skipExternalCleanup?: boolean;
    persistCleanup: boolean;
    now: () => number;
    failedSteps?: ReaperStepFailure[];
  },
): Promise<boolean> {
  const jobId = String(item.job.id);
  const sandboxId = item.job.sandbox_id as string | null | undefined;
  if (!deps.skipExternalCleanup && !item.cleanupDone) {
    let cleaned = true;
    if (sandboxId) {
      await withReaperTimeout(deps.destroySandbox(sandboxId, jobId), deps.cleanupTimeoutMs, `sandbox destroy ${sandboxId}`).catch((e) => {
        cleaned = false;
        inc("deepsonar_sandbox_cleanup_failed_total");
        console.error(`[reaper] 沙箱回收失败 ${sandboxId}:`, e);
      });
    }
    await withReaperTimeout(deps.cleanupSharedAssets(jobId), deps.cleanupTimeoutMs, `shared assets cleanup ${jobId}`).catch((e) => {
      cleaned = false;
      inc("deepsonar_shared_assets_cleanup_failed_total");
      console.error(`[reaper] 共享资产卷回收失败 ${jobId}:`, e);
    });
    if (cleaned) {
      item.cleanupDone = true;
      if (deps.persistCleanup) {
        try { await recordTerminalCleanupDone(sql, toCloseoutRecord(item)); }
        catch (error) {
          recordStepFailure(deps.now, "post_reap_closeout", error, deps.failedSteps);
          return false;
        }
      }
    }
  }
  if (deps.reconcileTrafficSessions) {
    await deps.reconcileTrafficSessions({ reason: "reaper", jobIds: [jobId] }).catch((e) => {
      recordStepFailure(deps.now, "stale_traffic_sessions", e, deps.failedSteps);
    });
  }
  try {
    await deps.convergeTerminalJob(item.job, item.terminalStatus, item.isPlatformStop, item.reason);
    if (deps.markCloseoutCompleted) {
      await deps.markCloseoutCompleted(toCloseoutRecord(item));
    }
    return true;
  } catch (error) {
    recordStepFailure(deps.now, "post_reap_closeout", error, deps.failedSteps);
    return false;
  }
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
  const waitingHumanTimedOut = await runStep(
    "waiting_human_timeout",
    () => (deps.waitingHumanSec !== undefined
      ? lifecycle.reapWaitingHumanTimeout(deps.waitingHumanSec)
      : lifecycle.reapWaitingHumanTimeout(config.timeouts.waitingHumanSec)),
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
      const stopped = await createSqlJobLifecycleApplication(tx).failExecution(
        request.jobId,
        request.attemptId,
        request.reason,
        { reason: request.reason, recovery_ref: request.recoveryRef },
        { allowWaitingHuman: job.status === "waiting_human" },
      );
      if (!stopped) return null;
      await recordPendingTerminalCloseout(tx, {
        jobId: request.jobId,
        terminalStatus: "failed",
        terminalAt: String(stopped.terminal_at ?? ""),
        reason: "recovery_stop",
        isPlatformStop: false,
        sandboxId: job.sandbox_id ? String(job.sandbox_id) : null,
      });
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
    // 先跑受治理 completion_recovery，再跑常规核心超时扫描，保留 platform_recovery_deadline 优先级。
    const runRecoveryPump = deps.pumpCompletionRecoveries ?? pumpCompletionRecoveries;
    const recovery = await runStep(
      "completion_recovery",
      () => runRecoveryPump(defaultCompletionRecoveryPumpArgs(recoveryCursor) as Parameters<typeof pumpCompletionRecoveries>[0]),
      { cursor: recoveryCursor, scanned: 0, woken: 0, failed: 0, stoppedJobs: [] as Record<string, unknown>[] },
    );

    const core = await runCoreLifecycleScan(deps);
    failedSteps.push(...core.failedSteps);

    const runPlatformStops = deps.stopPlatformBlockedHubs ?? stopPlatformBlockedHubs;
    const platformStops = await runStep(
      "platform_blocked_hubs",
      () => runPlatformStops({ afterJobId: platformStopCursor }),
      { stoppedJobs: [] as Record<string, unknown>[], nextJobId: platformStopCursor },
    );

    const recoveryItems = recovery.stoppedJobs.map((j) => makePostReapItem(j, "failed", "recovery_stop", false));
    const platformItems = platformStops.stoppedJobs.map((j) => makePostReapItem(j, "failed", "platform_stop", true));
    for (const item of [...recoveryItems, ...platformItems]) recordTerminalMetric(item.reason);

    const persistedCloseouts = await runStep(
      "post_reap_closeout",
      () => (deps.listPendingCloseouts ? deps.listPendingCloseouts() : listPendingTerminalCloseouts(sql)),
      [] as PendingTerminalCloseoutRecord[],
    );
    const persistedItems = persistedCloseouts.map(fromCloseoutRecord);

    const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_REAPER_CLEANUP_TIMEOUT_MS;
    const postReapBudgetMs = deps.postReapBudgetMs ?? DEFAULT_REAPER_POST_REAP_BUDGET_MS;
    const destroySandbox = deps.destroySandbox ?? destroyReapedSandbox;
    const cleanupSharedAssets = deps.cleanupSharedAssets
      ?? ((jobId: string) => cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)));
    const reconcileTrafficSessions = deps.reconcileTerminatedTrafficSessions
      ?? ((opts: {
        reason: "reaper";
        jobIds?: readonly string[];
        minTerminatedAgeSec?: number;
        excludeAttemptIds?: readonly string[];
      }) => closeTerminatedTrafficSessionsForReaper(opts));
    const convergeTerminalJob = deps.convergeTerminalJob ?? defaultConvergeTerminalJob;

    const postReapDeadline = Number.isFinite(postReapBudgetMs) && postReapBudgetMs > 0
      ? now() + postReapBudgetMs
      : Number.POSITIVE_INFINITY;
    const seenKeys = new Set<string>();
    for (const item of [...core.items, ...recoveryItems, ...platformItems, ...persistedItems]) {
      if (seenKeys.has(item.key)) continue;
      seenKeys.add(item.key);
      const remainingMs = postReapDeadline - now();
      const skipExternalCleanup = remainingMs <= 0;
      const itemTimeoutMs = skipExternalCleanup ? 0 : Math.min(cleanupTimeoutMs, Math.max(1, remainingMs));
      await processPostReapItem(item, {
        destroySandbox,
        cleanupSharedAssets,
        reconcileTrafficSessions,
        convergeTerminalJob,
        markCloseoutCompleted: deps.markCloseoutCompleted,
        cleanupTimeoutMs: itemTimeoutMs,
        skipExternalCleanup,
        persistCleanup: !deps.listPendingCloseouts,
        now,
        failedSteps,
      });
    }

    const releasedLeases = await runStep(
      "orphan_sandbox_leases",
      () => (deps.releaseOrphanSandboxLeases ? deps.releaseOrphanSandboxLeases() : releaseOrphanSandboxLeases()),
      0,
    );
    if (releasedLeases > 0) console.warn(`[reaper] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);

    const closedTrafficSessions = await runStep(
      "stale_traffic_sessions",
      () => {
        const excludeAttemptIds = listActiveDrainingTrafficAuditAttemptIds();
        return reconcileTrafficSessions({
          reason: "reaper",
          minTerminatedAgeSec: REAPER_TRAFFIC_SESSION_GRACE_SEC,
          ...(excludeAttemptIds.length > 0 ? { excludeAttemptIds } : {}),
        });
      },
      0,
    );
    if (closedTrafficSessions > 0) console.warn(`[reaper] 补结 ${closedTrafficSessions} 个已终止任务的残留流量采集会话`);

    const expiredDeviceLeases = await runStep(
      "device_leases",
      () => (deps.reapExpiredDeviceLeases ? deps.reapExpiredDeviceLeases() : reapExpiredDeviceLeases()),
      0,
    );
    if (expiredDeviceLeases > 0) console.warn(`[reaper] 回收 ${expiredDeviceLeases} 条过期设备租约`);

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
    if (expiredHumanNodes > 0) console.warn(`[reaper] 收口 ${expiredHumanNodes} 个 dangling human 节点`);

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
  // 每个核心扫描阶段、规则读取、后置收尾、恢复泵、辅助巡检与资源清理各自持独立守卫，
  // 任一阶段挂起绝不阻断其余阶段，且绝不重入未结束的旧事务。
  let executionTimeoutRunning = false;
  let leaseOrphansRunning = false;
  let globalRulesRunning = false;
  let provisionTimeoutRunning = false;
  let stalledExecutionRunning = false;
  let waitingHumanRunning = false;
  let postReapRunning = false;
  let recoveryPumpRunning = false;
  let auxiliaryRunning = false;
  let cleanupRunning = false;
  let activeCoreLanes = 0;
  let stopped = false;

  let recoveryCursor: string | null = null;
  let platformStopCursor: string | null = null;
  let knowledgeCloseoutCursor: string | null = null;

  const pendingPostReap = new Map<string, PostReapWorkItem>();
  const inFlightPostReapKeys = new Set<string>();
  const completedPostReapKeys = new Set<string>();

  const now = deps.now ?? Date.now;
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_REAPER_CLEANUP_TIMEOUT_MS;
  const postReapBudgetMs = deps.postReapBudgetMs ?? DEFAULT_REAPER_POST_REAP_BUDGET_MS;
  const destroySandbox = deps.destroySandbox ?? destroyReapedSandbox;
  const cleanupSharedAssets = deps.cleanupSharedAssets
    ?? ((jobId: string) => cleanupSharedAssetsForJob({ jobId }, (assertCurrent) => sharedAssetsVolumeManager.removeForJob(jobId, undefined, assertCurrent)));
  const reconcileTrafficSessions = deps.reconcileTerminatedTrafficSessions
    ?? ((opts: {
      reason: "reaper";
      jobIds?: readonly string[];
      minTerminatedAgeSec?: number;
      excludeAttemptIds?: readonly string[];
    }) => closeTerminatedTrafficSessionsForReaper(opts));
  const convergeTerminalJob = deps.convergeTerminalJob ?? defaultConvergeTerminalJob;
  const listCloseouts = deps.listPendingCloseouts ?? (() => listPendingTerminalCloseouts(sql));
  const runRecoveryPump = deps.pumpCompletionRecoveries ?? pumpCompletionRecoveries;
  const runPlatformStops = deps.stopPlatformBlockedHubs ?? stopPlatformBlockedHubs;
  const runKnowledgeCloseouts = deps.recoverKnowledgeCloseouts
    ?? ((cursor: string | null) => recoverTaskKnowledgeCloseouts(sql, cursor));
  const shouldCleanup = deps.shouldCleanup ?? (() => shouldCleanupManagedResources(config.runtime));
  const runCleanup = deps.cleanupResources ?? cleanupManagedResourcesOnce;
  const intervalMs = deps.intervalMs ?? config.timeouts.reaperIntervalSec * 1000;

  const enterCoreLane = () => {
    activeCoreLanes += 1;
    reaperInFlight = true;
    setGauge("deepsonar_reaper_in_flight", 1);
  };
  const leaveCoreLane = () => {
    activeCoreLanes = Math.max(0, activeCoreLanes - 1);
    reaperInFlight = activeCoreLanes > 0;
    setGauge("deepsonar_reaper_in_flight", reaperInFlight ? 1 : 0);
  };

  const enqueuePostReap = (items: readonly PostReapWorkItem[]) => {
    for (const item of items) {
      if (completedPostReapKeys.has(item.key) || inFlightPostReapKeys.has(item.key) || pendingPostReap.has(item.key)) continue;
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

  const kickPostReapDrain = (reloadPersisted = false) => {
    if (stopped || postReapRunning) return;
    if (!reloadPersisted && pendingPostReap.size === 0) return;
    postReapRunning = true;
    void (async () => {
      if (reloadPersisted) {
        try {
          const persisted = await listCloseouts();
          enqueuePostReap(persisted.map(fromCloseoutRecord));
        } catch (error) {
          recordStepFailure(now, "post_reap_closeout", error);
        }
      }
      const deadline = Number.isFinite(postReapBudgetMs) && postReapBudgetMs > 0
        ? now() + postReapBudgetMs
        : Number.POSITIVE_INFINITY;
      const failedThisPass = new Set<string>();
      while (!stopped && pendingPostReap.size > 0) {
        const remainingMs = deadline - now();
        if (remainingMs <= 0) break;
        const nextEntry = [...pendingPostReap.entries()].find(([key]) => !failedThisPass.has(key));
        if (!nextEntry) break;
        const [key, item] = nextEntry;
        pendingPostReap.delete(key);
        inFlightPostReapKeys.add(key);
        const itemTimeoutMs = Math.min(cleanupTimeoutMs, Math.max(1, remainingMs));
        let ok = false;
        try {
          ok = await processPostReapItem(item, {
            destroySandbox,
            cleanupSharedAssets,
            reconcileTrafficSessions,
            convergeTerminalJob,
            markCloseoutCompleted: deps.markCloseoutCompleted,
            persistCleanup: !deps.listPendingCloseouts,
            cleanupTimeoutMs: itemTimeoutMs,
            now,
          });
        } finally {
          inFlightPostReapKeys.delete(key);
        }
        if (ok) {
          rememberCompletedPostReap(key);
        } else {
          // 首次收尾事务失败时保留条目等待下个 tick 重试，绝不提前丢弃或标记完成。
          failedThisPass.add(key);
          pendingPostReap.set(key, item);
        }
      }
    })()
      .catch((e) => recordStepFailure(now, "post_reap_closeout", e))
      .finally(() => {
        postReapRunning = false;
      });
  };

  const launchCoreScanLane = (
    step: ReaperStepName,
    successGauge: string | undefined,
    terminalStatus: ReaperTerminalStatus,
    reason: ReaperTerminalReason,
    work: () => Promise<Record<string, unknown>[]>,
    onDone: () => void,
  ) => {
    enterCoreLane();
    void (async () => {
      try {
        const rows = await work();
        const nowSec = Math.floor(now() / 1000);
        if (successGauge) setGauge(successGauge, nowSec);
        reaperLastTickAtMs = now();
        reaperLastSuccessAtMs = reaperLastTickAtMs;
        setGauge("deepsonar_reaper_last_tick_timestamp_seconds", nowSec);
        setGauge("deepsonar_reaper_last_success_timestamp_seconds", nowSec);
        const items = rows.map((row) => makePostReapItem(row, terminalStatus, reason, false));
        for (const item of items) recordTerminalMetric(item.reason);
        enqueuePostReap(items);
        if (items.length > 0) kickPostReapDrain(false);
      } catch (error) {
        recordStepFailure(now, step, error);
      } finally {
        leaveCoreLane();
        onDone();
      }
    })();
  };

  const timer = setInterval(() => {
    if (stopped) return;
    const lifecycle = deps.createLifecycle ? deps.createLifecycle() : createSqlJobLifecycleApplication();

    // 独立核心泳道 1a：执行截止扫描
    if (executionTimeoutRunning) {
      inc("deepsonar_reaper_skipped_ticks_total");
    } else {
      executionTimeoutRunning = true;
      launchCoreScanLane(
        "execution_timeout",
        "deepsonar_reaper_execution_timeout_last_success_timestamp_seconds",
        "timeout",
        "timeout",
        () => lifecycle.reapExecutionTimeout(),
        () => { executionTimeoutRunning = false; },
      );
    }

    // 保留独立扫描，避免超时扫描阻塞其他租约；SQL 排除已到执行截止的任务，超时优先。
    if (leaseOrphansRunning) {
      inc("deepsonar_reaper_skipped_ticks_total");
    } else {
      leaseOrphansRunning = true;
      launchCoreScanLane(
        "lease_orphans",
        "deepsonar_reaper_lease_orphans_last_success_timestamp_seconds",
        "orphan",
        "orphan",
        () => lifecycle.reapLeaseOrphans(),
        () => { leaseOrphansRunning = false; },
      );
    }

    // 独立核心泳道 1c：waiting_human 超期标记
    if (!waitingHumanRunning) {
      waitingHumanRunning = true;
      launchCoreScanLane(
        "waiting_human_timeout",
        undefined,
        "failed",
        "human_timeout",
        () => (deps.waitingHumanSec !== undefined
          ? lifecycle.reapWaitingHumanTimeout(deps.waitingHumanSec)
          : lifecycle.reapWaitingHumanTimeout(config.timeouts.waitingHumanSec)),
        () => { waitingHumanRunning = false; },
      );
    }

    // 独立核心泳道 1d：规则读取 + 规则依赖扫描（provision_timeout / stalled_execution 各自独立守卫）
    if (!globalRulesRunning) {
      globalRulesRunning = true;
      void (async () => {
        try {
          const liveRules = await (deps.loadGlobalRules ? deps.loadGlobalRules() : globalRules(sql));
          if (stopped) return;
          if (!provisionTimeoutRunning) {
            provisionTimeoutRunning = true;
            launchCoreScanLane(
              "provision_timeout",
              "deepsonar_reaper_provision_timeout_last_success_timestamp_seconds",
              "failed",
              "provision_stuck",
              () => lifecycle.reapProvisionTimeout(liveRules.provisionTimeoutSec),
              () => { provisionTimeoutRunning = false; },
            );
          }
          if (!stalledExecutionRunning) {
            stalledExecutionRunning = true;
            launchCoreScanLane(
              "stalled_execution",
              "deepsonar_reaper_stalled_execution_last_success_timestamp_seconds",
              "failed",
              "stalled",
              () => lifecycle.reapStalledExecution(liveRules.stallSec),
              () => { stalledExecutionRunning = false; },
            );
          }
        } catch (error) {
          recordStepFailure(now, "global_rules", error);
        } finally {
          globalRulesRunning = false;
        }
      })();
    }

    // 泳道 2：持久后置收尾队列（每 tick 从 DB 补扫未完成收尾凭证，重启不丢、失败自动重试）
    kickPostReapDrain(true);

    // 泳道 3：完成恢复泵（独立守卫；挂起时不重入自身，也不阻断任何核心扫描）
    if (!recoveryPumpRunning) {
      recoveryPumpRunning = true;
      void (async () => {
        try {
          const recovery = await runRecoveryPump(defaultCompletionRecoveryPumpArgs(recoveryCursor) as Parameters<typeof pumpCompletionRecoveries>[0]);
          recoveryCursor = recovery.cursor;
          const recoveryItems = recovery.stoppedJobs.map((j) => makePostReapItem(j, "failed", "recovery_stop", false));
          for (const item of recoveryItems) recordTerminalMetric(item.reason);
          enqueuePostReap(recoveryItems);
          if (recoveryItems.length > 0) kickPostReapDrain(false);
        } catch (error) {
          recordStepFailure(now, "completion_recovery", error);
        } finally {
          recoveryPumpRunning = false;
        }
      })();
    }

    // 泳道 4：平台阻断 Hub、租约/设备/human 节点巡检、原生摘要恢复与任务知识收口（独立守卫）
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
        if (platformItems.length > 0) kickPostReapDrain(false);

        const releasedLeases = await runAux(
          "orphan_sandbox_leases",
          () => (deps.releaseOrphanSandboxLeases ? deps.releaseOrphanSandboxLeases() : releaseOrphanSandboxLeases()),
          0,
        );
        if (releasedLeases > 0) console.warn(`[reaper] 回收 ${releasedLeases} 条终态/缺失 Job 的沙箱租约`);

        const closedTrafficSessions = await runAux(
          "stale_traffic_sessions",
          () => {
            const excludeAttemptIds = listActiveDrainingTrafficAuditAttemptIds();
            return reconcileTrafficSessions({
              reason: "reaper",
              minTerminatedAgeSec: REAPER_TRAFFIC_SESSION_GRACE_SEC,
              ...(excludeAttemptIds.length > 0 ? { excludeAttemptIds } : {}),
            });
          },
          0,
        );
        if (closedTrafficSessions > 0) console.warn(`[reaper] 补结 ${closedTrafficSessions} 个已终止任务的残留流量采集会话`);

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

    // 泳道 5：容器/卷期望状态清理（独立并发守卫）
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
