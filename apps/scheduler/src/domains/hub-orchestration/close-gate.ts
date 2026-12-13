import type { sql } from "../../db.js";
import { evaluateCoverageCloseBlocker } from "../coverage-frontier/store.js";
import type { CoverageFrontierCounts } from "../coverage-frontier/model.js";

export type CloseGateTx = typeof sql;

export interface CloseGateProblem {
  finding_id: string;
  title: string;
  severity: string;
  verify_status: string;
  issue: string;
  in_care_scope: boolean;
}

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
 * #1543：检查同一画布上是否仍有未结算或状态未知的外部效果（effect_pending / unknown），
 * 排除当前提交的 Hub Job 以避免自锁。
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
        WHERE j.canvas_id = ${canvasId}
          AND j.id <> ${excludeJobId}
          AND j.type NOT IN ('report')
          AND e.status IN ('effect_pending', 'unknown')
        LIMIT 1`
    : await tx`
        SELECT 1
        FROM job_attempt_effects e
        JOIN jobs j ON j.id = e.job_id
        WHERE j.canvas_id = ${canvasId}
          AND j.type NOT IN ('report')
          AND e.status IN ('effect_pending', 'unknown')
        LIMIT 1`;
  return rows.length > 0;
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
      issue: "仍有未结算或状态未知的外部效果（effect_pending / unknown）",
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
