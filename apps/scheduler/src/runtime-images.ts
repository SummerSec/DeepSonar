import { createHash } from "node:crypto";
import { assertCurrentRuntimeImageKey, isRetiredRuntimeImageKey, RETIRED_RUNTIME_IMAGE_KEYS, RuntimeImageRetiredError } from "@deepsonar/shared-types";
import { currentRuntimeImageRegistry } from "./runtime-image-retirement.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isOfficialRuntimeImageKey, runtimeManualFromScanSummary, type RuntimeManualMetadata } from "./runtime-image-manual.js";
import { inspectLocalRuntimeImage, probeLocalRuntimeImageTools } from "./runtime-image-local-inspection.js";
import {
  enrichRegistryVersionsWithBundledTools,
  normalizeRuntimeImageTools,
  type RuntimeImageToolEntry,
} from "./runtime-image-tools.js";
import {
  toolsManifestSha256SyncChange,
  warnToolsManifestSha256Overwrite,
} from "./runtime-image-manifest-hash.js";
import { config } from "./config.js";
import { runtimeImageRegistryNextSyncDelayMs } from "./runtime-image-registry-timing.js";
export { runtimeImageRegistryNextSyncDelayMs };
import { sql } from "./db.js";
import { invalidateWarmPoolImageRef } from "./domains/worker-nodes/index.js";
import {
  interruptInFlightRuntimeImagePullTasks,
  loadLatestRuntimeImagePullTask,
  persistRuntimeImagePullTask,
  recountRuntimeImagePullTaskCounts,
  resetRuntimeImagePullTaskStore,
  type RuntimeImagePullItem,
  type RuntimeImagePullTask,
} from "./runtime-image-pull-status.js";
import { classifyRuntimeImagePullFailure } from "./runtime-image-pull-timeout.js";

import { immutableDigest, localImageDigest, sanitizeRuntimeImageError } from "./runtime-image-oci.js";
export {
  RUNTIME_IMAGE_CHANNEL_TIMEOUT_FALLBACK_ERROR,
  RUNTIME_IMAGE_DIGEST_NOT_FOUND_ERROR,
  immutableDigest,
  localImageDigest,
  sanitizeRuntimeImageError,
} from "./runtime-image-oci.js";
import {
  assertRuntimeImageAvailable,
  configureRuntimeImageEnsureCatalogLoader,
  prepareRuntimeImage,
  type RuntimeImageEnsureDependencies,
  type RuntimeImagePreparationResult,
  type StartRuntimeImagePullInput,
} from "./runtime-image-ensure.js";
export {
  assertRuntimeImageAvailable,
  ensureRuntimeImageAvailable,
  isDigestNotFoundError,
  isTransientRegistryTransportError,
  localRuntimeImageMatchesRef,
  prepareRuntimeImage,
  verifiedSameDigestChannelRefs,
} from "./runtime-image-ensure.js";
export type {
  RuntimeImageEnsureDependencies,
  RuntimeImageEnsureInspection,
  RuntimeImagePreparationResult,
  RuntimeImagePullOptions,
} from "./runtime-image-ensure.js";
import {
  classifyRuntimeImageReadinessFromState,
  hostManagesRuntimeImageLayers,
  toRuntimeImageStatusEntry,
  type RuntimeImageReadinessView,
  type RuntimeImageStatusEntry,
} from "./runtime-image-readiness.js";
import {
  parseOciDigestRef,
  parseRuntimeImageRegistry,
  RUNTIME_IMAGE_REGISTRY_CHANNELS,
  RUNTIME_IMAGE_REGISTRY_SCHEMA_V1,
  SERVER_OWNED_RUNTIME_IMAGE_REGISTRY_POLICY,
  effectiveMinRuntimeImageVersion,
  isRuntimeImageBelowPlatformMin,
  type MinRuntimeImageRequirement,
  type RuntimeImageRegistry as RuntimeImageRegistryContract,
  type RuntimeImageRegistryChannel,
  type RuntimeImageRegistryChannelEvidence,
  type RuntimeImageRegistryPolicy,
  type RuntimeImageRegistryVersion as RuntimeImageRegistryVersionContract,
} from "./runtime-image-registry-contract.js";
import { type HubRuntimeImageCapability, type HubRuntimeImageCatalogEntry, hubRuntimeImageCapability, officialHubRuntimeImageCapabilityKeys, toHubRuntimeImageCatalogEntry } from "./hub-runtime-image-capability.js";
import { recordPlatformUpdateCheckFromRegistry } from "./domains/platform-updates/index.js";
import { fetchGithubResource, fetchOfficialRegistryText, isRetryableRegistryFetchError } from "./runtime-image-registry-fetch.js";
export { fetchGithubResource, isRetryableRegistryFetchError };
export type { HubRuntimeImageCapability, HubRuntimeImageCatalogEntry };
export { hubRuntimeImageCapability, officialHubRuntimeImageCapabilityKeys, toHubRuntimeImageCatalogEntry };

export {
  createServerOwnedRuntimeImageRegistryPolicy,
  effectiveMinRuntimeImageVersion,
  isRuntimeImageBelowPlatformMin,
  legacyRuntimeImageRef,
  parseOciDigestRef,
  parseRuntimeImageRegistry,
  parsePlatformReleaseManifest,
  compareSemverCore,
  runtimeImageVersionCore,
  RUNTIME_IMAGE_REGISTRY_CHANNELS,
  RUNTIME_IMAGE_REGISTRY_METADATA_SOURCES,
  RUNTIME_IMAGE_REGISTRY_SCHEMA_V1,
  RUNTIME_IMAGE_REGISTRY_SCHEMA_V2,
  SERVER_OWNED_RUNTIME_IMAGE_REGISTRY_POLICY,
  validateRuntimeImageRegistryPolicy,
} from "./runtime-image-registry-contract.js";
export type {
  MinRuntimeImageRequirement,
  PlatformReleaseManifest,
  PlatformReleaseImage,
  ParsedOciDigestRef,
  RuntimeImageRegistryChannel,
  RuntimeImageRegistryChannelPolicy,
  RuntimeImageRegistryChannelEvidence,
  RuntimeImageRegistryChannelProvenance,
  RuntimeImageRegistryMetadataSource,
  RuntimeImageRegistryPolicy,
} from "./runtime-image-registry-contract.js";
export { OFFICIAL_RUNTIME_IMAGE_KEYS, isOfficialRuntimeImageKey } from "./runtime-image-manual.js";

export const RUNTIME_IMAGE_CONTRACT = "deepsonar.runtime.contract/v1";
/** Legacy schema constant retained for existing callers; v2 is accepted by the parser. */
export const RUNTIME_IMAGE_REGISTRY_SCHEMA = RUNTIME_IMAGE_REGISTRY_SCHEMA_V1;
const RUNTIME_IMAGE_REGISTRY_CACHE_MS = 5 * 60_000;
/** #761：连续失败到此阈值才真降级到 bundled，避免单次瞬时失败翻状态。 */
const RUNTIME_IMAGE_REGISTRY_STALE_FAILURE_LIMIT = 3;

export type RuntimeImageRegistryVersion = RuntimeImageRegistryVersionContract;
export type RuntimeImageRegistry = RuntimeImageRegistryContract;

export interface OfficialProjectPinRoll {
  project_id: string;
  image_id: string;
  image_key: string;
  from_version_id: string;
  from_version: string | null;
  to_version_id: string;
  to_version: string | null;
}

export interface RuntimeImageCatalogSyncResult {
  registry: RuntimeImageRegistry;
  product_count: number;
  version_count: number;
  synced_at: string;
  pin_rolls: OfficialProjectPinRoll[];
}

export function shouldReconcileRuntimeImagePromotions(registry: RuntimeImageRegistry): boolean {
  return registry.fallback !== true;
}

/** Fallback catalogs may insert missing official rows; they must not rename or overwrite existing trust. */
export function officialCatalogWriteMode(registry: RuntimeImageRegistry): "authoritative" | "insert-only" {
  return registry.fallback === true ? "insert-only" : "authoritative";
}

export type {
  RuntimeImagePullItem,
  RuntimeImagePullStatusView,
  RuntimeImagePullTask,
  RuntimeImagePullTaskStatus,
} from "./runtime-image-pull-status.js";
export {
  idleRuntimeImagePullStatus,
  recountRuntimeImagePullTaskCounts,
  toRuntimeImagePullStatusView,
} from "./runtime-image-pull-status.js";
export {
  RUNTIME_IMAGE_PULL_MAX_ATTEMPTS,
  RUNTIME_IMAGE_PULL_TIMEOUT_AUTO_MAX_SEC,
  RUNTIME_IMAGE_PULL_TIMEOUT_AUTO_MIN_SEC,
  RUNTIME_IMAGE_PULL_TIMEOUT_ENV,
  RUNTIME_IMAGE_PULL_TIMEOUT_ENV_MAX_SEC,
  RUNTIME_IMAGE_PULL_TIMEOUT_ENV_MIN_SEC,
  classifyRuntimeImagePullFailure,
  isRetryableRuntimeImagePullFailure,
  resolveRuntimeImagePullTimeoutSec,
} from "./runtime-image-pull-timeout.js";
export type {
  RuntimeImageReadiness,
  RuntimeImageReadinessView,
  RuntimeImageStatusEntry,
} from "./runtime-image-readiness.js";
export { assertHubRuntimeImageReady } from "./runtime-image-readiness.js";

let runtimeImagePullTask: RuntimeImagePullTask | null = null;
type RemoteRegistryCache = {
  registry: RuntimeImageRegistry | null;
  checked_at: number;
  /** 最近一次失败原因；成功时为 null。 */
  error: string | null;
  /** #761：连续失败次数，用于「保留上次成功清单」的阈值判定。 */
  consecutive_failures: number;
  /** #761：最近一次成功拉取时间；首次成功前为 null。 */
  last_success_at: number | null;
};
let remoteRegistryCache: RemoteRegistryCache | null = null;

/** Test-only: drop the process-wide remote registry cache. */
export function resetRemoteRuntimeImageRegistryCacheForTests(): void {
  remoteRegistryCache = null;
}

export interface RuntimeImageSnapshot {
  runtime_image_id: string | null;
  runtime_image_version_id: string | null;
  image_key: string;
  image_ref: string;
  image_digest: string;
  /** Catalog version label at freeze time; historical snapshots may omit it. */
  image_version?: string | null;
  tools_manifest_sha256: string | null;
  manual?: RuntimeManualMetadata | null;
  admission_scan_id: string | null;
  contract_version: string;
  source_kind: "official" | "third_party" | "fake";
  trust_status: "trusted" | "fake";
  /** Official channel selected by the platform at Job creation time. */
  registry_channel?: RuntimeImageRegistryChannel | null;
}

export class RuntimeImageChannelUnavailableError extends Error {
  readonly code = "RUNTIME_IMAGE_CHANNEL_UNAVAILABLE" as const;
  /** Routes may map this typed fail-closed condition to HTTP 409. */
  readonly statusCode = 409 as const;
  readonly channel: RuntimeImageRegistryChannel;
  readonly imageKey?: string;

  constructor(channel: RuntimeImageRegistryChannel, imageKey?: string) {
    super(
      imageKey
        ? `runtime image channel ${channel} has no trusted reference for ${imageKey}`
        : `runtime image channel ${channel} has no trusted reference`,
    );
    this.name = "RuntimeImageChannelUnavailableError";
    this.channel = channel;
    this.imageKey = imageKey;
  }
}

export class RuntimeImagePlatformUnavailableError extends Error {
  readonly code = "RUNTIME_IMAGE_PLATFORM_UNAVAILABLE" as const;
  readonly statusCode = 409 as const;

  constructor(readonly imageKey: string, readonly platform: string) {
    super(`runtime image ${imageKey} has no verified trusted version for ${platform}; catalog/admission metadata must declare platforms explicitly`);
    this.name = "RuntimeImagePlatformUnavailableError";
  }
}

export class RuntimeImageRevokedError extends Error {
  readonly code = "RUNTIME_IMAGE_REVOKED" as const;
  readonly statusCode = 409 as const;

  constructor(readonly imageKey: string, readonly platform: string) {
    super(`runtime image ${imageKey} has no trusted version for ${platform}; available versions are revoked`);
    this.name = "RuntimeImageRevokedError";
  }
}

export class RuntimeImageNotTrustedError extends Error {
  readonly code = "RUNTIME_IMAGE_NOT_TRUSTED" as const;
  readonly statusCode = 409 as const;

  constructor(readonly imageKey: string, readonly platform: string) {
    super(`runtime image ${imageKey} has no trusted version for ${platform}`);
    this.name = "RuntimeImageNotTrustedError";
  }
}

export function officialDefaultImageRevokedWarning(imageKey: string): string {
  return `official default image ${imageKey} revoked`;
}

export async function listOfficialDefaultImageTrustWarnings(
  db: typeof sql = sql,
): Promise<Array<{ image_key: string; version: string | null; trust_status: string }>> {
  return db`
    SELECT ri.image_key, v.version, v.trust_status
    FROM runtime_images ri
    JOIN runtime_image_versions v ON v.runtime_image_id = ri.id
    WHERE ri.official = true
      AND ri.enabled = true
      AND ri.project_opt_in = false
      AND v.trust_status = 'revoked'
      AND NOT EXISTS (
        SELECT 1 FROM runtime_image_versions trusted
        WHERE trusted.runtime_image_id = ri.id AND trusted.trust_status = 'trusted'
      )
    ORDER BY ri.image_key, v.version`;
}

export async function writeOfficialDefaultImageTrustWarnings(db: typeof sql = sql): Promise<string[]> {
  const rows = await listOfficialDefaultImageTrustWarnings(db);
  const warnings = [...new Set(rows.map((row) => officialDefaultImageRevokedWarning(String(row.image_key))))];
  for (const warning of warnings) {
    console.warn(`[runtime-images] ${warning}`);
  }
  return warnings;
}

export type RuntimeImageSelectionDiagnosis = {
  imageKey: string;
  official: boolean;
  hostPlatform: string;
  channel: RuntimeImageRegistryChannel;
  hasTrustedHostPlatform: boolean;
  hasTrustedVersion: boolean;
  hasRevokedHostPlatform: boolean;
  hasRevokedVersion: boolean;
  hasSelectedRef: boolean;
};

/** Trusted+platform missing is PLATFORM; no trusted but revoked is REVOKED; otherwise NOT_TRUSTED. */
export function diagnoseRuntimeImageSelectionFailure(input: RuntimeImageSelectionDiagnosis): Error {
  if (input.hasTrustedHostPlatform) {
    if (input.official && !input.hasSelectedRef) {
      return new RuntimeImageChannelUnavailableError(input.channel, input.imageKey);
    }
    return new Error("runtime image binding has no matching trusted version");
  }
  if (input.hasTrustedVersion) {
    return new RuntimeImagePlatformUnavailableError(input.imageKey, input.hostPlatform);
  }
  if (input.hasRevokedHostPlatform || input.hasRevokedVersion) {
    return new RuntimeImageRevokedError(input.imageKey, input.hostPlatform);
  }
  return new RuntimeImageNotTrustedError(input.imageKey, input.hostPlatform);
}

/** Explicit project pin vs latest trusted. Null pin already follows latest. */
export type RuntimeImagePinClassification = "follow_latest" | "pin_ok" | "pin_stale" | "unavailable";
export const RUNTIME_IMAGE_PIN_POLICIES = ["follow", "hold"] as const;
export type RuntimeImagePinPolicy = (typeof RUNTIME_IMAGE_PIN_POLICIES)[number];
export const OFFICIAL_CATALOG_PIN_ROLL_TRIGGER = "official_catalog_promote";

export function runtimeImagePinPolicy(value: unknown): RuntimeImagePinPolicy {
  return value === "hold" ? "hold" : "follow";
}

export function classifyRuntimeImagePin(input: {
  selectedVersionId: string | null | undefined;
  pinMatchesExecutableTrusted: boolean;
  latestTrustedVersionId: string | null | undefined;
}): RuntimeImagePinClassification {
  const pin = runtimeImageVersionPin(input.selectedVersionId);
  const latest = input.latestTrustedVersionId ?? null;
  if (!pin) return latest ? "follow_latest" : "unavailable";
  if (input.pinMatchesExecutableTrusted) return "pin_ok";
  return latest ? "pin_stale" : "unavailable";
}

/** Official catalog promote may rewrite only stale official pins that opted into follow. */
export function shouldRollOfficialProjectPin(input: {
  official: boolean;
  pinPolicy?: unknown;
  selectedVersionId: string | null | undefined;
  pinClassification: RuntimeImagePinClassification;
  latestTrustedVersionId: string | null | undefined;
}): boolean {
  if (!input.official) return false;
  if (runtimeImagePinPolicy(input.pinPolicy) === "hold") return false;
  const pin = runtimeImageVersionPin(input.selectedVersionId);
  const latest = input.latestTrustedVersionId ?? null;
  return Boolean(pin && latest && pin !== latest && input.pinClassification === "pin_stale");
}

export function runtimeImagePinStaleMessage(input: {
  roleName?: string;
  imageKey: string;
  selectedVersion: string | null;
  selectedVersionId: string;
  latestVersion: string | null;
  latestVersionId: string;
}): string {
  const pinned = input.selectedVersion ?? input.selectedVersionId;
  const latest = input.latestVersion ?? input.latestVersionId;
  const subject = input.roleName
    ? `${input.roleName} 所需 runtime image ${input.imageKey}`
    : `runtime image ${input.imageKey}`;
  return `${subject} 仍固定在 ${pinned}，该 pin 当前不是可执行的 trusted 版本；最新 trusted 为 ${latest}。请一键升级项目 pin，或改为跟随最新（version_id=null）。`;
}

export function runtimeImageBelowPlatformMinMessage(input: {
  roleName?: string;
  imageKey: string;
  version: string;
  minVersion: string;
}): string {
  const subject = input.roleName
    ? `${input.roleName} 所需 runtime image ${input.imageKey}`
    : `runtime image ${input.imageKey}`;
  return `${subject} 版本 ${input.version} 低于本平台最低要求 ${input.minVersion}。请升级市场 trusted 版本或改选满足下限的 pin。`;
}

export class RuntimeImageBelowPlatformMinError extends Error {
  readonly code = "RUNTIME_IMAGE_BELOW_PLATFORM_MIN" as const;
  readonly statusCode = 409 as const;

  constructor(
    readonly imageKey: string,
    readonly version: string,
    readonly minVersion: string,
    readonly imageId?: string | null,
    readonly projectId?: string | null,
  ) {
    super(runtimeImageBelowPlatformMinMessage({ imageKey, version, minVersion }));
    this.name = "RuntimeImageBelowPlatformMinError";
  }
}

let appliedMinRuntimeImage: MinRuntimeImageRequirement | null = null;

export function rememberAppliedMinRuntimeImage(min: MinRuntimeImageRequirement | null | undefined): void {
  appliedMinRuntimeImage = min ?? null;
}

export function platformMinRuntimeImage(): MinRuntimeImageRequirement | null {
  return appliedMinRuntimeImage;
}

export function resetAppliedMinRuntimeImage(): void {
  appliedMinRuntimeImage = null;
}

export function resolveMinRuntimeImage(
  registry: RuntimeImageRegistry | null | undefined,
  bundled?: RuntimeImageRegistry | null,
): MinRuntimeImageRequirement | null {
  return registry?.min_runtime_image ?? bundled?.min_runtime_image ?? null;
}

export class RuntimeImagePinStaleError extends Error {
  readonly code = "RUNTIME_IMAGE_PIN_STALE" as const;
  readonly statusCode = 409 as const;

  constructor(
    readonly imageKey: string,
    readonly imageId: string,
    readonly selectedVersionId: string,
    readonly selectedVersion: string | null,
    readonly latestVersionId: string,
    readonly latestVersion: string | null,
    readonly projectId?: string | null,
  ) {
    super(runtimeImagePinStaleMessage({
      imageKey,
      selectedVersion,
      selectedVersionId,
      latestVersion,
      latestVersionId,
    }));
    this.name = "RuntimeImagePinStaleError";
  }
}

export function runtimeImageHttpError(error: unknown): { statusCode: number; body: Record<string, unknown> } | null {
  if (error instanceof RuntimeImageRetiredError) {
    return { statusCode: error.statusCode, body: { error: error.message, error_code: error.code, image_key: error.imageKey } };
  }
  if (error instanceof RuntimeImageBelowPlatformMinError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        error_code: error.code,
        image_key: error.imageKey,
        selected_version: error.version,
        min_version: error.minVersion,
        ...(error.imageId ? { image_id: error.imageId } : {}),
        ...(error.projectId ? { project_id: error.projectId } : {}),
      },
    };
  }
  if (error instanceof RuntimeImagePinStaleError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        error_code: error.code,
        image_key: error.imageKey,
        image_id: error.imageId,
        selected_version_id: error.selectedVersionId,
        selected_version: error.selectedVersion,
        latest_version_id: error.latestVersionId,
        latest_version: error.latestVersion,
        ...(error.projectId ? {
          upgrade: {
            method: "PUT",
            path: `/projects/${error.projectId}/runtime-images/${error.imageId}`,
            body: { enabled: true, version_id: error.latestVersionId },
            follow_latest_body: { enabled: true, version_id: null },
          },
        } : {}),
      },
    };
  }
  if (error instanceof RuntimeImageChannelUnavailableError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        error_code: error.code,
        channel: error.channel,
        ...(error.imageKey ? { image_key: error.imageKey } : {}),
      },
    };
  }
  if (error instanceof RuntimeImagePlatformUnavailableError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        error_code: error.code,
        image_key: error.imageKey,
        platform: error.platform,
      },
    };
  }
  if (error instanceof RuntimeImageRevokedError || error instanceof RuntimeImageNotTrustedError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        error_code: error.code,
        image_key: error.imageKey,
        platform: error.platform,
      },
    };
  }
  if (error instanceof RuntimeImageNotReadyError) {
    return {
      statusCode: 409,
      body: {
        error: error.imageKey
          ? `运行镜像尚未准备完成：${error.imageKey}`
          : "运行镜像尚未准备完成。",
        error_code: error.code,
        image_key: error.imageKey,
        readiness: error.readiness,
        preparing: error.preparing,
        task_id: error.taskId,
        checked_at: error.checkedAt,
        poll: { path: "/runtime-images/registry/pull-status" },
      },
    };
  }
  return null;
}

import { RuntimeImageNotReadyError } from "./runtime-image-errors.js";
export { RuntimeImageNotReadyError } from "./runtime-image-errors.js";

/** Retained for route fallbacks. Project enablement and admin pull now enqueue instead of throwing. */
export class RuntimeImagePreparationBusyError extends Error {
  readonly code = "runtime_image_preparation_busy" as const;
  readonly statusCode = 409 as const;
  constructor() {
    super("runtime image preparation is already running; poll pull-status and retry after completion");
    this.name = "RuntimeImagePreparationBusyError";
  }
}

function isRuntimeImageRegistryChannel(value: unknown): value is RuntimeImageRegistryChannel {
  return RUNTIME_IMAGE_REGISTRY_CHANNELS.includes(value as RuntimeImageRegistryChannel);
}

function legacyChannelForRef(value: string): RuntimeImageRegistryChannel | null {
  try {
    const parsed = parseOciDigestRef(value);
    const namespace = parsed.path.split("/")[0];
    for (const channel of RUNTIME_IMAGE_REGISTRY_CHANNELS) {
      const policy = SERVER_OWNED_RUNTIME_IMAGE_REGISTRY_POLICY[channel];
      if (policy.hosts.includes(parsed.host) && policy.namespaces.includes(namespace ?? "")) return channel;
    }
  } catch {
    // Legacy rows may contain local/third-party refs; those must not be
    // reclassified as an official registry channel.
  }
  return null;
}

/** Read the platform-global channel.  Callers creating Jobs should invoke this
 * through their transaction so the selected value is frozen with the snapshot. */
export async function readRuntimeRegistryChannel(
  db: typeof sql,
  lock: "share" | "update" = "share",
): Promise<RuntimeImageRegistryChannel> {
  const [row] = lock === "update"
    ? await db`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR UPDATE`
    : await db`SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR SHARE`;
  const channel = row?.runtime_registry_channel;
  if (!isRuntimeImageRegistryChannel(channel)) {
    throw new Error("global runtime registry channel is invalid");
  }
  return channel;
}

/**
 * Update the platform-global channel on a caller-owned transaction.  The
 * singleton row is locked before validation/update so a concurrent Job
 * snapshot sees either the old or the new channel, never a torn setting.
 */
export async function updateRuntimeRegistryChannel(
  db: typeof sql,
  channel: RuntimeImageRegistryChannel,
): Promise<{ previous_channel: RuntimeImageRegistryChannel; channel: RuntimeImageRegistryChannel }> {
  if (!isRuntimeImageRegistryChannel(channel)) {
    throw new Error("runtime registry channel must be github, dockerhub, or aliyun-acr");
  }
  const [current] = await db`
    SELECT runtime_registry_channel FROM global_settings WHERE id = 'global' FOR UPDATE`;
  const previous = current?.runtime_registry_channel;
  if (!isRuntimeImageRegistryChannel(previous)) {
    throw new Error("global runtime registry channel is invalid");
  }
  await db`
    UPDATE global_settings
    SET runtime_registry_channel = ${channel}, updated_at = now()
    WHERE id = 'global'`;
  return { previous_channel: previous, channel };
}

/**
 * Factory defaults are deliberately kept in one server-side map.  RoleConfig
 * may override the key, but a missing/null key must resolve through this map so
 * Job snapshots cannot silently drift back to the slim Base for dynamic tests.
 * Verify stays on Base by default; a project RoleConfig can explicitly select
 * a trusted dynamic-capable image for a particular target.
 */
export const DEFAULT_RUNTIME_IMAGE_BY_ROLE: Readonly<Record<string, string>> = Object.freeze({
  test: "deepsonar-kali-minimal",
  audit: "deepsonar-audit",
  verify: "deepsonar-base",
});

export function defaultRuntimeImageKey(roleName: string): string {
  return DEFAULT_RUNTIME_IMAGE_BY_ROLE[roleName] ?? "deepsonar-base";
}

/** Omission/null means track the latest trusted version; only an explicit id pins. */
export function runtimeImageVersionPin(versionId: string | null | undefined): string | null {
  return versionId ?? null;
}


/** Return the digest visible to the legacy GitHub-backed runtime consumer. */
export function legacyProjectedRegistryDigest(version: RuntimeImageRegistryVersion): string | null {
  if (!version.image_ref) return null;
  return version.digest ?? immutableDigest(version.image_ref);
}

/** Collect only digests that have an actual legacy GitHub projection. */
export function legacyProjectedRegistryDigests(versions: readonly RuntimeImageRegistryVersion[]): string[] {
  return [...new Set(versions.map(legacyProjectedRegistryDigest).filter((value): value is string => Boolean(value)))];
}

/** Resolve exactly the requested channel.  Callers must not substitute a
 * different host when this returns null. */
export function runtimeImageRefForChannel(
  version: RuntimeImageRegistryVersion,
  channel: RuntimeImageRegistryChannel,
): string | null {
  const ref = version.registry_refs?.[channel];
  if (typeof ref === "string") return ref;
  return version.image_ref && legacyChannelForRef(version.image_ref) === channel
    ? version.image_ref
    : null;
}

/**
 * Compare runtime-image version labels for "latest" selection.
 * Prefer higher dotted numeric prefixes (0.1.34 > 0.1.33); fall back to
 * localeCompare so configured-* / platform-suffixed labels stay deterministic.
 */
export function compareRuntimeImageVersionLabels(left: string, right: string): number {
  const tokenize = (value: string): Array<number | string> => {
    const parts = value.trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return parts.map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  };
  const a = tokenize(left);
  const b = tokenize(right);
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const av = a[i];
    const bv = b[i];
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    if (typeof av === "number" && typeof bv === "number") {
      if (av !== bv) return av < bv ? -1 : 1;
      continue;
    }
    if (typeof av === "number") return 1;
    if (typeof bv === "number") return -1;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

/**
 * Default async pull selects at most one immutable ref per product: the
 * selected-channel version that best matches the host platform and sorts as
 * the latest label. Historical trusted digests stay in DB for pin/Job
 * snapshots but are not bulk-pulled.
 */
export function selectLatestRuntimeImagePullItems(
  images: readonly { image_key: string; versions: readonly RuntimeImageRegistryVersion[] }[],
  channel: RuntimeImageRegistryChannel,
  hostPlatform: string = hostRuntimePlatform(),
): Array<{ image_key: string; image_ref: string }> {
  const items: Array<{ image_key: string; image_ref: string }> = [];
  for (const image of images) {
    if (image.versions.length === 0) continue;
    const platformVersions = image.versions.filter((version) => version.platforms?.includes(hostPlatform));
    if (platformVersions.length === 0) {
      throw new RuntimeImagePlatformUnavailableError(image.image_key, hostPlatform);
    }
    const candidates: Array<{ version: RuntimeImageRegistryVersion; imageRef: string }> = [];
    for (const version of platformVersions) {
      const imageRef = runtimeImageRefForChannel(version, channel);
      if (!imageRef) continue;
      candidates.push({ version, imageRef });
    }
    if (candidates.length === 0) {
      if (image.versions.some((version) => Object.keys(version.registry_refs ?? {}).length > 0)) {
        throw new RuntimeImageChannelUnavailableError(channel, image.image_key);
      }
      continue;
    }
    candidates.sort((left, right) => {
      const versionDiff = compareRuntimeImageVersionLabels(right.version.version, left.version.version);
      if (versionDiff !== 0) return versionDiff;
      const leftDigest = left.version.digest ?? left.imageRef;
      const rightDigest = right.version.digest ?? right.imageRef;
      return rightDigest.localeCompare(leftDigest);
    });
    items.push({ image_key: image.image_key, image_ref: candidates[0]!.imageRef });
  }
  return items;
}

function immutableImageRepository(imageRef: string): string {
  const at = imageRef.lastIndexOf("@");
  return (at >= 0 ? imageRef.slice(0, at) : imageRef).trim().toLowerCase().replace(/\/+$/, "");
}

function normalizePreferredRegistry(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\/+$/, "");
  if (!normalized) return "";
  if (normalized.includes("://") || normalized.includes("@") || normalized.includes("?") || normalized.includes("#")) {
    throw new Error("DEEPSONAR_IMAGE_REGISTRY 必须是 registry/namespace 基址");
  }
  return normalized;
}

/**
 * 从已解析清单的 registry_refs 中选择部署 registry 下的不可变引用。
 * 配置为空时保留清单的 image_ref；配置存在但没有精确匹配时拒绝同步，
 * 防止准入 Worker 退回到部署不可达的 GitHub 投影。
 */
export function selectRuntimeImageRef(
  imageKey: string,
  version: RuntimeImageRegistryVersion,
  preferredRegistry = config.images.preferredRegistry,
): string {
  const preferred = normalizePreferredRegistry(preferredRegistry);
  if (!preferred) {
    if (typeof version.image_ref === "string" && version.image_ref) return version.image_ref;
    throw new Error(`官方镜像 ${imageKey}@${version.version} 缺少 image_ref`);
  }
  const matches = Object.values(version.registry_refs ?? {})
    .filter((ref): ref is string => typeof ref === "string")
    .filter((ref) => immutableImageRepository(ref).startsWith(`${preferred}/`));
  if (matches.length !== 1) {
    throw new Error(`官方镜像 ${imageKey}@${version.version} 没有匹配 DEEPSONAR_IMAGE_REGISTRY=${preferred} 的已核验 registry_ref`);
  }
  return matches[0]!;
}


export { inspectLocalRuntimeImage, probeLocalRuntimeImageTools };
export {
  enrichRegistryVersionsWithBundledTools,
  normalizeRuntimeImageTools,
};
export type { RuntimeImageToolEntry };
export {
  coalesceToolsManifestSha256,
  catalogMatchesDualHash,
  normalizeToolsManifestSha256,
  toolsManifestSha256SyncChange,
} from "./runtime-image-manifest-hash.js";
export type { RuntimeImageLocalInspection } from "./runtime-image-local-inspection.js";

function fakeSnapshot(imageKey: string): RuntimeImageSnapshot {
  const digest = `sha256:${createHash("sha256").update(`fake:${imageKey}`).digest("hex")}`;
  return {
    runtime_image_id: null,
    runtime_image_version_id: null,
    image_key: imageKey,
    image_ref: `fake://${imageKey}@${digest}`,
    image_digest: digest,
    image_version: null,
    tools_manifest_sha256: null,
    admission_scan_id: null,
    contract_version: RUNTIME_IMAGE_CONTRACT,
    source_kind: "fake",
    trust_status: "fake",
  };
}

/**
 * Runtime-facing wrapper.  The default policy is server-owned and pins ACR to
 * the exact published endpoint, so another ACR ref is rejected
 * unless a caller explicitly supplies a policy constructed by the server.
 */
export function parseRegistry(
  raw: unknown,
  policy: RuntimeImageRegistryPolicy = SERVER_OWNED_RUNTIME_IMAGE_REGISTRY_POLICY,
): RuntimeImageRegistry {
  return parseRuntimeImageRegistry(raw, policy);
}

async function loadBundledRuntimeImageRegistry(): Promise<RuntimeImageRegistry> {
  const candidates = [
    path.resolve(process.cwd(), "deploy/runtime-image-registry.json"),
    path.resolve(process.cwd(), "../../deploy/runtime-image-registry.json"),
  ];
  for (const filePath of candidates) {
    try {
      const file = await readFile(filePath, "utf8");
      // Validate the original asset in full before any current-product projection.
      return parseRegistry(JSON.parse(file) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`读取运行时镜像注册表失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  throw new Error(`找不到运行时镜像注册表；已尝试：${candidates.join("、")}`);
}

function registryFetchError(error: unknown): string {
  const text = sanitizeRuntimeImageError(error, 512);
  if (!text) return "remote registry request failed";
  if (/^HTTP \d{3}$/i.test(text)) return text;
  if (/redirect/i.test(text)) return "remote registry redirect rejected";
  if (/timeout|timed out|abort/i.test(text)) return "remote registry request timed out";
  if (/JSON|schema|注册表|runtime-image-registry/i.test(text)) return "remote registry payload invalid";
  if (/host|信任边界|hostname/i.test(text)) return "remote registry host rejected";
  return "remote registry unavailable";
}

/** Exported for deterministic backend tests; host/redirect guards stay inside. */
async function fetchOfficialRuntimeRegistry(): Promise<RuntimeImageRegistry> {
  // #761：有界重试 + 无 token 时的 api.github.com 备选通道都由 fetch 层负责；
  // 这里只保留「解析并校验契约」这一件事。
  const text = await fetchOfficialRegistryText({
    token: config.images.registryGithubToken,
    attempts: config.images.registryFetchAttempts,
  });
  return parseRegistry(JSON.parse(text) as unknown);
}

/**
 * #763：缓存命中与失败分支必须共用同一「是否可服务 last-known-good」判断，
 * 否则连续失败达到降级阈值后，缓存有效期内的普通读取会把已降级的清单放行回来。
 */
function servableRemoteRegistry(
  cache: RemoteRegistryCache | null,
): cache is RemoteRegistryCache & { registry: RuntimeImageRegistry } {
  if (!cache?.registry) return false;
  return cache.consecutive_failures < RUNTIME_IMAGE_REGISTRY_STALE_FAILURE_LIMIT;
}

async function loadRemoteRuntimeImageRegistry(force = false): Promise<RuntimeImageRegistry | null> {
  const now = Date.now();
  if (!force && remoteRegistryCache && now - remoteRegistryCache.checked_at < RUNTIME_IMAGE_REGISTRY_CACHE_MS) {
    // 已降级时缓存命中直接按 bundled 处理，且不额外抓取，避免与强制刷新的结论矛盾。
    return servableRemoteRegistry(remoteRegistryCache) ? remoteRegistryCache.registry : null;
  }
  try {
    const registry = await fetchOfficialRuntimeRegistry();
    remoteRegistryCache = {
      registry,
      checked_at: now,
      error: null,
      consecutive_failures: 0,
      last_success_at: now,
    };
    return registry;
  } catch (error) {
    const safeError = registryFetchError(error);
    const previous = remoteRegistryCache?.registry ?? null;
    const consecutiveFailures = (remoteRegistryCache?.consecutive_failures ?? 0) + 1;
    remoteRegistryCache = {
      registry: previous,
      checked_at: now,
      error: safeError,
      consecutive_failures: consecutiveFailures,
      last_success_at: remoteRegistryCache?.last_success_at ?? null,
    };
    // 单次瞬时失败不得把已知良好的清单降级：保留上次成功结果，只累计失败次数。
    const serveStale = servableRemoteRegistry(remoteRegistryCache) && previous !== null;
    console.warn(
      `[runtime-images] official registry unavailable (${consecutiveFailures}/${RUNTIME_IMAGE_REGISTRY_STALE_FAILURE_LIMIT}); `
        + `${serveStale ? "serving last known good catalog" : "using bundled fallback"} (${safeError})`,
    );
    return serveStale ? previous : null;
  }
}

export async function loadRuntimeImageRegistry(options: { refreshRemote?: boolean } = {}): Promise<RuntimeImageRegistry> {
  const refreshRemote = options.refreshRemote === true;
  const remote = await loadRemoteRuntimeImageRegistry(refreshRemote);
  const checkedAt = new Date(remoteRegistryCache?.checked_at ?? Date.now()).toISOString();
  const bundled = await loadBundledRuntimeImageRegistry();
  if (remote) {
    const remoteByKey = new Map(remote.images.map((image) => [image.image_key, image]));
    const bundledKeys = new Set(bundled.images.map((image) => image.image_key));
    // Release assets contain only products that have a published version. Keep
    // the bundled product skeleton so not-yet-published products remain visible
    // and build/adoptable, while every remote version stays authoritative.
    const images = enrichRegistryVersionsWithBundledTools(
      [
        ...bundled.images.map((image) => remoteByKey.get(image.image_key) ?? image),
        ...remote.images.filter((image) => !bundledKeys.has(image.image_key)),
      ],
      bundled.images,
    );
    const merged = {
      ...remote,
      min_runtime_image: resolveMinRuntimeImage(remote, bundled) ?? undefined,
      platform_version: remote.platform_version ?? bundled.platform_version,
      images,
      source: remote.source === "upload" ? "upload" as const : "remote" as const,
      fallback: false,
      // 服务上次成功清单时带上诊断与 stale 标记；平台更新检查据此不降级。
      error: remoteRegistryCache?.error ?? null,
      stale: remoteRegistryCache?.error ? true : undefined,
      consecutive_failures: remoteRegistryCache?.error ? remoteRegistryCache.consecutive_failures : undefined,
      last_success_at: remoteRegistryCache?.last_success_at
        ? new Date(remoteRegistryCache.last_success_at).toISOString()
        : undefined,
      checked_at: checkedAt,
    };
    rememberAppliedMinRuntimeImage(merged.min_runtime_image ?? null);
    return currentRuntimeImageRegistry(merged);
  }
  rememberAppliedMinRuntimeImage(bundled.min_runtime_image ?? null);
  return currentRuntimeImageRegistry({
    ...bundled,
    source: "bundled",
    fallback: true,
    error: remoteRegistryCache?.error ?? "remote registry unavailable",
    stale: undefined,
    consecutive_failures: remoteRegistryCache?.consecutive_failures,
    last_success_at: remoteRegistryCache?.last_success_at
      ? new Date(remoteRegistryCache.last_success_at).toISOString()
      : undefined,
    checked_at: checkedAt,
  });
}

function envOfficialOverrides(): Array<{ image_key: string; image_ref: string }> {
  return [
    ["deepsonar-base", config.images.officialBaseRef],
    ["deepsonar-audit", config.images.officialAuditRef],
    ["deepsonar-kali-minimal", config.images.officialKaliMinimalRef],
  ].filter((item): item is [string, string] => Boolean(item[1]) && Boolean(immutableDigest(item[1])))
    .map(([image_key, image_ref]) => ({ image_key, image_ref }));
}

export async function runtimeImageRegistryWithOverrides(): Promise<RuntimeImageRegistry> {
  const registry = await loadRuntimeImageRegistry();
  const images = currentRuntimeImageRegistry(registry).images.map((image) => ({ ...image, versions: [...image.versions] }));
  for (const override of envOfficialOverrides()) {
    const image = images.find((item) => item.image_key === override.image_key);
    if (!image || image.versions.length > 0) continue;
    // Env refs alone cannot invent offline manuals; after #588 / fail-closed manuals,
    // leave the product empty rather than publish an unresolvable version.
    console.warn(`[runtime-images] skip env override for ${override.image_key}: no offline manual metadata`);
  }
  const trustedVersions = await sql`
    SELECT ri.image_key, ri.name, ri.description, ri.publisher, ri.source_url, ri.project_opt_in,
           v.version, v.image_ref, v.resolved_ref, v.digest, v.tools_manifest_sha256, v.tools_json, v.platforms_json, v.size_bytes, v.scan_summary_json,
           COALESCE((
             SELECT jsonb_object_agg(r.channel, jsonb_build_object(
               'image_ref', r.image_ref,
               'resolved_ref', r.resolved_ref,
               'digest', r.digest,
               'evidence', r.evidence_json
             ))
             FROM runtime_image_version_refs r
             WHERE r.version_id = v.id
           ), '{}'::jsonb) AS refs_json
    FROM runtime_images ri
    JOIN runtime_image_versions v ON v.runtime_image_id = ri.id
    WHERE ri.official = true AND v.trust_status = 'trusted'`;
  for (const row of trustedVersions) {
    if (isRetiredRuntimeImageKey(row.image_key)) continue;
    const rowImageRef = typeof row.image_ref === "string" ? row.image_ref : null;
    const rowResolvedRef = typeof row.resolved_ref === "string" ? row.resolved_ref : null;
    const legacyRefCandidates = [rowImageRef, rowResolvedRef]
      .filter((value): value is string => typeof value === "string" && Boolean(immutableDigest(value)));
    const legacyImageRef = legacyRefCandidates[0] ?? null;
    const mappedLegacyRef = legacyRefCandidates.find((value) => legacyChannelForRef(value) !== null) ?? null;
    const digest = (row.digest as string | null)
      ?? legacyRefCandidates.map((value) => immutableDigest(value)).find((value): value is string => Boolean(value))
      ?? null;
    if (!digest) continue;
    const refs: Partial<Record<RuntimeImageRegistryChannel, string>> = {};
    const evidence: Partial<Record<RuntimeImageRegistryChannel, RuntimeImageRegistryChannelEvidence>> = {};
    const refsJson = row.refs_json && typeof row.refs_json === "object" ? row.refs_json as Record<string, unknown> : {};
    for (const channel of RUNTIME_IMAGE_REGISTRY_CHANNELS) {
      const raw = refsJson[channel];
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry.image_ref !== "string") continue;
      refs[channel] = entry.image_ref;
      if (entry.evidence && typeof entry.evidence === "object") {
        evidence[channel] = entry.evidence as never;
      }
    }
    if (Object.keys(refs).length === 0 && mappedLegacyRef) {
      // Compatibility rows written before v18 are projected only when their
      // immutable host is a server-owned channel.  Local/third-party rows are
      // intentionally left without official refs and remain resolver-owned by
      // their legacy source_kind path.
      const legacyChannel = legacyChannelForRef(mappedLegacyRef);
      if (legacyChannel) refs[legacyChannel] = mappedLegacyRef;
    }
    let image = images.find((item) => item.image_key === row.image_key);
    if (!image) {
      image = {
        image_key: row.image_key as string,
        name: row.name as string,
        description: row.description as string,
        publisher: row.publisher as string,
        source_kind: "official",
        ...(row.source_url ? { source_url: row.source_url as string } : {}),
        project_opt_in: row.project_opt_in === true,
        versions: [],
      };
      images.push(image);
    }
    const sizeBytes = typeof row.size_bytes === "number"
      ? row.size_bytes
      : typeof row.size_bytes === "string" && /^\d+$/.test(row.size_bytes)
        ? Number(row.size_bytes)
        : null;
    const manual = runtimeManualFromScanSummary(row.scan_summary_json);
    if (!manual) {
      // Trusted DB rows without manuals cannot enter the registry view; Job resolve already fail-closes.
      continue;
    }
    const rowTools = normalizeRuntimeImageTools(row.tools_json);
    const existingVersion = image.versions.find((version) => (version.digest ?? immutableDigest(version.image_ref ?? "")) === digest);
    if (!existingVersion) {
      image.versions.push({
        version: row.version as string,
        ...(legacyImageRef ? { image_ref: legacyImageRef } : {}),
        digest,
        ...(Object.keys(refs).length > 0 ? { registry_refs: refs } : {}),
        ...(Object.keys(evidence).length > 0 ? { registry_evidence: evidence as never } : {}),
        ...(typeof row.tools_manifest_sha256 === "string" ? { tools_manifest_sha256: row.tools_manifest_sha256 } : {}),
        ...(rowTools.length > 0 ? { tools: rowTools } : {}),
        manual,
        ...(Array.isArray(row.platforms_json) ? { platforms: row.platforms_json as string[] } : {}),
        ...(sizeBytes !== null && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? { size_bytes: sizeBytes } : {}),
      });
    } else {
      if (legacyImageRef && !existingVersion.image_ref) existingVersion.image_ref = legacyImageRef;
      if (Object.keys(refs).length > 0) existingVersion.registry_refs = { ...(existingVersion.registry_refs ?? {}), ...refs };
      if (Object.keys(evidence).length > 0) existingVersion.registry_evidence = { ...(existingVersion.registry_evidence ?? {}), ...evidence } as never;
      if (!existingVersion.tools_manifest_sha256 && typeof row.tools_manifest_sha256 === "string") {
        existingVersion.tools_manifest_sha256 = row.tools_manifest_sha256;
      }
      if ((!existingVersion.tools || existingVersion.tools.length === 0) && rowTools.length > 0) {
        existingVersion.tools = rowTools;
      }
      existingVersion.manual = manual;
      if ((!existingVersion.platforms || existingVersion.platforms.length === 0) && Array.isArray(row.platforms_json)) {
        existingVersion.platforms = row.platforms_json as string[];
      }
      if (existingVersion.size_bytes === undefined && sizeBytes !== null && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0) {
        existingVersion.size_bytes = sizeBytes;
      }
    }
  }
  // #763：只替换 images，其余顶层字段（stale / consecutive_failures / last_success_at /
  // platform / platform_version / min_runtime_image）原样保留，否则诊断状态与平台元数据会被静默丢弃。
  return { ...currentRuntimeImageRegistry(registry), images };
}

/** 导出仅为覆盖 override 投影的字段保留语义（#763）。 */
export function registryWithEnvOverrides(registry: RuntimeImageRegistry): RuntimeImageRegistry {
  const images = currentRuntimeImageRegistry(registry).images.map((image) => ({ ...image, versions: [...image.versions] }));
  for (const override of envOfficialOverrides()) {
    const image = images.find((item) => item.image_key === override.image_key);
    if (!image || image.versions.length > 0) continue;
    console.warn(`[runtime-images] skip env override for ${override.image_key}: no offline manual metadata`);
  }
  // #763：只替换 images，其余顶层字段（stale / consecutive_failures / last_success_at /
  // platform / platform_version / min_runtime_image）原样保留，否则诊断状态与平台元数据会被静默丢弃。
  return { ...currentRuntimeImageRegistry(registry), images };
}

/**
 * After an authoritative official catalog apply, roll project pins that are no
 * longer executable trusted on the current channel/host to the new latest.
 * Third-party pins, hold policy, follow-latest (null), and still-executable
 * explicit pins are left untouched. Frozen Job snapshots are never rewritten.
 */
export async function rollStaleOfficialProjectPins(
  _db: typeof sql = sql,
  _options: { imageIds?: string[] } = {},
): Promise<OfficialProjectPinRoll[]> {
  // #691: project-level version pins removed; platform channel latest is the only authority.
  return [];
}


async function maybeWarnToolsManifestSha256Overwrite(input: {
  runtimeImageId: string;
  imageKey: string;
  digest: string;
  nextSha: string | null;
  insertOnly: boolean;
}): Promise<void> {
  const [existing] = await sql`
    SELECT tools_manifest_sha256 FROM runtime_image_versions
    WHERE runtime_image_id = ${input.runtimeImageId} AND digest = ${input.digest}
    LIMIT 1`;
  const previous = existing?.tools_manifest_sha256 ? String(existing.tools_manifest_sha256) : null;
  if (toolsManifestSha256SyncChange(previous, input.nextSha) !== "overwrite" || !previous || !input.nextSha) {
    return;
  }
  warnToolsManifestSha256Overwrite({
    image_key: input.imageKey,
    digest: input.digest,
    old: previous,
    new: input.nextSha,
    insert_only: input.insertOnly,
  });
}

/**
 * 将一份已解析的官方清单写入 DB（bootstrap / 远程同步 / 运维手动上传共用）。
 * env 覆盖仅在「清单里该产品 versions 为空」时补位，不会覆盖已有 digest。
 */
export async function applyOfficialRuntimeCatalog(
  loadedRegistry: RuntimeImageRegistry,
  options: { applyEnvOverrides?: boolean } = {},
): Promise<RuntimeImageCatalogSyncResult> {
  rememberAppliedMinRuntimeImage(resolveMinRuntimeImage(loadedRegistry));
  const writeMode = officialCatalogWriteMode(loadedRegistry);
  const insertOnly = writeMode === "insert-only";
  const reconcilePromotions = shouldReconcileRuntimeImagePromotions(loadedRegistry);
  const applyEnv = options.applyEnvOverrides !== false;
  if (insertOnly) {
    console.warn("[runtime-images] official registry fallback; insert-only sync (no rename/revoke of existing versions)");
  }
  const envOverrides = applyEnv ? envOfficialOverrides() : [];
  const envOnlyKeys = new Set(envOverrides.flatMap((override) => {
    const sourceImage = loadedRegistry.images.find((item) => item.image_key === override.image_key);
    return sourceImage && sourceImage.versions.length === 0 ? [override.image_key] : [];
  }));
  const registry = currentRuntimeImageRegistry(applyEnv ? registryWithEnvOverrides(loadedRegistry) : loadedRegistry);
  const selectedRefs = new Map<RuntimeImageRegistryVersion, string>();
  // 先完成纯函数预检，避免清单只同步了前半部分后才因 registry 不匹配失败。
  for (const item of registry.images) {
    for (const version of item.versions) {
      if (!version.image_ref) continue;
      selectedRefs.set(version, selectRuntimeImageRef(item.image_key, version));
    }
  }
  const appliedImageIds: string[] = [];
  for (const item of registry.images) {
    const [image] = await sql`
      INSERT INTO runtime_images ${sql({
        image_key: item.image_key, name: item.name, description: item.description, publisher: item.publisher,
        source_url: item.source_url ?? null, source_kind: "official", official: true, project_opt_in: item.project_opt_in,
      } as never)}
      ON CONFLICT (image_key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
        publisher = EXCLUDED.publisher, source_url = EXCLUDED.source_url, official = true,
        project_opt_in = EXCLUDED.project_opt_in, updated_at = now()
      WHERE runtime_images.official = true
      RETURNING id`;
    if (!image) throw new Error(`官方镜像 key 已被非官方产品占用: ${item.image_key}`);
    appliedImageIds.push(String(image.id));
    const appliedDigests = new Set<string>();
    for (const version of item.versions) {
      const legacyChannel = version.image_ref ? legacyChannelForRef(version.image_ref) : null;
      const refs = version.registry_refs
        ?? (version.image_ref && legacyChannel ? { [legacyChannel]: version.image_ref } : {});
      const channels = RUNTIME_IMAGE_REGISTRY_CHANNELS.filter((channel) => typeof refs[channel] === "string") as RuntimeImageRegistryChannel[];
      const firstRef = channels.length > 0 ? refs[channels[0]!]! : null;
      const digest = version.digest ?? (firstRef ? immutableDigest(firstRef) : null);
      if (!digest) continue;
      // Public v2 catalogs require inspected GitHub evidence and therefore a
      // legacy image_ref projection. Keep this defensive guard for callers
      // that construct an already-parsed channel-only object: demote stale
      // legacy promotion state below, but never create an unusable version
      // row that cannot be selected by legacy consumers.
      if (!version.image_ref) continue;
      const selectedRef = selectedRefs.get(version);
      if (!selectedRef) continue;
      const envOnly = envOnlyKeys.has(item.image_key);
      const source = envOnly ? "env-configured" : "static-registry";
      const versionTools = normalizeRuntimeImageTools(version.tools);
      const values = {
        runtime_image_id: image.id, version: version.version, image_ref: selectedRef,
        resolved_ref: selectedRef, digest, contract_version: RUNTIME_IMAGE_CONTRACT,
        platforms_json: (version.platforms ?? []) as never, tools_json: versionTools as never,
        tools_manifest_sha256: version.tools_manifest_sha256 ?? null,
        size_bytes: version.size_bytes ?? null, scan_summary_json: { source, contract: "declared", ...(version.manual ? { manual: version.manual } : {}) } as never,
        trust_status: "trusted", approved_by: "bootstrap", scanned_at: new Date(), approved_at: new Date(),
        promoted_at: reconcilePromotions || envOnly ? new Date() : null,
      } as never;
      if (envOnly || !reconcilePromotions) {
        // Bundled fallback may fill an empty catalog, but must not rename,
        // overwrite image_ref, or touch trust of versions already in the DB.
        if (insertOnly) {
          const [existing] = await sql`
            SELECT id FROM runtime_image_versions
            WHERE runtime_image_id = ${image.id}
              AND (digest = ${digest} OR version = ${version.version})
            LIMIT 1`;
          if (existing?.id) continue;
        }
        await maybeWarnToolsManifestSha256Overwrite({
          runtimeImageId: String(image.id),
          imageKey: item.image_key,
          digest,
          nextSha: version.tools_manifest_sha256 ?? null,
          insertOnly,
        });
        const [saved] = await sql`
          INSERT INTO runtime_image_versions ${sql(values)}
          ON CONFLICT (runtime_image_id, digest) WHERE digest IS NOT NULL DO UPDATE SET
            image_ref = CASE WHEN ${insertOnly} THEN runtime_image_versions.image_ref ELSE EXCLUDED.image_ref END,
            resolved_ref = CASE WHEN ${insertOnly} THEN runtime_image_versions.resolved_ref ELSE EXCLUDED.resolved_ref END,
            version = CASE WHEN ${insertOnly} THEN runtime_image_versions.version ELSE EXCLUDED.version END,
            platforms_json = CASE WHEN jsonb_array_length(EXCLUDED.platforms_json) > 0
              THEN EXCLUDED.platforms_json ELSE runtime_image_versions.platforms_json END,
            tools_json = CASE WHEN jsonb_array_length(EXCLUDED.tools_json) > 0
              THEN EXCLUDED.tools_json ELSE runtime_image_versions.tools_json END,
            tools_manifest_sha256 = COALESCE(EXCLUDED.tools_manifest_sha256, runtime_image_versions.tools_manifest_sha256),
            size_bytes = COALESCE(EXCLUDED.size_bytes, runtime_image_versions.size_bytes),
            scan_summary_json = CASE WHEN EXCLUDED.scan_summary_json ? 'manual' THEN COALESCE(runtime_image_versions.scan_summary_json, '{}'::jsonb) || jsonb_build_object('manual', EXCLUDED.scan_summary_json->'manual') ELSE runtime_image_versions.scan_summary_json END,
            updated_at = now()
          RETURNING id`;
        if (!saved?.id) continue;
        await sql`DELETE FROM runtime_image_version_refs WHERE version_id = ${saved.id} AND channel <> ALL(${channels})`;
        for (const channel of channels) {
          await sql`
            INSERT INTO runtime_image_version_refs ${sql({
              version_id: saved.id,
              channel,
              image_ref: refs[channel]!,
              resolved_ref: refs[channel]!,
              digest,
              evidence_json: (version.registry_evidence?.[channel] ?? {}) as never,
            } as never)}
            ON CONFLICT (version_id, channel) DO UPDATE SET
              image_ref = EXCLUDED.image_ref,
              resolved_ref = EXCLUDED.resolved_ref,
              digest = EXCLUDED.digest,
              evidence_json = EXCLUDED.evidence_json,
              updated_at = now()`;
        }
      } else {
        // A digest present in the trusted official catalog is authoritative for
        // that exact digest. A revoked row is only re-scanned when the trusted
        // catalog moves its admission pull reference to another registry; a
        // same-ref sync must preserve genuine security revocations.
        await maybeWarnToolsManifestSha256Overwrite({
          runtimeImageId: String(image.id),
          imageKey: item.image_key,
          digest,
          nextSha: version.tools_manifest_sha256 ?? null,
          insertOnly,
        });
        const [saved] = await sql`
          INSERT INTO runtime_image_versions ${sql(values)}
          ON CONFLICT (runtime_image_id, digest) WHERE digest IS NOT NULL DO UPDATE SET
            image_ref = EXCLUDED.image_ref, resolved_ref = EXCLUDED.resolved_ref,
            version = EXCLUDED.version,
            platforms_json = CASE WHEN jsonb_array_length(EXCLUDED.platforms_json) > 0
              THEN EXCLUDED.platforms_json ELSE runtime_image_versions.platforms_json END,
            tools_json = CASE WHEN jsonb_array_length(EXCLUDED.tools_json) > 0
              THEN EXCLUDED.tools_json ELSE runtime_image_versions.tools_json END,
            tools_manifest_sha256 = COALESCE(EXCLUDED.tools_manifest_sha256, runtime_image_versions.tools_manifest_sha256),
            size_bytes = COALESCE(EXCLUDED.size_bytes, runtime_image_versions.size_bytes),
            scan_summary_json = CASE WHEN EXCLUDED.scan_summary_json ? 'manual' THEN COALESCE(runtime_image_versions.scan_summary_json, '{}'::jsonb) || jsonb_build_object('manual', EXCLUDED.scan_summary_json->'manual') ELSE runtime_image_versions.scan_summary_json END,
            trust_status = CASE
              WHEN runtime_image_versions.trust_status = 'revoked'
                AND runtime_image_versions.image_ref IS DISTINCT FROM EXCLUDED.image_ref THEN 'quarantined'
              WHEN runtime_image_versions.trust_status IN ('quarantined', 'scanning')
                AND runtime_image_versions.status_reason = 'official registry reference changed; admission rescan required'
                THEN runtime_image_versions.trust_status
              WHEN runtime_image_versions.trust_status IN ('disabled', 'quarantined', 'scanning', 'rejected')
                THEN 'trusted'
              ELSE runtime_image_versions.trust_status
            END,
            status_reason = CASE
              WHEN runtime_image_versions.trust_status = 'revoked'
                AND runtime_image_versions.image_ref IS DISTINCT FROM EXCLUDED.image_ref
                THEN 'official registry reference changed; admission rescan required'
              ELSE runtime_image_versions.status_reason
            END,
            revoked_at = CASE
              WHEN runtime_image_versions.trust_status = 'revoked'
                AND runtime_image_versions.image_ref IS DISTINCT FROM EXCLUDED.image_ref THEN NULL
              ELSE runtime_image_versions.revoked_at
            END,
            approved_by = CASE
              WHEN runtime_image_versions.status_reason = 'official registry reference changed; admission rescan required'
                THEN runtime_image_versions.approved_by
              WHEN runtime_image_versions.trust_status IN ('disabled', 'quarantined', 'scanning', 'rejected')
                THEN EXCLUDED.approved_by
              ELSE runtime_image_versions.approved_by
            END,
            approved_at = CASE
              WHEN runtime_image_versions.status_reason = 'official registry reference changed; admission rescan required'
                THEN runtime_image_versions.approved_at
              WHEN runtime_image_versions.trust_status IN ('disabled', 'quarantined', 'scanning', 'rejected')
                THEN EXCLUDED.approved_at
              ELSE runtime_image_versions.approved_at
            END,
            updated_at = now()
          RETURNING id`;
        if (!saved?.id) continue;
        await sql`DELETE FROM runtime_image_version_refs WHERE version_id = ${saved.id} AND channel <> ALL(${channels})`;
        for (const channel of channels) {
          await sql`
            INSERT INTO runtime_image_version_refs ${sql({
              version_id: saved.id,
              channel,
              image_ref: refs[channel]!,
              resolved_ref: refs[channel]!,
              digest,
              evidence_json: (version.registry_evidence?.[channel] ?? {}) as never,
            } as never)}
            ON CONFLICT (version_id, channel) DO UPDATE SET
              image_ref = EXCLUDED.image_ref,
              resolved_ref = EXCLUDED.resolved_ref,
              digest = EXCLUDED.digest,
              evidence_json = EXCLUDED.evidence_json,
              updated_at = now()`;
        }
        await sql`
          INSERT INTO runtime_image_scans (runtime_image_version_id, result_json)
          SELECT ${saved.id}, ${sql.json({ restore_official_trust: true, reason: "registry_reference_changed" } as never)}
          FROM runtime_image_versions v
          WHERE v.id = ${saved.id}
            AND v.trust_status = 'quarantined'
            AND v.status_reason = 'official registry reference changed; admission rescan required'
            AND NOT EXISTS (
              SELECT 1 FROM runtime_image_scans s
              WHERE s.runtime_image_version_id = v.id AND s.status IN ('queued', 'claimed', 'running')
            )`;
      }
      appliedDigests.add(digest);
    }
    const digests = [...appliedDigests];
    const invalidatedRefs = new Set<string>();
    const collectDemoted = (rows: Array<{ resolved_ref?: unknown; digest?: unknown }>) => {
      for (const row of rows) {
        if (typeof row.resolved_ref === "string" && row.resolved_ref.trim()) invalidatedRefs.add(row.resolved_ref.trim());
        else if (typeof row.digest === "string" && row.digest.trim()) invalidatedRefs.add(row.digest.trim());
      }
    };
    // 同一发布可有多平台版本：凡本次清单中的 digest 均标记 promoted（解析 Job 时再按宿主 arch 优选）
    if ((reconcilePromotions || envOnlyKeys.has(item.image_key)) && digests.length > 0) {
      const demoted = await sql<Array<{ resolved_ref: string | null; digest: string | null; promoted_at: Date | string | null }>>`
        UPDATE runtime_image_versions
        SET promoted_at = CASE WHEN digest = ANY(${digests}) THEN COALESCE(promoted_at, now()) ELSE NULL END,
            updated_at = now()
        WHERE runtime_image_id = ${image.id} AND trust_status = 'trusted'
        RETURNING resolved_ref, digest, promoted_at`;
      collectDemoted(demoted.filter((row) => !row.promoted_at));
    }
    // A trusted remote catalog with no refs for this product must fail closed;
    // selected-channel resolution below will never fall back to another host.
    if (reconcilePromotions && digests.length === 0 && !envOnlyKeys.has(item.image_key)) {
      const demoted = await sql<Array<{ resolved_ref: string | null; digest: string | null }>>`
        UPDATE runtime_image_versions
        SET promoted_at = NULL, updated_at = now()
        WHERE runtime_image_id = ${image.id} AND promoted_at IS NOT NULL
        RETURNING resolved_ref, digest`;
      collectDemoted(demoted);
    }
    // A disabled version (including an env override) remains a diagnostic
    // candidate only; clear any stale promotion marker so it cannot look like
    // the market's latest item.
    const disabledDemoted = await sql<Array<{ resolved_ref: string | null; digest: string | null }>>`
      UPDATE runtime_image_versions SET promoted_at = NULL, updated_at = now()
      WHERE runtime_image_id = ${image.id} AND trust_status = 'disabled'
      RETURNING resolved_ref, digest`;
    collectDemoted(disabledDemoted);
    for (const ref of invalidatedRefs) {
      await invalidateWarmPoolImageRef(ref).catch((error) => {
        console.warn(`[runtime-images] 失效预热池旧镜像失败 ref=${ref}:`, error instanceof Error ? error.message : error);
      });
    }
  }
  await writeOfficialDefaultImageTrustWarnings(sql).catch((error) => {
    console.warn("[runtime-images] official trust warning query failed:", error instanceof Error ? error.message : error);
  });
  const [trust] = await sql`
    SELECT count(*)::int AS n
    FROM runtime_image_versions v
    JOIN runtime_images ri ON ri.id = v.runtime_image_id
    WHERE ri.official = true AND v.trust_status = 'trusted'`;
  if (Number(trust?.n ?? 0) === 0) {
    console.error("[runtime-images] official trust empty after catalog sync; dispatcher warmup will fail closed");
    await sql`
      INSERT INTO audit_logs ${sql({
        actor_type: "system",
        actor_id: "scheduler",
        action: "runtime_image.official_trust_empty",
        project_id: null,
        resource_type: "runtime_image_catalog",
        resource_id: null,
        request_id: null,
        ip: null,
        user_agent: null,
        before_json: null,
        after_json: sql.json({ fallback: insertOnly, source: registry.source ?? null } as never),
        result: "error",
        error_code: "OFFICIAL_TRUST_EMPTY",
      })}`.catch((error) => {
      console.error("[audit] 系统写入失败 runtime_image.official_trust_empty:", error instanceof Error ? error.message : error);
    });
  }
  const pin_rolls = insertOnly
    ? []
    : await rollStaleOfficialProjectPins(sql, { imageIds: appliedImageIds });
  return {
    registry,
    product_count: registry.images.length,
    version_count: registry.images.reduce((total, image) => total + image.versions.length, 0),
    synced_at: new Date().toISOString(),
    pin_rolls,
  };
}

/** 从 GitHub Release / bundled 拉取官方清单并写入 DB。 */
export async function syncOfficialRuntimeCatalog(): Promise<RuntimeImageCatalogSyncResult> {
  const loadedRegistry = await loadRuntimeImageRegistry({ refreshRemote: true });
  const result = await applyOfficialRuntimeCatalog(loadedRegistry, { applyEnvOverrides: true });
  // #740：版本发现复用同一清单同步路径；失败只记日志，不影响官方目录同步与领取。
  await recordPlatformUpdateCheckFromRegistry(result.registry);
  return result;
}

/**
 * 运维手动上传 runtime-image-registry.json：校验 schema 后直接入库。
 * 不走 env 覆盖，避免上传清单与部署 env 互相踩踏。
 */
export async function applyUploadedRuntimeCatalog(
  raw: unknown,
  policy: RuntimeImageRegistryPolicy = SERVER_OWNED_RUNTIME_IMAGE_REGISTRY_POLICY,
): Promise<RuntimeImageCatalogSyncResult> {
  const registry = parseRegistry(raw, policy);
  // 标记来源，便于前端 CATALOG PROVENANCE 展示
  const tagged: RuntimeImageRegistry = {
    ...registry,
    source: "upload",
    fallback: false,
    error: null,
    checked_at: new Date().toISOString(),
  };
  remoteRegistryCache = {
    registry: tagged,
    checked_at: Date.now(),
    error: null,
    consecutive_failures: 0,
    last_success_at: Date.now(),
  };
  const result = await applyOfficialRuntimeCatalog(tagged, { applyEnvOverrides: false });
  await recordPlatformUpdateCheckFromRegistry(result.registry);
  return result;
}

export function startRuntimeImageRegistrySync(): () => void {
  let running = false;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const syncIntervalMs = config.images.registrySyncSec * 1000;
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(run, delayMs);
    timer.unref();
  };
  const run = () => {
    if (running || stopped) return;
    running = true;
    void syncOfficialRuntimeCatalog()
      .then((result) => {
        console.log(`[runtime-images] 官方清单已自动同步：${result.version_count} 个当前版本`);
        schedule(runtimeImageRegistryNextSyncDelayMs(syncIntervalMs, result.registry.fallback === true));
      })
      .catch((error) => {
        console.warn(`[runtime-images] 官方清单自动同步失败: ${error instanceof Error ? error.message : String(error)}`);
        schedule(runtimeImageRegistryNextSyncDelayMs(syncIntervalMs, true));
      })
      .finally(() => { running = false; });
  };
  schedule(runtimeImageRegistryNextSyncDelayMs(syncIntervalMs, true));
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export function runtimeImagePullStatus(): RuntimeImagePullTask | null {
  return runtimeImagePullTask;
}

/** Test-only: drop the process-wide pull pointer. In-flight IIFEs keep mutating their own task object. */
export function resetRuntimeImagePullTask(): void {
  runtimeImagePullTask = null;
  resetRuntimeImagePullTaskStore();
}

export async function reconcileRuntimeImagePullTasksOnBoot(): Promise<void> {
  const interrupted = await interruptInFlightRuntimeImagePullTasks({
    interruptedAt: new Date().toISOString(),
    reason: "scheduler_restarted",
  });
  runtimeImagePullTask = interrupted ?? await loadLatestRuntimeImagePullTask();
  if (runtimeImagePullTask?.status === "interrupted") {
    console.warn(`[runtime-images] in-flight pull task ${runtimeImagePullTask.task_id} marked interrupted after Scheduler restart`);
  }
}

function liveRuntimeImagePreparationItems(task: Pick<RuntimeImagePullTask, "items">): RuntimeImagePullItem[] {
  return task.items.filter((item) => item.status !== "failed");
}

export function runtimeImagePreparationCovers(
  task: Pick<RuntimeImagePullTask, "items">,
  refs: readonly { image_ref: string }[],
): boolean {
  const live = liveRuntimeImagePreparationItems(task);
  const activeRefs = new Set(live.map((item) => item.image_ref));
  if (refs.every((item) => activeRefs.has(item.image_ref))) return true;
  const activeDigests = new Set(
    live.map((item) => immutableDigest(item.image_ref)).filter((value): value is string => Boolean(value)),
  );
  if (activeDigests.size === 0) return false;
  return refs.every((item) => {
    const digest = immutableDigest(item.image_ref);
    return digest !== null && activeDigests.has(digest);
  });
}

export function registryChannelPreparationBusyResult(
  currentChannel: RuntimeImageRegistryChannel,
  proposedChannel: RuntimeImageRegistryChannel,
  task: RuntimeImagePullTask,
): {
  status: "preparing";
  saved: false;
  selected_channel: RuntimeImageRegistryChannel;
  proposed_channel: RuntimeImageRegistryChannel;
  task: RuntimeImagePullTask;
} {
  return {
    status: "preparing",
    saved: false,
    selected_channel: currentChannel,
    proposed_channel: proposedChannel,
    task,
  };
}

export async function runRuntimeImagePreparationTask(
  task: RuntimeImagePullTask,
  prepare: (imageRef: string) => Promise<RuntimeImagePreparationResult>,
): Promise<void> {
  try {
    task.status = "running";
    task.started_at = new Date().toISOString();
    await persistRuntimeImagePullTask(task);
    for (;;) {
      const item = task.items.find((row) => row.status === "queued");
      if (!item) {
        task.status = task.items.some((row) => row.status === "failed") ? "failed" : "succeeded";
        task.finished_at = new Date().toISOString();
        if (task.items.some((row) => row.status === "queued")) {
          task.status = "running";
          task.finished_at = null;
          continue;
        }
        break;
      }
      item.status = "running";
      item.started_at = new Date().toISOString();
      await persistRuntimeImagePullTask(task);
      try {
        assertCurrentRuntimeImageKey(item.image_key);
        item.target_digest = item.target_digest ?? immutableDigest(item.image_ref);
        const result = await prepare(item.image_ref);
        item.status = "succeeded";
        item.failure_class = null;
        item.error = null;
        item.error_code = null;
        item.attempts = result.attempts;
        item.retry_count = result.retry_count;
        item.timeout_budget_sec = result.timeout_budget_sec;
      } catch (error) {
        item.status = "failed";
        item.error = sanitizeRuntimeImageError(error) || "runtime image preparation failed";
        const meta = error as { failure_class?: string; attempts?: number; retry_count?: number; timeout_budget_sec?: number };
        item.failure_class = typeof meta.failure_class === "string"
          ? meta.failure_class
          : classifyRuntimeImagePullFailure(error);
        item.error_code = error instanceof RuntimeImageRetiredError ? error.code : item.failure_class === "digest_missing"
          ? "digest_missing"
          : item.failure_class === "auth"
            ? "auth_failed"
            : item.failure_class === "disk_full"
              ? "disk_full"
              : item.failure_class === "timeout"
                ? "pull_timeout"
                : "pull_failed";
        if (typeof meta.attempts === "number") item.attempts = meta.attempts;
        if (typeof meta.retry_count === "number") item.retry_count = meta.retry_count;
        if (typeof meta.timeout_budget_sec === "number") item.timeout_budget_sec = meta.timeout_budget_sec;
      }
      item.finished_at = new Date().toISOString();
      try {
        recountRuntimeImagePullTaskCounts(task);
      } catch {
        // Keep pull progress durable even if item enumeration is unhealthy.
      }
      await persistRuntimeImagePullTask(task);
    }
  } catch (error) {
    try {
      for (const item of task.items) {
        if (item.status === "queued" || item.status === "running") {
          item.status = "failed";
          item.error = item.error ?? (sanitizeRuntimeImageError(error) || "runtime image preparation failed");
          item.error_code = item.error_code ?? "pull_failed";
        }
      }
    } catch {
      // Leave the top-level finally to clear queued/running even if item bookkeeping fails.
    }
  } finally {
    if (task.status === "queued" || task.status === "running") {
      task.status = "failed";
      task.finished_at = new Date().toISOString();
    }
    try {
      recountRuntimeImagePullTaskCounts(task);
    } catch {
      // Item bookkeeping may be intentionally broken in tests / crash paths.
    }
    await persistRuntimeImagePullTask(task);
  }
}

function uniqueRuntimeImagePreparationRefs(
  refs: readonly { image_key: string; image_ref: string }[],
): Array<{ image_key: string; image_ref: string }> {
  const seen = new Set<string>();
  const unique: Array<{ image_key: string; image_ref: string }> = [];
  for (const item of refs) {
    assertCurrentRuntimeImageKey(item.image_key);
    const digest = immutableDigest(item.image_ref);
    const key = digest ?? item.image_ref;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ image_key: item.image_key, image_ref: item.image_ref });
  }
  return unique;
}

export function enqueueRuntimeImagePreparation(
  task: RuntimeImagePullTask,
  refs: readonly { image_key: string; image_ref: string }[],
): RuntimeImagePullTask {
  for (const item of uniqueRuntimeImagePreparationRefs(refs)) {
    if (runtimeImagePreparationCovers(task, [item])) continue;
    task.items.push({
      image_key: item.image_key,
      image_ref: item.image_ref,
      target_digest: immutableDigest(item.image_ref),
      status: "queued",
      error: null,
      failure_class: null,
      attempts: 0,
      retry_count: 0,
      timeout_budget_sec: null,
      started_at: null,
      finished_at: null,
    });
  }
  task.total = task.items.length;
  recountRuntimeImagePullTaskCounts(task);
  void persistRuntimeImagePullTask(task);
  return task;
}

function startRuntimeImagePreparationTask(
  refs: readonly { image_key: string; image_ref: string }[],
  purpose: string,
  prepare: (imageRef: string) => Promise<RuntimeImagePreparationResult> = prepareRuntimeImage,
): RuntimeImagePullTask {
  const uniqueRefs = uniqueRuntimeImagePreparationRefs(refs);
  if (runtimeImagePullTask && (runtimeImagePullTask.status === "queued" || runtimeImagePullTask.status === "running")) {
    if (runtimeImagePreparationCovers(runtimeImagePullTask, uniqueRefs)) return runtimeImagePullTask;
    return enqueueRuntimeImagePreparation(runtimeImagePullTask, uniqueRefs);
  }
  const items: RuntimeImagePullItem[] = uniqueRefs.map((item) => ({
    image_key: item.image_key,
    image_ref: item.image_ref,
    target_digest: immutableDigest(item.image_ref),
    status: "queued" as const,
    error: null,
    failure_class: null,
    attempts: 0,
    retry_count: 0,
    timeout_budget_sec: null,
    started_at: null,
    finished_at: null,
  }));
  const task: RuntimeImagePullTask = {
    task_id: createHash("sha256").update(`${Date.now()}:${Math.random()}`).digest("hex").slice(0, 24),
    purpose,
    status: "queued", started_at: null, finished_at: null,
    total: items.length, completed: 0, succeeded: 0, failed: 0, items,
  };
  runtimeImagePullTask = task;
  void persistRuntimeImagePullTask(task);
  void runRuntimeImagePreparationTask(task, prepare);
  return task;
}

export async function requestRuntimeImagePreparation(
  refs: readonly { image_key: string; image_ref: string }[],
  purpose: string,
  dependencies: {
    inspect?: RuntimeImageEnsureDependencies["inspect"];
    prepare?: (imageRef: string) => Promise<RuntimeImagePreparationResult>;
  } = {},
): Promise<{ ready: true } | { ready: false; task: RuntimeImagePullTask }> {
  const missing: Array<{ image_key: string; image_ref: string }> = [];
  for (const item of refs) {
    assertCurrentRuntimeImageKey(item.image_key);
    try {
      await assertRuntimeImageAvailable(item.image_ref, dependencies.inspect);
    } catch (error) {
      if (!(error instanceof RuntimeImageNotReadyError)) throw error;
      missing.push(item);
    }
  }
  if (missing.length === 0) return { ready: true };
  return { ready: false, task: startRuntimeImagePreparationTask(missing, purpose, dependencies.prepare) };
}

export async function startRuntimeImagePull(input: StartRuntimeImagePullInput = {}): Promise<RuntimeImagePullTask> {
  for (const key of input.image_keys ?? []) assertCurrentRuntimeImageKey(key.trim());
  for (const item of input.items ?? []) assertCurrentRuntimeImageKey(item.image_key.trim());
  if (input.items && input.items.length > 0) {
    const exact: Array<{ image_key: string; image_ref: string }> = [];
    for (const item of input.items) {
      const imageKey = item.image_key.trim();
      const imageRef = item.image_ref.trim();
      if (!imageKey || !imageRef) throw new Error("定向拉取 items 需要非空的 image_key 与 image_ref");
      if (!immutableDigest(imageRef)) throw new Error(`定向拉取必须使用不可变 digest 引用：${imageKey}`);
      exact.push({ image_key: imageKey, image_ref: imageRef });
    }
    return startRuntimeImagePreparationTask(exact, "admin_targeted");
  }

  const registry = await runtimeImageRegistryWithOverrides();
  const channel = await readRuntimeRegistryChannel(sql);
  // Default pull is latest-only per product on the selected channel. Older
  // trusted digests remain resolvable for pins / frozen Job snapshots.
  let latest = selectLatestRuntimeImagePullItems(registry.images, channel);
  if (input.image_keys && input.image_keys.length > 0) {
    const wanted = new Set(input.image_keys.map((key) => key.trim()).filter(Boolean));
    if (wanted.size === 0) throw new Error("image_keys 不能为空");
    latest = latest.filter((item) => wanted.has(item.image_key));
    const missing = [...wanted].filter((key) => !latest.some((item) => item.image_key === key));
    if (missing.length > 0) {
      throw new Error(`所选 image_keys 在当前通道无可用最新版本：${missing.join(", ")}`);
    }
    return startRuntimeImagePreparationTask(latest, "admin_targeted");
  }
  if (latest.length === 0) throw new RuntimeImageChannelUnavailableError(channel);
  return startRuntimeImagePreparationTask(latest, "admin_bulk");
}

/** 启动时只接纳管理员显式配置的不可变官方引用；tag 不会被静默信任。 */
export async function bootstrapOfficialRuntimeImages(): Promise<void> {
  // 只迁移从未编辑过的旧 Test 默认值；用户改过（version > 1）的配置保持不动。
  await sql`
    UPDATE role_configs rc SET runtime_image_key = 'deepsonar-kali-minimal', version = version + 1, updated_at = now()
    FROM agent_roles r
    WHERE rc.role_id = r.id AND rc.project_id IS NULL AND rc.version = 1
      AND r.name = 'test' AND (rc.runtime_image_key IS NULL OR rc.runtime_image_key = 'deepsonar-base')`;
  // Repair only the untouched built-in description.  A project/operator may
  // customize role copy, so arbitrary text is never overwritten at bootstrap.
  await sql`
    UPDATE agent_roles SET
      description = '默认在精简 Kali 多语言环境中搭建测试或 PoC，记录复现条件与结果',
      updated_at = now()
    WHERE name = 'test' AND builtin = true AND kind = 'role'
      AND description IN ('按需搭建最小环境、设计测试或 PoC，记录复现条件与结果',
                          '按需搭建最小环境、设计测试或 PoC，记录复现条件与结果；Hub 可按需下发')`;
  // 非专项角色默认直接使用系统沙箱，不在 RoleConfig 中绑定市场镜像。
  // 只迁移从未编辑过的内置值；项目/用户显式选择保持不动。
  await sql`
    UPDATE role_configs rc SET runtime_image_key = NULL, version = version + 1, updated_at = now()
    FROM agent_roles r
    WHERE rc.role_id = r.id AND rc.project_id IS NULL
      AND r.name = 'verify'
      AND ((rc.version = 1 AND rc.runtime_image_key IN ('deepsonar-base', 'deepsonar-audit', 'deepsonar-kali-minimal'))
        OR (rc.version = 2 AND rc.runtime_image_key IN ('deepsonar-base', 'deepsonar-kali-minimal')))`;
  await sql`
    UPDATE role_configs rc SET runtime_image_key = NULL, version = version + 1, updated_at = now()
    FROM agent_roles r
    WHERE rc.role_id = r.id AND rc.project_id IS NULL AND rc.version = 1
      AND r.name IN ('explore', 'analyze', 'review', 'code', 'hub_reason', 'report')
      AND rc.runtime_image_key = 'deepsonar-base'`;
  await sql`
    UPDATE agent_roles SET
      description = '系统角色：默认在最小基础环境中验证 Finding，给出 confirmed、rework、needs_human 或 refuted 结论；需要专项工具时可由 RoleConfig 覆盖镜像；Hub 不可下发',
      updated_at = now()
    WHERE name = 'verify' AND builtin = true AND kind = 'system'
      AND description IN (
        '系统角色：默认在精简 Kali 多语言环境中验证 Finding，给出 confirmed、false_positive 或 needs_human 结论；Hub 不可下发',
        '系统角色：默认在最小基础环境中验证 Finding，给出 confirmed、false_positive 或 needs_human 结论；需要专项工具时可由 RoleConfig 覆盖镜像；Hub 不可下发'
      )`;
  await syncOfficialRuntimeCatalog();
}

const BOOTSTRAP_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

export type StartupRuntimeImageMeta = {
  official: boolean;
  project_opt_in: boolean;
  enabled: boolean;
};

/**
 * Bootstrap has no project semantics. Only official, globally available images
 * (not project-opt-in) may gate dispatcher readiness.
 */

/** Platform base image key — never project-disableable (#691). */
export const PLATFORM_BASE_RUNTIME_IMAGE_KEY = "deepsonar-base";

/**
 * #691 project availability:
 * - deepsonar-base: always available (cannot be excluded)
 * - other official: available unless project explicitly enabled=false
 * - third-party: project must be in platform visible_project_ids AND enabled=true
 * No version pin: callers always resolve latest trusted for the platform channel.
 */
export function isProjectRuntimeImageAvailable(input: {
  imageKey: string;
  official: boolean;
  projectEnabled: boolean | null | undefined;
  visibleProjectIds?: readonly string[] | null;
  projectId: string;
}): boolean {
  if (input.imageKey === PLATFORM_BASE_RUNTIME_IMAGE_KEY) return true;
  if (input.official) return input.projectEnabled !== false;
  const visible = (input.visibleProjectIds ?? []).map(String);
  if (!visible.includes(String(input.projectId))) return false;
  return input.projectEnabled === true;
}

export function isStartupRequiredRuntimeImage(image: StartupRuntimeImageMeta | null): boolean {
  if (!image) return true;
  return image.official === true && image.project_opt_in !== true;
}

async function lookupStartupRuntimeImageMeta(
  db: typeof sql,
  imageKey: string,
): Promise<StartupRuntimeImageMeta | null> {
  const [row] = await db`
    SELECT official, project_opt_in, enabled
    FROM runtime_images
    WHERE image_key = ${imageKey}`;
  if (!row) return null;
  return {
    official: row.official === true,
    project_opt_in: row.project_opt_in === true,
    enabled: row.enabled !== false,
  };
}

/** Startup warmup also prepares the shared-assets helper so the first Job is not inspect-miss. */
export function withSharedAssetsHelperRef(
  refs: Array<{ image_ref: string; image_key?: string | null; image_version?: string | null }>,
  helperImage = config.sharedAssets.helperImage,
): Array<{ image_ref: string; image_key?: string; image_version?: string }> {
  const mapped = refs.map((item) => ({
    image_ref: item.image_ref,
    ...(item.image_key ? { image_key: item.image_key } : {}), ...(item.image_version ? { image_version: item.image_version } : {}),
  }));
  const helper = helperImage.trim();
  if (!helper || !(immutableDigest(helper) || localImageDigest(helper))) return mapped;
  if (mapped.some((item) => item.image_ref === helper)) return mapped;
  return [...mapped, { image_ref: helper, image_key: "shared-assets-helper" }];
}

/** Official defaults are a scheduler prerequisite; opt-in images are not. */
export async function resolveStartupRuntimeImages(
  db: typeof sql = sql,
  channel?: RuntimeImageRegistryChannel,
  dependencies: {
    listRoles?: () => Promise<Array<{ name: string; runtime_image_key: string | null }>>;
    lookupImage?: (imageKey: string) => Promise<StartupRuntimeImageMeta | null>;
    resolve?: typeof resolveRuntimeImageForJob;
  } = {},
): Promise<RuntimeImageSnapshot[]> {
  const roles = dependencies.listRoles ? await dependencies.listRoles() : await db`
    SELECT r.name, rc.runtime_image_key
    FROM agent_roles r
    LEFT JOIN role_configs rc ON rc.role_id = r.id AND rc.project_id IS NULL
    ORDER BY r.name`;
  const lookup = dependencies.lookupImage ?? ((imageKey: string) => lookupStartupRuntimeImageMeta(db, imageKey));
  const snapshots = new Map<string, RuntimeImageSnapshot>();
  for (const role of roles) {
    const key = typeof role.runtime_image_key === "string" ? role.runtime_image_key : null;
    const imageKey = key || defaultRuntimeImageKey(String(role.name));
    if (isRetiredRuntimeImageKey(imageKey)) continue; // Exclude from warmup, never replace the configured identity.
    const meta = await lookup(imageKey);
    if (!isStartupRequiredRuntimeImage(meta)) {
      console.log(`[runtime-images] startup warmup skips project-opt-in image ${imageKey} (bootstrap has no project semantics)`);
      continue;
    }
    const snapshot = await (dependencies.resolve ?? resolveRuntimeImageForJob)(db, BOOTSTRAP_PROJECT_ID, String(role.name), key, channel);
    snapshots.set(snapshot.image_ref, snapshot);
  }
  return [...snapshots.values()];
}

/** Proposed channel gate: include every currently effective project specialist/pin. */
export async function resolveConfiguredRuntimeImagesForChannel(
  db: typeof sql,
  channel: RuntimeImageRegistryChannel,
): Promise<RuntimeImageSnapshot[]> {
  if (config.runtime.agentMode === "fake" || config.runtime.provider !== "opensandbox") return [];
  const snapshots = new Map((await resolveStartupRuntimeImages(db, channel)).map((item) => [item.image_ref, item]));
  // #691: leftover image_strategy / role_runtime_images / project pins are gone.
  // Warm enabled project bindings to latest trusted (no selected_version_id).
  const enabled = await db`
    SELECT pri.runtime_image_id
    FROM project_runtime_images pri
    JOIN runtime_images ri ON ri.id = pri.runtime_image_id
    WHERE pri.enabled = true
      AND ri.image_key <> ALL(${[...RETIRED_RUNTIME_IMAGE_KEYS]}::text[])`;
  for (const row of enabled) {
    const snapshot = await selectRuntimeImageSnapshot(
      db,
      String(row.runtime_image_id),
      null,
      channel,
    );
    snapshots.set(snapshot.image_ref, snapshot);
  }
  return [...snapshots.values()];
}

/**
 * 创建 Job 时选择一次并冻结；Executor 不再读取目录或 tag。
 * 未绑定市场镜像时使用平台治理的最小 Base 作为系统沙箱底座，而不是允许 Agent 指定引用。
 */
export function hostRuntimePlatform(arch: NodeJS.Architecture = process.arch): "linux/amd64" | "linux/arm64" {
  if (arch === "x64") return "linux/amd64";
  if (arch === "arm64") return "linux/arm64";
  throw new Error(`不支持的 Scheduler 宿主架构：${arch}`);
}

export async function classifyRuntimeImageReadiness(opts: {
  imageKey: string;
  imageRef: string | null;
  pull?: RuntimeImagePullTask | null;
}): Promise<RuntimeImageReadinessView> {
  const pull = opts.pull === undefined ? runtimeImagePullStatus() : opts.pull;
  let localAvailable: boolean | null = null;
  const hostManaged = hostManagesRuntimeImageLayers();
  if (hostManaged && opts.imageRef) {
    try {
      await assertRuntimeImageAvailable(opts.imageRef);
      localAvailable = true;
    } catch (error) {
      localAvailable = error instanceof RuntimeImageNotReadyError ? false : false;
    }
  }
  return classifyRuntimeImageReadinessFromState({
    imageKey: opts.imageKey,
    imageRef: opts.imageRef,
    pull,
    localAvailable,
    hostManaged,
  });
}

export async function listRuntimeImageStatus(
  images: readonly { image_key: string; image_ref: string | null }[],
  pull: RuntimeImagePullTask | null = runtimeImagePullStatus(),
): Promise<RuntimeImageStatusEntry[]> {
  return Promise.all(images.map(async (image) => (
    toRuntimeImageStatusEntry(
      image.image_key,
      image.image_ref,
      await classifyRuntimeImageReadiness({ imageKey: image.image_key, imageRef: image.image_ref, pull }),
    )
  )));
}

function latestRegistryImageRefs(
  images: RuntimeImageRegistry["images"],
  channel: RuntimeImageRegistryChannel,
): Array<{ image_key: string; image_ref: string }> {
  const refs: Array<{ image_key: string; image_ref: string }> = [];
  for (const image of images) {
    try {
      refs.push(...selectLatestRuntimeImagePullItems([image], channel));
    } catch {
      // Channel/platform gaps stay visible as unavailable via classify, not 500.
    }
  }
  return refs;
}

export async function listOfficialRuntimeImageStatus(
  registry: RuntimeImageRegistry,
  channel: RuntimeImageRegistryChannel,
): Promise<RuntimeImageStatusEntry[]> {
  const refs = new Map(
    latestRegistryImageRefs(registry.images, channel).map((item) => [item.image_key, item.image_ref]),
  );
  return listRuntimeImageStatus(
    registry.images.map((image) => ({
      image_key: image.image_key,
      image_ref: refs.get(image.image_key) ?? null,
    })),
  );
}

/**
 * Hub 可选镜像目录：项目已启用、存在当前通道与宿主平台可执行 trusted 版本，
 * 且至少一种治理 CLI 能启动。与 resolveRuntimeImageForJob 的可用性口径一致；
 * 暴露 image_key、展示字段、compatible_agent_clis、purpose/tool_summary/not_included/suited_* /selection_hints/capabilities；digest/ref 仍只在 Job 创建时冻结。
 */
export async function listHubRuntimeImageCatalog(
  db: typeof sql,
  projectId: string,
): Promise<HubRuntimeImageCatalogEntry[]> {
  const selectedChannel = await readRuntimeRegistryChannel(db, "share");
  const pull = runtimeImagePullStatus();
  const rows = await db`
    SELECT ri.image_key, ri.name, ri.description, ri.official, ri.project_opt_in, ri.source_kind,
      (
        SELECT CASE WHEN ri.official THEN channel_ref.resolved_ref ELSE v.resolved_ref END
        FROM runtime_image_versions v
        LEFT JOIN runtime_image_version_refs channel_ref
          ON channel_ref.version_id = v.id AND channel_ref.channel = ${selectedChannel}
        WHERE v.runtime_image_id = ri.id
          AND v.trust_status = 'trusted'
          AND v.platforms_json @> ${db.json([hostRuntimePlatform()])}
          AND (NOT ri.official OR channel_ref.id IS NOT NULL)
        ORDER BY v.promoted_at DESC NULLS LAST, v.created_at DESC
        LIMIT 1
      ) AS resolved_ref,
      (
        SELECT v.version
        FROM runtime_image_versions v
        LEFT JOIN runtime_image_version_refs channel_ref
          ON channel_ref.version_id = v.id AND channel_ref.channel = ${selectedChannel}
        WHERE v.runtime_image_id = ri.id
          AND v.trust_status = 'trusted'
          AND v.platforms_json @> ${db.json([hostRuntimePlatform()])}
          AND (NOT ri.official OR channel_ref.id IS NOT NULL)
        ORDER BY v.promoted_at DESC NULLS LAST, v.created_at DESC
        LIMIT 1
      ) AS version,
      (
        SELECT v.tools_json
        FROM runtime_image_versions v
        LEFT JOIN runtime_image_version_refs channel_ref
          ON channel_ref.version_id = v.id AND channel_ref.channel = ${selectedChannel}
        WHERE v.runtime_image_id = ri.id
          AND v.trust_status = 'trusted'
          AND v.platforms_json @> ${db.json([hostRuntimePlatform()])}
          AND (NOT ri.official OR channel_ref.id IS NOT NULL)
        ORDER BY v.promoted_at DESC NULLS LAST, v.created_at DESC
        LIMIT 1
      ) AS tools_json
    FROM runtime_images ri
    LEFT JOIN project_runtime_images pri
      ON pri.runtime_image_id = ri.id AND pri.project_id = ${projectId}
    WHERE ri.enabled = true
      AND (
        CASE
          WHEN ri.image_key = ${PLATFORM_BASE_RUNTIME_IMAGE_KEY} THEN true
          WHEN ri.official THEN COALESCE(pri.enabled, true)
          ELSE (${projectId}::uuid = ANY(ri.visible_project_ids) AND COALESCE(pri.enabled, false))
        END
      )
      AND EXISTS (
        SELECT 1 FROM runtime_image_versions v
        LEFT JOIN runtime_image_version_refs channel_ref
          ON channel_ref.version_id = v.id AND channel_ref.channel = ${selectedChannel}
        WHERE v.runtime_image_id = ri.id
          AND v.trust_status = 'trusted'
          AND v.platforms_json @> ${db.json([hostRuntimePlatform()])}
          AND (NOT ri.official OR channel_ref.id IS NOT NULL)
      )
    ORDER BY ri.official DESC, ri.image_key`;
  const minRuntimeImage = platformMinRuntimeImage();
  const entries = await Promise.all(rows.map(async (row) => {
    if (isRetiredRuntimeImageKey(row.image_key)) return null;
    const entry = toHubRuntimeImageCatalogEntry(row);
    if (!entry) return null;
    if (isRuntimeImageBelowPlatformMin({
      official: entry.official,
      version: typeof row.version === "string" ? row.version : null,
      imageKey: entry.image_key,
      min: minRuntimeImage,
    })) {
      return null;
    }
    const readiness = await classifyRuntimeImageReadiness({
      imageKey: entry.image_key,
      imageRef: typeof row.resolved_ref === "string" ? row.resolved_ref : null,
      pull,
    });
    return { ...entry, ...readiness };
  }));
  return entries.filter((entry): entry is HubRuntimeImageCatalogEntry => entry !== null);
}

export async function resolveRuntimeImageForJob(
  db: typeof sql,
  projectId: string,
  roleName: string,
  configuredKey: string | null,
  channelOverride?: RuntimeImageRegistryChannel,
): Promise<RuntimeImageSnapshot> {
  const imageKey = configuredKey || defaultRuntimeImageKey(roleName);
  assertCurrentRuntimeImageKey(imageKey);
  if (config.runtime.agentMode === "fake") return fakeSnapshot(imageKey);
  const selectedChannel = channelOverride ?? await readRuntimeRegistryChannel(db, "share");
  const [image] = await db`
    SELECT ri.id, ri.image_key, ri.official, ri.enabled, ri.project_opt_in,
           ri.visible_project_ids,
           pri.enabled AS project_enabled
    FROM runtime_images ri
    LEFT JOIN project_runtime_images pri
      ON pri.runtime_image_id = ri.id AND pri.project_id = ${projectId}
    WHERE ri.image_key = ${imageKey}`;
  // #691: platform visibility + project tighten only; always follow latest trusted.
  // project_opt_in remains metadata (startup warmup skip), not an availability gate.
  const visibleIds = Array.isArray(image?.visible_project_ids)
    ? (image.visible_project_ids as unknown[]).map(String)
    : [];
  const projectAvailable = image
    ? isProjectRuntimeImageAvailable({
        imageKey: String(image.image_key),
        official: image.official === true,
        projectEnabled: image.project_enabled as boolean | null,
        visibleProjectIds: visibleIds,
        projectId,
      })
    : false;
  if (!image?.enabled || !projectAvailable) {
    throw new Error(
      image && !image.official && !visibleIds.includes(String(projectId))
        ? `角色 ${roleName} 的第三方镜像 ${imageKey} 未绑定到本项目可见范围（#691）`
        : `角色 ${roleName} 没有可用的可信运行镜像版本（key=${imageKey}）；请检查平台目录与项目排除/启用`,
    );
  }
  return selectRuntimeImageSnapshot(
    db,
    String(image.id),
    null,
    selectedChannel,
    projectId,
  );
}

async function queryExecutableRuntimeImageVersion(
  db: typeof sql,
  imageId: string,
  selectedVersionId: string | null,
  selectedChannel: RuntimeImageRegistryChannel,
  hostPlatform: "linux/amd64" | "linux/arm64",
) {
  const [row] = await db`
    SELECT ri.id AS runtime_image_id, ri.image_key, ri.source_kind, ri.official,
           v.id AS runtime_image_version_id, v.version,
           CASE WHEN ri.official THEN channel_ref.resolved_ref ELSE v.resolved_ref END AS resolved_ref,
           CASE WHEN ri.official THEN channel_ref.digest ELSE v.digest END AS digest,
           CASE WHEN ri.official THEN channel_ref.channel ELSE NULL END AS registry_channel,
           v.tools_manifest_sha256, v.contract_version, v.scan_summary_json,
           scan.id AS admission_scan_id
    FROM runtime_images ri
    JOIN runtime_image_versions v ON v.runtime_image_id = ri.id
    LEFT JOIN runtime_image_version_refs channel_ref
      ON channel_ref.version_id = v.id AND channel_ref.channel = ${selectedChannel}
    LEFT JOIN LATERAL (
      SELECT s.id FROM runtime_image_scans s
      WHERE s.runtime_image_version_id = v.id AND s.status = 'succeeded'
      ORDER BY s.finished_at DESC NULLS LAST LIMIT 1
    ) scan ON true
    WHERE ri.id = ${imageId}
      AND ri.enabled = true
      AND v.trust_status = 'trusted'
      AND v.platforms_json @> ${sql.json([hostPlatform])}
      AND (${selectedVersionId}::uuid IS NULL OR v.id = ${selectedVersionId}::uuid)
      AND (NOT ri.official OR channel_ref.id IS NOT NULL)
    ORDER BY v.promoted_at DESC NULLS LAST, v.approved_at DESC NULLS LAST, v.created_at DESC
    LIMIT 1`;
  return row ?? null;
}

async function selectRuntimeImageSnapshot(
  db: typeof sql,
  imageId: string,
  selectedVersionId: string | null,
  selectedChannel: RuntimeImageRegistryChannel,
  projectId?: string | null,
): Promise<RuntimeImageSnapshot> {
  const [product] = await db`SELECT image_key FROM runtime_images WHERE id = ${imageId}`;
  if (product) assertCurrentRuntimeImageKey(String(product.image_key));
  const hostPlatform = hostRuntimePlatform();
  const row = await queryExecutableRuntimeImageVersion(db, imageId, selectedVersionId, selectedChannel, hostPlatform);
  if (!row && selectedVersionId) {
    const latest = await queryExecutableRuntimeImageVersion(db, imageId, null, selectedChannel, hostPlatform);
    if (latest) {
      const [pin] = await db`
        SELECT version FROM runtime_image_versions
        WHERE id = ${selectedVersionId} AND runtime_image_id = ${imageId}`;
      throw new RuntimeImagePinStaleError(
        String(latest.image_key),
        imageId,
        selectedVersionId,
        pin?.version ? String(pin.version) : null,
        String(latest.runtime_image_version_id),
        latest.version ? String(latest.version) : null,
        projectId,
      );
    }
  }
  if (!row) {
    const [image] = await db`
      SELECT image_key, official,
             EXISTS (SELECT 1 FROM runtime_image_versions v WHERE v.runtime_image_id = ri.id AND v.trust_status = 'trusted'
               AND v.platforms_json @> ${sql.json([hostPlatform])}) AS has_trusted_host_platform,
             EXISTS (SELECT 1 FROM runtime_image_versions v WHERE v.runtime_image_id = ri.id AND v.trust_status = 'trusted') AS has_trusted_version,
             EXISTS (SELECT 1 FROM runtime_image_versions v WHERE v.runtime_image_id = ri.id AND v.trust_status = 'revoked'
               AND v.platforms_json @> ${sql.json([hostPlatform])}) AS has_revoked_host_platform,
             EXISTS (SELECT 1 FROM runtime_image_versions v WHERE v.runtime_image_id = ri.id AND v.trust_status = 'revoked') AS has_revoked_version,
             EXISTS (SELECT 1 FROM runtime_image_versions v JOIN runtime_image_version_refs r ON r.version_id = v.id
               WHERE v.runtime_image_id = ri.id AND v.trust_status = 'trusted' AND r.channel = ${selectedChannel}) AS has_selected_ref
      FROM runtime_images ri WHERE ri.id = ${imageId}`;
    if (!image) throw new Error("runtime image binding has no matching trusted version");
    throw diagnoseRuntimeImageSelectionFailure({
      imageKey: String(image.image_key),
      official: image.official === true,
      hostPlatform,
      channel: selectedChannel,
      hasTrustedHostPlatform: Boolean(image.has_trusted_host_platform),
      hasTrustedVersion: Boolean(image.has_trusted_version),
      hasRevokedHostPlatform: Boolean(image.has_revoked_host_platform),
      hasRevokedVersion: Boolean(image.has_revoked_version),
      hasSelectedRef: Boolean(image.has_selected_ref),
    });
  }
  const resolvedRef = row.resolved_ref as string | null;
  const digest = row.digest as string | null;
  if (!resolvedRef || !digest || immutableDigest(resolvedRef) !== digest) {
    throw new Error(`trusted runtime image binding has no consistent immutable reference (key=${row.image_key})`);
  }
  const selectedVersion = row.version ? String(row.version) : "";
  const minVersion = effectiveMinRuntimeImageVersion(platformMinRuntimeImage(), String(row.image_key));
  if (row.official === true && isRuntimeImageBelowPlatformMin({
    official: true,
    version: selectedVersion,
    imageKey: String(row.image_key),
    min: platformMinRuntimeImage(),
  })) {
    throw new RuntimeImageBelowPlatformMinError(
      String(row.image_key),
      selectedVersion,
      minVersion ?? "",
      imageId,
      projectId,
    );
  }
  const manual = runtimeManualFromScanSummary(row.scan_summary_json);
  const imageKey = String(row.image_key);
  if ((row.official === true || isOfficialRuntimeImageKey(imageKey)) && !manual) {
    throw new Error(`trusted official runtime image is missing offline manual metadata (key=${imageKey})`);
  }
  return {
    runtime_image_id: String(row.runtime_image_id),
    runtime_image_version_id: String(row.runtime_image_version_id),
    image_key: imageKey,
    image_ref: resolvedRef,
    image_digest: digest,
    image_version: row.version ? String(row.version) : null,
    tools_manifest_sha256: row.tools_manifest_sha256 ? String(row.tools_manifest_sha256) : null,
    manual,
    admission_scan_id: row.admission_scan_id ? String(row.admission_scan_id) : null,
    contract_version: String(row.contract_version),
    source_kind: String(row.source_kind) as RuntimeImageSnapshot["source_kind"],
    trust_status: "trusted",
    registry_channel: row.registry_channel as RuntimeImageRegistryChannel | null,
  };
}

/** Resolve the exact binding candidate through the same selector used by Job snapshots. */
export async function resolveRuntimeImageForProjectBinding(
  db: typeof sql,
  imageId: string,
  selectedVersionId: string | null,
): Promise<RuntimeImageSnapshot> {
  return selectRuntimeImageSnapshot(db, imageId, selectedVersionId, await readRuntimeRegistryChannel(db, "share"));
}

configureRuntimeImageEnsureCatalogLoader(() => runtimeImageRegistryWithOverrides());
