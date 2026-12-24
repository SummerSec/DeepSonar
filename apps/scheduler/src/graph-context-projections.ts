/**
 * 只读画布上下文投影模块（Target A-T2）：
 * - 将 Canvas 活跃 `workspace_snapshots` 摘要与 `coverage_frontier` 五态/开放项接入 `graph.ts` 与 `graph-query.ts`；
 * - 严格隔离 `verify` / `report` 作用域（不查询也不投影任何工作区快照或覆盖前沿，守护盲审边界）；
 * - 严禁暴露对象存储 `blob_uri`、宿主机路径或凭据字段。
 */
import type {
  CoverageSurfaceKind,
  WorkspaceSnapshotKind,
  WorkspaceSnapshotOrigin,
} from "@deepsonar/shared-types";
import type { SqlExecutor } from "./db-types.js";
import { asJsonRecord, readNonNegativeInt, readStringField } from "./json-record.js";
import type { GraphScope } from "./graph.js";
import {
  loadCoverageFrontierCounts,
  loadProjectCoverageFrontierSummary,
} from "./domains/coverage-frontier/store.js";
import {
  buildProjectCoverageFrontierSummary,
  PROJECT_COVERAGE_HISTORICAL_REFERENCE_NOTICE,
  PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED,
  PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BYTES,
  PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED,
  sanitizeHistoricalCoverageText,
  sanitizeHistoricalPreconditions,
  type CoverageFrontierCounts,
  type ProjectCoverageFrontierRawRow,
  type ProjectCoverageFrontierSummary,
} from "./domains/coverage-frontier/model.js";
import {
  assertWorkspaceSnapshotAllowedForRole,
  isSupportedWorkspaceSnapshotKind,
  mountPathForWorkspaceSnapshot,
  WorkspaceSnapshotError,
} from "./domains/workspace-snapshots/policy.js";

export interface GraphRoleBoundary {
  roleKind?: string | null;
  roleName?: string | null;
}

export interface GraphWorkspaceSnapshotProjection {
  snapshot_id: string;
  kind: WorkspaceSnapshotKind;
  snapshot_version: number;
  content_sha256: string;
  mount_path: string;
  origin: WorkspaceSnapshotOrigin;
  file_count: number;
  archive_bytes: number;
  source_revision?: string;
  tool_version?: string;
}

export interface GraphCoverageFrontierItemProjection {
  item_key: string;
  surface_kind: CoverageSurfaceKind;
  status: "in_progress" | "untested" | "blocked";
  title?: string;
}

export interface GraphCoverageFrontierProjection {
  counts: CoverageFrontierCounts;
  open_items: GraphCoverageFrontierItemProjection[];
  omitted_open_items: number;
}

export type GraphProjectCoverageFrontierProjection = ProjectCoverageFrontierSummary;

const MAX_PROJECTED_SNAPSHOTS = 8;
const MAX_PROJECTED_COVERAGE_OPEN_ITEMS = 12;
const HUB_PROJECT_COVERAGE_SUMMARY_MAX_BYTES = PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BYTES;
const HUB_OVERVIEW_PROJECT_COVERAGE_MAX_BYTES = 1_024;

function truncate(value: unknown, max: number): string {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

/** 仅允许 hub / agent 作用域投影工作区快照与覆盖前沿；verify 与 report 始终为空。 */
export function allowsContextProjectionForScope(scope: GraphScope): boolean {
  return scope === "hub" || scope === "agent";
}

/** 项目级跨画布覆盖前沿摘要仅注入 `hub` 作用域（严格隔离 `verify` / `report` 盲审与单 Worker 局部作用域）。 */
export function allowsProjectCoverageProjectionForScope(
  scope: GraphScope,
  role?: GraphRoleBoundary,
): boolean {
  if (scope !== "hub") return false;
  if (isIndependentReviewerGraphRole(role)) return false;
  return true;
}

/** 判断角色是否受独立盲审工作区快照过滤约束（与 policy.ts 保持同源判定）。 */
function isIndependentReviewerGraphRole(role?: GraphRoleBoundary): boolean {
  if (!role) return false;
  return (
    role.roleKind === "system" ||
    role.roleName === "verify" ||
    role.roleName === "verify_finding" ||
    role.roleName === "review"
  );
}

/** 按角色与来源边界过滤已投影的工作区快照摘要（统一走 assertWorkspaceSnapshotAllowedForRole 单一真相源）。 */
export function filterWorkspaceSnapshotsForGraphRole(
  snapshots: readonly GraphWorkspaceSnapshotProjection[],
  role?: GraphRoleBoundary,
): GraphWorkspaceSnapshotProjection[] {
  if (!role || (!role.roleKind && !role.roleName)) return [...snapshots];
  const roleKind = String(role.roleKind ?? "role");
  const roleName = String(role.roleName ?? "");
  const allowed: GraphWorkspaceSnapshotProjection[] = [];
  for (const item of snapshots) {
    try {
      assertWorkspaceSnapshotAllowedForRole(roleKind, roleName, item.kind, item.origin);
    } catch (error) {
      if (error instanceof WorkspaceSnapshotError) continue;
      throw error;
    }
    allowed.push(item);
  }
  return allowed;
}

/** 纯函数投影：将活跃工作区快照行裁剪为有界摘要，严格剥离 blob_uri 并按 scope 与角色边界隔离。 */
export function projectWorkspaceSnapshotsForScope(
  rows: ReadonlyArray<{
    id: string;
    kind: string;
    snapshot_version: number | string;
    content_sha256: string;
    origin?: string | null;
    status?: string | null;
    file_count?: number | string | null;
    archive_bytes?: number | string | null;
    source_meta_json?: Record<string, unknown> | null;
  }>,
  scope: GraphScope,
  limit = MAX_PROJECTED_SNAPSHOTS,
  role?: GraphRoleBoundary,
): GraphWorkspaceSnapshotProjection[] {
  if (!allowsContextProjectionForScope(scope)) return [];
  const cap = Math.max(1, Math.min(limit, MAX_PROJECTED_SNAPSHOTS));
  const enforceRoleBoundary = Boolean(role && (role.roleKind || role.roleName));
  const roleKind = String(role?.roleKind ?? "role");
  const roleName = String(role?.roleName ?? "");
  const projected: GraphWorkspaceSnapshotProjection[] = [];
  for (const row of rows) {
    if (row.status && row.status !== "active") continue;
    const rawKind = String(row.kind ?? "");
    if (!isSupportedWorkspaceSnapshotKind(rawKind)) continue;
    const kind = rawKind;
    const origin = (row.origin === "human" || row.origin === "system" ? row.origin : "agent") as WorkspaceSnapshotOrigin;
    if (enforceRoleBoundary) {
      try {
        assertWorkspaceSnapshotAllowedForRole(roleKind, roleName, kind, origin);
      } catch (error) {
        if (error instanceof WorkspaceSnapshotError) continue;
        throw error;
      }
    }
    const mountPath = mountPathForWorkspaceSnapshot(kind);
    const meta = asJsonRecord(row.source_meta_json);
    const rawSourceRevision = readStringField(meta, "source_revision");
    const sourceRevision = rawSourceRevision ? truncate(rawSourceRevision, 80) : undefined;
    const rawToolVersion = readStringField(meta, "tool_version");
    const toolVersion = rawToolVersion ? truncate(rawToolVersion, 80) : undefined;
    projected.push({
      snapshot_id: String(row.id),
      kind,
      snapshot_version: Math.max(1, readNonNegativeInt(row.snapshot_version, 1)),
      content_sha256: String(row.content_sha256),
      mount_path: mountPath,
      origin,
      file_count: readNonNegativeInt(row.file_count, 0),
      archive_bytes: readNonNegativeInt(row.archive_bytes, 0),
      ...(sourceRevision ? { source_revision: sourceRevision } : {}),
      ...(toolVersion ? { tool_version: toolVersion } : {}),
    });
    if (projected.length >= cap) break;
  }
  return projected;
}

const OPEN_STATUS_ORDER: Record<string, number> = {
  in_progress: 0,
  untested: 1,
  blocked: 2,
};

/** 纯函数投影：将覆盖前沿计数与开放项裁剪为有界摘要；空前沿或非 hub/agent 作用域返回 null。 */
export function projectCoverageFrontierForScope(
  input: {
    counts: CoverageFrontierCounts;
    openRows: ReadonlyArray<{
      item_key: string;
      surface_kind: string;
      status: string;
      title?: string | null;
    }>;
  },
  scope: GraphScope,
  limit = MAX_PROJECTED_COVERAGE_OPEN_ITEMS,
): GraphCoverageFrontierProjection | null {
  if (!allowsContextProjectionForScope(scope)) return null;
  if (!input.counts || input.counts.total <= 0) return null;
  const cap = Math.max(1, Math.min(limit, MAX_PROJECTED_COVERAGE_OPEN_ITEMS));
  const openOnly = input.openRows
    .filter((row) => row.status === "in_progress" || row.status === "untested" || row.status === "blocked")
    .sort((a, b) => (OPEN_STATUS_ORDER[a.status] ?? 9) - (OPEN_STATUS_ORDER[b.status] ?? 9));
  const openTotal = input.counts.in_progress + input.counts.untested + input.counts.blocked;
  const page = openOnly.slice(0, cap).map((row) => {
    const title = truncate(row.title, 96);
    return {
      item_key: truncate(row.item_key, 120),
      surface_kind: String(row.surface_kind) as CoverageSurfaceKind,
      status: row.status as "in_progress" | "untested" | "blocked",
      ...(title ? { title } : {}),
    };
  });
  return {
    counts: input.counts,
    open_items: page,
    omitted_open_items: Math.max(0, openTotal - page.length),
  };
}

/** 纯函数投影：将项目级跨画布覆盖前沿裁剪为严格有字节上限的只读摘要；非 `hub` 或盲审角色一律返回 null。 */
export function projectProjectCoverageFrontierForScope(
  input: {
    readonly rows: readonly ProjectCoverageFrontierRawRow[];
    readonly totalCounts?: CoverageFrontierCounts;
    readonly bySurfaceKindRows?: ReadonlyArray<{ surface_kind: string; status: string; count: number | string }>;
    readonly sourceCanvases?: number;
  },
  scope: GraphScope,
  options?: {
    readonly role?: GraphRoleBoundary;
    readonly maxBytes?: number;
    readonly maxCoveredItems?: number;
    readonly maxBlockedItems?: number;
  },
): GraphProjectCoverageFrontierProjection | null {
  if (!allowsProjectCoverageProjectionForScope(scope, options?.role)) return null;
  return buildProjectCoverageFrontierSummary({
    rows: input.rows,
    totalCounts: input.totalCounts,
    bySurfaceKindRows: input.bySurfaceKindRows,
    sourceCanvases: input.sourceCanvases,
    maxBytes: options?.maxBytes ?? HUB_PROJECT_COVERAGE_SUMMARY_MAX_BYTES,
    maxCoveredItems: options?.maxCoveredItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED,
    maxBlockedItems: options?.maxBlockedItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED,
  });
}

/** 将项目级跨画布覆盖摘要进一步压缩为适合 `graph_query(kind="overview")` 的紧凑字节预算视图。 */
export function compactProjectCoverageFrontierForOverview(
  summary: GraphProjectCoverageFrontierProjection | null | undefined,
  scope: GraphScope,
  role?: GraphRoleBoundary,
  maxBytes = HUB_OVERVIEW_PROJECT_COVERAGE_MAX_BYTES,
): Record<string, unknown> | null {
  if (!summary || !allowsProjectCoverageProjectionForScope(scope, role)) return null;
  const boundaryNotice = summary.boundary_notice || PROJECT_COVERAGE_HISTORICAL_REFERENCE_NOTICE;
  const compactBase = {
    scope: "project" as const,
    historical_reference_only: true as const,
    boundary_notice: boundaryNotice,
    source_canvases: summary.source_canvases,
    counts: summary.counts,
    by_surface_kind: summary.by_surface_kind,
  };
  const covered: Array<Record<string, unknown>> = [];
  const blocked: Array<Record<string, unknown>> = [];
  const build = () => ({
    ...compactBase,
    ...(covered.length > 0 ? { covered_items: covered } : {}),
    ...(blocked.length > 0 ? { blocked_items: blocked } : {}),
    omitted_covered_items: Math.max(0, summary.covered_items.length + summary.omitted_covered_items - covered.length),
    omitted_blocked_items: Math.max(0, summary.blocked_items.length + summary.omitted_blocked_items - blocked.length),
    query_hint: 'use list_coverage_frontier({scope:"project"}) for full cross-canvas historical reference',
  });
  for (const item of summary.covered_items.slice(0, 4)) {
    const safeKey = sanitizeHistoricalCoverageText(item.item_key, 120) ?? item.item_key.slice(0, 120);
    const safePreconditions = sanitizeHistoricalPreconditions(item.preconditions);
    const next = {
      item_key: safeKey,
      surface_kind: item.surface_kind,
      status: item.status,
      ...(safePreconditions ? { preconditions: safePreconditions } : {}),
    };
    covered.push(next);
    if (Buffer.byteLength(JSON.stringify(build()), "utf8") > maxBytes) {
      covered.pop();
      break;
    }
  }
  for (const item of summary.blocked_items.slice(0, 3)) {
    const safeKey = sanitizeHistoricalCoverageText(item.item_key, 120) ?? item.item_key.slice(0, 120);
    const safeReason = sanitizeHistoricalCoverageText(item.blocking_reason, 160);
    const next = {
      item_key: safeKey,
      surface_kind: item.surface_kind,
      ...(safeReason ? { blocking_reason: safeReason } : {}),
    };
    blocked.push(next);
    if (Buffer.byteLength(JSON.stringify(build()), "utf8") > maxBytes) {
      blocked.pop();
      break;
    }
  }
  const result = build();
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= maxBytes) return result;
  if (Buffer.byteLength(JSON.stringify(compactBase), "utf8") <= maxBytes) return compactBase;
  const minimalBase = {
    scope: "project" as const,
    historical_reference_only: true as const,
    boundary_notice: boundaryNotice,
    source_canvases: summary.source_canvases,
    counts: summary.counts,
  };
  return Buffer.byteLength(JSON.stringify(minimalBase), "utf8") <= maxBytes ? minimalBase : null;
}

/** 只读加载同项目近期其他 Canvas 的跨画布覆盖前沿摘要（verify/report/agent 零额外查询短路）。 */
export async function loadProjectCoverageFrontierForGraph(
  db: SqlExecutor,
  projectId: string | null | undefined,
  canvasId: string,
  scope: GraphScope,
  options?: {
    readonly role?: GraphRoleBoundary;
    readonly maxCanvases?: number;
    readonly maxBytes?: number;
    readonly maxCoveredItems?: number;
    readonly maxBlockedItems?: number;
  },
): Promise<GraphProjectCoverageFrontierProjection | null> {
  if (!projectId || !allowsProjectCoverageProjectionForScope(scope, options?.role)) return null;
  return loadProjectCoverageFrontierSummary(db, {
    projectId,
    excludeCanvasId: canvasId,
    maxCanvases: options?.maxCanvases,
    maxBytes: options?.maxBytes ?? HUB_PROJECT_COVERAGE_SUMMARY_MAX_BYTES,
    maxCoveredItems: options?.maxCoveredItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_COVERED,
    maxBlockedItems: options?.maxBlockedItems ?? PROJECT_COVERAGE_SUMMARY_DEFAULT_MAX_BLOCKED,
  });
}
/** 只读加载 Canvas 活跃工作区快照摘要（verify/report 零查询短路，review/system 严格按角色边界过滤）。 */
export async function loadCanvasWorkspaceSnapshotsForGraph(
  db: SqlExecutor,
  canvasId: string,
  scope: GraphScope,
  limit = MAX_PROJECTED_SNAPSHOTS,
  role?: GraphRoleBoundary,
): Promise<GraphWorkspaceSnapshotProjection[]> {
  if (!allowsContextProjectionForScope(scope)) return [];
  const cap = Math.max(1, Math.min(limit, MAX_PROJECTED_SNAPSHOTS));
  const fetchLimit = isIndependentReviewerGraphRole(role) ? Math.max(cap * 4, 32) : cap;
  const rows = await db<Array<Record<string, unknown>>>`
    SELECT s.id::text AS id,
           s.kind,
           s.snapshot_version,
           s.content_sha256,
           s.origin,
           s.status,
           s.source_meta_json,
           b.file_count,
           b.archive_bytes
      FROM canvas_workspace_snapshots s
      JOIN workspace_snapshot_blobs b ON b.content_sha256 = s.content_sha256
     WHERE s.canvas_id = ${canvasId}
       AND s.status = 'active'
     ORDER BY s.created_at DESC, s.snapshot_version DESC
     LIMIT ${fetchLimit}`;
  return projectWorkspaceSnapshotsForScope(
    rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      snapshot_version: Number(r.snapshot_version ?? 1),
      content_sha256: String(r.content_sha256),
      origin: r.origin == null ? null : String(r.origin),
      status: r.status == null ? null : String(r.status),
      file_count: Number(r.file_count ?? 0),
      archive_bytes: Number(r.archive_bytes ?? 0),
      source_meta_json: asJsonRecord(r.source_meta_json),
    })),
    scope,
    cap,
    role,
  );
}

/** 只读加载 Canvas 覆盖前沿五态与开放项摘要（verify/report 与空表零额外查询短路）。 */
export async function loadCanvasCoverageFrontierForGraph(
  db: SqlExecutor,
  canvasId: string,
  scope: GraphScope,
  limit = MAX_PROJECTED_COVERAGE_OPEN_ITEMS,
): Promise<GraphCoverageFrontierProjection | null> {
  if (!allowsContextProjectionForScope(scope)) return null;
  const counts = await loadCoverageFrontierCounts(db, canvasId);
  if (counts.total <= 0) return null;
  const cap = Math.max(1, Math.min(limit, MAX_PROJECTED_COVERAGE_OPEN_ITEMS));
  const openTotal = counts.in_progress + counts.untested + counts.blocked;
  const openRows = openTotal > 0
    ? await db<Array<Record<string, unknown>>>`
        SELECT item_key, surface_kind, status, title
          FROM canvas_coverage_items
         WHERE canvas_id = ${canvasId}
           AND status IN ('in_progress', 'untested', 'blocked')
         ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'untested' THEN 1 ELSE 2 END,
                  updated_at DESC,
                  id ASC
         LIMIT ${cap}`
    : [];
  return projectCoverageFrontierForScope(
    {
      counts,
      openRows: openRows.map((r) => ({
        item_key: String(r.item_key),
        surface_kind: String(r.surface_kind),
        status: String(r.status),
        title: r.title == null ? null : String(r.title),
      })),
    },
    scope,
    cap,
  );
}
