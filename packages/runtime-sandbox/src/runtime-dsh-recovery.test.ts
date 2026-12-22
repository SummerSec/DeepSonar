import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "./runtime-adapters.js";
import { runRealAgent } from "./runtime-agent.js";
import type { RuntimeHost, RuntimeProcess, RuntimeProcessChunk } from "./runtime-host.js";

class DshProcess implements RuntimeProcess {
  stdinClosed = false;
  queue: RuntimeProcessChunk[] = [];
  wake?: () => void;
  ended = false;
  prompts = 0;
  emit(record: Record<string, unknown>) { this.queue.push({ type: "stdout", chunk: `${JSON.stringify(record)}\n` }); this.wake?.(); }
  async write(input: string) {
    const command = JSON.parse(input);
    if (command.method === "initialize") this.emit({ jsonrpc: "2.0", id: command.id, result: { serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" } } });
    else if (command.method === "session/prompt") {
      this.prompts++;
      this.emit({ jsonrpc: "2.0", id: command.id, result: { messageId: "message-1" } });
      this.emit({ jsonrpc: "2.0", method: "session.event", params: { sessionId: command.params.sessionId, event: { type: "turn/end", data: { reason: { kind: "error", message: "HTTP 503 upstream unavailable" } } } } });
      this.emit({ jsonrpc: "2.0", method: "session.status", params: { sessionId: command.params.sessionId, status: "idle" } });
    } else if (command.method === "shutdown") {
      this.emit({ jsonrpc: "2.0", id: command.id, result: {} });
      this.ended = true; this.wake?.();
    }
  }
  async closeStdin() { this.stdinClosed = true; this.ended = true; this.wake?.(); }
  async kill() { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncGenerator<RuntimeProcessChunk> {
    while (!this.ended || this.queue.length) {
      const item = this.queue.shift();
      if (item) yield item;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
    yield { type: "exit", exitCode: 0 };
  }
}

test("DSH transient error fails once without starting unsupported persisted resume", async () => {
  const processes: DshProcess[] = [], events: Record<string, unknown>[] = [];
  const host: RuntimeHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => { const process = new DshProcess(); processes.push(process); return process; },
    uploadFile: async () => {}, readWorkspaceFile: async () => Buffer.from(""), writeHumanInboxFile: async () => {},
  };
  const result = await runRealAgent(host, {
    provider: "dsh", env: {}, input: "original task", model: "smoke", onEvent: (event) => { events.push(event); },
    contextIdentity: { context_id: "ctx_dsh_recovery", context_revision: 0, adapter_id: "dsh", adapter_version: "0.2.1-rc.2", runtime_identity: "runtime", transform_chain_digest: `sha256:${"a".repeat(64)}` },
    dshProvider: { provider: "gateway", model: "smoke", config: { providers: { gateway: { api: "openai-completions", apiKeyEnv: "DEEPSONAR_JOB_GATEWAY", baseURL: "http://127.0.0.1:1", models: [{ id: "smoke" }] } } } },
  });
  assert.equal(result.terminalOutcome, "failure");
  assert.match(result.error ?? "", /CONTEXT_RESUME_UNSUPPORTED/);
  assert.equal(processes.length, 1);
  assert.equal(processes[0]?.prompts, 1);
  assert.equal(events.filter((event) => event.type === "run.retrying").length, 0);
});

// Recorded from the pinned DSH SDK with a local mock Gateway; see fixture notes.
const lifecycle = JSON.parse(readFileSync(new URL("./fixtures/cli-decode/dsh-0.2.1-rc.2.subagent-lifecycle.json", import.meta.url), "utf8")) as {
  initial: Record<string, unknown>[]; followup: Record<string, unknown>[];
};

class RecordedDshProcess extends DshProcess {
  childFinished = false;
  parentReceived = false;
  parentIdles = 0;
  shutdowns = 0;
  async write(input: string) {
    const command = JSON.parse(input);
    if (command.method === "initialize") return super.write(input);
    if (command.method === "shutdown") {
      assert.ok(this.childFinished, "shutdown interrupted the recorded child");
      assert.ok(this.parentReceived, "shutdown preceded child delivery to parent");
      assert.ok(this.parentIdles >= 2, "shutdown preceded parent result delivery");
      this.shutdowns++;
      return super.write(input);
    }
    assert.equal(command.method, "session/prompt");
    if (this.prompts) assert.ok(this.childFinished, "nudge consumed while the child was still running");
    const records = this.prompts++ === 0 ? lifecycle.initial : lifecycle.followup;
    this.emit({ jsonrpc: "2.0", id: command.id, result: { messageId: `recorded-${this.prompts}` } });
    for (const row of records) this.emit(JSON.parse(JSON.stringify(row).replaceAll("parent-recorded", command.params.sessionId)));
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<RuntimeProcessChunk> {
    for await (const chunk of super[Symbol.asyncIterator]()) {
      if (chunk.type === "stdout") {
        const row = JSON.parse(chunk.chunk);
        if (row.method === "session.event" && row.params.sessionId !== "child-recorded" && row.params.event.type === "user/message" && JSON.stringify(row.params.event.data).includes("child-verified")) this.parentReceived = true;
        if (row.method === "subagent.finished") this.childFinished = true;
        if (row.method === "session.status" && row.params.sessionId !== "child-recorded" && row.params.status === "idle") this.parentIdles++;
      }
      yield chunk;
    }
  }
}

for (const gate of ["absent", "complete", "incomplete"] as const) {
  test(`DSH recorded asynchronous child survives parent idle with ${gate} completion gate`, async () => {
    const process = new RecordedDshProcess(), events: Record<string, unknown>[] = [];
    let gateChecks = 0;
    const host: RuntimeHost = {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }), runAsync: async () => process,
      uploadFile: async () => {}, readWorkspaceFile: async () => Buffer.from(""), writeHumanInboxFile: async () => {},
    };
    const result = await runRealAgent(host, {
      provider: "dsh", env: {}, input: "subagent smoke", model: "cordis-smoke", onEvent: (event) => { events.push(event); },
      contextIdentity: { context_id: "ctx_dsh_async", context_revision: 0, adapter_id: "dsh", adapter_version: "0.2.1-rc.2", runtime_identity: "runtime", transform_chain_digest: `sha256:${"a".repeat(64)}` },
      dshProvider: { provider: "deepsonar-smoke", model: "cordis-smoke", config: { providers: { "deepsonar-smoke": { api: "openai-completions", apiKeyEnv: "DEEPSONAR_JOB_GATEWAY", baseURL: "http://127.0.0.1:1", models: [{ id: "cordis-smoke" }] } } } },
      ...(gate === "absent" ? {} : { completionGate: () => {
        assert.ok(process.childFinished, "completion gate inspected an unfinished child turn");
        gateChecks++;
        return gate === "complete";
      } }),
    });
    assert.equal(process.prompts, gate === "incomplete" ? 4 : 1);
    assert.equal(process.shutdowns, 1);
    assert.equal(gateChecks, gate === "absent" ? 0 : gate === "complete" ? 1 : 4);
    assert.equal(result.terminalOutcome, "success");
    assert.equal(process.parentReceived, true);
    assert.equal(events.filter((event) => event.type === "run.settled").length, gate === "incomplete" ? 4 : 1);
  });
}

for (const interruption of ["job cancelled", "runtime deadline timeout"]) {
  test(`DSH waiting for a child still terminates on host ${interruption}`, { timeout: 2000 }, async () => {
    class InterruptedProcess extends DshProcess {
      async write(input: string) {
        const command = JSON.parse(input);
        if (command.method === "initialize") return super.write(input);
        assert.equal(command.method, "session/prompt", "must not nudge/shutdown before the host interruption");
        assert.equal(this.prompts++, 0);
        for (const row of lifecycle.initial) {
          this.emit(JSON.parse(JSON.stringify(row).replaceAll("parent-recorded", command.params.sessionId)));
          const params = row.params as { sessionId?: string; status?: string };
          if (row.method === "session.status" && params.sessionId === "parent-recorded" && params.status === "idle") break;
        }
      }
      async *[Symbol.asyncIterator](): AsyncGenerator<RuntimeProcessChunk> {
        for await (const chunk of super[Symbol.asyncIterator]()) {
          yield chunk;
          if (chunk.type === "stdout") {
            const row = JSON.parse(chunk.chunk);
            if (row.method === "session.status" && row.params.status === "idle") throw new Error(interruption);
          }
        }
      }
    }
    const process = new InterruptedProcess();
    const host: RuntimeHost = {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }), runAsync: async () => process,
      uploadFile: async () => {}, readWorkspaceFile: async () => Buffer.from(""), writeHumanInboxFile: async () => {},
    };
    const result = await runRealAgent(host, {
      provider: "dsh", env: {}, input: "slow child", model: "cordis-smoke",
      completionGate: () => { assert.fail("host interruption must not enter the completion gate"); },
      contextIdentity: { context_id: "ctx_dsh_interrupt", context_revision: 0, adapter_id: "dsh", adapter_version: "0.2.1-rc.2", runtime_identity: "runtime", transform_chain_digest: `sha256:${"a".repeat(64)}` },
      dshProvider: { provider: "gateway", model: "cordis-smoke", config: { providers: { gateway: { api: "openai-completions", apiKeyEnv: "DEEPSONAR_JOB_GATEWAY", baseURL: "http://127.0.0.1:1", models: [{ id: "cordis-smoke" }] } } } },
    });
    assert.equal(result.terminalOutcome, "failure");
    assert.match(result.error ?? "", interruption.includes("timeout") ? /CONTEXT_RESUME_UNSUPPORTED/ : /job cancelled/);
    assert.equal(process.prompts, 1);
  });
}

class ScriptedDshProcess extends DshProcess {
  shutdowns = 0;
  promptInputs: unknown[] = [];
  constructor(private readonly turns: Array<(sessionId: string) => Record<string, unknown>[]>) {
    super();
  }
  async write(input: string) {
    const command = JSON.parse(input);
    if (command.method === "initialize") return super.write(input);
    if (command.method === "shutdown") {
      this.shutdowns++;
      return super.write(input);
    }
    assert.equal(command.method, "session/prompt");
    this.promptInputs.push(command.params?.content ?? command.params?.input ?? command.params);
    const turn = this.turns[this.prompts++];
    assert.ok(turn, `unexpected prompt #${this.prompts}`);
    this.emit({ jsonrpc: "2.0", id: command.id, result: { messageId: `msg-${this.prompts}` } });
    for (const record of turn(command.params.sessionId)) this.emit(record);
  }
}

const dshSpecBase = {
  provider: "dsh" as const,
  env: {},
  input: "合成模型响应",
  model: "smoke",
  contextIdentity: {
    context_id: "ctx_dsh_empty_stop",
    context_revision: 0,
    adapter_id: "dsh" as const,
    adapter_version: "0.2.2-rc.1",
    runtime_identity: "runtime",
    transform_chain_digest: `sha256:${"b".repeat(64)}`,
  },
  dshProvider: {
    provider: "gateway",
    model: "smoke",
    config: {
      providers: {
        gateway: {
          api: "openai-completions" as const,
          apiKeyEnv: "DEEPSONAR_JOB_GATEWAY",
          baseURL: "http://127.0.0.1:1",
          models: [{ id: "smoke" }],
        },
      },
    },
  },
};

function dshSessionEvent(sessionId: string, event: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", method: "session.event", params: { sessionId, event } };
}

for (const [label, shape, finalStepEvents] of [
  ["reasoning-delta chunk after tool call", "thinking_only", (sid: string) => [
    dshSessionEvent(sid, { type: "assistant/chunk", data: { chunk: { type: "reasoning-delta", text: "<dots_function_call><invoke name=\"bash\"/></dots_function_call>" } } }),
  ]],
  ["reasoning-only assistant/message", "thinking_only", (sid: string) => [
    dshSessionEvent(sid, {
      type: "assistant/message",
      data: {
        turn: 1,
        step: 2,
        message: {
          role: "assistant",
          content: [{ type: "reasoning", text: "private fixture reasoning" }],
          source: { kind: "model", replayState: { response: { stopReason: "stop" } } },
        },
      },
    }),
  ]],
  ["SDK EMPTY_RESPONSE", "empty", (_sid: string) => []],
] as const) {
  for (const accepted of [false, true]) {
    test(`#1521 DSH stop with ${label} (${shape}), completion accepted=${accepted}`, async () => {
      const process = new ScriptedDshProcess([(sid) => [
        { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "running" } },
        dshSessionEvent(sid, { type: "turn/start", data: { turn: 1 } }),
        dshSessionEvent(sid, {
          type: "assistant/message",
          data: {
            turn: 1,
            step: 1,
            message: {
              role: "assistant",
              content: [
                { type: "text", text: "earlier step text must not mask empty final step" },
                { type: "tool-call", id: "call-1", name: "bash", arguments: "{\"command\":\"pwd\"}" },
              ],
              source: { kind: "model", replayState: { response: { stopReason: "toolUse" } } },
            },
          },
        }),
        dshSessionEvent(sid, { type: "tool/call", data: { callId: "call-1", name: "bash", arguments: "{\"command\":\"pwd\"}" } }),
        dshSessionEvent(sid, { type: "tool/result", data: { callId: "call-1", message: { content: [{ type: "text", text: "合成工具结果" }], isError: false } } }),
        dshSessionEvent(sid, { type: "step/end", data: { turn: 1, step: 1 } }),
        dshSessionEvent(sid, { type: "step/start", data: { turn: 1, step: 2 } }),
        ...finalStepEvents(sid),
        ...(shape === "empty" ? [dshSessionEvent(sid, { type: "assistant/attempt", data: { turn: 1, step: 2 } })] : []),
        dshSessionEvent(sid, { type: "step/end", data: { turn: 1, step: 2 } }),
        dshSessionEvent(sid, { type: "turn/end", data: { turn: 1, reason: shape === "empty"
          ? { kind: "error", error: { code: "EMPTY_RESPONSE", message: 'model "smoke" returned a completed response with no content' } }
          : { kind: "completed" } } }),
        { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } },
      ]]);
      const diagnostics: Record<string, unknown>[] = [];
      const host: RuntimeHost = {
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        runAsync: async () => process,
        uploadFile: async () => {},
        readWorkspaceFile: async () => Buffer.from(""),
        writeHumanInboxFile: async () => {},
      };
      const result = await runRealAgent(host, {
        ...dshSpecBase,
        onEvent: (event) => {
          if (event.type === "runtime.diagnostic" && event.code === "DSH_MODEL_RESPONSE_WITHOUT_OUTPUT") {
            diagnostics.push(event);
          }
        },
        completionGate: () => accepted,
        nudgeMessage: "unexpected nudge",
      });
      assert.deepEqual(
        diagnostics.map((event) => [event.stop_reason, event.content_shape, event.completion_nudges_used]),
        accepted ? [] : [["stop", shape, 0]],
      );
      assert.equal(result.terminalOutcome, accepted ? "success" : "failure");
      if (accepted) assert.equal(result.error, undefined);
      else assert.equal(result.error, `DSH_MODEL_RESPONSE_WITHOUT_OUTPUT: stop_reason=stop content=${shape}`);
      assert.equal(process.prompts, 1);
      assert.equal(process.shutdowns, 1);
    });
  }
}

test("#1521 DSH nudge turn ending with thinking-only stop records nudges used and stops without further nudges", async () => {
  const process = new ScriptedDshProcess([
    (sid) => [
      { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "running" } },
      dshSessionEvent(sid, { type: "turn/start", data: { turn: 1 } }),
      dshSessionEvent(sid, {
        type: "assistant/message",
        data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "still working" }] } },
      }),
      dshSessionEvent(sid, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } }),
      { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } },
    ],
    (sid) => [
      { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "running" } },
      dshSessionEvent(sid, { type: "turn/start", data: { turn: 2 } }),
      dshSessionEvent(sid, { type: "assistant/chunk", data: { chunk: { type: "reasoning-delta", text: "only thinking after nudge" } } }),
      dshSessionEvent(sid, { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } }),
      { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } },
    ],
  ]);
  const diagnostics: Record<string, unknown>[] = [];
  const host: RuntimeHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => process,
    uploadFile: async () => {},
    readWorkspaceFile: async () => Buffer.from(""),
    writeHumanInboxFile: async () => {},
  };
  const result = await runRealAgent(host, {
    ...dshSpecBase,
    onEvent: (event) => {
      if (event.type === "runtime.diagnostic" && event.code === "DSH_MODEL_RESPONSE_WITHOUT_OUTPUT") diagnostics.push(event);
    },
    completionGate: () => false,
    nudgeMessage: "please call mark_job_done",
  });
  assert.deepEqual(diagnostics.map((event) => [event.stop_reason, event.content_shape, event.completion_nudges_used]), [["stop", "thinking_only", 1]]);
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.error, "DSH_MODEL_RESPONSE_WITHOUT_OUTPUT: stop_reason=stop content=thinking_only");
  assert.equal(process.prompts, 2);
  assert.equal(process.shutdowns, 1);
});

test("#1521 DSH preserves tool calls, upstream turn errors, and max-tokens stops", () => {
  const decode = AGENT_CLI_RUNTIME_ADAPTERS.dsh.decodeOutput;
  const sid = "session-guard-check";

  const toolState: Parameters<typeof decode>[1] = { sessionId: sid };
  decode(dshSessionEvent(sid, { type: "turn/start", data: { turn: 1 } }), toolState);
  decode(dshSessionEvent(sid, { type: "assistant/message", data: { message: { role: "assistant", content: [] } } }), toolState);
  decode(dshSessionEvent(sid, { type: "tool/call", data: { callId: "t1", name: "synthetic_finish", arguments: "{}" } }), toolState);
  decode(dshSessionEvent(sid, { type: "tool/result", data: { message: { toolCallId: "t1", content: [{ type: "text", text: "合成结果" }], isError: false } } }), toolState);
  decode(dshSessionEvent(sid, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } }), toolState);
  const toolSettled = decode({ jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } }, toolState);
  assert.equal(toolSettled[0]?.type, "agent_settled");
  assert.equal(toolState.dshStepOutput?.stopWithoutOutput, undefined);

  const errorState: Parameters<typeof decode>[1] = { sessionId: sid };
  decode(dshSessionEvent(sid, { type: "turn/start", data: { turn: 1 } }), errorState);
  decode(dshSessionEvent(sid, { type: "assistant/chunk", data: { chunk: { type: "reasoning-delta", text: "partial reasoning" } } }), errorState);
  decode(dshSessionEvent(sid, { type: "turn/end", data: { turn: 1, reason: { kind: "error", message: "HTTP 502 upstream error" } } }), errorState);
  const errorSettled = decode({ jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } }, errorState);
  assert.equal(errorSettled[0]?.type, "result");
  assert.equal(errorSettled[0]?.is_error, true);
  assert.match(String(errorSettled[0]?.result), /HTTP 502 upstream error/u);

  const maxTokensState: Parameters<typeof decode>[1] = { sessionId: sid };
  decode(dshSessionEvent(sid, { type: "turn/start", data: { turn: 1 } }), maxTokensState);
  decode(dshSessionEvent(sid, { type: "assistant/chunk", data: { chunk: { type: "reasoning-delta", text: "truncated thinking" } } }), maxTokensState);
  decode(dshSessionEvent(sid, { type: "turn/end", data: { turn: 1, reason: { kind: "max-tokens" } } }), maxTokensState);
  const maxTokensSettled = decode({ jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } }, maxTokensState);
  assert.equal(maxTokensSettled[0]?.type, "agent_settled");
  assert.equal(maxTokensState.dshStepOutput?.stopWithoutOutput, undefined);
});

for (const reason of [
  { kind: "completed" },
  { kind: "error", error: { code: "PI_AI_ERROR", message: "EMPTY_RESPONSE in upstream text" } },
  { kind: "error", error: { code: "EMPTY_RESPONSE", message: "原 SDK 错误" } },
  { kind: "aborted", reason: { kind: "user" } },
] as const) {
  test(`DSH 排队输入保留上一轮 ${reason.kind === "error" ? reason.error.code : reason.kind} 终态，下一轮开始才重置`, () => {
    const { decodeOutput: decode, encodeSteer, encodeFollowUp } = AGENT_CLI_RUNTIME_ADAPTERS.dsh;
    const sessionId = "session-queued-prompt";
    const state: Parameters<typeof decode>[1] = { sessionId };
    const event = (type: string, data: Record<string, unknown>) => decode(dshSessionEvent(sessionId, { type, data }), state);
    const idle = () => decode({ jsonrpc: "2.0", method: "session.status", params: { sessionId, status: "idle" } }, state)[0];
    event("turn/start", { turn: 1 });
    event("step/start", { turn: 1, step: 1 });
    event("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "上一轮输出" }] } });
    assert.equal(JSON.parse(encodeSteer!("排队的输入", state)).method, "session/prompt");
    event("user/message", { role: "user", content: [{ type: "text", text: "排队的输入" }] });
    event("turn/end", { turn: 1, reason });
    if (reason.kind !== "completed") assert.equal(JSON.parse(encodeFollowUp!("另一条排队输入", state)).method, "session/prompt");
    const settled = idle();
    if (reason.kind === "completed") {
      assert.equal(settled?.type, "agent_settled");
      assert.equal(settled?.result, "上一轮输出");
    } else {
      assert.equal(settled?.type, "result");
      assert.equal(settled?.is_error, true);
      assert.equal(settled?.result, reason.kind === "aborted" ? "DSH turn ended: aborted" : `DSH turn ended: error: ${reason.error.message}`);
    }
    assert.equal(state.dshStepOutput?.stopWithoutOutput, undefined);

    event("turn/start", { turn: 2 });
    event("step/start", { turn: 2, step: 1 });
    event("turn/end", { turn: 2, reason: { kind: "completed" } });
    assert.equal(idle()?.type, "agent_settled");
    assert.equal(state.dshStepOutput?.stopWithoutOutput, "empty");
  });
}

function dshTextTurn(turn: number, text: string) {
  return (sid: string) => [
    { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "running" } },
    dshSessionEvent(sid, { type: "turn/start", data: { turn } }),
    dshSessionEvent(sid, {
      type: "assistant/message",
      data: { turn, step: 1, message: { role: "assistant", content: [{ type: "text", text }] } },
    }),
    dshSessionEvent(sid, { type: "turn/end", data: { turn, reason: { kind: "completed" } } }),
    { jsonrpc: "2.0", method: "session.status", params: { sessionId: sid, status: "idle" } },
  ];
}

for (const reason of ["unknown_external_effect", "completion_recovery_stopped"] as const) {
  test(`#1750 DSH 平台未决阻塞 (${reason}) 时停止完成门催促：不发消息、不恢复会话、不扣次数`, async () => {
    const process = new ScriptedDshProcess([dshTextTurn(1, "blocked on platform reconciliation")]);
    const processes: ScriptedDshProcess[] = [];
    const events: Record<string, unknown>[] = [];
    let checks = 0;
    const host: RuntimeHost = {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runAsync: async () => { processes.push(process); return process; },
      uploadFile: async () => {},
      readWorkspaceFile: async () => Buffer.from(""),
      writeHumanInboxFile: async () => {},
    };
    const result = await runRealAgent(host, {
      ...dshSpecBase,
      completionGate: () => false,
      completionNudgeDecision: async () => {
        checks++;
        return { allowed: false, reason };
      },
      nudgeMessage: "MUST NOT SEND TO DSH",
      onEvent: (event) => { events.push(event); },
    });
    assert.equal(checks, 1);
    assert.equal(processes.length, 1, "不得恢复或启动新会话");
    assert.equal(process.prompts, 1);
    assert.equal(process.shutdowns, 1);
    assert.equal(JSON.stringify(process.promptInputs).includes("MUST NOT SEND TO DSH"), false);
    const skipped = events.filter((event) => event.type === "runtime.diagnostic" && event.code === "COMPLETION_NUDGE_SKIPPED");
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]?.reason, reason);
    assert.equal(skipped[0]?.completion_nudges_used, 0);
    assert.equal(skipped[0]?.nudges_left, 3);
    assert.equal(result.terminalOutcome, "success");
    assert.equal(result.text, "blocked on platform reconciliation");
    assert.equal(result.error, undefined);
  });
}

test("#1750 DSH 真正未提交完成且催促决策放行时照常催促直至完成门通过", async () => {
  const process = new ScriptedDshProcess([
    dshTextTurn(1, "forgot mark_job_done"),
    dshTextTurn(2, "submitted mark_job_done"),
  ]);
  const events: Record<string, unknown>[] = [];
  let checks = 0;
  const host: RuntimeHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => process,
    uploadFile: async () => {},
    readWorkspaceFile: async () => Buffer.from(""),
    writeHumanInboxFile: async () => {},
  };
  const result = await runRealAgent(host, {
    ...dshSpecBase,
    completionGate: () => process.prompts >= 2,
    completionNudgeDecision: async () => {
      checks++;
      return { allowed: true };
    },
    nudgeMessage: "please call mark_job_done in dsh",
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(checks, 1);
  assert.equal(process.prompts, 2);
  assert.equal(process.shutdowns, 1);
  assert.equal(JSON.stringify(process.promptInputs[1]).includes("please call mark_job_done in dsh"), true);
  assert.equal(events.some((event) => event.code === "COMPLETION_NUDGE_SKIPPED"), false);
  assert.equal(result.terminalOutcome, "success");
  assert.equal(result.text, "submitted mark_job_done");
  assert.equal(result.error, undefined);
});

test("#1750 DSH 异步等待 completionNudgeDecision 期间完成门通过时不发催促也不记跳过", async () => {
  let completed = false;
  const process = new ScriptedDshProcess([dshTextTurn(1, "completing concurrently")]);
  const events: Record<string, unknown>[] = [];
  const host: RuntimeHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => process,
    uploadFile: async () => {},
    readWorkspaceFile: async () => Buffer.from(""),
    writeHumanInboxFile: async () => {},
  };
  const result = await runRealAgent(host, {
    ...dshSpecBase,
    completionGate: () => completed,
    completionNudgeDecision: async () => {
      await Promise.resolve();
      completed = true;
      return { allowed: true };
    },
    nudgeMessage: "MUST NOT SEND AFTER RACE",
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(process.prompts, 1);
  assert.equal(process.shutdowns, 1);
  assert.equal(events.some((event) => event.code === "COMPLETION_NUDGE_SKIPPED"), false);
  assert.equal(result.terminalOutcome, "success");
  assert.equal(result.text, "completing concurrently");
  assert.equal(result.error, undefined);
});

test("#1750 DSH 首轮催促后进入平台未决阻塞时停止后续催促且保留剩余 nudge 次数", async () => {
  const process = new ScriptedDshProcess([
    dshTextTurn(1, "first-turn"),
    dshTextTurn(2, "second-turn-blocked"),
  ]);
  const events: Record<string, unknown>[] = [];
  let checks = 0;
  const host: RuntimeHost = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    runAsync: async () => process,
    uploadFile: async () => {},
    readWorkspaceFile: async () => Buffer.from(""),
    writeHumanInboxFile: async () => {},
  };
  const result = await runRealAgent(host, {
    ...dshSpecBase,
    completionGate: () => false,
    completionNudgeDecision: async () => {
      checks++;
      return checks === 1 ? { allowed: true } : { allowed: false, reason: "unknown_external_effect" };
    },
    nudgeMessage: "please call mark_job_done",
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(checks, 2);
  assert.equal(process.prompts, 2);
  assert.equal(process.shutdowns, 1);
  const skipped = events.filter((event) => event.code === "COMPLETION_NUDGE_SKIPPED");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0]?.reason, "unknown_external_effect");
  assert.equal(skipped[0]?.completion_nudges_used, 1);
  assert.equal(skipped[0]?.nudges_left, 2);
  assert.equal(result.terminalOutcome, "success");
  assert.equal(result.text, "second-turn-blocked");
});
