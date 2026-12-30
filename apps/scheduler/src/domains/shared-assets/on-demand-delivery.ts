/**
 * 共享资产按需只读交付与效果结算引擎（提案 #1668 / ADR-0033 阶段 C）。
 *
 * 边界不变量：
 * 1. 所有初始必需交付与运行中 `request_shared_asset` 补取共用既有 `job_attempt_effects`
 *    （`effect_kind = 'shared_asset_deliver'`，`replay_policy = 'never'`），不另建账本表。
 * 2. 外部存储读取与发布严格位于数据库授权事务之外；短临界区重验权限、状态、租约与卷代际。
 * 3. `effect_pending` 与 `unknown` 严格走只读对账（`reconcilePendingPublish`），严禁自动重放。
 * 4. 隔离/无权/跨项目请求一律 fail closed 且不披露资产是否存在、是否隔离或归属。
 */
import { createHash } from "node:crypto";
import { insertAuditLog } from "../../audit.js";
import type {
  OnDemandPublishErrorCode,
  PrePublishCheckResult,
  PrePublishDenialReason,
  PublishFrozenAssetOnceResult,
  ReconcilePendingPublishResult,
} from "@deepsonar/runtime-sandbox";
import {
  OnDemandPublishError,
  assertSafeOnDemandAssetRelativePath,
} from "@deepsonar/runtime-sandbox";
import {
  REQUEST_SHARED_ASSET_OPERATION,
  RequestSharedAssetPayload,
} from "@deepsonar/shared-types";
import { config } from "../../config.js";
import { CONTROL_INPUT_ERROR_CODES, ControlInputError } from "../../control-input.js";
import { sql } from "../../db.js";
import type { AgentRuntimeSnapshot } from "../role-runtime-snapshot/index.js";
import type {
  SharedAssetIsolationMode,
  SharedAssetSelection,
} from "./application.js";
import { SHARED_ASSETS_READONLY_ROOT } from "./catalog.js";
import { buildCompactSnapshotSharedAssets, computeFrozenCatalogRevision, hydrateSnapshotSharedAssets, SharedAssetFrozenCatalogUnavailableError, upsertSharedAssetFrozenCatalog } from "./frozen-catalog-store.js";
import { SELECTION_POLICY_VERSION } from "./selection-policy.js";
import { recordSharedAssetUsage } from "./usage-retention.js";

export const SHARED_ASSET_DELIVER_EFFECT_KIND = "shared_asset_deliver" as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const MAX_RECORDED_IDEMPOTENCY_KEYS = 32;

/**
 * 仅包含数学上绝不可能在 `link()` 曝光之后抛出的前置错误码，才允许安全结算 `not_delivered` 并释放额度。
 * `VOLUME_LAYOUT_INVALID`、`SYMLINK_TRAVERSAL_REJECTED`、`PATH_PREFIX_CONFLICT`、
 * `VOLUME_GENERATION_MISMATCH`、`VOLUME_OWNERSHIP_MISMATCH` 与 `TARGET_*` 均可能在 `link()` 后
 * （如 `recordOrVerifyDelivered` / `EEXIST` 分支）抛出，一律排除并按 `unknown` 处理。
 */
export const PROVEN_PRE_PUBLISH_ERROR_CODES: ReadonlySet<OnDemandPublishErrorCode> = new Set([
  "INVALID_INPUT",
  "INVALID_RELATIVE_PATH",
  "VOLUME_METADATA_MISSING",
  "STAGING_INSIDE_GUEST_MOUNT",
  "BYTE_LENGTH_MISMATCH",
  "SHA256_MISMATCH",
  "PRE_PUBLISH_CHECK_REJECTED",
  "SOURCE_INVALID",
]);

export interface SharedAssetDeliveryQuotas {
  maxFileBytes: number;
  maxJobDeliveredFiles: number;
  maxJobDeliveredBytes: number;
  maxConcurrentDeliveriesPerJob: number;
}

export function defaultSharedAssetDeliveryQuotas(): SharedAssetDeliveryQuotas {
  return {
    maxFileBytes: config.sharedAssets.maxFileBytes,
    maxJobDeliveredFiles: config.sharedAssets.maxJobDeliveredFiles,
    maxJobDeliveredBytes: config.sharedAssets.maxJobDeliveredBytes,
    maxConcurrentDeliveriesPerJob: config.sharedAssets.maxConcurrentDeliveriesPerJob,
  };
}

export interface SharedAssetDeliveryRuntime {
  publish(input: {
    jobId: string;
    attemptId: string;
    generation: string;
    allocationReceipt?: string;
    versionId: string;
    relativePath: string;
    expectedSha256: string;
    expectedByteLength: number;
    sourcePath: string;
    verifyBeforePublish: () => Promise<PrePublishCheckResult>;
  }): Promise<PublishFrozenAssetOnceResult>;
  reconcile(input: {
    jobId: string;
    attemptId: string;
    generation: string;
    allocationReceipt?: string;
    versionId: string;
    relativePath: string;
    expectedSha256: string;
    expectedByteLength: number;
  }): Promise<ReconcilePendingPublishResult>;
}

export interface SharedAssetDeliveryFailure {
  statusCode: 409 | 422 | 503;
  errorCode: string;
  message: string;
  retryable: boolean;
  category: "model_correctable" | "transient_retryable" | "unknown_external_effect" | "permanent_failure";
  path?: string;
  next_action?: string;
  details?: Record<string, unknown>;
}

export class SharedAssetDeliveryRejectionError extends Error {
  constructor(readonly rejection: SharedAssetDeliveryFailure) {
    super(rejection.message);
    this.name = "SharedAssetDeliveryRejectionError";
  }
}

export interface SharedAssetDeliverySuccess {
  accepted: true;
  operation: typeof REQUEST_SHARED_ASSET_OPERATION;
  status: "delivered";
  effect_id: string;
  version_id: string;
  content_sha256: string;
  bytes: number;
  counted_bytes: number;
  already_delivered: boolean;
  read_path: string;
  mount_path: string;
  volume_generation: string;
  reconciled: boolean;
}

export interface SettledDeliveredSharedAsset {
  version_id: string;
  content_sha256: string;
  read_path: string;
  volume_generation: string | null;
  effect_id: string;
  bytes: number;
}

export type SharedAssetReceiptLookupResult =
  | {
      found: false;
      statusCode: 404;
      errorCode: "SHARED_ASSET_RECEIPT_NOT_FOUND";
      message: string;
    }
  | {
      found: true;
      statusCode: 200;
      body: {
        receipt_key: string;
        operation: typeof REQUEST_SHARED_ASSET_OPERATION;
        effect_id: string;
        attempt_id: string;
        status: "delivered" | "not_delivered" | "effect_pending" | "unknown";
        version_id: string;
        content_sha256: string;
        volume_generation: string | null;
        auto_replay_allowed: false;
        bytes?: number;
        read_path?: string;
        mount_path?: string;
        reconciled?: boolean;
        reason?: string;
      };
    };

const SYSTEM_ASSET_FREE_JOB_TYPES = new Set([
  "goal_dispatcher",
  "native_platform_status_summary",
  "platform_status_summary",
]);

/** 根据冻结快照与作业类型推导不可放宽的隔离模式（fail-closed）。 */
export function resolveSnapshotSharedAssetIsolationMode(
  snapshot: Pick<
    AgentRuntimeSnapshot,
    "role_kind" | "name" | "knowledge_assignment" | "shared_assets_isolation_mode" | "shared_assets_policy"
  >,
  jobType?: string | null,
): SharedAssetIsolationMode {
  if (snapshot.knowledge_assignment?.stage === "trial") return "trial_arm_asset_free";
  if (snapshot.knowledge_assignment?.source_mode === "project_collection") return "knowledge_isolated";
  const normalizedJobType = typeof jobType === "string" ? jobType.trim().toLowerCase() : "";
  const normalizedRoleName = typeof snapshot.name === "string" ? snapshot.name.trim().toLowerCase() : "";
  if (SYSTEM_ASSET_FREE_JOB_TYPES.has(normalizedJobType) || SYSTEM_ASSET_FREE_JOB_TYPES.has(normalizedRoleName)) {
    return "system_asset_free";
  }
  if (normalizedJobType === "report" || normalizedRoleName === "report") return "report";
  if (normalizedJobType === "verify_finding" || normalizedJobType === "verify" || normalizedRoleName === "verify") {
    return "independent_review";
  }
  // 阶段 C 正式收口口径：hub_reason 与 role_kind === "hub" 严格保持 catalog_readonly（仅读目录元数据，
  // 绝不向 hub 沙箱创建共享资产卷、挂载或按需补取原件；显式 shared_asset_inputs 透传交付给执行 worker）。
  if (normalizedJobType === "hub_reason" || normalizedRoleName === "hub_reason" || snapshot.role_kind === "hub") {
    return "catalog_readonly";
  }
  if (snapshot.role_kind === "system") return "system_asset_free";
  return snapshot.shared_assets_isolation_mode ?? snapshot.shared_assets_policy?.isolation_mode ?? "standard";
}

export function canSnapshotListSharedAssets(
  snapshot: Pick<
    AgentRuntimeSnapshot,
    "role_kind" | "name" | "platform_tools" | "knowledge_assignment" | "shared_assets_isolation_mode" | "shared_assets_policy"
  >,
  jobType?: string | null,
): boolean {
  const mode = resolveSnapshotSharedAssetIsolationMode(snapshot, jobType);
  if (mode === "knowledge_isolated" || mode === "trial_arm_asset_free" || mode === "system_asset_free") return false;
  if (snapshot.shared_assets_policy?.can_list_catalog === false) return false;
  return Array.isArray(snapshot.platform_tools) && snapshot.platform_tools.includes("list_shared_assets");
}

export function canSnapshotRequestSharedAssets(
  snapshot: Pick<
    AgentRuntimeSnapshot,
    "role_kind" | "name" | "platform_tools" | "knowledge_assignment" | "shared_assets_isolation_mode" | "shared_assets_policy"
  >,
  jobType?: string | null,
): boolean {
  const mode = resolveSnapshotSharedAssetIsolationMode(snapshot, jobType);
  if (mode !== "standard") return false;
  if (snapshot.shared_assets_policy?.can_request_assets === false) return false;
  return Array.isArray(snapshot.platform_tools) && snapshot.platform_tools.includes(REQUEST_SHARED_ASSET_OPERATION);
}

export function shouldExposeSharedAssetPromptHint(
  snapshot: Pick<
    AgentRuntimeSnapshot,
    "role_kind" | "name" | "platform_tools" | "knowledge_assignment" | "shared_assets_isolation_mode" | "shared_assets_policy" | "shared_assets" | "shared_assets_catalog_summary"
  >,
  jobType?: string | null,
): boolean {
  const mode = resolveSnapshotSharedAssetIsolationMode(snapshot, jobType);
  if (mode === "knowledge_isolated" || mode === "trial_arm_asset_free" || mode === "system_asset_free") return false;
  if (snapshot.shared_assets_policy?.expose_prompt_hint === false) return false;
  return (snapshot.shared_assets_catalog_summary?.total_count ?? snapshot.shared_assets?.length ?? 0) > 0;
}

/** 从固定挂载路径提取并校验发布子树相对路径，拒绝穿越与保留清单冲突。 */
export function relativePathForSharedAssetMountPath(mountPath: string): string {
  const prefix = `${SHARED_ASSETS_READONLY_ROOT}/`;
  if (typeof mountPath !== "string" || !mountPath.startsWith(prefix)) {
    throw new Error("invalid shared-asset mount_path");
  }
  return assertSafeOnDemandAssetRelativePath(mountPath.slice(prefix.length));
}

function parseReportSourceVersionIds(payloadJson: unknown): Map<string, { content_sha256: string; mount_path?: string }> {
  const out = new Map<string, { content_sha256: string; mount_path?: string }>();
  if (!payloadJson || typeof payloadJson !== "object" || Array.isArray(payloadJson)) return out;
  const rawReportJson = (payloadJson as Record<string, unknown>).report_input_json;
  if (typeof rawReportJson !== "string" || !rawReportJson.trim()) return out;
  try {
    const parsed = JSON.parse(rawReportJson) as {
      shared_asset_sources?: Array<{ version_id?: unknown; content_sha256?: unknown; mount_path?: unknown }>;
    };
    if (!Array.isArray(parsed.shared_asset_sources)) return out;
    for (const item of parsed.shared_asset_sources) {
      if (typeof item?.version_id === "string" && typeof item?.content_sha256 === "string") {
        const versionId = item.version_id.trim();
        const sha = item.content_sha256.trim().toLowerCase();
        if (!versionId || !SHA256_RE.test(sha)) continue;
        out.set(versionId, {
          content_sha256: sha,
          ...(typeof item.mount_path === "string" ? { mount_path: item.mount_path } : {}),
        });
      }
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * 筛选准备阶段需要初始交付的共享资产（ADR-0033 §3.2 / §6.1）：
 * - 隔离与只读目录作业（含 `role_kind === "hub"` 最终 `catalog_readonly` 口径，即便携带显式 `shared_asset_inputs`
 *   亦仅透传给实际执行 worker `role_kind === "role"`，绝不向 hub 沙箱挂载原件）一律返回空；
 * - 报告作业仅预置已落入本版冻结 `shared_asset_sources` 的明确来源；
 * - 普通 worker 作业仅预置显式标记 `initial_delivery === true`（或写入 `shared_assets_policy.initial_delivery_version_ids`）的必需原件；
 * - 普通未指定候选返回空数组（初始原件字节传输量为 0）。
 */
export function selectInitialDeliveredSharedAssets(
  snapshot: Pick<
    AgentRuntimeSnapshot,
    "role_kind" | "name" | "knowledge_assignment" | "shared_assets" | "shared_assets_isolation_mode" | "shared_assets_policy"
  >,
  job: { type?: string | null; payload_json?: unknown },
): SharedAssetSelection[] {
  const candidates = Array.isArray(snapshot.shared_assets) ? snapshot.shared_assets : [];
  if (candidates.length === 0) return [];
  const mode = resolveSnapshotSharedAssetIsolationMode(snapshot, job.type);
  if (
    mode === "knowledge_isolated"
    || mode === "trial_arm_asset_free"
    || mode === "system_asset_free"
    || mode === "catalog_readonly"
  ) {
    return [];
  }
  if (snapshot.shared_assets_policy?.allow_initial_delivery === false) return [];

  const deduped = new Map<string, SharedAssetSelection>();
  if (mode === "report") {
    const reportSources = parseReportSourceVersionIds(job.payload_json);
    if (reportSources.size === 0) return [];
    for (const candidate of candidates) {
      const source = reportSources.get(candidate.version_id);
      if (!source) continue;
      if (source.content_sha256 !== candidate.sha256.toLowerCase()) continue;
      if (source.mount_path !== undefined && source.mount_path !== candidate.mount_path) continue;
      deduped.set(candidate.version_id, candidate);
    }
    return [...deduped.values()];
  }

  const policyInitialIds = new Set(snapshot.shared_assets_policy?.initial_delivery_version_ids ?? []);
  for (const candidate of candidates) {
    if (
      candidate.initial_delivery === true
      || policyInitialIds.has(candidate.version_id)
    ) {
      deduped.set(candidate.version_id, candidate);
    }
  }
  return [...deduped.values()];
}

export interface IndependentVerifySharedAssetApprovalInput {
  findingId?: string | null;
  artifactRefs?: ReadonlyArray<{ uri?: string | null; sha256?: string | null }>;
  observedDigests?: ReadonlyArray<string | null | undefined>;
  approvedVersionIds?: ReadonlyArray<string | null | undefined>;
}

const SHARED_ASSET_VERSION_URI_RE = /^shared-asset-version:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;

function computeSharedAssetSelectionRevision(
  assets: ReadonlyArray<Pick<SharedAssetSelection, "version_id" | "sha256" | "mount_path">>,
): string {
  return createHash("sha256")
    .update(JSON.stringify(assets.map(({ version_id, sha256, mount_path }) => ({ version_id, sha256, mount_path }))))
    .digest("hex");
}

function normalizeSharedUriKey(uri: string): string | null {
  if (!uri.startsWith("shared://")) return null;
  const stripped = uri.slice("shared://".length).replace(/^\/+/u, "").trim();
  return stripped.length > 0 ? stripped : null;
}

/**
 * 从 `freezeVerifyFindingSubject` 客观物证引用与独立 `evidence`（已剔除原 maker Job）中提取核准依据，
 * 供 `verify.ts` 构造 `independent_review` 客观归档初始交付白名单（绝不消费 maker 文本自述）。
 */
export function extractVerifyEvidenceAssetApprovals(
  subjectArtifactRefs: ReadonlyArray<{ uri: string; sha256?: string }>,
  evidence: { review?: ReadonlyArray<Record<string, unknown>>; test?: ReadonlyArray<Record<string, unknown>> },
): {
  artifactRefs: Array<{ uri?: string; sha256?: string }>;
  observedDigests: string[];
  evidenceNodeIds: string[];
} {
  const artifactRefs: Array<{ uri?: string; sha256?: string }> = subjectArtifactRefs.map((ref) => ({
    uri: ref.uri,
    ...(ref.sha256 ? { sha256: ref.sha256 } : {}),
  }));
  const observedDigests: string[] = [];
  const evidenceNodeIds: string[] = [];

  for (const row of [...(evidence.review ?? []), ...(evidence.test ?? [])]) {
    if (typeof row.node_id === "string" && UUID_RE.test(row.node_id)) {
      evidenceNodeIds.push(row.node_id);
    }
    const refs = Array.isArray(row.artifact_refs) ? row.artifact_refs : [];
    for (const item of refs) {
      if (typeof item === "string" && item.trim()) {
        artifactRefs.push({ uri: item.trim() });
      } else if (item && typeof item === "object") {
        const uri = typeof (item as { uri?: unknown }).uri === "string" ? String((item as { uri: string }).uri).trim() : "";
        const sha256 = typeof (item as { sha256?: unknown }).sha256 === "string" ? String((item as { sha256: string }).sha256).trim() : "";
        if (uri || sha256) artifactRefs.push({ ...(uri ? { uri } : {}), ...(sha256 ? { sha256 } : {}) });
      }
    }
    const digests = Array.isArray(row.observed_content_digests) ? row.observed_content_digests : [];
    for (const digest of digests) {
      if (typeof digest === "string" && SHA256_RE.test(digest.trim().toLowerCase())) {
        observedDigests.push(digest.trim().toLowerCase());
      } else if (digest && typeof digest === "object") {
        const raw = typeof (digest as { sha256?: unknown }).sha256 === "string"
          ? String((digest as { sha256: string }).sha256).trim().toLowerCase()
          : "";
        if (SHA256_RE.test(raw)) observedDigests.push(raw);
      }
    }
  }
  return { artifactRefs, observedDigests, evidenceNodeIds: [...new Set(evidenceNodeIds)] };
}

/**
 * 为 `verify_finding`（`independent_review`）冻结独立复核共享资产交付边界（ADR-0033 §5.2）：
 * - 严禁 `request_shared_asset`（`can_request_assets: false`）、严禁全量预挂载、严禁暴露未经独立性核准的项目目录文件；
 * - 仅保留并标记经独立性核准的客观复核归档为 `initial_delivery: true`（同步写入 `shared_assets_policy.initial_delivery_version_ids`），
 *   使其通过 `published/` 只读子树挂载给独立复核沙箱；
 * - 若作业同时处于 `knowledge_isolated` / `trial_arm_asset_free` 隔离态，严格保持零资产、零挂载。
 */
export function applyIndependentVerifySharedAssetPolicy(
  snapshot: AgentRuntimeSnapshot,
  input: IndependentVerifySharedAssetApprovalInput,
): AgentRuntimeSnapshot {
  const mode = resolveSnapshotSharedAssetIsolationMode(snapshot, "verify_finding");
  if (mode === "knowledge_isolated" || mode === "trial_arm_asset_free") {
    return {
      ...snapshot,
      shared_assets: [],
      shared_assets_revision: undefined,
      shared_assets_isolation_mode: mode,
      shared_assets_policy: {
        policy_version: snapshot.shared_assets_policy?.policy_version ?? SELECTION_POLICY_VERSION,
        isolation_mode: mode,
        can_list_catalog: false,
        can_request_assets: false,
        allow_initial_delivery: false,
        expose_prompt_hint: false,
        initial_delivery_version_ids: [],
        explicitly_associated_version_ids: [],
      },
    };
  }

  const canonicalFindingId = typeof input.findingId === "string" && UUID_RE.test(input.findingId.trim())
    ? input.findingId.trim().toLowerCase()
    : null;
  const approvedVersions = new Set<string>();
  const approvedSha256 = new Set<string>();
  const approvedMountPaths = new Set<string>();
  const approvedSharedKeys = new Set<string>();

  for (const id of input.approvedVersionIds ?? []) {
    if (typeof id === "string" && UUID_RE.test(id.trim())) {
      approvedVersions.add(id.trim().toLowerCase());
    }
  }
  for (const digest of input.observedDigests ?? []) {
    if (typeof digest === "string") {
      const normalized = digest.trim().toLowerCase();
      if (SHA256_RE.test(normalized)) approvedSha256.add(normalized);
    }
  }
  for (const ref of input.artifactRefs ?? []) {
    const uri = typeof ref.uri === "string" ? ref.uri.trim() : "";
    if (uri) {
      const versionMatch = SHARED_ASSET_VERSION_URI_RE.exec(uri);
      if (versionMatch) {
        approvedVersions.add(versionMatch[1]!.toLowerCase());
      } else if (uri.startsWith(`${SHARED_ASSETS_READONLY_ROOT}/`)) {
        approvedMountPaths.add(uri);
      } else {
        const sharedKey = normalizeSharedUriKey(uri);
        if (sharedKey) approvedSharedKeys.add(sharedKey);
      }
    }
    const sha = typeof ref.sha256 === "string" ? ref.sha256.trim().toLowerCase() : "";
    if (SHA256_RE.test(sha)) approvedSha256.add(sha);
  }

  const candidates = Array.isArray(snapshot.shared_assets) ? snapshot.shared_assets : [];
  const preFilteredIndependent = snapshot.shared_assets_policy?.isolation_mode === "independent_review";
  const finalAssets: SharedAssetSelection[] = [];
  const approvedInitialIds: string[] = [];
  const seenVersionIds = new Set<string>();
  for (const candidate of candidates) {
    const versionKey = candidate.version_id.toLowerCase();
    if (seenVersionIds.has(versionKey)) continue;
    let relativeMountKey: string | null = null;
    try {
      relativeMountKey = relativePathForSharedAssetMountPath(candidate.mount_path);
    } catch {
      relativeMountKey = null;
    }
    const isApproved =
      (candidate.scope === "finding" && canonicalFindingId !== null && candidate.finding_id?.toLowerCase() === canonicalFindingId)
      || approvedVersions.has(versionKey)
      || approvedSha256.has(candidate.sha256.toLowerCase())
      || approvedMountPaths.has(candidate.mount_path)
      || approvedSharedKeys.has(candidate.key)
      || (relativeMountKey !== null && approvedSharedKeys.has(relativeMountKey));
    if (isApproved) {
      seenVersionIds.add(versionKey);
      approvedInitialIds.push(candidate.version_id);
      finalAssets.push({
        ...candidate,
        initial_delivery: true,
        delivery_mode: "delivered",
      });
    } else if (preFilteredIndependent) {
      seenVersionIds.add(versionKey);
      finalAssets.push({
        ...candidate,
        initial_delivery: false,
        delivery_mode: "candidate",
      });
    }
  }

  return {
    ...snapshot,
    shared_assets: finalAssets,
    shared_assets_revision: preFilteredIndependent && approvedInitialIds.length === 0 && snapshot.shared_assets_revision
      ? snapshot.shared_assets_revision
      : computeSharedAssetSelectionRevision(finalAssets),
    shared_assets_isolation_mode: "independent_review",
    shared_assets_policy: {
      policy_version: snapshot.shared_assets_policy?.policy_version ?? SELECTION_POLICY_VERSION,
      isolation_mode: "independent_review",
      can_list_catalog: preFilteredIndependent ? snapshot.shared_assets_policy!.can_list_catalog : false,
      can_request_assets: false,
      allow_initial_delivery: approvedInitialIds.length > 0,
      expose_prompt_hint: preFilteredIndependent
        ? snapshot.shared_assets_policy!.expose_prompt_hint || approvedInitialIds.length > 0
        : approvedInitialIds.length > 0,
      initial_delivery_version_ids: approvedInitialIds,
      explicitly_associated_version_ids: snapshot.shared_assets_policy?.explicitly_associated_version_ids ?? [],
    },
  };
}

/**
 * 生产 `verify_finding` 冻结入口：基于 `freezeVerifyFindingSubject` 客观物证引用、独立 `evidence` 事实及
 * 关联独立事实节点在 `artifacts` 中登记的客观工具归档版本，调用 `applyIndependentVerifySharedAssetPolicy`
 * 仅放行经独立性核准的客观归档作为初始只读挂载。
 */
export async function freezeVerifySharedAssetSnapshot(
  db: typeof sql,
  snapshot: AgentRuntimeSnapshot,
  input: {
    projectId: string;
    findingId: string;
    subjectArtifactRefs: ReadonlyArray<{ uri: string; sha256?: string }>;
    evidence: { review?: ReadonlyArray<Record<string, unknown>>; test?: ReadonlyArray<Record<string, unknown>> };
    candidateAssets?: readonly SharedAssetSelection[];
  },
): Promise<AgentRuntimeSnapshot> {
  const approvals = extractVerifyEvidenceAssetApprovals(input.subjectArtifactRefs, input.evidence);
  const artifactRefs = [...approvals.artifactRefs];
  const approvedVersionIds: string[] = [];
  if (approvals.evidenceNodeIds.length > 0) {
    const artifactRows = await db`
      SELECT a.extensions_json, ae.uri AS evidence_uri, ae.sha256 AS evidence_sha256
        FROM artifacts a
        LEFT JOIN artifact_evidence ae ON ae.artifact_id = a.id
       WHERE a.node_id = ANY(${approvals.evidenceNodeIds}::uuid[])`;
    for (const row of artifactRows) {
      const reaExt = (row.extensions_json as Record<string, unknown> | null)?.["binary.rea-cli"] as Record<string, unknown> | undefined;
      if (typeof reaExt?.evidence_version_id === "string") approvedVersionIds.push(reaExt.evidence_version_id);
      const uri = typeof row.evidence_uri === "string" ? row.evidence_uri.trim() : "";
      const sha256 = typeof row.evidence_sha256 === "string" ? row.evidence_sha256.trim() : "";
      if (uri || sha256) {
        artifactRefs.push({ ...(uri ? { uri } : {}), ...(sha256 ? { sha256 } : {}) });
      }
    }
  }
  const hydrated = input.candidateAssets !== undefined
    ? ([...input.candidateAssets] as SharedAssetSelection[])
    : (await hydrateSnapshotSharedAssets(db, input.projectId, snapshot) as SharedAssetSelection[]);
  const applied = applyIndependentVerifySharedAssetPolicy({ ...snapshot, shared_assets: hydrated }, {
    findingId: input.findingId,
    artifactRefs,
    observedDigests: approvals.observedDigests,
    approvedVersionIds,
  });
  const finalAssets = Array.isArray(applied.shared_assets) ? applied.shared_assets : [];
  const effectiveRevision = applied.shared_assets_revision
    ? computeFrozenCatalogRevision(applied.shared_assets_revision, finalAssets)
    : "";
  if (finalAssets.length > 0 && effectiveRevision) {
    await upsertSharedAssetFrozenCatalog(db, input.projectId, effectiveRevision, finalAssets);
  }
  const { compactAssets, catalogRef, catalogSummary } = buildCompactSnapshotSharedAssets(finalAssets, effectiveRevision);
  return {
    ...applied,
    ...(effectiveRevision ? { shared_assets_revision: effectiveRevision } : {}),
    shared_assets: compactAssets,
    shared_assets_catalog_ref: catalogRef,
    shared_assets_catalog_summary: catalogSummary,
  };
}

export function sharedAssetDeliveryEffectId(versionId: string, retrySuffix?: number): string {
  const base = `${SHARED_ASSET_DELIVER_EFFECT_KIND}:${versionId.toLowerCase()}`;
  return retrySuffix && retrySuffix > 0 ? `${base}:r${retrySuffix}` : base;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function isConfirmedDeliveredEffectRow(row: {
  status?: unknown;
  settlement_json?: unknown;
}): boolean {
  if (row.status !== "settled") return false;
  const settlement = asRecord(row.settlement_json);
  return settlement.outcome === "delivered" && settlement.external_effect !== false;
}

export function isConfirmedNotDeliveredEffectRow(row: {
  status?: unknown;
  settlement_json?: unknown;
}): boolean {
  if (row.status !== "settled") return false;
  const settlement = asRecord(row.settlement_json);
  return settlement.outcome === "not_delivered" && settlement.external_effect === false;
}

/** 读取指定 Attempt 已确认交付（`status='settled'` 且 `outcome='delivered'`）的共享资产版本集合。 */
export async function listSettledDeliveredSharedAssets(
  db: typeof sql,
  jobId: string,
  attemptId: string,
): Promise<Map<string, SettledDeliveredSharedAsset>> {
  const rows = await db`
    SELECT effect_id, resource_identity_json, settlement_json
      FROM job_attempt_effects
     WHERE job_id = ${jobId}
       AND attempt_id = ${attemptId}
       AND effect_kind = ${SHARED_ASSET_DELIVER_EFFECT_KIND}
       AND status = 'settled'
       AND settlement_json->>'outcome' = 'delivered'
       AND settlement_json->'external_effect' IS DISTINCT FROM 'false'::jsonb`;
  const result = new Map<string, SettledDeliveredSharedAsset>();
  for (const row of rows) {
    const resource = asRecord(row.resource_identity_json);
    const settlement = asRecord(row.settlement_json);
    const versionId = typeof resource.version_id === "string" ? resource.version_id : "";
    const sha = typeof resource.content_sha256 === "string" ? resource.content_sha256 : "";
    const readPath = typeof settlement.read_path === "string"
      ? settlement.read_path
      : typeof resource.mount_path === "string"
        ? resource.mount_path
        : "";
    if (!versionId || !readPath) continue;
    result.set(versionId, {
      version_id: versionId,
      content_sha256: sha,
      read_path: readPath,
      volume_generation: typeof resource.volume_generation === "string" ? resource.volume_generation : null,
      effect_id: String(row.effect_id),
      bytes: Number(settlement.delivered_bytes ?? resource.bytes ?? 0),
    });
  }
  return result;
}

/** 读取指定 Attempt 冻结在 `provision` 效果上的卷代际与分配回执。 */
export async function readAttemptSharedAssetsVolumeBinding(
  db: typeof sql,
  jobId: string,
  attemptId: string,
): Promise<{ volumeName: string | null; generation: string | null; allocationReceipt: string | null }> {
  const [row] = await db`
    SELECT resource_identity_json
      FROM job_attempt_effects
     WHERE job_id = ${jobId}
       AND attempt_id = ${attemptId}
       AND effect_kind = 'provision'
     ORDER BY created_at DESC
     LIMIT 1`;
  const identity = asRecord(row?.resource_identity_json);
  return {
    volumeName: typeof identity.shared_assets_volume_name === "string" ? identity.shared_assets_volume_name : null,
    generation: typeof identity.shared_assets_generation === "string" ? identity.shared_assets_generation : null,
    allocationReceipt: typeof identity.shared_assets_allocation_receipt === "string" ? identity.shared_assets_allocation_receipt : null,
  };
}

export interface LiveDeliveryAccessCheckResult {
  ok: true;
  blobUri: string;
  bytes: number;
  sha256: string;
  observedGeneration: string | null;
}

export interface LiveDeliveryAccessDenied {
  ok: false;
  reason: PrePublishDenialReason;
}

/**
 * 实时复核共享资产交付资格（不依赖快照 `blob_uri`，不要求版本仍为 `current_version`）：
 * - Job 状态与租约有效、Attempt 仍 `active` 且未取消；
 * - 若提供预期卷代际，核验与本 Attempt 已登记卷代际一致；
 * - 资产状态为 `active`，版本归属与 `content_sha256` 匹配，平台策略/项目归属/Finding 归属仍获授权；
 * - 从 `shared_asset_blobs` 解析权威 `blob_uri`。
 */
export async function verifyLiveSharedAssetDeliveryAccess(
  db: typeof sql,
  input: {
    jobId: string;
    attemptId: string;
    projectId: string;
    expectedJobStatus: "provisioning" | "running";
    expectedVolumeGeneration?: string | null;
    candidate: SharedAssetSelection;
  },
): Promise<LiveDeliveryAccessCheckResult | LiveDeliveryAccessDenied> {
  const [state] = await db`
    SELECT j.status AS job_status,
           (j.lease_expires_at IS NULL OR j.lease_expires_at > clock_timestamp()) AS leased,
           a.status AS attempt_status,
           a.cancel_requested,
           p_eff.resource_identity_json->>'shared_assets_generation' AS recorded_generation
      FROM jobs j
      JOIN job_attempts a ON a.job_id = j.id AND a.id = ${input.attemptId}
      LEFT JOIN LATERAL (
        SELECT resource_identity_json
          FROM job_attempt_effects
         WHERE job_id = j.id AND attempt_id = a.id AND effect_kind = 'provision'
         ORDER BY created_at DESC
         LIMIT 1
      ) p_eff ON true
     WHERE j.id = ${input.jobId} AND j.project_id = ${input.projectId}`;
  if (!state) return { ok: false, reason: "unauthorized" };
  if (state.cancel_requested === true || state.attempt_status !== "active") return { ok: false, reason: "cancelled" };
  if (state.job_status !== input.expectedJobStatus) return { ok: false, reason: "cancelled" };
  if (state.leased !== true) return { ok: false, reason: "lease_expired" };

  const recordedGeneration = typeof state.recorded_generation === "string" && UUID_RE.test(state.recorded_generation)
    ? state.recorded_generation.toLowerCase()
    : null;
  if (input.expectedVolumeGeneration) {
    // running 阶段必须已登记明确的 provision 卷代际；缺失或不一致一律 fail closed。
    if (input.expectedJobStatus === "running" && recordedGeneration === null) {
      return { ok: false, reason: "generation_mismatch" };
    }
    if (recordedGeneration !== null && recordedGeneration !== input.expectedVolumeGeneration.toLowerCase()) {
      return { ok: false, reason: "generation_mismatch" };
    }
  }

  const [assetRow] = await db`
    SELECT a.id AS asset_id,
           a.scope_type,
           a.project_id,
           a.finding_id,
           a.status AS asset_status,
           v.id AS version_id,
           v.content_sha256,
           v.bytes,
           b.blob_uri,
           COALESCE(p.platform_enabled, false) AS platform_enabled,
           (a.scope_type <> 'finding' OR EXISTS (
             SELECT 1 FROM findings f WHERE f.id = a.finding_id AND f.project_id = ${input.projectId}
           )) AS finding_valid
      FROM shared_asset_versions v
      JOIN shared_assets a ON a.id = v.asset_id
      JOIN shared_asset_blobs b ON b.content_sha256 = v.content_sha256
      LEFT JOIN shared_asset_project_policies p ON p.project_id = ${input.projectId}
     WHERE v.id = ${input.candidate.version_id}
       AND a.id = ${input.candidate.asset_id}`;
  if (!assetRow) return { ok: false, reason: "revoked" };

  // 先判授权归属，再看资产状态，避免越权方借状态码探知存在性。
  const scopeType = String(assetRow.scope_type);
  const authorized =
    (scopeType === "project" && assetRow.project_id === input.projectId)
    || (scopeType === "platform" && assetRow.platform_enabled === true)
    || (
      scopeType === "finding"
      && assetRow.project_id === input.projectId
      && assetRow.finding_id === input.candidate.finding_id
      && assetRow.finding_valid === true
    );
  if (!authorized) return { ok: false, reason: "revoked" };
  if (assetRow.asset_status === "quarantined") return { ok: false, reason: "quarantined" };
  if (assetRow.asset_status === "archived") return { ok: false, reason: "archived" };
  if (assetRow.asset_status !== "active") return { ok: false, reason: "revoked" };
  if (
    String(assetRow.content_sha256) !== input.candidate.sha256
    || Number(assetRow.bytes) !== input.candidate.bytes
  ) {
    return { ok: false, reason: "revoked" };
  }

  return {
    ok: true,
    blobUri: String(assetRow.blob_uri),
    bytes: Number(assetRow.bytes),
    sha256: String(assetRow.content_sha256),
    observedGeneration: recordedGeneration ?? input.expectedVolumeGeneration?.toLowerCase() ?? null,
  };
}

/**
 * 批量实时复核冻结候选集的当前可见与可交付资格（用于 `list_shared_assets` 隐藏已撤权/隔离/归档/禁用平台策略资产，
 * 避免向 Agent 泄露撤权或隔离状态；不要求版本仍为 `current_version`）。
 */
export async function listLiveDeliverableSharedAssetVersionIds(
  db: typeof sql,
  projectId: string,
  candidates: readonly SharedAssetSelection[],
): Promise<Set<string>> {
  const versionIds = candidates
    .map((candidate) => candidate.version_id)
    .filter((id): id is string => typeof id === "string" && UUID_RE.test(id));
  if (versionIds.length === 0) return new Set();
  const byVersion = new Map(candidates.map((candidate) => [candidate.version_id, candidate]));
  const rows = await db`
    SELECT a.id AS asset_id,
           a.scope_type,
           a.project_id,
           a.finding_id,
           a.status AS asset_status,
           v.id AS version_id,
           v.content_sha256,
           v.bytes,
           COALESCE(p.platform_enabled, false) AS platform_enabled,
           (a.scope_type <> 'finding' OR EXISTS (
             SELECT 1 FROM findings f WHERE f.id = a.finding_id AND f.project_id = ${projectId}
           )) AS finding_valid
      FROM shared_asset_versions v
      JOIN shared_assets a ON a.id = v.asset_id
      LEFT JOIN shared_asset_project_policies p ON p.project_id = ${projectId}
     WHERE v.id = ANY(${versionIds}::uuid[])`;
  const allowed = new Set<string>();
  for (const row of rows) {
    const versionId = String(row.version_id ?? "");
    const candidate = byVersion.get(versionId);
    if (!candidate) continue;
    if (String(row.asset_id ?? "") !== candidate.asset_id) continue;
    if (String(row.asset_status ?? "") !== "active") continue;
    if (String(row.content_sha256 ?? "") !== candidate.sha256 || Number(row.bytes) !== candidate.bytes) continue;
    const scopeType = String(row.scope_type ?? "");
    const authorized =
      (scopeType === "project" && row.project_id === projectId)
      || (scopeType === "platform" && row.platform_enabled === true)
      || (
        scopeType === "finding"
        && row.project_id === projectId
        && row.finding_id === candidate.finding_id
        && row.finding_valid === true
      );
    if (authorized) allowed.add(versionId);
  }
  return allowed;
}

interface AttemptQuotaUsage {
  usedFiles: number;
  usedBytes: number;
  inFlightCount: number;
}

interface DeliveryEffectRow {
  id: string;
  attempt_id: string;
  job_id: string;
  effect_id: string;
  status: string;
  resource_identity_json: Record<string, unknown>;
  intent_json: Record<string, unknown>;
  settlement_json: Record<string, unknown>;
}

function normalizeEffectRow(raw: Record<string, unknown>): DeliveryEffectRow {
  return {
    id: String(raw.id),
    attempt_id: String(raw.attempt_id),
    job_id: String(raw.job_id),
    effect_id: String(raw.effect_id),
    status: String(raw.status),
    resource_identity_json: asRecord(raw.resource_identity_json),
    intent_json: asRecord(raw.intent_json),
    settlement_json: asRecord(raw.settlement_json),
  };
}

function intentOwnsIdempotencyKey(intent: Record<string, unknown>, key: string): boolean {
  if (intent.idempotency_key === key) return true;
  if (Array.isArray(intent.idempotency_keys) && intent.idempotency_keys.includes(key)) return true;
  return false;
}

function summarizeAttemptQuotaUsage(rows: readonly DeliveryEffectRow[]): AttemptQuotaUsage {
  let usedFiles = 0;
  let usedBytes = 0;
  let inFlightCount = 0;
  for (const row of rows) {
    if (row.status === "effect_pending") {
      usedFiles += 1;
      inFlightCount += 1;
      usedBytes += Number(row.intent_json.reserved_bytes ?? row.resource_identity_json.bytes ?? 0);
      continue;
    }
    if (row.status === "unknown") {
      usedFiles += 1;
      usedBytes += Number(row.intent_json.reserved_bytes ?? row.resource_identity_json.bytes ?? 0);
      continue;
    }
    if (isConfirmedDeliveredEffectRow(row)) {
      usedFiles += 1;
      usedBytes += Number(
        row.settlement_json.counted_bytes
        ?? row.settlement_json.delivered_bytes
        ?? row.intent_json.reserved_bytes
        ?? row.resource_identity_json.bytes
        ?? 0,
      );
    }
  }
  return { usedFiles, usedBytes, inFlightCount };
}

function buildDeliveredResponse(
  row: DeliveryEffectRow,
  alreadyDelivered: boolean,
  reconciled: boolean,
): SharedAssetDeliverySuccess {
  const readPath = String(row.settlement_json.read_path ?? row.resource_identity_json.mount_path ?? "");
  const bytes = Number(row.settlement_json.delivered_bytes ?? row.resource_identity_json.bytes ?? 0);
  const countedBytes = alreadyDelivered ? 0 : Number(row.settlement_json.counted_bytes ?? bytes);
  return {
    accepted: true,
    operation: REQUEST_SHARED_ASSET_OPERATION,
    status: "delivered",
    effect_id: row.effect_id,
    version_id: String(row.resource_identity_json.version_id ?? ""),
    content_sha256: String(row.resource_identity_json.content_sha256 ?? ""),
    bytes,
    counted_bytes: countedBytes,
    already_delivered: alreadyDelivered,
    read_path: readPath,
    mount_path: readPath,
    volume_generation: String(row.resource_identity_json.volume_generation ?? ""),
    reconciled,
  };
}

/**
 * 准备阶段：为初始必需共享资产登记 `job_attempt_effects`（`effect_pending`），
 * 校验实时权限与额度并解析权威 `blob_uri`；超限或不可用一律 fail closed（不静默截断必需输入）。
 */
export async function reserveInitialSharedAssetDeliveries(input: {
  db?: typeof sql;
  jobId: string;
  attemptId: string;
  projectId: string;
  volumeGeneration: string;
  assets: readonly SharedAssetSelection[];
  quotas?: SharedAssetDeliveryQuotas;
}): Promise<Array<{ asset: SharedAssetSelection; blobUri: string; relativePath: string; effectId: string }>> {
  const db = input.db ?? sql;
  const quotas = input.quotas ?? defaultSharedAssetDeliveryQuotas();
  if (input.assets.length === 0) return [];

  let totalBytes = 0;
  if (input.assets.length > quotas.maxJobDeliveredFiles) {
    throw new Error(
      `shared_asset_initial_quota_exceeded: 必需共享资产数量（${input.assets.length}）超过单 Attempt 上限 ${quotas.maxJobDeliveredFiles}，拒绝静默截断。`,
    );
  }
  const verified: Array<{ asset: SharedAssetSelection; blobUri: string; relativePath: string; effectId: string }> = [];
  for (const asset of input.assets) {
    if (asset.bytes > quotas.maxFileBytes) {
      throw new Error(
        `shared_asset_initial_quota_exceeded: 必需共享资产 ${asset.version_id} 字节数（${asset.bytes}）超过单文件上限 ${quotas.maxFileBytes}，拒绝静默截断。`,
      );
    }
    totalBytes += asset.bytes;
    if (totalBytes > quotas.maxJobDeliveredBytes) {
      throw new Error(
        `shared_asset_initial_quota_exceeded: 必需共享资产累计字节（${totalBytes}）超过单 Attempt 上限 ${quotas.maxJobDeliveredBytes}，拒绝静默截断。`,
      );
    }
    const access = await verifyLiveSharedAssetDeliveryAccess(db, {
      jobId: input.jobId,
      attemptId: input.attemptId,
      projectId: input.projectId,
      expectedJobStatus: "provisioning",
      expectedVolumeGeneration: input.volumeGeneration,
      candidate: asset,
    });
    if (!access.ok) {
      throw new Error(`shared_asset_initial_unavailable: 必需共享资产 ${asset.version_id} 当前不可交付（${access.reason}）。`);
    }
    verified.push({
      asset,
      blobUri: access.blobUri,
      relativePath: relativePathForSharedAssetMountPath(asset.mount_path),
      effectId: sharedAssetDeliveryEffectId(asset.version_id),
    });
  }

  await db.begin(async (transaction) => {
    const tx = transaction as unknown as typeof sql;
    const [attempt] = await tx`
      SELECT a.id, a.status, a.cancel_requested
        FROM job_attempts a
       WHERE a.id = ${input.attemptId} AND a.job_id = ${input.jobId}
       FOR NO KEY UPDATE OF a`;
    if (!attempt || attempt.status !== "active" || attempt.cancel_requested === true) {
      throw new Error("shared_asset_initial_attempt_inactive");
    }
    for (const item of verified) {
      await tx`
        INSERT INTO job_attempt_effects ${tx({
          attempt_id: input.attemptId,
          job_id: input.jobId,
          effect_id: item.effectId,
          effect_kind: SHARED_ASSET_DELIVER_EFFECT_KIND,
          step: 1,
          replay_policy: "never",
          status: "effect_pending",
          input_digest: item.asset.sha256,
          resource_identity_json: {
            job_id: input.jobId,
            attempt_id: input.attemptId,
            volume_generation: input.volumeGeneration,
            asset_id: item.asset.asset_id,
            version_id: item.asset.version_id,
            content_sha256: item.asset.sha256,
            bytes: item.asset.bytes,
            relative_path: item.relativePath,
            mount_path: item.asset.mount_path,
          } as never,
          intent_json: {
            trigger: "initial_required",
            reserved_bytes: item.asset.bytes,
            reserved_files: 1,
          } as never,
          effect_started_at: new Date(),
        })}
        ON CONFLICT (attempt_id, effect_id) DO NOTHING`;
    }
  });

  return verified;
}

/** 准备阶段卷物化并确认发布子树可见后，将初始必需交付结算为 `settled` (`outcome='delivered'`)。 */
export async function settleInitialSharedAssetDeliveries(input: {
  db?: typeof sql;
  jobId: string;
  attemptId: string;
  volumeGeneration: string;
  items: ReadonlyArray<{ asset: SharedAssetSelection; effectId: string }>;
  outcome: "delivered" | "not_delivered" | "unknown";
  reason?: string;
}): Promise<void> {
  const db = input.db ?? sql;
  if (input.items.length === 0) return;
  await db.begin(async (transaction) => {
    const tx = transaction as unknown as typeof sql;
    for (const item of input.items) {
      if (input.outcome === "delivered") {
        const settlement = {
          outcome: "delivered",
          external_effect: true,
          delivered_bytes: item.asset.bytes,
          counted_bytes: item.asset.bytes,
          read_path: item.asset.mount_path,
          volume_generation: input.volumeGeneration,
          version_id: item.asset.version_id,
          content_sha256: item.asset.sha256,
          reconciled: false,
        };
        await tx`
          UPDATE job_attempt_effects
             SET status = 'settled',
                 settlement_json = ${tx.json(settlement as never)},
                 error = NULL,
                 settled_at = now(),
                 updated_at = now()
           WHERE attempt_id = ${input.attemptId}
             AND effect_id = ${item.effectId}
             AND status = 'effect_pending'`;
        await recordSharedAssetUsage(tx, {
          assetId: item.asset.asset_id,
          versionId: item.asset.version_id,
          projectId: item.asset.project_id,
          jobId: input.jobId,
          attemptId: input.attemptId,
          kind: "delivered",
          result: "ok",
          actorId: "scheduler",
          detail: { initial_delivery: true, effect_id: item.effectId },
        });
      } else if (input.outcome === "not_delivered") {
        const settlement = {
          outcome: "not_delivered",
          external_effect: false,
          counted_bytes: 0,
          reason: input.reason ?? "prepare_failed_before_publish",
        };
        await tx`
          UPDATE job_attempt_effects
             SET status = 'settled',
                 settlement_json = ${tx.json(settlement as never)},
                 error = ${input.reason ?? "prepare_failed_before_publish"},
                 settled_at = now(),
                 updated_at = now()
           WHERE attempt_id = ${input.attemptId}
             AND effect_id = ${item.effectId}
             AND status = 'effect_pending'`;
      } else {
        const settlement = {
          outcome: "unknown",
          auto_replay_allowed: false,
          reason: input.reason ?? "prepare_outcome_unknown",
        };
        await tx`
          UPDATE job_attempt_effects
             SET status = 'unknown',
                 settlement_json = ${tx.json(settlement as never)},
                 error = ${input.reason ?? "prepare_outcome_unknown"},
                 settled_at = now(),
                 updated_at = now()
           WHERE attempt_id = ${input.attemptId}
             AND effect_id = ${item.effectId}
             AND status = 'effect_pending'`;
      }
    }
  });
}

/**
 * 对未确认的 `effect_pending` / `unknown` 共享资产交付执行只读对账（`reconcilePendingPublish`）。
 * 严禁自动重放：仅在运行时只读核实完全匹配时结算为 `delivered`，证据不足一律保持 `unknown`。
 */
export async function reconcileSharedAssetDeliveryEffect(input: {
  db?: typeof sql;
  effectRow: DeliveryEffectRow;
  runtime: SharedAssetDeliveryRuntime;
  allocationReceipt?: string;
  attemptActive?: boolean;
}): Promise<
  | { outcome: "delivered"; row: DeliveryEffectRow }
  | { outcome: "not_delivered"; row: DeliveryEffectRow }
  | { outcome: "unknown"; row: DeliveryEffectRow; reconcileResult: ReconcilePendingPublishResult }
> {
  const db = input.db ?? sql;
  const { effectRow } = input;
  const resource = effectRow.resource_identity_json;
  const volumeGeneration = String(resource.volume_generation ?? "");
  const versionId = String(resource.version_id ?? "");
  const sha256 = String(resource.content_sha256 ?? "");
  const bytes = Number(resource.bytes ?? effectRow.intent_json.reserved_bytes ?? 0);
  const relativePath = String(resource.relative_path ?? "");

  const reconciled = await input.runtime.reconcile({
    jobId: effectRow.job_id,
    attemptId: effectRow.attempt_id,
    generation: volumeGeneration,
    allocationReceipt: input.allocationReceipt,
    versionId,
    relativePath,
    expectedSha256: sha256,
    expectedByteLength: bytes,
  });

  if (reconciled.status === "visible_verified" && reconciled.canSettleDelivered) {
    const settlement = {
      outcome: "delivered",
      external_effect: true,
      delivered_bytes: reconciled.observedByteLength,
      counted_bytes: reconciled.observedByteLength,
      read_path: reconciled.guestReadPath,
      volume_generation: reconciled.volumeGeneration,
      version_id: reconciled.versionId,
      content_sha256: reconciled.observedSha256,
      reconciled: true,
      reconciled_by: "reconcile_pending_publish",
    };
    const [updated] = await db`
      UPDATE job_attempt_effects
         SET status = 'settled',
             settlement_json = ${db.json(settlement as never)},
             error = NULL,
             settled_at = now(),
             updated_at = now()
       WHERE id = ${effectRow.id}
         AND status IN ('effect_pending', 'unknown')
       RETURNING *`;
    if (UUID_RE.test(effectRow.job_id) && UUID_RE.test(reconciled.versionId) && SHA256_RE.test(reconciled.observedSha256)) {
      await db`
        INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
        VALUES (${effectRow.job_id}, ${reconciled.versionId}, ${reconciled.guestReadPath}, ${reconciled.observedSha256})
        ON CONFLICT DO NOTHING`;
    }
    return {
      outcome: "delivered",
      row: updated ? normalizeEffectRow(updated as Record<string, unknown>) : { ...effectRow, status: "settled", settlement_json: settlement },
    };
  }

  // 仅在卷本身已权威证实不存在，或 Attempt 已非活跃不可能再写入时，才允许把 target_absent 结算为 not_delivered。
  if (
    reconciled.status === "not_visible"
    && (reconciled.reason === "volume_absent" || input.attemptActive === false)
  ) {
    const settlement = {
      outcome: "not_delivered",
      external_effect: false,
      counted_bytes: 0,
      reason: reconciled.reason,
      reconciled: true,
      reconciled_by: "reconcile_pending_publish",
    };
    const [updated] = await db`
      UPDATE job_attempt_effects
         SET status = 'settled',
             settlement_json = ${db.json(settlement as never)},
             error = ${reconciled.reason},
             settled_at = now(),
             updated_at = now()
       WHERE id = ${effectRow.id}
         AND status IN ('effect_pending', 'unknown')
       RETURNING *`;
    return {
      outcome: "not_delivered",
      row: updated ? normalizeEffectRow(updated as Record<string, unknown>) : { ...effectRow, status: "settled", settlement_json: settlement },
    };
  }

  const unknownSettlement = {
    outcome: "unknown",
    auto_replay_allowed: false,
    reconcile_status: reconciled.status,
    reconcile_reason: reconciled.reason,
    reconciled_by: "reconcile_pending_publish",
  };
  const [updated] = await db`
    UPDATE job_attempt_effects
       SET status = 'unknown',
           settlement_json = settlement_json || ${db.json(unknownSettlement as never)},
           error = ${`reconcile_${reconciled.status}:${reconciled.reason}`},
           settled_at = COALESCE(settled_at, now()),
           updated_at = now()
     WHERE id = ${effectRow.id}
       AND status IN ('effect_pending', 'unknown')
     RETURNING *`;
  return {
    outcome: "unknown",
    row: updated ? normalizeEffectRow(updated as Record<string, unknown>) : { ...effectRow, status: "unknown", settlement_json: unknownSettlement },
    reconcileResult: reconciled,
  };
}

function rejectDelivery(rejection: SharedAssetDeliveryFailure): never {
  throw new SharedAssetDeliveryRejectionError(rejection);
}

/**
 * `request_shared_asset` 完整受控交付处理器（三层校验 + Attempt 幂等去重 + 原子额度预留 + 禁自动重放对账）。
 */
export async function executeRequestSharedAsset(deps: {
  db?: typeof sql;
  jobId: string;
  jobType?: string | null;
  attemptId: string;
  projectId: string;
  snapshot: AgentRuntimeSnapshot;
  volumeGeneration: string | null;
  allocationReceipt?: string;
  runtime: SharedAssetDeliveryRuntime | null;
  materializeBlob: (blobUri: string) => Promise<string>;
  quotas?: SharedAssetDeliveryQuotas;
  inFlight?: Map<string, Promise<SharedAssetDeliverySuccess>>;
}, input: {
  rawPayload: unknown;
  idempotencyKey: string | null | undefined;
}): Promise<SharedAssetDeliverySuccess> {
  const db = deps.db ?? sql;
  const quotas = deps.quotas ?? defaultSharedAssetDeliveryQuotas();

  if (!canSnapshotRequestSharedAssets(deps.snapshot, deps.jobType)) {
    rejectDelivery({
      statusCode: 409,
      errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetRequestForbidden,
      message: "当前作业类型或隔离策略禁止按需补取共享资产原件。",
      retryable: false,
      category: "permanent_failure",
      next_action: "停止调用 request_shared_asset；仅使用当前已获准的目录或初始输入继续工作。",
    });
  }

  const key = input.idempotencyKey;
  if (!key || !UUID_RE.test(key)) {
    rejectDelivery({
      statusCode: 409,
      errorCode: "IDEMPOTENCY_KEY_REQUIRED",
      message: "request_shared_asset 必须携带规范 UUID Idempotency-Key。",
      retryable: false,
      category: "permanent_failure",
    });
  }

  const parsed = RequestSharedAssetPayload.safeParse(input.rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? issue.path.join(".") : undefined;
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      `request_shared_asset 参数不符合严格契约：${issue?.message ?? "输入非法"}`,
      path,
    );
  }
  const proposal = parsed.data;

  // 第一步：冻结候选清单查找（兼容新外置目录与旧内联快照；未命中一律统一脱敏返回）。
  let candidates: SharedAssetSelection[];
  try {
    candidates = await hydrateSnapshotSharedAssets(db, deps.projectId, deps.snapshot) as SharedAssetSelection[];
  } catch (err) {
    if (err instanceof SharedAssetFrozenCatalogUnavailableError) {
      rejectDelivery({
        statusCode: 503,
        errorCode: "shared_asset_frozen_catalog_unavailable",
        message: "本作业的冻结共享资产目录暂不可用，禁止回退读取实时目录。",
        retryable: true,
        category: "transient_retryable",
      });
    }
    throw err;
  }
  const candidate = candidates.find((item) => item.version_id === proposal.version_id);
  if (!candidate) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidSharedAssetRef,
      "提交的 version_id 不在本作业的冻结候选清单中。请重新调用 list_shared_assets 查看当前清单，成对提交同一条记录的 version_id 与 content_sha256。",
      "version_id",
      { expected: { kind: "frozen_candidate_pair", fields: ["version_id", "content_sha256"] } },
    );
  }

  // 第二步：先重验实时授权与状态，再比较 content_sha256，防止已撤权/隔离资产通过哈希对比泄露状态。
  const preCheck = await verifyLiveSharedAssetDeliveryAccess(db, {
    jobId: deps.jobId,
    attemptId: deps.attemptId,
    projectId: deps.projectId,
    expectedJobStatus: "running",
    expectedVolumeGeneration: deps.volumeGeneration,
    candidate,
  });
  if (!preCheck.ok) {
    if (preCheck.reason === "cancelled" || preCheck.reason === "lease_expired" || preCheck.reason === "generation_mismatch") {
      rejectDelivery({
        statusCode: 409,
        errorCode: CONTROL_INPUT_ERROR_CODES.jobNotRunning,
        message: "当前作业、Attempt 租约或共享资产卷代际已失效，停止补取。",
        retryable: false,
        category: "permanent_failure",
      });
    }
    rejectDelivery({
      statusCode: 409,
      errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetUnavailable,
      message: "目标共享资产当前不可用或已超出本作业当前授权范围，本次补取已拒绝。",
      retryable: false,
      category: "permanent_failure",
      next_action: "该共享资产当前不可获取；请基于其他已获授权资料继续任务，不要重复请求该版本。",
    });
  }

  if (proposal.content_sha256 !== candidate.sha256) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.sharedAssetSha256Mismatch,
      "提交的 version_id 与 content_sha256 不一致。请重新调用 list_shared_assets 查看本次清单，使用同一条记录里的 version_id 和 content_sha256 再提交。",
      "content_sha256",
      { expected: { kind: "paired_content_sha256", format: "64-char lowercase hex" } },
    );
  }

  if (!deps.runtime || !deps.volumeGeneration || !UUID_RE.test(deps.volumeGeneration)) {
    rejectDelivery({
      statusCode: 409,
      errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetOnDemandUnsupported,
      message: "当前运行时未证实按需发布子树隔离能力，拒绝开启动态补取（不回退全量预挂载或可写工作区）。",
      retryable: false,
      category: "permanent_failure",
    });
  }
  const runtime = deps.runtime;
  const volumeGeneration = deps.volumeGeneration.toLowerCase();
  const relativePath = relativePathForSharedAssetMountPath(candidate.mount_path);

  // 第三步：锁 Attempt 事务——校验 Idempotency-Key 冲突、同 Attempt 同版本去重、原子额度预留并登记 effect_pending。
  type AdmissionDecision =
    | { kind: "already_delivered"; row: DeliveryEffectRow }
    | { kind: "join_or_reconcile"; row: DeliveryEffectRow }
    | { kind: "execute_new"; row: DeliveryEffectRow };

  const admission = await db.begin(async (transaction): Promise<AdmissionDecision> => {
    const tx = transaction as unknown as typeof sql;
    const [attempt] = await tx`
      SELECT a.id, a.status, a.cancel_requested, j.status AS job_status,
             (j.lease_expires_at IS NULL OR j.lease_expires_at > clock_timestamp()) AS leased
        FROM job_attempts a
        JOIN jobs j ON j.id = a.job_id
       WHERE a.id = ${deps.attemptId} AND a.job_id = ${deps.jobId}
       FOR NO KEY UPDATE OF a`;
    if (!attempt || attempt.status !== "active" || attempt.cancel_requested === true || attempt.job_status !== "running" || attempt.leased !== true) {
      rejectDelivery({
        statusCode: 409,
        errorCode: CONTROL_INPUT_ERROR_CODES.jobNotRunning,
        message: "当前作业或 Attempt 已非活跃状态，停止补取。",
        retryable: false,
        category: "permanent_failure",
      });
    }

    const existingRows = (await tx`
      SELECT id, attempt_id, job_id, effect_id, status, resource_identity_json, intent_json, settlement_json
        FROM job_attempt_effects
       WHERE attempt_id = ${deps.attemptId}
         AND effect_kind = ${SHARED_ASSET_DELIVER_EFFECT_KIND}
       ORDER BY created_at ASC`)
      .map((raw) => normalizeEffectRow(raw as Record<string, unknown>));

    // 1) 同 Idempotency-Key 检查（改载荷一律 409 IDEMPOTENCY_KEY_CONFLICT）
    const byKey = existingRows.find((row) => intentOwnsIdempotencyKey(row.intent_json, key));
    if (byKey) {
      if (
        byKey.resource_identity_json.version_id !== candidate.version_id
        || byKey.resource_identity_json.content_sha256 !== candidate.sha256
      ) {
        rejectDelivery({
          statusCode: 409,
          errorCode: "IDEMPOTENCY_KEY_CONFLICT",
          message: "该 Idempotency-Key 已用于不同的共享资产请求参数。",
          retryable: false,
          category: "permanent_failure",
        });
      }
      if (isConfirmedDeliveredEffectRow(byKey)) return { kind: "already_delivered", row: byKey };
      if (byKey.status === "effect_pending" || byKey.status === "unknown") {
        return { kind: "join_or_reconcile", row: byKey };
      }
    }

    // 2) 同 Attempt 同版本去重（已交付 / 在途 / 未知均合并到同一效果，绝不重复建行或双倍扣额）
    const forVersion = existingRows.filter((row) => row.resource_identity_json.version_id === candidate.version_id);
    const delivered = forVersion.find((row) => isConfirmedDeliveredEffectRow(row));
    if (delivered) {
      const keys = Array.isArray(delivered.intent_json.idempotency_keys)
        ? delivered.intent_json.idempotency_keys.filter((v): v is string => typeof v === "string")
        : [];
      if (!keys.includes(key) && keys.length < MAX_RECORDED_IDEMPOTENCY_KEYS) {
        const nextIntent = { ...delivered.intent_json, idempotency_keys: [...keys, key] };
        await tx`
          UPDATE job_attempt_effects
             SET intent_json = ${tx.json(nextIntent as never)}, updated_at = now()
           WHERE id = ${delivered.id}`;
      }
      return { kind: "already_delivered", row: delivered };
    }
    const activeOrUnknown = forVersion.find((row) => row.status === "effect_pending" || row.status === "unknown");
    if (activeOrUnknown) {
      const keys = Array.isArray(activeOrUnknown.intent_json.idempotency_keys)
        ? activeOrUnknown.intent_json.idempotency_keys.filter((v): v is string => typeof v === "string")
        : [];
      if (!keys.includes(key) && keys.length < MAX_RECORDED_IDEMPOTENCY_KEYS) {
        const nextIntent = { ...activeOrUnknown.intent_json, idempotency_keys: [...keys, key] };
        await tx`
          UPDATE job_attempt_effects
             SET intent_json = ${tx.json(nextIntent as never)}, updated_at = now()
           WHERE id = ${activeOrUnknown.id}`;
      }
      return { kind: "join_or_reconcile", row: activeOrUnknown };
    }

    // 3) 原子额度预留校验（单文件、文件数、累计字节、并发数）
    const usage = summarizeAttemptQuotaUsage(existingRows);
    if (candidate.bytes > quotas.maxFileBytes) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryQuotaExceeded,
        `目标共享资产大小（${candidate.bytes} 字节）超过单文件交付上限 ${quotas.maxFileBytes} 字节。`,
        "version_id",
        { limit: quotas.maxFileBytes, bytes_left: Math.max(0, quotas.maxJobDeliveredBytes - usage.usedBytes) },
      );
    }
    if (usage.usedFiles + 1 > quotas.maxJobDeliveredFiles) {
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryQuotaExceeded,
        `本 Attempt 已达共享资产交付数量上限（${quotas.maxJobDeliveredFiles} 份）；本次拒绝不终止 Job。`,
        "version_id",
        {
          limit: quotas.maxJobDeliveredFiles,
          remaining: 0,
          files_left: 0,
          bytes_left: Math.max(0, quotas.maxJobDeliveredBytes - usage.usedBytes),
        },
      );
    }
    if (usage.usedBytes + candidate.bytes > quotas.maxJobDeliveredBytes) {
      const bytesLeft = Math.max(0, quotas.maxJobDeliveredBytes - usage.usedBytes);
      throw new ControlInputError(
        CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryQuotaExceeded,
        `本 Attempt 剩余共享资产交付字节额度不足（剩余 ${bytesLeft} 字节，需要 ${candidate.bytes} 字节）；本次拒绝不终止 Job。`,
        "version_id",
        {
          limit: quotas.maxJobDeliveredBytes,
          remaining: bytesLeft,
          files_left: Math.max(0, quotas.maxJobDeliveredFiles - usage.usedFiles),
          bytes_left: bytesLeft,
        },
      );
    }
    if (usage.inFlightCount >= quotas.maxConcurrentDeliveriesPerJob) {
      rejectDelivery({
        statusCode: 422,
        errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryQuotaExceeded,
        message: `本 Attempt 在途共享资产交付数已达并发上限（${quotas.maxConcurrentDeliveriesPerJob}）；请等待在途请求完成后再试。`,
        retryable: true,
        category: "transient_retryable",
        details: { limit: quotas.maxConcurrentDeliveriesPerJob, remaining: 0 },
      });
    }

    const priorNotDeliveredCount = forVersion.filter((row) => isConfirmedNotDeliveredEffectRow(row)).length;
    const effectId = sharedAssetDeliveryEffectId(candidate.version_id, priorNotDeliveredCount);
    const [inserted] = await tx`
      INSERT INTO job_attempt_effects ${tx({
        attempt_id: deps.attemptId,
        job_id: deps.jobId,
        effect_id: effectId,
        effect_kind: SHARED_ASSET_DELIVER_EFFECT_KIND,
        step: 1,
        replay_policy: "never",
        status: "effect_pending",
        input_digest: candidate.sha256,
        resource_identity_json: {
          job_id: deps.jobId,
          attempt_id: deps.attemptId,
          volume_generation: volumeGeneration,
          asset_id: candidate.asset_id,
          version_id: candidate.version_id,
          content_sha256: candidate.sha256,
          bytes: candidate.bytes,
          relative_path: relativePath,
          mount_path: candidate.mount_path,
        } as never,
        intent_json: {
          trigger: "on_demand_request",
          idempotency_key: key,
          idempotency_keys: [key],
          reserved_bytes: candidate.bytes,
          reserved_files: 1,
          ...(proposal.reason ? { reason: proposal.reason } : {}),
        } as never,
        effect_started_at: new Date(),
      })}
      RETURNING id, attempt_id, job_id, effect_id, status, resource_identity_json, intent_json, settlement_json`;
    return { kind: "execute_new", row: normalizeEffectRow(inserted as Record<string, unknown>) };
  });

  if (admission.kind === "already_delivered") {
    return buildDeliveredResponse(admission.row, true, admission.row.settlement_json.reconciled === true);
  }

  const flightKey = `${deps.attemptId}:${candidate.version_id}`;
  if (admission.kind === "join_or_reconcile") {
    const activeFlight = deps.inFlight?.get(flightKey);
    if (activeFlight) {
      const joined = await activeFlight;
      return { ...joined, already_delivered: true, counted_bytes: 0 };
    }
    // 非本进程在途（如前序进程写回前崩溃）：严禁自动重放，仅执行只读对账。
    const reconciled = await reconcileSharedAssetDeliveryEffect({
      db,
      effectRow: admission.row,
      runtime,
      allocationReceipt: deps.allocationReceipt,
      attemptActive: true,
    });
    if (reconciled.outcome === "delivered") {
      return buildDeliveredResponse(reconciled.row, true, true);
    }
    rejectDelivery({
      statusCode: 409,
      errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryUnknown,
      message: "该共享资产版本存在未确认交付效果，已执行只读对账且严禁自动重放。",
      retryable: false,
      category: "unknown_external_effect",
      details: {
        effect_id: reconciled.row.effect_id,
        auto_replay_allowed: false,
        delivery_status: reconciled.row.status,
      },
      next_action: "严禁换新 Idempotency-Key 自动重放；请用原 receipt_key 查询只读对账状态或等待宿主收口。",
    });
  }

  // 第四步：事务外物化原件 + 原子发布（带短临界区复核）+ 结算写回。
  const effectRow = admission.row;
  const runDelivery = async (): Promise<SharedAssetDeliverySuccess> => {
    let sourcePath: string;
    try {
      sourcePath = await deps.materializeBlob(preCheck.blobUri);
    } catch {
      await settleFailedDeliveryBeforePublish(db, effectRow.id, "blob_store_unavailable");
      rejectDelivery({
        statusCode: 503,
        errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetStorageUnavailable,
        message: "共享资产存储暂不可用，本次未产生外部交付，已释放预留额度。",
        retryable: true,
        category: "transient_retryable",
      });
    }

    let publishResult: PublishFrozenAssetOnceResult;
    try {
      publishResult = await runtime.publish({
        jobId: deps.jobId,
        attemptId: deps.attemptId,
        generation: volumeGeneration,
        allocationReceipt: deps.allocationReceipt,
        versionId: candidate.version_id,
        relativePath,
        expectedSha256: candidate.sha256,
        expectedByteLength: candidate.bytes,
        sourcePath,
        verifyBeforePublish: async (): Promise<PrePublishCheckResult> => {
          const live = await verifyLiveSharedAssetDeliveryAccess(db, {
            jobId: deps.jobId,
            attemptId: deps.attemptId,
            projectId: deps.projectId,
            expectedJobStatus: "running",
            expectedVolumeGeneration: volumeGeneration,
            candidate,
          });
          if (!live.ok) return { ok: false, reason: live.reason };
          return { ok: true, ...(live.observedGeneration ? { observedGeneration: live.observedGeneration } : {}) };
        },
      });
    } catch (error) {
      if (error instanceof OnDemandPublishError && PROVEN_PRE_PUBLISH_ERROR_CODES.has(error.code)) {
        const reason = error.reason ?? error.code.toLowerCase();
        await settleFailedDeliveryBeforePublish(db, effectRow.id, reason);
        if (error.code === "PRE_PUBLISH_CHECK_REJECTED") {
          if (error.reason === "cancelled" || error.reason === "lease_expired" || error.reason === "generation_mismatch") {
            rejectDelivery({
              statusCode: 409,
              errorCode: CONTROL_INPUT_ERROR_CODES.jobNotRunning,
              message: "发布前复核观测到作业取消、租约过期或卷换代，已阻断文件进入发布子树。",
              retryable: false,
              category: "permanent_failure",
            });
          }
          rejectDelivery({
            statusCode: 409,
            errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetUnavailable,
            message: "发布前复核观测到目标共享资产当前不可用或已失权，已阻断交付。",
            retryable: false,
            category: "permanent_failure",
          });
        }
        if (error.code === "BYTE_LENGTH_MISMATCH" || error.code === "SHA256_MISMATCH" || error.code === "SOURCE_INVALID") {
          rejectDelivery({
            statusCode: 409,
            errorCode: "shared_asset_integrity_mismatch",
            message: "共享资产长度或 SHA-256 校验失败，已阻断发布且无半成品进入发布子树。",
            retryable: false,
            category: "permanent_failure",
          });
        }
        rejectDelivery({
          statusCode: 409,
          errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetOnDemandUnsupported,
          message: "发布前卷归属或路径安全校验未通过，已阻断交付。",
          retryable: false,
          category: "permanent_failure",
        });
      }

      // 发布中/发布后异常无法证明外部效果未发生：标记 unknown 并保留额度，严禁自动重放。
      const unknownReason = error instanceof OnDemandPublishError ? error.code : "publish_error";
      console.warn("[shared-assets] on-demand delivery marked unknown", {
        job_id: deps.jobId,
        attempt_id: deps.attemptId,
        effect_id: effectRow.effect_id,
        reason: unknownReason,
      });
      await markDeliveryEffectUnknown(db, effectRow.id, unknownReason);
      rejectDelivery({
        statusCode: 409,
        errorCode: CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryUnknown,
        message: "共享资产发布结果未能确认，已标记为 unknown 且严禁自动重放。",
        retryable: false,
        category: "unknown_external_effect",
        details: {
          effect_id: effectRow.effect_id,
          auto_replay_allowed: false,
          delivery_status: "unknown",
        },
        next_action: "严禁换新 Idempotency-Key 自动重放；请使用原 receipt_key 查询只读对账状态。",
      });
    }

    // 结算写回（若此处中断，行保持 effect_pending，后续通过 reconcileSharedAssetDeliveryEffect 核验结算）。
    const settlement = {
      outcome: "delivered",
      external_effect: true,
      delivered_bytes: publishResult.byteLength,
      counted_bytes: publishResult.countedBytes,
      read_path: publishResult.guestReadPath,
      volume_generation: publishResult.volumeGeneration,
      version_id: publishResult.versionId,
      content_sha256: publishResult.sha256,
      reconciled: false,
    };
    await db.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      await tx`
        UPDATE job_attempt_effects
           SET status = 'settled',
               settlement_json = ${tx.json(settlement as never)},
               error = NULL,
               settled_at = now(),
               updated_at = now()
         WHERE id = ${effectRow.id}
           AND status = 'effect_pending'`;
      // 按需实际交付结算时补齐 job_shared_asset_versions 绑定，确保归档保护、知识引用与溯源仅记录真实消费版本。
      if (UUID_RE.test(deps.jobId) && UUID_RE.test(publishResult.versionId) && SHA256_RE.test(publishResult.sha256)) {
        await tx`
          INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
          VALUES (${deps.jobId}, ${publishResult.versionId}, ${publishResult.guestReadPath}, ${publishResult.sha256})
          ON CONFLICT DO NOTHING`;
      }
      await insertAuditLog(tx, {
        actorType: "internal",
        actorId: "scheduler",
        action: "shared_asset.deliver",
        projectId: deps.projectId,
        resourceType: "job",
        resourceId: deps.jobId,
        after: {
          attempt_id: deps.attemptId,
          effect_id: effectRow.effect_id,
          version_id: publishResult.versionId,
          content_sha256: publishResult.sha256,
          volume_generation: publishResult.volumeGeneration,
          counted_bytes: publishResult.countedBytes,
          newly_published: publishResult.newlyPublished,
        },
      });
      await recordSharedAssetUsage(tx, {
        assetId: candidate.asset_id,
        versionId: publishResult.versionId,
        projectId: deps.projectId,
        jobId: deps.jobId,
        attemptId: deps.attemptId,
        kind: "delivered",
        result: "ok",
        actorId: "scheduler",
        detail: { initial_delivery: false, effect_id: effectRow.effect_id },
      });
    });

    return {
      accepted: true,
      operation: REQUEST_SHARED_ASSET_OPERATION,
      status: "delivered",
      effect_id: effectRow.effect_id,
      version_id: publishResult.versionId,
      content_sha256: publishResult.sha256,
      bytes: publishResult.byteLength,
      counted_bytes: publishResult.countedBytes,
      already_delivered: !publishResult.newlyPublished,
      read_path: publishResult.guestReadPath,
      mount_path: publishResult.guestReadPath,
      volume_generation: publishResult.volumeGeneration,
      reconciled: false,
    };
  };

  const promise = runDelivery();
  deps.inFlight?.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    if (deps.inFlight?.get(flightKey) === promise) {
      deps.inFlight.delete(flightKey);
    }
  }
}

async function settleFailedDeliveryBeforePublish(db: typeof sql, effectRowId: string, reason: string): Promise<void> {
  const settlement = {
    outcome: "not_delivered",
    external_effect: false,
    counted_bytes: 0,
    reason,
  };
  await db`
    UPDATE job_attempt_effects
       SET status = 'settled',
           settlement_json = ${db.json(settlement as never)},
           error = ${reason},
           settled_at = now(),
           updated_at = now()
     WHERE id = ${effectRowId}
       AND status = 'effect_pending'`;
}

async function markDeliveryEffectUnknown(db: typeof sql, effectRowId: string, reason: string): Promise<void> {
  const settlement = {
    outcome: "unknown",
    auto_replay_allowed: false,
    reason,
  };
  await db`
    UPDATE job_attempt_effects
       SET status = 'unknown',
           settlement_json = settlement_json || ${db.json(settlement as never)},
           error = ${reason},
           settled_at = now(),
           updated_at = now()
     WHERE id = ${effectRowId}
       AND status = 'effect_pending'`;
}

/** 只读查询 `request_shared_asset` 持久回执与（可选）只读对账状态，严禁自动重放。 */
export async function readSharedAssetDeliveryReceipt(input: {
  db?: typeof sql;
  jobId: string;
  receiptKey: string;
  runtime?: SharedAssetDeliveryRuntime | null;
  allocationReceipt?: string;
}): Promise<SharedAssetReceiptLookupResult> {
  const db = input.db ?? sql;
  const [raw] = await db`
    SELECT e.id, e.attempt_id, e.job_id, e.effect_id, e.status,
           e.resource_identity_json, e.intent_json, e.settlement_json,
           a.status AS attempt_status
      FROM job_attempt_effects e
      JOIN job_attempts a ON a.id = e.attempt_id
     WHERE e.job_id = ${input.jobId}
       AND e.effect_kind = ${SHARED_ASSET_DELIVER_EFFECT_KIND}
       AND (
         e.intent_json->>'idempotency_key' = ${input.receiptKey}
         OR (e.intent_json->'idempotency_keys') ? ${input.receiptKey}
       )
     ORDER BY a.attempt_no DESC, e.created_at DESC
     LIMIT 1`;
  if (!raw) {
    return {
      found: false,
      statusCode: 404,
      errorCode: "SHARED_ASSET_RECEIPT_NOT_FOUND",
      message: "Shared asset delivery receipt not found; 404 does not prove no side effects occurred",
    };
  }

  let row = normalizeEffectRow(raw as Record<string, unknown>);
  const attemptActive = raw.attempt_status === "active";
  if ((row.status === "effect_pending" || row.status === "unknown") && input.runtime) {
    const allocationReceipt = input.allocationReceipt
      ?? (await readAttemptSharedAssetsVolumeBinding(db, input.jobId, row.attempt_id)).allocationReceipt
      ?? undefined;
    const reconciled = await reconcileSharedAssetDeliveryEffect({
      db,
      effectRow: row,
      runtime: input.runtime,
      allocationReceipt,
      attemptActive,
    });
    row = reconciled.row;
  }

  const versionId = String(row.resource_identity_json.version_id ?? "");
  const sha = String(row.resource_identity_json.content_sha256 ?? "");
  const volumeGeneration = typeof row.resource_identity_json.volume_generation === "string"
    ? row.resource_identity_json.volume_generation
    : null;

  if (isConfirmedDeliveredEffectRow(row)) {
    const readPath = String(row.settlement_json.read_path ?? row.resource_identity_json.mount_path ?? "");
    return {
      found: true,
      statusCode: 200,
      body: {
        receipt_key: input.receiptKey,
        operation: REQUEST_SHARED_ASSET_OPERATION,
        effect_id: row.effect_id,
        attempt_id: row.attempt_id,
        status: "delivered",
        version_id: versionId,
        content_sha256: sha,
        volume_generation: volumeGeneration,
        auto_replay_allowed: false,
        bytes: Number(row.settlement_json.delivered_bytes ?? row.resource_identity_json.bytes ?? 0),
        read_path: readPath,
        mount_path: readPath,
        reconciled: row.settlement_json.reconciled === true,
      },
    };
  }

  if (isConfirmedNotDeliveredEffectRow(row)) {
    return {
      found: true,
      statusCode: 200,
      body: {
        receipt_key: input.receiptKey,
        operation: REQUEST_SHARED_ASSET_OPERATION,
        effect_id: row.effect_id,
        attempt_id: row.attempt_id,
        status: "not_delivered",
        version_id: versionId,
        content_sha256: sha,
        volume_generation: volumeGeneration,
        auto_replay_allowed: false,
        ...(typeof row.settlement_json.reason === "string" ? { reason: row.settlement_json.reason } : {}),
      },
    };
  }

  return {
    found: true,
    statusCode: 200,
    body: {
      receipt_key: input.receiptKey,
      operation: REQUEST_SHARED_ASSET_OPERATION,
      effect_id: row.effect_id,
      attempt_id: row.attempt_id,
      status: row.status === "effect_pending" ? "effect_pending" : "unknown",
      version_id: versionId,
      content_sha256: sha,
      volume_generation: volumeGeneration,
      auto_replay_allowed: false,
      ...(typeof row.settlement_json.reconcile_reason === "string"
        ? { reason: row.settlement_json.reconcile_reason }
        : typeof row.settlement_json.reason === "string"
          ? { reason: row.settlement_json.reason }
          : {}),
    },
  };
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}
