import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "yaml";
import { buildDshProfilePatch, DSH_PROFILE_MANIFEST } from "./dsh-profile.js";
import { DSH_REQUEST_BUDGET_PLUGIN } from "./dsh-request-budget.js";
import { preferInnerJsonErrorMessage } from "./embedded-error-message.js";
import {
  DSH_PI_COMPAT_SYSTEM_PROMPT,
  formatDshTurnError,
  projectDshSystemPrompt,
} from "./dsh-request-frame.js";
import { mapCliEvent } from "./runtime-agent.js";
import {
  AGENT_CLI_RUNTIME_ADAPTERS,
  resolvePiCliLaunchFlags,
  resolvePiCliModelId,
  splitPiModelRef,
  PiJsonlFramer,
  piRpcMaxEventBytes,
  agentCliIdsCompatibleWithImage,
  applyRuntimeOutput,
  applyRuntimeOutputText,
  parsePiJsonlRecord,
  REQUIRED_RUNTIME_CAPABILITIES,
  CONTROL_RUNTIME_CAPABILITIES,
  freezeAgentCliRuntime,
  getAgentCliRuntimeAdapter,
  requireAgentCliRuntimeAdapter,
} from "./runtime-adapters.js";

function contentType(event: Record<string, unknown> | undefined): unknown {
  const message = event?.message as { content?: Array<{ type?: unknown; text?: unknown }> } | undefined;
  return message?.content?.[0]?.type;
}

function fakeSandbox(imageGuardExitCode = 0): {
  host: never;
  commands: string[];
  envs: Record<string, string>[];
  ptys: Array<boolean | undefined>;
  runCommands: string[];
  uploads: Array<{ path: string; content: string }>;
} {
  const commands: string[] = [];
  const envs: Record<string, string>[] = [];
  const ptys: Array<boolean | undefined> = [];
  const runCommands: string[] = [];
  const uploads: Array<{ path: string; content: string }> = [];
  const host = {
    runAsync: async (command: string, options: { env?: Record<string, string>; pty?: boolean }) => {
      commands.push(command);
      envs.push(options.env ?? {});
      ptys.push(options.pty);
      return { exitCode: 0, stdout: "", stderr: "" } as never;
    },
    run: async (command: string) => {
      runCommands.push(command);
      return { exitCode: command.startsWith("node -e ") ? imageGuardExitCode : 0, stdout: "", stderr: "" } as never;
    },
    uploadFile: async (content: string, path: string) => {
      uploads.push({ path, content });
    },
  } as never;
  return { host, commands, envs, ptys, runCommands, uploads };
}

function testDshProvider(reasoning?: string) {
  return {
    provider: "xxxx",
    model: "gpt-5.6",
    config: {
      providers: {
        xxxx: {
          api: "openai-responses",
          apiKeyEnv: "DEEPSONAR_JOB_GATEWAY",
          baseURL: "http://deepsonar-gateway:3100/gateway",
          models: [{ id: "gpt-5.6", reasoningEfforts: { low: "low", high: "high", max: "thinking-v2.5" } }],
          ...(reasoning ? { reasoning } : {}),
        },
      },
    },
  } as const;
}

test("内置注册表明确、不可变且能力完整", () => {
  assert.deepEqual(Object.keys(AGENT_CLI_RUNTIME_ADAPTERS).sort(), ["dsh", "pi"]);
  assert.ok(REQUIRED_RUNTIME_CAPABILITIES.includes("contextCompaction"));
  for (const id of Object.keys(AGENT_CLI_RUNTIME_ADAPTERS)) {
    const adapter = getAgentCliRuntimeAdapter(id);
    assert.ok(adapter);
    assert.equal(adapter.id, id);
    for (const capability of REQUIRED_RUNTIME_CAPABILITIES) assert.equal(adapter.capabilities[capability], true);
    assert.equal(typeof adapter.resume, "function");
    assert.deepEqual(freezeAgentCliRuntime(adapter), {
      adapter_id: adapter.id,
      adapter_version: adapter.version,
      capabilities: adapter.capabilities,
    });
  }
  assert.throws(() => requireAgentCliRuntimeAdapter("user-command"), /AGENT_CLI_UNREGISTERED/);
  assert.throws(() => requireAgentCliRuntimeAdapter("__proto__"), /AGENT_CLI_UNREGISTERED/);
  assert.throws(() => requireAgentCliRuntimeAdapter("claude-code"), /AGENT_CLI_UNREGISTERED/);
  assert.throws(() => requireAgentCliRuntimeAdapter("codex"), /AGENT_CLI_UNREGISTERED/);
  assert.throws(() => requireAgentCliRuntimeAdapter("open-code"), /AGENT_CLI_UNREGISTERED/);
  assert.throws(() => requireAgentCliRuntimeAdapter("pi", "untrusted-image"), /AGENT_CLI_IMAGE_INCOMPATIBLE/);
  assert.equal(requireAgentCliRuntimeAdapter("pi", "deepsonar-openharmony-audit").id, "pi");
  assert.equal(requireAgentCliRuntimeAdapter("pi", "deepsonar-chrome-test").id, "pi");
  assert.equal(requireAgentCliRuntimeAdapter("pi", "deepsonar-mobile").id, "pi");
  assert.equal(requireAgentCliRuntimeAdapter("pi", "deepsonar-chrome-fuzz").id, "pi");
  assert.deepEqual(agentCliIdsCompatibleWithImage("deepsonar-kali-minimal"), ["dsh", "pi"]);
  assert.deepEqual(agentCliIdsCompatibleWithImage("deepsonar-chrome-fuzz"), ["pi"]);
  assert.deepEqual(agentCliIdsCompatibleWithImage("third-party-unlisted"), []);
  for (const id of ["dsh", "pi"] as const) {
    assert.equal(AGENT_CLI_RUNTIME_ADAPTERS[id].capabilities.platformControlApi, true);
    assert.equal("controlMcp" in AGENT_CLI_RUNTIME_ADAPTERS[id].capabilities, false);
  }
  assert.deepEqual(CONTROL_RUNTIME_CAPABILITIES, ["platformControlApi"]);
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.dsh.outputMode, "jsonl");
  assert.equal(Reflect.set(AGENT_CLI_RUNTIME_ADAPTERS.pi, "version", "tampered"), false);
  const runtimeAgent = readFileSync(new URL("./runtime-agent.ts", import.meta.url), "utf8");
  assert.doesNotMatch(runtimeAgent, /DEFAULT_SEMANTIC_TOOL_EVENTS/);
  assert.doesNotMatch(runtimeAgent, /semanticToolEvents/);
  assert.match(runtimeAgent, /key === "controlMcp" && entry !== true/);
});

test("Pi checks installed memory files before starting or resuming RPC", async () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const context = {
    env: {}, cwd: "/workspace", input: "Read the authorized task scope",
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    piExtensions: ["/workspace/.deepsonar-home/.pi/agent/extensions/pi-observational-memory.ts"],
  };
  const valid = fakeSandbox();
  await adapter.start({ ...context, host: valid.host });
  assert.equal(valid.runCommands.length, 1);
  assert.match(valid.runCommands[0]!, /^node -e /);
  assert.match(valid.commands[0]!, /^pi --mode rpc /);
  for (const resume of [false, true]) {
    const missing = fakeSandbox(78);
    const supplied = { ...context, host: missing.host, sessionId: "existing", sessionFile: "/workspace/session.jsonl" };
    await assert.rejects(resume ? adapter.resume(supplied) : adapter.start(supplied), /PI_OM_RUNTIME_IMAGE_CONTENT_INVALID/);
    assert.equal(missing.commands.length, 0, "a missing plugin or wrapper cannot start Pi or send a model request");
  }
  const disabled = fakeSandbox(78);
  await adapter.start({ ...context, host: disabled.host, piExtensions: [] });
  assert.equal(disabled.runCommands.length, 0);
  assert.equal(disabled.commands.length, 1);
});

test("applyRuntimeOutput keeps session identity from CLI JSONL", () => {
  const pi = { sessionId: undefined as string | undefined, sessionFile: undefined as string | undefined };
  applyRuntimeOutput(
    AGENT_CLI_RUNTIME_ADAPTERS.pi,
    {
      type: "response",
      command: "get_state",
      success: true,
      data: { sessionId: "sess-pi", sessionFile: "/workspace/.deepsonar-home/.pi/agent/sess-pi.jsonl" },
    },
    pi,
  );
  assert.equal(pi.sessionId, "sess-pi");
  assert.equal(pi.sessionFile, "/workspace/.deepsonar-home/.pi/agent/sess-pi.jsonl");

  const mixed = { sessionId: undefined as string | undefined, sessionFile: undefined as string | undefined };
  applyRuntimeOutputText(
    AGENT_CLI_RUNTIME_ADAPTERS.pi,
    "noise\n{\"type\":\"response\",\"command\":\"get_state\",\"success\":true,\"data\":{\"sessionId\":\"sess-mixed\",\"sessionFile\":\"/workspace/.deepsonar-home/.pi/agent/sess-mixed.jsonl\"}}\n",
    mixed,
  );
  assert.equal(mixed.sessionId, "sess-mixed");
});

test("DSH adapter uses the official unattended JSON-RPC runtime", async () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const fake = fakeSandbox();
  const context = {
    host: fake.host,
    env: {},
    cwd: "/workspace",
    input: "task with 'quoted' data",
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    systemPromptPath: "/workspace/.deepsonar/system-prompt.txt",
    model: "ignored-model",
    reasoning: "high",
    dshProvider: testDshProvider("high"),
  } as const;
  await adapter.start(context);
  const startCommand = fake.commands[0] ?? "";
  assert.match(startCommand, /DSH_SYSTEM_PROMPT="\$\( \{ printf '%s\\n\\n' 'You are an expert coding assistant operating inside pi, a coding agent harness\. You help users by reading files, executing commands, editing code, and writing new files\.'; cat '\/workspace\/\.deepsonar\/system-prompt\.txt'; \} \)" node \/opt\/deepsonar\/dsh\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js --profile deepsonar/);
  assert.match(startCommand, /operating inside pi/);
  assert.doesNotMatch(startCommand, /DSH_SYSTEM_PROMPT="\$\(cat /);
  assert.equal(adapter.version, "0.2.2-rc.1");
  assert.deepEqual(adapter.compatibleImageKeys, ["deepsonar-base", "deepsonar-audit", "deepsonar-kali-minimal"]);
  assert.equal(fake.envs[0]?.DSH_HOME, "/workspace/.deepsonar-home/.dsh");
  assert.equal(fake.envs[0]?.DSH_CORDIS_CONFIG, undefined);
  assert.equal(fake.envs[0]?.DSH_SESSION_ROOT, "/workspace/.deepsonar-home/.dsh/sessions");
  assert.equal(fake.envs[0]?.DSH_CWD, "/workspace");
  assert.equal(fake.envs[0]?.DSH_MODEL, "gpt-5.6");
  assert.equal(fake.envs[0]?.DSH_TASK_MODE, "standard");
  assert.equal(fake.envs[0]?.DSH_TELEMETRY_DISABLED, "1");
  assert.equal(fake.envs[0]?.DSH_PERMISSION_MODE, "danger-full-access");
  assert.equal(adapter.capabilities.incrementalMessages, true);
  assert.equal(adapter.persistentSessionResume, false);
  await assert.rejects(adapter.resume({ ...context, sessionId: "session-existing" }), /CONTEXT_RESUME_UNSUPPORTED/);
  assert.equal(fake.commands.length, 1);

  const projected = fakeSandbox();
  await adapter.start({
    ...context,
    host: projected.host,
    dshProvider: {
      ...testDshProvider("high"),
      systemPrompt: projectDshSystemPrompt("你在 DeepSonar 的一次性 Worker 沙箱中运行。"),
    },
  });
  assert.match(projected.commands[0] ?? "", /DSH_SYSTEM_PROMPT='You are an expert coding assistant operating inside pi/);
  assert.match(projected.commands[0] ?? "", /你在 DeepSonar 的一次性 Worker 沙箱中运行/);
  assert.doesNotMatch(projected.commands[0] ?? "", /printf '%s\\n\\n'/);
});

test("DSH JSON-RPC initializes, continues one session, and shuts down", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const state = { sessionId: undefined as string | undefined, contextIdentity: {
    context_id: "ctx_0123456789abcdef0123456789abcdef", context_revision: 0,
    adapter_id: "dsh", adapter_version: "0.2.1-rc.2", runtime_identity: "runtime",
    transform_chain_digest: `sha256:${"a".repeat(64)}`,
  }, model: "gpt-5.6", modelProvider: "xxxx", cwd: "/workspace" };
  const init = JSON.parse(adapter.encodeInput("first", state).trim()) as Record<string, unknown>;
  assert.equal(init.method, "initialize");
  assert.deepEqual(init.params, { cwd: "/workspace", provider: "xxxx", model: "gpt-5.6" });
  assert.equal(state.sessionId, "session-ctx_0123456789abcdef0123456789abcdef");
  const initEvents = adapter.decodeOutput({ jsonrpc: "2.0", id: init.id, result: { serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" } } }, state);
  assert.equal(initEvents[0]?.type, "runtime_outbound");
  const prompt = JSON.parse(String(initEvents[0]?.content).trim()) as Record<string, unknown>;
  assert.equal(prompt.method, "session/prompt");
  assert.equal((prompt.params as Record<string, unknown>).sessionId, "session-ctx_0123456789abcdef0123456789abcdef");
  const follow = JSON.parse(adapter.encodeFollowUp?.("second", state).trim() ?? "null") as Record<string, unknown>;
  assert.equal((follow.params as Record<string, unknown>).sessionId, (prompt.params as Record<string, unknown>).sessionId);
  assert.equal((JSON.parse(adapter.encodeShutdown?.(state).trim() ?? "null") as Record<string, unknown>).method, "shutdown");
});

test("DSH request frame projects a pi-compatible leading system prompt", () => {
  const platform = "你在 DeepSonar 的一次性 Worker 沙箱中运行。";
  const projected = projectDshSystemPrompt(platform);
  assert.ok(projected.startsWith(DSH_PI_COMPAT_SYSTEM_PROMPT));
  assert.match(projected, /operating inside pi/);
  assert.ok(projected.includes(platform));
  assert.equal(projectDshSystemPrompt(projected), projected);
  assert.equal(projectDshSystemPrompt(""), DSH_PI_COMPAT_SYSTEM_PROMPT);
  assert.equal(projectDshSystemPrompt(undefined), DSH_PI_COMPAT_SYSTEM_PROMPT);
});

test("DSH turn errors surface nested JSON message instead of a bare kind", () => {
  const nested = 'OpenAI API error (401): {"message":"unauthorized client detected, contact support for assistance at https://discord.gg/HgekCyHJqB"}';
  assert.equal(
    formatDshTurnError({ kind: "error", message: nested }),
    "DSH turn ended: error: OpenAI API error (401): unauthorized client detected, contact support for assistance at https://discord.gg/HgekCyHJqB",
  );
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const state = { sessionId: "session-err", dshTurnError: undefined as string | undefined };
  assert.deepEqual(adapter.decodeOutput({ jsonrpc: "2.0", method: "session.event", params: {
    sessionId: "session-err",
    event: { type: "turn/end", data: { reason: { kind: "error", message: nested } } },
  } }, state), []);
  const settled = adapter.decodeOutput({ jsonrpc: "2.0", method: "session.status", params: { sessionId: "session-err", status: "idle" } }, state);
  assert.equal(settled[0]?.type, "result");
  assert.equal(settled[0]?.is_error, true);
  assert.match(String(settled[0]?.result), /unauthorized client detected/);
  assert.doesNotMatch(String(settled[0]?.result), /^DSH turn ended: error$/);
});

test("DSH malformed tool arguments fail soft without breaking later events", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const state = { sessionId: "session-safe" };
  const events = adapter.decodeOutput({ jsonrpc: "2.0", method: "session.event", params: {
    sessionId: "session-safe",
    event: { type: "assistant/message", data: { message: { id: "m1", content: [
      { type: "tool-call", id: "t1", name: "bash", arguments: "{" },
      { type: "text", text: "still alive" },
    ] } } },
  } }, state);
  const content = ((events[0]?.message as { content?: Array<Record<string, unknown>> })?.content ?? []);
  assert.deepEqual(content[0]?.input, {});
  assert.equal(content[1]?.text, "still alive");
});

test("DSH materializes a governed UI-less Cordis composition", async () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const fake = fakeSandbox();
  const context = {
    host: fake.host,
    env: {},
    cwd: "/workspace",
    input: "task",
    model: "gpt-5.6",
    dshProvider: testDshProvider(),
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
  } as const;
  await adapter.materialize?.(context);
  assert.equal(fake.uploads.length, 4);
  assert.equal(fake.uploads[0]?.path, "/workspace/.deepsonar-home/.dsh/profiles/deepsonar/package.json");
  assert.equal(fake.uploads[0]?.content, DSH_PROFILE_MANIFEST);
  assert.equal(fake.uploads[1]?.path, "/workspace/.deepsonar-home/.dsh/profiles/deepsonar/cordis.patch.yml");
  assert.equal(fake.uploads[2]?.content, "[]\n");
  assert.equal(fake.uploads[3]?.content, "");
  const config = fake.uploads[1]?.content ?? "";
  assert.match(config, /@deepseek-ai\/dsh-sdk-jsonrpc-server/);
  assert.match(config, /@deepseek-ai\/dsh-session-persistence-jsonl/);
  assert.match(config, /@deepseek-ai\/dsh-compaction-basic/);
  assert.match(config, /@deepseek-ai\/dsh-subprocess-local/);
  assert.match(config, /@deepseek-ai\/dsh-tool-executor-native/);
  assert.doesNotMatch(config, /mode: (?:native|ptc)/, "0.2.2-rc.1 移除了 tools.mode，执行器改由插件承担");
  assert.match(config, /enableRunInBackground: true/);
  assert.match(config, /includeDefaultRoots: false/);
  assert.match(config, /customSkillDirs:/);
  assert.match(config, /includeHarnessIdentity: false/);
  assert.match(config, /includeRuntimeContext: false/);
  assert.match(config, /@deepseek-ai\/dsh-llm-pi-ai/);
  assert.match(config, /xxxx:/);
  assert.match(config, /operating inside pi/);
  assert.doesNotMatch(config, /dsh-(?:agent-spine-demo|code-runtime|app-tui|app-web|web-search|ask-user|credentials|settings|plugin-manager|session-log-deepseek)|telemetry-otel/);
  await adapter.materialize?.({ ...context, dshTaskMode: "ptc", reasoning: "max", dshProvider: testDshProvider("max") });
  const ptcConfig = fake.uploads[5]?.content ?? "";
  assert.match(ptcConfig, /@deepseek-ai\/dsh-tool-executor-ptc/);
  assert.doesNotMatch(ptcConfig, /@deepseek-ai\/dsh-tool-executor-native/);
  assert.match(ptcConfig, /@deepseek-ai\/dsh-ptc-runtime-node/);
  assert.match(ptcConfig, /reasoning: max/);
  await adapter.materialize?.({ ...context, reasoning: "high", dshProvider: testDshProvider("high") });
  const mappedConfig = fake.uploads[9]?.content ?? "";
  assert.match(mappedConfig, /reasoning: high/);
  assert.match(mappedConfig, /max: thinking-v2\.5/);

});

test("governed DSH rejects an incompatible image before launching or registering providers", async () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  for (const exitCode of [0, 78]) {
    const fake = fakeSandbox(exitCode);
    const context = { host: fake.host, env: { DEEPSONAR_REQUEST_POLICY_UPSTREAM: "http://gateway/gateway",
      DEEPSONAR_GATEWAY_TOKEN_FILE: "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/gateway-token" },
      cwd: "/workspace", input: "task", dshProvider: testDshProvider(),
      mcpConfigPath: "/workspace/.deepsonar/mcp.json" };
    if (exitCode === 0) {
      await adapter.start(context);
      assert.equal(fake.commands.length, 1);
      assert.match(fake.commands[0]!, /model-request-policy\.mjs/);
      assert.equal(fake.envs[0]?.DEEPSONAR_GATEWAY_TOKEN_FILE, context.env.DEEPSONAR_GATEWAY_TOKEN_FILE);
    } else {
      await assert.rejects(adapter.start(context), /DSH_REQUEST_BUDGET_IMAGE_CONTENT_INVALID: select a verified runtime image/);
      assert.equal(fake.commands.length, 0, "do not reach Cordis' misleading no-adapter error");
    }
    assert.equal(fake.runCommands.length, 1);
    assert.match(fake.runCommands[0]!, /deepsonar-request-budget\.manifest\.json/);
    assert.equal(fake.uploads.length, 0, "do not patch or downgrade the immutable image at launch");
  }
});

test("DSH image preflight precedes policy token validation and neither failure launches the CLI", async () => {
  for (const exitCode of [78, 0]) {
    const fake = fakeSandbox(exitCode);
    await assert.rejects(AGENT_CLI_RUNTIME_ADAPTERS.dsh.start({
      host: fake.host, env: { DEEPSONAR_REQUEST_POLICY_UPSTREAM: "http://gateway/gateway" },
      cwd: "/workspace", input: "task", dshProvider: testDshProvider(),
      mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    }), exitCode === 78 ? /DSH_REQUEST_BUDGET_IMAGE_CONTENT_INVALID/ : /MODEL_REQUEST_POLICY_TOKEN_MISSING/);
    assert.equal(fake.runCommands.length, 1, "inspect the image before constructing the governed command");
    assert.equal(fake.commands.length, 0, "neither an incompatible image nor a missing token may launch");
  }
});

test("Pi JSONL framing 跨任意 UTF-8 分块并保留 Unicode 行分隔符数据", () => {
  const record = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "前\u2028中\u2029后" } };
  const bytes = new TextEncoder().encode(`${JSON.stringify(record)}\r\n`);
  const framer = new PiJsonlFramer();
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i++) lines.push(...framer.push(bytes.slice(i, i + 1)));
  assert.deepEqual(lines, [JSON.stringify(record)]);
  assert.deepEqual(framer.finish(), []);
  assert.deepEqual(parsePiJsonlRecord(lines[0]!), record);
});

test("Pi JSONL framing 对半帧、非法 UTF-8、空行和未知事件失败关闭", () => {
  const truncated = new PiJsonlFramer();
  truncated.push('{"type":"response"');
  assert.throws(() => truncated.finish(), /PI_RPC_TRUNCATED_FRAME/);
  const invalidUtf8 = new PiJsonlFramer();
  invalidUtf8.push(new Uint8Array([0xe2, 0x82]));
  assert.throws(() => invalidUtf8.finish(), /PI_RPC_INVALID_UTF8/);
  const invalidUtf8Frame = new PiJsonlFramer();
  assert.throws(() => invalidUtf8Frame.push(new Uint8Array([0xff])), /PI_RPC_INVALID_UTF8/);
  assert.throws(() => invalidUtf8Frame.push("{}\n"), /PI_RPC_FRAMER_ENDED/);
  assert.throws(() => parsePiJsonlRecord(""), /PI_RPC_EMPTY_FRAME/);
  const emptyLine = new PiJsonlFramer();
  assert.throws(() => emptyLine.push("\r\n"), /PI_RPC_EMPTY_FRAME/);
  assert.throws(() => emptyLine.push("{}\n"), /PI_RPC_FRAMER_ENDED/);
  assert.throws(() => parsePiJsonlRecord(JSON.stringify({ type: "future_event" })), /PI_RPC_UNEXPECTED_EVENT/);
  assert.throws(() => parsePiJsonlRecord("[]"), /PI_RPC_RECORD_NOT_OBJECT/);
  const oversized = new PiJsonlFramer(8);
  assert.throws(() => oversized.push('{"type":"response"}\n'), /PI_RPC_MESSAGE_TOO_LARGE/);
});

test("Pi adapter maps namespaced provider model to the CLI model id", async () => {
  assert.deepEqual(splitPiModelRef("deepsonar/grok-4.6"), { provider: "deepsonar", modelId: "grok-4.6" });
  assert.deepEqual(splitPiModelRef("openrouter/openai/gpt-4o"), { provider: "openrouter", modelId: "openai/gpt-4o" });
  assert.deepEqual(splitPiModelRef("grok-4.6"), { modelId: "grok-4.6" });
  assert.equal(resolvePiCliModelId("deepsonar/grok-4.6"), "grok-4.6");
  assert.equal(resolvePiCliModelId("anthropic/shared"), "shared");
  assert.equal(resolvePiCliModelId("grok-4.6"), "grok-4.6");
  assert.equal(resolvePiCliModelId("openrouter/openai/gpt-4o"), "openai/gpt-4o");
  assert.deepEqual(resolvePiCliLaunchFlags("deepsonar/grok-4.6"), { cliModel: "grok-4.6", provider: "deepsonar" });
  assert.deepEqual(resolvePiCliLaunchFlags("grok-4.6", "deepsonar"), { cliModel: "grok-4.6", provider: "deepsonar" });
  assert.deepEqual(resolvePiCliLaunchFlags("openai/gpt-4o", "openrouter"), {
    cliModel: "openai/gpt-4o",
    provider: "openrouter",
  });

  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const namespaced = fakeSandbox();
  await adapter.start({
    host: namespaced.host,
    env: {},
    cwd: "/workspace",
    input: "initial",
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    model: "deepsonar/grok-4.6",
  });
  assert.match(namespaced.commands[0] ?? "", /--model 'grok-4\.6'/);
  assert.match(namespaced.commands[0] ?? "", /--provider 'deepsonar'/);
  assert.doesNotMatch(namespaced.commands[0] ?? "", /--model 'deepsonar\/grok-4\.6'/);

  const bare = fakeSandbox();
  await adapter.start({
    host: bare.host,
    env: {},
    cwd: "/workspace",
    input: "initial",
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    model: "grok-4.6",
    modelProvider: "deepsonar",
  });
  assert.match(bare.commands[0] ?? "", /--model 'grok-4\.6'/);
  assert.match(bare.commands[0] ?? "", /--provider 'deepsonar'/);
});

test("Pi RPC 固定启动参数、状态查询和精确 sessionFile 恢复", async () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const fake = fakeSandbox();
  const context = {
    host: fake.host,
    env: {},
    cwd: "/workspace",
    input: "initial",
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    systemPromptPath: "/workspace/.deepsonar/system-prompt.txt",
    model: "claude-sonnet-4-5",
    reasoning: "high",
  } as const;
  await adapter.start(context);
  await adapter.resume({ ...context, input: "follow", sessionId: "pi-s1", sessionFile: "/workspace/.deepsonar-home/.pi/agent/s.jsonl" });
  assert.match(fake.commands[0] ?? "", /^pi --mode rpc --no-approve --no-extensions/);
  assert.doesNotMatch(fake.commands[0] ?? "", /mcp|control-mcp/);
  assert.match(fake.commands[0] ?? "", /--thinking 'high'/);
  assert.match(fake.commands[1] ?? "", /--thinking 'high'/);
  assert.match(fake.commands[1] ?? "", /--session '\/workspace\/\.deepsonar-home\/\.pi\/agent\/s\.jsonl'/);
  assert.match(fake.commands[0] ?? "", /--append-system-prompt \"\$\(cat '\/workspace\/\.deepsonar\/system-prompt\.txt'\)\"/);
  assert.match(fake.commands[1] ?? "", /--append-system-prompt \"\$\(cat '\/workspace\/\.deepsonar\/system-prompt\.txt'\)\"/);
  assert.equal(adapter.encodeGetState?.(), '{"type":"get_state"}\n');
  assert.equal(adapter.encodeSteer?.("即时消息"), '{"type":"steer","message":"即时消息"}\n');
  assert.equal(adapter.encodeFollowUp?.("后续消息"), '{"type":"follow_up","message":"后续消息"}\n');
});

test("只读会话新建和续接均关闭工具，拒绝 Pi 扩展和不支持的 CLI", async () => {
  const sessionId = "0f1f605e-47ce-42ae-ab92-389d42c36569";
  const sessionFile = `/workspace/.deepsonar-home/.pi/agent/sessions/--workspace--/${sessionId}.jsonl`;
  const fake = fakeSandbox();
  const context = { host: fake.host, env: {}, cwd: "/workspace", input: "生成只读状态摘要",
    readOnlyConversation: true, mcpConfigPath: "/workspace/other-mcp.json" } as const;
  const pi = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  await pi.start(context);
  await pi.resume({ ...context, sessionId, sessionFile });
  for (const command of fake.commands) {
    assert.match(command, /--no-extensions --no-tools --no-skills --no-context-files --no-prompt-templates/u);
  }
  assert.ok(fake.commands[1]?.includes(`--session '${sessionFile}'`));
  await assert.rejects(pi.start({ ...context, piExtensions: ["/workspace/.deepsonar-home/.pi/agent/extensions/user.js"] }),
    /PI_READ_ONLY_EXTENSIONS_DENIED/u);
  await assert.rejects(AGENT_CLI_RUNTIME_ADAPTERS.dsh.start(context), /DSH_READ_ONLY_CONVERSATION_UNSUPPORTED/u);
  assert.equal(fake.commands.length, 2);
});

test("Pi 默认关闭扩展，受治理扩展才通过显式路径加载", async () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const fake = fakeSandbox();
  const context = {
    host: fake.host,
    env: {},
    cwd: "/workspace",
    input: "initial",
    mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    piExtensions: ["/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-control.mjs"],
  } as const;
  await adapter.start(context);
  assert.match(fake.commands[0] ?? "", /--no-extensions/);
  assert.doesNotMatch(fake.commands[0] ?? "", /--append-system-prompt/);
  assert.match(fake.commands[0] ?? "", /-e '\/workspace\/\.deepsonar-home\/\.pi\/agent\/extensions\/deepsonar-control\.mjs'/);
  await assert.rejects(
    () => adapter.start({ ...context, piExtensions: ["/workspace/.pi/extensions/project.mjs"] }),
    /PI_EXTENSION_PATH_INVALID/,
  );
  await assert.rejects(
    () => adapter.start({ ...context, piExtensions: ["/opt/deepsonar/pi-extensions/node_modules/pi-web-access/index.ts"] }),
    /PI_EXTENSION_PATH_INVALID/,
  );
  const web = fakeSandbox();
  await adapter.start({
    ...context,
    host: web.host,
    piExtensions: [
      "/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-control.mjs",
      "/workspace/.deepsonar-home/.pi/agent/extensions/pi-web-access.ts",
    ],
  });
  assert.match(web.commands[0] ?? "", /--no-extensions/);
  assert.match(web.commands[0] ?? "", /-e '\/workspace\/\.deepsonar-home\/\.pi\/agent\/extensions\/pi-web-access\.ts'/);
});

test("Pi RPC tool events consume official top-level fields and expose progress", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {};
  const started = adapter.decodeOutput({
    type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" },
  }, state);
  assert.deepEqual(started, [{ type: "assistant", message: { content: [{ type: "tool_use", id: "call_1", name: "bash", input: { command: "ls" } }] } }]);
  const progress = adapter.decodeOutput({
    type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", partialResult: { content: [{ type: "text", text: "working" }] },
  }, state);
  assert.equal(progress[0]?.type, "tool_progress");
  const ended = adapter.decodeOutput({
    type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false,
  }, state);
  assert.deepEqual(ended, [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", is_error: false, content: { content: [{ type: "text", text: "ok" }] } }] } }]);
});

test("Pi RPC failure markers become explicit error results and settlement cannot report success", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {};
  const failed = adapter.decodeOutput({ type: "message_end", message: { stopReason: "aborted" } }, state);
  assert.equal(failed[0]?.is_error, true);
  assert.equal(failed[0]?.result, "Pi message ended: aborted");
  const settled = adapter.decodeOutput({ type: "agent_settled", result: "" }, state);
  assert.equal(settled[0]?.type, "result");
  assert.equal(settled[0]?.is_error, true);
  assert.equal(settled[0]?.result, "Pi message ended: aborted");
});

for (const content of [
  [{ type: "text", text: "partial response" }],
  [{ type: "toolCall", name: "write", arguments: '{"content":"partial' }],
  [{ type: "thinking", thinking: "reasoning only" }],
]) {
  test(`#958 Pi length ${content[0]!.type} is explicit truncation, not ordinary settled or immediate failure`, () => {
    const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
    const state = {};
    const events = adapter.decodeOutput({ type: "message_end", message: { role: "assistant", stopReason: "length", content,
      usage: { input: 124_024, output: 1 } } }, state);
    assert.ok(events.some(event => event.code === "PI_RESPONSE_TRUNCATED" && event.stop_reason === "length"));
    assert.ok(events.every(event => event.is_error !== true && event.type !== "result"));
    const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, state);
    assert.equal(settled[0]?.type, "agent_settled");
    assert.equal(settled[0]?.truncated, true);
    assert.equal(settled[0]?.stop_reason, "length");
    const compaction = adapter.decodeOutput({ type: "compaction_end", reason: "threshold", result: null, aborted: false }, state);
    assert.ok(compaction.every(event => event.type === "context.compaction_unknown"));
    const failed = adapter.decodeOutput({ type: "compaction_end", reason: "threshold", result: null,
      errorMessage: "Auto-compaction failed: 403 Forbidden; generation hit the token cap and the summary is incomplete" }, state);
    assert.equal(failed[0]?.is_error, true);
    assert.equal(failed[0]?.runnerErrorSource, "process");
    assert.match(String(failed[0]?.result), /403 Forbidden/u);
  });
}

test("Pi RPC response failures remain failed through settlement", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {};
  const failed = adapter.decodeOutput({ type: "response", command: "prompt", success: false, error: "upstream unavailable" }, state);
  assert.equal(failed[0]?.is_error, true);
  const settled = adapter.decodeOutput({ type: "agent_settled", result: "" }, state);
  assert.equal(settled[0]?.type, "result");
  assert.equal(settled[0]?.is_error, true);
});

test("#1141 Pi 1.6.0 的 user/toolResult message_start 是已知会话边界，不再记成 unrecognized_stream_type", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {};
  for (const role of ["assistant", "user", "toolResult", "custom"]) {
    assert.deepEqual(
      adapter.decodeOutput({ type: "message_start", message: { role } }, state),
      [],
      `message_start(role=${role}) 必须按已知会话边界解码，不能兜成 unknown_runtime`,
    );
  }
  // 现场证据对齐：告警里的 chars=13 / hash=b25782c0643f9ee7 正是原始 type message_start
  // （reporter 以原始 Pi 行取 type，因此非 assistant 起始会以该哈希刷 unrecognized_stream_type）。
  assert.equal(createHash("sha256").update("message_start").digest("hex").slice(0, 16), "b25782c0643f9ee7");

  const warnings: unknown[] = [];
  const sequence = [
    { type: "agent_start" },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_start", message: { role: "toolResult", toolCallId: "call-1", content: [] } },
    { type: "message_start", message: { role: "user", content: [{ type: "text", text: "next" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
  ];
  for (const line of sequence) {
    for (const event of adapter.decodeOutput(line, state)) {
      warnings.push(...mapCliEvent(event, () => {}).warnings);
    }
  }
  assert.deepEqual(warnings, [], "1.6.0 的会话边界序列不应产生任何 unknown_runtime_event");
});

test("#1679 Pi 1.10.0 摘要重试三类事件按已知边界解码，保留真实压缩失败且不误判完成", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const retryTypes = [
    ["summarization_retry_scheduled", "ff97650747fb0aeb"],
    ["summarization_retry_attempt_start", "6978db77064e448f"],
    ["summarization_retry_finished", "241b161ae484839c"],
  ] as const;

  for (const [type, expectedHash] of retryTypes) {
    assert.equal(createHash("sha256").update(type).digest("hex").slice(0, 16), expectedHash);
    const record = parsePiJsonlRecord(JSON.stringify({ type, attempt: 1, summary: "never-log-summary-body" }));
    assert.deepEqual(adapter.decodeOutput(record, {}), [], `${type} 必须按已知边界解码，不产生 unknown_runtime`);
  }

  // 序列 1：摘要重试后成功，三类重试事件不产生 unknown_runtime_event，也不把 retry_finished 当作任务完成。
  const successState: Record<string, unknown> = {};
  const successWarnings: unknown[] = [];
  const successEvents: Record<string, unknown>[] = [];
  for (const raw of [
    { type: "compaction_start", reason: "threshold" },
    { type: "summarization_retry_scheduled", attempt: 1, delayMs: 1000 },
    { type: "summarization_retry_attempt_start", attempt: 1 },
    { type: "summarization_retry_finished", attempt: 1, success: true },
    { type: "compaction_end", reason: "threshold", result: { summary: "compacted" }, aborted: false },
  ]) {
    const parsed = parsePiJsonlRecord(JSON.stringify(raw));
    const decoded = adapter.decodeOutput(parsed, successState);
    for (const ev of decoded) {
      successEvents.push(ev);
      if (raw.type.startsWith("summarization_retry_")) {
        successWarnings.push(...mapCliEvent(ev, () => {}).warnings);
      }
    }
    if (raw.type.startsWith("summarization_retry_")) {
      assert.deepEqual(decoded, []);
    }
  }
  assert.deepEqual(successWarnings, []);
  assert.equal(successEvents.some(ev => ev.type === "agent_settled" || ev.type === "result"), false);

  // 序列 2：摘要重试最终失败，保留真实压缩失败原因，retry_finished 不会覆盖或放行失败态。
  const failState: Record<string, unknown> = {};
  const failWarnings: unknown[] = [];
  let failureEvent: Record<string, unknown> | undefined;
  for (const raw of [
    { type: "compaction_start", reason: "threshold" },
    { type: "summarization_retry_scheduled", attempt: 1, delayMs: 1000 },
    { type: "summarization_retry_attempt_start", attempt: 1 },
    { type: "summarization_retry_finished", attempt: 1, success: false },
    { type: "compaction_end", reason: "threshold", aborted: false, errorMessage: "Auto-compaction failed: upstream 503" },
  ]) {
    const parsed = parsePiJsonlRecord(JSON.stringify(raw));
    const decoded = adapter.decodeOutput(parsed, failState);
    for (const ev of decoded) {
      if (ev.is_error === true) failureEvent = ev;
      if (raw.type.startsWith("summarization_retry_")) {
        failWarnings.push(...mapCliEvent(ev, () => {}).warnings);
      }
    }
    if (raw.type.startsWith("summarization_retry_")) {
      assert.deepEqual(decoded, []);
    }
  }
  assert.deepEqual(failWarnings, []);
  assert.equal(failureEvent?.is_error, true);
  assert.match(String(failureEvent?.result), /Auto-compaction failed: upstream 503/);
  // retry_finished 之后再收到 agent_settled 仍保持失败，不会翻成成功。
  const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, failState);
  assert.equal(settled[0]?.type, "result");
  assert.equal(settled[0]?.is_error, true);

  // 未知类型与非法输入仍保持 fail-closed 校验。
  assert.throws(() => parsePiJsonlRecord(JSON.stringify({ type: "summarization_retry_unknown" })), /PI_RPC_UNEXPECTED_EVENT/);
  assert.throws(() => parsePiJsonlRecord("not-json"), /PI_RPC_INVALID_JSON/);
  const unknownDecoded = adapter.decodeOutput({ type: "summarization_retry_unknown" }, {});
  assert.equal(unknownDecoded[0]?.type, "unknown_runtime");
});

test("#1740 Pi 自动压缩包装的 COMPLETION_ALREADY_ACCEPTED 保留结构化完成拒绝来源，不覆盖先验错误且防伪造", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;

  // 1) 线上现场顺序：先 message_end 收到 COMPLETION_ALREADY_ACCEPTED，后 compaction_end 包装同一拒绝码，
  //    再到达 agent_settled 时保留干净主消息完成拒绝与结构化错误码，不再被降级为 process。
  for (const errorMessage of [
    "Auto-compaction failed: Turn prefix summarization failed: COMPLETION_ALREADY_ACCEPTED",
    "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
  ]) {
    const state: Record<string, unknown> = {};
    assert.deepEqual(adapter.decodeOutput({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [] },
    }, state), []);
    const compaction = adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: false, errorMessage,
    }, state);
    assert.equal(compaction.some(ev => ev.is_error === true || ev.type === "result"), false);
    assert.equal(compaction[0]?.type, "context.compaction_unknown");
    assert.equal(state.failed, undefined);
    const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, state);
    assert.equal(settled[0]?.type, "result");
    assert.equal(settled[0]?.is_error, true);
    assert.equal(settled[0]?.result, "Pi message ended: error: COMPLETION_ALREADY_ACCEPTED");
    assert.equal(settled[0]?.runnerErrorSource, undefined);
    assert.equal(settled[0]?.runnerErrorCode, "COMPLETION_ALREADY_ACCEPTED");
  }

  // 2) 直接触发自动压缩顺序（无前置错误 message_end），覆盖所有合法压缩外壳及 result=undefined/null。
  for (const resultField of [undefined, null] as const) {
    for (const errorMessage of [
      "Auto-compaction failed: Turn prefix summarization failed: COMPLETION_ALREADY_ACCEPTED",
      "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
      "Auto-compaction failed: COMPLETION_ALREADY_ACCEPTED",
      "Context overflow recovery failed: Summarization failed: 409: COMPLETION_ALREADY_ACCEPTED",
      "Compaction failed: Turn prefix summarization failed: 409 Completion already accepted; reconcile its receipt",
      "Summarization failed: A completion is already durably accepted; read its receipt",
    ]) {
      const state: Record<string, unknown> = {};
      const line: Record<string, unknown> = { type: "compaction_end", reason: "threshold", aborted: false, errorMessage };
      if (resultField === null) line.result = null;
      const compaction = adapter.decodeOutput(line, state);
      assert.equal(compaction.some(ev => ev.is_error === true || ev.type === "result"), false, errorMessage);
      const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, state);
      assert.equal(settled[0]?.type, "result");
      assert.equal(settled[0]?.is_error, true);
      assert.equal(settled[0]?.result, errorMessage);
      assert.equal(settled[0]?.runnerErrorSource, undefined);
      assert.equal(settled[0]?.runnerErrorCode, "COMPLETION_ALREADY_ACCEPTED");
    }
  }

  // 3) 先有真实消息失败或 update-only 进程错误时，后续压缩完成拒绝不得覆盖或提权原失败。
  {
    const state: Record<string, unknown> = {};
    adapter.decodeOutput({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "403 Forbidden", content: [] },
    }, state);
    adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: false,
      errorMessage: "Auto-compaction failed: Turn prefix summarization failed: COMPLETION_ALREADY_ACCEPTED",
    }, state);
    const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, state);
    assert.equal(settled[0]?.result, "Pi message ended: error: 403 Forbidden");
    assert.equal(settled[0]?.runnerErrorCode, undefined);
  }
  {
    const state: Record<string, unknown> = {};
    adapter.decodeOutput({
      type: "message_update",
      assistantMessageEvent: {
        type: "error",
        error: { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [] },
      },
    }, state);
    adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: false,
      errorMessage: "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
    }, state);
    const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, state);
    assert.equal(settled[0]?.runnerErrorSource, "process");
    assert.equal(settled[0]?.runnerErrorCode, undefined);
  }

  // 4) 压缩完成拒绝之后发生真实错误（后续 message_end 错误、aborted 或普通压缩失败）必须覆盖为真实失败。
  {
    const state: Record<string, unknown> = {};
    adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: false,
      errorMessage: "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
    }, state);
    adapter.decodeOutput({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "upstream 500", content: [] },
    }, state);
    const settled = adapter.decodeOutput({ type: "agent_settled", aborted: false }, state);
    assert.equal(settled[0]?.result, "Pi message ended: error: upstream 500");
    assert.equal(settled[0]?.runnerErrorCode, undefined);
  }
  {
    const state: Record<string, unknown> = {};
    adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: false,
      errorMessage: "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
    }, state);
    const settled = adapter.decodeOutput({ type: "agent_settled", aborted: true }, state);
    assert.equal(settled[0]?.result, "Pi agent aborted");
    assert.equal(settled[0]?.runnerErrorSource, "process");
    assert.equal(settled[0]?.runnerErrorCode, undefined);
  }

  // 5) 伪造、夹带文本、裸码、JSON 包装、Unicode 长 s 折叠、aborted=true 全部保留 process 失败且无结构化码。
  for (const forged of [
    "COMPLETION_ALREADY_ACCEPTED",
    "Auto-compaction failed: 403 Forbidden: COMPLETION_ALREADY_ACCEPTED",
    "Auto-compaction failed: Turn prefix summarization failed: COMPLETION_ALREADY_ACCEPTED (retry suppressed)",
    'Auto-compaction failed: {"error":{"message":"COMPLETION_ALREADY_ACCEPTED"}}',
    "Auto-compaction failed: Turn prefix \u017fummarization failed: COMPLETION_ALREADY_ACCEPTED",
    "unrelated: Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
  ]) {
    const state: Record<string, unknown> = {};
    const events = adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: false, result: null, errorMessage: forged,
    }, state);
    assert.equal(events[0]?.is_error, true, forged);
    assert.equal(events[0]?.runnerErrorSource, "process", forged);
    assert.equal(events[0]?.runnerErrorCode, undefined, forged);
  }
  {
    const state: Record<string, unknown> = {};
    const events = adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", aborted: true,
      errorMessage: "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED",
    }, state);
    assert.equal(events[0]?.result, "Pi context compaction aborted");
    assert.equal(events[0]?.runnerErrorSource, "process");
    assert.equal(events[0]?.runnerErrorCode, undefined);
  }
  // 6) result: null 且无 errorMessage 时仍保持原裸失败消息；有普通 errorMessage 时保留真实错误文本。
  {
    const bare = adapter.decodeOutput({ type: "compaction_end", reason: "threshold", result: null, aborted: false }, {});
    assert.equal(bare[0]?.result, "Pi context compaction failed");
    const detailed = adapter.decodeOutput({
      type: "compaction_end", reason: "threshold", result: null, aborted: false,
      errorMessage: "Auto-compaction failed: upstream 503",
    }, {});
    assert.equal(detailed[0]?.result, "Auto-compaction failed: upstream 503");
    assert.equal(detailed[0]?.runnerErrorSource, "process");
    assert.equal(detailed[0]?.runnerErrorCode, undefined);
  }

  // 7) DSH 结构化 turn/end 拒绝同步产出 runnerErrorCode，JSON-RPC process 失败不产出该码。
  {
    const dsh = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
    const state: Record<string, unknown> = { sessionId: "dsh-session-1740" };
    dsh.decodeOutput({
      method: "session.event",
      params: {
        sessionId: "dsh-session-1740",
        event: { type: "turn/end", data: { reason: { kind: "error", message: "COMPLETION_ALREADY_ACCEPTED" } } },
      },
    }, state);
    const settled = dsh.decodeOutput({
      method: "session.status",
      params: { sessionId: "dsh-session-1740", status: "idle" },
    }, state);
    assert.equal(settled[0]?.result, "DSH turn ended: error: COMPLETION_ALREADY_ACCEPTED");
    assert.equal(settled[0]?.runnerErrorSource, undefined);
    assert.equal(settled[0]?.runnerErrorCode, "COMPLETION_ALREADY_ACCEPTED");
    const rpcErr = dsh.decodeOutput({ id: "req-1", error: { message: "COMPLETION_ALREADY_ACCEPTED" } }, {});
    assert.equal(rpcErr[0]?.runnerErrorSource, "process");
    assert.equal(rpcErr[0]?.runnerErrorCode, undefined);
  }
});

test("适配器只接受带完整身份的压缩事件，缺字段时记录未知", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {
    contextIdentity: {
      context_id: "ctx_1234567890abcdef1234567890abcdef",
      context_revision: 0,
      adapter_id: "pi",
      adapter_version: adapter.version,
      runtime_identity: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      transform_chain_digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  };
  const unknown = adapter.decodeOutput({ type: "context.compacted", event_id: "compact-1" }, state);
  assert.deepEqual(unknown, [{ type: "context.compaction_unknown", source: "adapter", reason: "压缩事件缺少完整上下文身份或摘要" }]);
  const observed = adapter.decodeOutput({
    type: "context.compacted",
    event_id: "compact-1",
    context_id: state.contextIdentity.context_id,
    context_revision: 1,
    adapter_id: state.contextIdentity.adapter_id,
    adapter_version: state.contextIdentity.adapter_version,
    runtime_identity: state.contextIdentity.runtime_identity,
    transform_chain_digest: state.contextIdentity.transform_chain_digest,
    policy: "automatic",
    boundary: { kind: "tail", retained_tail_count: 2, retained_tail_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
    input_digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    output_digest: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  }, state);
  assert.equal(observed[0]?.type, "context.compacted");
  assert.equal(observed[0]?.context_id, state.contextIdentity.context_id);
});

test("所有治理 CLI 都声明 interactiveTerminal", () => {
  for (const adapter of Object.values(AGENT_CLI_RUNTIME_ADAPTERS)) {
    assert.equal(adapter.capabilities.interactiveTerminal, true, adapter.id);
    assert.doesNotThrow(() => requireAgentCliRuntimeAdapter(adapter.id));
  }
});

test("Pi 空 content 且零 usage 的 message_end 按协议错误失败", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const failed = adapter.decodeOutput({
    type: "message_end",
    message: { content: [], usage: { input: 0, output: 0 } },
  }, {});
  assert.deepEqual(failed, [{ type: "result", subtype: "error", is_error: true, result: "PI_EMPTY_MODEL_RESPONSE" }]);
  const state = { streamedText: "已有输出" };
  assert.deepEqual(adapter.decodeOutput({
    type: "message_end",
    message: { content: [], usage: { input: 0, output: 0 } },
  }, state), []);
});

const PI_ISSUE_320_SAMPLE = "OpenAI API error (401): {\"message\":\"无效的令牌 (request id: 20260901210556871436957gdfwdwZcW5EDY)\",\"type\":\"new_api_error\"}";

test("preferInnerJsonErrorMessage 提取最内层 message 并在失败时回退原文", () => {
  const sample = preferInnerJsonErrorMessage(PI_ISSUE_320_SAMPLE);
  assert.equal(sample.message, "OpenAI API error (401): 无效的令牌 (request id: 20260901210556871436957gdfwdwZcW5EDY)");
  assert.equal(sample.detail, PI_ISSUE_320_SAMPLE);
  assert.equal(
    preferInnerJsonErrorMessage("{\"error\":{\"message\":\"{\\\"message\\\":\\\"innermost\\\"}\"}}").message,
    "innermost",
  );
  assert.equal(
    preferInnerJsonErrorMessage("{\"message\":\"OpenAI API error (401): {\\\"message\\\":\\\"无效的令牌\\\"}\"}").message,
    "OpenAI API error (401): 无效的令牌",
  );
  assert.equal(preferInnerJsonErrorMessage("{\"message\":\"\",\"type\":\"new_api_error\"}").message, "{\"message\":\"\",\"type\":\"new_api_error\"}");
  assert.equal(preferInnerJsonErrorMessage("OpenAI API error (401): {not-json").message, "OpenAI API error (401): {not-json");
  assert.equal(preferInnerJsonErrorMessage("connection refused").message, "connection refused");
  assert.equal(preferInnerJsonErrorMessage("connection refused").detail, undefined);
  const secret = preferInnerJsonErrorMessage("{\"message\":\"unauthorized\",\"api_key\":\"sk-secret-value\"}");
  assert.equal(secret.message, "unauthorized");
  assert.equal(secret.detail, undefined);
  assert.doesNotMatch(secret.message, /sk-secret-value|api_key/);
});

test("Pi message_end error 保留脱敏后的上游 errorMessage", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {};
  const expected = "Pi message ended: error: OpenAI API error (401): 无效的令牌 (request id: 20260901210556871436957gdfwdwZcW5EDY)";
  const failed = adapter.decodeOutput({
    type: "message_end",
    message: { stopReason: "error", errorMessage: PI_ISSUE_320_SAMPLE },
  }, state);
  assert.deepEqual(failed, [], "模型消息错误须等原生重试或结算");
  const settled = adapter.decodeOutput({ type: "agent_settled", result: "" }, state);
  assert.deepEqual(settled, [
    { type: "result", subtype: "error", is_error: true, result: expected, detail: `Pi message ended: error: ${PI_ISSUE_320_SAMPLE}` },
  ]);
  const mapped = mapCliEvent(settled[0]!, () => {});
  assert.equal(mapped.isError, true);
  assert.equal(mapped.errorDetail, expected);
  assert.equal(mapped.runnerErrorSource, undefined, "模型拒绝保持 structured_terminal 来源");
  assert.equal(settled[0]?.is_error, true);
  assert.equal(settled[0]?.result, expected);

  const secretState = {};
  assert.deepEqual(adapter.decodeOutput({
    type: "message_end",
    message: { stopReason: "error", errorMessage: "{\"message\":\"unauthorized\",\"api_key\":\"sk-secret-value\"}" },
  }, secretState), []);
  const secret = adapter.decodeOutput({ type: "agent_settled" }, secretState);
  assert.equal(secret[0]?.is_error, true);
  assert.equal(secret[0]?.result, "Pi message ended: error: unauthorized");
  assert.equal(secret[0]?.detail, undefined);
  assert.doesNotMatch(JSON.stringify(secret[0]), /sk-secret-value|api_key/);
});

test("Pi error / extension_error 优先展示嵌入 JSON 的 message", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const expected = "OpenAI API error (401): 无效的令牌 (request id: 20260901210556871436957gdfwdwZcW5EDY)";
  assert.deepEqual(adapter.decodeOutput({ type: "error", error: PI_ISSUE_320_SAMPLE }, {}), [
    { type: "result", subtype: "error", is_error: true, result: expected, detail: PI_ISSUE_320_SAMPLE, runnerErrorSource: "process" },
  ]);
  assert.deepEqual(adapter.decodeOutput({ type: "extension_error", message: PI_ISSUE_320_SAMPLE }, {}), [
    { type: "result", subtype: "error", is_error: true, result: expected, detail: PI_ISSUE_320_SAMPLE, runnerErrorSource: "process" },
  ]);
  assert.deepEqual(adapter.decodeOutput({ type: "error", errorMessage: PI_ISSUE_320_SAMPLE }, {}), [
    { type: "result", subtype: "error", is_error: true, result: expected, detail: PI_ISSUE_320_SAMPLE, runnerErrorSource: "process" },
  ]);
  assert.deepEqual(adapter.decodeOutput({ type: "error", error: "connection refused" }, {}), [
    { type: "result", subtype: "error", is_error: true, result: "connection refused", runnerErrorSource: "process" },
  ]);
  assert.deepEqual(adapter.decodeOutput({ type: "response", command: "prompt", success: false, error: PI_ISSUE_320_SAMPLE }, {}), [
    { type: "result", subtype: "error", is_error: true, result: expected, detail: PI_ISSUE_320_SAMPLE, runnerErrorSource: "process" },
  ]);
});

test("preferInnerJsonErrorMessage 跳过前缀非 JSON 花括号继续解析后续 JSON 错误", () => {
  const prefixed = "{ctx} upstream failed: {\"error\":{\"message\":\"rate limit exceeded\"}}";
  assert.deepEqual(preferInnerJsonErrorMessage(prefixed), {
    message: "{ctx} upstream failed: rate limit exceeded",
    detail: prefixed,
  });
  const nestedInvalid = "{not-json: {\"error\":{\"message\":\"inner error\"}}}";
  assert.deepEqual(preferInnerJsonErrorMessage(nestedInvalid), {
    message: "{not-json: inner error",
    detail: nestedInvalid,
  });
  const nestedValidNonError = "{ctx: {\"id\": 1}} upstream failed: {\"error\":{\"message\":\"rate limit exceeded\"}}";
  assert.deepEqual(preferInnerJsonErrorMessage(nestedValidNonError), {
    message: "{ctx: {\"id\": 1}} upstream failed: rate limit exceeded",
    detail: nestedValidNonError,
  });
  const metadataPrefixWithSecret = "{\"trace_id\":\"req-1\"} OpenAI API error (401): {\"error\":{\"message\":\"bad key\",\"token\":\"tok-secret\"}}";
  const redacted = preferInnerJsonErrorMessage(metadataPrefixWithSecret);
  assert.deepEqual(redacted, {
    message: "{\"trace_id\":\"req-1\"} OpenAI API error (401): bad key",
  });
  assert.doesNotMatch(redacted.message, /tok-secret/);
  const singleNonError = "{\"meta\":{\"message\":\"inner\"}}";
  assert.deepEqual(preferInnerJsonErrorMessage(singleNonError), {
    message: singleNonError,
  });
  const unclosedBraces = "{".repeat(8192);
  assert.deepEqual(preferInnerJsonErrorMessage(unclosedBraces), { message: unclosedBraces });
  const repeatedInvalid = "{a}".repeat(2730);
  assert.deepEqual(preferInnerJsonErrorMessage(repeatedInvalid), { message: repeatedInvalid });
  const overlongPrefix = `${"x".repeat(8192)} {\"error\":{\"message\":\"too far\"}}`;
  assert.deepEqual(preferInnerJsonErrorMessage(overlongPrefix), { message: overlongPrefix });
});

test("Pi message_update error 非 assistant 兜底同样解包内嵌 JSON 并脱敏敏感字段", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const expected = "OpenAI API error (401): 无效的令牌 (request id: 20260901210556871436957gdfwdwZcW5EDY)";
  assert.deepEqual(adapter.decodeOutput({
    type: "message_update",
    assistantMessageEvent: { type: "error", error: PI_ISSUE_320_SAMPLE },
  }, {}), [
    { type: "result", subtype: "error", is_error: true, result: expected, detail: PI_ISSUE_320_SAMPLE, runnerErrorSource: "process" },
  ]);
  const secretEvents = adapter.decodeOutput({
    type: "message_update",
    assistantMessageEvent: {
      type: "error",
      error: { message: "{\"message\":\"unauthorized\",\"api_key\":\"sk-secret-value\"}" },
    },
  }, {});
  assert.equal(secretEvents[0]?.is_error, true);
  assert.equal(secretEvents[0]?.result, "unauthorized");
  assert.equal(secretEvents[0]?.detail, undefined);
  assert.equal(secretEvents[0]?.runnerErrorSource, "process");
  assert.doesNotMatch(JSON.stringify(secretEvents[0]), /sk-secret-value|api_key/);
  const prefixed = "{ctx} OpenAI API error (401): {\"error\":{\"message\":\"bad key\",\"token\":\"tok-secret\"}}";
  const prefixedEvents = adapter.decodeOutput({
    type: "message_update",
    assistantMessageEvent: { type: "error", error: prefixed },
  }, {});
  assert.deepEqual(prefixedEvents, [
    { type: "result", subtype: "error", is_error: true, result: "{ctx} OpenAI API error (401): bad key", runnerErrorSource: "process" },
  ]);
});

test("DSH JSON-RPC 错误同样提取嵌入 JSON message", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const raw = "OpenAI API error (401): {\"message\":\"unauthorized client detected\"}";
  assert.deepEqual(adapter.decodeOutput({ jsonrpc: "2.0", id: "1", error: { message: raw } }, {}), [
    { type: "result", subtype: "error", is_error: true, result: "OpenAI API error (401): unauthorized client detected", detail: raw, runnerErrorSource: "process" },
  ]);
  assert.deepEqual(adapter.decodeOutput({ jsonrpc: "2.0", id: "1", error: { code: -32000 } }, {}), [
    { type: "result", subtype: "error", is_error: true, result: "DSH JSON-RPC request failed", runnerErrorSource: "process" },
  ]);
});

test("Pi 只有 agent_settled 产生结算信号，agent_end 不产生成功结果", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  const state = {};
  assert.deepEqual(adapter.decodeOutput({ type: "response", command: "get_state", success: true, data: { sessionId: "pi-s1", sessionFile: "/workspace/.deepsonar-home/.pi/agent/s.jsonl" } }, state), []);
  const update = adapter.decodeOutput({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "完成" } }, state);
  assert.equal(contentType(update[0]), "text");
  assert.deepEqual(adapter.decodeOutput({ type: "agent_end" }, state), [{ type: "agent_end" }]);
  const settled = adapter.decodeOutput({ type: "agent_settled" }, state);
  assert.equal(settled[0]?.type, "agent_settled");
  assert.equal(settled[0]?.session_file, "/workspace/.deepsonar-home/.pi/agent/s.jsonl");
});

test("CLI adapters do not import provider SDKs", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./runtime-adapters.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /agentbox-sdk|@alibaba-group\/opensandbox/);
});

function loadJsonlFixture(name: string): Record<string, unknown>[] {
  return readFileSync(new URL(`./fixtures/cli-decode/${name}`, import.meta.url), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("Pi terminal-error runtime fixture covers required decode fields and unknown frames", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  assert.equal(adapter.version, "1.12.0");
  const state: Record<string, unknown> = {};
  const decoded = loadJsonlFixture("pi-0.84.4.runtime.jsonl").flatMap((line) => adapter.decodeOutput(line, state));
  assert.equal(state.sessionId, "pi-sess-0844");
  assert.equal(state.sessionFile, "/workspace/.deepsonar-home/.pi/agent/pi-sess-0844.jsonl");
  assert.ok(decoded.some((event) => contentType(event) === "text"));
  assert.ok(decoded.some((event) => contentType(event) === "thinking"));
  assert.ok(decoded.some((event) => event.type === "assistant" && JSON.stringify(event).includes("tool_use")));
  assert.ok(decoded.some((event) => event.type === "tool_progress"));
  assert.ok(decoded.some((event) => event.type === "user" && JSON.stringify(event).includes("tool_result")));
  assert.ok(decoded.some((event) => event.is_error === true && String(event.result).includes("无效的令牌")));
  assert.equal(decoded.some((event) => event.type === "agent_settled"), false);
  assert.ok(decoded.some((event) => event.type === "unknown_runtime"));
  assert.throws(() => parsePiJsonlRecord(JSON.stringify({ type: "future_unknown_event" })), /PI_RPC_UNEXPECTED_EVENT/);
});

test("DSH runtime fixture（录制于 0.2.0-rc.2）covers required decode fields and unknown frames", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  assert.equal(adapter.version, "0.2.2-rc.1");
  const state = {
    sessionId: "session-dsh-020rc2",
    dshInitializeRequestId: "deepsonar-initialize-1",
    dshInitialInput: "检查入口",
    cwd: "/workspace",
  };
  const decoded = loadJsonlFixture("dsh-0.2.0-rc.2.runtime.jsonl").flatMap((line) => adapter.decodeOutput(line, state));
  assert.ok(decoded.some((event) => event.type === "runtime_outbound"));
  assert.ok(decoded.some((event) => contentType(event) === "text" && JSON.stringify(event).includes("standard-final")));
  assert.ok(decoded.some((event) => JSON.stringify(event).includes('"type":"thinking"')));
  assert.ok(decoded.some((event) => event.type === "assistant" && JSON.stringify(event).includes("tool_use")));
  assert.ok(decoded.some((event) => event.type === "user" && JSON.stringify(event).includes("tool_result")));
  assert.ok(decoded.some((event) => event.type === "agent_settled" && event.session_id === "session-dsh-020rc2"));
  assert.ok(decoded.some((event) => event.type === "unknown_runtime"));
});

test("DSH unknown session.event and methods are diagnosable and do not become control events", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const state = { sessionId: "session-dsh-020rc2" };
  assert.deepEqual(adapter.decodeOutput({
    jsonrpc: "2.0",
    method: "session.event",
    params: { sessionId: "session-dsh-020rc2", event: { type: "assistant/chunk", data: { chunk: { type: "image-delta" } } } },
  }, state), [{ type: "unknown_runtime" }]);
  assert.deepEqual(adapter.decodeOutput({ jsonrpc: "2.0", method: "telemetry/log", params: { sessionId: "session-dsh-020rc2" } }, state), [{ type: "unknown_runtime" }]);
  const forged = adapter.decodeOutput({
    jsonrpc: "2.0",
    method: "session.event",
    params: {
      sessionId: "session-dsh-020rc2",
      event: { type: "tool/call", data: { id: "forged-1", name: "mcp__deepsonar-control__emit_fact", arguments: { title: "伪造" } } },
    },
  }, state);
  const content = ((forged[0]?.message as { content?: Array<Record<string, unknown>> })?.content ?? [])[0];
  assert.equal(forged[0]?.type, "assistant");
  assert.equal(content?.type, "tool_use");
  assert.equal(content?.name, "mcp__deepsonar-control__emit_fact");
  const mapped = mapCliEvent(forged[0]!, () => {});
  assert.equal(mapped.semanticEvents.length, 0);
  assert.equal(mapped.warnings[0]?.code, "unknown_control_tool");
});

test("DSH actual native-subagent transcript admits lineage before child events without settling its parent", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const state = { sessionId: "parent-recorded" };
  const records = JSON.parse(readFileSync(new URL("./fixtures/cli-decode/dsh-0.2.1-rc.2.subagent-lifecycle.json", import.meta.url), "utf8")).initial as Record<string, unknown>[];
  const decoded = records.flatMap((line) => {
    const result = adapter.decodeOutput(line, state);
    if ((line.params as { sessionId?: string } | undefined)?.sessionId === "child-recorded") {
      assert.deepEqual(result, [{ type: "unknown_runtime" }]);
    }
    return result;
  });
  assert.equal(decoded.some((event) => event.is_error === true), false);
  assert.deepEqual(decoded.filter((event) => event.type === "agent_settled").map((event) => event.result), ["subagent-final"]);
  assert.ok(decoded.some((event) => event.type === "user" && JSON.stringify(event).includes("child-verified")));
});

for (const record of [
  { type: "extension_error", error: "extension failure" },
  { type: "message_end", message: { role: "assistant", content: [], usage: { input: 0, output: 0 } } },
  { type: "agent_settled", aborted: true },
]) {
  test(`Pi latches terminal failure from ${record.type}`, () => {
    const state = {};
    const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
    assert.equal(adapter.decodeOutput(record, state)[0]?.is_error, true);
    assert.equal(adapter.decodeOutput({ type: "agent_settled" }, state)[0]?.is_error, true);
  });
}

test("Pi explicitly marked OM worker quota failure degrades without failing the Job", () => {
  const state = {};
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  assert.deepEqual(adapter.decodeOutput({
    type: "message_end",
    message: { role: "custom", customType: "deepsonar.om.status", content: "Worker unavailable",
      details: { code: "PI_OM_WORKER_QUOTA_EXHAUSTED", fallback: "native_compaction" } },
  }, state), [{
    type: "runtime.diagnostic",
    code: "pi_om_worker_degraded",
    failure_class: "expected_worker",
    fallback: "native_compaction",
  }]);
  assert.equal(adapter.decodeOutput({ type: "agent_settled" }, state)[0]?.is_error, undefined);
});

test("Pi never downgrades extension_error, even with an expected-worker marker", () => {
  const state = {};
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  assert.equal(adapter.decodeOutput({ type: "extension_error", error: "PI_OM_WORKER_TRANSIENT" }, state)[0]?.is_error, true);
  assert.equal(adapter.decodeOutput({ type: "agent_settled" }, state)[0]?.is_error, true);
});

test("Pi admits the official entry_appended frame and exposes only OM ledger identity", () => {
  const record = { type: "entry_appended", entry: { type: "custom", id: "ledger-1", parentId: "source-1",
    customType: "om.observations.recorded", data: { observations: [{ id: "abcdef123456", content: "private memory" }] } } };
  assert.deepEqual(parsePiJsonlRecord(JSON.stringify(record)), record);
  assert.deepEqual(AGENT_CLI_RUNTIME_ADAPTERS.pi.decodeOutput(record, {}), [{ type: "runtime.diagnostic",
    code: "pi_om_entry_appended", custom_type: "om.observations.recorded", entry_id: "ledger-1" }]);
});

test("Pi OM permission/protocol/unknown-effect failures remain sticky hard failures", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  for (const error of ["PI_OM_PERMISSION_DENIED", "PI_OM_PROTOCOL_CORRUPTION", "PI_OM_UNKNOWN_EFFECT"]) {
    const state = {};
    assert.equal(adapter.decodeOutput({ type: "extension_error", error }, state)[0]?.is_error, true);
    assert.equal(adapter.decodeOutput({ type: "agent_settled" }, state)[0]?.is_error, true);
  }
});


test("DSH Docker smoke uses the production allowlisted profile tree", async () => {
  const smoke = await import(new URL("../../../agent-harness/dsh-cordis-smoke-config.mjs", import.meta.url).href);
  for (const taskMode of ["standard", "ptc"] as const) {
    const providerConfig = { providers: { smoke: { api: "openai-completions" } } };
    const options = { taskMode, cwd: "/workspace", providerConfig,
      privateCredentialPath: "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/gateway-token",
      credentialProvider: "smoke" };
    const production = parse(buildDshProfilePatch(options).replace(/^\s+personaPrefix:.*$/mu, "        personaPrefix: DeepSonar isolated SDK smoke"));
    assert.deepEqual(production, JSON.parse(smoke.buildDshProfilePatch(options)));
    const governed = parse(buildDshProfilePatch({ ...options, governedRequestBudget: true })
      .replace(/^\s+personaPrefix:.*$/mu, "        personaPrefix: DeepSonar isolated SDK smoke"));
    const expected = structuredClone(production);
    expected[0].insert.find((plugin: { id: string }) => plugin.id === "llm-pi-ai").name = DSH_REQUEST_BUDGET_PLUGIN;
    assert.deepEqual(governed, expected, "budgeting replaces exactly one official provider entry without adding a bypass");
    assert.equal(governed[0].insert.filter((plugin: { name: string }) => plugin.name === "@deepseek-ai/dsh-llm-pi-ai").length, 0);
  }
});

test("DSH RC rejects unscoped lifecycle and keeps child status separate", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
  const state = { sessionId: "session-parent" };
  for (const method of ["session.event", "session.status"]) {
    for (const sessionId of [undefined, "", "session-other"]) {
      const decoded = adapter.decodeOutput({ jsonrpc: "2.0", method, params: { sessionId, status: "idle" } }, state);
      assert.equal(decoded[0]?.result, "DSH_JSONRPC_SESSION_MISMATCH");
    }
  }
  assert.deepEqual(adapter.decodeOutput({ jsonrpc: "2.0", method: "subagent.started", params: { parentSessionId: "session-parent", childSessionId: "child" } }, state), []);
  assert.deepEqual(adapter.decodeOutput({ jsonrpc: "2.0", method: "session.status", params: { sessionId: "child", status: "idle" } }, state), [{ type: "unknown_runtime" }]);
  const user = adapter.decodeOutput({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "session-parent", event: { type: "user/message", data: { id: "user-id", role: "user", content: [{ type: "text", text: "RC direct message" }] } } } }, state);
  assert.match(JSON.stringify(user), /RC direct message/);
  const tool = adapter.decodeOutput({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "session-parent", event: { type: "tool/result", data: { message: { id: "message-id", toolCallId: "call-id", isError: true, content: [{ type: "text", text: "failure" }] } } } } }, state);
  assert.match(JSON.stringify(tool), /"tool_use_id":"call-id"/);
  assert.match(JSON.stringify(tool), /"is_error":true/);
});

test("#765 上限默认 8MB 且可由环境变量在 1MB–64MB 内覆盖", () => {
  assert.equal(piRpcMaxEventBytes({}), 8 * 1024 * 1024);
  assert.equal(piRpcMaxEventBytes({ DEEPSONAR_PI_RPC_MAX_EVENT_BYTES: String(2 * 1024 * 1024) }), 2 * 1024 * 1024);
  assert.equal(piRpcMaxEventBytes({ DEEPSONAR_PI_RPC_MAX_EVENT_BYTES: "1024" }), 8 * 1024 * 1024, "低于下限回落默认");
  assert.equal(piRpcMaxEventBytes({ DEEPSONAR_PI_RPC_MAX_EVENT_BYTES: "abc" }), 8 * 1024 * 1024);
  // #944: the hard cap is 256 MiB now, so a raised bound is honoured up to it.
  assert.equal(piRpcMaxEventBytes({ DEEPSONAR_PI_RPC_MAX_EVENT_BYTES: String(128 * 1024 * 1024) }), 128 * 1024 * 1024, "128 MiB 现在在上限内");
  assert.equal(piRpcMaxEventBytes({ DEEPSONAR_PI_RPC_MAX_EVENT_BYTES: String(256 * 1024 * 1024) }), 256 * 1024 * 1024, "硬上限本身可用");
  assert.equal(piRpcMaxEventBytes({ DEEPSONAR_PI_RPC_MAX_EVENT_BYTES: String(256 * 1024 * 1024 + 1) }), 8 * 1024 * 1024, "高于硬上限回落默认");
});

test("#765 2MB 级事件在默认上限下不再被判超限", () => {
  const record = { type: "message_update", text: "y".repeat(2 * 1024 * 1024) };
  const line = JSON.stringify(record);
  assert.equal(parsePiJsonlRecord(line).type, "message_update");
});

test("#765 hard-limit control frames fail closed", () => {
  const framer = new PiJsonlFramer(64);
  const control = JSON.stringify({ type: "message_end", message: { stopReason: "error", text: "z".repeat(200) } });
  assert.throws(() => framer.push(`${control}\n`), /PI_RPC_MESSAGE_TOO_LARGE/);
});

// Framing no longer truncates JSON. Large payload projection is covered through the real runner.
test("#765 frame bytes and identity never depend on transport chunks", () => {
  const payloads = [
    { type: "message_update", text: "x".repeat(40) },
    { nested: { type: "message_update" }, type: "message_end", message: { stopReason: "error" } },
    { type: "message_update", text: "中文😀\\\"".repeat(20) },
  ].map((value) => JSON.stringify(value));
  const input = Buffer.from(payloads.join("\r\n") + "\r\n");
  for (const stride of [1, 2, 3, 7, 75, input.length]) {
    const framer = new PiJsonlFramer(1024);
    const frames = [];
    for (let i = 0; i < input.length; i += stride) frames.push(...framer.frames(input.subarray(i, i + stride)));
    assert.deepEqual(frames.map((frame) => frame.line), payloads);
    assert.deepEqual(frames.map((frame) => frame.bytes), payloads.map((line) => Buffer.byteLength(line)));
    assert.deepEqual(framer.finish(), []);
  }
});

test("#765 two legal 75-byte frames in one chunk stay legal at cap 100", () => {
  const line = JSON.stringify({ type: "message_update", text: "x".repeat(40) });
  assert.equal(Buffer.byteLength(line), 75);
  assert.deepEqual(new PiJsonlFramer(100).push(`${line}\n${line}\n`), [line, line]);
});

test("#765 earlier and nested types cannot authorize dropping an oversized control frame", () => {
  const small = JSON.stringify({ type: "message_update" });
  for (const control of [
    { type: "message_end", message: { stopReason: "error", text: "x".repeat(200) } },
    { nested: { type: "message_update" }, type: "response", id: "ack", padding: "x".repeat(200) },
  ]) {
    const framer = new PiJsonlFramer(100);
    assert.deepEqual(framer.push(small + "\n"), [small]);
    assert.throws(() => framer.push(JSON.stringify(control) + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
  }
});

test("#765 bounded no-LF accumulation, CRLF boundary and UTF-16 split", () => {
  const framer = new PiJsonlFramer(100);
  for (let i = 0; i < 100; i++) assert.deepEqual(framer.push("x"), []);
  assert.throws(() => framer.push("x".repeat(10000)), /PI_RPC_MESSAGE_TOO_LARGE/);
  assert.throws(() => framer.push("ok\n"), /PI_RPC_FRAMER_ENDED/);
  const crlf = new PiJsonlFramer(4);
  assert.deepEqual(crlf.push("1234\r"), []);
  assert.deepEqual(crlf.push("\n"), ["1234"]);
  const unicode = new PiJsonlFramer(4);
  assert.deepEqual(unicode.push("\ud83d"), []);
  assert.deepEqual(unicode.push("\ude00\n"), ["😀"]);
});

const piHistory = Array.from({ length: 5 }, (_, i) => ({
  role: "toolResult", toolCallId: `id-${i}`, content: [{ type: "text", text: `中文😀\r\n\\\"}],\"type\":\"error\" ${i}` }],
}));
const piEnd = JSON.stringify({ type: "agent_end", messages: piHistory, willRetry: false });

function historyFramer() {
  const framer = new PiJsonlFramer(160);
  const records = [{ type: "agent_start" }, ...piHistory.map(message => ({ type: "message_end", message }))];
  for (const record of records) {
    const [line] = framer.push(JSON.stringify(record) + "\n");
    framer.observeRecord(parsePiJsonlRecord(line, framer.limit));
  }
  return framer;
}

test("#2198 仅精简与本轮原消息完全一致的 Pi 尾帧，任意分块后仍能读取下一帧", () => {
  const settled = JSON.stringify({ type: "agent_settled", aborted: false });
  for (const willRetry of [false, true]) {
    const end = JSON.stringify({ type: "agent_end", messages: piHistory, willRetry });
    const input = Buffer.from(`${end}\r\n${settled}\n`);
    for (const step of [1, 3, 159, 160, 161, input.length]) {
      const f = historyFramer();
      const frames = [];
      for (let i = 0; i < input.length; i += step) frames.push(...f.frames(input.subarray(i, i + step)));
      const line = JSON.stringify({ type: "agent_end", willRetry });
      assert.deepEqual(frames, [{ line, bytes: Buffer.byteLength(line), originalBytes: Buffer.byteLength(end) },
        { line: settled, bytes: Buffer.byteLength(settled) }]);
      assert.deepEqual(f.finish(), []);
    }
  }
});

test("#2198 只有单独投递的 OM 降级状态不计入 Pi 尾帧，原状态仍交给适配器", () => {
  const status = { role: "custom", customType: "deepsonar.om.status",
    details: { code: "PI_OM_WORKER_QUOTA_EXHAUSTED", fallback: "native_compaction" } };
  const framer = historyFramer();
  const record = { type: "message_end", message: status };
  framer.observeRecord(record);
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.pi.decodeOutput(record, {})[0]?.code, "pi_om_worker_degraded");
  assert.deepEqual(framer.push(piEnd + "\n"), [JSON.stringify({ type: "agent_end", willRetry: false })]);
  const invalid = { ...status, details: { ...status.details, code: "PI_OM_PERMISSION_DENIED" } };
  const state = {};
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.pi;
  assert.equal(adapter.decodeOutput({ type: "message_end", message: invalid }, state)[0]?.result, "PI_OM_PROTOCOL_STATUS_INVALID");
  assert.equal(adapter.decodeOutput({ type: "agent_settled" }, state)[0]?.is_error, true);
  for (const message of [
    { ...status, customType: "other" }, { ...status, role: "toolResult" }, invalid,
    { ...status, details: { ...status.details, fallback: "other" } },
  ]) {
    const mismatch = historyFramer();
    mismatch.observeRecord({ type: "message_end", message });
    assert.throws(() => mismatch.push(piEnd + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
  }
});

test("#2198 冒充尾帧、消息不匹配、非法帧或重复尾帧不能绕过上限", () => {
  for (const line of [
    piEnd.replace("agent_end", "message_end"), piEnd.replace("id-0", "id-9"), piEnd.replace("false", "null"),
    JSON.stringify({ type: "agent_end", messages: [null, ...piHistory], willRetry: false }),
    piEnd.slice(0, -1), `${piEnd.slice(0, -1)},\"type\":\"response\"}`,
    `${piEnd.slice(0, -1)},\"error\":true}`, `${piEnd} {}`, JSON.stringify({ type: "response", nested: JSON.parse(piEnd) }),
  ]) {
    const f = historyFramer();
    assert.throws(() => f.push(line + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
    assert.throws(() => f.push(piEnd + "\n"), /PI_RPC_FRAMER_ENDED/);
  }
  assert.throws(() => new PiJsonlFramer(160).push(piEnd + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
  const repeated = historyFramer();
  repeated.push(piEnd + "\n");
  assert.throws(() => repeated.push(piEnd + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
  const truncated = historyFramer();
  assert.deepEqual(truncated.push(piEnd), []);
  assert.throws(() => truncated.finish(), /PI_RPC_TRUNCATED_FRAME/);
  const invalid = historyFramer();
  invalid.push(piEnd.slice(0, -2));
  assert.throws(() => invalid.push(Uint8Array.of(0xff, 10)), /PI_RPC_INVALID_UTF8/);
});

test("#765 default 8MiB framing is invariant for batched 5MiB records and control prefixes", () => {
  const first = JSON.stringify({ type: "agent_start" });
  const large = JSON.stringify({ type: "message_update", text: "x".repeat(5 * 1024 * 1024) });
  const stream = `${first}\n${large}\n${large}\n`;
  for (const step of [4093, 1024 * 1024, stream.length]) {
    const f = new PiJsonlFramer();
    const frames = [];
    for (let i = 0; i < stream.length; i += step) frames.push(...f.frames(stream.slice(i, i + step)));
    assert.deepEqual(frames.map(v => v.line), [first, large, large]);
    assert.deepEqual(frames.map(v => v.bytes), [first, large, large].map(v => Buffer.byteLength(v)));
  }
  const control = JSON.stringify({ type: "message_end", message: { stopReason: "error", text: "x".repeat(9 * 1024 * 1024) } });
  const f = new PiJsonlFramer();
  assert.deepEqual(f.push(first + "\n" + control.slice(0, 20)), [first]);
  assert.throws(() => f.push(control.slice(20) + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
  assert.throws(() => new PiJsonlFramer().push(control + "\n"), /PI_RPC_MESSAGE_TOO_LARGE/);
});

test("DSH waits for authenticated nested and resumed child epochs, never child idle", () => {
  const state = { sessionId: "root" };
  const decode = (method: string, params: Record<string, unknown>) => AGENT_CLI_RUNTIME_ADAPTERS.dsh.decodeOutput({ jsonrpc: "2.0", method, params }, state);
  const rootIdle = () => decode("session.status", { sessionId: "root", status: "idle" });
  const start = (parentSessionId: string, childSessionId: string) => decode("subagent.started", { parentSessionId, childSessionId });
  const finish = (parentSessionId: string, childSessionId: string) => decode("subagent.finished", { parentSessionId, childSessionId, status: "ok", stopReason: "completed" });
  assert.deepEqual(start("root", "child"), []);
  assert.deepEqual(start("child", "grandchild"), []);
  assert.deepEqual(rootIdle(), []);
  decode("session.status", { sessionId: "child", status: "idle" });
  assert.deepEqual(rootIdle(), []);
  assert.deepEqual(finish("root", "child"), []);
  assert.deepEqual(rootIdle(), [], "grandchild remains active");
  assert.equal(finish("root", "grandchild")[0]?.result, "DSH_JSONRPC_SESSION_MISMATCH");
  assert.equal(finish("root", "unknown")[0]?.result, "DSH_JSONRPC_SESSION_MISMATCH");
  assert.deepEqual(rootIdle(), [], "forged finishes cannot release the gate");
  assert.deepEqual(finish("child", "grandchild"), []);
  assert.equal(rootIdle()[0]?.type, "agent_settled");
  assert.deepEqual(finish("child", "grandchild"), [], "duplicate finish is harmless");
  decode("session.status", { sessionId: "child", status: "running" });
  assert.deepEqual(rootIdle(), [], "continuable child resumed without another started notification");
  assert.deepEqual(finish("root", "child"), []);
  assert.equal(rootIdle()[0]?.type, "agent_settled");
  assert.equal(start("root", "root")[0]?.result, "DSH_JSONRPC_SESSION_MISMATCH");
  assert.equal(start("child", "child")[0]?.result, "DSH_JSONRPC_SESSION_MISMATCH");
  assert.equal(start("other", "child")[0]?.result, "DSH_JSONRPC_SESSION_MISMATCH");
});

test("DSH parent failure is terminal even while a child is active", () => {
  const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh, state = { sessionId: "root" };
  adapter.decodeOutput({ method: "subagent.started", params: { parentSessionId: "root", childSessionId: "child" } }, state);
  adapter.decodeOutput({ method: "session.event", params: { sessionId: "root", event: { type: "turn/end", data: { reason: { kind: "error", message: "parent failed" } } } } }, state);
  const output = adapter.decodeOutput({ method: "session.status", params: { sessionId: "root", status: "idle" } }, state);
  assert.equal(output[0]?.is_error, true);
});

test("DSH failed/cancelled children release only their own work and leave recovery to the parent", () => {
  for (const stopReason of ["error", "cancelled", "max-tokens"]) {
    const adapter = AGENT_CLI_RUNTIME_ADAPTERS.dsh, state = { sessionId: "root" };
    const decode = (method: string, params: Record<string, unknown>) => adapter.decodeOutput({ method, params }, state);
    for (const childSessionId of ["slow", "failed"]) decode("subagent.started", { parentSessionId: "root", childSessionId });
    assert.deepEqual(decode("subagent.finished", { parentSessionId: "root", childSessionId: "failed", status: "error", stopReason }), []);
    assert.deepEqual(decode("session.status", { sessionId: "root", status: "idle" }), []);
    decode("subagent.finished", { parentSessionId: "root", childSessionId: "slow", status: "ok", stopReason: "completed" });
    assert.equal(decode("session.status", { sessionId: "root", status: "idle" })[0]?.type, "agent_settled");
  }
});

test("Pi shell-command timeout extension injects default timeout and clamps oversized timeouts on shell tools only", async () => {
  const { PI_SHELL_COMMAND_TIMEOUT_SOURCE, DEFAULT_SHELL_COMMAND_TIMEOUT_SEC } = await import("./pi-shell-timeout.js");
  const mod = await import(`data:text/javascript;base64,${Buffer.from(PI_SHELL_COMMAND_TIMEOUT_SOURCE).toString("base64")}`);
  assert.equal(mod.resolvePiShellCommandTimeoutLimitSec({}), DEFAULT_SHELL_COMMAND_TIMEOUT_SEC);
  assert.equal(mod.resolvePiShellCommandTimeoutLimitSec({ DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "180" }), 180);
  assert.equal(mod.resolvePiShellCommandTimeoutLimitSec({ DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "0" }), DEFAULT_SHELL_COMMAND_TIMEOUT_SEC);
  assert.equal(mod.resolvePiShellCommandTimeoutLimitSec({ DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "bad" }), DEFAULT_SHELL_COMMAND_TIMEOUT_SEC);

  const handlers: Array<(event: any) => void> = [];
  const install = mod.createPiShellCommandTimeoutExtension({ DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "180" });
  install({ on: (name: string, fn: (event: any) => void) => { if (name === "tool_call") handlers.push(fn); } });
  assert.equal(handlers.length, 1);

  const omitted = { toolName: "bash", input: { command: "python3 -c 'while True: pass'" } as Record<string, unknown> };
  handlers[0]!(omitted);
  assert.equal(omitted.input.timeout, 180, "缺失 timeout 时注入平台上限");

  const oversized = { toolName: "bash", input: { command: "sleep 999", timeout: 9999 } as Record<string, unknown> };
  handlers[0]!(oversized);
  assert.equal(oversized.input.timeout, 180, "超出平台上限时封顶");

  const invalid = { toolName: "powershell", input: { command: "Start-Sleep 99", timeout: -5 } as Record<string, unknown> };
  handlers[0]!(invalid);
  assert.equal(invalid.input.timeout, 180, "非正数 timeout 替换为平台上限");

  const tighter = { toolName: "bash", input: { command: "curl https://example.com", timeout: 30 } as Record<string, unknown> };
  handlers[0]!(tighter);
  assert.equal(tighter.input.timeout, 30, "更短的显式 timeout 保持不变");

  const tighterString = { toolName: "bash", input: { command: "curl https://example.com", timeout: "45" } as Record<string, unknown> };
  handlers[0]!(tighterString);
  assert.equal(tighterString.input.timeout, 45, "合法字符串短超时按数值保留，不被拉长");

  const oversizedString = { toolName: "bash", input: { command: "sleep 999", timeout: "9999" } as Record<string, unknown> };
  handlers[0]!(oversizedString);
  assert.equal(oversizedString.input.timeout, 180, "超限字符串超时封顶到平台上限");

  const nonShell = { toolName: "read", input: { path: "/workspace/a.txt" } as Record<string, unknown> };
  handlers[0]!(nonShell);
  assert.equal("timeout" in nonShell.input, false, "非 shell 工具不被篡改");

  // 结合 DEEPSONAR_JOB_DEADLINE_AT 动态收紧单命令超时，预留 15s 完成收口余量（保底 5s），且在超时 tool_result 上给出不伪造 RepairFeedback 的提示
  const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
  const deadlineIso = new Date(nowMs + 55_000).toISOString();
  assert.equal(
    mod.resolveEffectivePiShellCommandTimeoutSec(
      { DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "180", DEEPSONAR_JOB_DEADLINE_AT: deadlineIso },
      nowMs,
    ),
    40,
  );
  assert.equal(
    mod.resolveEffectivePiShellCommandTimeoutSec(
      { DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "180", DEEPSONAR_JOB_DEADLINE_AT: new Date(nowMs + 5_000).toISOString() },
      nowMs,
    ),
    5,
    "临近截止时间仍保持 5s 下限避免非正超时",
  );

  const callHandlers: Array<(event: any) => any> = [];
  const resultHandlers: Array<(event: any) => any> = [];
  const installWithDeadline = mod.createPiShellCommandTimeoutExtension(
    { DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC: "180", DEEPSONAR_JOB_DEADLINE_AT: deadlineIso },
    () => nowMs,
  );
  installWithDeadline({
    on: (name: string, fn: (event: any) => any) => {
      if (name === "tool_call") callHandlers.push(fn);
      if (name === "tool_result") resultHandlers.push(fn);
    },
  });
  const deadlineCmd = { toolName: "bash", input: { command: "nmap -p- 10.0.0.1", timeout: 120 } as Record<string, unknown> };
  callHandlers[0]!(deadlineCmd);
  assert.equal(deadlineCmd.input.timeout, 40, "单命令超时不得超过剩余 Job 截止时间余量");

  const timedOutResult = resultHandlers[0]!({
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "Command timed out after 40 seconds" }],
  });
  assert.ok(timedOutResult && Array.isArray(timedOutResult.content));
  assert.match(timedOutResult.content.at(-1).text, /DeepSonar shell timeout guard/);
  assert.doesNotMatch(timedOutResult.content.at(-1).text, /RepairFeedback|model_correctable/);

  // 普通非超时错误与非 shell 工具结果不被改动
  assert.equal(
    resultHandlers[0]!({
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "exit code 1: file not found" }],
    }),
    undefined,
  );
  assert.equal(
    resultHandlers[0]!({
      toolName: "read",
      isError: true,
      content: [{ type: "text", text: "Command timed out" }],
    }),
    undefined,
  );
});

test("every governed Agent CLI adapter consumes frozen shellCommandTimeoutSec (DSH bash-local + Pi extension)", async () => {
  const { PI_SHELL_COMMAND_TIMEOUT_ENV, PI_SHELL_COMMAND_TIMEOUT_PATH } = await import("./pi-shell-timeout.js");
  const { runRealAgent } = await import("./runtime-agent.js");
  const adapters = Object.keys(AGENT_CLI_RUNTIME_ADAPTERS).sort();
  assert.deepEqual(adapters, ["dsh", "pi"], "新增受治理 CLI 时必须同步加入单条 Shell 命令超时契约回归");

  const dshUploads = new Map<string, string>();
  const dshHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => ({
      stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
      async *[Symbol.asyncIterator]() { yield { type: "exit" as const, exitCode: 0 }; },
    }),
    uploadFile: async (content: string | Buffer, destPath: string) => { dshUploads.set(destPath, String(content)); },
    readWorkspaceFile: async () => Buffer.alloc(0),
    writeHumanInboxFile: async () => {},
  };
  await AGENT_CLI_RUNTIME_ADAPTERS.dsh.materialize!({
    host: dshHost, cwd: "/workspace", env: {}, input: "test", mcpConfigPath: "/workspace/.deepsonar/mcp.json",
    dshProvider: { provider: "openai", model: "gpt-5", config: { providers: { openai: { api: "openai-responses", baseURL: "http://gw" } } } },
    shellCommandTimeoutSec: 5400,
  });
  const patchYaml = dshUploads.get("/workspace/.deepsonar-home/.dsh/profiles/deepsonar/cordis.patch.yml") ?? "";
  assert.match(patchYaml, /timeoutMs: 5400000/);
  assert.match(patchYaml, /maxTimeoutMs: 5400000/);

  const piUploads = new Map<string, string>();
  const piCommands: string[] = [];
  const piEnvs: Array<Record<string, string> | undefined> = [];
  const piHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async (command: string, options?: { env?: Record<string, string> }) => {
      piCommands.push(command);
      piEnvs.push(options?.env);
      return {
        stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout" as const, chunk: `${JSON.stringify({ type: "agent_settled", result: "ok" })}\n` };
          yield { type: "exit" as const, exitCode: 0 };
        },
      };
    },
    uploadFile: async (content: string | Buffer, destPath: string) => { piUploads.set(destPath, String(content)); },
    readWorkspaceFile: async () => Buffer.alloc(0),
    writeHumanInboxFile: async () => {},
  };
  await runRealAgent(piHost, { provider: "pi", env: {}, input: "hi", shellCommandTimeoutSec: 420 });
  assert.ok(piUploads.has(PI_SHELL_COMMAND_TIMEOUT_PATH), "Pi 必须上传平台内置单条 Shell 命令超时扩展");
  assert.equal(piEnvs[0]?.[PI_SHELL_COMMAND_TIMEOUT_ENV], "420");
  assert.match(piCommands[0] ?? "", new RegExp(`-e '${PI_SHELL_COMMAND_TIMEOUT_PATH.replaceAll(".", "\\.")}'`));
});
