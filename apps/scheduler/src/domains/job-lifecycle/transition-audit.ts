import type postgres from "postgres";
import { insertAuditLog, type InsertAuditLogEntry } from "../../audit.js";
import { inc } from "../../metrics.js";
import type { sql } from "../../db.js";
import type { SqlExecutor } from "../../db-types.js";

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
  tx: typeof sql,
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
    || (input.trigger === "dispatcher" && input.toStatus === "failed")
    || (input.trigger === "reconcile" && input.toStatus === "orphan");
  if (!terminal) {
    await insertAuditLog(tx, entry);
    return;
  }
  await insertTerminalAudit(tx, entry, {
    jobId: input.jobId, attemptId: input.attemptId, trigger: input.trigger, from: input.fromStatus, to: input.toStatus,
  });
}

/** 自动描述更新依赖审计才能撤销，必须与审计共用保存点。其他业务写入不在这里降级。 */
export async function insertTerminalAudit(
  tx: SqlExecutor & Partial<Pick<postgres.TransactionSql, "savepoint">>,
  entry: InsertAuditLogEntry & (
    | { action: "job.status_transition" | "job_token.revoke" | "finding.verify_gate" }
    | { action: "finding.verification_metadata.correct"; updateMetadata: (tx: SqlExecutor) => Promise<void> }
  ),
  context:
    | { jobId: string; trigger: JobStatusTransitionTrigger | "token_revoke" | "verify_gate"; attemptId?: string | null; from?: string; to?: string }
    | { jobId: string; trigger: "verify_metadata"; findingId: string },
): Promise<boolean> {
  if (!tx.savepoint) {
    if (entry.action === "finding.verification_metadata.correct") throw new Error("自动同步验证描述需要事务保存点");
    await insertAuditLog(tx, entry);
    return true;
  }
  let insertError: unknown;
  try {
    await tx.savepoint(async sp => {
      if (entry.action === "finding.verification_metadata.correct") await entry.updateMetadata(sp);
      // 成功释放保存点不会恢复 SET LOCAL；失败回滚则由 PostgreSQL 自动恢复。
      const [timeout] = await sp<{ ms: number }[]>`SELECT setting::int AS ms FROM pg_settings WHERE name='lock_timeout'`;
      const shorten = timeout.ms === 0 || timeout.ms > 50;
      if (shorten) await sp`SET LOCAL lock_timeout = '50ms'`;
      const written = await insertAuditLog(sp, entry).catch(error => { insertError = error; throw error; });
      if (!written.id) throw new Error("终态审计未返回写入凭证");
      if (shorten) await sp`SELECT set_config('lock_timeout', ${`${timeout.ms}ms`}, true)`;
    });
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    // 只处理审计 INSERT 的存储异常或锁等待；保存点、连接、权限、结构与业务拒绝均向上传播。
    if (error !== insertError || (code !== "XX000" && code !== "55P03" && code !== "53100" && code !== "58030")) throw error;
    inc("deepsonar_job_transition_audit_failures_total", { trigger: context.trigger });
    console.error("[scheduler] 终态审计写入失败", {
      ...context, action: entry.action, resourceId: entry.resourceId, projectId: entry.projectId, code,
    });
    return false;
  }
}
