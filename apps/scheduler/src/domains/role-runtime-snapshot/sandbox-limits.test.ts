import assert from "node:assert/strict";
import test from "node:test";
import { validateRoleConfigValues } from "../../role-config-values.js";
import { RoleConfigPutBody } from "../../role-config-schema.js";
import {
  ChromeRuntimeEgressRequiredError,
  assertChromeRuntimeEgressAllowed,
  clampSandboxLimitsOverrideToPlatform,
  parsePlatformSandboxLimitsEnv,
  parseSandboxLimitsOverride,
  platformSandboxResourceCeiling,
  resolveEffectiveSandboxLimits,
  SANDBOX_LIMIT_BOUNDS,
  SANDBOX_LIMITS_EXCEED_PLATFORM,
  sandboxLimitsExceedPlatform,
} from "./sandbox-limits.js";

test("sandbox resource overrides accept bounded Chrome-sized values for parse only", () => {
  assert.deepEqual(parseSandboxLimitsOverride({ cpu: 8, memoryMiB: 16_384, pidsLimit: 2_048 }), {
    cpu: 8,
    memoryMiB: 16_384,
    pidsLimit: 2_048,
  });
  assert.equal(SANDBOX_LIMIT_BOUNDS.cpu.max >= 8, true);
  assert.equal(SANDBOX_LIMIT_BOUNDS.memoryMiB.max >= 16_384, true);
});

test("sandbox resource overrides reject unsafe, non-finite, and server-owned fields", () => {
  for (const value of [
    { cpu: 0 },
    { cpu: -1 },
    { cpu: Number.POSITIVE_INFINITY },
    { memoryMiB: 0 },
    { memoryMiB: 256.5 },
    { pidsLimit: 0 },
    { pidsLimit: 32_769 },
    { capDropAll: false },
    { noNewPrivileges: false },
  ]) {
    assert.throws(() => parseSandboxLimitsOverride(value));
  }
  assert.throws(() => parseSandboxLimitsOverride([]));
  assert.deepEqual(parseSandboxLimitsOverride({}), {});
});

test("#697 effective limits take per-dimension min with platform defaults when ceiling is omitted", () => {
  const platform = {
    cpu: 4,
    memoryMiB: 8_192,
    pidsLimit: 1_024,
    capDropAll: true,
    noNewPrivileges: true,
  };
  assert.deepEqual(resolveEffectiveSandboxLimits(
    { cpu: 8, memoryMiB: 16_384 },
    platform,
  ), {
    cpu: 4,
    memoryMiB: 8_192,
    pidsLimit: 1_024,
    capDropAll: true,
    noNewPrivileges: true,
  });
  assert.deepEqual(resolveEffectiveSandboxLimits(
    { cpu: 1, memoryMiB: 1_024, pidsLimit: 256 },
    platform,
  ), {
    cpu: 1,
    memoryMiB: 1_024,
    pidsLimit: 256,
    capDropAll: true,
    noNewPrivileges: true,
  });
  assert.deepEqual(resolveEffectiveSandboxLimits(
    {},
    { cpu: 0, memoryMiB: Number.POSITIVE_INFINITY, pidsLimit: -1, capDropAll: false, noNewPrivileges: false },
  ), {
    cpu: 2,
    memoryMiB: 2_048,
    pidsLimit: 512,
    capDropAll: false,
    noNewPrivileges: false,
  });
});

test("#1534 platform env decouples defaults from hard ceiling and fails closed on invalid config", () => {
  // Omitting DEEPSONAR_SANDBOX_MAX_* keeps ceiling equal to defaults (no silent widening for legacy .env).
  const legacy = parsePlatformSandboxLimitsEnv({
    DEEPSONAR_SANDBOX_CPU: "3",
    DEEPSONAR_SANDBOX_MEMORY_MIB: "3072",
    DEEPSONAR_SANDBOX_PIDS: "768",
  }, { throwOnError: true });
  assert.deepEqual(legacy.defaults, {
    cpu: 3,
    memoryMiB: 3072,
    pidsLimit: 768,
    capDropAll: true,
    noNewPrivileges: true,
  });
  assert.deepEqual(legacy.max, { cpu: 3, memoryMiB: 3072, pidsLimit: 768 });
  assert.deepEqual(legacy.errors, []);

  // Explicit defaults + higher hard ceiling.
  const decoupled = parsePlatformSandboxLimitsEnv({
    DEEPSONAR_SANDBOX_CPU: "2",
    DEEPSONAR_SANDBOX_MEMORY_MIB: "2048",
    DEEPSONAR_SANDBOX_PIDS: "512",
    DEEPSONAR_SANDBOX_MAX_CPU: "4",
    DEEPSONAR_SANDBOX_MAX_MEMORY_MIB: "4096",
    DEEPSONAR_SANDBOX_MAX_PIDS: "1024",
  }, { throwOnError: true });
  assert.deepEqual(decoupled.defaults, {
    cpu: 2,
    memoryMiB: 2048,
    pidsLimit: 512,
    capDropAll: true,
    noNewPrivileges: true,
  });
  assert.deepEqual(decoupled.max, { cpu: 4, memoryMiB: 4096, pidsLimit: 1024 });

  // default > max must fail closed at startup and report exact keys in preflight mode.
  for (const [env, expectedKey] of [
    [{ DEEPSONAR_SANDBOX_CPU: "4", DEEPSONAR_SANDBOX_MAX_CPU: "2" }, "DEEPSONAR_SANDBOX_MAX_CPU"],
    [{ DEEPSONAR_SANDBOX_MEMORY_MIB: "4096", DEEPSONAR_SANDBOX_MAX_MEMORY_MIB: "2048" }, "DEEPSONAR_SANDBOX_MAX_MEMORY_MIB"],
    [{ DEEPSONAR_SANDBOX_PIDS: "1024", DEEPSONAR_SANDBOX_MAX_PIDS: "512" }, "DEEPSONAR_SANDBOX_MAX_PIDS"],
    [{ DEEPSONAR_SANDBOX_CPU: "0" }, "DEEPSONAR_SANDBOX_CPU"],
    [{ DEEPSONAR_SANDBOX_MAX_CPU: "65" }, "DEEPSONAR_SANDBOX_MAX_CPU"],
    [{ DEEPSONAR_SANDBOX_MEMORY_MIB: "1024.5" }, "DEEPSONAR_SANDBOX_MEMORY_MIB"],
    [{ DEEPSONAR_SANDBOX_MAX_PIDS: "abc" }, "DEEPSONAR_SANDBOX_MAX_PIDS"],
  ] as const) {
    assert.throws(() => parsePlatformSandboxLimitsEnv(env, { throwOnError: true }));
    const preflight = parsePlatformSandboxLimitsEnv(env, { throwOnError: false });
    assert.ok(preflight.errors.includes(expectedKey), `expected error key ${expectedKey}, got ${preflight.errors.join(",")}`);
  }
});

test("#1534 global and project RoleConfig overrides layer within platform hard ceiling", () => {
  const defaults = { cpu: 2, memoryMiB: 2_048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true };
  const ceiling = { cpu: 4, memoryMiB: 4_096, pidsLimit: 1_024 };

  // Global test role raises to ceiling; empty project row inherits global.
  assert.deepEqual(resolveEffectiveSandboxLimits(
    {},
    defaults,
    { ceiling, globalOverride: { cpu: 4, memoryMiB: 4_096, pidsLimit: 1_024 } },
  ), {
    cpu: 4,
    memoryMiB: 4_096,
    pidsLimit: 1_024,
    capDropAll: true,
    noNewPrivileges: true,
  });

  // Project tightens CPU while inheriting global memory and PIDs.
  assert.deepEqual(resolveEffectiveSandboxLimits(
    { cpu: 2 },
    defaults,
    { ceiling, globalOverride: { cpu: 4, memoryMiB: 4_096, pidsLimit: 1_024 } },
  ), {
    cpu: 2,
    memoryMiB: 4_096,
    pidsLimit: 1_024,
    capDropAll: true,
    noNewPrivileges: true,
  });

  // Stale global or project override above lowered ceiling is clamped to hard ceiling.
  assert.deepEqual(resolveEffectiveSandboxLimits(
    { cpu: 8 },
    defaults,
    { ceiling, globalOverride: { memoryMiB: 8_192, pidsLimit: 2_048 } },
  ), {
    cpu: 4,
    memoryMiB: 4_096,
    pidsLimit: 1_024,
    capDropAll: true,
    noNewPrivileges: true,
  });

  // Role with no overrides stays at platform defaults.
  assert.deepEqual(resolveEffectiveSandboxLimits({}, defaults, { ceiling, globalOverride: {} }), {
    cpu: 2,
    memoryMiB: 2_048,
    pidsLimit: 512,
    capDropAll: true,
    noNewPrivileges: true,
  });
});

test("#1534 validateRoleConfigValues allows global/project up to ceiling and rejects over-ceiling or capability flags", () => {
  const policy = {
    sandboxLimits: { cpu: 2, memoryMiB: 2_048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true },
    sandboxMaxLimits: { cpu: 4, memoryMiB: 4_096, pidsLimit: 1_024 },
    isEnvKeyAllowed: () => true,
  };
  const role = { name: "test", kind: "role" as const };
  const body = (sandbox_limits: unknown) => RoleConfigPutBody.parse({ sandbox_limits });

  assert.equal(validateRoleConfigValues(body({ cpu: 4, memoryMiB: 4_096, pidsLimit: 1_024 }), null, role, policy).error, null);
  assert.equal(validateRoleConfigValues(body({ cpu: 4, memoryMiB: 4_096, pidsLimit: 1_024 }), "proj-1", role, policy).error, null);

  const globalExceed = validateRoleConfigValues(body({ cpu: 8 }), null, role, policy);
  assert.equal(globalExceed.error_code, SANDBOX_LIMITS_EXCEED_PLATFORM);
  const projectExceed = validateRoleConfigValues(body({ memoryMiB: 8_192 }), "proj-1", role, policy);
  assert.equal(projectExceed.error_code, SANDBOX_LIMITS_EXCEED_PLATFORM);

  const capDropReject = validateRoleConfigValues(body({ capDropAll: false }), null, role, policy);
  assert.match(capDropReject.error ?? "", /unsupported field: capDropAll/);
  const noNewPrivReject = validateRoleConfigValues(body({ noNewPrivileges: false }), "proj-1", role, policy);
  assert.match(noNewPrivReject.error ?? "", /unsupported field: noNewPrivileges/);
});

test("#697/#1534 PUT/import reject or clamp overrides above platform ceiling", () => {
  const platform = { cpu: 2, memoryMiB: 2_048, pidsLimit: 512, capDropAll: true, noNewPrivileges: true };
  assert.equal(sandboxLimitsExceedPlatform({ cpu: 8 }, platform), true);
  assert.equal(sandboxLimitsExceedPlatform({ cpu: 1, memoryMiB: 1_024 }, platform), false);
  assert.deepEqual(platformSandboxResourceCeiling(platform), { cpu: 2, memoryMiB: 2_048, pidsLimit: 512 });
  const raised = clampSandboxLimitsOverrideToPlatform({ cpu: 8, memoryMiB: 16_384, pidsLimit: 64 }, platform);
  assert.equal(raised.changed, true);
  assert.deepEqual(raised.clamped, { cpu: 2, memoryMiB: 2_048, pidsLimit: 64 });
  const alreadyTight = clampSandboxLimitsOverrideToPlatform({ cpu: 1 }, platform);
  assert.equal(alreadyTight.changed, false);
});

test("#1996 assertChromeRuntimeEgressAllowed throws ChromeRuntimeEgressRequiredError when allow_egress is not true", () => {
  for (const imageKey of [
    "deepsonar-chrome-audit",
    "deepsonar-chrome-test",
    "deepsonar-chrome-fuzz",
    "deepsonar-chrome-asan",
  ]) {
    assert.doesNotThrow(() => assertChromeRuntimeEgressAllowed(imageKey, true));
    for (const egress of [false, undefined, null, "true"]) {
      assert.throws(
        () => assertChromeRuntimeEgressAllowed(imageKey, egress),
        (error: unknown) => {
          assert.ok(error instanceof ChromeRuntimeEgressRequiredError);
          assert.equal(error.name, "ChromeRuntimeEgressRequiredError");
          assert.equal(error.code, "chrome_runtime_egress_required");
          assert.equal(error.runtimeImageKey, imageKey);
          assert.match(error.message, /allow_egress=true/);
          return true;
        },
      );
    }
  }
  assert.doesNotThrow(() => assertChromeRuntimeEgressAllowed("deepsonar-kali-minimal", false));
});
