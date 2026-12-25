/**
 * ADR-0034: Lightweight, zero-core-dependency notification and terminal-closeout
 * helpers for `goal_dispatcher` system Jobs.
 *
 * Kept free of `core.ts` runtime imports so terminal hooks and unit
 * tests can execute against any transaction handle without circular bootstrap.
 */

import type { AutodispatchTriggerSignal } from "@deepsonar/shared-types";
import type { sql } from "../../db.js";
import { inc } from "../../metrics.js";
import {
  evaluateConsecutiveSameErrorCircuit,
  formatGoalDispatcherFailureDetail,
  GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD,
  normalizeGoalDispatcherErrorCode,
} from "./circuit-breaker.js";

export const GOAL_AUTOPILOT_NOTIFY_CHANNEL = "deepsonar_goal_autopilot";

/**
 * Emits a lightweight Postgres NOTIFY inside an existing transaction without
 * ever aborting the outer transaction on failure (guarded by SAVEPOINT).
 */
export async function notifyProjectGoalAutopilotInTx(
  tx: typeof sql,
  input: {
    projectId: string | null | undefined;
    signal: AutodispatchTriggerSignal;
    canvasId?: string | null;
  },
): Promise<void> {
  if (!input.projectId) return;
  const payload = JSON.stringify({
    project_id: input.projectId,
    signal: input.signal,
    canvas_id: input.canvasId ?? null,
  });
  try {
    await tx`SAVEPOINT goal_autopilot_notify`;
    await tx`SELECT pg_notify(${GOAL_AUTOPILOT_NOTIFY_CHANNEL}, ${payload})`;
    await tx`RELEASE SAVEPOINT goal_autopilot_notify`;
  } catch {
    try {
      await tx`ROLLBACK TO SAVEPOINT goal_autopilot_notify`;
      await tx`RELEASE SAVEPOINT goal_autopilot_notify`;
    } catch {
      // Best-effort notification: background periodic sweep also catches up.
    }
  }
}

export async function notifyProjectGoalAutopilot(
  db: typeof sql,
  input: {
    projectId: string | null | undefined;
    signal: AutodispatchTriggerSignal;
    canvasId?: string | null;
  },
): Promise<void> {
  if (!input.projectId) return;
  const payload = JSON.stringify({
    project_id: input.projectId,
    signal: input.signal,
    canvas_id: input.canvasId ?? null,
  });
  try {
    await db`SELECT pg_notify(${GOAL_AUTOPILOT_NOTIFY_CHANNEL}, ${payload})`;
  } catch {
    // Non-fatal; periodic fallback sweep guarantees eventual evaluation.
  }
}

/**
 * Called from all terminal paths (`finalizeJob`, `dispatcher` failure catch,
 * `reaper`, `reconcile`, and `cancel` recovery) when a `goal_dispatcher` system
 * Job ends. Never enters Canvas convergence and never self-retriggers another wake
 * unless an already-recorded decision was discarded as stale.
 */
export async function onGoalDispatcherJobTerminal(
  tx: typeof sql,
  job: { id: unknown; project_id?: unknown; payload_json?: unknown },
  status: string,
  error?: string | null,
): Promise<void> {
  const jobId = String(job.id);
  let projectId = job.project_id ? String(job.project_id) : null;
  let rawPayload = job.payload_json;
  if (!projectId || !rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    const [loaded] = await tx<{ project_id: string | null; payload_json: unknown }[]>`
      SELECT project_id::text AS project_id, payload_json
      FROM jobs
      WHERE id = ${jobId}::uuid`;
    if (!projectId && loaded?.project_id) projectId = String(loaded.project_id);
    if ((!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) && loaded?.payload_json) {
      rawPayload = loaded.payload_json;
    }
  }
  if (!projectId) return;

  const notifyIfStaleDecision = async (existing: { reason_code: string | null }) => {
    // When this job's decision was discarded because state or goal revision changed
    // while it was in flight, re-trigger a wake now that the serial lock is released.
    if (
      existing.reason_code === "stale_state_fingerprint"
      || existing.reason_code === "stale_goal_revision"
    ) {
      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: existing.reason_code === "stale_goal_revision" ? "goal_updated" : "project_idle",
      });
    }
  };

  const [existingDecision] = await tx<{ id: string; reason_code: string | null }[]>`
    SELECT id::text AS id, reason_code
    FROM project_autodispatch_decisions
    WHERE decision_job_id = ${jobId}::uuid
    LIMIT 1`;
  if (existingDecision) {
    await notifyIfStaleDecision(existingDecision);
    return;
  }

  const payload = (rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload))
    ? (rawPayload as Record<string, unknown>)
    : {};
  const goalRoundId = typeof payload.goal_round_id === "string" ? payload.goal_round_id : null;
  const goalRevision = Number(payload.goal_revision ?? 1) || 1;
  const triggerSignal = typeof payload.trigger_signal === "string"
    ? (payload.trigger_signal as AutodispatchTriggerSignal)
    : "project_idle";
  const triggerCanvasId = typeof payload.trigger_canvas_id === "string" ? payload.trigger_canvas_id : null;
  const stateFingerprint = typeof payload.state_fingerprint === "string" && payload.state_fingerprint.trim()
    ? payload.state_fingerprint.trim()
    : "unknown";

  if (!goalRoundId) return;

  // Serialize concurrent terminal callbacks on the round row before re-checking decision existence.
  const [round] = await tx<{ id: string; revision: number; status: string; autopilot_enabled: boolean }[]>`
    SELECT id::text AS id, revision, status, autopilot_enabled
    FROM project_goal_rounds
    WHERE id = ${goalRoundId}::uuid
    FOR UPDATE`;
  if (!round) return;

  const [lockedExistingDecision] = await tx<{ id: string; reason_code: string | null }[]>`
    SELECT id::text AS id, reason_code
    FROM project_autodispatch_decisions
    WHERE decision_job_id = ${jobId}::uuid
    LIMIT 1`;
  if (lockedExistingDecision) {
    await notifyIfStaleDecision(lockedExistingDecision);
    return;
  }

  const isFailed = status !== "succeeded";
  const currentRevision = Number(round.revision);
  const isStaleRevision = Number.isFinite(currentRevision) && currentRevision !== goalRevision;
  const outcome = isStaleRevision
    ? "skipped_no_change"
    : isFailed
      ? "failed"
      : "skipped_no_change";
  const reasonCode = isStaleRevision
    ? "stale_goal_revision"
    : isFailed
      ? "dispatcher_job_failed"
      : "no_decision_submitted";
  const normalizedErrorCode = isFailed && !isStaleRevision
    ? normalizeGoalDispatcherErrorCode(error, status)
    : null;
  const reasonDetail = isStaleRevision
    ? (isFailed
      ? `目标修订 v${goalRevision} 的调度 Job 异常结束（${status}${error ? `: ${error.slice(0, 200)}` : ""}），当前目标已更新至 v${currentRevision}，已忽略旧版结果并唤醒新目标。`
      : `目标修订 v${goalRevision} 的调度 Job 正常结束但未提交决策，当前目标已更新至 v${currentRevision}，已忽略旧版结果并唤醒新目标。`)
    : isFailed
      ? formatGoalDispatcherFailureDetail({ status, error, errorCode: normalizedErrorCode })
      : "目标调度 Job 正常结束但未提交派发或休眠决策。";

  await tx`
    INSERT INTO project_autodispatch_decisions (
      project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
      decision_job_id, outcome, reason_code, reason_detail, state_fingerprint
    ) VALUES (
      ${projectId}::uuid, ${goalRoundId}::uuid, ${goalRevision}, ${triggerSignal},
      ${triggerCanvasId}, ${jobId}::uuid, ${outcome},
      ${reasonCode}, ${reasonDetail}, ${stateFingerprint}
    )`;

  if (isStaleRevision) {
    if (round.status === "active" && round.autopilot_enabled) {
      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: "goal_updated",
      });
    }
    return;
  }

  if (isFailed && round.status === "active") {
    const recentDecisions = await tx<Array<{
      goal_round_id: string;
      goal_revision: number;
      outcome: string;
      reason_code: string | null;
      reason_detail: string | null;
    }>>`
      SELECT
        goal_round_id::text AS goal_round_id,
        goal_revision,
        outcome,
        reason_code,
        reason_detail
      FROM project_autodispatch_decisions
      WHERE project_id = ${projectId}::uuid
        AND goal_round_id = ${goalRoundId}::uuid
        AND goal_revision = ${goalRevision}
      ORDER BY created_at DESC, id DESC
      LIMIT ${GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD}`;

    const circuit = evaluateConsecutiveSameErrorCircuit(recentDecisions, {
      goalRoundId,
      goalRevision,
      threshold: GOAL_DISPATCHER_SAME_ERROR_CIRCUIT_THRESHOLD,
    });
    if (circuit.tripped && circuit.detail) {
      await tx`
        UPDATE project_goal_rounds
        SET status = 'paused',
            autopilot_enabled = false,
            sleep_reason_code = 'no_progress_halted',
            sleep_reason_detail = ${circuit.detail},
            consecutive_no_progress = consecutive_no_progress + 1,
            updated_at = now()
        WHERE id = ${goalRoundId}::uuid AND status = 'active' AND revision = ${goalRevision}`;
      inc("deepsonar_goal_autopilot_circuit_trips_total", {
        error_code: circuit.errorCode ?? "UNKNOWN",
      });
      console.warn(
        `[goal-autopilot] 同错连续熔断触发 project=${projectId} round=${goalRoundId} rev=${goalRevision} error_code=${circuit.errorCode} count=${circuit.consecutiveFailures}`,
      );
      return;
    }
  }

  await tx`
    UPDATE project_goal_rounds
    SET consecutive_no_progress = consecutive_no_progress + 1,
        updated_at = now()
    WHERE id = ${goalRoundId}::uuid AND status = 'active' AND revision = ${goalRevision}`;
}
