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
    let unverified = 0;
    for (const node of members) {
      if (node.verification_status === "verified") verified += 1;
      else unverified += 1;
    }
    if (verified > 0) badges.push({ label: "已核验", count: verified, tone: "verified" });
    if (unverified > 0) badges.push({ label: "待核验", count: unverified, tone: "muted" });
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
 * 不改动底层节点/边真相、不改 Hub 快照；若某个候选成员的独占后代里包含高危/活跃/聚焦节点，
 * 该成员同样保持外露，确保关键信号永不被遮蔽。
 */
export function buildClusterProjection({
  nodes,
  edges,
  enabled,
  expandedClusterIds,
  pinnedIds,
  threshold = CLUSTER_THRESHOLD,
}: {
  nodes: readonly CanvasNode[];
  edges: readonly CanvasEdge[];
  enabled: boolean;
  expandedClusterIds: ReadonlySet<string>;
  pinnedIds?: ReadonlySet<string>;
  threshold?: number;
}): ClusterProjectionResult {
  if (!enabled || nodes.length <= threshold + 1) {
    return {
      nodes: [...nodes],
      edges: [...edges],
      clusters: [],
      clusteredNodeCount: 0,
    };
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, CanvasEdge[]>();
  const outgoing = new Map<string, CanvasEdge[]>();
  for (const edge of edges) {
    if (!nodeById.has(edge.from_node_id) || !nodeById.has(edge.to_node_id)) continue;
    const inList = incoming.get(edge.to_node_id);
    if (inList) inList.push(edge);
    else incoming.set(edge.to_node_id, [edge]);
    const outList = outgoing.get(edge.from_node_id);
    if (outList) outList.push(edge);
    else outgoing.set(edge.from_node_id, [edge]);
  }

  // 计算某个单入度候选节点的独占后代集合（所有入边均来自当前子树且子树中无 pinned 节点）。
  const exclusiveSubtreeOf = (rootId: string): { safe: boolean; descendants: string[] } => {
    const visited = new Set<string>([rootId]);
    const queue = [rootId];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      for (const outEdge of outgoing.get(current) ?? []) {
        const nextId = outEdge.to_node_id;
        if (visited.has(nextId)) continue;
        const nextNode = nodeById.get(nextId);
        if (!nextNode || isPinnedVisibleNode(nextNode, pinnedIds)) {
          return { safe: false, descendants: [] };
        }
        // 只允许独占子树（外部有其他父边指向 nextId 时放弃收拢，避免断链）
        const inEdges = incoming.get(nextId) ?? [];
        if (inEdges.some((e) => !visited.has(e.from_node_id))) {
          return { safe: false, descendants: [] };
        }
        visited.add(nextId);
        queue.push(nextId);
      }
    }
    visited.delete(rootId);
    return { safe: true, descendants: [...visited] };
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
    if (isPinnedVisibleNode(node, pinnedIds)) continue;
    const inEdges = incoming.get(node.id) ?? [];
    if (inEdges.length !== 1) continue;
    const parentEdge = inEdges[0]!;
    if (parentEdge.from_node_id === node.id) continue;
    const subtree = exclusiveSubtreeOf(node.id);
    if (!subtree.safe) continue;
    const groupKind = semanticNodeKind(node);
    const key = `cluster:${parentEdge.from_node_id}:${groupKind}`;
    const existing = groups.get(key);
    if (existing) {
      existing.members.push({ node, descendants: subtree.descendants });
    } else {
      groups.set(key, {
        parentId: parentEdge.from_node_id,
        groupKind,
        edgeType: parentEdge.edge_type,
        members: [{ node, descendants: subtree.descendants }],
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
