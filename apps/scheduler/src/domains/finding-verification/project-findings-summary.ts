import { OPEN_DISPOSITIONS } from "../../finding-state-matrix.js";
import { findingQueryPredicate, parseFindingQuery, type FindingQuery } from "./finding-query.js";
import { rulesForProject, type SeverityRank } from "../../core.js";
import { sql } from "../../db.js";
import { FINDING_DISPOSITIONS, FINDINGS_LIST_WINDOW } from "../../finding-disposition.js";
import {
  belowThresholdForSeveritySql,
  defaultHumanAttentionForSeveritySql,
  dismissedOrArchivedFindingSql,
} from "./attention-scope.js";

export const FINDING_SEVERITY_KEYS = ["critical", "high", "medium", "low", "info", "unset"] as const;
export const FINDING_VERIFY_KEYS = [
  "pending",
  "verifying",
  "confirmed",
  "false_positive",
  "needs_human",
  "refuted",
  "inconclusive",
] as const;

export interface CountBucket {
  key: string;
  count: number;
}

export interface ProjectFindingCanvasBucket {
  id: string;
  title: string;
  count: number;
}

export interface ProjectFindingsSummary {
  project_id: string;
  total: number;
  project_total: number;
  open_needs_human_count: number;
  latest_updated_at: string | null;
  project_all_total?: number;
  min_verify_severity?: SeverityRank;
  below_threshold_count?: number;
  excluded_or_archived_count?: number;
  /** 去重口径（#1206 R3）：按 fingerprint / research cluster 的独立漏洞数，不改变记录数 total。 */
  distinct_by_fingerprint: number;
  distinct_by_cluster: number;
  list_window: number;
  truncated: boolean;
  severity: CountBucket[];
  profiles: CountBucket[];
  verify_status: CountBucket[];
  disposition: CountBucket[];
  canvases: ProjectFindingCanvasBucket[];
}

function asCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

export function fillCountBuckets(keys: readonly string[], rows: Iterable<{ key: string; count: number }>): CountBucket[] {
  const counts = new Map(keys.map((key) => [key, 0]));
  for (const row of rows) {
    const key = row.key.trim() || "unset";
    counts.set(key, (counts.get(key) ?? 0) + Math.max(0, Math.floor(row.count || 0)));
  }
  return [...counts.entries()].map(([key, count]) => ({ key, count }));
}

export function buildProjectFindingsSummary(input: {
  projectId: string;
  total: number;
  projectTotal?: number;
  openNeedsHumanCount: number;
  latestUpdatedAt?: string | null;
  projectAllTotal?: number;
  minVerifySeverity?: SeverityRank;
  belowThresholdCount?: number;
  excludedOrArchivedCount?: number;
  distinctByFingerprint?: number;
  distinctByCluster?: number;
  severity: Iterable<{ key: string; count: number }>;
  verifyStatus: Iterable<{ key: string; count: number }>;
  disposition: Iterable<{ key: string; count: number }>;
  canvases: readonly ProjectFindingCanvasBucket[];
  listWindow?: number;
  profiles?: CountBucket[];
}): ProjectFindingsSummary {
  const listWindow = input.listWindow ?? FINDINGS_LIST_WINDOW;
  const total = Math.max(0, Math.floor(input.total || 0));
  const projectTotal = Math.max(0, Math.floor(input.projectTotal ?? total));
  const belowThresholdCount = Math.max(0, Math.floor(input.belowThresholdCount ?? 0));
  const excludedOrArchivedCount = Math.max(0, Math.floor(input.excludedOrArchivedCount ?? 0));
  const projectAllTotal = Math.max(
    projectTotal + belowThresholdCount + excludedOrArchivedCount,
    Math.floor(input.projectAllTotal ?? projectTotal + belowThresholdCount + excludedOrArchivedCount),
  );
  return {
    project_id: input.projectId,
    total,
    project_total: projectTotal,
    open_needs_human_count: input.openNeedsHumanCount,
    latest_updated_at: input.latestUpdatedAt ?? null,
    project_all_total: projectAllTotal,
    ...(input.minVerifySeverity ? { min_verify_severity: input.minVerifySeverity } : {}),
    below_threshold_count: belowThresholdCount,
    excluded_or_archived_count: excludedOrArchivedCount,
    distinct_by_fingerprint: Math.min(total, Math.max(0, Math.floor(input.distinctByFingerprint ?? total))),
    distinct_by_cluster: Math.min(total, Math.max(0, Math.floor(input.distinctByCluster ?? total))),
    list_window: listWindow,
    truncated: total > listWindow,
    profiles: input.profiles ?? [],
    severity: fillCountBuckets(FINDING_SEVERITY_KEYS, input.severity),
    verify_status: fillCountBuckets(FINDING_VERIFY_KEYS, input.verifyStatus),
    disposition: fillCountBuckets(FINDING_DISPOSITIONS, input.disposition),
    canvases: [...input.canvases]
      .filter((canvas) => canvas.id)
      .map((canvas) => ({
        id: canvas.id,
        title: canvas.title.trim() || canvas.id.slice(0, 8),
        count: Math.max(0, Math.floor(canvas.count || 0)),
      }))
      .sort((left, right) => right.count - left.count || left.title.localeCompare(right.title, "zh")),
  };
}

export async function loadProjectFindingsSummary(
  projectId: string,
  filters: FindingQuery = parseFindingQuery({ project_id: projectId }),
): Promise<ProjectFindingsSummary | null> {
  const [project] = await sql`SELECT id FROM projects WHERE id = ${projectId}`;
  if (!project) return null;
  const rules = await rulesForProject(sql, projectId);
  const projectMinSeverity = rules.minVerifySeverity;
  const defaultFilter = defaultHumanAttentionForSeveritySql(projectMinSeverity, "f");
  const belowFilter = belowThresholdForSeveritySql(projectMinSeverity, "f");
  const dismissedFilter = dismissedOrArchivedFindingSql("f");
  // One statement/snapshot for all buckets, including during concurrent writes.
  // project_all keeps whole-project totals independent from canvas/time filters.
  const rows = await sql`
    WITH matching AS MATERIALIZED (
      SELECT f.severity, f.verify_status, f.disposition, f.profile, f.fingerprint, f.updated_at,
             j.canvas_id, c.title AS canvas_title, r.dedupe_cluster_id
      FROM findings f
      JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
      LEFT JOIN finding_research r
        ON r.finding_id = f.id AND r.project_id = f.project_id AND r.canvas_id = j.canvas_id
      WHERE ${findingQueryPredicate(filters, { projectMinSeverity })}
    ),
    project_all AS MATERIALIZED (
      SELECT f.severity, f.verify_status, f.disposition
      FROM findings f
      WHERE f.project_id = ${projectId}::uuid
    )
    SELECT 'severity' AS dimension, COALESCE(NULLIF(severity, ''), 'unset') AS key, '' AS title, COUNT(*)::int AS count FROM matching GROUP BY 2
    UNION ALL SELECT 'verify', verify_status, '', COUNT(*)::int FROM matching GROUP BY 2
    UNION ALL SELECT 'open_needs_human', '', MAX(updated_at)::text,
      COUNT(*) FILTER (WHERE verify_status = 'needs_human' AND disposition = ANY(${[...OPEN_DISPOSITIONS]}::text[]))::int
      FROM matching
    UNION ALL SELECT 'disposition', disposition, '', COUNT(*)::int FROM matching GROUP BY 2
    UNION ALL SELECT 'profile', profile, '', COUNT(*)::int FROM matching GROUP BY 2
    UNION ALL SELECT 'canvas', canvas_id, canvas_title, COUNT(*)::int FROM matching GROUP BY 2, 3
    UNION ALL SELECT 'distinct_fingerprint', '', '', COUNT(DISTINCT fingerprint)::int FROM matching
    UNION ALL SELECT 'distinct_cluster', '', '',
      (COUNT(DISTINCT dedupe_cluster_id) + COUNT(*) FILTER (WHERE dedupe_cluster_id IS NULL))::int
      FROM matching
    UNION ALL SELECT 'project', '', '', COUNT(*) FILTER (WHERE ${defaultFilter})::int FROM project_all f
    UNION ALL SELECT 'below_threshold', '', '', COUNT(*) FILTER (WHERE ${belowFilter})::int FROM project_all f
    UNION ALL SELECT 'excluded_or_archived', '', '', COUNT(*) FILTER (WHERE ${dismissedFilter})::int FROM project_all f
    UNION ALL SELECT 'project_all', '', '', COUNT(*)::int FROM project_all f`;
  const buckets = (dimension: string) => rows.filter((row) => row.dimension === dimension)
    .map((row) => ({ key: asText(row.key), count: asCount(row.count) }));
  const severity = buckets("severity");
  const attention = rows.find(row => row.dimension === "open_needs_human")!;
  return buildProjectFindingsSummary({
    projectId,
    total: severity.reduce((sum, row) => sum + row.count, 0),
    openNeedsHumanCount: asCount(attention.count),
    latestUpdatedAt: attention.title ? new Date(String(attention.title)).toISOString() : null,
    projectTotal: buckets("project")[0]?.count ?? 0,
    projectAllTotal: buckets("project_all")[0]?.count ?? 0,
    minVerifySeverity: projectMinSeverity,
    belowThresholdCount: buckets("below_threshold")[0]?.count ?? 0,
    excludedOrArchivedCount: buckets("excluded_or_archived")[0]?.count ?? 0,
    distinctByFingerprint: buckets("distinct_fingerprint")[0]?.count ?? 0,
    distinctByCluster: buckets("distinct_cluster")[0]?.count ?? 0,
    severity,
    verifyStatus: buckets("verify"),
    disposition: buckets("disposition"),
    profiles: buckets("profile"),
    canvases: rows.filter((row) => row.dimension === "canvas").map((row) => ({
      id: asText(row.key), title: asText(row.title), count: asCount(row.count),
    })),
  });
}
