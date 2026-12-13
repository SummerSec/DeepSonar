import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasData, CanvasNode } from "../api";
import {
  elkLayout,
  layoutConstraintEdges,
  layoutNodes,
  type LayoutPoint,
} from "../layout";

export function useCanvasLayout({
  data,
  displayIds,
  visibleTopology,
  elkNodeThreshold,
}: {
  data: CanvasData | null;
  displayIds: ReadonlySet<string>;
  visibleTopology: CanvasData["edges"];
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

  const primaryLayoutEdges = useMemo(
    () => layoutConstraintEdges(visibleTopology, data?.nodes ?? []),
    [data?.nodes, visibleTopology],
  );

  const layoutKey = useMemo(() => {
    if (!data || displayIds.size === 0) return "";
    const nids = [...displayIds].sort().join(",");
    const eids = primaryLayoutEdges.map((edge) => edge.id).sort().join(",");
    return `${nids}|${eids}`;
  }, [data, displayIds, primaryLayoutEdges]);

  const layoutSubgraph = useMemo(() => {
    if (!data || !layoutKey) return { nodes: [] as CanvasNode[], edges: [] as CanvasData["edges"] };
    return {
      nodes: data.nodes.filter((n) => displayIds.has(n.id)),
      edges: primaryLayoutEdges,
    };
  }, [data, displayIds, layoutKey, primaryLayoutEdges]);

  // elkjs：在单例 Web Worker 中对当前展示子图重算最优分层布局。超过阈值跳过 ELK，用列布局兜底，
  // 不再使用服务端默认 (0,0) 叠在一起。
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
    fallbackPos,
    elkPos,
    elkEdgePoints,
    layoutReady,
    resetLayout,
  };
}
