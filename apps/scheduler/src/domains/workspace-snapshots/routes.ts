import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import {
  ProjectWorkspaceSnapshotListQuerySchema,
  WorkspaceSnapshotKindSchema,
} from "@deepsonar/shared-types";
import { z } from "zod";
import { audit } from "../../audit.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { workspaceSnapshotVolumeManager } from "../../runtime.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import type { WorkspaceSnapshotCleanupTarget } from "./lifecycle.js";
import { reapOrphanWorkspaceSnapshotVolumes } from "./runtime-bridge.js";
import { validationHttpError } from "../../http-validation-error.js";
import { projectScopeAllows } from "../../project-scope.js";
import {
  archiveCanvasWorkspaceSnapshot,
  authorizeCanvasWorkspaceSnapshotAccess,
  downloadCanvasWorkspaceSnapshotArchive,
  listCanvasWorkspaceSnapshots,
  listProjectWorkspaceSnapshots,
  publicWorkspaceSnapshotView,
  publishWorkspaceSnapshot,
  revokeCanvasWorkspaceSnapshot,
} from "./application.js";
import { WorkspaceSnapshotError } from "./policy.js";

const UuidParam = z.string().uuid();
const CanvasIdParam = z.string().min(1).max(128);
const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  include_inactive: z.coerce.boolean().optional(),
  kind: WorkspaceSnapshotKindSchema.optional(),
});
const UploadHeaders = z
  .object({
    "x-snapshot-kind": z.string().min(1).max(64).optional(),
    "x-snapshot-source-revision": z.string().trim().min(1).max(200).optional(),
    "x-snapshot-repo-ref": z.string().trim().min(1).max(500).optional(),
    "x-snapshot-toolchain-digest": z.string().regex(/^[0-9a-f]{64}$/).optional(),
    "x-snapshot-tool-version": z.string().trim().min(1).max(120).optional(),
    "x-snapshot-labels": z.string().max(4000).optional(),
  })
  .passthrough();
const RevokeBody = z.object({ reason: z.string().trim().min(1).max(500).optional() }).strict().optional();

function errorReply(reply: FastifyReply, error: unknown) {
  const mapped = validationHttpError(error);
  if (mapped) return reply.code(mapped.statusCode).send(mapped.body);
  if (error instanceof WorkspaceSnapshotError) {
    return reply.code(error.statusCode).send({
      error: error.code,
      message: error.message,
      ...(error.options.details ? { details: error.options.details } : {}),
    });
  }
  const code = error instanceof Error ? error.message : "workspace_snapshot_error";
  return reply.code(400).send({ error: code });
}

function requireProject(req: FastifyRequest, reply: FastifyReply, projectId: string): boolean {
  if (!projectScopeAllows(req.actor?.projectId ?? null, projectId)) {
    reply.code(403).send({ error: "project_scope_forbidden" });
    return false;
  }
  return true;
}

function requireWriter(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.actor?.role === "viewer") {
    reply.code(403).send({ error: "workspace_snapshot_write_forbidden" });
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
    throw new WorkspaceSnapshotError("workspace_snapshot_labels_invalid", "x-snapshot-labels 不是合法 JSON。", {
      statusCode: 400,
    });
  }
  return z.record(z.string().min(1).max(60), z.string().max(200)).parse(parsed);
}

/** 事务提交后释放运行缓存，清理失败不改变已提交的归档或删除结果。 */
export async function settleWorkspaceSnapshots(canvasId: string, snapshots: WorkspaceSnapshotCleanupTarget[]): Promise<void> {
  if (!snapshots.length) return;
  await reapOrphanWorkspaceSnapshotVolumes(workspaceSnapshotVolumeManager, snapshots)
    .catch(err => warnSwallowedError("workspace-snapshots", "cleanup_workspace_snapshots", err, { canvasId }));
}

export function registerWorkspaceSnapshotRoutes(app: FastifyInstance): void {
  app.get("/projects/:id/workspace-snapshots", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const projectId = UuidParam.parse(id);
      if (!requireProject(req, reply, projectId)) return;
      const query = ProjectWorkspaceSnapshotListQuerySchema.parse(req.query ?? {});
      return await listProjectWorkspaceSnapshots(sql, {
        projectId,
        kind: query.kind,
        status: query.status,
        canvasId: query.canvas_id,
        actorProjectScope: req.actor?.projectId ?? null,
        limit: query.limit,
        offset: query.offset,
      });
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.get("/projects/:id/canvases/:canvasId/workspace-snapshots", async (req, reply) => {
    try {
      const { id, canvasId } = req.params as { id: string; canvasId: string };
      const projectId = UuidParam.parse(id);
      const validCanvasId = CanvasIdParam.parse(canvasId);
      if (!requireProject(req, reply, projectId)) return;
      const query = ListQuery.parse(req.query);
      return await listCanvasWorkspaceSnapshots(sql, {
        projectId,
        canvasId: validCanvasId,
        kind: query.kind,
        includeInactive: query.include_inactive,
        actorProjectScope: req.actor?.projectId ?? null,
        limit: query.limit,
        offset: query.offset,
      });
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.post(
    "/projects/:id/canvases/:canvasId/workspace-snapshots",
    {
      bodyLimit: Math.max(
        config.workspaceSnapshots.maxArchiveBytes,
        config.workspaceSnapshots.cacheMaxArchiveBytes,
      ),
    },
    async (req, reply) => {
      let projectId: string | null = null;
      let validCanvasId: string | null = null;
      try {
        const { id, canvasId } = req.params as { id: string; canvasId: string };
        projectId = UuidParam.parse(id);
        validCanvasId = CanvasIdParam.parse(canvasId);
        if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
        const headers = UploadHeaders.parse(req.headers);
        if (!Buffer.isBuffer(req.body)) {
          throw new WorkspaceSnapshotError(
            "workspace_snapshot_archive_required",
            "请求体必须是 tar.gz 原始字节流（application/gzip 或 application/octet-stream）。",
            { statusCode: 400 },
          );
        }
        const created = await publishWorkspaceSnapshot({
          projectId,
          canvasId: validCanvasId,
          kind: headers["x-snapshot-kind"] ?? "source_baseline",
          rawArchive: req.body,
          origin: "human",
          actor: req.actor?.name ?? "anonymous",
          sourceRevision: headers["x-snapshot-source-revision"],
          repoRef: headers["x-snapshot-repo-ref"],
          toolchainDigest: headers["x-snapshot-toolchain-digest"],
          toolVersion: headers["x-snapshot-tool-version"],
          labels: parseLabels(headers["x-snapshot-labels"]),
        });
        await audit(req, {
          action: "workspace_snapshot.upload",
          projectId,
          resourceType: "workspace_snapshot",
          resourceId: created.id,
          after: {
            canvas_id: validCanvasId,
            kind: created.kind,
            snapshot_version: created.snapshot_version,
            content_sha256: created.content_sha256,
            archive_bytes: created.archive_bytes,
          },
        });
        return reply.code(201).send(publicWorkspaceSnapshotView(created));
      } catch (error) {
        await audit(req, {
          action: "workspace_snapshot.upload",
          projectId,
          resourceType: "workspace_snapshot",
          result: "denied",
          errorCode: error instanceof WorkspaceSnapshotError ? error.code : "workspace_snapshot_error",
          after: { canvas_id: validCanvasId },
        });
        return errorReply(reply, error);
      }
    },
  );

  void app.register(async (rateLimited) => {
    await rateLimited.register(rateLimit, { global: false });
    rateLimited.get(
      "/projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId",
      { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } },
      async (req, reply) => {
    try {
      const { id, canvasId, snapshotId } = req.params as { id: string; canvasId: string; snapshotId: string };
      const projectId = UuidParam.parse(id);
      const validCanvasId = CanvasIdParam.parse(canvasId);
      const validSnapshotId = UuidParam.parse(snapshotId);
      if (!requireProject(req, reply, projectId)) return;
      const record = await authorizeCanvasWorkspaceSnapshotAccess(sql, {
        projectId,
        canvasId: validCanvasId,
        snapshotId: validSnapshotId,
        mode: "metadata",
        actorProjectScope: req.actor?.projectId ?? null,
      });
      return publicWorkspaceSnapshotView(record);
    } catch (error) {
      return errorReply(reply, error);
    }
    });
  });

  app.get("/projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId/archive", async (req, reply) => {
    try {
      const { id, canvasId, snapshotId } = req.params as { id: string; canvasId: string; snapshotId: string };
      const projectId = UuidParam.parse(id);
      const validCanvasId = CanvasIdParam.parse(canvasId);
      const validSnapshotId = UuidParam.parse(snapshotId);
      if (!requireProject(req, reply, projectId)) return;
      const { record, bytes } = await downloadCanvasWorkspaceSnapshotArchive(sql, {
        projectId,
        canvasId: validCanvasId,
        snapshotId: validSnapshotId,
        actorProjectScope: req.actor?.projectId ?? null,
      });
      await audit(req, {
        action: "workspace_snapshot.download",
        projectId,
        resourceType: "workspace_snapshot",
        resourceId: record.id,
        after: {
          canvas_id: validCanvasId,
          snapshot_version: record.snapshot_version,
          content_sha256: record.content_sha256,
        },
      });
      return reply
        .header("content-type", "application/gzip")
        .header(
          "content-disposition",
          `attachment; filename="${record.kind.replaceAll("_", "-")}-v${record.snapshot_version}-${record.content_sha256.slice(0, 12)}.tar.gz"`,
        )
        .send(bytes);
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.post("/projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId/revoke", async (req, reply) => {
    try {
      const { id, canvasId, snapshotId } = req.params as { id: string; canvasId: string; snapshotId: string };
      const projectId = UuidParam.parse(id);
      const validCanvasId = CanvasIdParam.parse(canvasId);
      const validSnapshotId = UuidParam.parse(snapshotId);
      if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
      const body = RevokeBody.parse(req.body);
      const result = await revokeCanvasWorkspaceSnapshot(sql, {
        projectId,
        canvasId: validCanvasId,
        snapshotId: validSnapshotId,
        reason: body?.reason,
        actorProjectScope: req.actor?.projectId ?? null,
      });
      await audit(req, {
        action: "workspace_snapshot.revoke",
        projectId,
        resourceType: "workspace_snapshot",
        resourceId: validSnapshotId,
        after: {
          canvas_id: validCanvasId,
          status: "revoked",
          active_ref_count: result.active_ref_count,
          existing_running_jobs_not_recalled: true,
        },
      });
      return result;
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.post("/projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId/archive", async (req, reply) => {
    try {
      const { id, canvasId, snapshotId } = req.params as { id: string; canvasId: string; snapshotId: string };
      const projectId = UuidParam.parse(id);
      const validCanvasId = CanvasIdParam.parse(canvasId);
      const validSnapshotId = UuidParam.parse(snapshotId);
      if (!requireProject(req, reply, projectId) || !requireWriter(req, reply)) return;
      const result = await archiveCanvasWorkspaceSnapshot(sql, {
        projectId,
        canvasId: validCanvasId,
        snapshotId: validSnapshotId,
        actorProjectScope: req.actor?.projectId ?? null,
      });
      await settleWorkspaceSnapshots(validCanvasId, [result.snapshot]);
      await audit(req, {
        action: "workspace_snapshot.archive",
        projectId,
        resourceType: "workspace_snapshot",
        resourceId: validSnapshotId,
        after: { canvas_id: validCanvasId, status: "archived" },
      });
      return result;
    } catch (error) {
      return errorReply(reply, error);
    }
  });
}
