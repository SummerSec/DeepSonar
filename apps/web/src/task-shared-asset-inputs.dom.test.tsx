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
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://127.0.0.1/",
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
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

    // 2. 点击展开：按需拉取项目资料并可勾选。
    await act(async () => { toggleBtn.click(); });
    assert.equal(listCalls, 1);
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
