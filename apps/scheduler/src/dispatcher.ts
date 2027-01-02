import { withProvisionTimeout } from "./dispatcher-provision-timeout.js"; import { prepareAttemptTrafficAudit } from "./domains/traffic-audit/provision-hook.js"; import { closeTrafficAuditAttempt, drainTrafficAuditAttemptBeforeDestroy } from "./domains/traffic-audit/capture-ingest.js";
import { adoptUnknownProvisionSandbox } from "./provision-adoption.js";
import { runPendingWorkerHealthChecks, startWorkerHealthCheckLoop } from "./domains/worker-nodes/health.js";
import { isRealType, readWorkerAdmission, type WorkerJob } from "./dispatch-worker-capacity.js";
import { lockContinuationBudget } from "./domains/job-control/continuation-budget.js";
import { CONTROL_INPUT_ERROR_CODES, ControlInputError } from "./control-input.js";
import { databaseConflictSummary, sanitizeTerminalMessage } from "./db-conflict-retry.js";
import { cleanupDispatcherSandbox } from "./dispatcher-human-wait.js";
import { destroyObservedRuntimeBeforeFail, finishObservedRuntimeCleanupInTx } from "./runtime-process-cleanup.js";
import { humanExecutionStartedAt } from "./domains/job-control/human-continuation-clock.js";
import { preflightHumanContinuation, assertContinuationExecutionOwner, hasHumanOrRepairBoundary, lockCurrentProvisioningAttempt, lockProvisioningAttemptOwner } from "./domains/job-control/human-continuation-dispatch.js";
import { assertPtyRecoveryExecutionAuthorized, UnauthorizedPtyRecoveryError } from "./domains/job-lifecycle/auto-recovery.js";
import { runPlatformStatusSummary } from "./domains/job-lifecycle/platform-status-summary.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./domains/job-lifecycle/replay-licence.js";
import { canStartNativeStatusSummary, consumeNativeStatusSummaryRecovery, type NativeSummaryResume } from "./domains/job-lifecycle/native-status-recovery.js";
import { executeNativeStatusSummary } from "./executor-native-status-summary.js";
import { ensureDispatchGatewayRequestBudget, ensureGatewayRequestBudget, GatewayRequestBudgetError, hasValidFrozenGatewayRequestBudget } from "./gateway-request-policy.js";
import { recordGatewaySnapshotNoStart } from "./gateway-snapshot-no-start.js";
import { frozenTaskContract, taskContractPreflight, TaskContractBlockedError } from "./task-contract-preflight.js";
import {requestKnowledgeAdvance} from "./dispatcher-knowledge-gate.js";
import { assertFrozenCliCapabilities } from "./domains/cli-capability/frozen.js";
import { materializeReportInput } from "./report-input.js";
import { warnSwallowedError } from "./safe-error-log.js";
import { allowedVerifyTriggerFindingIds } from "./domains/hub-orchestration/waiting-evidence-batch.js";
import { executeDeterministicFindingReportJob, isDeterministicFindingReportJob } from "./deterministic-finding-report.js";
import { executeDeterministicVerifyJob } from "./verify-deterministic.js";
import { assertCurrentRuntimeImageKey } from "@deepsonar/shared-types";
import { randomUUID } from "node:crypto";
import { attemptSnapshotIdentity } from "./domains/job-attempt/snapshot-identity.js";
import { config, managesHostDockerRuntime } from "./config.js";
import { advanceCanvasAfterTerminalJob, advancePlanTaskAfterTerminalJob, DISPATCH_CLAIM_ADVISORY_KEY, globalRules, rulesForProject, ingestEvent, lockCanvasForConvergence, projectJobQuotaFromConfig, recoverVerifyJobTerminal, rolesForProject } from "./core.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import { accumulateDispatchCounts, dispatchSkipReason, type DispatchCandidate, type ActiveDispatchRow } from "./dispatch-active-concurrency.js";
import { assertPiSnapshotLaunchSelection } from "./provider-settings.js";
import { sql } from "./db.js";
import { asJsonRecord } from "./json-record.js";
import {
  DockerCommandTimeoutError,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  computeSharedAssetsCasScopeHash,
  isSharedAssetsCasVolumeName,
  isWorkerPlaneNoCapacityError,
} from "@deepsonar/runtime-sandbox";
import { reserveInitialSharedAssetDeliveries, settleInitialSharedAssetDeliveries } from "./domains/shared-assets/index.js";
import { materializeReservedInitialAssets, planAttemptSharedAssetsPreparation, settleFailedInitialSharedAssetsPreparation } from "./shared-asset-request-control.js";
import { prepareWorkspaceSnapshotMountsForJob } from "./domains/workspace-snapshots/index.js";
import { executeReal, preparePlatformCapability, type PreparedPlatformCapability } from "./executor-real.js";
import { inc, observe } from "./metrics.js";
import { runner, sharedAssetsVolumeManager, workspaceSnapshotVolumeManager } from "./runtime.js";
import {
  acquireSharedAssetPreparation, cleanupSharedAssetsForJob, recordDockerVolumeAllocation, SharedAssetLifecycleConflictError,
  type SharedAssetPreparationLease,
} from "./shared-asset-lifecycle.js";
import { isOfficialRuntimeImageKey, RuntimeImageNotReadyError } from "./runtime-images.js";
import { noteCopyMarker as noteCopyMarkerForJob } from "./copy-progress-marker.js";
import { runWithCopyMarkers } from "./copy-progress-wiring.js";
import { createSqlJobLifecycleApplication, lockActiveExecution } from "./domains/job-lifecycle/index.js";
import {
  graphEligibilityReason,
  graphEligibilityReasonFromDb,
  loadGraphEligibilityBatch,
  type GraphEligibilityBatch,
  type GraphEligibilityState,
} from "./dispatcher-graph-eligibility.js";
import { createAttemptLeaseRenewals, renewCurrentAttemptLease } from "./attempt-lease.js";
import {
  DeviceNotAuthorizedError,
  DeviceNotAvailableError,
  acquireDeviceLeaseForJob,
  releaseDeviceLeasesForJobQuietly,
  type DeviceLeaseHandle,
} from "./domains/device/index.js";
import { activateProvisionedJobCapabilityTokens, revokeJobCapabilityTokens } from "./domains/platform-api/tokens.js";
import { revokeJobTokens } from "./gateway.js";
import { onGoalDispatcherJobTerminal } from "./domains/project-goal-autopilot/index.js";
import {
  beginEffect,
  createOrGetActiveAttempt,
  getActiveAttempt,
  interruptProvision,
  markEffectUnknown,
  registerProvisionCancellation,
  settleEffect,
  settleUnstartedAgentRunEffect,
  settleUnstartedProvisionEffect,
  updateAttemptResource,
} from "./domains/job-attempt/index.js";

export { lockCurrentProvisioningAttempt };

const DISPATCHER_EXCEPTION_FALLBACK = "exception";

function nonEmptyDispatcherFailureMessage(error: unknown, composed: string): string {
  const trimmed = composed.trim();
  if (trimmed) return trimmed;
  if (error instanceof Error) {
    const name = error.name.trim();
    if (name && name !== "Error") return name;
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "").trim();
    if (code) return code;
  }
  return DISPATCHER_EXCEPTION_FALLBACK;
}

export function classifyDispatcherFailure(error: unknown): { reason: string; message: string } {
  if (error instanceof ControlInputError && error.code === CONTROL_INPUT_ERROR_CODES.hubDecisionRevisionConflict) {
    return { reason: error.code, message: error.message };
  }
  if (error instanceof TaskContractBlockedError) return { reason: error.code, message: error.message };
  if (error instanceof RuntimeImageNotReadyError) return { reason: "runtime_image_not_ready", message: `runtime_image_not_ready: ${error.imageRef}` };
  if (error instanceof DeviceNotAuthorizedError) return { reason: "device_not_authorized", message: `device_not_authorized: ${error.message}` };
  if (error instanceof DeviceNotAvailableError) {
    return { reason: "device_not_available", message: `device_not_available: ${error.message}` };
  }
  const errorCode = error && typeof error === "object" && "code" in error ? error.code : null;
  // 先用完整上下文判断业务原因，再隐藏混入其中的数据库详情。
  const { message, pgInput } = dispatcherFailureDetails(error);
  if (errorCode === "PLATFORM_COMPLETION_BLOCKED") {
    return { reason: "platform_completion_blocked", message: pgInput ? "PLATFORM_COMPLETION_BLOCKED: 平台阻止了完成提交。" : message };
  }
  if (errorCode === "PLATFORM_HANDLER_FAILED" && !pgInput) {
    return { reason: "platform_handler_failed", message };
  }
  // #1032：凭据守卫是永久拒绝，不得进入自动重试。
  if (isCredentialInBusinessDataMessage(message)) return { reason: CREDENTIAL_IN_BUSINESS_DATA_REASON,
    message: formatCredentialInBusinessDataMessage(pgInput ? "请求含凭据，网关已拒绝。" : message) };
  if (isContextWindowExceededMessage(message)) {
    return { reason: CONTEXT_WINDOW_EXCEEDED_REASON, message: pgInput ? "模型上下文超出上限。" : message };
  }
  if (isPiStreamTruncationMessage(message)) {
    return { reason: PI_STREAM_TRUNCATED_REASON, message: pgInput ? "模型响应流提前中断。" : message };
  }
  if (pgInput) return { reason: EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON, message: EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE };
  // #1473：沙箱起不来不要一律落成 "exception"，否则按原因聚合算不出来。
  const sandboxFailure = classifySandboxStartFailure(message);
  if (sandboxFailure) return { reason: sandboxFailure, message };
  return { reason: "exception", message };
}

/** Strip NUL/control bytes before failure text hits Postgres (22P05) (#548). */
function scrubDispatcherText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ");
}

export function formatDispatcherFailureMessage(error: unknown): string {
  return classifyDispatcherFailure(error).message;
}

/** 保留嵌套错误用于分类。数据库错误只检查原始字段，避免把拼接的数字误认成错误码。 */
function dispatcherFailureDetails(error: unknown): { message: string; pgInput: boolean } {
  const message = scrubDispatcherText(error instanceof Error ? error.message : String(error));
  if (!error || typeof error !== "object") return { message: nonEmptyDispatcherFailureMessage(error, message), pgInput: isPgInputErrorMessage(error) };
  const value = error as Record<string, unknown>;
  const objects: Record<string, unknown>[] = [value];
  for (const key of ["error", "response", "responseBody", "rawResponse", "data", "body", "details", "cause"]) {
    const nested = value[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) objects.push(nested as Record<string, unknown>);
  }
  const details = objects.flatMap((item) => [
    item.code,
    item.statusCode,
    item.status,
    item.message,
    item.detail,
  ]).filter((item) => item !== undefined && item !== null && String(item).trim() !== "").map((item) => scrubDispatcherText(String(item)));
  const unique = [...new Set(details)].filter((item) => !message.includes(item));
  // 原始 400 JSON 必须完整匹配；拼接嵌套错误会破坏凭据拒绝的结尾。
  const composed = unique.length > 0 && !isCredentialInBusinessDataMessage(message)
    ? (message.trim() ? `${message} (${unique.join("; ")})` : unique.join("; "))
    : message;
  return { message: nonEmptyDispatcherFailureMessage(error, composed), pgInput: objects.some(isPgInputErrorMessage) };
}

/** Bounded backoff (1–2s) before retrying a cleaned-up shared-asset docker cp timeout. */
export const DOCKER_COMMAND_TIMEOUT_RETRY_BACKOFF_MS = 1_500;

/**
 * Bare DockerCommandTimeoutError from volume preparation guarantees helper/volume/staging
 * cleanup already succeeded; AggregateError (cleanup also failed) must fail closed.
 */
export function isDockerCommandTimeoutError(error: unknown): boolean {
  return error instanceof DockerCommandTimeoutError;
}

function containsDockerCommandTimeoutError(error: unknown): boolean {
  if (error instanceof DockerCommandTimeoutError) return true;
  if (error instanceof AggregateError) {
    return error.errors.some((item) => item instanceof DockerCommandTimeoutError);
  }
  return false;
}

/** Attach host-disk warning watermark context when a docker cp timeout occurs under warning pressure. */
export function appendHostDiskWarningToCopyTimeout(
  message: string,
  error: unknown,
  disk: HostDiskPressureStatus,
): string {
  if (!containsDockerCommandTimeoutError(error) || disk.level !== "warning") return message;
  if (message.includes("host-disk warning:")) return message;
  const used = disk.usedPercent !== null ? `${disk.usedPercent.toFixed(1)}%` : "unknown";
  return `${message} (host-disk warning: ${used} >= ${disk.warningPercent}%, path=${disk.path})`;
}

/** Transient OpenSandbox provision failures (startup, hostfwd/proxy upload) eligible for one automatic retry. */
export function isRetryableProvisionFailure(error: unknown): boolean {
  if (error instanceof RuntimeImageNotReadyError) return false;
  // 设备未授权不可重试；设备/ broker 暂不可用可以再试一次（设备租约已在失败路径释放）。
  if (error instanceof DeviceNotAuthorizedError) return false;
  if (error instanceof DeviceNotAvailableError) return true;
  if (isDockerCommandTimeoutError(error)) return true;
  const text = formatDispatcherFailureMessage(error);
  return isOpenSandboxTransientProvisionFailure(text);
}

/** Pi Anthropic transport truncation after provision; schema/auth stay fail closed. */
export function isRetryablePiStreamTruncation(error: unknown): boolean {
  return classifyDispatcherFailure(error).reason === PI_STREAM_TRUNCATED_REASON;
}

/** Provider context window exceeded after provision; one-shot compact+requeue. */
export function isRetryableContextWindowExceeded(error: unknown): boolean {
  return classifyDispatcherFailure(error).reason === CONTEXT_WINDOW_EXCEEDED_REASON;
}
import { finalizeReportJob } from "./report.js";
import { buildEvidenceSnapshot, canvasFindingsConverged, collectEvidenceSnapshot } from "./verify.js";
import { fakeFindingPayload, fakeVerificationFact, fakeVerifyDone } from "./fake-agent-evidence.js";
import { jobSkillCatalogStaleNotice, type FrozenJobSkillCatalog } from "./job-skill-catalog.js";
import {
  assertChromeRuntimeEgressAllowed,
  requireFrozenSnapshotAllowEgress,
} from "./domains/role-runtime-snapshot/index.js";
import { bindScheduleWake, unbindScheduleWake, listenForJobSchedules, noteClaimContentionWake, noteCredentialCapacityWake, noteCreateCircuitCooldownWake, noteWorkerCapacityWake } from "./schedule-wake.js";
import { canvasScheduleBlocksDispatch } from "./task-schedule.js";
import { canvasExecutionIsPaused } from "./task-execution-control.js";
import { readPlatformClaimsControl } from "./domains/platform-claims/store.js";
import { hostDiskAllowsDispatch, hostDiskPressureStatus, refreshHostDiskPressure, type HostDiskPressureStatus } from "./host-disk.js";
import { openSandboxAllowsDispatch, recordOpenSandboxClaimGate, refreshOpenSandboxServerStatus, resetOpenSandboxClaimGate } from "./opensandbox-health.js";
import {
  OPENSANDBOX_CREATE_CIRCUIT_OPEN,
  openSandboxCreateCircuitAllowsClaim,
  openSandboxCreateCircuitRetryDelayMs,
  openSandboxCreateCircuitStatus,
  recordOpenSandboxProvisionError, isOpenSandboxTransientProvisionFailure,
  recordOpenSandboxProvisionSuccess,
  createCircuitProbeFor, createCircuitClaimSlots, shouldLogCreateCircuitPause, type CreateCircuitProbe,
  assertOpenSandboxCreateAdmission, OpenSandboxCreateAdmissionExpiredError,
} from "./opensandbox-create-circuit.js";
import {
  OPENSANDBOX_UPLOAD_CIRCUIT_OPEN,
  claimOpenSandboxUploadTrial,
  isOpenSandboxUploadTrial,
  releaseOpenSandboxUploadTrial,
  openSandboxUploadCircuitAllowsDispatch,
  openSandboxUploadCircuitStatus,
  probeOpenSandboxUploadBeforeDispatch,
  recordOpenSandboxJobOutcome,
  sealOpenSandboxUploadWave,
  createOpenSandboxUploadCircuitError,
} from "./opensandbox-upload-circuit.js";
import { countConsumedProvisionRetries, planAutomaticProvisionRetry } from "./provision-retry-budget.js";
import {
  PI_STREAM_TRUNCATED_REASON,
  countConsumedPiStreamTruncationRetries,
  isPiStreamTruncationMessage,
  planAutomaticPiStreamTruncationRetry,
} from "./pi-stream-truncation.js";
import {
  CONTEXT_WINDOW_COMPACT_RETRY_PAYLOAD_KEY,
  CONTEXT_WINDOW_EXCEEDED_REASON,
  buildContextWindowCompactRetryMarker,
  countConsumedContextWindowRetries,
  formatContextWindowExceededMessage,
  isContextWindowExceededMessage,
  planAutomaticContextWindowRetry,
} from "./context-window-exceeded.js";
import { CREDENTIAL_IN_BUSINESS_DATA_REASON, formatCredentialInBusinessDataMessage, isCredentialInBusinessDataMessage } from "./credential-refusal.js";
import { EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE, EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON, isPgInputErrorMessage } from "./pg-input-error.js";
import { classifySandboxStartFailure } from "./sandbox-start-failure.js";
import { recordSystemAudit } from "./audit.js";
import { recordProvisionFailureEvidence } from "./provision-failure-evidence.js";

/**
 * Dispatcher（§4.2 调度循环的 DB 侧）：
 * 从 pending 领取 job（遵守全局/每项目并发上限）→ claimed → provisioning → running
 * fake 模式走通状态机 + 事件 + 画布 + lease，不启动真实 Agent。
 */

const leaseRenewals = createAttemptLeaseRenewals({
  intervalMs: Math.max(5, config.timeouts.leaseTtlSec / 3) * 1000,
  isAlive: (owner) => runner.isAlive({ sandboxId: owner.sandboxId }),
  renew: (owner, isCurrent) => renewCurrentAttemptLease(sql, owner, config.timeouts.leaseTtlSec, isCurrent),
  onError: (error, owner) => console.error(
    `[dispatcher] Attempt lease renewal failed ${owner.jobId}/${owner.attemptId}:`,
    databaseConflictSummary(error) ?? (error instanceof Error ? error.message : String(error)),
  ),
});

/** Kept as a dispatcher export for existing diagnostics/tests. */
export { CHROME_RUNTIME_IMAGE_KEYS } from "./domains/role-runtime-snapshot/index.js";

/** 在执行的 job（优雅退出 drain 用，§12.2） */
const inFlight = new Set<Promise<void>>();


export {
  loadGraphEligibilityBatch,
  graphEligibilityReason,
  type GraphEligibilityBatch,
  type GraphEligibilityState,
};

export type { DispatchCandidate, DispatchCounts } from "./dispatch-active-concurrency.js";
export { dispatchModelKey, dispatchSkipReason } from "./dispatch-active-concurrency.js";

/** Number of additional active jobs the effective global cap permits. */
export function dispatchSlots(maxGlobalJobs: number | null, totalActive: number): number {
  return maxGlobalJobs === null ? Infinity : Math.max(0, maxGlobalJobs - totalActive);
}

/** 允许进入 claimed/provisioning 阶段的额外 Job 数量。 */
export function provisionSlots(maxConcurrentProvisioning: number | null, activeProvisioning: number): number {
  return maxConcurrentProvisioning === null ? Infinity : Math.max(0, maxConcurrentProvisioning - activeProvisioning);
}

/**
 * Select eligible candidates across one or more pending pages. The caller
 * supplies keyset pages; this helper intentionally keeps scanning later pages
 * when an earlier page is entirely ineligible (the former LIMIT 500 head
 * starvation bug).
 */
export function scanDispatchPages<T>(
  pages: Iterable<readonly T[]>,
  slots: number,
  isEligible: (candidate: T) => boolean,
): T[] {
  if (slots <= 0) return [];
  const selected: T[] = [];
  for (const page of pages) {
    for (const candidate of page) {
      if (selected.length >= slots) return selected;
      if (isEligible(candidate)) selected.push(candidate);
    }
  }
  return selected;
}

export function projectJobLimitForCandidate(
  job: Pick<DispatchCandidate, "project_config_json">,
  globalMaxJobsPerProject: number | null,
): number | null {
  if (!Object.prototype.hasOwnProperty.call(job, "project_config_json")) {
    throw new Error("DISPATCH_PROJECT_CONFIG_MISSING");
  }
  return projectJobQuotaFromConfig(job.project_config_json, globalMaxJobsPerProject).limit;
}

/** 等所有在执行的 job 收尾（超时强制返回；超时未完成的由下次启动 reconcile 接管为 orphan） */
export async function drainInFlight(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (inFlight.size > 0 && Date.now() < deadline) {
    await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, 500))]);
  }
  if (inFlight.size > 0) {
    console.warn(`[dispatcher] drain 超时，仍有 ${inFlight.size} 个 job 在执行（重启后由 reconcile 判 orphan）`);
  }
  leaseRenewals.stopAll();
}

let platformClaimsPauseLogged: string | null = null;

/** Log the platform claim pause once per reason instead of on every dispatch wake-up. */
function logPlatformClaimsPaused(reason: string | null): void {
  const key = reason ?? "unknown";
  if (platformClaimsPauseLogged === key) return;
  platformClaimsPauseLogged = key;
  if (key === "global_settings_missing") {
    console.error("[dispatcher] PLATFORM_CLAIMS_STATE_MISSING: global_settings row missing; new claims paused (fail closed)");
  } else {
    console.warn(`[dispatcher] PLATFORM_CLAIMS_PAUSED reason=${key}: new claims paused until an admin resumes`);
  }
}

/**
 * 在调度器 advisory lock 下抢占 pending Job，但不执行 provision 或 Agent。
 * 集成测试通过这个窄入口独立验证数据库侧配额决策。
 */
import { nextFairProject, finishFairProjectVisit, advanceFairProjectScan, FAIR_PROJECT_VISITS_PER_TICK, FAIR_PENDING_PAGE_SIZE } from "./dispatch-fairness.js";
import { logClaimSkip, logClaimStarved } from "./dispatch-claim-diagnostics.js";
type ClaimedJob = { id: string; attemptId: string };

function scheduleCreateCircuitCooldownWake(): void {
  const retryDelayMs = openSandboxCreateCircuitRetryDelayMs();
  if (retryDelayMs != null) noteCreateCircuitCooldownWake(retryDelayMs);
}

export async function claimPendingJobs(): Promise<(ClaimedJob & { probe: CreateCircuitProbe | null })[]> {
  const generation = dispatcherGeneration;
  let createProbe: CreateCircuitProbe | null = null; // claim-time half-open probe identity
  let uploadTrialAttemptId: string | undefined;
  if (managesHostDockerRuntime()) {
    const disk = await refreshHostDiskPressure();
    if (!hostDiskAllowsDispatch(disk)) {
      if (disk.level === "error") {
        console.error(
          `[dispatcher] HOST_DISK_PRESSURE ${disk.usedPercent?.toFixed(2)}% >= ${disk.errorPercent}%: new claims paused`,
        );
      } else {
        console.error(`[dispatcher] host disk status unknown at ${disk.path}: new claims paused`);
      }
      return [];
    }
  }
  if (config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox") {
    const server = await refreshOpenSandboxServerStatus();
    // 停机前发出的探测不能在新一轮启动后重新挂定时器或放行领取。
    if (generation !== dispatcherGeneration) return [];
    if (!openSandboxAllowsDispatch(server)) {
      recordOpenSandboxClaimGate(server.error ?? server.level, server.checkedAt);
      return [];
    }
    recordOpenSandboxClaimGate(null, server.checkedAt);
    const upload = await probeOpenSandboxUploadBeforeDispatch();
    if (!upload.ok) {
      const { state, lastTripReason } = openSandboxUploadCircuitStatus();
      console.error(`[dispatcher] ${OPENSANDBOX_UPLOAD_CIRCUIT_OPEN} state=${state} reason=${lastTripReason ?? upload.error}: new claims paused`);
      return [];
    }
    const createCircuit = openSandboxCreateCircuitStatus();
    const createAdmission = openSandboxCreateCircuitAllowsClaim(createCircuit);
    if (!createAdmission.allowed) {
      scheduleCreateCircuitCooldownWake();
      // #1046：原因是固定失败码，该行在熔断处限流，暂停认领的路径不会每轮都打日志。
      if (shouldLogCreateCircuitPause()) {
        console.error(
          `[dispatcher] ${OPENSANDBOX_CREATE_CIRCUIT_OPEN} state=${createCircuit.state} reason=${createCircuit.lastTripReason ?? "unknown"}: new claims paused`,
        );
      }
      return [];
    }
    createProbe = createCircuitProbeFor(createAdmission); // bound here, not sampled at outcome time
  }
  type ClaimPage = { claimed: ClaimedJob[]; more: boolean };
  const skippedProjects: string[] = [];
  const claimedJobs: (ClaimedJob & { probe: CreateCircuitProbe | null })[] = [];

  // Each bounded page commits before discovering another Canvas; only actual claims consume quota.
  const claimPage = (): Promise<ClaimPage> => sql.begin(async (tx): Promise<ClaimPage> => {
    const stop: ClaimPage = { claimed: [], more: false };
    await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
    // #740 平台级认领暂停：与暂停 API 取同一把 advisory 锁，任何副本都先看到已提交的暂停；缺行则 fail closed。
    // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
    const platformClaims = await readPlatformClaimsControl(tx as unknown as typeof sql);
    if (platformClaims.paused) {
      logPlatformClaimsPaused(platformClaims.missing ? "global_settings_missing" : platformClaims.reason);
      return stop;
    }
    platformClaimsPauseLogged = null;
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const lifecycle = createSqlJobLifecycleApplication(tx as unknown as typeof sql);
    // global_settings is the scheduler-wide hard cap; per-project maxConcurrentJobs may only tighten it.
    // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
    const rules = await globalRules(tx as unknown as typeof sql);
    const active = await tx`
      SELECT status, project_id,
             agent_snapshot_json->>'agent_cli' AS agent_cli,
             agent_snapshot_json->>'credential_id' AS credential_id,
             agent_snapshot_json->>'credential_provider' AS credential_provider,
             agent_snapshot_json->>'model' AS model,
             agent_snapshot_json->>'upstream_model' AS upstream_model,
             COUNT(*)::int AS count
      FROM jobs WHERE status IN ('claimed','provisioning','running')
      GROUP BY status, project_id,
               agent_snapshot_json->>'agent_cli',
               agent_snapshot_json->>'credential_id',
               agent_snapshot_json->>'credential_provider',
               agent_snapshot_json->>'model',
               agent_snapshot_json->>'upstream_model'`;
    const totalActive = active.reduce((n, row) => n + Number(row.count), 0);
    const activeProvisioning = active.reduce(
      (n, row) => n + (["claimed", "provisioning"].includes(String(row.status)) ? Number(row.count) : 0),
      0,
    );
    let workers: Awaited<ReturnType<typeof readWorkerAdmission>> | undefined;
    if (config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox") {
      if (!openSandboxUploadCircuitAllowsDispatch({ activeProvisioning })) return stop;
      const admission = openSandboxCreateCircuitAllowsClaim();
      if (!admission.allowed) {
        scheduleCreateCircuitCooldownWake();
        return stop;
      }
      createProbe = createCircuitProbeFor(admission);
      if (!config.runtime.openSandbox.kubernetes) {
        workers = await readWorkerAdmission(tx);
      }
    }
    const workerSlots = workers?.countAvailableWorkerPlaneSlots("isolated") ?? Number.POSITIVE_INFINITY;
    const slots = Math.min(
      dispatchSlots(rules.maxGlobalJobs, totalActive),
      provisionSlots(rules.maxConcurrentProvisioning, activeProvisioning),
      createCircuitClaimSlots(createProbe, activeProvisioning),
      workerSlots,
    );
    if (slots <= 0) {
      if (workerSlots <= 0) noteWorkerCapacityWake();
      const holders = await tx<{ id: string; status: string; claimed_at: string | null; project_id: string; type: string }[]>`SELECT id, status, claimed_at::text AS claimed_at, project_id::text, type FROM jobs WHERE status IN ('claimed','provisioning') ORDER BY claimed_at NULLS FIRST, id LIMIT 5`;
      logClaimStarved({ totalActive, activeProvisioning, maxGlobalJobs: rules.maxGlobalJobs, maxConcurrentProvisioning: rules.maxConcurrentProvisioning, workerAvailableSlots: Number.isFinite(workerSlots) ? workerSlots : null, holders: holders.map((row) => `${String(row.claimed_at ?? "-").slice(0, 10)}:${row.status}:${String(row.id).slice(0, 8)}@${String(row.project_id).slice(0, 8)}:${row.type}`) });
      return stop;
    }

    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const project = await nextFairProject(tx as unknown as typeof sql, skippedProjects);
    if (!project) return stop;
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const counts = accumulateDispatchCounts(active as unknown as ActiveDispatchRow[]);
    type PendingCandidate = DispatchCandidate & WorkerJob & {
      id: string; priority: number; created_at_key: string;
      canvas_project_id: string | null; canvas_status: string | null;
    };
    const claimed: ClaimedJob[] = [];
    const projection = tx`
      SELECT j.id, j.project_id, j.canvas_id, j.finding_id, j.type, j.payload_json,
             j.priority, j.created_at::text AS created_at_key, j.agent_snapshot_json,
             j.agent_snapshot_json->>'agent_cli' AS agent_cli,
             j.agent_snapshot_json->>'credential_id' AS credential_id,
             j.agent_snapshot_json->>'credential_provider' AS credential_provider,
             j.agent_snapshot_json->>'model' AS model,
             j.agent_snapshot_json->>'upstream_model' AS upstream_model,
             p.config_json AS project_config_json, c.public_metadata_json AS credential_metadata,
             cv.target_json AS canvas_target_json, cv.project_id AS canvas_project_id, cv.status AS canvas_status
      FROM jobs j
      JOIN projects p ON p.id = j.project_id
      LEFT JOIN credentials c ON c.id = NULLIF(j.agent_snapshot_json->>'credential_id', '')::uuid
      LEFT JOIN canvases cv ON cv.id = j.canvas_id`;
    const eligible = async (job: PendingCandidate, graphBatch: GraphEligibilityBatch): Promise<boolean> => {
      const skip = (reason: string): false => { logClaimSkip(String(job.id), reason); return false; };
      if (job.canvas_id && job.canvas_status !== "active") return skip("canvas_inactive");
      if (job.canvas_id && (job.canvas_project_id !== job.project_id || canvasExecutionIsPaused(job.canvas_target_json))) return skip("canvas_paused");
      if (canvasScheduleBlocksDispatch(job.canvas_target_json)) return skip("canvas_schedule");
      // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
      if (await graphEligibilityReasonFromDb(tx as unknown as typeof sql, job, graphBatch)) return skip("graph_ineligible");
      const dispatchSkip = dispatchSkipReason(job, counts, rules, projectJobLimitForCandidate(job, rules.maxJobsPerProject));
      if (["provider", "credential", "model"].includes(dispatchSkip ?? "")
        && (job.agent_snapshot_json as AgentRuntimeSnapshot | undefined)?.credential_selection) noteCredentialCapacityWake();
      if (dispatchSkip) return skip(dispatchSkip);
      if (workers && workers.countAvailableWorkerPlaneSlots(await workers.placementFor(job)) === 0) {
        noteWorkerCapacityWake();
        return skip("worker_capacity");
      }
      return true;
    };
    // 只冻结本页的身份提示；资格判定在排好序的画布/项目锁与 Job SKIP LOCKED 复读之后以权威结果为准。
    const selected: PendingCandidate[] = await tx<PendingCandidate[]>`${projection}
      WHERE j.status = 'pending' AND j.project_id = ${project.id}::uuid
      ${project.scan_job_id ? tx`AND (
        j.priority < ${project.scan_priority}
        OR (j.priority = ${project.scan_priority} AND j.created_at > ${sql.typed(project.scan_created_at!, 25)}::timestamptz)
        OR (j.priority = ${project.scan_priority} AND j.created_at = ${sql.typed(project.scan_created_at!, 25)}::timestamptz AND j.id > ${project.scan_job_id}::uuid)
      )` : tx``}
      ORDER BY j.priority DESC, j.created_at ASC, j.id ASC
      LIMIT ${FAIR_PENDING_PAGE_SIZE}`;
    const last = selected.at(-1);
    // 在任何 Job/Attempt 之前先锁所有候选 Canvas；本事务提交并释放锁之前不从后页补充。
    const canvasIds = [...new Set(selected.map((job) => job.canvas_id).filter(Boolean))] as string[];
    const lockedCanvases = await tx<{ id: string }[]>`
      SELECT id FROM canvases WHERE id = ANY(${canvasIds}::text[])
      ORDER BY id FOR SHARE SKIP LOCKED`;
    // #1314: FOR NO KEY UPDATE 仅更新非键列 dispatch_*，保持项目设置互斥且与外键 FOR KEY SHARE 兼容。
    const lockedProjects = await tx`SELECT id FROM projects WHERE id = ${project.id}::uuid AND status = 'active'
      FOR NO KEY UPDATE SKIP LOCKED`;
    if (lockedProjects.length === 0) {
      skippedProjects.push(project.id);
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      await advanceFairProjectScan(tx as unknown as typeof sql, project);
      noteClaimContentionWake();
      return { claimed: [], more: true };
    }
    // Budget roots precede every child Job. SKIP LOCKED retains the claim pump's contention behavior.
    const budgetRoots = await tx<{ id: string }[]>`SELECT root.id FROM jobs root
      WHERE root.id IN (SELECT COALESCE(budget_owner_job_id,id) FROM jobs
        WHERE id=ANY(${selected.map(job => job.id)}::uuid[])) ORDER BY root.id FOR UPDATE SKIP LOCKED`;
    const pending = await tx<PendingCandidate[]>`${projection}
      WHERE j.status = 'pending' AND j.id = ANY(${selected.map((job) => job.id)}::uuid[])
        AND COALESCE(j.budget_owner_job_id,j.id)=ANY(${budgetRoots.map(row => row.id)}::uuid[])
        AND COALESCE((SELECT budget_execution_job_id FROM jobs WHERE id=COALESCE(j.budget_owner_job_id,j.id)),j.id)=j.id
        AND (j.canvas_id IS NULL OR j.canvas_id = ANY(${lockedCanvases.map((canvas) => canvas.id)}::text[]))
        AND EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${tx.json(selected.map((job) => ({
            id: job.id, project_id: String(job.project_id), canvas_id: job.canvas_id ?? null,
          })) as never)}) AS hint(id uuid, project_id uuid, canvas_id text)
          WHERE hint.id = j.id AND hint.project_id = j.project_id AND hint.canvas_id IS NOT DISTINCT FROM j.canvas_id
        )
      ORDER BY j.priority DESC, j.created_at ASC, j.id ASC
      FOR UPDATE OF j SKIP LOCKED`;
    if (pending.length < selected.length) noteClaimContentionWake();
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const graphBatch = await loadGraphEligibilityBatch(tx as unknown as typeof sql, pending);
    for (const job of pending) {
      // Re-check scope, pause/schedule, graph and quotas from locked rows before CAS.
      if (claimed.length >= 1) break;
      if (!(await eligible(job, graphBatch))) continue;
      const row = await lifecycle.claimPendingJob(job.id);
      if (!row) continue;
      const attempt = await createOrGetActiveAttempt(
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        tx as unknown as typeof sql, job.id, attemptSnapshotIdentity(job.agent_snapshot_json), { "deepsonar.job": job.id },
      );
      // Reports advertise generating only after the same transaction's Job CAS.
      if (String(job.type ?? "") === "report") {
        await tx`UPDATE finding_reports SET status = 'generating', updated_at = now()
          WHERE report_job_id = ${row.id as string} AND status = 'pending'`;
      }
      const attemptId = String(attempt.id);
      if (claimOpenSandboxUploadTrial(attemptId)) uploadTrialAttemptId = attemptId;
      claimed.push({ id: row.id as string, attemptId });
      accumulateDispatchCounts([{ ...job, count: 1 }], counts);
    }
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    await finishFairProjectVisit(tx as unknown as typeof sql, project, last,
      selected.length === FAIR_PENDING_PAGE_SIZE, claimed.length > 0);
    if (claimed.length === 0) {
      skippedProjects.push(project.id);
      // An exhausted persisted cursor still owes the previously skipped prefix a visit.
      if (selected.length === FAIR_PENDING_PAGE_SIZE || project.scan_job_id) noteClaimContentionWake();
    }
    return { claimed, more: true };
  });
  for (let visits = 0; visits < FAIR_PROJECT_VISITS_PER_TICK; visits += 1) {
    let page: ClaimPage;
    try {
      page = await claimPage();
    } catch (error) {
      if (uploadTrialAttemptId) releaseOpenSandboxUploadTrial(uploadTrialAttemptId);
      if (claimedJobs.length === 0) throw error;
      // Earlier pages are already committed and must reach dispatchOnce.
      console.error("[dispatcher] 后续分页领取失败，返回此前已提交的 Job:", error);
      break;
    }
    claimedJobs.push(...page.claimed.map((job) => ({ ...job, probe: createProbe })));
    if (uploadTrialAttemptId || !page.more) break;
    if (visits === FAIR_PROJECT_VISITS_PER_TICK - 1) noteClaimContentionWake();
  }
  return claimedJobs;
}

export async function dispatchOnce(): Promise<number> {
  const generation = dispatcherGeneration;
  const stopped = () => dispatcherStopped || dispatcherGeneration !== generation;
  // #1339：只对待检查/已暂停的 worker 做独立健康检查；检查失败才暂停派发，已在跑的 Job 不动。
  void runPendingWorkerHealthChecks().catch((error) => console.error("[dispatcher] worker health check failed:", error));
  const claimedJobs = await claimPendingJobs();
  for (const job of claimedJobs) {
    const p = runJob(job.id, job.attemptId, job.probe).catch((e) => console.error(`[dispatcher] job ${job.id} 异常:`, e));
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  }
  // #1287：知识推进不阻塞领取循环——慢查询挂在后台单飞，下一次 kick 仍能先领取普通任务。
  if (!stopped()) {
    void requestKnowledgeAdvance(stopped,
      async () => (await import("./project-knowledge-scheduler.js")).projectKnowledgeScheduler);
  }
  return claimedJobs.length;
}

export async function retryProvisioningJob(
  jobId: string,
  attempt: Record<string, unknown>,
  errorMessage: string,
  reason: "provision_retry" | "provision_admission_deferred" = "provision_retry",
): Promise<boolean> {
  const retried = await sql.begin(async (txRaw) => {
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const tx = txRaw as unknown as typeof sql;
    const [locator] = await tx<{ canvas_id: string | null }[]>`
      SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
    await lockCanvasForConvergence(tx, locator?.canvas_id ?? null);
    try { await lockContinuationBudget(tx, jobId); } catch { return false; }
    const [owner] = await tx`
      SELECT j.canvas_id, j.agent_snapshot_json, (SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) AS latest_attempt_id
      FROM jobs j WHERE j.id = ${jobId} FOR UPDATE OF j`;
    const current = await getActiveAttempt(tx, jobId, true);
    if (!owner || owner.canvas_id !== (locator?.canvas_id ?? null) || owner.latest_attempt_id !== attempt.id
      || !current || typeof current.id !== "string" || current.id !== attempt.id || current.cancel_requested !== false) return false;
    // Error text/missing handle cannot authorize replay; only certified never_started may.
    // #1309 评审：host 实查只说明此刻查不到，不能证明上次创建不会迟到完成，不得授权重跑。
    const [blocked] = await tx`SELECT id FROM job_attempt_effects WHERE attempt_id = ${current.id}
      AND NOT (effect_kind = 'provision' AND status = 'settled'
         AND COALESCE(settlement_json @> '{"result":"never_started","external_effect":false}'::jsonb, false)) LIMIT 1`;
    if (blocked) {
      console.warn(`[dispatcher] provision_retry_denied reason=state_not_admissible job=${jobId}`);
      return false;
    }
    // A repair-bearing Job needs explicit safe generation admission; auto retries must not strand it.
    await tx`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
    if (await hasHumanOrRepairBoundary(tx, jobId)) return false;
    const previous = await tx<{ status: string; outcome_json: unknown; state_json: unknown }[]>`
      SELECT status, outcome_json, state_json
      FROM job_attempts
      WHERE job_id = ${jobId} AND status <> 'active'`;
    const plan = planAutomaticProvisionRetry(countConsumedProvisionRetries(previous));
    if (reason === "provision_retry" && !plan.retry) return false;
    if (hasValidFrozenGatewayRequestBudget(owner.agent_snapshot_json)) {
      try { await ensureGatewayRequestBudget(tx, jobId, owner.agent_snapshot_json); }
      catch (error) { if (error instanceof GatewayRequestBudgetError) return false; throw error; }
    }
    const txLifecycle = createSqlJobLifecycleApplication(tx);
    return txLifecycle.retryProvisioning(
      jobId,
      errorMessage,
      (attempt.snapshot_identity_json ?? {}) as Record<string, string>,
      (attempt.resource_labels_json ?? {}) as Record<string, string>,
      reason,
    );
  });
  if (retried && reason !== "provision_admission_deferred") await sql`SELECT pg_notify('deepsonar_jobs', 'provision_retry')`;
  return Boolean(retried);
}

async function retryTruncatedExecutionJob(
  jobId: string,
  attempt: Record<string, unknown>,
  errorMessage: string,
): Promise<boolean> {
  const retried = await sql.begin(async (txRaw) => {
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const tx = txRaw as unknown as typeof sql;
    const [locator] = await tx<{ canvas_id: string | null }[]>`
      SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
    await lockCanvasForConvergence(tx, locator?.canvas_id ?? null);
    // A repair-bearing Job needs explicit safe generation admission; ordinary
    // automatic retries must not strand it on an unauthorized successor Attempt.
    await tx`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
    if (await hasHumanOrRepairBoundary(tx, jobId)) return false;
    const previous = await tx<{ status: string; outcome_json: unknown; state_json: unknown }[]>`
      SELECT status, outcome_json, state_json
      FROM job_attempts
      WHERE job_id = ${jobId} AND status <> 'active'`;
    const plan = planAutomaticPiStreamTruncationRetry(countConsumedPiStreamTruncationRetries(previous));
    if (!plan.retry) return false;
    const txLifecycle = createSqlJobLifecycleApplication(tx);
    return txLifecycle.retryTruncatedExecution(
      jobId,
      errorMessage,
      (attempt.snapshot_identity_json ?? {}) as Record<string, string>,
      (attempt.resource_labels_json ?? {}) as Record<string, string>,
    );
  });
  if (retried) await sql`SELECT pg_notify('deepsonar_jobs', 'pi_stream_truncation_retry')`;
  return Boolean(retried);
}

async function retryContextWindowExceededJob(
  jobId: string,
  attempt: Record<string, unknown>,
  errorMessage: string,
): Promise<boolean> {
  const retried = await sql.begin(async (txRaw) => {
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const tx = txRaw as unknown as typeof sql;
    const [locator] = await tx<{ canvas_id: string | null }[]>`
      SELECT canvas_id FROM jobs WHERE id = ${jobId}`;
    await lockCanvasForConvergence(tx, locator?.canvas_id ?? null);
    // A repair-bearing Job needs explicit safe generation admission; ordinary
    // automatic retries must not strand it on an unauthorized successor Attempt.
    await tx`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
    if (await hasHumanOrRepairBoundary(tx, jobId)) return false;
    const previous = await tx<{ status: string; outcome_json: unknown; state_json: unknown }[]>`
      SELECT status, outcome_json, state_json
      FROM job_attempts
      WHERE job_id = ${jobId} AND status <> 'active'`;
    const plan = planAutomaticContextWindowRetry(countConsumedContextWindowRetries(previous));
    if (!plan.retry) return false;
    const marker = buildContextWindowCompactRetryMarker(errorMessage);
    await tx`
      UPDATE jobs
      SET payload_json = COALESCE(payload_json, '{}'::jsonb) || ${tx.json({
        [CONTEXT_WINDOW_COMPACT_RETRY_PAYLOAD_KEY]: marker,
      } as never)}
      WHERE id = ${jobId}`;
    const txLifecycle = createSqlJobLifecycleApplication(tx);
    return txLifecycle.retryContextWindowExceeded(
      jobId,
      errorMessage,
      (attempt.snapshot_identity_json ?? {}) as Record<string, string>,
      (attempt.resource_labels_json ?? {}) as Record<string, string>,
    );
  });
  if (retried) await sql`SELECT pg_notify('deepsonar_jobs', 'context_window_exceeded_retry')`;
  return Boolean(retried);
}

/** 只有运行时决定分配独占卷后，才为该作业和代次签发回执。 */
export function jobVolumeAllocation(jobId: string, attemptId: string, generation: string) {
  let receipt: string | undefined;
  return {
    jobId, attemptId, generation,
    get allocationReceipt() { return receipt; },
    async allocateVolume() {
      receipt = await recordDockerVolumeAllocation(jobId, attemptId, generation);
      return receipt;
    },
  };
}

async function runJob(jobId: string, attemptId: string, createProbe: CreateCircuitProbe | null = null) {
  let stopLease: (() => void) | null = null;
  let handle: { sandboxId: string } | null = null;
  let sharedAssetsVolumeName: string | null = null;
  let sharedAssetsGeneration: string | undefined;
  let allocation: ReturnType<typeof jobVolumeAllocation> | undefined;
  let casScopeKey: string | undefined;
  let sharedAssetsPreparation: SharedAssetPreparationLease | null = null;
  let provisionEffectId: string | null = null;
  let provisionAttempted = false;
  let lateProvisionExternalUncertain = false;
  let agentRunEffectId: string | null = null;
  let agentRunExternalStarted = false;
  let gatewaySnapshotPreflightRejected = false;
  let activeAttempt: Record<string, unknown> | null = null;
  let nativeStatus: { resume?: NativeSummaryResume } | undefined;
  let platformCapability: PreparedPlatformCapability | null = null;
  /** 设备租约（#495）：申请到之后必须在 finally 释放，Reaper 兜底过期。 */
  let deviceLease: DeviceLeaseHandle | null = null;
  let sandboxCleanupHandled = false;
  try {
    const [job] = await sql`SELECT * FROM jobs WHERE id = ${jobId}`;
    if (!job) return;
    activeAttempt = await getActiveAttempt(sql, jobId);
    if (activeAttempt?.id !== attemptId || activeAttempt.cancel_requested) return;
    if (job.type === NATIVE_PLATFORM_STATUS_SUMMARY) {
      nativeStatus = {};
      if (config.runtime.agentMode !== "real") throw new UnauthorizedPtyRecoveryError();
      if (activeAttempt.attempt_no === 2) nativeStatus.resume = (await consumeNativeStatusSummaryRecovery(sql, jobId, attemptId)) ?? undefined;
      if (!await canStartNativeStatusSummary(sql, jobId, attemptId, nativeStatus.resume)) throw new UnauthorizedPtyRecoveryError();
    } else await assertPtyRecoveryExecutionAuthorized(sql, jobId, attemptId);
    if (await runPlatformStatusSummary(job, activeAttempt)) return;
    // 沙箱启动走同一异常保护和独立超时。
    const useReal = config.runtime.agentMode === "real" && (nativeStatus !== undefined || await isRealType(job.type as string));
    const snapshot = job.agent_snapshot_json as AgentRuntimeSnapshot | null;
    if (!snapshot) throw new Error(`job ${jobId} 缺少冻结的 Agent 运行快照`);
    await preflightHumanContinuation(job,attemptId);
    const deterministicFindingReport = isDeterministicFindingReportJob(job);
    // First pre-call checkpoint: persist the kernel budget receipt or durable
    // no-start authority before any runtime IO; never start an Agent on invalid history.
    if (useReal && !deterministicFindingReport) {
      try { if (!await ensureDispatchGatewayRequestBudget(sql, { jobId, attemptId, snapshot })) return; }
      catch (error) {
        gatewaySnapshotPreflightRejected = error instanceof GatewayRequestBudgetError;
        if (error instanceof GatewayRequestBudgetError && error.missing_fields.length) {
          await recordGatewaySnapshotNoStart(sql, { jobId, attemptId, snapshot });
        }
        throw error;
      }
    }
    assertFrozenCliCapabilities(snapshot);
    if (job.type === "report") await materializeReportInput(job);
    if (deterministicFindingReport) {
      await executeDeterministicFindingReportJob(job, attemptId);
      return;
    }
    // Fail closed before sandbox provision when a Pi catalog id cannot be
    // mapped to one authenticated models.json route.
    assertPiSnapshotLaunchSelection(snapshot);
    const snapshotAllowEgress = requireFrozenSnapshotAllowEgress(snapshot, jobId);
    const taskContract = frozenTaskContract(snapshot);
    if (taskContract) {
      const currentRules = await rulesForProject(sql, String(job.project_id));
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      const snapshotObject = snapshot as unknown as Record<string, unknown>;
      const targetAuthorization = snapshotObject.target_authorization;
      const payload = job.payload_json && typeof job.payload_json === "object" && !Array.isArray(job.payload_json)
        ? job.payload_json as Record<string, unknown>
        : {};
      const blockers = await taskContractPreflight(sql, String(job.project_id), taskContract,
        snapshotAllowEgress && currentRules.allowEgress, {
          principalId: targetAuthorization && typeof targetAuthorization === "object" && !Array.isArray(targetAuthorization)
            && typeof (targetAuthorization as Record<string, unknown>).principal_id === "string"
            ? (targetAuthorization as Record<string, unknown>).principal_id as string
            : null,
          content: typeof payload.content === "string" ? payload.content : undefined,
          frozenTargetAuthorization: targetAuthorization,
          requireFrozenTargetAuthorization: true,
        });
      if (blockers.length) throw new TaskContractBlockedError(blockers);
    }
    if (useReal && (typeof snapshot.runtime_image?.image_key !== "string" || !snapshot.runtime_image.image_key.trim())) {
      throw new Error("RUNTIME_IMAGE_SNAPSHOT_INVALID: missing frozen runtime_image.image_key");
    }
    const runtimeImageKey = String(snapshot.runtime_image?.image_key ?? snapshot.runtime_image_key ?? "");
    assertCurrentRuntimeImageKey(runtimeImageKey); // Reject new execution, never rewrite archived snapshot bytes.
    // Hub 与 Worker 共用 Job 创建时冻结的 allow_egress。
    const allowEgress = useReal && snapshotAllowEgress;
    assertChromeRuntimeEgressAllowed(runtimeImageKey, snapshotAllowEgress);
    if (job.type === "verify_finding" && job.finding_id) {
      const detVerify = await executeDeterministicVerifyJob(job, attemptId);
      if (detVerify.settled) return;
      if (detVerify.status === "blocked") {
        throw new Error(
          `DETERMINISTIC_VERIFY_BLOCKED: ${detVerify.error_codes.join(",")}: ${detVerify.reasons.join("；")}`,
        );
      }
      if (detVerify.nextAttemptId) {
        attemptId = detVerify.nextAttemptId;
        activeAttempt = await getActiveAttempt(sql, jobId);
        if (activeAttempt?.id !== attemptId || activeAttempt.cancel_requested) return;
      }
    }
    // 宿主按当前轮次定位建箱和执行记录，交接后不能沿用首轮序号。
    const attemptNo = String(activeAttempt.attempt_no);
    const inputDigest = String(asJsonRecord(activeAttempt.snapshot_identity_json).snapshot_sha256 ?? "")
      .replace(/^sha256:/, "") || null;
    if (!snapshot.sandbox_limits) {
      throw new Error(`job ${jobId} 缺少冻结的沙箱资源限制`);
    }
    const runtimeImage = snapshot.runtime_image?.image_ref;
    if (!runtimeImage) throw new Error(`job ${jobId} 缺少创建期冻结的 runtime_image.image_ref`);

    if (config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox") {
      if (!(await probeOpenSandboxUploadBeforeDispatch(attemptId)).ok) {
        throw createOpenSandboxUploadCircuitError();
      }
    }
    const provisioning = await sql.begin(async transaction => {
      const tx = transaction as unknown as typeof sql;
      if (!await lockActiveExecution(tx, jobId, attemptId)) return null;
      return createSqlJobLifecycleApplication(tx).transitionJob(jobId, "provisioning");
    });
    if (!provisioning) return;
    const startupProvider = config.runtime.agentMode !== "real" ? "noop" : "opensandbox";
    const assetPlan = useReal ? planAttemptSharedAssetsPreparation(snapshot, { type: job.type as string, payload_json: job.payload_json }) : null;
    if (assetPlan?.createVolume) {
      const assetsStageStarted = Date.now();
      // 拷贝可能远超 provision 预算：只认专用进度标记（#1315）；仅物化初始必需交付项，已删除旧全量预挂载。
      const noteCopyMarker = async (phase: "started" | "finished" | "failed"): Promise<void> => {
        await noteCopyMarkerForJob(sql, { jobId, attemptId: attemptId ?? null, phase });
      };
      sharedAssetsGeneration = randomUUID();
      const reservedInitial = await reserveInitialSharedAssetDeliveries({
        db: sql, jobId, attemptId: attemptId!, projectId: job.project_id as string,
        volumeGeneration: sharedAssetsGeneration, assets: assetPlan.initialAssets,
      });
      const files = await materializeReservedInitialAssets(reservedInitial);
      sharedAssetsPreparation = await acquireSharedAssetPreparation({ jobId, attemptId: attemptId!, canvasId: job.canvas_id as string | null });
      const volume = jobVolumeAllocation(jobId, attemptId, sharedAssetsGeneration);
      allocation = volume;
      let casPreparation = false;
      let copyStarted = false;
      casScopeKey = job.finding_id
        ? `project:${String(job.project_id)}:finding:${String(job.finding_id)}`
        : `project:${String(job.project_id)}`;
      try {
        sharedAssetsVolumeName = await runWithCopyMarkers({
          note: (phase) => noteCopyMarker(phase),
          run: (onProgress) => sharedAssetsVolumeManager.prepare({
            ...volume,
            reserveCasVolume: async name => {
              casPreparation = true;
              await sharedAssetsPreparation!.reserveCasVolume(name);
            },
            candidateCount: assetPlan.candidateCount, onDemandEnabled: assetPlan.onDemandEnabled,
            casScopeKey,
            assertCurrent: sharedAssetsPreparation!.assertCurrent, files, catalog: assetPlan.catalog,
            onProgress: (phase) => { if (phase === "copy_started") copyStarted = true; onProgress(phase); },
          }),
        });
        await settleInitialSharedAssetDeliveries({ db: sql, jobId, attemptId: attemptId!, volumeGeneration: sharedAssetsGeneration, items: reservedInitial, outcome: "delivered" });
        observe("deepsonar_sandbox_startup_stage_duration_seconds", (Date.now() - assetsStageStarted) / 1000, {
          stage: "assets_prepare",
          provider: startupProvider,
          result: "ok",
        });
      } catch (prepareError) {
        observe("deepsonar_sandbox_startup_stage_duration_seconds", (Date.now() - assetsStageStarted) / 1000, {
          stage: "assets_prepare",
          provider: startupProvider,
          result: "error",
        });
        await settleFailedInitialSharedAssetsPreparation({
          db: sql, jobId, attemptId: attemptId!, volumeGeneration: sharedAssetsGeneration,
          casPreparation, allocationReceipt: volume.allocationReceipt, items: reservedInitial, copyStarted, prepareError, volumeManager: sharedAssetsVolumeManager,
        }).catch((err) => warnSwallowedError("dispatcher", "settle_failed_initial_shared_assets", err, { jobId, attemptId }));
        throw prepareError;
      }
    }
    await sharedAssetsPreparation?.assertCurrent();
    let workspaceSnapshotMounts: Awaited<ReturnType<typeof prepareWorkspaceSnapshotMountsForJob>> = [];
    if (useReal) {
      const snapshotStageStarted = Date.now();
      try {
        workspaceSnapshotMounts = await prepareWorkspaceSnapshotMountsForJob({
          projectId: job.project_id as string,
          canvasId: (job.canvas_id as string | null) ?? null,
          snapshot,
          volumeManager: workspaceSnapshotVolumeManager,
        });
        if (workspaceSnapshotMounts.length > 0) {
          observe("deepsonar_sandbox_startup_stage_duration_seconds", (Date.now() - snapshotStageStarted) / 1000, {
            stage: "workspace_snapshots",
            provider: startupProvider,
            result: "ok",
          });
        }
      } catch (snapshotError) {
        observe("deepsonar_sandbox_startup_stage_duration_seconds", (Date.now() - snapshotStageStarted) / 1000, {
          stage: "workspace_snapshots",
          provider: startupProvider,
          result: "error",
        });
        throw snapshotError;
      }
    }
    if (useReal && !nativeStatus) {
      // For asset-bearing Jobs the old cleanup must finish before minting new
      // credentials. Authentication stays disabled until running; plaintext is
      // still ready before the runner creates immutable Config.Env.
      platformCapability = await preparePlatformCapability(jobId, snapshot);
    }
    provisionEffectId = `provision:${attemptNo}`;
    await sql.begin(async (tx) => {
      // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
      await lockCurrentProvisioningAttempt(tx as unknown as typeof sql, jobId, attemptId!, "preparing", nativeStatus);
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      await assertContinuationExecutionOwner(tx as unknown as typeof sql, jobId, attemptId!);
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      const admitted = await beginEffect(tx as unknown as typeof sql, attemptId!, {
        effectId: provisionEffectId!,
        kind: "provision",
        inputDigest,
        resourceIdentity: {
          job_id: jobId,
          attempt_id: attemptId,
          shared_assets_generation: sharedAssetsGeneration ?? null,
          shared_assets_volume_name: sharedAssetsVolumeName ?? null,
          shared_assets_allocation_receipt: allocation?.allocationReceipt ?? null,
        },
        intent: { image_ref: runtimeImage, network: useReal ? (allowEgress ? "egress" : "restricted") : "none" },
      });
      if (!admitted) throw new SharedAssetLifecycleConflictError("stale_attempt");
    });
    try {
      const provisionAbort = new AbortController();
      // 真实设备接入：快照声明了设备需求且本 Job 角色命中时才申请租约。
      // 授权在申请时重新校验；未授权 fail closed 且不进重试链。
      if (useReal && !nativeStatus) {
        deviceLease = await acquireDeviceLeaseForJob({
          jobId,
          attemptId: attemptId!,
          projectId: job.project_id as string,
          snapshot,
          roleName: String(snapshot.name ?? job.type ?? ""),
        });
      }
      let provisionDiagnostic: import("@deepsonar/runtime-sandbox").ProvisionFailureDiagnostic | undefined;
      const provisionInput = {
        jobId,
        attemptId: attemptId!,
        resourceLabels: { "deepsonar.job": jobId, "deepsonar.attempt": attemptId! },
        image: runtimeImage,
        env: useReal
          ? {
              DEEPSONAR_ALLOW_EGRESS: allowEgress ? "1" : "0",
              ...(platformCapability ? { DEEPSONAR_API_BASE_URL: platformCapability.env.DEEPSONAR_API_BASE_URL } : {}),
              DEEPSONAR_JOB_ID: jobId,
              ...(deviceLease?.env ?? {}),
            }
          : undefined,
        network: useReal ? (allowEgress ? "egress" : "restricted") : "none", trafficAudit: useReal ? await prepareAttemptTrafficAudit({ projectId: job.project_id as string, canvasId: typeof job.canvas_id === "string" && job.canvas_id ? job.canvas_id : null, jobId, attemptId: attemptId!, allowEgress, agentRole: String(snapshot.name ?? job.type ?? "unknown") }) : undefined,
        gatewayUpstreamUrl: useReal ? config.gateway.proxyUpstreamUrl : undefined,
        expectedContract: snapshot.runtime_image.contract_version,
        expectedToolsManifestSha256: snapshot.runtime_image.tools_manifest_sha256,
        requireRuntimeManual: isOfficialRuntimeImageKey(snapshot.runtime_image.image_key),
        expectedRuntimeManual: snapshot.runtime_image.manual ?? undefined,
        expectedRuntimeImageKey: snapshot.runtime_image.image_key,
        sharedAssetsMount: sharedAssetsVolumeName
          ? isSharedAssetsCasVolumeName(sharedAssetsVolumeName)
            ? {
                volumeName: sharedAssetsVolumeName,
                subPath: SHARED_ASSETS_PUBLISHED_SUBDIR,
                casScopeHash: computeSharedAssetsCasScopeHash(casScopeKey!),
              }
            : { volumeName: sharedAssetsVolumeName, subPath: SHARED_ASSETS_PUBLISHED_SUBDIR, generation: sharedAssetsGeneration }
          : undefined,
        workspaceSnapshotMounts: workspaceSnapshotMounts.length > 0 ? workspaceSnapshotMounts : undefined,
        // Job 快照是运行时资源的唯一权威；这里不读取可变服务配置，保证
        // pending/running Job 的执行仍可复现。
        limits: snapshot.sandbox_limits,
        // provision 超时或取消时，运行时适配器必须真正终止外部创建并清理迟到资源。
        signal: provisionAbort.signal,
        onFailure: async (diagnostic: import("@deepsonar/runtime-sandbox").ProvisionFailureDiagnostic) => {
          provisionDiagnostic = diagnostic;
          await recordProvisionFailureEvidence(sql, {
            jobId, projectId: job.project_id as string, attemptId: attemptId!, diagnostic,
          });
        },
        onHostVerifiedAbsent: (proof: import("@deepsonar/runtime-sandbox").ProvisionHostAbsenceProof) => { console.warn(`[dispatcher] provision_host_verified_absent job=${jobId} observed_at=${new Date().toISOString()} stage=${proof.stage} http_status=${proof.http_status} list_count=${proof.list_count} cleaned_leftovers=${proof.cleaned_leftovers} settled=unknown`); },
      } as Parameters<typeof runner.provision>[0] & { signal?: AbortSignal };
      const cancellableRunner = runner as typeof runner & {
        cancelProvision?: (input: { jobId: string; attemptId: string }) => Promise<void>;
      };
      const unregisterProvision = registerProvisionCancellation(jobId, {
        attemptId: attemptId!,
        abortController: provisionAbort,
        cancelProvision: cancellableRunner.cancelProvision
          ? () => cancellableRunner.cancelProvision!({ jobId, attemptId: attemptId! })
          : undefined,
      });
      try {
        const [stillProvisioning] = await sql`
          SELECT j.id FROM jobs j JOIN job_attempts a ON a.job_id = j.id
          WHERE j.id = ${jobId} AND j.status = 'provisioning' AND a.id = ${attemptId!}
            AND a.status = 'active' AND a.cancel_requested = false AND a.phase = 'provision.effect_pending'
            AND a.attempt_no = (SELECT max(attempt_no) FROM job_attempts WHERE job_id = j.id)`;
        if (!stillProvisioning) {
          await interruptProvision(jobId, attemptId!);
          throw new SharedAssetLifecycleConflictError("stale_attempt");
        }
        const frozenProvisionSec = snapshot.runtime_knobs?.provision_timeout_sec;
        const provisionSec = typeof frozenProvisionSec === "number" && frozenProvisionSec > 0
          ? frozenProvisionSec
          : (await globalRules(sql)).provisionTimeoutSec;
        provisionInput.provisionTimeoutSec = provisionSec;
        const provider = config.runtime.agentMode !== "real"
          ? "noop"
          : "opensandbox";
        const provisionStarted = Date.now();
        try {
          await sharedAssetsPreparation?.assertCurrent();
          if (provider === "opensandbox") assertOpenSandboxCreateAdmission(createProbe);
          if (provider === "opensandbox" && !openSandboxUploadCircuitAllowsDispatch({ attemptId })) {
            throw createOpenSandboxUploadCircuitError();
          }
          provisionInput.onExternalCreateStart = () => {
            provisionAttempted = true;
          };
          if (!runner.supportsExternalCreateFence) provisionAttempted = true;
          handle = await withProvisionTimeout(
            runner.provision(provisionInput),
            provisionSec * 1000,
            `provision 超时（${provisionSec}s）`,
            () => interruptProvision(jobId, attemptId!),
            async (lateHandle) => {
              // 迟到 create 已产出沙箱：fail closed，禁止再写 never_started / external_effect:false。
              lateProvisionExternalUncertain = true;
              try {
                await runner.destroy(lateHandle);
              } catch (error) {
                inc("deepsonar_sandbox_cleanup_failed_total");
                console.error(`[dispatcher] late sandbox cleanup failed ${lateHandle.sandboxId}:`, error);
              }
            },
          );
          const provisionDurationSec = (Date.now() - provisionStarted) / 1000;
          observe("deepsonar_sandbox_startup_stage_duration_seconds", provisionDurationSec, {
            stage: "provision_total",
            provider,
            result: "ok",
          });
          inc("deepsonar_sandbox_provision_seconds_sum", { provider }, Math.max(1, Math.round(provisionDurationSec)));
          inc("deepsonar_sandbox_provision_seconds_count", { provider });
          if (provider === "opensandbox") recordOpenSandboxProvisionSuccess(createProbe);
        } catch (error) {
          observe("deepsonar_sandbox_startup_stage_duration_seconds", (Date.now() - provisionStarted) / 1000, {
            stage: "provision_total",
            provider,
            result: "error",
          });
          inc("deepsonar_sandbox_provision_failed_total", { provider });
          if (provider === "opensandbox" && !isWorkerPlaneNoCapacityError(error)) {
            recordOpenSandboxProvisionError(formatDispatcherFailureMessage(error), provisionDiagnostic, createProbe);
            scheduleCreateCircuitCooldownWake();
          }
          throw error;
        }
      } finally {
        unregisterProvision();
      }
    } catch (error) {
      // Once runner.provision was invoked, no handle is NOT proof of no create.
      // Only an explicit pre-call failure is never_started; opaque/late effects stay unknown.
      try {
        await sql.begin(async (txRaw) => {
          // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
          const tx = txRaw as unknown as typeof sql;
          if (nativeStatus) await lockProvisioningAttemptOwner(tx, jobId, attemptId!, "provision.effect_pending");
          else await lockCurrentProvisioningAttempt(tx, jobId, attemptId!, "provision.effect_pending");
          const sidecarStartFailure = /SANDBOX_START_FAILED|CONTAINER_START_FAILED|Egress sidecar/u.test(String((error as { message?: unknown } | null)?.message ?? error));
          console.warn(`[dispatcher] provision_failed job=${jobId} sidecar_start=${sidecarStartFailure}`
            + ` settled=${provisionAttempted || lateProvisionExternalUncertain ? "unknown" : "never_started"}`);
          // #1309 评审 r2/r3：宿主 verifyAbsent 只在回调里写带时间点的观测日志，不进入结算，也不延迟原始失败。
          if (provisionAttempted || lateProvisionExternalUncertain) {
            await markEffectUnknown(tx, attemptId!, provisionEffectId!, error);
          } else {
            await settleUnstartedProvisionEffect(tx, attemptId!, provisionEffectId!, error);
          }
        });
      } catch (settlementError) {
        console.error(`[dispatcher] provision effect settlement/fence failed ${jobId}:`, settlementError);
        throw new AggregateError([error, settlementError], "provision failed and its Attempt effect could not be settled", { cause: error });
      }
      // #1309：创建已发起但没有句柄时，按创建标记去原宿主查一次。找到唯一且归属正确的沙箱就把
      // 它的 ID 记回本次 Attempt（采纳），多个只上报重复，查不到保持未知。
      // 不重试创建、不销毁沙箱、不恢复执行，也不改变上面已经写下的 unknown 结算。
      if ((provisionAttempted || lateProvisionExternalUncertain)
        && config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox") {
        try {
          const adopted = await adoptUnknownProvisionSandbox({
            runner, jobId, attemptId: attemptId!, projectId: String(job.project_id),
          });
          console.warn(`[dispatcher] provision_adoption job=${jobId} outcome=${adopted}`);
        } catch (adoptionError) {
          console.error(`[dispatcher] provision adoption failed ${jobId}:`, adoptionError);
        }
      }
      throw error;
    }
    await sharedAssetsPreparation?.assertCurrent(); // runner has verified the read-only mount handoff.
    const lease = new Date(Date.now() + config.timeouts.leaseTtlSec * 1000);
    // Job → Attempt: settlement, resource binding and running CAS share one owner-fenced transaction.
    await sql.begin(async (txRaw) => {
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      const tx = txRaw as unknown as typeof sql;
      await lockCurrentProvisioningAttempt(tx, jobId, attemptId!, "provision.effect_pending", nativeStatus);
      await settleEffect(tx, attemptId!, provisionEffectId!, {
        status: "settled", outcome: { sandbox_id: handle?.sandboxId ?? null },
      });
      await updateAttemptResource(tx, attemptId!, { sandboxId: handle?.sandboxId ?? null, phase: "provisioned" });
      const [bound] = await tx`UPDATE jobs SET sandbox_id = ${handle?.sandboxId ?? null}
        WHERE id = ${jobId} AND status = 'provisioning' RETURNING id`;
      if (!bound) throw new SharedAssetLifecycleConflictError("stale_attempt");
      const startedAt = await humanExecutionStartedAt(tx,jobId,attemptId!);
      if (!(await createSqlJobLifecycleApplication(tx).transitionJob(jobId, "running", { started_at: startedAt, lease_expires_at: lease }))) {
        throw new SharedAssetLifecycleConflictError("stale_attempt");
      }
    });
    if (sharedAssetsPreparation) {
      const preparation = sharedAssetsPreparation;
      sharedAssetsPreparation = null;
      await preparation.release(); // only after mount handoff and durable Attempt/Job binding.
    }
    if (platformCapability) await activateProvisionedJobCapabilityTokens(jobId);
    // Provisioning admission 统计 claimed/provisioning Job；离开该阶段后
    // 立即唤醒 dispatcher，让 pending Job 无需等待轮询或终态事件即可占用槽位。
    kickDispatcher();
    await sql.begin(async (tx) => {
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      await lockContinuationBudget(tx as unknown as typeof sql, jobId);
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      await assertContinuationExecutionOwner(tx as unknown as typeof sql, jobId, attemptId!);
      if (nativeStatus && !await canStartNativeStatusSummary(tx as unknown as typeof sql, jobId, attemptId!, nativeStatus.resume, true)) throw new UnauthorizedPtyRecoveryError();
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      const nextAgentRunEffectId = `agent_run:${attemptNo}`;
      const started = await beginEffect(tx as unknown as typeof sql, attemptId!, {
        effectId: nextAgentRunEffectId,
        kind: "agent_run",
        inputDigest,
        resourceIdentity: { job_id: jobId, attempt_id: attemptId, sandbox_id: handle!.sandboxId },
        intent: { runner: useReal ? "real" : "fake", job_type: String(job.type) },
      });
      if (!started) throw new Error(`job ${jobId} 的 Attempt 已不再活动，禁止启动 agent_run`);
      agentRunEffectId = nextAgentRunEffectId;
    });
    stopLease = leaseRenewals.start({ jobId, attemptId: attemptId!, sandboxId: handle.sandboxId });

    // 画布：job 节点（如不存在）——claim 时由任务路由建 root 之外的 job 节点
    if (nativeStatus) {
      agentRunExternalStarted = true;
      await executeNativeStatusSummary(job, attemptId, handle.sandboxId, nativeStatus.resume);
    } else {
      await ensureJobNode(jobId, job);
      await execute(jobId, job.type, platformCapability, () => {
        agentRunExternalStarted = true;
      });
    }
    // execute 内部通过 done 事件 finalize；若 type 未主动发送 done，这里兜底
    // finalizeJob 有 running 守卫：执行期间被 cancel 时这个兜底 done 会被安全忽略
    const [cur] = await sql`SELECT status FROM jobs WHERE id = ${jobId}`;
    if (cur?.status === "running" && attemptId) {
      await ingestEvent(jobId, {
        v: 1,
        event_id: randomUUID(),
        type: "done",
        payload: { summary: "executor 正常退出" },
      }, attemptId);
    }

    if (config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox") {
      // 执行器正常退出也可能是取消、换代或等待人工，只有本次试派的持久成功可恢复上传。
      if (isOpenSandboxUploadTrial(attemptId)) {
        const [confirmed] = await sql`SELECT 1 FROM jobs j JOIN job_attempts a ON a.job_id = j.id
          WHERE j.id = ${jobId} AND j.status = 'succeeded' AND a.id = ${attemptId}
            AND a.status = 'succeeded' AND NOT a.cancel_requested
            AND a.attempt_no = (SELECT max(attempt_no) FROM job_attempts WHERE job_id = j.id)`
          .catch(error => {
            warnSwallowedError("dispatcher", "confirm_upload_trial", error, { jobId, attemptId });
            return [];
          });
        if (!confirmed) return;
      }
      await recordOpenSandboxJobOutcome({
        attemptId,
        projectId: (job as { project_id?: string | null }).project_id ?? null,
        canvasId: (job as { canvas_id?: string | null }).canvas_id ?? null,
        ok: true,
      }).catch((err) => console.error("[dispatcher] opensandbox upload circuit success record failed:", err));
    }
  } catch (e) {
    const [current] = await sql<{ status: string; latest_attempt_id: string | null; project_id: string; canvas_id: string | null; type: string }[]>`
      SELECT j.status, j.project_id, j.canvas_id, j.type, (SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) AS latest_attempt_id
      FROM jobs j WHERE j.id = ${jobId}`;
    const unauthorizedPtyRecovery = e instanceof UnauthorizedPtyRecoveryError;
    if ((current?.latest_attempt_id !== attemptId)
      || (e instanceof SharedAssetLifecycleConflictError && e.reason === "stale_attempt")
      || (e instanceof AggregateError && e.errors.some((error) => error instanceof SharedAssetLifecycleConflictError && error.reason === "stale_attempt"))) {
      if (e instanceof AggregateError) throw e; // Keep failed fencing/settlement visible without writing the newer owner.
      return;
    }
    if (current?.status === "waiting_human") {
      // request_human already closed this run. A late exclusive-tool rejection
      // must not paint the wait gate as failed or hide the reply target.
      if (e instanceof AggregateError) throw e;
      return;
    }
    // 试派失败先于自动重排结算，避免重排的提前返回漏掉上传故障。
    const uploadTrial = isOpenSandboxUploadTrial(attemptId);
    const recordUploadFailure = () => recordOpenSandboxJobOutcome({
      attemptId, projectId: current.project_id, canvasId: current.canvas_id, ok: false, error: e,
    }).catch(error => warnSwallowedError("dispatcher", "record_upload_failure", error, { jobId, attemptId }));
    if (uploadTrial) await recordUploadFailure();
    const classified = classifyDispatcherFailure(e);
    const rawMessage = classified.message;
    const details = e && typeof e === "object" && "code" in e
      ? (e as { code?: unknown; metadata?: { bucket?: unknown; retry_after_sec?: unknown; limit?: unknown } })
      : null;
    // 对执行器边界后的限流错误保留稳定、低基数观测，不序列化事件正文。
    const failureReason = classified.reason;
    const formatted = details?.code === "event_rate_limited"
      ? `${rawMessage} (code=event_rate_limited bucket=${String(details.metadata?.bucket ?? "unknown")} retry_after_sec=${String(details.metadata?.retry_after_sec ?? "unknown")} limit=${String(details.metadata?.limit ?? "unknown")})`
      : rawMessage;
    let msg = formatted.trim() || DISPATCHER_EXCEPTION_FALLBACK;
    // #1314：数据库冲突的原文含 PID/事务号，终态错误只保留稳定类别（不承诺无外部效果、不承诺可重试）。
    msg = sanitizeTerminalMessage(msg, e);
    msg = appendHostDiskWarningToCopyTimeout(msg, e, hostDiskPressureStatus());
    // #1032 P1-3：终态失败以平台稳定错误码开头，不再以 CLI 进程退出文案收尾。
    if (classified.reason === CREDENTIAL_IN_BUSINESS_DATA_REASON) msg = classified.message;
    if (classified.reason === EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON) msg = classified.message;
    if (!nativeStatus && !provisionAttempted && !handle && attemptId && activeAttempt &&
      (isRetryableProvisionFailure(e) || e instanceof OpenSandboxCreateAdmissionExpiredError || isWorkerPlaneNoCapacityError(e))) {
      const reason = (e instanceof OpenSandboxCreateAdmissionExpiredError || isWorkerPlaneNoCapacityError(e))
        ? "provision_admission_deferred"
        : "provision_retry";
      if (isDockerCommandTimeoutError(e)) {
        await new Promise((resolve) => setTimeout(resolve, DOCKER_COMMAND_TIMEOUT_RETRY_BACKOFF_MS));
      }
      const retried = await retryProvisioningJob(jobId, activeAttempt, msg, reason).catch((retryError) => {
        console.error(`[dispatcher] provision retry scheduling failed for ${jobId}:`, retryError);
        return false;
      });
      if (retried) {
        inc("deepsonar_sandbox_provision_retry_total");
        if (isWorkerPlaneNoCapacityError(e)) noteWorkerCapacityWake();
        return;
      }
    }
    if (!nativeStatus && handle && attemptId && activeAttempt && isRetryablePiStreamTruncation(e)) {
      const retried = await retryTruncatedExecutionJob(jobId, activeAttempt, msg).catch((retryError) => {
        console.error(`[dispatcher] pi stream truncation retry scheduling failed for ${jobId}:`, retryError);
        return false;
      });
      if (retried) {
        inc("deepsonar_pi_stream_truncation_retry_total");
        return;
      }
    }
    if (failureReason === CONTEXT_WINDOW_EXCEEDED_REASON) {
      inc("deepsonar_agent_context_window_exceeded_total");
    }
    if (!nativeStatus && handle && attemptId && activeAttempt && isRetryableContextWindowExceeded(e)) {
      const retried = await retryContextWindowExceededJob(jobId, activeAttempt, msg).catch((retryError) => {
        console.error(`[dispatcher] context window exceeded retry scheduling failed for ${jobId}:`, retryError);
        return false;
      });
      if (retried) {
        console.error(`[dispatcher] context_window_exceeded compact-retry scheduled job=${jobId}`);
        inc("deepsonar_context_window_exceeded_retry_total");
        void recordSystemAudit({
          action: "job.context_window_exceeded_retry",
          resourceType: "job",
          resourceId: jobId,
          after: { reason: CONTEXT_WINDOW_EXCEEDED_REASON, retry_scheduled: true, error: msg.slice(0, 500) },
        });
        return;
      }
    }

    if (!uploadTrial && config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox") {
      if (current.type !== "hub_reason" && current.type !== "report") {
        await recordUploadFailure();
        if (current.canvas_id) {
          const [active] = await sql<{ n: number }[]>`
            SELECT COUNT(*)::int AS n FROM jobs
            WHERE canvas_id = ${current.canvas_id}
              AND status IN ('pending','claimed','provisioning','running','waiting_human')
              AND type <> ALL(${["hub_reason", "report"]})`;
          if (Number(active?.n ?? 0) === 0) {
            await sealOpenSandboxUploadWave({
              projectId: current.project_id,
              canvasId: current.canvas_id,
            }).catch((err) => console.error("[dispatcher] opensandbox upload wave seal failed:", err));
          }
        }
      }
    }
    if (failureReason === "platform_handler_failed") {
      const [snapRow] = await sql<{ project_id: string | null; canvas_id: string | null }[]>`
        SELECT project_id, canvas_id FROM jobs WHERE id = ${jobId}`;
      void recordSystemAudit({
        action: "job.platform_handler_failed",
        projectId: snapRow?.project_id ?? undefined,
        resourceType: "job",
        resourceId: jobId,
        result: "error",
        errorCode: "PLATFORM_HANDLER_FAILED",
        after: {
          reason: "platform_handler_failed",
          canvas_id: snapRow?.canvas_id ?? null,
          error: msg.slice(0, 500),
        },
      });
    }
    if (failureReason === CONTEXT_WINDOW_EXCEEDED_REASON) {
      const [snapRow] = await sql<{
        project_id: string | null;
        canvas_id: string | null;
        agent_snapshot_json: unknown;
        payload_json: unknown;
      }[]>`
        SELECT project_id, canvas_id, agent_snapshot_json, payload_json FROM jobs WHERE id = ${jobId}`;
      const snapshot = snapRow?.agent_snapshot_json && typeof snapRow.agent_snapshot_json === "object"
        ? snapRow.agent_snapshot_json as Record<string, unknown>
        : {};
      const contextWindowTokens = typeof snapshot.context_window_tokens === "number"
        ? snapshot.context_window_tokens
        : null;
      const payload = snapRow?.payload_json && typeof snapRow.payload_json === "object"
        ? snapRow.payload_json as Record<string, unknown>
        : {};
      const dispatched = typeof payload.dispatched_prompt === "string" ? payload.dispatched_prompt : "";
      const estimatedPromptTokens = dispatched
        ? Math.ceil(dispatched.length / 4)
        : null;
      msg = formatContextWindowExceededMessage({
        errorMessage: msg,
        contextWindowTokens,
        estimatedPromptTokens,
        compactRetryExhausted: true,
      });
      console.error(
        `[dispatcher] context_window_exceeded terminal job=${jobId} context_window_tokens=${contextWindowTokens ?? "unknown"} estimated_tokens=${estimatedPromptTokens ?? "unknown"}`,
      );
      void recordSystemAudit({
        action: "job.context_window_exceeded",
        projectId: snapRow?.project_id ?? undefined,
        resourceType: "job",
        resourceId: jobId,
        result: "error",
        errorCode: CONTEXT_WINDOW_EXCEEDED_REASON,
        after: {
          reason: CONTEXT_WINDOW_EXCEEDED_REASON,
          context_window_tokens: contextWindowTokens,
          estimated_prompt_tokens: estimatedPromptTokens,
          canvas_id: snapRow?.canvas_id ?? null,
          error: msg.slice(0, 500),
        },
      });
    }
    // Destroy an observed sandbox before marking the Job terminal so `agent_run` settles in the
    // same transaction as `failExecution` and Plan advancement never trips a false unknown effect.
    const preCleanup = !nativeStatus && handle && attemptId && agentRunExternalStarted
      ? await destroyObservedRuntimeBeforeFail(sql, runner, { jobId, attemptId, sandboxId: handle.sandboxId }).catch((err) => {
          console.error(`[dispatcher] 失败前观测沙箱清理失败 ${handle!.sandboxId}:`, err);
          return null;
        })
      : null;
    // Canvas-first：先锁画布再 fail Job / 写节点 / 推进 Hub，避免和 ingest 交叉成 40P01。
    let preCleanupStatus: "confirmed" | "failed" | "stale" | null = null;
    const failedRow = await sql.begin(async (txRaw) => {
      // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
      const tx = txRaw as unknown as typeof sql;
      const [locator] = await tx<{
        id: string;
        type: string;
        canvas_id: string | null;
        project_id: string | null;
        priority: number | null;
        payload_json: unknown;
      }[]>`
        SELECT id, type, canvas_id, project_id, priority, payload_json FROM jobs WHERE id = ${jobId}`;
      const canvasId = (locator?.canvas_id as string | null) ?? null;
      await lockCanvasForConvergence(tx, canvasId);
      if (preCleanup) await lockContinuationBudget(tx, jobId, false);
      const [owner] = await tx`
        SELECT j.canvas_id, j.project_id, (SELECT id FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) AS latest_attempt_id
        FROM jobs j WHERE j.id = ${jobId} FOR NO KEY UPDATE OF j`;
      if (!owner || owner.canvas_id !== canvasId || owner.project_id !== locator?.project_id
        || owner.latest_attempt_id !== attemptId) return null;
      if (!nativeStatus && !agentRunExternalStarted && agentRunEffectId && attemptId) {
        if (!await lockActiveExecution(tx, jobId, attemptId)) return null;
        await settleUnstartedAgentRunEffect(tx, attemptId, agentRunEffectId, msg);
      }
      const txLifecycle = createSqlJobLifecycleApplication(tx);
      const row = await txLifecycle.failExecution(jobId, attemptId, msg, { reason: failureReason });
      if (!row) return null;
      if (preCleanup) preCleanupStatus = await finishObservedRuntimeCleanupInTx(tx, preCleanup);
      await tx`
        UPDATE canvas_nodes SET status = 'failed', updated_at = now()
        WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent", "report"]}) AND status IN ('running','pending')`;
      if (!nativeStatus && !unauthorizedPtyRecovery) await advancePlanTaskAfterTerminalJob(tx, jobId);
      if (row.type === "goal_dispatcher" && locator) {
        await onGoalDispatcherJobTerminal(
          tx,
          { id: locator.id, project_id: locator.project_id, payload_json: locator.payload_json },
          "failed",
          msg,
        );
      } else if (!nativeStatus && !gatewaySnapshotPreflightRejected && !unauthorizedPtyRecovery && row.type !== "report" && canvasId && locator) {
        let authStopped = false;
        if (row.type !== "verify_finding" && locator.project_id) {
          const { triggerIndependentVerificationAfterCreatorExit } = await import("./verify-independent-trigger.js");
          const [meta] = await tx`SELECT followup_depth, payload_json, agent_snapshot_json FROM jobs WHERE id = ${locator.id}`;
          const trig = await triggerIndependentVerificationAfterCreatorExit(tx as unknown as Parameters<typeof triggerIndependentVerificationAfterCreatorExit>[0], {
            job: {
              id: String(locator.id),
              project_id: String(locator.project_id),
              canvas_id: canvasId,
              type: String(row.type),
              priority: Number(locator.priority ?? 0),
              followup_depth: Number(meta?.followup_depth ?? 0),
              payload_json: meta?.payload_json,
              agent_snapshot_json: meta?.agent_snapshot_json,
            },
            terminalStatus: "failed",
          });
          authStopped = trig.auth_stopped;
        }
        // 授权拒绝后保留终态，等待显式处置。
        if (!authStopped) {
          await advanceCanvasAfterTerminalJob(
            tx,
            {
              id: locator.id,
              type: row.type,
              canvas_id: canvasId,
              project_id: locator.project_id,
              priority: locator.priority ?? 0,
            },
            "failed",
          );
        }
      }
      return row;
    });
    if (preCleanupStatus && preCleanupStatus !== "stale" && failedRow) sandboxCleanupHandled = true;
    if (failedRow) inc("deepsonar_jobs_failed_total", { reason: failureReason });
    const failed = failedRow ? [failedRow] : [];
    if (failed[0]?.type === "verify_finding") {
      await recoverVerifyJobTerminal(jobId, "failed", msg, { deferHub: gatewaySnapshotPreflightRejected || unauthorizedPtyRecovery }).catch((err) =>
        console.error(`[dispatcher] verify recovery failed:`, err),
      );
    }
    if (failed[0]?.type === "report") {
      await sql.begin(async (tx) => {
        // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
        await finalizeReportJob(tx as unknown as typeof sql, jobId, { failed: true, error: msg });
      }).catch((err) => warnSwallowedError("dispatcher", "finalize_failed_report_job", err, { jobId }));
    }
  } finally {
    stopLease?.();
    releaseOpenSandboxUploadTrial(attemptId);
    if (attemptId && handle && !sandboxCleanupHandled) {
      await drainTrafficAuditAttemptBeforeDestroy(attemptId).catch((err) => warnSwallowedError("dispatcher", "drain_traffic_audit_before_destroy", err, { jobId, attemptId }));
    }
    if (handle && !sandboxCleanupHandled) {
      const h = handle;
      await cleanupDispatcherSandbox(sql, runner, { jobId, attemptId, sandboxId: h.sandboxId }).catch((e) => {
        inc("deepsonar_sandbox_cleanup_failed_total");
        console.error(`[dispatcher] 沙箱回收失败 ${h.sandboxId}:`, e);
      });
    }
    // Failed/late handoff retains the private lock until its exact sandbox is
    // destroyed; release before invoking the independently locking cleanup.
    if (sharedAssetsPreparation) {
      await sharedAssetsPreparation.release().catch((e) => {
        inc("deepsonar_shared_assets_cleanup_failed_total");
        console.error(`[dispatcher] 共享资产生命周期锁释放失败 ${jobId}:`, e);
      });
      sharedAssetsPreparation = null;
    }
    // Asset-bearing retries mint credentials only after this lock; also skip
    // Job-wide credentials/device cleanup when the latest owner already changed.
    await cleanupSharedAssetsForJob({ jobId, attemptId }, async (assertCurrent) => {
      if (deviceLease) await releaseDeviceLeasesForJobQuietly(jobId, "attempt_terminal").catch((err) => warnSwallowedError("dispatcher", "release_device_leases", err, { jobId }));
      await revokeJobTokens(jobId, "dispatcher_cleanup").catch((err) => warnSwallowedError("dispatcher", "revoke_job_tokens", err, { jobId }));
      if (platformCapability) await revokeJobCapabilityTokens(jobId).catch((err) => warnSwallowedError("dispatcher", "revoke_job_capability_tokens", err, { jobId }));
      if (sharedAssetsVolumeName && !isSharedAssetsCasVolumeName(sharedAssetsVolumeName)) {
        await sharedAssetsVolumeManager.removeForJob(jobId, sharedAssetsGeneration, assertCurrent, allocation?.allocationReceipt);
      }
    }).catch((e) => {
      inc("deepsonar_shared_assets_cleanup_failed_total");
      console.error(`[dispatcher] 共享资产卷/生命周期回收失败 ${jobId}:`, e);
    });
    deviceLease = null;
    platformCapability = null; if (attemptId) await closeTrafficAuditAttempt(jobId, attemptId);
  }
}

export { withProvisionTimeout };

/** 执行器路由：real 模式走 provider-neutral RuntimeHost；否则内置假 agent（联调/演示用） */
async function execute(
  jobId: string,
  type: string,
  platformCapability: PreparedPlatformCapability | null,
  onExternalStart?: () => void,
) {
  if (config.runtime.agentMode === "real" && (await isRealType(type))) {
    if (!platformCapability) throw new Error(`job ${jobId} 缺少 provision 阶段的平台 capability`);
    await executeReal(jobId, type, platformCapability, { onExternalStart });
    return;
  }
  onExternalStart?.();
  await executeFake(jobId, type);
}

/** fake 执行器：audit/verify/hub/角色任务由内置脚本驱动（联调/演示用） */
async function executeFake(jobId: string, type: string) {
  const emit = (t: string, payload: unknown) =>
    ingestEvent(jobId, { v: 1, event_id: randomUUID(), type: t as never, payload });

  if (type === "audit") {
    const [job] = await sql`SELECT payload_json FROM jobs WHERE id = ${jobId}`;
    const fake = (job?.payload_json?.fake_finding ?? null) as {
      title?: string;
      severity?: string;
      location?: string;
      summary?: string;
    } | null;
    await emit("progress", { message: "假 agent：开始审计", percent: 10 });
    // 模拟真实 agent 产出的结构化 finding（severity 默认 high → 触发规则引擎派生验证）
    await emit("finding", fakeFindingPayload(fake));
    await emit("progress", { message: "假 agent：审计完成", percent: 100 });
    return; // done 由 runJob 兜底
  }

  if (type === "verify_finding") {
    await emit("progress", { message: "假 agent：验证中（证据硬门）", percent: 50 });
    // 完整安全门禁通过才 confirmed；否则携带实际缺项 rework 回弹 Hub
    const [vjob] = await sql`SELECT finding_id, payload_json FROM jobs WHERE id = ${jobId}`;
    const findingId = vjob?.finding_id as string | null;
    const [finding] = findingId ? await sql`SELECT * FROM findings WHERE id = ${findingId}` : [];
    const evidence = findingId
      ? await collectEvidenceSnapshot(sql, findingId, (finding?.job_id as string) ?? null)
      : buildEvidenceSnapshot([], null);
    await ingestEvent(jobId, {
      v: 1, event_id: randomUUID(), type: "done",
      payload: fakeVerifyDone(finding ?? null, evidence),
    });
    return;
  }

  if (type === "report") {
    await emit("progress", { message: "假 agent：生成任务报告", percent: 60 });
    await ingestEvent(jobId, {
      v: 1,
      event_id: randomUUID(),
      type: "done",
      payload: {
        summary:
          "假 agent 任务报告：已区分已确认问题与待人工确认；SARIF 仅含 confirmed。本次演示路径覆盖完整收敛闭环。",
      },
    });
    return;
  }

  if (type === "hub_reason") {
    // 假 Hub 也实时读取数据库角色注册表；只模拟状态机，不维护第二份角色白名单。
    const [job] = await sql`SELECT canvas_id, project_id, payload_json FROM jobs WHERE id = ${jobId}`;
    const canvasId = job?.canvas_id as string | null;
    const trigger = (job?.payload_json?.trigger ?? {}) as {
      kind?: string;
      finding_id?: string;
      missing_evidence?: string[];
    };
    const roles = job ? await rolesForProject(sql, job.project_id as string) : [];
    const chooseRole = (preferred: string) => roles.find((role) => role.name === preferred) ?? roles[0];
    await emit("progress", { message: "假 hub：读图决策中", percent: 50 });
    if (canvasId) {
      if (["user_task", "external_event"].includes(trigger.kind ?? "")) {
        const selected = chooseRole("audit");
        if (!selected) return;
        const refs = await sql`
          SELECT id FROM canvas_nodes
          WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`;
        await emit("hub_decision", {
          intents: [
            {
              from: refs.map((r) => r.id as string),
              role: selected.name,
              description: `由 ${selected.title} 角色执行首次取证：${selected.description}`,
              prompt: `读取任务目标和画布，按 ${selected.name} 角色职责执行，并提交可验证的增量结果。`,
            },
          ],
        });
        return;
      }
      // verify 未通过 / 失败 → 为批量（最多 K<=5）待证 Finding 派发独立 review + test 补证
      if (trigger.kind === "verify_rework" || trigger.kind === "verify_failed") {
        const batchIds = [...allowedVerifyTriggerFindingIds(trigger as Record<string, unknown>)];
        const review = chooseRole("review");
        const test = chooseRole("test");
        const projectRules = job ? await rulesForProject(sql, job.project_id as string) : null;
        const maxIntents = Math.max(2, Number(projectRules?.maxIntentsPerDecision ?? 8));
        const intents: Array<Record<string, unknown>> = [];
        for (const findingId of batchIds) {
          if (intents.length >= maxIntents) break;
          const refs = await sql`SELECT node_id AS id FROM findings WHERE id = ${findingId} AND node_id IS NOT NULL`;
          const from = refs.map((r) => r.id as string);
          if (from.length === 0) continue;
          if (review && intents.length < maxIntents) {
            intents.push({
              from,
              role: review.name,
              description: `独立复核 Finding：补充 review 证据`,
              prompt: `对绑定 Finding 做独立静态/逻辑复核，通过 emit_fact 提交 verification.evidence_kind=review 的结构化证据。finding_id=${findingId}`,
            });
          }
          if (test && intents.length < maxIntents) {
            intents.push({
              from,
              role: test.name,
              description: `实测 Finding：补充 runtime test 证据`,
              prompt: `对绑定 Finding 做实际 runtime_test，通过 emit_fact 提交 verification.evidence_kind=test 的结构化证据（含 subject_revision/steps/expected/actual/artifact_refs/attempted_refutation）。先依据目标语言和构建文件检查 Scheduler 冻结镜像内与目标相关的预装工具：Java 用 command -v java、java -version；使用 Maven 时再用 command -v mvn、mvn -v；Python 用对应 python3.x/uv；Go 用 command -v go、go version；Rust 用 command -v rustc、rustc --version、command -v cargo、cargo --version。禁止 apt-get、下载 JDK/Maven 压缩包、./mvnw 或其它工具链 bootstrap fallback。相关工具缺失时提交 outcome=inconclusive 的结构化 Fact；人工授权阻塞使用 request_human 与显式 subject，不得臆造 confirmed。finding_id=${findingId}`,
            });
          }
        }
        if (intents.length > 0) {
          await emit("hub_decision", { intents });
          return;
        }
      }
      if (trigger.kind === "report_gate_failed") {
        // Report 打回：按 problems 派 test/review 补证
        const problems = Array.isArray((trigger as { problems?: Array<{ finding_id?: string }> }).problems)
          ? (trigger as { problems: Array<{ finding_id?: string }> }).problems
          : [];
        const findingId = problems[0]?.finding_id ?? (trigger as { finding_id?: string }).finding_id;
        const selected = chooseRole("test") ?? chooseRole("review");
        if (!selected) return;
        const refs = findingId
          ? await sql`SELECT node_id AS id FROM findings WHERE id = ${findingId} AND node_id IS NOT NULL`
          : [];
        await emit("hub_decision", {
          intents: [
            {
              from: refs.map((r) => r.id as string),
              role: selected.name,
              description: `Report 门禁失败：补证或收口未收敛 Finding`,
              prompt: `针对 report_gate_failed 列出的 Finding 补充证据或推动至 confirmed / needs_human / refuted / inconclusive。finding_id=${findingId ?? "见 trigger.problems"}`,
            },
          ],
        });
        return;
      }
      if (trigger.kind === "confirmed_finding") {
        // 已确认后：自动验证范围内 Finding 收敛（confirmed|needs_human|refuted|inconclusive）才 complete
        const care = await canvasFindingsConverged(sql, canvasId);
        if (care.ok) {
          const refs = await sql`
            SELECT id FROM canvas_nodes
            WHERE canvas_id = ${canvasId} AND node_type = ANY(${["finding", "fact", "root"]})
            ORDER BY created_at LIMIT 5`;
          await emit("hub_decision", {
            complete: {
              from: refs.map((r) => r.id as string),
              description: "假 hub：自动验证范围内 Finding 已收敛（confirmed/needs_human/refuted/inconclusive），分析完成，可生成报告。",
            },
          });
          return;
        }
        const pending = care.problems;
        const selected = chooseRole("test");
        if (!selected) return;
        const badId = pending[0]?.finding_id ?? trigger.finding_id;
        const refs = badId
          ? await sql`SELECT node_id AS id FROM findings WHERE id = ${badId} AND node_id IS NOT NULL`
          : trigger.finding_id
            ? await sql`SELECT node_id AS id FROM findings WHERE id = ${trigger.finding_id} AND node_id IS NOT NULL`
            : [];
        await emit("hub_decision", {
          intents: [
            {
              from: refs.map((r) => r.id as string),
              role: selected.name,
              description: `由 ${selected.title} 角色补证未收敛 Finding`,
              prompt: `针对尚未 confirmed/needs_human/refuted/inconclusive 的 Finding 补充实测证据。finding_id=${badId ?? "见画布"}`,
            },
          ],
        });
        return;
      }
      // 默认 / canvas_idle：自动验证范围内 Finding 收敛则 complete，否则 explore/补证
      const careGate = await canvasFindingsConverged(sql, canvasId);
      const facts = await sql`
        SELECT id FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'fact' ORDER BY created_at`;
      // 尚无任何角色工作：空闲唤醒也要先派 audit/explore，不能直接 complete
      const roleDone = await sql`
        SELECT 1 FROM jobs
        WHERE canvas_id = ${canvasId}
          AND type NOT IN ('hub_reason', 'verify_finding', 'report')
          AND status = 'succeeded'
        LIMIT 1`;
      if (careGate.ok && roleDone.length > 0 && facts.length > 0) {
        await emit("hub_decision", {
          complete: {
            from: facts.map((f) => f.id as string),
            description: "假 hub：事实已足够且 Finding 已收敛，目标达成。",
          },
        });
      } else if (careGate.ok && roleDone.length > 0) {
        const refs = await sql`
          SELECT id FROM canvas_nodes
          WHERE canvas_id = ${canvasId} AND node_type = ANY(${["finding", "root"]})
          ORDER BY created_at LIMIT 3`;
        await emit("hub_decision", {
          complete: {
            from: refs.map((r) => r.id as string),
            description: "假 hub：Finding 已收敛（confirmed/needs_human/refuted/inconclusive），分析完成。",
          },
        });
      } else {
        const selected = chooseRole(roleDone.length === 0 ? "audit" : "explore") ?? chooseRole("explore");
        if (!selected) return;
        const refs = await sql`
          SELECT id FROM canvas_nodes
          WHERE canvas_id = ${canvasId} AND node_type = ANY(${["finding", "fact", "root"]})
          ORDER BY created_at LIMIT 2`;
        await emit("hub_decision", {
          intents: [
            {
              from: refs.map((r) => r.id as string),
              role: selected.name,
              description: `假 Hub：由 ${selected.title} 角色${roleDone.length === 0 ? "首次取证" : "补充事实"}`,
              prompt: `围绕画布目标和现有证据，按 ${selected.name} 角色职责补充尚缺的可验证${selected.name === "audit" ? "发现" : "事实"}；完成后通过平台工具提交结构化结果。`,
            },
          ],
        });
      }
    }
    return; // done 由 runJob 兜底
  }

  // 角色 job（explore/analyze/review/test/code/自定义）：假 agent 产出演示事实 / 验证证据
  const [roleJob] = await sql`SELECT payload_json FROM jobs WHERE id = ${jobId}`;
  const rolePayload = (roleJob?.payload_json ?? {}) as Record<string, unknown>;
  const vf = rolePayload.verification_followup as { finding_id?: string; required_evidence?: string[] } | undefined;
  await emit("progress", { message: `假 agent（${type}）：执行中`, percent: 50 });

  if (vf?.finding_id && (type === "review" || type === "test" || type === "analyze" || type === "audit")) {
    await emit("fact", fakeVerificationFact(
      vf.finding_id, jobId, type === "test" ? "test" : "review",
      (rolePayload.intent_node_id as string) ?? null,
    ));
    return;
  }

  await emit("fact", {
    intent_node_id: (rolePayload.intent_node_id as string) ?? null,
    title: `假 agent ${type} 事实`,
    description: `假 agent（${type}）：auth/login.php:42 存在未参数化拼接，用户输入经 $_GET 直达 mysqli_query，属高危数据流（演示事实）。`,
  });
  return; // done 由 runJob 兜底
}

export async function ensureJobNode(jobId: string, job: Record<string, unknown>, db: typeof sql = sql) {
  // intent 节点由 hub_decision 随角色 job 同事务创建（1:1）；已有节点则只同步运行态。
  // 变更日志触发器会在节点行锁之后再锁 canvases，所以这里必须 Canvas-first。
  // 只认 job.canvas_id；缺少绑定就不创建节点，不回读项目旧画布。
  const canvasId = (job.canvas_id as string | null) ?? null;
  if (!canvasId) return;
  const roleSnapshot = job.agent_snapshot_json as { role_kind?: string; ui_color?: string | null; job_skill_catalog?: FrozenJobSkillCatalog } | null;
  // Frozen observations only: warning does not alter Skill admission or Job state.
  const skillCatalogWarning = jobSkillCatalogStaleNotice(roleSnapshot?.job_skill_catalog);
  await db.begin(async (txRaw) => {
    // SAFETY: postgres.js 事务句柄与 sql 暴露同样的 tagged-template 接口，类型系统看不到这层等价。
    const tx = txRaw as unknown as typeof sql;
    if (!(await lockCanvasForConvergence(tx, canvasId))) return;
    const existing = await tx`SELECT id, node_type FROM canvas_nodes
      WHERE canvas_id = ${canvasId} AND job_id = ${jobId} AND node_type = ANY(${["job", "intent"]})`;
    if (existing.length > 0) {
      // resume 重跑的 job：节点已在（上一轮终态），同步回 running
      await tx`
        UPDATE canvas_nodes SET status = 'running', updated_at = now()
        WHERE canvas_id = ${canvasId} AND job_id = ${jobId} AND node_type = ANY(${["job", "intent"]}) AND status = 'pending'`;
      await tx`UPDATE canvas_nodes SET body_json = CASE WHEN ${skillCatalogWarning !== null}
          THEN jsonb_set(body_json, '{skill_catalog_warning}', ${tx.json(skillCatalogWarning as never)}, true)
          ELSE body_json - 'skill_catalog_warning' END, updated_at = now()
        WHERE canvas_id = ${canvasId} AND job_id = ${jobId} AND node_type = ANY(${["job", "intent"]})
          AND (body_json->>'skill_catalog_warning') IS DISTINCT FROM ${skillCatalogWarning}`;
      return;
    }
    const [{ next_x }] = await tx<[{ next_x: number }]>`
      SELECT COALESCE(MAX(x + w), 60) + 40 AS next_x FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
    const [node] = await tx`
      INSERT INTO canvas_nodes ${tx({
        canvas_id: canvasId,
        job_id: jobId,
        node_type: "job",
        title: `${job.type} #${(jobId as string).slice(0, 8)}`,
        body_json: {
          type: job.type,
          role: job.type,
          payload: job.payload_json,
          ...(roleSnapshot?.role_kind === "role" && roleSnapshot.ui_color
            ? { ui_color: roleSnapshot.ui_color }
            : {}),
          ...(skillCatalogWarning ? { skill_catalog_warning: skillCatalogWarning } : {}),
        } as never,
        x: next_x,
        y: 300,
        status: "running",
      })}
      RETURNING id`;
    // child 边：任务 root → job（早退保证不重复）
    const [root] = await tx`
      SELECT id FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`;
    if (root) {
      await tx`
        INSERT INTO canvas_edges ${tx({
          canvas_id: canvasId,
          from_node_id: root.id,
          to_node_id: node.id,
          edge_type: "child",
        })}`;
    }
  });
}

/**
 * 事件驱动的领取触发器（§4.2：全程事件触发，无轮询）：
 * jobs 表触发器 pg_notify('deepsonar_jobs') → LISTEN 收到即跑一轮 dispatchOnce。
 * 重入保护：运行中再来事件只标记补跑，不并发抢。
 */
let dispatcherStopped = false;
let dispatcherGeneration = 0;
let kickRunning = false;
let kickAgain = false;

export function kickDispatcher() {
  if (dispatcherStopped) return;
  if (kickRunning) {
    kickAgain = true;
    return;
  }
  kickRunning = true;
  void (async () => {
    try {
      do {
        kickAgain = false;
        await dispatchOnce();
      } while (kickAgain && !dispatcherStopped);
    } catch (e) {
      console.error("[dispatcher]", e);
    } finally {
      kickRunning = false;
    }
  })();
}

export function startDispatcher() {
  dispatcherStopped = false;
  dispatcherGeneration++;
  resetOpenSandboxClaimGate();
  let stopped = false;
  // Wire schedule wake before any kick so future start_at can re-arm safely.
  bindScheduleWake(() => { if (!stopped) kickDispatcher(); });

  const stopListening = listenForJobSchedules(sql, kickDispatcher);
  const stopWorkerHealthLoop = startWorkerHealthCheckLoop();

  // 兜底轮询默认关闭；DEEPSONAR_DISPATCH_POLL_SEC>0 显式开启（调试/极端场景用）
  let timer: ReturnType<typeof setInterval> | null = null;
  if (config.timeouts.dispatchPollSec > 0) {
    timer = setInterval(() => kickDispatcher(), config.timeouts.dispatchPollSec * 1000);
    console.log(`[dispatcher] 兜底轮询已开启：${config.timeouts.dispatchPollSec}s（默认应关闭，事件驱动）`);
  }
  return () => {
    stopped = true;
    dispatcherStopped = true;
    dispatcherGeneration++;
    kickAgain = false;
    unbindScheduleWake();
    resetOpenSandboxClaimGate();
    if (timer) clearInterval(timer);
    stopWorkerHealthLoop();
    void stopListening();
  };
}
