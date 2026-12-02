import { assertContinuationBudgetOwner, lockContinuationBudget } from "./continuation-budget.js";
import { getActiveAttempt } from "../job-attempt/index.js";
import { SharedAssetLifecycleConflictError } from "../../shared-asset-lifecycle.js";
import { sql } from "../../db.js";
import { assertPtyRecoveryExecutionAuthorized, UnauthorizedPtyRecoveryError } from "../job-lifecycle/auto-recovery.js";
import { canStartNativeStatusSummary, type NativeSummaryResume } from "../job-lifecycle/native-status-recovery.js";
import { assertHumanContinuationOwner } from "./human-checkpoint.js";
import { frozenSnapshotStaleDetail } from "./rerun.js";
import { assertRepairExecutionOwner, readRepairTokenBudget } from "../event-ingestion/repair-token-budget.js";

export async function hasHumanOrRepairBoundary(db:typeof sql,jobId:string) {
  const [crossJob] = await db`SELECT target_job_id FROM job_continuations WHERE target_job_id=${jobId}`;
  if (crossJob) return true;
  if(await readRepairTokenBudget(db,jobId)) return true;
  const [request]=await db`SELECT id FROM human_requests WHERE job_id=${jobId} LIMIT 1`;
  return !!request;
}

export async function assertContinuationExecutionOwner(db:typeof sql,jobId:string,attemptId:string) {
  await assertContinuationBudgetOwner(db, jobId);
  await assertRepairExecutionOwner(db,jobId,attemptId);
  await assertHumanContinuationOwner(db,jobId,attemptId);
}

export async function preflightHumanContinuation(job:Record<string,unknown>,attemptId:string) {
  const jobId=String(job.id);
  const [request]=await sql`SELECT id FROM human_requests WHERE job_id=${jobId} AND resumed_at IS NOT NULL LIMIT 1`;
  const [binding] = await sql`SELECT target_job_id FROM job_continuations WHERE target_job_id=${jobId}`;
  if(!request && !binding) return;
  await assertHumanContinuationOwner(sql,jobId,attemptId);
  if(await frozenSnapshotStaleDetail(sql,job)) throw new Error("HUMAN_CONTINUATION_SNAPSHOT_CHANGED");
}

/** 只锁定当前执行归属，供记录沙箱创建失败使用。 */
export async function lockProvisioningAttemptOwner(
  db: typeof sql, jobId: string, attemptId: string, phase: "preparing" | "provision.effect_pending",
): Promise<void> {
  await lockContinuationBudget(db, jobId);
  const [job] = await db`
    SELECT j.status, (SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) AS latest_attempt_id
    FROM jobs j WHERE j.id = ${jobId} FOR UPDATE OF j`;
  const attempt = await getActiveAttempt(db, jobId, true);
  if (job?.status !== "provisioning" || job.latest_attempt_id !== attemptId || attempt?.id !== attemptId
    || attempt.cancel_requested !== false || attempt.phase !== phase) {
    throw new SharedAssetLifecycleConflictError("stale_attempt");
  }
}

/** Job before Attempt; both provision admission and mount settlement fence the same owner. */
export async function lockCurrentProvisioningAttempt(
  db: typeof sql, jobId: string, attemptId: string, phase: "preparing" | "provision.effect_pending",
  nativeStatus?: { resume?: NativeSummaryResume },
): Promise<void> {
  await lockProvisioningAttemptOwner(db, jobId, attemptId, phase);
  if (nativeStatus) {
    if (!await canStartNativeStatusSummary(db, jobId, attemptId, nativeStatus.resume, true)) {
      throw new UnauthorizedPtyRecoveryError();
    }
  } else await assertPtyRecoveryExecutionAuthorized(db, jobId, attemptId);
}
