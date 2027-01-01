import { validateNativeProviderStructure } from "./platform-upgrade-preflight-environment.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {createCipheriv} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "./schema-version.js";
import { PREFLIGHT_SCHEMA, type PreflightSnapshot } from "./platform-upgrade-preflight-contract.js";
import { validatePlatformUpgradeSnapshot, validatePlatformUpgradeConfiguration } from "./platform-upgrade-preflight.js";
import {
  GLOBAL_ONLY_RULE_KEYS,
  KNOWN_GLOBAL_RULE_KEYS,
  KNOWN_PROJECT_RULE_KEYS,
  KNOWN_RULE_KEYS,
  PROJECT_ONLY_RULE_KEYS,
  SHARED_RULE_KEYS,
  StoredProjectConfig,
} from "./settings-validation.js";
import { GATEWAY_USAGE_AWAITING_VERIFICATION_SQL } from "./domains/job-attempt/gateway-usage-evidence.js";

const projectId = "11111111-1111-4111-8111-111111111111";
const roleId = "22222222-2222-4222-8222-222222222222";
const configId = "33333333-3333-4333-8333-333333333333";
function fixture(): PreflightSnapshot {
  return {
    schema: PREFLIGHT_SCHEMA, database_schema_version: SCHEMA_VERSION, target_schema_version: SCHEMA_VERSION,
    environment: { AGENT_MODE: "fake" },
    global_settings: [{ id: "global", rules_json: {}, runtime_registry_channel: "github" }],
    projects: [{ id: projectId, config_json: { skill_source_allowlist_configured: true } }],
    agent_roles: [{ id: roleId, name: "audit", kind: "role", project_id: null }],
    role_configs: [{ id: configId, role_id: roleId, project_id: null, agent_cli: "pi" }],
    role_config_files: [], runtime_images: [], runtime_image_versions: [], credentials: [],
  };
}
function codes(snapshot: PreflightSnapshot): string[] {
  return validatePlatformUpgradeSnapshot(snapshot).blocking_errors.map((error) => error.code);
}

test("quota preflight accepts unlimited defaults and explicit values without migrating stored configuration", () => {
  for (const rules of [{}, { maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: null },
    { maxGlobalJobs: 20, maxJobsPerProject: 5, maxConcurrentProvisioning: 2 }]) {
    const snapshot = fixture();
    snapshot.global_settings[0].rules_json = rules;
    snapshot.projects[0].config_json = { rules: { maxConcurrentJobs: 0 } };
    const before = JSON.stringify(snapshot);
    assert.deepEqual(codes(snapshot), []);
    assert.equal(JSON.stringify(snapshot), before);
  }
  for (const key of ["MAX_GLOBAL_JOBS", "MAX_JOBS_PER_PROJECT", "PROVISION_CONCURRENCY"]) {
    for (const value of ["", "  ", "3"]) {
      const snapshot = fixture(); snapshot.environment[key] = value;
      assert.deepEqual(codes(snapshot), []);
    }
    if (key === "PROVISION_CONCURRENCY") {
      const snapshot = fixture(); snapshot.environment[key] = "unlimited";
      assert.deepEqual(codes(snapshot), []);
    }
    for (const value of ["0", "-1", "1.5", "1001", "private-invalid", ...(key === "PROVISION_CONCURRENCY" ? [] : ["unlimited"])]) {
      const snapshot = fixture(); snapshot.environment[key] = value;
      const result = validatePlatformUpgradeSnapshot(snapshot);
      assert.ok(result.blocking_errors.some(error => error.location === `environment.${key}`));
      assert.equal(JSON.stringify(result).includes("private-invalid"), false);
    }
  }
});
function encryptedFixture(plaintext = "private-credential", key = Buffer.from("a".repeat(64), "hex")) {
  const nonce = Buffer.alloc(12, 3), cipher = createCipheriv("aes-256-gcm", key, nonce);
  return {ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final()]).toString("base64"), nonce: nonce.toString("base64"), auth_tag: cipher.getAuthTag().toString("base64")};
}

test("offline defaults use the complete credential-first resolver and never mutate stored inputs", async () => {
  const snapshot = fixture(), id = "44444444-4444-4444-8444-444444444444";
  snapshot.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
  snapshot.credentials = [{id, kind: "llm_provider", provider: "anthropic", project_id: null, status: "active", agent_cli: "dsh", public_metadata_json: {}, meta_json: {}, settings_config_json: {config: "llm-pi-ai:\n  providers:\n    anthropic:\n      api: anthropic-messages\n      baseURL: https://api.anthropic.com\n      models:\n        - id: model\nagent-default-model:\n  provider: anthropic\n  model: model\n"}, ...encryptedFixture()}];
  snapshot.projects[0].config_json = {enabled_agent_clis: ["pi"], default_credential_id: id, default_model_ref: "model"};
  assert.ok((await validatePlatformUpgradeConfiguration(snapshot)).blocking_errors.some(error => error.code === "PROVIDER_CREDENTIAL_CLI_MISMATCH"));
  const cliMismatch = runCli(JSON.stringify(snapshot));
  assert.equal(cliMismatch.status, 1);
  assert.ok(JSON.parse(cliMismatch.stdout).blocking_errors.some((error: {code: string}) => error.code === "PROVIDER_CREDENTIAL_CLI_MISMATCH"));
  snapshot.projects[0].config_json = {default_agent_cli: "pi", default_credential_id: id, default_model_ref: "model"};
  const before = JSON.stringify(snapshot);
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, true); // preference is not a hard CLI restriction
  assert.equal(JSON.stringify(snapshot), before);
  snapshot.credentials[0].public_metadata_json = { max_concurrent: 0 };
  const pausedCapacity = await validatePlatformUpgradeConfiguration(snapshot);
  assert.equal(pausedCapacity.ok, true, "offline configuration validation does not reject a temporary capacity pause");
  assert.ok(pausedCapacity.not_checked.includes("live_credential_capacity"));
  snapshot.credentials[0].public_metadata_json = {};
  snapshot.credentials[0].status = "disabled";
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, false);
  snapshot.credentials[0].status = "active";
  snapshot.projects[0].config_json = {default_credential_id: id, default_model_ref: "missing-model"};
  assert.ok((await validatePlatformUpgradeConfiguration(snapshot)).blocking_errors.some(error => error.code === "PROVIDER_CREDENTIAL_NO_MATCH"));
  assert.ok((await validatePlatformUpgradeConfiguration(snapshot)).not_checked.includes("historical_job_snapshots"));
});

test("projects without an account or model default retain future Job selection, and default resolution stays scoped", async () => {
  const snapshot = fixture(); snapshot.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
  const credential = (id: string, extra = {}) => ({id, kind: "llm_provider", provider: "anthropic", project_id: null, status: "active", agent_cli: "pi", public_metadata_json: {}, meta_json: {}, settings_config_json: {providers: {deepsonar: {models: [{id: "model"}]}}}, ...encryptedFixture(), ...extra});
  const first = "44444444-4444-4444-8444-444444444444", second = "55555555-5555-4555-8555-555555555555";
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, true);
  snapshot.credentials = [credential(first), credential(second)];
  snapshot.projects[0].config_json = {enabled_credential_ids: [first, second], default_agent_cli: "pi"};
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, true);
  snapshot.projects[0].config_json = {};
  snapshot.role_configs[0].model = "model";
  assert.ok((await validatePlatformUpgradeConfiguration(snapshot)).blocking_errors.some(error => error.code === "PROVIDER_CREDENTIAL_MULTI_MATCH"));
  snapshot.credentials[1].status = "disabled";
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, true);
  snapshot.credentials[1].status = "active";
  const otherProject = "66666666-6666-4666-8666-666666666666";
  snapshot.projects.push({id: otherProject, config_json: {}});
  snapshot.credentials[1].project_id = otherProject;
  // The other project has both accounts, so assert the first project has no ambiguity.
  let result = await validatePlatformUpgradeConfiguration(snapshot);
  assert.equal(result.blocking_errors.some(error => error.location === "projects[0].config_json"), false);
  snapshot.credentials[0].status = "disabled";
  result = await validatePlatformUpgradeConfiguration(snapshot);
  assert.ok(result.blocking_errors.some(error => error.location === "projects[0].config_json" && error.code === "PROVIDER_CREDENTIAL_NO_MATCH"));
});

test("offline GCM authenticates stored credentials without reporting key, plaintext or ciphertext", async () => {
  const snapshot = fixture(); snapshot.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
  snapshot.credentials = [{id: "44444444-4444-4444-8444-444444444444", kind: "llm_provider", provider: "anthropic", project_id: null, status: "disabled", agent_cli: "pi", public_metadata_json: {}, meta_json: {}, settings_config_json: {}, ...encryptedFixture()}];
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, true);
  for (const change of [{auth_tag: Buffer.alloc(16).toString("base64")}, {nonce: ""}, {ciphertext: "broken-private-value"}]) {
    const bad = structuredClone(snapshot); Object.assign(bad.credentials[0], change);
    const result = await validatePlatformUpgradeConfiguration(bad);
    assert.ok(result.blocking_errors.some(error => error.code === "CREDENTIAL_DECRYPTION_FAILED"));
    const output = JSON.stringify(result);
    for (const value of ["private-credential", "broken-private-value", snapshot.environment.DEEPSONAR_MASTER_KEY, String(snapshot.credentials[0].ciphertext)]) assert.equal(output.includes(value), false);
  }
  snapshot.environment.DEEPSONAR_MASTER_KEY = "b".repeat(64);
  assert.ok((await validatePlatformUpgradeConfiguration(snapshot)).blocking_errors.some(error => error.code === "CREDENTIAL_DECRYPTION_FAILED"));
  snapshot.database_schema_version = SCHEMA_VERSION - 1;
  const crossSchema = await validatePlatformUpgradeConfiguration(snapshot);
  assert.ok(crossSchema.blocking_errors.some(error => error.code === "DATABASE_SCHEMA_MISMATCH"));
  assert.ok(crossSchema.blocking_errors.some(error => error.code === "CREDENTIAL_DECRYPTION_FAILED"));
  snapshot.database_schema_version = SCHEMA_VERSION;
  snapshot.environment.DEEPSONAR_MASTER_KEY_FILE = "/run/secrets/master";
  snapshot.host_files = [{key: "DEEPSONAR_MASTER_KEY_FILE", path: "/run/secrets/master", exists: true, regular_file: true, readable: true, read_only: true, mode: 0o600}];
  snapshot.master_key_file_content = "a".repeat(64) + "\n";
  assert.equal((await validatePlatformUpgradeConfiguration(snapshot)).ok, true); // FILE wins over wrong inline key
  const cliSuccess = runCli(JSON.stringify(snapshot));
  assert.equal(cliSuccess.status, 0);
  snapshot.credentials[0].auth_tag = Buffer.alloc(16).toString("base64");
  const cliFailure = runCli(JSON.stringify(snapshot));
  assert.equal(cliFailure.status, 1);
  assert.ok(JSON.parse(cliFailure.stdout).blocking_errors.some((error: {code: string}) => error.code === "CREDENTIAL_DECRYPTION_FAILED"));
  for (const secret of ["private-credential", snapshot.master_key_file_content.trim(), String(snapshot.credentials[0].ciphertext)]) assert.equal((cliSuccess.stdout + cliSuccess.stderr + cliFailure.stdout + cliFailure.stderr).includes(secret), false);
  for (const invalid of [undefined, "", "private-invalid-format"]) {
    snapshot.master_key_file_content = invalid;
    assert.ok((await validatePlatformUpgradeConfiguration(snapshot)).blocking_errors.some(error => error.code === "CREDENTIAL_MASTER_KEY_INVALID"));
  }
});

test("existing credential encrypt/decrypt API preserves hex and base64 key compatibility", () => {
  for (const key of ["a".repeat(64), Buffer.from("a".repeat(64), "hex").toString("base64"), Buffer.from("a".repeat(64), "hex").toString("base64").replace(/=+$/, "")]) {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "const {encryptSecret,decryptSecret}=await import('./src/credentials.ts'); if(decryptSecret(encryptSecret('private-roundtrip'))!=='private-roundtrip')process.exit(1);"], {cwd: fileURLToPath(new URL("../", import.meta.url)), env: {...process.env, DEEPSONAR_OFFLINE_PREFLIGHT: "1", DEEPSONAR_MASTER_KEY: key, DEEPSONAR_MASTER_KEY_FILE: ""}, encoding: "utf8"});
    assert.equal(child.status, 0, "runtime crypto API roundtrip failed");
    assert.equal((child.stdout + child.stderr).includes("private-roundtrip"), false);
  }
});

test("current project marker and canonical role defaults pass without a database", () => {
  assert.deepEqual(codes(fixture()), []);
});
test("target and database schemas are independently checked against target code", () => {
  const snapshot = fixture(); snapshot.database_schema_version = SCHEMA_VERSION - 1;
  snapshot.target_schema_version = SCHEMA_VERSION + 1;
  assert.deepEqual(codes(snapshot), ["DATABASE_SCHEMA_MISMATCH", "TARGET_SCHEMA_MISMATCH"]);
});
test("unknown and removed structured fields are never stripped into a successful preflight", () => {
  for (const value of [{ enabled_agent_clis: ["codex"] }, { role_runtime_images: {} }, { unexpected: true }, { roles: { enabled: ["audit"] } }]) {
    const snapshot = fixture(); snapshot.projects[0].config_json = value;
    assert.ok(codes(snapshot).includes("INVALID_PROJECT_CONFIG"));
  }
  const snapshot = fixture(); snapshot.role_configs[0].pi_extensions = [];
  assert.ok(codes(snapshot).includes("UNKNOWN_OR_REMOVED_FIELD"));
});
test("canonical role validators reject protected env, malformed module selectors, knobs and config-file secrets", () => {
  for (const fields of [
    { env_vars_json: { HOME: "/tmp" } }, { modules_json: ["not-a-selector"] },
    { runtime_knobs_json: { stall_sec: 3 } }, { sandbox_limits_json: { privileged: true } },
    { context_window_tokens: 4 },
  ]) {
    const snapshot = fixture(); Object.assign(snapshot.role_configs[0], fields);
    assert.ok(codes(snapshot).includes("INVALID_ROLE_CONFIG_VALUES"));
  }
  const snapshot = fixture();
  snapshot.role_config_files = [{ role_config_id: configId, path: ".claude/settings.json", content: '{"key":"sk-123456789012345678901234"}' }];
  assert.ok(codes(snapshot).includes("INVALID_ROLE_CONFIG_VALUES"));
});
test("project and global sandbox resources respect platform hard ceiling and fail closed on invalid env", () => {
  const overCeiling = fixture();
  Object.assign(overCeiling.role_configs[0], { project_id: projectId, sandbox_limits_json: { cpu: 64 } });
  assert.ok(codes(overCeiling).includes("INVALID_ROLE_CONFIG_VALUES"));

  const globalWithinCeiling = fixture();
  globalWithinCeiling.environment.DEEPSONAR_SANDBOX_CPU = "2";
  globalWithinCeiling.environment.DEEPSONAR_SANDBOX_MAX_CPU = "4";
  globalWithinCeiling.environment.DEEPSONAR_SANDBOX_MEMORY_MIB = "2048";
  globalWithinCeiling.environment.DEEPSONAR_SANDBOX_MAX_MEMORY_MIB = "4096";
  globalWithinCeiling.environment.DEEPSONAR_SANDBOX_PIDS = "512";
  globalWithinCeiling.environment.DEEPSONAR_SANDBOX_MAX_PIDS = "1024";
  Object.assign(globalWithinCeiling.role_configs[0], {
    sandbox_limits_json: { cpu: 4, memoryMiB: 4096, pidsLimit: 1024 },
  });
  assert.deepEqual(codes(globalWithinCeiling), []);

  const invalidEnv = fixture();
  invalidEnv.environment.DEEPSONAR_SANDBOX_CPU = "4";
  invalidEnv.environment.DEEPSONAR_SANDBOX_MAX_CPU = "2";
  const result = validatePlatformUpgradeSnapshot(invalidEnv);
  assert.equal(result.ok, false);
  assert.ok(
    result.blocking_errors.some(
      (err) => err.code === "INVALID_ENVIRONMENT_VALUE" && err.location === "environment.DEEPSONAR_SANDBOX_MAX_CPU",
    ),
  );
});
test("canonical global rules reject invalid concurrency and removed aliases", () => {
  const snapshot = fixture(); snapshot.global_settings[0].rules_json = { maxGlobalJobs: 0, autoVerifySeverities: ["critical"] };
  assert.ok(codes(snapshot).includes("INVALID_GLOBAL_RULES"));
  assert.ok(codes(snapshot).includes("UNKNOWN_OR_REMOVED_RULE"));
});
test("missing role and project references block instead of dropping configuration", () => {
  const snapshot = fixture(); snapshot.role_configs[0].role_id = "missing";
  assert.ok(codes(snapshot).includes("ROLE_NOT_FOUND"));
  snapshot.role_config_files = [{ role_config_id: "missing", path: "x", content: "" }];
  assert.ok(codes(snapshot).includes("ROLE_CONFIG_NOT_FOUND"));
});
test("credential CLI and provider settings use current validators without decrypting secrets", () => {
  const snapshot = fixture(); snapshot.credentials = [{ id: "credential", kind: "llm_provider", provider: "openai", project_id: null, status: "active", agent_cli: "claude-code", public_metadata_json: {}, settings_config_json: {}, meta_json: {} }];
  assert.ok(codes(snapshot).includes("CREDENTIAL_CLI_INCOMPATIBLE"));
  snapshot.credentials[0].agent_cli = "pi";
  snapshot.credentials[0].settings_config_json = { reasoning: "not-supported" };
  assert.ok(codes(snapshot).includes("INVALID_PROVIDER_SETTINGS"));
});
test("CLI-agnostic llm_provider and gateway credentials with null agent_cli pass preflight while invalid pins or settings fail closed (#1596)", async () => {
  const gatewayId = "44444444-4444-4444-8444-444444444444";
  const gatewaySnapshot = fixture();
  gatewaySnapshot.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
  gatewaySnapshot.credentials = [{
    id: gatewayId,
    kind: "llm_provider",
    provider: "gateway",
    project_id: null,
    status: "active",
    agent_cli: null,
    public_metadata_json: {
      base_url: "https://gateway.example.com",
      default_model: "group/security",
      enabled_models: ["group/security"],
      gateway_vendor: "generic",
      model_selection_mode: "allowlist",
    },
    settings_config_json: {},
    meta_json: {},
    ...encryptedFixture(),
  }];
  gatewaySnapshot.projects[0].config_json = { enabled_agent_clis: ["pi"] };
  assert.deepEqual(codes(gatewaySnapshot), []);
  assert.equal((await validatePlatformUpgradeConfiguration(gatewaySnapshot)).ok, true);

  // Explicit default credential/model pointing to unified gateway resolves without CLI pin.
  gatewaySnapshot.projects[0].config_json = {
    enabled_agent_clis: ["pi", "dsh"],
    default_credential_id: gatewayId,
    default_model_ref: "group/security",
  };
  assert.equal((await validatePlatformUpgradeConfiguration(gatewaySnapshot)).ok, true);

  // Unified gateway must fail closed if pinned to a single CLI.
  const pinnedGateway = structuredClone(gatewaySnapshot);
  pinnedGateway.credentials[0].agent_cli = "pi";
  assert.deepEqual(codes(pinnedGateway), ["CREDENTIAL_CLI_INCOMPATIBLE"]);

  const retiredPinnedGateway = structuredClone(gatewaySnapshot);
  retiredPinnedGateway.credentials[0].agent_cli = "claude-code";
  assert.ok(codes(retiredPinnedGateway).includes("INVALID_AGENT_CLI"));
  assert.ok(codes(retiredPinnedGateway).includes("CREDENTIAL_CLI_INCOMPATIBLE"));

  // Single-protocol CLI-agnostic credential (agent_cli = null) passes when settings are valid
  // and fails closed on empty-string agent_cli or malformed settings_config_json.
  const cliAgnosticOpenAi = fixture();
  cliAgnosticOpenAi.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
  cliAgnosticOpenAi.credentials = [{
    id: "55555555-5555-4555-8555-555555555555",
    kind: "llm_provider",
    provider: "openai",
    project_id: null,
    status: "active",
    agent_cli: null,
    public_metadata_json: {},
    settings_config_json: {},
    meta_json: {},
    ...encryptedFixture(),
  }];
  assert.deepEqual(codes(cliAgnosticOpenAi), []);
  assert.equal((await validatePlatformUpgradeConfiguration(cliAgnosticOpenAi)).ok, true);

  const invalidNullCliSettings = structuredClone(cliAgnosticOpenAi);
  invalidNullCliSettings.credentials[0].settings_config_json = { context_window_tokens: 100 };
  assert.deepEqual(codes(invalidNullCliSettings), ["INVALID_PROVIDER_SETTINGS"]);

  const emptyStringCli = structuredClone(cliAgnosticOpenAi);
  emptyStringCli.credentials[0].agent_cli = "";
  assert.ok(codes(emptyStringCli).includes("INVALID_AGENT_CLI"));
  assert.ok(codes(emptyStringCli).includes("CREDENTIAL_CLI_INCOMPATIBLE"));
});
test("input values and attacker-controlled keys never appear in errors", () => {
  const snapshot = fixture(); const secret = "secret-marker-that-must-not-leak";
  snapshot.role_configs[0].env_vars_json = { [secret]: secret };
  snapshot.projects[0].config_json = { [secret]: secret };
  assert.equal(JSON.stringify(validatePlatformUpgradeSnapshot(snapshot)).includes(secret), false);
});

const cli = fileURLToPath(new URL("./platform-upgrade-preflight-cli.ts", import.meta.url));
const scheduler = fileURLToPath(new URL("..", import.meta.url));
function runCli(input: string, cwd = scheduler) {
  // Resolve tsx from the Scheduler workspace, even when testing .env isolation.
  const loader = new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href;
  return spawnSync(process.execPath, ["--import", loader, cli], { cwd, input, encoding: "utf8", timeout: 30_000 });
}
test("CLI is JSON-only, nonzero on invalid config, and suppresses raw bootstrap warnings", () => {
  const snapshot = fixture(); snapshot.environment.DEEPSONAR_HUB_MAX_ROUNDS = "secret-invalid-number";
  const run = runCli(JSON.stringify(snapshot));
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout.includes("secret-invalid-number"), false);
  const result = JSON.parse(run.stdout);
  assert.equal(result.ok, false);
  assert.ok(result.blocking_errors.some((error: { code: string }) => error.code === "INVALID_BOOTSTRAP_VALUE"));
});
test("CLI ignores .env and inherited secrets; malformed JSON returns sanitized blocking JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-preflight-"));
  try {
    writeFileSync(join(dir, ".env"), "AGENT_MODE=unsupported\nDEEPSONAR_HUB_MAX_ROUNDS=secret\n");
    const good = runCli(JSON.stringify(fixture()), dir);
    assert.equal(good.status, 0, good.stderr + good.stdout);
    assert.equal(JSON.parse(good.stdout).ok, true);
    assert.equal(readFileSync(join(dir, ".env"), "utf8").includes("AGENT_MODE=unsupported"), true);
    const bad = runCli('{"secret":"never-echo-this"');
    assert.equal(bad.status, 1);
    assert.equal(bad.stderr, "");
    assert.equal(bad.stdout.includes("never-echo-this"), false);
    assert.equal(JSON.parse(bad.stdout).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("offline validator leaves the entire input snapshot unchanged", () => {
  const snapshot = fixture();
  snapshot.credentials = [{ id: "credential", kind: "llm_provider", provider: "anthropic", project_id: null, status: "active", agent_cli: "pi", public_metadata_json: {}, settings_config_json: { providers: { deepsonar: { models: [{ id: "example-model" }] } } }, meta_json: {} }];
  const before = structuredClone(snapshot);
  validatePlatformUpgradeSnapshot(snapshot);
  assert.deepEqual(snapshot, before);
});
test("offline local dependency graph never imports DB, routes, core or schema initialization", () => {
  const seen = new Set<string>();
  function visit(file: URL) {
    if (seen.has(file.href)) return;
    seen.add(file.href);
    assert.doesNotMatch(file.pathname, /\/(?:db|core|schema-rebuild|schema-rebuild-cli)\.ts$|\/routes\.ts$/);
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\binitSchema\s*\(/);
    // Type-only edges are erased and cannot initialize database modules.
    const runtimeSource = source.replace(/import\s+type\b[\s\S]*?from\s*["'][^"']+["'];?/g, "");
    for (const match of runtimeSource.matchAll(/(?:from\s*|import\s*\()\s*["'](\.[^"']+\.js)["']/g)) {
      visit(new URL(match[1].replace(/\.js$/, ".ts"), file));
    }
  }
  visit(new URL("./platform-upgrade-preflight.ts", import.meta.url));
});

test("offline environment semantics reject malformed URLs, enums and key encodings without echoing secrets", () => {
  for (const [key, value] of Object.entries({ DATABASE_URL: "https://secret.invalid", OPEN_SANDBOX_DOMAIN: "host/path", BLOB_STORE: "unexpected", BLOB_S3_FORCE_PATH_STYLE: "typo", DEEPSONAR_MASTER_KEY: "secret-invalid-key", DEEPSONAR_API_SANDBOX_URL: "file:///private" })) {
    const snapshot = fixture(); snapshot.environment[key] = value;
    const report = validatePlatformUpgradeSnapshot(snapshot);
    assert.ok(report.blocking_errors.some(error => error.code === "INVALID_ENVIRONMENT_VALUE"));
    assert.ok(!JSON.stringify(report).includes(value));
  }
});
test("required mounted master key needs matching read-only readable regular-file evidence", () => {
  const snapshot = fixture(); snapshot.environment.DEEPSONAR_MASTER_KEY_FILE = "/run/secrets/master";
  assert.ok(codes(snapshot).includes("REQUIRED_HOST_FILE_UNVERIFIED"));
  const evidence = {key: "DEEPSONAR_MASTER_KEY_FILE", path: "/run/secrets/master", exists: true, regular_file: true, readable: true, read_only: true, mode: 0o600};
  snapshot.host_files = [evidence]; assert.deepEqual(codes(snapshot), []);
  for (const change of [{exists: false}, {regular_file: false}, {readable: false}, {read_only: false}, {mode: 0o666}, {path: "/other"}]) {
    snapshot.host_files = [{...evidence, ...change}];
    assert.ok(codes(snapshot).includes("REQUIRED_HOST_FILE_UNVERIFIED"));
  }
  snapshot.host_files = [{...evidence, mode: 0o777, permission_model: "windows_acl", private_acl: true}];
  assert.deepEqual(codes(snapshot), []);
  for (const change of [{private_acl: false}, {private_acl: undefined}, {readable: false}, {read_only: false}]) {
    snapshot.host_files = [{...evidence, mode: 0o777, permission_model: "windows_acl", private_acl: true, ...change}];
    assert.ok(codes(snapshot).includes("REQUIRED_HOST_FILE_UNVERIFIED"));
  }
});

test("provider extensions are preserved while known malformed native fields fail", () => {
  const settings = { providers: { vendor: { baseUrl: "https://api.example.test/v1", models: [{id: "model"}], vendorExtension: { future: true } } }, arbitraryNativeExtension: [1, 2] };
  const original = structuredClone(settings);
  assert.equal(validateNativeProviderStructure(settings), true);
  assert.deepEqual(settings, original);
  for (const invalid of [{ env: [] }, {env: {API_KEY: 3}}, {env: {OPENAI_BASE_URL: "file:///secret"}}, {providers: {vendor: null}}, {providers: {vendor: {baseUrl: "bad", models: []}}}, {options: {baseURL: 5}}]) assert.equal(validateNativeProviderStructure(invalid), false);
});

test("credential-first defaults distinguish absent and empty allowlist and permit CLI preferences", () => {
  const snapshot = fixture();
  const id = "44444444-4444-4444-8444-444444444444";
  snapshot.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
  snapshot.role_configs[0].agent_cli = null;
  snapshot.credentials = [{ id, kind: "llm_provider", provider: "anthropic", project_id: null, status: "active", agent_cli: "dsh", public_metadata_json: {}, settings_config_json: { config: "llm-pi-ai:\n  providers:\n    anthropic:\n      api: anthropic-messages\n      baseURL: https://api.anthropic.com\n      models:\n        - id: example-model\nagent-default-model:\n  provider: anthropic\n  model: example-model\n" }, meta_json: {} }];
  const settings = {default_credential_id: id, default_agent_cli: "pi", default_model_ref: "example-model"};
  snapshot.projects[0].config_json = settings;
  assert.deepEqual(codes(snapshot), []);
  snapshot.projects[0].config_json = {...settings, enabled_credential_ids: []};
  assert.ok(codes(snapshot).includes("DEFAULT_CREDENTIAL_OUTSIDE_ALLOWLIST"));
  snapshot.projects[0].config_json = settings; snapshot.credentials[0].status = "disabled";
  assert.ok(codes(snapshot).includes("PROJECT_CREDENTIAL_UNAVAILABLE"));
});

test("preflight uses canonical Pi route and DSH model resolution", () => {
  for (const [agent_cli, settings_config_json, model] of [
    ["pi", { providers: { deepsonar: { models: [{ id: "example-model" }] } } }, "deepsonar/example-model"],
    ["dsh", { config: "llm-pi-ai:\n  providers:\n    anthropic:\n      api: anthropic-messages\n      baseURL: https://api.anthropic.com\n      models:\n        - id: example-model\nagent-default-model:\n  provider: anthropic\n  model: example-model\n" }, "example-model"],
  ] as const) {
    const snapshot = fixture(); const id = "44444444-4444-4444-8444-444444444444";
    snapshot.environment.DEEPSONAR_MASTER_KEY = "a".repeat(64);
    snapshot.credentials = [{id, kind: "llm_provider", provider: "anthropic", project_id: null, status: "active", agent_cli, public_metadata_json: {}, meta_json: {}, settings_config_json}];
    snapshot.projects[0].config_json = {default_credential_id: id, default_model_ref: model};
    assert.deepEqual(codes(snapshot), []);
  }
});

test("preflight ROW_KEYS covers every full-row schema column including dispatch fairness state (#1538)", () => {
  const schemaSql = readFileSync(new URL("../../../database/schema.sql", import.meta.url), "utf8");
  const parseTableColumns = (table: string): string[] => {
    const match = schemaSql.match(new RegExp(`CREATE TABLE(?: IF NOT EXISTS)? ${table}\\s*\\(([\\s\\S]*?)\\n\\);`));
    assert.ok(match, `expected CREATE TABLE ${table} in database/schema.sql`);
    const columns: string[] = [];
    let depth = 0;
    for (const raw of match[1].split(/\r?\n/)) {
      const line = raw.replace(/--.*$/, "").trim();
      if (line && depth === 0 && !/^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i.test(line)) {
        const col = /^"?([a-z_][a-z0-9_]*)"?\s+[a-z]/i.exec(line);
        if (col) columns.push(col[1]);
      }
      for (const ch of line) {
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
      }
    }
    return columns;
  };

  // Explicit regression for the 7 dispatch fairness columns that broke v0.7.4 -> v0.7.6 preflight.
  const snapshot = fixture();
  Object.assign(snapshot.global_settings[0], {
    transfer_instance_id: "bf4e70ed-b107-4729-a65c-2432bd80e620",
    dispatch_service_sequence: 42,
    dispatch_scan_served: 1,
    dispatch_scan_project_id: projectId,
  });
  Object.assign(snapshot.projects[0], {
    dispatch_last_served: 41,
    dispatch_scan_priority: 5,
    dispatch_scan_created_at: "2026-12-12T00:00:00Z",
    dispatch_scan_job_id: "77777777-7777-4777-8777-777777777777",
  });
  assert.deepEqual(codes(snapshot), []);

  // Every full-row to_jsonb(t) table in CONFIG_SNAPSHOT_SQL must stay aligned with database/schema.sql.
  const fullRowTables = ["global_settings", "projects", "agent_roles", "role_configs", "role_config_files"] as const;
  for (const table of fullRowTables) {
    const checkSnap = fixture();
    const baseRow: Record<string, unknown> = checkSnap[table][0] ?? {
      id: "88888888-8888-4888-8888-888888888888",
      role_config_id: configId,
      path: "AGENTS.md",
      content: "ok",
      content_sha256: "a".repeat(64),
    };
    const row: Record<string, unknown> = { ...baseRow };
    for (const column of parseTableColumns(table)) {
      if (!(column in row)) row[column] = null;
    }
    checkSnap[table] = [row];
    const unknownErrors = validatePlatformUpgradeSnapshot(checkSnap).blocking_errors
      .filter((error) => error.code === "UNKNOWN_OR_REMOVED_FIELD" && error.location === `${table}[0]`);
    assert.deepEqual(unknownErrors, [], `${table} ROW_KEYS drifted from database/schema.sql`);

    // Fail-closed guard: genuine unknown/removed columns must still be rejected.
    const badSnap = fixture();
    badSnap[table] = [{ ...row, legacy_removed_column: true }];
    assert.ok(
      validatePlatformUpgradeSnapshot(badSnap).blocking_errors
        .some((error) => error.code === "UNKNOWN_OR_REMOVED_FIELD" && error.location === `${table}[0]`),
      `${table} must still reject unknown columns`,
    );
  }
});

test("preflight accepts all canonical global/project rules and stored project config fields while failing closed on scope or value violations", () => {
  const validGlobalRules: Record<string, unknown> = {
    minVerifySeverity: "high",
    maxFollowupsPerJob: 3,
    maxFollowupDepth: 2,
    maxAutoRetries: 1,
    maxVerificationRounds: 2,
    maxNoProgressRounds: 2,
    auditTimeoutSec: 1800,
    verifyTimeoutSec: 900,
    stallSec: 600,
    jobTokenMaxRequests: 200,
    shellCommandTimeoutSec: 300,
    hubEnabled: true,
    maxHubRounds: "unlimited",
    maxIntentsPerDecision: 4,
    allowEgress: false,
    maxGlobalJobs: 10,
    maxJobsPerProject: 4,
    maxConcurrentProvisioning: 2,
    maxConcurrentByProvider: { anthropic: 2 },
    maxConcurrentByAgentCli: { pi: 2, dsh: 1 },
    provisionTimeoutSec: 180,
    knowledge_retirement_enabled_at: "2026-01-01T00:00:00.000Z",
    knowledge_retirement_negative_tasks: 5,
    knowledge_retirement_idle_days: 365,
    knowledge_retirement_grace_days: 30,
    traffic_audit_retention_days: 30,
    verification_escalation: { v: 1, policy_gap_promote_threshold: 5 },
  };
  const validProjectRules: Record<string, unknown> = {
    minVerifySeverity: "medium",
    maxFollowupsPerJob: 2,
    maxFollowupDepth: 1,
    maxAutoRetries: 1,
    maxVerificationRounds: 1,
    maxNoProgressRounds: 2,
    auditTimeoutSec: 1200,
    verifyTimeoutSec: 600,
    stallSec: 300,
    jobTokenMaxRequests: 100,
    shellCommandTimeoutSec: 600,
    hubEnabled: true,
    maxHubRounds: 12,
    maxIntentsPerDecision: 3,
    allowEgress: true,
    maxConcurrentJobs: 2,
  };
  // Verify the representative sets cover every single declared rule key.
  assert.deepEqual(Object.keys(validGlobalRules).sort(), [...KNOWN_GLOBAL_RULE_KEYS].sort());
  assert.deepEqual(Object.keys(validProjectRules).sort(), [...KNOWN_PROJECT_RULE_KEYS].sort());

  const snapshot = fixture();
  snapshot.global_settings[0].rules_json = validGlobalRules;
  snapshot.projects[0].config_json = {
    rules: validProjectRules,
    skill_source_allowlist_configured: true,
    target_environment: { software: "nginx", version: "1.24.0" },
    knowledge_retirement: { idle_days: 90, negative_tasks: 3, enabled_at: "2026-01-01T00:00:00.000Z" },
  };
  const before = JSON.stringify(snapshot);
  assert.deepEqual(codes(snapshot), []);
  assert.equal(JSON.stringify(snapshot), before);

  // Global-only rules must still fail closed inside project rules.
  for (const globalOnlyKey of GLOBAL_ONLY_RULE_KEYS) {
    const bad = fixture();
    bad.projects[0].config_json = { rules: { [globalOnlyKey]: validGlobalRules[globalOnlyKey] } };
    assert.ok(codes(bad).includes("INVALID_PROJECT_CONFIG"), `project rules must reject global-only key ${globalOnlyKey}`);
  }
  // Project-only rules must still fail closed inside global rules.
  for (const projectOnlyKey of PROJECT_ONLY_RULE_KEYS) {
    const bad = fixture();
    bad.global_settings[0].rules_json = { [projectOnlyKey]: validProjectRules[projectOnlyKey] };
    assert.ok(codes(bad).includes("INVALID_GLOBAL_RULES"), `global rules must reject project-only key ${projectOnlyKey}`);
  }
  // Out-of-bounds and unknown rule/project keys must still fail closed.
  const outOfBounds = fixture();
  outOfBounds.global_settings[0].rules_json = { shellCommandTimeoutSec: 1 };
  assert.ok(codes(outOfBounds).includes("INVALID_GLOBAL_RULES"));

  const unknownRule = fixture();
  unknownRule.global_settings[0].rules_json = { unknownFutureRule: 1 };
  assert.ok(codes(unknownRule).includes("UNKNOWN_OR_REMOVED_RULE"));

  for (const invalidProjectConfig of [
    { target_environment: { software: "" } },
    { target_environment: { software: "nginx", extra: "bad" } },
    { knowledge_retirement: { grace_days: 7 } },
    { knowledge_retirement: { knowledge_retirement_grace_days: 7 } },
    { knowledge_retirement: { idle_days: 0 } },
  ]) {
    const bad = fixture();
    bad.projects[0].config_json = invalidProjectConfig;
    assert.ok(codes(bad).includes("INVALID_PROJECT_CONFIG"), JSON.stringify(invalidProjectConfig));
  }
});

test("structural CI guard: preflight rules, stored project config, and deploy drain SQL stay single-source", async () => {
  // 1. Disjointness & completeness of rule key partitions in settings-validation.ts.
  for (const key of GLOBAL_ONLY_RULE_KEYS) {
    assert.equal(SHARED_RULE_KEYS.has(key), false, `${key} must not be in both SHARED_RULE_KEYS and GLOBAL_ONLY_RULE_KEYS`);
    assert.equal(PROJECT_ONLY_RULE_KEYS.has(key), false, `${key} must not be in both GLOBAL_ONLY_RULE_KEYS and PROJECT_ONLY_RULE_KEYS`);
  }
  for (const key of PROJECT_ONLY_RULE_KEYS) {
    assert.equal(SHARED_RULE_KEYS.has(key), false, `${key} must not be in both SHARED_RULE_KEYS and PROJECT_ONLY_RULE_KEYS`);
  }

  // 2. Every stored property of interface ProjectRules in core.ts must exist in KNOWN_RULE_KEYS.
  const coreSource = readFileSync(new URL("./core.ts", import.meta.url), "utf8");
  const projectRulesMatch = coreSource.match(/export interface ProjectRules \{([\s\S]*?)\n\}/);
  assert.ok(projectRulesMatch, "expected export interface ProjectRules in apps/scheduler/src/core.ts");
  const computedOnlyProjectRuleFields = new Set(["maxConcurrentJobsSource"]);
  const coreRuleKeys = [...projectRulesMatch[1].matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\??\s*:/gm)]
    .map((m) => m[1])
    .filter((key) => !computedOnlyProjectRuleFields.has(key));
  assert.ok(coreRuleKeys.length >= 20, "ProjectRules field parser must capture stored rule fields");
  for (const key of coreRuleKeys) {
    assert.ok(KNOWN_RULE_KEYS.has(key), `ProjectRules.${key} is missing from KNOWN_RULE_KEYS in settings-validation.ts`);
  }

  // 3. preflight must not hardcode a duplicated RULE_KEYS set; routes must reuse ProjectEnvironmentBody SSOT.
  const preflightSource = readFileSync(new URL("./platform-upgrade-preflight.ts", import.meta.url), "utf8");
  assert.doesNotMatch(preflightSource, /\bconst\s+RULE_KEYS\s*=/, "platform-upgrade-preflight.ts must import KNOWN_RULE_KEYS from settings-validation.ts");
  assert.ok(Object.hasOwn(StoredProjectConfig.shape, "target_environment"));
  assert.ok(Object.hasOwn(StoredProjectConfig.shape, "knowledge_retirement"));
  const projectTaskRoutes = readFileSync(new URL("./domains/project-task/routes.ts", import.meta.url), "utf8");
  assert.doesNotMatch(projectTaskRoutes, /\bconst\s+ProjectEnvironmentBody\s*=/, "project-task/routes.ts must import ProjectEnvironmentBody from settings-validation.ts");

  // 4. Deploy host awaiting-usage SQL must stay identical to scheduler SSOT and have no raw unknown_effect_attempts copies.
  const deployUpgrade = await import(new URL("../../../deploy/platform-upgrade.mjs", import.meta.url).href) as {
    GATEWAY_USAGE_AWAITING_VERIFICATION_SQL: string;
    PLATFORM_CLAIMS_SNAPSHOT_SQL: string;
  };
  const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim();
  assert.equal(
    normalizeSql(deployUpgrade.GATEWAY_USAGE_AWAITING_VERIFICATION_SQL),
    normalizeSql(GATEWAY_USAGE_AWAITING_VERIFICATION_SQL),
    "deploy/platform-upgrade.mjs GATEWAY_USAGE_AWAITING_VERIFICATION_SQL drifted from gateway-usage-evidence.ts",
  );
  assert.match(deployUpgrade.PLATFORM_CLAIMS_SNAPSHOT_SQL, /NOT EXISTS\s*\(\s*SELECT 1 FROM job_usage_ledger l/i);
  for (const rel of ["../../../deploy/platform-upgrade-maintenance-host.mjs", "../../../deploy/platform-upgrade-host.mjs"]) {
    const source = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(
      source,
      /SELECT count\(\*\) FROM job_attempt_effects WHERE status\s*=\s*'unknown'/i,
      `${rel} must reuse PLATFORM_CLAIMS_SNAPSHOT_SQL instead of raw unfiltered unknown count`,
    );
  }
});
