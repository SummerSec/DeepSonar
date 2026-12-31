/**
 * 共享资产分类与按需获取提案（#1668）阶段 B 纯离线选择、筛选、排序与隔离判定模块。
 *
 * 设计边界：
 * - 受控词表统一复用 `@deepsonar/shared-types`（避免独立硬编码漂移）。
 * - 纯确定性逻辑，零数据库 / 文件系统 / 网络副作用，不改变当前生产或线上运行路径。
 * - 权限与隔离决定可见上限，分类与偏好只影响查找和排序，不扩权、不编造置信分。
 */

import { createHash } from "node:crypto";
import {
  assetClassificationSources,
  assetFacets,
  assetKinds,
  assetPlatforms,
  sharedAssetArtifactRoles,
  type AssetClassificationSource,
  type AssetFacet,
  type AssetKind,
  type AssetPlatform,
  type SharedAssetArtifactRole,
  type SharedAssetLifecycle,
} from "@deepsonar/shared-types";
import {
  matchesSearchTermCjkPartial,
  matchesSearchTermDirect,
  parseSearchQuery,
  prepareSearchField,
  type ParsedSearchQuery,
  type SearchQueryTerm,
} from "../../text-search.js";

export const SELECTION_POLICY_VERSION = "phase-b.selection-policy/v2" as const;
export const ASSET_KINDS = assetKinds;
export const ASSET_PLATFORMS = assetPlatforms;
export const ASSET_FACETS = assetFacets;

export type { AssetClassificationSource, AssetFacet, AssetKind, AssetPlatform, SharedAssetArtifactRole, SharedAssetLifecycle };
export type SharedAssetScope = "platform" | "project" | "finding";
export type SharedAssetStatus = "active" | "archived" | "quarantined";

export const MAX_PREFER_KEYWORDS = 16;
export const MAX_PREFER_KEYWORD_LENGTH = 64;

const SHA256_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

export interface AssetSelections {
  readonly kinds: readonly AssetKind[];
  readonly platforms: readonly AssetPlatform[];
}

export interface FrozenAssetClassification {
  readonly kinds?: readonly AssetKind[];
  readonly platforms?: readonly AssetPlatform[];
  readonly source?: AssetClassificationSource;
  readonly revision?: number;
}

export interface AuthorizedAssetScope {
  readonly project_id: string;
  readonly platform_enabled: boolean;
  readonly allowed_finding_ids?: readonly string[];
  /** 独立复核场景下明确通过独立性校验的版本白名单（与 candidate.independence_verified 互为可信依据）。 */
  readonly independent_allowed_version_ids?: readonly string[];
  /** 独立复核场景下必须被隔离的来源版本集合（无论其它字段如何，一律遮蔽）。 */
  readonly isolated_source_version_ids?: readonly string[];
}

export interface FrozenCandidateAsset {
  readonly asset_id: string;
  readonly version_id: string;
  readonly version: number;
  readonly scope: SharedAssetScope;
  readonly project_id: string | null;
  readonly finding_id: string | null;
  readonly key: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly content_type?: string;
  readonly origin?: string;
  readonly status?: SharedAssetStatus;
  /** 可选：仅用于检测提交前升版冲突，不用于静默切换版本。 */
  readonly current_version?: number;
  readonly current_version_id?: string;
  readonly summary?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly lifecycle?: SharedAssetLifecycle;
  readonly source_canvas_id?: string | null;
  readonly artifact_role?: SharedAssetArtifactRole;
  readonly domain_tags?: readonly string[];
  /** 历史复用热度（成功 delivered/cited 计数，仅用于软排序，不扩权）。 */
  readonly reuse_heat?: number;
  /** 最近一次成功交付或引用时间（ISO-8601）。 */
  readonly last_used_at?: string | null;
  /** 冻结版本创建时间（ISO-8601）。 */
  readonly version_created_at?: string | null;
  readonly classification?: FrozenAssetClassification;
  /** 仅服务端保存的目标挂载路径；未确认交付前严禁作为 read_path 返回给来宾。 */
  readonly mount_path?: string;
  /** 标记该候选版本是否已获独立性规则放行（用于独立复核隔离）。 */
  readonly independence_verified?: boolean;
}

export interface SupersededAssetVersion {
  readonly asset_id: string;
  readonly key: string;
  readonly scope: SharedAssetScope;
  readonly project_id: string | null;
  readonly finding_id: string | null;
  readonly status?: SharedAssetStatus;
  readonly selected_version_id: string;
  readonly selected_version: number;
  readonly selected_sha256: string;
  readonly current_version_id: string;
  readonly current_version: number;
  readonly current_sha256: string;
  readonly independence_verified?: boolean;
}

export interface SharedAssetInputRef {
  readonly version_id: string;
  readonly content_sha256: string;
  readonly source?: "explicit_user_input" | "contract_required";
}

export type SharedAssetInputErrorCode =
  | "invalid_shared_asset_input"
  | "conflicting_shared_asset_input"
  | "version_not_in_authorized_scope"
  | "content_sha256_mismatch"
  | "version_superseded_requires_confirmation";

export interface SharedAssetSupersededDetail {
  readonly asset_id: string;
  readonly key: string;
  readonly selected_version_id: string;
  readonly selected_version: number;
  readonly current_version_id: string;
  readonly current_version: number;
  readonly current_sha256: string;
}

export interface SharedAssetInputError {
  readonly index: number;
  readonly field: string;
  readonly code: SharedAssetInputErrorCode;
  readonly message: string;
  readonly guidance: string;
  readonly repairable: boolean;
  readonly requires_user_confirmation: boolean;
  readonly preserve_draft: boolean;
  /** 仅在调用方具备原件授权且发生提交前升版冲突时提供最新可见版本信息，无权时严禁泄露。 */
  readonly superseded_detail?: SharedAssetSupersededDetail;
}

export interface ValidatedSharedAssetInput {
  readonly version_id: string;
  readonly content_sha256: string;
  readonly asset_id: string;
  readonly version: number;
  readonly key: string;
  readonly bytes: number;
  readonly source: "explicit_user_input" | "contract_required";
}

export interface SharedAssetInputsValidationResult {
  readonly ok: boolean;
  readonly accepted: readonly ValidatedSharedAssetInput[];
  readonly deduplicated_count: number;
  readonly errors: readonly SharedAssetInputError[];
  readonly requires_user_confirmation: boolean;
  readonly preserve_draft: boolean;
}

export type QueryValidationErrorCode =
  | "invalid_filter_value"
  | "invalid_preference_value"
  | "invalid_preference_keyword";

export interface RepairableValidationError {
  readonly field: string;
  readonly code: QueryValidationErrorCode;
  readonly message: string;
  readonly guidance: string;
  readonly allowed_values?: readonly string[];
}

export interface SharedAssetQueryFilter {
  readonly scope?: SharedAssetScope;
  readonly prefix?: string;
  readonly kinds?: readonly string[];
  readonly platforms?: readonly string[];
  readonly query?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface NormalizedSharedAssetQueryFilter {
  readonly scope?: SharedAssetScope;
  readonly prefix?: string;
  readonly kinds: readonly AssetKind[];
  readonly platforms: readonly AssetPlatform[];
  readonly query?: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface SharedAssetPreferenceInput {
  readonly kinds?: readonly string[];
  readonly platforms?: readonly string[];
  readonly roles?: readonly string[];
  readonly tags?: readonly string[];
  readonly keywords?: readonly string[];
  /** 仅在任务显式要求“最新”时设为 true；绝不调换已选版本。 */
  readonly prefer_newest?: boolean;
}

export interface NormalizedKeywordTerm {
  readonly raw: string;
  /** 同一概念的原始词与规范别名词合并为一个词项，防止中英别名重复加分。 */
  readonly tokens: readonly string[];
}

export interface NormalizedPreferences {
  readonly kinds: readonly AssetKind[];
  readonly platforms: readonly AssetPlatform[];
  readonly roles: readonly SharedAssetArtifactRole[];
  readonly tags: readonly string[];
  readonly keywords: readonly NormalizedKeywordTerm[];
  readonly prefer_newest: boolean;
  readonly has_preferences: boolean;
}

export type JobIsolationMode =
  | "standard"
  | "catalog_readonly"
  | "independent_review"
  | "report"
  | "knowledge_isolated"
  | "trial_arm_asset_free"
  | "system_asset_free";

export interface JobIsolationPolicyDecision {
  readonly mode: JobIsolationMode;
  readonly clear_candidates: boolean;
  readonly can_list_catalog: boolean;
  readonly can_request_assets: boolean;
  readonly allow_initial_delivery: boolean;
  readonly expose_prompt_hint: boolean;
  readonly require_independence_proof: boolean;
  readonly restrict_candidates_to_explicit_sources: boolean;
}

export type RankingReasonCode =
  | "required_input"
  | "explicit_association"
  | "kind_matched"
  | "platform_matched"
  | "role_matched"
  | "domain_tag_matched"
  | "path_keyword_matched"
  | "summary_keyword_matched"
  | "label_keyword_matched"
  | "reuse_heat_boost"
  | "newest_frozen_version";

export interface RankedCandidateResult {
  readonly candidate: FrozenCandidateAsset;
  readonly reasons: readonly RankingReasonCode[];
  readonly is_required_input: boolean;
  readonly is_explicit_association: boolean;
}

export interface ProjectedCatalogListItem {
  readonly asset_id: string;
  readonly version_id: string;
  readonly version: number;
  readonly scope: SharedAssetScope;
  readonly key: string;
  readonly content_sha256: string;
  readonly bytes: number;
  readonly summary?: string;
  readonly classification: AssetSelections & {
    readonly source: AssetClassificationSource;
    readonly revision: number;
  };
  readonly reasons: readonly RankingReasonCode[];
  readonly availability: "delivered" | "requestable" | "catalog_only";
  /** 仅已确认交付且非只读目录作业的条目携带 read_path；未交付候选严禁包含此字段。 */
  readonly read_path?: string;
}

export interface FacetCounts {
  readonly kinds: Readonly<Record<AssetKind, number>>;
  readonly platforms: Readonly<Record<AssetPlatform, number>>;
  readonly roles: Readonly<Record<SharedAssetArtifactRole, number>>;
  readonly domain_tags: Readonly<Record<string, number>>;
}

export interface FrozenJobSelection {
  readonly policy_version: typeof SELECTION_POLICY_VERSION;
  readonly selection_revision: string;
  readonly isolation: JobIsolationPolicyDecision;
  readonly candidates: readonly FrozenCandidateAsset[];
  readonly initial_delivery_version_ids: readonly string[];
  readonly explicitly_associated_version_ids: readonly string[];
  /** 仅服务端离线核验记录：被隔离或越权排除的数量，严禁展示给来宾或写入提示词。 */
  readonly suppressed_count: number;
  readonly input_validation: SharedAssetInputsValidationResult;
}

export interface FrozenSelectionQueryResult {
  readonly ok: boolean;
  readonly errors: readonly RepairableValidationError[];
  readonly selection_revision: string;
  readonly can_list_catalog: boolean;
  readonly can_request_assets: boolean;
  readonly items: readonly ProjectedCatalogListItem[];
  readonly ranked: readonly RankedCandidateResult[];
  readonly counts: {
    readonly total: number;
    readonly facets: FacetCounts;
  };
}

// ---------- 受控词表与中文别名（仅服务检索排序，不扩权、不编造置信分） ----------

const KIND_SET = new Set<string>(ASSET_KINDS);
const PLATFORM_SET = new Set<string>(ASSET_PLATFORMS);
const ROLE_SET = new Set<string>(sharedAssetArtifactRoles);
const SOURCE_SET = new Set<string>(assetClassificationSources);
const SCOPE_SET = new Set<string>(["platform", "project", "finding"]);

const KIND_ALIASES: Readonly<Record<string, AssetKind>> = {
  source: "source", "源码": "source", "源代码": "source", "代码": "source",
  api: "api", "接口": "api", "接口定义": "api", "接口文档": "api", openapi: "api", swagger: "api",
  document: "document", "文档": "document", "说明": "document", "说明文档": "document", "手册": "document", "说明书": "document",
  package: "package", "安装包": "package", "应用包": "package", "发行包": "package", apk: "package", ipa: "package", hap: "package",
  firmware: "firmware", "固件": "firmware",
  config: "config", "配置": "config", "配置文件": "config", "部署清单": "config",
  dataset: "dataset", "数据集": "dataset",
  log: "log", "日志": "log",
};

const RAW_PLATFORM_ALIASES: Readonly<Record<string, string>> = {
  android: "android", "安卓": "android",
  ios: "ios", "苹果": "ios", iphone: "ios", ipad: "ios",
  harmony: "harmony", harmonyos: "harmony", openharmony: "harmony", "鸿蒙": "harmony", "开源鸿蒙": "harmony",
  windows: "windows", win: "windows",
  macos: "macos", mac: "macos", osx: "macos", "os x": "macos",
  linux: "linux",
};
const PLATFORM_ALIASES: Readonly<Record<string, AssetPlatform>> = Object.fromEntries([
  ...ASSET_PLATFORMS.map((p) => [p, p] as const),
  ...Object.entries(RAW_PLATFORM_ALIASES).filter(([, target]) => PLATFORM_SET.has(target)),
]) as Record<string, AssetPlatform>;

// ---------- 基础规范化工具 ----------

function compareCodePoint(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

export function normalizeLogicalPath(key: string): string {
  return key.trim().replaceAll("\\", "/").replace(/^\/+/u, "").replace(/\/+/gu, "/");
}

function normalizeFacetArray<T extends string>(values: readonly T[] | undefined, allowed: ReadonlySet<string>): T[] {
  if (!values?.length) return [];
  const seen = new Set<T>();
  for (const item of values) if (allowed.has(item)) seen.add(item);
  return [...seen].sort(compareCodePoint);
}

function normalizeTags(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const token = raw.trim().toLowerCase();
    if (token) seen.add(token);
  }
  return [...seen].sort(compareCodePoint);
}

function normalizeClassification(raw: FrozenAssetClassification | undefined) {
  const kinds = normalizeFacetArray(raw?.kinds, KIND_SET);
  const platforms = normalizeFacetArray(raw?.platforms, PLATFORM_SET);
  const source: AssetClassificationSource =
    raw?.source && SOURCE_SET.has(raw.source) ? raw.source : "auto";
  return {
    kinds,
    platforms,
    source,
    revision: typeof raw?.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
  };
}

function cloneFrozenCandidate(asset: FrozenCandidateAsset): FrozenCandidateAsset {
  const cls = normalizeClassification(asset.classification);
  const labels = asset.labels ? Object.freeze({ ...asset.labels }) : undefined;
  const domainTags = asset.domain_tags ? Object.freeze(normalizeTags(asset.domain_tags)) : undefined;
  return Object.freeze({
    ...asset,
    key: normalizeLogicalPath(asset.key),
    ...(labels ? { labels } : {}),
    ...(domainTags ? { domain_tags: domainTags } : {}),
    classification: Object.freeze({
      kinds: Object.freeze(cls.kinds),
      platforms: Object.freeze(cls.platforms),
      source: cls.source,
      revision: cls.revision,
    }),
  });
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (typeof iso !== "string" || !iso.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function emptyFacetCounts(): FacetCounts {
  return {
    kinds: Object.fromEntries(ASSET_KINDS.map((k) => [k, 0])) as Record<AssetKind, number>,
    platforms: Object.fromEntries(ASSET_PLATFORMS.map((p) => [p, 0])) as Record<AssetPlatform, number>,
    roles: Object.fromEntries(sharedAssetArtifactRoles.map((r) => [r, 0])) as Record<SharedAssetArtifactRole, number>,
    domain_tags: {},
  };
}

function normalizeContextTag(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 48);
  return cleaned || null;
}

/**
 * 从当前任务上下文（目标环境与运行镜像）推导软排序偏好（#2015）。
 * 仅用于提升相关资产排序，绝不硬隔离跨领域资产。
 */
export function deriveTaskContextPreferences(input: {
  readonly targetJson?: unknown;
  readonly runtimeImageKey?: string | null;
}): SharedAssetPreferenceInput {
  const tags = new Set<string>();
  const platforms = new Set<AssetPlatform>();
  const keywords = new Set<string>();

  const scanPlatform = (value: string) => {
    const lower = value.toLowerCase();
    if (lower.includes("android") || lower.includes("apk")) platforms.add("android");
    if (lower.includes("ios") || lower.includes("ipa")) platforms.add("ios");
    if (lower.includes("harmony") || lower.includes("openharmony") || lower.includes("ohos")) platforms.add("harmony");
    if (lower.includes("windows") || lower.includes("win32")) platforms.add("windows");
    if (lower.includes("macos") || lower.includes("darwin")) platforms.add("macos");
    if (lower.includes("linux") || lower.includes("ubuntu") || lower.includes("alpine")) platforms.add("linux");
  };

  if (input.targetJson && typeof input.targetJson === "object" && !Array.isArray(input.targetJson)) {
    const target = input.targetJson as Record<string, unknown>;
    const env = target.target_environment;
    if (typeof env === "string" && env.trim()) {
      const tag = normalizeContextTag(`env:${env}`);
      if (tag) tags.add(tag);
      scanPlatform(env);
    } else if (env && typeof env === "object" && !Array.isArray(env)) {
      const record = env as Record<string, unknown>;
      const software = typeof record.software === "string" ? record.software.trim() : "";
      const version = typeof record.version === "string" ? record.version.trim() : "";
      if (software) {
        const tag = normalizeContextTag(`env:${software}`);
        if (tag) tags.add(tag);
        scanPlatform(software);
        if (keywords.size < MAX_PREFER_KEYWORDS && software.length <= MAX_PREFER_KEYWORD_LENGTH) {
          keywords.add(software);
        }
      }
      if (software && version) {
        const tag = normalizeContextTag(`env:${software}-${version}`);
        if (tag) tags.add(tag);
      } else if (version) {
        const tag = normalizeContextTag(`env:${version}`);
        if (tag) tags.add(tag);
      }
    }
    if (typeof target.platform === "string") scanPlatform(target.platform);
    for (const key of ["domain_tags", "tags"] as const) {
      const list = target[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item !== "string") continue;
        const tag = normalizeContextTag(item);
        if (tag) tags.add(tag);
        scanPlatform(item);
      }
    }
  }

  if (typeof input.runtimeImageKey === "string" && input.runtimeImageKey.trim()) {
    const tag = normalizeContextTag(`image:${input.runtimeImageKey}`);
    if (tag) tags.add(tag);
    scanPlatform(input.runtimeImageKey);
  }

  return {
    ...(platforms.size > 0 ? { platforms: [...platforms].sort(compareCodePoint) } : {}),
    ...(tags.size > 0 ? { tags: [...tags].sort(compareCodePoint).slice(0, 16) } : {}),
    ...(keywords.size > 0 ? { keywords: [...keywords].slice(0, MAX_PREFER_KEYWORDS) } : {}),
  };
}

// ---------- 1. 权限上限与作业类型默认隔离策略判定 ----------

/**
 * 判定单个候选资产是否处于本次作业授权上限且处于活跃状态。
 * 先检查归属权限，再检查活跃状态；权限不符时直接拒绝，不返回存在性细节。
 */
export function isAssetInAuthorizedScope(
  asset: Pick<FrozenCandidateAsset, "scope" | "project_id" | "finding_id" | "status">,
  scope: AuthorizedAssetScope,
): boolean {
  const scopeAuthorized = asset.scope === "platform"
    ? scope.platform_enabled === true
    : asset.scope === "project"
      ? asset.project_id === scope.project_id
      : asset.scope === "finding"
        ? asset.project_id === scope.project_id
          && typeof asset.finding_id === "string"
          && (scope.allowed_finding_ids ?? []).includes(asset.finding_id)
        : false;
  return scopeAuthorized && (asset.status ?? "active") === "active";
}

/** 独立复核隔离规则：无法证明独立的候选一律遮蔽，被隔离来源严禁放行。 */
export function isAssetAllowedByIndependence(
  asset: Pick<FrozenCandidateAsset, "version_id" | "independence_verified">,
  scope: AuthorizedAssetScope,
): boolean {
  if (scope.isolated_source_version_ids?.includes(asset.version_id)) return false;
  return asset.independence_verified === true || (scope.independent_allowed_version_ids?.includes(asset.version_id) ?? false);
}

/**
 * 作业类型默认隔离策略判定（提案第 5.5 节与工程反例 16）。
 */
export function resolveJobIsolationPolicy(
  mode: JobIsolationMode,
  allowedTools: readonly string[] = ["list_shared_assets", "request_shared_asset"],
): JobIsolationPolicyDecision {
  const toolSet = new Set(allowedTools);
  const hasListTool = toolSet.has("list_shared_assets");
  const hasRequestTool = toolSet.has("request_shared_asset");
  const isAssetFree = mode === "knowledge_isolated" || mode === "trial_arm_asset_free" || mode === "system_asset_free";

  return Object.freeze({
    mode,
    clear_candidates: isAssetFree,
    can_list_catalog: !isAssetFree && hasListTool,
    can_request_assets: !isAssetFree && mode !== "catalog_readonly" && mode !== "report" && hasRequestTool,
    allow_initial_delivery: !isAssetFree && mode !== "catalog_readonly",
    expose_prompt_hint: !isAssetFree && hasListTool,
    require_independence_proof: mode === "independent_review",
    restrict_candidates_to_explicit_sources: mode === "report",
  });
}

// ---------- 2. shared_asset_inputs[] 校验与去重 ----------

function makeInputError(
  index: number,
  field: string,
  code: SharedAssetInputErrorCode,
  message: string,
  guidance: string,
  extra: { requires_user_confirmation?: boolean; superseded_detail?: SharedAssetSupersededDetail } = {},
): SharedAssetInputError {
  return {
    index,
    field,
    code,
    message,
    guidance,
    repairable: true,
    requires_user_confirmation: extra.requires_user_confirmation ?? false,
    preserve_draft: true,
    ...(extra.superseded_detail ? { superseded_detail: extra.superseded_detail } : {}),
  };
}

/**
 * 校验并去重创建任务时提交的 `shared_asset_inputs[]`（提案第 5.2、6.3 节）：
 * - 同版本（version_id + content_sha256 一致）去重合并；同 version_id 不同摘要拒绝。
 * - 不在当前授权或独立性上限内的版本一律拒绝，不猜同名、同摘要或最新版，不披露存在性。
 * - 提交前发生升版时返回需用户确认的结构化错误并保留草稿，绝不静默替换。
 */
export function validateSharedAssetInputs(input: {
  readonly inputs: readonly SharedAssetInputRef[];
  readonly scope: AuthorizedAssetScope;
  readonly catalog_assets: readonly FrozenCandidateAsset[];
  readonly authorized_superseded_versions?: readonly SupersededAssetVersion[];
  readonly isolation_mode?: JobIsolationMode;
}): SharedAssetInputsValidationResult {
  const isolation = resolveJobIsolationPolicy(input.isolation_mode ?? "standard");
  const authorizedByVersion = new Map<string, FrozenCandidateAsset>();
  const supersededByVersion = new Map<string, SupersededAssetVersion>();

  if (!isolation.clear_candidates) {
    for (const asset of input.catalog_assets) {
      if (!isAssetInAuthorizedScope(asset, input.scope)) continue;
      if (isolation.require_independence_proof && !isAssetAllowedByIndependence(asset, input.scope)) continue;
      if (!authorizedByVersion.has(asset.version_id)) authorizedByVersion.set(asset.version_id, asset);
    }
    for (const superseded of input.authorized_superseded_versions ?? []) {
      if (!isAssetInAuthorizedScope(superseded, input.scope)) continue;
      if (
        isolation.require_independence_proof
        && !isAssetAllowedByIndependence(
          { version_id: superseded.selected_version_id, independence_verified: superseded.independence_verified },
          input.scope,
        )
      ) continue;
      if (!supersededByVersion.has(superseded.selected_version_id)) {
        supersededByVersion.set(superseded.selected_version_id, superseded);
      }
    }
  }

  const errors: SharedAssetInputError[] = [];
  const accepted: ValidatedSharedAssetInput[] = [];
  const seenDigestByVersion = new Map<string, string>();
  let deduplicatedCount = 0;

  for (let index = 0; index < input.inputs.length; index++) {
    const raw = input.inputs[index];
    const versionId = typeof raw?.version_id === "string" ? raw.version_id.trim() : "";
    const digest = typeof raw?.content_sha256 === "string" ? raw.content_sha256.trim().toLowerCase() : "";

    if (!versionId || CONTROL_CHAR_RE.test(versionId)) {
      errors.push(makeInputError(
        index, `shared_asset_inputs[${index}].version_id`, "invalid_shared_asset_input",
        "shared_asset_inputs 项缺少有效的 version_id。",
        "请从当前授权目录复制精确的 version_id 后重新提交。",
      ));
      continue;
    }

    if (!SHA256_RE.test(digest)) {
      errors.push(makeInputError(
        index, `shared_asset_inputs[${index}].content_sha256`, "invalid_shared_asset_input",
        "shared_asset_inputs 项的 content_sha256 必须为 64 位小写十六进制摘要。",
        "请从同一条目录记录成对复制 version_id 与 content_sha256 后重新提交。",
      ));
      continue;
    }

    const priorDigest = seenDigestByVersion.get(versionId);
    if (priorDigest !== undefined) {
      if (priorDigest === digest) deduplicatedCount++;
      else errors.push(makeInputError(
        index, `shared_asset_inputs[${index}].content_sha256`, "conflicting_shared_asset_input",
        "同一 version_id 携带了相互矛盾的 content_sha256。",
        "请删除冲突条目，只保留目录中与该 version_id 匹配的唯一校验值。",
      ));
      continue;
    }

    const superseded = supersededByVersion.get(versionId);
    if (superseded) {
      if (superseded.selected_sha256.toLowerCase() !== digest) {
        errors.push(makeInputError(
          index, `shared_asset_inputs[${index}].content_sha256`, "content_sha256_mismatch",
          "提交的 content_sha256 与所选共享资产版本不一致。",
          "请重新读取当前授权目录，使用同一条记录里的 version_id 与 content_sha256。",
        ));
      } else {
        const key = normalizeLogicalPath(superseded.key);
        errors.push(makeInputError(
          index, `shared_asset_inputs[${index}]`, "version_superseded_requires_confirmation",
          `所选文件 ${key} 在提交前已从第 ${superseded.selected_version} 版更新为第 ${superseded.current_version} 版，未静默替换。`,
          "已保留当前草稿；请确认采用最新版本的 version_id 与 content_sha256，或移除该文件后再提交。",
          {
            requires_user_confirmation: true,
            superseded_detail: {
              asset_id: superseded.asset_id,
              key,
              selected_version_id: superseded.selected_version_id,
              selected_version: superseded.selected_version,
              current_version_id: superseded.current_version_id,
              current_version: superseded.current_version,
              current_sha256: superseded.current_sha256.toLowerCase(),
            },
          },
        ));
      }
      continue;
    }

    const matched = authorizedByVersion.get(versionId);
    if (!matched) {
      // 不按同名、同摘要或最新版猜测，也不披露越权资产是否存在或已隔离。
      errors.push(makeInputError(
        index, `shared_asset_inputs[${index}].version_id`, "version_not_in_authorized_scope",
        "指定的共享资产版本不在本次授权范围内或不可用，未尝试匹配同名或最新版本。",
        "请重新查询当前授权目录，仅提交授权范围内活跃版本的 version_id 与 content_sha256。",
      ));
      continue;
    }

    if (matched.sha256.toLowerCase() !== digest) {
      errors.push(makeInputError(
        index, `shared_asset_inputs[${index}].content_sha256`, "content_sha256_mismatch",
        "提交的版本校验值与本次授权目录不一致。",
        "请重新查看本次资料目录，使用同一条记录里的 version_id 与 content_sha256 再次提交。",
      ));
      continue;
    }

    if (
      (typeof matched.current_version === "number" && matched.current_version > matched.version)
      || (typeof matched.current_version_id === "string" && matched.current_version_id !== matched.version_id)
    ) {
      const currentVersionId = matched.current_version_id ?? matched.version_id;
      const latestInCatalog = authorizedByVersion.get(currentVersionId);
      const key = normalizeLogicalPath(matched.key);
      errors.push(makeInputError(
        index, `shared_asset_inputs[${index}]`, "version_superseded_requires_confirmation",
        `所选文件 ${key} 在提交前已更新为新版本，未静默替换。`,
        "已保留当前草稿；请核对最新版本变化后手动确认新版本，或取消引用后再提交。",
        {
          requires_user_confirmation: true,
          superseded_detail: {
            asset_id: matched.asset_id,
            key,
            selected_version_id: matched.version_id,
            selected_version: matched.version,
            current_version_id: currentVersionId,
            current_version: matched.current_version ?? matched.version,
            current_sha256: (latestInCatalog?.sha256 ?? matched.sha256).toLowerCase(),
          },
        },
      ));
      continue;
    }

    seenDigestByVersion.set(versionId, digest);
    accepted.push({
      version_id: matched.version_id,
      content_sha256: matched.sha256.toLowerCase(),
      asset_id: matched.asset_id,
      version: matched.version,
      key: normalizeLogicalPath(matched.key),
      bytes: matched.bytes,
      source: raw.source ?? "explicit_user_input",
    });
  }

  return {
    ok: errors.length === 0,
    accepted: errors.length === 0 ? accepted : [],
    deduplicated_count: deduplicatedCount,
    errors,
    requires_user_confirmation: errors.some((e) => e.requires_user_confirmation),
    preserve_draft: errors.length > 0,
  };
}

// ---------- 3. 查询筛选与 unclassified 互斥校验 ----------

export function validateAndNormalizeQueryFilter(
  raw: SharedAssetQueryFilter = {},
): { ok: true; filter: NormalizedSharedAssetQueryFilter } | { ok: false; errors: readonly RepairableValidationError[] } {
  const errors: RepairableValidationError[] = [];

  let scope: SharedAssetScope | undefined;
  if (raw.scope !== undefined) {
    if (typeof raw.scope === "string" && SCOPE_SET.has(raw.scope)) scope = raw.scope;
    else errors.push({
      field: "scope", code: "invalid_filter_value",
      message: `筛选范围 scope 取值无效：${String(raw.scope)}。`,
      guidance: "请将 scope 修改为 platform、project 或 finding。",
      allowed_values: ["platform", "project", "finding"],
    });
  }

  const parseEnumList = <T extends string>(
    field: string,
    values: readonly string[] | undefined,
    allowedSet: ReadonlySet<string>,
    allowedList: readonly T[],
  ): T[] => {
    const valid = new Set<T>();
    for (const item of values ?? []) {
      const token = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (!allowedSet.has(token)) {
        errors.push({
          field, code: "invalid_filter_value",
          message: `筛选字段 ${field} 包含未受控取值：${String(item)}。`,
          guidance: `请仅使用受控词表值：${allowedList.join(", ")}。`,
          allowed_values: allowedList,
        });
      } else {
        valid.add(token as T);
      }
    }
    return [...valid].sort(compareCodePoint);
  };

  const kinds = parseEnumList("kinds", raw.kinds, KIND_SET, ASSET_KINDS);
  const platforms = parseEnumList("platforms", raw.platforms, PLATFORM_SET, ASSET_PLATFORMS);

  if (errors.length > 0) return { ok: false, errors };

  const prefix = typeof raw.prefix === "string" && raw.prefix.trim() ? normalizeLogicalPath(raw.prefix) : undefined;
  const query = typeof raw.query === "string" && raw.query.trim() ? raw.query.trim().toLowerCase() : undefined;
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.labels ?? {})) if (typeof v === "string") labels[k] = v;

  return {
    ok: true,
    filter: { ...(scope ? { scope } : {}), ...(prefix ? { prefix } : {}), kinds, platforms, ...(query ? { query } : {}), labels },
  };
}

// ---------- 4. prefer 偏好归一化（含中文别名映射） ----------

function parsePreferenceFacet<T extends string>(
  field: string,
  values: readonly string[] | undefined,
  aliases: Readonly<Record<string, T>>,
  allowed: readonly T[],
  target: Set<T>,
  errors: RepairableValidationError[],
): void {
  for (const item of values ?? []) {
    const mapped = aliases[typeof item === "string" ? item.trim().toLowerCase() : ""];
    if (mapped) target.add(mapped);
    else errors.push({
      field, code: "invalid_preference_value",
      message: `${field} 包含未受控取值：${String(item)}。`,
      guidance: `请仅使用受控词表值（或已支持中文别名）：${allowed.join(", ")}。`,
      allowed_values: allowed,
    });
  }
}

/**
 * 归一化排序偏好 `prefer`：
 * - 仅接受受控词表值（含中文别名）、角色、开放标签与长度受限关键词；仅服务软排序，不扩权、不编造置信分。
 */
export function normalizePreferences(
  raw: SharedAssetPreferenceInput = {},
): { ok: true; preferences: NormalizedPreferences } | { ok: false; errors: readonly RepairableValidationError[] } {
  const errors: RepairableValidationError[] = [];
  const kinds = new Set<AssetKind>();
  const platforms = new Set<AssetPlatform>();
  const roles = new Set<SharedAssetArtifactRole>();
  const tags = new Set<string>();
  const keywordTermsByKey = new Map<string, { raw: string; tokens: Set<string> }>();

  parsePreferenceFacet("prefer.kinds", raw.kinds, KIND_ALIASES, ASSET_KINDS, kinds, errors);
  parsePreferenceFacet("prefer.platforms", raw.platforms, PLATFORM_ALIASES, ASSET_PLATFORMS, platforms, errors);
  for (const item of raw.roles ?? []) {
    const token = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (ROLE_SET.has(token)) roles.add(token as SharedAssetArtifactRole);
    else errors.push({
      field: "prefer.roles", code: "invalid_preference_value",
      message: `prefer.roles 包含未受控取值：${String(item)}。`,
      guidance: `请仅使用受控工件角色：${sharedAssetArtifactRoles.join(", ")}。`,
      allowed_values: sharedAssetArtifactRoles,
    });
  }
  for (const item of raw.tags ?? []) {
    const token = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (token && !CONTROL_CHAR_RE.test(token) && token.length <= 48) tags.add(token);
  }

  const rawKeywords = raw.keywords ?? [];
  if (rawKeywords.length > MAX_PREFER_KEYWORDS) {
    errors.push({
      field: "prefer.keywords", code: "invalid_preference_keyword",
      message: `prefer.keywords 数量超过上限（最多 ${MAX_PREFER_KEYWORDS} 个，当前 ${rawKeywords.length} 个）。`,
      guidance: `请精简关键词数量至 ${MAX_PREFER_KEYWORDS} 个以内后重新提交。`,
    });
  } else {
    for (let i = 0; i < rawKeywords.length; i++) {
      const value = typeof rawKeywords[i] === "string" ? rawKeywords[i].trim() : "";
      if (!value) continue;
      if (CONTROL_CHAR_RE.test(value)) {
        errors.push({
          field: `prefer.keywords[${i}]`, code: "invalid_preference_keyword",
          message: "prefer.keywords 不得包含控制字符。",
          guidance: "请移除控制字符后重新提交。",
        });
        continue;
      }
      if (value.length > MAX_PREFER_KEYWORD_LENGTH) {
        errors.push({
          field: `prefer.keywords[${i}]`, code: "invalid_preference_keyword",
          message: `prefer.keywords[${i}] 长度超过上限（最多 ${MAX_PREFER_KEYWORD_LENGTH} 字符，当前 ${value.length} 字符）。`,
          guidance: `请缩短为不超过 ${MAX_PREFER_KEYWORD_LENGTH} 个字符的检索关键词后重新提交。`,
        });
        continue;
      }

      const lower = value.toLowerCase();
      const tokens = new Set<string>([lower]);
      let canonicalKey = `kw:${lower}`;

      const kindAlias = KIND_ALIASES[lower];
      if (kindAlias) { kinds.add(kindAlias); tokens.add(kindAlias); canonicalKey = `kind:${kindAlias}`; }
      const platformAlias = PLATFORM_ALIASES[lower];
      if (platformAlias) { platforms.add(platformAlias); tokens.add(platformAlias); canonicalKey = `platform:${platformAlias}`; }

      const existing = keywordTermsByKey.get(canonicalKey);
      if (existing) for (const tok of tokens) existing.tokens.add(tok);
      else keywordTermsByKey.set(canonicalKey, { raw: value, tokens });
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const normalizedKinds = [...kinds].sort(compareCodePoint);
  const normalizedPlatforms = [...platforms].sort(compareCodePoint);
  const normalizedRoles = [...roles].sort(compareCodePoint);
  const normalizedTags = [...tags].sort(compareCodePoint);
  const keywords: NormalizedKeywordTerm[] = [...keywordTermsByKey.values()].map((entry) => ({
    raw: entry.raw,
    tokens: [...entry.tokens].sort(compareCodePoint),
  }));
  const preferNewest = raw.prefer_newest === true;

  return {
    ok: true,
    preferences: {
      kinds: normalizedKinds,
      platforms: normalizedPlatforms,
      roles: normalizedRoles,
      tags: normalizedTags,
      keywords,
      prefer_newest: preferNewest,
      has_preferences:
        normalizedKinds.length > 0 || normalizedPlatforms.length > 0
        || normalizedRoles.length > 0 || normalizedTags.length > 0
        || keywords.length > 0 || preferNewest,
    },
  };
}

// ---------- 5. 筛选与分项计数（维度内并集、跨维度交集） ----------

function hasIntersection(values: readonly string[], targets: readonly string[]): boolean {
  if (targets.length === 0) return true;
  const set = new Set(values);
  return targets.some((t) => set.has(t));
}

function queryTermAliasTokens(term: SearchQueryTerm): readonly string[] {
  const aliases: string[] = [];
  const k = KIND_ALIASES[term.raw];
  if (k && k !== term.raw && !aliases.includes(k)) aliases.push(k);
  const p = PLATFORM_ALIASES[term.raw];
  if (p && p !== term.raw && !aliases.includes(p)) aliases.push(p);
  return aliases;
}

interface CandidateQueryMatch {
  readonly matched: boolean;
  readonly matchedTerms: number;
  readonly fullPhraseHit: 0 | 1;
  readonly partialTerms: number;
  readonly pathHit: boolean;
  readonly summaryHit: boolean;
  readonly labelHit: boolean;
}

function evaluateCandidateQueryMatch(
  candidate: FrozenCandidateAsset,
  parsedQuery: ParsedSearchQuery,
): CandidateQueryMatch {
  if (!parsedQuery.normalized) {
    return { matched: true, matchedTerms: 0, fullPhraseHit: 0, partialTerms: 0, pathHit: false, summaryHit: false, labelHit: false };
  }
  const normKey = normalizeLogicalPath(candidate.key);
  const pathField = prepareSearchField(normKey);
  const summaryField = prepareSearchField(candidate.summary ?? "");
  const labelsRaw = candidate.labels
    ? Object.entries(candidate.labels).map(([k, v]) => `${k} ${v}`).join(" ")
    : "";
  const labelsField = prepareSearchField(labelsRaw);
  const tagsRaw = (candidate.domain_tags ?? []).join(" ");
  const tagsField = prepareSearchField(tagsRaw);
  const combinedField = prepareSearchField([normKey, candidate.summary ?? "", labelsRaw, tagsRaw].join(" "));
  const cls = normalizeClassification(candidate.classification);
  const classificationValues = new Set<string>([...cls.kinds, ...cls.platforms, ...(candidate.domain_tags ?? [])]);

  let matchedTerms = 0;
  let partialTerms = 0;
  let pathHit = false;
  let summaryHit = false;
  let labelHit = false;

  for (const term of parsedQuery.terms) {
    const aliases = queryTermAliasTokens(term);
    const hitPath = matchesSearchTermDirect(pathField, term, aliases);
    const hitSummary = matchesSearchTermDirect(summaryField, term, aliases);
    const hitLabels = matchesSearchTermDirect(labelsField, term, aliases) || matchesSearchTermDirect(tagsField, term, aliases);
    const hitCls = aliases.some((alias) => classificationValues.has(alias)) || classificationValues.has(term.raw);
    if (hitPath || hitSummary || hitLabels || hitCls) {
      matchedTerms += 1;
      if (hitPath) pathHit = true;
      if (hitSummary) summaryHit = true;
      if (hitLabels) labelHit = true;
      continue;
    }
    const partialPath = matchesSearchTermCjkPartial(pathField, term);
    const partialSummary = matchesSearchTermCjkPartial(summaryField, term);
    const partialLabels = matchesSearchTermCjkPartial(labelsField, term);
    if (partialPath || partialSummary || partialLabels) {
      partialTerms += 1;
      if (partialPath) pathHit = true;
      if (partialSummary) summaryHit = true;
      if (partialLabels) labelHit = true;
    }
  }

  const fullPhraseHit: 0 | 1 =
    combinedField.normalized.includes(parsedQuery.normalized)
    || (parsedQuery.relaxed.length > 0 && combinedField.relaxed.includes(parsedQuery.relaxed))
      ? 1
      : 0;
  const matched = matchedTerms > 0 || partialTerms > 0 || fullPhraseHit === 1;
  return { matched, matchedTerms, fullPhraseHit, partialTerms, pathHit, summaryHit, labelHit };
}

function matchesBaseConditions(
  candidate: FrozenCandidateAsset,
  filter: NormalizedSharedAssetQueryFilter,
  parsedQuery?: ParsedSearchQuery,
): boolean {
  if (filter.scope && candidate.scope !== filter.scope) return false;
  const normKey = normalizeLogicalPath(candidate.key);
  if (filter.prefix && !normKey.startsWith(filter.prefix)) return false;

  const labelEntries = Object.entries(filter.labels);
  if (labelEntries.length > 0 && (!candidate.labels || labelEntries.some(([k, v]) => candidate.labels![k] !== v))) {
    return false;
  }

  if (filter.query) {
    const query = parsedQuery ?? parseSearchQuery(filter.query);
    if (!evaluateCandidateQueryMatch(candidate, query).matched) return false;
  }

  return true;
}

function matchesExactFacets(
  candidate: FrozenCandidateAsset,
  filter: NormalizedSharedAssetQueryFilter,
  ignoreFacet?: AssetFacet,
): boolean {
  const cls = normalizeClassification(candidate.classification);
  return (ignoreFacet === "kinds" || filter.kinds.length === 0 || hasIntersection(cls.kinds, filter.kinds))
    && (ignoreFacet === "platforms" || filter.platforms.length === 0 || hasIntersection(cls.platforms, filter.platforms));
}

function deduplicateByVersionId(candidates: readonly FrozenCandidateAsset[]): FrozenCandidateAsset[] {
  const seen = new Set<string>();
  const unique: FrozenCandidateAsset[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.version_id)) continue;
    seen.add(candidate.version_id);
    unique.push(candidate);
  }
  return unique;
}

function computeFacetCounts(
  baseMatched: readonly FrozenCandidateAsset[],
  filter: NormalizedSharedAssetQueryFilter,
): FacetCounts {
  const counts = emptyFacetCounts();
  const kinds = counts.kinds as Record<AssetKind, number>;
  const platforms = counts.platforms as Record<AssetPlatform, number>;
  const roles = counts.roles as Record<SharedAssetArtifactRole, number>;
  const domainTags = counts.domain_tags as Record<string, number>;

  for (const candidate of baseMatched) {
    const cls = normalizeClassification(candidate.classification);
    if (matchesExactFacets(candidate, filter, "kinds")) for (const k of cls.kinds) kinds[k]++;
    if (matchesExactFacets(candidate, filter, "platforms")) for (const p of cls.platforms) platforms[p]++;
    if (matchesExactFacets(candidate, filter)) {
      const role = candidate.artifact_role && ROLE_SET.has(candidate.artifact_role) ? candidate.artifact_role : "other";
      roles[role]++;
      for (const tag of candidate.domain_tags ?? []) {
        domainTags[tag] = (domainTags[tag] ?? 0) + 1;
      }
    }
  }
  return counts;
}

// ---------- 6. 上下文与热度软排序（无硬隔离、无编造置信分） ----------

/** 0 = 精确命中，1 = 维度未确定，2 = 明确不匹配。空条件固定返回 0（不计匹配）。 */
function triStateFacetRank(effectiveValues: readonly string[], preferredValues: readonly string[]): 0 | 1 | 2 {
  if (preferredValues.length === 0) return 0;
  if (effectiveValues.length === 0) return 1;
  return hasIntersection(effectiveValues, preferredValues) ? 0 : 2;
}

function evaluateCandidateForRanking(
  candidate: FrozenCandidateAsset,
  preferences: NormalizedPreferences,
  requiredVersionIds: ReadonlySet<string>,
  explicitlyAssociatedVersionIds: ReadonlySet<string>,
  parsedQuery?: ParsedSearchQuery,
) {
  const cls = normalizeClassification(candidate.classification);
  const candidateTags = normalizeTags(candidate.domain_tags);
  const candidateRole = candidate.artifact_role && ROLE_SET.has(candidate.artifact_role) ? candidate.artifact_role : "other";
  const reasons: RankingReasonCode[] = [];

  // ① 必需输入 / 明确业务关联置顶
  const isRequired = requiredVersionIds.has(candidate.version_id);
  const isExplicit = !isRequired && explicitlyAssociatedVersionIds.has(candidate.version_id);
  const tier1Binding: 0 | 1 | 2 = isRequired ? 0 : isExplicit ? 1 : 2;
  if (isRequired) reasons.push("required_input");
  else if (isExplicit) reasons.push("explicit_association");

  // ② 资料类型软匹配
  const tier2Kind = triStateFacetRank(cls.kinds, preferences.kinds);
  if (preferences.kinds.length > 0 && tier2Kind === 0) reasons.push("kind_matched");

  // ③ 平台、工件角色与开放领域标签软匹配（布尔 0/1/2，不硬隔离跨领域资产）
  const tier3Platform = triStateFacetRank(cls.platforms, preferences.platforms);
  if (preferences.platforms.length > 0 && tier3Platform === 0) reasons.push("platform_matched");
  const tier3Role = triStateFacetRank(candidateRole === "other" && preferences.roles.length > 0 ? [] : [candidateRole], preferences.roles);
  if (preferences.roles.length > 0 && tier3Role === 0) reasons.push("role_matched");
  const tier3DomainTag = triStateFacetRank(candidateTags, preferences.tags);
  if (preferences.tags.length > 0 && tier3DomainTag === 0) reasons.push("domain_tag_matched");

  // ④ 路径 / 摘要 / 标签 / 分词 query 关键词命中
  const normalizedPath = normalizeLogicalPath(candidate.key);
  const normalizedPathLower = normalizedPath.toLowerCase();
  const summaryLower = (candidate.summary ?? "").toLowerCase();
  const labelsLower = candidate.labels
    ? Object.entries(candidate.labels).map(([k, v]) => `${k} ${v}`).join(" ").toLowerCase()
    : "";
  const tagsLower = candidateTags.join(" ");

  let keywordTermHits = 0;
  let pathHit = false, summaryHit = false, labelHit = false;
  for (const term of preferences.keywords) {
    const hitPath = term.tokens.some((tok) => normalizedPathLower.includes(tok));
    const hitSummary = summaryLower.length > 0 && term.tokens.some((tok) => summaryLower.includes(tok));
    const hitLabels = (labelsLower.length > 0 && term.tokens.some((tok) => labelsLower.includes(tok)))
      || (tagsLower.length > 0 && term.tokens.some((tok) => tagsLower.includes(tok)));
    if (hitPath || hitSummary || hitLabels) {
      keywordTermHits++;
      if (hitPath) pathHit = true;
      if (hitSummary) summaryHit = true;
      if (hitLabels) labelHit = true;
    }
  }
  const queryMatch = parsedQuery?.normalized
    ? evaluateCandidateQueryMatch(candidate, parsedQuery)
    : null;
  if (queryMatch) {
    keywordTermHits += queryMatch.matchedTerms;
    if (queryMatch.pathHit) pathHit = true;
    if (queryMatch.summaryHit) summaryHit = true;
    if (queryMatch.labelHit) labelHit = true;
  }
  if (pathHit) reasons.push("path_keyword_matched");
  if (summaryHit) reasons.push("summary_keyword_matched");
  if (labelHit) reasons.push("label_keyword_matched");

  // ⑤ 历史复用热度（成功 delivered/cited 计数）
  const reuseHeat = typeof candidate.reuse_heat === "number" && Number.isFinite(candidate.reuse_heat) && candidate.reuse_heat > 0
    ? Math.floor(candidate.reuse_heat)
    : 0;
  if (reuseHeat > 0) reasons.push("reuse_heat_boost");

  // ⑥ 最近使用 / 冻结版本创建时间
  const lastUsedMs = parseTimestampMs(candidate.last_used_at);
  const versionCreatedMs = parseTimestampMs(candidate.version_created_at);
  const recencyMs = Number.isFinite(lastUsedMs) ? lastUsedMs : versionCreatedMs;
  if (preferences.prefer_newest && Number.isFinite(versionCreatedMs)) reasons.push("newest_frozen_version");

  return {
    candidate, normalizedPath, normalizedPathLower, versionCreatedMs, recencyMs, reuseHeat, reasons,
    tier1Binding, tier2Kind, tier3Platform, tier3Role, tier3DomainTag,
    tier4KeywordTermHits: keywordTermHits,
    tier4FullPhraseHit: queryMatch?.fullPhraseHit ?? 0,
    tier4PartialTermHits: queryMatch?.partialTerms ?? 0,
    tier4Flags: [
      pathHit ? 0 : 1,
      summaryHit ? 0 : 1,
      labelHit ? 0 : 1,
    ] as const,
  };
}

/**
 * 确定性上下文 + 复用热度软排序（#2015）：
 * ① 必需输入 > 明确业务关联 > 普通候选
 * ② 资料类型相符 > 未确定 > 不匹配
 * ③ 平台 / 工件角色 / 开放领域标签软匹配（跨领域资产仅降权，永不硬隔离）
 * ④ 路径 / 摘要 / 标签 / 分词 query 关键词命中
 * ⑤ 历史复用热度（delivered_ok + cited_ok）降序
 * ⑥ 最近使用 / 创建时间降序，最终用规范化逻辑路径与 version_id 稳定破平
 */
export function rankFrozenCandidates(input: {
  readonly candidates: readonly FrozenCandidateAsset[];
  readonly preferences: NormalizedPreferences;
  readonly query?: string;
  readonly required_version_ids?: readonly string[];
  readonly explicitly_associated_version_ids?: readonly string[];
}): readonly RankedCandidateResult[] {
  const requiredSet = new Set(input.required_version_ids ?? []);
  const explicitSet = new Set(input.explicitly_associated_version_ids ?? []);
  const parsedQuery = input.query ? parseSearchQuery(input.query) : undefined;
  const evaluated = deduplicateByVersionId(input.candidates).map((candidate) =>
    evaluateCandidateForRanking(candidate, input.preferences, requiredSet, explicitSet, parsedQuery),
  );

  evaluated.sort((a, b) => {
    if (a.tier1Binding !== b.tier1Binding) return a.tier1Binding - b.tier1Binding;
    if (a.tier2Kind !== b.tier2Kind) return a.tier2Kind - b.tier2Kind;
    if (a.tier3Platform !== b.tier3Platform) return a.tier3Platform - b.tier3Platform;
    if (a.tier3Role !== b.tier3Role) return a.tier3Role - b.tier3Role;
    if (a.tier3DomainTag !== b.tier3DomainTag) return a.tier3DomainTag - b.tier3DomainTag;
    if (a.tier4KeywordTermHits !== b.tier4KeywordTermHits) return b.tier4KeywordTermHits - a.tier4KeywordTermHits;
    if (a.tier4FullPhraseHit !== b.tier4FullPhraseHit) return b.tier4FullPhraseHit - a.tier4FullPhraseHit;
    if (a.tier4PartialTermHits !== b.tier4PartialTermHits) return b.tier4PartialTermHits - a.tier4PartialTermHits;
    for (let i = 0; i < a.tier4Flags.length; i++) {
      if (a.tier4Flags[i] !== b.tier4Flags[i]) return a.tier4Flags[i] - b.tier4Flags[i];
    }
    if (a.reuseHeat !== b.reuseHeat) return b.reuseHeat - a.reuseHeat;
    if (input.preferences.prefer_newest && a.versionCreatedMs !== b.versionCreatedMs) {
      return b.versionCreatedMs - a.versionCreatedMs;
    }
    if (a.recencyMs !== b.recencyMs) return b.recencyMs - a.recencyMs;
    return compareCodePoint(a.normalizedPathLower, b.normalizedPathLower)
      || compareCodePoint(a.normalizedPath, b.normalizedPath)
      || compareCodePoint(a.candidate.version_id, b.candidate.version_id);
  });

  return evaluated.map((entry) => ({
    candidate: entry.candidate,
    reasons: entry.reasons,
    is_required_input: entry.tier1Binding === 0,
    is_explicit_association: entry.tier1Binding === 1,
  }));
}

// ---------- 7. 冻结作业选择清单与只读列表投影 ----------

export function computeFrozenSelectionRevision(input: {
  readonly isolation: JobIsolationPolicyDecision;
  readonly candidates: readonly FrozenCandidateAsset[];
  readonly initial_delivery_version_ids: readonly string[];
}): string {
  const initialSet = new Set(input.initial_delivery_version_ids);
  const entries = [...input.candidates]
    .sort((a, b) =>
      compareCodePoint(normalizeLogicalPath(a.key), normalizeLogicalPath(b.key))
      || compareCodePoint(a.version_id, b.version_id),
    )
    .map((asset) => ({
      version_id: asset.version_id,
      sha256: asset.sha256.toLowerCase(),
      key: normalizeLogicalPath(asset.key),
      mount_path: asset.mount_path ?? null,
      bytes: asset.bytes,
      summary: asset.summary ?? null,
      labels: asset.labels ? Object.entries(asset.labels).sort(([a], [b]) => compareCodePoint(a, b)) : [],
      version_created_at: asset.version_created_at ?? null,
      classification: normalizeClassification(asset.classification),
      initial_delivery: initialSet.has(asset.version_id),
    }));

  return createHash("sha256")
    .update(JSON.stringify({
      policy_version: SELECTION_POLICY_VERSION,
      isolation_mode: input.isolation.mode,
      can_list_catalog: input.isolation.can_list_catalog,
      can_request_assets: input.isolation.can_request_assets,
      entries,
    }))
    .digest("hex");
}

/**
 * 冻结单次作业的共享资产候选上限、初始最小交付集合与隔离策略（提案第 5.2、5.5、6.2 节）。
 * 返回的快照深拷贝冻结；后续目录升版或改分类不会影响旧快照，仅按当前配置重跑才重新调用本函数。
 */
export function freezeJobSelection(input: {
  readonly scope: AuthorizedAssetScope;
  readonly catalog_assets: readonly FrozenCandidateAsset[];
  readonly authorized_superseded_versions?: readonly SupersededAssetVersion[];
  readonly shared_asset_inputs?: readonly SharedAssetInputRef[];
  readonly explicitly_associated_version_ids?: readonly string[];
  readonly isolation_mode?: JobIsolationMode;
  readonly allowed_tools?: readonly string[];
}): FrozenJobSelection {
  const isolation = resolveJobIsolationPolicy(input.isolation_mode ?? "standard", input.allowed_tools);
  const uniqueInputCatalog = deduplicateByVersionId(input.catalog_assets);
  const inputValidation = validateSharedAssetInputs({
    inputs: input.shared_asset_inputs ?? [],
    scope: input.scope,
    catalog_assets: uniqueInputCatalog,
    authorized_superseded_versions: input.authorized_superseded_versions,
    isolation_mode: isolation.mode,
  });

  if (isolation.clear_candidates) {
    return Object.freeze({
      policy_version: SELECTION_POLICY_VERSION,
      selection_revision: computeFrozenSelectionRevision({ isolation, candidates: [], initial_delivery_version_ids: [] }),
      isolation,
      candidates: Object.freeze([]),
      initial_delivery_version_ids: Object.freeze([]),
      explicitly_associated_version_ids: Object.freeze([]),
      suppressed_count: uniqueInputCatalog.length,
      input_validation: inputValidation,
    });
  }

  const eligible: FrozenCandidateAsset[] = [];
  let suppressedCount = 0;
  for (const asset of uniqueInputCatalog) {
    if (!isAssetInAuthorizedScope(asset, input.scope)
      || (isolation.require_independence_proof && !isAssetAllowedByIndependence(asset, input.scope))) {
      suppressedCount++;
      continue;
    }
    eligible.push(cloneFrozenCandidate(asset));
  }

  const eligibleIdSet = new Set(eligible.map((a) => a.version_id));
  const acceptedRequiredIds = inputValidation.ok
    ? inputValidation.accepted.map((a) => a.version_id).filter((id) => eligibleIdSet.has(id))
    : [];

  const explicitAssociatedSet = new Set<string>();
  for (const id of input.explicitly_associated_version_ids ?? []) if (eligibleIdSet.has(id)) explicitAssociatedSet.add(id);
  for (const asset of eligible) {
    if (asset.scope === "finding" && asset.finding_id && (input.scope.allowed_finding_ids ?? []).includes(asset.finding_id)) {
      explicitAssociatedSet.add(asset.version_id);
    }
  }

  const initialDeliveryIds = isolation.allow_initial_delivery
    ? isolation.restrict_candidates_to_explicit_sources
      ? [...new Set([...acceptedRequiredIds, ...explicitAssociatedSet])]
      : [...new Set(acceptedRequiredIds)]
    : [];

  const finalCandidates = isolation.restrict_candidates_to_explicit_sources
    ? eligible.filter((asset) => initialDeliveryIds.includes(asset.version_id))
    : eligible;
  if (isolation.restrict_candidates_to_explicit_sources) suppressedCount += eligible.length - finalCandidates.length;

  finalCandidates.sort((a, b) =>
    compareCodePoint(normalizeLogicalPath(a.key).toLowerCase(), normalizeLogicalPath(b.key).toLowerCase())
    || compareCodePoint(normalizeLogicalPath(a.key), normalizeLogicalPath(b.key))
    || compareCodePoint(a.version_id, b.version_id),
  );

  return Object.freeze({
    policy_version: SELECTION_POLICY_VERSION,
    selection_revision: computeFrozenSelectionRevision({ isolation, candidates: finalCandidates, initial_delivery_version_ids: initialDeliveryIds }),
    isolation,
    candidates: Object.freeze(finalCandidates),
    initial_delivery_version_ids: Object.freeze(initialDeliveryIds),
    explicitly_associated_version_ids: Object.freeze([...explicitAssociatedSet].sort(compareCodePoint)),
    suppressed_count: suppressedCount,
    input_validation: inputValidation,
  });
}

/** 投影作业可见的目录条目：未确认交付的候选绝不包含 read_path；只读目录作业永不暴露 read_path。 */
export function projectCatalogListItem(input: {
  readonly entry: RankedCandidateResult;
  readonly isolation: JobIsolationPolicyDecision;
  readonly delivered_version_ids: ReadonlySet<string>;
}): ProjectedCatalogListItem {
  const { candidate, reasons } = input.entry;
  const isDelivered =
    input.isolation.allow_initial_delivery
    && !input.isolation.clear_candidates
    && input.delivered_version_ids.has(candidate.version_id);

  const availability: ProjectedCatalogListItem["availability"] = isDelivered
    ? "delivered"
    : input.isolation.can_request_assets
      ? "requestable"
      : "catalog_only";

  const base: ProjectedCatalogListItem = {
    asset_id: candidate.asset_id,
    version_id: candidate.version_id,
    version: candidate.version,
    scope: candidate.scope,
    key: normalizeLogicalPath(candidate.key),
    content_sha256: candidate.sha256.toLowerCase(),
    bytes: candidate.bytes,
    ...(candidate.summary ? { summary: candidate.summary } : {}),
    classification: normalizeClassification(candidate.classification),
    reasons,
    availability,
  };
  return isDelivered && candidate.mount_path ? { ...base, read_path: candidate.mount_path } : base;
}

/** 在已冻结作业选择清单内执行筛选、排序、计数与目录条目投影。 */
export function queryFrozenSelection(
  frozen: FrozenJobSelection,
  input: {
    readonly filter?: SharedAssetQueryFilter;
    readonly prefer?: SharedAssetPreferenceInput;
    /** 当前 Attempt 已确认交付的 version_id（默认等于初始交付集合） */
    readonly delivered_version_ids?: readonly string[];
  } = {},
): FrozenSelectionQueryResult {
  const emptyCounts = { total: 0, facets: emptyFacetCounts() };
  const filterValidation = validateAndNormalizeQueryFilter(input.filter);
  const prefValidation = normalizePreferences(input.prefer);
  const errors: RepairableValidationError[] = [
    ...(filterValidation.ok ? [] : filterValidation.errors),
    ...(prefValidation.ok ? [] : prefValidation.errors),
  ];

  if (errors.length > 0 || !filterValidation.ok || !prefValidation.ok) {
    return {
      ok: false, errors,
      selection_revision: frozen.selection_revision,
      can_list_catalog: frozen.isolation.can_list_catalog,
      can_request_assets: frozen.isolation.can_request_assets,
      items: [], ranked: [], counts: emptyCounts,
    };
  }

  if (frozen.isolation.clear_candidates || !frozen.isolation.can_list_catalog) {
    return {
      ok: true, errors: [],
      selection_revision: frozen.selection_revision,
      can_list_catalog: frozen.isolation.can_list_catalog,
      can_request_assets: frozen.isolation.can_request_assets,
      items: [], ranked: [], counts: emptyCounts,
    };
  }

  const filter = filterValidation.filter;
  const parsedQuery = filter.query ? parseSearchQuery(filter.query) : undefined;
  const baseMatched = deduplicateByVersionId(frozen.candidates).filter((c) => matchesBaseConditions(c, filter, parsedQuery));
  const selected = baseMatched.filter((c) => matchesExactFacets(c, filter));

  const ranked = rankFrozenCandidates({
    candidates: selected,
    preferences: prefValidation.preferences,
    query: filter.query,
    required_version_ids: frozen.initial_delivery_version_ids,
    explicitly_associated_version_ids: frozen.explicitly_associated_version_ids,
  });

  const deliveredSet = new Set(input.delivered_version_ids ?? frozen.initial_delivery_version_ids);
  const items = ranked.map((entry) => projectCatalogListItem({ entry, isolation: frozen.isolation, delivered_version_ids: deliveredSet }));

  return {
    ok: true, errors: [],
    selection_revision: frozen.selection_revision,
    can_list_catalog: frozen.isolation.can_list_catalog,
    can_request_assets: frozen.isolation.can_request_assets,
    items, ranked,
    counts: { total: selected.length, facets: computeFacetCounts(baseMatched, filter) },
  };
}
