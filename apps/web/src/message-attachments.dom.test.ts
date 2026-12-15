import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { api, AssetReadError, type CanvasHumanMessage, type SharedAsset } from "./api.js";

test("历史附件只请求原消息路径，关闭取消读取，下载失败按原因恢复", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const { MessageAttachments } = await import("./components/MessageAttachments.js");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const file = { version_id: "first", filename: "review.txt", content_sha256: "a".repeat(64), bytes: 6, workspace_path: "/inbox/review.txt" };
  const message = { id: "original", canvas_id: "canvas", attachments: [file] } as CanvasHumanMessage;
  const path = "/api/canvases/canvas/messages/original/attachments/first";
  const preview = { ...file, version: 1, content: "第一", previewable: true };
  const requests: string[] = [];
  let resolveOld!: (value: Response) => void;
  let firstSignal: AbortSignal | null | undefined;
  const old = new Promise<Response>((resolve) => { resolveOld = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    requests.push(url);
    assert.equal(options.cache, "no-store");
    switch (requests.length) {
      case 1: firstSignal = options.signal; return old;
      case 2: return Response.json({ error: "asset_unavailable" }, { status: 503 });
      case 3: return Response.json(preview);
      case 4: return Response.json({ error: "asset_unavailable" }, { status: 503 });
      case 5: return Response.json({ error: "asset_quarantined" }, { status: 409 });
      default: return Response.json({ error: "ASSETS_READ_REQUIRED" }, { status: 403 });
    }
  });
  const click = async (button: HTMLButtonElement) => {
    await act(async () => { button.focus(); button.click(); });
  };
  act(() => root.render(createElement(MessageAttachments, { message: { ...message, attachments: [] } })));
  assert.equal(container.childElementCount, 0);
  act(() => root.render(createElement(MessageAttachments, { message })));
  const trigger = container.querySelector("button")!;
  assert.equal(requests.length, 0);
  await click(trigger);
  assert.match(container.textContent!, /正在核对原件/);
  await click(trigger);
  assert.equal(firstSignal?.aborted, true);
  await click(trigger);
  assert.match(container.textContent!, /暂时无法复查/);
  await click(container.querySelector<HTMLButtonElement>("[role=alert] button")!);
  assert.equal(document.activeElement, trigger);
  await act(async () => { resolveOld(Response.json({ ...preview, content: "迟到结果" })); });
  assert.equal(container.querySelector("pre")?.textContent, "第一");
  assert.equal(container.querySelector("[role=region] strong")?.textContent, "review.txt");
  const download = container.querySelector<HTMLButtonElement>("[role=region] button")!;
  await click(download);
  assert.equal(download.textContent, "重试下载");
  assert.equal(document.activeElement, download);
  assert.equal(container.querySelector("pre")?.textContent, "第一");
  await click(download);
  assert.equal(document.activeElement, trigger);
  assert.match(container.textContent!, /文件已隔离/);
  assert.equal(container.querySelector("pre"), null);
  assert.equal(container.querySelector("[role=alert] button"), null);
  await click(trigger);
  await click(trigger);
  assert.match(container.textContent!, /无权查看/);
  assert.doesNotMatch(container.textContent!, /已删除|第一|迟到结果|ASSETS_READ_REQUIRED/);
  assert.deepEqual(requests, ["preview","preview","preview","content","content","preview"].map(suffix => `${path}/${suffix}`));
});

test("目录更新后不混合旧标题和新内容，也不保存意外版本", async (t) => {
  const file = { id: "catalog", version: 1, version_id: "first", metadata_etag: "a", content_sha256: "h" } as SharedAsset;
  const changed = (error: unknown) => error instanceof AssetReadError && error.action === "refresh";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...file, metadata_etag: "changed" }));
  await assert.rejects(api.previewSharedAsset(file), changed);
  fetch.mock.mockImplementation(async () => Response.json({ ...file, version: 2 }));
  await assert.rejects(api.previewSharedAsset(file), changed);
  fetch.mock.mockImplementation(async () => new Response("第二版", { headers: { "x-shared-asset-version-id": "second" } }));
  await assert.rejects(api.downloadSharedAsset(file), changed);
  fetch.mock.mockImplementation(async () => Response.json({ error: "asset_version_conflict" }, { status: 409 }));
  await assert.rejects(api.downloadSharedAsset(file), changed);
  fetch.mock.mockImplementation(async () => Response.json({ error: "asset_read_busy" }, { status: 503 }));
  await assert.rejects(api.previewSharedAsset(file),
    (error: unknown) => error instanceof AssetReadError && error.action === "retry" && error.message.includes("繁忙"));
});
