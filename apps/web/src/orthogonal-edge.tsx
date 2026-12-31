import { memo, type CSSProperties } from "react";
import { BaseEdge, type Edge, type EdgeProps } from "@xyflow/react";
import {
  orthogonalBusPoints,
  pathMidpoint,
  roundedPolylinePath,
  snapOrthogonalEndpoints,
  type LayoutPoint,
} from "./edge-path";

export const ORTHOGONAL_EDGE_TYPE = "orthogonal";

export type OrthogonalEdgeData = {
  points?: LayoutPoint[];
  active?: boolean;
};

function groupStyleForEdge(style?: CSSProperties): CSSProperties | undefined {
  if (!style) return undefined;
  const out: Record<string, string | number> = {};
  if (style.opacity !== undefined) out.opacity = style.opacity;
  for (const [key, value] of Object.entries(style as Record<string, unknown>)) {
    if (key.startsWith("--") && (typeof value === "string" || typeof value === "number")) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? (out as CSSProperties) : undefined;
}

export const OrthogonalEdge = memo(function OrthogonalEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  markerEnd,
  style,
  interactionWidth,
  label,
  labelStyle,
  labelShowBg,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
}: EdgeProps<Edge<OrthogonalEdgeData>>) {
  const source = { x: sourceX, y: sourceY };
  const target = { x: targetX, y: targetY };
  const laid = Array.isArray(data?.points) ? data.points : [];
  const points = snapOrthogonalEndpoints(
    laid.length >= 2 ? laid : orthogonalBusPoints(source, target),
    source,
    target,
  );
  const path = roundedPolylinePath(points, 8);
  const mid = pathMidpoint(points);
  return (
    <g style={groupStyleForEdge(style)}>
      <BaseEdge
        id={id}
        path={path}
        labelX={mid.x}
        labelY={mid.y}
        label={label}
        labelStyle={labelStyle}
        labelShowBg={labelShowBg}
        labelBgStyle={labelBgStyle}
        labelBgPadding={labelBgPadding}
        labelBgBorderRadius={labelBgBorderRadius}
        markerEnd={markerEnd}
        style={{ ...style, opacity: 1 }}
        interactionWidth={interactionWidth}
      />
      {data?.active && (
        <path
          className="deepsonar-edge-active-flow"
          d={path}
          pathLength={1}
          aria-hidden="true"
          pointerEvents="none"
        />
      )}
    </g>
  );
});

export const canvasEdgeTypes = { [ORTHOGONAL_EDGE_TYPE]: OrthogonalEdge };
