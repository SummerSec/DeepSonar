import {
  GRAPH_QUERY_LIMITS,
  projectCompletionRecovery,
  GraphQueryPayload,
  type GraphQueryKind,
  type GraphQueryPayload as GraphQueryInput,
  type SharedAssetIsolationMode,
} from "@deepsonar/shared-types";
import { sql } from "./db.js";
import { withoutHumanEvidence } from "./finding-evidence.js";
import { ControlInputError } from "./control-input.js";
import { queryPlanGap, mergePlanRead, type PlanReadProof } from "./domains/plan-protocol/gap-query.js";
import { config } from "./config.js";
import { isSeverityInVerifyScope, normalizeFindingArtifactRefs } from "./verify.js";
import { findingVerificationSummaries } from "./verify-summaries.js";
import { taskTargetForPrompt } from "./task-compose.js";
import {
  deriveDefaultPlanObjective,
  readPersistedPlanObjective,
  type PersistedPlanObjective,
} from "./domains/plan-protocol/objective.js";
import { rulesForProject } from "./core.js";
import { taskInputSha256 } from "./domains/plan-protocol/task-input.js";
import {
  humanHintProjection,
  idsMentionedInText,
  normalizeCanvasSourceRole,
  planObjectiveReadHandle,
  projectVerifyFinding,
  projectedFactPreconditions,
  projectedQuantities,
  serializeFindingStatusIndex,
  short,
} from "./graph.js";
import { isBlindCoverageScope } from "./domains/coverage-frontier/runtime-bridge.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";
import { buildAgentOperationNote } from "./domains/platform-api/agent-note.js";
import { computeHubDecisionRevision } from "./domains/hub-orchestration/decision-revision.js";
import type { GraphScope } from "./graph.js";
import {
  loadCanvasDeltaForGraphQuery,
  projectScopedGraphDelta,
  type ScopedGraphDeltaProjection,
} from "./graph-query-delta.js";
import {
  extractUpstreamAnchors,
  locationParts,
  matchUpstreamAnchors,
  queryProjectFindingDetailForAgent,
  queryProjectFindingsForAgent,
} from "./domains/finding-research/index.js";
import {
  allowsContextProjectionForScope,
  filterWorkspaceSnapshotsForGraphRole,
  loadCanvasCoverageFrontierForGraph,
  loadCanvasWorkspaceSnapshotsForGraph,
  type GraphCoverageFrontierProjection,
  type GraphRoleBoundary,
  type GraphWorkspaceSnapshotProjection,
} from "./graph-context-projections.js";

/** Immutable transport/projection boundary, independent of opt-in cumulative quotas. */
export const GRAPH_QUERY_MAX_RESPONSE_BYTES = 512_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_KEY = /token|secret|password|authorization|credential|api[_-]?key|cookie/i;
const OPEN_INTENT = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);

export interface GraphQueryBudget {
  /** null means no configured cumulative quota; each query remains bounded. */
  calls_left: number | null;
  bytes_left: number | null;
}

export interface GraphQueryResult {
  accepted: true;
  operation: "graph_query";
  kind: GraphQueryKind;
  hub_decision_revision?: string;
  truncated: boolean;
  omitted: Record<string, number>;
  items: unknown[];
  referable_ids: string[];
  budget: GraphQueryBudget;
  next_cursor?: string;
  note: string;
}

export interface GraphQueryState {
  plan_read?: PlanReadProof;
  calls: number;
  bytes: number;
  projected_node_ids: string[];
  blocked: boolean;
  trail: Array<{
    at: string;
    kind: string;
    item_count: number;
    truncated: boolean;
    duration_ms: number;
    omitted: Record<string, number>;
  }>;
}

export class GraphQueryBudgetError extends Error {
  readonly code = "graph_query_budget_exceeded" as const;
  readonly remaining: { calls: number | null; bytes: number | null };
  readonly blocked: boolean;

  constructor(remaining: { calls: number | null; bytes: number | null }, blocked: boolean) {
    super(
      `[graph_query_budget_exceeded] graph_query budget exhausted (calls_left=${remaining.calls}, bytes_left=${remaining.bytes}); narrow the query or use overview`,
    );
    this.name = "GraphQueryBudgetError";
    this.remaining = remaining;
    this.blocked = blocked;
  }
}

type CanvasNode = {
  id: string;
  node_type: string;
  title: string;
  body_json: Record<string, unknown>;
  status: string | null;
  verification_status: string | null;
  job_id: string | null;
  source_role?: string | null;
  created_at: Date | string;
};

type CanvasEdge = {
  from_node_id: string;
  to_node_id: string;
  edge_type: string;
};

type VisibleFinding = {
  id: string;
  node_id: string;
  title: unknown;
  severity: unknown;
  location: unknown;
  summary: unknown;
  verify_status: unknown;
  imported: boolean;
  evidence_refs?: unknown;
};

export interface CanvasGraph {
  canvasId: string;
  canvasRevision?: string;
  hubDecisionRevision?: string;
  goal: string;
  target: Record<string, unknown>;
  promptTarget: Record<string, unknown>;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  findings: VisibleFinding[];
  verificationSummaries: Map<string, Record<string, unknown>>;
  workspaceSnapshots?: GraphWorkspaceSnapshotProjection[];
  coverageFrontier?: GraphCoverageFrontierProjection | null;
}

export interface GraphQueryStore {
  loadPlanObjective?(jobId: string, canvasId: string): Promise<{
    items: Record<string, unknown>[];
    truncated: false;
    omitted: Record<string, number>;
    referable_ids: string[];
    next_cursor?: string;
  }>;
  loadPlanGap?(jobId:string,canvasId:string,input:GraphQueryInput):Promise<ReturnType<typeof projectKind> & {plan_read:PlanReadProof}>;
  loadCanvasDelta?(canvasId: string, sinceRevision: string, scope: GraphScope, limit: number, excludeJobId?: string | null): Promise<ScopedGraphDeltaProjection>;
  loadProjectFindings?(jobId: string, canvasId: string, input: GraphQueryInput): Promise<{
    items: Record<string, unknown>[];
    truncated: boolean;
    omitted: Record<string, number>;
    referable_ids: string[];
    next_cursor?: string;
  }>;
  loadProjectFindingDetail?(jobId: string, canvasId: string, findingId: string): Promise<{
    items: Record<string, unknown>[];
    truncated: boolean;
    omitted: Record<string, number>;
    referable_ids: string[];
    next_cursor?: string;
  }>;
  loadHubDecisionRevision?(canvasId: string, excludeJobId?: string | null): Promise<string>;
  loadCanvas(
    canvasId: string,
    excludeJobId?: string | null,
    options?: { scope?: GraphScope; roleKind?: string | null; roleName?: string | null },
  ): Promise<CanvasGraph>;
  loadState(jobId: string): Promise<GraphQueryState>;
  saveState(jobId: string, state: GraphQueryState): Promise<void>;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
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

function createdAtMs(value: Date | string): number {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.getTime() : 0;
}

function createdAtIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

function factTrustStatus(node: CanvasNode): string | undefined {
  if (node.node_type !== "fact") return undefined;
  return typeof node.verification_status === "string" ? node.verification_status : "unverified";
}

function parseState(payload: unknown): GraphQueryState {
  const graphQuery = asRecord(asRecord(payload).graph_query);
  const ids = Array.isArray(graphQuery.projected_node_ids)
    ? graphQuery.projected_node_ids.filter((id): id is string => typeof id === "string" && UUID_RE.test(id))
    : [];
  const trail = Array.isArray(graphQuery.trail)
    ? graphQuery.trail.filter((entry): entry is GraphQueryState["trail"][number] => Boolean(entry) && typeof entry === "object")
    : [];
  return {
    calls: Number.isFinite(Number(graphQuery.calls)) ? Math.max(0, Number(graphQuery.calls)) : 0,
    bytes: Number.isFinite(Number(graphQuery.bytes)) ? Math.max(0, Number(graphQuery.bytes)) : 0,
    projected_node_ids: unique(ids),
    blocked: graphQuery.blocked === true,
    trail: trail.slice(-40),
    ...(typeof asRecord(graphQuery.plan_read).projection_sha256==='string' && Array.isArray(asRecord(graphQuery.plan_read).criterion_ids)
      ? {plan_read:{projection_sha256:String(asRecord(graphQuery.plan_read).projection_sha256),
          criterion_ids:(asRecord(graphQuery.plan_read).criterion_ids as unknown[]).filter((id):id is string=>typeof id==='string').slice(0,33)}} : {}),
  };
}

export async function loadCanvasGraph(
  canvasId: string,
  excludeJobId?: string | null,
  options?: { scope?: GraphScope; roleKind?: string | null; roleName?: string | null },
): Promise<CanvasGraph> {
  return sql.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const [canvas] = await tx`
      SELECT title, target_json, change_revision FROM canvases WHERE id = ${canvasId}`;
    const nodes = (await tx`
      SELECT n.id, n.node_type, n.title, n.body_json, n.status, n.verification_status, n.job_id, n.created_at,
             COALESCE(NULLIF(BTRIM(j.agent_snapshot_json->>'name'), ''), NULLIF(BTRIM(j.type), '')) AS source_role
      FROM canvas_nodes n
      LEFT JOIN jobs j ON j.id = n.job_id
      WHERE n.canvas_id = ${canvasId}
      ORDER BY n.created_at, n.id`) as CanvasNode[];
    const edges = (await tx`
      SELECT from_node_id, to_node_id, edge_type
      FROM canvas_edges WHERE canvas_id = ${canvasId}`) as CanvasEdge[];
    const rawFindings = await tx`
      SELECT f.id, f.project_id, f.node_id, f.title, f.severity, f.location, f.summary, f.verify_status, f.evidence_refs_json
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE j.canvas_id = ${canvasId}`;
    const findingRows = options?.scope === "verify" || options?.roleName === "verify"
      ? (await withoutHumanEvidence(tx, rawFindings)).findings : rawFindings;
    const imported: VisibleFinding[] = nodes
      .filter((node) => {
        const body = asRecord(node.body_json);
        return node.node_type === "finding" && body.origin === "seed" && body.imported === true;
      })
      .map((node) => {
        const body = asRecord(node.body_json);
        return {
          id: String(body.finding_id ?? ""),
          node_id: String(node.id),
          title: node.title,
          severity: body.severity ?? null,
          location: body.location ?? null,
          summary: body.summary ?? null,
          verify_status: String(body.frozen_verify_status ?? body.verify_status ?? "pending"),
          imported: true,
          evidence_refs: body.evidence_refs ?? body.artifact_refs ?? body.evidence_refs_json,
        };
      });
    const findings: VisibleFinding[] = [
      ...findingRows.map((finding) => ({
        id: String(finding.id),
        node_id: String(finding.node_id),
        title: finding.title,
        severity: finding.severity,
        location: finding.location,
        summary: finding.summary,
        verify_status: finding.verify_status,
        imported: false,
        evidence_refs: finding.evidence_refs_json,
      })),
      ...imported,
    ];
    const findingIds = findings.flatMap((finding) => (finding.imported ? [] : [finding.id]));
    const verificationSummaries = await findingVerificationSummaries(tx, findingIds);
    const hubDecisionRevision = await computeHubDecisionRevision(tx, canvasId, excludeJobId);
    const projectionScope: GraphScope = options?.scope ?? "hub";
    const roleBoundary: GraphRoleBoundary | undefined =
      options?.roleKind || options?.roleName
        ? { roleKind: options.roleKind, roleName: options.roleName }
        : undefined;
    const [workspaceSnapshots, coverageFrontier] = allowsContextProjectionForScope(projectionScope)
      ? await Promise.all([
          loadCanvasWorkspaceSnapshotsForGraph(tx, canvasId, projectionScope, undefined, roleBoundary),
          loadCanvasCoverageFrontierForGraph(tx, canvasId, projectionScope),
        ])
      : [[], null];
    const target = asRecord(canvas?.target_json);
    const currentObjective = readPersistedPlanObjective(target);
    return {
      canvasId,
      ...(canvas?.change_revision !== undefined && canvas?.change_revision !== null
        ? { canvasRevision: String(canvas.change_revision) }
        : {}),
      hubDecisionRevision,
      goal: String(currentObjective?.goal ?? target.goal ?? canvas?.title ?? ""),
      target,
      promptTarget: taskTargetForPrompt(target),
      nodes: nodes.map((node) => ({
        id: String(node.id),
        node_type: String(node.node_type),
        title: String(node.title ?? ""),
        body_json: asRecord(node.body_json),
        status: node.status == null ? null : String(node.status),
        verification_status: node.verification_status == null ? null : String(node.verification_status),
        job_id: node.job_id == null ? null : String(node.job_id),
        source_role: normalizeCanvasSourceRole(node.source_role),
        created_at: node.created_at,
      })),
      edges: edges.map((edge) => ({
        from_node_id: String(edge.from_node_id),
        to_node_id: String(edge.to_node_id),
        edge_type: String(edge.edge_type),
      })),
      findings,
      verificationSummaries,
      workspaceSnapshots,
      coverageFrontier,
    };
  });
}

/** Return the complete current user objective without a bounded preview. */
export function projectPlanObjective(objective: PersistedPlanObjective): {
  items: Record<string, unknown>[];
  truncated: false;
  omitted: Record<string, number>;
  referable_ids: string[];
} {
  return {
    // `items[0]` is the full authoritative tuple. The envelope's
    // truncated=false is the completeness marker; no wrapper may be
    // mistaken for a current objective.
    items: [objective],
    truncated: false,
    omitted: {},
    // User objectives are not Canvas node references and cannot authorize
    // Hub `from` values.
    referable_ids: [],
  };
}

export const sqlGraphQueryStore: GraphQueryStore = {
  async loadPlanObjective(jobId, canvasId) {
    const [row] = await sql`
      SELECT c.id, c.project_id, c.title, c.target_json, c.created_at
      FROM jobs j
      JOIN canvases c ON c.id = j.canvas_id AND c.project_id = j.project_id
      WHERE j.id = ${jobId} AND j.canvas_id = ${canvasId} AND c.id = ${canvasId}`;
    if (!row) {
      throw new ControlInputError("invalid_payload", "plan_objective requires the current Job Canvas and project scope", "canvas_id");
    }
    const target = asRecord(row.target_json);
    const persisted = readPersistedPlanObjective(target);
    if (persisted) {
      if (persisted.input_sha256 !== taskInputSha256(row.title, row.target_json)) {
        throw new ControlInputError("plan_stale_revision", "persisted user objective does not match the current Canvas input", "plan_objective.input_sha256");
      }
      return projectPlanObjective(persisted);
    }
    if (Object.prototype.hasOwnProperty.call(target, "plan_objective")) {
      throw new ControlInputError(
        "invalid_payload",
        "current Canvas persisted user objective is invalid",
        "plan_objective",
      );
    }
    const [historicalV1] = await sql`
      SELECT 1
      FROM events e
      JOIN jobs j ON j.id = e.job_id AND j.canvas_id = ${canvasId} AND j.project_id = ${row.project_id}
      WHERE e.type = 'plan' AND e.payload_json->'plan'->>'v' = '1'
      LIMIT 1`;
    if (historicalV1) {
      throw new ControlInputError(
        "invalid_payload",
        "historical v1 Plan cannot bootstrap a default v2 objective",
        "plan_objective",
      );
    }
    const rules = await rulesForProject(sql, String(row.project_id));
    const derived = deriveDefaultPlanObjective({
      canvasId: String(row.id),
      title: String(row.title ?? ""),
      target,
      rules: {
        maxFollowupsPerJob: rules.maxFollowupsPerJob,
        maxHubRounds: rules.maxHubRounds,
        maxIntentsPerDecision: rules.maxIntentsPerDecision,
        maxNoProgressRounds: config.rules.maxNoProgressRounds,
      },
      updatedAt: row.created_at,
    });
    return projectPlanObjective(derived);
  },
  loadPlanGap: (jobId,canvasId,input)=>queryPlanGap(sql,jobId,canvasId,input),
  async loadCanvasDelta(canvasId, sinceRevision, scope, limit, excludeJobId) {
    const source = await loadCanvasDeltaForGraphQuery(sql, canvasId, sinceRevision, excludeJobId);
    return projectScopedGraphDelta({ source, sinceRevision, scope, limit });
  },
  loadProjectFindings: (jobId, canvasId, input) =>
    queryProjectFindingsForAgent(sql, {
      jobId,
      canvasId,
      query: input.query,
      location: input.location,
      verifyStatus: input.verify_status,
      unconvergedOnly: input.unconverged_only,
      limit: input.limit ?? GRAPH_QUERY_LIMITS.findings,
    }),
  loadProjectFindingDetail: (jobId, canvasId, findingId) =>
    queryProjectFindingDetailForAgent(sql, {
      jobId,
      canvasId,
      findingId,
    }),
  loadHubDecisionRevision: (canvasId, excludeJobId) => computeHubDecisionRevision(sql, canvasId, excludeJobId),
  async loadCanvas(canvasId, excludeJobId, options) {
    return loadCanvasGraph(canvasId, excludeJobId, options);
  },
  async loadState(jobId) {
    const [row] = await sql`SELECT payload_json FROM jobs WHERE id = ${jobId}`;
    return parseState(row?.payload_json);
  },
  async saveState(jobId, state) {
    await sql`
      UPDATE jobs
      SET payload_json = payload_json || ${sql.json({ graph_query: state } as never)}
      WHERE id = ${jobId}`;
  },
};

export function projectNodeIndex(
  nodes: readonly CanvasNode[],
  options: { node_type?: string; status?: string; since?: string; cursor?: string; limit: number },
): { items: Record<string, unknown>[]; truncated: boolean; omitted: Record<string, number>; next_cursor?: string; referable_ids: string[] } {
  let filtered = nodes.filter((node) => {
    if (options.node_type && node.node_type !== options.node_type) return false;
    if (options.status && String(node.status ?? "") !== options.status) return false;
    if (options.since) {
      const sinceMs = Date.parse(options.since);
      if (Number.isFinite(sinceMs) && createdAtMs(node.created_at) < sinceMs) return false;
    }
    return true;
  });
  if (options.cursor) {
    const index = filtered.findIndex((node) => node.id === options.cursor);
    filtered = index >= 0 ? filtered.slice(index + 1) : filtered;
  }
  const limit = Math.min(options.limit, GRAPH_QUERY_LIMITS.index);
  const page = filtered.slice(0, limit);
  const omittedCount = Math.max(0, filtered.length - page.length);
  const items = page.map((node) => {
    const sourceRole = normalizeCanvasSourceRole(node.source_role);
    return {
      id: node.id,
      type: node.node_type,
      status: node.status,
      ...(sourceRole ? { source_role: sourceRole } : {}),
      created_at: createdAtIso(node.created_at),
      title: short(node.title, 56),
    };
  });
  return {
    items,
    truncated: omittedCount > 0,
    omitted: omittedCount > 0 ? { nodes: omittedCount } : {},
    ...(page.length > 0 && omittedCount > 0 ? { next_cursor: page[page.length - 1]!.id } : page.length === limit && filtered.length > limit ? { next_cursor: page[page.length - 1]!.id } : {}),
    referable_ids: unique(page.filter((node) => node.node_type === "root" || node.node_type === "fact" || node.node_type === "finding").map((node) => node.id)),
  };
}

export function projectNodeBody(
  nodes: readonly CanvasNode[],
  findings: readonly VisibleFinding[],
  ids: readonly string[],
): { items: Record<string, unknown>[]; truncated: boolean; omitted: Record<string, number>; referable_ids: string[] } {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const findingByNode = new Map(findings.map((finding) => [finding.node_id, finding]));
  const items: Record<string, unknown>[] = [];
  let truncated = false;
  const omitted: Record<string, number> = {};
  const referable: string[] = [];
  for (const id of ids.slice(0, GRAPH_QUERY_LIMITS.nodeIds)) {
    const node = byId.get(id);
    if (!node) {
      omitted.missing = (omitted.missing ?? 0) + 1;
      truncated = true;
      continue;
    }
    const finding = findingByNode.get(node.id);
    const body = node.body_json;
    const sourceRole = normalizeCanvasSourceRole(node.source_role);
    const projected = stripSecrets({
      id: node.id,
      node_type: node.node_type,
      title: short(node.title, 160),
      status: node.status,
      ...(sourceRole ? { source_role: sourceRole } : {}),
      ...(factTrustStatus(node) ? { verification_status: factTrustStatus(node) } : {}),
      summary: short(body.description ?? body.summary ?? finding?.summary, 420),
      location: short(body.location ?? finding?.location, 140),
      ...(projectedQuantities(body) ? { quantities: projectedQuantities(body) } : {}),
      ...(projectedFactPreconditions(body) ? { preconditions: projectedFactPreconditions(body) } : {}),
      ...(projectCompletionRecovery(body.recovery) ? { recovery: projectCompletionRecovery(body.recovery) } : {}),
      ...(finding
        ? {
            ...(finding.imported ? { imported: true, readonly: true } : { finding_id: finding.id }),
            verify_status: finding.verify_status,
          }
        : {}),
    }) as Record<string, unknown>;
    const raw = JSON.stringify(projected);
    if (raw.length > GRAPH_QUERY_LIMITS.nodeBodyChars) {
      truncated = true;
      omitted.nodes = (omitted.nodes ?? 0) + 1;
      items.push({
        ...projected,
        summary: short(projected.summary, 80),
        truncated: true,
        preview: short(raw, Math.max(80, GRAPH_QUERY_LIMITS.nodeBodyChars - 64)),
      });
    } else {
      items.push(projected);
    }
    if (node.node_type === "root" || node.node_type === "fact" || node.node_type === "finding") referable.push(node.id);
  }
  return { items, truncated, omitted, referable_ids: unique(referable) };
}

export function projectEdges(
  edges: readonly CanvasEdge[],
  id: string,
  direction: "out" | "in" | "both" = "both",
  edgeType?: string,
  limit: number = GRAPH_QUERY_LIMITS.edges,
): { items: Record<string, unknown>[]; truncated: boolean; omitted: Record<string, number>; referable_ids: string[] } {
  const matched = edges.filter((edge) => {
    if (edgeType && edge.edge_type !== edgeType) return false;
    if (direction === "out") return edge.from_node_id === id;
    if (direction === "in") return edge.to_node_id === id;
    return edge.from_node_id === id || edge.to_node_id === id;
  });
  const cap = Math.min(limit, GRAPH_QUERY_LIMITS.edges);
  const page = matched.slice(0, cap);
  const omittedCount = Math.max(0, matched.length - page.length);
  const items = page.map((edge) => ({
    from: edge.from_node_id,
    to: edge.to_node_id,
    edge_type: edge.edge_type,
  }));
  return {
    items,
    truncated: omittedCount > 0,
    omitted: omittedCount > 0 ? { edges: omittedCount } : {},
    referable_ids: unique(page.flatMap((edge) => [edge.from_node_id, edge.to_node_id])),
  };
}

export function projectFindingsIndex(
  findings: readonly VisibleFinding[],
  summaries: Map<string, Record<string, unknown>>,
  options: { verify_status?: string; unconverged_only?: boolean; query?: string; location?: string; limit: number; minVerifySeverity?: string },
): { items: Record<string, unknown>[]; truncated: boolean; omitted: Record<string, number>; referable_ids: string[] } {
  const unconverged = new Set(["pending", "verifying"]);
  const queryText = options.query?.trim() ?? "";
  const queryLower = queryText.toLowerCase();
  const queryAnchors = queryText ? extractUpstreamAnchors(queryText) : [];
  const queryLoc = options.location?.trim() ? locationParts(options.location) : null;
  const filtered = findings.filter((finding) => {
    if (options.verify_status && String(finding.verify_status ?? "") !== options.verify_status) return false;
    if (options.unconverged_only && !unconverged.has(String(finding.verify_status ?? "pending"))) return false;
    if (queryText || queryLoc) {
      let matched = false;
      if (queryText) {
        const hay = `${String(finding.title ?? "")}\n${String(finding.location ?? "")}\n${String(finding.summary ?? "")}`.toLowerCase();
        if (hay.includes(queryLower)) matched = true;
        if (!matched && queryAnchors.length > 0) {
          const findingAnchors = extractUpstreamAnchors(String(finding.title ?? ""), String(finding.summary ?? ""));
          if (matchUpstreamAnchors(queryAnchors, findingAnchors).length > 0) matched = true;
        }
      }
      if (!matched && queryLoc && (queryLoc.exact || queryLoc.file)) {
        const fLoc = locationParts(finding.location == null ? null : String(finding.location));
        if (
          (queryLoc.exact && fLoc.exact === queryLoc.exact)
          || (queryLoc.file && fLoc.file === queryLoc.file)
          || (queryLoc.file && fLoc.file && Math.min(queryLoc.file.length, fLoc.file.length) >= 4
            && (fLoc.file.includes(queryLoc.file) || queryLoc.file.includes(fLoc.file)))
        ) {
          matched = true;
        }
      }
      if (!matched) return false;
    }
    return true;
  });
  const cap = Math.min(options.limit, GRAPH_QUERY_LIMITS.findings);
  const page = filtered.slice(0, cap);
  const omittedCount = Math.max(0, filtered.length - page.length);
  const serialized = serializeFindingStatusIndex(
    page.map((finding) => {
      const summary = summaries.get(String(finding.id)) ?? {};
      return {
        id: String(finding.node_id || finding.id),
        ...(finding.imported ? {} : { finding_id: String(finding.id) }),
        title: finding.title as string | null,
        severity: finding.severity as string | null,
        verify_status: finding.verify_status as string | null,
        ...(options.minVerifySeverity
          ? { verify_required: finding.imported ? false : isSeverityInVerifyScope(options.minVerifySeverity, finding.severity) }
          : {}),
        verification_attempt: Number(summary.verification_attempt ?? 0),
        missing_evidence: Array.isArray(summary.missing_evidence) ? summary.missing_evidence as string[] : [],
        imported: finding.imported,
      };
    }),
    24_000,
  );
  const items = page.map((finding) => {
    const summary = summaries.get(String(finding.id)) ?? {};
    const blockers = Array.isArray(summary.missing_evidence) ? summary.missing_evidence.slice(0, 8) : [];
    return {
      id: String(finding.node_id || finding.id),
      ...(finding.imported ? { imported: true, readonly: true } : { finding_id: String(finding.id) }),
      title: short(finding.title, 56),
      severity: finding.severity,
      verify_status: finding.verify_status,
      blockers,
      verification_attempt: Number(summary.verification_attempt ?? 0),
    };
  });
  return {
    items,
    truncated: omittedCount > 0 || serialized.truncated,
    omitted: {
      ...(omittedCount > 0 ? { findings: omittedCount } : {}),
      ...(serialized.truncated ? { findings_index: serialized.omitted } : {}),
    },
    referable_ids: unique(page.map((finding) => String(finding.node_id || finding.id))),
  };
}

export function projectIntentFrontier(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  options: { status?: string; limit: number },
): { items: Record<string, unknown>[]; truncated: boolean; omitted: Record<string, number>; referable_ids: string[] } {
  const intentFrom = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.edge_type !== "from") continue;
    intentFrom.set(edge.to_node_id, [...(intentFrom.get(edge.to_node_id) ?? []), edge.from_node_id]);
  }
  const intents = nodes.filter((node) => {
    if (node.node_type !== "intent") return false;
    if (options.status) return String(node.status ?? "") === options.status;
    return true;
  });
  const cap = Math.min(options.limit, GRAPH_QUERY_LIMITS.intents);
  const page = intents.slice(0, cap);
  const omittedCount = Math.max(0, intents.length - page.length);
  const latestByRole = new Map<string, CanvasNode>();
  for (const node of nodes) {
    if (node.node_type !== "intent") continue;
    const role = String(asRecord(node.body_json).role ?? "unknown");
    const previous = latestByRole.get(role);
    if (!previous || createdAtMs(node.created_at) > createdAtMs(previous.created_at)) latestByRole.set(role, node);
  }
  const items = page.map((intent) => {
    const body = intent.body_json;
    const role = String(body.role ?? "explore");
    const latest = latestByRole.get(role);
    return {
      id: intent.id,
      role,
      status: intent.status,
      description: short(body.description ?? intent.title, 500),
      from: intentFrom.get(intent.id) ?? [],
      open: OPEN_INTENT.has(String(intent.status ?? "")),
      role_latest_status: latest?.status ?? null,
      role_latest_at: latest ? createdAtIso(latest.created_at) : null,
    };
  });
  return {
    items,
    truncated: omittedCount > 0,
    omitted: omittedCount > 0 ? { intents: omittedCount } : {},
    referable_ids: unique(page.flatMap((intent) => intentFrom.get(intent.id) ?? [])),
  };
}

export function projectOverview(
  graph: CanvasGraph,
  scope: GraphScope = "hub",
  role?: GraphRoleBoundary,
): {
  items: Record<string, unknown>[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
} {
  const nodeCounts: Record<string, number> = {};
  const edgeCounts: Record<string, number> = {};
  const verifyCounts: Record<string, number> = {};
  for (const node of graph.nodes) {
    nodeCounts[node.node_type] = (nodeCounts[node.node_type] ?? 0) + 1;
  }
  for (const edge of graph.edges) {
    edgeCounts[edge.edge_type] = (edgeCounts[edge.edge_type] ?? 0) + 1;
  }
  for (const finding of graph.findings) {
    const status = String(finding.verify_status ?? "unknown");
    verifyCounts[status] = (verifyCounts[status] ?? 0) + 1;
  }
  const root = graph.nodes.find((node) => node.node_type === "root");
  const openIntents = graph.nodes.filter((node) => node.node_type === "intent" && OPEN_INTENT.has(String(node.status ?? "")));
  const hints = graph.nodes.filter((node) => node.node_type === "human").slice(-4).map((hint) => humanHintProjection(hint));
  const visibleWorkspaceSnapshots = allowsContextProjectionForScope(scope) && Array.isArray(graph.workspaceSnapshots)
    ? filterWorkspaceSnapshotsForGraphRole(graph.workspaceSnapshots, role)
    : [];
  const item = {
    goal: short(graph.goal, 240),
    plan_objective: planObjectiveReadHandle(graph.target),
    target: stripSecrets({
      kind: graph.promptTarget.kind ?? null,
      title: short(graph.promptTarget.title, 120),
    }),
    root_id: root?.id ?? null,
    root_status: root?.status ?? null,
    ...(graph.canvasRevision ? { canvas_revision: graph.canvasRevision } : {}),
    node_counts: nodeCounts,
    edge_counts: edgeCounts,
    verify_distribution: verifyCounts,
    open_intent_count: openIntents.length,
    frontier: {
      open_intent_roles: unique(openIntents.map((intent) => String(intent.body_json.role ?? "explore"))).slice(0, 12),
      recent_human_hints: hints.length,
    },
    ...(visibleWorkspaceSnapshots.length > 0
      ? { workspace_snapshots: visibleWorkspaceSnapshots }
      : {}),
    ...(allowsContextProjectionForScope(scope) && graph.coverageFrontier
      ? { coverage_frontier: graph.coverageFrontier }
      : {}),
    query_hint: "use graph_query kind=delta(since_revision)|index|node|findings|intents after overview; do not pull the whole graph",
  };
  const encoded = JSON.stringify(item);
  const truncated = encoded.length > GRAPH_QUERY_LIMITS.overviewChars;
  return {
    items: [truncated ? { ...item, truncated: true, preview: short(encoded, 400) } : item],
    truncated,
    omitted: truncated ? { overview: 1 } : {},
    referable_ids: root?.id ? [root.id] : [],
  };
}

export function projectEvidence(
  graph: CanvasGraph,
  findingId: string,
): { items: Record<string, unknown>[]; truncated: boolean; omitted: Record<string, number>; referable_ids: string[] } {
  const finding = graph.findings.find((row) => row.id === findingId || row.node_id === findingId);
  const facts = graph.nodes.filter((node) => {
    if (node.node_type !== "fact") return false;
    const verification = asRecord(node.body_json.verification);
    return String(verification.finding_id ?? "") === String(finding?.id ?? findingId);
  });
  const projectedFinding = finding
    ? projectVerifyFinding({
        id: finding.id,
        node_id: finding.node_id,
        location: finding.location,
        verify_status: finding.verify_status,
        artifact_refs: normalizeFindingArtifactRefs({
          evidence_refs: finding.evidence_refs,
        }),
        verification: graph.verificationSummaries.get(String(finding.id)) ?? {},
      })
    : null;
  const items = facts.map((node) => {
    const evidence = asRecord(node.body_json.verification);
    return stripSecrets({
      id: node.id,
      title: short(node.title, 160),
      verification_status: factTrustStatus(node),
      evidence_kind: evidence.evidence_kind,
      outcome: evidence.outcome,
      subject_revision: short(evidence.subject_revision, 220),
      steps: Array.isArray(evidence.steps) ? evidence.steps.slice(0, 8).map((step) => short(step, 240)) : [],
      expected: short(evidence.expected, 520),
      actual: short(evidence.actual, 520),
      artifact_refs: Array.isArray(evidence.artifact_refs) ? evidence.artifact_refs.slice(0, 8) : [],
      limitations: Array.isArray(evidence.limitations) ? evidence.limitations.slice(0, 8).map((item) => short(item, 240)) : [],
    }) as Record<string, unknown>;
  });
  if (projectedFinding) items.unshift({ finding: projectedFinding });
  const raw = JSON.stringify(items);
  const truncated = raw.length > GRAPH_QUERY_LIMITS.evidenceChars;
  return {
    items: truncated ? [{ truncated: true, preview: short(raw, 400), count: items.length }] : items,
    truncated,
    omitted: truncated ? { evidence: items.length } : {},
    // A preview exposes no complete evidence item and must not authorize hidden IDs.
    referable_ids: truncated ? [] : unique([
      ...(finding?.node_id ? [finding.node_id] : []),
      ...facts.map((node) => node.id),
    ]),
  };
}

function remainingOf(state: GraphQueryState, maxCalls: number, maxBytes: number): GraphQueryBudget {
  return {
    calls_left: maxCalls === 0 ? null : Math.max(0, maxCalls - state.calls),
    bytes_left: maxBytes === 0 ? null : Math.max(0, maxBytes - state.bytes),
  };
}

function projectKind(
  graph: CanvasGraph,
  input: GraphQueryInput,
  scope: GraphScope = "hub",
  role?: GraphRoleBoundary,
): {
  items: unknown[];
  truncated: boolean;
  omitted: Record<string, number>;
  referable_ids: string[];
  next_cursor?: string;
} {
  if (input.kind === "overview") return projectOverview(graph, scope, role);
  if (input.kind === "index") {
    return projectNodeIndex(graph.nodes, {
      node_type: input.node_type,
      status: input.status,
      since: input.since,
      cursor: input.cursor,
      limit: input.limit ?? GRAPH_QUERY_LIMITS.index,
    });
  }
  if (input.kind === "node") {
    return projectNodeBody(graph.nodes, graph.findings, input.ids ?? []);
  }
  if (input.kind === "edges") {
    return projectEdges(graph.edges, String(input.id), input.direction ?? "both", input.edge_type, input.limit ?? GRAPH_QUERY_LIMITS.edges);
  }
  if (input.kind === "findings") {
    return projectFindingsIndex(graph.findings, graph.verificationSummaries, {
      verify_status: input.verify_status,
      unconverged_only: input.unconverged_only,
      query: input.query,
      location: input.location,
      limit: input.limit ?? GRAPH_QUERY_LIMITS.findings,
    });
  }
  if (input.kind === "evidence") {
    return projectEvidence(graph, String(input.finding_id));
  }
  return projectIntentFrontier(graph.nodes, graph.edges, {
    status: input.status,
    limit: input.limit ?? GRAPH_QUERY_LIMITS.intents,
  });
}

export async function executeGraphQuery(input: {
  jobId: string;
  canvasId: string | null;
  payload: unknown;
  scope?: GraphScope;
  jobType?: string | null;
  roleKind?: string | null;
  roleName?: string | null;
  isolationMode?: SharedAssetIsolationMode | null;
  store?: GraphQueryStore;
  maxCalls?: number;
  maxBytes?: number;
  liveProjectedIds?: Set<string>;
  allowedOperationIds?: readonly string[];
}): Promise<GraphQueryResult> {
  if (!input.canvasId) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "graph_query requires a Job bound to a canvas", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
      path: "canvas_id",
    });
  }
  const parsed = GraphQueryPayload.safeParse(input.payload ?? {});
  if (!parsed.success) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "graph_query 参数不符合严格契约", {
      statusCode: 422,
      errorCode: "invalid_payload",
      retryable: true,
    });
  }
  const store = input.store ?? sqlGraphQueryStore;
  const maxCalls = input.maxCalls ?? config.graph.queryMaxCalls;
  const maxBytes = input.maxBytes ?? config.graph.queryMaxBytes;
  const started = Date.now();
  const state = await store.loadState(input.jobId);
  const remaining = remainingOf(state, maxCalls, maxBytes);
  if (state.blocked || remaining.calls_left === 0 || remaining.bytes_left === 0) {
    state.blocked = true;
    await store.saveState(input.jobId, state);
    throw graphQueryBudgetRejection(new GraphQueryBudgetError({
      calls: remaining.calls_left,
      bytes: remaining.bytes_left,
    }, true));
  }

  const planObjective = parsed.data.kind === "plan_objective";
  const isDelta = parsed.data.kind === "delta";
  const isProjectFindings = parsed.data.kind === "findings" && parsed.data.scope === "project";
  const isProjectFindingDetail = parsed.data.kind === "finding_detail" && parsed.data.scope === "project";
  const scope: GraphScope = input.scope ?? "agent";
  if ((isProjectFindings || isProjectFindingDetail) && isBlindCoverageScope({
    jobType: input.jobType,
    graphScope: scope,
    roleName: input.roleName,
    isolationMode: input.isolationMode,
  })) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", '盲审任务不能查询项目级 Finding。请用 kind="findings" 和 scope="canvas" 查询当前画布。', {
      statusCode: 422, errorCode: "invalid_payload", retryable: false, path: "scope",
    });
  }
  if (planObjective && !store.loadPlanObjective) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Plan objective reader is unavailable", {
      statusCode: 422, errorCode: "invalid_payload", retryable: false,
    });
  }
  if (isProjectFindings && !store.loadProjectFindings) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Project findings reader is unavailable", {
      statusCode: 422, errorCode: "invalid_payload", retryable: false,
    });
  }
  if (isProjectFindingDetail && !store.loadProjectFindingDetail) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Project finding detail reader is unavailable", {
      statusCode: 422, errorCode: "invalid_payload", retryable: false,
    });
  }
  const roleBoundary: GraphRoleBoundary | undefined =
    input.roleKind || input.roleName
      ? { roleKind: input.roleKind, roleName: input.roleName }
      : undefined;
  const graph = planObjective || isDelta || isProjectFindings || isProjectFindingDetail
    ? null
    : await store.loadCanvas(input.canvasId, input.jobId, { scope, ...roleBoundary });
  if (parsed.data.kind === "plan_gap" && !store.loadPlanGap) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Plan gap reader is unavailable", {
      statusCode: 422, errorCode: "invalid_payload", retryable: false,
    });
  }
  if (isDelta && !store.loadCanvasDelta) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "Canvas delta reader is unavailable", {
      statusCode: 422, errorCode: "invalid_payload", retryable: false,
    });
  }
  const mapReaderError = (error: unknown): never => {
    if (error instanceof ControlInputError) {
      throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
        statusCode: error.retryable ? 422 : 409,
        errorCode: error.code,
        retryable: error.retryable,
        path: error.path,
        ...(error.details ? { details: error.details } : {}),
      });
    }
    throw error;
  };
  const projection = planObjective
    ? await store.loadPlanObjective!(input.jobId, input.canvasId).catch(mapReaderError)
    : parsed.data.kind === "plan_gap"
      ? await store.loadPlanGap!(input.jobId, input.canvasId, parsed.data).catch(mapReaderError)
      : isDelta
        ? await store.loadCanvasDelta!(
            input.canvasId,
            String(parsed.data.since_revision),
            scope,
            parsed.data.limit ?? GRAPH_QUERY_LIMITS.delta,
            input.jobId,
          ).catch(mapReaderError)
        : isProjectFindings
          ? await store.loadProjectFindings!(input.jobId, input.canvasId, parsed.data).catch(mapReaderError)
          : isProjectFindingDetail
            ? await store.loadProjectFindingDetail!(input.jobId, input.canvasId, String(parsed.data.finding_id)).catch(mapReaderError)
            : projectKind(graph!, parsed.data, scope, roleBoundary);
  const membership = new Set(
    (graph?.nodes ?? [])
      .filter((node) => node.node_type === "root" || node.node_type === "fact" || node.node_type === "finding")
      .map((node) => node.id),
  );
  const referable = isProjectFindingDetail
    ? []
    : isDelta || isProjectFindings
      ? unique(projection.referable_ids.filter((id) => UUID_RE.test(id)))
      : unique(projection.referable_ids.filter((id) => UUID_RE.test(id) && membership.has(id)));
  const projectedItems = isProjectFindingDetail
    ? projection.items.map((item) => stripSecrets(item))
    : projection.items;
  const deltaEnvelope =
    isDelta && projection.items.length > 0 && typeof projection.items[0] === "object" && projection.items[0] !== null
      ? (projection.items[0] as Record<string, unknown>)
      : null;
  const deltaIncomplete =
    isDelta &&
    (Boolean(projection.next_cursor) ||
      deltaEnvelope?.has_more === true ||
      deltaEnvelope?.resync_required === true);
  const snapshotRevision = isDelta
    ? (!deltaIncomplete && "hub_decision_revision" in projection && typeof projection.hub_decision_revision === "string"
        ? projection.hub_decision_revision
        : undefined)
    : graph?.hubDecisionRevision;
  // delta 永不回退到快照外二次读取 HREV；未完整交付页（has_more / resync_required）严禁发放决策版本。
  const hubDecisionRevision =
    planObjective || isDelta
      ? (isDelta ? snapshotRevision : undefined)
      : snapshotRevision ??
        (store.loadHubDecisionRevision ? await store.loadHubDecisionRevision(input.canvasId, input.jobId) : undefined);
  const resultBase: Omit<GraphQueryResult, "note"> = {
    accepted: true,
    operation: "graph_query",
    kind: parsed.data.kind,
    ...(hubDecisionRevision ? { hub_decision_revision: hubDecisionRevision } : {}),
    truncated: projection.truncated,
    omitted: projection.omitted,
    items: projectedItems,
    referable_ids: referable,
    budget: {
      calls_left: remaining.calls_left === null ? null : remaining.calls_left - 1,
      bytes_left: remaining.bytes_left,
    },
    ...(projection.next_cursor ? { next_cursor: projection.next_cursor } : {}),
  };
  const result: GraphQueryResult = {
    ...resultBase,
    note: buildAgentOperationNote({
      operationId: "graph_query",
      statusCode: 200,
      body: resultBase as unknown as Record<string, unknown>,
      allowedOperationIds: input.allowedOperationIds ?? [],
      input: parsed.data,
    }),
  };
  // Avoid a self-referential byte counter: advertise conservatively, account the final wire bytes exactly.
  result.budget.bytes_left = remaining.bytes_left === null ? null : Math.max(0, remaining.bytes_left - utf8Bytes(result));
  const bytes = utf8Bytes(result);
  if (bytes > GRAPH_QUERY_MAX_RESPONSE_BYTES) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "graph_query response exceeds the single-response byte limit; narrow the query", {
      statusCode: 422, errorCode: "graph_query_response_too_large", retryable: true,
      details: { expected: { max_response_bytes: GRAPH_QUERY_MAX_RESPONSE_BYTES }, observed_shape: { bytes } },
    });
  }
  if (remaining.bytes_left !== null && bytes > remaining.bytes_left) {
    await store.saveState(input.jobId, state);
    throw graphQueryBudgetRejection(new GraphQueryBudgetError(
      { calls: remaining.calls_left, bytes: remaining.bytes_left },
      false,
    ));
  }
  const nextIds = unique([...state.projected_node_ids, ...referable, ...idsMentionedInText(JSON.stringify(result.items), referable)]);
  const next: GraphQueryState = {
    ...(state.plan_read ? {plan_read:state.plan_read} : {}),
    ...('plan_read' in projection ? {plan_read:mergePlanRead(state.plan_read,projection.plan_read as PlanReadProof)} : {}),    calls: state.calls + 1,
    bytes: state.bytes + bytes,
    projected_node_ids: nextIds,
    blocked: false,
    trail: [
      ...state.trail,
      {
        at: new Date(started).toISOString(),
        kind: parsed.data.kind,
        item_count: Array.isArray(result.items) ? result.items.length : 0,
        truncated: result.truncated,
        duration_ms: Math.max(0, Date.now() - started),
        omitted: result.omitted,
      },
    ].slice(-40),
  };
  await store.saveState(input.jobId, next);
  if (input.liveProjectedIds) {
    for (const id of nextIds) input.liveProjectedIds.add(id);
  }
  return result;
}

export function graphQueryBudgetRejection(error: GraphQueryBudgetError): PlatformRuntimeHandlerError {
  return new PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
    statusCode: 422,
    errorCode: error.code,
    retryable: true,
    details: {
      remaining: error.remaining,
      calls_left: error.remaining.calls,
      bytes_left: error.remaining.bytes,
      expected: { kind: "graph_query_budget", max_calls: config.graph.queryMaxCalls, max_bytes: config.graph.queryMaxBytes },
    },
  });
}

export function seedProjectedNodeIds(payloadJson: unknown, snapshotIds: readonly string[]): string[] {
  return unique([
    ...parseState(payloadJson).projected_node_ids,
    ...snapshotIds.filter((id) => UUID_RE.test(id)),
  ]);
}

export async function seedGraphQueryProjectedIds(
  jobId: string,
  snapshotIds: readonly string[],
  store: GraphQueryStore = sqlGraphQueryStore,
): Promise<string[]> {
  const state = await store.loadState(jobId);
  const projected = seedProjectedNodeIds({ graph_query: state }, snapshotIds);
  if (projected.some((id) => !state.projected_node_ids.includes(id))) {
    await store.saveState(jobId, { ...state, projected_node_ids: projected });
  }
  return projected;
}
