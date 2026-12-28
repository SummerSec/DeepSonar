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

/**
 * 在当前数据库事务内写入不可变的 Job 状态转换审计记录。
 * 复用现有 `audit_logs` 表，不额外建表；使用参数化 VALUES 语句以兼容真实 PostgreSQL 与单测 SQL stub。
 */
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
  await tx`
    INSERT INTO audit_logs (
      actor_type,
      actor_id,
      action,
      project_id,
      resource_type,
      resource_id,
      before_json,
      after_json,
      result,
      error_code
    ) VALUES (
      'system',
      ${actorId},
      'job.status_transition',
      ${input.projectId ?? null},
      'job',
      ${input.jobId},
      ${tx.json(before as never)},
      ${tx.json(after as never)},
      'ok',
      NULL
    )`;
}
