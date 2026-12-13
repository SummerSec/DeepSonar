import { MiniMap, useReactFlow, type Node } from "@xyflow/react";
import type { CanvasNode } from "../api";
import { nodeDisplayColor } from "../nodes";

export function CanvasMiniMap({ nodes }: { nodes: Node[] }) {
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
