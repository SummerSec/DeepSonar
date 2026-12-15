import type { MigrationConnection } from "../../migration-runner.js";
import { GATEWAY_USAGE_AWAITING_VERIFICATION_SQL, SETTLED_GATEWAY_USAGE_COUNT_SQL } from "./gateway-usage-evidence.js";
import {
  classifyEffect,
  summarizeEvidence,
  type EffectClassification,
  type EffectEvidence,
  type ReconcileSummary,
} from "./reconcile-effects.js";

export const RECONCILE_ACTIONS = ["scan", "apply"] as const;

/**
 * Operator settlement (#899).
 *
 * An effect can be permanently undecidable from platform evidence and still block a
 * cross-schema upgrade forever — the reported host had one `agent_run` on an
 * `interrupted` attempt doing exactly that. Replaying it is forbidden, so the only
 * honest exit is a human supplying the missing fact once, with an audit trail. This is
 * deliberately NOT a bulk action and NOT automatic: it settles one effect id, requires a
 * written reason, records `reconciled_by=operator-settlement` plus the evidence
 * reference, and never touches `replay_policy`.
 */
export const OPERATOR_SETTLE_OUTCOMES = ["not_applied", "applied_run_terminated", "delivered"] as const;
export type OperatorSettleOutcome = (typeof OPERATOR_SETTLE_OUTCOMES)[number];

export interface OperatorSettleInput {
  readonly effect_id: string;
  readonly outcome: OperatorSettleOutcome;
  /** Why the operator can assert this outcome; stored verbatim for audit. */
  readonly evidence: string;
  readonly operation_id: string;
}
export type ReconcileAction = (typeof RECONCILE_ACTIONS)[number];

export interface ReconcileRequest {
  readonly action: ReconcileAction;
  /** Stable id recorded on every touched row for audit and idempotency review. */
  readonly operation_id: string;
  /** Bounded batch so a huge backlog cannot hold one statement forever. */
  readonly limit?: number;
}

export const DEFAULT_RECONCILE_LIMIT = 5_000;

/**
 * Evidence query. Deliberately joins the facts that each rule needs, so classification
 * never depends on a second round trip that could observe a different world.
 */
const EVIDENCE_QUERY = (limit: number) => `
SELECT e.id::text AS id,
       e.effect_kind,
       a.status AS attempt_status,
       coalesce(j.sandbox_id, a.sandbox_id) AS sandbox_id,
       ${SETTLED_GATEWAY_USAGE_COUNT_SQL} AS usage_rows,
       coalesce(
         (SELECT b.source_node_id::text FROM canvas_broadcasts b
           WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id
             AND b.attempt_id = e.attempt_id LIMIT 1),
         (SELECT coalesce(m.target_node_id, m.human_node_id)::text FROM human_messages m
           WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
             AND m.attempt_id = e.attempt_id LIMIT 1)
       ) AS canvas_node_id,
       (EXISTS (SELECT 1 FROM canvas_broadcasts b
          WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id AND b.attempt_id = e.attempt_id)
        OR EXISTS (SELECT 1 FROM human_messages m
          WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
            AND m.attempt_id = e.attempt_id)) AS canvas_receipt_present,
       (EXISTS (SELECT 1 FROM canvas_broadcasts b
          WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id AND b.attempt_id = e.attempt_id
            AND b.delivery_status = 'injected' AND b.delivered_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM human_messages m
          WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
            AND m.delivery_status IN ('injected','acknowledged') AND m.delivered_at IS NOT NULL
            AND m.attempt_id = e.attempt_id)) AS canvas_delivery_delivered
FROM job_attempt_effects e
JOIN job_attempts a ON a.id = e.attempt_id
JOIN jobs j ON j.id = e.job_id
WHERE e.status IN ('unknown', 'effect_pending')
  -- An active Attempt may be mid-flight: the dispatcher commits the provision intent
  -- before runner.provision and binds the sandbox afterwards, so settling it here
  -- would fabricate evidence for a resource that is still being created (#874).
  AND a.status <> 'active'
ORDER BY e.effect_kind, e.created_at, e.id
LIMIT ${limit}`;

interface EvidenceRow {
  id: string;
  effect_kind: string;
  attempt_status: string | null;
  sandbox_id: string | null;
  usage_rows: number | string | null;
  canvas_node_id: string | null;
  canvas_receipt_present: boolean;
  canvas_delivery_delivered: boolean | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Quote a JSON literal for inlining; the payload is built here, never user input. */
const quoteLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Quote a validated uuid[] literal. Any non-uuid id is refused rather than escaped. */
function quoteUuidArray(ids: readonly string[]): string {
  for (const id of ids) {
    if (!UUID_RE.test(id)) throw new Error("INVALID_EFFECT_ID");
  }
  return `ARRAY[${ids.map((id) => `'${id}'`).join(",")}]`;
}

const toEvidence = (row: EvidenceRow): EffectEvidence => ({
  id: String(row.id),
  effectKind: String(row.effect_kind),
  attemptStatus: row.attempt_status === null || row.attempt_status === undefined ? null : String(row.attempt_status),
  sandboxId: row.sandbox_id === null || row.sandbox_id === undefined ? null : String(row.sandbox_id),
  usageRows: Number(row.usage_rows ?? 0),
  canvasNodeId: row.canvas_node_id === null || row.canvas_node_id === undefined ? null : String(row.canvas_node_id),
  canvasReceiptPresent: row.canvas_receipt_present === true,
  canvasDeliveryDelivered: row.canvas_delivery_delivered === null || row.canvas_delivery_delivered === undefined ? null : row.canvas_delivery_delivered === true,
});

export interface ReconcileResult {
  readonly ok: boolean;
  readonly action: ReconcileAction;
  readonly applied: number;
  readonly remaining_unknown: number;
  readonly usage_awaiting_verification_count?: number;
  readonly blocking_undecided_count?: number;
  readonly summary: ReconcileSummary;
}

const AWAITING_USAGE_SQL_COUNT = `
SELECT count(*)::int AS count
FROM job_attempt_effects e
JOIN job_attempts a ON a.id = e.attempt_id
JOIN jobs j ON j.id = e.job_id
LEFT JOIN job_usage_ledger l
  ON l.attempt_id = e.attempt_id
 AND l.effect_id = e.effect_id
 AND l.job_id = e.job_id
 AND l.project_id = j.project_id
WHERE e.status = 'unknown'
  AND a.status <> 'active'
  AND e.effect_kind = 'gateway_model_request'
  AND e.settlement_json->>'result' = 'unknown_effect'
  AND l.job_id = e.job_id
  AND l.settlement_status = 'unknown'
  AND l.source IN ('gateway_error','gateway_response','gateway_stream')
  AND l.job_token_id::text = e.resource_identity_json->>'job_token_id'
  AND l.request_no::text = e.resource_identity_json->>'request_no'
  AND l.workload = e.intent_json->>'workload'`;

async function countAwaitingUsageNonActive(db: MigrationConnection): Promise<number> {
  try {
    const rows = (await db.unsafe(AWAITING_USAGE_SQL_COUNT)) as { count?: number | string }[];
    const value = Number(rows?.[0]?.count ?? 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * Classify the current unknown/effect_pending backlog.
 *
 * Read-only by construction: `scan` never writes, and it is the default action so an
 * operator sees the residue before any settlement happens.
 */
export async function scanUnknownEffects(db: MigrationConnection, limit = DEFAULT_RECONCILE_LIMIT) {
  // SAFETY: the projection above fixes every column name and type; postgres returns
  // exactly one row object per unknown effect, and toEvidence() re-validates each field.
  const rows = (await db.unsafe(EVIDENCE_QUERY(limit))) as EvidenceRow[];
  const effects = rows.map(toEvidence);
  return { effects, summary: summarizeEvidence(effects) };
}

/**
 * Settle the provable effects and report the residue.
 *
 * Idempotency and safety:
 *   - one UPDATE per classification group, each restricted to rows still in
 *     `unknown`/`effect_pending` — a concurrent kernel settlement always wins and the
 *     statement simply matches zero rows on a re-run;
 *   - every written row records `reconciled_by` and `reconcile_operation_id`;
 *   - undecided effects are never touched, so their `unknown` status keeps blocking
 *     the upgrade until a human supplies the missing evidence.
 */
/**
 * Job-scoped reconciliation (#874 P1-4).
 *
 * The Reaper used to fail a `waiting_human` Job for "human timeout" even when the
 * reason it never completed was an unreconciled platform effect. Before that verdict
 * the caller reconciles this Job's effects: whatever the evidence proves is settled
 * here, and the caller reports the residue explicitly instead of treating it as a
 * human problem.
 *
 * Semantics match the global runner: only `auto` classifications are settled, the
 * status guard keeps a concurrent kernel settlement authoritative, and nothing is
 * replayed.
 */
export async function reconcileJobEffects(
  db: MigrationConnection,
  jobId: string,
  operationId: string,
): Promise<{ applied: number; remaining: number; remainingKinds: string[] }> {
  if (typeof operationId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) throw new Error("INVALID_RECONCILE_OPERATION_ID");
  const rows = (await db.unsafe(JOB_EVIDENCE_QUERY(quoteLiteral(jobId)))) as EvidenceRow[];
  const effects = rows.map(toEvidence);
  const groups = new Map<string, { ids: string[]; classification: Extract<EffectClassification, { decision: "auto" }> }>();
  const undecided: EffectEvidence[] = [];
  for (const effect of effects) {
    const classification = classifyEffect(effect);
    if (classification.decision !== "auto") {
      undecided.push(effect);
      continue;
    }
    const key = JSON.stringify(classification.settlement);
    const existing = groups.get(key);
    if (existing) existing.ids.push(effect.id);
    else groups.set(key, { ids: [effect.id], classification });
  }
  let applied = 0;
  for (const { ids, classification } of groups.values()) {
    const payload = JSON.stringify({ ...classification.settlement, reconciled_by: "reaper-pre-timeout", reconcile_operation_id: operationId });
    const settled = (await db.unsafe(
      `UPDATE job_attempt_effects
          SET status = 'settled',
              settlement_json = settlement_json || ${quoteLiteral(payload)}::jsonb,
              settled_at = now(),
              updated_at = now()
        WHERE id = ANY(${quoteUuidArray(ids)}::uuid[])
          AND status IN ('unknown', 'effect_pending')
        RETURNING id`,
    )) as { id: string }[];
    applied += settled.length;
  }
  return {
    applied,
    remaining: undecided.length,
    remainingKinds: [...new Set(undecided.map((effect) => effect.effectKind))].sort(),
  };
}

const JOB_EVIDENCE_QUERY = (quotedJobId: string) => `
SELECT e.id::text AS id,
       e.effect_kind,
       a.status AS attempt_status,
       coalesce(j.sandbox_id, a.sandbox_id) AS sandbox_id,
       ${SETTLED_GATEWAY_USAGE_COUNT_SQL} AS usage_rows,
       coalesce(
         (SELECT b.source_node_id::text FROM canvas_broadcasts b
           WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id
             AND b.attempt_id = e.attempt_id LIMIT 1),
         (SELECT coalesce(m.target_node_id, m.human_node_id)::text FROM human_messages m
           WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
             AND m.attempt_id = e.attempt_id LIMIT 1)
       ) AS canvas_node_id,
       (EXISTS (SELECT 1 FROM canvas_broadcasts b
          WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id AND b.attempt_id = e.attempt_id)
        OR EXISTS (SELECT 1 FROM human_messages m
          WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
            AND m.attempt_id = e.attempt_id)) AS canvas_receipt_present,
       (EXISTS (SELECT 1 FROM canvas_broadcasts b
          WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id AND b.attempt_id = e.attempt_id
            AND b.delivery_status = 'injected' AND b.delivered_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM human_messages m
          WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
            AND m.delivery_status IN ('injected','acknowledged') AND m.delivered_at IS NOT NULL
            AND m.attempt_id = e.attempt_id)) AS canvas_delivery_delivered
FROM job_attempt_effects e
JOIN job_attempts a ON a.id = e.attempt_id
JOIN jobs j ON j.id = e.job_id
WHERE e.job_id = ${quotedJobId}::uuid AND e.status IN ('unknown', 'effect_pending')
  AND a.status <> 'active'
ORDER BY e.created_at, e.id`;

/**
 * Canvas-scoped evidence-only reconciliation (#1624).
 *
 * When a human replies to a waiting Hub (e.g. `reconcile`) and the platform resumes it,
 * settle any provable (`decision === "auto"`) effects on non-active sibling attempts of
 * the same canvas; never settle `undecided` rows, never touch active attempts, and never
 * alter `replay_policy` or `job_usage_ledger`.
 */
export async function reconcileCanvasEffects(
  db: MigrationConnection,
  canvasId: string,
  excludeJobId: string | null,
  operationId: string,
): Promise<{ applied: number; remaining: number; remainingKinds: string[] }> {
  if (typeof canvasId !== "string" || canvasId.trim().length === 0 || canvasId.length > 256) throw new Error("INVALID_CANVAS_ID");
  if (excludeJobId !== null && !UUID_RE.test(excludeJobId)) throw new Error("INVALID_JOB_ID");
  if (typeof operationId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) throw new Error("INVALID_RECONCILE_OPERATION_ID");
  const excludeClause = excludeJobId ? ` AND e.job_id <> ${quoteLiteral(excludeJobId)}::uuid` : "";
  const rows = (await db.unsafe(`
SELECT e.id::text AS id,
       e.effect_kind,
       a.status AS attempt_status,
       coalesce(j.sandbox_id, a.sandbox_id) AS sandbox_id,
       ${SETTLED_GATEWAY_USAGE_COUNT_SQL} AS usage_rows,
       coalesce(
         (SELECT b.source_node_id::text FROM canvas_broadcasts b
           WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id
             AND b.attempt_id = e.attempt_id LIMIT 1),
         (SELECT coalesce(m.target_node_id, m.human_node_id)::text FROM human_messages m
           WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
             AND m.attempt_id = e.attempt_id LIMIT 1)
       ) AS canvas_node_id,
       (EXISTS (SELECT 1 FROM canvas_broadcasts b
          WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id AND b.attempt_id = e.attempt_id)
        OR EXISTS (SELECT 1 FROM human_messages m
          WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
            AND m.attempt_id = e.attempt_id)) AS canvas_receipt_present,
       (EXISTS (SELECT 1 FROM canvas_broadcasts b
          WHERE b.target_job_id = e.job_id AND b.effect_id = e.effect_id AND b.attempt_id = e.attempt_id
            AND b.delivery_status = 'injected' AND b.delivered_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM human_messages m
          WHERE m.target_job_id = e.job_id AND 'human_message:' || m.id::text = e.effect_id
            AND m.delivery_status IN ('injected','acknowledged') AND m.delivered_at IS NOT NULL
            AND m.attempt_id = e.attempt_id)) AS canvas_delivery_delivered
FROM job_attempt_effects e
JOIN job_attempts a ON a.id = e.attempt_id
JOIN jobs j ON j.id = e.job_id
LEFT JOIN job_usage_ledger l
  ON l.attempt_id = e.attempt_id
 AND l.effect_id = e.effect_id
 AND l.job_id = e.job_id
 AND l.project_id = j.project_id
WHERE j.canvas_id = ${quoteLiteral(canvasId)}
  AND j.type NOT IN ('report')${excludeClause}
  AND (e.status = 'effect_pending' OR (e.status = 'unknown' AND NOT (${GATEWAY_USAGE_AWAITING_VERIFICATION_SQL})))
  AND a.status <> 'active'
ORDER BY e.created_at, e.id
LIMIT ${DEFAULT_RECONCILE_LIMIT}`)) as EvidenceRow[];
  const effects = rows.map(toEvidence);
  const groups = new Map<string, { ids: string[]; classification: Extract<EffectClassification, { decision: "auto" }> }>();
  const undecided: EffectEvidence[] = [];
  for (const effect of effects) {
    const classification = classifyEffect(effect);
    if (classification.decision !== "auto") {
      undecided.push(effect);
      continue;
    }
    const key = JSON.stringify(classification.settlement);
    const existing = groups.get(key);
    if (existing) existing.ids.push(effect.id);
    else groups.set(key, { ids: [effect.id], classification });
  }
  let applied = 0;
  for (const { ids, classification } of groups.values()) {
    const payload = JSON.stringify({ ...classification.settlement, reconciled_by: "human-continuation-reconcile", reconcile_operation_id: operationId });
    const settled = (await db.unsafe(
      `UPDATE job_attempt_effects
          SET status = 'settled',
              settlement_json = settlement_json || ${quoteLiteral(payload)}::jsonb,
              settled_at = now(),
              updated_at = now()
        WHERE id = ANY(${quoteUuidArray(ids)}::uuid[])
          AND status IN ('unknown', 'effect_pending')
        RETURNING id`,
    )) as { id: string }[];
    applied += settled.length;
  }
  return {
    applied,
    remaining: undecided.length,
    remainingKinds: [...new Set(undecided.map((effect) => effect.effectKind))].sort(),
  };
}

/**
 * Settle one effect from operator-supplied evidence. Returns `false` when the row is no
 * longer pending (a concurrent settlement already happened), so a retry is safe.
 */
export async function settleEffectByOperator(
  db: MigrationConnection,
  input: OperatorSettleInput,
  actor?: { type: string; id: string | null; name: string },
): Promise<{ settled: boolean; effect_id: string; outcome: OperatorSettleOutcome }> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(input.effect_id)) {
    throw new Error("INVALID_EFFECT_ID");
  }
  if (!OPERATOR_SETTLE_OUTCOMES.includes(input.outcome)) throw new Error("INVALID_SETTLE_OUTCOME");
  if (typeof input.evidence !== "string" || input.evidence.trim().length < 8 || input.evidence.length > 512) {
    throw new Error("INVALID_SETTLE_EVIDENCE");
  }
  if (typeof input.operation_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.operation_id)) {
    throw new Error("INVALID_RECONCILE_OPERATION_ID");
  }
  const payload = JSON.stringify({
    outcome: input.outcome,
    reconciled_by: "operator-settlement",
    reconcile_operation_id: input.operation_id,
    operator_evidence: input.evidence.trim(),
    ...(actor ? { operator_actor: actor } : {}),
  });
  // #908 review P1: an effect belonging to a still-active attempt must never be settled
  // from the outside — the kernel still owns that outcome, and settling it would pre-empt
  // the normal settlement path.
  const rows = (await db.unsafe(
    `UPDATE job_attempt_effects e
        SET status = 'settled',
            settlement_json = e.settlement_json || ${quoteLiteral(payload)}::jsonb,
            evidence_ref = ${quoteLiteral(`operator:${input.operation_id}`)},
            settled_at = now(),
            updated_at = now()
      WHERE e.id = ${quoteLiteral(input.effect_id)}::uuid
        AND e.status IN ('unknown', 'effect_pending')
        AND NOT EXISTS (
          SELECT 1 FROM job_attempts a WHERE a.id = e.attempt_id AND a.status = 'active'
        )
      RETURNING e.id`,
  )) as { id: string }[];
  return { settled: rows.length > 0, effect_id: input.effect_id, outcome: input.outcome };
}

/** Count of effects the kernel still considers unreconciled. */
export async function countUnsettledEffects(db: MigrationConnection): Promise<number> {
  const rows = (await db.unsafe(
    `SELECT count(*)::int AS count FROM job_attempt_effects WHERE status IN ('unknown', 'effect_pending')`,
  )) as { count: number }[];
  const count = Number(rows[0]?.count);
  if (rows.length !== 1 || !Number.isSafeInteger(count) || count < 0 || rows[0]?.count == null) {
    throw new Error("INVALID_UNSETTLED_EFFECT_COUNT");
  }
  return count;
}

export async function runEffectReconcile(db: MigrationConnection, input: ReconcileRequest): Promise<ReconcileResult> {
  if (!RECONCILE_ACTIONS.includes(input.action)) throw new Error("INVALID_RECONCILE_ACTION");
  if (typeof input.operation_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.operation_id)) throw new Error("INVALID_RECONCILE_OPERATION_ID");
  const limit = input.limit ?? DEFAULT_RECONCILE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_RECONCILE_LIMIT) throw new Error("INVALID_RECONCILE_LIMIT");

  const { effects, summary } = await scanUnknownEffects(db, limit);
  if (input.action === "scan") {
    const awaitingUsage = summary.undecided_count > 0 ? await countAwaitingUsageNonActive(db) : 0;
    const blockingUndecided = Math.max(0, summary.undecided_count - awaitingUsage);
    return {
      ok: summary.undecided_count === 0,
      action: "scan",
      applied: 0,
      remaining_unknown: summary.unknown_total,
      usage_awaiting_verification_count: awaitingUsage,
      blocking_undecided_count: blockingUndecided,
      summary,
    };
  }

  const groups = new Map<string, { ids: string[]; classification: Extract<EffectClassification, { decision: "auto" }> }>();
  for (const effect of effects) {
    const classification = classifyEffect(effect);
    if (classification.decision !== "auto") continue;
    const key = JSON.stringify(classification.settlement);
    const existing = groups.get(key);
    if (existing) existing.ids.push(effect.id);
    else groups.set(key, { ids: [effect.id], classification });
  }

  let applied = 0;
  for (const { ids, classification } of groups.values()) {
    const payload = JSON.stringify({ ...classification.settlement, reconciled_by: "reconcile-effects", reconcile_operation_id: input.operation_id });
      // SAFETY: the statement returns only `id` for rows it actually settled, and the
    // caller counts that number; no other column is read back.
    const rows = (await db.unsafe(
      `UPDATE job_attempt_effects
          SET status = 'settled',
              settlement_json = settlement_json || ${quoteLiteral(payload)}::jsonb,
              settled_at = now(),
              updated_at = now()
        WHERE id = ANY(${quoteUuidArray(ids)}::uuid[])
          AND status IN ('unknown', 'effect_pending')
        RETURNING id`,
    )) as { id: string }[];
    applied += rows.length;
  }

  const remaining = await scanUnknownEffects(db, limit);
  const awaitingUsage = remaining.summary.undecided_count > 0 ? await countAwaitingUsageNonActive(db) : 0;
  const blockingUndecided = Math.max(0, remaining.summary.undecided_count - awaitingUsage);
  return {
    ok: remaining.summary.undecided_count === 0,
    action: "apply",
    applied,
    remaining_unknown: remaining.summary.unknown_total,
    usage_awaiting_verification_count: awaitingUsage,
    blocking_undecided_count: blockingUndecided,
    summary: remaining.summary,
  };
}
