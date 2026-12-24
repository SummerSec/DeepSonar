import { randomUUID } from "node:crypto";
import type { SandboxRunner } from "@deepsonar/runtime-sandbox";
import { recordDurableSystemAudit } from "./audit.js";
import { lockCanvasForConvergence } from "./core.js";
import { sql } from "./db.js";
import { revokeOldRuntimeGrants } from "./domains/job-control/rerun.js";
import { pauseHumanExecutionClock } from "./domains/job-control/human-continuation-clock.js";
import { readRuntimeProcessEvidence } from "./runtime-process-evidence.js";
import { inc } from "./metrics.js";
import { lockContinuationBudget } from "./domains/job-control/continuation-budget.js";
import { warnSwallowedError } from "./safe-error-log.js";

type Owner = { jobId: string; attemptId: string; sandboxId: string };
const TERMINAL = ["succeeded", "failed", "timeout", "cancelled", "orphan"];
const ACTIVE_FOR_FAIL = ["claimed", "provisioning", "running"];
export const PROCESS_DESTROY_TIMEOUT_MS = 25_000;

export type RuntimeDestroyOutcome = "confirmed" | "timeout" | "destroy_failed";
export type ObservedRuntimeCleanupFinishStatus = "confirmed" | "failed" | "stale";

export interface PreparedObservedRuntimeCleanup {
  owner: Owner;
  outcome: RuntimeDestroyOutcome;
  effectId: string;
  observationAuditId: string;
  prepareId: string;
}

function matchesPreparedCleanupFence(
  effect: { effect_id?: unknown; intent_json?: unknown },
  latestObservationAuditId: string,
  prepared: Pick<PreparedObservedRuntimeCleanup, "owner" | "effectId" | "observationAuditId" | "prepareId">,
): boolean {
  if (String(effect.effect_id) !== prepared.effectId) return false;
  if (latestObservationAuditId !== prepared.observationAuditId) return false;
  const intent = effect.intent_json && typeof effect.intent_json === "object"
    ? effect.intent_json as Record<string, unknown>
    : null;
  const fence = intent?.host_cleanup && typeof intent.host_cleanup === "object"
    ? intent.host_cleanup as Record<string, unknown>
    : null;
  return fence?.schema === "deepsonar.runtime-cleanup/v1"
    && fence?.state === "pending"
    && fence?.sandbox_id === prepared.owner.sandboxId
    && fence?.attempt_id === prepared.owner.attemptId
    && fence?.observation_audit_id === prepared.observationAuditId
    && fence?.prepare_id === prepared.prepareId;
}

async function lockOwnerRecords(tx: typeof sql, owner: Owner, allowedJobStatuses: readonly string[], requireActiveAttempt: boolean) {
  const [job] = await tx`SELECT project_id,status,canvas_id,sandbox_id FROM jobs WHERE id=${owner.jobId} FOR NO KEY UPDATE`;
  if (!job || !allowedJobStatuses.includes(String(job.status)) || job.sandbox_id !== owner.sandboxId) return null;
  const [attempt] = await tx`SELECT id,attempt_no,status,sandbox_id FROM job_attempts
    WHERE job_id=${owner.jobId} ORDER BY attempt_no DESC LIMIT 1 FOR NO KEY UPDATE`;
  const attemptMatches = requireActiveAttempt
    ? attempt?.status === "active"
    : Boolean(attempt && TERMINAL.includes(String(attempt.status)) && attempt.status === job.status);
  if (!attempt || String(attempt.id) !== owner.attemptId || !attemptMatches || attempt.sandbox_id !== owner.sandboxId) return null;
  const [effect] = await tx`SELECT id,effect_id,status,settlement_json,intent_json FROM job_attempt_effects
    WHERE job_id=${owner.jobId} AND attempt_id=${owner.attemptId} AND effect_kind='agent_run'
      AND effect_id=${`agent_run:${Number(attempt.attempt_no)}`}
      AND resource_identity_json->>'sandbox_id'=${owner.sandboxId} FOR UPDATE`;
  if (!effect) return null;
  if (requireActiveAttempt && effect.status !== "effect_pending") return null;
  const evidence = await readRuntimeProcessEvidence(tx, owner.jobId, String(job.project_id));
  const observation = evidence.find(row => row.observation.attempt_id === owner.attemptId
    && row.observation.effect_id === effect.effect_id && row.observation.sandbox_id === owner.sandboxId);
  if (!observation) return null;
  const [lease] = await tx`SELECT job_id,attempt_id FROM worker_sandbox_leases WHERE sandbox_id=${owner.sandboxId} FOR UPDATE`;
  if (lease && (lease.job_id !== owner.jobId || lease.attempt_id !== owner.attemptId)) return null;
  return { job, attempt, effect, observation };
}

async function lockOwner(tx: typeof sql, owner: Owner, allowedJobStatuses: readonly string[] = TERMINAL, requireActiveAttempt = false) {
  const [locator] = await tx`SELECT canvas_id FROM jobs WHERE id=${owner.jobId}`;
  if (!locator || !await lockCanvasForConvergence(tx, locator.canvas_id)) return null;
  await lockContinuationBudget(tx, owner.jobId, false);
  const state = await lockOwnerRecords(tx, owner, allowedJobStatuses, requireActiveAttempt);
  if (!state || state.job.canvas_id !== locator.canvas_id) return null;
  return state;
}

async function destroySandboxBounded(
  runner: Pick<SandboxRunner, "destroy">,
  sandboxId: string,
  timeoutMs: number,
): Promise<RuntimeDestroyOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([runner.destroy({ sandboxId }), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("RUNTIME_DESTROY_TIMEOUT")), timeoutMs);
    })]);
    return "confirmed";
  } catch (error) {
    return error instanceof Error && error.message === "RUNTIME_DESTROY_TIMEOUT" ? "timeout" : "destroy_failed";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settleObservedRuntimeCleanupInTx(
  tx: typeof sql,
  state: {
    projectId: string;
    attemptStatus: string;
    effectRowId: string | number;
    effectId: string;
    observationAuditId: string;
  },
  owner: Owner,
  outcome: RuntimeDestroyOutcome,
): Promise<boolean> {
  const auditId = await recordDurableSystemAudit({ action: "job.runtime_cleanup", projectId: state.projectId,
    resourceType: "job", resourceId: owner.jobId, after: { schema: "deepsonar.runtime-cleanup/v1",
      job_id: owner.jobId, attempt_id: owner.attemptId, sandbox_id: owner.sandboxId,
      effect_id: state.effectId, observation_audit_id: state.observationAuditId,
      outcome, observed_at: new Date().toISOString(), automatic_recovery: "not_delivered" } }, tx);
  await tx`UPDATE job_attempt_effects SET intent_json=intent_json || ${tx.json({ host_cleanup_audit_id: auditId })},
    updated_at=clock_timestamp() WHERE id=${state.effectRowId}`;
  if (outcome !== "confirmed") { inc("deepsonar_sandbox_cleanup_failed_total"); return false; }
  // Close only the untouched terminal marker produced by this exact Attempt.
  // An independently unknown effect carries different evidence and stays unknown.
  await tx`UPDATE job_attempt_effects SET status='settled',settlement_json=${tx.json({
    result: "applied_run_terminated", reconciled_by: "runtime-process-cleanup", sandbox_destroyed: true,
    runtime_grants_revoked: true, cleanup_audit_id: auditId,
  })},settled_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id=${state.effectRowId} AND status='unknown'
      AND settlement_json=${tx.json({ job_status: state.attemptStatus })}`;
  await tx`UPDATE job_attempt_effects SET intent_json=jsonb_set(intent_json,'{host_cleanup,state}','"confirmed"'::jsonb),
    updated_at=clock_timestamp() WHERE id=${state.effectRowId}`;
  await pauseHumanExecutionClock(tx, owner.jobId, owner.attemptId);
  await tx`UPDATE jobs SET sandbox_id=NULL WHERE id=${owner.jobId} AND sandbox_id=${owner.sandboxId}`;
  await tx`DELETE FROM worker_sandbox_leases WHERE sandbox_id=${owner.sandboxId}
    AND job_id=${owner.jobId} AND attempt_id=${owner.attemptId}`;
  return true;
}

/**
 * Dispatcher failure path: fence and destroy an observed sandbox BEFORE marking the Job terminal,
 * so the terminal transaction settles `agent_run` atomically prior to advancing Plan/Canvas and
 * never holds DB row locks across sandbox destruction IO.
 */
export async function destroyObservedRuntimeBeforeFail(
  db: typeof sql,
  runner: Pick<SandboxRunner, "destroy">,
  owner: Owner,
  timeoutMs = PROCESS_DESTROY_TIMEOUT_MS,
): Promise<PreparedObservedRuntimeCleanup | null> {
  const prepareId = randomUUID();
  const prepared = await db.begin(async raw => {
    const tx = raw as unknown as typeof sql;
    const state = await lockOwner(tx, owner, ACTIVE_FOR_FAIL, true);
    if (!state) return null;
    await revokeOldRuntimeGrants(tx, owner.jobId, "runtime-process-cleanup");
    await tx`UPDATE job_attempt_effects SET intent_json=intent_json || ${tx.json({ host_cleanup: {
      schema: "deepsonar.runtime-cleanup/v1", sandbox_id: owner.sandboxId,
      attempt_id: owner.attemptId, observation_audit_id: String(state.observation.audit_id),
      prepare_id: prepareId, state: "pending",
    } })},updated_at=clock_timestamp() WHERE id=${state.effect.id}`;
    return { effectId: String(state.effect.effect_id), observationAuditId: String(state.observation.audit_id) };
  });
  if (!prepared) return null;
  const outcome = await destroySandboxBounded(runner, owner.sandboxId, timeoutMs);
  return { owner, outcome, effectId: prepared.effectId, observationAuditId: prepared.observationAuditId, prepareId };
}

/** Caller already holds Canvas -> ContinuationBudget -> Job -> Attempt locks in canonical order. */
export async function finishObservedRuntimeCleanupInTx(
  tx: typeof sql,
  prepared: PreparedObservedRuntimeCleanup,
): Promise<ObservedRuntimeCleanupFinishStatus> {
  const state = await lockOwnerRecords(tx, prepared.owner, TERMINAL, false);
  if (!state || !matchesPreparedCleanupFence(state.effect, String(state.observation.audit_id), prepared)) {
    return "stale";
  }
  const settled = await settleObservedRuntimeCleanupInTx(
    tx,
    {
      projectId: String(state.job.project_id),
      attemptStatus: String(state.attempt.status),
      effectRowId: String(state.effect.id),
      effectId: String(state.effect.effect_id),
      observationAuditId: prepared.observationAuditId,
    },
    prepared.owner,
    prepared.outcome,
  );
  return settled ? "confirmed" : "failed";
}

/** New host observations only. A terminal label or a PTY DELETE alone cannot settle a run. */
export async function destroyObservedRuntime(db: typeof sql, runner: Pick<SandboxRunner, "destroy">, owner: Owner,
  timeoutMs = PROCESS_DESTROY_TIMEOUT_MS): Promise<boolean> {
  // Commit the fence before IO. Worker release and orphan cleanup retain this exact
  // owner even if destroy succeeds but the final SQL commit fails or times out.
  const prepareId = randomUUID();
  const prepared = await db.begin(async raw => {
    const tx = raw as unknown as typeof sql;
    const state = await lockOwner(tx, owner);
    if (!state) return null;
    await revokeOldRuntimeGrants(tx, owner.jobId, "runtime-process-cleanup");
    await tx`UPDATE job_attempt_effects SET intent_json=intent_json || ${tx.json({ host_cleanup: {
      schema: "deepsonar.runtime-cleanup/v1", sandbox_id: owner.sandboxId,
      attempt_id: owner.attemptId, observation_audit_id: String(state.observation.audit_id),
      prepare_id: prepareId, state: "pending",
    } })},updated_at=clock_timestamp() WHERE id=${state.effect.id}`;
    return { effectId: String(state.effect.effect_id), observationAuditId: String(state.observation.audit_id) };
  });
  if (!prepared) return false;
  // Never hold Canvas/Job/Lease row locks across sandbox destruction IO: worker-plane
  // destroy queries the same DB pool (lookupLease/listWorkers/releaseLease) and would
  // self-deadlock under pool pressure while blocking unrelated Canvas/Gateway traffic.
  const outcome = await destroySandboxBounded(runner, owner.sandboxId, timeoutMs);
  return db.begin(async raw => {
    const tx = raw as unknown as typeof sql;
    const state = await lockOwner(tx, owner);
    if (!state || !matchesPreparedCleanupFence(state.effect, String(state.observation.audit_id), { owner, ...prepared, prepareId })) {
      return false;
    }
    return settleObservedRuntimeCleanupInTx(
      tx,
      {
        projectId: String(state.job.project_id),
        attemptStatus: String(state.attempt.status),
        effectRowId: String(state.effect.id),
        effectId: String(state.effect.effect_id),
        observationAuditId: prepared.observationAuditId,
      },
      owner,
      outcome,
    );
  });
}

/** Existing reconciliation tick retries only newly recorded, exactly bound cleanup fences. */
export async function reconcileObservedRuntimeCleanup(db: typeof sql, runner: Pick<SandboxRunner, "destroy">, limit: number) {
  const rows = await db`SELECT e.job_id::text,e.attempt_id::text,e.resource_identity_json->>'sandbox_id' AS sandbox_id
    FROM job_attempt_effects e JOIN jobs j ON j.id=e.job_id
    WHERE e.effect_kind='agent_run' AND jsonb_array_length(COALESCE(e.intent_json->'host_process_audits','[]'::jsonb))>0
      AND j.status IN ('succeeded','failed','timeout','cancelled','orphan')
      AND j.sandbox_id=e.resource_identity_json->>'sandbox_id'
    ORDER BY e.updated_at,e.id LIMIT ${limit}`;
  for (const row of rows) {
    try { await destroyObservedRuntime(db, runner, { jobId: row.job_id, attemptId: row.attempt_id, sandboxId: row.sandbox_id }); }
    catch (err) {
      // durable fence survives unavailable DB/owner; next existing tick retries
      warnSwallowedError("runtime-process-cleanup", "destroy_observed_runtime", err, { jobId: row.job_id, attemptId: row.attempt_id });
    }
  }
}
