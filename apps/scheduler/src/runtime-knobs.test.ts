import assert from "node:assert/strict";
import test from "node:test";
import { CHROME_JOB_STALL_SEC } from "./domains/job-lifecycle/stall-policy.js";
import {
  envRuntimeKnobDefaults,
  freezeRuntimeKnobs,
  frozenPiRpcLimits,
  frozenRuntimeKnobsFromSnapshot,
  missingFrozenKnobFields,
  jobTokenQuotaExhausted,
  mergeRoleRuntimeKnobOverrides,
  parseRuntimeKnobOverride,
  resolveRuntimeKnobs,
  tightenRuntimeKnobValue,
  validateRuntimeKnobOverride,
} from "./runtime-knobs.js";

const env = {
  stallSec: 900,
  jobTokenMaxRequests: 500,
  auditTimeoutSec: 18_000,
  verifyTimeoutSec: 10_800,
  provisionTimeoutSec: 300,
  shellCommandTimeoutSec: 300,
};

test("#2107 新 Job 默认分片，环境变化不影响快照和显式关闭选择", () => {
  const resolved = resolveRuntimeKnobs({ jobType: "audit", env });
  const settings: NodeJS.ProcessEnv = {};
  const first = freezeRuntimeKnobs(resolved, { env: settings });
  settings.DEEPSONAR_PI_RPC_CHUNKING = "off";
  settings.DEEPSONAR_PI_RPC_CHUNK_BYTES = "65536";
  settings.DEEPSONAR_PI_RPC_MAX_EVENT_BYTES = "1048576";
  const second = freezeRuntimeKnobs(resolved, { env: settings });
  settings.DEEPSONAR_PI_RPC_CHUNKING = "on";
  const third = freezeRuntimeKnobs(resolved, { env: settings });
  const rerun = freezeRuntimeKnobs(resolved, { env: settings, existing: { snapshot: { runtime_knobs: second } } });
  assert.deepEqual(rerun, second);
  assert.equal(third.rpc_chunking, true);
  const stored = frozenRuntimeKnobsFromSnapshot({ runtime_knobs: first });
  assert.ok(stored);
  assert.deepEqual(frozenPiRpcLimits(stored), { rpc_chunking: true, rpc_chunk_bytes: 4194304, rpc_max_event_bytes: 8388608 });
  assert.deepEqual(frozenPiRpcLimits(second), { rpc_chunking: false, rpc_chunk_bytes: 65536, rpc_max_event_bytes: 1048576 });
  const { rpc_chunk_bytes, rpc_chunking, rpc_max_event_bytes, ...historical } = first;
  assert.equal(frozenPiRpcLimits(historical), undefined);
  assert.deepEqual(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: historical }), historical);
});

test("#2107 分片配置缺项、越界或非整数均拒绝，指出快照字段", () => {
  const resolved = resolveRuntimeKnobs({ jobType: "audit", env });
  const frozen = freezeRuntimeKnobs(resolved, { env: {} });
  for (const [field, invalid] of Object.entries({
    rpc_chunking: [undefined, null, "true", 1],
    rpc_chunk_bytes: [undefined, null, "65536", 0, 65535, 65536.5, 4194305],
    rpc_max_event_bytes: [undefined, 0, 1048575, 268435457],
  })) {
    for (const value of invalid) {
      const knobs = { ...frozen, [field]: value };
      if (value === undefined) Reflect.deleteProperty(knobs, field);
      assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: knobs }), null);
      assert.deepEqual(missingFrozenKnobFields({ runtime_knobs: knobs }), [`agent_snapshot_json.runtime_knobs.${field}`]);
      assert.throws(() => frozenPiRpcLimits(knobs), /PI_RPC_FROZEN_LIMITS_INVALID/);
    }
  }
  assert.throws(() => freezeRuntimeKnobs(resolved, { env: { DEEPSONAR_PI_RPC_CHUNKING: "perhaps" } }), /PI_RPC_CHUNKING_INVALID/);
  for (const bytes of ["-1", "0", "1e6", "65536.5", "4194305"]) {
    assert.throws(() => freezeRuntimeKnobs(resolved, { env: { DEEPSONAR_PI_RPC_CHUNK_BYTES: bytes } }), /PI_RPC_CHUNK_SIZE_INVALID/);
  }
});

test("runtime knobs follow job > role > project > platform > env with role/project tighten-only (#697)", () => {
  const resolved = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { stallSec: 1_200, jobTokenMaxRequests: 800, auditTimeoutSec: 20_000, provisionTimeoutSec: 400 },
    project: { stallSec: 1_500, jobTokenMaxRequests: 0 },
    role: { stallSec: 2_000 },
    job: { timeoutSec: 30_000 },
    imageKey: "deepsonar-audit",
  });
  // role 2000 / project 1500 clamped to platform 1200
  assert.equal(resolved.stallSec, 1_200);
  assert.equal(resolved.sources.stallSec, "role");
  // project 0 (unlimited) cannot widen finite platform 800
  assert.equal(resolved.jobTokenMaxRequests, 800);
  assert.equal(resolved.sources.jobTokenMaxRequests, "project");
  assert.equal(resolved.timeoutSec, 30_000);
  assert.equal(resolved.sources.timeoutSec, "job");
  assert.equal(resolved.provisionTimeoutSec, 400);
  assert.equal(resolved.sources.provisionTimeoutSec, "platform");
});

test("verify jobs use verifyTimeoutSec until a higher layer overrides", () => {
  const platform = resolveRuntimeKnobs({ jobType: "verify_finding", env, platform: { verifyTimeoutSec: 9_000 } });
  assert.equal(platform.timeoutSec, 9_000);
  assert.equal(platform.sources.timeoutSec, "platform");
  // role raise above platform verify timeout is clamped (#697)
  const role = resolveRuntimeKnobs({
    jobType: "verify_finding",
    env,
    platform: { verifyTimeoutSec: 9_000 },
    role: { timeoutSec: 12_000 },
  });
  assert.equal(role.timeoutSec, 9_000);
  assert.equal(role.sources.timeoutSec, "role");
  // role tighten below platform still applies
  const roleTight = resolveRuntimeKnobs({
    jobType: "verify_finding",
    env,
    platform: { verifyTimeoutSec: 9_000 },
    role: { timeoutSec: 6_000 },
  });
  assert.equal(roleTight.timeoutSec, 6_000);
  assert.equal(roleTight.sources.timeoutSec, "role");
});

test("chrome image floor still raises stall; project/role cannot widen past platform (#697)", () => {
  const floor = resolveRuntimeKnobs({ jobType: "test", env, imageKey: "deepsonar-chrome-fuzz" });
  assert.equal(floor.stallSec, CHROME_JOB_STALL_SEC["deepsonar-chrome-fuzz"]);
  assert.equal(floor.sources.stallSec, "env");

  // role tries to set 20000 but env ceiling is 900 → clamp to 900 then chrome floor raises
  const raised = resolveRuntimeKnobs({
    jobType: "test",
    env,
    imageKey: "deepsonar-chrome-fuzz",
    role: { stallSec: 20_000 },
  });
  assert.equal(raised.stallSec, CHROME_JOB_STALL_SEC["deepsonar-chrome-fuzz"]);
  assert.equal(raised.sources.stallSec, "role");
  // Explicit role below chrome floor still gets the image floor applied
  const belowFloor = resolveRuntimeKnobs({
    jobType: "test",
    env,
    imageKey: "deepsonar-chrome-fuzz",
    role: { stallSec: 600 },
  });
  assert.equal(belowFloor.stallSec, CHROME_JOB_STALL_SEC["deepsonar-chrome-fuzz"]);
});

test("stall 0 and max_requests 0 mean unlimited / disabled at platform/env", () => {
  const resolved = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { stallSec: 0, jobTokenMaxRequests: 0 },
    imageKey: "deepsonar-chrome-audit",
  });
  assert.equal(resolved.stallSec, 0);
  assert.equal(resolved.jobTokenMaxRequests, 0);
  assert.equal(jobTokenQuotaExhausted(999, 0), false);
  assert.equal(jobTokenQuotaExhausted(500, 500), true);
  assert.equal(jobTokenQuotaExhausted(499, 500), false);
});

test("changing platform layer without process restart is visible to the next resolve", () => {
  const first = resolveRuntimeKnobs({ jobType: "audit", env, platform: { stallSec: 900, jobTokenMaxRequests: 500 } });
  const next = resolveRuntimeKnobs({ jobType: "audit", env, platform: { stallSec: 3_600, jobTokenMaxRequests: 0 } });
  assert.equal(first.stallSec, 900);
  assert.equal(first.jobTokenMaxRequests, 500);
  assert.equal(next.stallSec, 3_600);
  assert.equal(next.jobTokenMaxRequests, 0);
});

test("#697 role knobs merge project over global with tighten-only (0=unlimited)", () => {
  assert.deepEqual(
    mergeRoleRuntimeKnobOverrides({ stallSec: 1_200, jobTokenMaxRequests: 80, shellCommandTimeoutSec: 300 }, { stallSec: 4_000, shellCommandTimeoutSec: 600 }),
    { stallSec: 1_200, jobTokenMaxRequests: 80, timeoutSec: undefined, shellCommandTimeoutSec: 300 },
  );
  assert.deepEqual(
    mergeRoleRuntimeKnobOverrides({ stallSec: 1_200, jobTokenMaxRequests: 80, shellCommandTimeoutSec: 300 }, { stallSec: 600, jobTokenMaxRequests: 0, shellCommandTimeoutSec: 120 }),
    { stallSec: 600, jobTokenMaxRequests: 80, timeoutSec: undefined, shellCommandTimeoutSec: 120 },
  );
  assert.deepEqual(
    mergeRoleRuntimeKnobOverrides({ stallSec: 0, jobTokenMaxRequests: 0 }, { stallSec: 900, jobTokenMaxRequests: 40 }),
    { stallSec: 900, jobTokenMaxRequests: 40, timeoutSec: undefined, shellCommandTimeoutSec: undefined },
  );
  assert.equal(tightenRuntimeKnobValue(0, 800, { zeroIsUnlimited: true }), 800);
  assert.equal(tightenRuntimeKnobValue(400, 0, { zeroIsUnlimited: true }), 400);
  assert.deepEqual(parseRuntimeKnobOverride({ stallSec: -1, jobTokenMaxRequests: 12, shellCommandTimeoutSec: 5 }), { jobTokenMaxRequests: 12 });
});

test("RoleConfig runtime_knobs reject snake_case aliases on write", () => {
  assert.match(validateRuntimeKnobOverride({ stall_sec: 900 }) ?? "", /stallSec/);
  assert.match(validateRuntimeKnobOverride({ job_token_max_requests: 12 }) ?? "", /jobTokenMaxRequests/);
  assert.match(validateRuntimeKnobOverride({ shell_command_timeout_sec: 120 }) ?? "", /shellCommandTimeoutSec/);
  assert.match(validateRuntimeKnobOverride({ shellCommandTimeoutSec: 5 }) ?? "", /10-10800/);
  assert.equal(validateRuntimeKnobOverride({ stallSec: 900, shellCommandTimeoutSec: 180 }), null);
});

test("shellCommandTimeoutSec follows job > role > project > platform > env, tightens lower layers and applies Chrome floor", () => {
  const clamped = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { shellCommandTimeoutSec: 240 },
    project: { shellCommandTimeoutSec: 600 },
    role: { shellCommandTimeoutSec: 180 },
    imageKey: "deepsonar-audit",
  });
  assert.equal(clamped.shellCommandTimeoutSec, 180);
  assert.equal(clamped.sources.shellCommandTimeoutSec, "role");

  const projectClamped = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { shellCommandTimeoutSec: 240 },
    project: { shellCommandTimeoutSec: 600 },
    imageKey: "deepsonar-audit",
  });
  assert.equal(projectClamped.shellCommandTimeoutSec, 240);
  assert.equal(projectClamped.sources.shellCommandTimeoutSec, "project");

  const jobOverride = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { shellCommandTimeoutSec: 240 },
    job: { shellCommandTimeoutSec: 900 },
    imageKey: "deepsonar-audit",
  });
  assert.equal(jobOverride.shellCommandTimeoutSec, 900);
  assert.equal(jobOverride.sources.shellCommandTimeoutSec, "job");

  const chromeFloor = resolveRuntimeKnobs({
    jobType: "test",
    env,
    imageKey: "deepsonar-chrome-audit",
  });
  assert.equal(chromeFloor.shellCommandTimeoutSec, CHROME_JOB_STALL_SEC["deepsonar-chrome-audit"]);
  const frozen = freezeRuntimeKnobs(clamped);
  assert.equal(frozen.shell_command_timeout_sec, 180);
  assert.deepEqual(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: frozen }), frozen);
  const { shell_command_timeout_sec: _legacy, ...historicalWithoutShellTimeout } = frozen;
  assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: historicalWithoutShellTimeout })?.shell_command_timeout_sec, undefined);
  assert.deepEqual(missingFrozenKnobFields({ runtime_knobs: historicalWithoutShellTimeout }), []);
  assert.deepEqual(
    missingFrozenKnobFields({ runtime_knobs: { ...frozen, shell_command_timeout_sec: 5 } }),
    ["agent_snapshot_json.runtime_knobs.shell_command_timeout_sec"],
  );
});

test("frozen snapshot knobs round-trip and reject partial blobs", async () => {
  const {
    GATEWAY_MODEL_RECOVERY_LIMIT,
    resolveDefaultGatewayModelRetries,
    resolveSandboxModelRetryMaxAttempts,
  } = await import("./runtime-knobs.js");
  const {
    gatewayRecoveryDenialMessage,
    resolveGatewayTransientSettlement,
  } = await import("./gateway-recovery-admission.js");

  assert.equal(GATEWAY_MODEL_RECOVERY_LIMIT, 99);
  const frozen = freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "audit", env, role: { stallSec: 600 } }));
  assert.equal(frozen.gateway_model_retries, 29);
  assert.deepEqual(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: frozen }), frozen);
  const { gateway_model_retries: _grant, ...historical } = frozen;
  assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: historical })?.gateway_model_retries, undefined,
    "immutable history does not acquire the new recovery grant by parsing");
  for (const invalidRetries of [GATEWAY_MODEL_RECOVERY_LIMIT + 1, -1, 1.5, "10"]) {
    assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: { ...frozen, gateway_model_retries: invalidRetries } }), null);
    assert.deepEqual(
      missingFrozenKnobFields({ runtime_knobs: { ...frozen, gateway_model_retries: invalidRetries } }),
      ["agent_snapshot_json.runtime_knobs.gateway_model_retries"],
    );
  }
  assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: { stall_sec: 900 } }), null);

  // Aligns with packages/runtime-sandbox/src/model-retry-policy.ts (0..100, default 30 -> 29 retries).
  assert.equal(resolveDefaultGatewayModelRetries(undefined), 29);
  assert.equal(resolveDefaultGatewayModelRetries(""), 29);
  assert.equal(resolveDefaultGatewayModelRetries("   "), 29);
  assert.equal(resolveDefaultGatewayModelRetries("30"), 29);
  assert.equal(resolveDefaultGatewayModelRetries("0"), 0);
  assert.equal(resolveDefaultGatewayModelRetries("1"), 0);
  assert.equal(resolveDefaultGatewayModelRetries(" 7 "), 6);
  assert.equal(resolveDefaultGatewayModelRetries("100"), 99);
  for (const badEnv of ["-1", "1.5", "abc", "101", "1e9"]) {
    assert.equal(resolveDefaultGatewayModelRetries(badEnv), 29, `badEnv=${JSON.stringify(badEnv)}`);
  }

  assert.equal(resolveSandboxModelRetryMaxAttempts(29), "30");
  assert.equal(resolveSandboxModelRetryMaxAttempts(0), "1");
  assert.equal(resolveSandboxModelRetryMaxAttempts(99), "100");
  for (const missingOrBad of [undefined, null, -1, 100, 1.5, "30"]) {
    assert.equal(resolveSandboxModelRetryMaxAttempts(missingOrBad), "1");
  }

  // All 7 recovery denial messages must be distinct, clear, and include spent/limit on exhaustion.
  const codes = [
    "gateway_recovery_budget_missing",
    "gateway_recovery_owner_inactive",
    "gateway_recovery_history_unproven",
    "gateway_recovery_budget_exhausted",
    "gateway_recovery_already_consumed",
    "gateway_recovery_effect_unresolved",
    "gateway_recovery_no_start_unproven",
  ] as const;
  const messages = codes.map((code) => gatewayRecoveryDenialMessage(code, { spent: 2, limit: 2 }));
  assert.equal(new Set(messages).size, codes.length);
  assert.match(gatewayRecoveryDenialMessage("gateway_recovery_budget_exhausted", { spent: 29, limit: 29 }), /29\/29/);

  // observational_memory never gets downgraded by main's gateway_model_retries exhaustion or missing grant.
  const fakeDb = (() => { throw new Error("unexpected db query"); }) as never;
  assert.deepEqual(
    await resolveGatewayTransientSettlement(fakeDb, "job-1", "observational_memory", { runtime_knobs: {} }),
    { status: "not_started", reason: "gateway_transient" },
  );
  assert.deepEqual(
    await resolveGatewayTransientSettlement(fakeDb, "job-1", "main", { runtime_knobs: {} }),
    { status: "not_started", reason: "recovery_budget_exhausted" },
  );

  // Unresolved effects share the exact same predicate as assertGatewayRecoveryAllowed.
  // Provide `.unsafe` and synchronous fragment flattening so predicate helpers take the real PG parameter-binding branch.
  type SqlFragment = { __sqlFragment: true; sqlText: string; values: unknown[] };
  const isSqlFragment = (value: unknown): value is SqlFragment =>
    typeof value === "object" && value !== null && "__sqlFragment" in value && (value as SqlFragment).__sqlFragment === true;
  const makeSettlementDb = (opts: { hasUnresolved: boolean; onEffectQuery?: (sqlText: string, values: unknown[]) => void }) => {
    let calls = 0;
    const db = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      let sqlText = "";
      const flatValues: unknown[] = [];
      for (let i = 0; i < strings.length; i += 1) {
        sqlText += strings[i];
        if (i < values.length) {
          const val = values[i];
          if (isSqlFragment(val)) {
            sqlText += val.sqlText;
            flatValues.push(...val.values);
          } else {
            sqlText += "?";
            flatValues.push(val);
          }
        }
      }
      if (!sqlText.trimStart().startsWith("SELECT")) {
        return { __sqlFragment: true, sqlText, values: flatValues } satisfies SqlFragment;
      }
      calls += 1;
      if (sqlText.includes("COALESCE(budget_owner_job_id,id) AS root")) return Promise.resolve([{ root: "job-1" }]);
      if (sqlText.includes("SELECT id FROM jobs WHERE id=")) return Promise.resolve([{ id: "job-1" }]);
      if (sqlText.includes("FROM job_attempt_effects WHERE job_id=ANY")) {
        return Promise.resolve([{ spent: "0", unversioned: "0" }]);
      }
      if (sqlText.includes("FROM job_attempt_effects e WHERE e.job_id=")) {
        opts.onEffectQuery?.(sqlText, flatValues);
        return Promise.resolve(opts.hasUnresolved ? [{ effect_id: "eff-unresolved" }] : []);
      }
      return Promise.reject(new Error(`unexpected query #${calls}: ${sqlText}`));
    }) as ((strings: TemplateStringsArray, ...values: unknown[]) => unknown) & { unsafe: () => never };
    db.unsafe = () => {
      throw new Error("unexpected unsafe query");
    };
    return db as never;
  };
  const withBudget = { runtime_knobs: { gateway_model_retries: 2 } };
  let capturedSql = "";
  let capturedValues: unknown[] = [];
  assert.deepEqual(
    await resolveGatewayTransientSettlement(
      makeSettlementDb({
        hasUnresolved: true,
        onEffectQuery: (sqlText, values) => {
          capturedSql = sqlText;
          capturedValues = values;
        },
      }),
      "job-1",
      "main",
      withBudget,
      "attempt-current",
    ),
    { status: "not_started", reason: "unresolved_effect" },
  );
  assert.match(capturedSql, /NOT \(e\.effect_kind IN \('agent_run', 'agent_resume'\) AND e\.attempt_id = \?\)/);
  assert.deepEqual(capturedValues, ["job-1", "attempt-current"]);

  // Verify the captured bound parameter actually tracks the passed attemptId (not a literal placeholder).
  let otherAttemptValues: unknown[] = [];
  assert.deepEqual(
    await resolveGatewayTransientSettlement(
      makeSettlementDb({
        hasUnresolved: true,
        onEffectQuery: (_sqlText, values) => {
          otherAttemptValues = values;
        },
      }),
      "job-1",
      "main",
      withBudget,
      "attempt-other",
    ),
    { status: "not_started", reason: "unresolved_effect" },
  );
  assert.deepEqual(otherAttemptValues, ["job-1", "attempt-other"]);

  assert.deepEqual(
    await resolveGatewayTransientSettlement(
      makeSettlementDb({ hasUnresolved: false }),
      "job-1",
      "main",
      withBudget,
      "attempt-current",
    ),
    { status: "not_started", reason: "gateway_transient" },
  );

  // Without attemptId, fail closed and treat any effect_pending row as unresolved.
  let noAttemptSql = "";
  let noAttemptValues: unknown[] = [];
  assert.deepEqual(
    await resolveGatewayTransientSettlement(
      makeSettlementDb({
        hasUnresolved: true,
        onEffectQuery: (sqlText, values) => {
          noAttemptSql = sqlText;
          noAttemptValues = values;
        },
      }),
      "job-1",
      "main",
      withBudget,
    ),
    { status: "not_started", reason: "unresolved_effect" },
  );
  assert.match(noAttemptSql, /e\.status IN \('effect_pending', 'unknown'\)/);
  assert.deepEqual(noAttemptValues, ["job-1"]);

  assert.deepEqual(missingFrozenKnobFields({ runtime_knobs: frozen }), []);
  assert.deepEqual(missingFrozenKnobFields({}), ["agent_snapshot_json.runtime_knobs"]);
  assert.deepEqual(missingFrozenKnobFields(null), ["agent_snapshot_json"]);
  for (const field of ["stall_sec", "job_token_max_requests", "timeout_sec", "provision_timeout_sec"] as const) {
    const { [field]: _removed, ...partial } = frozen;
    for (const value of [partial, { ...frozen, [field]: -1 }, { ...frozen, [field]: "100" }, { ...frozen, [field]: 1.5 }]) {
      assert.deepEqual(missingFrozenKnobFields({ runtime_knobs: value }), [`agent_snapshot_json.runtime_knobs.${field}`]);
      assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: value }), null);
    }
  }
});

test("job timeout may be shorter than the platform 60s floor", () => {
  const resolved = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { auditTimeoutSec: 18_000 },
    job: { timeoutSec: 1 },
  });
  assert.equal(resolved.timeoutSec, 1);
  assert.equal(resolved.sources.timeoutSec, "job");
});

test("project cannot override provisionTimeoutSec", () => {
  const resolved = resolveRuntimeKnobs({
    jobType: "audit",
    env,
    platform: { provisionTimeoutSec: 400 },
    project: { provisionTimeoutSec: 1_200 },
  });
  assert.equal(resolved.provisionTimeoutSec, 400);
  assert.equal(resolved.sources.provisionTimeoutSec, "platform");
});

test("budget inspection names a damaged snapshot root before any database access", async () => {
  const { GatewayRequestBudgetError, inspectGatewayRequestBudget } = await import("./gateway-request-policy.js");
  let queries = 0;
  const noDatabase = async () => { queries += 1; assert.fail("damaged snapshots must be refused before budget history reads"); };
  // This rejection-only SQL stub must never be called; it has no database or write surface.
  const db = noDatabase as unknown as Parameters<typeof inspectGatewayRequestBudget>[0];
  for (const snapshot of [undefined, null, [], true, 7, "private-snapshot-content"]) {
    await assert.rejects(inspectGatewayRequestBudget(db, "snapshot-fixture", snapshot), (error: unknown) => {
      assert.ok(error instanceof GatewayRequestBudgetError);
      assert.equal(error.code, "GATEWAY_REQUEST_BUDGET_INVALID");
      assert.deepEqual(error.missing_fields, ["agent_snapshot_json"]);
      assert.doesNotMatch(error.message, /private-snapshot-content/);
      return true;
    });
  }
  await assert.rejects(inspectGatewayRequestBudget(db, "snapshot-fixture", {}), (error: unknown) => {
    assert.ok(error instanceof GatewayRequestBudgetError);
    assert.deepEqual(error.missing_fields, ["agent_snapshot_json.runtime_knobs"]);
    return true;
  });
  assert.equal(queries, 0, "no policy, token, receipt or Attempt history is read or changed");
});

test("env defaults stay aligned with bootstrap config", () => {
  const defaults = envRuntimeKnobDefaults();
  assert.equal(typeof defaults.stallSec, "number");
  assert.equal(typeof defaults.jobTokenMaxRequests, "number");
  assert.equal(typeof defaults.provisionTimeoutSec, "number");
});


test("unlimited bootstrap respects explicit layers and frozen historical limits", () => {
  const unlimited = { ...env, jobTokenMaxRequests: 0 };
  const defaults = resolveRuntimeKnobs({ jobType: "audit", env: unlimited });
  assert.equal(defaults.jobTokenMaxRequests, 0);
  assert.equal(jobTokenQuotaExhausted(1_000_001, defaults.jobTokenMaxRequests), false);
  for (const layer of ["platform", "project", "role", "job"] as const) {
    const limited = resolveRuntimeKnobs({ jobType: "audit", env: unlimited, [layer]: { jobTokenMaxRequests: 7 } });
    assert.equal(limited.jobTokenMaxRequests, 7);
    assert.equal(limited.sources.jobTokenMaxRequests, layer);
    assert.equal(jobTokenQuotaExhausted(7, limited.jobTokenMaxRequests), true);
  }
  const old = freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "audit", env }));
  resolveRuntimeKnobs({ jobType: "audit", env: unlimited });
  assert.equal(frozenRuntimeKnobsFromSnapshot({ runtime_knobs: old })?.job_token_max_requests, 500);
});

test("#1618 dispatch budget preflight rejects malformed snapshots before DB IO and classifies valid policies", async () => {
  const {
    ensureDispatchGatewayRequestBudget,
    GatewayRequestBudgetError,
    hasValidFrozenGatewayRequestBudget,
  } = await import("./gateway-request-policy.js");
  const validKnobs = freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "audit", env }));
  assert.equal(hasValidFrozenGatewayRequestBudget({ agent_cli: "pi", pi_extensions: [], runtime_knobs: validKnobs }), true);
  assert.equal(hasValidFrozenGatewayRequestBudget({ agent_cli: "dsh", runtime_knobs: validKnobs }), true);
  assert.equal(hasValidFrozenGatewayRequestBudget({ agent_cli: "claude-code", runtime_knobs: validKnobs }), false);
  assert.equal(hasValidFrozenGatewayRequestBudget({ agent_cli: "pi", pi_extensions: [] }), false);
  assert.equal(hasValidFrozenGatewayRequestBudget(null), false);

  let transactions = 0;
  const noDb = {
    begin: async () => { transactions += 1; assert.fail("malformed snapshot must fail before opening DB transaction"); },
  } as unknown as Parameters<typeof ensureDispatchGatewayRequestBudget>[0];
  await assert.rejects(
    ensureDispatchGatewayRequestBudget(noDb, {
      jobId: "job-fixture",
      attemptId: "attempt-fixture",
      snapshot: { agent_cli: "pi", pi_extensions: [] },
    }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayRequestBudgetError);
      assert.equal(error.code, "GATEWAY_REQUEST_BUDGET_INVALID");
      assert.deepEqual(error.missing_fields, ["agent_snapshot_json.runtime_knobs"]);
      return true;
    },
  );
  assert.equal(transactions, 0);
});
