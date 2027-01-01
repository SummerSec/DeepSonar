import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { ProjectFindingReportItem, ProjectReportAggregation } from "./api";

function installDom(url: string) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  setGlobal("window", dom.window);
  setGlobal("document", dom.window.document);
  setGlobal("navigator", dom.window.navigator);
  setGlobal("HTMLElement", dom.window.HTMLElement);
  setGlobal("HTMLInputElement", dom.window.HTMLInputElement);
  setGlobal("HTMLButtonElement", dom.window.HTMLButtonElement);
  setGlobal("SVGElement", dom.window.SVGElement);
  setGlobal("Event", dom.window.Event);
  setGlobal("MouseEvent", dom.window.MouseEvent);
  setGlobal("KeyboardEvent", dom.window.KeyboardEvent);
  setGlobal("Node", dom.window.Node);
  setGlobal("getComputedStyle", dom.window.getComputedStyle.bind(dom.window));
  setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
  setGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dom.window.matchMedia = () => ({
    matches: false, media: "", onchange: null, addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }) as MediaQueryList;
  const cleanup = () => {
    dom.window.close();
    for (const [k, d] of prev) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  };
  return { dom, cleanup };
}

test("#1940 FindingReportList 默认将已处置漏洞报告收敛至二级区，保留展开与下载入口", async () => {
  const { dom, cleanup } = installDom("http://127.0.0.1/");
  try {
    const { FindingReportList } = await import("./FindingReportList");
    const items: ProjectFindingReportItem[] = [
      {
        finding_id: "f-open",
        title: "SQL 注入（待跟进）",
        severity: "high",
        verify_status: "confirmed",
        disposition: "open",
        report: { id: "rep-open", finding_id: "f-open", project_id: "p1", version: 1, status: "succeeded", created_at: "2026-12-27T00:00:00Z", updated_at: "2026-12-27T00:00:00Z" } as ProjectFindingReportItem["report"],
      },
      {
        finding_id: "f-archived",
        title: "XSS（已归档）",
        severity: "medium",
        verify_status: "confirmed",
        disposition: "archived",
        report: { id: "rep-arch", finding_id: "f-archived", project_id: "p1", version: 2, status: "succeeded", created_at: "2026-12-20T00:00:00Z", updated_at: "2026-12-20T00:00:00Z" } as ProjectFindingReportItem["report"],
      },
    ];
    const container = dom.window.document.getElementById("root")!;
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <FindingReportList items={items} findingHref={(id) => `/projects/p1/findings?finding=${id}`} />
        </MemoryRouter>,
      );
    });
    assert.match(container.textContent ?? "", /SQL 注入（待跟进）/);
    assert.doesNotMatch(container.textContent ?? "", /XSS（已归档）/);
    const toggle = container.querySelector<HTMLButtonElement>(".attn-bucket-toggle");
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.match(toggle.textContent ?? "", /已处置漏洞报告.*1/);
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.match(container.textContent ?? "", /XSS（已归档）/);
    assert.match(container.textContent ?? "", /下载/);
    act(() => root.unmount());
  } finally {
    cleanup();
  }
});

test("#1940 ProjectReportsPage 默认聚焦待行动与近期结果，展开/切全量写入 URL 并支持刷新保留", async () => {
  const { dom, cleanup } = installDom("http://127.0.0.1/projects/p1/reports");
  const { api } = await import("./api");
  const origProjectReports = api.projectReports;
  const origSetInterval = dom.window.setInterval;
  dom.window.setInterval = (() => 1) as unknown as typeof dom.window.setInterval;
  dom.window.clearInterval = () => {};
  const recentIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();

  const mockAgg: ProjectReportAggregation = {
    project_id: "p1",
    tasks: [
      {
        canvas_id: "c1",
        title: "任务-近期失败总报告",
        kind: "standard",
        status: "active",
        created_at: oldIso,
        archived_at: null,
        task_reports: [{ id: "tr-fail", canvas_id: "c1", project_id: "p1", version: 1, status: "failed", created_at: oldIso, updated_at: oldIso, summary_json: { generated_at: oldIso } } as unknown as ProjectReportAggregation["tasks"][0]["task_reports"][0]],
        finding_reports: [
          {
            finding_id: "f-open",
            title: "高危命令执行",
            severity: "critical",
            verify_status: "confirmed",
            disposition: "open",
            report: { id: "fr-open", finding_id: "f-open", project_id: "p1", version: 1, status: "succeeded", created_at: recentIso, updated_at: recentIso, summary_json: { generated_at: recentIso } } as unknown as ProjectFindingReportItem["report"],
          },
          {
            finding_id: "f-fp",
            title: "历史误报漏洞",
            severity: "low",
            verify_status: "confirmed",
            disposition: "rejected_fp",
            report: { id: "fr-fp", finding_id: "f-fp", project_id: "p1", version: 1, status: "succeeded", created_at: recentIso, updated_at: recentIso, summary_json: { generated_at: recentIso } } as unknown as ProjectFindingReportItem["report"],
          },
        ],
      },
      {
        canvas_id: "c2",
        title: "任务-15天前总报告",
        kind: "standard",
        status: "active",
        created_at: oldIso,
        archived_at: null,
        task_reports: [{ id: "tr-old", canvas_id: "c2", project_id: "p1", version: 1, status: "succeeded", created_at: oldIso, updated_at: oldIso, summary_json: { generated_at: oldIso } } as unknown as ProjectReportAggregation["tasks"][0]["task_reports"][0]],
        finding_reports: [],
      },
    ],
  };

  api.projectReports = async () => mockAgg;
  let lastSearch = "";
  let navigate!: ReturnType<typeof useNavigate>;
  function LocationProbe() {
    navigate = useNavigate();
    lastSearch = useLocation().search;
    return null;
  }

  try {
    const { ProjectReportsPage } = await import("./pages/ProjectReportsPage");
    const container = dom.window.document.getElementById("root")!;
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/projects/p1/reports"]}>
          <LocationProbe />
          <Routes>
            <Route path="/projects/:projectId/reports" element={<ProjectReportsPage />} />
          </Routes>
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const queueText = container.querySelector('[aria-label="交付物队列"]')?.textContent ?? "";
    assert.match(queueText, /任务-近期失败总报告/);
    assert.match(queueText, /高危命令执行/);
    assert.doesNotMatch(queueText, /历史误报漏洞/);
    assert.doesNotMatch(queueText, /任务-15天前总报告/);
    assert.match(queueText, /已收敛 2 项/);

    // 展开「7 天前历史报告」并验证 URL 持久化
    const oldToggle = [...container.querySelectorAll<HTMLButtonElement>(".attn-bucket-toggle")]
      .find((btn) => /7 天前历史报告/.test(btn.textContent ?? ""));
    assert.ok(oldToggle);
    await act(async () => oldToggle.click());
    assert.match(container.querySelector('[aria-label="交付物队列"]')?.textContent ?? "", /任务-15天前总报告/);
    assert.match(lastSearch, /report_expanded=older_history/);

    // 切换到「全部报告」并验证 URL 持久化
    const allBtn = [...container.querySelectorAll<HTMLButtonElement>(".attn-bar button")]
      .find((btn) => btn.textContent?.trim() === "全部报告");
    assert.ok(allBtn);
    await act(async () => allBtn.click());
    assert.match(container.querySelector('[aria-label="交付物队列"]')?.textContent ?? "", /历史误报漏洞/);
    assert.match(lastSearch, /report_view=all/);

    // #2088 带筛选时切回重点关注应实际退出全量匹配，保留展开状态和无关参数。
    await act(async () => navigate(lastSearch + "&report_kind=finding_report&report_status=readable&report_date=2026-12-14..2026-12-20&source=test"));
    const search = container.querySelector<HTMLInputElement>(".rpt-page input[type=search]");
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(search, "高危");
      search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.match(container.textContent ?? "", /已按当前筛选展示全部匹配项（共 1 项）/);
    const focus = () => [...container.querySelectorAll<HTMLButtonElement>(".attn-bar button")]
      .find(btn => btn.textContent?.trim() === "重点关注")!;
    assert.equal(focus().getAttribute("aria-pressed"), "false");
    await act(async () => focus().click());
    assert.equal(focus().getAttribute("aria-pressed"), "true");
    assert.equal(container.querySelector<HTMLInputElement>(".rpt-page input[type=search]")?.value, "");
    assert.equal(lastSearch, "?report_expanded=older_history&source=test");
    assert.match(container.querySelector('[aria-label="交付物队列"]')?.textContent ?? "", /任务-近期失败总报告/);

    act(() => root.unmount());
  } finally {
    api.projectReports = origProjectReports;
    dom.window.setInterval = origSetInterval;
    cleanup();
  }
});

test("#1940 TasksPage 默认聚焦运行/待人工/异常/近期有结果任务，折叠低优与历史并写入 URL", async () => {
  const { dom, cleanup } = installDom("http://127.0.0.1/projects/p1/tasks");
  const { api } = await import("./api");
  const { AuthProvider } = await import("./auth");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { goalAutopilotApi } = await import("./components/goal-autopilot/goal-autopilot-api");
  const origCanvases = api.canvases;
  const origProjects = api.projects;
  const origAuthStatus = api.authStatus;
  const origGoalGet = goalAutopilotApi.get;
  const origSetInterval = dom.window.setInterval;
  const origClearInterval = dom.window.clearInterval;
  dom.window.setInterval = (() => 1) as unknown as typeof dom.window.setInterval;
  dom.window.clearInterval = () => {};

  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const baseCanvas = {
    target_json: { kind: "standard" },
    status: "active" as const,
    archived_at: null,
    started_at: nowIso,
    ended_at: nowIso,
    job_count: 1,
    active_count: 0,
    execution_active_count: 0,
    pending_count: 0,
    has_running_job: false,
    execution_state: "paused" as const,
    root_status: "succeeded",
    report_status: null,
    finding_count: 0,
    confirmed_count: 0,
    last_job_id: "job-1",
    last_job_status: "succeeded",
    last_job_priority: 0,
    last_job_at: nowIso,
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    created_at: nowIso,
  };

  api.projects = async () => [];
  api.authStatus = async () => ({
    auth_required: false,
    has_users: true,
    bootstrap_available: false,
    default_admin_credentials_active: false,
    session_ttl_days: 1,
  });
  goalAutopilotApi.get = async (projectId: string) => ({
    project_id: projectId,
    ui_mode: "unset",
    current_round: null,
    slots: {
      project_limit: 2, occupied_slots: 0, free_slots: 2, running_count: 0,
      waiting_human_count: 0, idle_count: 0, completed_count: 0, failed_count: 0,
      paused_count: 0, scheduled_count: 0,
    },
    in_flight_decision_job: null,
    latest_decision_job: null,
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waiting_human_tasks: [],
    latest_decision: null,
    decisions: [],
    messages: [],
    past_rounds: [],
  });
  api.canvases = async () => [
    { ...baseCanvas, id: "t-run", title: "运行中任务", active_count: 1, has_running_job: true, ended_at: null, execution_state: "running" },
    { ...baseCanvas, id: "t-confirmed", title: "近期已确认任务", finding_count: 1, confirmed_count: 1, confirmed_open_count: 1 },
    { ...baseCanvas, id: "t-empty", title: "近期无发现任务", finding_count: 0 },
    { ...baseCanvas, id: "t-pending", title: "仅待验证任务", finding_count: 2, confirmed_count: 0, confirmed_open_count: 0 },
    { ...baseCanvas, id: "t-old", title: "15天前历史任务", created_at: oldIso, started_at: oldIso, ended_at: oldIso, last_job_at: oldIso, confirmed_count: 1, confirmed_open_count: 1 },
  ];

  let lastSearch = "";
  function LocationProbe() {
    lastSearch = useLocation().search;
    return null;
  }

  try {
    const { TasksPage } = await import("./pages/TasksPage");
    const container = dom.window.document.getElementById("root")!;
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/projects/p1/tasks"]}>
          <LocationProbe />
          <AuthProvider>
            <ConfirmDialogProvider>
              <Routes>
                <Route path="/projects/:projectId/tasks" element={<TasksPage />} />
              </Routes>
            </ConfirmDialogProvider>
          </AuthProvider>
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    assert.match(text, /运行中任务/);
    assert.match(text, /近期已确认任务/);
    assert.doesNotMatch(text, /近期无发现任务/);
    assert.doesNotMatch(text, /仅待验证任务/);
    assert.doesNotMatch(text, /15天前历史任务/);
    assert.match(text, /已折叠 3 项（含待验证 1 项）/);
    assert.doesNotMatch(text, /已收敛 3 项/);
    assert.doesNotMatch(container.querySelector(".attn-bar")?.textContent ?? "", /查看全部（/);
    assert.doesNotMatch(container.querySelector(".attn-bar")?.textContent ?? "", /无发现 \d+/);

    // 展开「近期无发现」写入 URL
    const emptyToggle = [...container.querySelectorAll<HTMLButtonElement>(".attn-bucket-toggle")]
      .find((btn) => /近期无发现/.test(btn.textContent ?? ""));
    assert.ok(emptyToggle);
    await act(async () => emptyToggle.click());
    assert.match(container.textContent ?? "", /近期无发现任务/);
    assert.match(lastSearch, /task_expanded=recent_no_findings/);

    // 切换「全部任务」写入 task_view=all
    const allBtn = [...container.querySelectorAll<HTMLButtonElement>(".attn-bar button")]
      .find((btn) => btn.textContent?.trim() === "全部任务");
    assert.ok(allBtn);
    await act(async () => allBtn.click());
    assert.match(container.textContent ?? "", /15天前历史任务/);
    assert.match(lastSearch, /task_view=all/);

    act(() => root.unmount());
  } finally {
    api.canvases = origCanvases;
    api.projects = origProjects;
    api.authStatus = origAuthStatus;
    goalAutopilotApi.get = origGoalGet;
    dom.window.setInterval = origSetInterval;
    dom.window.clearInterval = origClearInterval;
    cleanup();
  }
});

test("#2002 无重点任务但仍有待验证记录时，空态使用「已折叠」并明确提示待验证记录仍可展开", async () => {
  const { dom, cleanup } = installDom("http://127.0.0.1/projects/p1/tasks");
  const { api } = await import("./api");
  const { goalAutopilotApi } = await import("./components/goal-autopilot/goal-autopilot-api");
  const { AuthProvider } = await import("./auth");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const origCanvases = api.canvases;
  const origProjects = api.projects;
  const origAuthStatus = api.authStatus;
  const origGoalGet = goalAutopilotApi.get;
  const origSetInterval = dom.window.setInterval;
  const origClearInterval = dom.window.clearInterval;
  const nowIso = new Date().toISOString();

  dom.window.setInterval = (() => 1) as unknown as typeof dom.window.setInterval;
  dom.window.clearInterval = (() => {}) as typeof dom.window.clearInterval;
  api.authStatus = async () => ({
    auth_required: false,
    has_users: false,
    bootstrap_available: false,
    default_admin_credentials_active: false,
    session_ttl_days: 7,
  });
  api.projects = async () => [{
    id: "p1", name: "项目1", description: "", status: "active", created_at: nowIso, updated_at: nowIso,
  }] as Awaited<ReturnType<typeof api.projects>>;
  goalAutopilotApi.get = async (projectId: string) => ({
    project_id: projectId,
    ui_mode: "unset",
    current_round: null,
    slots: {
      project_limit: 2, occupied_slots: 0, free_slots: 2, running_count: 0,
      waiting_human_count: 0, idle_count: 0, completed_count: 0, failed_count: 0,
      paused_count: 0, scheduled_count: 0,
    },
    in_flight_decision_job: null,
    latest_decision_job: null,
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waiting_human_tasks: [],
    latest_decision: null,
    decisions: [],
    messages: [],
    past_rounds: [],
  });
  api.canvases = async () => [
    {
      id: "t-pending-only",
      title: "仅有待验证发现的任务",
      target_json: { kind: "standard", content: "核验接口" },
      created_at: nowIso,
      status: "active",
      archived_at: null,
      started_at: nowIso,
      ended_at: nowIso,
      job_count: 1,
      active_count: 0,
      execution_active_count: 0,
      pending_count: 0,
      execution_state: "running",
      root_status: "succeeded",
      report_status: null,
      last_terminal_job_id: "j-p1",
      last_terminal_job_status: "succeeded",
      finding_count: 2,
      confirmed_count: 0,
      confirmed_open_count: 0,
      last_job_id: "j-p1",
      last_job_status: "succeeded",
      last_job_priority: 100,
      last_job_at: nowIso,
    },
  ];

  try {
    const { TasksPage } = await import("./pages/TasksPage");
    const container = dom.window.document.getElementById("root")!;
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/projects/p1/tasks"]}>
          <AuthProvider>
            <ConfirmDialogProvider>
              <Routes>
                <Route path="/projects/:projectId/tasks" element={<TasksPage />} />
              </Routes>
            </ConfirmDialogProvider>
          </AuthProvider>
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    assert.match(text, /当前没有需要重点关注的任务/);
    assert.match(text, /已折叠 1 项（仅待验证 1）/);
    assert.doesNotMatch(text, /已收敛/);

    const pendingToggle = [...container.querySelectorAll<HTMLButtonElement>(".attn-bucket-toggle")]
      .find((btn) => /待验证/.test(btn.textContent ?? ""));
    assert.ok(pendingToggle);
    await act(async () => pendingToggle.click());
    assert.match(container.textContent ?? "", /仅有待验证发现的任务/);
    act(() => root.unmount());
  } finally {
    api.canvases = origCanvases;
    api.projects = origProjects;
    api.authStatus = origAuthStatus;
    goalAutopilotApi.get = origGoalGet;
    dom.window.setInterval = origSetInterval;
    dom.window.clearInterval = origClearInterval;
    cleanup();
  }
});
