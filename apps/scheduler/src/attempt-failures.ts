import { AttemptFailureCode, type AttemptRecovery } from "@deepsonar/shared-types";
import { sql } from "./db.js";
import { PROVISION_RETRY_REASON } from "./provision-retry-budget.js";
import { dashboardWindow, type DashboardWindow } from "./domains/dashboard/calendar.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./domains/job-lifecycle/replay-licence.js";

export const FAILURE_STATUSES = ["failed", "timeout", "orphan"] as const;

/** 只匹配同项目、同作业、同一失败执行及其直接后继。旧的作业级审计不补猜。 */
export function attemptFailureFacts(db: typeof sql, scope:
  | { projectId: string; jobId: string }
  | { projectId: string | null; window: DashboardWindow },
) {
  const { projectId } = scope;
  return db`
    SELECT a.id,
      CASE WHEN outcome.reason = ANY(${AttemptFailureCode.options}::text[]) THEN outcome.reason
           WHEN a.status IN ('timeout', 'orphan') THEN a.status ELSE 'other' END AS failure_code,
      CASE WHEN n.id IS NULL THEN NULL
           WHEN outcome.reason IN (${PROVISION_RETRY_REASON}, 'provision_admission_deferred') THEN 'auto_provision_retry'
           WHEN outcome.reason = 'deterministic_verify_fallback' THEN
             CASE WHEN a.status='failed' AND outcome.handoff_confirmed THEN 'auto_retry' END
           WHEN a.status='failed' AND j.type=${NATIVE_PLATFORM_STATUS_SUMMARY} AND a.attempt_no=1 AND EXISTS (
             SELECT 1 FROM audit_logs g
             WHERE g.project_id=j.project_id AND g.resource_type='job' AND g.resource_id=j.id::text
               AND g.actor_type='system' AND g.actor_id='scheduler' AND g.result='ok'
               AND g.action='job.recovery_resumed' AND g.after_json->>'schema'='deepsonar.pty-recovery/v1'
               AND g.after_json->>'job_id'=j.id::text AND g.after_json->>'attempt_id'=a.id::text
               AND g.after_json->'target_attempt_no'=to_jsonb(n.attempt_no)
           ) THEN 'auto_retry'
           WHEN outcome.retry_scheduled = 'true'::jsonb THEN 'auto_retry' END AS automatic,
      n.status AS next_status, m.source_id IS NOT NULL AS manual_rerun_after,
      EXISTS (SELECT 1 FROM job_attempts later WHERE later.job_id=a.job_id AND later.attempt_no>a.attempt_no) AS has_later
    FROM job_attempts a JOIN jobs j ON j.id=a.job_id
    CROSS JOIN LATERAL (
      SELECT NULLIF(btrim(a.outcome_json->>'reason', E' \\t\\n\\r'), '') AS primary_reason,
             NULLIF(btrim(a.state_json #>> '{outcome,reason}', E' \\t\\n\\r'), '') AS state_reason,
             a.outcome_json->'handoff_to_llm_verify' AS primary_handoff,
             a.state_json #> '{outcome,handoff_to_llm_verify}' AS state_handoff
    ) reasons
    CROSS JOIN LATERAL (
      SELECT COALESCE(primary_reason, state_reason) AS reason,
             -- 至少一份记录同时具备原因和布尔交接标记，另一份不能与之冲突。
             (primary_reason IS NULL OR state_reason IS NULL OR primary_reason=state_reason)
               AND (primary_handoff IS NULL OR state_handoff IS NULL OR primary_handoff=state_handoff)
               AND ((primary_reason IS NOT NULL AND primary_handoff='true'::jsonb)
                 OR (state_reason IS NOT NULL AND state_handoff='true'::jsonb)) AS handoff_confirmed,
             COALESCE(a.outcome_json->'retry_scheduled',
               CASE WHEN primary_reason IS NULL OR primary_reason=state_reason
                    THEN a.state_json #> '{outcome,retry_scheduled}' END) AS retry_scheduled
    ) outcome
    LEFT JOIN job_attempts n ON n.job_id=a.job_id AND n.attempt_no=a.attempt_no::bigint+1
    LEFT JOIN (
      SELECT DISTINCT project_id, resource_id, after_json->>'source_attempt_id' AS source_id,
             after_json->'target_attempt_no' AS target_no
      FROM audit_logs
      WHERE action IN ('job.rerun','job.rerun_current','job.resume') AND resource_type='job' AND result='ok'
        AND actor_type IN ('user','api_token','bootstrap_admin','internal') AND after_json->>'status'='pending'
        AND after_json ? 'source_attempt_id'
        AND (${projectId}::uuid IS NULL OR project_id=${projectId}::uuid)
        ${"jobId" in scope ? db`AND resource_id=${scope.jobId}` : db``}
    ) m ON m.project_id=j.project_id AND m.resource_id=j.id::text
       AND m.source_id=a.id::text AND m.target_no=to_jsonb(n.attempt_no)
    WHERE a.status=ANY(${FAILURE_STATUSES}::text[])
      AND (${projectId}::uuid IS NULL OR j.project_id=${projectId}::uuid)
      ${"jobId" in scope ? db`AND a.job_id=${scope.jobId}`
        : db`AND a.finished_at BETWEEN ${scope.window.last7Start} AND ${scope.window.now}`}`;
}

export interface AttemptFailureBucket {
  failure_code: AttemptFailureCode;
  recovery: AttemptRecovery;
  recovered: boolean;
  count: number;
}

/** 失败按执行计数。重跑已发生与重跑成功是两个事实，后者只认直接后继。 */
export async function loadAttemptFailures(projectId: string | null, window = dashboardWindow()) {
  return sql<AttemptFailureBucket[]>`
    WITH classified AS (
      SELECT failure_code, next_status,
        CASE WHEN automatic IS NOT NULL THEN automatic
             WHEN manual_rerun_after THEN 'manual_rerun'
             WHEN has_later THEN 'unknown' ELSE 'none' END AS recovery
      FROM (${attemptFailureFacts(sql, { projectId, window })}) facts
    )
    SELECT failure_code, recovery,
      recovery IN ('manual_rerun','auto_provision_retry','auto_retry') AND next_status IS NOT DISTINCT FROM 'succeeded' AS recovered,
      count(*)::int AS count
    FROM classified GROUP BY 1, 2, 3`;
}
