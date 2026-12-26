/**
 * ADR-0034: Deterministic project goal autopilot evaluator.
 *
 * Enforces:
 * - Zero LLM calls when platform blockers are active, project is paused,
 *   concurrency slots are full, no-progress limit is reached, or state
 *   fingerprint has not changed since sleep.
 * - Spawns at most 1 serial `goal_dispatcher` system Job (`canvas_id = NULL`)
 *   via `createJobInTransaction` with a bounded read-only project summary.
 * - Handles `goal_dispatcher` terminal status cleanly without triggering Canvas
 *   convergence or self-retrigger loops.
 */

import {
  GOAL_DISPATCHER_ROLE_NAME,
  type AutodispatchTriggerSignal,
} from "@deepsonar/shared-types";
import { createJobInTransaction } from "../../core.js";
import { sql } from "../../db.js";
import { inc } from "../../metrics.js";
import { GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE } from "./circuit-breaker.js";
import { evaluateAutopilotGate } from "./slot-model.js";
import {
  readProjectAutopilotSnapshot,
  type ProjectAutopilotSnapshot,
} from "./store.js";
export { onGoalDispatcherJobTerminal } from "./terminal.js";

export interface EvaluateAutopilotResult {
  action: "skipped" | "suspended_platform" | "tripped_error_circuit" | "halted_no_progress" | "spawned";
  reason?: string;
  jobId?: string;
  allowedDispatchCount?: number;
}

const GOAL_AUTOPILOT_LOCK_NAMESPACE = 883401;

export const RECENT_CONFIRMED_FINDINGS_LIMIT = 20;

export interface GoalAutopilotFindingSummaryCounts {
  confirmed_distinct_clusters: number;
  confirmed_raw_count: number;
  pending_or_verifying_count: number;
  needs_human_count: number;
  refuted_or_false_positive_count: number;
  inconclusive_count: number;
  truncated: boolean;
}

export interface GoalAutopilotConfirmedFindingItem {
  id: string;
  title: string;
  severity: string | null;
  verify_status: "confirmed";
  canvas_id: string | null;
  dedupe_cluster_id: string | null;
  cluster_confirmed_count: number;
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
): {
  findings_summary: GoalAutopilotFindingSummaryCounts;
  recent_confirmed_findings: GoalAutopilotConfirmedFindingItem[];
} {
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

export async function buildBoundedProjectSummary(
  db: typeof sql,
  snapshot: ProjectAutopilotSnapshot,
): Promise<Record<string, unknown>> {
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
      WHERE f.project_id = ${snapshot.projectId}::uuid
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
  const findingsSection = formatGoalAutopilotFindingsSection(findingsRow);

  const recentAssets = await db<Array<{
    asset_id: string;
    logical_key: string;
    current_version: number;
    version_id: string;
    content_sha256: string;
  }>>`
    SELECT
      a.id::text AS asset_id,
      a.logical_key,
      a.current_version,
      v.id::text AS version_id,
      v.content_sha256
    FROM shared_assets a
    JOIN shared_asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
    WHERE a.project_id = ${snapshot.projectId}::uuid
      AND a.scope_type = 'project'
      AND a.status = 'active'
    ORDER BY v.created_at DESC
    LIMIT 20`;

  const canvases = snapshot.classifiedCanvases.slice(0, 30).map(({ canvas, classification }) => ({
    canvas_id: canvas.id,
    title: canvas.title,
    lifecycle: classification.lifecycle,
    occupies_slot: classification.occupies_slot,
    never_auto_restart: classification.never_auto_restart,
    root_status: canvas.root_status,
    last_job_status: canvas.last_job_status,
    updated_at: canvas.updated_at,
  }));

  return {
    project_id: snapshot.projectId,
    project_name: snapshot.projectName,
    slots: snapshot.slots,
    canvases,
    waiting_human_tasks: snapshot.waitingHumanTasks.slice(0, 10),
    goal_messages: snapshot.currentRoundMessages
      .slice(0, 10)
      .reverse()
      .map((m) => ({
        id: m.id,
        goal_revision: Number(m.goal_revision),
        sent_by: m.sent_by,
        body: m.body.slice(0, 1200),
        created_at: new Date(m.created_at).toISOString(),
      })),
    findings_summary: findingsSection.findings_summary,
    recent_confirmed_findings: findingsSection.recent_confirmed_findings,
    active_shared_assets: recentAssets.map((a) => ({
      logical_key: a.logical_key,
      version: Number(a.current_version),
      version_id: a.version_id,
      content_sha256: a.content_sha256,
    })),
    recent_decisions: snapshot.decisions.slice(0, 5).map((d) => ({
      outcome: d.outcome,
      trigger_signal: d.trigger_signal,
      reason_code: d.reason_code,
      reason_detail: d.reason_detail ? d.reason_detail.slice(0, 180) : null,
      dispatched_count: Array.isArray(d.dispatched_canvas_ids) ? d.dispatched_canvas_ids.length : 0,
      created_at: new Date(d.created_at).toISOString(),
    })),
  };
}

export async function evaluateProjectGoalAutopilot(
  db: typeof sql,
  projectId: string,
  triggerSignal: AutodispatchTriggerSignal,
  triggerCanvasId?: string | null,
): Promise<EvaluateAutopilotResult> {
  // Fast pre-check outside lock to avoid contention on projects without goals.
  const preSnapshot = await readProjectAutopilotSnapshot(db, projectId);
  if (!preSnapshot || !preSnapshot.currentRound || !preSnapshot.stateFingerprint) {
    return { action: "skipped", reason: "no_round" };
  }

  const preGate = evaluateAutopilotGate({
    projectActive: preSnapshot.projectActive,
    round: preSnapshot.currentRound,
    platformBlocker: preSnapshot.platformBlocker,
    inFlightDecisionJobId: preSnapshot.inFlightDecisionJobId,
    freeSlots: preSnapshot.slots.free_slots,
    stateFingerprint: preSnapshot.stateFingerprint,
    triggerSignal,
    lastDecisionAtMs: preSnapshot.lastDecisionAtMs,
    recentDecisions: preSnapshot.decisions,
  });

  if (preGate.action === "skip") {
    return { action: "skipped", reason: preGate.reason };
  }

  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    await tx`SELECT pg_advisory_xact_lock(${GOAL_AUTOPILOT_LOCK_NAMESPACE}, hashtext(${projectId}))`;

    const snapshot = await readProjectAutopilotSnapshot(tx, projectId);
    if (!snapshot || !snapshot.currentRound || !snapshot.stateFingerprint) {
      return { action: "skipped" as const, reason: "no_round" };
    }

    const round = snapshot.currentRound;
    const gate = evaluateAutopilotGate({
      projectActive: snapshot.projectActive,
      round,
      platformBlocker: snapshot.platformBlocker,
      inFlightDecisionJobId: snapshot.inFlightDecisionJobId,
      freeSlots: snapshot.slots.free_slots,
      stateFingerprint: snapshot.stateFingerprint,
      triggerSignal,
      lastDecisionAtMs: snapshot.lastDecisionAtMs,
      recentDecisions: snapshot.decisions,
    });

    if (gate.action === "skip") {
      return { action: "skipped" as const, reason: gate.reason };
    }

    if (gate.action === "trip_error_circuit") {
      await tx`
        UPDATE project_goal_rounds
        SET status = 'paused',
            autopilot_enabled = false,
            sleep_reason_code = 'no_progress_halted',
            sleep_reason_detail = ${gate.detail},
            sleep_state_fingerprint = ${snapshot.stateFingerprint},
            updated_at = now()
        WHERE id = ${round.id}::uuid AND status = 'active' AND revision = ${round.revision}`;
      await tx`
        INSERT INTO project_autodispatch_decisions (
          project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
          outcome, reason_code, reason_detail, state_fingerprint
        ) VALUES (
          ${projectId}::uuid, ${round.id}::uuid, ${round.revision}, ${triggerSignal},
          ${triggerCanvasId ?? null}, 'slept', ${GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE},
          ${gate.detail}, ${snapshot.stateFingerprint}
        )`;
      inc("deepsonar_goal_autopilot_circuit_trips_total", { error_code: gate.error_code });
      return { action: "tripped_error_circuit" as const, reason: GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_REASON_CODE };
    }

    if (gate.action === "suspend_platform") {
      const alreadySuspendedSameCause = round.sleep_reason_code === "platform_blocked"
        && round.sleep_state_fingerprint === snapshot.stateFingerprint;
      if (!alreadySuspendedSameCause) {
        await tx`
          UPDATE project_goal_rounds
          SET sleep_reason_code = 'platform_blocked',
              sleep_reason_detail = ${gate.detail},
              sleep_state_fingerprint = ${snapshot.stateFingerprint},
              updated_at = now()
          WHERE id = ${round.id}::uuid`;
        await tx`
          INSERT INTO project_autodispatch_decisions (
            project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            outcome, reason_code, reason_detail, state_fingerprint
          ) VALUES (
            ${projectId}::uuid, ${round.id}::uuid, ${round.revision}, ${triggerSignal},
            ${triggerCanvasId ?? null}, 'suspended_platform', ${gate.cause_code},
            ${gate.detail}, ${snapshot.stateFingerprint}
          )`;
      }
      return { action: "suspended_platform" as const, reason: gate.cause_code };
    }

    if (gate.action === "halt_no_progress") {
      const detail = `连续 ${gate.consecutive_no_progress} 轮未产生有效新进展，自动补位已休眠等待状态变化或人工调整目标。`;
      if (round.sleep_reason_code !== "no_progress_halted" || round.sleep_state_fingerprint !== snapshot.stateFingerprint) {
        await tx`
          UPDATE project_goal_rounds
          SET sleep_reason_code = 'no_progress_halted',
              sleep_reason_detail = ${detail},
              sleep_state_fingerprint = ${snapshot.stateFingerprint},
              updated_at = now()
          WHERE id = ${round.id}::uuid`;
        await tx`
          INSERT INTO project_autodispatch_decisions (
            project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            outcome, reason_code, reason_detail, state_fingerprint
          ) VALUES (
            ${projectId}::uuid, ${round.id}::uuid, ${round.revision}, ${triggerSignal},
            ${triggerCanvasId ?? null}, 'slept', 'no_progress_halted',
            ${detail}, ${snapshot.stateFingerprint}
          )`;
      }
      return { action: "halted_no_progress" as const, reason: "no_progress_halted" };
    }

    // Always build the bounded summary inside the advisory-locked transaction from the
    // exact locked snapshot so project_summary can never be older than state_fingerprint.
    const summary = await buildBoundedProjectSummary(tx, snapshot);
    const prepared = await createJobInTransaction(tx, {
      projectId,
      type: GOAL_DISPATCHER_ROLE_NAME,
      payload: {
        kind: "goal_autodispatch",
        goal_round_id: round.id,
        goal_round_number: Number(round.round_number),
        goal_revision: Number(round.revision),
        goal_text: round.goal_text,
        max_dispatch_per_wake: Number(round.max_dispatch_per_wake),
        allowed_dispatch_count: gate.allowed_dispatch_count,
        trigger_signal: triggerSignal,
        trigger_canvas_id: triggerCanvasId ?? null,
        state_fingerprint: snapshot.stateFingerprint,
        project_summary: summary,
      },
    });
    await tx`SELECT pg_notify('deepsonar_jobs', 'goal_dispatcher')`;
    return {
      action: "spawned" as const,
      jobId: String(prepared.created.id),
      allowedDispatchCount: gate.allowed_dispatch_count,
    };
  });
}
