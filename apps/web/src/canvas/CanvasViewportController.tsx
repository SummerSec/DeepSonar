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

export function CanvasViewportController({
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
    applyCanvasLodAttr(flowPane, flowZoom);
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
