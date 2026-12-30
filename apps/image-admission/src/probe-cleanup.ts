/**
 * image-admission 扫描器容器清理过滤与后台任务脱敏错误摘要（#1994）。
 *
 * 宿主机侧按 `{{.ID}}\t{{.State}}` 过滤非运行态容器，避免 Docker 与 Podman 4.9.4
 * 在 `--filter status=dead` 等参数上的方言差异导致清理中断。
 */

export const NON_RUNNING_SCANNER_STATES: ReadonlySet<string> = new Set([
  "created",
  "exited",
  "dead",
  "stopped",
]);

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

interface RedactedErrorSummary {
  error_name: string;
  error_code?: string;
  error_status?: number;
  error_message: string;
}

function redactForLog(raw: string): string {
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

function summarizeError(error: unknown): RedactedErrorSummary {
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
    error_message: redactForLog(rawMessage),
  };
}

/**
 * 解析 `docker ps -a --filter label=... --format '{{.ID}}\t{{.State}}'` 输出，
 * 仅返回处于 `NON_RUNNING_SCANNER_STATES` 的容器 ID（按出现顺序去重）。
 */
export function parseRemovableScannerContainerIds(output: string): string[] {
  const ids = new Set<string>();
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf("\t");
    if (sep <= 0) continue;
    const id = line.slice(0, sep).trim();
    const state = line.slice(sep + 1).trim().toLowerCase();
    if (id && NON_RUNNING_SCANNER_STATES.has(state)) {
      ids.add(id);
    }
  }
  return [...ids];
}

/**
 * 格式化后台任务失败日志，包含任务名与脱敏后的错误摘要。
 */
export function formatBackgroundTaskFailure(taskName: string, error: unknown): string {
  const payload = {
    task: redactForLog(taskName),
    ...summarizeError(error),
  };
  return `[image-admission] background task failed: ${JSON.stringify(payload)}`;
}
