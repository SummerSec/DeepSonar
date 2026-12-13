import type { CanvasData, CanvasNode } from "../api";
import { capRenderedIds, MAX_RENDERED_NODES } from "../graph-depth";
import { semanticNodeKind } from "../nodes";

/** 按 CanvasNode 对象引用缓存检索文本；增量更新换新引用时自动失效，删除后随 GC 回收。 */
const searchableTextCache = new WeakMap<CanvasNode, string>();

export function searchableTextForNode(node: CanvasNode): string {
  const cached = searchableTextCache.get(node);
  if (cached !== undefined) return cached;
  const role = String(node.body_json?.role ?? (node.node_type === "job" ? node.body_json?.type ?? "" : ""));
  const severity = String(node.body_json?.severity ?? "");
  const text =
    `${node.title} ${node.node_type} ${role} ${severity} ${node.status ?? ""} ${JSON.stringify(node.body_json ?? {})}`.toLowerCase();
  searchableTextCache.set(node, text);
  return text;
}

export function matchCanvasNodeIds({
  data,
  depthReachable,
  depths,
  kindFilter,
  severityFilter,
  roleFilter,
  statusFilter,
  query,
}: {
  data: CanvasData;
  depthReachable: ReadonlySet<string>;
  depths: ReadonlyMap<string, number>;
  kindFilter: readonly string[];
  severityFilter: readonly string[];
  roleFilter: readonly string[];
  statusFilter: readonly string[];
  query: string;
}): string[] {
  const needle = query.trim().toLowerCase();
  const matched: CanvasNode[] = [];
  for (const n of data.nodes) {
    if (!depthReachable.has(n.id)) continue;
    const role = String(n.body_json?.role ?? (n.node_type === "job" ? n.body_json?.type ?? "" : ""));
    const severity = String(n.body_json?.severity ?? "");
    if (
      (kindFilter.length === 0 || kindFilter.includes(semanticNodeKind(n))) &&
      (severityFilter.length === 0 || severityFilter.includes(severity)) &&
      (roleFilter.length === 0 || roleFilter.includes(role)) &&
      (statusFilter.length === 0 || statusFilter.includes(n.status ?? "")) &&
      (!needle || searchableTextForNode(n).includes(needle))
    ) {
      matched.push(n);
    }
  }
  matched.sort((a, b) => (depths.get(a.id) ?? 999) - (depths.get(b.id) ?? 999));
  return matched.map((n) => n.id);
}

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
  const matched = new Set(
    matchCanvasNodeIds({
      data,
      depthReachable,
      depths,
      kindFilter,
      severityFilter,
      roleFilter,
      statusFilter,
      query,
    }),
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
