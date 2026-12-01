import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

// 组件级用例：确认目标环境的输入是受控的，且改动会通过回调回到调用方（#1320 评审要求）。
test("#1320 目标环境输入受控并回调到调用方", async context => {
  const hooks = registerHooks({ load(url, options, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
    return nextLoad(url, options);
  } });
  context.after(() => hooks.deregister());
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import("react-dom/client");
  const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");

  let software = "", version = "";
  const root = createRoot(dom.window.document.getElementById("root")!);
  const render = async () => {
    await act(async () => {
      root.render(createElement(TaskEnvironmentFields, {
        software, version,
        onSoftware: (value: string) => { software = value; void render(); },
        onVersion: (value: string) => { version = value; void render(); },
      }));
    });
  };
  try {
    await render();
    const inputs = [...dom.window.document.querySelectorAll("input")];
    assert.equal(inputs.length, 2, "必须渲染软件与版本两个输入");
    const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(inputs[0], "openharmony");
      inputs[0].dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(software, "openharmony", "软件输入必须回调到调用方");
    await act(async () => {
      set.call(inputs[1], "16.0");
      inputs[1].dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(version, "16.0", "版本输入必须回调到调用方");
    // 受控值回写：重新渲染后 input 的值应等于调用方状态。
    await render();
    const after = [...dom.window.document.querySelectorAll("input")];
    assert.equal(after[0].value, "openharmony");
    assert.equal(after[1].value, "16.0");
  } finally {
    await act(async () => { root.unmount(); });
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test("#1320 留空时提示「沿用已有环境」，填写后提示会冻结进快照", async context => {
  const hooks = registerHooks({ load(url, options, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
    return nextLoad(url, options);
  } });
  context.after(() => hooks.deregister());
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import("react-dom/client");
  const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const render = async (software: string, version: string) => {
    await act(async () => {
      root.render(createElement(TaskEnvironmentFields, { software, version,
        onSoftware: () => {}, onVersion: () => {} }));
    });
    return dom.window.document.body.textContent ?? "";
  };
  try {
    assert.match(await render("", ""), /留空即不声明/u, "留空时必须说明不声明");
    assert.match(await render("", ""), /未证实/u, "留空必须说明相关条目按未证实处理");
    assert.match(await render("openharmony", "16.0"), /冻结进快照/u, "填写后必须说明会冻结进快照");
  } finally {
    await act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test("#1320 项目有默认环境时提示沿用，可覆盖", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  const saved = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");
    const root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => {
      root.render(createElement(TaskEnvironmentFields, {
        software: "", version: "", onSoftware: () => {}, onVersion: () => {},
        projectDefault: { state: "default", value: { software: "openharmony", version: "2.0" } },
      }));
    });
    const text = dom.window.document.body.textContent ?? "";
    assert.match(text, /沿用：项目默认 openharmony 2\.0/u, "有项目默认时必须说明沿用");
    assert.match(text, /填写可覆盖/u, "必须说明可覆盖");
    assert.doesNotMatch(text, /未证实/u, "有默认时不应再说按未证实处理");
  } finally {
    Object.assign(globalThis, saved);
  }
});

test("#1320 读取失败不能当成没有默认", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  const saved = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const { createElement, act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");
    const root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => {
      root.render(createElement(TaskEnvironmentFields, {
        software: "", version: "", onSoftware: () => {}, onVersion: () => {},
        projectDefault: { state: "unavailable" },
      }));
    });
    const text = dom.window.document.body.textContent ?? "";
    assert.match(text, /暂时无法预览项目默认环境/u, "读取失败只说暂时无法预览");
    assert.doesNotMatch(text, /未证实/u, "读取失败不得说成按未证实处理");
    assert.match(text, /提交会重新读取/u, "读取失败要说明提交时会重新读取，而不是断言一定被拒绝");
    assert.doesNotMatch(text, /会被服务端拒绝|按「未声明」提交/u, "不得把预览失败写成确定的创建结果");
  } finally {
    Object.assign(globalThis, saved);
  }
});
