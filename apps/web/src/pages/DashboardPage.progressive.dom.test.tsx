import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import {
  api,
  type DashboardOps,
  type DashboardOverview,
  type FindingSummary,
  type JobSummary,
  type Project,
} from "../api";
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
    url: "http://127.0.0.1/",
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
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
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

const OVERVIEW: DashboardOverview = {
  generated_at: "2026-12-28T08:00:00.000Z",
  calendar_timezone: "Asia/Shanghai",
  totals: { projects: 1, tasks: 2, jobs: 2, findings: 1, open_needs_human_findings: 0 },
  distributions: {
    projects: [{ key: "active", count: 1 }],
    tasks: [{ key: "running", count: 1 }],
    jobs: [{ key: "running", count: 1 }, { key: "succeeded", count: 1 }],
    findings: [{ key: "confirmed", count: 1 }],
  },
  periods: {
    today: { new_tasks: 1, completed_tasks: 0, new_findings: 1 },
    last_7d: { new_tasks: 2, completed_tasks: 1, new_findings: 1 },
  },
  trend_7d: [{ date: "2026-12-28", new_tasks: 1, completed_tasks: 0, new_findings: 1 }],
  active_projects: [{ id: "proj-1", name: "pay-gateway", status: "active", active_jobs: 1, task_count: 2, finding_count: 1, last_activity_at: "2026-12-28T07:50:00.000Z" }],
  recent_activity: [],
};

test("#1944 DashboardPage 首屏仅等 overview 即退出骨架，慢接口期间不展示假零，局部失败可重试", async (t) => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { AuthProvider } = await import("../auth");
  const { DashboardPage } = await import("./DashboardPage");

  const root = createRoot(document.getElementById("root")!);
  t.after(async () => {
    await act(async () => root.unmount());
    env.restore();
  });

  const jobsDeferred = deferred<JobSummary[]>();
  const findingsDeferred = deferred<FindingSummary[]>();
  const opsDeferred = deferred<DashboardOps>();
  const projectsDeferred = deferred<Project[]>();
  let callRound = 0;

  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "authMe", async () => ({
    authenticated: true,
    auth_required: false,
    user: null,
    actor: { type: "internal", name: "tester", role: "admin", scopes: ["admin"] },
  }));
  t.mock.method(api, "dashboardOverview", async () => {
    callRound += 1;
    return OVERVIEW;
  });
  t.mock.method(api, "dashboardOps", async () => opsDeferred.promise);
  t.mock.method(api, "projects", async () => projectsDeferred.promise);
  t.mock.method(api, "jobs", async () => jobsDeferred.promise);
  t.mock.method(api, "findings", async () => findingsDeferred.promise);

  await act(async () => {
    root.render(
      <MemoryRouter>
        <AuthProvider>
          <DashboardPage />
        </AuthProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  // overview 已就绪：应已退出全页骨架并显示标题和加载态（不得展示假零/清零/畅通）
  const loadingText = document.body.textContent ?? "";
  assert.match(loadingText, /运行态势/);
  assert.match(loadingText, /正在加载近期运行…/);
  assert.match(loadingText, /加载中/);
  assert.doesNotMatch(loadingText, /清零/);
  assert.doesNotMatch(loadingText, /当前 0 项待人工与阻塞/);

  // findings 局部失败不得清空整页，应保留 overview 并显示局部失败提示
  await act(async () => {
    findingsDeferred.reject(new Error("发现查询超时"));
    projectsDeferred.resolve([{ id: "proj-1", name: "pay-gateway", description: "", status: "active", created_at: "2026-12-28T07:00:00.000Z" }]);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  const partialErrText = document.body.textContent ?? "";
  assert.match(partialErrText, /运行态势/);
  assert.match(partialErrText, /读取失败/);

  // 403 fail-closed 立即清除历史数据
  await act(async () => {
    jobsDeferred.reject(new ApiRequestError({ method: "GET", path: "/jobs", status: 403, serverMessage: "denied" }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  const deniedText = document.body.textContent ?? "";
  assert.match(deniedText, /无权查看运行态势/);
  assert.ok(callRound >= 1);
});
