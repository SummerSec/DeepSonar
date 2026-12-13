import type { CanvasEdge, CanvasNode } from "../api";
import { collectElkSectionPoints, type LayoutPoint } from "../edge-path";

export const NODE_W = 280;

/**
 * 节点高度估算（含类型徽章与展开按钮余量）。
 */
export const NODE_H: Record<string, number> = {
  root: 172,
  job: 172,
  intent: 180,
  fact: 172,
  finding: 172,
  human: 172,
  note: 164,
  report: 172,
  knowledge_closeout: 172,
};

export type ElkLayoutResult = {
  positions: Map<string, LayoutPoint>;
  edgePoints: Map<string, LayoutPoint[]>;
};

export type ElkLaidEdge = {
  id?: string;
  sections?: Parameters<typeof collectElkSectionPoints>[0][];
  edges?: ElkLaidEdge[];
};

export type ElkRawResult = {
  children?: Array<{ id: string; x?: number; y?: number; edges?: ElkLaidEdge[] }>;
  edges?: ElkLaidEdge[];
};

export type SerializedElkResult = {
  positions: Array<[string, LayoutPoint]>;
  edgePoints: Array<[string, LayoutPoint[]]>;
};

export function buildElkGraph(
  nodes: ReadonlyArray<Pick<CanvasNode, "id" | "node_type">>,
  edges: ReadonlyArray<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>,
) {
  // 节点少时略收紧间距，多时保持宽松，减少空洞与交叉。层间要留垂直总线。
  const n = Math.max(nodes.length, 1);
  const layerGap = n <= 6 ? "96" : n <= 20 ? "140" : "180";
  const nodeGap = n <= 6 ? "56" : n <= 20 ? "72" : "88";
  return {
    id: "canvas",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.layered.spacing.nodeNodeBetweenLayers": layerGap,
      "elk.spacing.nodeNode": nodeGap,
      "elk.layered.spacing.edgeNodeBetweenLayers": "48",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "16",
      "elk.spacing.edgeEdge": "12",
      "elk.spacing.edgeNode": "20",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.cycleBreaking.strategy": "GREEDY",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.padding": "[top=48,left=48,bottom=48,right=48]",
      "elk.separateConnectedComponents": "true",
      "elk.spacing.componentComponent": "72",
    },
    children: nodes.map((node) => ({
      id: node.id,
      width: NODE_W,
      height: NODE_H[node.node_type] ?? 172,
      layoutOptions: { "elk.portConstraints": "FIXED_SIDE" },
      ports: [
        { id: `${node.id}:in`, width: 1, height: 1, layoutOptions: { "elk.port.side": "WEST" } },
        { id: `${node.id}:out`, width: 1, height: 1, layoutOptions: { "elk.port.side": "EAST" } },
      ],
    })),
    edges: edges.map((e) => ({
      id: e.id,
      sources: [`${e.from_node_id}:out`],
      targets: [`${e.to_node_id}:in`],
    })),
  };
}

export function extractElkLayoutEntries(res: ElkRawResult): SerializedElkResult {
  const positions: Array<[string, LayoutPoint]> = [];
  for (const child of res.children ?? []) {
    positions.push([child.id, { x: child.x ?? 0, y: child.y ?? 0 }]);
  }
  const laidOutEdges: ElkLaidEdge[] = [
    ...(res.edges ?? []),
    ...(res.children ?? []).flatMap((child) => child.edges ?? []),
  ];
  const edgePoints: Array<[string, LayoutPoint[]]> = [];
  for (const edge of laidOutEdges) {
    if (!edge.id) continue;
    const section = edge.sections?.[0];
    if (!section) continue;
    const points = collectElkSectionPoints(section);
    if (points.length >= 2) edgePoints.push([edge.id, points]);
  }
  return { positions, edgePoints };
}

export function hydrateElkLayoutResult(entries: SerializedElkResult): ElkLayoutResult {
  return {
    positions: new Map(entries.positions),
    edgePoints: new Map(entries.edgePoints),
  };
}
