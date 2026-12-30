/**
 * Read-only project findings summary query shared by the goal-driven evaluator,
 * `enter_idle_sleep(goal_achieved)` deterministic verification, and the HTTP view.
 */

import { createHash } from "node:crypto";
import {
  meetsMinVerifySeverity,
  type GoalAutopilotComposablePrimitiveGroup,
  type GoalAutopilotComposablePrimitiveItem,
  type GoalAutopilotConfirmedFindingItem,
  type GoalAutopilotFindingSummaryCounts,
  type GoalAutopilotRoundProgressSummary,
  type GoalAutopilotSeverityBucket,
  type GoalAutopilotSeverityCounts,
} from "@deepsonar/shared-types";
import { composeAssetKeys } from "../../compose-scope.js";
import type { sql } from "../../db.js";
import { COMPOSE_SEED_DISPOSITIONS } from "../../finding-disposition.js";

export type {
  GoalAutopilotComposablePrimitiveGroup,
  GoalAutopilotComposablePrimitiveItem,
  GoalAutopilotConfirmedFindingItem,
  GoalAutopilotFindingSummaryCounts,
  GoalAutopilotRoundProgressSummary,
  GoalAutopilotSeverityCounts,
};

export const RECENT_CONFIRMED_FINDINGS_LIMIT = 20;
export const MAX_COMPOSABLE_PRIMITIVE_GROUPS = 8;
export const MAX_COMPOSABLE_PRIMITIVES_PER_GROUP = 8;
const COMPOSE_DISPOSITION_SET = new Set<string>(COMPOSE_SEED_DISPOSITIONS);
const NEGATED_VERIFY_STATUSES = new Set(["refuted", "false_positive"]);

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

export interface ComposablePrimitiveCandidateRow {
  id: string;
  title: string;
  location: string | null;
  severity: string | null;
  verify_status: string;
  disposition: string;
  duplicate_of: string | null;
  duplicate_target_disposition: string | null;
  dedupe_cluster_id: string | null;
  canonical_finding_id: string | null;
  is_canonical: boolean;
  canvas_id: string | null;
  created_at: string | Date;
}

export interface ComposableComposeCanvasState {
  canvas_id: string;
  seed_finding_ids: string[];
  created_at: string | Date;
  active: boolean;
  succeeded_with_qualified_confirmed: boolean;
}

function severityRankOf(severity: string | null | undefined): number {
  switch (String(severity ?? "").toLowerCase()) {
    case "critical": return 4;
    case "high": return 3;
    case "medium": return 2;
    case "low": return 1;
    default: return 0;
  }
}

export function computeComposeSeedFingerprint(seedIds: readonly string[]): string {
  const normalized = [...new Set(seedIds.map((id) => String(id).trim().toLowerCase()).filter(Boolean))].sort();
  return createHash("sha256").update(normalized.join(",")).digest("hex");
}

export function primitiveDedupeClusterKey(row: Pick<
  ComposablePrimitiveCandidateRow,
  "id" | "duplicate_of" | "dedupe_cluster_id" | "canonical_finding_id"
>): string {
  if (row.dedupe_cluster_id) return `cluster:${row.dedupe_cluster_id.toLowerCase()}`;
  if (row.canonical_finding_id) return `canonical:${row.canonical_finding_id.toLowerCase()}`;
  if (row.duplicate_of) return `finding:${row.duplicate_of.toLowerCase()}`;
  return `finding:${row.id.toLowerCase()}`;
}

export function isEligibleComposablePrimitive(
  row: Pick<
    ComposablePrimitiveCandidateRow,
    "severity" | "verify_status" | "disposition" | "duplicate_target_disposition"
  >,
  minVerifySeverity: string,
): boolean {
  const verifyStatus = String(row.verify_status ?? "pending").trim().toLowerCase();
  const disposition = String(row.disposition ?? "open").trim().toLowerCase();
  const dupTargetDisposition = String(row.duplicate_target_disposition ?? "").trim().toLowerCase();
  if (NEGATED_VERIFY_STATUSES.has(verifyStatus)) return false;
  if (disposition === "rejected_fp" || dupTargetDisposition === "rejected_fp") return false;
  if (disposition === "duplicate") return false;
  if (!COMPOSE_DISPOSITION_SET.has(disposition)) return false;
  // 仅保留低于 minVerifySeverity 的原语（缺失或未知严重度保守达标，不入原语池）
  return !meetsMinVerifySeverity(row.severity, minVerifySeverity);
}

export function checkSurfaceConnectedClusters(
  rows: readonly Pick<
    ComposablePrimitiveCandidateRow,
    "id" | "location" | "duplicate_of" | "dedupe_cluster_id" | "canonical_finding_id"
  >[],
): {
  distinctClusters: number;
  connected: boolean;
  sharedKeys: string[];
} {
  const clusterKeys = new Set(rows.map((row) => primitiveDedupeClusterKey(row)));
  const distinctClusters = clusterKeys.size;
  if (rows.length < 2) {
    return { distinctClusters, connected: false, sharedKeys: [] };
  }
  const keySets = rows.map((row) => new Set(composeAssetKeys(row.location)));
  const visited = new Set<number>();
  const queue: number[] = [0];
  visited.add(0);
  const sharedKeySet = new Set<string>();
  while (queue.length > 0) {
    const idx = queue.shift()!;
    for (let next = 0; next < rows.length; next += 1) {
      if (visited.has(next)) continue;
      let shares = false;
      for (const key of keySets[idx]) {
        if (keySets[next].has(key)) {
          shares = true;
          sharedKeySet.add(key);
        }
      }
      if (shares) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return {
    distinctClusters,
    connected: visited.size === rows.length && sharedKeySet.size > 0,
    sharedKeys: [...sharedKeySet].sort(),
  };
}

export function findComposeSeedCooldownState(input: {
  seedFingerprint: string;
  assetKeys: ReadonlySet<string>;
  composeCanvases: readonly ComposableComposeCanvasState[];
  primitives: readonly Pick<ComposablePrimitiveCandidateRow, "location" | "created_at">[];
}): {
  activeCanvasId: string | null;
  cooldownCanvasId: string | null;
} {
  const matching = input.composeCanvases
    .filter((canvas) => computeComposeSeedFingerprint(canvas.seed_finding_ids) === input.seedFingerprint)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const active = matching.find((canvas) => canvas.active);
  if (active) {
    return { activeCanvasId: active.canvas_id, cooldownCanvasId: null };
  }
  const latestEnded = matching[0];
  if (!latestEnded || latestEnded.succeeded_with_qualified_confirmed) {
    return { activeCanvasId: null, cooldownCanvasId: null };
  }
  const endedAtMs = new Date(latestEnded.created_at).getTime();
  const hasNewerPrimitiveInSurface = input.primitives.some((primitive) => {
    const createdAtMs = new Date(primitive.created_at).getTime();
    if (!Number.isFinite(createdAtMs) || !Number.isFinite(endedAtMs) || createdAtMs <= endedAtMs) {
      return false;
    }
    return composeAssetKeys(primitive.location).some((key) => input.assetKeys.has(key));
  });
  return {
    activeCanvasId: null,
    cooldownCanvasId: hasNewerPrimitiveInSurface ? null : latestEnded.canvas_id,
  };
}

export function buildComposablePrimitiveGroups(input: {
  rows: readonly ComposablePrimitiveCandidateRow[];
  minVerifySeverity: string;
  composeCanvases?: readonly ComposableComposeCanvasState[];
}): GoalAutopilotComposablePrimitiveGroup[] {
  const eligible = input.rows.filter((row) => isEligibleComposablePrimitive(row, input.minVerifySeverity));
  const bestByCluster = new Map<string, ComposablePrimitiveCandidateRow>();
  for (const row of eligible) {
    const clusterKey = primitiveDedupeClusterKey(row);
    const existing = bestByCluster.get(clusterKey);
    if (!existing) {
      bestByCluster.set(clusterKey, row);
      continue;
    }
    const replace =
      (row.is_canonical !== existing.is_canonical ? row.is_canonical : null)
      ?? (severityRankOf(row.severity) !== severityRankOf(existing.severity)
        ? severityRankOf(row.severity) > severityRankOf(existing.severity)
        : null)
      ?? (new Date(row.created_at).getTime() !== new Date(existing.created_at).getTime()
        ? new Date(row.created_at).getTime() > new Date(existing.created_at).getTime()
        : row.id.toLowerCase() > existing.id.toLowerCase());
    if (replace) bestByCluster.set(clusterKey, row);
  }

  const byAssetKey = new Map<string, ComposablePrimitiveCandidateRow[]>();
  for (const rep of bestByCluster.values()) {
    const keys = composeAssetKeys(rep.location);
    for (const key of keys) {
      const bucket = byAssetKey.get(key) ?? [];
      bucket.push(rep);
      byAssetKey.set(key, bucket);
    }
  }

  const composeCanvases = input.composeCanvases ?? [];
  const groups: Array<{ group: GoalAutopilotComposablePrimitiveGroup; newestMs: number }> = [];
  for (const [assetKey, members] of byAssetKey.entries()) {
    if (members.length < 2) continue;
    const sortedMembers = [...members].sort((a, b) => {
      const timeDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });
    const capped = sortedMembers.slice(0, MAX_COMPOSABLE_PRIMITIVES_PER_GROUP);
    const suggestedIds = [...new Set(capped.map((item) => item.id.toLowerCase()))].sort();
    const seedFingerprint = computeComposeSeedFingerprint(suggestedIds);
    const surfaceKeys = new Set<string>([assetKey]);
    for (const item of capped) {
      for (const key of composeAssetKeys(item.location)) surfaceKeys.add(key);
    }
    const state = findComposeSeedCooldownState({
      seedFingerprint,
      assetKeys: surfaceKeys,
      composeCanvases,
      primitives: eligible,
    });
    const primitives: GoalAutopilotComposablePrimitiveItem[] = capped.map((item) => ({
      id: item.id,
      title: item.title.slice(0, 140),
      location: item.location ? item.location.slice(0, 180) : null,
      severity: item.severity,
      verify_status: String(item.verify_status ?? "pending"),
      disposition: String(item.disposition ?? "open"),
      canvas_id: item.canvas_id,
      dedupe_cluster_key: primitiveDedupeClusterKey(item),
      created_at: new Date(item.created_at).toISOString(),
    }));
    groups.push({
      group: {
        asset_key: assetKey,
        distinct_cluster_count: members.length,
        suggested_seed_finding_ids: suggestedIds,
        seed_fingerprint: seedFingerprint,
        active_canvas_id: state.activeCanvasId,
        cooldown_canvas_id: state.cooldownCanvasId,
        primitives,
      },
      newestMs: new Date(sortedMembers[0].created_at).getTime() || 0,
    });
  }

  groups.sort((a, b) => {
    const aBlocked = a.group.active_canvas_id || a.group.cooldown_canvas_id ? 1 : 0;
    const bBlocked = b.group.active_canvas_id || b.group.cooldown_canvas_id ? 1 : 0;
    if (aBlocked !== bBlocked) return aBlocked - bBlocked;
    if (b.group.distinct_cluster_count !== a.group.distinct_cluster_count) {
      return b.group.distinct_cluster_count - a.group.distinct_cluster_count;
    }
    if (b.newestMs !== a.newestMs) return b.newestMs - a.newestMs;
    return a.group.asset_key.localeCompare(b.group.asset_key);
  });

  return groups.slice(0, MAX_COMPOSABLE_PRIMITIVE_GROUPS).map((entry) => entry.group);
}

export async function loadComposeCanvasStates(
  db: typeof sql,
  projectId: string,
  minVerifySeverity: string,
): Promise<ComposableComposeCanvasState[]> {
  const rows = await db<Array<{
    canvas_id: string;
    seed_finding_ids: unknown;
    created_at: string | Date;
    canvas_status: string;
    paused: boolean;
    active_jobs: number;
    confirmed_severities: unknown;
  }>>`
    SELECT
      c.id::text AS canvas_id,
      c.target_json->'seed_finding_ids' AS seed_finding_ids,
      c.created_at,
      c.status AS canvas_status,
      COALESCE((c.target_json->'execution_control'->>'paused')::boolean, false) AS paused,
      (
        SELECT COUNT(*)::int
        FROM jobs j
        WHERE j.canvas_id = c.id
          AND j.status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')
      ) AS active_jobs,
      COALESCE(
        (
          SELECT json_agg(f.severity)
          FROM findings f
          JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
          WHERE j.canvas_id = c.id
            AND f.project_id = c.project_id
            AND f.verify_status = 'confirmed'
            AND f.disposition <> 'rejected_fp'
        ),
        '[]'::json
      ) AS confirmed_severities
    FROM canvases c
    WHERE c.project_id = ${projectId}::uuid
      AND c.target_json->>'kind' = 'compose'
    ORDER BY c.created_at DESC
    LIMIT 100`;

  return rows.map((row) => {
    const rawIds = parseJsonValue(row.seed_finding_ids);
    const seedIds = Array.isArray(rawIds)
      ? rawIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const rawSeverities = parseJsonValue(row.confirmed_severities);
    const severities = Array.isArray(rawSeverities) ? rawSeverities : [];
    const succeededWithQualifiedConfirmed = severities.some((severity) =>
      meetsMinVerifySeverity(severity == null ? null : String(severity), minVerifySeverity),
    );
    const isArchived = row.canvas_status === "archived";
    const active = !isArchived && (Number(row.active_jobs) > 0 || row.paused === true);
    return {
      canvas_id: row.canvas_id,
      seed_finding_ids: seedIds,
      created_at: row.created_at,
      active,
      succeeded_with_qualified_confirmed: succeededWithQualifiedConfirmed,
    };
  });
}

export async function queryComposablePrimitiveGroups(
  db: typeof sql,
  projectId: string,
  minVerifySeverity: string,
): Promise<GoalAutopilotComposablePrimitiveGroup[]> {
  const [rows, composeCanvases] = await Promise.all([
    db<ComposablePrimitiveCandidateRow[]>`
      SELECT
        f.id::text AS id,
        f.title,
        f.location,
        f.severity,
        f.verify_status,
        f.disposition,
        f.duplicate_of::text AS duplicate_of,
        f_dup.disposition AS duplicate_target_disposition,
        COALESCE(fr.dedupe_cluster_id, fr_dup.dedupe_cluster_id)::text AS dedupe_cluster_id,
        COALESCE(fr.canonical_finding_id, fr_dup.canonical_finding_id)::text AS canonical_finding_id,
        COALESCE(fr.is_canonical, false) AS is_canonical,
        j.canvas_id::text AS canvas_id,
        f.created_at
      FROM findings f
      LEFT JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      LEFT JOIN finding_research fr ON fr.finding_id = f.id AND fr.project_id = f.project_id
      LEFT JOIN findings f_dup ON f_dup.id = f.duplicate_of AND f_dup.project_id = f.project_id
      LEFT JOIN finding_research fr_dup ON fr_dup.finding_id = f.duplicate_of AND fr_dup.project_id = f.project_id
      WHERE f.project_id = ${projectId}::uuid
        AND f.verify_status NOT IN ('refuted', 'false_positive')
        AND f.disposition = ANY(${[...COMPOSE_SEED_DISPOSITIONS]}::text[])
        AND COALESCE(f_dup.disposition, '') <> 'rejected_fp'
      ORDER BY f.created_at DESC, f.id DESC
      LIMIT 500`,
    loadComposeCanvasStates(db, projectId, minVerifySeverity),
  ]);
  return buildComposablePrimitiveGroups({ rows, minVerifySeverity, composeCanvases });
}
