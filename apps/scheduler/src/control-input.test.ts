import assert from "node:assert/strict";
import test from "node:test";
import { HubDecisionPayload, RepairFeedback, buildRepairFeedback } from "@deepsonar/shared-types";
import { UnsupportedAgentRuntimeProfileError } from "./agent-runtime-profile.js";
import { controlSchemaRejection } from "./domains/platform-api/repair.js";
import { ProviderCredentialResolveError } from "./domains/provider-adapter/resolve-credential.js";
import { ModelCoolingDownError } from "./domains/provider-adapter/model-catalog-health.js";
import {
  CHROME_RUNTIME_IMAGE_KEYS,
  ChromeRuntimeEgressRequiredError,
  SnapshotUnresolvableError,
} from "./domains/role-runtime-snapshot/index.js";
import { ModelCatalogMismatchError } from "./provider-effective-model.js";
import {
  classifyHubSnapshotControlError,
  controlInputRejectionFields,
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

test("#2199 冻结时模型冷却，管理端与 Hub 均获得可修正的选模反馈", () => {
  const wrapped = new SnapshotUnresolvableError(new ModelCoolingDownError("private-route/model"));
  const classified = classifyHubSnapshotControlError(wrapped, { intentPathPrefix: "intents.1" });
  assert.ok(classified);
  assert.equal(wrapped.repair?.category, "model_correctable");
  assert.equal(wrapped.repair?.path, "model_ref");
  const fields = controlInputRejectionFields(classified);
  assert.equal(fields.statusCode, 422);
  assert.equal(fields.errorCode, "invalid_model");
  assert.equal(fields.path, "intents.1.model_ref");
  assert.equal(fields.retryable, true);
  assert.equal(fields.category, "model_correctable");
  assert.equal(fields.next_action, "list_available_providers_and_resubmit");
  assert.doesNotMatch(JSON.stringify([wrapped.repair, fields]), /private-route/);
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

test("#1996 classifyHubSnapshotControlError maps ChromeRuntimeEgressRequiredError to 422 and filters Chrome before slicing", () => {
  const rawError = new ChromeRuntimeEgressRequiredError("deepsonar-chrome-fuzz");
  const wrappedError = new SnapshotUnresolvableError(rawError);

  // 超过 30 项且 Chrome 镜像位于前部：必须先过滤掉全部 Chrome 镜像再截断到 30 项。
  const nonChromeKeys = Array.from({ length: 32 }, (_, idx) => `deepsonar-custom-${String(idx).padStart(2, "0")}`);
  const mixedKeys = [...CHROME_RUNTIME_IMAGE_KEYS, ...nonChromeKeys];

  for (const [label, err, prefix] of [
    ["direct", rawError, "intents.1"],
    ["wrapped", wrappedError, "plan.tasks.0"],
  ] as const) {
    const mapped = classifyHubSnapshotControlError(err, {
      intentPathPrefix: prefix,
      allowedImageKeys: mixedKeys,
    });
    assert.ok(mapped, label);
    assert.equal(mapped.code, "invalid_runtime_image", label);
    assert.equal(mapped.path, `${prefix}.runtime_image_key`, label);
    assert.equal(mapped.repairCategory, "model_correctable", label);
    assert.equal(mapped.retryable, true, label);
    assert.ok(mapped.nextAction?.includes("network_policy.allow_egress=true"), label);

    const fields = controlInputRejectionFields(mapped);
    assert.equal(fields.statusCode, 422, label);
    assert.equal(fields.errorCode, "invalid_runtime_image", label);
    assert.equal(fields.category, "model_correctable", label);
    assert.equal(fields.retryable, true, label);
    assert.equal(fields.path, `${prefix}.runtime_image_key`, label);

    const expected = mapped.details?.expected as Record<string, unknown>;
    assert.equal(expected.kind, "runtime_image_network_policy", label);
    assert.equal(expected.cause_code, "chrome_runtime_egress_required", label);
    assert.equal(expected.required_canvas_policy, "network_policy.allow_egress=true", label);
    assert.deepEqual(expected.allowed, nonChromeKeys.slice(0, 30), label);
    assert.equal(
      (expected.allowed as string[]).some((key) => CHROME_RUNTIME_IMAGE_KEYS.has(key)),
      false,
      label,
    );
  }

  // 过滤后无可用非 Chrome 镜像时省略 allowed 字段，禁止推荐刚被拒绝的 Chrome 镜像。
  for (const onlyChrome of [[...CHROME_RUNTIME_IMAGE_KEYS], [], undefined]) {
    const mapped = classifyHubSnapshotControlError(wrappedError, {
      intentPathPrefix: "intents.0",
      allowedImageKeys: onlyChrome,
    });
    assert.ok(mapped);
    const expected = mapped.details?.expected as Record<string, unknown>;
    assert.equal("allowed" in expected, false);
    assert.equal(expected.cause_code, "chrome_runtime_egress_required");
  }

  // 未知 Error 仍必须返回 null。
  assert.equal(
    classifyHubSnapshotControlError(new Error("unexpected runtime failure"), {
      intentPathPrefix: "intents.0",
      allowedImageKeys: mixedKeys,
    }),
    null,
  );
});

test("#2065 HubIntentPayload fail-closed 拒绝旧 language_server_capability_id 并输出可修正 RepairFeedback", () => {
  const rootId = "8b82371b-8e33-447f-98f9-013208f714c5";
  const baseIntent = {
    from: [rootId],
    role: "audit",
    description: "审计 C++ 编译单元并核验关键路径",
    prompt: "p".repeat(40),
  };
  const legacyPayload = {
    intents: [{
      ...baseIntent,
      language_server_capability_id: "language-server.clangd",
    }],
  };

  // 1) 拒绝：严格契约拦截已删除字段
  const rejected = HubDecisionPayload.safeParse(legacyPayload);
  assert.equal(rejected.success, false);
  if (rejected.success) return;
  assert.equal(rejected.error.issues[0]?.code, "unrecognized_keys");

  // 2) 反馈：控制面返回可修正 RepairFeedback，不泄露未信字段值
  const rejection = controlSchemaRejection({
    operation: "submit_hub_decision",
    code: "invalid_payload",
    issues: rejected.error.issues,
    rawInput: legacyPayload,
    idempotencyKey: "00000000-0000-4000-8000-000000002065",
  });
  assert.equal(rejection.accepted, false);
  assert.equal(rejection.error_code, "invalid_payload");
  assert.equal(rejection.retryable, true);
  assert.equal(rejection.path, "intents.0");
  assert.equal(RepairFeedback.safeParse(rejection.repair).success, true);
  assert.equal(rejection.repair.category, "model_correctable");
  assert.deepEqual(rejection.repair.expected, { kind: "unknown_field" });
  assert.match(rejection.repair.message, /不允许未知字段/);
  assert.equal(JSON.stringify(rejection).includes("language-server.clangd"), false);

  // 3) 修正 -> 接受：移除失效字段后通过严格契约
  const repaired = HubDecisionPayload.safeParse({ intents: [baseIntent] });
  assert.equal(repaired.success, true);
});

for (const message of [
  "language-server capability is not registered: language-server.clangd",
  "language-server capability gopls is incompatible with image deepsonar-base",
]) {
  test(`#2065 快照错误不再归为控制面输入错误：${message}`, () => {
    assert.equal(
      classifyHubSnapshotControlError(new SnapshotUnresolvableError(new Error(message)), {
        intentPathPrefix: "intents.0",
      }),
      null,
    );
  });
}
