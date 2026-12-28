/**
 * Read-only project findings summary query shared by the goal-driven evaluator
 * and the project goal autopilot HTTP view.
 */

import type {
  GoalAutopilotConfirmedFindingItem,
  GoalAutopilotFindingSummaryCounts,
} from "@deepsonar/shared-types";
import type { sql } from "../../db.js";

export type {
  GoalAutopilotConfirmedFindingItem,
  GoalAutopilotFindingSummaryCounts,
};

export const RECENT_CONFIRMED_FINDINGS_LIMIT = 20;

export interface ProjectFindingsSummarySection {
  findings_summary: GoalAutopilotFindingSummaryCounts;
  recent_confirmed_findings: GoalAutopilotConfirmedFindingItem[];
}

function asNonNegativeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function formatGoalAutopilotFindingsSection(
  raw: { counts?: unknown; items?: unknown } | null | undefined,
): ProjectFindingsSummarySection {
  const parsedCounts = parseJsonValue(raw?.counts);
  const countsObj = parsedCounts && typeof parsedCounts === "object" && !Array.isArray(parsedCounts)
    ? (parsedCounts as Record<string, unknown>)
    : {};

  const confirmedDistinctClusters = asNonNegativeInt(countsObj.confirmed_distinct_clusters);
  const findingsSummary: GoalAutopilotFindingSummaryCounts = {
    confirmed_distinct_clusters: confirmedDistinctClusters,
    confirmed_raw_count: asNonNegativeInt(countsObj.confirmed_raw_count),
    pending_or_verifying_count: asNonNegativeInt(countsObj.pending_or_verifying_count),
    needs_human_count: asNonNegativeInt(countsObj.needs_human_count),
    refuted_or_false_positive_count: asNonNegativeInt(countsObj.refuted_or_false_positive_count),
    inconclusive_count: asNonNegativeInt(countsObj.inconclusive_count),
    truncated: confirmedDistinctClusters > RECENT_CONFIRMED_FINDINGS_LIMIT,
  };

  const parsedItems = parseJsonValue(raw?.items);
  const rawItems = Array.isArray(parsedItems) ? parsedItems : [];
  const recentConfirmedFindings: GoalAutopilotConfirmedFindingItem[] = rawItems
    .slice(0, RECENT_CONFIRMED_FINDINGS_LIMIT)
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .map((f) => ({
      id: typeof f.id === "string" ? f.id : String(f.id ?? ""),
      title: (typeof f.title === "string" ? f.title : String(f.title ?? "")).slice(0, 140),
      severity: typeof f.severity === "string" && f.severity ? f.severity : null,
      verify_status: "confirmed" as const,
      canvas_id: typeof f.canvas_id === "string" && f.canvas_id ? f.canvas_id : null,
      dedupe_cluster_id: typeof f.dedupe_cluster_id === "string" && f.dedupe_cluster_id ? f.dedupe_cluster_id : null,
      cluster_confirmed_count: Math.max(1, asNonNegativeInt(f.cluster_confirmed_count) || 1),
    }));

  return {
    findings_summary: findingsSummary,
    recent_confirmed_findings: recentConfirmedFindings,
  };
}

export async function queryProjectFindingsSummary(
  db: typeof sql,
  projectId: string,
): Promise<ProjectFindingsSummarySection> {
  const [findingsRow] = await db<Array<{
    counts: unknown;
    items: unknown;
  }>>`
    WITH project_findings AS MATERIALIZED (
      SELECT
        f.id,
        f.title,
        f.severity,
        f.verify_status,
        f.disposition,
        f.duplicate_of,
        f.created_at,
        j.canvas_id::text AS canvas_id,
        COALESCE(fr.dedupe_cluster_id, fr_dup.dedupe_cluster_id) AS effective_cluster_id,
        COALESCE(fr.canonical_finding_id, fr_dup.canonical_finding_id) AS effective_canonical_id,
        COALESCE(fr.is_canonical, false) AS is_canonical,
        f_dup.disposition AS duplicate_target_disposition
      FROM findings f
      LEFT JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      LEFT JOIN finding_research fr ON fr.finding_id = f.id AND fr.project_id = f.project_id
      LEFT JOIN findings f_dup ON f_dup.id = f.duplicate_of AND f_dup.project_id = f.project_id
      LEFT JOIN finding_research fr_dup ON fr_dup.finding_id = f.duplicate_of AND fr_dup.project_id = f.project_id
      WHERE f.project_id = ${projectId}::uuid
    ),
    confirmed_members AS (
      SELECT
        pf.*,
        CASE
          WHEN pf.effective_cluster_id IS NOT NULL THEN 'cluster:' || pf.effective_cluster_id::text
          WHEN pf.effective_canonical_id IS NOT NULL THEN 'canonical:' || pf.effective_canonical_id::text
          WHEN pf.duplicate_of IS NOT NULL THEN 'finding:' || pf.duplicate_of::text
          ELSE 'finding:' || pf.id::text
        END AS dedupe_key
      FROM project_findings pf
      WHERE pf.verify_status = 'confirmed'
        AND pf.disposition <> 'rejected_fp'
        AND COALESCE(pf.duplicate_target_disposition, '') <> 'rejected_fp'
    ),
    ranked_confirmed AS (
      SELECT
        cm.id::text AS id,
        cm.title,
        cm.severity,
        cm.verify_status,
        cm.canvas_id,
        cm.effective_cluster_id::text AS dedupe_cluster_id,
        cm.created_at,
        COUNT(*) OVER (PARTITION BY cm.dedupe_key)::int AS cluster_confirmed_count,
        MAX(cm.created_at) OVER (PARTITION BY cm.dedupe_key) AS cluster_latest_at,
        ROW_NUMBER() OVER (
          PARTITION BY cm.dedupe_key
          ORDER BY
            (cm.disposition <> 'duplicate') DESC,
            cm.is_canonical DESC,
            CASE cm.severity
              WHEN 'critical' THEN 4
              WHEN 'high' THEN 3
              WHEN 'medium' THEN 2
              WHEN 'low' THEN 1
              ELSE 0
            END DESC,
            cm.created_at DESC,
            cm.id DESC
        ) AS rn
      FROM confirmed_members cm
    ),
    summary_counts AS (
      SELECT
        (SELECT COUNT(*)::int FROM ranked_confirmed WHERE rn = 1) AS confirmed_distinct_clusters,
        (SELECT COUNT(*)::int FROM confirmed_members) AS confirmed_raw_count,
        COUNT(*) FILTER (
          WHERE pf.verify_status IN ('pending', 'verifying')
            AND pf.disposition <> 'rejected_fp'
            AND COALESCE(pf.duplicate_target_disposition, '') <> 'rejected_fp'
        )::int AS pending_or_verifying_count,
        COUNT(*) FILTER (
          WHERE pf.verify_status = 'needs_human'
            AND pf.disposition <> 'rejected_fp'
            AND COALESCE(pf.duplicate_target_disposition, '') <> 'rejected_fp'
        )::int AS needs_human_count,
        COUNT(*) FILTER (
          WHERE pf.verify_status IN ('refuted', 'false_positive')
             OR pf.disposition = 'rejected_fp'
             OR COALESCE(pf.duplicate_target_disposition, '') = 'rejected_fp'
        )::int AS refuted_or_false_positive_count,
        COUNT(*) FILTER (
          WHERE pf.verify_status = 'inconclusive'
            AND pf.disposition <> 'rejected_fp'
            AND COALESCE(pf.duplicate_target_disposition, '') <> 'rejected_fp'
        )::int AS inconclusive_count
      FROM project_findings pf
    )
    SELECT
      row_to_json(sc) AS counts,
      COALESCE(
        (
          SELECT json_agg(t)
          FROM (
            SELECT
              rc.id,
              rc.title,
              rc.severity,
              rc.verify_status,
              rc.canvas_id,
              rc.dedupe_cluster_id,
              rc.cluster_confirmed_count
            FROM ranked_confirmed rc
            WHERE rc.rn = 1
            ORDER BY rc.cluster_latest_at DESC, rc.created_at DESC, rc.id DESC
            LIMIT ${RECENT_CONFIRMED_FINDINGS_LIMIT}
          ) t
        ),
        '[]'::json
      ) AS items
    FROM summary_counts sc`;
  return formatGoalAutopilotFindingsSection(findingsRow);
}
