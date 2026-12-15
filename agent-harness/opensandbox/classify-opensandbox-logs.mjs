#!/usr/bin/env node
/**
 * Classify and sanitize OpenSandbox startup / egress failure logs (#1645).
 *
 * Explicitly separates:
 *   - port_bind_conflict: host port binding / publish conflicts (and 1.3.1 retries)
 *   - image_pull_failed: OCI image pull / manifest / auth / rate-limit failures
 *   - service_startup_failed: preflight, config, health, readiness, or non-port start errors
 *
 * Never prints raw HTTP traffic payloads or credentials.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LOG_CATEGORIES = Object.freeze({
  PORT_BIND_CONFLICT: "port_bind_conflict",
  IMAGE_PULL_FAILED: "image_pull_failed",
  SERVICE_STARTUP_FAILED: "service_startup_failed",
  NONE: "none",
});

const RAW_TRAFFIC_OR_KEY_RE = [
  /\b(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+\S+\s+HTTP\/1\.[01]\b/iu,
  /\bHTTP\/1\.[01]\s+\d{3}\b/iu,
  /^\s*(?:host|user-agent|cookie|set-cookie|x-forwarded-for|content-type|accept|authorization|proxy-authorization|open-sandbox-api-key|x-execd-access-token)\s*:/iu,
  /\b(?:records\.ndjson|mitmproxy.*flow|raw_http|request_body|response_body)\b/iu,
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE|EC|RSA|OPENSSH)?\s*KEY-----/iu,
];

const SECRET_ASSIGN_RE =
  /\b(open[-_]sandbox[-_]api[-_]key|opensandbox[-_](?:server[-_]api[-_]key|egress[-_](?:auth[-_])?token)|x[-_]execd[-_]access[-_]token|x[-_]api[-_]key|api[-_]?key|access[-_]?token|auth[-_]?token|token|password|secret|authorization|proxy[-_]authorization|cookie|set[-_]cookie)(\s*[=:]\s*)(?:(?:Bearer|Basic)\s+[^\s"',;}\]]+|"[^"]*"|'[^']*'|[^\s"',;}\]]+)/giu;
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._\-+=\/]+/giu;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/gu;
const URL_USERINFO_RE = /(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/giu;
const HOME_PATH_RE = /\/(?:home|Users)\/[^\s"',;}\]]+/gu;

const PORT_RETRY_RE =
  /egress sidecar start failed on attempt\s+\d+\/\d+\s+due to host port conflict.*retrying with fresh ports/iu;
const PORT_CONFLICT_RE =
  /failed to bind host port|address already in use|port is already allocated|ports are not available|due to host port conflict|failed to allocate host ports|bind:[^\n]*(?:forbidden|permission denied)/iu;
const IMAGE_PULL_RE =
  /pinned egress sidecar image could not be pulled|failed to pull image|DOCKER::IMAGE_PULL_FAILED|\bIMAGE_PULL_FAILED\b|action=pull image\b[^\n]*\|\s*error=|\/images\/create[^\n]*error|manifest unknown|pull access denied|repository does not exist|toomanyrequests|pull rate limit|unauthorized:[^\n]*authentication required|imagepullerror|not found:[^\n]*manifest|error response from daemon:[^\n]*(?:pull|manifest|tls handshake timeout|dial tcp|i\/o timeout)/iu;
const SERVICE_STARTUP_RE =
  /SANDBOX_RESOURCE_LIMITS_(?:UNSUPPORTED|UNKNOWN)|OPENSANDBOX_MANAGEMENT_(?:UNAVAILABLE|KEY_MISSING)|pinned opensandbox server did not become healthy|opensandbox did not become healthy|egress sidecar did not become ready|action=(?:create|start|cleanup|inject egress signing key) egress sidecar[^\n]*\|\s*error=|action=(?:create|start) (?:sandbox|container)[^\n]*\|\s*error=|DOCKER::SANDBOX_START_FAILED|OCI runtime create failed|ValidationError|failed to load config|sqlite3\.OperationalError|permission denied while starting container|container exited with status|service [^\n]* is unhealthy/iu;

const MAX_LINE_LEN = 768;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/gu;

export function isRawTrafficOrKeyLine(line) {
  const text = String(line ?? "");
  return RAW_TRAFFIC_OR_KEY_RE.some((pattern) => pattern.test(text));
}

function redactFullLogLine(line) {
  const raw = String(line ?? "").replace(/\r/gu, "").replace(ANSI_ESCAPE_RE, "");
  if (!raw.trim() || isRawTrafficOrKeyLine(raw)) return null;
  const cleaned = raw
    .replace(URL_USERINFO_RE, "$1<redacted>@")
    .replace(SECRET_ASSIGN_RE, (_match, key, sep) => `${key}${sep}<redacted>`)
    .replace(BEARER_OR_BASIC_RE, "$1 <redacted>")
    .replace(JWT_RE, "<redacted-jwt>")
    .replace(HOME_PATH_RE, "<redacted-home-path>")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned || null;
}

export function sanitizeLogLine(line) {
  const cleaned = redactFullLogLine(line);
  if (cleaned === null) return null;
  return cleaned.length > MAX_LINE_LEN ? `${cleaned.slice(0, MAX_LINE_LEN - 3)}...` : cleaned;
}

export function classifyLogLine(line) {
  const full = redactFullLogLine(line);
  if (full === null) {
    return { dropped: Boolean(String(line ?? "").trim()), match: null };
  }
  const display = full.length > MAX_LINE_LEN ? `${full.slice(0, MAX_LINE_LEN - 3)}...` : full;
  if (PORT_RETRY_RE.test(full)) {
    return { dropped: false, match: { category: LOG_CATEGORIES.PORT_BIND_CONFLICT, retried: true, line: display } };
  }
  if (PORT_CONFLICT_RE.test(full)) {
    return { dropped: false, match: { category: LOG_CATEGORIES.PORT_BIND_CONFLICT, retried: false, line: display } };
  }
  if (IMAGE_PULL_RE.test(full)) {
    return { dropped: false, match: { category: LOG_CATEGORIES.IMAGE_PULL_FAILED, retried: false, line: display } };
  }
  if (SERVICE_STARTUP_RE.test(full)) {
    return { dropped: false, match: { category: LOG_CATEGORIES.SERVICE_STARTUP_FAILED, retried: false, line: display } };
  }
  return { dropped: false, match: null };
}

export function classifyOpenSandboxLogs(text, options = {}) {
  const maxSamples = Math.max(1, Number(options.maxSamples ?? 30));
  const counts = {
    port_bind_conflict: 0,
    port_bind_conflict_retried: 0,
    image_pull_failed: 0,
    service_startup_failed: 0,
    dropped_sensitive_lines: 0,
  };
  const matched = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const { dropped, match } = classifyLogLine(rawLine);
    if (dropped) counts.dropped_sensitive_lines += 1;
    if (!match) continue;
    if (match.category === LOG_CATEGORIES.PORT_BIND_CONFLICT) {
      if (match.retried) counts.port_bind_conflict_retried += 1;
      else counts.port_bind_conflict += 1;
    } else if (match.category === LOG_CATEGORIES.IMAGE_PULL_FAILED) {
      counts.image_pull_failed += 1;
    } else if (match.category === LOG_CATEGORIES.SERVICE_STARTUP_FAILED) {
      counts.service_startup_failed += 1;
    }
    matched.push(match);
  }

  const unrecoveredPortConflicts = Math.max(0, counts.port_bind_conflict - counts.port_bind_conflict_retried);
  const categories = [];
  if (counts.port_bind_conflict > 0 || counts.port_bind_conflict_retried > 0) {
    categories.push(LOG_CATEGORIES.PORT_BIND_CONFLICT);
  }
  if (counts.image_pull_failed > 0) categories.push(LOG_CATEGORIES.IMAGE_PULL_FAILED);
  if (counts.service_startup_failed > 0) categories.push(LOG_CATEGORIES.SERVICE_STARTUP_FAILED);

  let primary = LOG_CATEGORIES.NONE;
  if (unrecoveredPortConflicts > 0) primary = LOG_CATEGORIES.PORT_BIND_CONFLICT;
  else if (counts.image_pull_failed > 0) primary = LOG_CATEGORIES.IMAGE_PULL_FAILED;
  else if (counts.service_startup_failed > 0) primary = LOG_CATEGORIES.SERVICE_STARTUP_FAILED;
  else if (counts.port_bind_conflict_retried > 0) primary = LOG_CATEGORIES.PORT_BIND_CONFLICT;

  return {
    schema: "deepsonar.opensandbox-log-classification/v1",
    primary_category: primary,
    categories,
    recovered_port_conflicts: counts.port_bind_conflict_retried > 0 && unrecoveredPortConflicts === 0,
    unrecovered_port_conflicts: unrecoveredPortConflicts,
    counts,
    samples: matched.slice(-maxSamples),
  };
}

export function formatClassificationReport(result, meta = {}) {
  const lines = [
    `opensandbox_log_primary_category=${result.primary_category}`,
    `opensandbox_log_categories=${result.categories.join(",") || "none"}`,
    `opensandbox_log_counts=port_bind_conflict:${result.counts.port_bind_conflict},port_bind_conflict_retried:${result.counts.port_bind_conflict_retried},image_pull_failed:${result.counts.image_pull_failed},service_startup_failed:${result.counts.service_startup_failed},dropped_sensitive_lines:${result.counts.dropped_sensitive_lines}`,
  ];
  if (meta.containerStatus) {
    lines.push(`opensandbox_container_status=${meta.containerStatus}`);
  }
  for (const sample of result.samples) {
    const tag = sample.retried ? `${sample.category}:retried` : sample.category;
    lines.push(`[${tag}] ${sample.line}`);
  }
  return `${lines.join("\n")}\n`;
}

function readDockerLogs(container, tail, timeoutMs) {
  const inspect = spawnSync("docker", ["container", "inspect", "--format", "{{.State.Status}}", container], {
    encoding: "utf8",
    timeout: Math.min(timeoutMs, 5000),
  });
  if (inspect.error || inspect.status !== 0) {
    return { status: "unavailable", text: "" };
  }
  const logs = spawnSync("docker", ["logs", "--tail", String(tail), container], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  const text = `${logs.stdout || ""}\n${logs.stderr || ""}`;
  if (logs.error && logs.error.code === "ETIMEDOUT") {
    return { status: `${inspect.stdout.trim() || "unknown"}:log_timeout`, text };
  }
  return { status: inspect.stdout.trim() || "unknown", text };
}

function parseArgs(argv) {
  const options = { tail: 400, timeoutMs: 15_000, json: false, notes: [], containers: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--container") options.containers.push(argv[++i]);
    else if (arg === "--file") options.file = argv[++i];
    else if (arg === "--stdin") options.stdin = true;
    else if (arg === "--tail") options.tail = Number(argv[++i]);
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--note") options.notes.push(argv[++i]);
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: classify-opensandbox-logs.mjs [--container <name>] [--file <path>] [--stdin] [--note <line>] [--tail 400] [--timeout-ms 15000] [--json]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  const chunks = [...options.notes];
  const statuses = [];
  for (const container of options.containers) {
    const res = readDockerLogs(container, options.tail, options.timeoutMs);
    statuses.push(`${container}:${res.status}`);
    if (res.text) chunks.push(res.text);
  }
  if (options.file) chunks.push(readFileSync(options.file, "utf8"));
  if (options.stdin || (!options.file && options.containers.length === 0 && options.notes.length === 0)) {
    chunks.push(readFileSync(0, "utf8"));
  }
  const result = classifyOpenSandboxLogs(chunks.join("\n"));
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ...result, container_status: statuses.join(",") || null }, null, 2)}\n`);
  } else {
    process.stdout.write(formatClassificationReport(result, { containerStatus: statuses.join(",") || undefined }));
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main(process.argv.slice(2));
