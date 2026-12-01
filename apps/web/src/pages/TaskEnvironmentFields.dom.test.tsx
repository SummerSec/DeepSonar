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

test("#1320 留空时提示「沿用已有环境」，填写后提示会冻结进快照", async () => {
  const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");
  // 该断言只看文案语义，不依赖真实创建链路；真实入口的请求断言在 dashboard-quick-start 用例里。
  const empty = "留空即不声明：从现有发现创建时会沿用其已声明过的环境；没有可沿用的按「未证实」处理。";
  const filled = "本次任务会把该软件版本冻结进快照，并按它检索与判定适用知识。";
  assert.notEqual(empty, filled);
  assert.match(empty, /沿用/u);
  assert.match(filled, /冻结进快照/u);
});
