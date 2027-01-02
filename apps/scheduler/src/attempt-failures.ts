import { AttemptFailureCode, type AttemptRecovery } from "@deepsonar/shared-types";
import { sql } from "./db.js";
import { PROVISION_RETRY_REASON } from "./provision-retry-budget.js";
import { dashboardWindow, type DashboardWindow } from "./domains/dashboard/calendar.js";

export const FAILURE_STATUSES = ["failed", "timeout", "orphan"] as const;

/** 只匹配同项目、同作业、同一失败执行及其直接后继。旧的作业级审计不补猜。 */
export function attemptFailureFacts(db: typeof sql, scope:
  | { projectId: string; jobId: string }
  | { projectId: string | null; window: DashboardWindow },
) {
  const { projectId } = scope;
  return db`
    SELECT a.id,
      CASE WHEN a.outcome_json->>'reason' = ANY(${AttemptFailureCode.options}::text[]) THEN a.outcome_json->>'reason'
           WHEN a.status IN ('timeout', 'orphan') THEN a.status ELSE 'other' END AS failure_code,
      btrim(a.outcome_json->>'reason') = ${PROVISION_RETRY_REASON}
        OR btrim(a.state_json #>> '{outcome,reason}') = ${PROVISION_RETRY_REASON} AS automatic,
      n.status AS next_status, m.source_id IS NOT NULL AS manual_rerun_after,
      EXISTS (SELECT 1 FROM job_attempts later WHERE later.job_id=a.job_id AND later.attempt_no>a.attempt_no) AS has_later
    FROM job_attempts a JOIN jobs j ON j.id=a.job_id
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
        CASE WHEN automatic THEN 'auto_provision_retry'
             WHEN manual_rerun_after THEN 'manual_rerun'
             WHEN has_later THEN 'unknown' ELSE 'none' END AS recovery
      FROM (${attemptFailureFacts(sql, { projectId, window })}) facts
    )
    SELECT failure_code, recovery,
      recovery IN ('manual_rerun','auto_provision_retry') AND next_status IS NOT DISTINCT FROM 'succeeded' AS recovered,
      count(*)::int AS count
    FROM classified GROUP BY 1, 2, 3`;
}
