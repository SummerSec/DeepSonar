/**
 * #1579 Canvas 覆盖前沿领域模型：
 * - 定义覆盖条目合法状态迁移矩阵；
 * - 聚合五态计数与未清零盲区判定；
 * - 依据 PlanObjective.completion.convergence_mode 与 PlanExecutionState 判定收口门是否阻塞。
 */
import type {
  CoverageItemStatus,
  CoverageSurfaceKind,
  PlanConvergenceMode,
} from "@deepsonar/shared-types";
import type { PersistedPlanObjective, PlanExecutionState } from "../plan-protocol/objective.js";

/** 允许的覆盖条目状态迁移（tested / ruled_out 须先回开 in_progress 才能重新收敛）。 */
const ALLOWED_TRANSITIONS: Readonly<Record<CoverageItemStatus, readonly CoverageItemStatus[]>> = {
  untested: ["untested", "in_progress", "tested", "blocked", "ruled_out"],
  in_progress: ["in_progress", "tested", "blocked", "ruled_out", "untested"],
  blocked: ["blocked", "in_progress", "tested", "ruled_out"],
  tested: ["tested", "in_progress"],
  ruled_out: ["ruled_out", "in_progress"],
};

export function isValidCoverageStatusTransition(
  from: CoverageItemStatus,
  to: CoverageItemStatus,
): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function allowedNextCoverageStatuses(from: CoverageItemStatus): readonly CoverageItemStatus[] {
  return ALLOWED_TRANSITIONS[from];
}

export function normalizeCoverageItemKey(raw: string): string {
  return raw.trim();
}

export interface CoverageFrontierCounts {
  untested: number;
  in_progress: number;
  tested: number;
  blocked: number;
  ruled_out: number;
  total: number;
}

export interface CoverageFrontierItemView {
  id: string;
  project_id: string;
  canvas_id: string;
  item_key: string;
  surface_kind: CoverageSurfaceKind;
  title: string;
  status: CoverageItemStatus;
  source_job_id: string | null;
  last_job_id: string | null;
  evidence_fact_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export const COVERAGE_DEDUPE_HINTS_MAX_LIMIT = 100;
export const COVERAGE_DEDUPE_HINT_MAX_CANVAS_IDS = 20;

export interface CoverageDedupeHintView {
  item_key: string;
  surface_kind: CoverageSurfaceKind;
  canvas_count: number;
  canvas_ids: string[];
  status_counts: CoverageFrontierCounts;
  already_covered: boolean;
  latest_updated_at: string;
}

export interface CoverageCloseGateEvaluation {
  convergence_mode: PlanConvergenceMode;
  budget_exhausted: boolean;
  blocked: boolean;
  blockers: string[];
  summary: CoverageFrontierCounts;
}

export function emptyCoverageCounts(): CoverageFrontierCounts {
  return {
    untested: 0,
    in_progress: 0,
    tested: 0,
    blocked: 0,
    ruled_out: 0,
    total: 0,
  };
}

export function summarizeCoverageStatusRows(
  rows: ReadonlyArray<{ status: string; count: number | string }>,
): CoverageFrontierCounts {
  const counts = emptyCoverageCounts();
  for (const row of rows) {
    const n = Number(row.count ?? 0);
    if (!Number.isFinite(n) || n <= 0) continue;
    switch (row.status) {
      case "untested":
        counts.untested += n;
        break;
      case "in_progress":
        counts.in_progress += n;
        break;
      case "tested":
        counts.tested += n;
        break;
      case "blocked":
        counts.blocked += n;
        break;
      case "ruled_out":
        counts.ruled_out += n;
        break;
      default:
        break;
    }
  }
  counts.total = counts.untested + counts.in_progress + counts.tested + counts.blocked + counts.ruled_out;
  return counts;
}

/** 转义 PostgreSQL LIKE/ILIKE 通配符，配合 `ESCAPE '\\'` 安全执行子串匹配。 */
export function escapeCoverageLikePattern(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function toIsoString(value: Date | string | null | undefined): string {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : "";
  return value ? String(value) : "";
}

/** 将 SQL 聚合行映射为有界的跨画布去重提示（仅使用真实五态字段）。 */
export function buildCoverageDedupeHint(row: {
  item_key: string;
  surface_kind: string;
  canvas_count: number | string;
  canvas_ids: readonly string[] | null | undefined;
  untested_count?: number | string;
  in_progress_count?: number | string;
  tested_count?: number | string;
  blocked_count?: number | string;
  ruled_out_count?: number | string;
  latest_updated_at?: Date | string | null;
}): CoverageDedupeHintView {
  const statusCounts = summarizeCoverageStatusRows([
    { status: "untested", count: Number(row.untested_count ?? 0) },
    { status: "in_progress", count: Number(row.in_progress_count ?? 0) },
    { status: "tested", count: Number(row.tested_count ?? 0) },
    { status: "blocked", count: Number(row.blocked_count ?? 0) },
    { status: "ruled_out", count: Number(row.ruled_out_count ?? 0) },
  ]);
  const rawCanvasIds = Array.isArray(row.canvas_ids) ? row.canvas_ids.map(String) : [];
  const canvasCount = Math.max(Number(row.canvas_count ?? 0) || 0, rawCanvasIds.length);
  return {
    item_key: String(row.item_key),
    surface_kind: String(row.surface_kind) as CoverageSurfaceKind,
    canvas_count: canvasCount,
    canvas_ids: rawCanvasIds.slice(0, COVERAGE_DEDUPE_HINT_MAX_CANVAS_IDS),
    status_counts: statusCounts,
    already_covered: statusCounts.tested + statusCounts.ruled_out > 0,
    latest_updated_at: toIsoString(row.latest_updated_at),
  };
}

/** 判断用户授权的 Plan v2 预算是否已经耗尽。 */
export function isPlanBudgetExhausted(
  objective: PersistedPlanObjective | null,
  execution: PlanExecutionState | null,
): boolean {
  if (!objective || !execution) return false;
  if (execution.objective_id !== objective.objective_id || execution.objective_revision !== objective.revision) {
    return false;
  }
  if (execution.stop_reason === "budget_exhausted" || execution.stop_reason === "no_progress") return true;
  if (execution.lifetime_tasks_dispatched >= objective.budget.max_tasks) return true;
  if (execution.lifetime_rounds >= objective.budget.max_rounds) return true;
  if (objective.budget.max_no_progress_rounds > 0 && execution.no_progress_rounds >= objective.budget.max_no_progress_rounds) {
    return true;
  }
  return false;
}

/**
 * 纯函数评估覆盖前沿收口门：
 * - 仅 `convergence_mode === "coverage"` 生效；默认 `reachability` 绝不阻断；
 * - 存在 `untested` / `in_progress` 且预算未耗尽时阻断 Hub 提前 complete；
 * - 永远只作附加阻塞，不替代 Verify 与 goal_review。
 */
export function evaluateCoverageCloseGateFromState(input: {
  objective: PersistedPlanObjective | null;
  execution: PlanExecutionState | null;
  counts: CoverageFrontierCounts;
}): CoverageCloseGateEvaluation {
  const convergenceMode: PlanConvergenceMode = input.objective?.completion.convergence_mode ?? "reachability";
  const budgetExhausted = isPlanBudgetExhausted(input.objective, input.execution);
  const openCount = input.counts.untested + input.counts.in_progress;
  const blocked = convergenceMode === "coverage" && !budgetExhausted && openCount > 0;
  return {
    convergence_mode: convergenceMode,
    budget_exhausted: budgetExhausted,
    blocked,
    blockers: blocked ? ["coverage_frontier_incomplete"] : [],
    summary: input.counts,
  };
}
