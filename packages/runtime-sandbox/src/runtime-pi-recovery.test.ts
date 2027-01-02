import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { piRpcSenderSource } from "./pi-rpc-chunking.js";
import { PiRpcOutputCapture } from "./pi-rpc-output.js";
import assert from "node:assert/strict";
import test from "node:test";
import { runRealAgent, redactRuntimeSecrets, RUNTIME_STDERR_EVIDENCE_MAX_BYTES } from "./runtime-agent.js";
import { createRuntimeWarningReporter, type RuntimeWarning } from "./runtime-warnings.js";
import { PiRpcDriver } from "./pi-rpc-driver.js";
import type { RuntimeHost, RuntimeProcess, RuntimeProcessChunk } from "./runtime-host.js";
import { createContextState, contextIdentity, contextTextDigest } from "./context-contract.js";
import { RuntimeProcessFailure } from "./runtime-process-diagnostic.js";
import { nativeHumanSessionPath, projectNativeHumanSession, type NativeHumanSession } from "./human-session-import.js";

test("human native import uses the normal runner resume path with fresh execution inputs",async()=>{
  const id="75e625d4-ed23-46b3-a4ca-a82bdb1d6022";
  const humanSession:NativeHumanSession={cli:"pi",version:"1.12.0",sessionId:id,content:[
    {type:"session",version:3,id,cwd:"/workspace",timestamp:"2026-11-19T00:00:00Z"},
    {type:"message",id:"user",parentId:null,timestamp:"2026-11-19T00:00:00Z",message:{role:"user",content:"Keep decision"}},
  ].map(row=>JSON.stringify(row)).join("\n")};
  const importedPath=nativeHumanSessionPath(humanSession),uploads=new Map<string,string>(),launches:string[]=[],bindings:unknown[]=[];
  const order:string[]=["business-restored"];
  const protocolInputs:string[]=[];
  const process=new PiProcess((command,proc)=>{
    if(command.type==='get_state')proc.emit({type:'response',id:command.id,command:'get_state',success:true,data:{sessionId:id,sessionFile:importedPath,
      isStreaming:false,isCompacting:false,pendingMessageCount:0,messageCount:1,autoCompactionEnabled:true}});
    else if(command.type==='prompt')turn(proc,command);
  });
  const runtime:RuntimeHost={run:async()=>({exitCode:0,stdout:'',stderr:''}),runAsync:async(command,options)=>{
    if(command==="true"){return{stdinClosed:false,write:async()=>{},closeStdin:async()=>{},kill:async()=>{},async*[Symbol.asyncIterator](){yield{type:"exit" as const,exitCode:0};}};}
    if(command.startsWith("python3 -c ")) {
      if(command.includes(" create "))order.push("fresh-credentials");
      let stdinClosed = false;
      const writer: RuntimeProcess = {
        get stdinClosed() { return stdinClosed; },
        async write(value) {
          if (stdinClosed) throw new Error("fixture stdin is closed");
          protocolInputs.push(value);
        },
        async closeStdin() { stdinClosed = true; },
        async kill() { stdinClosed = true; },
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout" as const, chunk: "ok\n" };
          yield { type: "exit" as const, exitCode: 0 };
        },
      };
      return writer;
    }
    order.push("resume");launches.push(command);
    assert.equal(options?.env?.DEEPSONAR_GATEWAY_TOKEN,undefined);
    assert.match(options?.env?.DEEPSONAR_GATEWAY_TOKEN_FILE??"",/\.deepsonar-credentials-[a-f0-9-]{36}\/gateway-token$/u);
    assert.ok(protocolInputs.some(value=>JSON.parse(value)["gateway-token"]==="new-gateway"));
    return process;
  },uploadFile:async(content,destination)=>{if(destination===importedPath)order.push("redacted-history");uploads.set(destination,String(content));},readWorkspaceFile:async()=>Buffer.from(''),writeHumanInboxFile:async()=>{}};
  const identity=contextIdentity(createContextState({attempt_id:'new-attempt',adapter_id:'pi',adapter_version:'1.12.0',
    runtime_identity:'sha256:'+'a'.repeat(64),policy:'automatic',input_digest:contextTextDigest('new input')}));
  const extension='/workspace/.deepsonar-home/.pi/agent/extensions/current.ts';
  const result=await runRealAgent(runtime,{provider:'pi',env:{},privateCredentials:{gatewayToken:'new-gateway',controlToken:'new-control'},secretValues:['new-gateway','new-control'],input:'human reply',systemPrompt:'CURRENT_SYSTEM_BOUNDARY',
    contextIdentity:identity,humanSession,piExtensions:[extension],onSessionIdentity:value=>{bindings.push(value);},completionGate:()=>true});
  assert.equal(result.error,undefined);assert.equal(launches.length,1);
  assert.ok(launches[0]!.includes(`--session '${importedPath}'`));assert.ok(launches[0]!.includes(extension));
  assert.equal(uploads.get('/workspace/.deepsonar/system-prompt.txt'),'CURRENT_SYSTEM_BOUNDARY');
  assert.match(uploads.get(importedPath)!,/Keep decision/);assert.doesNotMatch(uploads.get(importedPath)!,/new-gateway/);
  assert.deepEqual(order,['business-restored','fresh-credentials','redacted-history','resume']);
  assert.ok(bindings.length>=1);assert.equal(process.commands.filter(command=>command.type==='prompt').length,1);
});

const sessionFile = "/workspace/.deepsonar-home/.pi/agent/session.jsonl";
class PiProcess implements RuntimeProcess {
  stdinClosed = false;
  commands: Record<string, unknown>[] = [];
  queue: RuntimeProcessChunk[] = [];
  wake?: () => void;
  ended = false;
  exitCode = 0;
  transportError?: Error;
  constructor(private readonly input: (record: Record<string, unknown>, process: PiProcess) => void) {}
  emit(record: Record<string, unknown>) {
    this.queue.push({ type: "stdout", chunk: `${JSON.stringify(record)}\n` });
    this.wake?.();
  }
  async write(data: string) {
    const record = JSON.parse(data);
    this.commands.push(record);
    this.input(record, this);
  }
  async closeStdin() { this.stdinClosed = true; this.ended = true; this.wake?.(); }
  async kill() { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncGenerator<RuntimeProcessChunk> {
    while (!this.ended || this.queue.length) {
      const record = this.queue.shift();
      if (record) yield record;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
    if (this.transportError) throw this.transportError;
    yield { type: "exit", exitCode: this.exitCode };
  }
}
function state(process: PiProcess, command: Record<string, unknown>, id = "session-1") {
  process.emit({ type: "response", id: command.id, command: "get_state", success: true, data: { sessionId: id, sessionFile,
    isStreaming: false, isCompacting: false, pendingMessageCount: 0, messageCount: 12, autoCompactionEnabled: true,
    model: { contextWindow: 128_000, maxTokens: 16_384 } } });
}
function turn(process: PiProcess, command: Record<string, unknown>, error?: string) {
  process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
  process.emit({ type: "agent_start" });
  process.emit({ type: "message_end", message: error
    ? { role: "assistant", stopReason: "error", errorMessage: error }
    : { role: "assistant", content: [{ type: "text", text: "done" }] } });
  process.emit({ type: "agent_end" });
  process.emit({ type: "agent_settled", aborted: false });
}
function host(factory: (index: number) => PiProcess, nonempty = true) {
  const processes: PiProcess[] = [];
  const runtime: RuntimeHost = {
    run: async (command) => ({ exitCode: command.startsWith("test -s") && !nonempty ? 1 : 0, stdout: "", stderr: "" }),
    runAsync: async () => { const process = factory(processes.length); processes.push(process); return process; },
    uploadFile: async () => {},
    readWorkspaceFile: async () => Buffer.from(""),
    writeHumanInboxFile: async () => {},
  };
  return { runtime, processes };
}

const piRpc = { rpc_chunking: true, rpc_chunk_bytes: 65536, rpc_max_event_bytes: 8 * 1024 * 1024 };
const stderrLimit = RUNTIME_STDERR_EVIDENCE_MAX_BYTES;
const truncatedLine = "PI_RPC_SENDER_ERROR:PI_RPC_TRUNCATED_FRAME\n";

test("#2107 证据截断后仍识别真实发送进程的跨块错误，不能按已接受完成结算", async () => {
  // 子进程的最后一条日志没有换行，stdout 则在半帧处结束。
  const sender = spawnSync(process.execPath, ["--input-type=module", "-e", piRpcSenderSource(piRpc), "sender", process.execPath, "-e",
    `process.stderr.write('offline-secret' + 'x'.repeat(${stderrLimit + 4096})); process.stdout.write('{')`],
  { encoding: "utf8", maxBuffer: 2 * stderrLimit, timeout: 10000 });
  const exitCode = sender.status;
  assert.equal(exitCode, 1);
  assert.ok(sender.stderr.endsWith(`\n${truncatedLine}`));
  const boundary = sender.stderr.length - truncatedLine.length;
  const { runtime, processes } = host(() => new PiProcess((command, proc) => {
    if (command.type === "get_state") return state(proc, command);
    proc.queue.push({ type: "stderr", chunk: sender.stderr.slice(0, 5) }, { type: "stderr", chunk: sender.stderr.slice(5, boundary) });
    turn(proc, command);
    for (const chunk of sender.stderr.slice(boundary)) proc.queue.push({ type: "stderr", chunk });
    proc.exitCode = exitCode;
  }));
  let captured = 0, truncations = 0;
  const result = await runRealAgent(runtime, { provider: "pi", piRpc, env: {}, input: "合成输入", completionGate: () => true,
    secretValues: ["offline-secret"], onEvent(event) {
      if (event.type === "runtime.stderr.truncated") truncations++;
      if (event.type !== "runtime.stderr") return;
      const chunk = String(event.chunk);
      assert.doesNotMatch(chunk, /offline-secret|PI_RPC_SENDER_ERROR/);
      captured += Buffer.byteLength(chunk);
    },
  });
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.error, "PI_RPC_TRUNCATED_FRAME");
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(processes.length, 1);
  assert.equal(captured, stderrLimit);
  assert.equal(truncations, 1);
});

test("#2107 只认最后一个完整固定标记，忽略前后缀、未知码、未结束行和长行内的同名文本", async () => {
  const noise = ["prefix ", truncatedLine, ` ${truncatedLine}`, "PI_RPC_SENDER_ERROR:PI_RPC_UNKNOWN\n",
    "PI_RPC_SENDER_ERROR:PI_RPC_TRUNCATED_FRAME_EXTRA\n", "x".repeat(3000), truncatedLine, truncatedLine.trimEnd()];
  for (const [chunks, exitCode, expected] of [
    [noise, 1, undefined],
    [[truncatedLine], 0, undefined],
    [[truncatedLine, "PI_RPC_SENDER_ERROR:PI_RPC_MESSAGE_TOO_LARGE\r", "\n", ...noise], 1, "PI_RPC_MESSAGE_TOO_LARGE"],
    [["PI_RPC_SENDER_ERROR:PI_RPC_SENDER_FAILED\nPI_RPC_SENDER_ERROR:PI_RPC_CHUNK_TOO_MANY_PARTS\n"], 1, "PI_RPC_CHUNK_TOO_MANY_PARTS"],
    [["PI_RPC_SENDER_ERROR:PI_RPC_SENDER_FAILED\n", "z".repeat(4096)], 1, "PI_RPC_SENDER_FAILED"],
  ] as const) {
    const { runtime } = host(() => new PiProcess((command, proc) => {
      if (command.type === "get_state") return state(proc, command);
      turn(proc, command);
      for (const chunk of chunks) proc.queue.push({ type: "stderr", chunk });
      proc.exitCode = exitCode;
    }));
    const result = await runRealAgent(runtime, { provider: "pi", piRpc, env: {}, input: "合成输入", completionGate: () => true });
    assert.equal(result.error, expected);
    assert.equal(result.terminalOutcome, expected ? "failure" : "success");
  }
});

test("#2107 恢复后重置错误和半行，但不重置证据预算", async () => {
  for (const fatal of [false, true]) {
    const { runtime, processes } = host(index => new PiProcess((command, proc) => {
      if (command.type === "get_state") return state(proc, command);
      if (!index) {
        proc.queue.push({ type: "stderr", chunk: "x".repeat(stderrLimit + 1) + "\n" + truncatedLine + "PI_RPC_SENDER_" });
        return turn(proc, command, "HTTP 503 upstream unavailable");
      }
      turn(proc, command);
      proc.queue.push({ type: "stderr", chunk: fatal ? truncatedLine : "ERROR:PI_RPC_TRUNCATED_FRAME\n" });
      proc.exitCode = 1;
    }));
    let captured = 0;
    const result = await runRealAgent(runtime, { provider: "pi", piRpc, env: {}, input: "合成输入",
      onEvent(event) { if (event.type === "runtime.stderr") captured += Buffer.byteLength(String(event.chunk)); },
    });
    assert.equal(processes.length, 2);
    assert.equal(captured, stderrLimit);
    assert.equal(result.error, fatal ? "PI_RPC_TRUNCATED_FRAME" : undefined);
    assert.equal(result.terminalOutcome, fatal ? "failure" : "success");
  }
});

for (const full of [false, true]) test(`#2107 发送端致命截断优先于可恢复网络错误，不重开会话或重发输入（证据${full ? "截断" : "完整"}）`, async () => {
  const { runtime, processes } = host(index => new PiProcess((command, proc) => {
    if (command.type === "get_state") return state(proc, command);
    if (index) return turn(proc, command);
    proc.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
    proc.emit({ type: "agent_start" });
    const network = "\nnetwork error: ECONNRESET\n";
    const before = full ? "x".repeat(stderrLimit - network.length) + network + "more\n" : network;
    proc.queue.push({ type: "stderr", chunk: before }, { type: "stderr", chunk: truncatedLine });
    proc.exitCode = 1;
    proc.ended = true;
  }));
  const events: unknown[] = [];
  const result = await runRealAgent(runtime, { provider: "pi", env: {}, input: "合成输入", piRpc,
    onEvent(event) { events.push(event.type); },
  });
  assert.equal(result.error, "PI_RPC_TRUNCATED_FRAME");
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(events.includes("runtime.stderr.truncated"), full);
  assert.equal(events.includes("run.retrying"), false);
  assert.equal(processes.length, 1);
  assert.equal(processes[0]!.commands.filter(command => command.type === "prompt").length, 1);
});

test("#2107 分片尾帧复用 #2198 的原消息核验，已受理完成也不能吞掉失败", async () => {
  const limit = 1024 * 1024;
  const chunkBytes = limit / 2;
  const messages = [
    { role: "toolResult", content: [{ type: "text", text: "a".repeat(chunkBytes) }] },
    { role: "toolResult", content: [{ type: "text", text: "b".repeat(chunkBytes) }] },
    { role: "assistant", content: [{ type: "text", text: "完成" }], stopReason: "stop" },
  ];
  for (const [scenario, failure] of [
    ["正常", undefined], ["调换顺序", "PI_RPC_MESSAGE_TOO_LARGE"], ["缺片", "PI_RPC_CHUNK_INCOMPLETE"],
    ["关闭", "PI_RPC_CHUNK_DISABLED"], ["退出失败", "137"], ["未知事件", "PI_RPC_UNEXPECTED_EVENT"],
    ["退出截断", "PI_RPC_TRUNCATED_FRAME"],
  ] as const) {
    const { runtime } = host(() => new PiProcess((command, proc) => {
      if (command.type === "get_state") return state(proc, command);
      proc.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      proc.emit({ type: "agent_start" });
      // #2198 真实失败反例：结构化完成拒绝后收到信号退出，不能按普通拒绝结算。
      const turnMessages = scenario === "退出失败" ? [...messages.slice(0, -1),
        { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [] }] : messages;
      for (const message of turnMessages) proc.emit({ type: "message_end", message });
      const payload = Buffer.from(JSON.stringify({ type: scenario === "未知事件" ? "other" : "agent_end",
        messages: scenario === "调换顺序" ? [...turnMessages].reverse() : turnMessages, willRetry: false }));
      const total = Math.ceil(payload.length / chunkBytes);
      for (let seq = 1; seq <= total; seq++) {
        if (scenario === "缺片" && seq === total) { proc.ended = true; return; }
        proc.emit({ type: "chunk", id: "end", seq, total, data: payload.subarray((seq - 1) * chunkBytes, seq * chunkBytes).toString("base64") });
      }
      proc.exitCode = scenario === "退出失败" ? 137 : 0;
      proc.emit({ type: "agent_settled", aborted: false });
      if (scenario === "退出截断") {
        proc.exitCode = 1;
        proc.queue.push({ type: "stderr", chunk: "PI_RPC_SENDER_ERROR:PI_RPC_TRUNCATED_FRAME\n" });
      }
    }));
    const deduplicated: unknown[] = [];
    const result = await runRealAgent(runtime, { provider: "pi", env: {}, input: "合成会话", completionGate: () => true,
      piRpc: { rpc_chunking: scenario !== "关闭", rpc_chunk_bytes: chunkBytes, rpc_max_event_bytes: limit },
      onEvent(event) { if (event.code === "pi_rpc_agent_end_deduplicated") deduplicated.push(event.original_bytes); },
    });
    if (failure) {
      assert.ok(result.error?.includes(failure), `${scenario}: ${result.error}`);
      assert.equal(result.runnerErrorSource, "process");
    } else {
      assert.equal(result.error, undefined);
      assert.equal(result.terminalOutcome, "success");
      assert.equal(result.text, "完成");
      assert.equal(deduplicated.length, 1);
    }
  }
});

test("只读原生断点必须先校验，模型瞬时失败不得再次启动后继", async () => {
  const id = "1a971a18-b36f-4ce3-817d-91df1621f2ee";
  const source = [
    { type: "session", version: 3, id, cwd: "/workspace" },
    { type: "message", id: "user", parentId: null, message: { role: "user", content: "待处理 17，运行中 3。" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  const projection = projectNativeHumanSession("pi", "1.12.0", id, source);
  assert.ok(projection.content);
  const nativeCheckpointSession = { cli: "pi", version: "1.12.0", sessionId: id, content: projection.content } as const;
  const file = nativeHumanSessionPath(nativeCheckpointSession);
  const fixture = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") process.emit({ type: "response", id: command.id, command: "get_state",
      success: true, data: { sessionId: id, sessionFile: file, isStreaming: false, isCompacting: false,
        pendingMessageCount: 0, messageCount: 1, autoCompactionEnabled: true } });
    if (command.type === "prompt") turn(process, command, "HTTP 503 Service Unavailable");
  }));
  const spec = { provider: "pi" as const, env: {}, input: "读回原摘要", nativeCheckpointSession,
    contextIdentity: contextIdentity(createContextState({ attempt_id: "summary-successor", adapter_id: "pi",
      adapter_version: "1.12.0", runtime_identity: "sha256:" + "a".repeat(64), policy: "automatic",
      input_digest: contextTextDigest("读回原摘要") })), onSessionIdentity() {} };
  await assert.rejects(runRealAgent(fixture.runtime, spec), /READ_ONLY_CHECKPOINT_REQUIRED/u);
  const readOnly = { ...spec, readOnlyConversation: true as const };
  await assert.rejects(runRealAgent(fixture.runtime, { ...readOnly, privateCredentials: { controlToken: "fixture" } }),
    /READ_ONLY_CONVERSATION_CONFIGURATION_DENIED/u);
  await assert.rejects(runRealAgent(fixture.runtime, { ...readOnly,
    nativeCheckpointSession: { ...nativeCheckpointSession, content: source } }), /PTY_CHECKPOINT_SESSION_CHANGED/u);
  await assert.rejects(runRealAgent(fixture.runtime, { ...readOnly, secretValues: ["待处理 17"] }), /PTY_CHECKPOINT_SESSION_CHANGED/u);
  assert.equal(fixture.processes.length, 0);
  const result = await runRealAgent(fixture.runtime, readOnly);
  assert.match(result.error ?? "", /HTTP 503/u);
  assert.equal(fixture.processes.length, 1);
  assert.equal(fixture.processes[0]?.commands.filter(command => command.type === "prompt").length, 1);
});

test("只读会话拒绝部分工具输出，不发布完成结果", async () => {
  const fixture = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    if (command.type === "prompt") {
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start" } });
      turn(process, command);
    }
  }));
  const result = await runRealAgent(fixture.runtime, { provider: "pi", env: {}, input: "只读摘要", readOnlyConversation: true });
  assert.match(result.error ?? "", /READ_ONLY_CONVERSATION_TOOL_OUTPUT/u);
  assert.notEqual(result.terminalOutcome, "success");
  assert.equal(fixture.processes.length, 1);
});

for (const outcome of ["success", "failure", "startup"] as const) {
  test(`#1032 credential cleanup failure preserves the original ${outcome} outcome`, async () => {
    const warnings: RuntimeWarning[] = [];
    const privateFailures: Array<{ operation: string; reason: string }> = [];
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") turn(process, command, outcome === "failure" ? "permanent fixture failure" : undefined);
    }));
    const originalStart = fake.runtime.runAsync;
    fake.runtime.runAsync = async (command, options) => {
      if (command === "true") return {
        stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
        async *[Symbol.asyncIterator]() { yield { type: "exit" as const, exitCode: 0 }; },
      };
      if (command.startsWith("python3 -c ")) return {
        stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
        async *[Symbol.asyncIterator]() {
          if (!command.includes(" cleanup ")) yield { type: "stdout" as const, chunk: "ok\n" };
          yield { type: "exit" as const, exitCode: command.includes(" cleanup ") ? 1 : 0 };
        },
      };
      if (outcome === "startup") throw new Error("original startup failure");
      return originalStart(command, options);
    };
    const run = () => runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "fixture",
      privateCredentials: { controlToken: "synthetic-control-token" }, completionGate: () => true,
      onWarning: warning => { warnings.push(warning); throw new Error("diagnostic observer failure"); },
      onPrivateJobFilesFailure: event => { privateFailures.push(event); } });
    if (outcome === "startup") await assert.rejects(run(), /original startup failure/u);
    else {
      const result = await run();
      assert.equal(result.terminalOutcome, outcome);
      if (outcome === "success") assert.equal(result.error, undefined);
      else assert.match(result.error!, /permanent fixture failure/u);
      assert.equal(fake.processes.length, 1, "cleanup must not cause a new CLI attempt");
    }
    assert.ok(warnings.some(warning => warning.code === "private_credentials_cleanup_failed"));
    assert.deepEqual(privateFailures, [{ operation: "cleanup", reason: "exit_nonzero" }]);
  });
}

test("#2122 runRealAgent forwards create, pi-auth, and check protocol failures to onPrivateJobFilesFailure", async () => {
  for (const failOp of ["create", "pi-auth", "check"] as const) {
    const privateFailures: Array<{ operation: string; reason: string }> = [];
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") turn(process, command);
    }));
    fake.runtime.runAsync = async (command) => {
      if (command === "true") return {
        stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
        async *[Symbol.asyncIterator]() { yield { type: "exit" as const, exitCode: 0 }; },
      };
      if (command.startsWith("python3 -c ")) {
        const isFailed = command.includes(` ${failOp} `);
        return {
          stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
          async *[Symbol.asyncIterator]() {
            if (isFailed) yield { type: "stderr" as const, chunk: "synthetic-sensitive-stderr" };
            else yield { type: "stdout" as const, chunk: "ok\n" };
            yield { type: "exit" as const, exitCode: isFailed ? 2 : 0 };
          },
        };
      }
      return {
        stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
        async *[Symbol.asyncIterator]() { yield { type: "exit" as const, exitCode: 0 }; },
      };
    };
    await assert.rejects(
      runRealAgent(fake.runtime, {
        provider: "pi",
        env: {},
        input: "fixture",
        privateCredentials: { controlToken: "synthetic-control-token" },
        workspaceFiles: failOp === "pi-auth" ? { "/workspace/.pi/agent/auth.json": "{}" } : undefined,
        onPrivateJobFilesFailure: event => { privateFailures.push(event); },
      }),
      new RegExp(`PRIVATE_JOB_FILES_REJECTED reason=exit_nonzero operation=${failOp}`, "u"),
    );
    assert.deepEqual(
      privateFailures.slice(0, 1),
      [{ operation: failOp, reason: "exit_nonzero" }],
    );
  }
});

test("#1083 request-wrapper diagnostic survives the Pi runner without process resume or tool replay", async () => {
  // Fixed output contract of the generated request wrapper, not arbitrary SDK prose.
  // Its transient category is diagnostic only: SDK recovery already consulted the
  // kernel settlement, so the generic process-resume branch must not retry it.
  const diagnostic = 'PI_MAIN_BUDGET_REQUEST_FAILED; diagnostic={"version":1,"stage":"sdk","category":"transient_retryable","name":"TypeError","cause":{"name":"Error","code":"ECONNRESET"}}';
  const events: Record<string, unknown>[] = [];
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") turn(process, command, diagnostic);
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original task",
    completionGate: () => false, recoveryGuard: () => ({ allowed: false, reason: "unknown_external_effect" }),
    onEvent: event => events.push(event) });
  assert.equal(result.error, `Pi message ended: error: ${diagnostic}`);
  assert.equal(result.runnerErrorSource, "structured_terminal");
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(fake.processes.length, 1, "network cause in the diagnostic must not reopen the persisted Pi session");
  assert.equal(fake.processes[0]!.commands.filter(command => command.type === "prompt").length, 1);
  assert.equal(fake.processes[0]!.commands.some(command => command.type === "compact"), false);
  assert.equal(events.some(event => event.type === "run.retrying"), false);
  assert.doesNotMatch(result.error ?? "", /CONTEXT_RESUME_UNSUPPORTED/u);
});

for (const mode of ["progress-only", "unknown", "unknown-failure"]) {
  test(`#1038 real runner decode/map/warning path: ${mode}`, async () => {
    const secret = "synthetic-warning-secret";
    const warnings: RuntimeWarning[] = [], events: Record<string, unknown>[] = [];
    const fake = host(() => new PiProcess((record, proc) => {
      if (record.type === "get_state") state(proc, record);
      else if (record.type === "prompt") {
        proc.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
        proc.emit({ type: "agent_start" });
        for (let i = 0; i < 50; i++) proc.emit({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash",
          partialResult: { content: [{ type: "text", text: `${secret} TOOL_BODY_PRIVATE` }] } });
        if (mode !== "progress-only") for (let i = 0; i < 25; i++) proc.emit({ type: "tool_execution_update", partialResult: secret });
        proc.emit({ type: "message_end", message: mode === "unknown-failure"
          ? { role: "assistant", stopReason: "error", errorMessage: "explicit terminal failure" }
          : { role: "assistant", content: [{ type: "text", text: "done" }] } });
        proc.emit({ type: "agent_end" });
        proc.emit({ type: "agent_settled", aborted: false });
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", secretValues: [secret],
      completionGate: () => true, onWarning: w => warnings.push(w), onEvent: e => events.push(e) });
    assert.equal(events.filter(e => e.type === "tool.call.progress").length, 50);
    assert.equal(JSON.stringify(events).includes(secret), false);
    assert.equal(result.terminalOutcome, mode === "unknown-failure" ? "failure" : "success");
    assert.equal(warnings.length, mode === "progress-only" ? 0 : 2);
    assert.equal(warnings.reduce((sum, warning) => sum + (warning.occurrences ?? 1), 0), mode === "progress-only" ? 0 : 25);
    for (const warning of warnings) {
      assert.equal(warning.code, "unknown_runtime_event");
      const detail = JSON.parse(warning.detail!);
      assert.equal(detail.adapter, "pi"); assert.equal(detail.version, "1.12.0");
      assert.equal(detail.count, detail.phase === "first" ? 1 : 25);
      assert.match(detail.types[0].hash, /^[a-f0-9]{16}$/u);
    }
    assert.doesNotMatch(JSON.stringify(warnings), /synthetic-warning-secret|TOOL_BODY_PRIVATE|tool_execution_update/u);
  });
}

test("#1038 type summaries are bounded, redact before hashing and retain total warning occurrences", () => {
  const warnings: RuntimeWarning[] = [];
  const secret = "synthetic-warning-type-token";
  const report = createRuntimeWarningReporter({ id: "pi", version: "1.12.0" }, w => warnings.push(w),
    text => String(redactRuntimeSecrets(text, [secret])));
  for (let i = 0; i < 100; i++) for (let n = 0; n < 2; n++) report.warn(
    { code: "unknown_runtime_event", detail: "unrecognized_stream_type" }, { type: `${secret}-${i}`, body: "PRIVATE BODY" });
  report.flush();
  const reports = warnings.length;
  report.flush();
  assert.equal(warnings.length, reports, "flush does not double count");
  assert.ok(reports <= 66, "bounded type buckets plus overflow; no warning per frame");
  assert.equal(warnings.reduce((sum, w) => sum + (w.occurrences ?? 1), 0), 200);
  const details = warnings.map(w => JSON.parse(w.detail!));
  assert.equal(details[0].types[0].hash, createHash("sha256").update(String(redactRuntimeSecrets(`${secret}-0`, [secret]))).digest("hex").slice(0, 16));
  assert.ok(details.some(d => d.reason === "overflow" && d.phase === "summary"));
  assert.doesNotMatch(JSON.stringify(warnings), /synthetic-warning-type-token|PRIVATE BODY/u);
  report.warn({ code: "malformed_runtime_event", detail: "fixed-reason" }, {});
  assert.deepEqual(warnings.at(-1), { code: "malformed_runtime_event", detail: "fixed-reason" });
});

const completionRefusal = "409 Completion already accepted; reconcile its receipt";
for (const refusal of [completionRefusal, "COMPLETION_ALREADY_ACCEPTED"]) {
  test(`production Pi runner retains structured Gateway completion refusal provenance (${refusal})`, async () => {
    const fake = host(() => new PiProcess((record, process) => {
      if (record.type === "get_state") state(process, record);
      else if (record.type === "prompt") turn(process, record, refusal);
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
    assert.equal(result.runnerErrorSource, "structured_terminal");
    assert.equal(result.error, `Pi message ended: error: ${refusal}`);
    assert.equal(result.terminalOutcome, "failure");
    assert.equal(fake.processes.length, 1);
  });
}

test("Pi SDK completion-refusal update waits for settlement and retains its terminal provenance", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      const message = { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [] };
      process.emit({ type: "message_update", assistantMessageEvent: { type: "error", reason: "error", error: message } });
      process.emit({ type: "message_end", message });
      process.emit({ type: "agent_end" });
      process.emit({ type: "agent_settled", aborted: false });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
  assert.equal(result.error, "Pi message ended: error: COMPLETION_ALREADY_ACCEPTED");
  assert.equal(result.runnerErrorSource, "structured_terminal");
  assert.equal(result.terminalOutcome, "failure", "only the host with an accepted receipt may settle it");
  assert.equal(fake.processes.length, 1);
});

test("an SDK completion-refusal update alone cannot manufacture a terminal result", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_update", assistantMessageEvent: { type: "error", error: {
        role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [],
      } } });
      process.ended = true;
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(result.terminalOutcome, "failure");
  assert.match(result.error!, /without a structured terminal result/u);
});

test("#1072 update-only completion refusal with settlement retains process provenance despite accepted completion", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_update", assistantMessageEvent: { type: "error", error: {
        role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [],
      } } });
      process.emit({ type: "agent_end", willRetry: false });
      process.emit({ type: "agent_settled", aborted: false });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.error, "Pi message ended: error: COMPLETION_ALREADY_ACCEPTED");
  assert.equal(fake.processes.length, 1);
});

for (const exitCode of [0, 137]) {
  test(`production Pi runner retains missing-terminal process provenance (exit ${exitCode})`, async () => {
    const fake = host(() => new PiProcess((record, process) => {
      if (record.type === "get_state") state(process, record);
      else if (record.type === "prompt") {
        process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
        process.emit({ type: "agent_start" });
        process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: completionRefusal } });
        process.queue.push({ type: "stderr", chunk: completionRefusal });
        process.exitCode = exitCode;
        process.ended = true;
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
    assert.equal(result.runnerErrorSource, "process");
    assert.equal(result.terminalOutcome, "failure");
    assert.match(result.error!, exitCode ? /退出码 137/ : /without a structured terminal result/);
  });
}

test("production Pi runner nonzero exit after structured refusal keeps process provenance", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      turn(process, record, completionRefusal);
      process.exitCode = 137;
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(result.terminalOutcome, "failure");
  assert.match(result.error!, /退出码 137/);
});

test("production Pi runner transport failure replaces structured refusal provenance even after stdin close", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      turn(process, record, completionRefusal);
      process.transportError = new Error(completionRefusal);
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(result.terminalOutcome, "failure");
});

for (const type of ["error", "extension_error", "message_update"] as const) {
  test(`production Pi runner does not promote ${type} diagnostics into a Gateway terminal refusal`, async () => {
    const fake = host(() => new PiProcess((record, process) => {
      if (record.type === "get_state") state(process, record);
      else if (record.type === "prompt") {
        process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
        process.emit({ type: "agent_start" });
        process.emit(type === "message_update"
          ? { type, assistantMessageEvent: { type: "error", error: completionRefusal } }
          : { type, error: completionRefusal });
        process.emit({ type: "agent_settled", aborted: false });
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => true });
    assert.equal(result.runnerErrorSource, "process");
    assert.equal(result.terminalOutcome, "failure");
    assert.equal(result.error, completionRefusal);
  });
}

test("production Pi runner starts idle completion nudges with prompt once per turn", async () => {
  let prompts = 0;
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") { prompts++; turn(process, record); }
    else throw new Error(`idle command cannot start loop: ${String(record.type)}`);
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", completionGate: () => prompts >= 2 });
  assert.equal(result.error, undefined);
  assert.equal(result.terminalOutcome, "success");
  assert.equal(prompts, 2);
  assert.deepEqual(fake.processes[0]!.commands.map((record) => record.type), ["get_state", "prompt", "prompt"]);
});

test("production OM runner rejects a split extension loader error before any prompt", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    process.queue.push({ type: "stderr", chunk: "Failed to load exten" },
      { type: "stderr", chunk: "sion: PI_OM_CONFIG_IDENTITY_MISMATCH\n" });
    if (record.type === "get_state") state(process, record);
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial",
    piExtensions: ["/workspace/.deepsonar-home/.pi/agent/extensions/pi-observational-memory.ts"] });
  assert.match(result.error ?? "", /PI_OM_EXTENSION_LOAD_FAILED/u);
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(fake.processes.length, 1);
  assert.deepEqual(fake.processes[0]!.commands.map((record) => record.type), ["get_state"]);
});

test("production Pi runner resets failed attempt and verifies resumed identity before prompt", async () => {
  const fake = host((index) => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") turn(process, record, index === 0 ? "HTTP 503 upstream unavailable" : undefined);
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial" });
  assert.equal(result.error, undefined);
  assert.equal(result.terminalOutcome, "success");
  assert.equal(result.runnerErrorSource, undefined);
  assert.equal(result.text, "done");
  assert.equal(fake.processes.length, 2);
  assert.deepEqual(fake.processes[1]!.commands.map((record) => record.type), ["get_state", "prompt"]);
});

test("production Pi runner fails closed when restart changes the actual session identity", async () => {
  const fake = host((index) => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record, index === 0 ? "session-1" : "session-replaced");
    else if (record.type === "prompt") turn(process, record, "HTTP 503 upstream unavailable");
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial" });
  assert.match(result.error ?? "", /CONTEXT_RESUME_SESSION_IDENTITY_MISMATCH/);
  assert.deepEqual(fake.processes[1]!.commands.map((record) => record.type), ["get_state"]);
});

test("production Pi runner refuses to resume a missing or empty session file", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") turn(process, record, "HTTP 503 upstream unavailable");
  }), false);
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial" });
  assert.match(result.error ?? "", /AGENT_CLI_RESUME_FAILED/);
  assert.equal(fake.processes.length, 1);
});

for (const ack of [false, true]) {
  test(`Pi RPC bounds ${ack ? "start" : "ack"} wait without replaying input`, async () => {
    const process = new PiProcess(() => {});
    const driver = new PiRpcDriver(process, () => {}, undefined, 15);
    await driver.initialize("initial");
    const query = process.commands[0]!;
    await driver.observe({ type: "response", id: query.id, command: "get_state", success: true, data: { sessionId: "session-1", sessionFile } });
    if (ack) await driver.observe({ type: "response", id: process.commands[1]!.id, command: "prompt", success: true, data: { disposition: "started" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.match(driver.error?.message ?? "", /PI_RPC_(ACK|START)_TIMEOUT/);
    assert.equal(process.ended, true);
    assert.equal(process.commands.length, 2);
  });
}

test("production Pi readiness can deliver an already waiting human message", async () => {
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") turn(process, record);
  }));
  const result = await runRealAgent(fake.runtime, {
    provider: "pi", env: {}, input: "initial",
    onRunReady: async ({ sendMessage }) => { await sendMessage("waiting human message"); },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(fake.processes[0]!.commands.map((record) => record.type), ["get_state", "prompt", "prompt"]);
});

test("Pi settlement cannot hide a missing input acknowledgement", async () => {
  const process = new PiProcess(() => {});
  const driver = new PiRpcDriver(process, () => {});
  try {
    await driver.initialize("initial");
    await driver.observe({ type: "response", id: process.commands[0]!.id, command: "get_state", success: true, data: { sessionId: "session-1", sessionFile } });
    await driver.observe({ type: "agent_start" });
    assert.equal(await driver.observe({ type: "agent_settled" }), false);
    assert.match(driver.finishError()?.message ?? "", /PI_RPC_INPUT_UNACKNOWLEDGED/);
  } finally { driver.dispose(); }
});

const allowedRecoveryGuard = () => ({ allowed: true });
function lengthTurn(process: PiProcess, command: Record<string, unknown>, content: unknown[], output = 80) {
  process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
  process.emit({ type: "agent_start" });
  process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content,
    usage: { input: output === 1 ? 124_024 : 200, output, cacheRead: 0, cacheWrite: 0, totalTokens: (output === 1 ? 124_024 : 200) + output } } });
  process.emit({ type: "agent_settled", aborted: false });
}
function validTurn(process: PiProcess, command: Record<string, unknown>) {
  process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
  process.emit({ type: "agent_start" });
  process.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "fixed" }],
    usage: { input: 100, output: 8 } } });
  process.emit({ type: "agent_settled", aborted: false });
}
const truncatedShapes = [
  [{ type: "text", text: "partial" }],
  [{ type: "toolCall", name: "write", arguments: '{"text":"incomplete' }],
  [{ type: "thinking", thinking: "reasoning only" }],
];
for (const [index, content] of truncatedShapes.entries()) {
  test(`#958 production length shape ${index} receives actionable feedback, repairs, then uses unchanged completion gate`, async () => {
    let prompts = 0;
    const events: Record<string, unknown>[] = [];
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") {
        prompts++;
        if (prompts === 1) lengthTurn(process, command, content);
        else {
          if (prompts === 2) {
            assert.match(String(command.message), /length.*截断/u);
            assert.match(String(command.message), /回执.*禁止重放/u);
            assert.doesNotMatch(String(command.message), /PRIVATE ORIGINAL PROMPT/u);
          } else assert.equal(command.message, "submit repaired revision with a new key");
          validTurn(process, command);
        }
      } else throw new Error(`unsupported command ${String(command.type)}`);
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "PRIVATE ORIGINAL PROMPT", recoveryGuard: allowedRecoveryGuard,
      completionGate: () => prompts >= 3, nudgeMessage: "submit repaired revision with a new key", onEvent: event => events.push(event) });
    assert.equal(result.error, undefined);
    assert.equal(result.terminalOutcome, "success");
    assert.equal(prompts, 3);
    assert.equal(fake.processes.length, 1);
    assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt", "get_state", "prompt", "prompt"]);
    assert.ok(events.some(event => event.code === "PI_LENGTH_RECOVERY_PROGRESS" && event.evidence === "valid_response"));
    assert.ok(events.some(event => event.code === "PI_LENGTH_RECOVERY_FINAL" && event.recovery_attempts === 1));
  });
}

for (const summary of [undefined, "checkpoint without real context reduction"]) {
  test(`#958 production low-output recovery bounds ${summary ? "summary-only" : "empty-compaction"} without generic nudges`, async () => {
    const events: Record<string, unknown>[] = [];
    const contexts: Record<string, unknown>[] = [];
    let prompts = 0;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") { prompts++; lengthTurn(process, command, truncatedShapes[2]!, 1); }
      else if (command.type === "compact") {
        const result = summary ? { summary, firstKeptEntryId: "kept", tokensBefore: 124_024, estimatedTokensAfter: 124_024 } : null;
        process.emit({ type: "compaction_start", reason: "manual" });
        process.emit({ type: "compaction_end", reason: "manual", result, aborted: false });
        process.emit({ type: "response", id: command.id, command: "compact", success: true, data: result });
      } else throw new Error("unknown operation");
    }));
    const frozen = { context_window_tokens: { configured: null, declared: 1_000_000, effective: 1_000_000, source: "provider_declared" as const },
      max_output_tokens: { configured: null, declared: 64_000, effective: 64_000, source: "provider_declared" as const }, catalog_revision: "frozen" };
    const original = JSON.stringify(frozen);
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original", modelBudget: frozen, recoveryGuard: allowedRecoveryGuard,
      completionGate: () => false, nudgeMessage: "GENERIC MUST NOT BE SENT", onEvent: event => events.push(event),
      onContextEvent: event => { contexts.push(event); } });
    assert.match(result.error ?? "", summary ? /PI_LENGTH_RECOVERY_EXHAUSTED/u : /PI_COMPACTION_NO_PROGRESS/u);
    assert.match(result.error ?? "", /stopReason=length.*recovery_attempts=2/u);
    assert.equal(result.runnerErrorSource, "process");
    assert.equal(result.terminalOutcome, "failure");
    assert.equal(prompts, 3);
    assert.equal(fake.processes.length, 1);
    assert.equal(fake.processes[0]!.commands.filter(command => command.type === "compact").length, 2);
    assert.ok(fake.processes[0]!.commands.every(command => command.message !== "GENERIC MUST NOT BE SENT"));
    assert.ok(contexts.every(event => event.type === "context.compaction_unknown"));
    assert.equal(JSON.stringify(frozen), original);
    const diagnostic = [...events].reverse().find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
    assert.deepEqual(diagnostic.actual_model, { context_window_tokens: 128_000, max_output_tokens: 16_384, auto_compaction_enabled: true });
    assert.deepEqual(diagnostic.frozen_model_budget, frozen);
    assert.equal(diagnostic.context_identity, "unknown");
    assert.equal(diagnostic.compaction_count, 2); // compact response does not double-count compaction_end.
    assert.equal((diagnostic.last_compaction as Record<string, unknown>).evidence, summary ? "summary_observed" : "no_summary");
    assert.equal(diagnostic.valid_responses, 0);
  });
}

for (const mode of ["missing", "undefined", "accepted_missing"]) {
  test(`#958 ${mode} recovery guard cannot authorize state, compact, or continuation`, async () => {
    const events: Record<string, unknown>[] = [];
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") lengthTurn(process, command, truncatedShapes[0]!);
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original",
      completionGate: () => mode === "accepted_missing", onEvent: event => events.push(event),
      recoveryGuard: mode === "undefined" ? () => undefined as unknown as { allowed: boolean } : undefined });
    if (mode === "accepted_missing") {
      assert.equal(result.error, undefined);
      assert.equal(result.terminalOutcome, "success");
    } else assert.match(result.error ?? "", /PI_LENGTH_RECOVERY_STOPPED: guard_missing/u);
    assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt"]);
    assert.equal(events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!.recovery_attempts, 0);
  });
}

for (const [type, field] of [["text", "text"], ["thinking", "thinking"], ["toolCall", "arguments"]]) {
  test(`#958 ${type} truncation retains only observed bytes and redacted projection digest, never raw secret hashes`, async () => {
    const secret = "synthetic-private-value-for-fixture";
    const body = `unfinished ${secret}`;
    const content = type === "toolCall" ? [{ type, name: "write", arguments: `{\"text\":\"${body}` }] : [{ type, [field!]: body }];
    const summary = `checkpoint ${secret}`;
    const events: Record<string, unknown>[] = [];
    let checks = 0;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") lengthTurn(process, command, content, 1);
      else if (command.type === "compact") process.emit({ type: "response", id: command.id, command: "compact", success: true,
        data: { summary, firstKeptEntryId: "kept", tokensBefore: 124_024 } });
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original", secretValues: [secret],
      completionGate: () => false, onEvent: event => events.push(event), recoveryGuard: () => ({ allowed: ++checks < 4, reason: "budget_exhausted" }) });
    const diagnostic = events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
    const last = diagnostic.last_length as Record<string, unknown>;
    const raw = JSON.stringify(content);
    const redacted = raw.split(secret).join("[REDACTED]");
    assert.equal(last.scope, "observed_redacted_projection");
    assert.equal(last.text_projection_bytes, Buffer.byteLength(redacted));
    assert.equal(last.text_projection_sha256, createHash("sha256").update(redacted).digest("hex"));
    const shape = last.content_shape as Record<string, unknown>;
    assert.ok(Object.values(shape).some(value => typeof value === "number" && value >= Buffer.byteLength(body)));
    const compactProjection = (diagnostic.last_compaction as Record<string, unknown>).summary_projection as Record<string, unknown>;
    assert.equal(compactProjection.text_projection_sha256, createHash("sha256").update(summary.replace(secret, "[REDACTED]")).digest("hex"));
    const serialized = JSON.stringify(events) + result.error;
    assert.ok(!serialized.includes(secret));
    assert.ok(!serialized.includes(createHash("sha256").update(raw).digest("hex")));
    assert.ok(!serialized.includes(createHash("sha256").update(summary).digest("hex")));
    assert.ok(!serialized.includes("truncated_text_prefix"));
  });
}

for (const reason of ["waiting_human", "cancelled", "timeout", "lease_expired", "unknown_external_effect", "budget_exhausted", "attempt_identity_missing", "attempt_identity_mismatch"]) {
  test(`#958 production ${reason} authority prevents any length recovery provider request`, async () => {
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") lengthTurn(process, command, truncatedShapes[2]!, 1);
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original", completionGate: () => false,
      recoveryGuard: async () => ({ allowed: false, reason }) });
    assert.match(result.error ?? "", new RegExp(`PI_LENGTH_RECOVERY_STOPPED: ${reason}`));
    assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt"]);
  });
}

for (const blockAt of [2, 4]) {
  test(`#958 production rechecks lifecycle before ${blockAt === 2 ? "compact" : "continuation"}`, async () => {
    let checks = 0;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") lengthTurn(process, command, truncatedShapes[2]!, 1);
      else if (command.type === "compact") process.emit({ type: "response", id: command.id, command: "compact", success: true,
        data: { summary: "checkpoint", firstKeptEntryId: "kept", tokensBefore: 124_024, estimatedTokensAfter: 400 } });
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original", completionGate: () => false,
      recoveryGuard: async () => ({ allowed: ++checks < blockAt, reason: "waiting_human" }) });
    assert.match(result.error ?? "", /PI_LENGTH_RECOVERY_STOPPED: waiting_human/u);
    assert.equal(checks, blockAt);
    assert.equal(fake.processes[0]!.commands.filter(command => command.type === "prompt").length, 1);
    assert.equal(fake.processes[0]!.commands.filter(command => command.type === "compact").length, blockAt === 2 ? 0 : 1);
  });
}

for (const acceptedAt of ["settled", "compacted"]) {
  test(`#958 production accepted completion at ${acceptedAt} wins over length without new model requests`, async () => {
    let done = false;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") { done = acceptedAt === "settled"; lengthTurn(process, command, truncatedShapes[2]!, 1); }
      else if (command.type === "compact") {
        done = true;
        process.emit({ type: "response", id: command.id, command: "compact", success: true,
          data: { summary: "checkpoint", firstKeptEntryId: "kept", tokensBefore: 124_024 } });
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original", completionGate: () => done,
      recoveryGuard: async () => ({ allowed: !done, reason: "completion_accepted" }) });
    assert.equal(result.error, undefined);
    assert.equal(result.terminalOutcome, "success");
    assert.equal(fake.processes[0]!.commands.filter(command => command.type === "prompt").length, 1);
    assert.equal(fake.processes[0]!.commands.filter(command => command.type === "compact").length, acceptedAt === "settled" ? 0 : 1);
  });
}

for (const failure of ["Summarization failed: generation hit the token cap and the summary is incomplete", "403 Forbidden", "Compaction cancelled"]) {
  test(`#958 production compact failure ${failure} is bounded without error provenance laundering`, async () => {
    let prompts = 0;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") { prompts++; if (prompts === 1) lengthTurn(process, command, truncatedShapes[2]!, 1); else validTurn(process, command); }
      else if (command.type === "compact") process.emit({ type: "response", id: command.id, command: "compact", success: false, error: failure });
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "original", recoveryGuard: allowedRecoveryGuard, completionGate: () => prompts >= 2 });
    if (failure.startsWith("Summarization")) {
      assert.equal(result.error, undefined);
      assert.equal(prompts, 2); // One correctable rejection gets feedback, not permanent failure.
    } else {
      assert.match(result.error ?? "", new RegExp(failure));
      assert.equal(result.runnerErrorSource, "process");
      assert.equal(result.terminalOutcome, "failure");
      assert.equal(prompts, 1);
    }
  });
}

test("#958 diagnostic get_state cannot replay the bootstrap or replace Session identity", async () => {
  let queries = 0;
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command, ++queries === 1 ? "session-1" : "wrong-session");
    else if (command.type === "prompt") lengthTurn(process, command, truncatedShapes[0]!);
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => false });
  assert.match(result.error ?? "", /CONTEXT_RESUME_SESSION_IDENTITY_MISMATCH/u);
  assert.equal(result.runnerErrorSource, "process");
  assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt", "get_state"]);
});

test("#958 provider-internal length/empty compaction loop stops without a settled event", async () => {
  const events: Record<string, unknown>[] = [];
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") {
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      for (let index = 0; index < 8; index++) {
        process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: truncatedShapes[2], usage: { input: 124_000, output: 1 } } });
        process.emit({ type: "compaction_start", reason: "threshold" });
        process.emit({ type: "compaction_end", reason: "threshold", aborted: false });
      }
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => false,
    onEvent: event => events.push(event) });
  assert.match(result.error ?? "", /PI_COMPACTION_NO_PROGRESS/u);
  assert.doesNotMatch(result.error ?? "", /pi_length_recovery/u);
  const diagnostic = events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
  assert.equal(diagnostic.length_count, 3);
  assert.equal(result.terminalOutcome, "failure");
  assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt"]);
});

test("#958 native abort after length stops without compaction or manufactured terminal authority", async () => {
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") {
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: truncatedShapes[2], usage: { output: 1 } } });
      process.emit({ type: "compaction_end", reason: "overflow", aborted: true });
      process.emit({ type: "agent_settled", aborted: true });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => true });
  assert.match(result.error ?? "", /Pi agent aborted/u);
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(result.terminalOutcome, "failure");
  assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt"]);
});

test("#958 provider-native summary-only compactions remain bounded without claiming useful response", async () => {
  const events: Record<string, unknown>[] = [];
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") {
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: truncatedShapes[2], usage: { input: 124_000, output: 1 } } });
      for (let index = 0; index < 6; index++) {
        process.emit({ type: "compaction_start", reason: "threshold" });
        process.emit({ type: "compaction_end", reason: "threshold", aborted: false,
          result: { summary: "checkpoint", firstKeptEntryId: "kept", tokensBefore: 124_000, estimatedTokensAfter: 124_000 } });
      }
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => false,
    onEvent: event => events.push(event) });
  assert.match(result.error ?? "", /PI_COMPACTION_NO_PROGRESS: compaction_without_valid_response/u);
  const diagnostic = events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
  assert.equal(diagnostic.length_count, 1);
  assert.equal(diagnostic.compaction_count, 3);
  assert.equal(diagnostic.valid_responses, 0);
  assert.equal((diagnostic.last_compaction as Record<string, unknown>).evidence, "summary_observed");
  assert.ok(events.every(event => event.code !== "PI_LENGTH_RECOVERY_PROGRESS"));
  assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt"]);
});

for (const error of ["Auto-compaction failed: unknown_external_effect", "Auto-compaction failed: 403 Forbidden; generation hit the token cap and the summary is incomplete"]) {
  test(`#958 native ${error} keeps its original process error after one correctable recovery`, async () => {
    let prompts = 0;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "compact") process.emit({ type: "response", id: command.id, command: "compact", success: false,
        error: "Summarization failed: generation hit the token cap and the summary is incomplete" });
      else if (command.type === "prompt") {
        prompts++;
        if (prompts === 1) lengthTurn(process, command, truncatedShapes[2]!, 1);
        else {
          process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
          process.emit({ type: "agent_start" });
          process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: truncatedShapes[2], usage: { output: 1 } } });
          process.emit({ type: "compaction_end", reason: "threshold", aborted: false, result: null, errorMessage: error });
          process.emit({ type: "agent_settled", aborted: false });
        }
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => false });
    assert.ok(result.error?.startsWith(error));
    assert.equal(result.runnerErrorSource, "process");
    assert.equal(result.terminalOutcome, "failure");
    assert.equal(prompts, 2);
    assert.equal(fake.processes[0]!.commands.filter(command => command.type === "compact").length, 1);
    assert.doesNotMatch(result.error ?? "", /^PI_(?:COMPACTION|LENGTH)_/u);
  });
}

test("#958 length does not launder a later structured provider refusal even with an accepted completion", async () => {
  let prompts = 0;
  const events: Record<string, unknown>[] = [];
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") {
      prompts++;
      if (prompts === 1) lengthTurn(process, command, truncatedShapes[0]!);
      else turn(process, command, completionRefusal);
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => prompts >= 2,
    onEvent: event => events.push(event) });
  assert.equal(result.error, `Pi message ended: error: ${completionRefusal}`);
  assert.equal(result.runnerErrorSource, "structured_terminal");
  assert.equal(result.terminalOutcome, "failure");
  const diagnostic = events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
  assert.equal(diagnostic.length_count, 1);
});

for (const exitCode of [0, 1] as const) {
  test(`#1715 length diagnostic stays in independent event without mutating COMPLETION_ALREADY_ACCEPTED (exit=${exitCode})`, async () => {
    const events: Record<string, unknown>[] = [];
    const fake = host(() => {
      const proc = new PiProcess((command, process) => {
        if (command.type === "get_state") state(process, command);
        else if (command.type === "prompt") {
          process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
          process.emit({ type: "agent_start" });
          process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: truncatedShapes[0], usage: { input: 200, output: 80 } } });
          process.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "continued" }], usage: { input: 220, output: 12 } } });
          process.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED" } });
          process.emit({ type: "agent_end" });
          process.emit({ type: "agent_settled", aborted: false });
        }
      });
      proc.exitCode = exitCode;
      return proc;
    });
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => true,
      onEvent: event => events.push(event) });
    assert.equal(result.error, exitCode === 0
      ? "Pi message ended: error: COMPLETION_ALREADY_ACCEPTED"
      : "agent CLI 退出码 1: Pi message ended: error: COMPLETION_ALREADY_ACCEPTED");
    assert.equal(result.errorKind, "runner");
    assert.equal(result.runnerErrorSource, exitCode === 0 ? "structured_terminal" : "process");
    assert.equal(result.terminalOutcome, "failure");
    const diagnostic = events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
    assert.equal(diagnostic.length_count, 1);
    assert.equal(diagnostic.valid_responses, 1);
    assert.equal(diagnostic.recovery_attempts, 0);
  });
}

for (const [code, termination] of [
  ["OPENSANDBOX_PTY_TRANSPORT_ERROR", "transport_error"],
  ["OPENSANDBOX_PTY_TRANSPORT_CLOSED", "transport_closed"],
] as const) {
  test(`#1715 length diagnostic stays in independent event without mutating ${code}`, async () => {
    const events: Record<string, unknown>[] = [];
    const fake = host(() => {
      const proc = new PiProcess((command, process) => {
        if (command.type === "get_state") state(process, command);
        else if (command.type === "prompt") {
          process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
          process.emit({ type: "agent_start" });
          process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length", content: truncatedShapes[0], usage: { input: 200, output: 80 } } });
          process.transportError = new RuntimeProcessFailure(code, {
            source: "opensandbox_pty", phase: "stream", termination,
            exit_frame: null, websocket_close: null, websocket_error: null,
            host_kill_requested: false, close_requested: false, connection_lifetime_ms: 42,
          });
          process.ended = true;
          process.wake?.();
        }
      });
      return proc;
    });
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => false,
      onEvent: event => events.push(event) });
    assert.equal(result.error, code);
    assert.equal(result.errorKind, "runner");
    assert.equal(result.runnerErrorSource, "process");
    assert.equal(result.terminalOutcome, "failure");
    const diagnostic = events.find(event => event.code === "PI_LENGTH_RECOVERY_FINAL")!;
    assert.equal(diagnostic.length_count, 1);
  });
}

for (const exitCode of [0, 1] as const) {
  test(`#1740 Pi auto-compaction wrapping COMPLETION_ALREADY_ACCEPTED after message_end keeps structured completion refusal (exit=${exitCode})`, async () => {
    const fake = host(() => {
      const proc = new PiProcess((command, process) => {
        if (command.type === "get_state") state(process, command);
        else if (command.type === "prompt") {
          process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
          process.emit({ type: "agent_start" });
          process.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED" } });
          process.emit({ type: "compaction_start", reason: "threshold" });
          process.emit({ type: "summarization_retry_scheduled", attempt: 1, delayMs: 1000 });
          process.emit({ type: "summarization_retry_attempt_start", attempt: 1 });
          process.emit({ type: "summarization_retry_finished", attempt: 1, success: false });
          process.emit({ type: "compaction_end", reason: "threshold", aborted: false,
            errorMessage: "Auto-compaction failed: Turn prefix summarization failed: COMPLETION_ALREADY_ACCEPTED" });
          process.emit({ type: "agent_end" });
          process.emit({ type: "agent_settled", aborted: false });
        }
      });
      proc.exitCode = exitCode;
      return proc;
    });
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => true });
    assert.equal(result.error, exitCode === 0
      ? "Pi message ended: error: COMPLETION_ALREADY_ACCEPTED"
      : "agent CLI 退出码 1: Pi message ended: error: COMPLETION_ALREADY_ACCEPTED");
    assert.equal(result.errorKind, "runner");
    assert.equal(result.runnerErrorSource, exitCode === 0 ? "structured_terminal" : "process");
    assert.equal(result.runnerErrorCode, "COMPLETION_ALREADY_ACCEPTED");
    assert.equal(result.terminalOutcome, "failure");
  });
}

for (const [exitCode, resultField, stderrTail, expectCode] of [
  [0, undefined, "", "COMPLETION_ALREADY_ACCEPTED"],
  [0, null, "", "COMPLETION_ALREADY_ACCEPTED"],
  [1, undefined, "", "COMPLETION_ALREADY_ACCEPTED"],
  [137, undefined, "", undefined],
  [1, undefined, "fatal stderr contamination", undefined],
] as const) {
  test(`#1740 direct Pi compaction COMPLETION_ALREADY_ACCEPTED without prior message_end (exit=${exitCode}, result=${String(resultField)}, stderr=${Boolean(stderrTail)})`, async () => {
    const compactionError = "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED";
    const fake = host(() => {
      const proc = new PiProcess((command, process) => {
        if (command.type === "get_state") state(process, command);
        else if (command.type === "prompt") {
          process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
          process.emit({ type: "agent_start" });
          process.emit({ type: "compaction_start", reason: "threshold" });
          const frame: Record<string, unknown> = {
            type: "compaction_end", reason: "threshold", aborted: false, errorMessage: compactionError,
          };
          if (resultField === null) frame.result = null;
          process.emit(frame);
          process.emit({ type: "agent_end" });
          process.emit({ type: "agent_settled", aborted: false });
          if (stderrTail) process.queue.push({ type: "stderr", chunk: stderrTail });
        }
      });
      proc.exitCode = exitCode;
      return proc;
    });
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => true });
    assert.equal(result.errorKind, "runner");
    assert.equal(result.runnerErrorSource, exitCode === 0 ? "structured_terminal" : "process");
    assert.equal(result.runnerErrorCode, expectCode);
    assert.equal(result.terminalOutcome, "failure");
    assert.ok(result.error?.includes(compactionError));
  });
}

test("#1740 Pi compaction COMPLETION_ALREADY_ACCEPTED without agent_settled stays process failure without structured code", async () => {
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") {
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "compaction_end", reason: "threshold", aborted: false,
        errorMessage: "Auto-compaction failed: Summarization failed: COMPLETION_ALREADY_ACCEPTED" });
      process.ended = true;
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => true });
  assert.equal(result.runnerErrorSource, "process");
  assert.equal(result.runnerErrorCode, undefined);
  assert.equal(result.terminalOutcome, "failure");
  assert.match(result.error ?? "", /without a structured terminal result/u);
});

test("#1740 late compaction COMPLETION_ALREADY_ACCEPTED after agent_settled does not overwrite settled refusal", async () => {
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt") {
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED" } });
      process.emit({ type: "agent_end" });
      process.emit({ type: "agent_settled", aborted: false });
      process.emit({ type: "compaction_end", reason: "threshold", aborted: false,
        errorMessage: "Auto-compaction failed: Turn prefix summarization failed: COMPLETION_ALREADY_ACCEPTED" });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => true });
  assert.equal(result.error, "Pi message ended: error: COMPLETION_ALREADY_ACCEPTED");
  assert.equal(result.runnerErrorSource, "structured_terminal");
  assert.equal(result.runnerErrorCode, "COMPLETION_ALREADY_ACCEPTED");
  assert.equal(result.terminalOutcome, "failure");
});

for (const stopReason of ["waiting_human", "guard_missing"]) {
  test(`#958 successful response does not nudge ${stopReason} after length repair`, async () => {
    let prompts = 0;
    const fake = host(() => new PiProcess((command, process) => {
      if (command.type === "get_state") state(process, command);
      else if (command.type === "prompt") {
        prompts++;
        if (prompts === 1) lengthTurn(process, command, truncatedShapes[0]!);
        else validTurn(process, command);
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => false,
      recoveryGuard: () => stopReason === "guard_missing" && prompts >= 2 ? undefined as unknown as { allowed: boolean }
        : { allowed: prompts < 2, reason: "waiting_human" } });
    assert.ok(result.error?.startsWith(`PI_LENGTH_RECOVERY_STOPPED: ${stopReason}`));
    assert.equal(prompts, 2);
  });
}

for (const boundary of ["process_start", "resume_prompt", "undefined_guard"]) {
  test(`#958 lifecycle guard blocks ${boundary} after length and a genuine transient provider error`, async () => {
    let prompts = 0;
    let resumedCreated = false;
    const fake = host(index => {
      if (index > 0) resumedCreated = true;
      return new PiProcess((command, process) => {
        if (command.type === "get_state") state(process, command);
        else if (command.type === "prompt") {
          prompts++;
          if (prompts === 1) lengthTurn(process, command, truncatedShapes[0]!);
          else turn(process, command, "HTTP 503 upstream unavailable");
        }
      });
    });
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", completionGate: () => false,
      recoveryGuard: async () => boundary === "undefined_guard" && prompts >= 2 ? undefined as unknown as { allowed: boolean }
        : { allowed: boundary === "process_start" ? prompts < 2 : !resumedCreated, reason: "waiting_human" } });
    const reason = boundary === "undefined_guard" ? "guard_missing" : "waiting_human";
    assert.ok(result.error?.startsWith(`PI_LENGTH_RECOVERY_STOPPED: ${reason}; prior_runner_error=Pi message ended: error: HTTP 503`), result.error ?? "missing recovery-stop diagnostic");
    assert.equal(result.runnerErrorSource, "process");
    assert.equal(result.terminalOutcome, "failure");
    assert.equal(prompts, 2);
    assert.equal(fake.processes.length, boundary === "resume_prompt" ? 2 : 1);
    if (boundary === "resume_prompt") {
      assert.deepEqual(fake.processes[1]!.commands.map(command => command.type), ["get_state"]);
      assert.match(result.error ?? "", /; shutdown_transport=Error PI_LENGTH_RECOVERY_STOPPED/u);
    }
  });
}

test("#958 concurrent unacknowledged input suppresses length compaction and recovery prompt", async () => {
  let send: ((content: string) => Promise<void>) | undefined;
  let sent: Promise<void> | undefined;
  let prompts = 0;
  const fake = host(() => new PiProcess((command, process) => {
    if (command.type === "get_state") state(process, command);
    else if (command.type === "prompt" && ++prompts === 1) lengthTurn(process, command, truncatedShapes[2]!, 1);
    else if (command.type === "prompt") { process.ended = true; process.wake?.(); } // no ACK: outcome remains unknown.
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "bootstrap", recoveryGuard: allowedRecoveryGuard, completionGate: () => false,
    onRunReady: control => { send = control.sendMessage; }, onEvent: event => {
      if (event.code === "PI_RESPONSE_TRUNCATED" && !sent) sent = send!("concurrent user message");
    } });
  await sent;
  assert.match(result.error ?? "", /PI_RPC_INPUT_UNACKNOWLEDGED/u);
  assert.equal(result.runnerErrorSource, "process");
  assert.deepEqual(fake.processes[0]!.commands.map(command => command.type), ["get_state", "prompt", "prompt"]);
});

// #765: exercise the production runner, not a duplicate parsing implementation.
const largeText = "中文😀\\\"".repeat(140_000);
test("#765 files large update/end payloads, preserves ACK/identity, redacts before persistence", async () => {
  const token = "synthetic-gateway-secret-765";
  const artifacts: Array<{ name: string; content: string }> = [];
  const events: Record<string, unknown>[] = [];
  const uploads = new Map<string, string>();
  const fake = host(() => new PiProcess((record, proc) => {
    if (record.type === "get_state") proc.emit({ type: "response", id: record.id, command: "get_state", success: true,
      data: { sessionId: "session-1", sessionFile, message: largeText } });
    else if (record.type === "prompt") {
      proc.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
      proc.emit({ type: "agent_start" });
      proc.emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "local-fixture" } });
      proc.emit({ type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash", partialResult: { content: [{ type: "text", text: token + largeText }] } });
      proc.emit({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: largeText }] } });
      proc.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: largeText }] } });
      proc.emit({ type: "agent_settled", aborted: false });
    }
  }));
  fake.runtime.uploadFile = async (content, path) => { uploads.set(path, String(content)); };
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial", secretValues: [token],
    onRuntimeArtifact: async (a) => { artifacts.push(a); return `attempts/test/runtime/${a.name}`; }, onEvent: e => events.push(e) });
  assert.equal(result.error, undefined);
  assert.equal(result.terminalOutcome, "success");
  assert.deepEqual(fake.processes[0]!.commands.map(c => c.type), ["get_state", "prompt"]);
  assert.equal(artifacts.length, 4);
  const diagnostics = events.filter(e => e.code === "pi_rpc_output_filed");
  assert.equal(diagnostics.length, 4);
  for (const e of diagnostics) {
    assert.equal(e.capture_complete, true);
    assert.equal(e.truncated, true);
    const content = uploads.get(String(e.path))!;
    assert.ok(content);
    assert.ok(!content.includes(token));
    assert.equal(e.retained_bytes, Buffer.byteLength(content));
    assert.equal(e.sha256, createHash("sha256").update(content).digest("hex"));
    assert.equal(e.hash_scope, "redacted_json");
    assert.doesNotThrow(() => JSON.parse(content));
    assert.ok(!content.includes("\uFFFD"));
    assert.ok(!("preview" in e));
  }
  assert.ok(events.some(e => e.type === "tool.call.completed" && e.callId === "tool-1"));
  assert.ok(Buffer.byteLength(JSON.stringify(events)) < 100_000);
});

test("#765 large and nested-type error events cannot turn into success", async () => {
  for (const type of ["message_end", "message_update"]) {
    const fake = host(() => new PiProcess((record, proc) => {
      if (record.type === "get_state") state(proc, record);
      else if (record.type === "prompt") {
        proc.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
        proc.emit({ type: "agent_start" });
        // Nested type deliberately precedes the top-level type.
        proc.emit({ nested: { type: "message_update" }, type,
          ...(type === "message_end" ? { message: { role: "assistant", stopReason: "error", errorMessage: `invalid request ${largeText}` } }
            : { assistantMessageEvent: { type: "error", error: `invalid request ${largeText}` } }) });
        proc.emit({ type: "agent_settled", aborted: false });
      }
    }));
    const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial",
      onRuntimeArtifact: async a => `runtime/${a.name}` });
    assert.equal(result.terminalOutcome, "failure");
    assert.match(result.error ?? "", /invalid request/);
  }
});

test("#765 capture failure is terminal, reports incomplete evidence and never leaks storage errors", async () => {
  const events: Record<string, unknown>[] = [];
  const fake = host(() => new PiProcess((record, proc) => {
    if (record.type === "get_state") state(proc, record);
    else if (record.type === "prompt") {
      turn(proc, record);
      proc.emit({ type: "message_update", text: largeText });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial",
    onRuntimeArtifact: async () => { throw new Error("disk failure synthetic-secret"); }, onEvent: e => events.push(e) });
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.error, "PI_RPC_CAPTURE_WRITE_FAILED");
  assert.equal(result.runnerErrorSource, "process");
  assert.ok(events.some(e => e.capture_complete === false));
  assert.ok(!JSON.stringify(events).includes("synthetic-secret"));
  assert.ok(!events.some(e => e.capture_complete === true));
});

test("#765 malformed tail after settlement still fails closed", async () => {
  const fake = host(() => new PiProcess((record, proc) => {
    if (record.type === "get_state") state(proc, record);
    else if (record.type === "prompt") {
      turn(proc, record);
      proc.queue.push({ type: "stdout", chunk: '{"type":' });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial" });
  assert.equal(result.terminalOutcome, "failure");
  assert.match(result.error ?? "", /PI_RPC_TRUNCATED_FRAME/);
});

test("#765 capture budget is run-wide and archive writes apply backpressure", async () => {
  let writes = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const events: Record<string, unknown>[] = [];
  const capture = new PiRpcOutputCapture({ uploadFile: async () => { writes++; await pending; } }, [],
    async () => "runtime/test.json", e => events.push(e), Buffer.byteLength(JSON.stringify({ type: "message_update", text: largeText })) + 1);
  const first = capture.prepare({ type: "message_update", text: largeText }, Buffer.byteLength(largeText));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 1);
  assert.equal(events.length, 0);
  release();
  const projected = await first;
  assert.ok(Buffer.byteLength(String(projected.text)) < 4500);
  assert.ok(!String(projected.text).includes("\uFFFD"));
  await assert.rejects(capture.prepare({ type: "message_update", text: largeText }, Buffer.byteLength(largeText)), /PI_RPC_CAPTURE_BUDGET_EXCEEDED/);
  assert.equal(writes, 1);
  assert.equal(events.at(-1)!.capture_complete, false);
});

test("#765 preview cuts inside Chinese and emoji codepoints without corrupting UTF-8", async () => {
  for (const [text, expected] of [
    ["中".repeat(400_000), "中".repeat(1365)],
    [`a${"😀".repeat(300_000)}`, `a${"😀".repeat(1023)}`],
    ["😀".repeat(300_000), "😀".repeat(1024)],
  ]) {
    const capture = new PiRpcOutputCapture({ uploadFile: async () => {} }, [], async () => "runtime/test.json", () => {});
    const output = await capture.prepare({ type: "message_update", text }, Buffer.byteLength(text!));
    assert.equal(String(output.text).split("\n[TRUNCATED:")[0], expected);
    assert.ok(!String(output.text).includes("\uFFFD"));
  }
});

test("#765 persistence backpressure does not expire provider ACK timers", async () => {
  const proc = new PiProcess(() => {});
  const driver = new PiRpcDriver(proc, () => {}, undefined, 15);
  try {
    await driver.initialize("initial");
    await driver.whileCapturing(async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(driver.error, undefined);
      assert.equal(proc.ended, false);
    });
    // #944: the ACK deadline now retries before failing, so wait out the full
    // retry budget (15 + 15 + 30 + 60ms) instead of the first window.
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.match(driver.error?.message ?? "", /PI_RPC_ACK_TIMEOUT/);
    assert.ok(proc.commands.length > 1, "the input is retransmitted before the Job fails");
  } finally { driver.dispose(); }
});

test("#765 stalled writes time out without later publishing a complete capture", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const events: Record<string, unknown>[] = [];
  let archives = 0;
  const capture = new PiRpcOutputCapture({ uploadFile: () => pending }, [], async () => { archives++; return "unused"; }, e => events.push(e), 10 * 1024 * 1024, 10);
  await assert.rejects(capture.prepare({ type: "message_update", text: largeText }, Buffer.byteLength(largeText)), /PI_RPC_CAPTURE_TIMEOUT/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(archives, 0);
  assert.ok(events.every(e => e.capture_complete === false));
});

test("#765 file count remains bounded when redaction shrinks very large payloads", async () => {
  const secret = "s".repeat(1024 * 1024 + 1);
  let writes = 0;
  const capture = new PiRpcOutputCapture({ uploadFile: async () => { writes++; } }, [secret], async () => "runtime/test.json", () => {}, 1024 * 1024);
  for (let i = 0; i < 128; i++) await capture.prepare({ type: "message_update", text: secret }, secret.length + 40);
  await assert.rejects(capture.prepare({ type: "message_update", text: secret }, secret.length + 40), /PI_RPC_CAPTURE_BUDGET_EXCEEDED/);
  assert.equal(writes, 128);
});

test("production Pi runner keeps a tool start whose args exceed the inline bound", async () => {
  const events: Record<string, unknown>[] = [];
  const artifacts: { name: string; content: string }[] = [];
  // `script` is not a known payload key, so the redacted preview keeps it whole
  // and the event lands above the 1 MiB inline bound.
  const huge = "a".repeat(2 * 1024 * 1024);
  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "tool_execution_start", toolCallId: "tool-big", toolName: "bash", args: { script: huge } });
      process.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
      process.emit({ type: "agent_settled", aborted: false });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial",
    onRuntimeArtifact: async (a) => { artifacts.push(a); return `attempts/test/runtime/${a.name}`; },
    onEvent: (e) => events.push(e) });

  assert.equal(result.error, undefined);
  assert.equal(result.terminalOutcome, "success");

  // The whole point: the tool start is still dispatched, with its identity, and
  // only the oversized argument became a pointer into the archived capture.
  const started = events.find((event) => event.type === "tool.call.started");
  assert.ok(started, "an oversized tool argument must not swallow the event");
  assert.equal(started!.callId, "tool-big");
  assert.equal(started!.toolName, "bash");
  const input = started!.input as Record<string, unknown>;
  assert.match(String((input.script as Record<string, unknown>).$piRef), /pi-rpc-.+\.json$/u);
  assert.equal((input.script as Record<string, unknown>).pointer, "/args/script");

  const referenced = events.filter((event) => event.code === "pi_rpc_payload_referenced");
  assert.equal(referenced.length, 1, "the substitution is announced to the consumer");
  assert.deepEqual(referenced[0]!.pointers, ["/args/script"]);
  assert.equal(artifacts.length, 1, "the full redacted payload is still durable");
  assert.ok(artifacts[0]!.content.includes(huge));
});

test("production Pi runner keeps the body of a multi-block message_end", async () => {
  // #944 review P1: 400 blocks of 3000 bytes each stay under the per-string
  // preview limit, so the event is only oversized as a whole. Replacing the
  // `message.content` array with a pointer made `piMessageText` return undefined
  // and the final body disappeared. The preview must cap the array instead and
  // keep its type.
  const events: Record<string, unknown>[] = [];
  const blocks = Array.from({ length: 400 }, (_, index) => ({ type: "text", text: `${String(index).padStart(3, "0")}-${"a".repeat(2996)}` }));
  const expected = blocks.map((block) => block.text).join("");
  assert.ok(Buffer.byteLength(expected) > 1024 * 1024, "the fixture must exceed the inline bound");

  const fake = host(() => new PiProcess((record, process) => {
    if (record.type === "get_state") state(process, record);
    else if (record.type === "prompt") {
      process.emit({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_end", message: { role: "assistant", content: blocks } });
      process.emit({ type: "agent_settled", aborted: false });
    }
  }));
  const result = await runRealAgent(fake.runtime, { provider: "pi", env: {}, input: "initial",
    onRuntimeArtifact: async (a) => `attempts/test/runtime/${a.name}`,
    onEvent: (e) => events.push(e) });

  assert.equal(result.error, undefined, "a bounded preview must not fail the attempt");
  assert.equal(result.terminalOutcome, "success");
  // The preview keeps a bounded prefix of the body instead of dropping it, and
  // that prefix must be a byte-exact prefix of the real text (no corruption).
  assert.ok(result.text.length > 0, "the final body must survive the preview");
  assert.ok(expected.startsWith(result.text), "the delivered body must be an exact prefix of the archived body");

  const diagnostics = events.filter((event) => event.code === "pi_rpc_output_filed");
  assert.equal(diagnostics.length, 1, "the full body is archived");
  assert.ok(
    !events.some((event) => event.code === "pi_rpc_payload_referenced"),
    "a capped array must not be replaced by a pointer",
  );
});
