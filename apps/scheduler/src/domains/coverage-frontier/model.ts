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

export interface CoverageFrontierPreconditionsSummary {
  identity?: string;
  role?: string;
  environment?: string;
  request_context?: string;
  blocking_reason?: string;
  untested_dimensions?: string[];
}

export interface ProjectCoverageFrontierRawRow {
  canvas_id: string;
  item_key: string;
  surface_kind: string;
  title?: string | null;
  status: string;
  updated_at?: Date | string | null;
  details_json?: unknown;
  fact_body_json?: unknown;
}

export interface ProjectCoverageCoveredItemSummary {
  item_key: string;
  surface_kind: CoverageSurfaceKind;
  status: "tested" | "ruled_out";
  canvas_id: string;
  title?: string;
  preconditions?: CoverageFrontierPreconditionsSummary;
  updated_at?: string;
}

export interface ProjectCoverageBlockedItemSummary {
  item_key: string;
  surface_kind: CoverageSurfaceKind;
  canvas_id: string;
  title?: string;
  blocking_reason?: string;
  preconditions?: CoverageFrontierPreconditionsSummary;
  updated_at?: string;
}

export interface ProjectCoverageFrontierSummary {
  readonly scope: "project";
  readonly source_canvases: number;
  readonly counts: CoverageFrontierCounts;
  readonly by_surface_kind: Readonly<Record<string, CoverageFrontierCounts>>;
  readonly covered_items: readonly ProjectCoverageCoveredItemSummary[];
  readonly blocked_items: readonly ProjectCoverageBlockedItemSummary[];
  readonly omitted_covered_items: number;
  readonly omitted_blocked_items: number;
  readonly truncated: boolean;
}

export const PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BYTES = 3_072;
export const PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED = 16;
export const PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED = 8;

function cleanBoundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, Math.max(0, max - 1))}…` : cleaned;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function toIsoString(value: Date | string | null | undefined): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

/** 从关联 Fact body 或覆盖条目 details_json 提取有界前提条件（不丢失未测维度）。 */
export function extractCoverageItemPreconditions(
  factBodyJson: unknown,
  detailsJson: unknown,
): CoverageFrontierPreconditionsSummary | undefined {
  const factObj = asObject(factBodyJson);
  const detailsObj = asObject(detailsJson);
  const raw = asObject(factObj?.preconditions) ?? asObject(detailsObj?.preconditions);
  const out: CoverageFrontierPreconditionsSummary = {};

  if (raw) {
    const identity = cleanBoundedText(raw.identity, 80);
    const role = cleanBoundedText(raw.role, 64);
    const environment = cleanBoundedText(raw.environment, 100);
    const requestContext = cleanBoundedText(raw.request_context, 140);
    const blockingReason = cleanBoundedText(raw.blocking_reason, 160);
    if (identity) out.identity = identity;
    if (role) out.role = role;
    if (environment) out.environment = environment;
    if (requestContext) out.request_context = requestContext;
    if (blockingReason) out.blocking_reason = blockingReason;
    if (Array.isArray(raw.untested_dimensions)) {
      const dims = raw.untested_dimensions
        .map((item) => cleanBoundedText(item, 64))
        .filter((item): item is string => Boolean(item))
        .slice(0, 8);
      if (dims.length > 0) out.untested_dimensions = dims;
    }
  }

  if (!out.blocking_reason && detailsObj) {
    const fallbackReason =
      cleanBoundedText(detailsObj.blocking_reason, 160)
      ?? cleanBoundedText(detailsObj.reason, 160);
    if (fallbackReason) out.blocking_reason = fallbackReason;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function extractCoverageBlockingReason(
  detailsJson: unknown,
  preconditions?: CoverageFrontierPreconditionsSummary,
): string | undefined {
  if (preconditions?.blocking_reason) return preconditions.blocking_reason;
  const detailsObj = asObject(detailsJson);
  if (!detailsObj) return undefined;
  return (
    cleanBoundedText(detailsObj.blocking_reason, 160)
    ?? cleanBoundedText(detailsObj.reason, 160)
    ?? cleanBoundedText(detailsObj.blocker, 160)
  );
}

/** 构造带项目级跨画布统计与字节上限的有界摘要（按 surface_kind × status 计数，并列出带前提的已测/已排除与受阻项）。 */
export function buildProjectCoverageFrontierSummary(input: {
  readonly rows: readonly ProjectCoverageFrontierRawRow[];
  readonly totalCounts?: CoverageFrontierCounts;
  readonly bySurfaceKindRows?: ReadonlyArray<{ surface_kind: string; status: string; count: number | string }>;
  readonly sourceCanvases?: number;
  readonly maxBytes?: number;
  readonly maxCoveredItems?: number;
  readonly maxBlockedItems?: number;
}): ProjectCoverageFrontierSummary | null {
  const maxBytes = Math.max(512, input.maxBytes ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BYTES);
  const maxCovered = Math.max(0, input.maxCoveredItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED);
  const maxBlocked = Math.max(0, input.maxBlockedItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED);

  const bySurfaceKind: Record<string, CoverageFrontierCounts> = {};
  const counts = input.totalCounts ? { ...input.totalCounts } : emptyCoverageCounts();
  const canvasSet = new Set<string>();

  if (input.bySurfaceKindRows && input.bySurfaceKindRows.length > 0) {
    for (const row of input.bySurfaceKindRows) {
      const kind = String(row.surface_kind || "other");
      const n = Number(row.count ?? 0);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (!bySurfaceKind[kind]) bySurfaceKind[kind] = emptyCoverageCounts();
      const target = bySurfaceKind[kind]!;
      switch (row.status) {
        case "untested":
          target.untested += n;
          break;
        case "in_progress":
          target.in_progress += n;
          break;
        case "tested":
          target.tested += n;
          break;
        case "blocked":
          target.blocked += n;
          break;
        case "ruled_out":
          target.ruled_out += n;
          break;
        default:
          break;
      }
      target.total = target.untested + target.in_progress + target.tested + target.blocked + target.ruled_out;
    }
    if (!input.totalCounts) {
      for (const bucket of Object.values(bySurfaceKind)) {
        counts.untested += bucket.untested;
        counts.in_progress += bucket.in_progress;
        counts.tested += bucket.tested;
        counts.blocked += bucket.blocked;
        counts.ruled_out += bucket.ruled_out;
      }
      counts.total = counts.untested + counts.in_progress + counts.tested + counts.blocked + counts.ruled_out;
    }
  } else {
    for (const row of input.rows) {
      canvasSet.add(row.canvas_id);
      const kind = String(row.surface_kind || "other");
      if (!bySurfaceKind[kind]) bySurfaceKind[kind] = emptyCoverageCounts();
      const target = bySurfaceKind[kind]!;
      switch (row.status) {
        case "untested":
          counts.untested += 1;
          target.untested += 1;
          break;
        case "in_progress":
          counts.in_progress += 1;
          target.in_progress += 1;
          break;
        case "tested":
          counts.tested += 1;
          target.tested += 1;
          break;
        case "blocked":
          counts.blocked += 1;
          target.blocked += 1;
          break;
        case "ruled_out":
          counts.ruled_out += 1;
          target.ruled_out += 1;
          break;
        default:
          break;
      }
      target.total = target.untested + target.in_progress + target.tested + target.blocked + target.ruled_out;
    }
    counts.total = counts.untested + counts.in_progress + counts.tested + counts.blocked + counts.ruled_out;
  }

  for (const row of input.rows) {
    canvasSet.add(row.canvas_id);
  }
  const sourceCanvases = input.sourceCanvases ?? canvasSet.size;
  if (counts.total <= 0) return null;

  // 按时间降序排序并按 (surface_kind, item_key) 去重保留最新状态记录，避免多画布重复刷屏。
  const sortedRows = [...input.rows].sort((a, b) => {
    const aMs = Date.parse(toIsoString(a.updated_at) ?? "") || 0;
    const bMs = Date.parse(toIsoString(b.updated_at) ?? "") || 0;
    if (aMs !== bMs) return bMs - aMs;
    return a.item_key.localeCompare(b.item_key) || a.canvas_id.localeCompare(b.canvas_id);
  });

  const allCovered: ProjectCoverageCoveredItemSummary[] = [];
  const allBlocked: ProjectCoverageBlockedItemSummary[] = [];
  const seenCovered = new Set<string>();
  const seenBlocked = new Set<string>();

  for (const row of sortedRows) {
    const normalizedKey = normalizeCoverageItemKey(row.item_key);
    const dedupeKey = `${row.surface_kind}:${normalizedKey.toLowerCase()}`;
    const preconditions = extractCoverageItemPreconditions(row.fact_body_json, row.details_json);
    const title = cleanBoundedText(row.title, 96);
    const updatedAt = toIsoString(row.updated_at);
    if (row.status === "tested" || row.status === "ruled_out") {
      if (seenCovered.has(dedupeKey)) continue;
      seenCovered.add(dedupeKey);
      allCovered.push({
        item_key: cleanBoundedText(normalizedKey, 120) ?? normalizedKey.slice(0, 120),
        surface_kind: row.surface_kind as CoverageSurfaceKind,
        status: row.status,
        canvas_id: row.canvas_id,
        ...(title ? { title } : {}),
        ...(preconditions ? { preconditions } : {}),
        ...(updatedAt ? { updated_at: updatedAt } : {}),
      });
    } else if (row.status === "blocked") {
      if (seenBlocked.has(dedupeKey)) continue;
      seenBlocked.add(dedupeKey);
      const blockingReason = extractCoverageBlockingReason(row.details_json, preconditions);
      allBlocked.push({
        item_key: cleanBoundedText(normalizedKey, 120) ?? normalizedKey.slice(0, 120),
        surface_kind: row.surface_kind as CoverageSurfaceKind,
        canvas_id: row.canvas_id,
        ...(title ? { title } : {}),
        ...(blockingReason ? { blocking_reason: blockingReason } : {}),
        ...(preconditions ? { preconditions } : {}),
        ...(updatedAt ? { updated_at: updatedAt } : {}),
      });
    }
  }

  const orderedByKind = Object.fromEntries(
    Object.entries(bySurfaceKind).sort(([a], [b]) => a.localeCompare(b)),
  );
  const coveredTotal = Math.max(counts.tested + counts.ruled_out, allCovered.length);
  const blockedTotal = Math.max(counts.blocked, allBlocked.length);

  const selectedCovered: ProjectCoverageCoveredItemSummary[] = [];
  const selectedBlocked: ProjectCoverageBlockedItemSummary[] = [];

  const makePayload = (
    covered: readonly ProjectCoverageCoveredItemSummary[],
    blocked: readonly ProjectCoverageBlockedItemSummary[],
  ): ProjectCoverageFrontierSummary => {
    const omittedCovered = Math.max(0, coveredTotal - covered.length);
    const omittedBlocked = Math.max(0, blockedTotal - blocked.length);
    return {
      scope: "project",
      source_canvases: sourceCanvases,
      counts,
      by_surface_kind: orderedByKind,
      covered_items: covered,
      blocked_items: blocked,
      omitted_covered_items: omittedCovered,
      omitted_blocked_items: omittedBlocked,
      truncated: omittedCovered > 0 || omittedBlocked > 0,
    };
  };

  for (const item of allCovered.slice(0, maxCovered)) {
    const candidate = makePayload([...selectedCovered, item], selectedBlocked);
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > maxBytes) break;
    selectedCovered.push(item);
  }
  for (const item of allBlocked.slice(0, maxBlocked)) {
    const candidate = makePayload(selectedCovered, [...selectedBlocked, item]);
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > maxBytes) break;
    selectedBlocked.push(item);
  }

  return makePayload(selectedCovered, selectedBlocked);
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
