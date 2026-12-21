import { createHash } from "node:crypto";
import {
  assertSharedAssetBlobUri,
  getSharedAssetBlobStore,
} from "../../blob-store/index.js";
import { lockQuota, registerPreparedBlob, withPreparedBlob, type QuotaScope } from "./upload-storage.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { emitSharedAssetVersionPublishedInTx } from "../delivery-automation/events.js";
import { SHARED_ASSETS_READONLY_ROOT } from "./catalog.js";
import type { AssetFacet, AssetSelections } from "@deepsonar/shared-types";
import { AssetConflict, classificationDetail, effectiveSelection, readClassification, saveClassification, type ClassificationUpdate } from "./classification.js";
import { ASSET_RULE_REVISION, inspectAsset, unknownAsset } from "./recognition.js";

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

export type SharedAssetIsolationMode =
  | "standard"
  | "catalog_readonly"
  | "independent_review"
  | "report"
  | "knowledge_isolated"
  | "trial_arm_asset_free"
  | "system_asset_free";

export type SharedAssetSelectionReason =
  | "explicit_user_input"
  | "contract_required"
  | "finding_association"
  | "report_bound_source"
  | "scope_candidate";

export interface FrozenSharedAssetClassification {
  domains?: readonly string[];
  kinds?: readonly string[];
  platforms?: readonly string[];
  suggestions?: {
    domains?: readonly string[];
    kinds?: readonly string[];
    platforms?: readonly string[];
  };
  revision?: number;
}

export interface FrozenSharedAssetsPolicy {
  policy_version?: string;
  isolation_mode: SharedAssetIsolationMode;
  can_list_catalog: boolean;
  can_request_assets: boolean;
  allow_initial_delivery: boolean;
  expose_prompt_hint: boolean;
  initial_delivery_version_ids?: readonly string[];
  explicitly_associated_version_ids?: readonly string[];
}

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
  classification?: FrozenSharedAssetClassification;
  classification_revision?: number;
  initial_delivery?: boolean;
  delivery_mode?: "delivered" | "candidate";
  selection_reason?: SharedAssetSelectionReason;
  selection_basis?: readonly unknown[];
  /** 仅历史或过渡快照可能残留；阶段 C 从 shared_asset_blobs 实时解析，不依赖且不向来宾暴露。 */
  blob_uri?: string;
  mount_path: string;
}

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
  const segments = key.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    const ancestor = segments.slice(0, index).join("/");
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
  checkAccess?: (tx: import("postgres").ISql) => Promise<void>;
  onBeforeCommit?: (tx: typeof sql, assetId: string, sha: string) => Promise<void>;
  labels?: Record<string, string>;
} & ({ origin: "agent"; jobId: string; attemptId: string; sandboxId: string }
  | { origin: "human" | "system"; jobId?: string | null; attemptId?: never; sandboxId?: never });

export async function createSharedAsset(input: CreateSharedAssetInput): Promise<Record<string, unknown>> {
  const key = normalizeAssetKey(input.key);
  const contentType = validateAssetContentType(input.contentType, key);
  if (input.bytes.byteLength > config.sharedAssets.maxFileBytes) throw new Error("asset_file_too_large");
  const observed = await inspectAsset(input.bytes);
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const scope: QuotaScope = { type: input.scope, projectId: input.projectId, findingId: input.findingId };
  if (input.scope !== "platform" && !input.projectId) throw new Error("asset_project_required");
  if (input.scope === "finding" && !input.findingId) throw new Error("asset_finding_required");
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

      await lockQuota(tx, scope);
      await input.checkAccess?.(tx);

      const [existing] = input.scope === "platform"
        ? await tx`SELECT * FROM shared_assets WHERE scope_type='platform' AND logical_key=${key} AND status='active' FOR UPDATE`
        : input.scope === "finding"
          ? await tx`SELECT * FROM shared_assets WHERE scope_type='finding' AND finding_id=${input.findingId!} AND logical_key=${key} AND status='active' FOR UPDATE`
          : await tx`SELECT * FROM shared_assets WHERE scope_type='project' AND project_id=${input.projectId!} AND logical_key=${key} AND status='active' FOR UPDATE`;
      if (existing && (input.origin !== "agent" || existing.origin !== "agent")) {
        throw new AssetConflict("immutable_asset_key_exists", {
          asset_id: existing.id, current_version: Number(existing.current_version),
          metadata_etag: sharedAssetMetadataEtag(Number(existing.current_version), existing.labels_json),
        });
      }

      // #1144: 发布期就该拦住「文件又当目录」，而不是等物化 EEXIST 毁掉整轮 Job。
      // 命名空间与 resolveSharedAssetSelection 的挂载命名空间一致（platform / project / 单个 finding），
      // 因此不同 Finding 下的同名前缀不会被误判。
      const prefixCandidates = input.scope === "platform"
        ? await tx`SELECT logical_key FROM shared_assets WHERE status='active' AND scope_type='platform' AND logical_key<>${key} AND (left(logical_key, ${key.length + 1})=${`${key}/`} OR left(${key}, char_length(logical_key)+1)=logical_key||'/')`
        : input.scope === "finding"
          ? await tx`SELECT logical_key FROM shared_assets WHERE status='active' AND scope_type='finding' AND finding_id=${input.findingId!} AND logical_key<>${key} AND (left(logical_key, ${key.length + 1})=${`${key}/`} OR left(${key}, char_length(logical_key)+1)=logical_key||'/')`
          : await tx`SELECT logical_key FROM shared_assets WHERE status='active' AND scope_type='project' AND project_id=${input.projectId!} AND logical_key<>${key} AND (left(logical_key, ${key.length + 1})=${`${key}/`} OR left(${key}, char_length(logical_key)+1)=logical_key||'/')`;
      const pathConflict = findSharedAssetPathConflict(key, prefixCandidates.map((row) => String(row.logical_key)));
      if (pathConflict) throw new Error(sharedAssetPathConflictMessage(key, pathConflict));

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
          return {
            ...existing,
            current_version: Number(existing.current_version),
            version_id: sameContentVersion.id,
            version: Number(sameContentVersion.version),
            content_sha256: sameContentVersion.content_sha256,
            bytes: Number(sameContentVersion.bytes),
            content_type: sameContentVersion.content_type,
            metadata_etag: sharedAssetMetadataEtag(Number(existing.current_version), existing.labels_json),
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
          created_by: input.actor, created_by_job_id: input.jobId ?? null, current_version: 1,
        })} RETURNING *`;
      }
      const version = existing ? Number(existing.current_version) + 1 : 1;
      const [createdVersion] = await tx`INSERT INTO shared_asset_versions ${tx({
        asset_id: asset.id, version, content_sha256: sha256, bytes: input.bytes.byteLength,
        content_type: contentType, origin: input.origin, created_by: input.actor,
        created_by_job_id: input.jobId ?? null,
      })} RETURNING *`;
      await emitSharedAssetVersionPublishedInTx(tx as unknown as typeof sql, {
        projectId: (asset.project_id as string | null) ?? input.projectId ?? null,
        assetId: String(asset.id), logicalKey: key, version,
        origin: input.origin, actor: input.actor, jobId: input.jobId ?? null,
      });
      const classification = await saveClassification(tx, createdVersion.id, { observed }, classificationDetail(undefined));
      const finalLabels = existing ? (input.labels ?? existing.labels_json ?? {}) : (input.labels ?? {});
      if (existing) await tx`UPDATE shared_assets SET current_version=${version}, labels_json=${tx.json(finalLabels)} WHERE id=${asset.id}`;
      await input.onBeforeCommit?.(tx as unknown as typeof sql, String(asset.id), sha256);
      return {
        ...asset,
        labels_json: finalLabels,
        current_version: version,
        version_id: createdVersion.id,
        version,
        ...(input.origin === "human" ? { classification, version_origin: createdVersion.origin } : {}),
        content_sha256: sha256,
        bytes: input.bytes.byteLength,
        content_type: contentType,
        metadata_etag: sharedAssetMetadataEtag(version, finalLabels),
      };
    }));
    const output = result as Record<string, unknown>;
    if (input.origin === "agent" && input.jobId) {
      await sql`INSERT INTO audit_logs (actor_type,actor_id,action,project_id,resource_type,resource_id,after_json,result) VALUES ('internal',${`job:${input.jobId}`},'shared_asset.publish',${input.projectId ?? null},'shared_asset',${String(output.id)},${sql.json({ scope: input.scope, key, sha256, bytes: input.bytes.byteLength } as never)},'ok')`.catch((error) => console.error("[shared-assets] publish audit failed", error));
    }
    return output;
  } catch (error) {
    if (input.origin === "agent" && input.jobId) {
      await sql`INSERT INTO audit_logs (actor_type,actor_id,action,project_id,resource_type,after_json,result,error_code) VALUES ('internal',${`job:${input.jobId}`},'shared_asset.publish',${input.projectId ?? null},'shared_asset',${sql.json({ scope: input.scope, key } as never)},'denied',${error instanceof Error ? error.message.slice(0, 120) : "shared_asset_error"})`.catch(() => undefined);
    }
    throw error;
  }
}

function canonicalizeSharedAssetLabels(raw: unknown): Record<string, string> {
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

/**
 * 计算共享资产元数据条件更新 ETag（覆盖内容版本与规范化标签/摘要）。
 * 仅编辑摘要或标签时不推进不可变内容版本号，但仍以独立 ETag 防止并发静默覆盖。
 */
export function sharedAssetMetadataEtag(currentVersion: number, labels: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: Number(currentVersion), labels: canonicalizeSharedAssetLabels(labels) }), "utf8")
    .digest("hex");
}

export type AssetListQuery = Partial<AssetSelections> & {
  query?: string; limit?: number; offset?: number; unclassified?: AssetFacet; match?: "suggested";
};

export async function listSharedAssets(input: AssetListQuery & {
  scope: SharedAssetScope; projectId?: string; findingId?: string;
}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  const query = input.query?.trim();
  const pattern = query ? `%${query.replace(/[\\%_]/g, "\\$&")}%` : null;
  const owner = input.scope === "platform" ? sql`a.scope_type='platform'`
    : input.scope === "finding"
      ? sql`a.scope_type='finding' AND a.project_id=${input.projectId!} AND a.finding_id=${input.findingId!}`
      : sql`a.scope_type='project' AND a.project_id=${input.projectId!}`;
  const matches = (key: AssetFacet, suggestions = false) => {
    const values = input[key];
    if (!values?.length) return sql`true`;
    const exact = sql`(c.effective_json -> ${key}::text) ?| ${sql.array(values)}::text[]`;
    return suggestions
      ? sql`(${exact} OR (c.effective_json -> 'suggestions' -> ${key}::text) ?| ${sql.array(values)}::text[])`
      : exact;
  };
  // 分项只保留其他维度的精确条件，避免已选领域把其余可选领域显示成零。
  const facetCounts = (key: AssetFacet) => sql`COALESCE((SELECT jsonb_object_agg(item,n) FROM (
    SELECT item,sum(file_count) AS n FROM grouped
    CROSS JOIN LATERAL jsonb_array_elements_text(${sql(key)}) AS part(item)
    GROUP BY item
  ) AS parts),'{}'::jsonb)`;
  const unknown = input.unclassified
    ? sql`AND COALESCE(jsonb_array_length(c.effective_json -> ${input.unclassified}::text),0)=0` : sql``;
  // 一次查询固定授权范围、计数和本页。每份文件只落入一个组，分页为空也返回计数。
  const rows = await sql`
    WITH scoped AS (
      SELECT a.id,v.id AS version_id,v.created_at,
        CASE WHEN ${matches("domains")} AND ${matches("kinds")} AND ${matches("platforms")} THEN 'exact'
          WHEN ${matches("domains", true)} AND ${matches("kinds", true)} AND ${matches("platforms", true)} THEN 'suggested'
        END AS bucket,
        CASE WHEN ${matches("kinds")} AND ${matches("platforms")} THEN c.effective_json->'domains' END AS domains,
        CASE WHEN ${matches("domains")} AND ${matches("platforms")} THEN c.effective_json->'kinds' END AS kinds,
        CASE WHEN ${matches("domains")} AND ${matches("kinds")} THEN c.effective_json->'platforms' END AS platforms
      FROM shared_assets a
      JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
      LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
      WHERE ${owner} AND a.status='active'
        AND (${pattern}::text IS NULL OR a.logical_key ILIKE ${pattern} OR a.labels_json::text ILIKE ${pattern})
        ${unknown}
    ), grouped AS (
      -- 总数与三个维度分别分组。每个维度的相同数组只展开一次，按文件数累加。
      -- 未参与当前分组的列为 NULL，不会计入其他维度或总数。
      SELECT bucket,domains,kinds,platforms,count(*)::int AS file_count
      FROM scoped GROUP BY GROUPING SETS ((bucket),(domains),(kinds),(platforms))
    ), counts AS (
      SELECT coalesce(sum(file_count) FILTER (WHERE bucket='exact'),0)::int AS exact,
        coalesce(sum(file_count) FILTER (WHERE bucket='suggested'),0)::int AS suggested,
        ${facetCounts("domains")} AS domains, ${facetCounts("kinds")} AS kinds, ${facetCounts("platforms")} AS platforms
      FROM grouped
    ), ranked AS (
      SELECT id, version_id, created_at, row_number() OVER (ORDER BY created_at DESC,id DESC) AS ordinal
      FROM scoped WHERE bucket=${input.match ?? "exact"}
    ), page AS (
      -- 修订覆盖整组有序版本。用同一顺序选出本页，避免深页再排序一次。
      SELECT encode(sha256(coalesce(string_agg(uuid_send(version_id), ''::bytea ORDER BY created_at DESC,id DESC),
          ''::bytea)), 'hex') AS result_revision,
        array_agg(version_id) FILTER (WHERE ordinal BETWEEN ${offset + 1} AND ${offset + limit}) AS ids
      FROM ranked
    )
    -- 计数与修订只在首行返回。空页由左连接保留这一行。
    SELECT CASE WHEN row_number() OVER (ORDER BY v.created_at DESC,a.id DESC)=1
      THEN to_jsonb(counts) || jsonb_build_object('result_revision',page.result_revision) END AS counts,
      a.*, v.id AS version_id, v.version, v.content_sha256, v.bytes, v.content_type,
      v.created_by_job_id, v.origin AS version_origin, v.created_at AS updated_at, c.revision AS classification_revision,
      c.effective_json, coalesce(c.rule_revision,0)<${ASSET_RULE_REVISION} AS pending,
      coalesce(c.corrections_json <> '{}'::jsonb,false) AS corrected
    FROM counts CROSS JOIN page
    LEFT JOIN LATERAL unnest(page.ids) AS entry(version_id) ON true
    LEFT JOIN shared_asset_versions v ON v.id=entry.version_id
    LEFT JOIN shared_assets a ON a.id=v.asset_id
    LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
    ORDER BY v.created_at DESC,a.id DESC`;
  // 修订只标识当前结果组内的有序版本，不含其他筛选的文件，也不参与写入校验。
  const { result_revision, ...counts } = rows[0]!.counts;
  return {
    result_revision,
    counts,
    items: rows.filter(row => row.id).map(({ counts, classification_revision, effective_json, pending, corrected, ...row }) => ({
      ...row,
      classification: { ...(effective_json ?? effectiveSelection(unknownAsset(), {})),
        revision: Number(classification_revision ?? 0), pending, corrected },
      metadata_etag: sharedAssetMetadataEtag(Number(row.current_version), row.labels_json),
    })),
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
  onBeforeCommit?: (tx: typeof sql, outcome: {
    before: { version: number; sha256: string; metadata_etag: string; classification_revision?: number };
    updated: Record<string, unknown>;
  }) => Promise<void>;
}

function assetQuotaScope(row: Record<string, unknown>): QuotaScope {
  return { type: row.scope_type as SharedAssetScope, projectId: row.project_id as string | null, findingId: row.finding_id as string | null };
}

/** 人工在线编辑共享资产：内容变化时追加新版本（旧版本不可变），摘要或标签可独立更新并受独立 ETag 并发保护。 */
export async function updateSharedAsset(input: UpdateSharedAssetInput): Promise<Record<string, unknown>> {
  const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : input.content ?? null;
  if ((input.classification && (bytes || input.labels || input.summary !== undefined || input.contentType)) ||
      (Buffer.isBuffer(input.content) && (input.labels || input.summary !== undefined))) {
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
    const observed = upload && bytes ? await inspectAsset(bytes) : null;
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
      const currentEtag = sharedAssetMetadataEtag(currentVersion, existing.labels_json);
      if (!input.classification && currentVersion !== input.expectedVersion) {
        throw new AssetConflict("asset_version_conflict", { current_version: currentVersion });
      }
      if (!input.classification && !Buffer.isBuffer(input.content) && currentEtag !== input.expectedMetadataEtag) {
        throw new AssetConflict("asset_metadata_conflict", { current_version: currentVersion });
      }

      const before = { version: currentVersion, sha256: String(existing.content_sha256), metadata_etag: currentEtag };
      const currentLabels = canonicalizeSharedAssetLabels(existing.labels_json);
      const nextLabels = input.labels ? { ...input.labels } : currentLabels;
      if (input.summary !== undefined) {
        const trimmed = input.summary?.trim() ?? "";
        if (trimmed) nextLabels.summary = trimmed;
        else delete nextLabels.summary;
      }

      const contentChanged = Boolean(bytes && sha256 && sha256 !== String(existing.content_sha256));
      if (!contentChanged) {
        const current = await readClassification(tx, existing.version_id);
        const classification = input.classification
          ? await saveClassification(tx, existing.version_id, input.classification, current) : current;
        const [updated] = input.classification ? [existing] : await tx`
          UPDATE shared_assets SET labels_json=${tx.json(nextLabels)}
          WHERE id=${existing.id}
          RETURNING *`;
        const payload: Record<string, unknown> = {
          ...updated,
          classification,
          current_version: Number(updated.current_version),
          version_id: existing.version_id,
          version_origin: existing.version_origin,
          version: Number(existing.version),
          content_sha256: existing.content_sha256,
          bytes: Number(existing.bytes),
          content_type: existing.content_type,
          updated_at: existing.version_created_at,
          metadata_etag: sharedAssetMetadataEtag(Number(updated.current_version), updated.labels_json),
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

      if (!observed || !upload) throw new Error("asset_version_conflict");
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
        UPDATE shared_assets SET current_version=${nextVersion}, labels_json=${tx.json(nextLabels)}
        WHERE id=${existing.id}
        RETURNING *`;
      await emitSharedAssetVersionPublishedInTx(tx as unknown as typeof sql, {
        projectId: (existing.project_id as string | null) ?? null,
        assetId: String(existing.id),
        logicalKey: String(existing.logical_key),
        version: nextVersion,
        origin: "human",
        actor: input.actor,
      });
      const payload: Record<string, unknown> = {
        ...updated,
        version_origin: "human",
        classification: await saveClassification(tx, createdVersion.id, { observed }, classificationDetail(undefined)),
        current_version: nextVersion,
        version_id: createdVersion.id,
        version: nextVersion,
        content_sha256: sha256!,
        bytes: bytes!.byteLength,
        content_type: contentType,
        updated_at: createdVersion.created_at,
        metadata_etag: sharedAssetMetadataEtag(nextVersion, updated.labels_json),
      };
      if (input.onBeforeCommit) await input.onBeforeCommit(tx as unknown as typeof sql, { before, updated: payload });
      return payload;
    });
  });
}

export interface DeleteSharedAssetOptions {
  onBeforeCommit?: (tx: typeof sql, outcome: {
    before: { status: string; key: string; version: number };
    deleted: { deleted: true; mode: "deleted" | "archived"; id: string; reason: string | null };
  }) => Promise<void>;
}

/**
 * 删除共享资产：未被历史 Job 或人工消息引用时物理删除主记录与版本行（CAS blob 交由 GC）；
 * 已有历史引用时转为归档，立即移出活跃列表、释放逻辑路径并保留审计追溯链。
 */
export async function deleteSharedAsset(
  id: string,
  options?: DeleteSharedAssetOptions,
): Promise<{ deleted: true; mode: "deleted" | "archived"; id: string; reason: string | null }> {
  return sql.begin(async (tx) => {
    const [scopeRow] = await tx`SELECT scope_type, project_id, finding_id FROM shared_assets WHERE id=${id}`;
    if (!scopeRow) throw new Error("asset_not_found");
    await lockQuota(tx, assetQuotaScope(scopeRow));

    const [existing] = await tx`SELECT id, status, logical_key, current_version FROM shared_assets WHERE id=${id} FOR UPDATE`;
    if (!existing) throw new Error("asset_not_found");
    if (existing.status === "quarantined") throw new Error("asset_quarantined");
    const before = {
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
      LIMIT 1`;
    if (ref) {
      await tx`UPDATE shared_assets SET status='archived', archived_at=COALESCE(archived_at, now()) WHERE id=${id}`;
      const outcome = {
        deleted: true as const,
        mode: "archived" as const,
        id,
        reason: "该数据已被历史任务、人工消息或报告引用，已移出活跃数据列表并保留历史追溯记录。",
      };
      if (options?.onBeforeCommit) await options.onBeforeCommit(tx as unknown as typeof sql, { before, deleted: outcome });
      return outcome;
    }
    await tx`DELETE FROM shared_assets WHERE id=${id}`;
    const outcome = { deleted: true as const, mode: "deleted" as const, id, reason: null };
    if (options?.onBeforeCommit) await options.onBeforeCommit(tx as unknown as typeof sql, { before, deleted: outcome });
    return outcome;
  });
}

export async function resolveSharedAssetSelection(db: typeof sql, projectId: string, findingIds: string[] = []): Promise<{ revision: string; assets: SharedAssetSelection[] }> {
  const ids = [...new Set(findingIds)].sort();
  if (ids.length) {
    const valid = await db`SELECT id FROM findings WHERE project_id=${projectId} AND id=ANY(${ids}::uuid[])`;
    if (valid.length !== ids.length) throw new SharedAssetScopeError("asset_finding_not_in_project");
  }
  const rows = await db`
    SELECT a.id AS asset_id,v.id AS version_id,v.version,a.scope_type AS scope,a.project_id,a.finding_id,
           a.logical_key AS key,v.content_sha256 AS sha256,v.bytes,v.content_type,v.origin,a.labels_json AS labels,
           v.created_at AS updated_at,b.blob_uri
    FROM shared_assets a
    JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
    JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256
    LEFT JOIN shared_asset_project_policies p ON p.project_id=${projectId}
    WHERE a.status='active' AND (
      (a.scope_type='project' AND a.project_id=${projectId})
      OR (a.scope_type='platform' AND COALESCE(p.platform_enabled,false))
      OR (a.scope_type='finding' AND a.project_id=${projectId} AND a.finding_id=ANY(${ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
    ) ORDER BY a.scope_type,a.finding_id NULLS FIRST,a.logical_key,v.version`;
  const assets = rows.map((row) => {
    const labels = (row.labels && typeof row.labels === "object" && !Array.isArray(row.labels))
      ? row.labels as Record<string, string>
      : {};
    const summary = typeof labels.summary === "string" && labels.summary.trim() ? labels.summary.trim() : null;
    const updatedAt = row.updated_at instanceof Date
      ? row.updated_at.toISOString()
      : typeof row.updated_at === "string" ? row.updated_at : undefined;
    return {
      ...row,
      version: Number(row.version), bytes: Number(row.bytes),
      labels,
      ...(summary ? { summary } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
      mount_path: mountPathFor(row.scope as SharedAssetScope, row.finding_id as string | null, row.key as string),
    };
  }) as unknown as SharedAssetSelection[];
  const revision = createHash("sha256").update(JSON.stringify(assets.map(({ version_id, sha256, mount_path }) => ({ version_id, sha256, mount_path })))).digest("hex");
  return { revision, assets };
}

export async function recordJobSharedAssets(db: typeof sql, jobId: string, assets: SharedAssetSelection[]): Promise<void> {
  for (const asset of assets) {
    await db`INSERT INTO job_shared_asset_versions (job_id,version_id,mount_path,content_sha256) VALUES (${jobId},${asset.version_id},${asset.mount_path},${asset.sha256}) ON CONFLICT DO NOTHING`;
  }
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
