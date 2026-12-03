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
