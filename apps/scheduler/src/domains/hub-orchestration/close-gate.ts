import type { sql } from "../../db.js";
import { evaluateCoverageCloseBlocker } from "../coverage-frontier/store.js";
import type { CoverageFrontierCounts } from "../coverage-frontier/model.js";
import {
  describeMissingEffectEvidence,
  gatewayUsageAwaitingVerification,
} from "../job-attempt/gateway-usage-evidence.js";

export type CloseGateTx = typeof sql;

export interface CloseGateProblem {
  finding_id: string;
  title: string;
  severity: string;
  verify_status: string;
  issue: string;
  in_care_scope: boolean;
}

export interface CanvasEffectVisibilityItem {
  effect_row_id: string;
  effect_id: string;
  job_id: string;
  job_type: string;
  job_status: string;
  attempt_id: string;
  effect_kind: string;
  status: "effect_pending" | "unknown";
  replay_policy: string;
  ledger_settlement_status: string | null;
  missing_evidence: string;
  owner_role: "admin" | "platform_administrator";
  diagnostics_path: string;
  settlement_path: string | null;
}

export interface CanvasEffectCloseSummary {
  blocking_effects: CanvasEffectVisibilityItem[];
  usage_awaiting_verification: CanvasEffectVisibilityItem[];
}

export const CANVAS_EFFECT_VISIBILITY_LIMIT = 20;

/**
 * #1543：检查同一画布上是否仍有其他非 report Job 的活跃 Attempt（排除当前提交的 Hub Job，避免自锁）。
 */
export async function hasActiveWorkAttempts(
  tx: CloseGateTx,
  canvasId: string,
  excludeJobId?: string | null,
): Promise<boolean> {
  const rows = excludeJobId
    ? await tx`
        SELECT 1
        FROM job_attempts a
        JOIN jobs j ON j.id = a.job_id
        WHERE j.canvas_id = ${canvasId}
          AND j.id <> ${excludeJobId}
          AND j.type NOT IN ('report')
          AND a.status = 'active'
        LIMIT 1`
    : await tx`
        SELECT 1
        FROM job_attempts a
        JOIN jobs j ON j.id = a.job_id
        WHERE j.canvas_id = ${canvasId}
          AND j.type NOT IN ('report')
          AND a.status = 'active'
        LIMIT 1`;
  return rows.length > 0;
}

/**
 * #1543 / #1624：检查同一画布上是否仍有阻塞收口的未结算或状态未知外部效果，
 * 排除当前提交的 Hub Job 以避免自锁，并按 NFR-REL-009 / #1457 同源谓词排除
 * 仅用量待核实的 gateway_model_request（不按 Job 终态一刀切排除，原账本与 replay_policy 保持不变）。
 */
export async function hasUnsettledWorkEffects(
  tx: CloseGateTx,
  canvasId: string,
  excludeJobId?: string | null,
): Promise<boolean> {
  const rows = excludeJobId
    ? await tx`
        SELECT 1
        FROM job_attempt_effects e
        JOIN jobs j ON j.id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id
         AND l.effect_id = e.effect_id
         AND l.job_id = e.job_id
         AND l.project_id = j.project_id
        WHERE j.canvas_id = ${canvasId}
          AND j.id <> ${excludeJobId}
          AND j.type NOT IN ('report')
          AND (
            e.status = 'effect_pending'
            OR (e.status = 'unknown' AND NOT ${gatewayUsageAwaitingVerification(tx)})
          )
        LIMIT 1`
    : await tx`
        SELECT 1
        FROM job_attempt_effects e
        JOIN jobs j ON j.id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id
         AND l.effect_id = e.effect_id
         AND l.job_id = e.job_id
         AND l.project_id = j.project_id
        WHERE j.canvas_id = ${canvasId}
          AND j.type NOT IN ('report')
          AND (
            e.status = 'effect_pending'
            OR (e.status = 'unknown' AND NOT ${gatewayUsageAwaitingVerification(tx)})
          )
        LIMIT 1`;
  return rows.length > 0;
}

type CanvasEffectVisibilityRaw = {
  effect_row_id: string;
  effect_id: string;
  job_id: string;
  job_type: string;
  job_status: string;
  attempt_id: string;
  effect_kind: string;
  status: string;
  replay_policy: string;
  ledger_settlement_status: string | null;
  usage_awaiting_verification: boolean;
};

/**
 * #1624：只读分列画布上未决记录，严格区分「阻塞收口的外部效果」与「待核实用量的网关请求」。
 * 只返回脱敏结构化字段与既有管理只读/结清路径，不修改任何账本或授权。
 */
export async function readCanvasEffectCloseSummary(
  tx: CloseGateTx,
  canvasId: string,
  opts?: { excludeJobId?: string | null; limit?: number },
): Promise<CanvasEffectCloseSummary> {
  const limit = Math.max(1, Math.min(CANVAS_EFFECT_VISIBILITY_LIMIT, opts?.limit ?? CANVAS_EFFECT_VISIBILITY_LIMIT));
  const queryLimit = limit * 2;
  const rows = opts?.excludeJobId
    ? await tx<CanvasEffectVisibilityRaw[]>`
        SELECT e.id::text AS effect_row_id,
               e.effect_id,
               j.id::text AS job_id,
               j.type AS job_type,
               j.status AS job_status,
               e.attempt_id::text AS attempt_id,
               e.effect_kind,
               e.status,
               e.replay_policy,
               l.settlement_status AS ledger_settlement_status,
               ${gatewayUsageAwaitingVerification(tx)} AS usage_awaiting_verification
        FROM job_attempt_effects e
        JOIN jobs j ON j.id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id
         AND l.effect_id = e.effect_id
         AND l.job_id = e.job_id
         AND l.project_id = j.project_id
        WHERE j.canvas_id = ${canvasId}
          AND j.id <> ${opts.excludeJobId}
          AND j.type NOT IN ('report')
          AND e.status IN ('effect_pending', 'unknown')
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT ${queryLimit}`
    : await tx<CanvasEffectVisibilityRaw[]>`
        SELECT e.id::text AS effect_row_id,
               e.effect_id,
               j.id::text AS job_id,
               j.type AS job_type,
               j.status AS job_status,
               e.attempt_id::text AS attempt_id,
               e.effect_kind,
               e.status,
               e.replay_policy,
               l.settlement_status AS ledger_settlement_status,
               ${gatewayUsageAwaitingVerification(tx)} AS usage_awaiting_verification
        FROM job_attempt_effects e
        JOIN jobs j ON j.id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id
         AND l.effect_id = e.effect_id
         AND l.job_id = e.job_id
         AND l.project_id = j.project_id
        WHERE j.canvas_id = ${canvasId}
          AND j.type NOT IN ('report')
          AND e.status IN ('effect_pending', 'unknown')
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT ${queryLimit}`;

  const blocking_effects: CanvasEffectVisibilityItem[] = [];
  const usage_awaiting_verification: CanvasEffectVisibilityItem[] = [];
  for (const row of rows) {
    const status = row.status === "effect_pending" ? "effect_pending" : "unknown";
    const awaitingUsage = row.usage_awaiting_verification === true;
    const jobId = String(row.job_id);
    const effectRowId = String(row.effect_row_id);
    const item: CanvasEffectVisibilityItem = {
      effect_row_id: effectRowId,
      effect_id: String(row.effect_id),
      job_id: jobId,
      job_type: String(row.job_type),
      job_status: String(row.job_status),
      attempt_id: String(row.attempt_id),
      effect_kind: String(row.effect_kind),
      status,
      replay_policy: String(row.replay_policy),
      ledger_settlement_status: row.ledger_settlement_status === null ? null : String(row.ledger_settlement_status),
      missing_evidence: describeMissingEffectEvidence(String(row.effect_kind), status, awaitingUsage),
      owner_role: awaitingUsage ? "platform_administrator" : "admin",
      diagnostics_path: `/jobs/${jobId}/recovery-diagnostics`,
      settlement_path: awaitingUsage ? null : `/jobs/${jobId}/effects/${effectRowId}/settlement`,
    };
    if (awaitingUsage) {
      if (usage_awaiting_verification.length < limit) usage_awaiting_verification.push(item);
    } else if (blocking_effects.length < limit) {
      blocking_effects.push(item);
    }
  }
  return { blocking_effects, usage_awaiting_verification };
}

/**
 * 收口门补充阻塞项：确保活跃 Attempt 与未结算外部效果全部收口后才允许画布 complete。
 */
export async function evaluateAttemptAndEffectCloseBlockers(
  tx: CloseGateTx,
  canvasId: string,
  excludeJobId?: string | null,
): Promise<{ blockers: string[]; problems: CloseGateProblem[] }> {
  const blockers: string[] = [];
  const problems: CloseGateProblem[] = [];

  if (await hasActiveWorkAttempts(tx, canvasId, excludeJobId)) {
    blockers.push("active_attempt");
    problems.push({
      finding_id: "",
      title: "",
      severity: "",
      verify_status: "",
      issue: "仍有活跃中的 Job Attempt 未终结",
      in_care_scope: false,
    });
  }

  if (await hasUnsettledWorkEffects(tx, canvasId, excludeJobId)) {
    blockers.push("unsettled_effect");
    problems.push({
      finding_id: "",
      title: "",
      severity: "",
      verify_status: "",
      issue: "仍有阻塞收口的未结算或状态未知外部效果（effect_pending / unknown）",
      in_care_scope: false,
    });
  }

  return { blockers, problems };
}

/**
 * #1579：覆盖前沿收口门（仅 convergence_mode=coverage 且预算未耗尽时生效）。
 * 覆盖前沿只作附加阻塞，绝不替代 goal_review 与 Verify 硬门。
 */
export async function evaluateCoverageFrontierCloseBlockers(
  tx: CloseGateTx,
  canvasId: string,
): Promise<{
  blockers: string[];
  problems: CloseGateProblem[];
  coverage_frontier?: CoverageFrontierCounts;
}> {
  const evaluated = await evaluateCoverageCloseBlocker(tx, canvasId);
  if (!evaluated.blocked) {
    return { blockers: [], problems: [] };
  }
  return {
    blockers: evaluated.blockers,
    problems: [
      {
        finding_id: "",
        title: "",
        severity: "",
        verify_status: "",
        issue: `coverage 模式仍有未清零覆盖前沿条目（untested=${evaluated.summary.untested}, in_progress=${evaluated.summary.in_progress}）`,
        in_care_scope: false,
      },
    ],
    coverage_frontier: evaluated.summary,
  };
}
