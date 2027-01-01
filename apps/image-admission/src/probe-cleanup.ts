import { ADMISSION_PROBE_LABEL, ADMISSION_SCANNER_LABEL } from "./rescan-policy.js";

// 在宿主侧筛选状态，Podman 4.9.4 不支持 Docker 的全部状态过滤参数（#1994）。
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

type Docker = (args: string[], timeout: number) => Promise<string>;

function isMissingContainer(error: unknown): boolean {
  const parts = error && typeof error === "object"
    ? ["stderr" in error && error.stderr, "stdout" in error && error.stdout, "message" in error && error.message, error]
    : [error];
  return parts.some(part => /no such container|container .* (?:not found|does not exist)/i.test(String(part)));
}

export async function removeAdmissionProbe(docker: Docker, id: string, mode: "owned" | "stale"): Promise<void> {
  // 后台列出容器后状态仍可能变化。只有扫描自己的收尾路径可以强制停止容器。
  const args = mode === "owned" ? ["rm", "-f", id] : ["rm", id];
  for (let attempt = 1; ; attempt++) {
    try {
      await docker(args, 120_000);
      return;
    } catch (error) {
      if (isMissingContainer(error)) return;
      if (attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
}

export async function cleanupAdmissionProbes({ instanceId, docker, activeScanIds }: {
  instanceId: string;
  docker: Docker;
  activeScanIds: () => Promise<ReadonlySet<string>>;
}): Promise<void> {
  const candidates = new Map<string, string>();
  for (const label of [ADMISSION_PROBE_LABEL, ADMISSION_SCANNER_LABEL]) {
    const listing = await docker([
      "ps", "-a", "--no-trunc",
      "--filter", `label=${label}`,
      "--filter", `label=deepsonar.instance=${instanceId}`,
      "--format", '{{.ID}}\t{{.State}}\t{{.Label "deepsonar.instance"}}\t{{.Label "deepsonar.resource"}}\t{{.Label "deepsonar.scan"}}',
    ], 30_000);
    for (const line of listing.split(/\r?\n/u)) {
      const [id, state, instance, resource, scanId] = line.split("\t");
      if (!id || !scanId || instance !== instanceId || `deepsonar.resource=${resource}` !== label) continue;
      if (state && NON_RUNNING_SCANNER_STATES.has(state.toLowerCase())) candidates.set(id, scanId);
    }
  }
  if (!candidates.size) return;
  // 导出中的探测仍是 created，已退出的扫描器也可能还在回传结果。先列容器，再查所有进程的在途扫描。
  const active = await activeScanIds();
  for (const [id, scanId] of candidates) {
    if (active.has(scanId)) continue;
    try {
      await removeAdmissionProbe(docker, id, "stale");
    } catch (error) {
      console.error(formatBackgroundTaskFailure(`cleanupAdmissionProbes:${id.slice(0, 12)}`, error));
    }
  }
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
