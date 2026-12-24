import { recordDurableSystemAudit } from "../../audit.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { markAttemptInterrupted, settleAttemptTerminal } from "../job-attempt/index.js";
import { createSqlJobLifecycleApplication } from "./application.js";

export const PLATFORM_STATUS_SUMMARY = "platform_status_summary";
const REGISTERED = "job.platform_status_registered";
const CHECKPOINT = "job.platform_status_checkpoint";
const RESUME = "job.platform_status_resume";
const COMPLETED = "job.platform_status_completed";
const REJECTED = "PLATFORM_STATUS_SUMMARY_UNAUTHORIZED";

type Owner = { id: string; project_id: string; attempt_id: string; attempt_no: number;
  deadline: Date; clock_attempt_id: string | null; used_ms: string };
type Checkpoint = { id: string; attempt_id: string; used_ms: string; pending: number; running: number };

/** 内核入口只接收项目身份。任务不会获取模型、沙箱、工具或外部数据。 */
export async function enqueuePlatformStatusSummary(projectId: string): Promise<string> {
  return sql.begin(async raw => {
    const tx = asSqlExecutor(raw);
    const [job] = await tx<{ id: string; deadline: Date }[]>`
      INSERT INTO jobs(project_id,type,timeout_sec,execution_deadline_at,agent_snapshot_json)
      SELECT id,${PLATFORM_STATUS_SUMMARY},60,clock_timestamp()+interval '60 seconds','{}'::jsonb
      FROM projects WHERE id=${projectId} AND status='active'
      RETURNING id,execution_deadline_at AS deadline`;
    if (!job) throw new Error(REJECTED);
    await tx`INSERT INTO job_execution_clocks(job_id,budget_ms) VALUES (${job.id},60000)`;
    await recordDurableSystemAudit({ action: REGISTERED, projectId, resourceType: "job", resourceId: job.id,
      after: { deadline: job.deadline.toISOString(), budget_ms: "60000" } }, tx);
    return job.id;
  });
}

async function lockOwner(tx: typeof sql, jobId: string, status: string): Promise<Owner | undefined> {
  const [job] = await tx<Owner[]>`
    SELECT j.id,j.project_id,j.execution_deadline_at AS deadline,a.id AS attempt_id,a.attempt_no,
      c.attempt_id AS clock_attempt_id,c.used_ms::text
    FROM jobs j JOIN projects p ON p.id=j.project_id AND p.status='active'
    JOIN job_attempts a ON a.job_id=j.id AND a.status='active' AND NOT a.cancel_requested
    JOIN job_execution_clocks c ON c.job_id=j.id AND c.active_since IS NULL AND c.budget_ms>c.used_ms
    JOIN audit_logs r ON r.project_id=j.project_id AND r.resource_type='job' AND r.resource_id=j.id::text
      AND r.action=${REGISTERED} AND r.actor_type='system' AND r.actor_id='scheduler' AND r.result='ok'
      AND r.after_json->>'budget_ms'=c.budget_ms::text
      AND r.after_json->>'deadline'=to_char(j.execution_deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    WHERE j.id=${jobId} AND j.type=${PLATFORM_STATUS_SUMMARY} AND j.status=${status}
      AND j.execution_deadline_at>clock_timestamp() AND j.canvas_id IS NULL AND j.parent_job_id IS NULL
      AND j.finding_id IS NULL AND j.budget_owner_job_id IS NULL AND j.budget_execution_job_id IS NULL
      AND j.sandbox_id IS NULL AND j.agent_snapshot_json='{}'::jsonb AND j.payload_json='{}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id)
      AND NOT EXISTS (SELECT 1 FROM worker_sandbox_leases w WHERE w.job_id=j.id::text)
      AND NOT EXISTS (SELECT 1 FROM job_tokens t WHERE t.job_id=j.id AND t.status='active')
      AND NOT EXISTS (SELECT 1 FROM job_capability_tokens t WHERE t.job_id=j.id AND t.revoked_at IS NULL)
    FOR UPDATE OF j,a,c`;
  return job;
}

async function readCheckpoint(tx: typeof sql, owner: Owner): Promise<Checkpoint | undefined> {
  const rows = await tx<(Omit<Checkpoint, "pending" | "running"> & { pending: unknown; running: unknown })[]>`
    SELECT c.id::text,c.after_json->>'attempt_id' AS attempt_id,c.after_json->>'used_ms' AS used_ms,
      c.after_json->'pending' AS pending,c.after_json->'running' AS running
    FROM audit_logs c JOIN job_attempts a ON a.job_id=${owner.id} AND a.attempt_no=1
      AND a.id::text=c.after_json->>'attempt_id'
    WHERE c.project_id=${owner.project_id} AND c.resource_type='job' AND c.resource_id=${owner.id}
      AND c.actor_type='system' AND c.actor_id='scheduler' AND c.result='ok' AND c.action=${CHECKPOINT}
      AND c.after_json->>'used_ms'=${owner.used_ms}
      AND c.after_json->>'deadline'=${owner.deadline.toISOString()}
    LIMIT 2`;
  const [checkpoint] = rows;
  if (rows.length !== 1 || !checkpoint || checkpoint.attempt_id !== owner.clock_attempt_id) return;
  const { pending, running } = checkpoint;
  if (typeof pending !== "number" || typeof running !== "number"
    || !Number.isSafeInteger(pending) || !Number.isSafeInteger(running) || pending < 0 || running < 0) return;
  return { ...checkpoint, pending, running };
}

async function enterRunning(tx: typeof sql, jobId: string) {
  const lifecycle = createSqlJobLifecycleApplication(tx);
  if (!await lifecycle.transitionJob(jobId, "provisioning")
    || !await lifecycle.transitionJob(jobId, "running", { started_at: new Date() })) throw new Error(REJECTED);
}

/** 事务提交时封存第一阶段的只读结果。恢复只消费该结果。 */
export async function capturePlatformStatusSummary(jobId: string, attemptId: string): Promise<void> {
  await sql.begin(async raw => {
    const tx = asSqlExecutor(raw);
    const owner = await lockOwner(tx, jobId, "claimed");
    if (!owner || owner.attempt_id !== attemptId || owner.attempt_no !== 1
      || owner.clock_attempt_id !== null || owner.used_ms !== "0") throw new Error(REJECTED);
    await enterRunning(tx, jobId);
    const [counts] = await tx<{ pending: number; running: number }[]>`
      SELECT count(*) FILTER (WHERE status='pending')::int AS pending,
        count(*) FILTER (WHERE status='running')::int AS running
      FROM jobs WHERE project_id=${owner.project_id} AND id<>${jobId}`;
    const [clock] = await tx<{ used_ms: string }[]>`
      WITH elapsed AS (SELECT GREATEST(1,
        FLOOR(EXTRACT(EPOCH FROM(clock_timestamp()-transaction_timestamp()))*1000)::bigint) AS ms)
      UPDATE job_execution_clocks SET used_ms=elapsed.ms,attempt_id=${attemptId},updated_at=clock_timestamp()
      FROM elapsed WHERE job_id=${jobId} AND elapsed.ms<=budget_ms
        AND clock_timestamp()<${owner.deadline} RETURNING used_ms::text`;
    if (!clock) throw new Error(REJECTED);
    await recordDurableSystemAudit({ action: CHECKPOINT, projectId: owner.project_id, resourceType: "job", resourceId: jobId,
      after: { attempt_id: attemptId, deadline: owner.deadline.toISOString(), used_ms: clock.used_ms, ...counts } }, tx);
  });
}

// Only this optional recovery path is bounded; ordinary boot reconciliation
// still sees every unprocessed running Job and closes it conservatively.
const BOOT_SUMMARY_LIMIT = 32;
const BOOT_SUMMARY_WINDOW_MS = 5_000;
export async function recoverPlatformStatusSummaries(): Promise<void> {
  const stopAt = performance.now() + BOOT_SUMMARY_WINDOW_MS;
  let candidates: { id: string }[];
  try {
    candidates = await sql.begin(async raw => {
      const tx = asSqlExecutor(raw);
      await tx`SET LOCAL statement_timeout = '1000ms'`;
      return await tx<{ id: string }[]>`
        SELECT id FROM jobs WHERE type=${PLATFORM_STATUS_SUMMARY} AND status='running'
        ORDER BY id LIMIT ${BOOT_SUMMARY_LIMIT}`;
    });
  } catch {
    console.error("[reconcile] 平台状态摘要候选读取失败；交由常规启动对账");
    return;
  }
  for (const { id } of candidates) {
    if (performance.now() >= stopAt) break;
    try {
      await sql.begin(async raw => {
        const tx = asSqlExecutor(raw);
        await tx`SET LOCAL lock_timeout = '250ms'`;
        await tx`SET LOCAL statement_timeout = '1000ms'`;
        const owner = await lockOwner(tx, id, "running");
        if (!owner || owner.attempt_no !== 1) return;
        const checkpoint = await readCheckpoint(tx, owner);
        if (!checkpoint || checkpoint.attempt_id !== owner.attempt_id) return;
        const lifecycle = createSqlJobLifecycleApplication(tx);
        if (!await lifecycle.transitionJob(id, "orphan")
          || !await markAttemptInterrupted(tx, id, "平台状态摘要断点已封存")
          || !await lifecycle.transitionJob(id, "pending", { claimed_at: null, started_at: null })) throw new Error(REJECTED);
        await recordDurableSystemAudit({ action: RESUME, projectId: owner.project_id, resourceType: "job", resourceId: id,
          after: { checkpoint_audit_id: checkpoint.id, attempt_id: checkpoint.attempt_id, target_attempt_no: 2 } }, tx);
      });
    } catch {
      // No retry or partial resume after a failed transaction.
      console.error(`[reconcile] 平台状态摘要 ${id} 续做事务失败；交由常规启动对账`);
    }
  }
}

export async function runPlatformStatusSummary(job: Record<string, unknown>, attempt: Record<string, unknown>): Promise<boolean> {
  if (job.type !== PLATFORM_STATUS_SUMMARY) return false;
  const jobId = String(job.id), attemptId = String(attempt.id), attemptNo = Number(attempt.attempt_no);
  if (attemptNo === 1) await capturePlatformStatusSummary(jobId, attemptId);
  await sql.begin(async raw => {
    const tx = asSqlExecutor(raw);
    const owner = await lockOwner(tx, jobId, attemptNo === 1 ? "running" : "claimed");
    if (!owner || owner.attempt_id !== attemptId || owner.attempt_no !== attemptNo) throw new Error(REJECTED);
    const checkpoint = await readCheckpoint(tx, owner);
    if (!checkpoint) throw new Error(REJECTED);
    if (attemptNo !== 1) {
      const [resume] = await tx`
        SELECT 1 FROM audit_logs r JOIN job_attempts a ON a.id=${checkpoint.attempt_id} AND a.status='interrupted'
        WHERE r.project_id=${owner.project_id} AND r.resource_type='job' AND r.resource_id=${jobId}
          AND r.actor_type='system' AND r.actor_id='scheduler' AND r.result='ok' AND r.action=${RESUME}
          AND r.after_json->>'checkpoint_audit_id'=${checkpoint.id} AND r.after_json->>'attempt_id'=a.id::text
          AND r.after_json->>'target_attempt_no'=${String(attemptNo)}`;
      if (attemptNo !== 2 || !resume) throw new Error(REJECTED);
      await enterRunning(tx, jobId);
    }
    const [charged] = await tx`
      WITH elapsed AS (SELECT GREATEST(1,
        FLOOR(EXTRACT(EPOCH FROM(clock_timestamp()-transaction_timestamp()))*1000)::bigint) AS ms)
      UPDATE job_execution_clocks SET used_ms=used_ms+elapsed.ms,attempt_id=${attemptId},updated_at=clock_timestamp()
      FROM elapsed WHERE job_id=${jobId} AND used_ms+elapsed.ms<=budget_ms
        AND clock_timestamp()<${owner.deadline} RETURNING job_id`;
    if (!charged || !await createSqlJobLifecycleApplication(tx).transitionJob(jobId, "succeeded", { finished_at: new Date() })
      || !await settleAttemptTerminal(tx, jobId, "succeeded", {
        summary: `待处理 ${checkpoint.pending}，运行中 ${checkpoint.running}。`, checkpoint_audit_id: checkpoint.id,
      })) throw new Error(REJECTED);
    await recordDurableSystemAudit({ action: COMPLETED, projectId: owner.project_id, resourceType: "job", resourceId: jobId,
      after: { attempt_id: attemptId, checkpoint_audit_id: checkpoint.id, pending: checkpoint.pending, running: checkpoint.running } }, tx);
  });
  return true;
}
