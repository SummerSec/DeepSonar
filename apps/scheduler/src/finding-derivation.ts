import {
  DERIVED_FROM_FINDING_IDS_MAX,
  DERIVED_FROM_FINDING_IDS_MIN,
  normalizeDerivedFromFindingIds,
  type ArtifactRelationInput,
  type DerivedFromFindingSummary,
} from "@deepsonar/shared-types";
import { actorHasScope, type Actor } from "./auth.js";
import { CONTROL_INPUT_ERROR_CODES, ControlInputError } from "./control-input.js";
import type { sql } from "./db.js";
import type { EventIngestionTransaction } from "./domains/event-ingestion/application.js";
import { isUuid, projectScopeAllows } from "./project-scope.js";

type DerivationDb = typeof sql | EventIngestionTransaction;

export interface ResolvedDerivedFromTarget {
  findingId: string;
  artifactId: string | null;
  nodeId: string | null;
  nodeCanvasId: string | null;
  originCanvasId: string | null;
  inComposeSeeds: boolean;
}

export interface ResolvedDerivedFromResult {
  ids: string[];
  targets: ResolvedDerivedFromTarget[];
  artifactRelations: ArtifactRelationInput[];
}

export interface ResolveDerivedFromInput {
  projectId: string;
  canvasId: string | null;
  composeSeedFindingIds?: ReadonlySet<string>;
  rawIds: readonly string[];
  selfFindingId?: string | null;
}

interface CandidateFindingRow {
  id: string;
  project_id: string;
  artifact_id: string | null;
  node_id: string | null;
  origin_canvas_id: string | null;
  node_canvas_id: string | null;
}

function invalidDerivedFromError(
  message: string,
  path: string,
  reason: string,
): ControlInputError {
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidFindingRef,
    message,
    path,
    {
      expected: {
        kind: "derived_from_finding_ids",
        min: DERIVED_FROM_FINDING_IDS_MIN,
        max: DERIVED_FROM_FINDING_IDS_MAX,
        scope: "same_canvas_or_compose_seeds",
        reason,
      },
    },
  );
}

/**
 * 在 emit_finding 事务内强校验 derived_from_finding_ids：
 * - 1–8 条去重 UUID，不得指向自身；
 * - 每条必须存在、属于当前 project_id；
 * - 必须位于当前上下文作用域内（同 canvas_id 的已有 Finding，或当前 compose Canvas 的冻结 seed_finding_ids）。
 * 任一不合规返回可修正 ControlInputError(invalid_finding_ref)，供同会话 RepairFeedback 闭环修正。
 */
export async function resolveDerivedFromFindings(
  tx: DerivationDb,
  input: ResolveDerivedFromInput,
): Promise<ResolvedDerivedFromResult> {
  if (!Array.isArray(input.rawIds) || input.rawIds.length < DERIVED_FROM_FINDING_IDS_MIN) {
    throw invalidDerivedFromError(
      `derived_from_finding_ids 不能为空，至少需提供 ${DERIVED_FROM_FINDING_IDS_MIN} 条来源 Finding UUID；如无需关联请省略该字段后重提。`,
      "derived_from_finding_ids",
      "empty",
    );
  }
  if (input.rawIds.length > DERIVED_FROM_FINDING_IDS_MAX) {
    throw invalidDerivedFromError(
      `derived_from_finding_ids 最多允许 ${DERIVED_FROM_FINDING_IDS_MAX} 条来源 Finding UUID；请精简至 ${DERIVED_FROM_FINDING_IDS_MAX} 条以内后使用新 Idempotency-Key 重提。`,
      "derived_from_finding_ids",
      "too_many",
    );
  }

  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  const selfId = input.selfFindingId?.trim().toLowerCase() ?? null;

  for (const [index, rawId] of input.rawIds.entries()) {
    const fieldPath = `derived_from_finding_ids.${index}`;
    if (typeof rawId !== "string" || !isUuid(rawId.trim())) {
      throw invalidDerivedFromError(
        `字段 ${fieldPath} 不是合法的 Finding UUID；请提供当前作用域内已有 Finding 的 canonical UUID 后重提。`,
        fieldPath,
        "invalid_uuid",
      );
    }
    const id = rawId.trim().toLowerCase();
    if (seen.has(id)) {
      throw invalidDerivedFromError(
        `derived_from_finding_ids 包含重复引用（${fieldPath}）；请去除重复 UUID 后使用新 Idempotency-Key 重提。`,
        fieldPath,
        "duplicate",
      );
    }
    if (selfId && id === selfId) {
      throw invalidDerivedFromError(
        `derived_from_finding_ids 不得指向当前 Finding 自身（${fieldPath}）；请仅引用已有来源 Finding UUID 后重提。`,
        fieldPath,
        "self_reference",
      );
    }
    seen.add(id);
    normalizedIds.push(id);
  }

  const rows = await (tx as typeof sql)<CandidateFindingRow[]>`
    SELECT f.id::text AS id,
           f.project_id::text AS project_id,
           f.artifact_id::text AS artifact_id,
           f.node_id::text AS node_id,
           j.canvas_id::text AS origin_canvas_id,
           n.canvas_id::text AS node_canvas_id
    FROM findings f
    JOIN jobs j ON j.id = f.job_id
    LEFT JOIN canvas_nodes n ON n.id = f.node_id AND n.node_type = 'finding'
    WHERE f.id = ANY(${normalizedIds}::uuid[])`;

  const byId = new Map(rows.map((row) => [String(row.id).toLowerCase(), row]));
  const expectedProjectId = input.projectId.toLowerCase();
  const targets: ResolvedDerivedFromTarget[] = [];
  const artifactRelations: ArtifactRelationInput[] = [];
  const seenArtifacts = new Set<string>();

  for (const [index, id] of normalizedIds.entries()) {
    const fieldPath = `derived_from_finding_ids.${index}`;
    const row = byId.get(id);
    if (!row) {
      throw invalidDerivedFromError(
        `字段 ${fieldPath} 引用的 Finding 不存在（悬空引用）；请核对同画布已有 Finding 或当前 compose 任务冻结种子 UUID 后使用新 Idempotency-Key 重提。`,
        fieldPath,
        "not_found",
      );
    }
    // 禁止回显跨项目 Finding 标题或项目 ID，避免信息泄露。
    if (String(row.project_id).toLowerCase() !== expectedProjectId) {
      throw invalidDerivedFromError(
        `字段 ${fieldPath} 引用的 Finding 不属于当前项目（禁止跨项目关联）；请移除跨项目 UUID 并仅引用当前项目作用域内的 Finding 后重提。`,
        fieldPath,
        "cross_project",
      );
    }
    const originCanvasId = row.origin_canvas_id ? String(row.origin_canvas_id) : null;
    const inSameCanvas = Boolean(input.canvasId && originCanvasId && originCanvasId === input.canvasId);
    const inComposeSeeds = Boolean(input.composeSeedFindingIds && input.composeSeedFindingIds.has(id));
    if (!inSameCanvas && !inComposeSeeds) {
      throw invalidDerivedFromError(
        `字段 ${fieldPath} 引用的 Finding 超出当前上下文作用域（仅允许同画布已有 Finding，或当前 compose 画布冻结的 seed_finding_ids）；请仅引用作用域内的 Finding UUID 后重提。`,
        fieldPath,
        "out_of_scope",
      );
    }

    const artifactId = row.artifact_id ? String(row.artifact_id) : null;
    const nodeId = row.node_id ? String(row.node_id) : null;
    const nodeCanvasId = row.node_canvas_id ? String(row.node_canvas_id) : null;
    targets.push({
      findingId: id,
      artifactId,
      nodeId,
      nodeCanvasId,
      originCanvasId,
      inComposeSeeds,
    });
    if (artifactId && !seenArtifacts.has(artifactId.toLowerCase())) {
      seenArtifacts.add(artifactId.toLowerCase());
      artifactRelations.push({
        to_artifact_id: artifactId,
        relation_type: "derived_from",
      });
    }
  }

  return { ids: normalizedIds, targets, artifactRelations };
}

/** 仅筛选 node_id 位于当前画布内的来源 Finding 节点，用于同事务写入 canvas_edges('derived_from')。 */
export function sameCanvasDerivedFromTargetNodeIds(
  targets: readonly ResolvedDerivedFromTarget[],
  canvasId: string | null,
): string[] {
  if (!canvasId) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const target of targets) {
    if (!target.nodeId || target.nodeCanvasId !== canvasId) continue;
    const key = target.nodeId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target.nodeId);
  }
  return out;
}

/** 从 Finding raw_json 读取规范化的 derived_from_finding_ids（排除自引用与非法项）。 */
export function readDerivedFromFindingIdsFromRaw(rawJson: unknown, selfFindingId?: string | null): string[] {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) return [];
  const raw = (rawJson as Record<string, unknown>).derived_from_finding_ids;
  if (!Array.isArray(raw)) return [];
  const selfLower = selfFindingId?.trim().toLowerCase() ?? null;
  return normalizeDerivedFromFindingIds(raw).filter((id) => id !== selfLower);
}

/** 校验调用方是否具备 findings:read 权限（GET /findings/:id 已有路由门禁，此处为只读投影纵深防御）。 */
export function actorCanReadDerivedFromFindings(
  actor: Actor | undefined,
  findingProjectId: string,
): boolean {
  if (!actor) return true;
  if (!projectScopeAllows(actor.projectId, findingProjectId)) return false;
  return actorHasScope(actor, "findings:read");
}

interface DerivedFromSummaryRow {
  id: string;
  title: string;
  severity: string | null;
  verify_status: string;
  disposition: string;
  canvas_id: string | null;
}

/**
 * 只读加载复合 Finding 的来源摘要（derived_from_findings）：
 * - 合并 raw_json.derived_from_finding_ids（覆盖无 artifact_id 的历史 Finding）与 artifact_relations('derived_from')；
 * - 强制同项目边界 + 调用方 findings:read / projectId 过滤，绝不泄露跨项目记录；
 * - 仅返回 id、title、severity、verify_status、disposition、canvas_id 摘要。
 */
export async function loadDerivedFromFindings(
  db: typeof sql,
  input: {
    findingId: string;
    projectId: string;
    artifactId?: string | null;
    rawJson?: unknown;
    actor?: Actor;
  },
): Promise<DerivedFromFindingSummary[]> {
  if (!actorCanReadDerivedFromFindings(input.actor, input.projectId)) return [];
  const rawIds = readDerivedFromFindingIdsFromRaw(input.rawJson, input.findingId);
  const artifactId = input.artifactId && isUuid(input.artifactId) ? input.artifactId : null;
  if (rawIds.length === 0 && !artifactId) return [];

  let rows: DerivedFromSummaryRow[];
  if (rawIds.length > 0 && artifactId) {
    rows = await db<DerivedFromSummaryRow[]>`
      SELECT f.id::text AS id,
             f.title,
             f.severity,
             f.verify_status,
             f.disposition,
             j.canvas_id::text AS canvas_id
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE f.project_id = ${input.projectId}
        AND f.id <> ${input.findingId}
        AND (
          f.id = ANY(${rawIds}::uuid[])
          OR f.artifact_id IN (
            SELECT ar.to_artifact_id
            FROM artifact_relations ar
            WHERE ar.from_artifact_id = ${artifactId}::uuid
              AND ar.relation_type = 'derived_from'
          )
        )
      ORDER BY f.created_at ASC, f.id ASC`;
  } else if (rawIds.length > 0) {
    rows = await db<DerivedFromSummaryRow[]>`
      SELECT f.id::text AS id,
             f.title,
             f.severity,
             f.verify_status,
             f.disposition,
             j.canvas_id::text AS canvas_id
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE f.project_id = ${input.projectId}
        AND f.id <> ${input.findingId}
        AND f.id = ANY(${rawIds}::uuid[])
      ORDER BY f.created_at ASC, f.id ASC`;
  } else {
    rows = await db<DerivedFromSummaryRow[]>`
      SELECT f.id::text AS id,
             f.title,
             f.severity,
             f.verify_status,
             f.disposition,
             j.canvas_id::text AS canvas_id
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE f.project_id = ${input.projectId}
        AND f.id <> ${input.findingId}
        AND f.artifact_id IN (
          SELECT ar.to_artifact_id
          FROM artifact_relations ar
          WHERE ar.from_artifact_id = ${artifactId}::uuid
            AND ar.relation_type = 'derived_from'
        )
      ORDER BY f.created_at ASC, f.id ASC`;
  }

  const orderByRawId = new Map(rawIds.map((id, index) => [id, index]));
  rows.sort((left, right) => {
    const leftOrder = orderByRawId.get(String(left.id).toLowerCase());
    const rightOrder = orderByRawId.get(String(right.id).toLowerCase());
    if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
    if (leftOrder !== undefined) return -1;
    if (rightOrder !== undefined) return 1;
    return 0;
  });

  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    severity: row.severity == null ? null : String(row.severity),
    verify_status: String(row.verify_status),
    disposition: String(row.disposition),
    canvas_id: row.canvas_id == null ? null : String(row.canvas_id),
  }));
}
