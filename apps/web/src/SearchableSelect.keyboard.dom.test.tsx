import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { SearchableMultiSelect, SearchableSelect } from "./SearchableSelect.js";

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

test("单选与多选弹层对齐触发框，重排后重新定位且不越过视口", async () => {
  const { dom, root } = setup();
  try {
    // React 在导入时未见 DOM，会对搜索输入启用旧式事件探测。
    Object.assign(dom.window.HTMLInputElement.prototype, { attachEvent() {}, detachEvent() {} });
    const options = [{ value: "review", label: "独立复核" }];
    await act(async () => root.render(createElement("div", null,
      createElement(SearchableMultiSelect, { value: [], onChange() {}, options, placeholder: "全部类型" }),
      createElement(SearchableSelect, { value: "", onChange() {}, options, placeholder: "全部状态", searchable: false }),
    )));
    const doc = dom.window.document;
    for (const trigger of doc.querySelectorAll<HTMLButtonElement>('[role="combobox"]')) {
      let rect = new dom.window.DOMRect(88, 50, trigger.textContent === "全部类型" ? 242 : 136, 44);
      trigger.getBoundingClientRect = () => rect;
      await act(async () => trigger.click());
      const popup = doc.querySelector<HTMLElement>('[role="listbox"]')!;
      assert.equal(popup.style.width, `${rect.width}px`);
      assert.equal(popup.style.left, "88px");
      rect = new dom.window.DOMRect(900, 690, 156, 44);
      await act(async () => { dom.window.dispatchEvent(new dom.window.Event("resize")); });
      assert.equal(popup.style.width, "156px");
      assert.equal(popup.style.left, "856px");
      assert.equal(popup.style.bottom, "84px");
      await act(async () => key(dom, trigger, "Escape"));
    }
  } finally {
    teardown(dom, root);
  }
});

function HiddenNeighborsHarness() {
  const [value, setValue] = useState("");
  return createElement("div", null,
    createElement("button", { id: "before" }, "上一个"),
    createElement(SearchableSelect, {
      ariaLabel: "知识类型", searchable: false, value, onChange: setValue, placeholder: "全部类型",
      options: [{ value: "memory", label: "记忆" }, { value: "skill", label: "Skill" }],
    }),
    // 隐藏区域里的按钮：Tab 必须跳过它们。
    createElement("div", { hidden: true }, createElement("button", { id: "hidden-container" }, "隐藏区")),
    createElement("div", { "aria-hidden": "true" }, createElement("button", { id: "aria-hidden-container" }, "隐藏区2")),
    createElement("button", { id: "after" }, "下一个"));
}

function NeighborsHarness() {
  const [value, setValue] = useState("");
  return createElement("div", null,
    createElement("button", { id: "before" }, "上一个"),
    createElement(SearchableSelect, {
      ariaLabel: "知识类型", searchable: false, value, onChange: setValue, placeholder: "全部类型",
      options: [{ value: "memory", label: "记忆" }, { value: "skill", label: "Skill" }],
    }),
    createElement("button", { id: "after" }, "下一个"));
}

test("Tab closes the popup and keeps the page focus order", { timeout: 4000 }, async () => {
  const { dom, root } = setup();
  await act(async () => { root.render(createElement(NeighborsHarness)); });
  const trigger = dom.window.document.querySelector("[aria-label='知识类型']") as HTMLButtonElement;
  await act(async () => { trigger.click(); });
  const list = dom.window.document.querySelector("[role='listbox']") as HTMLElement;
  assert.equal(dom.window.document.activeElement, list);
  await act(async () => { key(dom, list, "Tab"); });
  assert.equal(dom.window.document.querySelector("[role='listbox']"), null, "Tab 后菜单必须关闭");
  assert.equal(dom.window.document.activeElement?.id, "after", "Tab 应到触发按钮后面的控件");

  // Shift+Tab 反向：回到触发按钮前面的控件。
  await act(async () => { trigger.click(); });
  assert.ok(dom.window.document.querySelector("[role='listbox']"));
  const reopened = dom.window.document.querySelector("[role='listbox']") as HTMLElement;
  await act(async () => {
    reopened.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.document.querySelector("[role='listbox']"), null, "Shift+Tab 后菜单必须关闭");
  assert.equal(dom.window.document.activeElement?.id, "before", "Shift+Tab 应到触发按钮前面的控件");
  teardown(dom, root);
});

test("Tab skips controls inside hidden regions", { timeout: 4000 }, async () => {
  const { dom, root } = setup();
  await act(async () => { root.render(createElement(HiddenNeighborsHarness)); });
  const trigger = dom.window.document.querySelector("[aria-label='知识类型']") as HTMLButtonElement;
  await act(async () => { trigger.click(); });
  const list = dom.window.document.querySelector("[role='listbox']") as HTMLElement;
  await act(async () => { key(dom, list, "Tab"); });
  assert.equal(dom.window.document.activeElement?.id, "after", "隐藏区域里的按钮必须被跳过");

  await act(async () => { trigger.click(); });
  const reopened = dom.window.document.querySelector("[role='listbox']") as HTMLElement;
  await act(async () => {
    reopened.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.document.querySelector("[role='listbox']"), null, "Shift+Tab 也要关闭菜单");
  assert.equal(dom.window.document.activeElement?.id, "before", "Shift+Tab 跳过隐藏区落到前一个控件");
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
