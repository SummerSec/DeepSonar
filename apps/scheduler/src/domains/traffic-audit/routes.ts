import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { sql } from "../../db.js";
import { DatabaseConflictExhaustedError } from "../../db-conflict-retry.js";
import { isUuid, PROJECT_MISMATCH, projectScopeAllows } from "../../project-scope.js";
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
  type IngestTrafficRecordInput,
} from "./contract.js";
import { addonLineToIngest } from "./capture-ingest.js";
import {
  applyIdempotentShipperDropTotal,
  beginTrafficAuditIngestRequest,
  markTrafficAuditAttemptAttached,
  recordLegacyShipperDropDelta,
  registerTrafficAuditUploadedBlob,
  verifyTrafficAuditIngestToken,
} from "./ingest-auth.js";
import {
  deleteTrafficEvidence,
  getProjectTrafficAuditPolicy,
  getTrafficEvidenceDetail,
  ingestTrafficRecordsBatch,
  openTrafficEvidenceDownload,
  purgeExpiredTrafficEvidence,
  putTrafficBodyBlobStream,
  queryTrafficEvidence,
  queryTrafficFacets,
  readTrafficEvidenceRaw,
  recordTrafficCaptureAlert,
  upsertProjectTrafficAuditPolicy,
  type TrafficDownloadPart,
  type TrafficQueryFilters,
} from "./store.js";
import {
  SURFACE_TRAFFIC_MAX_LIMIT,
  queryCanvasSurfaceTraffic,
} from "./surface-traffic-store.js";

type TrafficQueryParams = {
  project_id?: string | string[];
  project_ids?: string | string[];
  canvas_id?: string | string[];
  canvas_ids?: string | string[];
  job_id?: string | string[];
  job_ids?: string | string[];
  attempt_id?: string | string[];
  attempt_ids?: string | string[];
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
  cursor?: string;
  include_facets?: string;
  include_total?: string;
};

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function parseBoolParam(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return undefined;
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

const MAX_SCOPE_IDS = 100;

function parseScopeIdList(
  single: string | string[] | undefined,
  multi: string | string[] | undefined,
  validator: (value: string) => boolean,
): { ok: true; ids: string[] } | { ok: false } {
  const seen = new Set<string>();
  const ids: string[] = [];
  const ingest = (raw: string | string[] | undefined): boolean => {
    if (raw === undefined) return true;
    const chunks = Array.isArray(raw) ? raw : [raw];
    for (const chunk of chunks) {
      if (chunk.length > 4000) return false;
      for (const piece of chunk.split(",")) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        if (!validator(trimmed)) return false;
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          ids.push(trimmed);
          if (ids.length > MAX_SCOPE_IDS) return false;
        }
      }
    }
    return true;
  };
  if (!ingest(single) || !ingest(multi)) return { ok: false };
  return { ok: true, ids };
}

function buildBurpQueryFields(
  q: TrafficQueryParams,
  jobIds: string[],
  attemptIds: string[],
): Partial<TrafficQueryFilters> {
  const historyTab = q.history_tab && (BURP_HISTORY_TABS as readonly string[]).includes(q.history_tab)
    ? (q.history_tab as BurpHistoryTab)
    : undefined;
  const sortDir = parseTrafficSortDir(q.sort_dir);
  if (!sortDir) {
    throw new InvalidTrafficFilterError("INVALID_SORT_DIR", 'sort_dir must be "asc" or "desc"');
  }
  const cursor = q.cursor?.trim() || undefined;
  if (cursor && q.offset !== undefined && q.offset.trim() !== "") {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "cursor and offset cannot be combined");
  }
  return {
    jobIds: jobIds.length > 0 ? jobIds : undefined,
    attemptIds: attemptIds.length > 0 ? attemptIds : undefined,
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
    cursor,
    includeFacets: parseBoolParam(q.include_facets),
    includeTotal: parseBoolParam(q.include_total),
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

async function runFacetsOrReplyError(reply: FastifyReply, buildFilters: () => TrafficQueryFilters) {
  try {
    return await queryTrafficFacets(buildFilters());
  } catch (error) {
    if (error instanceof InvalidTrafficFilterError) {
      return reply.code(error.statusCode).send({ error: error.message, error_code: error.code });
    }
    throw error;
  }
}

/** canvases.id is text, not uuid. Reject empty-looking junk but do not require UUID shape. */
function isValidCanvasId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && !/[\u0000/\\]/.test(value);
}

const TRANSIENT_PG_CODES = new Set(["57014", "53300", "53200", "53100", "57P01", "57P02", "57P03"]);
const TRANSIENT_IO_CODES = new Set([
  "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED", "EPIPE",
  "EBUSY", "EMFILE", "ENFILE", "ENOSPC", "EIO",
]);

function extractPgCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string" && /^[0-9A-Z]{5}$/.test(direct)) {
    return TRANSIENT_IO_CODES.has(direct) ? null : direct;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string" && /^[0-9A-Z]{5}$/.test(nested)) {
      return TRANSIENT_IO_CODES.has(nested) ? null : nested;
    }
  }
  return null;
}

function extractNodeErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string" && nested.length > 0) return nested;
  }
  return null;
}

export interface ClassifiedTrafficIngestError {
  status: 400 | 410 | 500 | 503;
  code: string;
  message: string;
  pgCode: string | null;
  errName: string;
}

/** 统一归类流量审计写入错误，避免将底层 SQL/存储明细透出，并区分可重试故障与永久坏记录。 */
export function classifyTrafficIngestError(error: unknown): ClassifiedTrafficIngestError {
  const errName = error instanceof Error ? error.name : typeof error;
  const ioCode = extractNodeErrorCode(error);
  const pgCode = extractPgCode(error);
  if (error instanceof Error && error.message.startsWith("traffic_body_blob_")) {
    return { status: 400, code: "INVALID_BODY_BLOB_REF", message: error.message, pgCode, errName };
  }
  if (error instanceof DatabaseConflictExhaustedError) {
    return {
      status: 503,
      code: "TRAFFIC_INGEST_DB_CONFLICT",
      message: "traffic audit ingest temporarily conflicted; retry later",
      pgCode,
      errName,
    };
  }
  if (
    (ioCode && (TRANSIENT_IO_CODES.has(ioCode) || ioCode.startsWith("UND_ERR_")))
    || errName === "TimeoutError"
    || errName === "AbortError"
    || errName === "NetworkError"
  ) {
    return {
      status: 503,
      code: "TRAFFIC_INGEST_STORAGE_UNAVAILABLE",
      message: "traffic audit blob storage temporarily unavailable; retry later",
      pgCode: null,
      errName,
    };
  }
  if (pgCode) {
    if (TRANSIENT_PG_CODES.has(pgCode) || pgCode.startsWith("08")) {
      return {
        status: 503,
        code: "TRAFFIC_INGEST_DB_UNAVAILABLE",
        message: "traffic audit database temporarily unavailable; retry later",
        pgCode,
        errName,
      };
    }
    if (pgCode === "23503") {
      return {
        status: 410,
        code: "TRAFFIC_INGEST_ATTEMPT_GONE",
        message: "traffic audit target attempt no longer exists",
        pgCode,
        errName,
      };
    }
    return {
      status: 500,
      code: "TRAFFIC_INGEST_PG_ERROR",
      message: "traffic audit database write failed",
      pgCode,
      errName,
    };
  }
  return {
    status: 500,
    code: "TRAFFIC_INGEST_INTERNAL_ERROR",
    message: "traffic audit ingest failed",
    pgCode,
    errName,
  };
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

  app.get("/canvases/:id/surface-traffic", async (req, reply) => {
    const { id: canvasId } = req.params as { id: string };
    const q = (req.query ?? {}) as { limit?: string };
    let limit: number | undefined;
    if (q.limit !== undefined && q.limit !== "") {
      if (!/^\d+$/.test(String(q.limit).trim())) {
        return reply.code(400).send({ error: "invalid limit", error_code: "INVALID_QUERY" });
      }
      const parsed = Number(q.limit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > SURFACE_TRAFFIC_MAX_LIMIT) {
        return reply.code(400).send({ error: "limit out of range", error_code: "INVALID_QUERY" });
      }
      limit = parsed;
    }
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
    const projectId = String(canvas.project_id);
    if (!projectScopeAllows(req.actor?.projectId, projectId)) {
      return reply.code(403).send({ error: "canvas project mismatch", error_code: PROJECT_MISMATCH });
    }
    return queryCanvasSurfaceTraffic(canvasId, projectId, { limit });
  });

  const handleCanvasTraffic = async (req: { params: unknown; query?: unknown; actor?: { projectId?: string | null } }, reply: FastifyReply, facetsOnly: boolean) => {
    const { id: canvasId } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
    const q = (req.query ?? {}) as TrafficQueryParams;
    const jobScope = parseScopeIdList(q.job_id, q.job_ids, isUuid);
    const attemptScope = parseScopeIdList(q.attempt_id, q.attempt_ids, isUuid);
    if (!jobScope.ok || !attemptScope.ok) {
      return reply.code(400).send({ error: "invalid filter uuid", error_code: "INVALID_ID" });
    }
    const projectId = String(canvas.project_id);
    const build = (): TrafficQueryFilters => ({
      actorProjectId: req.actor?.projectId,
      lockedProjectId: projectId,
      lockedCanvasId: canvasId,
      projectId,
      canvasId,
      ...buildBurpQueryFields(q, jobScope.ids, attemptScope.ids),
    });
    return facetsOnly ? runFacetsOrReplyError(reply, build) : runQueryOrReplyError(reply, build);
  };

  app.get("/canvases/:id/traffic", (req, reply) => handleCanvasTraffic(req, reply, false));
  app.get("/canvases/:id/traffic/facets", (req, reply) => handleCanvasTraffic(req, reply, true));

  const handleProjectTraffic = async (req: { params: unknown; query?: unknown; actor?: { projectId?: string | null } }, reply: FastifyReply, facetsOnly: boolean) => {
    const { id: projectId } = req.params as { id: string };
    const [project] = await sql`SELECT id FROM projects WHERE id = ${projectId}`;
    if (!project) return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
    const q = (req.query ?? {}) as TrafficQueryParams;
    const canvasScope = parseScopeIdList(q.canvas_id, q.canvas_ids, isValidCanvasId);
    const jobScope = parseScopeIdList(q.job_id, q.job_ids, isUuid);
    const attemptScope = parseScopeIdList(q.attempt_id, q.attempt_ids, isUuid);
    if (!canvasScope.ok || !jobScope.ok || !attemptScope.ok) {
      return reply.code(400).send({ error: "invalid filter id", error_code: "INVALID_ID" });
    }
    if (canvasScope.ids.length > 0) {
      const canvases = await sql`SELECT id, project_id FROM canvases WHERE id = ANY(${canvasScope.ids}::text[])`;
      if (canvases.some((canvas) => String(canvas.project_id) !== projectId)) {
        return reply.code(403).send({ error: "canvas project mismatch", error_code: PROJECT_MISMATCH });
      }
      if (canvases.length !== canvasScope.ids.length) {
        return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
      }
    }
    const build = (): TrafficQueryFilters => ({
      actorProjectId: req.actor?.projectId,
      lockedProjectId: projectId,
      projectId,
      canvasIds: canvasScope.ids.length > 0 ? canvasScope.ids : undefined,
      ...buildBurpQueryFields(q, jobScope.ids, attemptScope.ids),
    });
    return facetsOnly ? runFacetsOrReplyError(reply, build) : runQueryOrReplyError(reply, build);
  };

  app.get("/projects/:id/traffic", (req, reply) => handleProjectTraffic(req, reply, false));
  app.get("/projects/:id/traffic/facets", (req, reply) => handleProjectTraffic(req, reply, true));

  const handleGlobalTraffic = async (req: { query?: unknown; actor?: { projectId?: string | null } }, reply: FastifyReply, facetsOnly: boolean) => {
    const q = (req.query ?? {}) as TrafficQueryParams;
    const projectScope = parseScopeIdList(q.project_id, q.project_ids, isUuid);
    const canvasScope = parseScopeIdList(q.canvas_id, q.canvas_ids, isValidCanvasId);
    const jobScope = parseScopeIdList(q.job_id, q.job_ids, isUuid);
    const attemptScope = parseScopeIdList(q.attempt_id, q.attempt_ids, isUuid);
    if (!projectScope.ok || !canvasScope.ok || !jobScope.ok || !attemptScope.ok) {
      return reply.code(400).send({ error: "invalid filter id", error_code: "INVALID_ID" });
    }
    const actorProjectId = req.actor?.projectId;
    if (projectScope.ids.some((id) => !projectScopeAllows(actorProjectId, id))) {
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    const effectiveProjectIds = actorProjectId
      ? [actorProjectId]
      : (projectScope.ids.length > 0 ? projectScope.ids : undefined);
    if (canvasScope.ids.length > 0) {
      const canvases = await sql`SELECT id, project_id FROM canvases WHERE id = ANY(${canvasScope.ids}::text[])`;
      const allowedProjects = effectiveProjectIds
        ? new Set(effectiveProjectIds.map((id) => id.toLowerCase()))
        : null;
      if (canvases.some((canvas) => {
        const pid = String(canvas.project_id).toLowerCase();
        if (!projectScopeAllows(actorProjectId, pid)) return true;
        if (allowedProjects && !allowedProjects.has(pid)) return true;
        return false;
      })) {
        return reply.code(403).send({ error: "canvas project mismatch", error_code: PROJECT_MISMATCH });
      }
      if (canvases.length !== canvasScope.ids.length) {
        return reply.code(404).send({ error: "canvas not found", error_code: "NOT_FOUND" });
      }
    }
    const build = (): TrafficQueryFilters => ({
      actorProjectId,
      projectIds: effectiveProjectIds,
      canvasIds: canvasScope.ids.length > 0 ? canvasScope.ids : undefined,
      ...buildBurpQueryFields(q, jobScope.ids, attemptScope.ids),
    });
    return facetsOnly ? runFacetsOrReplyError(reply, build) : runQueryOrReplyError(reply, build);
  };

  app.get("/traffic-audit", (req, reply) => handleGlobalTraffic(req, reply, false));
  app.get("/traffic-audit/facets", (req, reply) => handleGlobalTraffic(req, reply, true));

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

  app.get("/traffic-audit/:id/download", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid traffic evidence id", error_code: "INVALID_ID" });
    const rawPart = String(((req.query ?? {}) as { part?: string }).part ?? "envelope").trim().toLowerCase();
    if (rawPart !== "envelope" && rawPart !== "request" && rawPart !== "response") {
      return reply.code(400).send({ error: "invalid download part", error_code: "INVALID_QUERY" });
    }
    const controller = new AbortController();
    req.raw.once("close", () => controller.abort());
    const result = await openTrafficEvidenceDownload(
      id,
      req.actor?.projectId,
      rawPart as TrafficDownloadPart,
      controller.signal,
    );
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
    reply.header("content-type", result.contentType);
    reply.header("content-disposition", `attachment; filename="${result.filename}"`);
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    if (result.contentLength !== undefined) {
      reply.header("content-length", String(result.contentLength));
    }
    return reply.send(Readable.from(result.stream));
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
  void app.register(async (rateLimited) => {
    await rateLimited.register(rateLimit, { global: false });
    rateLimited.post(
      "/internal/traffic-audit/v1/attempts/:attemptId/attach",
      { config: { rateLimit: { max: 3_000, timeWindow: "1 minute" } } },
      async (req, reply) => {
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
  });

  /**
   * Internal sidecar-only streaming raw body blob upload endpoint.
   * Streams arbitrarily large request/response bodies directly into CAS BlobStore with O(1) RAM.
   */
  void app.register(async (blobApp) => {
    await blobApp.register(rateLimit, { global: false });
    blobApp.removeAllContentTypeParsers();
    blobApp.addContentTypeParser("*", (_req, payload, done) => {
      done(null, payload);
    });
    blobApp.post(
      "/internal/traffic-audit/v1/attempts/:attemptId/blobs",
      { config: { rateLimit: { max: 3_000, timeWindow: "1 minute" } } },
      async (req, reply) => {
      const { attemptId } = req.params as { attemptId: string };
      if (!isUuid(attemptId)) {
        return reply.code(400).send({ error: "invalid attempt id", error_code: "INVALID_ID" });
      }
      const lease = verifyTrafficAuditIngestToken(attemptId, req.headers.authorization);
      if (!lease) {
        return reply.code(401).send({ error: "invalid or expired traffic audit ingest token", error_code: "INVALID_INGEST_TOKEN" });
      }
      const endInFlight = beginTrafficAuditIngestRequest(attemptId);
      try {
        const contentTypeHeader = req.headers["x-traffic-content-type"] ?? req.headers["content-type"];
        const contentType = typeof contentTypeHeader === "string" && contentTypeHeader.trim()
          ? contentTypeHeader.split(";")[0]!.trim().slice(0, 160)
          : "application/octet-stream";
        const bodyStream = req.body as AsyncIterable<Uint8Array> | Buffer | undefined;
        const iterable: AsyncIterable<Uint8Array> = Buffer.isBuffer(bodyStream)
          ? (async function* () { yield bodyStream; })()
          : (bodyStream ?? (async function* () {})());
        const stored = await putTrafficBodyBlobStream(
          lease.projectId,
          lease.attemptId,
          iterable,
          { contentType },
        );
        markTrafficAuditAttemptAttached(attemptId);
        registerTrafficAuditUploadedBlob(attemptId, {
          blobKey: stored.blobKey,
          sha256: stored.sha256,
          bytes: stored.bytes,
          contentType,
        });
        return {
          ok: true,
          attempt_id: attemptId,
          blob_key: stored.blobKey,
          sha256: stored.sha256,
          bytes: stored.bytes,
          content_type: contentType,
        };
      } catch (error) {
        const classified = classifyTrafficIngestError(error);
        req.log.error(
          { attemptId, seqRange: null, pgCode: classified.pgCode, errName: classified.errName, errorCode: classified.code },
          "traffic audit blob upload failed",
        );
        return reply.code(classified.status).send({ error: classified.message, error_code: classified.code });
      } finally {
        endInFlight();
      }
    });
  });

  /**
   * Internal sidecar-only batch ingest endpoint (#1484 Phase 2).
   * Scope (project/canvas/job/attempt) is forced from the verified Attempt lease, never trusted from body.
   */
  void app.register(async (rateLimited) => {
    await rateLimited.register(rateLimit, { global: false });
    rateLimited.post(
      "/internal/traffic-audit/v1/attempts/:attemptId/ingest",
      { bodyLimit: TRAFFIC_AUDIT_INGEST_BODY_LIMIT_BYTES, config: { rateLimit: { max: 3_000, timeWindow: "1 minute" } } },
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
    const endInFlight = beginTrafficAuditIngestRequest(attemptId);
    try {
      const scope = {
        projectId: lease.projectId,
        canvasId: lease.canvasId,
        jobId: lease.jobId,
        attemptId: lease.attemptId,
      };
      const validRecords: IngestTrafficRecordInput[] = [];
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
        validRecords.push(recordInput);
      }

      let batchResult: Awaited<ReturnType<typeof ingestTrafficRecordsBatch>>;
      try {
        batchResult = await ingestTrafficRecordsBatch(validRecords);
      } catch (error) {
        const classified = classifyTrafficIngestError(error);
        if (classified.status !== 400) {
          const seqs = validRecords.map((r) => r.seq);
          const seqRange = seqs.length > 0 ? `${Math.min(...seqs)}..${Math.max(...seqs)}` : null;
          req.log.error(
            { attemptId, seqRange, pgCode: classified.pgCode, errName: classified.errName, errorCode: classified.code },
            "traffic audit batch ingest failed",
          );
        }
        return reply.code(classified.status).send({ error: classified.message, error_code: classified.code });
      }

      if (batchResult.conflict) {
        markTrafficAuditAttemptAttached(attemptId, batchResult.ingested);
        return reply.code(409).send({
          error: batchResult.conflict.message,
          error_code: batchResult.conflict.errorCode,
          seq: batchResult.conflict.seq,
          mismatched_fields: batchResult.conflict.mismatchedFields,
          ingested: batchResult.ingested,
          duplicates: batchResult.duplicates,
          degraded_duplicates: batchResult.degradedDuplicates,
          skipped,
        });
      }

      const { ingested, duplicates, degradedDuplicates } = batchResult;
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
    } finally {
      endInFlight();
    }
    });
  });
}
