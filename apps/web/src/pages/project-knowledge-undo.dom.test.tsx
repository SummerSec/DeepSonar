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
  type TaskKnowledgeItem,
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

test("knowledge workbench supports all-condition asc/desc sort and human upvote/comment/retract", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth");
  const { ProjectKnowledgePage } = await import("./ProjectKnowledgePage");

  const origApi = { ...api };
  const origKnowledge = { ...projectKnowledgeApi };
  const requestedSorts: Array<{ sort?: string; order?: string }> = [];

  const lowItem: KnowledgeItem = {
    id: "item-newest",
    project_id: "project-s",
    kind: "memory",
    logical_key: "key-newest",
    title: "最新低赞条目",
    keywords_json: ["fresh"],
    status: "active",
    active_version_id: "ver-newest",
    version: 1,
    content_sha256: null,
    generation: 1,
    updated_at: "2026-12-20T00:00:00.000Z",
    summary: "更新时间最新但暂无点赞",
    feedback: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 },
    usage: { available: true, reads: 1, adoptions: 0, hits: 2 },
    human_reviews: { up: 0, down: 0, comment_count: 0, my_vote: null, my_comment: null },
  };
  const topItem: KnowledgeItem = {
    id: "item-helpful",
    project_id: "project-s",
    kind: "skill",
    logical_key: "key-helpful",
    title: "高赞鉴权排查手册",
    keywords_json: ["auth", "sw:nginx:1.25"],
    status: "active",
    active_version_id: "ver-helpful",
    version: 2,
    content_sha256: null,
    generation: 2,
    updated_at: "2026-12-10T00:00:00.000Z",
    summary: "多次任务确认有效的鉴权边界排查步骤",
    feedback: { total: 8, success: 6, failure: 1, inapplicable: 1, unrated: 0 },
    usage: { available: true, reads: 12, adoptions: 5, hits: 20 },
    human_reviews: { up: 2, down: 0, comment_count: 1, my_vote: null, my_comment: null },
    eligibility: {
      negative_distinct_tasks: 1,
      confirmed_negative_distinct_tasks: 1,
      last_success_feedback_at: "2026-12-19T00:00:00.000Z",
      idle_status: "not_elapsed",
      idle_days: 2,
      idle_basis: "confirmed",
    },
  };
  let topHumanSummary = { ...topItem.human_reviews! };
  const topHumanItems = [
    {
      id: "hr-1",
      actor_name: "Bob",
      vote: "up" as const,
      comment: "排查链路很稳",
      is_mine: false,
      created_at: "2026-12-18T00:00:00.000Z",
      updated_at: "2026-12-18T00:00:00.000Z",
    },
  ];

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
    list: async (_projectId: string, params?: { sort?: string; order?: string }) => {
      requestedSorts.push({ sort: params?.sort, order: params?.order });
      const asc = params?.order === "asc";
      const rows = [
        { ...lowItem },
        { ...topItem, human_reviews: { ...topHumanSummary } },
      ];
      if (params?.sort === "human_up") {
        rows.sort((a, b) => (asc ? 1 : -1) * ((a.human_reviews?.up ?? 0) - (b.human_reviews?.up ?? 0)));
      } else if (params?.sort === "helpful") {
        rows.sort((a, b) => (asc ? 1 : -1) * ((a.feedback?.success ?? 0) - (b.feedback?.success ?? 0)));
      } else if (params?.sort === "reads") {
        rows.sort((a, b) => (asc ? 1 : -1) * ((a.usage?.reads ?? 0) - (b.usage?.reads ?? 0)));
      } else {
        rows.sort((a, b) => (asc ? 1 : -1) * a.updated_at.localeCompare(b.updated_at));
      }
      return { items: rows, next_offset: null };
    },
    detail: async () => ({
      ...topItem,
      human_reviews: { ...topHumanSummary },
      versions: [],
      versions_next_offset: null,
      proposals: [],
      evaluations: [],
      usages: [],
    }),
    version: async () => ({
      id: "ver-helpful",
      version: 2,
      content_sha256: "a".repeat(64),
      creator_job_id: null,
      created_by_type: "human",
      created_by: "maintainer",
      sources_json: [],
      revoked_at: null,
      revoked_reason: null,
      created_at: "2026-12-10T00:00:00.000Z",
      item: { id: topItem.id, kind: "skill", title: topItem.title, logical_key: topItem.logical_key },
      candidate: { kind: "skill", files: { "SKILL.md": "# Guide" } },
    }) as never,
    versionFeedback: async () => ({ counts: topItem.feedback!, items: [], next_offset: null }),
    humanReviews: async () => ({ summary: { ...topHumanSummary }, items: [...topHumanItems], next_offset: null }),
    upsertHumanReview: async (_projectId: string, _itemId: string, body: { vote: "up" | "down"; comment?: string | null }) => {
      const hadUp = topHumanSummary.my_vote === "up";
      const hadDown = topHumanSummary.my_vote === "down";
      const up = topHumanSummary.up - (hadUp ? 1 : 0) + (body.vote === "up" ? 1 : 0);
      const down = topHumanSummary.down - (hadDown ? 1 : 0) + (body.vote === "down" ? 1 : 0);
      const nextComment = body.comment === undefined ? topHumanSummary.my_comment : body.comment;
      topHumanSummary = {
        up,
        down,
        comment_count: (nextComment ? 1 : 0) + 1,
        my_vote: body.vote,
        my_comment: nextComment,
      };
      return {
        summary: { ...topHumanSummary },
        review: {
          id: "hr-mine",
          actor_name: "maintainer",
          vote: body.vote,
          comment: nextComment,
          is_mine: true,
          created_at: "2026-12-21T00:00:00.000Z",
          updated_at: "2026-12-21T00:00:00.000Z",
        },
      };
    },
    deleteHumanReview: async () => {
      topHumanSummary = {
        up: topHumanSummary.up - (topHumanSummary.my_vote === "up" ? 1 : 0),
        down: topHumanSummary.down - (topHumanSummary.my_vote === "down" ? 1 : 0),
        comment_count: 1,
        my_vote: null,
        my_comment: null,
      };
      return { summary: { ...topHumanSummary }, removed: true };
    },
    grants: async () => [],
  });

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const flush = async (ms = 0) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/project-s/knowledge"] },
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

    // 默认按「Agent 有用」降序，未激活筛选时不显示「清空筛选」，目录呈现关键词标签、淘汰提醒与人工点赞计数。
    const rowTitles = () => [...doc.querySelectorAll("[aria-label='知识目录'] button strong")].map((el) => el.textContent);
    assert.deepEqual(requestedSorts.at(-1), { sort: "helpful", order: "desc" });
    assert.deepEqual(rowTitles(), ["高赞鉴权排查手册", "最新低赞条目"]);
    assert.equal(
      [...doc.querySelectorAll("button")].find((btn) => (btn.textContent ?? "").trim() === "清空筛选"),
      undefined,
      "默认排序下不得显示清空筛选",
    );
    assert.match(doc.body.textContent ?? "", /sw:nginx:1\.25/u);
    assert.match(doc.body.textContent ?? "", /淘汰提醒/u);

    // 切换排序为「更新时间」：降序置顶最新低赞条目。
    const sortTrigger = doc.querySelector<HTMLButtonElement>("[aria-label='排序方式']")!;
    assert.ok(sortTrigger, "排序选择器必须渲染");
    await act(async () => { sortTrigger.click(); });
    await flush();
    const updatedOption = [...doc.querySelectorAll<HTMLButtonElement>("[role='listbox'] [role='option']")]
      .find((btn) => (btn.textContent ?? "").includes("更新时间"));
    assert.ok(updatedOption, "排序菜单必须包含「更新时间」选项");
    await act(async () => { updatedOption!.click(); });
    await flush();
    assert.deepEqual(requestedSorts.at(-1), { sort: "updated", order: "desc" });
    assert.deepEqual(rowTitles(), ["最新低赞条目", "高赞鉴权排查手册"]);

    // 切换排序为「人工点赞」：默认降序置顶高赞条目。
    await act(async () => { sortTrigger.click(); });
    await flush();
    const humanUpOption = [...doc.querySelectorAll<HTMLButtonElement>("[role='listbox'] [role='option']")]
      .find((btn) => (btn.textContent ?? "").includes("人工点赞"));
    assert.ok(humanUpOption, "排序菜单必须包含「人工点赞」选项");
    await act(async () => { humanUpOption!.click(); });
    await flush();

    assert.deepEqual(requestedSorts.at(-1), { sort: "human_up", order: "desc" });
    assert.deepEqual(rowTitles(), ["高赞鉴权排查手册", "最新低赞条目"]);

    // 切换排序方向为升序：低赞条目排到首位。
    const orderBtn = doc.querySelector<HTMLButtonElement>("[aria-label='切换排序方向']")!;
    assert.ok(orderBtn, "排序方向切换按钮必须渲染");
    await act(async () => { orderBtn.click(); });
    await flush();
    assert.deepEqual(requestedSorts.at(-1), { sort: "human_up", order: "asc" });
    assert.deepEqual(rowTitles(), ["最新低赞条目", "高赞鉴权排查手册"]);

    // 打开高赞条目并提交人工点赞 + 评语，再撤回评价。
    const openTop = [...doc.querySelectorAll<HTMLButtonElement>("[aria-label='知识目录'] button")]
      .find((btn) => (btn.textContent ?? "").includes("高赞鉴权排查手册"));
    assert.ok(openTop);
    await act(async () => { openTop!.click(); });
    await flush();

    const upvoteBtn = doc.querySelector<HTMLButtonElement>("button[aria-label^='人工点赞']")!;
    assert.ok(upvoteBtn, "详情页必须显示人工点赞按钮");
    await act(async () => { upvoteBtn.click(); });
    await flush();
    assert.equal(topHumanSummary.up, 3);
    assert.equal(topHumanSummary.my_vote, "up");

    const commentOpenBtn = [...doc.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent ?? "").trim() === "写评语");
    assert.ok(commentOpenBtn);
    await act(async () => { commentOpenBtn!.click(); });
    await flush();
    const commentBox = doc.querySelector<HTMLTextAreaElement>("[aria-label='人工评语']")!;
    await act(async () => { setControlValue(commentBox, "实测在 1.25 网关完全适用"); });
    const saveReviewBtn = [...doc.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent ?? "").trim() === "保存评价");
    await act(async () => { saveReviewBtn!.click(); });
    await flush();
    assert.equal(topHumanSummary.my_comment, "实测在 1.25 网关完全适用");
    assert.match(doc.body.textContent ?? "", /实测在 1\.25 网关完全适用/u);

    const retractBtn = [...doc.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent ?? "").trim() === "撤回评价");
    assert.ok(retractBtn);
    await act(async () => { retractBtn!.click(); });
    await flush();
    assert.equal(topHumanSummary.my_vote, null);
    assert.equal(topHumanSummary.up, 2);

    // 点击「清空筛选」恢复默认「Agent 有用 + 降序」。
    const clearBtn = [...doc.querySelectorAll("button")].find((btn) => (btn.textContent ?? "").trim() === "清空筛选");
    assert.ok(clearBtn, "非默认排序激活时必须显示清空筛选");
    await act(async () => { clearBtn!.click(); });
    await flush();
    assert.equal(requestedSorts.at(-1)?.sort, "helpful");
    assert.equal(requestedSorts.at(-1)?.order, "desc");
    assert.deepEqual(rowTitles(), ["高赞鉴权排查手册", "最新低赞条目"]);
  } finally {
    Object.assign(api, origApi);
    Object.assign(projectKnowledgeApi, origKnowledge);
    await act(async () => root.unmount());
    env.restore();
  }
});

test("viewer role renders read-only human review counts without interactive vote buttons", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth");
  const { ProjectKnowledgePage } = await import("./ProjectKnowledgePage");

  const origApi = { ...api };
  const origKnowledge = { ...projectKnowledgeApi };

  const item: KnowledgeItem = {
    id: "item-viewer",
    project_id: "project-v",
    kind: "memory",
    logical_key: "key-viewer",
    title: "只读视角知识条目",
    keywords_json: ["readonly"],
    status: "active",
    active_version_id: "ver-viewer",
    version: 1,
    content_sha256: null,
    generation: 1,
    updated_at: "2026-12-20T00:00:00.000Z",
    summary: "只读角色可见摘要",
    feedback: { total: 1, success: 1, failure: 0, inapplicable: 0, unrated: 0 },
    usage: { available: true, reads: 2, adoptions: 1, hits: 3 },
    human_reviews: { up: 4, down: 1, comment_count: 1, my_vote: null, my_comment: null },
  };

  Object.assign(api, {
    authStatus: async () => ({ auth_required: true }),
    authMe: async () => ({
      authenticated: true,
      auth_required: true,
      actor: { type: "user", id: "viewer-1", name: "Viewer", role: "viewer", scopes: ["projects:read", "projects:write"] },
    }),
    projects: async () => [],
    credentials: async () => [],
  });
  Object.assign(projectKnowledgeApi, {
    list: async () => ({ items: [item], next_offset: null }),
    detail: async () => ({
      ...item,
      versions: [],
      versions_next_offset: null,
      proposals: [],
      evaluations: [],
      usages: [],
    }),
    version: async () => ({
      id: "ver-viewer",
      version: 1,
      content_sha256: "a".repeat(64),
      creator_job_id: null,
      created_by_type: "human",
      created_by: "maintainer",
      sources_json: [],
      revoked_at: null,
      revoked_reason: null,
      created_at: "2026-12-20T00:00:00.000Z",
      item: { id: item.id, kind: "memory", title: item.title, logical_key: item.logical_key },
      candidate: { kind: "memory", content: "正文" },
    }) as never,
    versionFeedback: async () => ({ counts: item.feedback!, items: [], next_offset: null }),
    humanReviews: async () => ({ summary: item.human_reviews!, items: [], next_offset: null }),
    grants: async () => [],
  });

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const flush = async (ms = 0) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/project-v/knowledge?item=item-viewer"] },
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

    assert.match(doc.body.textContent ?? "", /赞 4/u);
    assert.match(doc.body.textContent ?? "", /踩 1/u);
    assert.match(doc.body.textContent ?? "", /只读/u);
    assert.equal(doc.querySelector("button[aria-label^='人工点赞']"), null, "viewer 角色不得渲染人工点赞按钮");
    assert.equal(doc.querySelector("button[aria-label^='人工点踩']"), null, "viewer 角色不得渲染人工点踩按钮");
  } finally {
    Object.assign(api, origApi);
    Object.assign(projectKnowledgeApi, origKnowledge);
    await act(async () => root.unmount());
    env.restore();
  }
});

test("KnowledgeWorkbench incrementally appends pages on scroll intersection and TaskKnowledgeSection lazy-loads next_offset", async () => {
  const env = installDom();
  const observerCallbacks: Array<IntersectionObserverCallback> = [];
  class FakeIntersectionObserver {
    constructor(cb: IntersectionObserverCallback) {
      observerCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  }
  const prevIO = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  Object.defineProperty(globalThis, "IntersectionObserver", { value: FakeIntersectionObserver, writable: true, configurable: true });

  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth");
  const { ProjectKnowledgePage } = await import("./ProjectKnowledgePage");
  const { TaskKnowledgeSection } = await import("../components/TaskKnowledgeSection");

  const origApi = { ...api };
  const origKnowledge = { ...projectKnowledgeApi };

  const makeKnowledgeItem = (idx: number): KnowledgeItem => ({
    id: `kb-${idx}`,
    project_id: "project-lazy",
    kind: "memory",
    logical_key: `key-${idx}`,
    title: `懒加载条目 ${idx}`,
    keywords_json: [],
    status: "active",
    active_version_id: `ver-${idx}`,
    version: 1,
    content_sha256: "a".repeat(64),
    generation: 1,
    updated_at: "2026-12-20T00:00:00.000Z",
  });

  const offsets: number[] = [];
  const canvasOffsets: number[] = [];
  const detailRequests: string[] = [];
  Object.assign(api, {
    authStatus: async () => ({ auth_required: true }),
    authMe: async () => ({
      authenticated: true,
      auth_required: true,
      actor: { type: "api_token", id: "reader", name: "reader", role: "operator", scopes: ["projects:read"] },
    }),
    projects: async () => [],
    credentials: async () => [],
  });
  Object.assign(projectKnowledgeApi, {
    list: async (_pid: string, params: { offset?: number } = {}) => {
      const off = params.offset ?? 0;
      offsets.push(off);
      if (off === 0) return { items: [makeKnowledgeItem(1), makeKnowledgeItem(2)], next_offset: 2 };
      return { items: [makeKnowledgeItem(3)], next_offset: null };
    },
    detail: async () => {
      detailRequests.push("当前详情");
      throw new Error("当前版本不可见");
    },
    version: async (_pid: string, _id: string, version: string) => {
      detailRequests.push(version);
      return { id: version, version: 1, item: { title: "任务知识 3" }, candidate: { kind: "memory", content: "仍可读取的固定正文" } };
    },
    listCanvas: async (_cid: string, params: { offset?: number } = {}) => {
      const off = params.offset ?? 0;
      canvasOffsets.push(off);
      const makeTaskItem = (n: number): TaskKnowledgeItem => ({
        id: `tk-${n}`,
        project_id: "project-lazy",
        project_name: "Lazy Project",
        canvas_id: "canvas-lazy",
        kind: "memory" as const,
        logical_key: `tk-key-${n}`,
        ...(n === 2
          ? { pinned_content_missing: true, title: null, pinned_title: null }
          : { pinned_content_missing: false, title: `任务知识 ${n}`, pinned_title: `任务知识 ${n}` }),
        pinned_summary: null,
        pinned_version_id: `tv-${n}`,
        pinned_version: 1,
        pinned_content_sha256: "a".repeat(64),
        pinned_created_at: "2026-12-20T00:00:00.000Z",
        pinned_revoked_at: null,
        current_title: null,
        current_status: null,
        current_active_version_id: null,
        current_version: null,
        generation: null,
        updated_at: null,
        relations: ["used" as const],
        adopted: true,
        linked_at: "2026-12-20T00:00:00.000Z",
      });
      if (off === 0) return { items: [makeTaskItem(1), makeTaskItem(2)], next_offset: 2 };
      return { items: [makeTaskItem(3)], next_offset: null };
    },
  });

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const flush = async (ms = 0) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/project-lazy/knowledge"] },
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
    assert.deepEqual(offsets, [0]);
    assert.match(doc.body.textContent ?? "", /懒加载条目 1/);
    assert.match(doc.body.textContent ?? "", /懒加载条目 2/);
    assert.doesNotMatch(doc.body.textContent ?? "", /懒加载条目 3/);
    assert.ok(observerCallbacks.length >= 1, "knowledge catalog mounts infinite scroll observer");

    await act(async () => {
      observerCallbacks.at(-1)!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await flush();
    assert.deepEqual(offsets, [0, 2]);
    assert.match(doc.body.textContent ?? "", /懒加载条目 1/);
    assert.match(doc.body.textContent ?? "", /懒加载条目 3/);

    observerCallbacks.length = 0;
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(
            AuthProvider,
            null,
            createElement(TaskKnowledgeSection, { projectId: "project-lazy", canvasId: "canvas-lazy" }),
          ),
        ),
      );
    });
    await flush();
    assert.deepEqual(canvasOffsets, [0]);
    assert.match(doc.body.textContent ?? "", /任务知识 1/);
    assert.doesNotMatch(doc.body.textContent ?? "", /任务知识 3/);
    await act(async () => {
      observerCallbacks.at(-1)!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await flush();
    assert.deepEqual(canvasOffsets, [0, 2]);
    assert.match(doc.body.textContent ?? "", /任务知识 3/);

    // #2053 当前版本不可见时只读固定版本，切到原文缺失项后不得残留上一条的正文。
    const rows = [...doc.querySelectorAll("button")].filter((button) => button.textContent?.includes("任务固定 v1"));
    assert.equal(rows.length, 3);
    await act(async () => rows[2]!.click());
    assert.equal(doc.querySelector("[data-task-pinned-content]")?.textContent, "仍可读取的固定正文");
    assert.match(rows[1]!.textContent ?? "", /历史原文缺失或不可读/);
    await act(async () => rows[1]!.click());
    assert.deepEqual(detailRequests, ["tv-3"]);
    assert.equal(doc.querySelector("[data-task-pinned-content]"), null);
    assert.match(doc.querySelector("[aria-label='任务知识详情']")?.textContent ?? "", /历史原文缺失或不可读/);
    assert.equal(doc.querySelector("[role='alert']"), null);
  } finally {
    Object.assign(api, origApi);
    Object.assign(projectKnowledgeApi, origKnowledge);
    await act(async () => root.unmount());
    if (prevIO) Object.defineProperty(globalThis, "IntersectionObserver", prevIO);
    else Reflect.deleteProperty(globalThis, "IntersectionObserver");
    env.restore();
  }
});
