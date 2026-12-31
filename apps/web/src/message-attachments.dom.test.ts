import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { api, AssetReadError, type CanvasHumanMessage, type SavedAsset, type SharedAsset } from "./api.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function renderRoot(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const container = document.getElementById("root")!;
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog.js");
  const rawRoot = createRoot(container);
  const root = {
    render: (children: React.ReactNode) => rawRoot.render(createElement(ConfirmDialogProvider, { children })),
    unmount: () => rawRoot.unmount(),
  };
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
  await assert.rejects(api.downloadSharedAsset(file, new AbortController().signal), changed);
  fetch.mock.mockImplementation(async () => Response.json({ error: "asset_version_conflict" }, { status: 409 }));
  await assert.rejects(api.downloadSharedAsset(file, new AbortController().signal), changed);
  fetch.mock.mockImplementation(async () => Response.json({ error: "asset_read_busy" }, { status: 503 }));
  await assert.rejects(api.previewSharedAsset(file),
    (error: unknown) => error instanceof AssetReadError && error.action === "retry" && error.message.includes("繁忙"));
});

function catalogFile(index: number): SavedAsset {
  const empty = { kinds: [], platforms: [] };
  return {
    id: String(index), version_id: `v${index}`, version: 1, current_version: 1, metadata_etag: "m",
    logical_key: `展册/${index}.txt`, content_type: "text/plain", content_sha256: "a".repeat(64), bytes: 6,
    scope_type: "finding", project_id: "project", finding_id: "catalog", labels_json: {}, immutable: true,
    origin: "human", version_origin: "human", created_by_job_id: null, created_at: "", status: "active",
    classification: {
      ...empty,
      source: "auto",
      revision: 1,
      rule_revision: 12,
      observations: { ...empty, format: "text", evidence: "unknown", inferred_domain_tags: [], inferred_role: null },
      manual_override: null,
    },
  };
}

for (const [result, saved] of [
  ["翻页失权", []], ["登录失效", []], ["切换目录", []],
  ["归档", ["1.txt"]], ["隔离", ["1.txt"]], ["移除", ["1.txt"]], ["读取繁忙", ["0.txt", "1.txt"]],
] as const) {
  test(`下载已收到响应头，${result}时按实际失效范围阻止迟到的正文保存`, async t => {
    const { root } = await renderRoot(t);
    const { FindingSharedAssets } = await import("./SharedAssetsPanel.js");
    const click = async (selector: string) => {
      const control = document.querySelector<HTMLButtonElement>(selector);
      assert.ok(control && !control.disabled, selector);
      await act(async () => { control.focus(); control.click(); });
    };
    const clicked: string[] = [];
    const urls = t.mock.method(URL, "createObjectURL");
    t.mock.method(window.HTMLAnchorElement.prototype, "click", function(this: HTMLAnchorElement) { clicked.push(this.download); });
    const signals: (AbortSignal | null | undefined)[] = [];
    const bodies = [deferred<Blob>(), deferred<Blob>()];
    const started: number[] = [];
    let removed = false;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (path.startsWith("/api/findings/")) {
        if (path.includes("offset=50")) return new Response(null, { status: 403 });
        const total = result === "翻页失权" ? 51 : removed ? 1 : 2;
        return Response.json({ offset: 0, limit: 50, result_revision: (removed ? "b" : "a").repeat(64),
          items: Array.from({ length: Math.min(total, 50) }, (_, i) => catalogFile(i + Number(removed))),
          counts: { total, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
      }
      if (path.endsWith("/content")) {
        const i = Number(path.split("/").at(-2));
        signals[i] = init.signal;
        const res = new Response(null, { headers: { "x-shared-asset-version-id": `v${i}` } });
        // 即使底层读取忽略了取消信号，浏览器保存前也必须再次检查。
        res.blob = () => { started.push(i); return bodies[i].promise; };
        return res;
      }
      if (path.endsWith("/1")) return Response.json(catalogFile(1));
      if (result === "登录失效") return new Response(null, { status: 401 });
      if (result === "读取繁忙") return Response.json({ error: "asset_read_busy" }, { status: 503 });
      removed = true;
      if (result === "移除") return new Response(null, { status: 404 });
      return Response.json({ error: result === "归档" ? "asset_archived" : "asset_quarantined" }, { status: 409 });
    });
    const open = (findingId: string) => act(async () => root.render(createElement(FindingSharedAssets, { findingId })));
    await open("catalog");
    await click('[aria-label="下载 展册/0.txt"]');
    await click('[data-asset-id="1"]');
    await click('[role="dialog"] button.ds-chip-btn');
    await click('[aria-label="关闭抽屉"]');
    assert.deepEqual(started, [0, 1]);
    if (result === "切换目录") await open("other");
    else if (result === "翻页失权") await click('[data-asset-page="next"]');
    else await click('[data-asset-id="0"]');
    await act(async () => { for (const body of bodies) body.resolve(new Blob(["说明"])); });
    assert.deepEqual(clicked, saved);
    assert.equal(urls.mock.callCount(), saved.length);
    assert.deepEqual(signals.map(signal => signal?.aborted), [saved.length < 2, saved.length === 0]);
    assert.doesNotMatch(document.body.textContent!, /暂时无法复查/);
  });
}

test("历史附件在正文返回前关闭，迟到响应不能再触发浏览器保存", async t => {
  await renderRoot(t);
  const controller = new AbortController();
  const pending = deferred<Blob>();
  const reading = deferred<void>();
  const response = new Response(null);
  response.blob = () => { reading.resolve(); return pending.promise; };
  const urls = t.mock.method(URL, "createObjectURL");
  t.mock.method(window.HTMLAnchorElement.prototype, "click", () => {});
  t.mock.method(globalThis, "fetch", async () => response);
  const download = api.downloadAttachment("/files/example", controller.signal);
  await reading.promise;
  controller.abort();
  pending.resolve(new Blob(["说明"]));
  await assert.rejects(download, { name: "AbortError" });
  assert.equal(urls.mock.callCount(), 0);
});

async function click(name: string) {
  const button = [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name);
  assert.ok(button && !button.disabled, name);
  await act(async () => button.click());
}

for (const [method, status, error, allowed] of [
  ["DELETE", 200, "", false], ["DELETE", 409, "asset_quarantined", false], ["DELETE", 404, "asset_not_found", false],
  ["PATCH", 401, "", false], ["PATCH", 403, "ASSETS_READ_REQUIRED", false], ["PATCH", 403, "asset_write_forbidden", true],
  ["PATCH", 404, "asset_not_found", false],
] as const) {
  test(`下载等候正文期间收到 ${method} ${status} ${error}，${allowed ? "仅写入被拒仍能保存" : "停止保存"}`, async t => {
    const { root } = await renderRoot(t);
    const { AuthProvider } = await import("./auth.js");
    const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
    const file = catalogFile(0);
    const pending = deferred<Blob>();
    const started = deferred<void>();
    const saved = t.mock.method(window.HTMLAnchorElement.prototype, "click", () => {});
    t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
    let writes = 0;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (init.method === method) {
        writes++;
        return Response.json(status === 200 ? { deleted: true, mode: "archived", id: file.id, version_id: file.version_id, reason: "referenced" } : { error }, { status });
      }
      if (path.endsWith("/content")) {
        const response = new Response(null, { headers: { "x-shared-asset-version-id": file.version_id } });
        response.blob = () => { started.resolve(); return pending.promise; };
        return response;
      }
      if (path.endsWith("/0")) return Response.json(file);
      const items = writes && !allowed ? [] : [file];
      return Response.json({ items, offset: 0, limit: 50, result_revision: "a".repeat(64),
        counts: { total: items.length, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
    });
    await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
    await click("下载 展册/0.txt");
    await started.promise;
    if (method === "DELETE") {
      await click("删除 展册/0.txt");
      await click("确认删除");
    } else {
      await click("编辑 展册/0.txt");
      const field = document.querySelector<HTMLInputElement>('input[placeholder^="简述文件"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, "草稿");
        field.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await click("保存修改");
    }
    await act(async () => pending.resolve(new Blob(["说明"])));
    assert.equal(writes, 1);
    assert.equal(saved.mock.callCount(), Number(allowed));
    assert.equal(!!document.querySelector("[data-asset-row]"), allowed);
  });
}

for (const [action, restored] of [["上传", false], ["列表删除", false], ["详情删除", false], ["上传", true]] as const) {
  test(`等待${action}回执时目录已失权${restored ? "又恢复" : ""}，迟到成功不能恢复文件信息或发起刷新`, async t => {
    const { root } = await renderRoot(t);
    const { AuthProvider } = await import("./auth.js");
    const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
    t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
    const file = { ...catalogFile(0), scope_type: "platform", project_id: null, finding_id: null };
    const read = deferred<Response>();
    const write = deferred<Response>();
    const writes: string[] = [];
    let pages = 0;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (path.endsWith("/1/content")) return new Response("新版", { headers: { "x-shared-asset-version-id": "v1" } });
      if (path.endsWith("/content")) return read.promise;
      if (init.method === "POST" || init.method === "DELETE") {
        writes.push(init.method);
        return write.promise;
      }
      if (path.endsWith("/0")) return Response.json(file);
      if (++pages === 2) return new Response(null, { status: 503 });
      const current = pages === 1 ? file : { ...file, id: "1", version_id: "v1", logical_key: "新目录.txt" };
      return Response.json({ items: [current], offset: 0, limit: 50, result_revision: "a".repeat(64),
        counts: { total: 1, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
    });
    await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
    await click("下载 展册/0.txt");
    if (action === "上传") {
      const picker = document.querySelector<HTMLInputElement>("input[type=file]")!;
      await act(async () => {
        Object.defineProperty(picker, "files", { value: [new window.File(["封面"], "新封面.txt")] });
        picker.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await click("上传");
    } else {
      if (action === "详情删除") {
        await act(async () => document.querySelector<HTMLButtonElement>('[data-asset-id="0"]')!.click());
        await click("删除");
      } else await click("删除 展册/0.txt");
      await click("确认删除");
    }
    assert.deepEqual(writes, [action === "上传" ? "POST" : "DELETE"]);
    await act(async () => read.resolve(new Response(null, { status: 403 })));
    assert.match(document.body.textContent!, /无权查看/);
    if (restored) {
      const search = document.querySelector<HTMLInputElement>(".asset-search input")!;
      await act(async () => { search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      assert.match(document.body.textContent!, /重试/);
      assert.doesNotMatch(document.body.textContent!, /上传文件/);
      await click("重试");
      assert.match(document.body.textContent!, /新目录\.txt/);
      assert.ok(document.querySelector("input[type=file]"));
    }
    await act(async () => write.resolve(Response.json(action === "上传" ? { ...file, logical_key: "新封面.txt" } : { deleted: true, mode: "deleted", id: file.id, version_id: file.version_id, reason: null })));
    assert.doesNotMatch(document.body.textContent!, /新封面|展册|已删除|已上传/);
    if (restored) {
      const download = t.mock.method(window.HTMLAnchorElement.prototype, "click", () => {});
      await click("下载 新目录.txt");
      assert.equal(download.mock.callCount(), 1);
    } else {
      assert.match(document.body.textContent!, /无权查看/);
      assert.doesNotMatch(document.body.textContent!, /上传文件/);
    }
    assert.equal(pages, restored ? 3 : 1);
    assert.equal(writes.length, 1);
  });
}

for (const scenario of ["移除", "归档", "隔离", "删除", "迟到的重名响应", "迟到的版本核对", "迟到的换版回执", "同批重名和移除", "主动移焦", "无关文件移除"]) {
  test(`同名上传遇到${scenario}，只取消失效目标并保留本地选择`, async t => {
    const { root } = await renderRoot(t);
    const { AuthProvider } = await import("./auth.js");
    const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
    t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
    const files = [0, 1].map(i => ({ ...catalogFile(i), logical_key: i ? "目录.txt" : "原画.txt",
      scope_type: "platform", project_id: null, finding_id: null }));
    const removed = scenario === "无关文件移除" ? 1 : 0;
    const late = deferred<Response>();
    const missing = deferred<Response>();
    const together = scenario === "同批重名和移除";
    const copy = new window.File(["本地绘图"], "原画.txt");
    const writes: string[] = [];
    const duplicate = () => Response.json({ error: "immutable_asset_key_exists", asset_id: "0",
      current_version: 7, metadata_etag: "m" }, { status: 409 });
    let gone = false;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (init.method === "POST") {
        writes.push(path.endsWith("/versions") ? "更新" : "创建");
        assert.equal(init.body === copy, true);
        if (path.endsWith("/versions")) return scenario === "迟到的换版回执" ? late.promise
          : Response.json({ error: "asset_version_conflict" }, { status: 409 });
        return together || scenario === "迟到的重名响应" || scenario === "主动移焦" ? late.promise : duplicate();
      }
      if (init.method === "DELETE") {
        gone = true;
        writes.push("删除");
        return Response.json({ deleted: true, mode: "deleted", id: "0", version_id: files[0].version_id, reason: null });
      }
      if (path.endsWith("/content")) {
        gone = true;
        if (together) return missing.promise;
        if (scenario === "隔离" || scenario === "归档") {
          return Response.json({ error: scenario === "隔离" ? "asset_quarantined" : "asset_archived" }, { status: 409 });
        }
        return new Response(null, { status: 404 });
      }
      if (path.endsWith("/0")) return late.promise;
      const items = files.filter((_, i) => !gone || i !== removed);
      return Response.json({ items, offset: 0, limit: 50, result_revision: (gone ? "b" : "a").repeat(64),
        counts: { total: items.length, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
    });
    await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const summary = () => document.querySelector<HTMLInputElement>('input[placeholder="简述用途或内容"]')!;
    await act(async () => {
      Object.defineProperty(picker, "files", { value: [copy] });
      picker.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(summary(), "本地说明");
      summary().dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const send = [...document.querySelectorAll("button")].find(button => button.textContent === "上传")!;
    await act(async () => { send.focus(); send.click(); });
    if (scenario === "主动移焦") {
      const search = document.querySelector<HTMLInputElement>(".asset-search input")!;
      await act(async () => { search.focus(); late.resolve(duplicate()); });
      assert.equal(document.activeElement === search, true);
    }
    if (!together && scenario !== "迟到的重名响应") {
      assert.match(document.body.textContent!, /同名文件已有第 7 版/);
      if (scenario !== "主动移焦") assert.equal(document.activeElement?.getAttribute("role"), "status");
    }
    const updating = scenario === "迟到的版本核对" || scenario === "迟到的换版回执";
    if (updating) await click("作为新版本上传");
    if (scenario === "迟到的版本核对") await click("查看最新内容");
    if (scenario === "删除") {
      await click("删除 原画.txt");
      await click("确认删除");
    } else await click("下载 " + files[removed].logical_key);
    assert.ok(gone);
    if (together) await act(async () => {
      late.resolve(duplicate());
      // 两份响应都在同一批更新提交之前处理完毕。
      await new Promise<void>(resolve => setImmediate(resolve));
      missing.resolve(new Response(null, { status: 404 }));
    });
    if (scenario.startsWith("迟到")) await act(async () => late.resolve(scenario === "迟到的重名响应" ? duplicate()
      : Response.json({ ...files[0], version: 8, labels_json: { summary: "过期的说明" } })));
    assert.equal(writes.join(), scenario === "删除" ? "创建,删除" : updating ? "创建,更新" : "创建");
    assert.equal(summary().value, "本地说明");
    assert.match(document.body.textContent!, /原画\.txt/);
    assert.equal(document.querySelectorAll("[data-asset-row]").length, 1);
    if (removed) return assert.match(document.body.textContent!, /同名文件已有第 7 版/);
    assert.doesNotMatch(document.body.textContent!, /同名文件已有|过期的说明|已保存第 8 版|作为新版本上传|查看最新内容|改名另存/);
    assert.equal(summary().disabled, false);
    assert.ok([...document.querySelectorAll("button")].some(button => button.textContent === "上传" && !button.disabled));
  });
}

for (const scenario of ["取消", "按 Esc 取消", "确认默认焦点", "删除首行", "归档末行", "删空", "主动移焦", "刷新失败", "归档后刷新失败", "抽屉删除", "已打开其他文件"]) {
  test(`目录确认删除时${scenario}，保留其他文件并只读复查`, async t => {
    const { root } = await renderRoot(t);
    const { AuthProvider } = await import("./auth.js");
    const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
    t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
    const files = (scenario === "删空" ? [0] : [0, 1]).map(i => ({ ...catalogFile(i),
      scope_type: "platform", project_id: null, finding_id: null }));
    const target = scenario === "归档末行" ? 1 : 0;
    const archive = scenario.startsWith("归档");
    const fail = scenario.endsWith("刷新失败");
    const pending = deferred<Response>();
    const writes: string[] = [];
    let reads = 0;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        writes.push(path);
        return pending.promise;
      }
      const detail = files.find(file => path.endsWith("/" + file.id));
      if (detail) return Response.json(detail);
      reads++;
      if (fail && reads === 2) return new Response(null, { status: 503 });
      const items = reads === 1 ? files : files.filter((_, i) => i !== target);
      return Response.json({ items, offset: 0, limit: 50, result_revision: (reads === 1 ? "a" : "b").repeat(64),
        counts: { total: items.length, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
    });
    await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
    const row = (i: number) => document.querySelector<HTMLButtonElement>(`[data-asset-id="${i}"]`);
    const search = document.querySelector<HTMLInputElement>(".asset-search input")!;
    const inspect = async (i: number) => { await act(async () => { row(i)!.focus(); row(i)!.click(); }); };
    const drawer = scenario === "抽屉删除";
    if (drawer) await inspect(target);
    await click(drawer ? "删除" : "删除 " + files[target].logical_key);
    const cancel = scenario === "取消" || scenario === "按 Esc 取消" || scenario === "确认默认焦点";
    const action = [...document.querySelectorAll("button")].find(b => b.textContent === (cancel ? "取消" : "确认删除"))!;
    if (scenario === "确认默认焦点") assert.equal(document.activeElement === action, true, "确认操作先聚焦取消");
    await act(async () => {
      action.focus();
      if (scenario === "按 Esc 取消") action.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      else action.click();
    });
    if (cancel) {
      assert.equal(writes.length, 0);
      assert.equal(reads, 1);
      assert.doesNotMatch(document.body.textContent!, /确认删除/);
      assert.equal(document.activeElement === row(target), true);
      return;
    }
    assert.equal(writes.length, 1);
    assert.ok(writes[0].endsWith("/shared-assets/" + target));
    assert.ok(row(target), "结果未确认前不得提前移除");
    const moved = scenario === "主动移焦";
    const other = scenario === "已打开其他文件";
    if (moved) search.focus();
    if (other) await inspect(1);
    const focused = document.activeElement;
    await act(async () => pending.resolve(Response.json({ deleted: true, mode: archive ? "archived" : "deleted",
      id: String(target), version_id: files[target].version_id, reason: archive ? "referenced" : null })));
    assert.equal(reads, 2);
    assert.equal(!!row(target), false, "已移除的文件不应继续显示在列表中");
    assert.doesNotMatch(document.body.textContent!, /共 2 个文件/);
    assert.match(document.body.textContent!, archive ? /原引用仍可复查/ : /已删除/);
    if (other) assert.ok(document.querySelector('[role="dialog"]'));
    const expected = other || moved ? focused : drawer || files.length === 1 ? search : row(1 - target);
    assert.ok(expected && document.activeElement === expected, "焦点应留在当前文件、相邻文件名或搜索框");
    if (fail) {
      assert.ok(row(1));
      await click("重试");
      assert.equal(reads, 3);
      assert.match(document.body.textContent!, /共 1 个文件/);
    }
    assert.equal(writes.length, 1);
  });
}

test("深页删除只复查当前范围，较早的翻页响应和临时错误均不恢复已移除的文件", async t => {
  const { root } = await renderRoot(t);
  const { AuthProvider } = await import("./auth.js");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const offsets: number[] = [];
  const old = deferred<Response>();
  let writes = 0;
  function page(offset: number, count: number) {
    const items = Array.from({ length: 50 }, (_, i) => {
      const index = offset + i;
      return { ...catalogFile(index + (count === 399 && index >= 100 ? 1 : 0)), scope_type: "platform", project_id: null, finding_id: null };
    });
    return Response.json({ items, offset, limit: 50, result_revision: (count === 400 ? "a" : "b").repeat(64),
      counts: { total: count, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
  }
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      writes++;
      return Response.json({ deleted: true, mode: "deleted", id: "100", version_id: "v100", reason: null });
    }
    const offset = Number(new URL(path, "http://127.0.0.1").searchParams.get("offset"));
    offsets.push(offset);
    if (offset === 250) return old.promise;
    if (offsets.length === 8) return new Response(null, { status: 503 });
    return page(offset, writes ? 399 : 400);
  });
  await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
  for (let i = 0; i < 5; i++) await click("加载更多");
  assert.deepEqual(offsets, [0, 50, 100, 150, 200, 250]);
  await click("删除 展册/100.txt");
  await click("确认删除");
  await act(async () => old.resolve(page(250, 400)));
  const ids = () => [...document.querySelectorAll<HTMLElement>("[data-asset-row]")].map(el => Number(el.dataset.assetRow));
  assert.deepEqual(ids(), Array.from({ length: 149 }, (_, i) => i + 101));
  assert.doesNotMatch(document.body.textContent!, /共 400 个文件/);
  assert.match(document.body.textContent!, /上次加载/);
  await click("重试");
  assert.deepEqual(offsets.slice(6), [100, 150, 100, 150, 200]);
  assert.deepEqual(ids(), Array.from({ length: 150 }, (_, i) => i + 101));
  assert.match(document.body.textContent!, /第 101–250 个，共 399 个文件/);
  assert.equal(writes, 1);
});

for (const origin of ["列表", "详情"]) for (const outcome of ["断流", "对象不一致", "版本不一致", "缺少版本", "缺少确认", "处理方式未知"]) {
  test(`${origin}删除回执${outcome}时不宣称成功，只重新核对目录一次`, async t => {
    const { root } = await renderRoot(t);
    const { AuthProvider } = await import("./auth.js");
    const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
    t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
    const file = { ...catalogFile(0), scope_type: "platform", project_id: null, finding_id: null };
    let writes = 0, reads = 0;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        writes++;
        if (outcome === "断流") throw new TypeError("连接已中断");
        return Response.json({ deleted: outcome === "缺少确认" ? undefined : true,
          version_id: outcome === "缺少版本" ? undefined : outcome === "版本不一致" ? "其他版本" : file.version_id,
          id: outcome === "对象不一致" ? "1" : "0", mode: outcome === "处理方式未知" ? "unknown" : "deleted", reason: null });
      }
      if (path.endsWith("/0")) return Response.json(file);
      const items = ++reads > 1 && outcome === "断流" ? [] : [file];
      return Response.json({ items, offset: 0, limit: 50, result_revision: (items.length ? "a" : "b").repeat(64),
        counts: { total: items.length, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
    });
    await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
    if (origin === "详情") {
      await act(async () => document.querySelector<HTMLButtonElement>('[data-asset-id="0"]')!.click());
      await click("删除");
    } else await click("删除 展册/0.txt");
    await click("确认删除");
    assert.equal(writes, 1);
    assert.doesNotMatch(document.body.textContent!, /已删除|已移出目录|确认删除/);
    assert.match(document.body.textContent!, /删除结果尚未确认/);
    assert.equal(reads, 2);
    assert.equal(document.querySelectorAll("[data-asset-row]").length, outcome === "断流" ? 0 : 1);
  });
}

for (const origin of ["列表", "详情"]) for (const change of ["确认前换版", "确认后换版", "换版后刷新失败", "仅改说明"]) {
  test(`${origin}删除遇到${change}，只允许提交已核对的版本`, async t => {
    const { root } = await renderRoot(t);
    const { AuthProvider } = await import("./auth.js");
    const { SharedAssetsPanel } = await import("./SharedAssetsPanel.js");
    t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
    const file = { ...catalogFile(0), version_id: crypto.randomUUID(), scope_type: "platform", project_id: null, finding_id: null };
    const other = { ...file, id: "1", version_id: crypto.randomUUID(), logical_key: "展册/1.txt" };
    const next = change === "仅改说明" ? { ...file, metadata_etag: "n", labels_json: { summary: "补充说明" } }
      : { ...file, version: 2, current_version: 2, version_id: crypto.randomUUID() };
    const page = (items: typeof file[]) => Response.json({ items, offset: 0, limit: 50,
      result_revision: (items[0] === file ? "a" : "b").repeat(64),
      counts: { total: items.length, kinds: {}, platforms: {}, roles: {}, domain_tags: {} } });
    const refresh = deferred<Response>(), receipt = deferred<Response>();
    const fail = change === "换版后刷新失败", after = change === "确认后换版" || fail;
    const sent: (string | null)[] = [];
    let reads = 0, current = file, gone = false;
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        sent.push(new Headers(init.headers).get("x-expected-version-id"));
        if (after && sent.length === 1) return receipt.promise;
        gone = true;
        return Response.json({ deleted: true, mode: "deleted", id: current.id, version_id: current.version_id, reason: null });
      }
      if (path.endsWith("/content")) return Response.json({ error: "asset_version_conflict" }, { status: 409 });
      if (path.endsWith("/0")) return Response.json(current);
      if (++reads === 2 && fail) return new Response(null, { status: 503 });
      if (reads === 2 && !after) return refresh.promise;
      return page([...(gone ? [] : [current]), ...(fail ? [other] : [])]);
    });
    await act(async () => root.render(createElement(AuthProvider, { children: createElement(SharedAssetsPanel, { projectId: null }) })));
    const row = () => document.querySelector<HTMLButtonElement>('[data-asset-id="0"]')!;
    async function request() {
      if (origin === "详情") await act(async () => { row().focus(); row().click(); });
      await click(origin === "详情" ? "删除" : "删除 展册/0.txt");
      assert.match(document.body.textContent!, /确认删除/);
    }
    if (!after) {
      await click("下载 展册/0.txt");
      await click("刷新目录");
    }
    await request();
    if (after) await click("确认删除");
    current = next;
    await act(async () => {
      if (after) receipt.resolve(Response.json({ error: "asset_version_conflict" }, { status: 409 }));
      else refresh.resolve(page([next]));
    });
    const previous = after ? [file.version_id] : [];
    assert.deepEqual(sent, previous);
    assert.equal(reads, 2);
    if (change !== "仅改说明") {
      assert.doesNotMatch(document.body.textContent!, /确认删除|已删除|已移出目录|删除结果尚未确认/);
      const inRow = () => row().closest("[data-asset-row]")!;
      assert.match(inRow().textContent!, /文件已更新.*重新确认/);
      assert.equal(document.querySelectorAll('[role="alert"]').length, fail ? 2 : 1);
      if (fail) {
        assert.match(inRow().textContent!, /仍显示上次加载的结果.*重试/);
        assert.doesNotMatch(inRow().textContent!, /已保存/);
        assert.ok(inRow().querySelector<HTMLButtonElement>('[aria-label="删除 展册/0.txt"]')?.disabled);
        await click("删除 展册/1.txt");
        await click("取消");
        assert.ok(inRow().querySelector<HTMLButtonElement>('[aria-label="删除 展册/0.txt"]')?.disabled, "操作另一行不恢复过期版本");
        await click("重试");
        assert.deepEqual(sent, previous);
      }
      assert.match(row().textContent!, /v2/);
      assert.equal(document.activeElement === row(), true);
      await request();
    }
    await click("确认删除");
    assert.deepEqual(sent, [...previous, next.version_id]);
    assert.equal(reads, fail ? 4 : 3);
    assert.match(document.body.textContent!, /已删除/);
  });
}
