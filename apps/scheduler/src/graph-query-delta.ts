/**
 * Job-scoped `graph_query({ kind: "delta", since_revision })` 增量新息投影（#1580）。
 * - 复用持久 `canvas_changes` 水位，按 `revision` 原子递增顺序分页交付，返回 `delivered_revision` 与 `next_cursor`：
 *   绝不返回未完整交付窗口的 `upper_revision` 导致调用方跳过记录；无法安全推进时标 `resync_required=true` 且保持旧水位；
 * - 识别人工处置等 `meta(kind="finding_disposition")` 变更及时间兜底，只改 Finding 处置也能被 `delta` 感知；
 * - 在单个 `REPEATABLE READ READ ONLY` 事务快照内同时读取增量变更与 `hub_decision_revision`，杜绝旧投影配新 HREV；
 * - 严格执行 `GraphScope` 盲审隔离（`verify` scope 隐藏 maker 标题/摘要/严重度，排除内部 job 节点与敏感键）。
 */
import { GRAPH_QUERY_LIMITS } from "@deepsonar/shared-types";
import { sql } from "./db.js";
import {
  parseCanvasRevision,
  projectCanvasEdge,
  projectCanvasNode,
  type CanvasDeltaRow,
} from "./canvas-delta.js";
import { ControlInputError } from "./control-input.js";
import { computeHubDecisionRevision } from "./domains/hub-orchestration/decision-revision.js";
import type { GraphScope } from "./graph.js";

const SECRET_KEY = /token|secret|password|authorization|credential|api[_-]?key|cookie/i;

export interface ScopedDeltaFindingRow {
  id: string;
  node_id: string | null;
  title: unknown;
  severity: unknown;
  verify_status: string;
  disposition: string;
  updated_at: Date | string | null;
}

export interface ScopedGraphDeltaSource {
  canvasId: string;
  upperRevision: string;
  floorRevision: string;
  rows: CanvasDeltaRow[];
  findings: ScopedDeltaFindingRow[];
  sourceRoles?: ReadonlyMap<string, string>;
  /** 同一一致性快照内计算的 Hub 决策版本（禁止跨事务混用旧投影与新 HREV）。 */
  hubDecisionRevision?: string;
  /** `since_revision` 对应变更行的提交时间，用于兜底捕获直接更新 findings 表的处置变化。 */
  sinceChangedAt?: Date | string | null;
}

export interface ScopedGraphDeltaProjection {
  items: Record<string, unknown>[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
  next_cursor?: string;
  hub_decision_revision?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stripSecrets(value: unknown, depth = 0): unknown {
  if (depth > 4 || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => stripSecrets(item, depth + 1));
  if (typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) continue;
    out[key] = stripSecrets(nested, depth + 1);
  }
  return out;
}

function shortText(value: unknown, max: number): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

function parseTimeMs(value: Date | string | null | undefined): number {
  if (!value) return Number.NaN;
  if (value instanceof Date) return value.getTime();
  return Date.parse(value);
}

function projectScopedNode(
  node: Record<string, unknown>,
  scope: GraphScope,
  sourceRoles?: ReadonlyMap<string, string>,
): Record<string, unknown> | null {
  const nodeType = String(node.node_type ?? "");
  // 与 buildGraphSnapshot 保持一致：内部 job 节点不进入模型图投影。
  if (!nodeType || nodeType === "job") return null;
  const body = asRecord(node.body_json) ?? {};
  const jobId = typeof node.job_id === "string" ? node.job_id : null;
  const sourceRole = jobId && sourceRoles?.get(jobId) ? sourceRoles.get(jobId) : undefined;

  if (scope === "verify" && nodeType === "finding") {
    // 盲审隔离：Verify 不读取 maker 自述标题、摘要或严重度。
    return {
      id: String(node.id),
      node_type: nodeType,
      status: node.status ?? null,
      verification_status: node.verification_status ?? null,
      updated_at: node.updated_at ?? null,
      blind_redacted: true,
    };
  }

  const summary = shortText(body.summary ?? body.description ?? "", 200);
  return stripSecrets({
    id: String(node.id),
    node_type: nodeType,
    title: shortText(node.title, 120),
    status: node.status ?? null,
    verification_status: node.verification_status ?? null,
    ...(sourceRole ? { source_role: sourceRole } : {}),
    ...(typeof body.role === "string" && body.role ? { role: body.role } : {}),
    ...(scope !== "verify" && typeof body.severity === "string" && body.severity ? { severity: body.severity } : {}),
    ...(summary ? { summary } : {}),
    updated_at: node.updated_at ?? null,
  }) as Record<string, unknown>;
}

function projectScopedFinding(finding: ScopedDeltaFindingRow, scope: GraphScope): Record<string, unknown> {
  if (scope === "verify") {
    return {
      finding_id: finding.id,
      node_id: finding.node_id,
      verify_status: finding.verify_status,
      disposition: finding.disposition,
      blind_redacted: true,
    };
  }
  return {
    finding_id: finding.id,
    node_id: finding.node_id,
    title: shortText(finding.title, 96),
    severity: finding.severity ?? null,
    verify_status: finding.verify_status,
    disposition: finding.disposition,
  };
}

function extractMetaFindingId(row: CanvasDeltaRow): string | null {
  if (row.entity_type !== "meta") return null;
  const proj = asRecord(row.projection_json);
  if (!proj || proj.kind !== "finding_disposition") return null;
  return typeof proj.finding_id === "string" && proj.finding_id.trim()
    ? proj.finding_id.trim()
    : row.entity_id || null;
}

interface ReducedDeltaBuckets {
  nodes: Map<string, { op: "upsert" | "delete"; value?: Record<string, unknown> }>;
  edges: Map<string, { op: "upsert" | "delete"; value?: Record<string, unknown> }>;
  metaFindingIds: Set<string>;
}

function applyRowToBuckets(
  buckets: ReducedDeltaBuckets,
  row: CanvasDeltaRow,
  scope: GraphScope,
  sourceRoles?: ReadonlyMap<string, string>,
): void {
  if (row.entity_type === "node") {
    if (row.op === "delete") {
      buckets.nodes.set(row.entity_id, { op: "delete" });
    } else {
      const wireNode = projectCanvasNode(row.projection_json);
      if (!wireNode) return;
      const scoped = projectScopedNode(wireNode, scope, sourceRoles);
      if (scoped) {
        buckets.nodes.set(row.entity_id, { op: "upsert", value: scoped });
      }
    }
    return;
  }
  if (row.entity_type === "edge") {
    if (row.op === "delete") {
      buckets.edges.set(row.entity_id, { op: "delete" });
    } else {
      const wireEdge = projectCanvasEdge(row.projection_json);
      if (wireEdge) buckets.edges.set(row.entity_id, { op: "upsert", value: wireEdge });
    }
    return;
  }
  const metaFindingId = extractMetaFindingId(row);
  if (metaFindingId) {
    buckets.metaFindingIds.add(metaFindingId);
  }
}

function materializeBuckets(
  buckets: ReducedDeltaBuckets,
  findings: readonly ScopedDeltaFindingRow[],
  scope: GraphScope,
  extraFindingIds: ReadonlySet<string>,
) {
  const upsertNodes: Record<string, unknown>[] = [];
  const deleteNodeIds: string[] = [];
  const changedNodeIds = new Set<string>();
  for (const [id, entry] of buckets.nodes) {
    changedNodeIds.add(id);
    if (entry.op === "delete") deleteNodeIds.push(id);
    else if (entry.value) upsertNodes.push(entry.value);
  }
  const upsertEdges: Record<string, unknown>[] = [];
  const deleteEdgeIds: string[] = [];
  for (const [id, entry] of buckets.edges) {
    if (entry.op === "delete") deleteEdgeIds.push(id);
    else if (entry.value) upsertEdges.push(entry.value);
  }
  const changedFindings = findings
    .filter(
      (f) =>
        (f.node_id && changedNodeIds.has(f.node_id)) ||
        buckets.metaFindingIds.has(f.id) ||
        extraFindingIds.has(f.id),
    )
    .map((f) => projectScopedFinding(f, scope));
  return { upsertNodes, deleteNodeIds, upsertEdges, deleteEdgeIds, changedFindings };
}

/** 将持久增量行按 Job `GraphScope` 裁剪为严格不漏读的原子 revision 分页新息。 */
export function projectScopedGraphDelta(input: {
  source: ScopedGraphDeltaSource;
  sinceRevision: string;
  scope: GraphScope;
  limit?: number;
}): ScopedGraphDeltaProjection {
  let since: bigint;
  let upper: bigint;
  let floor: bigint;
  try {
    since = parseCanvasRevision(input.sinceRevision);
    upper = parseCanvasRevision(input.source.upperRevision);
    floor = parseCanvasRevision(input.source.floorRevision);
  } catch {
    throw new ControlInputError("invalid_payload", "since_revision 必须是非负整数字符串", "since_revision");
  }
  if (since > upper) {
    throw new ControlInputError(
      "graph_query_cursor_gap",
      `since_revision(${since.toString()}) 超过当前画布水位 upper_revision(${upper.toString()})；请先调用 graph_query({kind:"overview"}) 获取最新水位`,
      "since_revision",
      {
        since_revision: since.toString(),
        floor_revision: floor.toString(),
        upper_revision: upper.toString(),
      },
    );
  }
  if (since < floor) {
    throw new ControlInputError(
      "graph_query_cursor_gap",
      `since_revision(${since.toString()}) 落后于保留下界 floor_revision(${floor.toString()})；请先调用 graph_query({kind:"overview"}) 或 index 重新同步，再从 upper_revision(${upper.toString()}) 继续增量读取`,
      "since_revision",
      {
        since_revision: since.toString(),
        floor_revision: floor.toString(),
        upper_revision: upper.toString(),
      },
    );
  }

  const cap = Math.min(Math.max(1, input.limit ?? GRAPH_QUERY_LIMITS.delta), GRAPH_QUERY_LIMITS.delta);
  const sortedRows = [...input.source.rows].sort((a, b) => {
    const ra = BigInt(String(a.revision));
    const rb = BigInt(String(b.revision));
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });

  // 按 revision 严格递增顺序逐条吸纳，确保任一可见输出桶不超 cap，从而精确计算 delivered_revision。
  const accepted: ReducedDeltaBuckets = {
    nodes: new Map(),
    edges: new Map(),
    metaFindingIds: new Set(),
  };
  let acceptedRowCount = 0;
  let lastDeliveredRevision = since;
  let stoppedEarly = false;
  const emptyExtra = new Set<string>();

  for (const row of sortedRows) {
    const candidate: ReducedDeltaBuckets = {
      nodes: new Map(accepted.nodes),
      edges: new Map(accepted.edges),
      metaFindingIds: new Set(accepted.metaFindingIds),
    };
    applyRowToBuckets(candidate, row, input.scope, input.source.sourceRoles);
    const preview = materializeBuckets(candidate, input.source.findings, input.scope, emptyExtra);
    const exceedsCap =
      preview.upsertNodes.length > cap ||
      preview.deleteNodeIds.length > cap ||
      preview.upsertEdges.length > cap ||
      preview.deleteEdgeIds.length > cap ||
      preview.changedFindings.length > cap;
    if (exceedsCap) {
      stoppedEarly = true;
      break;
    }
    accepted.nodes = candidate.nodes;
    accepted.edges = candidate.edges;
    accepted.metaFindingIds = candidate.metaFindingIds;
    acceptedRowCount += 1;
    lastDeliveredRevision = BigInt(String(row.revision));
  }

  // 完整交付窗口末页时，并入时间兜底捕获的 Finding 处置变化（或 since=0 初始 Finding）。
  const extraFindingIds = new Set<string>();
  if (!stoppedEarly) {
    const sinceMs = parseTimeMs(input.source.sinceChangedAt);
    for (const f of input.source.findings) {
      if (since === 0n) {
        extraFindingIds.add(f.id);
      } else if (Number.isFinite(sinceMs)) {
        const updatedMs = parseTimeMs(f.updated_at);
        if (Number.isFinite(updatedMs) && updatedMs > sinceMs) {
          extraFindingIds.add(f.id);
        }
      }
    }
  }

  const materialized = materializeBuckets(accepted, input.source.findings, input.scope, extraFindingIds);
  const omitted: Record<string, number> = {};
  let hasMore = false;
  let resyncRequired = false;
  let deliveredRevision: bigint;
  let changedFindingsPage = materialized.changedFindings;

  if (stoppedEarly) {
    const omittedRows = sortedRows.length - acceptedRowCount;
    omitted.changes = omittedRows;
    if (acceptedRowCount > 0 && lastDeliveredRevision > since) {
      deliveredRevision = lastDeliveredRevision;
      hasMore = true;
    } else {
      // 单条变更本身超出 cap：不得推进水位，要求调用方走 overview/index 重同步。
      deliveredRevision = since;
      resyncRequired = true;
    }
  } else if (materialized.changedFindings.length > cap) {
    // 非 revision 索引的兜底 Finding 数量超 cap：不得推进至 upper 跳过未交付 Finding。
    changedFindingsPage = materialized.changedFindings.slice(0, cap);
    omitted.changed_findings = materialized.changedFindings.length - cap;
    deliveredRevision = since;
    resyncRequired = true;
  } else {
    deliveredRevision = upper;
  }

  const truncated = stoppedEarly || resyncRequired || Object.keys(omitted).length > 0;
  const deleteNodeSet = new Set(materialized.deleteNodeIds);
  const hasChanges =
    materialized.upsertNodes.length > 0 ||
    materialized.deleteNodeIds.length > 0 ||
    materialized.upsertEdges.length > 0 ||
    materialized.deleteEdgeIds.length > 0 ||
    changedFindingsPage.length > 0 ||
    resyncRequired;

  const referableIds = materialized.upsertNodes
    .filter((node) => {
      const t = String(node.node_type ?? "");
      return (t === "root" || t === "fact" || t === "finding") && !deleteNodeSet.has(String(node.id));
    })
    .map((node) => String(node.id));

  const completeSnapshot = !hasMore && !resyncRequired;
  return {
    items: [
      {
        since_revision: since.toString(),
        delivered_revision: deliveredRevision.toString(),
        upper_revision: upper.toString(),
        floor_revision: floor.toString(),
        scope: input.scope,
        has_changes: hasChanges,
        has_more: hasMore,
        resync_required: resyncRequired,
        upsert_nodes: materialized.upsertNodes,
        delete_node_ids: materialized.deleteNodeIds,
        upsert_edges: materialized.upsertEdges,
        delete_edge_ids: materialized.deleteEdgeIds,
        changed_findings: changedFindingsPage,
      },
    ],
    truncated,
    omitted,
    referable_ids: referableIds,
    ...(hasMore ? { next_cursor: deliveredRevision.toString() } : {}),
    // 仅当本页已完整交付至 upper_revision（无后续分页且无需重同步）时，才发放同快照 HREV 供决策提交。
    ...(completeSnapshot && input.source.hubDecisionRevision
      ? { hub_decision_revision: input.source.hubDecisionRevision }
      : {}),
  };
}

/**
 * 在单个 `REPEATABLE READ READ ONLY` 快照事务内读取：
 * 1. 画布持久水位与 `since_revision` 提交时间；
 * 2. 增量变更日志 `canvas_changes`；
 * 3. Finding 列表与 Job 来源角色；
 * 4. 同一快照点上的 `hub_decision_revision`（杜绝投影与 HREV 跨事务撕裂）。
 */
export async function loadCanvasDeltaForGraphQuery(
  db: typeof sql,
  canvasId: string,
  sinceRevision: string,
  excludeJobId?: string | null,
): Promise<ScopedGraphDeltaSource> {
  const since = parseCanvasRevision(sinceRevision);
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const [canvas] = await tx`
      SELECT id, change_revision, change_floor_revision
      FROM canvases
      WHERE id = ${canvasId}`;
    if (!canvas) {
      throw new ControlInputError("invalid_payload", "current Job Canvas does not exist", "canvas_id");
    }
    const upper = BigInt(String(canvas.change_revision ?? 0));
    const floor = BigInt(String(canvas.change_floor_revision ?? 0));

    let sinceChangedAt: Date | string | null = null;
    if (since > 0n && since >= floor && since <= upper) {
      const [cursorRow] = await tx<Array<{ changed_at: Date | string | null }>>`
        SELECT changed_at
        FROM canvas_changes
        WHERE canvas_id = ${canvasId}
          AND revision = ${since.toString()}::bigint
        LIMIT 1`;
      sinceChangedAt = cursorRow?.changed_at ?? null;
    }

    const rows =
      since >= floor && since <= upper
        ? await tx<CanvasDeltaRow[]>`
            SELECT revision, entity_type, entity_id, op, projection_json
            FROM canvas_changes
            WHERE canvas_id = ${canvasId}
              AND revision > ${since.toString()}::bigint
              AND revision <= ${upper.toString()}::bigint
            ORDER BY revision ASC`
        : [];
    const findings = await tx<ScopedDeltaFindingRow[]>`
      SELECT f.id, f.node_id, f.title, f.severity, f.verify_status, f.disposition, f.updated_at
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE j.canvas_id = ${canvasId}
      ORDER BY f.updated_at ASC, f.id ASC`;
    const roleRows = await tx<Array<{ id: string; source_role: string | null }>>`
      SELECT id, COALESCE(NULLIF(BTRIM(agent_snapshot_json->>'name'), ''), NULLIF(BTRIM(type), '')) AS source_role
      FROM jobs
      WHERE canvas_id = ${canvasId}`;
    const sourceRoles = new Map<string, string>();
    for (const row of roleRows) {
      if (row.source_role) sourceRoles.set(String(row.id), String(row.source_role));
    }
    const hubDecisionRevision = await computeHubDecisionRevision(tx, canvasId, excludeJobId);
    return {
      canvasId,
      upperRevision: upper.toString(),
      floorRevision: floor.toString(),
      rows,
      findings,
      sourceRoles,
      hubDecisionRevision,
      sinceChangedAt,
    };
  });
}
