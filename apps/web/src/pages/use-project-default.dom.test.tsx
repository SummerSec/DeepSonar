import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

type Resolver = (value: unknown) => void;
type Rejector = (reason?: unknown) => void;

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://127.0.0.1",
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

/**
 * #1320：项目默认环境的加载竞态。
 * 切到 B 之后，A 的迟到结果不得覆盖 B 的结论；读取中也必须与"没有默认"区分。
 */
test("#1320 项目切换后迟到的旧结果不得覆盖新项目", async () => {
  const env = installDom();
  const pending: Record<string, Resolver> = {};
  const api = (await import("../api.js")).api as unknown as Record<string, unknown>;
  const origProject = api.project;
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useProjectDefault } = await import("./use-project-default.js");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    api.project = (id: string) => new Promise((resolve) => { pending[id] = resolve as Resolver; });
    function Probe({ projectId }: { projectId?: string }) {
      const state = useProjectDefault(projectId);
      return createElement(
        "p",
        null,
        state.state === "default" ? `default:${state.value.software ?? ""}:${state.value.version ?? ""}` : state.state,
      );
    }
    const text = () => env.dom.window.document.body.textContent ?? "";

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
    await act(async () => { root.unmount(); });
    api.project = origProject;
    env.restore();
  }
});

test("#1320 projectId 为空、纯空白默认与读取失败均准确归类", async () => {
  const env = installDom();
  const pending: Record<string, { resolve: Resolver; reject: Rejector }> = {};
  const api = (await import("../api.js")).api as unknown as Record<string, unknown>;
  const origProject = api.project;
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useProjectDefault } = await import("./use-project-default.js");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  let calls = 0;
  try {
    api.project = (id: string) => {
      calls += 1;
      return new Promise((resolve, reject) => {
        pending[id] = { resolve: resolve as Resolver, reject };
      });
    };
    function Probe({ projectId }: { projectId?: string }) {
      const state = useProjectDefault(projectId);
      return createElement(
        "p",
        null,
        state.state === "default" ? `default:${state.value.software ?? ""}:${state.value.version ?? ""}` : state.state,
      );
    }
    const text = () => env.dom.window.document.body.textContent ?? "";

    await act(async () => { root.render(createElement(Probe, { projectId: undefined })); });
    assert.equal(text(), "absent", "未选项目或新建项目时直接返回 absent");
    assert.equal(calls, 0, "projectId 为空时不得发请求");

    await act(async () => { root.render(createElement(Probe, { projectId: "W" })); });
    await act(async () => {
      pending.W.resolve({ target_environment: { software: "   ", version: "\t" } });
      await Promise.resolve();
    });
    assert.equal(text(), "absent", "纯空白软件/版本必须归一化为 absent");

    await act(async () => { root.render(createElement(Probe, { projectId: "T" })); });
    await act(async () => {
      pending.T.resolve({ target_environment: { software: " openharmony ", version: " 5.0 " } });
      await Promise.resolve();
    });
    assert.equal(text(), "default:openharmony:5.0", "合法默认值应去掉首尾空白");

    await act(async () => { root.render(createElement(Probe, { projectId: "ERR" })); });
    await act(async () => {
      pending.ERR.reject(new Error("network down"));
      await Promise.resolve();
    });
    assert.equal(text(), "unavailable", "读取失败必须返回 unavailable 而非 absent");
  } finally {
    await act(async () => { root.unmount(); });
    api.project = origProject;
    env.restore();
  }
});
