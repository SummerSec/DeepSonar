import assert from "node:assert/strict";
import test from "node:test";
import { act, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Position, type Edge, type EdgeProps } from "@xyflow/react";
import { orthogonalBusPoints, pathMidpoint, snapOrthogonalEndpoints } from "./edge-path";
import { OrthogonalEdge, type OrthogonalEdgeData } from "./orthogonal-edge";

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };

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

  setGlobal("window", dom.window);
  setGlobal("document", dom.window.document);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  return {
    dom,
    cleanup() {
      dom.window.close();
      for (const [key, descriptor] of prev) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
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
    style: {
      stroke: "rgb(34, 197, 94)",
      strokeWidth: "calc(2px * var(--deepsonar-edge-zoom-boost, 1))",
      strokeDasharray: "9 6",
      opacity: 0.94,
      "--deepsonar-edge-speed": "2.2s",
    } as CSSProperties,
    ...overrides,
  };
}

test("OrthogonalEdge renders broadcast overlay label, padding geometry, midpoint transform, and isolates stroke styles from text", async () => {
  const { dom, cleanup } = installDom();
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const props = makeEdgeProps({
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
  });

  const source = { x: props.sourceX, y: props.sourceY };
  const target = { x: props.targetX, y: props.targetY };
  const expectedMid = pathMidpoint(snapOrthogonalEndpoints(orthogonalBusPoints(source, target), source, target));

  try {
    await act(async () => {
      root.render(
        <svg>
          <OrthogonalEdge {...props} />
        </svg>,
      );
    });

    const outerGroup = container.querySelector("svg > g") as SVGGElement | null;
    assert.ok(outerGroup, "expected outer <g> wrapper");
    assert.equal(outerGroup.style.stroke, "");
    assert.equal(outerGroup.style.strokeWidth, "");
    assert.equal(outerGroup.style.strokeDasharray, "");
    assert.equal(outerGroup.style.opacity, "0.94");
    assert.equal(outerGroup.style.getPropertyValue("--deepsonar-edge-speed"), "2.2s");

    const edgePath = container.querySelector("path.react-flow__edge-path") as SVGPathElement | null;
    assert.ok(edgePath, "expected edge path element");
    assert.equal(edgePath.style.stroke, "rgb(34, 197, 94)");
    assert.equal(edgePath.style.strokeWidth, "calc(2px * var(--deepsonar-edge-zoom-boost, 1))");
    assert.equal(edgePath.style.strokeDasharray, "9 6");

    const textWrapper = container.querySelector("g.react-flow__edge-textwrapper");
    assert.ok(textWrapper, "expected EdgeText wrapper group");
    assert.equal(
      textWrapper.getAttribute("transform"),
      `translate(${expectedMid.x - 48 / 2} ${expectedMid.y - 14 / 2})`,
    );

    const textEl = container.querySelector("text.react-flow__edge-text") as SVGTextElement | null;
    assert.ok(textEl, "expected SVG edge label text element to render");
    assert.equal(textEl.textContent, "广播 ×2");
    assert.equal(textEl.style.fill, "rgb(34, 197, 94)");
    assert.equal(textEl.style.fontSize, "10px");
    assert.equal(textEl.style.stroke, "");
    assert.equal(textEl.style.strokeWidth, "");

    const bgRect = container.querySelector("rect.react-flow__edge-textbg") as SVGRectElement | null;
    assert.ok(bgRect, "expected SVG edge label background rect to render");
    assert.equal(bgRect.style.fill, "rgb(15, 23, 42)");
    assert.equal(bgRect.getAttribute("rx"), "4");
    assert.equal(bgRect.getAttribute("ry"), "4");
    assert.equal(bgRect.getAttribute("x"), "-5");
    assert.equal(bgRect.getAttribute("y"), "-3");
    assert.equal(bgRect.getAttribute("width"), "58");
    assert.equal(bgRect.getAttribute("height"), "20");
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
