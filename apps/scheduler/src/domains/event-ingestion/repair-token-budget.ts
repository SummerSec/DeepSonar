import { ModelTokenBudget } from "@deepsonar/shared-types";
import { continuationBudgetScope } from "../job-control/continuation-budget.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { gatewayUsageAwaitingVerification } from "../job-attempt/gateway-usage-evidence.js";
import { readRepairGenerationOwner } from "../job-attempt/repair-generation.js";
import { completionReceiptId, controlInputDigest } from "./control-receipt.js";

export type RepairTokenBudget = {
  receipt_ref: string;
  attempt_id: string;
  limit_tokens: number | null;
  generation_ref?: string | null;
  deadline?: string | null;
  known_tokens: number;
  reserved_tokens?: number;
  remaining_tokens: number | null;
  usage_status: "known" | "pending" | "unknown";
};

export type RepairReservationBound = {
  boundTokens: number;
  basis: {
    schema: "deepsonar.repair-reservation-bound/v1";
    protocol: "messages" | "chat/completions" | "completions" | "responses";
    provider: string;
    model: string;
    endpoint_origin: string;
    max_input_and_cache_tokens: number;
    upper_bound_source: "platform_verified_endpoint_contract";
    output_cap_tokens: number;
  };
};

export type RepairRequestBinding = {
  provider?: string | null;
  model?: string | null;
  upstreamOrigin?: string | null;
};

export type RepairTokenBudgetAssertionOptions = {
  reservedTokens?: number;
  allUnknownBounded?: boolean;
  hasPending?: boolean;
};

/** Freeze 0 as unlimited; historical null/missing receipts retain their closed policy. */
export function configuredRepairTokenLimit(): number | null {
  const value = config.gateway.repairMaxTokens;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseStoredPositiveInt(value: unknown): number | null {
  if (typeof value === "number") return positiveSafeInt(value);
  if (typeof value !== "string" || !/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeHttpOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hasOnlyClientTools(tools: unknown, protocol: RepairReservationBound["basis"]["protocol"]): boolean {
  if (tools === undefined) return true;
  if (!Array.isArray(tools)) return false;
  for (const item of tools) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const type = (item as Record<string, unknown>).type;
    if (protocol === "messages") {
      if (type !== undefined && type !== "custom") return false;
    } else if (type !== "function") {
      return false;
    }
  }
  return true;
}

/**
 * Compute a conservative single-request token upper bound ONLY when the frozen Job
 * snapshot carries a platform-verified billing upper bound matching the exact bound
 * provider, model, protocol and upstream endpoint origin, plus an explicit request
 * output cap. Never treats /models catalog self-declarations, client-configured hints,
 * partial streaming usage, or model-name guesses as trustworthy upper bounds (fail closed).
 */
export function computeRepairReservationBound(
  body: unknown,
  upstreamPath: string,
  snapshot: unknown,
  binding?: RepairRequestBinding,
): RepairReservationBound | null {
  if (!body || typeof body !== "object" || Array.isArray(body) || Buffer.isBuffer(body)) return null;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const normalized = upstreamPath.replace(/^\/?(?:v1\/)?/u, "");
  if (normalized !== "messages" && normalized !== "chat/completions"
    && normalized !== "completions" && normalized !== "responses") return null;
  const input = body as Record<string, unknown>;
  if ((input.n !== undefined && input.n !== 1) || (input.best_of !== undefined && input.best_of !== 1)
    || (normalized === "completions" && typeof input.prompt !== "string")) return null;
  if (input.previous_response_id !== undefined && input.previous_response_id !== null) return null;
  if (input.conversation !== undefined && input.conversation !== null) return null;
  if (input.container !== undefined && input.container !== null) return null;
  if (input.mcp_servers !== undefined && (!Array.isArray(input.mcp_servers) || input.mcp_servers.length > 0)) return null;
  if (!hasOnlyClientTools(input.tools, normalized)) return null;

  let outputCap: number | null;
  if (normalized === "messages" || normalized === "completions") {
    outputCap = positiveSafeInt(input.max_tokens);
  } else if (normalized === "responses") {
    outputCap = positiveSafeInt(input.max_output_tokens);
  } else {
    const hasCompletionCap = input.max_completion_tokens !== undefined;
    const hasLegacyCap = input.max_tokens !== undefined;
    if (!hasCompletionCap && !hasLegacyCap) return null;
    const completionCap = hasCompletionCap ? positiveSafeInt(input.max_completion_tokens) : null;
    const legacyCap = hasLegacyCap ? positiveSafeInt(input.max_tokens) : null;
    if ((hasCompletionCap && completionCap === null) || (hasLegacyCap && legacyCap === null)) return null;
    outputCap = completionCap !== null && legacyCap !== null
      ? Math.min(completionCap, legacyCap) : (completionCap ?? legacyCap);
  }
  if (outputCap === null) return null;

  const boundProvider = nonEmptyTrimmed(binding?.provider);
  const boundModel = nonEmptyTrimmed(binding?.model ?? input.model);
  const boundOrigin = normalizeHttpOrigin(binding?.upstreamOrigin);
  if (!boundProvider || !boundModel || !boundOrigin) return null;

  const frozen = snapshot as Record<string, unknown>;
  const providerModel = frozen.provider_model;
  if (providerModel !== undefined && providerModel !== null) {
    if (typeof providerModel !== "object" || Array.isArray(providerModel)) return null;
    const pm = providerModel as Record<string, unknown>;
    if (pm.passthrough === true || pm.health_status === "passthrough_allowed") return null;
  }

  // /models catalog self-declarations (`model_budget.context_window_tokens.declared`) do not
  // prove endpoint-enforced input+cache+output billing caps; require an explicit verified contract.
  const contractRaw = frozen.repair_billing_upper_bound;
  if (!contractRaw || typeof contractRaw !== "object" || Array.isArray(contractRaw)) return null;
  const contract = contractRaw as Record<string, unknown>;
  if (contract.schema !== "deepsonar.verified-billing-upper-bound/v1") return null;
  if (contract.verification_source !== "platform_verified_endpoint_contract") return null;
  const contractProvider = nonEmptyTrimmed(contract.provider);
  const contractModel = nonEmptyTrimmed(contract.model);
  const contractOrigin = normalizeHttpOrigin(contract.endpoint_origin);
  if (contractProvider !== boundProvider || contractModel !== boundModel || contractOrigin !== boundOrigin) return null;
  if (contract.protocol !== normalized) return null;
  const maxInputAndCache = positiveSafeInt(contract.max_input_and_cache_tokens);
  if (maxInputAndCache === null) return null;

  const parsedBudget = ModelTokenBudget.safeParse(frozen.model_budget);
  const declaredFloor = parsedBudget.success ? (parsedBudget.data.context_window_tokens.declared ?? 0) : 0;
  const effectiveFloor = parsedBudget.success ? (parsedBudget.data.context_window_tokens.effective ?? 0) : 0;
  const conservativeInputCap = Math.max(maxInputAndCache, declaredFloor, effectiveFloor);
  if (!Number.isSafeInteger(conservativeInputCap) || conservativeInputCap <= 0) return null;

  const boundTokens = conservativeInputCap + outputCap;
  if (!Number.isSafeInteger(boundTokens) || boundTokens <= 0) return null;
  return {
    boundTokens,
    basis: {
      schema: "deepsonar.repair-reservation-bound/v1",
      protocol: normalized,
      provider: contractProvider,
      model: contractModel,
      endpoint_origin: contractOrigin,
      max_input_and_cache_tokens: conservativeInputCap,
      upper_bound_source: "platform_verified_endpoint_contract",
      output_cap_tokens: outputCap,
    },
  };
}

/**
 * Validate incoming request against remaining conservative budget (for finite caps with
 * unsettled accounting-pending usage) and freeze repair receipt + bound into effect intent.
 */
export function repairEffectIntent(
  repairBudget: RepairTokenBudget,
  body: unknown,
  upstreamPath: string,
  snapshot: unknown,
  binding?: RepairRequestBinding,
): Record<string, unknown> {
  const bound = computeRepairReservationBound(body, upstreamPath, snapshot, binding);
  if (repairBudget.limit_tokens !== null && repairBudget.limit_tokens > 0 && repairBudget.usage_status === "unknown") {
    if (!bound) {
      throw new RepairTokenBudgetError(
        "REPAIR_USAGE_UNKNOWN",
        "Repair usage is not settled; incoming request lacks a verified endpoint/model/protocol billing upper bound",
        repairBudget,
      );
    }
    if (repairBudget.remaining_tokens === null || bound.boundTokens > repairBudget.remaining_tokens) {
      throw new RepairTokenBudgetError(
        "REPAIR_TOKEN_EXHAUSTED",
        "Repair token allowance cannot cover the incoming request conservative upper bound; stop and request human intervention",
        repairBudget,
      );
    }
  }
  return {
    repair_receipt_ref: repairBudget.receipt_ref,
    repair_reserved_tokens: repairBudget.remaining_tokens,
    ...(bound ? {
      repair_reservation_bound_tokens: bound.boundTokens,
      repair_reservation_basis: bound.basis,
    } : {}),
  };
}

type BudgetReceipt = { event_id: string; payload_json: RepairReceiptPayload };
/** Only the fields this projection reads; the rest of the receipt is not our contract. */
type RepairReceiptPayload = {
  repair_token_limit?: number | null;
  execution_deadline?: string | null;
  attempt_id?: string;
};
type BudgetUsageRow = {
  status: string;
  settlement_status: string | null;
  total_tokens: unknown;
  accounting_pending?: boolean;
  reservation_bound_tokens?: unknown;
};
type BudgetOwner = { attempt_id: string | null; generation_ref: string | null; deadline: string | null };

/** Single composition point so the batch and single reads cannot drift apart. */
export function composeRepairTokenBudget(
  receipt: BudgetReceipt,
  usageRows: readonly BudgetUsageRow[],
  owner: BudgetOwner,
): { budget: RepairTokenBudget; onlyAccountingPending: boolean; allUnknownBounded: boolean; reservedTokens: number; hasPending: boolean } {
  const payload: RepairReceiptPayload = receipt.payload_json;
  const limit = payload.repair_token_limit;
  let known = 0;
  let reserved = 0;
  let state: RepairTokenBudget["usage_status"] = "known";
  let hasPending = false;
  let hasOtherUnsettledUsage = false;
  let hasUnboundedUnknown = false;
  for (const row of usageRows) {
    if (row.status === "effect_pending" && row.settlement_status == null) {
      if (state !== "unknown") state = "pending";
      hasPending = true;
      hasOtherUnsettledUsage = true;
    } else if (row.status !== "settled" || row.settlement_status !== "settled") {
      state = "unknown";
      if (row.accounting_pending !== true) {
        hasOtherUnsettledUsage = true;
      } else {
        const bound = parseStoredPositiveInt(row.reservation_bound_tokens);
        if (bound === null || !Number.isSafeInteger(reserved + bound)) {
          hasUnboundedUnknown = true;
        } else {
          reserved += bound;
        }
      }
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
  const onlyAccountingPending = state === "unknown" && !hasOtherUnsettledUsage;
  const allUnknownBounded = onlyAccountingPending && !hasUnboundedUnknown && reserved > 0
    && Number.isSafeInteger(known + reserved);
  const remaining = cap !== null && cap > 0
    ? (state === "known"
      ? Math.max(0, cap - known)
      : allUnknownBounded
        ? Math.max(0, cap - known - reserved)
        : null)
    : null;
  const budget: RepairTokenBudget = { receipt_ref: String(receipt.event_id), attempt_id: owner.attempt_id ?? "",
    generation_ref: owner.generation_ref,
    deadline: owner.deadline && payload.execution_deadline
      ? new Date(Math.min(Date.parse(owner.deadline), Date.parse(payload.execution_deadline))).toISOString()
      : owner.deadline ?? payload.execution_deadline ?? null, limit_tokens: cap, known_tokens: known,
    ...(allUnknownBounded ? { reserved_tokens: reserved } : {}),
    remaining_tokens: remaining, usage_status: state };
  return { budget, onlyAccountingPending, allUnknownBounded, reservedTokens: allUnknownBounded ? reserved : 0, hasPending };
}

/** 用量状态和余额始终反映真实账本。保守预留只体现在预占与剩余额度，从不写成 settled/known。 */
async function readRepairTokenBudgetAssessment(db: typeof sql, jobId: string) {
  const { jobIds, rootId } = await continuationBudgetScope(db, jobId);
  const [first] = await db<BudgetReceipt[]>`SELECT event_id,payload_json FROM events WHERE job_id=ANY(${jobIds}::uuid[])
    AND type='control_receipt' AND payload_json->>'operation'='mark_job_done'
    AND payload_json->>'status'='rejected' ORDER BY created_at,id LIMIT 1`;
  if (!first) return null;
  const rows = await db<BudgetUsageRow[]>`SELECT e.status,l.settlement_status,l.total_tokens,
    (${gatewayUsageAwaitingVerification(db)} AND l.project_id=j.project_id) AS accounting_pending,
    e.intent_json->>'repair_reservation_bound_tokens' AS reservation_bound_tokens FROM job_attempt_effects e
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
    SELECT e.status,l.settlement_status,l.total_tokens,
      (${gatewayUsageAwaitingVerification(db)} AND l.project_id=j.project_id) AS accounting_pending,
      e.intent_json->>'repair_reservation_bound_tokens' AS reservation_bound_tokens,
      e.intent_json->>'repair_receipt_ref' AS receipt_ref
    FROM job_attempt_effects e
    JOIN jobs j ON j.id=e.job_id
    LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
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

/**
 * Enforce frozen repair token policy (ADR 0027 Option A).
 * Pending effects reserve the entire allowance until settlement.
 * Accounting-pending unknown effects admit new requests only when either:
 * - repair_token_limit === 0 (explicit unlimited), or
 * - repair_token_limit > 0 with trustworthy frozen upper bounds on every unknown row
 *   and known + reserved < limit (otherwise REPAIR_TOKEN_EXHAUSTED).
 * Historical null/missing limits remain closed (REPAIR_TOKEN_LIMIT_UNCONFIGURED);
 * unbounded or non-accounting unknown usage fails closed (REPAIR_USAGE_UNKNOWN).
 */
export function assertRepairTokenBudget(
  budget: RepairTokenBudget | null,
  newRequest: boolean,
  onlyAccountingPending = false,
  options: RepairTokenBudgetAssertionOptions = {},
): void {
  if (!budget) return;
  if (budget.deadline && Date.parse(budget.deadline) <= Date.now()) throw new RepairTokenBudgetError(
    "REPAIR_DEADLINE_EXHAUSTED", "Original completion repair deadline exhausted; stop this execution", budget);
  if (budget.usage_status === "pending" || options.hasPending === true) throw new RepairTokenBudgetError(
    "REPAIR_USAGE_PENDING", "Repair usage is not settled; reconcile the existing request before continuing", budget);
  if (newRequest && budget.limit_tokens === null) throw new RepairTokenBudgetError(
    "REPAIR_TOKEN_LIMIT_UNCONFIGURED", "The frozen repair policy does not permit model requests", budget);
  if (budget.usage_status === "unknown") {
    if (!newRequest) {
      if (!onlyAccountingPending) throw new RepairTokenBudgetError(
        "REPAIR_USAGE_UNKNOWN", "Repair usage is not settled; reconcile the existing request before continuing", budget);
    } else if (budget.limit_tokens === 0 && onlyAccountingPending) {
      return;
    } else if (budget.limit_tokens !== null && budget.limit_tokens > 0 && onlyAccountingPending && options.allUnknownBounded === true) {
      const reserved = options.reservedTokens;
      if (typeof reserved !== "number" || !Number.isSafeInteger(reserved) || reserved <= 0
        || !Number.isSafeInteger(budget.known_tokens + reserved)) {
        throw new RepairTokenBudgetError(
          "REPAIR_USAGE_UNKNOWN", "Repair usage is not settled; reconcile the existing request before continuing", budget);
      }
      if (budget.known_tokens + reserved >= budget.limit_tokens) throw new RepairTokenBudgetError(
        "REPAIR_TOKEN_EXHAUSTED", "Repair token allowance exhausted; stop and request human intervention", budget);
      return;
    } else {
      throw new RepairTokenBudgetError(
        "REPAIR_USAGE_UNKNOWN", "Repair usage is not settled; reconcile the existing request before continuing", budget);
    }
  }
  if (budget.limit_tokens && budget.known_tokens >= budget.limit_tokens) throw new RepairTokenBudgetError(
    "REPAIR_TOKEN_EXHAUSTED", "Repair token allowance exhausted; stop and request human intervention", budget);
}

/**
 * #1674: Verify that a persisted `mark_job_done` receipt belongs to the exact
 * `(jobId, attemptId)` and frozen snapshot before using it to gate Gateway
 * admission. Historical Attempt receipts and forged/mismatched records never
 * qualify.
 */
export function isTrustedAcceptedCompletionReceipt(input: {
  jobId: string;
  attemptId: string;
  snapshotDigest: string | null;
  eventId: string;
  payload: unknown;
}): boolean {
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) return false;
  const p = input.payload as Record<string, unknown>;
  if (p.v !== 1 || p.operation !== "mark_job_done" || p.status !== "persisted_deferred") return false;
  if (p.attempt_id !== input.attemptId) return false;
  if (input.snapshotDigest !== null && p.snapshot_digest !== input.snapshotDigest) return false;
  if (typeof p.idempotency_key !== "string" || input.eventId !== completionReceiptId(input.jobId, p.idempotency_key)) return false;
  const result = p.result as { statusCode?: unknown; body?: { accepted?: unknown } } | undefined;
  return result?.statusCode === 200 && result?.body?.accepted === true;
}

async function hasTrustedAcceptedCompletionForAttempt(
  db: typeof sql,
  jobId: string,
  attemptId: string,
  snapshotDigest: string | null,
): Promise<boolean> {
  const rows = await db<Array<{ event_id: string; payload_json: unknown }>>`SELECT event_id,payload_json FROM events
    WHERE job_id=${jobId}
      AND attempt_id=${attemptId}
      AND type='control_receipt'
      AND payload_json->>'operation'='mark_job_done'
      AND payload_json->>'status'='persisted_deferred'
    ORDER BY job_seq DESC LIMIT 5`;
  return rows.some((row) => isTrustedAcceptedCompletionReceipt({
    jobId,
    attemptId,
    snapshotDigest,
    eventId: String(row.event_id),
    payload: row.payload_json,
  }));
}

/** The Job lock also serializes admission against the first rejection and terminal acceptance. */
/** #1260: the advisory allowance read passes `lock: false` so it never queues behind
 * admission's Job/Attempt locks; authoritative admission keeps the locked form. */
export async function admitGatewayRepair(db: typeof sql, jobId: string, attemptId: string,
  options: { lock?: boolean } = {}): Promise<RepairTokenBudget | null> {
  // 仓库约定：不把 postgres.js 片段嵌套进另一个模板，因此两条静态语句分开写。
  const [job] = options.lock === false
    ? await db`SELECT status,lease_expires_at>clock_timestamp() AS leased,
        COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second')>clock_timestamp() AS within_time,
        agent_snapshot_json
        FROM jobs WHERE id=${jobId}`
    : await db`SELECT status,lease_expires_at>clock_timestamp() AS leased,
        COALESCE(execution_deadline_at,started_at+timeout_sec*interval '1 second')>clock_timestamp() AS within_time,
        agent_snapshot_json
        FROM jobs WHERE id=${jobId} FOR NO KEY UPDATE`;
  const snapshotDigest = job ? controlInputDigest(job.agent_snapshot_json) : null;
  const assessment = await readRepairTokenBudgetAssessment(db, jobId);
  const budget = assessment?.budget ?? null;
  if (!budget || !assessment) {
    if (await hasTrustedAcceptedCompletionForAttempt(db, jobId, attemptId, snapshotDigest)) {
      throw new RepairTokenBudgetError("COMPLETION_ALREADY_ACCEPTED", "Completion already accepted; reconcile its receipt");
    }
    return null;
  }
  if (budget.attempt_id !== attemptId) throw new RepairTokenBudgetError(
    "REPAIR_ATTEMPT_CHANGED", "Another Attempt cannot resume the original repair session", budget);
  const [attempt] = options.lock === false
    ? await db`SELECT id FROM job_attempts WHERE id=${attemptId} AND job_id=${jobId}
        AND status='active' AND NOT cancel_requested`
    : await db`SELECT id FROM job_attempts WHERE id=${attemptId} AND job_id=${jobId}
        AND status='active' AND NOT cancel_requested FOR NO KEY UPDATE`;
  if (!job || job.status !== "running" || !job.leased || !job.within_time || !attempt) {
    throw new RepairTokenBudgetError("REPAIR_JOB_INACTIVE", "Repair requires an active Job, Attempt, lease and time budget", budget);
  }
  // 保持已有修复预算分支对同 Job 已接受完成回执的保守拒绝，与 completion-receipt.ts 保持一致：
  // 即使 Attempt 切换或存在 repair_generation，也不再放行新的上游调用或费用。
  const [accepted] = await db`SELECT event_id FROM events WHERE job_id=${jobId} AND type='control_receipt'
    AND payload_json->>'operation'='mark_job_done' AND payload_json->>'status'='persisted_deferred' LIMIT 1`;
  if (accepted) {
    throw new RepairTokenBudgetError("COMPLETION_ALREADY_ACCEPTED", "Completion already accepted; reconcile its receipt", budget);
  }
  assertRepairTokenBudget(budget, true, assessment.onlyAccountingPending, {
    reservedTokens: assessment.reservedTokens,
    allUnknownBounded: assessment.allUnknownBounded,
    hasPending: assessment.hasPending,
  });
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
