/**
 * #871 A：可恢复的数据库锁冲突（死锁 / 序列化失败 / 锁超时）在**安全事务边界**
 * 有界重试。
 *
 * 安全边界指的是：被重试的事务若尚未提交，就没有任何外部副作用可被重复执行。
 * 网关的 admission 事务（`sql.begin(admitGatewayRequest)`，内含 `beginEffect`）
 * 正是这样的边界——它在向上游发出请求之前完成，回滚后计数器与 effect 一起消失，
 * 因此重试不会重复计费、不会重复发送模型请求，也不会绕过 unknown effect 的规则。
 * 已经发出外部请求之后的重试不在本模块范围内。
 */
import { inc } from "./metrics.js";

export const DB_CONFLICT_MAX_ATTEMPTS = 3;
/** 冲突退避基数（毫秒）；第 n 次冲突等待 base * 2^(n-1)。 */
export const DB_CONFLICT_BACKOFF_MS = 25;

/** 可恢复的数据库冲突：死锁、序列化失败、锁超时（含 NOWAIT/跳过锁定的等待失败）。 */
export function isRetryableDatabaseConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; cause?: unknown };
  const code = typeof record.code === "string" ? record.code : null;
  if (code === "40P01" || code === "40001" || code === "55P03") return true;
  // postgres.js 有时把驱动错误挂在 cause 上（例如包裹过的连接错误）。
  return record.cause ? isRetryableDatabaseConflict(record.cause) : false;
}

export type DatabaseConflictContext = {
  jobId?: string | null;
  attemptId?: string | null;
  canvasId?: string | null;
};

export type DatabaseConflictRetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onConflict?: (error: unknown, attempt: number) => void;
  context?: DatabaseConflictContext;
};

export class DatabaseConflictExhaustedError extends Error {
  readonly code = "DATABASE_CONFLICT_EXHAUSTED" as const;
  readonly attempts: number;
  readonly cause: unknown;

  constructor(attempts: number, cause: unknown) {
    super(`数据库锁冲突在 ${attempts} 次尝试后仍未恢复`);
    this.name = "DatabaseConflictExhaustedError";
    this.attempts = attempts;
    this.cause = cause;
  }
}

/** 只有安全事务边界抛出的耗尽异常能证明回滚；裸 SQLSTATE 和同名错误码都不授权重试。 */
export function findDatabaseConflictExhaustedError(error: unknown): DatabaseConflictExhaustedError | undefined {
  const seen = new Set<object>();
  while (error && typeof error === "object" && !seen.has(error)) {
    if (error instanceof DatabaseConflictExhaustedError) return error;
    seen.add(error);
    error = "cause" in error ? error.cause : undefined;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 执行一个事务并在可恢复冲突上有界重试。
 *
 * - 只有 `isRetryableDatabaseConflict` 认定的错误才重试，其余立即抛出；
 * - 重试次数用尽时抛出 `DatabaseConflictExhaustedError`，调用方据此返回稳定错误码，
 *   而不是把它当作模型/Agent 语义失败；
 * - 每次冲突都通过 `onConflict` 汇报，供指标与日志关联 attempt/canvas。
 */
export async function withDatabaseConflictRetry<T>(
  run: (attempt: number) => Promise<T>,
  options: DatabaseConflictRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? DB_CONFLICT_MAX_ATTEMPTS));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DB_CONFLICT_BACKOFF_MS);
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      if (!isRetryableDatabaseConflict(error)) throw error;
      lastError = error;
      options.onConflict?.(error, attempt);
      if (attempt === attempts) break;
      if (baseDelayMs > 0) await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw new DatabaseConflictExhaustedError(attempts, lastError);
}

const SQLSTATE_LABEL_CODES = new Set(["40P01", "40001", "55P03"]);

/**
 * #1314：把数据库冲突的原始报错（含 PID/事务号）收敛成平台稳定摘要。
 * 现场 `jobs.error` 曾原样写入 `deadlock detected (40P01; Process ... waits for ShareLock ...)`，
 * 既有内部标识也有实现细节，运维无法据此判断「有没有留下外部效果」。
 */
const DB_CONFLICT_SUMMARIES: ReadonlyMap<string, string> = new Map([
  ["40P01", "数据库冲突：死锁（40P01），受影响的数据库操作未提交"],
  ["40001", "数据库冲突：序列化失败（40001），受影响的数据库操作未提交"],
  ["55P03", "数据库冲突：锁不可用（55P03），受影响的数据库操作未提交"],
]);

/**
 * 只按可信 SQLSTATE 定位类别（显式 Map，避免继承属性被当成摘要）。
 * SQLSTATE 仅证明受影响的数据库操作没完成，不证明整个 Job 没有外部效果，也不构成重试许可。
 */
export function databaseConflictSummary(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") {
      const summary = DB_CONFLICT_SUMMARIES.get(code);
      if (summary) return summary;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** 内部标识（PID、事务号）——只脱敏，不据此改写错误类别。 */
const DRIVER_IDENTIFIER_RE = /\b(Process|transaction|PID)\s+\d+\b/giu;

/**
 * 终态用户可见文案的唯一出口。
 * - 有可信 SQLSTATE：给出稳定类别；
 * - 没有可信类别：只把内部标识脱敏，**不**臆测成 40P01。
 */
export function sanitizeTerminalMessage(message: string, error: unknown): string {
  const summary = databaseConflictSummary(error);
  if (summary) return summary;
  return message.replace(DRIVER_IDENTIFIER_RE, (_match, word: string) => `${word} N`);
}

export function conflictSqlstateLabel(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && SQLSTATE_LABEL_CODES.has(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return "unknown";
}

function compactConflictContext(context?: DatabaseConflictContext): Record<string, string> {
  if (!context) return {};
  const fields: Record<string, string> = {};
  if (context.jobId) fields.jobId = context.jobId;
  if (context.attemptId) fields.attemptId = context.attemptId;
  if (context.canvasId) fields.canvasId = context.canvasId;
  return fields;
}

/**
 * #945：给具体事务入口用的一层包装。
 *
 * 行为与 `withDatabaseConflictRetry` 完全一致（同一个重试器、同一套退避），
 * 额外做两件事：把 `{operation, code}` 写进现有指标，并保证耗尽时抛出的是
 * `DatabaseConflictExhaustedError`（可诊断、不污染成 PostgresError 原文）。
 *
 * 新增模块而不是另建重试器：仓库已经有一套有界重试（#871），一个系统只应该有
 * 一个重试语义；此处只是把它接到此前漏接的事务入口上。
 */
export async function withOperationConflictRetry<T>(
  operation: string,
  run: (attempt: number) => Promise<T>,
  options: DatabaseConflictRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? DB_CONFLICT_MAX_ATTEMPTS));
  const contextFields = compactConflictContext(options.context);
  return withDatabaseConflictRetry(run, {
    ...options,
    onConflict(error, attempt) {
      const labels = { operation, code: conflictSqlstateLabel(error) };
      inc("deepsonar_database_conflict_retries_total", labels);
      const exhausted = attempt === attempts;
      if (exhausted) inc("deepsonar_database_conflict_exhausted_total", labels);
      console.warn("[db-conflict] recoverable conflict", { ...labels, attempt, exhausted, ...contextFields });
      options.onConflict?.(error, attempt);
    },
  });
}
