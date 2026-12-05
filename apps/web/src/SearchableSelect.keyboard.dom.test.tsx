import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { SearchableSelect } from "./SearchableSelect.js";

const GLOBALS = ["window", "document", "HTMLElement", "Element", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const;

function setup() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const replacements: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return { dom, root };
}

function teardown(dom: JSDOM, root: ReturnType<typeof createRoot>) {
  act(() => root.unmount());
  dom.window.close();
  for (const key of GLOBALS) delete (globalThis as Record<string, unknown>)[key];
}

function Harness() {
  const [value, setValue] = useState("");
  return createElement(SearchableSelect, {
    ariaLabel: "知识类型",
    searchable: false,
    value,
    onChange: setValue,
    placeholder: "全部类型",
    options: [{ value: "memory", label: "记忆" }, { value: "skill", label: "Skill" }],
  });
}

function key(dom: JSDOM, target: HTMLElement, name: string) {
  target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
}

test("keyboard moves and applies a searchless select", { timeout: 4000 }, async () => {
  const { dom, root } = setup();
  await act(async () => { root.render(createElement(Harness)); });
  const trigger = dom.window.document.querySelector("[aria-label='知识类型']") as HTMLButtonElement;
  await act(async () => { trigger.click(); });
  const list = dom.window.document.querySelector("[role='listbox']") as HTMLElement;
  assert.equal(dom.window.document.activeElement, list);
  await act(async () => { key(dom, list, "ArrowDown"); });
  await act(async () => { key(dom, list, "Enter"); });
  assert.equal(trigger.textContent?.includes("Skill"), true);
  assert.equal(dom.window.document.querySelector("[role='listbox']"), null);
  assert.equal(dom.window.document.activeElement, trigger, "Enter 应用后焦点必须回到触发按钮，才能继续 Tab");
  teardown(dom, root);
});

test("escape closes a searchless select and returns focus", { timeout: 4000 }, async () => {
  const { dom, root } = setup();
  await act(async () => { root.render(createElement(Harness)); });
  const trigger = dom.window.document.querySelector("[aria-label='知识类型']") as HTMLButtonElement;
  await act(async () => { trigger.click(); });
  assert.ok(dom.window.document.querySelector("[role='listbox']"));
  await act(async () => { dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  assert.equal(dom.window.document.querySelector("[role='listbox']"), null);
  assert.equal(dom.window.document.activeElement, trigger);
  teardown(dom, root);
});
