import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SHARED_ASSETS_JOB_LABEL, SHARED_ASSETS_VOLUME_LABEL, assertSharedAssetsVolumeOwnership } from "./runtime-shared.js";
import {
  OnDemandPublishError,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  evaluateOnDemandVolumeNeed,
  initializeOnDemandVolumeLayout,
  onDemandSharedAssetsVolumeName,
  publishFrozenAssetOnce,
  reconcilePendingPublish,
  type PrePublishCheckResult,
  type PublishCriticalSectionContext,
  type PublishFrozenAssetOnceResult,
  type ReconcilePendingPublishResult,
} from "./shared-assets-on-demand-volume.js";
import {
  buildOpHelperName,
  opHelperKeepaliveCommand,
  publishOnDemandViaHelper,
  reconcileOnDemandViaHelper,
  type IsolatedHelperRunner,
} from "./shared-assets-docker-helper.js";
import type { SharedAssetsCasFileInput, SharedAssetsCasVolumeManager } from "./shared-assets-cas-volume.js";

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGED_VOLUME_NAME_RE = /^deepsonar-assets-g([0-9a-f]{32})$/;
const VOLUME_REMOVE_MAX_ATTEMPTS = 3;
const VOLUME_REMOVE_RETRY_BASE_DELAY_MS = 100;
export const SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS = 60_000;
/** 批量拷贝超时：一次 `docker cp` 的字节数不定，控制类命令的 60 秒窗口不适用。 */
export const DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS = 60_000;
export function sharedAssetsCopyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DEEPSONAR_ASSET_COPY_TIMEOUT_MS;
  const value = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= 3_600_000 ? value : DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS;
}
export const SHARED_ASSETS_GENERATION_LABEL = "deepsonar.shared_assets.generation";
const ALLOCATION_RECEIPT_LABEL = "deepsonar.shared_assets.allocation_receipt";
const ALLOCATION_RECEIPT_RE = /^[1-9]\d{0,18}$/;
const MAX_ALLOCATION_RECEIPT = 9223372036854775807n;

function assertValidAllocationReceipt(receipt: string): void {
  if (!ALLOCATION_RECEIPT_RE.test(receipt) || BigInt(receipt) > MAX_ALLOCATION_RECEIPT) {
    throw new Error("invalid shared-assets allocation receipt");
  }
}
const OCI_NAME_COMPONENT_RE = "[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?";
const IMMUTABLE_OCI_REF_RE = new RegExp(
  `^(?:${OCI_NAME_COMPONENT_RE}(?::[0-9]+)?/)*${OCI_NAME_COMPONENT_RE}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$`,
);

export const DEFAULT_SHARED_ASSETS_HELPER_IMAGE =
  "docker.io/library/busybox@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c";

/** Docker CLI 超时与普通命令失败使用稳定、可观测的错误类别区分。 */
export class DockerCommandTimeoutError extends Error {
  readonly code = "DOCKER_COMMAND_TIMEOUT";
  /** 固定字段：子命令与预算。**不**携带命令行参数（可能含 staging 路径/容器标识）。 */
  readonly subcommand: string;
  readonly timeoutMs: number;

  constructor(command: readonly string[], timeoutMs: number, cause?: unknown) {
    // 用户可见文案只留固定字段；参数原文（路径、容器 id）不外泄。
    super(`Docker 命令超时（${timeoutMs}ms）：docker ${command[0] ?? "?"} 未在预算内完成`);
    this.name = "DockerCommandTimeoutError";
    this.subcommand = command[0] ?? "?";
    this.timeoutMs = timeoutMs;
    if (cause !== undefined) this.cause = cause;
  }
}

/** Bounded backoff (1–2s) between cleaned-up shared-asset docker cp timeout attempts. */
export const SHARED_ASSETS_COPY_RETRY_BACKOFF_MS = 1_500;

/**
 * Strictly matches a bare `docker cp` timeout (never `rm` cleanup timeouts, CAS `run`
 * verification timeouts, or `AggregateError` when cleanup also failed).
 */
export function isRetryableCopyTimeoutError(error: unknown): boolean {
  return error instanceof DockerCommandTimeoutError && error.subcommand === "cp";
}

/** 输出超过上限：保留旧 execFile 的「超限即失败」语义，绝不返回部分结果。 */
export class DockerCommandOutputLimitError extends Error {
  readonly code = "DOCKER_COMMAND_OUTPUT_LIMIT";
  readonly subcommand: string;
  readonly limitBytes: number;

  constructor(command: readonly string[], limitBytes: number) {
    super(`Docker 命令输出超过上限（${limitBytes} 字节）：docker ${command[0] ?? "?"}`);
    this.name = "DockerCommandOutputLimitError";
    this.subcommand = command[0] ?? "?";
    this.limitBytes = limitBytes;
  }
}

/** 普通非零退出：与超时、外部信号区分开，文案只留子命令与退出码。 */
export class DockerCommandExitError extends Error {
  readonly code = "DOCKER_COMMAND_EXIT";
  readonly subcommand: string;
  readonly exitCode: number;
  /**
   * daemon 原文，仅供**内部**判定「资源不存在」之类语义（与旧 execFile 错误的 stderr 同形）。
   * 用户可见文案只取 message；不挂 cause，避免 Dispatcher 展开时把路径带进 jobs.error。
   */
  readonly stderr: string;

  constructor(command: readonly string[], exitCode: number, stderrText?: string) {
    super(`Docker 命令失败（退出码 ${exitCode}）：docker ${command[0] ?? "?"}`);
    this.name = "DockerCommandExitError";
    this.subcommand = command[0] ?? "?";
    this.exitCode = exitCode;
    this.stderr = stderrText ?? "";
  }
}

/** 外部信号（非本地计时器）导致的终止：退出码 143 但没有本地 kill 标记。 */
export class DockerCommandSignalError extends Error {
  readonly code = "DOCKER_COMMAND_SIGNAL";
  readonly subcommand: string;
  /** 真实信号名（如 SIGTERM/SIGKILL）；只有子进程自行退出时才为 null。 */
  readonly signal: string | null;
  readonly exitCode: number | null;

  constructor(command: readonly string[], exitCode: number | null, signalName: string | null = null, cause?: unknown) {
    super(signalName
      ? `Docker 命令被信号终止（${signalName}）：docker ${command[0] ?? "?"}`
      : `Docker 命令被信号终止（退出码 ${exitCode ?? "?"}）：docker ${command[0] ?? "?"}`);
    this.name = "DockerCommandSignalError";
    this.subcommand = command[0] ?? "?";
    this.signal = signalName;
    this.exitCode = exitCode;
    if (cause !== undefined) this.cause = cause;
  }
}

/** 识别 Node child_process 与测试替身产生的命令超时错误。 */
export function isDockerCommandTimeout(error: unknown): boolean {
  if (error instanceof DockerCommandTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; name?: unknown; killed?: unknown; signal?: unknown };
  return value.code === "ETIMEDOUT"
    || value.name === "TimeoutError"
    || (value.killed === true && value.signal === "SIGTERM");
}

/**
 * 退出码 143 不等于「本地计时器触发」：真正的信号终止会给出 signal，
 * 而子进程自己退出只有退出码；本地是否超时以调用方看门狗是否触发为准，
 * 而容器/宿主被外部 SIGTERM 只会得到 143 且没有本地 kill 标记。
 */
export function isExternalSignalTermination(error: unknown): boolean {
  if (error instanceof DockerCommandSignalError) return true;
  if (!error || typeof error !== "object") return false;
  const value = error as { killed?: unknown; signal?: unknown; code?: unknown };
  return value.killed !== true && (value.code === 143 || value.code === "143" || value.signal === "SIGTERM");
}

/**
 * 以「调用方自己的截止状态」判定超时：退出码与 killed 标记都不足以证明是哪只计时器。
 * - 超时窗口内被信号终止 → 外部信号（DOCKER_COMMAND_SIGNAL）；
 * - 超过窗口仍未完成，或窗口内被本地计时器杀掉、退 0/143 → 本地超时（DOCKER_COMMAND_TIMEOUT）；
 * - 异常既非超时也非外部信号 → 原样抛出。
 * 抛出的错误只带固定字段，且**不**把驱动原文挂在 cause 上（Dispatcher 会展开 cause.message）。
 */
export async function execDockerWithBudget(binary: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const LIMIT = 8 * 1024 * 1024;
  const ESCALATE_AFTER_MS = 5_000;
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    // 用原始 Buffer 的字节数执行真实上限：超限立刻停止积累，绝不把 8MiB 上限变成无上限内存。
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let buffered = 0;
    let overflowed = false;
    let timerFired = false;
    // 只有最早发起停止的原因可以决定最终错误：超限与普通计时器可能都触发。
    let stopReason: "timeout" | "overflow" | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    const escalate = () => {
      if (killTimer) return;
      killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } }, ESCALATE_AFTER_MS);
    };
    // stdout 与 stderr 分开保留，但共用同一个字节总预算。
    const collect = (sink: Buffer[], chunk: Buffer) => {
      if (overflowed) return;
      buffered += chunk.length;
    if (buffered > LIMIT) {
        overflowed = true;
        stopReason ??= "overflow";
        outChunks.length = 0;
        errChunks.length = 0;
        buffered = 0;
        try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
        escalate();
        return;
      }
      sink.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => { collect(outChunks, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { collect(errChunks, chunk); });
    const timer = setTimeout(() => {
      timerFired = true;
      stopReason ??= "timeout";
      try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
      escalate();
    }, timeoutMs);
    const onAbort = () => { try { child.kill("SIGTERM"); } catch { /* 已退出 */ } escalate(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (error) => { cleanup(); reject(error); });
    child.on("close", (code, exitSignal) => {
      cleanup();
      // 成功只返回 stdout；失败只把真实 stderr 交给内部「资源不存在」判定。
      const stdoutText = Buffer.concat(outChunks).toString("utf8");
      const stderrText = Buffer.concat(errChunks).toString("utf8");
      // 「计时器确实触发」是运行期事实，不能用回调时刻的墙钟推测。
      // 以最早发起的停止原因为准，不被后触发的计时器覆盖。
      if (stopReason === "overflow") return reject(new DockerCommandOutputLimitError(args, LIMIT));
      if (stopReason === "timeout") return reject(new DockerCommandTimeoutError(args, timeoutMs));
      if (timerFired) return reject(new DockerCommandTimeoutError(args, timeoutMs));
      if (overflowed) return reject(new DockerCommandOutputLimitError(args, LIMIT));
      if (signal?.aborted) return reject(new DockerCommandSignalError(args, code, exitSignal ?? null));
      if (exitSignal) return reject(new DockerCommandSignalError(args, code, exitSignal));
      if (code !== 0) return reject(new DockerCommandExitError(args, code ?? 1, stderrText));
      resolve(stdoutText.trim());
    });
  });
}

async function docker(...args: string[]): Promise<string> {
  return execDockerWithBudget("docker", args, SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS);
}

/** 资产拷贝专用命令：同样的 docker CLI，但用批量拷贝的超时窗口。 */
async function dockerCopy(...args: string[]): Promise<string> {
  return execDockerWithBudget("docker", args, sharedAssetsCopyTimeoutMs());
}

type DockerCommand = (...args: string[]) => Promise<string>;
type Sleep = (delayMs: number) => Promise<void>;

async function sleep(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

export interface SharedAssetVolumeFile {
  sourcePath: string;
  relativePath: string;
  /** 可选：提供版本与摘要时经 publishFrozenAssetOnce 落盘并写入宿主归属链，保证与运行期对账语义统一。 */
  versionId?: string;
  sha256?: string;
  byteLength?: number;
}

export interface SharedAssetOnDemandPublishInput {
  jobId: string;
  attemptId: string;
  generation: string;
  allocationReceipt?: string;
  versionId: string;
  relativePath: string;
  expectedSha256: string;
  expectedByteLength: number;
  sourcePath: string;
  verifyBeforePublish: (context: PublishCriticalSectionContext) => Promise<PrePublishCheckResult> | PrePublishCheckResult;
}

export interface SharedAssetOnDemandReconcileInput {
  jobId: string;
  attemptId: string;
  generation: string;
  allocationReceipt?: string;
  versionId: string;
  relativePath: string;
  expectedSha256: string;
  expectedByteLength: number;
}

export type SharedAssetVolumeRootResolver = (input: {
  volumeName: string;
  jobId: string;
  generation: string;
}) => Promise<string | null> | string | null;

type AssertCurrent = () => Promise<void>;
export interface PreparationInput {
  jobId: string;
  attemptId?: string;
  /** 冻结候选总数（含未初始交付项）；无候选且无初始文件时严禁建空卷。 */
  candidateCount?: number;
  /** 是否允许运行中按需补取；为 true 且 candidateCount > 0 时，即使 files 为空也须建立发布子树卷。 */
  onDemandEnabled?: boolean;
  /** 仅包含初始必需交付文件（已删除旧全量预挂载）。 */
  files: SharedAssetVolumeFile[];
  catalog: unknown;
  generation?: string;
  allocationReceipt?: string;
  /**
   * 可选项目/租户级 CAS 作用域键（如 `project:<uuid>`）。
   * 仅当 `onDemandEnabled !== true`、配置了 `casManager`、`files` 非空且全部携带合法 `sha256` 与 `byteLength` 时，
   * 允许复用不可变内容寻址只读卷（0 busybox 容器、0 拷贝）；按需动态交付严禁走 CAS。
   */
  casScopeKey?: string;
  assertCurrent?: AssertCurrent;
  reserveCasVolume?: (volumeName: string) => Promise<void>;
  /** 仅每作业 Docker 卷或 Kubernetes PVC 分配时签发，共享 CAS 卷不使用。 */
  allocateVolume?: () => Promise<string>;
  /**
   * #1333：真实复制进度。只有实际搬运字节的那一次 docker cp 前后各回调一次，
   * 用于让 Reaper 判断「拷贝确实在推进」，而不是把等待锁或准备阶段当成进度。
   */
  onProgress?: (phase: "copy_started" | "copy_completed") => void;
}

export interface ManagedSharedAssetVolume {
  volumeName: string;
  jobId: string;
  createdAt?: string;
  generation?: string;
  allocationReceipt?: string;
}

export interface SharedAssetsVolumeManager {
  prepare(input: PreparationInput): Promise<string | null>;
  publishOnDemand(input: SharedAssetOnDemandPublishInput): Promise<PublishFrozenAssetOnceResult>;
  reconcileOnDemand(input: SharedAssetOnDemandReconcileInput): Promise<ReconcilePendingPublishResult>;
  removeForJob(jobId: string, expectedGeneration?: string, assertCurrent?: AssertCurrent, allocationReceipt?: string): Promise<void>;
  listManaged(): Promise<ManagedSharedAssetVolume[]>;
}

export function managedSharedAssetsVolumeName(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) throw new Error("invalid shared-assets Job id");
  return `deepsonar-assets-${jobId.toLowerCase()}`;
}

function volumeName(generation: string): string {
  if (!JOB_ID_RE.test(generation)) throw new Error("invalid shared-assets generation");
  return `deepsonar-assets-g${generation.toLowerCase().replaceAll("-", "")}`;
}

function helperName(generation: string): string {
  return `deepsonar-assets-writer-g${generation.toLowerCase().replaceAll("-", "")}`;
}

function opHelperPrefix(generation: string): string {
  return `deepsonar-assets-op-g${generation.toLowerCase().replaceAll("-", "")}-`;
}

interface SharedAssetsVolumeInspection {
  Name?: unknown;
  Driver?: unknown;
  Scope?: unknown;
  Labels?: unknown;
  CreatedAt?: unknown;
}

function generationOf(labels: unknown): string | null {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
  const generation = (labels as Record<string, unknown>)[SHARED_ASSETS_GENERATION_LABEL];
  return typeof generation === "string" && JOB_ID_RE.test(generation) ? generation : null;
}

function isManagedInspection(inspected: SharedAssetsVolumeInspection, name: string, jobId: string): boolean {
  try {
    assertSharedAssetsVolumeOwnership(inspected, name, jobId);
    const generation = generationOf(inspected.Labels);
    return generation !== null && volumeName(generation) === name;
  } catch {
    return false;
  }
}

export function isMissingResourceError(error: unknown, kind: "volume" | "container", name: string): boolean {
  if (isDockerCommandTimeout(error)) return false;
  const stderr = error && typeof error === "object" && "stderr" in error
    ? (error as { stderr?: unknown }).stderr : undefined;
  const detail = typeof stderr === "string" && stderr.trim()
    ? stderr : error instanceof Error ? error.message : "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Only an exact daemon diagnostic for this resource is authoritative absence.
  const patterns = [
    `^(?:Error response from daemon: |Error: )?(?:get ${escaped}: no such ${kind}|no such ${kind}:? ["']?${escaped}["']?)$`,
    `^(?:Error response from daemon: |Error: )no ${kind} with (?:name(?: or ID)?|ID) ["']?${escaped}["']? found(?:: no such ${kind})?$`,
  ];
  return patterns.some((pattern) => new RegExp(pattern, "i").test(detail.trim()));
}

const CATALOG_FILE = "catalog.json";

function safeRelativePath(input: string): string {
  const normalized = input.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.length > 320 || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("invalid shared-assets volume path");
  }
  return normalized;
}

/**
 * #1144: 物化前先查清单自身的「同一路径既当文件又当目录」。
 * `a/b.json` 与 `a/b.json/c.csv` 并存时 cp 先写出文件，再为子路径 mkdir → 原始 EEXIST
 * （含随机 staging 路径）直接冒到 Job 终态。这里改成具名两个键的可执行错误。
 * 相对路径已包含作用域前缀（platform / project / finding/<id>），无需另外推导命名空间。
 */
export function assertSharedAssetManifestPaths(relativePaths: readonly string[]): void {
  const paths = relativePaths.map((input) => safeRelativePath(input));
  const files = new Set(paths);
  for (const relative of paths) {
    const segments = relative.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join("/");
      if (!files.has(ancestor)) continue;
      throw new Error(
        `shared_assets_manifest_conflict: 键 ${ancestor} 与 ${relative} 在同一挂载根下同时作为文件与目录（mkdir 冲突）；`
        + "请归档或改名冲突键后重派 Job（本轮未产生外部效果）。",
      );
    }
  }
  if (files.has(CATALOG_FILE)) {
    throw new Error(
      `shared_assets_manifest_conflict: 键 ${CATALOG_FILE} 与 Scheduler 自动生成的目录清单同名；请改名后重试。`,
    );
  }
}

export class NoopSharedAssetsVolumeManager implements SharedAssetsVolumeManager {
  async prepare(): Promise<null> { return null; }
  async publishOnDemand(): Promise<PublishFrozenAssetOnceResult> {
    throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "noop shared assets volume manager does not support on-demand publishing");
  }
  async reconcileOnDemand(input: SharedAssetOnDemandReconcileInput): Promise<ReconcilePendingPublishResult> {
    return reconcilePendingPublish({
      volumeRoot: undefined,
      jobId: input.jobId,
      attemptId: input.attemptId,
      expectedVolumeGeneration: input.generation,
      versionId: input.versionId,
      relativePath: input.relativePath,
      expectedSha256: input.expectedSha256,
      expectedByteLength: input.expectedByteLength,
    });
  }
  async removeForJob(): Promise<void> {}
  async listManaged(): Promise<Array<{ volumeName: string; jobId: string; createdAt?: string }>> { return []; }
}

export class DockerSharedAssetsVolumeManager implements SharedAssetsVolumeManager {
  constructor(
    private readonly helperImage: string,
    private readonly executeDocker: DockerCommand = docker,
    private readonly wait: Sleep = sleep,
    // 批量拷贝单独超时：沿用控制类的 60 秒窗口会把大资产拷成一次 SIGTERM，错误只剩退出码 143。
    private readonly executeCopy: DockerCommand = dockerCopy,
    private readonly volumeRootResolver?: SharedAssetVolumeRootResolver,
    private readonly casManager?: SharedAssetsCasVolumeManager,
  ) {
    if (!IMMUTABLE_OCI_REF_RE.test(helperImage)) {
      throw new Error("共享资产 helper 镜像必须是带小写 sha256 digest 的不可变 OCI 引用");
    }
  }

  async prepare(input: PreparationInput): Promise<string | null> {
    const decision = evaluateOnDemandVolumeNeed({
      candidateCount: input.candidateCount ?? input.files.length,
      initialFileCount: input.files.length,
      onDemandEnabled: input.onDemandEnabled ?? false,
    });
    if (!decision.createVolume) return null;
    managedSharedAssetsVolumeName(input.jobId); // Validate Job identity without using it as a Docker resource name.
    if (
      this.casManager
      && input.onDemandEnabled !== true
      && typeof input.casScopeKey === "string"
      && input.casScopeKey.trim().length > 0
      && input.files.length > 0
      && input.files.every((file) =>
        typeof file.sha256 === "string"
        && /^[0-9a-f]{64}$/.test(file.sha256.trim().toLowerCase())
        && typeof file.byteLength === "number"
        && Number.isSafeInteger(file.byteLength)
        && file.byteLength >= 0,
      )
    ) {
      const casFiles: SharedAssetsCasFileInput[] = input.files.map((file) => ({
        sourcePath: file.sourcePath,
        relativePath: file.relativePath,
        sha256: file.sha256!.trim().toLowerCase(),
        byteLength: file.byteLength!,
        ...(file.versionId ? { versionId: file.versionId } : {}),
      }));
      const ensured = await this.casManager.ensure({
        reserveCasVolume: input.reserveCasVolume,
        scopeKey: input.casScopeKey,
        files: casFiles,
        catalog: input.catalog,
        assertCurrent: input.assertCurrent,
        onProgress: input.onProgress,
      });
      return ensured.volumeName;
    }
    const generation = (input.generation ?? randomUUID()).toLowerCase();
    const canonicalJobId = input.jobId.toLowerCase();
    const attemptId = input.attemptId?.trim() || undefined;
    const receipt = input.allocationReceipt ?? await input.allocateVolume?.();
    if (receipt !== undefined) assertValidAllocationReceipt(receipt);
    const permit = input.assertCurrent;
    try {
      return await this.prepareOnce(input, canonicalJobId, generation, attemptId, receipt);
    } catch (error) {
      if (!isRetryableCopyTimeoutError(error)) throw error;
      await permit?.();
      await this.wait(SHARED_ASSETS_COPY_RETRY_BACKOFF_MS);
      await permit?.();
      return this.prepareOnce(input, canonicalJobId, generation, attemptId, receipt);
    }
  }

  private async prepareOnce(
    input: PreparationInput,
    canonicalJobId: string,
    generation: string,
    attemptId: string | undefined,
    receipt: string | undefined,
  ): Promise<string> {
    const name = onDemandSharedAssetsVolumeName(generation);
    const helper = helperName(generation);
    const permit = input.assertCurrent;
    await this.executeDocker("image", "inspect", this.helperImage);
    assertSharedAssetManifestPaths(input.files.map((file) => file.relativePath));
    const labels = [
      "--label", `${SHARED_ASSETS_VOLUME_LABEL}=true`,
      "--label", `${SHARED_ASSETS_JOB_LABEL}=${canonicalJobId}`,
      "--label", `${SHARED_ASSETS_GENERATION_LABEL}=${generation}`,
    ];
    if (receipt !== undefined) labels.push("--label", `${ALLOCATION_RECEIPT_LABEL}=${receipt}`);
    // Stage bytes in isolated published/ + staging/ + host-meta/ layout before creating the volume.
    const staging = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-"));
    let helperCleanupRequired = false;
    let volumeCleanupRequired = false;
    let primaryFailed = false;
    let primaryError: unknown;
    let cleanupFailed = false;
    let cleanupError: unknown;
    try {
      const layout = await initializeOnDemandVolumeLayout({
        volumeRoot: staging,
        jobId: canonicalJobId,
        ...(attemptId ? { attemptId } : {}),
        volumeGeneration: generation,
      });
      for (const file of input.files) {
        const relative = safeRelativePath(file.relativePath);
        if (file.versionId && file.sha256 && typeof file.byteLength === "number" && attemptId) {
          await publishFrozenAssetOnce({
            volumeRoot: staging,
            jobId: canonicalJobId,
            attemptId,
            volumeGeneration: generation,
            versionId: file.versionId,
            relativePath: relative,
            expectedSha256: file.sha256,
            expectedByteLength: file.byteLength,
            source: { kind: "file", sourcePath: file.sourcePath },
            verifyBeforePublish: () => ({ ok: true }),
          });
          continue;
        }
        const target = path.join(layout.publishedDir, ...relative.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await cp(file.sourcePath, target, { force: false, errorOnExist: true });
      }
      await writeFile(path.join(layout.publishedDir, "catalog.json"), `${JSON.stringify(input.catalog, null, 2)}\n`, { flag: "wx" });
      await permit?.();
      volumeCleanupRequired = true; // A timed-out create can still have created our labeled volume.
      await this.executeDocker("volume", "create", "--driver", "local", ...labels, name);
      await this.requireVolume(name, canonicalJobId, generation, receipt);
      await permit?.();
      helperCleanupRequired = true;
      await this.executeDocker(
        "create", "--pull=never", "--name", helper, ...labels, "--network", "none", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--read-only", "-v", `${name}:/assets`,
        this.helperImage,
      );
      const writer = await this.inspectHelper(canonicalJobId, generation, receipt);
      if (!writer) throw new Error("shared assets helper disappeared during prepare");
      // Reject an implicit, unlabeled replacement before copying any bytes.
      await this.requireVolume(name, canonicalJobId, generation, receipt);
      await permit?.();
      // 进度只来自真实拷贝：发起前与完成后各一次，中途失败不回调完成。
      input.onProgress?.("copy_started");
      await this.executeCopy("cp", `${staging}${path.sep}.`, `${writer.id}:/assets`);
      input.onProgress?.("copy_completed");
      await this.requireVolume(name, canonicalJobId, generation, receipt);
    } catch (error) {
      primaryFailed = true;
      primaryError = error;
    }
    if (helperCleanupRequired) {
      try {
        await this.removeWriterHelper(canonicalJobId, generation, permit, receipt);
      } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
        volumeCleanupRequired = true;
      }
    }
    if (!primaryFailed && !cleanupFailed) {
      try {
        await this.requireVolume(name, canonicalJobId, generation, receipt);
        await permit?.();
        volumeCleanupRequired = false;
      } catch (error) {
        primaryFailed = true;
        primaryError = error;
      }
    }
    if (volumeCleanupRequired) {
      try {
        await this.removeVolumeWithRetry(name, canonicalJobId, generation, permit, receipt);
      } catch (error) {
        if (!cleanupFailed) {
          cleanupFailed = true;
          cleanupError = error;
        }
      }
    }
    try {
      await rm(staging, { recursive: true, force: true });
    } catch (error) {
      if (!cleanupFailed) {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
    if (primaryFailed && cleanupFailed) {
      throw new AggregateError([primaryError, cleanupError], "shared assets preparation and cleanup failed", { cause: primaryError });
    }
    if (primaryFailed) throw primaryError;
    if (cleanupFailed) throw cleanupError;
    return name;
  }

  /**
   * 按需单文件首次原子发布到已存在的受管卷 `published/` 子树：
   * - 显式注入 `volumeRootResolver` 时经宿主机卷根委托 `publishFrozenAssetOnce`；
   * - 未注入时（含容器化 Scheduler + Docker/Podman socket 部署）通过单卷隔离 busybox helper 容器
   *   在 `/assets/staging/` 落盘复核并经同文件系统硬链接 `ln` 不可覆盖发布到 `/assets/published/`，
   *   不依赖容器内访问宿主机 Docker/Podman `Mountpoint`。
   */
  async publishOnDemand(input: SharedAssetOnDemandPublishInput): Promise<PublishFrozenAssetOnceResult> {
    const canonicalJobId = input.jobId.toLowerCase();
    const canonicalGeneration = input.generation.toLowerCase();
    const name = onDemandSharedAssetsVolumeName(canonicalGeneration);
    if (input.allocationReceipt !== undefined) assertValidAllocationReceipt(input.allocationReceipt);
    let inspected: Record<string, unknown> | null;
    try {
      inspected = await this.inspectOwnedVolume(name, canonicalJobId, canonicalGeneration, input.allocationReceipt);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const code = msg.includes("generation") ? "VOLUME_GENERATION_MISMATCH" : "VOLUME_OWNERSHIP_MISMATCH";
      throw new OnDemandPublishError(code, msg, { cause: error });
    }
    if (!inspected) {
      throw new OnDemandPublishError("VOLUME_OWNERSHIP_MISMATCH", `共享资产卷 ${name} 不存在，拒绝按需发布`);
    }
    if (this.volumeRootResolver) {
      const resolvedRoot = await this.resolveExplicitVolumeRoot(name, canonicalJobId, canonicalGeneration);
      if (!resolvedRoot) {
        throw new OnDemandPublishError(
          "VOLUME_LAYOUT_INVALID",
          `Docker 共享资产卷 ${name} 缺少宿主机可访问卷根，无法证明同文件系统 ${SHARED_ASSETS_PUBLISHED_SUBDIR}/ 原子发布边界（拒绝回退全量预挂载或可写工作区）`,
        );
      }
      return publishFrozenAssetOnce({
        volumeRoot: resolvedRoot,
        jobId: canonicalJobId,
        attemptId: input.attemptId,
        volumeGeneration: canonicalGeneration,
        versionId: input.versionId,
        relativePath: input.relativePath,
        expectedSha256: input.expectedSha256,
        expectedByteLength: input.expectedByteLength,
        source: { kind: "file", sourcePath: input.sourcePath },
        verifyBeforePublish: input.verifyBeforePublish,
      });
    }
    return publishOnDemandViaHelper(this.isolatedHelperRunner(), name, input);
  }

  /** 对未确认的 `effect_pending` / `unknown` 交付执行只读对账（绝不自动重放）。 */
  async reconcileOnDemand(input: SharedAssetOnDemandReconcileInput): Promise<ReconcilePendingPublishResult> {
    const canonicalJobId = input.jobId.toLowerCase();
    const canonicalGeneration = input.generation.toLowerCase();
    const name = onDemandSharedAssetsVolumeName(canonicalGeneration);
    let inspected: Record<string, unknown> | null;
    try {
      inspected = await this.inspectOwnedVolume(name, canonicalJobId, canonicalGeneration, input.allocationReceipt);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        status: "unknown",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: msg.includes("generation") ? "volume_generation_mismatch" : "volume_ownership_mismatch",
        volumeGeneration: canonicalGeneration,
        relativePath: input.relativePath,
      };
    }
    if (!inspected) {
      return reconcilePendingPublish({
        jobId: canonicalJobId,
        attemptId: input.attemptId,
        expectedVolumeGeneration: canonicalGeneration,
        volumeConfirmedAbsent: true,
        versionId: input.versionId,
        relativePath: input.relativePath,
        expectedSha256: input.expectedSha256,
        expectedByteLength: input.expectedByteLength,
      });
    }
    const observedGeneration = generationOf(inspected.Labels);
    if (this.volumeRootResolver) {
      const resolvedRoot = await this.resolveExplicitVolumeRoot(name, canonicalJobId, canonicalGeneration);
      return reconcilePendingPublish({
        volumeRoot: resolvedRoot ?? undefined,
        jobId: canonicalJobId,
        attemptId: input.attemptId,
        expectedVolumeGeneration: canonicalGeneration,
        observedVolumeGeneration: observedGeneration,
        versionId: input.versionId,
        relativePath: input.relativePath,
        expectedSha256: input.expectedSha256,
        expectedByteLength: input.expectedByteLength,
      });
    }
    return reconcileOnDemandViaHelper(this.isolatedHelperRunner(), name, observedGeneration, input);
  }

  private async resolveExplicitVolumeRoot(
    name: string,
    jobId: string,
    generation: string,
  ): Promise<string | null> {
    if (!this.volumeRootResolver) return null;
    const resolved = await this.volumeRootResolver({ volumeName: name, jobId, generation });
    return typeof resolved === "string" && path.isAbsolute(resolved) ? resolved : null;
  }

  private isolatedHelperRunner(): IsolatedHelperRunner {
    return {
      executeDocker: this.executeDocker,
      executeCopy: this.executeCopy,
      helperImage: this.helperImage,
      createOpHelper: async ({ volumeName: targetVolume, jobId, generation, allocationReceipt, readOnly }) => {
        const opName = buildOpHelperName(generation);
        const labels = [
          "--label", `${SHARED_ASSETS_VOLUME_LABEL}=true`,
          "--label", `${SHARED_ASSETS_JOB_LABEL}=${jobId}`,
          "--label", `${SHARED_ASSETS_GENERATION_LABEL}=${generation}`,
        ];
        if (allocationReceipt !== undefined) labels.push("--label", `${ALLOCATION_RECEIPT_LABEL}=${allocationReceipt}`);
        await this.executeDocker("image", "inspect", this.helperImage);
        await this.requireVolume(targetVolume, jobId, generation, allocationReceipt);
        // 在 --cap-drop ALL 基础上仅授予单卷文件遍历/硬链接所需的最小能力：
        // prepare()/docker cp 写入的 0700 目录在 Linux 上可能保留非 root 宿主 UID，
        // 缺少 DAC_OVERRIDE/FOWNER 会使无权根进程遍历 0700 目录或在 fs.protected_hardlinks=1 下执行 ln 失败；
        // 只读对账容器仅授予 DAC_READ_SEARCH 并配合内核级 :ro 挂载保持零写入。
        const capabilityArgs = readOnly
          ? ["--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH"]
          : ["--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER"];
        const keepaliveCmd = opHelperKeepaliveCommand({
          copyTimeoutMs: sharedAssetsCopyTimeoutMs(),
          commandTimeoutMs: SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS,
          readOnly,
        });
        await this.executeDocker(
          "create", "--pull=never", "--name", opName, ...labels, "--network", "none", ...capabilityArgs,
          "--security-opt", "no-new-privileges", "--read-only",
          "-v", `${targetVolume}:/assets${readOnly ? ":ro" : ""}`,
          "--entrypoint", "/bin/sh",
          this.helperImage, "-c", keepaliveCmd,
        );
        const created = await this.inspectHelperByName(opName, jobId, generation, allocationReceipt);
        if (!created) throw new Error("shared assets op helper disappeared after create");
        await this.requireVolume(targetVolume, jobId, generation, allocationReceipt);
        return { id: created.id, name: opName };
      },
      removeOpHelperById: async (containerId: string) => {
        try {
          await this.executeDocker("rm", "-f", containerId);
        } catch (error) {
          if (!isMissingResourceError(error, "container", containerId)) throw error;
        }
      },
    };
  }

  /** Scheduler callers must hold the Job lifecycle lock and re-check the Attempt first. */
  async removeForJob(jobId: string, expectedGeneration?: string, assertCurrent?: AssertCurrent, allocationReceipt?: string): Promise<void> {
    managedSharedAssetsVolumeName(jobId);
    if (expectedGeneration === undefined && allocationReceipt !== undefined) {
      throw new Error("allocation receipt requires an explicit shared-assets generation");
    }
    const canonicalJobId = jobId.toLowerCase();
    // Freeze names before checking the permit. Never adopt generations discovered after lock loss.
    const resources = expectedGeneration === undefined
      ? (await this.listManaged()).filter((item) => item.jobId === canonicalJobId)
      : [{ volumeName: volumeName(expectedGeneration), generation: expectedGeneration.toLowerCase(), allocationReceipt }];
    await assertCurrent?.();
    for (const resource of resources) {
      const generation = resource.generation!;
      const inspected = await this.inspectOwnedVolume(resource.volumeName, canonicalJobId, generation, resource.allocationReceipt);
      await this.removeWriterHelper(canonicalJobId, generation, assertCurrent, resource.allocationReceipt);
      await this.removeOpHelpers(canonicalJobId, generation, assertCurrent, resource.allocationReceipt);
      if (inspected) await this.removeVolumeWithRetry(resource.volumeName, canonicalJobId, generation, assertCurrent, resource.allocationReceipt);
    }
  }

  private async inspectOwnedVolume(name: string, jobId: string, generation?: string, receipt?: string): Promise<Record<string, unknown> | null> {
    const inspected = await this.inspectVolumeWithRetry(name);
    if (!inspected) return null;
    if (!isManagedInspection(inspected, name, jobId)) {
      throw new Error("共享资产卷不是该 Job 的本地调度器管理卷");
    }
    if (generation !== undefined && generationOf(inspected.Labels) !== generation) {
      throw new Error("shared assets volume generation changed");
    }
    if (receipt !== undefined && (inspected.Labels as Record<string, unknown>)[ALLOCATION_RECEIPT_LABEL] !== receipt) {
      throw new Error("shared assets volume allocation receipt changed");
    }
    return inspected;
  }

  private async requireVolume(name: string, jobId: string, generation: string, receipt?: string): Promise<void> {
    if (!(await this.inspectOwnedVolume(name, jobId, generation, receipt))) {
      throw new Error("shared assets volume disappeared during prepare");
    }
  }

  private async inspectHelper(jobId: string, generation: string, receipt?: string): Promise<{ id: string } | null> {
    return this.inspectHelperByName(helperName(generation), jobId, generation, receipt);
  }

  private async inspectHelperByName(
    containerName: string,
    jobId: string,
    generation: string,
    receipt?: string,
  ): Promise<{ id: string } | null> {
    const inspected = await this.inspectResourceWithRetry("container", containerName);
    if (!inspected) return null;
    const labels = (inspected.Config as { Labels?: Record<string, unknown> } | undefined)?.Labels;
    const observedGeneration = generationOf(labels);
    if (typeof inspected.Id !== "string" || !/^[0-9a-f]{64}$/i.test(inspected.Id)
      || (inspected.Name !== containerName && inspected.Name !== `/${containerName}`)
      || labels?.[SHARED_ASSETS_VOLUME_LABEL] !== "true" || labels?.[SHARED_ASSETS_JOB_LABEL] !== jobId
      || (receipt !== undefined && labels[ALLOCATION_RECEIPT_LABEL] !== receipt)
      || !observedGeneration || (generation !== undefined && generation !== observedGeneration)) {
      throw new Error("shared assets helper is not owned by this Job/generation");
    }
    return { id: inspected.Id };
  }

  private async removeWriterHelper(jobId: string, generation: string, assertCurrent?: AssertCurrent, receipt?: string): Promise<void> {
    const helper = await this.inspectHelper(jobId, generation, receipt);
    // Delete by daemon identity, never a name that could now identify a replacement.
    if (!helper) return;
    await assertCurrent?.();
    try {
      await this.executeDocker("rm", "-f", helper.id);
    } catch (error) {
      if (!isMissingResourceError(error, "container", helper.id)) throw error;
    }
  }

  private async removeOpHelpers(jobId: string, generation: string, assertCurrent?: AssertCurrent, receipt?: string): Promise<void> {
    const prefix = opHelperPrefix(generation);
    const listed = await this.executeDocker(
      "ps", "-a",
      "--filter", `label=${SHARED_ASSETS_VOLUME_LABEL}=true`,
      "--filter", `label=${SHARED_ASSETS_GENERATION_LABEL}=${generation}`,
      "--format", "{{.Names}}",
    );
    const names = listed.split(/\r?\n/).map((line) => line.trim()).filter((name) => name.startsWith(prefix));
    for (const opName of names) {
      const helper = await this.inspectHelperByName(opName, jobId, generation, receipt);
      if (!helper) continue;
      await assertCurrent?.();
      try {
        await this.executeDocker("rm", "-f", helper.id);
      } catch (error) {
        if (!isMissingResourceError(error, "container", helper.id)) throw error;
      }
    }
  }

  async listManaged(): Promise<ManagedSharedAssetVolume[]> {
    const [labeledNames, prefixedNames] = await Promise.all([
      this.executeDocker("volume", "ls", "--filter", `label=${SHARED_ASSETS_VOLUME_LABEL}=true`, "--format", "{{.Name}}"),
      this.executeDocker("volume", "ls", "--filter", "name=deepsonar-assets-", "--format", "{{.Name}}"),
    ]);
    const names = new Set([
      ...labeledNames.split(/\r?\n/).filter(Boolean),
      ...prefixedNames.split(/\r?\n/).filter(Boolean),
    ]);
    const result: ManagedSharedAssetVolume[] = [];
    for (const name of names) {
      if (!MANAGED_VOLUME_NAME_RE.test(name)) continue;
      const inspected = await this.inspectVolumeWithRetry(name);
      const jobId = (inspected?.Labels as Record<string, unknown> | undefined)?.[SHARED_ASSETS_JOB_LABEL];
      if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)
        || !inspected || !isManagedInspection(inspected, name, jobId)) continue;
      const receipt = (inspected.Labels as Record<string, unknown>)[ALLOCATION_RECEIPT_LABEL];
      result.push({
        ...(typeof receipt === "string" ? { allocationReceipt: receipt } : {}),
        volumeName: name,
        jobId,
        generation: generationOf(inspected.Labels)!,
        ...(typeof inspected.CreatedAt === "string" ? { createdAt: inspected.CreatedAt } : {}),
      });
    }
    return result;
  }

  private async removeVolumeWithRetry(name: string, jobId: string, generation: string, assertCurrent?: AssertCurrent, receipt?: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= VOLUME_REMOVE_MAX_ATTEMPTS; attempt += 1) {
      // Ownership is re-read before EVERY remove, including retries after a busy volume.
      if (!(await this.inspectOwnedVolume(name, jobId, generation, receipt))) return;
      await assertCurrent?.();
      try {
        await this.executeDocker("volume", "rm", name); // Never force-detach a mounted volume.
        return;
      } catch (error) {
        if (isMissingResourceError(error, "volume", name)) return;
        lastError = error;
        if (attempt < VOLUME_REMOVE_MAX_ATTEMPTS) {
          await this.wait(VOLUME_REMOVE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        }
      }
    }
    throw lastError;
  }

  private inspectVolumeWithRetry(name: string): Promise<Record<string, unknown> | null> {
    return this.inspectResourceWithRetry("volume", name);
  }

  private async inspectResourceWithRetry(kind: "volume" | "container", name: string): Promise<Record<string, unknown> | null> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= VOLUME_REMOVE_MAX_ATTEMPTS; attempt += 1) {
      try {
        const inspected: unknown = JSON.parse(await this.executeDocker(kind, "inspect", name, "--format", "{{json .}}"));
        if (!inspected || typeof inspected !== "object" || Array.isArray(inspected)) throw new Error(`invalid ${kind} inspect response`);
        return inspected as Record<string, unknown>;
      } catch (error) {
        if (isMissingResourceError(error, kind, name)) return null;
        lastError = error;
        if (attempt < VOLUME_REMOVE_MAX_ATTEMPTS) {
          await this.wait(VOLUME_REMOVE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        }
      }
    }
    throw lastError;
  }
}
