import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { api, type JobSummary } from "../api";
import { ApiRequestError } from "../login-error";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1/jobs",
    pretendToBeVisual: true,
  });
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({
    matches: true, addEventListener() {}, removeEventListener() {},
  }) });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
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

function makeJob(idx: number): JobSummary {
  const id = `job-${String(idx).padStart(3, "0")}`;
  return {
    id,
    project_id: "proj-1",
    project_name: "demo-project",
    canvas_id: `canvas-${idx}`,
    canvas_title: `任务 ${idx}`,
    type: "audit",
    role_name: "auditor",
    status: "succeeded",
    priority: 0,
    created_at: new Date(Date.UTC(2026, 11, 28, 8, 0, idx)).toISOString(),
    started_at: new Date(Date.UTC(2026, 11, 28, 8, 0, idx)).toISOString(),
    finished_at: new Date(Date.UTC(2026, 11, 28, 8, 0, idx + 10)).toISOString(),
    error: null,
  };
}

test("#1944 JobsPage 首屏立即渲染筛选结构，50 条数据分批展示，403 清空列表", async (t) => {
  const hooks = registerHooks({
    load(url, options, nextLoad) {
      if (url.endsWith("/LiveStream.tsx")) {
        return { format: "module", source: "export function LiveStream({ composer }) { return composer ?? null; } export const StreamView = LiveStream; export function recordsToStreamBlocks() { return []; }", shortCircuit: true };
      }
      if (url.endsWith("/TerminalPanel.tsx")) {
        return { format: "module", source: "export function TerminalPanel() { return null; }", shortCircuit: true };
      }
      if (url.endsWith(".css")) {
        return { format: "module", source: "export {};", shortCircuit: true };
      }
      return nextLoad(url, options);
    },
  });
  t.after(() => hooks.deregister());
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { ConfirmDialogProvider } = await import("../components/ConfirmDialog");
  const { JobsPage } = await import("./JobsPage");

  const root = createRoot(document.getElementById("root")!);
  t.after(async () => {
    await act(async () => root.unmount());
    env.restore();
  });

  const jobsPending = deferred<JobSummary[]>();
  t.mock.method(api, "projects", async () => []);
  const queries: Parameters<typeof api.jobsPage>[0][] = [];
  t.mock.method(api, "jobsPage", async (query: Parameters<typeof api.jobsPage>[0]) => {
    queries.push(query);
    if (queries.length === 4) return {
      actor_project_id: "proj-1", items: [makeJob(222)], next_cursor: null, has_more: false,
    };
    return query?.after
      ? { actor_project_id: null, items: [makeJob(201)], next_cursor: null, has_more: false }
      : { actor_project_id: null, items: await jobsPending.promise, next_cursor: "older", has_more: true };
  });

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/jobs?status=succeeded&project=proj-1&canvas=canvas-1"]}>
        <ConfirmDialogProvider>
          <JobsPage />
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
  });

  // 加载中立即渲染标题和筛选栏，且不得显示「队列为空」
  const loadingText = document.body.textContent ?? "";
  assert.match(loadingText, /调度队列/);
  assert.match(loadingText, /正在加载运行记录…/);
  assert.doesNotMatch(loadingText, /队列为空/);
  assert.doesNotMatch(loadingText, /共 0 条运行/);

  // 解析 50 条记录 -> 默认渲染 30 条 + 加载更多 / 显示全部按钮
  const fifty = Array.from({ length: 50 }, (_, i) => makeJob(i + 1));
  await act(async () => { jobsPending.resolve(fifty); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  assert.equal(document.querySelectorAll("tbody tr").length, 30);
  const loadMoreBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    (b.textContent ?? "").includes("加载更多（已显示 30 / 50 条）"),
  );
  assert.ok(loadMoreBtn, "应展示加载更多按钮");
  await act(async () => { loadMoreBtn.click(); });
  assert.equal(document.querySelectorAll("tbody tr").length, 50);

  assert.equal(queries[0]?.status, "succeeded");
  assert.equal(queries[0]?.project_id, "proj-1");
  assert.equal(queries[0]?.canvas_id, "canvas-1");
  assert.equal(queries[0]?.limit, 50);
  const pageButton = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label)!;
  await act(async () => pageButton("下一页").click());
  assert.equal(queries.at(-1)?.after, "older");
  assert.equal(queries.at(-1)?.status, "succeeded");
  assert.match(document.body.textContent ?? "", /任务 201/);
  await act(async () => pageButton("上一页").click());
  assert.equal(queries.at(-1)?.after, undefined);
  assert.doesNotMatch(document.body.textContent ?? "", /4000 条/);
  const canvasSelector = document.querySelector<HTMLButtonElement>('[aria-label="按任务画布筛选"]')!;
  assert.match(canvasSelector.textContent ?? "", /任务 1/);
  await act(async () => canvasSelector.click());
  assert.ok([...document.querySelectorAll('[role="option"]')].some(el => el.textContent?.includes("任务 201")),
    "上一页保留已经浏览过的历史候选项");
  await act(async () => canvasSelector.click());
  assert.equal(queries.length, 3, "补充筛选候选不额外加载历史页");

  // Same account and unchanged filters, successful response with a narrower project scope.
  await act(async () => pageButton("下一页").click());
  await act(async () => canvasSelector.click());
  const options = [...document.querySelectorAll('[role="option"]')].map(el => el.textContent).join(" ");
  assert.match(options, /任务 222/);
  assert.doesNotMatch(options, /任务 201|任务 50/);
  await act(async () => canvasSelector.click());

  // #2068 实际队列入口打开活动运行，翻过 200 条后连续多选，不丢焦点或重复打开详情。
  let projectLoads = 0, detailLoads = 0, summaryLoads = 0;
  const original = { ...api };
  t.after(() => { Object.assign(api, original); });
  Object.assign(api, {
    projects: async () => {
      projectLoads++;
      return [1, 2, 3].map(n => ({ id: "proj-" + n, name: "示例项目" + n }));
    },
    jobsPage: async (query: Parameters<typeof api.jobsPage>[0]) => {
      queries.push(query);
      if (query?.project_ids === "proj-1,proj-2") throw new Error("HTTP 503");
      const start = Number(query?.after ?? 0);
      const items = Array.from({ length: Math.min(50, 205 - start) }, (_, i) => makeJob(start + i + 1));
      if (start === 0) items[1] = { ...items[1]!, status: "failed" };
      const more = start + items.length < 205;
      return { actor_project_id: null, items, next_cursor: more ? String(start + items.length) : null, has_more: more };
    },
    rerunJobCurrent: async () => ({}),
    job: async () => {
      detailLoads++;
      return {
        job: { ...makeJob(1), status: "running", type: "explore", target_node_id: "node", payload_json: {}, agent_snapshot_json: {}, finished_at: null },
        events: [], findings: [], attempts: [], effects: [], broadcasts: [], usage: [], missing_modules: [],
        effect_reconciliation: { blocking_effects: [], usage_awaiting_verification: [] },
        dispatched_prompt: null, context_diagnostics: null, human_request: null,
      };
    },
    credentials: async () => [], authMe: async () => ({ authenticated: true, actor: { role: "operator", scopes: ["jobs:read"] } }),
    jobEvidence: async () => { throw new Error("404"); }, jobSession: async () => { throw new Error("404"); },
    jobStreamPage: async () => ({ items: [], has_more: false, next_cursor: null }),
    jobEventsPage: async () => ({ items: [], has_more: false, next_cursor: null }),
    canvasSummary: async () => {
      summaryLoads++;
      return { nodes: [{ id: "node", job_id: "job-001", node_type: "job" }] };
    },
  });
  await act(async () => root.render(
    <MemoryRouter key="multi" initialEntries={["/jobs"]}>
      <ConfirmDialogProvider><JobsPage /></ConfirmDialogProvider>
    </MemoryRouter>,
  ));
  assert.equal(summaryLoads, 0, "作业详情已有目标，不额外获取画布摘要");
  assert.equal("canvas" in api, false);
  const rerun = [...document.querySelectorAll<HTMLButtonElement>("tbody button")].find(b => b.textContent === "当前配置重跑");
  assert.ok(rerun);
  await act(async () => rerun.click());
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === "当前配置重跑");
  assert.ok(confirm);
  await act(async () => confirm.click());
  assert.match(document.body.textContent ?? "", /已按当前配置重新入队/);
  const beforeDrawer = queries.length;
  const openDetail = () => document.querySelector<HTMLElement>("tbody tr")!.click();
  await act(async () => openDetail());
  assert.equal(detailLoads, 1);
  assert.equal(queries.length, beforeDrawer);
  assert.match(document.body.textContent ?? "", /已按当前配置重新入队/);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭运行详情"]')!.click());
  assert.equal(queries.length, beforeDrawer);
  assert.match(document.body.textContent ?? "", /已按当前配置重新入队/);
  await act(async () => openDetail());
  const detailCount = detailLoads;
  for (let i = 1; i <= 4; i++) {
    await act(async () => pageButton("下一页").click());
    assert.equal(queries.at(-1)?.after, String(i * 50));
  }
  assert.match(document.body.textContent ?? "", /任务 205/);
  const selector = document.querySelector<HTMLButtonElement>('[aria-label="按项目筛选"]')!;
  await act(async () => selector.click());
  const focus = document.activeElement;
  assert.notEqual(focus, document.body);
  for (const n of [1, 2, 3]) {
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent?.includes("示例项目" + n));
    assert.ok(option);
    await act(async () => option.click());
    assert.equal(selector.getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement, focus);
    assert.equal(queries.at(-1)?.after, undefined);
    if (n === 2) assert.match(document.body.textContent ?? "", /HTTP 503/);
  }
  assert.equal(queries.at(-1)?.project_ids, "proj-1,proj-2,proj-3");
  assert.equal(projectLoads, 1);
  assert.equal(detailLoads, detailCount);
  assert.equal(summaryLoads, 0, "作业详情已有目标，不额外获取画布摘要");

  // 403 fail-closed 立即清空列表并提示无权
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/jobs"]}>
        <ConfirmDialogProvider>
          <JobsPage key="denied-check" />
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
  });
  t.mock.method(api, "jobsPage", async () => {
    throw new ApiRequestError({ method: "GET", path: "/jobs", status: 403, serverMessage: "denied" });
  });
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/jobs"]}>
        <ConfirmDialogProvider>
          <JobsPage key="denied-check-2" />
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  assert.match(document.body.textContent ?? "", /无权查看调度队列/);
  assert.doesNotMatch(document.body.textContent ?? "", /任务 50/);
});
