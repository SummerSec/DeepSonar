import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Position, type Edge, type EdgeProps } from "@xyflow/react";
import { OrthogonalEdge, type OrthogonalEdgeData } from "./orthogonal-edge";

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

  (dom.window.SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({
    x: 0,
    y: -10,
    width: 48,
    height: 14,
    top: -10,
    right: 48,
    bottom: 4,
    left: 0,
    toJSON() {
      return {};
    },
  });

  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    dom,
    cleanup() {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true });
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
      dom.window.close();
    },
  };
}

function makeEdgeProps(overrides: Partial<EdgeProps<Edge<OrthogonalEdgeData>>> = {}): EdgeProps<Edge<OrthogonalEdgeData>> {
  return {
    id: "broadcast:source:target",
    source: "source",
    target: "target",
    sourceX: 10,
    sourceY: 20,
    targetX: 210,
    targetY: 120,
    sourcePosition: Position.Bottom,
    targetPosition: Position.Top,
    selected: false,
    animated: false,
    data: { active: false },
    ...overrides,
  };
}

test("OrthogonalEdge renders broadcast overlay label text and styled background rect", async () => {
  const { dom, cleanup } = installDom();
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <svg>
          <OrthogonalEdge
            {...makeEdgeProps({
              label: "广播 ×2",
              labelStyle: {
                fill: "rgb(34, 197, 94)",
                fontSize: 10,
                fontWeight: 600,
              },
              labelBgStyle: {
                fill: "rgb(15, 23, 42)",
                fillOpacity: 0.96,
                stroke: "rgb(34, 197, 94)",
                strokeOpacity: 0.34,
              },
              labelBgPadding: [5, 3],
              labelBgBorderRadius: 4,
            })}
          />
        </svg>,
      );
    });

    const textEl = container.querySelector("text.react-flow__edge-text");
    assert.ok(textEl, "expected SVG edge label text element to render");
    assert.equal(textEl.textContent, "广播 ×2");
    assert.equal((textEl as SVGTextElement).style.fill, "rgb(34, 197, 94)");
    assert.equal((textEl as SVGTextElement).style.fontSize, "10px");

    const bgRect = container.querySelector("rect.react-flow__edge-textbg");
    assert.ok(bgRect, "expected SVG edge label background rect to render");
    assert.equal((bgRect as SVGRectElement).style.fill, "rgb(15, 23, 42)");
    assert.equal(bgRect.getAttribute("rx"), "4");
    assert.equal(bgRect.getAttribute("ry"), "4");
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("OrthogonalEdge respects labelShowBg=false and omits background rect", async () => {
  const { dom, cleanup } = installDom();
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <svg>
          <OrthogonalEdge
            {...makeEdgeProps({
              label: "广播",
              labelShowBg: false,
            })}
          />
        </svg>,
      );
    });

    const textEl = container.querySelector("text.react-flow__edge-text");
    assert.ok(textEl);
    assert.equal(textEl.textContent, "广播");
    assert.equal(container.querySelector("rect.react-flow__edge-textbg"), null);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});
