import { createHash } from "node:crypto";
import type { ISql, TransactionSql } from "postgres";
import { MAX_SHARED_ASSET_DOMAIN_TAGS, type SharedAssetArtifactRole, type SharedAssetLifecycle } from "@deepsonar/shared-types";
import { insertAuditLog } from "../../audit.js";
import { getSharedAssetBlobStore } from "../../blob-store/index.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { notifyProjectGoalAutopilotInTx } from "../project-goal-autopilot/store.js";
import {
  normalizeSharedAssetDomainTags,
  normalizeSharedAssetLifecycle,
  normalizeSharedAssetRole,
  readStoredDomainTags,
} from "./artifact-metadata.js";
import { SHARED_ASSETS_READONLY_ROOT } from "./catalog.js";
import { AssetConflict, classificationDetail, saveClassification } from "./classification.js";
import { inspectAsset, unknownAsset } from "./recognition.js";
import { lockQuota, registerPreparedBlob, withPreparedBlob, type QuotaScope } from "./upload-storage.js";

export type SharedAssetScope = "platform" | "project" | "finding";
/**
 * #1362：种子/资产归属错误是客户端问题，必须带稳定错误码并以 4xx 返回，
 * 不能以裸 Error 落到通用 500。
 */
export class SharedAssetScopeError extends Error {
  // 只带稳定 code；HTTP 状态由明确处理它的路由决定，避免共用领域层改变其它调用方的响应。
  constructor(readonly code: string) {
    super(code);
    this.name = "SharedAssetScopeError";
  }
}

export type SharedAssetOrigin = "human" | "agent" | "system";

/** Shared assets accept any file type/format. Only normalize the MIME token. */
const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9!#$&\-^_.+]{0,126}\/[a-z0-9][a-z0-9!#$&\-^_.+]{0,126}$/i;

export function normalizeAssetKey(input: string): string {
  const key = input.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!key || key.length > 240 || key.includes("\0") || key.includes(":")) throw new Error("invalid_asset_key");
  const segments = key.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) throw new Error("invalid_asset_key");
  return segments.join("/");
}

/**
 * Normalize content_type for storage. File extension is not constrained 鈥? * agents and humans may publish any PoC/binary/source format under path/size
 * policy. `key` is accepted for call-site compatibility and ignored for type.
 */
export function validateAssetContentType(contentType: string, _key?: string): string {
  if (/[\0\r\n]/.test(contentType)) {
    throw new Error("invalid_asset_content_type: content_type must not contain control characters");
  }
  const raw = contentType.split(";", 1)[0]!.trim();
  if (!raw) return "application/octet-stream";
  if (raw.length > 160) {
    throw new Error("invalid_asset_content_type: content_type must be a single MIME token 鈮?60 chars");
  }
  const normalized = raw.toLowerCase();
  if (!CONTENT_TYPE_RE.test(normalized)) {
    throw new Error(
      `invalid_asset_content_type: ${normalized.slice(0, 80)} is not a type/subtype token; use e.g. application/octet-stream or text/plain`,
    );
  }
  return normalized;
}

function ancestorKeys(key: string): string[] {
  const parts = key.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * #1144: 同一挂载命名空间内「同一路径既当文件又当目录」的冲突。
 * `a/b.json` 与 `a/b.json/c.csv` 并存时物化会先写出文件、再为子路径 mkdir → EEXIST，
 * 一条冲突就会让整轮 Job 在 provision 之前失败。
 */
export type SharedAssetPathConflict = { key: string; direction: "ancestor" | "descendant" };

/** 纯集合检查：`existingKeys` 是同作用域（platform / 单个 project / 单个 finding）的既有键。 */
export function findSharedAssetPathConflict(key: string, existingKeys: Iterable<string>): SharedAssetPathConflict | null {
  const existing = new Set(existingKeys);
  if (existing.has(key)) return null; // 同一键由 immutable/version 规则处理，不是前缀冲突。
  for (const ancestor of ancestorKeys(key)) {
    if (existing.has(ancestor)) return { key: ancestor, direction: "ancestor" };
  }
  for (const other of existing) {
    if (other.startsWith(`${key}/`)) return { key: other, direction: "descendant" };
  }
  return null;
}

export function sharedAssetPathConflictMessage(key: string, conflict: SharedAssetPathConflict): string {
  return conflict.direction === "ancestor"
    ? `shared_asset_path_conflict: 键 ${key} 与已发布键 ${conflict.key} 冲突：${conflict.key} 已是文件，键 ${key} 又把它当目录。请改名后重试。`
    : `shared_asset_path_conflict: 键 ${key} 与已发布键 ${conflict.key} 冲突：${conflict.key} 位于 ${key}/ 之下，同一路径不能既当文件又当目录。请改名，或把文件放进独立目录后重试。`;
}

export function mountPathFor(scope: SharedAssetScope, findingId: string | null, key: string): string {
  const prefix = scope === "finding" ? `finding/${findingId}` : scope;
  return `${SHARED_ASSETS_READONLY_ROOT}/${prefix}/${normalizeAssetKey(key)}`;
}

export type CreateSharedAssetInput = {
  scope: SharedAssetScope;
  projectId?: string | null;
  findingId?: string | null;
  key: string;
  contentType: string;
  bytes: Buffer;
  actor: string;
  checkAccess?: (tx: ISql) => Promise<void>;
  onBeforeCommit?: (tx: typeof sql, assetId: string, sha: string, meta: {
    lifecycle: SharedAssetLifecycle;
    source_canvas_id: string | null;
    artifact_role: SharedAssetArtifactRole;
    domain_tags: string[];
  }) => Promise<void>;
  labels?: Record<string, string>;
  lifecycle?: SharedAssetLifecycle;
  sourceCanvasId?: string | null;
  artifactRole?: SharedAssetArtifactRole;
  domainTags?: string[];
  contextDomainTags?: string[];
} & ({ origin: "agent"; jobId: string; attemptId: string; sandboxId: string }
  | { origin: "human" | "system"; jobId?: string | null; attemptId?: never; sandboxId?: never });

type RestoreInput = { id: string; checkAccess: (tx: ISql) => Promise<void> };

// 所有进入活跃目录的写入先锁作用域，再复核权限和归属，最后锁资产行。等锁之后用新语句读已提交的键。
async function guardActiveAssetPath(
  tx: TransactionSql, scope: QuotaScope, input: RestoreInput | Pick<CreateSharedAssetInput, "origin" | "key" | "checkAccess">,
) {
  await lockQuota(tx, scope);
  await input.checkAccess?.(tx);
  const owner = scope.type === "platform" ? tx`scope_type='platform'`
    : scope.type === "finding" ? tx`scope_type='finding' AND project_id=${scope.projectId!} AND finding_id=${scope.findingId!}`
      : tx`scope_type='project' AND project_id=${scope.projectId!}`;
  let key: string;
  if ("id" in input) {
    const [current] = await tx`SELECT status, logical_key FROM shared_assets WHERE id=${input.id} AND ${owner} FOR UPDATE`;
    if (!current) throw new Error("asset_not_found");
    if (current.status === "quarantined") throw new Error("asset_quarantined");
    if (current.status !== "archived") throw new Error("asset_not_archived_conflict");
    key = current.logical_key;
  } else {
    key = input.key;
  }

  const [existing] = await tx`SELECT * FROM shared_assets
    WHERE ${owner} AND status='active' AND logical_key=${key} FOR UPDATE`;
  if (existing) {
    if ("id" in input) throw new Error("asset_restore_key_conflict");
    if (input.origin !== "agent" || existing.origin !== "agent") {
      throw new AssetConflict("immutable_asset_key_exists", {
        asset_id: existing.id, current_version: Number(existing.current_version),
        metadata_etag: sharedAssetMetadataEtag(Number(existing.current_version), existing.labels_json, {
          lifecycle: existing.lifecycle,
          artifactRole: existing.artifact_role,
          domainTags: existing.domain_tags_json,
        }),
      });
    }
  }

  const candidates = await tx`SELECT logical_key FROM shared_assets
    WHERE ${owner} AND status='active'
      AND (logical_key = ANY(${ancestorKeys(key)}::text[]) OR starts_with(logical_key, ${`${key}/`}))
    LIMIT 1`;
  const conflict = findSharedAssetPathConflict(key, candidates.map(row => row.logical_key));
  if (conflict) {
    const message = "id" in input ? "asset_restore_key_conflict" : sharedAssetPathConflictMessage(key, conflict);
    throw new AssetConflict(message, { conflict_key: conflict.key, conflict_direction: conflict.direction });
  }
  return existing;
}

export async function restoreSharedAsset(tx: TransactionSql, scope: QuotaScope, input: RestoreInput) {
  await guardActiveAssetPath(tx, scope, input);
  const [restored] = await tx`UPDATE shared_assets SET status='active', archived_at=NULL, restored_at=now()
    WHERE id=${input.id} RETURNING *`;
  return restored;
}

export async function createSharedAsset(input: CreateSharedAssetInput): Promise<Record<string, unknown>> {
  const key = normalizeAssetKey(input.key);
  const contentType = validateAssetContentType(input.contentType, key);
  const { lifecycle, sourceCanvasId } = normalizeSharedAssetLifecycle({
    lifecycle: input.lifecycle,
    scope: input.scope,
    origin: input.origin,
    canvasId: input.sourceCanvasId,
  });
  const observed = (await inspectAsset(input.bytes)) ?? unknownAsset();
  const artifactRole = input.artifactRole !== undefined
    ? normalizeSharedAssetRole(input.artifactRole)
    : (observed.inferred_role ?? "other");
  const explicitDomainTags = input.domainTags !== undefined ? normalizeSharedAssetDomainTags(input.domainTags) : undefined;
  const contextDomainTags = input.contextDomainTags !== undefined ? normalizeSharedAssetDomainTags(input.contextDomainTags) : [];
  const inferredDomainTags = observed.inferred_domain_tags.length > 0
    ? normalizeSharedAssetDomainTags(observed.inferred_domain_tags)
    : [];
  const createDomainTags = Array.from(new Set([...(explicitDomainTags ?? []), ...contextDomainTags, ...inferredDomainTags]))
    .slice(0, MAX_SHARED_ASSET_DOMAIN_TAGS);
  if (input.bytes.byteLength > config.sharedAssets.maxFileBytes) throw new Error("asset_file_too_large");
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const scope: QuotaScope = { type: input.scope, projectId: input.projectId, findingId: input.findingId };
  if (input.scope !== "platform" && !input.projectId) throw new Error("asset_project_required");
  if (input.scope === "finding" && !input.findingId) throw new Error("asset_finding_required");
  let previousLifecycle: SharedAssetLifecycle | null = null;
  try {
    const result = await withPreparedBlob(scope, { sha: sha256, content: input.bytes, contentType }, input.checkAccess, upload => sql.begin(async tx => {
      if (!upload) throw new Error("asset_upload_expired");
      if (input.origin === "agent") {
        // Resolve without a lock, then acquire Canvas -> Job -> Attempt. Refuse
        // a changed Canvas rather than acquiring a second Canvas out of order.
        const [hint] = await tx`SELECT canvas_id FROM jobs WHERE id=${input.jobId}`;
        if (!hint) throw new Error("shared_asset_publish_job_not_running");
        if (hint.canvas_id !== null) {
          const [canvas] = await tx`SELECT id FROM canvases WHERE id=${hint.canvas_id} FOR UPDATE`;
          if (!canvas) throw new Error("shared_asset_publish_job_not_running");
        }
        const [job] = await tx`SELECT id,canvas_id FROM jobs
          WHERE id=${input.jobId} AND project_id=${input.projectId ?? null}
            AND status='running' AND lease_expires_at > clock_timestamp()
            AND sandbox_id=${input.sandboxId} AND sandbox_id IS NOT NULL
          FOR UPDATE`;
        if (!job || job.canvas_id !== hint.canvas_id) throw new Error("shared_asset_publish_job_not_running");
        const [attempt] = await tx`SELECT id,status,cancel_requested FROM job_attempts
          WHERE job_id=${input.jobId} ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE`;
        if (!attempt || attempt.id !== input.attemptId || attempt.status !== "active" || attempt.cancel_requested !== false)
          throw new Error("shared_asset_publish_attempt_changed");
        // All three row locks remain held until the asset version commits.
      }
      if (input.scope === "platform") {
        if (input.projectId || input.findingId || input.origin === "agent") throw new Error("asset_scope_forbidden");
      } else if (!input.projectId) throw new Error("asset_project_required");
      if (input.scope === "finding") {
        if (!input.findingId) throw new Error("asset_finding_required");
        const [finding] = await tx`SELECT id FROM findings WHERE id = ${input.findingId} AND project_id = ${input.projectId!}`;
        if (!finding) throw new SharedAssetScopeError("asset_finding_not_in_project");
      } else if (input.findingId) throw new Error("asset_scope_forbidden");

      if (sourceCanvasId) {
        const [canvasRow] = await tx`SELECT id FROM canvases WHERE id = ${sourceCanvasId} AND project_id = ${input.projectId!}`;
        if (!canvasRow) throw new SharedAssetScopeError("asset_source_canvas_not_in_project");
      }

      const existing = await guardActiveAssetPath(tx, scope, { origin: input.origin, key, checkAccess: input.checkAccess });

      if (existing) previousLifecycle = existing.lifecycle as SharedAssetLifecycle;
      if (existing && input.origin === "agent" && existing.lifecycle === "project_reusable" && lifecycle === "canvas_artifact") {
        throw new Error("asset_lifecycle_downgrade_forbidden");
      }
      if (existing && input.origin === "agent" && existing.lifecycle === "canvas_artifact" && ((existing.source_canvas_id as string | null) ?? null) !== sourceCanvasId) {
        throw new Error("asset_canvas_artifact_conflict");
      }
      const nextExistingLifecycle = existing
        ? (input.lifecycle !== undefined ? lifecycle : (existing.lifecycle as SharedAssetLifecycle))
        : lifecycle;
      const nextExistingSourceCanvasId = existing
        ? (existing.lifecycle === "project_reusable"
            ? ((existing.source_canvas_id as string | null) ?? null)
            : ((existing.source_canvas_id as string | null) ?? sourceCanvasId))
        : sourceCanvasId;
      const nextExistingRole = existing
        ? (input.artifactRole !== undefined ? artifactRole : (existing.artifact_role as SharedAssetArtifactRole))
        : artifactRole;
      const storedTags = existing ? readStoredDomainTags(existing.domain_tags_json) : [];
      const nextExistingTags = existing
        ? (explicitDomainTags !== undefined ? explicitDomainTags : storedTags)
        : createDomainTags;

      if (existing) {
        const [sameContentVersion] = await tx`
          SELECT *
            FROM shared_asset_versions
           WHERE asset_id=${existing.id}
             AND content_sha256=${sha256}
        `;
        if (sameContentVersion) {
          if (Number(sameContentVersion.version) !== Number(existing.current_version)) {
            throw new Error("asset_content_version_exists");
          }
          const finalLabels = input.labels ?? existing.labels_json ?? {};
          const metadataChanged = JSON.stringify(finalLabels) !== JSON.stringify(existing.labels_json ?? {})
            || nextExistingLifecycle !== existing.lifecycle
            || nextExistingRole !== existing.artifact_role
            || JSON.stringify(nextExistingTags) !== JSON.stringify(storedTags);
          const [metaUpdated] = metadataChanged
            ? await tx`
                UPDATE shared_assets
                   SET labels_json=${tx.json(finalLabels)},
                       lifecycle=${nextExistingLifecycle},
                       artifact_role=${nextExistingRole},
                       domain_tags_json=${tx.json(nextExistingTags)}
                 WHERE id=${existing.id}
                 RETURNING *`
            : [existing];
          if (
            input.scope === "project"
            && existing.lifecycle === "canvas_artifact"
            && nextExistingLifecycle === "project_reusable"
          ) {
            await notifyProjectGoalAutopilotInTx(asSqlExecutor(tx), {
              projectId: (existing.project_id as string | null) ?? input.projectId ?? null,
              signal: "asset_published",
            });
          }
          return {
            ...metaUpdated,
            domain_tags: readStoredDomainTags(metaUpdated.domain_tags_json),
            current_version: Number(metaUpdated.current_version),
            version_id: sameContentVersion.id,
            version: Number(sameContentVersion.version),
            content_sha256: sameContentVersion.content_sha256,
            bytes: Number(sameContentVersion.bytes),
            content_type: sameContentVersion.content_type,
            metadata_etag: sharedAssetMetadataEtag(Number(metaUpdated.current_version), metaUpdated.labels_json, {
              lifecycle: metaUpdated.lifecycle,
              artifactRole: metaUpdated.artifact_role,
              domainTags: metaUpdated.domain_tags_json,
            }),
          };
        }
      }

      await registerPreparedBlob(tx, scope, upload, contentType);
      if (input.origin === "agent" && !await getSharedAssetBlobStore().exists(upload.uri)) {
        throw new Error("asset_unavailable");
      }
      let asset = existing;
      if (!asset) {
        [asset] = await tx`INSERT INTO shared_assets ${tx({
          scope_type: input.scope, project_id: input.projectId ?? null, finding_id: input.findingId ?? null,
          logical_key: key, origin: input.origin, immutable: true, labels_json: input.labels ?? {},
          lifecycle, source_canvas_id: sourceCanvasId, artifact_role: artifactRole, domain_tags_json: createDomainTags,
          created_by: input.actor, created_by_job_id: input.jobId ?? null, current_version: 1,
        })} RETURNING *`;
      }
      const version = existing ? Number(existing.current_version) + 1 : 1;
      const [createdVersion] = await tx`INSERT INTO shared_asset_versions ${tx({
        asset_id: asset.id, version, content_sha256: sha256, bytes: input.bytes.byteLength,
        content_type: contentType, origin: input.origin, created_by: input.actor,
        created_by_job_id: input.jobId ?? null,
      })} RETURNING *`;
      if (input.scope === "project" && nextExistingLifecycle === "project_reusable") {
        await notifyProjectGoalAutopilotInTx(asSqlExecutor(tx), {
          projectId: (asset.project_id as string | null) ?? input.projectId ?? null,
          signal: "asset_published",
        });
      }
      const classification = await saveClassification(tx, createdVersion.id, { observed: observed ?? unknownAsset() }, classificationDetail(undefined));
      const finalLabels = existing ? (input.labels ?? existing.labels_json ?? {}) : (input.labels ?? {});
      if (existing) {
        await tx`
          UPDATE shared_assets
             SET current_version=${version},
                 labels_json=${tx.json(finalLabels)},
                 lifecycle=${nextExistingLifecycle},
                 source_canvas_id=${nextExistingSourceCanvasId},
                 artifact_role=${nextExistingRole},
                 domain_tags_json=${tx.json(nextExistingTags)}
           WHERE id=${asset.id}`;
      }
      await input.onBeforeCommit?.(asSqlExecutor(tx), String(asset.id), sha256, {
        lifecycle: nextExistingLifecycle,
        source_canvas_id: nextExistingSourceCanvasId,
        artifact_role: nextExistingRole,
        domain_tags: nextExistingTags,
      });
      return {
        ...asset,
        labels_json: finalLabels,
        lifecycle: nextExistingLifecycle,
        source_canvas_id: nextExistingSourceCanvasId,
        artifact_role: nextExistingRole,
        domain_tags_json: nextExistingTags,
        domain_tags: nextExistingTags,
        current_version: version,
        version_id: createdVersion.id,
        version,
        ...(input.origin === "human" ? { classification, version_origin: createdVersion.origin } : {}),
        content_sha256: sha256,
        bytes: input.bytes.byteLength,
        content_type: contentType,
        metadata_etag: sharedAssetMetadataEtag(version, finalLabels, {
          lifecycle: nextExistingLifecycle,
          artifactRole: nextExistingRole,
          domainTags: nextExistingTags,
        }),
      };
    }));
    const output = result as Record<string, unknown>;
    if (input.origin === "agent" && input.jobId) {
      const nextLifecycleValue = String(output.lifecycle);
      await insertAuditLog(sql, {
        actorType: "internal",
        actorId: `job:${input.jobId}`,
        action: "shared_asset.publish",
        projectId: input.projectId ?? null,
        resourceType: "shared_asset",
        resourceId: String(output.id),
        ...(previousLifecycle && previousLifecycle !== nextLifecycleValue ? { before: { lifecycle: previousLifecycle } } : {}),
        after: {
          scope: input.scope,
          key,
          sha256,
          bytes: input.bytes.byteLength,
          lifecycle: nextLifecycleValue,
          source_canvas_id: (output.source_canvas_id as string | null) ?? null,
          artifact_role: String(output.artifact_role),
          domain_tags: Array.isArray(output.domain_tags) ? output.domain_tags : [],
        },
        result: "ok",
        bestEffort: true,
        onError: (error) => console.error("[shared-assets] publish audit failed", error),
      });
    }
    return output;
  } catch (error) {
    if (input.origin === "agent" && input.jobId) {
      await insertAuditLog(sql, {
        actorType: "internal",
        actorId: `job:${input.jobId}`,
        action: "shared_asset.publish",
        projectId: input.projectId ?? null,
        resourceType: "shared_asset",
        after: { scope: input.scope, key },
        result: "denied",
        errorCode: error instanceof Error ? error.message.slice(0, 120) : "shared_asset_error",
        bestEffort: true,
        onError: () => {},
      });
    }
    throw error;
  }
}

export function canonicalizeSharedAssetLabels(raw: unknown): Record<string, string> {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const normalized: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (typeof value === "string") normalized[key] = value;
  }
  return normalized;
}

export interface SharedAssetMetadataEtagExtras {
  lifecycle?: unknown;
  artifactRole?: unknown;
  domainTags?: unknown;
}

/**
 * 计算共享资产元数据条件更新 ETag（覆盖内容版本、规范化标签/摘要、生命周期、工件角色与开放领域标签）。
 * 仅编辑元数据时不推进不可变内容版本号，但仍以独立 ETag 防止并发静默覆盖。
 */
export function sharedAssetMetadataEtag(
  currentVersion: number,
  labels: unknown,
  metadata?: SharedAssetMetadataEtagExtras,
): string {
  const normalizedTags = [...new Set(readStoredDomainTags(metadata?.domainTags))].sort();
  return createHash("sha256")
    .update(JSON.stringify({
      version: Number(currentVersion),
      labels: canonicalizeSharedAssetLabels(labels),
      lifecycle: typeof metadata?.lifecycle === "string" && metadata.lifecycle ? metadata.lifecycle : "project_reusable",
      artifact_role: typeof metadata?.artifactRole === "string" && metadata.artifactRole ? metadata.artifactRole : "other",
      domain_tags: normalizedTags,
    }), "utf8")
    .digest("hex");
}
