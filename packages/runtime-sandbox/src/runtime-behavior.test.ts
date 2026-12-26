import test from "node:test";
import { projectNativeHumanSession, nativeHumanSessionCapability } from "./human-session-import.js";
import assert from "node:assert/strict";

test("human native import keeps conversation identities but excludes old runtime authority", () => {
  const id = "75e625d4-ed23-46b3-a4ca-a82bdb1d6022";
  const source = [
    {type:"session",version:3,id,cwd:"/workspace",timestamp:"2026-11-19T00:00:00Z"},
    {type:"message",id:"system",parentId:null,timestamp:"2026-11-19T00:00:00Z",message:{role:"system",content:"old Control identity"}},
    {type:"session_info",id:"metadata",parentId:"system",timestamp:"2026-11-19T00:00:00Z",name:"display name"},
    {type:"message",id:"user",parentId:"metadata",timestamp:"2026-11-19T00:00:00Z",message:{role:"user",content:"Keep the unfinished decision"}},
  ].map(value=>JSON.stringify(value)).join("\n");
  const result=projectNativeHumanSession("pi","1.6.0",id,source);
  assert.equal(result.status,"supported");
  assert.ok(result.content?.includes("unfinished decision"));
  assert.ok(!result.content?.includes("old Control identity"));
  assert.ok(!result.content?.includes("private"));
  const records=result.content!.trim().split("\n").map(line=>JSON.parse(line));
  assert.equal(records[1].parentId,null);
  assert.equal(nativeHumanSessionCapability("dsh","0").status,"unsupported");
  // #1228 / #1572：1.6.0、1.10.0 与 1.12.0 仍是 version 3 布局，投影规则与 1.5.2 相同；未核验版本保持拒绝。
  assert.equal(nativeHumanSessionCapability("pi","1.6.0").status,"supported");
  assert.equal(nativeHumanSessionCapability("pi","1.10.0").status,"supported");
  assert.equal(projectNativeHumanSession("pi","1.10.0",id,source).status,"supported");
  assert.equal(nativeHumanSessionCapability("pi","1.12.0").status,"supported");
  assert.equal(projectNativeHumanSession("pi","1.12.0",id,source).status,"supported");
  assert.equal(nativeHumanSessionCapability("pi","1.7.0").status,"unsupported");
  assert.equal(nativeHumanSessionCapability("pi","1.11.0").status,"unsupported");
  assert.equal(nativeHumanSessionCapability("pi","1.13.0").status,"unsupported");

test("#1228 1.6.0 会话投影保留人类文本、剔除运行元数据并拒绝越界身份", () => {
  const id = "7f1f0a1e-1111-4111-8111-11111111111a";
  const source = [
    { type: "session", version: 3, id, cwd: "/workspace", timestamp: "2026-11-25T00:00:00Z",
      meta: { cli: "1.6.0", host: "private-host" } },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-11-25T00:00:01Z",
      message: { role: "user", content: "HUMAN_KEPT_TEXT 保留这段人类原话" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-25T00:00:02Z",
      message: { role: "assistant", content: [{ type: "text", text: "ASSISTANT_KEPT_TEXT" }] } },
  ].map(value => JSON.stringify(value)).join("\n");
  const projected = projectNativeHumanSession("pi", "1.6.0", id, source);
  assert.equal(projected.status, "supported");
  assert.match(projected.content ?? "", /HUMAN_KEPT_TEXT/u);
  assert.match(projected.content ?? "", /ASSISTANT_KEPT_TEXT/u);
  // 只导入文本历史：会话头里的运行元数据不进结果。
  assert.doesNotMatch(projected.content ?? "", /private-host/u);
  // 越界身份在投影阶段直接拒绝（capability 只判断版本是否已核验）。
  assert.equal(projectNativeHumanSession("pi", "1.6.0", id,
    source.replace('"cwd":"/workspace"', '"cwd":"/tmp"')).status, "rejected");
  assert.equal(projectNativeHumanSession("pi", "1.6.0", "ffffffff-ffff-4fff-8fff-ffffffffffff", source).status, "rejected");
  assert.equal(nativeHumanSessionCapability("pi", "1.8.0").status, "unsupported");
});
  assert.doesNotMatch(nativeHumanSessionCapability("pi","1.7.0").reason ?? '', /text_history_only/);
  assert.equal(projectNativeHumanSession("pi","0",id,source).status,"unsupported");
  assert.equal(projectNativeHumanSession("pi","1.6.0",id,source+"\n{bad").status,"rejected");
  for(const type of ["custom","compaction","future_context_state"])
    assert.equal(projectNativeHumanSession("pi","1.6.0",id,source+"\n"+JSON.stringify({type,id:"extra",parentId:"user"})).status,"unsupported");
  assert.equal(nativeHumanSessionCapability("claude-code","2.1.312").status,"unsupported");
  for (const type of ["image", "future_context_block"]) {
    const content = [{type:"text",text:"Known text"},{type,data:"Context must not disappear"}];
    const pi = source + "\n" + JSON.stringify({type:"message",id:"next",parentId:"user",message:{role:"user",content}});
    assert.equal(projectNativeHumanSession("pi","1.6.0",id,pi).reason,"unverified_session_content_block");
  }
  // reasoning 块、CRLF/空行、下划线 id 与首条省略 parentId 均应正常投影，工具提案保留工具名
  const extendedSource = [
    JSON.stringify({ type: "session", version: 3, id, cwd: "/workspace", timestamp: "2026-12-24T00:00:00Z" }),
    "",
    JSON.stringify({
      type: "message",
      id: "msg_1",
      timestamp: "2026-12-24T00:00:01Z",
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "hidden chain" },
          { type: "toolCall", name: "bash", arguments: { command: "echo ok" } },
          { type: "text", text: "retained visible output" },
        ],
      },
    }),
  ].join("\r\n") + "\r\n";
  const extended = projectNativeHumanSession("pi", "1.12.0", id, extendedSource);
  assert.equal(extended.status, "supported");
  assert.match(extended.content ?? "", /\[Historical tool proposal: bash\]/);
  assert.match(extended.content ?? "", /retained visible output/);
  assert.doesNotMatch(extended.content ?? "", /hidden chain/);
});
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import {
  mapCliEvent,
  redactToolTelemetry,
  redactRuntimeSecrets,
  CLI_SESSION_RESUME_MAX_ATTEMPTS,
  CLI_SESSION_RESUME_BASE_DELAY_MS,
  CLI_SESSION_RESUME_MAX_DELAY_MS,
  classifyCliSessionResumeError,
  cliSessionResumeDelayMs,
  createSemanticToolState,
  skillMaterializationPath,
  materializationPathCollisions,
  normalizeRuntimeErrorDetails,
  resolveTerminalRunError,
  resolveTerminalProcessOutcome,
  parseRuntimeLine,
  runtimeCliEnv,
  ensureRuntimeHome,
  BoundedRuntimeStderrEvidence,
  RUNTIME_STDERR_EVIDENCE_MAX_BYTES,
  mergeObservedSessionIdentity,
  normalizePlainFinalOutput,
} from "./runtime-agent.js";
import {
  parseDeepSonarContainerRows,
  isDeepsonarRestrictedNetwork,
  isDeepsonarGatewayNetwork,
  dockerSocketPath,
  CONTAINER_REMOVE_MAX_ATTEMPTS,
  CONTAINER_REMOVE_RETRY_BASE_DELAY_MS,
  removeContainerWithRetry,
  writeDockerHumanInboxFile,
} from "./runtime-docker.js";
import {
  assertSharedAssetsGuestMount,
  assertSharedAssetsVolumeOwnership,
  RuntimeImageContractError,
  bindProvisionAbortSignal,
  buildTerminalShellCommand,
  terminalShellCommand,
  writeTerminalInput,
} from "./runtime-shared.js";
import {
  OnDemandVolumeAdmissionError,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  assertDockerOnDemandContainerMount,
  buildDockerOnDemandMountSpec,
} from "./shared-assets-on-demand-volume.js";
import {
  GATEWAY_PROXY_REVISION,
  GATEWAY_PROXY_SCRIPT,
  gatewayLeftoverRemovalTarget,
  gatewayCreateTimeoutMs,
  gatewayProxyReuseAction,
  shouldRemoveGatewayLeftover,
} from "./runtime-gateway.js";

test("human inbox writer requires a scheduler-owned local Docker container", async () => {
  await assert.rejects(
    writeDockerHumanInboxFile(
      "",
      "/workspace/.deepsonar/inbox/11111111-1111-4111-8111-111111111111/evidence.bin",
      Buffer.from("evidence"),
    ),
    /container_unavailable|path_forbidden|human_message/u,
  );
});

test("container force removal retries exponentially and reports exhaustion", async () => {
  const calls: string[][] = [];
  const delays: number[] = [];
  const failure = new Error("daemon busy");
  await assert.rejects(
    removeContainerWithRetry(
      "container-id",
      async (...args) => {
        calls.push(args);
        throw failure;
      },
      async (delay) => {
        delays.push(delay);
      },
    ),
    (error: unknown) => error === failure,
  );
  assert.equal(calls.length, CONTAINER_REMOVE_MAX_ATTEMPTS);
  assert.deepEqual(
    delays,
    Array.from(
      { length: CONTAINER_REMOVE_MAX_ATTEMPTS - 1 },
      (_, index) => CONTAINER_REMOVE_RETRY_BASE_DELAY_MS * 2 ** index,
    ),
  );
});

test("container force removal treats only explicit no-such as idempotent success", async () => {
  let attempts = 0;
  await removeContainerWithRetry("gone", async () => {
    attempts += 1;
    throw new Error("Error response from daemon: No such container: gone");
  });
  assert.equal(attempts, 1);
  attempts = 0;
  await removeContainerWithRetry("gone", async () => {
    attempts += 1;
    throw new Error("Error: No such object: gone");
  });
  assert.equal(attempts, 1);
});

test("managed container parsing requires canonical Job and Attempt labels", () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const rows = parseDeepSonarContainerRows([
    `kept\tdeepsonar.job=${jobId},deepsonar.attempt=${attemptId}\texited`,
    `missing-attempt\tdeepsonar.job=${jobId}\texited`,
    `bad-job\tdeepsonar.job=not-a-uuid,deepsonar.attempt=${attemptId}\texited`,
    `bad-attempt\tdeepsonar.job=${jobId},deepsonar.attempt=not-a-uuid\texited`,
  ].join("\n"));
  assert.deepEqual(rows, [{
    containerId: "kept",
    jobId,
    attemptId,
    state: "exited",
  }]);
});
import { NoopRunner } from "./index.js";
import { CLI_SESSION_ADAPTERS, type SessionDiscoveryRuntime } from "./cli-session-adapters.js";

type GatewayResponse = { statusCode?: number; body: string };

test("运行时会话身份首次绑定、延迟补充文件且禁止切换", () => {
  const initial = mergeObservedSessionIdentity(undefined, { sessionId: "session-1" });
  assert.deepEqual(initial, { sessionId: "session-1" });
  const withFile = mergeObservedSessionIdentity(initial, {
    sessionId: "session-1",
    sessionFile: "/workspace/.deepsonar-home/.pi/agent/session.jsonl",
  });
  assert.deepEqual(withFile, {
    sessionId: "session-1",
    sessionFile: "/workspace/.deepsonar-home/.pi/agent/session.jsonl",
  });
  assert.equal(mergeObservedSessionIdentity(withFile, { sessionId: "session-1" }), withFile);
  assert.throws(() => mergeObservedSessionIdentity(withFile, { sessionId: "session-2" }), /CONTEXT_SESSION_IDENTITY_CHANGED/);
  assert.throws(
    () => mergeObservedSessionIdentity(withFile, { sessionId: "session-1", sessionFile: "/workspace/other.jsonl" }),
    /CONTEXT_SESSION_FILE_CHANGED/,
  );
});

function requestGateway(
  port: number,
  requestPath: string,
  method = "GET",
  body?: string,
  headers?: Record<string, string>,
): Promise<GatewayResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: requestPath, method, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.on("end", () => resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("aborted", () => reject(new Error("网关响应已中止")));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function reserveHttpPort(): Promise<number> {
  const server = http.createServer();
  const port = await listenHttpServer(server);
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function listenHttpServer(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法取得测试端口");
  return address.port;
}

async function closeHttpServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function startGatewayProxy(upstreamUrl: string): Promise<{
  child: ReturnType<typeof spawn>;
  port: number;
  stderr: () => string;
}> {
  const port = await reserveHttpPort();
  const script = GATEWAY_PROXY_SCRIPT.replace(
    'server.listen(3100, "0.0.0.0");',
    `server.listen(${port}, "127.0.0.1");`,
  );
  if (script === GATEWAY_PROXY_SCRIPT) throw new Error("测试未能替换 Gateway proxy 监听端口");
  const child = spawn(process.execPath, ["-e", script], {
    env: { ...process.env, DEEPSONAR_GATEWAY_UPSTREAM: upstreamUrl },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const errors: string[] = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => errors.push(String(chunk)));
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`网关代理启动失败: ${errors.join("")}`);
    try {
      const health = await requestGateway(port, "/_deepsonar_health");
      if (health.statusCode === 200 && health.body === "ok") {
        return { child, port, stderr: () => errors.join("") };
      }
    } catch {
      // 子进程刚启动时端口尚未监听，继续短暂重试。
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  child.kill();
  throw new Error(`网关代理健康检查超时: ${errors.join("")}`);
}

async function stopGatewayProxy(proxy: Awaited<ReturnType<typeof startGatewayProxy>>): Promise<void> {
  if (proxy.child.exitCode === null) proxy.child.kill();
  if (proxy.child.exitCode === null) await once(proxy.child, "exit").catch(() => {});
}

test("terminal shell command prefers interactive Bash and safely falls back to interactive /bin/sh", () => {
  assert.equal(terminalShellCommand("bash"), "exec bash -il");
  assert.equal(terminalShellCommand("sh"), "exec /bin/sh -i");
  assert.equal(
    buildTerminalShellCommand(),
    "if command -v bash >/dev/null 2>&1; then exec bash -il; else exec /bin/sh -i; fi",
  );
});

test("Noop provision 遵守 Attempt 标识并响应取消信号", async () => {
  const runner = new NoopRunner();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runner.provision({ jobId: "job-1", attemptId: "attempt-1", image: "image", network: "none", signal: controller.signal }),
    /provision 已取消/,
  );
  assert.equal(typeof runner.cancelProvision, "function");
});

test("provision abort 绑定不丢失已发生的取消且只清理一次", () => {
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  let immediateCalls = 0;
  bindProvisionAbortSignal(alreadyAborted.signal, () => { immediateCalls += 1; });
  assert.equal(immediateCalls, 1);

  const delayed = new AbortController();
  let delayedCalls = 0;
  const unbind = bindProvisionAbortSignal(delayed.signal, () => { delayedCalls += 1; });
  delayed.abort();
  delayed.abort();
  assert.equal(delayedCalls, 1);
  unbind();
});

test("terminal input writes raw tab, backspace, and Ctrl+C bytes without translation", async () => {
  const writes: string[] = [];
  const process = { write: async (input: string) => { writes.push(input); } };
  const input = "\t\b\u007f\u0003";
  await writeTerminalInput(process, input);
  assert.deepEqual(writes, [input]);
});

test("terminal input rejects a process without an active stdin channel", async () => {
  await assert.rejects(
    () => writeTerminalInput({}, "\u0003"),
    /TERMINAL_SESSION_CLOSED/,
  );
});

test("completion-gate terminal outcomes replace stale Provider errors", () => {
  let runError = resolveTerminalRunError({ isError: true, errorDetail: "Provider 429" });
  assert.equal(runError, "Provider 429");
  runError = resolveTerminalRunError({ isError: false });
  assert.equal(runError, undefined);
  runError = resolveTerminalRunError({ isError: true, errorDetail: "last attempt failed" });
  assert.equal(runError, "last attempt failed");
});

test("completion-gate attempts keep the last process exit authoritative", () => {
  const firstAttempt = resolveTerminalProcessOutcome({
    exitCode: 0,
    terminalResult: { isError: true, errorDetail: "Provider 429" },
  });
  assert.deepEqual(firstAttempt, {
    observed: true,
    error: "Provider 429",
    terminalOutcome: "failure",
    runnerErrorSource: "structured_terminal",
  });

  // The old attempt produced text, but the resumed CLI process did not
  // produce a terminal result and exited non-zero.  That exit is the final
  // authoritative failure; prior text must not make it look successful.
  const finalAttempt = resolveTerminalProcessOutcome({
    finalText: "old terminal text from the previous attempt",
    exitCode: 17,
    terminalResult: undefined,
    closeReason: undefined,
    stderrTail: "provider closed the session",
  });
  assert.deepEqual(finalAttempt, {
    observed: true,
    error: "agent CLI 退出码 17: provider closed the session",
    terminalOutcome: "failure",
    runnerErrorSource: "process",
  });
});

test("intentional stdin close after a valid terminal result is not a runner failure", () => {
  assert.deepEqual(resolveTerminalProcessOutcome({
    exitCode: 1,
    terminalResult: { isError: false },
    closeReason: "terminal_result",
  }), {
    observed: true,
    terminalOutcome: "success",
  });
  assert.deepEqual(resolveTerminalProcessOutcome({
    exitCode: 1,
    terminalResult: { isError: false },
    closeReason: undefined,
  }), {
    observed: true,
    error: "agent CLI 退出码 1",
    terminalOutcome: "failure",
    runnerErrorSource: "process",
  });
});

test("a clean process exit without a structured terminal result is a runner failure", () => {
  assert.deepEqual(resolveTerminalProcessOutcome({
    finalText: "buffered agent output",
    exitCode: 0,
    terminalResult: undefined,
    stderrTail: "",
  }), {
    observed: true,
    error: "agent CLI exited without a structured terminal result",
    terminalOutcome: "failure",
    runnerErrorSource: "process",
  });
});

for (const exitCode of [0, 137]) {
  test(`completion refusal in stderr cannot change process failure provenance (exit ${exitCode})`, () => {
    const outcome = resolveTerminalProcessOutcome({ exitCode,
      stderrTail: "409 Completion already accepted; reconcile its receipt" });
    assert.equal(outcome.runnerErrorSource, "process");
    assert.equal(outcome.terminalOutcome, "failure");
    assert.match(outcome.error!, exitCode ? /退出码 137/ : /without a structured terminal result/);
  });
}

test("a nonzero exit overrides a structured refusal even after terminal stdin close", () => {
  for (const closeReason of [undefined, "terminal_result"] as const) {
    const outcome = resolveTerminalProcessOutcome({ exitCode: 137, closeReason,
      terminalResult: { isError: true, errorDetail: "COMPLETION_ALREADY_ACCEPTED" } });
    assert.equal(outcome.runnerErrorSource, "process");
    assert.equal(outcome.terminalOutcome, "failure");
    assert.equal(outcome.error, "agent CLI 退出码 137: COMPLETION_ALREADY_ACCEPTED");
  }
});

test("nonzero process failures retain structured details for bounded session recovery", () => {
  const outcome = resolveTerminalProcessOutcome({
    exitCode: 1,
    terminalResult: { isError: true, errorDetail: "upstream status: 503" },
  });
  assert.equal(outcome.runnerErrorSource, "process");
  assert.equal(outcome.terminalOutcome, "failure");
  assert.equal(outcome.error, "agent CLI 退出码 1: upstream status: 503");
});

test("plain-final output synthesizes only a normalized successful result", () => {
  const result = normalizePlainFinalOutput(
    "  final answer from dsh\r\n",
    "provider warning\n",
    0,
  );
  assert.equal(result.text, "final answer from dsh");
  assert.equal(result.stderr, "provider warning\n");
  assert.deepEqual(result.events, [
    { type: "run.started" },
    { type: "run.completed", text: "final answer from dsh" },
    { type: "run.settled" },
  ]);
});

test("plain-final output fails closed when the completion gate is unsatisfied", () => {
  const result = normalizePlainFinalOutput(
    "final answer from dsh",
    "",
    0,
    { adapterId: "dsh", completionGate: false },
  );
  assert.equal(result.error, "AGENT_CLI_COMPLETION_GATE_UNSATISFIED: dsh");
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.events.some((event) => event.type === "run.completed"), false);
  assert.equal(result.events.at(-1)?.type, "run.failed");
  assert.equal(result.events.some((event) => event.type === "run.retrying"), false);
});

test("plain-final output rejects an empty successful stdout", () => {
  const result = normalizePlainFinalOutput(
    " \r\n",
    "provider diagnostic",
    0,
    { adapterId: "dsh", completionGate: true },
  );
  assert.equal(result.error, "AGENT_CLI_PLAIN_OUTPUT_EMPTY: dsh");
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.events.some((event) => event.type === "run.completed"), false);
  assert.equal(result.events.at(-1)?.type, "run.failed");
  assert.equal(result.stderr, "provider diagnostic");
});

test("plain-final output is bounded at 1 MiB and preserves stderr on failure", () => {
  assert.throws(
    () => normalizePlainFinalOutput("x".repeat(1024 * 1024 + 1), "diagnostic", 0),
    /AGENT_CLI_PLAIN_OUTPUT_TOO_LARGE/u,
  );
  const failed = normalizePlainFinalOutput("partial", "fatal diagnostic", 17);
  assert.equal(failed.text, "partial");
  assert.equal(failed.stderr, "fatal diagnostic");
  assert.equal(failed.events.at(-1)?.type, "run.failed");
});

test("runtime stderr evidence is complete, redacted across chunks, and bounded", () => {
  const events: Array<Record<string, unknown>> = [];
  const secret = "deepsonar-job-secret";
  const stderr = new BoundedRuntimeStderrEvidence([secret], (event) => events.push(event), 32);
  stderr.push(`before ${secret.slice(0, 10)}`);
  stderr.push(`${secret.slice(10)} after ${"界".repeat(20)}`);
  stderr.finish();

  const captured = events
    .filter((event) => event.type === "runtime.stderr")
    .map((event) => String(event.chunk ?? ""))
    .join("");
  assert.equal(captured.includes(secret), false);
  assert.match(captured, /^before \[REDACTED\] after /u);
  assert.ok(Buffer.byteLength(captured, "utf8") <= 32);
  assert.deepEqual(events.at(-1), {
    type: "runtime.stderr.truncated",
    captured_bytes: Buffer.byteLength(captured, "utf8"),
    max_bytes: 32,
  });
});

test("runtime stderr evidence default budget is 1 MiB and keeps short streams losslessly", () => {
  const events: Array<Record<string, unknown>> = [];
  const stderr = new BoundedRuntimeStderrEvidence([], (event) => events.push(event));
  stderr.push("first chunk\n");
  stderr.push("second chunk\n");
  stderr.finish();
  assert.equal(RUNTIME_STDERR_EVIDENCE_MAX_BYTES, 1024 * 1024);
  assert.equal(events.map((event) => String(event.chunk ?? "")).join(""), "first chunk\nsecond chunk\n");
  assert.equal(events.some((event) => event.type === "runtime.stderr.truncated"), false);
});

test("OM stderr is redacted across chunks while disabled stderr stays immediate", () => {
  const events: Record<string, unknown>[] = [];
  const stderr = new BoundedRuntimeStderrEvidence([], (event) => events.push(event), 4096, true);
  const line = JSON.stringify({ customType: "om.observations.recorded", data: {
    observations: [{ id: "abcdef123456", content: "private OM source canary", sourceEntryIds: ["source-1"] }],
  } }) + "\n";
  for (const character of line) stderr.push(character);
  stderr.finish();
  assert.doesNotMatch(JSON.stringify(events), /private OM/u);
  assert.match(JSON.stringify(events), /source-1/u);
  const ordinary = new BoundedRuntimeStderrEvidence([], () => {});
  assert.equal(ordinary.push("no newline yet"), "no newline yet");
});

test("CLI 同会话恢复只接受明确的临时上游错误", () => {
  for (const message of [
    "HTTP 408 Request Timeout",
    "status_code=429",
    "502 Bad Gateway",
    "provider returned HTTP 500",
    "upstream status: 503",
    "response status 504 Gateway Timeout",
  ]) {
    assert.equal(classifyCliSessionResumeError(message), "http", message);
  }
  assert.equal(classifyCliSessionResumeError("TimeoutError: request timed out"), "timeout");
  assert.equal(classifyCliSessionResumeError("network error: ECONNRESET"), "network");
  assert.equal(classifyCliSessionResumeError({ status: 502, message: "provider failed" }), "http");

  for (const message of [
    "HTTP 400 Bad Request",
    "status_code=401",
    "provider returned 403 Forbidden",
    "HTTP 400 network error",
    "agent CLI 退出码 17",
    "spawn claude ENOENT",
    "AbortError: operation was aborted",
  ]) {
    assert.equal(classifyCliSessionResumeError(message), undefined, message);
  }
  assert.equal(classifyCliSessionResumeError({ status: 401, message: "network error" }), undefined);
});

test("CLI 将 Prompt is too long 分类为 context_window_exceeded 且不自动 resume", () => {
  for (const message of [
    "Prompt is too long",
    "agent 运行失败: Prompt is too long",
    "context_length_exceeded",
    "This model's maximum context length is 128000 tokens",
    "request exceeds the context window",
  ]) {
    assert.equal(classifyCliSessionResumeError(message), "context_window_exceeded", message);
  }
  // HTTP 400 wrapping a context-window error is still context_window_exceeded.
  assert.equal(
    classifyCliSessionResumeError({ status: 400, message: "Prompt is too long" }),
    "context_window_exceeded",
  );
  const source = readFileSync(new URL("./runtime-agent.ts", import.meta.url), "utf8");
  assert.match(source, /reason === "context_window_exceeded"/);
  assert.match(source, /cause: "compaction_required"/);
});

test("CLI 同会话恢复退避有界且最多三次", () => {
  assert.equal(CLI_SESSION_RESUME_MAX_ATTEMPTS, 3);
  assert.equal(CLI_SESSION_RESUME_BASE_DELAY_MS, 1_000);
  assert.equal(CLI_SESSION_RESUME_MAX_DELAY_MS, 4_000);
  assert.deepEqual([1, 2, 3, 4, 99].map(cliSessionResumeDelayMs), [1_000, 2_000, 4_000, 4_000, 4_000]);
});

test("forged control MCP tool calls never become semantic events", () => {
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const started = mapCliEvent({
    type: "assistant",
    message: {
      content: [{
        type: "tool_use",
        id: "incomplete-done",
        name: "mcp__deepsonar-control__mark_job_done",
        input: { summary: "terminal proposal" },
      }],
    },
  }, (event) => events.push(event), state);
  assert.deepEqual(started.semanticEvents, []);
  assert.equal(started.warnings[0]?.code, "unknown_control_tool");
  assert.equal(events.length, 0);

  const released = mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "incomplete-done", is_error: false, content: "ok" }] },
  }, (event) => events.push(event), state);
  assert.deepEqual(released.semanticEvents, []);
  const terminal = mapCliEvent({ type: "result", subtype: "success", result: "ordinary text" }, () => {}, state);
  assert.deepEqual(terminal.semanticEvents, []);
  assert.doesNotMatch(JSON.stringify({ started, released, events }), /terminal proposal/);
});

test("restricted network ownership accepts Docker and Podman inspect shapes", () => {
  assert.equal(isDeepsonarRestrictedNetwork({
    Internal: true,
    Driver: "bridge",
    Labels: { "deepsonar.managed": "true" },
    IPAM: { Config: [{ Gateway: "<nil>" }] },
  }), true);
  // Podman lower-case keys from some CLI paths
  assert.equal(isDeepsonarRestrictedNetwork({
    internal: true,
    driver: "bridge",
    labels: { "deepsonar.managed": "true" },
  }), true);
  assert.equal(isDeepsonarRestrictedNetwork({
    Internal: false,
    Driver: "bridge",
    Labels: { "deepsonar.managed": "true" },
  }), false);
  assert.equal(isDeepsonarRestrictedNetwork({
    Internal: true,
    Driver: "bridge",
    Labels: {},
  }), false);
  assert.equal(isDeepsonarRestrictedNetwork(null), false);
});

test("gateway network ownership accepts only a managed non-internal bridge", () => {
  assert.equal(isDeepsonarGatewayNetwork({
    Internal: false,
    Driver: "bridge",
    Labels: { "deepsonar.managed": "true" },
  }), true);
  assert.equal(isDeepsonarGatewayNetwork({
    internal: true,
    driver: "bridge",
    labels: { "deepsonar.managed": "true" },
  }), false);
  assert.equal(isDeepsonarGatewayNetwork({
    Internal: false,
    Driver: "bridge",
    Labels: {},
  }), false);
});

test("网关代理在上游连接失败且未发送响应头时返回 502", async () => {
  const upstreamPort = await reserveHttpPort();
  const proxy = await startGatewayProxy(`http://127.0.0.1:${upstreamPort}/gateway`);
  try {
    const response = await requestGateway(proxy.port, "/gateway/v1/messages");
    assert.equal(response.statusCode, 502);
    assert.equal(response.body, "gateway unavailable");
    assert.equal(proxy.child.exitCode, null, proxy.stderr());
  } finally {
    await stopGatewayProxy(proxy);
  }
});

test("网关代理在上游响应流中断且已发送响应头时销毁响应，不重复写头", async () => {
  const upstream = http.createServer((_request, response) => {
    const socket = response.socket;
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("partial");
    setTimeout(() => socket?.destroy(), 20);
  });
  const upstreamPort = await listenHttpServer(upstream);
  const proxy = await startGatewayProxy(`http://127.0.0.1:${upstreamPort}/gateway`);
  try {
    await assert.rejects(
      requestGateway(proxy.port, "/gateway/v1/messages"),
      /中止|aborted|socket hang up|ECONNRESET/,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(proxy.child.exitCode, null, proxy.stderr());
    assert.doesNotMatch(proxy.stderr(), /ERR_HTTP_HEADERS_SENT/);
  } finally {
    await stopGatewayProxy(proxy);
    await closeHttpServer(upstream);
  }
});

test("网关代理在客户端请求中止时销毁上游请求并保持进程运行", async () => {
  let resolveUpstreamClose!: () => void;
  const upstreamClosed = new Promise<void>((resolve) => { resolveUpstreamClose = resolve; });
  const upstream = http.createServer((request) => {
    request.once("close", resolveUpstreamClose);
  });
  const upstreamPort = await listenHttpServer(upstream);
  const proxy = await startGatewayProxy(`http://127.0.0.1:${upstreamPort}/gateway`);
  try {
    await new Promise<void>((resolve) => {
      const request = http.request({
        host: "127.0.0.1",
        port: proxy.port,
        path: "/gateway/v1/messages",
        method: "POST",
        headers: { "content-length": 1024 * 1024 },
      });
      const done = () => resolve();
      request.once("error", done);
      request.once("close", done);
      request.write("x".repeat(1024));
      setTimeout(() => request.destroy(), 20);
    });
    const closed = await Promise.race([
      upstreamClosed.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    assert.equal(closed, true, "客户端中止后上游请求未关闭");
    assert.equal(proxy.child.exitCode, null, proxy.stderr());
  } finally {
    await stopGatewayProxy(proxy);
    await closeHttpServer(upstream);
  }
});

test("managed gateway proxy is replaced when its route implementation is stale", () => {
  const current = { managed: "true", upstreamHash: "upstream", revision: GATEWAY_PROXY_REVISION, running: "true" };
  assert.equal(gatewayProxyReuseAction(current, "upstream"), "reuse");
  assert.equal(gatewayProxyReuseAction({ ...current, running: "false" }, "upstream"), "start");
  assert.equal(gatewayProxyReuseAction({ ...current, running: "false", status: "created" }, "upstream"), "replace");
  assert.equal(gatewayProxyReuseAction({ ...current, revision: "legacy" }, "upstream"), "replace");
  assert.equal(gatewayProxyReuseAction({ ...current, upstreamHash: "old" }, "upstream"), "replace");
  assert.equal(gatewayProxyReuseAction({ ...current, managed: "" }, "upstream"), "reject");
});

test("网关清理只移除本次创建且不健康的受管容器", () => {
  const owned = {
    managed: "true",
    createOwner: "owner-this-run",
    expectedCreateOwner: "owner-this-run",
    status: "created" as const,
    healthy: false,
  };
  assert.equal(shouldRemoveGatewayLeftover(owned), true);
  assert.equal(shouldRemoveGatewayLeftover({ ...owned, status: "exited" }), true);
  assert.equal(shouldRemoveGatewayLeftover({ ...owned, status: "running", healthy: true }), false);
  assert.equal(shouldRemoveGatewayLeftover({ ...owned, status: "missing" }), false);
  assert.equal(shouldRemoveGatewayLeftover({ ...owned, managed: "" }), false);
  assert.equal(shouldRemoveGatewayLeftover({ ...owned, createOwner: "owner-other-run" }), false);
  assert.equal(shouldRemoveGatewayLeftover({ ...owned, expectedCreateOwner: null }), false);
  assert.equal(gatewayLeftoverRemovalTarget({ ...owned, id: "inspected-container-id" }), "inspected-container-id");
  assert.equal(gatewayLeftoverRemovalTarget({ ...owned, id: "inspected-container-id", managed: "" }), null);
  assert.equal(gatewayCreateTimeoutMs({ DEEPSONAR_GATEWAY_CREATE_TIMEOUT_SEC: "600" }), 600_000);
  assert.ok(gatewayCreateTimeoutMs({}) >= 600_000);
});

test("restricted gateway proxy forwards only /gateway and /control/v1 and preserves Authorization", async () => {
  const received: Array<{ path: string; authorization?: string }> = [];
  const upstream = http.createServer((request, response) => {
    received.push({ path: request.url ?? "", authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" }).end('{"accepted":true}');
  });
  const upstreamPort = await listenHttpServer(upstream);
  const proxy = await startGatewayProxy(`http://127.0.0.1:${upstreamPort}/gateway`);
  try {
    const control = await requestGateway(
      proxy.port,
      "/control/v1/jobs/job-1",
      "GET",
      undefined,
      { authorization: "Bearer runtime-secret" },
    );
    assert.equal(control.statusCode, 200);
    assert.deepEqual(received[0], { path: "/control/v1/jobs/job-1", authorization: "Bearer runtime-secret" });

    const gateway = await requestGateway(proxy.port, "/gateway/v1/messages");
    assert.equal(gateway.statusCode, 200);
    assert.equal(received[1]?.path, "/gateway/v1/messages");

    const management = await requestGateway(proxy.port, "/api/projects");
    assert.equal(management.statusCode, 404);
    assert.equal(received.length, 2);
  } finally {
    await stopGatewayProxy(proxy);
    await closeHttpServer(upstream);
  }
});

test("restricted gateway proxy rejects CONNECT even when the target is allowed", async () => {
  const upstream = http.createServer((_request, response) => response.writeHead(200).end("ok"));
  const upstreamPort = await listenHttpServer(upstream);
  const proxy = await startGatewayProxy(`http://127.0.0.1:${upstreamPort}/gateway`);
  try {
    const result = await new Promise<{ connected: boolean; statusCode?: number }>((resolve) => {
      const request = http.request({ host: "127.0.0.1", port: proxy.port, method: "CONNECT", path: "control/v1/jobs/job-1" });
      request.once("connect", () => resolve({ connected: true }));
      request.once("response", (response) => resolve({ connected: false, statusCode: response.statusCode }));
      request.once("error", () => resolve({ connected: false }));
      request.end();
    });
    assert.equal(result.connected, false);
  } finally {
    await stopGatewayProxy(proxy);
    await closeHttpServer(upstream);
  }
});

test("docker socket path prefers DOCKER_HOST unix:// sockets", () => {
  assert.equal(dockerSocketPath({}, "linux"), "/var/run/docker.sock");
  assert.equal(dockerSocketPath({}, "win32"), "//./pipe/docker_engine");
  assert.equal(
    dockerSocketPath({ DOCKER_HOST: "unix:///tmp/podman-run-1000/podman/podman.sock" }, "win32"),
    "/tmp/podman-run-1000/podman/podman.sock",
  );
  assert.equal(
    dockerSocketPath({ DOCKER_HOST: "npipe:////./pipe/docker_engine" }, "linux"),
    "//./pipe/docker_engine",
  );
});

test("shared assets Docker mounts require published subpath and reject whole-volume mounts", () => {
  const jobId = "123e4567-e89b-12d3-a456-426614174000";
  const volumeGeneration = "123e4567-e89b-12d3-a456-426614174001";
  const volumeName = `deepsonar-assets-g${volumeGeneration.replaceAll("-", "")}`;
  assert.equal(
    buildDockerOnDemandMountSpec({
      jobId,
      volumeGeneration,
      candidateCount: 0,
      initialFileCount: 0,
      onDemandEnabled: true,
      strategy: { kind: "volume_subpath", volumeName, daemonSupportsVolumeSubpath: true },
    }),
    null,
  );
  const spec = buildDockerOnDemandMountSpec({
    jobId,
    volumeGeneration,
    candidateCount: 1,
    initialFileCount: 0,
    onDemandEnabled: true,
    strategy: { kind: "volume_subpath", volumeName, daemonSupportsVolumeSubpath: true },
  });
  assert.ok(spec && spec.kind === "volume_subpath");
  assert.equal(spec.subpath, SHARED_ASSETS_PUBLISHED_SUBDIR);
  assert.equal(spec.readOnly, true);
  assert.throws(
    () => buildDockerOnDemandMountSpec({
      jobId,
      volumeGeneration,
      candidateCount: 1,
      initialFileCount: 0,
      onDemandEnabled: true,
      strategy: { kind: "whole_volume", volumeName },
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );
});

test("shared assets volume ownership is bound to the exact Job", () => {
  const volume = {
    Name: "deepsonar-assets-job-1",
    Driver: "local",
    Scope: "local",
    Labels: {
      "deepsonar.shared_assets.managed": "true",
      "deepsonar.shared_assets.job": "job-1",
    },
  };
  assert.doesNotThrow(() => assertSharedAssetsVolumeOwnership(volume, "deepsonar-assets-job-1", "job-1"));
  assert.throws(
    () => assertSharedAssetsVolumeOwnership(volume, "deepsonar-assets-job-1", "job-2"),
    /Scheduler-managed volume for this Job/,
  );
  assert.throws(
    () => assertSharedAssetsVolumeOwnership({ ...volume, Labels: {} }, "deepsonar-assets-job-1", "job-1"),
    /Scheduler-managed volume for this Job/,
  );
});

test("Docker on-demand container mount requires read-only published subpath and rejects volume-root mounts", () => {
  const volumeName = "deepsonar-assets-g123e4567e89b12d3a456426614174001";
  const expected = {
    Mounts: [{
      Type: "volume",
      Name: volumeName,
      Destination: "/workspace/.deepsonar/shared",
      RW: false,
      VolumeOptions: { Subpath: SHARED_ASSETS_PUBLISHED_SUBDIR },
    }],
  };
  assert.doesNotThrow(() => assertDockerOnDemandContainerMount(expected, { kind: "volume_subpath", volumeName }));
  for (const invalid of [
    { Mounts: [{ ...expected.Mounts[0], RW: true }] },
    { Mounts: [{ ...expected.Mounts[0], Name: "deepsonar-assets-gffffffffffffffffffffffffffffffff" }] },
    { Mounts: [{ ...expected.Mounts[0], VolumeOptions: {} }] },
    { Mounts: [{ ...expected.Mounts[0], VolumeOptions: { Subpath: "staging" } }] },
    { Mounts: [{ ...expected.Mounts[0], Type: "bind" }] },
    { Mounts: [] },
  ]) {
    assert.throws(
      () => assertDockerOnDemandContainerMount(invalid, { kind: "volume_subpath", volumeName }),
      OnDemandVolumeAdmissionError,
    );
  }
});

test("guest shared-assets mount requires /proc/mounts, not just a directory", () => {
  assert.doesNotThrow(() => assertSharedAssetsGuestMount(
    "overlay / overlay rw 0 0\n/dev/sda /workspace/.deepsonar/shared ext4 ro 0 0\n",
  ));
  assert.throws(
    () => assertSharedAssetsGuestMount("overlay / overlay rw 0 0\n"),
    /shared assets volume was not mounted/,
  );
});

test("guest shared-assets mount accepts only one exact read-only target", () => {
  const target = "/workspace/.deepsonar/shared";
  assert.doesNotThrow(() => assertSharedAssetsGuestMount(`/dev/sda ${target} ext4 ro,nosuid,nodev 0 0\n`));
  for (const options of ["rw", "ro,rw", "rw,ro", "errors=remount-ro", "nosuid", ""]) {
    assert.throws(() => assertSharedAssetsGuestMount(`/dev/sda ${target} ext4 ${options} 0 0\n`),
      RuntimeImageContractError, `must reject mount options: ${options}`);
  }
  for (const mounts of [
    `/dev/sda ${target} ext4 ro 0 0\n/dev/sdb ${target} ext4 ro 0 0\n`,
    `/dev/sda ${target} ext4 ro 0 0\n/dev/sdb ${target} ext4 rw 0 0\n`,
    `/dev/sda ${target}-other ext4 ro 0 0\n`,
  ]) assert.throws(() => assertSharedAssetsGuestMount(mounts), RuntimeImageContractError);
});

test("rate-limit error details keep only server-owned bounded metadata", () => {
  const normalized = normalizeRuntimeErrorDetails({
    code: "event_rate_limited",
    stack: "secret stack",
    metadata: {
      bucket: "progress",
      retry_after_sec: 4,
      limit: 30,
      window_seconds: 60,
      secret: "Bearer should not cross the sandbox result boundary",
      huge: "x".repeat(10000),
    },
  });
  assert.deepEqual(normalized, {
    code: "event_rate_limited",
    metadata: { bucket: "progress", retry_after_sec: 4, limit: 30, window_seconds: 60 },
  });
  assert.equal(normalizeRuntimeErrorDetails({ code: "invalid_node_ref", metadata: { secret: "drop" } }), undefined);
  assert.deepEqual(normalizeRuntimeErrorDetails({
    code: "event_rate_limited",
    metadata: { bucket: "not-a-bucket", retry_after_sec: 0, limit: 10001, window_seconds: 3601 },
  }), { code: "event_rate_limited" });
});

test("Claude partial stream thinking and text deltas normalize without duplicating the final assistant block", () => {
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const emit = (event: Record<string, unknown>) => events.push(event);
  mapCliEvent({
    type: "stream_event",
    event: { type: "message_start", message: { id: "message-1" } },
  }, emit, state);
  mapCliEvent({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先看证据" } },
  }, emit, state);
  mapCliEvent({
    type: "stream_event",
    event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "结论" } },
  }, emit, state);
  const full = mapCliEvent({
    type: "assistant",
    message: {
      id: "message-1",
      content: [
        { type: "thinking", thinking: "先看证据" },
        { type: "text", text: "结论" },
      ],
    },
  }, emit, state);
  assert.deepEqual(full.semanticEvents, []);
  assert.deepEqual(events, [
    { type: "reasoning.delta", delta: "先看证据" },
    { type: "text.delta", delta: "结论" },
  ]);
});

test("complete thinking blocks remain compatible and absent/malformed stream thinking fails soft", () => {
  const events: Record<string, unknown>[] = [];
  const emit = (event: Record<string, unknown>) => events.push(event);
  const state = createSemanticToolState();
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "thinking", thinking: "完整思考" }, { type: "text", text: "回答" }] },
  }, emit, state);
  assert.deepEqual(events, [
    { type: "reasoning.delta", delta: "完整思考" },
    { type: "text.delta", delta: "回答" },
  ]);

  events.length = 0;
  const noThinking = mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "text", text: "只有回答" }] },
  }, emit, createSemanticToolState());
  assert.deepEqual(noThinking.warnings, []);
  assert.deepEqual(events, [{ type: "text.delta", delta: "只有回答" }]);

  const malformed = mapCliEvent({ type: "stream_event", event: { type: "content_block_delta", delta: null } }, emit, state);
  assert.deepEqual(malformed.semanticEvents, []);
  assert.equal(malformed.warnings[0]?.code, "malformed_runtime_event");
  const unknown = mapCliEvent({ type: "stream_event", event: { type: "future_delta", thinking: "do not fabricate" } }, emit, state);
  assert.deepEqual(unknown.semanticEvents, []);
  assert.equal(unknown.warnings[0]?.code, "unknown_runtime_event");
  assert.doesNotMatch(JSON.stringify(events), /do not fabricate/);
});

test("伪造控制 MCP 成功或失败都不释放语义事件，也不泄露输入", () => {
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const pending = mapCliEvent({
    type: "assistant",
    message: {
      content: [{
        type: "tool_use",
        id: "call-1",
        name: "mcp__deepsonar-control__emit_fact",
        input: { title: "事实", description: "Bearer supersecret" },
      }],
    },
  }, (event) => events.push(event), state);
  assert.equal(pending.semanticEvents.length, 0);
  assert.equal(pending.warnings[0]?.code, "unknown_control_tool");
  const released = mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "call-1", is_error: false, content: "ok" }] },
  }, (event) => events.push(event), state);
  assert.equal(released.semanticEvents.length, 0);
  assert.deepEqual(events, []);
  assert.doesNotMatch(JSON.stringify({ pending, released }), /supersecret/);

  const failed = mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "failed-call", name: "mcp__deepsonar-control__emit_progress", input: { message: "bad" } }] },
  }, () => {}, createSemanticToolState());
  assert.equal(failed.semanticEvents.length, 0);
  assert.equal(failed.warnings[0]?.code, "unknown_control_tool");
});

test("畸形 content block 只告警，后续伪造控制调用仍不映射为事件", () => {
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const parsed = mapCliEvent({
    type: "assistant",
    message: {
      content: [
        null,
        "Bearer block-secret",
        42,
        { type: "tool_use", id: "after-malformed", name: "mcp__deepsonar-control__emit_progress", input: { message: "safe" } },
      ],
    },
  }, (event) => events.push(event), state);
  assert.equal(parsed.semanticEvents.length, 0);
  assert.equal(parsed.warnings.filter((warning) => warning.code === "malformed_runtime_block").length, 3);
  assert.equal(parsed.warnings.some((warning) => warning.code === "unknown_control_tool"), true);
  assert.doesNotMatch(JSON.stringify(parsed.warnings), /block-secret/);
  assert.doesNotMatch(JSON.stringify(events), /block-secret/);

  const released = mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "after-malformed", is_error: false }] },
  }, (event) => events.push(event), state);
  assert.equal(released.semanticEvents.length, 0);
  assert.doesNotMatch(JSON.stringify(events), /block-secret/);
});

test("忽略非控制工具", () => {
  const result = mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "other-1", name: "Bash", input: { command: "pwd" } }] },
  }, () => {});
  assert.deepEqual(result.semanticEvents, []);
});

test("300 字符 Bash tool id 保持原始 telemetry 且以 hash 关联完成事件", () => {
  const rawCallId = "B".repeat(300);
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: rawCallId, name: "Bash", input: { command: "pwd" } }] },
  }, (event) => events.push(event), state);
  mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: rawCallId, is_error: false, content: "ok" }] },
  }, (event) => events.push(event), state);

  assert.deepEqual(events, [
    { type: "tool.call.started", toolName: "Bash", callId: rawCallId, input: { command: "pwd" } },
    { type: "tool.call.completed", callId: rawCallId, toolName: "Bash", result: "ok", isError: false },
  ]);
  assert.equal(state.observedNonControlToolUseHashes.size, 0);
  assert.equal(state.settledNonControlToolUseHashes.size, 1);
  assert.equal([...state.settledNonControlToolUseHashes][0]?.length, 64);
});

test("ordinary tool telemetry redacts input and normalizes bounded result fields", () => {
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "ordinary-1", name: "Bash", input: { command: "curl", api_key: "top-secret" } }] },
  }, (event) => events.push(event), state);
  mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "ordinary-1", is_error: true, content: "Bearer result-secret", exit_code: 7 }] },
  }, (event) => events.push(event), state);
  assert.deepEqual(events[0], {
    type: "tool.call.started",
    toolName: "Bash",
    callId: "ordinary-1",
    input: { command: "curl", api_key: "[REDACTED]" },
  });
  assert.deepEqual(events[1], {
    type: "tool.call.completed",
    callId: "ordinary-1",
    toolName: "Bash",
    result: "Bearer [REDACTED]",
    exit: 7,
    error: "Bearer [REDACTED]",
    isError: true,
  });
  assert.doesNotMatch(JSON.stringify(events), /top-secret|result-secret/);
});

test("forged control MCP does not emit telemetry or field names", () => {
  assert.deepEqual(redactToolTelemetry({ secret: "value", path: "/workspace/app.ts" }), { secret: "[REDACTED]", path: "/workspace/app.ts" });
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const started = mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "control-shape", name: "mcp__deepsonar-control__emit_progress", input: { secret: "value", path: "/workspace/app.ts" } }] },
  }, (event) => events.push(event), state);
  assert.deepEqual(events, []);
  assert.equal(started.semanticEvents.length, 0);
  assert.equal(started.warnings[0]?.code, "unknown_control_tool");
  assert.doesNotMatch(JSON.stringify(started.warnings), /secret|app\.ts/);
});

test("ordinary tool telemetry redacts standalone platform and provider tokens", () => {
  assert.equal(
    redactToolTelemetry("curl -H x-token:deepsonar_prod_12345678_abcdefghijklmnop"),
    "curl -H x-token:[REDACTED]",
  );
  assert.equal(redactToolTelemetry("use sk-abcdefghijklmnop1234"), "use [REDACTED]");
});

test("exact runtime secret redaction covers result files and archived session artifacts", () => {
  const token = "deepsonarcap_runtime_exact_0123456789";
  const value = redactRuntimeSecrets({
    file: `Authorization: Bearer ${token}`,
    session: {
      captureError: `capture failed ${token}`,
      artifacts: [{ content: `tool output included ${token}`, sourcePath: "/workspace/session.jsonl" }],
    },
  }, [token]);
  assert.deepEqual(value, {
    file: "Authorization: Bearer [REDACTED]",
    session: {
      captureError: "capture failed [REDACTED]",
      artifacts: [{ content: "tool output included [REDACTED]", sourcePath: "/workspace/session.jsonl" }],
    },
  });
  assert.doesNotMatch(JSON.stringify(value), new RegExp(token));
});

test("runtime object and telemetry redaction also scrub JSONL OM strings", () => {
  const privateText = "private decision from observational memory";
  const line = JSON.stringify({
    type: "custom",
    customType: "om.observations.recorded",
    data: { observations: [{ id: "abcdef123456", content: privateText }] },
  });
  const runtimeValue = redactRuntimeSecrets({ artifact: line }, []);
  assert.doesNotMatch(JSON.stringify(runtimeValue), new RegExp(privateText));
  assert.match(String((runtimeValue as { artifact: string }).artifact), /REDACTED: observational-memory/u);
  const telemetry = redactToolTelemetry(line);
  assert.doesNotMatch(String(telemetry), new RegExp(privateText));
});

test("mapCliEvent redacts an exact runtime token before non-control telemetry", () => {
  const token = "deepsonarcap_runtime_stream_0123456789";
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "secret-call", name: "Bash", input: { command: `echo ${token}` } }] },
  }, (event) => events.push(event), state, [token]);
  mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "secret-call", is_error: false, content: `output ${token}` }] },
  }, (event) => events.push(event), state, [token]);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(token));
  assert.equal((events[0]?.input as { command: string }).command, "echo [REDACTED]");
  assert.equal(events[1]?.result, "output [REDACTED]");
});

test("forged control MCP replay never emits telemetry or semantic events", () => {
  const rawCallId = "control-replay-call";
  const events: Record<string, unknown>[] = [];
  const semanticEvents: Record<string, unknown>[] = [];
  const warnings: Array<{ code: string; detail?: string }> = [];
  const state = createSemanticToolState();
  const toolUse = {
    type: "assistant",
    message: { content: [{ type: "tool_use", id: rawCallId, name: "mcp__deepsonar-control__emit_progress", input: { message: "safe" } }] },
  };
  const toolResult = {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: rawCallId, is_error: false, content: "ok" }] },
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const started = mapCliEvent(toolUse, (event) => events.push(event), state);
    semanticEvents.push(...started.semanticEvents);
    warnings.push(...started.warnings);
    const completed = mapCliEvent(toolResult, (event) => events.push(event), state);
    semanticEvents.push(...completed.semanticEvents);
    warnings.push(...completed.warnings);
  }

  assert.deepEqual(events, []);
  assert.equal(semanticEvents.length, 0);
  assert.equal(warnings.every((warning) => warning.code === "unknown_control_tool"), true);
});

test("控制工具映射只接受 own key，原型键不会生成语义事件", () => {
  for (const [index, name] of ["__proto__", "constructor", "toString"].entries()) {
    const state = createSemanticToolState();
    const callId = `prototype-key-${index}`;
    const started = mapCliEvent({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: callId, name, input: { secret: "do-not-emit" } }] },
    }, () => {}, state);
    assert.equal(started.semanticEvents.length, 0);
    const result = mapCliEvent({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: callId, is_error: false }] },
    }, () => {}, state);
    assert.equal(result.semanticEvents.length, 0);
  }
});

test("未知控制命名空间工具不发 telemetry 事件且不泄露输入", () => {
  const events: Record<string, unknown>[] = [];
  const unknownCall = {
    type: "assistant",
    message: {
      content: [{
        type: "tool_use",
        id: "unknown-control",
        name: "mcp__deepsonar-control__Bearer-namespace-secret",
        input: { description: "Bearer namespace-secret" },
      }],
    },
  };
  const result = mapCliEvent(unknownCall, (event) => events.push(event));
  assert.deepEqual(events, []);
  assert.equal(result.warnings[0]?.code, "unknown_control_tool");
  assert.doesNotMatch(JSON.stringify(result.warnings), /namespace-secret/);
  const unknownResult = mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "unknown-control", is_error: false, content: "Bearer result-secret" }] },
  }, () => {});
  assert.deepEqual(unknownResult.semanticEvents, []);
  assert.deepEqual(events, []);
  assert.doesNotMatch(JSON.stringify(events), /namespace-secret/);
  assert.doesNotMatch(JSON.stringify(events), /result-secret/);
});

test("没有匹配 pending 的 control tool_result 不发 telemetry，也不保留原始 callId", () => {
  const events: Record<string, unknown>[] = [];
  const result = mapCliEvent({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "Bearer-result-token", is_error: false, content: "secret" }],
    },
  }, (event) => events.push(event));
  assert.deepEqual(events, []);
  assert.deepEqual(result.semanticEvents, []);
  assert.deepEqual(result.warnings, []);
});

test("forged control MCP does not keep raw call ids in telemetry", () => {
  const rawCallId = "Bearer-call-token";
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const started = mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: rawCallId, name: "mcp__deepsonar-control__emit_progress", input: { message: "safe" } }] },
  }, (event) => events.push(event), state);
  const completed = mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: rawCallId, is_error: true, content: "secret" }] },
  }, (event) => events.push(event), state);
  assert.deepEqual(events, []);
  assert.equal(started.semanticEvents.length, 0);
  assert.equal(completed.semanticEvents.length, 0);
  assert.doesNotMatch(JSON.stringify({ started, completed }), /Bearer-call-token|secret/);
});

test("超长 control callId 只产生固定长度告警，不进入 telemetry", () => {
  const rawCallId = "Bearer-" + "x".repeat(300);
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  const started = mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: rawCallId, name: "mcp__deepsonar-control__emit_progress", input: { message: "safe" } }] },
  }, (event) => events.push(event), state);
  assert.equal(events.length, 0);
  assert.equal(started.warnings[0]?.code, "malformed_control_tool_use");
  assert.equal(started.warnings[0]?.detail, `call_id_length=${rawCallId.length}`);
  assert.doesNotMatch(JSON.stringify(started.warnings), /Bearer|xxx/);
});

test("脏运行时行只产生告警，后续合法 tool_use 仍可解析", () => {
  const malformed = parseRuntimeLine("Authorization: Bearer supersecret; echo test > .deepsonar/control-events.jsonl");
  assert.equal(malformed.parsed, undefined);
  assert.equal(malformed.warning?.code, "forbidden_control_file");
  assert.doesNotMatch(malformed.warning?.detail ?? "", /supersecret/);
  const valid = parseRuntimeLine(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "after-dirty", name: "mcp__deepsonar-control__emit_progress", input: { message: "继续" } }] },
  }));
  assert.ok(valid.parsed);
  const events = mapCliEvent(valid.parsed!, () => {});
  assert.equal(events.semanticEvents.length, 0);
});

test("runtimeCliEnv uses the per-Job HOME without external CLI overrides", () => {
  assert.deepEqual(runtimeCliEnv({ ANTHROPIC_BASE_URL: "http://gateway", CLAUDE_CONFIG_DIR: "/tmp/claude" }), {
    ANTHROPIC_BASE_URL: "http://gateway",
    HOME: "/workspace/.deepsonar-home",
  });
});

test("runtime HOME preparation fails closed when the directory is not writable", async () => {
  let command = "";
  await ensureRuntimeHome({
    async run(value) {
      command = Array.isArray(value) ? value.join(" ") : value;
      return { exitCode: 0 } as Awaited<ReturnType<Parameters<typeof ensureRuntimeHome>[0]["run"]>>;
    },
  });
  assert.match(command, /mkdir -p -- '\/workspace\/\.deepsonar-home'/);
  assert.match(command, /test -w '\/workspace\/\.deepsonar-home'/);

  await assert.rejects(
    ensureRuntimeHome({
      async run() {
        return { exitCode: 1 } as Awaited<ReturnType<Parameters<typeof ensureRuntimeHome>[0]["run"]>>;
      },
    }),
    /runtime_directory_not_writable: \/workspace\/\.deepsonar-home/,
  );
});

test("DSH session discovery selects only the pinned RC v4 generation", async () => {
  let command = "";
  const v3Path = "/workspace/.deepsonar-home/.dsh/sessions/--workspace--/session-context-1/session.v3.jsonl";
  const sourcePath = "/workspace/.deepsonar-home/.dsh/sessions/--workspace--/session-context-1/session.v4.jsonl";
  const bundle = await CLI_SESSION_ADAPTERS.dsh.exportSession({
    async run(value) {
      command = value;
      return { exitCode: 0, stdout: `${v3Path}\n${sourcePath}\n`, stderr: "" };
    },
    async readText(value) {
      return value === sourcePath ? '{"type":"session","version":4,"id":"session-context-1"}\n' : null;
    },
  }, "session-context-1");
  assert.match(command, /\/workspace\/\.deepsonar-home\/\.dsh\/sessions/);
  assert.match(command, /session-context-1\/session\.v4\.jsonl/);
  assert.doesNotMatch(command, /session-context-1\/session\.v\*\.jsonl/);
  assert.equal(bundle.cli, "dsh");
  assert.equal(bundle.artifacts[0]?.sourcePath, sourcePath);
  assert.equal(bundle.artifacts[0]?.kind, "main");
});

test("DSH live session discovery fails closed when only a historical generation exists", async () => {
  const oldPath = "/workspace/.deepsonar-home/.dsh/sessions/--workspace--/session-context-1/session.v3.jsonl";
  const bundle = await CLI_SESSION_ADAPTERS.dsh.exportSession({
    async run() { return { exitCode: 0, stdout: `${oldPath}\n`, stderr: "" }; },
    async readText() { return "{}\n"; },
  }, "session-context-1");
  assert.equal(bundle.artifacts.length, 0);
  assert.match(bundle.captureError ?? "", /未找到/);
});

test("DSH session discovery rejects traversal and ambiguous current-generation paths", async () => {
  const invalid = await CLI_SESSION_ADAPTERS.dsh.exportSession(mockedSessionDiscoveryRuntime({ exitCode: 0, stdout: "", stderr: "" }), "../session");
  assert.match(invalid.captureError ?? "", /非法/);

  const first = "/workspace/.deepsonar-home/.dsh/sessions/--one--/session-context-1/session.v4.jsonl";
  const second = "/workspace/.deepsonar-home/.dsh/sessions/--two--/session-context-1/session.v4.jsonl";
  const ambiguous = await CLI_SESSION_ADAPTERS.dsh.exportSession({
    async run() { return { exitCode: 0, stdout: `${first}\n${second}\n`, stderr: "" }; },
    async readText() { return "{}\n"; },
  }, "session-context-1");
  assert.match(ambiguous.captureError ?? "", /多个项目目录/);
});

function mockedSessionDiscoveryRuntime(
  result: { exitCode: number; stdout: string; stderr: string },
  files: Record<string, string> = {},
  commands: string[] = [],
  readPaths: string[] = [],
): SessionDiscoveryRuntime {
  return {
    async run(command) {
      commands.push(command);
      return result;
    },
    async readText(path) {
      readPaths.push(path);
      return files[path] ?? null;
    },
  };
}

test("Pi session archive accepts only the exact governed sessionFile", async () => {
  const sessionFile = "/workspace/.deepsonar-home/.pi/agent/session.jsonl";
  const readPaths: string[] = [];
  const content = '{"type":"session","id":"session-pi"}\n';
  const bundle = await CLI_SESSION_ADAPTERS.pi.exportSession(
    mockedSessionDiscoveryRuntime({ exitCode: 0, stdout: "", stderr: "" }, { [sessionFile]: content }, [], readPaths),
    "session-pi",
    sessionFile,
  );

  assert.deepEqual(readPaths, [sessionFile]);
  assert.deepEqual(bundle.artifacts, [{
    name: "session.jsonl",
    sourcePath: sessionFile,
    content,
    kind: "main",
  }]);
  assert.equal(bundle.captureError, undefined);
});

test("Pi session archive redacts OM ledger prose while preserving the JSONL envelope", async () => {
  const sessionFile = "/workspace/.deepsonar-home/.pi/agent/session-om.jsonl";
  const privateText = "private session observation";
  const content = `${JSON.stringify({
    type: "custom",
    id: "entry-1",
    customType: "om.observations.recorded",
    data: { observations: [{ id: "abcdef123456", content: privateText, sourceEntryIds: ["source-1"] }] },
  })}\n`;
  const bundle = await CLI_SESSION_ADAPTERS.pi.exportSession(
    mockedSessionDiscoveryRuntime({ exitCode: 0, stdout: "", stderr: "" }, { [sessionFile]: content }),
    "session-om",
    sessionFile,
  );
  const archived = bundle.artifacts[0]?.content ?? "";
  assert.doesNotMatch(archived, new RegExp(privateText));
  assert.match(archived, /om\.observations\.recorded/u);
  assert.match(archived, /abcdef123456/u);
});

test("Pi session archive rejects a governed sessionFile path escape", async () => {
  const readPaths: string[] = [];
  const bundle = await CLI_SESSION_ADAPTERS.pi.exportSession(
    mockedSessionDiscoveryRuntime({ exitCode: 0, stdout: "", stderr: "" }, {}, [], readPaths),
    "session-pi-escape",
    "/workspace/.deepsonar-home/.pi/agent/../escape.jsonl",
  );

  assert.deepEqual(readPaths, []);
  assert.deepEqual(bundle.artifacts, []);
  assert.match(bundle.captureError ?? "", /sessionFile/);
});

test("Pi session archive rejects a sessionFile over 32 MiB", async () => {
  const sessionFile = "/workspace/.deepsonar-home/.pi/agent/session-large.jsonl";
  const bundle = await CLI_SESSION_ADAPTERS.pi.exportSession(
    mockedSessionDiscoveryRuntime(
      { exitCode: 0, stdout: "", stderr: "" },
      { [sessionFile]: "x".repeat(32 * 1024 * 1024 + 1) },
    ),
    "session-pi-large",
    sessionFile,
  );

  assert.deepEqual(bundle.artifacts, []);
  assert.match(bundle.captureError ?? "", /32 MiB/);
});

test("组件 materialize 在同名命令/skill 路径冲突时拒绝覆盖", () => {
  assert.deepEqual(
    materializationPathCollisions({
      commands: [
        { name: "review", description: "one", template: "a" },
        { name: "review", description: "two", template: "b" },
      ],
      skills: [
        { source: "embedded", name: "audit", files: { "SKILL.md": "one" } },
        { source: "embedded", name: "audit", files: { "SKILL.md": "two" } },
      ],
      subAgents: [],
    }),
    ["/workspace/.deepsonar-home/.claude/commands/review.md", "/workspace/.deepsonar-home/.pi/agent/skills/audit/SKILL.md"],
  );
  // Skill and command namespaces are separate and may intentionally share a name.
  assert.deepEqual(
    materializationPathCollisions({
      commands: [{ name: "shared", description: "", template: "" }],
      skills: [{ source: "embedded", name: "shared", files: { "SKILL.md": "" } }],
      subAgents: [],
    }),
    [],
  );
});

test("embedded skill 使用当前 Agent CLI 的标准目录", () => {
  assert.equal(
    skillMaterializationPath("deepsonar-control", "SKILL.md", "pi"),
    "/workspace/.deepsonar-home/.pi/agent/skills/deepsonar-control/SKILL.md",
  );
  assert.equal(
    skillMaterializationPath("deepsonar-control", "SKILL.md", "dsh"),
    "/workspace/.deepsonar-home/.dsh/skills/deepsonar-control/SKILL.md",
  );
  assert.deepEqual(
    materializationPathCollisions({
      provider: "pi",
      commands: [],
      subAgents: [],
      skills: [{ source: "embedded", name: "deepsonar-control", files: { "SKILL.md": "" } }],
    }),
    [],
  );
});

test("组件 materialize 在任何写入前拒绝路径穿越与控制字符", () => {
  const assertRejected = (spec: Parameters<typeof materializationPathCollisions>[0]) => {
    assert.throws(() => materializationPathCollisions(spec), /拒绝/);
  };

  assertRejected({ commands: [{ name: "../../x", description: "", template: "" }] });
  assertRejected({ commands: [{ name: "/tmp/x", description: "", template: "" }] });
  assertRejected({ commands: [{ name: "..\\x", description: "", template: "" }] });
  assertRejected({ commands: [{ name: "bad\0name", description: "", template: "" }] });
  assertRejected({ commands: [{ name: "bad\u0001name", description: "", template: "" }] });
  assertRejected({ subAgents: [{ name: "C:\\windows", description: "", instructions: "" }] });
  assertRejected({ skills: [{ source: "embedded", name: "audit", files: { "../AGENTS.md": "escape" } }] });
  assertRejected({ skills: [{ source: "embedded", name: "audit", files: { "..\\AGENTS.md": "escape" } }] });
  assertRejected({ skills: [{ source: "embedded", name: "audit", files: { "/tmp/AGENTS.md": "escape" } }] });
  assertRejected({ skills: [{ source: "embedded", name: "audit", files: { "bad\0.md": "escape" } }] });

  // Ordinary Unicode component/file names remain valid and normalize to a
  // strict child path under the expected namespace.
  assert.deepEqual(
    materializationPathCollisions({
      commands: [{ name: "审计", description: "", template: "" }],
      skills: [{ source: "embedded", name: "安全检查", files: { "说明/技能.md": "ok" } }],
      subAgents: [{ name: "复核", description: "", instructions: "" }],
    }),
    [],
  );
});


test("ordinary tool telemetry deduplicates repeated tool_use for the same callId (Pi toolcall_end + tool_execution_start / DSH assistant/message + tool/call)", () => {
  const events: Record<string, unknown>[] = [];
  const state = createSemanticToolState();
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "dup-call-1", name: "bash", input: { command: "id" } }] },
  }, (event) => events.push(event), state);
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "dup-call-1", name: "bash", input: { command: "id" } }] },
  }, (event) => events.push(event), state);
  mapCliEvent({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "dup-call-1", is_error: false, content: "uid=0" }] },
  }, (event) => events.push(event), state);
  mapCliEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "dup-call-1", name: "bash", input: { command: "id" } }] },
  }, (event) => events.push(event), state);

  assert.equal(events.filter((e) => e.type === "tool.call.started").length, 1);
  assert.equal(events.filter((e) => e.type === "tool.call.completed").length, 1);
  assert.deepEqual(events[0], {
    type: "tool.call.started",
    toolName: "bash",
    callId: "dup-call-1",
    input: { command: "id" },
  });
  assert.deepEqual(events[1], {
    type: "tool.call.completed",
    callId: "dup-call-1",
    toolName: "bash",
    result: "uid=0",
    isError: false,
  });
});

test("Job runtime refuses repo skill dynamic install (#615)", () => {
  const source = readFileSync(new URL("./runtime-agent.ts", import.meta.url), "utf8");
  assert.match(source, /component_materialization_failed: runtime_install_forbidden/);
  assert.doesNotMatch(source, /npx -y skills add/);
});
