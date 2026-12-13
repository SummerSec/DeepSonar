/**
 * Job-scoped `graph_query({ kind: "delta", since_revision })` 增量新息投影（#1580）。
 * - 复用 `canvas-delta.ts` 的持久 revision 水位归约，避免重复读取全量画布；
 * - 严格执行 `GraphScope` 盲审隔离（`verify` scope 隐藏 maker 标题/摘要/严重度，所有 scope 排除内部 job 节点与敏感键）；
 * - 当水位落后保留窗口或超前当前版本时抛出可修正 `graph_query_cursor_gap`。
 */
import { GRAPH_QUERY_LIMITS } from "@deepsonar/shared-types";
import { sql } from "./db.js";
import { buildCanvasDelta, parseCanvasRevision, type CanvasDeltaRow } from "./canvas-delta.js";
import { ControlInputError } from "./control-input.js";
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
}

export interface ScopedGraphDeltaProjection {
  items: Record<string, unknown>[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
  next_cursor?: string;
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

/** 将持久增量行按 Job `GraphScope` 裁剪为有界新息对象。 */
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
    throw new ControlInputError(
      "invalid_payload",
      "since_revision 必须是非负整数字符串",
      "since_revision",
    );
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
  const wire = buildCanvasDelta(input.source.canvasId, since, upper, floor, input.source.rows);

  const scopedNodes = wire.upsert_nodes
    .map((node) => projectScopedNode(node, input.scope, input.source.sourceRoles))
    .filter((node): node is Record<string, unknown> => node !== null);
  const deletedNodeSet = new Set(wire.delete_node_ids);
  const changedNodeIds = new Set([
    ...scopedNodes.map((n) => String(n.id)),
    ...wire.delete_node_ids,
  ]);

  const upsertNodesPage = scopedNodes.slice(0, cap);
  const deleteNodeIdsPage = wire.delete_node_ids.slice(0, cap);
  const upsertEdgesPage = wire.upsert_edges.slice(0, cap);
  const deleteEdgeIdsPage = wire.delete_edge_ids.slice(0, cap);

  const relevantFindings = input.source.findings
    .filter((f) => (f.node_id && changedNodeIds.has(f.node_id)) || since === 0n)
    .map((f) => projectScopedFinding(f, input.scope));
  const changedFindingsPage = relevantFindings.slice(0, cap);

  const omitted: Record<string, number> = {};
  if (scopedNodes.length > upsertNodesPage.length) omitted.upsert_nodes = scopedNodes.length - upsertNodesPage.length;
  if (wire.delete_node_ids.length > deleteNodeIdsPage.length) omitted.delete_node_ids = wire.delete_node_ids.length - deleteNodeIdsPage.length;
  if (wire.upsert_edges.length > upsertEdgesPage.length) omitted.upsert_edges = wire.upsert_edges.length - upsertEdgesPage.length;
  if (wire.delete_edge_ids.length > deleteEdgeIdsPage.length) omitted.delete_edge_ids = wire.delete_edge_ids.length - deleteEdgeIdsPage.length;
  if (relevantFindings.length > changedFindingsPage.length) omitted.changed_findings = relevantFindings.length - changedFindingsPage.length;

  const truncated = Object.keys(omitted).length > 0;
  const hasChanges =
    upsertNodesPage.length > 0 ||
    deleteNodeIdsPage.length > 0 ||
    upsertEdgesPage.length > 0 ||
    deleteEdgeIdsPage.length > 0 ||
    changedFindingsPage.length > 0;

  const referableIds = upsertNodesPage
    .filter((node) => {
      const t = String(node.node_type ?? "");
      return (t === "root" || t === "fact" || t === "finding") && !deletedNodeSet.has(String(node.id));
    })
    .map((node) => String(node.id));

  return {
    items: [
      {
        since_revision: since.toString(),
        upper_revision: upper.toString(),
        floor_revision: floor.toString(),
        scope: input.scope,
        has_changes: hasChanges,
        upsert_nodes: upsertNodesPage,
        delete_node_ids: deleteNodeIdsPage,
        upsert_edges: upsertEdgesPage,
        delete_edge_ids: deleteEdgeIdsPage,
        changed_findings: changedFindingsPage,
      },
    ],
    truncated,
    omitted,
    referable_ids: referableIds,
  };
}

/** 在一致只读事务内读取当前画布持久 revision 水位与增量变更日志。 */
export async function loadCanvasDeltaForGraphQuery(
  db: typeof sql,
  canvasId: string,
  sinceRevision: string,
): Promise<ScopedGraphDeltaSource> {
  const since = parseCanvasRevision(sinceRevision);
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [canvas] = await tx`
      SELECT id, change_revision, change_floor_revision
      FROM canvases
      WHERE id = ${canvasId}
      FOR SHARE`;
    if (!canvas) {
      throw new ControlInputError("invalid_payload", "current Job Canvas does not exist", "canvas_id");
    }
    const upper = BigInt(String(canvas.change_revision ?? 0));
    const floor = BigInt(String(canvas.change_floor_revision ?? 0));
    const rows = since >= floor && since <= upper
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
    return {
      canvasId,
      upperRevision: upper.toString(),
      floorRevision: floor.toString(),
      rows,
      findings,
      sourceRoles,
    };
  });
}
