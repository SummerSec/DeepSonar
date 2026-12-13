import { useCallback, useEffect, useRef, type FocusEvent, type RefObject } from "react";
import type { Edge, Node } from "@xyflow/react";

export type HighlightNeighborhood = {
  nodeId: string;
  adjacentNodeIds: Set<string>;
  relatedEdgeIds: Set<string>;
};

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

export type CanvasHighlightController = {
  apply: (
    container: HTMLElement | null,
    highlightId: string | null,
    edges: ReadonlyArray<Pick<Edge, "id" | "source" | "target">>,
  ) => void;
  clear: () => void;
};

/**
 * 仅对主节点与一跳邻居/关联边切换 DOM class，配合 `.has-canvas-highlight` CSS
 * 淡化其余元素；鼠标划过画布时零 React state 变更、零数组克隆、零全图重渲染。
 */
export function createCanvasHighlightController(): CanvasHighlightController {
  let activeFlowEl: HTMLElement | null = null;
  const touchedNodes: HTMLElement[] = [];
  const touchedEdges: Element[] = [];

  const clear = () => {
    if (activeFlowEl) {
      activeFlowEl.classList.remove("has-canvas-highlight");
      activeFlowEl = null;
    }
    for (const el of touchedNodes) {
      el.classList.remove("is-highlighted", "is-adjacent");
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
  ) => {
    clear();
    if (!container || !highlightId) return;
    const flowEl = container.classList.contains("react-flow")
      ? container
      : container.querySelector<HTMLElement>(".react-flow");
    if (!flowEl) return;

    const neighborhood = computeHighlightNeighborhood(highlightId, edges);
    if (!neighborhood) return;

    const primaryNode = flowEl.querySelector<HTMLElement>(
      `.react-flow__node[data-id="${escapeAttrValue(neighborhood.nodeId)}"]`,
    );
    if (!primaryNode) return;

    flowEl.classList.add("has-canvas-highlight");
    activeFlowEl = flowEl;

    primaryNode.classList.add("is-highlighted");
    touchedNodes.push(primaryNode);

    for (const adjId of neighborhood.adjacentNodeIds) {
      const nodeEl = flowEl.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${escapeAttrValue(adjId)}"]`,
      );
      if (nodeEl) {
        nodeEl.classList.add("is-adjacent");
        touchedNodes.push(nodeEl);
      }
    }

    for (const edgeId of neighborhood.relatedEdgeIds) {
      const edgeEl = flowEl.querySelector(
        `.react-flow__edge[data-id="${escapeAttrValue(edgeId)}"]`,
      );
      if (edgeEl) {
        edgeEl.classList.add("is-related");
        touchedEdges.push(edgeEl);
      }
    }
  };

  return { apply, clear };
}

export function useCanvasHighlight({
  active,
  canvasRootRef,
  displayIds,
  visibleEdges,
  visibleNodes,
}: {
  active: boolean;
  canvasRootRef: RefObject<HTMLDivElement | null>;
  displayIds: ReadonlySet<string>;
  visibleEdges: Edge[];
  visibleNodes: Node[];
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

  const syncDom = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (!activeRef.current) {
      controller.clear();
      return;
    }
    const targetId = hoveredIdRef.current ?? focusedIdRef.current;
    if (!targetId || !displayIdsRef.current.has(targetId)) {
      controller.clear();
      return;
    }
    controller.apply(canvasRootRef.current, targetId, visibleEdgesRef.current);
  }, [canvasRootRef]);

  useEffect(() => {
    syncDom();
  }, [active, displayIds, syncDom, visibleEdges, visibleNodes]);

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.clear();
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
