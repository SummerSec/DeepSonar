import type { CanvasData } from "../api";
import { capRenderedIds, MAX_RENDERED_NODES } from "../graph-depth";
import { semanticNodeKind } from "../nodes";

export function filterCanvasNodeIds({
  data,
  depthReachable,
  depths,
  kindFilter,
  severityFilter,
  roleFilter,
  statusFilter,
  query,
  showContext,
}: {
  data: CanvasData;
  depthReachable: ReadonlySet<string>;
  depths: Map<string, number>;
  kindFilter: readonly string[];
  severityFilter: readonly string[];
  roleFilter: readonly string[];
  statusFilter: readonly string[];
  query: string;
  showContext: boolean;
}): { displayIds: Set<string>; matchedCount: number; renderTruncated: number } {
  const needle = query.trim().toLowerCase();
  const matched = new Set(
    data.nodes
      .filter((n) => {
        if (!depthReachable.has(n.id)) return false;
        const role = String(n.body_json?.role ?? (n.node_type === "job" ? n.body_json?.type ?? "" : ""));
        const severity = String(n.body_json?.severity ?? "");
        const searchable =
          `${n.title} ${n.node_type} ${role} ${severity} ${n.status ?? ""} ${JSON.stringify(n.body_json ?? {})}`.toLowerCase();
        return (
          (kindFilter.length === 0 || kindFilter.includes(semanticNodeKind(n))) &&
          (severityFilter.length === 0 || severityFilter.includes(severity)) &&
          (roleFilter.length === 0 || roleFilter.includes(role)) &&
          (statusFilter.length === 0 || statusFilter.includes(n.status ?? "")) &&
          (!needle || searchable.includes(needle))
        );
      })
      .map((n) => n.id),
  );

  const visible = new Set(matched);
  if (showContext) {
    for (const edge of data.edges) {
      if (matched.has(edge.from_node_id) || matched.has(edge.to_node_id)) {
        if (depthReachable.has(edge.from_node_id)) visible.add(edge.from_node_id);
        if (depthReachable.has(edge.to_node_id)) visible.add(edge.to_node_id);
      }
    }
    for (const root of data.nodes.filter((n) => n.node_type === "root")) {
      if (depthReachable.has(root.id)) visible.add(root.id);
    }
  }
  const capped = capRenderedIds(visible, data.nodes, depths, MAX_RENDERED_NODES);
  return { displayIds: capped.ids, matchedCount: matched.size, renderTruncated: capped.truncated };
}
