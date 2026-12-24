import type { DispatchCandidate } from "./dispatch-active-concurrency.js";
import type { sql } from "./db.js";
import type { SqlExecutor } from "./db-types.js";
import { isParallelDispatchAuthorizedHub, parseJobPayloadObject } from "./domains/hub-orchestration/human-message-hub.js";
import { pendingCompletionRecoveryClaimTarget } from "./domains/job-attempt/recovery.js";

export interface GraphEligibilityState {
  activeHub?: boolean;
  activeWaitingHuman?: boolean;
  activeRole?: boolean;
  pendingHubOlder?: boolean;
  pendingReportOlder?: boolean;
  waitingEvidence?: boolean;
  rootStatus?: string | null;
  activeCanvasJob?: boolean;
}

/** Page-scoped graph facts loaded once before candidate evaluation. */
export interface GraphEligibilityBatch {
  verifyWaitingIds: ReadonlySet<string>;
  systemStates: ReadonlyMap<string, GraphEligibilityState>;
}

/**
 * Verify eligibility used to issue one round lookup per pending candidate.
 * Load the bounded page's waiting-evidence markers in one query instead, so a
 * large backlog cannot turn the dispatcher claim transaction into an N+1
 * advisory/row-lock fanout.
 */
export async function loadGraphEligibilityBatch(
  tx: SqlExecutor,
  pending: readonly DispatchCandidate[],
): Promise<GraphEligibilityBatch> {
  const verifyIds = pending
    .filter((job) => String(job.type ?? "") === "verify_finding" && job.id)
    .map((job) => String(job.id));
  const canvasIds = [...new Set(
    pending
      .filter((job) => ["hub_reason", "report"].includes(String(job.type ?? "")) && job.canvas_id)
      .map((job) => String(job.canvas_id)),
  )];
  const [verifyRows, systemRows, oldestRows] = await Promise.all([
    verifyIds.length > 0
      ? tx`
          SELECT verify_job_id
          FROM finding_verification_rounds
          WHERE verify_job_id = ANY(${verifyIds}::uuid[])
            AND status IN ('pending','running')
            AND requirements_json->>'eligibility' = 'waiting_evidence'`
      : Promise.resolve([]),
    canvasIds.length > 0
      ? tx`
          WITH requested AS (
            SELECT canvas_id
            FROM unnest(${canvasIds}::text[]) AS input(canvas_id)
          ),
          node_state AS (
            SELECT n.canvas_id,
                   MAX(n.status) FILTER (WHERE n.node_type = 'root') AS root_status
            FROM canvas_nodes n
            JOIN requested r ON r.canvas_id = n.canvas_id
            GROUP BY n.canvas_id
          ),
          job_state AS (
            SELECT j.canvas_id,
                   COALESCE(BOOL_OR(j.type = 'hub_reason' AND j.status IN ('claimed','provisioning','running','waiting_human')), false) AS active_hub,
                   COALESCE(BOOL_OR(j.status = 'waiting_human'), false) AS active_waiting_human,
                   COALESCE(BOOL_OR(j.type NOT IN ('hub_reason','verify_finding','report')
                     AND j.status IN ('pending','claimed','provisioning','running','waiting_human')), false) AS active_role,
                   COALESCE(BOOL_OR(
                     j.status IN ('claimed','provisioning','running','waiting_human')
                     OR (j.status = 'pending' AND j.type <> 'report')
                   ), false) AS active_canvas_job
            FROM jobs j
            JOIN requested r ON r.canvas_id = j.canvas_id
            GROUP BY j.canvas_id
          )
          SELECT r.canvas_id,
                 ns.root_status,
                 COALESCE(js.active_hub, false) AS active_hub,
                 COALESCE(js.active_waiting_human, false) AS active_waiting_human,
                 COALESCE(js.active_role, false) AS active_role,
                 COALESCE(js.active_canvas_job, false) AS active_canvas_job
          FROM requested r
          LEFT JOIN node_state ns ON ns.canvas_id = r.canvas_id
          LEFT JOIN job_state js ON js.canvas_id = r.canvas_id`
      : Promise.resolve([]),
    canvasIds.length > 0
      ? tx`
          SELECT canvas_id,
                 (array_agg(id ORDER BY created_at ASC, id ASC) FILTER (WHERE type = 'hub_reason'))[1] AS oldest_hub_id,
                 (array_agg(id ORDER BY created_at ASC, id ASC) FILTER (
                   WHERE type = 'report'
                     AND COALESCE(payload_json->>'kind', 'task_report') <> 'finding_report'
                 ))[1] AS oldest_task_report_id,
                 (array_agg(id ORDER BY created_at ASC, id ASC) FILTER (
                   WHERE type = 'report'
                     AND payload_json->>'kind' = 'finding_report'
                 ))[1] AS oldest_finding_report_id
          FROM jobs
          WHERE canvas_id = ANY(${canvasIds}::text[])
            AND status = 'pending'
            AND type IN ('hub_reason','report')
          GROUP BY canvas_id`
      : Promise.resolve([]),
  ]);
  const systemByCanvas = new Map<string, Record<string, unknown>>(
    systemRows.map((row) => [String(row.canvas_id), row as Record<string, unknown>]),
  );
  const oldestByCanvas = new Map<string, Record<string, unknown>>(
    oldestRows.map((row) => [String(row.canvas_id), row as Record<string, unknown>]),
  );
  const systemStates = new Map<string, GraphEligibilityState>();
  for (const job of pending) {
    const type = String(job.type ?? "");
    if (type !== "hub_reason" && type !== "report") continue;
    const canvasId = String(job.canvas_id ?? "").trim();
    if (!canvasId) continue;
    const current = systemByCanvas.get(canvasId);
    const oldest = oldestByCanvas.get(canvasId);
    if (!current) continue;
    const reportScope = type === "report" && parseJobPayloadObject(job.payload_json).kind === "finding_report"
      ? "finding_report"
      : "task_report";
    const oldestReportId = reportScope === "finding_report"
      ? oldest?.oldest_finding_report_id
      : oldest?.oldest_task_report_id;
    systemStates.set(String(job.id ?? ""), {
      activeHub: Boolean(current.active_hub),
      activeWaitingHuman: Boolean(current.active_waiting_human),
      activeRole: Boolean(current.active_role),
      activeCanvasJob: Boolean(current.active_canvas_job),
      rootStatus: (current.root_status as string | null) ?? null,
      pendingHubOlder: Boolean(oldest?.oldest_hub_id && oldest.oldest_hub_id !== job.id),
      pendingReportOlder: Boolean(oldestReportId && oldestReportId !== job.id),
    });
  }
  return {
    verifyWaitingIds: new Set(verifyRows.map((row) => String(row.verify_job_id))),
    systemStates,
  };
}

/** Pure graph-stage gate kept separate from numeric ordering/resource caps. */
export function graphEligibilityReason(
  job: Pick<DispatchCandidate, "type" | "payload_json">,
  state: GraphEligibilityState,
): string | null {
  const type = String(job.type ?? "");
  if (type === "hub_reason") {
    // 仅显式授权并行增派（parallel_dispatch=true）的 Hub 豁免 canvas_busy；
    // 普通人工消息与自动收敛 Hub 均遵守 canvas_busy，且任何 Hub 均不得绕过 activeHub / waiting_human / pendingHubOlder / root_finished。
    const parallelDispatchHub = isParallelDispatchAuthorizedHub(job.payload_json);
    if (state.activeHub) return "hub_active";
    if (state.activeWaitingHuman) return "waiting_human";
    if (state.pendingHubOlder) return "hub_pending_older";
    if (!parallelDispatchHub && state.activeRole) return "canvas_busy";
    if (state.rootStatus && ["analysis_complete", "reporting", "succeeded"].includes(state.rootStatus)) {
      return "root_finished";
    }
  }
  if (type === "verify_finding" && state.waitingEvidence) return "waiting_evidence";
  if (type === "report") {
    if (state.pendingReportOlder) return "report_pending_older";
    const payload = parseJobPayloadObject(job.payload_json);
    const findingScoped = payload.kind === "finding_report";
    if (!findingScoped && (state.activeCanvasJob || !["analysis_complete", "reporting"].includes(String(state.rootStatus)))) {
      return "report_gate";
    }
  }
  return null;
}

export async function graphEligibilityReasonFromDb(
  tx: typeof sql,
  job: Pick<DispatchCandidate, "id" | "canvas_id" | "type" | "finding_id" | "payload_json">,
  batch?: GraphEligibilityBatch,
): Promise<string | null> {
  const type = String(job.type ?? "");
  // 普通角色/发现 Job 只在资源配额通过后就合格；不必每一次 pending 扫描都支付图状态查询开销。
  if (type !== "hub_reason" && type !== "verify_finding" && type !== "report") return null;
  const canvasId = String(job.canvas_id ?? "").trim();
  if (!canvasId) return null;
  const id = String(job.id ?? "");
  const activeStatuses = ["pending", "claimed", "provisioning", "running", "waiting_human"];
  if (type === "verify_finding") {
    if (!job.finding_id) return null;
    if (batch) {
      return graphEligibilityReason({ type, payload_json: job.payload_json }, { waitingEvidence: batch.verifyWaitingIds.has(id) });
    }
    const rows = await tx`
      SELECT 1 FROM finding_verification_rounds
      WHERE finding_id = ${String(job.finding_id)}
        AND verify_job_id = ${String(job.id)}
        AND status IN ('pending','running')
        AND requirements_json->>'eligibility' = 'waiting_evidence'
      LIMIT 1`;
    return graphEligibilityReason({ type, payload_json: job.payload_json }, { waitingEvidence: rows.length > 0 });
  }

  if (type === "report") {
    const batchedState = batch?.systemStates.get(id);
    if (batchedState) {
      return graphEligibilityReason({ type, payload_json: job.payload_json }, batchedState);
    }
    const reportScope = parseJobPayloadObject(job.payload_json).kind === "finding_report"
      ? "finding_report"
      : "task_report";
    const [root, activeCanvas, oldestPendingReport] = await Promise.all([
      tx`SELECT status FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`,
      tx`SELECT 1 FROM jobs WHERE canvas_id = ${canvasId} AND id <> ${id}
         AND (
           status IN ('claimed','provisioning','running','waiting_human')
           OR (status = 'pending' AND type <> 'report')
         ) LIMIT 1`,
      tx`SELECT id FROM jobs WHERE canvas_id = ${canvasId} AND type = 'report' AND status = 'pending'
         AND CASE WHEN ${reportScope} = 'finding_report'
           THEN payload_json->>'kind' = 'finding_report'
           ELSE COALESCE(payload_json->>'kind', 'task_report') <> 'finding_report'
         END
         ORDER BY created_at ASC, id ASC LIMIT 1`,
    ]);
    return graphEligibilityReason(
      { type, payload_json: job.payload_json },
      {
        rootStatus: (root[0]?.status as string | null) ?? null,
        activeCanvasJob: activeCanvas.length > 0,
        pendingReportOlder: Boolean(oldestPendingReport[0]?.id && oldestPendingReport[0].id !== id),
      },
    );
  }

  // 在筛选与锁定认领两遍上都读持久化的定向授权；只有它的精确目标可被排除，其余图与配额门保持不变。
  const recoveryTarget = await pendingCompletionRecoveryClaimTarget(tx, job);
  const [otherWork] = recoveryTarget ? await tx`SELECT
      COALESCE(bool_or(type NOT IN ('hub_reason','verify_finding','report') AND status = ANY(${activeStatuses})), false) AS active_role,
      COALESCE(bool_or(status = 'waiting_human'), false) AS waiting_human
    FROM jobs WHERE canvas_id = ${canvasId} AND id <> ${id} AND id <> ${recoveryTarget}` : [];
  const batchedState = batch?.systemStates.get(id);
  if (batchedState) {
    return graphEligibilityReason({ type, payload_json: job.payload_json }, {
      ...batchedState,
      activeRole: recoveryTarget ? otherWork?.active_role !== false : batchedState.activeRole,
      activeWaitingHuman: recoveryTarget ? otherWork?.waiting_human === true : batchedState.activeWaitingHuman,
    });
  }

  const [activeHub, activeWaitingHuman, activeRole, root, oldestPendingHub] = await Promise.all([
    tx`SELECT 1 FROM jobs WHERE canvas_id = ${canvasId} AND id <> ${id} AND type = 'hub_reason'
       AND status = ANY(${["claimed", "provisioning", "running", "waiting_human"]}) LIMIT 1`,
    tx`SELECT 1 FROM jobs WHERE canvas_id = ${canvasId} AND id <> ${id} AND status = 'waiting_human' LIMIT 1`,
    tx`SELECT 1 FROM jobs WHERE canvas_id = ${canvasId} AND id <> ${id}
       AND type NOT IN ('hub_reason','verify_finding','report')
       AND status = ANY(${activeStatuses}) LIMIT 1`,
    tx`SELECT status FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`,
    tx`SELECT id FROM jobs
       WHERE canvas_id = ${canvasId} AND type = 'hub_reason' AND status = 'pending'
       ORDER BY created_at ASC, id ASC LIMIT 1`,
  ]);
  return graphEligibilityReason(
    { type, payload_json: job.payload_json },
    {
      activeHub: activeHub.length > 0,
      activeWaitingHuman: recoveryTarget ? otherWork?.waiting_human === true : activeWaitingHuman.length > 0,
      pendingHubOlder: Boolean(oldestPendingHub[0]?.id && oldestPendingHub[0].id !== id),
      activeRole: recoveryTarget ? otherWork?.active_role !== false : activeRole.length > 0,
      rootStatus: (root[0]?.status as string | null) ?? null,
    },
  );
}
