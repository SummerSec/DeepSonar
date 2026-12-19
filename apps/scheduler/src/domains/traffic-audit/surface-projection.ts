/**
 * #1698 暴露面树（Surface Tree）只读流量观测脱敏归一化与聚合（纯函数）。
 *
 * 硬边界（严格响应 PR #1703 评审）：
 * - 仅接受 `traffic_class === "target"` 且未删除的观测记录；
 * - 路径归一化不是脱敏：未知/未定列路径绝不解码后原样回显（同项目合法流量仍可能含姓名、短凭据或业务标识）；
 * - 仅当流量路径命中本画布已确认公开的受控覆盖模板（`knownTemplatePaths`）时，才按该模板路径聚合输出叶节点；
 * - 任何未命中已知公开模板的流量路径一律不返回原始路径、不参与节点/筛选/分组键，仅汇总到粗粒度 `unmatched_observations` 合计中；
 * - 严禁在输出中透出原始 query、Header、Cookie、Token、未确认路径段或请求/响应正文；
 * - 本模块为纯只读投影，绝不写入 `canvas_coverage_items` 或修改覆盖收口门。
 */

export const SURFACE_TRAFFIC_STATUS_CLASSES = [
  "1xx",
  "2xx",
  "3xx",
  "4xx",
  "5xx",
  "other",
] as const;

export type SurfaceTrafficStatusClass = (typeof SURFACE_TRAFFIC_STATUS_CLASSES)[number];

export interface SurfaceTrafficSourceRow {
  traffic_class: string;
  deleted_at?: string | Date | null;
  target_host?: string | null;
  target_port?: number | null;
  scheme?: string | null;
  method?: string | null;
  path_query?: string | null;
  status_code?: number | null;
  observed_at?: string | Date | null;
}

export const SURFACE_TRAFFIC_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "TRACE",
  "CONNECT",
  "OTHER",
] as const;

export type SurfaceTrafficMethod = (typeof SURFACE_TRAFFIC_METHODS)[number];

const KNOWN_HTTP_METHODS = new Set<SurfaceTrafficMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "TRACE",
  "CONNECT",
]);

export interface SurfaceTrafficObservation {
  host: string;
  normalized_path: string;
  observation_count: number;
  methods: SurfaceTrafficMethod[];
  status_classes: SurfaceTrafficStatusClass[];
  status_counts: Partial<Record<SurfaceTrafficStatusClass, number>>;
  last_observed_at: string;
}

export interface SurfaceTrafficUnmatchedSummary {
  observation_count: number;
  methods: SurfaceTrafficMethod[];
  status_classes: SurfaceTrafficStatusClass[];
  status_counts: Partial<Record<SurfaceTrafficStatusClass, number>>;
  last_observed_at: string;
}

export interface SurfaceTrafficAggregationResult {
  items: SurfaceTrafficObservation[];
  total_paths: number;
  total_observations: number;
  matched_observations: number;
  unmatched_observations: number;
  unmatched_summary: SurfaceTrafficUnmatchedSummary;
  truncated: boolean;
}

const MAX_SEGMENT_LENGTH = 120;
const MAX_PATH_LENGTH = 256;
const MAX_HOST_LENGTH = 255;

const PURE_DIGITS_RE = /^\d+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
const PLACEHOLDER_RE = /^(?::\w+|\[\w+\]|\{\w+\})$/;
const JWT_SEGMENT_RE = /^eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?$/;
const PREFIXED_TOKEN_RE = /^(?:sk|pk|tok|pat|ghp|gho|glpat|xoxb|xoxp|deepsonar|bearer)[_-][A-Za-z0-9_-]{8,}$/i;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{24,}$/;
const HTTP_METHOD_PREFIX_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s+/i;

function stripControlChars(input: string): string {
  return input.replace(/[\u0000-\u001f\u007f]/g, "");
}

/**
 * 清洗主机名：剥离协议前缀、userinfo（`user:pass@`）、路径、query 与 fragment。
 */
export function sanitizeSurfaceHost(rawHost: string | null | undefined): string {
  if (!rawHost) return "";
  let value = stripControlChars(String(rawHost)).trim();
  if (!value) return "";
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const cutIndex = value.search(/[/?#]/);
  if (cutIndex >= 0) value = value.slice(0, cutIndex);
  const atIndex = value.lastIndexOf("@");
  if (atIndex >= 0) value = value.slice(atIndex + 1);
  return value.trim().toLowerCase().slice(0, MAX_HOST_LENGTH);
}

function isDynamicOrTokenSegment(segment: string): boolean {
  if (PURE_DIGITS_RE.test(segment)) return true;
  if (UUID_RE.test(segment)) return true;
  if (LONG_HEX_RE.test(segment)) return true;
  if (PLACEHOLDER_RE.test(segment)) return true;
  if (JWT_SEGMENT_RE.test(segment)) return true;
  if (PREFIXED_TOKEN_RE.test(segment)) return true;
  if (
    OPAQUE_TOKEN_RE.test(segment)
    && /[0-9]/.test(segment)
    && /[A-Za-z]/.test(segment)
    && !segment.includes(".")
  ) {
    const hasUpper = /[A-Z]/.test(segment);
    const hasLower = /[a-z]/.test(segment);
    const digitCount = (segment.match(/\d/g) ?? []).length;
    if ((hasUpper && hasLower) || digitCount >= 6) return true;
  }
  return false;
}

function normalizePathSegments(rawPathname: string): string {
  const cleaned = stripControlChars(rawPathname).trim();
  if (!cleaned) return "/";

  const rawParts = cleaned.split("/").filter((part) => part.length > 0);
  const normalizedParts: string[] = [];

  for (const rawPart of rawParts) {
    const withoutMatrix = rawPart.split(";")[0] ?? "";
    if (!withoutMatrix) continue;
    const withoutUserinfo = withoutMatrix.includes("@")
      ? withoutMatrix.slice(withoutMatrix.lastIndexOf("@") + 1)
      : withoutMatrix;
    if (!withoutUserinfo) continue;

    let decoded = withoutUserinfo;
    try {
      decoded = decodeURIComponent(withoutUserinfo);
    } catch {
      decoded = withoutUserinfo;
    }
    decoded = stripControlChars(decoded).trim();
    if (!decoded) continue;

    if (isDynamicOrTokenSegment(decoded) || isDynamicOrTokenSegment(withoutUserinfo)) {
      normalizedParts.push("{id}");
    } else {
      normalizedParts.push(decoded.slice(0, MAX_SEGMENT_LENGTH));
    }
  }

  if (normalizedParts.length === 0) return "/";
  const joined = `/${normalizedParts.join("/")}`;
  return joined.length <= MAX_PATH_LENGTH ? joined : joined.slice(0, MAX_PATH_LENGTH);
}

/**
 * 将原始 `path_query`（可能是相对路径或完整 URL）解析为 `{ host, normalizedPath }`，
 * 仅用于与已知受控路由模板做匹配（绝不将未命中的原始/解码段透出到 API 响应）。
 */
export function normalizeSurfaceTrafficPath(
  rawPathQuery: string | null | undefined,
  fallbackHost?: string | null,
): { host: string; normalizedPath: string } {
  const fallback = sanitizeSurfaceHost(fallbackHost);
  if (!rawPathQuery || !String(rawPathQuery).trim()) {
    return { host: fallback, normalizedPath: "/" };
  }

  const trimmed = stripControlChars(String(rawPathQuery)).trim().replace(HTTP_METHOD_PREFIX_RE, "").trim();

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const urlHost = sanitizeSurfaceHost(parsed.host);
      return {
        host: fallback || urlHost,
        normalizedPath: normalizePathSegments(parsed.pathname),
      };
    } catch {
      const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      const bare = withoutScheme.split(/[?#]/, 1)[0] ?? "";
      const slashIdx = bare.indexOf("/");
      const authority = slashIdx >= 0 ? bare.slice(0, slashIdx) : bare;
      const pathname = slashIdx >= 0 ? bare.slice(slashIdx) : "/";
      return {
        host: fallback || sanitizeSurfaceHost(authority),
        normalizedPath: normalizePathSegments(pathname),
      };
    }
  }

  if (trimmed.startsWith("//")) {
    const bare = trimmed.slice(2).split(/[?#]/, 1)[0] ?? "";
    const slashIdx = bare.indexOf("/");
    const authority = slashIdx >= 0 ? bare.slice(0, slashIdx) : bare;
    const pathname = slashIdx >= 0 ? bare.slice(slashIdx) : "/";
    return {
      host: fallback || sanitizeSurfaceHost(authority),
      normalizedPath: normalizePathSegments(pathname),
    };
  }

  const barePath = trimmed.split(/[?#]/, 1)[0] ?? "/";
  return {
    host: fallback,
    normalizedPath: normalizePathSegments(barePath),
  };
}

interface CompiledRouteTemplate {
  templatePath: string;
  segments: string[];
  staticCount: number;
}

/**
 * 将本画布已确认的公开路由模板（来自覆盖前沿或受控路由清单）编译为安全模板列表。
 * 含占位符（`{id}` / `:id` / `[id]`）的段可匹配单段动态值，输出恒定使用已确认模板文本，绝不回显请求原值。
 */
export function compileKnownSurfaceTemplates(rawTemplates: readonly string[]): CompiledRouteTemplate[] {
  const seen = new Set<string>();
  const compiled: CompiledRouteTemplate[] = [];
  for (const raw of rawTemplates) {
    const trimmed = stripControlChars(String(raw ?? "")).trim().replace(HTTP_METHOD_PREFIX_RE, "").trim();
    if (!trimmed) continue;
    const looksLikePath =
      trimmed.startsWith("/")
      || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      || trimmed.startsWith("//");
    if (!looksLikePath) continue;
    const { normalizedPath } = normalizeSurfaceTrafficPath(trimmed);
    if (seen.has(normalizedPath)) continue;
    seen.add(normalizedPath);
    const segments = normalizedPath.split("/").filter(Boolean);
    const staticCount = segments.filter((seg) => seg !== "{id}").length;
    compiled.push({ templatePath: normalizedPath, segments, staticCount });
  }
  // 静态段越多越优先匹配，确保更具体的模板胜过泛化模板
  compiled.sort((a, b) => b.staticCount - a.staticCount || b.segments.length - a.segments.length || a.templatePath.localeCompare(b.templatePath));
  return compiled;
}

function matchKnownRouteTemplate(
  normalizedPath: string,
  templates: readonly CompiledRouteTemplate[],
): string | null {
  if (templates.length === 0) return null;
  const candidateSegments = normalizedPath.split("/").filter(Boolean);
  for (const tpl of templates) {
    if (tpl.segments.length !== candidateSegments.length) continue;
    let matched = true;
    for (let i = 0; i < tpl.segments.length; i += 1) {
      const tplSeg = tpl.segments[i]!;
      const candSeg = candidateSegments[i]!;
      if (tplSeg === "{id}") continue;
      if (tplSeg !== candSeg) {
        matched = false;
        break;
      }
    }
    if (matched) return tpl.templatePath;
  }
  return null;
}

export function classifySurfaceStatusCode(statusCode: number | null | undefined): SurfaceTrafficStatusClass {
  if (typeof statusCode !== "number" || !Number.isFinite(statusCode)) return "other";
  if (statusCode >= 100 && statusCode < 200) return "1xx";
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}

/**
 * 固定 HTTP 方法枚举白名单：仅放行已知标准方法，其余任意未知方法一律合并为 `OTHER`，绝不回显原始值。
 */
export function normalizeSurfaceHttpMethod(raw: string | null | undefined): SurfaceTrafficMethod | null {
  if (!raw) return null;
  const cleaned = stripControlChars(String(raw)).trim().toUpperCase();
  if (!cleaned) return null;
  if (KNOWN_HTTP_METHODS.has(cleaned as SurfaceTrafficMethod)) {
    return cleaned as SurfaceTrafficMethod;
  }
  return "OTHER";
}

function toIsoTimestamp(raw: string | Date | null | undefined): string {
  if (!raw) return "";
  const date = raw instanceof Date ? raw : new Date(String(raw));
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

/**
 * 将原始流量观测行按已确认公开模板（`knownTemplatePaths`）聚合。
 * - 仅处理 `traffic_class === "target"` 且未软删除记录；
 * - 命中已知模板的观测归入对应模板路径（输出仅含模板文本，绝不回显请求段原文）；
 * - 未命中任何已知公开模板的流量仅累加到 `unmatched_observations` 与 `unmatched_summary` 粗粒度合计，
 *   绝不在 `items` 中回显未确认路径、编码段或未知业务标识。
 */
export function aggregateSurfaceTrafficRecords(
  rows: readonly SurfaceTrafficSourceRow[],
  options: { limit?: number; knownTemplatePaths?: readonly string[] } = {},
): SurfaceTrafficAggregationResult {
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 500)), 1000);
  const compiledTemplates = compileKnownSurfaceTemplates(options.knownTemplatePaths ?? []);

  interface Bucket {
    host: string;
    normalizedPath: string;
    observationCount: number;
    methods: Set<SurfaceTrafficMethod>;
    statusCounts: Partial<Record<SurfaceTrafficStatusClass, number>>;
    lastObservedAt: string;
  }

  const buckets = new Map<string, Bucket>();
  let totalObservations = 0;
  let matchedObservations = 0;
  let unmatchedObservations = 0;
  const unmatchedMethods = new Set<SurfaceTrafficMethod>();
  const unmatchedStatusCounts: Partial<Record<SurfaceTrafficStatusClass, number>> = {};
  let unmatchedLastObservedAt = "";

  for (const row of rows) {
    if (row.traffic_class !== "target") continue;
    if (row.deleted_at) continue;

    const { host, normalizedPath } = normalizeSurfaceTrafficPath(row.path_query, row.target_host);
    const method = normalizeSurfaceHttpMethod(row.method);
    const statusClass = classifySurfaceStatusCode(row.status_code);
    const observedIso = toIsoTimestamp(row.observed_at);

    totalObservations += 1;
    const matchedTemplate = matchKnownRouteTemplate(normalizedPath, compiledTemplates);

    if (!matchedTemplate) {
      // 未命中已确认公开模板：只计粗粒度合计，绝不透出路径或解码段
      unmatchedObservations += 1;
      if (method) unmatchedMethods.add(method);
      unmatchedStatusCounts[statusClass] = (unmatchedStatusCounts[statusClass] ?? 0) + 1;
      if (observedIso && (!unmatchedLastObservedAt || observedIso > unmatchedLastObservedAt)) {
        unmatchedLastObservedAt = observedIso;
      }
      continue;
    }

    matchedObservations += 1;
    const key = `${host}\u0000${matchedTemplate}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        host,
        normalizedPath: matchedTemplate,
        observationCount: 0,
        methods: new Set<SurfaceTrafficMethod>(),
        statusCounts: {},
        lastObservedAt: "",
      };
      buckets.set(key, bucket);
    }

    bucket.observationCount += 1;
    if (method) bucket.methods.add(method);
    bucket.statusCounts[statusClass] = (bucket.statusCounts[statusClass] ?? 0) + 1;
    if (observedIso && (!bucket.lastObservedAt || observedIso > bucket.lastObservedAt)) {
      bucket.lastObservedAt = observedIso;
    }
  }

  const allItems: SurfaceTrafficObservation[] = [...buckets.values()]
    .map((bucket) => ({
      host: bucket.host,
      normalized_path: bucket.normalizedPath,
      observation_count: bucket.observationCount,
      methods: SURFACE_TRAFFIC_METHODS.filter((m) => bucket.methods.has(m)),
      status_classes: SURFACE_TRAFFIC_STATUS_CLASSES.filter(
        (cls) => (bucket.statusCounts[cls] ?? 0) > 0,
      ),
      status_counts: bucket.statusCounts,
      last_observed_at: bucket.lastObservedAt,
    }))
    .sort((a, b) =>
      b.observation_count - a.observation_count
      || a.host.localeCompare(b.host)
      || a.normalized_path.localeCompare(b.normalized_path),
    );

  const truncated = allItems.length > limit;
  return {
    items: truncated ? allItems.slice(0, limit) : allItems,
    total_paths: allItems.length,
    total_observations: totalObservations,
    matched_observations: matchedObservations,
    unmatched_observations: unmatchedObservations,
    unmatched_summary: {
      observation_count: unmatchedObservations,
      methods: SURFACE_TRAFFIC_METHODS.filter((m) => unmatchedMethods.has(m)),
      status_classes: SURFACE_TRAFFIC_STATUS_CLASSES.filter(
        (cls) => (unmatchedStatusCounts[cls] ?? 0) > 0,
      ),
      status_counts: unmatchedStatusCounts,
      last_observed_at: unmatchedLastObservedAt,
    },
    truncated,
  };
}
