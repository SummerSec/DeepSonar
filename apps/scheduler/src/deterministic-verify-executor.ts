/**
 * 托管确定性 PoC 验证器生产执行器与启动注册（#2056）。
 *
 * 设计边界：
 * 1. 仅使用调度器冻结快照绑定的 `runtimeImageRef`、`allowEgress`、`sandboxLimits`（含 `cpu` / `memoryMiB` / `pidsLimit`）
 *    与镜像契约字段，拒绝任何与 `spec.runtime_image_key` 不匹配的调用，绝不伪造 `authorization_verified`；
 * 2. 所有命令参数经 `shellQuote` 安全转义，相对 `workdir` 严格限制在 `/workspace` 目录内；
 * 3. 单次验证在同一受管沙箱内先执行阴性对照组（control）再执行触发组（attack），`finally` 必然销毁沙箱；
 * 4. `oast_receipt` 及其他不可观测字段（`oast_receipts` / `status_code` / `logcat`）不在执行器侧伪造，保持 fail closed；
 * 5. 仅在 `agentMode === "real"` 时由 `registerProductionDeterministicVerifyExecutor` 注册。
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { shellQuote, type RuntimeHost, type SandboxLimits, type SandboxRunner } from "@deepsonar/runtime-sandbox";
import type { DeterministicReplayCommand, DeterministicRunObservation } from "@deepsonar/shared-types";
import { deterministicVerifyBlobUri, getSharedAssetBlobStore, type BlobStore } from "./blob-store/index.js";
import { config } from "./config.js";
import { withProvisionTimeout } from "./dispatcher-provision-timeout.js";
import { interruptProvision, registerProvisionCancellation } from "./domains/job-attempt/provision-cancellation.js";
import { closeTrafficAuditAttempt, drainTrafficAuditAttemptBeforeDestroy } from "./domains/traffic-audit/capture-ingest.js";
import type {
  ManagedDeterministicExecutionContext,
  ManagedDeterministicExecutor,
} from "./deterministic-poc-verifier.js";
import { warnSwallowedError } from "./safe-error-log.js";
import { setManagedDeterministicExecutor } from "./verify-deterministic.js";

/** 当托管确定性执行器不支持规范要求的子能力时抛出，由调度器转为 fallback（绝非 blocked/refutes）。 */
export class DeterministicExecutorUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeterministicExecutorUnsupportedError";
  }
}

/** 当 Job 在 provision 前已被取消或不再属于当前 attempt 时抛出，由调度器直接退出（绝不回落 LLM 建箱）。 */
export class DeterministicExecutorCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeterministicExecutorCancelledError";
  }
}

const DEFAULT_COMMAND_TIMEOUT_SEC = 60;
const WORKSPACE_ROOT = "/workspace";
const MAX_OBSERVED_STREAM_BYTES = 131072;

function clampStream(text: string): string {
  return text.length > MAX_OBSERVED_STREAM_BYTES ? text.slice(0, MAX_OBSERVED_STREAM_BYTES) : text;
}

function buildShellCommand(command: DeterministicReplayCommand): string {
  return command.argv.map((arg) => shellQuote(arg)).join(" ");
}

function computeObservationSha256(input: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify({ exit_code: input.exitCode, stdout: input.stdout, stderr: input.stderr }))
    .digest("hex");
}

async function persistObservationBlob(
  blobStore: BlobStore,
  input: { exitCode: number; stdout: string; stderr: string },
): Promise<{ sha256: string; artifactUri: string }> {
  const bytes = Buffer.from(
    JSON.stringify({ exit_code: input.exitCode, stdout: input.stdout, stderr: input.stderr }),
    "utf8",
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await blobStore.put(deterministicVerifyBlobUri(sha256), bytes, { contentType: "application/json" });
  return { sha256, artifactUri: `cas://sha256/${sha256}` };
}

function buildEmptyDeniedObservation(input: {
  runtimeDigest: string;
  reason: string;
}): DeterministicRunObservation {
  const stdout = "";
  const stderr = clampStream(input.reason);
  const sha256 = computeObservationSha256({ exitCode: 126, stdout, stderr });
  return {
    exit_code: 126,
    stdout,
    stderr,
    artifact_uri: "denied://policy",
    artifact_sha256: sha256,
    observed_sha256: sha256,
    authorization_verified: false,
    runtime_digest: input.runtimeDigest,
    duration_ms: 0,
  };
}

/**
 * 检查当前托管沙箱执行器是否支持规范所需的预言机与命令子能力。
 * 不支持的能力在调用 `runner.provision` 前即 fail closed 返回原因。
 */
export function detectUnsupportedDeterministicOracleSubCapability(spec: {
  expected_oracle: {
    kind: string;
    attack_status_code?: number;
    control_status_code?: number;
    stream?: string;
  };
  replay_command: { env_keys?: readonly string[] };
  control_baseline?: { replay_command: { env_keys?: readonly string[] } } | null;
}): string | null {
  const oracle = spec.expected_oracle;
  if (oracle.kind === "oast_receipt") {
    return "当前托管确定性执行器尚未接入 OAST 回执采集，已回落常规验证";
  }
  if (
    oracle.kind === "differential_response"
    && (oracle.attack_status_code !== undefined || oracle.control_status_code !== undefined)
  ) {
    return "当前托管确定性执行器尚未采集 HTTP status_code，已回落常规验证";
  }
  if (
    oracle.kind === "log_pattern"
    && (oracle.stream === "logcat" || oracle.stream === "trace_file")
  ) {
    return `当前托管确定性执行器尚未支持 log_pattern 流 ${oracle.stream}，已回落常规验证`;
  }
  if (
    (spec.replay_command.env_keys?.length ?? 0) > 0
    || (spec.control_baseline?.replay_command.env_keys?.length ?? 0) > 0
  ) {
    return "当前托管确定性执行器尚未支持注入 replay_command.env_keys，已回落常规验证";
  }
  return null;
}

function resolveSafeWorkdir(workdir: string | undefined): { ok: true; cwd?: string } | { ok: false; reason: string } {
  if (!workdir) return { ok: true };
  if (path.posix.isAbsolute(workdir)) {
    const normalized = path.posix.normalize(workdir);
    if (normalized === WORKSPACE_ROOT || normalized.startsWith(`${WORKSPACE_ROOT}/`)) {
      return { ok: true, cwd: normalized };
    }
    return { ok: false, reason: `禁止访问 /workspace 之外的 workdir: ${workdir}` };
  }
  const resolved = path.posix.resolve(WORKSPACE_ROOT, workdir);
  if (resolved !== WORKSPACE_ROOT && !resolved.startsWith(`${WORKSPACE_ROOT}/`)) {
    return { ok: false, reason: `workdir 逃逸出 /workspace: ${workdir}` };
  }
  return { ok: true, cwd: resolved };
}

function validateSandboxLimits(limits: SandboxLimits | undefined): { ok: true; limits: SandboxLimits } | { ok: false; reason: string } {
  if (!limits || typeof limits.cpu !== "number" || limits.cpu <= 0) {
    return { ok: false, reason: "SANDBOX_LIMITS_MISSING: cpu" };
  }
  if (typeof limits.memoryMiB !== "number" || limits.memoryMiB <= 0) {
    return { ok: false, reason: "SANDBOX_LIMITS_MISSING: memoryMiB" };
  }
  if (typeof limits.pidsLimit !== "number" || limits.pidsLimit <= 0) {
    return { ok: false, reason: "SANDBOX_LIMITS_MISSING: pidsLimit" };
  }
  if (limits.capDropAll === false) {
    return { ok: false, reason: "SANDBOX_LIMITS_INSECURE: capDropAll" };
  }
  if (limits.noNewPrivileges === false) {
    return { ok: false, reason: "SANDBOX_LIMITS_INSECURE: noNewPrivileges" };
  }
  return { ok: true, limits };
}

async function runOneCommand(
  host: RuntimeHost,
  blobStore: BlobStore,
  command: DeterministicReplayCommand,
  input: {
    runtimeDigest: string;
    authorizationVerified: boolean;
    defaultTimeoutSec: number;
    cwd?: string;
  },
): Promise<DeterministicRunObservation> {
  const timeoutSec = command.timeout_sec ?? input.defaultTimeoutSec;
  const startedAt = Date.now();
  const result = await host.run(buildShellCommand(command), {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    timeoutMs: Math.max(1, timeoutSec) * 1000,
    idempotent: false,
  });
  const durationMs = Math.max(0, Date.now() - startedAt);
  const stdout = clampStream(result.stdout ?? "");
  const stderr = clampStream(result.stderr ?? "");
  const stored = await persistObservationBlob(blobStore, {
    exitCode: result.exitCode,
    stdout,
    stderr,
  });
  return {
    exit_code: result.exitCode,
    stdout,
    stderr,
    artifact_uri: stored.artifactUri,
    artifact_sha256: stored.sha256,
    observed_sha256: stored.sha256,
    authorization_verified: input.authorizationVerified,
    runtime_digest: input.runtimeDigest,
    duration_ms: durationMs,
  };
}

export interface SandboxDeterministicExecutorDeps {
  runner: SandboxRunner;
  blobStore?: BlobStore;
  defaultTimeoutSec?: number;
}

function validateContext(
  specImageKey: string,
  context: ManagedDeterministicExecutionContext | undefined,
): { ok: true; context: ManagedDeterministicExecutionContext } | { ok: false; reason: string; runtimeDigest: string } {
  if (!context) {
    return {
      ok: false,
      reason: "缺少冻结执行上下文（runtimeImageRef/allowEgress/authorizationVerified），已 fail closed",
      runtimeDigest: "missing",
    };
  }
  const runtimeImageRef = context.runtimeImageRef?.trim() ?? "";
  if (!runtimeImageRef) {
    return {
      ok: false,
      reason: "缺少冻结 runtime_image.image_ref，已 fail closed",
      runtimeDigest: "missing",
    };
  }
  if (context.runtimeImageKey !== specImageKey) {
    return {
      ok: false,
      reason: `冻结镜像 key (${context.runtimeImageKey}) 与 PoC 规范 (${specImageKey}) 不一致，已 fail closed`,
      runtimeDigest: runtimeImageRef,
    };
  }
  if (context.authorizationVerified !== true) {
    return {
      ok: false,
      reason: "冻结目标授权未核验（authorizationVerified !== true），拒绝执行确定性重放",
      runtimeDigest: runtimeImageRef,
    };
  }
  return { ok: true, context };
}

/** 创建基于受管沙箱运行时的生产级 `ManagedDeterministicExecutor`。 */
export function createSandboxManagedDeterministicExecutor(
  deps: SandboxDeterministicExecutorDeps,
): ManagedDeterministicExecutor {
  const defaultTimeoutSec = deps.defaultTimeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC;

  return {
    async execute({ spec, verifierJobId, context }) {
      const checked = validateContext(spec.runtime_image_key, context);
      if (!checked.ok) {
        return {
          attack: buildEmptyDeniedObservation({
            runtimeDigest: checked.runtimeDigest,
            reason: checked.reason,
          }),
          control: spec.control_baseline
            ? buildEmptyDeniedObservation({
              runtimeDigest: checked.runtimeDigest,
              reason: checked.reason,
            })
            : null,
        };
      }

      const validContext = checked.context;
      const unsupportedReason = detectUnsupportedDeterministicOracleSubCapability(spec);
      if (unsupportedReason) {
        throw new DeterministicExecutorUnsupportedError(unsupportedReason);
      }
      const checkedLimits = validateSandboxLimits(validContext.sandboxLimits);
      if (!checkedLimits.ok) {
        return {
          attack: buildEmptyDeniedObservation({
            runtimeDigest: validContext.runtimeImageRef,
            reason: checkedLimits.reason,
          }),
          control: spec.control_baseline
            ? buildEmptyDeniedObservation({
              runtimeDigest: validContext.runtimeImageRef,
              reason: checkedLimits.reason,
            })
            : null,
        };
      }
      const attackWorkdirCheck = resolveSafeWorkdir(spec.replay_command.workdir);
      const controlWorkdirCheck = spec.control_baseline
        ? resolveSafeWorkdir(spec.control_baseline.replay_command.workdir)
        : { ok: true as const };
      if (!attackWorkdirCheck.ok) {
        return {
          attack: buildEmptyDeniedObservation({
            runtimeDigest: validContext.runtimeImageRef,
            reason: attackWorkdirCheck.reason,
          }),
          control: spec.control_baseline
            ? buildEmptyDeniedObservation({
              runtimeDigest: validContext.runtimeImageRef,
              reason: attackWorkdirCheck.reason,
            })
            : null,
        };
      }
      if (!controlWorkdirCheck.ok) {
        return {
          attack: buildEmptyDeniedObservation({
            runtimeDigest: validContext.runtimeImageRef,
            reason: controlWorkdirCheck.reason,
          }),
          control: spec.control_baseline
            ? buildEmptyDeniedObservation({
              runtimeDigest: validContext.runtimeImageRef,
              reason: controlWorkdirCheck.reason,
            })
            : null,
        };
      }

      const sandboxJobId = validContext.verifyJobId?.trim() || verifierJobId;
      const attemptId = validContext.attemptId ?? `det-verify-${verifierJobId}`;
      const blobStore = deps.blobStore ?? getSharedAssetBlobStore();
      const abortController = new AbortController();
      const parentSignal = validContext.signal;
      const onParentAbort = () => abortController.abort();
      if (parentSignal) {
        if (parentSignal.aborted) abortController.abort();
        else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
      const cancellableRunner = deps.runner as SandboxRunner & {
        cancelProvision?: (input: { jobId: string; attemptId: string }) => Promise<void>;
      };
      const unregisterProvision = registerProvisionCancellation(sandboxJobId, {
        attemptId,
        abortController,
        cancelProvision: cancellableRunner.cancelProvision
          ? () => cancellableRunner.cancelProvision!({ jobId: sandboxJobId, attemptId })
          : undefined,
      });

      const provisionTimeoutMs = Math.max(1, validContext.provisionTimeoutSec ?? 120) * 1000;
      if (validContext.beforeProvision && !(await validContext.beforeProvision())) {
        unregisterProvision();
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
        throw new DeterministicExecutorCancelledError("verify_job_not_claimed_or_cancelled");
      }
      const trafficAudit = validContext.trafficAudit
        ?? (validContext.prepareTrafficAudit ? await validContext.prepareTrafficAudit() : undefined);
      let handle: Awaited<ReturnType<SandboxRunner["provision"]>>;
      try {
        handle = await withProvisionTimeout(
          deps.runner.provision({
            jobId: sandboxJobId,
            attemptId,
            image: validContext.runtimeImageRef,
            network: validContext.allowEgress ? "egress" : "none",
            env: {},
            resourceLabels: {
              "deepsonar.job": sandboxJobId,
              "deepsonar.attempt": attemptId,
            },
            ...(validContext.provisionTimeoutSec !== undefined
              ? { provisionTimeoutSec: validContext.provisionTimeoutSec }
              : {}),
            expectedRuntimeImageKey: validContext.runtimeImageKey,
            ...(validContext.expectedContract ? { expectedContract: validContext.expectedContract } : {}),
            ...(validContext.expectedToolsManifestSha256
              ? { expectedToolsManifestSha256: validContext.expectedToolsManifestSha256 }
              : {}),
            ...(validContext.requireRuntimeManual !== undefined
              ? { requireRuntimeManual: validContext.requireRuntimeManual }
              : {}),
            ...(validContext.expectedRuntimeManual !== undefined
              ? { expectedRuntimeManual: validContext.expectedRuntimeManual }
              : {}),
            ...(trafficAudit ? { trafficAudit } : {}),
            signal: abortController.signal,
            limits: checkedLimits.limits,
          }),
          provisionTimeoutMs,
          `deterministic provision 超时（${Math.round(provisionTimeoutMs / 1000)}s）`,
          () => interruptProvision(sandboxJobId, attemptId),
          async (lateHandle) => {
            try {
              await deps.runner.destroy(lateHandle);
            } catch (error) {
              warnSwallowedError("deterministic-verify-executor", "destroy_late_sandbox", error);
            }
          },
        );
      } catch (error) {
        if (validContext.onProvisionFailed) {
          await Promise.resolve(validContext.onProvisionFailed(error)).catch((settleErr) => {
            warnSwallowedError("deterministic-verify-executor", "on_provision_failed", settleErr);
          });
        }
        throw error;
      } finally {
        unregisterProvision();
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
      }

      let destroyed = false;
      try {
        if (validContext.onProvisioned) {
          await validContext.onProvisioned(handle);
        }
        const host = await deps.runner.ensureHost(handle);
        // 先执行阴性对照组（control），再执行触发组（attack），避免攻击副作用污染对照基线。
        const control = spec.control_baseline
          ? await runOneCommand(host, blobStore, spec.control_baseline.replay_command, {
            runtimeDigest: validContext.runtimeImageRef,
            authorizationVerified: validContext.authorizationVerified,
            defaultTimeoutSec,
            ...(controlWorkdirCheck.cwd ? { cwd: controlWorkdirCheck.cwd } : {}),
          })
          : null;
        const attack = await runOneCommand(host, blobStore, spec.replay_command, {
          runtimeDigest: validContext.runtimeImageRef,
          authorizationVerified: validContext.authorizationVerified,
          defaultTimeoutSec,
          ...(attackWorkdirCheck.cwd ? { cwd: attackWorkdirCheck.cwd } : {}),
        });
        return { attack, control };
      } finally {
        if (trafficAudit?.enabled) {
          await drainTrafficAuditAttemptBeforeDestroy(attemptId).catch((error) => {
            warnSwallowedError("deterministic-verify-executor", "drain_traffic_audit_before_destroy", error);
          });
        }
        try {
          await deps.runner.destroy(handle);
          destroyed = true;
        } catch (error) {
          warnSwallowedError("deterministic-verify-executor", "destroy_sandbox", error);
        }
        if (trafficAudit?.enabled) {
          await closeTrafficAuditAttempt(sandboxJobId, attemptId).catch((error) => {
            warnSwallowedError("deterministic-verify-executor", "close_traffic_audit_attempt", error);
          });
        }
        // 仅在 destroy 成功后才清除数据库中的 sandbox_id；失败时保留归属供 Reaper 回收。
        if (destroyed && validContext.onDestroyed) {
          await validContext.onDestroyed(handle);
        }
      }
    },
  };
}

/**
 * 生产启动装配入口：在 `agentMode === "real"` 时向 `verify-deterministic` 注册托管沙箱执行器。
 * 非 real 模式显式置 `null`（绝不伪造 `supports`）。
 */
export function registerProductionDeterministicVerifyExecutor(options?: {
  agentMode?: string;
  runner?: SandboxRunner;
  blobStore?: BlobStore;
}): ManagedDeterministicExecutor | null {
  const mode = options?.agentMode ?? config.runtime.agentMode;
  if (mode !== "real") {
    setManagedDeterministicExecutor(null);
    return null;
  }
  if (!options?.runner) {
    throw new Error("registerProductionDeterministicVerifyExecutor requires options.runner when agentMode=real");
  }
  const executor = createSandboxManagedDeterministicExecutor({
    runner: options.runner,
    ...(options.blobStore ? { blobStore: options.blobStore } : {}),
  });
  setManagedDeterministicExecutor(executor);
  return executor;
}
