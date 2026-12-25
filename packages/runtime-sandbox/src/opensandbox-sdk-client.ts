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

export type OpenSandboxSdkErrorContext = "create" | "connect" | "destroy" | "list";

const REDIRECT_TIMEOUT_RE = /Redirect chain timed out(?:\s*\(overallTimeoutMs=([^)\s]+)\))?/i;
const OVERALL_TIMEOUT_MS_RE = /\boverallTimeoutMs=(\d+)\b/i;

/**
 * 上游 @alibaba-group/opensandbox 把所有 fetch 请求包在 overallTimeoutMs 定时器里，
 * 即使 0 次重定向，超时仍固定抛出 "Redirect chain timed out (overallTimeoutMs=...)"。
 * 这里仅改写为明确「结果未确认」的超时提示，不推断未创建、可重试或可删除；
 * 保留 timed out、overallTimeoutMs=... 与原始 cause，且不泄露请求 URL 或凭据头。
 */
export function normalizeOpenSandboxSdkError(
  error: unknown,
  context: OpenSandboxSdkErrorContext = "create",
): unknown {
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  const match = REDIRECT_TIMEOUT_RE.exec(rawMessage);
  const overallMatch = OVERALL_TIMEOUT_MS_RE.exec(rawMessage);
  if (!match && !overallMatch) return error;
  const rawMs = match?.[1] ?? overallMatch?.[1] ?? "";
  const timeoutMs = /^\d+$/.test(rawMs) ? rawMs : "unknown";
  const message = context === "create"
    ? `OpenSandbox create request timed out (overallTimeoutMs=${timeoutMs}); outcome is unconfirmed (do not assume sandbox was not created or is safe to retry/delete). Check whether OpenSandbox is synchronously pulling an uncached image (server/execd/egress), blocked on Docker, or experiencing a redirect timeout.`
    : `OpenSandbox ${context} request timed out (overallTimeoutMs=${timeoutMs}); outcome is unconfirmed. Check OpenSandbox server responsiveness or redirect timeout.`;
  const normalized = new Error(message, { cause: error });
  if (error && typeof error === "object") {
    const source = error as { name?: unknown; code?: unknown; statusCode?: unknown; error?: unknown };
    if (typeof source.name === "string" && source.name) normalized.name = source.name;
    if ("code" in source) Object.assign(normalized, { code: source.code });
    if ("statusCode" in source) Object.assign(normalized, { statusCode: source.statusCode });
    if ("error" in source) Object.assign(normalized, { error: source.error });
  }
  return normalized;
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


/** Transient execd/proxy upload failures under rootless hostfwd / ingress churn (#548). */
export const TRANSIENT_UPLOAD_RE =
  /Upload failed\s*\(\s*status\s*=\s*5\d\d\s*\)|UNEXPECTED_RESPONSE|Server disconnected without sending a response|An internal error occurred in the proxy|websocket proxy failure|ECONNRESET|EPIPE|socket hang up/i;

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

export function isTransientOpenSandboxUploadError(error: unknown): boolean {
  if (error == null) return false;
  if (typeof error !== "object") return TRANSIENT_UPLOAD_RE.test(String(error));
  const value = error as Record<string, unknown>;
  const text = openSandboxUploadErrorText(error);
  if (TRANSIENT_UPLOAD_RE.test(text)) return true;
  const status = Number(value.statusCode ?? value.status ?? 0);
  // Multipart upload 5xx without a permanent auth/not-found code.
  if (status === 502 || status === 503 || status === 504) return true;
  if (status === 500 && /Upload failed|UNEXPECTED_RESPONSE|proxy|disconnected/i.test(text)) return true;
  return false;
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

export async function writeFilesWithRetry(
  writeFiles: (files: Array<{ path: string; data: string | Buffer }>) => Promise<unknown>,
  files: Array<{ path: string; data: string | Buffer }>,
  options?: WriteFilesWithRetryOptions,
): Promise<void> {
  const attempts = Math.max(1, options?.attempts ?? UPLOAD_RETRY_ATTEMPTS);
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? UPLOAD_RETRY_BASE_DELAY_MS);
  const sleep = options?.sleep ?? sleepMs;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await writeFiles(files);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransientOpenSandboxUploadError(error) || attempt >= attempts) throw error;
      // Recycle local transport before sleeping so the next attempt uses a fresh dispatcher.
      if (options?.onTransientRetry) await options.onTransientRetry();
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastError;
}

/**
 * Refresh the local SDK transport after a transient upload 5xx (#609).
 *
 * SDK `closeTransport()` closes the undici Agent but does NOT clear
 * `_transportInitialized` / the closed dispatcher reference, so the next
 * attempt must use a brand-new `ConnectionConfig` + `Sandbox.connect`.
 * Does not kill the remote sandbox lifecycle — only replaces local adapters.
 */
async function recycleSandboxTransport(
  current: { sandbox: Sandbox },
  connection: OpenSandboxConnection,
): Promise<void> {
  const previous = current.sandbox;
  await previous.connectionConfig.closeTransport().catch(() => undefined);
  current.sandbox = await Sandbox.connect({
    sandboxId: previous.id,
    connectionConfig: connectionConfig(connection),
  });
}

function wrapSandbox(sandbox: Sandbox, connection: OpenSandboxConnection): OpenSandboxSession {
  const current = { sandbox };

  const onTransientUploadRetry = () => recycleSandboxTransport(current, connection);

  return {
    id: sandbox.id,
    async run(command, options) {
      let cmd = command;
      if (options?.stdin) {
        const tmp = `/tmp/deepsonar-stdin-${randomUUID()}`;
        await writeFilesWithRetry(
          (files) => current.sandbox.files.writeFiles(files),
          [{ path: tmp, data: options.stdin }],
          { onTransientRetry: onTransientUploadRetry },
        );
        cmd = `sh -c ${shellQuote(command)} < ${shellQuote(tmp)}`;
      }
      const execution = await current.sandbox.commands.run(cmd, {
        workingDirectory: options?.cwd,
        timeoutSeconds: options?.timeoutMs != null ? Math.max(1, Math.ceil(options.timeoutMs / 1000)) : undefined,
        envs: options?.env,
        ...(options?.uid != null ? { uid: options.uid, gid: options.gid ?? 0 } : {}),
      });
      return {
        exitCode: execution.exitCode ?? (execution.error ? 1 : 0),
        stdout: joinCommandLogText(execution.logs.stdout),
        stderr: joinCommandLogText(execution.logs.stderr),
      };
    },
    async runAsync(command, options) {
      const live = current.sandbox;
      const endpoint = await live.getEndpoint(DEFAULT_EXECD_PORT);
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
      }, {
        openWebSocket: (url, wsHeaders) => new UndiciWebSocket(url, { headers: wsHeaders }) as unknown as import("./opensandbox-pty.js").WebSocketLike,
      });
    },
    async writeFile(destPath, content) {
      await writeFilesWithRetry(
        (files) => current.sandbox.files.writeFiles(files),
        [{ path: destPath, data: content }],
        { onTransientRetry: onTransientUploadRetry },
      );
    },
    async readFile(filePath) {
      return Buffer.from(await current.sandbox.files.readBytes(filePath));
    },
    async getState() {
      return (await current.sandbox.getInfo()).status.state;
    },
    kill: () => current.sandbox.kill(),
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
        await sandbox.kill().catch(() => undefined);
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
    async verifyAbsent(filter) {
      const items = await this.list(filter);
      return items.length === 0;
    },
  };
}
