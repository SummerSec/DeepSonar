import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CREDENTIAL_AGENT_CLI_BINDING_NOTE,
  DEFAULT_MODEL_CATALOG_HEALTH,
  FROZEN_PROVIDER_MODEL_SNAPSHOT_SCHEMA,
  MODEL_DESCRIPTOR_SCHEMA,
  ModelDescriptor,
  PROVIDER_ADAPTER_SCHEMA,
  ProviderAdapterManifest,
  selectModelDescriptors,
} from "@deepsonar/shared-types";
import { normalizeModelCatalog } from "../../credentials.js";
import { detectCredentialSchemaDrift } from "../credential/routes.js";
import { upstreamAuthHeaders } from "../../gateway.js";
import {
  assertResolvedModelInCredentialCatalog,
  resolveModelSource,
  snapshotUpstreamModel,
} from "../../provider-effective-model.js";
import { projectProviderRuntimeSnapshot } from "../../provider-settings.js";
import { descriptorsFromModelDiscovery } from "./model-discovery.js";
import {
  resolveCredentialSelectableModels,
  resolveWireProtocolForJob,
  synthesizeCliSettingsForCredential,
  wireProtocolToRouteStyle,
} from "./unified-gateway.js";
import {
  adapterDeclaresCliCompatible,
  adapterValidateCredentialShape,
  assertGatewayRequestModelAllowed,
  defaultHealthWhenMissing,
  descriptorsFromStringCatalog,
  findProviderAdapter,
  freezeProviderModelSnapshot,
  GatewayFrozenModelMismatchError,
  listProviderAdapters,
  registerProviderAdapter,
  resetProviderAdapterRegistryForTests,
  resolveModelDescriptorCatalog,
  resolvePersistedModelDescriptorCatalog,
  resolveProviderCredentialForJob,
  ProviderCredentialResolveError,
  selectModelsForRequirements,
  validateModelDescriptor,
  validateProviderAdapterManifest,
} from "./index.js";

test("registry seeds anthropic/openai/git adapters from existing provider map", () => {
  const rows = listProviderAdapters();
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    assert.equal(validateProviderAdapterManifest(row).schema, PROVIDER_ADAPTER_SCHEMA);
  }
  const anthropic = findProviderAdapter("anthropic");
  assert.ok(anthropic);
  assert.equal(anthropic.adapter_id, "provider.anthropic");
  assert.equal(anthropic.gateway.enforce_frozen_model, true);
  assert.equal(anthropic.gateway.route_style, "anthropic_messages");
  assert.equal(adapterDeclaresCliCompatible("openai", "dsh"), true);
  assert.equal(adapterDeclaresCliCompatible("openai", "pi"), true);
});

test("registerProviderAdapter accepts a new adapter and rejects duplicates", () => {
  resetProviderAdapterRegistryForTests();
  const created = registerProviderAdapter({
    schema: PROVIDER_ADAPTER_SCHEMA,
    adapter_id: "provider.example-custom",
    provider: "example-custom",
    adapter_version: "0.1.0",
    label: "Example Custom",
    kind: "llm_provider",
    auth_methods: ["api_key"],
    supports_base_url: true,
    secret_env_keys: ["EXAMPLE_API_KEY"],
    base_url_env_key: "EXAMPLE_BASE_URL",
    default_base_url: "https://example.invalid/v1",
    cli_compatibility: [{ agent_cli: "pi", compatible: true, notes: null }],
    gateway: {
      route_style: "openai_chat_completions",
      rewrite_cli_aliases: false,
      enforce_frozen_model: true,
    },
    model_catalog_capability: "required",
    summary: "Test-only custom provider adapter used by unit tests for registry register.",
  });
  assert.equal(created.provider, "example-custom");
  assert.equal(findProviderAdapter("example-custom")?.adapter_version, "0.1.0");
  assert.throws(
    () => registerProviderAdapter(created),
    /already registered/,
  );
  resetProviderAdapterRegistryForTests();
  assert.equal(findProviderAdapter("example-custom"), null);
});

test("ProviderAdapterManifest rejects incomplete registry rows", () => {
  assert.throws(
    () =>
      ProviderAdapterManifest.parse({
        schema: PROVIDER_ADAPTER_SCHEMA,
        adapter_id: "x",
        provider: "anthropic",
      }),
    /Zod|Invalid|Too small|expected/i,
  );
});

test("ModelDescriptor validates structured capability fields", () => {
  const row = validateModelDescriptor({
    schema: MODEL_DESCRIPTOR_SCHEMA,
    provider: "anthropic",
    model_id: "claude-opus-5",
    display_name: "Claude Opus 5",
    context_window: 200_000,
    max_output_tokens: 32_000,
    supports_tools: true,
    supports_streaming: true,
    supports_structured_output: false,
    reasoning_efforts: ["high"],
    input_modalities: ["text"],
    output_modalities: ["text"],
    cost: { input_per_1m_usd: 5, output_per_1m_usd: 25, currency: "USD" },
    rate_limits: { requests_per_minute: 60, tokens_per_minute: null, max_concurrent: 4 },
    compatible_agent_clis: ["pi", "dsh"],
    health_status: "verified",
    catalog_revision: "probe:2026-09-18",
  });
  assert.equal(row.model_id, "claude-opus-5");
  assert.equal(row.health_status, "verified");
});

test("fail-closed: default health is unsupported, passthrough is not default", () => {
  assert.equal(defaultHealthWhenMissing(), "unsupported");
  assert.equal(DEFAULT_MODEL_CATALOG_HEALTH, "unsupported");
  assert.notEqual(DEFAULT_MODEL_CATALOG_HEALTH, "passthrough_allowed");
});

test("selectModelDescriptors filters by tools/context/health", () => {
  const catalog = [
    ModelDescriptor.parse({
      schema: MODEL_DESCRIPTOR_SCHEMA,
      provider: "anthropic",
      model_id: "big-tools",
      display_name: "big-tools",
      context_window: 200_000,
      max_output_tokens: null,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: true,
      reasoning_efforts: ["high"],
      input_modalities: ["text"],
      output_modalities: ["text"],
      cost: { input_per_1m_usd: 3, output_per_1m_usd: 15, currency: "USD" },
      rate_limits: null,
      compatible_agent_clis: ["pi"],
      health_status: "verified",
      catalog_revision: "r1",
    }),
    ModelDescriptor.parse({
      schema: MODEL_DESCRIPTOR_SCHEMA,
      provider: "anthropic",
      model_id: "tiny-no-tools",
      display_name: "tiny-no-tools",
      context_window: 8_000,
      max_output_tokens: null,
      supports_tools: false,
      supports_streaming: true,
      supports_structured_output: false,
      reasoning_efforts: [],
      input_modalities: ["text"],
      output_modalities: ["text"],
      cost: null,
      rate_limits: null,
      compatible_agent_clis: ["pi"],
      health_status: "verified",
      catalog_revision: "r1",
    }),
    ModelDescriptor.parse({
      schema: MODEL_DESCRIPTOR_SCHEMA,
      provider: "anthropic",
      model_id: "stale-big",
      display_name: "stale-big",
      context_window: 200_000,
      max_output_tokens: null,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: false,
      reasoning_efforts: [],
      input_modalities: ["text"],
      output_modalities: ["text"],
      cost: null,
      rate_limits: null,
      compatible_agent_clis: ["pi"],
      health_status: "stale",
      catalog_revision: "r0",
    }),
    ModelDescriptor.parse({
      schema: MODEL_DESCRIPTOR_SCHEMA,
      provider: "anthropic",
      model_id: "passthrough-only",
      display_name: "passthrough-only",
      context_window: 200_000,
      max_output_tokens: null,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: false,
      reasoning_efforts: [],
      input_modalities: ["text"],
      output_modalities: ["text"],
      cost: null,
      rate_limits: null,
      compatible_agent_clis: ["pi"],
      health_status: "passthrough_allowed",
      catalog_revision: "r-pass",
    }),
  ];

  const selected = selectModelsForRequirements(catalog, {
    agent_cli: "pi",
    min_context_window: 100_000,
    require_tools: true,
  });
  assert.deepEqual(selected.map((row) => row.model_id), ["big-tools"]);

  const withUnverified = selectModelDescriptors(catalog, {
    require_tools: true,
    min_context_window: 100_000,
    allow_unverified: true,
  });
  assert.deepEqual(
    withUnverified.map((row) => row.model_id).sort(),
    ["big-tools", "stale-big"],
  );

  const withPass = selectModelDescriptors(catalog, {
    require_tools: true,
    min_context_window: 100_000,
    allow_passthrough: true,
  });
  assert.ok(withPass.some((row) => row.model_id === "passthrough-only"));
});

test("legacy string catalog lifts into descriptors; freeze records adapter version", () => {
  const lifted = descriptorsFromStringCatalog({
    provider: "openai",
    catalogJson: ["gpt-5", "o4-mini"],
    catalogRevision: "probe:openai:1",
    compatibleAgentClis: ["pi", "dsh"],
  });
  assert.equal(lifted.length, 2);
  assert.equal(lifted[0].schema, MODEL_DESCRIPTOR_SCHEMA);
  assert.equal(lifted[0].health_status, "verified");

  const frozen = freezeProviderModelSnapshot({
    provider: "openai",
    cliModelId: "gpt-5",
    upstreamModelId: "gpt-5",
    catalogJson: ["gpt-5", "o4-mini"],
    catalogRevision: "probe:openai:1",
    compatibleAgentClis: ["pi", "dsh"],
  });
  assert.ok(frozen);
  assert.equal(frozen.schema, FROZEN_PROVIDER_MODEL_SNAPSHOT_SCHEMA);
  assert.equal(frozen.adapter_id, "provider.openai");
  assert.equal(frozen.adapter_version, "1.0.0");
  assert.equal(frozen.upstream_model_id, "gpt-5");
  assert.equal(frozen.model_descriptor?.model_id, "gpt-5");
  assert.equal(frozen.catalog_revision, "probe:openai:1");
  assert.equal(frozen.passthrough, false);
});

test("gateway guard rejects request models outside Job freeze", () => {
  const frozen = freezeProviderModelSnapshot({
    provider: "anthropic",
    cliModelId: "claude-opus-5",
    upstreamModelId: "claude-opus-5",
    catalogJson: ["claude-opus-5"],
    catalogRevision: "r1",
  });
  assert.ok(frozen);
  const snapshot = { provider_model: frozen, upstream_model: "claude-opus-5", model: "claude-opus-5" };

  assert.doesNotThrow(() =>
    assertGatewayRequestModelAllowed({ requestModel: "claude-opus-5", agentSnapshot: snapshot }),
  );
  assert.throws(
    () => assertGatewayRequestModelAllowed({ requestModel: "some-other-model", agentSnapshot: snapshot }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayFrozenModelMismatchError);
      assert.equal(error.code, "GATEWAY_FROZEN_MODEL_MISMATCH");
      assert.equal(error.repair.code, "model_not_in_catalog");
      assert.equal(error.repair.category, "permanent_failure");
      return true;
    },
  );

  const passSnap = {
    provider_model: freezeProviderModelSnapshot({
      provider: "anthropic",
      cliModelId: "alias-x",
      upstreamModelId: "alias-x",
      catalogJson: [],
      passthrough: true,
    }),
  };
  assert.doesNotThrow(() =>
    assertGatewayRequestModelAllowed({ requestModel: "anything", agentSnapshot: passSnap }),
  );
});

test("gateway guard allows bare model when freeze lists Claude Code [1m] annotation (#630)", () => {
  const frozen = freezeProviderModelSnapshot({
    provider: "anthropic",
    cliModelId: "DeepSeek-V4.1-Flash[1m]",
    upstreamModelId: "DeepSeek-V4.1-Flash[1m]",
    catalogJson: ["DeepSeek-V4.1-Flash[1m]"],
    catalogRevision: "r-630",
  });
  assert.ok(frozen);
  const snapshot = {
    provider_model: frozen,
    upstream_model: "DeepSeek-V4.1-Flash[1m]",
    model: "DeepSeek-V4.1-Flash[1m]",
  };

  assert.doesNotThrow(() =>
    assertGatewayRequestModelAllowed({ requestModel: "DeepSeek-V4.1-Flash", agentSnapshot: snapshot }),
  );
  assert.throws(
    () => assertGatewayRequestModelAllowed({ requestModel: "claude-opus-5", agentSnapshot: snapshot }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayFrozenModelMismatchError);
      assert.equal(error.code, "GATEWAY_FROZEN_MODEL_MISMATCH");
      assert.equal(error.repair.code, "model_not_in_catalog");
      assert.equal(error.repair.category, "permanent_failure");
      return true;
    },
  );
});

test("Credential agent_cli binding note documents shared default and RoleConfig ownership", () => {
  assert.match(CREDENTIAL_AGENT_CLI_BINDING_NOTE, /RoleConfig/);
  assert.match(CREDENTIAL_AGENT_CLI_BINDING_NOTE, /defaults to null/i);
  assert.match(CREDENTIAL_AGENT_CLI_BINDING_NOTE, /must not rewrite Credential\.agent_cli/);
});

test("#1554 unified gateway adapter serves pi and dsh and preserves Magpie routing group IDs", () => {
  const gateway = findProviderAdapter("gateway");
  assert.ok(gateway);
  assert.equal(gateway.adapter_id, "provider.gateway");
  assert.equal(gateway.gateway.route_style, "multi_protocol_gateway");
  assert.equal(gateway.gateway.enforce_frozen_model, true);
  assert.deepEqual(
    gateway.cli_compatibility.filter((row) => row.compatible).map((row) => row.agent_cli),
    ["pi", "dsh"],
  );

  const discovered = descriptorsFromModelDiscovery({
    provider: "gateway",
    catalogRevision: "2026-12-12T00:00:00Z",
    rows: [
      { id: "group/daily-coding", display_name: "Daily Coding", owned_by: "group", context_window: 200_000, max_output_tokens: 16_384, reasoning_levels: ["low", "medium", "high"] },
      { id: "anthropic/claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", owned_by: "anthropic", context_window: 200_000, max_output_tokens: 8_192 },
    ],
  });
  const groupRow = discovered.find((row) => row.model_id === "group/daily-coding");
  assert.ok(groupRow);
  assert.equal(groupRow.display_name, "Daily Coding");
  assert.deepEqual(groupRow.reasoning_efforts, ["low", "medium", "high"]);

  const selectable = resolveCredentialSelectableModels({
    provider: "gateway",
    agentCli: null,
    publicMetadata: {
      base_url: "http://127.0.0.1:3425",
      model_selection_mode: "all_discovered",
      default_model: "group/daily-coding",
    },
    settingsConfig: {},
    modelCatalog: discovered,
  });
  assert.equal(selectable[0], "group/daily-coding");
  assert.ok(selectable.includes("anthropic/claude-sonnet-4-5"));

  const allowlistOnly = resolveCredentialSelectableModels({
    provider: "gateway",
    agentCli: null,
    publicMetadata: {
      model_selection_mode: "allowlist",
      default_model: "group/daily-coding",
      enabled_models: ["group/daily-coding"],
    },
    settingsConfig: {},
    modelCatalog: discovered,
  });
  assert.deepEqual(allowlistOnly, ["group/daily-coding"]);

  assert.equal(resolveWireProtocolForJob({ provider: "gateway", agentCli: "pi", model: "group/daily-coding" }), "openai-responses");
  assert.equal(resolveWireProtocolForJob({ provider: "gateway", agentCli: "pi", model: "anthropic/claude-sonnet-4-5" }), "anthropic-messages");
  assert.equal(resolveWireProtocolForJob({ provider: "gateway", agentCli: "dsh", model: "group/daily-coding" }), "openai-completions");
  assert.equal(wireProtocolToRouteStyle("openai-responses"), "openai_responses");

  const piSynth = synthesizeCliSettingsForCredential({
    provider: "gateway",
    agentCli: "pi",
    model: "group/daily-coding",
    publicMetadata: { base_url: "http://127.0.0.1:3425", default_model: "group/daily-coding" },
    settingsConfig: {},
    modelCatalog: discovered,
  });
  assert.equal(((piSynth.providers as Record<string, { models: Array<{ id: string }> }>).deepsonar).models[0]?.id, "group/daily-coding");

  const magpieAnthropicHeaders = upstreamAuthHeaders("gateway", "gw-secret", {
    upstreamPath: "/v1/messages",
    gatewayVendor: "magpie",
  });
  assert.equal(magpieAnthropicHeaders["x-api-key"], "gw-secret");
  assert.equal(magpieAnthropicHeaders.authorization, "Bearer gw-secret");
  assert.equal(magpieAnthropicHeaders["anthropic-version"], "2023-06-01");
  assert.equal(magpieAnthropicHeaders["user-agent"], "DeepSonar");

  const magpieOpenAiHeaders = upstreamAuthHeaders("gateway", "gw-secret", {
    upstreamPath: "/v1/responses",
    gatewayVendor: "magpie",
  });
  assert.equal(magpieOpenAiHeaders.authorization, "Bearer gw-secret");
  assert.equal(magpieOpenAiHeaders["x-api-key"], undefined);
  assert.equal(magpieOpenAiHeaders["user-agent"], "DeepSonar");
});

test("adapter credential validate hook checks required secret keys", () => {
  const missing = adapterValidateCredentialShape({
    provider: "anthropic",
    secrets: {},
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error_code, "CREDENTIAL_SECRET_MISSING");

  const ok = adapterValidateCredentialShape({
    provider: "anthropic",
    secrets: { ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_AUTH_TOKEN: "tok" },
  });
  assert.equal(ok.ok, true);
});

test("#1554 bare credentials preserve empty settings and explicit models fail closed on empty catalog", () => {
  const bareSynth = synthesizeCliSettingsForCredential({
    provider: "anthropic",
    agentCli: "pi",
    model: null,
    publicMetadata: {},
    settingsConfig: {},
    modelCatalog: [],
  });
  assert.deepEqual(bareSynth, {});

  const emptyGatewaySynth = synthesizeCliSettingsForCredential({
    provider: "gateway",
    agentCli: "pi",
    model: null,
    publicMetadata: { base_url: "http://127.0.0.1:3425" },
    settingsConfig: {},
    modelCatalog: [],
  });
  assert.equal(((emptyGatewaySynth.providers as Record<string, { baseUrl: string }>).deepsonar).baseUrl, "http://127.0.0.1:3425");

  assert.throws(
    () =>
      assertResolvedModelInCredentialCatalog({
        resolvedModel: "claude-sonnet-4-5",
        catalogJson: [],
        allowPassthrough: false,
        modelSource: resolveModelSource({
          roleModel: "claude-sonnet-4-5",
          agentCli: "pi",
          settingsConfig: {},
        }),
      }),
    /尚未配置/,
  );
});

test("#1598 persisted model catalog normalizes retired CLIs without relaxing fresh writes or misreporting SCHEMA_DRIFT", () => {
  const makeRow = (modelId: string, clis: unknown[]) => ({
    schema: MODEL_DESCRIPTOR_SCHEMA,
    provider: "openai",
    model_id: modelId,
    display_name: modelId,
    context_window: 128_000,
    max_output_tokens: 4096,
    supports_tools: true,
    supports_streaming: true,
    supports_structured_output: false,
    reasoning_efforts: [],
    input_modalities: ["text"],
    output_modalities: ["text"],
    cost: null,
    rate_limits: null,
    compatible_agent_clis: clis,
    health_status: "verified",
    catalog_revision: "v0.8.2-cache",
  });

  const currentRow = makeRow("gpt-current", ["pi", "dsh"]);
  const mixedRow = makeRow("gpt-mixed", ["claude-code", "pi", "codex"]);
  const retiredOnlyRow = makeRow("gpt-retired-only", ["claude-code", "codex", "open-code"]);
  const unknownCliRow = makeRow("gpt-corrupt", ["not-a-real-cli"]);

  // Fresh/new catalog validation remains strictly fail-closed on retired CLIs.
  assert.throws(() => validateModelDescriptor(mixedRow), /Invalid option|pi|dsh/i);
  assert.throws(
    () => resolveModelDescriptorCatalog({ provider: "openai", catalogJson: [mixedRow] }),
    /Invalid option|pi|dsh/i,
  );
  assert.throws(
    () => resolveModelDescriptorCatalog({ provider: "openai", catalogJson: [retiredOnlyRow] }),
    /Invalid option|pi|dsh/i,
  );

  // Persisted-cache read boundary normalizes the three historical record shapes.
  const persisted = resolvePersistedModelDescriptorCatalog({
    provider: "openai",
    catalogJson: [currentRow, mixedRow, retiredOnlyRow],
    catalogRevision: "v0.8.2-cache",
  });
  assert.deepEqual(
    persisted.map((row) => ({ id: row.model_id, clis: row.compatible_agent_clis })),
    [
      { id: "gpt-current", clis: ["pi", "dsh"] },
      { id: "gpt-mixed", clis: ["pi"] },
      { id: "gpt-retired-only", clis: [] },
    ],
  );

  // Retired-only entries normalize to [] and must NEVER become selectable by active CLIs.
  assert.deepEqual(
    selectModelsForRequirements(persisted, { agent_cli: "pi" }).map((row) => row.model_id),
    ["gpt-current", "gpt-mixed"],
  );
  assert.deepEqual(
    selectModelsForRequirements(persisted, { agent_cli: "dsh" }).map((row) => row.model_id),
    ["gpt-current"],
  );
  assert.deepEqual(
    normalizeModelCatalog([currentRow, mixedRow, retiredOnlyRow]),
    ["gpt-current", "gpt-mixed"],
  );
  assert.deepEqual(
    resolveCredentialSelectableModels({
      provider: "openai",
      publicMetadata: { model_selection_mode: "all_discovered" },
      settingsConfig: {},
      modelCatalog: [currentRow, mixedRow, retiredOnlyRow],
    }),
    ["gpt-current", "gpt-mixed"],
  );

  // Unknown non-retired CLI strings are still rejected even on persisted reads.
  assert.throws(
    () => resolvePersistedModelDescriptorCatalog({ provider: "openai", catalogJson: [unknownCliRow] }),
    /Invalid option|pi|dsh/i,
  );

  // SCHEMA_DRIFT detection requires PostgreSQL 42703 on a known credentials column.
  let zodErr: unknown = null;
  try {
    validateModelDescriptor(retiredOnlyRow);
  } catch (error) {
    zodErr = error;
  }
  assert.equal(detectCredentialSchemaDrift(zodErr), null);
  assert.equal(
    detectCredentialSchemaDrift(new Error('invalid compatible_agent_clis and settings_config_json')),
    null,
  );
  assert.deepEqual(
    detectCredentialSchemaDrift(Object.assign(new Error('column "settings_config_json" does not exist'), { code: "42703" })),
    { missingColumn: "settings_config_json" },
  );
  assert.deepEqual(
    detectCredentialSchemaDrift(Object.assign(new Error('column credentials.agent_cli does not exist'), { code: "42703" })),
    { missingColumn: "agent_cli" },
  );
  assert.equal(
    detectCredentialSchemaDrift(Object.assign(new Error('column "unrelated_table_col" does not exist'), { code: "42703" })),
    null,
  );
});

test("#1598 resolver checks effectiveCli against auto-discovered mixed structured models on unbound credentials", async () => {
  const makeRow = (modelId: string, clis: unknown[]) => ({
    schema: MODEL_DESCRIPTOR_SCHEMA,
    provider: "openai",
    model_id: modelId,
    display_name: modelId,
    context_window: 128_000,
    max_output_tokens: 4096,
    supports_tools: true,
    supports_streaming: true,
    supports_structured_output: false,
    reasoning_efforts: [],
    input_modalities: ["text"],
    output_modalities: ["text"],
    cost: null,
    rate_limits: null,
    compatible_agent_clis: clis,
    health_status: "verified",
    catalog_revision: "v0.8.2-cache",
  });

  const sharedCredId = "11111111-1111-4111-8111-111111111111";
  const credentialRows = [
    {
      id: sharedCredId,
      name: "shared-openai",
      provider: "openai",
      status: "active",
      project_id: null,
      agent_cli: null,
      settings_config_json: {},
      public_metadata_json: {
        model_selection_mode: "all_discovered",
        default_model: "explicit-default-model",
      },
      meta_json: {},
      model_catalog_json: [
        makeRow("m-mixed-pi-only", ["claude-code", "pi"]),
        makeRow("m-retired-only", ["claude-code", "codex"]),
        "m-legacy-string",
      ],
      model_catalog_fetched_at: "2026-12-01T00:00:00Z",
      health_status: "ok",
      health_error_category: null,
    },
  ];
  const fakeDb = (async (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (sql.includes("FROM global_settings")) return [{ rules_json: {} }];
    if (sql.includes("FROM credentials")) return credentialRows;
    return [];
  }) as never;
  const allowlist = {
    configured: true,
    enabled_agent_clis: ["pi", "dsh"] as Array<"pi" | "dsh">,
    credential_ids_configured: false,
    enabled_credential_ids: [],
    default_agent_cli: null,
    default_credential_id: null,
    default_model_ref: null,
    fallback_model_refs: [],
    allow_model_catalog_passthrough: false,
    updated_by: null,
    updated_at: null,
  };

  // Same unbound credential, same mixed entry ["claude-code", "pi"]: Pi matches, DSH must NOT match.
  const piMatch = await resolveProviderCredentialForJob({
    db: fakeDb,
    projectId: "22222222-2222-4222-8222-222222222222",
    allowlist,
    provider: "openai",
    agentCli: "pi",
    modelRef: "m-mixed-pi-only",
  });
  assert.equal(piMatch?.id, sharedCredId);
  assert.equal(piMatch?.resolved_agent_cli, "pi");

  await assert.rejects(
    resolveProviderCredentialForJob({
      db: fakeDb,
      projectId: "22222222-2222-4222-8222-222222222222",
      allowlist,
      provider: "openai",
      agentCli: "dsh",
      modelRef: "m-mixed-pi-only",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderCredentialResolveError);
      assert.equal(error.code, "provider_credential_no_match");
      return true;
    },
  );

  // Retired-only entry matches neither Pi nor DSH.
  for (const cli of ["pi", "dsh"] as const) {
    await assert.rejects(
      resolveProviderCredentialForJob({
        db: fakeDb,
        projectId: "22222222-2222-4222-8222-222222222222",
        allowlist,
        provider: "openai",
        agentCli: cli,
        modelRef: "m-retired-only",
      }),
      ProviderCredentialResolveError,
    );
  }

  // Explicit default_model and pure string legacy catalog keep original compatibility for both CLIs.
  for (const modelRef of ["explicit-default-model", "m-legacy-string"]) {
    for (const cli of ["pi", "dsh"] as const) {
      const matched = await resolveProviderCredentialForJob({
        db: fakeDb,
        projectId: "22222222-2222-4222-8222-222222222222",
        allowlist,
        provider: "openai",
        agentCli: cli,
        modelRef,
      });
      assert.equal(matched?.id, sharedCredId);
      assert.equal(matched?.resolved_agent_cli, cli);
    }
  }

  // Default CLI preference is only a tie-breaker, never a hard constraint:
  // when project enables Pi/DSH and prefers DSH without explicit agentCli, a Pi-only mixed model
  // resolves to Pi on the same shared credential (keeping the requested model unchanged), while
  // explicit agentCli="dsh" still rejects, and models compatible with both still tie-break to DSH.
  const dshPreferredAllowlist = {
    ...allowlist,
    default_agent_cli: "dsh" as const,
  };
  const autoPiFallback = await resolveProviderCredentialForJob({
    db: fakeDb,
    projectId: "22222222-2222-4222-8222-222222222222",
    allowlist: dshPreferredAllowlist,
    provider: "openai",
    modelRef: "m-mixed-pi-only",
  });
  assert.equal(autoPiFallback?.id, sharedCredId);
  assert.equal(autoPiFallback?.resolved_agent_cli, "pi");

  const tieBreakToDsh = await resolveProviderCredentialForJob({
    db: fakeDb,
    projectId: "22222222-2222-4222-8222-222222222222",
    allowlist: dshPreferredAllowlist,
    provider: "openai",
    modelRef: "m-legacy-string",
  });
  assert.equal(tieBreakToDsh?.id, sharedCredId);
  assert.equal(tieBreakToDsh?.resolved_agent_cli, "dsh");

  await assert.rejects(
    resolveProviderCredentialForJob({
      db: fakeDb,
      projectId: "22222222-2222-4222-8222-222222222222",
      allowlist: dshPreferredAllowlist,
      provider: "openai",
      agentCli: "dsh",
      modelRef: "m-mixed-pi-only",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderCredentialResolveError);
      assert.equal(error.code, "provider_credential_no_match");
      return true;
    },
  );
});
