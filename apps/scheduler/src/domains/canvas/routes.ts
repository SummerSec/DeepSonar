import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { audit } from "../../audit.js";
import { actorHasScope } from "../../auth.js";
import {
  careSeverities,
  drainNonGateVerifies,
  fixedPriorityForJob,
  maybeTriggerHub,
  parseCanvasConvergence,
  patchCanvasConvergence,
  readCanvasConvergence,
  rulesForProject,
} from "../../core.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { parseListTimeRange } from "../../list-time-range.js";
import {
  drainBlockingEffectConditionSql,
  projectionBlockingEffectConditionSql,
} from "../job-attempt/effect-status-predicates.js";
import { currentSnapshotUnresolvableBody, isSnapshotUnresolvableError } from "../job-control/rerun.js";
import { page, pageLimit, parseBoundedLimit } from "../../pagination.js";
import { buildCanvasDelta, cursorGap, parseCanvasRevision } from "../../canvas-delta.js";
import { parseCanvasBroadcastLimit } from "./broadcast-contract.js";
import { createHumanMessage, HumanInterventionError, ignoreHumanIntervention, listHumanMessages } from "./human-messages.js";
import { registerCanvasFactRoutes } from "./facts.js";
import { registerCanvasCoverageRoutes } from "../coverage-frontier/routes.js";
import { latestFinishedJobJoin, projectHasRunningJob, projectTaskExecution } from "../../task-execution-control.js";
import { deriveUnfinishedTaskDiagnostic } from "./unfinished-diagnostic.js";
import {
  belowThresholdForSeveritySql,
  defaultHumanAttentionForSeveritySql,
  dismissedOrArchivedFindingSql,
} from "../finding-verification/attention-scope.js";

const ACTIVE_JOB_STATUSES = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);

/**
 * 画布等待态归因统计（#1918）：跨画布全部 `waiting_human` Job 互斥分类为
 * 开放人工请求（与 readJobHumanRequest 一致）、已回复待自动续接、平台完成恢复移交
 * （须同时存在权威 state + handoff 回执与 event_dedup），其余留作未归因等待供核对。
 */
function canvasWaitingCountsJoin(db: typeof sql) {
  return db`LEFT JOIN LATERAL (
    SELECT
      COUNT(*)::int AS waiting_human_count,
      COUNT(*) FILTER (WHERE classified.wait_bucket = 'open_human')::int AS open_human_request_count,
      COUNT(*) FILTER (WHERE classified.wait_bucket = 'answered_resume')::int AS answered_human_resume_count,
      COUNT(*) FILTER (WHERE classified.wait_bucket = 'platform_recovery')::int AS platform_recovery_wait_count
    FROM (
      SELECT
        CASE
          WHEN (
            human.event_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM human_requests r
              WHERE r.source_event_id = human.event_id AND r.job_id = j.id
                AND r.attempt_id = latest.id
                AND latest.status IN ('active', 'interrupted')
                AND NOT latest.cancel_requested
                AND r.status = 'open'
                AND r.resumed_at IS NULL
            )
          ) OR (
            human.event_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM human_requests r
              WHERE r.source_event_id = human.event_id AND r.job_id = j.id
            )
            AND latest.status = 'active'
            AND NOT latest.cancel_requested
            AND human.attempt_id IS NOT NULL
            AND human.attempt_id = latest.id
          ) THEN 'open_human'
          WHEN (
            human.event_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM human_requests r
              WHERE r.source_event_id = human.event_id AND r.job_id = j.id
                AND r.attempt_id = latest.id
                AND latest.status IN ('active', 'interrupted')
                AND NOT latest.cancel_requested
                AND r.status = 'answered'
                AND r.resumed_at IS NULL
            )
          ) THEN 'answered_resume'
          WHEN (
            latest.id IS NOT NULL
            AND latest.status = 'active'
            AND NOT latest.cancel_requested
            AND EXISTS (
              SELECT 1 FROM events e
              JOIN event_dedup d ON d.event_id = e.event_id AND d.job_id = e.job_id
              WHERE e.job_id = j.id
                AND e.attempt_id = latest.id
                AND e.type = 'control_receipt'
                AND e.payload_json->>'authority' = 'scheduler'
                AND e.payload_json->>'subtype' = 'completion_recovery'
                AND e.payload_json->>'kind' = 'handoff'
                AND e.payload_json->>'target_job_id' = j.id::text
                AND e.payload_json->>'target_attempt_id' = latest.id::text
                AND e.payload_json->>'project_id' = j.project_id::text
                AND e.payload_json->>'canvas_id' IS NOT DISTINCT FROM j.canvas_id
                AND EXISTS (
                  SELECT 1 FROM (
                    SELECT s.payload_json
                    FROM events s
                    WHERE s.job_id = j.id
                      AND s.attempt_id = latest.id
                      AND s.type = 'control_receipt'
                      AND s.payload_json->>'authority' = 'scheduler'
                      AND s.payload_json->>'subtype' = 'completion_recovery'
                      AND s.payload_json->>'kind' = 'state'
                    ORDER BY s.job_seq DESC
                    LIMIT 1
                  ) latest_state
                  WHERE COALESCE(latest_state.payload_json->>'status', '') NOT IN ('closed', 'completion_accepted')
                    AND e.payload_json->>'recovery_ref' = latest_state.payload_json->>'recovery_ref'
                    AND e.payload_json->>'snapshot_sha256' = latest_state.payload_json->>'snapshot_sha256'
                )
                AND NOT EXISTS (
                  SELECT 1 FROM events h
                  WHERE h.job_id = j.id AND h.attempt_id = latest.id
                    AND h.type = 'human' AND h.job_seq > e.job_seq
                )
                AND NOT EXISTS (
                  SELECT 1 FROM human_requests r
                  WHERE r.job_id = j.id
                    AND r.status IN ('open', 'answered')
                    AND r.resumed_at IS NULL
                )
            )
          ) THEN 'platform_recovery'
          ELSE 'unattributed'
        END AS wait_bucket
      FROM jobs j
      LEFT JOIN LATERAL (
        SELECT a.id, a.status, a.cancel_requested
        FROM job_attempts a
        WHERE a.job_id = j.id
        ORDER BY a.attempt_no DESC
        LIMIT 1
      ) latest ON true
      LEFT JOIN LATERAL (
        SELECT e.event_id, e.attempt_id, e.job_seq
        FROM events e
        WHERE e.job_id = j.id AND e.type = 'human'
        ORDER BY e.job_seq DESC
        LIMIT 1
      ) human ON true
      WHERE j.canvas_id = c.id AND j.status = 'waiting_human'
    ) classified
  ) wait_counts ON true`;
}

// Resolve only the links included in this L0 response, under the same canvas revision lock.
// Never copy an arbitrary finding_id from the node payload.
async function attachFindingLinks(tx: ReturnType<typeof asSqlExecutor>, canvasId: string, nodes: Record<string, unknown>[]) {
  const targets = nodes.filter(node => node.node_type === "finding");
  if (!targets.length) return;
  const ids = targets.map(node => String(node.id));
  const links = await tx`
    SELECT f.node_id, min(f.id::text) AS finding_id
    FROM findings f
    JOIN jobs j ON j.id=f.job_id AND j.project_id=f.project_id
    JOIN canvases c ON c.id=j.canvas_id AND c.project_id=f.project_id
    JOIN canvas_nodes n ON n.id=f.node_id AND n.canvas_id=j.canvas_id AND n.job_id=j.id
    WHERE j.canvas_id=${canvasId} AND n.node_type='finding' AND f.node_id=ANY(${ids}::uuid[])
    GROUP BY f.node_id HAVING count(*)=1`;
  const byNode = new Map(links.map(link => [link.node_id, link.finding_id]));
  for (const node of targets) {
    const findingId = byNode.get(node.id);
    if (findingId) node.body_json = { ...(node.body_json as Record<string, unknown>), finding_id: findingId };
  }
}

export function registerCanvasRoutes(app: FastifyInstance): void {
  registerCanvasFactRoutes(app);
  registerCanvasCoverageRoutes(app);
  // ---------- 任务画布（§3.2：一任务一画布） ----------
  // 列表：项目下所有任务画布 + rollup 计数
  app.get("/projects/:id/canvases", async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { status?: string };
    const range = parseListTimeRange(q);
    const projectRules = await rulesForProject(sql, id);
    const minVerifySeverity = projectRules.minVerifySeverity;
    const defaultFindingFilter = defaultHumanAttentionForSeveritySql(minVerifySeverity, "f");
    const belowThresholdFilter = belowThresholdForSeveritySql(minVerifySeverity, "f");
    const dismissedFindingFilter = dismissedOrArchivedFindingSql("f");
    // Keep history separate from the Canvas lifecycle. In-flight and unproven
    // knowledge work remains visible in the normal task list.
    const statusFilter =
      q.status === "all" ? null : q.status === "archived" ? "archived" : "active";
    const historyFilter = statusFilter !== "active" ? sql`` : sql`
      AND ${q.status === "knowledge_history" ? sql`` : sql`NOT`} EXISTS (
        SELECT 1 FROM project_knowledge_work w
        WHERE c.trigger_source = 'project_knowledge'
          AND w.project_id = c.project_id
          AND w.id = CASE WHEN c.trigger_event_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN c.trigger_event_id::uuid END
          AND c.target_json->>'knowledge_work_id' = w.id::text
          AND (w.canvas_id = c.id OR (w.canvas_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM jobs j WHERE j.canvas_id = c.id
          )))
          AND w.state IN ('completed','blocked','cancelled') AND w.active_job_id IS NULL
          AND w.reason IS DISTINCT FROM 'unknown_external_effect'
          AND NOT EXISTS (
            SELECT 1 FROM project_knowledge_proposals p
            WHERE p.project_id = w.project_id AND p.work_id = w.id
              AND p.state IN ('candidate','evaluating','review_pending')
          )
          AND NOT EXISTS (
            SELECT 1 FROM jobs j WHERE j.canvas_id = c.id AND (
              j.status IN ('pending','claimed','provisioning','running','waiting_human','orphan')
              OR EXISTS (SELECT 1 FROM human_requests h WHERE h.job_id = j.id
                AND (h.status = 'open' OR (h.status = 'answered' AND h.resumed_at IS NULL)))
              OR EXISTS (SELECT 1 FROM job_attempts a JOIN job_attempt_effects e ON e.attempt_id = a.id
                LEFT JOIN job_usage_ledger l
                  ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
                WHERE a.job_id = j.id AND ${drainBlockingEffectConditionSql(sql)})
            )
          )
      )`;
    const rows = await sql`
      SELECT c.id, c.title, c.target_json,
        c.trigger_source,
        c.created_at,
        c.status, c.archived_at,
        job_stats.job_count,
        job_stats.active_count,
        job_stats.execution_active_count,
        job_stats.pending_count,
        job_stats.has_running_job,
        -- Lifecycle rollups are derived from Job execution timestamps. Pending work and
        -- waiting_human are both active work: pending has no started_at yet, while a
        -- human gate keeps the running interval open until the Job reaches a terminal state.
        job_stats.started_at,
        job_stats.ended_at,
        (SELECT n.status FROM canvas_nodes n
         WHERE n.canvas_id = c.id AND n.node_type = 'root'
         ORDER BY n.updated_at DESC LIMIT 1) AS root_status,
        (SELECT n.status FROM canvas_nodes n
         WHERE n.canvas_id = c.id AND n.node_type = 'report'
         ORDER BY n.updated_at DESC LIMIT 1) AS report_status,
        finding_stats.finding_count,
        finding_stats.confirmed_count,
        finding_stats.confirmed_open_count,
        finding_stats.needs_human_finding_count,
        finding_stats.below_threshold_finding_count,
        finding_stats.excluded_or_archived_finding_count,
        (SELECT COUNT(*)::int FROM task_reports tr
         WHERE tr.project_id = c.project_id AND tr.canvas_id = c.id AND tr.status = 'succeeded') AS succeeded_report_count,
        wait_counts.waiting_human_count,
        wait_counts.open_human_request_count,
        wait_counts.answered_human_resume_count,
        wait_counts.platform_recovery_wait_count,
        -- 仅检测非活跃在途或结果未知（非「待核实网关用量」）的外部操作。
        EXISTS (
          SELECT 1 FROM jobs j
          JOIN job_attempts a ON a.job_id = j.id
          JOIN job_attempt_effects e ON e.attempt_id = a.id
          LEFT JOIN job_usage_ledger l
            ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
          WHERE j.canvas_id = c.id
            AND ${projectionBlockingEffectConditionSql(sql)}
        ) AS has_unsettled_effect,
        lj.last_job_id, lj.last_job_status, lj.last_job_priority, lj.last_job_at,
        finished.last_terminal_job_id, finished.last_terminal_job_status
      FROM canvases c
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS job_count,
          COUNT(*) FILTER (WHERE j.status IN ('pending','claimed','provisioning','running','waiting_human'))::int AS active_count,
          COUNT(*) FILTER (WHERE j.status IN ('claimed','provisioning','running','waiting_human'))::int AS execution_active_count,
          COUNT(*) FILTER (WHERE j.status = 'pending')::int AS pending_count,
          COALESCE(BOOL_OR(j.status = 'running'), false) AS has_running_job,
          MIN(j.started_at) AS started_at,
          CASE
            WHEN COUNT(*) FILTER (WHERE j.status IN ('pending','claimed','provisioning','running','waiting_human')) = 0
            THEN MAX(j.finished_at)
            ELSE NULL
          END AS ended_at
        FROM jobs j WHERE j.canvas_id = c.id
      ) job_stats ON true
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) FILTER (WHERE ${defaultFindingFilter})::int AS finding_count,
          COUNT(*) FILTER (WHERE ${defaultFindingFilter} AND f.verify_status = 'confirmed')::int AS confirmed_count,
          COUNT(*) FILTER (WHERE ${defaultFindingFilter} AND f.verify_status = 'confirmed' AND COALESCE(f.disposition, 'open') = 'open')::int AS confirmed_open_count,
          COUNT(*) FILTER (WHERE ${defaultFindingFilter} AND f.verify_status = 'needs_human')::int AS needs_human_finding_count,
          COUNT(*) FILTER (WHERE ${belowThresholdFilter})::int AS below_threshold_finding_count,
          COUNT(*) FILTER (WHERE ${dismissedFindingFilter})::int AS excluded_or_archived_finding_count
        FROM findings f JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
        WHERE f.project_id = c.project_id AND j.canvas_id = c.id
      ) finding_stats ON true
      ${latestFinishedJobJoin(sql)}
      ${canvasWaitingCountsJoin(sql)}
      LEFT JOIN LATERAL (
        SELECT j.id AS last_job_id, j.status AS last_job_status,
               j.priority AS last_job_priority, j.created_at AS last_job_at
        FROM jobs j WHERE j.canvas_id = c.id ORDER BY j.created_at DESC, j.id DESC LIMIT 1
      ) lj ON true
      WHERE c.project_id = ${id}
        AND (${statusFilter}::text IS NULL OR c.status = ${statusFilter})
        ${range ? sql`AND c.created_at >= ${range.from}::timestamptz AND c.created_at < ${range.before}::timestamptz` : sql``}
        ${historyFilter}
      ORDER BY c.created_at DESC, c.id DESC`;
    return rows.map((row) => {
      const { waiting_human_count, has_unsettled_effect, ...publicRow } = projectTaskExecution(row as Record<string, unknown>);
      const openHumanRequestCount = Number(publicRow.open_human_request_count ?? 0);
      const answeredHumanResumeCount = Number(publicRow.answered_human_resume_count ?? 0);
      const platformRecoveryWaitCount = Number(publicRow.platform_recovery_wait_count ?? 0);
      return {
        ...publicRow,
        open_human_request_count: openHumanRequestCount,
        answered_human_resume_count: answeredHumanResumeCount,
        platform_recovery_wait_count: platformRecoveryWaitCount,
        unfinished_diagnostic: deriveUnfinishedTaskDiagnostic({
          status: publicRow.status as string | null,
          execution_state: publicRow.execution_state,
          execution_active_count: publicRow.execution_active_count,
          active_count: Number(publicRow.active_count ?? 0),
          job_count: Number(publicRow.job_count ?? 0),
          started_at: publicRow.started_at as string | Date | null,
          ended_at: publicRow.ended_at as string | Date | null,
          root_status: publicRow.root_status as string | null,
          report_status: publicRow.report_status as string | null,
          last_terminal_job_id: publicRow.last_terminal_job_id as string | null,
          last_terminal_job_status: publicRow.last_terminal_job_status as string | null,
          last_job_id: publicRow.last_job_id as string | null,
          last_job_status: publicRow.last_job_status as string | null,
          waiting_human_count: Number(waiting_human_count ?? 0),
          open_human_request_count: openHumanRequestCount,
          answered_human_resume_count: answeredHumanResumeCount,
          platform_recovery_wait_count: platformRecoveryWaitCount,
          has_unsettled_effect: has_unsettled_effect === true,
          target_json: publicRow.target_json,
        }),
      };
    });
  });

  // 详情：单任务画布的节点与边
  app.get("/canvases/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    // Keep the detail response on the same lifecycle semantics as the project list:
    // canvas creation is the origin, the first non-null Job started_at is the first
    // actual start, and ended_at is only fixed after all active work (including
    // pending and waiting_human Jobs) is gone.
    const [canvas] = await sql`
      SELECT c.*,
        finished.last_terminal_job_id, finished.last_terminal_job_status,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id) AS job_count,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
           AND j.status IN ('pending','claimed','provisioning','running','waiting_human')) AS active_count,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
           AND j.status IN ('claimed','provisioning','running','waiting_human')) AS execution_active_count,
        (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
           AND j.status = 'pending') AS pending_count,
        EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.canvas_id = c.id AND j.status = 'running'
        ) AS has_running_job,
        (SELECT MIN(j.started_at) FROM jobs j WHERE j.canvas_id = c.id) AS started_at,
        (SELECT CASE
           WHEN COUNT(*) FILTER (WHERE j.status IN ('pending','claimed','provisioning','running','waiting_human')) = 0
           THEN MAX(j.finished_at)
           ELSE NULL
         END FROM jobs j WHERE j.canvas_id = c.id) AS ended_at,
        (SELECT n.status FROM canvas_nodes n
         WHERE n.canvas_id = c.id AND n.node_type = 'root'
         ORDER BY n.updated_at DESC LIMIT 1) AS root_status,
        wait_counts.waiting_human_count,
        wait_counts.open_human_request_count,
        wait_counts.answered_human_resume_count,
        wait_counts.platform_recovery_wait_count,
        -- 仅检测非活跃在途或结果未知（非「待核实网关用量」）的外部操作。
        EXISTS (
          SELECT 1 FROM jobs j
          JOIN job_attempts a ON a.job_id = j.id
          JOIN job_attempt_effects e ON e.attempt_id = a.id
          LEFT JOIN job_usage_ledger l
            ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
          WHERE j.canvas_id = c.id
            AND ${projectionBlockingEffectConditionSql(sql)}
        ) AS has_unsettled_effect,
        lj.last_job_id, lj.last_job_status,
        (SELECT n.status FROM canvas_nodes n
         WHERE n.canvas_id = c.id AND n.node_type = 'report'
         ORDER BY n.updated_at DESC LIMIT 1) AS report_status
      FROM canvases c ${latestFinishedJobJoin(sql)}
      ${canvasWaitingCountsJoin(sql)}
      LEFT JOIN LATERAL (
        SELECT j.id AS last_job_id, j.status AS last_job_status
        FROM jobs j WHERE j.canvas_id = c.id ORDER BY j.created_at DESC, j.id DESC LIMIT 1
      ) lj ON true
      WHERE c.id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const [nodes, edges] = await Promise.all([
      sql`
        SELECT id, node_type, title, body_json, x, y, w, h, status, job_id, updated_at
        FROM canvas_nodes WHERE canvas_id = ${id} ORDER BY created_at, id`,
      sql`
        SELECT id, from_node_id, to_node_id, edge_type
        FROM canvas_edges WHERE canvas_id = ${id} ORDER BY created_at, id`,
    ]);
    const { waiting_human_count, has_unsettled_effect, ...publicCanvas } = projectTaskExecution(canvas as Record<string, unknown>);
    const openHumanRequestCount = Number(publicCanvas.open_human_request_count ?? 0);
    const answeredHumanResumeCount = Number(publicCanvas.answered_human_resume_count ?? 0);
    const platformRecoveryWaitCount = Number(publicCanvas.platform_recovery_wait_count ?? 0);
    return {
      canvas: {
        ...publicCanvas,
        open_human_request_count: openHumanRequestCount,
        answered_human_resume_count: answeredHumanResumeCount,
        platform_recovery_wait_count: platformRecoveryWaitCount,
        unfinished_diagnostic: deriveUnfinishedTaskDiagnostic({
          status: publicCanvas.status as string | null,
          execution_state: publicCanvas.execution_state,
          execution_active_count: publicCanvas.execution_active_count,
          active_count: Number(publicCanvas.active_count ?? 0),
          job_count: Number(publicCanvas.job_count ?? 0),
          started_at: publicCanvas.started_at as string | Date | null,
          ended_at: publicCanvas.ended_at as string | Date | null,
          root_status: publicCanvas.root_status as string | null,
          report_status: publicCanvas.report_status as string | null,
          last_terminal_job_id: publicCanvas.last_terminal_job_id as string | null,
          last_terminal_job_status: publicCanvas.last_terminal_job_status as string | null,
          last_job_id: publicCanvas.last_job_id as string | null,
          last_job_status: publicCanvas.last_job_status as string | null,
          waiting_human_count: Number(waiting_human_count ?? 0),
          open_human_request_count: openHumanRequestCount,
          answered_human_resume_count: answeredHumanResumeCount,
          platform_recovery_wait_count: platformRecoveryWaitCount,
          has_unsettled_effect: has_unsettled_effect === true,
          target_json: publicCanvas.target_json,
        }),
      },
      canvas_id: id,
      nodes,
      edges,
      convergence: parseCanvasConvergence(canvas.target_json),
    };
  });

  /** L0 canvas projection: graph topology and bounded node summaries only. */
  app.get("/canvases/:id/summary", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await sql.begin(async (txRaw) => {
      const tx = asSqlExecutor(txRaw);
      // Lock the canvas row before reading the projection.  Writers acquire
      // this same row lock before advancing change_revision, so the returned
      // upper revision and nodes/edges are one consistent snapshot.
      const [canvas] = await tx`
        SELECT c.id, c.title, c.target_json,
        c.project_id, c.created_at, c.status, c.archived_at,
          c.change_revision, c.change_floor_revision,
          finished.last_terminal_job_id, finished.last_terminal_job_status,
          (SELECT n.status FROM canvas_nodes n
           WHERE n.canvas_id = c.id AND n.node_type = 'root'
           ORDER BY n.updated_at DESC LIMIT 1) AS root_status,
          (SELECT n.status FROM canvas_nodes n
           WHERE n.canvas_id = c.id AND n.node_type = 'report'
           ORDER BY n.updated_at DESC LIMIT 1) AS report_status,
          (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id) AS job_count,
          (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
             AND j.status IN ('pending','claimed','provisioning','running','waiting_human')) AS active_count,
          (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
             AND j.status IN ('claimed','provisioning','running','waiting_human')) AS execution_active_count,
          (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
             AND j.status = 'pending') AS pending_count,
          EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.canvas_id = c.id AND j.status = 'running'
          ) AS has_running_job,
          (SELECT MIN(j.started_at) FROM jobs j WHERE j.canvas_id = c.id) AS started_at,
          (SELECT CASE
             WHEN COUNT(*) FILTER (WHERE j.status IN ('pending','claimed','provisioning','running','waiting_human')) = 0
             THEN MAX(j.finished_at) ELSE NULL END FROM jobs j WHERE j.canvas_id = c.id) AS ended_at
        FROM canvases c ${latestFinishedJobJoin(tx)} WHERE c.id = ${id} FOR SHARE OF c`;
      if (!canvas) return null;
      const [nodes, edges] = await Promise.all([
        tx`
          SELECT id, node_type, title,
            jsonb_build_object(
              'summary', LEFT(COALESCE(body_json->>'summary', body_json->>'description', body_json->>'message', ''), 240),
              'description', LEFT(COALESCE(body_json->>'description', body_json->>'summary', ''), 240),
              'severity', body_json->>'severity',
              'role', body_json->>'role',
              'type', body_json->>'type',
              'reason', CASE WHEN node_type = 'human' THEN LEFT(COALESCE(body_json->>'reason', ''), 500) ELSE NULL END,
              'finding_id', CASE WHEN node_type = 'human' THEN COALESCE(body_json->'subject'->>'finding_id', body_json->>'finding_id') ELSE NULL END,
              'subject', CASE
                WHEN node_type <> 'human' THEN NULL
                WHEN jsonb_typeof(body_json->'subject') = 'object' AND body_json->'subject'->>'type' = 'finding' THEN
                  jsonb_build_object(
                    'type', 'finding',
                    'finding_id', body_json->'subject'->>'finding_id',
                    'subject_revision', LEFT(COALESCE(body_json->'subject'->>'subject_revision', ''), 500)
                  )
                WHEN jsonb_typeof(body_json->'subject') = 'object' AND body_json->'subject'->>'type' = 'platform_blocker' THEN
                  jsonb_build_object('type', 'platform_blocker', 'kind', body_json->'subject'->>'kind')
                WHEN body_json ? 'finding_id' THEN
                  jsonb_build_object('type', 'finding', 'finding_id', body_json->>'finding_id', 'subject_revision', NULL)
                ELSE NULL
              END,
              'last_progress', CASE
                WHEN jsonb_typeof(body_json->'last_progress') = 'object' THEN jsonb_build_object(
                  'message', LEFT(COALESCE(body_json->'last_progress'->>'message', ''), 240),
                  'kind', LEFT(COALESCE(body_json->'last_progress'->>'kind', ''), 64)
                ) ELSE NULL END
            ) || CASE
              WHEN body_json->>'ui_color' ~ '^#[0-9A-Fa-f]{6}$'
              THEN jsonb_build_object('ui_color', lower(body_json->>'ui_color'))
              ELSE '{}'::jsonb
            END AS body_json,
            x, y, w, h, status, verification_status, job_id, updated_at
          FROM canvas_nodes WHERE canvas_id = ${id} ORDER BY created_at, id`,
        tx`
          SELECT id, from_node_id, to_node_id, edge_type
          FROM canvas_edges WHERE canvas_id = ${id} ORDER BY created_at, id`,
      ]);
      if (req.actor && actorHasScope(req.actor, "findings:read")) await attachFindingLinks(tx, id, nodes);
      return { canvas, nodes, edges };
    });
    if (!result) return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    const { canvas, nodes, edges } = result;
    return {
      canvas: projectTaskExecution(canvas as Record<string, unknown>),
      canvas_id: id,
      nodes,
      edges,
      convergence: parseCanvasConvergence(canvas.target_json),
      projection: "L0",
      revision: String(canvas.change_revision ?? 0),
      floor_revision: String(canvas.change_floor_revision ?? 0),
      watermark: String(canvas.change_revision ?? 0),
      live: Number(canvas.active_count ?? 0) > 0,
    };
  });

  /**
   * Fact/Finding 广播投递账本。`injected` 仅表示内容已注入 Agent
   * 会话，不表示 Agent 已阅读或处理。
   */
  app.get("/canvases/:id/broadcasts", async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { limit?: unknown };
    const limit = parseCanvasBroadcastLimit(query.limit);
    const result = await sql.begin(async (txRaw) => {
      const tx = asSqlExecutor(txRaw);
      const [canvas] = await tx`SELECT id FROM canvases WHERE id = ${id} FOR SHARE`;
      if (!canvas) return null;
      const [count] = await tx`
        SELECT COUNT(*)::int AS total
        FROM canvas_broadcasts
        WHERE canvas_id = ${id}`;
      const items = await tx`
        SELECT b.id, b.source_job_id, b.source_node_id, b.source_node_type,
               b.target_job_id,
               target.id AS target_node_id,
               target.node_type AS target_node_type,
               target.title AS target_node_title,
               b.target_role, b.target_role_kind, b.attempt,
               b.delivery_status, b.title, b.error, b.planned_at, b.delivered_at
        FROM canvas_broadcasts b
        LEFT JOIN LATERAL (
          SELECT n.id, n.node_type, n.title
          FROM canvas_nodes n
          WHERE n.canvas_id = b.canvas_id
            AND n.job_id = b.target_job_id
            AND n.node_type IN ('intent', 'job', 'report')
          ORDER BY CASE n.node_type
            WHEN 'intent' THEN 1
            WHEN 'job' THEN 2
            WHEN 'report' THEN 3
          END, n.created_at, n.id
          LIMIT 1
        ) target ON true
        WHERE b.canvas_id = ${id}
        ORDER BY b.planned_at DESC, b.id DESC
        LIMIT ${limit}`;
      return { items, total: Number(count?.total ?? 0) };
    });
    if (!result) {
      return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    }
    return {
      canvas_id: id,
      items: result.items,
      total: result.total,
      truncated: result.total > result.items.length,
    };
  });

  app.get("/canvases/:id/messages", async (req, reply) => {
    const { id } = req.params as { id: string };
    const limit = parseBoundedLimit((req.query as { limit?: unknown }).limit, { max: 500, fallback: 100 });
    const [canvas] = await sql`SELECT id FROM canvases WHERE id=${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    const result = await listHumanMessages(id, limit);
    return { canvas_id: id, ...result };
  });

  app.post("/canvases/:id/messages", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [messageCanvas] = await sql`SELECT project_id FROM canvases WHERE id=${id}`;
    if (!messageCanvas) return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    const body = z.object({
      message_id: z.string().uuid(),
      target: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("hub"),
          hub_mode: z.enum(["auto", "fresh", "resume"]).optional(),
          resume_from_job_id: z.string().uuid().optional(),
          parallel_dispatch: z.boolean().optional(),
        }).strict(),
        z.object({ kind: z.literal("job"), node_id: z.string().uuid() }).strict(),
        z.object({ kind: z.literal("request"), request_id: z.string().uuid(), expected_revision: z.number().int().min(0) }).strict(),
      ]),
      body: z.string().min(1).max(8_000).regex(/\S/u),
      attachment_version_ids: z.array(z.string().uuid()).max(20).default([]),
    }).strict().superRefine((value, ctx) => {
      if (value.target.kind === "hub") {
        if (value.target.hub_mode === "resume" && !value.target.resume_from_job_id) {
          ctx.addIssue({ code: "custom", path: ["target", "resume_from_job_id"], message: "hub_mode=resume 必须提供 resume_from_job_id" });
        }
        if (value.target.hub_mode === "fresh" && value.target.resume_from_job_id) {
          ctx.addIssue({ code: "custom", path: ["target", "resume_from_job_id"], message: "hub_mode=fresh 不得携带 resume_from_job_id" });
        }
      }
    }).parse(req.body);
    if (body.attachment_version_ids.length > 0 && (!req.actor || !actorHasScope(req.actor, "assets:read"))) {
      await audit(req, {
        action: "canvas.human_message.create",
        projectId: String(messageCanvas.project_id),
        resourceType: "human_message",
        resourceId: body.message_id,
        result: "denied",
        errorCode: "ASSETS_READ_REQUIRED",
      });
      return reply.code(403).send({ error: "附件消息需要 assets:read scope", error_code: "ASSETS_READ_REQUIRED" });
    }
    try {
      const message = await createHumanMessage({
        id: body.message_id,
        canvasId: id,
        target: body.target,
        body: body.body,
        attachmentVersionIds: [...new Set(body.attachment_version_ids)],
      });
      await audit(req, {
        action: "canvas.human_message.create",
        projectId: String(messageCanvas.project_id),
        resourceType: "human_message",
        result: "ok",
        after: {
          canvas_id: id,
          target_kind: body.target.kind,
          parallel_dispatch: body.target.kind === "hub" && body.target.parallel_dispatch === true,
          attachment_count: body.attachment_version_ids.length,
          ...(body.target.kind === "hub" && body.target.hub_mode ? { hub_mode: body.target.hub_mode } : {}),
          ...(body.target.kind === "hub" && body.target.resume_from_job_id ? { resume_from_job_id: body.target.resume_from_job_id } : {}),
          ...(message.hub_resume && typeof message.hub_resume === "object"
            ? { hub_resume_mode: (message.hub_resume as { mode?: string }).mode ?? null }
            : {}),
        },
      });
      return reply.code(202).send(message);
    } catch (error) {
      const statusCode = Number((error as { statusCode?: number }).statusCode ?? 500);
      const snapshotConflict = isSnapshotUnresolvableError(error);
      const errorCode = snapshotConflict ? currentSnapshotUnresolvableBody(error).error_code
        : error instanceof HumanInterventionError ? error.errorCode
        : statusCode === 404 ? "CANVAS_NOT_FOUND" : statusCode === 409 ? "TARGET_NOT_ACTIVE" : "HUMAN_MESSAGE_REJECTED";
      await audit(req, {
        action: "canvas.human_message.create",
        projectId: String(messageCanvas.project_id),
        result: "error",
        resourceId: body.message_id,
        errorCode,
      });
      if (snapshotConflict) throw error;
      return reply.code(statusCode).send({
        error: error instanceof Error ? error.message : "human message rejected",
        error_code: errorCode,
      });
    }
  });

  app.post("/canvases/:id/human-nodes/:nodeId/ignore", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    try {
      const result = await ignoreHumanIntervention({
        canvasId: id,
        nodeId,
        actorName: req.actor?.name ?? null,
      });
      await audit(req, {
        action: "canvas.human_intervention.ignore",
        resourceType: "canvas_node",
        resourceId: nodeId,
        result: "ok",
        after: result,
      });
      return result;
    } catch (error) {
      if (error instanceof HumanInterventionError) {
        await audit(req, {
          action: "canvas.human_intervention.ignore",
          resourceType: "canvas_node",
          resourceId: nodeId,
          result: error.statusCode >= 500 ? "error" : "denied",
          errorCode: error.errorCode,
        });
        return reply.code(error.statusCode).send({ error: error.message, error_code: error.errorCode });
      }
      throw error;
    }
  });

  /** L1 on-demand hydration for one node; large body_json never enters L0. */
  app.get("/canvases/:id/nodes/:nodeId", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const [node] = await sql`
      SELECT id, canvas_id, node_type, title, body_json, x, y, w, h, status,
             verification_status, job_id, updated_at
      FROM canvas_nodes WHERE id = ${nodeId} AND canvas_id = ${id}`;
    if (!node) return reply.code(404).send({ error: "canvas node not found", error_code: "NODE_NOT_FOUND" });
    return { node, projection: "L1" };
  });

  /** Durable revision-bounded L0 delta.  The upper revision is frozen while
   * the transaction reads the log, so concurrent writers are returned by the
   * next request rather than racing this response. */
  app.get("/canvases/:id/delta", async (req, reply) => {
    const { id } = req.params as { id: string };
    const rawSince = String((req.query as { since?: string }).since ?? "");
    let since: bigint;
    try {
      since = parseCanvasRevision(rawSince);
    } catch {
      return reply.code(400).send(cursorGap("invalid canvas revision cursor", "INVALID_CURSOR"));
    }

    try {
      const result = await sql.begin(async (txRaw) => {
        const tx = asSqlExecutor(txRaw);
        const [canvas] = await tx`
          SELECT c.id, c.target_json, c.change_revision, c.change_floor_revision,
            finished.last_terminal_job_id, finished.last_terminal_job_status,
            (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id) AS job_count,
            (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
               AND j.status IN ('pending','claimed','provisioning','running','waiting_human')) AS active_count,
            (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
               AND j.status IN ('claimed','provisioning','running','waiting_human')) AS execution_active_count,
            (SELECT COUNT(*)::int FROM jobs j WHERE j.canvas_id = c.id
               AND j.status = 'pending') AS pending_count,
            EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.canvas_id = c.id AND j.status = 'running'
            ) AS has_running_job,
            (SELECT MIN(j.started_at) FROM jobs j WHERE j.canvas_id = c.id) AS started_at,
            (SELECT CASE
               WHEN COUNT(*) FILTER (WHERE j.status IN ('pending','claimed','provisioning','running','waiting_human')) = 0
               THEN MAX(j.finished_at) ELSE NULL END FROM jobs j WHERE j.canvas_id = c.id) AS ended_at,
            (SELECT n.status FROM canvas_nodes n
             WHERE n.canvas_id = c.id AND n.node_type = 'root'
             ORDER BY n.updated_at DESC LIMIT 1) AS root_status,
            (SELECT n.status FROM canvas_nodes n
             WHERE n.canvas_id = c.id AND n.node_type = 'report'
             ORDER BY n.updated_at DESC LIMIT 1) AS report_status,
            EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.canvas_id = c.id
                AND j.status IN ('pending','claimed','provisioning','running','waiting_human')
            ) AS live
          FROM canvases c ${latestFinishedJobJoin(tx)} WHERE c.id = ${id} FOR SHARE OF c`;
        if (!canvas) return null;
        const upper = BigInt(String(canvas.change_revision ?? 0));
        const floor = BigInt(String(canvas.change_floor_revision ?? 0));
        if (since > upper) {
          return { kind: "future" as const, upper, floor, live: Boolean(canvas.live) };
        }
        if (since < floor) {
          return { kind: "gap" as const, upper, floor, live: Boolean(canvas.live) };
        }
        const rows = await tx`
          SELECT revision, entity_type, entity_id, op, projection_json
          FROM canvas_changes
          WHERE canvas_id = ${id}
            AND revision > ${since.toString()}::bigint
            AND revision <= ${upper.toString()}::bigint
          ORDER BY revision ASC`;
        const delta = buildCanvasDelta(id, since, upper, floor, rows as never);
        if (req.actor && actorHasScope(req.actor, "findings:read")) await attachFindingLinks(tx, id, delta.upsert_nodes);
        return {
          kind: "ok" as const,
          upper,
          floor,
          live: Boolean(canvas.live),
          active_count: Number(canvas.active_count ?? 0),
          execution_active_count: Number(canvas.execution_active_count ?? 0),
          pending_count: Number(canvas.pending_count ?? 0),
          ...(projectHasRunningJob(canvas.has_running_job) !== undefined
            ? { has_running_job: projectHasRunningJob(canvas.has_running_job) }
            : {}),
          execution_state: projectTaskExecution(canvas as Record<string, unknown>).execution_state,
          job_count: Number(canvas.job_count ?? 0),
          started_at: canvas.started_at,
          ended_at: canvas.ended_at,
          root_status: canvas.root_status,
          report_status: canvas.report_status,
          last_terminal_job_id: canvas.last_terminal_job_id,
          last_terminal_job_status: canvas.last_terminal_job_status,
          delta,
        };
      });
      if (!result) return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
      if (result.kind === "future") {
        return reply.code(400).send(cursorGap("canvas revision is ahead of the server", "CURSOR_GAP"));
      }
      if (result.kind === "gap") {
        return reply.code(409).send({
          ...cursorGap("canvas revision is no longer retained; reload L0", "CURSOR_GAP"),
          current_revision: result.upper.toString(),
          floor_revision: result.floor.toString(),
        });
      }
      return {
        ...result.delta,
        projection: "L0_DELTA",
        live: result.live,
        active_count: result.active_count,
        execution_active_count: result.execution_active_count,
        pending_count: result.pending_count,
        ...(result.has_running_job !== undefined ? { has_running_job: result.has_running_job } : {}),
        execution_state: result.execution_state,
        job_count: result.job_count,
        started_at: result.started_at,
        ended_at: result.ended_at,
        root_status: result.root_status,
        report_status: result.report_status,
        last_terminal_job_id: result.last_terminal_job_id,
        last_terminal_job_status: result.last_terminal_job_status,
      };
    } catch (error) {
      req.log.error(error, "canvas delta failed");
      return reply.code(500).send({ error: "canvas delta failed", error_code: "CANVAS_DELTA_FAILED" });
    }
  });

  // ---------- 画布收敛控制（暂停/恢复决策、门控停、清理低优先级 verify） ----------
  app.get("/canvases/:id/convergence", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id, target_json FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const rules = await rulesForProject(sql, canvas.project_id as string);
    const care = careSeverities(rules.minVerifySeverity);
    return {
      canvas_id: id,
      convergence: parseCanvasConvergence(canvas.target_json),
      minVerifySeverity: rules.minVerifySeverity,
      maxVerificationRounds: rules.maxVerificationRounds,
      maxNoProgressRounds: rules.maxNoProgressRounds,
      careSeverities: care,
    };
  });

  app.post("/canvases/:id/convergence/pause", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ reason: z.string().optional() }).parse(req.body ?? {});
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const convergence = await patchCanvasConvergence(sql, id, {
      hub_paused: true,
      paused_reason: body.reason ?? "manual_pause",
      paused_at: new Date().toISOString(),
    });
    await audit(req, {
      action: "canvas.convergence_pause",
      resourceType: "canvas",
      resourceId: id,
      projectId: canvas.project_id as string,
      after: { ...convergence },
    });
    return { canvas_id: id, convergence };
  });

  app.post("/canvases/:id/convergence/resume", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ force_hub: z.boolean().optional() }).parse(req.body ?? {});
    const result = await sql.begin(async (tx) => {
      const [canvas] = await tx`SELECT project_id FROM canvases WHERE id = ${id} FOR UPDATE`;
      if (!canvas) return null;
      const db = asSqlExecutor(tx);
      const convergence = await patchCanvasConvergence(db, id, {
        hub_paused: false,
        auto_stopped: false,
        paused_reason: undefined,
        paused_at: undefined,
      });
      if (body.force_hub) {
        await maybeTriggerHub(
          db,
          {
            id: null,
            project_id: canvas.project_id,
            canvas_id: id,
            type: "manual",
            priority: fixedPriorityForJob({ type: "hub_reason", purpose: "hub" }),
          },
          { manual: true, force: true, trigger: { kind: "manual_resume" } },
        );
      }
      return { convergence, projectId: canvas.project_id };
    });
    if (!result) return reply.code(404).send({ error: "canvas not found" });
    const { convergence, projectId } = result;
    await audit(req, {
      action: "canvas.convergence_resume",
      resourceType: "canvas",
      resourceId: id,
      projectId,
      after: { ...convergence, force_hub: body.force_hub ?? false },
    });
    return { canvas_id: id, convergence, hub_triggered: body.force_hub ?? false };
  });

  app.post("/canvases/:id/convergence/stop-after-gate", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    // 画布级：打开 pause 标记说明「门控后由 autoStop 接管」；同时写 reason
    const convergence = await patchCanvasConvergence(sql, id, {
      hub_paused: false,
      auto_stopped: false,
      paused_reason: "stop_after_gate",
      paused_at: new Date().toISOString(),
    });
    // 快捷：把项目关注级别定为 high（critical+high），其余语义写死
    const [project] = await sql`
      UPDATE projects SET config_json = jsonb_set(config_json, '{rules}',
        (CASE WHEN jsonb_typeof(config_json->'rules') = 'object'
          THEN config_json->'rules' ELSE '{}'::jsonb END) || ${sql.json({ minVerifySeverity: "high" })})
      WHERE id = ${canvas.project_id as string}
      RETURNING config_json->'rules' AS rules`;
    const rules = (project?.rules ?? { minVerifySeverity: "high" }) as Record<string, unknown>;
    await audit(req, {
      action: "canvas.convergence_stop_after_gate",
      resourceType: "canvas",
      resourceId: id,
      projectId: canvas.project_id as string,
      after: { convergence, rules: { minVerifySeverity: "high" } },
    });
    return { canvas_id: id, convergence, project_rules: rules };
  });

  app.post("/canvases/:id/convergence/drain-priority", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const rules = await rulesForProject(sql, canvas.project_id as string);
    const wait = careSeverities(rules.minVerifySeverity);
    const result = await drainNonGateVerifies(sql, id, wait);
    await audit(req, {
      action: "canvas.convergence_drain_priority",
      resourceType: "canvas",
      resourceId: id,
      projectId: canvas.project_id as string,
      after: { ...result, careSeverities: wait },
    });
    return { canvas_id: id, careSeverities: wait, ...result };
  });

  app.post("/canvases/:id/convergence/run-hub-now", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    await sql.begin(async (tx) => {
      await maybeTriggerHub(
        asSqlExecutor(tx),
        {
          id: null,
          project_id: canvas.project_id,
          canvas_id: id,
          type: "manual",
          priority: fixedPriorityForJob({ type: "hub_reason", purpose: "hub" }),
        },
        { manual: true, force: true, trigger: { kind: "manual_run_hub_now" } },
      );
    });
    await audit(req, {
      action: "canvas.convergence_run_hub_now",
      resourceType: "canvas",
      resourceId: id,
      projectId: canvas.project_id as string,
    });
    const convergence = await readCanvasConvergence(sql, id);
    return { canvas_id: id, ok: true, convergence };
  });
}
