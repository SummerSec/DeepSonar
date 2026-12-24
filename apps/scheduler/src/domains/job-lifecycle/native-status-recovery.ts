import { recordDurableSystemAudit } from "../../audit.js";
import type { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { persistPreparedJob } from "../../job-creation.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { lockContinuationBudget } from "../job-control/continuation-budget.js";
import { createSqlJobLifecycleApplication } from "./application.js";
import { RECOVERY_RESUMED_ACTION, readRecoveryFacts } from "./auto-recovery.js";
import { readPtyCheckpointManifest, readPtyCheckpointMaterial } from "./pty-checkpoint.js";
import { ptyCheckpointAdapter, readPtyContinuationConsent } from "./pty-continuation-consent.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./replay-licence.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import type { NativeHumanSession } from "@deepsonar/runtime-sandbox";

const REGISTERED = "job.native_status_summary_registered";
const CONSUMED = "job.native_status_summary_resume_consumed";
const SCHEMA = "deepsonar.native-status-summary-recovery/v1";

export interface NativeSummaryResume {
  readonly jobId: string;
  readonly attemptId: string;
  readonly session: NativeHumanSession;
  readonly deadline: string;
  readonly remainingMs: number;
}
const issuedResumes = new WeakSet<NativeSummaryResume>();

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hasReadOnlyProfile(job: Record<string, unknown>) {
  const snapshot = object(job.agent_snapshot_json);
  return job.type === NATIVE_PLATFORM_STATUS_SUMMARY && snapshot.name === NATIVE_PLATFORM_STATUS_SUMMARY
    && snapshot.role_kind === "system" && !!job.canvas_id && !job.parent_job_id && !job.finding_id
    && !job.budget_owner_job_id && !job.budget_execution_job_id
    && ptyCheckpointAdapter(snapshot) !== null
    && object(snapshot.network_policy).allow_egress === false
    && object(snapshot.runtime_image).image_key === "deepsonar-base"
    && !snapshot.task_contract && !snapshot.knowledge_assignment && !snapshot.task_goal_review
    && ["platform_tools", "skills", "commands", "mcps", "subagents", "pi_extensions", "shared_assets", "env_keys", "config_files"]
      .every(key => Array.isArray(snapshot[key]) && snapshot[key].length === 0)
    && snapshot.env_vars !== null && typeof snapshot.env_vars === "object" && !Array.isArray(snapshot.env_vars)
    && Object.keys(snapshot.env_vars).length === 0;
}

function enrollment(job: Record<string, unknown>) {
  return { schema: SCHEMA, job_id: String(job.id), canvas_id: String(job.canvas_id),
    snapshot_sha256: controlInputDigest(job.agent_snapshot_json) };
}

/** 调度器的私有创建事务记录范围。角色同名无法生成这条记录。 */
async function registerNativeStatusSummary(tx: typeof sql, job: Record<string, unknown>) {
  if (job.status !== "pending" || !hasReadOnlyProfile(job) || !await readPtyContinuationConsent(tx, String(job.id))) {
    throw new Error("NATIVE_STATUS_SUMMARY_SCOPE_DENIED");
  }
  await recordDurableSystemAudit({
    action: REGISTERED, projectId: String(job.project_id), resourceType: "job", resourceId: String(job.id), after: enrollment(job),
  }, tx);
  await tx`INSERT INTO job_execution_clocks(job_id,budget_ms) VALUES (${String(job.id)}, ${Number(job.timeout_sec) * 1000})`;
}

/** 由内核使用已授权的管理员主体和冻结的内部摘要运行配置创建。 */
export async function enqueueNativeStatusSummary(db: typeof sql, input: {
  projectId: string; canvasId: string; actorId: string; snapshot: AgentRuntimeSnapshot; timeoutSec: number;
}) {
  return db.begin(async raw => String((await persistNativeStatusSummary(asSqlExecutor(raw), input)).id));
}

/** 调用方在同一事务内冻结画布和运行配置。 */
export async function persistNativeStatusSummary(tx: typeof sql, input: {
  projectId: string; canvasId: string; actorId: string; snapshot: AgentRuntimeSnapshot; timeoutSec: number;
}) {
  const { created } = await persistPreparedJob(tx, {
    projectId: input.projectId, canvasId: input.canvasId, type: NATIVE_PLATFORM_STATUS_SUMMARY,
    timeoutSec: input.timeoutSec, maxRequests: 4, ptyContinuationConsentActorId: input.actorId,
  }, { snapshot: input.snapshot, payload: { network_policy: { allow_egress: false } }, priority: 0 });
  await registerNativeStatusSummary(tx, created);
  return created;
}

async function hasEnrollment(tx: typeof sql, job: Record<string, unknown>) {
  const registered = await tx`SELECT id FROM audit_logs WHERE action=${REGISTERED} AND resource_type='job'
    AND resource_id=${String(job.id)} AND project_id=${String(job.project_id)} AND actor_type='system' AND actor_id='scheduler'
    AND result='ok' AND after_json=${tx.json(enrollment(job))} LIMIT 2`;
  return registered.length === 1;
}

/** 每次资源交接和启动前复核当前归属。审计标记本身无法替代本进程的交接对象。 */
export async function canStartNativeStatusSummary(
  db: typeof sql, jobId: string, attemptId: string, resume?: NativeSummaryResume, lockConsent = false,
) {
  const [job] = await db`SELECT j.*,a.attempt_no FROM jobs j JOIN canvases c ON c.id=j.canvas_id
      AND c.project_id=j.project_id AND c.status='active'
    JOIN job_attempts a ON a.job_id=j.id AND a.id=${attemptId} AND a.status='active' AND NOT a.cancel_requested
    WHERE j.id=${jobId} AND j.status IN ('claimed','provisioning','running')
      AND (j.execution_deadline_at IS NULL AND a.attempt_no=1 OR j.execution_deadline_at>clock_timestamp())`;
  if (!job || !hasReadOnlyProfile(job) || !await hasEnrollment(db, job)) return false;
  if (job.attempt_no === 1 && resume === undefined) return Boolean(await readPtyContinuationConsent(db, jobId, undefined, lockConsent));
  if (job.attempt_no !== 2 || !resume || !issuedResumes.has(resume) || resume.jobId !== jobId || resume.attemptId !== attemptId
    || new Date(job.execution_deadline_at).toISOString() !== resume.deadline) return false;
  return Boolean(await readPtyContinuationConsent(db, jobId, attemptId, lockConsent));
}

async function readNativeMaterial(db: typeof sql, jobId: string, successorAttemptId?: string) {
  const [old] = await db`SELECT a.id,a.sandbox_id,a.session_id FROM job_attempts a JOIN jobs j ON j.id=a.job_id
    WHERE j.id=${jobId} AND j.type=${NATIVE_PLATFORM_STATUS_SUMMARY} AND a.attempt_no=1`;
  if (!old?.sandbox_id || !old.session_id) return null;
  return readPtyCheckpointMaterial(db, {
    jobId, attemptId: String(old.id), sandboxId: String(old.sandbox_id), sessionId: String(old.session_id),
  }, successorAttemptId);
}

async function lockRecoveryScope(tx: typeof sql, jobId: string) {
  const [canvas] = await tx`SELECT c.id FROM canvases c JOIN jobs j ON j.canvas_id=c.id AND j.project_id=c.project_id
    WHERE j.id=${jobId} AND j.type=${NATIVE_PLATFORM_STATUS_SUMMARY} AND c.status='active' FOR UPDATE OF c`;
  if (!canvas) return null;
  const { rootId } = await lockContinuationBudget(tx, jobId);
  if (rootId !== jobId) return null;
  const [job] = await tx`SELECT * FROM jobs WHERE id=${jobId} AND canvas_id=${String(canvas.id)}
    AND execution_deadline_at>clock_timestamp()`;
  if (!job || job.sandbox_id || !hasReadOnlyProfile(job) || !await hasEnrollment(tx, job)) return null;
  const attempts = await tx`SELECT * FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no FOR UPDATE`;
  const [source, target] = attempts;
  if (!source || source.attempt_no !== 1 || source.status !== "failed" || source.cancel_requested
    || !source.sandbox_id || !source.session_id || attempts.length > 2) return null;
  await tx`SELECT id FROM job_attempt_effects WHERE job_id=${jobId} ORDER BY id FOR UPDATE`;
  const [clock] = await tx`SELECT budget_ms::text,used_ms::text FROM job_execution_clocks
    WHERE job_id=${jobId} AND attempt_id=${String(source.id)} AND active_since IS NULL
    AND used_ms>0 AND used_ms<budget_ms FOR UPDATE`;
  if (!clock) return null;
  const owner = { jobId, attemptId: String(source.id), sandboxId: String(source.sandbox_id), sessionId: String(source.session_id) };
  return { job, owner, target, clock, deadline: new Date(job.execution_deadline_at).toISOString() };
}

function binding(scope: NonNullable<Awaited<ReturnType<typeof lockRecoveryScope>>>, manifestSha256: string) {
  return { schema: "deepsonar.pty-recovery/v1", execution_profile: SCHEMA, job_id: scope.owner.jobId,
    attempt_id: scope.owner.attemptId, canvas_id: String(scope.job.canvas_id), deadline: scope.deadline,
    budget_ms: String(scope.clock.budget_ms), used_ms: String(scope.clock.used_ms), target_attempt_no: 2,
    checkpoint_sha256: manifestSha256 };
}

/** 在经过清理的原执行上登记一次恢复。领取后仍须校验并消费。 */
export async function prepareNativeStatusSummaryRecovery(db: typeof sql, jobId: string): Promise<boolean> {
  const material = await readNativeMaterial(db, jobId);
  if (!material || material.manifest.files.length !== 0) return false;
  const digest = controlInputDigest(material.manifest);
  return db.begin(async raw => {
    const tx = asSqlExecutor(raw);
    await tx`SET LOCAL lock_timeout='250ms'`;
    await tx`SET LOCAL statement_timeout='1000ms'`;
    const scope = await lockRecoveryScope(tx, jobId);
    if (!scope || scope.job.status !== "failed" || scope.target) return false;
    if (!await readPtyContinuationConsent(tx, jobId, undefined, true)) return false;
    const facts = await readRecoveryFacts(tx, jobId, "manifest");
    if (!facts?.currentPty || facts.trustedHostKill || !facts.eligibleState || !facts.oldExecutionExited
      || facts.unknownExternalEffect || facts.alreadyResumed || !facts.continuationConsent || !facts.checkpointVerified) return false;
    const manifest = await readPtyCheckpointManifest(tx, scope.owner);
    if (!manifest || controlInputDigest(manifest) !== digest) return false;
    await recordDurableSystemAudit({ action: RECOVERY_RESUMED_ACTION, projectId: String(scope.job.project_id),
      resourceType: "job", resourceId: jobId, after: binding(scope, digest) }, tx);
    if (!await createSqlJobLifecycleApplication(tx).transitionJob(jobId, "pending", { claimed_at: null, lease_expires_at: null,
      started_at: null, finished_at: null })) throw new Error("NATIVE_STATUS_SUMMARY_RECOVERY_STATE_CHANGED");
    return true;
  });
}

/** 启动和运行期回收共用有界准入。任一任务失败不阻塞其余任务。 */
export async function recoverNativeStatusSummaries(db: typeof sql): Promise<void> {
  const stopAt = performance.now() + 5000;
  const candidates = await db.begin(async raw => {
    const tx = asSqlExecutor(raw);
    await tx`SET LOCAL statement_timeout='1000ms'`;
    return tx`SELECT j.id::text FROM jobs j WHERE j.type=${NATIVE_PLATFORM_STATUS_SUMMARY} AND j.status='failed'
      AND j.sandbox_id IS NULL AND j.execution_deadline_at>clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM job_attempts a WHERE a.job_id=j.id AND a.attempt_no>1)
      ORDER BY j.execution_deadline_at,j.id LIMIT 32`;
  }).catch(() => []);
  for (const candidate of candidates) {
    if (performance.now() >= stopAt) break;
    await prepareNativeStatusSummaryRecovery(db, String(candidate.id)).catch(() => false);
  }
}

/** 只向领取成功的后继交接一次。此函数在分配沙箱和凭据之前运行。 */
export async function consumeNativeStatusSummaryRecovery(db: typeof sql, jobId: string, attemptId: string): Promise<NativeSummaryResume | null> {
  const material = await readNativeMaterial(db, jobId, attemptId);
  if (!material) return null;
  const digest = controlInputDigest(material.manifest);
  const resume = await db.begin(async raw => {
    const tx = asSqlExecutor(raw);
    const scope = await lockRecoveryScope(tx, jobId);
    if (!scope || scope.job.status !== "claimed" || scope.target?.id !== attemptId) return null;
    if (!await readPtyContinuationConsent(tx, jobId, attemptId, true)) return null;
    const consumed = await tx`SELECT id FROM audit_logs WHERE action=${CONSUMED} AND resource_type='job' AND resource_id=${jobId}
      AND project_id=${String(scope.job.project_id)} AND actor_type='system' AND actor_id='scheduler' AND result='ok' LIMIT 1`;
    if (consumed.length) return null;
    const manifest = await readPtyCheckpointManifest(tx, scope.owner, attemptId);
    if (!manifest || controlInputDigest(manifest) !== digest) return null;
    const claim = binding(scope, digest);
    const grants = await tx`SELECT id FROM audit_logs WHERE action=${RECOVERY_RESUMED_ACTION}
      AND resource_type='job' AND resource_id=${jobId} AND project_id=${String(scope.job.project_id)}
      AND actor_type='system' AND actor_id='scheduler' AND result='ok' AND after_json=${tx.json(claim)} LIMIT 2`;
    if (grants.length !== 1 || new Date(scope.deadline).getTime() <= Date.now()) return null;
    await recordDurableSystemAudit({ action: CONSUMED, projectId: String(scope.job.project_id), resourceType: "job",
      resourceId: jobId, after: { ...claim, successor_attempt_id: attemptId, grant_id: String(grants[0]!.id) } }, tx);
    return { jobId, attemptId, session: Object.freeze({ ...material.nativeSession }),
      deadline: scope.deadline, remainingMs: Number(scope.clock.budget_ms) - Number(scope.clock.used_ms) };
  });
  if (resume) issuedResumes.add(Object.freeze(resume));
  return resume;
}
