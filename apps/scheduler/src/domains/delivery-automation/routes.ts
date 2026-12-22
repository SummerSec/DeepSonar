/**
 * HTTP routes for strictly read-only baseline delivery summaries (#1689 Phase 2).
 */

import type { FastifyInstance } from "fastify";
import { actorHasScope, type Actor } from "../../auth.js";
import { sql } from "../../db.js";
import { PROJECT_MISMATCH, isUuid } from "../../project-scope.js";
import { readDeliverySummary, type DeliverySummarySourcePermissions } from "./summary-store.js";

function summaryPermissionsForActor(actor: Actor | undefined): DeliverySummarySourcePermissions {
  if (!actor) {
    return {
      canReadProjects: false,
      canReadAssets: false,
      canReadFindings: false,
      canReadPlatformClaims: false,
      canReadPlatformAdmin: false,
    };
  }
  const isProjectScoped = Boolean(actor.projectId);
  return {
    canReadProjects: actorHasScope(actor, "projects:read"),
    canReadAssets: actorHasScope(actor, "assets:read"),
    canReadFindings: actorHasScope(actor, "findings:read"),
    canReadPlatformClaims: !isProjectScoped && actorHasScope(actor, "tasks:read"),
    canReadPlatformAdmin: !isProjectScoped && actorHasScope(actor, "admin"),
  };
}

export function registerDeliveryAutomationRoutes(app: FastifyInstance): void {
  // ---------- Phase 2: Read-Only Delivery Summary & Shared Blocker Aggregation ----------
  app.get("/projects/:id/delivery-summary", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    const query = (req.query ?? {}) as {
      delivery_batch?: string;
      baseline_status?: string;
      delivery_verdict?: string;
      search?: string;
      limit?: string;
    };
    const [project] = await sql`SELECT id FROM projects WHERE id = ${id}::uuid`;
    if (!project) return reply.code(404).send({ error: "project not found" });

    const res = await readDeliverySummary(sql, {
      actorProjectId: req.actor?.projectId ?? null,
      actorPermissions: summaryPermissionsForActor(req.actor),
      requestedProjectId: id,
      deliveryBatch: query.delivery_batch ?? null,
      baselineStatus: query.baseline_status ?? null,
      deliveryVerdict: query.delivery_verdict ?? null,
      search: query.search ?? null,
      limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
    });
    if (!res.ok) {
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    return res.summary;
  });

  app.get("/delivery-summary", async (req, reply) => {
    const query = (req.query ?? {}) as {
      project_id?: string;
      delivery_batch?: string;
      baseline_status?: string;
      delivery_verdict?: string;
      search?: string;
      limit?: string;
    };
    if (query.project_id && !isUuid(query.project_id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const res = await readDeliverySummary(sql, {
      actorProjectId: req.actor?.projectId ?? null,
      actorPermissions: summaryPermissionsForActor(req.actor),
      requestedProjectId: query.project_id ?? null,
      deliveryBatch: query.delivery_batch ?? null,
      baselineStatus: query.baseline_status ?? null,
      deliveryVerdict: query.delivery_verdict ?? null,
      search: query.search ?? null,
      limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
    });
    if (!res.ok) {
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    return res.summary;
  });
}
