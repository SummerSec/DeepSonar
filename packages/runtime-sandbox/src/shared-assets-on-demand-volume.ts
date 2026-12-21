/**
 * 共享资产按需交付（提案 #1668 阶段 C）的运行时卷发布子树隔离、
 * 声明式挂载准入校验、单文件首次原子不可覆盖发布与中断对账原语。
 *
 * 关键不变量：
 * 1. 同一卷根下分离 `published/`（唯一挂载给来宾只读的发布子树）与兄弟目录 `staging/`
 *    （仅宿主可见，绝不位于来宾挂载根内，也不得以 `.staging` 放进挂载根冒充隔离）。
 * 2. 单文件发布在 `staging/` 内写完并校验全量字节长度与 SHA-256，经短临界区复核后
 *    仅使用同文件系统硬链接 `link()` + `unlink()` 首次曝光，绝不调用可覆盖目标的 `rename()`。
 * 3. `effect_pending` / `unknown` 场景仅凭卷代际、路径、长度与摘要做只读对账，
 *    证据不足一律保持 `unknown`，严禁自动重放。
 */

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import {
  SHARED_ASSETS_JOB_LABEL,
  SHARED_ASSETS_MOUNT_PATH,
  SHARED_ASSETS_VOLUME_LABEL,
  assertSharedAssetsVolumeOwnership,
} from "./runtime-shared.js";
import { SHARED_ASSETS_GENERATION_LABEL } from "./shared-assets-volume.js";

/** 唯一挂载给来宾只读的发布子树目录名。 */
export const SHARED_ASSETS_PUBLISHED_SUBDIR = "published";
/** 宿主私有暂存目录名（与 `published` 同卷根兄弟目录，绝不可见于来宾）。 */
export const SHARED_ASSETS_STAGING_SUBDIR = "staging";
/** 宿主私有元数据目录名（与 `published` 同卷根兄弟目录，绝不可见于来宾）。 */
export const SHARED_ASSETS_HOST_META_SUBDIR = "host-meta";
/** 宿主私有卷归属与代际标记文件名（位于 `host-meta/` 下，来宾挂载 `published/` 不可见）。 */
export const SHARED_ASSETS_VOLUME_META_FILE = "volume-meta.json";
const SHARED_ASSETS_CLAIMS_SUBDIR = "claims";
const SHARED_ASSETS_ATTEMPTS_SUBDIR = "attempts";
const SHARED_ASSETS_DELIVERED_SUBDIR = "delivered";
const RESERVED_CATALOG_FILE = "catalog.json";
const FORBIDDEN_HIDDEN_STAGING_DIR = ".staging";
const VOLUME_META_SCHEMA = 1;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOWER_SHA256_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const MAX_RELATIVE_PATH_LENGTH = 320;
const MAX_SEGMENT_BYTES = 255;
const MAX_IDENTIFIER_LENGTH = 128;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export type OnDemandVolumeAdmissionErrorCode =
  | "VOLUME_ROOT_EXPOSED"
  | "STAGING_INSIDE_GUEST_MOUNT"
  | "STAGING_OUTSIDE_VOLUME_ROOT"
  | "INVALID_PUBLISHED_SUBTREE"
  | "INVALID_PUBLISHED_SUBPATH"
  | "GUEST_MOUNT_NOT_READONLY"
  | "RUNTIME_SUBPATH_UNSUPPORTED"
  | "VOLUME_OWNERSHIP_INVALID"
  | "VOLUME_LAYOUT_INVALID"
  | "INVALID_ADMISSION_INPUT";

export class OnDemandVolumeAdmissionError extends Error {
  readonly code: OnDemandVolumeAdmissionErrorCode;

  constructor(code: OnDemandVolumeAdmissionErrorCode, message: string) {
    super(message);
    this.name = "OnDemandVolumeAdmissionError";
    this.code = code;
  }
}

export type OnDemandPublishErrorCode =
  | "INVALID_INPUT"
  | "INVALID_RELATIVE_PATH"
  | "VOLUME_LAYOUT_INVALID"
  | "VOLUME_METADATA_MISSING"
  | "STAGING_INSIDE_GUEST_MOUNT"
  | "SYMLINK_TRAVERSAL_REJECTED"
  | "PATH_PREFIX_CONFLICT"
  | "BYTE_LENGTH_MISMATCH"
  | "SHA256_MISMATCH"
  | "PRE_PUBLISH_CHECK_REJECTED"
  | "VOLUME_GENERATION_MISMATCH"
  | "VOLUME_OWNERSHIP_MISMATCH"
  | "TARGET_CONTENT_CONFLICT"
  | "TARGET_VERSION_CONFLICT"
  | "TARGET_ATTEMPT_CONFLICT"
  | "TARGET_PROVENANCE_UNVERIFIED"
  | "SOURCE_INVALID";

export type PrePublishDenialReason =
  | "revoked"
  | "quarantined"
  | "archived"
  | "cancelled"
  | "lease_expired"
  | "generation_mismatch"
  | "unauthorized";

export class OnDemandPublishError extends Error {
  readonly code: OnDemandPublishErrorCode;
  readonly reason?: PrePublishDenialReason;

  constructor(
    code: OnDemandPublishErrorCode,
    message: string,
    options?: { reason?: PrePublishDenialReason; cause?: unknown },
  ) {
    super(message);
    this.name = "OnDemandPublishError";
    this.code = code;
    if (options?.reason !== undefined) this.reason = options.reason;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface OnDemandVolumeLayout {
  volumeRoot: string;
  publishedDir: string;
  stagingDir: string;
  hostMetaDir: string;
  claimsDir: string;
  attemptsDir: string;
  deliveredDir: string;
  volumeMetaPath: string;
}

export interface OnDemandVolumeMetadata {
  schema: number;
  jobId: string;
  volumeGeneration: string;
  /** 可选：单 Attempt 专属卷可固定 attemptId；省略时为代际级卷，由 `attempts/` 与 `delivered/` 守卫 Attempt 归属。 */
  attemptId?: string;
}

export interface VerifiedOnDemandVolumeLayout {
  layout: OnDemandVolumeLayout;
  deviceId: number;
  metadata: OnDemandVolumeMetadata | null;
}

export interface OnDemandVolumeNeedInput {
  candidateCount: number;
  initialFileCount?: number;
  onDemandEnabled: boolean;
}

export type OnDemandVolumeNeedDecision =
  | { createVolume: false; reason: "no_candidates" | "no_files_and_on_demand_disabled" }
  | { createVolume: true; reason: "on_demand_candidates" | "initial_files_only" };

export type DockerOnDemandMountStrategy =
  | {
      kind: "volume_subpath";
      volumeName: string;
      /** 必须由运行环境实证支持 Docker volume-subpath 才能为 true；未证实时一律 fail closed。 */
      daemonSupportsVolumeSubpath: boolean;
      subpath?: string;
    }
  | {
      kind: "bind_published_subtree";
      volumeRoot: string;
      /** 挂载源目录，默认为 `<volumeRoot>/published`；若传入卷根或包含暂存区将拒绝准入。 */
      sourcePath?: string;
      stagingDir?: string;
    }
  | {
      /** 显式表示仅支持暴露整个卷根的旧挂载规格；准入检查必须 fail closed 拒绝。 */
      kind: "whole_volume";
      volumeName: string;
    };

export interface BuildDockerOnDemandMountInput {
  jobId: string;
  volumeGeneration: string;
  candidateCount: number;
  initialFileCount?: number;
  onDemandEnabled: boolean;
  strategy: DockerOnDemandMountStrategy;
  targetPath?: string;
}

export type DockerOnDemandMountSpec =
  | {
      kind: "volume_subpath";
      type: "volume";
      source: string;
      target: string;
      readOnly: true;
      subpath: typeof SHARED_ASSETS_PUBLISHED_SUBDIR;
      mountArg: string;
      volumeLabels: Record<string, string>;
    }
  | {
      kind: "bind_published_subtree";
      type: "bind";
      source: string;
      target: string;
      readOnly: true;
      mountArg: string;
      layout: OnDemandVolumeLayout;
    };

export type ExpectedDockerOnDemandMount =
  | {
      kind: "volume_subpath";
      volumeName: string;
      targetPath?: string;
    }
  | {
      kind: "bind_published_subtree";
      volumeRoot: string;
      stagingDir?: string;
      targetPath?: string;
    };

export interface BuildKubernetesOnDemandMountInput {
  jobId: string;
  volumeGeneration: string;
  candidateCount: number;
  initialFileCount?: number;
  onDemandEnabled: boolean;
  /** 必须由运行环境证实支持向 Pod VolumeMount 施加 `subPath: "published"`；未证实一律 fail closed。 */
  runtimeSupportsSubPath: boolean;
  volumeMountName?: string;
  claimName?: string;
  mountPath?: string;
  subPath?: string;
}

export interface KubernetesOnDemandMountSpec {
  volume: {
    name: string;
    persistentVolumeClaim: {
      claimName: string;
      readOnly: true;
    };
  };
  volumeMount: {
    name: string;
    mountPath: string;
    subPath: typeof SHARED_ASSETS_PUBLISHED_SUBDIR;
    readOnly: true;
  };
  pvcLabels: Record<string, string>;
}

export interface ExpectedKubernetesOnDemandMount {
  jobId: string;
  volumeGeneration: string;
  claimName?: string;
  mountPath?: string;
}

export type OnDemandAssetSource =
  | { kind: "bytes"; content: Uint8Array }
  | { kind: "file"; sourcePath: string };

export interface PublishCriticalSectionContext {
  jobId: string;
  attemptId: string;
  volumeGeneration: string;
  versionId: string;
  relativePath: string;
  expectedSha256: string;
  expectedByteLength: number;
}

export type PrePublishCheckResult =
  | { ok: true; observedGeneration?: string }
  | { ok: false; reason: PrePublishDenialReason; message?: string };

export interface PublishFrozenAssetOnceInput {
  volumeRoot: string;
  jobId: string;
  attemptId: string;
  volumeGeneration: string;
  versionId: string;
  relativePath: string;
  expectedSha256: string;
  expectedByteLength: number;
  source: OnDemandAssetSource;
  mountPath?: string;
  /** 短临界区复核钩子：在暂存校验完成后、硬链接曝光前核验权限、撤权/隔离/取消状态、租约与卷代际。 */
  verifyBeforePublish: (context: PublishCriticalSectionContext) => Promise<PrePublishCheckResult> | PrePublishCheckResult;
}

export interface PublishFrozenAssetOnceResult {
  status: "published" | "already_published";
  /** 仅首次通过硬链接曝光目标文件时为 true；同 Attempt 重复交付返回 false。 */
  newlyPublished: boolean;
  /** 仅首次曝光计入字节数；幂等重复交付返回 0，防止重复记账。 */
  countedBytes: number;
  relativePath: string;
  guestReadPath: string;
  publishedPath: string;
  versionId: string;
  sha256: string;
  byteLength: number;
  volumeGeneration: string;
  attemptId: string;
}

export interface ReconcilePendingPublishInput {
  volumeRoot?: string;
  jobId: string;
  attemptId: string;
  expectedVolumeGeneration: string;
  /** 可选：来自外部运行时 inspect 的权威卷代际；缺失时回退核验卷根私有 volume-meta.json。 */
  observedVolumeGeneration?: string | null;
  /** 可选：外部运行时已权威证实该代际卷不存在。 */
  volumeConfirmedAbsent?: boolean;
  versionId: string;
  relativePath: string;
  expectedSha256: string;
  expectedByteLength: number;
  mountPath?: string;
}

export type ReconcilePendingPublishResult =
  | {
      status: "visible_verified";
      canSettleDelivered: true;
      autoReplayAllowed: false;
      volumeGeneration: string;
      relativePath: string;
      guestReadPath: string;
      publishedPath: string;
      versionId: string;
      observedByteLength: number;
      observedSha256: string;
    }
  | {
      status: "not_visible";
      canSettleDelivered: false;
      autoReplayAllowed: false;
      reason: "target_absent" | "volume_absent";
      volumeGeneration: string;
      relativePath: string;
    }
  | {
      status: "mismatch";
      canSettleDelivered: false;
      autoReplayAllowed: false;
      reason:
        | "byte_length_mismatch"
        | "sha256_mismatch"
        | "version_mismatch"
        | "attempt_mismatch"
        | "path_type_mismatch";
      volumeGeneration: string;
      relativePath: string;
      observedByteLength?: number;
      observedSha256?: string;
      observedVersionId?: string;
    }
  | {
      status: "unknown";
      canSettleDelivered: false;
      autoReplayAllowed: false;
      reason:
        | "volume_unaccessible"
        | "volume_metadata_missing"
        | "volume_generation_unverified"
        | "volume_generation_mismatch"
        | "volume_ownership_mismatch"
        | "volume_layout_invalid"
        | "provenance_missing"
        | "provenance_ambiguous"
        | "io_error";
      volumeGeneration: string;
      relativePath: string;
      observedVolumeGeneration?: string;
    };

/** 卷代际内路径版本归属记录（写于 `link()` 前，原子创建且永不删除）。 */
interface PublishedClaimRecord {
  schema: number;
  jobId: string;
  volumeGeneration: string;
  versionId: string;
  relativePath: string;
  sha256: string;
  byteLength: number;
}

/** 首次硬链接曝光后的 Attempt 级交付归属记录（仅在 `link()` 确认生效后原子创建且永不删除）。 */
interface DeliveredAttemptRecord extends PublishedClaimRecord {
  attemptId: string;
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

function failAdmission(code: OnDemandVolumeAdmissionErrorCode, message: string): never {
  throw new OnDemandVolumeAdmissionError(code, message);
}

function failPublish(
  code: OnDemandPublishErrorCode,
  message: string,
  options?: { reason?: PrePublishDenialReason; cause?: unknown },
): never {
  throw new OnDemandPublishError(code, message, options);
}

function assertUuid(value: string, label: string, forAdmission = false): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    const message = `非法的 ${label}：必须为 UUID`;
    if (forAdmission) failAdmission("INVALID_ADMISSION_INPUT", message);
    failPublish("INVALID_INPUT", message);
  }
  return value.toLowerCase();
}

function assertSafeIdentifier(value: string, label: string, forAdmission = false): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH
    || value.trim() !== value || CONTROL_CHAR_RE.test(value)
    || value.includes("/") || value.includes("\\") || value.includes("..")
  ) {
    if (forAdmission) failAdmission("INVALID_ADMISSION_INPUT", `非法的 ${label}`);
    failPublish("INVALID_INPUT", `非法的 ${label}`);
  }
  return value;
}

function assertSha256(value: string): string {
  if (typeof value !== "string" || !LOWER_SHA256_RE.test(value)) {
    failPublish("INVALID_INPUT", "expectedSha256 必须是 64 位小写十六进制 SHA-256 摘要");
  }
  return value;
}

function assertByteLength(value: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    failPublish("INVALID_INPUT", "expectedByteLength 必须是非负安全整数");
  }
  return value;
}

function assertAbsoluteHostPath(value: string, label: string, forAdmission = true): string {
  if (typeof value !== "string" || value.length === 0 || CONTROL_CHAR_RE.test(value) || !path.isAbsolute(value)) {
    const message = `${label} 必须是无控制字符的绝对路径`;
    if (forAdmission) failAdmission("VOLUME_LAYOUT_INVALID", message);
    failPublish("VOLUME_LAYOUT_INVALID", message);
  }
  return path.resolve(value);
}

function isPathEqualOrInside(candidate: string, base: string): boolean {
  const rel = path.relative(base, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeMountPath(mountPath: string | undefined, forAdmission: boolean): string {
  const resolved = mountPath ?? SHARED_ASSETS_MOUNT_PATH;
  if (resolved !== SHARED_ASSETS_MOUNT_PATH) {
    const message = `共享资产来宾挂载路径必须固定为 ${SHARED_ASSETS_MOUNT_PATH}`;
    if (forAdmission) failAdmission("INVALID_ADMISSION_INPUT", message);
    failPublish("INVALID_INPUT", message);
  }
  return resolved;
}

/** 根据卷代际生成受控共享资产卷名 / PVC 名（50 字符 DNS-1123 合法标识）。 */
export function onDemandSharedAssetsVolumeName(volumeGeneration: string): string {
  const generation = assertUuid(volumeGeneration, "volumeGeneration", true);
  return `deepsonar-assets-g${generation.replaceAll("-", "")}`;
}

/**
 * 严格校验按需交付目标相对路径：
 * 拒绝绝对路径、Windows 盘符、反斜杠、`..`、`.`、空段、尾随 `/`、控制字符、超长路径及保留清单名 `catalog.json`。
 */
export function assertSafeOnDemandAssetRelativePath(relativePath: string): string {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new OnDemandPublishError("INVALID_RELATIVE_PATH", "共享资产相对路径不能为空");
  }
  if (relativePath.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new OnDemandPublishError("INVALID_RELATIVE_PATH", `共享资产相对路径长度超过上限 ${MAX_RELATIVE_PATH_LENGTH}`);
  }
  if (CONTROL_CHAR_RE.test(relativePath)) {
    throw new OnDemandPublishError("INVALID_RELATIVE_PATH", "共享资产相对路径不得包含控制字符");
  }
  if (relativePath.includes("\\")) {
    throw new OnDemandPublishError("INVALID_RELATIVE_PATH", "共享资产相对路径不得包含反斜杠");
  }
  if (relativePath.startsWith("/") || WINDOWS_DRIVE_PREFIX_RE.test(relativePath)) {
    throw new OnDemandPublishError("INVALID_RELATIVE_PATH", "共享资产相对路径不得为绝对路径");
  }
  if (relativePath.endsWith("/")) {
    throw new OnDemandPublishError("INVALID_RELATIVE_PATH", "共享资产相对路径不得以斜杠结尾");
  }
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new OnDemandPublishError("INVALID_RELATIVE_PATH", "共享资产相对路径包含非法空段或穿越段");
    }
    if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_BYTES) {
      throw new OnDemandPublishError("INVALID_RELATIVE_PATH", `共享资产路径单段字节数超过上限 ${MAX_SEGMENT_BYTES}`);
    }
  }
  if (relativePath === RESERVED_CATALOG_FILE) {
    throw new OnDemandPublishError(
      "INVALID_RELATIVE_PATH",
      `路径 ${RESERVED_CATALOG_FILE} 保留给初始静态清单，不得作为资产交付路径`,
    );
  }
  return relativePath;
}

/** 校验一组相对路径中不存在既有文件/目录前缀冲突（如 `a/b.json` 与 `a/b.json/c.csv`）。 */
export function assertNoOnDemandPathPrefixConflict(relativePaths: readonly string[]): void {
  const validated = relativePaths.map((item) => assertSafeOnDemandAssetRelativePath(item));
  const seen = new Set(validated);
  for (const relative of validated) {
    const segments = relative.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join("/");
      if (seen.has(ancestor)) {
        throw new OnDemandPublishError(
          "PATH_PREFIX_CONFLICT",
          `路径前缀冲突：${ancestor} 与 ${relative} 在同一发布子树中同时充当文件与目录`,
        );
      }
    }
  }
}

/** 计算同一卷根下的发布子树与宿主私有暂存区路径布局。 */
export function resolveOnDemandVolumeLayout(volumeRoot: string): OnDemandVolumeLayout {
  const normalizedRoot = assertAbsoluteHostPath(volumeRoot, "volumeRoot", true);
  const hostMetaDir = path.join(normalizedRoot, SHARED_ASSETS_HOST_META_SUBDIR);
  return {
    volumeRoot: normalizedRoot,
    publishedDir: path.join(normalizedRoot, SHARED_ASSETS_PUBLISHED_SUBDIR),
    stagingDir: path.join(normalizedRoot, SHARED_ASSETS_STAGING_SUBDIR),
    hostMetaDir,
    claimsDir: path.join(hostMetaDir, SHARED_ASSETS_CLAIMS_SUBDIR),
    attemptsDir: path.join(hostMetaDir, SHARED_ASSETS_ATTEMPTS_SUBDIR),
    deliveredDir: path.join(hostMetaDir, SHARED_ASSETS_DELIVERED_SUBDIR),
    volumeMetaPath: path.join(hostMetaDir, SHARED_ASSETS_VOLUME_META_FILE),
  };
}

/**
 * 声明式校验发布子树与暂存区隔离边界（回应提案 7.1 关键反例）：
 * - 来宾挂载源绝不能直接指向卷根；
 * - 暂存区绝不能位于来宾挂载源之内（禁止以 `published/.staging` 冒充不可见）；
 * - `published/` 与 `staging/` 必须是同一卷根下的兄弟目录以支持同文件系统硬链接。
 */
export function assertIsolatedOnDemandVolumeLayout(input: {
  volumeRoot: string;
  guestMountSource: string;
  stagingDir: string;
}): OnDemandVolumeLayout {
  const layout = resolveOnDemandVolumeLayout(input.volumeRoot);
  const guestMountSource = assertAbsoluteHostPath(input.guestMountSource, "guestMountSource", true);
  const stagingDir = assertAbsoluteHostPath(input.stagingDir, "stagingDir", true);

  if (guestMountSource === layout.volumeRoot || isPathEqualOrInside(layout.volumeRoot, guestMountSource)) {
    throw new OnDemandVolumeAdmissionError(
      "VOLUME_ROOT_EXPOSED",
      "来宾挂载源直接暴露了整个卷根，无法隔离宿主私有暂存区；拒绝开启动态补取",
    );
  }
  if (isPathEqualOrInside(stagingDir, guestMountSource)) {
    throw new OnDemandVolumeAdmissionError(
      "STAGING_INSIDE_GUEST_MOUNT",
      "暂存目录位于来宾挂载根内（禁止使用挂载根内隐藏目录如 .staging 冒充隔离）；拒绝开启动态补取",
    );
  }
  if (guestMountSource !== layout.publishedDir) {
    throw new OnDemandVolumeAdmissionError(
      "INVALID_PUBLISHED_SUBTREE",
      `来宾挂载源必须严格限定为卷根下的 ${SHARED_ASSETS_PUBLISHED_SUBDIR}/ 子树`,
    );
  }
  if (stagingDir !== layout.stagingDir) {
    throw new OnDemandVolumeAdmissionError(
      "STAGING_OUTSIDE_VOLUME_ROOT",
      `宿主暂存目录必须位于同一卷根下的兄弟目录 ${SHARED_ASSETS_STAGING_SUBDIR}/，以保障同文件系统硬链接发布`,
    );
  }
  return layout;
}

/** 判定本 Attempt 是否应创建只读卷：无候选作业绝不创建空卷。 */
export function evaluateOnDemandVolumeNeed(input: OnDemandVolumeNeedInput): OnDemandVolumeNeedDecision {
  const { candidateCount, onDemandEnabled } = input;
  const initialFileCount = input.initialFileCount ?? 0;
  if (!Number.isSafeInteger(candidateCount) || candidateCount < 0) {
    throw new OnDemandVolumeAdmissionError("INVALID_ADMISSION_INPUT", "candidateCount 必须是非负整数");
  }
  if (!Number.isSafeInteger(initialFileCount) || initialFileCount < 0 || initialFileCount > candidateCount) {
    throw new OnDemandVolumeAdmissionError("INVALID_ADMISSION_INPUT", "initialFileCount 必须处于 0..candidateCount 之间");
  }
  if (candidateCount === 0) {
    return { createVolume: false, reason: "no_candidates" };
  }
  if (onDemandEnabled) {
    return { createVolume: true, reason: "on_demand_candidates" };
  }
  if (initialFileCount > 0) {
    return { createVolume: true, reason: "initial_files_only" };
  }
  return { createVolume: false, reason: "no_files_and_on_demand_disabled" };
}

function ownedVolumeLabels(jobId: string, volumeGeneration: string): Record<string, string> {
  return {
    [SHARED_ASSETS_VOLUME_LABEL]: "true",
    [SHARED_ASSETS_JOB_LABEL]: jobId,
    [SHARED_ASSETS_GENERATION_LABEL]: volumeGeneration,
  };
}

/**
 * 构造并校验 Docker 按需交付只读发布子树挂载规范。
 * - 无候选作业返回 `null`（不创建空卷）；
 * - 整卷挂载或未证实支持 `volume-subpath` 时 fail closed 拒绝准入。
 */
export function buildDockerOnDemandMountSpec(
  input: BuildDockerOnDemandMountInput,
): DockerOnDemandMountSpec | null {
  const canonicalJobId = assertUuid(input.jobId, "jobId", true);
  const canonicalGeneration = assertUuid(input.volumeGeneration, "volumeGeneration", true);
  const target = normalizeMountPath(input.targetPath, true);
  const decision = evaluateOnDemandVolumeNeed({
    candidateCount: input.candidateCount,
    initialFileCount: input.initialFileCount,
    onDemandEnabled: input.onDemandEnabled,
  });
  if (!decision.createVolume) return null;

  const expectedVolumeName = onDemandSharedAssetsVolumeName(canonicalGeneration);
  const { strategy } = input;
  if (strategy.kind === "whole_volume") {
    throw new OnDemandVolumeAdmissionError(
      "VOLUME_ROOT_EXPOSED",
      "Docker 整卷挂载会直接暴露整个卷根而无法限制到 published/ 子树，拒绝开启动态补取",
    );
  }
  if (strategy.kind === "volume_subpath") {
    if (strategy.daemonSupportsVolumeSubpath !== true) {
      throw new OnDemandVolumeAdmissionError(
        "RUNTIME_SUBPATH_UNSUPPORTED",
        "Docker daemon 未证实支持 volume-subpath 发布子树隔离，拒绝开启动态补取",
      );
    }
    if (strategy.volumeName !== expectedVolumeName) {
      throw new OnDemandVolumeAdmissionError(
        "VOLUME_OWNERSHIP_INVALID",
        "Docker 卷名与预期卷代际不匹配，拒绝挂载",
      );
    }
    const subpath = strategy.subpath ?? SHARED_ASSETS_PUBLISHED_SUBDIR;
    if (subpath !== SHARED_ASSETS_PUBLISHED_SUBDIR) {
      throw new OnDemandVolumeAdmissionError(
        "INVALID_PUBLISHED_SUBPATH",
        `Docker volume-subpath 必须严格等于 ${SHARED_ASSETS_PUBLISHED_SUBDIR}`,
      );
    }
    return {
      kind: "volume_subpath",
      type: "volume",
      source: expectedVolumeName,
      target,
      readOnly: true,
      subpath: SHARED_ASSETS_PUBLISHED_SUBDIR,
      mountArg: `type=volume,source=${expectedVolumeName},target=${target},readonly,volume-subpath=${SHARED_ASSETS_PUBLISHED_SUBDIR}`,
      volumeLabels: ownedVolumeLabels(canonicalJobId, canonicalGeneration),
    };
  }

  const baseLayout = resolveOnDemandVolumeLayout(strategy.volumeRoot);
  const layout = assertIsolatedOnDemandVolumeLayout({
    volumeRoot: baseLayout.volumeRoot,
    guestMountSource: strategy.sourcePath ?? baseLayout.publishedDir,
    stagingDir: strategy.stagingDir ?? baseLayout.stagingDir,
  });
  return {
    kind: "bind_published_subtree",
    type: "bind",
    source: layout.publishedDir,
    target,
    readOnly: true,
    mountArg: `type=bind,source=${layout.publishedDir},target=${target},readonly`,
    layout,
  };
}

/** 校验 Docker 卷元数据归属与代际标签（用于按需卷准入与运行期校验）。 */
export function assertDockerOnDemandVolumeOwnership(
  inspected: { Name?: unknown; Driver?: unknown; Scope?: unknown; Labels?: unknown },
  expected: { jobId: string; volumeGeneration: string; volumeName?: string },
): void {
  const canonicalJobId = assertUuid(expected.jobId, "jobId", true);
  const canonicalGeneration = assertUuid(expected.volumeGeneration, "volumeGeneration", true);
  const expectedVolumeName = expected.volumeName ?? onDemandSharedAssetsVolumeName(canonicalGeneration);
  if (expectedVolumeName !== onDemandSharedAssetsVolumeName(canonicalGeneration)) {
    throw new OnDemandVolumeAdmissionError("VOLUME_OWNERSHIP_INVALID", "卷名与卷代际标识不一致");
  }
  try {
    assertSharedAssetsVolumeOwnership(inspected, expectedVolumeName, canonicalJobId);
  } catch (error) {
    throw new OnDemandVolumeAdmissionError(
      "VOLUME_OWNERSHIP_INVALID",
      error instanceof Error ? error.message : "Docker 卷归属校验失败",
    );
  }
  const labels = inspected.Labels && typeof inspected.Labels === "object" && !Array.isArray(inspected.Labels)
    ? (inspected.Labels as Record<string, unknown>)
    : {};
  if (labels[SHARED_ASSETS_GENERATION_LABEL] !== canonicalGeneration) {
    throw new OnDemandVolumeAdmissionError("VOLUME_OWNERSHIP_INVALID", "Docker 卷代际标签与预期不一致");
  }
}

function readDockerMountSubpath(mount: Record<string, unknown>): string | undefined {
  if (typeof mount.Subpath === "string") return mount.Subpath;
  const volumeOptions = mount.VolumeOptions;
  if (volumeOptions && typeof volumeOptions === "object" && !Array.isArray(volumeOptions)) {
    const nested = (volumeOptions as Record<string, unknown>).Subpath;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

function readHostConfigDockerVolumeSubpath(hostConfig: unknown, volumeName: string, target: string): string | undefined {
  if (!hostConfig || typeof hostConfig !== "object" || Array.isArray(hostConfig)) return undefined;
  const raw = (hostConfig as Record<string, unknown>).Mounts;
  if (!Array.isArray(raw)) return undefined;
  const related = raw
    .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object")
    .filter((e) => e.Target === target || (e.Type === "volume" && e.Source === volumeName));
  if (related.length !== 1) return undefined;
  const entry = related[0]!;
  if (entry.Type !== "volume" || entry.Source !== volumeName || entry.Target !== target || entry.ReadOnly !== true) {
    return undefined;
  }
  const opts = entry.VolumeOptions;
  return opts && typeof opts === "object" && !Array.isArray(opts) && typeof (opts as Record<string, unknown>).Subpath === "string"
    ? ((opts as Record<string, unknown>).Subpath as string)
    : undefined;
}

/**
 * 断言 Docker 容器 inspect 的 Mounts 列表严格满足发布子树只读隔离：
 * - 目标挂载点唯一、只读且仅暴露 `published/`；
 * - 容器内其他任意挂载点均不得暴露卷根或宿主 `staging/`。
 */
export function assertDockerOnDemandContainerMount(
  inspected: { Mounts?: unknown; HostConfig?: { Mounts?: unknown } | null },
  expected: ExpectedDockerOnDemandMount,
): void {
  const target = normalizeMountPath(expected.targetPath, true);
  const mounts = Array.isArray(inspected.Mounts)
    ? inspected.Mounts.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    : [];
  const targetMounts = mounts.filter((entry) => entry.Destination === target);
  if (targetMounts.length !== 1) {
    throw new OnDemandVolumeAdmissionError(
      "INVALID_PUBLISHED_SUBTREE",
      `容器必须且仅能在 ${target} 存在一个共享资产发布子树挂载点`,
    );
  }
  const mount = targetMounts[0]!;
  if (mount.RW !== false) {
    throw new OnDemandVolumeAdmissionError("GUEST_MOUNT_NOT_READONLY", "来宾共享资产挂载点必须为只读（RW=false）");
  }

  if (expected.kind === "volume_subpath") {
    if (mount.Type !== "volume" || mount.Name !== expected.volumeName) {
      throw new OnDemandVolumeAdmissionError("VOLUME_OWNERSHIP_INVALID", "容器共享资产挂载卷类型或名称与预期不符");
    }
    const subpath = readDockerMountSubpath(mount)
      ?? readHostConfigDockerVolumeSubpath(inspected.HostConfig, expected.volumeName, target);
    if (!subpath) {
      throw new OnDemandVolumeAdmissionError(
        "VOLUME_ROOT_EXPOSED",
        "容器 Docker volume 挂载缺少 published 子路径约束，已暴露整个卷根",
      );
    }
    if (subpath !== SHARED_ASSETS_PUBLISHED_SUBDIR) {
      throw new OnDemandVolumeAdmissionError(
        "INVALID_PUBLISHED_SUBPATH",
        `容器 Docker volume 子路径必须为 ${SHARED_ASSETS_PUBLISHED_SUBDIR}`,
      );
    }
    const duplicateVolumeMounts = mounts.filter(
      (entry) => entry !== mount && entry.Type === "volume" && entry.Name === expected.volumeName,
    );
    if (duplicateVolumeMounts.length > 0) {
      throw new OnDemandVolumeAdmissionError(
        "VOLUME_ROOT_EXPOSED",
        "容器存在额外挂载引用同一共享资产卷，可能绕过发布子树隔离",
      );
    }
    return;
  }

  const baseLayout = resolveOnDemandVolumeLayout(expected.volumeRoot);
  const stagingDir = expected.stagingDir ?? baseLayout.stagingDir;
  if (mount.Type !== "bind" || typeof mount.Source !== "string") {
    throw new OnDemandVolumeAdmissionError("INVALID_PUBLISHED_SUBTREE", "容器 bind 挂载缺少有效源路径");
  }
  const layout = assertIsolatedOnDemandVolumeLayout({
    volumeRoot: baseLayout.volumeRoot,
    guestMountSource: mount.Source,
    stagingDir,
  });

  for (const other of mounts) {
    if (other === mount || typeof other.Source !== "string" || !path.isAbsolute(other.Source)) continue;
    const otherSource = path.resolve(other.Source);
    if (
      isPathEqualOrInside(layout.stagingDir, otherSource)
      || isPathEqualOrInside(otherSource, layout.stagingDir)
      || isPathEqualOrInside(layout.hostMetaDir, otherSource)
      || isPathEqualOrInside(otherSource, layout.hostMetaDir)
      || otherSource === layout.volumeRoot
    ) {
      throw new OnDemandVolumeAdmissionError(
        "STAGING_INSIDE_GUEST_MOUNT",
        "容器其他挂载点暴露了共享资产卷根或宿主私有暂存区",
      );
    }
  }
}

/**
 * 构造并校验 Kubernetes 按需交付 PVC 挂载规范（`subPath: "published"` + `readOnly: true`）。
 * - 无候选作业返回 `null`（不创建空 PVC）；
 * - 运行时未证实支持 `subPath` 时 fail closed 拒绝准入。
 */
export function buildKubernetesOnDemandMountSpec(
  input: BuildKubernetesOnDemandMountInput,
): KubernetesOnDemandMountSpec | null {
  const canonicalJobId = assertUuid(input.jobId, "jobId", true);
  const canonicalGeneration = assertUuid(input.volumeGeneration, "volumeGeneration", true);
  const mountPath = normalizeMountPath(input.mountPath, true);
  const decision = evaluateOnDemandVolumeNeed({
    candidateCount: input.candidateCount,
    initialFileCount: input.initialFileCount,
    onDemandEnabled: input.onDemandEnabled,
  });
  if (!decision.createVolume) return null;

  if (input.runtimeSupportsSubPath !== true) {
    throw new OnDemandVolumeAdmissionError(
      "RUNTIME_SUBPATH_UNSUPPORTED",
      "Kubernetes 执行端未证实支持 PVC subPath=published 挂载约束，拒绝开启动态补取",
    );
  }

  const expectedClaim = onDemandSharedAssetsVolumeName(canonicalGeneration);
  const claimName = input.claimName ?? expectedClaim;
  if (claimName !== expectedClaim) {
    throw new OnDemandVolumeAdmissionError("VOLUME_OWNERSHIP_INVALID", "Kubernetes PVC 名称与预期卷代际不匹配");
  }

  const subPath = input.subPath ?? SHARED_ASSETS_PUBLISHED_SUBDIR;
  if (subPath !== SHARED_ASSETS_PUBLISHED_SUBDIR) {
    throw new OnDemandVolumeAdmissionError(
      "INVALID_PUBLISHED_SUBPATH",
      `Kubernetes volumeMount.subPath 必须严格等于 ${SHARED_ASSETS_PUBLISHED_SUBDIR}`,
    );
  }

  const volumeName = input.volumeMountName ?? "shared-assets";
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(volumeName)) {
    throw new OnDemandVolumeAdmissionError("INVALID_ADMISSION_INPUT", "Kubernetes volumeMountName 必须是合法 DNS 标签");
  }

  return {
    volume: {
      name: volumeName,
      persistentVolumeClaim: {
        claimName: expectedClaim,
        readOnly: true,
      },
    },
    volumeMount: {
      name: volumeName,
      mountPath,
      subPath: SHARED_ASSETS_PUBLISHED_SUBDIR,
      readOnly: true,
    },
    pvcLabels: ownedVolumeLabels(canonicalJobId, canonicalGeneration),
  };
}

/**
 * 断言 Kubernetes Pod/Container 挂载规格与 PVC 归属满足发布子树只读隔离：
 * - PVC 卷与 VolumeMount 均声明 `readOnly: true`；
 * - VolumeMount 必须声明 `subPath: "published"` 且禁止 `subPathExpr`；
 * - 不得存在引用同一 PVC 却未限定到 `published` 的额外挂载点。
 */
export function assertKubernetesOnDemandPodMount(
  input: {
    volumes?: unknown;
    volumeMounts?: unknown;
    pvc?: { metadata?: { name?: unknown; labels?: unknown } };
  },
  expected: ExpectedKubernetesOnDemandMount,
): void {
  const canonicalJobId = assertUuid(expected.jobId, "jobId", true);
  const canonicalGeneration = assertUuid(expected.volumeGeneration, "volumeGeneration", true);
  const expectedClaim = expected.claimName ?? onDemandSharedAssetsVolumeName(canonicalGeneration);
  if (expectedClaim !== onDemandSharedAssetsVolumeName(canonicalGeneration)) {
    throw new OnDemandVolumeAdmissionError("VOLUME_OWNERSHIP_INVALID", "PVC 名称与卷代际不一致");
  }
  const mountPath = normalizeMountPath(expected.mountPath, true);

  if (input.pvc) {
    const metadata = input.pvc.metadata;
    const labels = metadata?.labels && typeof metadata.labels === "object" && !Array.isArray(metadata.labels)
      ? (metadata.labels as Record<string, unknown>)
      : {};
    if (
      metadata?.name !== expectedClaim
      || labels[SHARED_ASSETS_VOLUME_LABEL] !== "true"
      || labels[SHARED_ASSETS_JOB_LABEL] !== canonicalJobId
      || labels[SHARED_ASSETS_GENERATION_LABEL] !== canonicalGeneration
    ) {
      throw new OnDemandVolumeAdmissionError("VOLUME_OWNERSHIP_INVALID", "Kubernetes PVC 归属或代际标签校验失败");
    }
  }

  const volumes = Array.isArray(input.volumes)
    ? input.volumes.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    : [];
  const matchingVolumes = volumes.filter((entry) => {
    const pvc = entry.persistentVolumeClaim;
    return Boolean(pvc) && typeof pvc === "object" && (pvc as Record<string, unknown>).claimName === expectedClaim;
  });
  if (matchingVolumes.length !== 1) {
    throw new OnDemandVolumeAdmissionError(
      "VOLUME_OWNERSHIP_INVALID",
      "Pod spec 必须且仅能声明一个指向目标共享资产 PVC 的 volume",
    );
  }
  const volume = matchingVolumes[0]!;
  const pvcRef = volume.persistentVolumeClaim as Record<string, unknown>;
  if (pvcRef.readOnly !== true) {
    throw new OnDemandVolumeAdmissionError("GUEST_MOUNT_NOT_READONLY", "Kubernetes persistentVolumeClaim 必须声明 readOnly=true");
  }
  const volumeName = typeof volume.name === "string" ? volume.name : "";
  if (!volumeName) {
    throw new OnDemandVolumeAdmissionError("INVALID_ADMISSION_INPUT", "Kubernetes volume 缺少有效 name");
  }

  const volumeMounts = Array.isArray(input.volumeMounts)
    ? input.volumeMounts.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    : [];
  const relatedMounts = volumeMounts.filter(
    (entry) => entry.name === volumeName || entry.mountPath === mountPath,
  );
  if (relatedMounts.length !== 1) {
    throw new OnDemandVolumeAdmissionError(
      "VOLUME_ROOT_EXPOSED",
      "容器必须且仅能通过单个挂载点挂载目标共享资产 PVC，禁止附带额外挂载暴露卷根或暂存区",
    );
  }
  const mount = relatedMounts[0]!;
  if (mount.name !== volumeName || mount.mountPath !== mountPath) {
    throw new OnDemandVolumeAdmissionError("INVALID_PUBLISHED_SUBTREE", "容器共享资产挂载点名称或路径与预期不符");
  }
  if (mount.readOnly !== true) {
    throw new OnDemandVolumeAdmissionError("GUEST_MOUNT_NOT_READONLY", "Kubernetes volumeMount 必须声明 readOnly=true");
  }
  if (mount.subPathExpr !== undefined) {
    throw new OnDemandVolumeAdmissionError("INVALID_PUBLISHED_SUBPATH", "共享资产挂载禁止使用动态 subPathExpr");
  }
  if (typeof mount.subPath !== "string" || mount.subPath.length === 0) {
    throw new OnDemandVolumeAdmissionError(
      "VOLUME_ROOT_EXPOSED",
      "Kubernetes volumeMount 缺少 subPath=published 约束，直接暴露整个 PVC 卷根",
    );
  }
  if (mount.subPath !== SHARED_ASSETS_PUBLISHED_SUBDIR) {
    throw new OnDemandVolumeAdmissionError(
      "INVALID_PUBLISHED_SUBPATH",
      `Kubernetes volumeMount.subPath 必须严格等于 ${SHARED_ASSETS_PUBLISHED_SUBDIR}`,
    );
  }
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function syncDirectoryBestEffort(dirPath: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: FileHandle | undefined;
  try {
    handle = await open(dirPath, fsConstants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "EINVAL" && code !== "EISDIR" && code !== "EPERM" && code !== "EBADF") {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function ensureRealDirectory(dirPath: string, mode: number, label: string): Promise<Stats> {
  const existing = await lstatOrNull(dirPath);
  if (!existing) {
    try {
      await mkdir(dirPath, { mode });
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
    }
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", `${label} 必须是真实目录，不得为符号链接或普通文件`);
  }
  return stats;
}

async function readJsonWithoutSymlink<T>(filePath: string): Promise<T | null> {
  const stats = await lstatOrNull(filePath);
  if (!stats) return null;
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有元数据文件不得为符号链接或非普通文件");
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const raw = await handle.readFile("utf8");
    return JSON.parse(raw) as T;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writeExclusiveJsonViaHardLink(
  stagingDir: string,
  targetPath: string,
  payload: unknown,
): Promise<"created" | "exists"> {
  const tempPath = path.join(stagingDir, `meta-${randomUUID()}.tmp`);
  const content = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    try {
      await link(tempPath, targetPath);
      await syncDirectoryBestEffort(path.dirname(targetPath));
      return "created";
    } catch (error) {
      if (errnoCode(error) === "EEXIST") return "exists";
      throw error;
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
  }
}

function parseVolumeMetadata(raw: unknown): OnDemandVolumeMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    failPublish("VOLUME_LAYOUT_INVALID", "卷归属元数据格式非法");
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.schema !== VOLUME_META_SCHEMA
    || typeof obj.jobId !== "string" || !UUID_RE.test(obj.jobId)
    || typeof obj.volumeGeneration !== "string" || !UUID_RE.test(obj.volumeGeneration)
    || (obj.attemptId !== undefined && (typeof obj.attemptId !== "string" || obj.attemptId.length === 0))
  ) {
    failPublish("VOLUME_LAYOUT_INVALID", "卷归属元数据缺少合法的 jobId / volumeGeneration");
  }
  return {
    schema: VOLUME_META_SCHEMA,
    jobId: obj.jobId.toLowerCase(),
    volumeGeneration: obj.volumeGeneration.toLowerCase(),
    ...(obj.attemptId !== undefined ? { attemptId: obj.attemptId } : {}),
  };
}

/**
 * 在本地卷根初始化分离目录布局（`published/`、`staging/`、`host-meta/`）并写入宿主私有卷代际元数据 `host-meta/volume-meta.json`。
 * 绝不把任何宿主元数据写入 `published/`。
 */
export async function initializeOnDemandVolumeLayout(input: {
  volumeRoot: string;
  jobId: string;
  attemptId?: string;
  volumeGeneration: string;
}): Promise<OnDemandVolumeLayout> {
  const canonicalJobId = assertUuid(input.jobId, "jobId");
  const attemptId = input.attemptId !== undefined ? assertSafeIdentifier(input.attemptId, "attemptId") : undefined;
  const canonicalGeneration = assertUuid(input.volumeGeneration, "volumeGeneration");
  const requestedRoot = assertAbsoluteHostPath(input.volumeRoot, "volumeRoot", false);

  const rootStats = await lstatOrNull(requestedRoot);
  if (!rootStats) {
    await mkdir(requestedRoot, { recursive: true, mode: 0o755 });
  } else if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    failPublish("VOLUME_LAYOUT_INVALID", "卷根目录必须是真实目录，不得为符号链接或文件");
  }
  const realRoot = await realpath(requestedRoot);
  const layout = resolveOnDemandVolumeLayout(realRoot);

  const publishedStats = await ensureRealDirectory(layout.publishedDir, 0o755, SHARED_ASSETS_PUBLISHED_SUBDIR);
  const stagingStats = await ensureRealDirectory(layout.stagingDir, 0o700, SHARED_ASSETS_STAGING_SUBDIR);
  await ensureRealDirectory(layout.hostMetaDir, 0o700, SHARED_ASSETS_HOST_META_SUBDIR);
  await ensureRealDirectory(layout.claimsDir, 0o700, SHARED_ASSETS_CLAIMS_SUBDIR);
  await ensureRealDirectory(layout.attemptsDir, 0o700, SHARED_ASSETS_ATTEMPTS_SUBDIR);
  await ensureRealDirectory(layout.deliveredDir, 0o700, SHARED_ASSETS_DELIVERED_SUBDIR);

  if (publishedStats.dev !== stagingStats.dev) {
    failPublish("VOLUME_LAYOUT_INVALID", "published/ 与 staging/ 不在同一文件系统上，无法保证硬链接原子发布");
  }
  if (publishedStats.ino === stagingStats.ino) {
    failPublish("VOLUME_LAYOUT_INVALID", "published/ 与 staging/ 不得指向同一目录 inode");
  }
  if (await lstatOrNull(path.join(layout.publishedDir, FORBIDDEN_HIDDEN_STAGING_DIR))) {
    failPublish("STAGING_INSIDE_GUEST_MOUNT", "检测到 published/.staging 隐藏暂存目录，拒绝初始化按需卷布局");
  }

  const desiredMeta: OnDemandVolumeMetadata = {
    schema: VOLUME_META_SCHEMA,
    jobId: canonicalJobId,
    volumeGeneration: canonicalGeneration,
    ...(attemptId !== undefined ? { attemptId } : {}),
  };
  const writeStatus = await writeExclusiveJsonViaHardLink(layout.stagingDir, layout.volumeMetaPath, desiredMeta);
  if (writeStatus === "exists") {
    const existing = parseVolumeMetadata(await readJsonWithoutSymlink<unknown>(layout.volumeMetaPath));
    if (existing.volumeGeneration !== canonicalGeneration) {
      failPublish("VOLUME_GENERATION_MISMATCH", "卷根已绑定其他代际，禁止复用旧代或异代卷");
    }
    if (existing.jobId !== canonicalJobId || existing.attemptId !== attemptId) {
      failPublish("VOLUME_OWNERSHIP_MISMATCH", "卷根已绑定其他 Job 或 Attempt，拒绝复用");
    }
  }
  return layout;
}

/** 核验磁盘上卷根的 `published/` 与 `staging/` 隔离布局、同文件系统约束及宿主私有 `host-meta/volume-meta.json`。 */
export async function verifyOnDemandVolumeLayoutOnDisk(volumeRoot: string): Promise<VerifiedOnDemandVolumeLayout> {
  const requestedRoot = assertAbsoluteHostPath(volumeRoot, "volumeRoot", false);
  const rootLstat = await lstatOrNull(requestedRoot);
  if (!rootLstat || rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    failPublish("VOLUME_LAYOUT_INVALID", "卷根目录不存在或不是真实目录");
  }
  const realRoot = await realpath(requestedRoot);
  const layout = resolveOnDemandVolumeLayout(realRoot);

  const publishedStats = await lstatOrNull(layout.publishedDir);
  if (!publishedStats || publishedStats.isSymbolicLink() || !publishedStats.isDirectory()) {
    failPublish("VOLUME_LAYOUT_INVALID", "缺少真实的 published/ 发布子树目录");
  }
  const stagingStats = await lstatOrNull(layout.stagingDir);
  if (!stagingStats || stagingStats.isSymbolicLink() || !stagingStats.isDirectory()) {
    failPublish("VOLUME_LAYOUT_INVALID", "缺少真实的 staging/ 宿主私有暂存目录");
  }
  if (publishedStats.dev !== stagingStats.dev) {
    failPublish("VOLUME_LAYOUT_INVALID", "published/ 与 staging/ 不在同一文件系统，无法原子硬链接发布");
  }
  if (publishedStats.ino === stagingStats.ino) {
    failPublish("VOLUME_LAYOUT_INVALID", "published/ 与 staging/ 指向同一 inode");
  }
  if (await lstatOrNull(path.join(layout.publishedDir, FORBIDDEN_HIDDEN_STAGING_DIR))) {
    failPublish("STAGING_INSIDE_GUEST_MOUNT", "检测到发布子树内存在禁止的 .staging 目录，拒绝继续发布");
  }
  const hostMetaStats = await lstatOrNull(layout.hostMetaDir);
  if (hostMetaStats && (hostMetaStats.isSymbolicLink() || !hostMetaStats.isDirectory())) {
    failPublish("VOLUME_LAYOUT_INVALID", "host-meta/ 必须是真实目录，不得为符号链接或普通文件");
  }

  const rawMeta = hostMetaStats ? await readJsonWithoutSymlink<unknown>(layout.volumeMetaPath) : null;
  const metadata = rawMeta === null ? null : parseVolumeMetadata(rawMeta);
  return { layout, deviceId: publishedStats.dev, metadata };
}

/** 只读预检 `published/` 下已存在的祖先与目标段，不创建任何目录，确保复核失败时零残留。 */
async function precheckExistingPublishedPath(publishedDir: string, relativePath: string): Promise<void> {
  const segments = relativePath.split("/");
  let current = publishedDir;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]!);
    const stats = await lstatOrNull(current);
    if (!stats) return;
    if (stats.isSymbolicLink()) {
      throw new OnDemandPublishError("SYMLINK_TRAVERSAL_REJECTED", "发布子树路径包含符号链接目录，拒绝穿越写入");
    }
    if (!stats.isDirectory()) {
      throw new OnDemandPublishError(
        "PATH_PREFIX_CONFLICT",
        `路径前缀冲突：${segments.slice(0, index + 1).join("/")} 已作为普通文件存在`,
      );
    }
  }
  const target = path.join(current, segments.at(-1)!);
  const targetStats = await lstatOrNull(target);
  if (!targetStats) return;
  if (targetStats.isSymbolicLink()) {
    throw new OnDemandPublishError("SYMLINK_TRAVERSAL_REJECTED", "目标发布路径已存在符号链接，拒绝发布");
  }
  if (targetStats.isDirectory()) {
    throw new OnDemandPublishError("PATH_PREFIX_CONFLICT", `路径前缀冲突：${relativePath} 已作为目录存在`);
  }
  if (!targetStats.isFile()) {
    throw new OnDemandPublishError("TARGET_CONTENT_CONFLICT", `目标发布路径 ${relativePath} 不是普通文件`);
  }
}

async function ensurePublishedParentDirectories(
  publishedDir: string,
  relativePath: string,
): Promise<{ parentDir: string; createdDirs: string[] }> {
  const segments = relativePath.split("/");
  let current = publishedDir;
  const createdDirs: string[] = [];
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]!);
    let stats = await lstatOrNull(current);
    if (!stats) {
      try {
        await mkdir(current, { mode: 0o755 });
        createdDirs.push(current);
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") throw error;
      }
      stats = await lstat(current);
    }
    if (stats.isSymbolicLink()) {
      throw new OnDemandPublishError("SYMLINK_TRAVERSAL_REJECTED", "发布子树祖先段出现符号链接，拒绝穿越写入");
    }
    if (!stats.isDirectory()) {
      throw new OnDemandPublishError(
        "PATH_PREFIX_CONFLICT",
        `路径前缀冲突：${segments.slice(0, index + 1).join("/")} 已作为非目录条目存在`,
      );
    }
  }
  const realParent = await realpath(current);
  if (!isPathEqualOrInside(realParent, publishedDir)) {
    throw new OnDemandPublishError("SYMLINK_TRAVERSAL_REJECTED", "父目录解析结果逃逸出 published/ 发布子树");
  }
  return { parentDir: current, createdDirs };
}

async function rollbackEmptyDirectories(createdDirs: readonly string[]): Promise<void> {
  for (let index = createdDirs.length - 1; index >= 0; index -= 1) {
    await rmdir(createdDirs[index]!).catch(() => {});
  }
}

async function hashRegularFileNoFollow(filePath: string): Promise<{ byteLength: number; sha256: string }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink()) {
    throw new OnDemandPublishError("SYMLINK_TRAVERSAL_REJECTED", "拒绝读取符号链接文件");
  }
  if (!stats.isFile()) {
    throw new OnDemandPublishError("TARGET_CONTENT_CONFLICT", "目标路径不是普通文件");
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const fdStats = await handle.stat();
    if (!fdStats.isFile()) {
      throw new OnDemandPublishError("TARGET_CONTENT_CONFLICT", "打开后的目标描述符不是普通文件");
    }
    const hash = createHash("sha256");
    let totalBytes = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      totalBytes += bytesRead;
    }
    return { byteLength: totalBytes, sha256: hash.digest("hex") };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("向暂存文件写入字节停滞");
    }
    offset += bytesWritten;
  }
}

async function stageAndVerifyBytes(input: {
  stagingDir: string;
  source: OnDemandAssetSource;
  expectedByteLength: number;
  expectedSha256: string;
}): Promise<string> {
  const stagingPath = path.join(input.stagingDir, `tmp-${randomUUID()}.part`);
  let outHandle: FileHandle | undefined;
  let sourceHandle: FileHandle | undefined;
  try {
    outHandle = await open(
      stagingPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
      0o600,
    );
    const writeHash = createHash("sha256");
    let writtenBytes = 0;

    if (input.source.kind === "bytes") {
      const bytes = input.source.content;
      if (bytes.byteLength !== input.expectedByteLength) {
        throw new OnDemandPublishError(
          "BYTE_LENGTH_MISMATCH",
          `待交付内容字节长度不符：预期 ${input.expectedByteLength}，实际 ${bytes.byteLength}`,
        );
      }
      if (bytes.byteLength > 0) {
        await writeAll(outHandle, bytes);
        writeHash.update(bytes);
        writtenBytes = bytes.byteLength;
      }
    } else {
      const sourcePath = input.source.sourcePath;
      if (typeof sourcePath !== "string" || sourcePath.length === 0 || CONTROL_CHAR_RE.test(sourcePath)) {
        throw new OnDemandPublishError("SOURCE_INVALID", "源文件路径非法");
      }
      const sourceStats = await lstatOrNull(sourcePath);
      if (!sourceStats) {
        throw new OnDemandPublishError("SOURCE_INVALID", "源文件不存在");
      }
      if (sourceStats.isSymbolicLink() || !sourceStats.isFile()) {
        throw new OnDemandPublishError("SOURCE_INVALID", "源文件必须是普通文件，不得为符号链接或目录");
      }
      sourceHandle = await open(sourcePath, fsConstants.O_RDONLY | O_NOFOLLOW);
      const openedStats = await sourceHandle.stat();
      if (!openedStats.isFile()) {
        throw new OnDemandPublishError("SOURCE_INVALID", "打开后的源文件描述符不是普通文件");
      }
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        writtenBytes += bytesRead;
        if (writtenBytes > input.expectedByteLength) {
          throw new OnDemandPublishError(
            "BYTE_LENGTH_MISMATCH",
            `源文件字节长度超出预期上限 ${input.expectedByteLength}`,
          );
        }
        const chunk = buffer.subarray(0, bytesRead);
        await writeAll(outHandle, chunk);
        writeHash.update(chunk);
      }
    }

    if (writtenBytes !== input.expectedByteLength) {
      throw new OnDemandPublishError(
        "BYTE_LENGTH_MISMATCH",
        `写入暂存文件的字节长度不符：预期 ${input.expectedByteLength}，实际 ${writtenBytes}`,
      );
    }
    const writeDigest = writeHash.digest("hex");
    if (writeDigest !== input.expectedSha256) {
      throw new OnDemandPublishError("SHA256_MISMATCH", "写入暂存文件的 SHA-256 摘要与冻结版本不符");
    }

    await outHandle.sync();
    if (process.platform !== "win32") {
      // 硬链接后目标文件默认仅可读（0o444），为来宾只读挂载增加 POSIX 权限纵深防护。
      await outHandle.chmod(0o444);
    }
    await outHandle.close();
    outHandle = undefined;

    // 落盘后再次从暂存文件回读核验长度与摘要，避免写入截断或静默损坏进入临界区。
    const verified = await hashRegularFileNoFollow(stagingPath);
    if (verified.byteLength !== input.expectedByteLength) {
      throw new OnDemandPublishError(
        "BYTE_LENGTH_MISMATCH",
        `暂存文件落盘复核长度不符：预期 ${input.expectedByteLength}，实际 ${verified.byteLength}`,
      );
    }
    if (verified.sha256 !== input.expectedSha256) {
      throw new OnDemandPublishError("SHA256_MISMATCH", "暂存文件落盘复核 SHA-256 摘要与冻结版本不符");
    }

    return stagingPath;
  } catch (error) {
    if (outHandle) await outHandle.close().catch(() => {});
    await unlink(stagingPath).catch(() => {});
    throw error;
  } finally {
    if (sourceHandle) await sourceHandle.close().catch(() => {});
  }
}

function targetKeyHash(relativePath: string): string {
  return createHash("sha256").update(relativePath, "utf8").digest("hex");
}

function claimPathFor(layout: OnDemandVolumeLayout, relativePath: string): string {
  return path.join(layout.claimsDir, `${targetKeyHash(relativePath)}.json`);
}

function attemptIntentPathFor(layout: OnDemandVolumeLayout, relativePath: string, attemptId: string): string {
  const attemptHash = createHash("sha256").update(attemptId, "utf8").digest("hex");
  return path.join(layout.attemptsDir, `${targetKeyHash(relativePath)}--${attemptHash}.json`);
}

function deliveredPathFor(layout: OnDemandVolumeLayout, relativePath: string): string {
  return path.join(layout.deliveredDir, `${targetKeyHash(relativePath)}.json`);
}

async function listAttemptIntentsForPath(
  layout: OnDemandVolumeLayout,
  relativePath: string,
): Promise<DeliveredAttemptRecord[]> {
  const dirStats = await lstatOrNull(layout.attemptsDir);
  if (!dirStats) return [];
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
    failPublish("VOLUME_LAYOUT_INVALID", "host-meta/attempts/ 必须是真实目录，不得为符号链接或文件");
  }
  const prefix = `${targetKeyHash(relativePath)}--`;
  const names = (await readdir(layout.attemptsDir)).filter((name) => name.startsWith(prefix) && name.endsWith(".json")).sort();
  const records: DeliveredAttemptRecord[] = [];
  for (const name of names) {
    const raw = await readJsonWithoutSymlink<unknown>(path.join(layout.attemptsDir, name));
    const parsed = parseDeliveredRecord(raw);
    if (!parsed) failPublish("VOLUME_LAYOUT_INVALID", "宿主私有 Attempt 提交意向记录损坏，拒绝信任");
    records.push(parsed);
  }
  return records;
}

const inProcessTargetQueues = new Map<string, Promise<void>>();

/**
 * 仅用于同进程内按 `(volumeRoot, relativePath)` 串行化目录与硬链接操作，避免同进程 `rmdir` 与 `link` 交错。
 * 绝不落盘持久锁文件（进程 `SIGKILL` 或断电后天然无残留锁，不存在永久锁死风险）；
 * 跨进程一致性完全由原子 `link()`、`claims/` 与 `delivered/` 不可变归属记录保障。
 */
async function withInProcessTargetQueue<T>(
  layout: OnDemandVolumeLayout,
  relativePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const memKey = `${layout.volumeRoot}\0${relativePath}`;
  const previous = inProcessTargetQueues.get(memKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => current);
  inProcessTargetQueues.set(memKey, tail);
  await previous.catch(() => {});
  try {
    return await run();
  } finally {
    release();
    if (inProcessTargetQueues.get(memKey) === tail) {
      inProcessTargetQueues.delete(memKey);
    }
  }
}

/** 仅限本包单元测试使用的故障注入钩子；不从包顶层 `index.ts` 导出。 */
export interface PublishFrozenAssetTestHooks {
  /** 替换底层硬链接调用以确定性复现 `link` 前/中/后故障或子进程 `SIGKILL`。 */
  linkFile?: (stagingPath: string, targetPath: string) => Promise<void>;
  /** 仅用于模拟跨进程无共享内存队列的交错并发场景。 */
  bypassInProcessQueueForTest?: boolean;
}

function parseClaimRecord(raw: unknown): PublishedClaimRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schema !== VOLUME_META_SCHEMA
    || typeof obj.jobId !== "string"
    || typeof obj.volumeGeneration !== "string"
    || typeof obj.versionId !== "string"
    || typeof obj.relativePath !== "string"
    || typeof obj.sha256 !== "string"
    || typeof obj.byteLength !== "number"
  ) {
    return null;
  }
  return {
    schema: VOLUME_META_SCHEMA,
    jobId: obj.jobId,
    volumeGeneration: obj.volumeGeneration,
    versionId: obj.versionId,
    relativePath: obj.relativePath,
    sha256: obj.sha256,
    byteLength: obj.byteLength,
  };
}

function parseDeliveredRecord(raw: unknown): DeliveredAttemptRecord | null {
  const base = parseClaimRecord(raw);
  if (!base) return null;
  const attemptId = (raw as Record<string, unknown>).attemptId;
  if (typeof attemptId !== "string" || attemptId.length === 0) return null;
  return { ...base, attemptId };
}

function assertClaimMatchesOrThrow(existing: PublishedClaimRecord, expected: PublishedClaimRecord): void {
  if (existing.volumeGeneration !== expected.volumeGeneration) {
    failPublish("VOLUME_GENERATION_MISMATCH", "目标路径已绑定其他卷代际，拒绝覆盖");
  }
  if (existing.jobId !== expected.jobId) {
    failPublish("VOLUME_OWNERSHIP_MISMATCH", "目标路径已绑定其他 Job，拒绝复用");
  }
  if (existing.versionId !== expected.versionId) {
    failPublish("TARGET_VERSION_CONFLICT", "目标路径已存在不同版本资产，禁止覆盖");
  }
  if (existing.byteLength !== expected.byteLength || existing.sha256 !== expected.sha256) {
    failPublish("TARGET_CONTENT_CONFLICT", "目标路径已存在不同内容摘要的资产，禁止覆盖");
  }
}

function assertDeliveredMatchesOrThrow(existing: DeliveredAttemptRecord, expected: DeliveredAttemptRecord): void {
  assertClaimMatchesOrThrow(existing, expected);
  if (existing.attemptId !== expected.attemptId) {
    failPublish("TARGET_ATTEMPT_CONFLICT", "目标路径已由其他 Attempt 发布并占用，禁止跨 Attempt 复用路径");
  }
}

/**
 * 单文件首次原子不可覆盖发布原语（无持久锁文件）：
 * 1. 严格校验路径合法性、布局隔离、卷代际与既有前缀/符号链接冲突；
 * 2. 在宿主私有 `staging/` 写入临时文件并核验全量长度与 SHA-256；
 * 3. 调用发布前复核钩子；复核失败立即中止并清理暂存文件，保证 `published/` 零残留；
 * 4. 仅依赖原子不可变 `claims/`（代际内路径版本绑定）、内核原子不可覆盖 `link()` 与
 *    `delivered/`（首次曝光后的 Attempt 归属记录）完成发布，不落盘任何持久锁文件：
 *    - 首次成功返回 `status: "published"` 与真实计费字节数；
 *    - 同 Attempt 同版本同摘要重复交付幂等返回 `status: "already_published"` 且 `countedBytes: 0`；
 *    - 异内容、异版本或跨 Attempt 复用已发布路径均 fail closed 拒绝且不改写既有文件；
 *    - `claims/` 与 `delivered/` 一经原子创建永不在 `catch` 中删除，彻底消除并发失败误删归属记录
 *      及进程 `SIGKILL` 遗留锁永久阻塞同路径两类故障。
 */
export async function publishFrozenAssetOnce(
  input: PublishFrozenAssetOnceInput,
): Promise<PublishFrozenAssetOnceResult> {
  return publishFrozenAssetOnceWithHooksForTests(input);
}

/** 仅供单测注入 `link` 故障与跨进程交错场景的内部入口；生产调用方必须使用 `publishFrozenAssetOnce`。 */
export async function publishFrozenAssetOnceWithHooksForTests(
  input: PublishFrozenAssetOnceInput,
  hooks?: PublishFrozenAssetTestHooks,
): Promise<PublishFrozenAssetOnceResult> {
  const canonicalJobId = assertUuid(input.jobId, "jobId");
  const attemptId = assertSafeIdentifier(input.attemptId, "attemptId");
  const canonicalGeneration = assertUuid(input.volumeGeneration, "volumeGeneration");
  const versionId = assertSafeIdentifier(input.versionId, "versionId");
  const relativePath = assertSafeOnDemandAssetRelativePath(input.relativePath);
  const expectedSha256 = assertSha256(input.expectedSha256);
  const expectedByteLength = assertByteLength(input.expectedByteLength);
  const mountPath = normalizeMountPath(input.mountPath, false);

  const verifiedLayout = await verifyOnDemandVolumeLayoutOnDisk(input.volumeRoot);
  const { layout, metadata } = verifiedLayout;

  if (!metadata) {
    failPublish("VOLUME_METADATA_MISSING", "缺少宿主私有卷代际元数据 host-meta/volume-meta.json，拒绝发布");
  }
  if (metadata.volumeGeneration !== canonicalGeneration) {
    failPublish("VOLUME_GENERATION_MISMATCH", "卷根代际与本次交付预期卷代际不一致，拒绝向旧代或新代卷写入");
  }
  if (metadata.jobId !== canonicalJobId || (metadata.attemptId !== undefined && metadata.attemptId !== attemptId)) {
    failPublish("VOLUME_OWNERSHIP_MISMATCH", "卷根归属的 Job 或 Attempt 与本次交付不符");
  }

  // 只读预检已有目录与目标，不提前 mkdir，保证任何前置/复核失败都在 published/ 留下零残留。
  await precheckExistingPublishedPath(layout.publishedDir, relativePath);

  const stagingPath = await stageAndVerifyBytes({
    stagingDir: layout.stagingDir,
    source: input.source,
    expectedByteLength,
    expectedSha256,
  });

  try {
    // 残余竞态边界（对齐 #1729 / ADR-0033 §7.2）：
    // `verifyBeforePublish` 仅保证在写入/硬链接发布前完成最后一次租约、代际与权限复核；
    // 回调返回到后续 `link()` 曝光之间仍存在异步操作，不单独构成撤权提交与来宾侧首次可见之间的
    // 共同顺序保证（仍存在残余窗口）。撤权并发后的外部可见性由审计与 `reconcilePendingPublish` 只读对账收敛；
    // 真实 Docker / Kubernetes 首次可见性实证留待阶段 D 在 CI 集群执行。
    const checkResult = await input.verifyBeforePublish({
      jobId: canonicalJobId,
      attemptId,
      volumeGeneration: canonicalGeneration,
      versionId,
      relativePath,
      expectedSha256,
      expectedByteLength,
    });
    if (!checkResult.ok) {
      failPublish(
        "PRE_PUBLISH_CHECK_REJECTED",
        checkResult.message ?? `发布前临界区复核未通过（${checkResult.reason}）`,
        { reason: checkResult.reason },
      );
    }
    if (
      checkResult.observedGeneration !== undefined
      && checkResult.observedGeneration.toLowerCase() !== canonicalGeneration
    ) {
      failPublish("VOLUME_GENERATION_MISMATCH", "临界区复核观测到卷代际已切换，中止发布", {
        reason: "generation_mismatch",
      });
    }

    const linkFn = hooks?.linkFile ?? link;
    const expectedClaim: PublishedClaimRecord = {
      schema: VOLUME_META_SCHEMA,
      jobId: canonicalJobId,
      volumeGeneration: canonicalGeneration,
      versionId,
      relativePath,
      sha256: expectedSha256,
      byteLength: expectedByteLength,
    };
    const expectedDelivered: DeliveredAttemptRecord = { ...expectedClaim, attemptId };

    const recordOrVerifyDelivered = async (deliveredPath: string): Promise<void> => {
      const writeStatus = await writeExclusiveJsonViaHardLink(layout.stagingDir, deliveredPath, expectedDelivered);
      if (writeStatus === "exists") {
        const existingDelivered = parseDeliveredRecord(await readJsonWithoutSymlink<unknown>(deliveredPath));
        if (!existingDelivered) failPublish("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
        assertDeliveredMatchesOrThrow(existingDelivered, expectedDelivered);
      }
    };

    const verifyExistingTargetProvenance = async (
      targetPath: string,
      claimPath: string,
      deliveredPath: string,
    ): Promise<PublishFrozenAssetOnceResult> => {
      // 严禁对无原始可信归属的既有文件补造 claims/、attempts/ 或 delivered/。
      const rawExistingClaim = await readJsonWithoutSymlink<unknown>(claimPath);
      if (rawExistingClaim === null) {
        failPublish("TARGET_PROVENANCE_UNVERIFIED", `目标路径 ${relativePath} 缺少原始版本归属记录，禁止仅凭字节补造凭证`);
      }
      const existingClaim = parseClaimRecord(rawExistingClaim);
      if (!existingClaim) failPublish("VOLUME_LAYOUT_INVALID", "宿主私有版本归属记录损坏，拒绝覆盖");
      assertClaimMatchesOrThrow(existingClaim, expectedClaim);

      const rawExistingDelivered = await readJsonWithoutSymlink<unknown>(deliveredPath);
      if (rawExistingDelivered !== null) {
        const existingDelivered = parseDeliveredRecord(rawExistingDelivered);
        if (!existingDelivered) failPublish("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
        assertDeliveredMatchesOrThrow(existingDelivered, expectedDelivered);
        const observed = await hashRegularFileNoFollow(targetPath);
        if (observed.byteLength !== expectedByteLength || observed.sha256 !== expectedSha256) {
          failPublish("TARGET_CONTENT_CONFLICT", `目标路径 ${relativePath} 已存在不同内容，不可覆盖发布已拒绝`);
        }
      } else {
        // 写 delivered/ 前崩溃恢复：仅当磁盘上已有且仅有本 attemptId 一条合法意向记录且字节吻合时才允许补落 delivered/。
        const intents = await listAttemptIntentsForPath(layout, relativePath);
        if (intents.length === 0) {
          failPublish("TARGET_PROVENANCE_UNVERIFIED", `目标路径 ${relativePath} 缺少原始 Attempt 归属记录，拒绝补造 delivered`);
        }
        if (intents.length > 1) {
          failPublish("TARGET_PROVENANCE_UNVERIFIED", `目标路径 ${relativePath} 存在多条未落账 Attempt 意向，无法唯一证明归属`);
        }
        assertDeliveredMatchesOrThrow(intents[0]!, expectedDelivered);
        const observed = await hashRegularFileNoFollow(targetPath);
        if (observed.byteLength !== expectedByteLength || observed.sha256 !== expectedSha256) {
          failPublish("TARGET_CONTENT_CONFLICT", `目标路径 ${relativePath} 已存在不同内容，不可覆盖发布已拒绝`);
        }
        await recordOrVerifyDelivered(deliveredPath);
      }

      return {
        status: "already_published",
        newlyPublished: false,
        countedBytes: 0,
        relativePath,
        guestReadPath: `${mountPath}/${relativePath}`,
        publishedPath: targetPath,
        versionId,
        sha256: expectedSha256,
        byteLength: expectedByteLength,
        volumeGeneration: canonicalGeneration,
        attemptId,
      };
    };

    const runPublishSection = async (): Promise<PublishFrozenAssetOnceResult> => {
      await ensureRealDirectory(layout.hostMetaDir, 0o700, SHARED_ASSETS_HOST_META_SUBDIR);
      await ensureRealDirectory(layout.claimsDir, 0o700, SHARED_ASSETS_CLAIMS_SUBDIR);
      await ensureRealDirectory(layout.attemptsDir, 0o700, SHARED_ASSETS_ATTEMPTS_SUBDIR);
      await ensureRealDirectory(layout.deliveredDir, 0o700, SHARED_ASSETS_DELIVERED_SUBDIR);
      const claimPath = claimPathFor(layout, relativePath);
      const attemptPath = attemptIntentPathFor(layout, relativePath, attemptId);
      const deliveredPath = deliveredPathFor(layout, relativePath);
      const targetPath = path.join(layout.publishedDir, ...relativePath.split("/"));

      // 写入新 claim/attempt 前先核查目标是否已存在，严禁对无原始归属的既有文件补写任何记录。
      await precheckExistingPublishedPath(layout.publishedDir, relativePath);
      if (await lstatOrNull(targetPath)) {
        return await verifyExistingTargetProvenance(targetPath, claimPath, deliveredPath);
      }

      let createdDirs: string[] = [];
      let targetConfirmedMatching = false;

      try {
        // link() 前原子写入不可变代际版本绑定 claims/ 与本 Attempt 提交意向 attempts/；一经落盘永不删除。
        const claimWrite = await writeExclusiveJsonViaHardLink(layout.stagingDir, claimPath, expectedClaim);
        if (claimWrite === "exists") {
          const existingClaim = parseClaimRecord(await readJsonWithoutSymlink<unknown>(claimPath));
          if (!existingClaim) failPublish("VOLUME_LAYOUT_INVALID", "宿主私有版本归属记录损坏，拒绝覆盖");
          assertClaimMatchesOrThrow(existingClaim, expectedClaim);
        }
        const attemptWrite = await writeExclusiveJsonViaHardLink(layout.stagingDir, attemptPath, expectedDelivered);
        if (attemptWrite === "exists") {
          const existingAttempt = parseDeliveredRecord(await readJsonWithoutSymlink<unknown>(attemptPath));
          if (!existingAttempt) failPublish("VOLUME_LAYOUT_INVALID", "宿主私有 Attempt 意向记录损坏，拒绝覆盖");
          assertDeliveredMatchesOrThrow(existingAttempt, expectedDelivered);
        }

        let ensured = await ensurePublishedParentDirectories(layout.publishedDir, relativePath);
        createdDirs = ensured.createdDirs;

        try {
          // 仅用同文件系统硬链接实现不可覆盖首次发布，绝不使用 rename()。
          try {
            await linkFn(stagingPath, targetPath);
          } catch (firstLinkError) {
            if (errnoCode(firstLinkError) !== "ENOENT") throw firstLinkError;
            ensured = await ensurePublishedParentDirectories(layout.publishedDir, relativePath);
            createdDirs = ensured.createdDirs;
            await linkFn(stagingPath, targetPath);
          }
          targetConfirmedMatching = true;
          await syncDirectoryBestEffort(ensured.parentDir);
          await recordOrVerifyDelivered(deliveredPath);
          return {
            status: "published",
            newlyPublished: true,
            countedBytes: expectedByteLength,
            relativePath,
            guestReadPath: `${mountPath}/${relativePath}`,
            publishedPath: targetPath,
            versionId,
            sha256: expectedSha256,
            byteLength: expectedByteLength,
            volumeGeneration: canonicalGeneration,
            attemptId,
          };
        } catch (error) {
          if (errnoCode(error) !== "EEXIST") throw error;

          const existingStats = await lstat(targetPath);
          if (existingStats.isSymbolicLink()) failPublish("SYMLINK_TRAVERSAL_REJECTED", "目标发布路径已存在符号链接，拒绝覆盖");
          if (existingStats.isDirectory()) failPublish("PATH_PREFIX_CONFLICT", `路径前缀冲突：${relativePath} 已作为目录存在`);
          if (!existingStats.isFile()) failPublish("TARGET_CONTENT_CONFLICT", `目标发布路径 ${relativePath} 不是普通文件`);

          const verified = await verifyExistingTargetProvenance(targetPath, claimPath, deliveredPath);
          targetConfirmedMatching = true;
          return verified;
        }
      } catch (error) {
        // 永不删除已原子创建的 claims/、attempts/ 与 delivered/ 归属记录；仅安全尝试 rmdir 空父目录。
        if (!targetConfirmedMatching && createdDirs.length > 0) {
          await rollbackEmptyDirectories(createdDirs);
        }
        throw error;
      }
    };

    if (hooks?.bypassInProcessQueueForTest) {
      return await runPublishSection();
    }
    return await withInProcessTargetQueue(layout, relativePath, runPublishSection);
  } finally {
    // 无论成功、幂等命中或失败，本次独占暂存文件必须清理完毕。
    await unlink(stagingPath).catch(() => {});
  }
}

/**
 * 写回回执前进程中断（`effect_pending` / `unknown`）的只读对账辅助函数：
 * - 按预期卷代际、目标路径、字节长度与 SHA-256 核实文件是否已真实可见于 `published/`；
 * - 任何归属/代际未证实、代际不符、布局异常或 I/O 异常均保持 `unknown`；
 * - 所有结果均显式标记 `autoReplayAllowed: false`，严禁对未知效果触发自动重放。
 */
export async function reconcilePendingPublish(
  input: ReconcilePendingPublishInput,
): Promise<ReconcilePendingPublishResult> {
  const canonicalJobId = assertUuid(input.jobId, "jobId");
  const attemptId = assertSafeIdentifier(input.attemptId, "attemptId");
  const canonicalGeneration = assertUuid(input.expectedVolumeGeneration, "expectedVolumeGeneration");
  const versionId = assertSafeIdentifier(input.versionId, "versionId");
  const relativePath = assertSafeOnDemandAssetRelativePath(input.relativePath);
  const expectedSha256 = assertSha256(input.expectedSha256);
  const expectedByteLength = assertByteLength(input.expectedByteLength);
  const mountPath = normalizeMountPath(input.mountPath, false);

  const notVisible = (reason: "target_absent" | "volume_absent"): ReconcilePendingPublishResult => ({
    status: "not_visible", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath,
  });
  const unknown = (
    reason: Extract<ReconcilePendingPublishResult, { status: "unknown" }>["reason"],
    observedVolumeGeneration?: string,
  ): ReconcilePendingPublishResult => ({
    status: "unknown", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath,
    ...(observedVolumeGeneration !== undefined ? { observedVolumeGeneration } : {}),
  });
  const mismatch = (
    reason: Extract<ReconcilePendingPublishResult, { status: "mismatch" }>["reason"],
    details?: { observedByteLength?: number; observedSha256?: string; observedVersionId?: string },
  ): ReconcilePendingPublishResult => ({
    status: "mismatch", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath, ...details,
  });

  if (input.volumeConfirmedAbsent === true) return notVisible("volume_absent");
  if (!input.volumeRoot || CONTROL_CHAR_RE.test(input.volumeRoot) || !path.isAbsolute(input.volumeRoot)) {
    return unknown("volume_unaccessible");
  }

  let verifiedLayout: VerifiedOnDemandVolumeLayout;
  try {
    if (!(await lstatOrNull(path.resolve(input.volumeRoot)))) return unknown("volume_unaccessible");
    verifiedLayout = await verifyOnDemandVolumeLayoutOnDisk(input.volumeRoot);
  } catch (error) {
    return unknown(error instanceof OnDemandPublishError ? "volume_layout_invalid" : "io_error");
  }

  const { layout, metadata } = verifiedLayout;
  if (!metadata) return unknown("volume_metadata_missing");

  const observedExternalGeneration = typeof input.observedVolumeGeneration === "string"
    && UUID_RE.test(input.observedVolumeGeneration)
    ? input.observedVolumeGeneration.toLowerCase()
    : null;

  if (input.observedVolumeGeneration !== undefined && input.observedVolumeGeneration !== null && !observedExternalGeneration) {
    return unknown("volume_generation_unverified");
  }
  if (observedExternalGeneration && metadata.volumeGeneration !== observedExternalGeneration) {
    return unknown("volume_generation_mismatch", metadata.volumeGeneration);
  }
  if (metadata.volumeGeneration !== canonicalGeneration) {
    return unknown("volume_generation_mismatch", metadata.volumeGeneration);
  }
  if (metadata.jobId !== canonicalJobId || (metadata.attemptId !== undefined && metadata.attemptId !== attemptId)) {
    return unknown("volume_ownership_mismatch");
  }

  try {
    const segments = relativePath.split("/");
    let current = layout.publishedDir;
    for (let index = 0; index < segments.length - 1; index += 1) {
      current = path.join(current, segments[index]!);
      const stats = await lstatOrNull(current);
      if (!stats) return notVisible("target_absent");
      if (stats.isSymbolicLink()) return unknown("volume_layout_invalid");
      if (!stats.isDirectory()) return mismatch("path_type_mismatch");
    }

    if (!isPathEqualOrInside(await realpath(current), layout.publishedDir)) {
      return unknown("volume_layout_invalid");
    }

    const targetPath = path.join(current, segments.at(-1)!);
    const targetStats = await lstatOrNull(targetPath);
    if (!targetStats) return notVisible("target_absent");
    if (targetStats.isSymbolicLink()) return unknown("volume_layout_invalid");
    if (!targetStats.isFile()) return mismatch("path_type_mismatch");

    const observed = await hashRegularFileNoFollow(targetPath);
    if (observed.byteLength !== expectedByteLength) {
      return mismatch("byte_length_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
    }
    if (observed.sha256 !== expectedSha256) {
      return mismatch("sha256_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
    }

    // 严禁仅凭字节一致放行结算：必须存在原始可信 claims/，且存在匹配 delivered/ 或唯一匹配的 attempts/ 意向记录。
    const rawClaim = await readJsonWithoutSymlink<unknown>(claimPathFor(layout, relativePath));
    if (rawClaim === null) return unknown("provenance_missing");
    const claim = parseClaimRecord(rawClaim);
    if (!claim) return unknown("volume_layout_invalid");
    if (claim.volumeGeneration !== canonicalGeneration) return unknown("volume_generation_mismatch", claim.volumeGeneration);
    if (claim.jobId !== canonicalJobId) return unknown("volume_ownership_mismatch");
    if (claim.versionId !== versionId) {
      return mismatch("version_mismatch", {
        observedByteLength: observed.byteLength, observedSha256: observed.sha256, observedVersionId: claim.versionId,
      });
    }
    if (claim.byteLength !== expectedByteLength) {
      return mismatch("byte_length_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
    }
    if (claim.sha256 !== expectedSha256) {
      return mismatch("sha256_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
    }

    const checkAttemptRecord = (record: DeliveredAttemptRecord): ReconcilePendingPublishResult | null => {
      if (record.volumeGeneration !== canonicalGeneration) return unknown("volume_generation_mismatch", record.volumeGeneration);
      if (record.jobId !== canonicalJobId) return unknown("volume_ownership_mismatch");
      if (record.attemptId !== attemptId) {
        return mismatch("attempt_mismatch", {
          observedByteLength: observed.byteLength, observedSha256: observed.sha256, observedVersionId: record.versionId,
        });
      }
      if (record.versionId !== versionId) {
        return mismatch("version_mismatch", {
          observedByteLength: observed.byteLength, observedSha256: observed.sha256, observedVersionId: record.versionId,
        });
      }
      if (record.byteLength !== expectedByteLength) {
        return mismatch("byte_length_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
      }
      if (record.sha256 !== expectedSha256) {
        return mismatch("sha256_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
      }
      return null;
    };

    const rawDelivered = await readJsonWithoutSymlink<unknown>(deliveredPathFor(layout, relativePath));
    if (rawDelivered !== null) {
      const delivered = parseDeliveredRecord(rawDelivered);
      if (!delivered) return unknown("volume_layout_invalid");
      const problem = checkAttemptRecord(delivered);
      if (problem) return problem;
    } else {
      const intents = await listAttemptIntentsForPath(layout, relativePath);
      if (intents.length === 0) return unknown("provenance_missing");
      if (intents.length > 1) return unknown("provenance_ambiguous");
      const problem = checkAttemptRecord(intents[0]!);
      if (problem) return problem;
    }

    return {
      status: "visible_verified",
      canSettleDelivered: true,
      autoReplayAllowed: false,
      volumeGeneration: canonicalGeneration,
      relativePath,
      guestReadPath: `${mountPath}/${relativePath}`,
      publishedPath: targetPath,
      versionId,
      observedByteLength: observed.byteLength,
      observedSha256: observed.sha256,
    };
  } catch (error) {
    if (
      error instanceof OnDemandPublishError
      && (error.code === "SYMLINK_TRAVERSAL_REJECTED" || error.code === "VOLUME_LAYOUT_INVALID")
    ) {
      return unknown("volume_layout_invalid");
    }
    return unknown("io_error");
  }
}
