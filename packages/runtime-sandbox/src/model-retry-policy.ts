/**
 * #1476：模型请求重试次数是唯一来源的配置项。
 *
 * Pi 扩展与 DSH profile 都从这里读，不允许各自读各自的环境变量：
 * - 默认 30 次总尝试（`DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS`）；
 * - 非法值（负数、非整数、超过上限）按默认值处理，并记一次可观测告警，
 *   不让执行因此直接失败；
 * - 这里只给「次数」。哪些错误允许重试、重试要不要占 Job 预算，仍由各自的
 *   请求路径判定（Pi 侧每一次重试都会重新走 /_allowance）。
 */
export const MODEL_RETRY_DEFAULT_ATTEMPTS = 30;
/** 上限：防止把一次执行拖成无限重试。`0` 表示完全不重试（只发一次请求）。 */
export const MODEL_RETRY_MAX_ATTEMPTS_CAP = 100;

export type ModelRetryPolicy = {
  /** 一次模型请求最多尝试几次（含第一次）。 */
  maxAttempts: number;
  /** 输入是否非法（已按默认值处理）。 */
  invalid: boolean;
};

export function readModelRetryPolicy(
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): ModelRetryPolicy {
  const raw = env.DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS;
  if (raw === undefined || raw.trim() === "") return { maxAttempts: MODEL_RETRY_DEFAULT_ATTEMPTS, invalid: false };
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MODEL_RETRY_MAX_ATTEMPTS_CAP) {
    warn(
      `[model-retry] DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS=${JSON.stringify(raw)} 不是 0-${MODEL_RETRY_MAX_ATTEMPTS_CAP} 的整数，`
      + `按默认 ${MODEL_RETRY_DEFAULT_ATTEMPTS} 次处理`,
    );
    return { maxAttempts: MODEL_RETRY_DEFAULT_ATTEMPTS, invalid: true };
  }
  return { maxAttempts: parsed, invalid: false };
}

/** DSH 的 `retryPolicy.maxRetries` 是「重试次数」，不含第一次。 */
export function retriesForAttempts(maxAttempts: number): number {
  return Math.max(0, Math.trunc(maxAttempts) - 1);
}