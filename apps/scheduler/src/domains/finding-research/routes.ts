import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { audit } from "../../audit.js";
import { sql } from "../../db.js";
import { isUuid } from "../../project-scope.js";
import { reclusterProjectFindings } from "./recluster.js";

const ReclusterBody = z
  .object({
    dry_run: z.boolean().default(true),
    include_singletons: z.boolean().default(false),
  })
  .strict();

export function registerFindingResearchRoutes(app: FastifyInstance): void {
  app.get("/canvases/:id/finding-research", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid canvas id", error_code: "INVALID_ID" });
    }
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
    const [runs, clusters] = await Promise.all([
      sql`
        SELECT id, kind, status, batch_limit, model, prompt_revision, input_json, result_json,
               error, created_at, finished_at
        FROM finding_research_runs
        WHERE canvas_id = ${id}
        ORDER BY created_at DESC
        LIMIT 50`,
      sql`
        SELECT c.id, c.canonical_finding_id, c.created_at, c.updated_at,
               f.title AS canonical_title, f.verify_status, f.severity
        FROM finding_dedupe_clusters c
        JOIN findings f ON f.id = c.canonical_finding_id
        -- 只返回本画布成员真正用到的组：组由别的画布创建也要能看到（项目作用域，见 #1294），
        -- 但本项目里与本画布无关的组不返回，避免带出别的任务的知识与标题。
        WHERE c.project_id = ${canvas.project_id}
          AND c.id IN (
            SELECT dedupe_cluster_id FROM finding_research
            WHERE canvas_id = ${id} AND dedupe_cluster_id IS NOT NULL
          )
        ORDER BY c.updated_at DESC`,
    ]);
    const members = clusters.length === 0
      ? []
      : await sql`
          SELECT r.finding_id, r.dedupe_cluster_id, r.canonical_finding_id, r.is_canonical,
                 r.dedupe_reason, r.priority_score, r.priority_reason, r.priority_model,
                 r.priority_prompt_revision, r.last_run_id, f.title, f.verify_status, f.severity
          FROM finding_research r
          JOIN findings f ON f.id = r.finding_id
          -- 成员按各自所属画布读取：去重组可能由别的画布创建（项目作用域，见 #1294）。
          WHERE r.canvas_id = ${id}
          ORDER BY r.is_canonical DESC, r.priority_score DESC NULLS LAST, f.created_at`;
    return {
      canvas_id: id,
      project_id: canvas.project_id,
      runs,
      clusters,
      members,
    };
  });

  app.post("/projects/:id/finding-research/recluster", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project id", error_code: "INVALID_ID" });
    }
    const parsed = ReclusterBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid recluster request body",
        error_code: "INVALID_RECLUSTER_BODY",
      });
    }
    const [project] = await sql`SELECT id FROM projects WHERE id = ${id}`;
    if (!project) {
      return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
    }
    const report = await reclusterProjectFindings(sql, {
      projectId: id,
      dryRun: parsed.data.dry_run,
      includeSingletons: parsed.data.include_singletons,
    });
    if (!parsed.data.dry_run && report.status === "succeeded") {
      await audit(req, {
        action: "finding_research.recluster",
        projectId: id,
        resourceType: "project",
        resourceId: id,
        after: {
          run_id: report.run_id,
          prompt_revision: report.prompt_revision,
          summary: report.summary,
        },
      });
    }
    return report;
  });
}
