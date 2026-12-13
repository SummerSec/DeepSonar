import { useCallback, useEffect, useRef, type FocusEvent, type RefObject } from "react";
import type { Edge, Node } from "@xyflow/react";
import { computeCausalLineage } from "./canvas-navigation";

export type HighlightNeighborhood = {
  nodeId: string;
  adjacentNodeIds: Set<string>;
  relatedEdgeIds: Set<string>;
};

export type HighlightMode = "neighbors" | "lineage";

export function computeHighlightNeighborhood(
  highlightId: string | null | undefined,
  edges: ReadonlyArray<Pick<Edge, "id" | "source" | "target">>,
): HighlightNeighborhood | null {
  if (!highlightId) return null;
  const adjacentNodeIds = new Set<string>();
  const relatedEdgeIds = new Set<string>();
  for (const edge of edges) {
    if (edge.source === highlightId) {
      relatedEdgeIds.add(edge.id);
      if (edge.target !== highlightId) adjacentNodeIds.add(edge.target);
    } else if (edge.target === highlightId) {
      relatedEdgeIds.add(edge.id);
      if (edge.source !== highlightId) adjacentNodeIds.add(edge.source);
    }
  }
  return { nodeId: highlightId, adjacentNodeIds, relatedEdgeIds };
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function resolveFlowEl(container: HTMLElement | null): HTMLElement | null {
  if (!container) return null;
  return container.classList.contains("react-flow")
    ? container
    : container.querySelector<HTMLElement>(".react-flow");
}

export type CanvasHighlightController = {
  apply: (
    container: HTMLElement | null,
    highlightId: string | null,
    edges: ReadonlyArray<Pick<Edge, "id" | "source" | "target">>,
    options?: { mode?: HighlightMode },
  ) => void;
  clear: () => void;
  applySearch: (
    container: HTMLElement | null,
    matchedIds: ReadonlySet<string>,
    activeMatchId: string | null,
    active: boolean,
  ) => void;
  clearSearch: () => void;
};

/**
 * 仅对目标节点、关联邻居/因果链、搜索命中项切换 DOM class，配合 CSS
 * 淡化其余元素；悬停、选中链路、定位搜索时均零数组克隆、零全图重渲染。
 */
export function createCanvasHighlightController(): CanvasHighlightController {
  let activeFlowEl: HTMLElement | null = null;
  const touchedNodes: HTMLElement[] = [];
  const touchedEdges: Element[] = [];
  let searchFlowEl: HTMLElement | null = null;
  const touchedSearchNodes: HTMLElement[] = [];

  const clear = () => {
    if (activeFlowEl) {
      activeFlowEl.classList.remove("has-canvas-highlight");
      activeFlowEl = null;
    }
    for (const el of touchedNodes) {
      el.classList.remove("is-highlighted", "is-adjacent", "is-lineage");
    }
    touchedNodes.length = 0;
    for (const el of touchedEdges) {
      el.classList.remove("is-related");
    }
    touchedEdges.length = 0;
  };

  const apply = (
    container: HTMLElement | null,
    highlightId: string | null,
    edges: ReadonlyArray<Pick<Edge, "id" | "source" | "target">>,
    options?: { mode?: HighlightMode },
  ) => {
    clear();
    if (!highlightId) return;
    const flowEl = resolveFlowEl(container);
    if (!flowEl) return;

    const mode: HighlightMode = options?.mode ?? "neighbors";
    const primaryNode = flowEl.querySelector<HTMLElement>(
      `.react-flow__node[data-id="${escapeAttrValue(highlightId)}"]`,
    );
    if (!primaryNode) return;

    let companionNodeIds: Set<string>;
    let relatedEdgeIds: Set<string>;
    let companionClass: "is-adjacent" | "is-lineage";

    if (mode === "lineage") {
      const lineage = computeCausalLineage(highlightId, edges);
      if (!lineage) return;
      companionNodeIds = new Set([...lineage.ancestorNodeIds, ...lineage.descendantNodeIds]);
      relatedEdgeIds = lineage.chainEdgeIds;
      companionClass = "is-lineage";
    } else {
      const neighborhood = computeHighlightNeighborhood(highlightId, edges);
      if (!neighborhood) return;
      companionNodeIds = neighborhood.adjacentNodeIds;
      relatedEdgeIds = neighborhood.relatedEdgeIds;
      companionClass = "is-adjacent";
    }

    flowEl.classList.add("has-canvas-highlight");
    activeFlowEl = flowEl;

    primaryNode.classList.add("is-highlighted");
    touchedNodes.push(primaryNode);

    for (const companionId of companionNodeIds) {
      const nodeEl = flowEl.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${escapeAttrValue(companionId)}"]`,
      );
      if (nodeEl) {
        nodeEl.classList.add(companionClass);
        touchedNodes.push(nodeEl);
      }
    }

    for (const edgeId of relatedEdgeIds) {
      const edgeEl = flowEl.querySelector(
        `.react-flow__edge[data-id="${escapeAttrValue(edgeId)}"]`,
      );
      if (edgeEl) {
        edgeEl.classList.add("is-related");
        touchedEdges.push(edgeEl);
      }
    }
  };

  const clearSearch = () => {
    if (searchFlowEl) {
      searchFlowEl.classList.remove("has-search-locate");
      searchFlowEl = null;
    }
    for (const el of touchedSearchNodes) {
      el.classList.remove("is-search-match", "is-search-current");
    }
    touchedSearchNodes.length = 0;
  };

  const applySearch = (
    container: HTMLElement | null,
    matchedIds: ReadonlySet<string>,
    activeMatchId: string | null,
    active: boolean,
  ) => {
    clearSearch();
    if (!active) return;
    const flowEl = resolveFlowEl(container);
    if (!flowEl) return;

    flowEl.classList.add("has-search-locate");
    searchFlowEl = flowEl;

    for (const matchId of matchedIds) {
      const nodeEl = flowEl.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${escapeAttrValue(matchId)}"]`,
      );
      if (nodeEl) {
        nodeEl.classList.add("is-search-match");
        if (activeMatchId === matchId) nodeEl.classList.add("is-search-current");
        touchedSearchNodes.push(nodeEl);
      }
    }
    if (activeMatchId && !matchedIds.has(activeMatchId)) {
      const activeEl = flowEl.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${escapeAttrValue(activeMatchId)}"]`,
      );
      if (activeEl) {
        activeEl.classList.add("is-search-match", "is-search-current");
        touchedSearchNodes.push(activeEl);
      }
    }
  };

  return { apply, clear, applySearch, clearSearch };
}

export function useCanvasHighlight({
  active,
  canvasRootRef,
  displayIds,
  visibleEdges,
  visibleNodes,
  lineageNodeId,
  searchLocateActive = false,
  searchMatchIds,
  activeSearchMatchId = null,
}: {
  active: boolean;
  canvasRootRef: RefObject<HTMLDivElement | null>;
  displayIds: ReadonlySet<string>;
  visibleEdges: Edge[];
  visibleNodes: Node[];
  /** 选中或键盘聚焦节点时高亮整条因果链；悬停其他节点时临时切回一跳预览。 */
  lineageNodeId?: string | null;
  searchLocateActive?: boolean;
  searchMatchIds?: ReadonlySet<string>;
  activeSearchMatchId?: string | null;
}) {
  const hoveredIdRef = useRef<string | null>(null);
  const focusedIdRef = useRef<string | null>(null);
  const controllerRef = useRef<CanvasHighlightController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createCanvasHighlightController();
  }
  const visibleEdgesRef = useRef(visibleEdges);
  visibleEdgesRef.current = visibleEdges;
  const displayIdsRef = useRef(displayIds);
  displayIdsRef.current = displayIds;
  const activeRef = useRef(active);
  activeRef.current = active;
  const lineageNodeIdRef = useRef(lineageNodeId ?? null);
  lineageNodeIdRef.current = lineageNodeId ?? null;

  const syncDom = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (!activeRef.current) {
      controller.clear();
      return;
    }
    const hoverTarget = hoveredIdRef.current ?? focusedIdRef.current;
    if (hoverTarget && displayIdsRef.current.has(hoverTarget)) {
      controller.apply(canvasRootRef.current, hoverTarget, visibleEdgesRef.current, { mode: "neighbors" });
      return;
    }
    const lineageTarget = lineageNodeIdRef.current;
    if (lineageTarget && displayIdsRef.current.has(lineageTarget)) {
      controller.apply(canvasRootRef.current, lineageTarget, visibleEdgesRef.current, { mode: "lineage" });
      return;
    }
    controller.clear();
  }, [canvasRootRef]);

  useEffect(() => {
    syncDom();
  }, [active, displayIds, lineageNodeId, syncDom, visibleEdges, visibleNodes]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (!active || !searchLocateActive) {
      controller.clearSearch();
      return;
    }
    controller.applySearch(
      canvasRootRef.current,
      searchMatchIds ?? new Set<string>(),
      activeSearchMatchId,
      true,
    );
  }, [active, activeSearchMatchId, canvasRootRef, searchLocateActive, searchMatchIds, visibleNodes]);

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.clear();
      controller?.clearSearch();
    };
  }, []);

  const resetHighlight = useCallback(() => {
    hoveredIdRef.current = null;
    focusedIdRef.current = null;
    controllerRef.current?.clear();
  }, []);

  const onNodeMouseEnter = useCallback((_: unknown, node: Node) => {
    hoveredIdRef.current = node.id;
    syncDom();
  }, [syncDom]);

  const onNodeMouseLeave = useCallback(() => {
    hoveredIdRef.current = null;
    syncDom();
  }, [syncDom]);

  const onFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    focusedIdRef.current = event.target.closest<HTMLElement>(".react-flow__node")?.dataset.id ?? null;
    syncDom();
  }, [syncDom]);

  const onBlurCapture = useCallback(() => {
    focusedIdRef.current = null;
    syncDom();
  }, [syncDom]);

  return {
    resetHighlight,
    onNodeMouseEnter,
    onNodeMouseLeave,
    onFocusCapture,
    onBlurCapture,
  };
}
