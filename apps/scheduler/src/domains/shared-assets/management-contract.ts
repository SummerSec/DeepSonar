import { z } from "zod";
import {
  AssetClassificationChanges, assetDomains, assetEvidenceCodes, assetFacets, assetFormats, assetKinds, assetPlatforms,
  sharedAssetArtifactRoles, SharedAssetDomainTags, sharedAssetLifecycles, sharedAssetListStatuses,
  sharedAssetRetentionActions, sharedAssetRetentionHoldReasons, sharedAssetUsageObservationStates,
} from "@deepsonar/shared-types";

const VersionGuard = z.object({
  expected_version: z.number().int().min(1),
  expected_metadata_etag: z.string().regex(/^[0-9a-f]{64}$/),
});
export const CorrectAssetBody = z.object({
  version_id: z.string().uuid(),
  expected_classification_revision: z.number().int().min(0),
  classification_changes: AssetClassificationChanges,
}).strict();
export const UpdateAssetBody = VersionGuard.extend({
  content: z.string().optional(),
  content_type: z.string().trim().min(1).max(160).optional(),
  summary: z.string().trim().max(200).nullable().optional(),
  labels: z.record(z.string().min(1).max(60), z.string().max(200)).optional(),
  lifecycle: z.enum(sharedAssetLifecycles).optional(),
  artifact_role: z.enum(sharedAssetArtifactRoles).optional(),
  domain_tags: SharedAssetDomainTags.optional(),
}).strict().refine(
  (value) => value.content !== undefined || value.summary !== undefined || value.labels !== undefined
    || value.lifecycle !== undefined || value.artifact_role !== undefined || value.domain_tags !== undefined,
  { message: "至少提供 content、summary、labels、lifecycle、artifact_role 或 domain_tags 之一" },
);

const arrayOf = (values: readonly string[]) => ({
  type: "array", items: { type: "string", enum: values }, maxItems: values.length,
});
const facets = { domains: arrayOf(assetDomains), kinds: arrayOf(assetKinds), platforms: arrayOf(assetPlatforms) };
const classification = {
  type: "object", required: [...assetFacets, "suggestions", "revision", "pending", "corrected"],
  properties: { ...facets, suggestions: { type: "object", required: assetFacets, properties: facets }, revision: { type: "integer", minimum: 0 }, pending: { type: "boolean" }, corrected: { type: "boolean" } },
};
const changes = z.toJSONSchema(AssetClassificationChanges, { target: "openapi-3.0", io: "input" });
const detail = {
  type: "object", required: [...classification.required, "rule_revision", "observations", "corrections"],
  properties: {
    ...classification.properties, rule_revision: { type: "integer", minimum: 0 }, corrections: changes,
    observations: {
      type: "object", required: [...assetFacets, "format", "evidence"],
      properties: {
        ...facets, format: { type: "string", enum: assetFormats }, evidence: { type: "string", enum: assetEvidenceCodes },
      },
    },
  },
};
const versionFields = {
  version_id: { type: "string", format: "uuid" }, version: { type: "integer", minimum: 1 },
  metadata_etag: { type: "string", pattern: "^[0-9a-f]{64}$" },
};
const file = { type: "object", properties: {
  ...versionFields, classification: detail, version_origin: { type: "string", enum: ["human", "agent", "system"] },
  lifecycle: { type: "string", enum: sharedAssetLifecycles },
  source_canvas_id: { type: "string", nullable: true },
  artifact_role: { type: "string", enum: sharedAssetArtifactRoles },
  domain_tags: { type: "array", items: { type: "string" }, maxItems: 16 },
} };
const binary = { type: "string", format: "binary" };
const fileType = { type: "string", maxLength: 160 };
const conflicts = {
  "409": {
    description: "重名、历史内容重复或版本已变化。仅有读取权限时返回对应的版本提示，重新核对后再提交。",
    content: { "application/json": { schema: { type: "object", properties: {
      error: { type: "string" }, asset_id: versionFields.version_id, metadata_etag: versionFields.metadata_etag,
      current_version: versionFields.version, duplicate_version: versionFields.version,
      classification_revision: { type: "integer", minimum: 0 },
    } } } },
  },
};

const usageSummarySchema = {
  type: "object",
  required: [
    "observation_state", "candidate_count", "delivered_count", "cited_count",
    "preview_ok_count", "download_ok_count", "access_failed_count", "last_used_at", "last_accessed_at",
  ],
  properties: {
    observation_state: { type: "string", enum: sharedAssetUsageObservationStates },
    candidate_count: { type: "integer", minimum: 0 },
    delivered_count: { type: "integer", minimum: 0 },
    cited_count: { type: "integer", minimum: 0 },
    preview_ok_count: { type: "integer", minimum: 0 },
    download_ok_count: { type: "integer", minimum: 0 },
    access_failed_count: { type: "integer", minimum: 0 },
    last_used_at: { type: "string", format: "date-time", nullable: true },
    last_accessed_at: { type: "string", format: "date-time", nullable: true },
  },
};
const retentionProjectionSchema = {
  type: "object",
  required: ["enabled", "retention_days", "action", "eligible", "expires_at", "hold_reasons"],
  properties: {
    enabled: { type: "boolean" },
    retention_days: { type: "integer", minimum: 1, maximum: 3650, nullable: true },
    action: { type: "string", enum: sharedAssetRetentionActions },
    eligible: { type: "boolean" },
    expires_at: { type: "string", format: "date-time", nullable: true },
    hold_reasons: { type: "array", items: { type: "string", enum: sharedAssetRetentionHoldReasons } },
  },
};
export const assetPolicyResponses = {
  "200": {
    type: "object", required: ["project_id", "platform_enabled", "revision"],
    properties: {
      project_id: { type: "string", format: "uuid" }, platform_enabled: { type: "boolean" },
      retention_enabled: { type: "boolean", description: "默认 true；开启后按两阶段策略自动归档与清理项目共享资产，项目可显式关闭。" },
      retention_days: { type: "integer", minimum: 1, maximum: 3650, nullable: true, description: "默认 90 天；项目可复用资产滑动保留天数。" },
      canvas_artifact_retention_days: { type: "integer", minimum: 1, maximum: 365, description: "默认 7 天；未提升画布工件保留天数。" },
      archived_purge_days: { type: "integer", minimum: 1, maximum: 3650, description: "默认 30 天；归档资产物理清理宽限天数。" },
      retention_action: { type: "string", enum: sharedAssetRetentionActions },
      revision: { type: "integer", minimum: 0, description: "未设置时为 0，首次保存后为 1，每次保存递增。" },
      updated_by: { type: "string", nullable: true }, updated_at: { type: "string", format: "date-time" },
    },
  },
};
export const assetRetentionSweep = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      dry_run: { type: "boolean", default: true },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
  },
  responses: {
    "200": {
      type: "object",
      required: [
        "project_id", "dry_run", "retention_enabled", "retention_days",
        "canvas_artifact_retention_days", "archived_purge_days", "action",
        "scanned", "eligible_count", "archived_count",
        "canvas_artifacts_eligible_count", "canvas_artifacts_purged_count",
        "archived_purge_eligible_count", "archived_purged_count",
        "protected_counts", "archived_purge_protected_counts", "candidates",
      ],
      properties: {
        project_id: { type: "string", format: "uuid" },
        dry_run: { type: "boolean" },
        retention_enabled: { type: "boolean" },
        retention_days: { type: "integer", minimum: 1, maximum: 3650, nullable: true },
        canvas_artifact_retention_days: { type: "integer", minimum: 1, maximum: 365 },
        archived_purge_days: { type: "integer", minimum: 1, maximum: 3650 },
        action: { type: "string", enum: sharedAssetRetentionActions },
        scanned: { type: "integer", minimum: 0 },
        eligible_count: { type: "integer", minimum: 0 },
        archived_count: { type: "integer", minimum: 0 },
        canvas_artifacts_eligible_count: { type: "integer", minimum: 0 },
        canvas_artifacts_purged_count: { type: "integer", minimum: 0 },
        archived_purge_eligible_count: { type: "integer", minimum: 0 },
        archived_purged_count: { type: "integer", minimum: 0 },
        protected_counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        archived_purge_protected_counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        candidates: { type: "array", items: { type: "object", properties: {
          asset_id: { type: "string", format: "uuid" },
          logical_key: { type: "string" },
          current_version: { type: "integer", minimum: 1 },
          latest_version_created_at: { type: "string", format: "date-time" },
          expires_at: { type: "string", format: "date-time" },
        } } },
      },
    },
  },
};

export const assetReclassifyResponses = {
  "200": {
    type: "object", required: ["scheduled", "dry_run", "scope", "rule_revision", "pending"],
    properties: {
      scheduled: { type: "boolean" },
      dry_run: { type: "boolean" },
      scope: { type: "string", enum: ["global"] },
      rule_revision: { type: "integer", minimum: 1 },
      pending: { type: "integer", minimum: 0 },
    },
  },
};

const optionCounts = { type: "object", additionalProperties: { type: "integer", minimum: 1 } };
export const assetDirectory = {
  description: "同一维度重复参数取并集，跨维度、业务标签（label=键=值，仅匹配已授权作用域内 labels_json，不参与内容分类推断）和关键词取交集。未确定与同维度的具体值互斥。先按授权范围筛选，再分页。counts.exact 与 counts.suggested 分别统计分页前的精确命中和仅凭建议命中，两组互斥。counts.pending 统计授权范围内符合关键词、业务标签和未确定条件的待识别文件，忽略具体分类值，不能与匹配数相加。旧规则的观察只保留作记录，补算前停用其建议。counts.domains、counts.kinds 和 counts.platforms 只计确定值，忽略本维度的具体多选，保留其余条件，未列出的选项为零，分项可重叠。match=suggested 至少指定一个具体分类，只返回需要建议才可匹配的文件。",
  query: {
    ...facets,
    lifecycle: { type: "string", enum: sharedAssetLifecycles, description: "按工件生命周期筛选（canvas_artifact 或 project_reusable）。" },
    artifact_role: { type: "string", enum: sharedAssetArtifactRoles, description: "按工件角色筛选。" },
    domain_tag: { type: "string", maxLength: 48, description: "按单个开放领域/环境标签筛选（自动转小写）。" },
    source_canvas_id: { type: "string", maxLength: 200, description: "按来源画布 ID 筛选。" },
    status: { type: "string", enum: sharedAssetListStatuses, default: "active", description: "目录状态（默认 active；传 archived 查看已归档资产）。" },
    label: { type: "array", items: { type: "string", maxLength: 261 }, maxItems: 10, description: "业务标签精确筛选（格式 key=value，如 round=1、outcome=confirmed、evidence_kind=poc），与文件内容分类严格分离。" },
    match: { type: "string", enum: ["suggested"] }, unclassified: { type: "string", enum: assetFacets }, query: { type: "string", maxLength: 120 },
    limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 },
  },
  responses: { "200": { type: "object", required: ["items", "result_revision", "counts", "limit", "offset"], properties: {
    result_revision: {
      type: "string", pattern: "^[0-9a-f]{64}$",
      description: "当前筛选和匹配组内、分页前的有序版本清单摘要。翻页时只合并同一范围、相同修订的结果。不能用于授权或修改文件。",
    },
    counts: { type: "object", required: ["exact", "suggested", "pending", ...assetFacets], properties: {
      exact: { type: "integer", minimum: 0 }, suggested: { type: "integer", minimum: 0 }, pending: { type: "integer", minimum: 0 },
      domains: optionCounts, kinds: optionCounts, platforms: optionCounts,
    } },
    items: { type: "array", items: { type: "object", properties: {
      ...versionFields,
      lifecycle: { type: "string", enum: sharedAssetLifecycles },
      source_canvas_id: { type: "string", nullable: true },
      artifact_role: { type: "string", enum: sharedAssetArtifactRoles },
      domain_tags: { type: "array", items: { type: "string" }, maxItems: 16 },
      classification, usage: usageSummarySchema, retention: retentionProjectionSchema,
    } } },
    limit: { type: "integer" }, offset: { type: "integer" },
  } } },
};
export const assetUpload = {
  bodyContentType: "application/octet-stream", body: binary, successStatus: "201" as const,
  requiredHeaders: ["X-Asset-Key"],
  headers: {
    "X-Asset-Key": { type: "string", minLength: 1, maxLength: 2160, description: "解码后相对路径最长 240 字符，以正斜杠分隔" },
    "X-Asset-Key-Encoding": { type: "string", enum: ["percent"], description: "指定后按 UTF-8 百分号编码解码一次" },
    "X-Asset-Labels": { type: "string", maxLength: 4000 }, "X-Asset-Content-Type": fileType,
    "X-Asset-Lifecycle": { type: "string", enum: sharedAssetLifecycles, description: "工件生命周期；仅 project 作用域支持 canvas_artifact，平台与 Finding 资产禁止 canvas_artifact。" },
    "X-Asset-Role": { type: "string", enum: sharedAssetArtifactRoles, description: "工件角色（默认 other）。" },
    "X-Asset-Tags": { type: "string", maxLength: 2000, description: "开放领域/环境标签 JSON 字符串数组（最多 16 个）。" },
    "X-Asset-Source-Canvas-Id": { type: "string", maxLength: 200, description: "可选来源画布 ID。" },
  },
  responses: { "201": file, ...conflicts },
};
export const assetDetails = {
  ...file,
  properties: {
    ...file.properties,
    labels_json: { type: "object", additionalProperties: { type: "string" } },
    usage: usageSummarySchema,
    versions_usage: { type: "array", items: { type: "object", properties: {
      version_id: versionFields.version_id,
      version: versionFields.version,
      bytes: { type: "integer", minimum: 0 },
      created_at: { type: "string", format: "date-time" },
      ...usageSummarySchema.properties,
    } } },
    retention: retentionProjectionSchema,
  },
};
const writer = "要求 assets:read 和 assets:write，平台文件另需管理员身份。";
const saved = { "200": file, ...conflicts };
export const assetUpdate = {
  description: writer + "在线编辑正文、摘要、标签、生命周期（仅限 project 资产提升至 project_reusable）、工件角色或领域标签，核对当前版本和元数据校验值。",
  body: z.toJSONSchema(UpdateAssetBody, { target: "openapi-3.0", io: "input" }), responses: saved,
};
export const assetCorrection = {
  description: writer + "仅核对版本标识与分类修订。每个维度提交完整增减集合，传 null 恢复自动判断，省略保留。",
  body: z.toJSONSchema(CorrectAssetBody, { target: "openapi-3.0", io: "input" }), responses: saved,
};
export const assetVersion = {
  description: writer + "按当前版号提交原始文件，沿用提交时的路径和最新说明。重复当前内容不升版。",
  bodyContentType: "application/octet-stream", body: binary, requiredHeaders: ["X-Expected-Version"],
  headers: { "X-Expected-Version": versionFields.version, "X-Asset-Content-Type": fileType },
  responses: saved,
};
export const assetDelete = {
  description: "只移除已确认版本仍为当前版的文件。正文换版返回 409 asset_version_conflict，须重新核对并确认。隔离文件不可删除。",
  requiredHeaders: ["X-Expected-Version-Id"],
  headers: { "X-Expected-Version-Id": versionFields.version_id },
  responses: {
    "200": { type: "object", required: ["deleted", "mode", "id", "version_id", "reason"], properties: {
      deleted: { type: "boolean", enum: [true] }, mode: { type: "string", enum: ["deleted", "archived"] },
      id: versionFields.version_id, version_id: versionFields.version_id, reason: { type: "string", nullable: true },
    } },
  },
};
