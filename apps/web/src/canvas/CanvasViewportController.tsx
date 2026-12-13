import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { getNodesBounds, getViewportForBounds, useReactFlow, useStore, type Node } from "@xyflow/react";
import {
  consumeViewportFit,
  hasPositiveNodeBounds,
  isUsableFlowSize,
  resolveFitMinZoom,
  resolveViewportNodeIds,
  shouldRecoverViewport,
} from "../canvas-viewport";
import { applyEdgeZoomBoostVar } from "../edge-visibility";
import { applyCanvasLodAttr } from "./canvas-lod";
import { computeAnchorViewportOffset } from "./canvas-navigation";

export type AnchorViewportRequest = {
  nodeId: string;
  oldPos: { x: number; y: number };
  fromLayoutKey: string;
  seq: number;
};

export type FlyToNodeRequest = {
  nodeId: string;
  seq: number;
};

function viewportMotionDuration(ms: number): number {
  if (typeof window === "undefined") return 0;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : ms;
}

export function CanvasViewportController({
  generation,
  layoutKey,
  layoutReady,
  nodes,
  traceNodeIds,
  traceActive,
  focusNodeId,
  anchorRequest,
  flyToRequest,
  fitAllRequestSeq = 0,
}: {
  generation: string;
  layoutKey: string;
  layoutReady: boolean;
  nodes: Node[];
  traceNodeIds: ReadonlySet<string>;
  traceActive: boolean;
  focusNodeId?: string | null;
  anchorRequest?: AnchorViewportRequest | null;
  flyToRequest?: FlyToNodeRequest | null;
  fitAllRequestSeq?: number;
}) {
  const reactFlow = useReactFlow();
  const flowWidth = useStore((state) => state.width);
  const flowHeight = useStore((state) => state.height);
  const flowZoom = useStore((state) => state.transform[2]);
  const flowPane = useStore((state) => state.domNode);
  const latestGenerationRef = useRef(generation);
  const fittedGenerationRef = useRef("");
  const flowSizeRef = useRef({ width: 0, height: 0 });
  const consumedAnchorSeqRef = useRef(0);
  const consumedFlyToSeqRef = useRef(0);
  const consumedFitAllSeqRef = useRef(0);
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
    applyCanvasLodAttr(flowPane, flowZoom);
  }, [flowPane, flowZoom]);

  // 展开/收起/展开簇后按新旧坐标差无延迟补偿视口，保证被操作节点停留在原屏幕位置。
  useLayoutEffect(() => {
    if (!anchorRequest || anchorRequest.seq === consumedAnchorSeqRef.current) return;
    if (!layoutReady || layoutKey === anchorRequest.fromLayoutKey) return;
    const target = nodes.find((node) => node.id === anchorRequest.nodeId);
    consumedAnchorSeqRef.current = anchorRequest.seq;
    if (!target) return;
    const currentViewport = reactFlow.getViewport();
    const nextViewport = computeAnchorViewportOffset(
      anchorRequest.oldPos,
      target.position,
      currentViewport,
    );
    if (nextViewport.x !== currentViewport.x || nextViewport.y !== currentViewport.y) {
      void reactFlow.setViewport(nextViewport, { duration: 0 });
    }
  }, [anchorRequest, layoutKey, layoutReady, nodes, reactFlow]);

  // 平滑飞跃定位单个目标节点（搜索命中、面包屑跳转、活跃胶囊、键盘树导航）。
  useEffect(() => {
    if (!flyToRequest || flyToRequest.seq === consumedFlyToSeqRef.current || !sizeReady || !layoutReady) return;
    const target = nodes.find((node) => node.id === flyToRequest.nodeId);
    if (!target) return;
    consumedFlyToSeqRef.current = flyToRequest.seq;
    const width = Number(target.width ?? target.style?.width ?? 260);
    const height = Number(target.height ?? target.style?.height ?? 140);
    const currentZoom = reactFlow.getViewport().zoom;
    const zoom = Math.max(0.75, Math.min(1.25, currentZoom < 0.7 ? 0.92 : currentZoom));
    void reactFlow.setCenter(
      target.position.x + width / 2,
      target.position.y + height / 2,
      { zoom, duration: viewportMotionDuration(260) },
    );
  }, [flyToRequest, layoutReady, nodes, reactFlow, sizeReady]);

  // 快捷键 Shift+1 / 0 适配当前全图。
  useEffect(() => {
    if (!fitAllRequestSeq || fitAllRequestSeq === consumedFitAllSeqRef.current || !sizeReady || nodes.length === 0) {
      return;
    }
    consumedFitAllSeqRef.current = fitAllRequestSeq;
    const right = flowWidth >= 900 ? 180 : 0;
    const top = flowHeight >= 320 ? 64 : 0;
    const viewport = getViewportForBounds(
      getNodesBounds(nodes),
      flowWidth - right,
      flowHeight - top,
      resolveFitMinZoom(false),
      1.05,
      0.1,
    );
    void reactFlow.setViewport(
      { ...viewport, y: viewport.y + top },
      { duration: viewportMotionDuration(260) },
    );
  }, [fitAllRequestSeq, flowHeight, flowWidth, nodes, reactFlow, sizeReady]);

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
        duration: viewportMotionDuration(320),
      });
    };
    frame = window.requestAnimationFrame(fitWhenMeasured);
    return () => window.cancelAnimationFrame(frame);
  }, [fitNodeIds, flowHeight, flowWidth, generation, nodes, reactFlow, sizeReady]);

  return null;
}
