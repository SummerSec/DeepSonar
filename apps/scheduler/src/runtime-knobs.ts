import { PI_RPC_CHUNK_BYTES_DEFAULT, PI_RPC_CHUNK_MIN_BYTES, PI_RPC_HARD_MAX_BYTES, piRpcMaxEventBytes, type PiRpcLimits } from "@deepsonar/runtime-sandbox";
import { z } from "zod";
import { config } from "./config.js";
import { resolveJobStallSec, resolveJobShellCommandTimeoutSec } from "./domains/job-lifecycle/stall-policy.js";

/** Precedence for batch-1 runtime knobs: job > role > project > platform > env bootstrap. */
export const RUNTIME_KNOB_SOURCES = ["job", "role", "project", "platform", "env"] as const;
export type RuntimeKnobSource = (typeof RUNTIME_KNOB_SOURCES)[number];

export const RUNTIME_KNOB_BOUNDS = Object.freeze({
  stallSec: { min: 0, max: 172_800 },
  jobTokenMaxRequests: { min: 0, max: 1_000_000 },
  timeoutSec: { min: 60, max: 172_800 },
  provisionTimeoutSec: { min: 30, max: 7_200 },
  shellCommandTimeoutSec: { min: 10, max: 10_800 },
});

/** Job 创建覆盖可短于角色/平台默认（测试与短任务）；上限与平台一致。 */
export const JOB_TIMEOUT_BOUNDS = Object.freeze({ min: 1, max: 172_800 });

export interface RuntimeKnobOverride {
  stallSec?: number | null;
  jobTokenMaxRequests?: number | null;
  timeoutSec?: number | null;
  shellCommandTimeoutSec?: number | null;
}

export interface RuntimeKnobLayer {
  stallSec?: number | null;
  jobTokenMaxRequests?: number | null;
  auditTimeoutSec?: number | null;
  verifyTimeoutSec?: number | null;
  provisionTimeoutSec?: number | null;
  shellCommandTimeoutSec?: number | null;
}

export interface ResolvedRuntimeKnobs {
  stallSec: number;
  jobTokenMaxRequests: number;
  timeoutSec: number;
  provisionTimeoutSec: number;
  shellCommandTimeoutSec: number;
  sources: {
    stallSec: RuntimeKnobSource;
    jobTokenMaxRequests: RuntimeKnobSource;
    timeoutSec: RuntimeKnobSource;
    provisionTimeoutSec: RuntimeKnobSource;
    shellCommandTimeoutSec: RuntimeKnobSource;
  };
}

/** Kernel-owned maximum recovery grant (100 total attempts = 99 retries, aligned with #1476). */
export const GATEWAY_MODEL_RECOVERY_LIMIT = 99;

const DEFAULT_MODEL_RETRY_MAX_ATTEMPTS = 30;
const MODEL_RETRY_MAX_ATTEMPTS_CAP = 100;

/**
 * Resolve default `gateway_model_retries` from raw env string, aligned with
 * `packages/runtime-sandbox/src/model-retry-policy.ts`:
 * integers 0..100; blank/invalid/out-of-range fall back to 30 attempts (29 retries);
 * "0" and "1" both freeze to 0 retries (never emits NaN or out-of-range values).
 */
export function resolveDefaultGatewayModelRetries(
  raw: string | undefined = config.gateway.modelRetryMaxAttempts,
): number {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const parsed = trimmed === "" ? DEFAULT_MODEL_RETRY_MAX_ATTEMPTS : Number(trimmed);
  const attempts = Number.isInteger(parsed) && parsed >= 0 && parsed <= MODEL_RETRY_MAX_ATTEMPTS_CAP
    ? parsed
    : DEFAULT_MODEL_RETRY_MAX_ATTEMPTS;
  return Math.min(GATEWAY_MODEL_RECOVERY_LIMIT, Math.max(0, attempts - 1));
}

/** Resolve sandbox `DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS` from frozen snapshot `gateway_model_retries`. */
export function resolveSandboxModelRetryMaxAttempts(frozenRetries: unknown): string {
  if (
    typeof frozenRetries === "number"
    && Number.isSafeInteger(frozenRetries)
    && frozenRetries >= 0
    && frozenRetries <= GATEWAY_MODEL_RECOVERY_LIMIT
  ) {
    return String(frozenRetries + 1);
  }
  // Historical snapshots missing the grant receive "1" (0 retries), matching Gateway admission.
  return "1";
}

const piRpcSchema = z.object({
  rpc_chunking: z.boolean(),
  rpc_chunk_bytes: z.number().int().min(PI_RPC_CHUNK_MIN_BYTES).max(PI_RPC_CHUNK_BYTES_DEFAULT),
  rpc_max_event_bytes: z.number().int().min(1024 * 1024).max(PI_RPC_HARD_MAX_BYTES),
});

/** 只有创建 Job 时读取环境。显式关闭也要冻结，恢复时不得重新取默认值。 */
function freezePiRpcLimits(env: NodeJS.ProcessEnv): PiRpcLimits {
  const enabled = env.DEEPSONAR_PI_RPC_CHUNKING?.trim().toLowerCase() ?? "";
  const bytes = env.DEEPSONAR_PI_RPC_CHUNK_BYTES?.trim();
  if (!["", "1", "true", "on", "0", "false", "off"].includes(enabled)) throw new Error("PI_RPC_CHUNKING_INVALID");
  if (bytes && !/^\d+$/u.test(bytes)) throw new Error("PI_RPC_CHUNK_SIZE_INVALID");
  const parsed = piRpcSchema.safeParse({
    rpc_chunking: !["0", "false", "off"].includes(enabled),
    rpc_chunk_bytes: bytes ? Number(bytes) : PI_RPC_CHUNK_BYTES_DEFAULT,
    rpc_max_event_bytes: piRpcMaxEventBytes(env),
  });
  if (!parsed.success) throw new Error("PI_RPC_CHUNK_SIZE_INVALID");
  return parsed.data;
}

/** 历史快照没有分片授权。只要出现任一字段，就必须整组有效。 */
function parsePiRpcLimits(value: unknown) {
  if (value && typeof value === "object" && Object.keys(piRpcSchema.shape).some(key => Object.hasOwn(value, key))) {
    return piRpcSchema.safeParse(value);
  }
}

export function frozenPiRpcLimits(knobs: unknown): PiRpcLimits | undefined {
  const result = parsePiRpcLimits(knobs);
  if (result && !result.success) throw new Error("PI_RPC_FROZEN_LIMITS_INVALID");
  return result?.data;
}

/** Frozen onto `agent_snapshot_json.runtime_knobs` so the next Job sees current DB values. */
export interface FrozenRuntimeKnobs extends Partial<PiRpcLimits> {
  gateway_model_retries?: number;
  stall_sec: number;
  job_token_max_requests: number;
  timeout_sec: number;
  provision_timeout_sec: number;
  shell_command_timeout_sec?: number;
  sources: ResolvedRuntimeKnobs["sources"];
}

export function envRuntimeKnobDefaults(): {
  stallSec: number;
  jobTokenMaxRequests: number;
  auditTimeoutSec: number;
  verifyTimeoutSec: number;
  provisionTimeoutSec: number;
  shellCommandTimeoutSec: number;
} {
  return {
    stallSec: config.timeouts.stallSec,
    jobTokenMaxRequests: config.gateway.maxRequests,
    auditTimeoutSec: config.timeouts.auditSec,
    verifyTimeoutSec: config.timeouts.verifySec,
    provisionTimeoutSec: config.timeouts.provisionSec,
    shellCommandTimeoutSec: config.timeouts.shellCommandTimeoutSec,
  };
}

export function asBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function parseOptionalBoundedInt(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

export function parseRuntimeKnobLayer(value: unknown): RuntimeKnobLayer {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const stallSec = parseOptionalBoundedInt(raw.stallSec, RUNTIME_KNOB_BOUNDS.stallSec.min, RUNTIME_KNOB_BOUNDS.stallSec.max);
  const jobTokenMaxRequests = parseOptionalBoundedInt(
    raw.jobTokenMaxRequests,
    RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.min,
    RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.max,
  );
  const auditTimeoutSec = parseOptionalBoundedInt(raw.auditTimeoutSec, RUNTIME_KNOB_BOUNDS.timeoutSec.min, RUNTIME_KNOB_BOUNDS.timeoutSec.max);
  const verifyTimeoutSec = parseOptionalBoundedInt(raw.verifyTimeoutSec, RUNTIME_KNOB_BOUNDS.timeoutSec.min, RUNTIME_KNOB_BOUNDS.timeoutSec.max);
  const provisionTimeoutSec = parseOptionalBoundedInt(
    raw.provisionTimeoutSec,
    RUNTIME_KNOB_BOUNDS.provisionTimeoutSec.min,
    RUNTIME_KNOB_BOUNDS.provisionTimeoutSec.max,
  );
  const shellCommandTimeoutSec = parseOptionalBoundedInt(
    raw.shellCommandTimeoutSec,
    RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.min,
    RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.max,
  );
  return {
    ...(stallSec === undefined ? {} : { stallSec }),
    ...(jobTokenMaxRequests === undefined ? {} : { jobTokenMaxRequests }),
    ...(auditTimeoutSec === undefined ? {} : { auditTimeoutSec }),
    ...(verifyTimeoutSec === undefined ? {} : { verifyTimeoutSec }),
    ...(provisionTimeoutSec === undefined ? {} : { provisionTimeoutSec }),
    ...(shellCommandTimeoutSec === undefined ? {} : { shellCommandTimeoutSec }),
  };
}

const ROLE_KNOB_WRITE_KEYS = new Set(["stallSec", "jobTokenMaxRequests", "timeoutSec", "shellCommandTimeoutSec"]);
const ROLE_KNOB_SNAKE_KEYS: Record<string, keyof RuntimeKnobOverride> = {
  stall_sec: "stallSec",
  job_token_max_requests: "jobTokenMaxRequests",
  timeout_sec: "timeoutSec",
  shell_command_timeout_sec: "shellCommandTimeoutSec",
};

export function validateRuntimeKnobOverride(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return "runtime_knobs 必须是对象";
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key in ROLE_KNOB_SNAKE_KEYS) return `runtime_knobs 已删除 snake_case 别名 ${key}，请使用 ${ROLE_KNOB_SNAKE_KEYS[key]}`;
    if (!ROLE_KNOB_WRITE_KEYS.has(key)) return `runtime_knobs 包含不支持的字段: ${key}`;
  }
  const parsed = parseRuntimeKnobOverride(raw);
  if (hasInvalidOptionalInt(raw, ["stallSec", "stall_sec"], parsed.stallSec)) {
    return `stallSec 必须是 ${RUNTIME_KNOB_BOUNDS.stallSec.min}-${RUNTIME_KNOB_BOUNDS.stallSec.max} 的整数（0 关闭）`;
  }
  if (hasInvalidOptionalInt(raw, ["jobTokenMaxRequests", "job_token_max_requests"], parsed.jobTokenMaxRequests)) {
    return `jobTokenMaxRequests 必须是 ${RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.min}-${RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.max} 的整数（0 不限制）`;
  }
  if (hasInvalidOptionalInt(raw, ["timeoutSec", "timeout_sec"], parsed.timeoutSec)) {
    return `timeoutSec 必须是 ${RUNTIME_KNOB_BOUNDS.timeoutSec.min}-${RUNTIME_KNOB_BOUNDS.timeoutSec.max} 的整数`;
  }
  if (hasInvalidOptionalInt(raw, ["shellCommandTimeoutSec", "shell_command_timeout_sec"], parsed.shellCommandTimeoutSec)) {
    return `shellCommandTimeoutSec 必须是 ${RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.min}-${RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.max} 的整数`;
  }
  return null;
}

function hasInvalidOptionalInt(raw: Record<string, unknown>, keys: string[], parsed: number | null | undefined): boolean {
  const present = keys.find((key) => Object.prototype.hasOwnProperty.call(raw, key));
  if (!present) return false;
  return raw[present] !== null && parsed === undefined;
}

export function canonicalizeRoleRuntimeKnobsJson(value: unknown): { next: Record<string, unknown>; changed: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { next: {}, changed: Boolean(value) };
  const raw = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  let changed = false;
  for (const [key, item] of Object.entries(raw)) {
    const canonical = ROLE_KNOB_SNAKE_KEYS[key] ?? (ROLE_KNOB_WRITE_KEYS.has(key) ? key : null);
    if (!canonical) {
      changed = true;
      continue;
    }
    if (canonical !== key) changed = true;
    if (next[canonical] === undefined) next[canonical] = item;
  }
  return { next, changed };
}

export function parseRuntimeKnobOverride(
  value: unknown,
  timeoutBounds: { min: number; max: number } = RUNTIME_KNOB_BOUNDS.timeoutSec,
): RuntimeKnobOverride {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = canonicalizeRoleRuntimeKnobsJson(value).next;
  const stallSec = parseOptionalBoundedInt(raw.stallSec, RUNTIME_KNOB_BOUNDS.stallSec.min, RUNTIME_KNOB_BOUNDS.stallSec.max);
  const jobTokenMaxRequests = parseOptionalBoundedInt(
    raw.jobTokenMaxRequests,
    RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.min,
    RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.max,
  );
  const timeoutSec = parseOptionalBoundedInt(
    raw.timeoutSec,
    timeoutBounds.min,
    timeoutBounds.max,
  );
  const shellCommandTimeoutSec = parseOptionalBoundedInt(
    raw.shellCommandTimeoutSec,
    RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.min,
    RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.max,
  );
  return {
    ...(stallSec === undefined ? {} : { stallSec }),
    ...(jobTokenMaxRequests === undefined ? {} : { jobTokenMaxRequests }),
    ...(timeoutSec === undefined ? {} : { timeoutSec }),
    ...(shellCommandTimeoutSec === undefined ? {} : { shellCommandTimeoutSec }),
  };
}

function pickLayerValue(
  layers: Array<{ value: number | null | undefined; source: RuntimeKnobSource }>,
  fallback: number,
  fallbackSource: RuntimeKnobSource,
): { value: number; source: RuntimeKnobSource } {
  for (const layer of layers) {
    if (typeof layer.value === "number" && Number.isInteger(layer.value)) {
      return { value: layer.value, source: layer.source };
    }
  }
  return { value: fallback, source: fallbackSource };
}

export function defaultTimeoutForJobType(jobType: string, layer: RuntimeKnobLayer): number | undefined {
  const verify = jobType === "verify_finding" || jobType === "verify";
  return verify ? layer.verifyTimeoutSec ?? undefined : layer.auditTimeoutSec ?? undefined;
}

/**
 * Tighten a lower-layer knob against a platform/global ceiling (#697 / DESIGN §8).
 *
 * For stallSec / jobTokenMaxRequests: **0 means unlimited / disabled**. Unlimited is the
 * widest setting, so a project/role `0` cannot widen a finite platform ceiling — it is
 * clamped back to the ceiling. A finite override under an unlimited (0) ceiling is a
 * valid tighten. Timeout has no unlimited-zero semantics (min bound ≥ 1 or 60).
 */
export function tightenRuntimeKnobValue(
  override: number | null | undefined,
  ceiling: number | null | undefined,
  opts: { zeroIsUnlimited: boolean },
): number | undefined {
  // Absent override does not invent a value — callers that want "inherit ceiling"
  // (RoleConfig merge) use `override ?? ceiling` themselves.
  if (override === undefined || override === null) return undefined;
  if (ceiling === undefined || ceiling === null) return override;
  if (opts.zeroIsUnlimited) {
    if (ceiling === 0) return override; // platform unlimited: finite override tightens
    if (override === 0) return ceiling; // project unlimited would widen
    return Math.min(override, ceiling);
  }
  return Math.min(override, ceiling);
}

/**
 * Resolve batch-1 knobs. Precedence remains Job > role > project > platform > env, but
 * role/project layers are clamped to the platform/env ceiling (项目只能收紧, #697).
 * Chrome image floors still raise stall unless the winning value is 0 (disabled).
 * Job-layer overrides are not clamped (per-Job intent).
 */
export function resolveRuntimeKnobs(input: {
  job?: RuntimeKnobOverride;
  role?: RuntimeKnobOverride;
  project?: RuntimeKnobLayer;
  platform?: RuntimeKnobLayer;
  env?: RuntimeKnobLayer;
  jobType: string;
  imageKey?: string | null;
}): ResolvedRuntimeKnobs {
  const envDefaults = envRuntimeKnobDefaults();
  const envLayer = parseRuntimeKnobLayer(input.env);
  const env = {
    stallSec: envLayer.stallSec ?? envDefaults.stallSec,
    jobTokenMaxRequests: envLayer.jobTokenMaxRequests ?? envDefaults.jobTokenMaxRequests,
    auditTimeoutSec: envLayer.auditTimeoutSec ?? envDefaults.auditTimeoutSec,
    verifyTimeoutSec: envLayer.verifyTimeoutSec ?? envDefaults.verifyTimeoutSec,
    provisionTimeoutSec: envLayer.provisionTimeoutSec ?? envDefaults.provisionTimeoutSec,
    shellCommandTimeoutSec: envLayer.shellCommandTimeoutSec ?? envDefaults.shellCommandTimeoutSec,
  };
  const job = parseRuntimeKnobOverride(input.job, JOB_TIMEOUT_BOUNDS);
  const role = parseRuntimeKnobOverride(input.role);
  const project = parseRuntimeKnobLayer(input.project);
  const platform = parseRuntimeKnobLayer(input.platform);

  const stallCeiling = typeof platform.stallSec === "number" ? platform.stallSec : env.stallSec;
  const requestsCeiling = typeof platform.jobTokenMaxRequests === "number"
    ? platform.jobTokenMaxRequests
    : env.jobTokenMaxRequests;
  const timeoutCeiling = defaultTimeoutForJobType(input.jobType, platform)
    ?? defaultTimeoutForJobType(input.jobType, env)
    ?? env.auditTimeoutSec;
  const shellCommandTimeoutCeiling = typeof platform.shellCommandTimeoutSec === "number"
    ? platform.shellCommandTimeoutSec
    : env.shellCommandTimeoutSec;

  const roleStall = tightenRuntimeKnobValue(role.stallSec, stallCeiling, { zeroIsUnlimited: true });
  const projectStall = tightenRuntimeKnobValue(project.stallSec, stallCeiling, { zeroIsUnlimited: true });
  const roleRequests = tightenRuntimeKnobValue(role.jobTokenMaxRequests, requestsCeiling, { zeroIsUnlimited: true });
  const projectRequests = tightenRuntimeKnobValue(project.jobTokenMaxRequests, requestsCeiling, { zeroIsUnlimited: true });
  const roleTimeout = tightenRuntimeKnobValue(role.timeoutSec, timeoutCeiling, { zeroIsUnlimited: false });
  const projectTimeout = tightenRuntimeKnobValue(
    defaultTimeoutForJobType(input.jobType, project),
    timeoutCeiling,
    { zeroIsUnlimited: false },
  );
  const roleShellCommandTimeout = tightenRuntimeKnobValue(role.shellCommandTimeoutSec, shellCommandTimeoutCeiling, { zeroIsUnlimited: false });
  const projectShellCommandTimeout = tightenRuntimeKnobValue(project.shellCommandTimeoutSec, shellCommandTimeoutCeiling, { zeroIsUnlimited: false });

  const stall = pickLayerValue(
    [
      { value: job.stallSec, source: "job" },
      { value: roleStall, source: "role" },
      { value: projectStall, source: "project" },
      { value: platform.stallSec, source: "platform" },
    ],
    env.stallSec,
    "env",
  );
  const requests = pickLayerValue(
    [
      { value: job.jobTokenMaxRequests, source: "job" },
      { value: roleRequests, source: "role" },
      { value: projectRequests, source: "project" },
      { value: platform.jobTokenMaxRequests, source: "platform" },
    ],
    env.jobTokenMaxRequests,
    "env",
  );
  const timeout = pickLayerValue(
    [
      { value: job.timeoutSec, source: "job" },
      { value: roleTimeout, source: "role" },
      { value: projectTimeout, source: "project" },
      { value: defaultTimeoutForJobType(input.jobType, platform), source: "platform" },
    ],
    defaultTimeoutForJobType(input.jobType, env) ?? env.auditTimeoutSec,
    "env",
  );
  const provision = pickLayerValue(
    [{ value: platform.provisionTimeoutSec, source: "platform" }],
    env.provisionTimeoutSec,
    "env",
  );
  const shellCommandTimeout = pickLayerValue(
    [
      { value: job.shellCommandTimeoutSec, source: "job" },
      { value: roleShellCommandTimeout, source: "role" },
      { value: projectShellCommandTimeout, source: "project" },
      { value: platform.shellCommandTimeoutSec, source: "platform" },
    ],
    env.shellCommandTimeoutSec,
    "env",
  );

  return {
    stallSec: resolveJobStallSec(input.imageKey, stall.value),
    jobTokenMaxRequests: requests.value,
    timeoutSec: timeout.value,
    provisionTimeoutSec: provision.value,
    shellCommandTimeoutSec: resolveJobShellCommandTimeoutSec(input.imageKey, shellCommandTimeout.value),
    sources: {
      stallSec: stall.source,
      jobTokenMaxRequests: requests.source,
      timeoutSec: timeout.source,
      provisionTimeoutSec: provision.source,
      shellCommandTimeoutSec: shellCommandTimeout.source,
    },
  };
}

export function freezeRuntimeKnobs(resolved: ResolvedRuntimeKnobs, options: {
  env?: NodeJS.ProcessEnv; existing?: { snapshot: unknown };
} = {}): FrozenRuntimeKnobs {
  const previous = options.existing?.snapshot;
  const rpc = options.existing
    ? frozenPiRpcLimits(previous && typeof previous === "object" && "runtime_knobs" in previous ? previous.runtime_knobs : undefined)
    : freezePiRpcLimits(options.env ?? process.env);
  return {
    ...rpc,
    gateway_model_retries: resolveDefaultGatewayModelRetries(),
    stall_sec: resolved.stallSec,
    job_token_max_requests: resolved.jobTokenMaxRequests,
    timeout_sec: resolved.timeoutSec,
    provision_timeout_sec: resolved.provisionTimeoutSec,
    shell_command_timeout_sec: resolved.shellCommandTimeoutSec,
    sources: resolved.sources,
  };
}

/** Stable, machine-readable field paths for a snapshot that cannot yield frozen
 * runtime knobs. Powers the actionable budget diagnostics (#943 / #948): the
 * error must name the missing field, not just the policy stage. */
export function missingFrozenKnobFields(snapshot: unknown): string[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return ["agent_snapshot_json"];
  const raw = (snapshot as Record<string, unknown>).runtime_knobs;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["agent_snapshot_json.runtime_knobs"];
  const value = raw as Record<string, unknown>;
  const missing: string[] = [];
  const rpc = parsePiRpcLimits(value);
  if (rpc && !rpc.success) {
    for (const issue of rpc.error.issues) missing.push(`agent_snapshot_json.runtime_knobs.${String(issue.path[0])}`);
  }
  if (value.gateway_model_retries !== undefined
    && parseOptionalBoundedInt(value.gateway_model_retries, 0, GATEWAY_MODEL_RECOVERY_LIMIT) === undefined) {
    missing.push("agent_snapshot_json.runtime_knobs.gateway_model_retries");
  }
  if (parseOptionalBoundedInt(value.stall_sec, RUNTIME_KNOB_BOUNDS.stallSec.min, RUNTIME_KNOB_BOUNDS.stallSec.max) === undefined) {
    missing.push("agent_snapshot_json.runtime_knobs.stall_sec");
  }
  if (parseOptionalBoundedInt(value.job_token_max_requests, RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.min, RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.max) === undefined) {
    missing.push("agent_snapshot_json.runtime_knobs.job_token_max_requests");
  }
  if (parseOptionalBoundedInt(value.timeout_sec, JOB_TIMEOUT_BOUNDS.min, JOB_TIMEOUT_BOUNDS.max) === undefined) {
    missing.push("agent_snapshot_json.runtime_knobs.timeout_sec");
  }
  if (parseOptionalBoundedInt(value.provision_timeout_sec, RUNTIME_KNOB_BOUNDS.provisionTimeoutSec.min, RUNTIME_KNOB_BOUNDS.provisionTimeoutSec.max) === undefined) {
    missing.push("agent_snapshot_json.runtime_knobs.provision_timeout_sec");
  }
  if (value.shell_command_timeout_sec !== undefined
    && parseOptionalBoundedInt(value.shell_command_timeout_sec, RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.min, RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.max) === undefined) {
    missing.push("agent_snapshot_json.runtime_knobs.shell_command_timeout_sec");
  }
  return missing;
}

export function frozenRuntimeKnobsFromSnapshot(snapshot: unknown): FrozenRuntimeKnobs | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const raw = (snapshot as Record<string, unknown>).runtime_knobs;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const rpc = parsePiRpcLimits(value);
  if (rpc && !rpc.success) return null;
  const retries = parseOptionalBoundedInt(value.gateway_model_retries, 0, GATEWAY_MODEL_RECOVERY_LIMIT);
  if (value.gateway_model_retries !== undefined && retries === undefined) return null;
  const stallSec = parseOptionalBoundedInt(value.stall_sec, RUNTIME_KNOB_BOUNDS.stallSec.min, RUNTIME_KNOB_BOUNDS.stallSec.max);
  const jobTokenMaxRequests = parseOptionalBoundedInt(
    value.job_token_max_requests,
    RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.min,
    RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests.max,
  );
  const timeoutSec = parseOptionalBoundedInt(value.timeout_sec, JOB_TIMEOUT_BOUNDS.min, JOB_TIMEOUT_BOUNDS.max);
  const provisionTimeoutSec = parseOptionalBoundedInt(
    value.provision_timeout_sec,
    RUNTIME_KNOB_BOUNDS.provisionTimeoutSec.min,
    RUNTIME_KNOB_BOUNDS.provisionTimeoutSec.max,
  );
  const shellCommandTimeoutSec = parseOptionalBoundedInt(
    value.shell_command_timeout_sec,
    RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.min,
    RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec.max,
  );
  if (value.shell_command_timeout_sec !== undefined && shellCommandTimeoutSec === undefined) return null;
  if (
    stallSec === undefined
    || jobTokenMaxRequests === undefined
    || timeoutSec === undefined
    || provisionTimeoutSec === undefined
  ) {
    return null;
  }
  return {
    ...rpc?.data,
    ...(retries === undefined ? {} : { gateway_model_retries: retries }),
    stall_sec: stallSec,
    job_token_max_requests: jobTokenMaxRequests,
    timeout_sec: timeoutSec,
    provision_timeout_sec: provisionTimeoutSec,
    ...(shellCommandTimeoutSec === undefined ? {} : { shell_command_timeout_sec: shellCommandTimeoutSec }),
    sources: parseFrozenKnobSources(value.sources),
  };
}

function parseFrozenKnobSources(value: unknown): FrozenRuntimeKnobs["sources"] {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const pick = (key: keyof FrozenRuntimeKnobs["sources"]): RuntimeKnobSource => {
    const candidate = raw[key];
    return typeof candidate === "string" && (RUNTIME_KNOB_SOURCES as readonly string[]).includes(candidate)
      ? candidate as RuntimeKnobSource
      : "job";
  };
  return {
    stallSec: pick("stallSec"),
    jobTokenMaxRequests: pick("jobTokenMaxRequests"),
    timeoutSec: pick("timeoutSec"),
    provisionTimeoutSec: pick("provisionTimeoutSec"),
    shellCommandTimeoutSec: pick("shellCommandTimeoutSec"),
  };
}

/** 0 means unlimited: skip the used_requests cap. */
export function jobTokenQuotaExhausted(usedRequests: number, maxRequests: number): boolean {
  if (!Number.isFinite(usedRequests) || !Number.isFinite(maxRequests)) return false;
  if (maxRequests <= 0) return false;
  return usedRequests >= maxRequests;
}

/**
 * Merge project RoleConfig knobs over global: project may only tighten (#697).
 * stallSec / jobTokenMaxRequests treat 0 as unlimited (widest).
 */
export function mergeRoleRuntimeKnobOverrides(
  globalKnobs: unknown,
  projectKnobs: unknown,
): RuntimeKnobOverride {
  const global = parseRuntimeKnobOverride(globalKnobs);
  const project = parseRuntimeKnobOverride(projectKnobs);
  return {
    stallSec: project.stallSec === undefined
      ? global.stallSec
      : tightenRuntimeKnobValue(project.stallSec, global.stallSec, { zeroIsUnlimited: true }),
    jobTokenMaxRequests: project.jobTokenMaxRequests === undefined
      ? global.jobTokenMaxRequests
      : tightenRuntimeKnobValue(
        project.jobTokenMaxRequests,
        global.jobTokenMaxRequests,
        { zeroIsUnlimited: true },
      ),
    timeoutSec: project.timeoutSec === undefined
      ? global.timeoutSec
      : tightenRuntimeKnobValue(project.timeoutSec, global.timeoutSec, { zeroIsUnlimited: false }),
    shellCommandTimeoutSec: project.shellCommandTimeoutSec === undefined
      ? global.shellCommandTimeoutSec
      : tightenRuntimeKnobValue(project.shellCommandTimeoutSec, global.shellCommandTimeoutSec, { zeroIsUnlimited: false }),
  };
}
