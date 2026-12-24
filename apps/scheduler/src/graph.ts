import { sql } from "./db.js";
import { taskTargetForPrompt } from "./task-compose.js";
import { isSeverityInVerifyScope, normalizeFindingArtifactRefs } from "./verify.js";
import { findingVerificationSummaries } from "./verify-summaries.js";
import { config } from "./config.js";
import {
  GraphNodeReference,
  hubReferenceBudgetViolation,
  HubDecisionPayload as HubDecisionPayloadSchema,
  parseDeclaredQuantities,
  type QuantityAnchor,
  type PlanDecisionBasis,
  type HubRoleDefinitionPayload,
} from "@deepsonar/shared-types";
import {
  ControlInputError,
  invalidControlPayload,
  invalidNodeReference,
  invalidReferenceBudget,
  unknownControlField,
} from "./control-input.js";
import { REPORT_QUANTITY_VERBATIM_NOTE } from "./report-numeric-fidelity.js";
import { readPersistedPlanObjective } from "./domains/plan-protocol/objective.js";
import { stableJsonStringify } from "./prompt-prefix-stability.js";
import {
  loadCanvasCoverageFrontierForGraph,
  loadCanvasWorkspaceSnapshotsForGraph,
  loadProjectCoverageFrontierForGraph,
} from "./graph-context-projections.js";

/** Server-side bounded graph projections for Hub/Worker prompt inputs. */
export type GraphScope = "hub" | "agent" | "verify" | "report";

export interface GraphSnapshotOptions {
  intentNodeId?: string | null;
  intent?: { description?: string; prompt?: string; from?: string[] };
  findingId?: string | null;
  relatedNodeIds?: string[];
  maxYamlChars?: number;
  minVerifySeverity?: string;
  roleKind?: string | null;
  roleName?: string | null;
}

export const HUB_SMALL_GRAPH_MAX_NODES = 40;
export const HUB_SMALL_GRAPH_MAX_EDGES = 80;

/** Large Hub canvases start with an overview so the model chooses what to read. */
export function shouldUseHubOverview(
  scope: GraphScope,
  nodeCount: number,
  edgeCount: number,
  estimatedCanvasChars = 0,
  maxChars = config.graph.maxYamlCharsHub,
): boolean {
  return scope === "hub" && (
    nodeCount > HUB_SMALL_GRAPH_MAX_NODES ||
    edgeCount > HUB_SMALL_GRAPH_MAX_EDGES ||
    estimatedCanvasChars > maxChars / 3
  );
}

export interface GraphSnapshot {
  scope: GraphScope;
  canvasRevision?: string | null;
  goal: string;
  target: Record<string, unknown>;
  yaml: string;
  /** Full canvas fact/finding/root IDs (membership universe, not the live Hub allowlist). */
  referableIds: string[];
  /** IDs actually present in this YAML projection; Hub from-refs start from this set. */
  projectedReferableIds: string[];
  openIntentCount: number;
  yamlChars: number;
  truncated: boolean;
  omitted: Record<string, number>;
  nodeCounts: Record<string, number>;
}

function kv(key: string, value: unknown): string {
  return key + ": " + stableJsonStringify(value ?? null);
}

/**
 * A bounded bootstrap handle for the current objective. The complete tuple is
 * read through the Job-scoped graph_query plan_objective operation; this handle
 * must never be mistaken for the objective contents. When no objective is
 * persisted yet and the field is not corrupted, autonomous_allowed=true tells
 * Hub it may read the kernel-derived default objective and opt into Plan v2.
 */
export function planObjectiveReadHandle(target: Record<string, unknown>): Record<string, unknown> {
  const objective = readPersistedPlanObjective(target);
  return {
    kind: "plan_objective",
    ...(objective
      ? {
          available: true,
          objective_id: objective.objective_id,
          revision: objective.revision,
          origin: objective.origin,
          require_operator_attestation: objective.require_operator_attestation,
          status: objective.status,
        }
      : {
          available: false,
          autonomous_allowed: !Object.prototype.hasOwnProperty.call(target, "plan_objective"),
        }),
  };
}

export function short(value: unknown, max: number): string {
  const valueText = String(value ?? "");
  return valueText.length > max ? valueText.slice(0, Math.max(0, max - 1)) + "…" : valueText;
}

/** 归一化画布节点来源角色名，去除控制字符并统一 verify_finding 到 verify。 */
export function normalizeCanvasSourceRole(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  if (!cleaned) return null;
  return short(cleaned === "verify_finding" ? "verify" : cleaned, 100);
}

export function humanHintProjection(hint: {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  job_id?: unknown;
  body_json?: unknown;
}): Record<string, unknown> {
  const body = (hint.body_json ?? {}) as Record<string, unknown>;
  return {
    id: hint.id,
    status: hint.status ?? "open",
    content: short(body.reason ?? hint.title, 520),
    ...(typeof body.resolution === "string" ? { resolution: body.resolution } : {}),
    ...(typeof body.instruction === "string" ? { instruction: short(body.instruction, 280) } : {}),
  };
}

function boundedJson(value: unknown, max: number): unknown {
  const raw = stableJsonStringify(value ?? null);
  if (raw.length <= max) return value ?? null;
  return { truncated: true, preview: short(raw, Math.max(80, max - 64)) };
}

/** Restrict a candidate id list to those that actually appear in a YAML/JSON projection. */
export function idsMentionedInText(text: string, candidates: readonly string[]): string[] {
  if (!text || candidates.length === 0) return [];
  const allowed = new Set(candidates.map((id) => id.toLowerCase()));
  const found = new Set<string>();
  const pattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  for (const match of text.matchAll(pattern)) {
    const id = match[0].toLowerCase();
    if (allowed.has(id)) found.add(id);
  }
  return candidates.filter((id) => found.has(id.toLowerCase()));
}

export function budgetFor(scope: GraphScope): number {
  if (scope === "hub") return config.graph.maxYamlCharsHub;
  if (scope === "agent") return config.graph.maxYamlCharsAgent;
  if (scope === "verify") return config.graph.maxYamlCharsVerify;
  return config.graph.maxYamlCharsReport;
}

function row(value: Record<string, unknown>): string {
  return "  - " + JSON.stringify(value);
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

/** Verify GraphScope: skeleton + refs only; hide maker title/summary/severity. */
export function projectVerifyFinding(input: {
  id?: unknown;
  node_id?: unknown;
  location?: unknown;
  verify_status?: unknown;
  artifact_refs?: unknown;
  verification?: Record<string, unknown>;
}): Record<string, unknown> {
  const verification = input.verification ?? {};
  return {
    id: input.id ?? null,
    node_id: input.node_id ?? null,
    verify_status: input.verify_status ?? null,
    location: short(input.location, 360),
    artifact_refs: Array.isArray(input.artifact_refs) ? input.artifact_refs.slice(0, 20) : [],
    verification: {
      eligibility: verification.eligibility ?? null,
      verification_attempt: verification.verification_attempt ?? 0,
      latest_outcome: verification.latest_outcome ?? null,
      missing_evidence: Array.isArray(verification.missing_evidence) ? verification.missing_evidence : [],
      review_evidence_ids: Array.isArray(verification.review_evidence_ids) ? verification.review_evidence_ids : [],
      test_evidence_ids: Array.isArray(verification.test_evidence_ids) ? verification.test_evidence_ids : [],
      conflicting_evidence_ids: Array.isArray(verification.conflicting_evidence_ids) ? verification.conflicting_evidence_ids : [],
    },
  };
}

export function graphProjectionMarkers(
  truncated: boolean,
  omitted: Record<string, number>,
): { truncated: string; omitted: string } {
  return { truncated: kv("truncated", truncated), omitted: kv("omitted", omitted) };
}

function factTrustStatus(node: { node_type?: unknown; verification_status?: unknown }): string | undefined {
  if (node.node_type !== "fact") return undefined;
  return typeof node.verification_status === "string" ? node.verification_status : "unverified";
}

export function projectedQuantities(body: Record<string, unknown> | null | undefined): QuantityAnchor[] | undefined {
  const quantities = parseDeclaredQuantities(body?.quantities);
  return quantities.length > 0 ? quantities : undefined;
}

/** #1579：在图投影与摘要中透传负向/受阻 Fact 的结构化前提边界，避免压缩丢失未测维度。 */
export function projectedFactPreconditions(
  body: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  const raw = body?.preconditions;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["identity", "role", "environment", "request_context", "blocking_reason"] as const) {
    if (typeof src[key] === "string" && src[key].trim()) {
      out[key] = short(src[key], key === "request_context" ? 240 : 120);
    }
  }
  if (Array.isArray(src.untested_dimensions)) {
    const dims = src.untested_dimensions
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 16)
      .map((item) => short(item, 120));
    if (dims.length > 0) out.untested_dimensions = dims;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Fit an optional YAML section under a character budget. Quantity-bearing
 * rows use the same truncated/omitted markers as every other dropped section
 * so a cropped view is never treated as complete.
 */
export function boundGraphSection(
  section: string,
  rows: string[],
  maxChars: number,
): { lines: string[]; truncated: boolean; omitted: Record<string, number> } {
  const block = [section + ":", ...(rows.length > 0 ? rows : ["  []"])];
  if (block.join("\n").length <= maxChars) {
    return { lines: block, truncated: false, omitted: {} };
  }
  const header = [section + ":"];
  if (header.join("\n").length <= maxChars) {
    return { lines: header, truncated: true, omitted: { [section]: Math.max(1, rows.length) } };
  }
  return { lines: [], truncated: true, omitted: { [section]: Math.max(1, rows.length) } };
}

export interface FindingIndexInput {
  /** Canonical canvas node UUID used by Hub `from` references. */
  id: string;
  /** Database Finding UUID, retained as a lookup identity when it differs. */
  finding_id?: string | null;
  title?: string | null;
  severity?: string | null;
  verify_status?: string | null;
  verify_required?: boolean;
  verification_attempt?: number | null;
  missing_evidence?: string[];
  imported?: boolean;
}

/**
 * Serialize the mandatory Hub Finding index independently of optional graph
 * sections. The compact fallback is intentionally tested and reusable.
 */
export function serializeFindingStatusIndex(
  findings: readonly FindingIndexInput[],
  maxChars: number,
): { lines: string[]; truncated: boolean; omitted: number } {
  const full = [
    "findings_index:",
    ...findings.map((finding) =>
      row({
        id: finding.id,
        ...(finding.finding_id && finding.finding_id !== finding.id ? { finding_id: finding.finding_id } : {}),
        title: short(finding.title, 56),
        severity: finding.severity,
        verify_status: finding.verify_status,
        ...(typeof finding.verify_required === "boolean" ? { verify_required: finding.verify_required } : {}),
        verification_attempt: finding.verification_attempt ?? 0,
        missing_evidence: (finding.missing_evidence ?? []).slice(0, 2),
        ...(finding.imported ? { imported: true, readonly: true } : {}),
      }),
    ),
  ];
  if (full.join("\n").length <= maxChars) return { lines: full, truncated: false, omitted: 0 };
  const minimum = [
    "findings_index:",
    ...findings.map((finding) => row({
      id: finding.id,
      verify_status: finding.verify_status,
      ...(typeof finding.verify_required === "boolean" ? { verify_required: finding.verify_required } : {}),
      ...(finding.imported ? { imported: true } : {}),
    })),
  ];
  if (minimum.join("\n").length <= maxChars) {
    // The rows are all retained, but optional fields were compressed; expose
    // that omission explicitly to operators.
    return { lines: minimum, truncated: true, omitted: findings.length };
  }
  return { lines: ["findings_index:"], truncated: true, omitted: findings.length };
}

/**
 * Build a bounded projection for one canvas. Optional detail sections are
 * dropped first; Hub's Finding status index is inserted atomically and falls
 * back to compact {id, verify_status} rows so every Finding remains visible.
 */
export async function buildGraphSnapshot(
  canvasId: string,
  scope: GraphScope = "hub",
  options: GraphSnapshotOptions = {},
): Promise<GraphSnapshot> {
  const [canvas] = await sql`
    SELECT project_id, title, target_json, change_revision FROM canvases WHERE id = ${canvasId}`;
  const nodes = await sql`
    SELECT n.id, n.node_type, n.title, n.body_json, n.status, n.verification_status, n.job_id, n.created_at,
           COALESCE(NULLIF(BTRIM(j.agent_snapshot_json->>'name'), ''), NULLIF(BTRIM(j.type), '')) AS source_role
    FROM canvas_nodes n
    LEFT JOIN jobs j ON j.id = n.job_id
    WHERE n.canvas_id = ${canvasId}
    ORDER BY n.created_at ASC, n.id ASC`;
  const edges = await sql`
    SELECT from_node_id, to_node_id, edge_type
    FROM canvas_edges WHERE canvas_id = ${canvasId}
    ORDER BY from_node_id ASC, to_node_id ASC, edge_type ASC`;
  const target = (canvas?.target_json ?? {}) as Record<string, unknown>;
  const currentObjective = readPersistedPlanObjective(target);
  const promptTarget = { ...taskTargetForPrompt(target) };
  // The authoritative objective has its own complete Job-scoped reader. Do
  // not let the general target projection crop it into a misleading preview.
  delete promptTarget.plan_objective;
  const goal = String(currentObjective?.goal ?? target.goal ?? canvas?.title ?? "");
  const root = nodes.find((node) => node.node_type === "root");
  const facts = nodes.filter((node) => node.node_type === "fact" || node.node_type === "finding");
  const factNodes = nodes.filter((node) => node.node_type === "fact");
  const openIntents = nodes.filter(
    (node) => node.node_type === "intent" && !["succeeded", "failed", "cancelled"].includes(String(node.status)),
  );
  const hints = nodes.filter((node) => node.node_type === "human");

  const intentFrom = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.edge_type !== "from") continue;
    const key = String(edge.to_node_id);
    intentFrom.set(key, [...(intentFrom.get(key) ?? []), String(edge.from_node_id)]);
  }
  const findingRows = await sql`
    SELECT f.id, f.node_id, f.job_id, f.title, f.severity, f.location, f.summary, f.verify_status, f.evidence_refs_json
    FROM findings f
    JOIN jobs j ON j.id = f.job_id
    WHERE j.canvas_id = ${canvasId}
    ORDER BY f.created_at ASC, f.id ASC`;
  interface VisibleFindingRow {
    id: string;
    node_id: string;
    job_id: unknown;
    title: unknown;
    severity: unknown;
    location: unknown;
    summary: unknown;
    verify_status: unknown;
    imported: boolean;
    evidence_refs?: unknown;
  }
  const importedFindingRows: VisibleFindingRow[] = nodes
    .filter((node) => {
      const body = (node.body_json ?? {}) as Record<string, unknown>;
      return node.node_type === "finding" && body.origin === "seed" && body.imported === true;
    })
    .map((node) => {
      const body = (node.body_json ?? {}) as Record<string, unknown>;
      return {
        id: String(body.finding_id ?? ""),
        node_id: String(node.id),
        job_id: null,
        title: node.title,
        severity: body.severity ?? null,
        location: body.location ?? null,
        summary: body.summary ?? null,
        verify_status: String(body.frozen_verify_status ?? body.verify_status ?? "pending"),
        imported: true,
        evidence_refs: body.evidence_refs ?? body.artifact_refs ?? body.evidence_refs_json,
      };
    });
  const visibleFindingRows: VisibleFindingRow[] = [
    ...findingRows.map((finding) => ({
      id: String(finding.id),
      node_id: String(finding.node_id),
      job_id: finding.job_id,
      title: finding.title,
      severity: finding.severity,
      location: finding.location,
      summary: finding.summary,
      verify_status: finding.verify_status,
      imported: false,
      evidence_refs: finding.evidence_refs_json,
    })),
    ...importedFindingRows,
  ];
  const findingByNode = new Map(visibleFindingRows.map((finding) => [String(finding.node_id), finding]));
  const findingById = new Map(visibleFindingRows.map((finding) => [String(finding.id), finding]));
  const findingIds = findingRows.flatMap((finding) => (typeof finding.id === "string" ? [finding.id] : []));
  const verificationSummaries =
    scope === "hub" || scope === "verify"
      ? await findingVerificationSummaries(sql, findingIds)
      : new Map<string, Record<string, unknown>>();
  const roleBoundary = options.roleKind || options.roleName
    ? { roleKind: options.roleKind, roleName: options.roleName }
    : undefined;
  const canvasProjectId = canvas?.project_id ? String(canvas.project_id) : null;
  const [workspaceSnapshots, coverageFrontier, projectCoverageFrontier] =
    scope === "hub" || scope === "agent"
      ? await Promise.all([
          loadCanvasWorkspaceSnapshotsForGraph(sql, canvasId, scope, undefined, roleBoundary),
          loadCanvasCoverageFrontierForGraph(sql, canvasId, scope),
          loadProjectCoverageFrontierForGraph(sql, canvasProjectId, canvasId, scope, { role: roleBoundary }),
        ])
      : [[], null, null];

  const nodeCounts = nodes.reduce<Record<string, number>>((acc, node) => {
    const type = String(node.node_type ?? "unknown");
    acc[type] = (acc[type] ?? 0) + 1;
    return acc;
  }, {});

  const maxChars = Math.max(512, options.maxYamlChars ?? budgetFor(scope));
  const estimatedCanvasChars = JSON.stringify(nodes).length + JSON.stringify(edges).length + JSON.stringify(visibleFindingRows).length;
  const hubOverviewOnly = shouldUseHubOverview(scope, nodes.length, edges.length, estimatedCanvasChars, maxChars);
  const projectionMaxChars = hubOverviewOnly ? Math.min(maxChars, 2_000) : maxChars;
  const contentLimit = Math.max(256, projectionMaxChars - (hubOverviewOnly ? 256 : 1_024));
  const omitted: Record<string, number> = {};
  let truncated = false;
  const lines = [
    kv("scope", scope),
    kv("truncated", false),
    kv("omitted", {}),
    kv("goal", short(goal, hubOverviewOnly ? 240 : 1_200)),
    kv("plan_objective", planObjectiveReadHandle(target)),
    kv("target", boundedJson(promptTarget, hubOverviewOnly ? 480 : 2_400)),
    kv("root_id", root?.id ?? null),
    kv("root_status", root?.status ?? null),
    ...(canvas?.change_revision !== undefined && canvas?.change_revision !== null
      ? [kv("canvas_revision", String(canvas.change_revision))]
      : []),
    kv("node_counts", nodeCounts),
  ];
  const size = () => lines.join("\n").length;
  const omit = (section: string, amount = 1) => {
    omitted[section] = (omitted[section] ?? 0) + amount;
    truncated = true;
  };
  const fit = (block: string[]): boolean => size() + 1 + block.join("\n").length <= contentLimit;
  const addOptional = (section: string, block: string[]) => {
    if (block.length === 0) return;
    if (fit(block)) {
      lines.push(...block);
      return;
    }
    const header = block[0]?.endsWith(":") ? [block[0]] : [];
    if (header.length > 0 && fit(header)) lines.push(...header);
    omit(section, Math.max(1, block.length - header.length));
  };
  const addSection = (section: string, rows: string[], mandatory = false) => {
    const block = [section + ":", ...(rows.length > 0 ? rows : ["  []"])];
    if (fit(block)) {
      lines.push(...block);
      return true;
    }
    if (!mandatory) {
      addOptional(section, block);
      return false;
    }
    omit(section, rows.length);
    return false;
  };

  if (target.kind === "compose" && (scope === "hub" || scope === "agent")) {
    const composeScope = (promptTarget.compose_scope ?? {}) as Record<string, unknown>;
    addSection("compose_scope", [
      "  " + kv("mode", composeScope.mode ?? "seed_assets_only"),
      "  " + kv("seed_count", composeScope.seed_count ?? 0),
      "  " + kv("locations", composeScope.locations ?? []),
      "  " + kv("rule", composeScope.rule ?? "只围绕冻结种子做确认、补证与组合链；禁止扩大资产范围。"),
    ]);
  }

  if (hubOverviewOnly) {
    const edgeCounts: Record<string, number> = {};
    for (const edge of edges) edgeCounts[String(edge.edge_type)] = (edgeCounts[String(edge.edge_type)] ?? 0) + 1;
    const verifyCounts: Record<string, number> = {};
    for (const finding of visibleFindingRows) {
      const status = String(finding.verify_status ?? "unknown");
      verifyCounts[status] = (verifyCounts[status] ?? 0) + 1;
    }
    lines.push(
      kv("projection_mode", "L0_overview"),
      kv("edge_counts", edgeCounts),
      kv("verify_distribution", verifyCounts),
      kv("open_intent_count", openIntents.length),
      kv("frontier_roles", unique(openIntents.map((intent) => String(((intent.body_json ?? {}) as Record<string, unknown>).role ?? "explore"))).slice(0, 12)),
      ...(workspaceSnapshots.length > 0
        ? [kv("workspace_snapshots_summary", {
            count: workspaceSnapshots.length,
            kinds: unique(workspaceSnapshots.map((s) => s.kind)),
          })]
        : []),
      ...(coverageFrontier
        ? [kv("coverage_frontier_counts", coverageFrontier.counts)]
        : []),
      ...(projectCoverageFrontier
        ? [kv("project_coverage_frontier_summary", {
            historical_reference_only: true,
            boundary_notice: projectCoverageFrontier.boundary_notice,
            source_canvases: projectCoverageFrontier.source_canvases,
            counts: projectCoverageFrontier.counts,
            by_surface_kind: projectCoverageFrontier.by_surface_kind,
            query_hint: 'use list_coverage_frontier({scope:"project"}) to inspect cross-canvas historical reference',
          })]
        : []),
      kv("query_hint", "use graph_query kind=overview first, then index|findings|intents|node|edges|evidence; do not pull the whole graph"),
    );
    truncated = true;
    omitted.full_graph = nodes.length + edges.length;
  } else if (scope === "hub") {
    const index = serializeFindingStatusIndex(
      visibleFindingRows.map((finding) => {
        const summary = verificationSummaries.get(String(finding.id)) ?? {};
        return {
          // Hub references are canvas-node identities. A finding row can have
          // a distinct database UUID, so never expose that UUID as `id` here.
          id: String(finding.node_id ?? finding.id),
          ...(finding.imported ? {} : { finding_id: String(finding.id) }),
          title: (finding.title ?? findingByNode.get(String(finding.node_id))?.title) as string | null,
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
      Math.max(128, contentLimit - size() - 1),
    );
    if (fit(index.lines)) {
      lines.push(...index.lines);
      if (index.truncated) omit("findings_index", index.omitted);
    } else {
      addSection("findings_index", index.lines.slice(1), true);
    }

    addSection(
      "open_intents",
      openIntents.map((intent) => {
        const body = (intent.body_json ?? {}) as Record<string, unknown>;
        return row({
          id: intent.id,
          role: body.role ?? "explore",
          status: intent.status,
          description: short(body.description ?? intent.title, 500),
          from: intentFrom.get(String(intent.id)) ?? [],
        });
      }),
    );
    addSection(
      "facts_index",
      factNodes.map((fact) => {
        const body = (fact.body_json ?? {}) as Record<string, unknown>;
        const quantities = projectedQuantities(body);
        const preconditions = projectedFactPreconditions(body);
        const sourceRole = normalizeCanvasSourceRole(fact.source_role);
        return row({
          id: fact.id,
          title: short(fact.title, 140),
          status: fact.status,
          ...(sourceRole ? { source_role: sourceRole } : {}),
          verification_status: factTrustStatus(fact),
          location: short(body.location, 140),
          ...(quantities ? { quantities } : {}),
          ...(preconditions ? { preconditions } : {}),
        });
      }),
    );
    const concluded = nodes.filter(
      (node) =>
        node.node_type === "intent" &&
        !["pending", "claimed", "provisioning", "running", "waiting_human"].includes(String(node.status)),
    );
    const byStatus: Record<string, number> = {};
    const byRole: Record<string, number> = {};
    for (const intent of concluded) {
      const body = (intent.body_json ?? {}) as Record<string, unknown>;
      const status = String(intent.status ?? "unknown");
      const role = String(body.role ?? "unknown");
      byStatus[status] = (byStatus[status] ?? 0) + 1;
      byRole[role] = (byRole[role] ?? 0) + 1;
    }
    addSection("concluded_intents", [
      "  " + kv("count", concluded.length),
      "  " + kv("by_status", byStatus),
      "  " + kv("by_role", byRole),
    ]);
    const related = new Set(options.relatedNodeIds ?? []);
    const triggerFinding = options.findingId ? findingById.get(String(options.findingId)) : undefined;
    if (triggerFinding?.node_id) related.add(String(triggerFinding.node_id));
    for (const intent of openIntents) {
      for (const id of intentFrom.get(String(intent.id)) ?? []) related.add(id);
    }
    const hot = [...facts]
      .sort((a, b) => {
        const aHot = related.has(String(a.id)) ? 1 : 0;
        const bHot = related.has(String(b.id)) ? 1 : 0;
        if (aHot !== bHot) return bHot - aHot;
        return String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
      })
      .slice(0, 32);
    addSection(
      "recent_or_hot_nodes",
      hot.map((node) => {
        const body = (node.body_json ?? {}) as Record<string, unknown>;
        const finding = findingByNode.get(String(node.id));
        const quantities = projectedQuantities(body);
        const preconditions = projectedFactPreconditions(body);
        const verificationStatus = factTrustStatus(node);
        return row({
          id: node.id,
          kind: node.node_type,
          title: short(node.title, 160),
          status: node.status,
          ...(verificationStatus ? { verification_status: verificationStatus } : {}),
          summary: short(body.description ?? body.summary ?? finding?.summary, 420),
          ...(quantities ? { quantities } : {}),
          ...(preconditions ? { preconditions } : {}),
          ...(finding
            ? {
                ...(finding.imported ? { imported: true, readonly: true } : { finding_id: finding.id }),
                verify_status: finding.verify_status,
                ...(options.minVerifySeverity
                  ? { verify_required: finding.imported ? false : isSeverityInVerifyScope(options.minVerifySeverity, finding.severity) }
                  : {}),
              }
            : {}),
        });
      }),
    );
    addSection(
      "hints",
      hints.slice(-16).map((hint) => row(humanHintProjection(hint))),
    );
    if (workspaceSnapshots.length > 0) {
      addSection("workspace_snapshots", workspaceSnapshots.map((snap) => row(snap as unknown as Record<string, unknown>)));
    }
    if (coverageFrontier) {
      addSection("coverage_frontier", [
        "  " + kv("counts", coverageFrontier.counts),
        ...(coverageFrontier.omitted_open_items > 0 ? ["  " + kv("omitted_open_items", coverageFrontier.omitted_open_items)] : []),
        ...coverageFrontier.open_items.map((item) => row(item as unknown as Record<string, unknown>)),
      ]);
    }
    if (projectCoverageFrontier) {
      addSection("project_coverage_frontier", [
        "  " + kv("historical_reference_only", true),
        "  " + kv("boundary_notice", projectCoverageFrontier.boundary_notice),
        "  " + kv("source_canvases", projectCoverageFrontier.source_canvases),
        "  " + kv("counts", projectCoverageFrontier.counts),
        "  " + kv("by_surface_kind", projectCoverageFrontier.by_surface_kind),
        ...(projectCoverageFrontier.omitted_covered_items > 0
          ? ["  " + kv("omitted_covered_items", projectCoverageFrontier.omitted_covered_items)]
          : []),
        ...(projectCoverageFrontier.omitted_blocked_items > 0
          ? ["  " + kv("omitted_blocked_items", projectCoverageFrontier.omitted_blocked_items)]
          : []),
        ...projectCoverageFrontier.covered_items.map((item) => row({ ...item })),
        ...projectCoverageFrontier.blocked_items.map((item) => row({ ...item, status: "blocked" })),
      ]);
    }
  } else if (scope === "agent") {
    const intentNode = options.intentNodeId
      ? nodes.find((node) => String(node.id) === options.intentNodeId)
      : undefined;
    const intentBody = (intentNode?.body_json ?? {}) as Record<string, unknown>;
    const from = options.intent?.from?.length
      ? options.intent.from
      : intentNode
        ? intentFrom.get(String(intentNode.id)) ?? []
        : [];
    addSection("intent", [
      "  " + kv("id", options.intentNodeId ?? intentNode?.id ?? null),
      "  " + kv("description", short(options.intent?.description ?? intentBody.description ?? intentNode?.title, 800)),
      // The complete prompt is already the Worker initialInput. Repeating it
      // in the graph projection would pay the same context tax twice.
      "  " + kv("from", from),
    ]);
    addSection(
      "references",
      from
        .map((id) => nodes.find((node) => String(node.id) === id))
        .filter((node) => node && (node.node_type === "fact" || node.node_type === "finding"))
        .map((node) => {
          const body = (node?.body_json ?? {}) as Record<string, unknown>;
          const finding = findingByNode.get(String(node?.id));
          const quantities = projectedQuantities(body);
          const preconditions = projectedFactPreconditions(body);
          const verificationStatus = node ? factTrustStatus(node) : undefined;
          const sourceRole = node ? normalizeCanvasSourceRole(node.source_role) : null;
          return row({
            id: node?.id,
            kind: node?.node_type,
            title: short(node?.title, 160),
            status: node?.status,
            ...(sourceRole ? { source_role: sourceRole } : {}),
            ...(verificationStatus ? { verification_status: verificationStatus } : {}),
            description: short(body.description ?? body.summary ?? finding?.summary, 520),
            ...(quantities ? { quantities } : {}),
            ...(preconditions ? { preconditions } : {}),
            ...(finding
              ? {
                  ...(finding.imported ? { imported: true, readonly: true } : { finding_id: finding.id }),
                  verify_status: finding.verify_status,
                }
              : {}),
          });
        }),
    );
    addSection(
      "confirmed_background",
      visibleFindingRows
        .filter((finding) => finding.imported || finding.verify_status === "confirmed")
        .slice(0, 24)
        .map((finding) => row({
          ...(finding.imported
            ? { node_id: finding.node_id, imported: true, readonly: true }
            : { finding_id: finding.id }),
          title: short(finding.title, 160),
          severity: finding.severity,
          verify_status: finding.verify_status,
          ...(finding.imported ? { location: short(finding.location, 140) } : {}),
        })),
    );
    const agentJobId = intentNode?.job_id ? String(intentNode.job_id) : null;
    addSection(
      "hints",
      hints
        .filter((hint) => agentJobId && String(hint.job_id ?? "") === agentJobId)
        .slice(-8)
        .map((hint) => row(humanHintProjection(hint))),
    );
    if (workspaceSnapshots.length > 0) {
      addSection("workspace_snapshots", workspaceSnapshots.map((snap) => row(snap as unknown as Record<string, unknown>)));
    }
    if (coverageFrontier) {
      addSection("coverage_frontier", [
        "  " + kv("counts", coverageFrontier.counts),
        ...(coverageFrontier.omitted_open_items > 0 ? ["  " + kv("omitted_open_items", coverageFrontier.omitted_open_items)] : []),
        ...coverageFrontier.open_items.map((item) => row(item as unknown as Record<string, unknown>)),
      ]);
    }
  } else if (scope === "verify") {
    const finding = options.findingId ? findingById.get(options.findingId) : undefined;
    const findingNode = finding?.node_id
      ? nodes.find((node) => String(node.id) === String(finding.node_id))
      : undefined;
    const findingBody = (findingNode?.body_json ?? {}) as Record<string, unknown>;
    const verification = finding ? verificationSummaries.get(String(finding.id)) ?? {} : {};
    const projected = projectVerifyFinding({
      id: finding?.id ?? options.findingId ?? null,
      node_id: finding?.node_id ?? null,
      location: finding?.location ?? findingBody.location,
      verify_status: finding?.verify_status ?? null,
      artifact_refs: normalizeFindingArtifactRefs({
        evidence_refs: finding?.evidence_refs ?? findingBody.evidence_refs ?? findingBody.artifact_refs,
      }),
      verification,
    });
    addSection("finding", Object.entries(projected).map(([key, value]) => "  " + kv(key, value)));
    addSection(
      "evidence",
      factNodes
        .filter((node) => {
          const body = (node.body_json ?? {}) as Record<string, unknown>;
          return String((body.verification as Record<string, unknown> | undefined)?.finding_id ?? "") === String(options.findingId);
        })
        .map((node) => {
          const body = (node.body_json ?? {}) as Record<string, unknown>;
          const evidence = (body.verification ?? {}) as Record<string, unknown>;
          return row({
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
          });
        }),
    );
  } else {
    const counts: Record<string, number> = {};
    for (const finding of findingRows) {
      const status = String(finding.verify_status ?? "unknown");
      counts[status] = (counts[status] ?? 0) + 1;
    }
    const factCounts: Record<string, number> = {};
    for (const fact of factNodes) {
      const status = factTrustStatus(fact) ?? "unverified";
      factCounts[status] = (factCounts[status] ?? 0) + 1;
    }
    addSection("report", [
      "  " + kv("report_input_authoritative", true),
      "  " + kv("finding_counts_by_verify_status", counts),
      "  " + kv("fact_counts_by_verification_status", factCounts),
      "  " + kv("fact_quantity_gate", "verified"),
      "  " + kv("note", `完整报告上下文来自 Scheduler 生成的 report-input.json。${REPORT_QUANTITY_VERBATIM_NOTE}`),
    ]);
  }

  const markers = graphProjectionMarkers(truncated, omitted);
  lines[1] = markers.truncated;
  lines[2] = markers.omitted;
  let yaml = lines.join("\n");
  if (yaml.length > projectionMaxChars) {
    truncated = true;
    omit("overflow");
    while (lines.length > 8 && lines.join("\n").length > projectionMaxChars - 128) lines.pop();
    const overflowMarkers = graphProjectionMarkers(true, omitted);
    lines[1] = overflowMarkers.truncated;
    lines[2] = overflowMarkers.omitted;
    yaml = lines.join("\n");
    if (yaml.length > projectionMaxChars) {
      // Keep the bootstrap handle and root identity authoritative even when a
      // valid objective's escaped goal makes the ordinary header too large.
      // The old first-eight-lines fallback could retain that oversized goal and
      // still exceed projectionMaxChars. Replace the general previews with
      // explicit omissions instead of presenting a cropped value as complete.
      omitted.goal = (omitted.goal ?? 0) + 1;
      omitted.target = (omitted.target ?? 0) + 1;
      const compactMarkers = graphProjectionMarkers(true, omitted);
      const compactHeader = [
        kv("scope", scope),
        compactMarkers.truncated,
        compactMarkers.omitted,
        kv("goal", null),
        kv("plan_objective", planObjectiveReadHandle(target)),
        kv("target", { truncated: true }),
        kv("root_id", root?.id ?? null),
      ];
      lines.splice(0, lines.length, ...compactHeader);
      yaml = lines.join("\n");
    }
  }
  const referableIds = unique([
    ...facts.map((node) => String(node.id)),
    ...nodes.filter((node) => node.node_type === "root").map((node) => String(node.id)),
  ]);
  return {
    scope,
    canvasRevision:
      canvas?.change_revision !== undefined && canvas?.change_revision !== null
        ? String(canvas.change_revision)
        : null,
    goal,
    target,
    yaml,
    referableIds,
    projectedReferableIds: idsMentionedInText(yaml, referableIds),
    openIntentCount: openIntents.length,
    yamlChars: yaml.length,
    truncated,
    omitted,
    nodeCounts,
  };
}

/** Strip markdown fences before JSON.parse; return null on malformed output. */
export function parseJsonLoose(raw: string): unknown | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export interface HubIntent {
  goal_review?: import("@deepsonar/shared-types").TaskGoalReviewRequest;
  from: string[];
  role: string;
  description: string;
  prompt: string;
  /** Hub task-level override for the Worker role's business instructions. */
  role_prompt?: string;
  /** Hub-composed Job or project role profile; platform role permissions remain governed by `role`. */
  role_definition?: HubRoleDefinitionPayload;
  /** Hub 提案的市场 image_key；省略时按项目镜像策略与 RoleConfig 缺省解析。 */
  runtime_image_key?: string;
  /** Hub 提案的 agent_cli；省略时用项目软缺省 / RoleConfig。 */
  agent_cli?: string;
  /** Hub 提案的 Provider 插件名（非 credential UUID）；省略时 Scheduler 在项目授权目录内解析。 */
  provider?: string;
  /** Hub 提案的模型引用；必须来自本轮 Provider capability catalog。 */
  model_ref?: string;
  /** Hub 模型能力要求；Scheduler 在冻结前重新校验。 */
  model_requirements?: Record<string, unknown>;
  /** Hub 提案的 language-server capability id（如 language-server.clangd）；省略则不绑定 LSP。 */
  language_server_capability_id?: string;
  /** Hub 提案的通用 CLI 能力 id 列表（#611）；省略则不冻结 cli_capabilities。 */
  cli_capability_ids?: string[];
  /** Hub 提案的已注册 Pi 扩展 id 列表（#690）；省略则不冻结 pi_extensions。 */
  pi_extension_ids?: string[];
  /** Hub 显式冻结的 Canvas 只读工作区快照 id（#1512；不自动选最新，同类最多 1 个）。 */
  workspace_snapshot_id?: string;
  workspace_snapshot_ids?: string[];
  expected_workspace_snapshot_sha256?: string;
}

export interface HubDecision {
  plan_basis?: PlanDecisionBasis;
  expected_revision?: string;
  complete?: { from: string[]; description: string };
  intents?: HubIntent[];
  recovery?: import("@deepsonar/shared-types").CompletionRecoveryDecision;
}

export interface HubReferenceNode {
  id: string;
  node_type: "root" | "fact" | "finding";
}

export type HubReferenceLookup = (
  tx: typeof sql,
  canvasId: string,
  ids: readonly string[],
) => Promise<HubReferenceNode[]>;

type ReferencePath = { path: string; value: unknown };

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function inspectReferenceFields(value: unknown): ReferencePath | null {
  const object = objectValue(value);
  if (!object) return null;

  if ("complete" in object) {
    const complete = objectValue(object.complete);
    if (!complete) return { path: "complete.from", value: undefined };
    if (!("from" in complete)) return { path: "complete.from", value: undefined };
    if (!Array.isArray(complete.from)) return { path: "complete.from", value: complete.from };
    for (let index = 0; index < complete.from.length; index += 1) {
      if (!GraphNodeReference.safeParse(complete.from[index]).success) {
        return { path: `complete.from.${index}`, value: complete.from[index] };
      }
    }
  }

  if ("intents" in object) {
    if (!Array.isArray(object.intents)) return { path: "intents", value: object.intents };
    for (let index = 0; index < object.intents.length; index += 1) {
      const intent = objectValue(object.intents[index]);
      if (!intent || !("from" in intent)) return { path: `intents.${index}.from`, value: undefined };
      if (!Array.isArray(intent.from)) return { path: `intents.${index}.from`, value: intent.from };
      for (let refIndex = 0; refIndex < intent.from.length; refIndex += 1) {
        if (!GraphNodeReference.safeParse(intent.from[refIndex]).success) {
          return { path: `intents.${index}.from.${refIndex}`, value: intent.from[refIndex] };
        }
      }
    }
  }

  return null;
}

function refsOf(decision: HubDecision): Array<{ path: string; value: string }> {
  const refs: Array<{ path: string; value: string }> = [];
  for (const [index, value] of (decision.complete?.from ?? []).entries()) {
    refs.push({ path: `complete.from.${index}`, value });
  }
  for (const [intentIndex, intent] of (decision.intents ?? []).entries()) {
    for (const [refIndex, value] of intent.from.entries()) {
      refs.push({ path: `intents.${intentIndex}.from.${refIndex}`, value });
    }
  }
  return refs;
}

/** Validate shape and canonical graph references before any side effect. */
export function parseHubDecisionPayload(
  value: unknown,
  referableIds?: ReadonlySet<string> | readonly string[],
): HubDecision {
  const invalidShapeRef = inspectReferenceFields(value);
  if (invalidShapeRef) throw invalidNodeReference(invalidShapeRef.path, invalidShapeRef.value);

  const budgetViolation = hubReferenceBudgetViolation(value);
  if (budgetViolation) {
    throw invalidReferenceBudget(
      budgetViolation.path.join("."),
      budgetViolation.count,
      budgetViolation.limit,
    );
  }

  const parsed = HubDecisionPayloadSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.code === "unrecognized_keys") {
      const keys = "keys" in issue && Array.isArray(issue.keys) ? issue.keys.join(",") : "<unknown>";
      throw unknownControlField(issue.path.length > 0 ? issue.path.join(".") : `hub_decision.${keys}`);
    }
    throw invalidControlPayload(
      "Hub 决策必须且只能提供 complete、intents、payload_file 或 recovery 之一，且字段必须完整（payload_file 须在宿主展开后变为严格决策）。",
      issue?.path.join(".") || "hub_decision",
    );
  }

  // HubDecisionPayload has four strictly exclusive branches; recovery is never an intents fallback.
  // Do not use `"complete" in data` — optional keys may be present as undefined.
  const data = parsed.data;
  const decision: HubDecision = data.recovery
    ? { recovery: data.recovery }
    : data.complete
      ? { complete: data.complete }
      : {
          intents: (data.intents ?? []).map((intent) => ({
            ...intent,
            role: intent.role.trim(),
            description: intent.description.trim(),
            prompt: intent.prompt.trim(),
          })),
        };

  if (data.plan_basis) decision.plan_basis=data.plan_basis;
  if (data.expected_revision) decision.expected_revision = data.expected_revision;
  if (referableIds !== undefined) assertHubDecisionReferableIds(decision, referableIds);
  return decision;
}

/** Reject references that are not nodes visible/referable in this canvas. */
export function assertHubDecisionReferableIds(
  decision: HubDecision,
  referableIds: ReadonlySet<string> | readonly string[],
): HubDecision {
  const allowed = referableIds instanceof Set ? referableIds : new Set(referableIds);
  for (const ref of refsOf(decision)) {
    if (!allowed.has(ref.value)) throw invalidNodeReference(ref.path, ref.value);
  }
  return decision;
}

/** The single bounded membership query used by the core Hub reference service. */
export const queryHubReferenceNodes: HubReferenceLookup = async (tx, canvasId, ids) => tx<HubReferenceNode[]>`
  SELECT id, node_type FROM canvas_nodes
  WHERE id = ANY(${ids}::uuid[])
    AND canvas_id = ${canvasId}
    AND node_type = ANY(${["root", "fact", "finding"]})`;

/**
 * Resolve referable IDs in one bounded Scheduler query before inserting
 * jobs/edges. The returned read-only map is the validated snapshot that core
 * reuses while constructing every Hub edge; callers must not query each ID
 * again.
 */
export async function assertHubDecisionCanvasReferences(
  tx: typeof sql,
  canvasId: string,
  decision: HubDecision,
  lookup: HubReferenceLookup = queryHubReferenceNodes,
): Promise<ReadonlyMap<string, HubReferenceNode>> {
  const ids = [...new Set(refsOf(decision).map((ref) => ref.value))];
  if (ids.length === 0) return new Map();
  const rows = await lookup(tx, canvasId, ids);
  const validated = new Map(rows.map((row) => [String(row.id), {
    id: String(row.id),
    node_type: row.node_type,
  }] as const));
  assertHubDecisionReferableIds(decision, new Set(validated.keys()));
  return validated;
}

/** Validate a dynamic Hub decision against this Job's available role set. */
export function parseHubDecision(
  raw: string,
  allowedRoles: ReadonlySet<string>,
  referableIds?: ReadonlySet<string> | readonly string[],
): HubDecision | null {
  const value = parseJsonLoose(raw);
  if (!value || typeof value !== "object") return null;
  let decision: HubDecision;
  try {
    decision = parseHubDecisionPayload(value, referableIds);
  } catch (error) {
    if (error instanceof ControlInputError && ["invalid_node_ref", "invalid_reference_budget"].includes(error.code)) {
      throw error;
    }
    return null;
  }
  if (decision.intents && decision.intents.some((intent) => !allowedRoles.has(intent.role))) return null;
  return decision;
}
