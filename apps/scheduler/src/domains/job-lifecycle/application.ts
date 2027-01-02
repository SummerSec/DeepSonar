import { revokeJobTokensInTransaction } from "../../gateway-token-revocation.js";
import { ensureGatewayRequestBudget, GatewayRequestBudgetError, hasValidFrozenGatewayRequestBudget } from "../../gateway-request-policy.js";
import { revokeJobCapabilityTokens } from "../platform-api/tokens.js";
import { sql } from "../../db.js";
import { inc } from "../../metrics.js";
import {
  completionDoneEventId,
  completionReceiptId,
  type CompletionReceipt,
} from "../event-ingestion/completion-receipt.js";
import { planJobTransition, type JobTransitionPlan } from "./transition-policy.js";
import { archiveTerminalSnapshot } from "./terminal-snapshot.js";
import { provisionCopyDue } from "./provision-copy-clock.js";
import { hasPtyRecoveryReceipt, PTY_RECOVERY_EXECUTION_UNAUTHORIZED } from "./auto-recovery.js";
import { PLATFORM_STATUS_SUMMARY } from "./platform-status-summary.js";
import { recordPendingTerminalCloseout, type ReaperCloseoutReason } from "./reaper-closeout.js";
import { recordJobStatusTransitionAudit } from "./transition-audit.js";

export { archiveTerminalSnapshot };
import type {
  JobLifecycleDatabase,
  JobLifecycleOperations,
  JobLifecycleRow,
  JobTransitionExecutor,
  JobTransitionRow,
  ProvisionReconcileResult,
} from "./ports.js";
import {
  getActiveAttempt,
  interruptProvision,
  createAttempt,
  markAttemptInterrupted,
  requestAttemptCancel,
  settleAttemptTerminal,
  type AttemptRow,
} from "../job-attempt/index.js";
import {
  CHROME_JOB_STALL_SEC,
  HUB_JOB_STALL_SEC,
  INFLIGHT_TOOL_BUDGET_MIN_SEC,
  INFLIGHT_TOOL_BUDGET_MULTIPLIER,
  INFLIGHT_TOOL_STALL_ERROR,
  INFLIGHT_TOOL_STALL_REASON,
  TOOL_QUIET_ALERT_CODE,
  TOOL_QUIET_ALERT_RATIO,
} from "./stall-policy.js";

export type {
  JobLifecycleDatabase,
  JobLifecycleOperations,
  JobLifecycleRow,
  JobTransitionExecutor,
  JobTransitionRequest,
  JobTransitionRow,
  ProvisionReconcileResult,
} from "./ports.js";

/** #1260：Job 到这些状态时冻结快照已不可变，可安全另存一份。 */
const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed", "timeout", "cancelled", "orphan"]);

/** #1260：终态 Job 的冻结快照另存一份。只在终态路径调用，读路径不变。 */

/**
 * Application 方法保持为窄 CAS 操作。事务由调用方拥有并把标记客户端传入，
 * 生命周期代码不会意外开启第二连接或改变 Canvas/Job 的外层加锁顺序。
 */
export interface JobLifecycleApplication extends JobLifecycleOperations {
  transitionJob(
    jobId: string,
    to: string,
    patch?: Record<string, unknown>,
  ): Promise<JobTransitionRow | null>;
}

type LifecycleOperationOverrides = Partial<JobLifecycleOperations> & {
  transitionJob?: JobTransitionExecutor;
};

function missingOperation(name: string): never {
  throw new Error(`Job lifecycle operation is not configured: ${name}`);
}

/**
 * 围绕测试替身或显式 ports 构造 application seam；历史的
 * `createJobLifecycleApplication(executor)` 形式保留，使策略单测无需数据库。
 */
export function createJobLifecycleApplication(
  overridesOrExecutor: JobTransitionExecutor | LifecycleOperationOverrides,
): JobLifecycleApplication {
  const overrides: LifecycleOperationOverrides =
    typeof overridesOrExecutor === "function"
      ? { transitionJob: overridesOrExecutor }
      : overridesOrExecutor;
  const transitionExecutor = overrides.transitionJob;
  const requireOperation = <K extends keyof JobLifecycleOperations>(name: K) => {
    const operation = overrides[name];
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    return operation ?? ((..._args: never[]) => missingOperation(String(name))) as unknown as JobLifecycleOperations[K];
  };
  return {
    async transitionJob(jobId, to, patch = {}) {
      if (!transitionExecutor) return missingOperation("transitionJob");
      const plan = planJobTransition(to, patch);
      return transitionExecutor({ jobId, ...plan });
    },
    claimPendingJob: requireOperation("claimPendingJob"),
    retryProvisioning: requireOperation("retryProvisioning"),
    retryTruncatedExecution: requireOperation("retryTruncatedExecution"),
    retryContextWindowExceeded: requireOperation("retryContextWindowExceeded"),
    failExecution: requireOperation("failExecution"),
    reapExecutionTimeout: requireOperation("reapExecutionTimeout"),
    reapProvisionTimeout: requireOperation("reapProvisionTimeout"),
    reapLeaseOrphans: requireOperation("reapLeaseOrphans"),
    reapStalledExecution: requireOperation("reapStalledExecution"),
    reapWaitingHumanTimeout: requireOperation("reapWaitingHumanTimeout"),
    reconcileProvisioning: requireOperation("reconcileProvisioning"),
    reconcileRunning: requireOperation("reconcileRunning"),
    cancelJob: requireOperation("cancelJob"),
    cancelJobsOnCanvas: requireOperation("cancelJobsOnCanvas"),
    cancelJobsForRuntimeImageVersion: requireOperation("cancelJobsForRuntimeImageVersion"),
  };
}

/** 事务先锁 Job，再锁活动 Attempt。换代或收到取消后，旧执行不能推进状态。 */
export async function lockActiveExecution(
  tx: JobLifecycleDatabase,
  jobId: string,
  attemptId: string,
  options?: { allowWaitingHuman?: boolean },
): Promise<boolean> {
  const [job] = options?.allowWaitingHuman
    ? await tx`SELECT id FROM jobs WHERE id=${jobId}
        AND status IN ('claimed','provisioning','running','waiting_human') FOR UPDATE`
    : await tx`SELECT id FROM jobs WHERE id=${jobId}
        AND status IN ('claimed','provisioning','running') FOR UPDATE`;
  if (!job) return false;
  const attempt = await getActiveAttempt(tx, jobId, true);
  return attempt?.id === attemptId && attempt.cancel_requested === false;
}

/**
 * 确定性 PoC 沙箱已进入 provisioning 并销毁后未产出 supports，回落常规 LLM 验证时执行一沙箱一 Attempt 原子交接：
 * 收口旧 Attempt（保留已结算的 provision effect 与已结案的流量会话），
 * 为同一 Job 创建下一条活跃 Attempt（attempt_no + 1, phase = 'preparing'），并将 Job 从 provisioning 退回 claimed。
 */
export async function handoffDeterministicFallbackAttempt(
  tx: JobLifecycleDatabase,
  input: {
    jobId: string;
    attemptId: string;
    reason: string;
    outcome?: Record<string, unknown>;
  },
): Promise<AttemptRow | null> {
  const [active] = await tx<{
    project_id: string;
    snapshot_identity_json: Record<string, string>;
    resource_labels_json: Record<string, string>;
  }[]>`
    SELECT j.project_id, a.snapshot_identity_json, a.resource_labels_json
    FROM jobs j JOIN job_attempts a ON a.job_id = j.id
    WHERE j.id = ${input.jobId} AND j.status = 'provisioning' AND j.started_at IS NULL
      AND a.id = ${input.attemptId} AND a.status = 'active' AND NOT a.cancel_requested
    FOR UPDATE OF j, a`;
  if (!active) return null;
  await settleAttemptTerminal(tx, input.jobId, "failed", {
    reason: input.reason,
    handoff_to_llm_verify: true,
    ...(input.outcome ?? {}),
  });
  await tx`
    UPDATE jobs
    SET status = 'claimed', sandbox_id = NULL, error = NULL
    WHERE id = ${input.jobId} AND status = 'provisioning' AND started_at IS NULL`;
  await recordJobStatusTransitionAudit(tx, {
    jobId: input.jobId,
    projectId: active.project_id,
    fromStatus: "provisioning",
    toStatus: "claimed",
    trigger: "dispatcher",
    reason: input.reason,
  });
  return createAttempt(tx, input.jobId, active.snapshot_identity_json, active.resource_labels_json);
}

const REAPER_BATCH_LIMIT = 200;
const DEFAULT_REAPER_LOCK_TIMEOUT_MS = 5_000;
const ACCEPTED_UNSETTLED_COMPLETION_NOTE = "；完成回执已接受但结算未完成";

type SavepointDatabase = JobLifecycleDatabase & {
  savepoint?<T>(callback: (tx: JobLifecycleDatabase) => Promise<T>): Promise<T>;
};

function classifyRowLockError(error: unknown): "lock_timeout" | "statement_timeout" | "deadlock" | "pool_or_connection" | "error" {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === "string" ? record.code : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (code === "55P03" || /lock timeout|could not obtain lock/iu.test(message)) return "lock_timeout";
  if (code === "57014" || /statement timeout|canceling statement due to/iu.test(message)) return "statement_timeout";
  if (code === "40P01" || /deadlock detected/iu.test(message)) return "deadlock";
  if (code.startsWith("08") || code === "53300") return "pool_or_connection";
  return "error";
}

// 同一条截止判据同时用于超时领取和其他扫描的排除条件，批次降级到逐行时也不改变优先级。
function executionTimeoutDue(tx: JobLifecycleDatabase) {
  return tx`(started_at IS NOT NULL AND COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second') < now())`;
}

async function applyReaperLockTimeout(tx: JobLifecycleDatabase, timeoutMs: number | undefined): Promise<void> {
  if (timeoutMs === undefined) return;
  const clamped = Math.max(50, Math.min(60_000, Math.trunc(timeoutMs)));
  await tx`SELECT set_config('lock_timeout', ${`${clamped}ms`}, true)`;
}

/**
 * #1508：批次收口优先走单语句 CTE；若因某一行 Attempt/effect 持锁等原因整批回滚且批次大于 1 行，
 * 则跳过已知失败行、对剩余健康行逐行 savepoint 原子收口，避免单个异常行反复拖死健康行。
 */
async function executeIsolatedReapBatch<T extends Record<string, unknown>>(
  tx: JobLifecycleDatabase,
  step: "execution_timeout" | "lease_orphans" | "stalled_execution",
  runBatch: (dbTx: JobLifecycleDatabase) => Promise<T[]>,
  runSingle: (dbTx: JobLifecycleDatabase, id: string) => Promise<T | null>,
  settle: (dbTx: JobLifecycleDatabase, row: T) => Promise<void>,
): Promise<T[]> {
  const spTx = tx as SavepointDatabase;
  if (typeof spTx.savepoint !== "function") {
    const batch = await runBatch(tx);
    for (const row of batch) await settle(tx, row);
    return batch;
  }
  let candidateIds: string[] = [];
  let failedId: string | null = null;
  try {
    return await spTx.savepoint(async (batchSp) => {
      const batch = await runBatch(batchSp);
      candidateIds = batch.map((row) => String(row.id));
      for (const row of batch) {
        failedId = String(row.id);
        await settle(batchSp, row);
      }
      failedId = null;
      return batch;
    });
  } catch (error) {
    if (candidateIds.length <= 1) throw error;
    const reason = classifyRowLockError(error);
    inc("deepsonar_reaper_step_failures_total", { step, reason });
    console.error(`[reaper] isolated row failure in ${step} job=${failedId ?? "unknown"} reason=${reason}:`, error instanceof Error ? error.message : error);
    const recovered: T[] = [];
    for (const id of candidateIds) {
      if (id === failedId) continue;
      try {
        const row = await spTx.savepoint(async (rowSp) => {
          const updated = await runSingle(rowSp, id);
          if (!updated) return null;
          await settle(rowSp, updated);
          return updated;
        });
        if (row) recovered.push(row);
      } catch (rowError) {
        const rowReason = classifyRowLockError(rowError);
        inc("deepsonar_reaper_step_failures_total", { step, reason: rowReason });
        console.error(`[reaper] isolated row failure in ${step} job=${id} reason=${rowReason}:`, rowError instanceof Error ? rowError.message : rowError);
      }
    }
    return recovered;
  }
}

/** 调用者已锁定并更改 Job 状态。短期凭据在同一事务撤销，迟到的清理不能影响下一轮。 */
async function settleStoppedJob(tx: JobLifecycleDatabase, jobId: string, status: "failed" | "timeout" | "orphan" | "cancelled",
  outcome: Record<string, unknown>, error: string, revokeReason: string) {
  await settleAttemptTerminal(tx, jobId, status, outcome, error);
  await archiveTerminalSnapshot(tx, jobId);
  await revokeJobTokensInTransaction(tx, jobId, revokeReason);
  await revokeJobCapabilityTokens(jobId, revokeReason, tx);
}

/**
 * #1508：在同一事务内按被收口的当前 active Attempt 核验权威 mark_job_done 回执（persisted_deferred）。
 * 复用 hasPrepaidCompletion 的同源身份与接受结果校验，且仅在当前 Attempt 尚无对应 done 时返回，
 * 避免旧 Attempt 回执串标到新 Attempt，或把无效/伪造事件当成已接受完成。
 */
async function findAcceptedUnsettledCompletionReceipt(
  tx: JobLifecycleDatabase,
  jobId: string,
): Promise<{ receiptRef: string; attemptId: string } | null> {
  const [activeAttempt] = await tx`
    SELECT id FROM job_attempts
     WHERE job_id = ${jobId} AND status = 'active'
     ORDER BY attempt_no DESC
     LIMIT 1
     FOR UPDATE`;
  if (!activeAttempt?.id) return null;
  const activeAttemptId = String(activeAttempt.id);
  const [receiptRow] = await tx`
    SELECT e.event_id, e.attempt_id, e.payload_json
      FROM events e
      JOIN event_dedup d ON d.event_id = e.event_id AND d.job_id = e.job_id
     WHERE e.job_id = ${jobId}
       AND e.attempt_id = ${activeAttemptId}
       AND e.type = 'control_receipt'
       AND e.payload_json->>'operation' = 'mark_job_done'
       AND e.payload_json->>'status' = 'persisted_deferred'
     ORDER BY e.job_seq DESC
     LIMIT 1`;
  const receipt = receiptRow?.payload_json as CompletionReceipt | undefined;
  if (
    !receiptRow?.event_id
    || !receipt
    || receipt.v !== 1
    || receipt.operation !== "mark_job_done"
    || receipt.status !== "persisted_deferred"
    || receipt.attempt_id !== activeAttemptId
    || typeof receipt.idempotency_key !== "string"
    || !receipt.idempotency_key
    || receipt.result?.statusCode !== 200
    || receipt.result?.body?.accepted !== true
    || String(receiptRow.event_id) !== completionReceiptId(jobId, receipt.idempotency_key)
  ) {
    return null;
  }
  const doneEventId = completionDoneEventId(jobId, receipt.idempotency_key);
  const [done] = await tx`
    SELECT 1 AS present
      FROM events
     WHERE job_id = ${jobId}
       AND type = 'done'
       AND (attempt_id = ${activeAttemptId} OR event_id = ${doneEventId})
     LIMIT 1`;
  if (done) return null;
  return {
    receiptRef: String(receiptRow.event_id),
    attemptId: activeAttemptId,
  };
}

async function settleStoppedJobWithCompletionEvidence(
  tx: JobLifecycleDatabase,
  row: Record<string, unknown>,
  status: "failed" | "timeout" | "orphan",
  baseOutcome: Record<string, unknown>,
  baseError: string,
  revokeReason: string,
  closeoutReason?: ReaperCloseoutReason,
): Promise<void> {
  const jobId = String(row.id);
  const accepted = await findAcceptedUnsettledCompletionReceipt(tx, jobId);
  if (accepted) {
    const note = `${ACCEPTED_UNSETTLED_COMPLETION_NOTE}（receipt_ref=${accepted.receiptRef}）`;
    const [updated] = await tx`
      UPDATE jobs SET error = COALESCE(error, '') || ${note}
      WHERE id = ${jobId}
      RETURNING error`;
    if (updated?.error !== undefined) row.error = updated.error;
    await settleStoppedJob(
      tx,
      jobId,
      status,
      {
        ...baseOutcome,
        completion_receipt_accepted: true,
        completion_settlement_status: "unsettled",
        accepted_completion_receipt_ref: accepted.receiptRef,
      },
      `${baseError}${note}`,
      revokeReason,
    );
  } else {
    await settleStoppedJob(tx, jobId, status, baseOutcome, baseError, revokeReason);
  }
  if (closeoutReason) {
    await recordPendingTerminalCloseout(tx, {
      jobId,
      terminalStatus: status,
      terminalAt: String(row.terminal_at ?? ""),
      reason: closeoutReason,
      isPlatformStop: false,
      sandboxId: row.sandbox_id ? String(row.sandbox_id) : null,
    });
  }
}

function rows(value: readonly JobLifecycleRow[]): JobLifecycleRow[] {
  return value.map((row) => row as JobLifecycleRow);
}

/**
 * PostgreSQL adapter for all lifecycle-owned status writers.  Every method
 * keeps its caller's original source-state CAS and metadata patch.  The three
 * recovery operations intentionally model legacy policy exceptions:
 * Reaper's timeout covers claimed/provisioning/running, while boot reconcile
 * requeues claimed/provisioning; those are not represented as pure matrix
 * edges because they are scheduler-recovery decisions, not normal execution
 * transitions.
 */
export function createSqlJobLifecycleApplication(
  db: JobLifecycleDatabase = sql,
  options: { deferProvisionInterruption?: boolean; reaperLockTimeoutMs?: number } = {},
): JobLifecycleApplication {
  const reaperLockTimeoutMs = options.reaperLockTimeoutMs ?? (db === sql ? DEFAULT_REAPER_LOCK_TIMEOUT_MS : undefined);
  const atomically = async <T>(work: (tx: JobLifecycleDatabase) => Promise<T>): Promise<T> => {
    // 默认适配器自行开启事务；调用方已经提供事务客户端时直接复用，
    // 避免在同一连接上嵌套事务造成错误的收口边界。
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    if (db === sql) return db.begin((tx) => work(tx as unknown as JobLifecycleDatabase)) as Promise<T>;
    return work(db);
  };
  return createJobLifecycleApplication({
    async transitionJob({ jobId, to, allowedFrom, patch }) {
      // planJobTransition 在进入此适配器前拒绝 patch.status，因此持久化目标只来自 to。
      // 状态更新与终态归档必须同一事务：归档失败要连带回滚状态，不能出现「已终态但没有归档」。
      return atomically(async (tx) => {
        const sets = { status: to, ...patch };
        const [row] = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id
              FROM jobs
             WHERE id = ${jobId} AND status = ANY(${allowedFrom})
             FOR NO KEY UPDATE
          )
          UPDATE jobs SET ${tx(sets)}
            FROM prev
           WHERE jobs.id = prev.id AND jobs.status = ANY(${allowedFrom})
          RETURNING jobs.id, jobs.status, prev.prev_status, prev.project_id`;
        if (!row) return null;
        await recordJobStatusTransitionAudit(tx, {
          jobId: String(row.id),
          projectId: (row.project_id as string | null) ?? null,
          fromStatus: String(row.prev_status ?? "unknown"),
          toStatus: String(row.status),
          trigger: "lifecycle",
          reason: `transition_${String(row.prev_status ?? "unknown")}_to_${String(row.status)}`,
        });
        // #1260 P1-2：只有终态才归档；非终态更新不再取回整份冻结快照。
        if (TERMINAL_JOB_STATUSES.has(String(row.status))) await archiveTerminalSnapshot(tx, String(row.id));
        return { id: row.id, status: row.status } as JobTransitionRow;
      });
    },

    /** Dispatcher claim：pending -> claimed，并保留领取时间。 */
    async claimPendingJob(jobId) {
      return atomically(async (tx) => {
        const [row] = await tx`
          UPDATE jobs SET status = 'claimed', claimed_at = now()
          WHERE id = ${jobId} AND status = 'pending'
          RETURNING id, project_id`;
        if (!row) return null;
        await recordJobStatusTransitionAudit(tx, {
          jobId: String(row.id),
          projectId: (row.project_id as string | null) ?? null,
          fromStatus: "pending",
          toStatus: "claimed",
          trigger: "dispatcher",
          reason: "claim_pending",
        });
        return { id: row.id } as JobLifecycleRow;
      });
    },

    /** Requeue a transient pre-running provision failure with a fresh Attempt. */
    async retryProvisioning(jobId, error, snapshotIdentity, resourceLabels, reason = "provision_retry") {
      return atomically(async (tx) => {
        const [locator] = await tx<{ canvas_id: string | null }[]>`SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
        const canvasId = (locator?.canvas_id as string | null) ?? null;
        if (canvasId) await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR NO KEY UPDATE`;
        const [row] = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id
              FROM jobs
             WHERE id = ${jobId} AND status IN ('claimed','provisioning') AND started_at IS NULL
               AND canvas_id IS NOT DISTINCT FROM ${canvasId}
             FOR NO KEY UPDATE
          )
          UPDATE jobs
          SET status = 'pending', claimed_at = NULL, started_at = NULL,
              finished_at = NULL, lease_expires_at = NULL, sandbox_id = NULL, error = NULL
          FROM prev
          WHERE jobs.id = prev.id AND jobs.status IN ('claimed','provisioning') AND jobs.started_at IS NULL
            AND jobs.canvas_id IS NOT DISTINCT FROM ${canvasId}
          RETURNING jobs.id, jobs.status, prev.prev_status, prev.project_id`;
        if (!row) return null;
        await recordJobStatusTransitionAudit(tx, {
          jobId: String(row.id),
          projectId: (row.project_id as string | null) ?? null,
          fromStatus: String(row.prev_status ?? "provisioning"),
          toStatus: "pending",
          trigger: "dispatcher",
          reason,
        });
        await settleAttemptTerminal(tx, jobId, "failed", {
          reason,
          retry_scheduled: true,
        }, error);
        if (canvasId) {
          await tx`
            UPDATE canvas_nodes SET status = 'pending', updated_at = now()
            WHERE canvas_id = ${canvasId} AND job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
              AND status IN ('running', 'failed')`;
        } else {
          await tx`
            UPDATE canvas_nodes SET status = 'pending', updated_at = now()
            WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
              AND status IN ('running', 'failed')`;
        }
        await createAttempt(tx, jobId, snapshotIdentity, resourceLabels);
        return { id: row.id, status: row.status } as JobLifecycleRow;
      });
    },

    /**
     * Requeue a transient post-provision stream truncation with a fresh Attempt.
     * Must not reuse retryProvisioning: that CAS requires started_at IS NULL.
     */
    async retryTruncatedExecution(jobId, error, snapshotIdentity, resourceLabels) {
      return atomically(async (tx) => {
        const [locator] = await tx<{ canvas_id: string | null }[]>`SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
        const canvasId = (locator?.canvas_id as string | null) ?? null;
        if (canvasId) await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR NO KEY UPDATE`;
        const [row] = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id
              FROM jobs
             WHERE id = ${jobId} AND status = 'running' AND started_at IS NOT NULL
               AND canvas_id IS NOT DISTINCT FROM ${canvasId}
             FOR NO KEY UPDATE
          )
          UPDATE jobs
          SET status = 'pending', claimed_at = NULL, started_at = NULL,
              finished_at = NULL, lease_expires_at = NULL, sandbox_id = NULL, error = NULL
          FROM prev
          WHERE jobs.id = prev.id AND jobs.status = 'running' AND jobs.started_at IS NOT NULL
            AND jobs.canvas_id IS NOT DISTINCT FROM ${canvasId}
          RETURNING jobs.id, jobs.status, prev.prev_status, prev.project_id`;
        if (!row) return null;
        await recordJobStatusTransitionAudit(tx, {
          jobId: String(row.id),
          projectId: (row.project_id as string | null) ?? null,
          fromStatus: String(row.prev_status ?? "running"),
          toStatus: "pending",
          trigger: "dispatcher",
          reason: "pi_stream_truncated",
        });
        await settleAttemptTerminal(tx, jobId, "failed", {
          reason: "pi_stream_truncated",
          retry_scheduled: true,
        }, error);
        if (canvasId) {
          await tx`
            UPDATE canvas_nodes SET status = 'pending', updated_at = now()
            WHERE canvas_id = ${canvasId} AND job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
              AND status IN ('running', 'failed')`;
        } else {
          await tx`
            UPDATE canvas_nodes SET status = 'pending', updated_at = now()
            WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
              AND status IN ('running', 'failed')`;
        }
        await createAttempt(tx, jobId, snapshotIdentity, resourceLabels);
        return { id: row.id, status: row.status } as JobLifecycleRow;
      });
    },

    /**
     * Requeue after provider context window exceeded with a fresh Attempt.
     * Caller must stamp payload_json.context_window_compact_retry before/within
     * the same transaction so the next execution compresses the prompt.
     */
    async retryContextWindowExceeded(jobId, error, snapshotIdentity, resourceLabels) {
      return atomically(async (tx) => {
        const [locator] = await tx<{ canvas_id: string | null }[]>`SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
        const canvasId = (locator?.canvas_id as string | null) ?? null;
        if (canvasId) await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR NO KEY UPDATE`;
        const [row] = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id
              FROM jobs
             WHERE id = ${jobId} AND status = 'running' AND started_at IS NOT NULL
               AND canvas_id IS NOT DISTINCT FROM ${canvasId}
             FOR NO KEY UPDATE
          )
          UPDATE jobs
          SET status = 'pending', claimed_at = NULL, started_at = NULL,
              finished_at = NULL, lease_expires_at = NULL, sandbox_id = NULL, error = NULL
          FROM prev
          WHERE jobs.id = prev.id AND jobs.status = 'running' AND jobs.started_at IS NOT NULL
            AND jobs.canvas_id IS NOT DISTINCT FROM ${canvasId}
          RETURNING jobs.id, jobs.status, prev.prev_status, prev.project_id`;
        if (!row) return null;
        await recordJobStatusTransitionAudit(tx, {
          jobId: String(row.id),
          projectId: (row.project_id as string | null) ?? null,
          fromStatus: String(row.prev_status ?? "running"),
          toStatus: "pending",
          trigger: "dispatcher",
          reason: "context_window_exceeded",
        });
        await settleAttemptTerminal(tx, jobId, "failed", {
          reason: "context_window_exceeded",
          retry_scheduled: true,
        }, error);
        if (canvasId) {
          await tx`
            UPDATE canvas_nodes SET status = 'pending', updated_at = now()
            WHERE canvas_id = ${canvasId} AND job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
              AND status IN ('running', 'failed')`;
        } else {
          await tx`
            UPDATE canvas_nodes SET status = 'pending', updated_at = now()
            WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})
              AND status IN ('running', 'failed')`;
        }
        await createAttempt(tx, jobId, snapshotIdentity, resourceLabels);
        return { id: row.id, status: row.status } as JobLifecycleRow;
      });
    },

    /** 持有当前执行的失败才能结算 Job、Attempt 与效果，三者共享提交边界。 */
    async failExecution(jobId, attemptId, error, outcome, options) {
      const persistedError = error.trim() || "exception";
      // 与 transitionJob 同一契约：状态更新与终态归档同事务，归档失败要连带回滚状态。
      return atomically(async (tx) => {
        if (!await lockActiveExecution(tx, jobId, attemptId, options)) return null;
        const [row] = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id FROM jobs WHERE id = ${jobId} FOR NO KEY UPDATE
          )
          UPDATE jobs SET status='failed', finished_at=now(), error=${persistedError},
            lease_expires_at=NULL, heartbeat_at=NULL
          FROM prev
          WHERE jobs.id = prev.id AND jobs.status IN ('claimed','provisioning','running','waiting_human')
          RETURNING jobs.id, jobs.type, prev.prev_status, prev.project_id,
            EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`;
        if (!row) return null;
        await recordJobStatusTransitionAudit(tx, {
          jobId: String(row.id),
          projectId: (row.project_id as string | null) ?? null,
          fromStatus: String(row.prev_status ?? "running"),
          toStatus: "failed",
          trigger: "dispatcher",
          reason: String(outcome.reason ?? "execution_failed"),
          attemptId,
        });
        await settleStoppedJob(tx, jobId, "failed", outcome, persistedError, outcome.reason);
        return row as JobLifecycleRow;
      });
    },

    /** Reaper 执行超时（多来源恢复操作）。 */
    async reapExecutionTimeout() {
      return atomically(async (tx) => {
        await applyReaperLockTimeout(tx, reaperLockTimeoutMs);
        // 正在进行受治理 completion_recovery（最新 state 尚未 closed）的 Job 由恢复泵按
        // platform_recovery_deadline / platform_recovery_stop 权威收口，普通超时扫描不得抢先改写。
        const timeoutDue = executionTimeoutDue(tx);
        const result = await executeIsolatedReapBatch(
          tx,
          "execution_timeout",
          async (batchTx) => batchTx<Record<string, unknown>[]>`
            WITH due(due_id, prev_status) AS (
              SELECT id, status FROM jobs
              WHERE status IN ('claimed','provisioning','running')
                AND ${timeoutDue}
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                AND NOT EXISTS (
                  SELECT 1 FROM (
                    SELECT payload_json->>'status' AS recovery_status
                      FROM events e
                     WHERE e.job_id = jobs.id
                       AND e.type = 'control_receipt'
                       AND e.payload_json->>'authority' = 'scheduler'
                       AND e.payload_json->>'subtype' = 'completion_recovery'
                       AND e.payload_json->>'kind' = 'state'
                     ORDER BY e.id DESC
                     LIMIT 1
                  ) latest_recovery
                  WHERE latest_recovery.recovery_status <> 'closed'
                )
              ORDER BY COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second') ASC, id ASC
              LIMIT ${REAPER_BATCH_LIMIT}
              FOR UPDATE OF jobs SKIP LOCKED
            )
            UPDATE jobs SET status = 'timeout', finished_at = now(),
                            lease_expires_at = NULL, heartbeat_at = NULL,
                            error = COALESCE(error, '') || '超时（Reaper 判定）'
            FROM due
            WHERE jobs.id = due.due_id
              AND jobs.status IN ('claimed','provisioning','running')
              AND jobs.started_at IS NOT NULL
              AND COALESCE(jobs.execution_deadline_at,jobs.started_at+jobs.timeout_sec*interval '1 second') < now()
              AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
              AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
            RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, due.prev_status, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`,
          async (rowTx, id) => {
            const [row] = await rowTx`
              WITH due(due_id, prev_status) AS (
                SELECT id, status FROM jobs
                WHERE id = ${id}
                  AND status IN ('claimed','provisioning','running')
                  AND ${timeoutDue}
                  AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                  AND NOT EXISTS (
                    SELECT 1 FROM (
                      SELECT payload_json->>'status' AS recovery_status
                        FROM events e
                       WHERE e.job_id = jobs.id
                         AND e.type = 'control_receipt'
                         AND e.payload_json->>'authority' = 'scheduler'
                         AND e.payload_json->>'subtype' = 'completion_recovery'
                         AND e.payload_json->>'kind' = 'state'
                       ORDER BY e.id DESC
                       LIMIT 1
                    ) latest_recovery
                    WHERE latest_recovery.recovery_status <> 'closed'
                  )
                FOR UPDATE OF jobs SKIP LOCKED
              )
              UPDATE jobs SET status = 'timeout', finished_at = now(),
                              lease_expires_at = NULL, heartbeat_at = NULL,
                              error = COALESCE(error, '') || '超时（Reaper 判定）'
              FROM due
              WHERE jobs.id = due.due_id
                AND jobs.status IN ('claimed','provisioning','running')
                AND jobs.started_at IS NOT NULL
                AND COALESCE(jobs.execution_deadline_at,jobs.started_at+jobs.timeout_sec*interval '1 second') < now()
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
              RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, due.prev_status, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`;
            return (row as Record<string, unknown> | undefined) ?? null;
          },
          async (settleTx, row) => {
            await recordJobStatusTransitionAudit(settleTx, {
              jobId: String(row.id),
              projectId: (row.project_id as string | null) ?? null,
              fromStatus: String(row.prev_status ?? "running"),
              toStatus: "timeout",
              trigger: "reaper",
              reason: "reaper_timeout",
            });
            await settleStoppedJobWithCompletionEvidence(
              settleTx,
              row,
              "timeout",
              { reason: "reaper_timeout" },
              "超时（Reaper 判定）",
              "reaper",
              "timeout",
            );
          },
        );
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        return rows(result as unknown as JobLifecycleRow[]);
      });
    },

    /** Reaper provision 超时（多来源恢复操作）。 */
    async reapProvisionTimeout(provisionSec) {
      const fallback = Number.isSafeInteger(provisionSec) && provisionSec > 0 ? provisionSec : 300;
      // 每页 200；第二遍最多 3 页——「已过硬上限」的收口由第一遍单独保证，
      // 所以这里把单事务锁住的「基础截止已过但可能仍在复制」的行数限制在 600 以内（评审 r23）。
      const PAGE = 200, MAX_PAGES = 3;
      const timedOut = await atomically(async (tx) => {
        await applyReaperLockTimeout(tx, reaperLockTimeoutMs);
        const now = new Date();
        const dueIds: string[] = [];
        const collect = (ids: string[]) => {
          for (const id of ids) if (dueIds.length < PAGE && !dueIds.includes(id)) dueIds.push(id);
        };
        // 第一遍：已过 2× 硬截止的任务无条件到期，独占优先级进入本批——它们不会再被任何
        // 「可延时但未到期」的任务挡住（评审 r22/r23）。这一步只按 claimed_at/预算 判定，不读 Attempt。
        // 保留 FOR UPDATE OF j（不加 SKIP LOCKED）以满足 #1315 等锁重读拷贝进度的不变量，同时受 lock_timeout 约束。
        const capped = await tx`
          SELECT j.id
          FROM jobs j
          WHERE j.status IN ('claimed','provisioning') AND j.claimed_at IS NOT NULL
            AND j.claimed_at + 2 * (
              COALESCE(NULLIF((j.agent_snapshot_json #>> '{runtime_knobs,provision_timeout_sec}')::int, 0),
                       ${fallback}::int) * interval '1 second') <= now()
          ORDER BY j.claimed_at ASC, j.id ASC
          LIMIT ${PAGE}
          FOR UPDATE OF j`;
        collect(capped.map((row) => String(row.id)));
        // 第二遍：只扫描「基础截止已过」的候选（未过基础截止的还不该被锁），分页取锁后重读判定。
        let afterClaimed: string | null = null;
        let afterId: string | null = null;
        for (let page = 0; page < MAX_PAGES && dueIds.length < PAGE; page += 1) {
          const locked: Array<{ id: string; claimed_at: string }> = afterClaimed === null
            ? await tx`
                SELECT j.id, j.claimed_at::text AS claimed_at
                FROM jobs j
                WHERE j.status IN ('claimed','provisioning') AND j.claimed_at IS NOT NULL
                  AND j.claimed_at + (
                    COALESCE(NULLIF((j.agent_snapshot_json #>> '{runtime_knobs,provision_timeout_sec}')::int, 0),
                             ${fallback}::int) * interval '1 second') <= now()
                ORDER BY j.claimed_at ASC, j.id ASC
                LIMIT ${PAGE}
                FOR UPDATE OF j`
            : await tx`
                SELECT j.id, j.claimed_at::text AS claimed_at
                FROM jobs j
                WHERE j.status IN ('claimed','provisioning') AND j.claimed_at IS NOT NULL
                  AND (j.claimed_at, j.id) > (${afterClaimed}::timestamptz, ${afterId}::uuid)
                  AND j.claimed_at + (
                    COALESCE(NULLIF((j.agent_snapshot_json #>> '{runtime_knobs,provision_timeout_sec}')::int, 0),
                             ${fallback}::int) * interval '1 second') <= now()
                ORDER BY j.claimed_at ASC, j.id ASC
                LIMIT ${PAGE}
                FOR UPDATE OF j`;
          if (!locked.length) break;
          const last = locked[locked.length - 1]!;
          afterClaimed = String(last.claimed_at);
          afterId = String(last.id);
          const ids = locked.map((row) => String(row.id));
          // 锁后重读当前 active Attempt 的宿主记录再判定（保留 r21 的确定性）。
          const candidates = await tx`
            SELECT j.id, j.claimed_at, a.state_json AS attempt_state,
                   NULLIF((j.agent_snapshot_json #>> '{runtime_knobs,provision_timeout_sec}')::int, 0) AS budget_sec
            FROM jobs j
            LEFT JOIN LATERAL (
              SELECT state_json FROM job_attempts x
              WHERE x.job_id = j.id AND x.status = 'active'
              ORDER BY x.attempt_no DESC LIMIT 1
            ) a ON true
            WHERE j.id = ANY(${ids}::uuid[])`;
          collect(candidates.filter((row) => provisionCopyDue({
            claimedAt: row.claimed_at ? new Date(String(row.claimed_at)) : null,
            attemptState: (row.attempt_state ?? null) as Record<string, unknown> | null,
            budgetSec: Number(row.budget_sec ?? fallback) || fallback,
            now,
          })).map((row) => String(row.id)));
          if (locked.length < PAGE) break;
        }
        if (!dueIds.length) return [];
        const result = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id
              FROM jobs
             WHERE id = ANY(${dueIds}::uuid[]) AND status IN ('claimed','provisioning')
             FOR NO KEY UPDATE
          )
          UPDATE jobs SET status = 'failed', finished_at = now(),
                          lease_expires_at = NULL, heartbeat_at = NULL,
                          error = COALESCE(error, '') || 'provision 超时（Reaper 判定）'
          FROM prev
          WHERE jobs.id = prev.id AND jobs.status IN ('claimed','provisioning')
          RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, prev.prev_status, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`;
        for (const row of result) {
          await recordJobStatusTransitionAudit(tx, {
            jobId: String(row.id),
            projectId: (row.project_id as string | null) ?? null,
            fromStatus: String(row.prev_status ?? "provisioning"),
            toStatus: "failed",
            trigger: "reaper",
            reason: "provision_timeout",
          });
          await settleStoppedJob(tx, String(row.id), "failed", { reason: "provision_timeout" }, "provision 超时（Reaper 判定）", "reaper");
          await recordPendingTerminalCloseout(tx, {
            jobId: String(row.id),
            terminalStatus: "failed",
            terminalAt: String(row.terminal_at ?? ""),
            reason: "provision_stuck",
            isPlatformStop: false,
            sandboxId: row.sandbox_id ? String(row.sandbox_id) : null,
          });
        }
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        return rows(result as unknown as JobLifecycleRow[]);
      });
      await Promise.all(timedOut.map((row) => interruptProvision(String(row.id))));
      return timedOut;
    },

    /**
     * Reaper lease 恢复：过期的 running lease 可进入 orphan。
     * Control 心跳或最近语义事件不早于 lease_expires_at 时不得误杀（#529）。
     */
    async reapLeaseOrphans() {
      return atomically(async (tx) => {
        await applyReaperLockTimeout(tx, reaperLockTimeoutMs);
        // 超时优先。即使另一条扫描尚未拿锁、跳过锁行或本批已满，租约扫描也不能抢走过期任务。
        const beforeDeadline = tx`NOT ${executionTimeoutDue(tx)}`;
        const result = await executeIsolatedReapBatch(
          tx,
          "lease_orphans",
          async (batchTx) => batchTx<Record<string, unknown>[]>`
            WITH due(due_id) AS (
              SELECT id FROM jobs
              WHERE status = 'running'
                AND ${beforeDeadline}
                AND lease_expires_at IS NOT NULL
                AND lease_expires_at < now()
                AND COALESCE(heartbeat_at, '-infinity'::timestamptz) < lease_expires_at
                AND COALESCE(
                  (SELECT max(e.created_at) FROM events e WHERE e.job_id = jobs.id),
                  '-infinity'::timestamptz
                ) < lease_expires_at
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
              ORDER BY lease_expires_at ASC, id ASC
              LIMIT ${REAPER_BATCH_LIMIT}
              FOR UPDATE OF jobs SKIP LOCKED
            )
            UPDATE jobs SET status = 'orphan', finished_at = now(),
                            lease_expires_at = NULL, heartbeat_at = NULL,
                            error = COALESCE(error, '') || 'lease 过期（Reaper 判定孤儿）'
            FROM due
            WHERE jobs.id = due.due_id
              AND jobs.status = 'running'
              AND ${beforeDeadline}
              AND jobs.lease_expires_at IS NOT NULL
              AND jobs.lease_expires_at < now()
              AND COALESCE(jobs.heartbeat_at, '-infinity'::timestamptz) < jobs.lease_expires_at
              AND COALESCE(
                (SELECT max(e.created_at) FROM events e WHERE e.job_id = jobs.id),
                '-infinity'::timestamptz
              ) < jobs.lease_expires_at
              AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
              AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
            RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`,
          async (rowTx, id) => {
            const [row] = await rowTx`
              WITH due(due_id) AS (
                SELECT id FROM jobs
                WHERE id = ${id}
                  AND status = 'running'
                  AND ${beforeDeadline}
                  AND lease_expires_at IS NOT NULL
                  AND lease_expires_at < now()
                  AND COALESCE(heartbeat_at, '-infinity'::timestamptz) < lease_expires_at
                  AND COALESCE(
                    (SELECT max(e.created_at) FROM events e WHERE e.job_id = jobs.id),
                    '-infinity'::timestamptz
                  ) < lease_expires_at
                  AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                FOR UPDATE OF jobs SKIP LOCKED
              )
              UPDATE jobs SET status = 'orphan', finished_at = now(),
                              lease_expires_at = NULL, heartbeat_at = NULL,
                              error = COALESCE(error, '') || 'lease 过期（Reaper 判定孤儿）'
              FROM due
              WHERE jobs.id = due.due_id
                AND jobs.status = 'running'
                AND ${beforeDeadline}
                AND jobs.lease_expires_at IS NOT NULL
                AND jobs.lease_expires_at < now()
                AND COALESCE(jobs.heartbeat_at, '-infinity'::timestamptz) < jobs.lease_expires_at
                AND COALESCE(
                  (SELECT max(e.created_at) FROM events e WHERE e.job_id = jobs.id),
                  '-infinity'::timestamptz
                ) < jobs.lease_expires_at
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
              RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`;
            return (row as Record<string, unknown> | undefined) ?? null;
          },
          async (settleTx, row) => {
            await recordJobStatusTransitionAudit(settleTx, {
              jobId: String(row.id),
              projectId: (row.project_id as string | null) ?? null,
              fromStatus: "running",
              toStatus: "orphan",
              trigger: "reaper",
              reason: "lease_expired",
            });
            await settleStoppedJobWithCompletionEvidence(
              settleTx,
              row,
              "orphan",
              { reason: "lease_expired" },
              "lease 过期（Reaper 判定孤儿）",
              "reaper",
              "orphan",
            );
          },
        );
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        return rows(result as unknown as JobLifecycleRow[]);
      });
    },

    /**
     * running 但语义事件停摆：lease 心跳单独不能证明 Agent 还在干活。
     * 在飞 tool.call（payload 或最近一条 tool.call.started 进度）且 lease 仍有效时不判停滞；
     * chrome-audit/test/fuzz 另有 per-image stall 下限，避免单条长工具超过全局 900s。
     */
    async reapStalledExecution(stallSec) {
      const platformStall = Number.isSafeInteger(stallSec) ? stallSec : 0;
      const chromeAuditStall = CHROME_JOB_STALL_SEC["deepsonar-chrome-audit"];
      const chromeTestStall = CHROME_JOB_STALL_SEC["deepsonar-chrome-test"];
      const chromeFuzzStall = CHROME_JOB_STALL_SEC["deepsonar-chrome-fuzz"];
      const chromeAsanStall = CHROME_JOB_STALL_SEC["deepsonar-chrome-asan"];
      const hubStall = HUB_JOB_STALL_SEC;
      const inflightMin = INFLIGHT_TOOL_BUDGET_MIN_SEC;
      const inflightMultiplier = INFLIGHT_TOOL_BUDGET_MULTIPLIER;
      return atomically(async (tx) => {
        await applyReaperLockTimeout(tx, reaperLockTimeoutMs);
        // #1086：stall 下限与 in-flight tool 预算共用同一 floor 表达式，避免第二套阈值漂移。
        // 开关语义只看未叠加 floor 的配置值：runtime_knobs.stall_sec=0（或平台默认 0）
        // 仍明确关闭 watchdog，Chrome/Hub floor 不越权打开（评审 P1，SQL 与 TS 对齐）。
        const configuredSec = tx`COALESCE(
              (agent_snapshot_json #>> '{runtime_knobs,stall_sec}')::int,
              ${platformStall}::int
            )`;
        const floorSec = tx`GREATEST(
              COALESCE(
                (agent_snapshot_json #>> '{runtime_knobs,stall_sec}')::int,
                ${platformStall}::int
              ),
              CASE agent_snapshot_json #>> '{runtime_image,image_key}'
                WHEN 'deepsonar-chrome-fuzz' THEN ${chromeFuzzStall}::int
                WHEN 'deepsonar-chrome-audit' THEN ${chromeAuditStall}::int
                WHEN 'deepsonar-chrome-test' THEN ${chromeTestStall}::int
                WHEN 'deepsonar-chrome-asan' THEN ${chromeAsanStall}::int
                ELSE COALESCE(
                  (agent_snapshot_json #>> '{runtime_knobs,stall_sec}')::int,
                  ${platformStall}::int
                )
              END,
              CASE type
                WHEN 'hub_reason' THEN ${hubStall}::int
                ELSE 0
              END
            )`;
        const lastActivity = tx`GREATEST(
              started_at,
              COALESCE((SELECT max(e.created_at) FROM events e WHERE e.job_id = jobs.id), started_at)
            )`;
        const bothExpired = tx`(lease_expires_at IS NOT NULL AND lease_expires_at < now() AND ${executionTimeoutDue(tx)})`;
        const leaseLive = tx`(
              lease_expires_at IS NOT NULL
              AND lease_expires_at > now()
            )`;
        const inflightBudget = tx`GREATEST(
              ${floorSec}::int * ${inflightMultiplier}::int,
              ${inflightMin}::int
            )::int * interval '1 second'`;
        // #1304：只认权威信号。payload 的 runtime_activity 由两相无节流写入，而
        // 「最后一条 tool.call.* 事件是否 started」是派生信号：completed 曾被 20s
        // 节流吞掉，97.7% 的 Job 因此被永久判成「有工具在飞」，普通停滞收口 14 天 0 次。
        // 清理资格与原因归类分开（#1306 评审）：工具超时分支要求有效租约 + 存在工具信号
        // + 信号自身已超预算；不满足时由普通停滞兜底，旧信号不会让任务永久无人清理。
        // 时间字段可能来自历史脏数据：用 pg_input_is_valid 校验后再转换，坏值视为
        // 「没有可信时间」退回 started_at，绝不让整个清理事务因一条坏行回滚。
        // 信号是否存在（不看年龄）：用于把「工具一直没结束」与「完全没产出」分开计数。
        const inflightSignal = tx`(
                NULLIF(payload_json #>> '{runtime_activity,inflight_tool}', '') IS NOT NULL
              )`;
        // 可信标记时间：只认绝对 ISO 时间并校验；坏值（缺失、'now'、'infinity'）算
        // 「没有可信时间」，不退回 started_at，也不得把工具挂死当成「已在飞」。
        // 可信 = 可解析 + 可归属本次执行：必须落在 [started_at, now()] 之间。
        // 任务启动前的旧标记不能证明本次工具在跑；未来时间也不得阻止普通清理。
        // 转换只能出现在受保护的 THEN 里：AND 没有短路顺序保证，把 ::timestamptz 写进
        // WHEN 条件时，一条坏行仍然会让整个清理事务回滚（评审 r7）。这里先算出「可解析
        // 的时间值」，再在外层用它的结果做区间比较。
        const parsedMarkerAt = tx`(
                CASE
                  WHEN payload_json #>> '{runtime_activity,at}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]'
                    AND pg_input_is_valid(payload_json #>> '{runtime_activity,at}', 'timestamptz')
                    THEN (payload_json #>> '{runtime_activity,at}')::timestamptz
                END
              )`;
        const trustedMarkerAt = tx`(
                CASE
                  WHEN ${parsedMarkerAt} BETWEEN started_at AND now() THEN ${parsedMarkerAt}
                END
              )`;
        // 「是否延长等待」：只有 marker 存在 + 可信时间且该时间仍在 in-flight 预算内的行，
        // 才准许比普通停滞阈值再多等一轮。旧标记（可信但已过预算）或坏值/缺时间一律不延长。
        const inflightSignalFresh = tx`(
                ${inflightSignal}
                AND ${trustedMarkerAt} IS NOT NULL
                AND ${trustedMarkerAt} + ${inflightBudget} > now()
              )`;
        // 先收口挂死工具（独立稳定原因），再走普通停滞判定；已 failed 的行不会在
        // 第二条 UPDATE 里再次匹配 status='running'。
        // #1304 跟进：判据从「信号未过预算」改成「信号存在」。信号过期或不可信只说明
        // 我们不知道它何时停止，仍然是「工具有始无终」，不能被记成普通停滞。
        const inflightStalled = await executeIsolatedReapBatch(
          tx,
          "stalled_execution",
          async (batchTx) => (await batchTx`
            WITH due(due_id) AS (
              SELECT id FROM jobs
              WHERE status = 'running'
                AND started_at IS NOT NULL
                AND ${configuredSec}::int > 0
                AND ${leaseLive}
                AND ${inflightSignal}
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                -- 「能否确认是工具超时」必须由可信标记时间证明；坏值/缺时间不得写成
                -- 「已确认工具超时」（#1306 评审）。
                AND ${trustedMarkerAt} IS NOT NULL
                -- 刚写入的标记不能立刻算成「工具超时」：标记自身也要超过预算，
                -- 否则一次心跳/新工具启动就会被误记成确认超时（评审 r6）。
                AND ${trustedMarkerAt} + ${inflightBudget} < now()
                AND ${lastActivity} + ${inflightBudget} < now()
              ORDER BY started_at ASC, id ASC
              LIMIT ${REAPER_BATCH_LIMIT}
              FOR UPDATE OF jobs SKIP LOCKED
            )
            UPDATE jobs SET status = 'failed', finished_at = now(),
                            lease_expires_at = NULL, heartbeat_at = NULL,
                            error = COALESCE(NULLIF(error, ''), '')
                              || CASE WHEN COALESCE(NULLIF(error, ''), '') = '' THEN '' ELSE E'\n' END
                              || ${INFLIGHT_TOOL_STALL_ERROR}
                              || '；tool=' || COALESCE(NULLIF(payload_json #>> '{runtime_activity,inflight_tool}', ''), 'unknown')
                              || '；signal_at=' || COALESCE(payload_json #>> '{runtime_activity,at}', 'unknown')
            FROM due
            WHERE jobs.id = due.due_id
              AND jobs.status = 'running'
              AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
              AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
            RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at, ${trustedMarkerAt} AS signal_at, ${lastActivity} AS last_activity_at,
              EXTRACT(EPOCH FROM ${inflightBudget})::int AS budget_sec`) as unknown as Record<string, unknown>[],
          async (rowTx, id) => {
            const [row] = await rowTx`
              WITH due(due_id) AS (
                SELECT id FROM jobs
                WHERE id = ${id}
                  AND status = 'running'
                  AND started_at IS NOT NULL
                  AND ${configuredSec}::int > 0
                  AND ${leaseLive}
                  AND ${inflightSignal}
                  AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                  AND ${trustedMarkerAt} IS NOT NULL
                  AND ${trustedMarkerAt} + ${inflightBudget} < now()
                  AND ${lastActivity} + ${inflightBudget} < now()
                FOR UPDATE OF jobs SKIP LOCKED
              )
              UPDATE jobs SET status = 'failed', finished_at = now(),
                              lease_expires_at = NULL, heartbeat_at = NULL,
                              error = COALESCE(NULLIF(error, ''), '')
                                || CASE WHEN COALESCE(NULLIF(error, ''), '') = '' THEN '' ELSE E'\n' END
                                || ${INFLIGHT_TOOL_STALL_ERROR}
                                || '；tool=' || COALESCE(NULLIF(payload_json #>> '{runtime_activity,inflight_tool}', ''), 'unknown')
                                || '；signal_at=' || COALESCE(payload_json #>> '{runtime_activity,at}', 'unknown')
              FROM due
              WHERE jobs.id = due.due_id
                AND jobs.status = 'running'
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
              RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at, ${trustedMarkerAt} AS signal_at, ${lastActivity} AS last_activity_at,
                EXTRACT(EPOCH FROM ${inflightBudget})::int AS budget_sec`;
            return (row as Record<string, unknown> | undefined) ?? null;
          },
          async (settleTx, row) => {
            await recordJobStatusTransitionAudit(settleTx, {
              jobId: String(row.id),
              projectId: (row.project_id as string | null) ?? null,
              fromStatus: "running",
              toStatus: "failed",
              trigger: "reaper",
              reason: INFLIGHT_TOOL_STALL_REASON,
            });
            await settleStoppedJobWithCompletionEvidence(
              settleTx,
              row,
              "failed",
              { reason: INFLIGHT_TOOL_STALL_REASON, signal_at: (row.signal_at as Date).toISOString(),
                last_activity_at: (row.last_activity_at as Date).toISOString(), budget_sec: row.budget_sec,
                process_liveness: "unknown" },
              INFLIGHT_TOOL_STALL_ERROR,
              "reaper",
              "stalled",
            );
          },
        );
        const result = await executeIsolatedReapBatch(
          tx,
          "stalled_execution",
          async (batchTx) => batchTx<Record<string, unknown>[]>`
            WITH due(due_id) AS (
              SELECT id FROM jobs
              WHERE status = 'running'
                AND started_at IS NOT NULL
                AND ${configuredSec}::int > 0
                AND NOT ${bothExpired}
                AND ${lastActivity} + ${floorSec}::int * interval '1 second' < now()
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                -- #1304 评审：清理资格与原因归类分开。有效租约 + 有工具信号的行属于「工具在飞」：
                -- 未超预算由上面的分支继续等，超预算由上一段记成工具超时；租约过期/为空但留下
                -- 旧信号的行没有 owner 可等，必须由普通停滞兜底，否则永远没人清理。
                AND NOT (${leaseLive} AND ${inflightSignalFresh})
              ORDER BY started_at ASC, id ASC
              LIMIT ${REAPER_BATCH_LIMIT}
              FOR UPDATE OF jobs SKIP LOCKED
            )
            UPDATE jobs SET status = 'failed', finished_at = now(),
                            lease_expires_at = NULL, heartbeat_at = NULL,
                            error = COALESCE(NULLIF(error, ''), '')
                              || CASE WHEN COALESCE(NULLIF(error, ''), '') = '' THEN '' ELSE E'\n' END
                              || '产出停滞（Reaper 判定）'
            FROM due
            WHERE jobs.id = due.due_id
              AND jobs.status = 'running'
              AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
              AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
            RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`,
          async (rowTx, id) => {
            const [row] = await rowTx`
              WITH due(due_id) AS (
                SELECT id FROM jobs
                WHERE id = ${id}
                  AND status = 'running'
                  AND started_at IS NOT NULL
                  AND ${configuredSec}::int > 0
                  AND NOT ${bothExpired}
                  AND ${lastActivity} + ${floorSec}::int * interval '1 second' < now()
                  AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
                  AND NOT (${leaseLive} AND ${inflightSignalFresh})
                FOR UPDATE OF jobs SKIP LOCKED
              )
              UPDATE jobs SET status = 'failed', finished_at = now(),
                              lease_expires_at = NULL, heartbeat_at = NULL,
                              error = COALESCE(NULLIF(error, ''), '')
                                || CASE WHEN COALESCE(NULLIF(error, ''), '') = '' THEN '' ELSE E'\n' END
                                || '产出停滞（Reaper 判定）'
              FROM due
              WHERE jobs.id = due.due_id
                AND jobs.status = 'running'
                AND NOT EXISTS (SELECT 1 FROM job_attempts a WHERE a.job_id = jobs.id AND a.status = 'succeeded')
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = jobs.id AND e.type = 'done')
              RETURNING jobs.id, jobs.sandbox_id, jobs.project_id, EXTRACT(EPOCH FROM jobs.finished_at)::text AS terminal_at`;
            return (row as Record<string, unknown> | undefined) ?? null;
          },
          async (settleTx, row) => {
            await recordJobStatusTransitionAudit(settleTx, {
              jobId: String(row.id),
              projectId: (row.project_id as string | null) ?? null,
              fromStatus: "running",
              toStatus: "failed",
              trigger: "reaper",
              reason: "reaper_stall",
            });
            await settleStoppedJobWithCompletionEvidence(
              settleTx,
              row,
              "failed",
              { reason: "reaper_stall" },
              "产出停滞（Reaper 判定）",
              "reaper",
              "stalled",
            );
          },
        );
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        const reaped = rows([...inflightStalled, ...result] as unknown as JobLifecycleRow[]);
        // #1543：软超时只预警通道（tool_quiet）。严格位于 [toolQuietAlertSec, inflightBudget) 区间；
        // 只写 payload_json.runtime_activity 标记，不写 events（避免刷新 lastActivity）、不杀 Job、不唤醒 Hub。
        const softAlertSec = tx`LEAST(
              GREATEST(${floorSec}::int, FLOOR(GREATEST(${floorSec}::int * ${inflightMultiplier}::int, ${inflightMin}::int)::double precision * ${TOOL_QUIET_ALERT_RATIO}::double precision)::int),
              GREATEST(${floorSec}::int * ${inflightMultiplier}::int, ${inflightMin}::int) - 1
            )`;
        const softAlertWindow = tx`${softAlertSec}::int * interval '1 second'`;
        const quietRows = await tx`
          WITH due(due_id) AS (
            SELECT id FROM jobs
            WHERE status = 'running'
              AND started_at IS NOT NULL
              AND ${configuredSec}::int > 0
              AND ${leaseLive}
              AND ${inflightSignal}
              AND ${trustedMarkerAt} IS NOT NULL
              AND ${trustedMarkerAt} + ${softAlertWindow} <= now()
              AND ${lastActivity} + ${softAlertWindow} <= now()
              AND ${trustedMarkerAt} + ${inflightBudget} > now()
              AND ${lastActivity} + ${inflightBudget} > now()
              AND COALESCE(payload_json #>> '{runtime_activity,tool_quiet_alerted_for_at}', '')
                  <> COALESCE(payload_json #>> '{runtime_activity,at}', '')
            ORDER BY started_at ASC, id ASC
            LIMIT ${REAPER_BATCH_LIMIT}
            FOR UPDATE OF jobs SKIP LOCKED
          )
          UPDATE jobs
          SET payload_json = jsonb_set(
                jsonb_set(
                  payload_json,
                  '{runtime_activity,tool_quiet_alerted_for_at}',
                  to_jsonb(COALESCE(payload_json #>> '{runtime_activity,at}', '')),
                  true
                ),
                '{runtime_activity,tool_quiet_alert}',
                jsonb_build_object(
                  'code', ${TOOL_QUIET_ALERT_CODE}::text,
                  'tool', COALESCE(NULLIF(payload_json #>> '{runtime_activity,inflight_tool}', ''), 'unknown'),
                  'signal_at', payload_json #>> '{runtime_activity,at}',
                  'alerted_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'alert_sec', ${softAlertSec}::int,
                  'budget_sec', EXTRACT(EPOCH FROM ${inflightBudget})::int
                ),
                true
              )
          FROM due
          WHERE jobs.id = due.due_id
          RETURNING id, payload_json #>> '{runtime_activity,inflight_tool}' AS tool, ${softAlertSec}::int AS alert_sec`;
        for (const row of quietRows) {
          inc("job_tool_quiet_alerts_total");
          console.warn(`[reaper] ${TOOL_QUIET_ALERT_CODE} job=${String(row.id)} tool=${String(row.tool ?? "unknown")} alert_sec=${String(row.alert_sec)} (alert-only)`);
        }
        return reaped;
      });
    },

    /**
     * #1074: the human response window is an overdue marker, never an execution
     * deadline. Resource destruction is separately fenced by the owning Attempt.
     */
    async reapWaitingHumanTimeout(waitingHumanSec) {
      const budget = Number.isSafeInteger(waitingHumanSec) ? waitingHumanSec : 0;
      if (budget <= 0) return [];
      await atomically(async (tx) => {
        await tx`UPDATE human_requests r SET overdue_at=clock_timestamp()
          FROM jobs j WHERE j.id=r.job_id AND j.status='waiting_human'
            AND r.status='open' AND r.overdue_at IS NULL
            AND r.created_at+(${budget}::int*interval '1 second')<clock_timestamp()`;
      });
      return [];
    },

    /**
     * 启动恢复：只有明确处于 preparing 且没有任何效果记录的 Attempt 才能回到
     * pending。只有审计的 PTY 后继和外部效果未知的 Attempt 进入 orphan。
     */
    async reconcileProvisioning() {
      return atomically(async (tx) => {
        const candidates = await tx`
          SELECT j.id, j.type, j.status, j.sandbox_id, j.agent_snapshot_json, a.id AS attempt_id, a.phase,
                 EXISTS (
                   SELECT 1 FROM job_attempt_effects e
                    WHERE e.attempt_id = a.id
                 ) AS has_effect
            FROM jobs j
            LEFT JOIN job_attempts a
              ON a.job_id = j.id AND a.status = 'active'
           WHERE j.status IN ('claimed','provisioning')
           FOR UPDATE OF j`;
        const requeued: Record<string, unknown>[] = [];
        const orphanedRows: Record<string, unknown>[] = [];
        for (const row of candidates) {
          const jobId = String(row.id);
          const preparingWithoutEffects = Boolean(row.attempt_id)
            && row.phase === "preparing"
            && row.has_effect === false
            && !row.sandbox_id;
          const statusSummaryInterrupted = preparingWithoutEffects && row.type === PLATFORM_STATUS_SUMMARY;
          const ptyRecoveryDenied = preparingWithoutEffects && !statusSummaryInterrupted
            && await hasPtyRecoveryReceipt(tx, jobId, String(row.attempt_id));
          let budgetError: GatewayRequestBudgetError | null = null;
          if (preparingWithoutEffects && !statusSummaryInterrupted && !ptyRecoveryDenied
            && hasValidFrozenGatewayRequestBudget(row.agent_snapshot_json)) {
            try { await ensureGatewayRequestBudget(tx as unknown as typeof sql, jobId, row.agent_snapshot_json); }
            catch (error) { if (error instanceof GatewayRequestBudgetError) budgetError = error; else throw error; }
          }
          const recoveryDenied = ptyRecoveryDenied || statusSummaryInterrupted || budgetError !== null;
          if (preparingWithoutEffects && !recoveryDenied) {
            const [reset] = await tx`
              UPDATE jobs SET status = 'pending', claimed_at = NULL, lease_expires_at = NULL
               WHERE id = ${jobId} AND status IN ('claimed','provisioning')
               RETURNING id, status, project_id`;
            if (reset) {
              await recordJobStatusTransitionAudit(tx, {
                jobId: String(reset.id),
                projectId: (reset.project_id as string | null) ?? null,
                fromStatus: String(row.status ?? "provisioning"),
                toStatus: "pending",
                trigger: "reconcile",
                reason: "provision_requeue_no_effect",
              });
              await markAttemptInterrupted(tx, jobId, "调度器重启（provision 尚未产生效果）");
              requeued.push(reset as Record<string, unknown>);
            }
            continue;
          }

          const error = statusSummaryInterrupted ? "PLATFORM_STATUS_SUMMARY_INTERRUPTED_AFTER_CLAIM"
            : ptyRecoveryDenied ? PTY_RECOVERY_EXECUTION_UNAUTHORIZED
            : budgetError ? budgetError.message : "调度器重启（provision 外部效果状态未知）";
          const reason = statusSummaryInterrupted ? "platform_status_summary_interrupted_after_claim"
            : ptyRecoveryDenied ? "pty_recovery_execution_unauthorized"
            : budgetError ? budgetError.code.toLowerCase() : "provision_effect_unknown";
          const [orphaned] = await tx`
            UPDATE jobs SET status = 'orphan', finished_at = now(),
              error = CASE WHEN ${recoveryDenied}::boolean THEN ${error} ELSE COALESCE(error, ${error}) END,
              claimed_at = NULL, lease_expires_at = NULL, heartbeat_at = NULL
             WHERE id = ${jobId} AND status IN ('claimed','provisioning')
             RETURNING id, status, sandbox_id, type, canvas_id, project_id, priority, error, agent_snapshot_json,
               ${recoveryDenied}::boolean AS recovery_denied`;
          if (orphaned) {
            await recordJobStatusTransitionAudit(tx, {
              jobId: String(orphaned.id),
              projectId: (orphaned.project_id as string | null) ?? null,
              fromStatus: String(row.status ?? "provisioning"),
              toStatus: "orphan",
              trigger: "reconcile",
              reason,
            });
            await settleStoppedJob(
              tx,
              jobId,
              "orphan",
              { reason, phase: row.phase ?? "missing_attempt" },
              error, "orphan_reconcile",
            );
            orphanedRows.push(orphaned as Record<string, unknown>);
          }
        }
        return {
          requeued: rows(requeued as JobLifecycleRow[]),
          orphaned: rows(orphanedRows as JobLifecycleRow[]),
        } satisfies ProvisionReconcileResult;
      });
    },

    /** 启动对账恢复：running -> orphan，并记录重启证据与未结算完成回执。 */
    async reconcileRunning() {
      return atomically(async (tx) => {
        const result = await tx`
          UPDATE jobs SET status = 'orphan', finished_at = now(),
                          lease_expires_at = NULL, heartbeat_at = NULL,
                          error = COALESCE(error, '') || '调度器重启（执行中断）'
          WHERE status = 'running'
          RETURNING id, sandbox_id, type, canvas_id, project_id, priority, error, agent_snapshot_json`;
        for (const row of result) {
          await recordJobStatusTransitionAudit(tx, {
            jobId: String(row.id),
            projectId: (row.project_id as string | null) ?? null,
            fromStatus: "running",
            toStatus: "orphan",
            trigger: "reconcile",
            reason: "scheduler_restart",
          });
          await settleStoppedJobWithCompletionEvidence(
            tx,
            row as Record<string, unknown>,
            "orphan",
            { reason: "scheduler_restart", result: "执行上下文丢失" },
            "调度器重启（执行中断）",
            "orphan_reconcile",
          );
        }
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        return rows(result as unknown as JobLifecycleRow[]);
      });
    },

    /** 单 Job 取消：只处理活动状态，并清理 lease/heartbeat 元数据。 */
    async cancelJob(jobId, error) {
      const row = await atomically(async (tx) => {
        await tx`SELECT id FROM jobs WHERE id = ${jobId} FOR NO KEY UPDATE`;
        await requestAttemptCancel(tx, jobId, error);
        const [row] = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id
              FROM jobs
             WHERE id = ${jobId} AND status IN ('pending','claimed','provisioning','running','waiting_human')
             FOR NO KEY UPDATE
          )
          UPDATE jobs SET status = 'cancelled', finished_at = now(),
            error = ${error}, lease_expires_at = NULL, heartbeat_at = NULL
          FROM prev
          WHERE jobs.id = prev.id AND jobs.status IN ('pending','claimed','provisioning','running','waiting_human')
          RETURNING jobs.id, jobs.status, jobs.sandbox_id, jobs.project_id, jobs.type, jobs.canvas_id, prev.prev_status`;
        if (row) {
          await recordJobStatusTransitionAudit(tx, {
            jobId: String(row.id),
            projectId: (row.project_id as string | null) ?? null,
            fromStatus: String(row.prev_status ?? "active"),
            toStatus: "cancelled",
            trigger: "control",
            reason: "cancel_job",
          });
          await settleStoppedJob(tx, jobId, "cancelled", { reason: error }, error, "cancelled");
        }
        return row ? (row as JobLifecycleRow) : null;
      });
      if (row) await interruptProvision(jobId);
      return row;
    },

    /**
     * 归档/删除和画布批量取消使用此操作。单个 UPDATE 是原子线性化点；调用方
     * 只对返回行执行沙箱、Token 和画布副作用。
     */
    async cancelJobsOnCanvas(canvasId, error, preserveExistingError = false, clearRuntimeMetadata = true) {
      const cancelled = await atomically(async (tx) => {
        const result = preserveExistingError
        ? clearRuntimeMetadata
          ? await tx`
              WITH prev AS (
                SELECT id, status AS prev_status FROM jobs
                WHERE canvas_id = ${canvasId}
                  AND status IN ('pending','claimed','provisioning','running','waiting_human')
                FOR NO KEY UPDATE
              )
              UPDATE jobs SET status = 'cancelled', finished_at = now(),
                error = COALESCE(error, 'task archived/deleted'),
                lease_expires_at = NULL, heartbeat_at = NULL
              FROM prev
              WHERE jobs.id = prev.id
                AND jobs.status IN ('pending','claimed','provisioning','running','waiting_human')
              RETURNING jobs.id, jobs.status, jobs.sandbox_id, jobs.project_id, jobs.type, jobs.canvas_id, prev.prev_status`
          : await tx`
              WITH prev AS (
                SELECT id, status AS prev_status FROM jobs
                WHERE canvas_id = ${canvasId}
                  AND status IN ('pending','claimed','provisioning','running','waiting_human')
                FOR NO KEY UPDATE
              )
              UPDATE jobs SET status = 'cancelled', finished_at = now(),
                error = COALESCE(error, 'task archived/deleted')
              FROM prev
              WHERE jobs.id = prev.id
                AND jobs.status IN ('pending','claimed','provisioning','running','waiting_human')
              RETURNING jobs.id, jobs.status, jobs.sandbox_id, jobs.project_id, jobs.type, jobs.canvas_id, prev.prev_status`
        : clearRuntimeMetadata
          ? await tx`
              WITH prev AS (
                SELECT id, status AS prev_status FROM jobs
                WHERE canvas_id = ${canvasId}
                  AND status IN ('pending','claimed','provisioning','running','waiting_human')
                FOR NO KEY UPDATE
              )
              UPDATE jobs SET status = 'cancelled', finished_at = now(),
                error = ${error}, lease_expires_at = NULL, heartbeat_at = NULL
              FROM prev
              WHERE jobs.id = prev.id
                AND jobs.status IN ('pending','claimed','provisioning','running','waiting_human')
              RETURNING jobs.id, jobs.status, jobs.sandbox_id, jobs.project_id, jobs.type, jobs.canvas_id, prev.prev_status`
          : await tx`
              WITH prev AS (
                SELECT id, status AS prev_status FROM jobs
                WHERE canvas_id = ${canvasId}
                  AND status IN ('pending','claimed','provisioning','running','waiting_human')
                FOR NO KEY UPDATE
              )
              UPDATE jobs SET status = 'cancelled', finished_at = now(), error = ${error}
              FROM prev
              WHERE jobs.id = prev.id
                AND jobs.status IN ('pending','claimed','provisioning','running','waiting_human')
              RETURNING jobs.id, jobs.status, jobs.sandbox_id, jobs.project_id, jobs.type, jobs.canvas_id, prev.prev_status`;
        for (const row of result) {
          await recordJobStatusTransitionAudit(tx, {
            jobId: String(row.id),
            projectId: (row.project_id as string | null) ?? null,
            fromStatus: String(row.prev_status ?? "active"),
            toStatus: "cancelled",
            trigger: "control",
            reason: "cancel_jobs_on_canvas",
          });
          await requestAttemptCancel(tx, String(row.id), error);
          await settleStoppedJob(tx, String(row.id), "cancelled", { reason: error }, error, "cancelled");
        }
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        return rows(result as unknown as JobLifecycleRow[]);
      });
      // An outer transaction has not committed when atomically() returns. Its owner
      // must invoke interruptProvision only after the real commit succeeds.
      if (!options.deferProvisionInterruption) {
        await Promise.all(cancelled.map((row) => interruptProvision(String(row.id))));
      }
      return cancelled;
    },

    /** 按冻结快照 ID 执行运行镜像撤销取消。 */
    async cancelJobsForRuntimeImageVersion(versionId, error) {
      const cancelled = await atomically(async (tx) => {
        const result = await tx`
          WITH prev AS (
            SELECT id, status AS prev_status, project_id FROM jobs
            WHERE runtime_image_version_id IS NOT NULL
              AND runtime_image_version_id = ${versionId}
              AND status IN ('pending','claimed','provisioning','running','waiting_human')
            FOR NO KEY UPDATE
          )
          UPDATE jobs SET status = 'cancelled', finished_at = now(),
            lease_expires_at = NULL, heartbeat_at = NULL, error = ${error}
          FROM prev
          WHERE jobs.id = prev.id
            AND jobs.status IN ('pending','claimed','provisioning','running','waiting_human')
          RETURNING jobs.id, jobs.sandbox_id, prev.project_id, prev.prev_status`;
        for (const row of result) {
          await recordJobStatusTransitionAudit(tx, {
            jobId: String(row.id),
            projectId: (row.project_id as string | null) ?? null,
            fromStatus: String(row.prev_status ?? "active"),
            toStatus: "cancelled",
            trigger: "control",
            reason: "runtime_image_revoked",
          });
          await requestAttemptCancel(tx, String(row.id), error);
          await settleStoppedJob(tx, String(row.id), "cancelled", { reason: error }, error, "runtime_image_revoked");
        }
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        return rows(result as unknown as JobLifecycleRow[]);
      });
      await Promise.all(cancelled.map((row) => interruptProvision(String(row.id))));
      return cancelled;
    },
  });
}

const defaultApplication = createSqlJobLifecycleApplication();

/** Scheduler-compatible application entry point retained for core callers. */
export async function transitionJob(
  jobId: string,
  to: string,
  patch: Record<string, unknown> = {},
): Promise<JobTransitionRow | null> {
  return defaultApplication.transitionJob(jobId, to, patch);
}
