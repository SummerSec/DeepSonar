import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import type { CanvasData, CanvasNode } from "./api";
import { searchableTextForNode } from "./canvas/canvas-filter";
import {
  computeHighlightNeighborhood,
  createCanvasHighlightController,
} from "./canvas/canvas-highlight";
import {
  buildElkGraph,
  extractElkLayoutEntries,
  hydrateElkLayoutResult,
} from "./canvas/elk-graph";
import {
  cachedArrowMarker,
  cachedNodeHandles,
  toFlow,
} from "./canvas/canvas-projection";
import { computeExportPixelRatio } from "./canvas/useCanvasExportImage";
import { shouldPollCanvasAuxiliary } from "./canvas/useCanvasSync";
import { applyEdgeZoomBoostVar } from "./edge-visibility";
import { _resetElkWorkerStateForTests, elkLayout } from "./layout";

function makeNode(id: string, title = id, body: Record<string, unknown> = {}): CanvasNode {
  return {
    id,
    node_type: "fact",
    title,
    body_json: body,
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

test("highlight controller mutates only primary, adjacent nodes and incident edges without React rerender", () => {
  const dom = new JSDOM(`
    <div class="canvas-view-root">
      <div class="react-flow">
        <div class="react-flow__node" data-id="n1"></div>
        <div class="react-flow__node" data-id="n2"></div>
        <div class="react-flow__node" data-id="n3"></div>
        <g class="react-flow__edge" data-id="e1"></g>
        <g class="react-flow__edge" data-id="e2"></g>
      </div>
    </div>
  `);
  const root = dom.window.document.querySelector(".canvas-view-root") as unknown as HTMLElement;
  const flow = dom.window.document.querySelector(".react-flow")!;
  const n1 = dom.window.document.querySelector('[data-id="n1"]')!;
  const n2 = dom.window.document.querySelector('[data-id="n2"]')!;
  const n3 = dom.window.document.querySelector('[data-id="n3"]')!;
  const e1 = dom.window.document.querySelector('[data-id="e1"]')!;
  const e2 = dom.window.document.querySelector('[data-id="e2"]')!;
  const edges = [
    { id: "e1", source: "n1", target: "n2" },
    { id: "e2", source: "n2", target: "n3" },
  ];

  const neighborhood = computeHighlightNeighborhood("n1", edges);
  assert.deepEqual([...(neighborhood?.adjacentNodeIds ?? [])], ["n2"]);
  assert.deepEqual([...(neighborhood?.relatedEdgeIds ?? [])], ["e1"]);

  const controller = createCanvasHighlightController();
  controller.apply(root, "n1", edges);
  assert.equal(flow.classList.contains("has-canvas-highlight"), true);
  assert.equal(n1.classList.contains("is-highlighted"), true);
  assert.equal(n2.classList.contains("is-adjacent"), true);
  assert.equal(n3.classList.contains("is-highlighted") || n3.classList.contains("is-adjacent"), false);
  assert.equal(e1.classList.contains("is-related"), true);
  assert.equal(e2.classList.contains("is-related"), false);

  controller.apply(root, "n3", edges);
  assert.equal(n1.classList.contains("is-highlighted"), false);
  assert.equal(e1.classList.contains("is-related"), false);
  assert.equal(n3.classList.contains("is-highlighted"), true);
  assert.equal(n2.classList.contains("is-adjacent"), true);
  assert.equal(e2.classList.contains("is-related"), true);

  controller.clear();
  assert.equal(flow.classList.contains("has-canvas-highlight"), false);
  assert.equal(n3.classList.contains("is-highlighted"), false);
  assert.equal(n2.classList.contains("is-adjacent"), false);
  assert.equal(e2.classList.contains("is-related"), false);
});

test("cached handles and markers reuse stable object references and omit per-node closures when context handles actions", () => {
  assert.strictEqual(cachedNodeHandles(172), cachedNodeHandles(172));
  assert.notStrictEqual(cachedNodeHandles(172), cachedNodeHandles(180));
  assert.strictEqual(cachedArrowMarker("#38bdf8", 14), cachedArrowMarker("#38bdf8", 14));

  const data: CanvasData = {
    canvas_id: "c1",
    nodes: [makeNode("root", "Root"), makeNode("child", "Child")],
    edges: [{ id: "e1", from_node_id: "root", to_node_id: "child", edge_type: "child" }],
  };
  const emptyBroadcasts = {
    sourceStats: new Map(),
    targetStats: new Map(),
    sourceItems: new Map(),
    overlayEdges: [],
  };
  const flow = toFlow(
    data,
    null,
    null,
    null,
    new Map([["root", 1], ["child", 2]]),
    3,
    new Set(),
    new Set(),
    new Map([["root", ["child"]]]),
    new Map(),
    null,
    new Set(),
    new Set(),
    "hide",
    emptyBroadcasts,
    false,
    true,
  );
  assert.strictEqual(flow.nodes[0]?.handles, flow.nodes[1]?.handles);
  assert.equal("onExpandNode" in (flow.nodes[0]?.data ?? {}), false);
  assert.equal("onCollapseNode" in (flow.nodes[0]?.data ?? {}), false);
  assert.equal("onRevealMoreChildren" in (flow.nodes[0]?.data ?? {}), false);
});

test("searchableTextForNode caches by node object identity and refreshes on delta replacement", () => {
  const first = makeNode("n1", "SQL Injection", { severity: "high" });
  const text1 = searchableTextForNode(first);
  assert.match(text1, /sql injection/);
  assert.match(text1, /high/);
  assert.equal(searchableTextForNode(first), text1);

  const updated = { ...first, title: "SSRF Bypass" };
  assert.match(searchableTextForNode(updated), /ssrf bypass/);
});

test("applyEdgeZoomBoostVar skips redundant DOM writes when zoom stays in the same boost bucket", () => {
  let writeCount = 0;
  const target = {
    style: {
      setProperty() {
        writeCount += 1;
      },
    },
  };
  applyEdgeZoomBoostVar(target, 1);
  assert.equal(writeCount, 2, "first write sets both boost and stroke vars");
  applyEdgeZoomBoostVar(target, 0.8);
  applyEdgeZoomBoostVar(target, 1.5);
  assert.equal(writeCount, 2, "zoom >= 0.5 keeps boost=1 without redundant style writes");
  applyEdgeZoomBoostVar(target, 0.25);
  assert.equal(writeCount, 4, "crossing into zoomed-out boost writes updated vars");
  applyEdgeZoomBoostVar(target, 0.249);
  assert.equal(writeCount, 4, "sub-epsilon zoom jitter skips style rewrite");
});

test("auxiliary canvas polling pauses when tab is inactive or document is hidden", () => {
  assert.equal(shouldPollCanvasAuxiliary(true, false), true);
  assert.equal(shouldPollCanvasAuxiliary(false, false), false);
  assert.equal(shouldPollCanvasAuxiliary(true, true), false);
  assert.equal(shouldPollCanvasAuxiliary(false, true), false);
});

test("computeExportPixelRatio improves Retina clarity within the 4096px edge cap", () => {
  assert.equal(computeExportPixelRatio(1600, 900, 2), 2);
  assert.equal(computeExportPixelRatio(1600, 900, 3), 2);
  assert.equal(computeExportPixelRatio(1600, 900, 1), 1);
  assert.ok(computeExportPixelRatio(3200, 1800, 2) * 3200 <= 4096 + 1e-6);
  assert.equal(computeExportPixelRatio(4096, 2000, 2), 1);
});

test("ELK worker graph payload round-trips cleanly without DOM dependencies", () => {
  const nodes = [makeNode("root"), makeNode("fact")];
  nodes[0]!.node_type = "root";
  const edges = [{ id: "e1", from_node_id: "root", to_node_id: "fact", edge_type: "to" as const }];
  const graph = buildElkGraph(nodes, edges);
  assert.equal(graph.children.length, 2);
  assert.equal(graph.edges.length, 1);
  const serialized = extractElkLayoutEntries({
    children: [
      { id: "root", x: 10, y: 20 },
      { id: "fact", x: 400, y: 20 },
    ],
    edges: [
      {
        id: "e1",
        sections: [{ startPoint: { x: 290, y: 106 }, endPoint: { x: 400, y: 106 } }],
      },
    ],
  });
  const hydrated = hydrateElkLayoutResult(serialized);
  assert.deepEqual(hydrated.positions.get("root"), { x: 10, y: 20 });
  assert.equal(hydrated.edgePoints.get("e1")?.length, 2);
});

test("canvas components use React.memo and motion CSS avoids box-shadow/filter repaint storms", () => {
  const nodesSrc = readFileSync(new URL("./nodes.tsx", import.meta.url), "utf8");
  const edgeSrc = readFileSync(new URL("./orthogonal-edge.tsx", import.meta.url), "utf8");
  const motionCss = readFileSync(new URL("./canvas-motion.css", import.meta.url), "utf8");
  const layoutSrc = readFileSync(new URL("./layout.ts", import.meta.url), "utf8");
  const canvasViewSrc = readFileSync(new URL("./CanvasView.tsx", import.meta.url), "utf8");

  assert.match(nodesSrc, /const BaseNode = memo\(/);
  assert.match(edgeSrc, /export const OrthogonalEdge = memo\(/);
  assert.match(layoutSrc, /new Worker\(new URL\("\.\/canvas\/elk-layout\.worker\.ts",\s*import\.meta\.url\)/);
  assert.doesNotMatch(canvasViewSrc, /const \[hovered,\s*setHovered\]/);
  assert.doesNotMatch(motionCss, /@keyframes deepsonar-node-breathe[\s\S]*?box-shadow:/);
  assert.doesNotMatch(motionCss, /\bfilter:\s*(?:saturate|brightness|drop-shadow)/);
  assert.match(motionCss, /\.canvas-view-root\.is-viewport-moving[\s\S]*backdrop-filter:\s*none/);
  assert.match(motionCss, /\.react-flow\.has-canvas-highlight/);
});

test("#1609 ELK worker async startup/runtime failures transparently fall back to main-thread ELK", async () => {
  const nodes = [
    { ...makeNode("root"), node_type: "root" as const },
    { ...makeNode("hub"), node_type: "job" as const },
    { ...makeNode("fact"), node_type: "fact" as const },
  ];
  const edges = [
    { id: "e1", from_node_id: "root", to_node_id: "hub" },
    { id: "e2", from_node_id: "hub", to_node_id: "fact" },
  ];

  // Baseline main-thread ELK coordinates (no Worker global).
  const originalWorker = (globalThis as { Worker?: unknown }).Worker;
  Reflect.deleteProperty(globalThis, "Worker");
  _resetElkWorkerStateForTests();
  const baseline = await elkLayout(nodes, edges);
  assert.equal(baseline.positions.size, 3);

  try {
    // 1. Worker async onerror (e.g. script load/CSP failure) falls back to main thread and disables broken Worker.
    let workerConstructions = 0;
    let terminatedCount = 0;
    class AsyncFailingWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: ((ev: ErrorEvent) => void) | null = null;
      constructor() {
        workerConstructions += 1;
      }
      postMessage() {
        setTimeout(() => {
          this.onerror?.({ message: "Failed to load module worker" } as ErrorEvent);
        }, 5);
      }
      terminate() {
        terminatedCount += 1;
      }
    }
    (globalThis as { Worker?: unknown }).Worker = AsyncFailingWorker;
    _resetElkWorkerStateForTests();

    const recovered = await elkLayout(nodes, edges);
    assert.equal(workerConstructions, 1);
    assert.equal(terminatedCount, 1);
    assert.deepEqual(recovered.positions, baseline.positions, "async worker error must resolve with main-thread ELK positions");

    // Subsequent layouts stay on main thread instead of spawning broken workers again.
    const second = await elkLayout(nodes, edges);
    assert.equal(workerConstructions, 1, "disabled worker must not be reconstructed");
    assert.deepEqual(second.positions, baseline.positions);

    // 2. Worker response { ok: false } also falls back to main-thread ELK.
    let payloadFailConstructions = 0;
    class PayloadErrorWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: ((ev: ErrorEvent) => void) | null = null;
      constructor() {
        payloadFailConstructions += 1;
      }
      postMessage(req: { id: number }) {
        queueMicrotask(() => {
          this.onmessage?.({ data: { id: req.id, ok: false, error: "worker internal crash" } } as MessageEvent);
        });
      }
      terminate() {}
    }
    (globalThis as { Worker?: unknown }).Worker = PayloadErrorWorker;
    _resetElkWorkerStateForTests();
    const recoveredFromPayloadError = await elkLayout(nodes, edges);
    assert.equal(payloadFailConstructions, 1);
    assert.deepEqual(recoveredFromPayloadError.positions, baseline.positions);
  } finally {
    _resetElkWorkerStateForTests();
    if (originalWorker === undefined) Reflect.deleteProperty(globalThis, "Worker");
    else (globalThis as { Worker?: unknown }).Worker = originalWorker;
  }
});
