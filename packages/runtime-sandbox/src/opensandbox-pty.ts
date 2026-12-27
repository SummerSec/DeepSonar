/**
 * execd PTY/pipe WebSocket client. Pinned SDK public declarations have no first-class PTY helper
 * (upstream #1078); this module is the DeepSonar-owned mapping to RuntimeProcess.
 */
import type { OpenSandboxExecHandle } from "./opensandbox.js";
import { StdinClosedBeforeWriteError, type RuntimeProcessChunk } from "./runtime-host.js";
import { projectProcessError, RuntimeProcessFailure, safeProcessDiagnosticText, type RuntimeProcessDiagnostic, type RuntimeCleanupDiagnostic, type RuntimeKillCaller } from "./runtime-process-diagnostic.js";
import { createRuntimeStreamCheckpoint } from "./runtime-stream-fairness.js";

export const PTY_BIN_STDIN = 0x00;
export const PTY_BIN_STDOUT = 0x01;
export const PTY_BIN_STDERR = 0x02;
export const PTY_BIN_REPLAY = 0x03;

export interface OpenSandboxPtyEndpoint {
  httpUrl: string;
  headers: Record<string, string>;
}

export interface OpenSandboxPtyOpenInput {
  cwd?: string;
  command?: string;
  pty: boolean;
  /** Host-only; never included in the execd create body or command. */
  diagnosticSecrets?: readonly string[];
  /** 仅允许收紧单次 WebSocket 建连握手超时，不得放宽 PTY_CONNECT_TIMEOUT_MS。 */
  connectTimeoutMs?: number;
  /** 仅作用于 POST /pty 与 WebSocket 建连握手阶段；建连完成后不再触发取消。 */
  signal?: AbortSignal;
}

export interface PtyWebSocketEvent {
  data?: unknown;
  message?: string;
  error?: unknown;
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: PtyWebSocketEvent) => void): void;
  removeEventListener?(type: "open" | "message" | "error" | "close", listener: (event: PtyWebSocketEvent) => void): void;
}

export interface OpenSandboxPtyDeps {
  fetchImpl?: typeof fetch;
  openWebSocket?: (url: string, headers: Record<string, string>) => WebSocketLike;
  /** 可注入单调时钟（默认 `performance.now`），供测试确定性验证观察窗口不计入连接时长。 */
  nowMs?: () => number;
}

export interface OpenSandboxPtyRetryDeps extends OpenSandboxPtyDeps {
  /** 仅针对 connect 握手失败且旧 PTY DELETE 已确认时的最大尝试次数（含首次）。 */
  connectMaxAttempts?: number;
  connectRetryDelaysMs?: readonly number[];
  sleepImpl?: (ms: number) => Promise<void>;
}

export function toWebSocketUrl(httpUrl: string): string {
  if (httpUrl.startsWith("https://")) return `wss://${httpUrl.slice("https://".length)}`;
  if (httpUrl.startsWith("http://")) return `ws://${httpUrl.slice("http://".length)}`;
  throw new Error("OPENSANDBOX_PTY_URL_INVALID");
}

export function encodePtyStdin(data: string): Uint8Array {
  const body = Buffer.from(data, "utf8");
  const frame = new Uint8Array(1 + body.byteLength);
  frame[0] = PTY_BIN_STDIN;
  frame.set(body, 1);
  return frame;
}

export function decodePtyBinary(data: Uint8Array): RuntimeProcessChunk | undefined {
  if (data.byteLength < 2) return undefined;
  const type = data[0];
  const payload = data[0] === PTY_BIN_REPLAY && data.byteLength > 9 ? data.subarray(9) : data.subarray(1);
  const chunk = Buffer.from(payload).toString("utf8");
  if (type === PTY_BIN_STDERR) return { type: "stderr", chunk };
  if (type === PTY_BIN_STDOUT || type === PTY_BIN_REPLAY) return { type: "stdout", chunk };
  return undefined;
}

export function parsePtyTextFrame(text: string): { type: string; exitCode?: number; error?: string; errorCode?: string } {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) return { type: "" };
  const frame = value as Record<string, unknown>;
  return { type: typeof frame.type === "string" ? frame.type : "",
    ...(Number.isSafeInteger(frame.exit_code) ? { exitCode: frame.exit_code as number } : {}),
    ...(typeof frame.error === "string" ? { error: frame.error } : {}),
    ...(typeof frame.code === "string" ? { errorCode: frame.code } : {}) };
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function defaultOpenWebSocket(url: string, headers: Record<string, string>): WebSocketLike {
  throw new Error("OPENSANDBOX_PTY_WS_FACTORY_REQUIRED");
}

export const PTY_TERMINATION_OBSERVATION_MS = 50;

// 连接存活时长：截止到「首次终止」时刻，不把终止后的观察/清理等待算进去；
// 未建立连接返回 null（不能用 0 冒充），时钟回拨夹到 0。
export function connectionLifetimeMs(
  connectedAt: number | null,
  disconnectedAt: number | null,
  now: number = performance.now(),
): number | null {
  if (connectedAt === null) return null;
  // 两端都用单调时钟（performance.now），墙钟跳变不会放大或压零诊断时长；
  // 持久化只接受安全整数，所以这里取整，避免小数位被丢成 null。
  return Math.max(0, Math.round((disconnectedAt ?? now) - connectedAt));
}

export const PTY_CONNECT_TIMEOUT_MS = 15_000;
export const PTY_CONNECT_MAX_ATTEMPTS = 3;
export const PTY_CONNECT_RETRY_DELAYS_MS = [250, 750] as const;
const PTY_CLEANUP_TIMEOUT_MS = 1_000;

/**
 * 仅允许在 WebSocket 从未建连（connection_lifetime_ms === null、未发过任何 stdin）
 * 且旧 PTY 会话已收到 DELETE 2xx 确认清理后重试 connect 握手瞬态失败。
 */
export function isRetryablePtyConnectFailure(error: unknown): error is RuntimeProcessFailure {
  if (!(error instanceof RuntimeProcessFailure)) return false;
  const d = error.diagnostic;
  return d.source === "opensandbox_pty"
    && d.phase === "connect"
    && d.connection_lifetime_ms === null
    && !d.host_kill_requested
    && !d.close_requested
    && (d.termination === "transport_error" || d.termination === "transport_closed" || d.termination === "connect_timeout")
    && error.cleanup?.outcome === "confirmed";
}

async function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  sleepImpl?: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (!sleepImpl) {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(!signal?.aborted);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  if (!signal) {
    await sleepImpl(ms);
    return true;
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(sleepImpl(ms)).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(!signal.aborted);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      },
    );
  });
}

export async function openOpenSandboxPtyWithConnectRetry(
  endpoint: OpenSandboxPtyEndpoint,
  input: OpenSandboxPtyOpenInput,
  deps: OpenSandboxPtyRetryDeps = {},
): Promise<OpenSandboxExecHandle> {
  const maxAttempts = Math.max(1, Math.trunc(deps.connectMaxAttempts ?? PTY_CONNECT_MAX_ATTEMPTS));
  const delays = deps.connectRetryDelaysMs ?? PTY_CONNECT_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await openOpenSandboxPty(endpoint, input, deps);
    } catch (error) {
      if (attempt >= maxAttempts || input.signal?.aborted || !isRetryablePtyConnectFailure(error)) throw error;
      const delayMs = delays[Math.min(attempt - 1, delays.length - 1)] ?? 250;
      if (delayMs > 0) {
        const completed = await sleepWithAbort(delayMs, input.signal, deps.sleepImpl);
        if (!completed || input.signal?.aborted) throw error;
      }
    }
  }
}

export async function openOpenSandboxPty(
  endpoint: OpenSandboxPtyEndpoint,
  input: OpenSandboxPtyOpenInput,
  deps: OpenSandboxPtyDeps = {},
): Promise<OpenSandboxExecHandle> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => performance.now());
  const secrets = [...Object.values(endpoint.headers), ...(input.diagnosticSecrets ?? [])].filter(Boolean);
  let phase: RuntimeProcessDiagnostic["phase"] = "create";
  let termination: RuntimeProcessDiagnostic["termination"] | undefined;
  let exitFrame: RuntimeProcessDiagnostic["exit_frame"] = null;
  let websocketClose: RuntimeProcessDiagnostic["websocket_close"] = null;
  let websocketError: RuntimeProcessDiagnostic["websocket_error"] = null;
  let serverError: string | undefined;
  let serverErrorCode: string | undefined;
  let hostKillRequested = false;
  let hostKillCaller: RuntimeKillCaller | undefined;
  let cleanupDiagnostic: RuntimeCleanupDiagnostic | undefined;
  let closeRequested = false;
  // #1339：只在 WebSocket 真正 open 之后起算，create/connect 阶段失败保持 null。
  let connectedAt: number | null = null;
  // #1339：连接时长到"开始收尾"为止，不把断开后的观察/清理等待算进去。
  let disconnectedAt: number | null = null;
  let finalDiagnostic: RuntimeProcessDiagnostic | undefined;
  const diagnostic = (): RuntimeProcessDiagnostic => structuredClone<RuntimeProcessDiagnostic>(finalDiagnostic ?? {
    source: "opensandbox_pty", phase, termination: termination!, exit_frame: exitFrame,
    websocket_close: websocketClose, websocket_error: websocketError,
    ...(serverError !== undefined ? { server_error: serverError } : {}),
    ...(serverErrorCode !== undefined ? { server_error_code: serverErrorCode } : {}),
    host_kill_requested: hostKillRequested, close_requested: closeRequested,
    connection_lifetime_ms: connectionLifetimeMs(connectedAt, disconnectedAt, nowMs()),
    ...(hostKillCaller ? { host_kill_caller: hostKillCaller } : {}),
  });
  const failure = (code?: string) => new RuntimeProcessFailure(
    code ?? `OPENSANDBOX_PTY_${termination!.toUpperCase()}`, diagnostic(), sessionId, cleanupDiagnostic);
  const effectiveConnectTimeoutMs =
    typeof input.connectTimeoutMs === "number" && Number.isSafeInteger(input.connectTimeoutMs) && input.connectTimeoutMs > 0
      ? Math.min(input.connectTimeoutMs, PTY_CONNECT_TIMEOUT_MS)
      : PTY_CONNECT_TIMEOUT_MS;
  let sessionId: string | undefined;
  if (input.signal?.aborted) {
    termination = "host_kill";
    hostKillRequested = true;
    throw failure();
  }
  const createController = new AbortController();
  let createTimedOut = false;
  const onCreateAbort = () => createController.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onCreateAbort, { once: true });
  const createTimer = setTimeout(() => {
    createTimedOut = true;
    createController.abort(new Error(`OPENSANDBOX_PTY_CREATE_TIMEOUT after ${effectiveConnectTimeoutMs}ms`));
  }, effectiveConnectTimeoutMs);
  try {
    const created = await fetchImpl(joinUrl(endpoint.httpUrl, "pty"), {
      method: "POST", headers: { "content-type": "application/json", ...endpoint.headers },
      body: JSON.stringify({ cwd: input.cwd ?? "/workspace", command: input.command }),
      signal: createController.signal,
    });
    if (!created.ok) throw new Error(`OPENSANDBOX_PTY_CREATE_FAILED HTTP_${created.status}`);
    const body = await created.json() as { session_id?: unknown };
    if (typeof body?.session_id !== "string" || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(body.session_id)) {
      throw new Error("OPENSANDBOX_PTY_SESSION_MISSING");
    }
    sessionId = body.session_id;
  } catch (error) {
    if (input.signal?.aborted) {
      termination = "host_kill";
      hostKillRequested = true;
    } else {
      termination = "create_error";
    }
    const reported = createTimedOut && !input.signal?.aborted
      ? new Error(`OPENSANDBOX_PTY_CREATE_TIMEOUT after ${effectiveConnectTimeoutMs}ms`)
      : error;
    websocketError = projectProcessError(reported, secrets);
    throw failure();
  } finally {
    clearTimeout(createTimer);
    input.signal?.removeEventListener("abort", onCreateAbort);
  }
  const processId = sessionId;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => cleanupPromise ??= (async () => {
    const controller = new AbortController();
    const requestedAt = new Date().toISOString();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        fetchImpl(joinUrl(endpoint.httpUrl, `pty/${encodeURIComponent(processId)}`), {
          method: "DELETE", headers: endpoint.headers, signal: controller.signal,
        }).then(response => ({ outcome: response.ok ? "confirmed" as const : "http_error" as const, http_status: response.status }))
          .catch(() => ({ outcome: "transport_error" as const, http_status: null })),
        new Promise<{ outcome: "timeout"; http_status: null }>(resolve => {
          timer = setTimeout(() => { resolve({ outcome: "timeout", http_status: null }); controller.abort(); }, PTY_CLEANUP_TIMEOUT_MS);
        }),
      ]);
      cleanupDiagnostic = { ...result, requested_at: requestedAt, completed_at: new Date().toISOString() };
    } finally { if (timer) clearTimeout(timer); }
  })();
  if (input.signal?.aborted) {
    termination = "host_kill";
    hostKillRequested = true;
    await cleanup();
    throw failure();
  }

  phase = "connect";
  let ws: WebSocketLike;
  try {
    const query = input.pty ? "" : "?pty=0";
    ws = (deps.openWebSocket ?? defaultOpenWebSocket)(
      `${toWebSocketUrl(joinUrl(endpoint.httpUrl, `pty/${encodeURIComponent(processId)}/ws`))}${query}`, endpoint.headers,
    );
    ws.binaryType = "arraybuffer";
  } catch (error) {
    termination = "transport_error";
    websocketError = projectProcessError(error, secrets);
    await cleanup();
    throw failure();
  }

  const chunks: RuntimeProcessChunk[] = [];
  const waiters = new Set<() => void>();
  let done = false;
  let stdinClosed = false;
  let opened = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveOpen!: () => void;
  let rejectOpen!: (error: unknown) => void;
  const connected = new Promise<void>((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });
  const wake = () => { for (const waiter of waiters) waiter(); waiters.clear(); };
  const closeSocket = () => {
    if (closeRequested) return;
    closeRequested = true;
    try { ws.close(); } catch { /* local cleanup cannot replace the first terminal source */ }
  };
  const listeners: Array<["open" | "message" | "error" | "close", (event: PtyWebSocketEvent) => void]> = [];
  const onAbort = () => {
    if (done || termination) return;
    hostKillRequested = true;
    terminate("host_kill");
  };
  const finish = () => {
    if (done) return;
    done = true;
    if (connectTimer) clearTimeout(connectTimer);
    if (settleTimer) clearTimeout(settleTimer);
    input.signal?.removeEventListener("abort", onAbort);
    for (const [type, listener] of listeners) ws.removeEventListener?.(type, listener);
    if (termination === "process_exit") chunks.push({ type: "exit", exitCode: exitFrame!.exit_code! });
    // Freeze observations before local close. Disposal of a dead transport
    // is not a host close request that caused the termination.
    finalDiagnostic = diagnostic();
    closeSocket();
    wake();
    if (!opened) rejectOpen(failure());
  };
  const terminate = (source: RuntimeProcessDiagnostic["termination"]) => {
    if (done || termination) return;
    termination = source;
    disconnectedAt ??= nowMs();
    if (connectTimer) clearTimeout(connectTimer);
    settleTimer = setTimeout(finish, PTY_TERMINATION_OBSERVATION_MS);
  };
  const listen = (type: typeof listeners[number][0], listener: (event: PtyWebSocketEvent) => void) => {
    listeners.push([type, listener]); ws.addEventListener(type, listener);
  };
  // Install stream and termination listeners before awaiting open: execd may send
  // output/exit immediately in the same turn as the handshake event.
  listen("message", event => {
    if (done) return;
    const data = event.data;
    if (typeof data === "string") {
      let frame: ReturnType<typeof parsePtyTextFrame>;
      try { frame = parsePtyTextFrame(data); } catch { return; }
      if (frame.type === "exit" && !exitFrame) {
        exitFrame = { type: "exit", exit_code: frame.exitCode ?? null, valid: frame.exitCode !== undefined,
          observed_after_termination: termination !== undefined };
        terminate(frame.exitCode === undefined ? "protocol_error" : "process_exit");
      } else if (frame.type === "error" && serverError === undefined) {
        serverError = safeProcessDiagnosticText(frame.error, secrets);
        serverErrorCode = safeProcessDiagnosticText(frame.errorCode, secrets, 128);
        // execd also uses error frames for rejected control operations. Preserve
        // the reason without inventing process termination before exit/close.
      }
      return;
    }
    if (termination) return;
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : undefined;
    const chunk = bytes ? decodePtyBinary(bytes) : undefined;
    if (chunk) { chunks.push(chunk); wake(); }
  });
  listen("error", event => {
    if (done) return;
    websocketError ??= projectProcessError(event.error ?? { message: event.message ?? "WebSocket error" }, secrets);
    terminate("transport_error");
  });
  listen("close", event => {
    if (done) return;
    websocketClose ??= { code: Number.isInteger(event.code) ? event.code! : null,
      reason: safeProcessDiagnosticText(event.reason, secrets), was_clean: typeof event.wasClean === "boolean" ? event.wasClean : null };
    terminate("transport_closed");
  });
  listen("open", () => {
    if (done || termination || opened) return;
    opened = true;
    connectedAt = nowMs();
    phase = "stream";
    if (connectTimer) clearTimeout(connectTimer);
    input.signal?.removeEventListener("abort", onAbort);
    resolveOpen();
  });
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (!opened && !termination && input.signal?.aborted) onAbort();
  if (!opened && !termination) connectTimer = setTimeout(() => terminate("connect_timeout"), effectiveConnectTimeoutMs);
  try { await connected; }
  catch { await cleanup(); throw failure(); }

  return {
    id: processId,
    getTerminationDiagnostic: () => finalDiagnostic ? diagnostic() : undefined,
    getCleanupDiagnostic: () => cleanupDiagnostic ? { ...cleanupDiagnostic } : undefined,
    async write(data) {
      if (termination) {
        if (!done) await new Promise<void>(resolve => waiters.add(resolve));
        throw failure();
      }
      if (stdinClosed) throw new StdinClosedBeforeWriteError();
      try { ws.send(encodePtyStdin(data)); }
      catch (error) {
        websocketError ??= projectProcessError(error, secrets);
        terminate("transport_error");
        // Wait for accompanying close before exposing the immutable failure.
        if (!done) await new Promise<void>(resolve => waiters.add(resolve));
        throw failure();
      }
    },
    async closeStdin() {
      // execd has no stdin EOF frame. Only the terminal-result killer may stop it.
      stdinClosed = true;
    },
    async kill(caller: RuntimeKillCaller = "unspecified_host") {
      stdinClosed = true;
      if (!done) {
        hostKillRequested = true;
        hostKillCaller = caller;
        terminate("host_kill");
        try { ws.send(JSON.stringify({ type: "signal", signal: "SIGTERM" })); } catch { /* already closed */ }
        closeSocket();
        if (!done) await new Promise<void>(resolve => waiters.add(resolve));
      }
      await cleanup();
    },
    async resize(cols, rows) {
      if (!input.pty) throw new Error("TERMINAL_RESIZE_UNSUPPORTED");
      ws.send(JSON.stringify({ type: "resize", cols, rows }));
    },
    async *[Symbol.asyncIterator](): AsyncIterator<RuntimeProcessChunk> {
      const checkpoint = createRuntimeStreamCheckpoint();
      while (true) {
        await checkpoint();
        if (chunks.length) { yield chunks.shift()!; continue; }
        if (done) {
          if (termination !== "process_exit") throw failure();
          return;
        }
        await new Promise<void>(resolve => waiters.add(resolve));
      }
    },
  };
}
