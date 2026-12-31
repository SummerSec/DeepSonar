import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { api, AssetReadError, type SavedAsset, type SharedAsset, type SharedAssetCorrection, type SharedAssetPreview } from "./api";
import { AssetWriteError } from "./shared-asset-display";

async function setup(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1" });
  const { document, HTMLElement, Node } = dom.window;
  const globals = { window: dom.window, document, HTMLElement, Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  t.after(() => {
    act(() => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") ?? b.textContent?.replace("✓", "").trim()) === name);
  const click = async (name: string) => {
    const b = button(name);
    assert.ok(b && !b.disabled, name + "应可用");
    await act(async () => { b.focus(); b.click(); });
  };
  return { dom, document, root, button, click };
}

const unexpectedDownload = async () => assert.fail("此操作不应触发下载");
const unexpectedDelete = async () => assert.fail("此操作不应删除文件");

async function showCatalog(root: import("react-dom/client").Root) {
  const { FindingSharedAssets } = await import("./SharedAssetsPanel");
  await act(async () => root.render(<FindingSharedAssets findingId="catalog" />));
}

type Sample = SharedAssetPreview & Pick<SavedAsset, "classification" | "labels_json">;

function preview(version: number, domains: ("web" | "mobile" | "iot")[] = [], revision = 1): Sample {
  return {
    id: "file", version_id: `version-${version}`, version, metadata_etag: String(version), logical_key: "订单.txt",
    labels_json: {}, total_bytes: 6, preview_bytes: 6, content: "说明", content_type: "text/plain",
    content_sha256: "a".repeat(64), previewable: true, truncated: false, format: "text", reason: null,
    classification: {
      suggestions: { domains: [], kinds: [], platforms: [] },
      domains, kinds: [], platforms: [], revision, rule_revision: 1, pending: false, corrected: domains.length > 0,
      observations: { format: "text", evidence: "unknown", domains: [], kinds: [], platforms: [] },
      corrections: domains.length ? { domains: { add: domains, remove: [] } } : {},
    },
  };
}

function asAsset(data: Sample): SavedAsset {
  return { ...data, scope_type: "project", project_id: "project", finding_id: null, origin: "human", version_origin: "human", immutable: true,
    status: "active", current_version: data.version, bytes: data.total_bytes, created_by_job_id: null, created_at: "" };
}

function pendingClock(t: TestContext, dom: JSDOM) {
  const timers = new Map<number, () => Promise<void>>();
  let id = 0;
  t.mock.method(dom.window, "setTimeout", (fn: () => Promise<void>) => { timers.set(++id, fn); return id; });
  t.mock.method(dom.window, "clearTimeout", (key: number) => { timers.delete(key); });
  const hide = (hidden: boolean) => act(() => {
    Object.defineProperty(dom.window.document, "hidden", { value: hidden, configurable: true });
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  });
  return { timers, hide, next: async () => {
    assert.equal(timers.size, 1);
    const [key, run] = [...timers][0]!;
    timers.delete(key);
    await act(async () => { await run(); });
  } };
}

function pendingFile() {
  const file = asAsset(preview(1));
  file.classification.pending = true;
  file.classification.observations = { ...file.classification.observations, kinds: ["source"], evidence: "source" };
  return file;
}

test("目录只在可见时检查待识别结果，更新后停止，保留所在行焦点", async t => {
  const { root, dom, document } = await setup(t);
  const clock = pendingClock(t, dom);
  const ready = asAsset(preview(1, [], 2));
  ready.classification.suggestions = { domains: ["web", "mobile"], kinds: ["config"], platforms: ["android", "ios"] };
  let pending = true;
  const list = t.mock.method(api, "findingSharedAssets", async () => ({
    offset: 0, limit: 50, result_revision: "a".repeat(64), items: [pending ? pendingFile() : ready],
    counts: { exact: 1, suggested: 0, pending: Number(pending), domains: {}, kinds: {}, platforms: {} },
  }));
  await clock.hide(true);
  await showCatalog(root);
  assert.match(document.body.textContent!, /待识别/);
  assert.equal(clock.timers.size, 0);
  const row = document.querySelector<HTMLButtonElement>("[data-asset-id]")!;
  row.focus();
  await clock.hide(false);
  assert.equal(clock.timers.size, 1);
  await clock.hide(true);
  assert.equal(clock.timers.size, 0);
  pending = false;
  await clock.hide(false);
  await clock.next();
  assert.match(document.body.textContent!, /建议 · Web、移动端 · 配置 · Android、iOS/);
  assert.equal(clock.timers.size, 0);
  assert.equal(list.mock.callCount(), 2);
  assert.ok(document.activeElement === row);
});

test("分类尚未补齐时不把零条建议当成无匹配，部分恢复后继续提示并保留当前筛选", async t => {
  const { root, dom, document, click, button } = await setup(t);
  const clock = pendingClock(t, dom);
  await clock.hide(false);
  const file = asAsset(preview(1, [], 2));
  file.classification.suggestions.platforms = ["macos"];
  let remaining = 2;
  t.mock.method(api, "findingSharedAssets", async (_: string, query: Parameters<typeof api.findingSharedAssets>[1] = {}) => {
    const filtered = query.platforms?.includes("macos");
    const suggested = filtered && remaining < 2 ? 1 : 0;
    const items = !filtered ? [pendingFile(), { ...pendingFile(), id: "other", version_id: "other-version" }]
      : query.match && suggested ? [file] : [];
    return { items, offset: 0, limit: 50, result_revision: "a".repeat(64),
      counts: { exact: filtered ? 0 : items.length, suggested, pending: remaining, domains: {}, kinds: {}, platforms: {} } };
  });
  await showCatalog(root);
  await click("筛选");
  await click("适用平台");
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent?.startsWith("macOS"));
  assert.ok(option);
  await act(async () => option.click());
  await click("完成");
  assert.ok(button("精确匹配 0") && button("建议匹配"));
  assert.match(document.body.textContent!, /2 个文件待识别/);
  await click("建议匹配");
  assert.doesNotMatch(document.body.textContent!, /没有其他建议|没有符合条件|建议匹配 0/);
  remaining = 1;
  await clock.next();
  assert.match(document.body.textContent!, /1 个文件待识别/);
  assert.match(document.body.textContent!, /订单.txt/);
  assert.equal(document.activeElement, button("建议匹配 1"));
  remaining = 0;
  await clock.next();
  assert.doesNotMatch(document.body.textContent!, /待识别/);
  assert.equal(button("建议匹配 1")?.getAttribute("aria-pressed"), "true");
  assert.equal(clock.timers.size, 0);
});

test("后台补算迟迟未完成时停止自动读取，可手动刷新，撤权清空旧目录", async t => {
  const { root, dom, document, click } = await setup(t);
  const clock = pendingClock(t, dom);
  await clock.hide(false);
  let denied = false;
  const list = t.mock.method(api, "findingSharedAssets", async () => {
    if (denied) throw new AssetReadError("无法继续查看。");
    return { offset: 0, limit: 50, result_revision: "a".repeat(64), items: [pendingFile()],
      counts: { exact: 1, suggested: 0, pending: 1, domains: {}, kinds: {}, platforms: {} } };
  });
  await showCatalog(root);
  for (let i = 0; i < 3; i++) await clock.next();
  assert.equal(clock.timers.size, 0);
  assert.equal(list.mock.callCount(), 4);
  denied = true;
  await click("刷新分类");
  assert.match(document.body.textContent!, /无法继续查看/);
  assert.doesNotMatch(document.body.textContent!, /订单.txt|待识别|个文件/);
});

test("详情中不提供过期建议，编辑时暂停，取消后补入同版跨端依据且不读取正文", async t => {
  const { root, dom, document, click, button } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const clock = pendingClock(t, dom);
  await clock.hide(false);
  const first = pendingFile();
  const ready = asAsset(preview(1, [], 2));
  const selections = { domains: ["web", "mobile"], kinds: ["config"], platforms: ["ios"] } as SavedAsset["classification"]["suggestions"];
  ready.classification.suggestions = selections;
  ready.classification.observations = { format: "json", evidence: "expo_config", ...selections };
  t.mock.method(api, "sharedAssetDetails", async () => ready).mock.mockImplementationOnce(async () => first);
  t.mock.method(api, "previewSharedAsset", () => assert.fail("分类复查不应触发原件读取"));
  const refresh = t.mock.fn();
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={first} writable
    onUpdated={() => {}} onRefresh={refresh} onClose={() => {}} onDelete={unexpectedDelete} />));
  await click("更正分类");
  assert.ok(!button("采纳源代码建议"));
  await click("Web");
  assert.equal(clock.timers.size, 0);
  assert.equal(button("Web")?.getAttribute("aria-pressed"), "true");
  await click("取消");
  await clock.next();
  const section = document.querySelector('[aria-label="文件分类"]')!;
  assert.match(section.textContent!, /建议 · Web、移动端/);
  assert.match(section.textContent!, /Web.*网页/);
  assert.match(section.textContent!, /移动端.*iOS/);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(clock.timers.size, 0);
});

test("查看中打开更正，已发出的分类检查要取消，迟到的答复不能覆盖选择", async t => {
  const { root, dom, click, button } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const clock = pendingClock(t, dom);
  await clock.hide(false);
  const first = pendingFile();
  let finish!: (value: SavedAsset) => void;
  let check: AbortSignal | undefined;
  const reply = new Promise<SavedAsset>(resolve => { finish = resolve; });
  t.mock.method(api, "sharedAssetDetails", async (_id: string, signal: AbortSignal) => {
    check = signal;
    return reply;
  }).mock.mockImplementationOnce(async () => first);
  const refreshed = t.mock.fn();
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={first} writable
    onUpdated={() => {}} onRefresh={refreshed} onClose={() => {}} onDelete={unexpectedDelete} />));
  const checking = [...clock.timers.values()][0]!();
  await click("更正分类");
  await click("移动端");
  assert.equal(check?.aborted, true);
  await act(async () => { finish(asAsset(preview(1, ["web"], 2))); await checking; });
  assert.equal(button("移动端")?.getAttribute("aria-pressed"), "true");
  assert.equal(button("Web")?.getAttribute("aria-pressed"), "false");
  assert.equal(refreshed.mock.callCount(), 0);
});

test("补算检查遇到短暂故障不丢文件，确认撤权时关闭详情、清除旧结果", async t => {
  const { root, dom, document } = await setup(t);
  const clock = pendingClock(t, dom);
  await clock.hide(false);
  const file = pendingFile();
  const list = t.mock.method(api, "findingSharedAssets", async () => { throw new AssetReadError("目录已不可见。"); });
  list.mock.mockImplementationOnce(async () => ({ offset: 0, limit: 50, result_revision: "a".repeat(64), items: [file],
    counts: { exact: 1, suggested: 0, pending: 1, domains: {}, kinds: {}, platforms: {} } }));
  let visits = 0;
  t.mock.method(api, "sharedAssetDetails", async () => {
    if (++visits === 1) return file;
    if (visits === 2) throw new AssetReadError("读取繁忙。", "retry");
    throw new AssetReadError("文件已不可见。");
  });
  await showCatalog(root);
  await act(async () => document.querySelector<HTMLButtonElement>("[data-asset-id]")!.click());
  await clock.next();
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /订单.txt/);
  await clock.next();
  assert.ok(!document.querySelector('[role="dialog"]'));
  assert.doesNotMatch(document.body.textContent!, /订单.txt|待识别/);
  assert.match(document.body.textContent!, /目录已不可见/);
  assert.equal(clock.timers.size, 0);
});

test("等待识别时收到更新版本，只提示重新核对，不自动切换原件", async t => {
  const { root, dom, document, click } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const clock = pendingClock(t, dom);
  await clock.hide(false);
  const first = pendingFile();
  const latest = asAsset(preview(2, ["mobile"]));
  t.mock.method(api, "sharedAssetDetails", async () => latest).mock.mockImplementationOnce(async () => first);
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={first} writable={false}
    onUpdated={() => {}} onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} />));
  await clock.next();
  assert.match(document.body.textContent!, /第 1 版/);
  assert.doesNotMatch(document.body.textContent!, /移动端/);
  await click("查看当前版本");
  assert.match(document.body.textContent!, /第 2 版/);
  assert.match(document.body.textContent!, /移动端/);
  assert.equal(clock.timers.size, 0);
});

function pendingPage(total: number, offset: number, pending: boolean) {
  const items = Array.from({ length: Math.min(50, total - offset) }, (_, i) =>
    ({ ...(pending && i + offset === 0 ? pendingFile() : asAsset(preview(1))), id: String(i + offset) }));
  return { offset, limit: 50, result_revision: "a".repeat(64), items, counts: { exact: total, suggested: 0, pending: Number(pending), domains: {}, kinds: {}, platforms: {} } };
}

for (const outcome of ["缩短", "清空", "已移焦", "暂时失败"]) {
  test(`后台重查后加载更多消失，${outcome}时只接续仍在原按钮上的焦点`, async t => {
    const { root, dom, button, document } = await setup(t);
    const clock = pendingClock(t, dom);
    await clock.hide(false);
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const list = t.mock.method(api, "findingSharedAssets", async () => {
      await delayed;
      if (outcome === "暂时失败") throw new AssetReadError("目录繁忙。", "retry");
      return pendingPage(outcome === "清空" ? 0 : 3, 0, false);
    });
    list.mock.mockImplementationOnce(async () => pendingPage(51, 0, true));
    await showCatalog(root);
    button("加载更多")!.focus();
    const reading = [...clock.timers.values()][0]!();
    const outside = document.body.appendChild(document.createElement("button"));
    if (outcome === "已移焦") outside.focus();
    await act(async () => { finish(); await reading; });
    assert.ok(!button("加载更多"));
    const focus = document.activeElement!;
    if (outcome === "已移焦") assert.ok(focus === outside);
    else if (outcome === "清空") assert.equal(focus.getAttribute("aria-label"), "搜索文件");
    else if (outcome === "暂时失败") assert.equal(focus.getAttribute("role"), "alert");
    else assert.equal(focus.getAttribute("data-asset-id"), "2");
  });
}

for (const total of [75, 108]) {
  test(`翻页时后台完成补算，已加载 ${total} 项仍能更新旧行且不连续重查长列表`, async t => {
    const { root, dom, click, document } = await setup(t);
    const clock = pendingClock(t, dom);
    await clock.hide(false);
    const offsets: number[] = [];
    t.mock.method(api, "findingSharedAssets", async (_: string, { offset = 0 }) => {
      offsets.push(offset);
      return pendingPage(total, offset, offsets.length === 1);
    });
    await showCatalog(root);
    await click("加载更多");
    assert.match(document.body.textContent!, /待识别/);
    if (total === 108) {
      await click("加载更多");
      assert.equal(clock.timers.size, 0);
      await click("刷新分类");
      assert.deepEqual(offsets, [0, 50, 100, 0, 50, 100]);
      assert.equal(document.activeElement?.getAttribute("data-asset-id"), "107");
    } else {
      await clock.next();
      assert.deepEqual(offsets, [0, 50, 0, 50]);
      assert.equal(document.activeElement?.getAttribute("data-asset-id"), "50");
    }
    assert.doesNotMatch(document.body.textContent!, /待识别/);
    assert.equal(clock.timers.size, 0);
  });
}

function directoryPage(ids: string[], offset: number, revision: string) {
  return {
    result_revision: revision.repeat(64), offset, limit: 50,
    counts: { exact: ids.length, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    items: ids.slice(offset, offset + 50).map(id => ({
      ...asAsset(preview(1)), id, version_id: `版本-${id}`, logical_key: `展册/${id}.txt`,
    })),
  };
}

test("详情加载失败后重新查阅，焦点留在抽屉内，按 Esc 回到原文件", async t => {
  const { root, dom, document, click } = await setup(t);
  const page = directoryPage(["插画"], 0, "a");
  t.mock.method(api, "findingSharedAssets", async () => page);
  const read = t.mock.method(api, "sharedAssetDetails", async () => page.items[0]);
  read.mock.mockImplementationOnce(async () => { throw new AssetReadError("暂时无法复查。", "retry"); });
  await showCatalog(root);
  const row = document.querySelector<HTMLButtonElement>("[data-asset-id]")!;
  await act(async () => { row.focus(); row.click(); });
  await click("重新查阅");
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /文件分类/);
  assert.ok(document.activeElement === document.querySelector('[role="dialog"] h3'));
  await act(async () => {
    document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.ok(!document.querySelector('[role="dialog"]'));
  assert.equal(document.activeElement, row);
});

for (const [action, status] of [["详情", 401], ["预览", 403], ["行内下载", 403], ["抽屉下载", 403], ["刷新正文", 403]] as const) {
  test(`${action}确认不能读取时清空旧目录，不再显示文件名、摘要、正文或数量`, async t => {
    const { root, document, click } = await setup(t);
    const page = directoryPage(["插画"], 0, "a");
    const file = { ...page.items[0], labels_json: { summary: "旧摘要" }, content: "旧正文" };
    const list = t.mock.method(api, "findingSharedAssets", async () => ({ ...page, items: [file] }));
    const reads: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      reads.push(url);
      if (url.endsWith("/插画") && action !== "详情") return Response.json(file);
      if (url.endsWith("/preview")) {
        if (action === "抽屉下载") return Response.json(file);
        if (action === "刷新正文" && reads.length === 2) return Response.json({ ...file, version: 2 });
      }
      return Response.json({}, { status });
    });
    await showCatalog(root);
    assert.match(document.body.textContent!, /旧摘要/);
    if (action === "详情") {
      const row = document.querySelector<HTMLButtonElement>("[data-asset-id]")!;
      await act(async () => { row.focus(); row.click(); });
    } else if (action === "行内下载") await click("下载 展册/插画.txt");
    else {
      await click("预览 展册/插画.txt");
      if (action === "抽屉下载") {
        assert.match(document.querySelector('[role="dialog"]')!.textContent!, /旧正文/);
        await click("下载");
      }
      if (action === "刷新正文") await click("刷新并读取正文");
    }
    assert.match(document.body.textContent!, status === 401 ? /登录已失效/ : /无权查看/);
    assert.doesNotMatch(document.body.textContent!, /插画|旧摘要|旧正文|个文件|仍显示|重试/);
    assert.ok(!document.querySelector('[role="dialog"], [data-asset-row]'));
    assert.ok(document.activeElement === document.querySelector('[role="alert"]'));
    assert.equal(list.mock.callCount(), 1);
    assert.equal(reads.length, { 详情: 1, 预览: 2, 行内下载: 1, 抽屉下载: 3, 刷新正文: 4 }[action]);
  });
}

for (const [status, error, reason] of [[404, "", /找不到/], [410, "", /找不到/],
  [409, "asset_archived", /已归档/], [409, "asset_quarantined", /已隔离/]] as const) {
  test(`单份文件不可见（${error || status}）时关闭详情，重新核对仍可见的列表`, async t => {
    const { root, document, click } = await setup(t);
    const list = t.mock.method(api, "findingSharedAssets", async () => directoryPage(["封面"], 0, "b"));
    list.mock.mockImplementationOnce(async () => directoryPage(["插画", "封面"], 0, "a"));
    const read = t.mock.method(globalThis, "fetch", async () => Response.json({ error }, { status }));
    await showCatalog(root);
    await click("预览 展册/插画.txt");
    assert.ok(!document.querySelector('[role="dialog"]'));
    assert.doesNotMatch(document.body.textContent!, /插画|共 2 个文件/);
    assert.match(document.body.textContent!, /封面/);
    assert.match(document.body.textContent!, reason);
    assert.equal(list.mock.callCount(), 2);
    assert.equal(read.mock.callCount(), 1);
  });
}

for (const phase of ["预览", "下载"]) {
  test(`${phase}内容校验不一致只停正文，不自动重读，仍能查看说明和目录`, async t => {
    const { root, document, click } = await setup(t);
    const page = directoryPage(["插画"], 0, "a");
    const list = t.mock.method(api, "findingSharedAssets", async () => page);
    const requests = t.mock.method(globalThis, "fetch", async (url: string) =>
      url.endsWith(phase === "预览" ? "/preview" : "/content")
        ? Response.json({ error: "asset_integrity_mismatch" }, { status: 409 })
        : Response.json({ ...page.items[0], content: "旧正文" }));
    await showCatalog(root);
    await click("预览 展册/插画.txt");
    if (phase === "下载") {
      assert.match(document.body.textContent!, /旧正文/);
      await click("下载");
    }
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /内容校验不一致/);
    assert.doesNotMatch(document.body.textContent!, /旧正文|正在加载正文/);
    assert.match(document.querySelector("[data-asset-row]")!.textContent!, /插画/);
    assert.equal(requests.mock.callCount(), phase === "预览" ? 2 : 3);
    assert.equal(list.mock.callCount(), 1);
  });
}

test("确认失权后，先前的翻页成功也不能恢复文件或数量", async t => {
  const { root, document, click } = await setup(t);
  const ids = Array.from({ length: 51 }, (_, i) => String(i));
  let finish!: () => void;
  const list = t.mock.method(api, "findingSharedAssets", async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return directoryPage(ids, 50, "a");
  });
  list.mock.mockImplementationOnce(async () => directoryPage(ids, 0, "a"));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await showCatalog(root);
  await click("加载更多");
  await click("下载 展册/0.txt");
  assert.match(document.body.textContent!, /无权查看/);
  await act(async () => finish());
  assert.doesNotMatch(document.body.textContent!, /展册|个文件|加载中|重试/);
  assert.equal(document.activeElement?.getAttribute("role"), "alert");
  assert.equal(list.mock.callCount(), 2);
});

test("另一份文件的下载迟到才报归档，不关闭正在阅读的文件或移走焦点", async t => {
  const { root, document, click } = await setup(t);
  const page = directoryPage(["封面"], 0, "b");
  const list = t.mock.method(api, "findingSharedAssets", async () => page);
  list.mock.mockImplementationOnce(async () => directoryPage(["插画", "封面"], 0, "a"));
  let finish!: () => void;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!url.endsWith("/content")) return Response.json(page.items[0]);
    await new Promise<void>(resolve => { finish = resolve; });
    return Response.json({ error: "asset_archived" }, { status: 409 });
  });
  await showCatalog(root);
  await click("下载 展册/插画.txt");
  const row = document.querySelectorAll<HTMLButtonElement>("[data-asset-id]")[1];
  await act(async () => { row.focus(); row.click(); });
  const heading = document.activeElement;
  assert.equal(heading?.textContent, "展册/封面.txt");
  await act(async () => finish());
  assert.doesNotMatch(document.body.textContent!, /插画/);
  assert.ok(document.activeElement === heading);
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /封面/);
});

test("同名文件核对时失权，清除旧版号和上传入口，不重发上传", async t => {
  const { root, dom, document, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "platformSharedAssets", async () => directoryPage(["插画"], 0, "a"));
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(init.method ?? "GET");
    if (url.endsWith("/versions")) return Response.json({ error: "asset_version_conflict" }, { status: 409 });
    if (init.method === "POST") return Response.json({ error: "immutable_asset_key_exists", asset_id: "插画",
      current_version: 7, metadata_etag: "etag" }, { status: 409 });
    return new Response(null, { status: 403 });
  });
  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId={null} /></AuthProvider></MemoryRouter>));
  const picker = document.querySelector<HTMLInputElement>("input[type=file]")!;
  await act(async () => {
    Object.defineProperty(picker, "files", { value: [new dom.window.File(["说明"], "插画.txt")] });
    picker.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await click("上传");
  assert.match(document.body.textContent!, /同名文件已有第 7 版/);
  await click("作为新版本上传");
  await click("查看最新内容");
  assert.match(document.body.textContent!, /无权查看/);
  assert.doesNotMatch(document.body.textContent!, /插画|第 7 版|上传文件|个文件/);
  assert.equal(document.activeElement?.getAttribute("role"), "alert");
  assert.deepEqual(requests, ["POST", "POST", "GET"]);
});

test("只拒绝写入时仍保留摘要草稿和可读目录", async t => {
  const { root, dom, document, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  const page = directoryPage(["封面"], 0, "a");
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "platformSharedAssets", async () => page);
  t.mock.method(api, "sharedAssetDetails", async () => page.items[0]);
  const write = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId={null} /></AuthProvider></MemoryRouter>));
  await click("编辑 展册/封面.txt");
  const field = document.querySelector<HTMLInputElement>('input[placeholder^="简述文件"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(field, "未提交的草稿");
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await click("保存修改");
  assert.equal(write.mock.callCount(), 1);
  assert.ok(field.isConnected);
  assert.equal(field.value, "未提交的草稿");
  assert.match(document.querySelector("[data-asset-row]")!.textContent!, /封面/);
});

for (const change of ["页首新增", "页首移除", "等量替换", "移除上页末行", "清空"]) {
  test(`两次分页之间${change}，按原条件取回完整结果`, async t => {
    const { root, button, click, document } = await setup(t);
    const before = Array.from({ length: 99 }, (_, i) => String(i));
    const after = change === "页首新增" ? ["新", ...before] : change === "页首移除" ? before.slice(1)
      : change === "等量替换" ? ["新", ...before.slice(1)]
      : change === "移除上页末行" ? before.filter(id => id !== "49") : [];
    const offsets: number[] = [];
    t.mock.method(api, "findingSharedAssets", async (scope: string, { offset = 0 }) => {
      assert.equal(scope, "catalog");
      offsets.push(offset);
      return offsets.length === 1 ? directoryPage(before, offset, "a") : directoryPage(after, offset, "b");
    });
    await showCatalog(root);
    await click("加载更多");
    const rows = [...document.querySelectorAll("[data-asset-row]")].map(row => row.getAttribute("data-asset-row"));
    assert.deepEqual(rows, after);
    assert.deepEqual(offsets, after.length ? [0, 50, 0, 50] : [0, 50, 0]);
    assert.ok(!button("加载更多"));
    if (after.length) {
      assert.ok(document.body.textContent!.includes(`共 ${after.length} 个文件`));
      assert.equal(document.activeElement?.getAttribute("data-asset-id"), "50", "从翻页前末行之后继续阅读");
    } else {
      assert.equal(document.activeElement?.getAttribute("aria-label"), "搜索文件");
    }
  });
}

test("万条目录末页发生页首等量替换，重读只涉及相邻三页，反向翻页不重复", async () => {
  const { readAssetWindow } = await import("./shared-asset-directory");
  const original = Array.from({ length: 10_000 }, (_, i) => String(i));
  const offsets: number[] = [];
  let ids = original;
  const read = async (offset: number) => {
    offsets.push(offset);
    return directoryPage(ids, offset, ids === original ? "a" : "b");
  };
  let page = (await readAssetWindow(null, "refresh", "exact", read))!;
  for (let end = 100; end <= 9950; end += 50) {
    page = (await readAssetWindow(page, "next", "exact", read))!;
    assert.deepEqual(page.items.map(item => item.id), original.slice(Math.max(0, end - 150), end));
  }
  assert.deepEqual(offsets.splice(0), Array.from({ length: 199 }, (_, i) => i * 50));
  const last = (await readAssetWindow(page, "next", "exact", read))!;
  assert.deepEqual(offsets.splice(0), [9950]);
  assert.equal(last.offset, 9850);
  ids = ["新", ...original.slice(1)];
  page = (await readAssetWindow(page, "next", "exact", read))!;
  assert.deepEqual(offsets.splice(0), [9950, 9850, 9900, 9950]);
  assert.equal(page.result_revision, "b".repeat(64));
  assert.deepEqual(page.items.map(item => item.id), ids.slice(9850));
  page = (await readAssetWindow(page, "refresh", "exact", read))!;
  assert.deepEqual(offsets.splice(0), [9850, 9900, 9950]);
  for (let start = 9800; start >= 0; start -= 50) {
    page = (await readAssetWindow(page, "previous", "exact", read))!;
    assert.deepEqual(offsets.splice(0), [start]);
    assert.deepEqual(page.items.map(item => item.id), ids.slice(start, start + 150));
  }
});

test("首批重读之前还有一次更新，以重读首个返回页为准，后续页必须一致", async () => {
  const { readAssetWindow } = await import("./shared-asset-directory");
  const ids = Array.from({ length: 99 }, (_, i) => String(i));
  const first = directoryPage(ids, 0, "a");
  const changed = ["二", "一", ...ids];
  const offsets: number[] = [];
  const page = (await readAssetWindow(first, "next", "exact", async offset => {
    offsets.push(offset);
    return offsets.length === 1 ? directoryPage(changed.slice(1), offset, "b") : directoryPage(changed, offset, "c");
  }))!;
  assert.deepEqual(offsets, [50, 0, 50]);
  assert.equal(page.result_revision, "c".repeat(64));
  assert.deepEqual(page.items.map(item => item.id), changed.slice(0, 100));
});

test("重读后原首尾版本均不在新范围，显示实际行号，从该范围开头继续", async t => {
  const { root, click, document } = await setup(t);
  const before = Array.from({ length: 240 }, (_, i) => "旧" + i);
  const after = Array.from({ length: 240 }, (_, i) => "新" + i);
  const offsets: number[] = [];
  t.mock.method(api, "findingSharedAssets", async (_: string, { offset = 0 }) => {
    offsets.push(offset);
    return offsets.length <= 4 ? directoryPage(before, offset, "a") : directoryPage(after, offset, "b");
  });
  await showCatalog(root);
  for (let i = 0; i < 4; i++) await click("加载更多");
  assert.deepEqual(offsets, [0, 50, 100, 150, 200, 100, 150, 200]);
  assert.match(document.querySelector("[role=status]")?.textContent ?? "", /目录已变化.*第 101–240 个文件/);
  assert.deepEqual([...document.querySelectorAll("[data-asset-row]")].map(e => e.getAttribute("data-asset-row")), after.slice(100));
  assert.equal(document.activeElement?.getAttribute("data-asset-id"), "新100");
  await click("查看前 50 个");
  assert.doesNotMatch(document.body.textContent!, /目录已变化/);
  assert.equal(document.activeElement?.getAttribute("data-asset-id"), "新99");
});

test("深页读到第二次变动、残页、取消或范围消失，不发布混合清单", async () => {
  const { readAssetWindow } = await import("./shared-asset-directory");
  const ids = Array.from({ length: 262 }, (_, i) => String(i));
  const current = { ...directoryPage(ids, 100, "a"), items: directoryPage(ids, 100, "a").items
    .concat(directoryPage(ids, 150, "a").items, directoryPage(ids, 200, "a").items) };
  const offsets: number[] = [];
  await assert.rejects(readAssetWindow(current, "next", "exact", async offset => {
    offsets.push(offset);
    return directoryPage(ids.slice(1), offset, offsets.length > 2 ? "c" : "b");
  }), /仍在变化/);
  assert.deepEqual(offsets.splice(0), [250, 150, 200]);
  assert.equal(current.items.length, 150);
  await assert.rejects(readAssetWindow(current, "next", "exact", async offset =>
    ({ ...directoryPage(ids, offset, "a"), items: [] })), /完整的一页/);
  assert.equal(await readAssetWindow(current, "previous", "exact", async () => undefined), undefined);
  for (const remaining of [53, 0]) {
    const result = (await readAssetWindow(current, "next", "exact", async offset => {
      offsets.push(offset);
      return directoryPage(ids.slice(0, remaining), offset, "b");
    }))!;
    assert.deepEqual(offsets.splice(0), [250, remaining ? 50 : 0]);
    assert.deepEqual(result.items.map(item => item.id), ids.slice(50, remaining));
  }
});

test("深页按原方向重试、向前查看与回到开头都接续焦点，撤权清空所有页", async t => {
  const { root, click, document, button } = await setup(t);
  const ids = Array.from({ length: 240 }, (_, i) => String(i));
  const offsets: number[] = [];
  let failure: AssetReadError | undefined;
  t.mock.method(api, "findingSharedAssets", async (_: string, { offset = 0 }) => {
    offsets.push(offset);
    if (failure) throw failure;
    return directoryPage(ids, offset, "a");
  });
  await showCatalog(root);
  for (let i = 0; i < 4; i++) await click("加载更多");
  const active = () => document.activeElement?.getAttribute("data-asset-id");
  assert.match(document.body.textContent!, /第 101–240 个，共 240 个文件/);
  assert.equal(document.querySelectorAll("[data-asset-row]").length, 140);
  assert.equal(active(), "200");
  assert.ok(!button("加载更多"));
  failure = new AssetReadError("目录暂时无法加载。", "retry");
  await click("查看前 50 个");
  assert.equal(document.activeElement, button("重试"));
  assert.equal(document.querySelectorAll("[data-asset-row]").length, 140);
  failure = undefined;
  await click("重试");
  assert.equal(active(), "99");
  assert.match(document.body.textContent!, /第 51–200 个，共 240 个文件/);
  await click("加载更多");
  assert.equal(active(), "200");
  await click("回到开头");
  assert.equal(active(), "0");
  assert.equal(document.querySelectorAll("[data-asset-row]").length, 50);
  assert.deepEqual(offsets, [0, 50, 100, 150, 200, 50, 50, 200, 0]);
  for (let i = 0; i < 3; i++) await click("加载更多");
  failure = new AssetReadError("当前目录无权查看。");
  await click("查看前 50 个");
  assert.doesNotMatch(document.body.textContent!, /展册|个文件|加载更多|查看前|回到开头/);
  assert.equal(document.activeElement?.getAttribute("role"), "alert");
});

test("重读时目录再次变动，保留原列表供重试，不拼接新旧结果", async t => {
  const { root, click, document, button } = await setup(t);
  const original = Array.from({ length: 60 }, (_, i) => String(i));
  const offsets: number[] = [];
  t.mock.method(api, "findingSharedAssets", async (_: string, { offset = 0 }) => {
    offsets.push(offset);
    const revision = offsets.length === 1 ? "a" : offsets.length <= 3 ? "b" : "c";
    return directoryPage([revision, ...original], offset, revision);
  });
  await showCatalog(root);
  await click("加载更多");
  assert.deepEqual(offsets, [0, 50, 0, 50]);
  assert.match(document.body.textContent!, /目录仍在变化/);
  assert.ok(button("预览 展册/a.txt") && !button("预览 展册/b.txt"));
  assert.equal(document.querySelectorAll("[data-asset-row]").length, 50);
  assert.equal(document.activeElement, button("重试"));
  await click("重试");
  assert.ok(button("预览 展册/c.txt") && !button("预览 展册/a.txt"));
  assert.match(document.body.textContent!, /共 61 个文件/);
  assert.ok(!button("重试") && !button("加载更多"));
});

test("翻页重读不抢回已移出的焦点，确认失权时清除旧结果", async t => {
  const { root, document, button } = await setup(t);
  const ids = Array.from({ length: 70 }, (_, i) => String(i));
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  const offsets: number[] = [];
  t.mock.method(api, "findingSharedAssets", async (_: string, { offset = 0 }) => {
    offsets.push(offset);
    if (offsets.length === 1) return directoryPage(ids, 0, "a");
    if (offsets.length === 2) return directoryPage(ids.slice(1), offset, "b");
    await delayed;
    throw new AssetReadError("当前目录无权查看。");
  });
  await showCatalog(root);
  const more = button("加载更多")!;
  await act(async () => { more.focus(); more.click(); });
  const elsewhere = document.body.appendChild(document.createElement("button"));
  elsewhere.focus();
  await act(async () => finish());
  assert.deepEqual(offsets, [0, 50, 0]);
  assert.equal(document.activeElement, elsewhere);
  assert.match(document.body.textContent!, /当前目录无权查看/);
  assert.doesNotMatch(document.body.textContent!, /展册|个文件|加载更多/);
});

test("文件总数与已加载数区分，末页正好装满时不再请求空页", async t => {
  const { root, click, button, document } = await setup(t);
  const page = t.mock.method(api, "findingSharedAssets", async (_: string, { offset = 0, limit = 50 }) => ({
    offset, limit, result_revision: "a".repeat(64), counts: { exact: 100, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    items: Array.from({ length: limit }, (_, i) => ({ ...asAsset(preview(1)), id: String(offset + i) })),
  }));
  await showCatalog(root);
  assert.match(document.body.textContent!, /已加载 50 \/ 100 个文件/);
  await click("加载更多");
  assert.match(document.body.textContent!, /共 100 个文件/);
  assert.equal(button("加载更多"), undefined);
  assert.equal(page.mock.callCount(), 2);
  assert.equal(document.activeElement?.getAttribute("data-asset-id"), "50");
});

test("翻页暂不可用保留上次结果，确认撤权后不再显示名称和数量", async t => {
  const { root, click, document } = await setup(t);
  let requests = 0;
  t.mock.method(api, "findingSharedAssets", async () => {
    requests++;
    if (requests === 1) return {
      items: Array.from({ length: 50 }, (_, i) => ({ ...asAsset(preview(1)), id: String(i) })),
      offset: 0, limit: 50, result_revision: "a".repeat(64), counts: { exact: 51, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    };
    if (requests === 2) throw new AssetReadError("稍后重试。", "retry");
    throw new AssetReadError("没有权限。");
  });
  await showCatalog(root);
  await click("加载更多");
  assert.match(document.body.textContent!, /上次加载/);
  assert.equal(document.activeElement?.textContent, "重试");
  assert.match(document.body.textContent!, /订单.txt/);
  await click("重试");
  assert.match(document.body.textContent!, /没有权限/);
  assert.doesNotMatch(document.body.textContent!, /个文件|订单.txt|暂时没有共享文件/);
});

async function writableDirectory(t: TestContext, total: number, beforePage: (offset: number) => Promise<number>) {
  const ui = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const file = (index: number, revision = 1) => ({
    ...asAsset(preview(1, revision > 1 ? ["web"] : [], revision)), id: String(index), logical_key: `文件${index}.txt`,
  });
  const offsets: number[] = [];
  t.mock.method(api, "platformSharedAssets", async ({ offset = 0, limit = 50 }) => {
    offsets.push(offset);
    const count = await beforePage(offset);
    return { offset, limit, result_revision: String(count).padStart(64, "0"), counts: { exact: count, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
      items: Array.from({ length: Math.min(count - offset, limit) }, (_, i) => file(i + offset)) };
  });
  t.mock.method(api, "sharedAssetDetails", async () => file(total - 1));
  const save = t.mock.method(api, "correctSharedAsset", async () => file(total - 1, 2));
  await act(async () => ui.root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId={null} /></AuthProvider></MemoryRouter>));
  for (let offset = 50; offset < total; offset += 50) await ui.click("加载更多");
  await ui.click(`编辑 文件${total - 1}.txt`);
  await ui.click("取消操作");
  await ui.click("更正分类");
  await ui.click("Web");
  await ui.click("保存分类");
  await ui.click("关闭抽屉");
  return { ...ui, offsets, save };
}

for (const move of [false, true]) {
  test(`关闭抽屉后刷新才移走原行，${move ? "不抢回已移动的焦点" : "把焦点留在本目录"}`, async t => {
    let complete!: (total: number) => void;
    const refresh = new Promise<number>(resolve => { complete = resolve; });
    let initial = true;
    const { document, button, save } = await writableDirectory(t, 2, async () => {
      if (!initial) return refresh;
      initial = false;
      return 2;
    });
    assert.equal(document.activeElement, button("编辑 文件1.txt"));
    const other = button("预览 文件0.txt")!;
    if (move) other.focus();
    await act(async () => complete(1));
    assert.equal(button("编辑 文件1.txt"), undefined);
    assert.equal(save.mock.callCount(), 1);
    if (move) assert.equal(document.activeElement, other);
    else assert.ok(document.activeElement?.closest(".asset-directory"), "刷新移走原行后焦点应留在目录");
  });
}

test("第五页保存后的刷新只重读当前三页，暂时失败不丢旧行，也不重复提交", async t => {
  let reads = 0;
  const { document, offsets, save, click, button } = await writableDirectory(t, 240, async () => {
    if (++reads === 7) throw new AssetReadError("目录暂时无法加载。", "retry");
    return 240;
  });
  assert.deepEqual(offsets, [0, 50, 100, 150, 200, 100, 150]);
  assert.ok(button("编辑 文件239.txt") && !button("编辑 文件99.txt"));
  await click("重试");
  assert.deepEqual(offsets.slice(7), [100, 150, 200]);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(document.activeElement?.getAttribute("data-asset-id"), "239");
  assert.equal(document.querySelectorAll("[data-asset-row]").length, 140);
});

test("保存后重读多页遇到目录变化，自动从第一页重查且只保存一次", async t => {
  let reads = 0;
  const { offsets, save, document } = await writableDirectory(t, 101, async () => ++reads <= 4 ? 101 : 100);
  assert.deepEqual(offsets, [0, 50, 100, 0, 50, 0, 50]);
  assert.equal(save.mock.callCount(), 1);
  assert.match(document.body.textContent!, /共 100 个文件/);
  assert.ok(document.activeElement?.closest(".asset-directory"));
});

test("更正后刷新第三页暂时失败，保留原范围，重试三页读取且只写一次", async t => {
  let last = 0;
  const { button, click, save, document, offsets } = await writableDirectory(t, 101, async offset => {
    if (offset === 100 && ++last === 2) throw new AssetReadError("连接中断。", "retry");
    return 101;
  });
  assert.match(document.body.textContent!, /上次加载/);
  assert.ok(button("编辑 文件100.txt"));
  assert.equal(button("重试")?.closest("[data-asset-row]")?.getAttribute("data-asset-row"), "100");
  await click("重试");
  assert.deepEqual(offsets, [0, 50, 100, 0, 50, 100, 0, 50, 100]);
  assert.equal(save.mock.callCount(), 1);
  assert.ok(button("编辑 文件100.txt"));
  assert.equal(document.activeElement?.getAttribute("data-asset-id"), "100");
  assert.doesNotMatch(document.body.textContent!, /上次加载/);
});

test("抽屉关闭后才确认失权，清空列表并将原行的焦点交给拒绝提示", async t => {
  let deny!: () => void;
  const refresh = new Promise<number>((_, reject) => { deny = () => reject(new AssetReadError("目录已不可见。")); });
  let initial = true;
  const { document, button } = await writableDirectory(t, 2, async () => {
    if (!initial) return refresh;
    initial = false;
    return 2;
  });
  assert.equal(document.activeElement, button("编辑 文件1.txt"));
  await act(async () => deny());
  assert.doesNotMatch(document.body.textContent!, /文件1.txt|文件0.txt|共 2 个文件/);
  assert.equal(document.activeElement?.getAttribute("role"), "alert");
  assert.equal(document.activeElement?.textContent, "目录已不可见。");
});

test("确定值和建议分开计数，加载中不展示假零，重复选择不发送请求", async t => {
  const { root, button, click } = await setup(t);
  const { AssetDirectoryFilters } = await import("./components/AssetDirectoryFilters");
  const change = t.mock.fn();
  const filters = (loaded: boolean) => <AssetDirectoryFilters value={{ domains: ["mobile"] }}
    counts={loaded ? { exact: 0, suggested: 2, pending: 0, domains: {}, kinds: {}, platforms: {} } : null} result="" onChange={change} />;
  await act(async () => root.render(filters(false)));
  assert.ok(button("精确匹配") && button("建议匹配"));
  await act(async () => root.render(filters(true)));
  await click("精确匹配 0");
  assert.equal(change.mock.callCount(), 0);
  await click("建议匹配 2");
  assert.deepEqual(change.mock.calls[0]!.arguments, [{ domains: ["mobile"], match: "suggested" }]);
});

test("撤回选择后不移除他人的更正，核对新版后仍能按修订撤销", async (t) => {
  const { root, click, button, document } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const initial = preview(1);
  const latest = preview(2, ["web"], 2);
  const written: SharedAssetCorrection[] = [];
  t.mock.method(api, "sharedAssetDetails", async () => asAsset(latest)).mock.mockImplementationOnce(async () => asAsset(initial));
  t.mock.method(api, "correctSharedAsset", async (_: string, input: SharedAssetCorrection) => {
    written.push(input);
    if (written.length === 1) throw new AssetWriteError(409, { error: "asset_version_conflict", current_version: 2 });
    return asAsset(written.length === 2 ? preview(2, ["web", "mobile"], 3) : preview(2, ["web"], 4));
  });
  function Drawer() {
    const [asset, setAsset] = useState<SharedAsset>(asAsset(initial));
    return <SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asset} writable onUpdated={setAsset}
      onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} />;
  }
  await act(async () => root.render(<Drawer />));
  await click("更正分类");
  await click("Web");
  await click("Web");
  await click("移动端");
  await click("保存分类");
  assert.equal(document.activeElement?.getAttribute("role"), "alert");
  assert.ok(button("保存分类")?.disabled);
  await click("查看最新内容");
  assert.equal(written.length, 1);
  assert.equal(button("Web")?.getAttribute("aria-pressed"), "true");
  assert.equal(button("移动端")?.getAttribute("aria-pressed"), "true");
  await click("保存分类");
  assert.equal(written[1].version_id, latest.version_id);
  assert.equal(written[1].expected_classification_revision, 2);
  assert.deepEqual(written[1].classification_changes, { domains: { add: ["web", "mobile"], remove: [] } });
  await click("撤销更正");
  assert.equal(written[2].expected_classification_revision, 3);
  assert.deepEqual(written[2].classification_changes, { domains: { add: ["web"], remove: [] } });
});

test("恢复自动判断只清除当时的人工值，并发更正保留", async (t) => {
  const { root, click, button } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const initial = preview(1, ["web"], 2);
  t.mock.method(api, "sharedAssetDetails", async () => asAsset(preview(1, ["web", "iot"], 3)))
    .mock.mockImplementationOnce(async () => asAsset(initial));
  t.mock.method(api, "correctSharedAsset", async () => { throw new AssetWriteError(409, { error: "asset_classification_conflict" }); });
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asAsset(initial)} writable
    onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} onUpdated={() => {}} />));
  await click("更正分类"); await click("领域恢复自动判断"); await click("保存分类"); await click("查看最新内容");
  assert.equal(button("Web")?.getAttribute("aria-pressed"), "false");
  assert.equal(button("IoT")?.getAttribute("aria-pressed"), "true");
});

test("详情区分依据不一致和依据不足，仍展示已有人工更正且不读取正文", async t => {
  const { root, document } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const asset = asAsset(preview(1, ["web", "mobile"]));
  asset.classification.observations = { ...asset.classification.observations, format: "json", evidence: "conflict" };
  t.mock.method(api, "sharedAssetDetails", async () => asset);
  const previewRead = t.mock.method(api, "previewSharedAsset", async () => assert.fail("无需读取正文"));
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asset} writable={false}
    onUpdated={() => {}} onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} />));
  const reasons = [...document.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent === "判断依据");
  assert.match(reasons?.textContent ?? "", /JSON · .*依据不一致/);
  assert.match(document.body.textContent!, /含人工更正/);
  assert.doesNotMatch(document.body.textContent!, /没有足够的分类依据|采纳.*建议/);
  assert.equal(previewRead.mock.callCount(), 0);
});

test("建议未被自动选中，采纳、恢复和排除分别提交；文件移出结果时回到本目录搜索框", async (t) => {
  const { root, click, button, document } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const initial = preview(1);
  initial.classification.observations = {
    ...initial.classification.observations, format: "yaml", evidence: "openapi", kinds: ["api"],
  };
  initial.classification.suggestions.kinds = ["api"];
  t.mock.method(api, "sharedAssetDetails", async () => asAsset(initial));
  const written: SharedAssetCorrection[] = [];
  t.mock.method(api, "correctSharedAsset", async (_: string, input: SharedAssetCorrection) => {
    written.push(input);
    const next = preview(1, [], 1 + written.length);
    const kinds = input.classification_changes.kinds;
    next.classification.observations = initial.classification.observations;
    if (kinds) {
      next.classification.corrections.kinds = kinds;
      next.classification.kinds = kinds.add;
    } else next.classification.suggestions.kinds = ["api"];
    return asAsset(next);
  });
  function Directory() {
    const [open, setOpen] = useState(false);
    const [listed, setListed] = useState(true);
    return <section className="asset-directory">
      <div className="asset-search"><input aria-label="搜索文件" /></div>
      {listed && <button onClick={() => setOpen(true)}>查看文件</button>}
      {open && <SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asAsset(initial)} writable onUpdated={() => setListed(false)}
        onRefresh={() => {}} onClose={() => setOpen(false)} onDelete={unexpectedDelete} />}
    </section>;
  }
  await act(async () => root.render(<Directory />));
  await click("查看文件");
  assert.match(document.body.textContent!, /YAML · 符合接口定义.*无法据此确定产品领域/);
  await click("更正分类");
  assert.equal(button("接口定义")?.getAttribute("aria-pressed"), "false");
  await click("采纳接口定义建议");
  const suggestion = document.activeElement;
  assert.equal(suggestion?.textContent, "建议 · 接口定义已选");
  assert.equal(button("接口定义")?.getAttribute("aria-pressed"), "true");
  await click("资料类型恢复自动判断");
  assert.equal(document.activeElement, button("接口定义")?.closest("fieldset"));
  await click("排除接口定义建议");
  assert.equal(document.activeElement, suggestion);
  assert.equal(suggestion?.textContent, "建议 · 接口定义已排除");
  await click("资料类型恢复自动判断");
  await click("采纳接口定义建议");
  await click("保存分类");
  await click("更正分类"); await click("资料类型恢复自动判断"); await click("保存分类");
  await click("更正分类"); await click("排除接口定义建议"); await click("保存分类");
  assert.deepEqual(written.map((entry) => entry.classification_changes), [
    { kinds: { add: ["api"], remove: [] } }, { kinds: null }, { kinds: { add: [], remove: ["api"] } },
  ]);
  assert.deepEqual(written.map((entry) => entry.expected_classification_revision), [1, 2, 3]);
  await click("关闭抽屉");
  assert.equal(document.activeElement?.getAttribute("aria-label"), "搜索文件");
});

test("中文输入法、Esc 和遮罩不清空草稿，明确取消后才能离开编辑，查看者不能修改", async (t) => {
  const { root, click, button, document, dom } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const file = preview(1);
  t.mock.method(api, "sharedAssetDetails", async () => asAsset(file));
  t.mock.method(api, "previewSharedAsset", async () => file);
  const view = (writable: boolean) => <SharedAssetDetailDrawer onDownload={unexpectedDownload} key={String(writable)} asset={asAsset(file)}
    writable={writable} onClose={() => {}} onRefresh={() => {}} onUpdated={() => {}} onDelete={unexpectedDelete} />;
  await act(async () => root.render(view(true)));
  await click("编辑");
  await click("编辑正文");
  const area = document.querySelector("textarea")!;
  const input = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    input.call(area, "正在填写的正文");
    area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  for (const isComposing of [true, false]) {
    await act(async () => {
      area.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", isComposing, bubbles: true }));
    });
    assert.equal(document.querySelector("textarea")?.value, "正在填写的正文");
    if (isComposing) assert.doesNotMatch(document.body.textContent!, /修改仍保留/);
  }
  await act(async () => document.querySelector<HTMLElement>(".theme-overlay")!.click());
  assert.equal(document.querySelector("textarea")?.value, "正在填写的正文");
  await click("取消");
  await click("编辑");
  assert.equal(document.querySelector("textarea")?.value, "说明");
  await act(async () => root.render(view(false)));
  for (const name of ["更正分类", "编辑", "上传新版本", "删除"]) assert.equal(button(name), undefined);
  assert.ok(button("下载"));
});

test("更新响应丢失时原地核对，保留正文，服务端已保存则无需重发", async (t) => {
  const { root, click, button, dom, document } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const file = preview(1);
  const latest = { ...preview(2), content: "补充说明" };
  const read = t.mock.method(api, "previewSharedAsset", async (row: SharedAsset) => row.version === 1 ? file : latest);
  const check = t.mock.method(api, "sharedAssetDetails", async () => asAsset(latest));
  check.mock.mockImplementationOnce(async () => asAsset(file));
  const write = t.mock.method(api, "updateSharedAsset", async () => { throw new TypeError("连接中断"); });
  const refresh = t.mock.fn();
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asAsset(file)} writable initialEditing
    onRefresh={refresh} onClose={() => {}} onDelete={unexpectedDelete} onUpdated={() => assert.fail("未收到写入回执")} />));
  assert.equal(read.mock.callCount(), 0);
  await click("编辑正文");
  const area = document.querySelector("textarea")!;
  assert.equal(document.activeElement, area);
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(area, latest.content);
    area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await click("保存修改");
  assert.equal(area.value, latest.content);
  assert.match(document.body.textContent!, /保存结果尚未确认/);
  assert.ok(button("保存修改")?.disabled);
  await click("查看最新内容");
  assert.equal(area.value, latest.content);
  assert.match(document.body.textContent!, /当前为第 2 版.*无需再次保存/);
  assert.ok(button("保存修改")?.disabled);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(check.mock.callCount(), 2);
  assert.equal(write.mock.callCount(), 1);
});

test("文件更新遇到网关超时仍可核对同一份已选文件，不自动重发", async (t) => {
  const { root, click, button, dom, document } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const file = preview(1);
  const selected = new dom.window.File(["文件内容"], "指南.bin");
  t.mock.method(api, "sharedAssetDetails", async () => asAsset(file));
  const write = t.mock.method(api, "uploadSharedAssetVersion", async () => { throw new AssetWriteError(504, null); });
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asAsset(file)} writable
    onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} onUpdated={() => assert.fail("写入结果未知")} />));
  await click("上传新版本");
  const picker = document.querySelector<HTMLInputElement>("input[type=file]")!;
  await act(async () => {
    Object.defineProperty(picker, "files", { value: [selected] });
    picker.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await click("提交新版本");
  assert.ok(button("提交新版本")?.disabled);
  await click("查看最新内容");
  assert.equal(document.querySelector<HTMLInputElement>("input[type=file]")?.files?.[0], selected);
  assert.equal(button("提交新版本")?.disabled, false);
  assert.equal(write.mock.callCount(), 1);
  await click("取消");
  assert.equal(write.mock.callCount(), 1);
});

test("预览直接读正文，点文件名先查分类。加载详情时操作留位但不可点击", async t => {
  const { root, document, click, button } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const file = asAsset(preview(1));
  let finish!: () => void;
  const details = t.mock.method(api, "sharedAssetDetails", async () => file);
  details.mock.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return file;
  });
  const body = t.mock.method(api, "previewSharedAsset", async () => preview(1));
  let pending: AbortSignal | undefined;
  let complete!: () => void;
  body.mock.mockImplementationOnce(async (_file: SharedAsset, signal?: AbortSignal) => {
    pending = signal;
    await new Promise<void>(resolve => { complete = resolve; });
    return preview(1);
  });
  const render = (direct: boolean) => <SharedAssetDetailDrawer onDownload={unexpectedDownload} key={String(direct)} asset={file} writable initialPreview={direct}
    onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} onUpdated={() => {}} />;
  await act(async () => root.render(render(true)));
  const download = button("下载");
  assert.ok(download?.disabled);
  assert.equal(body.mock.callCount(), 0);
  await act(async () => finish());
  assert.ok(download.isConnected && !download.disabled);
  const dialog = () => document.querySelector('[role="dialog"]')!.textContent!;
  assert.doesNotMatch(dialog(), /文件分类/);
  await click("取消预览");
  assert.ok(pending?.aborted);
  await act(async () => complete());
  assert.doesNotMatch(dialog(), /完整文本预览/);
  assert.match(dialog(), /文件分类/);
  await click("预览正文");
  assert.match(dialog(), /完整文本预览.*文件分类/);
  await act(async () => root.render(render(false)));
  assert.match(dialog(), /文件分类.*预览正文/);
  assert.equal(body.mock.callCount(), 2);
  await click("预览正文");
  assert.match(dialog(), /文件分类.*完整文本预览/);
  assert.equal(body.mock.callCount(), 3);
});

test("文件详情不取原件，预览繁忙时仍能编辑摘要、更正分类和上传新版", async (t) => {
  const { root, click, button, document } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const asset = asAsset(preview(2));
  asset.origin = "agent";
  t.mock.method(api, "sharedAssetDetails", async () => asset);
  const read = t.mock.method(api, "previewSharedAsset", async () => {
    throw new AssetReadError("文件读取繁忙", "retry");
  });
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asset} writable
    onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} onUpdated={() => {}} />));
  assert.equal(read.mock.callCount(), 0);
  assert.match(document.body.textContent!, /成员上传/);
  assert.doesNotMatch(document.body.textContent!, /作业发布/);
  await click("预览正文");
  assert.match(document.body.textContent!, /文件读取繁忙/);
  assert.equal(document.activeElement?.getAttribute("role"), "alert");
  await click("更正分类");
  assert.ok(button("Web"));
  await click("取消");
  await click("编辑");
  assert.ok(document.querySelector('input[placeholder^="简述文件"]'));
  await click("取消");
  await click("上传新版本");
  assert.ok(document.querySelector('input[type=file]'));
  assert.equal(read.mock.callCount(), 1);
});

test("预览发现说明已更新时，重查当前版并保留正在编辑的摘要", async (t) => {
  const { root, click, document, dom } = await setup(t);
  const { SharedAssetDetailDrawer } = await import("./components/SharedAssetDetailDrawer");
  const first = preview(1);
  const latest = { ...first, labels_json: { summary: "他人修改" }, metadata_etag: "changed" };
  const details = t.mock.method(api, "sharedAssetDetails", async () => asAsset(latest));
  details.mock.mockImplementationOnce(async () => asAsset(first));
  const read = t.mock.method(globalThis, "fetch", async () => Response.json(latest));
  await act(async () => root.render(<SharedAssetDetailDrawer onDownload={unexpectedDownload} asset={asAsset(first)} writable initialEditing
    onRefresh={() => {}} onClose={() => {}} onDelete={unexpectedDelete} onUpdated={() => assert.fail("不应自动写入")} />));
  const field = document.querySelector<HTMLInputElement>('input[placeholder^="简述文件"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(field, "未保存的草稿");
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await click("编辑正文");
  assert.match(document.body.textContent!, /说明已更新/);
  assert.equal(document.querySelector("textarea"), null);
  await click("刷新并读取正文");
  assert.equal(details.mock.callCount(), 2);
  assert.equal(read.mock.callCount(), 2);
  assert.equal(field.value, "未保存的草稿");
  assert.match(document.body.textContent!, /当前摘要为他人修改/);
  assert.equal(document.querySelector("textarea")?.value, first.content);
});

test("目录响应缺少有效的结果修订时，拒绝拼接无法核对的文件", async t => {
  await setup(t);
  for (const value of [undefined, "a", "g".repeat(64), 1]) {
    const mock = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ...directoryPage(["一"], 0, "a"), result_revision: value }));
    await assert.rejects(api.projectSharedAssets("project"), error =>
      error instanceof AssetReadError && !error.action && error.message.includes("目录版本"));
    mock.mock.restore();
  }
});

test("目录仅在暂时失败时允许重试，失权、目录消失或条件被拒时不保留旧结果", async t => {
  await setup(t);
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  for (status of [400, 401, 403, 404, 410, 408, 429, 503]) {
    await assert.rejects(api.projectSharedAssets("project"), error =>
      error instanceof AssetReadError && error.action === ([408, 429, 503].includes(status) ? "retry" : undefined));
  }
});

test("目录参数重复传入，中文路径只编码一次，原始文件更新不改路径", async (t) => {
  await setup(t);
  const seen: { url: string; headers: Headers; body: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    seen.push({ url: input, headers: new Headers(init.headers), body: init.body });
    if (init.method === "POST" && !String(input).endsWith("/versions")) return Response.json({ error: "immutable_asset_key_exists", asset_id: "file",
      current_version: 2, metadata_etag: "etag" }, { status: 409 });
    return Response.json(init.method === "POST" ? {} : directoryPage([], 0, "a"));
  });
  await api.projectSharedAssets("project", { domains: ["web", "iot"], kinds: ["document"], query: "说明", match: "suggested" });
  const params = new URL(seen[0].url, "http://127.0.0.1").searchParams;
  assert.deepEqual(params.getAll("domains"), ["web", "iot"]);
  assert.equal(params.get("query"), "说明");
  assert.equal(params.get("match"), "suggested");
  const uploaded = new File(["说明"], "中文 100%.txt");
  await assert.rejects(api.uploadProjectSharedAsset("project", uploaded, uploaded.name), (e) =>
    e instanceof AssetWriteError && e.existing?.version === 2 && e.existing?.metadata_etag === "etag");
  assert.equal(decodeURIComponent(seen[1].headers.get("x-asset-key")!), uploaded.name);
  assert.equal(seen[1].headers.get("x-asset-key-encoding"), "percent");
  await api.uploadSharedAssetVersion({ id: "file", version: 2, metadata_etag: "etag" }, uploaded);
  assert.equal(seen[2].url, "/api/shared-assets/file/versions");
  assert.equal(seen[2].headers.get("x-asset-key"), null);
  assert.equal(seen[2].headers.get("x-expected-version"), "2");
  assert.equal(seen[2].headers.get("x-expected-metadata-etag"), null);
  assert.equal(seen[2].body, uploaded);
});

test("稳定翻页复用保留行后，从旧行打开详情以最新读取的摘要与分类修订为准且不把旧行元数据当作最新状态保存", async (t) => {
  const { root, click, dom, document } = await setup(t);
  const makeRow = (index: number): SavedAsset => {
    const base = asAsset(preview(1));
    return {
      ...base, id: `id-${index}`, version_id: `ver-${index}`, logical_key: `项-${index}.txt`,
      metadata_etag: `etag-${index}`, labels_json: { summary: `旧摘要-${index}` },
    };
  };
  const page0 = Array.from({ length: 50 }, (_, i) => makeRow(i));
  const page1 = [makeRow(50)];
  const rev = "b".repeat(64);
  t.mock.method(api, "projectSharedAssets", async (_projectId: string, query?: { offset?: number }) => {
    const offset = query?.offset ?? 0;
    const items = offset === 0 ? page0 : page1;
    return {
      items, offset, limit: 50, result_revision: rev,
      counts: { exact: 51, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    };
  });
  const latestDetail: SavedAsset = {
    ...page0[0]!,
    metadata_etag: "fresh-etag-from-other-session",
    labels_json: { summary: "他人并发修改后的最新摘要" },
    classification: {
      domains: ["web"], kinds: [], platforms: [],
      suggestions: { domains: [], kinds: [], platforms: [] },
      revision: 3, pending: false, corrected: true, rule_revision: 10,
      observations: { domains: [], kinds: [], platforms: [], format: "text", evidence: "unknown" },
      corrections: { domains: { add: ["web"], remove: [] } },
    },
  };
  const detailsMock = t.mock.method(api, "sharedAssetDetails", async (id: string) => {
    assert.equal(id, "id-0");
    return latestDetail;
  });
  let savedCorrection: SharedAssetCorrection | undefined;
  t.mock.method(api, "correctSharedAsset", async (_id: string, body: SharedAssetCorrection) => {
    savedCorrection = body;
    return {
      ...latestDetail,
      classification: { ...latestDetail.classification, domains: ["mobile", "web"], revision: 4 },
    };
  });
  let savedSummaryEdit: Parameters<typeof api.updateSharedAsset>[1] | undefined;
  t.mock.method(api, "updateSharedAsset", async (_id: string, body: Parameters<typeof api.updateSharedAsset>[1]) => {
    savedSummaryEdit = body;
    return {
      ...latestDetail,
      metadata_etag: "etag-after-summary-edit",
      labels_json: { summary: body.summary ?? undefined },
      classification: { ...latestDetail.classification, domains: ["mobile", "web"], revision: 4 },
    };
  });
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({
    platform_enabled: false,
    revision: 1,
    retention_enabled: false,
    retention_days: null,
    retention_action: "archive" as const,
  }));
  t.mock.method(api, "previewSharedAsset", async (asset: SharedAsset) => ({
    ...preview(asset.version),
    id: asset.id, version_id: asset.version_id, metadata_etag: asset.metadata_etag, logical_key: asset.logical_key,
    content_sha256: asset.content_sha256,
  }));
  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId="project" /></AuthProvider></MemoryRouter>));
  await click("加载更多");
  assert.equal(document.body.textContent!.includes("项-50.txt"), true);
  // 翻页后保留行 id-0 仍来自 page0；点击打开详情必须重读最新元数据与分类修订。
  const firstRowButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("项-0.txt"));
  assert.ok(firstRowButton);
  await act(async () => { firstRowButton.click(); });
  assert.equal(detailsMock.mock.callCount(), 1);
  assert.match(document.body.textContent!, /他人并发修改后的最新摘要/);
  await click("更正分类");
  await click("移动端");
  await click("保存分类");
  assert.ok(savedCorrection, "应使用最新详情的分类修订提交保存");
  assert.equal(savedCorrection.version_id, "ver-0");
  assert.equal(savedCorrection.expected_classification_revision, 3);
  await click("编辑");
  const summaryInput = document.querySelector<HTMLInputElement>("[role=dialog] input")!;
  assert.ok(summaryInput);
  assert.equal(summaryInput.value, "他人并发修改后的最新摘要");
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(summaryInput, "基于最新摘要继续补充");
    summaryInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await click("保存修改");
  assert.ok(savedSummaryEdit, "摘要编辑应携带最新详情的 expected_metadata_etag 提交");
  assert.equal(savedSummaryEdit.expected_version, 1);
  assert.equal(savedSummaryEdit.expected_metadata_etag, "fresh-etag-from-other-session");
  assert.equal(savedSummaryEdit.summary, "基于最新摘要继续补充");
});

test("项目共享文件列表行与详情抽屉均保留「用于任务」入口，抽屉入口使用服务端最新详情版本跳转", async t => {
  const { root, document, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  const staleRow: SavedAsset = {
    ...asAsset(preview(1)),
    id: "asset-b",
    version_id: "ver-1",
    version: 1,
    current_version: 1,
    logical_key: "app/payment.apk",
    content_sha256: "1".repeat(64),
  };
  const freshDetail: SavedAsset = {
    ...staleRow,
    version_id: "ver-2",
    version: 2,
    current_version: 2,
    content_sha256: "2".repeat(64),
  };
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({
    platform_enabled: false,
    revision: 1,
    retention_enabled: false,
    retention_days: null,
    retention_action: "archive" as const,
  }));
  t.mock.method(api, "projectSharedAssets", async () => ({
    items: [staleRow],
    offset: 0,
    limit: 50,
    counts: { exact: 1, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    result_revision: "c".repeat(64),
  }));
  t.mock.method(api, "sharedAssetDetails", async () => freshDetail);

  const navigated: Array<{ pathname: string; search: string; state: unknown }> = [];
  function CaptureTasksRoute() {
    const loc = useLocation();
    navigated.push({ pathname: loc.pathname, search: loc.search, state: loc.state });
    return <div data-tasks-route="1">tasks</div>;
  }

  // 1. 列表行「用于任务」直接跳转到项目任务页并附带该行版本引用
  await act(async () => root.render(
    <MemoryRouter key="row" initialEntries={["/projects/proj-b/assets"]}>
      <AuthProvider>
        <Routes>
          <Route path="/projects/proj-b/assets" element={<SharedAssetsPanel projectId="proj-b" />} />
          <Route path="/projects/proj-b/tasks" element={<CaptureTasksRoute />} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  ));
  await click("用于任务");
  const fromRow = navigated.at(-1);
  assert.ok(fromRow);
  assert.equal(fromRow.pathname, "/projects/proj-b/tasks");
  assert.match(fromRow.search, /asset_version=ver-1/);
  assert.equal((fromRow.state as { sharedAssetInputs: Array<{ version_id: string }> }).sharedAssetInputs[0]?.version_id, "ver-1");

  // 2. 从旧行打开详情抽屉后，抽屉内「用于任务」使用服务端最新详情 v2 版本跳转
  await act(async () => root.render(
    <MemoryRouter key="drawer" initialEntries={["/projects/proj-b/assets"]}>
      <AuthProvider>
        <Routes>
          <Route path="/projects/proj-b/assets" element={<SharedAssetsPanel projectId="proj-b" />} />
          <Route path="/projects/proj-b/tasks" element={<CaptureTasksRoute />} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  ));
  const rowBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("app/payment.apk"));
  assert.ok(rowBtn);
  await act(async () => { rowBtn.click(); });
  const drawerUseBtn = [...document.querySelectorAll("[role=dialog] button")].find((b) => b.textContent?.includes("用于任务")) as HTMLButtonElement | undefined;
  assert.ok(drawerUseBtn && !drawerUseBtn.disabled, "详情抽屉应展示可用的「用于任务」按钮");
  await act(async () => { drawerUseBtn.click(); });
  const fromDrawer = navigated.at(-1);
  assert.ok(fromDrawer && fromDrawer !== fromRow);
  assert.equal(fromDrawer.pathname, "/projects/proj-b/tasks");
  assert.match(fromDrawer.search, /asset_version=ver-2/);
  assert.match(fromDrawer.search, new RegExp(`asset_sha256=${"2".repeat(64)}`));
  assert.equal((fromDrawer.state as { sharedAssetInputs: Array<{ version_id: string }> }).sharedAssetInputs[0]?.version_id, "ver-2");
});

test("#1807 共享资产列表与详情抽屉诚实展示使用观测、受保护原因与显式开启的保留归档预览", async t => {
  const { root, dom, document, button, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  const sweepCalls: Array<{ dry_run?: boolean; limit?: number }> = [];
  let eligible = 0;
  const policyUpdates: unknown[] = [];

  const rowAsset: SavedAsset = {
    ...asAsset(preview(2)),
    id: "asset-usage-1",
    version_id: "ver-usage-2",
    version: 2,
    current_version: 2,
    logical_key: "audit/poc.tar.gz",
    usage: {
      observation_state: "no_recorded_usage",
      candidate_count: 4,
      delivered_count: 0,
      cited_count: 0,
      preview_ok_count: 0,
      download_ok_count: 0,
      access_failed_count: 1,
      last_used_at: null,
      last_accessed_at: null,
    },
    versions_usage: [
      {
        version_id: "ver-usage-2",
        version: 2,
        bytes: 2048,
        created_at: "2026-12-10T00:00:00Z",
        observation_state: "no_recorded_usage",
        candidate_count: 2,
        delivered_count: 0,
        cited_count: 0,
        preview_ok_count: 0,
        download_ok_count: 0,
        access_failed_count: 1,
        last_used_at: null,
        last_accessed_at: null,
      },
      {
        version_id: "ver-usage-1",
        version: 1,
        bytes: 1024,
        created_at: "2026-09-01T00:00:00Z",
        observation_state: "no_recorded_usage",
        candidate_count: 2,
        delivered_count: 0,
        cited_count: 0,
        preview_ok_count: 0,
        download_ok_count: 0,
        access_failed_count: 0,
        last_used_at: null,
        last_accessed_at: null,
      },
    ],
    retention: {
      enabled: false,
      retention_days: null,
      action: "archive",
      eligible: false,
      expires_at: null,
      hold_reasons: ["retention_disabled"],
    },
  };

  let currentPolicy = {
    project_id: "proj-usage",
    platform_enabled: false,
    retention_enabled: true,
    retention_days: 90 as number | null,
    canvas_artifact_retention_days: 7,
    archived_purge_days: 30,
    retention_action: "archive" as const,
    revision: 0,
  };
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({ ...currentPolicy }));
  t.mock.method(api, "updateSharedAssetPolicy", async (_projectId: string, patch: { retention_enabled: boolean; retention_days: number; canvas_artifact_retention_days?: number; archived_purge_days?: number }) => {
    policyUpdates.push(patch);
    currentPolicy = { ...currentPolicy, ...patch, revision: currentPolicy.revision + 1 };
    return { ...currentPolicy };
  });
  t.mock.method(api, "sweepSharedAssetRetention", async (_projectId: string, body: { dry_run?: boolean; limit?: number }) => {
    sweepCalls.push({ ...(body ?? {}) });
    const total = eligible;
    const batch = Math.min(total, body.limit ?? 100);
    const archived = body.dry_run === false ? batch : 0;
    eligible -= archived;
    return {
      project_id: "proj-usage",
      dry_run: body?.dry_run !== false,
      retention_enabled: true,
      retention_days: currentPolicy.retention_days,
      canvas_artifact_retention_days: currentPolicy.canvas_artifact_retention_days,
      archived_purge_days: currentPolicy.archived_purge_days,
      action: "archive" as const,
      scanned: total,
      eligible_count: total,
      archived_count: archived,
      canvas_artifacts_eligible_count: 0,
      canvas_artifacts_purged_count: 0,
      archived_purge_eligible_count: 0,
      archived_purged_count: 0,
      protected_counts: {},
      archived_purge_protected_counts: {},
      candidates: Array.from({ length: batch }, (_, i) => ({
        asset_id: `asset-usage-${i + 1}`,
        logical_key: `file-${i + 1}.txt`,
        current_version: 2,
        latest_version_created_at: "2026-12-10T00:00:00Z",
        expires_at: "2027-03-10T00:00:00Z",
      })),
    };
  });
  t.mock.method(api, "projectSharedAssets", async () => ({
    items: [rowAsset], offset: 0, limit: 50, result_revision: "d".repeat(64),
    counts: { exact: 1, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
  }));
  let detailAsset = rowAsset;
  t.mock.method(api, "sharedAssetDetails", async () => detailAsset);

  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId="proj-usage" /></AuthProvider></MemoryRouter>));
  assert.match(document.body.textContent!, /未观察到交付或引用（候选绑定记录 4）/);
  assert.match(document.body.textContent!, /已开启（活跃 90 天归档 · 归档 30 天清理 · 画布工件 7 天清理）/);
  assert.doesNotMatch(document.body.textContent!, /仅在显式开启后/);
  assert.doesNotMatch(document.body.textContent!, /已被报告引用或存在已交付新版的资产始终受保护/);

  const rowBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("audit/poc.tar.gz"));
  assert.ok(rowBtn);
  await act(async () => { rowBtn.click(); });
  assert.match(document.body.textContent!, /使用记录与保留状态/);
  assert.match(document.body.textContent!, /访问失败或不可预览 1/);
  assert.match(document.body.textContent!, /项目未开启自动归档/);
  assert.match(document.body.textContent!, /按版本查看使用情况（共 2 个版本）/);
  await click("关闭抽屉");

  // 活跃任务的候选目录保留旧版本，补写绑定前后整项资产都受保护。
  for (const count of [0, 1]) {
    detailAsset = {
      ...rowAsset,
      usage: { ...rowAsset.usage!, candidate_count: count },
      versions_usage: rowAsset.versions_usage!.map(ver => ({ ...ver, candidate_count: ver.version === 1 ? count : 0 })),
      retention: { ...rowAsset.retention!, enabled: true, retention_days: 30, hold_reasons: ["active_job_candidate"] },
    };
    await act(async () => { rowBtn.click(); });
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    assert.ok(text.includes(`候选绑定记录 ${count}`), text);
    assert.match(text, /进行中的任务.*此资产的某个版本/);
    if (count === 0) {
      assert.match(text, /候选目录.*没有绑定记录.*不会自动归档/);
    } else {
      assert.doesNotMatch(text, /没有绑定记录|尚未绑定/);
      assert.match(text, /v1 · 未观察到交付或引用（候选绑定记录 1）/);
      assert.match(text, /v2 · 未观察到使用记录/);
    }
    await click("关闭抽屉");
  }

  const retentionCheckbox = [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].find((el) =>
    el.parentElement?.textContent?.includes("启用自动归档与清理"),
  );
  assert.ok(retentionCheckbox);
  assert.equal(retentionCheckbox.checked, true);
  await act(async () => { retentionCheckbox.click(); });
  await click("保存保留策略");
  assert.deepEqual(policyUpdates, [{ retention_enabled: false, retention_days: 90, archived_purge_days: 30, canvas_artifact_retention_days: 7 }]);
  assert.match(document.body.textContent!, /已关闭/);
  await act(async () => { retentionCheckbox.click(); });
  await click("保存保留策略");
  assert.deepEqual(policyUpdates.at(-1), { retention_enabled: true, retention_days: 90, archived_purge_days: 30, canvas_artifact_retention_days: 7 });
  assert.match(document.body.textContent!, /已开启（活跃 90 天归档 · 归档 30 天清理 · 画布工件 7 天清理）/);

  const days = document.querySelector<HTMLInputElement>("input[type=number]")!;
  const enterDays = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(days, value);
    days.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  for (const [value, expected] of [["1e2", 100], ["1", 1], ["3650", 3650], ["100", 100]] as const) {
    await enterDays(value);
    await click("保存保留策略");
    assert.equal(document.activeElement, button("保存保留策略"));
    assert.deepEqual(policyUpdates.at(-1), { retention_enabled: true, retention_days: expected, archived_purge_days: 30, canvas_artifact_retention_days: 7 });
  }
  const savedCount = policyUpdates.length;
  for (const value of ["90.5", "0", "", "3651"]) {
    await enterDays(value);
    const save = button("保存保留策略")!;
    assert.equal(save.disabled, true, `不能保存“${value}”天`);
    await act(async () => { save.click(); });
  }
  assert.equal(policyUpdates.length, savedCount);
  await click("撤销修改");

  eligible = 1;
  for (const edit of [() => enterDays("30"), () => act(async () => { retentionCheckbox.click(); })]) {
    await click("预览归档影响");
    assert.ok(button("本次最多归档 1 项"));
    const calls = sweepCalls.length;
    await edit();
    assert.equal(button("本次最多归档 1 项"), undefined);
    const previewButton = button("预览归档影响")!;
    assert.equal(previewButton.disabled, true);
    await act(async () => { previewButton.click(); });
    assert.equal(sweepCalls.length, calls);
    await click("撤销修改");
    assert.equal(document.activeElement, days);
    assert.equal(days.value, "100");
    assert.equal(retentionCheckbox.checked, true);
    assert.equal(button("本次最多归档 1 项"), undefined);
  }
  assert.equal(policyUpdates.length, savedCount);

  for (const total of [100, 101]) {
    eligible = total;
    await click("预览归档影响");
    assert.deepEqual(sweepCalls.at(-1), { dry_run: true });
    assert.ok(document.body.textContent!.includes(`待归档 ${total} 项`));
    await click("本次最多归档 100 项");
    assert.deepEqual(sweepCalls.at(-1), { dry_run: false, limit: 100 });
    assert.equal(document.activeElement, button("预览归档影响"));
    assert.match(document.body.textContent!, /本次归档 100 项/);
    assert.doesNotMatch(document.body.textContent!, /本次最多归档|待归档/);
    await click("预览归档影响");
    assert.ok(document.body.textContent!.includes(`待归档 ${total - 100} 项`));
    assert.equal(Boolean(button("本次最多归档 1 项")), total === 101);
  }
  // 预览后新增到期资产也不得突破用户看到的上限。
  eligible = 2;
  await click("本次最多归档 1 项");
  assert.deepEqual(sweepCalls.at(-1), { dry_run: false, limit: 1 });
  assert.match(document.body.textContent!, /本次归档 1 项/);
  assert.equal(eligible, 1);

  await click("预览归档影响");
  t.mock.method(api, "sweepSharedAssetRetention", async () => { throw new Error("模拟断线"); });
  await click("本次最多归档 1 项");
  assert.match(document.body.textContent!, /无法确认归档结果，请重新预览/);
  assert.doesNotMatch(document.body.textContent!, /本次最多归档|待归档/);
  assert.equal(document.activeElement, button("预览归档影响"));
});

test("#1806 分类显示词表覆盖全部新增格式与审计证据代码，业务标签筛选与内容分类独立传递", async t => {
  const { assetEvidenceCodes, assetFormats } = await import("@deepsonar/shared-types");
  const { evidenceText, formatNames } = await import("./shared-asset-display");
  for (const format of assetFormats) {
    assert.ok(formatNames[format], `formatNames 缺少 ${format}`);
  }
  for (const evidence of assetEvidenceCodes) {
    const text = evidenceText({ domains: ["web"], kinds: ["dataset"], platforms: ["linux"], format: "json", evidence });
    assert.ok(text && text.length > 0, `evidenceText 缺少 ${evidence}`);
  }

  const { root, document, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  const queries: Array<Record<string, unknown>> = [];
  const sampleRow: SavedAsset = {
    ...asAsset(preview(1)),
    id: "asset-round-2",
    version_id: "ver-round-2",
    logical_key: "audit/round-2/harness.js",
    labels_json: { summary: "V8 复现脚本", round: "2", evidence_kind: "poc", outcome: "confirmed" },
    classification: {
      domains: [], kinds: [], platforms: [],
      suggestions: { domains: [], kinds: ["source"], platforms: [] },
      revision: 1, pending: false, corrected: false, rule_revision: 11,
      observations: { domains: [], kinds: ["source"], platforms: [], format: "text", evidence: "source" },
      corrections: {},
    },
  };
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({
    platform_enabled: false,
    revision: 1,
    retention_enabled: false,
    retention_days: null,
    retention_action: "archive" as const,
  }));
  t.mock.method(api, "projectSharedAssets", async (_projectId: string, query?: Record<string, unknown>) => {
    queries.push({ ...(query ?? {}) });
    return {
      items: [sampleRow], offset: 0, limit: 50, result_revision: "c".repeat(64),
      counts: { exact: 1, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    };
  });
  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId="proj-audit" /></AuthProvider></MemoryRouter>));
  await click("筛选");
  assert.match(document.body.textContent!, /标签 · 轮次/);
  assert.match(document.body.textContent!, /标签 · 用途/);
  const roundTrigger = [...document.querySelectorAll("button")].find((b) =>
    b.closest(".filter-control")?.textContent?.includes("标签 · 轮次"),
  );
  assert.ok(roundTrigger, "展开筛选后应显示轮次业务标签筛选");
  await act(async () => { roundTrigger.click(); });
  const option2 = [...document.querySelectorAll("[role=option]")].find((el) => el.textContent?.trim() === "2") as HTMLElement | undefined;
  assert.ok(option2, "应列出当前资产中的轮次值 2");
  await act(async () => { option2.click(); });
  assert.deepEqual(queries.at(-1)?.labels, { round: "2" });

  // 即使目标轮次值不在当前已加载页中，仍可通过精确标签筛选输入任意值并下发查询
  const valueInput = document.querySelector<HTMLInputElement>('input[aria-label="精确标签值"]');
  assert.ok(valueInput, "展开筛选后应提供跨页精确标签值输入框");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(valueInput, "99");
    valueInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    valueInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await click("应用标签");
  assert.deepEqual(queries.at(-1)?.labels, { round: "99" });

  await click("清空筛选");
  assert.equal(queries.at(-1)?.labels, undefined);
});

test("只读视角展示保留策略摘要且不渲染空白折叠面板或冗余解释", async t => {
  const { root, document } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  t.mock.method(api, "authStatus", async () => ({ auth_required: true, role: "viewer" }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({
    project_id: "proj-viewer",
    platform_enabled: false,
    revision: 0,
    retention_enabled: true,
    retention_days: 90,
    retention_action: "archive" as const,
  }));
  t.mock.method(api, "projectSharedAssets", async () => ({
    items: [], offset: 0, limit: 50, result_revision: "e".repeat(64),
    counts: { exact: 0, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
  }));
  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId="proj-viewer" /></AuthProvider></MemoryRouter>));
  assert.match(document.body.textContent!, /保留与两阶段清理策略 · 已开启（活跃 90 天归档 · 归档 30 天清理 · 画布工件 7 天清理）/);
  assert.equal(document.querySelector("details"), null);
  assert.doesNotMatch(document.body.textContent!, /仅在显式开启后/);
  assert.doesNotMatch(document.body.textContent!, /已被报告引用或存在已交付新版的资产始终受保护/);
});

test("#2014 活跃/归档切换、归档恢复成功与冲突保留、只读视角隐藏恢复按钮", async t => {
  const { root, document, button, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  const queries: Array<Record<string, unknown>> = [];
  let detailsCalls = 0;
  let restoreBehavior: "ok" | "conflict" = "conflict";
  const archivedAsset: SavedAsset = {
    ...asAsset(preview(2)),
    id: "arch-1",
    version_id: "arch-ver-2",
    logical_key: "docs/old-archived.md",
    status: "archived",
    archived_at: "2026-12-01T08:00:00Z",
  };
  let archivedList = [archivedAsset];
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({
    project_id: "proj-arch",
    platform_enabled: false,
    revision: 1,
    retention_enabled: true,
    retention_days: 90,
    canvas_artifact_retention_days: 7,
    archived_purge_days: 30,
    retention_action: "archive" as const,
  }));
  t.mock.method(api, "projectSharedAssets", async (_projectId: string, query?: Record<string, unknown>) => {
    queries.push({ ...(query ?? {}) });
    const items = query?.status === "archived" ? archivedList : [];
    return {
      items, offset: 0, limit: 50, result_revision: "f".repeat(64),
      counts: { exact: items.length, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
    };
  });
  t.mock.method(api, "sharedAssetDetails", async () => {
    detailsCalls += 1;
    return archivedAsset;
  });
  t.mock.method(api, "restoreSharedAsset", async (id: string) => {
    if (restoreBehavior === "conflict") {
      throw new AssetWriteError(409, { error: "asset_restore_key_conflict" });
    }
    archivedList = archivedList.filter((item) => item.id !== id);
    return { ...archivedAsset, status: "active", archived_at: null };
  });

  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId="proj-arch" /></AuthProvider></MemoryRouter>));
  await click("归档");
  assert.equal(queries.at(-1)?.status, "archived");
  assert.match(document.body.textContent!, /docs\/old-archived\.md/);
  assert.match(document.body.textContent!, /归档于/);
  assert.equal(button("预览 docs/old-archived.md"), undefined);
  assert.equal(button("编辑 docs/old-archived.md"), undefined);
  assert.equal(button("下载 docs/old-archived.md"), undefined);
  assert.equal(button("删除 docs/old-archived.md"), undefined);
  assert.equal(button("用于任务"), undefined);
  assert.equal(detailsCalls, 0);

  // 恢复冲突：行保持可见并展示冲突提示
  await click("恢复 docs/old-archived.md");
  assert.match(document.body.textContent!, /活跃目录中已有同名或冲突路径的文件/);
  assert.match(document.body.textContent!, /docs\/old-archived\.md/);

  // 恢复成功：移出归档视图并提示
  restoreBehavior = "ok";
  await click("恢复 docs/old-archived.md");
  assert.match(document.body.textContent!, /已恢复 docs\/old-archived\.md/);
  assert.match(document.body.textContent!, /暂时没有归档文件/);
});

test("#2014 只读视角在归档视图隐藏恢复按钮", async t => {
  const { root, document, button, click } = await setup(t);
  const { AuthProvider } = await import("./auth");
  const { SharedAssetsPanel } = await import("./SharedAssetsPanel");
  const archivedAsset: SavedAsset = {
    ...asAsset(preview(1)),
    id: "arch-ro-1",
    logical_key: "docs/ro-archived.md",
    status: "archived",
    archived_at: "2026-12-01T08:00:00Z",
  };
  t.mock.method(api, "authStatus", async () => ({ auth_required: true, role: "viewer" }));
  t.mock.method(api, "sharedAssetPolicy", async () => ({
    project_id: "proj-arch-ro",
    platform_enabled: false,
    revision: 0,
    retention_enabled: true,
    retention_days: 90,
    canvas_artifact_retention_days: 7,
    archived_purge_days: 30,
    retention_action: "archive" as const,
  }));
  t.mock.method(api, "projectSharedAssets", async (_projectId: string, query?: Record<string, unknown>) => ({
    items: query?.status === "archived" ? [archivedAsset] : [],
    offset: 0,
    limit: 50,
    result_revision: "a".repeat(64),
    counts: { exact: query?.status === "archived" ? 1 : 0, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} },
  }));
  await act(async () => root.render(<MemoryRouter><AuthProvider><SharedAssetsPanel projectId="proj-arch-ro" /></AuthProvider></MemoryRouter>));
  await click("归档");
  assert.match(document.body.textContent!, /docs\/ro-archived\.md/);
  assert.equal(button("恢复 docs/ro-archived.md"), undefined);
});
