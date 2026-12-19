/**
 * #1698 暴露面树（Surface Tree）纯函数领域模型与三列只读布局。
 *
 * 严格约束：
 * - 统一称「暴露面树（Surface Tree）」，严禁使用「资产树」；
 * - 五态保真：绝不把 `blocked` / `ruled_out` 合并写成「已测」；
 * - 只读分层：覆盖前沿（`canvas_coverage_items`）与流量观测（`traffic_class=target`）严格分层，
 *   仅流量观测路径绝不标为「未测」或「安全」，无流量观测也绝不标为「未测」或「安全」；
 * - 首屏脱敏：展示前再次防御性剥离 query、fragment、userinfo 与令牌段；
 * - 权限分裂：无 `findings:read` 时彻底隐藏右列 Finding 节点、数量与关联连线。
 */
import type { CoverageItemStatus, CoverageSurfaceKind } from "@deepsonar/shared-types";
import type { Edge, Node } from "@xyflow/react";
import type { FindingSummary } from "../api";
import type {
  CoverageFrontierItem,
  CoverageFrontierSummary,
  SurfaceTrafficMethod,
  SurfaceTrafficObservation,
  TaskTrafficCaptureState,
} from "./surface-tree-api";

export type ResearchMapMode = "execution" | "surface";
export type SurfaceFindingsAccess = "allowed" | "forbidden" | "unavailable";

export const RESEARCH_MAP_MODE_QUERY = "map";

export function readResearchMapMode(searchParams: URLSearchParams): ResearchMapMode {
  return searchParams.get(RESEARCH_MAP_MODE_QUERY) === "surface" ? "surface" : "execution";
}

export function writeResearchMapMode(
  searchParams: URLSearchParams,
  mode: ResearchMapMode,
): URLSearchParams {
  const next = new URLSearchParams(searchParams);
  if (mode === "surface") next.set(RESEARCH_MAP_MODE_QUERY, "surface");
  else next.delete(RESEARCH_MAP_MODE_QUERY);
  return next;
}

export const COVERAGE_STATUS_ORDER: readonly CoverageItemStatus[] = [
  "in_progress",
  "untested",
  "blocked",
  "tested",
  "ruled_out",
];

export const COVERAGE_STATUS_LABELS: Readonly<Record<CoverageItemStatus, string>> = {
  untested: "未测",
  in_progress: "测试中",
  tested: "已测",
  blocked: "受阻",
  ruled_out: "已排除",
};

/** 暴露面分类中文映射（禁止将 `asset` 译为「资产」以防与共享文件资产冲突）。 */
export const COVERAGE_SURFACE_KIND_LABELS: Readonly<Record<CoverageSurfaceKind, string>> = {
  endpoint: "端点",
  module: "模块",
  boundary: "边界",
  role_matrix: "角色矩阵",
  asset: "目标对象",
  other: "其他",
};

export const SURFACE_TRAFFIC_METHOD_ORDER: readonly SurfaceTrafficMethod[] = [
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
];

const KNOWN_SURFACE_METHODS = new Set<string>(SURFACE_TRAFFIC_METHOD_ORDER.filter((m) => m !== "OTHER"));

/** 防御性白名单归一化 HTTP 方法：未知方法一律合并为 `OTHER`，绝不回显原始值。 */
export function sanitizeSurfaceTrafficMethods(rawMethods: readonly string[] | null | undefined): SurfaceTrafficMethod[] {
  if (!Array.isArray(rawMethods) || rawMethods.length === 0) return [];
  const allowed = new Set<SurfaceTrafficMethod>();
  for (const raw of rawMethods) {
    const cleaned = stripControlChars(String(raw ?? "")).trim().toUpperCase();
    if (!cleaned) continue;
    allowed.add(KNOWN_SURFACE_METHODS.has(cleaned) ? (cleaned as SurfaceTrafficMethod) : "OTHER");
  }
  return SURFACE_TRAFFIC_METHOD_ORDER.filter((m) => allowed.has(m));
}

export function formatSurfaceTrafficMethods(rawMethods: readonly string[] | null | undefined, separator = " / "): string {
  const safe = sanitizeSurfaceTrafficMethods(rawMethods);
  if (safe.length === 0) return "";
  return safe.map((m) => (m === "OTHER" ? "其他" : m)).join(separator);
}

export const TRAFFIC_CAPTURE_STATE_LABELS: Readonly<Record<TaskTrafficCaptureState, string>> = {
  observed: "已观测到目标流量",
  no_traffic_observed: "已接入采集，未观测到目标流量",
  not_attached: "未接入流量采集",
  incomplete: "流量采集不完整",
  failed: "流量采集失败",
};

export const SURFACE_COLLAPSE_OVER = 10;
export const SURFACE_TARGET_KEY = "\u0000surface-target";

const ROW_GAP = 42;
const FINDING_ROW_GAP = 72;
const GOAL_WIDTH = 252;
const COL_GAP = 64;
const DEPTH_WIDTH = 316;
const FINDING_GAP = 104;

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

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

function isSensitiveOrDynamicSegment(segment: string): boolean {
  if (
    PURE_DIGITS_RE.test(segment)
    || UUID_RE.test(segment)
    || LONG_HEX_RE.test(segment)
    || PLACEHOLDER_RE.test(segment)
    || JWT_SEGMENT_RE.test(segment)
    || PREFIXED_TOKEN_RE.test(segment)
  ) {
    return true;
  }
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

function sanitizeHost(raw: string | null | undefined): string {
  if (!raw) return "";
  let value = stripControlChars(String(raw)).trim();
  if (!value) return "";
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const cut = value.search(/[/?#]/);
  if (cut >= 0) value = value.slice(0, cut);
  const at = value.lastIndexOf("@");
  if (at >= 0) value = value.slice(at + 1);
  return value.trim().toLowerCase().slice(0, 255);
}

function normalizeUrlSegments(rawPathname: string): string {
  const parts = stripControlChars(rawPathname)
    .split("/")
    .filter((segment) => segment.length > 0);
  const normalized: string[] = [];
  for (const rawPart of parts) {
    const noMatrix = rawPart.split(";")[0] ?? "";
    if (!noMatrix) continue;
    const noUser = noMatrix.includes("@") ? noMatrix.slice(noMatrix.lastIndexOf("@") + 1) : noMatrix;
    if (!noUser) continue;
    let decoded = noUser;
    try {
      decoded = decodeURIComponent(noUser);
    } catch {
      decoded = noUser;
    }
    decoded = stripControlChars(decoded).trim();
    if (!decoded) continue;
    normalized.push(
      isSensitiveOrDynamicSegment(decoded) || isSensitiveOrDynamicSegment(noUser)
        ? "{id}"
        : decoded.slice(0, 120),
    );
  }
  return normalized.length > 0 ? `/${normalized.join("/")}` : "/";
}

/**
 * 前端防御性脱敏：展示前再次剥离 query 参数、fragment、userinfo 与敏感令牌。
 */
export function sanitizeSurfaceDisplayPath(raw: string): string {
  const cleaned = stripControlChars(String(raw ?? "")).trim();
  if (!cleaned) return "/";

  const withoutMethod = cleaned.replace(HTTP_METHOD_PREFIX_RE, "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(withoutMethod)) {
    try {
      const parsed = new URL(withoutMethod);
      return normalizeUrlSegments(parsed.pathname);
    } catch {
      const withoutScheme = withoutMethod.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      const bare = withoutScheme.split(/[?#]/, 1)[0] ?? "";
      const slashIdx = bare.indexOf("/");
      return normalizeUrlSegments(slashIdx >= 0 ? bare.slice(slashIdx) : "/");
    }
  }
  if (withoutMethod.startsWith("//")) {
    const bare = withoutMethod.slice(2).split(/[?#]/, 1)[0] ?? "";
    const slashIdx = bare.indexOf("/");
    return normalizeUrlSegments(slashIdx >= 0 ? bare.slice(slashIdx) : "/");
  }
  if (withoutMethod.startsWith("/")) {
    const bare = withoutMethod.split(/[?#]/, 1)[0] ?? "/";
    return normalizeUrlSegments(bare);
  }
  // 非 URL 路径条目（如 `module:auth-service`）：剥离 query/fragment/userinfo 与内联 token
  const bare = cleaned.split(/[?#]/, 1)[0] ?? cleaned;
  const noMatrix = bare.split(";")[0] ?? bare;
  return noMatrix
    .replace(/\b(?:[A-Za-z0-9._-]+:[^@\s/]+@)/g, "")
    .replace(/\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*)/gi, "Bearer {redacted}")
    .replace(JWT_SEGMENT_RE, "{id}")
    .trim() || "/";
}

export function emptyCoverageSummary(): CoverageFrontierSummary {
  return {
    untested: 0,
    in_progress: 0,
    tested: 0,
    blocked: 0,
    ruled_out: 0,
    total: 0,
  };
}

function addStatusCount(target: CoverageFrontierSummary, status: CoverageItemStatus, delta = 1): void {
  target[status] += delta;
  target.total += delta;
}

function mergeSummary(target: CoverageFrontierSummary, source: CoverageFrontierSummary): void {
  target.untested += source.untested;
  target.in_progress += source.in_progress;
  target.tested += source.tested;
  target.blocked += source.blocked;
  target.ruled_out += source.ruled_out;
  target.total += source.total;
}

/**
 * 五态保真摘要：逐项呈现非零状态，绝不将受阻或已排除合并写为「已测」。
 */
export function formatFiveStateBreakdown(summary: CoverageFrontierSummary): string {
  const parts: string[] = [];
  const displayOrder: CoverageItemStatus[] = ["tested", "in_progress", "untested", "blocked", "ruled_out"];
  for (const status of displayOrder) {
    const count = summary[status];
    if (count > 0) parts.push(`${COVERAGE_STATUS_LABELS[status]} ${count}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "暂无覆盖前沿定列";
}

/**
 * 收口门状态文案（五态保真）：区分「已测」「受阻」「已排除」，绝不写成「全部已测」。
 */
export function describeCoverageFiveStateSummary(summary: CoverageFrontierSummary): string {
  if (summary.total === 0) return "尚未定列覆盖前沿条目";
  const openCount = summary.untested + summary.in_progress;
  const detail = formatFiveStateBreakdown(summary);
  if (openCount === 0) {
    return `待测盲区已清零（${detail}）`;
  }
  return `剩余待测/测试中 ${openCount} 项（${detail}）`;
}

export interface SurfaceLeafEntry {
  treeKey: string;
  displayPath: string;
  host: string;
  matchPath: string | null;
  coverageItems: CoverageFrontierItem[];
  traffic: SurfaceTrafficObservation | null;
}

export type SurfaceNodeLayer = "coverage" | "coverage_with_traffic" | "traffic_only" | "prefix_group";

export interface SurfaceGoalFlowData extends Record<string, unknown> {
  kind: "goal";
  label: string;
  path: string;
  collapsed: boolean;
  children: number;
  summary: CoverageFrontierSummary;
  trafficPathCount: number;
  trafficObservationCount: number;
  captureState: TaskTrafficCaptureState | null;
  findingsAccess: SurfaceFindingsAccess;
  findingCount: number | null;
}

export interface SurfacePathFlowData extends Record<string, unknown> {
  kind: "surface";
  label: string;
  fullPath: string;
  treeKey: string;
  host: string;
  layer: SurfaceNodeLayer;
  collapsed: boolean;
  children: number;
  /** 自身覆盖条目 */
  ownCoverageItems: CoverageFrontierItem[];
  /** 当前子树五态汇总（严格基于覆盖前沿，不含仅流量观测路径） */
  subtreeSummary: CoverageFrontierSummary;
  /** 自身流量观测（只读） */
  ownTraffic: SurfaceTrafficObservation | null;
  /** 当前子树累计流量观测次数 */
  subtreeTrafficObservations: number;
  /** 当前子树中仅流量观测（未定列）的路径数 */
  subtreeTrafficOnlyPaths: number;
  /** 关联到本节点或其折叠子树的 Finding 数量；无权限时为 null */
  linkedFindingCount: number | null;
}

export interface SurfaceFindingFlowData extends Record<string, unknown> {
  kind: "finding";
  findingId: string;
  label: string;
  severity: string;
  verifyStatus: string;
  location: string;
  profile: string;
  summary: string;
  matchedSurfaceKeys: string[];
}

export type SurfaceFlowData = SurfaceGoalFlowData | SurfacePathFlowData | SurfaceFindingFlowData;

interface PrefixTreeNode {
  key: string;
  segmentLabel: string;
  host: string;
  entry?: SurfaceLeafEntry;
  children: Map<string, PrefixTreeNode>;
  subtreeSummary: CoverageFrontierSummary;
  subtreeTrafficObservations: number;
  subtreeTrafficOnlyPaths: number;
}

interface ParsedSurfaceLocator {
  host: string;
  treeSegments: string[];
  segmentDisplayOverrides: Map<string, string>;
  displayPath: string;
  matchPath: string | null;
}

function extractHostFromCoverageItem(item: CoverageFrontierItem): string {
  const detailsHost = typeof item.details?.host === "string"
    ? item.details.host
    : typeof item.details?.target_host === "string"
      ? item.details.target_host
      : null;
  if (detailsHost) return sanitizeHost(detailsHost);
  const raw = item.item_key.trim().replace(HTTP_METHOD_PREFIX_RE, "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      return sanitizeHost(new URL(raw).host);
    } catch {
      return "";
    }
  }
  return "";
}

function parseCoverageItemLocator(item: CoverageFrontierItem, multiHost: boolean): ParsedSurfaceLocator {
  const raw = stripControlChars(item.item_key).trim();
  const withoutMethod = raw.replace(HTTP_METHOD_PREFIX_RE, "").trim();
  const host = extractHostFromCoverageItem(item);
  const segmentDisplayOverrides = new Map<string, string>();

  const looksLikeUrlPath =
    withoutMethod.startsWith("/")
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(withoutMethod)
    || withoutMethod.startsWith("//");

  if (looksLikeUrlPath) {
    const normalizedPath = sanitizeSurfaceDisplayPath(withoutMethod);
    const pathSegments = normalizedPath.split("/").filter(Boolean);
    const treeSegments: string[] = [];
    if (multiHost) {
      const hostSeg = `@host:${host || "unknown"}`;
      treeSegments.push(hostSeg);
      segmentDisplayOverrides.set(`/${hostSeg}`, host || "未记录主机");
    }
    if (pathSegments.length === 0) {
      treeSegments.push("@root");
      segmentDisplayOverrides.set(`/${treeSegments.join("/")}`, "/");
    } else {
      treeSegments.push(...pathSegments);
    }
    return {
      host,
      treeSegments,
      segmentDisplayOverrides,
      displayPath: normalizedPath,
      matchPath: normalizedPath,
    };
  }

  // 非 URL 路径定列项（例如 module:auth / boundary:tenant-isolation / role_matrix:admin）
  const sanitized = sanitizeSurfaceDisplayPath(raw);
  const kindPrefix = `@kind:${item.surface_kind}`;
  const kindLabel = COVERAGE_SURFACE_KIND_LABELS[item.surface_kind] ?? item.surface_kind;
  const cleanedTail = sanitized.replace(new RegExp(`^${item.surface_kind}[:/]+`, "i"), "").trim() || sanitized;
  const tailSegments = cleanedTail.split(/[/:]+/).filter(Boolean);
  const treeSegments = [kindPrefix, ...(tailSegments.length > 0 ? tailSegments : [sanitized])];
  segmentDisplayOverrides.set(`/${kindPrefix}`, kindLabel);

  return {
    host,
    treeSegments,
    segmentDisplayOverrides,
    displayPath: sanitized,
    matchPath: null,
  };
}

function parseTrafficLocator(obs: SurfaceTrafficObservation, multiHost: boolean): ParsedSurfaceLocator {
  const host = sanitizeHost(obs.host);
  const normalizedPath = sanitizeSurfaceDisplayPath(obs.normalized_path);
  const pathSegments = normalizedPath.split("/").filter(Boolean);
  const segmentDisplayOverrides = new Map<string, string>();
  const treeSegments: string[] = [];
  if (multiHost) {
    const hostSeg = `@host:${host || "unknown"}`;
    treeSegments.push(hostSeg);
    segmentDisplayOverrides.set(`/${hostSeg}`, host || "未记录主机");
  }
  if (pathSegments.length === 0) {
    treeSegments.push("@root");
    segmentDisplayOverrides.set(`/${treeSegments.join("/")}`, "/");
  } else {
    treeSegments.push(...pathSegments);
  }
  return {
    host,
    treeSegments,
    segmentDisplayOverrides,
    displayPath: normalizedPath,
    matchPath: normalizedPath,
  };
}

function startsCollapsed(node: PrefixTreeNode): boolean {
  return (
    node.children.size > SURFACE_COLLAPSE_OVER
    && [...node.children.values()].every((child) => child.children.size === 0)
  );
}

function extractNormalizedPathsFromText(text: string | null | undefined): string[] {
  if (!text) return [];
  const results = new Set<string>();
  const trimmed = stripControlChars(text).trim();
  if (!trimmed) return [];

  // 1. 直接就是 URL 或路径
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\/)/i.test(trimmed)) {
    results.add(sanitizeSurfaceDisplayPath(trimmed));
  }

  // 2. 文本中内嵌的 URL（如 https://api.example.com/api/orders/123?token=abc）
  for (const match of trimmed.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) {
    results.add(sanitizeSurfaceDisplayPath(match[0]));
  }

  // 3. 文本中内嵌的 `/xxx/yyy` 路径
  for (const match of trimmed.matchAll(/(?:^|[\s([{"'`])(\/[A-Za-z0-9._~:@!$&'*+,;=%{}-]+(?:\/[A-Za-z0-9._~:@!$&'*+,;=%{}-]*)*)/g)) {
    const candidate = match[1];
    if (candidate && candidate.length > 1) {
      results.add(sanitizeSurfaceDisplayPath(candidate));
    }
  }

  return [...results];
}

function matchFindingToEntryKeys(
  finding: FindingSummary,
  entriesByPath: ReadonlyMap<string, string[]>,
  entriesByRawKey: ReadonlyMap<string, string>,
): string[] {
  const matched = new Set<string>();
  const candidates = [
    ...extractNormalizedPathsFromText(finding.location),
    ...extractNormalizedPathsFromText(finding.title),
    ...extractNormalizedPathsFromText(finding.summary),
  ];

  // 先做直接路径精确匹配
  for (const pathCandidate of candidates) {
    const exactKeys = entriesByPath.get(pathCandidate);
    if (exactKeys) {
      for (const k of exactKeys) matched.add(k);
    }
  }

  // 若无精确路径匹配，尝试按前缀或 item_key 原文匹配
  if (matched.size === 0) {
    const haystack = [finding.location ?? "", finding.title, finding.summary ?? "", ...(finding.tags_json ?? [])]
      .join(" ")
      .toLowerCase();
    for (const [rawKeyLower, treeKey] of entriesByRawKey) {
      if (rawKeyLower.length >= 3 && haystack.includes(rawKeyLower)) {
        matched.add(treeKey);
      }
    }
  }

  // 若仍无匹配但候选路径包含某已存在路径的前缀（最长前缀优先）
  if (matched.size === 0 && candidates.length > 0) {
    let bestLen = 0;
    let bestKeys: string[] = [];
    for (const [knownPath, keys] of entriesByPath) {
      if (knownPath === "/") continue;
      for (const candidate of candidates) {
        if (
          (candidate.startsWith(`${knownPath}/`) || knownPath.startsWith(`${candidate}/`))
          && knownPath.length > bestLen
        ) {
          bestLen = knownPath.length;
          bestKeys = keys;
        }
      }
    }
    for (const k of bestKeys) matched.add(k);
  }

  return [...matched];
}

export interface BuildSurfaceTreeInput {
  canvasId: string;
  projectId?: string | null;
  taskTitle: string;
  coverageItems: readonly CoverageFrontierItem[];
  coverageSummary: CoverageFrontierSummary;
  trafficItems: readonly SurfaceTrafficObservation[];
  trafficTotalObservations?: number;
  captureState: TaskTrafficCaptureState | null;
  findings: readonly FindingSummary[];
  findingsAccess: SurfaceFindingsAccess;
  showTrafficOnly: boolean;
  toggledKeys: ReadonlySet<string>;
  searchQuery?: string;
}

export interface BuiltSurfaceTree {
  nodes: Node<SurfaceFlowData>[];
  edges: Edge[];
  /** 每个 Finding ID 对应的原始目标 treeKey 列表（用于折叠态与高亮回溯） */
  findingTargetTreeKeys: ReadonlyMap<string, readonly string[]>;
  /** 每个渲染节点 ID 对应的 treeKey（目标根为 SURFACE_TARGET_KEY） */
  treeKeyByNodeId: ReadonlyMap<string, string>;
  /** 统计摘要 */
  stats: {
    visibleCoverageCount: number;
    visibleTrafficPathCount: number;
    trafficOnlyPathCount: number;
    totalTrafficObservations: number;
    visibleFindingCount: number | null;
  };
}

export function buildSurfaceTreeModel(input: BuildSurfaceTreeInput): BuiltSurfaceTree {
  const query = (input.searchQuery ?? "").trim().toLowerCase();

  // 防御性隔离：严格过滤到当前 canvasId / projectId
  const scopedCoverage = input.coverageItems.filter(
    (item) =>
      item.canvas_id === input.canvasId
      && (!input.projectId || item.project_id === input.projectId),
  );

  // 权限硬边界：无 findings:read 时彻底清空 Finding，绝不构建节点或连线
  const scopedFindings = input.findingsAccess === "allowed"
    ? input.findings.filter(
        (f) =>
          (!f.canvas_id || f.canvas_id === input.canvasId)
          && (!input.projectId || f.project_id === input.projectId),
      )
    : [];

  // 统计是否存在多个不同 host
  const distinctHosts = new Set<string>();
  for (const item of scopedCoverage) {
    const host = extractHostFromCoverageItem(item);
    if (host) distinctHosts.add(host);
  }
  for (const obs of input.trafficItems) {
    const host = sanitizeHost(obs.host);
    if (host) distinctHosts.add(host);
  }
  const multiHost = distinctHosts.size > 1;

  const entries = new Map<string, SurfaceLeafEntry>();
  const displayOverrides = new Map<string, string>();

  // 1. 载入覆盖前沿层（定列分母），同时防御性脱敏 item_key 以免模型节点缓存敏感 query/token
  for (const item of scopedCoverage) {
    const locator = parseCoverageItemLocator(item, multiHost);
    const sanitizedItem: CoverageFrontierItem = {
      ...item,
      item_key: sanitizeSurfaceDisplayPath(item.item_key),
    };
    const treeKey = `/${locator.treeSegments.join("/")}`;
    for (const [k, label] of locator.segmentDisplayOverrides) {
      displayOverrides.set(k, label);
    }
    let entry = entries.get(treeKey);
    if (!entry) {
      entry = {
        treeKey,
        displayPath: locator.displayPath,
        host: locator.host,
        matchPath: locator.matchPath,
        coverageItems: [],
        traffic: null,
      };
      entries.set(treeKey, entry);
    }
    entry.coverageItems.push(sanitizedItem);
  }

  // 建立 (matchPath -> treeKey) 索引，用于当覆盖项缺 host 时仍能关联单 host 流量观测
  const singleHostCoverageByPath = new Map<string, SurfaceLeafEntry>();
  if (!multiHost) {
    for (const entry of entries.values()) {
      if (entry.matchPath && !singleHostCoverageByPath.has(entry.matchPath)) {
        singleHostCoverageByPath.set(entry.matchPath, entry);
      }
    }
  }

  // 2. 叠加只读流量观测层（严格只叠加已匹配本画布公开覆盖模板的观测；未定列路径绝不渲染为叶节点或筛选键）
  let totalTrafficObservations = 0;
  let trafficOnlyPathCount = 0;

  for (const rawObs of input.trafficItems) {
    const host = sanitizeHost(rawObs.host);
    const normalizedPath = sanitizeSurfaceDisplayPath(rawObs.normalized_path);
    const cleanObs: SurfaceTrafficObservation = {
      ...rawObs,
      host,
      normalized_path: normalizedPath,
      methods: sanitizeSurfaceTrafficMethods(rawObs.methods),
    };
    totalTrafficObservations += cleanObs.observation_count;

    const locator = parseTrafficLocator(cleanObs, multiHost);
    const treeKey = `/${locator.treeSegments.join("/")}`;

    const existing = entries.get(treeKey) ?? (!multiHost ? singleHostCoverageByPath.get(normalizedPath) : undefined);
    if (existing) {
      if (!existing.traffic) {
        existing.traffic = cleanObs;
      } else {
        const mergedCounts: Partial<Record<keyof typeof cleanObs.status_counts, number>> = {
          ...existing.traffic.status_counts,
        };
        for (const [cls, count] of Object.entries(cleanObs.status_counts)) {
          const typedCls = cls as keyof typeof mergedCounts;
          mergedCounts[typedCls] = (mergedCounts[typedCls] ?? 0) + (count ?? 0);
        }
        existing.traffic = {
          host: existing.traffic.host || cleanObs.host,
          normalized_path: existing.traffic.normalized_path,
          observation_count: existing.traffic.observation_count + cleanObs.observation_count,
          methods: sanitizeSurfaceTrafficMethods([...existing.traffic.methods, ...cleanObs.methods]),
          status_classes: [...new Set([...existing.traffic.status_classes, ...cleanObs.status_classes])],
          status_counts: mergedCounts,
          last_observed_at:
            cleanObs.last_observed_at > existing.traffic.last_observed_at
              ? cleanObs.last_observed_at
              : existing.traffic.last_observed_at,
        };
      }
    } else {
      // 未命中当前画布已确认覆盖模板的未知路径绝不展开为叶节点，仅记入粗粒度统计
      trafficOnlyPathCount += 1;
    }
  }

  // 3. 关键词本地过滤（只影响视图展示，不改写画布总分母）
  const filteredEntries: SurfaceLeafEntry[] = [];
  for (const entry of entries.values()) {
    if (!query) {
      filteredEntries.push(entry);
      continue;
    }
    const searchable = [
      entry.displayPath,
      entry.host,
      ...entry.coverageItems.flatMap((c) => [c.title, sanitizeSurfaceDisplayPath(c.item_key), COVERAGE_STATUS_LABELS[c.status]]),
      ...(entry.traffic ? [entry.traffic.normalized_path, entry.traffic.host, ...entry.traffic.methods] : []),
    ]
      .join(" ")
      .toLowerCase();
    if (searchable.includes(query)) {
      filteredEntries.push(entry);
    }
  }

  // 4. 构建路径前缀树并执行单子路径折叠合并
  const root: PrefixTreeNode = {
    key: "",
    segmentLabel: "",
    host: "",
    children: new Map(),
    subtreeSummary: emptyCoverageSummary(),
    subtreeTrafficObservations: 0,
    subtreeTrafficOnlyPaths: 0,
  };

  for (const entry of filteredEntries) {
    const segments = entry.treeKey.split("/").filter(Boolean);
    let cursorNode = root;
    for (const seg of segments) {
      const nextKey = `${cursorNode.key}/${seg}`;
      let child = cursorNode.children.get(nextKey);
      if (!child) {
        child = {
          key: nextKey,
          segmentLabel: displayOverrides.get(nextKey) ?? `/${seg}`,
          host: entry.host,
          children: new Map(),
          subtreeSummary: emptyCoverageSummary(),
          subtreeTrafficObservations: 0,
          subtreeTrafficOnlyPaths: 0,
        };
        cursorNode.children.set(nextKey, child);
      }
      cursorNode = child;
    }
    cursorNode.entry = entry;
  }

  const foldTree = (node: PrefixTreeNode): PrefixTreeNode => {
    const foldedChildren = new Map<string, PrefixTreeNode>();
    for (const child of node.children.values()) {
      let current = foldTree(child);
      // 单子路径折叠：既无自身覆盖/流量条目、又只有唯一子节点的纯前缀，合并到子节点
      while (!current.entry && current.children.size === 1) {
        const [onlyChild] = current.children.values();
        if (!onlyChild) break;
        const combinedLabel =
          current.segmentLabel.startsWith("/") && onlyChild.segmentLabel.startsWith("/")
            ? `${current.segmentLabel}${onlyChild.segmentLabel}`
            : onlyChild.segmentLabel.startsWith("/")
              ? `${current.segmentLabel} ${onlyChild.segmentLabel}`
              : `${current.segmentLabel} / ${onlyChild.segmentLabel}`;
        current = {
          ...onlyChild,
          segmentLabel: combinedLabel,
        };
      }
      foldedChildren.set(current.key, current);
    }

    node.children = new Map(
      [...foldedChildren.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );

    const summary = emptyCoverageSummary();
    let trafficObs = 0;
    let trafficOnly = 0;
    if (node.entry) {
      for (const item of node.entry.coverageItems) {
        addStatusCount(summary, item.status, 1);
      }
      if (node.entry.traffic) {
        trafficObs += node.entry.traffic.observation_count;
        if (node.entry.coverageItems.length === 0) trafficOnly += 1;
      }
    }
    for (const child of node.children.values()) {
      mergeSummary(summary, child.subtreeSummary);
      trafficObs += child.subtreeTrafficObservations;
      trafficOnly += child.subtreeTrafficOnlyPaths;
    }
    node.subtreeSummary = summary;
    node.subtreeTrafficObservations = trafficObs;
    node.subtreeTrafficOnlyPaths = trafficOnly;
    return node;
  };

  foldTree(root);

  // 5. 准备 Finding 到路径节点的关联映射
  const entriesByPath = new Map<string, string[]>();
  const entriesByRawKey = new Map<string, string>();
  for (const entry of filteredEntries) {
    if (entry.matchPath) {
      const list = entriesByPath.get(entry.matchPath) ?? [];
      list.push(entry.treeKey);
      entriesByPath.set(entry.matchPath, list);
    }
    for (const cov of entry.coverageItems) {
      entriesByRawKey.set(sanitizeSurfaceDisplayPath(cov.item_key).toLowerCase(), entry.treeKey);
    }
  }

  const goalId = "goal:target";
  const nodes: Node<SurfaceFlowData>[] = [];
  const edges: Edge[] = [];
  const shownFlowIdByTreeKey = new Map<string, string>();
  const treeKeyByNodeId = new Map<string, string>();
  let rowCursor = 0;
  let deepestDepth = 0;

  const targetCollapsed = input.toggledKeys.has(SURFACE_TARGET_KEY);

  const placeNode = (
    node: PrefixTreeNode,
    depth: number,
    parentId: string,
  ): number => {
    const hasChildren = node.children.size > 0;
    const collapsed = hasChildren && (startsCollapsed(node) !== input.toggledKeys.has(node.key));
    const flowId = `surface:${node.key}`;

    let y: number;
    if (hasChildren && !collapsed) {
      const childYs = [...node.children.values()].map((child) => placeNode(child, depth + 1, flowId));
      y = (childYs[0]! + childYs[childYs.length - 1]!) / 2;
    } else {
      y = rowCursor;
      rowCursor += ROW_GAP;
    }

    const markVisibleHost = (sub: PrefixTreeNode): void => {
      shownFlowIdByTreeKey.set(sub.key, flowId);
      if (collapsed) {
        for (const child of sub.children.values()) markVisibleHost(child);
      }
    };
    markVisibleHost(node);

    deepestDepth = Math.max(deepestDepth, depth);
    const ownCoverage = node.entry?.coverageItems ?? [];
    const ownTraffic = node.entry?.traffic ?? null;

    let layer: SurfaceNodeLayer = "prefix_group";
    if (ownCoverage.length > 0 && ownTraffic) layer = "coverage_with_traffic";
    else if (ownCoverage.length > 0) layer = "coverage";
    else if (ownTraffic) layer = "traffic_only";

    const displayPath = node.entry?.displayPath ?? node.segmentLabel;

    nodes.push({
      id: flowId,
      type: "surfacePath",
      position: { x: GOAL_WIDTH + COL_GAP + (depth - 1) * DEPTH_WIDTH, y },
      data: {
        kind: "surface",
        label: node.segmentLabel,
        fullPath: displayPath,
        treeKey: node.key,
        host: node.entry?.host ?? node.host,
        layer,
        collapsed,
        children: node.children.size,
        ownCoverageItems: ownCoverage,
        subtreeSummary: node.subtreeSummary,
        ownTraffic,
        subtreeTrafficObservations: node.subtreeTrafficObservations,
        subtreeTrafficOnlyPaths: node.subtreeTrafficOnlyPaths,
        linkedFindingCount: input.findingsAccess === "allowed" ? 0 : null,
      },
    });
    treeKeyByNodeId.set(flowId, node.key);
    edges.push({
      id: `${parentId}>${flowId}`,
      source: parentId,
      target: flowId,
      className: `st-edge ${layer === "traffic_only" ? "st-edge-traffic" : "st-edge-tree"}`,
    });
    return y;
  };

  const topChildren = [...root.children.values()];
  const topYs = targetCollapsed ? [] : topChildren.map((child) => placeNode(child, 1, goalId));
  if (targetCollapsed) {
    for (const entry of filteredEntries) {
      shownFlowIdByTreeKey.set(entry.treeKey, goalId);
    }
  }

  const goalY = topYs.length > 0 ? (topYs[0]! + topYs[topYs.length - 1]!) / 2 - 28 : 0;
  nodes.push({
    id: goalId,
    type: "surfaceGoal",
    position: { x: 0, y: goalY },
    data: {
      kind: "goal",
      label: input.taskTitle || "任务目标",
      path: SURFACE_TARGET_KEY,
      collapsed: targetCollapsed,
      children: topChildren.length,
      summary: input.coverageSummary,
      trafficPathCount: input.trafficItems.length,
      trafficObservationCount: input.trafficTotalObservations ?? totalTrafficObservations,
      captureState: input.captureState,
      findingsAccess: input.findingsAccess,
      findingCount: input.findingsAccess === "allowed" ? scopedFindings.length : null,
    },
  });
  treeKeyByNodeId.set(goalId, SURFACE_TARGET_KEY);

  // 6. 右列受权 Finding 节点布局与路径对齐
  const findingTargetTreeKeys = new Map<string, readonly string[]>();
  const yByFlowId = new Map(nodes.map((node) => [node.id, node.position.y]));
  const findingCountByFlowId = new Map<string, number>();

  if (input.findingsAccess === "allowed" && scopedFindings.length > 0) {
    const findingX = targetCollapsed
      ? GOAL_WIDTH + FINDING_GAP * 1.5
      : GOAL_WIDTH + COL_GAP + Math.max(1, deepestDepth) * DEPTH_WIDTH + FINDING_GAP;

    const plannedFindings = scopedFindings
      .map((finding) => {
        const matchedKeys = matchFindingToEntryKeys(finding, entriesByPath, entriesByRawKey);
        const targetFlowIds = matchedKeys.length > 0
          ? [...new Set(matchedKeys.map((k) => shownFlowIdByTreeKey.get(k)).filter((id): id is string => Boolean(id)))]
          : [goalId];
        const effectiveTargets = targetFlowIds.length > 0 ? targetFlowIds : [goalId];
        const ys = effectiveTargets
          .map((id) => yByFlowId.get(id))
          .filter((val): val is number => val !== undefined);
        const wantY = ys.length > 0 ? ys.reduce((sum, val) => sum + val, 0) / ys.length : rowCursor;
        return { finding, matchedKeys, effectiveTargets, wantY };
      })
      .sort(
        (a, b) =>
          a.wantY - b.wantY
          || (SEVERITY_RANK[(a.finding.severity ?? "").toLowerCase()] ?? 9)
            - (SEVERITY_RANK[(b.finding.severity ?? "").toLowerCase()] ?? 9)
          || a.finding.id.localeCompare(b.finding.id),
      );

    let floorY = -Infinity;
    for (const { finding, matchedKeys, effectiveTargets, wantY } of plannedFindings) {
      const flowId = `finding:${finding.id}`;
      const y = Math.max(wantY, floorY);
      floorY = y + FINDING_ROW_GAP;
      const severity = (finding.severity ?? "info").toLowerCase();

      nodes.push({
        id: flowId,
        type: "surfaceFinding",
        position: { x: findingX, y },
        data: {
          kind: "finding",
          findingId: finding.id,
          label: finding.title,
          severity,
          verifyStatus: finding.verify_status,
          location: finding.location ? sanitizeSurfaceDisplayPath(finding.location) : "",
          profile: finding.profile,
          summary: finding.summary ?? "",
          matchedSurfaceKeys: matchedKeys,
        },
      });
      findingTargetTreeKeys.set(flowId, matchedKeys.length > 0 ? matchedKeys : [SURFACE_TARGET_KEY]);

      for (const targetId of effectiveTargets) {
        findingCountByFlowId.set(targetId, (findingCountByFlowId.get(targetId) ?? 0) + 1);
        edges.push({
          id: `${flowId}>${targetId}`,
          source: flowId,
          target: targetId,
          targetHandle: "findings",
          className: `st-edge st-edge-finding sev-${severity}`,
        });
      }
    }

    // 回填各路径节点当前直接/折叠归集的 Finding 数量
    for (const node of nodes) {
      if (node.data.kind === "surface") {
        node.data.linkedFindingCount = findingCountByFlowId.get(node.id) ?? 0;
      }
    }
  }

  return {
    nodes,
    edges,
    findingTargetTreeKeys,
    treeKeyByNodeId,
    stats: {
      visibleCoverageCount: scopedCoverage.length,
      visibleTrafficPathCount: input.trafficItems.length,
      trafficOnlyPathCount,
      totalTrafficObservations,
      visibleFindingCount: input.findingsAccess === "allowed" ? scopedFindings.length : null,
    },
  };
}

/**
 * 双向焦点高亮：
 * - 点击暴露面路径/分组：高亮该节点、上溯至目标根的树链路及关联 Finding 节点与连线；
 * - 点击 Finding：高亮该 Finding、关联路径节点及树链路；
 * - 开启 `reduceMotion` 时关闭连线动画。
 */
export function applySurfaceFocus(
  built: BuiltSurfaceTree,
  focusId: string | null,
  showFindings: boolean,
  reduceMotion: boolean,
): { nodes: Node<SurfaceFlowData>[]; edges: Edge[] } {
  const byId = new Map(built.nodes.map((node) => [node.id, node]));
  const focused = focusId ? byId.get(focusId) : undefined;
  const findingIds = new Set(
    built.nodes.filter((node) => node.data.kind === "finding").map((node) => node.id),
  );

  const relatedFindings = new Set<string>();
  if (focused?.data.kind === "finding") {
    relatedFindings.add(focused.id);
  } else if (focused) {
    const focusedKey = built.treeKeyByNodeId.get(focused.id) ?? "";
    const isGoal = focused.data.kind === "goal";
    for (const [fId, targetKeys] of built.findingTargetTreeKeys) {
      if (!findingIds.has(fId)) continue;
      if (isGoal) {
        relatedFindings.add(fId);
        continue;
      }
      if (
        focusedKey
        && targetKeys.some((k) => k === focusedKey || k.startsWith(`${focusedKey}/`))
      ) {
        relatedFindings.add(fId);
      }
    }
    // 兼顾已折叠后直接连到当前节点的 Finding 边
    for (const edge of built.edges) {
      if (findingIds.has(edge.source) && edge.target === focused.id) {
        relatedFindings.add(edge.source);
      }
    }
  }

  const parentByChild = new Map<string, string>();
  for (const edge of built.edges) {
    if (!findingIds.has(edge.source)) {
      parentByChild.set(edge.target, edge.source);
    }
  }

  const lit = new Set<string>(focused ? [focused.id, ...relatedFindings] : []);
  if (focused) {
    for (const edge of built.edges) {
      if (relatedFindings.has(edge.source)) lit.add(edge.target);
    }
    for (const id of [...lit]) {
      for (let parent = parentByChild.get(id); parent && !lit.has(parent); parent = parentByChild.get(parent)) {
        lit.add(parent);
      }
    }
  }

  const isVisible = (id: string) => !findingIds.has(id) || showFindings || relatedFindings.has(id);

  const nodes = built.nodes
    .filter((node) => isVisible(node.id))
    .map((node) => ({
      ...node,
      className: focused
        ? lit.has(node.id)
          ? `is-lit${node.id === focused.id ? " is-focus" : ""}`
          : "is-dim"
        : undefined,
    }));

  const edges = built.edges
    .filter((edge) => isVisible(edge.source) && isVisible(edge.target))
    .map((edge) => {
      const isFindingEdge = findingIds.has(edge.source);
      const isLit = lit.has(edge.source) && lit.has(edge.target) && (!isFindingEdge || relatedFindings.has(edge.source));
      return {
        ...edge,
        className: `${edge.className ?? ""}${focused ? (isLit ? " is-lit" : " is-dim") : ""}`,
        animated: !reduceMotion && Boolean(focused) && isLit && isFindingEdge,
      };
    });

  return { nodes, edges };
}
