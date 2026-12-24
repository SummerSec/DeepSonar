/**
 * 运行端沙箱吞错路径的结构化脱敏告警工具。
 * 绝不输出原始 Error 对象、调用栈、凭据、Token、Cookie、URL 认证段、查询敏感参数或私有主机地址。
 */

const MAX_LOG_MESSAGE_CHARS = 240;

const URL_USERINFO_RE = /\b(https?|wss?|postgres(?:ql)?|redis|amqp|ftp):\/\/([^/\s@]+)@/giu;
const SENSITIVE_QUERY_RE = /([?&](?:token|access_token|auth_token|api[_-]?key|apikey|key|secret|password|passwd|pwd|auth|authorization|sig|signature|credential|session)=)([^&#\s]+)/giu;
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/giu;
const HEADER_SECRET_RE = /\b(authorization|x-api-key|x-auth-token|cookie|set-cookie|proxy-authorization)\s*[:=]\s*([^\r\n,;]+)/giu;
const SECRET_ASSIGNMENT_RE = /\b((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|credential|session[_-]?token|refresh[_-]?token|ingest[_-]?token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu;
const KNOWN_TOKEN_PREFIX_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|deepsonar_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu;
const PRIVATE_IPV4_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\b/gu;
const PRIVATE_HOST_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:internal|local|corp|lan|home\.arpa)(?::\d{1,5})?\b/giu;
const LONG_BASE64_RE = /\b[A-Za-z0-9+/=_-]{64,}\b/gu;

export interface RedactedErrorSummary {
  error_name: string;
  error_code?: string;
  error_status?: number;
  error_message: string;
}

export function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

export function redactErrorMessageForLog(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(URL_USERINFO_RE, "$1://[REDACTED]@")
    .replace(SENSITIVE_QUERY_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(HEADER_SECRET_RE, "$1=[REDACTED]")
    .replace(SECRET_ASSIGNMENT_RE, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_PREFIX_RE, "[REDACTED_TOKEN]")
    .replace(PRIVATE_IPV4_RE, "[REDACTED_HOST]")
    .replace(PRIVATE_HOST_RE, "[REDACTED_HOST]")
    .replace(LONG_BASE64_RE, "[REDACTED_BLOB]")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "unknown_error";
  return cleaned.length > MAX_LOG_MESSAGE_CHARS
    ? `${cleaned.slice(0, MAX_LOG_MESSAGE_CHARS - 3)}...`
    : cleaned;
}

export function summarizeErrorForLog(error: unknown): RedactedErrorSummary {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const rawName = error instanceof Error
    ? error.name
    : typeof record?.name === "string"
      ? record.name
      : error === null
        ? "null"
        : typeof error;
  const errorName = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/u.test(rawName) ? rawName : "Error";

  const rawCode = record?.code;
  const errorCode =
    typeof rawCode === "string" && /^[A-Za-z0-9_.:-]{1,48}$/u.test(rawCode)
      ? rawCode
      : typeof rawCode === "number" && Number.isFinite(rawCode)
        ? String(rawCode)
        : undefined;

  const rawStatus = record?.status ?? record?.statusCode;
  const errorStatus = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus
    : undefined;

  const rawMessage = error instanceof Error
    ? error.message
    : typeof record?.message === "string"
      ? record.message
      : typeof error === "string"
        ? error
        : errorName;

  return {
    error_name: errorName,
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(errorStatus !== undefined ? { error_status: errorStatus } : {}),
    error_message: redactErrorMessageForLog(rawMessage),
  };
}

export function warnSwallowedError(
  scope: string,
  operation: string,
  error: unknown,
  context?: Record<string, string | number | boolean | null | undefined>,
): void {
  const safeContext: Record<string, string | number | boolean | null> = {};
  if (context) {
    for (const [key, value] of Object.entries(context)) {
      if (value === undefined) continue;
      safeContext[key] = typeof value === "string" ? redactErrorMessageForLog(value) : value;
    }
  }
  const payload = {
    scope,
    operation,
    ...safeContext,
    ...summarizeErrorForLog(error),
  };
  console.warn(`[${scope}] ${operation} failed:`, JSON.stringify(payload));
}
