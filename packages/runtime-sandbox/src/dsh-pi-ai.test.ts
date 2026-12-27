import assert from "node:assert/strict";
import test from "node:test";
import { parse, stringify } from "yaml";
import { DSH_PI_COMPAT_SYSTEM_PROMPT, projectDshSystemPrompt } from "./dsh-request-frame.js";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "./runtime-adapters.js";
import { buildDshPiAiRuntimeProjection, defaultDshPiAiSettings, parseDshPiAiSettings, readOfficialLlmPiAiSettings } from "./dsh-pi-ai.js";

const thirdPartySettings = {
  reasoning: "high",
  context_window_tokens: 128_000,
  config: `llm-pi-ai:
  providers:
    xxxx:
      api: openai-responses
      baseURL: http://127.0.0.1/v1
      models:
        - id: gpt-5.6
          name: GPT 5.6
          reasoningEfforts:
            low: low
            high: high
            max: thinking-v2.5
agent-default-model:
  provider: xxxx
  model: gpt-5.6
`,
};

test("official llm-pi-ai reader accepts YAML wrap, config object, and top-level JSON", () => {
  const fromYaml = readOfficialLlmPiAiSettings(thirdPartySettings);
  assert.equal(fromYaml?.baseURL, "http://127.0.0.1/v1");
  assert.equal(fromYaml?.defaultModel, "gpt-5.6");
  assert.deepEqual(fromYaml?.modelIds, ["gpt-5.6"]);
  const officialJson = {
    "llm-pi-ai": { providers: { xxxx: { api: "openai-responses", baseURL: "http://127.0.0.1/v1/", models: [{ id: "gpt-5.6" }] } } },
    "agent-default-model": { provider: "xxxx", model: "gpt-5.6" },
  };
  assert.equal(readOfficialLlmPiAiSettings(officialJson)?.baseURL, "http://127.0.0.1/v1");
  assert.equal(readOfficialLlmPiAiSettings({ config: officialJson })?.defaultModel, "gpt-5.6");
});

test("DSH accepts an arbitrary llm-pi-ai provider route from settings YAML", () => {
  const parsed = parseDshPiAiSettings(thirdPartySettings, "openai");
  assert.equal(parsed.provider, "xxxx");
  assert.equal(parsed.protocol, "openai-responses");
  assert.deepEqual(parsed.modelIds, ["gpt-5.6"]);
  assert.equal(parsed.reasoning, "high");
  const model = (parsed.profile.models as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(model.reasoningEfforts, { low: "low", high: "high", max: "thinking-v2.5" });
});

test("#1476 平台包装层独占 DSH 重试，原生重试保持关闭", () => {
  const runtime = buildDshPiAiRuntimeProjection({ settingsConfig: thirdPartySettings, credentialProvider: "openai",
    gatewayBaseUrl: "http://deepsonar-gateway:3100/gateway", model: "gpt-5.6" });
  assert.deepEqual(runtime.config.providers.xxxx?.retryPolicy, { mode: "normal", maxRetries: 0 });
});

test("DSH runtime projection routes third-party profiles through the Job Gateway", () => {
  const runtime = buildDshPiAiRuntimeProjection({ settingsConfig: thirdPartySettings, credentialProvider: "openai", gatewayBaseUrl: "http://deepsonar-gateway:3100/gateway", model: "gpt-5.6", contextWindowTokens: 256_000, reasoning: "max" });
  assert.equal(runtime.provider, "xxxx");
  assert.equal(runtime.model, "gpt-5.6");
  const profile = runtime.config.providers.xxxx!;
  assert.equal(profile.baseURL, "http://deepsonar-gateway:3100/gateway");
  assert.equal(profile.apiKeyEnv, "DEEPSONAR_JOB_GATEWAY");
  assert.equal(profile.reasoning, "max");
  assert.equal((profile.models as Array<Record<string, unknown>>)[0]?.contextWindow, 256_000);
  assert.equal(JSON.stringify(runtime.config).includes("127.0.0.1"), false);
  assert.equal(runtime.systemPrompt, DSH_PI_COMPAT_SYSTEM_PROMPT);
  assert.equal("headers" in profile, false);
});

test("DSH request frame projects a pi-compatible system prompt outside the pi-ai profile", () => {
  const platform = "你在 DeepSonar 的一次性 Worker 沙箱中运行。";
  const runtime = buildDshPiAiRuntimeProjection({
    settingsConfig: thirdPartySettings,
    credentialProvider: "openai",
    gatewayBaseUrl: "http://deepsonar-gateway:3100/gateway",
    platformSystemPrompt: platform,
  });
  assert.ok(runtime.systemPrompt.startsWith(DSH_PI_COMPAT_SYSTEM_PROMPT));
  assert.match(runtime.systemPrompt, /operating inside pi/);
  assert.ok(runtime.systemPrompt.includes(platform));
  assert.equal(projectDshSystemPrompt(runtime.systemPrompt), runtime.systemPrompt);
  assert.equal(JSON.stringify(runtime.config).includes(platform), false);
  assert.equal(JSON.stringify(runtime.config).includes(DSH_PI_COMPAT_SYSTEM_PROMPT), false);
});

test("DSH reasoning uses canonical levels while model mappings own custom wire values", () => {
  assert.throws(
    () => parseDshPiAiSettings({ ...thirdPartySettings, reasoning: "thinking-v2.5" }, "openai"),
    /第三方传输值请配置到模型 reasoningEfforts/,
  );
  assert.throws(
    () => buildDshPiAiRuntimeProjection({ settingsConfig: thirdPartySettings, credentialProvider: "openai", gatewayBaseUrl: "http://gateway/gateway", reasoning: "xhigh" }),
    /未声明运行 reasoning 档位 xhigh/,
  );
  const fromYaml = parseDshPiAiSettings({
    config: thirdPartySettings.config.replace("  model: gpt-5.6", "  model: gpt-5.6\n  reasoningEffort: max"),
  }, "openai");
  assert.equal(fromYaml.reasoning, "max");
});

test("DSH rejects secret-bearing or multi-route Provider YAML", () => {
  assert.throws(() => parseDshPiAiSettings({ ...thirdPartySettings, config: thirdPartySettings.config.replace("api: openai-responses", "api: openai-responses\n      apiKeyEnv: OPENAI_API_KEY") }, "openai"), /禁止字段 apiKeyEnv/);
  assert.throws(() => parseDshPiAiSettings({ ...thirdPartySettings, config: thirdPartySettings.config.replace("      models:", "      compat:\n        headers:\n          Authorization: secret\n      models:") }, "openai"), /禁止字段 headers/);
  assert.throws(() => parseDshPiAiSettings({ ...thirdPartySettings, config: thirdPartySettings.config.replace("    xxxx:", "    second:\n      api: openai-responses\n      baseURL: http://10.0.0.2/v1\n      models: [{ id: other }]\n    xxxx:") }, "openai"), /必须且只能声明/);
});

test("DSH adapter owns Gateway projection; other CLIs do not", () => {
  assert.equal(typeof AGENT_CLI_RUNTIME_ADAPTERS.dsh.projectRuntime, "function");
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.pi.projectRuntime, undefined);
  const runtime = AGENT_CLI_RUNTIME_ADAPTERS.dsh.projectRuntime!({
    settingsConfig: thirdPartySettings,
    credentialProvider: "openai",
    gatewayBaseUrl: "http://deepsonar-gateway:3100/gateway",
    model: "gpt-5.6",
    reasoning: "max",
  });
  assert.equal(runtime.config.providers.xxxx?.baseURL, "http://deepsonar-gateway:3100/gateway");
  assert.equal(runtime.config.providers.xxxx?.apiKeyEnv, "DEEPSONAR_JOB_GATEWAY");
  assert.equal(JSON.stringify(runtime.config).includes("127.0.0.1"), false);
});

test("DSH defaults mirror settings.yaml llm-pi-ai sections", () => {
  const settings = defaultDshPiAiSettings({ route: "Relay", protocol: "openai-responses", baseURL: "http://127.0.0.1:18080/v1", model: "gpt-5.6-sol" });
  const parsed = parseDshPiAiSettings(settings, "openai");
  assert.equal(parsed.provider, "Relay");
  assert.deepEqual(parsed.modelIds, ["gpt-5.6-sol"]);
  assert.match(String(settings.config), /llm-pi-ai:/);
  assert.match(String(settings.config), /agent-default-model:/);
});


test("DSH supports native provider headers and preserves them in runtime generation", () => {
  const document = parse(thirdPartySettings.config);
  document["llm-pi-ai"].providers.xxxx.headers = {
    "X-Business-Unknown": "value", "anthropic-beta": "future-beta", "x-empty": "",
    authorization: "synthetic-secret", "x-api-key": "synthetic-secret",
    connection: "x-hop", "x-hop": "consume", "x-deepsonar-request-id": "consume",
  };
  const settings = { ...thirdPartySettings, config: stringify(document) };
  const expected = { "x-business-unknown": "value", "anthropic-beta": "future-beta", "x-empty": "" };
  assert.deepEqual(parseDshPiAiSettings(settings, "openai").profile.headers, expected);
  const projection = buildDshPiAiRuntimeProjection({ settingsConfig: settings,
    credentialProvider: "openai", gatewayBaseUrl: "http://127.0.0.1/gateway" });
  assert.deepEqual(projection.config.providers.xxxx?.headers, expected);
  assert.equal(JSON.stringify(projection).includes("synthetic-secret"), false);
});

test("DSH rejects malformed provider headers without enabling model or nested headers", () => {
  for (const headers of [{ "x-raw": "\rvalue" }, { "x-raw": "value\n" },
    { "X-Route": "first", "x-route": "second" }, ["not-a-map"]]) {
    const document = parse(thirdPartySettings.config);
    document["llm-pi-ai"].providers.xxxx.headers = headers;
    assert.throws(() => parseDshPiAiSettings({ ...thirdPartySettings, config: stringify(document) }, "openai"),
      /provider headers 无效/u);
  }
  const document = parse(thirdPartySettings.config);
  document["llm-pi-ai"].providers.xxxx.models[0].headers = { "x-business": "unsupported" };
  assert.throws(() => parseDshPiAiSettings({ ...thirdPartySettings, config: stringify(document) }, "openai"),
    /禁止字段 headers/u);
});

test("readOfficialLlmPiAiSettings trims long trailing slashes linearly", () => {
  const start = Date.now();
  const parsed = readOfficialLlmPiAiSettings({
    config: stringify({
      "llm-pi-ai": {
        providers: {
          local: {
            api: "openai-responses",
            baseURL: `http://127.0.0.1/v1${"/".repeat(20_000)}`,
            models: [{ id: "m1", name: "M1" }],
          },
        },
      },
    }),
  });
  assert.ok(Date.now() - start < 500, "trimUrl must stay linear");
  assert.equal(parsed?.baseURL, "http://127.0.0.1/v1");
});
