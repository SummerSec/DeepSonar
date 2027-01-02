import type postgres from "postgres";
import { insertAuditLog } from "../../audit.js";
import { inc } from "../../metrics.js";
import type { sql } from "../../db.js";

export type JobStatusTransitionTrigger =
  | "finalize"
  | "reaper"
  | "dispatcher"
  | "executor"
  | "lifecycle"
  | "reconcile"
  | "control"
  | "recovery";

export interface JobStatusTransitionAuditInput {
  jobId: string;
  projectId?: string | null;
  fromStatus: string;
  toStatus: string;
  trigger: JobStatusTransitionTrigger;
  reason: string;
  attemptId?: string | null;
}

export async function recordJobStatusTransitionAudit(
  tx: typeof sql & Partial<Pick<postgres.TransactionSql, "savepoint">>,
  input: JobStatusTransitionAuditInput,
): Promise<void> {
  const actorId = `scheduler:${input.trigger}`;
  const before = { status: input.fromStatus };
  const after = {
    job_id: input.jobId,
    from_status: input.fromStatus,
    to_status: input.toStatus,
    trigger: input.trigger,
    reason: input.reason,
    attempt_id: input.attemptId ?? null,
    recorded_at: new Date().toISOString(),
  };
  const entry = {
    actorType: "system",
    actorId,
    action: "job.status_transition",
    projectId: input.projectId ?? null,
    resourceType: "job",
    resourceId: input.jobId,
    before,
    after,
    result: "ok",
    errorCode: null,
  } as const;
  const terminal = input.trigger === "finalize" || input.trigger === "reaper"
    || (input.trigger === "dispatcher" && input.toStatus === "failed");
  if (!terminal || !tx.savepoint) {
    await insertAuditLog(tx, entry);
    return;
  }
  // 只隔离状态旁证。用子事务句柄执行，写入失败时恢复父事务；父事务回滚也不会留下虚假终态。
  try {
    await tx.savepoint(async sp => {
      // 预取 INSERT 本来就需要的锁，维护期间不让每个任务排队等待锁超时。
      await sp`LOCK TABLE audit_logs IN ROW EXCLUSIVE MODE NOWAIT`;
      await insertAuditLog(sp, entry);
    });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (!/^[0-9A-Z]{5}$/u.test(code)) throw error;
    inc("deepsonar_job_transition_audit_failures_total", { trigger: input.trigger });
    console.error("[scheduler] job.status_transition 写入失败", {
      jobId: input.jobId, attemptId: input.attemptId, trigger: input.trigger,
      from: input.fromStatus, to: input.toStatus, code,
    });
  }
}
