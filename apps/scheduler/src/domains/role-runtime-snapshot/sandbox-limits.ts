import { normalizeTaskContract, type TaskContract } from "@deepsonar/shared-types";
import type { SandboxLimits } from "@deepsonar/runtime-sandbox";
import { ControlInputError } from "../../control-input.js";
import {
  parseReferenceTarget,
  readLatestTargetAuthorizationGrant,
  readTargetAuthorizationConfig,
  targetAuthorizationRequired,
  targetAuthorizationSnapshot,
  targetBinding,
} from "../target-authorization/index.js";

type NetworkPolicyQuery = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => unknown;

export interface FrozenNetworkPolicy {
  allow_egress: boolean;
}

/**
 * Project-owned resource overrides are deliberately narrower than the full
 * runtime sandbox contract.  Linux capability and privilege settings remain
 * server-owned and are never accepted from RoleConfig input.
 */
export interface SandboxLimitsOverride {
  cpu?: number;
  memoryMiB?: number;
  pidsLimit?: number;
}

/** Runtime images that need outbound target-network access to fetch in-scope source. */
export const CHROME_RUNTIME_IMAGE_KEYS = new Set([
  "deepsonar-chrome-audit",
  "deepsonar-chrome-test",
  "deepsonar-chrome-fuzz",
  "deepsonar-chrome-asan",
]);

/** Chrome 运行镜像在画布未开启 allow_egress=true 时抛出的受控策略错误（#1996）。 */
export class ChromeRuntimeEgressRequiredError extends Error {
  readonly code = "chrome_runtime_egress_required" as const;
  readonly runtimeImageKey: string;

  constructor(runtimeImageKey: string) {
    super(
      `Chrome runtime ${runtimeImageKey} requires canvas network_policy.allow_egress=true`,
    );
    this.name = "ChromeRuntimeEgressRequiredError";
    this.runtimeImageKey = runtimeImageKey;
  }
}

/**
 * Enforce the scheduler-owned network policy for browser runtimes.  Keep this
 * at the snapshot boundary so create/retry/dispatch paths share one rule and
 * never infer policy from Agent or Hub payloads.
 */
export function assertChromeRuntimeEgressAllowed(
  runtimeImageKey: unknown,
  allowEgress: unknown,
): void {
  const key = typeof runtimeImageKey === "string" ? runtimeImageKey : "";
  if (CHROME_RUNTIME_IMAGE_KEYS.has(key) && allowEgress !== true) {
    throw new ChromeRuntimeEgressRequiredError(key);
  }
}

/** Read the immutable canvas target's effective egress bit without trusting
 * arbitrary Job payload metadata. Undefined means the canvas is malformed or
 * not available; browser runtimes fail closed through the shared assertion. */
export function frozenCanvasAllowEgress(target: unknown): boolean | undefined {
  if (!target || typeof target !== "object" || Array.isArray(target))
    return undefined;
  const policy = (target as Record<string, unknown>).network_policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    return undefined;
  const value = (policy as Record<string, unknown>).allow_egress;
  return typeof value === "boolean" ? value : undefined;
}

function snapshotRuntimeImageKey(snapshot: unknown): string | undefined {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
    return undefined;
  const value = snapshot as Record<string, unknown>;
  const runtimeImage = value.runtime_image;
  const imageKey =
    runtimeImage &&
    typeof runtimeImage === "object" &&
    !Array.isArray(runtimeImage)
      ? ((runtimeImage as Record<string, unknown>).image_key ??
        value.runtime_image_key)
      : value.runtime_image_key;
  return typeof imageKey === "string" ? imageKey : undefined;
}

/**
 * Freeze the canvas-owned task policy into the Job snapshot immediately
 * before a Job INSERT.  Payloads, Hub proposals, and mutable project config
 * are intentionally not consulted here.  A missing or malformed canvas
 * policy rejects every new Job so execution can never guess a network mode.
 */
export async function freezeAgentSnapshotNetworkPolicy<T extends object>(
  db: NetworkPolicyQuery,
  canvasId: string | null | undefined,
  snapshot: T,
  options: { trustedTargetAuthorization?: unknown; allowCanvaslessNoEgress?: boolean } = {},
): Promise<T & { network_policy: FrozenNetworkPolicy; task_contract?: TaskContract }> {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error(
      "Job 创建缺少合法的 Agent 运行快照，无法冻结 network_policy.allow_egress",
    );
  }
  if (!canvasId) {
    if (options.allowCanvaslessNoEgress === true) {
      assertChromeRuntimeEgressAllowed(snapshotRuntimeImageKey(snapshot), false);
      const { target_authorization: _ignoredAuthorization, ...untrustedSnapshotFields } = snapshot as T & {
        target_authorization?: unknown;
      };
      return {
        ...(untrustedSnapshotFields as T),
        network_policy: { allow_egress: false },
      };
    }
    throw new Error(
      "Job 创建缺少 canvas_id，无法冻结 network_policy.allow_egress",
    );
  }
  const [canvas] =
    (await db`SELECT project_id, target_json FROM canvases WHERE id = ${canvasId} FOR SHARE`) as Array<{
      project_id?: string;
      target_json?: unknown;
    }>;
  if (!canvas)
    throw new Error(
      `canvas ${canvasId} 不存在，无法冻结 network_policy.allow_egress`,
    );
  let allowEgress = frozenCanvasAllowEgress(canvas.target_json);
  if (typeof allowEgress !== "boolean") {
    throw new Error(
      `canvas ${canvasId} 缺少合法的 network_policy.allow_egress`,
    );
  }
  const rawContract = (canvas.target_json as Record<string, unknown>).task_contract;
  const taskContract = rawContract === undefined ? undefined : normalizeTaskContract(rawContract);
  if (taskContract) allowEgress = allowEgress
    && taskContract.allowed_actions.includes("egress") && !taskContract.forbidden_actions.includes("egress");
  assertChromeRuntimeEgressAllowed(
    snapshotRuntimeImageKey(snapshot),
    allowEgress,
  );
  const { target_authorization: _ignoredAuthorization, ...untrustedSnapshotFields } = snapshot as T & {
    target_authorization?: unknown;
  };
  let authorization: unknown;
  if (taskContract && targetAuthorizationRequired(taskContract)) {
    const projectId = typeof canvas.project_id === "string" ? canvas.project_id : "";
    const content = (canvas.target_json as Record<string, unknown>).content;
    if (!projectId || typeof content !== "string") {
      throw new ControlInputError("target_authorization_grant_invalid", "Canvas is missing the original target authorization binding", "task_contract.identity");
    }
    let config;
    try {
      config = readTargetAuthorizationConfig();
    } catch {
      throw new ControlInputError("target_authorization_grant_invalid", "Target authorization platform configuration is invalid", "task_contract.identity");
    }
    if (!config) throw new ControlInputError("target_authorization_grant_invalid", "Target authorization platform configuration is unavailable", "task_contract.identity");
    const target = parseReferenceTarget(taskContract.targets);
    const identity = taskContract.identity;
    const binding = targetBinding(content, taskContract);
    let candidate = targetAuthorizationSnapshot(options.trustedTargetAuthorization);
    if (options.trustedTargetAuthorization === undefined) {
      const grant = await readLatestTargetAuthorizationGrant(db, projectId, canvasId);
      candidate = grant?.snapshot;
    }
    if (!candidate
      || candidate.authority_id !== config.authorityId
      || candidate.adapter !== config.adapter
      || JSON.stringify(candidate.requested_actions) !== JSON.stringify(config.requestedActions)
      || candidate.project_id !== projectId
      || candidate.config_identity !== config.configIdentity
      || candidate.content_sha256 !== binding.content_sha256
      || candidate.task_contract_sha256 !== binding.task_contract_sha256
      || candidate.revision !== binding.revision
      || !target
      || candidate.target_id !== target.targetId
      || candidate.tenant !== identity?.tenant
      || candidate.role !== identity?.role
      || candidate.resource !== identity?.resource) {
      throw new ControlInputError("target_authorization_grant_invalid", "Target authorization grant is missing or does not match the authoritative Canvas", "task_contract.identity");
    }
    authorization = candidate;
  }
  return {
    ...untrustedSnapshotFields,
    network_policy: { allow_egress: allowEgress },
    ...(taskContract ? { task_contract: taskContract } : {}),
    ...(authorization ? { target_authorization: authorization } : {}),
  } as unknown as T & { network_policy: FrozenNetworkPolicy; task_contract?: TaskContract };
}

/** Read only the immutable network policy embedded in a Job snapshot; undefined when absent. */
export function frozenSnapshotAllowEgress(
  snapshot: unknown,
): boolean | undefined {
  const value =
    snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>).network_policy
      : undefined;
  const allowEgress =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>).allow_egress
      : undefined;
  return typeof allowEgress === "boolean" ? allowEgress : undefined;
}

/** 同一读取，但缺失视为硬错误：执行期不允许猜网络模式。 */
export function requireFrozenSnapshotAllowEgress(
  snapshot: unknown,
  jobId?: string,
): boolean {
  const allowEgress = frozenSnapshotAllowEgress(snapshot);
  if (allowEgress === undefined) {
    throw new Error(
      `${jobId ? `job ${jobId}` : "Job"} 缺少冻结的 network_policy.allow_egress`,
    );
  }
  return allowEgress;
}

export type EffectiveSandboxLimits = Required<SandboxLimits>;
export type PlatformSandboxResourceLimits = Pick<
  EffectiveSandboxLimits,
  "cpu" | "memoryMiB" | "pidsLimit"
>;
export type PlatformSandboxEnvConfig = {
  defaults: EffectiveSandboxLimits;
  max: PlatformSandboxResourceLimits;
  errors: string[];
};

export const SANDBOX_LIMIT_BOUNDS = Object.freeze({
  cpu: Object.freeze({ min: 0.25, max: 64 }),
  memoryMiB: Object.freeze({ min: 256, max: 131_072 }),
  pidsLimit: Object.freeze({ min: 64, max: 32_768 }),
});

const SERVER_DEFAULTS: EffectiveSandboxLimits = Object.freeze({
  cpu: 2,
  memoryMiB: 2_048,
  pidsLimit: 512,
  capDropAll: true,
  noNewPrivileges: true,
});

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validCpu(value: unknown): value is number {
  return (
    finiteNumber(value) &&
    value >= SANDBOX_LIMIT_BOUNDS.cpu.min &&
    value <= SANDBOX_LIMIT_BOUNDS.cpu.max
  );
}

function validPositiveInteger(
  value: unknown,
  bounds: { min: number; max: number },
): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= bounds.min &&
    (value as number) <= bounds.max
  );
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return !/^(0|false|no|off)$/i.test(raw.trim());
}

/**
 * Parse platform sandbox default limits (`DEEPSONAR_SANDBOX_*`) and platform
 * hard ceiling (`DEEPSONAR_SANDBOX_MAX_*`) with fail-closed startup checks
 * (#1534):
 * - When `DEEPSONAR_SANDBOX_MAX_*` is omitted, ceiling equals the parsed
 *   platform default so existing `.env` files never silently widen caps.
 * - Every explicit value must fall within `SANDBOX_LIMIT_BOUNDS` and satisfy
 *   `default <= max`.
 */
export function parsePlatformSandboxLimitsEnv(
  env: Record<string, string | undefined>,
  options?: { throwOnError?: boolean },
): PlatformSandboxEnvConfig {
  const errors: string[] = [];
  const messages: string[] = [];
  const fail = (key: string, message: string) => {
    if (!errors.includes(key)) errors.push(key);
    messages.push(message);
  };
  const parseDim = (
    key: string,
    fallback: number,
    validate: (candidate: unknown) => candidate is number,
    rangeDesc: string,
  ): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw.trim());
    if (!validate(value)) {
      fail(key, `[config] ${key} must be ${rangeDesc}`);
      return fallback;
    }
    return value;
  };
  const cpu = parseDim(
    "DEEPSONAR_SANDBOX_CPU",
    SERVER_DEFAULTS.cpu,
    validCpu,
    `a number between ${SANDBOX_LIMIT_BOUNDS.cpu.min} and ${SANDBOX_LIMIT_BOUNDS.cpu.max}`,
  );
  const memoryMiB = parseDim(
    "DEEPSONAR_SANDBOX_MEMORY_MIB",
    SERVER_DEFAULTS.memoryMiB,
    (value) => validPositiveInteger(value, SANDBOX_LIMIT_BOUNDS.memoryMiB),
    `an integer between ${SANDBOX_LIMIT_BOUNDS.memoryMiB.min} and ${SANDBOX_LIMIT_BOUNDS.memoryMiB.max}`,
  );
  const pidsLimit = parseDim(
    "DEEPSONAR_SANDBOX_PIDS",
    SERVER_DEFAULTS.pidsLimit,
    (value) => validPositiveInteger(value, SANDBOX_LIMIT_BOUNDS.pidsLimit),
    `an integer between ${SANDBOX_LIMIT_BOUNDS.pidsLimit.min} and ${SANDBOX_LIMIT_BOUNDS.pidsLimit.max}`,
  );
  const maxCpu = parseDim(
    "DEEPSONAR_SANDBOX_MAX_CPU",
    cpu,
    validCpu,
    `a number between ${SANDBOX_LIMIT_BOUNDS.cpu.min} and ${SANDBOX_LIMIT_BOUNDS.cpu.max}`,
  );
  const maxMemoryMiB = parseDim(
    "DEEPSONAR_SANDBOX_MAX_MEMORY_MIB",
    memoryMiB,
    (value) => validPositiveInteger(value, SANDBOX_LIMIT_BOUNDS.memoryMiB),
    `an integer between ${SANDBOX_LIMIT_BOUNDS.memoryMiB.min} and ${SANDBOX_LIMIT_BOUNDS.memoryMiB.max}`,
  );
  const maxPidsLimit = parseDim(
    "DEEPSONAR_SANDBOX_MAX_PIDS",
    pidsLimit,
    (value) => validPositiveInteger(value, SANDBOX_LIMIT_BOUNDS.pidsLimit),
    `an integer between ${SANDBOX_LIMIT_BOUNDS.pidsLimit.min} and ${SANDBOX_LIMIT_BOUNDS.pidsLimit.max}`,
  );
  if (cpu > maxCpu) {
    fail("DEEPSONAR_SANDBOX_MAX_CPU", `[config] DEEPSONAR_SANDBOX_CPU (${cpu}) must be <= DEEPSONAR_SANDBOX_MAX_CPU (${maxCpu})`);
  }
  if (memoryMiB > maxMemoryMiB) {
    fail("DEEPSONAR_SANDBOX_MAX_MEMORY_MIB", `[config] DEEPSONAR_SANDBOX_MEMORY_MIB (${memoryMiB}) must be <= DEEPSONAR_SANDBOX_MAX_MEMORY_MIB (${maxMemoryMiB})`);
  }
  if (pidsLimit > maxPidsLimit) {
    fail("DEEPSONAR_SANDBOX_MAX_PIDS", `[config] DEEPSONAR_SANDBOX_PIDS (${pidsLimit}) must be <= DEEPSONAR_SANDBOX_MAX_PIDS (${maxPidsLimit})`);
  }
  if (errors.length > 0 && options?.throwOnError) {
    throw new Error(messages[0]);
  }
  return {
    defaults: {
      cpu,
      memoryMiB,
      pidsLimit,
      capDropAll: parseBoolEnv(env.DEEPSONAR_SANDBOX_CAP_DROP_ALL, SERVER_DEFAULTS.capDropAll),
      noNewPrivileges: parseBoolEnv(env.DEEPSONAR_SANDBOX_NO_NEW_PRIVILEGES, SERVER_DEFAULTS.noNewPrivileges),
    },
    max: {
      cpu: maxCpu,
      memoryMiB: maxMemoryMiB,
      pidsLimit: maxPidsLimit,
    },
    errors,
  };
}

/**
 * Validate a RoleConfig JSONB override. Unknown keys and server-governed
 * capability flags are rejected rather than silently discarded.
 */
export function parseSandboxLimitsOverride(
  value: unknown,
): SandboxLimitsOverride {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("sandbox_limits must be an object");
  }
  const input = value as Record<string, unknown>;
  const allowed = new Set(["cpu", "memoryMiB", "pidsLimit"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new Error(`sandbox_limits contains unsupported field: ${key}`);
    }
  }
  if (input.cpu !== undefined && !validCpu(input.cpu)) {
    throw new Error(
      `sandbox_limits.cpu must be between ${SANDBOX_LIMIT_BOUNDS.cpu.min} and ${SANDBOX_LIMIT_BOUNDS.cpu.max}`,
    );
  }
  if (
    input.memoryMiB !== undefined &&
    !validPositiveInteger(input.memoryMiB, SANDBOX_LIMIT_BOUNDS.memoryMiB)
  ) {
    throw new Error(
      `sandbox_limits.memoryMiB must be an integer between ${SANDBOX_LIMIT_BOUNDS.memoryMiB.min} and ${SANDBOX_LIMIT_BOUNDS.memoryMiB.max}`,
    );
  }
  if (
    input.pidsLimit !== undefined &&
    !validPositiveInteger(input.pidsLimit, SANDBOX_LIMIT_BOUNDS.pidsLimit)
  ) {
    throw new Error(
      `sandbox_limits.pidsLimit must be an integer between ${SANDBOX_LIMIT_BOUNDS.pidsLimit.min} and ${SANDBOX_LIMIT_BOUNDS.pidsLimit.max}`,
    );
  }
  return {
    ...(input.cpu === undefined ? {} : { cpu: input.cpu }),
    ...(input.memoryMiB === undefined ? {} : { memoryMiB: input.memoryMiB }),
    ...(input.pidsLimit === undefined ? {} : { pidsLimit: input.pidsLimit }),
  };
}

function boundedServerNumber(
  value: unknown,
  fallback: number,
  validate: (candidate: unknown) => candidate is number,
): number {
  return validate(value) ? value : fallback;
}

/**
 * Platform resource ceiling from env/config. Static SANDBOX_LIMIT_BOUNDS remain
 * the absolute parse ceiling; projects may only tighten at or below this floor.
 */
export function platformSandboxResourceCeiling(
  serverDefaults: SandboxLimits | null | undefined,
): Pick<EffectiveSandboxLimits, "cpu" | "memoryMiB" | "pidsLimit"> {
  const defaults = serverDefaults ?? {};
  return {
    cpu: boundedServerNumber(defaults.cpu, SERVER_DEFAULTS.cpu, validCpu),
    memoryMiB: boundedServerNumber(
      defaults.memoryMiB,
      SERVER_DEFAULTS.memoryMiB,
      (value) => validPositiveInteger(value, SANDBOX_LIMIT_BOUNDS.memoryMiB),
    ),
    pidsLimit: boundedServerNumber(
      defaults.pidsLimit,
      SERVER_DEFAULTS.pidsLimit,
      (value) => validPositiveInteger(value, SANDBOX_LIMIT_BOUNDS.pidsLimit),
    ),
  };
}

export const SANDBOX_LIMITS_EXCEED_PLATFORM = "SANDBOX_LIMITS_EXCEED_PLATFORM" as const;

/**
 * True when any project override dimension exceeds the platform env default.
 * Used by RoleConfig PUT and transfer import clamp paths (#697).
 */
export function sandboxLimitsExceedPlatform(
  override: SandboxLimitsOverride,
  serverDefaults: SandboxLimits | null | undefined,
): boolean {
  const ceiling = platformSandboxResourceCeiling(serverDefaults);
  if (override.cpu !== undefined && override.cpu > ceiling.cpu) return true;
  if (override.memoryMiB !== undefined && override.memoryMiB > ceiling.memoryMiB) return true;
  if (override.pidsLimit !== undefined && override.pidsLimit > ceiling.pidsLimit) return true;
  return false;
}

/**
 * Clamp project overrides to the platform ceiling (idempotent). Dimensions
 * omitted stay omitted; only explicit raises are pressed down.
 */
export function clampSandboxLimitsOverrideToPlatform(
  override: SandboxLimitsOverride,
  serverDefaults: SandboxLimits | null | undefined,
): { clamped: SandboxLimitsOverride; changed: boolean } {
  const ceiling = platformSandboxResourceCeiling(serverDefaults);
  const clamped: SandboxLimitsOverride = { ...override };
  let changed = false;
  if (clamped.cpu !== undefined && clamped.cpu > ceiling.cpu) {
    clamped.cpu = ceiling.cpu;
    changed = true;
  }
  if (clamped.memoryMiB !== undefined && clamped.memoryMiB > ceiling.memoryMiB) {
    clamped.memoryMiB = ceiling.memoryMiB;
    changed = true;
  }
  if (clamped.pidsLimit !== undefined && clamped.pidsLimit > ceiling.pidsLimit) {
    clamped.pidsLimit = ceiling.pidsLimit;
    changed = true;
  }
  return { clamped, changed };
}

/**
 * Merge optional project/global overrides against platform defaults and hard
 * ceiling (per-dimension `min(project ?? global ?? default, ceiling)`), and
 * return the complete runtime contract consumed by Dispatcher (#697 / #1534).
 * Capability flags (`capDropAll`, `noNewPrivileges`) remain server-owned.
 */
export function resolveEffectiveSandboxLimits(
  override: unknown,
  serverDefaults: SandboxLimits | null | undefined,
  options?: {
    ceiling?: SandboxLimits | null | undefined;
    globalOverride?: unknown;
  },
): EffectiveSandboxLimits {
  const parsedProject = parseSandboxLimitsOverride(override);
  const parsedGlobal = parseSandboxLimitsOverride(options?.globalOverride);
  const defaultsInput = serverDefaults ?? {};
  const defaults = platformSandboxResourceCeiling(serverDefaults);
  const ceiling = options?.ceiling
    ? platformSandboxResourceCeiling(options.ceiling)
    : defaults;
  const pick = (dim: keyof PlatformSandboxResourceLimits): number => {
    const requested = parsedProject[dim] ?? parsedGlobal[dim] ?? defaults[dim];
    return Math.min(requested, ceiling[dim]);
  };
  return {
    cpu: pick("cpu"),
    memoryMiB: pick("memoryMiB"),
    pidsLimit: pick("pidsLimit"),
    capDropAll: defaultsInput.capDropAll ?? SERVER_DEFAULTS.capDropAll,
    noNewPrivileges:
      defaultsInput.noNewPrivileges ?? SERVER_DEFAULTS.noNewPrivileges,
  };
}
