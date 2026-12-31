/**
 * 托管确定性 PoC 验证器生产执行器与启动注册（#2056）。
 *
 * 设计边界：
 * 1. 仅使用调度器冻结快照绑定的 `runtimeImageRef`、`allowEgress` 与 `sandboxLimits`，
 *    拒绝任何与 `spec.runtime_image_key` 不匹配的调用，绝不伪造 `authorization_verified`；
 * 2. 所有命令参数经 `shellQuote` 安全转义，无隐式 shell 拼接注入；
 * 3. 单次验证在同一受管沙箱内依次执行触发组与阴性对照组，`finally` 必然销毁沙箱；
 * 4. 仅在 `agentMode === "real"` 时由 `registerProductionDeterministicVerifyExecutor` 注册。
 */
import { createHash } from "node:crypto";
import { shellQuote, type RuntimeHost, type SandboxRunner } from "@deepsonar/runtime-sandbox";
import type { DeterministicReplayCommand, DeterministicRunObservation } from "@deepsonar/shared-types";
import { config } from "./config.js";
import type {
  ManagedDeterministicExecutionContext,
  ManagedDeterministicExecutor,
} from "./deterministic-poc-verifier.js";
import { runner as defaultRunner } from "./runtime.js";
import { warnSwallowedError } from "./safe-error-log.js";
import { setManagedDeterministicExecutor } from "./verify-deterministic.js";

const DEFAULT_COMMAND_TIMEOUT_SEC = 60;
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

function buildEmptyDeniedObservation(input: {
  verifierJobId: string;
  label: "attack" | "control";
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
    artifact_uri: `evidence://deterministic-verify/${input.verifierJobId}/${input.label}.json`,
    artifact_sha256: sha256,
    observed_sha256: sha256,
    authorization_verified: false,
    runtime_digest: input.runtimeDigest,
    duration_ms: 0,
  };
}

async function runOneCommand(
  host: RuntimeHost,
  command: DeterministicReplayCommand,
  input: {
    verifierJobId: string;
    label: "attack" | "control";
    runtimeDigest: string;
    authorizationVerified: boolean;
    defaultTimeoutSec: number;
  },
): Promise<DeterministicRunObservation> {
  const timeoutSec = command.timeout_sec ?? input.defaultTimeoutSec;
  const startedAt = Date.now();
  const result = await host.run(buildShellCommand(command), {
    ...(command.workdir ? { cwd: command.workdir } : {}),
    timeoutMs: Math.max(1, timeoutSec) * 1000,
    idempotent: false,
  });
  const durationMs = Math.max(0, Date.now() - startedAt);
  const stdout = clampStream(result.stdout ?? "");
  const stderr = clampStream(result.stderr ?? "");
  const sha256 = computeObservationSha256({
    exitCode: result.exitCode,
    stdout,
    stderr,
  });
  return {
    exit_code: result.exitCode,
    stdout,
    stderr,
    artifact_uri: `evidence://deterministic-verify/${input.verifierJobId}/${input.label}.json`,
    artifact_sha256: sha256,
    observed_sha256: sha256,
    authorization_verified: input.authorizationVerified,
    runtime_digest: input.runtimeDigest,
    duration_ms: durationMs,
  };
}

export interface SandboxDeterministicExecutorDeps {
  runner: SandboxRunner;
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
            verifierJobId,
            label: "attack",
            runtimeDigest: checked.runtimeDigest,
            reason: checked.reason,
          }),
          control: spec.control_baseline
            ? buildEmptyDeniedObservation({
              verifierJobId,
              label: "control",
              runtimeDigest: checked.runtimeDigest,
              reason: checked.reason,
            })
            : null,
        };
      }

      const validContext = checked.context;
      const attemptId = validContext.attemptId ?? `det-verify-${verifierJobId}`;
      const timeoutSec = Math.max(
        defaultTimeoutSec,
        spec.replay_command.timeout_sec ?? 0,
        spec.control_baseline?.replay_command.timeout_sec ?? 0,
        validContext.sandboxLimits?.timeoutSec ?? 0,
      );

      const handle = await deps.runner.provision({
        jobId: verifierJobId,
        attemptId,
        image: validContext.runtimeImageRef,
        network: validContext.allowEgress ? "egress" : "none",
        env: {},
        provisionTimeoutSec: timeoutSec,
        expectedRuntimeImageKey: validContext.runtimeImageKey,
        ...(validContext.sandboxLimits?.cpus !== undefined || validContext.sandboxLimits?.memoryMb !== undefined
          ? {
            limits: {
              ...(validContext.sandboxLimits.cpus !== undefined ? { cpu: validContext.sandboxLimits.cpus } : {}),
              ...(validContext.sandboxLimits.memoryMb !== undefined ? { memoryMiB: validContext.sandboxLimits.memoryMb } : {}),
            },
          }
          : {}),
      });

      try {
        const host = await deps.runner.ensureHost(handle);
        const attack = await runOneCommand(host, spec.replay_command, {
          verifierJobId,
          label: "attack",
          runtimeDigest: validContext.runtimeImageRef,
          authorizationVerified: validContext.authorizationVerified,
          defaultTimeoutSec,
        });
        const control = spec.control_baseline
          ? await runOneCommand(host, spec.control_baseline.replay_command, {
            verifierJobId,
            label: "control",
            runtimeDigest: validContext.runtimeImageRef,
            authorizationVerified: validContext.authorizationVerified,
            defaultTimeoutSec,
          })
          : null;
        return { attack, control };
      } finally {
        await deps.runner.destroy(handle).catch((error) => {
          warnSwallowedError("deterministic-verify-executor", "destroy_sandbox", error);
        });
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
}): ManagedDeterministicExecutor | null {
  const mode = options?.agentMode ?? config.runtime.agentMode;
  if (mode !== "real") {
    setManagedDeterministicExecutor(null);
    return null;
  }
  const executor = createSandboxManagedDeterministicExecutor({
    runner: options?.runner ?? defaultRunner,
  });
  setManagedDeterministicExecutor(executor);
  return executor;
}
