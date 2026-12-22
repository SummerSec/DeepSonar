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
import { evaluateAutopilotGate } from "./slot-model.js";
import {
  notifyProjectGoalAutopilotInTx,
  readProjectAutopilotSnapshot,
  type ProjectAutopilotSnapshot,
} from "./store.js";

export interface EvaluateAutopilotResult {
  action: "skipped" | "suspended_platform" | "halted_no_progress" | "spawned";
  reason?: string;
  jobId?: string;
  allowedDispatchCount?: number;
}

const GOAL_AUTOPILOT_LOCK_NAMESPACE = 883401;

async function buildBoundedProjectSummary(
  db: typeof sql,
  snapshot: ProjectAutopilotSnapshot,
): Promise<Record<string, unknown>> {
  const recentFindings = await db<Array<{
    id: string;
    title: string;
    severity: string;
    verify_status: string;
    canvas_id: string | null;
  }>>`
    SELECT f.id::text AS id, f.title, f.severity, f.verify_status, j.canvas_id::text AS canvas_id
    FROM findings f
    LEFT JOIN jobs j ON j.id = f.job_id
    WHERE f.project_id = ${snapshot.projectId}::uuid
    ORDER BY f.created_at DESC
    LIMIT 20`;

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
    recent_findings: recentFindings.map((f) => ({
      id: f.id,
      title: f.title.slice(0, 140),
      severity: f.severity,
      verify_status: f.verify_status,
      canvas_id: f.canvas_id,
    })),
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
    });

    if (gate.action === "skip") {
      return { action: "skipped" as const, reason: gate.reason };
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

/**
 * Called from `finalizeJob` in core.ts when a `goal_dispatcher` system Job ends.
 * Never enters Canvas convergence and never self-retriggers another wake.
 */
export async function onGoalDispatcherJobTerminal(
  tx: typeof sql,
  job: { id: unknown; project_id?: unknown; payload_json?: unknown },
  status: string,
  error?: string | null,
): Promise<void> {
  const jobId = String(job.id);
  const projectId = job.project_id ? String(job.project_id) : null;
  if (!projectId) return;

  const [existingDecision] = await tx<{ id: string; reason_code: string | null }[]>`
    SELECT id::text AS id, reason_code
    FROM project_autodispatch_decisions
    WHERE decision_job_id = ${jobId}::uuid
    LIMIT 1`;
  if (existingDecision) {
    // When this job's decision was discarded because state or goal revision changed
    // while it was in flight, re-trigger a wake now that the serial lock is released.
    if (
      existingDecision.reason_code === "stale_state_fingerprint"
      || existingDecision.reason_code === "stale_goal_revision"
    ) {
      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: existingDecision.reason_code === "stale_goal_revision" ? "goal_updated" : "project_idle",
      });
    }
    return;
  }

  const payload = (job.payload_json && typeof job.payload_json === "object" && !Array.isArray(job.payload_json))
    ? (job.payload_json as Record<string, unknown>)
    : {};
  const goalRoundId = typeof payload.goal_round_id === "string" ? payload.goal_round_id : null;
  const goalRevision = Number(payload.goal_revision ?? 1) || 1;
  const triggerSignal = typeof payload.trigger_signal === "string"
    ? (payload.trigger_signal as AutodispatchTriggerSignal)
    : "project_idle";
  const triggerCanvasId = typeof payload.trigger_canvas_id === "string" ? payload.trigger_canvas_id : null;
  const stateFingerprint = typeof payload.state_fingerprint === "string" ? payload.state_fingerprint : null;

  if (!goalRoundId) return;

  const [round] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM project_goal_rounds WHERE id = ${goalRoundId}::uuid`;
  if (!round) return;

  const isFailed = status !== "succeeded";
  const reasonCode = isFailed ? "dispatcher_job_failed" : "no_decision_submitted";
  const reasonDetail = isFailed
    ? `目标调度 Job 异常结束（${status}${error ? `: ${error.slice(0, 200)}` : ""}）。`
    : "目标调度 Job 正常结束但未提交派发或休眠决策。";

  await tx`
    INSERT INTO project_autodispatch_decisions (
      project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
      decision_job_id, outcome, reason_code, reason_detail, state_fingerprint
    ) VALUES (
      ${projectId}::uuid, ${goalRoundId}::uuid, ${goalRevision}, ${triggerSignal},
      ${triggerCanvasId}, ${jobId}::uuid, ${isFailed ? "failed" : "skipped_no_change"},
      ${reasonCode}, ${reasonDetail}, ${stateFingerprint}
    )`;

  await tx`
    UPDATE project_goal_rounds
    SET consecutive_no_progress = consecutive_no_progress + 1,
        updated_at = now()
    WHERE id = ${goalRoundId}::uuid AND status = 'active'`;
}
