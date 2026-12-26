import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { AuthMe } from "./api";
import { ComposeChainToolbar } from "./components/ComposeChainToolbar";
import { DerivedFromFindingsSection } from "./components/DerivedFromFindingsSection";
import {
  canLaunchComposeChain,
  composeChainTaskUrl,
  defaultComposeTaskTemplate,
  derivedFromFindingHref,
  isComposeChainMode,
  isComposeChainSelectionValid,
} from "./composeTaskModel";

function renderInRouter(element: ReactElement): { html: string; text: string } {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    act(() => {
      root.render(createElement(MemoryRouter, null, element));
    });
    return { html: container.innerHTML, text: container.textContent ?? "" };
  } finally {
    act(() => {
      root.unmount();
    });
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
}

test("显式串链组合权限与 2-8 边界校验：缺 tasks:write 或 findings:read 或跨项目均拒绝", () => {
  assert.equal(isComposeChainSelectionValid(0), false);
  assert.equal(isComposeChainSelectionValid(1), false);
  assert.equal(isComposeChainSelectionValid(2), true);
  assert.equal(isComposeChainSelectionValid(8), true);
  assert.equal(isComposeChainSelectionValid(9), false);
  assert.equal(isComposeChainMode("chain"), true);
  assert.equal(isComposeChainMode(null), false);

  const projA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "rw", project_id: projA, scopes: ["tasks:write", "findings:read"] } } as unknown as AuthMe,
      projA,
    ),
    true,
  );
  // 缺 tasks:write 拒绝
  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "ro", project_id: projA, scopes: ["findings:read"] } } as unknown as AuthMe,
      projA,
    ),
    false,
  );
  // 缺 findings:read 拒绝
  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "tw", project_id: projA, scopes: ["tasks:write"] } } as unknown as AuthMe,
      projA,
    ),
    false,
  );
  // 跨项目 Token 拒绝
  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "other", project_id: projB, scopes: ["tasks:write", "findings:read"] } } as unknown as AuthMe,
      projA,
    ),
    false,
  );

  // URL 与模板预填只预填，不自动提交
  const url = composeChainTaskUrl(projA, ["id-1", "id-2", "id-1"]);
  assert.equal(url, `/projects/${projA}/tasks?compose=id-1,id-2&mode=chain`);
  const tpl = defaultComposeTaskTemplate(2, true);
  assert.match(tpl.title, /串链组合分析（2 条发现）/);
  assert.match(tpl.content, /derived_from_finding_ids/);
  assert.match(tpl.content, /严禁改写任何来源发现/);
});

test("ComposeChainToolbar 勾选 <2 条禁用串链按钮，2–8 条启用并显式说明不会自动执行", () => {
  const oneSelected = renderInRouter(
    createElement(ComposeChainToolbar, {
      selectedCount: 1,
      selectableCount: 4,
      allSelectableChecked: false,
      onToggleAll: () => {},
      onLaunchChain: () => {},
    }),
  );
  assert.match(oneSelected.text, /至少选 2 条/);
  assert.match(oneSelected.html, /disabled=""[^>]*>.*发起串链组合任务/);

  const twoSelected = renderInRouter(
    createElement(ComposeChainToolbar, {
      selectedCount: 2,
      selectableCount: 4,
      allSelectableChecked: false,
      onToggleAll: () => {},
      onLaunchChain: () => {},
    }),
  );
  assert.match(twoSelected.text, /全选可串联发现/);
  assert.match(twoSelected.html, /title="预填组合任务表单，不会自动执行"/);
  assert.doesNotMatch(twoSelected.html, /disabled=""[^>]*>.*发起串链组合任务/);
});

test("DerivedFromFindingsSection 空列表不渲染，非空渲染独立验证边界提示与同项目跳转链接", () => {
  const projA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const empty = renderInRouter(createElement(DerivedFromFindingsSection, { projectId: projA, items: [] }));
  assert.equal(empty.html, "");

  const items = [
    {
      id: "f1111111-1111-4111-8111-111111111111",
      title: "调试端点泄露签名盐值",
      severity: "medium",
      verify_status: "confirmed",
      disposition: "open",
      canvas_id: "11111111-1111-4111-8111-111111111111",
    },
    {
      id: "f2222222-2222-4222-8222-222222222222",
      title: "管理接口弱签名校验",
      severity: "low",
      verify_status: "pending",
      disposition: "accepted",
      canvas_id: null,
    },
  ];
  assert.equal(
    derivedFromFindingHref(projA, items[0]!),
    `/projects/${projA}/tasks/11111111-1111-4111-8111-111111111111?tab=findings&finding=f1111111-1111-4111-8111-111111111111`,
  );
  assert.equal(
    derivedFromFindingHref(projA, items[1]!),
    `/projects/${projA}/findings?finding=f2222222-2222-4222-8222-222222222222`,
  );

  const rendered = renderInRouter(createElement(DerivedFromFindingsSection, { projectId: projA, items }));
  assert.match(rendered.text, /组合来源发现/);
  assert.doesNotMatch(rendered.text, /derived_from/);
  assert.match(rendered.text, /调试端点泄露签名盐值/);
  assert.match(rendered.text, /管理接口弱签名校验/);
  assert.match(rendered.text, /2 条/);
});
