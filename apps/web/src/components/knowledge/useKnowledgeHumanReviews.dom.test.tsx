import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api } from "../../api";
import {
  projectKnowledgeApi,
  type KnowledgeDetail,
  type KnowledgeHumanReviewItem,
  type KnowledgeHumanReviewPage,
  type KnowledgeHumanReviewSummary,
  type KnowledgeItem,
  type KnowledgeVersion,
  type KnowledgeVersionDetail,
} from "../../ProjectKnowledgeApi";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSummary(partial: Partial<KnowledgeHumanReviewSummary> = {}): KnowledgeHumanReviewSummary {
  return {
    up: 0,
    down: 0,
    comment_count: 0,
    my_vote: null,
    my_comment: null,
    ...partial,
  };
}

function makeReview(partial: Partial<KnowledgeHumanReviewItem> & { id: string }): KnowledgeHumanReviewItem {
  return {
    actor_name: "审核员",
    vote: "up",
    comment: null,
    is_mine: false,
    created_at: "2026-12-21T00:00:00.000Z",
    updated_at: "2026-12-21T00:00:00.000Z",
    ...partial,
  };
}

async function mountKnowledgePage(
  context: test.TestContext,
  options: {
    initialPath: string;
    items: KnowledgeItem[];
    humanReviews: (
      projectId: string,
      itemId: string,
      query?: { limit?: number; offset?: number },
    ) => Promise<KnowledgeHumanReviewPage>;
    upsertHumanReview?: (
      projectId: string,
      itemId: string,
      body: { vote: "up" | "down"; comment?: string | null },
    ) => Promise<{ summary: KnowledgeHumanReviewSummary; review: KnowledgeHumanReviewItem }>;
    deleteHumanReview?: (
      projectId: string,
      itemId: string,
    ) => Promise<{ summary: KnowledgeHumanReviewSummary; removed: boolean }>;
  },
) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => (key === "deepsonar_api_token" ? "fixture-token" : null),
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  });

  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("../../auth");
  const { ProjectKnowledgePage } = await import("../../pages/ProjectKnowledgePage");

  const originalApi = { ...api };
  const originalKnowledge = { ...projectKnowledgeApi };

  const detailsById = new Map<string, KnowledgeDetail>();
  const versionsById = new Map<string, KnowledgeVersionDetail>();
  for (const item of options.items) {
    const version: KnowledgeVersion = {
      id: item.active_version_id ?? `${item.id}-v1`,
      version: 1,
      content_sha256: "a".repeat(64),
      creator_job_id: null,
      created_by_type: "human",
      created_by: "maintainer",
      revision_reason: null,
      sources_json: [],
      revoked_at: null,
      revoked_reason: null,
      created_at: "2026-12-21T00:00:00.000Z",
    };
    detailsById.set(item.id, {
      ...item,
      versions: [version],
      versions_next_offset: null,
      proposals: [],
      evaluations: [],
      usages: [],
    });
    versionsById.set(version.id, {
      ...version,
      item: { id: item.id, kind: item.kind, title: item.title, logical_key: item.logical_key },
      candidate: { kind: item.kind, content: `${item.title} 正文` },
    } as never);
  }

  Object.assign(api, {
    authStatus: async () => ({ auth_required: true }),
    authMe: async () => ({
      authenticated: true,
      auth_required: true,
      actor: {
        type: "api_token",
        id: "maintainer",
        name: "maintainer",
        role: "operator",
        scopes: ["projects:read", "projects:write"],
      },
    }),
    projects: async () => [],
    credentials: async () => [],
  });

  Object.assign(projectKnowledgeApi, {
    list: async () => ({ items: options.items, next_offset: null }),
    detail: async (_projectId: string, itemId: string) => {
      const found = detailsById.get(itemId);
      if (!found) throw new Error(`unknown item ${itemId}`);
      return found;
    },
    version: async (_projectId: string, _itemId: string, versionId: string) => {
      const found = versionsById.get(versionId);
      if (!found) throw new Error(`unknown version ${versionId}`);
      return found;
    },
    versionFeedback: async () => ({
      counts: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 },
      items: [],
      next_offset: null,
    }),
    grants: async () => [],
    humanReviews: options.humanReviews,
    upsertHumanReview: options.upsertHumanReview ?? (async () => ({
      summary: makeSummary({ up: 1, my_vote: "up" }),
      review: makeReview({ id: "rev-default", is_mine: true }),
    })),
    deleteHumanReview: options.deleteHumanReview ?? (async () => ({
      summary: makeSummary(),
      removed: true,
    })),
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  context.after(async () => {
    Object.assign(api, originalApi);
    Object.assign(projectKnowledgeApi, originalKnowledge);
    await act(async () => { root.unmount(); });
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });

  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [options.initialPath] },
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

  const byButton = (matcher: string | RegExp): HTMLButtonElement | undefined =>
    [...dom.window.document.querySelectorAll("button")].find((node) => {
      const text = node.textContent ?? "";
      return typeof matcher === "string" ? text.includes(matcher) : matcher.test(text);
    }) as HTMLButtonElement | undefined;

  const click = async (target: Element | null | undefined, label = "控件") => {
    assert.ok(target, `期望找到 ${label}`);
    await act(async () => {
      target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    await flush();
  };

  const openDetailsPanel = () => {
    const details = dom.window.document.querySelector("details.ds-disclosure") as HTMLDetailsElement | null;
    if (details) details.open = true;
  };

  const humanBarText = () => dom.window.document.querySelector("[aria-label='人工评价区']")?.textContent ?? "";
  const disclosureText = () => dom.window.document.querySelector("details.ds-disclosure")?.textContent ?? "";

  return { dom, flush, byButton, click, openDetailsPanel, humanBarText, disclosureText };
}

function makeBaseItems(): [KnowledgeItem, KnowledgeItem] {
  const itemA: KnowledgeItem = {
    id: "item-a",
    project_id: "proj-1",
    kind: "memory",
    logical_key: "kb-a",
    title: "条目 A 鉴权策略",
    keywords_json: ["auth"],
    status: "active",
    active_version_id: "ver-a",
    version: 1,
    content_sha256: "a".repeat(64),
    generation: 1,
    updated_at: "2026-12-21T02:00:00.000Z",
    human_reviews: makeSummary({ up: 5, down: 1, comment_count: 2, my_vote: "up", my_comment: "A 我的评语" }),
  };
  const itemB: KnowledgeItem = {
    id: "item-b",
    project_id: "proj-1",
    kind: "skill",
    logical_key: "kb-b",
    title: "条目 B 接口复现",
    keywords_json: ["api"],
    status: "active",
    active_version_id: "ver-b",
    version: 1,
    content_sha256: "b".repeat(64),
    generation: 1,
    updated_at: "2026-12-21T01:00:00.000Z",
    human_reviews: makeSummary({ up: 2, down: 0, comment_count: 1, my_vote: null, my_comment: null }),
  };
  return [itemA, itemB];
}

test("late loadMore success and failure from item A never corrupt item B reviews, counts or pagination", async (context) => {
  const [itemA, itemB] = makeBaseItems();
  const aPage2Success = deferred<KnowledgeHumanReviewPage>();
  const aPage2Failure = deferred<KnowledgeHumanReviewPage>();
  let aPage2Calls = 0;
  const bPageCalls: number[] = [];

  const env = await mountKnowledgePage(context, {
    initialPath: "/projects/proj-1/knowledge?item=item-a",
    items: [itemA, itemB],
    humanReviews: async (_projectId, itemId, query) => {
      const offset = query?.offset ?? 0;
      if (itemId === "item-a" && offset === 0) {
        return {
          summary: makeSummary({ up: 5, down: 1, comment_count: 2, my_vote: "up", my_comment: "A 我的评语" }),
          items: [makeReview({ id: "a-1", comment: "A 第一页评语", is_mine: true })],
          next_offset: 20,
        };
      }
      if (itemId === "item-a" && offset === 20) {
        aPage2Calls += 1;
        return aPage2Calls === 1 ? aPage2Success.promise : aPage2Failure.promise;
      }
      if (itemId === "item-b" && offset === 0) {
        bPageCalls.push(0);
        return {
          summary: makeSummary({ up: 2, down: 0, comment_count: 1 }),
          items: [makeReview({ id: "b-1", comment: "B 第一页评语" })],
          next_offset: 20,
        };
      }
      if (itemId === "item-b" && offset === 20) {
        bPageCalls.push(20);
        return {
          summary: makeSummary({ up: 2, down: 0, comment_count: 2 }),
          items: [makeReview({ id: "b-2", comment: "B 第二页评语" })],
          next_offset: null,
        };
      }
      throw new Error(`unexpected humanReviews(${itemId}, ${offset})`);
    },
  });

  env.openDetailsPanel();
  assert.match(env.disclosureText(), /A 第一页评语/u);

  // 在条目 A 触发加载更多，然后立即切到条目 B。
  await env.click(env.byButton("加载更多人工评价"), "条目 A 加载更多按钮");
  await env.click(env.byButton("条目 B 接口复现"), "切换到条目 B");
  env.openDetailsPanel();
  assert.match(env.humanBarText(), /赞2/u);
  assert.match(env.disclosureText(), /B 第一页评语/u);
  assert.ok(env.byButton("加载更多人工评价"), "条目 B 必须保留自己的分页按钮");

  // 条目 A 的加载更多迟到成功：不得污染 B 的票数、评论与翻页位置。
  await act(async () => {
    aPage2Success.resolve({
      summary: makeSummary({ up: 99, down: 9, comment_count: 5 }),
      items: [makeReview({ id: "a-2", comment: "A 迟到第二页评语" })],
      next_offset: null,
    });
  });
  await env.flush();

  assert.match(env.humanBarText(), /赞2/u, "A 迟到分页成功不得改写 B 票数");
  assert.doesNotMatch(env.humanBarText(), /99/u);
  assert.match(env.disclosureText(), /B 第一页评语/u);
  assert.doesNotMatch(env.disclosureText(), /A 迟到第二页评语/u);
  assert.ok(env.byButton("加载更多人工评价"), "A 迟到分页返回 null 不得清空 B 的翻页位置");

  // 切回 A 再触发一次会失败的加载更多，切到 B 后让 A 失败：不得影响 B，且 B 仍可继续翻页。
  await env.click(env.byButton("条目 A 鉴权策略"), "切回条目 A");
  env.openDetailsPanel();
  await env.click(env.byButton("加载更多人工评价"), "条目 A 第二次加载更多");
  await env.click(env.byButton("条目 B 接口复现"), "再次切到条目 B");
  env.openDetailsPanel();

  await act(async () => {
    aPage2Failure.reject(new Error("A 分页失败"));
  });
  await env.flush();

  assert.equal(env.dom.window.document.querySelector("[aria-label='人工评价区'] [role='alert']"), null);
  assert.match(env.disclosureText(), /B 第一页评语/u);

  await env.click(env.byButton("加载更多人工评价"), "条目 B 加载更多");
  assert.ok(bPageCalls.includes(20), "B 自己的加载更多必须仍可用");
  assert.match(env.disclosureText(), /B 第二页评语/u);
});

test("late saveReview, toggleVote failure and post-save reload from item A never pollute item B", async (context) => {
  const [itemA, itemB] = makeBaseItems();
  const aSaveDeferred = deferred<{ summary: KnowledgeHumanReviewSummary; review: KnowledgeHumanReviewItem }>();
  const aFailVoteDeferred = deferred<{ summary: KnowledgeHumanReviewSummary; review: KnowledgeHumanReviewItem }>();
  const aReloadSuccessDeferred = deferred<KnowledgeHumanReviewPage>();
  const aReloadFailDeferred = deferred<KnowledgeHumanReviewPage>();
  let aUpsertCalls = 0;
  let aFirstPageCalls = 0;

  const env = await mountKnowledgePage(context, {
    initialPath: "/projects/proj-1/knowledge?item=item-a",
    items: [itemA, itemB],
    humanReviews: async (_projectId, itemId, query) => {
      const offset = query?.offset ?? 0;
      if (itemId === "item-a" && offset === 0) {
        aFirstPageCalls += 1;
        if (aFirstPageCalls === 1) {
          return {
            summary: makeSummary({ up: 5, down: 1, comment_count: 1, my_vote: null, my_comment: null }),
            items: [makeReview({ id: "a-init", comment: "A 初始评语" })],
            next_offset: null,
          };
        }
        if (aFirstPageCalls === 3) return aReloadSuccessDeferred.promise;
        if (aFirstPageCalls === 5) return aReloadFailDeferred.promise;
        return {
          summary: makeSummary({ up: 5, down: 1, comment_count: 1, my_vote: null, my_comment: null }),
          items: [makeReview({ id: `a-p-${aFirstPageCalls}`, comment: "A 初始评语" })],
          next_offset: null,
        };
      }
      return {
        summary: makeSummary({ up: 2, down: 0, comment_count: 1, my_vote: null, my_comment: null }),
        items: [makeReview({ id: "b-1", comment: "B 原始评语" })],
        next_offset: 20,
      };
    },
    upsertHumanReview: async (_projectId, _itemId, body) => {
      aUpsertCalls += 1;
      if (aUpsertCalls === 1) return aSaveDeferred.promise;
      if (aUpsertCalls === 2) return aFailVoteDeferred.promise;
      return {
        summary: makeSummary({ up: 6, down: 1, comment_count: 2, my_vote: body.vote, my_comment: body.comment ?? null }),
        review: makeReview({ id: `a-rev-${aUpsertCalls}`, vote: body.vote, comment: body.comment ?? null, is_mine: true }),
      };
    },
  });

  // 场景 1：A 发起 saveReview 后切到 B 并打开 B 的评语编辑器；A 迟到成功不得改 B 票数、提示或关掉 B 的编辑器。
  await env.click(env.byButton("写评语"), "打开 A 评语编辑器");
  const aTextarea = env.dom.window.document.querySelector("textarea[aria-label='人工评语']") as HTMLTextAreaElement;
  assert.ok(aTextarea);
  await act(async () => {
    Object.getOwnPropertyDescriptor(env.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(aTextarea, "A 新评语");
    aTextarea.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
  });
  await env.click(env.byButton("保存评价"), "提交 A 评语");

  await env.click(env.byButton("条目 B 接口复现"), "切到 B");
  await env.click(env.byButton("写评语"), "打开 B 评语编辑器");
  const bTextarea = env.dom.window.document.querySelector("textarea[aria-label='人工评语']") as HTMLTextAreaElement;
  assert.ok(bTextarea);
  await act(async () => {
    Object.getOwnPropertyDescriptor(env.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(bTextarea, "B 草稿");
    bTextarea.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
  });

  const beforeLateResolveCalls = aFirstPageCalls;
  await act(async () => {
    aSaveDeferred.resolve({
      summary: makeSummary({ up: 8, down: 0, comment_count: 3, my_vote: "up", my_comment: "A 新评语" }),
      review: makeReview({ id: "a-saved", comment: "A 新评语", is_mine: true }),
    });
  });
  await env.flush();

  assert.equal(aFirstPageCalls, beforeLateResolveCalls, "切走后的 A 保存成功不得再触发 A 首屏刷新");
  assert.match(env.humanBarText(), /赞2/u);
  assert.equal(env.dom.window.document.querySelector("[aria-label='人工评价区'] [role='status']"), null, "不得在 B 显示 A 的保存提示");
  const stillOpenBTextarea = env.dom.window.document.querySelector("textarea[aria-label='人工评语']") as HTMLTextAreaElement | null;
  assert.ok(stillOpenBTextarea, "A 迟到保存成功不得关闭 B 正在编辑的评语框");
  assert.equal(stillOpenBTextarea!.value, "B 草稿");

  // 场景 2：A 发起点赞后切到 B；A 迟到失败不得在 B 弹出错误提示。
  await env.click(env.byButton("条目 A 鉴权策略"), "切回 A");
  await env.click(env.dom.window.document.querySelector("button[aria-label^='人工点赞']"), "A 点赞（将失败）");
  await env.click(env.byButton("条目 B 接口复现"), "切到 B");

  await act(async () => {
    aFailVoteDeferred.reject(new Error("A 服务超时"));
  });
  await env.flush();

  assert.equal(env.dom.window.document.querySelector("[aria-label='人工评价区'] [role='alert']"), null, "A 迟到失败不得污染 B 错误提示");
  assert.match(env.humanBarText(), /赞2/u);

  // 场景 3：A 保存成功后进入 reloadFirstPage 期间切到 B；迟到 reload 成功不得覆盖 B。
  await env.click(env.byButton("条目 A 鉴权策略"), "切回 A 触发 reload 成功竞态");
  await env.click(env.dom.window.document.querySelector("button[aria-label^='人工点赞']"), "A 点赞进入 reload");
  await env.click(env.byButton("条目 B 接口复现"), "在 A reload 期间切到 B");
  env.openDetailsPanel();

  await act(async () => {
    aReloadSuccessDeferred.resolve({
      summary: makeSummary({ up: 77, down: 3, comment_count: 4 }),
      items: [makeReview({ id: "a-reloaded", comment: "A 迟到刷新评语" })],
      next_offset: null,
    });
  });
  await env.flush();

  assert.match(env.humanBarText(), /赞2/u, "A 迟到 reload 成功不得改写 B 票数");
  assert.match(env.disclosureText(), /B 原始评语/u);
  assert.doesNotMatch(env.disclosureText(), /A 迟到刷新评语/u);
  assert.ok(env.byButton("加载更多人工评价"), "A 迟到 reload 成功不得覆盖 B 翻页位置");

  // 场景 4：A 保存成功后进入 reloadFirstPage 期间切到 B；迟到 reload 失败不得用 A 的 fallbackSummary 覆盖 B。
  await env.click(env.byButton("条目 A 鉴权策略"), "切回 A 触发 reload 失败竞态");
  await env.click(env.dom.window.document.querySelector("button[aria-label^='人工点赞']"), "A 点赞进入失败 reload");
  await env.click(env.byButton("条目 B 接口复现"), "在 A 失败 reload 期间切到 B");

  await act(async () => {
    aReloadFailDeferred.reject(new Error("reload 失败"));
  });
  await env.flush();

  assert.match(env.humanBarText(), /赞2/u, "A 迟到 reload 失败不得把 A 的 fallbackSummary 写到 B");
  assert.doesNotMatch(env.humanBarText(), /赞6/u);
});

test("late retractReview under human_up sort and stale pre-mutation loadMore on same item never revert state", async (context) => {
  const [itemA, itemB] = makeBaseItems();
  const aRetractSuccess = deferred<{ summary: KnowledgeHumanReviewSummary; removed: boolean }>();
  const aRetractFailure = deferred<{ summary: KnowledgeHumanReviewSummary; removed: boolean }>();
  const bStaleLoadMore = deferred<KnowledgeHumanReviewPage>();
  let retractCalls = 0;
  let bFirstPageCalls = 0;
  let bVoted = false;

  const env = await mountKnowledgePage(context, {
    initialPath: "/projects/proj-1/knowledge?item=item-a&sort=human_up&order=desc",
    items: [itemA, itemB],
    humanReviews: async (_projectId, itemId, query) => {
      const offset = query?.offset ?? 0;
      if (itemId === "item-a") {
        return {
          summary: makeSummary({ up: 5, down: 1, comment_count: 1, my_vote: "up", my_comment: "A 我的评语" }),
          items: [makeReview({ id: "a-1", comment: "A 评语", is_mine: true })],
          next_offset: null,
        };
      }
      if (offset === 20) return bStaleLoadMore.promise;
      bFirstPageCalls += 1;
      return bVoted
        ? {
            summary: makeSummary({ up: 3, down: 0, comment_count: 1, my_vote: "up" }),
            items: [makeReview({ id: "b-new", comment: "B 点赞后首屏评语", is_mine: true })],
            next_offset: null,
          }
        : {
            summary: makeSummary({ up: 2, down: 0, comment_count: 1, my_vote: null }),
            items: [makeReview({ id: "b-1", comment: "B 初始首屏评语" })],
            next_offset: 20,
          };
    },
    deleteHumanReview: async () => {
      retractCalls += 1;
      return retractCalls === 1 ? aRetractSuccess.promise : aRetractFailure.promise;
    },
    upsertHumanReview: async () => {
      bVoted = true;
      return {
        summary: makeSummary({ up: 3, down: 0, comment_count: 1, my_vote: "up" }),
        review: makeReview({ id: "b-new", vote: "up", comment: "B 点赞后首屏评语", is_mine: true }),
      };
    },
  });

  // 场景 1：在 sort=human_up 下于 A 点击撤回评价后切到 B；A 迟到成功仅重排列表，不得清空或覆写 B 状态。
  await env.click(env.byButton("撤回评价"), "A 撤回评价");
  await env.click(env.byButton("条目 B 接口复现"), "切到 B");
  env.openDetailsPanel();
  const bCallsBeforeARetract = bFirstPageCalls;

  await act(async () => {
    aRetractSuccess.resolve({
      summary: makeSummary({ up: 4, down: 1, comment_count: 0, my_vote: null, my_comment: null }),
      removed: true,
    });
  });
  await env.flush();

  assert.equal(bFirstPageCalls, bCallsBeforeARetract, "A 迟到撤回触发列表重排时不得重置 B 的评价明细");
  assert.match(env.humanBarText(), /赞2/u);
  assert.equal(env.dom.window.document.querySelector("[aria-label='人工评价区'] [role='status']"), null, "不得在 B 显示 A 的撤回提示");
  assert.ok(env.byButton("加载更多人工评价"), "B 的翻页位置必须保持");

  // 场景 2：A 撤回评价迟到失败后不得污染 B 错误提示。
  await env.click(env.byButton("条目 A 鉴权策略"), "切回 A");
  await env.click(env.byButton("撤回评价"), "A 第二次撤回评价（将失败）");
  await env.click(env.byButton("条目 B 接口复现"), "再次切到 B");
  env.openDetailsPanel();

  await act(async () => {
    aRetractFailure.reject(new Error("A 撤回失败"));
  });
  await env.flush();

  assert.equal(env.dom.window.document.querySelector("[aria-label='人工评价区'] [role='alert']"), null);

  // 场景 3：同一条目 B 上先点加载更多，再立即点赞完成首屏刷新；早前的加载更多迟到返回不得覆盖新状态。
  await env.click(env.byButton("加载更多人工评价"), "B 发起旧翻页请求");
  await env.click(env.dom.window.document.querySelector("button[aria-label^='人工点赞']"), "B 点赞刷新首屏");
  assert.match(env.humanBarText(), /赞3/u);
  assert.match(env.disclosureText(), /B 点赞后首屏评语/u);
  assert.equal(env.byButton("加载更多人工评价"), undefined);

  await act(async () => {
    bStaleLoadMore.resolve({
      summary: makeSummary({ up: 2, down: 0, comment_count: 1, my_vote: null }),
      items: [makeReview({ id: "b-old-p2", comment: "B 旧分页迟到评语" })],
      next_offset: 40,
    });
  });
  await env.flush();

  assert.match(env.humanBarText(), /赞3/u, "同条目变更前的旧分页迟到不得回退票数");
  assert.match(env.disclosureText(), /B 点赞后首屏评语/u);
  assert.doesNotMatch(env.disclosureText(), /B 旧分页迟到评语/u);
  assert.equal(env.byButton("加载更多人工评价"), undefined, "旧分页迟到不得恢复旧翻页位置");
});
