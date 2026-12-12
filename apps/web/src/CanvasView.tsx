import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Broadcast, ChatCircleIcon, CaretDown, CaretUp, DownloadSimple, Eye, EyeSlash, Funnel, TreeStructure, X } from "@phosphor-icons/react";
import {
  Background,
  BackgroundVariant,
  Controls,
  getNodesBounds,
  getViewportForBounds,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  useReactFlow,
  useStore,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./canvas-motion.css";
import { toPng } from "html-to-image";
import { api, type CanvasBroadcastPage, type CanvasData, type CanvasHumanMessagePage, type CanvasNode, type FindingTrace } from "./api";
import { BROADCAST_STATUS_COLOR, broadcastStatusLabel, deriveCanvasBroadcasts, visibleBroadcastOverlayEdges, type CanvasBroadcastProjection } from "./canvas-broadcasts";
import {
  applyCanvasDelta,
  CANVAS_SKELETON_REFRESH_MS,
  mergeHydratedCanvasData,
  mergeHydratedNodeData,
  shouldApplyHydratedNode,
  shouldApplyCanvasDelta,
  shouldApplyCanvasSummary,
  syncSelectedNode,
} from "./canvas-sync";
import {
  buildOutgoing,
  capRenderedIds,
  childLimitFor,
  CHILD_REVEAL_STEP,
  computeNodeDepths,
  computeVisibleIds,
  countDirectChildren,
  DEFAULT_CHILD_LIMIT,
  DEFAULT_MAX_DEPTH,
  DEFAULT_VISIBLE_NODE_BUDGET,
  isEffectivelyExpanded,
  MAX_RENDERED_NODES,
  maxDepthOf,
  nextVisibleNodeBudget,
  remainingCappedChildren,
  VISIBLE_NODE_REVEAL_STEP,
} from "./graph-depth";
import {
  elkLayout,
  layoutConstraintEdges,
  layoutNodes,
  NODE_H,
  NODE_W,
  renderedEdgeRoutes,
  type LayoutPoint,
} from "./layout";
import { canvasEdgeTypes, ORTHOGONAL_EDGE_TYPE } from "./orthogonal-edge";
import { JobDetailPanel } from "./JobDetailPanel";
import { EDGE_STYLE } from "./edge-style";
import { nodeDisplayColor, nodeTypes, semanticNodeKind, SEMANTIC_STYLE, LIVE_STATUS } from "./nodes";
import { humanMessageStatusLabel, isActiveHumanMessageTarget, messagesForCanvasNode } from "./human-messages";
import { Sidebar } from "./Sidebar";
import { SearchableMultiSelect } from "./SearchableSelect";
import {
  consumeViewportFit,
  FULL_GRAPH_MIN_ZOOM,
  hasPositiveNodeBounds,
  isUsableFlowSize,
  resolveFitMinZoom,
  resolveViewportGeneration,
  resolveViewportNodeIds,
  shouldRecoverViewport,
} from "./canvas-viewport";
import { applyEdgeZoomBoostVar, boostedDashCss, boostedStrokeCss } from "./edge-visibility";
import {
  broadcastLedgerCountLabel,
  broadcastLedgerHeading,
  CANVAS_FILTER_DESKTOP_MQ,
  CANVAS_FILTER_TOGGLE_LABEL,
  countHiddenTopologyEdges,
  defaultCanvasFiltersOpen,
  hiddenEdgeHint,
  shouldMountBroadcastLedger,
  visibleTopologyEdges,
} from "./canvas-process-chrome";
import { CanvasLegend } from "./CanvasLegend";
import { findingTraceIds, traceDisplayIds, type TraceFocusMode } from "./finding-trace-focus";
import { shouldRenderCanvasOverlays } from "./task-workbench-layers";

/** 边类型只控制线型/流速；颜色始终取源节点最终展示色。 */
export { EDGE_STYLE } from "./edge-style";

/** Avoid a main-thread ELK layout spike on large topology snapshots. */
export const ELK_NODE_THRESHOLD = 200;
export const CANVAS_DELTA_POLL_MS = 3_000;
export const CANVAS_BROADCAST_POLL_MS = 3_000;
export const CANVAS_MESSAGE_POLL_MS = 3_000;

type ExpandHandlers = {
  expandNode: (id: string) => void;
  collapseNode: (id: string) => void;
  revealMoreChildren: (id: string) => void;
};

function CanvasViewportController({
  generation,
  nodes,
  traceNodeIds,
  traceActive,
  focusNodeId,
}: {
  generation: string;
  nodes: Node[];
  traceNodeIds: ReadonlySet<string>;
  traceActive: boolean;
  focusNodeId?: string | null;
}) {
  const reactFlow = useReactFlow();
  const flowWidth = useStore((state) => state.width);
  const flowHeight = useStore((state) => state.height);
  const flowZoom = useStore((state) => state.transform[2]);
  const flowPane = useStore((state) => state.domNode);
  const latestGenerationRef = useRef(generation);
  const fittedGenerationRef = useRef("");
  const flowSizeRef = useRef({ width: 0, height: 0 });
  const fitNodeIds = useMemo(
    () => resolveViewportNodeIds(
      nodes.map((node) => node.id),
      traceNodeIds,
      traceActive,
      focusNodeId,
    ),
    [focusNodeId, nodes, traceActive, traceNodeIds],
  );
  const sizeReady = isUsableFlowSize(flowWidth, flowHeight);

  useEffect(() => {
    latestGenerationRef.current = generation;
  }, [generation]);

  useLayoutEffect(() => {
    applyEdgeZoomBoostVar(flowPane, flowZoom);
  }, [flowPane, flowZoom]);

  useEffect(() => {
    const previous = flowSizeRef.current;
    if (shouldRecoverViewport(previous.width, previous.height, flowWidth, flowHeight)) {
      fittedGenerationRef.current = "";
    }
    flowSizeRef.current = { width: flowWidth, height: flowHeight };
    if (!generation || !sizeReady || fittedGenerationRef.current === generation || nodes.length === 0) return;
    const requestGeneration = generation;
    const requestNodeIds = fitNodeIds;
    const expected = new Map(nodes.map((node) => [node.id, node.position]));
    const largeGraph = nodes.length > 80;
    let frame = 0;
    let previousSignature = "";
    let stableFrames = 0;
    let attempts = 0;
    const fitWhenMeasured = () => {
      if (latestGenerationRef.current !== requestGeneration) return;
      const currentNodes = reactFlow.getNodes().filter((node) => expected.has(node.id));
      const completeGeneration = currentNodes.length === nodes.length;
      const signature = completeGeneration && !largeGraph
        ? currentNodes
          .map((node) => `${node.id}:${node.position.x},${node.position.y}:${node.width ?? 0}x${node.height ?? 0}`)
          .sort()
          .join("|")
        : completeGeneration ? `${currentNodes.length}` : "";
      stableFrames = signature && signature === previousSignature ? stableFrames + 1 : 0;
      previousSignature = signature;
      attempts += 1;
      const requestNodes = requestNodeIds?.length
        ? currentNodes.filter((node) => requestNodeIds.includes(node.id))
        : currentNodes;
      const fitTargets = requestNodes.length > 0 ? requestNodes : currentNodes;
      if (!completeGeneration || stableFrames < 1 || !hasPositiveNodeBounds(fitTargets)) {
        if (attempts < (largeGraph ? 24 : 120)) frame = window.requestAnimationFrame(fitWhenMeasured);
        return;
      }
      const decision = consumeViewportFit(fittedGenerationRef.current, generation, true);
      if (!decision.shouldFit) return;
      fittedGenerationRef.current = decision.fittedGeneration;
      // 为顶部筛选和右侧账本留出空间，不让初始节点藏在工具下方。
      const right = flowWidth >= 900 ? 180 : 0;
      const top = flowHeight >= 320 ? 64 : 0;
      const viewport = getViewportForBounds(
        getNodesBounds(fitTargets), flowWidth - right, flowHeight - top,
        resolveFitMinZoom(Boolean(requestNodeIds?.length)), requestNodeIds?.length ? 1.2 : 1.05,
        requestNodeIds?.length ? 0.7 : 0.1,
      );
      void reactFlow.setViewport({ ...viewport, y: viewport.y + top }, {
        duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 320,
      });
    };
    frame = window.requestAnimationFrame(fitWhenMeasured);
    return () => window.cancelAnimationFrame(frame);
  }, [fitNodeIds, flowHeight, flowWidth, generation, nodes, reactFlow, sizeReady]);

  return null;
}

function CanvasMiniMap({ nodes }: { nodes: Node[] }) {
  const reactFlow = useReactFlow();
  return (
    <MiniMap
      pannable
      zoomable
      ariaLabel="过程画布缩略图"
      nodeColor={(node) => {
        const canvasNode = (node.data as { canvas?: CanvasNode }).canvas;
        return canvasNode ? nodeDisplayColor(canvasNode) : "#2a2a31";
      }}
      nodeStrokeColor="#3f3f48"
      position="top-right"
      style={{ width: 140, height: 90 }}
      onClick={(_, position) => {
        if (nodes.length === 0) return;
        const zoom = reactFlow.getZoom();
        void reactFlow.setCenter(position.x, position.y, {
          duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
          zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : 1,
        });
      }}
    />
  );
}

function toFlow(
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
  const [data, setData] = useState<CanvasData | null>(null);
  const [selected, setSelected] = useState<CanvasNode | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [broadcastPage, setBroadcastPage] = useState<CanvasBroadcastPage | null>(null);
  const [broadcastError, setBroadcastError] = useState<string | null>(null);
  const [messagePage, setMessagePage] = useState<CanvasHumanMessagePage | null>(null);
  const [messageError, setMessageError] = useState<string | null>(null);
  const [localMessagePanelCollapsed, setLocalMessagePanelCollapsed] = useState(true);
  const messagePanelCollapsed = onToggleHumanMessagePanel ? humanMessagePanelCollapsed : localMessagePanelCollapsed;
  const toggleMessagePanel = onToggleHumanMessagePanel ?? (() => setLocalMessagePanelCollapsed((open) => !open));
  const [elkResult, setElkResult] = useState<{
    key: string;
    positions: Map<string, { x: number; y: number }>;
    edgePoints: Map<string, LayoutPoint[]>;
  } | null>(null);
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
  const [exportingImage, setExportingImage] = useState(false);
  const [exportImageError, setExportImageError] = useState<string | null>(null);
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
  const hydratedNodesRef = useRef(new Map<string, CanvasNode>());
  const nodeRequestRef = useRef(0);
  const revisionRef = useRef("0");
  const syncGenerationRef = useRef(0);
  const deltaInFlightRef = useRef<number | null>(null);
  const summaryInFlightRef = useRef<number | null>(null);
  const broadcastInFlightRef = useRef<number | null>(null);
  const messageInFlightRef = useRef<number | null>(null);
  const focusedNodeRef = useRef("");
  const canvasRootRef = useRef<HTMLDivElement>(null);
  const clearSelected = useCallback(() => {
    nodeRequestRef.current += 1;
    setSelected(null);
  }, []);

  useEffect(() => {
    if (!active) {
      clearSelected();
    }
  }, [active, clearSelected]);

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=\"true\"]")) return;
      clearSelected();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clearSelected, selected]);

  useEffect(() => {
    if (!focusNodeId || !data) return;
    const found = data.nodes.find((node) => node.id === focusNodeId);
    if (!found) return;
    const focusKey = `${canvasId}:${focusNodeId}`;
    if (focusedNodeRef.current === focusKey) return;
    focusedNodeRef.current = focusKey;
    setSelected(found);
    const requestId = ++nodeRequestRef.current;
    const requestGeneration = syncGenerationRef.current;
    const requestRevision = revisionRef.current;
    void api.canvasNode(canvasId, found.id).then((result) => {
      if (!shouldApplyHydratedNode(
        requestGeneration,
        syncGenerationRef.current,
        requestRevision,
        revisionRef.current,
        requestId,
        nodeRequestRef.current,
      )) return;
      const hydrated = mergeHydratedNodeData(found, result.node);
      hydratedNodesRef.current.set(found.id, hydrated);
      setSelected(hydrated);
    }).catch(() => {});
  }, [canvasId, data, focusNodeId]);

  useEffect(() => {
    if (!focusNodeId) {
      focusedNodeRef.current = "";
    }
  }, [focusNodeId]);

  // Load L0 once, then apply durable revision-bounded deltas.  A slow summary
  // refresh is retained only as a consistency fallback (for example after a
  // retention gap); normal active updates never retransmit the full body set.
  useEffect(() => {
    let alive = true;
    const generation = ++syncGenerationRef.current;
    // A canvas switch starts an independent request generation.  Allow the
    // new canvas to issue its initial request even if the old one is still in
    // flight; generation checks below discard the stale response.
    summaryInFlightRef.current = null;
    deltaInFlightRef.current = null;
    const loadSummary = async () => {
      if (summaryInFlightRef.current === generation) return;
      summaryInFlightRef.current = generation;
      try {
        const summary = await api.canvasSummary(canvasId);
        if (!alive || generation !== syncGenerationRef.current) return;
        const responseRevision = summary.revision ?? summary.watermark ?? "0";
        // A summary is allowed to initialize or advance state, never rewind a
        // revision already accepted from a faster delta response.
        if (!shouldApplyCanvasSummary(generation, syncGenerationRef.current, responseRevision, revisionRef.current)) return;
        const next = mergeHydratedCanvasData(summary, hydratedNodesRef.current);
        revisionRef.current = responseRevision;
        setData(next);
        setSelected((previous) => syncSelectedNode(next, previous, hydratedNodesRef.current));
        setError(null);
      } catch (e) {
        if (alive) setError(String(e));
      } finally {
        if (summaryInFlightRef.current === generation) summaryInFlightRef.current = null;
      }
    };
    const loadDelta = async () => {
      if (deltaInFlightRef.current === generation) return;
      deltaInFlightRef.current = generation;
      const since = revisionRef.current;
      try {
        const delta = await api.canvasDelta(canvasId, since);
        if (!alive || !shouldApplyCanvasDelta(
          generation,
          syncGenerationRef.current,
          since,
          revisionRef.current,
          delta.upper_revision,
        )) return;
        setData((before) => {
          if (!before) return before;
          const next = applyCanvasDelta(before, delta, hydratedNodesRef.current);
          revisionRef.current = delta.upper_revision;
          if (next !== before) {
            setSelected((previous) => syncSelectedNode(next, previous, hydratedNodesRef.current));
          }
          return next;
        });
        setError(null);
      } catch (e) {
        // A retained-window gap is explicit and recoverable: reload only the
        // bounded L0 summary, then continue from its current revision.
        const message = String(e);
        if (/CURSOR_GAP|DELTA_CHANGELOG_REQUIRED|-> 410/u.test(message)) {
          await loadSummary();
          return;
        }
        if (alive) setError(message);
      } finally {
        if (deltaInFlightRef.current === generation) deltaInFlightRef.current = null;
      }
    };
    setData(null);
    setHovered(null);
    setFocused(null);
    clearSelected();
    focusedNodeRef.current = "";
    setElkResult(null);
    setMaxDepth(DEFAULT_MAX_DEPTH);
    setVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET);
    setFullProjectionRequested(false);
    setExpandedIds(new Set());
    setCollapsedIds(new Set());
    setChildExtra(new Map());
    hydratedNodesRef.current.clear();
    revisionRef.current = "0";
    void loadSummary().then(() => {
      if (alive) void loadDelta();
    });
    const deltaTimer = setInterval(() => void loadDelta(), CANVAS_DELTA_POLL_MS);
    const summaryTimer = setInterval(() => void loadSummary(), CANVAS_SKELETON_REFRESH_MS);
    return () => {
      alive = false;
      syncGenerationRef.current += 1;
      clearInterval(deltaTimer);
      clearInterval(summaryTimer);
    };
  }, [canvasId, clearSelected, onData]);

  // 广播账本独立于 topology delta 轮询；失败不能污染或阻断画布同步。
  useEffect(() => {
    let alive = true;
    const generation = syncGenerationRef.current;
    broadcastInFlightRef.current = null;
    const loadBroadcasts = async () => {
      if (broadcastInFlightRef.current === generation) return;
      broadcastInFlightRef.current = generation;
      try {
        const next = await api.canvasBroadcasts(canvasId);
        if (!alive || generation !== syncGenerationRef.current) return;
        setBroadcastPage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        setBroadcastError(null);
      } catch (cause) {
        if (alive) setBroadcastError(String(cause));
      } finally {
        if (broadcastInFlightRef.current === generation) broadcastInFlightRef.current = null;
      }
    };
    setBroadcastPage(null);
    setBroadcastError(null);
    void loadBroadcasts();
    const timer = setInterval(() => void loadBroadcasts(), CANVAS_BROADCAST_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [canvasId]);

  // 人工消息账本与 topology/broadcast 各自轮询；ACK 状态不得由节点文本推断。
  useEffect(() => {
    let alive = true;
    const generation = syncGenerationRef.current;
    messageInFlightRef.current = null;
    const loadMessages = async () => {
      if (messageInFlightRef.current === generation) return;
      messageInFlightRef.current = generation;
      try {
        const next = await api.canvasMessages(canvasId, 100);
        if (!alive || generation !== syncGenerationRef.current) return;
        setMessagePage((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        setMessageError(null);
      } catch (cause) {
        if (alive) setMessageError(String(cause));
      } finally {
        if (messageInFlightRef.current === generation) messageInFlightRef.current = null;
      }
    };
    setMessagePage(null);
    setMessageError(null);
    void loadMessages();
    const timer = setInterval(() => void loadMessages(), CANVAS_MESSAGE_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [canvasId]);

  useEffect(() => {
    if (data) onData?.(data);
  }, [data, onData]);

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

  const depths = useMemo(
    () => (data ? computeNodeDepths(data.nodes, data.edges) : new Map<string, number>()),
    [data],
  );
  const outgoing = useMemo(
    () => (data ? buildOutgoing(data.edges, data.nodes) : new Map<string, string[]>()),
    [data],
  );
  const graphMaxDepth = useMemo(() => maxDepthOf(depths), [depths]);
  const effectiveMaxDepth = Math.min(maxDepth, graphMaxDepth);

  const expandNode = useCallback((id: string) => {
    setExpandedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    setCollapsedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const collapseNode = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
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
    setVisibleNodeBudget((current) => Math.min(MAX_RENDERED_NODES, current + CHILD_REVEAL_STEP));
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
    );
  }, [collapsedIds, data, depths, effectiveMaxDepth, expandedIds]);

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
    );
  }, [childExtra, collapsedIds, data, depthReachable, depths, effectiveMaxDepth, expandedIds, fullProjectionRequested]);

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
        layeredVisible,
        data.nodes,
        depths,
        fullProjectionRequested ? MAX_RENDERED_NODES : visibleNodeBudget,
      );
      return { displayIds: capped.ids, matchedCount: layeredVisible.size, renderTruncated: capped.truncated };
    }

    const needle = query.trim().toLowerCase();
    const matched = new Set(
      data.nodes
        .filter((n) => {
          if (!depthReachable.has(n.id)) return false;
          const role = String(n.body_json?.role ?? (n.node_type === "job" ? n.body_json?.type ?? "" : ""));
          const severity = String(n.body_json?.severity ?? "");
          const searchable =
            `${n.title} ${n.node_type} ${role} ${severity} ${n.status ?? ""} ${JSON.stringify(n.body_json ?? {})}`.toLowerCase();
          return (
            (kindFilter.length === 0 || kindFilter.includes(semanticNodeKind(n))) &&
            (severityFilter.length === 0 || severityFilter.includes(severity)) &&
            (roleFilter.length === 0 || roleFilter.includes(role)) &&
            (statusFilter.length === 0 || statusFilter.includes(n.status ?? "")) &&
            (!needle || searchable.includes(needle))
          );
        })
        .map((n) => n.id),
    );

    const visible = new Set(matched);
    if (showContext) {
      for (const edge of data.edges) {
        if (matched.has(edge.from_node_id) || matched.has(edge.to_node_id)) {
          if (depthReachable.has(edge.from_node_id)) visible.add(edge.from_node_id);
          if (depthReachable.has(edge.to_node_id)) visible.add(edge.to_node_id);
        }
      }
      for (const root of data.nodes.filter((n) => n.node_type === "root")) {
        if (depthReachable.has(root.id)) visible.add(root.id);
      }
    }
    const capped = capRenderedIds(visible, data.nodes, depths, MAX_RENDERED_NODES);
    return { displayIds: capped.ids, matchedCount: matched.size, renderTruncated: capped.truncated };
  }, [
    childExtra,
    data,
    depthReachable,
    depths,
    filterActive,
    fullProjectionRequested,
    kindFilter,
    layeredVisible,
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

  // 布局签名：展示节点/边集合变化 → 重算（含筛选、深度、展开收起、图生长）
  const topologyTrace = useMemo(
    () => ({ active: traceActive, mode: traceMode, edgeIds: traceIds.edgeIds }),
    [traceActive, traceIds.edgeIds, traceMode],
  );

  const visibleTopology = useMemo(() => {
    if (!data || displayIds.size === 0) return [] as CanvasData["edges"];
    return visibleTopologyEdges(data.edges, displayIds, topologyTrace);
  }, [data, displayIds, topologyTrace]);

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

  // elkjs：对小型当前展示子图重算最优分层布局。超过阈值跳过 ELK，用列布局兜底，
  // 不再使用服务端默认 (0,0) 叠在一起。
  useEffect(() => {
    if (layoutSubgraph.nodes.length === 0 || layoutSubgraph.nodes.length > ELK_NODE_THRESHOLD) {
      setElkResult(null);
      return;
    }
    // 保留上一份 ELK 坐标直到新布局算完再原子切换，避免增量变化时闪回固定列
    let alive = true;
    const { nodes: layoutN, edges: layoutE } = layoutSubgraph;
    elkLayout(layoutN, layoutE)
      .then((m) => {
        if (alive) setElkResult({ key: layoutKey, positions: m.positions, edgePoints: m.edgePoints });
      })
      .catch(() => {
        if (alive) setElkResult({ key: layoutKey, positions: new Map(), edgePoints: new Map() });
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅 layoutKey 驱动
  }, [layoutKey]);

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

  // 只物化当前展示子图的 flow 节点，坐标来自最新布局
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
      handlers,
      traceActive ? traceIds.nodeIds : new Set<string>(),
      traceActive ? traceIds.edgeIds : new Set<string>(),
      traceMode,
      broadcasts,
      active && subset.nodes.length <= 80 && subset.edges.length <= 160,
      !filterActive,
    );
    return { visibleNodes: flow.nodes, visibleEdges: flow.edges };
  }, [
    collapsedIds,
    broadcasts,
    childExtra,
    data,
    depths,
    displayIds,
    effectiveMaxDepth,
    elkPos,
    elkEdgePoints,
    expandedIds,
    fallbackPos,
    filterActive,
    active,
    handlers,
    outgoing,
    topologyTrace,
    traceActive,
    traceIds.edgeIds,
    traceIds.nodeIds,
    traceMode,
    visibleTopology,
  ]);

  // 只更新高亮样式，不因指针经过而重算布局或连线路径。
  const highlight = active ? hovered ?? focused : null;
  const projected = useMemo(() => {
    if (!highlight || !displayIds.has(highlight)) return { nodes: visibleNodes, edges: visibleEdges };
    const adjacent = new Set([highlight]);
    const edges = visibleEdges.map(edge => {
      const match = edge.source === highlight || edge.target === highlight;
      if (match) adjacent.add(edge.source).add(edge.target);
      return { ...edge, className: `${edge.className} ${match ? "is-related" : "is-dimmed"}` };
    });
    const nodes = visibleNodes.map(node => ({ ...node,
      className: node.id === highlight ? "is-highlighted" : adjacent.has(node.id) ? undefined : "is-dimmed",
    }));
    return { nodes, edges };
  }, [highlight, displayIds, visibleEdges, visibleNodes]);

  const exportCanvasImage = useCallback(async () => {
    if (exportingImage || visibleNodes.length === 0) return;
    const viewport = canvasRootRef.current?.querySelector<HTMLElement>(".react-flow__viewport");
    const flow = canvasRootRef.current?.querySelector<HTMLElement>(".react-flow");
    if (!viewport || !flow) {
      setExportImageError("画布尚未准备好");
      return;
    }
    setExportingImage(true);
    setExportImageError(null);
    try {
      const bounds = getNodesBounds(visibleNodes);
      const imageWidth = Math.min(4096, Math.max(1600, Math.ceil(bounds.width + 240)));
      const imageHeight = Math.min(4096, Math.max(900, Math.ceil(bounds.height + 240)));
      const exportViewport = getViewportForBounds(bounds, imageWidth, imageHeight, 0.2, 1.5, 0.08);
      const dataUrl = await toPng(viewport, {
        backgroundColor: getComputedStyle(flow).backgroundColor || "#080a0b",
        cacheBust: true,
        height: imageHeight,
        pixelRatio: 1,
        style: {
          height: `${imageHeight}px`,
          transform: `translate(${exportViewport.x}px, ${exportViewport.y}px) scale(${exportViewport.zoom})`,
          width: `${imageWidth}px`,
        },
        width: imageWidth,
      });
      const link = document.createElement("a");
      link.download = `deepsonar-canvas-${canvasId.slice(0, 8)}.png`;
      link.href = dataUrl;
      link.click();
    } catch (cause) {
      setExportImageError(`导出失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setExportingImage(false);
    }
  }, [canvasId, exportingImage, visibleNodes]);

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

  const layoutReady = layoutSubgraph.nodes.length > 0 && (
    layoutSubgraph.nodes.length > ELK_NODE_THRESHOLD || elkResult?.key === layoutKey
  );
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
      setSelected(found);
      if (!found) return;
      const requestId = ++nodeRequestRef.current;
      const requestGeneration = syncGenerationRef.current;
      const requestRevision = revisionRef.current;
      void api.canvasNode(canvasId, found.id).then((result) => {
        if (!shouldApplyHydratedNode(
          requestGeneration,
          syncGenerationRef.current,
          requestRevision,
          revisionRef.current,
          requestId,
          nodeRequestRef.current,
        )) return;
        setData((before) => {
          if (!before) return before;
          if (!shouldApplyHydratedNode(
            requestGeneration,
            syncGenerationRef.current,
            requestRevision,
            revisionRef.current,
            requestId,
            nodeRequestRef.current,
          )) return before;
          const latest = before.nodes.find((item) => item.id === result.node.id);
          if (!latest) return before;
          const hydrated = mergeHydratedNodeData(latest, result.node);
          hydratedNodesRef.current.set(result.node.id, hydrated);
          const nodes = before.nodes.map((item) => item.id === result.node.id ? hydrated : item);
          const next = { ...before, nodes };
          setSelected(hydrated);
          return next;
        });
      }).catch(() => {
        // L0 summary remains usable when an optional L1 hydration races a deleted node.
      });
    },
    [canvasId, clearSelected, data, onOpenFact],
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
      {(broadcastError || messageError || (messagePage && messagePage.total > 0) || (shouldMountBroadcastLedger(broadcastPage) && broadcastPage)) && (
        <div className="canvas-ledger-stack">
      {broadcastError && (
        <div className="broadcast-sync-error">广播账本同步失败：{broadcastError}</div>
      )}
      {messageError && <div className="human-message-sync-error">消息账本同步失败：{messageError}</div>}
      {messagePage && messagePage.total > 0 && (
        <section className={`human-message-status-panel${messagePanelCollapsed ? " is-collapsed" : " is-open"}`} aria-label="最近人工消息">
          <button
            type="button"
            className="human-message-status-heading"
            aria-expanded={!messagePanelCollapsed}
            aria-controls="canvas-human-ledger"
            onClick={toggleMessagePanel}
          >
            <ChatCircleIcon size={17} aria-hidden="true" />
            <strong>人工消息</strong>
            <span>{messagePage.total}{messagePage.truncated ? "+" : ""} 条</span>
            {messagePanelCollapsed ? <CaretDown size={12} /> : <CaretUp size={12} />}
          </button>
          {!messagePanelCollapsed && (
            <div id="canvas-human-ledger" className="human-message-status-body">
              <ol>{messagePage.items.slice(0, 5).map((message) => {
                const node = data.nodes.find(item => item.id === message.human_node_id);
                const target = message.target_kind === "hub" ? "Hub" : data.nodes.find(item => item.id === message.target_node_id)?.title ?? "运行节点";
                const row = <><span className={`is-${message.status}`} aria-hidden="true" /><span className="ledger-row-copy"><strong>{target}</strong><small>{message.body}</small></span><em className={`is-${message.status}`}>{humanMessageStatusLabel(message.status)}</em></>;
                return <li key={message.id}>
                  {node ? <button type="button" className="ledger-row" onClick={() => setSelected(node)}>{row}</button> : <div className="ledger-row">{row}</div>}
                </li>;
              })}</ol>
              <p>“已注入会话”只代表传输完成；只有显式 ACK 才是“Agent 已确认”。</p>
            </div>
          )}
        </section>
      )}
      {shouldMountBroadcastLedger(broadcastPage) && broadcastPage && (
        <section
          className={`broadcast-status-panel${broadcastLedgerOpen ? " is-open" : " is-collapsed"}${broadcastPage.total === 0 ? " is-empty" : ""}`}
          aria-label={broadcastLedgerHeading(broadcastPage.total, broadcastPage.truncated)}
        >
          <button
            type="button"
            className="broadcast-status-panel-heading"
            onClick={() => setBroadcastLedgerOpen((open) => !open)}
            aria-expanded={broadcastLedgerOpen}
            aria-controls="canvas-broadcast-ledger"
          >
            <Broadcast size={17} aria-hidden="true" />
            <span className="broadcast-status-panel-kicker">广播账本</span>
            <span className="broadcast-status-panel-count">
              {broadcastLedgerCountLabel(broadcastPage.total, broadcastPage.truncated)}
              {broadcastPage.items.some((item) => item.delivery_status === "failed") && (
                <em className="broadcast-status-panel-alert">有失败</em>
              )}
            </span>
            {broadcastLedgerOpen ? <CaretUp size={12} /> : <CaretDown size={12} />}
          </button>
          {broadcastLedgerOpen && (
            <div id="canvas-broadcast-ledger">
              {broadcastPage.total === 0 ? (
                <p className="broadcast-status-empty">当前画布没有广播投递记录。新的 Fact / Finding 投递会出现在这里。</p>
              ) : (
                <ol>
                  {broadcastPage.items.slice(0, 5).map((item) => (
                    <li key={item.id} className={`broadcast-status-row is-${item.delivery_status}`}>
                      <span className="broadcast-status-rail" aria-hidden="true" />
                      <div className="broadcast-status-copy">
                        <strong>{item.title}</strong>
                        <small>{item.target_node_title ?? item.target_role ?? "目标节点暂不可见"}</small>
                      </div>
                      <div className="broadcast-status-meta">
                        <em className="broadcast-status-state" style={{ color: BROADCAST_STATUS_COLOR[item.delivery_status] }}>
                          {broadcastStatusLabel(item.delivery_status)}
                        </em>
                        {item.attempt > 1 && <small>尝试 {item.attempt} 次</small>}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              <p>“已注入”仅表示内容进入 Agent 会话，不表示已阅读或处理。</p>
            </div>
          )}
        </section>
      )}
        </div>
      )}
      <ReactFlow
        className={active && visibleNodes.length <= 80 ? "h-full w-full" : "h-full w-full is-static"}
        nodes={projected.nodes}
        edges={projected.edges}
        onNodeMouseEnter={(_, node) => setHovered(node.id)}
        onNodeMouseLeave={() => setHovered(null)}
        onFocusCapture={event => setFocused(event.target.closest<HTMLElement>(".react-flow__node")?.dataset.id ?? null)}
        onBlurCapture={() => setFocused(null)}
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
          <div className="pointer-events-auto flex max-w-full flex-col gap-2">
            {traceActive && (
              <div className="surface-shell max-w-[calc(100%-0.5rem)] rounded-[14px] p-1">
                <div className="surface-core flex flex-wrap items-center gap-2 rounded-[10px] px-3 py-2">
                  <TreeStructure size={15} className="text-acc-400" />
                  <span className="text-[12px] font-medium text-zinc-200">Finding 验证链路</span>
                  <span className="hidden font-mono text-[10px] text-zinc-500 sm:inline">
                    {traceIds.nodeIds.size} 节点 · {traceIds.edgeIds.size} 边
                  </span>
                  <div className="ml-auto inline-flex rounded-lg theme-surface p-0.5 ring-1">
                    <button
                      type="button"
                      onClick={() => setTraceMode("dim")}
                      aria-pressed={traceMode === "dim"}
                      title="淡化非链路节点"
                      className={`inline-flex size-7 items-center justify-center rounded-md ${traceMode === "dim" ? "bg-white/[.1] text-acc-300" : "text-zinc-500"}`}
                    >
                      <Eye size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setTraceMode("hide")}
                      aria-pressed={traceMode === "hide"}
                      title="隐藏非链路节点"
                      className={`inline-flex size-7 items-center justify-center rounded-md ${traceMode === "hide" ? "bg-white/[.1] text-acc-300" : "text-zinc-500"}`}
                    >
                      <EyeSlash size={14} />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={onExitTrace}
                    className="inline-flex size-7 items-center justify-center rounded-md text-zinc-500 ring-1 ring-white/[.08] hover:text-white"
                    title="退出链路聚焦"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            )}
            <div
              className={`canvas-filter-panel nopan nodrag nowheel surface-shell rounded-[20px] p-1 ${filtersOpen ? "is-open" : "is-collapsed"}`}
            >
        {filtersOpen ? (
          <div className="surface-core rounded-[16px] px-4 py-3">
            <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-[var(--line)] pb-2.5">
              <Funnel size={15} className="shrink-0 text-acc-400" />
              <span className="shrink-0 whitespace-nowrap text-[12px] font-medium text-[var(--text)]">筛选过程节点</span>
              <span className="min-w-0 font-mono text-[10px] text-[var(--muted)]">
                {filterActive
                  ? `命中 ${matchedCount} / ${totalNodeCount}`
                  : `显示 ${visibleNodes.length} / ${totalNodeCount}`}
                {depthHiddenCount > 0 ? ` · 深度藏 ${depthHiddenCount}` : ""}
                {layeredHiddenCount > 0 ? ` · 首批隐藏 ${layeredHiddenCount}` : ""}
                {renderTruncated > 0
                  ? ` · ${fullProjectionRequested || filterActive ? "常规上限截断" : "默认批次隐藏"} ${renderTruncated}`
                  : ""}
                {manualOverrideHint}
              </span>
              {hiddenEdgesLabel && (
                <span className="canvas-hidden-edge-hint">{hiddenEdgesLabel}</span>
              )}
              {layoutSubgraph.nodes.length > ELK_NODE_THRESHOLD && (
                <span className="font-mono text-[10px] text-amber-300">大图列布局（跳过 ELK）</span>
              )}
              {filterActive && (
                <button
                  type="button"
                  onClick={() => {
                    setKindFilter([]);
                    setSeverityFilter([]);
                    setRoleFilter([]);
                    setStatusFilter([]);
                    setQuery("");
                  }}
                  className="ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[10px] text-[var(--muted)] ring-1 ring-[var(--line)] hover:text-[var(--text)]"
                >
                  <X size={11} /> 清除
                </button>
              )}
              <button
                type="button"
                onClick={() => void exportCanvasImage()}
                disabled={exportingImage || visibleNodes.length === 0}
                className={`${filterActive ? "" : "ml-auto"} canvas-export-button`}
                title={exportingImage ? "正在导出 PNG" : "导出当前可见投影为 PNG"}
                aria-label={exportingImage ? "正在导出当前可见投影" : "导出当前可见投影图片"}
              >
                <DownloadSimple size={13} />
              </button>
              <button
                type="button"
                onClick={() => setFiltersOpen(false)}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[10px] text-[var(--muted)] ring-1 ring-[var(--line)] hover:text-[var(--text)]"
              >
                <CaretUp size={11} /> 收起
              </button>
            </div>

            {/* 深度：可手动输入上限（默认 3）；展开全部深度 / 回到默认；单节点展开在卡片上操作 */}
            <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl theme-surface px-3 py-2.5 ring-1">
              <TreeStructure size={14} className="shrink-0 text-acc-400" />
              <label className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                深度 ≤
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={graphMaxDepth}
                  step={1}
                  value={maxDepth}
                  aria-label="显示深度上限"
                  title={`显示 depth ≤ N 的节点，范围 1–${graphMaxDepth}，默认 ${DEFAULT_MAX_DEPTH}`}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === "") return;
                    const n = Number.parseInt(raw, 10);
                    if (!Number.isFinite(n)) return;
                    // 输入时夹到 [1, graphMaxDepth]；清空后不写，避免受控框被锁死
                    setMaxDepth(Math.max(1, Math.min(graphMaxDepth, Math.trunc(n))));
                  }}
                  onBlur={() => {
                    // 失焦兜底：非法/空 → 默认 3；超出图深 → 夹到图深
                    setMaxDepth((d) => {
                      if (!Number.isFinite(d) || d < 1) return DEFAULT_MAX_DEPTH;
                      return Math.max(1, Math.min(graphMaxDepth, Math.trunc(d)));
                    });
                  }}
                  className="theme-input-surface h-7 w-12 rounded-md px-1.5 text-center font-mono text-[12px] tabular-nums text-zinc-200 ring-1 outline-none focus:ring-acc-400/40 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
                <span className="tabular-nums text-zinc-600">/ {graphMaxDepth}</span>
              </label>
              <span className="mx-0.5 h-3 w-px bg-white/[.08]" />
              <button
                type="button"
                disabled={isFullyOpen || graphMaxDepth <= 1}
                onClick={expandAll}
                className="rounded-full px-2.5 py-1 font-mono text-[10px] text-acc-400 ring-1 ring-acc-400/25 transition-colors hover:bg-acc-400/[.08] disabled:opacity-35"
                title="展开全部深度"
              >
                展开全部深度
              </button>
              <button
                type="button"
                disabled={isDefaultCollapsed}
                onClick={collapseToDefault}
                className="rounded-full px-2.5 py-1 font-mono text-[10px] text-zinc-400 ring-1 ring-white/[.08] transition-colors hover:bg-white/[.05] hover:text-zinc-200 disabled:opacity-35"
                title={`回到默认：只展示前 ${DEFAULT_MAX_DEPTH} 层，并清除手动展开/收起`}
              >
                回到默认
              </button>
              {canRevealMoreProjection && (
                <button
                  type="button"
                  onClick={revealMoreProjection}
                  className="rounded-full px-2.5 py-1 font-mono text-[10px] text-cyan-300 ring-1 ring-cyan-300/25 transition-colors hover:bg-cyan-300/[.08]"
                  title={`按稳定顺序继续显示最多 ${Math.min(renderTruncated, VISIBLE_NODE_REVEAL_STEP)} 个节点`}
                >
                  继续显示 {Math.min(renderTruncated, VISIBLE_NODE_REVEAL_STEP)} 个
                </button>
              )}
              {depthHiddenCount > 0 && (
                <span className="font-mono text-[10px] text-[var(--muted)]">藏 {depthHiddenCount} 个节点</span>
              )}
              {hiddenEdgesLabel && (
                <span className="canvas-hidden-edge-hint">{hiddenEdgesLabel}</span>
              )}
              {manualOverrideCount > 0 && (
                <span className="font-mono text-[10px] text-zinc-500">
                  手调 {manualOverrideCount}
                  {expandedIds.size > 0 ? ` · 展 ${expandedIds.size}` : ""}
                  {collapsedIds.size > 0 ? ` · 收 ${collapsedIds.size}` : ""}
                </span>
              )}
              <span className="w-full font-mono text-[9px] leading-relaxed text-zinc-600 sm:ml-auto sm:w-auto">
                默认深度 {DEFAULT_MAX_DEPTH}；首批总计 {DEFAULT_VISIBLE_NODE_BUDGET} 个节点；每个父节点首批 {DEFAULT_CHILD_LIMIT} 个后继；常规上限 {MAX_RENDERED_NODES}
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <SearchableMultiSelect
                label="节点类型"
                ariaLabel="节点类型"
                value={kindFilter}
                onChange={setKindFilter}
                options={Object.entries(SEMANTIC_STYLE).map(([value, meta]) => ({ value, label: meta.label }))}
                placeholder="全部类型"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <SearchableMultiSelect
                label="Severity"
                ariaLabel="画布 Severity"
                value={severityFilter}
                onChange={setSeverityFilter}
                options={["critical", "high", "medium", "low"].map((value) => ({ value, label: value }))}
                placeholder="全部级别"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <SearchableMultiSelect
                label="角色"
                ariaLabel="画布角色"
                value={roleFilter}
                onChange={setRoleFilter}
                options={roleOptions.map((value) => ({ value, label: value }))}
                placeholder="全部角色"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <SearchableMultiSelect
                label="状态"
                ariaLabel="画布状态"
                value={statusFilter}
                onChange={setStatusFilter}
                options={statusOptions.map((value) => ({ value, label: value }))}
                placeholder="全部状态"
                className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)] [&>button]:min-h-10 [&>button]:w-full [&>button]:rounded-lg [&>button]:bg-[var(--surface-tint)] [&>button]:px-3 [&>button]:py-2 [&>button]:text-[12px] [&>button]:normal-case [&>button]:text-[var(--text)] [&>button]:ring-1 [&>button]:ring-[var(--line)]"
              />
              <label className="flex min-w-0 flex-col gap-1.5 font-mono text-[9px] uppercase tracking-[.14em] text-[var(--muted)]">
                搜索
                <input
                  aria-label="搜索画布节点"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="标题 / 角色 / 内容"
                  className="theme-input-surface min-h-10 rounded-lg px-3 py-2 text-[12px] normal-case text-[var(--text)] ring-1 placeholder:text-[var(--muted)]"
                />
              </label>
            </div>
            <label className="mt-3 flex w-fit items-center gap-2 font-mono text-[10px] text-zinc-500">
              <input
                type="checkbox"
                checked={showContext}
                onChange={(e) => setShowContext(e.target.checked)}
                className="size-4 accent-emerald-500"
              />{" "}
              保留命中节点的一跳上下文与任务根（仍受深度限制）
            </label>
          </div>
        ) : (
          <div className="surface-core flex w-full items-stretch rounded-[16px]">
            <button
              type="button"
              onClick={() => setFiltersOpen(true)}
              className="canvas-filter-toggle flex flex-1 items-center gap-2 rounded-l-[16px] px-4 py-3 text-left text-[12px]"
              aria-expanded="false"
              aria-label={CANVAS_FILTER_TOGGLE_LABEL}
            >
              <Funnel size={15} className="shrink-0 text-acc-400" />
              <span className="canvas-filter-toggle-label">{CANVAS_FILTER_TOGGLE_LABEL}</span>
              {filterActive && (
                <span className="truncate font-mono text-[10px] text-acc-400">
                  命中 {matchedCount} / {totalNodeCount}
                </span>
              )}
              <span className="truncate font-mono text-[10px] text-[var(--muted)]">
                {depthSummary}
                {manualOverrideHint}
              </span>
              {hiddenEdgesLabel && (
                <span className="canvas-hidden-edge-hint truncate">{hiddenEdgesLabel}</span>
              )}
              <CaretDown size={12} className="ml-auto shrink-0 text-[var(--muted)]" />
            </button>
            <button
              type="button"
              onClick={() => void exportCanvasImage()}
              disabled={exportingImage || visibleNodes.length === 0}
              className="canvas-export-button m-2 ml-0"
              title={exportingImage ? "正在导出 PNG" : "导出当前可见投影为 PNG"}
              aria-label={exportingImage ? "正在导出当前可见投影" : "导出当前可见投影图片"}
            >
              <DownloadSimple size={14} />
            </button>
          </div>
        )}
            </div>
          </div>
        </Panel>
        <Panel position="bottom-left" className="canvas-legend-panel pointer-events-none">
          <div className="pointer-events-auto">
            <CanvasLegend />
          </div>
        </Panel>
      </ReactFlow>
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
