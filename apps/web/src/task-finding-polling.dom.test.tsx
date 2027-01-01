import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { registerHooks } from "node:module";
import { act } from "react";
import { JSDOM } from "jsdom";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { api, type FindingSummary, type PageEnvelope } from "./api";
import { ApiRequestError } from "./login-error";
import { AuthProvider, RequireAuth } from "./auth";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";

async function setup(context: TestContext, paginated = false) {
  // Keep the actual task page and its requests. Graph/terminal rendering
  // belongs to separate browser flows and does not participate in these queries.
  const hooks = registerHooks({ load(url, options, nextLoad) {
    for (const name of ["CanvasView", "TerminalPanel"]) {
      if (url.endsWith(`/${name}.tsx`)) return { format: "module", source: `export function ${name}() { return null; }`, shortCircuit: true };
    }
    if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
    return nextLoad(url, options);
  } });
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  dom.window.Element.prototype.scrollIntoView = () => {};
  const replacements = {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import("react-dom/client");
  const { TaskCanvasPage } = await import("./pages/TaskCanvasPage");
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const original = { ...api };
  const findingCalls: Array<Parameters<typeof api.findingsPage>[0]> = [];
  let jobCalls = 0;
  let failFindings: boolean | "denied" = false;
  let failJobs = false;
  let findingId = "first-page-finding";
  const finding = (id: string): FindingSummary => ({
    id, title: id, project_id: "project-a", job_id: "job-a", node_id: null,
    fingerprint: id, severity: "high", profile: "security.vulnerability", category: null,
    tags_json: [], evidence_refs_json: [], scoring_json: {}, location: null, summary: null,
    verify_status: "pending", disposition: "open", created_at: "2026-01-01T00:00:00Z",
  });
  Object.assign(api, {
    authStatus: async () => ({ auth_required: false }),
    findingsPage: async (options: Parameters<typeof api.findingsPage>[0]): Promise<PageEnvelope<FindingSummary>> => {
      findingCalls.push(options);
      if (failFindings === "denied") throw new ApiRequestError({ method: "GET", path: "/findings", status: 403, serverMessage: "denied" });
      if (failFindings) throw new Error("findings unavailable");
      const more = paginated && !options?.after;
      return { items: [finding(options?.after ? "second-page-finding" : findingId)],
        after: options?.after ?? null, next_cursor: more ? "page-two" : null, has_more: more, watermark: "now", live: false };
    },
    jobsPage: async () => {
      jobCalls++;
      if (failJobs) throw new Error("jobs unavailable");
      return { items: [{ id: "job-a", project_id: "project-a", canvas_id: "task-a", type: "analyze",
        status: jobCalls > 2 ? "succeeded" : "pending", created_at: "2026-01-01T00:00:00Z", payload_json: {}, agent_snapshot_json: {} }],
      after: null, has_more: false, next_cursor: null };
    },
    factsPage: async () => ({ items: [], has_more: false, next_cursor: null }),
    factsSummary: async () => ({ canvas_id: "task-a", total: 0, verification_status: [], conflict_count: 0, latest_updated_at: null }),
    projectFindingsSummary: async () => ({
      project_id: "project-a", total: 0, project_total: 0, open_needs_human_count: 0, list_window: 500, truncated: false,
      profiles: [{ key: "only-after-page-50", count: 1 }], severity: [], verify_status: [], disposition: [], canvases: [],
    }),
    projectReports: async () => ({ tasks: [] }),
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const router = createMemoryRouter([{ path: "/projects/:projectId/tasks/:canvasId", element:
    <AuthProvider><RequireAuth><ConfirmDialogProvider><TaskCanvasPage /></ConfirmDialogProvider></RequireAuth></AuthProvider>,
  }], { initialEntries: ["/projects/project-a/tasks/task-a?tab=findings"] });
  const render = async () => { await act(async () => root.render(<RouterProvider router={router} />)); };
  const click = async (label: string) => {
    const button = Array.from(dom.window.document.querySelectorAll("button")).find(item => item.textContent?.includes(label));
    assert.ok(button, `${label} exists`);
    await act(async () => button.click());
  };
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    await act(async () => root.unmount());
    mounted = false;
  };
  context.after(async () => {
    await unmount();
    router.dispose();
    Object.assign(api, original);
    dom.window.close();
    context.mock.timers.reset();
    hooks.deregister();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  return { dom, router, render, click, unmount, findingCalls, jobs: () => jobCalls,
    failFindings: (value: boolean | "denied") => { failFindings = value; },
    failJobs: (value: boolean) => { failJobs = value; },
    findingId: (value: string) => { findingId = value; },
    tick: async () => { await act(async () => context.mock.timers.tick(5000)); },
  };
}

test("task page has one live default finding query and refreshes Jobs when findings fail", async context => {
  const env = await setup(context);
  await env.render();
  // The live first page also supplies relationship labels.
  assert.equal(env.findingCalls.length, 1);
  assert.equal(env.jobs(), 1);
  await env.tick();
  assert.equal(env.findingCalls.length, 2, "one periodic request, not two");
  env.failFindings(true);
  await env.tick();
  assert.equal(env.jobs(), 3);
  assert.match(env.dom.window.document.body.textContent!, /findings unavailable/);
  await env.click("任务运行");
  assert.match(env.dom.window.document.querySelector("tbody")!.textContent!, /已完成/);
  env.failFindings(false);
  env.failJobs(true);
  env.findingId("new-finding-while-jobs-fail");
  await env.click("任务发现");
  await env.tick();
  assert.match(env.dom.window.document.querySelector("tbody")!.textContent!, /new-finding-while-jobs-fail/);
  assert.match(env.dom.window.document.body.textContent!, /jobs unavailable/);
});

test("#2068 审计方向取任务汇总，已浏览标签在瞬时错误后保留，撤权时清空", async context => {
  const env = await setup(context, true);
  await env.render();
  const options = async (label: string) => {
    const doc = env.dom.window.document;
    const trigger = doc.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${label}"]`);
    assert.ok(trigger, label);
    await act(async () => trigger.click());
    const content = Array.from(doc.querySelectorAll('[role="option"]'), el => el.textContent).join(" ");
    await act(async () => trigger.click());
    return content;
  };
  assert.match(await options("审计方向"), /only-after-page-50/);
  assert.equal(env.findingCalls.length, 1);
  await env.click("下一页发现");
  await env.click("事实证据");
  assert.match(await options("关联 Finding"), /second-page-finding/);
  env.failFindings(true);
  await env.tick();
  assert.match(await options("关联 Finding"), /second-page-finding/);
  env.failFindings(false);
  await env.tick();
  assert.match(await options("关联 Finding"), /second-page-finding/);
  env.failFindings("denied");
  await env.tick();
  assert.doesNotMatch(await options("关联 Finding"), /second-page-finding|first-page-finding/);
});

test("task finding pagination preserves browser back and reuses the default first page", async context => {
  const env = await setup(context, true);
  await env.render();
  const firstPageCalls = env.findingCalls.filter(options => !options?.after).length;
  assert.equal(firstPageCalls, 1);
  await env.click("下一页发现");
  assert.equal(env.router.state.location.search.includes("cursor=page-two"), true);
  assert.match(env.dom.window.document.querySelector("tbody")!.textContent!, /second-page-finding/);
  const beforeBack = env.findingCalls.length;
  await act(async () => { await env.router.navigate(-1); });
  assert.equal(env.router.state.location.search.includes("cursor="), false);
  assert.match(env.dom.window.document.querySelector("tbody")!.textContent!, /first-page-finding/);
  assert.equal(env.findingCalls.length, beforeBack, "default view reuses its live query");
});

test("任务运行快速重复翻页时保留追加页，旧任务的恢复结果不写入新任务", async context => {
  const env = await setup(context);
  type Page = Awaited<ReturnType<typeof api.jobsPage>>;
  const page = (task: string, job: string, cursor: string | null): Page => ({
    items: [{ id: job, canvas_id: task, project_id: "project-a", type: job, status: "succeeded", created_at: "2026-01-01T00:00:00Z", priority: 0, error: null, started_at: null, finished_at: null }],
    after: null, next_cursor: cursor, has_more: cursor !== null, watermark: "now", live: false,
  });
  const requests: Array<{ scope: string; after: string | null; resolve: (page: Page) => void; reject: (error: Error) => void }> = [];
  context.mock.method(api, "jobsPage", (options: Parameters<typeof api.jobsPage>[0]) => {
    const scope = options?.canvas_id ?? "";
    const after = options?.after ?? null;
    if (requests.length === 0 && !after && scope === "task-a") {
      requests.push({ scope, after, resolve: () => {}, reject: () => {} });
      return Promise.resolve(page(scope, "initial-job", "old-cursor"));
    }
    if (scope === "task-b") return Promise.resolve(page(scope, "current-job", null));
    return new Promise<Page>((resolve, reject) => requests.push({ scope, after, resolve, reject }));
  });
  const oldCursor = () => new ApiRequestError({ method: "GET", path: "/jobs", status: 400, errorCode: "INVALID_CURSOR" });
  const rows = () => env.dom.window.document.querySelector("tbody")?.textContent ?? "";
  const more = () => [...env.dom.window.document.querySelectorAll("button")].find(button => button.textContent === "加载更多运行")!;
  await env.render();
  await env.click("任务运行");
  await act(async () => { const button = more(); button.click(); button.click(); });
  const duplicate = requests[2];
  if (duplicate) await act(async () => duplicate.reject(oldCursor()));
  const lateRecovery = duplicate ? requests[3] : undefined;
  await act(async () => requests[1].resolve(page("task-a", "appended-job", "next-cursor")));
  if (lateRecovery) await act(async () => lateRecovery.resolve(page("task-a", "stale-recovery-job", "stale-cursor")));
  assert.match(rows(), /appended-job/);
  assert.equal(duplicate, undefined);

  await env.click("加载更多运行");
  assert.deepEqual(requests.map(({ scope, after }) => [scope, after]), [["task-a", null], ["task-a", "old-cursor"], ["task-a", "next-cursor"]]);
  await act(async () => requests[2].reject(oldCursor()));
  assert.deepEqual([requests[3].scope, requests[3].after], ["task-a", null]);
  await act(async () => requests[3].reject(new Error("运行首页暂不可用")));
  assert.match(rows(), /appended-job/);
  assert.match(env.dom.window.document.body.textContent ?? "", /运行首页暂不可用/);
  await env.click("重试加载运行");
  assert.deepEqual([requests[4].scope, requests[4].after], ["task-a", null]);
  await act(async () => { await env.router.navigate("/projects/project-a/tasks/task-b?tab=jobs"); });
  await act(async () => requests[4].resolve(page("task-a", "stale-recovery-job", null)));
  assert.match(rows(), /current-job/);
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /stale-recovery-job|运行首页暂不可用/);
});

test("任务发现恢复旧游标时保留筛选和任务范围", async context => {
  const env = await setup(context);
  const findingsPage = api.findingsPage;
  context.mock.method(api, "findingsPage", (options: Parameters<typeof api.findingsPage>[0]) => {
    if (options?.after === "old-cursor") return Promise.reject(new ApiRequestError({ method: "GET", path: "/findings", status: 400, errorCode: "INVALID_CURSOR" }));
    return findingsPage(options);
  });
  await act(async () => { await env.router.navigate("/projects/project-a/tasks/task-a?tab=findings&severity=high&cursor=old-cursor"); });
  await env.render();
  assert.equal(env.router.state.location.search, "?tab=findings&severity=high");
  const filtered = env.findingCalls.filter(options => options?.severity);
  assert.deepEqual(filtered.map(options => [options?.canvas_id, options?.severity, options?.after]), [["task-a", "high", null]]);
  await env.tick();
  assert.equal(env.findingCalls.filter(options => options?.severity && !options.after).length, 2);
  assert.match(env.dom.window.document.querySelector("tbody")!.textContent!, /first-page-finding/);
});

test("事实筛选共用工具栏，清空四项不改其他视图参数，焦点返回首项", async context => {
  const env = await setup(context);
  const id = "10990000-1111-4222-8333-123456789abc";
  const route = "/projects/project-a/tasks/task-a?tab=facts&severity=high";
  await act(async () => { await env.router.navigate(`${route}&verification_status=verified&evidence_kind=test&finding_id=${id}&job_id=${id}`); });
  await env.render();
  const bar = env.dom.window.document.querySelector('[aria-label="事实证据筛选"]')!;
  const controls = bar.querySelectorAll('[role="combobox"]');
  assert.equal(controls.length, 4);
  assert.equal(bar.querySelectorAll('[data-selected]').length, 4);
  assert.match(controls[2].textContent ?? "", /已选 1 项/);
  assert.equal(bar.querySelector("output")?.textContent, "已加载 0 条");
  await env.click("清空筛选");
  assert.equal(env.router.state.location.search, "?tab=facts&severity=high");
  assert.equal(bar.querySelectorAll('[data-selected]').length, 0);
  assert.equal(env.dom.window.document.activeElement, controls[0]);
  assert.doesNotMatch(bar.textContent ?? "", /清空筛选/);
});

test("task relationship options retain discoveries displaced from the live first page", async context => {
  const env = await setup(context);
  await env.render();
  env.findingId("discovered-after-index-load");
  await env.tick();
  env.findingId("newer-first-page-finding");
  await env.tick();
  assert.doesNotMatch(env.dom.window.document.querySelector("tbody")!.textContent!, /discovered-after-index-load/);
  await env.click("事实证据");
  const selector = env.dom.window.document.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="关联 Finding"]');
  assert.ok(selector);
  await act(async () => selector.click());
  const options = Array.from(env.dom.window.document.querySelectorAll('[role="option"]'), option => option.textContent);
  for (const id of ["discovered-after-index-load", "newer-first-page-finding", "first-page-finding"]) {
    assert.ok(options.includes(`${id} · ${id.slice(0, 8)}`), `${id} remains available for relationships`);
  }
});

test("task detail checks retry retention before requesting destructive confirmation", async context => {
  const env = await setup(context);
  await env.render();
  await env.tick();
  await env.tick();
  context.mock.method(api, "taskRetryAvailability", async () => ({ allowed: false,
    error_code: "TASK_DELETE_KNOWLEDGE_RETAINED", retained_reason: "device_history", retained_kinds: ["device_lease"] }));
  let retried = 0;
  context.mock.method(api, "retryTask", async () => { retried++; return { id: "task-a", status: "pending" }; });
  const more = env.dom.window.document.querySelector<HTMLButtonElement>('[aria-label="更多"]');
  assert.ok(more);
  await act(async () => more.click());
  await env.click("重试任务");
  assert.equal(retried, 0);
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
  assert.match(env.dom.window.document.body.textContent ?? "", /设备使用历史.*下达任务/);
});

test("detail retry isolates A to B to A responses and keeps the current operation busy", async context => {
  const env = await setup(context);
  await env.render();
  await env.tick();
  await env.tick();
  const checks: Array<{ id: string; signal: AbortSignal; resolve: (value: { allowed: boolean }) => void }> = [];
  context.mock.method(api, "taskRetryAvailability", (id: string, signal?: AbortSignal) => new Promise<{ allowed: boolean }>(resolve => {
    assert.ok(signal);
    checks.push({ id, signal, resolve });
  }));
  const retried: string[] = [];
  context.mock.method(api, "retryTask", async (id: string) => { retried.push(id); return { id, status: "pending" }; });
  const retry = async () => {
    const more = env.dom.window.document.querySelector<HTMLButtonElement>('[aria-label="更多"]');
    assert.ok(more);
    assert.equal(more.disabled, false, "old task work does not keep this task busy");
    if (![...env.dom.window.document.querySelectorAll("button")].some(node => node.textContent?.trim() === "重试任务")) {
      await act(async () => more.click());
    }
    await env.click("重试任务");
  };
  await retry();
  await act(async () => { await env.router.navigate("/projects/project-a/tasks/task-b?tab=findings"); });
  await retry();
  assert.equal(checks[0].signal.aborted, true);
  await act(async () => checks[0].resolve({ allowed: true }));
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
  assert.equal(env.dom.window.document.querySelector<HTMLButtonElement>('[aria-label="更多"]')!.disabled, true, "late A completion leaves B busy");
  await act(async () => checks[1].resolve({ allowed: true }));
  assert.match(env.dom.window.document.querySelector('[role="alertdialog"]')?.textContent ?? "", /任务编号 task-b/);
  await act(async () => { await env.router.navigate("/projects/project-a/tasks/task-a?tab=findings"); });
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null, "switching tasks aborts the old confirmation");
  await retry();
  await act(async () => checks[2].resolve({ allowed: true }));
  assert.match(env.dom.window.document.querySelector('[role="alertdialog"]')?.textContent ?? "", /任务编号 task-a/);
  await env.click("清空并重试");
  assert.deepEqual(checks.map(check => check.id), ["task-a", "task-b", "task-a"]);
  assert.deepEqual(retried, ["task-a"]);
});

test("detail retry ignores a late check after unmount", async context => {
  const env = await setup(context);
  await env.render();
  await env.tick();
  await env.tick();
  let resolve!: (value: { allowed: boolean }) => void;
  context.mock.method(api, "taskRetryAvailability", () => new Promise<{ allowed: boolean }>(done => { resolve = done; }));
  let retried = 0;
  context.mock.method(api, "retryTask", async () => { retried++; return { id: "task-a", status: "pending" }; });
  await act(async () => env.dom.window.document.querySelector<HTMLButtonElement>('[aria-label="更多"]')!.click());
  await env.click("重试任务");
  await env.unmount();
  await act(async () => resolve({ allowed: true }));
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
  assert.equal(retried, 0);
});
