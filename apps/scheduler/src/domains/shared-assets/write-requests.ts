import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { sharedAssetArtifactRoles, sharedAssetLifecycles } from "@deepsonar/shared-types";
import { audit, recordDurableAudit } from "../../audit.js";
import { actorHasScope } from "../../auth.js";
import { validationHttpError } from "../../http-validation-error.js";
import { createSharedAsset, type SharedAssetScope } from "./activation.js";
import { normalizeSharedAssetDomainTags, normalizeSharedAssetRole } from "./artifact-metadata.js";
import { AssetConflict } from "./classification.js";
import { CorrectAssetBody, UpdateAssetBody } from "./management-contract.js";
import { lockAssetWriteAccess } from "./write-access.js";

export type Edit = "file" | "classification" | "text";
export function parseUpdate(req: FastifyRequest, kind: Edit) {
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

export function errorReply(reply: FastifyReply, error: unknown) {
  if (error instanceof AssetConflict) {
    const actor = reply.request.actor;
    if (actor && actorHasScope(actor, "assets:read")) return reply.code(409).send({ error: error.message, ...error.details });
    // 创建时的可读提示含两个逻辑键。只有写权限时只返回错误码。
    return reply.code(409).send({ error: error.message.split(":", 1)[0] });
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

export async function upload(req: FastifyRequest, reply: FastifyReply, input: {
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
