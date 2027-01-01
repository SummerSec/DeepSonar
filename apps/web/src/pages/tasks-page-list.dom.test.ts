import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, type CanvasSummary, type ListTimeRange, type Project } from "../api";
import { AuthProvider } from "../auth";
import { ConfirmDialogProvider } from "../components/ConfirmDialog";
import { goalAutopilotApi } from "../components/goal-autopilot/goal-autopilot-api";

function deferred() {
  let resolve!: (rows: CanvasSummary[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<CanvasSummary[]>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function canvas(id: string, findings: number, overrides: Partial<CanvasSummary> = {}): CanvasSummary {
  return {
    id, title: id, target_json: {}, created_at: "2026-11-21T00:00:00Z",
    status: "active", archived_at: null, started_at: null, ended_at: null,
    job_count: 0, active_count: 0, execution_active_count: 0, pending_count: 0,
    has_running_job: false,
    execution_state: "running", root_status: null, report_status: null,
    last_terminal_job_id: null, last_terminal_job_status: null,
    finding_count: findings, confirmed_count: 0, last_job_id: null,
    last_job_status: null, last_job_priority: null, last_job_at: null,
    ...overrides,
  };
}

async function mountTasksPage(options: {
  initialPath?: string;
  projects?: Project[];
  goalAutopilotGet?: typeof goalAutopilotApi.get;
} = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const requests: { projectId: string; status: string; range?: ListTimeRange; result: ReturnType<typeof deferred> }[] = [];
  let detailCalls = 0;
  const polls = new Map<number, () => void>();
  const goalPolls = new Map<number, () => void>();
  let nextTimer = 0;
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const mocks = [
    mock.method(api, "projects", async () => options.projects ?? []),
    mock.method(goalAutopilotApi, "get", options.goalAutopilotGet ?? (async (projectId: string) => ({
      project_id: projectId,
      ui_mode: "unset" as const,
      current_round: null,
      slots: {
        project_limit: 2,
        occupied_slots: 0,
        free_slots: 2,
        running_count: 0,
        waiting_human_count: 0,
        idle_count: 0,
        completed_count: 0,
        failed_count: 0,
        paused_count: 0,
        scheduled_count: 0,
      },
      in_flight_decision_job: null,
      latest_decision_job: null,
      platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
      waiting_human_tasks: [],
      latest_decision: null,
      decisions: [],
      messages: [],
      past_rounds: [],
    }))),
    mock.method(api, "authStatus", async () => ({
      auth_required: true, has_users: true, bootstrap_available: false,
      default_admin_credentials_active: false, session_ttl_days: 1,
    })),
    mock.method(api, "canvases", (projectId: string, opts: { status: string; range?: ListTimeRange }) => {
      const result = deferred();
      requests.push({ projectId, status: opts.status, range: opts.range, result });
      return result.promise;
    }),
    mock.method(api, "canvas", async () => {
      detailCalls += 1;
      throw new Error("list page must not fetch per-canvas detail");
    }),
    mock.method(api, "canvasSummary", async () => {
      detailCalls += 1;
      throw new Error("list page must not fetch per-canvas summary");
    }),
    mock.method(globalThis, "setInterval", (callback: () => void, delay: number) => {
      const id = ++nextTimer;
      if (delay === 5000) polls.set(id, callback);
      if (delay === 6000 || delay === 2500) goalPolls.set(id, callback);
      return id;
    }),
    mock.method(globalThis, "clearInterval", (id: number) => {
      polls.delete(id);
      goalPolls.delete(id);
    }),
    mock.method(globalThis, "setTimeout", (callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 5000) {
        const id = ++nextTimer;
        polls.set(id, () => {
          polls.delete(id);
          callback();
        });
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      if (delay === 6000 || delay === 2500) {
        const id = ++nextTimer;
        goalPolls.set(id, () => {
          goalPolls.delete(id);
          callback();
        });
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, delay, ...args);
    }),
    mock.method(globalThis, "clearTimeout", (id: ReturnType<typeof setTimeout>) => {
      if (typeof id === "number" && polls.has(id)) {
        polls.delete(id);
        return;
      }
      if (typeof id === "number" && goalPolls.has(id)) {
        goalPolls.delete(id);
        return;
      }
      realClearTimeout(id);
    }),
    mock.method(dom.window, "setInterval", (callback: () => void, delay: number) => {
      const id = ++nextTimer;
      if (delay === 6000 || delay === 2500) goalPolls.set(id, callback);
      return id;
    }),
    mock.method(dom.window, "clearInterval", (id: number) => {
      goalPolls.delete(id);
    }),
  ];
  const { createRoot } = await import("react-dom/client");
  const { TasksPage } = await import("./TasksPage");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let navigate!: ReturnType<typeof useNavigate>;
  let search = "";
  function Page() {
    search = useLocation().search;
    navigate = useNavigate();
    return createElement(TasksPage);
  }
  await act(async () => root.render(createElement(
    MemoryRouter,
    { initialEntries: [options.initialPath ?? "/projects/A/tasks"] },
    createElement(AuthProvider, null, createElement(ConfirmDialogProvider, null, createElement(
      Routes,
      null,
      createElement(Route, { path: "/projects/:projectId/tasks", element: createElement(Page) }),
    ))),
  )));

  const text = () => container.textContent ?? "";
  const statsGroup = () => container.querySelector('[role="group"][aria-label="任务列表统计"]');
  const counters = () => [...container.querySelectorAll('[role="group"][aria-label="任务列表统计"] strong')].map(node => node.textContent);
  const cardTitles = () => [...container.querySelectorAll("article.surface-shell")].map(card => card.querySelector("a")?.textContent?.trim() ?? "");
  const request = () => requests.at(-1)!.result;
  const poll = () => act(async () => {
    assert.equal(polls.size, 1, "only the current list poll remains installed");
    for (const callback of polls.values()) callback();
  });
  const select = async (label: string) => {
    await act(async () => {
      const trigger = container.querySelector<HTMLButtonElement>('[role="combobox"]');
      assert.ok(trigger);
      trigger.click();
    });
    await act(async () => {
      const option = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.textContent?.trim() === label);
      assert.ok(option, `option ${label} exists`);
      option.click();
    });
  };
  const clickButton = async (matcher: string | RegExp) => {
    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((node) => {
      const label = node.textContent?.trim() ?? "";
      return typeof matcher === "string" ? label === matcher : matcher.test(label);
    });
    assert.ok(button, `button matching ${String(matcher)} exists`);
    button.focus();
    await act(async () => button.click());
    return button;
  };
  const clickAttentionAll = async () => {
    const button = [...container.querySelectorAll<HTMLButtonElement>(".attn-bar button")]
      .find((node) => node.textContent?.trim() === "全部任务");
    assert.ok(button, "attention bar 全部任务 button exists");
    await act(async () => button.click());
  };
  const pollGoalBar = () => act(async () => {
    for (const callback of [...goalPolls.values()]) callback();
    await Promise.resolve();
    await Promise.resolve();
  });
  const cleanup = () => {
    act(() => root.unmount());
    for (const item of mocks.reverse()) item.mock.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
  return {
    dom, container, requests, polls, params: () => new URLSearchParams(search), navigate: (to: string) => act(async () => navigate(to)),
    text, statsGroup, counters, cardTitles, request, poll, pollGoalBar, select, clickButton, clickAttentionAll, cleanup,
    detailCalls: () => detailCalls,
  };
}

test("task lists and counters belong to the selected project and status through loading, failures and polling", async () => {
  const env = await mountTasksPage();
  const noPreviousResult = (title: string) => {
    assert.equal(env.container.querySelectorAll("article").length, 0, title);
    assert.deepEqual(env.counters(), [], "unloaded counters must not reuse previous values or claim zero");
    assert.doesNotMatch(env.text(), /下达第一项任务|暂无知识整理历史/, "unavailable data is not an empty result");
  };
  try {
    // 首次加载未完成时显示占位，不显示 0
    assert.ok(env.container.querySelector('[data-testid="task-list-stats-skeleton"]'));
    noPreviousResult("initial load displays placeholder without zero counts");

    await act(async () => env.request().resolve([
      { ...canvas("常用任务 A", 7), job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true },
      canvas("常用任务 B", 0),
    ]));
    assert.match(env.text(), /常用任务 A/);
    assert.deepEqual(env.counters(), ["2", "1", "1", "1"]);

    await env.select("知识整理历史");
    assert.deepEqual([env.requests.at(-1)!.projectId, env.requests.at(-1)!.status], ["A", "knowledge_history"]);
    noPreviousResult("switching filters immediately hides the old tasks while the request is delayed");
    assert.ok(env.container.querySelector('[role="status"][aria-label="正在加载任务列表"]'));
    await act(async () => env.request().reject(new Error("历史暂不可用")));
    assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /历史暂不可用/);
    noPreviousResult("a failed history request must not leave active tasks under its heading");

    await env.poll();
    await act(async () => env.request().resolve([canvas("知识历史 A", 3)]));
    assert.match(env.text(), /知识历史 A/);
    assert.doesNotMatch(env.text(), /常用任务 A|历史暂不可用/);
    assert.doesNotMatch(env.statsGroup()?.textContent ?? "", /实际运行中/, "知识整理历史视图隐藏实际运行中指标");
    assert.deepEqual(env.counters(), ["1", "0", "1"]);

    await env.poll();
    assert.match(env.text(), /知识历史 A/, "a refresh of the same filter keeps its last successful result");
    const pendingRefresh = env.request();
    assert.equal(env.polls.size, 0, "a slow refresh does not schedule another poll while in flight");
    assert.equal(env.request(), pendingRefresh, "a slow refresh must not overlap another poll that could finish out of order");
    assert.match(env.text(), /知识历史 A/);
    await act(async () => env.request().reject(new Error("刷新暂不可用")));
    assert.match(env.text(), /知识历史 A/);
    assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /刷新失败，显示上次结果.*上次成功时间.*刷新暂不可用/);
    assert.deepEqual(env.counters(), ["1", "0", "1"]);

    assert.equal(env.params().get("task_filter"), "knowledge_history");
    await env.navigate("/projects/B/tasks?" + env.params());
    assert.deepEqual([env.requests.at(-1)!.projectId, env.requests.at(-1)!.status], ["B", "knowledge_history"]);
    noPreviousResult("switching projects hides the previous project's tasks and counters");
    assert.doesNotMatch(env.text(), /刷新暂不可用/, "errors also belong to their project and filter");
    const lateHistory = env.request();
    await env.select("已归档");
    const archived = env.request();
    await act(async () => lateHistory.resolve([canvas("迟到的旧筛选结果", 9)]));
    noPreviousResult("a late response cannot replace the current filter's loading state");
    await act(async () => archived.resolve([]));
    assert.doesNotMatch(env.statsGroup()?.textContent ?? "", /实际运行中/, "归档视图隐藏实际运行中指标");
    assert.deepEqual(env.counters(), ["0", "0", "0"], "a successful empty result can show real zero counts");
    assert.doesNotMatch(env.text(), /迟到的旧筛选结果|知识历史 A/);

    // 切换日期范围时，保留当前列表状态且忽略迟到的旧日期响应
    await env.clickButton("今天");
    assert.equal(env.requests.at(-1)?.status, "archived");
    assert.ok(env.requests.at(-1)?.range?.time_from);
    const previousDay = env.request();
    await env.clickButton("近 7 天");
    assert.equal(env.requests.at(-1)?.status, "archived");
    await act(async () => env.request().resolve([]));
    await act(async () => previousDay.resolve([canvas("过期的日期结果", 1)]));
    assert.match(env.text(), /当前时间范围内没有匹配的任务/);
    assert.doesNotMatch(env.text(), /过期的日期结果/);
    await env.clickButton("全部时间");
    assert.equal(env.requests.at(-1)?.range, undefined);
    await act(async () => env.request().resolve([canvas("已归档的任务", 3)]));
    assert.deepEqual(env.counters(), ["1", "0", "1"]);
    assert.equal(env.detailCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test("#1821 未收尾按最近结束的运行筛选，刷新后移除已恢复或已交付的任务", async () => {
  const env = await mountTasksPage();
  const stopped = {
    job_count: 2, root_status: "active", started_at: "2026-12-01T01:00:00Z", ended_at: "2026-12-01T01:12:00Z",
    last_terminal_job_id: "31111111-1111-4111-8111-111111111111", last_terminal_job_status: "orphan" as const,
    last_job_id: "last-created", last_job_status: "succeeded",
  };
  try {
    await act(async () => env.request().resolve([
      canvas("失联记录", 0, stopped),
      canvas("失败记录", 0, { ...stopped, last_terminal_job_status: "failed" }),
      canvas("已有报告", 0, { ...stopped, report_status: "succeeded" }),
      canvas("暂停任务", 0, { ...stopped, execution_state: "paused" }),
      canvas("正在等待", 0, { ...stopped, active_count: 1, last_job_status: "waiting_human" }),
      canvas("正常空画布", 0),
    ]));
    assert.match(env.text(), /运行失联/);
    await env.clickAttentionAll();
    const delivered = [...env.container.querySelectorAll("article")].find(card => card.textContent.includes("已有报告"));
    assert.ok(delivered);
    assert.doesNotMatch(delivered.textContent, /等待范围解析/);
    await env.select("未收尾");
    assert.deepEqual(env.cardTitles(), ["失联记录", "失败记录"]);
    assert.match(env.text(), /运行失败/);
    assert.doesNotMatch(env.text(), /正在等待范围解析/);
    assert.doesNotMatch(env.text(), /最近运行 · 成功/);
    assert.ok(env.container.querySelector('a[href$="?job=31111111-1111-4111-8111-111111111111"]'));
    assert.equal(env.detailCalls(), 0);
    await env.poll();
    await act(async () => env.request().resolve([
      canvas("失联记录", 0, { ...stopped, last_terminal_job_status: "succeeded" }),
      canvas("失败记录", 0, { ...stopped, report_status: "succeeded" }),
    ]));
    assert.deepEqual(env.cardTitles(), ["失联记录"]);
    assert.match(env.container.querySelector("article")?.textContent ?? "", /未收尾/);
    assert.doesNotMatch(env.text(), /查看中断详情/);
    await env.poll();
    await act(async () => env.request().resolve([
      canvas("失联记录", 0, { ...stopped, last_terminal_job_status: "succeeded", root_status: "succeeded" }),
    ]));
    assert.deepEqual(env.cardTitles(), []);
    assert.match(env.text(), /没有未收尾/);
    await env.clickButton("查看全部任务");
    assert.equal(env.dom.window.document.activeElement?.getAttribute('role'), 'combobox');
    await env.select("未收尾");
    await env.clickButton("清除筛选");
    assert.equal(env.dom.window.document.activeElement?.getAttribute('role'), 'combobox');
  } finally {
    env.cleanup();
  }
});

test("#2081 取消运行需要明确确认，放弃时不发送请求，确认后只取消选中的运行", async () => {
  const env = await mountTasksPage();
  const calls: string[] = [];
  const cancel = mock.method(api, "cancelJob", async (id: string) => { calls.push(id); });
  const choose = async (label: string) => {
    const dialog = env.dom.window.document.querySelector('[role="alertdialog"]');
    assert.ok(dialog);
    assert.match(dialog.textContent ?? "", /支付任务.*中断.*保留/);
    const button = [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
    assert.ok(button);
    await act(async () => button.click());
  };
  try {
    await act(async () => env.request().resolve([canvas("支付任务", 0, {
      job_count: 1, active_count: 1, has_running_job: true, last_job_id: "run-1", last_job_status: "running",
    })]));
    await env.clickButton("取消运行");
    assert.deepEqual(calls, []);
    await choose("保留运行");
    assert.deepEqual(calls, []);
    await env.clickButton("取消运行");
    await choose("确认取消运行");
    assert.deepEqual(calls, ["run-1"]);
  } finally {
    cancel.mock.restore();
    env.cleanup();
  }
});

test("#1761 五画布样例：统计栏顺序、点击与下拉等价筛选、基数稳定、刷新同步与口径边界", async () => {
  const env = await mountTasksPage();
  const fiveCanvases: CanvasSummary[] = [
    // A：1 项运行中 + 1 项等待人工（最新为 waiting_human，等待不遮盖执行）
    canvas("画布 A", 2, {
      job_count: 2, active_count: 2, execution_active_count: 2,
      has_running_job: true, last_job_status: "waiting_human",
    }),
    // B：同画布多项同时执行，只计 1 个；已请求暂停但仍有 running，保留原暂停收尾提示
    canvas("画布 B", 0, {
      job_count: 3, active_count: 2, execution_active_count: 2,
      execution_state: "pausing", has_running_job: true, last_job_status: "running",
    }),
    // C：仅排队（pending）
    canvas("画布 C", 1, {
      job_count: 1, active_count: 1, execution_active_count: 0, pending_count: 1,
      has_running_job: false, last_job_status: "pending",
    }),
    // D：仅等待人工（成对反例：execution_active_count=2 但无 running）
    canvas("画布 D", 0, {
      job_count: 2, active_count: 2, execution_active_count: 2,
      has_running_job: false, last_job_status: "waiting_human",
    }),
    // E：尚未到计划开始时间
    canvas("画布 E", 0, {
      job_count: 1, active_count: 1, execution_active_count: 0, pending_count: 1,
      target_json: { schedule: { start_at: "2099-01-01T00:00:00.000Z" } },
      has_running_job: false, last_job_status: "pending",
    }),
  ];
  try {
    await act(async () => env.request().resolve(fiveCanvases));

    // 顺序与数值：全部任务 5、正在推进 5、实际运行中 2、有发现的任务 2
    const statsText = env.statsGroup()?.textContent ?? "";
    assert.match(statsText, /全部任务5.*正在推进5.*实际运行中2.*有发现的任务2/);
    assert.deepEqual(env.counters(), ["5", "5", "2", "2"]);
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B", "画布 C", "画布 D", "画布 E"]);

    // 点击「实际运行中」统计按钮：仅显示 A、B，保留 B 原暂停进度提示，且统计基数保持稳定
    const runningBtn = await env.clickButton(/^实际运行中2$/);
    assert.equal(runningBtn.getAttribute("aria-pressed"), "true");
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B"]);
    assert.match(env.text(), /暂停中 · 2 个收尾/);
    assert.deepEqual(env.counters(), ["5", "5", "2", "2"], "切换本地筛选时统计基数保持稳定");
    assert.equal(env.requests.length, 1, "本地筛选复用同一批列表数据，不发新请求");

    // 点击「清除筛选」恢复全部 5 项
    await env.clickButton("清除筛选");
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B", "画布 C", "画布 D", "画布 E"]);

    // #2002: 顶栏视图范围选择器不再重复出现状态筛选（仅保留未收尾/知识整理历史/已归档）
    const filterTrigger = env.container.querySelector<HTMLButtonElement>(".searchable-select-trigger");
    assert.ok(filterTrigger);
    await act(async () => filterTrigger.click());
    const optionLabels = [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent?.trim() ?? "");
    assert.ok(!optionLabels.some((label) => label === "实际运行中" || label === "正在推进" || label === "已有发现"), JSON.stringify(optionLabels));
    assert.ok(optionLabels.some((label) => label === "未收尾"), JSON.stringify(optionLabels));
    assert.ok(optionLabels.some((label) => label === "已归档"), JSON.stringify(optionLabels));
    await act(async () => filterTrigger.click());

    // 再次点击「实际运行中」统计按钮进入筛选，点「全部任务」可回到全部任务
    await env.clickButton(/^实际运行中2$/);
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B"]);
    assert.equal(
      env.container.querySelector<HTMLButtonElement>('button[aria-label^="实际运行中"]')?.getAttribute("aria-pressed"),
      "true",
    );
    await env.clickButton(/^全部任务5$/);
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B", "画布 C", "画布 D", "画布 E"]);

    // 既有「正在推进」「有发现的任务」统计栏筛选回归通过且基数不变
    await env.clickButton(/^正在推进5$/);
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B", "画布 C", "画布 D", "画布 E"]);
    assert.deepEqual(env.counters(), ["5", "5", "2", "2"]);
    await env.clickButton(/^有发现的任务2$/);
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 C"]);
    assert.deepEqual(env.counters(), ["5", "5", "2", "2"]);

    // 切回「实际运行中」，并在下一次定时刷新中让 B 结束执行 -> 数字与明细同批更新
    await env.clickButton(/^实际运行中2$/);
    assert.deepEqual(env.cardTitles(), ["画布 A", "画布 B"]);
    await env.poll();
    await act(async () => env.request().resolve([
      fiveCanvases[0],
      canvas("画布 B", 0, {
        job_count: 3, active_count: 0, execution_active_count: 0,
        execution_state: "paused", has_running_job: false, ended_at: "2026-12-22T01:00:00.000Z",
        root_status: "succeeded", last_job_status: "succeeded",
      }),
      ...fiveCanvases.slice(2),
    ]));
    assert.deepEqual(env.counters(), ["5", "4", "1", "2"]);
    assert.deepEqual(env.cardTitles(), ["画布 A"]);

    // 键盘聚焦查看指标说明并按 Escape 关闭
    const helpBtn = env.container.querySelector<HTMLButtonElement>('button[aria-label="实际运行中统计说明"]');
    assert.ok(helpBtn, "实际运行中说明按钮存在且可聚焦");
    await act(async () => { helpBtn.focus(); });
    const tooltip = env.dom.window.document.querySelector('[role="tooltip"]');
    assert.ok(tooltip);
    assert.equal(
      tooltip.textContent?.trim(),
      "按画布计数。同一画布里多项工作同时执行，只计 1 个。只在等待的画布不计入。",
    );
    await act(async () => {
      helpBtn.dispatchEvent(new env.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(env.dom.window.document.querySelector('[role="tooltip"]'), null);

    // 切到归档视图时不串「实际运行中」筛选，切回后不污染历史数据
    await env.select("已归档");
    assert.equal(env.requests.at(-1)!.status, "archived");
    await act(async () => env.request().resolve([
      canvas("归档画布 Z", 0, { status: "archived", archived_at: "2026-12-22T00:00:00Z", has_running_job: false }),
    ]));
    assert.deepEqual(env.cardTitles(), ["归档画布 Z"]);
    assert.doesNotMatch(env.statsGroup()?.textContent ?? "", /实际运行中/);
    assert.equal(env.detailCalls(), 0, "绝不为每个画布额外请求详情");
  } finally {
    env.cleanup();
  }
});

test("#1761 首次失败可重试、合法零值与空项目引导、未知状态不伪造 0、刷新恢复与失去权限立即清旧数据", async () => {
  const env = await mountTasksPage({
    projects: [{ id: "A", name: "测试项目", status: "active" } as Project],
  });
  try {
    // 1) 首次加载失败：提示可重试，不显示 0，不误报空项目
    await act(async () => env.request().reject(new Error("后端暂不可用")));
    assert.deepEqual(env.counters(), []);
    assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /任务列表加载失败.*后端暂不可用/);
    assert.doesNotMatch(env.text(), /下达第一项任务/);

    // 点击「重试」重新请求，返回仅有 claimed/provisioning 的画布 -> 合法零值
    await env.clickButton("重试");
    assert.equal(env.dom.window.document.activeElement?.getAttribute("role"), "combobox");
    assert.equal(env.requests.length, 2);
    await act(async () => env.request().resolve([
      canvas("仅准备环境画布", 0, {
        job_count: 2, active_count: 2, execution_active_count: 2,
        has_running_job: false, last_job_status: "provisioning",
      }),
    ]));
    assert.equal(env.container.querySelector('[role="alert"]'), null);
    assert.deepEqual(env.counters(), ["1", "1", "0", "0"]);

    // 筛选「实际运行中」无结果：显示「当前没有实际运行中的画布」+「查看全部任务」
    await env.clickButton(/^实际运行中0$/);
    assert.match(env.text(), /当前没有实际运行中的画布/);
    await env.clickButton("查看全部任务");
    assert.deepEqual(env.cardTitles(), ["仅准备环境画布"]);

    // 2) 空项目本身：保留新建任务引导，且合法零值显示 0
    await env.poll();
    await act(async () => env.request().resolve([]));
    assert.deepEqual(env.counters(), ["0", "0", "0", "0"]);
    assert.match(env.text(), /开启目标驱动或下达单次任务/);

    // 3) 数据未知（缺少 has_running_job）：显示占位「—」而非 0，筛选时诚实提示无法确认
    await env.poll();
    await act(async () => env.request().resolve([
      canvas("缺字段画布", 0, {
        job_count: 1, active_count: 1, execution_active_count: 1,
        has_running_job: undefined, last_job_status: "running",
      }),
    ]));
    assert.deepEqual(env.counters(), ["1", "1", "—", "0"]);
    await env.clickButton(/^实际运行中—$/);
    assert.match(env.text(), /当前无法确认实际运行中的画布/);
    assert.doesNotMatch(env.text(), /当前没有实际运行中的画布/);
    await env.clickButton("查看全部任务");

    // 4) 部分缺失（1 条已确认 running + 1 条缺字段）：总数仍显示「—」，筛选展示已确认子集并给未确认提示
    await env.poll();
    await act(async () => env.request().resolve([
      canvas("已确认运行", 0, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true }),
      canvas("状态缺失", 0, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: undefined }),
    ]));
    assert.deepEqual(env.counters(), ["2", "2", "—", "0"]);
    await env.clickButton(/^实际运行中—$/);
    assert.deepEqual(env.cardTitles(), ["已确认运行"]);
    assert.match(env.text(), /部分画布缺少实际执行状态（1 个未确认）/);
    await env.clickButton("清除筛选");
    assert.deepEqual(env.cardTitles(), ["已确认运行", "状态缺失"]);

    // 5) 后续普通刷新失败：保留上次结果 + 显示「刷新失败，显示上次结果」与上次成功时间；恢复成功后移除提示
    await env.poll();
    await act(async () => env.request().resolve([
      canvas("恢复基线画布", 0, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true }),
    ]));
    assert.deepEqual(env.counters(), ["1", "1", "1", "0"]);
    await env.poll();
    await act(async () => env.request().reject(new Error("502 gateway error")));
    assert.deepEqual(env.counters(), ["1", "1", "1", "0"]);
    assert.deepEqual(env.cardTitles(), ["恢复基线画布"]);
    assert.match(
      env.container.querySelector('[role="alert"]')?.textContent ?? "",
      /刷新失败，显示上次结果.*上次成功时间：.+502 gateway error/,
    );
    await env.poll();
    await act(async () => env.request().resolve([
      canvas("恢复基线画布", 0, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true }),
    ]));
    assert.equal(env.container.querySelector('[role="alert"]'), null, "恢复成功后移除刷新失败提示");

    // 6) 失去权限（403 / 401）：立即清空曾经可见的数字和明细，不得继续展示旧数据
    await env.poll();
    await act(async () => env.request().reject(
      Object.assign(new Error("/projects/A/canvases -> 403: PROJECT_SCOPE_FORBIDDEN"), { status: 403 }),
    ));
    assert.equal(env.container.querySelectorAll("article").length, 0, "403 立即隐藏旧任务卡片");
    assert.deepEqual(env.counters(), [], "403 立即清空旧统计数字");
    assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /无权查看当前项目的任务列表/);
    assert.equal(env.detailCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test("#1761 HelpTip 区分点击固定与悬停暂显（mouseEnter→pointerDown→click 保持展开、再次点击关闭）且 375px 视口不越界", async () => {
  const env = await mountTasksPage();
  try {
    await act(async () => env.request().resolve([
      canvas("运行画布 A", 0, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true }),
    ]));

    const helpBtn = env.container.querySelector<HTMLButtonElement>('button[aria-label="实际运行中统计说明"]');
    assert.ok(helpBtn, "实际运行中统计说明按钮存在");
    assert.equal(helpBtn.getAttribute("aria-expanded"), "false");

    // 模拟桌面鼠标完整链路：mouseEnter → pointerDown → click（必须 pin 住并保持展开，不能被误关）
    await act(async () => {
      helpBtn.dispatchEvent(new env.dom.window.MouseEvent("mouseover", { bubbles: true }));
    });
    assert.equal(helpBtn.getAttribute("aria-expanded"), "true");
    assert.ok(env.dom.window.document.querySelector('[role="tooltip"]'));

    await act(async () => {
      helpBtn.dispatchEvent(new env.dom.window.Event("pointerdown", { bubbles: true }));
      helpBtn.click();
    });
    // 鼠标移开超过 80ms 后，已点击固定的气泡仍须保持展开
    await act(async () => {
      helpBtn.dispatchEvent(new env.dom.window.MouseEvent("mouseout", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    assert.equal(helpBtn.getAttribute("aria-expanded"), "true");
    assert.ok(
      env.dom.window.document.querySelector('[role="tooltip"]'),
      "mouseEnter 后点击应固定展开，鼠标移开不应在 80ms 后关闭",
    );

    // 再次点击 ?：取消固定并立即关闭
    await act(async () => {
      helpBtn.click();
    });
    assert.equal(helpBtn.getAttribute("aria-expanded"), "false");
    assert.equal(env.dom.window.document.querySelector('[role="tooltip"]'), null);

    // 点击展开后，点击页面外部应关闭气泡
    await act(async () => {
      helpBtn.click();
    });
    assert.equal(helpBtn.getAttribute("aria-expanded"), "true");
    await act(async () => {
      env.dom.window.document.body.dispatchEvent(new env.dom.window.Event("pointerdown", { bubbles: true }));
    });
    assert.equal(helpBtn.getAttribute("aria-expanded"), "false");
    assert.equal(env.dom.window.document.querySelector('[role="tooltip"]'), null);

    // 375px 窄屏：无论触发按钮靠右边缘还是左边缘，气泡中心坐标与左右边界均不得越出视口 [0, 375]
    Object.defineProperty(env.dom.window, "innerWidth", { value: 375, configurable: true });
    const mockRect = (left: number, width: number, top = 200): DOMRect => ({
      x: left, y: top, left, top, width, height: 24, right: left + width, bottom: top + 24,
      toJSON: () => ({}),
    });
    const bubbleWidth = 280;
    const origGetRect = env.dom.window.HTMLElement.prototype.getBoundingClientRect;
    env.dom.window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute("role") === "tooltip") return mockRect(0, bubbleWidth, 160);
      return origGetRect.call(this);
    };
    try {
      // 靠右边缘：left=340, width=24
      helpBtn.getBoundingClientRect = () => mockRect(340, 24, 200);
      await act(async () => { helpBtn.click(); });
      const rightEdgeTip = env.dom.window.document.querySelector<HTMLElement>('[role="tooltip"]');
      assert.ok(rightEdgeTip);
      const rightCenter = Number.parseFloat(rightEdgeTip.style.left);
      assert.ok(rightCenter - bubbleWidth / 2 >= 12, `右侧贴边时气泡左缘 ${rightCenter - bubbleWidth / 2} 不得越界`);
      assert.ok(rightCenter + bubbleWidth / 2 <= 375 - 12, `右侧贴边时气泡右缘 ${rightCenter + bubbleWidth / 2} 不得越界`);
      await act(async () => { helpBtn.click(); });

      // 靠左边缘：left=6, width=18
      helpBtn.getBoundingClientRect = () => mockRect(6, 18, 200);
      await act(async () => { helpBtn.click(); });
      const leftEdgeTip = env.dom.window.document.querySelector<HTMLElement>('[role="tooltip"]');
      assert.ok(leftEdgeTip);
      const leftCenter = Number.parseFloat(leftEdgeTip.style.left);
      assert.ok(leftCenter - bubbleWidth / 2 >= 12, `左侧贴边时气泡左缘 ${leftCenter - bubbleWidth / 2} 不得越界`);
      assert.ok(leftCenter + bubbleWidth / 2 <= 375 - 12, `左侧贴边时气泡右缘 ${leftCenter + bubbleWidth / 2} 不得越界`);
    } finally {
      env.dom.window.HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  } finally {
    env.cleanup();
  }
});

test("旧书签 /tasks?view=automation 不渲染手工规则表单或分区标签，渲染项目目标条与目标驱动徽标并保留实际运行中筛选", async () => {
  const env = await mountTasksPage({
    initialPath: "/projects/A/tasks?view=automation",
    projects: [{ id: "A", name: "测试项目", status: "active" } as Project],
  });
  try {
    await act(async () => env.request().resolve([
      canvas("目标驱动任务 A", 1, {
        trigger_source: "goal_autodispatch",
        job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true,
      }),
      canvas("排队画布 B", 0, {
        job_count: 1, active_count: 1, execution_active_count: 0, pending_count: 1, has_running_job: false,
      }),
    ]));
    assert.doesNotMatch(env.text(), /自动触发规则|新建规则/);
    assert.equal(env.container.querySelector('[role="tablist"][aria-label="任务工作台分区"]'), null);
    assert.ok(env.container.querySelector('[aria-label="项目目标驱动"]'));
    assert.match(env.text(), /目标驱动/);
    assert.deepEqual(env.counters(), ["2", "2", "1", "1"]);
    const runningBtn = await env.clickButton(/^实际运行中1$/);
    assert.equal(runningBtn.getAttribute("aria-pressed"), "true");
    assert.deepEqual(env.cardTitles(), ["目标驱动任务 A"]);
  } finally {
    env.cleanup();
  }
});

test("#1747 切换日期首次请求返回 500 时不沿用上周任务和统计，重试成功后仅展示今天数据", async () => {
  const env = await mountTasksPage({
    initialPath: "/projects/A/tasks?task_date=2026-12-14..2026-12-20",
    projects: [{ id: "A", name: "测试项目", status: "active" } as Project],
  });
  try {
    // 1) 上周有 2 条任务，其中 1 条实际运行中
    assert.ok(env.requests.at(-1)?.range?.time_from);
    await act(async () => env.request().resolve([
      canvas("上周运行任务", 4, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true }),
      canvas("上周历史任务", 2, { job_count: 1, active_count: 0, execution_active_count: 0, has_running_job: false }),
    ]));
    assert.deepEqual(env.counters(), ["2", "1", "1", "2"]);
    assert.deepEqual(env.cardTitles(), ["上周运行任务", "上周历史任务"]);

    // 2) 切换到「今天」，首次请求返回 500：不得沿用上周的任务卡片或统计数字
    await env.clickButton("今天");
    const todayRange = env.requests.at(-1)?.range;
    assert.ok(todayRange?.time_from && todayRange?.time_before);
    assert.deepEqual(env.counters(), [], "切换日期加载期间不复用上周统计");
    assert.equal(env.container.querySelectorAll("article").length, 0);

    await act(async () => env.request().reject(new Error("/projects/A/canvases -> 500: internal error")));
    assert.deepEqual(env.counters(), [], "新日期首次加载失败不得显示上周的统计数字");
    assert.deepEqual(env.cardTitles(), [], "新日期首次加载失败不得显示上周的任务卡片");
    assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /任务列表加载失败.*500/);
    assert.doesNotMatch(env.text(), /上周运行任务|刷新失败，显示上次结果/);

    // 3) 点击重试成功，仅返回今天的 1 条实际运行中任务和 1 条未运行任务
    await env.clickButton("重试");
    assert.deepEqual(env.requests.at(-1)?.range, todayRange, "重试沿用今天的日期范围");
    await act(async () => env.request().resolve([
      canvas("今天运行任务", 1, { job_count: 1, active_count: 1, execution_active_count: 1, has_running_job: true }),
      canvas("今天排队任务", 0, { job_count: 1, active_count: 1, execution_active_count: 0, pending_count: 1, has_running_job: false }),
    ]));
    assert.equal(env.container.querySelector('[role="alert"]'), null);
    assert.deepEqual(env.counters(), ["2", "2", "1", "1"]);
    assert.deepEqual(env.cardTitles(), ["今天运行任务", "今天排队任务"]);

    // 筛选「实际运行中」只展示今天的数据
    await env.clickButton(/^实际运行中1$/);
    assert.deepEqual(env.cardTitles(), ["今天运行任务"]);
    assert.deepEqual(env.counters(), ["2", "2", "1", "1"]);
  } finally {
    env.cleanup();
  }
});

test("#1747 旧书签 /tasks?view=automation 选定日期后触发项目目标条派发刷新，保留日期范围并保持目标条可见", async () => {
  let autopilotCall = 0;
  const makeDecision = (projectId: string, id: string, canvasId: string) => ({
    id,
    project_id: projectId,
    goal_round_id: "round-1",
    goal_revision: 1,
    trigger_signal: "project_idle" as const,
    trigger_canvas_id: null,
    decision_job_id: null,
    decision_job_status: null,
    decision_job_started_at: null,
    decision_job_finished_at: null,
    decision_job_error: null,
    outcome: "dispatched" as const,
    reason_code: "slot_free",
    reason_detail: "目标驱动派发新任务",
    dispatched_canvas_ids: [canvasId],
    dispatched_tasks: [{ canvas_id: canvasId, title: `任务 ${canvasId.slice(0, 8)}` }],
    created_at: "2026-12-23T08:00:00Z",
  });
  const env = await mountTasksPage({
    initialPath: "/projects/A/tasks?view=automation",
    projects: [{ id: "A", name: "测试项目", status: "active" } as Project],
    goalAutopilotGet: async (projectId: string) => {
      autopilotCall += 1;
      const decision = autopilotCall === 1
        ? makeDecision(projectId, "dec-1", "canvas-old")
        : makeDecision(projectId, "dec-2", "canvas-new");
      return {
        project_id: projectId,
        ui_mode: "active" as const,
        current_round: {
          id: "round-1",
          project_id: projectId,
          round_number: 1,
          revision: 1,
          goal_text: "持续巡检登录链路",
          max_concurrent_tasks: 1,
          status: "active" as const,
          autopilot_enabled: true,
          sleep_reason_code: null,
          sleep_reason_detail: null,
          consecutive_no_progress: 0,
          created_by: null,
          updated_by: null,
          created_at: "2026-12-23T07:00:00Z",
          updated_at: "2026-12-23T08:00:00Z",
        },
        slots: {
          project_limit: 2,
          occupied_slots: 1,
          free_slots: 1,
          running_count: 1,
          waiting_human_count: 0,
          idle_count: 0,
          completed_count: 0,
          failed_count: 0,
          paused_count: 0,
          scheduled_count: 0,
        },
        in_flight_decision_job: null,
        latest_decision_job: null,
        platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
        waiting_human_tasks: [],
        latest_decision: decision,
        decisions: [decision],
        messages: [],
        past_rounds: [],
      };
    },
  });
  try {
    await act(async () => env.request().resolve([
      canvas("区间外旧任务", 0, { has_running_job: false }),
      canvas("今天已有任务", 1, { has_running_job: true }),
    ]));
    assert.ok(env.container.querySelector('[aria-label="项目目标驱动"]'));

    // 选定「今天」日期范围
    await env.clickButton("今天");
    const todayRange = env.requests.at(-1)?.range;
    assert.ok(todayRange?.time_from && todayRange?.time_before);
    await act(async () => env.request().resolve([
      canvas("今天已有任务", 1, { has_running_job: true }),
    ]));
    assert.deepEqual(env.cardTitles(), ["今天已有任务"]);

    // 模拟项目目标条轮询检测到新派发，触发 onTaskDispatched={reload}
    const beforeCount = env.requests.length;
    await env.pollGoalBar();
    assert.equal(env.requests.length, beforeCount + 1, "项目目标条检测到新派发后应触发任务列表刷新");
    assert.deepEqual(env.requests.at(-1)?.range, todayRange, "派发后的刷新请求必须继续携带当前选定日期范围");
    await act(async () => env.request().resolve([
      canvas("今天新派发任务", 0, { trigger_source: "goal_autodispatch", has_running_job: true }),
      canvas("今天已有任务", 1, { has_running_job: true }),
    ]));
    assert.deepEqual(env.cardTitles(), ["今天新派发任务", "今天已有任务"]);
    assert.doesNotMatch(env.text(), /区间外旧任务/);
    assert.ok(env.container.querySelector('[aria-label="项目目标驱动"]'), "项目目标条仍保持可见");
  } finally {
    env.cleanup();
  }
});

test("#1821 已启动后失败/失联/超时且无后续工作的任务卡片主状态显示具体原因而非「空闲」，并保留全部反例", async () => {
  const env = await mountTasksPage();
  try {
    const startedAt = "2026-12-20T01:00:00.000Z";
    const endedAt = "2026-12-20T01:05:00.000Z";
    const samples: CanvasSummary[] = [
      // 1) 正例：已启动后 failed，无活动工作、无报告、root_status=active
      canvas("正例-失败", 0, {
        job_count: 1, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: startedAt, ended_at: endedAt, root_status: "active", report_status: null,
        last_job_status: "failed", last_terminal_job_status: "failed",
      }),
      // 2) 正例：已启动后 orphan
      canvas("正例-失联", 0, {
        job_count: 1, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: startedAt, ended_at: endedAt, root_status: "active", report_status: null,
        last_job_status: "orphan", last_terminal_job_status: "orphan",
      }),
      // 3) 正例：已启动后 timeout（并发下 last_job_status 可能为 succeeded，但 last_terminal_job_status 为 timeout）
      canvas("正例-超时", 0, {
        job_count: 2, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: startedAt, ended_at: endedAt, root_status: "active", report_status: null,
        last_job_status: "succeeded", last_terminal_job_status: "timeout",
      }),
      // 4) 反例：正常空画布 -> 空闲
      canvas("反例-空画布", 0, {
        job_count: 0, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: null, ended_at: null, root_status: "active", report_status: null,
        last_job_status: null, last_terminal_job_status: null,
      }),
      // 5) 反例：已暂停 -> 已暂停
      canvas("反例-已暂停", 0, {
        job_count: 1, active_count: 0, execution_active_count: 0, has_running_job: false,
        execution_state: "paused", started_at: startedAt, ended_at: endedAt, root_status: "active",
        last_job_status: "failed", last_terminal_job_status: "failed",
      }),
      // 6) 反例：仍有并发运行 -> 进行中
      canvas("反例-并发运行", 0, {
        job_count: 2, active_count: 1, execution_active_count: 1, has_running_job: true,
        started_at: startedAt, ended_at: null, root_status: "active",
        last_job_status: "running", last_terminal_job_status: "failed",
      }),
      // 7) 反例：已启动后取消 -> 空闲
      canvas("反例-已取消", 0, {
        job_count: 1, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: startedAt, ended_at: endedAt, root_status: "active", report_status: null,
        last_job_status: "cancelled", last_terminal_job_status: "cancelled",
      }),
      // 8) 单项运行成功还不能证明整个任务已收尾。
      canvas("反例-重跑成功", 0, {
        job_count: 2, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: startedAt, ended_at: endedAt, root_status: "active", report_status: null,
        last_job_status: "succeeded", last_terminal_job_status: "succeeded",
      }),
      // 9) 反例：已有有效报告，尽管存在失败终态 Job -> 已完成
      canvas("反例-有效报告", 0, {
        job_count: 3, active_count: 0, execution_active_count: 0, has_running_job: false,
        started_at: startedAt, ended_at: endedAt, root_status: "succeeded", report_status: "succeeded",
        last_job_status: "failed", last_terminal_job_status: "failed",
      }),
    ];

    await act(async () => env.request().resolve(samples));
    await env.clickAttentionAll();

    const badgeByTitle = new Map<string, { text: string; title: string }>();
    for (const article of env.container.querySelectorAll("article")) {
      const linkText = article.querySelector("a")?.textContent?.trim() ?? "";
      const pill = article.querySelector("span.inline-flex.rounded-full");
      badgeByTitle.set(linkText, {
        text: pill?.textContent?.trim() ?? "",
        title: pill?.getAttribute("title") ?? "",
      });
    }

    assert.equal(badgeByTitle.get("正例-失败")?.text, "运行失败");
    assert.match(badgeByTitle.get("正例-失败")?.title ?? "", /失败/);
    assert.equal(badgeByTitle.get("正例-失联")?.text, "运行失联");
    assert.match(badgeByTitle.get("正例-失联")?.title ?? "", /失联/);
    assert.equal(badgeByTitle.get("正例-超时")?.text, "运行超时");
    assert.match(badgeByTitle.get("正例-超时")?.title ?? "", /超时/);

    assert.equal(badgeByTitle.get("反例-空画布")?.text, "空闲");
    assert.equal(badgeByTitle.get("反例-已暂停")?.text, "已暂停");
    assert.equal(badgeByTitle.get("反例-并发运行")?.text, "进行中");
    assert.equal(badgeByTitle.get("反例-已取消")?.text, "空闲");
    assert.equal(badgeByTitle.get("反例-重跑成功")?.text, "未收尾");
    assert.equal(badgeByTitle.get("反例-有效报告")?.text, "已完成");
  } finally {
    env.cleanup();
  }
});

test("#1822 未收尾任务卡片在目标非空且创建与结束顺序相反时原位说明并区分最后创建的运行", async () => {
  const env = await mountTasksPage();
  const base = {
    job_count: 2, active_count: 0, execution_active_count: 0, has_running_job: false,
    started_at: "2026-12-20T01:00:00.000Z", ended_at: "2026-12-20T01:10:00.000Z",
    root_status: "active", report_status: null,
  };
  try {
    await act(async () => env.request().resolve([
      canvas("顺序相反-未收尾", 0, {
        ...base,
        target_json: { content: "核对目标站点的权限与回调路径" },
        last_job_id: "job-b-created-later",
        last_job_status: "failed",
        last_terminal_job_id: "job-a-finished-last",
        last_terminal_job_status: "succeeded",
      }),
      canvas("同运行成功-未收尾", 0, {
        ...base,
        job_count: 1,
        target_json: { content: "核对单次成功但无报告的任务" },
        last_job_id: "job-c-only",
        last_job_status: "succeeded",
        last_terminal_job_id: "job-c-only",
        last_terminal_job_status: "succeeded",
      }),
    ]));

    await env.select("未收尾");
    assert.deepEqual(env.cardTitles(), ["顺序相反-未收尾", "同运行成功-未收尾"]);
    assert.equal(env.detailCalls(), 0);

    const cards = [...env.container.querySelectorAll("article")];
    const reversedCard = cards.find((card) => card.textContent.includes("顺序相反-未收尾"));
    assert.ok(reversedCard);
    const reversedPill = reversedCard.querySelector("span.inline-flex.rounded-full");
    assert.equal(reversedPill?.textContent?.trim(), "未收尾");
    assert.equal(reversedPill?.getAttribute("title"), "最后结束的运行成功，任务尚无完成记录或有效报告。");
    assert.match(reversedCard.textContent, /核对目标站点的权限与回调路径/);
    assert.match(reversedCard.textContent, /最后结束的运行成功，任务尚无完成记录或有效报告。/);
    assert.match(reversedCard.textContent, /最后创建的运行 · 失败/);
    assert.doesNotMatch(reversedCard.textContent, /最近运行 · 失败/);
    assert.doesNotMatch(reversedCard.textContent, /查看中断详情/);

    const singleCard = cards.find((card) => card.textContent.includes("同运行成功-未收尾"));
    assert.ok(singleCard);
    assert.match(singleCard.textContent, /核对单次成功但无报告的任务/);
    assert.match(singleCard.textContent, /最后结束的运行成功，任务尚无完成记录或有效报告。/);
    assert.doesNotMatch(singleCard.textContent, /最近运行 · 成功/);
    assert.doesNotMatch(singleCard.textContent, /最后创建的运行/);

    await env.poll();
    await act(async () => env.request().resolve([
      canvas("顺序相反-未收尾", 0, {
        ...base,
        target_json: { content: "核对目标站点的权限与回调路径" },
        report_status: "succeeded",
        last_job_id: "job-b-created-later",
        last_job_status: "failed",
        last_terminal_job_id: "job-a-finished-last",
        last_terminal_job_status: "succeeded",
      }),
    ]));
    assert.deepEqual(env.cardTitles(), []);
    assert.equal(env.detailCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test("#1918 任务卡仅在 open_human_request_count > 0 时显示「待人工」角标，并区分恢复移交/已回复/暂停叠加/并发等待/未归因", async () => {
  const env = await mountTasksPage();
  const baseDiag = {
    last_progress_source: "尚无已结束运行",
    available_actions: ["查看运行详情"],
    missing_evidence: null,
    created_vs_finished_diverged: false,
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    last_created_job_id: "00000000-0000-4000-8000-00000000000b",
    last_created_job_status: "waiting_human",
    read_only: true as const,
    authorizes_retry: false as const,
  };
  const samples: CanvasSummary[] = [
    // 1) 真实开放人工请求（正例）
    canvas("真实开放人工", 0, {
      job_count: 1, active_count: 1, execution_active_count: 1,
      last_job_status: "waiting_human",
      open_human_request_count: 1,
      answered_human_resume_count: 0,
      platform_recovery_wait_count: 0,
      unfinished_diagnostic: {
        ...baseDiag,
        kind: "waiting_human",
        stop_reason: "存在运行正在等待人工回复，任务尚未结束。",
        blocker: "WAITING_HUMAN_RESPONSE",
        owner: "任务负责人",
      },
    }),
    // 2) 已回复待自动续接（无开放问题 -> 不显示「待人工」）
    canvas("已回复待续接", 0, {
      job_count: 1, active_count: 1, execution_active_count: 1,
      last_job_status: "waiting_human",
      open_human_request_count: 0,
      answered_human_resume_count: 1,
      platform_recovery_wait_count: 0,
      unfinished_diagnostic: {
        ...baseDiag,
        kind: "answered_human_resuming",
        stop_reason: "人工请求已回复，正在等待平台自动续接执行。",
        blocker: "HUMAN_RESPONSE_PENDING_RESUME",
        owner: "平台自动恢复",
      },
    }),
    // 3) 平台完成恢复移交（无开放问题 -> 不显示「待人工」）
    canvas("平台恢复移交", 0, {
      job_count: 1, active_count: 1, execution_active_count: 1,
      last_job_status: "waiting_human",
      open_human_request_count: 0,
      answered_human_resume_count: 0,
      platform_recovery_wait_count: 1,
      unfinished_diagnostic: {
        ...baseDiag,
        kind: "platform_recovery_wait",
        stop_reason: "平台正在核对未结清外部操作并等待自动恢复，无需人工回复。",
        blocker: "PLATFORM_COMPLETION_RECOVERY",
        owner: "平台自动恢复",
      },
    }),
    // 4) 暂停叠加开放人工请求（保留「待人工」）
    canvas("暂停叠加待人工", 0, {
      job_count: 1, active_count: 1, execution_active_count: 1,
      execution_state: "pausing",
      last_job_status: "waiting_human",
      open_human_request_count: 1,
      unfinished_diagnostic: {
        ...baseDiag,
        kind: "waiting_human",
        stop_reason: "存在运行正在等待人工回复，任务尚未结束。",
        blocker: "WAITING_HUMAN_RESPONSE",
        owner: "任务负责人",
      },
    }),
    // 5) 并发较早 Job 等待人工、最新 Job 正在运行（保留「待人工」）
    canvas("并发较早待人工", 0, {
      job_count: 2, active_count: 2, execution_active_count: 2,
      has_running_job: true,
      last_job_status: "running",
      open_human_request_count: 1,
      unfinished_diagnostic: {
        ...baseDiag,
        kind: "waiting_human",
        stop_reason: "存在运行正在等待人工回复，任务尚未结束。",
        blocker: "WAITING_HUMAN_RESPONSE",
        owner: "任务负责人",
      },
    }),
    // 6) 纯网关用量待核实 + 未归因 waiting_human（无开放问题 -> 不显示「待人工」，责任方为平台管理员）
    canvas("未归因等待", 0, {
      job_count: 1, active_count: 1, execution_active_count: 1,
      last_job_status: "waiting_human",
      open_human_request_count: 0,
      answered_human_resume_count: 0,
      platform_recovery_wait_count: 0,
      unfinished_diagnostic: {
        ...baseDiag,
        kind: "waiting_state_unattributed",
        stop_reason: "运行处于等待状态，但缺少可回复问题或恢复移交依据，待核对。",
        blocker: "WAITING_STATE_UNATTRIBUTED",
        owner: "平台管理员",
      },
    }),
  ];
  try {
    await act(async () => env.request().resolve(samples));
    const cardByTitle = (title: string) => {
      const card = [...env.container.querySelectorAll("article")].find((el) => el.textContent?.includes(title));
      assert.ok(card, `missing card ${title}`);
      return card;
    };

    for (const title of ["真实开放人工", "暂停叠加待人工", "并发较早待人工"]) {
      const text = cardByTitle(title).textContent ?? "";
      assert.match(text, /待人工/, `${title} 应展示待人工角标`);
      assert.match(text, /任务负责人/, `${title} 责任方应为任务负责人`);
    }
    for (const [title, owner] of [
      ["已回复待续接", "平台自动恢复"],
      ["平台恢复移交", "平台自动恢复"],
      ["未归因等待", "平台管理员"],
    ] as const) {
      const card = cardByTitle(title);
      const text = card.textContent ?? "";
      assert.doesNotMatch(text, /待人工/, `${title} 无开放人工请求，不得展示待人工角标`);
      for (const control of card.querySelectorAll("button, a")) {
        const label = control.textContent?.trim() ?? "";
        if (label === title) continue;
        assert.doesNotMatch(label, /回复|待人工/, `${title} 无开放人工请求，不得展示回复按钮或待人工入口`);
      }
      assert.match(text, new RegExp(owner), `${title} 责任方应为 ${owner}`);
    }
    assert.match(cardByTitle("未归因等待").textContent ?? "", /待核对/);
  } finally {
    env.cleanup();
  }
});

test("空态点击开启目标驱动后提交 saveGoal 并触发 ProjectGoalBar 刷新", async () => {
  const { goalAutopilotApi } = await import("../components/goal-autopilot/goal-autopilot-api.js");
  const saved: Array<{ projectId: string; body: { goal_text: string; max_concurrent_tasks?: number } }> = [];
  let getCalls = 0;
  const saveMock = mock.method(goalAutopilotApi, "saveGoal", async (projectId: string, body: { goal_text: string; max_concurrent_tasks?: number }) => {
    saved.push({ projectId, body });
    return {
      view_omitted: true as const,
      project_id: projectId,
      goal_round_id: "round-1",
      round_number: 1,
      revision: 1,
      status: "active" as const,
      autopilot_enabled: true,
    };
  });
  const env = await mountTasksPage({
    initialPath: "/projects/A/tasks?task_view=all&task_expanded=older_history&source=test",
    projects: [{ id: "A", name: "测试项目", status: "active" } as Project],
    goalAutopilotGet: async (projectId: string) => {
      getCalls += 1;
      return {
        project_id: projectId,
        ui_mode: "unset" as const,
        current_round: null,
        slots: { project_limit: 2, occupied_slots: 0, free_slots: 2, running_count: 0, waiting_human_count: 0, idle_count: 0, completed_count: 0, failed_count: 0, paused_count: 0, scheduled_count: 0 },
        in_flight_decision_job: null,
        latest_decision_job: null,
        platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
        waiting_human_tasks: [],
        latest_decision: null,
        decisions: [],
        messages: [],
        past_rounds: [],
      };
    },
  });
  try {
    await act(async () => env.request().resolve([]));
    const beforeGets = getCalls;
    const emptyCreateBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.trim() === "开启目标驱动");
    assert.ok(emptyCreateBtn, "空态应渲染开启目标驱动主按钮");
    await act(async () => { emptyCreateBtn.click(); });

    const goalTextarea = env.container.querySelector<HTMLTextAreaElement>("#task-goal-text");
    assert.ok(goalTextarea, "目标驱动表单应包含多行 textarea");
    const DomEvent = goalTextarea.ownerDocument.defaultView!.Event;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(goalTextarea), "value")?.set;
      setter?.call(goalTextarea, "完成登录与支付链路高危审计");
      goalTextarea.dispatchEvent(new DomEvent("input", { bubbles: true }));
      goalTextarea.dispatchEvent(new DomEvent("change", { bubbles: true }));
    });
    const taskForm = goalTextarea.closest("form");
    const submitBtn = taskForm?.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submitBtn);
    assert.match(submitBtn.textContent ?? "", /开启目标驱动/);
    await act(async () => { submitBtn.click(); });

    assert.equal(env.params().toString(), "task_view=all&task_expanded=older_history&source=test");
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.projectId, "A");
    assert.equal(saved[0]?.body.goal_text, "完成登录与支付链路高危审计");
    assert.ok(getCalls > beforeGets, "提交后应触发 ProjectGoalBar 刷新");
  } finally {
    saveMock.mock.restore();
    env.cleanup();
  }
});

test("#2088 从地址恢复筛选，取消创建只移除表单参数，后续清除与切换均写回地址", async () => {
  const saved = "task_filter=archived&task_view=all&task_expanded=older_history&task_date=2026-12-14..2026-12-20&source=test";
  const env = await mountTasksPage({
    initialPath: "/projects/A/tasks?" + saved + "&mode=goal&compose=&asset_version=x&asset_sha256=y&asset_id=a&asset_key=k&asset_ver=1",
    projects: [{ id: "A", name: "测试项目", status: "active" } as Project],
  });
  try {
    assert.equal(env.requests[0]?.status, "archived");
    assert.ok(env.requests[0]?.range?.time_from);
    await act(async () => env.request().resolve([]));
    await env.clickButton("取消");
    assert.equal(env.params().toString(), saved);
    assert.equal(env.container.querySelector("#task-goal-text"), null);
    await env.clickButton("清除筛选");
    assert.equal(env.params().has("task_filter"), false);
    assert.equal(env.requests.at(-1)?.status, "active");
    await env.select("未收尾");
    assert.equal(env.params().get("task_filter"), "unfinished");
    await env.navigate("/projects/A/tasks");
    assert.equal(env.params().has("task_filter"), false);
    assert.doesNotMatch(env.text(), /清除筛选/);
  } finally {
    env.cleanup();
  }
});

test("#2002 任务卡精简：普通卡不写入长 prompt，终态卡隐藏行内暂停/优先级/重复状态，更多操作分组收纳", async () => {
  const env = await mountTasksPage();
  const longPrompt = `保密模板前缀：${"检查授权中间件与签名重放漏洞。".repeat(200)}`;
  try {
    await act(async () => env.request().resolve([
      canvas("已完成的支付回调审计任务", 2, {
        job_count: 15,
        active_count: 0,
        execution_active_count: 0,
        pending_count: 0,
        root_status: "succeeded",
        report_status: "succeeded",
        ended_at: "2026-12-29T12:00:00.000Z",
        started_at: "2026-12-29T10:00:00.000Z",
        last_terminal_job_id: "job-term-2002",
        last_terminal_job_status: "succeeded",
        last_job_id: "job-term-2002",
        last_job_status: "succeeded",
        last_job_priority: 450,
        confirmed_count: 1,
        target_json: { kind: "standard", content: longPrompt },
      }),
    ]));

    const card = env.container.querySelector("article");
    assert.ok(card, "应渲染任务卡片");
    const cardText = card.textContent ?? "";
    assert.doesNotMatch(cardText, /保密模板前缀/, "普通卡片不得将完整 target_json.content 写入 DOM");
    assert.doesNotMatch(cardText, /\bP450\b/, "不得常驻内部优先级 P450");
    assert.doesNotMatch(cardText, /最近运行 · 已完成/, "不得与主状态胶囊重复显示已完成");

    const primaryArea = card.querySelector(".ds-task-card-primary");
    assert.equal(primaryArea?.querySelectorAll("button").length ?? 0, 0, "终态已完成卡片不得行内平铺暂停按钮");

    const menuTrigger = card.querySelector<HTMLButtonElement>('button[aria-label="更多任务操作"]');
    assert.ok(menuTrigger, "应渲染更多任务操作菜单触发器");
    const popover = card.querySelector<HTMLFieldSetElement>('fieldset[aria-label="任务操作"]');
    assert.ok(popover, "应挂载任务操作 popover 菜单");
    const menuText = popover.textContent ?? "";
    assert.match(menuText, /恢复/);
    assert.match(menuText, /归档/);
    assert.ok(popover.querySelector(".ds-menu-divider"), "维护与危险操作之间应有分隔线");
    assert.match(menuText, /重试/);
    assert.match(menuText, /删除/);
  } finally {
    env.cleanup();
  }
});

test("#2127 未收尾筛选命中阻断诊断与失败未收尾任务，排除正常完成、正常运行、暂停与主动等待/自动恢复态", async () => {
  const baseDiag = {
    last_progress_source: "最后结束的运行",
    stop_reason: "未收尾",
    available_actions: ["查看运行详情"],
    owner: "任务负责人",
    missing_evidence: null,
    created_vs_finished_diverged: false,
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    last_created_job_id: null,
    last_created_job_status: null,
    read_only: true as const,
    authorizes_retry: false as const,
  };
  const env = await mountTasksPage();
  try {
    await act(async () => env.request().resolve([
      canvas("启动前失败", 0, {
        job_count: 1,
        started_at: null,
        ended_at: "2026-12-20T01:00:00.000Z",
        last_terminal_job_status: "failed",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "never_started_failed",
          stop_reason: "运行在进入执行前已终态结束",
          blocker: "NEVER_STARTED_TERMINAL",
        },
      }),
      canvas("已取消未报告", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:05:00.000Z",
        last_terminal_job_status: "cancelled",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "cancelled_unreported",
          stop_reason: "最后结束的运行已取消，暂无有效报告",
          blocker: "EXECUTION_CANCELLED",
        },
      }),
      canvas("根节点失败", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:05:00.000Z",
        root_status: "failed",
        last_terminal_job_status: "failed",
      }),
      canvas("报告失败", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:05:00.000Z",
        root_status: "active",
        report_status: "failed",
        last_terminal_job_status: "failed",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "interrupted",
          stop_reason: "最后结束的运行失败，当前无后续运行",
          blocker: "EXECUTION_FAILED",
          owner: "操作员",
        },
      }),
      canvas("根成功但报告失败", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:05:00.000Z",
        root_status: "succeeded",
        report_status: "failed",
        last_terminal_job_status: "succeeded",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "none",
          stop_reason: "已有实际执行且根节点或报告已成功收口。",
          blocker: null,
          owner: "无需处理",
        },
      }),
      canvas("未结清外部操作", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:05:00.000Z",
        root_status: "succeeded",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "unsettled_effect",
          stop_reason: "存在未结清外部操作，请核对回执",
          blocker: "EXTERNAL_EFFECT_UNSETTLED",
        },
      }),
      canvas("过期报告阶段无终态", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: null,
        root_status: "reporting",
        report_status: "generating",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "none",
          stop_reason: "历史记录停留在报告/分析阶段，但当前无活动运行，无法确认报告是否仍在生成。",
          blocker: "MISSING_COMPLETION_OR_REPORT",
        },
      }),
      canvas("未归因等待", 0, {
        job_count: 1,
        active_count: 1,
        execution_active_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        last_job_status: "waiting_human",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "waiting_state_unattributed",
          stop_reason: "运行处于等待状态，但缺少可回复问题或恢复移交依据，待核对。",
          blocker: "WAITING_STATE_UNATTRIBUTED",
          owner: "平台管理员",
        },
      }),
      canvas("主动暂停", 0, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:05:00.000Z",
        execution_state: "paused",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "paused",
          stop_reason: "任务执行门禁已暂停，不会领取新的运行。",
          blocker: "TASK_EXECUTION_PAUSED",
          owner: "操作员",
        },
      }),
      canvas("暂停排空中", 0, {
        job_count: 1,
        active_count: 1,
        execution_active_count: 1,
        has_running_job: true,
        started_at: "2026-12-20T01:00:00.000Z",
        execution_state: "pausing",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "paused",
          stop_reason: "已请求暂停，仍有 1 个运行在安全收尾。",
          blocker: "TASK_EXECUTION_PAUSED",
          owner: "操作员",
        },
      }),
      canvas("等待人工回复", 0, {
        job_count: 1,
        active_count: 1,
        execution_active_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        last_job_status: "waiting_human",
        open_human_request_count: 1,
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "waiting_human",
          stop_reason: "存在运行正在等待人工回复，任务尚未结束。",
          blocker: "WAITING_HUMAN_RESPONSE",
        },
      }),
      canvas("已回复待续接", 0, {
        job_count: 1,
        active_count: 1,
        execution_active_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        last_job_status: "waiting_human",
        answered_human_resume_count: 1,
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "answered_human_resuming",
          stop_reason: "人工请求已回复，正在等待平台自动续接执行。",
          blocker: "HUMAN_RESPONSE_PENDING_RESUME",
          owner: "平台自动恢复",
        },
      }),
      canvas("平台恢复等待", 0, {
        job_count: 1,
        active_count: 1,
        execution_active_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        last_job_status: "waiting_human",
        platform_recovery_wait_count: 1,
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "platform_recovery_wait",
          stop_reason: "已移交平台完成恢复等待，正在按计划自动核对，无需人工回复。",
          blocker: "PLATFORM_COMPLETION_RECOVERY",
          owner: "平台自动恢复",
        },
      }),
      canvas("正常已完成", 1, {
        job_count: 1,
        started_at: "2026-12-20T01:00:00.000Z",
        ended_at: "2026-12-20T01:10:00.000Z",
        root_status: "succeeded",
        report_status: "succeeded",
        last_terminal_job_status: "succeeded",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "none",
          stop_reason: "已有实际执行且根节点或报告已成功收口。",
          blocker: null,
          owner: "无需处理",
        },
      }),
      canvas("正常活跃运行中", 0, {
        job_count: 1,
        active_count: 1,
        execution_active_count: 1,
        has_running_job: true,
        started_at: "2026-12-20T01:00:00.000Z",
        unfinished_diagnostic: {
          ...baseDiag,
          kind: "none",
          stop_reason: "当前仍有 1 个活动运行。",
          blocker: null,
          owner: "无需处理",
        },
      }),
    ]));

    await env.select("未收尾");
    const titles = env.cardTitles();
    assert.deepEqual(
      new Set(titles),
      new Set([
        "启动前失败",
        "已取消未报告",
        "根节点失败",
        "报告失败",
        "根成功但报告失败",
        "未结清外部操作",
        "过期报告阶段无终态",
        "未归因等待",
      ]),
    );
    for (const excluded of ["主动暂停", "暂停排空中", "等待人工回复", "已回复待续接", "平台恢复等待", "正常已完成", "正常活跃运行中"]) {
      assert.ok(!titles.includes(excluded), `should exclude ${excluded}`);
    }
  } finally {
    env.cleanup();
  }
});

test("#2096 时间空态清除日期后仍查询已归档任务", async () => {
  const env = await mountTasksPage({ initialPath: "/projects/A/tasks?task_date=2026-12-14..2026-12-20" });
  try {
    await act(async () => env.request().resolve([]));
    await env.select("已归档");
    assert.ok(env.requests.at(-1)?.range?.time_from);
    await act(async () => env.request().resolve([]));
    await env.clickButton("清除时间筛选");
    assert.equal(env.requests.at(-1)?.range, undefined);
    assert.equal(env.requests.at(-1)?.status, "archived");
    await act(async () => env.request().resolve([]));
    assert.match(env.text(), /暂无已归档任务/);
  } finally {
    env.cleanup();
  }
});
