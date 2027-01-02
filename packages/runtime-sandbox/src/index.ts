/**
 * runtime-adapter：调度器与沙箱之间的唯一接口（ARCHITECTURE §5 / #162）
 * 实现可替换：noop（骨架）→ OpenSandbox（real 默认）。
 */

import type { RuntimeHost, RuntimeResource } from "./runtime-host.js";
export {
  STDIN_CLOSED_BEFORE_WRITE_CODE,
  StdinClosedBeforeWriteError,
  isStdinClosedBeforeWriteError,
} from "./runtime-host.js";
export type { RuntimeProcessObservation, RuntimeProcessDiagnostic, RuntimeCleanupDiagnostic, RuntimeKillCaller } from "./runtime-process-diagnostic.js";

export interface TrafficAuditProvisionConfig {
  enabled: boolean;
  /** Explicit TLS decryption consent; registering scope alone keeps this false. */
  allowTlsDecryption: boolean;
  /** Optional platform control / gateway hostnames used to classify traffic. */
  platformHosts?: string[];
  agentInstanceId?: string | null;
  agentRole?: string;
  /** Sidecar-only ingest base URL (e.g. http://deepsonar-gateway-proxy:3100/internal/traffic-audit/v1/attempts/:id). Never injected into main sandbox env. */
  ingestUrl?: string;
  /** Sidecar-only short-lived per-Attempt ingest token. Never injected into main sandbox env or snapshots. */
  ingestToken?: string;
}

export interface ProvisionInput {
  jobId: string;
  /** Scheduler 持久 Attempt 的稳定标识，所有外部资源必须带上该标签。 */
  attemptId: string;
  /** 仅允许 Scheduler 生成的低基数资源标签。 */
  resourceLabels?: Record<string, string>;
  image: string;
  env?: Record<string, string>;
  /** Scheduler-owned per-Job volume mounted read-only at /workspace/.deepsonar/shared. */
  sharedAssetsMount?: SharedAssetsMount;
  /** Scheduler-owned Canvas read-only snapshot volumes mounted under /workspace/.deepsonar/snapshots/<kind>. */
  workspaceSnapshotMounts?: WorkspaceSnapshotMount[];
  /** none=完全断网；restricted=仅平台必要通道；egress=允许 Worker 自主访问外网。 */
  network: "none" | "restricted" | "egress";
  /** 受管授权环境下的被动网络流量审计配置（#1484）；绝不扩大网络权限。 */
  trafficAudit?: TrafficAuditProvisionConfig;
  /** restricted 模式由固定目标 sidecar 代理的调度器模型 Gateway。 */
  gatewayUpstreamUrl?: string;
  /** 市场准入时冻结的镜像契约与工具清单摘要；provision 后再次复核。 */
  expectedContract?: string;
  expectedToolsManifestSha256?: string | null;
  /** Official images must expose the offline Worker tool manual at the fixed path. */
  requireRuntimeManual?: boolean;
  /** Manual metadata frozen with the trusted runtime-image version. */
  expectedRuntimeManual?: {
    contract?: string;
    path?: string;
    version?: string | null;
    sha256?: string | null;
    count?: number | null;
  } | null;
  /** Product identity frozen with the runtime-image snapshot. */
  expectedRuntimeImageKey?: string;
  /** 沙箱资源/权限硬限制（SEC-03）；缺省由实现给安全默认 */
  limits?: SandboxLimits;
  /**
   * Kubernetes ResourceName 不接受 Docker 专有的 `pids`。
   * 仍要求冻结 pidsLimit；只是不要写进 Pod resources。
   */
  kubernetesResources?: boolean;
  /** 冻结的 provision 总超时预算（秒）；用于对齐沙箱健康检查就绪超时。 */
  provisionTimeoutSec?: number;
  /** provision 超时/取消时必须中止外部资源创建。 */
  signal?: AbortSignal;
  /** Host-only diagnostic sink; never forwarded to the provider or Job snapshot. */
  onFailure?: (diagnostic: ProvisionFailureDiagnostic) => Promise<void>;
  /**
   * Host-only fail-closed fence invoked synchronously immediately before any
   * outbound sandbox create request or warm-pool lease handoff begins.
   */
  onExternalCreateStart?: () => void;
  /**
   * Host-only callback invoked ONLY after a create-stage explicit 5xx failure when the
   * runner confirmed via authoritative host `verifyAbsent` that zero sandboxes remain for
   * this `(jobId, attemptId)` (never inferred from error text or local DB absence).
   */
  onHostVerifiedAbsent?: (proof: ProvisionHostAbsenceProof) => void;
}

export interface ProvisionHostAbsenceProof {
  stage: "create";
  http_status: number;
  list_count: 0;
  cleaned_leftovers: number;
}

export interface ProvisionFailureDiagnostic {
  stage: "create" | "runtime_contract" | "shared_assets" | "runtime_manual" | "gateway";
  session_observed: boolean;
  cancelled: boolean;
  http_status: number | null;
  signals: { execd_distribution_failed: boolean; broken_pipe: boolean; connection_reset: boolean; timeout: boolean };
}

export interface SharedAssetsMount {
  /** Must be a Scheduler-owned deepsonar-assets-g* or deepsonar-assets-cas-g* volume/PVC created by the trusted host. */
  volumeName: string;
  /** Mandatory published subtree mounted read-only; volume root mounting is forbidden. */
  subPath: "published";
  /** Volume generation UUID bound to the owning Attempt (per-job volumes only). */
  generation?: string;
  /** Project/Finding isolation scope hash required when mounting an immutable CAS volume. */
  casScopeHash?: string;
}

export interface WorkspaceSnapshotMount {
  /** Must be a Scheduler-owned deepsonar-ws-snap-g* read-only volume. */
  volumeName: string;
  snapshotId: string;
  kind: "source_baseline" | "build_and_index_cache" | "analysis_context";
  contentSha256: string;
  mountPath: string;
}

export interface SandboxLimits {
  /** CPU 核数（NanoCpus） */
  cpu?: number;
  /** 内存上限 MiB */
  memoryMiB?: number;
  /** PID 数上限（防 fork 炸弹） */
  pidsLimit?: number;
  /** 去掉全部 Linux capability（默认 true） */
  capDropAll?: boolean;
  /** no-new-privileges（默认 true） */
  noNewPrivileges?: boolean;
}

export interface RunHandle {
  sandboxId: string;
}

export interface TerminalOpenInput {
  cols: number;
  rows: number;
}

export interface SandboxTerminalSession {
  id: string;
  output: AsyncIterable<string>;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  close(): Promise<void>;
}

export interface SandboxRunner {
  /** True only when provision() guarantees invoking input.onExternalCreateStart before any external create/handoff. */
  readonly supportsExternalCreateFence?: boolean;
  provision(input: ProvisionInput): Promise<RunHandle>;
  /** 取消尚未返回句柄的 provision，必须销毁已创建或正在创建的资源。 */
  cancelProvision(input: { jobId: string; attemptId: string }): Promise<void>;
  destroy(handle: RunHandle): Promise<void>;
  /** Reaper 探测：控制通道是否存活（§3.3 lease 依据） */
  isAlive(handle: RunHandle): Promise<boolean>;
  /** Optional, provider-backed PTY in the existing Job sandbox. */
  openTerminal(handle: RunHandle, input: TerminalOpenInput): Promise<SandboxTerminalSession>;
  /** Sync cache only. Missing after process restart until ensureHost reconnects. */
  hostOf(handle: RunHandle): RuntimeHost | undefined;
  /** Reconnect a persisted provider resource so Scheduler restart can resume exec/PTY. */
  ensureHost(handle: RunHandle): Promise<RuntimeHost>;
  listResources(filter?: { jobId?: string; attemptId?: string }): Promise<RuntimeResource[]>;
  /** #1309: host-scoped lookup for one create attempt; `null` when the create host is unknown. */
  listOnCreateHost?(filter: { jobId: string; attemptId: string }): Promise<RuntimeResource[] | null>;
  /** 为经单宿主核验采纳的沙箱补齐 worker 平面租约，使后续受管清理可定向销毁。 */
  recordAdoptedLease?(input: { sandboxId: string; jobId: string; attemptId: string }): Promise<boolean>;
  destroyResource(resource: RuntimeResource): Promise<void>;
}

/** Phase 0 骨架：不起真实沙箱，只走状态机 */
export class NoopRunner implements SandboxRunner {
  async provision(input: ProvisionInput): Promise<RunHandle> {
    if (input.signal?.aborted) throw new Error("provision 已取消");
    return { sandboxId: `noop-${input.jobId}` };
  }
  async cancelProvision(): Promise<void> {}
  async destroy(_handle: RunHandle): Promise<void> {}
  async isAlive(_handle: RunHandle): Promise<boolean> {
    return true;
  }
  async openTerminal(): Promise<SandboxTerminalSession> {
    throw new Error("TERMINAL_PROVIDER_UNSUPPORTED");
  }
  hostOf(): RuntimeHost | undefined {
    return undefined;
  }
  async ensureHost(): Promise<RuntimeHost> {
    throw new Error("NOOP_HOST_UNSUPPORTED");
  }
  async listResources(): Promise<RuntimeResource[]> {
    return [];
  }
  async destroyResource(): Promise<void> {}
}

export type {
  RuntimeAsyncRunOptions,
  RuntimeCommandResult,
  RuntimeHost,
  RuntimeProcess,
  RuntimeProcessChunk,
  RuntimeResource,
  RuntimeRunOptions,
} from "./runtime-host.js";
export { assertWorkspaceWritePath, shellQuote } from "./runtime-host.js";
export { MODEL_REQUEST_POLICY_BASE_URL, MODEL_REQUEST_POLICY_PATH, MODEL_REQUEST_POLICY_SOURCE, modelRequestPolicyCommand } from "./model-request-policy.js";
export { DEFAULT_SHELL_COMMAND_TIMEOUT_SEC, PI_SHELL_COMMAND_TIMEOUT_ENV, PI_SHELL_COMMAND_TIMEOUT_PATH, PI_SHELL_COMMAND_TIMEOUT_SOURCE } from "./pi-shell-timeout.js";
export {
  DEFAULT_SHELL_OUTPUT_SPILL_CHARS,
  DEFAULT_SPILL_HEAD_CHARS,
  DEFAULT_SPILL_TAIL_CHARS,
  PI_SHELL_OUTPUT_SPILL_DIR,
  PI_SHELL_OUTPUT_SPILL_ENV,
  PI_SHELL_OUTPUT_SPILL_PATH,
  PI_SHELL_OUTPUT_SPILL_SOURCE,
} from "./pi-shell-output-spill.js";
export {
  DEEPSONAR_CONTROL_CLI_DIR,
  DEEPSONAR_CONTROL_CLI_ENV,
  DEEPSONAR_CONTROL_CLI_PATH,
  DEEPSONAR_CONTROL_CLI_SCRIPT_PATH,
  DEEPSONAR_CONTROL_CLI_SHIM_SOURCE,
  DEEPSONAR_CONTROL_CLI_SOURCE,
  prependControlCliPath,
} from "./control-cli.js";
export type {
  AgentCommandConfig,
  AgentMcpConfig,
  AgentSkillConfig,
  AgentSubAgentConfig,
} from "./runtime-agent-config.js";
export {
  DEFAULT_OPENSANDBOX_READY_TIMEOUT_SECONDS,
  GATEWAY_HOSTS_ROOT_GID,
  GATEWAY_HOSTS_ROOT_UID,
  GatewayHostsBindError,
  OPENSANDBOX_EXECD_ISOLATION_ENABLE,
  OPENSANDBOX_EXECD_ISOLATION_KEY,
  OpenSandboxRunner,
  awaitProvisionSession,
  bindGatewayHostnameAsRoot,
  createSdkOpenSandboxClient,
  evaluateOpenSandboxAlive,
  formatGatewayHostsBindFailure,
  gatewayHostsBindCommand,
  gatewayHostsDockerExecArgs,
  gatewayHostsResolveCommand,
  injectGatewayHostsViaDockerExec,
  injectGatewayHostsViaExecd,
  inspectPreparedSharedAssetsVolume,
  isGatewayHostsRootRun,
  mapOpenSandboxCreateInput,
  mapOpenSandboxNetworkPolicy,
  OPENSANDBOX_TRAFFIC_AUDIT_META,
  openSandboxCreateExtensions,
  openSandboxDockerContainerName,
  requireOpenSandboxLimits,
  resolveOpenSandboxReadyTimeoutSeconds,
  sharedAssetsPublishedSubtreeProbeCommand,
} from "./opensandbox.js";
export {
  TRANSIENT_UPLOAD_RE,
  classifyOpenSandboxUploadFault,
  isOpenSandboxUploadFailureMessage,
  isTransientOpenSandboxUploadError,
  normalizeOpenSandboxSdkError,
  writeFilesWithRetry,
} from "./opensandbox-sdk-client.js";
export type { OpenSandboxSdkOperation, OpenSandboxUploadFaultKind } from "./opensandbox-sdk-client.js";

export type {
  GatewayHostsInjectResult,
  GatewayHostsInjector,
  OpenSandboxGatewayBinder,
  OpenSandboxRunOptions,
  OpenSandboxRunnerOptions,
} from "./opensandbox.js";
export {
  OPENSANDBOX_ATTEMPT_META,
  OPENSANDBOX_EGRESS_IMAGE,
  OPENSANDBOX_EXECD_IMAGE,
  OPENSANDBOX_JOB_META,
  OPENSANDBOX_PIN_SCHEMA,
  OPENSANDBOX_SDK_VERSION,
  OPENSANDBOX_SERVER_IMAGE,
  assertOpenSandboxImmutableRef,
  assertOpenSandboxSdkVersion,
  isManagedRuntimeResource,
  readOpenSandboxPin,
} from "./opensandbox-version.js";
export type { OpenSandboxPin } from "./opensandbox-version.js";
export type { OpenSandboxClient, OpenSandboxConnection, OpenSandboxCreateInput, OpenSandboxSession } from "./opensandbox.js";
export {
  CONTAINER_REMOVE_MAX_ATTEMPTS,
  CONTAINER_REMOVE_RETRY_BASE_DELAY_MS,
  CONTAINER_REMOVE_TIMEOUT_MS,
  forceRemoveContainer,
  listDeepSonarContainers,
  parseDeepSonarContainerRows,
  readDockerWorkspaceFile,
  isNoSuchContainerError,
  removeContainerWithRetry,
  writeDockerHumanInboxFile,
  isDeepsonarGatewayNetwork,
  isDeepsonarRestrictedNetwork,
} from "./runtime-docker.js";
export {
  cleanupUnhealthyManagedGateway,
  DEFAULT_GATEWAY_CREATE_TIMEOUT_MS,
  DEFAULT_GATEWAY_UPSTREAM_SOCKET_DIR,
  GATEWAY_PROXY_SCRIPT,
  GATEWAY_UPSTREAM_SOCKET_NAME,
  gatewayCreateTimeoutMs,
  gatewayUpstreamHash,
  gatewayUpstreamSocketFromEnv,
  gatewayUpstreamSocketPath,
  type GatewayUpstreamSocket,
  gatewayProxyReuseAction,
  bindGatewayProxyToOpenSandboxNetwork,
  preheatManagedGateway,
  resetManagedGatewayStateForTests,
  setGatewayDockerForTests,
  shouldRemoveGatewayLeftover,
} from "./runtime-gateway.js";
export {
  bindGatewayProxyToKubernetesService,
  gatewayServiceManifest,
  readServiceClusterIP,
} from "./kubernetes-gateway.js";
export {
  DEEPSONAR_GATEWAY_PROXY_HOST,
  HUMAN_INBOX_WRITER_SCRIPT,
  RuntimeImageContractError,
  SHARED_ASSETS_JOB_LABEL,
  SHARED_ASSETS_MOUNT_PATH,
  SHARED_ASSETS_VOLUME_LABEL,
  WORKSPACE_RESERVED_ROOTS,
  assertReadableWorkspacePath,
  assertSharedAssetsGuestMount,
  assertSharedAssetsVolumeOwnership,
  bindProvisionAbortSignal,
  buildTerminalShellCommand,
  parseHumanInboxWorkspacePath,
  parseToolManifest,
  assertRuntimeManualLabel,
  parseRuntimeManualIndex,
  parseRuntimeManualMetadata,
  RUNTIME_MANUAL_CONTRACT,
  RUNTIME_MANUAL_INDEX_PATH,
  RUNTIME_MANUAL_LABEL,
  RUNTIME_MANUAL_ROOT_PATH,
  validateRuntimeManualPair,
  terminalShellCommand,
  writeTerminalInput,
} from "./runtime-shared.js";
export type { RuntimeManualIndex, RuntimeManualMetadata } from "./runtime-shared.js";
export {
  createSemanticToolState,
  discardPendingSemanticTools,
  materializationPathCollisions,
  normalizeRuntimeErrorDetails,
  parseRuntimeLine,
  redactRuntimeSecrets,
  resolveTerminalProcessOutcome,
  runRealAgent,
  runtimeCliEnv,
  skillMaterializationPath,
} from "./runtime-agent.js";
export type { DeepSonarContainer } from "./runtime-docker.js";
export type { CompletionNudgeDecision, RealAgentResult, RealAgentSpec, ReasoningEffort, RuntimeErrorDetails, SemanticToolState } from "./runtime-agent.js";
export { DEFAULT_SHARED_ASSETS_HELPER_IMAGE, DockerSharedAssetsVolumeManager, NoopSharedAssetsVolumeManager, assertSharedAssetManifestPaths, isMissingResourceError, managedSharedAssetsVolumeName } from "./shared-assets-volume.js";
export type {
  ManagedSharedAssetVolume,
  PreparationInput,
  SharedAssetOnDemandPublishInput,
  SharedAssetOnDemandReconcileInput,
  SharedAssetVolumeFile,
  SharedAssetVolumeRootResolver,
  SharedAssetsVolumeManager,
} from "./shared-assets-volume.js";
export { KubernetesSharedAssetsVolumeManager, readDefaultStorageClass } from "./kubernetes-shared-assets-volume.js";
export {
  OnDemandPublishError,
  OnDemandVolumeAdmissionError,
  SHARED_ASSETS_HOST_META_SUBDIR,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  SHARED_ASSETS_STAGING_SUBDIR,
  SHARED_ASSETS_VOLUME_META_FILE,
  assertDockerOnDemandContainerMount,
  assertDockerOnDemandVolumeOwnership,
  assertIsolatedOnDemandVolumeLayout,
  assertKubernetesOnDemandPodMount,
  assertNoOnDemandPathPrefixConflict,
  assertSafeOnDemandAssetRelativePath,
  buildDockerOnDemandMountSpec,
  buildKubernetesOnDemandMountSpec,
  evaluateOnDemandVolumeNeed,
  initializeOnDemandVolumeLayout,
  onDemandSharedAssetsVolumeName,
  publishFrozenAssetOnce,
  reconcilePendingPublish,
  resolveOnDemandVolumeLayout,
  verifyOnDemandVolumeLayoutOnDisk,
} from "./shared-assets-on-demand-volume.js";
export type {
  BuildDockerOnDemandMountInput,
  BuildKubernetesOnDemandMountInput,
  DockerOnDemandMountSpec,
  DockerOnDemandMountStrategy,
  ExpectedDockerOnDemandMount,
  ExpectedKubernetesOnDemandMount,
  KubernetesOnDemandMountSpec,
  OnDemandAssetSource,
  OnDemandPublishErrorCode,
  OnDemandVolumeAdmissionErrorCode,
  OnDemandVolumeLayout,
  OnDemandVolumeMetadata,
  OnDemandVolumeNeedDecision,
  OnDemandVolumeNeedInput,
  PrePublishCheckResult,
  PrePublishDenialReason,
  PublishCriticalSectionContext,
  PublishFrozenAssetOnceInput,
  PublishFrozenAssetOnceResult,
  ReconcilePendingPublishInput,
  ReconcilePendingPublishResult,
  VerifiedOnDemandVolumeLayout,
} from "./shared-assets-on-demand-volume.js";
export { CLI_SESSION_ADAPTERS } from "./cli-session-adapters.js";
export { projectNativeHumanSession, nativeHumanSessionCapability, nativeHumanSessionPath } from "./human-session-import.js";
export type { NativeHumanSession } from "./human-session-import.js";
export type {
  AgentCliSessionAdapter,
  SessionArtifact,
  SessionBundle,
  SupportedAgentCli,
} from "./cli-session-adapters.js";
export {
  DSH_PI_COMPAT_SYSTEM_PROMPT,
  formatDshTurnError,
  projectDshSystemPrompt,
} from "./dsh-request-frame.js";
export {
  DSH_GATEWAY_KEY_ENV,
  DSH_PI_AI_PLUGIN,
  DSH_PI_AI_PROTOCOLS,
  buildDshPiAiRuntimeProjection,
  defaultDshPiAiSettings,
  parseDshPiAiSettings,
  readOfficialLlmPiAiDocument,
  readOfficialLlmPiAiSettings,
} from "./dsh-pi-ai.js";
export type {
  DshPiAiProtocol,
  DshPiAiRuntimeProjection,
  DshPiAiSettings,
  OfficialLlmPiAiProfile,
} from "./dsh-pi-ai.js";
export {
  AGENT_CLI_RUNTIME_ADAPTERS,
  CONTROL_RUNTIME_CAPABILITIES,
  PI_RPC_HARD_MAX_BYTES,
  PI_RPC_MAX_EVENT_BYTES_DEFAULT,
  PiJsonlFramer,
  piRpcMaxEventBytes,
  agentCliIdsCompatibleWithImage,
  applyRuntimeOutput,
  applyRuntimeOutputText,
  parsePiJsonlRecord,
  REQUIRED_RUNTIME_CAPABILITIES,
  freezeAgentCliRuntime,
  getAgentCliRuntimeAdapter,
  requireAgentCliRuntimeAdapter,
  resolvePiCliLaunchFlags,
  resolvePiCliModelId,
  splitPiModelRef,
} from "./runtime-adapters.js";
export {
  PI_RPC_CHUNK_BYTES_DEFAULT,
  PI_RPC_CHUNK_HARD_MAX_BYTES,
  PI_RPC_CHUNK_MAX_PARTS,
  PI_RPC_CHUNK_MAX_PENDING,
  PI_RPC_CHUNK_TIMEOUT_MS,
  PI_RPC_CHUNK_TYPE,
  PI_RPC_CHUNK_MIN_BYTES,
  PiRpcChunkAssembler,
  isPiRpcChunkFrame,
  type PiRpcLimits,
  type PiRpcChunkFrame,
} from "./pi-rpc-chunking.js";
export { ACK_MEMORY, MAX_ACK_RETRIES, RETRYABLE_COMMANDS } from "./pi-rpc-driver.js";
export { PI_RPC_ARCHIVE_FIELD, PI_RPC_INLINE_BYTES, PI_RPC_PREVIEW_MAX_ELEMENTS, PI_RPC_REF_FIELD, PI_RPC_REF_FIELD_BYTES, PiRpcOutputCapture } from "./pi-rpc-output.js";
export type {
  AgentCliCapabilities,
  AgentCliId,
  AgentCliRuntimeSnapshot,
  AgentRuntimeProjectionInput,
  AdapterRuntimeState,
  AdapterResumeContext,
  AdapterStartContext,
  DshProviderRuntimeConfig,
  RuntimeAdapter,
} from "./runtime-adapters.js";
export {
  AGENT_RUNTIME_LAUNCH_SPEC_SCHEMA,
  buildAgentRuntimeLaunchSpecification,
} from "./agent-runtime-profile-adapters.js";
export type { AgentRuntimeLaunchSpecification } from "./agent-runtime-profile-adapters.js";
export {
  TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR,
  TRAFFIC_AUDIT_SIDECAR_CONFIG_PATH,
  TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE,
  TRAFFIC_AUDIT_SIDECAR_POD_NOT_FOUND_ERROR_CODE,
  buildSidecarTrafficAuditConfigPayload,
  injectTrafficAuditConfigToDockerSidecar,
  injectTrafficAuditConfigToKubernetesSidecar,
  openSandboxEgressDockerContainerName,
  trafficAuditSidecarInjectCommand,
} from "./traffic-audit-sidecar.js";
export type {
  SidecarStdinExec,
  SidecarTrafficAuditConfigPayload,
  SidecarTrafficAuditErrorCode,
  SidecarTrafficAuditInjectResult,
} from "./traffic-audit-sidecar.js";
export {
  isPiObservationalMemoryExpectedWorkerFailure,
} from "./pi-observational-memory.js";
export {
  CONTEXT_CONTRACT_VERSION,
  CONTEXT_MAX_COMPACTIONS,
  CONTEXT_MAX_EVENT_IDS,
  CONTEXT_MAX_JSON_BYTES,
  CONTEXT_MAX_TRANSFORMS,
  appendContextTransform,
  applyContextCompactedEvent,
  assertContextResume,
  contextCompactionEventFromRuntime,
  contextDigest,
  contextIdentity,
  contextTextDigest,
  createContextState,
  markContextCompactionUnobservable,
  stableContextJson,
  validateContextResume,
  validateContextState,
} from "./context-contract.js";
export type {
  ContextBoundary,
  ContextBudget,
  ContextCompactionEvent,
  ContextCompactionStatus,
  ContextIdentity,
  ContextObservation,
  ContextOmission,
  ContextResumeMatch,
  ContextResumeMismatch,
  ContextSource,
  ContextState,
  ContextTransformManifest,
  ContextTransformStage,
} from "./context-contract.js";

export {
  COMPLETION_ALREADY_ACCEPTED_CODE,
  matchesProcessInnerCompletionRefusal,
  matchesStructuredCompletionRefusal,
  type StructuredRunnerErrorCode,
} from "./completion-refusal.js";
export { hasInvalidProviderHeaders, sanitizeProviderCustomHeaders, isForbiddenProviderHeader,
  PROVIDER_CUSTOM_HEADER_LIMITS, type ProviderCustomHeaderResolution, type ProviderCustomHeaders } from "./provider-header-policy.js";
export {
  DockerWorkspaceSnapshotVolumeManager,
  NoopWorkspaceSnapshotVolumeManager,
  WORKSPACE_SNAPSHOT_GENERATION_LABEL,
  WORKSPACE_SNAPSHOT_ID_LABEL,
  WORKSPACE_SNAPSHOT_RECEIPT_LABEL,
  WORKSPACE_SNAPSHOT_SHA_LABEL,
  WORKSPACE_SNAPSHOT_SOURCE_BASELINE_MOUNT_PATH,
  WORKSPACE_SNAPSHOT_VOLUME_LABEL,
  workspaceSnapshotVolumeName,
  type EnsureWorkspaceSnapshotVolumeInput,
  type ManagedWorkspaceSnapshotVolume,
  type WorkspaceSnapshotVolumeManager,
} from "./workspace-snapshot-volume.js";
export {
  DEFAULT_WORKSPACE_UPLOAD_CONCURRENCY,
  MAX_MKDIR_BATCH_SIZE,
  ensureRuntimeHomeOnce,
  uploadWorkspaceFilesBatched,
  type UploadWorkspaceFilesOptions,
  type WorkspaceFileBatchHost,
} from "./runtime-file-batch.js";
export {
  CleanSandboxPool,
  DEFAULT_WARM_POOL_IDLE_TTL_MS,
  MAX_WARM_POOL_SIZE_PER_BUCKET,
  WARM_POOL_INSTANCE_META,
  WARM_POOL_JOB_META,
  WORKER_PLANE_NO_CAPACITY_CODE,
  WorkerPlaneNoCapacityError,
  cleanupWarmPoolOrphansWithClient,
  isWorkerPlaneNoCapacityError,
  resolveCleanPoolBucket,
  resolveWarmPoolMaxTotalSize,
  type CleanSandboxPoolEvent,
  type CleanSandboxPoolOptions,
  type CleanSandboxPoolStats,
  type WarmPoolLeaseProtection,
  type WarmPoolOrphanCleanupResult,
} from "./sandbox-pool.js";
export {
  DockerSharedAssetsCasVolumeManager,
  NoopSharedAssetsCasVolumeManager,
  SHARED_ASSETS_CAS_CATALOG_SHA_LABEL,
  SHARED_ASSETS_CAS_DIGEST_LABEL,
  SHARED_ASSETS_CAS_FILE_COUNT_LABEL,
  SHARED_ASSETS_CAS_READY_FILE,
  SHARED_ASSETS_CAS_SCHEMA,
  SHARED_ASSETS_CAS_SCHEMA_LABEL,
  SHARED_ASSETS_CAS_SCOPE_HASH_LABEL,
  SHARED_ASSETS_CAS_VOLUME_LABEL,
  assertSharedAssetsCasVolumeOwnership,
  buildCasReadonlyVerifyScript,
  computeSharedAssetsCasDigest,
  computeSharedAssetsCasScopeHash,
  isEligibleForSharedAssetsCas,
  isSharedAssetsCasVolumeName,
  sharedAssetsCasVolumeName,
  type EnsureSharedAssetsCasVolumeInput,
  type EnsureSharedAssetsCasVolumeResult,
  type ManagedSharedAssetsCasVolume,
  type SharedAssetsCasDigestResult,
  type SharedAssetsCasFileInput,
  type SharedAssetsCasVolumeManager,
} from "./shared-assets-cas-volume.js";
export {
  DEFAULT_TAR_FILE_MODE,
  DEFAULT_TAR_MAX_FILES,
  DEFAULT_TAR_MAX_FILE_BYTES,
  DEFAULT_TAR_MAX_TOTAL_BYTES,
  TAR_BLOCK_SIZE,
  TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE,
  TAR_PRECHECK_SYMLINK_EXIT_CODE,
  TarArchiveValidationError,
  WORKSPACE_ROOT,
  WORKSPACE_TAR_BASE64_EXTRACT_COMMAND,
  WORKSPACE_TAR_EXTRACT_COMMAND,
  buildWorkspaceTarArchive,
  buildWorkspaceTarBase64ExtractCommand,
  buildWorkspaceTarExtractCommand,
  buildWorkspaceTarPrecheckCommand,
  inspectWorkspaceTarArchive,
  normalizeWorkspaceTarRelativePath,
  sanitizeTarFileMode,
  splitUstarPath,
  uploadWorkspaceFilesViaTar,
  type BinaryTarStdinExecutor,
  type BuildWorkspaceTarOptions,
  type BuiltWorkspaceTarArchive,
  type ParsedWorkspaceTarEntry,
  type TarArchiveValidationErrorCode,
  type UploadWorkspaceFilesViaTarOptions,
  type UploadWorkspaceFilesViaTarResult,
  type WorkspaceTarUploadEntry,
} from "./runtime-tar-upload.js";
export {
  PRIVATE_JOB_FILES_FAILURE_OPERATIONS,
  PRIVATE_JOB_FILES_FAILURE_REASONS,
  parsePrivateJobFilesRejection,
  type MaterializePrivateJobFilesOptions,
  type PrivateJobFilesFailureEvent,
  type PrivateJobFilesFailureOperation,
  type PrivateJobFilesFailureReason,
} from "./private-job-files.js";
