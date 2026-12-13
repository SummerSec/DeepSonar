import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_CLI_BUILTIN_DEFAULT_MODELS,
  ModelCatalogMismatchError,
  assertResolvedModelInCredentialCatalog,
  bareUpstreamModelId,
  formatCliDefaultUpstreamModel,
  isCliDefaultUpstreamModel,
  modelMatchesCredentialCatalog,
  resolveModelSource,
  resolveRequestedModel,
  snapshotUpstreamModel,
} from "./provider-effective-model.js";
import { projectProviderRuntimeSnapshot } from "./provider-settings.js";

test("active CLIs (pi/dsh) have no implicit builtin default model; retired claude-code is absent", () => {
  assert.equal(AGENT_CLI_BUILTIN_DEFAULT_MODELS["claude-code"], undefined);
  assert.equal(AGENT_CLI_BUILTIN_DEFAULT_MODELS.pi, undefined);
  assert.equal(AGENT_CLI_BUILTIN_DEFAULT_MODELS.dsh, undefined);
  assert.equal(
    resolveRequestedModel({
      roleModel: null,
      agentCli: "pi",
      settingsConfig: {},
      includeCliDefault: true,
    }),
    null,
  );
  assert.equal(
    resolveModelSource({ roleModel: null, agentCli: "pi", settingsConfig: {} }),
    "none",
  );
});

test("cli-default marker helpers remain consistent for legacy snapshots while active CLIs freeze null", () => {
  const projection = projectProviderRuntimeSnapshot({
    agentCli: "pi",
    roleModel: null,
    settingsConfig: {},
    defaultModel: null,
  });
  assert.equal(projection.model, null);
  assert.equal(projection.upstream_model, null);
  const legacyMarker = formatCliDefaultUpstreamModel("claude-opus-5");
  assert.equal(legacyMarker, "cli-default:claude-opus-5");
  assert.equal(isCliDefaultUpstreamModel(legacyMarker), true);
  assert.equal(bareUpstreamModelId(legacyMarker), "claude-opus-5");
  assert.equal(snapshotUpstreamModel({ model: null, upstream_model: legacyMarker }), "claude-opus-5");
});

test("configured-allowlist fail-closed when CLI default not in account models", () => {
  assert.throws(
    () => assertResolvedModelInCredentialCatalog({
      resolvedModel: "claude-opus-5",
      catalogJson: ["deepseek-chat", "glm-4.6"],
      allowPassthrough: false,
      modelSource: "cli_default",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ModelCatalogMismatchError);
      assert.match(error.message, /角色未指定 model，CLI 默认 claude-opus-5 不在账号已配置模型名单/);
      assert.match(error.message, /deepseek-chat/);
      assert.match(error.message, /glm-4\.6/);
      assert.equal(error.code, "model_not_in_catalog");
      assert.equal(error.repair.code, "model_not_in_catalog");
      assert.equal(error.repair.category, "model_correctable");
      assert.ok(error.repair.next_action);
      return true;
    },
  );
});

test("configured-allowlist allow-passthrough skips fail-closed for alias gateways", () => {
  assert.doesNotThrow(() => assertResolvedModelInCredentialCatalog({
    resolvedModel: "claude-opus-5",
    catalogJson: ["deepseek-chat"],
    allowPassthrough: true,
    modelSource: "cli_default",
  }));
});

test("empty configured allowlist soft-degrades and does not fail closed", () => {
  assert.doesNotThrow(() => assertResolvedModelInCredentialCatalog({
    resolvedModel: "claude-opus-5",
    catalogJson: [],
    allowPassthrough: false,
    modelSource: "cli_default",
  }));
  assert.equal(modelMatchesCredentialCatalog("claude-opus-5", []), false);
});

test("configured-allowlist match annotation uses bare model id", () => {
  assert.equal(
    modelMatchesCredentialCatalog("cli-default:deepseek-chat", ["deepseek-chat", "glm-4.6"]),
    true,
  );
  assert.equal(modelMatchesCredentialCatalog("claude-opus-5", ["deepseek-chat"]), false);
});

test("settings-declared model still wins over CLI default", () => {
  assert.equal(
    resolveRequestedModel({
      roleModel: null,
      agentCli: "claude-code",
      settingsConfig: { env: { ANTHROPIC_MODEL: "grok-4.6" } },
      includeCliDefault: true,
    }),
    "grok-4.6",
  );
  assert.equal(
    resolveModelSource({
      roleModel: null,
      agentCli: "claude-code",
      settingsConfig: { env: { ANTHROPIC_MODEL: "grok-4.6" } },
    }),
    "settings",
  );
});


test("empty configured allowlist fails closed for explicit RoleConfig model (#679)", () => {
  assert.throws(
    () => assertResolvedModelInCredentialCatalog({
      resolvedModel: "DeepSeek-V4-Pro-0813",
      catalogJson: [],
      allowPassthrough: false,
      modelSource: "role",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ModelCatalogMismatchError);
      assert.equal(error.code, "model_allowlist_unconfigured");
      assert.match(error.message, /尚未配置 models/);
      return true;
    },
  );
});
