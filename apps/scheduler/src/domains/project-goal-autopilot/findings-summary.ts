/**
 * Read-only project findings summary query shared by the goal-driven evaluator,
 * `enter_idle_sleep(goal_achieved)` deterministic verification, and the HTTP view.
 */

import type {
  GoalAutopilotConfirmedFindingItem,
  GoalAutopilotFindingSummaryCounts,
  GoalAutopilotRoundProgressSummary,
  GoalAutopilotSeverityBucket,
  GoalAutopilotSeverityCounts,
} from "@deepsonar/shared-types";
import type { sql } from "../../db.js";

export type {
  GoalAutopilotConfirmedFindingItem,
  GoalAutopilotFindingSummaryCounts,
  GoalAutopilotRoundProgressSummary,
  GoalAutopilotSeverityCounts,
};

export const RECENT_CONFIRMED_FINDINGS_LIMIT = 20;

export interface GoalAutopilotRoundScope {
  roundId: string;
  roundNumber: number;
  roundStartedAt: string | Date;
}

export interface ProjectFindingsSummarySection {
  findings_summary: GoalAutopilotFindingSummaryCounts;
  recent_confirmed_findings: GoalAutopilotConfirmedFindingItem[];
}

export interface ProjectFindingsSummaryBreakdown extends ProjectFindingsSummarySection {
  archived_confirmed_by_severity: GoalAutopilotSeverityCounts;
  current_round_archived_by_severity: GoalAutopilotSeverityCounts;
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

function asRecord(value: unknown): Record<string, unknown> {
  const parsed = parseJsonValue(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function emptySeverityCounts(): GoalAutopilotSeverityCounts {
  return {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unset: 0,
  };
}

function normalizeSeverityCounts(raw: unknown): GoalAutopilotSeverityCounts {
  const obj = asRecord(raw);
  return {
    critical: asNonNegativeInt(obj.critical),
    high: asNonNegativeInt(obj.high),
    medium: asNonNegativeInt(obj.medium),
    low: asNonNegativeInt(obj.low),
    unset: asNonNegativeInt(obj.unset),
  };
}

function normalizeRoundScope(
  roundScope: GoalAutopilotRoundScope | null | undefined,
): { roundId: string; roundNumber: number; roundStartedAtIso: string } | null {
  if (!roundScope?.roundId) return null;
  const started = new Date(roundScope.roundStartedAt);
  if (Number.isNaN(started.getTime())) return null;
  return {
    roundId: roundScope.roundId,
    roundNumber: Math.max(1, Math.trunc(Number(roundScope.roundNumber) || 1)),
    roundStartedAtIso: started.toISOString(),
  };
}

function normalizeCurrentRoundSummary(
  raw: unknown,
  normalizedScope: { roundId: string; roundNumber: number; roundStartedAtIso: string } | null,
): GoalAutopilotRoundProgressSummary | null {
  const parsed = parseJsonValue(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const roundId = typeof obj.round_id === "string" && obj.round_id
      ? obj.round_id
      : (normalizedScope?.roundId ?? "");
    const roundStartedAt = typeof obj.round_started_at === "string" && obj.round_started_at
      ? obj.round_started_at
      : (normalizedScope?.roundStartedAtIso ?? "");
    if (!roundId || !roundStartedAt) return null;
    return {
      round_id: roundId,
      round_number: Math.max(1, asNonNegativeInt(obj.round_number) || normalizedScope?.roundNumber || 1),
      round_started_at: roundStartedAt,
      dispatched_canvas_count: asNonNegativeInt(obj.dispatched_canvas_count),
      completed_canvas_count: asNonNegativeInt(obj.completed_canvas_count),
      active_confirmed_distinct_clusters: asNonNegativeInt(obj.active_confirmed_distinct_clusters),
      active_confirmed_by_severity: normalizeSeverityCounts(obj.active_confirmed_by_severity),
    };
  }
  if (!normalizedScope) return null;
  return {
    round_id: normalizedScope.roundId,
    round_number: normalizedScope.roundNumber,
    round_started_at: normalizedScope.roundStartedAtIso,
    dispatched_canvas_count: 0,
    completed_canvas_count: 0,
    active_confirmed_distinct_clusters: 0,
    active_confirmed_by_severity: emptySeverityCounts(),
  };
}

function parseFindingsSectionWithBreakdown(
  raw: { counts?: unknown; items?: unknown } | null | undefined,
  roundScope?: GoalAutopilotRoundScope | null,
): ProjectFindingsSummaryBreakdown {
  const countsObj = asRecord(raw?.counts);
  const normalizedScope = normalizeRoundScope(roundScope);

  const confirmedDistinctClusters = asNonNegativeInt(countsObj.confirmed_distinct_clusters);
  const activeConfirmedBySeverity = normalizeSeverityCounts(countsObj.active_confirmed_by_severity);
  const archivedConfirmedBySeverity = normalizeSeverityCounts(countsObj.archived_confirmed_by_severity);
  const currentRoundArchivedBySeverity = normalizeSeverityCounts(countsObj.current_round_archived_by_severity);
  const activeConfirmedDistinctClusters = countsObj.active_confirmed_distinct_clusters !== undefined
    ? asNonNegativeInt(countsObj.active_confirmed_distinct_clusters)
    : (
        activeConfirmedBySeverity.critical
        + activeConfirmedBySeverity.high
        + activeConfirmedBySeverity.medium
        + activeConfirmedBySeverity.low
        + activeConfirmedBySeverity.unset
      );
  const archivedConfirmedDistinctClusters = asNonNegativeInt(countsObj.archived_confirmed_distinct_clusters);
  const currentRound = normalizeCurrentRoundSummary(countsObj.current_round, normalizedScope);

  const findingsSummary: GoalAutopilotFindingSummaryCounts = {
    confirmed_distinct_clusters: confirmedDistinctClusters,
    confirmed_raw_count: asNonNegativeInt(countsObj.confirmed_raw_count),
    active_confirmed_distinct_clusters: activeConfirmedDistinctClusters,
    archived_confirmed_distinct_clusters: archivedConfirmedDistinctClusters,
    active_confirmed_by_severity: activeConfirmedBySeverity,
    current_round: currentRound,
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
      disposition: typeof f.disposition === "string" && f.disposition ? f.disposition : "open",
      in_current_round: Boolean(f.in_current_round),
      canvas_id: typeof f.canvas_id === "string" && f.canvas_id ? f.canvas_id : null,
      dedupe_cluster_id: typeof f.dedupe_cluster_id === "string" && f.dedupe_cluster_id ? f.dedupe_cluster_id : null,
      cluster_confirmed_count: Math.max(1, asNonNegativeInt(f.cluster_confirmed_count) || 1),
    }));

  return {
    findings_summary: findingsSummary,
    recent_confirmed_findings: recentConfirmedFindings,
    archived_confirmed_by_severity: archivedConfirmedBySeverity,
    current_round_archived_by_severity: currentRoundArchivedBySeverity,
  };
}

export function formatGoalAutopilotFindingsSection(
  raw: { counts?: unknown; items?: unknown } | null | undefined,
  roundScope?: GoalAutopilotRoundScope | null,
): ProjectFindingsSummarySection {
  const { findings_summary, recent_confirmed_findings } = parseFindingsSectionWithBreakdown(raw, roundScope);
  return { findings_summary, recent_confirmed_findings };
}

export function computeFindingThresholdActualCount(
  breakdown: ProjectFindingsSummaryBreakdown,
  input: {
    scope: "project_cumulative" | "current_round";
    severities: readonly GoalAutopilotSeverityBucket[];
    includeArchived: boolean;
  },
): number {
  const activeBuckets = input.scope === "current_round"
    ? (breakdown.findings_summary.current_round?.active_confirmed_by_severity ?? emptySeverityCounts())
    : breakdown.findings_summary.active_confirmed_by_severity;
  const archivedBuckets = input.scope === "current_round"
    ? breakdown.current_round_archived_by_severity
    : breakdown.archived_confirmed_by_severity;

  let total = 0;
  for (const bucket of new Set(input.severities)) {
    total += activeBuckets[bucket];
    if (input.includeArchived) {
      total += archivedBuckets[bucket];
    }
  }
  return total;
}

export async function queryProjectFindingsSummaryWithBreakdown(
  db: typeof sql,
  projectId: string,
  roundScope?: GoalAutopilotRoundScope | null,
): Promise<ProjectFindingsSummaryBreakdown> {
  const normalizedScope = normalizeRoundScope(roundScope);
  const roundId = normalizedScope?.roundId ?? null;
  const roundNumber = normalizedScope?.roundNumber ?? null;
  const roundStartedAtIso = normalizedScope?.roundStartedAtIso ?? null;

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
        END AS dedupe_key,
        (
          pf.disposition <> 'archived'
          AND COALESCE(pf.duplicate_target_disposition, '') <> 'archived'
        ) AS is_active,
        CASE pf.severity
          WHEN 'critical' THEN 4
          WHEN 'high' THEN 3
          WHEN 'medium' THEN 2
          WHEN 'low' THEN 1
          ELSE 0
        END AS severity_rank
      FROM project_findings pf
      WHERE pf.verify_status = 'confirmed'
        AND pf.disposition <> 'rejected_fp'
        AND COALESCE(pf.duplicate_target_disposition, '') <> 'rejected_fp'
    ),
    cluster_rollup AS (
      SELECT
        cm.dedupe_key,
        BOOL_OR(cm.is_active) AS has_active_member,
        COALESCE(MAX(cm.severity_rank) FILTER (WHERE cm.is_active), 0) AS active_max_severity_rank,
        MAX(cm.severity_rank) AS all_max_severity_rank,
        MIN(cm.created_at) AS cluster_first_at,
        MAX(cm.created_at) AS cluster_latest_at,
        COUNT(*)::int AS cluster_confirmed_count
      FROM confirmed_members cm
      GROUP BY cm.dedupe_key
    ),
    ranked_confirmed AS (
      SELECT
        cm.id::text AS id,
        cm.title,
        cm.severity,
        cm.verify_status,
        cm.disposition,
        COALESCE(cr.cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AS in_current_round,
        cm.canvas_id,
        cm.effective_cluster_id::text AS dedupe_cluster_id,
        cr.cluster_confirmed_count,
        cr.cluster_latest_at,
        cm.created_at,
        ROW_NUMBER() OVER (
          PARTITION BY cm.dedupe_key
          ORDER BY
            cm.is_active DESC,
            (cm.disposition <> 'duplicate') DESC,
            cm.is_canonical DESC,
            cm.severity_rank DESC,
            cm.created_at DESC,
            cm.id DESC
        ) AS rn
      FROM confirmed_members cm
      JOIN cluster_rollup cr ON cr.dedupe_key = cm.dedupe_key
    ),
    round_dispatched_canvases AS (
      SELECT DISTINCT cid AS canvas_id
      FROM project_autodispatch_decisions d
      CROSS JOIN LATERAL unnest(COALESCE(d.dispatched_canvas_ids, ARRAY[]::text[])) AS cid
      WHERE ${roundId}::uuid IS NOT NULL
        AND d.project_id = ${projectId}::uuid
        AND d.goal_round_id = ${roundId}::uuid
        AND d.outcome = 'dispatched'
    ),
    round_completed_canvases AS (
      SELECT COUNT(*)::int AS completed_canvas_count
      FROM canvases c
      LEFT JOIN LATERAL (
        SELECT n.status AS root_status
        FROM canvas_nodes n
        WHERE n.canvas_id = c.id AND n.node_type = 'root'
        ORDER BY n.updated_at DESC
        LIMIT 1
      ) rn ON true
      WHERE ${roundId}::uuid IS NOT NULL
        AND c.project_id = ${projectId}::uuid
        AND c.status <> 'archived'
        AND COALESCE(c.target_json->'execution_control'->>'paused', 'false') <> 'true'
        AND rn.root_status IN ('succeeded', 'analysis_complete')
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.canvas_id = c.id
            AND j.status IN ('pending','claimed','provisioning','running','waiting_human')
        )
        AND (
          EXISTS (SELECT 1 FROM round_dispatched_canvases rdc WHERE rdc.canvas_id = c.id::text)
          OR COALESCE(
            GREATEST(
              c.created_at,
              COALESCE((SELECT MAX(COALESCE(j.finished_at, j.started_at, j.claimed_at, j.created_at)) FROM jobs j WHERE j.canvas_id = c.id), c.created_at),
              COALESCE((SELECT MAX(n.updated_at) FROM canvas_nodes n WHERE n.canvas_id = c.id), c.created_at)
            ),
            c.created_at
          ) >= ${roundStartedAtIso}::timestamptz
        )
    ),
    cluster_counts AS (
      SELECT
        COUNT(*)::int AS confirmed_distinct_clusters,
        COUNT(*) FILTER (WHERE has_active_member)::int AS active_confirmed_distinct_clusters,
        COUNT(*) FILTER (WHERE NOT has_active_member)::int AS archived_confirmed_distinct_clusters,
        COUNT(*) FILTER (WHERE has_active_member AND active_max_severity_rank = 4)::int AS active_critical,
        COUNT(*) FILTER (WHERE has_active_member AND active_max_severity_rank = 3)::int AS active_high,
        COUNT(*) FILTER (WHERE has_active_member AND active_max_severity_rank = 2)::int AS active_medium,
        COUNT(*) FILTER (WHERE has_active_member AND active_max_severity_rank = 1)::int AS active_low,
        COUNT(*) FILTER (WHERE has_active_member AND active_max_severity_rank = 0)::int AS active_unset,
        COUNT(*) FILTER (WHERE NOT has_active_member AND all_max_severity_rank = 4)::int AS archived_critical,
        COUNT(*) FILTER (WHERE NOT has_active_member AND all_max_severity_rank = 3)::int AS archived_high,
        COUNT(*) FILTER (WHERE NOT has_active_member AND all_max_severity_rank = 2)::int AS archived_medium,
        COUNT(*) FILTER (WHERE NOT has_active_member AND all_max_severity_rank = 1)::int AS archived_low,
        COUNT(*) FILTER (WHERE NOT has_active_member AND all_max_severity_rank = 0)::int AS archived_unset,
        COUNT(*) FILTER (WHERE has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false))::int AS round_active_clusters,
        COUNT(*) FILTER (WHERE has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND active_max_severity_rank = 4)::int AS round_active_critical,
        COUNT(*) FILTER (WHERE has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND active_max_severity_rank = 3)::int AS round_active_high,
        COUNT(*) FILTER (WHERE has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND active_max_severity_rank = 2)::int AS round_active_medium,
        COUNT(*) FILTER (WHERE has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND active_max_severity_rank = 1)::int AS round_active_low,
        COUNT(*) FILTER (WHERE has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND active_max_severity_rank = 0)::int AS round_active_unset,
        COUNT(*) FILTER (WHERE NOT has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND all_max_severity_rank = 4)::int AS round_archived_critical,
        COUNT(*) FILTER (WHERE NOT has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND all_max_severity_rank = 3)::int AS round_archived_high,
        COUNT(*) FILTER (WHERE NOT has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND all_max_severity_rank = 2)::int AS round_archived_medium,
        COUNT(*) FILTER (WHERE NOT has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND all_max_severity_rank = 1)::int AS round_archived_low,
        COUNT(*) FILTER (WHERE NOT has_active_member AND COALESCE(cluster_first_at >= ${roundStartedAtIso}::timestamptz, false) AND all_max_severity_rank = 0)::int AS round_archived_unset
      FROM cluster_rollup
    ),
    summary_counts AS (
      SELECT
        cc.confirmed_distinct_clusters,
        (SELECT COUNT(*)::int FROM confirmed_members) AS confirmed_raw_count,
        cc.active_confirmed_distinct_clusters,
        cc.archived_confirmed_distinct_clusters,
        json_build_object(
          'critical', cc.active_critical,
          'high', cc.active_high,
          'medium', cc.active_medium,
          'low', cc.active_low,
          'unset', cc.active_unset
        ) AS active_confirmed_by_severity,
        json_build_object(
          'critical', cc.archived_critical,
          'high', cc.archived_high,
          'medium', cc.archived_medium,
          'low', cc.archived_low,
          'unset', cc.archived_unset
        ) AS archived_confirmed_by_severity,
        CASE
          WHEN ${roundId}::uuid IS NOT NULL THEN json_build_object(
            'round_id', ${roundId}::text,
            'round_number', ${roundNumber}::int,
            'round_started_at', ${roundStartedAtIso}::text,
            'dispatched_canvas_count', (SELECT COUNT(*)::int FROM round_dispatched_canvases),
            'completed_canvas_count', (SELECT completed_canvas_count FROM round_completed_canvases),
            'active_confirmed_distinct_clusters', cc.round_active_clusters,
            'active_confirmed_by_severity', json_build_object(
              'critical', cc.round_active_critical,
              'high', cc.round_active_high,
              'medium', cc.round_active_medium,
              'low', cc.round_active_low,
              'unset', cc.round_active_unset
            )
          )
          ELSE NULL
        END AS current_round,
        json_build_object(
          'critical', cc.round_archived_critical,
          'high', cc.round_archived_high,
          'medium', cc.round_archived_medium,
          'low', cc.round_archived_low,
          'unset', cc.round_archived_unset
        ) AS current_round_archived_by_severity,
        pf_counts.pending_or_verifying_count,
        pf_counts.needs_human_count,
        pf_counts.refuted_or_false_positive_count,
        pf_counts.inconclusive_count
      FROM cluster_counts cc
      CROSS JOIN (
        SELECT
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
      ) pf_counts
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
              rc.disposition,
              rc.in_current_round,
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
  return parseFindingsSectionWithBreakdown(findingsRow, roundScope);
}

export async function queryProjectFindingsSummary(
  db: typeof sql,
  projectId: string,
  roundScope?: GoalAutopilotRoundScope | null,
): Promise<ProjectFindingsSummarySection> {
  const { findings_summary, recent_confirmed_findings } = await queryProjectFindingsSummaryWithBreakdown(
    db,
    projectId,
    roundScope,
  );
  return { findings_summary, recent_confirmed_findings };
}
