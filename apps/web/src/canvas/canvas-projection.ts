import type { CSSProperties } from "react";
import { MarkerType, Position, type Edge, type Node } from "@xyflow/react";
import type { CanvasData } from "../api";
import { BROADCAST_STATUS_COLOR, broadcastStatusLabel, type CanvasBroadcastProjection } from "../canvas-broadcasts";
import { EDGE_STYLE } from "../edge-style";
import { boostedDashCss, boostedStrokeCss } from "../edge-visibility";
import type { TraceFocusMode } from "../finding-trace-focus";
import {
  childLimitFor,
  countDirectChildren,
  isEffectivelyExpanded,
  remainingCappedChildren,
} from "../graph-depth";
import { NODE_H, NODE_W, renderedEdgeRoutes, type LayoutPoint } from "../layout";
import { LIVE_STATUS, nodeDisplayColor, SEMANTIC_STYLE } from "../nodes";
import { ORTHOGONAL_EDGE_TYPE } from "../orthogonal-edge";

export type ExpandHandlers = {
  expandNode: (id: string) => void;
  collapseNode: (id: string) => void;
  revealMoreChildren: (id: string) => void;
};

export function toFlow(
  data: CanvasData,
  elkPos: Map<string, { x: number; y: number }> | null,
  elkEdgePoints: ReadonlyMap<string, LayoutPoint[]> | null,
  fallbackPos: Map<string, { x: number; y: number }> | null,
  depths: Map<string, number>,
  maxDepth: number,
  expandedIds: ReadonlySet<string>,
  collapsedIds: ReadonlySet<string>,
  outgoing: Map<string, string[]>,
  extraByParent: ReadonlyMap<string, number>,
  handlers: ExpandHandlers,
  focusNodeIds: ReadonlySet<string>,
  focusEdgeIds: ReadonlySet<string>,
  focusMode: TraceFocusMode,
  broadcasts: CanvasBroadcastProjection,
  motionEnabled: boolean,
  applyChildCap: boolean,
): { nodes: Node[]; edges: Edge[] } {
  const nodeColors = new Map(data.nodes.map((node) => [node.id, nodeDisplayColor(node)]));
  const liveNodeIds = new Set(
    data.nodes.filter((node) => node.status !== null && LIVE_STATUS.has(node.status)).map((node) => node.id),
  );
  const positions = new Map<string, LayoutPoint>();
  for (const node of data.nodes) {
    positions.set(node.id, elkPos?.get(node.id) ?? fallbackPos?.get(node.id) ?? { x: node.x, y: node.y });
  }
  const edgeRoutes = renderedEdgeRoutes(data.edges, positions, data.nodes, elkEdgePoints);
  return {
    nodes: data.nodes.map((n) => {
      const depth = depths.get(n.id) ?? 1;
      const childCount = countDirectChildren(n.id, outgoing);
      const expanded = isEffectivelyExpanded(n.id, depth, maxDepth, expandedIds, collapsedIds);
      const hiddenChildren = applyChildCap && expanded
        ? remainingCappedChildren(n.id, outgoing, childLimitFor(n.id, extraByParent))
        : 0;
      const nodeHeight = NODE_H[n.node_type] ?? 172;
      const handleY = Math.round(nodeHeight / 2);
      return {
        id: n.id,
        type: n.node_type,
        // 布局只对当前可见子图计算，展开/收起后自适应重排
        position: positions.get(n.id) ?? { x: n.x, y: n.y },
        width: NODE_W,
        height: NODE_H[n.node_type] ?? 172,
        // 显式提供左右句柄边界：@xyflow/react v12 在受控 nodes 重建且无 measured 时会清掉
        // internals.handleBounds，导致 EdgeWrapper 将所有边判成未初始化而 return null。
        handles: [
          { type: "target" as const, position: Position.Left, x: 0, y: handleY, width: 1, height: 1 },
          { type: "source" as const, position: Position.Right, x: NODE_W, y: handleY, width: 1, height: 1 },
        ],
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        data: {
          canvas: n,
          depth,
          childCount,
          hiddenChildren,
          isExpanded: expanded,
          onExpandNode: childCount > 0 ? () => handlers.expandNode(n.id) : undefined,
          onCollapseNode: childCount > 0 ? () => handlers.collapseNode(n.id) : undefined,
          onRevealMoreChildren: hiddenChildren > 0 ? () => handlers.revealMoreChildren(n.id) : undefined,
          broadcastSource: broadcasts.sourceStats.get(n.id),
          broadcastTarget: broadcasts.targetStats.get(n.id),
        },
        draggable: false,
        connectable: false,
        style: focusNodeIds.size > 0 && focusMode === "dim" && !focusNodeIds.has(n.id)
          ? { opacity: 0.16 }
          : undefined,
      };
    }),
    edges: [
      ...data.edges.map((e) => {
        const st = EDGE_STYLE[e.edge_type] ?? EDGE_STYLE.child;
        const sourceColor = nodeColors.get(e.from_node_id) ?? SEMANTIC_STYLE.note.color;
        const active = motionEnabled && liveNodeIds.has(e.to_node_id);
        return {
          id: e.id,
          source: e.from_node_id,
          target: e.to_node_id,
          type: ORTHOGONAL_EDGE_TYPE,
          data: { points: edgeRoutes.get(e.id), active },
          className: `deepsonar-edge deepsonar-edge-${e.edge_type}`,
          style: {
            stroke: sourceColor,
            color: sourceColor,
            strokeWidth: boostedStrokeCss(),
            opacity: focusNodeIds.size > 0 && focusMode === "dim" && !focusEdgeIds.has(e.id) ? 0.22 : 1,
            strokeDasharray: boostedDashCss(st.dash),
            "--deepsonar-edge-speed": st.speed,
            "--xy-edge-stroke": sourceColor,
          } as CSSProperties,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: sourceColor },
        };
      }),
      ...broadcasts.overlayEdges.map((edge) => {
        const statusLabel = broadcastStatusLabel(edge.status);
        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          type: ORTHOGONAL_EDGE_TYPE,
          data: { active: motionEnabled && edge.status === "planned" },
          className: `deepsonar-edge broadcast-overlay-edge is-${edge.status}`,
          label: edge.attempts > 1 ? `广播 ×${edge.attempts}` : "广播",
          ariaLabel: `广播投递叠加层：来源 ${edge.source}，目标 ${edge.target}，${statusLabel}${edge.attempts > 1 ? `，尝试 ${edge.attempts} 次` : ""}`,
          labelStyle: {
            fill: BROADCAST_STATUS_COLOR[edge.status],
            fontFamily: "var(--font-mono)",
            fontSize: 10,
            fontWeight: 600,
            letterSpacing: ".08em",
          },
          labelBgStyle: {
            fill: "var(--panel-raised)",
            fillOpacity: 0.96,
            stroke: BROADCAST_STATUS_COLOR[edge.status],
            strokeOpacity: 0.34,
          },
          labelBgPadding: [5, 3] as [number, number],
          labelBgBorderRadius: 4,
          style: {
            stroke: BROADCAST_STATUS_COLOR[edge.status],
            strokeWidth: boostedStrokeCss(2),
            opacity: edge.status === "unknown" ? 0.72 : edge.status === "failed" ? 0.84 : 0.94,
            "--deepsonar-edge-speed": "2.2s",
          } as CSSProperties,
          markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15, color: BROADCAST_STATUS_COLOR[edge.status] },
        };
      }),
    ],
  };
}
