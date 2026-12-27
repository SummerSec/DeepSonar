/**
 * Provider-neutral runtime substrate (#162 Phase 1).
 *
 * CLI adapters, runRealAgent, session archive and human inbox may only depend
 * on these types. Provider SDKs stay inside their own adapter modules.
 */
import type { RuntimeProcessDiagnostic, RuntimeCleanupDiagnostic, RuntimeKillCaller } from "./runtime-process-diagnostic.js";

export type RuntimeProcessChunk =
  | { type: "stdout"; chunk: string }
  | { type: "stderr"; chunk: string }
  | { type: "exit"; exitCode: number };

export interface RuntimeCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RuntimeRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** 仅限无副作用的只读探测/探活命令显式开启瞬态代理重试；默认 false（fail closed）。 */
  idempotent?: boolean;
}

export interface RuntimeAsyncRunOptions extends RuntimeRunOptions {
  pty?: boolean;
  /** Host-only redaction inputs; never serialize into command, env or provider HTTP input. */
  diagnosticSecrets?: readonly string[];
  /** 仅作用于建连/握手阶段，用于收紧单次建连等待超时（不得放宽适配器默认上限）。 */
  connectTimeoutMs?: number;
  /** 仅作用于建连/握手阶段，用于在外层预算到期时取消在途建连与重试退避。 */
  signal?: AbortSignal;
}

export const STDIN_CLOSED_BEFORE_WRITE_CODE = "STDIN_CLOSED_BEFORE_WRITE" as const;

const STDIN_CLOSED_BEFORE_WRITE_BRANDS = new WeakSet<object>();

/**
 * 宿主本地写前证明：在任何字节交给底层传输或 WebSocket 之前，进程 stdin 已关闭。
 * 严禁在写入 I/O 启动后再构造或抛出此错误。
 */
export class StdinClosedBeforeWriteError extends Error {
  readonly code = STDIN_CLOSED_BEFORE_WRITE_CODE;
  readonly externalEffect = false as const;

  constructor(message = "agent stdin 已关闭，无法追加消息") {
    super(message);
    this.name = "StdinClosedBeforeWriteError";
    STDIN_CLOSED_BEFORE_WRITE_BRANDS.add(this);
  }
}

export function isStdinClosedBeforeWriteError(error: unknown): error is StdinClosedBeforeWriteError {
  return error instanceof StdinClosedBeforeWriteError && STDIN_CLOSED_BEFORE_WRITE_BRANDS.has(error);
}

export interface RuntimeProcess extends AsyncIterable<RuntimeProcessChunk> {
  readonly id?: string;
  getTerminationDiagnostic?(): RuntimeProcessDiagnostic | undefined;
  getCleanupDiagnostic?(): RuntimeCleanupDiagnostic | undefined;
  write(data: string): Promise<void>;
  closeStdin(): Promise<void>;
  kill(caller?: RuntimeKillCaller): Promise<void>;
  readonly stdinClosed: boolean;
  resize?(cols: number, rows: number): Promise<void>;
}

export interface RuntimeHost {
  run(command: string, options?: RuntimeRunOptions): Promise<RuntimeCommandResult>;
  runAsync(command: string, options?: RuntimeAsyncRunOptions): Promise<RuntimeProcess>;
  /** 可选：批量创建 /workspace 下的父目录并缓存，避免逐文件重复执行 mkdir -p。 */
  ensureDirectories?(dirs: readonly string[]): Promise<void>;
  uploadFile(content: string | Buffer, destPath: string): Promise<void>;
  readWorkspaceFile(filePath: string, maxBytes: number): Promise<Buffer>;
  writeHumanInboxFile(filePath: string, bytes: Buffer): Promise<void>;
}

export interface RuntimeResource {
  resourceId: string;
  jobId: string;
  attemptId: string;
  state?: string;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function assertWorkspaceWritePath(filePath: string): string {
  const normalized = filePath.startsWith("/")
    ? filePath.replace(/\/{2,}/g, "/").replace(/\/\.\//g, "/")
    : filePath;
  if (
    !normalized.startsWith("/workspace/") ||
    normalized !== filePath ||
    normalized.includes("/../") ||
    /(?:^|\/)\.\.(?:\/|$)/.test(normalized) ||
    normalized.includes("\0")
  ) {
    throw new Error(`拒绝写入 workspace 之外的动态文件: ${filePath}`);
  }
  return normalized;
}
