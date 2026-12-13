import type { FastifyInstance, FastifyReply } from "fastify";
import { sql } from "../../db.js";
import { isUuid, PROJECT_MISMATCH, resolveActorProjectId } from "../../project-scope.js";
import {
  BURP_HISTORY_TABS,
  BURP_MIME_TYPES,
  BURP_SEARCH_LOCATIONS,
  BURP_STATUS_CLASSES,
  InvalidTrafficFilterError,
  type BurpHistoryTab,
  type BurpMimeType,
  type BurpSearchLocation,
  type BurpStatusClass,
} from "./burp-filter.js";
import {
  TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES,
  TrafficAuditAttachBodySchema,
  TrafficAuditIngestBatchBodySchema,
  TrafficAuditPolicyPatchSchema,
  TrafficDeleteBodySchema,
  parseTrafficSortDir,
} from "./contract.js";
import { addonLineToIngest } from "./capture-ingest.js";
import {
  applyIdempotentShipperDropTotal,
  markTrafficAuditAttemptAttached,
  recordLegacyShipperDropDelta,
  verifyTrafficAuditIngestToken,
} from "./ingest-auth.js";
import {
  TrafficAuditSeqConflictError,
  deleteTrafficEvidence,
  getProjectTrafficAuditPolicy,
  getTrafficEvidenceDetail,
  ingestTrafficRecordIdempotent,
  purgeExpiredTrafficEvidence,
  queryTrafficEvidence,
  readTrafficEvidenceRaw,
  recordTrafficCaptureAlert,
  upsertProjectTrafficAuditPolicy,
  type TrafficQueryFilters,
} from "./store.js";

type TrafficQueryParams = {
  project_id?: string;
  canvas_id?: string;
  job_id?: string;
  attempt_id?: string;
  agent_instance_id?: string;
  agent_instance_ids?: string;
  attribution_status?: string;
  traffic_class?: string;
  traffic_classes?: string;
  protocol?: string;
  protocols?: string;
  capture_status?: string;
  capture_statuses?: string;
  target_host?: string;
  target_hosts?: string;
  target_ips?: string;
  egress_ips?: string;
  proxy_or_egress_ip?: string;
  history_tab?: string;
  in_scope_only?: string;
  has_params?: string;
  methods?: string;
  status_classes?: string;
  mime_types?: string;
  show_extensions?: string;
  hide_extensions?: string;
  q?: string;
  search_in?: string;
  regex?: string;
  case_sensitive?: string;
  negative_search?: string;
  from?: string;
  to?: string;
  sort_dir?: string;
  limit?: string;
  offset?: string;
};

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function parseBoolParam(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  return raw === "true" || raw === "1";
}

function parseCsvParam(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const values = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return values.length > 0 ? values : undefined;
}

function parseEnumCsv<T extends string>(raw: string | undefined, allowed: readonly T[]): T[] | undefined {
  const values = parseCsvParam(raw);
  if (!values) return undefined;
  const set = new Set<string>(allowed);
  const filtered = values.filter((v): v is T => set.has(v));
  return filtered.length > 0 ? filtered : undefined;
}

function buildBurpQueryFields(q: TrafficQueryParams): Partial<TrafficQueryFilters> {
  const historyTab = q.history_tab && (BURP_HISTORY_TABS as readonly string[]).includes(q.history_tab)
    ? (q.history_tab as BurpHistoryTab)
    : undefined;
  const sortDir = parseTrafficSortDir(q.sort_dir);
  if (!sortDir) {
    throw new InvalidTrafficFilterError("INVALID_SORT_DIR", 'sort_dir must be "asc" or "desc"');
  }
  return {
    jobId: q.job_id || undefined,
    attemptId: q.attempt_id || undefined,
    agentInstanceId: q.agent_instance_id || undefined,
    agentInstanceIds: parseCsvParam(q.agent_instance_ids),
    attributionStatus: q.attribution_status || undefined,
    trafficClass: q.traffic_class || undefined,
    trafficClasses: parseCsvParam(q.traffic_classes),
    protocol: q.protocol || undefined,
    protocols: parseCsvParam(q.protocols),
    captureStatus: q.capture_status || undefined,
    captureStatuses: parseCsvParam(q.capture_statuses),
    targetHost: q.target_host || undefined,
    targetHosts: parseCsvParam(q.target_hosts),
    targetIps: parseCsvParam(q.target_ips),
    egressIps: parseCsvParam(q.egress_ips),
    proxyOrEgressIp: q.proxy_or_egress_ip || undefined,
    historyTab,
    inScopeOnly: parseBoolParam(q.in_scope_only),
    hasParams: parseBoolParam(q.has_params),
    methods: parseCsvParam(q.methods)?.map((m) => m.toUpperCase()),
    statusClasses: parseEnumCsv<BurpStatusClass>(q.status_classes, BURP_STATUS_CLASSES),
    mimeTypes: parseEnumCsv<BurpMimeType>(q.mime_types, BURP_MIME_TYPES),
    showExtensions: parseCsvParam(q.show_extensions),
    hideExtensions: parseCsvParam(q.hide_extensions),
    q: q.q || undefined,
    searchIn: parseEnumCsv<BurpSearchLocation>(q.search_in, BURP_SEARCH_LOCATIONS),
    regex: parseBoolParam(q.regex),
    caseSensitive: parseBoolParam(q.case_sensitive),
    negativeSearch: parseBoolParam(q.negative_search),
    from: q.from || undefined,
    to: q.to || undefined,
    sortDir,
    limit: parseOptionalInt(q.limit),
    offset: parseOptionalInt(q.offset),
  };
}

async function runQueryOrReplyError(reply: FastifyReply, buildFilters: () => TrafficQueryFilters) {
  try {
    return await queryTrafficEvidence(buildFilters());
  } catch (error) {
    if (error instanceof InvalidTrafficFilterError) {
      return reply.code(error.statusCode).send({ error: error.message, error_code: error.code });
    }
    throw error;
  }
}

function validateOptionalUuid(value: string | undefined): boolean {
  return value === undefined || value === "" || isUuid(value);
}

/** canvases.id is text, not uuid. Reject empty-looking junk but do not require UUID shape. */
function validateOptionalCanvasId(value: string | undefined): boolean {
  if (value === undefined || value === "") return true;
  return value.length <= 200 && !/[\u0000/\\]/.test(value);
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
    return runQueryOrReplyError(reply, () => ({
      actorProjectId: req.actor?.projectId,
      projectId: String(canvas.project_id),
      canvasId,
      ...buildBurpQueryFields(q),
    }));
  });

  app.get("/projects/:id/traffic", async (req, reply) => {
    const { id: projectId } = req.params as { id: string };
    const [project] = await sql`SELECT id FROM projects WHERE id = ${projectId}`;
    if (!project) return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
    const q = (req.query ?? {}) as TrafficQueryParams;
    if (!validateOptionalCanvasId(q.canvas_id) || !validateOptionalUuid(q.job_id) || !validateOptionalUuid(q.attempt_id)) {
      return reply.code(400).send({ error: "invalid filter id", error_code: "INVALID_ID" });
    }
    if (q.canvas_id) {
      const [canvas] = await sql`SELECT project_id FROM canvases WHERE id = ${q.canvas_id}`;
      if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
      if (String(canvas.project_id) !== projectId) {
        return reply.code(403).send({ error: "canvas project mismatch", error_code: PROJECT_MISMATCH });
      }
    }
    return runQueryOrReplyError(reply, () => ({
      actorProjectId: req.actor?.projectId,
      projectId,
      canvasId: q.canvas_id || undefined,
      ...buildBurpQueryFields(q),
    }));
  });

  app.get("/traffic-audit", async (req, reply) => {
    const q = (req.query ?? {}) as TrafficQueryParams;
    if (
      !validateOptionalUuid(q.project_id)
      || !validateOptionalCanvasId(q.canvas_id)
      || !validateOptionalUuid(q.job_id)
      || !validateOptionalUuid(q.attempt_id)
    ) {
      return reply.code(400).send({ error: "invalid filter id", error_code: "INVALID_ID" });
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
    return runQueryOrReplyError(reply, () => ({
      actorProjectId: req.actor?.projectId,
      projectId: resolved.projectId ?? undefined,
      canvasId: q.canvas_id || undefined,
      ...buildBurpQueryFields(q),
    }));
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

  app.post("/traffic-audit/cleanup", async (req, reply) => {
    // Project-scoped tokens must not sweep another project's blobs, even with admin scope.
    if (req.actor?.projectId) {
      return reply.code(403).send({
        error: "project-scoped token cannot purge platform traffic evidence",
        error_code: PROJECT_MISMATCH,
      });
    }
    const body = (req.body ?? {}) as { limit?: number };
    return purgeExpiredTrafficEvidence({
      limit: typeof body.limit === "number" ? body.limit : 200,
      actorId: req.actor?.name ?? "admin",
    });
  });

  /**
   * Internal sidecar-only handshake endpoint (#1484 Phase 2).
   * Authenticated strictly via the short-lived per-Attempt token delivered only to the egress sidecar.
   */
  app.post("/internal/traffic-audit/v1/attempts/:attemptId/attach", async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    if (!isUuid(attemptId)) {
      return reply.code(400).send({ error: "invalid attempt id", error_code: "INVALID_ID" });
    }
    const lease = verifyTrafficAuditIngestToken(attemptId, req.headers.authorization);
    if (!lease) {
      return reply.code(401).send({ error: "invalid or expired traffic audit ingest token", error_code: "INVALID_INGEST_TOKEN" });
    }
    const parsed = TrafficAuditAttachBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid attach payload",
        error_code: "INVALID_INPUT",
        details: parsed.error.issues,
      });
    }
    const updated = markTrafficAuditAttemptAttached(attemptId);
    return {
      ok: true,
      attempt_id: attemptId,
      attached: true,
      attached_at: updated?.attachedAt ?? new Date().toISOString(),
    };
  });

  /**
   * Internal sidecar-only batch ingest endpoint (#1484 Phase 2).
   * Scope (project/canvas/job/attempt) is forced from the verified Attempt lease, never trusted from body.
   */
  app.post(
    "/internal/traffic-audit/v1/attempts/:attemptId/ingest",
    { bodyLimit: TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES },
    async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    if (!isUuid(attemptId)) {
      return reply.code(400).send({ error: "invalid attempt id", error_code: "INVALID_ID" });
    }
    const lease = verifyTrafficAuditIngestToken(attemptId, req.headers.authorization);
    if (!lease) {
      return reply.code(401).send({ error: "invalid or expired traffic audit ingest token", error_code: "INVALID_INGEST_TOKEN" });
    }
    const parsed = TrafficAuditIngestBatchBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid ingest payload",
        error_code: "INVALID_INPUT",
        details: parsed.error.issues,
      });
    }
    const scope = {
      projectId: lease.projectId,
      canvasId: lease.canvasId,
      jobId: lease.jobId,
      attemptId: lease.attemptId,
    };
    let ingested = 0;
    let duplicates = 0;
    let degradedDuplicates = 0;
    let skipped = 0;
    for (const rawItem of parsed.data.records) {
      const recordInput = addonLineToIngest(rawItem, scope);
      if (!recordInput) {
        skipped += 1;
        continue;
      }
      if (!recordInput.agentInstanceId && lease.agentInstanceId) {
        recordInput.agentInstanceId = lease.agentInstanceId;
      }
      if ((!recordInput.agentRole || recordInput.agentRole === "unknown") && lease.agentRole) {
        recordInput.agentRole = lease.agentRole;
      }
      try {
        const result = await ingestTrafficRecordIdempotent(recordInput, { maxBytesPerAttempt: lease.maxBytes });
        if (result.outcome === "inserted") ingested += 1;
        else if (result.outcome === "degraded_duplicate") degradedDuplicates += 1;
        else duplicates += 1;
      } catch (error) {
        if (error instanceof TrafficAuditSeqConflictError) {
          markTrafficAuditAttemptAttached(attemptId, ingested);
          return reply.code(409).send({
            error: error.message,
            error_code: error.errorCode,
            seq: error.seq,
            mismatched_fields: error.mismatchedFields,
            ingested,
            duplicates,
            degraded_duplicates: degradedDuplicates,
            skipped,
          });
        }
        throw error;
      }
    }
    markTrafficAuditAttemptAttached(attemptId, ingested);
    let droppedRecorded = 0;
    if (parsed.data.dropped_total !== undefined) {
      const targetTotal = parsed.data.dropped_total;
      if (targetTotal > 0 || parsed.data.alert_code) {
        const applied = await applyIdempotentShipperDropTotal(
          attemptId,
          targetTotal,
          async (effectiveDelta, previousTotal) => {
            const shouldRecordAlert = effectiveDelta > 0
              || (Boolean(parsed.data.alert_code)
                && (targetTotal === 0 || parsed.data.alert_code !== "shipper_dropped" || previousTotal === 0));
            if (!shouldRecordAlert) return;
            await recordTrafficCaptureAlert({
              jobId: lease.jobId,
              attemptId: lease.attemptId,
              status: parsed.data.session_status ?? "incomplete",
              alertCode: parsed.data.alert_code ?? "shipper_dropped",
              alertMessage: parsed.data.alert_message ?? `sidecar dropped ${effectiveDelta} traffic record(s)`,
              recordsDroppedDelta: effectiveDelta,
            });
          },
        );
        droppedRecorded = applied.effectiveDelta;
      }
    } else if ((parsed.data.dropped_delta && parsed.data.dropped_delta > 0) || parsed.data.alert_code) {
      const legacyDelta = parsed.data.dropped_delta ?? 0;
      await recordLegacyShipperDropDelta(attemptId, legacyDelta, async () => {
        await recordTrafficCaptureAlert({
          jobId: lease.jobId,
          attemptId: lease.attemptId,
          status: parsed.data.session_status ?? "incomplete",
          alertCode: parsed.data.alert_code ?? "shipper_dropped",
          alertMessage: parsed.data.alert_message ?? `sidecar dropped ${legacyDelta} traffic record(s)`,
          recordsDroppedDelta: legacyDelta,
        });
      });
      droppedRecorded = legacyDelta;
    }
    return {
      ok: true,
      attempt_id: attemptId,
      ingested,
      duplicates,
      degraded_duplicates: degradedDuplicates,
      skipped,
      dropped_recorded: droppedRecorded,
    };
  });
}
