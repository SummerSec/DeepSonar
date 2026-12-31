import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { CanvasData, CanvasEdge, CanvasNode } from "./api";
import { buildClusterProjection, CLUSTER_THRESHOLD, isPinnedVisibleNode } from "./canvas/canvas-clusters";
import { applyCanvasLodAttr, LOD_MACRO_MAX_ZOOM, LOD_MEDIUM_MAX_ZOOM, resolveCanvasLod } from "./canvas/canvas-lod";
import { clusterEdgeId, toFlow } from "./canvas/canvas-projection";
import { nodeDimensionsFor, nodeTierFor } from "./canvas/elk-graph";
import { EDGE_FAMILY_META, edgeVisualFamily } from "./edge-style";

function makeNode(
  id: string,
  node_type: CanvasNode["node_type"] = "fact",
  overrides: Partial<CanvasNode> = {},
): CanvasNode {
  return {
    id,
    node_type,
    title: id,
    body_json: {},
    x: 0,
    y: 0,
    w: 240,
    h: 120,
    status: "succeeded",
    verification_status: node_type === "fact" ? "unverified" : null,
    job_id: null,
    updated_at: "",
    ...overrides,
  };
}

function makeEdge(from: string, to: string, edge_type: CanvasEdge["edge_type"] = "produces"): CanvasEdge {
  return { id: `${from}->${to}`, from_node_id: from, to_node_id: to, edge_type };
}

test("node tiers and dimensions separate primary skeleton, findings, compact leaves, and clusters", () => {
  const rootDims = nodeDimensionsFor(makeNode("r", "root"));
  const findingDims = nodeDimensionsFor(makeNode("f", "finding"));
  const factDims = nodeDimensionsFor(makeNode("fa", "fact"));
  const verifyDims = nodeDimensionsFor(makeNode("v", "job", { body_json: { type: "verify_finding" } }));
  const clusterDims = nodeDimensionsFor({ node_type: "cluster" as unknown as CanvasNode["node_type"] });

  assert.equal(rootDims.tier, "primary");
  assert.equal(rootDims.width, 280);
  assert.equal(findingDims.tier, "finding");
  assert.equal(findingDims.width, 280);
  assert.equal(factDims.tier, "compact");
  assert.ok(factDims.width < rootDims.width && factDims.height < rootDims.height);
  assert.equal(verifyDims.tier, "compact");
  assert.equal(nodeTierFor(makeNode("h", "job", { body_json: { type: "hub_reason" } })), "primary");
  assert.equal(clusterDims.tier, "cluster");
});

test("semantic clusters fold >4 low-priority siblings while keeping critical, high, needs_human, and running visible", () => {
  const intent = makeNode("intent-1", "intent");
  const crit = makeNode("find-crit", "finding", { body_json: { severity: "critical", verify_status: "pending" } });
  const high = makeNode("find-high", "finding", { body_json: { severity: "high", verify_status: "confirmed" } });
  const needsHuman = makeNode("find-nh", "finding", { body_json: { severity: "low", verify_status: "needs_human" } });
  const live = makeNode("find-live", "finding", { status: "running", body_json: { severity: "low" } });
  const lows = Array.from({ length: 6 }, (_, i) =>
    makeNode(`find-low-${i}`, "finding", { body_json: { severity: i % 2 === 0 ? "medium" : "low", verify_status: "confirmed" } }),
  );
  const lowVerifies = lows.map((f, i) =>
    makeNode(`verify-${i}`, "job", { status: "succeeded", body_json: { type: "verify_finding" } }),
  );

  const nodes = [intent, crit, high, needsHuman, live, ...lows, ...lowVerifies];
  const edges = [
    makeEdge("intent-1", crit.id),
    makeEdge("intent-1", high.id),
    makeEdge("intent-1", needsHuman.id),
    makeEdge("intent-1", live.id),
    ...lows.map((f) => makeEdge("intent-1", f.id)),
    ...lows.map((f, i) => makeEdge(f.id, lowVerifies[i]!.id, "verifies")),
  ];

  assert.equal(CLUSTER_THRESHOLD, 4);
  assert.equal(isPinnedVisibleNode(crit), true);
  assert.equal(isPinnedVisibleNode(high), true);
  assert.equal(isPinnedVisibleNode(needsHuman), true);
  assert.equal(isPinnedVisibleNode(live), true);
  assert.equal(isPinnedVisibleNode(lows[0]!), false);

  const projected = buildClusterProjection({
    nodes,
    edges,
    graphNodes: nodes,
    graphEdges: edges,
    enabled: true,
    expandedClusterIds: new Set(),
  });
  assert.equal(projected.clusters.length, 1);
  const cluster = projected.clusters[0]!;
  assert.equal(cluster.memberIds.length, 6);
  assert.equal(cluster.hiddenDescendantIds.length, 6);
  assert.equal(cluster.totalHiddenCount, 12);
  assert.equal(projected.clusteredNodeCount, 12);

  const keptIds = new Set(projected.nodes.map((n) => n.id));
  assert.equal(keptIds.has("intent-1"), true);
  assert.equal(keptIds.has(crit.id), true);
  assert.equal(keptIds.has(high.id), true);
  assert.equal(keptIds.has(needsHuman.id), true);
  assert.equal(keptIds.has(live.id), true);
  assert.equal(keptIds.has("find-low-0"), false);
  assert.equal(keptIds.has("verify-0"), false);

  // 展开该簇后恢复全部原始节点与边。
  const expanded = buildClusterProjection({
    nodes,
    edges,
    graphNodes: nodes,
    graphEdges: edges,
    enabled: true,
    expandedClusterIds: new Set([cluster.id]),
  });
  assert.equal(expanded.clusters.length, 0);
  assert.equal(expanded.nodes.length, nodes.length);
  assert.equal(expanded.edges.length, edges.length);
});

test("semantic clusters keep any branch visible if its exclusive descendant is running or pinned", () => {
  const intent = makeNode("intent-1", "intent");
  const lows = Array.from({ length: 5 }, (_, i) =>
    makeNode(`find-low-${i}`, "finding", { body_json: { severity: "low" } }),
  );
  const runningVerify = makeNode("verify-live", "job", { status: "running", body_json: { type: "verify_finding" } });
  const nodes = [intent, ...lows, runningVerify];
  const edges = [
    ...lows.map((f) => makeEdge("intent-1", f.id)),
    makeEdge("find-low-0", runningVerify.id, "verifies"),
  ];
  // 剔除包含运行中后代的 find-low-0 后，剩余 4 个低危节点未超阈值 4，整组不折拢。
  const projected = buildClusterProjection({
    nodes,
    edges,
    graphNodes: nodes,
    graphEdges: edges,
    enabled: true,
    expandedClusterIds: new Set(),
  });
  assert.equal(projected.clusters.length, 0);
  assert.equal(projected.nodes.some((n) => n.id === runningVerify.id), true);
});

test("semantic clusters evaluate protection and shared edges on the complete loaded graph even when truncated", () => {
  const root = makeNode("root", "root");
  const hub = makeNode("hub", "job", { status: "running", body_json: { type: "hub_reason" } });
  const truncatedOtherParent = makeNode("other-hidden", "intent");
  const intents = Array.from({ length: 8 }, (_, i) => makeNode(`intent-${i}`, "intent"));
  const hiddenCrit = makeNode("hidden-crit", "finding", { body_json: { severity: "critical" } });
  const hiddenNeedsHuman = makeNode("hidden-nh", "finding", { body_json: { severity: "low", verify_status: "needs_human" } });
  const sharedChild = makeNode("shared-fact", "fact");
  const safeHiddenChild = makeNode("safe-fact", "fact");

  const fullNodes = [
    root,
    hub,
    truncatedOtherParent,
    ...intents,
    hiddenCrit,
    hiddenNeedsHuman,
    sharedChild,
    safeHiddenChild,
  ];
  const fullEdges = [
    makeEdge("root", "hub", "child"),
    makeEdge("root", truncatedOtherParent.id, "child"),
    ...intents.map((item) => makeEdge("hub", item.id, "child")),
    // intent-0 / intent-1 拥有位于截断线之外的高危/待人工后代
    makeEdge("intent-0", hiddenCrit.id, "produces"),
    makeEdge("intent-1", hiddenNeedsHuman.id, "produces"),
    // intent-2 拥有被截断父节点共享的后代，且该共享边不在当前渲染子图中
    makeEdge("intent-2", sharedChild.id, "produces"),
    makeEdge(truncatedOtherParent.id, sharedChild.id, "produces"),
    // intent-3 仅拥有低风险独占隐藏后代（仍可安全折拢）
    makeEdge("intent-3", safeHiddenChild.id, "produces"),
  ];

  // 模拟深度/预算截断后的当前渲染子图：只保留 root、hub 与 8 个 intent，截掉所有 depth-4 与 other-hidden。
  const renderedNodes = [root, hub, ...intents];
  const renderedIds = new Set(renderedNodes.map((n) => n.id));
  const renderedEdges = fullEdges.filter((e) => renderedIds.has(e.from_node_id) && renderedIds.has(e.to_node_id));

  const projected = buildClusterProjection({
    nodes: renderedNodes,
    edges: renderedEdges,
    graphNodes: fullNodes,
    graphEdges: fullEdges,
    enabled: true,
    expandedClusterIds: new Set(),
  });

  const keptIds = new Set(projected.nodes.map((n) => n.id));
  assert.equal(keptIds.has("intent-0"), true, "branch with truncated critical descendant must not fold");
  assert.equal(keptIds.has("intent-1"), true, "branch with truncated needs_human descendant must not fold");
  assert.equal(keptIds.has("intent-2"), true, "branch sharing a descendant with a truncated parent must not fold");
  assert.equal(projected.clusters.length, 1);
  assert.deepEqual(
    projected.clusters[0]!.memberIds,
    ["intent-3", "intent-4", "intent-5", "intent-6", "intent-7"],
  );

  // 信息不足时（graphComplete=false 或边指向未载入节点）必须保守不折拢。
  const incomplete = buildClusterProjection({
    nodes: renderedNodes,
    edges: renderedEdges,
    graphNodes: fullNodes,
    graphEdges: fullEdges,
    graphComplete: false,
    enabled: true,
    expandedClusterIds: new Set(),
  });
  assert.equal(incomplete.clusters.length, 0);

  const dangling = buildClusterProjection({
    nodes: renderedNodes,
    edges: renderedEdges,
    graphNodes: fullNodes,
    graphEdges: [...fullEdges, makeEdge("intent-3", "unloaded-node-999", "produces")],
    enabled: true,
    expandedClusterIds: new Set(),
  });
  assert.equal(dangling.clusters.length, 0, "dangling edge to unloaded node leaves only 4 safe siblings, must not fold");
});

test("toFlow materializes cluster nodes and edges alongside real topology", () => {
  const intent = makeNode("intent-1", "intent");
  const lows = Array.from({ length: 5 }, (_, i) => makeNode(`fact-${i}`, "fact"));
  const edges = lows.map((f) => makeEdge("intent-1", f.id, "to"));
  const projected = buildClusterProjection({
    nodes: [intent, ...lows],
    edges,
    graphNodes: [intent, ...lows],
    graphEdges: edges,
    enabled: true,
    expandedClusterIds: new Set(),
  });
  const data: CanvasData = { canvas_id: "c1", nodes: projected.nodes, edges: projected.edges };
  const flow = toFlow(
    data,
    null,
    null,
    null,
    new Map([["intent-1", 1]]),
    3,
    new Set(),
    new Set(),
    new Map(),
    new Map(),
    null,
    new Set(),
    new Set(),
    "hide",
    { sourceStats: new Map(), targetStats: new Map(), sourceItems: new Map(), overlayEdges: [] },
    false,
    true,
    projected.clusters,
  );
  assert.equal(flow.nodes.length, 2);
  const clusterNode = flow.nodes.find((n) => n.type === "cluster");
  assert.ok(clusterNode, "cluster virtual node must be emitted");
  assert.equal(clusterNode.width, 256);
  assert.equal(flow.edges.some((e) => e.id === clusterEdgeId(clusterNode.id)), true);
});

test("semantic zoom LOD resolves three buckets and writes data-lod only on tier crossings", () => {
  assert.equal(resolveCanvasLod(LOD_MACRO_MAX_ZOOM - 0.1), "macro");
  assert.equal(resolveCanvasLod(LOD_MACRO_MAX_ZOOM), "medium");
  assert.equal(resolveCanvasLod(LOD_MEDIUM_MAX_ZOOM - 0.05), "medium");
  assert.equal(resolveCanvasLod(LOD_MEDIUM_MAX_ZOOM), "detail");
  assert.equal(resolveCanvasLod(1.5), "detail");

  let writes = 0;
  let attr: string | null = null;
  const target = {
    getAttribute: () => attr,
    setAttribute: (_: string, value: string) => {
      writes += 1;
      attr = value;
    },
  };
  applyCanvasLodAttr(target, 1.0);
  applyCanvasLodAttr(target, 1.2);
  assert.equal(writes, 1, "staying in detail tier does not rewrite DOM attribute");
  applyCanvasLodAttr(target, 0.6);
  assert.equal(writes, 2);
  assert.equal(attr, "medium");
  applyCanvasLodAttr(target, 0.3);
  assert.equal(writes, 3);
  assert.equal(attr, "macro");
});

test("edge visual families group 9 edge types into decision, execution, and evidence tiers", () => {
  assert.equal(edgeVisualFamily("child", "intent"), "decision");
  assert.equal(edgeVisualFamily("from", "intent"), "decision");
  assert.equal(edgeVisualFamily("to", "fact"), "decision");
  assert.equal(edgeVisualFamily("to", "root"), "evidence");
  assert.equal(edgeVisualFamily("produces", "finding"), "execution");
  assert.equal(edgeVisualFamily("verifies", "job"), "execution");
  assert.equal(edgeVisualFamily("reviewed_by", "fact"), "evidence");
  assert.equal(edgeVisualFamily("tested_by", "fact"), "evidence");
  assert.ok(EDGE_FAMILY_META.decision.strokePx > EDGE_FAMILY_META.execution.strokePx);
  assert.ok(EDGE_FAMILY_META.execution.strokePx > EDGE_FAMILY_META.evidence.strokePx);

  const motionCss = readFileSync(new URL("./canvas-motion.css", import.meta.url), "utf8");
  assert.match(motionCss, /\.react-flow\[data-lod="macro"\]/);
  assert.match(motionCss, /\.react-flow\[data-lod="medium"\]/);
});

test("#2103 fact cluster badges use neutral VERIFICATION_META labels without implying backlog", () => {
  const parent = makeNode("job-1", "job", { status: "succeeded" });
  const facts = [
    makeNode("f-1", "fact", { status: "open", verification_status: "unverified" }),
    makeNode("f-2", "fact", { status: "open", verification_status: "unverified" }),
    makeNode("f-3", "fact", { status: "open", verification_status: "verifying" }),
    makeNode("f-4", "fact", { status: "open", verification_status: "verified" }),
    makeNode("f-5", "fact", { status: "open", verification_status: "rejected" }),
  ];
  const nodes = [parent, ...facts];
  const edges = facts.map((fact) => makeEdge(parent.id, fact.id, "produces"));
  const projected = buildClusterProjection({
    nodes,
    edges,
    graphNodes: nodes,
    graphEdges: edges,
    enabled: true,
    expandedClusterIds: new Set(),
  });
  assert.equal(projected.clusters.length, 1);
  assert.deepEqual(projected.clusters[0]?.badges, [
    { label: "人工已确认", count: 1, tone: "verified" },
    { label: "已记录", count: 3, tone: "muted" },
    { label: "已排除", count: 1, tone: "muted" },
  ]);
});
