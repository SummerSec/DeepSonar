import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { parse, stringify } from "yaml";
import { act, createElement as h, Fragment, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { api, type CredentialImpact, type EffectiveRules, type GlobalSettings, type ProviderCredential, type PublicUser } from "./api";
import { AuthProvider } from "./auth";
import { PROVIDER_CATALOG, PROVIDER_ENV_MAP } from "../../scheduler/src/credentials.js";
import { SettingsPanel } from "./SettingsPanel";
import { TransferPanel } from "./TransferPanel";
import { UsersPanel } from "./UsersPanel";
import { ProviderAccountFlow } from "./ProviderAccountFlow";
import { CredentialsPanel } from "./CredentialsPanel";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { clearToasts, ToastHost } from "./toast";

async function fixture() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const original = { authStatus: api.authStatus, globalSettings: api.globalSettings,
    patchGlobalSettings: api.patchGlobalSettings, listPlatformExports: api.listPlatformExports,
    createPlatformExport: api.createPlatformExport, listUsers: api.listUsers,
    updateUser: api.updateUser, resetUserPassword: api.resetUserPassword,
    agentRoles: api.agentRoles, globalRoleConfigs: api.globalRoleConfigs,
    skillSources: api.skillSources, deleteRole: api.deleteRole,
    authMe: api.authMe, credentialProviders: api.credentialProviders,
    credentials: api.credentials, projects: api.projects, updateCredential: api.updateCredential,
    testCredential: api.testCredential, credentialImpact: api.credentialImpact,
    deleteCredential: api.deleteCredential };
  api.authStatus = async () => ({ auth_required: false, has_users: false, bootstrap_available: false,
    default_admin_credentials_active: false, session_ttl_days: 1 });
  api.listPlatformExports = async () => [];
  api.globalRoleConfigs = async () => [];
  api.skillSources = async () => [];
  api.authMe = async () => ({ auth_required: false, authenticated: true, user: null,
    actor: { type: "internal", name: "fixture", role: null, scopes: ["admin"] } });
  api.credentialProviders = async () => [];
  const settings: GlobalSettings = {
    rules: {}, effective_rules: { allowEgress: true, hubEnabled: true,
      maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: null,
      maxConcurrentByAgentCli: {}, maxConcurrentByProvider: {} } as EffectiveRules,
    finding_protocol: null,
    effective_finding_protocol: { mode: "fixed", default_profile: "security", allowed_profiles: ["security"],
      scoring: { default_standard: "CVSS", default_version: "3.1", accepted_versions: ["3.1"], require_scoring_for_profiles: [] },
      display_name: "Security", source: "global" },
    active_by_agent_cli: {}, active_by_provider: {},
  };
  api.globalSettings = async () => settings;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (node: ReactNode) => act(async () => { root.render(h(Fragment, null, node, h(ToastHost))); });
  const button = (label: string) => {
    const found = Array.from(container.querySelectorAll("button")).find(element => element.textContent?.trim() === label);
    assert.ok(found, `button ${label} exists`);
    return found;
  };
  const click = (element: HTMLElement) => act(async () => { element.click(); });
  const alerts = () => container.querySelectorAll<HTMLElement>('.app-feedback[role="alert"]');
  const toasts = () => dom.window.document.querySelectorAll<HTMLElement>(".app-toast");
  const advance = (ms: number) => act(async () => { mock.timers.tick(ms); });
  const close = async () => {
    await act(async () => root.unmount());
    clearToasts();
    mock.timers.reset();
    Object.assign(api, original);
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const fill = (label: string, value: string) => act(async () => {
    const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`);
    assert.ok(field, label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const select = async (label: string, text: string) => {
    const trigger = container.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`);
    assert.ok(trigger, label);
    await click(trigger);
    const option = Array.from(dom.window.document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find(item => item.textContent?.includes(text));
    assert.ok(option, text);
    await click(option);
  };
  return { dom, container, settings, render, button, click, fill, select, alerts, toasts, advance, close };
}

test("platform export rejects an English API reason as a persistent error and supports dismiss and recovery", async () => {
  const f = await fixture();
  const reason = "Permission denied by export policy. ".repeat(12).trim();
  let rejectExport = true;
  api.createPlatformExport = async () => {
    if (rejectExport) throw new Error(reason);
    return { id: "fixture-export", project_id: "", preset: "platform_full", modules_json: [],
      status: "pending", created_at: "2026-11-21T00:00:00Z" };
  };
  try {
    await f.render(h(TransferPanel, { projectId: null, scope: "platform" }));
    await f.click(f.button("导出平台配置"));
    assert.equal(f.alerts().length, 1);
    assert.ok(f.alerts()[0].classList.contains("is-error"));
    assert.ok(f.alerts()[0].textContent?.includes(reason), "the complete long reason is readable");
    assert.equal(f.toasts().length, 1, "one operation creates one toast");
    assert.ok(f.toasts()[0].classList.contains("is-error"));
    await f.advance(60000);
    assert.ok(f.alerts()[0].textContent?.includes(reason), "errors survive the former local timeout");
    assert.equal(f.toasts().length, 1);
    await f.click(f.alerts()[0].querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!);
    assert.equal(f.alerts().length, 0);
    assert.equal(f.toasts().length, 0, "closing inline feedback also clears its toast");

    await f.click(f.button("导出平台配置"));
    assert.equal(f.alerts().length, 1);
    rejectExport = false;
    await f.click(f.button("导出平台配置"));
    assert.equal(f.alerts().length, 0);
    assert.doesNotMatch(f.dom.window.document.body.textContent!, /Permission denied/);
    assert.match(f.container.querySelector('.app-feedback[role="status"]')!.textContent!, /导出已开始/);
    assert.equal(f.toasts().length, 1, "success replaces the owned failure toast");
    await f.advance(3201);
    assert.equal(f.container.querySelectorAll(".app-feedback").length, 0);
    assert.equal(f.toasts().length, 0);
  } finally { await f.close(); }
});

test("#2076 协议并发覆盖全部模型协议，统一网关可查看占用、设限和取消限制", async () => {
  const f = await fixture();
  const writes: unknown[] = [];
  const limits = { anthropic: 3, openai: 0 };
  f.settings.effective_rules.maxConcurrentByProvider = { ...limits, gateway: 5 };
  f.settings.active_by_provider = { gateway: 2, anthropic: 1 };
  api.patchGlobalSettings = async ({ rules }) => {
    const patch = rules?.maxConcurrentByProvider;
    writes.push(patch);
    const updated = { ...f.settings.effective_rules.maxConcurrentByProvider };
    if (patch && typeof patch === "object" && "gateway" in patch) {
      if (patch.gateway === null) delete updated.gateway;
      else if (typeof patch.gateway === "number") updated.gateway = patch.gateway;
    }
    return { ...f.settings, effective_rules: { ...f.settings.effective_rules, maxConcurrentByProvider: updated },
      active_by_provider: { gateway: 4 } };
  };
  try {
    await f.render(h(MemoryRouter, null, h(AuthProvider, null,
      h(SettingsPanel, { projectId: null, globalSection: "platform", variant: "page" }))));
    const section = Array.from(f.container.querySelectorAll("section")).find(item =>
      item.querySelector("h3")?.textContent?.includes("Provider 协议全局并发"));
    assert.ok(section);
    const providers = PROVIDER_CATALOG.filter(item => item.kind === "llm_provider").map(item => item.provider).sort();
    const nonLlm = new Set<string>(PROVIDER_CATALOG.filter(item => item.kind !== "llm_provider").map(item => item.provider));
    assert.deepEqual(providers, Object.keys(PROVIDER_ENV_MAP).filter(key => !nonLlm.has(key)).sort());
    assert.deepEqual(Array.from(section.querySelectorAll("input"), input => input.name).sort(), providers);
    const gateway = section.querySelector<HTMLInputElement>('input[name="gateway"]');
    assert.ok(gateway);
    assert.equal(gateway.labels?.[0].textContent, "统一网关");
    assert.equal(gateway.value, "5");
    assert.match(gateway.closest(".ds-field")!.textContent!, /运行 2/);
    for (const value of ["-1", "1.5", "1001"]) {
      await f.fill("统一网关并发上限", value);
      assert.ok(f.button("保存规则").disabled);
      assert.equal(gateway.getAttribute("aria-invalid"), "true");
    }
    await f.fill("统一网关并发上限", "8");
    const save = f.button("保存规则");
    await act(async () => { save.click(); save.click(); });
    assert.deepEqual(writes, [{ gateway: 8 }]);
    assert.equal(gateway.value, "8");
    assert.match(gateway.closest(".ds-field")!.textContent!, /运行 4/);
    await f.fill("统一网关并发上限", "");
    await f.click(f.button("保存规则"));
    assert.deepEqual(writes, [{ gateway: 8 }, { gateway: null }]);
    assert.equal(gateway.value, "");
    assert.equal(gateway.placeholder, "不限");
    assert.equal(section.querySelector<HTMLInputElement>('input[name="openai"]')?.value, "0");
    assert.equal(section.querySelector<HTMLInputElement>('input[name="anthropic"]')?.value, "3");
  } finally { await f.close(); }
});

test("SettingsPanel saves through its real API and keeps failures outside the scroll and tab strips until recovery", async () => {
  const f = await fixture();
  let rejectSave = true;
  let calls = 0;
  api.patchGlobalSettings = async () => {
    calls += 1;
    if (rejectSave) throw new Error("database write denied");
    return f.settings;
  };
  try {
    await f.render(h(MemoryRouter, null, h(AuthProvider, null,
      h(SettingsPanel, { projectId: null, globalSection: "platform", variant: "page" }))));
    await f.click(f.button("保存规则"));
    assert.equal(calls, 1);
    assert.equal(f.alerts().length, 1);
    const failure = f.alerts()[0];
    assert.match(failure.textContent!, /保存失败.*database write denied/);
    assert.equal(failure.closest(".settings-content"), null, "feedback stays outside the scrolling settings body");
    assert.equal(failure.closest(".settings-tabs"), null, "feedback is not clipped by horizontal tabs");
    await f.advance(60000);
    assert.match(f.alerts()[0].textContent!, /database write denied/);
    rejectSave = false;
    await f.click(f.button("保存失败"));
    assert.equal(calls, 2);
    assert.equal(f.alerts().length, 0);
    assert.doesNotMatch(f.dom.window.document.body.textContent!, /database write denied/);
    assert.match(f.container.querySelector('.app-feedback[role="status"]')!.textContent!, /规则已保存/);
    await f.advance(3201);
    assert.equal(f.container.querySelectorAll(".app-feedback").length, 0);
    assert.equal(f.toasts().length, 0);
  } finally { await f.close(); }
});

test("SettingsPanel surfaces platform loading failures in the viewport and clears them after a successful retry", async () => {
  const f = await fixture();
  let rejectLoad = true;
  api.globalSettings = async () => {
    if (rejectLoad) throw new Error("service unavailable");
    return f.settings;
  };
  try {
    await f.render(h(MemoryRouter, null, h(AuthProvider, null,
      h(SettingsPanel, { projectId: null, globalSection: "platform", variant: "page" }))));
    assert.match(f.alerts()[0].textContent!, /平台调度设置加载失败.*service unavailable/);
    assert.equal(f.alerts()[0].closest(".settings-content"), null);
    await f.advance(60000);
    assert.equal(f.alerts().length, 1);
    rejectLoad = false;
    await f.click(f.button("重试"));
    assert.equal(f.alerts().length, 0);
    assert.equal(f.toasts().length, 0);
    assert.ok(f.button("保存规则"));
  } finally { await f.close(); }
});

test("user status and password failures share dismissible feedback and successful operations replace the old error", async () => {
  const f = await fixture();
  const user: PublicUser = { id: "fixture-user", username: "fixture", display_name: "Fixture", role: "operator",
    status: "active", created_at: "2026-11-21T00:00:00Z", last_login_at: null };
  let rejectUpdate = true;
  api.listUsers = async () => [user];
  api.updateUser = async (_id, body) => {
    if (rejectUpdate) throw new Error("access denied");
    Object.assign(user, body);
    return user;
  };
  api.resetUserPassword = async () => { throw new Error("password policy rejected"); };
  f.dom.window.prompt = () => "fixture-password";
  try {
    await f.render(h(UsersPanel));
    await f.click(f.button("禁用"));
    assert.match(f.alerts()[0].textContent!, /access denied/);
    await f.click(f.button("重置密码"));
    assert.match(f.alerts()[0].textContent!, /password policy rejected/);
    assert.equal(f.toasts().length, 1);
    rejectUpdate = false;
    await f.click(f.button("禁用"));
    assert.equal(f.alerts().length, 0);
    assert.doesNotMatch(f.dom.window.document.body.textContent!, /password policy rejected|access denied/);
    assert.match(f.container.querySelector('.app-feedback[role="status"]')!.textContent!, /用户已禁用/);
    assert.ok(f.button("启用"));
  } finally { await f.close(); }
});

test("a rejected role deletion retains the form and cannot turn into a success notice", async () => {
  const f = await fixture();
  api.agentRoles = async () => [{ id: "fixture-role", name: "fixture-role", title: "Fixture role", description: "",
    builtin: false, kind: "role", ui_color: null }];
  api.deleteRole = async () => { throw new Error("role is in use"); };
  try {
    await f.render(h(MemoryRouter, null, h(AuthProvider, null,
      h(SettingsPanel, { projectId: null, globalSection: "agents", variant: "page" }))));
    const edit = f.container.querySelector<HTMLButtonElement>('button[title="编辑角色职责"]');
    assert.ok(edit);
    await f.click(edit);
    await f.click(f.button("删除角色"));
    assert.ok(f.alerts().length >= 1);
    assert.match(f.alerts()[0].textContent!, /role is in use/);
    assert.equal(f.container.querySelectorAll('.app-feedback[role="status"]').length, 0);
    assert.ok(f.button("删除角色"), "the rejected deletion leaves the editable role intact");
    assert.equal(f.toasts().length, 1);
    assert.ok(f.toasts()[0].classList.contains("is-error"));
  } finally { await f.close(); }
});

function providerCredential(id = "fixture-provider"): ProviderCredential {
  return { id, name: `${id} account`, kind: "llm_provider", provider: "anthropic", project_id: null,
    key_version: 1, public_metadata_json: {}, agent_cli: "claude-code", scope: "global",
    fingerprint: "fixture-fingerprint", last4: "1234", status: "active", last_used_at: null,
    rotated_at: null, created_at: "2026-11-21T00:00:00Z", created_by: null };
}

const scopeProject = { id: "project-a", name: "项目甲", description: "", status: "active" } as const;

test("#2059 全局管理员切换凭据作用域，列表显示重新读取的结果，拒绝时保留编辑并显示服务端原因", async (t) => {
  const f = await fixture();
  t.after(f.close);
  let saved = providerCredential();
  api.credentials = async () => [saved];
  api.projects = async () => [scopeProject];
  api.testCredential = async () => ({ ok: true, detail: "正常" });
  const patches: unknown[] = [];
  const reason = "仍有其他项目的任务使用此凭据。";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, `/api/credentials/${saved.id}`);
    assert.equal(init.method, "PATCH");
    const patch = JSON.parse(String(init.body));
    assert.deepEqual(patch, { name: saved.name, project_id: patch.project_id });
    patches.push(patch.project_id);
    if (patches.length === 3) return Response.json({ error: reason }, { status: 400 });
    saved = { ...saved, project_id: patch.project_id, scope: patch.project_id ? "project" : "global" };
    return Response.json(saved);
  });
  await f.render(h(ConfirmDialogProvider, null, h(CredentialsPanel)));
  for (const projectId of [scopeProject.id, null, scopeProject.id]) {
    await f.click(f.button("编辑"));
    await f.select("凭据作用域", projectId ? "仅项目：项目甲" : "全局（全部项目可用）");
    await f.click(f.button("保存修改"));
    assert.equal(patches.at(-1), projectId);
    assert.equal(f.container.querySelector(".provider-row-title-line")?.textContent?.includes("项目 项目甲"), patches.length === 1);
  }
  assert.deepEqual(patches, [scopeProject.id, null, scopeProject.id]);
  assert.equal(f.alerts()[0]?.querySelector(".app-feedback-content span")?.textContent, reason);
  assert.doesNotMatch(f.container.textContent ?? "", /修改已保存/);
  t.mock.method(api, "rotateCredential", async () => { throw new Error("暂时无法更新"); });
  await f.fill("Provider API Key", "draft-key");
  await f.click(f.button("保存修改"));
  assert.match(f.alerts()[0]?.textContent ?? "", /配置已保存，但密钥更新失败：暂时无法更新/);
  assert.match(f.container.querySelector(".provider-row-title-line")?.textContent ?? "", /项目 项目甲/);
  assert.ok(f.button("保存修改"));
});

const nativeUrl = "http://127.0.0.1/v1";
const editedUrl = "http://127.0.0.1/other";
function nativeConnection(cli: "pi" | "dsh", multiple = false) {
  const profile = { api: "anthropic-messages", models: [{ id: "local" }], headers: { "x-route": "old" },
    ...(cli === "pi" ? { baseUrl: nativeUrl } : { baseURL: nativeUrl }) };
  const providers = { local: profile, ...(multiple ? { second: { ...profile, headers: { "x-route": "other" } } } : {}) };
  const document = { "llm-pi-ai": { providers }, "agent-default-model": { provider: "local", model: "local" } };
  return cli === "pi" ? { providers } : { config: stringify(document, { aliasDuplicateObjects: false }) };
}

for (const cli of ["pi", "dsh"] as const) {
  test(`#2059 #2163 项目管理员编辑 ${cli} 时锁定本项目，改名和并发保留原生配置，按路由编辑请求头和地址`, async (t) => {
    const f = await fixture();
    t.after(f.close);
    const native = nativeConnection(cli);
    const credential: ProviderCredential = { ...providerCredential(), project_id: scopeProject.id, scope: "project",
      agent_cli: cli, settings_config_json: native };
    api.authMe = async () => ({ auth_required: true, authenticated: true, user: null,
      actor: { type: "token", name: "项目管理员", role: null, scopes: ["agents:write"], project_id: scopeProject.id } });
    api.testCredential = async () => ({ ok: true, detail: "正常" });
    const patches: Parameters<typeof api.updateCredential>[1][] = [];
    api.updateCredential = async (_, patch) => { patches.push(patch); return credential; };
    await f.render(h(ConfirmDialogProvider, null, h(ProviderAccountFlow, {
      credentials: [credential], projects: [scopeProject], onChanged: () => {},
    })));
    await f.click(f.button("编辑"));
    assert.equal(f.container.querySelector('[aria-label="凭据作用域"]'), null);
    await f.fill("账号名称", "已改名");
    await f.fill("并发上限", "3");
    await f.click(f.button("保存修改"));
    assert.deepEqual(patches[0], { name: "已改名", project_id: scopeProject.id, metadata: { max_concurrent: 3 } });
    for (const [headers, address] of [[{ "x-route": "new: #value" }, nativeUrl], [null, nativeUrl],
      [undefined, editedUrl], [{ "x-route": "true" }, editedUrl]] as const) {
      await f.click(f.button("编辑"));
      const field = f.container.querySelector<HTMLTextAreaElement>('[aria-label="自定义请求头 JSON"]');
      assert.deepEqual(JSON.parse(field?.value || "{}"), { "x-route": "old" });
      assert.equal(f.container.querySelector<HTMLInputElement>('[aria-label="Provider Base URL"]')?.value, nativeUrl);
      if (headers !== undefined) await f.fill("自定义请求头 JSON", headers ? JSON.stringify(headers) : "");
      if (address !== nativeUrl) await f.fill("Provider Base URL", `${address}/`);
      await f.click(f.button("保存修改"));
      const patch = patches.at(-1);
      const settings = patch?.settings_config;
      assert.ok(settings);
      assert.equal(Object.hasOwn(settings, "headers"), false);
      assert.deepEqual(patch.metadata, address === nativeUrl ? undefined : { base_url: address });
      const profile = { api: "anthropic-messages", models: [{ id: "local" }],
        ...(headers === null ? {} : { headers: headers ?? { "x-route": "old" } }) };
      if (cli === "pi") assert.deepEqual(settings, { providers: { local: { ...profile, baseUrl: address } } });
      else assert.deepEqual(parse(String(settings.config)), {
        "llm-pi-ai": { providers: { local: { ...profile, baseURL: address } } },
        "agent-default-model": { provider: "local", model: "local" },
      });
      assert.deepEqual(credential.settings_config_json, nativeConnection(cli));
    }
  });

  test(`#2163 ${cli} 多路由禁用简单表单的地址、请求头和预览，仍可改名`, async (t) => {
    const f = await fixture();
    t.after(f.close);
    const credential = { ...providerCredential(), agent_cli: cli, settings_config_json: nativeConnection(cli, true) };
    const patches: unknown[] = [];
    api.updateCredential = async (_, patch) => { patches.push(patch); return credential; };
    api.testCredential = async () => ({ ok: true, detail: "正常" });
    await f.render(h(ConfirmDialogProvider, null, h(ProviderAccountFlow, {
      credentials: [credential], projects: [], onChanged: () => {},
    })));
    await f.click(f.button("编辑"));
    const gateway = f.button("统一网关Magpie 推荐");
    assert.ok(gateway.disabled);
    assert.match(f.container.textContent ?? "", /原生配置.*地址.*统一网关/);
    await f.click(gateway);
    assert.equal(gateway.getAttribute("aria-pressed"), "false");
    assert.equal(f.button("保存修改").disabled, false);
    assert.equal(f.button("OpenAI 兼容").disabled, false);
    for (const label of ["Provider Base URL", "自定义请求头 JSON"]) {
      const field = f.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`);
      assert.ok(field?.disabled);
      assert.equal(field.value, "");
    }
    await f.fill("Provider API Key", "draft-key");
    assert.ok(f.button("连接并拉取模型").disabled);
    await f.fill("Provider API Key", "");
    await f.fill("账号名称", "新名称");
    await f.click(f.button("保存修改"));
    assert.deepEqual(patches, [{ name: "新名称", project_id: null }]);
  });
}

test("#2163 多路由已有明确地址时仍可切换到统一网关", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const credential: ProviderCredential = { ...providerCredential(), agent_cli: "pi", public_metadata_json: { base_url: nativeUrl },
    settings_config_json: nativeConnection("pi", true) };
  await f.render(h(ConfirmDialogProvider, null, h(ProviderAccountFlow, {
    credentials: [credential], projects: [], onChanged: () => {},
  })));
  await f.click(f.button("编辑"));
  const gateway = f.button("统一网关Magpie 推荐");
  assert.equal(gateway.disabled, false);
  await f.click(gateway);
  assert.equal(gateway.getAttribute("aria-pressed"), "true");
  assert.equal(f.button("保存修改").disabled, false);
});

test("#2059 编辑预览不使用已存密钥，重填后只发送当前草稿，改动后清除旧结果", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push([url, init.body && JSON.parse(String(init.body))]);
    return Response.json({ state: "verified", models: ["new-model"], fetched_at: null });
  });
  let refreshes = 0;
  const credential = { ...providerCredential(), public_metadata_json: { base_url: "http://127.0.0.1:3424/v1" },
    settings_config_json: { baseUrl: "http://127.0.0.1:3423/v1" } };
  await f.render(h(ConfirmDialogProvider, null, h(ProviderAccountFlow, {
    credentials: [credential], projects: [], onChanged: () => { refreshes++; },
  })));
  await f.click(f.button("编辑"));
  assert.equal(f.container.querySelector<HTMLInputElement>('[aria-label="Provider Base URL"]')?.value, credential.public_metadata_json.base_url);
  await f.click(f.button("OpenAI 兼容"));
  await f.fill("Provider Base URL", "http://127.0.0.1:3425/v1/");
  await f.select("OpenAI 协议偏好", "Chat Completions（/v1/chat/completions）");
  await f.fill("自定义请求头 JSON", '{"x-route":"new"}');
  await f.click(f.button("连接并拉取模型"));
  assert.deepEqual(requests, []);
  assert.match(f.container.textContent ?? "", /重新填写密钥/);
  await f.fill("Provider API Key", "draft-key");
  await f.click(f.button("连接并拉取模型"));
  assert.deepEqual(requests, [["/api/credentials/models/preview", {
    provider: "openai", secret: "draft-key", base_url: "http://127.0.0.1:3425/v1",
    metadata: { wire_protocol: "openai-completions" }, settings_config: { headers: { "x-route": "new" } },
  }]]);
  assert.match(f.container.querySelector(".provider-probe-banner")?.textContent ?? "", /已连接/);
  await f.fill("Provider Base URL", "http://127.0.0.1:3426/v1");
  assert.equal(f.container.querySelector(".provider-probe-banner"), null);
  assert.equal(refreshes, 0);
});

for (const throwOnSecond of [false, true]) {
  test(`provider 测试并同步 clears the previous success and failure while a retry is pending (${throwOnSecond ? "throw" : "error response"})`, async () => {
    const f = await fixture();
    type HealthResult = Awaited<ReturnType<typeof api.testCredential>>;
    let resolveRetry!: (result: HealthResult) => void;
    const retry = new Promise<HealthResult>((resolve) => { resolveRetry = resolve; });
    let calls = 0;
    let changed = 0;
    api.testCredential = async () => {
      calls += 1;
      if (calls === 1) return { ok: true, detail: "first connection accepted" };
      if (calls === 2) {
        if (throwOnSecond) throw new Error("connection refused");
        return { ok: false, detail: "connection refused", category: "network" };
      }
      return retry;
    };
    try {
      await f.render(h(ConfirmDialogProvider, null, h(ProviderAccountFlow, {
        credentials: [providerCredential()], projects: [], onChanged: () => { changed += 1; },
      })));
      await f.click(f.button("测试并同步"));
      assert.match(f.container.querySelector('.app-feedback[role="status"]')!.textContent!, /first connection accepted/);
      await f.click(f.button("测试并同步"));
      assert.match(f.alerts()[0].textContent!, /connection refused/);
      assert.doesNotMatch(f.dom.window.document.body.textContent!, /first connection accepted/);
      const changedBeforeRetry = changed;

      await f.click(f.button("测试并同步"));
      assert.equal(calls, 3);
      assert.equal(changed, changedBeforeRetry, "an unfinished retry does not report a new result");
      assert.ok(f.button("同步中…").disabled);
      assert.equal(f.container.querySelectorAll(".app-feedback").length, 0, "pending retry has no previous result");
      assert.equal(f.toasts().length, 0, "pending retry cannot resurrect the old success toast");
      await f.advance(60000);
      assert.equal(f.container.querySelectorAll(".app-feedback").length, 0);
      assert.equal(f.toasts().length, 0);

      await act(async () => { resolveRetry({ ok: true, detail: "retry connection accepted" }); });
      assert.match(f.container.querySelector('.app-feedback[role="status"]')!.textContent!, /retry connection accepted/);
      assert.doesNotMatch(f.dom.window.document.body.textContent!, /first connection accepted|connection refused/);
      assert.equal(f.toasts().length, 1);
      assert.ok(f.toasts()[0].classList.contains("is-ok"));
      assert.equal(changed, changedBeforeRetry + 1);
    } finally { await f.close(); }
  });
}

test("provider project reference repair links clear on dismiss, edit open and the next operation", async () => {
  const f = await fixture();
  const credentials = [providerCredential(), providerCredential("second-provider")];
  const references: CredentialImpact["project_references"] = { count: 1, items: [{
    project_id: "fixture-project", project_name: "Fixture Project", enabled: true, default: true,
  }] };
  api.credentialImpact = async (credentialId) => ({
    credential_id: credentialId, usage_history: { token_generations: 0, ledger_entries: 0 },
    role_configs: { count: 0, items: [] },
    jobs: { pending_unclaimed: { count: 0, items: [] }, active_frozen: { count: 0, items: [] },
      recoverable: { count: 0, items: [] }, terminal_historical: { count: 0, items: [] } },
    scans: { active: { count: 0, items: [] } }, project_references: references,
  });
  let deleted = 0;
  api.deleteCredential = async (id) => {
    deleted += 1;
    return { ok: true, id, unbound_role_config_count: 0, revoked_job_token_count: 0 };
  };
  type HealthResult = Awaited<ReturnType<typeof api.testCredential>>;
  let resolveConnection!: (result: HealthResult) => void;
  api.testCredential = () => new Promise<HealthResult>((resolve) => { resolveConnection = resolve; });
  const repairLinks = () => f.container.querySelectorAll('a[href="/projects/fixture-project/settings?tab=roles"]');
  try {
    await f.render(h(ConfirmDialogProvider, null, h(ProviderAccountFlow, {
      credentials, projects: [], onChanged: () => {},
    })));
    await f.click(f.button("删除"));
    assert.match(f.alerts()[0].textContent!, /可见项目仍引用该凭据/);
    assert.equal(repairLinks().length, 1);
    await f.click(f.alerts()[0].querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!);
    assert.equal(repairLinks().length, 0);
    assert.equal(f.alerts().length, 0);
    assert.equal(f.toasts().length, 0);

    await f.click(f.button("删除"));
    assert.equal(repairLinks().length, 1);
    await f.click(f.button("编辑"));
    assert.equal(repairLinks().length, 0, "opening edit clears previous repair links");

    await f.click(f.button("删除"));
    assert.equal(repairLinks().length, 1);
    await f.click(f.button("测试并同步"));
    assert.equal(repairLinks().length, 0, "a new operation clears obsolete project references before it settles");
    assert.equal(f.alerts().length, 0);
    assert.equal(f.toasts().length, 0);
    await act(async () => { resolveConnection({ ok: true, detail: "connection accepted" }); });
    assert.equal(repairLinks().length, 0);
    assert.match(f.container.querySelector('.app-feedback[role="status"]')!.textContent!, /connection accepted/);
    assert.equal(deleted, 0, "project references continue to block deletion");
  } finally { await f.close(); }
});
