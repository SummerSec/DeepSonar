import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { api, type AuthMe, type FindingSummary, type Project, type ProjectSettings } from "./api";
import { AuthProvider } from "./auth";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { goalAutopilotApi } from "./components/goal-autopilot/goal-autopilot-api";
import { ComposeChainToolbar } from "./components/ComposeChainToolbar";
import { DerivedFromFindingsSection } from "./components/DerivedFromFindingsSection";
import {
  COMPOSE_SEED_DISPOSITIONS,
  COMPOSE_SEED_VERIFY_OPTIONS,
  canLaunchComposeChain,
  composeChainTaskUrl,
  defaultComposeTaskTemplate,
  derivedFromFindingHref,
  isComposeChainMode,
  isComposeChainSelectionValid,
} from "./composeTaskModel";
import { FINDING_VERIFY_LABELS } from "./finding-verification";

function renderInRouter(element: ReactElement): { html: string; text: string } {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    act(() => {
      root.render(createElement(MemoryRouter, null, element));
    });
    return { html: container.innerHTML, text: container.textContent ?? "" };
  } finally {
    act(() => {
      root.unmount();
    });
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
}

test("显式串链组合权限与 2-8 边界校验：缺 tasks:write 或 findings:read 或跨项目均拒绝", () => {
  assert.equal(isComposeChainSelectionValid(0), false);
  assert.equal(isComposeChainSelectionValid(1), false);
  assert.equal(isComposeChainSelectionValid(2), true);
  assert.equal(isComposeChainSelectionValid(8), true);
  assert.equal(isComposeChainSelectionValid(9), false);
  assert.equal(isComposeChainMode("chain"), true);
  assert.equal(isComposeChainMode(null), false);

  const projA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "rw", project_id: projA, scopes: ["tasks:write", "findings:read"] } } as unknown as AuthMe,
      projA,
    ),
    true,
  );
  // 缺 tasks:write 拒绝
  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "ro", project_id: projA, scopes: ["findings:read"] } } as unknown as AuthMe,
      projA,
    ),
    false,
  );
  // 缺 findings:read 拒绝
  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "tw", project_id: projA, scopes: ["tasks:write"] } } as unknown as AuthMe,
      projA,
    ),
    false,
  );
  // 跨项目 Token 拒绝
  assert.equal(
    canLaunchComposeChain(
      { auth_required: true, authenticated: true, actor: { type: "token", name: "other", project_id: projB, scopes: ["tasks:write", "findings:read"] } } as unknown as AuthMe,
      projA,
    ),
    false,
  );

  // URL 与模板预填只预填，不自动提交
  const url = composeChainTaskUrl(projA, ["id-1", "id-2", "id-1"]);
  assert.equal(url, `/projects/${projA}/tasks?compose=id-1,id-2&mode=chain`);
  const tpl = defaultComposeTaskTemplate(2, true);
  assert.match(tpl.title, /串链组合分析（2 条发现）/);
  assert.match(tpl.content, /derived_from_finding_ids/);
  assert.match(tpl.content, /严禁改写任何来源发现/);
});

test("ComposeChainToolbar 勾选 <2 条禁用串链按钮，2–8 条启用并显式说明不会自动执行", () => {
  const oneSelected = renderInRouter(
    createElement(ComposeChainToolbar, {
      selectedCount: 1,
      selectableCount: 4,
      allSelectableChecked: false,
      onToggleAll: () => {},
      onLaunchChain: () => {},
    }),
  );
  assert.match(oneSelected.text, /至少选 2 条/);
  assert.match(oneSelected.html, /disabled=""[^>]*>.*发起串链组合任务/);

  const twoSelected = renderInRouter(
    createElement(ComposeChainToolbar, {
      selectedCount: 2,
      selectableCount: 4,
      allSelectableChecked: false,
      onToggleAll: () => {},
      onLaunchChain: () => {},
    }),
  );
  assert.match(twoSelected.text, /全选可串联发现/);
  assert.match(twoSelected.html, /title="预填组合任务表单，不会自动执行"/);
  assert.doesNotMatch(twoSelected.html, /disabled=""[^>]*>.*发起串链组合任务/);
});

test("DerivedFromFindingsSection 空列表不渲染，非空渲染独立验证边界提示与同项目跳转链接", () => {
  const projA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const empty = renderInRouter(createElement(DerivedFromFindingsSection, { projectId: projA, items: [] }));
  assert.equal(empty.html, "");

  const items = [
    {
      id: "f1111111-1111-4111-8111-111111111111",
      title: "调试端点泄露签名盐值",
      severity: "medium",
      verify_status: "confirmed",
      disposition: "open",
      canvas_id: "11111111-1111-4111-8111-111111111111",
    },
    {
      id: "f2222222-2222-4222-8222-222222222222",
      title: "管理接口弱签名校验",
      severity: "low",
      verify_status: "pending",
      disposition: "accepted",
      canvas_id: null,
    },
  ];
  assert.equal(
    derivedFromFindingHref(projA, items[0]!),
    `/projects/${projA}/tasks/11111111-1111-4111-8111-111111111111?tab=findings&finding=f1111111-1111-4111-8111-111111111111`,
  );
  assert.equal(
    derivedFromFindingHref(projA, items[1]!),
    `/projects/${projA}/findings?finding=f2222222-2222-4222-8222-222222222222`,
  );

  const rendered = renderInRouter(createElement(DerivedFromFindingsSection, { projectId: projA, items }));
  assert.match(rendered.text, /组合来源发现/);
  assert.doesNotMatch(rendered.text, /derived_from/);
  assert.match(rendered.text, /调试端点泄露签名盐值/);
  assert.match(rendered.text, /管理接口弱签名校验/);
  assert.match(rendered.text, /2 条/);
});

test("#2099 api.findings 序列化 attention_scope 参数并在省略时不发送", async () => {
  const seenUrls: string[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response(JSON.stringify({ items: [], next_cursor: null, has_more: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  try {
    await api.findings({ project_id: "proj-1", attention_scope: "all" });
    await api.findings({ project_id: "proj-1" });
    assert.equal(seenUrls.length, 2);
    assert.match(seenUrls[0]!, /\/findings\?project_id=proj-1&attention_scope=all$/);
    assert.match(seenUrls[1]!, /\/findings\?project_id=proj-1$/);
  } finally {
    fetchMock.mock.restore();
  }
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  assert.fail(`等待超时: ${label}`);
}

test("#2099 TasksPage 加载 compose/chain 候选种子传 attention_scope=all 与 disposition，保留低危原语预选、渲染中文验证态并可提交", async () => {
  const projA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const lowId1 = "f1111111-1111-4111-8111-111111111111";
  const lowId2 = "f2222222-2222-4222-8222-222222222222";
  const expectedDisposition = [...COMPOSE_SEED_DISPOSITIONS].join(",");
  assert.deepEqual(
    COMPOSE_SEED_VERIFY_OPTIONS.map((option) => option.value),
    ["pending", "verifying", "confirmed", "false_positive", "needs_human", "refuted", "inconclusive"],
  );
  const lowFindings: FindingSummary[] = [
    {
      id: lowId1,
      canvas_id: "11111111-1111-4111-8111-111111111111",
      project_id: projA,
      job_id: "j1",
      node_id: null,
      title: "低危原语一：调试头泄露",
      severity: "low",
      category: "info-leak",
      profile: "web",
      tags_json: [],
      evidence_refs_json: [],
      scoring_json: {},
      location: "GET /debug",
      summary: null,
      verify_status: "refuted",
      disposition: "open",
      fingerprint: "fp-1",
      created_at: "2026-12-01T00:00:00Z",
    },
    {
      id: lowId2,
      canvas_id: "22222222-2222-4222-8222-222222222222",
      project_id: projA,
      job_id: "j2",
      node_id: null,
      title: "低危原语二：弱校验接口",
      severity: "low",
      category: "auth",
      profile: "web",
      tags_json: [],
      evidence_refs_json: [],
      scoring_json: {},
      location: "POST /check",
      summary: null,
      verify_status: "false_positive",
      disposition: "open",
      fingerprint: "fp-2",
      created_at: "2026-12-01T00:01:00Z",
    },
  ];
  const project: Project = {
    id: projA,
    name: "测试项目",
    description: "",
    status: "active",
    created_at: "2026-12-01T00:00:00Z",
  };
  const projectSettings: ProjectSettings = {
    rules: {},
    effective_rules: {
      minVerifySeverity: "medium",
      maxFollowupsPerJob: 0,
      maxFollowupDepth: 0,
      maxAutoRetries: 0,
      maxNoProgressRounds: 0,
      auditTimeoutSec: 3600,
      verifyTimeoutSec: 1800,
      stallSec: 600,
      jobTokenMaxRequests: 1000,
      provisionTimeoutSec: 300,
      shellCommandTimeoutSec: 120,
      hubEnabled: true,
      maxHubRounds: 0,
      maxIntentsPerDecision: 5,
      allowEgress: false,
      maxGlobalJobs: null,
      maxJobsPerProject: null,
      maxConcurrentJobs: 2,
      maxConcurrentJobsSource: "global",
      maxConcurrentProvisioning: null,
      maxConcurrentByProvider: {},
      maxConcurrentByAgentCli: {},
    },
    finding_protocol: null,
    effective_finding_protocol: {
      display_name: "安全审计默认协议",
      mode: "hybrid",
      default_profile: "security_finding",
      allowed_profiles: ["security_finding"],
      scoring: {
        default_standard: "CVSS",
        default_version: "3.1",
        accepted_versions: ["3.1"],
        require_scoring_for_profiles: [],
      },
      source: "global",
    },
    enabled_agent_clis: ["pi"],
    enabled_credential_ids: [],
    credential_ids_configured: false,
    default_agent_cli: null,
    default_credential_id: null,
    default_model_ref: null,
    fallback_model_refs: [],
    allow_model_catalog_passthrough: false,
    active_jobs: 0,
  };

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }

  const findingsCalls: Array<Parameters<typeof api.findings>[0]> = [];
  const createTaskCalls: Array<{ projectId: string; body: Parameters<typeof api.createTask>[1] }> = [];
  const unexpectedFetches: string[] = [];
  const mocks = [
    mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      unexpectedFetches.push(url);
      throw new Error(`未拦截的 fetch 请求: ${url}`);
    }),
    mock.method(api, "authStatus", async () => ({
      auth_required: false,
      has_users: false,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 1,
    })),
    mock.method(api, "authMe", async (): Promise<AuthMe> => ({
      auth_required: false,
      authenticated: true,
      actor: { type: "user", name: "tester", scopes: ["tasks:write", "findings:read"], project_id: null, role: "admin" },
      user: null,
    })),
    mock.method(api, "projects", async () => [project]),
    mock.method(api, "project", async () => project),
    mock.method(api, "canvases", async () => []),
    mock.method(api, "settings", async () => projectSettings),
    mock.method(api, "projectSharedAssets", async () => ({ items: [], next_cursor: null, has_more: false })),
    mock.method(api, "findings", async (opts?: Parameters<typeof api.findings>[0]) => {
      findingsCalls.push(opts);
      // 模拟后端 minVerifySeverity="medium" 与 disposition 窗口过滤
      return opts?.attention_scope === "all" && opts.disposition === expectedDisposition
        ? lowFindings
        : [];
    }),
    mock.method(api, "createTask", async (projectId: string, body: Parameters<typeof api.createTask>[1]) => {
      createTaskCalls.push({ projectId, body });
      return {
        canvas_id: "33333333-3333-4333-8333-333333333333",
        job: { id: "j-new", status: "pending" },
      };
    }),
    mock.method(goalAutopilotApi, "get", async (projectId: string) => ({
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
    })),
    mock.method(globalThis, "setInterval", () => 1 as unknown as ReturnType<typeof setInterval>),
    mock.method(globalThis, "clearInterval", () => {}),
  ];

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const { TasksPage } = await import("./pages/TasksPage");
    await act(async () => {
      root.render(
        createElement(
          AuthProvider,
          null,
          createElement(
            ConfirmDialogProvider,
            null,
            createElement(
              MemoryRouter,
              { initialEntries: [`/projects/${projA}/tasks?compose=${lowId1},${lowId2}&mode=chain`] },
              createElement(
                Routes,
                null,
                createElement(Route, {
                  path: "/projects/:projectId/tasks",
                  element: createElement(TasksPage),
                }),
                createElement(Route, {
                  path: "/projects/:projectId/tasks/:canvasId",
                  element: createElement("div", null, "已进入新建任务"),
                }),
              ),
            ),
          ),
        ),
      );
    });

    await waitFor(
      () => container.querySelectorAll('.ds-seed-row input[type="checkbox"]:checked').length === 2,
      "两条低于门槛的低危原语保持预选状态",
    );

    assert.deepEqual(unexpectedFetches, [], "测试期间不得产生未拦截的 fetch 请求");
    assert.equal(findingsCalls.length >= 1, true, "TasksPage 必须发起 api.findings 加载候选种子");
    assert.deepEqual(findingsCalls[0], {
      project_id: projA,
      attention_scope: "all",
      disposition: expectedDisposition,
    });

    const seedRows = [...container.querySelectorAll<HTMLElement>(".ds-seed-row")];
    for (const finding of lowFindings) {
      const row = seedRows.find((el) => el.textContent?.includes(finding.title));
      assert.ok(row, `应渲染种子行: ${finding.title}`);
      const pills = [...row.querySelectorAll(".ds-pill")].map((el) => el.textContent?.trim() ?? "");
      assert.equal(
        pills[0],
        FINDING_VERIFY_LABELS[finding.verify_status],
        `${finding.title} 的验证状态徽章应严格匹配 ${finding.verify_status}`,
      );
      assert.doesNotMatch(row.textContent ?? "", /\b(refuted|false_positive|inconclusive)\b/);
    }

    const checkedBoxes = container.querySelectorAll('.ds-seed-row input[type="checkbox"]:checked');
    const form = checkedBoxes[0]!.closest("form");
    assert.ok(form, "应渲染创建任务表单");
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submitBtn, "应渲染创建任务提交按钮");
    assert.equal(submitBtn.disabled, false, "提交按钮不应被禁用");
    await act(async () => {
      submitBtn.click();
    });
    await waitFor(() => createTaskCalls.length === 1, "提交 compose 任务");

    assert.equal(createTaskCalls[0]!.projectId, projA);
    assert.equal(createTaskCalls[0]!.body.kind, "compose");
    assert.deepEqual(createTaskCalls[0]!.body.seed_finding_ids, [lowId1, lowId2]);
  } finally {
    act(() => {
      root.unmount();
    });
    for (const m of mocks) m.mock.restore();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
