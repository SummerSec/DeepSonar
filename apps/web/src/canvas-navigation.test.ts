import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import type { CanvasData, CanvasNode } from "./api";
import { matchCanvasNodeIds } from "./canvas/canvas-filter";
import { createCanvasHighlightController } from "./canvas/canvas-highlight";
import {
  CANVAS_INTERACTION_MODE_KEY,
  collectAttentionTargets,
  computeAnchorViewportOffset,
  computeCausalBreadcrumb,
  computeCausalLineage,
  readCanvasInteractionMode,
  resolveDoubleClickAction,
  resolveLocateVisualMatches,
  resolveTreeNavTarget,
  writeCanvasInteractionMode,
} from "./canvas/canvas-navigation";
import { isEditableEventTarget, isInteractiveControlTarget } from "./canvas/useCanvasKeyboardNav";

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
    verification_status: null,
    job_id: null,
    updated_at: "",
    ...overrides,
  };
}

test("interaction mode defaults to trackpad and persists toggle to localStorage", () => {
  const store = new Map<string, string>();
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    },
  });
  try {
    assert.equal(readCanvasInteractionMode(), "trackpad");
    writeCanvasInteractionMode("mouse");
    assert.equal(store.get(CANVAS_INTERACTION_MODE_KEY), "mouse");
    assert.equal(readCanvasInteractionMode(), "mouse");
    writeCanvasInteractionMode("trackpad");
    assert.equal(readCanvasInteractionMode(), "trackpad");
  } finally {
    if (prevDescriptor) Object.defineProperty(globalThis, "localStorage", prevDescriptor);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

test("computeAnchorViewportOffset preserves the clicked node's exact screen coordinates", () => {
  const oldPos = { x: 300, y: 200 };
  const newPos = { x: 340, y: 380 };
  const vp = { x: 120, y: -60, zoom: 0.8 };
  const next = computeAnchorViewportOffset(oldPos, newPos, vp);

  const oldScreenX = oldPos.x * vp.zoom + vp.x;
  const oldScreenY = oldPos.y * vp.zoom + vp.y;
  const newScreenX = newPos.x * next.zoom + next.x;
  const newScreenY = newPos.y * next.zoom + next.y;

  assert.ok(Math.abs(newScreenX - oldScreenX) < 1e-6);
  assert.ok(Math.abs(newScreenY - oldScreenY) < 1e-6);
  assert.equal(next.zoom, vp.zoom);
  assert.deepEqual(computeAnchorViewportOffset({ x: Number.NaN, y: 0 }, newPos, vp), vp);
});

test("computeCausalLineage captures full upstream ancestors and downstream descendants without unrelated branches", () => {
  const edges = [
    { id: "e1", source: "root", target: "hub" },
    { id: "e2", source: "hub", target: "intent-a" },
    { id: "e3", source: "intent-a", target: "finding-a" },
    { id: "e4", source: "finding-a", target: "verify-a" },
    { id: "e5", source: "hub", target: "intent-b" },
    { id: "e6", source: "intent-b", target: "fact-b" },
  ];

  const lineage = computeCausalLineage("intent-a", edges);
  assert.ok(lineage);
  assert.deepEqual([...lineage.ancestorNodeIds].sort(), ["hub", "root"]);
  assert.deepEqual([...lineage.descendantNodeIds].sort(), ["finding-a", "verify-a"]);
  assert.deepEqual([...lineage.chainEdgeIds].sort(), ["e1", "e2", "e3", "e4"]);
  assert.equal(lineage.chainNodeIds.has("intent-b"), false);
  assert.equal(lineage.chainNodeIds.has("fact-b"), false);
});

test("computeCausalBreadcrumb finds shortest root-to-node trail and ignores feedback edges into root", () => {
  const nodes = [
    makeNode("root", "root", { title: "任务根" }),
    makeNode("hub", "job", { title: "调度" }),
    makeNode("intent", "intent", { title: "认证审计" }),
    makeNode("human", "human", { title: "待确认" }),
  ];
  const edges = [
    { from_node_id: "root", to_node_id: "hub" },
    { from_node_id: "hub", to_node_id: "intent" },
    { from_node_id: "intent", to_node_id: "human" },
    { from_node_id: "human", to_node_id: "root" },
  ];

  const trail = computeCausalBreadcrumb("human", nodes, edges);
  assert.deepEqual(
    trail.map((item) => [item.id, item.title]),
    [
      ["root", "任务根"],
      ["hub", "调度"],
      ["intent", "认证审计"],
      ["human", "人工请求"],
    ],
  );
});

test("resolveTreeNavTarget supports left parent, right child, and cyclic up/down sibling navigation", () => {
  const nodes = [
    { id: "root", position: { x: 0, y: 100 } },
    { id: "child-top", position: { x: 320, y: 0 } },
    { id: "child-mid", position: { x: 320, y: 120 } },
    { id: "child-bot", position: { x: 320, y: 240 } },
    { id: "grand", position: { x: 640, y: 120 } },
  ];
  const edges = [
    { source: "root", target: "child-top" },
    { source: "root", target: "child-mid" },
    { source: "root", target: "child-bot" },
    { source: "child-mid", target: "grand" },
  ];

  assert.equal(resolveTreeNavTarget(null, "right", nodes, edges), "root");
  assert.equal(resolveTreeNavTarget("root", "right", nodes, edges), "child-top");
  assert.equal(resolveTreeNavTarget("child-top", "down", nodes, edges), "child-mid");
  assert.equal(resolveTreeNavTarget("child-bot", "down", nodes, edges), "child-top");
  assert.equal(resolveTreeNavTarget("child-top", "up", nodes, edges), "child-bot");
  assert.equal(resolveTreeNavTarget("child-mid", "left", nodes, edges), "root");
  assert.equal(resolveTreeNavTarget("child-mid", "right", nodes, edges), "grand");
  assert.equal(resolveTreeNavTarget("grand", "right", nodes, edges), null);
});

test("collectAttentionTargets separates running execution nodes and open needs-human nodes", () => {
  const nodes = [
    makeNode("n-root", "root", { status: "running" }),
    makeNode("n-run", "job", { status: "running" }),
    makeNode("n-prov", "intent", { status: "provisioning" }),
    makeNode("n-wait", "job", { status: "waiting_human" }),
    makeNode("n-human-open", "human", { status: "open" }),
    makeNode("n-human-done", "human", { status: "resolved" }),
    makeNode("n-find", "finding", { status: "active", body_json: { verify_status: "needs_human" } }),
    makeNode("n-done", "fact", { status: "active" }),
  ];

  const targets = collectAttentionTargets(nodes);
  assert.deepEqual(targets.runningIds, ["n-run", "n-prov"]);
  assert.deepEqual(targets.humanIds, ["n-wait", "n-human-open", "n-find"]);
});

test("resolveDoubleClickAction distinguishes leaf, expand, and collapse accurately", () => {
  const outgoing = new Map<string, string[]>([
    ["parent", ["c1", "c2"]],
    ["leaf", []],
  ]);

  assert.equal(resolveDoubleClickAction("leaf", outgoing, new Set(["parent", "leaf"]), new Set()), "leaf");
  assert.equal(resolveDoubleClickAction("parent", outgoing, new Set(["parent", "c1"]), new Set()), "expand");
  assert.equal(
    resolveDoubleClickAction("parent", outgoing, new Set(["parent", "c1", "c2"]), new Set(["parent"])),
    "expand",
  );
  assert.equal(
    resolveDoubleClickAction("parent", outgoing, new Set(["parent", "c1", "c2"]), new Set()),
    "collapse",
  );
});

test("matchCanvasNodeIds and resolveLocateVisualMatches locate visible and clustered matches without relayout", () => {
  const data: CanvasData = {
    canvas_id: "c1",
    nodes: [
      makeNode("root", "root", { title: "Audit" }),
      makeNode("f1", "finding", { title: "SSRF in proxy", body_json: { severity: "high" } }),
      makeNode("f2", "finding", { title: "SSRF in webhook", body_json: { severity: "low" } }),
      makeNode("f3", "fact", { title: "TLS version" }),
    ],
    edges: [],
  };
  const depths = new Map([["root", 1], ["f1", 2], ["f2", 3], ["f3", 2]]);
  const matched = matchCanvasNodeIds({
    data,
    depthReachable: new Set(["root", "f1", "f2", "f3"]),
    depths,
    kindFilter: [],
    severityFilter: [],
    roleFilter: [],
    statusFilter: [],
    query: "ssrf",
  });
  assert.deepEqual(matched, ["f1", "f2"]);

  const visual = resolveLocateVisualMatches(
    matched,
    new Set(["root", "f1", "cluster::root::finding"]),
    [{ id: "cluster::root::finding", memberIds: ["f2", "f9"] }],
  );
  assert.equal(visual.visualMatchIds.has("f1"), true);
  assert.equal(visual.visualMatchIds.has("cluster::root::finding"), true);
  assert.equal(visual.memberToCluster.get("f2"), "cluster::root::finding");
});

test("highlight controller supports lineage mode and locate search classes cleanly", () => {
  const dom = new JSDOM(`
    <div class="canvas-view-root">
      <div class="react-flow">
        <div class="react-flow__node" data-id="root"></div>
        <div class="react-flow__node" data-id="mid"></div>
        <div class="react-flow__node" data-id="leaf"></div>
        <div class="react-flow__node" data-id="side"></div>
        <g class="react-flow__edge" data-id="e1"></g>
        <g class="react-flow__edge" data-id="e2"></g>
        <g class="react-flow__edge" data-id="e3"></g>
      </div>
    </div>
  `);
  const rootEl = dom.window.document.querySelector(".canvas-view-root") as unknown as HTMLElement;
  const flowEl = dom.window.document.querySelector(".react-flow")!;
  const edges = [
    { id: "e1", source: "root", target: "mid" },
    { id: "e2", source: "mid", target: "leaf" },
    { id: "e3", source: "root", target: "side" },
  ];

  const controller = createCanvasHighlightController();
  controller.apply(rootEl, "mid", edges, { mode: "lineage" });
  assert.equal(flowEl.classList.contains("has-canvas-highlight"), true);
  assert.equal(dom.window.document.querySelector('[data-id="mid"]')?.classList.contains("is-highlighted"), true);
  assert.equal(dom.window.document.querySelector('[data-id="root"]')?.classList.contains("is-lineage"), true);
  assert.equal(dom.window.document.querySelector('[data-id="leaf"]')?.classList.contains("is-lineage"), true);
  assert.equal(dom.window.document.querySelector('[data-id="side"]')?.classList.contains("is-lineage"), false);
  assert.equal(dom.window.document.querySelector('[data-id="e1"]')?.classList.contains("is-related"), true);
  assert.equal(dom.window.document.querySelector('[data-id="e2"]')?.classList.contains("is-related"), true);
  assert.equal(dom.window.document.querySelector('[data-id="e3"]')?.classList.contains("is-related"), false);

  controller.applySearch(rootEl, new Set(["leaf", "side"]), "leaf", true);
  assert.equal(flowEl.classList.contains("has-search-locate"), true);
  assert.equal(dom.window.document.querySelector('[data-id="leaf"]')?.classList.contains("is-search-current"), true);
  assert.equal(dom.window.document.querySelector('[data-id="side"]')?.classList.contains("is-search-match"), true);
  assert.equal(dom.window.document.querySelector('[data-id="root"]')?.classList.contains("is-search-match"), false);

  controller.clearSearch();
  controller.clear();
  assert.equal(flowEl.classList.contains("has-search-locate"), false);
  assert.equal(flowEl.classList.contains("has-canvas-highlight"), false);
});

test("keyboard guards ignore editable inputs and interactive toolbar controls", () => {
  const dom = new JSDOM(`
    <div>
      <input id="q" />
      <button id="btn">ok</button>
      <div class="react-flow__node" id="node">card</div>
    </div>
  `);
  const input = dom.window.document.getElementById("q");
  const button = dom.window.document.getElementById("btn");
  const node = dom.window.document.getElementById("node");

  assert.equal(isEditableEventTarget(input), true);
  assert.equal(isEditableEventTarget(node), false);
  assert.equal(isInteractiveControlTarget(button), true);
  assert.equal(isInteractiveControlTarget(node), false);
});

test("CanvasView wires trackpad-first input mode, anchor controller, double-click, pane-click, and navigation bar", () => {
  const viewSrc = readFileSync(new URL("./CanvasView.tsx", import.meta.url), "utf8");
  assert.match(viewSrc, /panOnScroll=\{nav\.interactionMode === "trackpad"\}/);
  assert.match(viewSrc, /panOnScrollMode=\{PanOnScrollMode\.Free\}/);
  assert.match(viewSrc, /nodesDraggable=\{false\}/);
  assert.match(viewSrc, /onNodeDoubleClick=\{nav\.onNodeDoubleClick\}/);
  assert.match(viewSrc, /onPaneClick=\{nav\.onPaneClick\}/);
  assert.match(viewSrc, /<CanvasNavigationBar/);
  assert.match(viewSrc, /useState<CanvasFilterDisplayMode>\("locate"\)/);
});
