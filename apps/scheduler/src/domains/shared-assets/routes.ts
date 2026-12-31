import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assetKinds, assetPlatforms,
  sharedAssetArtifactRoles, sharedAssetDirectorySorts, sharedAssetLifecycles, sharedAssetListStatuses,
  type AssetClassificationDetail,
  type SharedAssetArtifactRole,
  type SharedAssetLifecycle,
} from "@deepsonar/shared-types";
import { normalizeSharedAssetDomainTags, normalizeSharedAssetRole, readStoredDomainTags } from "./artifact-metadata.js";
import { lockAssetWriteAccess } from "./write-access.js";
import { AssetConflict, classificationDetail } from "./classification.js";
import { audit, recordDurableAudit } from "../../audit.js";
import { actorHasScope } from "../../auth.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { notifyProjectGoalAutopilotInTx } from "../project-goal-autopilot/store.js";
import { validationHttpError } from "../../http-validation-error.js";
import { projectScopeAllows } from "../../project-scope.js";
import {
  createSharedAsset,
  deleteSharedAsset,
  findSharedAssetPathConflict,
  listSharedAssets,
  sharedAssetMetadataEtag,
  updateSharedAsset,
  type SharedAssetScope,
} from "./application.js";
import { CorrectAssetBody, UpdateAssetBody } from "./management-contract.js";
import { buildSharedAssetPreview } from "./preview.js";
import {
  DEFAULT_ARCHIVED_PURGE_DAYS,
  DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS,
  DEFAULT_SHARED_ASSET_RETENTION_DAYS,
  emptySharedAssetUsageSummary,
  loadSharedAssetUsageProjections,
  readSharedAssetProjectPolicy,
  recordSharedAssetUsageBestEffort,
  sweepProjectSharedAssetRetention,
} from "./usage-retention.js";
import { withVerifiedAssetRead } from "./verified-read.js";

const Id = z.string().uuid();
const repeated = <T extends string>(values: readonly T[]) => z.preprocess(
  (value) => typeof value === "string" ? [value] : value, z.array(z.enum(values)).min(1).max(values.length),
).optional();

const LABEL_PAIR_RE = /^([^=\x00-\x1f]{1,60})=([^\x00-\x1f]{1,200})$/;
const repeatedLabelPairs = z.preprocess(
  (value) => typeof value === "string" ? [value] : value,
  z.array(z.string().regex(LABEL_PAIR_RE, "业务标签筛选须为 key=value 格式")).min(1).max(10),
).optional();

function parseLabelQuery(pairs: string[] | undefined): Record<string, string> | undefined {
  if (!pairs?.length) return undefined;
  const labels: Record<string, string> = {};
  for (const pair of pairs) {
    const split = pair.indexOf("=");
    const key = pair.slice(0, split);
    const value = pair.slice(split + 1);
    if (Object.hasOwn(labels, key)) throw new Error("invalid_asset_label_filter");
    labels[key] = value;
  }
  return labels;
}

const ListQuery = z.object({
  kinds: repeated(assetKinds),
  platforms: repeated(assetPlatforms),
  origin: z.enum(["human", "agent", "system"]).optional(),
  lifecycle: z.enum(sharedAssetLifecycles).optional(),
  artifact_role: z.enum(sharedAssetArtifactRoles).optional(),
  domain_tag: z.string().trim().min(1).max(48).optional(),
  source_canvas_id: z.string().trim().min(1).max(200).optional(),
  status: z.enum(sharedAssetListStatuses).default("active"),
  sort: z.enum(sharedAssetDirectorySorts).default("heat"),
  label: repeatedLabelPairs,
  query: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

type Edit = "file" | "classification" | "text";
function parseUpdate(req: FastifyRequest, kind: Edit) {
  if (kind === "classification") return { classification: CorrectAssetBody.parse(req.body) };
  if (kind === "file") {
    const headers = req.headers;
    if (!Buffer.isBuffer(req.body) || headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/octet-stream" ||
        Object.keys(headers).some((key) => key.startsWith("x-asset-") && key !== "x-asset-content-type")) {
      throw new Error("asset_update_headers_invalid");
    }
    return {
      expectedVersion: z.coerce.number().int().positive().parse(headers["x-expected-version"]),
      content: req.body,
      contentType: z.string().trim().min(1).max(160).optional().parse(headers["x-asset-content-type"]),
    };
  }
  const body = UpdateAssetBody.parse(req.body);
  return {
    expectedVersion: body.expected_version, expectedMetadataEtag: body.expected_metadata_etag,
    content: body.content, contentType: body.content_type, summary: body.summary, labels: body.labels,
    lifecycle: body.lifecycle, artifactRole: body.artifact_role, domainTags: body.domain_tags,
  };
}
const UploadHeaders = z.object({
  "x-asset-key": z.string().min(1).max(2160),
  "x-asset-key-encoding": z.literal("percent").optional(),
  "content-type": z.string().min(1).max(160),
  "x-asset-content-type": z.string().min(1).max(160).optional(),
  "x-asset-labels": z.string().max(4000).optional(),
  "x-asset-lifecycle": z.enum(sharedAssetLifecycles).optional(),
  "x-asset-role": z.enum(sharedAssetArtifactRoles).optional(),
  "x-asset-tags": z.string().max(2000).optional(),
  "x-asset-source-canvas-id": z.string().trim().min(1).max(200).optional(),
}).passthrough();

function errorReply(reply: FastifyReply, error: unknown) {
  if (error instanceof AssetConflict && reply.request.actor && actorHasScope(reply.request.actor, "assets:read")) {
    return reply.code(409).send({ error: error.message, ...error.details });
  }
  // #490: a Zod/validation failure must use the shared envelope, not echo the
  // raw Zod issue array (which leaks `origin`/`format` and drops error_code).
  const mapped = validationHttpError(error);
  if (mapped) return reply.code(mapped.statusCode).send(mapped.body);
  const code = error instanceof Error ? error.message : "shared_asset_error";
  if (code === "asset_blob_gc_pending") return reply.code(503).send({ error: code });
  if (code.includes("not_in_project") || code.includes("forbidden")) return reply.code(403).send({ error: code });
  if (code.includes("not_found")) return reply.code(404).send({ error: code });
  if (code.includes("quota") || code.includes("too_large")) return reply.code(413).send({ error: code });
  if (code === "asset_quarantined" || code === "asset_archived" || code === "asset_already_archived" || code.includes("exists") || code.includes("conflict")) return reply.code(409).send({ error: code });
  if (/^(asset_|invalid_|shared_asset_|related_finding_|immutable_)/.test(code)) {
    return reply.code(400).send({ error: code });
  }
  return reply.code(500).send({ error: "shared_asset_persistence_failed" });
}

function requireProject(req: FastifyRequest, reply: FastifyReply, projectId: string): boolean {
  if (!projectScopeAllows(req.actor?.projectId ?? null, projectId)) {
    reply.code(403).send({ error: "project_scope_forbidden" });
    return false;
  }
  return true;
}

function requireWriter(req: FastifyRequest, reply: FastifyReply, platform = false): boolean {
  if (platform && req.actor?.role !== "admin" && !req.actor?.scopes.includes("admin")) {
    reply.code(403).send({ error: "platform_asset_admin_required" });
    return false;
  }
  if (req.actor?.role === "viewer") {
    reply.code(403).send({ error: "asset_write_forbidden" });
    return false;
  }
  return true;
}

function parseLabels(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    // Malformed x-asset-labels JSON is a client error, not a raw parse message.
    throw new Error("asset_labels_invalid");
  }
  return z.record(z.string().min(1).max(60), z.string().max(200)).parse(parsed);
}

async function upload(req: FastifyRequest, reply: FastifyReply, input: {
  scope: SharedAssetScope;
  projectId?: string;
  findingId?: string;
}) {
  let key: string | undefined;
  try {
    const headers = UploadHeaders.parse(req.headers);
    try {
      key = headers["x-asset-key-encoding"] ? decodeURIComponent(headers["x-asset-key"]) : headers["x-asset-key"];
    } catch { throw new Error("invalid_asset_key"); }
    if (key.length > 240 || key.trim().startsWith("/") || /[\\\x00-\x1f\x7f]/.test(key)) throw new Error("invalid_asset_key");
    if (!Buffer.isBuffer(req.body)) throw new Error("asset_upload_body_required");
    const bytes = req.body;
    const rawTags = headers["x-asset-tags"];
    let parsedTags: string[] | undefined;
    if (rawTags) {
      let json: unknown;
      try { json = JSON.parse(rawTags); } catch { throw new Error("invalid_asset_domain_tags"); }
      parsedTags = normalizeSharedAssetDomainTags(json);
    }
    const created = await createSharedAsset({
      ...input,
      key,
      contentType: headers["x-asset-content-type"] ?? headers["content-type"],
      bytes,
      origin: "human",
      actor: req.actor?.name ?? "anonymous",
      labels: parseLabels(headers["x-asset-labels"]),
      lifecycle: headers["x-asset-lifecycle"],
      sourceCanvasId: headers["x-asset-source-canvas-id"] ?? null,
      artifactRole: headers["x-asset-role"] ? normalizeSharedAssetRole(headers["x-asset-role"]) : undefined,
      domainTags: parsedTags,
      checkAccess: tx => lockAssetWriteAccess(tx, req, input.scope, input.projectId ?? null, false),
      onBeforeCommit: (tx, assetId, sha256, meta) => recordDurableAudit(req, {
        action: "shared_asset.upload", projectId: input.projectId ?? null,
        resourceType: "shared_asset", resourceId: assetId,
        after: { scope: input.scope, key, sha256, bytes: bytes.byteLength, ...meta },
      }, tx),
    });
    return reply.code(201).send(created);
  } catch (error) {
    await audit(req, { action: "shared_asset.upload", projectId: input.projectId ?? null, resourceType: "shared_asset", result: "denied", errorCode: error instanceof Error ? error.message : "shared_asset_error", after: { scope: input.scope, key: key ?? null } });
    return errorReply(reply, error);
  }
}

async function resolveAsset(req: FastifyRequest, assetId: string) {
  const [asset] = await sql`
    SELECT a.*,v.id AS version_id,v.version,v.content_sha256,v.bytes,v.content_type,b.blob_uri,b.bytes AS blob_bytes,
      v.origin AS version_origin,v.created_at AS version_created_at,v.created_by_job_id AS version_job_id,
      to_jsonb(c) AS version_classification
    FROM shared_assets a
    JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
    JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256
    LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
    WHERE a.id=${assetId}`;
  if (!asset) throw new Error("asset_not_found");
  if (asset.scope_type === "platform") {
    if (req.method !== "GET" && req.actor?.role !== "admin" && !req.actor?.scopes.includes("admin")) throw new Error("asset_scope_forbidden");
    if (req.actor?.projectId) {
      const [policy] = await sql`SELECT 1 FROM shared_asset_project_policies WHERE project_id=${req.actor.projectId} AND platform_enabled=true`;
      if (!policy) throw new Error("asset_scope_forbidden");
    }
  } else if (!projectScopeAllows(req.actor?.projectId ?? null, asset.project_id as string)) throw new Error("asset_scope_forbidden");
  return asset;
}

const AttachmentParams = z.object({ id: Id, messageId: Id, versionId: Id });

async function resolveAttachment(req: FastifyRequest) {
  const { id, messageId, versionId } = AttachmentParams.parse(req.params);
  const [asset] = await sql`
    SELECT a.id, a.project_id, a.status, v.id AS version_id, v.version, v.bytes, v.content_type,
           v.content_sha256, b.blob_uri, b.bytes AS blob_bytes, h.message_id, h.filename,
           h.bytes AS attachment_bytes, h.content_sha256 AS attachment_sha256
    FROM human_messages m
    JOIN canvases c ON c.id=m.canvas_id
    JOIN human_message_attachments h ON h.message_id=m.id
    JOIN shared_asset_versions v ON v.id=h.version_id
    JOIN shared_assets a ON a.id=v.asset_id AND a.scope_type='project' AND a.project_id=c.project_id
    JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256
    WHERE m.canvas_id=${id} AND m.id=${messageId} AND h.version_id=${versionId}`;
  if (!asset) throw new Error("attachment_not_found");
  if (!projectScopeAllows(req.actor?.projectId ?? null, asset.project_id as string)) throw new Error("asset_scope_forbidden");
  return asset;
}

async function resolveCitation(req: FastifyRequest) {
  const { id, versionId } = z.object({ id: Id, versionId: Id }).parse(req.params);
  const [asset] = await sql`
    SELECT a.id, c.project_id, a.status, v.id AS version_id, v.version, v.bytes, v.content_type,
           v.content_sha256, b.blob_uri, b.bytes AS blob_bytes, r.filename, r.version AS cited_version,
           r.bytes AS attachment_bytes, r.content_sha256 AS attachment_sha256, r.scope_type AS cited_scope,
           p.platform_enabled, COALESCE(tr.id,fr.id) AS report_id
    FROM report_asset_citations r
    LEFT JOIN task_reports tr ON tr.id=r.task_report_id AND tr.status='succeeded'
    LEFT JOIN finding_reports fr ON fr.id=r.finding_report_id AND fr.status='succeeded'
    JOIN canvases c ON c.id=COALESCE(tr.canvas_id,fr.canvas_id) AND c.project_id=COALESCE(tr.project_id,fr.project_id)
    JOIN shared_asset_versions v ON v.id=r.version_id
    JOIN shared_assets a ON a.id=v.asset_id
    JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256
    LEFT JOIN shared_asset_project_policies p ON p.project_id=c.project_id
    WHERE (tr.id=${id} OR fr.id=${id}) AND r.version_id=${versionId}
      AND ((a.scope_type='platform' AND r.scope_type='platform' AND r.source_instance_id IS NULL)
       OR (a.project_id=c.project_id AND (
         (a.scope_type='project' AND (r.scope_type='project' OR r.source_instance_id IS NOT NULL))
         OR (a.scope_type='finding' AND r.scope_type='finding' AND a.finding_id=fr.finding_id))))`;
  if (!asset) throw new Error("citation_not_found");
  if (!projectScopeAllows(req.actor?.projectId ?? null, asset.project_id as string)
    || (asset.cited_scope === "platform" && !asset.platform_enabled)) throw new Error("asset_scope_forbidden");
  return asset;
}

async function serveAsset(
  req: FastifyRequest, reply: FastifyReply, source: "current" | "attachment" | "citation", operation: "preview" | "download",
) {
  reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
  try {
    // 公共钩子已检查原记录的读权限与归属。再查资产权限，最后判断隔离。
    if (source !== "current" && (!req.actor || !actorHasScope(req.actor, "assets:read"))) {
      await audit(req, { action: "auth.denied", resourceType: "route", resourceId: req.routeOptions.url,
        result: "denied", errorCode: "ASSETS_READ_REQUIRED" });
      return reply.code(403).send({ error: "查看附件需要资产读取权限", error_code: "ASSETS_READ_REQUIRED" });
    }
    const resolve = () => source === "citation" ? resolveCitation(req) : source === "attachment" ? resolveAttachment(req)
      : resolveAsset(req, Id.parse((req.params as { id: string }).id));
    const asset = await resolve();
    const entry = { action: `shared_asset.${operation}`, projectId: asset.project_id as string | null,
      resourceType: "shared_asset", resourceId: String(asset.id) };
    const reference = { version_id: asset.version_id, message_id: asset.message_id, report_id: asset.report_id };
    const reject = async (code: string, result: "denied" | "error") => {
      await Promise.all([
        audit(req, { ...entry, result, errorCode: code, after: reference }),
        recordSharedAssetUsageBestEffort({
          assetId: String(asset.id),
          versionId: String(asset.version_id),
          projectId: (asset.project_id as string | null) ?? null,
          kind: operation,
          result,
          actorId: req.actor?.name ?? null,
          detail: { source, error_code: code },
        }),
      ]);
      if (code === "asset_read_busy") reply.header("retry-after", "1");
      return reply.code(code === "asset_unavailable" || code === "asset_read_busy" ? 503 : 409).send({ error: code });
    };
    const blocked = (row: typeof asset) => {
      if (row.status === "quarantined") return "asset_quarantined";
      if (source === "current" && row.status === "archived") return "asset_archived";
      return null;
    };
    const initial = blocked(asset);
    if (initial) return reject(initial, "denied");

    const size = Number(asset.bytes);
    if (size !== Number(asset.blob_bytes) || (source === "citation" && asset.cited_version !== asset.version) || (source !== "current" &&
      (size !== Number(asset.attachment_bytes) || asset.content_sha256 !== asset.attachment_sha256))) {
      return reject("asset_integrity_mismatch", "error");
    }
    const controller = new AbortController();
    const abort = () => { if (!reply.raw.writableFinished) controller.abort(); };
    if (reply.raw.destroyed) return;
    reply.raw.once("close", abort);
    let postRead: { done: Promise<void>; failed: boolean; error?: unknown } | undefined;
    try {
      await withVerifiedAssetRead({
        uri: String(asset.blob_uri), size, sha256: String(asset.content_sha256), operation, signal: controller.signal,
      }, async (body) => {
        if ("error" in body) return reject(body.error, "error");
        const after = { ...reference, sha256: asset.content_sha256, bytes: size };
        const contentType = String(asset.content_type);
        const meta = { version: Number(asset.version), content_sha256: String(asset.content_sha256),
          content_type: contentType, total_bytes: size };
        const preview = "prefix" in body ? buildSharedAssetPreview(source !== "current"
          ? { ...meta, filename: String(asset.filename), version_id: String(asset.version_id) }
          : { ...meta, id: String(asset.id), logical_key: String(asset.logical_key),
              metadata_etag: sharedAssetMetadataEtag(meta.version, asset.labels_json, {
                lifecycle: asset.lifecycle,
                artifactRole: asset.artifact_role,
                domainTags: asset.domain_tags_json,
              }) }, body.prefix) : null;

        // 以提交响应前的最后一次查询为准。慢读期间不持有数据库锁，复查后不再等待存储或审计。
        const live = await resolve();
        if (controller.signal.aborted) return;
        const denied = blocked(live);
        if (denied) return reject(denied, "denied");
        if (live.version_id !== asset.version_id) return reject("asset_version_conflict", "denied");
        if (live.attachment_sha256 !== asset.attachment_sha256 || live.attachment_bytes !== asset.attachment_bytes
          || live.cited_version !== asset.cited_version || live.content_sha256 !== asset.content_sha256) return reject("asset_integrity_mismatch", "error");
        if ("file" in body) {
          const name = source !== "current" ? String(asset.filename) : String(asset.logical_key).split("/").at(-1) ?? "asset";
          reply.header("content-type", contentType).header("content-length", size)
            .header("x-shared-asset-version-id", String(asset.version_id))
            .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
            .send(body.file.createReadStream({ start: 0, autoClose: false, signal: controller.signal }));
        } else {
          reply.send(source === "current" ? { ...preview, version_id: live.version_id,
            metadata_etag: sharedAssetMetadataEtag(meta.version, live.labels_json, {
              lifecycle: live.lifecycle,
              artifactRole: live.artifact_role,
              domainTags: live.domain_tags_json,
            }) } : preview);
        }
        const pending: { done: Promise<void>; failed: boolean; error?: unknown } = {
          done: Promise.resolve(),
          failed: false,
        };
        pending.done = Promise.all([
          audit(req, { ...entry, after: preview
            ? { ...after, previewable: preview.previewable, truncated: preview.truncated } : after }),
          recordSharedAssetUsageBestEffort({
            assetId: String(asset.id),
            versionId: String(asset.version_id),
            projectId: (asset.project_id as string | null) ?? null,
            kind: operation,
            result: preview && !preview.previewable ? "unpreviewable" : "ok",
            actorId: req.actor?.name ?? null,
            detail: preview
              ? { source, previewable: preview.previewable, truncated: preview.truncated }
              : { source },
          }),
        ]).then(() => undefined, (error) => {
          pending.failed = true;
          pending.error = error;
        });
        postRead = pending;
        await reply;
      });
    } finally {
      reply.raw.off("close", abort);
    }
    if (postRead) {
      await postRead.done;
      if (postRead.failed) throw postRead.error;
    }
  } catch (error) {
    if (!reply.sent && !reply.raw.destroyed) return errorReply(reply, error);
    req.log.warn("共享资产响应中断，已停止读取");
  }
}

export function registerSharedAssetRoutes(app: FastifyInstance): void {
  const parseListQuery = (raw: unknown) => {
    const { label, artifact_role, domain_tag, source_canvas_id, ...rest } = ListQuery.parse(raw);
    return {
      ...rest,
      labels: parseLabelQuery(label),
      ...(artifact_role ? { artifactRole: artifact_role } : {}),
      ...(domain_tag ? { domainTag: domain_tag } : {}),
      ...(source_canvas_id ? { sourceCanvasId: source_canvas_id } : {}),
    };
  };

  app.get("/projects/:id/shared-assets", async (req, reply) => {
    const projectId = Id.parse((req.params as { id: string }).id);
    if (!requireProject(req, reply, projectId)) return;
    try {
      return await listSharedAssets({ scope: "project", projectId, ...parseListQuery(req.query) });
    } catch (error) { return errorReply(reply, error); }
  });
  app.post("/projects/:id/shared-assets", { bodyLimit: config.sharedAssets.maxFileBytes }, async (req, reply) => {
    const projectId = Id.parse((req.params as { id: string }).id);
    if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
    return upload(req, reply, { scope: "project", projectId });
  });

  app.get("/projects/:id/shared-assets/policy", async (req, reply) => {
    const projectId = Id.parse((req.params as { id: string }).id);
    if (!requireProject(req, reply, projectId)) return;
    return readSharedAssetProjectPolicy(sql, projectId);
  });
  app.patch("/projects/:id/shared-assets/policy", async (req, reply) => {
    const projectId = Id.parse((req.params as { id: string }).id);
    if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
    try {
      const body = z.object({
        platform_enabled: z.boolean().optional(),
        purge_enabled: z.boolean().optional(),
        retention_enabled: z.boolean().optional(),
        retention_days: z.number().int().min(1).max(3650).nullable().optional(),
        canvas_artifact_retention_days: z.number().int().min(1).max(365).optional(),
        archived_purge_days: z.number().int().min(1).max(3650).optional(),
      }).strict().refine(
        (input) => input.platform_enabled !== undefined
          || input.purge_enabled !== undefined
          || input.retention_enabled !== undefined
          || input.retention_days !== undefined
          || input.canvas_artifact_retention_days !== undefined
          || input.archived_purge_days !== undefined,
        { message: "请指定要更新的项目策略" },
      ).parse(req.body);
      const updated = await sql.begin(async (tx) => {
        // 先锁父项目行，串行化无策略行时的并发部分 PATCH，并与归档提交（FOR SHARE）互斥。
        const [projectRow] = await tx`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`;
        if (!projectRow) throw new Error("project_not_found");
        await lockAssetWriteAccess(tx, req, "project", projectId, false);
        const before = await readSharedAssetProjectPolicy(tx, projectId);
        const nextPlatformEnabled = body.platform_enabled ?? before.platform_enabled;
        const nextRetentionEnabled = body.retention_enabled ?? before.retention_enabled;
        if (body.purge_enabled && !nextRetentionEnabled) throw new Error("asset_retention_disabled");
        const nextPurgeEnabled = nextRetentionEnabled && (body.purge_enabled ?? before.purge_enabled);
        const nextRetentionDays = body.retention_days === undefined
          ? (before.retention_days ?? (nextRetentionEnabled ? DEFAULT_SHARED_ASSET_RETENTION_DAYS : null))
          : body.retention_days;
        const nextCanvasArtifactRetentionDays = body.canvas_artifact_retention_days
          ?? before.canvas_artifact_retention_days
          ?? DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS;
        const nextArchivedPurgeDays = body.archived_purge_days
          ?? before.archived_purge_days
          ?? DEFAULT_ARCHIVED_PURGE_DAYS;
        if (nextRetentionEnabled && nextRetentionDays == null) {
          throw new Error("asset_retention_days_required");
        }
        const [saved] = await tx`
          INSERT INTO shared_asset_project_policies (
            project_id, platform_enabled, purge_enabled, retention_enabled, retention_days,
            canvas_artifact_retention_days, archived_purge_days, retention_action, updated_by
          ) VALUES (
            ${projectId}, ${nextPlatformEnabled}, ${nextPurgeEnabled}, ${nextRetentionEnabled}, ${nextRetentionDays},
            ${nextCanvasArtifactRetentionDays}, ${nextArchivedPurgeDays}, 'archive', ${req.actor?.name ?? "anonymous"}
          )
          ON CONFLICT (project_id) DO UPDATE SET
            platform_enabled = EXCLUDED.platform_enabled,
            purge_enabled = EXCLUDED.purge_enabled,
            retention_enabled = EXCLUDED.retention_enabled,
            retention_days = EXCLUDED.retention_days,
            canvas_artifact_retention_days = EXCLUDED.canvas_artifact_retention_days,
            archived_purge_days = EXCLUDED.archived_purge_days,
            retention_action = 'archive',
            revision = shared_asset_project_policies.revision + 1,
            updated_by = EXCLUDED.updated_by,
            updated_at = now()
          RETURNING *`;
        await recordDurableAudit(req, {
          action: "shared_asset.policy.update",
          projectId,
          resourceType: "shared_asset_policy",
          resourceId: projectId,
          before: {
            platform_enabled: before.platform_enabled,
            purge_enabled: before.purge_enabled,
            retention_enabled: before.retention_enabled,
            retention_days: before.retention_days,
            canvas_artifact_retention_days: before.canvas_artifact_retention_days,
            archived_purge_days: before.archived_purge_days,
            revision: before.revision,
          },
          after: {
            platform_enabled: Boolean(saved.platform_enabled),
            purge_enabled: saved.purge_enabled,
            retention_enabled: Boolean(saved.retention_enabled),
            retention_days: saved.retention_days == null ? null : Number(saved.retention_days),
            canvas_artifact_retention_days: Number(saved.canvas_artifact_retention_days),
            archived_purge_days: Number(saved.archived_purge_days),
            retention_action: "archive",
            revision: Number(saved.revision),
          },
        }, tx as unknown as typeof sql);
        return {
          ...saved,
          platform_enabled: Boolean(saved.platform_enabled),
          retention_enabled: Boolean(saved.retention_enabled),
          retention_days: saved.retention_days == null ? null : Number(saved.retention_days),
          canvas_artifact_retention_days: Number(saved.canvas_artifact_retention_days),
          archived_purge_days: Number(saved.archived_purge_days),
          retention_action: "archive" as const,
          revision: Number(saved.revision),
        };
      });
      return updated;
    } catch (error) { return errorReply(reply, error); }
  });
  app.post("/projects/:id/shared-assets/retention/sweep", async (req, reply) => {
    const projectId = Id.parse((req.params as { id: string }).id);
    if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
    try {
      const body = z.object({
        dry_run: z.boolean().default(true),
        limit: z.number().int().min(1).max(200).optional(),
        confirm_archive: z.array(z.object({
          asset_id: z.string().uuid(), current_version: z.number().int().positive(),
        }).strict()).max(200).optional(),
        confirm_purge: z.array(z.object({
          asset_id: z.string().uuid(), logical_key: z.string().min(1), current_version: z.number().int().positive(),
          lifecycle: z.enum(sharedAssetLifecycles), purge_at: z.string().datetime(),
        }).strict()).min(1).max(200).optional(),
      }).strict().parse(req.body ?? {});
      if (!body.dry_run) {
        const policy = await readSharedAssetProjectPolicy(sql, projectId);
        if (body.confirm_purge && !policy.purge_enabled) return reply.code(409).send({ error: "asset_purge_disabled" });
        if (!policy.retention_enabled) {
          return reply.code(409).send({ error: "asset_retention_disabled" });
        }
      }
      const result = await sweepProjectSharedAssetRetention({
        projectId,
        dryRun: body.dry_run,
        limit: body.limit,
        archive: body.confirm_archive,
        purge: body.confirm_purge,
        checkAccess: tx => lockAssetWriteAccess(tx, req, "project", projectId, false),
        actorType: "user",
        actorId: req.actor?.name ?? "anonymous",
      });
      await audit(req, {
        action: "shared_asset.retention.sweep",
        projectId,
        resourceType: "shared_asset_policy",
        resourceId: projectId,
        after: {
          dry_run: result.dry_run,
          scanned: result.scanned,
          eligible_count: result.eligible_count,
          archived_count: result.archived_count,
          canvas_artifacts_eligible_count: result.canvas_artifacts_eligible_count,
          canvas_artifacts_purged_count: result.canvas_artifacts_purged_count,
          archived_purge_eligible_count: result.archived_purge_eligible_count,
          archived_purged_count: result.archived_purged_count,
        },
      });
      return result;
    } catch (error) { return errorReply(reply, error); }
  });

  app.get("/findings/:id/shared-assets", async (req, reply) => {
    const findingId = Id.parse((req.params as { id: string }).id);
    const [finding] = await sql`SELECT project_id FROM findings WHERE id=${findingId}`;
    if (!finding) return reply.code(404).send({ error: "finding_not_found" });
    const projectId = finding.project_id as string;
    if (!requireProject(req, reply, projectId)) return;
    try {
      return await listSharedAssets({ scope: "finding", projectId, findingId, ...parseListQuery(req.query) });
    } catch (error) { return errorReply(reply, error); }
  });
  app.post("/findings/:id/shared-assets", { bodyLimit: config.sharedAssets.maxFileBytes }, async (req, reply) => {
    const findingId = Id.parse((req.params as { id: string }).id);
    const [finding] = await sql`SELECT project_id FROM findings WHERE id=${findingId}`;
    if (!finding) return reply.code(404).send({ error: "finding_not_found" });
    const projectId = finding.project_id as string;
    if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
    return upload(req, reply, { scope: "finding", projectId, findingId });
  });

  app.get("/platform/shared-assets", async (req, reply) => {
    if (!requireWriter(req, reply, true)) return;
    try {
      return await listSharedAssets({ scope: "platform", ...parseListQuery(req.query) });
    } catch (error) { return errorReply(reply, error); }
  });
  app.post("/platform/shared-assets", { bodyLimit: config.sharedAssets.maxFileBytes }, async (req, reply) => {
    if (!requireWriter(req, reply, true)) return;
    return upload(req, reply, { scope: "platform" });
  });

  app.patch("/shared-assets/:id/review-hold", async (req, reply) => {
    if (!requireWriter(req, reply)) return;
    try {
      const id = Id.parse((req.params as { id: string }).id);
      const { review_hold } = z.object({ review_hold: z.boolean() }).strict().parse(req.body);
      const asset = await resolveAsset(req, id);
      if (asset.scope_type !== "project") throw new Error("asset_scope_forbidden");
      return await sql.begin(async tx => {
        await lockAssetWriteAccess(tx, req, "project", asset.project_id, false);
        const [current] = await tx`SELECT review_hold FROM shared_assets WHERE id = ${id} FOR UPDATE`;
        if (!current) throw new Error("asset_not_found");
        await tx`UPDATE shared_assets SET review_hold = ${review_hold} WHERE id = ${id}`;
        await recordDurableAudit(req, {
          action: "shared_asset.review_hold", projectId: asset.project_id, resourceType: "shared_asset",
          resourceId: id, before: { review_hold: current.review_hold }, after: { review_hold },
        }, asSqlExecutor(tx));
        return { id, review_hold };
      });
    } catch (error) { return errorReply(reply, error); }
  });

  app.post("/shared-assets/:id/archive", async (req, reply) => {
    if (!requireWriter(req, reply)) return;
    try {
      const id = Id.parse((req.params as { id: string }).id);
      const asset = await resolveAsset(req, id);
      return await sql.begin(async (tx) => {
        const [current] = await tx`SELECT status FROM shared_assets WHERE id=${id} FOR UPDATE`;
        if (!current) throw new Error("asset_not_found");
        if (current.status === "quarantined") throw new Error("asset_quarantined");
        if (current.status === "archived") throw new Error("asset_already_archived");
        const [archived] = await tx`UPDATE shared_assets SET status='archived',archived_at=now() WHERE id=${id} RETURNING *`;
        await recordDurableAudit(req, {
          action: "shared_asset.archive", projectId: asset.project_id as string | null, resourceType: "shared_asset",
          resourceId: id, before: { status: current.status }, after: { status: "archived" },
        }, tx as unknown as typeof sql);
        return archived;
      });
    } catch (error) { return errorReply(reply, error); }
  });

  app.post("/shared-assets/:id/restore", async (req, reply) => {
    try {
      const id = Id.parse((req.params as { id: string }).id);
      const asset = await resolveAsset(req, id);
      if (!requireWriter(req, reply, asset.scope_type === "platform")) return;
      return await sql.begin(async (tx) => {
        await lockAssetWriteAccess(tx, req, String(asset.scope_type), (asset.project_id as string | null) ?? null, false);
        const [current] = await tx`
          SELECT id, status, scope_type, project_id, finding_id, logical_key
            FROM shared_assets
           WHERE id = ${id}
           FOR UPDATE`;
        if (!current) throw new Error("asset_not_found");
        if (current.status === "quarantined") throw new Error("asset_quarantined");
        if (current.status !== "archived") throw new Error("asset_not_archived_conflict");
        const key = String(current.logical_key);
        const [collision] = current.scope_type === "platform"
          ? await tx`SELECT id FROM shared_assets WHERE scope_type='platform' AND logical_key=${key} AND status='active' AND id<>${id} LIMIT 1`
          : current.scope_type === "finding"
            ? await tx`SELECT id FROM shared_assets WHERE scope_type='finding' AND finding_id=${String(current.finding_id)} AND logical_key=${key} AND status='active' AND id<>${id} LIMIT 1`
            : await tx`SELECT id FROM shared_assets WHERE scope_type='project' AND project_id=${String(current.project_id)} AND logical_key=${key} AND status='active' AND id<>${id} LIMIT 1`;
        if (collision) throw new Error("asset_restore_key_conflict");
        const prefixCandidates = current.scope_type === "platform"
          ? await tx`SELECT logical_key FROM shared_assets WHERE status='active' AND scope_type='platform' AND id<>${id} AND logical_key<>${key} AND (left(logical_key, ${key.length + 1})=${`${key}/`} OR left(${key}, char_length(logical_key)+1)=logical_key||'/')`
          : current.scope_type === "finding"
            ? await tx`SELECT logical_key FROM shared_assets WHERE status='active' AND scope_type='finding' AND finding_id=${String(current.finding_id)} AND id<>${id} AND logical_key<>${key} AND (left(logical_key, ${key.length + 1})=${`${key}/`} OR left(${key}, char_length(logical_key)+1)=logical_key||'/')`
            : await tx`SELECT logical_key FROM shared_assets WHERE status='active' AND scope_type='project' AND project_id=${String(current.project_id)} AND id<>${id} AND logical_key<>${key} AND (left(logical_key, ${key.length + 1})=${`${key}/`} OR left(${key}, char_length(logical_key)+1)=logical_key||'/')`;
        const pathConflict = findSharedAssetPathConflict(key, prefixCandidates.map((row) => String(row.logical_key)));
        if (pathConflict) {
          throw new AssetConflict("asset_restore_key_conflict", {
            conflict_key: pathConflict.key,
            conflict_direction: pathConflict.direction,
          });
        }
        const [restored] = await tx`
          UPDATE shared_assets
             SET status = 'active', archived_at = NULL, restored_at = now()
           WHERE id = ${id}
           RETURNING *`;
        await recordDurableAudit(req, {
          action: "shared_asset.restore",
          projectId: asset.project_id as string | null,
          resourceType: "shared_asset",
          resourceId: id,
          before: { status: "archived" },
          after: { status: "active", logical_key: key },
        }, tx as unknown as typeof sql);
        return restored;
      });
    } catch (error) { return errorReply(reply, error); }
  });

  app.post("/shared-assets/:id/promote", async (req, reply) => {
    try {
      if (!req.actor || !actorHasScope(req.actor, "assets:read")) {
        await audit(req, { action: "auth.denied", resourceType: "route", resourceId: req.routeOptions.url,
          result: "denied", errorCode: "ASSETS_READ_REQUIRED" });
        return reply.code(403).send({ error: "ASSETS_READ_REQUIRED" });
      }
      const id = Id.parse((req.params as { id: string }).id);
      const asset = await resolveAsset(req, id);
      if (asset.scope_type === "platform") throw new Error("asset_platform_lifecycle_forbidden");
      if (asset.scope_type !== "project") throw new Error("asset_scope_forbidden");
      if (!requireWriter(req, reply, false)) return;
      return await sql.begin(async (tx) => {
        await lockAssetWriteAccess(tx, req, "project", asset.project_id as string, true);
        const [current] = await tx`
          SELECT a.*, v.id AS version_id, v.version, v.content_sha256, v.bytes, v.content_type,
                 v.origin AS version_origin, v.created_at AS version_created_at, v.created_by_job_id AS version_job_id,
                 to_jsonb(c) AS version_classification
          FROM shared_assets a
          JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
          LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
          WHERE a.id=${id}
          FOR UPDATE OF a`;
        if (!current) throw new Error("asset_not_found");
        if (current.status === "quarantined") throw new Error("asset_quarantined");
        if (current.status === "archived") throw new Error("asset_archived");
        const [updated] = await tx`
          UPDATE shared_assets SET lifecycle='project_reusable' WHERE id=${id} RETURNING *`;
        if (current.lifecycle !== "project_reusable") {
          await notifyProjectGoalAutopilotInTx(tx as unknown as typeof sql, {
            projectId: asset.project_id as string,
            signal: "asset_published",
          });
        }
        await recordDurableAudit(req, {
          action: "shared_asset.promote",
          projectId: asset.project_id as string,
          resourceType: "shared_asset",
          resourceId: id,
          before: { lifecycle: current.lifecycle },
          after: { lifecycle: "project_reusable" },
        }, tx as unknown as typeof sql);
        const projections = await loadSharedAssetUsageProjections(tx as unknown as typeof sql, [{
          id: String(updated.id),
          scope_type: updated.scope_type as SharedAssetScope,
          project_id: (updated.project_id as string | null) ?? null,
          status: updated.status as "active" | "archived" | "quarantined",
          lifecycle: updated.lifecycle, source_canvas_id: updated.source_canvas_id,
          archived_at: updated.archived_at, review_hold: updated.review_hold,
          restored_at: (updated.restored_at as Date | string | null) ?? null,
        }]);
        const projection = projections.get(String(updated.id));
        return {
          id: updated.id, scope_type: updated.scope_type, project_id: updated.project_id, finding_id: updated.finding_id,
          logical_key: updated.logical_key, origin: updated.origin, immutable: updated.immutable, labels_json: updated.labels_json,
          lifecycle: updated.lifecycle as SharedAssetLifecycle,
          source_canvas_id: (updated.source_canvas_id as string | null) ?? null,
          artifact_role: updated.artifact_role as SharedAssetArtifactRole,
          domain_tags: readStoredDomainTags(updated.domain_tags_json),
          status: updated.status, review_hold: updated.review_hold, created_at: updated.created_at, current_version: Number(updated.current_version),
          version_id: current.version_id, version: Number(current.version), version_origin: current.version_origin,
          updated_at: current.version_created_at, created_by_job_id: current.version_job_id,
          content_sha256: current.content_sha256, content_type: current.content_type, bytes: Number(current.bytes),
          metadata_etag: sharedAssetMetadataEtag(Number(current.version), updated.labels_json, {
            lifecycle: updated.lifecycle,
            artifactRole: updated.artifact_role,
            domainTags: updated.domain_tags_json,
          }),
          classification: classificationDetail(current.version_classification ?? undefined),
          usage: projection?.usage ?? emptySharedAssetUsageSummary(),
          versions_usage: projection?.versions_usage ?? [],
          retention: projection?.retention ?? {
            enabled: false, retention_days: null, action: "archive" as const,
            eligible: false, expires_at: null, hold_reasons: ["retention_disabled"],
          },
        };
      });
    } catch (error) { return errorReply(reply, error); }
  });

  app.get("/reports/:id/citations/:versionId/content", (req, reply) => serveAsset(req, reply, "citation", "download"));
  app.get("/reports/:id/citations/:versionId/preview", (req, reply) => serveAsset(req, reply, "citation", "preview"));
  app.get("/shared-assets/:id", async (req, reply) => {
    reply.header("cache-control", "no-store");
    try {
      const row = await resolveAsset(req, Id.parse((req.params as { id: string }).id));
      if (row.status !== "active") return reply.code(409).send({
        error: row.status === "quarantined" ? "asset_quarantined" : "asset_archived",
      });
      const projections = await loadSharedAssetUsageProjections(sql, [{
        id: String(row.id),
        scope_type: row.scope_type as SharedAssetScope,
        project_id: (row.project_id as string | null) ?? null,
        status: row.status as "active" | "archived" | "quarantined",
        lifecycle: row.lifecycle, source_canvas_id: row.source_canvas_id,
        archived_at: row.archived_at, review_hold: row.review_hold,
        restored_at: (row.restored_at as Date | string | null) ?? null,
      }]);
      const projection = projections.get(String(row.id));
      // 显式选择人用字段。查阅分类、说明和当前版号不读取原件。
      return {
        id: row.id, scope_type: row.scope_type, project_id: row.project_id, finding_id: row.finding_id,
        logical_key: row.logical_key, origin: row.origin, immutable: row.immutable, labels_json: row.labels_json,
        lifecycle: (row.lifecycle as SharedAssetLifecycle) ?? "project_reusable",
        source_canvas_id: (row.source_canvas_id as string | null) ?? null,
        artifact_role: (row.artifact_role as SharedAssetArtifactRole) ?? "other",
        domain_tags: readStoredDomainTags(row.domain_tags_json),
        status: row.status, review_hold: row.review_hold, created_at: row.created_at, current_version: row.current_version,
        version_id: row.version_id, version: row.version, version_origin: row.version_origin,
        updated_at: row.version_created_at, created_by_job_id: row.version_job_id,
        content_sha256: row.content_sha256, content_type: row.content_type, bytes: Number(row.bytes),
        metadata_etag: sharedAssetMetadataEtag(Number(row.version), row.labels_json, {
          lifecycle: row.lifecycle,
          artifactRole: row.artifact_role,
          domainTags: row.domain_tags_json,
        }),
        classification: classificationDetail(row.version_classification ?? undefined),
        usage: projection?.usage ?? emptySharedAssetUsageSummary(),
        versions_usage: projection?.versions_usage ?? [],
        retention: projection?.retention ?? {
          enabled: false, retention_days: null, action: "archive" as const,
          eligible: false, expires_at: null, hold_reasons: ["retention_disabled"],
        },
      };
    } catch (error) { return errorReply(reply, error); }
  });
  app.get("/shared-assets/:id/content", (req, reply) => serveAsset(req, reply, "current", "download"));
  app.get("/shared-assets/:id/preview", (req, reply) => serveAsset(req, reply, "current", "preview"));
  app.get("/canvases/:id/messages/:messageId/attachments/:versionId/content", (req, reply) => serveAsset(req, reply, "attachment", "download"));
  app.get("/canvases/:id/messages/:messageId/attachments/:versionId/preview", (req, reply) => serveAsset(req, reply, "attachment", "preview"));

  async function editAsset(req: FastifyRequest, reply: FastifyReply, kind: Edit) {
    try {
      const id = Id.parse((req.params as { id: string }).id);
      const asset = await resolveAsset(req, id);
      if (!requireWriter(req, reply, asset.scope_type === "platform")) return;
      // 所有更新先核对同一资产的读写资格。不得利用去重结果向只写调用方披露历史。
      if (!req.actor || !actorHasScope(req.actor, "assets:read")) {
        await audit(req, { action: "auth.denied", resourceType: "route", resourceId: req.routeOptions.url,
          result: "denied", errorCode: "ASSETS_READ_REQUIRED" });
        return reply.code(403).send({ error: "ASSETS_READ_REQUIRED" });
      }
      if (asset.status !== "active") throw new Error("asset_not_found");
      const change = parseUpdate(req, kind);
      const updated = await updateSharedAsset({
        id, actor: req.actor.name, ...change,
        checkAccess: (tx, scope, projectId) => lockAssetWriteAccess(tx, req, scope, projectId, true),
        onBeforeCommit: async (tx, { before, updated: next }) => {
          await recordDurableAudit(req, {
            action: "shared_asset.update",
            projectId: asset.project_id as string | null,
            resourceType: "shared_asset",
            resourceId: id,
            before,
            after: {
              version: Number(next.current_version),
              sha256: next.content_sha256,
              bytes: next.bytes,
              metadata_etag: next.metadata_etag,
              lifecycle: String(next.lifecycle),
              artifact_role: String(next.artifact_role),
              domain_tags: Array.isArray(next.domain_tags) ? next.domain_tags : [],
              classification_revision: (next.classification as AssetClassificationDetail).revision,
              ...(change.classification ? {
                version_id: change.classification.version_id, classification_override: change.classification.classification_override,
              } : {}),
            },
          }, tx);
        },
      });
      return updated;
    } catch (error) { return errorReply(reply, error); }
  }
  app.patch("/shared-assets/:id", { bodyLimit: config.sharedAssets.maxFileBytes + 16_384 },
    (req, reply) => editAsset(req, reply, "text"));
  app.patch("/shared-assets/:id/classification", { bodyLimit: 8192 },
    (req, reply) => editAsset(req, reply, "classification"));
  app.post("/shared-assets/:id/versions", { bodyLimit: config.sharedAssets.maxFileBytes },
    (req, reply) => editAsset(req, reply, "file"));

  app.delete("/shared-assets/:id", async (req, reply) => {
    try {
      const id = Id.parse((req.params as { id: string }).id);
      const asset = await resolveAsset(req, id);
      if (!requireWriter(req, reply, asset.scope_type === "platform")) return;
      const deleted = await deleteSharedAsset(id, {
        expectedVersionId: Id.parse(req.headers["x-expected-version-id"]),
        checkAccess: (tx, scope, projectId) => lockAssetWriteAccess(tx, req, scope, projectId, false),
        onBeforeCommit: async (tx, { before, deleted: outcome }) => {
          await recordDurableAudit(req, {
            action: "shared_asset.delete",
            projectId: asset.project_id as string | null,
            resourceType: "shared_asset",
            resourceId: id,
            before,
            after: { ...outcome },
          }, tx);
        },
      });
      return deleted;
    } catch (error) { return errorReply(reply, error); }
  });
}
