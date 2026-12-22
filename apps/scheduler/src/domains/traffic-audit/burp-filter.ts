import type { RawTrafficPayload } from "./contract.js";
import type { TrafficEvidenceSummary } from "./store.js";

export const BURP_HISTORY_TABS = ["all", "http", "websocket", "dns", "other"] as const;
export type BurpHistoryTab = (typeof BURP_HISTORY_TABS)[number];

export const BURP_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"] as const;
export const BURP_STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx", "other"] as const;
export type BurpStatusClass = (typeof BURP_STATUS_CLASSES)[number];

export const BURP_MIME_TYPES = ["json", "html", "xml", "script", "css", "image", "sse", "binary", "other"] as const;
export type BurpMimeType = (typeof BURP_MIME_TYPES)[number];

export const BURP_SEARCH_LOCATIONS = ["url", "req_headers", "req_body", "resp_headers", "resp_body"] as const;
export type BurpSearchLocation = (typeof BURP_SEARCH_LOCATIONS)[number];

export const DEFAULT_STATIC_HIDE_EXTENSIONS = [
  "css", "js", "mjs", "map", "png", "jpg", "jpeg", "gif", "svg", "ico", "webp", "woff", "woff2", "ttf", "eot",
] as const;

export interface BurpFilterInput {
  historyTab?: BurpHistoryTab;
  inScopeOnly?: boolean;
  authorizedTargets?: readonly string[];
  hasParams?: boolean;
  methods?: readonly string[];
  statusClasses?: readonly BurpStatusClass[];
  mimeTypes?: readonly BurpMimeType[];
  showExtensions?: readonly string[];
  hideExtensions?: readonly string[];
  targetIps?: readonly string[];
  egressIps?: readonly string[];
  targetHosts?: readonly string[];
  protocols?: readonly string[];
  captureStatuses?: readonly string[];
  trafficClasses?: readonly string[];
  agentInstanceIds?: readonly string[];
  q?: string;
  searchIn?: readonly BurpSearchLocation[];
  regex?: boolean;
  caseSensitive?: boolean;
  negativeSearch?: boolean;
}

export class InvalidTrafficFilterError extends Error {
  readonly statusCode = 400;
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function extractPathExtension(pathQuery: string | null | undefined): string | null {
  if (!pathQuery) return null;
  const pathOnly = pathQuery.split("?")[0]?.split("#")[0] ?? "";
  const lastSlash = pathOnly.lastIndexOf("/");
  const segment = lastSlash >= 0 ? pathOnly.slice(lastSlash + 1) : pathOnly;
  const dot = segment.lastIndexOf(".");
  if (dot <= 0 || dot === segment.length - 1) return null;
  const ext = segment.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : null;
}

export function classifyMimeCategory(
  contentType: string | null | undefined,
  protocol: string,
  pathQuery?: string | null,
): BurpMimeType {
  if (protocol === "sse") return "sse";
  const ct = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct.includes("text/event-stream")) return "sse";
  if (ct.includes("json") || ct.endsWith("+json")) return "json";
  if (ct.includes("html")) return "html";
  if (ct.includes("xml") || ct.endsWith("+xml")) return "xml";
  if (ct.includes("javascript") || ct.includes("ecmascript")) return "script";
  if (ct.includes("text/css")) return "css";
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("application/octet-stream") || ct.startsWith("font/") || ct.startsWith("audio/") || ct.startsWith("video/")) {
    return "binary";
  }
  const ext = extractPathExtension(pathQuery);
  if (ext) {
    if (ext === "js" || ext === "mjs") return "script";
    if (ext === "css") return "css";
    if (ext === "json") return "json";
    if (ext === "html" || ext === "htm") return "html";
    if (ext === "xml") return "xml";
    if (["png", "jpg", "jpeg", "gif", "svg", "ico", "webp"].includes(ext)) return "image";
    if (["woff", "woff2", "ttf", "eot", "wasm", "zip", "pdf"].includes(ext)) return "binary";
  }
  return "other";
}

export function extractResponseContentType(payload: RawTrafficPayload | null | undefined): string | null {
  const headers = payload?.response?.headers;
  if (!headers) return null;
  for (const [k, v] of headers) {
    if (k.toLowerCase() === "content-type") return v;
  }
  return null;
}

export function detectHasParams(
  pathQuery: string | null | undefined,
  summary: Record<string, unknown>,
  payload?: RawTrafficPayload | null,
): boolean {
  if (typeof summary.has_params === "boolean") return summary.has_params;
  if (pathQuery && pathQuery.includes("?") && pathQuery.split("?")[1]?.trim()) return true;
  if (typeof summary.request_bytes === "number" && summary.request_bytes > 0) return true;
  if (payload?.request?.body_base64 && payload.request.body_base64.length > 0) return true;
  if (payload?.request?.body_blob && payload.request.body_blob.bytes > 0) return true;
  return false;
}

export function matchesHistoryTab(protocol: string, tab: BurpHistoryTab | undefined): boolean {
  if (!tab || tab === "all") return true;
  if (tab === "http") return protocol === "http" || protocol === "https" || protocol === "sse";
  if (tab === "websocket") return protocol === "ws" || protocol === "wss";
  if (tab === "dns") return protocol === "dns_udp" || protocol === "dns_tcp" || protocol === "doh_dot";
  return protocol === "tcp" || protocol === "udp" || protocol === "unknown";
}

export function statusCodeClass(statusCode: number | null | undefined): BurpStatusClass {
  if (typeof statusCode !== "number") return "other";
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}

export function hostMatchesScopeTargets(host: string | null | undefined, targets: readonly string[]): boolean {
  if (targets.length === 0) return true;
  const h = (host ?? "").trim().toLowerCase();
  if (!h) return false;
  return targets.some((raw) => {
    const t = raw.trim().toLowerCase();
    if (!t) return false;
    if (t.startsWith("*.")) {
      const suffix = t.slice(1);
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return h === t;
  });
}

const REGEX_TEST_BUDGET_MS = 50;

/** User regex runs only on a length-capped slice and a wall-clock budget, so a nested quantifier cannot stall the event loop. */
export function compileSearchMatcher(input: {
  q?: string;
  regex?: boolean;
  caseSensitive?: boolean;
}): ((text: string) => boolean) | null {
  const query = input.q?.trim();
  if (!query) return null;
  if (input.regex) {
    if (query.length > 128) {
      throw new InvalidTrafficFilterError("INVALID_REGEX", "正则表达式长度不能超过 128 个字符");
    }
    if (/\([^)]*[+*][^)]*\)[+*]|\([^)]*\)[+*]\+|\\[1-9]\d*\{/.test(query)) {
      throw new InvalidTrafficFilterError("INVALID_REGEX", "正则包含不受支持的嵌套量词");
    }
    let re: RegExp;
    try {
      re = new RegExp(query, input.caseSensitive ? "" : "i");
    } catch (error) {
      throw new InvalidTrafficFilterError(
        "INVALID_REGEX",
        `非法正则表达式：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return (text: string) => {
      const sample = text.length > 8192 ? text.slice(0, 8192) : text;
      const started = Date.now();
      let last = 0;
      re.lastIndex = 0;
      const hit = re.test(sample);
      last = Date.now() - started;
      if (last > REGEX_TEST_BUDGET_MS) {
        throw new InvalidTrafficFilterError("REGEX_TIMEOUT", "正则匹配超时，请缩小表达式或搜索范围");
      }
      return hit;
    };
  }
  const needle = input.caseSensitive ? query : query.toLowerCase();
  return (text: string) => (input.caseSensitive ? text.includes(needle) : text.toLowerCase().includes(needle));
}

function decodeBase64Utf8(b64: string | null | undefined): string {
  if (!b64) return "";
  try {
    return Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function headersText(headers: Array<[string, string]> | undefined): string {
  if (!headers || headers.length === 0) return "";
  return headers.map(([k, v]) => `${k}: ${v}`).join("\n");
}

export function needsPayloadForBurpFilter(filters: BurpFilterInput): boolean {
  const hasQuery = Boolean(filters.q?.trim());
  const locations = filters.searchIn && filters.searchIn.length > 0
    ? filters.searchIn
    : BURP_SEARCH_LOCATIONS;
  if (hasQuery && locations.some((loc) => loc !== "url")) return true;
  return false;
}

export function evaluateBurpFilters(
  record: TrafficEvidenceSummary,
  payload: RawTrafficPayload | null,
  filters: BurpFilterInput,
  matcher: ((text: string) => boolean) | null,
): { matched: boolean; matchedIn: BurpSearchLocation[] } {
  if (!matchesHistoryTab(record.protocol, filters.historyTab)) {
    return { matched: false, matchedIn: [] };
  }

  if (filters.inScopeOnly) {
    if (record.traffic_class !== "target") return { matched: false, matchedIn: [] };
    if (filters.authorizedTargets && filters.authorizedTargets.length > 0) {
      if (!hostMatchesScopeTargets(record.target_host, filters.authorizedTargets)) {
        return { matched: false, matchedIn: [] };
      }
    }
  }

  if (filters.hasParams && !detectHasParams(record.path_query, record.summary, payload)) {
    return { matched: false, matchedIn: [] };
  }

  if (filters.methods && filters.methods.length > 0) {
    const allowed = new Set(filters.methods.map((m) => m.toUpperCase()));
    if (!record.method || !allowed.has(record.method.toUpperCase())) {
      return { matched: false, matchedIn: [] };
    }
  }

  if (filters.statusClasses && filters.statusClasses.length > 0) {
    const allowed = new Set(filters.statusClasses);
    if (!allowed.has(statusCodeClass(record.status_code))) {
      return { matched: false, matchedIn: [] };
    }
  }

  if (filters.targetIps && filters.targetIps.length > 0) {
    const allowed = new Set(filters.targetIps);
    const key = record.observed_target_ip === "unknown" ? "__unknown__" : record.observed_target_ip;
    if (!allowed.has(key) && !(key === "__unknown__" && allowed.has("unknown"))) {
      return { matched: false, matchedIn: [] };
    }
  }

  if (filters.egressIps && filters.egressIps.length > 0) {
    const allowed = new Set(filters.egressIps);
    const key = record.observed_egress_ip === "unknown" ? "__unknown__" : record.observed_egress_ip;
    if (!allowed.has(key) && !(key === "__unknown__" && allowed.has("unknown"))) {
      return { matched: false, matchedIn: [] };
    }
  }

  if (filters.targetHosts && filters.targetHosts.length > 0) {
    const allowed = new Set(filters.targetHosts.map((h) => h.toLowerCase()));
    if (!record.target_host || !allowed.has(record.target_host.toLowerCase())) {
      return { matched: false, matchedIn: [] };
    }
  }

  if (filters.protocols && filters.protocols.length > 0) {
    const allowed = new Set(filters.protocols);
    if (!allowed.has(record.protocol)) return { matched: false, matchedIn: [] };
  }

  if (filters.captureStatuses && filters.captureStatuses.length > 0) {
    const allowed = new Set(filters.captureStatuses);
    if (!allowed.has(record.capture_status)) return { matched: false, matchedIn: [] };
  }

  if (filters.trafficClasses && filters.trafficClasses.length > 0) {
    const allowed = new Set(filters.trafficClasses);
    if (!allowed.has(record.traffic_class)) return { matched: false, matchedIn: [] };
  }

  if (filters.agentInstanceIds && filters.agentInstanceIds.length > 0) {
    const allowed = new Set(filters.agentInstanceIds);
    const key = record.agent_instance_id ?? "__unknown__";
    if (!allowed.has(key)) return { matched: false, matchedIn: [] };
  }

  const ext = extractPathExtension(record.path_query);
  if (filters.showExtensions && filters.showExtensions.length > 0) {
    const allowed = new Set(filters.showExtensions.map((e) => e.replace(/^\./, "").toLowerCase()));
    if (!ext || !allowed.has(ext)) return { matched: false, matchedIn: [] };
  }
  if (filters.hideExtensions && filters.hideExtensions.length > 0 && ext) {
    const hidden = new Set(filters.hideExtensions.map((e) => e.replace(/^\./, "").toLowerCase()));
    if (hidden.has(ext)) return { matched: false, matchedIn: [] };
  }

  if (filters.mimeTypes && filters.mimeTypes.length > 0) {
    const storedMime = typeof record.summary.response_mime === "string"
      ? (record.summary.response_mime as BurpMimeType)
      : classifyMimeCategory(extractResponseContentType(payload), record.protocol, record.path_query);
    const allowed = new Set(filters.mimeTypes);
    if (!allowed.has(storedMime)) return { matched: false, matchedIn: [] };
  }

  if (!matcher) return { matched: true, matchedIn: [] };

  const locations = filters.searchIn && filters.searchIn.length > 0
    ? filters.searchIn
    : BURP_SEARCH_LOCATIONS;

  const matchedIn: BurpSearchLocation[] = [];
  for (const loc of locations) {
    let text = "";
    if (loc === "url") {
      text = [
        record.id,
        record.method ?? "",
        record.scheme ?? "",
        record.target_host ?? "",
        record.target_port !== null ? String(record.target_port) : "",
        record.path_query ?? "",
        record.agent_instance_id ?? "",
        record.protocol,
      ].join(" ");
    } else if (loc === "req_headers" && payload?.request) {
      text = headersText(payload.request.headers);
    } else if (loc === "req_body" && payload) {
      const parts: string[] = [];
      if (payload.request?.body_base64) parts.push(decodeBase64Utf8(payload.request.body_base64));
      if (payload.ws_frames) {
        for (const f of payload.ws_frames) {
          if (f.from_client) parts.push(decodeBase64Utf8(f.payload_base64));
        }
      }
      if (payload.dns) parts.push(JSON.stringify(payload.dns));
      text = parts.join("\n");
    } else if (loc === "resp_headers" && payload?.response) {
      text = headersText(payload.response.headers);
    } else if (loc === "resp_body" && payload) {
      const parts: string[] = [];
      if (payload.response?.body_base64) parts.push(decodeBase64Utf8(payload.response.body_base64));
      if (payload.sse_events) parts.push(payload.sse_events.map((e) => `${e.event ?? ""} ${e.data}`).join("\n"));
      if (payload.ws_frames) {
        for (const f of payload.ws_frames) {
          if (!f.from_client) parts.push(decodeBase64Utf8(f.payload_base64));
        }
      }
      if (payload.dns) parts.push(JSON.stringify(payload.dns));
      text = parts.join("\n");
    }
    if (text && matcher(text)) matchedIn.push(loc);
  }

  const positiveHit = matchedIn.length > 0;
  if (filters.negativeSearch) {
    return { matched: !positiveHit, matchedIn: [] };
  }
  return { matched: positiveHit, matchedIn };
}
