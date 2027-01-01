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
import {
  isEditableEventTarget,
  isInteractiveControlTarget,
  isTargetInCanvasGraphRegion,
  useCanvasKeyboardNav,
} from "./canvas/useCanvasKeyboardNav";
import { focusCanvasNodeElement } from "./canvas/useCanvasNavigation";
import { useCanvasSync } from "./canvas/useCanvasSync";
import { api } from "./api";
import { act, createElement, useRef } from "react";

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

test("#1609 canvas shortcuts stay scoped to focused graph region, respect defaultPrevented, and sync DOM focus", async () => {
  const dom = new JSDOM(`
    <!doctype html>
    <div>
      <button id="outer-tab">总览</button>
      <div id="root"></div>
    </div>
  `, { url: "http://127.0.0.1/", pretendToBeVisual: true });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const calls: string[] = [];
  const visibleNodes = [
    { id: "n-root", position: { x: 0, y: 0 }, data: {} },
    { id: "n-child", position: { x: 300, y: 0 }, data: {} },
  ] as unknown as Parameters<typeof useCanvasKeyboardNav>[0]["visibleNodes"];
  const visibleEdges = [{ id: "e1", source: "n-root", target: "n-child" }] as unknown as Parameters<typeof useCanvasKeyboardNav>[0]["visibleEdges"];

  function Harness() {
    const canvasRootRef = useRef<HTMLDivElement>(null);
    useCanvasKeyboardNav({
      active: true,
      canvasRootRef,
      currentNodeId: null,
      visibleNodes,
      visibleEdges,
      onNavigateNode: (id) => {
        calls.push(`nav:${id}`);
        focusCanvasNodeElement(canvasRootRef.current, id);
      },
      onToggleExpandNode: (id) => calls.push(`toggle:${id}`),
      onOpenNode: (id) => calls.push(`open:${id}`),
      onFitAll: () => calls.push("fit"),
      onCenterCurrent: () => calls.push("center"),
      onFocusSearch: () => calls.push("search"),
      onEscape: () => calls.push("escape"),
    });
    return createElement(
      "div",
      { ref: canvasRootRef, className: "canvas-view-root", tabIndex: -1 },
      createElement(
        "div",
        { className: "react-flow" },
        createElement(
          "div",
          { className: "react-flow__node", "data-id": "n-root", tabIndex: 0 },
          createElement("button", { id: "node-expand-btn", type: "button" }, "展开"),
        ),
        createElement("div", { className: "react-flow__node", "data-id": "n-child", tabIndex: 0 }, "子节点"),
      ),
      createElement(
        "aside",
        { className: "deepsonar-sidebar" },
        createElement("button", { id: "drawer-btn", type: "button" }, "详情内按钮"),
      ),
      createElement(
        "div",
        { role: "dialog" },
        createElement("button", { id: "dialog-btn", type: "button" }, "弹窗按钮"),
      ),
    );
  }

  try {
    await act(async () => root.render(createElement(Harness)));
    const canvasRoot = container.querySelector<HTMLElement>(".canvas-view-root")!;
    const outerTab = dom.window.document.getElementById("outer-tab")!;
    const drawerBtn = dom.window.document.getElementById("drawer-btn")!;
    const dialogBtn = dom.window.document.getElementById("dialog-btn")!;
    const nodeBtn = dom.window.document.getElementById("node-expand-btn")!;
    const childNode = container.querySelector<HTMLElement>('.react-flow__node[data-id="n-child"]')!;

    assert.equal(isTargetInCanvasGraphRegion(outerTab, canvasRoot), false);
    assert.equal(isTargetInCanvasGraphRegion(drawerBtn, canvasRoot), false);
    assert.equal(isTargetInCanvasGraphRegion(dialogBtn, canvasRoot), false);
    assert.equal(isTargetInCanvasGraphRegion(nodeBtn, canvasRoot), true);

    // Shortcuts inside outer button, drawer, or dialog must not hijack keys.
    for (const el of [outerTab, drawerBtn, dialogBtn]) {
      for (const key of ["/", "0", "f", "ArrowRight", "Escape"]) {
        el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      }
    }
    assert.deepEqual(calls, [], "shortcuts must not trigger from outside graph region, drawer, or dialog");

    // Already-handled (defaultPrevented) events inside graph region must also be ignored.
    const handledEsc = new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handledEsc.preventDefault();
    nodeBtn.dispatchEvent(handledEsc);
    assert.deepEqual(calls, [], "defaultPrevented Escape must not close outer canvas layer");

    // ArrowRight from a focused node works even when React currentNodeId is null (pure keyboard Tab focus).
    const rootNodeEl = container.querySelector<HTMLElement>('.react-flow__node[data-id="n-root"]')!;
    rootNodeEl.focus();
    rootNodeEl.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    assert.deepEqual(calls, ["nav:n-child"]);
    assert.equal(dom.window.document.activeElement, childNode, "ArrowRight must move actual DOM focus to target node");

    // ArrowRight from a focused node child button also moves actual DOM focus to the target node.
    calls.length = 0;
    nodeBtn.focus();
    assert.equal(dom.window.document.activeElement, nodeBtn);
    nodeBtn.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    assert.deepEqual(calls, ["nav:n-child"]);
    assert.equal(dom.window.document.activeElement, childNode, "ArrowRight from node child must move DOM focus to target node");

    // Shortcuts inside focused graph node work normally.
    childNode.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "0", bubbles: true, cancelable: true }));
    childNode.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    assert.deepEqual(calls, ["nav:n-child", "fit", "search"]);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});

test("#1609 rapid tab leave-and-return immediately refreshes broadcasts/messages without stale overwrite", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/", pretendToBeVisual: true });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const origSummary = api.canvasSummary;
  const origDelta = api.canvasDelta;
  const origBroadcasts = api.canvasBroadcasts;
  const origMessages = api.canvasMessages;

  const broadcastResolvers: Array<(v: any) => void> = [];
  const messageResolvers: Array<(v: any) => void> = [];
  api.canvasSummary = async () => ({ canvas_id: "c-rapid", revision: "1", nodes: [], edges: [] } as never);
  api.canvasDelta = async () => ({
    canvas_id: "c-rapid",
    upper_revision: "1",
    upsert_nodes: [],
    delete_node_ids: [],
    upsert_edges: [],
    delete_edge_ids: [],
    upsert_meta: [],
  } as never);
  api.canvasBroadcasts = async () => new Promise((resolve) => { broadcastResolvers.push(resolve); });
  api.canvasMessages = async () => new Promise((resolve) => { messageResolvers.push(resolve); });

  let latestBroadcastCount = -1;
  let latestMessageCount = -1;
  let latestSelectedId: string | null = null;
  let selectRootNode: (() => void) | null = null;
  const scheduledPolls: Array<() => void> = [];
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout.bind(globalThis);
  const origClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const activeTimers = new Map<number, () => void>();
  let nextTimerId = 1;
  globalThis.setInterval = ((fn: () => void) => {
    const id = nextTimerId++;
    activeTimers.set(id, fn);
    scheduledPolls.push(fn);
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    activeTimers.delete(id as unknown as number);
  }) as typeof clearInterval;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === "number" && ms >= 1000) {
      const id = nextTimerId++;
      const wrapped = () => { activeTimers.delete(id); fn(); };
      activeTimers.set(id, wrapped);
      scheduledPolls.push(wrapped);
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (typeof id === "number" && activeTimers.has(id)) {
      activeTimers.delete(id);
      return;
    }
    origClearTimeout(id);
  }) as typeof clearTimeout;

  const loadErrors: (string | null)[] = [];
  function SyncHarness({ canvasId = "c-rapid", active, retryKey = 0 }: { canvasId?: string; active: boolean; retryKey?: number }) {
    const canvasRootRef = useRef<HTMLDivElement>(null);
    const sync = useCanvasSync({ canvasId, active, canvasRootRef, retryKey, onLoadError: (error) => loadErrors.push(error) });
    latestBroadcastCount = sync.broadcastPage?.total ?? -1;
    latestMessageCount = sync.messagePage?.total ?? -1;
    latestSelectedId = sync.selected?.id ?? null;
    selectRootNode = () => sync.setSelected(makeNode("n-root", "root"));
    return createElement(
      "div",
      null,
      createElement("button", { id: "sync-outer-btn", type: "button" }, "外部按钮"),
      createElement(
        "div",
        { ref: canvasRootRef, className: "canvas-view-root" },
        createElement("aside", { className: "deepsonar-sidebar" }, createElement("button", { id: "sync-drawer-btn", type: "button" }, "抽屉按钮")),
      ),
    );
  }

  try {
    // 1. Initial active mount must issue ONLY ONE broadcast and ONE message request (not duplicate).
    await act(async () => root.render(createElement(SyncHarness, { canvasId: "c-rapid", active: true })));
    assert.equal(broadcastResolvers.length, 1, "initial active mount must issue exactly one broadcast request");
    assert.equal(messageResolvers.length, 1, "initial active mount must issue exactly one message request");

    // 2. Detail drawer Escape ownership: outer button Escape must NOT close drawer or preventDefault;
    //    Escape inside drawer aside closes drawer and calls preventDefault.
    await act(async () => { selectRootNode?.(); });
    assert.equal(latestSelectedId, "n-root");
    const outerBtn = dom.window.document.getElementById("sync-outer-btn")!;
    const drawerBtn = dom.window.document.getElementById("sync-drawer-btn")!;
    const outerEsc = new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { outerBtn.focus(); outerBtn.dispatchEvent(outerEsc); });
    assert.equal(outerEsc.defaultPrevented, false, "Escape on outer button must not be prevented");
    assert.equal(latestSelectedId, "n-root", "Escape on outer button must not close detail drawer");
    const drawerEsc = new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { drawerBtn.focus(); drawerBtn.dispatchEvent(drawerEsc); });
    assert.equal(drawerEsc.defaultPrevented, true, "unhandled Escape inside drawer must be prevented");
    assert.equal(latestSelectedId, null, "unhandled Escape inside drawer must close detail drawer");

    // 3. Rapidly switch away and immediately switch back while first requests are still in flight.
    await act(async () => root.render(createElement(SyncHarness, { canvasId: "c-rapid", active: false })));
    await act(async () => root.render(createElement(SyncHarness, { canvasId: "c-rapid", active: true })));
    assert.equal(broadcastResolvers.length, 2, "returning to canvas must immediately issue a fresh broadcast request");
    assert.equal(messageResolvers.length, 2, "returning to canvas must immediately issue a fresh message request");

    // 4. Latest response arrives first (total=7), then stale earlier response arrives later (total=1):
    //    UI must render total=7 and never regress to stale total=1.
    const latestBroadcast = broadcastResolvers[1]!;
    const staleBroadcast = broadcastResolvers[0]!;
    const latestMessage = messageResolvers[1]!;
    const staleMessage = messageResolvers[0]!;
    await act(async () => {
      latestBroadcast({ canvas_id: "c-rapid", items: [], total: 7, truncated: false });
      latestMessage({ canvas_id: "c-rapid", items: [], total: 5, truncated: false });
    });
    assert.equal(latestBroadcastCount, 7);
    assert.equal(latestMessageCount, 5);

    await act(async () => {
      staleBroadcast({ canvas_id: "c-rapid", items: [], total: 1, truncated: false });
      staleMessage({ canvas_id: "c-rapid", items: [], total: 1, truncated: false });
    });
    assert.equal(latestBroadcastCount, 7, "stale broadcast response must not overwrite newer reactivation data");
    assert.equal(latestMessageCount, 5, "stale message response must not overwrite newer reactivation data");

    // 5. Cross-canvas switch while an old request is in flight: when old request settles in finally,
    //    it must NOT clear the new canvas's in-flight identity and trigger overlapping polls.
    await act(async () => root.render(createElement(SyncHarness, { canvasId: "c-next", active: true })));
    assert.equal(broadcastResolvers.length, 3, "switching canvas issues exactly one new broadcast request");
    assert.equal(messageResolvers.length, 3, "switching canvas issues exactly one new message request");
    // Switch to c-third while c-next's request (index 2) is still pending, then settle c-next's request.
    await act(async () => root.render(createElement(SyncHarness, { canvasId: "c-third", active: true })));
    assert.equal(broadcastResolvers.length, 4);
    assert.equal(messageResolvers.length, 4);
    await act(async () => {
      broadcastResolvers[2]!({ canvas_id: "c-next", items: [], total: 99, truncated: false });
      messageResolvers[2]!({ canvas_id: "c-next", items: [], total: 99, truncated: false });
    });
    // Fire all active polling intervals while c-third's request (index 3) is still pending:
    // none may launch overlapping broadcast/message polls because index 3 is still in flight.
    await act(async () => {
      for (const fn of [...activeTimers.values()]) fn();
    });
    assert.equal(broadcastResolvers.length, 4, "settling an older canvas request must not unlock polling while current request is in flight");
    assert.equal(messageResolvers.length, 4, "settling an older canvas message request must not unlock polling while current request is in flight");

    // #2117 直接经过真实摘要加载和重试逻辑，切换任务时清除上一任务的失败。
    let attempts = 0;
    api.canvasSummary = async (id) => {
      if (++attempts === 1) throw new Error("summary unavailable");
      return { canvas_id: id, revision: "1", nodes: [], edges: [] };
    };
    const renderSync = (canvasId: string, retryKey: number) =>
      act(async () => root.render(createElement(SyncHarness, { canvasId, active: false, retryKey })));
    await renderSync("retry", 0);
    assert.match(loadErrors.at(-1) ?? "", /summary unavailable/);
    await renderSync("retry", 1);
    assert.equal(attempts, 2);
    assert.equal(loadErrors.at(-1), null);
    attempts = 0;
    await renderSync("failed", 1);
    assert.match(loadErrors.at(-1) ?? "", /summary unavailable/);
    await renderSync("recovered", 1);
    assert.equal(loadErrors.at(-1), null);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    await act(async () => root.unmount());
    api.canvasSummary = origSummary;
    api.canvasDelta = origDelta;
    api.canvasBroadcasts = origBroadcasts;
    api.canvasMessages = origMessages;
    dom.window.close();
    for (const [k, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
