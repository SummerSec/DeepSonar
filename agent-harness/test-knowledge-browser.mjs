#!/usr/bin/env node
/**
 * 知识页真实浏览器回归（#1472 评审）。
 *
 * 只验 DOM 回归测不出来的部分：真实布局下的滚动位置、焦点顺序与下拉宽度。
 * 复用 test-canvas-browser.mjs 的同一个 headless 浏览器与 CDP 客户端，
 * 服务端仍只提供合成 /api/*，不连真实调度器与数据库。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchBrowser, sendJson, sleep } from "./test-canvas-browser.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WEB_DIST_DIR = path.resolve(HERE, "../apps/web/dist");
const PROJECT_ID = "project-browser";
const NOW = "2026-11-26T00:00:00.000Z";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };

function item(index) {
  return { id: `item-${index}`, project_id: PROJECT_ID, kind: "memory", logical_key: `key-${index}`,
    title: `条目 ${index}`, keywords_json: [], status: "active", active_version_id: `version-${index}`,
    version: 1, content_sha256: null, generation: 1, updated_at: NOW };
}

function versionOf(index) {
  return { id: `version-${index}`, version: 1, content_sha256: "c".repeat(64), creator_job_id: null,
    created_by_type: "human", created_by: "maintainer", revision_reason: null, sources_json: [],
    revoked_at: null, revoked_reason: null, created_at: NOW,
    usage: { available: true, reads: 3, adoptions: 1 } };
}

function startServer() {
  if (!existsSync(path.join(WEB_DIST_DIR, "index.html"))) {
    throw new Error(`缺少构建产物 ${WEB_DIST_DIR}，先跑 pnpm --filter @deepsonar/web build`);
  }
  const items = Array.from({ length: 24 }, (_, index) => item(index));
  const versionsByItem = new Map(
    items.map((entry, index) => [
      entry.id,
      [{ ...versionOf(index), title: entry.title, content: `条目 ${index} 的正文` }],
    ]),
  );
  const state = {
    failNextRestore: false,
    restoreDelayMs: 0,
  };
  const readJsonBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        resolve({});
      }
    });
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      const api = pathname.slice("/api".length);
      if (api === "/auth/status") return sendJson(res, 200, { auth_required: false, has_users: true, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 7 });
      if (api === "/auth/me") return sendJson(res, 200, { auth_required: false, authenticated: true,
        actor: { type: "api_token", name: "browser-tester", role: "operator", scopes: ["projects:read", "projects:write"] },
        user: { id: "user-browser", username: "browser-tester", display_name: "Browser Tester", role: "operator", status: "active", last_login_at: NOW, created_at: NOW } });
      if (api === "/health") return sendJson(res, 200, { ok: true, status: "ok", version: "0.0.0-browser" });
      if (api === "/platform/claims") return sendJson(res, 200, { claims: [], updated_at: NOW });
      if (api === "/platform/updates") return sendJson(res, 200, { status: "current", updated_at: NOW });
      if (api === "/projects") return sendJson(res, 200, []);

      // #1609: stateful create / revise / archive / restore endpoints for real browser assertions against server truth.
      if (req.method === "POST" && /^\/projects\/[^/]+\/knowledge$/u.test(api)) {
        const body = await readJsonBody(req);
        const id = `item-created-${items.length}`;
        const versionId = `version-created-${items.length}-1`;
        const created = {
          id, project_id: PROJECT_ID, kind: body.kind ?? "memory", logical_key: body.logical_key ?? id,
          title: body.title ?? "新建条目", keywords_json: [], status: "active", active_version_id: versionId,
          version: 1, content_sha256: null, generation: 1, updated_at: NOW,
        };
        items.unshift(created);
        versionsByItem.set(id, [{
          id: versionId, version: 1, content_sha256: "e".repeat(64), creator_job_id: null,
          created_by_type: "human", created_by: "browser-tester", revision_reason: null, sources_json: [],
          revoked_at: null, revoked_reason: null, created_at: NOW,
          usage: { available: true, reads: 0, adoptions: 0 },
          title: created.title, content: body.content ?? "",
        }]);
        return sendJson(res, 201, { item_ref: id, version_ref: versionId, version: 1 });
      }
      const reviseMatch = req.method === "POST" ? /^\/projects\/[^/]+\/knowledge\/([^/]+)\/versions$/u.exec(api) : null;
      if (reviseMatch) {
        const itemId = reviseMatch[1];
        const target = items.find((entry) => entry.id === itemId);
        if (!target) return sendJson(res, 404, { error: "not found" });
        const body = await readJsonBody(req);
        const list = versionsByItem.get(itemId) ?? [];
        const nextVersion = target.version + 1;
        const nextId = `${itemId}-v${nextVersion}`;
        list.unshift({
          id: nextId, version: nextVersion, content_sha256: "f".repeat(64), creator_job_id: null,
          created_by_type: "human", created_by: "browser-tester", revision_reason: body.reason ?? null, sources_json: [],
          revoked_at: null, revoked_reason: null, created_at: NOW,
          usage: { available: true, reads: 0, adoptions: 0 },
          title: body.title ?? target.title, content: body.content ?? "",
        });
        versionsByItem.set(itemId, list);
        target.version = nextVersion;
        target.active_version_id = nextId;
        target.title = body.title ?? target.title;
        return sendJson(res, 201, { item_ref: itemId, version_ref: nextId, version: nextVersion });
      }
      const archiveMatch = req.method === "POST" ? /^\/projects\/[^/]+\/knowledge\/([^/]+)\/archive$/u.exec(api) : null;
      if (archiveMatch) {
        const target = items.find((entry) => entry.id === archiveMatch[1]);
        if (!target) return sendJson(res, 404, { error: "not found" });
        target.status = "retired";
        return sendJson(res, 200, { item_ref: target.id, status: "retired" });
      }
      const restoreMatch = req.method === "POST" ? /^\/projects\/[^/]+\/knowledge\/([^/]+)\/restore$/u.exec(api) : null;
      if (restoreMatch) {
        const target = items.find((entry) => entry.id === restoreMatch[1]);
        if (!target) return sendJson(res, 404, { error: "not found" });
        if (state.restoreDelayMs > 0) await sleep(state.restoreDelayMs);
        if (state.failNextRestore) {
          state.failNextRestore = false;
          return sendJson(res, 503, { error: "模拟恢复服务不可用" });
        }
        target.status = "active";
        return sendJson(res, 200, { item_ref: target.id, status: "active" });
      }

      const knowledge = /^\/projects\/([^/]+)\/knowledge(?:\/([^/]+))?(?:\/versions(?:\/([^/]+))?(?:\/(feedback|grants))?)?$/u.exec(api);
      if (knowledge) {
        const [, , itemId, versionId, sub] = knowledge;
        if (!itemId) {
          const query = (url.searchParams.get("query") ?? "").trim();
          const filtered = query ? items.filter((entry) => entry.title.includes(query)) : items;
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 20);
          return sendJson(res, 200, { items: filtered.slice(offset, offset + limit), next_offset: offset + limit < filtered.length ? offset + limit : null });
        }
        const found = items.find((entry) => entry.id === itemId);
        if (!found) return sendJson(res, 404, { error: "not found" });
        const itemVersions = versionsByItem.get(itemId) ?? [];
        if (versionId) {
          if (sub === "feedback") return sendJson(res, 200, { counts: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 }, items: [] });
          if (sub === "grants") return sendJson(res, 200, []);
          const v = itemVersions.find((entry) => entry.id === versionId) ?? itemVersions[0];
          const { usage: _ignored, content, title, ...detail } = v;
          return sendJson(res, 200, { ...detail, item: { id: itemId, kind: found.kind, title, logical_key: found.logical_key },
            candidate: { kind: found.kind, content } });
        }
        return sendJson(res, 200, {
          ...found,
          versions: itemVersions.map(({ content: _c, title: _t, ...meta }) => meta),
          versions_next_offset: null,
          proposals: [], evaluations: [], usages: [],
        });
      }
      return sendJson(res, 200, { items: [], next_offset: null });
    }

    // SPA 回退：静态资源存在就返回文件，其余路径都交给 index.html 由前端路由处理。
    const file = pathname === "/" ? "/index.html" : pathname;
    const candidate = path.join(WEB_DIST_DIR, file);
    const target = candidate.startsWith(WEB_DIST_DIR) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : path.join(WEB_DIST_DIR, "index.html");
    res.writeHead(200, { "content-type": MIME[path.extname(target)] ?? "application/octet-stream" });
    res.end(readFileSync(target));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, items, versionsByItem, state })));
}

const KEY_CODES = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 };

/** 用 CDP 真实按键，而不是在页面里合成 KeyboardEvent：默认焦点行为也一并被验证。 */
async function pressKey(cdp, key, { shift = false } = {}) {
  const modifiers = shift ? 8 : 0;
  const base = {
    key, code: key, windowsVirtualKeyCode: KEY_CODES[key], nativeVirtualKeyCode: KEY_CODES[key], modifiers,
  };
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(180);
}

/** 真实鼠标点击：用于「返回目录」这类用户会点的按钮，焦点效果与键盘不同。 */
async function clickText(cdp, text) {
  const rect = await cdp.evaluate(`(() => {
    const el = [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === ${JSON.stringify(text)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  assert.ok(rect, `找不到按钮：${text}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await sleep(400);
}

async function openKnowledgePage(cdp, port, width) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/projects/${PROJECT_ID}/knowledge` });
  // 目录渲染出来才算就绪。
  const ready = await cdp.evaluate(`(async () => {
    for (let i = 0; i < 150; i += 1) {
      const rows = document.querySelectorAll("[aria-label='知识目录'] button");
      if (rows.length > 0) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  assert.equal(ready, true, "知识目录必须渲染出来");
}

async function run() {
  const { server, items, versionsByItem, state } = await startServer();
  const port = server.address().port;
  const browser = await launchBrowser();
  const { cdp } = browser;
  try {
    await openKnowledgePage(cdp, port, 1280);

    // 场景 1：只用真实键盘事件打开并选择，Enter 应用后焦点回到触发按钮。
    await cdp.evaluate(`(() => { document.querySelector("[aria-label='知识类型']").focus(); })()`);
    await pressKey(cdp, "Enter");
    assert.equal(await cdp.evaluate(`!!document.querySelector("[role='listbox']")`), true, "Enter 必须能打开无搜索下拉");
    await pressKey(cdp, "ArrowDown");
    await pressKey(cdp, "Enter");
    const keyboard = await cdp.evaluate(`(() => {
      const trigger = document.querySelector("[aria-label='知识类型']");
      return { closed: !document.querySelector("[role='listbox']"),
        focusBack: document.activeElement === trigger, label: trigger.textContent ?? "" };
    })()`);
    assert.equal(keyboard.closed, true, "Enter 后弹层必须关闭");
    assert.equal(keyboard.focusBack, true, "Enter 后焦点必须回到触发按钮");
    assert.match(String(keyboard.label), /记忆|Skill/u, "选中项必须反映到触发按钮");
    console.log("[knowledge-browser] 场景 1 通过：真实按键选择后焦点回到触发按钮");

    // 场景 2：展开后真实按 Tab / Shift+Tab，菜单关闭且焦点按页面顺序移动，隐藏控件要跳过。
    await cdp.evaluate(`(() => {
      const trigger = document.querySelector("[aria-label='知识类型']");
      const hiddenRegion = document.createElement("div");
      hiddenRegion.hidden = true;
      const inHidden = document.createElement("button");
      inHidden.id = "ghost-hidden-region";
      inHidden.textContent = "隐藏区";
      hiddenRegion.append(inHidden);
      // 只用样式隐藏的父节点：属性上看不出来，候选过滤要靠真实可聚焦性。
      const cssRegion = document.createElement("div");
      cssRegion.style.display = "none";
      const inCss = document.createElement("button");
      inCss.id = "ghost-css-region";
      inCss.textContent = "隐藏区3";
      cssRegion.append(inCss);
      const ariaRegion = document.createElement("div");
      ariaRegion.setAttribute("aria-hidden", "true");
      const inAria = document.createElement("button");
      inAria.id = "ghost-aria-region";
      inAria.textContent = "隐藏区2";
      ariaRegion.append(inAria);
      trigger.parentElement.after(hiddenRegion, cssRegion, ariaRegion);
    })()`);
    await pressKey(cdp, "Enter");
    assert.equal(await cdp.evaluate(`!!document.querySelector("[role='listbox']")`), true);
    await pressKey(cdp, "Tab");
    const forward = await cdp.evaluate(`(() => ({
      closed: !document.querySelector("[role='listbox']"),
      label: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? "",
    }))()`);
    assert.equal(forward.closed, true, "Tab 后弹层必须关闭");
    assert.equal(forward.label, "知识状态", `Tab 必须落到下一个控件「知识状态」，实际是 ${forward.label}`);

    await cdp.evaluate(`(() => { document.querySelector("[aria-label='知识类型']").focus(); })()`);
    await pressKey(cdp, "Enter");
    await pressKey(cdp, "Tab", { shift: true });
    const backward = await cdp.evaluate(`(() => ({
      closed: !document.querySelector("[role='listbox']"),
      label: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? "",
    }))()`);
    assert.equal(backward.closed, true, "Shift+Tab 后弹层必须关闭");
    assert.equal(backward.label, "搜索知识", `Shift+Tab 必须落到上一个控件「搜索知识」，实际是 ${backward.label}`);
    console.log("[knowledge-browser] 场景 2 通过：真实 Tab 落到「知识状态」，Shift+Tab 落到「搜索知识」，隐藏控件被跳过");
    await cdp.evaluate(`(() => {
      document.querySelector("#ghost-hidden-region")?.parentElement?.remove();
      document.querySelector("#ghost-css-region")?.parentElement?.remove();
      document.querySelector("#ghost-aria-region")?.parentElement?.remove();
    })()`);

    // 场景 3：滚到目录下方打开条目，返回目录后滚动位置与焦点都回到该条目。
    const opened = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const scroller = document.querySelector("main") ?? document.scrollingElement;
      // 目录分页按钮也在这块区域里，只取带标题行的条目按钮。
      const rows = [...document.querySelectorAll("[aria-label='知识目录'] button")].filter((b) => b.querySelector("strong"));
      const target = rows[rows.length - 1];
      const expectedTitle = target.querySelector("strong")?.textContent ?? "";
      target.scrollIntoView({ block: "center" });
      const saved = scroller.scrollTop;
      target.click();
      await wait(600);
      return { saved, expectedTitle, heading: document.querySelector("h1")?.textContent ?? "" };
    })()`);
    assert.equal(String(opened.heading), String(opened.expectedTitle), "打开的就是点的那一条");
    // 返回按钮用真实鼠标点击：焦点会落到按钮上，和用户实际操作一致。
    await clickText(cdp, "返回目录");
    const restore = await cdp.evaluate(`(() => {
      const scroller = document.querySelector("main") ?? document.scrollingElement;
      const active = document.activeElement;
      return { restored: scroller.scrollTop, focusInCatalog: !!active?.closest?.("[aria-label='知识目录']"),
        focusText: active?.textContent ?? "" };
    })()`);
    const saved = Number(opened.saved);
    assert.ok(Math.abs(Number(restore.restored) - saved) <= 2, `滚动位置必须恢复（saved=${saved} restored=${restore.restored}）`);
    assert.equal(restore.focusInCatalog, true, "返回后焦点必须回到目录里的条目，而不是掉到 body");
    assert.ok(String(restore.focusText).includes(String(opened.expectedTitle)), `焦点回到的就是刚看过的那一条（${restore.focusText}）`);
    console.log("[knowledge-browser] 场景 3 通过：返回目录恢复滚动位置与焦点");

    // 场景 4：窄屏下弹层不超出视口。
    await openKnowledgePage(cdp, port, 375);
    const narrow = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const trigger = document.querySelector("[aria-label='知识类型']");
      trigger.click();
      await wait(250);
      const list = document.querySelector("[role='listbox']");
      if (!list) return { stage: "open" };
      const rect = list.getBoundingClientRect();
      return { stage: "done", left: rect.left, right: rect.right, width: window.innerWidth };
    })()`);
    assert.equal(narrow.stage, "done");
    assert.ok(narrow.left >= 0, `弹层左边界不能出屏（left=${narrow.left}）`);
    assert.ok(narrow.right <= narrow.width, `弹层右边界不能出屏（right=${narrow.right} width=${narrow.width}）`);
    console.log(`[knowledge-browser] 场景 4 通过：弹层 ${narrow.left}-${narrow.right} 在 ${narrow.width}px 视口内`);

    // 场景 5（#1609 P2-8 / #1584 / #1257）：就地修订不改写历史版本 + 撤销失败提示与重试 + 关闭浮条保留页内恢复入口（以服务端状态为准）。
    await openKnowledgePage(cdp, port, 1280);
    await cdp.evaluate(`(() => {
      const target = [...document.querySelectorAll("[aria-label='知识目录'] button")].find((b) => (b.textContent || "").includes("条目 0"));
      target?.click();
    })()`);
    await sleep(500);
    await clickText(cdp, "编辑正文（基于 v1）");
    await cdp.evaluate(`(() => {
      const area = document.querySelector("[aria-label='编辑正文']");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(area, "浏览器修订后的 v2 正文");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await clickText(cdp, "保存为新版本（v2）");
    await sleep(500);
    assert.equal(items.find((entry) => entry.id === "item-0")?.version, 2, "服务端必须生成 v2");
    assert.equal(
      versionsByItem.get("item-0")?.find((entry) => entry.version === 1)?.content,
      "条目 0 的正文",
      "当前版本修订不得改写历史 v1 正文",
    );

    // 下架 → 浮条出现 → 首次撤销慢且失败（不得显示已撤销，服务端保持 retired）→ 点重试恢复 active。
    await clickText(cdp, "下架知识");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired", "服务端必须落盘 retired");
    state.failNextRestore = true;
    state.restoreDelayMs = 250;
    await cdp.evaluate(`(() => {
      document.querySelector(".ds-undo-pill .ds-undo-btn")?.click();
    })()`);
    await sleep(60);
    const pendingSnap = await cdp.evaluate(`(() => ({
      status: document.querySelector(".ds-undo-pill")?.getAttribute("data-undo-status") ?? "",
      text: document.querySelector(".ds-undo-pill")?.textContent ?? "",
    }))()`);
    assert.equal(pendingSnap.status, "pending", "慢响应期间必须保持 pending 而非抢先已撤销");
    assert.doesNotMatch(String(pendingSnap.text), /已撤销|已恢复上次状态/u);
    await sleep(450);
    const errorSnap = await cdp.evaluate(`(() => ({
      status: document.querySelector(".ds-undo-pill")?.getAttribute("data-undo-status") ?? "",
      text: document.querySelector(".ds-undo-pill")?.textContent ?? "",
    }))()`);
    assert.equal(errorSnap.status, "error", "撤销失败必须停留在 error 状态并可重试");
    assert.match(String(errorSnap.text), /撤销失败/u);
    assert.match(String(errorSnap.text), /重试/u);
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired", "撤销失败后服务端仍为 retired");

    state.restoreDelayMs = 0;
    await cdp.evaluate(`(() => {
      document.querySelector(".ds-undo-pill .ds-undo-btn")?.click();
    })()`);
    await sleep(450);
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "active", "重试成功后服务端恢复 active");

    // 再次下架 → 手动关闭浮条 → 浮条消失但页内「撤销下架」仍保留且可恢复服务端状态。
    await clickText(cdp, "下架知识");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "retired");
    await cdp.evaluate(`(() => { document.querySelector("[aria-label='关闭撤销提示']")?.click(); })()`);
    await sleep(250);
    const afterDismiss = await cdp.evaluate(`(() => ({
      barVisible: Boolean(document.querySelector(".ds-undo-pill")),
      inPageRestoreVisible: [...document.querySelectorAll("button")].some((b) => (b.textContent || "").trim() === "撤销下架"),
    }))()`);
    assert.equal(afterDismiss.barVisible, false, "手动关闭后浮条必须收起");
    assert.equal(afterDismiss.inPageRestoreVisible, true, "关闭浮条不得移除页内撤销下架入口");
    await clickText(cdp, "撤销下架");
    assert.equal(items.find((entry) => entry.id === "item-0")?.status, "active", "页内恢复按钮必须能恢复服务端状态");
    console.log("[knowledge-browser] 场景 5 通过：修订不改历史版、撤销失败提示与重试、关闭浮条保留恢复入口均以服务端状态通过");

    console.log("[knowledge-browser] 全部场景通过");
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

export { run, startServer, PROJECT_ID };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // 窄屏场景在同一页面里用设备度量模拟，最后一步会设置 375px。
  run().catch((error) => {
    console.error("[knowledge-browser] FAILED:", error);
    process.exit(1);
  });
}