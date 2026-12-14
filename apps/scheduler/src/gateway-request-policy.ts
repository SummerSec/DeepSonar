import { continuationBudgetScope, lockContinuationBudget } from "./domains/job-control/continuation-budget.js";
import { createHash } from "node:crypto";
import type { sql } from "./db.js";
import { observationalMemoryConfig, parseFrozenPiExtensions } from "./pi-extensions.js";
import { resolveObservationalMemoryBudget } from "./gateway-om-budget.js";
import { frozenRuntimeKnobsFromSnapshot, missingFrozenKnobFields } from "./runtime-knobs.js";
import { consumeEventRateLimit } from "./domains/event-ingestion/rate-limit.js";
import { hasGatewaySnapshotNoStartProof } from "./gateway-snapshot-no-start.js";

type Database = typeof sql;
export type GatewayRequestBudget = {
  version: 1; total_requests: number; main_requests: number; background_requests: number;
};
export class GatewayRequestBudgetError extends Error {
  constructor(readonly code: "GATEWAY_REQUEST_BUDGET_INVALID" | "GATEWAY_REQUEST_BUDGET_HISTORY_MISSING" | "REPAIR_REQUESTS_EXHAUSTED",
    readonly missing_fields: string[] = [], reason?: string) {
    super(reason ?? (missing_fields.length
      ? `${code}: field ${missing_fields.join(", ")} 缺失或非法；预算无法从冻结快照解析，须先核对历史策略与执行效果，不能按当前配置猜测或重置额度`
      : code));
  }
}
const invalid = () => new GatewayRequestBudgetError("GATEWAY_REQUEST_BUDGET_INVALID");
const fields = ["total_requests", "main_requests", "background_requests"] as const;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function cap(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) throw invalid();
  return value;
}
export function finiteRequestCap(values: readonly (number | null | undefined)[]): number {
  const positive = values.filter((value): value is number => value != null && value > 0);
  return positive.length ? Math.min(...positive) : 0;
}
function intersect(a: GatewayRequestBudget, b: GatewayRequestBudget): GatewayRequestBudget {
  return { version: 1, total_requests: finiteRequestCap([a.total_requests, b.total_requests]),
    main_requests: finiteRequestCap([a.main_requests, b.main_requests]),
    background_requests: finiteRequestCap([a.background_requests, b.background_requests]) };
}
function parsePolicy(value: unknown): GatewayRequestBudget {
  const row = record(value);
  if (row.version !== 1 || Object.keys(row).some(key => key !== "version" && !fields.includes(key as typeof fields[number]))) throw invalid();
  return { version: 1, total_requests: cap(row.total_requests), main_requests: cap(row.main_requests),
    background_requests: cap(row.background_requests) };
}
function snapshotPolicy(snapshot: unknown): GatewayRequestBudget {
  try {
    // Inspect the root too: record() would discard its actionable field path.
    // Missing or damaged knobs do not prove the original policy was unlimited.
    const knobs = frozenRuntimeKnobsFromSnapshot(snapshot);
    if (!knobs) throw new GatewayRequestBudgetError("GATEWAY_REQUEST_BUDGET_INVALID", missingFrozenKnobFields(snapshot));
    const row = record(snapshot);
    const main = cap(knobs.job_token_max_requests);
    if (!["pi", "dsh"].includes(String(row.agent_cli))) throw invalid();
    if ((row.agent_cli === "pi" || row.pi_extensions !== undefined) && !Array.isArray(row.pi_extensions)) throw invalid();
    // A valid OM configuration may omit request_budget only with explicit
    // total=0: freezeObservationalMemoryQuota and its shared schema define this
    // shape. Missing OM extension metadata still fails parseFrozenPiExtensions.
    const om = observationalMemoryConfig(parseFrozenPiExtensions(row.pi_extensions));
    // This frozen knob is a Job request ceiling, including when the Job has
    // only main today. Enabling OM in a later generation cannot erase it.
    if (!om) return { version: 1, total_requests: main, main_requests: main, background_requests: 0 };
    const plan = resolveObservationalMemoryBudget({ config: om, jobTokenMaxRequests: main });
    return { version: 1, total_requests: plan.total_requests, main_requests: plan.main_requests,
      background_requests: plan.background_requests };
  } catch (error) {
    if (error instanceof GatewayRequestBudgetError) throw error;
    throw invalid();
  }
}
function eventIdentity(jobId: string, policy: GatewayRequestBudget): string {
  return `gateway-request-budget:${createHash("sha256").update(JSON.stringify([jobId, policy])).digest("hex")}`;
}

/** 只有绑定冻结快照与内核事件身份的预算回执可随只读断点保留。 */
export function isFrozenGatewayRequestBudgetReceipt(jobId: string, snapshot: unknown, eventId: unknown, value: unknown): boolean {
  try {
    const payload = record(value);
    return payload.v === 1 && payload.authority === "kernel" && payload.operation === "gateway_request_budget"
      && payload.snapshot_sha256 === createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")
      && eventId === eventIdentity(jobId, parsePolicy(payload.policy));
  } catch { return false; }
}

/** Validate historical authority independently of snapshot completeness. */
async function inspectPolicyHistory(db: Database, jobId: string, initial: GatewayRequestBudget) {
  let policy = initial;
  const { jobIds } = await continuationBudgetScope(db, jobId);
  const receipts = await db`SELECT job_id,event_id,payload_json FROM events WHERE job_id=ANY(${jobIds}::uuid[])
    AND type='control_receipt' AND payload_json->>'operation'='gateway_request_budget' ORDER BY job_seq`;
  for (const receipt of receipts) {
    const payload = record(receipt.payload_json);
    if (payload.v !== 1 || payload.authority !== "kernel") throw invalid();
    const stored = parsePolicy(payload.policy);
    if (receipt.event_id !== eventIdentity(String(receipt.job_id), stored)) throw invalid();
    policy = intersect(policy, stored);
  }
  // All historical tokens constrain recovery, including expired/revoked ones.
  const tokens = await db`SELECT workload,max_requests,request_total_limit FROM job_tokens WHERE job_id=ANY(${jobIds}::uuid[])`;
  for (const token of tokens) {
    if (token.workload !== "main" && token.workload !== "observational_memory") throw invalid();
    const limit = cap(token.max_requests), total = cap(token.request_total_limit);
    policy = intersect(policy, { version: 1, total_requests: total,
      main_requests: token.workload === "main" ? limit : 0,
      background_requests: token.workload === "observational_memory" ? limit : 0 });
  }
  return { policy, receipts: receipts.length };
}

/** Caller owns Canvas (if relevant) -> Job. Ordinary mint/resume never substitutes
 * current configuration for an incomplete frozen policy. */
export async function inspectGatewayRequestBudget(db: Database, jobId: string, previousSnapshot: unknown): Promise<GatewayRequestBudget> {
  const { policy, receipts } = await inspectPolicyHistory(db, jobId, snapshotPolicy(previousSnapshot));
  if (receipts === 0) {
    const [attempts] = await db`SELECT count(*)::int AS count FROM job_attempts WHERE job_id=${jobId}`;
    if (Number(attempts.count) > 1) throw new GatewayRequestBudgetError("GATEWAY_REQUEST_BUDGET_HISTORY_MISSING");
  }
  return policy;
}

/** Dispatch's first checkpoint: validation has no external IO or fallback. */
export const frozenGatewayRequestBudget = snapshotPolicy;

/** Pure structural check for whether a frozen snapshot carries a valid governed
 * Pi/DSH request-budget policy (without mutating DB or guessing defaults). */
export function hasValidFrozenGatewayRequestBudget(snapshot: unknown): boolean {
  try {
    frozenGatewayRequestBudget(snapshot);
    return true;
  } catch {
    return false;
  }
}

/**
 * Dispatcher's first pre-call checkpoint for real Jobs, before any runtime IO (#1618).
 * Persists the immutable kernel `gateway_request_budget` receipt under
 * Canvas -> BudgetRoot -> Job -> Attempt locks so pre-mint automatic retries
 * (provision_retry / provision_admission_deferred) and subsequent Attempts keep
 * authoritative policy history without relaxing multi-Attempt fail-closed gates.
 *
 * Returns false when the Job/Attempt is no longer the active claimed owner;
 * throws GatewayRequestBudgetError without mutating DB when the snapshot is
 * malformed or multi-Attempt policy history is missing/corrupted.
 */
export async function ensureDispatchGatewayRequestBudget(
  db: Database,
  input: { jobId: string; attemptId: string; snapshot: unknown },
): Promise<boolean> {
  frozenGatewayRequestBudget(input.snapshot);
  return db.begin(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const [locator] = await tx`SELECT canvas_id FROM jobs WHERE id=${input.jobId}`;
    if (!locator) return false;
    if (locator.canvas_id) {
      const [canvas] = await tx`SELECT id FROM canvases WHERE id=${String(locator.canvas_id)} FOR UPDATE`;
      if (!canvas) return false;
    }
    await lockContinuationBudget(tx, input.jobId);
    const [job] = await tx`SELECT canvas_id,status,agent_snapshot_json FROM jobs WHERE id=${input.jobId} FOR UPDATE`;
    if (!job || job.canvas_id !== locator.canvas_id || job.status !== "claimed") return false;
    const [attempt] = await tx`SELECT id,status,cancel_requested FROM job_attempts
      WHERE job_id=${input.jobId} ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE`;
    if (!attempt || String(attempt.id) !== input.attemptId || attempt.status !== "active" || attempt.cancel_requested) return false;
    await ensureGatewayRequestBudget(tx, input.jobId, job.agent_snapshot_json);
    return true;
  });
}

/** Explicit rerun only, under Canvas -> Job -> all Attempts. A complete kernel
 * receipt preserves ALL workload caps; otherwise a durable host pre-call witness
 * plus complete empty history is required. Tokens/failed status alone prove neither. */
export async function inspectRerunGatewayRequestBudget(db: Database, jobId: string,
  previousSnapshot: unknown, currentSnapshot: unknown): Promise<GatewayRequestBudget> {
  const current = snapshotPolicy(currentSnapshot);
  let policy: GatewayRequestBudget;
  try {
    policy = intersect(await inspectGatewayRequestBudget(db, jobId, previousSnapshot), current);
  } catch (error) {
    if (!(error instanceof GatewayRequestBudgetError) || error.code !== "GATEWAY_REQUEST_BUDGET_INVALID"
      || !error.missing_fields.length || error.missing_fields.some(field => !field.startsWith("agent_snapshot_json.runtime_knobs"))) throw error;
    const history = await inspectPolicyHistory(db, jobId, current);
    if (history.receipts === 0 && !await hasGatewaySnapshotNoStartProof(db, jobId, previousSnapshot)) {
      throw new GatewayRequestBudgetError("GATEWAY_REQUEST_BUDGET_HISTORY_MISSING", error.missing_fields,
        "缺少可信的完整历史预算回执或宿主执行前 no-start 证明；先对账执行/预算历史，不能按当前配置猜测、补造证明或重置额度。");
    }
    policy = history.policy;
    // A partially damaged knob object may still retain a valid original ceiling.
    const previous = record(previousSnapshot), knobs = previous.runtime_knobs;
    if (knobs && typeof knobs === "object" && !Array.isArray(knobs) && Object.hasOwn(knobs, "job_token_max_requests")) {
      const limit = cap((knobs as Record<string, unknown>).job_token_max_requests);
      policy = intersect(policy, { version: 1, total_requests: limit, main_requests: limit, background_requests: 0 });
    }
  }
  const { jobIds } = await continuationBudgetScope(db, jobId);
  const usages = await db`SELECT workload,used_requests FROM job_tokens WHERE job_id=ANY(${jobIds}::uuid[])`;
  let total = 0, main = 0;
  for (const row of usages) {
    if (!Number.isSafeInteger(row.used_requests) || row.used_requests < 0) throw invalid();
    total += row.used_requests;
    if (row.workload === "main") main += row.used_requests;
  }
  if (![total, main].every(value => Number.isSafeInteger(value) && value >= 0)) throw invalid();
  if ((policy.total_requests > 0 && total >= policy.total_requests) || (policy.main_requests > 0 && main >= policy.main_requests)) {
    throw new GatewayRequestBudgetError("REPAIR_REQUESTS_EXHAUSTED", [], "新旧策略交集下的累计模型请求额度已耗尽；不能通过补冻、新 token 或新 Attempt 刷新额度。");
  }
  return policy;
}

/** Append a kernel-only, Job-scoped policy receipt in the caller's transaction.
 * First mint freezes ALL workloads, including ones never minted. Recovery calls
 * this with the OLD snapshot before grant revocation/Attempt changes/replacement.
 * Later calls can only tighten. No snapshot, counter, Attempt or grant is changed. */
export async function ensureGatewayRequestBudget(db: Database, jobId: string, previousSnapshot: unknown): Promise<GatewayRequestBudget> {
  const policy = await inspectGatewayRequestBudget(db, jobId, previousSnapshot);
  return appendPolicyReceipt(db, jobId, previousSnapshot, policy);
}

export async function ensureRerunGatewayRequestBudget(db: Database, jobId: string,
  previousSnapshot: unknown, currentSnapshot: unknown): Promise<GatewayRequestBudget> {
  const policy = await inspectRerunGatewayRequestBudget(db, jobId, previousSnapshot, currentSnapshot);
  return appendPolicyReceipt(db, jobId, currentSnapshot, policy);
}

async function appendPolicyReceipt(db: Database, jobId: string, snapshot: unknown, policy: GatewayRequestBudget): Promise<GatewayRequestBudget> {
  const eventId = eventIdentity(jobId, policy);
  const [existing] = await db`SELECT id FROM events WHERE job_id=${jobId} AND event_id=${eventId}`;
  if (existing) return policy;
  await consumeEventRateLimit(db, jobId, "control_receipt", new Date());
  const [{ next }] = await db`SELECT COALESCE(MAX(job_seq),0)+1 AS next FROM events WHERE job_id=${jobId}`;
  await db`INSERT INTO event_dedup(event_id,job_id) VALUES(${eventId},${jobId})`;
  await db`INSERT INTO events(job_id,event_id,job_seq,type,payload_json)
    VALUES(${jobId},${eventId},${next},'control_receipt',${db.json({ v: 1, authority: "kernel",
      operation: "gateway_request_budget", policy,
      snapshot_sha256: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") })})`;
  return policy;
}
