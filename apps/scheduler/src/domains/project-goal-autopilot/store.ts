/**
 * ADR-0034: PostgreSQL persistence, read projections, and LISTEN/NOTIFY hooks
 * for project-goal-driven single-project automatic task dispatching.
 */

import {
  AUTODISPATCH_TRIGGER_SIGNALS,
  DEFAULT_MAX_CONCURRENT_TASKS,
  GOAL_DISPATCHER_ROLE_NAME,
  GOAL_DISPATCHER_TRIGGER_SOURCE,
  IN_FLIGHT_DECISION_JOB_STATUSES,
  type AutodispatchDecisionOutcome,
  type AutodispatchTriggerSignal,
  type CreateProjectGoalMessageBody,
  type CreateProjectGoalRoundBody,
  type GoalRoundStatus,
  type GoalSleepReasonCode,
  type InFlightDecisionJobStatus,
  type ProjectAutodispatchDecisionItem,
  type ProjectGoalAutopilotBlockerRef,
  type ProjectGoalAutopilotResponse,
  type ProjectGoalDispatchedTaskRef,
  type ProjectGoalInFlightDecisionJob,
  type ProjectGoalMessageItem,
  type ProjectGoalRecentDecisionJob,
  type ProjectGoalRoundItem,
  type PutProjectGoalBody,
} from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { strictUnsettledEffectConditionSql } from "../job-attempt/effect-status-predicates.js";
import { hostDiskPressureStatus } from "../../host-disk.js";
import { openSandboxCreateCircuitStatus } from "../../opensandbox-create-circuit.js";
import { openSandboxServerStatus } from "../../opensandbox-health.js";
import { openSandboxUploadCircuitStatus } from "../../opensandbox-upload-circuit.js";
import { readTaskExecutionControl } from "../../task-execution-control.js";
import { frozenCanvasAllowEgress } from "../role-runtime-snapshot/sandbox-limits.js";
import { readPlatformClaimsControl } from "../platform-claims/store.js";
import { queryProjectFindingsSummary } from "./findings-summary.js";
import {
  clampMaxConcurrentTasks,
  computeProjectSlotBreakdown,
  computeProjectStateFingerprint,
  deriveProjectGoalUiMode,
  type CanvasAutopilotClassification,
  type CanvasSlotInput,
} from "./slot-model.js";

import {
  GOAL_AUTOPILOT_NOTIFY_CHANNEL,
  notifyProjectGoalAutopilot,
  notifyProjectGoalAutopilotInTx,
} from "./terminal.js";
import { GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE } from "./circuit-breaker.js";
export {
  GOAL_AUTOPILOT_NOTIFY_CHANNEL,
  notifyProjectGoalAutopilot,
  notifyProjectGoalAutopilotInTx,
};

export interface GoalRoundRow {
  id: string;
  project_id: string;
  round_number: number;
  revision: number;
  goal_text: string;
  max_concurrent_tasks: number;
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
  decision_job_status?: string | null;
  decision_job_started_at?: string | Date | null;
  decision_job_finished_at?: string | Date | null;
  decision_job_error?: string | null;
  outcome: AutodispatchDecisionOutcome;
  reason_code: string | null;
  reason_detail: string | null;
  state_fingerprint: string | null;
  dispatched_canvas_ids: string[] | null;
  created_at: string | Date;
}

export interface InFlightDecisionJobRow {
  id: string;
  status: string;
  goal_round_id: string | null;
  goal_revision: number | null;
  trigger_signal: string | null;
  agent_cli: string | null;
  model: string | null;
  created_at: string | Date;
  claimed_at: string | Date | null;
  started_at: string | Date | null;
  heartbeat_at: string | Date | null;
  latest_event_type: string | null;
  latest_event_message: string | null;
  latest_event_at: string | Date | null;
}

export interface RecentDecisionJobRow {
  id: string;
  status: string;
  goal_round_id: string | null;
  goal_revision: number | null;
  trigger_signal: string | null;
  error: string | null;
  created_at: string | Date;
  started_at: string | Date | null;
  finished_at: string | Date | null;
}

export interface GoalMessageRow {
  id: string;
  project_id: string;
  goal_round_id: string;
  goal_revision: number;
  body: string;
  sent_by: string | null;
  created_at: string | Date;
}

export interface PlatformBlockerStatus {
  active: boolean;
  cause_code: string | null;
  cause_label: string | null;
  detail: string | null;
}

export interface WaitingHumanTaskDetail {
  canvas_id: string;
  title: string;
  reason: string;
  subject: string | null;
  trigger_source: string | null;
  dispatched_by_goal_autopilot: boolean;
  same_goal_round: boolean;
  only_authorization_blockers: boolean;
  has_human_messages: boolean;
  has_confirmed_findings: boolean;
  frozen_allow_egress: boolean | null;
  supersede_count: number;
  supersede_root_canvas_id: string;
  bound_shared_asset_version_ids: string[];
  has_unsettled_effects: boolean;
}

export interface ProjectAutopilotSnapshot {
  projectId: string;
  projectName: string;
  projectActive: boolean;
  projectAllowEgress?: boolean;
  currentRound: GoalRoundRow | null;
  pastRounds: GoalRoundRow[];
  decisions: AutodispatchDecisionRow[];
  currentRoundMessages: GoalMessageRow[];
  canvasTitleById: Map<string, string>;
  slots: ProjectGoalAutopilotResponse["slots"];
  classifiedCanvases: Array<{ canvas: CanvasSlotInput; classification: CanvasAutopilotClassification }>;
  inFlightDecisionJobId: string | null;
  inFlightDecisionJob: ProjectGoalInFlightDecisionJob | null;
  latestDecisionJob: ProjectGoalRecentDecisionJob | null;
  platformBlocker: PlatformBlockerStatus;
  waitingHumanTasks: ProjectGoalAutopilotBlockerRef[];
  waitingHumanDetails?: WaitingHumanTaskDetail[];
  waitingHumanJobIds: string[];
  latestHumanReplyAt: string | null;
  latestAssetVersionAt: string | null;
  reusableAssetVersionDigest?: string | null;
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
    max_concurrent_tasks: clampMaxConcurrentTasks(Number(row.max_concurrent_tasks)),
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

const VALID_TRIGGER_SIGNALS = new Set<string>(AUTODISPATCH_TRIGGER_SIGNALS);
const VALID_IN_FLIGHT_STATUSES = new Set<string>(IN_FLIGHT_DECISION_JOB_STATUSES);

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function clipText(value: string | null | undefined, max = 240): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function parseTriggerSignal(value: string | null | undefined): AutodispatchTriggerSignal | null {
  if (!value || !VALID_TRIGGER_SIGNALS.has(value)) return null;
  return value as AutodispatchTriggerSignal;
}

function parseInFlightStatus(value: string | null | undefined): InFlightDecisionJobStatus {
  if (value && VALID_IN_FLIGHT_STATUSES.has(value)) {
    return value as InFlightDecisionJobStatus;
  }
  return "pending";
}

export function serializeInFlightDecisionJob(row: InFlightDecisionJobRow): ProjectGoalInFlightDecisionJob {
  return {
    id: row.id,
    status: parseInFlightStatus(row.status),
    goal_round_id: row.goal_round_id ?? null,
    goal_revision: row.goal_revision != null && Number.isFinite(Number(row.goal_revision)) ? Number(row.goal_revision) : null,
    trigger_signal: parseTriggerSignal(row.trigger_signal),
    agent_cli: clipText(row.agent_cli, 64),
    model: clipText(row.model, 120),
    created_at: new Date(row.created_at).toISOString(),
    claimed_at: toIsoOrNull(row.claimed_at),
    started_at: toIsoOrNull(row.started_at),
    heartbeat_at: toIsoOrNull(row.heartbeat_at),
    latest_event_type: clipText(row.latest_event_type, 64),
    latest_event_message: clipText(row.latest_event_message, 240),
    latest_event_at: toIsoOrNull(row.latest_event_at),
  };
}

export function serializeRecentDecisionJob(row: RecentDecisionJobRow): ProjectGoalRecentDecisionJob {
  return {
    id: row.id,
    status: row.status,
    goal_round_id: row.goal_round_id ?? null,
    goal_revision: row.goal_revision != null && Number.isFinite(Number(row.goal_revision)) ? Number(row.goal_revision) : null,
    trigger_signal: parseTriggerSignal(row.trigger_signal),
    error: clipText(row.error, 240),
    created_at: new Date(row.created_at).toISOString(),
    started_at: toIsoOrNull(row.started_at),
    finished_at: toIsoOrNull(row.finished_at),
  };
}

export function serializeGoalMessage(row: GoalMessageRow): ProjectGoalMessageItem {
  return {
    id: row.id,
    project_id: row.project_id,
    goal_round_id: row.goal_round_id,
    goal_revision: Number(row.goal_revision),
    body: row.body,
    sent_by: row.sent_by ?? null,
    created_at: new Date(row.created_at).toISOString(),
  };
}

export function serializeDecision(
  row: AutodispatchDecisionRow,
  canvasTitleById?: ReadonlyMap<string, string>,
): ProjectAutodispatchDecisionItem {
  const dispatchedCanvasIds = Array.isArray(row.dispatched_canvas_ids) ? row.dispatched_canvas_ids : [];
  const dispatchedTasks: ProjectGoalDispatchedTaskRef[] = dispatchedCanvasIds.map((canvasId) => ({
    canvas_id: canvasId,
    title: canvasTitleById?.get(canvasId)?.trim() || `任务 ${canvasId.slice(0, 8)}`,
  }));
  return {
    id: row.id,
    project_id: row.project_id,
    goal_round_id: row.goal_round_id,
    goal_revision: Number(row.goal_revision),
    trigger_signal: row.trigger_signal,
    trigger_canvas_id: row.trigger_canvas_id ?? null,
    decision_job_id: row.decision_job_id ?? null,
    decision_job_status: row.decision_job_status ?? null,
    decision_job_started_at: toIsoOrNull(row.decision_job_started_at),
    decision_job_finished_at: toIsoOrNull(row.decision_job_finished_at),
    decision_job_error: clipText(row.decision_job_error, 240),
    outcome: row.outcome,
    reason_code: row.reason_code ?? null,
    reason_detail: row.reason_detail ?? null,
    dispatched_canvas_ids: dispatchedCanvasIds,
    dispatched_tasks: dispatchedTasks,
    created_at: new Date(row.created_at).toISOString(),
  };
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
        ? `平台全局认领已暂停（${claims.reason}），目标驱动已挂起，恢复后自动继续。`
        : "平台全局认领已暂停，目标驱动已挂起，恢复后自动继续。",
    };
  }

  const disk = hostDiskPressureStatus();
  if (disk.level === "error") {
    return {
      active: true,
      cause_code: "host_disk_pressure",
      cause_label: "宿主机磁盘告警",
      detail: "宿主机磁盘空间不足，目标驱动已挂起。",
    };
  }

  const osHealth = openSandboxServerStatus();
  if (osHealth.level === "error" || osHealth.level === "unconfigured") {
    return {
      active: true,
      cause_code: "opensandbox_unhealthy",
      cause_label: "沙箱服务不可用",
      detail: osHealth.error ? `沙箱服务异常：${osHealth.error}` : "沙箱服务当前不可用，目标驱动已挂起。",
    };
  }

  const createCircuit = openSandboxCreateCircuitStatus();
  if (createCircuit.state === "open") {
    return {
      active: true,
      cause_code: "opensandbox_create_circuit_open",
      cause_label: "沙箱创建熔断",
      detail: createCircuit.lastTripReason
        ? `沙箱创建触发熔断（${createCircuit.lastTripReason}），目标驱动已挂起。`
        : "沙箱创建触发熔断，目标驱动已挂起。",
    };
  }

  const uploadCircuit = openSandboxUploadCircuitStatus();
  if (uploadCircuit.state === "open") {
    return {
      active: true,
      cause_code: "opensandbox_upload_circuit_open",
      cause_label: "沙箱上传熔断",
      detail: uploadCircuit.lastTripReason
        ? `沙箱上传触发熔断（${uploadCircuit.lastTripReason}），目标驱动已挂起。`
        : "沙箱上传触发熔断，目标驱动已挂起。",
    };
  }

  return { active: false, cause_code: null, cause_label: null, detail: null };
}

export async function readProjectAutopilotSnapshot(
  db: typeof sql,
  projectId: string,
  audience: "dispatcher" | "view" = "dispatcher",
): Promise<ProjectAutopilotSnapshot | null> {
  const [project] = await db<{ id: string; name: string; status: string }[]>`
    SELECT id::text AS id, name, status
    FROM projects
    WHERE id = ${projectId}::uuid`;
  if (!project) return null;

  const [
    rounds,
    decisions,
    currentRoundMessages,
    canvasRows,
    inFlightJobs,
    latestDecisionJobs,
    platformBlocker,
    waitingHumanRows,
    latestReplyRow,
    latestAssetRow,
  ] = await Promise.all([
    db<GoalRoundRow[]>`
      SELECT * FROM project_goal_rounds
      WHERE project_id = ${projectId}::uuid
      ORDER BY round_number DESC
      LIMIT 12`,
    db<AutodispatchDecisionRow[]>`
      SELECT
        d.*,
        j.status AS decision_job_status,
        j.started_at AS decision_job_started_at,
        j.finished_at AS decision_job_finished_at,
        j.error AS decision_job_error
      FROM project_autodispatch_decisions d
      LEFT JOIN jobs j ON j.id = d.decision_job_id
      WHERE d.project_id = ${projectId}::uuid
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT 20`,
    db<GoalMessageRow[]>`
      SELECT
        m.id::text AS id,
        m.project_id::text AS project_id,
        m.goal_round_id::text AS goal_round_id,
        m.goal_revision,
        m.body,
        m.sent_by,
        m.created_at
      FROM project_goal_messages m
      WHERE m.project_id = ${projectId}::uuid
        AND m.goal_round_id = (
          SELECT r.id
          FROM project_goal_rounds r
          WHERE r.project_id = ${projectId}::uuid
          ORDER BY r.round_number DESC
          LIMIT 1
        )
      ORDER BY m.created_at DESC, m.id DESC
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
    db<InFlightDecisionJobRow[]>`
      SELECT
        j.id::text AS id,
        j.status,
        NULLIF(j.payload_json->>'goal_round_id', '') AS goal_round_id,
        CASE
          WHEN (j.payload_json->>'goal_revision') ~ '^[0-9]+$'
          THEN (j.payload_json->>'goal_revision')::int
          ELSE NULL
        END AS goal_revision,
        NULLIF(j.payload_json->>'trigger_signal', '') AS trigger_signal,
        NULLIF(j.agent_snapshot_json->>'agent_cli', '') AS agent_cli,
        NULLIF(j.agent_snapshot_json->>'model', '') AS model,
        j.created_at,
        j.claimed_at,
        j.started_at,
        j.heartbeat_at,
        ev.type AS latest_event_type,
        COALESCE(
          NULLIF(ev.payload_json->>'message', ''),
          NULLIF(ev.payload_json->>'summary', ''),
          NULLIF(ev.payload_json->>'title', ''),
          NULLIF(ev.payload_json->>'text', '')
        ) AS latest_event_message,
        ev.created_at AS latest_event_at
      FROM jobs j
      LEFT JOIN LATERAL (
        SELECT e.type, e.payload_json, e.created_at
        FROM events e
        WHERE e.job_id = j.id
        ORDER BY e.id DESC
        LIMIT 1
      ) ev ON true
      WHERE j.project_id = ${projectId}::uuid
        AND j.type = ${GOAL_DISPATCHER_ROLE_NAME}
        AND j.status IN ('pending','claimed','provisioning','running')
      ORDER BY j.created_at DESC
      LIMIT 1`,
    db<RecentDecisionJobRow[]>`
      SELECT
        j.id::text AS id,
        j.status,
        NULLIF(j.payload_json->>'goal_round_id', '') AS goal_round_id,
        CASE
          WHEN (j.payload_json->>'goal_revision') ~ '^[0-9]+$'
          THEN (j.payload_json->>'goal_revision')::int
          ELSE NULL
        END AS goal_revision,
        NULLIF(j.payload_json->>'trigger_signal', '') AS trigger_signal,
        j.error,
        j.created_at,
        j.started_at,
        j.finished_at
      FROM jobs j
      WHERE j.project_id = ${projectId}::uuid
        AND j.type = ${GOAL_DISPATCHER_ROLE_NAME}
      ORDER BY j.created_at DESC
      LIMIT 1`,
    readPlatformBlockerStatus(db),
    db<Array<{
      job_id: string;
      canvas_id: string | null;
      canvas_title: string | null;
      reason: string | null;
      subject: string | null;
      trigger_source: string | null;
      target_json: Record<string, unknown> | null;
      has_unsettled_effects: boolean;
      only_authorization_blockers: boolean;
      has_human_messages: boolean;
      has_confirmed_findings: boolean | null;
      bound_shared_asset_version_ids: string[] | null;
    }>>`
      SELECT
        j.id::text AS job_id,
        j.canvas_id::text AS canvas_id,
        c.title AS canvas_title,
        hr.payload_json->>'reason' AS reason,
        NULLIF(hr.payload_json->>'subject', '') AS subject,
        c.trigger_source,
        c.target_json,
        -- 取消会关闭整张画布的请求。任一等待作业缺少开放授权阻塞，或混有其他请求，都不得替换。
        NOT EXISTS (
          SELECT 1 FROM jobs w
          LEFT JOIN human_requests r ON r.job_id = w.id AND r.status IN ('open', 'answered')
          WHERE w.canvas_id = c.id AND w.status = 'waiting_human'
            AND (r.status = 'open' AND r.project_id = c.project_id AND r.canvas_id = c.id
              AND r.payload_json->'subject'->>'type' = 'platform_blocker'
              AND r.payload_json->'subject'->>'kind' = 'authorization') IS NOT TRUE
        ) AS only_authorization_blockers,
        EXISTS (SELECT 1 FROM human_messages m WHERE m.canvas_id = c.id) AS has_human_messages,
        ${audience === "dispatcher" ? db`EXISTS (
          SELECT 1 FROM findings f JOIN jobs fj ON fj.id = f.job_id
          WHERE fj.canvas_id = c.id AND f.verify_status = 'confirmed'
        )` : db`NULL::boolean`} AS has_confirmed_findings,
        EXISTS (
          SELECT 1
          FROM job_attempt_effects e
          JOIN jobs j2 ON j2.id = e.job_id
          WHERE j2.canvas_id = c.id
            AND ${strictUnsettledEffectConditionSql(db)}
        ) AS has_unsettled_effects,
        COALESCE(
          (
            SELECT ARRAY_AGG(DISTINCT jsav.version_id::text)
            FROM job_shared_asset_versions jsav
            JOIN jobs j3 ON j3.id = jsav.job_id
            WHERE j3.canvas_id = c.id
          ),
          ARRAY[]::text[]
        ) AS bound_shared_asset_version_ids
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
    db<{ latest_at: string | Date | null; version_digest: string | null }[]>`
      SELECT
        MAX(v.created_at) AS latest_at,
        CASE
          WHEN COUNT(*) > 0
          THEN encode(sha256(convert_to(string_agg(v.id::text, ',' ORDER BY v.id), 'UTF8')), 'hex')
          ELSE NULL
        END AS version_digest
      FROM shared_asset_versions v
      JOIN shared_assets a ON a.id = v.asset_id AND v.version = a.current_version
      WHERE a.project_id = ${projectId}::uuid
        AND a.scope_type = 'project'
        AND a.lifecycle = 'project_reusable'
        AND a.status = 'active'`,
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

  const effectiveTaskLimit = currentRound
    ? clampMaxConcurrentTasks(Number(currentRound.max_concurrent_tasks))
    : DEFAULT_MAX_CONCURRENT_TASKS;
  const { slots, classified } = computeProjectSlotBreakdown(effectiveTaskLimit, slotInputs);
  const waitingHumanJobIds = waitingHumanRows.map((r) => r.job_id);
  const lineageReplacementCounts = new Map<string, number>();
  for (const row of canvasRows) {
    const target = row.target_json && typeof row.target_json === "object" && !Array.isArray(row.target_json)
      ? row.target_json
      : null;
    const origin = target && typeof target.goal_autopilot_origin === "object" && target.goal_autopilot_origin && !Array.isArray(target.goal_autopilot_origin)
      ? (target.goal_autopilot_origin as Record<string, unknown>)
      : null;
    const rootId = typeof origin?.supersede_root_canvas_id === "string" && origin.supersede_root_canvas_id.trim()
      ? origin.supersede_root_canvas_id.trim()
      : null;
    if (rootId && rootId !== row.id) {
      lineageReplacementCounts.set(rootId, (lineageReplacementCounts.get(rootId) ?? 0) + 1);
    }
  }
  const waitingHumanTasks: ProjectGoalAutopilotBlockerRef[] = [];
  const waitingHumanDetails: WaitingHumanTaskDetail[] = [];
  const seenWaitingCanvas = new Set<string>();
  for (const row of waitingHumanRows) {
    if (!row.canvas_id || seenWaitingCanvas.has(row.canvas_id)) continue;
    seenWaitingCanvas.add(row.canvas_id);
    const title = row.canvas_title ?? "等待人工任务";
    const reason = (row.reason ?? "等待人工提供输入或确认").slice(0, 240);
    waitingHumanTasks.push({
      canvas_id: row.canvas_id,
      title,
      reason,
    });
    // 只读视图不查询自愈所需的发现状态，也不产生可执行的资格明细。
    if (row.has_confirmed_findings === null) continue;
    const target = row.target_json && typeof row.target_json === "object" && !Array.isArray(row.target_json)
      ? row.target_json
      : null;
    const origin = target && typeof target.goal_autopilot_origin === "object" && target.goal_autopilot_origin && !Array.isArray(target.goal_autopilot_origin)
      ? (target.goal_autopilot_origin as Record<string, unknown>)
      : null;
    const rootCanvasId = typeof origin?.supersede_root_canvas_id === "string" && origin.supersede_root_canvas_id.trim()
      ? origin.supersede_root_canvas_id.trim()
      : row.canvas_id;
    const recordedSupersedeCount = typeof origin?.supersede_count === "number" && Number.isFinite(origin.supersede_count)
      ? Math.max(0, Math.trunc(origin.supersede_count))
      : 0;
    const lineageCount = lineageReplacementCounts.get(rootCanvasId) ?? 0;
    const frozenAllowEgress = frozenCanvasAllowEgress(row.target_json);
    waitingHumanDetails.push({
      canvas_id: row.canvas_id,
      title,
      reason,
      subject: typeof row.subject === "string" && row.subject.trim() ? row.subject.trim().slice(0, 240) : null,
      trigger_source: row.trigger_source ?? null,
      dispatched_by_goal_autopilot:
        row.trigger_source === GOAL_DISPATCHER_TRIGGER_SOURCE
        && origin?.kind === GOAL_DISPATCHER_TRIGGER_SOURCE,
      same_goal_round: currentRound !== null && origin?.goal_round_id === currentRound.id,
      only_authorization_blockers: row.only_authorization_blockers,
      has_human_messages: row.has_human_messages,
      has_confirmed_findings: row.has_confirmed_findings,
      frozen_allow_egress: typeof frozenAllowEgress === "boolean" ? frozenAllowEgress : null,
      supersede_count: Math.max(recordedSupersedeCount, lineageCount),
      supersede_root_canvas_id: rootCanvasId,
      bound_shared_asset_version_ids: Array.isArray(row.bound_shared_asset_version_ids)
        ? row.bound_shared_asset_version_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
      has_unsettled_effects: Boolean(row.has_unsettled_effects),
    });
  }

  const latestHumanReplyAt = latestReplyRow[0]?.latest_at
    ? new Date(latestReplyRow[0].latest_at).toISOString()
    : null;
  const latestGoalMessage = currentRoundMessages[0] ?? null;
  const latestGoalMessageId = latestGoalMessage ? latestGoalMessage.id : null;
  const latestGoalMessageAt = latestGoalMessage
    ? new Date(latestGoalMessage.created_at).toISOString()
    : null;
  const latestAssetVersionAt = latestAssetRow[0]?.latest_at
    ? new Date(latestAssetRow[0].latest_at).toISOString()
    : null;
  const reusableAssetVersionDigest = latestAssetRow[0]?.version_digest ?? null;

  const stateFingerprint = currentRound
    ? computeProjectStateFingerprint({
        goalRoundId: currentRound.id,
        goalRevision: Number(currentRound.revision),
        maxConcurrentTasks: effectiveTaskLimit,
        canvases: classified.map(({ canvas, classification }) => ({
          id: canvas.id,
          lifecycle: classification.lifecycle,
          root_status: canvas.root_status,
          updated_at: canvas.updated_at,
        })),
        waitingHumanJobIds,
        latestHumanReplyAt,
        latestGoalMessageId,
        latestGoalMessageAt,
        latestAssetVersionAt,
        reusableAssetVersionDigest,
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

  const canvasTitleById = new Map<string, string>();
  for (const row of canvasRows) {
    canvasTitleById.set(row.id, row.title);
  }
  const inFlightDecisionJob = inFlightJobs[0] ? serializeInFlightDecisionJob(inFlightJobs[0]) : null;
  const latestDecisionJob = latestDecisionJobs[0] ? serializeRecentDecisionJob(latestDecisionJobs[0]) : null;

  return {
    projectId: project.id,
    projectName: project.name,
    projectActive: project.status === "active",
    currentRound,
    pastRounds,
    decisions,
    currentRoundMessages,
    canvasTitleById,
    slots,
    classifiedCanvases: classified,
    inFlightDecisionJobId: inFlightDecisionJob?.id ?? null,
    inFlightDecisionJob,
    latestDecisionJob,
    platformBlocker,
    waitingHumanTasks,
    waitingHumanDetails,
    waitingHumanJobIds,
    latestHumanReplyAt,
    latestAssetVersionAt,
    reusableAssetVersionDigest,
    stateFingerprint,
    lastDecisionAtMs,
  };
}

export async function readProjectGoalAutopilotView(
  db: typeof sql,
  projectId: string,
  options?: { includeFindings?: boolean },
): Promise<ProjectGoalAutopilotResponse | null> {
  const includeFindings = options?.includeFindings !== false;
  const snapshot = await readProjectAutopilotSnapshot(db, projectId, "view");
  if (!snapshot) return null;

  const roundScope = snapshot.currentRound
    ? {
        roundId: snapshot.currentRound.id,
        roundNumber: Number(snapshot.currentRound.round_number),
        roundStartedAt: snapshot.currentRound.created_at,
      }
    : null;
  const findingsSection = includeFindings
    ? await queryProjectFindingsSummary(db, projectId, roundScope)
    : null;

  const currentRound = snapshot.currentRound ? serializeGoalRound(snapshot.currentRound) : null;
  const serializedDecisions = snapshot.decisions.map((row) => serializeDecision(row, snapshot.canvasTitleById));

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
    findings_summary: findingsSection ? findingsSection.findings_summary : null,
    recent_confirmed_findings: findingsSection ? findingsSection.recent_confirmed_findings : [],
    in_flight_decision_job: snapshot.inFlightDecisionJob,
    latest_decision_job: snapshot.latestDecisionJob,
    platform_blocker: snapshot.platformBlocker,
    waiting_human_tasks: snapshot.waitingHumanTasks,
    latest_decision: serializedDecisions[0] ?? null,
    decisions: serializedDecisions,
    messages: snapshot.currentRoundMessages.map(serializeGoalMessage),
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
      const maxConcurrentTasks = body.max_concurrent_tasks === undefined
        ? DEFAULT_MAX_CONCURRENT_TASKS
        : clampMaxConcurrentTasks(body.max_concurrent_tasks);

      const [created] = await tx<GoalRoundRow[]>`
        INSERT INTO project_goal_rounds (
          project_id, round_number, revision, goal_text, max_concurrent_tasks,
          status, autopilot_enabled, created_by, updated_by
        ) VALUES (
          ${projectId}::uuid, ${nextRoundNumber}, 1, ${body.goal_text}, ${maxConcurrentTasks},
          'active', true, ${actor}, ${actor}
        )
        RETURNING *`;
      await tx`
        INSERT INTO project_goal_revisions (
          project_id, goal_round_id, revision, goal_text, max_concurrent_tasks, changed_by
        ) VALUES (
          ${projectId}::uuid, ${created.id}::uuid, 1, ${created.goal_text}, ${maxConcurrentTasks}, ${actor}
        )`;
      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: "goal_updated",
      });
      return { round: created, created: true };
    }

    const nextRevision = Number(latest.revision) + 1;
    const nextMaxConcurrentTasks = body.max_concurrent_tasks === undefined
      ? clampMaxConcurrentTasks(Number(latest.max_concurrent_tasks))
      : clampMaxConcurrentTasks(body.max_concurrent_tasks);

    const [updated] = await tx<GoalRoundRow[]>`
      UPDATE project_goal_rounds
      SET revision = ${nextRevision},
          goal_text = ${body.goal_text},
          max_concurrent_tasks = ${nextMaxConcurrentTasks},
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
        project_id, goal_round_id, revision, goal_text, max_concurrent_tasks, changed_by
      ) VALUES (
        ${projectId}::uuid, ${updated.id}::uuid, ${nextRevision}, ${updated.goal_text}, ${nextMaxConcurrentTasks}, ${actor}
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

    const maxConcurrentTasks = body.max_concurrent_tasks === undefined
      ? DEFAULT_MAX_CONCURRENT_TASKS
      : clampMaxConcurrentTasks(body.max_concurrent_tasks);

    const [created] = await tx<GoalRoundRow[]>`
      INSERT INTO project_goal_rounds (
        project_id, round_number, revision, goal_text, max_concurrent_tasks,
        status, autopilot_enabled, created_by, updated_by
      ) VALUES (
        ${projectId}::uuid, ${maxRound + 1}, 1, ${body.goal_text}, ${maxConcurrentTasks},
        'active', true, ${actor}, ${actor}
      )
      RETURNING *`;

    await tx`
      INSERT INTO project_goal_revisions (
        project_id, goal_round_id, revision, goal_text, max_concurrent_tasks, changed_by
      ) VALUES (
        ${projectId}::uuid, ${created.id}::uuid, 1, ${created.goal_text}, ${maxConcurrentTasks}, ${actor}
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

    if (current.status === "paused" || current.sleep_reason_code === "no_progress_halted") {
      // 写入人工恢复重置边界，切断恢复前的连续同错计数，确保修复配置后开启全新熔断窗口。
      await tx`
        INSERT INTO project_autodispatch_decisions (
          project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
          outcome, reason_code, reason_detail, state_fingerprint
        ) VALUES (
          ${projectId}::uuid, ${current.id}::uuid, ${Number(current.revision)}, 'manual_recheck',
          NULL, 'skipped_no_change', ${GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE},
          '人工恢复自动推进，已重置同错连续熔断计数。', 'manual_reset'
        )`;
    }

    await notifyProjectGoalAutopilotInTx(tx, {
      projectId,
      signal: "manual_recheck",
    });
    return updated;
  });
}

export async function createProjectGoalMessage(
  db: typeof sql,
  projectId: string,
  body: CreateProjectGoalMessageBody,
  actor: string,
): Promise<{ message: GoalMessageRow; round: GoalRoundRow; created: boolean; woke: boolean }> {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const [project] = await tx<{ id: string; status: string }[]>`
      SELECT id::text AS id, status FROM projects WHERE id = ${projectId}::uuid FOR SHARE`;
    if (!project) {
      throw new GoalAutopilotConflictError(404, "PROJECT_NOT_FOUND", "project not found");
    }
    if (project.status !== "active") {
      throw new GoalAutopilotConflictError(409, "PROJECT_ARCHIVED", "项目已归档，不得发送补充回复。");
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

    if (body.message_id) {
      const [existing] = await tx<GoalMessageRow[]>`
        SELECT
          id::text AS id,
          project_id::text AS project_id,
          goal_round_id::text AS goal_round_id,
          goal_revision,
          body,
          sent_by,
          created_at
        FROM project_goal_messages
        WHERE id = ${body.message_id}::uuid
        FOR UPDATE`;
      if (existing) {
        const sameRound = existing.goal_round_id === current.id
          && (!body.goal_round_id || body.goal_round_id === current.id);
        if (existing.project_id === projectId && sameRound && existing.body === body.body) {
          return { message: existing, round: current, created: false, woke: false };
        }
        throw new GoalAutopilotConflictError(409, "GOAL_MESSAGE_ID_CONFLICT", "message_id 已用于不同补充回复。");
      }
    }

    if (body.goal_round_id && body.goal_round_id !== current.id) {
      throw new GoalAutopilotConflictError(
        409,
        "GOAL_ROUND_CHANGED",
        "该调度运行所属的目标轮次已切换或已结束，请刷新当前目标后再回复。",
      );
    }

    if (current.status === "achieved" || current.status === "superseded") {
      throw new GoalAutopilotConflictError(409, "GOAL_ROUND_CLOSED", "当前轮次已结束，请开启下一轮目标。");
    }

    const [createdMessage] = body.message_id
      ? await tx<GoalMessageRow[]>`
          INSERT INTO project_goal_messages (
            id, project_id, goal_round_id, goal_revision, body, sent_by
          ) VALUES (
            ${body.message_id}::uuid, ${projectId}::uuid, ${current.id}::uuid,
            ${Number(current.revision)}, ${body.body}, ${actor}
          )
          RETURNING
            id::text AS id,
            project_id::text AS project_id,
            goal_round_id::text AS goal_round_id,
            goal_revision,
            body,
            sent_by,
            created_at`
      : await tx<GoalMessageRow[]>`
          INSERT INTO project_goal_messages (
            project_id, goal_round_id, goal_revision, body, sent_by
          ) VALUES (
            ${projectId}::uuid, ${current.id}::uuid,
            ${Number(current.revision)}, ${body.body}, ${actor}
          )
          RETURNING
            id::text AS id,
            project_id::text AS project_id,
            goal_round_id::text AS goal_round_id,
            goal_revision,
            body,
            sent_by,
            created_at`;

    if (current.status === "active" && current.autopilot_enabled) {
      const [updatedRound] = await tx<GoalRoundRow[]>`
        UPDATE project_goal_rounds
        SET sleep_reason_code = NULL,
            sleep_reason_detail = NULL,
            sleep_state_fingerprint = NULL,
            consecutive_no_progress = 0,
            updated_by = ${actor},
            updated_at = now()
        WHERE id = ${current.id}::uuid
        RETURNING *`;

      if (current.sleep_reason_code === "no_progress_halted") {
        await tx`
          INSERT INTO project_autodispatch_decisions (
            project_id, goal_round_id, goal_revision, trigger_signal, trigger_canvas_id,
            outcome, reason_code, reason_detail, state_fingerprint
          ) VALUES (
            ${projectId}::uuid, ${current.id}::uuid, ${Number(current.revision)}, 'human_replied',
            NULL, 'skipped_no_change', ${GOAL_DISPATCHER_CIRCUIT_RESET_REASON_CODE},
            '人工发送补充回复，已重置连续无进展与同错熔断计数。', 'human_reply_reset'
          )`;
      }

      await notifyProjectGoalAutopilotInTx(tx, {
        projectId,
        signal: "human_replied",
      });
      return { message: createdMessage, round: updatedRound, created: true, woke: true };
    }

    // 暂停态下保留人工暂停开关不变，仅清除休眠指纹，待人工恢复后纳入评估。
    const [updatedRound] = await tx<GoalRoundRow[]>`
      UPDATE project_goal_rounds
      SET sleep_state_fingerprint = NULL,
          updated_by = ${actor},
          updated_at = now()
      WHERE id = ${current.id}::uuid
      RETURNING *`;
    return { message: createdMessage, round: updatedRound, created: true, woke: false };
  });
}
