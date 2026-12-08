/**
 * #1476：重试次数配置的唯一实现住在 `pi-main-request-budget.ts`（镜像会原样复制那个文件，
 * 里面不能有相对导入）。这里只做转出，给 DSH profile、Scheduler 与测试共用同一份逻辑。
 */
export {
  MODEL_RETRY_DEFAULT_ATTEMPTS,
  MODEL_RETRY_MAX_ATTEMPTS_CAP,
  MODEL_RETRY_MAX_DELAY_MS,
  modelRetryDelayMs,
  readModelRetryPolicy,
  retriesForAttempts,
} from "./pi-main-request-budget.js";
