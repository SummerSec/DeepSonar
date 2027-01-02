import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { registerHooks } from "node:module";
import { act } from "react";
import { JSDOM } from "jsdom";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import {
  api,
  TaskReportUnavailableError,
  type FactSummary,
  type PageEnvelope,
  type ProjectReportAggregation,
  type TaskReport,
} from "./api";
import { AuthProvider, RequireAuth } from "./auth";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
}

function createDeferred<T>(signal?: AbortSignal): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  signal?.addEventListener("abort", () => {
    const err = new Error("Aborted");
    err.name = "AbortError";
    reject(err);
  }, { once: true });
  return { promise, resolve, reject, signal };
}

function makeReport(projectId: string, canvasId: string, version: number, status: TaskReport["status"] = "succeeded"): TaskReport {
  return {
    id: `${canvasId}-report-v${version}`,
    canvas_id: canvasId,
    project_id: projectId,
    version,
    report_job_id: null,
    status,
    input_uri: "input.json",
    input_sha256: `sha256-v${version}-0000000000`,
    summary_json: {
      confirmed_count: version,
      excluded_count: 0,
      confirmed_by_severity: { high: version },
      generated_at: "2026-12-28T00:00:00Z",
    },
    markdown_uri: null,
    markdown_sha256: null,
    sarif_uri: null,
    sarif_sha256: null,
    error: null,
    created_at: "2026-12-28T00:00:00Z",
    updated_at: "2026-12-28T00:00:00Z",
  };
}

function makeAggregation(projectId: string, canvasId: string, reports: TaskReport[]): ProjectReportAggregation {
  return {
    project_id: projectId,
    tasks: reports.length > 0 ? [{
      canvas_id: canvasId,
      title: `任务 ${canvasId}`,
      kind: "standard",
      status: "succeeded",
      created_at: "2026-12-28T00:00:00Z",
      archived_at: null,
      task_reports: reports,
      finding_reports: [],
    }] : [],
  };
}

function makeFact(canvasId: string, id: string, title: string): FactSummary {
  return {
    id,
    canvas_id: canvasId,
    title,
    description: title,
    verification_status: "unverified",
    job_id: null,
    created_at: "2026-12-28T00:00:00Z",
    updated_at: "2026-12-28T00:00:00Z",
    verification: null,
    finding: null,
    job: null,
    usage: {
      kind: "observation",
      finding_usage: "none",
      used_by_finding_ids: [],
      used_by_findings_truncated: false,
      attention_required: false,
      reasons: [],
      next_action: "none",
      report_quantity_gate: false,
      integrity: {
        status: "not_applicable",
        blockers: [],
      },
    },
  };
}

function makeHttpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

async function setupDom(context: TestContext) {
  const hooks = registerHooks({
    load(url, options, nextLoad) {
      if (url.endsWith("/CanvasView.tsx")) {
        return {
          format: "module",
          source: `import { useEffect } from "react";
export function CanvasView({ canvasId, onData }) {
  useEffect(() => {
    let alive = true;
    Promise.resolve().then(() => {
      if (!alive) return;
      onData?.({
        canvas: { id: canvasId, title: canvasId, status: "running", target_json: {}, created_at: "2026-01-01T00:00:00Z" },
        nodes: [],
        edges: [],
      });
    });
    return () => { alive = false; };
  }, [canvasId, onData]);
  return null;
}`,
          shortCircuit: true,
        };
      }
      if (url.endsWith("/TerminalPanel.tsx")) {
        return { format: "module", source: "export function TerminalPanel() { return null; }", shortCircuit: true };
      }
      if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
      return nextLoad(url, options);
    },
  });
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  dom.window.Element.prototype.scrollIntoView = () => {};
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const { TaskCanvasPage } = await import("./pages/TaskCanvasPage");
  const { ReportPanel } = await import("./ReportPanel");
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const original = { ...api };

  Object.assign(api, {
    authStatus: async () => ({ auth_required: false }),
    authMe: async () => ({ auth_required: false, authenticated: true, actor: null, user: null }),
    findingsPage: async () => ({ items: [], after: null, next_cursor: null, has_more: false, watermark: "now", live: false }),
    jobsPage: async () => ({ items: [], after: null, next_cursor: null, has_more: false, watermark: "now", live: false }),
    factsPage: async () => ({ items: [], after: null, next_cursor: null, has_more: false, watermark: "now", live: false }),
    factsSummary: async () => ({ canvas_id: "task-a", total: 0, verification_status: [], conflict_count: 0, latest_updated_at: null }),
    projectFindingsSummary: async () => ({
      project_id: "project-a", total: 0, project_total: 0, open_needs_human_count: 0, list_window: 500, truncated: false,
      profiles: [], severity: [], verify_status: [], disposition: [], canvases: [],
    }),
    projectReports: async () => ({ project_id: "project-a", tasks: [] }),
    canvasReport: async () => {
      throw new TaskReportUnavailableError({
        reason: "root_not_ready", root_status: "active", min_verify_severity: null, blockers: [], blocking_findings: [],
      });
    },
    reportCitations: async () => ({ recorded: true, items: [] }),
    reportMarkdown: async () => "# report",
    projectKnowledgeEntries: async () => [],
  });

  const root = createRoot(dom.window.document.getElementById("root")!);
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    await act(async () => root.unmount());
    mounted = false;
  };
  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  };
  const advance = async (ms: number) => {
    await act(async () => {
      context.mock.timers.tick(ms);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  };

  context.after(async () => {
    await unmount();
    Object.assign(api, original);
    dom.window.close();
    context.mock.timers.reset();
    hooks.deregister();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });

  return { dom, root, TaskCanvasPage, ReportPanel, unmount, flush, advance };
}

test("工作台报告摘要：6s 慢响应串行不重叠、暂态错误保留上次数据、切换与卸载中止请求、403 立即清空", async (context) => {
  const env = await setupDom(context);
  const requests: Array<{ projectId: string; canvasId: string; deferred: Deferred<ProjectReportAggregation> }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  api.projectReports = (projectId, opts, signal) => {
    const deferred = createDeferred<ProjectReportAggregation>(signal);
    requests.push({ projectId, canvasId: opts?.canvas_id ?? "", deferred });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    deferred.promise.finally(() => { inFlight -= 1; }).catch(() => {});
    return deferred.promise;
  };

  const router = createMemoryRouter([{
    path: "/projects/:projectId/tasks/:canvasId",
    element: (
      <AuthProvider><RequireAuth><ConfirmDialogProvider><env.TaskCanvasPage /></ConfirmDialogProvider></RequireAuth></AuthProvider>
    ),
  }], { initialEntries: ["/projects/project-a/tasks/task-a?tab=overview"] });
  context.after(() => router.dispose());

  await act(async () => env.root.render(<RouterProvider router={router} />));
  await env.flush();
  assert.equal(requests.length, 1);
  assert.equal(maxInFlight, 1);

  // 5s 后第 1 轮仍在途（未取消、未叠发）
  await env.advance(5000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].deferred.signal?.aborted, false);

  // 6s 时第 1 轮成功返回 v1
  await env.advance(1000);
  await act(async () => requests[0].deferred.resolve(makeAggregation("project-a", "task-a", [makeReport("project-a", "task-a", 1)])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /v1/);

  // 结算后 4s 不触发，满 5s 才发起第 2 轮
  await env.advance(4000);
  assert.equal(requests.length, 1);
  await env.advance(1000);
  assert.equal(requests.length, 2);

  // 第 2 轮暂态 500：保留 v1 并提示错误
  await act(async () => requests[1].deferred.reject(makeHttpError(500, "temporary report error")));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /v1/);
  assert.match(env.dom.window.document.body.textContent ?? "", /报告状态刷新失败/);

  // 第 3 轮恢复成功 v2：清除错误并更新
  await env.advance(5000);
  assert.equal(requests.length, 3);
  await act(async () => requests[2].deferred.resolve(makeAggregation("project-a", "task-a", [makeReport("project-a", "task-a", 2)])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /v2/);
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /报告状态刷新失败/);

  // 第 4 轮在途时切换画布：旧请求立即中止且迟到结果不回写
  await env.advance(5000);
  assert.equal(requests.length, 4);
  await act(async () => { await router.navigate("/projects/project-a/tasks/task-b?tab=overview"); });
  await env.flush();
  assert.equal(requests[3].deferred.signal?.aborted, true);
  assert.equal(requests.length, 5);
  assert.equal(requests[4].canvasId, "task-b");
  await act(async () => requests[4].deferred.resolve(makeAggregation("project-a", "task-b", [makeReport("project-a", "task-b", 9)])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /v9/);

  // 第 6 轮返回 403：立即清空报告并停止后续轮询
  await env.advance(5000);
  assert.equal(requests.length, 6);
  await act(async () => requests[5].deferred.reject(makeHttpError(403, "forbidden")));
  await env.flush();
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /v9/);
  assert.match(env.dom.window.document.body.textContent ?? "", /无权查看任务报告/);
  await env.advance(15000);
  assert.equal(requests.length, 6, "403 stops further polling");
  assert.equal(maxInFlight, 1);
});

test("工作台事实列表：6s 慢响应串行更新、保留分页、暂态错误保留已加载数据、筛选切换中止旧请求、403 清空", async (context) => {
  const env = await setupDom(context);
  const requests: Array<{ canvasId: string; after: string | null; jobId?: string; deferred: Deferred<PageEnvelope<FactSummary>> }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  api.factsPage = (canvasId, opts, signal) => {
    const deferred = createDeferred<PageEnvelope<FactSummary>>(signal);
    requests.push({ canvasId, after: opts?.after ?? null, jobId: opts?.job_id?.[0], deferred });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    deferred.promise.finally(() => { inFlight -= 1; }).catch(() => {});
    return deferred.promise;
  };

  const router = createMemoryRouter([{
    path: "/projects/:projectId/tasks/:canvasId",
    element: (
      <AuthProvider><RequireAuth><ConfirmDialogProvider><env.TaskCanvasPage /></ConfirmDialogProvider></RequireAuth></AuthProvider>
    ),
  }], { initialEntries: ["/projects/project-a/tasks/task-a?tab=facts"] });
  context.after(() => router.dispose());

  await act(async () => env.root.render(<RouterProvider router={router} />));
  await env.flush();
  assert.equal(requests.length, 1);

  // 5s 后首轮仍在途，未取消
  await env.advance(5000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].deferred.signal?.aborted, false);

  // 6s 完成并带有下一页游标
  await env.advance(1000);
  await act(async () => requests[0].deferred.resolve({
    items: [makeFact("task-a", "fact-1", "事实一")],
    after: null,
    next_cursor: "cursor-2",
    has_more: true,
    watermark: "w1",
    live: false,
  }));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /事实一/);

  // 翻页加载第 2 页
  const loadMore = [...env.dom.window.document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("加载更多事实"));
  assert.ok(loadMore);
  await act(async () => loadMore.click());
  await env.flush();
  assert.equal(requests[1].after, "cursor-2");
  await act(async () => requests[1].deferred.resolve({
    items: [makeFact("task-a", "fact-2", "事实二")],
    after: "cursor-2",
    next_cursor: null,
    has_more: false,
    watermark: "w2",
    live: false,
  }));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /事实一/);
  assert.match(env.dom.window.document.body.textContent ?? "", /事实二/);

  // 结算后 5s 发起下一轮首页刷新，模拟 500 暂态失败：保留已有两行并提示错误
  await env.advance(5000);
  assert.equal(requests.length, 3);
  await act(async () => requests[2].deferred.reject(makeHttpError(500, "facts temporarily down")));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /事实一/);
  assert.match(env.dom.window.document.body.textContent ?? "", /事实二/);
  assert.match(env.dom.window.document.body.textContent ?? "", /事实刷新失败（已保留上次数据）/);

  // 下一轮首页刷新成功：保留已翻出的事实二，并清除错误提示
  await env.advance(5000);
  assert.equal(requests.length, 4);
  await act(async () => requests[3].deferred.resolve({
    items: [makeFact("task-a", "fact-1", "事实一-更新")],
    after: null,
    next_cursor: "cursor-2",
    has_more: true,
    watermark: "w3",
    live: false,
  }));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /事实一-更新/);
  assert.match(env.dom.window.document.body.textContent ?? "", /事实二/);
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /事实刷新失败/);

  // 切换筛选条件：中止在途请求，且旧响应被忽略
  const filterJobId = "10990000-1111-4222-8333-123456789abc";
  await env.advance(5000);
  assert.equal(requests.length, 5);
  await act(async () => { await router.navigate(`/projects/project-a/tasks/task-a?tab=facts&job_id=${filterJobId}`); });
  await env.flush();
  assert.equal(requests[4].deferred.signal?.aborted, true);
  assert.equal(requests.length, 6);
  assert.equal(requests[5].jobId, filterJobId);
  await act(async () => requests[5].deferred.resolve({
    items: [makeFact("task-a", "fact-filtered", "筛选后事实")],
    after: null,
    next_cursor: null,
    has_more: false,
    watermark: "w4",
    live: false,
  }));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /筛选后事实/);

  // 返回 403：立即清空事实并停止轮询
  await env.advance(5000);
  assert.equal(requests.length, 7);
  await act(async () => requests[6].deferred.reject(makeHttpError(403, "forbidden")));
  await env.flush();
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /筛选后事实/);
  assert.match(env.dom.window.document.body.textContent ?? "", /无权查看事实证据/);
  await env.advance(15000);
  assert.equal(requests.length, 7);
  assert.equal(maxInFlight, 1);
});

test("ReportPanel：6s 慢响应采纳首轮结果、保留用户选定历史版本、切换 project/canvas 重置、403 清空", async (context) => {
  const env = await setupDom(context);
  const requests: Array<{ projectId: string; canvasId: string; deferred: Deferred<ProjectReportAggregation> }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  api.projectReports = (projectId, opts, signal) => {
    const deferred = createDeferred<ProjectReportAggregation>(signal);
    requests.push({ projectId, canvasId: opts?.canvas_id ?? "", deferred });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    deferred.promise.finally(() => { inFlight -= 1; }).catch(() => {});
    return deferred.promise;
  };

  await act(async () => env.root.render(
    <MemoryRouter><AuthProvider><RequireAuth><env.ReportPanel projectId="project-a" canvasId="task-a" /></RequireAuth></AuthProvider></MemoryRouter>,
  ));
  await env.flush();
  assert.equal(requests.length, 1);

  // 5s 后首轮仍在途，未叠发
  await env.advance(5000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].deferred.signal?.aborted, false);

  // 6s 返回 [v2, v1]：UI 必须采纳并渲染 v2
  await env.advance(1000);
  await act(async () => requests[0].deferred.resolve(makeAggregation("project-a", "task-a", [
    makeReport("project-a", "task-a", 2),
    makeReport("project-a", "task-a", 1),
  ])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /任务报告 v2/);

  // 用户手动切换到历史版本 v1
  const switcher = env.dom.window.document.querySelector<HTMLButtonElement>('[aria-label="任务报告版本"]');
  assert.ok(switcher);
  await act(async () => switcher.click());
  const optionV1 = [...env.dom.window.document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes("第 1 版")) as HTMLElement | undefined;
  assert.ok(optionV1);
  await act(async () => optionV1.click());
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /任务报告 v1/);

  // 下一轮慢响应返回 [v3, v2, v1]：必须保留用户选定的 v1
  await env.advance(5000);
  assert.equal(requests.length, 2);
  await act(async () => requests[1].deferred.resolve(makeAggregation("project-a", "task-a", [
    makeReport("project-a", "task-a", 3),
    makeReport("project-a", "task-a", 2),
    makeReport("project-a", "task-a", 1),
  ])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /任务报告 v1/);

  // 暂态 500：保留 v1 并显示错误
  await env.advance(5000);
  assert.equal(requests.length, 3);
  await act(async () => requests[2].deferred.reject(makeHttpError(500, "panel temporary error")));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /任务报告 v1/);
  assert.match(env.dom.window.document.body.textContent ?? "", /panel temporary error/);

  // 相同 canvasId 但切换 projectId：立即重置状态并中止旧请求
  await env.advance(5000);
  assert.equal(requests.length, 4);
  await act(async () => env.root.render(
    <MemoryRouter><AuthProvider><RequireAuth><env.ReportPanel projectId="project-b" canvasId="task-a" /></RequireAuth></AuthProvider></MemoryRouter>,
  ));
  await env.flush();
  assert.equal(requests[3].deferred.signal?.aborted, true);
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /任务报告 v1/);
  assert.equal(requests.length, 5);
  assert.equal(requests[4].projectId, "project-b");
  await act(async () => requests[4].deferred.resolve(makeAggregation("project-b", "task-a", [makeReport("project-b", "task-a", 4)])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /任务报告 v4/);

  // canvasReport 子请求返回 403：立即清空报告状态并停止轮询
  const availabilityRequests: Array<Deferred<TaskReport>> = [];
  api.canvasReport = (_canvasId, signal) => {
    const deferred = createDeferred<TaskReport>(signal);
    availabilityRequests.push(deferred);
    return deferred.promise;
  };
  await env.advance(5000);
  assert.equal(requests.length, 6);
  await act(async () => requests[5].deferred.resolve(makeAggregation("project-b", "task-a", [])));
  await env.flush();
  assert.equal(availabilityRequests.length, 1);
  await act(async () => availabilityRequests[0].reject(makeHttpError(403, "canvas report forbidden")));
  await env.flush();
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /任务报告 v4/);
  assert.match(env.dom.window.document.body.textContent ?? "", /无权查看任务报告/);
  await env.advance(15000);
  assert.equal(requests.length, 6);
  assert.equal(maxInFlight, 1);
});

test("摘要与 ReportPanel 同范围并发共享在途请求，切换页签不中止共享请求，卸载中止且 403 同步清空两处", async (context) => {
  const env = await setupDom(context);
  const requests: Array<{ deferred: Deferred<ProjectReportAggregation> }> = [];
  api.projectReports = (_projectId, _opts, signal) => {
    const deferred = createDeferred<ProjectReportAggregation>(signal);
    requests.push({ deferred });
    return deferred.promise;
  };

  const router = createMemoryRouter([{
    path: "/projects/:projectId/tasks/:canvasId",
    element: (
      <AuthProvider><RequireAuth><ConfirmDialogProvider><env.TaskCanvasPage /></ConfirmDialogProvider></RequireAuth></AuthProvider>
    ),
  }], { initialEntries: ["/projects/project-a/tasks/task-a?tab=report"] });
  context.after(() => router.dispose());

  await act(async () => env.root.render(<RouterProvider router={router} />));
  await env.flush();
  assert.equal(requests.length, 1, "summary and ReportPanel share one in-flight request");

  // 切到 overview 卸载 ReportPanel，但摘要仍在等待，底层共享请求不得中止
  await act(async () => { await router.navigate("/projects/project-a/tasks/task-a?tab=overview"); });
  await env.flush();
  assert.equal(requests[0].deferred.signal?.aborted, false);
  await act(async () => requests[0].deferred.resolve(makeAggregation("project-a", "task-a", [makeReport("project-a", "task-a", 5)])));
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /v5/);

  // 回到 report 页签并在 5s 触发共享请求时返回 403，两处状态同时清空
  await act(async () => { await router.navigate("/projects/project-a/tasks/task-a?tab=report"); });
  await env.flush();
  assert.equal(requests.length, 2);
  await act(async () => requests[1].deferred.reject(makeHttpError(403, "revoked")));
  await env.flush();
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /任务报告 v5/);
  assert.match(env.dom.window.document.body.textContent ?? "", /无权查看任务报告/);
  await act(async () => { await router.navigate("/projects/project-a/tasks/task-a?tab=overview"); });
  await env.flush();
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /\bv5\b/);
  assert.match(env.dom.window.document.body.textContent ?? "", /无权查看任务报告/);

  // 卸载页面时中止仍在途的共享请求
  await act(async () => { await router.navigate("/projects/project-b/tasks/task-c?tab=report"); });
  await env.flush();
  assert.equal(requests.length, 3);
  await env.unmount();
  assert.equal(requests[2].deferred.signal?.aborted, true);
});

test("#2117 工作台切换 A -> B（未返回）-> A 时报告保持加载态，不闪烁「尚未生成」", async (context) => {
  const env = await setupDom(context);
  const requests: Array<{ projectId: string; canvasId: string; deferred: Deferred<ProjectReportAggregation> }> = [];
  api.projectReports = (projectId, opts, signal) => {
    const deferred = createDeferred<ProjectReportAggregation>(signal);
    requests.push({ projectId, canvasId: opts?.canvas_id ?? "", deferred });
    return deferred.promise;
  };

  const router = createMemoryRouter([{
    path: "/projects/:projectId/tasks/:canvasId",
    element: (
      <AuthProvider><RequireAuth><ConfirmDialogProvider><env.TaskCanvasPage /></ConfirmDialogProvider></RequireAuth></AuthProvider>
    ),
  }], { initialEntries: ["/projects/project-a/tasks/task-a?tab=overview"] });
  context.after(() => router.dispose());

  await act(async () => env.root.render(<RouterProvider router={router} />));
  await env.flush();
  assert.equal(requests.length, 1);

  // Task A resolves with v2.
  await act(async () => {
    requests[0].deferred.resolve(makeAggregation("project-a", "task-a", [makeReport("project-a", "task-a", 2)]));
  });
  await env.flush();
  assert.match(env.dom.window.document.body.textContent ?? "", /v2/);

  // Switch to Task B while B's report request stays pending.
  await act(async () => { await router.navigate("/projects/project-a/tasks/task-b?tab=overview"); });
  await env.flush();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].canvasId, "task-b");
  assert.ok(env.dom.window.document.querySelector('[aria-busy="true"][aria-label="加载报告状态…"]'));
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /尚未生成/);

  // Switch back to Task A before B resolves: A must stay in report loading state, never flashing "尚未生成".
  await act(async () => { await router.navigate("/projects/project-a/tasks/task-a?tab=overview"); });
  await env.flush();
  assert.equal(requests[1].deferred.signal?.aborted, true);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].canvasId, "task-a");
  assert.ok(
    env.dom.window.document.querySelector('[aria-busy="true"][aria-label="加载报告状态…"]'),
    "B 未返回就切回 A 时必须保持报告加载占位",
  );
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? "", /尚未生成/);

  // Once A's fresh request resolves, v2 renders again.
  await act(async () => {
    requests[2].deferred.resolve(makeAggregation("project-a", "task-a", [makeReport("project-a", "task-a", 2)]));
  });
  await env.flush();
  assert.equal(env.dom.window.document.querySelector('[aria-busy="true"][aria-label="加载报告状态…"]'), null);
  assert.match(env.dom.window.document.body.textContent ?? "", /v2/);
});

test("#2117 首次报告查询失败、恢复为空和撤权时，顶栏与总览只在确认空结果时展示未生成", async (context) => {
  const env = await setupDom(context);
  const requests: Array<{ projectId: string; canvasId: string; deferred: Deferred<ProjectReportAggregation> }> = [];
  api.projectReports = (projectId, opts, signal) => {
    const deferred = createDeferred<ProjectReportAggregation>(signal);
    requests.push({ projectId, canvasId: opts?.canvas_id ?? "", deferred });
    return deferred.promise;
  };

  const router = createMemoryRouter([{
    path: "/projects/:projectId/tasks/:canvasId",
    element: (
      <AuthProvider><RequireAuth><ConfirmDialogProvider><env.TaskCanvasPage /></ConfirmDialogProvider></RequireAuth></AuthProvider>
    ),
  }], { initialEntries: ["/projects/project-a/tasks/task-a?tab=overview"] });
  context.after(() => router.dispose());

  await act(async () => env.root.render(<RouterProvider router={router} />));
  await env.flush();
  const text = () => env.dom.window.document.body.textContent ?? "";
  assert.doesNotMatch(text(), /尚未生成|报告未生成|交付未生成/);
  await act(async () => requests[0].deferred.reject(makeHttpError(503, "暂时无法查询")));
  await env.flush();
  assert.match(text(), /报告状态暂不可用/);
  assert.match(text(), /报告暂不可用/);
  assert.doesNotMatch(text(), /尚未生成|报告未生成|交付未生成/);
  await env.advance(5000);
  await act(async () => requests[1].deferred.resolve(makeAggregation("project-a", "task-a", [])));
  await env.flush();
  assert.match(text(), /报告未生成/);
  assert.match(text(), /尚未生成/);
  await env.advance(5000);
  await act(async () => requests[2].deferred.reject(makeHttpError(403, "forbidden")));
  await env.flush();
  assert.match(text(), /无权查看任务报告/);
  assert.doesNotMatch(text(), /尚未生成|报告未生成|交付未生成/);
});
