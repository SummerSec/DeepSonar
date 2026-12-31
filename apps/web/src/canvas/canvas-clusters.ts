import type { CanvasEdge, CanvasNode } from "../api";
import { LIVE_STATUS, semanticNodeKind, type SemanticNodeKind } from "../nodes";

/** 同父节点下同类可折拢节点超过该阈值时，自动收拢为语义聚合簇。 */
export const CLUSTER_THRESHOLD = 4;

export type ClusterSummaryBadge = {
  label: string;
  count: number;
  tone: "critical" | "high" | "medium" | "low" | "verified" | "muted";
};

export type CanvasClusterGroup = {
  id: string;
  parentId: string;
  groupKind: SemanticNodeKind;
  edgeType: CanvasEdge["edge_type"];
  memberIds: string[];
  hiddenDescendantIds: string[];
  totalHiddenCount: number;
  badges: ClusterSummaryBadge[];
};

export type ClusterProjectionResult = {
  /** 保留直接渲染的真实节点（已去除折入簇的节点与独占后代） */
  nodes: CanvasNode[];
  /** 保留直接渲染的真实边（已去除折入簇的边） */
  edges: CanvasEdge[];
  /** 当前生效的语义聚合簇列表 */
  clusters: CanvasClusterGroup[];
  /** 当前被簇收拢的真实节点总数（含独占后代） */
  clusteredNodeCount: number;
};

const ALWAYS_VISIBLE_TYPES = new Set<CanvasNode["node_type"]>(["root", "human", "report"]);
const HIGH_SEVERITIES = new Set(["critical", "high"]);

/**
 * 红线规则：高危/严重、待人工介入、运行中及显式聚焦/追踪节点永远外露，不得折入聚合簇。
 */
export function isPinnedVisibleNode(
  node: CanvasNode,
  pinnedIds?: ReadonlySet<string>,
): boolean {
  if (ALWAYS_VISIBLE_TYPES.has(node.node_type)) return true;
  if (pinnedIds?.has(node.id)) return true;
  const status = node.status ?? "";
  if (LIVE_STATUS.has(status) || status === "waiting_human") return true;
  const severity = String(node.body_json?.severity ?? "").toLowerCase();
  if (HIGH_SEVERITIES.has(severity)) return true;
  if (String(node.body_json?.verify_status ?? "") === "needs_human") return true;
  if (node.verification_status === "needs_human") return true;
  return false;
}

function collectSummaryBadges(members: readonly CanvasNode[], groupKind: SemanticNodeKind): ClusterSummaryBadge[] {
  const badges: ClusterSummaryBadge[] = [];
  if (groupKind === "finding") {
    let medium = 0;
    let low = 0;
    let confirmed = 0;
    let refuted = 0;
    for (const node of members) {
      const sev = String(node.body_json?.severity ?? "").toLowerCase();
      if (sev === "medium") medium += 1;
      else if (sev === "low") low += 1;
      const vs = String(node.body_json?.verify_status ?? "");
      if (vs === "confirmed") confirmed += 1;
      else if (vs === "refuted") refuted += 1;
    }
    if (medium > 0) badges.push({ label: "中危", count: medium, tone: "medium" });
    if (low > 0) badges.push({ label: "低危", count: low, tone: "low" });
    if (confirmed > 0) badges.push({ label: "已确认", count: confirmed, tone: "verified" });
    if (refuted > 0) badges.push({ label: "已证伪", count: refuted, tone: "muted" });
  } else if (groupKind === "fact") {
    let verified = 0;
    let rejected = 0;
    let recorded = 0;
    for (const node of members) {
      if (node.verification_status === "verified") verified += 1;
      else if (node.verification_status === "rejected") rejected += 1;
      else recorded += 1;
    }
    if (verified > 0) badges.push({ label: "人工已确认", count: verified, tone: "verified" });
    if (recorded > 0) badges.push({ label: "已记录", count: recorded, tone: "muted" });
    if (rejected > 0) badges.push({ label: "已排除", count: rejected, tone: "muted" });
  } else {
    let succeeded = 0;
    let failed = 0;
    for (const node of members) {
      if (node.status === "succeeded" || node.status === "done") succeeded += 1;
      else if (node.status === "failed" || node.status === "timeout") failed += 1;
    }
    if (succeeded > 0) badges.push({ label: "已完成", count: succeeded, tone: "verified" });
    if (failed > 0) badges.push({ label: "失败", count: failed, tone: "high" });
  }
  return badges.slice(0, 3);
}

/**
 * 纯 UI 投影层语义聚合：把同父同类且超过阈值的低优先级扇出节点折叠为聚合簇。
 * 「能不能安全折拢」与「当前渲染子图截断多少」严格分离：
 * - 始终使用当前已载入的完整图关系（graphNodes / graphEdges）校验入度、独占子树与受保护后代；
 * - 即使高风险、待人工、运行中后代或共享入边落在深度/预算截断线之外，也绝不把其父分支误折进簇；
 * - 当 graphComplete=false 或边指向未载入节点（信息不足）时，保守 fail closed 不折拢。
 */
export function buildClusterProjection({
  nodes,
  edges,
  graphNodes,
  graphEdges,
  graphComplete = true,
  enabled,
  expandedClusterIds,
  pinnedIds,
  threshold = CLUSTER_THRESHOLD,
}: {
  nodes: readonly CanvasNode[];
  edges: readonly CanvasEdge[];
  graphNodes: readonly CanvasNode[];
  graphEdges: readonly CanvasEdge[];
  graphComplete?: boolean;
  enabled: boolean;
  expandedClusterIds: ReadonlySet<string>;
  pinnedIds?: ReadonlySet<string>;
  threshold?: number;
}): ClusterProjectionResult {
  if (!enabled || !graphComplete || nodes.length <= threshold + 1) {
    return {
      nodes: [...nodes],
      edges: [...edges],
      clusters: [],
      clusteredNodeCount: 0,
    };
  }

  const visibleNodeIds = new Set(nodes.map((n) => n.id));
  const visibleEdgeIds = new Set(edges.map((e) => e.id));
  const fullNodeById = new Map(graphNodes.map((n) => [n.id, n]));
  const fullIncoming = new Map<string, CanvasEdge[]>();
  const fullOutgoing = new Map<string, CanvasEdge[]>();

  // 保留指向缺失/未载入节点的边：后续在校验入度与子树时遇到缺失节点立即保守放弃折拢。
  for (const edge of graphEdges) {
    const inList = fullIncoming.get(edge.to_node_id);
    if (inList) inList.push(edge);
    else fullIncoming.set(edge.to_node_id, [edge]);
    const outList = fullOutgoing.get(edge.from_node_id);
    if (outList) outList.push(edge);
    else fullOutgoing.set(edge.from_node_id, [edge]);
  }

  // 基于完整已载入图计算单入度候选节点是否拥有安全独占子树，并返回其中当前可见的后代。
  const exclusiveSubtreeOf = (rootId: string): { safe: boolean; visibleDescendants: string[] } => {
    const visited = new Set<string>([rootId]);
    const queue = [rootId];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      for (const outEdge of fullOutgoing.get(current) ?? []) {
        const nextId = outEdge.to_node_id;
        if (visited.has(nextId)) continue;
        const nextNode = fullNodeById.get(nextId);
        // 信息不足（目标节点未载入）或后代命中保护红线（即便被深度/预算截断）时保守不折拢。
        if (!nextNode || isPinnedVisibleNode(nextNode, pinnedIds)) {
          return { safe: false, visibleDescendants: [] };
        }
        // 在完整图上校验独占性：若存在来自子树外部（含截断线外或未载入父节点）的入边，则放弃折拢。
        const inEdges = fullIncoming.get(nextId) ?? [];
        if (inEdges.some((e) => !visited.has(e.from_node_id))) {
          return { safe: false, visibleDescendants: [] };
        }
        visited.add(nextId);
        queue.push(nextId);
      }
    }
    visited.delete(rootId);
    const visibleDescendants: string[] = [];
    for (const id of visited) {
      if (visibleNodeIds.has(id)) visibleDescendants.push(id);
    }
    return { safe: true, visibleDescendants };
  };

  // 按 (parentId, semanticKind) 收集可折拢候选
  type CandidateGroup = {
    parentId: string;
    groupKind: SemanticNodeKind;
    edgeType: CanvasEdge["edge_type"];
    members: Array<{ node: CanvasNode; descendants: string[] }>;
  };
  const groups = new Map<string, CandidateGroup>();

  for (const node of nodes) {
    if (!fullNodeById.has(node.id)) continue;
    if (isPinnedVisibleNode(node, pinnedIds)) continue;
    const inEdges = fullIncoming.get(node.id) ?? [];
    if (inEdges.length !== 1) continue;
    const parentEdge = inEdges[0]!;
    if (parentEdge.from_node_id === node.id) continue;
    if (!visibleNodeIds.has(parentEdge.from_node_id) || !visibleEdgeIds.has(parentEdge.id)) continue;
    const subtree = exclusiveSubtreeOf(node.id);
    if (!subtree.safe) continue;
    const groupKind = semanticNodeKind(node);
    const key = `cluster:${parentEdge.from_node_id}:${groupKind}`;
    const existing = groups.get(key);
    if (existing) {
      existing.members.push({ node, descendants: subtree.visibleDescendants });
    } else {
      groups.set(key, {
        parentId: parentEdge.from_node_id,
        groupKind,
        edgeType: parentEdge.edge_type,
        members: [{ node, descendants: subtree.visibleDescendants }],
      });
    }
  }

  const hiddenIds = new Set<string>();
  const clusters: CanvasClusterGroup[] = [];

  for (const [clusterId, group] of groups) {
    if (group.members.length <= threshold) continue;
    if (expandedClusterIds.has(clusterId)) continue;
    // 如果该组的父节点自身也被更上层折拢，则不再重复生成子簇
    if (hiddenIds.has(group.parentId)) continue;

    const memberIds: string[] = [];
    const descendantSet = new Set<string>();
    const memberNodes: CanvasNode[] = [];
    for (const entry of group.members) {
      if (hiddenIds.has(entry.node.id)) continue;
      memberIds.push(entry.node.id);
      memberNodes.push(entry.node);
      for (const desc of entry.descendants) descendantSet.add(desc);
    }
    if (memberIds.length <= threshold) continue;

    for (const id of memberIds) hiddenIds.add(id);
    for (const id of descendantSet) hiddenIds.add(id);

    const hiddenDescendantIds = [...descendantSet];
    clusters.push({
      id: clusterId,
      parentId: group.parentId,
      groupKind: group.groupKind,
      edgeType: group.edgeType,
      memberIds,
      hiddenDescendantIds,
      totalHiddenCount: memberIds.length + hiddenDescendantIds.length,
      badges: collectSummaryBadges(memberNodes, group.groupKind),
    });
  }

  if (clusters.length === 0) {
    return {
      nodes: [...nodes],
      edges: [...edges],
      clusters: [],
      clusteredNodeCount: 0,
    };
  }

  const keptNodes = nodes.filter((node) => !hiddenIds.has(node.id));
  const keptEdges = edges.filter(
    (edge) => !hiddenIds.has(edge.from_node_id) && !hiddenIds.has(edge.to_node_id),
  );
  // 若有某簇的父节点在后序遍历中被外层簇折拢，丢弃无效孤立簇
  const keptIdSet = new Set(keptNodes.map((n) => n.id));
  const validClusters = clusters.filter((cluster) => keptIdSet.has(cluster.parentId));

  return {
    nodes: keptNodes,
    edges: keptEdges,
    clusters: validClusters,
    clusteredNodeCount: hiddenIds.size,
  };
}
