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
  assert.match(document.body.textContent ?? "", /翻页可补充候选/);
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
