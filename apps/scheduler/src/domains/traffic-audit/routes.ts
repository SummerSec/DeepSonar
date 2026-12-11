import type { FastifyInstance } from "fastify";
import { sql } from "../../db.js";
import { isUuid, PROJECT_MISMATCH, resolveActorProjectId } from "../../project-scope.js";
import { TrafficAuditPolicyPatchSchema, TrafficDeleteBodySchema } from "./contract.js";
import {
  deleteTrafficEvidence,
  getProjectTrafficAuditPolicy,
  getTrafficEvidenceDetail,
  purgeExpiredTrafficEvidence,
  queryTrafficEvidence,
  readTrafficEvidenceRaw,
  upsertProjectTrafficAuditPolicy,
} from "./store.js";

type TrafficQueryParams = {
  project_id?: string;
  canvas_id?: string;
  job_id?: string;
  attempt_id?: string;
  agent_instance_id?: string;
  attribution_status?: string;
  traffic_class?: string;
  protocol?: string;
  capture_status?: string;
  target_host?: string;
  proxy_or_egress_ip?: string;
  q?: string;
  from?: string;
  to?: string;
  limit?: string;
  offset?: string;
};

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function validateOptionalUuid(value: string | undefined): boolean {
  return value === undefined || value === "" || isUuid(value);
}

export function registerTrafficAuditRoutes(app: FastifyInstance): void {
  app.get("/projects/:id/traffic-audit-policy", async (req, reply) => {
    const { id } = req.params as { id: string };
    const policy = await getProjectTrafficAuditPolicy(id);
    if (!policy) return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
    return policy;
  });

  app.patch("/projects/:id/traffic-audit-policy", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = TrafficAuditPolicyPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid traffic audit policy",
        error_code: "INVALID_INPUT",
        details: parsed.error.issues,
      });
    }
    try {
      const updated = await upsertProjectTrafficAuditPolicy(
        id,
        parsed.data,
        req.actor?.name ?? "anonymous",
        req,
      );
      if (!updated) return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
      return updated;
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 400) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : "invalid traffic audit policy",
          error_code: (error as { code?: string }).code ?? "INVALID_INPUT",
        });
      }
      throw error;
    }
  });

  app.get("/canvases/:id/traffic", async (req, reply) => {
    const { id: canvasId } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
    const q = (req.query ?? {}) as TrafficQueryParams;
    if (!validateOptionalUuid(q.job_id) || !validateOptionalUuid(q.attempt_id)) {
      return reply.code(400).send({ error: "invalid filter uuid", error_code: "INVALID_ID" });
    }
    return queryTrafficEvidence({
      actorProjectId: req.actor?.projectId,
      projectId: String(canvas.project_id),
      canvasId,
      jobId: q.job_id || undefined,
      attemptId: q.attempt_id || undefined,
      agentInstanceId: q.agent_instance_id || undefined,
      attributionStatus: q.attribution_status || undefined,
      trafficClass: q.traffic_class || undefined,
      protocol: q.protocol || undefined,
      captureStatus: q.capture_status || undefined,
      targetHost: q.target_host || undefined,
      proxyOrEgressIp: q.proxy_or_egress_ip || undefined,
      q: q.q || undefined,
      from: q.from || undefined,
      to: q.to || undefined,
      limit: parseOptionalInt(q.limit),
      offset: parseOptionalInt(q.offset),
    });
  });

  app.get("/projects/:id/traffic", async (req, reply) => {
    const { id: projectId } = req.params as { id: string };
    const [project] = await sql`SELECT id FROM projects WHERE id = ${projectId}`;
    if (!project) return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
    const q = (req.query ?? {}) as TrafficQueryParams;
    if (!validateOptionalUuid(q.canvas_id) || !validateOptionalUuid(q.job_id) || !validateOptionalUuid(q.attempt_id)) {
      return reply.code(400).send({ error: "invalid filter uuid", error_code: "INVALID_ID" });
    }
    if (q.canvas_id) {
      const [canvas] = await sql`SELECT project_id FROM canvases WHERE id = ${q.canvas_id}`;
      if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
      if (String(canvas.project_id) !== projectId) {
        return reply.code(403).send({ error: "canvas project mismatch", error_code: PROJECT_MISMATCH });
      }
    }
    return queryTrafficEvidence({
      actorProjectId: req.actor?.projectId,
      projectId,
      canvasId: q.canvas_id || undefined,
      jobId: q.job_id || undefined,
      attemptId: q.attempt_id || undefined,
      agentInstanceId: q.agent_instance_id || undefined,
      attributionStatus: q.attribution_status || undefined,
      trafficClass: q.traffic_class || undefined,
      protocol: q.protocol || undefined,
      captureStatus: q.capture_status || undefined,
      targetHost: q.target_host || undefined,
      proxyOrEgressIp: q.proxy_or_egress_ip || undefined,
      q: q.q || undefined,
      from: q.from || undefined,
      to: q.to || undefined,
      limit: parseOptionalInt(q.limit),
      offset: parseOptionalInt(q.offset),
    });
  });

  app.get("/traffic-audit", async (req, reply) => {
    const q = (req.query ?? {}) as TrafficQueryParams;
    if (
      !validateOptionalUuid(q.project_id)
      || !validateOptionalUuid(q.canvas_id)
      || !validateOptionalUuid(q.job_id)
      || !validateOptionalUuid(q.attempt_id)
    ) {
      return reply.code(400).send({ error: "invalid filter uuid", error_code: "INVALID_ID" });
    }
    const resolved = resolveActorProjectId(req.actor?.projectId, q.project_id || undefined);
    if (!resolved.ok) {
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    if (q.canvas_id) {
      const [canvas] = await sql`SELECT project_id FROM canvases WHERE id = ${q.canvas_id}`;
      if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
      if (resolved.projectId && String(canvas.project_id) !== resolved.projectId) {
        return reply.code(403).send({ error: "canvas project mismatch", error_code: PROJECT_MISMATCH });
      }
    }
    return queryTrafficEvidence({
      actorProjectId: req.actor?.projectId,
      projectId: resolved.projectId ?? undefined,
      canvasId: q.canvas_id || undefined,
      jobId: q.job_id || undefined,
      attemptId: q.attempt_id || undefined,
      agentInstanceId: q.agent_instance_id || undefined,
      attributionStatus: q.attribution_status || undefined,
      trafficClass: q.traffic_class || undefined,
      protocol: q.protocol || undefined,
      captureStatus: q.capture_status || undefined,
      targetHost: q.target_host || undefined,
      proxyOrEgressIp: q.proxy_or_egress_ip || undefined,
      q: q.q || undefined,
      from: q.from || undefined,
      to: q.to || undefined,
      limit: parseOptionalInt(q.limit),
      offset: parseOptionalInt(q.offset),
    });
  });

  app.get("/traffic-audit/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid traffic evidence id", error_code: "INVALID_ID" });
    const result = await getTrafficEvidenceDetail(id, req.actor?.projectId);
    if (result.status === "not_found") return reply.code(404).send({ error: "traffic evidence not found", error_code: "NOT_FOUND" });
    if (result.status === "forbidden") return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    return result.record;
  });

  app.get("/traffic-audit/:id/raw", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid traffic evidence id", error_code: "INVALID_ID" });
    const result = await readTrafficEvidenceRaw(id, req.actor?.projectId);
    if (result.status !== "ok") {
      if (result.status === "not_found") return reply.code(404).send({ error: "traffic evidence not found", error_code: "NOT_FOUND" });
      if (result.status === "forbidden") return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
      if (result.status === "expired") {
        return reply.code(410).send({ error: "traffic evidence expired", error_code: "TRAFFIC_EVIDENCE_EXPIRED", visibility: "expired" });
      }
      if (result.status === "deleted") {
        return reply.code(410).send({ error: "traffic evidence deleted", error_code: "TRAFFIC_EVIDENCE_DELETED", visibility: "deleted" });
      }
      if (result.status === "unavailable") {
        return reply.code(409).send({ error: "traffic evidence blob unavailable", error_code: "TRAFFIC_BLOB_UNAVAILABLE", visibility: "unavailable" });
      }
      return reply.code(404).send({ error: "metadata only record has no raw payload", error_code: "TRAFFIC_METADATA_ONLY", visibility: "metadata_only" });
    }
    return {
      id: result.record.id,
      project_id: result.record.project_id,
      canvas_id: result.record.canvas_id,
      job_id: result.record.job_id,
      attempt_id: result.record.attempt_id,
      capture_status: result.record.capture_status,
      visibility: "available",
      sha256: result.sha256,
      payload: result.payload,
    };
  });

  app.delete("/traffic-audit/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid traffic evidence id", error_code: "INVALID_ID" });
    const parsed = TrafficDeleteBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "deletion reason required", error_code: "INVALID_INPUT", details: parsed.error.issues });
    }
    const result = await deleteTrafficEvidence(id, req.actor?.projectId, req.actor?.name ?? "anonymous", parsed.data.reason, { req });
    if (result.status !== "ok") {
      if (result.status === "not_found") return reply.code(404).send({ error: "traffic evidence not found", error_code: "NOT_FOUND" });
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    return { id: result.record.id, capture_status: result.record.capture_status, blob_deleted: result.blobDeleted };
  });

  app.post("/traffic-audit/cleanup", async (req) => {
    const body = (req.body ?? {}) as { limit?: number };
    return purgeExpiredTrafficEvidence({
      limit: typeof body.limit === "number" ? body.limit : 200,
      actorId: req.actor?.name ?? "admin",
    });
  });
}
