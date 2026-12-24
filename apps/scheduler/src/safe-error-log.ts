/**
 * 复用 `@deepsonar/runtime-sandbox` 的单一真相源结构化脱敏告警工具，避免跨包重复维护脱敏正则。
 */
export {
  isErrnoCode,
  redactErrorMessageForLog,
  summarizeErrorForLog,
  warnSwallowedError,
  type RedactedErrorSummary,
} from "@deepsonar/runtime-sandbox";
