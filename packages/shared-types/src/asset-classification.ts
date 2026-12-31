import { z } from "zod";

// ---------- 项目数据分层生命周期、通用工件角色与开放标签（#2013 / #2015） ----------

export const sharedAssetLifecycles = ["project_reusable", "canvas_artifact"] as const;
export type SharedAssetLifecycle = typeof sharedAssetLifecycles[number];

export const sharedAssetArtifactRoles = ["target", "spec", "harness", "config", "evidence", "other"] as const;
export type SharedAssetArtifactRole = typeof sharedAssetArtifactRoles[number];

export const SHARED_ASSET_DOMAIN_TAG_RE = /^[a-z0-9][a-z0-9._:/-]{0,47}$/;
export const MAX_SHARED_ASSET_DOMAIN_TAGS = 16;

export const SharedAssetDomainTags = z
  .array(z.string().trim().toLowerCase().regex(SHARED_ASSET_DOMAIN_TAG_RE, "标签须为 1-48 位小写字母、数字或 . _ : / -"))
  .max(MAX_SHARED_ASSET_DOMAIN_TAGS);
export type SharedAssetDomainTags = z.infer<typeof SharedAssetDomainTags>;

export const sharedAssetDirectorySorts = ["heat", "recent", "key"] as const;
export type SharedAssetDirectorySort = typeof sharedAssetDirectorySorts[number];

export const assetClassificationSources = ["auto", "manual"] as const;
export type AssetClassificationSource = typeof assetClassificationSources[number];

// 单轨自动生效分类（#2015）：仅用于目录查找与排序，空集合表示无强特征依据，不得由标签推断权限。
export const assetKinds = ["source", "api", "document", "package", "firmware", "config", "dataset", "log"] as const;
export const assetPlatforms = ["android", "ios", "harmony", "windows", "macos", "linux"] as const;
export const assetFacets = ["kinds", "platforms"] as const;
export type AssetKind = typeof assetKinds[number];
export type AssetPlatform = typeof assetPlatforms[number];
export type AssetFacet = typeof assetFacets[number];
export type AssetSelections = {
  kinds: AssetKind[];
  platforms: AssetPlatform[];
};

export const assetCategoryNames = {
  source: "源代码", api: "接口定义", document: "说明文档", package: "安装包", firmware: "固件",
  config: "配置", dataset: "数据集", log: "日志",
  android: "Android", ios: "iOS", harmony: "HarmonyOS", windows: "Windows", macos: "macOS", linux: "Linux",
} satisfies Record<AssetSelections[AssetFacet][number], string>;

function uniqueFacetList<T extends string>(values: readonly T[]) {
  return z.array(z.enum(values)).max(values.length).refine(
    (items) => new Set(items).size === items.length, "同一分类只能选择一次",
  );
}

/** 单轨人工覆盖契约；传 null 表示清除覆盖并恢复自动判断。 */
export const AssetClassificationOverride = z.object({
  kinds: uniqueFacetList(assetKinds).optional(),
  platforms: uniqueFacetList(assetPlatforms).optional(),
}).strict().nullable();
export type AssetClassificationOverride = z.infer<typeof AssetClassificationOverride>;

export const assetFormats = ["text", "json", "yaml", "pdf", "zip", "gzip", "tar", "binary", "unknown"] as const;
export const assetEvidenceCodes = [
  "openapi",
  "android_package",
  "ios_package",
  "harmony_package",
  "elf_binary",
  "squashfs_firmware",
  "tabular_data",
  "json_records",
  "sarif_report",
  "json_lines",
  "otlp_logs",
  "structured_log",
  "delimited_table",
  "timestamped_log",
  "html_page",
  "source",
  "markdown",
  "pdf",
  "tar_archive",
  "archive",
  "conflict",
  "limit",
  "unknown",
] as const;
export type AssetObservations = AssetSelections & {
  format: typeof assetFormats[number];
  evidence: typeof assetEvidenceCodes[number];
  inferred_domain_tags: string[];
  inferred_role: SharedAssetArtifactRole | null;
};
export type AssetClassification = AssetSelections & {
  source: AssetClassificationSource;
  revision: number;
};
export type AssetClassificationDetail = AssetClassification & {
  rule_revision: number;
  observations: AssetObservations;
  manual_override: AssetClassificationOverride;
};

// ---------- 阶段 B：任务显式共享资产输入与冻结快照共享契约 ----------

export const MAX_SHARED_ASSET_INPUTS = 50;
export const SHARED_ASSET_SHA256_RE = /^[0-9a-f]{64}$/;

/** 创建任务/作业时可选提交的精确共享资产版本引用；严禁接受宿主机路径或跨项目开关。 */
export const SharedAssetInputRef = z.object({
  version_id: z.string().uuid(),
  content_sha256: z.string().trim().toLowerCase().regex(
    SHARED_ASSET_SHA256_RE,
    "content_sha256 必须为 64 位小写十六进制 SHA-256 摘要",
  ),
}).strict();
export type SharedAssetInputRef = z.infer<typeof SharedAssetInputRef>;

export const SharedAssetInputsList = z.array(SharedAssetInputRef).max(MAX_SHARED_ASSET_INPUTS);

export const sharedAssetIsolationModes = [
  "standard",
  "catalog_readonly",
  "independent_review",
  "report",
  "knowledge_isolated",
  "trial_arm_asset_free",
  "system_asset_free",
] as const;
export type SharedAssetIsolationMode = typeof sharedAssetIsolationModes[number];

export type SharedAssetDeliveryState = "delivered" | "candidate";

export type SharedAssetSelectionBasis =
  | "explicit_user_input"
  | "contract_required"
  | "finding_association"
  | "report_bound_source"
  | "scope_candidate";

export type FrozenSharedAssetClassification = AssetSelections & {
  source: AssetClassificationSource;
  revision: number;
};

export interface FrozenSharedAssetsPolicy {
  policy_version: string;
  isolation_mode: SharedAssetIsolationMode;
  can_list_catalog: boolean;
  can_request_assets: boolean;
  allow_initial_delivery: boolean;
  expose_prompt_hint: boolean;
  initial_delivery_version_ids: string[];
  explicitly_associated_version_ids: string[];
}

export interface SharedAssetSupersededDetail {
  asset_id: string;
  key: string;
  selected_version_id: string;
  selected_version: number;
  current_version_id: string;
  current_version: number;
  current_sha256: string;
}

export interface SharedAssetInputErrorDetail {
  index: number;
  field: string;
  code:
    | "invalid_shared_asset_input"
    | "conflicting_shared_asset_input"
    | "version_not_in_authorized_scope"
    | "content_sha256_mismatch"
    | "version_superseded_requires_confirmation";
  message: string;
  guidance: string;
  repairable: boolean;
  requires_user_confirmation: boolean;
  preserve_draft: boolean;
  superseded_detail?: SharedAssetSupersededDetail;
}

// ---------- 共享资产使用记录与保留期策略（#1807 / #2014） ----------

export const DEFAULT_SHARED_ASSET_RETENTION_DAYS = 90;
export const DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS = 7;
export const DEFAULT_ARCHIVED_PURGE_DAYS = 30;
export const MAX_SHARED_ASSET_RETENTION_DAYS = 3650;
export const MAX_CANVAS_ARTIFACT_RETENTION_DAYS = 365;
export const MAX_ARCHIVED_PURGE_DAYS = 3650;

export const sharedAssetListStatuses = ["active", "archived"] as const;
export type SharedAssetListStatus = typeof sharedAssetListStatuses[number];

export const sharedAssetUsageKinds = ["candidate", "delivered", "cited", "preview", "download"] as const;
export type SharedAssetUsageKind = typeof sharedAssetUsageKinds[number];

export const sharedAssetUsageResults = ["ok", "denied", "error", "unpreviewable"] as const;
export type SharedAssetUsageResult = typeof sharedAssetUsageResults[number];

export const sharedAssetUsageObservationStates = ["observed", "no_recorded_usage"] as const;
export type SharedAssetUsageObservationState = typeof sharedAssetUsageObservationStates[number];

export const sharedAssetRetentionActions = ["archive"] as const;
export type SharedAssetRetentionAction = typeof sharedAssetRetentionActions[number];

export interface FrozenSharedAssetsCatalogSummary {
  total_count: number;
  initial_delivery_count: number;
  explicit_count: number;
}

export const sharedAssetRetentionHoldReasons = [
  "retention_disabled",
  "purge_disabled",
  "review_hold",
  "canvas_unfinished",
  "policy_not_configured",
  "within_retention_window",
  "within_archive_grace_window",
  "cited_by_report",
  "attached_to_message",
  "active_job_candidate",
  "recent_usage_observed",
  "recent_access_observed",
  "non_project_scope",
  "quarantined",
] as const;
export type SharedAssetRetentionHoldReason = typeof sharedAssetRetentionHoldReasons[number];

/** 单版本或整项资产的只读使用统计；区分交付/引用/服务端读取成功与拒绝/失败，未观察到记录不等于无价值。 */
export interface SharedAssetUsageSummary {
  observation_state: SharedAssetUsageObservationState;
  candidate_count: number;
  delivered_count: number;
  cited_count: number;
  preview_ok_count: number;
  download_ok_count: number;
  access_failed_count: number;
  last_used_at: string | null;
  last_accessed_at: string | null;
}

export interface SharedAssetVersionUsageSummary extends SharedAssetUsageSummary {
  version_id: string;
  version: number;
  bytes: number;
  created_at: string;
}

export interface SharedAssetRetentionProjection {
  enabled: boolean;
  retention_days: number | null;
  action: SharedAssetRetentionAction | "purge";
  eligible: boolean;
  expires_at: string | null;
  hold_reasons: SharedAssetRetentionHoldReason[];
}

export interface SharedAssetRetentionSweepItem {
  asset_id: string;
  logical_key: string;
  current_version: number;
  latest_version_created_at: string;
  expires_at: string;
}

export interface SharedAssetPurgeItem {
  asset_id: string;
  logical_key: string;
  current_version: number;
  lifecycle: SharedAssetLifecycle;
  purge_at: string;
}

export interface SharedAssetRetentionSweepResult {
  limit: number;
  purge_enabled: boolean;
  purge_candidates: SharedAssetPurgeItem[];
  project_id: string;
  dry_run: boolean;
  retention_enabled: boolean;
  retention_days: number | null;
  canvas_artifact_retention_days: number;
  archived_purge_days: number;
  action: SharedAssetRetentionAction;
  scanned: number;
  eligible_count: number;
  archived_count: number;
  canvas_artifacts_eligible_count: number;
  canvas_artifacts_purged_count: number;
  archived_purge_eligible_count: number;
  archived_purged_count: number;
  protected_counts: Partial<Record<SharedAssetRetentionHoldReason, number>>;
  archived_purge_protected_counts: Partial<Record<SharedAssetRetentionHoldReason, number>>;
  candidates: SharedAssetRetentionSweepItem[];
}
