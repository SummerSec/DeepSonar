import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { api, type GlobalRoleConfigEntry, type ProjectRole, type RoleConfigInput, type RoleConfigView } from "../api";
import { ApiRequestError } from "../login-error";
import { RoleWorkbench } from "./RoleWorkbench";
import { makeGlobalConfig, makeRole, setupWorkbench } from "./role-workbench-dom-fixture";

test("RoleWorkbench 支持主从选择、键盘上下切换、工具筛选、未保存拦截与矩阵跳转", async (t) => {
  const { container, dom, root, props, render, fill, click } = await setupWorkbench(t);
  const roles: ProjectRole[] = [
    makeRole("role-hub", "hub", "任务中枢", "hub"),
    makeRole("role-audit", "audit", "安全审计", "role"),
    makeRole("role-verify", "verify", "独立验证", "role"),
  ];
  props.roles = roles;
  props.globalConfigs = roles.map((r) => makeGlobalConfig(r.id));
  await render();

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
  await fill('.rw-detail input[type="search"]', "emit_finding");
  const toggleBtn = container.querySelector<HTMLButtonElement>('.rw-detail button[role="switch"]:not([disabled])');
  assert.ok(toggleBtn, "筛选后应有可切换的工具开关");
  await act(async () => toggleBtn.click());

  // 点击切换到 verify，应弹出未保存确认横幅
  await act(async () => options()[2]?.click());
  const unsavedDialog = container.querySelector('[role="alertdialog"]');
  assert.ok(unsavedDialog, "有未保存改动时切换角色必须拦截");
  assert.match(unsavedDialog.textContent ?? "", /未保存改动/);

  // 放弃改动并切换
  await click("放弃并切换");
  assert.equal(options()[2]?.getAttribute("aria-selected"), "true");

  // 4) 切换到权限矩阵视图，并点击表头角色跳回该角色工具 tab
  await click("权限矩阵");
  assert.ok(container.querySelector(".rw-matrix-table"), "应渲染跨角色权限矩阵");

  const auditHeaderBtn = [...container.querySelectorAll<HTMLButtonElement>(".rw-matrix-role-btn")].find((b) =>
    b.textContent?.includes("audit"),
  );
  assert.ok(auditHeaderBtn);
  await act(async () => auditHeaderBtn.click());
  assert.ok(container.querySelector(".rw-role-list"), "点击矩阵列头应跳回角色配置视图");
  assert.equal(options()[1]?.getAttribute("aria-selected"), "true");

  // 5) 切换到使用观测视图，默认加载全局「全部项目」，下钻项目后调用单项目观测
  let globalCalls = 0;
  const projectCalls: string[] = [];
  await act(async () => {
    root.render(
      <RoleWorkbench
        {...props}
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

  await click("使用观测");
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
  await act(async () => drillBtn.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(projectCalls, ["00000000-0000-4000-8000-000000000001"]);
});

for (const action of ["知悉", "重置"]) {
  test(`RoleWorkbench ${action}后保留参数草稿，刷新前即可按新版本保存，延迟刷新不回退`, async (t) => {
    const { container, props, config, render, click, fill } = await setupWorkbench(t);
    const reset = action === "重置";
    const updated: GlobalRoleConfigEntry = {
      ...config, version: 8, builtin_baseline_status: "current", has_builtin_update: false,
      acknowledged_builtin_markdown: "新基线", acknowledged_builtin_sha256: config.builtin_instructions_sha256,
      instructions_mode: "append", instructions_markdown: reset ? null : config.instructions_markdown,
    };
    const post = t.mock.method(api, reset ? "resetRoleConfigInstructions" : "acknowledgeRoleConfigBuiltin", async () => updated);
    let refreshed = 0;
    props.onInstructionsSynced = () => { refreshed++; };
    const saves: RoleConfigInput[] = [];
    props.onSaveConfig = async (_, body) => {
      saves.push(body);
      return { ...updated, version: 9, model: body.model, platform_tools_json: body.platform_tools,
        instructions_mode: body.instructions_mode, instructions_markdown: body.instructions_markdown ?? null };
    };
    await render();
    const editor = container.querySelector(".rw-editor");
    const tool = container.querySelector<HTMLButtonElement>('.rw-editor [role="switch"]:not(:disabled)');
    assert.ok(tool);
    await act(async () => tool.click());
    await click("运行偏好");
    await fill("input.rw-input", "草稿模型");
    await click("长期指令");
    await click("替换基准");
    await fill("textarea", "未保存指令");
    const section = container.querySelector(".role-config-instructions");
    await click("查看基线差异");
    await click("分栏视图");
    await click("只读内置基线");
    await click("查看最终生效预览");
    const diff = container.querySelector(".role-diff-split");
    assert.ok(diff);
    if (reset) {
      await click("重置为内置默认");
      await click("确认重置");
    } else {
      await click("标记已知悉");
    }
    assert.equal(refreshed, 1);
    assert.deepEqual(post.mock.calls[0]?.arguments, [config.id, { expected_version: 7,
      ...(!reset ? { expected_builtin_sha256: config.builtin_instructions_sha256 } : {}) }]);
    assert.ok(!container.querySelector(".role-baseline-banner"));
    assert.equal(container.querySelector("textarea")?.value, reset ? "" : "未保存指令");
    assert.equal(container.querySelector(".role-mode-btn.is-active")?.textContent, reset ? "追加到基准后" : "替换基准");
    assert.equal(container.querySelector(".rw-dirty-pill")?.textContent, reset ? "2 项未保存" : "3 项未保存");
    assert.equal(container.querySelector(".rw-editor-head .rw-meta-mono")?.textContent, "v8");
    const checkOpen = () => {
      assert.ok(editor === container.querySelector(".rw-editor") && section === container.querySelector(".role-config-instructions"));
      assert.equal(container.querySelector(".role-baseline-box pre")?.textContent, "新基线");
      assert.equal(container.querySelector(".role-preview-panel pre")?.textContent, reset ? "新基线" : "未保存指令");
      if (!reset) {
        assert.ok(diff === container.querySelector(".role-diff-split"));
        assert.match(diff.textContent ?? "", /旧基线/);
      }
    };
    checkOpen();
    await click("保存配置");
    assert.equal(saves.length, 1);
    const body = saves[0]!;
    assert.equal(body.expected_config_id, config.id);
    assert.equal(body.expected_version, 8);
    assert.doesNotMatch(container.textContent ?? "", /知悉前基线/);
    assert.equal(body.model, "草稿模型");
    assert.equal(body.instructions_markdown, reset ? null : "未保存指令");
    assert.equal(Object.keys(body.platform_tools).length, 1);
    assert.equal(body.context_window_tokens, config.context_window_tokens);
    assert.deepEqual(body.runtime_knobs, config.runtime_knobs_json);
    assert.deepEqual(body.sandbox_limits, config.sandbox_limits_json);
    assert.deepEqual(body.skills, config.skills_json);
    props.globalConfigs = [updated];
    await render();
    checkOpen();
    assert.ok(!container.querySelector(".rw-dirty-pill"));
    assert.equal(container.querySelector(".rw-editor-head .rw-meta-mono")?.textContent, "v9");
    if (!reset) {
      await click("收起基线差异");
      assert.ok(!container.querySelector(".role-diff-split"));
      assert.doesNotMatch(container.textContent ?? "", /查看基线差异/);
    }
  });
}

test("RoleWorkbench 知悉前后刷新不丢输入；仅指令改动重置后为干净态，外部更新与 409 不覆盖草稿", async (t) => {
  const { container, props, config, render, click, fill } = await setupWorkbench(t);
  const current: GlobalRoleConfigEntry = { ...config, version: 8, builtin_baseline_status: "current",
    acknowledged_builtin_markdown: "新基线", has_builtin_update: false };
  t.mock.method(api, "acknowledgeRoleConfigBuiltin", async () => current);
  const reset = t.mock.method(api, "resetRoleConfigInstructions", async () => ({ ...current, version: 9, instructions_markdown: null }));
  await render();
  await click("长期指令");
  const field = container.querySelector("textarea");
  await fill("textarea", "指令草稿");
  await click("查看基线差异");
  await click("标记已知悉");
  props.globalConfigs = [current];
  await render();
  assert.ok(field === container.querySelector("textarea"));
  assert.equal(field?.value, "指令草稿");
  assert.ok(container.querySelector(".role-diff-panel"));
  await click("重置为内置默认");
  await click("确认重置");
  assert.deepEqual(reset.mock.calls[0]?.arguments, [current.id, { expected_version: 8 }]);
  assert.ok(!container.querySelector(".rw-dirty-pill"));
  props.globalConfigs = [{ ...current, version: 10, instructions_markdown: "外部更新" }];
  await render();
  assert.equal(field?.value, "外部更新");
  await fill("textarea", "本地新草稿");
  props.globalConfigs = [{ ...current, version: 11, instructions_markdown: "并发更新" }];
  await render();
  assert.equal(field?.value, "本地新草稿");
  let submittedVersion: number | undefined;
  props.onSaveConfig = async (_, body) => {
    submittedVersion = body.expected_version;
    throw new ApiRequestError({ method: "PUT", path: "/role-configs/global/role-audit", status: 409, errorCode: "ROLE_CONFIG_VERSION_CONFLICT" });
  };
  await render();
  await click("保存配置");
  assert.equal(submittedVersion, 10);
  props.globalConfigs = [{ ...current, version: 11, instructions_markdown: "并发更新" }];
  await render();
  assert.equal(field?.value, "本地新草稿");
  assert.ok(container.querySelector(".rw-dirty-pill"));
  await click("重置");
  assert.equal(field?.value, "并发更新");
});

test("RoleWorkbench 切换角色、项目与移除同版本覆盖时不串草稿，新建不借用全局版本", async (t) => {
  const { container, props, role, config, render, click, fill } = await setupWorkbench(t);
  const other = makeRole("role-test", "test", "测试", "role");
  props.roles.push(other);
  props.globalConfigs.push({ ...makeGlobalConfig(other.id, 7), instructions_markdown: "另一个角色" });
  await render();
  await click("长期指令");
  await fill("textarea", "不应带走");
  const options = container.querySelectorAll<HTMLButtonElement>('.rw-role-list [role="option"]');
  await act(async () => options[1]!.click());
  await click("放弃并切换");
  const text = () => container.querySelector("textarea")?.value;
  assert.equal(text(), "另一个角色");
  await act(async () => options[0]!.click());
  await fill("textarea", "全局草稿");
  const project: RoleConfigView = { ...config, id: "覆盖", project_id: "p1", instructions_markdown: "项目指令" };
  const saves: RoleConfigInput[] = [];
  props.onSaveConfig = async (_, body) => { saves.push(body); return project; };
  props.projectId = "p1";
  await render();
  assert.equal(text(), "");
  await fill("textarea", "项目指令");
  await click("保存配置");
  assert.equal(saves[0]?.expected_version, undefined);
  assert.equal(saves[0]?.expected_config_id, null);
  assert.ok(!container.querySelector(".rw-dirty-pill"));
  props.globalConfigs = [{ ...config }, makeGlobalConfig(other.id)];
  await render();
  assert.equal(text(), "项目指令", "全局清单先返回时仍应编辑刚创建的项目覆盖");
  await click("保存配置");
  assert.equal(saves[1]?.expected_version, project.version);
  assert.equal(saves[1]?.expected_config_id, project.id);
  props.projConfigs = [{ ...role, role_id: role.id, project_config_id: project.id, project_config_version: project.version,
    project_config: project, global_config_id: config.id, global_config_version: config.version, config_source: "project" }];
  props.onRemoveProjectConfig = () => { props.removedConfigId = project.id; props.projConfigs = []; };
  await render();
  await fill("textarea", "覆盖草稿");
  await click("移除覆盖");
  await render();
  assert.equal(text(), "");
  assert.ok(!container.querySelector(".rw-dirty-pill"));
  await fill("textarea", "项目一草稿");
  props.projectId = "p2";
  await render();
  assert.equal(text(), "");
  props.projectId = null;
  await render();
  assert.equal(text(), "已保存指令");
});

for (const dirty of [false, true]) {
  test(`新建覆盖在首次项目清单返回前被删除，${dirty ? "保存冲突后重置" : "无草稿时自动"}回落至全局`, async (t) => {
    const { container, props, config, render, fill, click } = await setupWorkbench(t);
    props.projectId = "p1";
    props.onSaveConfig = async (_, body) => {
      if (body.expected_config_id === null) return { ...config, project_id: "p1", id: "P1", version: 1, instructions_markdown: "刚创建" };
      throw new ApiRequestError({ method: "PUT", path: "/projects/p1/role-configs/audit", status: 409, errorCode: "ROLE_CONFIG_VERSION_CONFLICT" });
    };
    await render();
    await click("长期指令");
    await fill("textarea", "刚创建");
    await click("保存配置");
    props.globalConfigs = [{ ...config }];
    await render();
    const text = () => container.querySelector("textarea")?.value;
    assert.equal(text(), "刚创建");
    if (dirty) {
      await fill("textarea", "仍要保留");
      await click("保存配置");
      assert.match(container.textContent ?? "", /保存失败/);
    }
    props.projConfigs = [];
    await render();
    if (dirty) {
      assert.equal(text(), "仍要保留");
      await click("重置");
    }
    assert.equal(text(), "");
    assert.ok(!container.querySelector(".rw-editor-head .rw-meta-mono, .rw-dirty-pill, .rw-inline-error, .app-feedback"));
  });
}

test("首建覆盖期间旧项目清单先返回，保存结果生效，下一份清单仍可确认删除", async (t) => {
  const { props, config, container, click, fill, render } = await setupWorkbench(t);
  props.projectId = "p1";
  let finish!: (view: RoleConfigView) => void;
  props.onSaveConfig = () => new Promise((resolve) => { finish = resolve; });
  await render();
  await click("长期指令");
  await fill("textarea", "新覆盖正文");
  await click("保存配置");

  props.projConfigs = [];
  await render();
  await act(async () => finish({ ...config, project_id: "p1", id: "P1", version: 1, instructions_markdown: "新覆盖正文" }));
  const text = () => container.querySelector("textarea")?.value;
  assert.equal(text(), "新覆盖正文");
  assert.equal(container.querySelector(".rw-editor-head .rw-meta-mono")?.textContent, "v1");
  assert.ok(!container.querySelector(".rw-inline-error, .rw-dirty-pill"));

  await fill("textarea", "后续草稿");
  props.projConfigs = [];
  await render();
  assert.equal(text(), "后续草稿");
  assert.match(container.querySelector(".rw-inline-error")?.textContent ?? "", /来源已变更/);
  await click("重置");
  assert.equal(text(), "");
  assert.ok(!container.querySelector(".rw-inline-error, .rw-dirty-pill, .rw-editor-head .rw-meta-mono"));
});

test("工作台拒绝跳版知悉与换记录重置，保留所读版本和本地草稿", async (t) => {
  const { container, props, config, render, click, fill } = await setupWorkbench(t);
  t.mock.method(api, "acknowledgeRoleConfigBuiltin", async () => ({ ...config, version: 9 }));
  t.mock.method(api, "resetRoleConfigInstructions", async () => ({ ...config, id: "新记录", version: 8, instructions_markdown: null }));
  const saves: RoleConfigInput[] = [];
  props.onSaveConfig = async (_, body) => { saves.push(body); return undefined; };
  await render();
  await click("长期指令");
  await fill("textarea", "不能被覆盖的正文");
  await click("查看基线差异");
  for (const action of ["标记已知悉", "重置为内置默认"]) {
    await click(action);
    if (action === "重置为内置默认") await click("确认重置");
    assert.match(container.querySelector(".role-inline-error")?.textContent ?? "", /冲突/);
    assert.equal(container.querySelector(".rw-editor-head .rw-meta-mono")?.textContent, "v7");
    assert.equal(container.querySelector("textarea")?.value, "不能被覆盖的正文");
    assert.ok(container.querySelector(".role-diff-panel"));
  }
  await click("保存配置");
  assert.equal(saves[0]?.expected_config_id, config.id);
  assert.equal(saves[0]?.expected_version, 7);
});

test("后台新增、删除和同版重建覆盖均保留草稿，明确重置后才切换来源", async (t) => {
  const { container, props, role, config, render, click, fill } = await setupWorkbench(t);
  props.projectId = "p1";
  const project = (id: string) => ({
    ...role, role_id: role.id, project_config_id: id, project_config_version: 1, config_source: "project" as const,
    global_config_id: config.id, global_config_version: config.version,
    project_config: { ...config, id, version: 1, project_id: "p1", instructions_markdown: id },
  });
  await render();
  await click("长期指令");
  for (const next of ["覆盖甲", "覆盖乙", ""]) {
    await fill("textarea", "本地草稿");
    props.projConfigs = next ? [project(next)] : [];
    await render();
    assert.equal(container.querySelector("textarea")?.value, "本地草稿");
    assert.ok(container.querySelector(".rw-dirty-pill"));
    assert.match(container.querySelector(".rw-inline-error")?.textContent ?? "", /配置.*变更/);
    assert.ok(container.querySelector<HTMLButtonElement>(".rw-editor .rw-btn-primary")?.disabled);
    await click("重置");
    assert.equal(container.querySelector("textarea")?.value, next);
    assert.ok(!container.querySelector(".rw-dirty-pill"));
  }
});
