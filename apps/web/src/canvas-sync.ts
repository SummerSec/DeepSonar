import type { CanvasData, CanvasDelta, CanvasNode } from "./api";

const CANVAS_LIFECYCLE_FIELDS = [
  "active_count",
  "job_count",
  "started_at",
  "ended_at",
  "root_status",
  "report_status",
  "latest_finished_job_id",
  "latest_finished_job_status",
] as const;

type CanvasLifecycleRollup = Pick<CanvasDelta, (typeof CANVAS_LIFECYCLE_FIELDS)[number]>;

/**
 * Older Schedulers can still return a durable delta without the lifecycle
 * projection added later.  Treat that envelope as a legacy delta instead of
 * copying missing values over the current rollup.  A rollup is only usable
 * when all fields are present and have the same shape as the shared contract.
 */
export function hasCompleteCanvasLifecycleRollup(value: unknown): value is CanvasLifecycleRollup {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (!CANVAS_LIFECYCLE_FIELDS.every((field) => Object.prototype.hasOwnProperty.call(record, field))) return false;
  return Number.isInteger(record.active_count)
    && Number(record.active_count) >= 0
    && Number.isInteger(record.job_count)
    && Number(record.job_count) >= 0
    && (record.started_at === null || typeof record.started_at === "string")
    && (record.ended_at === null || typeof record.ended_at === "string")
    && (record.root_status === null || typeof record.root_status === "string")
    && (record.report_status === null || typeof record.report_status === "string")
    && ((record.latest_finished_job_id === null && record.latest_finished_job_status === null)
      || (typeof record.latest_finished_job_id === "string" && record.latest_finished_job_id.length > 0
        && typeof record.latest_finished_job_status === "string"
        && ["succeeded", "failed", "timeout", "cancelled", "orphan"].includes(record.latest_finished_job_status)));
}

/** Slow consistency fallback; normal active updates use durable revision deltas. */
export const CANVAS_SKELETON_REFRESH_MS = 120_000;

export function isCurrentNodeRequest(requestId: number, currentRequestId: number): boolean {
  return requestId === currentRequestId;
}

/** A node detail response may only land in the revision/generation it read. */
export function shouldApplyHydratedNode(
  responseGeneration: number,
  currentGeneration: number,
  requestRevision: string,
  currentRevision: string,
  requestId: number,
  currentRequestId: number,
): boolean {
  return responseGeneration === currentGeneration
    && requestRevision === currentRevision
    && isCurrentNodeRequest(requestId, currentRequestId);
}

/** Compare decimal revision strings without losing bigint precision. */
export function isRevisionAtLeast(candidate: string, current: string): boolean {
  try {
    return BigInt(candidate) >= BigInt(current);
  } catch {
    return false;
  }
}

export function shouldApplyCanvasDelta(
  responseGeneration: number,
  currentGeneration: number,
  since: string,
  currentRevision: string,
  upperRevision: string,
): boolean {
  return responseGeneration === currentGeneration
    && since === currentRevision
    && isRevisionAtLeast(upperRevision, since);
}

export function shouldApplyCanvasSummary(
  responseGeneration: number,
  currentGeneration: number,
  responseRevision: string,
  currentRevision: string,
): boolean {
  return responseGeneration === currentGeneration && isRevisionAtLeast(responseRevision, currentRevision);
}

export function mergeHydratedNodeData(summary: CanvasNode, hydrated: CanvasNode): CanvasNode {
  return { ...hydrated, ...summary, body_json: hydrated.body_json };
}

/** Merge a fresh bounded projection without discarding hydrated L1/L2 bodies. */
export function mergeHydratedCanvasData(
  summary: CanvasData,
  hydrated: ReadonlyMap<string, CanvasNode>,
): CanvasData {
  if (hydrated.size === 0) return summary;
  return {
    ...summary,
    nodes: summary.nodes.map((node) => {
      const full = hydrated.get(node.id);
      return full ? mergeHydratedNodeData(node, full) : node;
    }),
  };
}

/** Apply one revision-bounded delta without discarding hydrated L1/L2 bodies. */
export function applyCanvasDelta(
  current: CanvasData,
  delta: CanvasDelta,
  hydrated: Map<string, CanvasNode> = new Map(),
): CanvasData {
  const hasTopologyChange =
    delta.upsert_nodes.length > 0 ||
    delta.delete_node_ids.length > 0 ||
    delta.upsert_edges.length > 0 ||
    delta.delete_edge_ids.length > 0;
  const hasMetaChange = delta.upsert_meta.length > 0;
  const hasRollup = Boolean(current.canvas && hasCompleteCanvasLifecycleRollup(delta));
  const rollupChanged = hasRollup && current.canvas != null && (
    current.canvas.active_count !== delta.active_count ||
    current.canvas.job_count !== delta.job_count ||
    current.canvas.started_at !== delta.started_at ||
    current.canvas.ended_at !== delta.ended_at ||
    current.canvas.root_status !== delta.root_status ||
    current.canvas.report_status !== delta.report_status ||
    current.canvas.latest_finished_job_id !== delta.latest_finished_job_id ||
    current.canvas.latest_finished_job_status !== delta.latest_finished_job_status ||
    (typeof delta.execution_active_count === "number" &&
      typeof delta.pending_count === "number" &&
      ["pausing", "paused", "running"].includes(String(delta.execution_state)) &&
      (current.canvas.execution_active_count !== delta.execution_active_count ||
        current.canvas.pending_count !== delta.pending_count ||
        current.canvas.execution_state !== delta.execution_state)) ||
    (typeof delta.has_running_job === "boolean" &&
      current.canvas.has_running_job !== delta.has_running_job)
  );
  if (
    !hasTopologyChange &&
    !hasMetaChange &&
    !rollupChanged &&
    current.revision === delta.upper_revision &&
    current.floor_revision === delta.floor_revision
  ) {
    return current;
  }

  const deletedNodes = new Set(delta.delete_node_ids);
  const deletedEdges = new Set(delta.delete_edge_ids);
  for (const id of deletedNodes) hydrated.delete(id);

  let nextNodes = current.nodes;
  if (delta.upsert_nodes.length > 0 || deletedNodes.size > 0) {
    const nodesById = new Map(current.nodes.map((node) => [node.id, node]));
    for (const id of deletedNodes) nodesById.delete(id);
    for (const node of delta.upsert_nodes) {
      // Older or hand-built envelopes may contain both operations.  A tombstone
      // is authoritative, so never let an upsert resurrect the entity.
      if (deletedNodes.has(node.id)) continue;
      const full = hydrated.get(node.id);
      nodesById.set(node.id, full ? mergeHydratedNodeData(node, full) : node);
    }
    nextNodes = [...nodesById.values()];
  }

  let nextEdges = current.edges;
  if (delta.upsert_edges.length > 0 || deletedEdges.size > 0) {
    const edgesById = new Map(current.edges.map((edge) => [edge.id, edge]));
    for (const id of deletedEdges) edgesById.delete(id);
    for (const edge of delta.upsert_edges) {
      if (!deletedEdges.has(edge.id)) edgesById.set(edge.id, edge);
    }
    nextEdges = [...edgesById.values()];
  }

  let canvas = current.canvas;
  for (const meta of delta.upsert_meta) {
    if (!canvas || canvas.id !== meta.id) continue;
    canvas = {
      ...canvas,
      ...meta,
      target_json: meta.target_json ?? canvas.target_json,
    };
  }
  // Lifecycle fields are an authoritative scheduler rollup.  Assign them
  // directly so complete terminal deltas can clear stale active values with
  // 0/null.  A legacy/partial envelope must retain the previous rollup.
  if (canvas && hasRollup && rollupChanged) {
    canvas = {
      ...canvas,
      active_count: delta.active_count,
      job_count: delta.job_count,
      started_at: delta.started_at,
      ended_at: delta.ended_at,
      root_status: delta.root_status,
      report_status: delta.report_status,
      latest_finished_job_id: delta.latest_finished_job_id,
      latest_finished_job_status: delta.latest_finished_job_status,
      ...(typeof delta.execution_active_count === "number"
        && typeof delta.pending_count === "number"
        && ["pausing", "paused", "running"].includes(String(delta.execution_state))
        ? {
            execution_active_count: delta.execution_active_count,
            pending_count: delta.pending_count,
            execution_state: delta.execution_state!,
          }
        : {}),
      ...(typeof delta.has_running_job === "boolean"
        ? { has_running_job: delta.has_running_job }
        : {}),
    };
  }
  return {
    ...current,
    canvas,
    nodes: nextNodes,
    edges: nextEdges,
    revision: delta.upper_revision,
    floor_revision: delta.floor_revision,
  };
}

/** Keep the sidebar selection aligned with the latest L0 node projection. */
export function syncSelectedNode(
  data: CanvasData,
  selected: CanvasNode | null,
  hydrated: ReadonlyMap<string, CanvasNode> = new Map(),
): CanvasNode | null {
  if (!selected) return null;
  const latest = data.nodes.find((node) => node.id === selected.id);
  if (!latest) return null;
  const full = hydrated.get(latest.id);
  return full ? mergeHydratedNodeData(latest, full) : latest;
}
