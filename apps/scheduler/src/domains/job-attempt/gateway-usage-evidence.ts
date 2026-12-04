import type { sql } from "../../db.js";

/** 中断和后台对账共用。e 是效果，j 是所属 Job。 */
export const SETTLED_GATEWAY_USAGE_COUNT_SQL = `(SELECT count(*)::int FROM job_usage_ledger l
  WHERE l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id
    AND l.job_id = e.job_id AND l.project_id = j.project_id AND l.settlement_status = 'settled')`;

/** e 是效果，l 是网关账本。仅识别已返回失败且用量待核实的请求。 */
export function gatewayUsageAwaitingVerification(db: typeof sql) {
  return db`COALESCE(e.status='unknown' AND e.effect_kind='gateway_model_request'
    AND e.settlement_json->>'result'='unknown_effect'
    AND l.job_id=e.job_id AND l.settlement_status='unknown'
    AND l.source IN ('gateway_error','gateway_response','gateway_stream')
    AND l.job_token_id::text=e.resource_identity_json->>'job_token_id'
    AND l.request_no::text=e.resource_identity_json->>'request_no'
    AND l.workload=e.intent_json->>'workload',false)`;
}

/** 完成只豁免本次活动执行自身的运行效果和有匹配账本的待核实用量。 */
export function completionEffectFilters(db: typeof sql, activeAttemptId: string | null) {
  return {
    unknown: db`(e.status='unknown' AND NOT ${gatewayUsageAwaitingVerification(db)})`,
    pending: db`(e.status='effect_pending' AND (e.attempt_id IS DISTINCT FROM ${activeAttemptId}::uuid
      OR e.effect_kind NOT IN ('agent_run','agent_resume')))`,
  };
}

export function hasCompletionBlockingEffect(db: typeof sql, jobId: string, projectId: string, activeAttemptId: string) {
  const filters = completionEffectFilters(db, activeAttemptId);
  return db`EXISTS (SELECT 1 FROM job_attempt_effects e
    LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
      AND l.job_id=e.job_id AND l.project_id=${projectId}
    WHERE e.job_id=${jobId} AND (${filters.unknown} OR ${filters.pending}))`;
}
