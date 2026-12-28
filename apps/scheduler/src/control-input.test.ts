import assert from "node:assert/strict";
import test from "node:test";
import { buildRepairFeedback } from "@deepsonar/shared-types";
import { UnsupportedAgentRuntimeProfileError } from "./agent-runtime-profile.js";
import { ProviderCredentialResolveError } from "./domains/provider-adapter/resolve-credential.js";
import { SnapshotUnresolvableError } from "./domains/role-runtime-snapshot/index.js";
import { ModelCatalogMismatchError } from "./provider-effective-model.js";
import {
  classifyHubSnapshotControlError,
  invalidRuntimeImage,
  isHubRuntimeImageResolutionError,
} from "./control-input.js";

test("CLI and missing trusted image snapshot failures map to invalid_runtime_image", () => {
  assert.equal(
    isHubRuntimeImageResolutionError(new Error("AGENT_CLI_IMAGE_INCOMPATIBLE: dsh cannot run in deepsonar-chrome-fuzz")),
    true,
  );
  assert.equal(
    isHubRuntimeImageResolutionError(new SnapshotUnresolvableError(
      new Error("角色 review 没有可用的可信运行镜像版本（key=deepsonar-ghost）；请先准入 digest 并为项目启用"),
    )),
    true,
  );
  assert.equal(isHubRuntimeImageResolutionError(new Error("Credential x 不可用")), false);
  const mapped = invalidRuntimeImage("intents.0.runtime_image_key", ["deepsonar-base"]);
  assert.equal(mapped.code, "invalid_runtime_image");
  assert.equal(mapped.retryable, true);
  assert.match(mapped.message, /CLI 兼容/);
});

test("#1946 classifyHubSnapshotControlError converts ModelCatalogMismatchError while keeping category and allowed models", () => {
  const repair = buildRepairFeedback({
    category: "model_correctable",
    code: "model_not_in_catalog",
    operation: "resolve_model",
    path: "model_ref",
    message: "模型 ghost-model 不在目录内 with sk-live-secret-1234567890",
    next_action: "select_model_from_catalog",
  });
  const mismatch = new ModelCatalogMismatchError(
    repair.message,
    "ghost-model",
    ["gpt-5", "claude-sonnet-4"],
    repair,
    "model_not_in_catalog",
  );
  const result = classifyHubSnapshotControlError(new SnapshotUnresolvableError(mismatch), {
    intentPathPrefix: "intents.2",
    allowedProviders: ["openai"],
  });
  assert.ok(result);
  assert.equal(result.code, "invalid_model");
  assert.equal(result.path, "intents.2.model_ref");
  assert.equal(result.repairCategory, "model_correctable");
  assert.equal(result.nextAction, "select_model_from_catalog");
  assert.equal(result.retryable, true);
  assert.equal(result.message.includes("sk-live-secret-1234567890"), false);
  assert.deepEqual(result.details?.expected, {
    kind: "model_catalog",
    cause_code: "model_not_in_catalog",
    allowed: ["gpt-5", "claude-sonnet-4"],
  });
});

test("#1946 classifyHubSnapshotControlError preserves ProviderCredentialResolveError categories and paths", () => {
  const cases = [
    {
      code: "provider_credential_no_match",
      repairPath: "provider",
      category: "model_correctable" as const,
      expectedCode: "invalid_credential",
      expectedPath: "intents.0.provider",
      expectedRetryable: true,
      nextAction: "choose_enabled_provider",
    },
    {
      code: "provider_credential_cli_mismatch",
      repairPath: "agent_cli",
      category: "permanent_failure" as const,
      expectedCode: "invalid_agent_cli",
      expectedPath: "intents.0.agent_cli",
      expectedRetryable: false,
      nextAction: "enable_compatible_credential",
    },
    {
      code: "provider_credential_health_unavailable",
      repairPath: "credential",
      category: "transient_retryable" as const,
      expectedCode: "invalid_credential",
      expectedPath: "intents.0.provider",
      expectedRetryable: true,
      nextAction: "check_provider_health_and_retry",
    },
  ];

  for (const tc of cases) {
    const cause = new ProviderCredentialResolveError(tc.code, buildRepairFeedback({
      category: tc.category,
      code: tc.code,
      operation: "resolve_provider_credential",
      path: tc.repairPath,
      message: `credential error (${tc.code}) Bearer abcdefghijklmnop`,
      next_action: tc.nextAction,
    }));
    const classified = classifyHubSnapshotControlError(new SnapshotUnresolvableError(cause), {
      intentPathPrefix: "intents.0",
      allowedProviders: ["openai", "anthropic"],
    });
    assert.ok(classified, tc.code);
    assert.equal(classified.code, tc.expectedCode, tc.code);
    assert.equal(classified.path, tc.expectedPath, tc.code);
    assert.equal(classified.repairCategory, tc.category, tc.code);
    assert.equal(classified.retryable, tc.expectedRetryable, tc.code);
    assert.equal(classified.nextAction, tc.nextAction, tc.code);
    assert.equal(classified.message.includes("abcdefghijklmnop"), false, tc.code);
    assert.equal((classified.details?.expected as { cause_code?: string })?.cause_code, tc.code);
  }
});

test("#1946 classifyHubSnapshotControlError converts known domain checks and leaves unexpected errors null", () => {
  const unsupported = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new UnsupportedAgentRuntimeProfileError("unsupported runtime profile sk-secret-99999999")),
    { intentPathPrefix: "intents.1" },
  );
  assert.ok(unsupported);
  assert.equal(unsupported.code, "invalid_payload");
  assert.equal(unsupported.path, "intents.1");
  assert.equal(unsupported.repairCategory, "model_correctable");
  assert.equal(unsupported.retryable, true);
  assert.equal(unsupported.message.includes("sk-secret-99999999"), false);

  const missingRole = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new Error("未注册的 Agent 角色: ghost_role")),
    { intentPathPrefix: "intents", roleName: "ghost_role" },
  );
  assert.equal(missingRole?.code, "invalid_role");
  assert.equal(missingRole?.path, "intents.role");

  const badCli = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new Error("agent_cli=legacy 不在本项目已启用白名单内")),
    { intentPathPrefix: "intents", allowedAgentClis: ["pi", "dsh"] },
  );
  assert.equal(badCli?.code, "invalid_agent_cli");
  assert.equal(badCli?.path, "intents.agent_cli");

  const badProvider = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new Error("Credential x 不可用（status=disabled）")),
    { intentPathPrefix: "intents", allowedProviders: ["openai"] },
  );
  assert.equal(badProvider?.code, "invalid_credential");
  assert.equal(badProvider?.path, "intents.provider");

  const badLs = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new Error("language-server capability gopls is incompatible with image deepsonar-base")),
    { intentPathPrefix: "intents.0" },
  );
  assert.equal(badLs?.code, "invalid_payload");
  assert.equal(badLs?.path, "intents.0.language_server_capability_id");

  const badCliCap = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new Error("cli capability unavailable (missing: rea): not found")),
    { intentPathPrefix: "intents.0" },
  );
  assert.equal(badCliCap?.code, "invalid_payload");
  assert.equal(badCliCap?.path, "intents.0.cli_capability_ids");

  const badPiExt = classifyHubSnapshotControlError(
    new SnapshotUnresolvableError(new Error("Pi 扩展 pi-observational-memory 与镜像 deepsonar-base 不兼容")),
    { intentPathPrefix: "intents.0" },
  );
  assert.equal(badPiExt?.code, "invalid_payload");
  assert.equal(badPiExt?.path, "intents.0.pi_extension_ids");

  // Unexpected errors wrapped in SnapshotUnresolvableError must stay null (never spoofed as 4xx)
  const pgDeadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
  assert.equal(
    classifyHubSnapshotControlError(new SnapshotUnresolvableError(pgDeadlock), { intentPathPrefix: "intents" }),
    null,
  );
  assert.equal(
    classifyHubSnapshotControlError(new SnapshotUnresolvableError(new TypeError("Cannot read properties of undefined")), { intentPathPrefix: "intents" }),
    null,
  );
  const netReset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(
    classifyHubSnapshotControlError(new SnapshotUnresolvableError(netReset), { intentPathPrefix: "intents" }),
    null,
  );
});
