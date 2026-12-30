import { z } from "zod";
import { getAgentCliRuntimeAdapter } from "@deepsonar/runtime-sandbox";
import { insertAuditLog } from "../../audit.js";
import type { Actor } from "../../auth.js";
import type { sql } from "../../db.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY, readFrozenJobReplayPolicy, replayRuleFor } from "./replay-licence.js";

/**
 * #1181: independently recorded operator consent for one future checkpoint
 * continuation. This is NOT permission to replay any prior effect, or proof a
 * checkpoint exists. No automatic runtime is enabled by this record alone.
 */
export const PTY_CONSENT_ACTION = "job.pty_continuation_consent";
export const PTY_CONSENT_REVOKED = "job.pty_continuation_consent_revoked";
export const PTY_CONSENT_MODE = "checkpoint_once" as const;
const Uuid = z.string().uuid();
const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
const Consent = z.object({
  schema: z.literal("deepsonar.pty-continuation-consent/v1"),
  job_id: Uuid, project_id: Uuid, canvas_id: z.string().min(1).max(512),
  job_type: z.string().min(1).max(128), actor_user_id: Uuid,
  snapshot_sha256: Digest, payload_sha256: Digest,
  timeout_sec: z.number().int().positive(),
  mode: z.literal(PTY_CONSENT_MODE), max_continuations: z.literal(1),
  source_attempt_no: z.literal(1),
}).strict();
type Consent = z.infer<typeof Consent>;
type Job = Record<string, unknown>;

export class PtyContinuationConsentError extends Error {
  constructor() { super("PTY_CONTINUATION_CONSENT_DENIED"); }
}

export function ptyConsentActorId(actor: Actor | undefined, projectId: string): string | null {
  if (actor?.type !== "user" || actor.role !== "admin" || !actor.scopes.includes("admin")
    || (actor.projectId !== null && actor.projectId !== projectId)) return null;
  const id = Uuid.safeParse(actor.id);
  return id.success ? id.data : null;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

// These exact top-level keys are Scheduler-written runtime projections, not
// business inputs. They change during ordinary real execution (context,
// dispatched prompt, tool activity). Do not accept them as creation inputs;
// all other keys, including nested keys with these names, stay hash-bound.
const RUNTIME_PROJECTION_KEYS = new Set(["runtime_evidence", "dispatched_prompt", "runtime_activity"]);
function hasRuntimeProjection(payload: unknown): boolean {
  return Object.keys(record(payload)).some(key => RUNTIME_PROJECTION_KEYS.has(key));
}
function businessPayload(payload: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record(payload)).filter(([key]) => !RUNTIME_PROJECTION_KEYS.has(key)));
}

/** Explicitly narrow the first cohort; offline is necessary, not sufficient. */
function eligibleBusinessScope(type: string, payload: unknown): boolean {
  const p = record(payload);
  return replayRuleFor(type) === "once" && record(p.network_policy).allow_egress === false
    && !Object.hasOwn(p, "goal_review") && !Object.hasOwn(p, "import_origin")
    && !Object.hasOwn(p, "plan_context") && !Object.hasOwn(p, "knowledge_work_id")
    && !Object.hasOwn(p, "verification_followup") && p.kind !== "compose";
}
/** Management preflight and new Job transaction both reject reserved input. */
export function ptyConsentScopeEligible(type: string, payload: unknown): boolean {
  return !hasRuntimeProjection(payload) && eligibleBusinessScope(type, payload);
}

/** The frozen adapter identity is a prerequisite for collecting consent and
 * sealing/reading material, not a proof of safe execution. A registered
 * session-capture-only adapter (DSH) cannot reopen a persistent session.
 * An adapter upgrade deliberately invalidates older snapshots for PTY
 * continuation; it does not upgrade consent or the original execution. */
export function ptyCheckpointAdapter(snapshotValue: unknown) {
  const snapshot = record(snapshotValue);
  const cli = snapshot.agent_cli;
  if (cli !== "pi") return null;
  const frozen = record(snapshot.agent_runtime);
  const adapter = getAgentCliRuntimeAdapter(cli);
  if (!adapter || !adapter.persistentSessionResume || !adapter.capabilities.sessionCapture
    || frozen.adapter_id !== cli || frozen.adapter_version !== adapter.version
    || record(frozen.capabilities).sessionCapture !== true) return null;
  return { cli, version: adapter.version };
}

function eligibleJob(job: Job): boolean {
  const snapshot = record(job.agent_snapshot_json);
  const type = String(job.type);
  return !!job.canvas_id && !job.parent_job_id && !job.finding_id
    && eligibleBusinessScope(type, job.payload_json)
    // Asset volumes have an independent generation and cleanup lifecycle.
    // Until that lifecycle has a verified receipt, admit only asset-free Jobs.
    && Array.isArray(snapshot.shared_assets) && snapshot.shared_assets.length === 0
    && !snapshot.shared_assets_catalog_ref
    && ((record(snapshot.shared_assets_catalog_summary).total_count as number | undefined) ?? 0) === 0
    && ptyCheckpointAdapter(snapshot) !== null
    && record(snapshot.network_policy).allow_egress === false
    && readFrozenJobReplayPolicy(snapshot, type)?.type_ceiling === "once"
    && !snapshot.knowledge_assignment && !snapshot.task_goal_review;
}
function binding(job: Job) {
  return {
    job_id: String(job.id), project_id: String(job.project_id), canvas_id: String(job.canvas_id),
    job_type: String(job.type), snapshot_sha256: controlInputDigest(job.agent_snapshot_json),
    payload_sha256: controlInputDigest(businessPayload(job.payload_json)), timeout_sec: Number(job.timeout_sec),
  };
}

/** Only the trusted new-Job transaction calls this writer; not a payload field,
 * Control operation, requeue hook, import hook or backfill. Actor is rechecked
 * against the DB under lock, and the receipt commits with the original Job. */
export async function recordPtyContinuationConsent(tx: typeof sql, job: Job, actorUserId: string) {
  if (!Uuid.safeParse(actorUserId).success || job.status !== "pending" || !eligibleJob(job)
    || !ptyConsentScopeEligible(String(job.type), job.payload_json))
    throw new PtyContinuationConsentError();
  const [canvas] = await tx`SELECT c.id FROM canvases c JOIN projects p ON p.id=c.project_id
    WHERE c.id=${String(job.canvas_id)} AND c.status='active' AND p.id=${String(job.project_id)} FOR SHARE OF c`;
  if (!canvas || !await lockConsentProject(tx, String(job.project_id))) throw new PtyContinuationConsentError();
  const [actor] = await tx`SELECT id FROM users WHERE id=${actorUserId} AND role='admin' AND status='active' FOR SHARE`;
  if (!actor) throw new PtyContinuationConsentError();
  const [prior] = await tx`SELECT id FROM audit_logs WHERE action=${PTY_CONSENT_ACTION}
    AND resource_type='job' AND resource_id=${String(job.id)} LIMIT 1`;
  const [attempt] = await tx`SELECT id FROM job_attempts WHERE job_id=${String(job.id)} LIMIT 1`;
  if (prior || attempt) throw new PtyContinuationConsentError();
  const consent = Consent.parse({
    schema: "deepsonar.pty-continuation-consent/v1", ...binding(job),
    actor_user_id: actorUserId, mode: PTY_CONSENT_MODE, max_continuations: 1, source_attempt_no: 1,
  });
  await insertAuditLog(tx, {
    actorType: "system",
    actorId: "scheduler",
    action: PTY_CONSENT_ACTION,
    projectId: consent.project_id,
    resourceType: "job",
    resourceId: consent.job_id,
    result: "ok",
    after: consent,
  });
  return consent;
}

/** Read the exact original receipt. A role/type, arbitrary JSON, foreign
 * receipt, manual rerun, disabled grantor or changed snapshot never qualifies.
 * A future consume transaction must also lock/recheck the grantor and the
 * independently verified checkpoint, live target permission, budgets/effects. */
async function lockConsentProject(tx: typeof sql, projectId: string) {
  const [project] = await tx`SELECT status FROM projects WHERE id=${projectId} FOR SHARE`;
  return project?.status === "active";
}

/** 事务调用方已持有 Job 锁。它将原授权、明确撤销和项目归档串行化。 */
export async function readPtyContinuationConsent(
  db: typeof sql, jobId: string, successorAttemptId?: string, lockSubject = false,
): Promise<Consent | null> {
  const successor = successorAttemptId ?? null;
  const [job] = await db`SELECT j.*,
    EXISTS(SELECT 1 FROM job_attempts a WHERE a.job_id=j.id AND a.attempt_no=1) AS has_source_attempt
    FROM jobs j JOIN canvases c ON c.id=j.canvas_id AND c.project_id=j.project_id
    JOIN projects p ON p.id=j.project_id AND p.status='active'
    WHERE j.id=${jobId} AND c.status='active'
    AND (${successor}::uuid IS NULL OR (j.type=${NATIVE_PLATFORM_STATUS_SUMMARY} AND j.status IN ('claimed','provisioning','running')
      AND EXISTS(SELECT 1 FROM job_attempts a WHERE a.job_id=j.id AND a.id=${successor} AND a.attempt_no=2
        AND a.status='active' AND NOT a.cancel_requested)))
    AND NOT EXISTS(SELECT 1 FROM job_attempts a WHERE a.job_id=j.id AND a.attempt_no>1
      AND a.id IS DISTINCT FROM ${successor}::uuid)`;
  if (!job || !eligibleJob(job) || (hasRuntimeProjection(job.payload_json) && job.has_source_attempt !== true)) return null;
  if (lockSubject && !await lockConsentProject(db, String(job.project_id))) return null;
  const rows = await db`SELECT a.after_json FROM audit_logs a
    JOIN users u ON u.id::text=a.after_json->>'actor_user_id' AND u.role='admin' AND u.status='active'
    WHERE a.action=${PTY_CONSENT_ACTION} AND a.actor_type='system' AND a.actor_id='scheduler'
      AND a.result='ok' AND a.project_id=${String(job.project_id)} AND a.resource_type='job' AND a.resource_id=${jobId}
      AND NOT EXISTS(SELECT 1 FROM audit_logs r WHERE r.project_id=a.project_id AND r.resource_type='job'
        AND r.resource_id=a.resource_id AND r.actor_type='system' AND r.actor_id='scheduler' AND r.result='ok'
        AND r.action=${PTY_CONSENT_REVOKED})
    ORDER BY a.id LIMIT 2 ${lockSubject ? db`FOR SHARE OF u` : db``}`;
  if (rows.length !== 1) return null;
  const parsed = Consent.safeParse(rows[0].after_json);
  if (!parsed.success) return null;
  const expected = binding(job);
  for (const [key,value] of Object.entries(expected)) {
    if (parsed.data[key as keyof typeof expected] !== value) return null;
  }
  return parsed.data;
}

/** Called only on successful explicit manual requeue, inside the same Job
 * transaction. Old consent cannot follow a changed execution generation. */
export async function revokePtyContinuationConsent(tx: typeof sql, jobId: string, projectId: string) {
  await tx`SELECT id FROM jobs WHERE id=${jobId} AND project_id=${projectId} FOR UPDATE`;
  await tx`INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
    SELECT 'system','scheduler',${PTY_CONSENT_REVOKED},${projectId}::uuid,'job',${jobId},'ok',
      ${tx.json({ schema: "deepsonar.pty-continuation-consent-revoked/v1", job_id: jobId, reason: "explicit_requeue" })}
    WHERE EXISTS(SELECT 1 FROM audit_logs a WHERE a.action=${PTY_CONSENT_ACTION}
      AND a.project_id=${projectId} AND a.resource_type='job' AND a.resource_id=${jobId}
      AND a.actor_type='system' AND a.actor_id='scheduler' AND a.result='ok')
    AND NOT EXISTS(SELECT 1 FROM audit_logs r WHERE r.action=${PTY_CONSENT_REVOKED}
      AND r.project_id=${projectId} AND r.resource_type='job' AND r.resource_id=${jobId}
      AND r.actor_type='system' AND r.actor_id='scheduler' AND r.result='ok')`;
}
