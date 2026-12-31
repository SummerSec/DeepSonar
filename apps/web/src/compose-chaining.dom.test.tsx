import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { api, type AuthMe, type FindingSummary, type Project } from "./api";
import { AuthProvider } from "./auth";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { goalAutopilotApi } from "./components/goal-autopilot/goal-autopilot-api";
import { ComposeChainToolbar } from "./components/ComposeChainToolbar";
import { DerivedFromFindingsSection } from "./components/DerivedFromFindingsSection";
import {
  canLaunchComposeChain,
  composeChainTaskUrl,
  defaultComposeTaskTemplate,
  derivedFromFindingHref,
  isComposeChainMode,
  isComposeChainSelectionValid,
} from "./composeTaskModel";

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

test("#2099 TasksPage 加载 compose/chain 候选种子传 attention_scope=all，保留低于门槛原语预选并可提交", async () => {
  const projA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const lowId1 = "f1111111-1111-4111-8111-111111111111";
  const lowId2 = "f2222222-2222-4222-8222-222222222222";
  const lowFindings: FindingSummary[] = [
    {
      id: lowId1,
      canvas_id: "11111111-1111-4111-8111-111111111111",
      project_id: projA,
      job_id: "j1",
      title: "低危原语一：调试头泄露",
      severity: "low",
      category: "info-leak",
      profile: "web",
      verify_status: "pending",
      disposition: "open",
      fingerprint: "fp-1",
      created_at: "2026-12-01T00:00:00Z",
    } as unknown as FindingSummary,
    {
      id: lowId2,
      canvas_id: "22222222-2222-4222-8222-222222222222",
      project_id: projA,
      job_id: "j2",
      title: "低危原语二：弱校验接口",
      severity: "low",
      category: "auth",
      profile: "web",
      verify_status: "pending",
      disposition: "open",
      fingerprint: "fp-2",
      created_at: "2026-12-01T00:01:00Z",
    } as unknown as FindingSummary,
  ];
  const project: Project = {
    id: projA,
    name: "测试项目",
    description: null,
    target_json: {},
    allow_egress: false,
    canvas_count: 1,
    active_job_count: 0,
    finding_count: 2,
    archived_at: null,
    created_at: "2026-12-01T00:00:00Z",
  } as unknown as Project;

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
  const mocks = [
    mock.method(api, "authStatus", async () => ({
      auth_required: false,
      has_users: false,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 1,
    })),
    mock.method(api, "authMe", async () => ({
      auth_required: false,
      authenticated: true,
      actor: { type: "user", name: "tester", scopes: ["tasks:write", "findings:read"], project_id: null, role: "admin" },
      user: null,
    } as unknown as AuthMe)),
    mock.method(api, "projects", async () => [project]),
    mock.method(api, "canvases", async () => []),
    mock.method(api, "settings", async () => ({
      effective_finding_protocol: {
        id: "security_default",
        display_name: "安全审计默认协议",
        mode: "hybrid",
        default_profile: "security_finding",
        allowed_profiles: ["security_finding"],
        scoring: { default_standard: "CVSS", default_version: "3.1", accepted_versions: ["3.1"] },
        source: "platform",
      },
      effective_min_verify_severity: "medium",
    })),
    mock.method(api, "projectSharedAssets", async () => ({ items: [], next_cursor: null, has_more: false })),
    mock.method(api, "findings", async (opts?: Parameters<typeof api.findings>[0]) => {
      findingsCalls.push(opts);
      // 模拟后端 minVerifySeverity="medium"：未显式传 attention_scope="all" 时滤掉全部低危原语
      return opts?.attention_scope === "all" ? lowFindings : [];
    }),
    mock.method(api, "createTask", async (projectId: string, body: Parameters<typeof api.createTask>[1]) => {
      createTaskCalls.push({ projectId, body });
      return { canvas_id: "33333333-3333-4333-8333-333333333333", job_id: "j-new" };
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
  const flashMessages: string[] = [];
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
                  element: createElement(TasksPage, {
                    projects: [project],
                    flash: (message: string) => { flashMessages.push(message); },
                  }),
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
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.equal(findingsCalls.length >= 1, true, "TasksPage 必须发起 api.findings 加载候选种子");
    assert.deepEqual(findingsCalls[0], { project_id: projA, attention_scope: "all" });

    const text = container.textContent ?? "";
    assert.match(text, /低危原语一：调试头泄露/);
    assert.match(text, /低危原语二：弱校验接口/);
    const checkedBoxes = container.querySelectorAll('.ds-seed-row input[type="checkbox"]:checked');
    assert.equal(checkedBoxes.length, 2, "两条低于门槛的低危原语必须保持预选状态");

    const seedCheckbox = checkedBoxes[0]!;
    const form = seedCheckbox.closest("form");
    assert.ok(form, "应渲染创建任务表单");
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submitBtn, "应渲染创建任务提交按钮");
    assert.equal(submitBtn.disabled, false, `提交按钮不应被禁用 (flash=${JSON.stringify(flashMessages)})`);
    await act(async () => {
      submitBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.equal(createTaskCalls.length, 1, `应成功提交 compose 任务 (flash=${JSON.stringify(flashMessages)})`);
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
