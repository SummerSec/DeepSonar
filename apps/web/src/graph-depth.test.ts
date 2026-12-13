import assert from "node:assert/strict";
import test from "node:test";
import type { CanvasEdge, CanvasNode } from "./api";
import {
  buildOutgoing,
  capRenderedIds,
  childLimitFor,
  collectExpandedPriorityIds,
  computeNodeDepths,
  computeVisibleIds,
  DEFAULT_CHILD_LIMIT,
  DEFAULT_VISIBLE_NODE_BUDGET,
  effectiveVisibleNodeBudget,
  MAX_RENDERED_NODES,
  nextVisibleNodeBudget,
  remainingCappedChildren,
} from "./graph-depth";

function node(id: string, node_type: CanvasNode["node_type"] = "fact"): CanvasNode {
  return {
    id,
    node_type,
    title: id,
    body_json: {},
    x: 0,
    y: 0,
    w: 240,
    h: 120,
    status: "active",
    verification_status: null,
    job_id: null,
    updated_at: "",
  };
}

function edge(from: string, to: string, id = `${from}->${to}`): CanvasEdge {
  return { id, from_node_id: from, to_node_id: to, edge_type: "child" };
}

test("bushy graphs keep default child cap instead of mounting every fact", () => {
  const facts = Array.from({ length: 40 }, (_, i) => node(`f${i}`));
  const nodes = [node("root", "root"), node("hub", "job"), ...facts];
  const edges = [edge("root", "hub"), ...facts.map((fact) => edge("hub", fact.id))];
  const depths = computeNodeDepths(nodes, edges);
  const visible = computeVisibleIds(nodes, edges, depths, 3, new Set(), new Set(), () => DEFAULT_CHILD_LIMIT);
  assert.equal(visible.has("root"), true);
  assert.equal(visible.has("hub"), true);
  assert.equal([...visible].filter((id) => id.startsWith("f")).length, DEFAULT_CHILD_LIMIT);
  assert.equal(remainingCappedChildren("hub", new Map([["hub", facts.map((fact) => fact.id)]]), DEFAULT_CHILD_LIMIT), 28);
});

test("sibling projection is deterministic regardless of API edge order", () => {
  const nodes = [node("root", "root"), node("b"), node("a"), node("c")];
  const shuffled = [edge("root", "c", "edge-3"), edge("root", "a", "edge-1"), edge("root", "b", "edge-2")];
  const reversed = [...shuffled].reverse();
  const depths = computeNodeDepths(nodes, shuffled);
  const first = computeVisibleIds(nodes, shuffled, depths, 2, new Set(), new Set(), () => 2);
  const second = computeVisibleIds(nodes, reversed, depths, 2, new Set(), new Set(), () => 2);
  assert.deepEqual([...first], ["root", "b", "a"], "stable node creation order wins over edge arrival order");
  assert.deepEqual([...second], [...first]);
});

test("revealing extra children raises only that parent's cap", () => {
  assert.equal(childLimitFor("hub", new Map([["hub", 12]])), DEFAULT_CHILD_LIMIT + 12);
  assert.equal(childLimitFor("other", new Map([["hub", 12]])), DEFAULT_CHILD_LIMIT);
});

test("attribute-filter path can skip the child cap", () => {
  const facts = Array.from({ length: 20 }, (_, i) => node(`f${i}`));
  const nodes = [node("root", "root"), ...facts];
  const edges = facts.map((fact) => edge("root", fact.id));
  const depths = computeNodeDepths(nodes, edges);
  const uncapped = computeVisibleIds(nodes, edges, depths, 3, new Set(), new Set());
  assert.equal(uncapped.size, 21);
});

test("render cap keeps root and truncates the rest", () => {
  const nodes = [node("root", "root"), node("a"), node("b"), node("c")];
  const depths = new Map([["root", 1], ["a", 2], ["b", 2], ["c", 2]]);
  const capped = capRenderedIds(new Set(nodes.map((item) => item.id)), nodes, depths, 2);
  assert.equal(capped.truncated, 2);
  assert.equal(capped.ids.has("root"), true);
  assert.equal(capped.ids.size, 2);
});

test("render cap preserves stable node creation order within the same depth", () => {
  const depths = new Map([["root", 1], ["a", 2], ["b", 2], ["c", 2]]);
  const ids = new Set(["root", "a", "b", "c"]);
  const capped = capRenderedIds(ids, [node("root", "root"), node("c"), node("a"), node("b")], depths, 3);
  assert.deepEqual([...capped.ids], ["root", "c", "a"]);
});

test("default total budget bounds shallow wide graphs and reveals stable batches", () => {
  const children = Array.from({ length: 50 }, (_, index) => node(`n${index}`));
  const nodes = [node("root", "root"), ...children];
  const depths = new Map(nodes.map((item) => [item.id, item.node_type === "root" ? 1 : 2]));
  const first = capRenderedIds(new Set(nodes.map((item) => item.id)), nodes, depths, DEFAULT_VISIBLE_NODE_BUDGET);
  assert.equal(first.ids.size, DEFAULT_VISIBLE_NODE_BUDGET);
  assert.deepEqual([...first.ids].slice(0, 4), ["root", "n0", "n1", "n2"]);
  assert.equal(first.truncated, 51 - DEFAULT_VISIBLE_NODE_BUDGET);

  const secondBudget = nextVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET, nodes.length);
  assert.equal(secondBudget, 48);
  const second = capRenderedIds(new Set(nodes.map((item) => item.id)), nodes, depths, secondBudget);
  assert.deepEqual([...second.ids].slice(0, DEFAULT_VISIBLE_NODE_BUDGET), [...first.ids]);
  assert.equal(nextVisibleNodeBudget(secondBudget, nodes.length), nodes.length);
  assert.equal(nextVisibleNodeBudget(MAX_RENDERED_NODES, 500), MAX_RENDERED_NODES);
});

test("expanding a deeper node derives temporary budget and collapsing restores exact initial set", () => {
  const intents = Array.from({ length: 6 }, (_, i) => node(`intent-${i}`, "intent"));
  const shallowFacts = Array.from({ length: 24 }, (_, i) => node(`fact-${i}`, "fact"));
  const deepChildren = Array.from({ length: 5 }, (_, i) => node(`deep-${i}`, "finding"));
  const grandChild = node("grand-0", "fact");
  const nodes = [node("root", "root"), ...intents, ...shallowFacts, ...deepChildren, grandChild];
  const edges: CanvasEdge[] = [
    ...intents.map((item) => edge("root", item.id)),
    ...shallowFacts.map((item, i) => edge(`intent-${i % 3}`, item.id)),
    ...deepChildren.map((item) => edge("fact-0", item.id)),
    // 回边指向 root 不得额外抬高派生预算
    edge("fact-0", "root", "fact-0->root-back"),
    edge("deep-0", grandChild.id),
  ];
  const outgoing = buildOutgoing(edges, nodes);
  const depths = computeNodeDepths(nodes, edges, outgoing);

  const project = (baseBudget: number, expanded: ReadonlySet<string>, collapsed: ReadonlySet<string>) => {
    const visible = computeVisibleIds(
      nodes,
      edges,
      depths,
      3,
      expanded,
      collapsed,
      (id) => childLimitFor(id, new Map()),
      outgoing,
    );
    const budget = effectiveVisibleNodeBudget(baseBudget, expanded, visible, depths, 3, outgoing, new Map());
    const priority = expanded.size > 0
      ? collectExpandedPriorityIds(expanded, outgoing, (id) => childLimitFor(id, new Map()))
      : undefined;
    return { visible, budget, capped: capRenderedIds(visible, nodes, depths, budget, priority) };
  };

  const initial = project(DEFAULT_VISIBLE_NODE_BUDGET, new Set(), new Set());
  assert.equal(initial.capped.ids.size, DEFAULT_VISIBLE_NODE_BUDGET);
  assert.ok(initial.capped.truncated > 0, "initial graph must be truncated under default budget");

  // 连续展开/收起同一节点两次：展开时显示直接子节点，收起后还原到与初始完全一致的集合。
  for (let round = 0; round < 2; round += 1) {
    const expanded = project(DEFAULT_VISIBLE_NODE_BUDGET, new Set(["fact-0"]), new Set());
    assert.equal(expanded.budget, DEFAULT_VISIBLE_NODE_BUDGET + deepChildren.length);
    for (const child of deepChildren) {
      assert.equal(expanded.capped.ids.has(child.id), true, `round ${round}: expanded child ${child.id} must stay visible`);
    }

    const collapsed = project(DEFAULT_VISIBLE_NODE_BUDGET, new Set(), new Set());
    assert.equal(collapsed.budget, DEFAULT_VISIBLE_NODE_BUDGET);
    assert.deepEqual([...collapsed.capped.ids], [...initial.capped.ids]);
  }

  // 嵌套展开后再收起上层祖先：不可达的孙节点不得残留预算。
  const nestedExpanded = project(DEFAULT_VISIBLE_NODE_BUDGET, new Set(["fact-0", "deep-0"]), new Set());
  assert.equal(nestedExpanded.budget, DEFAULT_VISIBLE_NODE_BUDGET + deepChildren.length + 1);
  const ancestorCollapsed = project(DEFAULT_VISIBLE_NODE_BUDGET, new Set(["deep-0"]), new Set());
  assert.equal(ancestorCollapsed.budget, DEFAULT_VISIBLE_NODE_BUDGET);
  assert.deepEqual([...ancestorCollapsed.capped.ids], [...initial.capped.ids]);

  // 显式「加载更多」提高基础预算，不受后续单节点收起回退影响。
  const raisedBase = nextVisibleNodeBudget(DEFAULT_VISIBLE_NODE_BUDGET, initial.visible.size);
  const afterRevealMore = project(raisedBase, new Set(), new Set());
  assert.equal(afterRevealMore.capped.ids.size, initial.visible.size);
  const afterRevealExpand = project(raisedBase, new Set(["fact-0"]), new Set());
  assert.equal(afterRevealExpand.capped.ids.has("deep-0"), true);
  const afterRevealCollapse = project(raisedBase, new Set(), new Set());
  assert.equal(afterRevealCollapse.capped.ids.size, initial.visible.size);
});

test("reusing prebuilt outgoing yields identical depths and visible ids", () => {
  const nodes = [node("root", "root"), node("a", "intent"), node("b", "fact"), node("c", "finding")];
  const edges = [edge("root", "a"), edge("a", "b"), edge("b", "c")];
  const outgoing = buildOutgoing(edges, nodes);
  assert.deepEqual(computeNodeDepths(nodes, edges, outgoing), computeNodeDepths(nodes, edges));
  const depths = computeNodeDepths(nodes, edges, outgoing);
  assert.deepEqual(
    computeVisibleIds(nodes, edges, depths, 3, new Set(), new Set(), undefined, outgoing),
    computeVisibleIds(nodes, edges, depths, 3, new Set(), new Set()),
  );
});
