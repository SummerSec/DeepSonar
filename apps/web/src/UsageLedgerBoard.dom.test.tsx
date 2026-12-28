import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { api, type DashboardUsage } from "./api";
import { ApiRequestError } from "./login-error";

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

function makeUsage(requests = 3): DashboardUsage {
  const counts = {
    requests,
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 100,
    settled: requests,
    unknown: 0,
    not_reported: 0,
    jobs: 1,
    tasks: 1,
    projects: 1,
  };
  return {
    period: "week",
    range: { from: "2026-12-22", to: "2026-12-28", days: ["2026-12-28"] },
    task_details_visible: true,
    totals: counts,
    workloads: { main: counts, observational_memory: { ...counts, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0 } },
    reconciliation: {
      prior: { unknown: 0, not_reported: 0 },
      unconfirmed_jobs: 0,
      unconfirmed_tasks: 0,
      settled_zero: 0,
      affected_tasks: [],
    },
    series: [{ date: "2026-12-28", requests, settled: requests, unknown: 0, not_reported: 0, total_tokens: 1500 }],
    projects: [],
    tasks: [],
    models: [],
    unconfirmed_models: [],
  } as unknown as DashboardUsage;
}

test("#1944 UsageLedgerBoard 折叠态不提前请求，展开后按需加载且失败/403 均不显示假零", async (t) => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { AuthProvider } = await import("./auth");
  const { UsageLedgerBoard } = await import("./UsageLedgerBoard");
  const { writeUsageLedgerCollapsed } = await import("./usage-ledger");

  const root = createRoot(document.getElementById("root")!);
  t.after(async () => {
    await act(async () => root.unmount());
    env.restore();
  });

  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  t.mock.method(api, "authMe", async () => ({
    authenticated: true,
    auth_required: false,
    user: null,
    actor: { type: "internal", name: "tester", role: "admin", scopes: ["projects:read", "tasks:read"] },
  }));

  let mode: "ok" | "fail" | "forbidden" = "fail";
  const calls: unknown[] = [];
  t.mock.method(api, "dashboardUsage", async (query: unknown) => {
    calls.push(query);
    if (mode === "fail") throw new Error("用量服务暂不可用");
    if (mode === "forbidden") throw new ApiRequestError({ method: "GET", path: "/dashboard/usage", status: 403, serverMessage: "forbidden" });
    return makeUsage(7);
  });

  writeUsageLedgerCollapsed("tester", "global", true);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AuthProvider>
          <UsageLedgerBoard scope="global" />
        </AuthProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  // 折叠态不得发出请求
  assert.equal(calls.length, 0);
  assert.match(document.body.textContent ?? "", /账本已收起 · 展开后加载用量明细/);

  // 展开后触发 1 次请求；失败显示局部错误和重试按钮，不伪造 0
  const toggleBtn = document.querySelector<HTMLButtonElement>("button.usage-ledger__toggle");
  assert.ok(toggleBtn);
  await act(async () => { toggleBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  assert.equal(calls.length, 1);
  assert.match(document.body.textContent ?? "", /用量服务暂不可用/);
  const retryBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "重试");
  assert.ok(retryBtn, "失败后应显示重试按钮");
  assert.doesNotMatch(document.body.textContent ?? "", /已记录合计0/);

  // 点击重试成功加载
  mode = "ok";
  await act(async () => { retryBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  assert.equal(calls.length, 2);
  assert.match(document.body.textContent ?? "", /1\.5k|1,500/);

  // 切换周期触发新请求返回 403 -> 清空旧数据并显示无权提示
  mode = "forbidden";
  const monthTab = [...document.querySelectorAll<HTMLButtonElement>("button[role='tab']")].find((b) => b.textContent === "近 30 日");
  assert.ok(monthTab);
  await act(async () => { monthTab.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  assert.match(document.body.textContent ?? "", /无权查看该范围的用量账本/);
  assert.doesNotMatch(document.body.textContent ?? "", /1\.5k|1,500/);
});
