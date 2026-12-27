import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import type { GlobalRoleConfigEntry, ProjectRole } from "../api";
import { RoleWorkbench } from "./RoleWorkbench";

function makeRole(id: string, name: string, title: string, kind: ProjectRole["kind"]): ProjectRole {
  return {
    id,
    name,
    title,
    description: `${title} 职责说明`,
    kind,
    builtin: kind !== "role",
    ui_color: kind === "role" ? "#3b82f6" : null,
  } as ProjectRole;
}

function makeGlobalConfig(roleId: string, version = 1): GlobalRoleConfigEntry {
  return {
    id: `cfg-${roleId}`,
    role_id: roleId,
    version,
    agent_cli: "pi",
    credential_id: null,
    model: "model-test",
    system_prompt: "prompt",
    modules_json: [],
    platform_tools_json: {},
    dsh_task_mode: null,
    enabled_skill_source_ids: null,
    runtime_image_key: null,
    max_output_tokens: null,
    context_window_tokens: null,
    sandbox_cpu_limit: null,
    sandbox_memory_mb: null,
    sandbox_pids_limit: null,
    updated_at: "2026-12-26T10:00:00.000Z",
  } as unknown as GlobalRoleConfigEntry;
}

test("RoleWorkbench 支持主从选择、键盘上下切换、工具筛选、未保存拦截与矩阵跳转", async (t) => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  t.after(() => {
    dom.window.close();
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const roles: ProjectRole[] = [
    makeRole("role-hub", "hub", "任务中枢", "hub"),
    makeRole("role-audit", "audit", "安全审计", "role"),
    makeRole("role-verify", "verify", "独立验证", "role"),
  ];
  const configs = roles.map((r) => makeGlobalConfig(r.id));

  await act(async () => {
    root.render(
      <RoleWorkbench
        projectId={null}
        roles={roles}
        globalConfigs={configs}
        projConfigs={[]}
        credentials={[]}
        sources={[]}
        sourceDetails={{}}
        busy={false}
        saved={false}
        failed={false}
        onSaveConfig={() => {}}
      />,
    );
  });

  // 1) 主从初始选中 hub（按 KIND_ORDER 排序）
  const options = () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  assert.equal(options().length, 3);
  assert.equal(options()[0]?.getAttribute("aria-selected"), "true");
  assert.match(options()[0]?.textContent ?? "", /hub/);

  // 2) 键盘 ArrowDown 切换至 audit
  const listbox = container.querySelector<HTMLElement>('[role="listbox"]')!;
  await act(async () => {
    listbox.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  assert.equal(options()[1]?.getAttribute("aria-selected"), "true");
  assert.match(container.querySelector(".rw-detail")?.textContent ?? "", /audit/);

  // 3) 在平台工具编辑器内搜索工具并切换一个开关，验证未保存拦截横幅
  const toolSearch = container.querySelector<HTMLInputElement>('.rw-detail input[type="search"]');
  assert.ok(toolSearch, "平台工具区域应包含搜索框");
  const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    nativeSetter.call(toolSearch, "emit_finding");
    toolSearch.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const toggleBtn = container.querySelector<HTMLButtonElement>('.rw-detail button[role="switch"]:not([disabled])');
  assert.ok(toggleBtn, "筛选后应有可切换的工具开关");
  await act(async () => {
    toggleBtn.click();
  });

  // 点击切换到 verify，应弹出未保存确认横幅
  await act(async () => {
    options()[2]?.click();
  });
  const unsavedDialog = container.querySelector('[role="alertdialog"]');
  assert.ok(unsavedDialog, "有未保存改动时切换角色必须拦截");
  assert.match(unsavedDialog.textContent ?? "", /未保存改动/);

  // 放弃改动并切换
  const discardBtn = [...unsavedDialog.querySelectorAll("button")].find((b) => b.textContent?.includes("放弃并切换"));
  assert.ok(discardBtn);
  await act(async () => {
    discardBtn.click();
  });
  assert.equal(options()[2]?.getAttribute("aria-selected"), "true");

  // 4) 切换到权限矩阵视图，并点击表头角色跳回该角色工具 tab
  const matrixTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
    b.textContent?.includes("权限矩阵"),
  );
  assert.ok(matrixTab);
  await act(async () => {
    matrixTab.click();
  });
  assert.ok(container.querySelector(".rw-matrix-table"), "应渲染跨角色权限矩阵");

  const auditHeaderBtn = [...container.querySelectorAll<HTMLButtonElement>(".rw-matrix-role-btn")].find((b) =>
    b.textContent?.includes("audit"),
  );
  assert.ok(auditHeaderBtn);
  await act(async () => {
    auditHeaderBtn.click();
  });
  assert.ok(container.querySelector(".rw-role-list"), "点击矩阵列头应跳回角色配置视图");
  assert.equal(options()[1]?.getAttribute("aria-selected"), "true");

  // 5) 切换到使用观测视图，默认加载全局「全部项目」，下钻项目后调用单项目观测
  let globalCalls = 0;
  const projectCalls: string[] = [];
  await act(async () => {
    root.render(
      <RoleWorkbench
        projectId={null}
        roles={roles}
        globalConfigs={configs}
        projConfigs={[]}
        credentials={[]}
        sources={[]}
        sourceDetails={{}}
        busy={false}
        saved={false}
        failed={false}
        onSaveConfig={() => {}}
        projectsLoader={async () => [
          { id: "00000000-0000-4000-8000-000000000001", name: "示例项目", description: "", status: "active", created_at: "2026-12-26T00:00:00.000Z" } as never,
        ]}
        loadGlobalObservabilityFn={async () => {
          globalCalls += 1;
          return {
            scope: "global",
            sampling_snapshot_at: "2026-12-26T09:00:00.000Z",
            filters: { since: null, until: null, version: null, job_type: null },
            catalog_scope: {
              project_skill_count: 1,
              project_memory_count: 0,
              external_source_count: 1,
              external_module_count: 4,
              snapshot_at: "2026-12-26T09:00:00.000Z",
              live_readable: true,
              global_catalog_empty: false,
            },
            project_scope_summary: {
              total_projects: 1,
              active_projects: 1,
              pulled_projects: 1,
              pull_rate_buckets: { high: 0, medium: 1, low: 0, zero: 0 },
            },
            project_summaries: [
              {
                project_id: "00000000-0000-4000-8000-000000000001",
                project_name: "示例项目",
                authorized_jobs: 5,
                observed_group_jobs: 5,
                observed_group_pulled_jobs: 2,
                observed_group_pull_rate: 0.4,
                unpulled_authorized_jobs: 3,
                business_skill_dedup_records: 2,
                adopted_jobs: 1,
                unhelpful_count: 0,
                pull_error_count: 0,
                pulled_skill_count: 1,
                catalog_skill_count: 4,
              },
            ],
            job_counts: {
              total_jobs: 5,
              authorized_jobs: 5,
              observed_group_jobs: 5,
              observed_group_pulled_jobs: 2,
              business_skill_pulled_jobs: 2,
              observed_group_pull_rate: 0.4,
              archive_covered_jobs: 5,
              archive_missing_jobs: 0,
              archive_coverage_rate: 1,
            },
            usage_counts: {
              business_skill_dedup_records: 2,
              business_skill_request_count: 2,
              business_skill_request_count_status: "exact",
              project_memory_records: 0,
              builtin_instruction_reads: "unknown",
              business_skill_feedback_recorded: 1,
              business_skill_feedback_unknown: 1,
              business_skill_adopted_confirmed: 1,
            },
            stage_breakdown: {
              server_recorded_jobs: 2,
              authorized_without_usage_jobs: 3,
              evidence_insufficient_jobs: 2,
              query_no_match_jobs: 0,
              pull_denied_jobs: 0,
              pull_failed_jobs: 0,
              client_read_confirmed_jobs: "unknown",
              client_read_unknown_jobs: 2,
            },
            funnel: {
              authorized_jobs: 5,
              discovered_jobs: 3,
              searched_jobs: 1,
              browsed_jobs: 2,
              pulled_jobs: 2,
              feedback_jobs: 1,
              adopted_jobs: 1,
              unhelpful_jobs: 0,
            },
            skill_items: [],
            platform_api_summary: [],
            data_notes: [],
          };
        }}
        loadObservabilityFn={async (pid) => {
          projectCalls.push(pid);
          return {
            project_id: pid,
            sampling_snapshot_at: "2026-12-26T09:00:00.000Z",
            filters: { since: null, until: null, version: null, job_type: null },
            catalog_scope: {
              project_skill_count: 1,
              project_memory_count: 0,
              external_source_count: 1,
              external_module_count: 4,
              snapshot_at: "2026-12-26T09:00:00.000Z",
              live_readable: true,
              global_catalog_empty: false,
            },
            job_counts: {
              total_jobs: 5,
              authorized_jobs: 5,
              observed_group_jobs: 5,
              observed_group_pulled_jobs: 2,
              business_skill_pulled_jobs: 2,
              observed_group_pull_rate: 0.4,
              archive_covered_jobs: 5,
              archive_missing_jobs: 0,
              archive_coverage_rate: 1,
            },
            usage_counts: {
              business_skill_dedup_records: 2,
              business_skill_request_count: 2,
              business_skill_request_count_status: "exact",
              project_memory_records: 0,
              builtin_instruction_reads: "unknown",
              business_skill_feedback_recorded: 1,
              business_skill_feedback_unknown: 1,
              business_skill_adopted_confirmed: 1,
            },
            stage_breakdown: {
              server_recorded_jobs: 2,
              authorized_without_usage_jobs: 3,
              evidence_insufficient_jobs: 2,
              query_no_match_jobs: 0,
              pull_denied_jobs: 0,
              pull_failed_jobs: 0,
              client_read_confirmed_jobs: "unknown",
              client_read_unknown_jobs: 2,
            },
            skill_items: [],
            platform_api_summary: [],
            data_notes: [],
          };
        }}
      />,
    );
  });

  const obsTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
    b.textContent?.includes("使用观测"),
  );
  assert.ok(obsTab);
  await act(async () => {
    obsTab.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.ok(container.querySelector(".rw-obs-pane"), "应渲染使用观测视图");
  assert.equal(globalCalls, 1, "默认无项目时应调用全局观测接口");
  assert.match(container.textContent ?? "", /全局 Skill 使用观测/);
  assert.match(container.textContent ?? "", /2 \/ 5/);

  // 点击示例项目行下钻至单项目视图
  const drillBtn = [...container.querySelectorAll<HTMLButtonElement>("button.so-proj-link")].find((b) =>
    (b.textContent ?? "").includes("示例项目"),
  );
  assert.ok(drillBtn);
  await act(async () => {
    drillBtn.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(projectCalls, ["00000000-0000-4000-8000-000000000001"]);

  await act(async () => root.unmount());
});
