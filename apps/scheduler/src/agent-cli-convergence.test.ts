import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AgentCliWriteSchema,
  AgentRuntimeProfile,
  CURRENT_AGENT_CLIS,
  leftoverAgentCliMigrationHint,
  rejectNonCurrentAgentCli,
} from "@deepsonar/shared-types";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "@deepsonar/runtime-sandbox";
import { freezeAgentRuntimeProfile } from "./agent-runtime-profile.js";
import {
  planCredentialAgentCliFollow,
  projectCredentialMetadata,
  validateCredentialCompatibility,
} from "./credentials.js";
import { projectJobSnapshot } from "./domains/credential/projection.js";
import { governedSnapshotIdentity, snapshotIdentityDrift } from "./domains/job-control/rerun.js";
import { isProviderAgentCli, materializeProviderSettings } from "./provider-settings.js";
import { parseTransferredAgentCli } from "./transfer/sanitize.js";

test("new RoleConfig writes accept only the current two CLIs", () => {
  assert.deepEqual([...CURRENT_AGENT_CLIS], ["pi", "dsh"]);
  for (const cli of CURRENT_AGENT_CLIS) {
    assert.equal(AgentCliWriteSchema.safeParse(cli).success, true);
    assert.equal(rejectNonCurrentAgentCli(cli), null);
  }
});

test("saving leftover agent_cli is rejected with a migration hint", () => {
  for (const leftover of ["claude-code", "codex", "open-code"] as const) {
    const parsed = AgentCliWriteSchema.safeParse(leftover);
    assert.equal(parsed.success, false);
    assert.match(rejectNonCurrentAgentCli(leftover) ?? "", /不再支持新配置/);
    assert.match(leftoverAgentCliMigrationHint(leftover), /pi（默认）或 dsh/);
    assert.match(leftoverAgentCliMigrationHint(leftover), /不会自动改写/);
  }
  assert.match(rejectNonCurrentAgentCli("custom-cli") ?? "", /未知 agent_cli/);
});

test("runtime adapter registry stays open but currently lists only two CLIs", () => {
  assert.deepEqual(Object.keys(AGENT_CLI_RUNTIME_ADAPTERS).sort(), ["dsh", "pi"]);
  const adaptersDoc = readFileSync(new URL("../../../docs/AGENT_CLI_RUNTIME_ADAPTERS.md", import.meta.url), "utf8");
  assert.match(adaptersDoc, /New adapter onboarding/);
  assert.match(adaptersDoc, /AGENT_CLI_RUNTIME_ADAPTERS/);
  assert.match(adaptersDoc, /RuntimeHost/);
  assert.match(adaptersDoc, /leftover|retired|已停用/);
  assert.doesNotMatch(adaptersDoc, /^\| `claude-code` \| Claude Code /m);
  assert.doesNotMatch(adaptersDoc, /^\| `codex` \| Codex CLI /m);
  assert.doesNotMatch(adaptersDoc, /^\| `open-code` \| OpenCode /m);
});

test("management skill no longer teaches leftover CLI credential create", () => {
  const skill = readFileSync(new URL("../../../skills/deepsonar-management/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /--agent-cli pi/);
  assert.doesNotMatch(skill, /--agent-cli claude-code/);
  assert.doesNotMatch(skill, /--agent-cli codex/);
  assert.doesNotMatch(skill, /--agent-cli open-code/);
});

test("leftover CLIs cannot materialize or bind new credentials", () => {
  assert.equal(isProviderAgentCli("claude-code"), false);
  assert.equal(isProviderAgentCli("codex"), false);
  assert.equal(isProviderAgentCli("open-code"), false);
  assert.equal(isProviderAgentCli("pi"), true);
  assert.equal(isProviderAgentCli("dsh"), true);
  assert.match(validateCredentialCompatibility("claude-code", "anthropic") ?? "", /不再支持新配置/);
  assert.match(validateCredentialCompatibility("codex", "openai") ?? "", /不再支持新配置/);
  assert.match(validateCredentialCompatibility("open-code", "anthropic") ?? "", /不再支持新配置/);
  assert.throws(
    () => materializeProviderSettings({ agentCli: "claude-code", settingsConfig: { env: { ANTHROPIC_API_KEY: "x" } } }),
    /不再支持新配置/,
  );
  assert.throws(
    () => materializeProviderSettings({ agentCli: "codex", settingsConfig: { auth: { OPENAI_API_KEY: "x" } } }),
    /不再支持新配置/,
  );
});

test("official images no longer install leftover Claude Code/Codex/OpenCode packages", () => {
  const manifests = [
    readFileSync(new URL("../../../agent-harness/runtime-images.json", import.meta.url), "utf8"),
    readFileSync(new URL("../../../agent-harness/kali-minimal-runtime.json", import.meta.url), "utf8"),
    readFileSync(new URL("../../../deploy/Dockerfile.agent", import.meta.url), "utf8"),
    readFileSync(new URL("../../../deploy/Dockerfile.agent-kali-minimal", import.meta.url), "utf8"),
  ];
  for (const source of manifests) {
    assert.doesNotMatch(source, /@anthropic-ai\/claude-code|CLAUDE_CODE_VERSION|@openai\/codex|opencode-ai|CODEX_VERSION|OPENCODE_VERSION/);
  }
});

test("historical claude-code compatibility matrix: readable/exportable, non-runnable, never silently rewritten to pi", () => {
  // 1. Legacy frozen Claude Code Job snapshot (including legacy runtime_profile) stays readable & redacted,
  //    never dropped by strict AgentRuntimeProfile.parse and never overwritten by the new "pi" default.
  const legacyProfile = {
    schema: "deepsonar.agent-runtime-profile/v1",
    profile_version: 1,
    agent_cli: "claude-code",
    provider_ref: { credential_id: "cred-legacy", provider: "anthropic" },
    model_ref: "claude-sonnet-4-5",
    reasoning_effort: null,
    context_window_tokens: 200_000,
    extensions: [],
    system_prompt_ref: null,
    env_refs: [],
    native_options: { claude_code: { model: "claude-sonnet-4-5" }, pi: null, dsh: null },
    resolution_order: ["global", "project", "role", "task", "job"],
    profile_fingerprint: `sha256:${"a".repeat(64)}`,
  };
  const legacySnapshot = {
    name: "audit",
    role_kind: "role",
    agent_cli: "claude-code",
    model: "claude-sonnet-4-5",
    upstream_model: "claude-sonnet-4-5",
    credential_id: "cred-legacy",
    credential_provider: "anthropic",
    agent_runtime: { adapter_id: "claude-code", adapter_version: "2.1.312" },
    runtime_profile: legacyProfile,
    settings_config_json: {
      env: {
        ANTHROPIC_API_KEY: "sk-ant-legacy-secret-do-not-leak",
        ANTHROPIC_MODEL: "claude-sonnet-4-5",
      },
    },
    config_files: [
      {
        path: ".claude/settings.json",
        content: JSON.stringify({
          env: {
            ANTHROPIC_AUTH_TOKEN: "tok-legacy-secret",
            ANTHROPIC_MODEL: "claude-sonnet-4-5",
          },
        }),
      },
    ],
  };
  const beforeSnapshot = structuredClone(legacySnapshot);
  const projected = projectJobSnapshot(legacySnapshot) as Record<string, unknown>;
  assert.equal(projected.agent_cli, "claude-code");
  assert.equal((projected.runtime_profile as Record<string, unknown>).agent_cli, "claude-code");
  assert.equal(projected.credential_provider, "anthropic");
  assert.equal(projected.credential_provider_valid, true);
  assert.equal(JSON.stringify(projected).includes("sk-ant-legacy-secret-do-not-leak"), false);
  assert.equal(JSON.stringify(projected).includes("tok-legacy-secret"), false);
  assert.deepEqual(legacySnapshot, beforeSnapshot, "historical snapshot projection must never mutate stored input");

  // 2. Strict AgentRuntimeProfile & freezeAgentRuntimeProfile reject re-freezing legacy claude-code profiles.
  assert.equal(AgentRuntimeProfile.safeParse(legacyProfile).success, false);
  assert.throws(() => freezeAgentRuntimeProfile(legacyProfile as never));

  // 3. Legacy credential metadata projection preserves safe fields without rewriting agent_cli to pi;
  //    transfer import write path rejects claude-code with an explicit migration hint.
  const projectedMetadata = projectCredentialMetadata("llm_provider", "anthropic", {
    base_url: "https://api.anthropic.com",
    max_concurrent: 2,
    unknown_legacy_secret: "drop-me",
  });
  assert.deepEqual(projectedMetadata, {
    base_url: "https://api.anthropic.com",
    max_concurrent: 2,
  });
  assert.throws(
    () => parseTransferredAgentCli("claude-code", "全局 RoleConfig audit"),
    /不再支持新配置.*pi（默认）或 dsh.*不会自动改写/,
  );

  // 4. First edit / retry / resume fail closed with migration hints and never silently rewrite to pi.
  const followPlan = planCredentialAgentCliFollow({
    roleAgentCli: "claude-code",
    credentialAgentCli: null,
    provider: "anthropic",
  });
  assert.equal(followPlan.action, "reject");
  assert.match(followPlan.action === "reject" ? followPlan.error : "", /不再支持新配置.*pi（默认）或 dsh/);

  const oldIdentity = governedSnapshotIdentity(legacySnapshot);
  assert.equal(oldIdentity.agent_cli, "claude-code");
  const currentPiSnapshot = {
    ...legacySnapshot,
    agent_cli: "pi",
    agent_runtime: { adapter_id: "pi", adapter_version: "1.6.0" },
  };
  const drift = snapshotIdentityDrift(legacySnapshot, currentPiSnapshot);
  assert.ok(drift.includes("agent_cli"), "resuming a legacy claude-code snapshot against current Pi config must detect agent_cli drift");
  assert.equal(legacySnapshot.agent_cli, "claude-code", "drift detection must never overwrite historical snapshot to pi");

  // 5. Real executor source enforces rejectNonCurrentAgentCli before provisioning/running a legacy snapshot.
  const executorSource = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  assert.match(executorSource, /const rejectedCli = rejectNonCurrentAgentCli\(cliName\);/);
});
