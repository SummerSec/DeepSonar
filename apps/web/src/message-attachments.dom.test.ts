import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { api, AssetReadError, type CanvasHumanMessage, type SharedAsset } from "./api.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function renderRoot(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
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
  return { container, root };
}

test("历史附件只请求原消息路径，关闭取消读取，下载失败按原因恢复", async (t) => {
  const { container, root } = await renderRoot(t);
  const { MessageAttachments } = await import("./components/MessageAttachments.js");
  const file = { version_id: "first", filename: "review.txt", content_sha256: "a".repeat(64), bytes: 6, workspace_path: "/inbox/review.txt" };
  const message = { id: "original", canvas_id: "canvas", attachments: [file] } as CanvasHumanMessage;
  const path = "/api/canvases/canvas/messages/original/attachments/first";
  const preview = { ...file, version: 1, content: "第一", previewable: true };
  const requests: string[] = [];
  let firstSignal: AbortSignal | null | undefined;
  const old = deferred<Response>();
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    requests.push(url);
    assert.equal(options.cache, "no-store");
    switch (requests.length) {
      case 1: firstSignal = options.signal; return old.promise;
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
  await act(async () => { old.resolve(Response.json({ ...preview, content: "迟到结果" })); });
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

test("报告旧版迟到响应不串版，迁移仅引用不请求原件，权限拒绝不提供盲目重试", async (t) => {
  const { root, container } = await renderRoot(t);
  const { ReportContent } = await import("./components/ReportContent.js");
  const file = { version_id: "version", filename: "说明.txt", content_sha256: "b".repeat(64), version: 3, bytes: 6 };
  const urls: string[] = [];
  let retry = true;
  const stale = deferred<Response>();
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(url);
    if (url === "/api/reports/old/markdown") { signal = init.signal; return stale.promise; }
    if (url.endsWith("/markdown")) return new Response("本版正文");
    if (url.endsWith("/legacy/citations")) return Response.json({ recorded: false, items: [] });
    if (url.endsWith("/none/citations")) return Response.json({ recorded: true, items: [] });
    if (url.endsWith("/denied/citations")) return new Response("", { status: 403 });
    if (url.endsWith("/current/citations") && retry) { retry = false; return new Response("", { status: 503 }); }
    if (url === "/api/reports/current/citations/version/preview") return Response.json({ ...file, content: "原文", previewable: true });
    const ref = url.endsWith("/archive/citations") ? { ...file, reference_only: true,
      source_instance_id: "来源一", source_project_id: "原项目", source_version_id: "原版本" } : file;
    return Response.json({ recorded: true, items: [ref] });
  });
  const view = async (reportId: string) => act(async () => { root.render(createElement(ReportContent, { reportId })); });
  const click = async () => act(async () => { container.querySelector("button")!.click(); });
  await view("old");
  await view("archive");
  assert.equal(signal?.aborted, true);
  await act(async () => { stale.resolve(new Response("旧版正文")); });
  const count = urls.length;
  await click();
  assert.equal(urls.length, count);
  assert.match(container.textContent!, /仅保留引用.*来源一.*原项目.*原版本.*本版正文/s);
  assert.doesNotMatch(container.textContent!, /下载原件|旧版正文/);
  await view("legacy");
  assert.match(container.textContent!, /引用版本未记录/);
  await view("none");
  assert.doesNotMatch(container.textContent!, /引用版本未记录|说明.txt/);
  await view("denied");
  assert.match(container.textContent!, /无权/);
  assert.equal(container.querySelector("[role=alert] button"), null);
  await view("current");
  assert.match(container.textContent!, /重试读取引用/);
  await click();
  await click();
  assert.equal(urls.at(-1), "/api/reports/current/citations/version/preview");
  assert.match(container.textContent!, /引用时的第 3 版.*原文/s);
});

test("切换版本后旧下载失败不锁定本版，没有 SARIF 时不显示下载入口", async (t) => {
  const { root, container } = await renderRoot(t);
  const { ReportDownloads } = await import("./components/ReportContent.js");
  const old = deferred<void>();
  const download = t.mock.method(api, "downloadReport", async () => old.promise);
  const render = (reportId: string, hasSarif: boolean) => act(() => {
    root.render(createElement(ReportDownloads, { key: reportId, reportId, hasSarif }));
  });
  render("v1", true);
  assert.match(container.textContent!, /下载 SARIF/);
  act(() => { container.querySelector("button")!.click(); });
  act(() => { container.querySelector("button")!.click(); });
  assert.equal(download.mock.callCount(), 1);
  assert.match(container.textContent!, /下载中/);
  render("v2", false);
  await act(async () => { old.reject(new Error("上一版失败")); });
  assert.equal(container.querySelector("button")?.getAttribute("aria-disabled"), "false");
  assert.doesNotMatch(container.textContent!, /上一版失败|下载中|SARIF/);
});

test("导出前预览默认只保留引用，选择原件需重验，切换项目或范围不沿用上次选择", async (t) => {
  const { root, container } = await renderRoot(t);
  const { TransferPanel } = await import("./TransferPanel.js");
  const summary = { messages: 1, reports: 3, references: 2, unrecorded_reports: 1, originals: 0, original_bytes: 0, mode: "references_only" };
  const full = { ...summary, originals: 1, original_bytes: 8, mode: "with_originals" };
  const calls: { url: string; include: boolean }[] = [];
  let fail = true;
  const pending = deferred<Response>();
  let originalSignal: AbortSignal | null | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.method !== "POST") return Response.json([summary,full].map((asset_history,i) => ({
      id: "export-"+i, status: "succeeded", preset: "project_full", asset_history, created_at: "2026-12-01T00:00:00Z",
    })));
    const include = JSON.parse(String(init.body)).include_blobs;
    calls.push({ url, include });
    if (!url.endsWith("/preview")) return Response.json({});
    if (include && fail) { fail = false; return Response.json({error:"当前无权携带原件。"}, {status:403}); }
    if (include && !originalSignal) { originalSignal = init.signal; return pending.promise; }
    return Response.json({ asset_history: include ? full : summary });
  });
  const enter = (projectId: string) => act(async () => { root.render(createElement(TransferPanel, { projectId })); });
  const choose = (index: number) => act(async () => { container.querySelectorAll<HTMLInputElement>("input[type=radio]")[index].click(); });
  const checkbox = () => container.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  const toggle = () => act(async () => { checkbox().focus(); checkbox().click(); });
  const start = () => container.querySelector<HTMLButtonElement>("button.ds-primary-btn")!;
  await enter("A");
  assert.equal(calls.length,0);
  assert.match(container.textContent!, /仅保留引用.*含 1 份原件/s);
  await choose(1);
  assert.equal(calls.at(-1)?.include, false);
  assert.equal(checkbox().checked, false);
  await toggle();
  assert.equal(start().disabled, true);
  assert.match(container.textContent!, /当前无权携带原件/);
  await toggle();
  assert.equal(document.activeElement, checkbox());
  await toggle();
  assert.equal(start().disabled, true);
  await choose(2);
  assert.equal(originalSignal?.aborted, true);
  await act(async () => { pending.resolve(Response.json({ asset_history: full })); });
  assert.equal(checkbox().checked, false);
  await toggle();
  assert.equal(start().disabled, false);
  await act(async () => { start().click(); });
  assert.ok(calls.some(c => c.url === "/api/projects/A/exports" && c.include));
  assert.equal(checkbox().checked, false);
  await toggle();
  await enter("B");
  await choose(1);
  assert.equal(checkbox().checked, false);
  assert.equal(calls.at(-1)?.url, "/api/projects/B/exports/preview");
  assert.equal(calls.at(-1)?.include, false);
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
