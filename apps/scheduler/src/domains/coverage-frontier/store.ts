/**
 * #1579 Canvas 覆盖前沿持久存储操作（行锁状态迁移、跨画布防越权、分页筛选与收口门查询）。
 */
import type {
  CoverageItemStatus,
  CoverageItemUpsertInput,
  CoverageSurfaceKind,
} from "@deepsonar/shared-types";
import type { sql } from "../../db.js";
import { ControlInputError } from "../../control-input.js";
import { readPersistedPlanObjective, readPlanExecutionState } from "../plan-protocol/objective.js";
import {
  allowedNextCoverageStatuses,
  evaluateCoverageCloseGateFromState,
  isValidCoverageStatusTransition,
  normalizeCoverageItemKey,
  summarizeCoverageStatusRows,
  type CoverageCloseGateEvaluation,
  type CoverageFrontierCounts,
  type CoverageFrontierItemView,
} from "./model.js";

export type CoverageDb = typeof sql;

function iso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : "";
  return value ? String(value) : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
    details: asRecord(row.details_json),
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
          ? { ...asRecord(existing.details_json), ...item.details }
          : asRecord(existing.details_json);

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
