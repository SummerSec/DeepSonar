/**
 * #1698 暴露面树（Surface Tree）只读流量观测脱敏归一化与聚合（纯函数）。
 *
 * 硬边界：
 * - 仅接受 `traffic_class === "target"` 且未删除的观测记录；
 * - 彻底剥离 query 参数、fragment、userinfo、矩阵令牌（如 `;jsessionid=`）与动态标识段；
 * - 严禁在输出中透出原始 query、Header、Cookie、Token 或请求/响应正文；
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

export interface SurfaceTrafficObservation {
  host: string;
  normalized_path: string;
  observation_count: number;
  methods: string[];
  status_classes: SurfaceTrafficStatusClass[];
  status_counts: Partial<Record<SurfaceTrafficStatusClass, number>>;
  last_observed_at: string;
}

export interface SurfaceTrafficAggregationResult {
  items: SurfaceTrafficObservation[];
  total_paths: number;
  total_observations: number;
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
  // 识别高熵不透明令牌段（>= 24 字符且同时包含字母与数字，避免误伤常规英文路径如 update-user-profile）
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
    // 剥离路径段内矩阵参数（例如 `/login;jsessionid=SECRET`）
    const withoutMatrix = rawPart.split(";")[0] ?? "";
    if (!withoutMatrix) continue;
    // 防御路径段内混入 `user:pass@` 形态凭据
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
 * 将原始 `path_query`（可能是相对路径或完整 URL）脱敏归一化为 `{ host, normalizedPath }`。
 * 保证输出不含任何 query 参数、fragment、userinfo 或敏感令牌段。
 */
export function normalizeSurfaceTrafficPath(
  rawPathQuery: string | null | undefined,
  fallbackHost?: string | null,
): { host: string; normalizedPath: string } {
  const fallback = sanitizeSurfaceHost(fallbackHost);
  if (!rawPathQuery || !String(rawPathQuery).trim()) {
    return { host: fallback, normalizedPath: "/" };
  }

  const trimmed = stripControlChars(String(rawPathQuery)).trim();

  // 完整 URL（含协议头）优先通过 URL 解析剥离 userinfo、query 与 fragment
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const urlHost = sanitizeSurfaceHost(parsed.host);
      return {
        host: fallback || urlHost,
        normalizedPath: normalizePathSegments(parsed.pathname),
      };
    } catch {
      // URL 解析失败时手工剥离协议头、userinfo、主机、query 和 fragment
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

  // 协议相对 URL（`//user:pass@host/path?token=1`）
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

  // 普通相对路径：在第一个 `?` 或 `#` 处彻底截断
  const barePath = trimmed.split(/[?#]/, 1)[0] ?? "/";
  return {
    host: fallback,
    normalizedPath: normalizePathSegments(barePath),
  };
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

function normalizeHttpMethod(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = stripControlChars(String(raw)).trim().toUpperCase();
  if (!cleaned || !/^[A-Z0-9_-]{1,16}$/.test(cleaned)) return null;
  return cleaned;
}

function toIsoTimestamp(raw: string | Date | null | undefined): string {
  if (!raw) return "";
  const date = raw instanceof Date ? raw : new Date(String(raw));
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

/**
 * 将原始流量观测行脱敏并按 `(host, normalized_path)` 聚合。
 * 仅处理 `traffic_class === "target"` 且未软删除记录。
 */
export function aggregateSurfaceTrafficRecords(
  rows: readonly SurfaceTrafficSourceRow[],
  options: { limit?: number } = {},
): SurfaceTrafficAggregationResult {
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 500)), 1000);

  interface Bucket {
    host: string;
    normalizedPath: string;
    observationCount: number;
    methods: Set<string>;
    statusCounts: Partial<Record<SurfaceTrafficStatusClass, number>>;
    lastObservedAt: string;
  }

  const buckets = new Map<string, Bucket>();
  let totalObservations = 0;

  for (const row of rows) {
    if (row.traffic_class !== "target") continue;
    if (row.deleted_at) continue;

    const { host, normalizedPath } = normalizeSurfaceTrafficPath(row.path_query, row.target_host);
    const key = `${host}\u0000${normalizedPath}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        host,
        normalizedPath,
        observationCount: 0,
        methods: new Set<string>(),
        statusCounts: {},
        lastObservedAt: "",
      };
      buckets.set(key, bucket);
    }

    bucket.observationCount += 1;
    totalObservations += 1;

    const method = normalizeHttpMethod(row.method);
    if (method) bucket.methods.add(method);

    const statusClass = classifySurfaceStatusCode(row.status_code);
    bucket.statusCounts[statusClass] = (bucket.statusCounts[statusClass] ?? 0) + 1;

    const observedIso = toIsoTimestamp(row.observed_at);
    if (observedIso && (!bucket.lastObservedAt || observedIso > bucket.lastObservedAt)) {
      bucket.lastObservedAt = observedIso;
    }
  }

  const allItems: SurfaceTrafficObservation[] = [...buckets.values()]
    .map((bucket) => ({
      host: bucket.host,
      normalized_path: bucket.normalizedPath,
      observation_count: bucket.observationCount,
      methods: [...bucket.methods].sort(),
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
    truncated,
  };
}
