import { insertAuditLog, type AuditEntry } from "../../audit.js";
import { FAILURE_STATUSES } from "../../attempt-failures.js";
import { lockContinuationBudget } from "./continuation-budget.js";
import { readRecoveryFacts, recoveryAdmission, RECOVERY_RESUMED_ACTION } from "../job-lifecycle/auto-recovery.js";
import { revokePtyContinuationConsent } from "../job-lifecycle/pty-continuation-consent.js";

import { freezeJobRuntimeConfiguration } from "../../job-runtime-freeze.js";
import { freezeSnapshotEnvironment, readFrozenEnvironment, type FrozenEnvironment } from "../../snapshot-environment.js";
import { humanContinuationAdmission } from "./human-continuation-admission.js";
import { pauseHumanExecutionClock } from "./human-continuation-clock.js";
import { randomUUID } from "node:crypto";
import { parseFrozenPiExtensions } from "../../pi-extensions.js";
import { inspectGatewayRequestBudget, ensureGatewayRequestBudget, inspectRerunGatewayRequestBudget, ensureRerunGatewayRequestBudget, GatewayRequestBudgetError } from "../../gateway-request-policy.js";
import { readRepairRequeueAdmission } from "./repair-admission.js";
import { admitRepairGeneration } from "../job-attempt/repair-generation.js";
import { hasActiveCompletionRecoveryHandoff } from "../job-attempt/recovery.js";
import { normalizeTaskContract, normalizeTaskGoalReviewRequest } from "@deepsonar/shared-types";
import { taskContractDigest } from "../../task-outcome-snapshot.js";
import { freezeGoalReviewAssignment, goalReviewDigest } from "../../task-goal-review-source.js";
import { validateGoalReviewAssignment } from "../../task-goal-review.js";
import { ControlInputError } from "../../control-input.js";
import {
  DISPATCH_CLAIM_ADVISORY_KEY,
  parseRelatedFindingIds,
  resolveAgentSnapshotForJob,
  rulesForProject,
} from "../../core.js";
import { frozenTaskContract, taskContractPreflight } from "../../task-contract-preflight.js";
import type { TaskContractFeedback } from "@deepsonar/shared-types";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import { sql } from "../../db.js";
import { runner } from "../../runtime.js";
import { markAttemptInterrupted } from "../job-attempt/index.js";
import {
  createSqlJobLifecycleApplication,
  RESUMABLE_JOB_STATUSES,
} from "../job-lifecycle/index.js";
import type { RepairFeedback } from "@deepsonar/shared-types";
import {
  freezeAgentSnapshotNetworkPolicy,
  SnapshotUnresolvableError,
} from "../role-runtime-snapshot/index.js";
import { emptyIsolatedSharedAssetsSnapshot, recordSnapshotSharedAssets, resolveRerunCurrentSharedAssetOptions, upsertSharedAssetFrozenCatalog, type SharedAssetSelection } from "../shared-assets/index.js";
import { isolateKnowledgeJob } from "../project-knowledge/job-isolation.js";
import type { KnowledgeJobAssignment } from "@deepsonar/shared-types";
import { runtimeImageKeyFromSnapshot } from "../job-lifecycle/stall-policy.js";
import { importedResumeBlockedReason, jobProvenance, type JobProvenance } from "../../import-provenance.js";

export const SNAPSHOT_STALE = "SNAPSHOT_STALE" as const;
export const JOB_NOT_RESUMABLE = "JOB_NOT_RESUMABLE" as const;
export const JOB_NOT_CANCELLABLE = "JOB_NOT_CANCELLABLE" as const;
export { SnapshotUnresolvableError };

type SnapshotObject = Record<string, unknown>;

type GovernedSnapshotIdentity = {
  agent_cli: string | null;
  model: string | null;
  upstream_model: string | null;
  credential_id: string | null;
  credential_provider: string | null;
  gateway_provider_binding_version: number | null;
  gateway_provider_binding_credential_id: string | null;
  gateway_provider_binding_fingerprint: string | null;
  dsh_task_mode: string | null;
  reasoning: string | null;
  context_window_tokens: number | null;
  runtime_adapter_id: string | null;
  runtime_adapter_version: string | null;
  runtime_image_key: string | null;
  runtime_image_digest: string | null;
  runtime_contract_version: string | null;
};

export type SnapshotStaleDetail = {
  job_id: string;
  stale_fields: string[];
  resolution_error?: string;
  /** Optional structured RepairFeedback when resolution failed with a correctable cause (#681). */
  repair?: RepairFeedback;
};

export type RequeueJobResult =
  | {
      kind: "ok";
      job: Record<string, unknown>;
      from_status: string;
      abandoned_checkpoint: boolean;
      snapshot_refreshed: boolean;
      previous_sandbox_id: string | null;
      provenance: JobProvenance;
    }
  | { kind: "not_found" }
  | { kind: "not_resumable"; status: string; reason?: string; error_code?: string; provenance?: JobProvenance;
      missing_fields?: string[]; next_action?: "inspect-job-recovery" | "rerun-current" }
  | { kind: "target_authorization_blocked"; detail: SnapshotStaleDetail; blockers: TaskContractFeedback[]; provenance?: JobProvenance }
  | { kind: "snapshot_stale"; detail: SnapshotStaleDetail; provenance?: JobProvenance };

/** Throw inside recovery transactions; translate only after PostgreSQL rolled back. */
export class RecoveryTransitionError extends Error {
  constructor(readonly jobId: string, readonly status: string, readonly provenance?: JobProvenance) {
    super("恢复状态转换未完成；本次恢复已全部回滚，请检查当前 Job 状态");
    this.name = "RecoveryTransitionError";
  }
}

const resumableStatuses = new Set<string>(RESUMABLE_JOB_STATUSES);

function objectValue(value: unknown): SnapshotObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as SnapshotObject
    : {};
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Project only the governed execution identity. Mutable timestamps, RoleConfig
 * versions, catalog revisions, content hashes, and shared-asset revisions are
 * intentionally excluded: they do not determine whether the old CLI/model
 * identity is still the currently selected one.
 */
export function governedSnapshotIdentity(snapshot: unknown): GovernedSnapshotIdentity {
  const value = objectValue(snapshot);
  const runtime = objectValue(value.agent_runtime);
  const image = objectValue(value.runtime_image);
  const providerBinding = objectValue(value.gateway_provider_binding);
  return {
    agent_cli: nullableString(value.agent_cli),
    model: nullableString(value.model),
    upstream_model: nullableString(value.upstream_model),
    credential_id: nullableString(value.credential_id),
    credential_provider: nullableString(value.credential_provider),
    gateway_provider_binding_version: nullableNumber(providerBinding.version),
    gateway_provider_binding_credential_id: nullableString(providerBinding.credential_id),
    gateway_provider_binding_fingerprint: nullableString(providerBinding.fingerprint),
    dsh_task_mode: nullableString(value.dsh_task_mode),
    reasoning: nullableString(value.reasoning),
    context_window_tokens: nullableNumber(value.context_window_tokens),
    runtime_adapter_id: nullableString(runtime.adapter_id),
    runtime_adapter_version: nullableString(runtime.adapter_version),
    runtime_image_key: nullableString(image.image_key ?? value.runtime_image_key),
    runtime_image_digest: nullableString(image.image_digest),
    runtime_contract_version: nullableString(image.contract_version),
  };
}

export function snapshotIdentityDrift(oldSnapshot: unknown, currentSnapshot: unknown): string[] {
  const oldIdentity = governedSnapshotIdentity(oldSnapshot);
  const currentIdentity = governedSnapshotIdentity(currentSnapshot);
  return (Object.keys(currentIdentity) as Array<keyof GovernedSnapshotIdentity>)
    .filter((key) => oldIdentity[key] !== currentIdentity[key]);
}

function safeResolutionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 500) || "current snapshot resolution failed";
}

export function isSnapshotUnresolvableError(error: unknown): error is SnapshotUnresolvableError {
  for (let current: unknown = error; current; current = current instanceof Error ? current.cause : undefined) {
    if (current instanceof SnapshotUnresolvableError) return true;
    if (current instanceof Error && current.name === "SnapshotUnresolvableError") return true;
  }
  return false;
}

/** Prefer SnapshotUnresolvableError.repair, then walk Error.cause for `.repair`. */
export function repairFromUnresolvableError(error: unknown): RepairFeedback | undefined {
  for (let current: unknown = error; current; current = current instanceof Error ? current.cause : undefined) {
    if (current instanceof SnapshotUnresolvableError && current.repair) return current.repair;
    if (current && typeof current === "object" && "repair" in current) {
      const repair = (current as { repair?: unknown }).repair;
      if (
        repair
        && typeof repair === "object"
        && typeof (repair as { category?: unknown }).category === "string"
        && typeof (repair as { code?: unknown }).code === "string"
        && typeof (repair as { message?: unknown }).message === "string"
      ) {
        return repair as RepairFeedback;
      }
    }
  }
  return undefined;
}

export function findSnapshotUnresolvableError(error: unknown): SnapshotUnresolvableError | undefined {
  for (let current: unknown = error; current; current = current instanceof Error ? current.cause : undefined) {
    if (current instanceof SnapshotUnresolvableError) return current;
  }
  return undefined;
}

export function currentSnapshotUnresolvableBody(
  error: unknown,
  extras?: { repair?: RepairFeedback },
) {
  const snap = findSnapshotUnresolvableError(error);
  const errorCode = snap?.error_code
    ?? (error instanceof SnapshotUnresolvableError ? error.error_code : SNAPSHOT_STALE);
  const repair = extras?.repair ?? snap?.repair ?? repairFromUnresolvableError(error);
  return {
    error: "当前受治理运行配置无法解析；请修复 RoleConfig、Credential 或运行镜像配置后重试",
    error_code: errorCode,
    stale_fields: ["current_snapshot_unresolvable"],
    resolution_error: safeResolutionError(error),
    next_action: "fix-current-configuration" as const,
    ...(repair ? { repair } : {}),
  };
}

export async function frozenSnapshotStaleDetail(
  tx: typeof sql,
  job: Record<string, unknown>,
): Promise<SnapshotStaleDetail | null> {
  const jobId = String(job.id);
  try {
    const currentSnapshot = await resolveCurrentSnapshotForExistingJob(tx, job);
    const staleFields = snapshotIdentityDrift(job.agent_snapshot_json, currentSnapshot);
    return staleFields.length > 0 ? { job_id: jobId, stale_fields: staleFields } : null;
  } catch (error) {
    const repair = repairFromUnresolvableError(error);
    return {
      job_id: jobId,
      stale_fields: ["current_snapshot_unresolvable"],
      resolution_error: safeResolutionError(error),
      ...(repair ? { repair } : {}),
    };
  }
}

/** Preserve the original image and extension selection; re-resolve their current admission and configuration. */
export function frozenRuntimeImageOverride(snapshot: unknown): { runtimeImageKey?: string; piExtensionIds?: string[] } | undefined {
  const key = runtimeImageKeyFromSnapshot(snapshot);
  const extensions = parseFrozenPiExtensions(objectValue(snapshot).pi_extensions).map(extension => extension.id);
  return key || extensions.length ? { ...(key ? { runtimeImageKey: key } : {}),
    ...(extensions.length ? { piExtensionIds: extensions } : {}) } : undefined;
}

/**
 * #1320：重跑重建快照时保留目标环境。原快照里的声明最可信（创建期冻结），
 * 其次用从 Canvas target 重新冻结的兜底值；两者都没有就不写字段，交给检索侧判未知。
 */
/** 旧快照里只读一次环境：`environment` 优先，其次兼容旧字段 `target_environment`。 */
export function readSnapshotEnvironment(previous: Record<string, unknown> | null | undefined): FrozenEnvironment | null {
  const record = previous ?? {};
  return readFrozenEnvironment(record.environment) ?? readFrozenEnvironment(record.target_environment);
}

/** 写回：只接收已校验的环境值，不重复解析快照（评审 r3）。 */
export function inheritSnapshotEnvironment<T extends object>(
  environment: FrozenEnvironment | null | undefined,
  snapshot: T,
): T & { environment?: FrozenEnvironment } {
  return environment === null || environment === undefined ? snapshot : { ...snapshot, environment };
}

export async function resolveCurrentSnapshotForExistingJob(
  tx: typeof sql,
  job: Record<string, unknown>,
  options?: {
    persistFrozenCatalog?: boolean;
    onFrozenCatalogResolved?: (catalog: { revision: string; assets: readonly SharedAssetSelection[] }) => void;
  },
): Promise<AgentRuntimeSnapshot> {
  const payload = objectValue(job.payload_json);
  const findingIds = [
    ...new Set([
      ...(job.finding_id ? [String(job.finding_id).toLowerCase()] : []),
      ...parseRelatedFindingIds(payload),
    ]),
  ];
  const rerunAssetOptions = await resolveRerunCurrentSharedAssetOptions(tx, job, findingIds);
  const resolved = await freezeAgentSnapshotNetworkPolicy(
    tx,
    String(job.canvas_id),
    await resolveAgentSnapshotForJob(
      tx,
      String(job.project_id),
      String(job.type),
      findingIds,
      {
        ...frozenRuntimeImageOverride(job.agent_snapshot_json),
        existingJobId: String(job.id),
        existingCredentialId: typeof objectValue(job.agent_snapshot_json).credential_id === "string"
          ? String(objectValue(job.agent_snapshot_json).credential_id) : null,
        sharedAssetIsolationMode: rerunAssetOptions.isolationMode,
        sharedAssetInputs: rerunAssetOptions.sharedAssetInputs,
        explicitlyAssociatedVersionIds: rerunAssetOptions.explicitlyAssociatedVersionIds,
        isolatedMakerJobIds: rerunAssetOptions.isolatedMakerJobIds,
        knowledgeAssignment: (objectValue(job.agent_snapshot_json).knowledge_assignment as KnowledgeJobAssignment | undefined) ?? null,
        canvasId: job.canvas_id ? String(job.canvas_id) : null,
        persistFrozenCatalog: options?.persistFrozenCatalog ?? false,
        onFrozenCatalogResolved: options?.onFrozenCatalogResolved,
      },
    ),
  );
  const previousKnowledgeAssignment = objectValue(job.agent_snapshot_json).knowledge_assignment as KnowledgeJobAssignment | undefined;
  const isolatedResolved = previousKnowledgeAssignment
    ? isolateKnowledgeJob(resolved, previousKnowledgeAssignment)
    : resolved;
  const { snapshotWithKnobs: runtimeCurrent } = await freezeJobRuntimeConfiguration(tx,
    { projectId: String(job.project_id), type: String(job.type),
      ...(typeof job.timeout_sec === "number" ? { timeoutSec: job.timeout_sec } : {}) }, isolatedResolved, { snapshot: job.agent_snapshot_json });
  const current = previousKnowledgeAssignment?.stage === "trial"
    ? {
        ...runtimeCurrent,
        knowledge_assignment: previousKnowledgeAssignment,
        ...emptyIsolatedSharedAssetsSnapshot("trial_arm_asset_free"),
      }
    : previousKnowledgeAssignment
      ? { ...runtimeCurrent, knowledge_assignment: previousKnowledgeAssignment }
      : runtimeCurrent;
  // #1320：换模型重跑会重建快照，不能因此丢掉创建期冻结的目标环境（否则 2.0 任务会搜到 1.0 的知识）。
  // 原快照里有就沿用；没有再从 Canvas target 重新冻结一次（与创建期同一来源）。
  const snapshotBefore = objectValue(job.agent_snapshot_json);
  // 只校验一次：null / 空对象 / 非法形状都算「没有可信环境」，此时才去看 Canvas；
  // 判据与最终写入的值来自同一个结果，不会出现「判断说有、写进去是坏的」。
  // 检索侧按 environment → 旧 target_environment 的顺序读；重跑必须一致，
  // 否则只有旧字段的 2.0 快照会被 Canvas 的 1.0 覆盖（评审 r2）。
  const inheritedEnvironment = readSnapshotEnvironment(snapshotBefore);
  const environment = inheritedEnvironment
    ?? (await freezeSnapshotEnvironment(tx, String(job.canvas_id), {} as Record<string, never>)).environment
    ?? null;
  const withEnvironment = <T extends object>(snapshot: T): T & { environment?: FrozenEnvironment } =>
    inheritSnapshotEnvironment(environment, snapshot);
  const previous = snapshotBefore.task_goal_review;
  if (previous === undefined && payload.goal_review === undefined) return withEnvironment(current);
  // The existing assignment is the authority, never the mutable rerun payload.
  // Re-resolve current permissions first, then prove that the original source,
  // contract and reviewer identity still describe exactly the same assignment.
  const assignment = validateGoalReviewAssignment(previous, String(job.project_id), String(job.canvas_id), String(job.id));
  if (taskContractDigest(normalizeTaskContract(objectValue(job.agent_snapshot_json).task_contract)) !== assignment.request.task_contract_sha256 ||
    (payload.goal_review !== undefined && goalReviewDigest(normalizeTaskGoalReviewRequest(payload.goal_review)) !== goalReviewDigest(assignment.request))) {
    throw new ControlInputError("invalid_payload", "goal_review_rerun_assignment_mismatch", "goal_review", { task_goal_review: { code: "goal_review_rerun_assignment_mismatch" } });
  }
  const refreshed = await freezeGoalReviewAssignment(tx, String(job.project_id), String(job.canvas_id), current, assignment.request);
  if (refreshed.task_goal_review.assignment_sha256 !== assignment.assignment_sha256) {
    throw new ControlInputError("invalid_payload", "goal_review_source_changed", "goal_review", { task_goal_review: { code: "goal_review_source_changed" } });
  }
  return withEnvironment(refreshed);
}

export async function revokeOldRuntimeGrants(tx: typeof sql, jobId: string, reason: string): Promise<void> {
  await tx`
    UPDATE job_tokens
    SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
    WHERE job_id = ${jobId} AND status = 'active'`;
  await tx`
    UPDATE job_capability_tokens
    SET revoked_at = now(), revoke_reason = ${reason}
    WHERE job_id = ${jobId} AND revoked_at IS NULL`;
}

async function resetReportState(tx: typeof sql, jobId: string): Promise<void> {
  await tx`
    UPDATE task_reports SET status = 'pending', error = NULL, updated_at = now()
    WHERE report_job_id = ${jobId} AND status = 'failed'`;
  await tx`
    UPDATE finding_reports SET status = 'pending', error = NULL, updated_at = now()
    WHERE report_job_id = ${jobId} AND status = 'failed'`;
}

/** Shared read-only target authorization gate; callers hold Canvas -> Job. */
export async function requeueTargetAuthorizationBlockers(tx: typeof sql, job: Record<string, unknown>,
  currentSnapshot: unknown, mode: "resume-frozen" | "rerun-current"): Promise<TaskContractFeedback[]> {
  const storedSnapshot = objectValue(job.agent_snapshot_json);
  const storedTargetAuthorization = storedSnapshot.target_authorization;
  const currentSnapshotObject = objectValue(currentSnapshot);
  const targetAuthorization = mode === "resume-frozen" ? storedTargetAuthorization : currentSnapshotObject.target_authorization;
  const executionSnapshot = mode === "resume-frozen" ? storedSnapshot : currentSnapshotObject;
  const taskContract = frozenTaskContract(executionSnapshot);
  if (!taskContract) return [];
  const payload = objectValue(job.payload_json);
  const rules = await rulesForProject(tx, String(job.project_id));
  return taskContractPreflight(tx, String(job.project_id), taskContract,
    Boolean(objectValue(executionSnapshot.network_policy).allow_egress) && rules.allowEgress, {
      principalId: targetAuthorization && typeof targetAuthorization === "object" && !Array.isArray(targetAuthorization)
        && typeof (targetAuthorization as SnapshotObject).principal_id === "string"
        ? (targetAuthorization as SnapshotObject).principal_id as string : null,
      content: typeof payload.content === "string" ? payload.content : undefined,
      frozenTargetAuthorization: targetAuthorization,
      requireFrozenTargetAuthorization: true,
    });
}

/**
 * Re-enqueue one recoverable Job. Both modes resolve the complete current
 * snapshot under the dispatcher admission lock. resume rejects identity drift
 * and retains the old snapshot; rerun-current atomically installs the newly
 * resolved snapshot before exposing pending to Dispatcher.
 */
/**
 * #1223：断点不可用时「放弃现场」的只读校验。**不写任何状态**：
 * 只有当前 Attempt 的请求、且断点已进入明确的失败终态（blocked + 错误码）才算
 * 不可恢复；preparing 仍可能在保存、ready 则本就可用，两者都拒绝。
 *
 * 返回 `{ ok: true, requestId }` 表示可以放弃；返回 `{ ok: false, reason }` 表示拒绝。
 * 真正的关闭发生在所有校验通过、且事务内剩余步骤失败会整体回滚的位置。
 */
export async function validateAbandonableCheckpoint(
  tx: typeof sql,
  jobId: string,
): Promise<{ ok: true; requestId: string } | { ok: false; reason: string }> {
  const [request] = await tx`SELECT r.id, r.status, r.checkpoint_status, r.checkpoint_error_code,
      r.resumed_at, a.attempt_no
    FROM human_requests r
    LEFT JOIN job_attempts a ON a.id = r.attempt_id
    WHERE r.job_id = ${jobId}
    ORDER BY r.revision DESC, r.created_at DESC, r.id DESC
    LIMIT 1`;
  if (!request) return { ok: false, reason: "没有可放弃的人工请求；如需重跑请直接使用重跑入口。" };
  if (request.resumed_at) return { ok: false, reason: "该人工请求已进入续做流程，不能放弃现场。" };
  if (String(request.checkpoint_status) !== "blocked" || !request.checkpoint_error_code) {
    return { ok: false,
      reason: "断点尚未进入失败终态（可能仍在保存或本可用）；放弃现场只适用于已确认不可用的情况。" };
  }
  const [latest] = await tx`SELECT attempt_no FROM job_attempts WHERE job_id = ${jobId}
    ORDER BY attempt_no DESC LIMIT 1`;
  if (!latest || Number(request.attempt_no) !== Number(latest.attempt_no)) {
    return { ok: false, reason: "最近的人工请求不属于当前 Attempt，保守拒绝放弃现场。" };
  }
  return { ok: true, requestId: String(request.id) };
}

/** 关掉被放弃的人工请求；由调用方在事务内、所有校验通过之后调用。 */
export async function closeAbandonedCheckpoint(tx: typeof sql, requestId: string): Promise<void> {
  await tx`UPDATE human_requests SET status='closed', revision=revision+1, closed_at=now(),
    close_reason='abandoned_checkpoint'
    WHERE id=${requestId} AND status IN ('open','answered') AND resumed_at IS NULL`;
}

interface RequeueOptions {
  abandonCheckpoint?: boolean;
  manual?: {
    action: "job.rerun" | "job.resume" | "job.rerun_current";
    record: (tx: typeof sql, entry: AuditEntry) => Promise<void>;
  };
}

export async function requeueJob(
  jobId: string,
  mode: "resume-frozen" | "rerun-current",
  humanRequestId?: string,
  options?: RequeueOptions,
): Promise<RequeueJobResult> {
  return requeueJobInternal(sql, jobId, mode, humanRequestId, options);
}

/** Host-only entry: explicit current Attempt, no public route or historical sweep. */
export async function requeuePtyRecovery(db: typeof sql, jobId: string, attemptId: string): Promise<RequeueJobResult> {
  if (!attemptId) throw new Error("PTY_RECOVERY_ATTEMPT_REQUIRED");
  return requeueJobInternal(db, jobId, "resume-frozen", undefined, { recoveryAttemptId: attemptId });
}

async function requeueJobInternal(
  db: typeof sql,
  jobId: string,
  mode: "resume-frozen" | "rerun-current",
  humanRequestId?: string,
  options?: RequeueOptions & { recoveryAttemptId?: string },
): Promise<RequeueJobResult> {
  const result = await db.begin(async (rawTx) => {
    // SAFETY: postgres.js hands the transaction handle the same tagged-template
    // interface as `sql`; the assertion only widens the transaction type.
    const tx = rawTx as unknown as typeof sql;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;

    const [locator] = await tx`SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
    if (!locator) return { kind: "not_found" as const };
    if (!locator.canvas_id) {
      return {
        kind: "snapshot_stale" as const,
        detail: {
          job_id: jobId,
          stale_fields: ["canvas_id"],
          resolution_error: "Job 缺少 canvas_id，无法按当前任务策略解析快照",
        },
      };
    }

    // Canonical mutable-domain order: Canvas first, then Job. The dispatcher
    // advisory lock is already held, so no pending Job can be claimed between
    // snapshot replacement and the status transition.
    const [canvas] = await tx`
      SELECT id FROM canvases WHERE id = ${String(locator.canvas_id)} FOR UPDATE`;
    if (!canvas) {
      return {
        kind: "snapshot_stale" as const,
        detail: {
          job_id: jobId,
          stale_fields: ["canvas_id"],
          resolution_error: "Job 所属 Canvas 不存在",
        },
      };
    }
    try { await lockContinuationBudget(tx, jobId); }
    catch { return { kind: "not_resumable" as const, status: "failed", error_code: "CONTINUATION_EXECUTION_SUPERSEDED" }; }
    const [job] = await tx`
      SELECT id, project_id, canvas_id, finding_id, type, status, payload_json,
             agent_snapshot_json, sandbox_id, priority, timeout_sec, execution_deadline_at
      FROM jobs WHERE id = ${jobId} FOR UPDATE`;
    if (!job) return { kind: "not_found" as const };
    const status = String(job.status);
    const provenance = jobProvenance(status, job.payload_json);
    const importedBlock = importedResumeBlockedReason(provenance, status);
    if (importedBlock) {
      return {
        kind: "not_resumable" as const,
        status,
        reason: importedBlock,
        error_code: status === "cancelled" && provenance.source === "import"
          ? "JOB_IMPORTED_READONLY"
          : JOB_NOT_RESUMABLE,
        provenance,
      };
    }
    if (!resumableStatuses.has(status)) {
      return { kind: "not_resumable" as const, status, provenance };
    }
    await tx`SELECT id FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no FOR UPDATE`;
    const recoveryAttemptId = options?.recoveryAttemptId;
    if (recoveryAttemptId) {
      await tx`SELECT id FROM job_attempt_effects WHERE job_id=${jobId} ORDER BY id FOR UPDATE`;
      const verdict = recoveryAdmission(await readRecoveryFacts(tx, jobId), recoveryAttemptId);
      if (verdict.action !== "resume_once") return {
        kind: "not_resumable" as const, status, provenance,
        error_code: "PTY_RECOVERY_NOT_AUTHORIZED", reason: verdict.reason,
      };
    }
    // #1223：断点封存失败时若不给出口，Job 会永久停在 waiting_human。这里只接受显式声明
    // 「按当前配置重新执行、不继承旧现场」，且只在断点确实不可用时生效。
    const abandonCheckpoint = mode === "rerun-current" && options?.abandonCheckpoint === true;
    let abandonRequestId: string | null = null;
    if(status==='waiting_human'&&abandonCheckpoint) {
      const verdict=await validateAbandonableCheckpoint(tx,jobId);
      if(!verdict.ok) return {kind:"not_resumable" as const,status,provenance,
        error_code:"CHECKPOINT_ABANDON_NOT_APPLICABLE",reason:verdict.reason};
      abandonRequestId=verdict.requestId;
    }
    let recoveryHandoffWait = false;
    if(status==='waiting_human'&&!humanRequestId&&!abandonCheckpoint) {
      const admission=await readRepairRequeueAdmission(tx,jobId);
      if(admission.blocker) return {kind:"not_resumable" as const,status,provenance,
        error_code:admission.blocker.code,reason:admission.blocker.reason};
      const [request] = await tx`SELECT id FROM human_requests WHERE job_id=${jobId}
        AND status IN ('open','answered') AND resumed_at IS NULL
        ORDER BY revision DESC, created_at DESC, id DESC LIMIT 1`;
      if (request) {
        const { blocker, request: currentRequest } = await humanContinuationAdmission(tx, job, String(request.id));
        const previousError = currentRequest?.resume_error_code;
        if (!blocker && previousError) {
          if (previousError === "SNAPSHOT_STALE") return { kind: "not_resumable" as const, status, provenance,
            error_code: previousError, reason: "调度器上次检查发现任务配置与保存的现场不一致。请核对配置后查看下一次检查结果。" };
          if (previousError === "HUMAN_CONTINUATION_AUTHORIZATION_BLOCKED") return { kind: "not_resumable" as const, status, provenance,
            error_code: previousError, reason: "调度器上次未能通过续做授权检查。请核对目标授权后查看下一次检查结果。" };
          return { kind: "not_resumable" as const, status, provenance, error_code: "HUMAN_CONTINUATION_BLOCKED",
            reason: "调度器上次尝试续做时受阻。请查看当前人工请求记录和下一次检查结果。" };
        }
        const checkpointBlocked = "无法从原现场继续。请有权限的操作员核对执行状态和资源回收记录，必要时确认取消任务。";
        const reasons: Record<string, string> = {
          HUMAN_REPLY_REQUIRED: "请回复当前人工请求。",
          HUMAN_CHECKPOINT_SECRET_DETECTED: "保存现场时命中凭据保护规则，无法从此处继续。请取消该任务或新建任务。",
          HUMAN_CHECKPOINT_EXPIRED: "保存的现场已过期，请取消该任务或新建任务。",
          HUMAN_CHECKPOINT_FILE_COUNT_LIMIT: `现场文件数量超过保存上限。${checkpointBlocked}`,
          HUMAN_CHECKPOINT_SIZE_LIMIT: `现场文件大小超过保存上限。${checkpointBlocked}`,
          HUMAN_CHECKPOINT_UNSAFE_FILE: `工作区包含不支持保存的文件类型或链接。${checkpointBlocked}`,
          HUMAN_CHECKPOINT_PROCESS_CHANGED: `保存现场前进程状态发生变化。${checkpointBlocked}`,
          HUMAN_CHECKPOINT_PROCESS_NOT_QUIESCENT: `保存现场前工作区进程未能静止。${checkpointBlocked}`,
          HUMAN_CHECKPOINT_SCAN_FAILED: `现场文件检查未完成，具体原因不明。${checkpointBlocked}`,
          HUMAN_CHECKPOINT_NOT_READY: "现场仍未就绪，请查看人工请求中的断点状态。",
          HUMAN_CONTINUATION_USAGE_UNKNOWN: "模型用量仍待核对，结清后可继续。",
          HUMAN_CONTINUATION_RESOURCES_PENDING: "任务仍占用设备，等待租约释放后可继续。",
          EXECUTION_TIME_EXHAUSTED: "无法确认还有可用执行时间，请核对任务的计时记录和剩余预算。",
        };
        return { kind: "not_resumable" as const, status, provenance,
          error_code: blocker ?? "HUMAN_CONTINUATION_PENDING",
          reason: blocker ? reasons[blocker] ?? "无法恢复已保存的现场，请根据错误码核对当前人工请求。"
            : "回复已保存，正在等待调度器从原现场继续。" };
      }
      // #1749：平台完成恢复移交等待（无人工请求且全部未决效果已对账结算）允许经既有显式恢复准入进入新执行代际。
      recoveryHandoffWait = await hasActiveCompletionRecoveryHandoff(tx, jobId);
    }
    const [previousContinuation]=!humanRequestId&&['failed','timeout','orphan'].includes(status)
      ?await tx`SELECT id FROM human_requests WHERE job_id=${jobId} AND resumed_at IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 1`:[];
    const continuationId=humanRequestId??(abandonCheckpoint?undefined:previousContinuation?.id);
    const continuation=continuationId?await humanContinuationAdmission(tx,job,String(continuationId),!humanRequestId):null;
    if(continuation&&mode==='rerun-current') return {kind:'not_resumable' as const,status,provenance,
      error_code:'HUMAN_CONTINUATION_REQUIRES_FROZEN',reason:'已封存续做只接受原冻结快照；更换配置须另建任务。'};
    if(!abandonCheckpoint&&(continuation?.blocker||(status==='waiting_human'&&!humanRequestId&&!recoveryHandoffWait))) return {
      kind:"not_resumable" as const,status,provenance,error_code:continuation?.blocker??"HUMAN_REPLY_REQUIRED",
      reason:"人工回复和可校验断点均须通过当前续做准入。",
    };

    // A failed run may only resume an already sealed, owner-bound checkpoint.
    // Never treat a clean sandbox or a settled ledger as a checkpoint.
    if (recoveryAttemptId && (!continuation?.request || continuation.blocker)) return {
      kind: "not_resumable" as const, status, provenance,
      error_code: "PTY_RECOVERY_CHECKPOINT_REQUIRED",
      reason: "自动恢复必须通过既有断点、回复及执行归属准入",
    };

    let currentSnapshot: AgentRuntimeSnapshot;
    const deferredFrozenCatalog: { value: { revision: string; assets: readonly SharedAssetSelection[] } | null } = { value: null };
    try {
      currentSnapshot = await resolveCurrentSnapshotForExistingJob(tx, job as Record<string, unknown>, {
        persistFrozenCatalog: false,
        onFrozenCatalogResolved: (catalog) => {
          deferredFrozenCatalog.value = catalog;
        },
      });
    } catch (error) {
      const repair = repairFromUnresolvableError(error);
      return {
        kind: "snapshot_stale" as const,
        detail: {
          job_id: jobId,
          stale_fields: ["current_snapshot_unresolvable"],
          resolution_error: safeResolutionError(error),
          ...(repair ? { repair } : {}),
        },
        provenance,
      };
    }

    const staleFields = snapshotIdentityDrift(job.agent_snapshot_json, currentSnapshot);
    if (mode === "resume-frozen" && staleFields.length > 0) {
      return {
        kind: "snapshot_stale" as const,
        detail: { job_id: jobId, stale_fields: staleFields },
        provenance,
      };
    }

    // Target authorization is a live, read-only authority check.  It runs
    // before Attempt interruption, grant revocation, or the pending transition
    // so a revoked/expired target cannot make a new historical side effect.
    const blockers = await requeueTargetAuthorizationBlockers(tx, job, currentSnapshot, mode);
    if (blockers.length > 0) {
      return {
        kind: "target_authorization_blocked" as const,
        detail: {
          job_id: jobId,
          stale_fields: ["target_authorization"],
          resolution_error: "目标授权 authority 未确认当前项目、目标、主体、动作或前置条件",
        },
        blockers,
        provenance,
      };
    }

    // Fence effect intent writers before inspecting the old ledger. An idle DB
    // observation alone cannot prove that a concurrent old runner stayed idle.
    try {
      if (mode === "rerun-current") await inspectRerunGatewayRequestBudget(tx, jobId, job.agent_snapshot_json, currentSnapshot);
      else await inspectGatewayRequestBudget(tx, jobId, job.agent_snapshot_json);
    }
    catch (error) {
      if (!(error instanceof GatewayRequestBudgetError)) throw error;
      let nextAction: "inspect-job-recovery" | "rerun-current" = "inspect-job-recovery";
      if (mode === "resume-frozen" && error.missing_fields.length) {
        try {
          await inspectRerunGatewayRequestBudget(tx, jobId, job.agent_snapshot_json, currentSnapshot);
          const admission = await readRepairRequeueAdmission(tx, jobId);
          if (!admission.blocker && !(await requeueTargetAuthorizationBlockers(tx, job, currentSnapshot, "rerun-current")).length) {
            nextAction = "rerun-current";
          }
        } catch (recoveryError) {
          if (!(recoveryError instanceof GatewayRequestBudgetError)) throw recoveryError;
        }
      }
      return { kind: "not_resumable" as const, status, provenance, reason: error.message, error_code: error.code,
        ...(error.missing_fields.length ? { missing_fields: error.missing_fields } : {}), next_action: nextAction };
    }

    const repairAdmission = await readRepairRequeueAdmission(tx, jobId);
    if (repairAdmission.blocker) return { kind: "not_resumable" as const, status, provenance,
      reason: repairAdmission.blocker.reason, error_code: repairAdmission.blocker.code };
    if (mode === "rerun-current") await ensureRerunGatewayRequestBudget(tx, jobId, job.agent_snapshot_json, currentSnapshot);
    else await ensureGatewayRequestBudget(tx, jobId, job.agent_snapshot_json);
    if (repairAdmission.budget && repairAdmission.deadline) {
      await admitRepairGeneration(tx, jobId, repairAdmission.budget.receipt_ref, repairAdmission.deadline, mode);
    }
    // A stopped ordinary run may have lost its finally hook. Carry its elapsed
    // time conservatively; never transfer an active clock to another owner.
    const [previous] = await tx`SELECT id, status, attempt_no FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no DESC LIMIT 1`;
    if (previous) await pauseHumanExecutionClock(tx,jobId,String(previous.id));

    // waiting_human may still own the previous active Attempt. Close it as an
    // interrupted execution and preserve every settled/unknown effect; the
    // next dispatcher claim must create a new Attempt.
    await markAttemptInterrupted(
      tx,
      jobId,
      mode === "rerun-current" ? "按当前配置重新执行" : "使用旧冻结快照重新执行",
    );
    await revokeOldRuntimeGrants(tx, jobId, mode);

    if (mode === "rerun-current") {
      if (deferredFrozenCatalog.value && deferredFrozenCatalog.value.assets.length > 0 && currentSnapshot.shared_assets_catalog_ref === deferredFrozenCatalog.value.revision) {
        await upsertSharedAssetFrozenCatalog(tx, String(job.project_id), deferredFrozenCatalog.value.revision, deferredFrozenCatalog.value.assets);
      }
      await tx`DELETE FROM job_shared_asset_versions WHERE job_id = ${jobId}`;
      await recordSnapshotSharedAssets(tx, jobId, currentSnapshot);
    }

    if(abandonRequestId) await closeAbandonedCheckpoint(tx,abandonRequestId);
    const transitioned = await createSqlJobLifecycleApplication(tx).transitionJob(jobId, "pending", {
      agent_snapshot_json: tx.json(
        (mode === "rerun-current" ? currentSnapshot : job.agent_snapshot_json) as never,
      ),
      error: null,
      sandbox_id: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: null,
      finished_at: null,
      heartbeat_at: null,
    });
    if (!transitioned) throw new RecoveryTransitionError(jobId, status, provenance);
    // #1181: only the explicit host recovery entry retains its original hard deadline.
    if (!recoveryAttemptId) {
      await revokePtyContinuationConsent(tx, jobId, String(job.project_id));
      await tx`UPDATE jobs SET execution_deadline_at=NULL WHERE id=${jobId}`;
    }
    if(continuation?.request) {
      const [latest]=await tx`SELECT id,attempt_no FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no DESC LIMIT 1`;
      const generationId=randomUUID();
      const [{next}]=await tx`SELECT COALESCE(MAX(job_seq),0)+1 AS next FROM events WHERE job_id=${jobId}`;
      await tx`INSERT INTO event_dedup(event_id,job_id) VALUES(${generationId},${jobId})`;
      await tx`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json)
        VALUES(${jobId},${generationId},${next},${continuation.request.attempt_id},'control_receipt',${tx.json({
          v:1,authority:"scheduler",subtype:"human_continuation",request_id:String(continuation.request.id),
          reply_ref:String(continuation.request.reply_message_id),supersedes_attempt_id:String(latest.id),
          target_attempt_no:Number(latest.attempt_no)+1,mode:"structured",remaining_execution_ms:continuation.remainingMs,
        })})`;
      await tx`UPDATE human_requests SET resumed_at=clock_timestamp(),target_attempt_no=${Number(latest.attempt_no)+1},
        resume_error_code=NULL WHERE id=${continuation.request.id}`;
    }
    const updated = {
      id: job.id,
      project_id: job.project_id,
      canvas_id: job.canvas_id,
      type: job.type,
      status: transitioned.status,
      priority: job.priority,
    };

    await resetReportState(tx, jobId);
    await tx`
      UPDATE canvas_nodes SET status = 'pending', updated_at = now()
      WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]})`;
    if (options?.manual) {
      // 入队和审计同事务。不能跳过最新执行，向前搜索另一条失败记录。
      const bind = previous?.status === status && FAILURE_STATUSES.some(value => value === status);
      await options.manual.record(tx, {
        action: options.manual.action,
        projectId: String(job.project_id), resourceType: "job", resourceId: String(job.id),
        before: { status },
        after: {
          status: "pending",
          execution: mode === "rerun-current" ? "current_snapshot" : "frozen_snapshot",
          snapshot_refreshed: mode === "rerun-current",
          ...(abandonRequestId ? { abandoned_checkpoint: true } : {}),
          ...(bind ? { source_attempt_id: previous.id, target_attempt_no: previous.attempt_no + 1 } : {}),
        },
      });
    }
    if (recoveryAttemptId) {
      // This audit, the checkpoint generation, and pending become visible in
      // the same commit. A lost COMMIT response cannot create a second run.
      const [boundary] = await tx`SELECT j.execution_deadline_at, a.attempt_no
        FROM jobs j JOIN job_attempts a ON a.job_id=j.id AND a.id=${recoveryAttemptId}
        WHERE j.id=${jobId} AND j.execution_deadline_at>clock_timestamp()`;
      if (!boundary) throw new RecoveryTransitionError(jobId, status, provenance);
      await insertAuditLog(tx, {
        actorType: "system",
        actorId: "scheduler",
        action: RECOVERY_RESUMED_ACTION,
        projectId: String(job.project_id),
        resourceType: "job",
        resourceId: jobId,
        result: "ok",
        after: {
          schema: "deepsonar.pty-recovery/v1",
          job_id: jobId,
          attempt_id: recoveryAttemptId,
          target_attempt_no: Number(boundary.attempt_no) + 1,
          deadline: new Date(boundary.execution_deadline_at).toISOString(),
        },
      });
    }
    await tx`SELECT pg_notify('deepsonar_jobs', ${mode})`;

    return {
      kind: "ok" as const,
      job: updated as Record<string, unknown>,
      from_status: status,
      abandoned_checkpoint: abandonRequestId !== null,
      snapshot_refreshed: mode === "rerun-current",
      previous_sandbox_id: nullableString(job.sandbox_id),
      provenance,
    };
  }).catch((error: unknown) => {
    if (!(error instanceof RecoveryTransitionError)) throw error;
    return { kind: "not_resumable" as const, status: error.status, provenance: error.provenance,
      reason: error.message, error_code: JOB_NOT_RESUMABLE };
  });
  if (result.kind === "ok" && result.previous_sandbox_id) {
    await runner.destroy({ sandboxId: result.previous_sandbox_id }).catch((error) => {
      console.error(`[job-rerun] 沙箱回收失败 ${result.previous_sandbox_id}:`, error);
    });
  }
  return result;
}
