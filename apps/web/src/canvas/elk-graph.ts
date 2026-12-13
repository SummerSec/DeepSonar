import type { CanvasEdge, CanvasNode } from "../api";
import { collectElkSectionPoints, type LayoutPoint } from "../edge-path";

export const NODE_W = 280;

export type NodeTier = "primary" | "finding" | "compact" | "cluster";

export type NodeDimensions = {
  width: number;
  height: number;
  tier: NodeTier;
};

/**
 * 节点高度估算（含类型徽章与展开按钮余量；紧凑叶子节点使用更小尺寸降低画布纵深）。
 */
export const NODE_H: Record<string, number> = {
  root: 160,
  job: 160,
  intent: 168,
  fact: 108,
  finding: 156,
  human: 160,
  note: 104,
  report: 160,
  knowledge_closeout: 108,
  cluster: 120,
};

export function nodeTierFor(
  node: Pick<CanvasNode, "node_type"> & { body_json?: Record<string, unknown> },
): NodeTier {
  if ((node.node_type as string) === "cluster") return "cluster";
  if (node.node_type === "finding") return "finding";
  if (node.node_type === "fact" || node.node_type === "note" || node.node_type === "knowledge_closeout") {
    return "compact";
  }
  if (node.node_type === "job") {
    const jobType = String(node.body_json?.type ?? "");
    if (jobType === "verify_finding" || jobType === "verify") return "compact";
  }
  return "primary";
}

export function nodeDimensionsFor(
  node: Pick<CanvasNode, "node_type"> & { body_json?: Record<string, unknown> },
): NodeDimensions {
  const tier = nodeTierFor(node);
  if (tier === "cluster") return { width: 256, height: NODE_H.cluster, tier };
  if (tier === "compact") {
    return {
      width: 232,
      height: node.node_type === "note" ? NODE_H.note : NODE_H.fact,
      tier,
    };
  }
  if (tier === "finding") return { width: NODE_W, height: NODE_H.finding, tier };
  return {
    width: NODE_W,
    height: NODE_H[node.node_type] ?? 160,
    tier,
  };
}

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

export type ElkInputNode = {
  id: string;
  node_type: CanvasNode["node_type"] | "cluster";
  width?: number;
  height?: number;
  body_json?: Record<string, unknown>;
};

export function buildElkGraph(
  nodes: ReadonlyArray<ElkInputNode>,
  edges: ReadonlyArray<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>,
) {
  // 节点少时略收紧间距，多时保持宽松，减少空洞与交叉。层间要留垂直总线。
  const n = Math.max(nodes.length, 1);
  const layerGap = n <= 6 ? "96" : n <= 20 ? "132" : "168";
  const nodeGap = n <= 6 ? "48" : n <= 20 ? "56" : "68";
  return {
    id: "canvas",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.layered.spacing.nodeNodeBetweenLayers": layerGap,
      "elk.spacing.nodeNode": nodeGap,
      "elk.layered.spacing.edgeNodeBetweenLayers": "44",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "14",
      "elk.spacing.edgeEdge": "12",
      "elk.spacing.edgeNode": "18",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.cycleBreaking.strategy": "GREEDY",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.padding": "[top=48,left=48,bottom=48,right=48]",
      "elk.separateConnectedComponents": "true",
      "elk.spacing.componentComponent": "64",
    },
    children: nodes.map((node) => {
      const dims =
        node.width && node.height
          ? { width: node.width, height: node.height }
          : nodeDimensionsFor(node as CanvasNode);
      return {
        id: node.id,
        width: dims.width,
        height: dims.height,
        layoutOptions: { "elk.portConstraints": "FIXED_SIDE" },
        ports: [
          { id: `${node.id}:in`, width: 1, height: 1, layoutOptions: { "elk.port.side": "WEST" } },
          { id: `${node.id}:out`, width: 1, height: 1, layoutOptions: { "elk.port.side": "EAST" } },
        ],
      };
    }),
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
