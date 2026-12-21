import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { SharedAssetInputErrorDetail, SharedAssetSupersededDetail } from "@deepsonar/shared-types";
import type { TaskSharedAssetInputDraft } from "./task-shared-asset-inputs.js";

const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const SHA1 = "a".repeat(64);
const SHA2 = "b".repeat(64);

function setupDom(context: test.TestContext) {
  const hooks = registerHooks({
    load(url, options, nextLoad) {
      if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
      return nextLoad(url, options);
    },
  });
  context.after(() => hooks.deregister());
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div><div id=\"toasts\"></div></body></html>", {
    url: "http://127.0.0.1/",
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    SVGElement: dom.window.SVGElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    dom,
    cleanup() {
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

test("TaskSharedAssetInputsEditor keeps default view collapsed, lazy-loads project assets, and handles 409 superseded recovery", async (context) => {
  const env = setupDom(context);
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("./api.js");
  const { TaskSharedAssetInputsEditor } = await import("./components/TaskSharedAssetInputsEditor.js");

  const originalFetch = api.projectSharedAssets;
  let listCalls = 0;
  api.projectSharedAssets = (async () => {
    listCalls += 1;
    return {
      items: [{
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        scope_type: "project",
        project_id: "proj-1",
        finding_id: null,
        logical_key: "bin/payment.apk",
        status: "active",
        current_version: 1,
        version: 1,
        version_id: V1,
        content_sha256: SHA1,
        bytes: 4096,
        content_type: "application/vnd.android.package-archive",
        origin: "human",
        immutable: true,
        created_by_job_id: null,
        labels_json: { summary: "支付安装包" },
        metadata_etag: "e".repeat(64),
        created_at: "2026-12-20T10:00:00.000Z",
        updated_at: "2026-12-20T10:00:00.000Z",
        classification: {
          domains: ["mobile"],
          kinds: ["package"],
          platforms: ["android"],
          suggestions: { domains: [], kinds: [], platforms: [] },
          revision: 1,
        },
      }],
      total: 1,
      limit: 50,
      offset: 0,
      has_more: false,
      counts: { total: 1, unclassified: 0, pending: 0 },
    };
  }) as unknown as typeof api.projectSharedAssets;

  context.after(() => {
    api.projectSharedAssets = originalFetch;
    env.cleanup();
  });

  let drafts: TaskSharedAssetInputDraft[] = [];
  let errors: SharedAssetInputErrorDetail[] = [];
  let acceptedVersionId: string | null = null;
  let removedVersion: string | null = null;

  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const render = async () => {
    await act(async () => {
      root.render(createElement(TaskSharedAssetInputsEditor, {
        projectId: "proj-1",
        value: drafts,
        onChange: (next: TaskSharedAssetInputDraft[]) => { drafts = next; },
        errors,
        onAcceptSuperseded: (detail: SharedAssetSupersededDetail) => {
          acceptedVersionId = detail.current_version_id;
          drafts = [{
            asset_id: detail.asset_id,
            key: detail.key,
            version: detail.current_version,
            version_id: detail.current_version_id,
            content_sha256: detail.current_sha256,
          }];
          errors = [];
        },
        onRemoveVersion: (versionId: string) => {
          removedVersion = versionId;
          drafts = drafts.filter((item) => item.version_id !== versionId);
          errors = [];
        },
      }));
    });
  };

  try {
    // 1. 默认折叠：不增加注意力负担，也不发多余目录请求。
    await render();
    assert.equal(listCalls, 0);
    const toggleBtn = env.dom.window.document.querySelector("button[aria-expanded='false']") as HTMLButtonElement | null;
    assert.ok(toggleBtn);
    assert.match(toggleBtn.textContent ?? "", /用于任务 · 指定资料（非必填）/);

    // 2. 点击展开：按需拉取项目资料并可勾选；搜索框须使用 !pl-8 避免被未分层 .ds-input 覆盖而与放大镜重叠。
    await act(async () => { toggleBtn.click(); });
    assert.equal(listCalls, 1);
    const searchInput = env.dom.window.document.querySelector("input[type='search']") as HTMLInputElement | null;
    assert.ok(searchInput);
    assert.ok(searchInput.className.split(/\s+/).includes("!pl-8"), "搜索输入框必须使用 !pl-8 保持左侧图标间距");
    const checkbox = env.dom.window.document.querySelector("input[type='checkbox']") as HTMLInputElement | null;
    assert.ok(checkbox);
    await act(async () => { checkbox.click(); });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]?.version_id, V1);

    // 3. 模拟 409 shared_asset_input_superseded：原地展示 alert 与「采用第 2 版」/「移除该文件」。
    errors = [{
      index: 0,
      field: "shared_asset_inputs[0]",
      code: "version_superseded_requires_confirmation",
      message: "bin/payment.apk 已更新到第 2 版",
      guidance: "请确认采用最新版或移除该文件后重新提交。",
      repairable: true,
      requires_user_confirmation: true,
      preserve_draft: true,
      superseded_detail: {
        asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        key: "bin/payment.apk",
        selected_version_id: V1,
        selected_version: 1,
        current_version_id: V2,
        current_version: 2,
        current_sha256: SHA2,
      },
    }];
    await render();
    const alert = env.dom.window.document.querySelector("[role='alert']");
    assert.ok(alert);
    assert.match(alert.textContent ?? "", /已更新到第 2 版/);
    const buttons = [...env.dom.window.document.querySelectorAll("button")];
    const acceptBtn = buttons.find((btn) => (btn.textContent ?? "").includes("采用第 2 版"));
    assert.ok(acceptBtn);

    await act(async () => { acceptBtn.click(); });
    await render();
    assert.equal(acceptedVersionId, V2);
    assert.equal(drafts[0]?.version_id, V2);
    assert.equal(drafts[0]?.version, 2);

    // 4. 点击 chip 移除按钮可收回已选资料。
    const removeBtn = env.dom.window.document.querySelector("button[aria-label='移除 bin/payment.apk']") as HTMLButtonElement | null;
    assert.ok(removeBtn);
    await act(async () => { removeBtn.click(); });
    assert.equal(removedVersion, V2);
    assert.equal(drafts.length, 0);
  } finally {
    await act(async () => { root.unmount(); });
  }
});

test("TasksPage 409 shared_asset_input_superseded 仅就地展示恢复卡片，不触发 flash 横幅或 Toast 遮挡提交按钮", async (context) => {
  const env = setupDom(context);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { api } = await import("./api.js");
  const { ApiRequestError } = await import("./login-error.js");
  const { AuthProvider } = await import("./auth.js");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog.js");
  const { clearToasts, ToastHost } = await import("./toast.js");
  const { TasksPage } = await import("./pages/TasksPage.js");

  let nextTimer = 0;
  context.mock.method(globalThis, "setInterval", () => ++nextTimer);
  context.mock.method(globalThis, "clearInterval", () => {});
  context.mock.method(env.dom.window, "setInterval", () => ++nextTimer);
  context.mock.method(env.dom.window, "clearInterval", () => {});
  context.mock.method(api, "projects", async () => [{
    id: "A", name: "测试项目", description: null, status: "active", archived_at: null,
    config_json: {}, created_at: "2026-12-20T00:00:00Z", updated_at: "2026-12-20T00:00:00Z",
  }]);
  context.mock.method(api, "authStatus", async () => ({
    auth_required: false, has_users: false, bootstrap_available: false,
    default_admin_credentials_active: false, session_ttl_days: 1,
  }));
  context.mock.method(api, "canvases", async () => []);

  const submittedPayloads: Array<Record<string, unknown>> = [];
  let attempt = 0;
  context.mock.method(api, "createTask", async (_projectId: string, body: Record<string, unknown>) => {
    submittedPayloads.push(body);
    attempt += 1;
    if (attempt === 1) {
      throw new ApiRequestError({
        method: "POST",
        path: "/projects/A/tasks",
        status: 409,
        errorCode: "shared_asset_input_superseded",
        serverMessage: "所选共享文件已更新到第 2 版",
        sharedAssetInputFeedback: {
          requires_user_confirmation: true,
          preserve_draft: true,
          shared_asset_input_errors: [{
            index: 0,
            field: "shared_asset_inputs[0]",
            code: "version_superseded_requires_confirmation",
            message: "bin/payment.apk 已更新到第 2 版",
            guidance: "请确认采用第 2 版或移除该文件后重新提交。",
            repairable: true,
            requires_user_confirmation: true,
            preserve_draft: true,
            superseded_detail: {
              asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              key: "bin/payment.apk",
              selected_version_id: V1,
              selected_version: 1,
              current_version_id: V2,
              current_version: 2,
              current_sha256: SHA2,
            },
          }],
        },
      });
    }
    return {
      canvas_id: "canvas-new",
      job: { id: "job-new" },
      task_contract_warnings: [],
      task_contract_blockers: [],
      scheduled_start_at: null,
    };
  });

  const pageEl = env.dom.window.document.getElementById("root")!;
  const toastEl = env.dom.window.document.getElementById("toasts")!;
  const root = createRoot(pageEl);
  const toastRoot = createRoot(toastEl);

  context.after(() => {
    act(() => root.unmount());
    act(() => toastRoot.unmount());
    clearToasts();
    context.mock.restoreAll();
    env.cleanup();
  });

  const setField = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el instanceof env.dom.window.HTMLTextAreaElement
      ? env.dom.window.HTMLTextAreaElement.prototype
      : env.dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
  };

  await act(async () => {
    toastRoot.render(createElement(ToastHost));
    root.render(createElement(
      MemoryRouter,
      { initialEntries: [`/projects/A/tasks?asset_version=${V1}&asset_sha256=${SHA1}&asset_key=bin%2Fpayment.apk&asset_ver=1`] },
      createElement(AuthProvider, null, createElement(ConfirmDialogProvider, null,
        createElement(Routes, null, createElement(Route, { path: "/projects/:projectId/tasks", element: createElement(TasksPage) })))),
    ));
  });

  const form = pageEl.querySelector("form");
  assert.ok(form, "从用于任务带入时应自动展开新建任务表单");
  const titleInput = form.querySelector("input[placeholder*='核心']") ?? form.querySelector("input[type='text']") ?? form.querySelector("input:not([type])");
  const contentArea = form.querySelector("textarea");
  assert.ok(titleInput && contentArea);
  await act(async () => {
    setField(titleInput as HTMLInputElement, "支付模块回归任务");
    setField(contentArea as HTMLTextAreaElement, "分析支付校验逻辑");
  });

  const submitBtn = [...form.querySelectorAll("button[type='submit']")][0] as HTMLButtonElement | undefined;
  assert.ok(submitBtn);
  await act(async () => { submitBtn.click(); });

  // 1. 保留草稿并就地显示中文恢复卡片。
  assert.equal((titleInput as HTMLInputElement).value, "支付模块回归任务");
  assert.equal((contentArea as HTMLTextAreaElement).value, "分析支付校验逻辑");
  const inlineAlert = form.querySelector("[role='alert']");
  assert.ok(inlineAlert);
  assert.match(inlineAlert.textContent ?? "", /已更新到第 2 版/);

  // 2. 严禁再触发顶部 flash 红框或右下角 Toast（不泄露原始 HTTP 路径、不遮挡提交按钮）。
  assert.equal(toastEl.textContent?.trim() ?? "", "", "409 升版冲突不得弹出 Toast 遮挡提交按钮");
  assert.equal((pageEl.textContent ?? "").includes("创建失败："), false, "409 升版冲突不得重复弹出顶部创建失败横幅");
  assert.equal((pageEl.textContent ?? "").includes("POST /projects/"), false, "不得向用户暴露原始 HTTP 路径");

  // 3. 点击「移除该文件」清除冲突后直接再次提交，退回普通无指定资料任务成功创建。
  const removeFileBtn = [...form.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "移除该文件");
  assert.ok(removeFileBtn);
  await act(async () => { removeFileBtn.click(); });
  assert.equal(form.querySelector("[role='alert']"), null);

  await act(async () => { submitBtn.click(); });
  assert.equal(submittedPayloads.length, 2);
  assert.equal("shared_asset_inputs" in submittedPayloads[1]!, false);
});
