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
import { capRenderedIds } from "./graph-depth";
import { canvasEdgeTypes, ORTHOGONAL_EDGE_TYPE } from "./orthogonal-edge";
import { JobDetailPanel } from "./JobDetailPanel";
import { nodeTypes } from "./nodes";
import { isActiveHumanMessageTarget, messagesForCanvasNode } from "./human-messages";
import { Sidebar } from "./Sidebar";
import { FULL_GRAPH_MIN_ZOOM, resolveViewportGeneration } from "./canvas-viewport";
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
import { buildClusterProjection } from "./canvas/canvas-clusters";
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
import { useCanvasProjectionState } from "./canvas/useCanvasProjectionState";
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
  const canvasRootRef = useRef<HTMLDivElement>(null);
  const resetLayoutRef = useRef<() => void>(() => {});
  const resetHighlightRef = useRef<() => void>(() => {});
  const resetProjectionRef = useRef<() => void>(() => {});

  const resetProjectionState = useCallback(() => {
    resetHighlightRef.current();
    resetLayoutRef.current();
    resetProjectionRef.current();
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

  const projection = useCanvasProjectionState(data);
  resetProjectionRef.current = projection.resetProjection;

  const filterActive = Boolean(
    kindFilter.length || severityFilter.length || roleFilter.length || statusFilter.length || query.trim(),
  );

  /**
   * 最终展示集合 = 深度门控 ∩ 属性筛选（可含一跳上下文）。
   * 未筛选时再按每父节点 12 条分层加载；筛选在完整深度可达集上匹配。
   */
  const { displayIds: baseDisplayIds, matchedCount, renderTruncated } = useMemo(() => {
    if (!data) return { displayIds: new Set<string>(), matchedCount: 0, renderTruncated: 0 };

    if (!filterActive) {
      const capped = capRenderedIds(
        projection.layeredVisible,
        data.nodes,
        projection.depths,
        projection.effectiveVisibleBudget,
        projection.expandedPriorityIds,
      );
      return { displayIds: capped.ids, matchedCount: projection.layeredVisible.size, renderTruncated: capped.truncated };
    }

    return filterCanvasNodeIds({
      data,
      depthReachable: projection.depthReachable,
      depths: projection.depths,
      kindFilter,
      severityFilter,
      roleFilter,
      statusFilter,
      query,
      showContext,
    });
  }, [
    data,
    filterActive,
    kindFilter,
    projection.depthReachable,
    projection.depths,
    projection.effectiveVisibleBudget,
    projection.expandedPriorityIds,
    projection.layeredVisible,
    query,
    roleFilter,
    severityFilter,
    showContext,
    statusFilter,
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

  const rawVisibleNodes = useMemo(
    () => (data && displayIds.size > 0 ? data.nodes.filter((n) => displayIds.has(n.id)) : []),
    [data, displayIds],
  );

  const clusterPinnedIds = useMemo(() => {
    const pinned = new Set<string>(traceIds.nodeIds);
    if (focusNodeId) pinned.add(focusNodeId);
    if (selected?.id) pinned.add(selected.id);
    return pinned;
  }, [focusNodeId, selected?.id, traceIds.nodeIds]);

  const clusterProjection = useMemo(
    () =>
      buildClusterProjection({
        nodes: rawVisibleNodes,
        edges: visibleTopology,
        graphNodes: data?.nodes ?? [],
        graphEdges: data?.edges ?? [],
        graphComplete: Boolean(data),
        enabled: !filterActive && !(traceActive && traceMode === "hide") && !projection.fullProjectionRequested,
        expandedClusterIds: projection.expandedClusterIds,
        pinnedIds: clusterPinnedIds,
      }),
    [
      clusterPinnedIds,
      data,
      filterActive,
      projection.expandedClusterIds,
      projection.fullProjectionRequested,
      rawVisibleNodes,
      traceActive,
      traceMode,
      visibleTopology,
    ],
  );

  const expandAllClusters = useCallback(() => {
    projection.expandClusterIds(clusterProjection.clusters.map((cluster) => cluster.id));
  }, [clusterProjection.clusters, projection]);

  const {
    layoutSubgraph,
    fallbackPos,
    elkPos,
    elkEdgePoints,
    layoutReady,
    resetLayout,
  } = useCanvasLayout({
    nodes: clusterProjection.nodes,
    edges: clusterProjection.edges,
    clusters: clusterProjection.clusters,
    elkNodeThreshold: ELK_NODE_THRESHOLD,
  });
  resetLayoutRef.current = resetLayout;

  const handlers = useMemo(
    () => ({
      expandNode: projection.expandNode,
      collapseNode: projection.collapseNode,
      revealMoreChildren: projection.revealMoreChildren,
      expandCluster: projection.expandCluster,
    }),
    [projection.collapseNode, projection.expandCluster, projection.expandNode, projection.revealMoreChildren],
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

  // 只物化当前展示子图的 flow 节点（含语义聚合簇），坐标来自最新布局；操作回调由稳定 Context 派发。
  const { visibleNodes, visibleEdges } = useMemo(() => {
    if (!data || displayIds.size === 0) return { visibleNodes: [] as Node[], visibleEdges: [] as Edge[] };
    const subset: CanvasData = {
      ...data,
      nodes: clusterProjection.nodes,
      edges: clusterProjection.edges,
    };
    const flow = toFlow(
      subset,
      elkPos,
      elkEdgePoints,
      fallbackPos,
      projection.depths,
      projection.effectiveMaxDepth,
      projection.expandedIds,
      projection.collapsedIds,
      projection.outgoing,
      projection.childExtra,
      null,
      traceActive ? traceIds.nodeIds : new Set<string>(),
      traceActive ? traceIds.edgeIds : new Set<string>(),
      traceMode,
      broadcasts,
      active && subset.nodes.length <= 80 && subset.edges.length <= 160,
      !filterActive,
      clusterProjection.clusters,
    );
    return { visibleNodes: flow.nodes, visibleEdges: flow.edges };
  }, [
    active,
    broadcasts,
    clusterProjection.clusters,
    clusterProjection.edges,
    clusterProjection.nodes,
    data,
    displayIds,
    elkEdgePoints,
    elkPos,
    fallbackPos,
    filterActive,
    projection.childExtra,
    projection.collapsedIds,
    projection.depths,
    projection.effectiveMaxDepth,
    projection.expandedIds,
    projection.outgoing,
    traceActive,
    traceIds.edgeIds,
    traceIds.nodeIds,
    traceMode,
  ]);

  const highlightVisibleIds = useMemo(
    () => new Set(visibleNodes.map((node) => node.id)),
    [visibleNodes],
  );

  const {
    resetHighlight,
    onNodeMouseEnter,
    onNodeMouseLeave,
    onFocusCapture,
    onBlurCapture,
  } = useCanvasHighlight({
    active,
    canvasRootRef,
    displayIds: highlightVisibleIds,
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
    return data.nodes.length - projection.depthReachable.size;
  }, [data, projection.depthReachable]);
  const layeredHiddenCount = useMemo(() => {
    if (filterActive) return 0;
    return Math.max(0, projection.depthReachable.size - projection.layeredVisible.size);
  }, [filterActive, projection.depthReachable, projection.layeredVisible]);
  const canRevealMoreProjection = !filterActive && !projection.fullProjectionRequested && renderTruncated > 0;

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
      if (node.type === "cluster") {
        projection.expandCluster(node.id);
        return;
      }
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
    [clearSelected, data, hydrateAndSelectNode, onOpenFact, projection, setSelected],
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
      `显示 ${visibleNodes.length} / ${totalNodeCount}`,
      clusterProjection.clusters.length > 0 ? `收拢 ${clusterProjection.clusters.length} 组` : null,
      depthHiddenCount > 0 ? `未展开 ${depthHiddenCount}` : null,
      renderTruncated > 0 ? `可继续加载 ${renderTruncated}` : null,
    ].filter(Boolean).join(" · ");
  const manualOverrideHint =
    projection.manualOverrideCount > 0 ? ` · 手调 ${projection.manualOverrideCount}` : "";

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
              clusterCount={clusterProjection.clusters.length}
              clusteredNodeCount={clusterProjection.clusteredNodeCount}
              onExpandAllClusters={expandAllClusters}
              fullProjectionRequested={projection.fullProjectionRequested}
              manualOverrideCount={projection.manualOverrideCount}
              expandedCount={projection.expandedIds.size}
              collapsedCount={projection.collapsedIds.size}
              manualOverrideHint={manualOverrideHint}
              hiddenEdgesLabel={hiddenEdgesLabel}
              elkSkipped={layoutSubgraph.nodes.length > ELK_NODE_THRESHOLD}
              depthSummary={depthSummary}
              maxDepth={projection.maxDepth}
              graphMaxDepth={projection.graphMaxDepth}
              onChangeMaxDepth={projection.setMaxDepth}
              onBlurMaxDepth={projection.blurMaxDepth}
              isFullyOpen={projection.isFullyOpen}
              isDefaultCollapsed={projection.isDefaultCollapsed}
              onExpandAll={projection.expandAll}
              onCollapseToDefault={projection.collapseToDefault}
              canRevealMoreProjection={canRevealMoreProjection}
              onRevealMoreProjection={projection.revealMoreProjection}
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
