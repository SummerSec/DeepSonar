import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { act } from "react";
import { api } from "../api";
import { makeGlobalConfig, makeRole, setupWorkbench } from "./role-workbench-dom-fixture";

const projectConfigId = "00000000-0000-4000-8000-000000000041";

type SettingsAction = "保存配置" | "标记已知悉" | "重置为内置默认" | "新建覆盖" | "移除覆盖";

function pauseWrite() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release: () => act(async () => release()) };
}

async function setupSettings(t: TestContext, writeStatus: number, readStatus: number,
  projectId: string | null = null, action: SettingsAction = "保存配置", dirty = true, writeGate?: Promise<void>) {
  const fixture = await setupWorkbench(t);
  const { root, role, config, fill, click } = fixture;
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth");
  const { SettingsPanel } = await import("../SettingsPanel");
  const { clearToasts, ToastHost } = await import("../toast");
  t.after(clearToasts);
  const other = makeRole("role-test", "test", "测试", "role");
  const state = { attempted: false, writes: 0, reads: 0, removed: false, submitted: "" };
  const creating = action === "新建覆盖";
  t.mock.method(api, "authStatus", async () => ({ auth_required: false, has_users: false, bootstrap_available: false,
    default_admin_credentials_active: false, session_ttl_days: 1 }));
  t.mock.method(api, "agentRoles", async () => [role, other]);
  t.mock.method(api, "skillSources", async () => []);
  if (projectId) {
    t.mock.method(api, "projectRoles", async () => [role, other]);
    t.mock.method(api, "credentials", async () => []);
    t.mock.method(api, "settings", async () => ({ effective_rules: {}, finding_protocol: null, effective_finding_protocol: null }));
  }
  // 从 HTTP 边界返回失败，覆盖 GET 的带状态错误与写请求的 ApiRequestError 两条解析路径。
  const readPath = projectId ? `/api/projects/${projectId}/role-configs` : "/api/role-configs/global";
  const post = action === "标记已知悉" ? "acknowledge-builtin" : action === "重置为内置默认" ? "reset-instructions" : null;
  const writePath = post ? `/api/role-configs/${projectId ? projectConfigId : config.id}/${post}` : `${readPath}/${role.id}`;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === (post ? "POST" : action === "移除覆盖" ? "DELETE" : "PUT") && path === writePath) {
      state.attempted = true;
      state.writes++;
      state.submitted = String(init.body);
      if (writeGate) await writeGate;
      state.removed = writeStatus === 404 || (Boolean(projectId && post) && writeStatus === 409);
      if (writeStatus === 400) return Response.json({ error: "请检查配置内容。", error_code: "INVALID_CONFIG" }, { status: 400 });
      if (writeStatus === 500) return Response.json({}, { status: 500 });
      if (writeStatus === 404) return Response.json({ error: "RoleConfig not found" }, { status: 404 });
      const conflict = action === "标记已知悉" ? "BUILTIN_BASELINE_CHANGED" : "ROLE_CONFIG_VERSION_CONFLICT";
      return Response.json({ error_code: writeStatus === 409 ? conflict : "FORBIDDEN" }, { status: writeStatus });
    }
    if (path === readPath && state.attempted) {
      state.reads++;
      if (readStatus !== 200) return Response.json({ error: "无法读取配置" }, { status: readStatus });
    }
    if (path === "/api/role-configs/global") {
      return Response.json([{ ...config, effective_instructions_markdown: "全局继承内容",
        ...(!projectId && writeStatus === 409 && state.attempted ? { version: 8, instructions_markdown: "最新正文" } : {}) },
        makeGlobalConfig(other.id)]);
    }
    assert.equal(path, readPath);
    if (state.removed || (creating && !state.attempted)) return Response.json([]);
    return Response.json([{ ...role, role_id: role.id, config_source: "project", project_config_id: projectConfigId,
      project_config: { ...config, project_id: projectId, id: projectConfigId,
        ...(creating ? { version: 1, instructions_markdown: "乙先保存的正文" } : {}) } }]);
  });
  await act(async () => root.render(
    <MemoryRouter><AuthProvider><SettingsPanel projectId={projectId} variant="page" /><ToastHost /></AuthProvider></MemoryRouter>,
  ));
  await click("长期指令");
  if (creating) assert.equal(fixture.container.querySelector("textarea")?.value, "");
  if (dirty) await fill("textarea", "私有草稿");
  if (!creating) {
    await click("查看基线差异");
    await click("分栏视图");
    await click(projectId ? "继承基准" : "只读内置基线");
    await click("查看最终生效预览");
    assert.ok(fixture.container.querySelector(".role-diff-split"));
    assert.match(fixture.container.querySelector(".role-preview-panel")?.textContent ?? "", dirty ? /私有草稿/ : /已保存指令/);
  }
  await click(creating ? "保存配置" : action);
  if (action === "重置为内置默认") await click("确认重置");
  return { ...fixture, state };
}

test("两人看到无覆盖时，首次保存显式要求记录不存在；409 后保留甲的输入直至主动载入乙的配置", async (t) => {
  const { container, click, state } = await setupSettings(t, 409, 200, "p1", "新建覆盖");
  const body = JSON.parse(state.submitted);
  assert.equal(body.expected_config_id, null);
  assert.equal(body.expected_version, undefined);
  assert.equal(body.instructions_markdown, "私有草稿");
  assert.equal(state.reads, 1);
  assert.equal(container.querySelector("textarea")?.value, "私有草稿");
  assert.match(container.textContent ?? "", /保存失败：角色配置已变更/);
  assert.equal(container.querySelectorAll(".rw-editor .app-feedback, .rw-editor .rw-inline-error").length, 1);
  assert.ok(container.querySelector(".rw-dirty-pill"));
  await click("重置");
  assert.equal(container.querySelector("textarea")?.value, "乙先保存的正文");
  assert.equal(container.querySelector(".rw-editor-head .rw-meta-mono")?.textContent, "v1");
});

for (const action of ["标记已知悉", "重置为内置默认"] as const) {
  for (const dirty of [false, true]) {
    test(`${action} 返回 409，${dirty ? "草稿保留至重置" : "干净表单自动同步"}`, async (t) => {
      const { container, state, click } = await setupSettings(t, 409, 200, null, action, dirty);
      assert.equal(state.reads, 1);
      const text = () => container.querySelector("textarea")?.value;
      assert.match(container.querySelector(".role-inline-error")?.textContent ?? "", /角色配置已变更/);
      if (dirty) {
        assert.equal(text(), "私有草稿");
        assert.ok(container.querySelector(".role-diff-split"));
        await click("重置");
      }
      assert.equal(text(), "最新正文");
      assert.equal(container.querySelector(".rw-editor-head .rw-meta-mono")?.textContent, "v8");
      assert.ok(!container.querySelector(".rw-dirty-pill"));
    });
  }
}

for (const [write, read, projectId, action = "保存配置"] of [
  [403, 200, "p1", "移除覆盖"], [403, 403, "p1", "移除覆盖"],
  [401, 401, null], [403, 403, null], [409, 403, null], [403, 200, null], [403, 403, "p1"], [403, 200, "p1"],
  [403, 200, "p1", "标记已知悉"], [403, 403, "p1", "标记已知悉"],
  [403, 200, "p1", "重置为内置默认"], [403, 403, "p1", "重置为内置默认"],
  [401, 200, null, "标记已知悉"], [401, 401, null, "重置为内置默认"],
] as const) {
  test(`${projectId ? "项目" : "全局"}设置页${action}返回 ${write} 后重新读取 ${read}，仅确认读权失效时清除私有内容`, async (t) => {
    const { container, state } = await setupSettings(t, write, read, projectId, action);
    assert.equal(state.reads, 1);
    if (read === 200) {
      assert.equal(container.querySelector("textarea")?.value, "私有草稿");
      assert.ok(container.querySelector(".role-diff-split"));
      assert.ok(container.querySelector(".role-baseline-box pre"));
      assert.match(container.querySelector(".role-preview-panel")?.textContent ?? "", /私有草稿/);
      if (action === "移除覆盖") assert.match(container.textContent ?? "", /无权移除/);
      if (action === "标记已知悉" || action === "重置为内置默认") {
        assert.match(container.querySelector(".role-inline-error")?.textContent ?? "", write === 403 ? /无权修改/ : /身份验证失败/);
      }
      assert.ok(container.querySelector(".rw-dirty-pill"));
    } else {
      assert.ok(!container.querySelector("textarea, .role-diff-panel, .role-preview-panel, .role-baseline-pre, .rw-dirty-pill"));
      assert.doesNotMatch(container.textContent ?? "", /私有草稿|已保存指令|旧基线|新基线|全局继承内容/);
      assert.match(container.textContent ?? "", /无权查看/);
      assert.doesNotMatch(container.textContent ?? "", /保存失败/);
    }
  });
}

test("没有未保存改动时，读权复核成功也应保留知悉失败提示", async (t) => {
  const { container, click, state } = await setupSettings(t, 403, 200, null, "标记已知悉");
  await click("重置");
  assert.ok(!container.querySelector(".rw-dirty-pill"));
  await click("标记已知悉");
  assert.equal(state.reads, 2);
  assert.match(container.querySelector(".role-inline-error")?.textContent ?? "", /无权修改/);
});

for (const action of ["标记已知悉", "重置为内置默认"] as const) {
  for (const status of [404, 409]) {
    test(`${action} 返回 ${status} 后项目覆盖消失，后台回落保留中文错误，用户编辑才清除`, async (t) => {
      const { container, state, fill } = await setupSettings(t, status, 200, "p1", action, false);
      assert.equal(state.reads, 1);
      assert.equal(container.querySelector("textarea")?.value, "");
      assert.ok(!container.querySelector(".rw-editor-head .rw-meta-mono"));
      const feedback = container.querySelector(".role-inline-error")?.textContent ?? "";
      assert.match(feedback, status === 404 ? /角色配置已不存在/ : /角色配置已变更/);
      assert.doesNotMatch(feedback, /POST|role-configs|ROLE_CONFIG|BUILTIN_BASELINE|[0-9a-f]{8}-/);
      await fill("textarea", "新草稿");
      assert.ok(!container.querySelector(".role-inline-error"));
    });
  }
}

test("移除覆盖返回 404 时重新读取项目清单，保留草稿直至主动回落", async (t) => {
  const { container, dom, state, click } = await setupSettings(t, 404, 200, "p1", "移除覆盖");
  assert.equal(state.reads, 1);
  for (const selector of [".app-feedback", ".app-toast"]) {
    const feedback = dom.window.document.querySelector(selector)?.textContent ?? "";
    assert.match(feedback, /项目覆盖已不存在/);
    assert.doesNotMatch(feedback, /DELETE|projects\/|role-configs|ROLE_CONFIG|[0-9a-f]{8}-/);
  }
  assert.equal(container.querySelector("textarea")?.value, "私有草稿");
  await click("重置");
  assert.equal(container.querySelector("textarea")?.value, "");
  assert.doesNotMatch(container.textContent ?? "", /移除覆盖/);
});

test("项目设置只有主动移除覆盖成功才丢弃当前草稿并回落到全局", async (t) => {
  const { container, state, click } = await setupSettings(t, 409, 200, "p1");
  let attempts = 0;
  t.mock.method(api, "deleteProjectRoleConfig", async () => {
    if (++attempts === 1) throw new Error("移除失败");
    state.removed = true;
    return { ok: true };
  });
  await click("移除覆盖");
  assert.equal(container.querySelector("textarea")?.value, "私有草稿");
  await click("移除覆盖");
  assert.equal(container.querySelector("textarea")?.value, "");
  assert.ok(!container.querySelector(".rw-dirty-pill, .role-diff-panel, .role-preview-panel"));
  assert.doesNotMatch(container.textContent ?? "", /移除覆盖|保存失败/);
  assert.doesNotMatch(container.ownerDocument.querySelector(".app-toast-stack")?.textContent ?? "", /保存失败/);
});

for (const status of [403, 409]) {
  test(`无改动保存返回 ${status}，刷新后保留行内与浮动提示，再编辑才清除`, async (t) => {
    const { container, dom, state, fill } = await setupSettings(t, status, 200, null, "保存配置", false);
    assert.equal(state.reads, 1);
    assert.equal(container.querySelector("textarea")?.value, status === 403 ? "已保存指令" : "最新正文");
    const reason = status === 403 ? /保存失败：当前账号无权修改/ : /保存失败：角色配置已变更/;
    assert.match(container.querySelector(".rw-editor .app-feedback")?.textContent ?? "", reason);
    assert.match(dom.window.document.querySelector(".app-toast")?.textContent ?? "", reason);
    await fill("textarea", "重新编辑");
    assert.ok(!dom.window.document.querySelector(".app-toast, .rw-editor .app-feedback"));
  });
}

for (const [status, dirty, reason] of [
  [409, false, /角色配置已变更。请先复制要保留的草稿/],
  [403, true, /当前账号无权修改角色配置/],
  [400, false, /请检查配置内容/],
  [500, true, /请稍后重试/],
] as const) {
  test(`保存途中编辑，${status} 仍提示失败并保留最新草稿，后续操作清除提示`, async (t) => {
    const gate = pauseWrite();
    const { container, dom, state, fill, click } = await setupSettings(t, status, 200, null, "保存配置", dirty, gate.pending);
    assert.equal(JSON.parse(state.submitted).instructions_markdown, dirty ? "私有草稿" : "已保存指令");
    assert.ok(container.querySelector<HTMLButtonElement>(".rw-editor .rw-btn-primary")?.disabled);
    await fill("textarea", "等待保存时继续输入");
    await gate.release();
    assert.equal(container.querySelector("textarea")?.value, "等待保存时继续输入");
    assert.ok(container.querySelector(".rw-dirty-pill"));
    for (const selector of [".rw-editor .app-feedback", ".app-toast"]) {
      const feedback = dom.window.document.querySelector(selector)?.textContent ?? "";
      assert.match(feedback, reason);
      assert.doesNotMatch(feedback, /PUT|role-configs|INVALID_CONFIG/);
    }
    if (status === 409) {
      await click("重置");
      assert.equal(container.querySelector("textarea")?.value, "最新正文");
    } else {
      await fill("textarea", "失败后重新编辑");
    }
    assert.ok(!dom.window.document.querySelector(".app-toast, .rw-editor .app-feedback"));
  });
}

test("等待保存时撤销全部改动，409 不再提示复制草稿", async (t) => {
  const gate = pauseWrite();
  const { container, fill } = await setupSettings(t, 409, 200, null, "保存配置", true, gate.pending);
  await fill("textarea", "已保存指令");
  await gate.release();
  assert.equal(container.querySelector("textarea")?.value, "最新正文");
  assert.match(container.querySelector(".rw-editor .app-feedback")?.textContent ?? "", /核对最新配置后重试/);
});

test("保存途中切换角色，旧角色的迟到错误不出现在新角色和浮动提示中", async (t) => {
  const gate = pauseWrite();
  const { container, dom, fill, click } = await setupSettings(t, 400, 200, null, "保存配置", false, gate.pending);
  await fill("textarea", "在途输入");
  const other = container.querySelectorAll<HTMLButtonElement>('.rw-role-list [role="option"]')[1]!;
  await act(async () => other.click());
  await click("放弃并切换");
  await gate.release();
  assert.match(container.querySelector(".rw-editor-title")?.textContent ?? "", /测试/);
  assert.ok(!dom.window.document.querySelector(".app-toast, .rw-editor .app-feedback"));
});

test("再次提交立即清除旧反馈，关闭行内提示同步关闭浮动错误", async (t) => {
  const { container, dom, click } = await setupSettings(t, 400, 200);
  const gate = pauseWrite();
  t.mock.method(api, "putGlobalRoleConfig", async () => { await gate.pending; throw new Error("再次失败"); });
  assert.ok(container.querySelector(".rw-editor .app-feedback"));
  await click("保存失败");
  assert.ok(!dom.window.document.querySelector(".app-toast, .rw-editor .app-feedback"));
  await gate.release();
  assert.match(dom.window.document.querySelector(".app-toast")?.textContent ?? "", /再次失败/);
  const close = container.querySelector<HTMLButtonElement>('.rw-editor .app-feedback [aria-label="关闭提示"]');
  assert.ok(close);
  await act(async () => close.click());
  assert.ok(!dom.window.document.querySelector(".app-toast, .rw-editor .app-feedback"));
});

test("保存未完成不能移除覆盖；返回后可操作", async (t) => {
  const gate = pauseWrite();
  const { container } = await setupSettings(t, 400, 200, "p1", "保存配置", true, gate.pending);
  const remove = container.querySelector<HTMLButtonElement>(".rw-editor .rw-btn-danger-ghost");
  assert.ok(remove?.disabled);
  await gate.release();
  assert.equal(remove.disabled, false);
});

test("移除在途时禁用按钮，重复点击只发送一次，失败恢复并显示服务端说明", async (t) => {
  const gate = pauseWrite();
  const { container, state } = await setupSettings(t, 400, 200, "p1", "移除覆盖", true, gate.pending);
  const remove = container.querySelector<HTMLButtonElement>(".rw-editor .rw-btn-danger-ghost");
  assert.ok(remove?.disabled);
  await act(async () => remove.click());
  assert.equal(state.writes, 1);
  await gate.release();
  assert.equal(remove.disabled, false);
  await act(async () => { remove.click(); remove.click(); });
  assert.equal(state.writes, 2, "同一轮连点也只开始一次新的移除");
  assert.match(container.textContent ?? "", /移除失败：请检查配置内容/);
  assert.doesNotMatch(container.textContent ?? "", /DELETE|role-configs|INVALID_CONFIG/);
});

test("知悉失败只展示服务端说明，不输出请求路径和错误码", async (t) => {
  const { container } = await setupSettings(t, 400, 200, "p1", "标记已知悉");
  assert.equal(container.querySelector(".role-inline-error")?.textContent, "请检查配置内容。");
});

test("设置页保存失败只属于本次草稿，重置、再次编辑及切换角色都会清除失败态", async (t) => {
  const { container, click, fill } = await setupSettings(t, 409, 200);
  const label = () => container.querySelector(".rw-editor .rw-btn-primary")?.textContent;
  assert.equal(label(), "保存失败");
  assert.equal(container.querySelector("textarea")?.value, "私有草稿");
  await click("重置");
  assert.equal(container.querySelector("textarea")?.value, "最新正文");
  assert.ok(!container.ownerDocument.querySelector(".app-toast, .rw-editor .app-feedback"));
  await fill("textarea", "重新编辑");
  assert.equal(label(), "保存配置");
  assert.doesNotMatch(container.textContent ?? "", /保存失败/);
  await click("保存配置");
  assert.equal(label(), "保存失败");
  await fill("textarea", "继续编辑");
  assert.equal(label(), "保存配置");
  await click("保存配置");
  assert.equal(label(), "保存失败");
  const other = container.querySelectorAll<HTMLButtonElement>('.rw-role-list [role="option"]')[1]!;
  await act(async () => other.click());
  await click("放弃并切换");
  await fill("textarea", "其他角色的草稿");
  assert.equal(label(), "保存配置");
  assert.doesNotMatch(container.textContent ?? "", /保存失败/);
});
