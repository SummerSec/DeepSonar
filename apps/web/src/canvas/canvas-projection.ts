import type { CSSProperties } from "react";
import { MarkerType, Position, type Edge, type EdgeMarker, type Node, type NodeHandle } from "@xyflow/react";
import type { CanvasData } from "../api";
import { BROADCAST_STATUS_COLOR, broadcastStatusLabel, type CanvasBroadcastProjection } from "../canvas-broadcasts";
import { EDGE_FAMILY_META, EDGE_STYLE, edgeVisualFamily } from "../edge-style";
import { boostedDashCss, boostedStrokeCss } from "../edge-visibility";
import type { TraceFocusMode } from "../finding-trace-focus";
import {
  childLimitFor,
  countDirectChildren,
  isEffectivelyExpanded,
  remainingCappedChildren,
} from "../graph-depth";
import { nodeDimensionsFor, renderedEdgeRoutes, type ElkInputNode, type LayoutPoint } from "../layout";
import { LIVE_STATUS, nodeDisplayColor, SEMANTIC_STYLE } from "../nodes";
import { ORTHOGONAL_EDGE_TYPE } from "../orthogonal-edge";
import type { CanvasClusterGroup } from "./canvas-clusters";

export type ExpandHandlers = {
  expandNode: (id: string) => void;
  collapseNode: (id: string) => void;
  revealMoreChildren: (id: string) => void;
};

export function clusterEdgeId(clusterId: string): string {
  return `cluster-edge:${clusterId}`;
}

const cachedHandlesBySize = new Map<string, NodeHandle[]>();
const cachedArrowMarkers = new Map<string, EdgeMarker>();

/**
 * 显式提供左右句柄边界并按节点宽高缓存复用：
 * @xyflow/react v12 在受控 nodes 重建且无 measured 时会清掉 internals.handleBounds，
 * 导致 EdgeWrapper 将所有边判成未初始化而 return null；缓存复用可避免每轮重建数组。
 */
export function cachedNodeHandles(nodeHeight: number, nodeWidth = 280): NodeHandle[] {
  const key = `${nodeWidth}x${nodeHeight}`;
  let handles = cachedHandlesBySize.get(key);
  if (!handles) {
    const handleY = Math.round(nodeHeight / 2);
    handles = [
      { type: "target" as const, position: Position.Left, x: 0, y: handleY, width: 1, height: 1 },
      { type: "source" as const, position: Position.Right, x: nodeWidth, y: handleY, width: 1, height: 1 },
    ];
    cachedHandlesBySize.set(key, handles);
  }
  return handles;
}

/** 按颜色和尺寸复用箭头 marker 对象，减少每轮投影分配。 */
export function cachedArrowMarker(color: string, size = 14): EdgeMarker {
  const key = `${size}:${color}`;
  let marker = cachedArrowMarkers.get(key);
  if (!marker) {
    marker = { type: MarkerType.ArrowClosed, width: size, height: size, color };
    cachedArrowMarkers.set(key, marker);
  }
  return marker;
}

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
  handlers: ExpandHandlers | null,
  focusNodeIds: ReadonlySet<string>,
  focusEdgeIds: ReadonlySet<string>,
  focusMode: TraceFocusMode,
  broadcasts: CanvasBroadcastProjection,
  motionEnabled: boolean,
  applyChildCap: boolean,
  clusters: readonly CanvasClusterGroup[] = [],
): { nodes: Node[]; edges: Edge[] } {
  const nodeColors = new Map(data.nodes.map((node) => [node.id, nodeDisplayColor(node)]));
  const nodeTypesById = new Map(data.nodes.map((node) => [node.id, node.node_type]));
  const liveNodeIds = new Set(
    data.nodes.filter((node) => node.status !== null && LIVE_STATUS.has(node.status)).map((node) => node.id),
  );
  const positions = new Map<string, LayoutPoint>();
  for (const node of data.nodes) {
    positions.set(node.id, elkPos?.get(node.id) ?? fallbackPos?.get(node.id) ?? { x: node.x, y: node.y });
  }
  const clusterDims = nodeDimensionsFor({ node_type: "cluster" as unknown as CanvasData["nodes"][number]["node_type"] });
  const layoutNodesForRoutes: ElkInputNode[] = [...data.nodes];
  const layoutEdgesForRoutes: Array<{ id: string; from_node_id: string; to_node_id: string }> = [...data.edges];
  for (const cluster of clusters) {
    const parentPos = positions.get(cluster.parentId) ?? { x: 0, y: 0 };
    positions.set(
      cluster.id,
      elkPos?.get(cluster.id) ?? fallbackPos?.get(cluster.id) ?? { x: parentPos.x + 340, y: parentPos.y },
    );
    layoutNodesForRoutes.push({
      id: cluster.id,
      node_type: "cluster",
      width: clusterDims.width,
      height: clusterDims.height,
    });
    layoutEdgesForRoutes.push({
      id: clusterEdgeId(cluster.id),
      from_node_id: cluster.parentId,
      to_node_id: cluster.id,
    });
  }
  const edgeRoutes = renderedEdgeRoutes(layoutEdgesForRoutes, positions, layoutNodesForRoutes, elkEdgePoints);

  const flowNodes: Node[] = data.nodes.map((n) => {
    const depth = depths.get(n.id) ?? 1;
    const childCount = countDirectChildren(n.id, outgoing);
    const expanded = isEffectivelyExpanded(n.id, depth, maxDepth, expandedIds, collapsedIds);
    const hiddenChildren = applyChildCap && expanded
      ? remainingCappedChildren(n.id, outgoing, childLimitFor(n.id, extraByParent))
      : 0;
    const dims = nodeDimensionsFor(n);
    const nodeHeight = dims.height;
    return {
      id: n.id,
      type: n.node_type,
      // 布局只对当前可见子图计算，展开/收起后自适应重排
      position: positions.get(n.id) ?? { x: n.x, y: n.y },
      width: dims.width,
      height: nodeHeight,
      handles: cachedNodeHandles(nodeHeight, dims.width),
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      data: {
        canvas: n,
        depth,
        childCount,
        hiddenChildren,
        isExpanded: expanded,
        ...(handlers
          ? {
              onExpandNode: childCount > 0 ? () => handlers.expandNode(n.id) : undefined,
              onCollapseNode: childCount > 0 ? () => handlers.collapseNode(n.id) : undefined,
              onRevealMoreChildren: hiddenChildren > 0 ? () => handlers.revealMoreChildren(n.id) : undefined,
            }
          : {}),
        broadcastSource: broadcasts.sourceStats.get(n.id),
        broadcastTarget: broadcasts.targetStats.get(n.id),
      },
      draggable: false,
      connectable: false,
      style: focusNodeIds.size > 0 && focusMode === "dim" && !focusNodeIds.has(n.id)
        ? { opacity: 0.16 }
        : undefined,
    };
  });

  for (const cluster of clusters) {
    flowNodes.push({
      id: cluster.id,
      type: "cluster",
      position: positions.get(cluster.id) ?? { x: 0, y: 0 },
      width: clusterDims.width,
      height: clusterDims.height,
      handles: cachedNodeHandles(clusterDims.height, clusterDims.width),
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      data: { cluster },
      draggable: false,
      connectable: false,
    });
  }

  const flowEdges: Edge[] = [
    ...data.edges.map((e) => {
      const st = EDGE_STYLE[e.edge_type] ?? EDGE_STYLE.child;
      const sourceColor = nodeColors.get(e.from_node_id) ?? SEMANTIC_STYLE.note.color;
      const active = motionEnabled && liveNodeIds.has(e.to_node_id);
      const family = edgeVisualFamily(e.edge_type, nodeTypesById.get(e.to_node_id));
      const familyMeta = EDGE_FAMILY_META[family];
      const baseOpacity = focusNodeIds.size > 0 && focusMode === "dim" && !focusEdgeIds.has(e.id)
        ? 0.22
        : familyMeta.opacity;
      return {
        id: e.id,
        source: e.from_node_id,
        target: e.to_node_id,
        type: ORTHOGONAL_EDGE_TYPE,
        data: { points: edgeRoutes.get(e.id), active },
        className: `deepsonar-edge deepsonar-edge-${e.edge_type} deepsonar-edge-family-${family}`,
        style: {
          stroke: sourceColor,
          color: sourceColor,
          strokeWidth: family === "execution" ? boostedStrokeCss() : boostedStrokeCss(familyMeta.strokePx),
          opacity: baseOpacity,
          strokeDasharray: boostedDashCss(st.dash),
          "--deepsonar-edge-speed": st.speed,
          "--xy-edge-stroke": sourceColor,
        } as CSSProperties,
        markerEnd: cachedArrowMarker(sourceColor, 14),
      };
    }),
    ...clusters.map((cluster) => {
      const id = clusterEdgeId(cluster.id);
      const sourceColor = nodeColors.get(cluster.parentId) ?? SEMANTIC_STYLE[cluster.groupKind].color;
      const st = EDGE_STYLE[cluster.edgeType] ?? EDGE_STYLE.produces;
      return {
        id,
        source: cluster.parentId,
        target: cluster.id,
        type: ORTHOGONAL_EDGE_TYPE,
        data: { points: edgeRoutes.get(id), active: false },
        className: `deepsonar-edge deepsonar-edge-${cluster.edgeType} deepsonar-edge-cluster`,
        style: {
          stroke: sourceColor,
          color: sourceColor,
          strokeWidth: boostedStrokeCss(2),
          opacity: 0.78,
          strokeDasharray: boostedDashCss(st.dash || "6 4"),
          "--deepsonar-edge-speed": st.speed,
          "--xy-edge-stroke": sourceColor,
        } as CSSProperties,
        markerEnd: cachedArrowMarker(sourceColor, 13),
      };
    }),
    ...broadcasts.overlayEdges.map((edge) => {
      const statusLabel = broadcastStatusLabel(edge.status);
      const statusColor = BROADCAST_STATUS_COLOR[edge.status];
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
          fill: statusColor,
          fontFamily: "var(--font-mono)",
          fontSize: 10,
          fontWeight: 600,
          letterSpacing: ".08em",
        },
        labelBgStyle: {
          fill: "var(--panel-raised)",
          fillOpacity: 0.96,
          stroke: statusColor,
          strokeOpacity: 0.34,
        },
        labelBgPadding: [5, 3] as [number, number],
        labelBgBorderRadius: 4,
        style: {
          stroke: statusColor,
          strokeWidth: boostedStrokeCss(2),
          opacity: edge.status === "unknown" ? 0.72 : edge.status === "failed" ? 0.84 : 0.94,
          "--deepsonar-edge-speed": "2.2s",
        } as CSSProperties,
        markerEnd: cachedArrowMarker(statusColor, 15),
      };
    }),
  ];

  return { nodes: flowNodes, edges: flowEdges };
}
