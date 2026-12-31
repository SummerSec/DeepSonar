import assert from "node:assert/strict";
import test from "node:test";
import type { AuthMe } from "./api";
import { AGENT_PACK_SCHEMA, canInstallAgentPack, parseAgentPack } from "./agent-marketplace";

test("agent pack parser accepts a credential-free v1 package", () => {
  const pack = parseAgentPack(JSON.stringify({
    schema: AGENT_PACK_SCHEMA,
    name: "community_review",
    title: "社区复核",
    description: "独立复核模板",
    publisher: "local",
    version: "1.0.0",
    config: { agent_cli: "pi", env_vars: {}, config_files: [] },
  }));
  assert.equal(pack.name, "community_review");
  assert.equal(pack.config.agent_cli, "pi");
  assert.equal("credentials" in pack.config, false);
  assert.equal(pack.config.dsh_task_mode, "standard");
  assert.equal("pi_extensions" in pack.config, false);
});

test("agent pack rejects credentials field (#690)", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA, name: "cred", title: "Cred", description: "x", publisher: "local", version: "1.0.0",
  };
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "pi", credentials: [] } })));
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "pi", credentials: [{ credential_id: "11111111-1111-4111-8111-111111111111", purpose: "llm" }] } })));
});

test("agent pack rejects pi_extensions capability field (#690)", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA, name: "pi_web", title: "Pi web", description: "web access", publisher: "local", version: "1.0.0",
  };
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "pi", pi_extensions: ["pi-web-access"] } })));
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "pi", pi_extensions: ["not-registered"] } })));
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "claude-code", pi_extensions: ["pi-web-access"] } })));
});

test("agent pack validates DSH task mode", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA, name: "dsh_ptc", title: "DSH PTC", description: "PTC preset", publisher: "local", version: "1.0.0",
  };
  assert.equal(parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "dsh", dsh_task_mode: "ptc" } })).config.dsh_task_mode, "ptc");
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { agent_cli: "dsh", reasoning: "max" } })), /未知字段: reasoning/);
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { dsh_task_mode: "auto" } })), /dsh_task_mode/);
});

test("agent pack round-trips a validated context window budget and defaults it to null", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA,
    name: "context_pack",
    title: "Context pack",
    description: "Context budget fixture",
    publisher: "local",
    version: "1.0.0",
  };
  assert.equal(parseAgentPack(JSON.stringify({ ...base, config: {} })).config.context_window_tokens, null);
  assert.equal(
    parseAgentPack(JSON.stringify({ ...base, config: { context_window_tokens: 1_000_000 } })).config.context_window_tokens,
    1_000_000,
  );
  for (const invalid of [1023, 10_000_001, 1024.5, "1000000"]) {
    assert.throws(
      () => parseAgentPack(JSON.stringify({ ...base, config: { context_window_tokens: invalid } })),
      /context_window_tokens/,
    );
  }
});

test("agent pack parser rejects credentials and secret-like environment keys", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA,
    name: "unsafe_pack",
    title: "Unsafe",
    description: "Unsafe fixture",
    publisher: "local",
    version: "1.0.0",
  };
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { credentials: [{ credential_id: "x", purpose: "model" }] } })), /不得携带 credentials/);
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { env_vars: { API_TOKEN: "secret" } } })), /长期密钥/);
});

test("agent pack parser matches the scheduler role-name contract", () => {
  const invalid = JSON.stringify({
    schema: AGENT_PACK_SCHEMA,
    name: "surface-map",
    title: "Surface map",
    description: "Maps the target surface.",
    publisher: "local",
    version: "1.0.0",
    config: {},
  });
  assert.throws(() => parseAgentPack(invalid), /name/);
});

test("agent pack parser rejects unknown and nested secret fields", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA,
    name: "safe_name",
    title: "Safe",
    description: "Safe fixture",
    publisher: "local",
    version: "1.0.0",
  };
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { api_key: "secret" } })), /未知字段/);
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { mcps: [{ authorization: "Bearer secret" }] } })), /长期密钥/);
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { env_keys: "ANTHROPIC_API_KEY" } })), /字符串数组/);
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { modules: {} } })), /字符串数组/);
  assert.throws(() => parseAgentPack(JSON.stringify({ ...base, config: { env_vars: { DEEPSONAR_JOB_TOKEN: "x" } } })), /系统保留/);
});

test("agent pack install rejects project-scoped actors", () => {
  const globalActor: AuthMe = { auth_required: true, authenticated: true, actor: { type: "api_token", name: "global", scopes: ["agents:write"], project_id: null, role: null }, user: null };
  const projectActor: AuthMe = { auth_required: true, authenticated: true, actor: { type: "api_token", name: "project", scopes: ["agents:write"], project_id: "project-id", role: null }, user: null };
  assert.equal(canInstallAgentPack(globalActor), true);
  assert.equal(canInstallAgentPack(projectActor), false);
});


test("unconfigured agent packs do not create an explicit Claude preference", () => {
  const pack = parseAgentPack(JSON.stringify({
    schema: AGENT_PACK_SCHEMA, name: "no_preference", title: "No preference", description: "Fixture", publisher: "local", version: "1.0.0", config: {},
  }));
  assert.equal(pack.config.agent_cli, null);
});

test("#2109 agent pack round-trips validated runtime_knobs and rejects invalid shapes/keys/bounds", () => {
  const base = {
    schema: AGENT_PACK_SCHEMA,
    name: "knobs_pack",
    title: "Knobs pack",
    description: "Runtime knobs fixture",
    publisher: "local",
    version: "1.0.0",
  };
  const parse = (runtime_knobs?: unknown) => parseAgentPack(JSON.stringify({
    ...base,
    config: runtime_knobs === undefined ? {} : { runtime_knobs },
  }));

  assert.deepEqual(parse().config.runtime_knobs, {});
  assert.deepEqual(parse(null).config.runtime_knobs, {});

  assert.deepEqual(
    parse({
      stallSec: 0,
      jobTokenMaxRequests: 1_000_000,
      timeoutSec: 600,
      shellCommandTimeoutSec: null,
    }).config.runtime_knobs,
    {
      stallSec: 0,
      jobTokenMaxRequests: 1_000_000,
      timeoutSec: 600,
      shellCommandTimeoutSec: null,
    },
  );

  for (const invalidType of [[], "invalid", 42, true]) {
    assert.throws(() => parse(invalidType), /config\.runtime_knobs 必须是对象/);
  }
  assert.throws(() => parse({ stall_sec: 120 }), /snake_case 别名 stall_sec.*stallSec/);
  assert.throws(() => parse({ job_token_max_requests: 100 }), /snake_case 别名 job_token_max_requests.*jobTokenMaxRequests/);
  assert.throws(() => parse({ timeout_sec: 300 }), /snake_case 别名 timeout_sec.*timeoutSec/);
  assert.throws(() => parse({ shell_command_timeout_sec: 60 }), /snake_case 别名 shell_command_timeout_sec.*shellCommandTimeoutSec/);
  assert.throws(() => parse({ provisionTimeoutSec: 60 }), /不支持的字段: provisionTimeoutSec/);

  const outOfRangeCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ stallSec: -1 }, /stallSec 必须是 0-172800 的整数/],
    [{ stallSec: 172_801 }, /stallSec 必须是 0-172800 的整数/],
    [{ stallSec: 12.5 }, /stallSec 必须是 0-172800 的整数/],
    [{ jobTokenMaxRequests: -1 }, /jobTokenMaxRequests 必须是 0-1000000 的整数/],
    [{ jobTokenMaxRequests: 1_000_001 }, /jobTokenMaxRequests 必须是 0-1000000 的整数/],
    [{ jobTokenMaxRequests: "100" }, /jobTokenMaxRequests 必须是 0-1000000 的整数/],
    [{ timeoutSec: 59 }, /timeoutSec 必须是 60-172800 的整数/],
    [{ timeoutSec: 172_801 }, /timeoutSec 必须是 60-172800 的整数/],
    [{ shellCommandTimeoutSec: 9 }, /shellCommandTimeoutSec 必须是 10-10800 的整数/],
    [{ shellCommandTimeoutSec: 10_801 }, /shellCommandTimeoutSec 必须是 10-10800 的整数/],
  ];
  for (const [knobs, pattern] of outOfRangeCases) {
    assert.throws(() => parse(knobs), pattern);
  }
});
