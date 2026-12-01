import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

type Resolver = (value: unknown) => void;

/**
 * #1320：项目默认环境的加载竞态。
 * 切到 B 之后，A 的迟到结果不得覆盖 B 的结论；读取中也必须与"没有默认"区分。
 */
test("#1320 项目切换后迟到的旧结果不得覆盖新项目", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  const saved = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const pending: Record<string, Resolver> = {};
  try {
    const api = (await import("../api.js")).api as unknown as Record<string, unknown>;
    api.project = (id: string) => new Promise((resolve) => { pending[id] = resolve as Resolver; });
    const { createElement, act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { useProjectDefault } = await import("./use-project-default.js");
    function Probe({ projectId }: { projectId: string }) {
      const state = useProjectDefault(projectId);
      return createElement("p", null,
        state.state === "default" ? `default:${state.value.software}:${state.value.version}` : state.state);
    }
    const root = createRoot(dom.window.document.getElementById("root")!);
    const text = () => dom.window.document.body.textContent ?? "";

    await act(async () => { root.render(createElement(Probe, { projectId: "A" })); });
    assert.match(text(), /loading/u, "未返回前必须是读取中，不能先说没有默认");

    await act(async () => { root.render(createElement(Probe, { projectId: "B" })); });
    assert.match(text(), /loading/u, "切到 B 的第一帧不得沿用 A 的结论");

    await act(async () => { pending.B({ target_environment: null }); await Promise.resolve(); });
    assert.match(text(), /absent/u, "B 确实没配置 → absent");

    await act(async () => { pending.A({ target_environment: { software: "openharmony", version: "2.0" } }); await Promise.resolve(); });
    assert.match(text(), /absent/u, "A 的迟到结果不得覆盖 B");
    assert.doesNotMatch(text(), /openharmony/u, "旧项目的默认值不得回显");
  } finally {
    Object.assign(globalThis, saved);
  }
});
