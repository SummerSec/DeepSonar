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
import { launchBrowser, sendJson } from "./test-canvas-browser.mjs";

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
  const server = http.createServer((req, res) => {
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

      const knowledge = /^\/projects\/([^/]+)\/knowledge(?:\/([^/]+))?(?:\/versions\/([^/]+))?(?:\/feedback)?$/u.exec(api);
      if (knowledge) {
        const [, , itemId, versionId] = knowledge;
        if (!itemId) {
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 20);
          return sendJson(res, 200, { items: items.slice(offset, offset + limit), next_offset: offset + limit < items.length ? offset + limit : null });
        }
        const index = Number(String(itemId).replace("item-", ""));
        if (versionId) {
          if (api.endsWith("/feedback")) return sendJson(res, 200, { counts: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 }, items: [] });
          if (api.endsWith("/grants")) return sendJson(res, 200, []);
          const { usage: _ignored, ...detail } = versionOf(index);
          return sendJson(res, 200, { ...detail, item: { id: itemId, kind: "memory", title: `条目 ${index}`, logical_key: `key-${index}` },
            candidate: { kind: "memory", content: `条目 ${index} 的正文` } });
        }
        return sendJson(res, 200, { ...item(index), versions: [versionOf(index)], versions_next_offset: null,
          proposals: [], evaluations: [], usages: [] });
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
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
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
  const server = await startServer();
  const port = server.address().port;
  const browser = await launchBrowser();
  const { cdp } = browser;
  try {
    await openKnowledgePage(cdp, port, 1280);

    // 场景 1：只用键盘选择类型，Enter 应用后焦点回到触发按钮。
    const keyboard = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const trigger = document.querySelector("[aria-label='知识类型']");
      trigger.focus();
      trigger.click();
      await wait(200);
      const list = document.querySelector("[role='listbox']");
      if (!list) return { stage: "open" };
      list.focus();
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await wait(50);
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await wait(200);
      return { stage: "done", closed: !document.querySelector("[role='listbox']"),
        focusBack: document.activeElement === trigger, label: trigger.textContent };
    })()`);
    assert.equal(keyboard.stage, "done", "键盘必须能打开无搜索下拉");
    assert.equal(keyboard.closed, true, "Enter 后弹层必须关闭");
    assert.equal(keyboard.focusBack, true, "Enter 后焦点必须回到触发按钮");
    assert.match(String(keyboard.label), /记忆|Skill/u, "选中项必须反映到触发按钮");
    console.log("[knowledge-browser] 场景 1 通过：键盘选择后焦点回到触发按钮");

    // 场景 2：展开后按 Tab，菜单关闭且焦点按顺序落到下一个控件。
    const tab = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const trigger = document.querySelector("[aria-label='知识类型']");
      trigger.click();
      await wait(200);
      const list = document.querySelector("[role='listbox']");
      if (!list) return { stage: "open" };
      list.focus();
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      await wait(200);
      const active = document.activeElement;
      return { stage: "done", closed: !document.querySelector("[role='listbox']"),
        activeLabel: active?.getAttribute("aria-label") ?? active?.textContent ?? "" };
    })()`);
    assert.equal(tab.stage, "done");
    assert.equal(tab.closed, true, "Tab 后弹层必须关闭");
    assert.notEqual(tab.activeLabel, "", "Tab 后焦点不能掉到 body");
    console.log(`[knowledge-browser] 场景 2 通过：Tab 关闭菜单，焦点落到「${tab.activeLabel}」`);

    // 场景 3：滚到目录下方打开条目，返回目录后滚动位置与焦点都回到该条目。
    const restore = await cdp.evaluate(`(async () => {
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
      const heading = document.querySelector("h1")?.textContent ?? "";
      const back = [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "返回目录");
      if (!back) return { stage: "no-back" };
      back.click();
      await wait(400);
      const active = document.activeElement;
      const inCatalog = !!active?.closest?.("[aria-label='知识目录']");
      return { stage: "done", saved, restored: scroller.scrollTop, heading, expectedTitle,
        focusInCatalog: inCatalog, focusText: active?.textContent ?? "" };
    })()`);
    assert.equal(restore.stage, "done", "必须能打开条目并返回目录");
    assert.equal(String(restore.heading), String(restore.expectedTitle), "打开的就是点的那一条");
    assert.ok(Math.abs(Number(restore.restored) - Number(restore.saved)) <= 2, `滚动位置必须恢复（saved=${restore.saved} restored=${restore.restored}）`);
    assert.equal(restore.focusInCatalog, true, "返回后焦点必须回到目录里的条目，而不是掉到 body");
    assert.ok(String(restore.focusText).includes(String(restore.expectedTitle)), `焦点回到的就是刚看过的那一条（${restore.focusText}）`);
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