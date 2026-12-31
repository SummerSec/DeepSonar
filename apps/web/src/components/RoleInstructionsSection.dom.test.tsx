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
    assert.ok(rootEl.textContent?.includes("基准与当前编辑预览差异"));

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

test("RoleInstructionsSection GitHub diff supports Unified/Split toggle, hunk folding, missing baseline honesty, zero diff, draft safety, and revocation cleanup", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  let modeChanges = 0;
  let markdownChanges = 0;
  const baseLines = Array.from({ length: 18 }, (_, i) => `common-${i + 1}`);
  const nextLines = [...baseLines];
  nextLines[1] = "common-2-new";
  nextLines[16] = "common-17-new";
  const baseText = baseLines.join("\n");
  const nextText = nextLines.join("\n");

  const renderProps = (overrides: Partial<React.ComponentProps<typeof RoleInstructionsSection>> = {}) =>
    React.createElement(RoleInstructionsSection, {
      isBuiltin: true,
      isProjectOverride: false,
      mode: "append",
      markdown: "unsaved draft line",
      builtinMarkdown: nextText,
      acknowledgedBuiltinMarkdown: baseText,
      baseLayerMarkdown: nextText,
      hasBuiltinUpdate: true,
      canManageBaselineActions: true,
      onModeChange: () => { modeChanges += 1; },
      onMarkdownChange: () => { markdownChanges += 1; },
      ...overrides,
    });

  try {
    await act(async () => { root.render(renderProps()); });
    await act(async () => { findButton(rootEl, "查看基线差异")?.click(); });

    // 显式版本头 + 统计 + +/− 符号 + 折叠未改动行
    assert.ok(rootEl.textContent?.includes("上次已确认基线"));
    assert.ok(rootEl.textContent?.includes("当前内置基线"));
    assert.ok(rootEl.textContent?.includes("+2"));
    assert.ok(rootEl.textContent?.includes("−2"));
    assert.ok(rootEl.textContent?.includes("展开隐藏的 8 行未改动内容"));
    assert.ok(rootEl.textContent?.includes("common-2-new"));
    assert.equal(rootEl.querySelector("select"), null);

    // 切换到分栏视图，折叠状态保持同步
    await act(async () => { findButton(rootEl, "分栏视图")?.click(); });
    assert.ok(rootEl.querySelector(".role-diff-split"));
    assert.ok(rootEl.textContent?.includes("展开隐藏的 8 行未改动内容"));

    // 展开折叠块
    await act(async () => { findButton(rootEl, "展开隐藏的 8 行未改动内容")?.click(); });
    assert.equal(rootEl.textContent?.includes("展开隐藏的 8 行未改动内容"), false);
    assert.ok(rootEl.textContent?.includes("折叠未改动行"));
    assert.ok(rootEl.textContent?.includes("common-10"));

    // 切回统一视图且未触发草稿改动
    await act(async () => { findButton(rootEl, "统一视图")?.click(); });
    assert.ok(rootEl.querySelector(".role-diff-unified"));
    assert.equal(modeChanges, 0);
    assert.equal(markdownChanges, 0);

    // 历史基线原文缺失时诚实提示，不伪造 diff
    await act(async () => {
      root.render(renderProps({ acknowledgedBuiltinMarkdown: null }));
    });
    assert.ok(rootEl.textContent?.includes("历史已确认基线原文不可用"));
    assert.equal(rootEl.querySelector(".role-diff-unified"), null);
    assert.equal(rootEl.querySelector(".role-diff-split"), null);

    // 零差异态（replace 模式输入与基线完全相同）
    await act(async () => {
      root.render(renderProps({
        acknowledgedBuiltinMarkdown: nextText,
        hasBuiltinUpdate: false,
        baselineStatus: "current",
        mode: "replace",
        markdown: nextText,
      }));
    });
    await act(async () => { findButton(rootEl, "对比基准与当前生效")?.click(); });
    assert.ok(rootEl.textContent?.includes("基准与当前编辑预览差异"));
    assert.ok(rootEl.textContent?.includes("当前编辑预览（含未保存草稿 · 替换模式）"));
    assert.ok(rootEl.textContent?.includes("两个版本内容完全一致，无文本差异。"));

    // 权限撤销导致 builtinMarkdown 清空时立即卸载 diff 内容
    await act(async () => {
      root.render(renderProps({ builtinMarkdown: null, acknowledgedBuiltinMarkdown: null, baseLayerMarkdown: null }));
    });
    assert.equal(rootEl.querySelector(".role-diff-panel"), null);
    assert.equal(rootEl.textContent?.includes("common-2-new"), false);
  } finally {
    await act(async () => { root.unmount(); });
    cleanup();
  }
});

test("RoleConfigEditor hides private custom text, inherited project text, baseline, and open diff immediately when acknowledge returns 403", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  const { api } = await import("../api");
  const { ApiRequestError } = await import("../login-error");
  const { RoleConfigEditor } = await import("../RoleConfigEditor");
  const origAck = api.acknowledgeRoleConfigBuiltin;
  let syncedCalls = 0;
  api.acknowledgeRoleConfigBuiltin = async () => {
    throw new ApiRequestError({ method: "POST", path: "/role-configs/rc-1/acknowledge-builtin", status: 403, errorCode: "FORBIDDEN" });
  };
  try {
    await act(async () => {
      root.render(React.createElement(RoleConfigEditor, {
        title: "Hunter 配置",
        roleName: "hunter",
        roleKind: "role",
        isBuiltin: true,
        projectId: "proj-1",
        globalEffectiveInstructions: "SECRET_PROJECT_INHERITED_TEXT",
        sources: [],
        sourceDetails: {},
        credentials: [],
        busy: false,
        defaultSection: "instructions",
        initial: {
          id: "rc-1",
          role_name: "hunter",
          project_id: "proj-1",
          version: 2,
          instructions_mode: "append",
          instructions_markdown: "SECRET_PRIVATE_CUSTOM_DRAFT",
          builtin_instructions_markdown: "SECRET_BUILTIN_LINE_2026",
          acknowledged_builtin_markdown: "OLD_BASELINE_LINE_2025",
          builtin_instructions_sha256: "abc123",
          builtin_baseline_status: "updated",
          has_builtin_update: true,
          enabled_modules: [],
          skill_source_ids: [],
          model: null,
          provider: null,
          timeout_seconds: null,
          max_steps: null,
          enabled_tools: [],
          sandbox_env: {},
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        } as unknown as Parameters<typeof RoleConfigEditor>[0]["initial"],
        onSave: async () => undefined,
        onCancel: () => {},
        onInstructionsSynced: () => { syncedCalls += 1; },
      }));
    });
    // 权限有效时打开差异并切换视图，草稿必须保持不丢失
    await act(async () => { findButton(rootEl, "查看基线差异")?.click(); });
    assert.ok(rootEl.querySelector(".role-diff-panel"));
    await act(async () => { findButton(rootEl, "分栏视图")?.click(); });
    assert.ok(rootEl.querySelector(".role-diff-split"));
    await act(async () => { findButton(rootEl, "统一视图")?.click(); });
    assert.ok(rootEl.querySelector(".role-diff-unified"));
    const draftTextarea = rootEl.querySelector("textarea");
    assert.equal(draftTextarea?.value, "SECRET_PRIVATE_CUSTOM_DRAFT");

    assert.ok(rootEl.textContent?.includes("标记已知悉"));
    await act(async () => { findButton(rootEl, "标记已知悉")?.click(); });
    assert.equal(syncedCalls, 1);
    assert.equal(rootEl.querySelector(".role-diff-panel"), null);
    assert.equal(rootEl.querySelector("textarea"), null);
    assert.equal(rootEl.textContent?.includes("SECRET_PRIVATE_CUSTOM_DRAFT"), false);
    assert.equal(rootEl.textContent?.includes("SECRET_PROJECT_INHERITED_TEXT"), false);
    assert.equal(rootEl.textContent?.includes("SECRET_BUILTIN_LINE_2026"), false);
    assert.equal(rootEl.textContent?.includes("OLD_BASELINE_LINE_2025"), false);
    assert.equal(findButton(rootEl, "查看基线差异"), undefined);
    assert.ok(rootEl.querySelector("[role='alert']"));
  } finally {
    api.acknowledgeRoleConfigBuiltin = origAck;
    await act(async () => { root.unmount(); });
    cleanup();
  }
});

test("RoleConfigEditor hides private custom text, inherited project text, baseline, and open diff immediately when reset returns 401", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  const { api } = await import("../api");
  const { ApiRequestError } = await import("../login-error");
  const { RoleConfigEditor } = await import("../RoleConfigEditor");
  const origReset = api.resetRoleConfigInstructions;
  let syncedCalls = 0;
  api.resetRoleConfigInstructions = async () => {
    throw new ApiRequestError({ method: "POST", path: "/role-configs/rc-2/reset-instructions", status: 401, errorCode: "UNAUTHORIZED" });
  };
  try {
    await act(async () => {
      root.render(React.createElement(RoleConfigEditor, {
        title: "Hunter 配置",
        roleName: "hunter",
        roleKind: "role",
        isBuiltin: true,
        projectId: "proj-1",
        globalEffectiveInstructions: "SECRET_PROJECT_INHERITED_TEXT_401",
        sources: [],
        sourceDetails: {},
        credentials: [],
        busy: false,
        defaultSection: "instructions",
        initial: {
          id: "rc-2",
          role_name: "hunter",
          project_id: "proj-1",
          version: 3,
          instructions_mode: "replace",
          instructions_markdown: "SECRET_PRIVATE_CUSTOM_DRAFT_401",
          builtin_instructions_markdown: "SECRET_BUILTIN_LINE_401",
          acknowledged_builtin_markdown: "OLD_BASELINE_LINE_401",
          builtin_instructions_sha256: "abc401",
          builtin_baseline_status: "updated",
          has_builtin_update: true,
          enabled_modules: [],
          skill_source_ids: [],
          model: null,
          provider: null,
          timeout_seconds: null,
          max_steps: null,
          enabled_tools: [],
          sandbox_env: {},
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        } as unknown as Parameters<typeof RoleConfigEditor>[0]["initial"],
        onSave: async () => undefined,
        onCancel: () => {},
        onInstructionsSynced: () => { syncedCalls += 1; },
      }));
    });
    await act(async () => { findButton(rootEl, "查看基线差异")?.click(); });
    assert.ok(rootEl.querySelector(".role-diff-panel"));
    await act(async () => { findButton(rootEl, "重置为内置默认")?.click(); });
    await act(async () => { findButton(rootEl, "确认重置")?.click(); });
    assert.equal(syncedCalls, 1);
    assert.equal(rootEl.querySelector(".role-diff-panel"), null);
    assert.equal(rootEl.querySelector("textarea"), null);
    assert.equal(rootEl.textContent?.includes("SECRET_PRIVATE_CUSTOM_DRAFT_401"), false);
    assert.equal(rootEl.textContent?.includes("SECRET_PROJECT_INHERITED_TEXT_401"), false);
    assert.equal(rootEl.textContent?.includes("SECRET_BUILTIN_LINE_401"), false);
    assert.equal(rootEl.textContent?.includes("OLD_BASELINE_LINE_401"), false);
    assert.ok(rootEl.querySelector("[role='alert']"));
  } finally {
    api.resetRoleConfigInstructions = origReset;
    await act(async () => { root.unmount(); });
    cleanup();
  }
});
