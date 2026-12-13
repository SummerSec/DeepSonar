import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasEdge, CanvasNode } from "../api";
import {
  elkLayout,
  layoutConstraintEdges,
  layoutNodes,
  nodeDimensionsFor,
  type ElkInputNode,
  type LayoutPoint,
} from "../layout";
import type { CanvasClusterGroup } from "./canvas-clusters";
import { clusterEdgeId } from "./canvas-projection";

export function useCanvasLayout({
  nodes,
  edges,
  clusters,
  elkNodeThreshold,
}: {
  nodes: readonly CanvasNode[];
  edges: readonly CanvasEdge[];
  clusters: readonly CanvasClusterGroup[];
  elkNodeThreshold: number;
}) {
  const [elkResult, setElkResult] = useState<{
    key: string;
    positions: Map<string, { x: number; y: number }>;
    edgePoints: Map<string, LayoutPoint[]>;
  } | null>(null);
  const requestSeqRef = useRef(0);

  const resetLayout = useCallback(() => {
    requestSeqRef.current += 1;
    setElkResult(null);
  }, []);

  const layoutSubgraph = useMemo(() => {
    if (nodes.length === 0) {
      return {
        nodes: [] as ElkInputNode[],
        edges: [] as CanvasEdge[],
      };
    }
    const clusterDims = nodeDimensionsFor({
      node_type: "cluster" as unknown as CanvasNode["node_type"],
    });
    const combinedNodes: ElkInputNode[] = [
      ...nodes,
      ...clusters.map((cluster) => ({
        id: cluster.id,
        node_type: "cluster" as const,
        width: clusterDims.width,
        height: clusterDims.height,
      })),
    ];
    const combinedEdges: CanvasEdge[] = [
      ...edges,
      ...clusters.map((cluster) => ({
        id: clusterEdgeId(cluster.id),
        from_node_id: cluster.parentId,
        to_node_id: cluster.id,
        edge_type: cluster.edgeType,
      })),
    ];
    return {
      nodes: combinedNodes,
      edges: layoutConstraintEdges(combinedEdges, combinedNodes),
    };
  }, [clusters, edges, nodes]);

  const layoutKey = useMemo(() => {
    if (layoutSubgraph.nodes.length === 0) return "";
    const nids = layoutSubgraph.nodes.map((n) => n.id).sort().join(",");
    const eids = layoutSubgraph.edges.map((edge) => edge.id).sort().join(",");
    return `${nids}|${eids}`;
  }, [layoutSubgraph]);

  // elkjs：在单例 Web Worker 中对当前展示子图（含语义聚合簇）重算最优分层布局。
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    if (layoutSubgraph.nodes.length === 0 || layoutSubgraph.nodes.length > elkNodeThreshold) {
      setElkResult(null);
      return;
    }
    // 保留上一份 ELK 坐标直到新布局算完再原子切换，避免增量变化时闪回固定列
    let alive = true;
    const { nodes: layoutN, edges: layoutE } = layoutSubgraph;
    elkLayout(layoutN, layoutE)
      .then((m) => {
        if (alive && requestSeqRef.current === seq) {
          setElkResult({ key: layoutKey, positions: m.positions, edgePoints: m.edgePoints });
        }
      })
      .catch(() => {
        if (alive && requestSeqRef.current === seq) {
          setElkResult({ key: layoutKey, positions: new Map(), edgePoints: new Map() });
        }
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅 layoutKey 驱动
  }, [layoutKey, elkNodeThreshold]);

  const fallbackPos = useMemo(
    () =>
      layoutSubgraph.nodes.length > 0
        ? layoutNodes(layoutSubgraph.nodes, layoutSubgraph.edges)
        : null,
    [layoutSubgraph],
  );
  const elkPos = elkResult?.key === layoutKey
    ? elkResult.positions
    : elkResult && elkResult.positions.size > 0
      ? elkResult.positions
      : null;
  const elkEdgePoints = elkResult?.key === layoutKey ? elkResult.edgePoints : null;
  const layoutReady = layoutSubgraph.nodes.length > 0 && (
    layoutSubgraph.nodes.length > elkNodeThreshold || elkResult?.key === layoutKey
  );

  return {
    layoutSubgraph,
    layoutKey,
    fallbackPos,
    elkPos,
    elkEdgePoints,
    layoutReady,
    resetLayout,
  };
}
