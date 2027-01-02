import type { sql } from "../../db.js";
import {
  activeInflightPendingEffectForJoinedAttemptSql,
  activeInflightPendingEffectForOwnerSql,
  isActiveInflightPendingEffect,
  type ActiveInflightPendingEffectInput,
} from "./active-inflight-effect.js";
import { gatewayUsageAwaitingVerification } from "./gateway-usage-evidence.js";

/**
 * 统一收口 `job_attempt_effects` 三类状态语义谓词 + 运行态 JS 过滤函数（#1975）。
 *
 * 1. 排空/升级/终态门禁（drainBlocking*）：
 *    阻断全部 `effect_pending` + 非待核实用量 `unknown`。
 * 2. 完成/画布/计划/知识门禁（projectionBlocking*）只豁免运行态三类在途效果；
 *    单 Job 详情与诊断（projectionVisible*）另排除准备期的正常在途效果。
 * 3. 预算/断点/重放/溯源严守门禁（strict* / gatewayRecovery*）：
 *    显式阻断全部 `effect_pending` 与全部 `unknown`，绝不豁免待核实用量。
 */

function isPostgresClient(db: unknown): db is typeof sql {
  return typeof db === "function" && typeof (db as { unsafe?: unknown }).unsafe === "function";
}

/**
 * 类别 1：排空/升级/终态门禁条件。
 * 要求调用方表别名为 `e`（job_attempt_effects）并 LEFT JOIN `l`（job_usage_ledger）。
 */
export function drainBlockingEffectConditionSql(db: typeof sql) {
  if (!isPostgresClient(db)) {
    return "(e.status = 'effect_pending' OR (e.status = 'unknown' AND NOT gateway_usage_awaiting_verification))";
  }
  return db`(e.status = 'effect_pending' OR (e.status = 'unknown' AND NOT ${gatewayUsageAwaitingVerification(db)}))`;
}

/**
 * 类别 2：完成/画布/计划/知识/UI 投影阻塞条件（已连接 `j` 与 `a`）。
 * 要求调用方表别名为 `e`（job_attempt_effects）、`j`（jobs）、`a`（job_attempts）并 LEFT JOIN `l`（job_usage_ledger）。
 */
export function projectionBlockingEffectConditionSql(db: typeof sql) {
  if (!isPostgresClient(db)) {
    return "((e.status = 'effect_pending' AND NOT active_inflight_pending_effect) OR (e.status = 'unknown' AND NOT gateway_usage_awaiting_verification))";
  }
  return db`((e.status = 'effect_pending' AND NOT ${activeInflightPendingEffectForJoinedAttemptSql(db)})
    OR (e.status = 'unknown' AND NOT ${gatewayUsageAwaitingVerification(db)}))`;
}

/**
 * 类别 2：完成/画布/计划/知识/UI 投影阻塞条件（仅连接 `owner` = `jobs`，内部通过 EXISTS 检查活动未取消 Attempt）。
 * 要求调用方表别名为 `e`（job_attempt_effects）、`owner`（jobs）并 LEFT JOIN `l`（job_usage_ledger）。
 */
export function projectionBlockingEffectForOwnerConditionSql(db: typeof sql) {
  if (!isPostgresClient(db)) {
    return "((e.status = 'effect_pending' AND NOT active_inflight_pending_effect) OR (e.status = 'unknown' AND NOT gateway_usage_awaiting_verification))";
  }
  return db`((e.status = 'effect_pending' AND NOT ${activeInflightPendingEffectForOwnerSql(db)})
    OR (e.status = 'unknown' AND NOT ${gatewayUsageAwaitingVerification(db)}))`;
}

/**
 * 仅用于单 Job 详情、恢复诊断及其计数，不能代替排空或收口门禁。
 * 在截断前排除正常在途效果；保留全部 `unknown` 供调用方按用量证据分列。
 */
export function projectionVisibleUnsettledEffectConditionSql(db: typeof sql, provisioningAttemptId: string | null) {
  if (!isPostgresClient(db)) {
    return "(e.status = 'unknown' OR (e.status = 'effect_pending' AND NOT active_inflight_pending_effect))";
  }
  const inflight = db`COALESCE(
    j.finished_at IS NULL AND j.error IS NULL AND a.finished_at IS NULL AND a.error IS NULL
    AND e.error IS NULL AND e.settled_at IS NULL
    AND (j.lease_expires_at > now() OR (j.status='provisioning' AND j.lease_expires_at IS NULL))
    AND COALESCE(j.execution_deadline_at, j.started_at + j.timeout_sec * interval '1 second', 'infinity') > now()
    AND (${activeInflightPendingEffectForJoinedAttemptSql(db)} OR (
      j.status='provisioning' AND a.id=${provisioningAttemptId} AND a.id=e.attempt_id AND a.job_id=j.id
      AND a.status='active' AND NOT a.cancel_requested AND a.phase IN ('preparing','provision.effect_pending')
      AND a.state_json->>'provision_failure_audit_id' IS NULL
      AND e.effect_kind IN ('provision','shared_asset_deliver')
    )), false)`;
  return db`(e.status = 'unknown' OR (e.status = 'effect_pending' AND NOT ${inflight}))`;
}

/**
 * 类别 3：预算/断点/重放/溯源严守门禁（fail-closed：阻断全部 `effect_pending` 与全部 `unknown`）。
 * 要求调用方表别名为 `e`（job_attempt_effects）。
 */
export function strictUnsettledEffectConditionSql(db: typeof sql) {
  if (!isPostgresClient(db)) {
    return "e.status IN ('effect_pending', 'unknown')";
  }
  return db`e.status IN ('effect_pending', 'unknown')`;
}

/**
 * 类别 3：严守全部 `unknown`（fail-closed：不豁免待核实用量）。
 * 要求调用方表别名为 `e`（job_attempt_effects）。
 */
export function strictUnknownEffectConditionSql(db: typeof sql) {
  if (!isPostgresClient(db)) {
    return "e.status = 'unknown'";
  }
  return db`e.status = 'unknown'`;
}

/**
 * 类别 3：目标评审 Attempt 严守门禁（运行中阻断全部 `unknown`，完成后同时阻断全部 `effect_pending`）。
 * 要求调用方表别名为 `e`（job_attempt_effects）。
 */
export function strictAttemptEffectConditionSql(db: typeof sql, completed: boolean) {
  if (!isPostgresClient(db)) {
    return `(e.status = 'unknown' OR (${completed ? "true" : "false"} AND e.status = 'effect_pending'))`;
  }
  return db`(e.status = 'unknown' OR (${completed} AND e.status = 'effect_pending'))`;
}

/**
 * 类别 3（网关瞬时恢复准入）：严守全部 `unknown`，且仅豁免当前活动 Attempt 的 `agent_run` / `agent_resume`
 * 在途 `effect_pending`（#1975 缺陷 6）。
 * 要求调用方表别名为 `e`（job_attempt_effects）。
 */
export function gatewayRecoveryUnresolvedEffectConditionSql(db: typeof sql, attemptId: string) {
  if (!isPostgresClient(db)) {
    return "(e.status = 'unknown' OR (e.status = 'effect_pending' AND NOT (e.effect_kind IN ('agent_run', 'agent_resume') AND e.attempt_id = $attemptId)))";
  }
  return db`(e.status = 'unknown' OR (e.status = 'effect_pending' AND NOT (e.effect_kind IN ('agent_run', 'agent_resume') AND e.attempt_id = ${attemptId})))`;
}

/** 仅识别运行态三类正常在途效果，不适用准备阶段的详情展示规则。 */
export function isActiveInflightEffect(input: ActiveInflightPendingEffectInput): boolean {
  return isActiveInflightPendingEffect(input);
}
