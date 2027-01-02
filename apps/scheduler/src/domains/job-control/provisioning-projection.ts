import { globalRules } from "../../core.js";
import type { sql } from "../../db.js";
import { provisionCopyDue } from "../job-lifecycle/provision-copy-clock.js";

/** 运行租约在准备结束后才签发。详情与诊断按 Reaper 的准备时钟判断当前尝试是否超期。 */
export async function readLiveProvisioningAttemptId(db: typeof sql, jobId: string, status: string): Promise<string | null> {
  if (status !== "provisioning") return null;
  const [row] = await db<{
    id: string; claimed_at: Date; state_json: Record<string, unknown>; budget_sec: unknown; observed_at: Date;
  }[]>`SELECT a.id, j.claimed_at, a.state_json, clock_timestamp() AS observed_at,
      j.agent_snapshot_json #> '{runtime_knobs,provision_timeout_sec}' AS budget_sec
    FROM jobs j JOIN job_attempts a ON a.job_id=j.id AND a.status='active'
    WHERE j.id=${jobId} AND j.status='provisioning' AND j.claimed_at <= clock_timestamp()`;
  if (!row) return null;
  const budgetSec = row.budget_sec ?? (await globalRules(db)).provisionTimeoutSec;
  if (typeof budgetSec !== "number" || !Number.isSafeInteger(budgetSec) || budgetSec <= 0) return null;
  return provisionCopyDue({ claimedAt: row.claimed_at, attemptState: row.state_json, budgetSec, now: row.observed_at })
    ? null : row.id;
}
