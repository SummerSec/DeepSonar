import { createHash } from "node:crypto";
import {
  assertSharedAssetBlobUri,
  getSharedAssetBlobStore,
} from "../../blob-store/index.js";
import { lockQuota, registerPreparedBlob, withPreparedBlob, type QuotaScope } from "./upload-storage.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { notifyProjectGoalAutopilotInTx } from "../project-goal-autopilot/store.js";
import {
  canonicalizeSharedAssetLabels, sharedAssetMetadataEtag, validateAssetContentType,
  type SharedAssetOrigin, type SharedAssetScope,
} from "./activation.js";
import {
  type AssetFacet,
  type AssetSelections,
  type FrozenSharedAssetClassification,
  type FrozenSharedAssetsPolicy,
  type SharedAssetArtifactRole,
  type SharedAssetDeliveryState,
  type SharedAssetDirectorySort,
  type SharedAssetIsolationMode,
  type SharedAssetLifecycle,
  type SharedAssetListStatus,
  type SharedAssetSelectionBasis,
} from "@deepsonar/shared-types";
import {
  normalizeSharedAssetDomainTags,
  normalizeSharedAssetLifecycle,
  normalizeSharedAssetRole,
  readStoredDomainTags,
} from "./artifact-metadata.js";
import { hydrateSnapshotSharedAssets } from "./frozen-catalog-store.js";
import { AssetConflict, classificationDetail, effectiveSelection, readClassification, saveClassification, type ClassificationUpdate } from "./classification.js";
import { inspectAsset, unknownAsset } from "./recognition.js";
import {
  resolvePhaseBSharedAssetSelection,
  selectSharedAssetsForJobVersionBinding,
  type ResolveSharedAssetSelectionOptions,
  type ResolvedSharedAssetSelection,
} from "./job-selection.js";
import { emptySharedAssetUsageSummary, loadSharedAssetUsageProjections } from "./usage-retention.js";

export * from "./activation.js";

export type {
  FrozenSharedAssetClassification,
  FrozenSharedAssetsPolicy,
  SharedAssetIsolationMode,
  SharedAssetSelectionBasis,
};
export type SharedAssetSelectionReason = SharedAssetSelectionBasis;

export interface SharedAssetSelection {
  asset_id: string;
  version_id: string;
  version: number;
  scope: SharedAssetScope;
  project_id: string | null;
  finding_id: string | null;
  key: string;
  sha256: string;
  bytes: number;
  content_type: string;
  origin: SharedAssetOrigin;
  labels: Record<string, string>;
  summary?: string | null;
  updated_at?: string;
  version_created_at?: string;
  /** 分层生命周期归属、来源画布、通用工件角色与开放领域标签（#2013）。 */
  lifecycle?: SharedAssetLifecycle;
  source_canvas_id?: string | null;
  artifact_role?: SharedAssetArtifactRole;
  domain_tags?: string[];
  /** 仅历史或过渡快照可能残留；阶段 C 从 shared_asset_blobs 实时解析，不依赖且不向来宾暴露。 */
  blob_uri?: string;
  /** 仅服务端冻结目标只读挂载路径；未确认交付前严禁作为 read_path 返回给来宾。 */
  mount_path: string;
  /** 冻结有效分类与低可靠建议（创建期单事务快照；严禁写入宿主 blob_uri）。 */
  classification: FrozenSharedAssetClassification;
  classification_revision: number;
  initial_delivery: boolean;
  delivery_mode: SharedAssetDeliveryState;
  selection_reason: SharedAssetSelectionBasis;
  selection_basis: SharedAssetSelectionBasis[];
}

export type AssetListQuery = Partial<AssetSelections> & {
  query?: string;
  labels?: Record<string, string>;
  limit?: number;
  offset?: number;
  origin?: SharedAssetOrigin;
  sort?: SharedAssetDirectorySort;
  lifecycle?: SharedAssetLifecycle;
  artifactRole?: SharedAssetArtifactRole;
  domainTag?: string;
  sourceCanvasId?: string;
  status?: SharedAssetListStatus;
};

export async function listSharedAssets(input: AssetListQuery & {
  scope: SharedAssetScope; projectId?: string; findingId?: string;
}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  const sort: SharedAssetDirectorySort = input.sort ?? "heat";
  const query = input.query?.trim();
  const pattern = query ? `%${query.replace(/[\\%_]/g, "\\$&")}%` : null;
  const labelEntries = Object.entries(input.labels ?? {}).filter(([k, v]) => k.length > 0 && v.length > 0);
  const labelFilter = labelEntries.length ? Object.fromEntries(labelEntries) : null;
  const owner = input.scope === "platform" ? sql`a.scope_type='platform'`
    : input.scope === "finding"
      ? sql`a.scope_type='finding' AND a.project_id=${input.projectId!} AND a.finding_id=${input.findingId!}`
      : sql`a.scope_type='project' AND a.project_id=${input.projectId!}`;
  const matches = (key: AssetFacet) => {
    const values = input[key];
    if (!values?.length) return sql`true`;
    return sql`(c.effective_json -> ${key}::text) ?| ${sql.array(values)}::text[]`;
  };
  const roleMatches = input.artifactRole ? sql`a.artifact_role = ${input.artifactRole}` : sql`true`;
  const tagMatches = input.domainTag?.trim()
    ? sql`a.domain_tags_json @> ${sql.json([input.domainTag.trim().toLowerCase()])}::jsonb`
    : sql`true`;
  const arrayFacetCounts = (col: "kinds" | "platforms" | "domain_tags") => sql`COALESCE((SELECT jsonb_object_agg(item,n) FROM (
    SELECT item,sum(file_count) AS n FROM grouped
    CROSS JOIN LATERAL jsonb_array_elements_text(${sql(col)}) AS part(item)
    GROUP BY item
  ) AS parts),'{}'::jsonb)`;
  const scalarFacetCounts = (col: "artifact_role") => sql`COALESCE((SELECT jsonb_object_agg(item,n) FROM (
    SELECT ${sql(col)} AS item,sum(file_count) AS n FROM grouped
    WHERE ${sql(col)} IS NOT NULL
    GROUP BY ${sql(col)}
  ) AS parts),'{}'::jsonb)`;
  const searchCond = pattern
    ? sql`AND (a.logical_key ILIKE ${pattern} OR a.labels_json::text ILIKE ${pattern})`
    : sql``;
  const labelCond = labelFilter
    ? sql`AND a.labels_json @> ${sql.json(labelFilter)}::jsonb`
    : sql``;
  const originCond = input.origin
    ? sql`AND a.origin = ${input.origin}`
    : sql``;
  const lifecycleCond = input.lifecycle
    ? sql`AND a.lifecycle = ${input.lifecycle}`
    : sql``;
  const canvasCond = input.sourceCanvasId?.trim()
    ? sql`AND a.source_canvas_id = ${input.sourceCanvasId.trim()}`
    : sql``;
  const orderBy = sort === "recent"
    ? sql`created_at DESC, id DESC`
    : sort === "key"
      ? sql`logical_key ASC, id DESC`
      : sql`reuse_heat DESC, COALESCE(last_used_at, created_at) DESC, logical_key ASC, id DESC`;
  // 一次查询固定授权范围、单轨计数和本页。复用热度按 delivered/cited 成功事件聚合，零写入副作用。
  const rows = await sql`
    WITH scoped AS (
      SELECT a.id,v.id AS version_id,a.logical_key,v.created_at,
        COALESCE(heat.reuse_heat, 0)::int AS reuse_heat,
        heat.last_used_at,
        (${matches("kinds")} AND ${matches("platforms")} AND ${roleMatches} AND ${tagMatches}) AS matched,
        CASE WHEN ${matches("platforms")} AND ${roleMatches} AND ${tagMatches} THEN c.effective_json->'kinds' END AS kinds,
        CASE WHEN ${matches("kinds")} AND ${roleMatches} AND ${tagMatches} THEN c.effective_json->'platforms' END AS platforms,
        CASE WHEN ${matches("kinds")} AND ${matches("platforms")} AND ${tagMatches} THEN a.artifact_role END AS artifact_role,
        CASE WHEN ${matches("kinds")} AND ${matches("platforms")} AND ${roleMatches} THEN a.domain_tags_json END AS domain_tags
      FROM shared_assets a
      JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
      LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS reuse_heat, max(u.created_at) AS last_used_at
        FROM shared_asset_usages u
        WHERE u.asset_id = a.id AND u.kind IN ('delivered', 'cited') AND u.result = 'ok'
      ) heat ON true
      WHERE ${owner} AND a.status=${input.status ?? "active"}
        ${searchCond}
        ${labelCond}
        ${originCond}
        ${lifecycleCond}
        ${canvasCond}
    ), grouped AS (
      SELECT matched,kinds,platforms,artifact_role,domain_tags,count(*)::int AS file_count
      FROM scoped GROUP BY GROUPING SETS ((matched),(kinds),(platforms),(artifact_role),(domain_tags))
    ), counts AS (
      SELECT coalesce(sum(file_count) FILTER (WHERE matched),0)::int AS total,
        ${arrayFacetCounts("kinds")} AS kinds,
        ${arrayFacetCounts("platforms")} AS platforms,
        ${scalarFacetCounts("artifact_role")} AS roles,
        ${arrayFacetCounts("domain_tags")} AS domain_tags
      FROM grouped
    ), ranked AS (
      SELECT id, version_id, row_number() OVER (ORDER BY ${orderBy}) AS ordinal
      FROM scoped WHERE matched
    ), page AS (
      SELECT encode(sha256(coalesce(string_agg(uuid_send(version_id), ''::bytea ORDER BY ordinal),
          ''::bytea)), 'hex') AS result_revision,
        array_agg(version_id ORDER BY ordinal) FILTER (WHERE ordinal BETWEEN ${offset + 1} AND ${offset + limit}) AS ids
      FROM ranked
    )
    SELECT CASE WHEN COALESCE(entry.pos, 1) = 1
      THEN to_jsonb(counts) || jsonb_build_object('result_revision',page.result_revision) END AS counts,
      a.*, v.id AS version_id, v.version, v.content_sha256, v.bytes, v.content_type,
      v.created_by_job_id, v.origin AS version_origin, v.created_at AS updated_at,
      c.revision AS classification_revision, c.source AS classification_source, c.effective_json
    FROM counts CROSS JOIN page
    LEFT JOIN LATERAL unnest(page.ids) WITH ORDINALITY AS entry(version_id, pos) ON true
    LEFT JOIN shared_asset_versions v ON v.id=entry.version_id
    LEFT JOIN shared_assets a ON a.id=v.asset_id
    LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
    ORDER BY entry.pos ASC NULLS FIRST`;
  const empty = effectiveSelection(unknownAsset(), null);
  const { result_revision, ...counts } = rows[0]!.counts;
  const pageRows = rows.filter(row => row.id);
  const usageMap = await loadSharedAssetUsageProjections(
    sql,
    pageRows.map((row) => ({
      id: String(row.id),
      scope_type: row.scope_type as SharedAssetScope,
      project_id: (row.project_id as string | null) ?? null,
      status: row.status as "active" | "archived" | "quarantined",
      lifecycle: row.lifecycle, source_canvas_id: row.source_canvas_id,
      archived_at: row.archived_at, review_hold: row.review_hold,
      restored_at: (row.restored_at as Date | string | null) ?? null,
    })),
  );
  return {
    result_revision,
    counts,
    items: pageRows.map(({ counts, classification_revision, classification_source, effective_json, ...row }) => {
      const projection = usageMap.get(String(row.id));
      const effective = (effective_json ?? { kinds: empty.kinds, platforms: empty.platforms }) as { kinds: string[]; platforms: string[] };
      return {
        ...row,
        lifecycle: (row.lifecycle as SharedAssetLifecycle) ?? "project_reusable",
        source_canvas_id: (row.source_canvas_id as string | null) ?? null,
        artifact_role: (row.artifact_role as SharedAssetArtifactRole) ?? "other",
        domain_tags: readStoredDomainTags(row.domain_tags_json),
        classification: {
          kinds: Array.isArray(effective.kinds) ? effective.kinds : [],
          platforms: Array.isArray(effective.platforms) ? effective.platforms : [],
          source: classification_source === "manual" ? "manual" : "auto",
          revision: Number(classification_revision ?? 0),
        },
        usage: projection?.usage ?? emptySharedAssetUsageSummary(),
        retention: projection?.retention ?? {
          enabled: false,
          retention_days: null,
          action: "archive" as const,
          eligible: false,
          expires_at: null,
          hold_reasons: ["retention_disabled"],
        },
        metadata_etag: sharedAssetMetadataEtag(Number(row.current_version), row.labels_json, {
          lifecycle: row.lifecycle,
          artifactRole: row.artifact_role,
          domainTags: row.domain_tags_json,
        }),
      };
    }),
    limit,
    offset,
  };
}

export interface UpdateSharedAssetInput {
  id: string;
  checkAccess?: (tx: import("postgres").ISql, scope: string, projectId: string | null) => Promise<void>;
  expectedVersion?: number;
  expectedMetadataEtag?: string;
  actor: string;
  content?: string | Buffer;
  classification?: ClassificationUpdate;
  contentType?: string;
  summary?: string | null;
  labels?: Record<string, string>;
  lifecycle?: SharedAssetLifecycle;
  artifactRole?: SharedAssetArtifactRole;
  domainTags?: string[];
  onBeforeCommit?: (tx: typeof sql, outcome: {
    before: { version: number; sha256: string; metadata_etag: string; classification_revision?: number };
    updated: Record<string, unknown>;
  }) => Promise<void>;
}

export function assetQuotaScope(row: Record<string, unknown>): QuotaScope {
  return { type: row.scope_type as SharedAssetScope, projectId: row.project_id as string | null, findingId: row.finding_id as string | null };
}

/** 人工在线编辑共享资产：内容变化时追加新版本（旧版本不可变），摘要或标签可独立更新并受独立 ETag 并发保护。 */
export async function updateSharedAsset(input: UpdateSharedAssetInput): Promise<Record<string, unknown>> {
  const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : input.content ?? null;
  const hasMetadataUpdate = Boolean(
    input.labels || input.summary !== undefined || input.lifecycle !== undefined
    || input.artifactRole !== undefined || input.domainTags !== undefined,
  );
  if ((input.classification && (bytes || hasMetadataUpdate || input.contentType)) ||
      (Buffer.isBuffer(input.content) && hasMetadataUpdate)) {
    throw new Error("asset_classification_mixed_update");
  }
  if (bytes && bytes.byteLength > config.sharedAssets.maxFileBytes) throw new Error("asset_file_too_large");
  const sha256 = bytes ? createHash("sha256").update(bytes).digest("hex") : null;
  const [scopeRow] = await sql`
    SELECT a.scope_type, a.project_id, a.finding_id, a.logical_key, a.current_version, v.content_type
    FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
    WHERE a.id=${input.id} AND a.status='active'`;
  if (!scopeRow) throw new Error("asset_not_found");

  const scope = assetQuotaScope(scopeRow);
  const prepare = bytes && sha256 && Number(scopeRow.current_version) === input.expectedVersion;
  const contentType = prepare ? validateAssetContentType(input.contentType ?? String(scopeRow.content_type), String(scopeRow.logical_key))
    : String(scopeRow.content_type);
  const file = prepare ? { sha: sha256, content: bytes, contentType, assetId: input.id } : null;
  return withPreparedBlob(scope, file, input.checkAccess, async upload => {
    const observed = upload && bytes ? ((await inspectAsset(bytes)) ?? unknownAsset()) : undefined;
    return sql.begin(async tx => {
      await lockQuota(tx, scope);

      const [existing] = await tx`
        SELECT a.*, v.id AS version_id, v.version, v.content_sha256, v.bytes, v.content_type, v.origin AS version_origin, v.created_at AS version_created_at
        FROM shared_assets a
        JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
        WHERE a.id=${input.id} AND a.status='active'
        FOR UPDATE OF a`;
      if (!existing) throw new Error("asset_not_found");
      await input.checkAccess?.(tx, String(existing.scope_type), existing.project_id as string | null);
      const currentVersion = Number(existing.current_version);
      const currentEtag = sharedAssetMetadataEtag(currentVersion, existing.labels_json, {
        lifecycle: existing.lifecycle,
        artifactRole: existing.artifact_role,
        domainTags: existing.domain_tags_json,
      });
      if (!input.classification && currentVersion !== input.expectedVersion) {
        throw new AssetConflict("asset_version_conflict", { current_version: currentVersion });
      }
      if (!input.classification && !Buffer.isBuffer(input.content) && currentEtag !== input.expectedMetadataEtag) {
        throw new AssetConflict("asset_metadata_conflict", { current_version: currentVersion });
      }

      const before = {
        version: currentVersion,
        sha256: String(existing.content_sha256),
        metadata_etag: currentEtag,
        lifecycle: String(existing.lifecycle),
        artifact_role: String(existing.artifact_role),
        domain_tags: readStoredDomainTags(existing.domain_tags_json),
      };
      const currentLabels = canonicalizeSharedAssetLabels(existing.labels_json);
      const nextLabels = input.labels ? { ...input.labels } : currentLabels;
      if (input.summary !== undefined) {
        const trimmed = input.summary?.trim() ?? "";
        if (trimmed) nextLabels.summary = trimmed;
        else delete nextLabels.summary;
      }
      if (input.lifecycle !== undefined && existing.scope_type !== "project") {
        throw new Error(existing.scope_type === "platform" ? "asset_platform_lifecycle_forbidden" : "asset_finding_lifecycle_forbidden");
      }
      const nextLifecycle = input.lifecycle !== undefined
        ? normalizeSharedAssetLifecycle({
            lifecycle: input.lifecycle,
            scope: existing.scope_type as SharedAssetScope,
            origin: "human",
            canvasId: (existing.source_canvas_id as string | null) ?? null,
          }).lifecycle
        : (existing.lifecycle as SharedAssetLifecycle);
      if (existing.lifecycle === "project_reusable" && nextLifecycle === "canvas_artifact") {
        throw new Error("asset_lifecycle_downgrade_forbidden");
      }
      const nextRole = input.artifactRole !== undefined
        ? normalizeSharedAssetRole(input.artifactRole)
        : (existing.artifact_role as SharedAssetArtifactRole);
      const nextTags = input.domainTags !== undefined
        ? normalizeSharedAssetDomainTags(input.domainTags)
        : readStoredDomainTags(existing.domain_tags_json);

      const contentChanged = Boolean(bytes && sha256 && sha256 !== String(existing.content_sha256));
      if (!contentChanged) {
        const current = await readClassification(tx, existing.version_id);
        const classification = input.classification
          ? await saveClassification(tx, existing.version_id, input.classification, current) : current;
        const [updated] = input.classification ? [existing] : await tx`
          UPDATE shared_assets
             SET labels_json=${tx.json(nextLabels)},
                 lifecycle=${nextLifecycle},
                 artifact_role=${nextRole},
                 domain_tags_json=${tx.json(nextTags)}
          WHERE id=${existing.id}
          RETURNING *`;
        if (
          !input.classification
          && existing.scope_type === "project"
          && existing.lifecycle === "canvas_artifact"
          && nextLifecycle === "project_reusable"
        ) {
          await notifyProjectGoalAutopilotInTx(tx as unknown as typeof sql, {
            projectId: (existing.project_id as string | null) ?? null,
            signal: "asset_published",
          });
        }
        const payload: Record<string, unknown> = {
          ...updated,
          domain_tags: readStoredDomainTags(updated.domain_tags_json),
          classification,
          current_version: Number(updated.current_version),
          version_id: existing.version_id,
          version_origin: existing.version_origin,
          version: Number(existing.version),
          content_sha256: existing.content_sha256,
          bytes: Number(existing.bytes),
          content_type: existing.content_type,
          updated_at: existing.version_created_at,
          metadata_etag: sharedAssetMetadataEtag(Number(updated.current_version), updated.labels_json, {
            lifecycle: updated.lifecycle,
            artifactRole: updated.artifact_role,
            domainTags: updated.domain_tags_json,
          }),
        };
        if (input.onBeforeCommit) await input.onBeforeCommit(tx as unknown as typeof sql, {
          before: { ...before, classification_revision: current.revision }, updated: payload,
        });
        return payload;
      }

      const [sameHistorical] = await tx`
        SELECT id, version FROM shared_asset_versions
        WHERE asset_id=${existing.id} AND content_sha256=${sha256!}`;
      if (sameHistorical) throw new AssetConflict("asset_content_version_exists", { duplicate_version: Number(sameHistorical.version) });

      if (!upload) throw new Error("asset_version_conflict");
      await registerPreparedBlob(tx, scope, upload, contentType);
      const nextVersion = currentVersion + 1;
      const [createdVersion] = await tx`
        INSERT INTO shared_asset_versions ${tx({
          asset_id: existing.id,
          version: nextVersion,
          content_sha256: sha256!,
          bytes: bytes!.byteLength,
          content_type: contentType,
          origin: "human",
          created_by: input.actor,
          created_by_job_id: null,
        })} RETURNING id, created_at`;
      const [updated] = await tx`
        UPDATE shared_assets
           SET current_version=${nextVersion},
               labels_json=${tx.json(nextLabels)},
               lifecycle=${nextLifecycle},
               artifact_role=${nextRole},
               domain_tags_json=${tx.json(nextTags)}
        WHERE id=${existing.id}
        RETURNING *`;
      if (existing.scope_type === "project" && nextLifecycle === "project_reusable") {
        await notifyProjectGoalAutopilotInTx(tx as unknown as typeof sql, {
          projectId: (existing.project_id as string | null) ?? null,
          signal: "asset_published",
        });
      }
      const classification = await saveClassification(tx, createdVersion.id, { observed: observed ?? unknownAsset() }, classificationDetail(undefined));
      const payload: Record<string, unknown> = {
        ...updated,
        domain_tags: readStoredDomainTags(updated.domain_tags_json),
        version_origin: "human",
        classification,
        current_version: nextVersion,
        version_id: createdVersion.id,
        version: nextVersion,
        content_sha256: sha256!,
        bytes: bytes!.byteLength,
        content_type: contentType,
        updated_at: createdVersion.created_at,
        metadata_etag: sharedAssetMetadataEtag(nextVersion, updated.labels_json, {
          lifecycle: updated.lifecycle,
          artifactRole: updated.artifact_role,
          domainTags: updated.domain_tags_json,
        }),
      };
      if (input.onBeforeCommit) await input.onBeforeCommit(tx as unknown as typeof sql, { before, updated: payload });
      return payload;
    });
  });
}

interface SharedAssetDeleteResult {
  deleted: true;
  mode: "deleted" | "archived";
  id: string;
  version_id: string;
  reason: string | null;
}

export interface DeleteSharedAssetOptions {
  expectedVersionId: string;
  checkAccess?: UpdateSharedAssetInput["checkAccess"];
  onBeforeCommit?: (tx: typeof sql, outcome: {
    before: { status: string; key: string; version: number; version_id: string };
    deleted: SharedAssetDeleteResult;
  }) => Promise<void>;
}

/**
 * 删除共享资产：未被历史 Job 或人工消息引用时物理删除主记录与版本行（CAS blob 交由 GC）；
 * 已有历史引用时转为归档，立即移出活跃列表、释放逻辑路径并保留审计追溯链。
 */
export async function deleteSharedAsset(id: string, options: DeleteSharedAssetOptions): Promise<SharedAssetDeleteResult> {
  return sql.begin(async (tx) => {
    const [scopeRow] = await tx`SELECT scope_type, project_id, finding_id FROM shared_assets WHERE id=${id}`;
    if (!scopeRow) throw new Error("asset_not_found");
    await lockQuota(tx, assetQuotaScope(scopeRow));

    const [existing] = await tx`SELECT id, review_hold, status, logical_key, current_version FROM shared_assets WHERE id=${id} FOR UPDATE`;
    if (!existing) throw new Error("asset_not_found");
    await options.checkAccess?.(tx, String(scopeRow.scope_type), scopeRow.project_id as string | null);
    if (existing.status === "quarantined") throw new Error("asset_quarantined");
    if (existing.review_hold) throw new Error("asset_review_hold_conflict");
    // 等锁期间正文可能已换版。以锁定行指向的版本核对确认，归档和物理删除共用此判断。
    const [version] = await tx`SELECT id FROM shared_asset_versions
      WHERE asset_id=${id} AND version=${existing.current_version} AND id=${options.expectedVersionId}`;
    if (!version) throw new Error("asset_version_conflict");
    const before = {
      version_id: String(version.id),
      status: String(existing.status),
      key: String(existing.logical_key),
      version: Number(existing.current_version),
    };
    const [ref] = await tx`
      SELECT 1 AS referenced
      FROM shared_asset_versions v
      WHERE v.asset_id=${id}
        AND (
          EXISTS (SELECT 1 FROM job_shared_asset_versions jv WHERE jv.version_id=v.id)
          OR EXISTS (SELECT 1 FROM human_message_attachments ha WHERE ha.version_id=v.id)
          OR EXISTS (SELECT 1 FROM report_asset_citations r WHERE r.version_id=v.id)
        )
      UNION ALL
      SELECT 1 FROM jobs j
      WHERE (${scopeRow.project_id}::uuid IS NULL OR j.project_id = ${scopeRow.project_id}::uuid)
        AND j.agent_snapshot_json->'shared_assets' @> jsonb_build_array(jsonb_build_object('asset_id', ${existing.id}::uuid))
      UNION ALL
      SELECT 1 FROM jobs j
      JOIN shared_asset_frozen_catalogs c
        ON c.project_id = j.project_id
       AND c.selection_revision = j.agent_snapshot_json->>'shared_assets_catalog_ref'
      WHERE (${scopeRow.project_id}::uuid IS NULL OR j.project_id = ${scopeRow.project_id}::uuid)
        AND c.items_json @> jsonb_build_array(jsonb_build_object('asset_id', ${existing.id}::uuid))
      LIMIT 1`;
    if (ref) {
      await tx`UPDATE shared_assets SET status='archived', archived_at=COALESCE(archived_at, now()) WHERE id=${id}`;
    } else {
      await tx`DELETE FROM shared_assets WHERE id=${id}`;
    }
    const outcome: SharedAssetDeleteResult = {
      deleted: true, mode: ref ? "archived" : "deleted", id, version_id: before.version_id,
      reason: ref ? "该数据已被历史任务、人工消息或报告引用，已移出活跃数据列表并保留历史追溯记录。" : null,
    };
    await options.onBeforeCommit?.(tx as unknown as typeof sql, { before, deleted: outcome });
    return outcome;
  });
}

export async function resolveSharedAssetSelection(
  db: typeof sql,
  projectId: string,
  findingIds: string[] = [],
  options?: ResolveSharedAssetSelectionOptions,
): Promise<ResolvedSharedAssetSelection> {
  return resolvePhaseBSharedAssetSelection(db, projectId, findingIds, options);
}

export interface RecordJobSharedAssetsOptions {
  readonly isolationMode?: SharedAssetIsolationMode | null;
  readonly maxScopeCandidates?: number;
}

export async function recordJobSharedAssets(
  db: typeof sql,
  jobId: string,
  assets: SharedAssetSelection[],
  options?: RecordJobSharedAssetsOptions,
): Promise<void> {
  if (assets.length === 0) return;
  let isolationMode: SharedAssetIsolationMode | null = options?.isolationMode ?? null;
  if (!isolationMode) {
    // 兼容 verify.ts 等直接传入 runtimeSnapshot.shared_assets 的调用点：从同一事务 jobs 行读取隔离模式。
    const [jobRow] = await db<Array<{
      type: string | null;
      isolation_mode: string | null;
    }>>`
      SELECT type,
             COALESCE(
               agent_snapshot_json->'shared_assets_policy'->>'isolation_mode',
               agent_snapshot_json->>'shared_assets_isolation_mode'
             ) AS isolation_mode
      FROM jobs
      WHERE id = ${jobId}::uuid`;
    const rawMode = jobRow?.isolation_mode;
    if (
      rawMode === "standard"
      || rawMode === "catalog_readonly"
      || rawMode === "independent_review"
      || rawMode === "report"
      || rawMode === "knowledge_isolated"
      || rawMode === "trial_arm_asset_free"
      || rawMode === "system_asset_free"
    ) {
      isolationMode = rawMode;
    } else if (jobRow?.type === "verify_finding" || jobRow?.type === "verify") {
      isolationMode = "independent_review";
    } else if (jobRow?.type === "hub_reason") {
      isolationMode = "catalog_readonly";
    } else if (jobRow?.type === "goal_dispatcher") {
      isolationMode = "system_asset_free";
    }
  }
  const selected = selectSharedAssetsForJobVersionBinding(assets, {
    ...options,
    isolationMode,
  });
  if (selected.length === 0) return;
  const rows = selected.map((asset) => ({
    job_id: jobId,
    version_id: asset.version_id,
    mount_path: asset.mount_path,
    content_sha256: asset.sha256,
  }));
  await db`INSERT INTO job_shared_asset_versions ${db(rows, "job_id", "version_id", "mount_path", "content_sha256")} ON CONFLICT DO NOTHING`;
}

/** 按冻结快照的隔离策略持久化 `job_shared_asset_versions` 绑定行，自动避免非消费角色盲挂全项目资产。 */
export async function recordSnapshotSharedAssets(
  db: typeof sql,
  jobId: string,
  snapshot: {
    readonly shared_assets?: SharedAssetSelection[];
    readonly shared_assets_catalog_ref?: string | null;
    readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
    readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
  } | null | undefined,
  options?: Omit<RecordJobSharedAssetsOptions, "isolationMode">,
): Promise<void> {
  if (!snapshot) return;
  let assets: SharedAssetSelection[] = Array.isArray(snapshot.shared_assets) ? snapshot.shared_assets : [];
  if (typeof snapshot.shared_assets_catalog_ref === "string" && snapshot.shared_assets_catalog_ref.trim()) {
    const [jobRow] = await db<Array<{ project_id: string | null }>>`SELECT project_id::text AS project_id FROM jobs WHERE id=${jobId}`;
    if (jobRow?.project_id) {
      assets = await hydrateSnapshotSharedAssets(db, jobRow.project_id, snapshot) as SharedAssetSelection[];
    }
  }
  if (assets.length === 0) return;
  const isolationMode = snapshot.shared_assets_policy?.isolation_mode ?? snapshot.shared_assets_isolation_mode ?? null;
  await recordJobSharedAssets(db, jobId, assets, { ...options, isolationMode });
}

export async function readSharedAssetBlob(blobUri: string): Promise<Buffer> {
  const key = assertSharedAssetBlobUri(blobUri);
  return getSharedAssetBlobStore().get(key);
}

/** Resolve a local filesystem path for Job volume injection (may download into cache for S3). */
export async function materializeSharedAssetBlob(blobUri: string): Promise<string> {
  const key = assertSharedAssetBlobUri(blobUri);
  return getSharedAssetBlobStore().materializeLocal(key);
}
