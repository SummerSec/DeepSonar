import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { JSDOM } from "jsdom";
import {
  api,
  type DashboardOps,
  type DashboardOverview,
  type FindingSummary,
  type JobSummary,
  type Project,
} from "./api";
import type { DashboardSignalTab } from "./dashboard-overview";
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
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    localStorage: dom.window.localStorage,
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

function makeJob(index: number, overrides: Partial<JobSummary> = {}): JobSummary {
  const num = String(index).padStart(2, "0");
  const created = new Date(Date.UTC(2026, 11, 18, 10, index, 0)).toISOString();
  return {
    id: `job-${num}-aaaa-bbbb-cccc`,
    project_id: "proj-1",
    project_name: "pay-gateway",
    canvas_id: `canvas-${num}`,
    canvas_title: `任务 ${num}`,
    type: "verify",
    role_name: "verify",
    status: "succeeded",
    priority: 0,
    created_at: created,
    started_at: created,
    finished_at: new Date(Date.UTC(2026, 11, 18, 10, index, 30)).toISOString(),
    error: null,
    ...overrides,
  };
}

function makeFinding(overrides: Partial<FindingSummary> = {}): FindingSummary {
  return {
    id: "finding-1",
    project_id: "proj-1",
    project_name: "pay-gateway",
    job_id: "job-01-aaaa-bbbb-cccc",
    node_id: null,
    canvas_id: "canvas-01",
    fingerprint: "fp-1",
    title: "高危签名绕过",
    severity: "critical",
    profile: "security",
    category: "auth",
    tags_json: [],
    evidence_refs_json: [],
    scoring_json: {},
    location: "pkg/webhook/signature.go:88",
    summary: "签名校验缺少时间戳窗口",
    verify_status: "confirmed",
    disposition: "open",
    created_at: "2026-12-18T11:00:00.000Z",
    ...overrides,
  };
}

test("DashboardUptimeStrip keeps focus on the same Job across background inserts and hands off explicitly on eviction", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { DashboardUptimeStrip } = await import("./components/dashboard/DashboardUptimeStrip");

  const initialJobs = Array.from({ length: 24 }, (_, idx) => makeJob(idx + 1));
  const selected: string[] = [];
  const doc = env.dom.window.document;
  const rootEl = doc.getElementById("root")!;
  const root = createRoot(rootEl);

  const renderWith = async (jobs: JobSummary[]) => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement("button", { type: "button", id: "outside-control" }, "外部控件"),
          createElement(DashboardUptimeStrip, {
            jobs,
            freshClock: "10:30",
            onSelectJob: (job) => selected.push(job.id),
          }),
        ),
      );
    });
  };

  try {
    await renderWith(initialJobs);

    // 场景 1：聚焦中间运行 A (job-10) -> 后台刷新插入 job-25 -> 焦点仍停在 A 且触发 Enter/Click 打开的是 A。
    const job10Id = initialJobs[9]!.id;
    const job10Btn = doc.querySelector<HTMLButtonElement>(`button[data-job-id="${job10Id}"]`);
    assert.ok(job10Btn, "job-10 button must render");
    await act(async () => { job10Btn.focus(); });
    assert.equal((doc.activeElement as HTMLElement | null)?.dataset.jobId, job10Id);

    const afterInsert = [...initialJobs, makeJob(25, { status: "running", finished_at: null })];
    await renderWith(afterInsert);

    const activeAfterInsert = doc.activeElement as HTMLButtonElement | null;
    assert.equal(activeAfterInsert?.dataset.jobId, job10Id, "focus must stay on job-10 after new job arrives");
    assert.match(doc.querySelector(".ds-sb-uptime-scrub")?.textContent ?? "", /#job-10-/);

    await act(async () => { activeAfterInsert?.click(); });
    assert.deepEqual(selected, [job10Id], "activating focused bar after refresh must open job-10, not shifted neighbor");

    // 场景 2：聚焦窗口最老运行 (job-02) -> 再次插入 job-26 使其离开 24 次视窗 -> 显式移交焦点到最近邻并播报。
    const oldestVisibleId = afterInsert[1]!.id; // job-02 (job-01 already evicted by job-25)
    const nextOldestId = afterInsert[2]!.id; // job-03
    const oldestBtn = doc.querySelector<HTMLButtonElement>(`button[data-job-id="${oldestVisibleId}"]`);
    assert.ok(oldestBtn, "job-02 button must render at left edge");
    await act(async () => { oldestBtn.focus(); });
    assert.equal((doc.activeElement as HTMLElement | null)?.dataset.jobId, oldestVisibleId);

    const afterEvict = [...afterInsert, makeJob(26, { status: "running", finished_at: null })];
    await renderWith(afterEvict);

    const activeAfterEvict = doc.activeElement as HTMLButtonElement | null;
    assert.equal(activeAfterEvict?.dataset.jobId, nextOldestId, "evicted focused job must hand focus to nearest remaining bar");
    assert.match(
      doc.querySelector(".ds-sb-uptime-scrub")?.textContent ?? "",
      new RegExp(`原聚焦运行 #${oldestVisibleId.slice(0, 8)} 已移出近 24 次窗口，焦点已移至 #${nextOldestId.slice(0, 8)}`),
    );

    // 场景 3：原聚焦运行离开且窗口完全清空 -> 焦点显式落到条组容器，不掉回 body。
    await renderWith([]);
    assert.equal(doc.activeElement, doc.querySelector(".ds-sb-ubars"), "empty eviction must place focus on strip group");
    assert.match(
      doc.querySelector(".ds-sb-uptime-scrub")?.textContent ?? "",
      new RegExp(`原聚焦运行 #${nextOldestId.slice(0, 8)} 已移出近 24 次窗口`),
    );

    // 场景 4：用户主动将焦点移出运行条后，后台刷新不得抢夺焦点。
    await renderWith(initialJobs);
    const barBtn = doc.querySelector<HTMLButtonElement>(`button[data-job-id="${job10Id}"]`)!;
    const outsideBtn = doc.getElementById("outside-control") as HTMLButtonElement;
    await act(async () => { barBtn.focus(); });
    await act(async () => {
      barBtn.dispatchEvent(new env.dom.window.FocusEvent("blur", { bubbles: true, relatedTarget: outsideBtn }));
      outsideBtn.focus();
    });
    assert.equal(doc.activeElement, outsideBtn);
    await renderWith(afterInsert);
    assert.equal(doc.activeElement, outsideBtn, "background refresh must never steal focus from outside control");

    // 场景 5：用户点击运行条容器空白间隙（焦点落到 tabIndex=-1 的 groupRef 本身）后，后台刷新不得抢回旧柱条焦点。
    const barBtnAgain = doc.querySelector<HTMLButtonElement>(`button[data-job-id="${job10Id}"]`)!;
    const groupEl = doc.querySelector<HTMLDivElement>(".ds-sb-ubars")!;
    await act(async () => { barBtnAgain.focus(); });
    assert.equal((doc.activeElement as HTMLElement | null)?.dataset.jobId, job10Id);
    await act(async () => {
      barBtnAgain.dispatchEvent(new env.dom.window.FocusEvent("blur", { bubbles: true, relatedTarget: groupEl }));
      groupEl.focus();
    });
    assert.equal(doc.activeElement, groupEl);
    await renderWith([...afterInsert, makeJob(27, { status: "running", finished_at: null })]);
    assert.equal(doc.activeElement, groupEl, "background refresh must not steal focus back after clicking strip container gap");
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test("DashboardKeySignals tablist supports roving tabIndex, Arrow/Home/End keys, and tabpanel association", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { DashboardKeySignals } = await import("./components/dashboard/DashboardKeySignals");
  const { summarizeDashboardMetrics } = await import("./dashboard-overview");

  const overview: DashboardOverview = {
    generated_at: "2026-12-18T12:00:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: 1, tasks: 2, jobs: 2, findings: 1, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "running", count: 1 }],
      jobs: [{ key: "running", count: 1 }, { key: "failed", count: 1 }],
      findings: [{ key: "confirmed", count: 1 }],
    },
    periods: {
      today: { new_tasks: 1, completed_tasks: 0, new_findings: 1 },
      last_7d: { new_tasks: 2, completed_tasks: 1, new_findings: 1 },
    },
    trend_7d: [{ date: "2026-12-18", new_tasks: 1, completed_tasks: 0, new_findings: 1 }],
    active_projects: [],
    recent_activity: [],
  };
  const job = makeJob(1, { status: "failed", error: "pull timeout" });
  const finding = makeFinding();
  const metrics = summarizeDashboardMetrics({ overview, ops: null, jobs: [job], findings: [finding], loadedFocusCount: 0 });

  function Harness() {
    const [tab, setTab] = useState<DashboardSignalTab>("attention");
    return createElement(
      MemoryRouter,
      null,
      createElement(DashboardKeySignals, {
        activeTab: tab,
        onSelectTab: setTab,
        focusItems: [],
        findings: [finding],
        jobs: [job],
        projects: [{ id: "proj-1", name: "pay-gateway", activeJobs: 0, failedJobs: 1, taskCount: 2, findingCount: 1, lastAt: "2026-12-18T11:00:00.000Z" }],
        recentActivity: [],
        ops: null,
        windowSummary: metrics,
        sliceFilter: null,
        onClearSliceFilter: () => {},
        inspected: null,
        onInspect: () => {},
      }),
    );
  }

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const press = async (key: string) => {
    const active = doc.activeElement as HTMLElement | null;
    assert.ok(active, "a tab must be focused before sending key");
    await act(async () => {
      active.dispatchEvent(new env.dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  };

  try {
    await act(async () => { root.render(createElement(Harness)); });

    const tabs = () => [...doc.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')];
    assert.equal(tabs().length, 4);
    assert.deepEqual(tabs().map((t) => t.getAttribute("tabindex")), ["0", "-1", "-1", "-1"]);

    const assertPanelWired = (expectedIndex: number) => {
      const list = tabs();
      for (let i = 0; i < list.length; i += 1) {
        const tab = list[i]!;
        const isCurrent = i === expectedIndex;
        assert.equal(tab.getAttribute("aria-selected"), isCurrent ? "true" : "false");
        assert.equal(tab.getAttribute("tabindex"), isCurrent ? "0" : "-1");
        const panelId = tab.getAttribute("aria-controls");
        assert.ok(panelId, `tab ${i} must declare aria-controls`);
        const panel = doc.getElementById(panelId);
        assert.ok(panel, `tab ${i} aria-controls (${panelId}) must resolve to a mounted tabpanel`);
        assert.equal(panel.getAttribute("role"), "tabpanel");
        assert.equal(panel.getAttribute("aria-labelledby"), tab.id);
        assert.equal(panel.hidden, !isCurrent, `only active tabpanel (${expectedIndex}) may be visible`);
        assert.equal(panel.classList.contains("hidden"), !isCurrent, "inactive tabpanel must apply display:none class to prevent grid/flex override");
        assert.equal(panel.getAttribute("tabindex"), isCurrent ? "0" : null);
      }
    };

    assertPanelWired(0);
    await act(async () => { tabs()[0]!.focus(); });

    await press("ArrowRight");
    assert.equal(doc.activeElement, tabs()[1]);
    assertPanelWired(1);

    await press("End");
    assert.equal(doc.activeElement, tabs()[3]);
    assertPanelWired(3);

    await press("ArrowRight");
    assert.equal(doc.activeElement, tabs()[0], "ArrowRight on last tab wraps to first tab");
    assertPanelWired(0);

    await press("ArrowLeft");
    assert.equal(doc.activeElement, tabs()[3], "ArrowLeft on first tab wraps to last tab");
    assertPanelWired(3);

    await press("Home");
    assert.equal(doc.activeElement, tabs()[0]);
    assertPanelWired(0);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test("DashboardPage keyboard activation from KPI jumps into queue tablist and switches dimensions with Arrow keys", async t => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { DashboardPage } = await import("./pages/DashboardPage");

  const origApi = { ...api };
  const project: Project = { id: "proj-1", name: "pay-gateway", description: "支付审计", status: "active", created_at: "2026-12-18T10:00:00.000Z" };
  const job = makeJob(1, { status: "waiting_human", finished_at: null });
  const finding = makeFinding();
  const overview: DashboardOverview = {
    generated_at: "2026-12-18T12:00:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: 1, tasks: 1, jobs: 1, findings: 1, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "running", count: 1 }],
      jobs: [{ key: "waiting_human", count: 1 }],
      findings: [{ key: "confirmed", count: 1 }],
    },
    periods: {
      today: { new_tasks: 1, completed_tasks: 0, new_findings: 1 },
      last_7d: { new_tasks: 1, completed_tasks: 0, new_findings: 1 },
    },
    trend_7d: [{ date: "2026-12-18", new_tasks: 1, completed_tasks: 0, new_findings: 1 }],
    active_projects: [{ id: "proj-1", name: "pay-gateway", status: "active", active_jobs: 1, task_count: 1, finding_count: 1, last_activity_at: "2026-12-18T11:00:00.000Z" }],
    recent_activity: [],
  };
  const ops: DashboardOps = {
    generated_at: "2026-12-18T12:00:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    query_planes: { snapshot: "current", throughput: "history" },
    totals: overview.totals,
    findings: {
      severity: [{ key: "critical", count: 1 }],
      disposition: [{ key: "open", count: 1 }],
      verify_status: [{ key: "confirmed", count: 1 }],
      open_high_risk: {
        total: 1,
        truncated: false,
        limit: 20,
        items: [{
          id: finding.id,
          title: finding.title,
          severity: "critical",
          verify_status: "confirmed",
          disposition: "open",
          project_id: "proj-1",
          project_name: "pay-gateway",
          canvas_id: "canvas-01",
          created_at: finding.created_at,
        }],
      },
      coverage: { projects_with_findings: 1, projects: 1, tasks_with_findings: 1, tasks: 1 },
    },
    jobs: {
      statuses: [{ key: "waiting_human", count: 1 }],
      throughput: { window: "last_7d", timezone: "Asia/Shanghai", finished: 0, succeeded: 0, failed: 0, cancelled: 0, success_rate: null },
      duration: { count: 0, avg_ms: null, p50_ms: null, p95_ms: null },
      by_role: [],
      concurrency: { active: 1, waiting_human: 1, global_cap: 8, utilization: 0.125 },
      failure_reasons: [],
      manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
    },
  };

  Object.assign(api, {
    authStatus: async () => ({
      auth_required: false,
      has_users: true,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 7,
    }),
    authMe: async () => ({
      auth_required: false,
      authenticated: true,
      user: null,
      actor: { type: "internal", name: "tester", role: "admin", scopes: ["admin"] },
    }),
    dashboardOverview: async () => overview,
    dashboardOps: async () => ops,
    dashboardUsage: async () => ({
      generated_at: "2026-12-18T12:00:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      period: "week" as const,
      range: { start: "2026-12-12", end: "2026-12-18", days: ["2026-12-18"] },
      totals: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      workloads: {
        main: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
        observational_memory: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      },
      series: [],
      projects: [],
      tasks: [],
      models: [],
      unconfirmed_models: [],
    }),
    projects: async () => [project],
    jobs: async () => [job],
    findings: async () => [finding],
  });

  const doc = env.dom.window.document;
  const scrollCalls: Array<ScrollIntoViewOptions | boolean | undefined> = [];
  let reducedMotion = true;
  Object.defineProperty(env.dom.window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion: reduce") ? reducedMotion : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  Object.defineProperty(env.dom.window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value(options?: ScrollIntoViewOptions | boolean) {
      scrollCalls.push(options);
    },
  });
  const root = createRoot(doc.getElementById("root")!);

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(AuthProvider, null, createElement(DashboardPage)),
        ),
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const kpiButtons = [...doc.querySelectorAll<HTMLButtonElement>(".ds-sb-kpi-grid button")];
    assert.equal(kpiButtons.length, 4);
    const highRiskKpi = kpiButtons[0]!;
    await act(async () => { highRiskKpi.focus(); });
    // Reduced-motion mode: keyboard Enter/Space activation must use non-animated scroll ("auto").
    await act(async () => {
      highRiskKpi.dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
    });
    assert.deepEqual(scrollCalls.at(-1), { behavior: "auto", block: "nearest" });

    const activeTab = doc.activeElement as HTMLButtonElement | null;
    assert.equal(activeTab?.getAttribute("role"), "tab", "keyboard KPI activation must move focus into queue tablist");
    assert.equal(activeTab?.getAttribute("aria-selected"), "true");
    assert.match(activeTab?.textContent ?? "", /高危未闭环/);

    // Verify all 4 aria-controls references resolve even on full DashboardPage.
    for (const tabBtn of doc.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')) {
      const panel = doc.getElementById(tabBtn.getAttribute("aria-controls") ?? "");
      assert.ok(panel, "every tab aria-controls must resolve in DOM");
      assert.equal(panel.getAttribute("role"), "tabpanel");
    }

    // Standard motion mode: scrollIntoView may use smooth scrolling.
    reducedMotion = false;
    await act(async () => {
      kpiButtons[1]!.dispatchEvent(new env.dom.window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
    });
    assert.deepEqual(scrollCalls.at(-1), { behavior: "smooth", block: "nearest" });

    // From focused attention tab, ArrowRight switches to high_risk tab and updates controlled tabpanel.
    const focusedTab = doc.activeElement as HTMLButtonElement | null;
    assert.equal(focusedTab?.getAttribute("role"), "tab");
    await act(async () => {
      focusedTab?.dispatchEvent(new env.dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    const nextTab = doc.activeElement as HTMLButtonElement | null;
    assert.equal(nextTab?.getAttribute("role"), "tab");
    assert.equal(nextTab?.getAttribute("aria-selected"), "true");
    assert.match(nextTab?.textContent ?? "", /高危未闭环/);
    const controlledPanel = doc.getElementById(nextTab?.getAttribute("aria-controls") ?? "");
    assert.equal(controlledPanel?.getAttribute("role"), "tabpanel");
    assert.equal(controlledPanel?.getAttribute("aria-labelledby"), nextTab?.id);
    assert.equal(controlledPanel?.hidden, false);

    await t.test("人工恢复占比区分未记录和真实的零，不显示原始错误或未知分类", async () => {
      const { DashboardKeySignals } = await import("./components/dashboard/DashboardKeySignals");
      const { DashboardSignalDrawer } = await import("./components/dashboard/DashboardSignalDrawer");
      const { summarizeDashboardMetrics } = await import("./dashboard-overview");
      const failed = makeJob(2, { status: "failed", error: "PRIVATE_JOB_ERROR" });
      const windowSummary = summarizeDashboardMetrics({ overview, ops, jobs: [failed], findings: [], loadedFocusCount: 0 });
      const show = async (manual_recovery: DashboardOps["jobs"]["manual_recovery"]) => {
        const failure_reasons = [
          { key: "PRIVATE_LEGACY_CODE", count: 1 }, { key: "sandbox_start_failed", count: 3 },
          { key: "provision_effect_unknown", count: 1 }, { key: "pty_recovery_execution_unauthorized", count: 1 },
        ];
        await act(async () => root.render(createElement(MemoryRouter, null,
          createElement(DashboardKeySignals, {
            activeTab: "jobs", onSelectTab: () => {}, focusItems: [], jobs: [failed], findings: [], projects: [], recentActivity: [],
            ops: { ...ops, jobs: { ...ops.jobs, failure_reasons, manual_recovery } }, windowSummary,
            sliceFilter: null, onClearSliceFilter: () => {}, inspected: null, onInspect: () => {},
          }),
          createElement(DashboardSignalDrawer, { inspected: { kind: "job", item: failed }, onClose: () => {} }),
        )));
        const summary = doc.querySelector('[aria-label="人工恢复占比"]');
        assert.ok(summary);
        assert.match(summary.textContent!, /仅计来源明确且下一次执行成功的重试/);
        assert.match(doc.body.textContent!, /现有记录未确认具体原因.*沙箱启动失败.*沙箱创建结果未确认.*终端续做未获授权/);
        assert.doesNotMatch(doc.body.innerHTML, /PRIVATE_|sandbox_start_failed|provision_effect_unknown|pty_recovery_execution_unauthorized/);
        return summary.textContent!;
      };
      const empty = await show({ manual_rerun: 0, recovered: 0, ratio: null });
      assert.match(empty, /未记录/);
      assert.doesNotMatch(empty, /0%|0\s*\/\s*0/);
      assert.match(await show({ manual_rerun: 0, recovered: 4, ratio: 0 }), /0%.*0\s*\/\s*4/);
      assert.match(await show({ manual_rerun: 1, recovered: 4, ratio: 0.25 }), /25%.*1\s*\/\s*4/);
    });
  } finally {
    await act(async () => root.unmount());
    Object.assign(api, origApi);
    env.restore();
  }
});

test("#1805 DashboardPage 发现结构展示 refuted/inconclusive/false_positive/unset 独立中文标签与配色，并支持精确点击筛选与速览展示", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { DashboardPage } = await import("./pages/DashboardPage");

  const origApi = { ...api };
  const project: Project = { id: "proj-1", name: "chrome-audit", description: "浏览器审计", status: "active", created_at: "2026-12-24T06:00:00.000Z" };
  const job = makeJob(1, { status: "succeeded" });
  const findingsList: FindingSummary[] = [
    makeFinding({ id: "f-confirmed", title: "UAF in renderer", severity: "high", verify_status: "confirmed", disposition: "confirmed_vuln" }),
    makeFinding({ id: "f-refuted", title: "Refuted OOB claim", severity: "medium", verify_status: "refuted", disposition: "rejected_fp" }),
    makeFinding({ id: "f-inconclusive", title: "Inconclusive race candidate", severity: "medium", verify_status: "inconclusive", disposition: "human_reproducing" }),
    makeFinding({ id: "f-fp", title: "Legacy false positive", severity: "low", verify_status: "false_positive", disposition: "archived" }),
    makeFinding({ id: "f-unset", title: "Unrated pending candidate", severity: null, verify_status: "pending", disposition: "open" }),
  ];
  const overview: DashboardOverview = {
    generated_at: "2026-12-24T06:38:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: 1, tasks: 1, jobs: 1, findings: findingsList.length, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "completed", count: 1 }],
      jobs: [{ key: "succeeded", count: 1 }],
      findings: [
        { key: "pending", count: 1 },
        { key: "confirmed", count: 1 },
        { key: "refuted", count: 1 },
        { key: "inconclusive", count: 1 },
        { key: "false_positive", count: 1 },
      ],
    },
    periods: {
      today: { new_tasks: 1, completed_tasks: 1, new_findings: findingsList.length },
      last_7d: { new_tasks: 1, completed_tasks: 1, new_findings: findingsList.length },
    },
    trend_7d: [{ date: "2026-12-24", new_tasks: 1, completed_tasks: 1, new_findings: findingsList.length }],
    active_projects: [{ id: "proj-1", name: "chrome-audit", status: "active", active_jobs: 0, task_count: 1, finding_count: findingsList.length, last_activity_at: "2026-12-24T06:30:00.000Z" }],
    recent_activity: [],
  };
  const ops: DashboardOps = {
    generated_at: "2026-12-24T06:38:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    query_planes: { snapshot: "current", throughput: "history" },
    totals: overview.totals,
    findings: {
      severity: [
        { key: "high", count: 1 },
        { key: "medium", count: 2 },
        { key: "low", count: 1 },
        { key: "unset", count: 1 },
      ],
      disposition: [
        { key: "open", count: 1 },
        { key: "confirmed_vuln", count: 1 },
        { key: "rejected_fp", count: 1 },
        { key: "human_reproducing", count: 1 },
        { key: "archived", count: 1 },
      ],
      verify_status: [
        { key: "pending", count: 1 },
        { key: "confirmed", count: 1 },
        { key: "refuted", count: 1 },
        { key: "inconclusive", count: 1 },
        { key: "false_positive", count: 1 },
      ],
      open_high_risk: {
        total: 1,
        truncated: false,
        limit: 20,
        items: [{
          id: "f-confirmed",
          title: "UAF in renderer",
          severity: "high",
          verify_status: "confirmed",
          disposition: "confirmed_vuln",
          project_id: "proj-1",
          project_name: "chrome-audit",
          canvas_id: "canvas-01",
          created_at: findingsList[0]!.created_at,
        }],
      },
      coverage: { projects_with_findings: 1, projects: 1, tasks_with_findings: 1, tasks: 1 },
    },
    jobs: {
      statuses: [{ key: "succeeded", count: 1 }],
      throughput: { window: "last_7d", timezone: "Asia/Shanghai", finished: 1, succeeded: 1, failed: 0, cancelled: 0, success_rate: 1 },
      duration: { count: 1, avg_ms: 1200, p50_ms: 1200, p95_ms: 1200 },
      by_role: [],
      concurrency: { active: 0, waiting_human: 0, global_cap: 8, utilization: 0 },
      failure_reasons: [],
      manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
    },
  };

  Object.assign(api, {
    authStatus: async () => ({
      auth_required: false,
      has_users: true,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 7,
    }),
    authMe: async () => ({
      auth_required: false,
      authenticated: true,
      user: null,
      actor: { type: "internal", name: "tester", role: "admin", scopes: ["admin"] },
    }),
    dashboardOverview: async () => overview,
    dashboardOps: async () => ops,
    dashboardUsage: async () => ({
      generated_at: "2026-12-24T06:38:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      period: "week" as const,
      range: { start: "2026-12-18", end: "2026-12-24", days: ["2026-12-24"] },
      totals: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      workloads: {
        main: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
        observational_memory: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      },
      series: [],
      projects: [],
      tasks: [],
      models: [],
      unconfirmed_models: [],
    }),
    projects: async () => [project],
    jobs: async () => [job],
    findings: async () => findingsList,
  });

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(AuthProvider, null, createElement(DashboardPage)),
        ),
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const card = doc.querySelector<HTMLElement>('article[aria-label="发现结构"]');
    assert.ok(card, "必须渲染发现结构分布卡");

    const pills = [...card.querySelectorAll<HTMLButtonElement>(".ds-sb-sbar-pill")];
    const pillByLabel = (label: string) => pills.find((btn) => btn.querySelector("span")?.textContent === label);

    for (const expected of ["高危", "中危", "低危", "未分级", "待验证", "已确认", "已反驳", "无定论", "已排除"]) {
      assert.ok(pillByLabel(expected), `图例必须展示中文分类：${expected}`);
    }
    assert.doesNotMatch(card.textContent ?? "", /\b(refuted|inconclusive|unset|false_positive)\b/, "发现结构图例不得泄露英文原键");

    // 4 个历史同灰状态在图例色块上必须各自区分颜色
    const swatchColors = ["待验证", "已反驳", "无定论", "已排除"].map((label) => {
      const swatch = pillByLabel(label)?.querySelector<HTMLElement>(".ds-sb-swatch");
      return swatch?.style.background ?? "";
    });
    assert.equal(new Set(swatchColors.filter(Boolean)).size, 4, `四类验证状态色块必须各不相同，实际：${swatchColors.join(", ")}`);

    // 点击「已反驳」仅筛出 refuted，不与「已排除」混淆，且速览抽屉显示中文验证态与处置态
    await act(async () => { pillByLabel("已反驳")!.click(); });
    const rowsAfterRefuted = [...doc.querySelectorAll<HTMLLIElement>(".ds-sb-qrow")];
    assert.equal(rowsAfterRefuted.length, 1);
    assert.match(rowsAfterRefuted[0]!.textContent ?? "", /Refuted OOB claim/);
    assert.match(rowsAfterRefuted[0]!.textContent ?? "", /已反驳/);

    const inspectBtn = rowsAfterRefuted[0]!.querySelector<HTMLButtonElement>(".ds-sb-qact");
    assert.ok(inspectBtn);
    await act(async () => { inspectBtn.click(); });
    const drawer = doc.querySelector<HTMLElement>('[aria-label="风险发现速览"]');
    assert.ok(drawer, "点击速览必须打开风险发现速览抽屉");
    assert.match(drawer.textContent ?? "", /中危/);
    assert.match(drawer.textContent ?? "", /已反驳/);
    assert.match(drawer.textContent ?? "", /拒绝误报/);
    assert.doesNotMatch(drawer.textContent ?? "", /\b(medium|refuted|rejected_fp)\b/);
    await act(async () => { drawer.querySelector<HTMLButtonElement>('[aria-label="关闭速览"]')?.click(); });

    // 点击「已排除」仅筛出 false_positive
    await act(async () => { pillByLabel("已排除")!.click(); });
    const rowsAfterFp = [...doc.querySelectorAll<HTMLLIElement>(".ds-sb-qrow")];
    assert.equal(rowsAfterFp.length, 1);
    assert.match(rowsAfterFp[0]!.textContent ?? "", /Legacy false positive/);
    assert.match(rowsAfterFp[0]!.textContent ?? "", /已排除/);

    // 点击「无定论」仅筛出 inconclusive
    await act(async () => { pillByLabel("无定论")!.click(); });
    const rowsAfterInc = [...doc.querySelectorAll<HTMLLIElement>(".ds-sb-qrow")];
    assert.equal(rowsAfterInc.length, 1);
    assert.match(rowsAfterInc[0]!.textContent ?? "", /Inconclusive race candidate/);
    assert.match(rowsAfterInc[0]!.textContent ?? "", /无定论/);

    // 点击「未分级」(severity=unset) 必须匹配 severity=null 的发现，打开速览显示「未分级」而非「未评分」
    await act(async () => { pillByLabel("未分级")!.click(); });
    const rowsAfterUnset = [...doc.querySelectorAll<HTMLLIElement>(".ds-sb-qrow")];
    assert.equal(rowsAfterUnset.length, 1, "点击未分级必须匹配 severity=null 的发现");
    assert.match(rowsAfterUnset[0]!.textContent ?? "", /Unrated pending candidate/);
    assert.match(rowsAfterUnset[0]!.textContent ?? "", /未分级/);
    await act(async () => { rowsAfterUnset[0]!.querySelector<HTMLButtonElement>(".ds-sb-qact")?.click(); });
    const unsetDrawer = doc.querySelector<HTMLElement>('[aria-label="风险发现速览"]');
    assert.ok(unsetDrawer);
    assert.match(unsetDrawer.textContent ?? "", /未分级/);
    assert.doesNotMatch(unsetDrawer.textContent ?? "", /未评分/);
    await act(async () => { unsetDrawer.querySelector<HTMLButtonElement>('[aria-label="关闭速览"]')?.click(); });

    await act(async () => { pillByLabel("未分级")!.click(); });
    assert.equal(doc.querySelectorAll<HTMLLIElement>(".ds-sb-qrow").length, findingsList.length, "再次点击激活图例必须收回筛选");
  } finally {
    await act(async () => root.unmount());
    Object.assign(api, origApi);
    env.restore();
  }
});

test("#1805 超过默认 500 条加载窗口时，点击图例显示已加载 0 / N 条提示而非全局无记录", async () => {
  const env = installDom();
  const origApi = { ...api };
  const doc = env.dom.window.document;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { DashboardPage } = await import("./pages/DashboardPage");

  // 模拟服务端共 501 条记录：最早 1 条为未分级+已反驳（落在最近 500 条加载窗口之外），窗口内均为中危待验证
  const overview501: DashboardOverview = {
    generated_at: "2026-12-24T06:38:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: 1, tasks: 1, jobs: 1, findings: 501, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "completed", count: 1 }],
      jobs: [{ key: "succeeded", count: 1 }],
      findings: [
        { key: "pending", count: 500 },
        { key: "refuted", count: 1 },
      ],
    },
    periods: {
      today: { new_tasks: 0, completed_tasks: 0, new_findings: 0 },
      last_7d: { new_tasks: 1, completed_tasks: 1, new_findings: 501 },
    },
    trend_7d: [{ date: "2026-12-24", new_tasks: 1, completed_tasks: 1, new_findings: 501 }],
    active_projects: [],
    recent_activity: [],
  };
  const project: Project = { id: "proj-1", name: "pay-gateway", description: "支付网关", status: "active", created_at: "2026-12-24T06:00:00.000Z" };
  const job = makeJob(1, { status: "succeeded" });
  Object.assign(api, {
    authStatus: async () => ({
      auth_required: false,
      has_users: true,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 7,
    }),
    authMe: async () => ({
      auth_required: false,
      authenticated: true,
      user: null,
      actor: { type: "internal", name: "tester", role: "admin", scopes: ["admin"] },
    }),
    dashboardOverview: async () => overview501,
    dashboardOps: async () => ({
      generated_at: "2026-12-24T06:38:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      query_planes: { snapshot: "current", throughput: "history" },
      totals: overview501.totals,
      findings: {
        severity: [
          { key: "medium", count: 500 },
          { key: "unset", count: 1 },
        ],
        disposition: [{ key: "open", count: 501 }],
        verify_status: [
          { key: "pending", count: 499 },
          { key: "confirmed", count: 2 },
          { key: "refuted", count: 1 },
        ],
        open_high_risk: { total: 0, truncated: false, items: [] },
        coverage: { projects_with_findings: 1, projects: 1, tasks_with_findings: 1, tasks: 1 },
      },
      jobs: {
        statuses: [{ key: "succeeded", count: 1 }],
        throughput: { window: "last_7d", timezone: "Asia/Shanghai", finished: 1, succeeded: 1, failed: 0, cancelled: 0, success_rate: 1 },
        duration: { count: 1, avg_ms: 1200, p50_ms: 1200, p95_ms: 1200 },
        by_role: [],
        concurrency: { active: 0, waiting_human: 0, global_cap: 8, utilization: 0 },
        failure_reasons: [],
        manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
      },
    }),
    dashboardUsage: async () => ({
      generated_at: "2026-12-24T06:38:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      period: "week" as const,
      range: { start: "2026-12-18", end: "2026-12-24", days: ["2026-12-24"] },
      totals: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      workloads: {
        main: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
        observational_memory: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      },
      series: [],
      projects: [],
      tasks: [],
      models: [],
      unconfirmed_models: [],
    }),
    projects: async () => [project],
    jobs: async () => [job],
    findings: async () => [
      makeFinding({ id: "f-in-window", title: "Window medium finding", severity: "medium", verify_status: "confirmed", disposition: "open" }),
    ],
  });

  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(AuthProvider, null, createElement(DashboardPage)),
        ),
      );
      await new Promise((r) => setTimeout(r, 80));
    });
    const card = doc.querySelector<HTMLElement>('article[aria-label="发现结构"]');
    assert.ok(card);
    const pillByLabel = (label: string) =>
      [...card.querySelectorAll<HTMLButtonElement>(".ds-sb-sbar-pill")].find(
        (btn) => btn.querySelector("span")?.textContent === label,
      );
    assert.ok(pillByLabel("未分级"));
    await act(async () => { pillByLabel("未分级")!.click(); });
    assert.match(doc.body.textContent ?? "", /已加载 0 \/ 1 条发现/);

    await act(async () => { pillByLabel("已反驳")!.click(); });
    assert.match(doc.body.textContent ?? "", /已加载 0 \/ 1 条发现/);

    await act(async () => { pillByLabel("已确认")!.click(); });
    assert.match(doc.body.textContent ?? "", /已加载 1 \/ 2 条（仅筛选最近已加载窗口）/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(api, origApi);
    env.restore();
  }
});

test("#1836 DashboardPage waits for slow /jobs response before scheduling next poll instead of livelocking on skeleton", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { DashboardPage } = await import("./pages/DashboardPage");

  const doc = env.dom.window.document;
  const host = doc.getElementById("root")!;
  const origApi = { ...api };
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduledPolls: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
  let nextTimerId = 20_000;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) {
      const entry = { id: ++nextTimerId, fn: () => fn(...args), cleared: false };
      scheduledPolls.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const entry = scheduledPolls.find((item) => item.id === (id as unknown as number));
    if (entry) {
      entry.cleared = true;
      return;
    }
    origClearTimeout(id);
  }) as typeof clearTimeout;

  let resolveJobs!: (rows: JobSummary[]) => void;
  let jobsFetchCount = 0;
  const overview: DashboardOverview = {
    generated_at: "2026-12-25T12:30:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: 1, tasks: 1, jobs: 1, findings: 0, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "completed", count: 1 }],
      jobs: [{ key: "succeeded", count: 1 }],
      findings: [],
    },
    periods: {
      today: { new_tasks: 1, completed_tasks: 1, new_findings: 0 },
      last_7d: { new_tasks: 1, completed_tasks: 1, new_findings: 0 },
    },
    trend_7d: [{ date: "2026-12-25", new_tasks: 1, completed_tasks: 1, new_findings: 0 }],
    active_projects: [
      { id: "proj-1", name: "pay-gateway", status: "active", active_jobs: 0, task_count: 1, finding_count: 0, last_activity_at: "2026-12-25T12:20:00.000Z" },
    ],
    recent_activity: [],
  };

  Object.assign(api, {
    authStatus: async () => ({ auth_required: false, has_users: false, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 7 }),
    dashboardOverview: async () => overview,
    dashboardOps: async () => null as unknown as DashboardOps,
    dashboardUsage: async () => ({
      generated_at: "2026-12-25T12:30:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      period: "week",
      scope: { kind: "global", project_id: null, canvas_id: null },
      range: { start: "2026-12-19", end: "2026-12-25", days: ["2026-12-25"] },
      totals: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      workloads: {
        main: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
        observational_memory: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      },
      series: [],
      projects: [],
      tasks: [],
      models: [],
      unconfirmed_models: [],
    }),
    projects: async () => [{ id: "proj-1", name: "pay-gateway", status: "active", created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T12:00:00.000Z" } as Project],
    jobs: () => {
      jobsFetchCount += 1;
      return new Promise<JobSummary[]>((resolve) => {
        resolveJobs = resolve;
      });
    },
    findings: async () => [],
  });

  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(AuthProvider, null, createElement(DashboardPage)),
        ),
      );
      await new Promise((r) => origSetTimeout(r, 30));
    });

    assert.equal(jobsFetchCount, 1);
    assert.equal(scheduledPolls.length, 0, "首轮慢请求未返回前，不得叠发下一轮 5s 轮询");

    await act(async () => {
      resolveJobs([makeJob(1)]);
      await new Promise((r) => origSetTimeout(r, 30));
    });

    assert.match(doc.body.textContent ?? "", /运行态势/, "慢请求返回后应成功退出骨架屏并渲染态势页");
    assert.equal(scheduledPolls.length, 1, "首轮完成后应调度下一轮 5s 轮询");
  } finally {
    await act(async () => root.unmount());
    assert.equal(scheduledPolls.at(-1)?.cleared, true, "卸载时必须清理挂起的轮询定时器");
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    Object.assign(api, origApi);
    env.restore();
  }
});

test("DashboardPage waits for slow /jobs even when another request fails fast, preserves read-only data on error, and serializes slow polls", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { DashboardPage } = await import("./pages/DashboardPage");

  const doc = env.dom.window.document;
  const host = doc.getElementById("root")!;
  const origApi = { ...api };
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduledPolls: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
  let nextTimerId = 30_000;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) {
      const entry = { id: ++nextTimerId, fn: () => fn(...args), cleared: false };
      scheduledPolls.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const entry = scheduledPolls.find((item) => item.id === (id as unknown as number));
    if (entry) {
      entry.cleared = true;
      return;
    }
    origClearTimeout(id);
  }) as typeof clearTimeout;

  const makeOverview = (projectsCount: number, generatedAt: string): DashboardOverview => ({
    generated_at: generatedAt,
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: projectsCount, tasks: 1, jobs: 1, findings: 0, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: projectsCount }],
      tasks: [{ key: "completed", count: 1 }],
      jobs: [{ key: "succeeded", count: 1 }],
      findings: [],
    },
    periods: {
      today: { new_tasks: 1, completed_tasks: 1, new_findings: 0 },
      last_7d: { new_tasks: 1, completed_tasks: 1, new_findings: 0 },
    },
    trend_7d: [{ date: "2026-12-25", new_tasks: 1, completed_tasks: 1, new_findings: 0 }],
    active_projects: [
      { id: "proj-1", name: "pay-gateway", status: "active", active_jobs: 0, task_count: 1, finding_count: 0, last_activity_at: generatedAt },
    ],
    recent_activity: [],
  });

  const jobResolvers: Array<(rows: JobSummary[]) => void> = [];
  let round = 0;

  Object.assign(api, {
    authStatus: async () => ({ auth_required: false, has_users: false, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 7 }),
    dashboardOverview: async () => {
      round += 1;
      if (round === 1) return makeOverview(1, "2026-12-25T12:30:00.000Z");
      if (round === 2) throw new Error("overview fast failure");
      return makeOverview(2, "2026-12-25T12:35:00.000Z");
    },
    dashboardOps: async () => null as unknown as DashboardOps,
    dashboardUsage: async () => ({
      generated_at: "2026-12-25T12:30:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      period: "week",
      scope: { kind: "global", project_id: null, canvas_id: null },
      range: { start: "2026-12-19", end: "2026-12-25", days: ["2026-12-25"] },
      totals: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      workloads: {
        main: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
        observational_memory: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      },
      series: [],
      projects: [],
      tasks: [],
      models: [],
      unconfirmed_models: [],
    }),
    projects: async () => [{ id: "proj-1", name: "pay-gateway", status: "active", created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T12:00:00.000Z" } as Project],
    jobs: () => new Promise<JobSummary[]>((resolve) => { jobResolvers.push(resolve); }),
    findings: async () => [],
  });

  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(AuthProvider, null, createElement(DashboardPage)),
        ),
      );
      await new Promise((r) => origSetTimeout(r, 20));
    });

    // 第 1 轮慢成功：未完成前不调度第 2 轮
    assert.equal(jobResolvers.length, 1);
    assert.equal(scheduledPolls.length, 0);
    await act(async () => {
      jobResolvers[0]!([makeJob(1)]);
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.match(doc.body.textContent ?? "", /pay-gateway/);
    assert.equal(scheduledPolls.length, 1);

    // 第 2 轮：overview 快速失败，但 /jobs 仍在途 -> 不得提前释放轮询锁或调度第 3 轮
    await act(async () => {
      scheduledPolls[0]!.fn();
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.equal(jobResolvers.length, 2);
    assert.equal(scheduledPolls.length, 1, "存在快速失败请求时，仍须等待慢 /jobs 落定后再调度下一轮轮询");

    // 慢 /jobs 落定后：调度第 3 轮，保留旧只读数据，并呈现刷新失败告警
    await act(async () => {
      jobResolvers[1]!([makeJob(2)]);
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.equal(scheduledPolls.length, 2, "全部 5 个请求落定后才调度下一轮轮询");
    assert.equal(doc.querySelector('[role="alert"]')?.textContent?.includes("刷新失败"), true, "必选请求失败时必须呈现错误状态");
    assert.match(doc.body.textContent ?? "", /pay-gateway/, "刷新失败时必须保留既有只读数据");

    // 第 3 轮慢成功：未完成前不调度第 4 轮，完成后恢复正常并清除错误
    await act(async () => {
      scheduledPolls[1]!.fn();
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.equal(jobResolvers.length, 3);
    assert.equal(scheduledPolls.length, 2, "连续慢成功轮询不得重叠");
    await act(async () => {
      jobResolvers[2]!([makeJob(3)]);
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.equal(scheduledPolls.length, 3);
    assert.equal(doc.querySelector('[role="alert"]'), null, "后续成功轮询应清除错误告警");
  } finally {
    await act(async () => root.unmount());
    assert.equal(scheduledPolls.at(-1)?.cleared, true, "卸载时必须清理挂起的轮询定时器");
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    Object.assign(api, origApi);
    env.restore();
  }
});

test("DashboardPage clears cached read-only view, stops polling, and ignores late responses on 401/403 access denial", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { DashboardPage } = await import("./pages/DashboardPage");

  const doc = env.dom.window.document;
  const host = doc.getElementById("root")!;
  const origApi = { ...api };
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduledPolls: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
  let nextTimerId = 40_000;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) {
      const entry = { id: ++nextTimerId, fn: () => fn(...args), cleared: false };
      scheduledPolls.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const entry = scheduledPolls.find((item) => item.id === (id as unknown as number));
    if (entry) {
      entry.cleared = true;
      return;
    }
    origClearTimeout(id);
  }) as typeof clearTimeout;

  const makeOverview = (projectName: string, generatedAt: string): DashboardOverview => ({
    generated_at: generatedAt,
    calendar_timezone: "Asia/Shanghai",
    totals: { projects: 1, tasks: 1, jobs: 1, findings: 0, open_needs_human_findings: 0 },
    distributions: {
      projects: [{ key: "active", count: 1 }],
      tasks: [{ key: "completed", count: 1 }],
      jobs: [{ key: "succeeded", count: 1 }],
      findings: [],
    },
    periods: {
      today: { new_tasks: 1, completed_tasks: 1, new_findings: 0 },
      last_7d: { new_tasks: 1, completed_tasks: 1, new_findings: 0 },
    },
    trend_7d: [{ date: "2026-12-25", new_tasks: 1, completed_tasks: 1, new_findings: 0 }],
    active_projects: [
      { id: "proj-1", name: projectName, status: "active", active_jobs: 0, task_count: 1, finding_count: 0, last_activity_at: generatedAt },
    ],
    recent_activity: [],
  });

  let overviewRound = 0;
  let resolveLateOverview: ((value: DashboardOverview) => void) | null = null;
  let jobsRound = 0;

  Object.assign(api, {
    authStatus: async () => ({ auth_required: false, has_users: false, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 7 }),
    dashboardOverview: () => {
      overviewRound += 1;
      if (overviewRound === 1) return Promise.resolve(makeOverview("pay-gateway", "2026-12-25T12:30:00.000Z"));
      return new Promise<DashboardOverview>((resolve) => { resolveLateOverview = resolve; });
    },
    dashboardOps: async () => null as unknown as DashboardOps,
    dashboardUsage: async () => ({
      generated_at: "2026-12-25T12:30:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      period: "week",
      scope: { kind: "global", project_id: null, canvas_id: null },
      range: { start: "2026-12-19", end: "2026-12-25", days: ["2026-12-25"] },
      totals: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      workloads: {
        main: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
        observational_memory: { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, settled: 0, unknown: 0, not_reported: 0 },
      },
      series: [],
      projects: [],
      tasks: [],
      models: [],
      unconfirmed_models: [],
    }),
    projects: async () => [{ id: "proj-1", name: "pay-gateway", status: "active", created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T12:00:00.000Z" } as Project],
    jobs: async () => {
      jobsRound += 1;
      if (jobsRound === 1) return [makeJob(1)];
      throw new ApiRequestError({ method: "GET", path: "/api/jobs", status: 403, serverMessage: "forbidden" });
    },
    findings: async () => [],
  });

  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(AuthProvider, null, createElement(DashboardPage)),
        ),
      );
      await new Promise((r) => origSetTimeout(r, 20));
    });

    assert.match(doc.body.textContent ?? "", /pay-gateway/);
    assert.equal(scheduledPolls.length, 1);

    // 第 2 轮：/jobs 立即返回 403，/dashboard/overview 仍在途
    await act(async () => {
      scheduledPolls[0]!.fn();
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.ok(resolveLateOverview, "slow overview request must still be pending");
    assert.doesNotMatch(doc.body.textContent ?? "", /pay-gateway/, "403 拒绝后必须立即清除旧只读数据");
    assert.match(doc.body.textContent ?? "", /无权查看运行态势/, "403 拒绝后必须展示明确权限拒绝状态");
    assert.doesNotMatch(doc.body.textContent ?? "", /连接恢复后会自动刷新/);

    // 迟到的慢响应不得回写旧/新只读数据，且不得再调度下一轮轮询
    await act(async () => {
      resolveLateOverview!(makeOverview("late-leaked-project", "2026-12-25T12:35:00.000Z"));
      await new Promise((r) => origSetTimeout(r, 20));
    });
    assert.doesNotMatch(doc.body.textContent ?? "", /pay-gateway/);
    assert.doesNotMatch(doc.body.textContent ?? "", /late-leaked-project/, "权限撤回后的迟到响应不得回写");
    assert.match(doc.body.textContent ?? "", /无权查看运行态势/);
    assert.equal(scheduledPolls.length, 1, "权限撤回后必须停止自动轮询");
  } finally {
    await act(async () => root.unmount());
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    Object.assign(api, origApi);
    env.restore();
  }
});

test("#1988 DashboardKpiGrid counts only execution slots in concurrency quota and avoids false cap warnings", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { DashboardKpiGrid } = await import("./components/dashboard/DashboardKpiGrid");
  const { summarizeDashboardMetrics } = await import("./dashboard-overview");

  const doc = env.dom.window.document;
  const rootEl = doc.getElementById("root")!;
  const root = createRoot(rootEl);

  const renderGrid = async (params: {
    running: number;
    waitingHuman: number;
    pending: number;
    globalCap: number | null;
    withOps: boolean;
  }) => {
    const overview: DashboardOverview = {
      generated_at: "2026-12-29T11:00:00.000Z",
      calendar_timezone: "Asia/Shanghai",
      totals: {
        projects: 1,
        tasks: 1,
        jobs: params.running + params.waitingHuman + params.pending,
        findings: 0,
        open_needs_human_findings: 0,
      },
      distributions: {
        projects: [{ key: "active", count: 1 }],
        tasks: [{ key: "running", count: 1 }],
        jobs: [
          { key: "running", count: params.running },
          { key: "waiting_human", count: params.waitingHuman },
          { key: "pending", count: params.pending },
        ],
        findings: [],
      },
      periods: {
        today: { new_tasks: 0, completed_tasks: 0, new_findings: 0 },
        last_7d: { new_tasks: 0, completed_tasks: 0, new_findings: 0 },
      },
      trend_7d: [],
      active_projects: [],
      recent_activity: [],
    };
    const ops: DashboardOps | null = params.withOps
      ? {
        generated_at: overview.generated_at,
        calendar_timezone: "Asia/Shanghai",
        query_planes: { snapshot: "current", throughput: "history" },
        totals: overview.totals,
        findings: {
          severity: [],
          disposition: [],
          verify_status: [],
          open_high_risk: { total: 0, truncated: false, limit: 20, items: [] },
          coverage: { projects_with_findings: 0, projects: 1, tasks_with_findings: 0, tasks: 1 },
        },
        jobs: {
          statuses: overview.distributions.jobs,
          throughput: {
            window: "last_7d",
            timezone: "Asia/Shanghai",
            finished: 0,
            succeeded: 0,
            failed: 0,
            cancelled: 0,
            success_rate: null,
          },
          duration: { count: 0, avg_ms: null, p50_ms: null, p95_ms: null },
          by_role: [],
          concurrency: {
            active: params.running,
            waiting_human: params.waitingHuman,
            global_cap: params.globalCap,
            utilization: params.globalCap ? Number((params.running / params.globalCap).toFixed(4)) : null,
          },
          failure_reasons: [],
          manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
        },
      }
      : null;
    const metrics = summarizeDashboardMetrics({
      overview,
      ops,
      jobs: [],
      findings: [],
      loadedFocusCount: 0,
    });
    await act(async () => {
      root.render(
        createElement(DashboardKpiGrid, {
          overview,
          ops,
          metrics,
          loadedFocusCount: 0,
          humanFocusCount: params.waitingHuman,
          blockerFocusCount: 0,
          selectedKpi: "jobs",
          jobsLoading: false,
          jobsError: null,
          findingsLoading: false,
          findingsError: null,
          opsLoading: false,
          onSelectKpi: () => {},
        }),
      );
    });
    const tiles = [...doc.querySelectorAll<HTMLButtonElement>("button.ds-sb-kpi-tile")];
    const concTile = tiles.find((tile) => tile.textContent?.includes("当前执行并发"));
    assert.ok(concTile, "concurrency KPI tile must render");
    return concTile;
  };

  try {
    // 1. running=4, waiting_human=8, pending=4, global_cap=12 -> 4 / 12 (33%), no warning.
    const normalTile = await renderGrid({ running: 4, waitingHuman: 8, pending: 4, globalCap: 12, withOps: true });
    assert.equal(normalTile.querySelector(".ds-sb-kpi-num strong")?.textContent, "4");
    assert.match(normalTile.textContent ?? "", /\/ 12 配额/);
    assert.match(normalTile.textContent ?? "", /33%/);
    assert.match(normalTile.textContent ?? "", /排队 4 · 待人工 8/);
    assert.match(normalTile.textContent ?? "", /余 8 槽/);
    assert.doesNotMatch(normalTile.textContent ?? "", /接近上限/);
    assert.equal(normalTile.querySelector(".ds-sb-kpi-num strong.is-warn"), null);
    assert.equal(normalTile.querySelector(".ds-sb-badge.is-warn"), null);

    // 2. running=10, global_cap=12 -> 83%, triggers near-cap warning.
    const warnTile = await renderGrid({ running: 10, waitingHuman: 0, pending: 0, globalCap: 12, withOps: true });
    assert.equal(warnTile.querySelector(".ds-sb-kpi-num strong")?.textContent, "10");
    assert.match(warnTile.textContent ?? "", /83%/);
    assert.match(warnTile.textContent ?? "", /接近上限/);
    assert.ok(warnTile.querySelector(".ds-sb-kpi-num strong.is-warn"));
    assert.ok(warnTile.querySelector(".ds-sb-badge.is-warn"));

    // 3. ops=null fallback also excludes pending and waiting_human from occupancy.
    const fallbackTile = await renderGrid({ running: 4, waitingHuman: 8, pending: 4, globalCap: null, withOps: false });
    assert.equal(fallbackTile.querySelector(".ds-sb-kpi-num strong")?.textContent, "4");
    assert.match(fallbackTile.textContent ?? "", /执行 4 · 排队 4/);
    assert.match(fallbackTile.textContent ?? "", /待人工 8/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
