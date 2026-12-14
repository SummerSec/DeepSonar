import type { CanvasEdge, CanvasNode } from "./api";
import {
  buildElkGraph,
  extractElkLayoutEntries,
  hydrateElkLayoutResult,
  NODE_H,
  NODE_W,
  nodeDimensionsFor,
  type ElkInputNode,
  type ElkLayoutResult,
  type ElkRawResult,
} from "./canvas/elk-graph";
import type { ElkWorkerRequest, ElkWorkerResponse } from "./canvas/elk-layout.worker";
import {
  orthogonalBusPoints,
  simplifyPolyline,
  type LayoutPoint,
} from "./edge-path";

export { NODE_H, NODE_W, nodeDimensionsFor };
export type { ElkInputNode, ElkLayoutResult, LayoutPoint };

/**
 * elkjs 分层 DAG 自动布局（§8.3 Phase ③）：
 * 从 root 向右自由生长，层级由图的拓扑决定（不再是固定语义列）。
 * 浏览器环境默认在单例 Web Worker 中执行，不阻塞主线程交互；无 Worker 环境回退单例主线程实例。
 * 调用方从布局约束中排除 fact/finding → root 的完成反馈边，避免展示回边扭曲主 DAG。
 * layoutNodes（动态列宽兜底）保留为首帧占位与超大/失败回退，elk 算完即替换。
 */

export function layoutConstraintEdges(
  edges: readonly CanvasEdge[],
  nodes: readonly Pick<ElkInputNode, "id" | "node_type">[],
): CanvasEdge[] {
  const rootIds = new Set(nodes.filter((node) => node.node_type === "root").map((node) => node.id));
  return edges.filter((edge) => !rootIds.has(edge.to_node_id));
}

type PendingElkRequest = {
  nodes: ReadonlyArray<ElkInputNode>;
  edges: ReadonlyArray<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>;
  resolve: (result: ElkLayoutResult) => void;
  reject: (reason: Error) => void;
};

type MainThreadElk = {
  layout: (graph: ReturnType<typeof buildElkGraph>) => Promise<unknown>;
};

let elkWorker: Worker | null = null;
let elkWorkerDisabled = false;
let elkWorkerSeq = 0;
const pendingWorkerRequests = new Map<number, PendingElkRequest>();
let mainThreadElkPromise: Promise<MainThreadElk> | null = null;

/** 仅用于测试重置模块级 Worker 单例状态。 */
export function _resetElkWorkerStateForTests(): void {
  if (elkWorker) {
    elkWorker.terminate();
    elkWorker = null;
  }
  elkWorkerDisabled = false;
  elkWorkerSeq = 0;
  pendingWorkerRequests.clear();
}

function fallbackElkWorkerToMainThread(): void {
  elkWorkerDisabled = true;
  if (elkWorker) {
    elkWorker.terminate();
    elkWorker = null;
  }
  const queued = Array.from(pendingWorkerRequests.values());
  pendingWorkerRequests.clear();
  for (const pending of queued) {
    void runMainThreadElk(pending.nodes, pending.edges).then(pending.resolve, pending.reject);
  }
}

function getOrCreateElkWorker(): Worker | null {
  if (elkWorkerDisabled || typeof Worker !== "function") return null;
  if (elkWorker) return elkWorker;
  try {
    const worker = new Worker(new URL("./canvas/elk-layout.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<ElkWorkerResponse>) => {
      const payload = event.data;
      const pending = pendingWorkerRequests.get(payload.id);
      if (!pending) return;
      if (payload.ok) {
        pendingWorkerRequests.delete(payload.id);
        pending.resolve(hydrateElkLayoutResult(payload.result));
      } else {
        // Worker 内部执行失败时禁用 Worker 并透明回退主线程 ELK，避免画布退成固定列 (#1609)。
        fallbackElkWorkerToMainThread();
      }
    };
    worker.onerror = () => {
      // Worker 异步启动/加载失败（如 CSP、MIME 或脚本错误）时禁用 Worker 并回退主线程 ELK (#1609)。
      fallbackElkWorkerToMainThread();
    };
    worker.onmessageerror = () => {
      fallbackElkWorkerToMainThread();
    };
    elkWorker = worker;
    return worker;
  } catch {
    elkWorkerDisabled = true;
    return null;
  }
}

async function runMainThreadElk(
  nodes: ReadonlyArray<ElkInputNode>,
  edges: ReadonlyArray<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>,
): Promise<ElkLayoutResult> {
  const promise = mainThreadElkPromise ?? (
    mainThreadElkPromise = import("elkjs/lib/elk.bundled.js").then(
      ({ default: ELK }) => new ELK() as unknown as MainThreadElk,
    )
  );
  const elk = await promise;
  const res = (await elk.layout(buildElkGraph(nodes, edges))) as ElkRawResult;
  return hydrateElkLayoutResult(extractElkLayoutEntries(res));
}

export async function elkLayout(
  nodes: ReadonlyArray<ElkInputNode>,
  edges: ReadonlyArray<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>,
): Promise<ElkLayoutResult> {
  const worker = getOrCreateElkWorker();
  if (!worker) {
    return runMainThreadElk(nodes, edges);
  }
  const id = ++elkWorkerSeq;
  const request: ElkWorkerRequest = {
    id,
    nodes: nodes.map((node) => {
      const dims =
        node.width && node.height
          ? { width: node.width, height: node.height }
          : nodeDimensionsFor(node as CanvasNode);
      return { id: node.id, node_type: node.node_type, width: dims.width, height: dims.height };
    }),
    edges: edges.map((edge) => ({
      id: edge.id,
      from_node_id: edge.from_node_id,
      to_node_id: edge.to_node_id,
    })),
  };
  return new Promise<ElkLayoutResult>((resolve, reject) => {
    pendingWorkerRequests.set(id, { nodes, edges, resolve, reject });
    try {
      worker.postMessage(request);
    } catch {
      fallbackElkWorkerToMainThread();
    }
  });
}

export function orthogonalRoutesFromPositions(
  edges: ReadonlyArray<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>,
  positions: Map<string, LayoutPoint>,
  nodes: ReadonlyArray<ElkInputNode>,
): Map<string, LayoutPoint[]> {
  const dimsById = new Map(
    nodes.map((node) => {
      const dims =
        node.width && node.height
          ? { width: node.width, height: node.height }
          : nodeDimensionsFor(node as CanvasNode);
      return [node.id, dims];
    }),
  );
  const grouped = new Map<string, Array<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">>>();
  for (const edge of edges) {
    const from = positions.get(edge.from_node_id);
    const to = positions.get(edge.to_node_id);
    if (!from || !to) continue;
    const key = edge.from_node_id;
    const list = grouped.get(key);
    if (list) list.push(edge);
    else grouped.set(key, [edge]);
  }
  const routes = new Map<string, LayoutPoint[]>();
  for (const group of grouped.values()) {
    group.forEach((edge, lane) => {
      const from = positions.get(edge.from_node_id)!;
      const to = positions.get(edge.to_node_id)!;
      const sourceDims = dimsById.get(edge.from_node_id) ?? { width: NODE_W, height: 160 };
      const targetDims = dimsById.get(edge.to_node_id) ?? { width: NODE_W, height: 160 };
      routes.set(
        edge.id,
        orthogonalBusPoints(
          { x: from.x + sourceDims.width, y: from.y + sourceDims.height / 2 },
          { x: to.x, y: to.y + targetDims.height / 2 },
          lane,
          group.length,
        ),
      );
    });
  }
  return routes;
}

/**
 * Root feedback edges share one stable perimeter rail. Individual edge ids
 * remain renderable/traceable/exportable, while overlapping outer segments
 * read as one convergence path instead of one full-height wall per reference.
 */
export function rootFeedbackRoutesFromPositions(
  edges: readonly Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">[],
  positions: ReadonlyMap<string, LayoutPoint>,
  nodes: readonly ElkInputNode[],
): Map<string, LayoutPoint[]> {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const dimsFor = (node: ElkInputNode) =>
    node.width && node.height
      ? { width: node.width, height: node.height }
      : nodeDimensionsFor(node as CanvasNode);
  const laidNodes = nodes
    .map((node) => ({ node, position: positions.get(node.id) }))
    .filter((item): item is { node: ElkInputNode; position: LayoutPoint } => Boolean(item.position));
  const routes = new Map<string, LayoutPoint[]>();
  if (laidNodes.length === 0) return routes;

  const leftRailX = Math.min(...laidNodes.map(({ position }) => position.x)) - 40;
  const topRailY = Math.min(...laidNodes.map(({ position }) => position.y)) - 40;
  const rightRailX = Math.max(...laidNodes.map(({ node, position }) => position.x + dimsFor(node).width)) + 40;

  for (const edge of edges) {
    const targetNode = nodeById.get(edge.to_node_id);
    if (targetNode?.node_type !== "root") continue;
    const source = positions.get(edge.from_node_id);
    const target = positions.get(edge.to_node_id);
    if (!source || !target) continue;
    const sourceNode = nodeById.get(edge.from_node_id);
    const sourceDims = sourceNode ? dimsFor(sourceNode) : { width: NODE_W, height: 160 };
    const targetDims = dimsFor(targetNode);
    const sourceY = source.y + sourceDims.height / 2;
    const targetY = target.y + targetDims.height / 2;
    routes.set(edge.id, simplifyPolyline([
      { x: source.x + sourceDims.width, y: sourceY },
      { x: rightRailX, y: sourceY },
      { x: rightRailX, y: topRailY },
      { x: leftRailX, y: topRailY },
      { x: leftRailX, y: targetY },
      { x: target.x, y: targetY },
    ]));
  }
  return routes;
}

/**
 * Select the route sent to React Flow. ELK owns primary-edge routing whenever
 * it laid out the current projection; only missing sections use the local
 * fallback. Root feedback is excluded from ELK and uses the shared rail.
 */
export function renderedEdgeRoutes(
  edges: readonly Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">[],
  positions: Map<string, LayoutPoint>,
  nodes: ReadonlyArray<ElkInputNode>,
  elkEdgePoints: ReadonlyMap<string, LayoutPoint[]> | null,
): Map<string, LayoutPoint[]> {
  const feedback = rootFeedbackRoutesFromPositions(edges, positions, nodes);
  const routes = new Map<string, LayoutPoint[]>();
  const missingEdges: Array<Pick<CanvasEdge, "id" | "from_node_id" | "to_node_id">> = [];
  for (const edge of edges) {
    const primary = feedback.get(edge.id) ?? elkEdgePoints?.get(edge.id);
    if (primary) {
      routes.set(edge.id, primary);
    } else {
      missingEdges.push(edge);
    }
  }
  if (missingEdges.length > 0) {
    const fallback = orthogonalRoutesFromPositions(missingEdges, positions, nodes);
    for (const [id, points] of fallback) routes.set(id, points);
  }
  return routes;
}

/**
 * 语义分层布局（动态列宽兜底，首帧占位 / elk 失败或超阈值回退）：
 *   列0 root → 列1 审计/普通 job（含 hub）→ 列2 finding → 列3 verify job / intent → 列4 fact → 列5 其他
 */

const COL_START_X = 80;
/** 同列折出子列时的水平步进 */
const SUB_COL_STEP = NODE_W + 48;
/** 相邻语义列之间的固定净空，保证折列后不与右邻列重叠 */
const COL_GAP = 100;
/** 行距 = 节点高度 + 间隙，避免固定列兜底时重叠 */
const ROW_GAP = 220;
const TOP = 90;
/** 单列过长时折成子列，避免服务端坐标全挤在 (0,0) 后纵向无限拉长 */
const COL_WRAP = 16;

function columnOf(n: ElkInputNode): number {
  switch (n.node_type) {
    case "root":
      return 0;
    case "job":
      return (n.body_json?.type as string) === "verify_finding" ? 3 : 1;
    case "finding":
      return 2;
    case "intent":
      return 3;
    case "fact":
      return 4;
    default:
      return 5;
  }
}

export function layoutNodes(
  nodes: ReadonlyArray<ElkInputNode>,
  edges: ReadonlyArray<Pick<CanvasEdge, "from_node_id" | "to_node_id" | "edge_type">>,
): Map<string, { x: number; y: number }> {
  const cols = new Map<number, ElkInputNode[]>();
  for (const n of nodes) {
    const c = columnOf(n);
    if (!cols.has(c)) cols.set(c, []);
    cols.get(c)!.push(n);
  }

  // finding 行序：按其在列内位置编号，供 verify 列对齐
  const findingRow = new Map<string, number>();
  (cols.get(2) ?? []).forEach((f, i) => findingRow.set(f.id, i));

  // verify 节点 → 来源 finding 行号（verifies 边：from=finding, to=verify）
  const verifyToFinding = new Map<string, number>();
  for (const e of edges) {
    if (e.edge_type !== "verifies") continue;
    const row = findingRow.get(e.from_node_id);
    if (row !== undefined) verifyToFinding.set(e.to_node_id, row);
  }
  cols.get(3)?.sort((a, b) => (verifyToFinding.get(a.id) ?? 999) - (verifyToFinding.get(b.id) ?? 999));

  // 最大列高，用于各列垂直居中对齐（折列后按实际行数）
  const maxRows = Math.max(...[...cols.values()].map((c) => Math.min(c.length, COL_WRAP)), 1);

  const pos = new Map<string, { x: number; y: number }>();
  const orderedCols = [...cols.entries()].sort(([a], [b]) => a - b);
  let cursorX = COL_START_X;
  for (const [, list] of orderedCols) {
    const rows = Math.min(list.length, COL_WRAP);
    const subCols = Math.max(1, Math.ceil(list.length / COL_WRAP));
    const offset = ((maxRows - rows) * ROW_GAP) / 2;
    list.forEach((n, i) => {
      const subCol = Math.floor(i / COL_WRAP);
      const row = i % COL_WRAP;
      pos.set(n.id, {
        x: cursorX + subCol * SUB_COL_STEP,
        y: TOP + offset + row * ROW_GAP,
      });
    });
    cursorX += (subCols - 1) * SUB_COL_STEP + NODE_W + COL_GAP;
  }
  return pos;
}
