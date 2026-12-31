import type { sql } from "../../db.js";
import { missingProvisionEvidence } from "./reconcile-effects.js";
import {
  BLOCKING_UNSETTLED_EFFECTS_COUNT_SQL,
  GATEWAY_USAGE_AWAITING_EXISTS_SQL,
  GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS,
  GATEWAY_USAGE_AWAITING_REQUIRED_JOB_COLUMNS,
  GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS,
  GATEWAY_USAGE_AWAITING_SOURCES as GATEWAY_USAGE_AWAITING_SOURCE_LIST,
  GATEWAY_USAGE_AWAITING_VERIFICATION_SQL,
} from "../../../../../deploy/effect-usage-sql-contract.mjs";

export {
  BLOCKING_UNSETTLED_EFFECTS_COUNT_SQL,
  GATEWAY_USAGE_AWAITING_EXISTS_SQL,
  GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS,
  GATEWAY_USAGE_AWAITING_REQUIRED_JOB_COLUMNS,
  GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS,
  GATEWAY_USAGE_AWAITING_VERIFICATION_SQL,
};

/** 中断和后台对账共用。e 是效果，j 是所属 Job。 */
export const SETTLED_GATEWAY_USAGE_COUNT_SQL = `(SELECT count(*)::int FROM job_usage_ledger l
  WHERE l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id
    AND l.job_id = e.job_id AND l.project_id = j.project_id AND l.settlement_status = 'settled')`;

export const GATEWAY_USAGE_AWAITING_SOURCES: ReadonlySet<string> = new Set(
  GATEWAY_USAGE_AWAITING_SOURCE_LIST,
);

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

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value === "string") return value.length > 0 ? value : null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export interface GatewayEffectEvidenceRow {
  job_id?: unknown;
  attempt_id?: unknown;
  effect_id?: unknown;
  effect_kind?: unknown;
  status?: unknown;
  settlement_json?: unknown;
  resource_identity_json?: unknown;
  intent_json?: unknown;
}

export interface GatewayUsageEvidenceRow {
  job_id?: unknown;
  attempt_id?: unknown;
  effect_id?: unknown;
  settlement_status?: unknown;
  source?: unknown;
  job_token_id?: unknown;
  request_no?: unknown;
  workload?: unknown;
}

/**
 * 与 gatewayUsageAwaitingVerification SQL 谓词同源的纯函数核对。
 * 仅用于只读分类投影与测试，绝不改写账本或 replay_policy。
 */
export function isGatewayUsageAwaitingVerification(
  effect: GatewayEffectEvidenceRow,
  ledger: GatewayUsageEvidenceRow | null | undefined,
): boolean {
  if (!ledger) return false;
  if (effect.status !== "unknown" || effect.effect_kind !== "gateway_model_request") return false;
  const settlement = asRecord(effect.settlement_json);
  if (settlement.result !== "unknown_effect") return false;
  if (effect.job_id != null && ledger.job_id != null && String(ledger.job_id) !== String(effect.job_id)) {
    return false;
  }
  if (effect.attempt_id != null && ledger.attempt_id != null && String(ledger.attempt_id) !== String(effect.attempt_id)) {
    return false;
  }
  if (effect.effect_id != null && ledger.effect_id != null && String(ledger.effect_id) !== String(effect.effect_id)) {
    return false;
  }
  if (ledger.settlement_status !== "unknown") return false;
  if (typeof ledger.source !== "string" || !GATEWAY_USAGE_AWAITING_SOURCES.has(ledger.source)) return false;

  const resource = asRecord(effect.resource_identity_json);
  const intent = asRecord(effect.intent_json);
  const effectToken = nonEmptyString(resource.job_token_id);
  const ledgerToken = nonEmptyString(ledger.job_token_id);
  const effectRequestNo = nonEmptyString(resource.request_no);
  const ledgerRequestNo = nonEmptyString(ledger.request_no);
  const effectWorkload = nonEmptyString(intent.workload);
  const ledgerWorkload = nonEmptyString(ledger.workload);

  return (
    effectToken !== null &&
    effectToken === ledgerToken &&
    effectRequestNo !== null &&
    effectRequestNo === ledgerRequestNo &&
    effectWorkload !== null &&
    effectWorkload === ledgerWorkload
  );
}

/** 返回未决效果缺失的脱敏结构化证据标识（与 reconcile-effects.ts 规则同源）。 */
export function describeMissingEffectEvidence(
  effectKind: string,
  status: string,
  usageAwaitingVerification: boolean,
  sandboxId: unknown = null,
): string {
  if (effectKind === "provision") return missingProvisionEvidence(sandboxId);
  if (usageAwaitingVerification) return "job_usage_ledger_settled";
  if (status === "effect_pending") return "effect_settlement_receipt";
  switch (effectKind) {
    case "agent_run":
    case "agent_resume":
      return "exact_host_destroy_receipt";
    case "gateway_model_request":
      return "job_usage_ledger_row";
    case "canvas_delivery":
      return "canvas_delivery_receipt";
    default:
      return `evidence_rule_for:${effectKind}`;
  }
}
