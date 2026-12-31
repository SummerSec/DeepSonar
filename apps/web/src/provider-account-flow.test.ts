import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CredentialConfigEditor,
  MASKED_SECRET_PLACEHOLDER,
  effectiveEditorSecret,
  parseContextWindowTokens,
  parseCredentialConcurrency,
  redactSecretValues,
  restoreRedactedSecrets,
} from "./CredentialConfigEditor";
import {
  boundCredentialLabel,
  compatibleClisForCredentialView,
  formatModelOptionLabel,
  isMagpieRoutingGroup,
  modelIds,
  providerDisplayLabel,
  resolvedUpstreamModel,
  roleModelLabel,
  sameLast4CredentialCount,
  sortModelsWithGroupsFirst,
} from "./provider-account-helpers";
import type { ProviderCredential } from "./api";
import { credentialConnectionProfile, patchCredentialConnection, resolveCredentialBaseUrl } from "./credential-config-settings";

const flow = readFileSync(new URL("./ProviderAccountFlow.tsx", import.meta.url), "utf8");
const editor = readFileSync(new URL("./CredentialConfigEditor.tsx", import.meta.url), "utf8");
const styles = readFileSync(new URL("./provider-settings.css", import.meta.url), "utf8");

function sampleCred(overrides: Partial<ProviderCredential> = {}): ProviderCredential {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Magpie",
    kind: "llm_provider",
    provider: "gateway",
    project_id: null,
    key_version: 1,
    public_metadata_json: {
      base_url: "http://127.0.0.1:3425",
      gateway_vendor: "magpie",
      gateway_version: "0.9.4",
      model_selection_mode: "all_discovered",
      default_model: "group/daily-coding",
    },
    model_catalog_json: ["anthropic/claude-sonnet-4-5", "group/daily-coding", "openai/gpt-5"],
    selectable_models: ["group/daily-coding", "anthropic/claude-sonnet-4-5", "openai/gpt-5"],
    compatible_agent_clis: ["claude-code", "pi", "dsh"],
    agent_cli: null,
    settings_config_json: {},
    fingerprint: "abcd1234",
    last4: "9876",
    status: "active",
    last_used_at: null,
    rotated_at: null,
    created_at: "2026-12-12T00:00:00Z",
    created_by: null,
    health: {
      status: "ok",
      last_tested_at: "2026-12-12T00:00:00Z",
      error_category: null,
      detail: "Magpie 网关 v0.9.4连接正常，已同步 3 个模型",
      model_catalog: ["anthropic/claude-sonnet-4-5", "group/daily-coding", "openai/gpt-5"],
      model_catalog_fetched_at: "2026-12-12T00:00:00Z",
    },
    ...overrides,
  };
}

test("#2163 Pi 编辑沿用原生地址拼写，保留模型覆盖；扁平配置不创建路由", () => {
  const baseURL = "http://127.0.0.1/old";
  const baseUrl = "http://127.0.0.1/new";
  const headers = { "x-route": "new" };
  const models = [{ id: "local", headers: { "x-model": "keep" } }];
  const profile = { baseURL, models, headers: { "x-route": "old" } };
  const updated = { baseURL: baseUrl, models, headers };
  const settings = { providers: { local: profile }, headers: { "x-route": "ignored" } };
  assert.deepEqual(credentialConnectionProfile(settings, "pi")?.profile, profile);
  assert.deepEqual(patchCredentialConnection({ settings, cli: "pi", baseUrl, headers }), { providers: { local: updated } });
  assert.equal(resolveCredentialBaseUrl({ settings_config_json: profile }), baseURL);
  assert.deepEqual(patchCredentialConnection({ settings: profile, cli: "pi", baseUrl, headers }), updated);
  assert.equal(patchCredentialConnection({ settings: { models }, cli: "pi", baseUrl }), undefined);
  assert.throws(() => patchCredentialConnection({ settings, cli: "pi", baseUrl: "" }), /填写 Base URL/);
});

for (const cli of ["pi", "dsh", null, undefined] as const) {
  test(`#2163 ${String(cli)} 不把无效路由或非扁平配置当作简单表单写入`, () => {
    for (const settings of [
      { providers: { first: {}, second: {} } },
      { config: "llm-pi-ai: {providers: {local: {}}}\nagent-default-model: {provider: missing}" },
      { config: "llm-pi-ai: {providers: {local: &profile {}}}\nagent-default-model: *profile" },
      { config: "llm-pi-ai: [" }, { config: "model = 'local'" }, { config: {} }, { config: null },
      { env: { OPENAI_BASE_URL: "http://127.0.0.1/local" } }, { options: {} },
    ]) {
      assert.equal(credentialConnectionProfile(settings, cli), null);
      assert.throws(() => patchCredentialConnection({ settings, cli, headers: { "x-route": "new" } }), /原生配置/);
    }
  });
}

test("#2163 Pi 与共享凭据保留扁平配置和合法的单路由配置", () => {
  const profile = { api: "openai-completions", models: [{ id: "local" }] };
  const headers = { "x-route": "new" };
  for (const cli of ["pi", null] as const) {
    assert.deepEqual(patchCredentialConnection({ settings: profile, cli, headers }), { ...profile, headers });
    const config = { "llm-pi-ai": { providers: { local: profile } } };
    assert.deepEqual(credentialConnectionProfile({ config }, cli)?.profile, profile);
  }
});

test("#1554 Magpie routing groups sort first and display routing-group labels", () => {
  assert.equal(isMagpieRoutingGroup("group/daily-coding"), true);
  assert.equal(isMagpieRoutingGroup("anthropic/claude-sonnet-4-5"), false);
  assert.equal(formatModelOptionLabel("group/daily-coding"), "group/daily-coding（路由组）");
  assert.equal(formatModelOptionLabel("openai/gpt-5"), "openai/gpt-5");
  assert.deepEqual(
    sortModelsWithGroupsFirst(["openai/gpt-5", "group/fast", "anthropic/claude-sonnet-4-5", "group/daily-coding"]),
    ["group/daily-coding", "group/fast", "anthropic/claude-sonnet-4-5", "openai/gpt-5"],
  );
  assert.deepEqual(
    modelIds(sampleCred()),
    ["group/daily-coding", "anthropic/claude-sonnet-4-5", "openai/gpt-5"],
  );
  assert.equal(providerDisplayLabel(sampleCred()), "Magpie 网关 v0.9.4");
  assert.deepEqual(compatibleClisForCredentialView(sampleCred()), ["pi", "dsh"]);
});

test("#1554 CredentialConfigEditor renders Magpie-first gateway UX with routing group picker and collapsible advanced section", () => {
  const html = renderToStaticMarkup(createElement(CredentialConfigEditor, {
    mode: "create",
    name: "Magpie",
    onNameChange: () => {},
    provider: "gateway",
    onProviderChange: () => {},
    projectId: "",
    onProjectIdChange: () => {},
    projects: [],
    actorProjectId: null,
    secret: "magpie-deepsonar",
    onSecretChange: () => {},
    baseUrl: "http://127.0.0.1:3425",
    onBaseUrlChange: () => {},
    defaultModel: "group/daily-coding",
    onDefaultModelChange: () => {},
    modelSelectionMode: "all_discovered",
    onModelSelectionModeChange: () => {},
    enabledModels: ["group/daily-coding"],
    onEnabledModelsChange: () => {},
    discoveredModels: ["group/daily-coding", "group/reasoning", "anthropic/claude-sonnet-4-5"],
    probeStatus: { ok: true, vendor: "magpie", version: "0.9.4", message: "已拉取 3 个模型" },
    onProbe: () => {},
    maxConcurrent: "",
    onMaxConcurrentChange: () => {},
    modelConcurrency: [],
    onModelConcurrencyChange: () => {},
    wireProtocol: "",
    onWireProtocolChange: () => {},
    contextWindowTokens: "",
    onContextWindowTokensChange: () => {},
    reasoning: "",
    onReasoningChange: () => {},
    customHeadersJson: "",
    onCustomHeadersJsonChange: () => {},
    onSubmit: () => {},
  }));

  assert.match(html, /统一网关/);
  assert.match(html, /Magpie 推荐/);
  assert.match(html, /Anthropic 直连/);
  assert.match(html, /OpenAI 兼容/);
  assert.match(html, /连接并拉取模型/);
  assert.match(html, /默认模型 \/ 路由组 ID/);
  assert.match(html, /group\/daily-coding/);
  assert.match(html, /快速选择 Magpie 路由组/);
  assert.match(html, /全部同步模型/);
  assert.match(html, /仅启用已选模型/);
  assert.match(html, /高级设置（并发配额、协议与请求头）/);
  assert.doesNotMatch(html, /CcSwitch|ANTHROPIC_DEFAULT_FABLE_MODEL|全部 14 个模型键/);
});

test("#1554 ProviderAccountFlow creates CLI-agnostic credentials and removes legacy CC Switch UI", () => {
  assert.match(flow, /agent_cli: null/);
  assert.match(flow, /credentialModelsPreview/);
  assert.match(flow, /testCredential/);
  assert.match(flow, /credentialImpact/);
  assert.match(flow, /ProjectCredentialRepairLinks/);
  assert.doesNotMatch(flow, /CcSwitch/);
  assert.doesNotMatch(editor, /CcSwitch/);
  assert.match(styles, /var\(--panel-raised\)/);
  assert.match(styles, /var\(--line\)/);
  assert.match(styles, /var\(--accent\)/);
});

test("secret & concurrency helpers preserve validation and redaction boundaries", () => {
  assert.equal(effectiveEditorSecret(""), "");
  assert.equal(effectiveEditorSecret(MASKED_SECRET_PLACEHOLDER), "");
  assert.equal(effectiveEditorSecret("gw-key-123"), "gw-key-123");
  assert.equal(parseCredentialConcurrency(""), null);
  assert.equal(parseCredentialConcurrency("4"), 4);
  assert.throws(() => parseCredentialConcurrency("-1"));
  assert.equal(parseContextWindowTokens(""), null);
  assert.equal(parseContextWindowTokens("200000"), 200000);

  const redacted = redactSecretValues({ api_key: "sk-live", base_url: "http://127.0.0.1:3425" }) as Record<string, unknown>;
  assert.equal(redacted.api_key, MASKED_SECRET_PLACEHOLDER);
  assert.equal(redacted.base_url, "http://127.0.0.1:3425");
  const restored = restoreRedactedSecrets({ api_key: "sk-live", base_url: "http://127.0.0.1:3425" }, redacted) as Record<string, unknown>;
  assert.equal(restored.api_key, "sk-live");
});

test("legacy helper projections remain consistent", () => {
  assert.equal(sameLast4CredentialCount(sampleCred(), [sampleCred(), sampleCred({ id: "2" })]), 2);
  assert.equal(resolvedUpstreamModel("claude-code", "sonnet", { env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5" } }), "claude-sonnet-4-5");
  assert.match(boundCredentialLabel({
    credential_id: "12345678-0000-4000-8000-000000000001",
    credential_name: "Magpie",
    credential_project_id: null,
    credential_project_name: null,
  }, null), /Magpie · 全局/);
  assert.match(roleModelLabel({ agent_cli: "pi", model: "group/daily-coding" }, null), /group\/daily-coding/);
});

test("#914 deletion reference navigation links only the visible projects and both reference fields", async () => {
  const { ProjectCredentialRepairLinks } = await import("./components/ProjectCredentialRepairLinks");
  const html = renderToStaticMarkup(createElement(ProjectCredentialRepairLinks, { references: {
    count: 1, items: [{ project_id: "project-a", project_name: "Visible project", enabled: true, default: true }],
  } }));
  assert.match(html, /href="\/projects\/project-a\/settings\?tab=roles"/);
  assert.match(html, /Visible project/);
  assert.match(html, /启用账号、默认账号/);
  assert.equal(renderToStaticMarkup(createElement(ProjectCredentialRepairLinks, { references: { count: 0, items: [] } })), "");
});

test("Magpie allowlist defaults to empty selection and supports searchable multi-select bulk actions", async () => {
  const { normalizeProviderBaseUrl } = await import("./provider-account-helpers");
  const { invertVisibleValues, selectAllVisibleValues } = await import("./searchable-select-model");
  assert.equal(normalizeProviderBaseUrl("http://192.168.3.99:18081/"), "http://192.168.3.99:18081");
  assert.equal(normalizeProviderBaseUrl("192.168.3.99:18081///"), "http://192.168.3.99:18081");
  assert.equal(isMagpieRoutingGroup("auto/claude-opus-4-7"), true);

  const opts = [{ value: "group/g1", label: "g1" }, { value: "m1", label: "m1" }, { value: "m2", label: "m2", disabled: true }];
  assert.deepEqual(selectAllVisibleValues(["existing"], opts), ["existing", "group/g1", "m1"]);
  assert.deepEqual(invertVisibleValues(["group/g1"], opts), ["m1"]);

  const allowlistHtml = renderToStaticMarkup(createElement(CredentialConfigEditor, {
    mode: "create",
    name: "Magpie",
    onNameChange: () => {},
    provider: "gateway",
    onProviderChange: () => {},
    projectId: "",
    onProjectIdChange: () => {},
    projects: [],
    actorProjectId: null,
    secret: "magpie-key",
    onSecretChange: () => {},
    baseUrl: "http://192.168.3.99:18081",
    onBaseUrlChange: () => {},
    defaultModel: "group/group-2",
    onDefaultModelChange: () => {},
    modelSelectionMode: "allowlist",
    onModelSelectionModeChange: () => {},
    enabledModels: [],
    onEnabledModelsChange: () => {},
    discoveredModels: ["group/group-2", "auto/claude-opus-4-7", "openai/gpt-5"],
    probeStatus: { ok: true, vendor: "magpie", version: "0.1.6343", message: "已拉取 3 个模型" },
    onProbe: () => {},
    maxConcurrent: "",
    onMaxConcurrentChange: () => {},
    modelConcurrency: [],
    onModelConcurrencyChange: () => {},
    wireProtocol: "",
    onWireProtocolChange: () => {},
    contextWindowTokens: "",
    onContextWindowTokensChange: () => {},
    reasoning: "",
    onReasoningChange: () => {},
    customHeadersJson: "",
    onCustomHeadersJsonChange: () => {},
    onSubmit: () => {},
  }));
  assert.match(allowlistHtml, /搜索并多选路由组或模型/);
  assert.match(allowlistHtml, /全选（3）/);
  assert.match(allowlistHtml, /仅选路由组（2）/);
  assert.match(allowlistHtml, /反选/);
  assert.match(allowlistHtml, /全不选/);
  assert.doesNotMatch(flow, /enabledModels: prev\.enabledModels\.length > 0 \? prev\.enabledModels : sorted/);
});

test("historical claude-code web read-only matrix: session viewer parses legacy archive, retired label stays explicit, credential stays non-runnable", async () => {
  const { parseAgentSession } = await import("./session-viewer/parseAgentSession.js");
  const { CLI_LABEL } = await import("./provider-account-helpers.js");

  const legacyJsonl = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-10-01T10:00:00.000Z",
      message: { role: "user", content: "Inspect legacy audit target" },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-10-01T10:00:05.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "Legacy Claude Code analysis completed." }],
        usage: { input_tokens: 120, output_tokens: 45 },
      },
    }),
  ].join("\n");

  const parsed = parseAgentSession(legacyJsonl, { cli: "claude-code" });
  assert.equal(parsed.format, "claude-code");
  assert.ok(parsed.items.length >= 2);
  assert.ok(parsed.items.some((item) => (item.body ?? "").includes("Legacy Claude Code analysis completed.")));

  assert.equal(CLI_LABEL["claude-code"], "Claude Code（已停用）");
  const legacyCred = sampleCred({ provider: "anthropic", agent_cli: "claude-code" });
  assert.deepEqual(compatibleClisForCredentialView(legacyCred), []);
});
