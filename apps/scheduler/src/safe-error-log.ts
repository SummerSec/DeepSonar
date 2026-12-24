/**
 * 复用 `@deepsonar/runtime-sandbox/safe-error-log` 独立子路径导出（零副作用，避免经主入口拉入
 * `dsh-request-budget.ts` 的 `stripTypeScriptTypes` 顶层调用导致轻量化 CLI 输出 stderr 告警）。
 */
export {
  isErrnoCode,
  redactErrorMessageForLog,
  summarizeErrorForLog,
  warnSwallowedError,
  type RedactedErrorSummary,
} from "@deepsonar/runtime-sandbox/safe-error-log";
