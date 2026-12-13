import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Panel,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./canvas-motion.css";
import type { CanvasData, CanvasNode, FindingTrace } from "./api";
import { deriveCanvasBroadcasts, visibleBroadcastOverlayEdges } from "./canvas-broadcasts";
import {
  buildOutgoing,
  capRenderedIds,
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
} from "./graph-depth";
import { canvasEdgeTypes, ORTHOGONAL_EDGE_TYPE } from "./orthogonal-edge";
import { JobDetailPanel } from "./JobDetailPanel";
import { nodeTypes } from "./nodes";
import { isActiveHumanMessageTarget, messagesForCanvasNode } from "./human-messages";
import { Sidebar } from "./Sidebar";
import {
  FULL_GRAPH_MIN_ZOOM,
  resolveViewportGeneration,
} from "./canvas-viewport";
import {
  CANVAS_FILTER_DESKTOP_MQ,
  countHiddenTopologyEdges,
  defaultCanvasFiltersOpen,
  hiddenEdgeHint,
  visibleTopologyEdges,
} from "./canvas-process-chrome";
import { CanvasLegend } from "./CanvasLegend";
import { findingTraceIds, traceDisplayIds, type TraceFocusMode } from "./finding-trace-focus";
import { shouldRenderCanvasOverlays } from "./task-workbench-layers";
import { filterCanvasNodeIds } from "./canvas/canvas-filter";
import { useCanvasHighlight } from "./canvas/canvas-highlight";
import { CanvasNodeActionsProvider } from "./canvas/canvas-node-context";
import { toFlow } from "./canvas/canvas-projection";
import { CanvasFilterPanel } from "./canvas/CanvasFilterPanel";
import { CanvasLedgerStack } from "./canvas/CanvasLedgerStack";
import { CanvasMiniMap } from "./canvas/CanvasMiniMap";
import { CanvasViewportController } from "./canvas/CanvasViewportController";
import { useCanvasExportImage } from "./canvas/useCanvasExportImage";
import { useCanvasLayout } from "./canvas/useCanvasLayout";
import {
  CANVAS_BROADCAST_POLL_MS,
  CANVAS_DELTA_POLL_MS,
  CANVAS_MESSAGE_POLL_MS,
  useCanvasSync,
} from "./canvas/useCanvasSync";

/** 边类型只控制线型/流速；颜色始终取源节点最终展示色。 */
export { EDGE_STYLE } from "./edge-style";
export { CANVAS_BROADCAST_POLL_MS, CANVAS_DELTA_POLL_MS, CANVAS_MESSAGE_POLL_MS };

/** ELK 已迁入单例 Web Worker，避免主线程卡顿，支持更高节点阈值后才回退动态列布局。 */
export const ELK_NODE_THRESHOLD = 600;

export function CanvasView({
  canvasId,
  active = true,
  onData,
  trace,
  focusNodeId,
  findingIdByNodeId,
  onOpenFact,
  onTraceFinding,
  onExitTrace,
  onSendHumanMessage,
  humanMessagePanelCollapsed = true,
  onToggleHumanMessagePanel,
}: {
  canvasId: string;
  /** 非过程画布 Tab 时停渲染 Job/节点抽屉，避免盖住列表（#219）。 */
  active?: boolean;
  onData?: (data: CanvasData) => void;
  trace?: FindingTrace | null;
  focusNodeId?: string | null;
  findingIdByNodeId?: ReadonlyMap<string, string>;
  onOpenFact?: (factId: string) => void;
  onTraceFinding?: (findingId: string) => void;
  onExitTrace?: () => void;
  onSendHumanMessage?: (node: CanvasNode) => void;
  humanMessagePanelCollapsed?: boolean;
  onToggleHumanMessagePanel?: () => void;
}) {
  const [localMessagePanelCollapsed, setLocalMessagePanelCollapsed] = useState(true);
  const messagePanelCollapsed = onToggleHumanMessagePanel ? humanMessagePanelCollapsed : localMessagePanelCollapsed;
  const toggleMessagePanel = onToggleHumanMessagePanel ?? (() => setLocalMessagePanelCollapsed((open) => !open));
  const [kindFilter, setKindFilter] = useState<string[]>([]);
  const [severityFilter, setSeverityFilter] = useState<string[]>([]);
  const [roleFilter, setRoleFilter] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [showContext, setShowContext] = useState(true);
  const [filtersOpen, setFiltersOpen] = useState(() =>
    defaultCanvasFiltersOpen(typeof window === "undefined" ? null : window.matchMedia(CANVAS_FILTER_DESKTOP_MQ)),
  );
  const [broadcastLedgerOpen, setBroadcastLedgerOpen] = useState(false);
  const [traceMode, setTraceMode] = useState<TraceFocusMode>("hide");
  /** 全局深度上限；默认前 3 层。展开全部深度 = graphMax；回到默认 = 3 并清空手动覆盖 */
  const [maxDepth, setMaxDepth] = useState(DEFAULT_MAX_DEPTH);
  /** Default depth is still too broad for shallow graphs; reveal a stable batch at a time. */
  const [visibleNodeBudget, setVisibleNodeBudget] = useState(DEFAULT_VISIBLE_NODE_BUDGET);
  const [fullProjectionRequested, setFullProjectionRequested] = useState(false);
  /** 用户强制展开（覆盖默认 depth 折叠） */
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  /** 用户强制收起（覆盖默认 depth 展开） */
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  /** 父节点在默认 12 个后继之上再揭开的数量 */
  const [childExtra, setChildExtra] = useState<Map<string, number>>(() => new Map());
  const canvasRootRef = useRef<HTMLDivElement>(null);
  const resetLayoutRef = useRef<() => void>(() => {});
  const resetHighlightRef = useRef<() => void>(() => {});

  const resetProjectionState = useCallback(() => {
    resetHighlightRef.current();
    resetLayoutRef.current();
    setMaxDepth(DEFAULT_MAX_DEPTH);
    setVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET);
    setFullProjectionRequested(false);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
  }, []);

  const {
    data,
    selected,
    setSelected,
    clearSelected,
    hydrateAndSelectNode,
    error,
    broadcastPage,
    broadcastError,
    messagePage,
    messageError,
  } = useCanvasSync({
    canvasId,
    active,
    focusNodeId,
    onData,
    onResetCanvas: resetProjectionState,
  });

  useEffect(() => {
    if (!active) {
      clearSelected();
      canvasRootRef.current?.classList.remove("is-viewport-moving");
    }
  }, [active, clearSelected]);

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

  const expandAll = useCallback(() => {
    setMaxDepth(graphMaxDepth);
    setVisibleNodeBudget(MAX_RENDERED_NODES);
    setFullProjectionRequested(true);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
  }, [graphMaxDepth]);

  /** 隐藏深层：回到默认前 3 层，并清掉所有手动展开/收起 */
  const collapseToDefault = useCallback(() => {
    setMaxDepth(DEFAULT_MAX_DEPTH);
    setVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET);
    setFullProjectionRequested(false);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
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

  const filterActive = Boolean(
    kindFilter.length || severityFilter.length || roleFilter.length || statusFilter.length || query.trim(),
  );

  const expandedPriorityIds = useMemo(
    () =>
      expandedIds.size > 0
        ? collectExpandedPriorityIds(expandedIds, outgoing, (id) => childLimitFor(id, childExtra))
        : undefined,
    [childExtra, expandedIds, outgoing],
  );

  /**
   * 最终展示集合 = 深度门控 ∩ 属性筛选（可含一跳上下文）。
   * 未筛选时再按每父节点 12 条分层加载；筛选在完整深度可达集上匹配。
   */
  const { displayIds: baseDisplayIds, matchedCount, renderTruncated } = useMemo(() => {
    if (!data) return { displayIds: new Set<string>(), matchedCount: 0, renderTruncated: 0 };

    if (!filterActive) {
      const effectiveBudget = fullProjectionRequested
        ? MAX_RENDERED_NODES
        : effectiveVisibleNodeBudget(
            visibleNodeBudget,
            expandedIds,
            layeredVisible,
            depths,
            effectiveMaxDepth,
            outgoing,
            childExtra,
          );
      const capped = capRenderedIds(
        layeredVisible,
        data.nodes,
        depths,
        effectiveBudget,
        expandedPriorityIds,
      );
      return { displayIds: capped.ids, matchedCount: layeredVisible.size, renderTruncated: capped.truncated };
    }

    return filterCanvasNodeIds({
      data,
      depthReachable,
      depths,
      kindFilter,
      severityFilter,
      roleFilter,
      statusFilter,
      query,
      showContext,
    });
  }, [
    childExtra,
    data,
    depthReachable,
    depths,
    effectiveMaxDepth,
    expandedIds,
    expandedPriorityIds,
    filterActive,
    fullProjectionRequested,
    kindFilter,
    layeredVisible,
    outgoing,
    query,
    roleFilter,
    severityFilter,
    showContext,
    statusFilter,
    visibleNodeBudget,
  ]);

  const traceIds = useMemo(() => findingTraceIds(trace, data), [data, trace]);
  const traceActive = Boolean(trace && traceIds.nodeIds.size > 0);
  const displayIds = useMemo(() => {
    const projected = traceActive ? traceDisplayIds(baseDisplayIds, traceIds.nodeIds, traceMode) : new Set(baseDisplayIds);
    if (focusNodeId && data?.nodes.some((node) => node.id === focusNodeId)) projected.add(focusNodeId);
    return projected;
  }, [baseDisplayIds, data?.nodes, focusNodeId, traceActive, traceIds.nodeIds, traceMode]);

  const topologyTrace = useMemo(
    () => ({ active: traceActive, mode: traceMode, edgeIds: traceIds.edgeIds }),
    [traceActive, traceIds.edgeIds, traceMode],
  );

  const visibleTopology = useMemo(() => {
    if (!data || displayIds.size === 0) return [] as CanvasData["edges"];
    return visibleTopologyEdges(data.edges, displayIds, topologyTrace);
  }, [data, displayIds, topologyTrace]);

  const {
    layoutSubgraph,
    fallbackPos,
    elkPos,
    elkEdgePoints,
    layoutReady,
    resetLayout,
  } = useCanvasLayout({
    data,
    displayIds,
    visibleTopology,
    elkNodeThreshold: ELK_NODE_THRESHOLD,
  });
  resetLayoutRef.current = resetLayout;

  const handlers = useMemo(
    () => ({ expandNode, collapseNode, revealMoreChildren }),
    [collapseNode, expandNode, revealMoreChildren],
  );

  const broadcastProjection = useMemo(
    () => deriveCanvasBroadcasts(broadcastPage?.items ?? [], data?.nodes ?? []),
    [broadcastPage?.items, data?.nodes],
  );
  const selectedBroadcastOverlayNodeId = broadcastProjection.overlayEdges.length > 0 ? selected?.id : undefined;
  const broadcasts = useMemo(
    () =>
      broadcastProjection.overlayEdges.length === 0
        ? broadcastProjection
        : {
            ...broadcastProjection,
            overlayEdges: visibleBroadcastOverlayEdges(broadcastProjection.overlayEdges, selectedBroadcastOverlayNodeId),
          },
    [broadcastProjection, selectedBroadcastOverlayNodeId],
  );

  // 只物化当前展示子图的 flow 节点，坐标来自最新布局；操作回调由稳定 Context 派发。
  const { visibleNodes, visibleEdges } = useMemo(() => {
    if (!data || displayIds.size === 0) return { visibleNodes: [] as Node[], visibleEdges: [] as Edge[] };
    const subset: CanvasData = {
      ...data,
      nodes: data.nodes.filter((n) => displayIds.has(n.id)),
      edges: visibleTopology,
    };
    const flow = toFlow(
      subset,
      elkPos,
      elkEdgePoints,
      fallbackPos,
      depths,
      effectiveMaxDepth,
      expandedIds,
      collapsedIds,
      outgoing,
      childExtra,
      null,
      traceActive ? traceIds.nodeIds : new Set<string>(),
      traceActive ? traceIds.edgeIds : new Set<string>(),
      traceMode,
      broadcasts,
      active && subset.nodes.length <= 80 && subset.edges.length <= 160,
      !filterActive,
    );
    return { visibleNodes: flow.nodes, visibleEdges: flow.edges };
  }, [
    active,
    broadcasts,
    childExtra,
    collapsedIds,
    data,
    depths,
    displayIds,
    effectiveMaxDepth,
    elkEdgePoints,
    elkPos,
    expandedIds,
    fallbackPos,
    filterActive,
    outgoing,
    traceActive,
    traceIds.edgeIds,
    traceIds.nodeIds,
    traceMode,
    visibleTopology,
  ]);

  const {
    resetHighlight,
    onNodeMouseEnter,
    onNodeMouseLeave,
    onFocusCapture,
    onBlurCapture,
  } = useCanvasHighlight({
    active,
    canvasRootRef,
    displayIds,
    visibleEdges,
    visibleNodes,
  });
  resetHighlightRef.current = resetHighlight;

  const onMoveStart = useCallback(() => {
    canvasRootRef.current?.classList.add("is-viewport-moving");
  }, []);

  const onMoveEnd = useCallback(() => {
    canvasRootRef.current?.classList.remove("is-viewport-moving");
  }, []);

  const { exportingImage, exportImageError, exportCanvasImage } = useCanvasExportImage({
    canvasId,
    canvasRootRef,
    visibleNodes,
  });

  const totalNodeCount = data?.nodes.length ?? 0;

  const roleOptions = useMemo(() => {
    if (!data) return [];
    return Array.from(
      new Set(
        data.nodes
          .map((n) => String(n.body_json?.role ?? (n.node_type === "job" ? n.body_json?.type ?? "" : "")))
          .filter(Boolean),
      ),
    ).sort();
  }, [data]);
  const statusOptions = useMemo(
    () => (data ? Array.from(new Set(data.nodes.map((n) => n.status ?? "").filter(Boolean))).sort() : []),
    [data],
  );

  const depthHiddenCount = useMemo(() => {
    if (!data) return 0;
    return data.nodes.length - depthReachable.size;
  }, [data, depthReachable]);
  const layeredHiddenCount = useMemo(() => {
    if (filterActive) return 0;
    return Math.max(0, depthReachable.size - layeredVisible.size);
  }, [depthReachable, filterActive, layeredVisible]);
  const canRevealMoreProjection = !filterActive && !fullProjectionRequested && renderTruncated > 0;
  const revealMoreProjection = useCallback(() => {
    setVisibleNodeBudget((current) => nextVisibleNodeBudget(current, layeredVisible.size));
  }, [layeredVisible.size]);

  const manualOverrideCount = expandedIds.size + collapsedIds.size;
  const isFullyOpen =
    fullProjectionRequested && effectiveMaxDepth >= graphMaxDepth && expandedIds.size === 0 && collapsedIds.size === 0;
  const isDefaultCollapsed =
    !fullProjectionRequested && visibleNodeBudget === DEFAULT_VISIBLE_NODE_BUDGET &&
    maxDepth === DEFAULT_MAX_DEPTH && expandedIds.size === 0 && collapsedIds.size === 0;

  const visibleFocusNodeId = focusNodeId && displayIds.has(focusNodeId) ? focusNodeId : null;
  const viewportGeneration = resolveViewportGeneration(
    canvasId,
    layoutReady,
    traceIds.nodeIds,
    traceActive,
    visibleFocusNodeId,
  );

  const onNodeClick = useCallback(
    (_: unknown, node: Node) => {
      const found = data?.nodes.find((n) => n.id === node.id) ?? null;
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
    },
    [clearSelected, data, hydrateAndSelectNode, onOpenFact, setSelected],
  );

  if (!data && error)
    return (
      <div className="flex h-full items-center justify-center">
        <div className="rounded-[10px] border border-red-900/60 bg-red-950/40 px-6 py-4 text-sm text-red-300">
          画布加载失败：{error}
        </div>
      </div>
    );
  if (!data)
    return (
      <div className="flex h-full items-center justify-center">
        <div className="flex items-center gap-3 text-sm text-zinc-500">
          <span className="deepsonar-live-dot inline-block size-2 rounded-full bg-acc-500" />
          正在连接调度器…
        </div>
      </div>
    );

  const hiddenEdgeCount = countHiddenTopologyEdges(data.edges.length, visibleTopology.length);
  const hiddenEdgesLabel = hiddenEdgeHint(hiddenEdgeCount);
  const depthSummary =
    [
      `深度 ≤${effectiveMaxDepth}`,
      depthHiddenCount > 0 ? `藏 ${depthHiddenCount}` : null,
      layeredHiddenCount > 0 ? `分层 ${layeredHiddenCount}` : null,
      renderTruncated > 0
        ? `${fullProjectionRequested || filterActive ? "上限截" : "批次藏"} ${renderTruncated}`
        : null,
    ].filter(Boolean).join(" · ");
  const manualOverrideHint =
    manualOverrideCount > 0 ? ` · 手调 ${manualOverrideCount}` : "";

  return (
    <div ref={canvasRootRef} className="canvas-view-root relative h-full w-full">
      {error && (
        <div className="absolute right-4 top-4 z-20 rounded-md border border-red-900/60 bg-red-950/80 px-3 py-2 font-mono text-[10px] text-red-300">
          同步失败：{error}
        </div>
      )}
      {exportImageError && (
        <div className="canvas-export-error" role="status">{exportImageError}</div>
      )}
      <CanvasLedgerStack
        nodes={data.nodes}
        broadcastPage={broadcastPage}
        broadcastError={broadcastError}
        broadcastLedgerOpen={broadcastLedgerOpen}
        onToggleBroadcastLedger={() => setBroadcastLedgerOpen((open) => !open)}
        messagePage={messagePage}
        messageError={messageError}
        messagePanelCollapsed={messagePanelCollapsed}
        onToggleMessagePanel={toggleMessagePanel}
        onSelectNode={setSelected}
      />
      <CanvasNodeActionsProvider actions={handlers}>
        <ReactFlow
          className={active && visibleNodes.length <= 80 ? "h-full w-full" : "h-full w-full is-static"}
          nodes={visibleNodes}
          edges={visibleEdges}
          onNodeMouseEnter={onNodeMouseEnter}
          onNodeMouseLeave={onNodeMouseLeave}
          onFocusCapture={onFocusCapture}
          onBlurCapture={onBlurCapture}
          onMoveStart={onMoveStart}
          onMoveEnd={onMoveEnd}
          nodeTypes={nodeTypes}
          edgeTypes={canvasEdgeTypes}
          defaultEdgeOptions={{ type: ORTHOGONAL_EDGE_TYPE }}
          onNodeClick={onNodeClick}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          minZoom={FULL_GRAPH_MIN_ZOOM}
          maxZoom={2}
          proOptions={{ hideAttribution: false }}
        >
          <CanvasViewportController
            generation={viewportGeneration}
            nodes={visibleNodes}
            traceNodeIds={traceIds.nodeIds}
            traceActive={traceActive}
            focusNodeId={focusNodeId}
          />
          <Background variant={BackgroundVariant.Dots} gap={28} size={1.2} color="var(--deepsonar-canvas-grid-dot)" />
          <Controls showInteractive={false} position="bottom-right" />
          <CanvasMiniMap nodes={visibleNodes} />
          <Panel position="top-left" className="canvas-chrome-panel pointer-events-none">
            <CanvasFilterPanel
              traceActive={traceActive}
              traceNodeCount={traceIds.nodeIds.size}
              traceEdgeCount={traceIds.edgeIds.size}
              traceMode={traceMode}
              onChangeTraceMode={setTraceMode}
              onExitTrace={onExitTrace}
              filtersOpen={filtersOpen}
              onSetFiltersOpen={setFiltersOpen}
              filterActive={filterActive}
              matchedCount={matchedCount}
              visibleNodeCount={visibleNodes.length}
              totalNodeCount={totalNodeCount}
              depthHiddenCount={depthHiddenCount}
              layeredHiddenCount={layeredHiddenCount}
              renderTruncated={renderTruncated}
              fullProjectionRequested={fullProjectionRequested}
              manualOverrideCount={manualOverrideCount}
              expandedCount={expandedIds.size}
              collapsedCount={collapsedIds.size}
              manualOverrideHint={manualOverrideHint}
              hiddenEdgesLabel={hiddenEdgesLabel}
              elkSkipped={layoutSubgraph.nodes.length > ELK_NODE_THRESHOLD}
              depthSummary={depthSummary}
              maxDepth={maxDepth}
              graphMaxDepth={graphMaxDepth}
              onChangeMaxDepth={setMaxDepth}
              onBlurMaxDepth={() => {
                // 失焦兜底：非法/空 → 默认 3；超出图深 → 夹到图深
                setMaxDepth((d) => {
                  if (!Number.isFinite(d) || d < 1) return DEFAULT_MAX_DEPTH;
                  return Math.max(1, Math.min(graphMaxDepth, Math.trunc(d)));
                });
              }}
              isFullyOpen={isFullyOpen}
              isDefaultCollapsed={isDefaultCollapsed}
              onExpandAll={expandAll}
              onCollapseToDefault={collapseToDefault}
              canRevealMoreProjection={canRevealMoreProjection}
              onRevealMoreProjection={revealMoreProjection}
              kindFilter={kindFilter}
              onChangeKindFilter={setKindFilter}
              severityFilter={severityFilter}
              onChangeSeverityFilter={setSeverityFilter}
              roleFilter={roleFilter}
              roleOptions={roleOptions}
              onChangeRoleFilter={setRoleFilter}
              statusFilter={statusFilter}
              statusOptions={statusOptions}
              onChangeStatusFilter={setStatusFilter}
              query={query}
              onChangeQuery={setQuery}
              showContext={showContext}
              onChangeShowContext={setShowContext}
              onClearFilters={() => {
                setKindFilter([]);
                setSeverityFilter([]);
                setRoleFilter([]);
                setStatusFilter([]);
                setQuery("");
              }}
              exportingImage={exportingImage}
              onExportImage={() => void exportCanvasImage()}
            />
          </Panel>
          <Panel position="bottom-left" className="canvas-legend-panel pointer-events-none">
            <div className="pointer-events-auto">
              <CanvasLegend />
            </div>
          </Panel>
        </ReactFlow>
      </CanvasNodeActionsProvider>
      {/*
        节点详情分流：
        - fact/finding/root/note/human/report：优先看节点 body（description/summary 等）
        - intent/job（含 hub、verify）：与「运行」页同一套 Job 过程详情
      */}
      {shouldRenderCanvasOverlays(active) && selected &&
        (selected.job_id && ["intent", "job"].includes(selected.node_type) ? (
          <JobDetailPanel
            jobId={selected.job_id}
            onClose={clearSelected}
            messages={(messagePage?.items ?? []).filter((message) => message.target_job_id === selected.job_id)}
            onSendMessage={onSendHumanMessage ? () => onSendHumanMessage(selected) : undefined}
          />
        ) : (
          <Sidebar
            canvasId={canvasId}
            node={selected}
            projectId={data?.canvas?.project_id}
            onClose={clearSelected}
            onTraceFinding={
              selected.node_type === "finding" && findingIdByNodeId?.get(selected.id) && onTraceFinding
                ? () => onTraceFinding(findingIdByNodeId.get(selected.id) as string)
                : undefined
            }
            messages={messagesForCanvasNode(messagePage?.items ?? [], selected.id)}
            onSendMessage={
              onSendHumanMessage && (selected.node_type === "human" || isActiveHumanMessageTarget(selected))
                ? () => onSendHumanMessage(selected)
                : undefined
            }
            broadcastItems={broadcasts.sourceItems.get(selected.id) ?? []}
          />
        ))}
    </div>
  );
}
