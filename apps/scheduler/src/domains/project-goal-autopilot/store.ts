/**
 * ADR-0034: PostgreSQL persistence, read projections, and LISTEN/NOTIFY hooks
 * for project-goal-driven single-project automatic task dispatching.
 */

import {
  DEFAULT_MAX_DISPATCH_PER_WAKE,
  GOAL_DISPATCHER_ROLE_NAME,
  type AutodispatchDecisionOutcome,
  type AutodispatchTriggerSignal,
  type CreateProjectGoalRoundBody,
  type GoalRoundStatus,
  type GoalSleepReasonCode,
  type ProjectAutodispatchDecisionItem,
  type ProjectGoalAutopilotBlockerRef,
  type ProjectGoalAutopilotResponse,
  type ProjectGoalRoundItem,
  type PutProjectGoalBody,
} from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { rulesForProject } from "../../core.js";
import { hostDiskPressureStatus } from "../../host-disk.js";
import { openSandboxCreateCircuitStatus } from "../../opensandbox-create-circuit.js";
import { openSandboxServerStatus } from "../../opensandbox-health.js";
import { openSandboxUploadCircuitStatus } from "../../opensandbox-upload-circuit.js";
import { readTaskExecutionControl } from "../../task-execution-control.js";
import { readPlatformClaimsControl } from "../platform-claims/store.js";
import {
  clampMaxDispatchPerWake,
  computeProjectSlotBreakdown,
  computeProjectStateFingerprint,
  deriveProjectGoalUiMode,
  type CanvasAutopilotClassification,
  type CanvasSlotInput,
} from "./slot-model.js";

export const GOAL_AUTOPILOT_NOTIFY_CHANNEL = "deepsonar_goal_autopilot";

export interface GoalRoundRow {
  id: string;
  project_id: string;
  round_number: number;
  revision: number;
  goal_text: string;
  max_dispatch_per_wake: number;
  status: GoalRoundStatus;
  autopilot_enabled: boolean;
  sleep_reason_code: GoalSleepReasonCode | null;
  sleep_reason_detail: string | null;
  sleep_state_fingerprint: string | null;
  consecutive_no_progress: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface AutodispatchDecisionRow {
  id: string;
  project_id: string;
  goal_round_id: string;
  goal_revision: number;
  trigger_signal: AutodispatchTriggerSignal;
  trigger_canvas_id: string | null;
  decision_job_id: string | null;
  outcome: AutodispatchDecisionOutcome;
  reason_code: string | null;
  reason_detail: string | null;
  state_fingerprint: string | null;
  dispatched_canvas_ids: string[] | null;
  created_at: string | Date;
}

export interface PlatformBlockerStatus {
  active: boolean;
  cause_code: string | null;
  cause_label: string | null;
  detail: string | null;
}

export interface ProjectAutopilotSnapshot {
  projectId: string;
  projectName: string;
  projectActive: boolean;
  currentRound: GoalRoundRow | null;
  pastRounds: GoalRoundRow[];
  decisions: AutodispatchDecisionRow[];
  slots: ProjectGoalAutopilotResponse["slots"];
  classifiedCanvases: Array<{ canvas: CanvasSlotInput; classification: CanvasAutopilotClassification }>;
  inFlightDecisionJobId: string | null;
  platformBlocker: PlatformBlockerStatus;
  waitingHumanTasks: ProjectGoalAutopilotBlockerRef[];
  waitingHumanJobIds: string[];
  latestHumanReplyAt: string | null;
  latestAssetVersionAt: string | null;
  stateFingerprint: string | null;
  lastDecisionAtMs: number | null;
}

export class GoalAutopilotConflictError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "GoalAutopilotConflictError";
  }
}

export function serializeGoalRound(row: GoalRoundRow): ProjectGoalRoundItem {
  return {
    id: row.id,
    project_id: row.project_id,
    round_number: Number(row.round_number),
    revision: Number(row.revision),
    goal_text: row.goal_text,
    max_dispatch_per_wake: clampMaxDispatchPerWake(Number(row.max_dispatch_per_wake)),
    status: row.status,
    autopilot_enabled: Boolean(row.autopilot_enabled),
    sleep_reason_code: row.sleep_reason_code ?? null,
    sleep_reason_detail: row.sleep_reason_detail ?? null,
    consecutive_no_progress: Number(row.consecutive_no_progress ?? 0),
    created_by: row.created_by ?? null,
    updated_by: row.updated_by ?? null,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

export function serializeDecision(row: AutodispatchDecisionRow): ProjectAutodispatchDecisionItem {
  return {
    id: row.id,
    project_id: row.project_id,
    goal_round_id: row.goal_round_id,
    goal_revision: Number(row.goal_revision),
    trigger_signal: row.trigger_signal,
    trigger_canvas_id: row.trigger_canvas_id ?? null,
    decision_job_id: row.decision_job_id ?? null,
    outcome: row.outcome,
    reason_code: row.reason_code ?? null,
    reason_detail: row.reason_detail ?? null,
    dispatched_canvas_ids: Array.isArray(row.dispatched_canvas_ids) ? row.dispatched_canvas_ids : [],
    created_at: new Date(row.created_at).toISOString(),
  };
}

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

export async function notifyAllActiveAutopilotProjects(
  db: typeof sql,
  signal: AutodispatchTriggerSignal,
): Promise<void> {
  try {
    const rows = await db<{ project_id: string }[]>`
      SELECT project_id::text AS project_id
      FROM project_goal_rounds
      WHERE status = 'active' AND autopilot_enabled = true`;
    for (const row of rows) {
      await notifyProjectGoalAutopilot(db, { projectId: row.project_id, signal });
    }
  } catch {
    // Best-effort broadcast.
  }
}

export async function readPlatformBlockerStatus(db: typeof sql): Promise<PlatformBlockerStatus> {
  const claims = await readPlatformClaimsControl(db);
  if (claims.paused) {
    return {
      active: true,
      cause_code: claims.missing ? "platform_state_missing" : "platform_claims_paused",
      cause_label: "平台认领已暂停",
      detail: claims.reason
        ? `平台全局认领已暂停（${claims.reason}），自动补位已挂起，恢复后自动继续。`
        : "平台全局认领已暂停，自动补位已挂起，恢复后自动继续。",
    };
  }

  const disk = hostDiskPressureStatus();
  if (disk.level === "error") {
    return {
      active: true,
      cause_code: "host_disk_pressure",
      cause_label: "宿主机磁盘告警",
      detail: "宿主机磁盘空间不足，自动补位已挂起。",
    };
  }

  const osHealth = openSandboxServerStatus();
  if (osHealth.level === "error" || osHealth.level === "unconfigured") {
    return {
      active: true,
      cause_code: "opensandbox_unhealthy",
      cause_label: "沙箱服务不可用",
      detail: osHealth.error ? `沙箱服务异常：${osHealth.error}` : "沙箱服务当前不可用，自动补位已挂起。",
    };
  }

  const createCircuit = openSandboxCreateCircuitStatus();
  if (createCircuit.state === "open") {
    return {
      active: true,
      cause_code: "opensandbox_create_circuit_open",
      cause_label: "沙箱创建熔断",
      detail: createCircuit.lastTripReason
        ? `沙箱创建触发熔断（${createCircuit.lastTripReason}），自动补位已挂起。`
        : "沙箱创建触发熔断，自动补位已挂起。",
    };
  }

  const uploadCircuit = openSandboxUploadCircuitStatus();
  if (uploadCircuit.state === "open") {
    return {
      active: true,
      cause_code: "opensandbox_upload_circuit_open",
      cause_label: "沙箱上传熔断",
      detail: uploadCircuit.lastTripReason
        ? `沙箱上传触发熔断（${uploadCircuit.lastTripReason}），自动补位已挂起。`
        : "沙箱上传触发熔断，自动补位已挂起。",
    };
  }

  return { active: false, cause_code: null, cause_label: null, detail: null };
}

export async function readProjectAutopilotSnapshot(
  db: typeof sql,
  projectId: string,
): Promise<ProjectAutopilotSnapshot | null> {
  const [project] = await db<{ id: string; name: string; status: string }[]>`
    SELECT id::text AS id, name, status
    FROM projects
    WHERE id = ${projectId}::uuid`;
  if (!project) return null;

  const [
    rules,
    rounds,
    decisions,
    canvasRows,
    inFlightJobs,
    platformBlocker,
    waitingHumanRows,
    latestReplyRow,
    latestAssetRow,
  ] = await Promise.all([
    rulesForProject(db, projectId),
    db<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE project_id = ${projectId}::uuid
      ORDER BY round_number DESC
      LIMIT 12`,
    db<AutodispatchDecisionRow[]>`
      SELECT * FROM project_autodispatch_decisions
      WHERE project_id = ${projectId}::uuid
      ORDER BY created_at DESC, id DESC
      LIMIT 20`,
    db<Array<{
      id: string;
      title: string;
      status: string;
      target_json: Record<string, unknown> | null;
      updated_at: string | Date;
      root_status: string | null;
      report_status: string | null;
      job_count: number;
      real_execution_jobs: number;
      waiting_human_jobs: number;
      recovery_waiting_jobs: number;
      active_report_jobs: number;
      last_job_status: string | null;
    }>>`
      SELECT
        c.id::text AS id,
        c.title,
        c.status,
        c.target_json,
        COALESCE(
          GREATEST(
            c.created_at,
            COALESCE((SELECT MAX(COALESCE(j.finished_at, j.started_at, j.claimed_at, j.created_at)) FROM jobs j WHERE j.canvas_id = c.id), c.created_at),
            COALESCE((SELECT MAX(n.updated_at) FROM canvas_nodes n WHERE n.canvas_id = c.id), c.created_at)
          ),
          c.created_at
        ) AS updated_at,
        (SELECT n.status FROM canvas_nodes n WHERE n.canvas_id = c.id AND n.node_type = 'root' ORDER BY n.updated_at DESC LIMIT 1) AS root_status,
        (SELECT n.status FROM canvas_nodes n WHERE n.canvas_id = c.id AND n.node_type = 'report' ORDER BY n.updated_at DESC LIMIT 1) AS report_status,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id) AS job_count,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id AND j.status IN ('pending','claimed','provisioning','running')) AS real_execution_jobs,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id AND j.status = 'waiting_human'
          AND EXISTS (SELECT 1 FROM human_requests hr WHERE hr.job_id = j.id AND hr.status = 'open')) AS waiting_human_jobs,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id AND j.status = 'waiting_human'
          AND NOT EXISTS (SELECT 1 FROM human_requests hr WHERE hr.job_id = j.id AND hr.status = 'open')) AS recovery_waiting_jobs,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id AND j.type = 'report' AND j.status IN ('pending','claimed','provisioning','running')) AS active_report_jobs,
        (SELECT j.status FROM jobs j WHERE j.canvas_id = c.id ORDER BY j.created_at DESC LIMIT 1) AS last_job_status
      FROM canvases c
      WHERE c.project_id = ${projectId}::uuid
      ORDER BY c.created_at DESC`,
    db<{ id: string }[]>`
      SELECT id::text AS id
      FROM jobs
      WHERE project_id = ${projectId}::uuid
        AND type = ${GOAL_DISPATCHER_ROLE_NAME}
        AND status IN ('pending','claimed','provisioning','running')
      ORDER BY created_at DESC
      LIMIT 1`,
    readPlatformBlockerStatus(db),
    db<Array<{ job_id: string; canvas_id: string | null; canvas_title: string | null; reason: string | null }>>`
      SELECT
        j.id::text AS job_id,
        j.canvas_id::text AS canvas_id,
        c.title AS canvas_title,
        hr.payload_json->>'reason' AS reason
      FROM jobs j
      JOIN LATERAL (
        SELECT payload_json
        FROM human_requests
        WHERE job_id = j.id AND status = 'open'
        ORDER BY created_at DESC
        LIMIT 1
      ) hr ON true
      LEFT JOIN canvases c ON c.id = j.canvas_id
      WHERE j.project_id = ${projectId}::uuid
        AND j.status = 'waiting_human'
      ORDER BY j.created_at DESC
      LIMIT 20`,
    db<{ latest_at: string | Date | null }[]>`
      SELECT MAX(hm.planned_at) AS latest_at
      FROM human_messages hm
      JOIN canvases c ON c.id = hm.canvas_id
      WHERE c.project_id = ${projectId}::uuid`,
    db<{ latest_at: string | Date | null }[]>`
      SELECT MAX(v.created_at) AS latest_at
      FROM shared_asset_versions v
      JOIN shared_assets a ON a.id = v.asset_id
      WHERE a.project_id = ${projectId}::uuid AND a.status = 'active'`,
  ]);

  const currentRound = rounds[0] ?? null;
  const pastRounds = rounds.slice(1);

  const slotInputs: CanvasSlotInput[] = canvasRows.map((row) => {
    const execControl = readTaskExecutionControl(row.target_json);
    const scheduleObj = row.target_json && typeof row.target_json === "object" && !Array.isArray(row.target_json)
      ? (row.target_json.schedule as { start_at?: unknown } | undefined)
      : undefined;
    const scheduledStartAt = typeof scheduleObj?.start_at === "string" && scheduleObj.start_at.trim()
      ? scheduleObj.start_at.trim()
      : null;
    return {
      id: row.id,
      title: row.title,
      canvas_status: row.status,
      root_status: row.root_status ?? null,
      report_status: row.report_status ?? null,
      paused: execControl.paused,
      scheduled_start_at: scheduledStartAt,
      job_count: Number(row.job_count ?? 0),
      real_execution_jobs: Number(row.real_execution_jobs ?? 0),
      waiting_human_jobs: Number(row.waiting_human_jobs ?? 0),
      recovery_waiting_jobs: Number(row.recovery_waiting_jobs ?? 0),
      active_report_jobs: Number(row.active_report_jobs ?? 0),
      last_job_status: row.last_job_status ?? null,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  });

  const { slots, classified } = computeProjectSlotBreakdown(rules.maxConcurrentJobs, slotInputs);
  const waitingHumanJobIds = waitingHumanRows.map((r) => r.job_id);
  const waitingHumanTasks: ProjectGoalAutopilotBlockerRef[] = [];
  const seenWaitingCanvas = new Set<string>();
  for (const row of waitingHumanRows) {
    if (!row.canvas_id || seenWaitingCanvas.has(row.canvas_id)) continue;
    seenWaitingCanvas.add(row.canvas_id);
    waitingHumanTasks.push({
      canvas_id: row.canvas_id,
      title: row.canvas_title ?? "等待人工任务",
      reason: (row.reason ?? "等待人工提供输入或确认").slice(0, 240),
    });
  }

  const latestHumanReplyAt = latestReplyRow[0]?.latest_at
    ? new Date(latestReplyRow[0].latest_at).toISOString()
    : null;
  const latestAssetVersionAt = latestAssetRow[0]?.latest_at
    ? new Date(latestAssetRow[0].latest_at).toISOString()
    : null;

  const stateFingerprint = currentRound
    ? computeProjectStateFingerprint({
        goalRoundId: currentRound.id,
        goalRevision: Number(currentRound.revision),
        maxDispatchPerWake: clampMaxDispatchPerWake(Number(currentRound.max_dispatch_per_wake)),
        canvases: classified.map(({ canvas, classification }) => ({
          id: canvas.id,
          lifecycle: classification.lifecycle,
          root_status: canvas.root_status,
          updated_at: canvas.updated_at,
        })),
        waitingHumanJobIds,
        latestHumanReplyAt,
        latestAssetVersionAt,
        platformBlockerCode: platformBlocker.active ? platformBlocker.cause_code : null,
      })
    : null;

  const lastEffectiveDecision = decisions.find(
    (d) => !(
      d.outcome === "skipped_no_change"
      && (d.reason_code === "stale_state_fingerprint" || d.reason_code === "stale_goal_revision")
    ),
  ) ?? null;
  const lastDecisionAtMs = lastEffectiveDecision ? new Date(lastEffectiveDecision.created_at).getTime() : null;

  return {
    projectId: project.id,
    projectName: project.name,
    projectActive: project.status === "active",
    currentRound,
    pastRounds,
    decisions,
    slots,
    classifiedCanvases: classified,
    inFlightDecisionJobId: inFlightJobs[0]?.id ?? null,
    platformBlocker,
    waitingHumanTasks,
    waitingHumanJobIds,
    latestHumanReplyAt,
    latestAssetVersionAt,
    stateFingerprint,
    lastDecisionAtMs,
  };
}

export async function readProjectGoalAutopilotView(
  db: typeof sql,
  projectId: string,
): Promise<ProjectGoalAutopilotResponse | null> {
  const snapshot = await readProjectAutopilotSnapshot(db, projectId);
  if (!snapshot) return null;

  const currentRound = snapshot.currentRound ? serializeGoalRound(snapshot.currentRound) : null;
  const serializedDecisions = snapshot.decisions.map(serializeDecision);

  const uiMode = deriveProjectGoalUiMode({
    currentRound,
    platformBlockerActive: snapshot.platformBlocker.active,
    waitingHumanCount: snapshot.slots.waiting_human_count,
    runningCount: snapshot.slots.running_count,
  });

  return {
    project_id: snapshot.projectId,
    ui_mode: uiMode,
    current_round: currentRound,
    slots: snapshot.slots,
    in_flight_decision_job_id: snapshot.inFlightDecisionJobId,
    platform_blocker: snapshot.platformBlocker,
    waiting_human_tasks: snapshot.waitingHumanTasks,
    latest_decision: serializedDecisions[0] ?? null,
    decisions: serializedDecisions,
    past_rounds: snapshot.pastRounds.map(serializeGoalRound),
  };
}

export async function upsertProjectGoal(
  db: typeof sql,
  projectId: string,
  body: PutProjectGoalBody,
  actor: string,
): Promise<{ round: GoalRoundRow; created: boolean }> {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [project] = await tx<{ id: string; status: string }[]>`
      SELECT id::text AS id, status FROM projects WHERE id = ${projectId}::uuid FOR SHARE`;
    if (!project) {
      throw new GoalAutopilotConflictError(404, "PROJECT_NOT_FOUND", "project not found");
    }
    if (project.status !== "active") {
      throw new GoalAutopilotConflictError(409, "PROJECT_ARCHIVED", "项目已归档，不得修改目标。");
    }

    const [latest] = await tx<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE project_id = ${projectId}::uuid
      ORDER BY round_number DESC
      LIMIT 1
      FOR UPDATE`;

    if (latest && latest.status === "achieved") {
      throw new GoalAutopilotConflictError(
        409,
        "GOAL_ROUND_ACHIEVED",
        "当前轮次目标已达成，请开启下一轮目标。",
      );
    }

    if (!latest || latest.status === "superseded") {
      const nextRoundNumber = latest ? Number(latest.round_number) + 1 : 1;
      const maxDispatch = body.max_dispatch_per_wake === undefined
        ? DEFAULT_MAX_DISPATCH_PER_WAKE
        : clampMaxDispatchPerWake(body.max_dispatch_per_wake);

      const [created] = await tx<GoalRoundRow[]>`
        INSERT INTO project_goal_rounds (
          project_id, round_number, revision, goal_text, max_dispatch_per_wake,
          status, autopilot_enabled, created_by, updated_by
        ) VALUES (
          ${projectId}::uuid, ${nextRoundNumber}, 1, ${body.goal_text}, ${maxDispatch},
          'active', true, ${actor}, ${actor}
        )
        RETURNING *`;
      await tx`
        INSERT INTO project_goal_revisions (
          project_id, goal_round_id, revision, goal_text, max_dispatch_per_wake, changed_by
        ) VALUES (
          ${projectId}::uuid, ${created.id}::uuid, 1, ${created.goal_text}, ${maxDispatch}, ${actor}
        )`;
      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: "goal_updated",
      });
      return { round: created, created: true };
    }

    const nextRevision = Number(latest.revision) + 1;
    const nextMaxDispatch = body.max_dispatch_per_wake === undefined
      ? clampMaxDispatchPerWake(Number(latest.max_dispatch_per_wake))
      : clampMaxDispatchPerWake(body.max_dispatch_per_wake);

    const [updated] = await tx<GoalRoundRow[]>`
      UPDATE project_goal_rounds
      SET revision = ${nextRevision},
          goal_text = ${body.goal_text},
          max_dispatch_per_wake = ${nextMaxDispatch},
          sleep_reason_code = CASE WHEN status = 'paused' THEN sleep_reason_code ELSE NULL END,
          sleep_reason_detail = CASE WHEN status = 'paused' THEN sleep_reason_detail ELSE NULL END,
          sleep_state_fingerprint = NULL,
          consecutive_no_progress = 0,
          updated_by = ${actor},
          updated_at = now()
      WHERE id = ${latest.id}::uuid
      RETURNING *`;

    await tx`
      INSERT INTO project_goal_revisions (
        project_id, goal_round_id, revision, goal_text, max_dispatch_per_wake, changed_by
      ) VALUES (
        ${projectId}::uuid, ${updated.id}::uuid, ${nextRevision}, ${updated.goal_text}, ${nextMaxDispatch}, ${actor}
      )`;

    if (updated.status === "active" && updated.autopilot_enabled) {
      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: "goal_updated",
      });
    }
    return { round: updated, created: false };
  });
}

export async function startNextGoalRound(
  db: typeof sql,
  projectId: string,
  body: CreateProjectGoalRoundBody,
  actor: string,
): Promise<GoalRoundRow> {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [project] = await tx<{ id: string; status: string }[]>`
      SELECT id::text AS id, status FROM projects WHERE id = ${projectId}::uuid FOR SHARE`;
    if (!project) {
      throw new GoalAutopilotConflictError(404, "PROJECT_NOT_FOUND", "project not found");
    }
    if (project.status !== "active") {
      throw new GoalAutopilotConflictError(409, "PROJECT_ARCHIVED", "项目已归档，不得开启新轮次目标。");
    }

    const existing = await tx<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE project_id = ${projectId}::uuid
      ORDER BY round_number DESC
      FOR UPDATE`;

    const maxRound = existing.length > 0 ? Number(existing[0].round_number) : 0;
    // Mark any currently active/paused round as superseded; preserve achieved rounds intact.
    await tx`
      UPDATE project_goal_rounds
      SET status = 'superseded',
          autopilot_enabled = false,
          updated_by = ${actor},
          updated_at = now()
      WHERE project_id = ${projectId}::uuid
        AND status IN ('active', 'paused')`;

    const maxDispatch = body.max_dispatch_per_wake === undefined
      ? DEFAULT_MAX_DISPATCH_PER_WAKE
      : clampMaxDispatchPerWake(body.max_dispatch_per_wake);

    const [created] = await tx<GoalRoundRow[]>`
      INSERT INTO project_goal_rounds (
        project_id, round_number, revision, goal_text, max_dispatch_per_wake,
        status, autopilot_enabled, created_by, updated_by
      ) VALUES (
        ${projectId}::uuid, ${maxRound + 1}, 1, ${body.goal_text}, ${maxDispatch},
        'active', true, ${actor}, ${actor}
      )
      RETURNING *`;

    await tx`
      INSERT INTO project_goal_revisions (
        project_id, goal_round_id, revision, goal_text, max_dispatch_per_wake, changed_by
      ) VALUES (
        ${projectId}::uuid, ${created.id}::uuid, 1, ${created.goal_text}, ${maxDispatch}, ${actor}
      )`;

    await notifyProjectGoalAutopilotInTx(tx, {
      projectId,
      signal: "goal_round_started",
    });
    return created;
  });
}

export async function updateProjectGoalState(
  db: typeof sql,
  projectId: string,
  action: "pause" | "resume" | "recheck",
  actor: string,
): Promise<GoalRoundRow> {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [project] = await tx<{ id: string; status: string }[]>`
      SELECT id::text AS id, status FROM projects WHERE id = ${projectId}::uuid FOR SHARE`;
    if (!project) {
      throw new GoalAutopilotConflictError(404, "PROJECT_NOT_FOUND", "project not found");
    }
    if (project.status !== "active" && action !== "pause") {
      throw new GoalAutopilotConflictError(409, "PROJECT_ARCHIVED", "项目已归档，不得恢复或重评自动推进。");
    }

    const [current] = await tx<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE project_id = ${projectId}::uuid
      ORDER BY round_number DESC
      LIMIT 1
      FOR UPDATE`;

    if (!current) {
      throw new GoalAutopilotConflictError(404, "GOAL_NOT_SET", "当前项目尚未设定目标。");
    }
    if (current.status === "achieved" || current.status === "superseded") {
      throw new GoalAutopilotConflictError(409, "GOAL_ROUND_CLOSED", "当前轮次已结束，请开启下一轮目标。");
    }

    if (action === "pause") {
      const [updated] = await tx<GoalRoundRow[]>`
        UPDATE project_goal_rounds
        SET status = 'paused',
            autopilot_enabled = false,
            sleep_reason_code = 'user_paused',
            sleep_reason_detail = '已暂停自动推进，在途任务继续运行。',
            updated_by = ${actor},
            updated_at = now()
        WHERE id = ${current.id}::uuid
        RETURNING *`;
      return updated;
    }

    // Both "resume" and "recheck" wake the current active/paused round cleanly.
    const [updated] = await tx<GoalRoundRow[]>`
      UPDATE project_goal_rounds
      SET status = 'active',
          autopilot_enabled = true,
          sleep_reason_code = NULL,
          sleep_reason_detail = NULL,
          sleep_state_fingerprint = NULL,
          consecutive_no_progress = 0,
          updated_by = ${actor},
          updated_at = now()
      WHERE id = ${current.id}::uuid
      RETURNING *`;

    await notifyProjectGoalAutopilotInTx(tx, {
      projectId,
      signal: "manual_recheck",
    });
    return updated;
  });
}
