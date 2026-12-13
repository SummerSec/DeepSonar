import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AgentCliWriteSchema,
  CURRENT_AGENT_CLIS,
  leftoverAgentCliMigrationHint,
  rejectNonCurrentAgentCli,
} from "@deepsonar/shared-types";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "@deepsonar/runtime-sandbox";
import { validateCredentialCompatibility } from "./credentials.js";
import { isProviderAgentCli, materializeProviderSettings } from "./provider-settings.js";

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
