import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CanvasData } from "../api";
import {
  buildOutgoing,
  childLimitFor,
  CHILD_REVEAL_STEP,
  collectExpandedPriorityIds,
  computeNodeDepths,
  computeVisibleIds,
  DEFAULT_MAX_DEPTH,
  DEFAULT_VISIBLE_NODE_BUDGET,
  effectiveVisibleNodeBudget,
  MAX_RENDERED_NODES,
  maxDepthOf,
  nextVisibleNodeBudget,
} from "../graph-depth";

export function useCanvasProjectionState(data: CanvasData | null) {
  const [maxDepth, setMaxDepth] = useState(DEFAULT_MAX_DEPTH);
  const [visibleNodeBudget, setVisibleNodeBudget] = useState(DEFAULT_VISIBLE_NODE_BUDGET);
  const [fullProjectionRequested, setFullProjectionRequested] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [childExtra, setChildExtra] = useState<Map<string, number>>(() => new Map());
  const [expandedClusterIds, setExpandedClusterIds] = useState<Set<string>>(() => new Set());

  const resetProjection = useCallback(() => {
    setMaxDepth(DEFAULT_MAX_DEPTH);
    setVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET);
    setFullProjectionRequested(false);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
    setExpandedClusterIds(new Set());
  }, []);

  // 节点消失时清理手动覆盖，避免悬空 id 堆积
  useEffect(() => {
    if (!data) return;
    const alive = new Set(data.nodes.map((n) => n.id));
    const prune = (prev: Set<string>) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (alive.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    };
    setExpandedIds(prune);
    setCollapsedIds(prune);
    setChildExtra((prev) => {
      let changed = false;
      const next = new Map<string, number>();
      for (const [id, extra] of prev) {
        if (alive.has(id)) next.set(id, extra);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [data]);

  const outgoing = useMemo(
    () => (data ? buildOutgoing(data.edges, data.nodes) : new Map<string, string[]>()),
    [data],
  );
  const depths = useMemo(
    () => (data ? computeNodeDepths(data.nodes, data.edges, outgoing) : new Map<string, number>()),
    [data, outgoing],
  );
  const graphMaxDepth = useMemo(() => maxDepthOf(depths), [depths]);
  const effectiveMaxDepth = Math.min(maxDepth, graphMaxDepth);

  const depthsRef = useRef(depths);
  depthsRef.current = depths;
  const effectiveMaxDepthRef = useRef(effectiveMaxDepth);
  effectiveMaxDepthRef.current = effectiveMaxDepth;

  const expandNode = useCallback((id: string) => {
    const depth = depthsRef.current.get(id) ?? 1;
    setCollapsedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    if (depth >= effectiveMaxDepthRef.current) {
      setExpandedIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }
  }, []);

  const collapseNode = useCallback((id: string) => {
    const depth = depthsRef.current.get(id) ?? 1;
    setExpandedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setChildExtra((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
    if (depth < effectiveMaxDepthRef.current) {
      setCollapsedIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }
  }, []);

  const revealMoreChildren = useCallback((id: string) => {
    setChildExtra((prev) => {
      const next = new Map(prev);
      next.set(id, (prev.get(id) ?? 0) + CHILD_REVEAL_STEP);
      return next;
    });
    setCollapsedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setExpandedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const expandCluster = useCallback((clusterId: string) => {
    setExpandedClusterIds((prev) => {
      if (prev.has(clusterId)) return prev;
      const next = new Set(prev);
      next.add(clusterId);
      return next;
    });
  }, []);

  const expandClusterIds = useCallback((clusterIds: readonly string[]) => {
    setExpandedClusterIds((prev) => {
      const next = new Set(prev);
      for (const id of clusterIds) next.add(id);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    setMaxDepth(graphMaxDepth);
    setVisibleNodeBudget(MAX_RENDERED_NODES);
    setFullProjectionRequested(true);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
    setExpandedClusterIds(new Set());
  }, [graphMaxDepth]);

  const collapseToDefault = useCallback(() => {
    setMaxDepth(DEFAULT_MAX_DEPTH);
    setVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET);
    setFullProjectionRequested(false);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
    setExpandedClusterIds(new Set());
  }, []);

  const depthReachable = useMemo(() => {
    if (!data) return new Set<string>();
    return computeVisibleIds(
      data.nodes,
      data.edges,
      depths,
      effectiveMaxDepth,
      expandedIds,
      collapsedIds,
      undefined,
      outgoing,
    );
  }, [collapsedIds, data, depths, effectiveMaxDepth, expandedIds, outgoing]);

  const layeredVisible = useMemo(() => {
    if (!data) return new Set<string>();
    if (fullProjectionRequested) return depthReachable;
    return computeVisibleIds(
      data.nodes,
      data.edges,
      depths,
      effectiveMaxDepth,
      expandedIds,
      collapsedIds,
      (id) => childLimitFor(id, childExtra),
      outgoing,
    );
  }, [childExtra, collapsedIds, data, depthReachable, depths, effectiveMaxDepth, expandedIds, fullProjectionRequested, outgoing]);

  const expandedPriorityIds = useMemo(
    () =>
      expandedIds.size > 0
        ? collectExpandedPriorityIds(expandedIds, outgoing, (id) => childLimitFor(id, childExtra))
        : undefined,
    [childExtra, expandedIds, outgoing],
  );

  const effectiveVisibleBudget = useMemo(
    () =>
      fullProjectionRequested
        ? MAX_RENDERED_NODES
        : effectiveVisibleNodeBudget(
            visibleNodeBudget,
            expandedIds,
            layeredVisible,
            depths,
            effectiveMaxDepth,
            outgoing,
            childExtra,
          ),
    [childExtra, depths, effectiveMaxDepth, expandedIds, fullProjectionRequested, layeredVisible, outgoing, visibleNodeBudget],
  );

  const revealMoreProjection = useCallback(() => {
    setVisibleNodeBudget((current) => nextVisibleNodeBudget(current, layeredVisible.size));
  }, [layeredVisible.size]);

  const blurMaxDepth = useCallback(() => {
    setMaxDepth((d) => {
      if (!Number.isFinite(d) || d < 1) return DEFAULT_MAX_DEPTH;
      return Math.max(1, Math.min(graphMaxDepth, Math.trunc(d)));
    });
  }, [graphMaxDepth]);

  const manualOverrideCount = expandedIds.size + collapsedIds.size;
  const isFullyOpen =
    fullProjectionRequested && effectiveMaxDepth >= graphMaxDepth && expandedIds.size === 0 && collapsedIds.size === 0;
  const isDefaultCollapsed =
    !fullProjectionRequested && visibleNodeBudget === DEFAULT_VISIBLE_NODE_BUDGET &&
    maxDepth === DEFAULT_MAX_DEPTH && expandedIds.size === 0 && collapsedIds.size === 0 && expandedClusterIds.size === 0;

  return {
    maxDepth,
    setMaxDepth,
    blurMaxDepth,
    visibleNodeBudget,
    effectiveVisibleBudget,
    fullProjectionRequested,
    expandedIds,
    collapsedIds,
    childExtra,
    expandedClusterIds,
    outgoing,
    depths,
    graphMaxDepth,
    effectiveMaxDepth,
    depthReachable,
    layeredVisible,
    expandedPriorityIds,
    manualOverrideCount,
    isFullyOpen,
    isDefaultCollapsed,
    resetProjection,
    expandNode,
    collapseNode,
    revealMoreChildren,
    expandCluster,
    expandClusterIds,
    expandAll,
    collapseToDefault,
    revealMoreProjection,
  };
}
