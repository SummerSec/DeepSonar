import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { runRealAgent } from "./runtime-agent.js";
import {
  STDIN_CLOSED_BEFORE_WRITE_CODE,
  StdinClosedBeforeWriteError,
  isStdinClosedBeforeWriteError,
} from "./runtime-host.js";
import { createOpenSandboxRuntimeHost, type OpenSandboxSession } from "./opensandbox.js";
import { ptyCheckpointOutputBlocksCapture, RuntimeProcessFailure } from "./runtime-process-diagnostic.js";
import { classifyCliSessionResumeError } from "./runtime-error-classification.js";
import {
  decodePtyBinary,
  encodePtyStdin,
  isRetryablePtyConnectFailure,
  openOpenSandboxPty,
  openOpenSandboxPtyWithConnectRetry,
  parsePtyTextFrame,
  PTY_BIN_STDIN,
  PTY_BIN_STDERR,
  PTY_BIN_STDOUT,
  PTY_CONNECT_TIMEOUT_MS,
  PTY_TERMINATION_OBSERVATION_MS,
  toWebSocketUrl,
  type WebSocketLike,
} from "./opensandbox-pty.js";
import { connectionLifetimeMs } from "./opensandbox-pty.js";

type PtyEvent = { data?: unknown; message?: string; code?: number; reason?: string; wasClean?: boolean; error?: unknown };

async function ptyFixture(
  onSend?: (data: string | ArrayBuffer | Uint8Array, emit: (type: string, event?: PtyEvent) => void) => void,
  onOpen?: (emit: (type: string, event?: PtyEvent) => void) => void,
  diagnosticSecrets?: readonly string[],
  cleanupResponse?: () => Promise<Response>,
  nowMs?: () => number,
) {
  const listeners = new Map<string, Array<(event: PtyEvent) => void>>();
  const emit = (type: string, event: PtyEvent = {}) => listeners.get(type)?.forEach(listener => listener(event));
  const ws: WebSocketLike = {
    readyState: 1, binaryType: "arraybuffer",
    send(data) { onSend?.(data, emit); }, close() { emit("close", { code: 1000, reason: "host close", wasClean: true }); },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      if (type === "open") queueMicrotask(() => { emit("open"); onOpen?.(emit); });
    },
  };
  const handle = await openOpenSandboxPty(
    { httpUrl: "http://localhost:44772", headers: { "OPEN-SANDBOX-API-KEY": "endpoint-secret" } },
    { command: "pi --mode rpc", pty: false, diagnosticSecrets },
    { openWebSocket: () => ws, fetchImpl: async (_url, options) => options?.method === "DELETE" && cleanupResponse
      ? cleanupResponse() : new Response(JSON.stringify({ session_id: "test-pty" })), nowMs },
  );
  return { handle, emit };
}

test("PTY cleanup records HTTP success, rejection, transport failure and timeout without changing first termination", async () => {
  for (const [expected, request] of [
    ["confirmed", async () => new Response(null, { status: 204 })],
    ["http_error", async () => new Response("sensitive body", { status: 503 })],
    ["transport_error", async () => { throw new Error("sensitive transport"); }],
    ["timeout", async () => new Promise<Response>(() => {})],
  ] as const) {
    const { handle, emit } = await ptyFixture(undefined, undefined, undefined, request);
    emit("close", { code: 1006, reason: "peer lost" });
    await assert.rejects(async () => { for await (const _ of handle) { /* drain */ } });
    const terminal = handle.getTerminationDiagnostic!();
    await handle.kill("transport_cleanup");
    assert.deepEqual(handle.getTerminationDiagnostic!(), terminal);
    assert.equal(handle.getCleanupDiagnostic!()!.outcome, expected);
    assert.equal(handle.getCleanupDiagnostic!()!.http_status, expected === "confirmed" ? 204 : expected === "http_error" ? 503 : null);
    assert.doesNotMatch(JSON.stringify(handle.getCleanupDiagnostic!()), /sensitive/);
  }
});

test("host kill records the actual caller without claiming OOM", async () => {
  const { handle } = await ptyFixture();
  await handle.kill("terminal_result");
  assert.equal(handle.getTerminationDiagnostic!()!.termination, "host_kill");
  assert.equal(handle.getTerminationDiagnostic!()!.host_kill_caller, "terminal_result");
  assert.equal(handle.getTerminationDiagnostic!()!.host_kill_requested, true);
  assert.equal(handle.getTerminationDiagnostic!()!.close_requested, true);
  assert.doesNotMatch(JSON.stringify(handle.getTerminationDiagnostic!()), /oom|out.of.memory/iu);
});

test("PTY cleanup uses real HTTP DELETE and preserves its rejected status", async () => {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    request.resume(); methods.push(`${request.method} ${request.url}`);
    if (request.method === "POST") response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ session_id: "http-pty" }));
    else response.writeHead(503).end("private failure body");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    const handle = await openOpenSandboxPty({ httpUrl: `http://127.0.0.1:${address.port}`, headers: {} }, { pty: false }, {
      openWebSocket: () => ({ readyState: 1, binaryType: "arraybuffer", send() {}, close() {},
        addEventListener(type, listener) { if (type === "open") queueMicrotask(() => listener({})); },
      }),
    });
    await handle.kill("runtime_exception");
    assert.deepEqual(methods, ["POST /pty", "DELETE /pty/http-pty"]);
    assert.equal(handle.getCleanupDiagnostic!()!.outcome, "http_error");
    assert.equal(handle.getCleanupDiagnostic!()!.http_status, 503);
    assert.doesNotMatch(JSON.stringify(handle.getCleanupDiagnostic!()), /private/);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("PTY queued stdout yields to socket I/O before the backlog is exhausted", async () => {
  const { handle, emit } = await ptyFixture();
  for (let n = 0; n < 128; n++) emit("message", {
    data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(String(n))]),
  });
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 0 }) });
  const observed: number[] = [];
  let ioServicedAt = -1;
  setImmediate(() => { ioServicedAt = observed.length; });
  for await (const chunk of handle) if (chunk.type === "stdout") observed.push(Number(chunk.chunk));
  assert.deepEqual(observed, Array.from({ length: 128 }, (_, n) => n));
  assert.ok(ioServicedAt >= 0 && ioServicedAt < 128, `I/O first serviced after ${ioServicedAt} chunks`);
});

for (const code of [1000, 1006]) {
  test(`PTY close ${code} without exit frame must not manufacture a CLI exit code`, async () => {
    const { handle, emit } = await ptyFixture();
    const observed: Array<{ type: string }> = [];
    emit("close", { code, reason: "connection lost", wasClean: code === 1000 });
    await assert.rejects(async () => { for await (const chunk of handle) observed.push(chunk); }, /OPENSANDBOX_PTY_/);
    assert.deepEqual(observed, []);
  });
}

test("PTY exit frame without an integer exit_code must not default to success", async () => {
  const { handle, emit } = await ptyFixture();
  emit("message", { data: JSON.stringify({ type: "exit" }) });
  await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } }, /OPENSANDBOX_PTY_/);
});

for (const exitCode of [0, 7, 137, -1]) {
  test(`PTY preserves actual exit ${exitCode} and accompanying close`, async () => {
    const { handle, emit } = await ptyFixture();
    emit("message", { data: JSON.stringify({ type: "exit", exit_code: exitCode }) });
    emit("close", { code: 1000, reason: "command ended", wasClean: true });
    const observed: Array<{ type: string }> = [];
    for await (const chunk of handle) observed.push(chunk);
    assert.deepEqual(observed, [{ type: "exit", exitCode }]);
    const diagnostic = handle.getTerminationDiagnostic?.();
    assert.equal(diagnostic?.termination, "process_exit");
    assert.equal(diagnostic?.exit_frame?.exit_code, exitCode);
    assert.equal(diagnostic?.websocket_close?.code, 1000);
    assert.equal(diagnostic?.websocket_close?.reason, "command ended");
    assert.equal(diagnostic?.websocket_close?.was_clean, true);
  });
}

test("PTY error drains output, preserves cause and close without accepting a late exit", async () => {
  const { handle, emit } = await ptyFixture();
  emit("message", { data: Uint8Array.of(PTY_BIN_STDOUT, 65) });
  emit("error", { error: new Error("socket failed", { cause: Object.assign(new Error("peer reset"), { code: "ECONNRESET" }) }) });
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 0 }) });
  emit("close", { code: 1006, reason: "abnormal", wasClean: false });
  const observed: Array<{ type: string }> = [];
  await assert.rejects(async () => { for await (const chunk of handle) observed.push(chunk); }, /OPENSANDBOX_PTY_/);
  assert.deepEqual(observed, [{ type: "stdout", chunk: "A" }]);
  const diagnostic = handle.getTerminationDiagnostic?.();
  assert.equal(diagnostic?.termination, "transport_error");
  assert.equal(diagnostic?.websocket_error?.cause?.code, "ECONNRESET");
  assert.equal(diagnostic?.websocket_close?.code, 1006);
  assert.equal(diagnostic?.exit_frame?.observed_after_termination, true);
  assert.equal(diagnostic?.close_requested, false, "local disposal must not impersonate an earlier close request");
});

test("PTY exit without close terminates within a bounded observation window", async () => {
  const { handle, emit } = await ptyFixture();
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 3 }) });
  const observed: Array<{ type: string }> = [];
  for await (const chunk of handle) observed.push(chunk);
  assert.deepEqual(observed, [{ type: "exit", exitCode: 3 }]);
  assert.equal(handle.getTerminationDiagnostic?.()?.websocket_close, null);
});

test("PTY host kill never manufactures a CLI exit and is idempotent", async () => {
  const { handle } = await ptyFixture();
  await handle.kill();
  await handle.kill();
  await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } }, /OPENSANDBOX_PTY_/);
  assert.equal(handle.getTerminationDiagnostic?.()?.termination, "host_kill");
  assert.equal(handle.getTerminationDiagnostic?.()?.exit_frame, null);
});

test("PTY diagnostics redact endpoint secrets, URLs and error stacks before bounding", async () => {
  const { handle, emit } = await ptyFixture();
  emit("error", { error: new Error("endpoint-secret https://user:pass@host/?credential=hidden Bearer hidden-bearer " + "x".repeat(10000)) });
  emit("close", { code: 1006, reason: "endpoint-secret https://host/?token=hidden", wasClean: false });
  await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } });
  const serialized = JSON.stringify(handle.getTerminationDiagnostic?.());
  assert.doesNotMatch(serialized, /endpoint-secret|https:|hidden|stack|opensandbox-pty\.test/);
  assert.ok(serialized.length < 4000);
  assert.match(serialized, /REDACTED/);
});

test("PTY listeners capture exit sent synchronously with open", async () => {
  const { handle } = await ptyFixture(undefined, emit => {
    emit("message", { data: JSON.stringify({ type: "exit", exit_code: 9 }) });
    emit("close", { code: 1000 });
  });
  const observed: Array<{ type: string }> = [];
  for await (const chunk of handle) observed.push(chunk);
  assert.deepEqual(observed, [{ type: "exit", exitCode: 9 }]);
});

test("PTY close before open rejects startup with close evidence", async () => {
  const listeners = new Map<string, (event: PtyEvent) => void>();
  const opening = openOpenSandboxPty(
    { httpUrl: "http://localhost:44772", headers: {} }, { pty: false },
    {
      fetchImpl: async () => new Response(JSON.stringify({ session_id: "early-close" })),
      openWebSocket: () => ({
        readyState: 0, binaryType: "arraybuffer", send() {}, close() {},
        addEventListener(type, listener) {
          listeners.set(type, listener);
          if (type === "open") queueMicrotask(() => listeners.get("close")?.({ code: 1006, reason: "handshake refused", wasClean: false }));
        },
      }),
    },
  );
  await assert.rejects(opening, (error: unknown) => {
    const failure = error as Error & { diagnostic?: { phase?: string; websocket_close?: { code?: number } } };
    assert.match(failure.message, /OPENSANDBOX_PTY_/);
    assert.equal(failure.diagnostic?.phase, "connect");
    assert.equal(failure.diagnostic?.websocket_close?.code, 1006);
    return true;
  });
});

for (const invalid of [null, "0", 0.5, {}, Number.MAX_VALUE]) {
  test(`PTY invalid exit_code ${JSON.stringify(invalid)} fails closed`, async () => {
    const { handle, emit } = await ptyFixture();
    emit("message", { data: JSON.stringify({ type: "exit", exit_code: invalid }) });
    emit("close", { code: 1000 });
    await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } }, /OPENSANDBOX_PTY_/);
    assert.equal(handle.getTerminationDiagnostic?.()?.exit_frame?.valid, false);
  });
}

test("PTY duplicate/conflicting exits preserve first authority and ignore late data", async () => {
  const { handle, emit } = await ptyFixture();
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 7 }) });
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 0 }) });
  emit("close", { code: 1000 });
  emit("message", { data: Uint8Array.of(PTY_BIN_STDOUT, 65) });
  const observed: Array<{ type: string }> = [];
  for await (const chunk of handle) observed.push(chunk);
  assert.deepEqual(observed, [{ type: "exit", exitCode: 7 }]);
  assert.equal(handle.getTerminationDiagnostic?.()?.exit_frame?.exit_code, 7);
});

test("PTY close then exit retains the late frame without reversing transport failure", async () => {
  const { handle, emit } = await ptyFixture();
  emit("close", { code: 1000, reason: "closed", wasClean: true });
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 0 }) });
  await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } });
  const diagnostic = handle.getTerminationDiagnostic?.();
  assert.equal(diagnostic?.termination, "transport_closed");
  assert.equal(diagnostic?.exit_frame?.exit_code, 0);
  assert.equal(diagnostic?.exit_frame?.observed_after_termination, true);
});

for (const intentional of [false, true]) for (const terminalError of [false, true]) {
  test(`PTY terminal error=${terminalError} followed by ${intentional ? "host kill retains terminal" : "transport loss fails"}`, async () => {
    let handle: Awaited<ReturnType<typeof openOpenSandboxPty>>;
    let prompted = false;
    const fixture = await ptyFixture((data, emit) => {
      if (!(data instanceof Uint8Array)) return;
      const payload = data[0] === PTY_BIN_STDIN ? data.subarray(1) : data;
      for (const rawLine of Buffer.from(payload).toString("utf8").split("\n")) {
        const line = rawLine.trim();
        if (!line.startsWith("{")) continue;
        let frame: { id?: string; type?: string };
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === "get_state") {
          const resp = JSON.stringify({ id: frame.id, type: "response", command: "get_state", success: true, data: { sessionId: "session-pty", sessionFile: "/workspace/.deepsonar-home/.pi/agent/session-pty.jsonl" } }) + "\n";
          emit("message", { data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(resp)]) });
        } else if (frame.type === "prompt" && !prompted) {
          prompted = true;
          const lines: Record<string, unknown>[] = [
            { id: frame.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "agent_start" },
            ...(terminalError
              ? [{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "fixture model failed", content: [] } }]
              : [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "complete" }] } }]),
            { type: "agent_end" },
            { type: "agent_settled" },
          ];
          const output = lines.map(record => JSON.stringify(record) + "\n").join("");
          emit("message", { data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(output)]) });
          if (intentional) setTimeout(() => { void handle.kill(); }, 20);
          else emit("close", { code: 1006, reason: "network timeout", wasClean: false });
        }
      }
    });
    handle = fixture.handle;
    let starts = 0;
    const session: OpenSandboxSession = {
      id: "sandbox-pty", async run() { return { exitCode: 0, stdout: "", stderr: "" }; },
      async runAsync() { starts++; return handle; },
      async writeFile() {}, async readFile() { return Buffer.from(""); },
      async getState() { return "Running"; }, async kill() {}, async close() {},
    };
    const events: Record<string, unknown>[] = [];
    const result = await runRealAgent(createOpenSandboxRuntimeHost(session), {
      provider: "pi", env: {}, input: "test", onEvent: event => events.push(event),
    });
    assert.equal(result.terminalOutcome, intentional && !terminalError ? "success" : "failure");
    assert.equal(Boolean(result.error), !intentional || terminalError);
    if (!intentional) assert.equal(result.runnerErrorSource, "process");
    if (intentional && terminalError) assert.match(result.error ?? "", /fixture model failed/);
    assert.equal(starts, 1);
    const diagnostic = events.find(event => event.code === "OPENSANDBOX_PTY_TERMINATION");
    assert.equal(diagnostic?.termination, intentional ? "host_kill" : "transport_closed");
  });
}

test("PTY stable failure identity forbids generic process resume after stringification", () => {
  for (const detail of ["network ECONNRESET", "timeout", "context window exceeded", "HTTP 503"]) {
    assert.equal(classifyCliSessionResumeError(`OPENSANDBOX_PTY_TRANSPORT_ERROR: ${detail}`), undefined);
  }
});

test("PTY redacts secrets spanning the diagnostic byte limit and bounds circular causes", async () => {
  const secret = "a-secret-crossing-byte-limit";
  const { handle, emit } = await ptyFixture(undefined, undefined, [secret]);
  const error = new Error("x".repeat(500) + secret);
  error.cause = error;
  emit("error", { error });
  await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } });
  const diagnostic = handle.getTerminationDiagnostic?.();
  assert.equal(diagnostic?.websocket_close, null);
  assert.doesNotMatch(JSON.stringify(diagnostic), /a-secret/);
  assert.ok(Buffer.byteLength(diagnostic?.websocket_error?.message ?? "") <= 512);
  assert.equal(diagnostic?.websocket_error?.cause?.cause?.cause, undefined);
});

test("PTY server error control frame is projected, not exposed as raw stderr", async () => {
  const { handle, emit } = await ptyFixture();
  emit("message", { data: JSON.stringify({ type: "error", error: "endpoint-secret execd refused", headers: "private" }) });
  emit("close", { code: 1011, reason: "execd error", wasClean: false });
  const observed: Array<{ type: string }> = [];
  await assert.rejects(async () => { for await (const chunk of handle) observed.push(chunk); });
  assert.deepEqual(observed, []);
  assert.match(handle.getTerminationDiagnostic?.()?.server_error ?? "", /REDACTED.*execd refused/);
});

test("PTY rejected control operation does not terminate a live process", async () => {
  const { handle, emit } = await ptyFixture();
  emit("message", { data: JSON.stringify({ type: "error", code: "INVALID_FRAME", error: "control rejected" }) });
  emit("message", { data: Uint8Array.of(PTY_BIN_STDOUT, 65) });
  emit("message", { data: JSON.stringify({ type: "exit", exit_code: 0 }) });
  const observed: Array<{ type: string }> = [];
  for await (const chunk of handle) observed.push(chunk);
  assert.deepEqual(observed, [{ type: "stdout", chunk: "A" }, { type: "exit", exitCode: 0 }]);
  assert.equal(handle.getTerminationDiagnostic?.()?.server_error_code, "INVALID_FRAME");
});

test("PTY initial stdin send failure is persisted before run initialization rethrows", async () => {
  const { handle } = await ptyFixture(() => { throw Object.assign(new Error("endpoint-secret send failed"), { code: "ECONNRESET" }); });
  const session: OpenSandboxSession = {
    id: "send-failure", async run() { return { exitCode: 0, stdout: "", stderr: "" }; },
    async runAsync() { return handle; }, async writeFile() {}, async readFile() { return Buffer.from(""); },
    async getState() { return "Running"; }, async kill() {}, async close() {},
  };
  const events: Record<string, unknown>[] = [];
  await assert.rejects(runRealAgent(createOpenSandboxRuntimeHost(session), {
    provider: "pi", env: {}, input: "test", onEvent: event => events.push(event),
  }), /OPENSANDBOX_PTY_/);
  const diagnostics = events.filter(event => event.code === "OPENSANDBOX_PTY_TERMINATION");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.termination, "transport_error");
  assert.equal((diagnostics[0]?.websocket_error as { code?: string }).code, "ECONNRESET");
  assert.doesNotMatch(JSON.stringify(diagnostics), /endpoint-secret/);
});

test("PTY connect timeout is bounded and ignores a late open", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const listeners = new Map<string, (event: PtyEvent) => void>();
  let created!: () => void;
  const socketCreated = new Promise<void>(resolve => { created = resolve; });
  const opening = openOpenSandboxPty(
    { httpUrl: "http://localhost:44772", headers: {} }, { pty: false },
    {
      fetchImpl: async () => new Response(JSON.stringify({ session_id: "timeout-pty" })),
      openWebSocket: () => {
        created();
        return { readyState: 0, binaryType: "arraybuffer", send() {}, close() {},
          addEventListener(type, listener) { listeners.set(type, listener); } };
      },
    },
  );
  const rejected = assert.rejects(opening, (error: unknown) => {
    const failure = error as Error & { diagnostic?: { termination?: string; phase?: string; websocket_close?: unknown } };
    assert.equal(failure.message, "OPENSANDBOX_PTY_CONNECT_TIMEOUT");
    assert.equal(failure.diagnostic?.phase, "connect");
    assert.equal(failure.diagnostic?.websocket_close, null);
    return true;
  });
  await socketCreated;
  context.mock.timers.tick(PTY_CONNECT_TIMEOUT_MS);
  context.mock.timers.tick(PTY_TERMINATION_OBSERVATION_MS);
  await rejected;
  listeners.get("open")?.({});
});

test("PTY terminal diagnostic is immutable across subsequent cleanup kills", async () => {
  const { handle, emit } = await ptyFixture();
  emit("close", { code: 1006, reason: "peer lost", wasClean: false });
  let errorDiagnostic: unknown;
  await assert.rejects(async () => { for await (const _chunk of handle) { /* drain */ } }, (error: unknown) => {
    errorDiagnostic = (error as { diagnostic?: unknown }).diagnostic;
    return true;
  });
  const before = handle.getTerminationDiagnostic?.();
  await handle.kill();
  await handle.kill();
  assert.deepEqual(before, errorDiagnostic);
  assert.deepEqual(handle.getTerminationDiagnostic?.(), before);
  assert.equal(before?.host_kill_requested, false);
  assert.equal(before?.close_requested, false, "post-termination close and DELETE are cleanup only");
});

test("PTY ordinary callback failure after a successful terminal is not intentional shutdown", async () => {
  let prompted = false;
  const { handle } = await ptyFixture((data, emit) => {
    if (!(data instanceof Uint8Array)) return;
    const payload = data[0] === PTY_BIN_STDIN ? data.subarray(1) : data;
    for (const rawLine of Buffer.from(payload).toString("utf8").split("\n")) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
      let frame: { id?: string; type?: string };
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === "get_state") {
        const resp = JSON.stringify({ id: frame.id, type: "response", command: "get_state", success: true, data: { sessionId: "session-pty", sessionFile: "/workspace/.deepsonar-home/.pi/agent/session-pty.jsonl" } }) + "\n";
        emit("message", { data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(resp)]) });
      } else if (frame.type === "prompt" && !prompted) {
        prompted = true;
        const output = [
          { id: frame.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "agent_start" },
          { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "complete" }] } },
          { type: "agent_end" },
          { type: "agent_settled" },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late delta" } },
        ].map(record => JSON.stringify(record) + "\n").join("");
        emit("message", { data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(output)]) });
      }
    }
  });
  const session: OpenSandboxSession = {
    id: "callback-failure", async run() { return { exitCode: 0, stdout: "", stderr: "" }; },
    async runAsync() { return handle; }, async writeFile() {}, async readFile() { return Buffer.from(""); },
    async getState() { return "Running"; }, async kill() {}, async close() {},
  };
  const result = await runRealAgent(createOpenSandboxRuntimeHost(session), {
    provider: "pi", env: {}, input: "test",
    onEvent: event => { if (event.type === "text.delta" && event.delta === "late delta") throw new Error("fixture callback failure"); },
  });
  assert.equal(result.terminalOutcome, "failure");
  assert.equal(result.runnerErrorSource, "process");
  assert.match(result.error ?? "", /fixture callback failure/);
});

test("OpenSandbox PTY framing encodes stdin and decodes stdout/stderr", () => {
  const encoded = encodePtyStdin("hello");
  assert.equal(encoded[0], PTY_BIN_STDIN);
  assert.equal(Buffer.from(encoded.subarray(1)).toString(), "hello");
  assert.deepEqual(decodePtyBinary(Uint8Array.of(PTY_BIN_STDOUT, 65)), { type: "stdout", chunk: "A" });
  assert.deepEqual(decodePtyBinary(Uint8Array.of(PTY_BIN_STDERR, 66)), { type: "stderr", chunk: "B" });
  assert.equal(toWebSocketUrl("http://127.0.0.1:8080"), "ws://127.0.0.1:8080");
  assert.equal(parsePtyTextFrame(JSON.stringify({ type: "exit", exit_code: 3 })).exitCode, 3);
});

test("OpenSandbox PTY client writes stdin, resizes, and surfaces exit", async () => {
  const sent: unknown[] = [];
  const listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  const ws: WebSocketLike = {
    readyState: 1,
    binaryType: "arraybuffer",
    send(data) { sent.push(data); },
    close() {
      listeners.get("close")?.forEach((listener) => listener({}));
    },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
      if (type === "open") queueMicrotask(() => listener({}));
    },
  };
  const fetches: Array<{ url: string; method?: string }> = [];
  const handle = await openOpenSandboxPty(
    { httpUrl: "http://127.0.0.1:44772", headers: { "OPEN-SANDBOX-API-KEY": "secret" } },
    { cwd: "/workspace", command: "pi --mode rpc", pty: true },
    {
      fetchImpl: async (url, init) => {
        fetches.push({ url: String(url), method: String(init?.method ?? "GET") });
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ session_id: "pty-1" }), { status: 200 });
        }
        return new Response(null, { status: 200 });
      },
      openWebSocket: () => ws,
    },
  );
  assert.equal(handle.id, "pty-1");
  assert.equal(fetches[0]?.url, "http://127.0.0.1:44772/pty");
  await handle.write("prompt\n");
  assert.equal((sent[0] as Uint8Array)[0], PTY_BIN_STDIN);
  assert.ok(handle.resize);
  await handle.resize(80, 24);
  assert.deepEqual(JSON.parse(String(sent[1])), { type: "resize", cols: 80, rows: 24 });
  const iter = handle[Symbol.asyncIterator]();
  queueMicrotask(() => {
    listeners.get("message")?.forEach((listener) => listener({ data: JSON.stringify({ type: "exit", exit_code: 0 }) }));
  });
  const first = await iter.next();
  assert.deepEqual(first.value, { type: "exit", exitCode: 0 });
  await handle.closeStdin();
  await assert.rejects(handle.write("late"), /stdin 已关闭|OPENSANDBOX_PTY_/);
});

test("#1339 诊断在未建立连接时把存活时长记为 null", async () => {
  await assert.rejects(
    openOpenSandboxPty(
      { httpUrl: "http://localhost:44772", headers: { "OPEN-SANDBOX-API-KEY": "synthetic-pty-key" } },
      { pty: true },
      {
        // 连接前就失败：没有任何 WebSocket 建立，存活时长必须是 null（不是 0）。
        fetchImpl: async () => new Response("upstream unavailable", { status: 503 }),
        openWebSocket: () => { throw new Error("websocket must not be opened before session creation"); },
      },
    ),
    (error: unknown) => {
      const failure = error as Error & { diagnostic?: { connection_lifetime_ms?: number | null; phase?: string } };
      assert.equal(failure.diagnostic?.connection_lifetime_ms, null,
        "未建立连接时必须记 null，不能用 0 冒充");
      return true;
    },
  );
});

test("#1339 存活时长截止到首次终止，不把观察/清理等待算进去", () => {
  // 已连接并终止：必须用终止时刻，而不是读取时刻（否则观察/清理等待会被算成连接时长）。
  assert.equal(connectionLifetimeMs(1_000, 1_500, 9_000), 500,
    "终止后必须取终止时刻，不能用到读取时刻");
  // 仍在连接：用到当前时刻。
  assert.equal(connectionLifetimeMs(1_000, null, 1_400), 400);
  // 未建立连接：null，不能用 0 冒充。
  assert.equal(connectionLifetimeMs(null, null, 5_000), null);
  // 时钟回拨：夹到 0，不出现负数。
  assert.equal(connectionLifetimeMs(2_000, 1_500, 3_000), 0);
});

test("#1339 墙钟跳变不影响存活时长：open 与首次终止用同一单调时钟", async () => {
  const { handle, emit } = await ptyFixture();
  const realNow = Date.now;
  try {
    // 墙钟向前跳 1 小时：如果两端读 Date.now，时长会被放大约 3_600_000ms。
    Date.now = () => realNow() + 3_600_000;
    await new Promise((resolve) => setTimeout(resolve, 150));
    emit("close", { code: 1006, reason: "peer lost" });
    await assert.rejects(async () => { for await (const _ of handle) { /* drain */ } });
    const diagnostic = handle.getTerminationDiagnostic!();
    assert.ok(diagnostic, "首次终止后必须能读到终止诊断");
    const lifetime = diagnostic.connection_lifetime_ms;
    assert.equal(Number.isSafeInteger(lifetime), true,
      `持久化只接受安全整数，不能用小数：${lifetime}`);
    assert.ok(typeof lifetime === "number" && lifetime >= 100 && lifetime < 2_000,
      `时长必须是到首次终止的真实毫秒，不能被墙钟跳变放大：${lifetime}`);
  } finally { Date.now = realNow; }
});

test("#1339 真实 PTY 路径冻结首次终止时刻：观察窗口与后续清理推进时钟也不增加时长", async () => {
  let clock = 10_000.2;
  const { handle, emit } = await ptyFixture(undefined, undefined, undefined, undefined, () => clock);
  // open 时已读入 10_000.2；连接存活 123.4ms 后收到首次 close。
  clock = 10_123.6;
  emit("close", { code: 1006, reason: "peer lost" });
  // 观察窗口（50ms）与清理期间把单调时钟大幅推进 5_000ms：
  // 若未在 terminate() 冻结 disconnectedAt，而是在 finish()/读取时才采样，结果会变成 5123。
  clock = 15_123.6;
  await assert.rejects(async () => { for await (const _ of handle) { /* drain */ } });
  const beforeCleanup = handle.getTerminationDiagnostic!();
  assert.ok(beforeCleanup, "首次终止后必须能读到终止诊断");
  assert.equal(beforeCleanup.connection_lifetime_ms, 123,
    "观察窗口期间推进的时钟不得计入 connection_lifetime_ms");
  clock = 25_123.6;
  await handle.kill("transport_cleanup");
  const afterCleanup = handle.getTerminationDiagnostic!();
  assert.equal(afterCleanup?.connection_lifetime_ms, 123,
    "后续清理与重复读取不得改变首次终止冻结的 connection_lifetime_ms");
});

// Exercise the actual Pi runner / PTY consumer, rather than the archive
// projection helper alone: partial tool frames are intentionally normalized away.
const checkpointTextTail = JSON.stringify({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:"note"}})+"\n";
for (const [kind, tail] of Object.entries({
  text: checkpointTextTail,
  text_error: checkpointTextTail,
  late_exit: checkpointTextTail,
  start: JSON.stringify({type:"message_update",assistantMessageEvent:{type:"toolcall_start"}})+"\n",
  delta: JSON.stringify({type:"message_update",assistantMessageEvent:{type:"toolcall_delta"}})+"\n",
  result: JSON.stringify({type:"tool_execution_end",toolCallId:"t",toolName:"bash",result:"done"})+"\n",
  partial: '{"type":"message_update"',
  noise: "not a JSON record\n",
  terminal: JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"stop",content:[{type:"text",text:"complete"}]}})+"\n"
    + JSON.stringify({type:"agent_end"})+"\n"
    + JSON.stringify({type:"agent_settled"})+"\n",
})) {
  test("#1181 live PTY checkpoint gate: "+kind, async () => {
    let prompted=false, captured=0, observed=false, observedAtCapture=false;
    const {handle}=await ptyFixture((data,emit)=>{
      if(!(data instanceof Uint8Array))return;
      const payload = data[0] === PTY_BIN_STDIN ? data.subarray(1) : data;
      for (const rawLine of Buffer.from(payload).toString("utf8").split("\n")) {
        const line = rawLine.trim();
        if (!line.startsWith("{")) continue;
        let frame: { id?: string; type?: string };
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === "get_state") {
          const resp = JSON.stringify({id:frame.id,type:"response",command:"get_state",success:true,data:{sessionId:"session-pty",sessionFile:"/workspace/.deepsonar-home/.pi/agent/session-pty.jsonl"}})+"\n";
          emit("message",{data:Buffer.concat([Buffer.from([PTY_BIN_STDOUT]),Buffer.from(resp)])});
        } else if (frame.type === "prompt" && !prompted) {
          prompted=true;
          const init=JSON.stringify({id:frame.id,type:"response",command:"prompt",success:true,data:{disposition:"started"}})+"\n"
            +JSON.stringify({type:"agent_start"})+"\n";
          emit("message",{data:Buffer.concat([Buffer.from([PTY_BIN_STDOUT]),Buffer.from(init+tail)])});
          if(kind==="text_error") {
            emit("message",{data:Buffer.concat([Buffer.from([PTY_BIN_STDERR]),Buffer.from("context window exceeded")])});
            emit("error",{error:new Error("peer reset")});
          }
          else emit("close",{code:1006,reason:"network timeout",wasClean:false});
          if(kind==="late_exit") emit("message",{data:JSON.stringify({type:"exit",exit_code:0})});
        }
      }
    });
    const session:OpenSandboxSession={
      id:"checkpoint-pty",async run(){return {exitCode:0,stdout:"",stderr:""};},
      async runAsync(){return handle;},async writeFile(){},async readFile(){return Buffer.from("");},
      async getState(){return "Running";},async kill(){},async close(){},
    };
    const result=await runRealAgent(createOpenSandboxRuntimeHost(session),{
      provider:"pi",env:{},input:"test",
      onProcessDiagnostic:async({diagnostic})=>{
        assert.equal(diagnostic.host_kill_requested,false);
        assert.equal(diagnostic.close_requested,false);
        assert.equal(diagnostic.termination,kind==="text_error"?"transport_error":"transport_closed");
        assert.equal(diagnostic.exit_frame?.valid??false,kind==="late_exit");
        observed=true;
      },
      onPtyCheckpoint:async()=>{captured++;observedAtCapture=observed;},
    });
    assert.equal(result.terminalOutcome,"failure");
    assert.equal(result.runnerErrorSource,"process");
    const expectedError = kind === "text_error"
      ? "OPENSANDBOX_PTY_TRANSPORT_ERROR"
      : kind === "partial"
        ? "PI_RPC_TRUNCATED_FRAME: 24"
        : kind === "noise"
          ? "PI_RPC_INVALID_JSON"
          : "OPENSANDBOX_PTY_TRANSPORT_CLOSED";
    assert.equal(result.error, expectedError);
    const expectedCapture=kind==="text"||kind==="text_error";
    assert.equal(observed,kind!=="noise","trusted host observation must be published even when capture is denied");
    assert.equal(captured,expectedCapture?1:0);
    if(expectedCapture)assert.equal(observedAtCapture,true);
  });
}
test("#1181 raw Pi tool partials cannot hide behind normalized text",()=>{
  for(const record of [
    {type:"message_update",assistantMessageEvent:{type:"toolcall_start"}},
    {type:"message_update",assistantMessageEvent:{type:"toolcall_delta"}},
    {type:"tool_execution_end",toolCallId:"t"},
    {type:"message_end",message:{role:"toolResult",content:[]}},
  ])assert.equal(ptyCheckpointOutputBlocksCapture(record),true);
  assert.equal(ptyCheckpointOutputBlocksCapture({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:"tool_use is just text"}}),false);
});

test("openOpenSandboxPtyWithConnectRetry retries transient connect handshake failures only after confirmed DELETE", async () => {
  for (const mode of ["transport_error", "transport_closed", "connect_timeout"] as const) {
    let creates = 0;
    let deletes = 0;
    const sleeps: number[] = [];
    const handle = await openOpenSandboxPtyWithConnectRetry(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "pi --mode rpc", pty: false },
      {
        connectMaxAttempts: 3,
        connectRetryDelaysMs: [10, 20],
        sleepImpl: async (ms) => { sleeps.push(ms); },
        fetchImpl: async (_url, options) => {
          if (options?.method === "DELETE") {
            deletes += 1;
            return new Response(null, { status: 200 });
          }
          creates += 1;
          return new Response(JSON.stringify({ session_id: `pty-attempt-${creates}` }));
        },
        openWebSocket: () => {
          const attempt = creates;
          const listeners = new Map<string, Array<(event: PtyEvent) => void>>();
          const emit = (type: string, event: PtyEvent = {}) => listeners.get(type)?.forEach((fn) => fn(event));
          return {
            readyState: 0,
            binaryType: "arraybuffer",
            send() {},
            close() {},
            addEventListener(type, listener) {
              listeners.set(type, [...(listeners.get(type) ?? []), listener]);
              if (type !== "open") return;
              if (attempt === 1) {
                if (mode === "transport_error") {
                  queueMicrotask(() => {
                    emit("error", { error: new Error("websocket upgrade failed") });
                    emit("close", { code: 1006, reason: "", wasClean: false });
                  });
                } else if (mode === "transport_closed") {
                  queueMicrotask(() => emit("close", { code: 1006, reason: "", wasClean: false }));
                } else {
                  // Simulate connect timeout quickly by invoking openWebSocket error only? No — trigger close after error is covered above;
                  // for connect_timeout test synchronous openWebSocket rejection? Let's test explicit failure predicate separately below.
                  queueMicrotask(() => {
                    emit("error", { error: new Error("connect timed out") });
                  });
                }
              } else {
                queueMicrotask(() => emit("open"));
              }
            },
          };
        },
      },
    );
    assert.equal(handle.id, "pty-attempt-2", mode);
    assert.equal(creates, 2, mode);
    assert.equal(deletes, 1, mode);
    assert.deepEqual(sleeps, [10], mode);
    await handle.kill("terminal_close");
  }
});

test("openOpenSandboxPtyWithConnectRetry bounds attempts and fails closed when DELETE is unconfirmed or stream opened", async () => {
  // 1. Bounded stop after connectMaxAttempts (3) with confirmed DELETE
  let boundedCreates = 0;
  let boundedDeletes = 0;
  const boundedSleeps: number[] = [];
  await assert.rejects(
    openOpenSandboxPtyWithConnectRetry(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "pi --mode rpc", pty: false },
      {
        connectMaxAttempts: 3,
        connectRetryDelaysMs: [15, 35],
        sleepImpl: async (ms) => { boundedSleeps.push(ms); },
        fetchImpl: async (_url, options) => {
          if (options?.method === "DELETE") {
            boundedDeletes += 1;
            return new Response(null, { status: 204 });
          }
          boundedCreates += 1;
          return new Response(JSON.stringify({ session_id: `pty-exhaust-${boundedCreates}` }));
        },
        openWebSocket: () => ({
          readyState: 0,
          binaryType: "arraybuffer",
          send() {},
          close() {},
          addEventListener(type, listener) {
            if (type === "close") queueMicrotask(() => listener({ code: 1006, reason: "", wasClean: false }));
          },
        }),
      },
    ),
    (err: unknown) => isRetryablePtyConnectFailure(err) && err.code === "OPENSANDBOX_PTY_TRANSPORT_CLOSED",
  );
  assert.equal(boundedCreates, 3);
  assert.equal(boundedDeletes, 3);
  assert.deepEqual(boundedSleeps, [15, 35]);

  // 2. Fail-closed: DELETE HTTP 503 / transport_error MUST NOT retry
  for (const deleteBehavior of ["http_503", "network_throw"] as const) {
    let creates = 0;
    const sleeps: number[] = [];
    await assert.rejects(
      openOpenSandboxPtyWithConnectRetry(
        { httpUrl: "http://localhost:44772", headers: {} },
        { command: "pi --mode rpc", pty: false },
        {
          connectMaxAttempts: 3,
          sleepImpl: async (ms) => { sleeps.push(ms); },
          fetchImpl: async (_url, options) => {
            if (options?.method === "DELETE") {
              if (deleteBehavior === "http_503") return new Response("busy", { status: 503 });
              throw new Error("delete unreachable");
            }
            creates += 1;
            return new Response(JSON.stringify({ session_id: `pty-no-retry-${creates}` }));
          },
          openWebSocket: () => ({
            readyState: 0,
            binaryType: "arraybuffer",
            send() {},
            close() {},
            addEventListener(type, listener) {
              if (type === "error") queueMicrotask(() => listener({ error: new Error("upgrade 500") }));
            },
          }),
        },
      ),
      (err: unknown) => !isRetryablePtyConnectFailure(err),
    );
    assert.equal(creates, 1, deleteBehavior);
    assert.deepEqual(sleeps, [], deleteBehavior);
  }

  // 3. Fail-closed: POST /pty create_error MUST NOT retry
  let createErrorCalls = 0;
  await assert.rejects(
    openOpenSandboxPtyWithConnectRetry(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "pi --mode rpc", pty: false },
      {
        connectMaxAttempts: 3,
        sleepImpl: async () => { throw new Error("must not sleep on create_error"); },
        fetchImpl: async () => {
          createErrorCalls += 1;
          return new Response("bad gateway", { status: 502 });
        },
      },
    ),
    (err: unknown) => !isRetryablePtyConnectFailure(err),
  );
  assert.equal(createErrorCalls, 1);

  // 4. Fail-closed: once stream opened (connection_lifetime_ms !== null), termination is NEVER retryable
  const { handle, emit } = await ptyFixture();
  emit("close", { code: 1006, reason: "peer reset" });
  await assert.rejects(
    async () => { for await (const _ of handle) { /* drain */ } },
    (err: unknown) => !isRetryablePtyConnectFailure(err),
  );

  // 5. Predicate covers connect_timeout with confirmed cleanup and rejects host_kill / close_requested / unconfirmed cleanup
  const confirmedCleanup = {
    outcome: "confirmed" as const, http_status: 200,
    requested_at: "2026-01-01T00:00:00.000Z", completed_at: "2026-01-01T00:00:00.050Z",
  };
  const timeoutDiagnostic = {
    source: "opensandbox_pty" as const, phase: "connect" as const, termination: "connect_timeout" as const,
    exit_frame: null, websocket_close: null, websocket_error: null,
    host_kill_requested: false, close_requested: false, connection_lifetime_ms: null,
  };
  assert.equal(
    isRetryablePtyConnectFailure(new RuntimeProcessFailure("OPENSANDBOX_PTY_CONNECT_TIMEOUT", timeoutDiagnostic, "pty-to", confirmedCleanup)),
    true,
  );
  assert.equal(
    isRetryablePtyConnectFailure(new RuntimeProcessFailure("OPENSANDBOX_PTY_CONNECT_TIMEOUT", { ...timeoutDiagnostic, host_kill_requested: true }, "pty-to", confirmedCleanup)),
    false,
  );
  assert.equal(
    isRetryablePtyConnectFailure(new RuntimeProcessFailure("OPENSANDBOX_PTY_CONNECT_TIMEOUT", { ...timeoutDiagnostic, close_requested: true }, "pty-to", confirmedCleanup)),
    false,
  );
  assert.equal(
    isRetryablePtyConnectFailure(new RuntimeProcessFailure("OPENSANDBOX_PTY_CONNECT_TIMEOUT", timeoutDiagnostic, "pty-to", { ...confirmedCleanup, outcome: "timeout", http_status: null })),
    false,
  );
});

test("#1671 runRealAgent detaches message intake before closeStdin and rejects late sends pre-write", async () => {
  const events: string[] = [];
  let sendMessageRef: ((content: string) => Promise<void>) | undefined;
  let wsSendsAfterClose = 0;
  let stdinClosedObserved = false;
  let prompted = false;
  const fixture = await ptyFixture((data, emit) => {
    if (stdinClosedObserved) wsSendsAfterClose += 1;
    if (!(data instanceof Uint8Array)) return;
    const payload = data[0] === PTY_BIN_STDIN ? data.subarray(1) : data;
    for (const rawLine of Buffer.from(payload).toString("utf8").split("\n")) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
      let frame: { id?: string; type?: string };
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === "get_state") {
        const resp = JSON.stringify({ id: frame.id, type: "response", command: "get_state", success: true, data: { sessionId: "session-1671", sessionFile: "/workspace/.deepsonar-home/.pi/agent/session-1671.jsonl" } }) + "\n";
        emit("message", { data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(resp)]) });
      } else if (frame.type === "prompt" && !prompted) {
        prompted = true;
        const lines: Record<string, unknown>[] = [
          { id: frame.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "agent_start" },
          { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
          { type: "agent_end" },
          { type: "agent_settled" },
        ];
        const output = lines.map(record => JSON.stringify(record) + "\n").join("");
        emit("message", { data: Buffer.concat([Buffer.from([PTY_BIN_STDOUT]), Buffer.from(output)]) });
      }
    }
  });
  const originalCloseStdin = fixture.handle.closeStdin.bind(fixture.handle);
  let lateSendCheck: Promise<void> | undefined;
  fixture.handle.closeStdin = async () => {
    events.push("closeStdin");
    stdinClosedObserved = true;
    await originalCloseStdin();
    // Simulate a concurrent sibling broadcast that raced right into sendMessage after closeStdin during stdinCloseKillMs.
    lateSendCheck = assert.rejects(
      async () => sendMessageRef?.("late sibling broadcast"),
      (error) => isStdinClosedBeforeWriteError(error),
    );
  };
  const session: OpenSandboxSession = {
    id: "sandbox-1671",
    async run() { return { exitCode: 0, stdout: "", stderr: "" }; },
    async runAsync() { return fixture.handle; },
    async writeFile() {},
    async readFile() { return Buffer.from(""); },
    async getState() { return "Running"; },
    async kill() {},
    async close() {},
  };
  const result = await runRealAgent(createOpenSandboxRuntimeHost(session), {
    provider: "pi",
    env: {},
    input: "initial",
    stdinCloseKillMs: 30,
    onRunReady: ({ sendMessage }) => {
      sendMessageRef = sendMessage;
      return {
        closeMessageIntake: () => { events.push("closeMessageIntake"); },
        dispose: () => { events.push("dispose"); },
      };
    },
  });
  assert.ok(lateSendCheck, "closeStdin must run on terminal_result");
  await lateSendCheck;
  assert.equal(result.terminalOutcome, "success");
  assert.equal(result.error, undefined);
  assert.deepEqual(events, ["closeMessageIntake", "closeStdin", "dispose"],
    "message intake must detach synchronously before closeStdin, while full dispose waits for finally");
  assert.equal(wsSendsAfterClose, 1, "only the terminal_result SIGTERM kill frame (zero stdin writes) may touch ws after closeStdin");
});

test("#1671 isStdinClosedBeforeWriteError rejects structural duck-typing and prototype spoofing", () => {
  const genuine = new StdinClosedBeforeWriteError();
  assert.equal(isStdinClosedBeforeWriteError(genuine), true);

  const plainObject = { code: STDIN_CLOSED_BEFORE_WRITE_CODE, externalEffect: false };
  const forgedError = Object.assign(new Error("agent stdin 已关闭，无法追加消息"), {
    code: STDIN_CLOSED_BEFORE_WRITE_CODE,
    externalEffect: false,
  });
  const spoofedProto = Object.setPrototypeOf(
    Object.assign(new Error("spoofed"), { code: STDIN_CLOSED_BEFORE_WRITE_CODE, externalEffect: false }),
    StdinClosedBeforeWriteError.prototype,
  );
  const forgedInstance = Object.create(StdinClosedBeforeWriteError.prototype);

  assert.equal(isStdinClosedBeforeWriteError(plainObject), false);
  assert.equal(isStdinClosedBeforeWriteError(forgedError), false);
  assert.equal(isStdinClosedBeforeWriteError(spoofedProto), false);
  assert.equal(isStdinClosedBeforeWriteError(forgedInstance), false);
  assert.equal(isStdinClosedBeforeWriteError(null), false);
  assert.equal(isStdinClosedBeforeWriteError(undefined), false);
});

test("openOpenSandboxPtyWithConnectRetry uses tightened connectTimeoutMs to retry stalled handshakes", async () => {
  let creates = 0;
  let deletes = 0;
  let opens = 0;
  const handle = await openOpenSandboxPtyWithConnectRetry(
    { httpUrl: "http://localhost:44772", headers: {} },
    { command: "true", pty: false, connectTimeoutMs: 40 },
    {
      connectMaxAttempts: 3,
      connectRetryDelaysMs: [10, 10],
      fetchImpl: async (_url, options) => {
        if (options?.method === "DELETE") {
          deletes += 1;
          return new Response(null, { status: 204 });
        }
        creates += 1;
        return new Response(JSON.stringify({ session_id: `pty-tight-${creates}` }));
      },
      openWebSocket: () => {
        opens += 1;
        const attempt = opens;
        return {
          readyState: 0,
          binaryType: "arraybuffer",
          send() {},
          close() {},
          addEventListener(type, listener) {
            // First attempt hangs forever (must time out at ~40ms); second attempt opens immediately.
            if (attempt >= 2 && type === "open") queueMicrotask(() => listener({}));
          },
        };
      },
    },
  );
  assert.equal(creates, 2);
  assert.equal(deletes, 1);
  assert.equal(opens, 2);
  await handle.kill();
});

test("openOpenSandboxPtyWithConnectRetry stops immediately and cleans up when signal aborts", async () => {
  // 1. Already-aborted signal must not issue POST /pty.
  const preAborted = new AbortController();
  preAborted.abort();
  let preAbortFetches = 0;
  await assert.rejects(
    openOpenSandboxPtyWithConnectRetry(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "true", pty: false, signal: preAborted.signal },
      {
        fetchImpl: async () => {
          preAbortFetches += 1;
          return new Response(JSON.stringify({ session_id: "should-not-create" }));
        },
      },
    ),
    (error: unknown) =>
      error instanceof RuntimeProcessFailure
      && error.diagnostic.termination === "host_kill"
      && error.diagnostic.host_kill_requested === true
      && !isRetryablePtyConnectFailure(error),
  );
  assert.equal(preAbortFetches, 0);

  // 2. Abort during stalled handshake cleans up the PTY session and performs zero retries.
  const controller = new AbortController();
  let creates = 0;
  let deletes = 0;
  const startedAt = Date.now();
  await assert.rejects(
    openOpenSandboxPtyWithConnectRetry(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "true", pty: false, connectTimeoutMs: 5_000, signal: controller.signal },
      {
        connectMaxAttempts: 3,
        connectRetryDelaysMs: [10, 10],
        fetchImpl: async (_url, options) => {
          if (options?.method === "DELETE") {
            deletes += 1;
            return new Response(null, { status: 204 });
          }
          creates += 1;
          return new Response(JSON.stringify({ session_id: `pty-abort-${creates}` }));
        },
        openWebSocket: () => {
          setTimeout(() => controller.abort(), 30);
          return {
            readyState: 0,
            binaryType: "arraybuffer",
            send() {},
            close() {},
            addEventListener() {},
          };
        },
      },
    ),
    (error: unknown) =>
      error instanceof RuntimeProcessFailure
      && error.diagnostic.termination === "host_kill"
      && error.diagnostic.host_kill_requested === true
      && !isRetryablePtyConnectFailure(error),
  );
  assert.equal(creates, 1);
  assert.equal(deletes, 1);
  assert.ok(Date.now() - startedAt < 2_000);
});

test("openOpenSandboxPty bounds stalled POST /pty by connectTimeoutMs and distinguishes caller abort", async () => {
  // 1. Stalled POST /pty aborts within connectTimeoutMs as create_error (not host_kill).
  let seenSignal: AbortSignal | undefined;
  const startedAt = Date.now();
  await assert.rejects(
    openOpenSandboxPty(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "true", pty: false, connectTimeoutMs: 40 },
      {
        fetchImpl: async (_url, options) => {
          seenSignal = options?.signal as AbortSignal | undefined;
          return await new Promise<Response>((_resolve, reject) => {
            seenSignal?.addEventListener("abort", () => reject(seenSignal?.reason ?? new Error("aborted")), { once: true });
          });
        },
      },
    ),
    (error: unknown) =>
      error instanceof RuntimeProcessFailure
      && error.diagnostic.phase === "create"
      && error.diagnostic.termination === "create_error"
      && error.diagnostic.host_kill_requested === false
      && /OPENSANDBOX_PTY_CREATE_TIMEOUT/.test(error.diagnostic.websocket_error?.message ?? ""),
  );
  assert.equal(seenSignal?.aborted, true);
  assert.ok(Date.now() - startedAt < 1_000);

  // 2. Caller signal abort during POST /pty still reports host_kill.
  const controller = new AbortController();
  let abortSignalSeen: AbortSignal | undefined;
  await assert.rejects(
    openOpenSandboxPty(
      { httpUrl: "http://localhost:44772", headers: {} },
      { command: "true", pty: false, connectTimeoutMs: 5_000, signal: controller.signal },
      {
        fetchImpl: async (_url, options) => {
          abortSignalSeen = options?.signal as AbortSignal | undefined;
          setTimeout(() => controller.abort(new Error("caller cancelled")), 20);
          return await new Promise<Response>((_resolve, reject) => {
            abortSignalSeen?.addEventListener("abort", () => reject(abortSignalSeen?.reason ?? new Error("aborted")), { once: true });
          });
        },
      },
    ),
    (error: unknown) =>
      error instanceof RuntimeProcessFailure
      && error.diagnostic.phase === "create"
      && error.diagnostic.termination === "host_kill"
      && error.diagnostic.host_kill_requested === true,
  );
  assert.equal(abortSignalSeen?.aborted, true);
});
