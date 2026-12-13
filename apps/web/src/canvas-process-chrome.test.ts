import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  broadcastLedgerCountLabel,
  broadcastLedgerHeading,
  CANVAS_FILTER_DESKTOP_MQ,
  CANVAS_FILTER_TOGGLE_LABEL,
  CANVAS_LEGEND_PREF_KEY,
  CANVAS_LEGEND_TOGGLE_LABEL,
  countHiddenTopologyEdges,
  defaultCanvasFiltersOpen,
  hiddenEdgeHint,
  readCanvasLegendCollapsed,
  shouldMountBroadcastLedger,
  visibleTopologyEdges,
  writeCanvasLegendCollapsed,
} from "./canvas-process-chrome";

test("filter dock defaults closed on all viewports", () => {
  assert.equal(CANVAS_FILTER_DESKTOP_MQ, "(min-width: 640px)");
  assert.equal(CANVAS_FILTER_TOGGLE_LABEL, "筛选节点");
  assert.equal(defaultCanvasFiltersOpen({ matches: true }), false);
  assert.equal(defaultCanvasFiltersOpen({ matches: false }), false);
  assert.equal(defaultCanvasFiltersOpen(null), false);
  assert.equal(defaultCanvasFiltersOpen(undefined), false);
});

test("canvas legend defaults collapsed and persists preference", () => {
  assert.equal(CANVAS_LEGEND_TOGGLE_LABEL, "图例");
  assert.equal(CANVAS_LEGEND_PREF_KEY, "deepsonar:canvas-legend");
  const store = new Map<string, string>();
  const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    },
  });
  try {
    assert.equal(readCanvasLegendCollapsed(), true);
    writeCanvasLegendCollapsed(false);
    assert.equal(readCanvasLegendCollapsed(), false);
    writeCanvasLegendCollapsed(true);
    assert.equal(readCanvasLegendCollapsed(), true);
  } finally {
    if (localStorageDescriptor) Object.defineProperty(globalThis, "localStorage", localStorageDescriptor);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

test("depth or filter hiding reports a visible edge count", () => {
  const edges = [
    { id: "a", from_node_id: "root", to_node_id: "hub" },
    { id: "b", from_node_id: "hub", to_node_id: "intent" },
    { id: "c", from_node_id: "intent", to_node_id: "fact" },
  ];
  const visible = visibleTopologyEdges(edges, new Set(["root", "hub"]));
  assert.deepEqual(visible.map((edge) => edge.id), ["a"]);
  assert.equal(countHiddenTopologyEdges(edges.length, visible.length), 2);
  assert.equal(hiddenEdgeHint(2), "已隐藏 2 条边");
  assert.equal(hiddenEdgeHint(0), null);
  assert.equal(countHiddenTopologyEdges(Number.NaN, 1), 0);
});

test("trace hide mode only keeps marked topology edges", () => {
  const edges = [
    { id: "keep", from_node_id: "a", to_node_id: "b" },
    { id: "drop", from_node_id: "a", to_node_id: "c" },
  ];
  const visible = visibleTopologyEdges(edges, new Set(["a", "b", "c"]), {
    active: true,
    mode: "hide",
    edgeIds: new Set(["keep"]),
  });
  assert.deepEqual(visible.map((edge) => edge.id), ["keep"]);
  assert.equal(countHiddenTopologyEdges(2, visible.length), 1);
});

test("broadcast ledger stays mounted at total=0", () => {
  assert.equal(shouldMountBroadcastLedger(null), false);
  assert.equal(shouldMountBroadcastLedger(undefined), false);
  assert.equal(shouldMountBroadcastLedger({ total: 0 }), true);
  assert.equal(shouldMountBroadcastLedger({ total: 3 }), true);
  assert.equal(broadcastLedgerCountLabel(0), "0 条");
  assert.equal(broadcastLedgerHeading(0), "广播账本 · 0 条");
  assert.equal(broadcastLedgerHeading(13, true), "广播账本 · 13+ 条");
});

test("canvas view wires discoverable chrome instead of silent unmount", () => {
  const source = [
    "./CanvasView.tsx",
    "./canvas/CanvasFilterPanel.tsx",
    "./canvas/CanvasLedgerStack.tsx",
  ]
    .map((rel) => readFileSync(new URL(rel, import.meta.url), "utf8"))
    .join("\n");
  const legend = readFileSync(new URL("./CanvasLegend.tsx", import.meta.url), "utf8");
  assert.match(source, /defaultCanvasFiltersOpen\(/);
  assert.match(source, /CANVAS_FILTER_TOGGLE_LABEL/);
  assert.match(source, /<CanvasLegend /);
  assert.match(legend, /CANVAS_LEGEND_TOGGLE_LABEL/);
  assert.match(legend, /readCanvasLegendCollapsed\(/);
  assert.match(legend, /writeCanvasLegendCollapsed\(/);
  assert.match(legend, /canvas-legend-toggle/);
  assert.match(source, /shouldMountBroadcastLedger\(broadcastPage\)/);
  assert.match(source, /hiddenEdgeHint\(/);
  assert.match(source, /broadcastLedgerHeading\(/);
  assert.match(source, /<Panel position="top-left"/);
  assert.match(source, /canvas-chrome-panel/);
  assert.doesNotMatch(source, /broadcastPage && broadcastPage\.total > 0/);
  assert.doesNotMatch(
    source,
    /canvas-filter-toggle[^\n]*min-w-0/,
    "collapsed toggle must not shrink away and leave only 导出",
  );
});

test("collapsed dock keeps 筛选节点 readable and cannot clip to export-only", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  const collapsed = css.match(/\.canvas-filter-panel\.is-collapsed \{[^}]+\}/)?.[0] ?? "";
  assert.match(collapsed, /min-width:\s*12\.5rem/);
  assert.match(collapsed, /max-width:\s*calc\(100% - 32px\)/);
  assert.doesNotMatch(collapsed, /100% - 176px/);
  assert.match(css, /\.canvas-filter-toggle \{[^}]*min-width:\s*8\.5rem/);
  assert.match(css, /\.canvas-filter-toggle \{[^}]*background:\s*var\(--panel-raised\)/);
  assert.match(css, /\.canvas-filter-toggle-label \{[^}]*flex:\s*none/);
  assert.match(css, /html\[data-color-scheme="light"\] \.canvas-filter-toggle-label/);
  assert.match(css, /html\[data-color-scheme="light"\] \.canvas-filter-toggle \{[^}]*background:\s*var\(--panel\)/);
  assert.match(css, /@media \(max-width:\s*639px\)[\s\S]*\.canvas-filter-toggle \{[^}]*min-height:\s*44px/);
});

test("edge strokes keep size, pane var, z-index, and light-theme contrast", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(css, /\.react-flow \.react-flow__edges svg[\s\S]*overflow:\s*visible\s*!important/);
  assert.match(css, /\.react-flow \.react-flow__edges svg[\s\S]*width:\s*1px\s*!important/);
  assert.match(css, /\.react-flow \.react-flow__edges svg[\s\S]*height:\s*1px\s*!important/);
  assert.doesNotMatch(
    css,
    /\.react-flow \.react-flow__edges svg[\s\S]{0,280}height:\s*100%\s*!important/,
    "per-edge SVGs must not be sized to the pane or panned columns clip",
  );
  assert.match(css, /\.react-flow__edges[\s\S]*z-index:\s*1/);
  assert.match(css, /\.react-flow__nodes[\s\S]*z-index:\s*3/);
  assert.match(css, /\.react-flow__edge\.deepsonar-edge\.animated \.react-flow__edge-path/);
  assert.match(css, /\.canvas-filter-panel \{[\s\S]*z-index:\s*50/);
  assert.match(css, /html\[data-color-scheme="light"\] \.react-flow__edge\.deepsonar-edge \.react-flow__edge-path/);
  assert.match(css, /--xy-edge-stroke-default/);
  assert.match(css, /--xy-edge-stroke-width:\s*calc\(2\.4px \* var\(--deepsonar-edge-zoom-boost, 1\)\)/);
  assert.match(css, /--deepsonar-edge-zoom-boost/);
  assert.match(css, /calc\(2\.8px \* var\(--deepsonar-edge-zoom-boost, 1\)\)/);
  assert.match(css, /stroke-width:\s*calc\(2\.4px \* var\(--deepsonar-edge-zoom-boost, 1\)\)\s*!important/);
  assert.match(css, /\.canvas-filter-toggle\b/);
  assert.match(css, /\.canvas-hidden-edge-hint\b/);
});

test("窄视口浮层不再互相叠压（#1065）", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  // 缩略图在 <640 隐藏：140×90 的 MiniMap 会压住筛选面板与广播账本
  assert.match(css, /@media \(max-width: 639px\) \{\s*\.react-flow__minimap \{ display: none; \}/);
  // 展开态右侧给缩略图留通道，否则 768 下筛选面板直接盖住它
  assert.match(css, /@media \(min-width: 640px\) \{\s*\.canvas-filter-panel\.is-open \{ width: min\(760px, calc\(100% - 200px\)\); \}/);
  // 广播账本从右上角改到右下缩放控件上方
  const panelStart = css.indexOf(".broadcast-status-panel {");
  assert.ok(panelStart > 0);
  const panelBlock = css.slice(panelStart, css.indexOf("}", panelStart));
  assert.match(panelBlock, /bottom: 104px;/);
  assert.doesNotMatch(panelBlock, /top: 112px;/);
  // 缩放控件必须压过 xyflow 自带白底（其 style.css 加载顺序在本文件之后）
  assert.match(css, /\.react-flow \.react-flow__controls \{[\s\S]*?background: var\(--surface-control\)/);
  assert.match(css, /\.react-flow \.react-flow__controls \{[\s\S]*?margin-bottom: 22px/);
  // 右下浮层账本共用有界堆叠容器，避免广播账本、人工消息状态与同步错误互压或溢出矮视口
  assert.match(css, /\.canvas-view-root \{[\s\S]*?container-name:\s*canvas-stage/);
  assert.match(css, /\.canvas-ledger-stack \{[\s\S]*?max-height:\s*calc\(100% - 116px\)[\s\S]*?flex-direction:\s*column/);
  assert.match(css, /\.canvas-ledger-stack \.broadcast-status-panel \{[\s\S]*?position:\s*static[\s\S]*?flex-direction:\s*column/);
  assert.match(css, /\.canvas-ledger-stack \.broadcast-sync-error \{[\s\S]*?position:\s*static/);
  assert.match(css, /@container canvas-stage \(max-height:\s*460px\) \{[\s\S]*?\.canvas-ledger-stack \{[\s\S]*?max-height:\s*calc\(100% - 24px\)/);
  assert.match(css, /@container canvas-stage \(max-height:\s*180px\) and \(min-width:\s*480px\) \{[\s\S]*?flex-direction:\s*row/);
  assert.doesNotMatch(css, /\.human-message-status-panel \{[^}]*max-height:\s*36vh/);
  assert.doesNotMatch(css, /\.canvas-ledger-stack \.broadcast-status-panel \{[^}]*max-height:\s*36vh/);
  // depends_on / reviewed_by / tested_by 边样式与主题点阵变量
  assert.match(css, /--deepsonar-canvas-grid-dot:/);
  assert.match(css, /\.deepsonar-edge-depends_on \.react-flow__edge-path/);
  assert.match(css, /\.deepsonar-edge-reviewed_by \.react-flow__edge-path/);
  assert.match(css, /\.deepsonar-edge-tested_by \.react-flow__edge-path/);
  assert.match(css, /\.react-flow__edge\.broadcast-overlay-edge \.react-flow__edge-path \{[\s\S]*?!important/);
});
