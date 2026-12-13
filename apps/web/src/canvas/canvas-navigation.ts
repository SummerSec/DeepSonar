import type { Edge, Node } from "@xyflow/react";
import type { CanvasNode } from "../api";

export type CanvasInteractionMode = "trackpad" | "mouse";
export type CanvasFilterDisplayMode = "locate" | "isolate";
export type TreeNavDirection = "left" | "right" | "up" | "down";

export const CANVAS_INTERACTION_MODE_KEY = "deepsonar:canvas-interaction-mode";

/** 默认采用触控板双指平移模式；用户可一键切回鼠标滚轮缩放模式并持久化。 */
export function readCanvasInteractionMode(): CanvasInteractionMode {
  try {
    const raw = globalThis.localStorage?.getItem(CANVAS_INTERACTION_MODE_KEY);
    return raw === "mouse" ? "mouse" : "trackpad";
  } catch {
    return "trackpad";
  }
}

export function writeCanvasInteractionMode(mode: CanvasInteractionMode): void {
  try {
    globalThis.localStorage?.setItem(CANVAS_INTERACTION_MODE_KEY, mode);
  } catch {
    /* quota / private mode */
  }
}

export type ViewportState = { x: number; y: number; zoom: number };

/**
 * 展开或收起节点触发重排后，按被操作节点的新旧坐标差平移视口，
 * 保证该节点在屏幕上的绝对像素位置原地不动。
 */
export function computeAnchorViewportOffset(
  oldPos: { x: number; y: number },
  newPos: { x: number; y: number },
  viewport: ViewportState,
): ViewportState {
  const dx = newPos.x - oldPos.x;
  const dy = newPos.y - oldPos.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return viewport;
  return {
    x: viewport.x - dx * viewport.zoom,
    y: viewport.y - dy * viewport.zoom,
    zoom: viewport.zoom,
  };
}

export type CausalLineage = {
  nodeId: string;
  ancestorNodeIds: Set<string>;
  descendantNodeIds: Set<string>;
  chainNodeIds: Set<string>;
  chainEdgeIds: Set<string>;
};

/**
 * 沿有向边同时追踪上游根因路径与下游派生子树，返回整条因果链节点与边集合。
 */
export function computeCausalLineage(
  nodeId: string | null | undefined,
  edges: ReadonlyArray<Pick<Edge, "id" | "source" | "target">>,
): CausalLineage | null {
  if (!nodeId) return null;
  const incoming = new Map<string, Array<Pick<Edge, "id" | "source" | "target">>>();
  const outgoing = new Map<string, Array<Pick<Edge, "id" | "source" | "target">>>();
  for (const edge of edges) {
    const inList = incoming.get(edge.target);
    if (inList) inList.push(edge);
    else incoming.set(edge.target, [edge]);
    const outList = outgoing.get(edge.source);
    if (outList) outList.push(edge);
    else outgoing.set(edge.source, [edge]);
  }

  const ancestorNodeIds = new Set<string>();
  const descendantNodeIds = new Set<string>();
  const chainEdgeIds = new Set<string>();

  const upVisited = new Set<string>([nodeId]);
  const upQueue = [nodeId];
  let head = 0;
  while (head < upQueue.length) {
    const cur = upQueue[head++]!;
    for (const edge of incoming.get(cur) ?? []) {
      chainEdgeIds.add(edge.id);
      if (upVisited.has(edge.source)) continue;
      upVisited.add(edge.source);
      ancestorNodeIds.add(edge.source);
      upQueue.push(edge.source);
    }
  }

  const downVisited = new Set<string>([nodeId]);
  const downQueue = [nodeId];
  head = 0;
  while (head < downQueue.length) {
    const cur = downQueue[head++]!;
    for (const edge of outgoing.get(cur) ?? []) {
      chainEdgeIds.add(edge.id);
      if (downVisited.has(edge.target)) continue;
      downVisited.add(edge.target);
      descendantNodeIds.add(edge.target);
      downQueue.push(edge.target);
    }
  }

  const chainNodeIds = new Set<string>([nodeId, ...ancestorNodeIds, ...descendantNodeIds]);
  return { nodeId, ancestorNodeIds, descendantNodeIds, chainNodeIds, chainEdgeIds };
}

export type BreadcrumbItem = {
  id: string;
  title: string;
  nodeType: CanvasNode["node_type"];
};

/**
 * 按最短父路径构建从 root（或最远可达祖先）到当前选中节点的因果面包屑。
 */
export function computeCausalBreadcrumb(
  targetId: string | null | undefined,
  nodes: ReadonlyArray<Pick<CanvasNode, "id" | "title" | "node_type">>,
  edges: ReadonlyArray<{ from_node_id: string; to_node_id: string }>,
): BreadcrumbItem[] {
  if (!targetId) return [];
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const target = nodeById.get(targetId);
  if (!target) return [];

  const parentsOf = new Map<string, string[]>();
  for (const edge of edges) {
    if (!nodeById.has(edge.from_node_id) || !nodeById.has(edge.to_node_id)) continue;
    // 跳过指向 root 的收敛回边，避免最短路径绕回循环
    if (nodeById.get(edge.to_node_id)?.node_type === "root") continue;
    const list = parentsOf.get(edge.to_node_id);
    if (list) list.push(edge.from_node_id);
    else parentsOf.set(edge.to_node_id, [edge.from_node_id]);
  }

  // 从目标反向 BFS 寻找最短到达 root（或无父祖先）的路径
  const childStep = new Map<string, string>();
  const visited = new Set<string>([targetId]);
  const queue = [targetId];
  let head = 0;
  let anchor = targetId;

  while (head < queue.length) {
    const cur = queue[head++]!;
    const curNode = nodeById.get(cur);
    if (curNode?.node_type === "root") {
      anchor = cur;
      break;
    }
    const parents = parentsOf.get(cur) ?? [];
    if (parents.length === 0) {
      anchor = cur;
      continue;
    }
    for (const parentId of parents) {
      if (visited.has(parentId)) continue;
      visited.add(parentId);
      childStep.set(parentId, cur);
      queue.push(parentId);
      anchor = parentId;
    }
  }

  const trail: BreadcrumbItem[] = [];
  let cursor: string | undefined = anchor;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const item = nodeById.get(cursor);
    if (item) {
      trail.push({
        id: item.id,
        title: item.node_type === "human" ? "人工请求" : item.title,
        nodeType: item.node_type,
      });
    }
    if (cursor === targetId) break;
    cursor = childStep.get(cursor);
  }
  return trail.length > 0 && trail[trail.length - 1]?.id === targetId
    ? trail
    : [{ id: target.id, title: target.node_type === "human" ? "人工请求" : target.title, nodeType: target.node_type }];
}

/**
 * 思维导图式方向键树导航：
 * - left：跳到可见父节点（若多父则取纵坐标最近）
 * - right：跳到第一个可见子节点（按纵坐标自上而下）
 * - up / down：在同父兄弟节点间按纵坐标上下切换
 */
export function resolveTreeNavTarget(
  currentId: string | null | undefined,
  direction: TreeNavDirection,
  nodes: ReadonlyArray<Pick<Node, "id" | "position">>,
  edges: ReadonlyArray<Pick<Edge, "source" | "target">>,
): string | null {
  if (nodes.length === 0) return null;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  if (!currentId || !nodeById.has(currentId)) {
    // 尚无焦点时按从左到右、从上到下选中首节点（通常为 root）
    const first = [...nodes].sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y)[0];
    return first?.id ?? null;
  }

  const curPos = nodeById.get(currentId)!.position;
  const sortByY = (ids: string[]) =>
    [...new Set(ids)]
      .filter((id) => nodeById.has(id))
      .sort((a, b) => nodeById.get(a)!.position.y - nodeById.get(b)!.position.y || a.localeCompare(b));

  const parents = sortByY(edges.filter((e) => e.target === currentId && e.source !== currentId).map((e) => e.source));
  const children = sortByY(edges.filter((e) => e.source === currentId && e.target !== currentId).map((e) => e.target));

  if (direction === "left") {
    if (parents.length === 0) return null;
    return parents.reduce((best, id) => {
      const bestDist = Math.abs(nodeById.get(best)!.position.y - curPos.y);
      const curDist = Math.abs(nodeById.get(id)!.position.y - curPos.y);
      return curDist < bestDist ? id : best;
    });
  }

  if (direction === "right") {
    return children[0] ?? null;
  }

  // up / down：收集同父兄弟；若无父则收集同层无父节点
  let siblings: string[];
  if (parents.length > 0) {
    const primaryParent = parents[0]!;
    siblings = sortByY(edges.filter((e) => e.source === primaryParent && e.target !== primaryParent).map((e) => e.target));
  } else {
    const hasParent = new Set(edges.filter((e) => e.source !== e.target).map((e) => e.target));
    siblings = sortByY(nodes.filter((n) => !hasParent.has(n.id)).map((n) => n.id));
  }
  const index = siblings.indexOf(currentId);
  if (index < 0 || siblings.length <= 1) return null;
  const nextIndex = direction === "up"
    ? (index - 1 + siblings.length) % siblings.length
    : (index + 1) % siblings.length;
  return siblings[nextIndex] ?? null;
}

export type CanvasAttentionTargets = {
  runningIds: string[];
  humanIds: string[];
};

const ACTIVE_EXECUTION_STATUS = new Set(["running", "claimed", "provisioning", "generating"]);
const TERMINAL_HUMAN_STATUS = new Set(["resolved", "answered", "expired", "ignored", "cancelled", "closed", "done", "succeeded"]);

export function collectAttentionTargets(
  nodes: ReadonlyArray<CanvasNode>,
): CanvasAttentionTargets {
  const runningIds: string[] = [];
  const humanIds: string[] = [];
  for (const node of nodes) {
    const status = node.status ?? "";
    const verifyStatus = String(node.body_json?.verify_status ?? "");
    const openHumanGate = node.node_type === "human" && !TERMINAL_HUMAN_STATUS.has(status);
    const needsHuman =
      openHumanGate ||
      status === "waiting_human" ||
      verifyStatus === "needs_human" ||
      node.verification_status === "needs_human";
    if (needsHuman) humanIds.push(node.id);
    const isExecutableNode = node.node_type === "job" || node.node_type === "intent" || node.node_type === "report";
    if (isExecutableNode && ACTIVE_EXECUTION_STATUS.has(status)) {
      runningIds.push(node.id);
    }
  }
  return { runningIds, humanIds };
}

export type DoubleClickNodeAction = "expand" | "collapse" | "leaf";

/**
 * 判定双击普通节点的动作：
 * - 无子节点：叶子节点（居中并打开详情）
 * - 有子节点且处于手动折叠或存在未显示子节点：展开
 * - 有子节点且全部已显示：收起
 */
export function resolveDoubleClickAction(
  nodeId: string,
  outgoing: ReadonlyMap<string, readonly string[]>,
  visibleNodeIds: ReadonlySet<string>,
  collapsedIds: ReadonlySet<string>,
): DoubleClickNodeAction {
  const children = outgoing.get(nodeId) ?? [];
  if (children.length === 0) return "leaf";
  if (collapsedIds.has(nodeId)) return "expand";
  const hasHiddenChild = children.some((childId) => !visibleNodeIds.has(childId));
  return hasHiddenChild ? "expand" : "collapse";
}

/**
 * 在定位模式下，将命中的真实节点 ID 映射到当前画布上的 DOM 节点 ID（包含把命中成员折拢在内的聚合簇）。
 */
export function resolveLocateVisualMatches(
  matchedIds: readonly string[],
  visibleNodeIds: ReadonlySet<string>,
  clusters: ReadonlyArray<{ id: string; memberIds: readonly string[] }>,
): { visualMatchIds: Set<string>; memberToCluster: Map<string, string> } {
  const memberToCluster = new Map<string, string>();
  for (const cluster of clusters) {
    for (const memberId of cluster.memberIds) {
      memberToCluster.set(memberId, cluster.id);
    }
  }
  const visualMatchIds = new Set<string>();
  for (const id of matchedIds) {
    if (visibleNodeIds.has(id)) {
      visualMatchIds.add(id);
    } else {
      const clusterId = memberToCluster.get(id);
      if (clusterId && visibleNodeIds.has(clusterId)) {
        visualMatchIds.add(clusterId);
      }
    }
  }
  return { visualMatchIds, memberToCluster };
}
