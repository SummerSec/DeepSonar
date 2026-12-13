import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = [
  "./CanvasView.tsx",
  "./canvas/canvas-filter.ts",
  "./canvas/canvas-projection.ts",
  "./canvas/CanvasFilterPanel.tsx",
  "./canvas/CanvasLedgerStack.tsx",
  "./canvas/CanvasMiniMap.tsx",
  "./canvas/CanvasViewportController.tsx",
  "./canvas/useCanvasExportImage.ts",
  "./canvas/useCanvasLayout.ts",
  "./canvas/useCanvasSync.ts",
]
  .map((rel) => readFileSync(new URL(rel, import.meta.url), "utf8"))
  .join("\n");

test("画布只为活跃目标和计划中的广播显示流动信号，保留原始路径与静态模式", () => {
  const edge = readFileSync(new URL("./orthogonal-edge.tsx", import.meta.url), "utf8");
  const motion = readFileSync(new URL("./canvas-motion.css", import.meta.url), "utf8");
  assert.match(source, /import "@xyflow\/react\/dist\/style.css"/);
  assert.match(source, /motionEnabled && liveNodeIds.has\(e.to_node_id\)/);
  assert.match(source, /motionEnabled && edge.status === "planned"/);
  assert.match(source, /active && subset.nodes.length <= 80 && subset.edges.length <= 160/);
  assert.match(edge, /path=\{path\}[\s\S]*?data\?\.active &&[\s\S]*?d=\{path\}/);
  assert.match(motion, /prefers-reduced-motion: reduce[\s\S]*?\.deepsonar-edge-active-flow \{ display: none/);
});

test("canvas utilities expose accessible toggles and image export", () => {
  assert.match(source, /defaultCanvasFiltersOpen\(/);
  assert.match(source, /const \[broadcastLedgerOpen, setBroadcastLedgerOpen\] = useState\(false\)/);
  assert.match(source, /human-message-status-panel\$\{messagePanelCollapsed \? " is-collapsed" : " is-open"\}/);
  assert.match(source, /aria-expanded=\{!messagePanelCollapsed\}/);
  assert.match(source, /aria-expanded=\{broadcastLedgerOpen\}/);
  assert.match(source, /aria-controls="canvas-broadcast-ledger"/);
  assert.match(source, /filtersOpen \? "is-open" : "is-collapsed"/);
  assert.match(source, /getNodesBounds\(visibleNodes\)/);
  assert.match(source, /getViewportForBounds\(bounds,/);
  assert.match(source, /toPng\(viewport,/);
  assert.match(source, /aria-label=\{exportingImage \? "正在导出当前可见投影" : "导出当前可见投影图片"\}/);
  assert.match(source, /height: nodeHeight/);
  assert.match(source, /<CanvasMiniMap nodes=\{visibleNodes\} \/>/);
  assert.match(source, /pannable/);
  assert.match(source, /zoomable/);
  assert.match(source, /ariaLabel="过程画布缩略图"/);
  assert.doesNotMatch(source, /onlyRenderVisibleElements/);
  assert.match(source, /<Panel position="top-left"/);
  assert.match(source, /<Panel position="bottom-left"/);
  assert.match(source, /canvas-chrome-panel/);
  assert.match(source, /ORTHOGONAL_EDGE_TYPE/);
  assert.match(source, /edgeTypes=\{canvasEdgeTypes\}/);
  assert.match(source, /visibleBroadcastOverlayEdges\(/);
  assert.match(source, /DEFAULT_CHILD_LIMIT/);
  assert.match(source, /DEFAULT_VISIBLE_NODE_BUDGET/);
  assert.match(source, /继续显示 \{Math\.min\(renderTruncated, VISIBLE_NODE_REVEAL_STEP\)\} 个/);
  assert.match(source, /展开全部深度/);
  assert.match(source, /回到默认/);
  assert.match(source, /首批总计 \{DEFAULT_VISIBLE_NODE_BUDGET\} 个节点/);
  assert.match(source, /const elkEdgePoints = elkResult\?\.key === layoutKey \? elkResult\.edgePoints : null/);
  assert.match(source, /elkEdgePoints,\s*fallbackPos,/);
  assert.match(source, /data: \{ points: edgeRoutes\.get\(e\.id\), active \}/);
  assert.match(source, /projected\.add\(focusNodeId\)/, "explicit node focus bypasses the default projection budget");
  assert.match(source, /traceDisplayIds\(baseDisplayIds, traceIds\.nodeIds, traceMode\)/);
  assert.match(source, /导出当前可见投影为 PNG/);
  assert.match(source, /筛选过程节点/);
  assert.match(source, /shouldRecoverViewport\(/);
  assert.match(source, /hasPositiveNodeBounds\(fitTargets\)/);
  assert.match(source, /resolveFitMinZoom\(/);
  assert.match(source, /applyEdgeZoomBoostVar\(/);
  // 显式提供 React Flow 节点 handles 并缓存复用，避免受控 nodes 重建清空 handleBounds 导致连线消失
  assert.match(source, /handles:\s*cachedNodeHandles\(nodeHeight,\s*dims\.width\)/);
  assert.match(source, /\{\s*type:\s*"target"(?:\s+as\s+const)?,\s*position:\s*Position\.Left/);
  assert.match(source, /\{\s*type:\s*"source"(?:\s+as\s+const)?,\s*position:\s*Position\.Right/);
  // ELK 增量更新保留上一份布局坐标，避免先清空再跳回列布局
  assert.doesNotMatch(source, /setElkResult\(null\);\s*\n\s*let alive = true;/);
  // 浮层账本共用垂直堆叠容器，避免互压
  assert.match(source, /className="canvas-ledger-stack"/);
  // 背景点阵随主题变量切换
  assert.match(source, /color="var\(--deepsonar-canvas-grid-dot\)"/);
});

test("task workbench keeps the process canvas mounted when switching tabs", () => {
  const page = readFileSync(new URL("./pages/TaskCanvasPage.tsx", import.meta.url), "utf8");
  assert.match(page, /taskWorkbenchCanvasLayerClass\(tab === "canvas"\)/);
  assert.match(page, /h-full min-h-0 flex-1/);
  assert.doesNotMatch(page, /tab === "canvas" \? "flex flex-col" : "hidden"/);
});
