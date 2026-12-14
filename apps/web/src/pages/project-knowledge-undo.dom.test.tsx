import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api } from "../api";
import {
  projectKnowledgeApi,
  type KnowledgeDetail,
  type KnowledgeItem,
  type KnowledgeVersion,
  type KnowledgeVersionDetail,
} from "../ProjectKnowledgeApi";

function installDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1/",
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    localStorage: {
      getItem: (key: string) => (key === "deepsonar_api_token" ? "fixture-token" : null),
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const [k, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

test("#1609 UndoBar handles slow undo, failed undo with retry, manual close, swipe dismiss, and timeout without hiding persistent restore", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth");
  const { ProjectKnowledgePage } = await import("./ProjectKnowledgePage");
  const { UndoBar } = await import("../components/interactions/UndoBar");

  const origApi = { ...api };
  const origKnowledge = { ...projectKnowledgeApi };

  // Stateful server truth: assertions verify UI matches actual server status.
  const serverItem: KnowledgeItem = {
    id: "item-undo",
    project_id: "project-u",
    kind: "memory",
    logical_key: "human-auth-rule",
    title: "鉴权边界规则",
    keywords_json: [],
    status: "active",
    active_version_id: "ver-1",
    version: 1,
    content_sha256: null,
    generation: 1,
    updated_at: "2026-12-14T00:00:00.000Z",
  };
  const versions = new Map<string, { meta: KnowledgeVersion; content: string; title: string }>([
    [
      "ver-1",
      {
        meta: {
          id: "ver-1",
          version: 1,
          content_sha256: "a".repeat(64),
          creator_job_id: null,
          created_by_type: "human",
          created_by: "reviewer",
          revision_reason: null,
          sources_json: [],
          revoked_at: null,
          revoked_reason: null,
          created_at: "2026-12-14T00:00:00.000Z",
          usage: { available: true, reads: 4, adoptions: 2 },
        },
        title: "鉴权边界规则",
        content: "历史固定版本 v1 正文",
      },
    ],
  ]);

  let pendingRestore: { resolve: () => void; reject: (err: Error) => void } | null = null;
  let holdNextRestore = false;

  Object.assign(api, {
    authStatus: async () => ({ auth_required: true }),
    authMe: async () => ({
      authenticated: true,
      auth_required: true,
      actor: { type: "api_token", id: "maintainer", name: "maintainer", role: "operator", scopes: ["projects:read", "projects:write"] },
    }),
    projects: async () => [],
    credentials: async () => [],
  });
  Object.assign(projectKnowledgeApi, {
    list: async (_projectId: string, params?: { query?: string }) => {
      const q = params?.query?.trim();
      const matched = !q || serverItem.title.includes(q) ? [{ ...serverItem }] : [];
      return { items: matched, next_offset: null };
    },
    detail: async (): Promise<KnowledgeDetail> => ({
      ...serverItem,
      versions: [...versions.values()].map((v) => ({ ...v.meta })).reverse(),
      versions_next_offset: null,
      proposals: [],
      evaluations: [],
      usages: [],
    }),
    version: async (_projectId: string, _itemId: string, versionId: string): Promise<KnowledgeVersionDetail> => {
      const entry = versions.get(versionId) ?? versions.get("ver-1")!;
      return {
        ...entry.meta,
        item: { id: serverItem.id, kind: "memory", title: entry.title, logical_key: serverItem.logical_key },
        candidate: { kind: "memory", content: entry.content },
      } as never;
    },
    versionFeedback: async () => ({ counts: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 } }) as never,
    grants: async () => [],
    revise: async (_projectId: string, _itemId: string, body: { expected_version: number; title: string; content: string; reason?: string }) => {
      const nextVer = (serverItem.version ?? 0) + 1;
      const nextId = `ver-${nextVer}`;
      versions.set(nextId, {
        meta: {
          id: nextId,
          version: nextVer,
          content_sha256: "b".repeat(64),
          creator_job_id: null,
          created_by_type: "human",
          created_by: "maintainer",
          revision_reason: body.reason ?? null,
          sources_json: [],
          revoked_at: null,
          revoked_reason: null,
          created_at: "2026-12-14T01:00:00.000Z",
          usage: { available: true, reads: 0, adoptions: 0 },
        },
        title: body.title,
        content: body.content,
      });
      serverItem.version = nextVer;
      serverItem.active_version_id = nextId;
      serverItem.title = body.title;
      return { item_ref: serverItem.id, version_ref: nextId, version: nextVer };
    },
    archive: async () => {
      serverItem.status = "retired";
      return { item_ref: serverItem.id, status: "retired" };
    },
    restore: async () => {
      if (holdNextRestore) {
        holdNextRestore = false;
        await new Promise<void>((resolve, reject) => {
          pendingRestore = { resolve, reject };
        });
      }
      serverItem.status = "active";
      return { item_ref: serverItem.id, status: "active" };
    },
  });

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const flush = async (ms = 0) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
  const findButton = (label: string | RegExp, scope: ParentNode = doc) =>
    [...scope.querySelectorAll("button")].find((btn) =>
      typeof label === "string" ? (btn.textContent ?? "").trim() === label : label.test(btn.textContent ?? ""),
    ) as HTMLButtonElement | undefined;

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/project-u/knowledge"] },
          createElement(
            AuthProvider,
            null,
            createElement(
              Routes,
              null,
              createElement(Route, { path: "/projects/:projectId/knowledge", element: createElement(ProjectKnowledgePage) }),
            ),
          ),
        ),
      );
    });
    await flush();

    // 1. Search filter -> open item -> revise current version -> historical pinned v1 stays untouched -> return preserves filter.
    const searchInput = doc.querySelector<HTMLInputElement>("[aria-label='搜索知识']")!;
    await act(async () => { setControlValue(searchInput, "鉴权"); });
    await flush();
    const rowBtn = findButton(/鉴权边界规则/);
    assert.ok(rowBtn, "filtered row must render");
    await act(async () => { rowBtn!.click(); });
    await flush();

    const editBtn = findButton(/编辑正文（基于 v1）/);
    assert.ok(editBtn);
    await act(async () => { editBtn!.click(); });
    await flush();
    const contentBox = doc.querySelector<HTMLTextAreaElement>("[aria-label='编辑正文']")!;
    await act(async () => { setControlValue(contentBox, "修订后的 v2 正文"); });
    const saveBtn = findButton(/保存为新版本（v2）/);
    await act(async () => { saveBtn!.click(); });
    await flush();
    assert.equal(serverItem.version, 2, "server must advance to v2");
    assert.equal(versions.get("ver-1")!.content, "历史固定版本 v1 正文", "historical v1 must never be mutated by current-version revision");

    // Open historical v1 in UI and confirm exact old content renders unchanged.
    const v1Btn = findButton(/^v1 · /);
    assert.ok(v1Btn);
    await act(async () => { v1Btn!.click(); });
    await flush();
    assert.match(doc.body.textContent ?? "", /历史固定版本 v1 正文/);

    // Return to catalog -> search filter preserved.
    await act(async () => { findButton("返回目录")!.click(); });
    await flush();
    assert.equal(doc.querySelector<HTMLInputElement>("[aria-label='搜索知识']")?.value, "鉴权", "search filter must survive returning from detail");

    // Re-open item for undo lifecycle tests.
    await act(async () => { findButton(/鉴权边界规则/)!.click(); });
    await flush();

    // 2. Archive -> floating UndoBar opens -> slow failing restore shows pending then error+retry (NEVER 已撤销!).
    await act(async () => { findButton("下架知识")!.click(); });
    await flush();
    assert.equal(serverItem.status, "retired");
    const undoPill = () => doc.querySelector<HTMLElement>(".ds-undo-pill");
    assert.ok(undoPill(), "UndoBar must open after archive");
    assert.equal(undoPill()!.getAttribute("data-undo-status"), "idle");

    holdNextRestore = true;
    const barUndoBtn = findButton("撤销下架", undoPill()!);
    assert.ok(barUndoBtn, "UndoBar must contain 撤销下架 button");
    await act(async () => { barUndoBtn!.click(); });
    await flush();

    // While slow request is pending: never claim 已恢复上次状态 / 已撤销; server still retired.
    assert.equal(undoPill()!.getAttribute("data-undo-status"), "pending");
    assert.match(undoPill()!.textContent ?? "", /正在撤销|撤销中/);
    assert.doesNotMatch(undoPill()!.textContent ?? "", /已恢复上次状态|已撤销/);
    assert.equal(serverItem.status, "retired");

    // Reject restore -> error state with retry button, stays open (no auto-dismiss!), server still retired.
    await act(async () => { pendingRestore!.reject(new Error("后端暂不可用")); });
    await flush(750);
    assert.ok(undoPill(), "failed UndoBar must NOT auto-dismiss");
    assert.equal(undoPill()!.getAttribute("data-undo-status"), "error");
    assert.equal(undoPill()!.getAttribute("role"), "alert");
    assert.match(undoPill()!.textContent ?? "", /撤销失败：后端暂不可用/);
    assert.doesNotMatch(undoPill()!.textContent ?? "", /已恢复上次状态|已撤销/);
    assert.equal(serverItem.status, "retired", "server state remains retired after failed undo");

    // Click 重试 -> succeeds -> server becomes active, page confirms 恢复生效, UndoBar closes cleanly.
    const retryBtn = findButton("重试", undoPill()!);
    assert.ok(retryBtn, "failed UndoBar must expose 重试 button");
    await act(async () => { retryBtn!.click(); });
    await flush();
    assert.equal(serverItem.status, "active", "server must transition to active after retry succeeds");
    assert.match(doc.body.textContent ?? "", /已恢复生效/u, "page must display confirmed restore feedback");
    assert.equal(undoPill(), null, "UndoBar closes once archive receipt is cleared on server restore");
    assert.ok(findButton("下架知识"), "下架知识 button returns after server restore");

    // 3. Archive again -> manual X close hides floating UndoBar while keeping in-page 撤销下架 available.
    await act(async () => { findButton("下架知识")!.click(); });
    await flush();
    assert.equal(serverItem.status, "retired");
    assert.ok(undoPill(), "UndoBar must open again on repeat archive");
    const closeBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="关闭撤销提示"]')!;
    await act(async () => { closeBtn.click(); });
    await flush();
    assert.equal(undoPill(), null, "manual X click must dismiss floating UndoBar");
    const inPageRestore = findButton("撤销下架");
    assert.ok(inPageRestore, "dismissing floating UndoBar must preserve in-page 撤销下架 button");
    await act(async () => { inPageRestore!.click(); });
    await flush();
    assert.equal(serverItem.status, "active", "in-page restore works after floating UndoBar dismissal");

    // 4. Swipe dismiss + timeout dismiss verification on UndoBar directly.
    let dismissedCount = 0;
    const standalone = doc.createElement("div");
    doc.body.appendChild(standalone);
    const barRoot = createRoot(standalone);
    try {
      await act(async () => {
        barRoot.render(
          createElement(UndoBar, {
            open: true,
            receiptKey: "r-timeout",
            message: "已下架",
            durationMs: 180,
            onUndo: async () => {},
            onDismiss: () => { dismissedCount += 1; },
          }),
        );
      });
      await flush(320);
      assert.equal(dismissedCount, 1, "timeout must call onDismiss");

      await act(async () => {
        barRoot.render(
          createElement(UndoBar, {
            open: true,
            receiptKey: "r-swipe",
            message: "已下架",
            durationMs: 8000,
            onUndo: async () => {},
            onDismiss: () => { dismissedCount += 1; },
          }),
        );
      });
      const pill = undoPill()!;
      await act(async () => {
        pill.dispatchEvent(new env.dom.window.MouseEvent("pointerdown", { bubbles: true, clientX: 220 }));
        pill.dispatchEvent(new env.dom.window.MouseEvent("pointermove", { bubbles: true, clientX: 80 }));
        pill.dispatchEvent(new env.dom.window.MouseEvent("pointerup", { bubbles: true, clientX: 80 }));
      });
      assert.equal(dismissedCount, 2, "horizontal swipe > 84px must call onDismiss");

      // Direct UndoBar success path: transitions idle -> pending -> done -> auto-dismisses after 650ms.
      let releaseDirect: (() => void) | null = null;
      await act(async () => {
        barRoot.render(
          createElement(UndoBar, {
            open: true,
            receiptKey: "r-success",
            message: "已清空筛选",
            durationMs: 8000,
            onUndo: () => new Promise<void>((resolve) => { releaseDirect = resolve; }),
            onDismiss: () => { dismissedCount += 1; },
          }),
        );
      });
      await act(async () => { findButton("撤销", undoPill()!)!.click(); });
      assert.equal(undoPill()!.getAttribute("data-undo-status"), "pending");
      await act(async () => { releaseDirect!(); });
      await flush();
      assert.equal(undoPill()!.getAttribute("data-undo-status"), "done");
      assert.match(undoPill()!.textContent ?? "", /已恢复上次状态/);
      assert.match(undoPill()!.textContent ?? "", /已撤销/);
      await flush(750);
      assert.equal(dismissedCount, 3, "confirmed done UndoBar auto-dismisses after 650ms");
    } finally {
      await act(async () => barRoot.unmount());
      standalone.remove();
    }
  } finally {
    Object.assign(api, origApi);
    Object.assign(projectKnowledgeApi, origKnowledge);
    await act(async () => root.unmount());
    env.restore();
  }
});
