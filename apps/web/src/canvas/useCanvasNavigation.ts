import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Edge, Node } from "@xyflow/react";
import type { CanvasData, CanvasNode } from "../api";
import type { CanvasClusterGroup } from "./canvas-clusters";
import {
  collectAttentionTargets,
  computeCausalBreadcrumb,
  readCanvasInteractionMode,
  resolveDoubleClickAction,
  resolveLocateVisualMatches,
  writeCanvasInteractionMode,
  type CanvasInteractionMode,
} from "./canvas-navigation";
import type { AnchorViewportRequest, FlyToNodeRequest } from "./CanvasViewportController";
import { useCanvasKeyboardNav } from "./useCanvasKeyboardNav";

export function focusCanvasNodeElement(
  canvasRoot: HTMLElement | null | undefined,
  nodeId: string,
): boolean {
  if (!canvasRoot) return false;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(nodeId)
    : nodeId.replace(/["\\]/g, "\\$&");
  const target = canvasRoot.querySelector<HTMLElement>(`.react-flow__node[data-id="${escaped}"]`);
  if (!target) return false;
  if (target.tabIndex < 0) target.tabIndex = 0;
  target.focus({ preventScroll: true });
  return true;
}

export function useCanvasNavigation({
  active,
  canvasRootRef,
  data,
  visibleNodes,
  visibleEdges,
  rawVisibleNodeIds,
  clusters,
  layoutKey,
  outgoing,
  collapsedIds,
  selected,
  setSelected,
  clearSelected,
  hydrateAndSelectNode,
  onOpenFact,
  filtersOpen,
  setFiltersOpen,
  filterActive,
  locateFilterActive,
  matchedIds,
  onClearFilters,
  searchInputRef,
  onExpandNode,
  onCollapseNode,
  onRevealMoreChildren,
  onExpandCluster,
  onPinJumpNodeIds,
  onResetHighlight,
}: {
  active: boolean;
  canvasRootRef?: RefObject<HTMLDivElement | null>;
  data: CanvasData | null;
  visibleNodes: readonly Node[];
  visibleEdges: readonly Edge[];
  rawVisibleNodeIds: ReadonlySet<string>;
  clusters: readonly CanvasClusterGroup[];
  layoutKey: string;
  outgoing: ReadonlyMap<string, readonly string[]>;
  collapsedIds: ReadonlySet<string>;
  selected: CanvasNode | null;
  setSelected: (node: CanvasNode | null) => void;
  clearSelected: () => void;
  hydrateAndSelectNode: (node: CanvasNode, openDetail: boolean) => void;
  onOpenFact?: (factId: string) => void;
  filtersOpen: boolean;
  setFiltersOpen: (open: boolean) => void;
  filterActive: boolean;
  locateFilterActive: boolean;
  matchedIds: readonly string[];
  onClearFilters: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onExpandNode: (id: string) => void;
  onCollapseNode: (id: string) => void;
  onRevealMoreChildren: (id: string) => void;
  onExpandCluster: (clusterId: string) => void;
  onPinJumpNodeIds: (ids: readonly string[]) => void;
  onResetHighlight: () => void;
}) {
  const [interactionMode, setInteractionMode] = useState<CanvasInteractionMode>(() => readCanvasInteractionMode());
  const [navFocusId, setNavFocusId] = useState<string | null>(null);
  const [anchorRequest, setAnchorRequest] = useState<AnchorViewportRequest | null>(null);
  const [flyToRequest, setFlyToRequest] = useState<FlyToNodeRequest | null>(null);
  const [fitAllRequestSeq, setFitAllRequestSeq] = useState(0);
  const [locateIndex, setLocateIndex] = useState(0);

  const anchorSeqRef = useRef(0);
  const flyToSeqRef = useRef(0);
  const runningCursorRef = useRef(-1);
  const humanCursorRef = useRef(-1);
  const locateSteppedRef = useRef(false);

  const visibleNodesRef = useRef(visibleNodes);
  visibleNodesRef.current = visibleNodes;
  const rawVisibleNodeIdsRef = useRef(rawVisibleNodeIds);
  rawVisibleNodeIdsRef.current = rawVisibleNodeIds;
  const clustersRef = useRef(clusters);
  clustersRef.current = clusters;
  const layoutKeyRef = useRef(layoutKey);
  layoutKeyRef.current = layoutKey;
  const outgoingRef = useRef(outgoing);
  outgoingRef.current = outgoing;
  const collapsedIdsRef = useRef(collapsedIds);
  collapsedIdsRef.current = collapsedIds;
  const dataRef = useRef(data);
  dataRef.current = data;

  const matchedKey = matchedIds.join("|");
  useEffect(() => {
    setLocateIndex(0);
    locateSteppedRef.current = false;
  }, [matchedKey, locateFilterActive]);

  const resetNavigation = useCallback(() => {
    setNavFocusId(null);
    setAnchorRequest(null);
    setFlyToRequest(null);
    setLocateIndex(0);
    runningCursorRef.current = -1;
    humanCursorRef.current = -1;
    locateSteppedRef.current = false;
  }, []);

  const toggleInteractionMode = useCallback(() => {
    setInteractionMode((prev) => {
      const next: CanvasInteractionMode = prev === "trackpad" ? "mouse" : "trackpad";
      writeCanvasInteractionMode(next);
      return next;
    });
  }, []);

  const requestFlyTo = useCallback((nodeId: string) => {
    flyToSeqRef.current += 1;
    setFlyToRequest({ nodeId, seq: flyToSeqRef.current });
  }, []);

  const requestFitAll = useCallback(() => {
    setFitAllRequestSeq((seq) => seq + 1);
  }, []);

  const captureAnchor = useCallback((nodeId: string) => {
    const found = visibleNodesRef.current.find((n) => n.id === nodeId);
    if (!found) return;
    anchorSeqRef.current += 1;
    setAnchorRequest({
      nodeId,
      oldPos: { x: found.position.x, y: found.position.y },
      fromLayoutKey: layoutKeyRef.current,
      seq: anchorSeqRef.current,
    });
  }, []);

  const anchoredExpandNode = useCallback((id: string) => {
    captureAnchor(id);
    onExpandNode(id);
  }, [captureAnchor, onExpandNode]);

  const anchoredCollapseNode = useCallback((id: string) => {
    captureAnchor(id);
    onCollapseNode(id);
  }, [captureAnchor, onCollapseNode]);

  const anchoredRevealMoreChildren = useCallback((id: string) => {
    captureAnchor(id);
    onRevealMoreChildren(id);
  }, [captureAnchor, onRevealMoreChildren]);

  const anchoredExpandCluster = useCallback((clusterId: string) => {
    const cluster = clustersRef.current.find((c) => c.id === clusterId);
    if (cluster) captureAnchor(cluster.parentId);
    onExpandCluster(clusterId);
  }, [captureAnchor, onExpandCluster]);

  const anchoredHandlers = useMemo(
    () => ({
      expandNode: anchoredExpandNode,
      collapseNode: anchoredCollapseNode,
      revealMoreChildren: anchoredRevealMoreChildren,
      expandCluster: anchoredExpandCluster,
    }),
    [anchoredCollapseNode, anchoredExpandCluster, anchoredExpandNode, anchoredRevealMoreChildren],
  );

  const visibleNodeIdSet = useMemo(
    () => new Set(visibleNodes.map((n) => n.id)),
    [visibleNodes],
  );

  const locateVisual = useMemo(
    () =>
      locateFilterActive
        ? resolveLocateVisualMatches(matchedIds, visibleNodeIdSet, clusters)
        : { visualMatchIds: new Set<string>(), memberToCluster: new Map<string, string>() },
    [clusters, locateFilterActive, matchedIds, visibleNodeIdSet],
  );

  const safeLocateIndex = matchedIds.length > 0 ? Math.min(locateIndex, matchedIds.length - 1) : 0;
  const activeLocateNodeId = locateFilterActive && matchedIds.length > 0
    ? matchedIds[safeLocateIndex] ?? null
    : null;
  const activeVisualSearchMatchId = useMemo(() => {
    if (!activeLocateNodeId) return null;
    if (visibleNodeIdSet.has(activeLocateNodeId)) return activeLocateNodeId;
    return locateVisual.memberToCluster.get(activeLocateNodeId) ?? null;
  }, [activeLocateNodeId, locateVisual.memberToCluster, visibleNodeIdSet]);

  const revealAndFlyToNode = useCallback((targetId: string) => {
    if (visibleNodesRef.current.some((n) => n.id === targetId)) {
      requestFlyTo(targetId);
      return;
    }
    const containingCluster = clustersRef.current.find((c) => c.memberIds.includes(targetId));
    if (containingCluster) {
      onExpandCluster(containingCluster.id);
      requestFlyTo(targetId);
      return;
    }
    const currentData = dataRef.current;
    if (currentData) {
      const trail = computeCausalBreadcrumb(targetId, currentData.nodes, currentData.edges);
      const idsToPin = trail.length > 0 ? trail.map((item) => item.id) : [targetId];
      onPinJumpNodeIds(idsToPin);
      requestFlyTo(targetId);
    }
  }, [onExpandCluster, onPinJumpNodeIds, requestFlyTo]);

  const stepLocateMatch = useCallback((delta: 1 | -1) => {
    if (!locateFilterActive || matchedIds.length === 0) return;
    let nextIndex: number;
    if (!locateSteppedRef.current && delta === 1) {
      locateSteppedRef.current = true;
      nextIndex = safeLocateIndex;
    } else {
      locateSteppedRef.current = true;
      nextIndex = (safeLocateIndex + delta + matchedIds.length) % matchedIds.length;
    }
    setLocateIndex(nextIndex);
    const targetId = matchedIds[nextIndex];
    if (targetId) revealAndFlyToNode(targetId);
  }, [locateFilterActive, matchedIds, revealAndFlyToNode, safeLocateIndex]);

  const attentionTargets = useMemo(
    () => (data ? collectAttentionTargets(data.nodes) : { runningIds: [], humanIds: [] }),
    [data],
  );

  const openCanvasNode = useCallback((nodeId: string, alsoFly = false) => {
    const cluster = clustersRef.current.find((c) => c.id === nodeId);
    if (cluster) {
      anchoredExpandCluster(cluster.id);
      return;
    }
    const found = dataRef.current?.nodes.find((n) => n.id === nodeId) ?? null;
    setNavFocusId(nodeId);
    if (alsoFly) revealAndFlyToNode(nodeId);
    if (found?.node_type === "fact" && onOpenFact) {
      clearSelected();
      onOpenFact(found.id);
      return;
    }
    if (!found) {
      setSelected(null);
      return;
    }
    hydrateAndSelectNode(found, true);
  }, [anchoredExpandCluster, clearSelected, hydrateAndSelectNode, onOpenFact, revealAndFlyToNode, setSelected]);

  const jumpNextRunning = useCallback(() => {
    const ids = attentionTargets.runningIds;
    if (ids.length === 0) return;
    runningCursorRef.current = (runningCursorRef.current + 1) % ids.length;
    const targetId = ids[runningCursorRef.current]!;
    setNavFocusId(targetId);
    revealAndFlyToNode(targetId);
  }, [attentionTargets.runningIds, revealAndFlyToNode]);

  const jumpNextHuman = useCallback(() => {
    const ids = attentionTargets.humanIds;
    if (ids.length === 0) return;
    humanCursorRef.current = (humanCursorRef.current + 1) % ids.length;
    const targetId = ids[humanCursorRef.current]!;
    setNavFocusId(targetId);
    revealAndFlyToNode(targetId);
  }, [attentionTargets.humanIds, revealAndFlyToNode]);

  const onNodeClick = useCallback((_: unknown, node: Node) => {
    openCanvasNode(node.id, false);
  }, [openCanvasNode]);

  const toggleExpandOrOpen = useCallback((nodeId: string, openOnLeaf: boolean) => {
    const cluster = clustersRef.current.find((c) => c.id === nodeId);
    if (cluster) {
      anchoredExpandCluster(cluster.id);
      return;
    }
    const action = resolveDoubleClickAction(
      nodeId,
      outgoingRef.current,
      rawVisibleNodeIdsRef.current,
      collapsedIdsRef.current,
    );
    if (action === "expand") {
      anchoredExpandNode(nodeId);
      return;
    }
    if (action === "collapse") {
      anchoredCollapseNode(nodeId);
      return;
    }
    if (openOnLeaf) {
      openCanvasNode(nodeId, true);
    }
  }, [anchoredCollapseNode, anchoredExpandCluster, anchoredExpandNode, openCanvasNode]);

  const onNodeDoubleClick = useCallback((_: unknown, node: Node) => {
    setNavFocusId(node.id);
    toggleExpandOrOpen(node.id, true);
  }, [toggleExpandOrOpen]);

  const onPaneClick = useCallback(() => {
    clearSelected();
    setNavFocusId(null);
    onResetHighlight();
    canvasRootRef?.current?.focus({ preventScroll: true });
  }, [canvasRootRef, clearSelected, onResetHighlight]);

  const onClickBreadcrumb = useCallback((nodeId: string) => {
    openCanvasNode(nodeId, true);
  }, [openCanvasNode]);

  const activeFocusNodeId = navFocusId ?? selected?.id ?? null;

  const breadcrumb = useMemo(() => {
    if (!data || !activeFocusNodeId) return [];
    return computeCausalBreadcrumb(activeFocusNodeId, data.nodes, data.edges);
  }, [activeFocusNodeId, data]);

  const onEscape = useCallback(() => {
    if (filtersOpen) {
      setFiltersOpen(false);
      return;
    }
    if (selected) {
      clearSelected();
      return;
    }
    if (filterActive) {
      onClearFilters();
      return;
    }
    if (navFocusId) {
      setNavFocusId(null);
      onResetHighlight();
    }
  }, [clearSelected, filterActive, filtersOpen, navFocusId, onClearFilters, onResetHighlight, selected, setFiltersOpen]);

  const onFocusSearch = useCallback(() => {
    setFiltersOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [searchInputRef, setFiltersOpen]);

  const onCenterCurrent = useCallback(() => {
    if (activeFocusNodeId) {
      revealAndFlyToNode(activeFocusNodeId);
    } else {
      requestFitAll();
    }
  }, [activeFocusNodeId, requestFitAll, revealAndFlyToNode]);

  const onNavigateNode = useCallback((targetId: string) => {
    setNavFocusId(targetId);
    requestFlyTo(targetId);
    // 同步实际键盘与辅助技术 DOM 焦点至目标节点，离开原节点子控件 (#1601 / #1609)。
    if (!focusCanvasNodeElement(canvasRootRef?.current, targetId) && typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        focusCanvasNodeElement(canvasRootRef?.current, targetId);
      });
    }
  }, [canvasRootRef, requestFlyTo]);

  useCanvasKeyboardNav({
    active,
    canvasRootRef,
    currentNodeId: activeFocusNodeId,
    visibleNodes,
    visibleEdges,
    onNavigateNode,
    onToggleExpandNode: (id) => toggleExpandOrOpen(id, false),
    onOpenNode: (id) => openCanvasNode(id, false),
    onFitAll: requestFitAll,
    onCenterCurrent,
    onFocusSearch,
    onEscape,
  });

  return {
    interactionMode,
    toggleInteractionMode,
    anchorRequest,
    flyToRequest,
    fitAllRequestSeq,
    anchoredHandlers,
    lineageNodeId: locateFilterActive ? null : activeFocusNodeId,
    visualSearchMatchIds: locateVisual.visualMatchIds,
    activeVisualSearchMatchId,
    locateIndex: safeLocateIndex,
    stepLocateMatch,
    attentionTargets,
    jumpNextRunning,
    jumpNextHuman,
    breadcrumb,
    onNodeClick,
    onNodeDoubleClick,
    onPaneClick,
    onClickBreadcrumb,
    resetNavigation,
  };
}
