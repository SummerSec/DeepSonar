import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isHumanEvidenceRef, projectFindingEvidence } from "../../finding-evidence.js";
import { asJsonRecord } from "../../json-record.js";
import { readFrozenReportInput } from "../../report-input.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { audit } from "../../audit.js";
import { parseListTimeRange } from "../../list-time-range.js";
import { sql } from "../../db.js";
import { isUuid } from "../../project-scope.js";
import { listProjectReports } from "../../project-reports.js";
import {
  buildSarifFromConfirmed,
  createFindingReport,
  getFindingReport,
  getFindingReportById,
  getTaskReport,
  getTaskReportAvailability,
  getTaskReportById,
  listTaskReports,
  readReportBlob,
  refreshTaskReport,
  retryReport,
} from "../../report.js";
import { hydrateTaskReportInput } from "../../deterministic-finding-report.js";

import { renderOfflineInteractiveReportHtml } from "../../report-openui.js";

function reportDownloadFilename(reportId: string, extension: "md" | "sarif" | "openui" | "html"): string {
  const safeId = reportId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";
  return `report-${safeId}.${extension}`;
}

/** 历史报告可能含有人工引用。附件摘要不可改写，下载前核对该版本的冻结输入。 */
async function reportForDownload(id: string, req: FastifyRequest, reply: FastifyReply) {
  const report = await getTaskReportById(id) ?? await getFindingReportById(id);
  if (!report) {
    reply.code(404).send({ error: "report not found" });
    return null;
  }
  if (!report.finding_id || report.status !== "succeeded") return report;
  const evidence = await projectFindingEvidence(sql, req.actor, [{ id: report.finding_id, project_id: report.project_id }]);
  if (evidence.canReadHistory) return report;
  const refs = evidence.hiddenByFinding.get(report.finding_id);
  if (!refs?.size) return report;
  const [job] = await sql`SELECT type, canvas_id, project_id, finding_id, payload_json FROM jobs
    WHERE id = ${report.report_job_id} AND project_id = ${report.project_id} AND finding_id = ${report.finding_id}`;
  if (job) {
    try {
      const input = readFrozenReportInput(job, {
        input_uri: report.input_uri, input_sha256: report.input_sha256, version: report.version,
      }).toString("utf8");
      const frozenRefs = asJsonRecord(asJsonRecord(JSON.parse(input)).finding).evidence_refs;
      if (Array.isArray(frozenRefs) && !frozenRefs.some((ref) => isHumanEvidenceRef(ref, refs))) return report;
    } catch (error) {
      warnSwallowedError("report-download", "verify_frozen_input", error);
    }
  }
  reply.code(403).send({ error: "查看此版本的报告需要任务读取权限" });
  return null;
}

/** Report route adapter; shared auth/ownership hooks remain on the parent app. */
export function registerReportRoutes(app: FastifyInstance): void {
  app.get("/projects/:id/reports", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid project id", error_code: "INVALID_ID" });
    const canvasId = String((req.query as { canvas_id?: string }).canvas_id ?? "").trim() || undefined;
    if (canvasId && !isUuid(canvasId)) {
      return reply.code(400).send({ error: "invalid canvas id", error_code: "INVALID_ID" });
    }
    const range = parseListTimeRange(req.query as Record<string, unknown>);
    const result = await listProjectReports(id, { canvasId, range });
    if (!result.ok) {
      return reply.code(404).send({
        error: result.error === "canvas_not_found" ? "canvas not found" : "project not found",
        error_code: "NOT_FOUND",
      });
    }
    return result.data;
  });

  app.get("/canvases/:id/reports", async (req) => {
    const { id } = req.params as { id: string };
    return listTaskReports(id);
  });

  app.get("/canvases/:id/report/availability", async (req) => {
    const { id } = req.params as { id: string };
    return getTaskReportAvailability(id);
  });

  app.get("/canvases/:id/report", async (req, reply) => {
    const { id } = req.params as { id: string };
    const report = await getTaskReport(id);
    if (!report) {
      const availability = await getTaskReportAvailability(id);
      return reply.code(404).send({ error: "report not found", ...availability });
    }
    return report;
  });

  app.get("/findings/:id/reports", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "单项记录标识无效" });
    return sql`SELECT id, version, status, summary_json, openui_uri, openui_sha256, error, created_at FROM finding_reports
      WHERE finding_id = ${id} ORDER BY version DESC`;
  });

  app.get("/findings/:id/report", async (req, reply) => {
    const { id } = req.params as { id: string };
    const report = await getFindingReport(id);
    if (!report) return reply.code(404).send({ error: "finding report not found" });
    return report;
  });

  app.post("/findings/:id/report", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [finding] = await sql`SELECT id, project_id, verify_status FROM findings WHERE id = ${id}`;
    if (!finding) return reply.code(404).send({ error: "finding not found" });
    if (finding.verify_status !== "confirmed") {
      return reply.code(409).send({ error: "finding_not_confirmed", verify_status: finding.verify_status });
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as { llm_polish?: unknown; include_all?: unknown })
      : {};
    const result = await createFindingReport(id, true, {
      llmPolish: body.llm_polish === true,
      includeAll: body.include_all === true,
    });
    await audit(req, {
      action: "finding.report.create",
      resourceType: "finding",
      resourceId: id,
      projectId: finding.project_id as string,
      after: { ...result },
    });
    if (!result.dispatched && !["report_in_flight", "already_succeeded"].includes(result.reason ?? "")) {
      return reply.code(409).send(result);
    }
    return result;
  });

  app.get("/reports/:id/citations", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { id } = req.params as { id: string };
    const report = await getTaskReportById(id) ?? await getFindingReportById(id);
    if (!report) return reply.code(404).send({ error: "report not found" });
    if (report.status !== "succeeded") return reply.code(409).send({ error: "报告尚未定稿" });
    const items = await sql`SELECT COALESCE(version_id,source_version_id) AS version_id, filename, version,
      content_sha256, bytes::float8 AS bytes, version_id IS NULL AS reference_only,
      source_instance_id,source_project_id,source_version_id
      FROM report_asset_citations WHERE task_report_id=${id} OR finding_report_id=${id} ORDER BY position`;
    return { recorded: (report.summary_json as Record<string, unknown>).asset_citations_recorded === true, items };
  });

  app.get("/reports/:id/markdown", async (req, reply) => {
    const { id } = req.params as { id: string };
    const report = await reportForDownload(id, req, reply);
    if (!report) return reply;
    if (report.status !== "succeeded" || !report.markdown_uri) {
      return reply.code(409).send({ error: "report not ready", status: report.status });
    }
    try {
      const buf = await readReportBlob(report.markdown_uri as string);
      return reply
        .type("text/markdown; charset=utf-8")
        .header("content-disposition", `attachment; filename="${reportDownloadFilename(id, "md")}"`)
        .send(buf);
    } catch {
      return reply.code(404).send({ error: "markdown blob missing" });
    }
  });

  app.get("/reports/:id/sarif", async (req, reply) => {
    const { id } = req.params as { id: string };
    const includeAll = String((req.query as { include_all?: unknown }).include_all ?? "").trim().toLowerCase() === "true";
    const report = await getTaskReportById(id);
    if (!report) return reply.code(404).send({ error: "report not found" });
    if (report.status !== "succeeded" || !report.sarif_uri) {
      return reply.code(409).send({ error: "report not ready", status: report.status });
    }
    try {
      if (includeAll && report.input_uri) {
        const inputBuf = await readReportBlob(report.input_uri as string);
        const input = hydrateTaskReportInput(JSON.parse(inputBuf.toString("utf8")) as Record<string, unknown>);
        const sarif = JSON.stringify(buildSarifFromConfirmed(input, { includeAll: true }), null, 2);
        return reply
          .type("application/sarif+json; charset=utf-8")
          .header("content-disposition", `attachment; filename="${reportDownloadFilename(id, "sarif")}"`)
          .send(sarif);
      }
      const buf = await readReportBlob(report.sarif_uri as string);
      JSON.parse(buf.toString("utf8"));
      return reply
        .type("application/sarif+json; charset=utf-8")
        .header("content-disposition", `attachment; filename="${reportDownloadFilename(id, "sarif")}"`)
        .send(buf);
    } catch {
      return reply.code(404).send({ error: "sarif blob missing" });
    }
  });

  app.get("/reports/:id/openui", async (req, reply) => {
    const { id } = req.params as { id: string };
    const report = await reportForDownload(id, req, reply);
    if (!report) return reply;
    if (report.status !== "succeeded" || !report.openui_uri) {
      return reply.code(409).send({ error: "report openui not ready", status: report.status });
    }
    try {
      const buf = await readReportBlob(report.openui_uri as string);
      return reply
        .type("text/plain; charset=utf-8")
        .header("content-disposition", `attachment; filename="${reportDownloadFilename(id, "openui")}"`)
        .send(buf);
    } catch {
      return reply.code(404).send({ error: "openui blob missing" });
    }
  });

  app.get("/reports/:id/html", async (req, reply) => {
    const { id } = req.params as { id: string };
    const report = await reportForDownload(id, req, reply);
    if (!report) return reply;
    if (report.status !== "succeeded" || !report.markdown_uri) {
      return reply.code(409).send({ error: "report not ready", status: report.status });
    }
    try {
      const mdBuf = await readReportBlob(report.markdown_uri as string);
      const openuiBuf = report.openui_uri
        ? await readReportBlob(report.openui_uri as string).catch(() => null)
        : null;
      const summary = (report.summary_json ?? {}) as Record<string, unknown>;
      const html = renderOfflineInteractiveReportHtml({
        reportId: id,
        title: typeof summary.finding_id === "string" ? `Finding 报告 v${report.version}` : `任务报告 v${report.version}`,
        version: Number(report.version ?? 1),
        generatedAt: typeof summary.generated_at === "string" ? summary.generated_at : new Date().toISOString(),
        markdown: mdBuf.toString("utf8"),
        openuiSource: openuiBuf ? openuiBuf.toString("utf8") : "",
        markdownSha256: (report.markdown_sha256 as string | null) ?? null,
        openuiSha256: (report.openui_sha256 as string | null) ?? null,
      });
      return reply
        .type("text/html; charset=utf-8")
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", `attachment; filename="${reportDownloadFilename(id, "html")}"`)
        .send(html);
    } catch {
      return reply.code(404).send({ error: "report blob missing" });
    }
  });

  app.post("/canvases/:id/report/retry", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const result = await retryReport(id);
    await audit(req, {
      action: "report.retry",
      resourceType: "canvas",
      resourceId: id,
      projectId: canvas.project_id as string,
      after: result,
    });
    if (!result.ok) return reply.code(409).send(result);
    await sql`SELECT pg_notify('deepsonar_jobs', 'report_retry')`;
    return result;
  });

  app.post("/canvases/:id/report/refresh", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const result = await refreshTaskReport(id);
    await audit(req, {
      action: "report.refresh",
      resourceType: "canvas",
      resourceId: id,
      projectId: canvas.project_id as string,
      after: result,
    });
    if (!result.ok) return reply.code(409).send(result);
    if (result.report_id) await sql`SELECT pg_notify('deepsonar_jobs', 'report_refresh')`;
    return result;
  });
}
