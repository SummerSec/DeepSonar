import type { CanvasEdge, CanvasNode } from "./api";

/**
 * 图深度：从 root 出发 BFS 最短路径。
 * root 深度 = 1；直接后继 = 2；……
 * 有环时每个节点只取首次到达深度；不可达节点挂到 max+1。
 */
export function computeNodeDepths(
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  prebuiltOutgoing?: Map<string, string[]>,
): Map<string, number> {
  const outgoing = prebuiltOutgoing ?? buildOutgoing(edges, nodes);
  const depth = new Map<string, number>();
  const queue: string[] = [];

  for (const n of nodes) {
    if (n.node_type === "root") {
      depth.set(n.id, 1);
      queue.push(n.id);
    }
  }

  // 无 root 时全体视为深度 1，避免整图被藏掉
  if (queue.length === 0) {
    for (const n of nodes) depth.set(n.id, 1);
    return depth;
  }

  let head = 0;
  while (head < queue.length) {
    const id = queue[head++]!;
    const d = depth.get(id)!;
    for (const to of outgoing.get(id) ?? []) {
      if (depth.has(to)) continue;
      depth.set(to, d + 1);
      queue.push(to);
    }
  }

  let maxD = 1;
  for (const d of depth.values()) maxD = Math.max(maxD, d);
  for (const n of nodes) {
    if (!depth.has(n.id)) depth.set(n.id, maxD + 1);
  }
  return depth;
}

/** 默认只展示前 3 层（depth 1–3） */
export const DEFAULT_MAX_DEPTH = 3;
/** 每个父节点默认揭开的直接后继数；其余按「再显示」分层加载 */
export const DEFAULT_CHILD_LIMIT = 12;
export const CHILD_REVEAL_STEP = 12;
/** Initial readable projection budget; depth alone does not bound shallow, bushy graphs. */
export const DEFAULT_VISIBLE_NODE_BUDGET = 24;
export const VISIBLE_NODE_REVEAL_STEP = 24;
/** React Flow 一次挂载上限，避免筛选命中整图时主线程卡死 */
export const MAX_RENDERED_NODES = 180;

export function nextVisibleNodeBudget(
  current: number,
  available: number,
  maximum = MAX_RENDERED_NODES,
): number {
  const ceiling = Math.min(Math.max(0, Math.trunc(available)), Math.max(1, Math.trunc(maximum)));
  return Math.min(ceiling, Math.max(1, Math.trunc(current)) + VISIBLE_NODE_REVEAL_STEP);
}

export function childLimitFor(parentId: string, extraByParent: ReadonlyMap<string, number>): number {
  return DEFAULT_CHILD_LIMIT + (extraByParent.get(parentId) ?? 0);
}

export function maxDepthOf(depths: Map<string, number>): number {
  let max = 1;
  for (const d of depths.values()) max = Math.max(max, d);
  return max;
}

export function buildOutgoing(edges: CanvasEdge[], nodes: readonly CanvasNode[] = []): Map<string, string[]> {
  const grouped = new Map<string, CanvasEdge[]>();
  const nodeRank = new Map(nodes.map((node, index) => [node.id, index]));
  for (const e of edges) {
    const list = grouped.get(e.from_node_id);
    if (list) list.push(e);
    else grouped.set(e.from_node_id, [e]);
  }
  const outgoing = new Map<string, string[]>();
  for (const [from, list] of grouped) {
    // The Canvas API returns nodes in stable creation order. Preserve that
    // causal order for siblings, then use durable ids as deterministic ties;
    // never inherit arbitrary edge array order.
    list.sort((a, b) =>
      (nodeRank.get(a.to_node_id) ?? Number.MAX_SAFE_INTEGER) -
        (nodeRank.get(b.to_node_id) ?? Number.MAX_SAFE_INTEGER) ||
      a.to_node_id.localeCompare(b.to_node_id) ||
      a.id.localeCompare(b.id),
    );
    outgoing.set(from, list.map((edge) => edge.to_node_id));
  }
  return outgoing;
}

export function countDirectChildren(nodeId: string, outgoing: Map<string, string[]>): number {
  return outgoing.get(nodeId)?.length ?? 0;
}

/**
 * 节点是否「有效展开」（其后继是否可被揭开）：
 * - 用户强制收起 → false
 * - 用户强制展开 → true
 * - 否则 depth < maxDepth 时默认展开（保证默认可见到 depth=maxDepth）
 *
 * 例：maxDepth=3 → depth 1、2 默认展开，depth 3 默认收起（后继 depth≥4 隐藏）。
 */
export function isEffectivelyExpanded(
  id: string,
  depth: number,
  maxDepth: number,
  expandedIds: ReadonlySet<string>,
  collapsedIds: ReadonlySet<string>,
): boolean {
  if (collapsedIds.has(id)) return false;
  if (expandedIds.has(id)) return true;
  return depth < maxDepth;
}

/**
 * 收集由用户手动展开（或父节点「再显示」）在当前可见子图中额外揭开的直接子节点，
 * 仅作派生临时预算，不永久改写全局 visibleNodeBudget；收起父节点或祖先时自动归还。
 */
export function collectManualExpandRevealIds(
  expandedIds: ReadonlySet<string>,
  visibleIds: ReadonlySet<string>,
  depths: ReadonlyMap<string, number>,
  maxDepth: number,
  outgoing: ReadonlyMap<string, string[]>,
  extraByParent: ReadonlyMap<string, number>,
): Set<string> {
  const revealed = new Set<string>();
  for (const parentId of expandedIds) {
    if (!visibleIds.has(parentId)) continue;
    const children = outgoing.get(parentId) ?? [];
    if (children.length === 0) continue;
    const limit = childLimitFor(parentId, extraByParent);
    const parentDepth = depths.get(parentId) ?? 1;
    if (parentDepth >= maxDepth) {
      for (const childId of children.slice(0, limit)) {
        // 排除指向浅层/根节点的回边与横边，避免已默认可见节点重复占用派生预算
        if (visibleIds.has(childId) && (depths.get(childId) ?? 1) > maxDepth) {
          revealed.add(childId);
        }
      }
    } else {
      const extra = extraByParent.get(parentId) ?? 0;
      if (extra > 0) {
        for (const childId of children.slice(DEFAULT_CHILD_LIMIT, limit)) {
          if (visibleIds.has(childId)) revealed.add(childId);
        }
      }
    }
  }
  return revealed;
}

export function effectiveVisibleNodeBudget(
  baseBudget: number,
  expandedIds: ReadonlySet<string>,
  visibleIds: ReadonlySet<string>,
  depths: ReadonlyMap<string, number>,
  maxDepth: number,
  outgoing: ReadonlyMap<string, string[]>,
  extraByParent: ReadonlyMap<string, number>,
  maximum = MAX_RENDERED_NODES,
): number {
  const safeBase = Math.max(1, Math.trunc(baseBudget));
  const safeMax = Math.max(1, Math.trunc(maximum));
  const revealed = collectManualExpandRevealIds(
    expandedIds,
    visibleIds,
    depths,
    maxDepth,
    outgoing,
    extraByParent,
  );
  return Math.min(safeMax, safeBase + revealed.size);
}

export function collectExpandedPriorityIds(
  expandedIds: ReadonlySet<string>,
  outgoing: ReadonlyMap<string, string[]>,
  childLimitForParent?: (parentId: string) => number,
): Set<string> {
  const priority = new Set<string>();
  for (const parentId of expandedIds) {
    priority.add(parentId);
    const children = outgoing.get(parentId) ?? [];
    const limit = childLimitForParent?.(parentId);
    const capped = limit == null || children.length <= limit ? children : children.slice(0, limit);
    for (const childId of capped) priority.add(childId);
  }
  return priority;
}

/**
 * 从 root 出发：仅当父节点有效展开时揭开直接后继。
 * 任意有后继的节点都可被用户展开/收起，覆盖默认深度行为。
 * `childLimitForParent` 存在时按边序截取直接后继（分层加载），缺省则揭开全部。
 */
export function computeVisibleIds(
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  depths: Map<string, number>,
  maxDepth: number,
  expandedIds: ReadonlySet<string>,
  collapsedIds: ReadonlySet<string>,
  childLimitForParent?: (parentId: string) => number,
  prebuiltOutgoing?: Map<string, string[]>,
): Set<string> {
  const outgoing = prebuiltOutgoing ?? buildOutgoing(edges, nodes);
  const visible = new Set<string>();
  const queue: string[] = [];

  const seeds = nodes.filter((n) => n.node_type === "root");
  if (seeds.length === 0) {
    // 无 root：露出 depth 最小的一层作为入口
    let minD = Infinity;
    for (const n of nodes) minD = Math.min(minD, depths.get(n.id) ?? 1);
    for (const n of nodes) {
      if ((depths.get(n.id) ?? 1) === minD) {
        visible.add(n.id);
        queue.push(n.id);
      }
    }
  } else {
    for (const n of seeds) {
      visible.add(n.id);
      queue.push(n.id);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const id = queue[head++]!;
    const d = depths.get(id) ?? 1;
    if (!isEffectivelyExpanded(id, d, maxDepth, expandedIds, collapsedIds)) continue;
    const children = outgoing.get(id) ?? [];
    const limit = childLimitForParent?.(id);
    const capped = limit == null || children.length <= limit ? children : children.slice(0, limit);
    for (const to of capped) {
      if (visible.has(to)) continue;
      visible.add(to);
      queue.push(to);
    }
  }

  return visible;
}

export function remainingCappedChildren(
  parentId: string,
  outgoing: Map<string, string[]>,
  limit: number,
): number {
  const total = outgoing.get(parentId)?.length ?? 0;
  return Math.max(0, total - Math.max(0, Math.trunc(limit)));
}

/** 筛选命中过大时保留 root、手动展开优先集与浅层，截断其余深层。 */
export function capRenderedIds(
  ids: ReadonlySet<string>,
  nodes: CanvasNode[],
  depths: Map<string, number>,
  max: number,
  priorityIds?: ReadonlySet<string>,
): { ids: Set<string>; truncated: number } {
  if (ids.size <= max) return { ids: new Set(ids), truncated: 0 };
  const nodeRank = new Map(nodes.map((node, index) => [node.id, index]));
  const ordered = nodes
    .filter((node) => ids.has(node.id))
    .sort((a, b) => {
      if (a.node_type === "root" && b.node_type !== "root") return -1;
      if (b.node_type === "root" && a.node_type !== "root") return 1;
      if (priorityIds && priorityIds.size > 0) {
        const aPriority = priorityIds.has(a.id) ? 0 : 1;
        const bPriority = priorityIds.has(b.id) ? 0 : 1;
        if (aPriority !== bPriority) return aPriority - bPriority;
      }
      return (depths.get(a.id) ?? 99) - (depths.get(b.id) ?? 99) ||
        (nodeRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (nodeRank.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id);
    });
  return {
    ids: new Set(ordered.slice(0, max).map((node) => node.id)),
    truncated: ids.size - max,
  };
}
