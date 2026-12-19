#!/usr/bin/env node
/**
 * Classify OpenSandbox startup / egress failure logs (#1645).
 *
 * Strictly emits allowlisted categories, fixed error codes, and finite integer
 * counts only. Never prints matched raw log lines, free-text excerpts, HTTP
 * traffic payloads, or credentials in either text or JSON output.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LOG_CLASSIFICATION_SCHEMA = "deepsonar.opensandbox-log-classification/v1";

export const LOG_CATEGORIES = Object.freeze({
  PORT_BIND_CONFLICT: "port_bind_conflict",
  IMAGE_PULL_FAILED: "image_pull_failed",
  SERVICE_STARTUP_FAILED: "service_startup_failed",
  NONE: "none",
});

export const LOG_ERROR_CODES = Object.freeze({
  PORT_BIND_CONFLICT_RETRIED: "PORT_BIND_CONFLICT_RETRIED",
  PORT_BIND_ADDRESS_IN_USE: "PORT_BIND_ADDRESS_IN_USE",
  PORT_BIND_ALREADY_ALLOCATED: "PORT_BIND_ALREADY_ALLOCATED",
  PORT_BIND_PERMISSION_DENIED: "PORT_BIND_PERMISSION_DENIED",
  PORT_BIND_ALLOCATION_FAILED: "PORT_BIND_ALLOCATION_FAILED",
  PORT_BIND_UNAVAILABLE: "PORT_BIND_UNAVAILABLE",

  IMAGE_PULL_EGRESS_PREPULL_FAILED: "IMAGE_PULL_EGRESS_PREPULL_FAILED",
  IMAGE_PULL_RATE_LIMITED: "IMAGE_PULL_RATE_LIMITED",
  IMAGE_PULL_MANIFEST_NOT_FOUND: "IMAGE_PULL_MANIFEST_NOT_FOUND",
  IMAGE_PULL_AUTH_DENIED: "IMAGE_PULL_AUTH_DENIED",
  IMAGE_PULL_DAEMON_FAILED: "IMAGE_PULL_DAEMON_FAILED",

  SERVICE_RESOURCE_LIMITS_UNSUPPORTED: "SERVICE_RESOURCE_LIMITS_UNSUPPORTED",
  SERVICE_RESOURCE_LIMITS_UNKNOWN: "SERVICE_RESOURCE_LIMITS_UNKNOWN",
  SERVICE_MANAGEMENT_KEY_MISSING: "SERVICE_MANAGEMENT_KEY_MISSING",
  SERVICE_MANAGEMENT_UNAVAILABLE: "SERVICE_MANAGEMENT_UNAVAILABLE",
  SERVICE_HEALTHCHECK_TIMEOUT: "SERVICE_HEALTHCHECK_TIMEOUT",
  SERVICE_EGRESS_NOT_READY: "SERVICE_EGRESS_NOT_READY",
  SERVICE_CONFIG_INVALID: "SERVICE_CONFIG_INVALID",
  SERVICE_SQLITE_ERROR: "SERVICE_SQLITE_ERROR",
  SERVICE_IPV6_UNAVAILABLE: "SERVICE_IPV6_UNAVAILABLE",
  SERVICE_CONTAINER_START_FAILED: "SERVICE_CONTAINER_START_FAILED",
});

const ALLOWED_CONTAINER_STATUSES = new Set([
  "created",
  "running",
  "paused",
  "restarting",
  "removing",
  "exited",
  "dead",
  "unavailable",
  "unknown",
]);
const SAFE_CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/gu;

const RAW_TRAFFIC_OR_KEY_RE = [
  /\b(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+\S+\s+HTTP\/1\.[01]\b/iu,
  /\bHTTP\/1\.[01]\s+\d{3}\b/iu,
  /^\s*(?:host|user-agent|cookie|set-cookie|x-forwarded-for|content-type|accept|authorization|proxy-authorization|open-sandbox-api-key|x-execd-access-token)\s*:/iu,
  /\b(?:records\.ndjson|mitmproxy.*flow|raw_http|request_body|response_body)\b/iu,
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE|EC|RSA|OPENSSH)?\s*KEY-----/iu,
];

const JSON_SAFE_TEXT_KEYS = ["message", "msg", "error", "err", "detail", "reason", "code", "event", "action"];
const JSON_TRAFFIC_INDICATOR_KEYS = ["request_body", "response_body", "raw_http", "http_flow", "mitmproxy_flow"];

const PORT_RETRY_RE =
  /egress sidecar start failed on attempt\s+\d+\/\d+\s+due to host port conflict.*retrying with fresh ports/iu;

const PORT_CONFLICT_RULES = [
  { code: LOG_ERROR_CODES.PORT_BIND_ADDRESS_IN_USE, pattern: /address already in use/iu },
  { code: LOG_ERROR_CODES.PORT_BIND_ALREADY_ALLOCATED, pattern: /port is already allocated/iu },
  { code: LOG_ERROR_CODES.PORT_BIND_PERMISSION_DENIED, pattern: /bind:[^\n]*(?:forbidden|permission denied)/iu },
  { code: LOG_ERROR_CODES.PORT_BIND_ALLOCATION_FAILED, pattern: /failed to allocate host ports/iu },
  { code: LOG_ERROR_CODES.PORT_BIND_UNAVAILABLE, pattern: /failed to bind host port|ports are not available|due to host port conflict/iu },
];

const IMAGE_PULL_RULES = [
  { code: LOG_ERROR_CODES.IMAGE_PULL_EGRESS_PREPULL_FAILED, pattern: /pinned egress sidecar image could not be pulled/iu },
  { code: LOG_ERROR_CODES.IMAGE_PULL_RATE_LIMITED, pattern: /toomanyrequests|pull rate limit/iu },
  { code: LOG_ERROR_CODES.IMAGE_PULL_MANIFEST_NOT_FOUND, pattern: /manifest unknown|repository does not exist|not found:[^\n]*manifest/iu },
  { code: LOG_ERROR_CODES.IMAGE_PULL_AUTH_DENIED, pattern: /pull access denied|unauthorized:[^\n]*authentication required/iu },
  {
    code: LOG_ERROR_CODES.IMAGE_PULL_DAEMON_FAILED,
    pattern:
      /failed to pull image|DOCKER::IMAGE_PULL_FAILED|\bIMAGE_PULL_FAILED\b|action=pull image\b[^\n]*\|\s*error=|\/images\/create[^\n]*error|imagepullerror|error response from daemon:[^\n]*(?:pull|manifest|tls handshake timeout|dial tcp|i\/o timeout)/iu,
  },
];

const SERVICE_STARTUP_RULES = [
  { code: LOG_ERROR_CODES.SERVICE_RESOURCE_LIMITS_UNSUPPORTED, pattern: /SANDBOX_RESOURCE_LIMITS_UNSUPPORTED/u },
  { code: LOG_ERROR_CODES.SERVICE_RESOURCE_LIMITS_UNKNOWN, pattern: /SANDBOX_RESOURCE_LIMITS_UNKNOWN/u },
  { code: LOG_ERROR_CODES.SERVICE_MANAGEMENT_KEY_MISSING, pattern: /OPENSANDBOX_MANAGEMENT_KEY_MISSING/u },
  { code: LOG_ERROR_CODES.SERVICE_MANAGEMENT_UNAVAILABLE, pattern: /OPENSANDBOX_MANAGEMENT_UNAVAILABLE/u },
  {
    code: LOG_ERROR_CODES.SERVICE_HEALTHCHECK_TIMEOUT,
    pattern: /pinned opensandbox server did not become healthy|opensandbox did not become healthy|service [^\n]* is unhealthy/iu,
  },
  { code: LOG_ERROR_CODES.SERVICE_EGRESS_NOT_READY, pattern: /egress sidecar did not become ready/iu },
  { code: LOG_ERROR_CODES.SERVICE_CONFIG_INVALID, pattern: /ValidationError|failed to load config/iu },
  { code: LOG_ERROR_CODES.SERVICE_SQLITE_ERROR, pattern: /sqlite3\.OperationalError/iu },
  {
    code: LOG_ERROR_CODES.SERVICE_IPV6_UNAVAILABLE,
    pattern:
      /OPENSANDBOX_IPV6_PROBE_FAILED|\/proc\/sys\/net\/ipv6\/[^\n]*no such file or directory|net\.ipv6\.conf\.[^\n]*disable_ipv6[^\n]*(?:no such file or directory|sysctl|error|failed)|ip6tables[^\n]*(?:address family not supported|protocol not supported|table ['"]?nat['"]? is incompatible|can'?t initialize|cannot initialize|failed)|nft (?:dns|transparent) redirect[^\n]*ip6[^\n]*(?:operation not supported|address family not supported|no such file or directory|failed)/iu,
  },
  {
    code: LOG_ERROR_CODES.SERVICE_CONTAINER_START_FAILED,
    pattern:
      /action=(?:create|start|cleanup|inject egress signing key) egress sidecar[^\n]*\|\s*error=|action=(?:create|start) (?:sandbox|container)[^\n]*\|\s*error=|DOCKER::SANDBOX_START_FAILED|OCI runtime create failed|permission denied while starting container|container exited with status/iu,
  },
];

export function isRawTrafficOrKeyLine(line) {
  const text = String(line ?? "");
  return RAW_TRAFFIC_OR_KEY_RE.some((pattern) => pattern.test(text));
}

function extractStructuredLogText(trimmed) {
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return { isJson: false, text: trimmed, ignoredTraffic: false };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { isJson: false, text: trimmed, ignoredTraffic: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { isJson: false, text: trimmed, ignoredTraffic: false };
  }
  const fragments = [];
  for (const key of JSON_SAFE_TEXT_KEYS) {
    const value = parsed[key];
    if (typeof value === "string" && value.trim()) {
      fragments.push(value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const nestedKey of ["code", "message", "msg", "reason", "detail"]) {
        if (typeof value[nestedKey] === "string" && value[nestedKey].trim()) {
          fragments.push(value[nestedKey]);
        }
      }
    }
  }
  if (fragments.length === 0) {
    const looksLikeTraffic = JSON_TRAFFIC_INDICATOR_KEYS.some((key) => key in parsed) || isRawTrafficOrKeyLine(trimmed);
    return { isJson: true, text: "", ignoredTraffic: looksLikeTraffic };
  }
  const joined = fragments.join(" | ");
  if (isRawTrafficOrKeyLine(joined)) {
    return { isJson: true, text: "", ignoredTraffic: true };
  }
  return { isJson: true, text: joined, ignoredTraffic: false };
}

function matchRule(rules, text) {
  for (const rule of rules) {
    if (rule.pattern.test(text)) return rule.code;
  }
  return null;
}

export function classifyLogLine(line) {
  const cleaned = String(line ?? "").replace(/\r/gu, "").replace(ANSI_ESCAPE_RE, "").trim();
  if (!cleaned) return { ignoredTraffic: false, match: null };

  const extracted = extractStructuredLogText(cleaned);
  if (extracted.ignoredTraffic) return { ignoredTraffic: true, match: null };
  if (!extracted.isJson && isRawTrafficOrKeyLine(cleaned)) {
    return { ignoredTraffic: true, match: null };
  }
  const target = extracted.text;
  if (!target) return { ignoredTraffic: false, match: null };

  if (PORT_RETRY_RE.test(target)) {
    return {
      ignoredTraffic: false,
      match: {
        category: LOG_CATEGORIES.PORT_BIND_CONFLICT,
        retried: true,
        code: LOG_ERROR_CODES.PORT_BIND_CONFLICT_RETRIED,
      },
    };
  }
  const portCode = matchRule(PORT_CONFLICT_RULES, target);
  if (portCode) {
    return {
      ignoredTraffic: false,
      match: { category: LOG_CATEGORIES.PORT_BIND_CONFLICT, retried: false, code: portCode },
    };
  }
  const pullCode = matchRule(IMAGE_PULL_RULES, target);
  if (pullCode) {
    return {
      ignoredTraffic: false,
      match: { category: LOG_CATEGORIES.IMAGE_PULL_FAILED, retried: false, code: pullCode },
    };
  }
  const startupCode = matchRule(SERVICE_STARTUP_RULES, target);
  if (startupCode) {
    return {
      ignoredTraffic: false,
      match: { category: LOG_CATEGORIES.SERVICE_STARTUP_FAILED, retried: false, code: startupCode },
    };
  }
  return { ignoredTraffic: false, match: null };
}

export function classifyOpenSandboxLogs(text) {
  const counts = {
    port_bind_conflict: 0,
    port_bind_conflict_retried: 0,
    image_pull_failed: 0,
    service_startup_failed: 0,
    ignored_raw_traffic_lines: 0,
  };
  const codeCounts = new Map();

  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const { ignoredTraffic, match } = classifyLogLine(rawLine);
    if (ignoredTraffic) counts.ignored_raw_traffic_lines += 1;
    if (!match) continue;
    if (match.category === LOG_CATEGORIES.PORT_BIND_CONFLICT) {
      if (match.retried) counts.port_bind_conflict_retried += 1;
      else counts.port_bind_conflict += 1;
    } else if (match.category === LOG_CATEGORIES.IMAGE_PULL_FAILED) {
      counts.image_pull_failed += 1;
    } else if (match.category === LOG_CATEGORIES.SERVICE_STARTUP_FAILED) {
      counts.service_startup_failed += 1;
    }
    codeCounts.set(match.code, (codeCounts.get(match.code) ?? 0) + 1);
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

  const errorCodes = [...codeCounts.keys()].sort();
  const errorCodeCounts = Object.fromEntries(errorCodes.map((code) => [code, codeCounts.get(code)]));

  return {
    schema: LOG_CLASSIFICATION_SCHEMA,
    primary_category: primary,
    categories,
    error_codes: errorCodes,
    error_code_counts: errorCodeCounts,
    recovered_port_conflicts: counts.port_bind_conflict_retried > 0 && unrecoveredPortConflicts === 0,
    unrecovered_port_conflicts: unrecoveredPortConflicts,
    counts,
  };
}

function normalizeContainerStatusEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => {
    const rawName = String(entry?.container ?? "");
    const container = SAFE_CONTAINER_NAME_RE.test(rawName) ? rawName : "invalid_container";
    const rawStatus = String(entry?.status ?? "").trim().toLowerCase();
    const [base, suffix] = rawStatus.split(":");
    const normalizedBase = ALLOWED_CONTAINER_STATUSES.has(base) ? base : "unknown";
    const status = suffix === "log_timeout" ? `${normalizedBase}:log_timeout` : normalizedBase;
    return { container, status };
  });
}

export function formatClassificationReport(result, meta = {}) {
  const codeSummary = result.error_codes.length
    ? result.error_codes.map((code) => `${code}:${result.error_code_counts[code] ?? 0}`).join(",")
    : "none";
  const lines = [
    `opensandbox_log_schema=${result.schema}`,
    `opensandbox_log_primary_category=${result.primary_category}`,
    `opensandbox_log_categories=${result.categories.join(",") || "none"}`,
    `opensandbox_log_error_codes=${codeSummary}`,
    `opensandbox_log_recovered_port_conflicts=${result.recovered_port_conflicts}`,
    `opensandbox_log_unrecovered_port_conflicts=${result.unrecovered_port_conflicts}`,
    `opensandbox_log_counts=port_bind_conflict:${result.counts.port_bind_conflict},port_bind_conflict_retried:${result.counts.port_bind_conflict_retried},image_pull_failed:${result.counts.image_pull_failed},service_startup_failed:${result.counts.service_startup_failed},ignored_raw_traffic_lines:${result.counts.ignored_raw_traffic_lines}`,
  ];
  const statuses = normalizeContainerStatusEntries(meta.containerStatuses);
  if (statuses.length > 0) {
    lines.push(`opensandbox_container_status=${statuses.map((item) => `${item.container}:${item.status}`).join(",")}`);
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
  const rawState = String(inspect.stdout ?? "").trim().toLowerCase();
  const baseState = ALLOWED_CONTAINER_STATUSES.has(rawState) ? rawState : "unknown";
  const logs = spawnSync("docker", ["logs", "--tail", String(tail), container], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  const text = `${logs.stdout || ""}\n${logs.stderr || ""}`;
  if (logs.error && logs.error.code === "ETIMEDOUT") {
    return { status: `${baseState}:log_timeout`, text };
  }
  return { status: baseState, text };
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
  const rawStatuses = [];
  for (const container of options.containers) {
    const res = readDockerLogs(container, options.tail, options.timeoutMs);
    rawStatuses.push({ container, status: res.status });
    if (res.text) chunks.push(res.text);
  }
  if (options.file) chunks.push(readFileSync(options.file, "utf8"));
  if (options.stdin || (!options.file && options.containers.length === 0 && options.notes.length === 0)) {
    chunks.push(readFileSync(0, "utf8"));
  }
  const result = classifyOpenSandboxLogs(chunks.join("\n"));
  const containerStatuses = normalizeContainerStatusEntries(rawStatuses);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ...result, container_statuses: containerStatuses }, null, 2)}\n`);
  } else {
    process.stdout.write(formatClassificationReport(result, { containerStatuses }));
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main(process.argv.slice(2));
