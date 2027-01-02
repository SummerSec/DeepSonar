/**
 * Live @alibaba-group/opensandbox binding. Provider types stay in this module.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  ConnectionConfig,
  DEFAULT_EXECD_PORT,
  Sandbox,
  SandboxManager,
} from "@alibaba-group/opensandbox";
import { WebSocket as UndiciWebSocket } from "undici";
import { readOpenSandboxSecurity, validSandboxId } from "./opensandbox-security.js";
import { DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS, type OpenSandboxClient, type OpenSandboxConnection, type OpenSandboxCreateInput, type OpenSandboxSession } from "./opensandbox.js";
import { OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META, OPENSANDBOX_SDK_VERSION, assertOpenSandboxSdkVersion } from "./opensandbox-version.js";
import { openOpenSandboxPtyWithConnectRetry } from "./opensandbox-pty.js";
import { shellQuote } from "./runtime-host.js";

export function installedOpenSandboxSdkVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve("@alibaba-group/opensandbox")));
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string };
      if (pkg.name === "@alibaba-group/opensandbox" && pkg.version) return pkg.version;
    } catch {
      /* walk up from dist/ */
    }
    dir = dirname(dir);
  }
  throw new Error("OPENSANDBOX_SDK_VERSION_UNREADABLE");
}

export function assertOpenSandboxSdkPin(sdk: string): string {
  const pinned = assertOpenSandboxSdkVersion(sdk);
  const installed = installedOpenSandboxSdkVersion();
  if (pinned !== installed) {
    throw new Error(`OPENSANDBOX_SDK_PIN_MISMATCH: pinned ${pinned}, installed ${installed}`);
  }
  return pinned;
}

function connectionConfig(connection: OpenSandboxConnection): ConnectionConfig {
  return new ConnectionConfig({
    domain: connection.domain,
    apiKey: connection.apiKey || undefined,
    protocol: connection.protocol ?? "http",
    useServerProxy: connection.useServerProxy ?? true,
    disableMetrics: true,
    // Scheduler owns recovery; do not silently replay SDK requests.
    wakeRetryEnabled: false,
    requestTimeoutSeconds: 180,
  });
}

function ptyHeaders(connection: OpenSandboxConnection, extra?: Record<string, string>): Record<string, string> {
  const headers = { ...extra };
  if (connection.apiKey && !headers["OPEN-SANDBOX-API-KEY"]) {
    headers["OPEN-SANDBOX-API-KEY"] = connection.apiKey;
  }
  return headers;
}

export type OpenSandboxSdkOperation =
  | "create"
  | "connect"
  | "destroy"
  | "list"
  | "run"
  | "writeFile"
  | "readFile"
  | "getState"
  | "kill";

const SDK_REDIRECT_CHAIN_TIMEOUT_RE = /Redirect chain timed out\s*\(\s*overallTimeoutMs\s*=\s*(\d+)\s*\)/i;

function findSdkRedirectChainTimeoutMs(error: unknown): number | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 4 && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    const message = typeof current === "string"
      ? current
      : typeof current === "object" && "message" in current
        ? String((current as { message?: unknown }).message ?? "")
        : "";
    const match = SDK_REDIRECT_CHAIN_TIMEOUT_RE.exec(message);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

/**
 * Upstream `@alibaba-group/opensandbox` wraps every fetch (even hop 0 with zero redirects)
 * in `redirectFetch.ts` with a single `overallTimeoutMs` timer whose abort message is
 * hardcoded as `Redirect chain timed out (overallTimeoutMs=...)`. Rewrite it into a
 * truthful operation-level timeout message while preserving the raw error as `cause`.
 */
export function normalizeOpenSandboxSdkError(
  error: unknown,
  operation: OpenSandboxSdkOperation,
): unknown {
  const timeoutMs = findSdkRedirectChainTimeoutMs(error);
  if (timeoutMs == null) return error;
  const timeoutSec = timeoutMs % 1000 === 0 ? String(timeoutMs / 1000) : (timeoutMs / 1000).toFixed(1);
  const hint = operation === "create"
    ? " — OpenSandbox server may be synchronously pulling an uncached sandbox/execd/egress image or blocked on Docker"
    : "";
  return new Error(
    `OpenSandbox ${operation} request timed out after ${timeoutSec}s (SDK overallTimeoutMs=${timeoutMs}; not an HTTP redirect${hint})`,
    { cause: error },
  );
}

export function isOpenSandboxGoneError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "statusCode" in error ? Number((error as { statusCode?: number }).statusCode) : 0;
  const nested = "error" in error && error.error && typeof error.error === "object"
    ? `${(error.error as { code?: string }).code ?? ""} ${(error.error as { message?: string }).message ?? ""}`
    : "";
  const ownMessage = "message" in error ? String((error as { message?: unknown }).message ?? "") : "";
  const text = `${nested} ${ownMessage}`;
  return status === 404 || status === 409
    || /SANDBOX_NOT_FOUND|already in progress/i.test(text);
}

export function joinCommandLogText(items?: Array<{ text?: string }>): string {
  const parts = (items ?? []).map((item) => item.text ?? "");
  if (parts.length === 0) return "";
  // execd /command 把每一行做成独立 log item，且 text 不含换行。
  if (parts.every((part) => !part.includes("\n"))) return parts.join("\n");
  return parts.join("");
}

export function commandWithEnv(command: string, env?: Record<string, string>): string {
  if (!env || Object.keys(env).length === 0) return command;
  const assigns = Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`).join(" ");
  return `env ${assigns} sh -c ${shellQuote(command)}`;
}


/** Transient execd/proxy failures under rootless hostfwd / ingress churn (#548). */
export const TRANSIENT_UPLOAD_RE =
  /Upload failed\s*\(\s*status\s*=\s*5\d\d\s*\)|UNEXPECTED_RESPONSE|BACKEND_RESPONSE_FAILED|BACKEND_CONNECTION_FAILED|OPENSANDBOX_COMMAND_TRANSPORT_TIMEOUT|Server disconnected without sending a response|An internal error occurred in the proxy|websocket proxy failure|ECONNRESET|EPIPE|socket hang up/i;

export type OpenSandboxUploadFaultKind = "none" | "transient" | "persistent_signal";

function openSandboxUploadErrorText(error: unknown): string {
  if (error == null) return "";
  if (typeof error !== "object") return String(error);
  const value = error as Record<string, unknown>;
  const nested = value.error && typeof value.error === "object"
    ? `${(value.error as { code?: string }).code ?? ""} ${(value.error as { message?: string }).message ?? ""}`
    : "";
  return [
    "message" in value ? String(value.message ?? "") : "",
    "code" in value ? String(value.code ?? "") : "",
    nested,
    "statusCode" in value ? String(value.statusCode ?? "") : "",
    "status" in value ? String(value.status ?? "") : "",
  ].join(" ");
}

export function isTransientOpenSandboxProxyError(error: unknown): boolean {
  if (error == null) return false;
  if (typeof error !== "object") return TRANSIENT_UPLOAD_RE.test(String(error));
  const value = error as Record<string, unknown>;
  const text = openSandboxUploadErrorText(error);
  if (TRANSIENT_UPLOAD_RE.test(text)) return true;
  const status = Number(value.statusCode ?? value.status ?? 0);
  // Proxy/execd 5xx without a permanent auth/not-found code.
  if (status === 502 || status === 503 || status === 504) return true;
  if (status === 500 && /Upload failed|UNEXPECTED_RESPONSE|proxy|disconnected/i.test(text)) return true;
  return false;
}

export function isTransientOpenSandboxUploadError(error: unknown): boolean {
  return isTransientOpenSandboxProxyError(error);
}

/**
 * Job/circuit-level classifier (#605).
 * - transient: matches #548 upload/proxy 5xx (still eligible for writeFilesWithRetry)
 * - persistent_signal: same signature after per-call retries are exhausted (feed the circuit breaker)
 * - none: not an upload-channel fault
 */
export function classifyOpenSandboxUploadFault(
  error: unknown,
  options?: { retriesExhausted?: boolean },
): OpenSandboxUploadFaultKind {
  if (!isTransientOpenSandboxUploadError(error)) return "none";
  return options?.retriesExhausted ? "persistent_signal" : "transient";
}

/** Message-form helper for job.error strings already persisted. */
export function isOpenSandboxUploadFailureMessage(message: string): boolean {
  return TRANSIENT_UPLOAD_RE.test(message);
}

const UPLOAD_RETRY_ATTEMPTS = 3;
const UPLOAD_RETRY_BASE_DELAY_MS = 150;

async function sleepMs(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

export type WriteFilesWithRetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Called after a transient upload fault is classified and before the backoff sleep / next attempt.
   * Used to recycle a corrupted undici keep-alive dispatcher (#609).
   */
  onTransientRetry?: () => Promise<void>;
};

export async function runCommandWithRetry<T>(
  runCommand: () => Promise<T>,
  options?: WriteFilesWithRetryOptions,
): Promise<T> {
  const attempts = Math.max(1, options?.attempts ?? UPLOAD_RETRY_ATTEMPTS);
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? UPLOAD_RETRY_BASE_DELAY_MS);
  const sleep = options?.sleep ?? sleepMs;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await runCommand();
    } catch (error) {
      lastError = error;
      if (!isTransientOpenSandboxProxyError(error) || attempt >= attempts) throw error;
      if (options?.onTransientRetry) await options.onTransientRetry();
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastError;
}

export async function writeFilesWithRetry(
  writeFiles: (files: Array<{ path: string; data: string | Buffer }>) => Promise<unknown>,
  files: Array<{ path: string; data: string | Buffer }>,
  options?: WriteFilesWithRetryOptions,
): Promise<void> {
  await runCommandWithRetry(() => writeFiles(files), options);
}

/**
 * Extra grace period added on top of execd's command timeout for the client-side
 * SSE AbortSignal so a hung proxy stream cannot block lease heartbeats indefinitely.
 */
export const COMMAND_TRANSPORT_TIMEOUT_GRACE_MS = 5_000;

export interface RecycleSandboxTransportState {
  sandbox: Sandbox;
  recycling?: Promise<void>;
}

/**
 * Refresh the local SDK transport after a transient upload/proxy 5xx (#609).
 *
 * SDK `closeTransport()` closes the undici Agent but does NOT clear
 * `_transportInitialized` / the closed dispatcher reference, so the next
 * attempt must use a brand-new `ConnectionConfig` + `Sandbox.connect`.
 * Connect the replacement FIRST (with `skipHealthCheck: true`) and close the
 * previous transport ONLY after `current.sandbox` is swapped, so a transient
 * reconnect failure never bricks the cached session with a closed dispatcher.
 * Concurrent callers share a single in-flight recycle.
 * Does not kill the remote sandbox lifecycle — only replaces local adapters.
 */
export async function recycleSandboxTransport(
  current: RecycleSandboxTransportState,
  connection: OpenSandboxConnection,
  connect: typeof Sandbox.connect = Sandbox.connect,
): Promise<void> {
  if (current.recycling) return current.recycling;
  const run = (async () => {
    const previous = current.sandbox;
    const next = await connect({
      sandboxId: previous.id,
      connectionConfig: connectionConfig(connection),
      skipHealthCheck: true,
    });
    current.sandbox = next;
    await previous.connectionConfig.closeTransport().catch(() => undefined);
  })();
  current.recycling = run;
  try {
    await run;
  } finally {
    if (current.recycling === run) current.recycling = undefined;
  }
}

export function commandTransportTimeoutMs(
  timeoutMs: number | undefined,
  graceMs: number = COMMAND_TRANSPORT_TIMEOUT_GRACE_MS,
): number | undefined {
  if (timeoutMs == null || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  const commandTimeoutMs = Math.max(1, Math.ceil(timeoutMs / 1000)) * 1000;
  return commandTimeoutMs + Math.max(0, graceMs);
}

function wrapSandbox(sandbox: Sandbox, connection: OpenSandboxConnection): OpenSandboxSession {
  const current: RecycleSandboxTransportState = { sandbox };

  const onTransientUploadRetry = () => recycleSandboxTransport(current, connection);

  return {
    id: sandbox.id,
    async inspectSecurity(backend, signal) {
      if (connection.securityBackend !== backend) return undefined;
      return readOpenSandboxSecurity(sandbox.id, backend, signal);
    },
    async run(command, options) {
      let cmd = command;
      if (options?.stdin) {
        const tmp = `/tmp/deepsonar-stdin-${randomUUID()}`;
        try {
          await writeFilesWithRetry(
            (files) => current.sandbox.files.writeFiles(files),
            [{ path: tmp, data: options.stdin }],
            { onTransientRetry: onTransientUploadRetry },
          );
        } catch (error) {
          throw normalizeOpenSandboxSdkError(error, "writeFile");
        }
        cmd = `sh -c ${shellQuote(command)} < ${shellQuote(tmp)}`;
      }
      try {
        const execute = async () => {
          const transportTimeoutMs = commandTransportTimeoutMs(options?.timeoutMs);
          const runOpts = {
            workingDirectory: options?.cwd,
            timeoutSeconds: options?.timeoutMs != null ? Math.max(1, Math.ceil(options.timeoutMs / 1000)) : undefined,
            envs: options?.env,
            ...(options?.uid != null ? { uid: options.uid, gid: options.gid ?? 0 } : {}),
          };
          if (transportTimeoutMs === undefined) {
            return current.sandbox.commands.run(cmd, runOpts);
          }
          const controller = new AbortController();
          const timer = setTimeout(
            () => controller.abort(new Error(`OPENSANDBOX_COMMAND_TRANSPORT_TIMEOUT after ${transportTimeoutMs}ms`)),
            transportTimeoutMs,
          );
          try {
            return await current.sandbox.commands.run(cmd, runOpts, undefined, controller.signal);
          } finally {
            clearTimeout(timer);
          }
        };
        // 仅显式标记 idempotent: true 的只读探测命令允许瞬态代理重试；其余命令 fail closed。
        const execution = options?.idempotent === true
          ? await runCommandWithRetry(execute, { onTransientRetry: onTransientUploadRetry })
          : await execute();
        return {
          exitCode: execution.exitCode ?? (execution.error ? 1 : 0),
          stdout: joinCommandLogText(execution.logs.stdout),
          stderr: joinCommandLogText(execution.logs.stderr),
        };
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "run");
      }
    },
    async runAsync(command, options) {
      const live = current.sandbox;
      let endpoint;
      try {
        endpoint = await live.getEndpoint(DEFAULT_EXECD_PORT);
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "connect");
      }
      const headers = ptyHeaders(connection, endpoint.headers);
      return openOpenSandboxPtyWithConnectRetry({
        httpUrl: `${live.connectionConfig.protocol}://${endpoint.endpoint}`,
        headers,
      }, {
        cwd: options?.cwd ?? "/workspace",
        command: commandWithEnv(command, options?.env),
        pty: Boolean(options?.pty),
        diagnosticSecrets: [...(options?.diagnosticSecrets ?? []), ...Object.entries(options?.env ?? {})
          .filter(([key]) => /token|secret|api_?key|password|authorization|cookie|credential/iu.test(key))
          .map(([, value]) => value)],
        ...(options?.connectTimeoutMs !== undefined ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }, {
        openWebSocket: (url, wsHeaders) => new UndiciWebSocket(url, { headers: wsHeaders }) as unknown as import("./opensandbox-pty.js").WebSocketLike,
      });
    },
    async writeFile(destPath, content) {
      try {
        await writeFilesWithRetry(
          (files) => current.sandbox.files.writeFiles(files),
          [{ path: destPath, data: content }],
          { onTransientRetry: onTransientUploadRetry },
        );
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "writeFile");
      }
    },
    async readFile(filePath) {
      try {
        return Buffer.from(await current.sandbox.files.readBytes(filePath));
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "readFile");
      }
    },
    async getState() {
      try {
        return (await current.sandbox.getInfo()).status.state;
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "getState");
      }
    },
    kill: async () => {
      try {
        await current.sandbox.kill();
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "kill");
      }
    },
    close: () => current.sandbox.close(),
  };
}

export function createSdkOpenSandboxClient(connection: OpenSandboxConnection): OpenSandboxClient {
  const pin = assertOpenSandboxSdkPin(connection.pin?.sdk ?? OPENSANDBOX_SDK_VERSION);
  void pin;
  // 保持单例未初始化，由 SDK 克隆并持有每次操作的传输对象。
  // Pre-initializing it would make create/connect/manager borrow a caller-owned pool.
  const config = connectionConfig(connection);
  return {
    async create(input: OpenSandboxCreateInput) {
      let sandbox: Sandbox;
      try {
        sandbox = await Sandbox.create({
          connectionConfig: config,
          image: input.image,
          env: input.env,
          metadata: input.metadata,
          resource: input.resource,
          timeoutSeconds: input.timeoutSeconds ?? null,
          networkPolicy: input.networkPolicy,
          volumes: input.volumes,
          ...(input.platform ? { platform: input.platform } : {}),
          // Forward caller extensions only. Isolation is a Kubernetes create
          // request; forcing it here would grant CAP_SYS_ADMIN on Docker too.
          ...(input.extensions ? { extensions: input.extensions } : {}),
          skipHealthCheck: false,
          readyTimeoutSeconds: input.readyTimeoutSeconds ?? DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS,
        });
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "create");
      }
      if (input.signal?.aborted) {
        if (validSandboxId(sandbox.id)) await sandbox.kill().catch(() => undefined);
        await sandbox.close().catch(() => undefined);
        throw new Error("provision 已取消");
      }
      return wrapSandbox(sandbox, connection);
    },
    async connect(id) {
      try {
        return wrapSandbox(await Sandbox.connect({ connectionConfig: config, sandboxId: id }), connection);
      } catch {
        return undefined;
      }
    },
    async destroy(id) {
      const manager = SandboxManager.create({ connectionConfig: config });
      try {
        await manager.killSandbox(id);
      } catch (error) {
        if (!isOpenSandboxGoneError(error)) throw normalizeOpenSandboxSdkError(error, "destroy");
      } finally {
        await manager.close().catch(() => undefined);
      }
    },
    async list(filter) {
      const manager = SandboxManager.create({ connectionConfig: config });
      try {
        const items = [];
        let page = 1;
        for (;;) {
          const result = await manager.listSandboxInfos({
            metadata: {
              ...(filter?.jobId ? { [OPENSANDBOX_JOB_META]: filter.jobId } : {}),
              ...(filter?.attemptId ? { [OPENSANDBOX_ATTEMPT_META]: filter.attemptId } : {}),
            },
            page,
            pageSize: 100,
          });
          items.push(...result.items);
          if (!result.pagination?.hasNextPage) break;
          page += 1;
        }
        return items.map((item) => ({
          resourceId: item.id,
          jobId: item.metadata?.[OPENSANDBOX_JOB_META] ?? "",
          attemptId: item.metadata?.[OPENSANDBOX_ATTEMPT_META] ?? "",
          state: item.status.state,
        }));
      } catch (error) {
        throw normalizeOpenSandboxSdkError(error, "list");
      } finally {
        await manager.close().catch(() => undefined);
      }
    },
    async listOnCreateHost(filter) {
      return this.list(filter);
    },
    async recordAdoptedLease() {
      return true;
    },
    async verifyAbsent(filter) {
      const items = await this.list(filter);
      return items.length === 0;
    },
  };
}
