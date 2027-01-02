/**
 * OpenSandbox adapter (#162 Phase 2). Scheduler still owns Job/Attempt state.
 * Provider SDK types stay in this module; callers only see RuntimeHost / SandboxRunner.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { warnSwallowedError } from "./safe-error-log.js";
import {
  DEEPSONAR_GATEWAY_PROXY_HOST,
  HUMAN_INBOX_WRITER_SCRIPT,
  RuntimeImageContractError,
  RUNTIME_MANUAL_CONTRACT,
  RUNTIME_MANUAL_INDEX_PATH,
  SHARED_ASSETS_MOUNT_PATH,
  assertReadableWorkspacePath,
  assertSharedAssetsGuestMount,
  assertSharedAssetsVolumeOwnership,
  parseHumanInboxWorkspacePath,
  parseRuntimeManualIndex,
  parseToolManifest,
} from "./runtime-shared.js";
import { docker } from "./runtime-docker.js";
import { hostSecurityBackend, openSandboxDockerContainerName, securityViolation, validSandboxId, type SecurityBackend } from "./opensandbox-security.js";
import {
  OnDemandVolumeAdmissionError,
  SHARED_ASSETS_HOST_META_SUBDIR,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  SHARED_ASSETS_STAGING_SUBDIR,
  SHARED_ASSETS_VOLUME_META_FILE,
  assertDockerOnDemandVolumeOwnership,
} from "./shared-assets-on-demand-volume.js";
import {
  assertSharedAssetsCasVolumeOwnership,
  isSharedAssetsCasVolumeName,
} from "./shared-assets-cas-volume.js";
import {
  TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE,
  buildSidecarTrafficAuditConfigPayload,
  injectTrafficAuditConfigToDockerSidecar,
  injectTrafficAuditConfigToKubernetesSidecar,
  type SidecarTrafficAuditConfigPayload,
  type SidecarTrafficAuditInjectResult,
} from "./traffic-audit-sidecar.js";
import type { RuntimeProcessDiagnostic } from "./runtime-process-diagnostic.js";
import {
  cleanupWarmPoolOrphansWithClient,
  isWorkerPlaneNoCapacityError,
  type CleanSandboxPool,
  type WarmPoolLeaseProtection,
  type WarmPoolOrphanCleanupResult,
} from "./sandbox-pool.js";
import type { ProvisionFailureDiagnostic, ProvisionHostAbsenceProof, ProvisionInput, RunHandle, SandboxLimits, SandboxRunner, SandboxTerminalSession, TerminalOpenInput } from "./index.js";
import { isManagedRuntimeResource, OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META, type OpenSandboxPin } from "./opensandbox-version.js";
import {
  StdinClosedBeforeWriteError,
  assertWorkspaceWritePath,
  isStdinClosedBeforeWriteError,
  shellQuote,
  type RuntimeHost,
  type RuntimeProcess,
  type RuntimeProcessChunk,
  type RuntimeResource,
} from "./runtime-host.js";

export { OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META } from "./opensandbox-version.js";

export interface OpenSandboxConnection {
  domain: string;
  apiKey: string;
  protocol?: "http" | "https";
  useServerProxy?: boolean;
  pin?: OpenSandboxPin;
  /** 仅可信宿主指定可直接读取的后端；远端 Worker 不得借用本机引擎。 */
  securityBackend?: SecurityBackend;
}

/**
 * OpenSandbox grants the *main sandbox container* CAP_SYS_ADMIN + unconfined
 * seccomp/apparmor when this create extension is present. Docker must omit it.
 */
export const OPENSANDBOX_EXECD_ISOLATION_KEY = "bootstrap.execd.isolation";
export const OPENSANDBOX_EXECD_ISOLATION_ENABLE = "enable";

/**
 * Request execd isolation only when Kubernetes/Kata still needs the uid/gid
 * bwrap gate. Docker hosts inject via Engine `docker exec` and must keep
 * drop_all + confined seccomp/apparmor. Create-time only — not frozen on Jobs.
 */
export function openSandboxCreateExtensions(
  extra?: Record<string, string>,
  options?: { kubernetes?: boolean },
): Record<string, string> | undefined {
  const extensions = { ...extra };
  if (options?.kubernetes) {
    extensions[OPENSANDBOX_EXECD_ISOLATION_KEY] = OPENSANDBOX_EXECD_ISOLATION_ENABLE;
  } else {
    delete extensions[OPENSANDBOX_EXECD_ISOLATION_KEY];
  }
  return Object.keys(extensions).length > 0 ? extensions : undefined;
}

export interface OpenSandboxCreateInput {
  image: string;
  env: Record<string, string>;
  metadata: Record<string, string>;
  resource: { cpu: string; memory: string; pids?: string };
  /**
   * 有限租期（秒）。业务沙箱传 null（由平台自己结算生命周期）；
   * 探针必须给有限值，否则客户端拿不到句柄时宿主上的沙箱会一直留着。
   */
  timeoutSeconds: null | number;
  /** SDK 健康检查就绪超时（秒）；缺省回落 DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS。 */
  readyTimeoutSeconds?: number;
  networkPolicy: { defaultAction: "deny" | "allow"; egress: Array<{ action: "allow" | "deny"; target: string }> };
  volumes: Array<{
    name: string;
    mountPath: string;
    readOnly: true;
    subPath?: string;
    pvc: { claimName: string; createIfNotExists: false };
  }>;
  /** Scheduler/PoC only. Agent and Hub cannot choose the sandbox architecture. */
  platform?: { os: "linux"; arch: "amd64" | "arm64" };
  /**
   * Opaque OpenSandbox create extensions (`Record<string, string>`).
   * Mapping sets bootstrap.execd.isolation=enable only when kubernetesResources
   * is set. The live SDK client forwards this map and does not force the key.
   */
  extensions?: Record<string, string>;
  /** Host-only fence invoked synchronously immediately before issuing the concrete outbound create call. */
  onBeforeOutboundCreate?: () => void;
  signal?: AbortSignal;
}

export interface OpenSandboxExecHandle {
  id?: string;
  getTerminationDiagnostic?(): RuntimeProcessDiagnostic | undefined;
  getCleanupDiagnostic?(): import("./runtime-process-diagnostic.js").RuntimeCleanupDiagnostic | undefined;
  write(data: string): Promise<void>;
  closeStdin(): Promise<void>;
  kill(caller?: import("./runtime-process-diagnostic.js").RuntimeKillCaller): Promise<void>;
  resize?(cols: number, rows: number): Promise<void>;
  [Symbol.asyncIterator](): AsyncIterator<RuntimeProcessChunk>;
}

export interface OpenSandboxRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: Buffer;
  /** 仅限无副作用的只读探测/探活命令显式开启瞬态代理重试；默认 false（fail closed）。 */
  idempotent?: boolean;
  /** Provision-only. Agent-visible RuntimeHost.run never forwards uid/gid. */
  uid?: number;
  gid?: number;
}

export interface OpenSandboxSession {
  id: string;
  /** 仅由 Worker 平面设置；远端使用预绑定网关，不得操作本机 Docker。 */
  remoteGatewayIp?: string;
  /** 交付成功后释放本次创建宿主的临时对账记录。 */
  onDelivered?(): void;
  /** 仅供宿主准入。未提供实际配置的会话不能交付。 */
  inspectSecurity?(backend: SecurityBackend, signal?: AbortSignal): Promise<unknown>;
  run(command: string, options?: OpenSandboxRunOptions): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    stdoutBytes?: Buffer;
  }>;
  runAsync(command: string, options?: {
    cwd?: string;
    env?: Record<string, string>;
    pty?: boolean;
    diagnosticSecrets?: readonly string[];
    connectTimeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<OpenSandboxExecHandle>;
  writeFile(destPath: string, content: string | Buffer): Promise<void>;
  readFile(filePath: string): Promise<Buffer>;
  getState(): Promise<string>;
  kill(): Promise<void>;
  close(): Promise<void>;
}

export interface OpenSandboxClient {
  /** True only when create() guarantees invoking input.onBeforeOutboundCreate before any outbound create call. */
  readonly managesOutboundCreateFence?: boolean;
  create(input: OpenSandboxCreateInput): Promise<OpenSandboxSession>;
  canReuse?(session: OpenSandboxSession, input: OpenSandboxCreateInput): Promise<boolean>;
  /** 提供后只能驱逐返回的空闲 ID；空集表示无匹配槽位。 */
  preferredEvictions?(input: OpenSandboxCreateInput, idleIds: readonly string[]): Promise<ReadonlySet<string>>;
  connect(id: string): Promise<OpenSandboxSession | undefined>;
  list(filter?: { jobId?: string; attemptId?: string }): Promise<RuntimeResource[]>;
  destroy?(id: string, expected?: Pick<RuntimeResource, "jobId" | "attemptId">): Promise<void>;
  /** 可选：从洁净预热池接管沙箱时，将 worker 平面租约原子改绑至实际 `(jobId, attemptId)`。 */
  rebindLease?(input: { sandboxId: string; jobId: string; attemptId: string }): Promise<void>;
  /**
   * Authoritative host/control-plane check confirming zero sandboxes exist for `(jobId, attemptId)`.
   * Implementations MUST return `false` when the target host cannot be queried completely
   * (e.g. missing worker API key or unknown create target); never treat a partial list as absence.
   */
  verifyAbsent?(filter: { jobId: string; attemptId: string }): Promise<boolean>;
  /**
   * #1309: list sandboxes for `(jobId, attemptId)` **only on the host the create attempt hit**.
   * Return `null` when that host cannot be identified or queried, so callers never adopt a
   * match observed on another host; an empty array means that host itself reports none.
   */
  listOnCreateHost?(filter: { jobId: string; attemptId: string }): Promise<RuntimeResource[] | null>;
  /** 可选：为经单宿主核验采纳的沙箱补齐 worker 平面租约；原创建宿主未知时返回 false。 */
  recordAdoptedLease?(input: { sandboxId: string; jobId: string; attemptId: string }): Promise<boolean>;
}

export const OPENSANDBOX_ALIVE_PROBE_ATTEMPTS = 3;
/** execd uid/gid used only to write sandbox /etc/hosts; guest USER stays unchanged. Kubernetes create isolation (#427 / #432). */
export const GATEWAY_HOSTS_ROOT_UID = 0;
export const GATEWAY_HOSTS_ROOT_GID = 0;

export class GatewayHostsBindError extends Error {
  readonly code = "OPENSANDBOX_GATEWAY_HOSTS_BIND";
  readonly method?: string;
  readonly exitCode?: number;
  readonly uid?: number;
  readonly gid?: number;
  constructor(message: string, details?: {
    method?: string;
    exitCode?: number;
    uid?: number;
    gid?: number;
  }) {
    super(message);
    this.name = "GatewayHostsBindError";
    this.method = details?.method;
    this.exitCode = details?.exitCode;
    this.uid = details?.uid;
    this.gid = details?.gid;
  }
}

export type GatewayHostsInjectResult = {
  method: string;
  exitCode: number;
  uid: number;
  gid: number;
  stdout: string;
  stderr: string;
};

export type GatewayHostsInjector = (bind: {
  hostname: string;
  ip: string;
}) => Promise<GatewayHostsInjectResult>;

export function gatewayHostsBindCommand(bind: { hostname: string; ip: string }): string {
  return `grep -F ${shellQuote(bind.hostname)} /etc/hosts >/dev/null || printf '%s %s\\n' ${shellQuote(bind.ip)} ${shellQuote(bind.hostname)} >> /etc/hosts`;
}

/** Always include method/exit/uid/gid so empty execd streams cannot hide the failure. */
export function formatGatewayHostsBindFailure(input: {
  headline: string;
  hostname: string;
  ip: string;
  method: string;
  exitCode: number;
  uid: number;
  gid: number;
  stderr?: string;
  stdout?: string;
}): string {
  const streams = [input.stderr, input.stdout].map((part) => part?.trim()).filter(Boolean).join(" ");
  return `${input.headline}: ${input.hostname} -> ${input.ip} (method=${input.method} exit=${input.exitCode} uid=${input.uid} gid=${input.gid}${streams ? ` ${streams}` : ""})`;
}

export function gatewayHostsResolveCommand(hostname: string): string {
  return `getent hosts ${shellQuote(hostname)} || grep -F ${shellQuote(hostname)} /etc/hosts`;
}

export function isGatewayHostsRootRun(options?: Pick<OpenSandboxRunOptions, "uid" | "gid">): boolean {
  return options?.uid === GATEWAY_HOSTS_ROOT_UID && options?.gid === GATEWAY_HOSTS_ROOT_GID;
}

export async function evaluateOpenSandboxAlive(input: {
  getState: () => Promise<string>;
  probe: () => Promise<{ exitCode: number }>;
}): Promise<boolean> {
  let state: string;
  try {
    state = await input.getState();
  } catch {
    return false;
  }
  if (!/^running$/i.test(state)) return false;
  for (let attempt = 0; attempt < OPENSANDBOX_ALIVE_PROBE_ATTEMPTS; attempt++) {
    try {
      const probe = await input.probe();
      if (probe.exitCode === 0) return true;
    } catch {
      /* 单次 execd 失败不是唯一真相，继续对照 lifecycle 重试 */
    }
  }
  return false;
}

export function requireOpenSandboxLimits(limits: SandboxLimits | undefined): Required<Pick<SandboxLimits, "cpu" | "memoryMiB" | "pidsLimit">> {
  if (limits?.cpu == null || limits.cpu <= 0) throw new Error("SANDBOX_LIMITS_MISSING: cpu");
  if (limits.memoryMiB == null || limits.memoryMiB <= 0) throw new Error("SANDBOX_LIMITS_MISSING: memoryMiB");
  if (limits.pidsLimit == null || limits.pidsLimit <= 0) throw new Error("SANDBOX_LIMITS_MISSING: pidsLimit");
  if (limits.capDropAll === false) throw new Error("SANDBOX_LIMITS_INSECURE: capDropAll");
  if (limits.noNewPrivileges === false) throw new Error("SANDBOX_LIMITS_INSECURE: noNewPrivileges");
  return { cpu: limits.cpu, memoryMiB: limits.memoryMiB, pidsLimit: limits.pidsLimit };
}

export function mapOpenSandboxNetworkPolicy(
  network: ProvisionInput["network"],
  gatewayUpstreamUrl?: string,
): OpenSandboxCreateInput["networkPolicy"] {
  if (network === "none") return { defaultAction: "deny", egress: [] };
  if (network === "egress") return { defaultAction: "allow", egress: [] };
  if (!gatewayUpstreamUrl) throw new Error("real sandbox missing Gateway upstream URL");
  try {
    if (!new URL(gatewayUpstreamUrl).hostname) throw new Error("invalid Gateway upstream URL");
  } catch {
    throw new Error("invalid Gateway upstream URL");
  }
  return {
    defaultAction: "deny",
    egress: [{ action: "allow", target: DEEPSONAR_GATEWAY_PROXY_HOST }],
  };
}

export const OPENSANDBOX_TRAFFIC_AUDIT_META = "deepsonar.traffic_audit";
export const OPENSANDBOX_TRAFFIC_DECRYPT_META = "deepsonar.traffic_decrypt";
export const OPENSANDBOX_TLS_INTERCEPT_META = "deepsonar.tls_intercept";
export const OPENSANDBOX_TLS_IMPERSONATE_META = "deepsonar.tls_impersonate";

function isAsciiAlnum(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function trimNonAlnum(value: string, trimLeading: boolean): string {
  let start = 0;
  let end = value.length;
  if (trimLeading) {
    while (start < end && !isAsciiAlnum(value[start]!)) start += 1;
  }
  while (end > start && !isAsciiAlnum(value[end - 1]!)) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * OpenSandbox 1.3.0 validates metadata values with Kubernetes label-value syntax:
 * <= 63 chars, alphanumeric start/end, only `[A-Za-z0-9._-]`.
 * Non-empty inputs without ASCII alphanumerics fall back to a deterministic hash label.
 */
export function sanitizeOpenSandboxMetadataLabelValue(raw: string): string | undefined {
  if (raw.trim().length === 0) return undefined;
  const normalized = raw.replace(/[^A-Za-z0-9._-]+/g, "-");
  const sanitized = trimNonAlnum(trimNonAlnum(normalized, true).slice(0, 63), false);
  if (sanitized.length > 0) return sanitized;
  return `h-${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12)}`;
}

function sanitizeOpenSandboxMetadataMap(entries: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    const clean = sanitizeOpenSandboxMetadataLabelValue(value);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}

const TLS_IMPERSONATE_DISABLE_VALUES = new Set(["off", "false", "0", "none"]);

function isTlsImpersonationExplicitlyDisabled(env?: Record<string, string>): boolean {
  const raw = env?.DEEPSONAR_TRAFFIC_AUDIT_TLS_IMPERSONATE;
  if (typeof raw !== "string") return false;
  return TLS_IMPERSONATE_DISABLE_VALUES.has(raw.trim().toLowerCase());
}

export function mapOpenSandboxTrafficAuditConfig(
  input: Pick<ProvisionInput, "jobId" | "attemptId" | "network" | "trafficAudit" | "env">,
): {
  env: Record<string, string>;
  metadata: Record<string, string>;
} {
  if (input.network !== "egress") {
    return { env: {}, metadata: {} };
  }
  const cfg = input.trafficAudit;
  const decrypt = Boolean(cfg?.enabled && cfg.allowTlsDecryption === true);
  // Explicit project traffic-audit policy with allowTlsDecryption=false (metadata_only)
  // forbids MITM TLS interception; never override it with transparent proxy impersonation.
  const metadataOnlyNoIntercept = Boolean(cfg?.enabled && cfg.allowTlsDecryption !== true);
  const impersonationRequested = !metadataOnlyNoIntercept && !isTlsImpersonationExplicitlyDisabled(input.env);
  // Three independent boundaries are always surfaced explicitly via metadata:
  // 1. deepsonar.tls_intercept: whether the Egress sidecar terminates/re-encrypts HTTPS in memory
  // 2. deepsonar.traffic_audit: whether traffic capture/indexing is attached (requires project policy)
  // 3. deepsonar.traffic_decrypt: whether decrypted HTTPS plaintext archival/retention is authorized
  const transparentIntercept = decrypt || impersonationRequested;
  // OpenSandbox 1.3.x bootstrap.sh defaults MITM_CA_STABILIZE_WINDOW=15s, causing every fresh
  // egress container to sleep 15s even though the egress sidecar already wrote the CA before boot.
  // Passing 0 to the main container (non-OPENSANDBOX_EGRESS_* env) eliminates the idle sleep while
  // still honoring explicit caller overrides.
  const mitmStabilizeEnv: Record<string, string> =
    transparentIntercept && input.env?.MITM_CA_STABILIZE_WINDOW === undefined
      ? { MITM_CA_STABILIZE_WINDOW: "0" }
      : {};
  if (!cfg?.enabled) {
    return {
      env: transparentIntercept
        ? { OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT: "true", ...mitmStabilizeEnv }
        : {},
      metadata: {
        [OPENSANDBOX_TLS_INTERCEPT_META]: transparentIntercept ? "true" : "false",
        [OPENSANDBOX_TLS_IMPERSONATE_META]: impersonationRequested ? "enabled" : "disabled",
      },
    };
  }
  const metadata: Record<string, string> = {
    [OPENSANDBOX_TRAFFIC_AUDIT_META]: "enabled",
    [OPENSANDBOX_TRAFFIC_DECRYPT_META]: decrypt ? "true" : "false",
    [OPENSANDBOX_TLS_INTERCEPT_META]: transparentIntercept ? "true" : "false",
    [OPENSANDBOX_TLS_IMPERSONATE_META]: impersonationRequested ? "enabled" : "disabled",
  };
  const instanceLabel = cfg.agentInstanceId ? sanitizeOpenSandboxMetadataLabelValue(cfg.agentInstanceId) : undefined;
  const roleLabel = cfg.agentRole ? sanitizeOpenSandboxMetadataLabelValue(cfg.agentRole) : undefined;
  if (instanceLabel) metadata["deepsonar.agent_instance"] = instanceLabel;
  if (roleLabel) metadata["deepsonar.agent_role"] = roleLabel;
  const env: Record<string, string> = {
    DEEPSONAR_TRAFFIC_AUDIT_ENABLED: "1",
    DEEPSONAR_TRAFFIC_AUDIT_JOB_ID: input.jobId,
    DEEPSONAR_TRAFFIC_AUDIT_ATTEMPT_ID: input.attemptId,
    ...(cfg.agentInstanceId ? { DEEPSONAR_TRAFFIC_AUDIT_AGENT_INSTANCE: cfg.agentInstanceId } : {}),
    ...(cfg.agentRole ? { DEEPSONAR_TRAFFIC_AUDIT_AGENT_ROLE: cfg.agentRole } : {}),
    ...(cfg.platformHosts && cfg.platformHosts.length > 0
      ? { DEEPSONAR_TRAFFIC_AUDIT_PLATFORM_HOSTS: cfg.platformHosts.join(",") }
      : {}),
  };
  if (transparentIntercept) {
    env.OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT = "true";
    Object.assign(env, mitmStabilizeEnv);
  }
  // Only enable plaintext audit capture output when TLS decryption is explicitly authorized;
  // never disable upstream TLS verification.
  if (decrypt) {
    // Addon is baked into the egress image entrypoint. OUT_DIR is the capture signal.
    // Do not set OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT: upstream split_egress_env rejects it.
    env.DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR = `/var/lib/opensandbox/traffic-audit/${input.attemptId}`;
  }
  return { env, metadata };
}

/** SDK 沙箱健康检查默认就绪超时（秒）：覆盖 SDK 30s 硬编码，兼顾并发冷启动与快速失败。 */
export const DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS = 90;
const MIN_OPENSANDBOX_READY_TIMEOUT_SECONDS = 15;

export function resolveOpenSandboxReadyTimeoutSeconds(provisionTimeoutSec?: number): number {
  if (typeof provisionTimeoutSec !== "number" || !Number.isFinite(provisionTimeoutSec) || provisionTimeoutSec <= 0) {
    return DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS;
  }
  return Math.max(
    MIN_OPENSANDBOX_READY_TIMEOUT_SECONDS,
    Math.min(Math.trunc(provisionTimeoutSec), DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS),
  );
}

export function mapOpenSandboxCreateInput(input: ProvisionInput): OpenSandboxCreateInput {
  const limits = requireOpenSandboxLimits(input.limits);
  const extensions = openSandboxCreateExtensions(undefined, { kubernetes: Boolean(input.kubernetesResources) });
  const trafficAudit = mapOpenSandboxTrafficAuditConfig(input);
  const mergedEnv = { ...(input.env ?? {}), ...trafficAudit.env };
  // Never allow caller env to bypass upstream TLS verification in transparent mitmproxy mode.
  delete mergedEnv.OPENSANDBOX_EGRESS_MITMPROXY_SSL_INSECURE;
  return {
    image: input.image,
    env: mergedEnv,
    metadata: sanitizeOpenSandboxMetadataMap({
      [OPENSANDBOX_JOB_META]: input.jobId,
      [OPENSANDBOX_ATTEMPT_META]: input.attemptId,
      ...(input.resourceLabels ?? {}),
      ...trafficAudit.metadata,
    }),
    resource: {
      cpu: input.kubernetesResources && !Number.isInteger(limits.cpu)
        ? `${Math.max(1, Math.round(limits.cpu * 1000))}m`
        : String(limits.cpu),
      memory: `${limits.memoryMiB}Mi`,
      ...(input.kubernetesResources ? {} : { pids: String(limits.pidsLimit) }),
    },
    timeoutSeconds: null,
    readyTimeoutSeconds: resolveOpenSandboxReadyTimeoutSeconds(input.provisionTimeoutSec),
    networkPolicy: mapOpenSandboxNetworkPolicy(input.network, input.gatewayUpstreamUrl),
    ...(extensions ? { extensions } : {}),
    volumes: [
      ...(input.sharedAssetsMount
        ? (() => {
            if (input.sharedAssetsMount.subPath !== SHARED_ASSETS_PUBLISHED_SUBDIR) {
              throw new OnDemandVolumeAdmissionError(
                "VOLUME_ROOT_EXPOSED",
                `共享资产卷只允许挂载 ${SHARED_ASSETS_PUBLISHED_SUBDIR} 发布子树，禁止挂载卷根或暴露暂存目录`,
              );
            }
            return [{
              name: input.sharedAssetsMount.volumeName,
              mountPath: SHARED_ASSETS_MOUNT_PATH,
              readOnly: true as const,
              subPath: SHARED_ASSETS_PUBLISHED_SUBDIR,
              pvc: { claimName: input.sharedAssetsMount.volumeName, createIfNotExists: false as const },
            }];
          })()
        : []),
      ...(input.workspaceSnapshotMounts ?? []).map((mount) => ({
        name: mount.volumeName,
        mountPath: mount.mountPath,
        readOnly: true as const,
        pvc: { claimName: mount.volumeName, createIfNotExists: false as const },
      })),
    ],
    signal: input.signal,
  };
}

function wrapOpenSandboxProcess(handle: OpenSandboxExecHandle): RuntimeProcess {
  let closed = false;
  const process: RuntimeProcess = {
    id: handle.id,
    ...(handle.getTerminationDiagnostic ? { getTerminationDiagnostic: () => handle.getTerminationDiagnostic!() } : {}),
    ...(handle.getCleanupDiagnostic ? { getCleanupDiagnostic: () => handle.getCleanupDiagnostic!() } : {}),
    get stdinClosed() {
      return closed;
    },
    async write(data) {
      if (closed) throw new StdinClosedBeforeWriteError();
      try {
        await handle.write(data);
      } catch (error) {
        closed = true;
        if (isStdinClosedBeforeWriteError(error)) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`agent stdin 写入失败: ${msg}`, { cause: error });
      }
    },
    async closeStdin() {
      closed = true;
      await handle.closeStdin();
    },
    kill: (caller) => handle.kill(caller),
    resize: handle.resize ? (cols, rows) => handle.resize!(cols, rows) : undefined,
    async *[Symbol.asyncIterator](): AsyncIterator<RuntimeProcessChunk> {
      for await (const event of { [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator]() }) {
        yield event;
      }
    },
  };
  return process;
}

export function awaitProvisionSession<T>(created: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return created;
  if (signal.aborted) return Promise.reject(new Error("provision 已取消"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("provision 已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    created.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createOpenSandboxRuntimeHost(session: OpenSandboxSession): RuntimeHost {
  const ensuredDirs = new Set<string>(["/", ".", "/workspace"]);
  const recordEnsuredDir = (dir: string) => {
    let cursor = dir;
    while (cursor && !ensuredDirs.has(cursor)) {
      ensuredDirs.add(cursor);
      const parent = path.posix.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  };
  const ensureDirectories = async (dirs: readonly string[]): Promise<void> => {
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const raw of dirs) {
      if (!raw || ensuredDirs.has(raw) || seen.has(raw)) continue;
      seen.add(raw);
      missing.push(raw);
    }
    if (missing.length === 0) return;
    for (let i = 0; i < missing.length; i += 64) {
      const chunk = missing.slice(i, i + 64);
      const res = await session.run(`mkdir -p -- ${chunk.map(shellQuote).join(" ")}`);
      if (res.exitCode === 0) {
        for (const dir of chunk) recordEnsuredDir(dir);
      }
    }
  };
  return {
    run: (command, options) => session.run(command, options),
    async runAsync(command, options) {
      return wrapOpenSandboxProcess(await session.runAsync(command, options));
    },
    ensureDirectories,
    async uploadFile(content, destPath) {
      const normalized = assertWorkspaceWritePath(destPath);
      const dir = path.posix.dirname(normalized);
      if (!ensuredDirs.has(dir)) {
        await ensureDirectories([dir]);
      }
      await session.writeFile(normalized, content);
    },
    async readWorkspaceFile(filePath, maxBytes) {
      assertReadableWorkspacePath(filePath);
      const quoted = shellQuote(filePath);
      const inspect = await session.run([
        "set -eu",
        `test ! -L ${quoted} || exit 44`,
        `exec 3<${quoted}`,
        "resolved=$(readlink -f /proc/self/fd/3)",
        'case "$resolved" in /workspace/*) ;; *) exit 45 ;; esac',
        'case "$resolved" in /workspace/.deepsonar/*|/workspace/.deepsonar-home/*|/workspace/.deepsonar-credentials-*|/workspace/.claude/*|/workspace/.codex/*|/workspace/.opencode/*) exit 46 ;; esac',
        "test -f /proc/self/fd/3 || exit 47",
        "size=$(stat -Lc %s /proc/self/fd/3)",
        `test "$size" -le ${maxBytes} || exit 48`,
      ].join("; "));
      if (inspect.exitCode === 48) throw new Error("asset_file_too_large");
      if (inspect.exitCode === 45 || inspect.exitCode === 46) throw new Error("shared_asset_source_path_forbidden");
      if (inspect.exitCode === 44 || inspect.exitCode === 47) throw new Error("shared_asset_source_not_regular_file");
      if (inspect.exitCode !== 0) throw new Error("shared_asset_source_changed");
      const bytes = await session.readFile(filePath);
      if (bytes.byteLength > maxBytes) throw new Error("asset_file_too_large");
      return bytes;
    },
    async writeHumanInboxFile(filePath, bytes) {
      const { messageId, filename } = parseHumanInboxWorkspacePath(filePath);
      const result = await session.run(
        `python3 -c ${shellQuote(HUMAN_INBOX_WRITER_SCRIPT)} /workspace ${messageId} ${filename}`,
        { stdin: bytes, timeoutMs: 15_000 },
      );
      if (result.exitCode !== 0) throw new Error("human_message_workspace_write_rejected");
    },
  };
}

/**
 * Docker/kubelet create the missing parents of the read-only shared-assets
 * mount target as root:root 0755. Non-root runtime images (USER deepsonar)
 * then cannot write `/workspace/.deepsonar/*` (runtime manifest, shared
 * assets catalog), and execd reports the EACCES as `Upload failed (status=500)`.
 * Only this parent is repaired; the mount itself stays read-only and root-owned.
 */
export const SHARED_ASSETS_PARENT_PATH = path.posix.dirname(SHARED_ASSETS_MOUNT_PATH);

export function sharedAssetsParentWritableProbeCommand(): string {
  const dir = shellQuote(SHARED_ASSETS_PARENT_PATH);
  return `test -d ${dir} && test ! -L ${dir} && test -w ${dir} && test -x ${dir}`;
}

export function sharedAssetsPublishedSubtreeProbeCommand(): string {
  const mount = shellQuote(SHARED_ASSETS_MOUNT_PATH);
  const staging = shellQuote(`${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}`);
  const hostMeta = shellQuote(`${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_HOST_META_SUBDIR}`);
  const metaFile = shellQuote(`${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_VOLUME_META_FILE}`);
  const dotStaging = shellQuote(`${SHARED_ASSETS_MOUNT_PATH}/.staging`);
  return `test -d ${mount} && ! test -e ${staging} && ! test -e ${hostMeta} && ! test -e ${metaFile} && ! test -e ${dotStaging}`;
}

/**
 * Run as uid 0 inside the sandbox. drop_capabilities=ALL removes CAP_CHOWN, so
 * chown may fail; root still owns the Docker-created directory and can chmod
 * it without capabilities. Sticky 1777 keeps it like /tmp for the single guest.
 */
export function sharedAssetsParentRepairCommand(owner: { uid: number; gid: number }): string {
  if (!Number.isInteger(owner.uid) || owner.uid < 0 || !Number.isInteger(owner.gid) || owner.gid < 0) {
    throw new RuntimeImageContractError("shared assets parent repair needs a numeric guest uid/gid");
  }
  const dir = shellQuote(SHARED_ASSETS_PARENT_PATH);
  return `set -eu; test -d ${dir}; test ! -L ${dir}; chown ${owner.uid}:${owner.gid} ${dir} 2>/dev/null || chmod 1777 ${dir}`;
}

export function sharedAssetsParentDockerExecArgs(container: string, command: string): string[] {
  return ["exec", "-u", `${GATEWAY_HOSTS_ROOT_UID}:${GATEWAY_HOSTS_ROOT_GID}`, container, "sh", "-c", command];
}

export type SharedAssetsParentRepairResult = { method: string; exitCode: number; stdout: string; stderr: string };

export type SharedAssetsParentRepairer = (input: {
  sandboxId: string;
  command: string;
}) => Promise<SharedAssetsParentRepairResult>;

export async function repairSharedAssetsParentViaDockerExec(input: {
  sandboxId: string;
  command: string;
  exec?: (...args: string[]) => Promise<string>;
}): Promise<SharedAssetsParentRepairResult> {
  const run = input.exec ?? docker;
  try {
    const stdout = await run(...sharedAssetsParentDockerExecArgs(openSandboxDockerContainerName(input.sandboxId), input.command));
    return { method: "docker-exec", exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    return { method: "docker-exec", exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Make the shared-assets mount parent writable for the guest user before the
 * executor uploads workspace files into it. Root images and images that ship
 * a guest-owned `/workspace/.deepsonar` pass the first probe untouched.
 */
export async function ensureSharedAssetsParentWritable(
  session: OpenSandboxSession,
  host: RuntimeHost,
  input: { repair: SharedAssetsParentRepairer | "execd" },
): Promise<void> {
  const probe = sharedAssetsParentWritableProbeCommand();
  if ((await host.run(probe, { timeoutMs: 5_000, idempotent: true })).exitCode === 0) return;
  const ids = await host.run("id -u && id -g", { timeoutMs: 5_000, idempotent: true });
  const [uidText, gidText] = ids.stdout.trim().split(/\s+/);
  const uid = Number(uidText);
  const gid = Number(gidText);
  if (ids.exitCode !== 0 || !/^\d+$/.test(uidText ?? "") || !/^\d+$/.test(gidText ?? "")) {
    throw new RuntimeImageContractError("shared assets parent probe could not read the guest uid/gid");
  }
  const command = sharedAssetsParentRepairCommand({ uid, gid });
  const repaired = input.repair === "execd"
    ? {
        method: "execd",
        ...(await session.run(command, { timeoutMs: 5_000, uid: GATEWAY_HOSTS_ROOT_UID, gid: GATEWAY_HOSTS_ROOT_GID })),
      }
    : await input.repair({ sandboxId: session.id, command });
  if (repaired.exitCode !== 0 || (await host.run(probe, { timeoutMs: 5_000, idempotent: true })).exitCode !== 0) {
    const detail = [repaired.stderr, repaired.stdout].map((part) => part?.trim()).filter(Boolean).join(" ");
    throw new RuntimeImageContractError(
      `shared assets parent ${SHARED_ASSETS_PARENT_PATH} is not writable by the sandbox user (method=${repaired.method} exit=${repaired.exitCode} uid=${uid} gid=${gid}${detail ? ` ${detail}` : ""})`,
    );
  }
}

/** 从来宾用户验证固定代理名只解析到获准地址，并确认代理可达；不向探针传入令牌。 */
async function verifyRemoteGateway(session: OpenSandboxSession, expectedIp: string): Promise<void> {
  const script = `
    const host = "${DEEPSONAR_GATEWAY_PROXY_HOST}";
    (async () => {
      const ips = await require("node:dns").promises.lookup(host, { all: true });
      const addresses = [...new Set(ips.map(entry => entry.address))];
      if (addresses.length !== 1 || addresses[0] !== ${JSON.stringify(expectedIp)}) process.exit(1);
      const response = await fetch("http://" + addresses[0] + ":3100/_deepsonar_health", {
        redirect: "error", signal: AbortSignal.timeout(3000)
      });
      if (response.status !== 200 || await response.text() !== "ok") process.exit(1);
      process.stdout.write(addresses[0]);
    })().catch(() => process.exit(1));`;
  const result = await session.run(`node -e ${shellQuote(script)}`, { timeoutMs: 5_000, idempotent: true });
  if (result.exitCode !== 0 || result.stdout.trim() !== expectedIp) {
    throw new GatewayHostsBindError("远端沙箱无法确认已授权的网关地址或健康状态");
  }
}

export type OpenSandboxGatewayBinder = (input: {
  sandboxId: string;
  upstreamUrl: string;
  image: string;
  signal?: AbortSignal;
}) => Promise<{ hostname: string; ip: string }>;

export { openSandboxDockerContainerName };

export function gatewayHostsDockerExecArgs(
  container: string,
  bind: { hostname: string; ip: string },
): string[] {
  return [
    "exec",
    "-u",
    `${GATEWAY_HOSTS_ROOT_UID}:${GATEWAY_HOSTS_ROOT_GID}`,
    container,
    "sh",
    "-c",
    gatewayHostsBindCommand(bind),
  ];
}

/**
 * ExtraHosts equivalent on Docker: write through the Engine. execd/bwrap
 * cannot mutate the Docker-injected /etc/hosts file on Windows Desktop.
 */
export async function injectGatewayHostsViaDockerExec(input: {
  sandboxId: string;
  bind: { hostname: string; ip: string };
  exec?: (...args: string[]) => Promise<string>;
}): Promise<GatewayHostsInjectResult> {
  const container = openSandboxDockerContainerName(input.sandboxId);
  const run = input.exec ?? docker;
  try {
    const stdout = await run(...gatewayHostsDockerExecArgs(container, input.bind));
    return {
      method: "docker-exec",
      exitCode: 0,
      uid: GATEWAY_HOSTS_ROOT_UID,
      gid: GATEWAY_HOSTS_ROOT_GID,
      stdout,
      stderr: "",
    };
  } catch (error) {
    const stderr = error instanceof Error ? error.message : String(error);
    return {
      method: "docker-exec",
      exitCode: 1,
      uid: GATEWAY_HOSTS_ROOT_UID,
      gid: GATEWAY_HOSTS_ROOT_GID,
      stdout: "",
      stderr,
    };
  }
}

export async function injectGatewayHostsViaExecd(
  session: OpenSandboxSession,
  bind: { hostname: string; ip: string },
): Promise<GatewayHostsInjectResult> {
  const hosts = await session.run(gatewayHostsBindCommand(bind), {
    timeoutMs: 5_000,
    uid: GATEWAY_HOSTS_ROOT_UID,
    gid: GATEWAY_HOSTS_ROOT_GID,
  });
  return {
    method: "execd",
    exitCode: hosts.exitCode,
    uid: GATEWAY_HOSTS_ROOT_UID,
    gid: GATEWAY_HOSTS_ROOT_GID,
    stdout: hosts.stdout,
    stderr: hosts.stderr,
  };
}

/**
 * Pinned OpenSandbox SDK create has no extraHosts / hostAliases field, and the
 * sidecar IP is only known after the sandbox network exists. Docker writes
 * /etc/hosts through the Engine (`docker exec -u 0`); execd/bwrap cannot
 * mutate the Docker-injected file on Windows Desktop. Kubernetes/Kata still
 * uses execd uid=0 and therefore requests bootstrap.execd.isolation=enable on
 * create only for that path (#427 / #432). Do not change the image USER.
 */
export async function bindGatewayHostnameAsRoot(
  session: OpenSandboxSession,
  host: RuntimeHost,
  input: {
    bind: () => Promise<{ hostname: string; ip: string }>;
    injectHosts?: GatewayHostsInjector;
  },
): Promise<{ hostname: string; ip: string }> {
  let bind: { hostname: string; ip: string };
  try {
    bind = await input.bind();
  } catch (error) {
    if (error instanceof GatewayHostsBindError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new GatewayHostsBindError(`failed to bind gateway sidecar before hosts injection: ${detail}`);
  }
  const injected = input.injectHosts
    ? await input.injectHosts(bind)
    : await injectGatewayHostsViaExecd(session, bind);
  if (injected.exitCode !== 0) {
    throw new GatewayHostsBindError(formatGatewayHostsBindFailure({
      headline: "failed to bind gateway hostname in sandbox hosts as root (guest user is unchanged)",
      hostname: bind.hostname,
      ip: bind.ip,
      ...injected,
    }), injected);
  }
  const resolved = await host.run(gatewayHostsResolveCommand(bind.hostname), { timeoutMs: 5_000, idempotent: true });
  if (resolved.exitCode !== 0) {
    throw new GatewayHostsBindError(formatGatewayHostsBindFailure({
      headline: "gateway hosts bind did not resolve for the guest user",
      hostname: bind.hostname,
      ip: bind.ip,
      method: "guest-resolve",
      exitCode: resolved.exitCode,
      uid: injected.uid,
      gid: injected.gid,
      stderr: resolved.stderr,
      stdout: resolved.stdout,
    }), {
      method: "guest-resolve",
      exitCode: resolved.exitCode,
      uid: injected.uid,
      gid: injected.gid,
    });
  }
  return bind;
}

export interface OpenSandboxRunnerOptions {
  /**
   * Kubernetes ResourceName 不接受 Docker 专有的 `pids`。
   * 仍要求冻结 pidsLimit；只是不要写进 Pod resources。
   * 后端由宿主固定，单次请求不能切换隔离例外。
   */
  kubernetesResources?: boolean;
  /** Docker 路径：create 前校验 Scheduler 已准备的 labeled volume，避免引擎自动建空卷。 */
  inspectSharedAssetsVolume?: (
    volumeName: string,
    jobId: string,
    generation?: string,
    casScopeHash?: string,
  ) => Promise<void>;
  /**
   * Docker 路径默认走 Engine `docker exec -u 0` 修复 shared-assets 挂载父目录
   * （/workspace/.deepsonar）对 guest 的写权限；单测可替换。Kubernetes 用 execd uid=0。
   */
  repairSharedAssetsParent?: SharedAssetsParentRepairer;
  /**
   * Docker 路径默认走 Engine `docker exec -u 0` 写 /etc/hosts。
   * 单测可替换；Kubernetes 忽略此项，仍用 execd uid=0。
   */
  injectGatewayHosts?: (input: {
    sandboxId: string;
    bind: { hostname: string; ip: string };
  }) => Promise<GatewayHostsInjectResult>;
  /**
   * Sidecar-only delivery of per-Attempt traffic-audit ingest config (#1484 Phase 2).
   * Defaults to `docker exec` (Docker) or `kubectl exec -c egress` (Kubernetes).
   */
  injectTrafficAuditSidecar?: (input: {
    sandboxId: string;
    kubernetes: boolean;
    payload: SidecarTrafficAuditConfigPayload;
    gatewayBind?: { hostname: string; ip: string };
  }) => Promise<SidecarTrafficAuditInjectResult>;
  /** 可选洁净预热沙箱池（严格一次性消费，绝不复用脏容器）。 */
  warmPool?: CleanSandboxPool;
}

export function assertInspectedSharedAssetsVolume(
  inspected: unknown,
  volumeName: string,
  jobId: string,
  generation?: string,
  casScopeHash?: string,
): void {
  if (!inspected || typeof inspected !== "object") {
    throw new Error("shared assets volume inspect is not JSON");
  }
  if (isSharedAssetsCasVolumeName(volumeName)) {
    const scopeHash = casScopeHash?.trim();
    if (!scopeHash) {
      throw new Error("shared_assets_cas_scope_missing: 挂载 CAS 共享资产卷必须提供作用域哈希以校验项目隔离");
    }
    assertSharedAssetsCasVolumeOwnership(inspected, {
      volumeName,
      scopeHash,
    });
    return;
  }
  if (generation) {
    assertDockerOnDemandVolumeOwnership(inspected, {
      jobId,
      volumeGeneration: generation,
      volumeName,
    });
    return;
  }
  assertSharedAssetsVolumeOwnership(inspected, volumeName, jobId);
}

export async function inspectPreparedSharedAssetsVolume(
  volumeName: string,
  jobId: string,
  generation?: string,
  casScopeHash?: string,
): Promise<void> {
  const raw = await docker("volume", "inspect", volumeName, "--format", "{{json .}}");
  let inspected: unknown;
  try {
    inspected = JSON.parse(raw);
  } catch {
    throw new Error("shared assets volume inspect is not JSON");
  }
  assertInspectedSharedAssetsVolume(inspected, volumeName, jobId, generation, casScopeHash);
}

/** Only fixed signals survive: SDK response bodies, messages, stacks and env stay out of audit. */
export function describeProvisionFailure(error: unknown, stage: ProvisionFailureDiagnostic["stage"], sessionObserved: boolean, cancelled: boolean): ProvisionFailureDiagnostic {
  const own = (value: unknown, key: string): unknown => {
    if (!value || typeof value !== "object") return undefined;
    try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
  };
  const sources = [error, own(error, "error"), own(error, "cause")];
  const text = sources.flatMap(value => [typeof value === "string" ? value : undefined, own(value, "message"), own(value, "code")])
    .filter((value): value is string => typeof value === "string").map(value => value.slice(0, 8192)).join(" ");
  const status = sources.map(value => own(value, "statusCode")).find(value => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599);
  return { stage, session_observed: sessionObserved, cancelled, http_status: typeof status === "number" ? status : null,
    signals: { execd_distribution_failed: /(?:DOCKER::)?SANDBOX_EXECD_DISTRIBUTION_FAILED/i.test(text),
      broken_pipe: /broken pipe|\bEPIPE\b/i.test(text), connection_reset: /connection reset|\bECONNRESET\b/i.test(text),
      timeout: /timed?\s*out|timeout|\bETIMEDOUT\b/i.test(text) } };
}

async function reportProvisionFailure(input: ProvisionInput, diagnostic: ProvisionFailureDiagnostic): Promise<void> {
  try {
    await input.onFailure?.(diagnostic);
  } catch {
    console.error("[opensandbox] provision failure diagnostic persistence failed");
  }
}

class OpenSandboxSecurityError extends Error {}

/** 只处理本次创建或独占移交的句柄，先记诊断，再定向回收。 */
export async function admitOpenSandboxSession(
  client: OpenSandboxClient, session: OpenSandboxSession, input: ProvisionInput, backend: SecurityBackend,
  warm?: { onReject?: () => void; onCleanupFailure?: (sandboxId: string, error: Error) => void },
): Promise<void> {
  const id = session.id;
  const reason = await securityViolation(session, backend, input.signal);
  if (!reason) return;

  // 预热拒绝早于租约改绑；定向清理前必须先告诉调度器外部效果已开始。
  warm?.onReject?.();
  const error = new OpenSandboxSecurityError(`OPENSANDBOX_SECURITY_REJECTED: ${backend} ${reason}`);
  await reportProvisionFailure(input, describeProvisionFailure(error, "runtime_contract", true, input.signal?.aborted === true));
  const validId = validSandboxId(id);
  let confirmed = false;
  try {
    if (validId) {
      await session.kill();
      confirmed = true;
    }
  } catch { /* 由属主销毁回执确认最终结果。 */ }
  try { await session.close(); } catch { /* 连接关闭结果不能证明容器是否仍存在。 */ }
  if (validId && client.destroy) {
    try {
      await client.destroy(id);
      confirmed = true;
    } catch { confirmed = false; }
  }
  if (!confirmed) {
    error.message += "; cleanup_failed";
    warm?.onCleanupFailure?.(validId ? id : "invalid", error);
  }
  throw error;
}

export class OpenSandboxRunner implements SandboxRunner {
  readonly supportsExternalCreateFence = true;
  private readonly sessions = new Map<string, OpenSandboxSession>();
  private readonly provisioning = new Map<string, () => Promise<void>>();
  private readonly terminals = new Map<string, Set<SandboxTerminalSession>>();

  constructor(
    private readonly client: OpenSandboxClient,
    private readonly gateway?: { bind: OpenSandboxGatewayBinder },
    private readonly options: OpenSandboxRunnerOptions = {},
  ) {}

  async provision(input: ProvisionInput): Promise<RunHandle> {
    if (input.signal?.aborted) throw new Error("provision 已取消");
    const kubernetes = this.options.kubernetesResources ?? false;
    const backend = hostSecurityBackend(kubernetes, input.kubernetesResources);
    const snapshotMounts = input.workspaceSnapshotMounts ?? [];
    if (snapshotMounts.length > 0 && kubernetes) {
      throw new RuntimeImageContractError("workspace_snapshot_runtime_unsupported: 只读工作区快照仅支持 local-docker 模式");
    }
    if (input.sharedAssetsMount && !kubernetes) {
      const inspect = this.options.inspectSharedAssetsVolume ?? inspectPreparedSharedAssetsVolume;
      await inspect(
        input.sharedAssetsMount.volumeName,
        input.jobId,
        input.sharedAssetsMount.generation,
        input.sharedAssetsMount.casScopeHash,
      );
    }
    const key = `${input.jobId}:${input.attemptId}`;
    const resolvedInput: ProvisionInput = {
      ...input,
      kubernetesResources: kubernetes,
    };
    let created: Promise<OpenSandboxSession> | undefined;
    let session: OpenSandboxSession | undefined;
    let warmSessionIdForHandoff: string | undefined;
    let stage: ProvisionFailureDiagnostic["stage"] = "create";
    let cancelled = false;
    let cleanup: Promise<void> | undefined;
    const discard = (owned: OpenSandboxSession) => cleanup ??= this.destroyResource({
      resourceId: owned.id, jobId: input.jobId, attemptId: input.attemptId,
    }).catch(err => warnSwallowedError("opensandbox", "cleanup_failed_provision_session", err, {
      jobId: input.jobId, attemptId: input.attemptId,
    }));
    // 整次准备只有一个取消入口。核验前不暴露创建句柄，已登记的会话只清理一次。
    this.provisioning.set(key, async () => {
      cancelled = true;
      if (session && this.sessions.get(session.id) === session) await discard(session);
    });
    try {
      let warmSession: OpenSandboxSession | undefined;
      if (this.options.warmPool) {
        warmSession = await this.options.warmPool.acquire(resolvedInput, { refillOnMiss: false });
      }
      if (warmSession) {
        warmSessionIdForHandoff = warmSession.id;
        session = warmSession;
        // 在 signal?.aborted 与 rebindLease 之前即登记会话，确保任何失败路径都能直接 kill 活容器。
        this.sessions.set(warmSession.id, warmSession);
        if (cancelled || input.signal?.aborted) throw new Error("provision 已取消");
        input.onExternalCreateStart?.();
        if (this.client.rebindLease) {
          await this.client.rebindLease({
            sandboxId: warmSession.id,
            jobId: input.jobId,
            attemptId: input.attemptId,
          });
        }
        // 不在此处提前调用 completeHandoff：rebindLease 后仍需执行 tool-manifest / 手册校验与网关绑定，
        // 在 provision() 返回给 dispatcher 落库 jobs.sandbox_id 前统一由 finally 块释放移交保护，
        // 避免 Reaper 泳道 5 在途扫描误杀正在准备的真实任务沙箱。
      } else {
        const createInput = mapOpenSandboxCreateInput(resolvedInput);
        const createCold = async (): Promise<OpenSandboxSession> => {
          if (cancelled || input.signal?.aborted) throw new Error("provision 已取消");
          if (this.client.managesOutboundCreateFence === true) {
            createInput.onBeforeOutboundCreate = input.onExternalCreateStart;
          } else {
            input.onExternalCreateStart?.();
          }
          created = this.client.create(createInput);
          return await awaitProvisionSession(created, input.signal);
        };
        const poolStats = this.options.warmPool?.stats();
        const maxEvictions = poolStats ? Math.min(16, Math.max(1, poolStats.idleCount + poolStats.inflightRefills)) : 0;
        let evictions = 0;
        for (;;) {
          try {
            session = await createCold();
            break;
          } catch (createError) {
            if (
              this.options.warmPool
              && evictions < maxEvictions
              && !cancelled && !input.signal?.aborted
              && isWorkerPlaneNoCapacityError(createError)
              && await this.options.warmPool.evictOldestIdle(createInput)
            ) {
              evictions += 1;
              continue;
            }
            throw createError;
          }
        }
        await admitOpenSandboxSession(this.client, session, resolvedInput, backend);
        this.sessions.set(session.id, session);
      }
      if (cancelled || input.signal?.aborted) throw new Error("provision 已取消");
      // 冷创建拿到业务槽位后才补池，避免异步换桶与本次创建争用同一租约。
      if (!warmSession) void this.options.warmPool?.warm(resolvedInput);
      const live = session;
      const host = createOpenSandboxRuntimeHost(live);
      stage = "runtime_contract";
      const snapshotMountChecks = snapshotMounts.map((mount) => ` && test -d ${mount.mountPath}`).join("");
      const contractResult = await host.run(
        `test -d /workspace && test -x /bin/sh${snapshotMountChecks} && cat /opt/deepsonar/tool-manifest.json`,
        { timeoutMs: 15_000, idempotent: true },
      );
      if (contractResult.exitCode !== 0) {
        throw new RuntimeImageContractError("runtime image missing /workspace, /bin/sh, or tool manifest");
      }
      if (input.sharedAssetsMount || snapshotMounts.length > 0) {
        stage = "shared_assets";
        // 保持同一沙箱探测命令串行：防止刚启动沙箱经 host.docker.internal 代理并发执行两条 POST /command 时触发 30 秒挂起与 502 BACKEND_RESPONSE_FAILED。
        const mounts = await host.run("cat /proc/mounts", { timeoutMs: 5_000, idempotent: true });
        if (mounts.exitCode !== 0) throw new RuntimeImageContractError("shared assets mount probe failed");
        if (input.sharedAssetsMount) {
          assertSharedAssetsGuestMount(mounts.stdout);
          const subtreeProbe = await host.run(sharedAssetsPublishedSubtreeProbeCommand(), { timeoutMs: 5_000, idempotent: true });
          if (subtreeProbe.exitCode !== 0) {
            throw new OnDemandVolumeAdmissionError(
              "VOLUME_ROOT_EXPOSED",
              "来宾共享资产挂载点暴露了卷根、staging 或 host-meta 私有目录",
            );
          }
        }
        for (const mount of snapshotMounts) {
          assertSharedAssetsGuestMount(mounts.stdout, mount.mountPath);
        }
        await ensureSharedAssetsParentWritable(live, host, {
          repair: kubernetes
            ? "execd"
            : (this.options.repairSharedAssetsParent ?? ((repair) => repairSharedAssetsParentViaDockerExec(repair))),
        });
      }
      stage = "runtime_contract";
      const manifest = parseToolManifest(contractResult.stdout);
      if (input.expectedContract && manifest.contract !== input.expectedContract) {
        throw new RuntimeImageContractError(`runtime contract mismatch: expected ${input.expectedContract}, got ${manifest.contract ?? "missing"}`);
      }
      if (input.expectedToolsManifestSha256) {
        const expected = input.expectedToolsManifestSha256.replace(/^sha256:/i, "").trim().toLowerCase();
        const embeddedRaw = (manifest as { sha256?: unknown }).sha256;
        const embedded = typeof embeddedRaw === "string"
          ? embeddedRaw.replace(/^sha256:/i, "").trim().toLowerCase()
          : "";
        // 已通过上一步 cat 读取完整清单文本，先在宿主侧离线计算 SHA-256 避免多余 execd 往返；
        // 仅当离线摘要与内嵌摘要均未命中时，再回退沙箱内 sha256sum 校验原始字节（兼容 #629）。
        const inlineHash = createHash("sha256").update(contractResult.stdout, "utf8").digest("hex");
        let matched = Boolean(expected) && (inlineHash === expected || embedded === expected);
        if (expected && !matched) {
          const hashResult = await host.run("sha256sum /opt/deepsonar/tool-manifest.json | cut -d' ' -f1", { timeoutMs: 5_000, idempotent: true });
          const fileHash = hashResult.exitCode === 0 ? hashResult.stdout.trim().toLowerCase() : "";
          matched = fileHash === expected;
        }
        if (!matched) {
          throw new RuntimeImageContractError("tool manifest sha256 mismatch");
        }
      }
      const expectedManual = input.expectedRuntimeManual;
      if (input.requireRuntimeManual || expectedManual) {
        stage = "runtime_manual";
        if (input.requireRuntimeManual) {
          if (!expectedManual
            || typeof expectedManual.version !== "string" || expectedManual.version.trim() === ""
            || typeof expectedManual.sha256 !== "string" || expectedManual.sha256.trim() === ""
            || expectedManual.count === undefined || expectedManual.count === null) {
            throw new RuntimeImageContractError("official Job snapshot is missing frozen runtime manual metadata");
          }
        }
        const manual = manifest.manual;
        if (!manual) throw new RuntimeImageContractError("runtime image missing runtime manual metadata");
        if (manual.contract !== RUNTIME_MANUAL_CONTRACT || manual.path !== RUNTIME_MANUAL_INDEX_PATH) {
          throw new RuntimeImageContractError("runtime manual metadata contract or path mismatch");
        }
        if (expectedManual?.contract && manual.contract !== expectedManual.contract) {
          throw new RuntimeImageContractError("runtime manual contract mismatch");
        }
        if (expectedManual?.path && manual.path !== expectedManual.path) {
          throw new RuntimeImageContractError("runtime manual path mismatch");
        }
        if (expectedManual?.version && manual.version !== expectedManual.version) {
          throw new RuntimeImageContractError("runtime manual version mismatch");
        }
        if (expectedManual?.sha256 && manual.sha256 !== expectedManual.sha256.replace(/^sha256:/, "")) {
          throw new RuntimeImageContractError("runtime manual sha256 mismatch");
        }
        if (expectedManual?.count !== undefined && expectedManual.count !== null && manual.count !== expectedManual.count) {
          throw new RuntimeImageContractError("runtime manual entry count metadata mismatch");
        }
        const manualResult = await host.run(
          `test -f ${RUNTIME_MANUAL_INDEX_PATH} && test -r ${RUNTIME_MANUAL_INDEX_PATH} && cat ${RUNTIME_MANUAL_INDEX_PATH}`,
          { timeoutMs: 15_000, idempotent: true },
        );
        if (manualResult.exitCode !== 0) throw new RuntimeImageContractError("runtime image missing readable runtime manual index");
        const index = parseRuntimeManualIndex(manualResult.stdout);
        if (input.expectedRuntimeImageKey && index.image_key !== input.expectedRuntimeImageKey) {
          throw new RuntimeImageContractError("runtime manual image key mismatch");
        }
        if (index.manual_sha256 !== manual.sha256 || index.manual_version !== manual.version) {
          throw new RuntimeImageContractError("runtime manual index does not match manifest metadata");
        }
        if (manual.count !== index.entries.length) {
          throw new RuntimeImageContractError("runtime manual entry count does not match manifest metadata");
        }
      }
      let gatewayBind: { hostname: string; ip: string } | undefined;
      if (live.remoteGatewayIp) {
        stage = "gateway";
        await verifyRemoteGateway(live, live.remoteGatewayIp);
      } else if ((input.network === "restricted" || input.network === "egress") && this.gateway && input.gatewayUpstreamUrl) {
        stage = "gateway";
        gatewayBind = await bindGatewayHostnameAsRoot(live, host, {
          bind: () => this.gateway!.bind({
            sandboxId: live.id,
            upstreamUrl: input.gatewayUpstreamUrl!,
            image: input.image,
            signal: input.signal,
          }),
          injectHosts: kubernetes
            ? undefined
            : (bind) => this.options.injectGatewayHosts
              ? this.options.injectGatewayHosts({ sandboxId: live.id, bind })
              : injectGatewayHostsViaDockerExec({ sandboxId: live.id, bind }),
        });
      }
      if (input.network === "egress" && input.trafficAudit?.enabled) {
        const sidecarPayload = buildSidecarTrafficAuditConfigPayload({
          jobId: input.jobId,
          attemptId: input.attemptId,
          trafficAudit: input.trafficAudit,
        });
        if (sidecarPayload) {
          const delivered = await (
            this.options.injectTrafficAuditSidecar
              ? this.options.injectTrafficAuditSidecar({
                  sandboxId: live.id,
                  kubernetes: Boolean(kubernetes),
                  payload: sidecarPayload,
                  gatewayBind,
                })
              : kubernetes
                ? injectTrafficAuditConfigToKubernetesSidecar({
                    sandboxId: live.id,
                    payload: sidecarPayload,
                  })
                : injectTrafficAuditConfigToDockerSidecar({
                    sandboxId: live.id,
                    payload: sidecarPayload,
                    gatewayBind,
                  })
          ).catch(() => ({
            method: (kubernetes ? "kubectl-exec" : "docker-exec") as "kubectl-exec" | "docker-exec",
            exitCode: 1,
            target: live.id,
            errorCode: TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE,
          }));
          if (delivered.exitCode !== 0) {
            // Capture delivery failure must not abort the authorized Job; without attach handshake,
            // the Scheduler closes the capture session as `not_attached` instead of silently complete.
            // Never log raw command errors, payloads, tokens, or URLs.
            const errorCode = delivered.errorCode ?? TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE;
            console.warn(
              `[opensandbox] traffic-audit sidecar config delivery failed job=${input.jobId} attempt=${input.attemptId} sandbox=${live.id} method=${delivered.method} exit=${delivered.exitCode} code=${errorCode}`,
            );
          }
        }
      }
      if (cancelled || input.signal?.aborted) throw new Error("provision 已取消");
      live.onDelivered?.();
      return { sandboxId: live.id };
    } catch (error) {
      // 权限拒绝已按创建句柄清理，不得再扫描同标签资源。
      if (error instanceof OpenSandboxSecurityError) throw error;
      const diagnostic = describeProvisionFailure(error, stage, Boolean(session), cancelled || input.signal?.aborted === true);
      await reportProvisionFailure(input, diagnostic);
      if (session) await discard(session);
      const cleanedLeftovers = session || diagnostic.cancelled
        ? 0 : await this.destroyByLabels(input.jobId, input.attemptId).catch(() => -1);
      // 先把迟到句柄的清理接上，保证它不依赖下面那条纯诊断查询（评审 r3）。
      if (created) {
        void created.then(async (late) => {
          if (late.id === session?.id) return;
          await this.destroyResource({ resourceId: late.id, jobId: input.jobId, attemptId: input.attemptId }).catch((err) => warnSwallowedError("opensandbox", "cleanup_late_provision_session", err, { jobId: input.jobId, attemptId: input.attemptId }));
        }).catch(() => { /* best-effort: primary create rejection is already handled above */ });
      }
      // #1309：只有在 create 阶段明确收到 5xx、未观察到 session、未被取消、无传输中断/超时信号，
      // 且通过宿主侧权威 verifyAbsent 实查确认零残留沙箱时，才向宿主上报 host_verified_absent。
      // 绝不凭错误文本、本地无句柄或部分列表推断无残留。
      if (
        input.onHostVerifiedAbsent
        && this.client.verifyAbsent
        && stage === "create"
        && !session
        && !diagnostic.cancelled
        && diagnostic.http_status !== null
        && diagnostic.http_status >= 500
        && diagnostic.http_status <= 599
        && !diagnostic.signals.timeout
        && !diagnostic.signals.broken_pipe
        && !diagnostic.signals.connection_reset
        && cleanedLeftovers >= 0
      ) {
        // 纯诊断：不 await，慢/不返回的宿主查询不得拖住原始失败与上面的清理（评审 r3）。
        const proof: ProvisionHostAbsenceProof = {
          stage: "create",
          http_status: diagnostic.http_status,
          list_count: 0,
          cleaned_leftovers: cleanedLeftovers,
        };
        void this.client.verifyAbsent({ jobId: input.jobId, attemptId: input.attemptId })
          .then((absent) => {
            if (absent === true) input.onHostVerifiedAbsent?.(proof);
          })
          .catch((err) => warnSwallowedError("opensandbox", "verify_absent_diagnostic", err, { jobId: input.jobId, attemptId: input.attemptId }));
      }
      throw error;
    } finally {
      if (warmSessionIdForHandoff !== undefined) {
        this.options.warmPool?.completeHandoff(warmSessionIdForHandoff);
      }
      this.provisioning.delete(key);
    }
  }

  async cancelProvision(input: { jobId: string; attemptId: string }): Promise<void> {
    const cancel = this.provisioning.get(`${input.jobId}:${input.attemptId}`);
    if (cancel) return cancel();
    await this.destroyByLabels(input.jobId, input.attemptId);
  }

  async destroy(handle: RunHandle): Promise<void> {
    const sessions = this.terminals.get(handle.sandboxId);
    this.terminals.delete(handle.sandboxId);
    if (sessions) {
      await Promise.allSettled([...sessions].map((session) => session.close()));
    }
    await this.destroyResource({ resourceId: handle.sandboxId, jobId: "", attemptId: "" });
    await this.waitUntilGone(handle.sandboxId);
  }

  async isAlive(handle: RunHandle): Promise<boolean> {
    const session = await this.sessionOf(handle.sandboxId);
    if (!session) return false;
    return evaluateOpenSandboxAlive({
      getState: () => session.getState(),
      probe: () => session.run("true", { timeoutMs: 5_000, idempotent: true }),
    });
  }

  async openTerminal(handle: RunHandle, input: TerminalOpenInput): Promise<SandboxTerminalSession> {
    const host = await this.ensureHost(handle);
    const cols = Math.max(20, Math.min(240, Math.trunc(input.cols)));
    const rows = Math.max(5, Math.min(100, Math.trunc(input.rows)));
    const process = await host.runAsync(
      `sh -c ${shellQuote("if command -v bash >/dev/null 2>&1; then exec bash -il; else exec /bin/sh -i; fi")}`,
      {
        cwd: "/workspace",
        env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
        pty: true,
      },
    );
    if (!process.resize) throw new Error("TERMINAL_RESIZE_UNSUPPORTED");
    let closed = false;
    const output = (async function* () {
      for await (const event of process) {
        if (event.type === "stdout" || event.type === "stderr") yield event.chunk;
      }
    })();
    const session: SandboxTerminalSession = {
      id: process.id ?? `term-${handle.sandboxId}`,
      output,
      write: async (data) => {
        if (closed) throw new Error("TERMINAL_SESSION_CLOSED");
        await process.write(data);
      },
      resize: async (nextCols, nextRows) => {
        if (closed) throw new Error("TERMINAL_SESSION_CLOSED");
        await process.resize?.(nextCols, nextRows);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        this.terminals.get(handle.sandboxId)?.delete(session);
        await process.kill("terminal_close").catch(() => undefined);
      },
    };
    const sessions = this.terminals.get(handle.sandboxId) ?? new Set<SandboxTerminalSession>();
    if (sessions.size >= 4) {
      await session.close();
      throw new Error("TERMINAL_SESSION_LIMIT");
    }
    sessions.add(session);
    this.terminals.set(handle.sandboxId, sessions);
    await session.resize(cols, rows);
    return session;
  }

  hostOf(handle: RunHandle): RuntimeHost | undefined {
    const session = this.sessions.get(handle.sandboxId);
    return session ? createOpenSandboxRuntimeHost(session) : undefined;
  }

  async ensureHost(handle: RunHandle): Promise<RuntimeHost> {
    const session = await this.sessionOf(handle.sandboxId);
    if (!session) throw new Error(`沙箱 ${handle.sandboxId} 不在注册表（可能已被回收）`);
    return createOpenSandboxRuntimeHost(session);
  }

  async listResources(filter?: { jobId?: string; attemptId?: string }): Promise<RuntimeResource[]> {
    return (await this.client.list(filter)).filter(isManagedRuntimeResource);
  }

  /** #1309：只查本次 create 命中的那台宿主；无法确认宿主时返回 null。 */
  async listOnCreateHost(filter: { jobId: string; attemptId: string }): Promise<RuntimeResource[] | null> {
    const list = this.client.listOnCreateHost;
    if (!list) return null;
    const resources = await list.call(this.client, filter);
    return resources === null ? null : resources.filter(isManagedRuntimeResource);
  }

  /** 为经单宿主核验采纳的沙箱补齐 worker 平面租约；底层未实现或原创建宿主未知时返回 false。 */
  async recordAdoptedLease(input: { sandboxId: string; jobId: string; attemptId: string }): Promise<boolean> {
    const record = this.client.recordAdoptedLease;
    if (!record) return false;
    return record.call(this.client, input);
  }

  async destroyResource(resource: RuntimeResource): Promise<void> {
    if (!validSandboxId(resource.resourceId)) throw new Error("OPENSANDBOX_INVALID_SANDBOX_ID");
    const cached = this.sessions.get(resource.resourceId);
    this.sessions.delete(resource.resourceId);
    if (cached) {
      await cached.kill().catch((err) => warnSwallowedError("opensandbox", "destroy_cached_session_kill", err));
      await cached.close().catch(() => { /* best-effort: cached session transport may already be closed after kill */ });
    }
    // Always invoke client.destroy when present. Worker-plane leases are
    // released only there; returning after a sessions-cache hit leaked them.
    if (this.client.destroy) {
      await this.client.destroy(resource.resourceId);
      return;
    }
    if (cached) return;
    const session = await this.client.connect(resource.resourceId);
    if (!session) return;
    if (session.id !== resource.resourceId) {
      await session.close();
      throw new Error("OPENSANDBOX_SANDBOX_ID_MISMATCH");
    }
    await session.kill();
    await session.close();
  }

  /** 清理洁净预热池中某个已退役或刷新镜像的空闲容器。 */
  async invalidateWarmPoolImage(imageRef: string): Promise<number> {
    return this.options.warmPool ? this.options.warmPool.invalidateImage(imageRef) : 0;
  }

  /** 返回当前空闲预热池持有的容器 ID 列表。 */
  listWarmPoolSandboxIds(): string[] {
    return this.options.warmPool ? this.options.warmPool.listIdleSandboxIds() : [];
  }

  /** 返回当前预热池全部受保护租约句柄（空闲容器 + 移交在途 + 补池在途 attempt_id）。 */
  listWarmPoolProtectedLeases(): WarmPoolLeaseProtection {
    return this.options.warmPool
      ? this.options.warmPool.listProtectedLeaseHandles()
      : { sandboxIds: [], inflightAttemptIds: [] };
  }

  /**
   * 清理遗留的无主 warm-pool 孤儿容器。
   * 即使当前进程 warmPoolSize === 0（无活池实例），仍扫描并清理上次开启预热池遗留的无主容器。
   */
  async cleanupWarmPoolOrphans(activeSandboxIds?: ReadonlySet<string>): Promise<WarmPoolOrphanCleanupResult> {
    if (this.options.warmPool) {
      return this.options.warmPool.cleanupOrphans(activeSandboxIds);
    }
    return cleanupWarmPoolOrphansWithClient(this.client, {
      protectedSandboxIds: activeSandboxIds,
    });
  }

  /** 优雅退出时销毁所有空闲与在途预热池容器。 */
  async close(): Promise<void> {
    await this.options.warmPool?.close();
  }

  private async sessionOf(id: string): Promise<OpenSandboxSession | undefined> {
    const cached = this.sessions.get(id);
    if (cached) return cached;
    const session = await this.client.connect(id);
    if (session) this.sessions.set(id, session);
    return session;
  }

  private async destroyByLabels(jobId: string, attemptId: string): Promise<number> {
    const listed = this.client.listOnCreateHost
      ? await this.client.listOnCreateHost({ jobId, attemptId })
      : await this.client.list({ jobId, attemptId });
    if (listed === null) return -1;
    const matches = listed.filter(item => item.jobId === jobId && item.attemptId === attemptId);
    if (!matches.length) return 0;
    if (matches.length !== 1 || !validSandboxId(matches[0].resourceId)
      || listed.filter(item => item.resourceId === matches[0].resourceId).length !== 1) return -1;
    await this.destroyResource(matches[0]);
    return 1;
  }

  private async waitUntilGone(resourceId: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const items = await this.client.list();
      if (!items.some((item) => item.resourceId === resourceId)) return;
      await this.destroyResource({ resourceId, jobId: "", attemptId: "" }).catch((err) => warnSwallowedError("opensandbox", "wait_until_gone_destroy_retry", err));
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    throw new Error(`OPENSANDBOX_DESTROY_LEFTOVER: ${resourceId}`);
  }
}

export {
  TRANSIENT_UPLOAD_RE,
  classifyOpenSandboxUploadFault,
  createSdkOpenSandboxClient,
  isOpenSandboxUploadFailureMessage,
  isTransientOpenSandboxUploadError,
  writeFilesWithRetry,
} from "./opensandbox-sdk-client.js";
export type { OpenSandboxUploadFaultKind } from "./opensandbox-sdk-client.js";
