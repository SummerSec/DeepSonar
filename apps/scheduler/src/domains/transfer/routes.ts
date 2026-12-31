import { randomUUID } from "node:crypto";
import { actorHasScope } from "../../auth.js";
import { collectHistory, checkOriginalAccess, exportInstanceId } from "../../transfer/history-export.js";
import { EXPORT_SNAPSHOT_ISOLATION } from "../../transfer/export.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../../audit.js";
import { sql } from "../../db.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { isProjectScopedActor, PROJECT_MISMATCH, PROJECT_SCOPE_FORBIDDEN } from "../../project-scope.js";
import { parseProjectExportRequest } from "../../transfer/export-request.js";
import { assertExportActiveJobsOption, resolveModules } from "../../transfer/modules.js";
import { buildPreview, applyImport } from "../../transfer/import.js";
import { saveImportUpload, loadPackFile, removeFileSafe, sha256Hex, openDeepsonarPack } from "../../transfer/pack.js";
import { applyPlatformImport, buildPlatformPreview, PLATFORM_FORMAT, resolvePlatformModules } from "../../transfer/platform.js";
import { processExportRow } from "../../transfer/worker.js";

function scheduleExport(exportId: string, scope: "project" | "platform") {
  setImmediate(() => {
    void processExportRow(exportId, scope).catch(error => {
      warnSwallowedError("transfer", "process_immediate_export", error, { exportId, exportScope: scope });
    });
  });
}

function canExportHistory(req: FastifyRequest, modules: string[], originals: boolean) {
  return !!req.actor && (!modules.includes("tasks") || actorHasScope(req.actor, "tasks:read"))
    && (!modules.includes("findings") || actorHasScope(req.actor, "findings:read"))
    && (!originals || actorHasScope(req.actor, "assets:read"));
}

function exportView(req: FastifyRequest, row: import("postgres").Row) {
  const { options_json, artifact_uri: _uri, ...visible } = row;
  if (row.scope !== "project") return visible;
  const allowed = canExportHistory(req, row.modules_json, !!options_json?.include_blobs);
  return { ...visible, asset_history: allowed ? options_json?.history ?? null : null, download_allowed: allowed };
}

export function registerTransferRoutes(app: FastifyInstance): void {
  // ---------- 项目数据包导入导出（.deepsonarpack） ----------
  {
    app.addContentTypeParser(
      ["application/zip", "application/octet-stream", "application/x-deepsonarpack"],
      { parseAs: "buffer", bodyLimit: 256 * 1024 * 1024 },
      (_req, body, done) => done(null, body),
    );

    app.post("/projects/:id/exports/preview", async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = parseProjectExportRequest(req.body);
      if (!parsed.ok) return reply.code(parsed.status).send(parsed.body);
      const { preset, modules: selected, include_blobs } = parsed.body;
      const { modules } = resolveModules(preset, selected);
      if (!canExportHistory(req, modules, !!include_blobs)) return reply.code(403).send({ error: "缺少记录或原件的读取权限。" });
      const [project] = await sql`SELECT id FROM projects WHERE id=${id}`;
      if (!project) return reply.code(404).send({ error: "项目不存在。" });
      if (include_blobs && !modules.includes("tasks")) return reply.code(400).send({ error: "携带原件需要选择任务记录。" });
      if (!modules.includes("tasks")) return { modules, asset_history: null };
      try {
        const instance = await exportInstanceId(sql);
        const result = await sql.begin(EXPORT_SNAPSHOT_ISOLATION, tx =>
          collectHistory(tx as unknown as typeof sql, id, instance, modules, !!include_blobs));
        return reply.header("cache-control","no-store").send({ modules, asset_history: result.summary });
      } catch (e) {
        if ((e as { code?: string }).code !== "ASSET_HISTORY_INVALID") throw e;
        return reply.code(409).send({ error: (e as Error).message, error_code: "ASSET_HISTORY_INVALID" });
      }
    });

    app.post("/projects/:id/exports", async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = parseProjectExportRequest(req.body);
      if (!parsed.ok) return reply.code(parsed.status).send(parsed.body);
      const body = parsed.body;
      const [project] = await sql`SELECT id, name FROM projects WHERE id = ${id}`;
      if (!project) return reply.code(404).send({ error: "project not found" });
      const { modules } = resolveModules(body.preset, body.modules);
      if (body.include_blobs && !modules.includes("tasks")) return reply.code(400).send({ error: "携带原件需要选择任务记录。" });
      if (!canExportHistory(req, modules, !!body.include_blobs)) return reply.code(403).send({ error: "缺少记录或原件的读取权限。" });
      try {
        assertExportActiveJobsOption(body.preset, modules, body.allow_active_jobs === true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const code = e && typeof e === "object" && "code" in e ? String((e as { code: string }).code) : "ACTIVE_JOBS_NOT_ALLOWED";
        return reply.code(400).send({ error: msg, error_code: code });
      }
      const [row] = await sql`
        INSERT INTO data_exports ${sql({
          project_id: id,
          scope: "project",
          preset: body.preset,
          modules_json: modules as never,
          options_json: body as never,
          status: "pending",
          created_by: req.actor?.name ?? null,
        })}
        RETURNING *`;
      await audit(req, {
        action: "export.create",
        resourceType: "data_export",
        resourceId: row.id as string,
        projectId: id,
        after: { preset: body.preset, modules, scope: "project", include_blobs: !!body.include_blobs },
      });
      scheduleExport(row.id, "project");
      return reply.code(201).send(row);
    });

    app.get("/projects/:id/exports", async (req, reply) => {
      const { id } = req.params as { id: string };
      const rows = await sql`
        SELECT id, project_id, scope, preset, modules_json, status, artifact_sha256, artifact_size,
               expires_at, error_code, error, created_by, created_at, started_at, finished_at,
               options_json - 'original_bindings' AS options_json
        FROM data_exports WHERE project_id = ${id} AND scope = 'project' ORDER BY created_at DESC LIMIT 50`;
      return rows.map(row => exportView(req, row));
    });

    // ---------- 平台配置导出 ----------
    app.post("/platform/exports", async (req, reply) => {
      if (isProjectScopedActor(req.actor?.projectId)) {
        return reply.code(403).send({
          error: "project-scoped actors may not create platform exports",
          error_code: PROJECT_SCOPE_FORBIDDEN,
        });
      }
      const body = z
        .object({
          preset: z.enum(["platform_full", "custom"]).default("platform_full"),
          modules: z.array(z.string()).optional(),
          credentials: z.object({ mode: z.enum(["excluded", "metadata"]).optional() }).optional(),
        })
        .parse(req.body ?? {});
      const modules = resolvePlatformModules(body.preset, body.modules);
      const [row] = await sql`
        INSERT INTO data_exports ${sql({
          project_id: null,
          scope: "platform",
          preset: body.preset,
          modules_json: modules as never,
          options_json: body as never,
          status: "pending",
          created_by: req.actor?.name ?? null,
        })}
        RETURNING *`;
      await audit(req, {
        action: "export.platform_create",
        resourceType: "data_export",
        resourceId: row.id as string,
        after: { preset: body.preset, modules, scope: "platform" },
      });
      scheduleExport(row.id, "platform");
      return reply.code(201).send(row);
    });

    app.get("/platform/exports", async (req, reply) => {
      if (isProjectScopedActor(req.actor?.projectId)) {
        return reply.code(403).send({
          error: "project-scoped actors may not list platform exports",
          error_code: PROJECT_SCOPE_FORBIDDEN,
        });
      }
      return sql`
        SELECT id, project_id, scope, preset, modules_json, status, artifact_sha256, artifact_size,
               expires_at, error_code, error, created_by, created_at, started_at, finished_at
        FROM data_exports WHERE scope = 'platform' ORDER BY created_at DESC LIMIT 50`;
    });

    app.get("/exports/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`SELECT * FROM data_exports WHERE id = ${id}`;
      if (!row) return reply.code(404).send({ error: "not found" });
      return exportView(req, row);
    });

    app.get("/exports/:id/download", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`SELECT * FROM data_exports WHERE id = ${id}`;
      if (!row) return reply.code(404).send({ error: "not found" });
      if (row.status !== "succeeded" || !row.artifact_uri) {
        return reply.code(409).send({ error: "export not ready" });
      }
      if (row.expires_at && new Date(row.expires_at as string) < new Date()) {
        return reply.code(410).send({ error: "export expired" });
      }
      const options = row.options_json ?? {};
      if (row.scope === "project" && !canExportHistory(req, row.modules_json, !!options.include_blobs)) {
        return reply.code(403).send({ error: "缺少记录或原件的读取权限。" });
      }
      const buf = await loadPackFile(row.artifact_uri as string);
      if (sha256Hex(buf) !== row.artifact_sha256) return reply.code(409).send({ error: "数据包内容校验不一致。" });
      const bindingError = async () => {
        if (row.scope !== "project" || !options.include_blobs) return;
        if (!Array.isArray(options.original_bindings) || options.original_bindings.length !== options.history?.originals) {
          return "原件清单不完整，请重新导出。";
        }
        try { await checkOriginalAccess(sql, row.project_id, options.original_bindings); }
        catch (e) {
          if ((e as { code?: string }).code !== "ASSET_HISTORY_INVALID") throw e;
          return (e as Error).message;
        }
      };
      const before = await bindingError();
      if (before) return reply.code(409).send({ error: before, error_code: "ASSET_HISTORY_INVALID" });
      await audit(req, {
        action: "export.download",
        resourceType: "data_export",
        resourceId: id,
        projectId: row.project_id as string,
        after: { sha256: row.artifact_sha256, size: row.artifact_size },
      });
      const after = await bindingError();
      if (after) return reply.code(409).send({ error: after, error_code: "ASSET_HISTORY_INVALID" });
      const label = options.history ? (options.history.originals ? "originals" : "references") : "configuration";
      const name = row.scope === "project" ? `project-${row.project_id.slice(0, 8)}-${label}-${id.slice(0, 8)}` : `platform-${id.slice(0, 8)}`;
      return reply
        .header("cache-control", "no-store")
        .header("content-type", "application/x-deepsonarpack")
        .header("content-disposition", `attachment; filename="${name}.deepsonarpack"`)
        .header("x-content-sha256", String(row.artifact_sha256 ?? ""))
        .send(buf);
    });

    app.post("/exports/:id/cancel", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`
        UPDATE data_exports SET status = 'cancelled', finished_at = now(), lease_expires_at = null
        WHERE id = ${id} AND status IN ('pending','collecting','packaging')
        RETURNING *`;
      if (!row) return reply.code(409).send({ error: "cannot cancel" });
      return row;
    });

    app.delete("/exports/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`DELETE FROM data_exports WHERE id = ${id} RETURNING *`;
      if (!row) return reply.code(404).send({ error: "not found" });
      await removeFileSafe(row.artifact_uri as string | null);
      return { ok: true };
    });

    app.post("/imports", async (req, reply) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.code(400).send({
          error: "expected raw package body (Content-Type: application/zip or application/x-deepsonarpack)",
        });
      }
      const id = randomUUID();
      const sha = sha256Hex(body);
      const uri = await saveImportUpload(id, body);
      // 嗅探包类型
      let scope: "project" | "platform" = "project";
      try {
        const pack = await openDeepsonarPack(body);
        if (pack.manifest.format === PLATFORM_FORMAT) scope = "platform";
      } catch {
        /* preview 阶段再报错 */
      }
      if (scope === "platform" && isProjectScopedActor(req.actor?.projectId)) {
        await removeFileSafe(uri);
        return reply.code(403).send({
          error: "project-scoped actors may not upload platform packs",
          error_code: PROJECT_SCOPE_FORBIDDEN,
        });
      }
      const targetProjectId = req.actor?.projectId ?? null;
      const [row] = await sql`
        INSERT INTO data_imports ${sql({
          id,
          source_artifact_uri: uri,
          source_sha256: sha,
          scope,
          target_project_id: targetProjectId,
          status: "uploaded",
          created_by: req.actor?.name ?? null,
        })}
        RETURNING *`;
      await audit(req, {
        action: "import.upload",
        resourceType: "data_import",
        resourceId: id,
        after: { sha256: sha, size: body.length, scope },
      });
      return reply.code(201).send(row);
    });

    app.get("/imports/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`SELECT * FROM data_imports WHERE id = ${id}`;
      if (!row) return reply.code(404).send({ error: "not found" });
      return row;
    });

    app.post("/imports/:id/preview", async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const [row] = await sql`SELECT scope FROM data_imports WHERE id = ${id}`;
        if (!row) return reply.code(404).send({ error: "not found" });
        const scope = row.scope;
        const preview = scope === "platform" ? await buildPlatformPreview(id) : await buildPreview(id);
        await audit(req, {
          action: "import.preview",
          resourceType: "data_import",
          resourceId: id,
          after: {
            scope,
            modules: (preview as { selected_modules?: string[] }).selected_modules,
          },
        });
        return preview;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const code = e && typeof e === "object" && "code" in e ? String((e as { code: string }).code) : "PREVIEW_FAILED";
        return reply.code(400).send({ error: msg, error_code: code });
      }
    });

    app.post("/imports/:id/apply", async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = z
        .object({
          mode: z.enum(["create_new", "merge_configuration", "merge_platform"]).optional(),
          project_name: z.string().optional(),
          target_project_id: z.string().uuid().optional(),
          modules: z.array(z.string()).optional(),
          conflict_policy: z.enum(["rename", "keep_target", "use_source"]).optional(),
          credential_mappings: z.record(z.string(), z.string()).optional(),
        })
        .parse(req.body ?? {});
      try {
        const [row] = await sql`SELECT scope FROM data_imports WHERE id = ${id}`;
        if (!row) return reply.code(404).send({ error: "not found" });
        const scope = row.scope;

        if (isProjectScopedActor(req.actor?.projectId)) {
          if (scope === "platform" || body.mode === "merge_platform" || body.mode === "create_new" || !body.mode) {
            return reply.code(403).send({
              error: "project-scoped actors may only merge configuration into their own project",
              error_code: PROJECT_SCOPE_FORBIDDEN,
            });
          }
          const actorProjectId = req.actor!.projectId!;
          if (body.target_project_id && body.target_project_id !== actorProjectId) {
            return reply.code(403).send({
              error: `token 仅限项目 ${actorProjectId}`,
              error_code: PROJECT_MISMATCH,
            });
          }
          body.target_project_id = actorProjectId;
        }

        if (scope === "platform" || body.mode === "merge_platform") {
          const result = await applyPlatformImport(id, {
            conflict_policy: body.conflict_policy === "keep_target" ? "keep_target" : "use_source",
            credential_mappings: body.credential_mappings,
          });
          await audit(req, {
            action: "import.platform_apply",
            resourceType: "data_import",
            resourceId: id,
            after: { summary: result.summary },
          });
          return result;
        }

        const mode = body.mode === "merge_configuration" ? "merge_configuration" : "create_new";
        const result = await applyImport(id, {
          mode,
          project_name: body.project_name,
          target_project_id: body.target_project_id,
          modules: body.modules as never,
          conflict_policy: body.conflict_policy,
          credential_mappings: body.credential_mappings,
        }, !!req.actor && actorHasScope(req.actor, "assets:write"));
        await audit(req, {
          action: "import.apply",
          resourceType: "data_import",
          resourceId: id,
          projectId: result.project_id,
          after: { mode, project_id: result.project_id },
        });
        return result;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if ((e as { code?: string }).code === "ASSET_WRITE_REQUIRED") return reply.code(403).send({ error: msg });
        return reply.code(400).send({ error: msg });
      }
    });

    app.post("/imports/:id/cancel", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`
        UPDATE data_imports SET status = 'cancelled', finished_at = now(), lease_expires_at = null
        WHERE id = ${id} AND status IN ('uploaded','validating','preview_ready','applying')
        RETURNING *`;
      if (!row) return reply.code(409).send({ error: "cannot cancel" });
      return row;
    });

    app.delete("/imports/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const [row] = await sql`DELETE FROM data_imports WHERE id = ${id} RETURNING *`;
      if (!row) return reply.code(404).send({ error: "not found" });
      await removeFileSafe(row.source_artifact_uri as string | null);
      return { ok: true };
    });
  }
}
