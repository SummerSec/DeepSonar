/**
 * #1579 Canvas 覆盖前沿持久存储操作（行锁状态迁移、跨画布防越权、分页筛选与收口门查询）。
 */
import type {
  CoverageItemStatus,
  CoverageItemUpsertInput,
  CoverageSurfaceKind,
} from "@deepsonar/shared-types";
import type { SqlExecutor } from "../../db-types.js";
import { asJsonRecord } from "../../json-record.js";
import { ControlInputError } from "../../control-input.js";
import { readPersistedPlanObjective, readPlanExecutionState } from "../plan-protocol/objective.js";
import {
  allowedNextCoverageStatuses,
  buildProjectCoverageFrontierSummary,
  evaluateCoverageCloseGateFromState,
  extractCoverageBlockingReason,
  extractCoverageItemPreconditions,
  isValidCoverageStatusTransition,
  normalizeCoverageItemKey,
  PROJECT_COVERAGE_HISTORICAL_REFERENCE_NOTICE,
  PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED,
  PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BYTES,
  PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED,
  sanitizeHistoricalCoverageText,
  sanitizeHistoricalCoverageValue,
  summarizeCoverageStatusRows,
  type CoverageCloseGateEvaluation,
  type CoverageFrontierCounts,
  type CoverageFrontierItemView,
  type CoverageFrontierPreconditionsSummary,
  type ProjectCoverageFrontierSummary,
} from "./model.js";

export type CoverageDb = SqlExecutor;

function iso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : "";
  return value ? String(value) : "";
}

function mapRow(row: Record<string, unknown>): CoverageFrontierItemView {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    canvas_id: String(row.canvas_id),
    item_key: String(row.item_key),
    surface_kind: String(row.surface_kind) as CoverageSurfaceKind,
    title: String(row.title ?? ""),
    status: String(row.status) as CoverageItemStatus,
    source_job_id: row.source_job_id ? String(row.source_job_id) : null,
    last_job_id: row.last_job_id ? String(row.last_job_id) : null,
    evidence_fact_id: row.evidence_fact_id ? String(row.evidence_fact_id) : null,
    details: asJsonRecord(row.details_json),
    created_at: iso(row.created_at as Date | string | null),
    updated_at: iso(row.updated_at as Date | string | null),
  };
}

/** 按画布汇总五态计数。 */
export async function loadCoverageFrontierCounts(
  db: CoverageDb,
  canvasId: string,
): Promise<CoverageFrontierCounts> {
  const rows = await db<Array<{ status: string; count: number | string }>>`
    SELECT status, COUNT(*)::int AS count
    FROM canvas_coverage_items
    WHERE canvas_id = ${canvasId}
    GROUP BY status`;
  return summarizeCoverageStatusRows(rows);
}

/**
 * 在事务内批量写入/迁移覆盖前沿条目：
 * - 按 item_key 排序逐行加 `FOR UPDATE` 锁，避免并发迁移死锁或覆盖丢失；
 * - 严格检查合法状态迁移；
 * - 校验 `evidence_fact_id` 必须属于同一 `canvas_id` 的 `fact` 节点；
 * - 同事务写入语义审计事件 `coverage`（按 `(job_id, event_id)` 幂等）。
 */
export async function upsertCoverageItemsTx(
  tx: CoverageDb,
  input: {
    projectId: string;
    canvasId: string;
    jobId: string;
    attemptId?: string | null;
    eventId?: string | null;
    items: readonly CoverageItemUpsertInput[];
  },
): Promise<{ items: CoverageFrontierItemView[]; summary: CoverageFrontierCounts }> {
  const [canvas] = await tx<Array<{ id: string; project_id: string }>>`
    SELECT id, project_id FROM canvases WHERE id = ${input.canvasId}`;
  if (!canvas || String(canvas.project_id) !== input.projectId) {
    throw new ControlInputError("invalid_payload", "当前 Job 绑定的 Canvas 不存在或归属不匹配。", "canvas_id");
  }

  // 按 key 排序加行锁，避免多 Worker 并发更新同一组 key 产生死锁。
  const ordered = input.items
    .map((item, originalIndex) => ({ item, originalIndex, key: normalizeCoverageItemKey(item.item_key) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const factIds = [...new Set(ordered.map((entry) => entry.item.evidence_fact_id).filter((id): id is string => Boolean(id)))];
  if (factIds.length > 0) {
    const validFacts = await tx<Array<{ id: string }>>`
      SELECT id
      FROM canvas_nodes
      WHERE canvas_id = ${input.canvasId}
        AND node_type = 'fact'
        AND id = ANY(${factIds}::uuid[])`;
    const validSet = new Set(validFacts.map((row) => String(row.id)));
    for (const entry of ordered) {
      const refId = entry.item.evidence_fact_id;
      if (refId && !validSet.has(refId)) {
        throw new ControlInputError(
          "invalid_node_ref",
          `evidence_fact_id(${refId}) 不属于当前 Canvas 的 Fact 节点；请先提交或读取当前画布的 Fact UUID 后重试。`,
          `items.${entry.originalIndex}.evidence_fact_id`,
        );
      }
    }
  }

  const savedByIndex = new Map<number, CoverageFrontierItemView>();
  for (const entry of ordered) {
    const { item, originalIndex, key } = entry;
    const [existing] = await tx<Array<Record<string, unknown>>>`
      SELECT id, status, title, surface_kind, evidence_fact_id, details_json
      FROM canvas_coverage_items
      WHERE canvas_id = ${input.canvasId} AND item_key = ${key}
      FOR UPDATE`;

    if (existing) {
      const currentStatus = String(existing.status) as CoverageItemStatus;
      if (!isValidCoverageStatusTransition(currentStatus, item.status)) {
        throw new ControlInputError(
          "invalid_payload",
          `覆盖条目 "${key}" 不允许从状态 "${currentStatus}" 直接迁移到 "${item.status}"；合法目标状态：${allowedNextCoverageStatuses(currentStatus).join(", ")}。`,
          `items.${originalIndex}.status`,
          {
            item_key: key,
            from_status: currentStatus,
            to_status: item.status,
            allowed_next: [...allowedNextCoverageStatuses(currentStatus)],
          },
        );
      }
      const nextTitle = item.title !== undefined ? item.title.trim() : String(existing.title ?? "");
      const nextFactId =
        item.evidence_fact_id !== undefined
          ? item.evidence_fact_id
          : (existing.evidence_fact_id ? String(existing.evidence_fact_id) : null);
      const nextDetails =
        item.details !== undefined
          ? { ...asJsonRecord(existing.details_json), ...item.details }
          : asJsonRecord(existing.details_json);

      const [updated] = await tx<Array<Record<string, unknown>>>`
        UPDATE canvas_coverage_items
        SET surface_kind = ${item.surface_kind},
            title = ${nextTitle},
            status = ${item.status},
            last_job_id = ${input.jobId},
            evidence_fact_id = ${nextFactId},
            details_json = ${tx.json(nextDetails as never)},
            updated_at = now()
        WHERE id = ${String(existing.id)}
        RETURNING *`;
      savedByIndex.set(originalIndex, mapRow(updated));
    } else {
      const [inserted] = await tx<Array<Record<string, unknown>>>`
        INSERT INTO canvas_coverage_items (
          project_id, canvas_id, item_key, surface_kind, title, status,
          source_job_id, last_job_id, evidence_fact_id, details_json
        )
        VALUES (
          ${input.projectId}, ${input.canvasId}, ${key}, ${item.surface_kind},
          ${(item.title ?? "").trim()}, ${item.status},
          ${input.jobId}, ${input.jobId}, ${item.evidence_fact_id ?? null},
          ${tx.json((item.details ?? {}) as never)}
        )
        RETURNING *`;
      savedByIndex.set(originalIndex, mapRow(inserted));
    }
  }

  const orderedResult = input.items.map((_, index) => savedByIndex.get(index)!);
  const summary = await loadCoverageFrontierCounts(tx, input.canvasId);

  // 同事务落语义审计事件，确保覆盖前沿变更可追溯。
  if (input.eventId) {
    const [seqRow] = await tx<Array<{ next_seq: number }>>`
      SELECT COALESCE(MAX(job_seq), 0)::int + 1 AS next_seq
      FROM events
      WHERE job_id = ${input.jobId}`;
    await tx`
      INSERT INTO events (job_id, event_id, job_seq, attempt_id, type, payload_json)
      VALUES (
        ${input.jobId},
        ${input.eventId},
        ${seqRow?.next_seq ?? 1},
        ${input.attemptId ?? null},
        'coverage',
        ${tx.json({
          count: orderedResult.length,
          keys: orderedResult.map((entry) => entry.item_key),
          summary,
        } as never)}
      )
      ON CONFLICT (job_id, event_id) DO NOTHING`;
  }

  return { items: orderedResult, summary };
}

/** 服务端分页筛选查询覆盖前沿（供 Agent Control API 与管理端 HTTP API 共用）。 */
export async function listCoverageFrontier(
  db: CoverageDb,
  input: {
    canvasId: string;
    status?: CoverageItemStatus;
    surfaceKind?: CoverageSurfaceKind;
    limit?: number;
    offset?: number;
  },
): Promise<{
  items: CoverageFrontierItemView[];
  summary: CoverageFrontierCounts;
  filtered_total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 50)), 100);
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const statusFilter = input.status ?? null;
  const kindFilter = input.surfaceKind ?? null;

  const [countRow] = await db<Array<{ total: number }>>`
    SELECT COUNT(*)::int AS total
    FROM canvas_coverage_items
    WHERE canvas_id = ${input.canvasId}
      AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
      AND (${kindFilter}::text IS NULL OR surface_kind = ${kindFilter})`;

  const rows = await db<Array<Record<string, unknown>>>`
    SELECT *
    FROM canvas_coverage_items
    WHERE canvas_id = ${input.canvasId}
      AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
      AND (${kindFilter}::text IS NULL OR surface_kind = ${kindFilter})
    ORDER BY
      CASE status
        WHEN 'in_progress' THEN 0
        WHEN 'untested' THEN 1
        WHEN 'blocked' THEN 2
        WHEN 'tested' THEN 3
        ELSE 4
      END ASC,
      updated_at DESC,
      id ASC
    LIMIT ${limit}
    OFFSET ${offset}`;

  const summary = await loadCoverageFrontierCounts(db, input.canvasId);
  const filteredTotal = Number(countRow?.total ?? 0);
  return {
    items: rows.map(mapRow),
    summary,
    filtered_total: filteredTotal,
    limit,
    offset,
    has_more: offset + rows.length < filteredTotal,
  };
}

export interface ProjectCoverageFrontierItemView extends CoverageFrontierItemView {
  preconditions?: CoverageFrontierPreconditionsSummary;
  blocking_reason?: string;
}

const DEFAULT_PROJECT_COVERAGE_LOOKBACK_CANVASES = 20;

/**
 * 聚合同一项目近期其他未归档 Canvas 的覆盖前沿摘要（纯只读、带字节上限、100% 域无关）：
 * - 仅纳入 `c.archived_at IS NULL` 且 `c.status = 'active'` 的未归档历史画布；
 * - 按 `surface_kind × status` 统计；
 * - 列出近期已测/已排除项及其脱敏清洗后的结构化 `preconditions`（来自关联 Fact 或条目 details_json）；
 * - 列出近期 `blocked` 项及脱敏清洗后的阻塞原因；
 * - 严格按 `project_id` 隔离，并排除当前 `canvas_id`（避免与本画布自身前沿重复）。
 */
export async function loadProjectCoverageFrontierSummary(
  db: CoverageDb,
  input: {
    readonly projectId: string;
    readonly excludeCanvasId?: string | null;
    readonly maxCanvases?: number;
    readonly maxBytes?: number;
    readonly maxCoveredItems?: number;
    readonly maxBlockedItems?: number;
  },
): Promise<ProjectCoverageFrontierSummary | null> {
  const maxCanvases = Math.min(Math.max(1, Math.trunc(input.maxCanvases ?? DEFAULT_PROJECT_COVERAGE_LOOKBACK_CANVASES)), 50);
  const excludeCanvasId = input.excludeCanvasId?.trim() || null;

  const recentCanvasRows = await db<Array<{ canvas_id: string }>>`
    SELECT i.canvas_id
    FROM canvas_coverage_items i
    JOIN canvases c
      ON c.id = i.canvas_id
     AND c.project_id = i.project_id
    WHERE i.project_id = ${input.projectId}::uuid
      AND c.archived_at IS NULL
      AND c.status = 'active'
      AND (${excludeCanvasId}::text IS NULL OR i.canvas_id <> ${excludeCanvasId})
    GROUP BY i.canvas_id
    ORDER BY MAX(i.updated_at) DESC, i.canvas_id ASC
    LIMIT ${maxCanvases}`;

  if (recentCanvasRows.length === 0) return null;
  const recentCanvasIds = recentCanvasRows.map((row) => String(row.canvas_id));

  const [bySurfaceKindRows, detailRows] = await Promise.all([
    db<Array<{ surface_kind: string; status: string; count: number | string }>>`
      SELECT i.surface_kind, i.status, COUNT(*)::int AS count
      FROM canvas_coverage_items i
      JOIN canvases c
        ON c.id = i.canvas_id
       AND c.project_id = i.project_id
      WHERE i.project_id = ${input.projectId}::uuid
        AND c.archived_at IS NULL
        AND c.status = 'active'
        AND i.canvas_id = ANY(${recentCanvasIds}::text[])
      GROUP BY i.surface_kind, i.status`,
    db<Array<{
      canvas_id: string;
      item_key: string;
      surface_kind: string;
      title: string | null;
      status: string;
      updated_at: Date | string;
      details_json: unknown;
      fact_body_json: unknown;
    }>>`
      SELECT i.canvas_id,
             i.item_key,
             i.surface_kind,
             i.title,
             i.status,
             i.updated_at,
             i.details_json,
             n.body_json AS fact_body_json
      FROM canvas_coverage_items i
      JOIN canvases c
        ON c.id = i.canvas_id
       AND c.project_id = i.project_id
      LEFT JOIN canvas_nodes n
        ON n.id = i.evidence_fact_id
       AND n.canvas_id = i.canvas_id
       AND n.node_type = 'fact'
      WHERE i.project_id = ${input.projectId}::uuid
        AND c.archived_at IS NULL
        AND c.status = 'active'
        AND i.canvas_id = ANY(${recentCanvasIds}::text[])
        AND i.status IN ('tested', 'ruled_out', 'blocked')
      ORDER BY i.updated_at DESC, i.id ASC
      LIMIT 120`,
  ]);

  return buildProjectCoverageFrontierSummary({
    rows: detailRows,
    bySurfaceKindRows,
    sourceCanvases: recentCanvasIds.length,
    maxBytes: input.maxBytes ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BYTES,
    maxCoveredItems: input.maxCoveredItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED,
    maxBlockedItems: input.maxBlockedItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED,
  });
}

/**
 * 项目级跨画布只读分页查询（供 `list_coverage_frontier({ scope: "project" })` 使用）：
 * - 严格按 `project_id` 边界过滤，并仅读取未归档画布（`c.archived_at IS NULL` 且 `c.status = 'active'`）；
 * - 对历史自由文本（`item_key`、`title`、`details`、`preconditions`、`blocking_reason`）执行凭据脱敏与控制字符清洗；
 * - 显式携带 `historical_reference_only: true` 与边界声明，不修改任何覆盖条目，不返回跨项目数据。
 */
export async function listProjectCoverageFrontier(
  db: CoverageDb,
  input: {
    readonly projectId: string;
    readonly excludeCanvasId?: string | null;
    readonly status?: CoverageItemStatus;
    readonly surfaceKind?: CoverageSurfaceKind;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<{
  scope: "project";
  historical_reference_only: true;
  boundary_notice: string;
  items: ProjectCoverageFrontierItemView[];
  summary: CoverageFrontierCounts;
  by_surface_kind: Readonly<Record<string, CoverageFrontierCounts>>;
  source_canvases: number;
  filtered_total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 50)), 100);
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const statusFilter = input.status ?? null;
  const kindFilter = input.surfaceKind ?? null;
  const excludeCanvasId = input.excludeCanvasId?.trim() || null;

  const [countRows, canvasCountRows, byKindRows, rows] = await Promise.all([
    db<Array<{ total: number }>>`
      SELECT COUNT(*)::int AS total
      FROM canvas_coverage_items i
      JOIN canvases c
        ON c.id = i.canvas_id
       AND c.project_id = i.project_id
      WHERE i.project_id = ${input.projectId}::uuid
        AND c.archived_at IS NULL
        AND c.status = 'active'
        AND (${excludeCanvasId}::text IS NULL OR i.canvas_id <> ${excludeCanvasId})
        AND (${statusFilter}::text IS NULL OR i.status = ${statusFilter})
        AND (${kindFilter}::text IS NULL OR i.surface_kind = ${kindFilter})`,
    db<Array<{ source_canvases: number }>>`
      SELECT COUNT(DISTINCT i.canvas_id)::int AS source_canvases
      FROM canvas_coverage_items i
      JOIN canvases c
        ON c.id = i.canvas_id
       AND c.project_id = i.project_id
      WHERE i.project_id = ${input.projectId}::uuid
        AND c.archived_at IS NULL
        AND c.status = 'active'
        AND (${excludeCanvasId}::text IS NULL OR i.canvas_id <> ${excludeCanvasId})`,
    db<Array<{ surface_kind: string; status: string; count: number | string }>>`
      SELECT i.surface_kind, i.status, COUNT(*)::int AS count
      FROM canvas_coverage_items i
      JOIN canvases c
        ON c.id = i.canvas_id
       AND c.project_id = i.project_id
      WHERE i.project_id = ${input.projectId}::uuid
        AND c.archived_at IS NULL
        AND c.status = 'active'
        AND (${excludeCanvasId}::text IS NULL OR i.canvas_id <> ${excludeCanvasId})
      GROUP BY i.surface_kind, i.status`,
    db<Array<Record<string, unknown>>>`
      SELECT i.*, n.body_json AS fact_body_json
      FROM canvas_coverage_items i
      JOIN canvases c
        ON c.id = i.canvas_id
       AND c.project_id = i.project_id
      LEFT JOIN canvas_nodes n
        ON n.id = i.evidence_fact_id
       AND n.canvas_id = i.canvas_id
       AND n.node_type = 'fact'
      WHERE i.project_id = ${input.projectId}::uuid
        AND c.archived_at IS NULL
        AND c.status = 'active'
        AND (${excludeCanvasId}::text IS NULL OR i.canvas_id <> ${excludeCanvasId})
        AND (${statusFilter}::text IS NULL OR i.status = ${statusFilter})
        AND (${kindFilter}::text IS NULL OR i.surface_kind = ${kindFilter})
      ORDER BY
        CASE i.status
          WHEN 'tested' THEN 0
          WHEN 'ruled_out' THEN 1
          WHEN 'blocked' THEN 2
          WHEN 'in_progress' THEN 3
          ELSE 4
        END ASC,
        i.updated_at DESC,
        i.id ASC
      LIMIT ${limit}
      OFFSET ${offset}`,
  ]);

  const bySurfaceKind: Record<string, CoverageFrontierCounts> = {};
  for (const row of byKindRows) {
    const kind = String(row.surface_kind || "other");
    if (!bySurfaceKind[kind]) {
      bySurfaceKind[kind] = { untested: 0, in_progress: 0, tested: 0, blocked: 0, ruled_out: 0, total: 0 };
    }
    const bucket = bySurfaceKind[kind]!;
    const n = Number(row.count ?? 0);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (row.status === "untested") bucket.untested += n;
    else if (row.status === "in_progress") bucket.in_progress += n;
    else if (row.status === "tested") bucket.tested += n;
    else if (row.status === "blocked") bucket.blocked += n;
    else if (row.status === "ruled_out") bucket.ruled_out += n;
    bucket.total = bucket.untested + bucket.in_progress + bucket.tested + bucket.blocked + bucket.ruled_out;
  }

  const summary = summarizeCoverageStatusRows(byKindRows);
  const filteredTotal = Number(countRows[0]?.total ?? 0);
  const items: ProjectCoverageFrontierItemView[] = rows.map((row) => {
    const base = mapRow(row);
    const preconditions = extractCoverageItemPreconditions(row.fact_body_json, row.details_json);
    const blockingReason = base.status === "blocked"
      ? extractCoverageBlockingReason(row.details_json, preconditions)
      : undefined;
    const sanitizedDetails = asJsonRecord(sanitizeHistoricalCoverageValue(base.details));
    return {
      ...base,
      item_key: sanitizeHistoricalCoverageText(base.item_key, 256) ?? base.item_key,
      title: sanitizeHistoricalCoverageText(base.title, 200) ?? "",
      details: sanitizedDetails,
      ...(preconditions ? { preconditions } : {}),
      ...(blockingReason ? { blocking_reason: blockingReason } : {}),
    };
  });

  return {
    scope: "project",
    historical_reference_only: true,
    boundary_notice: PROJECT_COVERAGE_HISTORICAL_REFERENCE_NOTICE,
    items,
    summary,
    by_surface_kind: Object.fromEntries(Object.entries(bySurfaceKind).sort(([a], [b]) => a.localeCompare(b))),
    source_canvases: Number(canvasCountRows[0]?.source_canvases ?? 0),
    filtered_total: filteredTotal,
    limit,
    offset,
    has_more: offset + items.length < filteredTotal,
  };
}

/** 读取当前画布 PlanObjective / PlanExecutionState 与覆盖计数，评估覆盖收口门。 */
export async function evaluateCoverageCloseBlocker(
  tx: CoverageDb,
  canvasId: string,
): Promise<CoverageCloseGateEvaluation> {
  const [canvas] = await tx<Array<{ target_json: unknown }>>`
    SELECT target_json FROM canvases WHERE id = ${canvasId}`;
  const objective = readPersistedPlanObjective(canvas?.target_json);
  const execution = readPlanExecutionState(canvas?.target_json);
  const counts = await loadCoverageFrontierCounts(tx, canvasId);
  return evaluateCoverageCloseGateFromState({ objective, execution, counts });
}
