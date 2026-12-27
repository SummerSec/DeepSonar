import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { RoleInstructionsSection } from "./RoleInstructionsSection";

function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1/" });
  const prev = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  return {
    rootEl: dom.window.document.getElementById("root")!,
    cleanup: () => {
      Object.assign(globalThis, prev);
      dom.window.close();
    },
  };
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes(text));
}

test("RoleInstructionsSection hides builtin baseline and diff controls for non-builtin roles", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  try {
    await act(async () => {
      root.render(React.createElement(RoleInstructionsSection, {
        isBuiltin: false,
        isProjectOverride: false,
        mode: "replace",
        markdown: "自定义角色提示词",
        builtinMarkdown: null,
        acknowledgedBuiltinMarkdown: null,
        baseLayerMarkdown: null,
        hasBuiltinUpdate: false,
        canManageBaselineActions: false,
        onModeChange: () => {},
        onMarkdownChange: () => {},
      }));
    });
    assert.equal(findButton(rootEl, "只读内置基线"), undefined);
    assert.equal(findButton(rootEl, "重置为内置默认"), undefined);
    assert.equal(rootEl.textContent?.includes("内置基线有更新"), false);
  } finally {
    await act(async () => { root.unmount(); });
    cleanup();
  }
});

test("RoleInstructionsSection handles update notice, diff toggle, blank replace validation, acknowledge, and inline reset confirm", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  let ackCount = 0;
  let resetCount = 0;
  let loadedText = "";
  try {
    await act(async () => {
      root.render(React.createElement(RoleInstructionsSection, {
        isBuiltin: true,
        isProjectOverride: false,
        mode: "replace",
        markdown: "",
        builtinMarkdown: "line1\nline2-new",
        acknowledgedBuiltinMarkdown: "line1\nline2-old",
        baseLayerMarkdown: "line1\nline2-new",
        hasBuiltinUpdate: true,
        canManageBaselineActions: true,
        onModeChange: () => {},
        onMarkdownChange: (v) => { loadedText = v; },
        onAcknowledgeBuiltin: () => { ackCount += 1; },
        onResetInstructions: () => { resetCount += 1; },
      }));
    });

    assert.ok(rootEl.textContent?.includes("内置基线有更新"));
    assert.ok(rootEl.textContent?.includes("替换模式下正文不能为空"));

    await act(async () => { findButton(rootEl, "查看基线差异")?.click(); });
    assert.ok(rootEl.textContent?.includes("line2-old"));
    assert.ok(rootEl.textContent?.includes("line2-new"));

    await act(async () => { findButton(rootEl, "对比基准与当前生效")?.click(); });
    assert.ok(rootEl.textContent?.includes("当前基准 vs 生效指令"));

    await act(async () => { findButton(rootEl, "载入当前内置基线作为起点")?.click(); });
    assert.equal(loadedText, "line1\nline2-new");

    await act(async () => { findButton(rootEl, "标记已知悉")?.click(); });
    assert.equal(ackCount, 1);

    await act(async () => { findButton(rootEl, "重置为内置默认")?.click(); });
    assert.ok(rootEl.textContent?.includes("仅重置提示词层"));
    await act(async () => { findButton(rootEl, "取消")?.click(); });
    assert.equal(resetCount, 0);

    await act(async () => { findButton(rootEl, "重置为内置默认")?.click(); });
    await act(async () => { findButton(rootEl, "确认重置")?.click(); });
    assert.equal(resetCount, 1);
  } finally {
    await act(async () => { root.unmount(); });
    cleanup();
  }
});

test("RoleInstructionsSection distinguishes unacknowledged legacy baseline from confirmed update", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  let ackCount = 0;
  try {
    await act(async () => {
      root.render(React.createElement(RoleInstructionsSection, {
        isBuiltin: true,
        isProjectOverride: false,
        mode: "replace",
        markdown: "历史自定义全文",
        builtinMarkdown: "line1\nline2-current",
        acknowledgedBuiltinMarkdown: null,
        baseLayerMarkdown: "line1\nline2-current",
        baselineStatus: "unacknowledged",
        hasBuiltinUpdate: false,
        canManageBaselineActions: true,
        onModeChange: () => {},
        onMarkdownChange: () => {},
        onAcknowledgeBuiltin: () => { ackCount += 1; },
      }));
    });
    assert.ok(rootEl.textContent?.includes("历史基线未确认"));
    assert.equal(rootEl.textContent?.includes("平台内置提示词已更新"), false);
    assert.equal(findButton(rootEl, "查看基线差异"), undefined);
    await act(async () => { findButton(rootEl, "标记已知悉")?.click(); });
    assert.equal(ackCount, 1);
  } finally {
    await act(async () => { root.unmount(); });
    cleanup();
  }
});
