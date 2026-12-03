import { continuationBudgetScope } from "../job-control/continuation-budget.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { gatewayUsageAwaitingVerification } from "../job-attempt/gateway-usage-evidence.js";
import { readRepairGenerationOwner } from "../job-attempt/repair-generation.js";

export type RepairTokenBudget = {
  receipt_ref: string;
  attempt_id: string;
  limit_tokens: number | null;
  generation_ref?: string | null;
  deadline?: string | null;
  known_tokens: number;
  remaining_tokens: number | null;
  usage_status: "known" | "pending" | "unknown";
};

/** Freeze 0 as unlimited; historical null/missing receipts retain their closed policy. */
export function configuredRepairTokenLimit(): number | null {
  const value = config.gateway.repairMaxTokens;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

type BudgetReceipt = { event_id: string; payload_json: RepairReceiptPayload };
/** Only the fields this projection reads; the rest of the receipt is not our contract. */
type RepairReceiptPayload = {
  repair_token_limit?: number | null;
  execution_deadline?: string | null;
  attempt_id?: string;
};
type BudgetUsageRow = { status: string; settlement_status: string | null; total_tokens: unknown; accounting_pending?: boolean };
type BudgetOwner = { attempt_id: string | null; generation_ref: string | null; deadline: string | null };

/** Single composition point so the batch and single reads cannot drift apart. */
function composeRepairTokenBudget(
  receipt: BudgetReceipt,
  usageRows: readonly BudgetUsageRow[],
  owner: BudgetOwner,
): { budget: RepairTokenBudget; onlyAccountingPending: boolean } {
  const payload: RepairReceiptPayload = receipt.payload_json;
  const limit = payload.repair_token_limit;
  let known = 0;
  let state: RepairTokenBudget["usage_status"] = "known";
  let hasOtherUnsettledUsage = false;
  for (const row of usageRows) {
    if (row.status === "effect_pending" && row.settlement_status == null) {
      if (state !== "unknown") state = "pending";
      hasOtherUnsettledUsage = true;
    } else if (row.status !== "settled" || row.settlement_status !== "settled") {
      state = "unknown";
      hasOtherUnsettledUsage ||= row.accounting_pending !== true;
    }
    if (row.settlement_status === "settled") {
      const count = Number(row.total_tokens);
      if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(known + count)) {
        state = "unknown";
        hasOtherUnsettledUsage = true;
      } else known += count;
    }
  }
  const cap = typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
  const budget: RepairTokenBudget = { receipt_ref: String(receipt.event_id), attempt_id: owner.attempt_id ?? "",
    generation_ref: owner.generation_ref,
    deadline: owner.deadline && payload.execution_deadline
      ? new Date(Math.min(Date.parse(owner.deadline), Date.parse(payload.execution_deadline))).toISOString()
      : owner.deadline ?? payload.execution_deadline ?? null, limit_tokens: cap, known_tokens: known,
    remaining_tokens: state === "known" && cap !== null && cap > 0 ? Math.max(0, cap - known) : null, usage_status: state };
  return { budget, onlyAccountingPending: state === "unknown" && !hasOtherUnsettledUsage };
}

/** 用量状态和余额始终反映真实账本。仅完成校验使用例外条件。 */
async function readRepairTokenBudgetAssessment(db: typeof sql, jobId: string) {
  const { jobIds, rootId } = await continuationBudgetScope(db, jobId);
  const [first] = await db<BudgetReceipt[]>`SELECT event_id,payload_json FROM events WHERE job_id=ANY(${jobIds}::uuid[])
    AND type='control_receipt' AND payload_json->>'operation'='mark_job_done'
    AND payload_json->>'status'='rejected' ORDER BY created_at,id LIMIT 1`;
  if (!first) return null;
  const rows = await db<BudgetUsageRow[]>`SELECT e.status,l.settlement_status,l.total_tokens,
    (${gatewayUsageAwaitingVerification(db)} AND l.project_id=j.project_id) AS accounting_pending FROM job_attempt_effects e
    JOIN jobs j ON j.id=e.job_id
    LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
    WHERE e.job_id=ANY(${jobIds}::uuid[]) AND e.effect_kind='gateway_model_request'
    AND e.intent_json->>'repair_receipt_ref'=${String(first.event_id)}`;
  const owner = await readRepairGenerationOwner(db, rootId, String(first.payload_json.attempt_id));
  return composeRepairTokenBudget(first, rows, owner);
}

/** 调用方持有 Job 锁。返回账本投影，不暴露完成例外。 */
export async function readRepairTokenBudget(db: typeof sql, jobId: string): Promise<RepairTokenBudget | null> {
  return (await readRepairTokenBudgetAssessment(db, jobId))?.budget ?? null;
}

export async function readCompletionRepairTokenBudget(db: typeof sql, jobId: string) {
  return readRepairTokenBudgetAssessment(db, jobId);
}

/**
 * Batch projection for read-only list surfaces: same figures as the single read, in
 * three queries instead of three per Job. Jobs without a rejected completion receipt
 * are absent from the map, exactly like the single read returning null.
 */
export async function readRepairTokenBudgets(db: typeof sql, jobIds: readonly string[]): Promise<Map<string, RepairTokenBudget>> {
  const budgets = new Map<string, RepairTokenBudget>();
  const ids = [...new Set(jobIds)];
  if (!ids.length) return budgets;
  const members = await db<Array<{ requested_id: string; root_id: string; member_id: string }>>`
    SELECT requested.id AS requested_id,COALESCE(requested.budget_owner_job_id,requested.id) AS root_id,
      member.id AS member_id FROM jobs requested JOIN jobs member
      ON COALESCE(member.budget_owner_job_id,member.id)=COALESCE(requested.budget_owner_job_id,requested.id)
    WHERE requested.id=ANY(${ids}::uuid[])`;
  const roots = [...new Set(members.map(row => String(row.root_id)))];
  const allIds = [...new Set(members.map(row => String(row.member_id)))];
  const receipts = await db<Array<BudgetReceipt & { root_id: string; owner_attempt_id: string | null;
    generation_ref: string | null; generation_deadline: string | null }>>`
    SELECT DISTINCT ON (COALESCE(j.budget_owner_job_id,j.id))
      COALESCE(j.budget_owner_job_id,j.id) AS root_id,e.event_id,e.payload_json,
      generation.owner_attempt_id,generation.generation_ref,generation.generation_deadline
    FROM events e JOIN jobs j ON j.id=e.job_id
    LEFT JOIN LATERAL (SELECT a.id AS owner_attempt_id,g.event_id AS generation_ref,
        g.payload_json->>'deadline' AS generation_deadline
      FROM events g JOIN jobs gj ON gj.id=g.job_id
      LEFT JOIN job_attempts a ON a.job_id=COALESCE((g.payload_json->>'target_job_id')::uuid,g.job_id)
        AND a.attempt_no=(g.payload_json->>'target_attempt_no')::int
      WHERE COALESCE(gj.budget_owner_job_id,gj.id)=COALESCE(j.budget_owner_job_id,j.id)
        AND g.type='control_receipt' AND g.payload_json->>'authority'='scheduler'
        AND g.payload_json->>'subtype'='repair_generation'
      ORDER BY g.created_at DESC,g.id DESC LIMIT 1) generation ON true
    WHERE COALESCE(j.budget_owner_job_id,j.id)=ANY(${roots}::uuid[]) AND e.type='control_receipt'
      AND e.payload_json->>'operation'='mark_job_done' AND e.payload_json->>'status'='rejected'
    ORDER BY COALESCE(j.budget_owner_job_id,j.id),e.created_at,e.id`;
  const usages = await db<Array<BudgetUsageRow & { receipt_ref: string }>>`
    SELECT e.status,l.settlement_status,l.total_tokens,e.intent_json->>'repair_receipt_ref' AS receipt_ref
    FROM job_attempt_effects e LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
    WHERE e.job_id=ANY(${allIds}::uuid[]) AND e.effect_kind='gateway_model_request'
      AND e.intent_json->>'repair_receipt_ref'=ANY(${receipts.map(row => String(row.event_id))}::text[])`;
  const byRoot = new Map(receipts.map(receipt => [String(receipt.root_id), composeRepairTokenBudget(receipt,
    usages.filter(row => row.receipt_ref === receipt.event_id), {
      attempt_id: receipt.generation_ref ? receipt.owner_attempt_id : receipt.payload_json.attempt_id ?? null,
      generation_ref: receipt.generation_ref, deadline: receipt.generation_deadline,
    }).budget]));
  for (const member of members) {
    const budget = byRoot.get(String(member.root_id));
    if (budget) budgets.set(String(member.requested_id), budget);
  }
  return budgets;
}

export class RepairTokenBudgetError extends Error {
  constructor(readonly code: string, message: string, readonly budget?: RepairTokenBudget) { super(message); }
}

/** Bound generated output as well as admission. Input/cache cost is known only after the response. */
export function boundRepairOutput(body: unknown, path: string, remaining: number | null): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body) || Buffer.isBuffer(body)) {
    throw new RepairTokenBudgetError("REPAIR_PROTOCOL_UNSUPPORTED", "Repair requires a supported JSON model request");
  }
  const normalized = path.replace(/^\/?(?:v1\/)?/u, "");
  let field: string;
  switch (normalized) {
    case "messages":
    case "completions": field = "max_tokens"; break;
    case "chat/completions": field = "max_completion_tokens"; break;
    case "responses": field = "max_output_tokens"; break;
    default: throw new RepairTokenBudgetError("REPAIR_PROTOCOL_UNSUPPORTED", "Repair usage is unsupported for this upstream protocol");
  }
  const input = body as Record<string, unknown>;
  if ((input.n !== undefined && input.n !== 1) || (input.best_of !== undefined && input.best_of !== 1)
    || (normalized === "completions" && typeof input.prompt !== "string")) {
    throw new RepairTokenBudgetError("REPAIR_PROTOCOL_UNSUPPORTED", "Repair supports one completion and no batch or best-of generation");
  }
  const cap = (value: unknown): number | undefined => {
    if (value === undefined) return remaining ?? undefined;
    if (!Number.isSafeInteger(value) || Number(value) <= 0) {
      throw new RepairTokenBudgetError("REPAIR_PROTOCOL_UNSUPPORTED", "Repair output limit must be a positive integer");
    }
    return remaining === null ? Number(value) : Math.min(Number(value), remaining);
  };
  const output: Record<string, unknown> = { ...input };
  const outputCap = cap(input[field]);
  if (outputCap !== undefined) output[field] = outputCap;
  if (normalized === "chat/completions") {
    if ("max_tokens" in output) {
      const legacyCap = cap(input.max_tokens);
      output.max_tokens = outputCap === undefined ? legacyCap : Math.min(legacyCap!, outputCap);
      delete output.max_completion_tokens;
    }
    // Provider-generated terminal usage is required; model/tool contents never substitute for it.
    if (output.stream === true) output.stream_options = { ...(typeof input.stream_options === "object" && input.stream_options ? input.stream_options : {}), include_usage: true };
  }
  return output;
}

/** Pending effects reserve the entire remaining allowance until authoritative settlement. */
export function assertRepairTokenBudget(budget: RepairTokenBudget | null, newRequest: boolean, onlyAccountingPending = false): void {
  if (!budget) return;
  if (budget.deadline && Date.parse(budget.deadline) <= Date.now()) throw new RepairTokenBudgetError(
    "REPAIR_DEADLINE_EXHAUSTED", "Original completion repair deadline exhausted; stop this execution", budget);
  const completionAccountingException = !newRequest && onlyAccountingPending && budget.usage_status === "unknown";
  if (budget.usage_status !== "known" && !completionAccountingException) throw new RepairTokenBudgetError(
    budget.usage_status === "pending" ? "REPAIR_USAGE_PENDING" : "REPAIR_USAGE_UNKNOWN",
    "Repair usage is not settled; reconcile the existing request before continuing", budget);
  if (newRequest && budget.limit_tokens === null) throw new RepairTokenBudgetError(
    "REPAIR_TOKEN_LIMIT_UNCONFIGURED", "The frozen repair policy does not permit model requests", budget);
  if (budget.limit_tokens && budget.known_tokens >= budget.limit_tokens) throw new RepairTokenBudgetError(
    "REPAIR_TOKEN_EXHAUSTED", "Repair token allowance exhausted; stop and request human intervention", budget);
}

/** The Job lock also serializes admission against the first rejection and terminal acceptance. */
/** #1260: the advisory allowance read passes `lock: false` so it never queues behind
 * admission's Job/Attempt locks; authoritative admission keeps the locked form. */
export async function admitGatewayRepair(db: typeof sql, jobId: string, attemptId: string,
  options: { lock?: boolean } = {}): Promise<RepairTokenBudget | null> {
  // 仓库约定：不把 postgres.js 片段嵌套进另一个模板，因此两条静态语句分开写。
  const [job] = options.lock === false
    ? await db`SELECT status,lease_expires_at>clock_timestamp() AS leased,
        COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second')>clock_timestamp() AS within_time
        FROM jobs WHERE id=${jobId}`
    : await db`SELECT status,lease_expires_at>clock_timestamp() AS leased,
        COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second')>clock_timestamp() AS within_time
        FROM jobs WHERE id=${jobId} FOR UPDATE`;
  const budget = await readRepairTokenBudget(db, jobId);
  if (!budget) return null;
  if (budget.attempt_id !== attemptId) throw new RepairTokenBudgetError(
    "REPAIR_ATTEMPT_CHANGED", "Another Attempt cannot resume the original repair session", budget);
  const [attempt] = options.lock === false
    ? await db`SELECT id FROM job_attempts WHERE id=${attemptId} AND job_id=${jobId}
        AND status='active' AND NOT cancel_requested`
    : await db`SELECT id FROM job_attempts WHERE id=${attemptId} AND job_id=${jobId}
        AND status='active' AND NOT cancel_requested FOR UPDATE`;
  if (!job || job.status !== "running" || !job.leased || !job.within_time || !attempt) {
    throw new RepairTokenBudgetError("REPAIR_JOB_INACTIVE", "Repair requires an active Job, Attempt, lease and time budget", budget);
  }
  const [accepted] = await db`SELECT event_id FROM events WHERE job_id=${jobId} AND type='control_receipt'
    AND payload_json->>'operation'='mark_job_done' AND payload_json->>'status'='persisted_deferred' LIMIT 1`;
  if (accepted) throw new RepairTokenBudgetError("COMPLETION_ALREADY_ACCEPTED", "Completion already accepted; reconcile its receipt", budget);
  assertRepairTokenBudget(budget, true);
  return budget;
}

/** Caller holds the Job lock; an explicit total ceiling covers every model request and token rotation. */
export async function readJobTokenAllowance(db: typeof sql, jobId: string, budget?: RepairTokenBudget): Promise<number | null> {
  const { jobIds } = await continuationBudgetScope(db, jobId);
  const [totalLimit] = await db`SELECT MIN(max_tokens) AS cap FROM job_tokens WHERE job_id=ANY(${jobIds}::uuid[]) AND max_tokens IS NOT NULL`;
  if (totalLimit?.cap != null) {
    const [usage] = await db`SELECT COALESCE(SUM(l.total_tokens) FILTER (WHERE l.settlement_status='settled'),0) AS total,
      COUNT(*) FILTER (WHERE e.status='effect_pending' AND l.id IS NULL) AS pending,
      COUNT(*) FILTER (WHERE (e.status<>'settled' OR l.settlement_status IS DISTINCT FROM 'settled')
        AND NOT (e.status='effect_pending' AND l.id IS NULL)) AS unresolved
      FROM job_attempt_effects e LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
      WHERE e.job_id=ANY(${jobIds}::uuid[]) AND e.effect_kind='gateway_model_request'`;
    const total = Number(usage.total), cap = Number(totalLimit.cap);
    if (Number(usage.unresolved) > 0 || !Number.isSafeInteger(total) || !Number.isSafeInteger(cap)) {
      throw new RepairTokenBudgetError("JOB_TOKEN_USAGE_UNKNOWN", "Job token usage requires reconciliation", budget);
    }
    if (Number(usage.pending) > 0) throw new RepairTokenBudgetError("JOB_TOKEN_USAGE_PENDING", "Job token allowance is reserved by an unsettled request", budget);
    if (total >= cap) throw new RepairTokenBudgetError("JOB_TOKEN_EXHAUSTED", "Job token allowance exhausted", budget);
    return cap - total;
  }
  return null;
}

/** Before starting a successor runner; settlement paths must remain available after expiry. */
export async function assertRepairExecutionOwner(db: typeof sql, jobId: string, attemptId: string): Promise<void> {
  const budget = await readRepairTokenBudget(db, jobId);
  if (!budget) return;
  if (budget.attempt_id !== attemptId) throw new RepairTokenBudgetError("REPAIR_ATTEMPT_CHANGED", "No Scheduler generation authorizes this execution", budget);
  assertRepairTokenBudget(budget, true);
}
