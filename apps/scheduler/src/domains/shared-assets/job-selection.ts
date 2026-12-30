/**
 * 共享资产分类与按需获取提案（#1668）阶段 B 生产接线核心。
 *
 * 单一真相职责：
 * 1. 统一全部 20 处作业创建与重跑路径的共享资产冻结（有效分类、初始交付标记、隔离策略、剥离 blob_uri）。
 * 2. 统一校验创建任务/作业时的可选 `shared_asset_inputs[]`（含提交前升版冲突检测，不静默替换、不泄露越权存在性）。
 * 3. 统一受控操作 `list_shared_assets` 的实时权限重验、结构化筛选、prefer 五级排序、游标绑定与 read_path 门禁。
 * 4. 统一报告显式关联来源解析、Dispatcher 仅初始交付物化与 Executor 提示词/静态目录投影。
 */

import { createHash } from "node:crypto";
import {
  MAX_SHARED_ASSET_DOMAIN_TAGS,
  sharedAssetArtifactRoles,
  sharedAssetLifecycles,
  type AssetDomain,
  type AssetFacet,
  type AssetKind,
  type AssetPlatform,
  type FrozenSharedAssetClassification,
  type FrozenSharedAssetsCatalogSummary,
  type FrozenSharedAssetsPolicy,
  type KnowledgeJobAssignment,
  type SharedAssetArtifactRole,
  type SharedAssetDeliveryState,
  type SharedAssetInputErrorDetail,
  type SharedAssetIsolationMode,
  type SharedAssetLifecycle,
  type SharedAssetSelectionBasis,
} from "@deepsonar/shared-types";
import { readStoredDomainTags } from "./artifact-metadata.js";
import {
  buildCompactSnapshotSharedAssets,
  computeFrozenCatalogRevision,
  hydrateSnapshotSharedAssets,
  SharedAssetFrozenCatalogUnavailableError,
  upsertSharedAssetFrozenCatalog,
} from "./frozen-catalog-store.js";
import type { sql } from "../../db.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import type { SharedAssetOrigin, SharedAssetScope, SharedAssetSelection } from "./application.js";
import { mountPathFor, SharedAssetScopeError } from "./application.js";
import {
  buildJobSharedAssetCatalog,
  SHARED_ASSETS_READONLY_ROOT,
  SHARED_ASSETS_WORKSPACE_CATALOG,
  type JobSharedAssetCatalog,
} from "./catalog.js";
import { classificationDetail } from "./classification.js";
import {
  computeFrozenSelectionRevision,
  freezeJobSelection,
  normalizeLogicalPath,
  normalizePreferences,
  queryFrozenSelection,
  resolveJobIsolationPolicy,
  SELECTION_POLICY_VERSION,
  validateAndNormalizeQueryFilter,
  validateSharedAssetInputs,
  type AuthorizedAssetScope,
  type FacetCounts,
  type FrozenCandidateAsset,
  type FrozenJobSelection,
  type JobIsolationMode,
  type JobIsolationPolicyDecision,
  type ProjectedCatalogListItem,
  type RankingReasonCode,
  type SharedAssetInputRef as PolicySharedAssetInputRef,
  type SharedAssetInputsValidationResult,
  type SharedAssetPreferenceInput,
  type SharedAssetQueryFilter,
  type SupersededAssetVersion,
} from "./selection-policy.js";

export type { SharedAssetInputsValidationResult };

export interface ResolveSharedAssetSelectionOptions {
  readonly isolationMode?: JobIsolationMode;
  readonly allowedTools?: readonly string[];
  readonly forbidRequestAssets?: boolean;
  readonly sharedAssetInputs?: readonly PolicySharedAssetInputRef[];
  readonly explicitlyAssociatedVersionIds?: readonly string[];
  /** 独立复核场景下需要严格隔离的 maker Job ID 集合（如 finding.job_id / goal_review candidate job_id）。 */
  readonly isolatedMakerJobIds?: readonly string[];
  readonly independentAllowedVersionIds?: readonly string[];
  /**
   * 仅用于画布已冻结任务由 Hub 派发执行 worker（role_kind === "role"）时透传 `canvases.target_json.shared_asset_inputs`：
   * 允许读取任务创建时已核准的精确历史版本（仅限资产仍 active 且在授权范围内），避免中途上传新版时静默升版或阻断派发；
   * 资产归档、隔离或越权仍 fail closed。
   */
  readonly preserveFrozenInputs?: boolean;
  /** 所属画布 ID；用于过滤 `canvas_artifact` 仅对来源画布默认可见（#2013）。 */
  readonly canvasId?: string | null;
  /** 默认 true：写入内容寻址外置冻结目录表 `shared_asset_frozen_catalogs`（#2013）。 */
  readonly persistFrozenCatalog?: boolean;
}

const CANVAS_INPUT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANVAS_INPUT_SHA256_RE = /^[0-9a-f]{64}$/i;

/** 从画布 `target_json.shared_asset_inputs` 提取已冻结的用户手选输入，供执行 worker（role_kind === "role"）透传使用。 */
export function extractCanvasExplicitSharedAssetInputs(
  targetJson: unknown,
): PolicySharedAssetInputRef[] {
  if (!targetJson || typeof targetJson !== "object" || Array.isArray(targetJson)) return [];
  const raw = (targetJson as Record<string, unknown>).shared_asset_inputs;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: PolicySharedAssetInputRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const versionId = typeof (item as { version_id?: unknown }).version_id === "string"
      ? (item as { version_id: string }).version_id.trim()
      : "";
    const contentSha = typeof (item as { content_sha256?: unknown }).content_sha256 === "string"
      ? (item as { content_sha256: string }).content_sha256.trim().toLowerCase()
      : "";
    if (!CANVAS_INPUT_UUID_RE.test(versionId) || !CANVAS_INPUT_SHA256_RE.test(contentSha)) continue;
    out.push({ version_id: versionId, content_sha256: contentSha, source: "explicit_user_input" });
  }
  return out;
}

export interface ResolvedSharedAssetSelection {
  readonly revision: string;
  readonly assets: SharedAssetSelection[];
  readonly compactAssets: SharedAssetSelection[];
  readonly catalogRef: string | null;
  readonly catalogSummary: FrozenSharedAssetsCatalogSummary;
  readonly isolationMode: SharedAssetIsolationMode;
  readonly policy: FrozenSharedAssetsPolicy;
}

/** 创建任务/作业时 `shared_asset_inputs[]` 未通过校验或发生升版冲突的结构化异常。 */
export class SharedAssetInputValidationError extends Error {
  constructor(readonly validation: SharedAssetInputsValidationResult) {
    const first = validation.errors[0];
    super(first?.message ?? "shared_asset_inputs 校验未通过");
    this.name = "SharedAssetInputValidationError";
  }

  get requiresUserConfirmation(): boolean {
    return this.validation.requires_user_confirmation;
  }

  get httpStatus(): number {
    if (this.validation.requires_user_confirmation) return 409;
    if (
      this.validation.errors.some(
        (e) => e.code === "version_not_in_authorized_scope" || e.code === "content_sha256_mismatch",
      )
    ) {
      return 409;
    }
    return 400;
  }

  get errorCode(): string {
    if (this.validation.requires_user_confirmation) return "shared_asset_input_superseded";
    if (
      this.validation.errors.some(
        (e) => e.code === "version_not_in_authorized_scope" || e.code === "content_sha256_mismatch",
      )
    ) {
      return "shared_asset_input_rejected";
    }
    return "shared_asset_input_invalid";
  }

  toResponseBody(): {
    error: string;
    error_code: string;
    requires_user_confirmation: boolean;
    preserve_draft: boolean;
    shared_asset_input_errors: readonly SharedAssetInputErrorDetail[];
  } {
    return {
      error: this.message,
      error_code: this.errorCode,
      requires_user_confirmation: this.validation.requires_user_confirmation,
      preserve_draft: this.validation.preserve_draft,
      shared_asset_input_errors: this.validation.errors,
    };
  }
}

const SYSTEM_ASSET_FREE_JOB_TYPES = new Set([
  "goal_dispatcher",
  "native_platform_status_summary",
  "platform_status_summary",
]);

/** 按作业角色、隔离标记与显式输入推导唯一共享资产隔离策略（提案 §5.5 与 ADR-0033 §5.2，阶段 C 正式语义）。 */
export function defaultSharedAssetIsolationModeForJob(input: {
  readonly jobType: string;
  readonly roleKind?: string | null;
  readonly hasExplicitInputs?: boolean;
  readonly isVerificationReview?: boolean;
  readonly isGoalReview?: boolean;
  readonly knowledgeAssignment?: KnowledgeJobAssignment | null;
}): JobIsolationMode {
  if (input.knowledgeAssignment?.stage === "trial") return "trial_arm_asset_free";
  if (input.knowledgeAssignment?.source_mode === "project_collection") return "knowledge_isolated";
  const normalizedType = input.jobType.trim().toLowerCase();
  if (SYSTEM_ASSET_FREE_JOB_TYPES.has(normalizedType)) return "system_asset_free";
  if (normalizedType === "report") return "report";
  if (
    normalizedType === "verify_finding"
    || normalizedType === "verify"
    || input.isVerificationReview === true
    || input.isGoalReview === true
  ) {
    return "independent_review";
  }
  if (normalizedType === "hub_reason" || input.roleKind === "hub") {
    // 阶段 C 正式收口：role_kind === "hub" 严格保持 catalog_readonly（仅查目录元数据，
    // 显式 shared_asset_inputs 透传交付给实际执行 worker，不往 hub 沙箱挂载或补取原件）。
    return "catalog_readonly";
  }
  return "standard";
}

function toFrozenPolicy(
  isolation: JobIsolationPolicyDecision,
  initialDeliveryVersionIds: readonly string[],
  explicitlyAssociatedVersionIds: readonly string[],
): FrozenSharedAssetsPolicy {
  return {
    policy_version: SELECTION_POLICY_VERSION,
    isolation_mode: isolation.mode,
    can_list_catalog: isolation.can_list_catalog,
    can_request_assets: isolation.can_request_assets,
    allow_initial_delivery: isolation.allow_initial_delivery,
    expose_prompt_hint: isolation.expose_prompt_hint,
    initial_delivery_version_ids: [...initialDeliveryVersionIds],
    explicitly_associated_version_ids: [...explicitlyAssociatedVersionIds],
  };
}

/** 构造知识隔离、无文件试验分支或系统零资产作业的冻结空快照片段。 */
export function emptyIsolatedSharedAssetsSnapshot(
  mode: "knowledge_isolated" | "trial_arm_asset_free" | "system_asset_free",
): {
  shared_assets: SharedAssetSelection[];
  shared_assets_revision: string;
  shared_assets_catalog_ref: null;
  shared_assets_catalog_summary: FrozenSharedAssetsCatalogSummary;
  shared_assets_isolation_mode: SharedAssetIsolationMode;
  shared_assets_policy: FrozenSharedAssetsPolicy;
} {
  const isolation = resolveJobIsolationPolicy(mode, []);
  return {
    shared_assets: [],
    shared_assets_revision: computeFrozenSelectionRevision({
      isolation,
      candidates: [],
      initial_delivery_version_ids: [],
    }),
    shared_assets_catalog_ref: null,
    shared_assets_catalog_summary: {
      total_count: 0,
      initial_delivery_count: 0,
      explicit_count: 0,
      unclassified_count: 0,
      unclassified_agent_count: 0,
    },
    shared_assets_isolation_mode: mode,
    shared_assets_policy: toFrozenPolicy(isolation, [], []),
  };
}

function isoString(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

function cleanLabels(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function toFrozenClassification(raw: ReturnType<typeof classificationDetail>): FrozenSharedAssetClassification {
  return {
    domains: [...raw.domains] as AssetDomain[],
    kinds: [...raw.kinds] as AssetKind[],
    platforms: [...raw.platforms] as AssetPlatform[],
    suggestions: {
      domains: [...raw.suggestions.domains] as AssetDomain[],
      kinds: [...raw.suggestions.kinds] as AssetKind[],
      platforms: [...raw.suggestions.platforms] as AssetPlatform[],
    },
    revision: raw.revision,
  };
}

/**
 * 在单一数据库视图中冻结本 Job 的共享资产候选上限、有效分类、初始交付集合与隔离策略。
 * 严格剥离 blob_uri 等宿主私有字段；无独立人工标注前自动识别结果仅保留在 suggestions 层。
 */
export async function resolvePhaseBSharedAssetSelection(
  db: typeof sql,
  projectId: string,
  findingIds: string[] = [],
  options: ResolveSharedAssetSelectionOptions = {},
): Promise<ResolvedSharedAssetSelection> {
  const ids = [...new Set(findingIds.map((id) => id.toLowerCase()))].sort();
  const makerJobIds = new Set<string>(
    (options.isolatedMakerJobIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
  );
  if (ids.length > 0) {
    const valid = await db<Array<{ id: string; job_id: string | null }>>`
      SELECT id::text AS id, job_id::text AS job_id
      FROM findings
      WHERE project_id = ${projectId} AND id = ANY(${ids}::uuid[])`;
    if (valid.length !== ids.length) throw new SharedAssetScopeError("asset_finding_not_in_project");
    if (options.isolationMode === "independent_review") {
      for (const row of valid) {
        if (row.job_id) makerJobIds.add(String(row.job_id).toLowerCase());
      }
    }
  }

  const isolationMode: JobIsolationMode = options.isolationMode ?? "standard";
  const effectiveAllowedTools = options.allowedTools
    ? options.forbidRequestAssets
      ? options.allowedTools.filter((tool) => tool !== "request_shared_asset")
      : [...options.allowedTools]
    : options.forbidRequestAssets
      ? ["list_shared_assets"]
      : ["list_shared_assets", "request_shared_asset"];

  const isolation = resolveJobIsolationPolicy(isolationMode, effectiveAllowedTools);

  if (isolation.clear_candidates) {
    if (options.sharedAssetInputs && options.sharedAssetInputs.length > 0) {
      const validation = validateSharedAssetInputs({
        inputs: options.sharedAssetInputs,
        scope: { project_id: projectId, platform_enabled: false, allowed_finding_ids: [] },
        catalog_assets: [],
        isolation_mode: isolationMode,
      });
      if (!validation.ok) throw new SharedAssetInputValidationError(validation);
    }
    const empty = emptyIsolatedSharedAssetsSnapshot(
      isolationMode as "knowledge_isolated" | "trial_arm_asset_free" | "system_asset_free",
    );
    return {
      revision: empty.shared_assets_revision,
      assets: empty.shared_assets,
      compactAssets: empty.shared_assets,
      catalogRef: null,
      catalogSummary: empty.shared_assets_catalog_summary,
      isolationMode: empty.shared_assets_isolation_mode,
      policy: empty.shared_assets_policy,
    };
  }

  const [policyRow] = await db<Array<{ platform_enabled: boolean }>>`
    SELECT COALESCE(platform_enabled, false) AS platform_enabled
    FROM shared_asset_project_policies
    WHERE project_id = ${projectId}`;
  const platformEnabled = policyRow?.platform_enabled === true;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const explicitAssocUuids = isolation.restrict_candidates_to_explicit_sources
    ? [...new Set((options.explicitlyAssociatedVersionIds ?? []).filter((id) => uuidRe.test(id)))]
    : [];
  const frozenInputUuids = options.preserveFrozenInputs
    ? [...new Set((options.sharedAssetInputs ?? []).map((item) => item.version_id.trim()).filter((id) => uuidRe.test(id)))]
    : [];
  const extraExactVersionUuids = [...new Set([...explicitAssocUuids, ...frozenInputUuids])];
  const currentCanvasId = options.canvasId?.trim() || null;

  const rawRows = await db<Array<Record<string, unknown>>>`
    SELECT a.id::text AS asset_id,
           v.id::text AS version_id,
           v.version,
           a.scope_type AS scope,
           a.project_id::text AS project_id,
           a.finding_id::text AS finding_id,
           a.logical_key AS key,
           a.lifecycle,
           a.source_canvas_id::text AS source_canvas_id,
           a.artifact_role,
           a.domain_tags_json,
           v.content_sha256 AS sha256,
           v.bytes,
           v.content_type,
           v.origin,
           v.created_by_job_id::text AS created_by_job_id,
           a.labels_json AS labels,
           v.created_at AS updated_at,
           a.current_version,
           c.rule_revision,
           c.revision AS classification_revision,
           c.observations_json,
           c.corrections_json
    FROM shared_assets a
    JOIN shared_asset_versions v
      ON v.asset_id = a.id
     AND (
       v.version = a.current_version
       OR (${extraExactVersionUuids.length > 0} AND v.id = ANY(${extraExactVersionUuids.length ? extraExactVersionUuids : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
     )
    LEFT JOIN shared_asset_version_classifications c ON c.version_id = v.id
    WHERE a.status = 'active' AND (
      (a.scope_type = 'project' AND a.project_id = ${projectId} AND (
        a.lifecycle = 'project_reusable'
        OR (${currentCanvasId !== null} AND a.source_canvas_id = ${currentCanvasId})
        OR (${extraExactVersionUuids.length > 0} AND v.id = ANY(${extraExactVersionUuids.length ? extraExactVersionUuids : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
      ))
      OR (a.scope_type = 'platform' AND ${platformEnabled})
      OR (a.scope_type = 'finding' AND a.project_id = ${projectId}
          AND a.finding_id = ANY(${ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
    )
    ORDER BY a.scope_type, a.finding_id NULLS FIRST, a.logical_key, v.version`;

  // 报告模式严格限定为显式关联来源；同一资产若同时关联多个版本（例如任务创建绑定 v1、后续附件引用 v2），仅保留最高关联版本避免同路径碰撞。
  let rows: Array<Record<string, unknown>> = rawRows;
  let effectiveExplicitAssocIds = options.explicitlyAssociatedVersionIds;
  if (isolation.restrict_candidates_to_explicit_sources && rawRows.length > 0) {
    const requestedAssocSet = new Set(explicitAssocUuids.map((id) => id.toLowerCase()));
    const bestByAsset = new Map<string, Record<string, unknown>>();
    for (const row of rawRows) {
      const assetId = String(row.asset_id);
      const vId = String(row.version_id).toLowerCase();
      const isFindingScope = row.scope === "finding";
      const isExplicit = requestedAssocSet.has(vId) || (isFindingScope && Number(row.version) === Number(row.current_version));
      if (!isExplicit) continue;
      const prev = bestByAsset.get(assetId);
      if (!prev || Number(row.version) > Number(prev.version)) {
        bestByAsset.set(assetId, row);
      }
    }
    rows = [...bestByAsset.values()];
    effectiveExplicitAssocIds = rows.map((row) => String(row.version_id));
  } else if (frozenInputUuids.length > 0 && rawRows.length > 0) {
    // 任务冻结手选输入透传给执行 worker 时，若同一资产后续已升版，优先保留画布冻结的精确版本避免同路径碰撞或静默升版。
    const frozenSet = new Set(frozenInputUuids.map((id) => id.toLowerCase()));
    const bestByAsset = new Map<string, Record<string, unknown>>();
    for (const row of rawRows) {
      const assetId = String(row.asset_id);
      const isFrozen = frozenSet.has(String(row.version_id).toLowerCase());
      const prev = bestByAsset.get(assetId);
      if (!prev || isFrozen) {
        bestByAsset.set(assetId, row);
      }
    }
    rows = [...bestByAsset.values()];
  }

  const isolatedVersionIds: string[] = [];
  const independentAllowedSet = new Set<string>(
    (options.independentAllowedVersionIds ?? []).map((id) => id.toLowerCase()),
  );

  const rowMetaByVersion = new Map<string, {
    contentType: string;
    origin: SharedAssetOrigin;
    labels: Record<string, string>;
    summary: string | null;
    updatedAt?: string;
    mountPath: string;
    classification: FrozenSharedAssetClassification;
    lifecycle: SharedAssetLifecycle;
    sourceCanvasId: string | null;
    artifactRole: SharedAssetArtifactRole;
    domainTags: string[];
  }>();

  const catalogAssets: FrozenCandidateAsset[] = rows.map((row) => {
    const versionId = String(row.version_id);
    const scope = row.scope as SharedAssetScope;
    const findingId = row.finding_id ? String(row.finding_id) : null;
    const key = String(row.key);
    const labels = cleanLabels(row.labels);
    const summary = typeof labels.summary === "string" && labels.summary.trim() ? labels.summary.trim() : null;
    const updatedAt = isoString(row.updated_at);
    const mountPath = mountPathFor(scope, findingId, key);
    const detail = classificationDetail(
      row.classification_revision != null
        ? {
            rule_revision: row.rule_revision,
            revision: row.classification_revision,
            observations_json: row.observations_json,
            corrections_json: row.corrections_json,
          }
        : undefined,
    );
    const classification = toFrozenClassification(detail);
    const origin = (row.origin as SharedAssetOrigin) ?? "human";
    const createdByJobId = row.created_by_job_id ? String(row.created_by_job_id).toLowerCase() : null;

    let independenceVerified = false;
    if (isolation.require_independence_proof) {
      if (origin === "agent" && createdByJobId && makerJobIds.has(createdByJobId)) {
        isolatedVersionIds.push(versionId);
        independenceVerified = false;
      } else if (origin === "human" || origin === "system") {
        independenceVerified = true;
      } else if (independentAllowedSet.has(versionId.toLowerCase())) {
        independenceVerified = true;
      } else if (origin === "agent" && createdByJobId && makerJobIds.size > 0 && !makerJobIds.has(createdByJobId)) {
        independenceVerified = true;
      } else {
        // 无法证明独立性的 Agent 来源在独立复核中默认不放行（ADR-0033 §5.2）。
        independenceVerified = false;
      }
    }

    rowMetaByVersion.set(versionId, {
      contentType: String(row.content_type ?? "application/octet-stream"),
      origin,
      labels,
      summary,
      updatedAt,
      mountPath,
      classification,
      lifecycle: (row.lifecycle as SharedAssetLifecycle) ?? "project_reusable",
      sourceCanvasId: row.source_canvas_id ? String(row.source_canvas_id) : null,
      artifactRole: (row.artifact_role as SharedAssetArtifactRole) ?? "other",
      domainTags: readStoredDomainTags(row.domain_tags_json),
    });

    return {
      asset_id: String(row.asset_id),
      version_id: versionId,
      version: Number(row.version),
      scope,
      project_id: row.project_id ? String(row.project_id) : null,
      finding_id: findingId,
      key,
      sha256: String(row.sha256).toLowerCase(),
      bytes: Number(row.bytes),
      content_type: String(row.content_type ?? "application/octet-stream"),
      origin,
      status: "active",
      current_version: Number(row.current_version),
      current_version_id: versionId,
      summary,
      labels,
      version_created_at: updatedAt ?? null,
      classification,
      mount_path: mountPath,
      independence_verified: independenceVerified,
    };
  });

  // 若提交了 shared_asset_inputs[]，仅在当前授权活跃范围内检测提交前升版冲突，不披露越权资产存在性。
  const authorizedSupersededVersions: SupersededAssetVersion[] = [];
  const requestedInputs = options.sharedAssetInputs ?? [];
  if (requestedInputs.length > 0) {
    const activeVersionIds = new Set(catalogAssets.map((a) => a.version_id.toLowerCase()));
    const missingIds = [...new Set(
      requestedInputs
        .map((item) => item.version_id.trim())
        .filter((id) => uuidRe.test(id) && !activeVersionIds.has(id.toLowerCase())),
    )];
    if (missingIds.length > 0) {
      const supersededRows = await db<Array<Record<string, unknown>>>`
        SELECT a.id::text AS asset_id,
               a.logical_key AS key,
               a.scope_type AS scope,
               a.project_id::text AS project_id,
               a.finding_id::text AS finding_id,
               v.id::text AS selected_version_id,
               v.version AS selected_version,
               v.content_sha256 AS selected_sha256,
               v.origin AS selected_origin,
               v.created_by_job_id::text AS selected_created_by_job_id,
               cur.id::text AS current_version_id,
               cur.version AS current_version,
               cur.content_sha256 AS current_sha256
        FROM shared_asset_versions v
        JOIN shared_assets a ON a.id = v.asset_id
        JOIN shared_asset_versions cur ON cur.asset_id = a.id AND cur.version = a.current_version
        WHERE v.id = ANY(${missingIds}::uuid[])
          AND a.status = 'active'
          AND v.version < a.current_version
          AND (
            (a.scope_type = 'project' AND a.project_id = ${projectId} AND (a.lifecycle = 'project_reusable' OR (${currentCanvasId !== null} AND a.source_canvas_id = ${currentCanvasId})))
            OR (a.scope_type = 'platform' AND ${platformEnabled})
            OR (a.scope_type = 'finding' AND a.project_id = ${projectId}
                AND a.finding_id = ANY(${ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
          )`;
      for (const sRow of supersededRows) {
        const sOrigin = String(sRow.selected_origin ?? "human");
        const sJobId = sRow.selected_created_by_job_id ? String(sRow.selected_created_by_job_id).toLowerCase() : null;
        const sVersionId = String(sRow.selected_version_id);
        let sIndependent = true;
        if (isolation.require_independence_proof) {
          if (sOrigin === "agent" && sJobId && makerJobIds.has(sJobId)) {
            isolatedVersionIds.push(sVersionId);
            sIndependent = false;
          } else if (sOrigin === "agent") {
            sIndependent = Boolean(sJobId && makerJobIds.size > 0 && !makerJobIds.has(sJobId));
          }
        }
        authorizedSupersededVersions.push({
          asset_id: String(sRow.asset_id),
          key: String(sRow.key),
          scope: sRow.scope as SharedAssetScope,
          project_id: sRow.project_id ? String(sRow.project_id) : null,
          finding_id: sRow.finding_id ? String(sRow.finding_id) : null,
          status: "active",
          selected_version_id: sVersionId,
          selected_version: Number(sRow.selected_version),
          selected_sha256: String(sRow.selected_sha256).toLowerCase(),
          current_version_id: String(sRow.current_version_id),
          current_version: Number(sRow.current_version),
          current_sha256: String(sRow.current_sha256).toLowerCase(),
          independence_verified: sIndependent,
        });
      }
    }
  }

  const authorizedScope: AuthorizedAssetScope = {
    project_id: projectId,
    platform_enabled: platformEnabled,
    allowed_finding_ids: ids,
    ...(isolation.require_independence_proof
      ? {
          independent_allowed_version_ids: [...independentAllowedSet],
          isolated_source_version_ids: isolatedVersionIds,
        }
      : {}),
  };

  const frozen = freezeJobSelection({
    scope: authorizedScope,
    catalog_assets: catalogAssets,
    authorized_superseded_versions: authorizedSupersededVersions,
    shared_asset_inputs: requestedInputs,
    explicitly_associated_version_ids: effectiveExplicitAssocIds,
    isolation_mode: isolationMode,
    allowed_tools: effectiveAllowedTools,
  });

  if (!frozen.input_validation.ok) {
    throw new SharedAssetInputValidationError(frozen.input_validation);
  }

  const effectiveInitialDeliveryIds = [...frozen.initial_delivery_version_ids];
  const baseRevision = frozen.selection_revision;

  const initialSet = new Set(effectiveInitialDeliveryIds);
  const explicitAssociatedSet = new Set(frozen.explicitly_associated_version_ids);
  const inputSourceByVersion = new Map(
    frozen.input_validation.accepted.map((item) => [item.version_id, item.source] as const),
  );

  const assets: SharedAssetSelection[] = frozen.candidates.map((candidate) => {
    const meta = rowMetaByVersion.get(candidate.version_id);
    const isInitial = initialSet.has(candidate.version_id);
    const inputSource = inputSourceByVersion.get(candidate.version_id);
    const basis: SharedAssetSelectionBasis[] = [];
    if (inputSource === "explicit_user_input") basis.push("explicit_user_input");
    if (inputSource === "contract_required") basis.push("contract_required");
    if (candidate.scope === "finding" && candidate.finding_id) basis.push("finding_association");
    if (isolation.restrict_candidates_to_explicit_sources && isInitial) basis.push("report_bound_source");
    if (basis.length === 0) {
      basis.push(explicitAssociatedSet.has(candidate.version_id) ? "finding_association" : "scope_candidate");
    }
    const deliveryMode: SharedAssetDeliveryState = isInitial ? "delivered" : "candidate";
    const classification: FrozenSharedAssetClassification = meta?.classification ?? {
      domains: [...(candidate.classification?.domains ?? [])],
      kinds: [...(candidate.classification?.kinds ?? [])],
      platforms: [...(candidate.classification?.platforms ?? [])],
      suggestions: {
        domains: [...(candidate.classification?.suggestions?.domains ?? [])],
        kinds: [...(candidate.classification?.suggestions?.kinds ?? [])],
        platforms: [...(candidate.classification?.suggestions?.platforms ?? [])],
      },
      revision: candidate.classification?.revision ?? 0,
    };
    const updatedAt = meta?.updatedAt ?? candidate.version_created_at ?? undefined;
    // 严格剥离 blob_uri：绝不写入 agent_snapshot_json.shared_assets。
    return {
      asset_id: candidate.asset_id,
      version_id: candidate.version_id,
      version: candidate.version,
      scope: candidate.scope,
      project_id: candidate.project_id,
      finding_id: candidate.finding_id,
      key: candidate.key,
      sha256: candidate.sha256,
      bytes: candidate.bytes,
      content_type: meta?.contentType ?? candidate.content_type ?? "application/octet-stream",
      origin: meta?.origin ?? (candidate.origin as SharedAssetOrigin) ?? "human",
      labels: meta?.labels ?? { ...(candidate.labels ?? {}) },
      ...(meta?.summary ? { summary: meta.summary } : candidate.summary ? { summary: candidate.summary } : {}),
      ...(updatedAt ? { updated_at: updatedAt, version_created_at: updatedAt } : {}),
      mount_path: meta?.mountPath ?? candidate.mount_path ?? mountPathFor(candidate.scope, candidate.finding_id, candidate.key),
      classification,
      classification_revision: classification.revision,
      initial_delivery: isInitial,
      delivery_mode: deliveryMode,
      selection_reason: basis[0]!,
      selection_basis: basis,
      lifecycle: meta?.lifecycle ?? "project_reusable",
      source_canvas_id: meta?.sourceCanvasId ?? null,
      artifact_role: meta?.artifactRole ?? "other",
      domain_tags: meta?.domainTags ?? [],
    };
  });

  const effectiveRevision = computeFrozenCatalogRevision(baseRevision, assets);
  if (assets.length > 0 && options.persistFrozenCatalog !== false) {
    await upsertSharedAssetFrozenCatalog(db, projectId, effectiveRevision, assets);
  }
  const { compactAssets, catalogRef, catalogSummary } = buildCompactSnapshotSharedAssets(assets, effectiveRevision);

  return {
    revision: effectiveRevision,
    assets,
    compactAssets,
    catalogRef,
    catalogSummary,
    isolationMode: frozen.isolation.mode,
    policy: toFrozenPolicy(
      frozen.isolation,
      effectiveInitialDeliveryIds,
      frozen.explicitly_associated_version_ids,
    ),
  };
}

/**
 * 读取报告作业的明确业务关联来源（ADR-0033 §6）：
 * - 画布创建期冻结的 `shared_asset_inputs`
 * - 画布人工消息附件 `human_message_attachments`
 * - 画布/Finding 相关作业发布的新版本
 * - 画布作业的初始交付版本与已结算 `shared_asset_deliver` (`outcome='delivered'`) 版本
 * - Finding 范围共享资产（`finding_report` 为单个 Finding，`task_report` 为本画布全部 Finding）
 */
export async function resolveExplicitReportSourceContext(
  db: typeof sql,
  input: { projectId: string; canvasId: string; findingId?: string | null },
): Promise<{
  findingIds: string[];
  explicitlyAssociatedVersionIds: string[];
  requiredVersionIds: string[];
  publishedVersionIds: string[];
}> {
  const versionIds = new Set<string>();
  const requiredVersionIds = new Set<string>();
  const publishedVersionIds = new Set<string>();
  const findingIds = new Set<string>();
  if (input.findingId) findingIds.add(input.findingId.toLowerCase());

  const [canvasRow] = await db<Array<{ target_json: Record<string, unknown> | null }>>`
    SELECT target_json FROM canvases WHERE id = ${input.canvasId} AND project_id = ${input.projectId}`;
  const rawCanvasInputs = canvasRow?.target_json && typeof canvasRow.target_json === "object"
    ? (canvasRow.target_json as Record<string, unknown>).shared_asset_inputs
    : undefined;
  if (Array.isArray(rawCanvasInputs)) {
    for (const item of rawCanvasInputs) {
      if (item && typeof item === "object" && typeof (item as { version_id?: unknown }).version_id === "string") {
        const versionId = String((item as { version_id: string }).version_id);
        versionIds.add(versionId);
        requiredVersionIds.add(versionId);
      }
    }
  }

  if (!input.findingId) {
    const canvasFindings = await db<Array<{ id: string }>>`
      SELECT f.id::text AS id
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE f.project_id = ${input.projectId} AND j.canvas_id = ${input.canvasId}`;
    for (const row of canvasFindings) findingIds.add(String(row.id).toLowerCase());
  }

  const msgAttachments = await db<Array<{ version_id: string }>>`
    SELECT DISTINCT a.version_id::text AS version_id
    FROM human_message_attachments a
    JOIN human_messages m ON m.id = a.message_id
    WHERE m.canvas_id = ${input.canvasId}
      AND a.version_id IS NOT NULL`;
  for (const row of msgAttachments) {
    if (row.version_id) {
      const versionId = String(row.version_id);
      versionIds.add(versionId);
      requiredVersionIds.add(versionId);
    }
  }

  const publishedRows = input.findingId
    ? await db<Array<{ version_id: string }>>`
        SELECT DISTINCT v.id::text AS version_id
        FROM shared_asset_versions v
        JOIN jobs j ON j.id = v.created_by_job_id
        WHERE j.project_id = ${input.projectId}
          AND j.canvas_id = ${input.canvasId}
          AND (
            j.finding_id = ${input.findingId}
            OR j.id = (SELECT f.job_id FROM findings f WHERE f.id = ${input.findingId} AND f.project_id = ${input.projectId})
          )`
    : await db<Array<{ version_id: string }>>`
        SELECT DISTINCT v.id::text AS version_id
        FROM shared_asset_versions v
        JOIN jobs j ON j.id = v.created_by_job_id
        WHERE j.project_id = ${input.projectId} AND j.canvas_id = ${input.canvasId}`;
  for (const row of publishedRows) {
    const versionId = String(row.version_id);
    versionIds.add(versionId);
    publishedVersionIds.add(versionId);
  }

  const settledDelivered = await db<Array<{ version_id: string | null }>>`
    SELECT DISTINCT e.resource_identity_json->>'version_id' AS version_id
    FROM job_attempt_effects e
    JOIN jobs j ON j.id = e.job_id
    WHERE j.project_id = ${input.projectId}
      AND j.canvas_id = ${input.canvasId}
      AND e.effect_kind = 'shared_asset_deliver'
      AND e.status = 'settled'
      AND e.settlement_json->>'outcome' = 'delivered'`;
  for (const row of settledDelivered) {
    if (row.version_id) versionIds.add(String(row.version_id));
  }

  const canvasJobs = await db<Array<{ shared_assets: unknown }>>`
    SELECT agent_snapshot_json->'shared_assets' AS shared_assets
    FROM jobs
    WHERE project_id = ${input.projectId}
      AND canvas_id = ${input.canvasId}
      AND type <> 'report'`;
  for (const jobRow of canvasJobs) {
    if (!Array.isArray(jobRow.shared_assets)) continue;
    for (const item of jobRow.shared_assets) {
      if (
        item && typeof item === "object"
        && (item as { initial_delivery?: unknown }).initial_delivery === true
        && (item as { selection_reason?: unknown }).selection_reason !== "scope_candidate"
        && typeof (item as { version_id?: unknown }).version_id === "string"
      ) {
        versionIds.add(String((item as { version_id: string }).version_id));
      }
    }
  }

  return {
    findingIds: [...findingIds].sort(),
    explicitlyAssociatedVersionIds: [...versionIds].sort(),
    requiredVersionIds: [...requiredVersionIds].sort(),
    publishedVersionIds: [...publishedVersionIds].sort(),
  };
}

/** 从快照读取初始交付条目（保留历史无 policy / 无 initial_delivery 旧快照的不可变语义）。 */
export function selectInitialDeliveredAssets(snapshot: {
  readonly shared_assets?: readonly SharedAssetSelection[] | readonly Record<string, unknown>[];
  readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
  readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
}): Array<Record<string, unknown>> {
  const all = Array.isArray(snapshot.shared_assets)
    ? snapshot.shared_assets.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : [];
  const policy = snapshot.shared_assets_policy;
  if (policy) {
    if (!policy.allow_initial_delivery) return [];
    const allowedIds = new Set(policy.initial_delivery_version_ids);
    return all.filter((item) => {
      if (item.initial_delivery === true || item.delivery_mode === "delivered") return true;
      return typeof item.version_id === "string" && allowedIds.has(item.version_id);
    });
  }
  const isoMode = snapshot.shared_assets_isolation_mode;
  if (isoMode === "catalog_readonly" || isoMode === "knowledge_isolated" || isoMode === "trial_arm_asset_free" || isoMode === "system_asset_free") {
    return [];
  }
  return all.filter((item) => {
    if (item.initial_delivery === false || item.delivery_mode === "candidate") return false;
    return true;
  });
}

/** 为 Dispatcher 准备初始交付文件：仅物化初始交付项，通过 shared_asset_blobs 查 blob_uri（不依赖快照内 blob_uri）。 */
export async function resolveInitialMaterializationFiles(
  db: typeof sql,
  snapshot: {
    readonly shared_assets?: readonly SharedAssetSelection[] | readonly Record<string, unknown>[];
    readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
    readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
    readonly shared_assets_revision?: string | null;
  },
): Promise<{
  deliveredAssets: Array<Record<string, unknown>>;
  blobUrisBySha256: Map<string, string>;
  catalog: JobSharedAssetCatalog;
}> {
  const deliveredAssets = selectInitialDeliveredAssets(snapshot);
  const blobUrisBySha256 = new Map<string, string>();
  if (deliveredAssets.length > 0) {
    const shas = [...new Set(
      deliveredAssets
        .map((item) => (typeof item.sha256 === "string" ? item.sha256.toLowerCase() : ""))
        .filter(Boolean),
    )];
    if (shas.length > 0) {
      const rows = await db<Array<{ content_sha256: string; blob_uri: string }>>`
        SELECT content_sha256, blob_uri
        FROM shared_asset_blobs
        WHERE content_sha256 = ANY(${shas}::text[])`;
      for (const row of rows) {
        blobUrisBySha256.set(String(row.content_sha256).toLowerCase(), String(row.blob_uri));
      }
    }
  }
  const catalog = buildJobSharedAssetCatalog({
    revision: snapshot.shared_assets_revision ?? null,
    assets: deliveredAssets,
    initialDeliveryOnly: true,
  });
  return { deliveredAssets, blobUrisBySha256, catalog };
}

/** 为 Executor 构造提示词片段、工作区静态目录（仅含初始交付）与运行时证据字段。 */
export function buildSharedAssetsRuntimeArtifacts(
  snapshot: {
    readonly role_kind?: string | null;
    readonly name?: string | null;
    readonly knowledge_assignment?: KnowledgeJobAssignment | null;
    readonly shared_assets?: readonly SharedAssetSelection[] | readonly Record<string, unknown>[];
    readonly shared_assets_revision?: string | null;
    readonly shared_assets_catalog_ref?: string | null;
    readonly shared_assets_catalog_summary?: FrozenSharedAssetsCatalogSummary | null;
    readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
    readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
  },
  controlToolNames: readonly string[],
  job?: { readonly type?: string | null; readonly payload_json?: unknown },
): {
  candidateCount: number;
  initialDeliveredCount: number;
  isolationMode: SharedAssetIsolationMode;
  canListCatalog: boolean;
  canRequestAssets: boolean;
  promptSuffix: string | null;
  workspaceCatalog: JobSharedAssetCatalog | null;
  componentManifestSharedAssets: Record<string, unknown>;
  runtimeEvidenceFields: {
    shared_assets_revision: string | null;
    shared_assets_isolation_mode: SharedAssetIsolationMode;
    shared_asset_candidate_count: number;
    shared_asset_initial_delivered_count: number;
    shared_asset_count: number;
  };
} {
  const allCandidates = Array.isArray(snapshot.shared_assets)
    ? snapshot.shared_assets.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : [];
  const hasListTool = controlToolNames.includes("list_shared_assets");
  const hasRequestTool = controlToolNames.includes("request_shared_asset");
  const policy = snapshot.shared_assets_policy;
  let isolationMode: SharedAssetIsolationMode =
    policy?.isolation_mode ?? snapshot.shared_assets_isolation_mode ?? "standard";
  if (snapshot.knowledge_assignment?.stage === "trial") isolationMode = "trial_arm_asset_free";
  else if (snapshot.knowledge_assignment?.source_mode === "project_collection") isolationMode = "knowledge_isolated";
  else if (job?.type === "report" || snapshot.name === "report") isolationMode = "report";
  else if (job?.type === "verify_finding" || job?.type === "verify" || snapshot.name === "verify") isolationMode = "independent_review";
  else if (snapshot.role_kind === "hub") isolationMode = "catalog_readonly";
  else if (snapshot.role_kind === "system") isolationMode = "system_asset_free";

  const isAssetFree =
    isolationMode === "knowledge_isolated"
    || isolationMode === "trial_arm_asset_free"
    || isolationMode === "system_asset_free";
  const canListCatalog = !isAssetFree && (policy ? (policy.can_list_catalog && hasListTool) : hasListTool);
  const canRequestAssets =
    isolationMode === "standard"
    && (policy ? (policy.can_request_assets && hasRequestTool) : hasRequestTool);
  const exposePromptHint = !isAssetFree && (policy ? (policy.expose_prompt_hint && hasListTool) : hasListTool);
  const deliveredAssets = isAssetFree || isolationMode === "catalog_readonly"
    ? []
    : selectInitialDeliveredAssets({
        ...snapshot,
        shared_assets_isolation_mode: isolationMode,
      });

  const summary = snapshot.shared_assets_catalog_summary;
  const candidateCount = isAssetFree ? 0 : (summary ? summary.total_count : allCandidates.length);
  const initialDeliveredCount = isAssetFree ? 0 : deliveredAssets.length;
  const unclassifiedCandidateCount = isAssetFree
    ? 0
    : (summary ? summary.unclassified_count : countUnclassifiedSharedAssetEntries(allCandidates).total);
  const unclassifiedAgentCandidateCount = isAssetFree
    ? 0
    : (summary ? summary.unclassified_agent_count : countUnclassifiedSharedAssetEntries(allCandidates).agent);

  // 严禁将候选全集灌入初始提示词；隔离/零候选作业不注入任何共享资产提示。
  let promptSuffix: string | null = null;
  if (exposePromptHint && candidateCount > 0) {
    const unclassifiedNote = unclassifiedCandidateCount > 0
      ? `（其中 ${unclassifiedCandidateCount} 个候选暂无结构化分类${unclassifiedAgentCandidateCount > 0 ? `，含 ${unclassifiedAgentCandidateCount} 个历史 Agent 产出资产` : ""}；请优先调用 list_shared_assets({}) 无过滤分页浏览，或传多词 query / prefer.keywords 按关键词检索，切勿先用 domains/kinds/platforms 精确过滤以免筛掉未分类历史资产）`
      : "（支持无过滤分页浏览，或按 query、lifecycle/role/tags、领域/类型/平台与 prefer 筛选）";
    if (canRequestAssets && initialDeliveredCount > 0) {
      promptSuffix =
        `本 Job 初始已交付 ${initialDeliveredCount} 个只读共享资产到 ${SHARED_ASSETS_READONLY_ROOT}`
        + `（授权候选目录共 ${candidateCount} 个共享资产候选；未交付候选不含 read_path）。`
        + `先调用 list_shared_assets 查阅目录${unclassifiedNote}；仅对已交付项返回 read_path，可用普通文件工具读取或 cp 到 /workspace；`
        + `确需未交付候选原件时，成对使用 list_shared_assets 返回的 (version_id, content_sha256) 调用 request_shared_asset 按需交付。`
        + `禁止修改共享目录，禁止从共享目录 publish，禁止用 HTTP/S3/curl 拉取。`;
    } else if (canRequestAssets) {
      promptSuffix =
        `本 Job 初始已交付 0 个共享资产（授权候选目录共 ${candidateCount} 个共享资产候选，未预挂载候选原件）。`
        + `先调用 list_shared_assets 查阅元数据${unclassifiedNote}（未交付候选不含 read_path），`
        + `确需原件时成对使用返回的 (version_id, content_sha256) 调用 request_shared_asset 按需交付到 ${SHARED_ASSETS_READONLY_ROOT} 后再读取；`
        + `禁止修改共享目录，禁止从共享目录 publish，禁止用 HTTP/S3/curl 拉取。`;
    } else if (initialDeliveredCount > 0) {
      promptSuffix =
        `本 Job 初始已交付 ${initialDeliveredCount} 个只读共享资产到 ${SHARED_ASSETS_READONLY_ROOT}`
        + `（授权候选目录共 ${candidateCount} 个；只读模式，不可调用 request_shared_asset）。`
        + `先调用 list_shared_assets 核对已交付项的 read_path${unclassifiedNote}再读取或 cp 到 /workspace；`
        + `禁止修改共享目录，禁止从共享目录 publish，禁止用 HTTP/S3/curl 拉取。`;
    } else {
      promptSuffix =
        `本 Job 初始已交付 0 个共享资产（授权候选目录共 ${candidateCount} 个，仅目录元数据只读可见，未挂载候选原件，不可调用 request_shared_asset）。`
        + `需要查阅授权资料元信息时调用 list_shared_assets${unclassifiedNote}；`
        + `未交付候选不含 read_path，禁止用 HTTP/S3/curl 拉取。`;
    }
  }

  // 静态目录副本仅记录初始交付文件，不写入未交付候选全集。
  const workspaceCatalog = initialDeliveredCount > 0
    ? buildJobSharedAssetCatalog({
        revision: snapshot.shared_assets_revision ?? null,
        assets: deliveredAssets,
        candidateCount,
        onDemandEnabled: canRequestAssets,
        initialDeliveryOnly: true,
      })
    : null;

  const componentManifestSharedAssets: Record<string, unknown> = {
    revision: snapshot.shared_assets_revision ?? null,
    policy_version: policy?.policy_version ?? SELECTION_POLICY_VERSION,
    isolation_mode: isolationMode,
    candidate_count: candidateCount,
    initial_delivered_count: initialDeliveredCount,
    count: initialDeliveredCount,
    can_list_catalog: canListCatalog,
    can_request_assets: canRequestAssets,
    on_demand_request_enabled: canRequestAssets,
    readonly_mount: SHARED_ASSETS_READONLY_ROOT,
    access: initialDeliveredCount > 0
      ? "read_mount_path"
      : canRequestAssets
        ? "on_demand_readonly"
        : "catalog_discovery_only",
    workspace_catalog: workspaceCatalog ? SHARED_ASSETS_WORKSPACE_CATALOG : null,
    note: "Static catalog lists initial delivered files only; query list_shared_assets for authorized candidates and call request_shared_asset (when authorized) for on-demand read-only delivery. Only confirmed delivered items expose read_path.",
  };

  const runtimeEvidenceFields = {
    shared_assets_revision: snapshot.shared_assets_revision ?? null,
    shared_assets_isolation_mode: isolationMode,
    shared_asset_candidate_count: candidateCount,
    shared_asset_initial_delivered_count: initialDeliveredCount,
    shared_asset_count: initialDeliveredCount,
  };

  return {
    candidateCount,
    initialDeliveredCount,
    isolationMode,
    canListCatalog,
    canRequestAssets,
    promptSuffix,
    workspaceCatalog,
    componentManifestSharedAssets,
    runtimeEvidenceFields,
  };
}

// ---------- list_shared_assets 游标编解码与实时权限重验 ----------

interface SharedAssetsCursorPayload {
  v: 1;
  rev: string;
  fp: string;
  offset: number;
}

function queryFingerprint(input: {
  filter: Record<string, unknown>;
  prefer: Record<string, unknown>;
  sort: string;
  lifecycle?: string;
  role?: string;
  tags?: readonly string[];
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 32);
}

export function encodeSharedAssetsCursor(payload: SharedAssetsCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeSharedAssetsCursor(
  rawCursor: string,
  expectedRevision: string,
  expectedFingerprint: string,
): { ok: true; offset: number } | { ok: false; message: string; guidance: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
  } catch {
    return {
      ok: false,
      message: "cursor 格式无效，无法解析分页游标。",
      guidance: "请移除 cursor 并从 offset=0 重新调用 list_shared_assets。",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      message: "cursor 内容非法。",
      guidance: "请仅原样传回上一页返回的 next_cursor，不要手工构造或注入额外字段。",
    };
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "fp,offset,rev,v") {
    return {
      ok: false,
      message: "cursor 包含未授权字段或缺少必需字段。",
      guidance: "游标仅绑定本 Job 的 shared_assets_revision 与当前查询条件，不得携带项目切换或额外参数。",
    };
  }
  if (record.v !== 1 || typeof record.offset !== "number" || !Number.isSafeInteger(record.offset) || record.offset < 0) {
    return {
      ok: false,
      message: "cursor 版本或偏移量无效。",
      guidance: "请移除 cursor 并重新查询首页。",
    };
  }
  if (record.rev !== expectedRevision) {
    return {
      ok: false,
      message: "cursor 与当前 Job 的 shared_assets_revision 不一致。",
      guidance: "游标不能跨作业或跨快照修订复用；请去掉 cursor 从首页重新查询。",
    };
  }
  if (record.fp !== expectedFingerprint) {
    return {
      ok: false,
      message: "cursor 与本次筛选、偏好或排序条件不一致。",
      guidance: "修改筛选条件、prefer 或 sort 后，请省略 cursor 从 offset=0 重新分页。",
    };
  }
  return { ok: true, offset: record.offset };
}

export interface LiveSharedAssetAuthorizationState {
  readonly authorizedVersionIds: ReadonlySet<string>;
  readonly settledDeliveredVersionIds: ReadonlySet<string>;
  readonly nonDeliveredEffectVersionIds: ReadonlySet<string>;
  readonly deliveredReadPaths: ReadonlyMap<string, string>;
}

/**
 * 实时重验当前冻结候选的活跃状态、项目/平台开关与 Finding 归属，并读取当前 Attempt 已确认交付记录。
 * 先判权再计数：被撤权、关停平台或隔离/归档的候选立即从目录发现中移除且不计入总数（反例 08、15）。
 */
export async function resolveLiveSharedAssetAuthorization(
  db: typeof sql,
  input: {
    readonly jobId: string;
    readonly attemptId: string | null;
    readonly projectId: string;
    readonly findingIds: readonly string[];
    readonly candidateVersionIds: readonly string[];
  },
): Promise<LiveSharedAssetAuthorizationState> {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validCandidateIds = [...new Set(input.candidateVersionIds.filter((id) => uuidRe.test(id)))];
  const allowedFindingIds = [...new Set(input.findingIds.filter((id) => uuidRe.test(id)).map((id) => id.toLowerCase()))];

  const authorizedVersionIds = new Set<string>();
  if (validCandidateIds.length > 0) {
    const [policyRow] = await db<Array<{ platform_enabled: boolean }>>`
      SELECT COALESCE(platform_enabled, false) AS platform_enabled
      FROM shared_asset_project_policies
      WHERE project_id = ${input.projectId}`;
    const platformEnabled = policyRow?.platform_enabled === true;

    const liveRows = await db<Array<{ version_id: string }>>`
      SELECT v.id::text AS version_id
      FROM shared_asset_versions v
      JOIN shared_assets a ON a.id = v.asset_id
      WHERE v.id = ANY(${validCandidateIds}::uuid[])
        AND a.status = 'active'
        AND (
          (a.scope_type = 'project' AND a.project_id = ${input.projectId})
          OR (a.scope_type = 'platform' AND ${platformEnabled})
          OR (a.scope_type = 'finding' AND a.project_id = ${input.projectId}
              AND a.finding_id = ANY(${allowedFindingIds.length ? allowedFindingIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
        )`;
    for (const row of liveRows) authorizedVersionIds.add(String(row.version_id));
  }

  const settledDeliveredVersionIds = new Set<string>();
  const nonDeliveredEffectVersionIds = new Set<string>();
  const deliveredReadPaths = new Map<string, string>();
  if (input.attemptId && uuidRe.test(input.attemptId) && uuidRe.test(input.jobId)) {
    const effectRows = await db<Array<{
      version_id: string | null;
      status: string;
      outcome: string | null;
      read_path: string | null;
    }>>`
      SELECT resource_identity_json->>'version_id' AS version_id,
             status,
             settlement_json->>'outcome' AS outcome,
             settlement_json->>'read_path' AS read_path
      FROM job_attempt_effects
      WHERE job_id = ${input.jobId}
        AND attempt_id = ${input.attemptId}
        AND effect_kind = 'shared_asset_deliver'`;
    for (const row of effectRows) {
      if (!row.version_id) continue;
      if (row.status === "settled" && row.outcome === "delivered") {
        settledDeliveredVersionIds.add(String(row.version_id));
        if (typeof row.read_path === "string" && row.read_path.trim()) {
          deliveredReadPaths.set(String(row.version_id), row.read_path.trim());
        }
      } else {
        nonDeliveredEffectVersionIds.add(String(row.version_id));
      }
    }
    for (const deliveredId of settledDeliveredVersionIds) {
      nonDeliveredEffectVersionIds.delete(deliveredId);
    }
  }

  return {
    authorizedVersionIds,
    settledDeliveredVersionIds,
    nonDeliveredEffectVersionIds,
    deliveredReadPaths,
  };
}

export interface ListSharedAssetsResultItem extends Omit<ProjectedCatalogListItem, "read_path"> {
  readonly sha256: string;
  readonly labels?: Record<string, string>;
  readonly updated_at?: string;
  readonly delivered: boolean;
  readonly initial_delivery: boolean;
  readonly lifecycle?: SharedAssetLifecycle;
  readonly source_canvas_id?: string | null;
  readonly artifact_role?: SharedAssetArtifactRole;
  readonly domain_tags?: string[];
  /** 仅本 Attempt 已确认交付且允许可读的条目返回；未交付候选严禁携带此字段。 */
  readonly read_path?: string;
  readonly mount_path?: string;
}

export interface ListSharedAssetsOperationResult {
  readonly readonly: true;
  readonly revision: string | null;
  readonly policy_version: string;
  readonly isolation_mode: SharedAssetIsolationMode;
  readonly can_list_catalog: boolean;
  readonly can_request_assets: boolean;
  readonly candidate_count: number;
  readonly delivered_count: number;
  readonly unclassified_candidate_count: number;
  readonly unclassified_agent_candidate_count: number;
  readonly discovery_hint?: string;
  readonly assets: readonly ListSharedAssetsResultItem[];
  readonly total: number;
  readonly counts: {
    readonly total: number;
    readonly exact: number;
    readonly suggested: number;
    readonly delivered: number;
    readonly facets: FacetCounts;
  };
  readonly limit: number;
  readonly offset: number;
  readonly next_offset: number | null;
  readonly next_cursor: string | null;
}

/** 统计未填充任何有效结构化分类（domains/kinds/platforms 全空）的候选条目数量与其中 origin="agent" 数量。 */
export function countUnclassifiedSharedAssetEntries(
  entries: readonly { readonly origin?: unknown; readonly classification?: unknown }[],
): { readonly total: number; readonly agent: number } {
  let total = 0;
  let agent = 0;
  for (const entry of entries) {
    const cls = entry.classification && typeof entry.classification === "object" && !Array.isArray(entry.classification)
      ? (entry.classification as { domains?: unknown; kinds?: unknown; platforms?: unknown })
      : null;
    const hasDomains = Array.isArray(cls?.domains) && cls.domains.length > 0;
    const hasKinds = Array.isArray(cls?.kinds) && cls.kinds.length > 0;
    const hasPlatforms = Array.isArray(cls?.platforms) && cls.platforms.length > 0;
    if (!hasDomains && !hasKinds && !hasPlatforms) {
      total += 1;
      if (entry.origin === "agent") agent += 1;
    }
  }
  return { total, agent };
}

function snapshotEntryToFrozenCandidate(raw: Record<string, unknown>, index: number): FrozenCandidateAsset {
  const versionId = typeof raw.version_id === "string" && raw.version_id.trim()
    ? raw.version_id.trim()
    : `legacy-${index}`;
  const assetId = typeof raw.asset_id === "string" && raw.asset_id.trim() ? raw.asset_id.trim() : versionId;
  const scopeRaw = raw.scope;
  const scope: SharedAssetScope = scopeRaw === "platform" || scopeRaw === "finding" ? scopeRaw : "project";
  const key = typeof raw.key === "string" && raw.key.trim() ? raw.key : "unknown";
  const sha256 = typeof raw.sha256 === "string" && raw.sha256.trim()
    ? raw.sha256.toLowerCase()
    : typeof raw.content_sha256 === "string" ? raw.content_sha256.toLowerCase() : "0".repeat(64);
  const labels = cleanLabels(raw.labels);
  const summary = typeof raw.summary === "string" && raw.summary.trim()
    ? raw.summary.trim()
    : typeof labels.summary === "string" && labels.summary.trim()
      ? labels.summary.trim()
      : null;
  const updatedAt = isoString(raw.version_created_at ?? raw.updated_at);
  const mountPath = typeof raw.mount_path === "string" && raw.mount_path.trim()
    ? raw.mount_path.trim()
    : typeof raw.read_path === "string" && raw.read_path.trim()
      ? raw.read_path.trim()
      : undefined;
  const clsRaw = raw.classification && typeof raw.classification === "object" && !Array.isArray(raw.classification)
    ? raw.classification as Record<string, unknown>
    : undefined;
  const sugRaw = clsRaw?.suggestions && typeof clsRaw.suggestions === "object" && !Array.isArray(clsRaw.suggestions)
    ? clsRaw.suggestions as Record<string, unknown>
    : undefined;
  return {
    asset_id: assetId,
    version_id: versionId,
    version: typeof raw.version === "number" && Number.isSafeInteger(raw.version) ? raw.version : 1,
    scope,
    project_id: typeof raw.project_id === "string" ? raw.project_id : null,
    finding_id: typeof raw.finding_id === "string" ? raw.finding_id : null,
    key,
    sha256,
    bytes: typeof raw.bytes === "number" && Number.isFinite(raw.bytes) ? raw.bytes : 0,
    content_type: typeof raw.content_type === "string" ? raw.content_type : undefined,
    origin: typeof raw.origin === "string" ? raw.origin : undefined,
    status: "active",
    summary,
    labels,
    version_created_at: updatedAt ?? null,
    classification: clsRaw
      ? {
          domains: Array.isArray(clsRaw.domains) ? clsRaw.domains as AssetDomain[] : [],
          kinds: Array.isArray(clsRaw.kinds) ? clsRaw.kinds as AssetKind[] : [],
          platforms: Array.isArray(clsRaw.platforms) ? clsRaw.platforms as AssetPlatform[] : [],
          suggestions: sugRaw
            ? {
                domains: Array.isArray(sugRaw.domains) ? sugRaw.domains as AssetDomain[] : [],
                kinds: Array.isArray(sugRaw.kinds) ? sugRaw.kinds as AssetKind[] : [],
                platforms: Array.isArray(sugRaw.platforms) ? sugRaw.platforms as AssetPlatform[] : [],
              }
            : undefined,
          revision: typeof clsRaw.revision === "number"
            ? clsRaw.revision
            : typeof raw.classification_revision === "number"
              ? raw.classification_revision
              : 0,
        }
      : undefined,
    mount_path: mountPath,
  };
}

/**
 * 纯函数执行 `list_shared_assets` 筛选、排序、游标校验与交付路径门禁；
 * 由 `executeListSharedAssetsForJob` 在实时权限重验之后调用。
 */
export function queryJobSharedAssetsCatalog(input: {
  readonly snapshot: {
    readonly shared_assets?: readonly SharedAssetSelection[] | readonly Record<string, unknown>[];
    readonly shared_assets_revision?: string | null;
    readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
    readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
    readonly platform_tools?: readonly string[];
  };
  readonly rawInput: Record<string, unknown>;
  /** 可选实时权限白名单（undefined 表示离线单测不跳过字段校验，传入 Set 时仅保留集合内版本）。 */
  readonly liveAuthorizedVersionIds?: ReadonlySet<string>;
  /** 当前 Attempt 运行中已确认交付的 version_id（`job_attempt_effects` settled+delivered）。 */
  readonly runtimeDeliveredVersionIds?: ReadonlySet<string>;
  /** 若提供，覆盖默认初始交付推导，仅以该集合作为本 Attempt 权威已交付集（供离线/控制面精确投影）。 */
  readonly authoritativeDeliveredVersionIds?: ReadonlySet<string>;
  /** 本 Attempt 在 `job_attempt_effects` 中明确非 delivered（effect_pending/unknown/not_delivered）的版本，绝不暴露 read_path。 */
  readonly nonDeliveredEffectVersionIds?: ReadonlySet<string>;
  /** 可选已确认交付条目的权威 read_path 映射。 */
  readonly deliveredReadPaths?: ReadonlyMap<string, string>;
}): ListSharedAssetsOperationResult {
  const { snapshot, rawInput } = input;
  const rawFilter: SharedAssetQueryFilter = {
    ...(rawInput.scope !== undefined ? { scope: rawInput.scope as SharedAssetScope } : {}),
    ...(rawInput.prefix !== undefined ? { prefix: rawInput.prefix as string } : {}),
    ...(rawInput.query !== undefined ? { query: rawInput.query as string } : {}),
    ...(rawInput.labels !== undefined ? { labels: rawInput.labels as Record<string, string> } : {}),
    ...(rawInput.domains !== undefined ? { domains: rawInput.domains as string[] } : {}),
    ...(rawInput.kinds !== undefined ? { kinds: rawInput.kinds as string[] } : {}),
    ...(rawInput.platforms !== undefined ? { platforms: rawInput.platforms as string[] } : {}),
    ...(rawInput.unclassified !== undefined ? { unclassified: rawInput.unclassified as string[] } : {}),
    ...(rawInput.match !== undefined ? { match: rawInput.match as "exact" | "suggested" } : {}),
  };
  const rawPrefer: SharedAssetPreferenceInput | undefined =
    rawInput.prefer && typeof rawInput.prefer === "object" && !Array.isArray(rawInput.prefer)
      ? rawInput.prefer as SharedAssetPreferenceInput
      : undefined;

  const filterCheck = validateAndNormalizeQueryFilter(rawFilter);
  const preferCheck = normalizePreferences(rawPrefer);
  const validationErrors = [
    ...(filterCheck.ok ? [] : filterCheck.errors),
    ...(preferCheck.ok ? [] : preferCheck.errors),
  ];
  if (validationErrors.length > 0 || !filterCheck.ok || !preferCheck.ok) {
    const first = validationErrors[0]!;
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", first.message, {
      statusCode: 422,
      errorCode: first.code,
      retryable: true,
      category: "model_correctable",
      path: first.field,
      next_action: first.guidance,
      details: first.allowed_values ? { expected: { allowed_values: [...first.allowed_values] } } : undefined,
    });
  }

  const rawSort = rawInput.sort;
  const sortMode: "relevance" | "key" | "newest" =
    rawSort === "key" || rawSort === "newest" || rawSort === "relevance"
      ? rawSort
      : "relevance";

  const reqLifecycle = typeof rawInput.lifecycle === "string" ? rawInput.lifecycle.trim() : "";
  if (reqLifecycle && !(sharedAssetLifecycles as readonly string[]).includes(reqLifecycle)) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", `lifecycle 参数非法：${reqLifecycle}。`, {
      statusCode: 422,
      errorCode: "invalid_asset_lifecycle",
      retryable: true,
      category: "model_correctable",
      path: "lifecycle",
      next_action: `请将 lifecycle 设为 ${sharedAssetLifecycles.join(" 或 ")}，或省略该参数。`,
      details: { expected: { allowed_values: [...sharedAssetLifecycles] } },
    });
  }
  const reqRole = typeof rawInput.role === "string" ? rawInput.role.trim().toLowerCase() : "";
  if (reqRole && !(sharedAssetArtifactRoles as readonly string[]).includes(reqRole)) {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", `role 参数非法：${reqRole}。`, {
      statusCode: 422,
      errorCode: "invalid_asset_role",
      retryable: true,
      category: "model_correctable",
      path: "role",
      next_action: `请将 role 设为 ${sharedAssetArtifactRoles.join("、")} 之一，或省略该参数。`,
      details: { expected: { allowed_values: [...sharedAssetArtifactRoles] } },
    });
  }
  const reqTags = Array.isArray(rawInput.tags)
    ? [...new Set(rawInput.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim().toLowerCase()))]
        .sort()
        .slice(0, MAX_SHARED_ASSET_DOMAIN_TAGS)
    : [];

  const revision = snapshot.shared_assets_revision ?? "";
  const fp = queryFingerprint({
    filter: filterCheck.filter as unknown as Record<string, unknown>,
    prefer: preferCheck.preferences as unknown as Record<string, unknown>,
    sort: sortMode,
    ...(reqLifecycle ? { lifecycle: reqLifecycle } : {}),
    ...(reqRole ? { role: reqRole } : {}),
    ...(reqTags.length ? { tags: reqTags } : {}),
  });

  let offset = Number.isSafeInteger(rawInput.offset) ? Math.max(0, Number(rawInput.offset)) : 0;
  if (typeof rawInput.cursor === "string" && rawInput.cursor.trim()) {
    const decoded = decodeSharedAssetsCursor(rawInput.cursor.trim(), revision, fp);
    if (!decoded.ok) {
      throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", decoded.message, {
        statusCode: 422,
        errorCode: "invalid_shared_assets_cursor",
        retryable: true,
        category: "model_correctable",
        path: "cursor",
        next_action: decoded.guidance,
      });
    }
    offset = decoded.offset;
  }
  const rawLimit = Number.isSafeInteger(rawInput.limit) ? Number(rawInput.limit) : 100;
  const limit = Math.max(0, Math.min(rawLimit, 100));

  const policy = snapshot.shared_assets_policy;
  const allowedTools = snapshot.platform_tools ?? ["list_shared_assets"];
  const isolationMode: JobIsolationMode =
    policy?.isolation_mode ?? snapshot.shared_assets_isolation_mode ?? "standard";
  const baseIsolation = resolveJobIsolationPolicy(isolationMode, allowedTools);
  const isolation: JobIsolationPolicyDecision = policy
    ? {
        ...baseIsolation,
        can_list_catalog: policy.can_list_catalog && baseIsolation.can_list_catalog,
        can_request_assets: policy.can_request_assets && baseIsolation.can_request_assets,
        allow_initial_delivery: policy.allow_initial_delivery,
        expose_prompt_hint: policy.expose_prompt_hint,
      }
    : baseIsolation;

  const rawEntries = Array.isArray(snapshot.shared_assets)
    ? snapshot.shared_assets.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : [];
  const rawEntryByVersion = new Map<string, Record<string, unknown>>();
  for (const entry of rawEntries) {
    if (typeof entry.version_id === "string" && entry.version_id.trim()) {
      rawEntryByVersion.set(entry.version_id.trim(), entry);
    }
  }
  const allCandidates = rawEntries.map((entry, idx) => snapshotEntryToFrozenCandidate(entry, idx));
  const authorizedLiveCandidates = allCandidates.filter(
    (c) => !input.liveAuthorizedVersionIds || input.liveAuthorizedVersionIds.has(c.version_id),
  );
  const filteredCandidates = authorizedLiveCandidates.filter((c) => {
    const raw = rawEntryByVersion.get(c.version_id);
    if (reqLifecycle && (raw?.lifecycle ?? "project_reusable") !== reqLifecycle) return false;
    if (reqRole && (raw?.artifact_role ?? "other") !== reqRole) return false;
    if (reqTags.length > 0) {
      const entryTags = new Set(readStoredDomainTags(raw?.domain_tags));
      if (!reqTags.every((t) => entryTags.has(t))) return false;
    }
    return true;
  });

  const initialDelivered = selectInitialDeliveredAssets(snapshot);
  const initialDeliveredVersionIds = initialDelivered
    .map((entry, idx) => (typeof entry.version_id === "string" && entry.version_id.trim() ? entry.version_id.trim() : `legacy-${idx}`))
    .filter((id) =>
      (!input.liveAuthorizedVersionIds || input.liveAuthorizedVersionIds.has(id))
      && !input.nonDeliveredEffectVersionIds?.has(id),
    );
  const initialSet = new Set(initialDeliveredVersionIds);
  const deliveredSet = new Set<string>(
    input.authoritativeDeliveredVersionIds
      ? [...input.authoritativeDeliveredVersionIds].filter((id) =>
          (!input.liveAuthorizedVersionIds || input.liveAuthorizedVersionIds.has(id))
          && !input.nonDeliveredEffectVersionIds?.has(id),
        )
      : initialDeliveredVersionIds,
  );
  if (!input.authoritativeDeliveredVersionIds) {
    for (const id of input.runtimeDeliveredVersionIds ?? []) {
      if (!input.liveAuthorizedVersionIds || input.liveAuthorizedVersionIds.has(id)) {
        deliveredSet.add(id);
      }
    }
  }

  const explicitlyAssociatedVersionIds = policy?.explicitly_associated_version_ids ?? [];
  const frozenSelection: FrozenJobSelection = {
    policy_version: SELECTION_POLICY_VERSION,
    selection_revision: revision,
    isolation,
    candidates: filteredCandidates,
    initial_delivery_version_ids: initialDeliveredVersionIds,
    explicitly_associated_version_ids: explicitlyAssociatedVersionIds,
    suppressed_count: allCandidates.length - authorizedLiveCandidates.length,
    input_validation: {
      ok: true,
      accepted: [],
      deduplicated_count: 0,
      errors: [],
      requires_user_confirmation: false,
      preserve_draft: false,
    },
  };

  const effectivePrefer: SharedAssetPreferenceInput | undefined = sortMode === "newest"
    ? { ...(rawPrefer ?? {}), prefer_newest: true }
    : rawPrefer;

  const queried = queryFrozenSelection(frozenSelection, {
    filter: rawFilter,
    prefer: effectivePrefer,
    delivered_version_ids: [...deliveredSet],
  });

  const candidateByVersion = new Map(filteredCandidates.map((c) => [c.version_id, c]));
  let orderedItems = [...queried.items];
  if (sortMode === "key") {
    orderedItems.sort((a, b) =>
      normalizeLogicalPath(a.key).localeCompare(normalizeLogicalPath(b.key))
      || a.version_id.localeCompare(b.version_id),
    );
  } else if (sortMode === "newest") {
    const timeOf = (versionId: string) => {
      const iso = candidateByVersion.get(versionId)?.version_created_at;
      const ms = iso ? Date.parse(iso) : Number.NEGATIVE_INFINITY;
      return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
    };
    orderedItems.sort((a, b) => {
      const diff = timeOf(b.version_id) - timeOf(a.version_id);
      return diff !== 0
        ? diff
        : normalizeLogicalPath(a.key).localeCompare(normalizeLogicalPath(b.key))
          || a.version_id.localeCompare(b.version_id);
    });
  }

  const deliveredCount = orderedItems.filter((item) => item.availability === "delivered").length;
  const pageItems = orderedItems.slice(offset, offset + limit).map((item): ListSharedAssetsResultItem => {
    const source = candidateByVersion.get(item.version_id);
    const isDelivered = item.availability === "delivered" && Boolean(item.read_path);
    const labels = source?.labels && Object.keys(source.labels).length > 0 ? { ...source.labels } : undefined;
    const updatedAt = source?.version_created_at ?? undefined;
    const rawMeta = rawEntryByVersion.get(item.version_id);
    const entryTags = readStoredDomainTags(rawMeta?.domain_tags);
    const base: ListSharedAssetsResultItem = {
      asset_id: item.asset_id,
      version_id: item.version_id,
      version: item.version,
      scope: item.scope,
      key: item.key,
      sha256: item.content_sha256,
      content_sha256: item.content_sha256,
      bytes: item.bytes,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(labels ? { labels } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
      ...(rawMeta?.lifecycle ? { lifecycle: rawMeta.lifecycle as SharedAssetLifecycle } : {}),
      ...(rawMeta?.source_canvas_id !== undefined ? { source_canvas_id: (rawMeta.source_canvas_id as string | null) ?? null } : {}),
      ...(rawMeta?.artifact_role ? { artifact_role: rawMeta.artifact_role as SharedAssetArtifactRole } : {}),
      ...(entryTags.length > 0 ? { domain_tags: entryTags } : {}),
      classification: item.classification,
      reasons: item.reasons as readonly RankingReasonCode[],
      availability: item.availability,
      delivered: isDelivered,
      initial_delivery: initialSet.has(item.version_id),
    };
    // 严格门禁：仅对本 Attempt 已确认交付的条目返回 read_path（及 mount_path），未交付候选严禁返回。
    const resolvedReadPath = isDelivered
      ? (input.deliveredReadPaths?.get(item.version_id) ?? item.read_path)
      : undefined;
    return isDelivered && resolvedReadPath
      ? { ...base, read_path: resolvedReadPath, mount_path: resolvedReadPath }
      : base;
  });

  const nextOffset = offset + pageItems.length < orderedItems.length ? offset + pageItems.length : null;
  const nextCursor = nextOffset !== null
    ? encodeSharedAssetsCursor({ v: 1, rev: revision, fp, offset: nextOffset })
    : null;

  const catalogAccessible = queried.can_list_catalog && !isolation.clear_candidates;
  const unclassifiedStats = catalogAccessible
    ? countUnclassifiedSharedAssetEntries(authorizedLiveCandidates)
    : { total: 0, agent: 0 };
  const usedExactFacetFilter =
    filterCheck.filter.match === "exact"
    && (filterCheck.filter.domains.length > 0
      || filterCheck.filter.kinds.length > 0
      || filterCheck.filter.platforms.length > 0);
  const discoveryHint = unclassifiedStats.total > 0
    ? (usedExactFacetFilter && orderedItems.length === 0
      ? `当前精确分类筛选（domains/kinds/platforms）命中 0 条，但授权目录仍有 ${unclassifiedStats.total} 个未分类候选资产${unclassifiedStats.agent > 0 ? `（含 ${unclassifiedStats.agent} 个历史 Agent 产出资产）` : ""}；请改用无过滤分页 list_shared_assets({}) 或按多词 query / prefer.keywords 检索。`
      : `当前授权目录含 ${unclassifiedStats.total} 个暂无结构化分类的候选资产${unclassifiedStats.agent > 0 ? `（含 ${unclassifiedStats.agent} 个历史 Agent 产出资产）` : ""}；建议优先无过滤分页浏览或按多词 query / prefer.keywords 检索，避免精确 domains/kinds/platforms 过滤漏检历史资产。`)
    : undefined;

  return {
    readonly: true,
    revision: snapshot.shared_assets_revision ?? null,
    policy_version: policy?.policy_version ?? SELECTION_POLICY_VERSION,
    isolation_mode: isolation.mode,
    can_list_catalog: queried.can_list_catalog,
    can_request_assets: queried.can_request_assets,
    candidate_count: catalogAccessible ? authorizedLiveCandidates.length : 0,
    delivered_count: deliveredCount,
    unclassified_candidate_count: unclassifiedStats.total,
    unclassified_agent_candidate_count: unclassifiedStats.agent,
    ...(discoveryHint ? { discovery_hint: discoveryHint } : {}),
    assets: pageItems,
    total: orderedItems.length,
    counts: {
      total: queried.counts.total,
      exact: queried.counts.exact,
      suggested: queried.counts.suggested,
      delivered: deliveredCount,
      facets: queried.counts.facets,
    },
    limit,
    offset,
    next_offset: nextOffset,
    next_cursor: nextCursor,
  };
}

/** 生产路径执行 `list_shared_assets`：先校验隔离边界并实时重验数据库权限与已确认交付记录，再筛选排序分页。 */
export async function executeListSharedAssetsForJob(
  db: typeof sql,
  input: {
    readonly jobId: string;
    readonly jobType?: string | null;
    readonly attemptId: string | null;
    readonly projectId: string;
    readonly findingIds: readonly string[];
    readonly snapshot: {
      readonly role_kind?: string | null;
      readonly name?: string | null;
      readonly knowledge_assignment?: KnowledgeJobAssignment | null;
      readonly shared_assets?: readonly SharedAssetSelection[] | readonly Record<string, unknown>[];
      readonly shared_assets_revision?: string | null;
      readonly shared_assets_catalog_ref?: string | null;
      readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
      readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
      readonly platform_tools?: readonly string[];
    };
    readonly rawInput: Record<string, unknown>;
  },
): Promise<ListSharedAssetsOperationResult> {
  const isoMode = input.snapshot.knowledge_assignment?.stage === "trial"
    ? "trial_arm_asset_free"
    : input.snapshot.knowledge_assignment?.source_mode === "project_collection"
      ? "knowledge_isolated"
      : input.snapshot.shared_assets_policy?.isolation_mode
        ?? input.snapshot.shared_assets_isolation_mode
        ?? (input.snapshot.role_kind === "system" && input.jobType !== "report" && input.jobType !== "verify_finding" && input.jobType !== "verify" ? "system_asset_free" : "standard");
  if (isoMode === "knowledge_isolated" || isoMode === "trial_arm_asset_free" || isoMode === "system_asset_free") {
    throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "当前作业处于隔离模式，不允许浏览共享资产目录。", {
      statusCode: 403,
      errorCode: "shared_asset_request_forbidden",
      retryable: false,
      category: "permanent_failure",
    });
  }
  let rawEntries: Array<SharedAssetSelection | Record<string, unknown>>;
  try {
    rawEntries = await hydrateSnapshotSharedAssets(db, input.projectId, input.snapshot);
  } catch (err) {
    if (err instanceof SharedAssetFrozenCatalogUnavailableError) {
      throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", "本作业的冻结共享资产目录暂不可用，禁止回退读取实时目录。", {
        statusCode: 503,
        errorCode: "shared_asset_frozen_catalog_unavailable",
        retryable: true,
        category: "transient_retryable",
      });
    }
    throw err;
  }
  const hydratedSnapshot = { ...input.snapshot, shared_assets: rawEntries as SharedAssetSelection[] };
  const candidateVersionIds = rawEntries
    .map((entry) => (typeof (entry as Record<string, unknown>).version_id === "string" ? String((entry as Record<string, unknown>).version_id).trim() : ""))
    .filter(Boolean);

  // 若快照条目含标准 UUID version_id，执行数据库实时权限重验与 Attempt 交付状态查询；
  // 无 version_id 的离线历史夹具不跳过字段与交付门禁。
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const hasUuidCandidates = candidateVersionIds.some((id) => uuidRe.test(id));
  const live = hasUuidCandidates
    ? await resolveLiveSharedAssetAuthorization(db, {
        jobId: input.jobId,
        attemptId: input.attemptId,
        projectId: input.projectId,
        findingIds: input.findingIds,
        candidateVersionIds,
      })
    : undefined;

  return queryJobSharedAssetsCatalog({
    snapshot: hydratedSnapshot,
    rawInput: input.rawInput,
    liveAuthorizedVersionIds: live?.authorizedVersionIds,
    runtimeDeliveredVersionIds: live?.settledDeliveredVersionIds,
    nonDeliveredEffectVersionIds: live?.nonDeliveredEffectVersionIds,
    deliveredReadPaths: live?.deliveredReadPaths,
  });
}

/**
 * 默认 `job_shared_asset_versions` 写放大治理上限：
 * - 非显式引用/未挂载的普通 `scope_candidate` 不再全量复制进 `job_shared_asset_versions`；
 * - 显式输入（`explicit_user_input` / `contract_required`）、Finding 关联（`finding_association`）、
 *   报告绑定（`report_bound_source`）与初始交付（`initial_delivery === true`）条目始终写入；
 * - `catalog_readonly` / `system_asset_free` / `knowledge_isolated` / `trial_arm_asset_free` 仅写入显式引用条目（无显式引用则为 0 行），
 *   保留 `agent_snapshot_json.shared_assets` 与 `list_shared_assets` 完整目录查询能力；
 * - 对业务 Worker 未显式指定时，仅将有限的高相关/近期候选（上限 `DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT`）写入
 *   `job_shared_asset_versions`，其余候选仍可按需通过 `list_shared_assets` + `request_shared_asset` 访问（并在实际交付结算时补写绑定行）。
 */
export const DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT = 32;

const EXPLICIT_RECORD_BASES: ReadonlySet<string> = new Set([
  "explicit_user_input",
  "contract_required",
  "finding_association",
  "report_bound_source",
]);

const NON_CONSUMING_ISOLATION_MODES: ReadonlySet<SharedAssetIsolationMode> = new Set([
  "catalog_readonly",
  "independent_review",
  "report",
  "system_asset_free",
  "knowledge_isolated",
  "trial_arm_asset_free",
]);

function isExplicitlyBoundSharedAsset(asset: SharedAssetSelection): boolean {
  if (asset.initial_delivery === true) return true;
  if (asset.scope === "finding" && Boolean(asset.finding_id)) return true;
  if (EXPLICIT_RECORD_BASES.has(asset.selection_reason)) return true;
  if (Array.isArray(asset.selection_basis) && asset.selection_basis.some((basis) => EXPLICIT_RECORD_BASES.has(basis))) {
    return true;
  }
  return false;
}

function assetUpdatedAtMs(asset: SharedAssetSelection): number {
  const raw = asset.version_created_at ?? asset.updated_at;
  if (typeof raw !== "string" || !raw.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/**
 * 筛选需要持久化到 `job_shared_asset_versions` 的共享资产版本集合，消除全项目盲挂写放大：
 * 1. 所有显式绑定/初始交付/Finding 关联/报告绑定条目无条件保留；
 * 2. 控制/编排/盲审/零资产隔离模式（`catalog_readonly`、`independent_review`、`system_asset_free`、`knowledge_isolated`、`trial_arm_asset_free`）
 *    不盲挂全项目 `scope_candidate`，仅持久化显式绑定条目（例如 Hub 显式 `shared_asset_inputs`、Verify 经独立性核准的初始交付归档）；
 * 3. `standard` 业务 Worker 对其余 `scope_candidate` 执行确定性优先级裁剪（human/system 来源优先于 agent，近期版本优先，按逻辑路径与 version_id 稳定破平），
 *    上限 `maxScopeCandidates`（默认 32）；未写入绑定表的候选仍在 `agent_snapshot_json.shared_assets` 中受冻结上限约束，
 *    可通过 `list_shared_assets` 检索并在 `request_shared_asset` 实际交付结算时按需落库。
 */
export function selectSharedAssetsForJobVersionBinding(
  assets: readonly SharedAssetSelection[],
  options?: {
    readonly isolationMode?: SharedAssetIsolationMode | null;
    readonly maxScopeCandidates?: number;
  },
): SharedAssetSelection[] {
  if (assets.length === 0) return [];
  const seen = new Set<string>();
  const explicit: SharedAssetSelection[] = [];
  const scopeCandidates: SharedAssetSelection[] = [];

  for (const asset of assets) {
    if (!asset?.version_id || seen.has(asset.version_id)) continue;
    seen.add(asset.version_id);
    if (isExplicitlyBoundSharedAsset(asset)) {
      explicit.push(asset);
    } else {
      scopeCandidates.push(asset);
    }
  }

  const mode = options?.isolationMode ?? null;
  if (mode && NON_CONSUMING_ISOLATION_MODES.has(mode)) {
    return explicit;
  }

  const cap = options?.maxScopeCandidates === undefined
    ? DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT
    : Math.max(0, Math.trunc(options.maxScopeCandidates));
  if (scopeCandidates.length <= cap) {
    return [...explicit, ...scopeCandidates];
  }

  // 确定性有界筛选：人工/系统维护资产优先于 Agent 产出，再按最近更新时间降序，最后按规范化路径与 version_id 稳定破平。
  const rankedScope = [...scopeCandidates].sort((a, b) => {
    const aOriginRank = a.origin === "agent" ? 1 : 0;
    const bOriginRank = b.origin === "agent" ? 1 : 0;
    if (aOriginRank !== bOriginRank) return aOriginRank - bOriginRank;
    const aScopeRank = a.scope === "project" ? 0 : a.scope === "platform" ? 1 : 2;
    const bScopeRank = b.scope === "project" ? 0 : b.scope === "platform" ? 1 : 2;
    if (aScopeRank !== bScopeRank) return aScopeRank - bScopeRank;
    const timeDiff = assetUpdatedAtMs(b) - assetUpdatedAtMs(a);
    if (timeDiff !== 0) return timeDiff;
    return normalizeLogicalPath(a.key).localeCompare(normalizeLogicalPath(b.key))
      || a.version_id.localeCompare(b.version_id);
  });

  return [...explicit, ...rankedScope.slice(0, cap)];
}

/** 从原冻结快照解析 `rerun-current` 需要保留的隔离模式与当前有效显式输入（按当前版本重算）。 */
export async function resolveRerunCurrentSharedAssetOptions(
  db: typeof sql,
  job: Record<string, unknown>,
  findingIds: readonly string[],
): Promise<ResolveSharedAssetSelectionOptions> {
  const jobType = String(job.type ?? "");
  const payload = job.payload_json && typeof job.payload_json === "object" && !Array.isArray(job.payload_json)
    ? job.payload_json as Record<string, unknown>
    : {};
  const snapshotBefore = job.agent_snapshot_json && typeof job.agent_snapshot_json === "object" && !Array.isArray(job.agent_snapshot_json)
    ? job.agent_snapshot_json as Record<string, unknown>
    : {};
  const knowledgeAssignment = snapshotBefore.knowledge_assignment as KnowledgeJobAssignment | undefined;
  const isGoalReview = snapshotBefore.task_goal_review !== undefined || payload.goal_review !== undefined;
  const verificationFollowup = payload.verification_followup && typeof payload.verification_followup === "object"
    ? payload.verification_followup as Record<string, unknown>
    : undefined;
  const isVerificationReview = jobType === "review" && Boolean(verificationFollowup || job.finding_id);

  // 收集原快照中属于 explicit_user_input / contract_required 的资产 ID，按当前活跃版本重选。
  const previousAssets = await hydrateSnapshotSharedAssets(db, String(job.project_id), snapshotBefore as {
    shared_assets?: SharedAssetSelection[];
    shared_assets_catalog_ref?: string | null;
  }) as Array<Record<string, unknown>>;
  const explicitAssetSources = new Map<string, "explicit_user_input" | "contract_required">();
  for (const item of previousAssets) {
    const assetId = typeof item.asset_id === "string" ? item.asset_id : "";
    if (!assetId) continue;
    const basis = Array.isArray(item.selection_basis) ? item.selection_basis : [];
    if (basis.includes("explicit_user_input") || item.selection_reason === "explicit_user_input") {
      explicitAssetSources.set(assetId, "explicit_user_input");
    } else if (basis.includes("contract_required") || item.selection_reason === "contract_required") {
      explicitAssetSources.set(assetId, "contract_required");
    }
  }

  const refreshedInputs: PolicySharedAssetInputRef[] = [];
  if (explicitAssetSources.size > 0) {
    const assetIds = [...explicitAssetSources.keys()];
    const projectId = String(job.project_id);
    const [policyRow] = await db<Array<{ platform_enabled: boolean }>>`
      SELECT COALESCE(platform_enabled, false) AS platform_enabled
      FROM shared_asset_project_policies
      WHERE project_id = ${projectId}`;
    const platformEnabled = policyRow?.platform_enabled === true;
    const allowedFindingIds = findingIds.map((id) => id.toLowerCase());
    const currentVersions = await db<Array<{ asset_id: string; version_id: string; content_sha256: string }>>`
      SELECT a.id::text AS asset_id, v.id::text AS version_id, v.content_sha256
      FROM shared_assets a
      JOIN shared_asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
      WHERE a.id = ANY(${assetIds}::uuid[])
        AND a.status = 'active'
        AND (
          (a.scope_type = 'project' AND a.project_id = ${projectId})
          OR (a.scope_type = 'platform' AND ${platformEnabled})
          OR (a.scope_type = 'finding' AND a.project_id = ${projectId}
              AND a.finding_id = ANY(${allowedFindingIds.length ? allowedFindingIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
        )`;
    for (const row of currentVersions) {
      const source = explicitAssetSources.get(String(row.asset_id)) ?? "explicit_user_input";
      refreshedInputs.push({
        version_id: String(row.version_id),
        content_sha256: String(row.content_sha256).toLowerCase(),
        source,
      });
    }
  }

  let explicitlyAssociatedVersionIds: string[] | undefined;
  const isolatedMakerJobIds: string[] = [];
  if (jobType === "report" && typeof job.canvas_id === "string") {
    const reportCtx = await resolveExplicitReportSourceContext(db, {
      projectId: String(job.project_id),
      canvasId: String(job.canvas_id),
      findingId: typeof job.finding_id === "string" ? job.finding_id : null,
    });
    explicitlyAssociatedVersionIds = reportCtx.explicitlyAssociatedVersionIds;
  }
  if (isGoalReview) {
    const review = snapshotBefore.task_goal_review as { forbidden_job_ids?: unknown } | undefined;
    if (Array.isArray(review?.forbidden_job_ids)) {
      for (const id of review.forbidden_job_ids) {
        if (typeof id === "string") isolatedMakerJobIds.push(id);
      }
    }
  }

  const isolationMode = defaultSharedAssetIsolationModeForJob({
    jobType,
    roleKind: typeof snapshotBefore.role_kind === "string" ? snapshotBefore.role_kind : null,
    hasExplicitInputs: refreshedInputs.length > 0,
    isVerificationReview,
    isGoalReview,
    knowledgeAssignment: knowledgeAssignment ?? null,
  });

  return {
    isolationMode,
    forbidRequestAssets: jobType === "hub_reason" || snapshotBefore.role_kind === "hub",
    ...(refreshedInputs.length > 0 ? { sharedAssetInputs: refreshedInputs } : {}),
    ...(explicitlyAssociatedVersionIds ? { explicitlyAssociatedVersionIds } : {}),
    ...(isolatedMakerJobIds.length > 0 || findingIds.length > 0 ? { isolatedMakerJobIds } : {}),
  };
}
