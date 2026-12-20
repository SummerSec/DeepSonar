import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { recordDurableAudit, recordDurableSystemAudit } from "../../audit.js";
import {
  getTrafficEvidenceBlobStore,
  trafficEvidenceBlobUri,
  type BlobStore,
} from "../../blob-store/index.js";
import { sql as defaultSql } from "../../db.js";
import { projectScopeAllows } from "../../project-scope.js";
import {
  queryTrafficScopeFacets,
  resolveTrafficScope,
} from "./scope-facets.js";
import {
  InvalidTrafficFilterError,
  classifyMimeCategory,
  compileSearchMatcher,
  detectHasParams,
  evaluateBurpFilters,
  extractResponseContentType,
  needsPayloadForBurpFilter,
} from "./burp-filter.js";
import {
  DEFAULT_MAX_BYTES_PER_ATTEMPT,
  DEFAULT_MAX_BYTES_PER_PROJECT,
  DEFAULT_RETENTION_DAYS,
  TRAFFIC_POST_FILTER_SCAN_LIMIT,
  normalizePathEvidence,
  resolveAttribution,
  type CaptureMode,
  type CaptureSessionStatus,
  type CaptureStatus,
  type FrozenTrafficAuditSnapshot,
  type IngestTrafficRecordInput,
  type RawTrafficPayload,
  type TrafficAuditPolicy,
  type TrafficSearchWindowMeta,
  type TrafficSortDir,
} from "./contract.js";
import {
  decodeTrafficCursor,
  encodeTrafficCursor,
  extractRowCursorKey,
  isAfterTrafficCursor,
  type TrafficCursorKey,
} from "./cursor.js";
import {
  TrafficAuditSeqConflictError,
  compareExistingTrafficRecord,
  type IncomingTrafficRecordFingerprint,
} from "./ingest-idempotency.js";
import {
  defaultTrafficAuditPolicy,
  mapEvidenceRow,
  mapPolicyRow,
  mapSessionRow,
  type TaskTrafficCaptureState,
  type TrafficCaptureSessionRecord,
  type TrafficEvidenceDetail,
  type TrafficEvidenceSummary,
  type TrafficQueryFacets,
  type TrafficQueryFilters,
  type TrafficQueryResult,
} from "./mappers.js";

export { TrafficAuditSeqConflictError, defaultTrafficAuditPolicy };
export type {
  TaskTrafficCaptureState,
  TrafficCaptureSessionRecord,
  TrafficEvidenceDetail,
  TrafficEvidenceSummary,
  TrafficQueryFacets,
  TrafficQueryFilters,
  TrafficQueryResult,
};

type Db = typeof defaultSql;

export async function getProjectTrafficAuditPolicy(
  projectId: string,
  db: Db = defaultSql,
): Promise<TrafficAuditPolicy | null> {
  const [project] = await db`SELECT id FROM projects WHERE id = ${projectId}`;
  if (!project) return null;
  const [row] = await db`SELECT * FROM project_traffic_audit_policies WHERE project_id = ${projectId}`;
  return mapPolicyRow(projectId, row as Record<string, unknown> | undefined);
}

export async function freezeTrafficAuditPolicyForProject(
  projectId: string,
  allowEgress: boolean,
  db: Db = defaultSql,
): Promise<FrozenTrafficAuditSnapshot> {
  const [row] = await db`SELECT * FROM project_traffic_audit_policies WHERE project_id = ${projectId}`;
  const policy = mapPolicyRow(projectId, row as Record<string, unknown> | undefined);
  // Never expand allow_egress; if egress is disabled, traffic audit stays off for target traffic.
  const effectiveEnabled = allowEgress && policy.enabled;
  return {
    enabled: effectiveEnabled,
    allow_tls_decryption: effectiveEnabled && policy.allow_tls_decryption,
    retention_days: policy.retention_days,
    max_bytes_per_attempt: policy.max_bytes_per_attempt,
    max_bytes_per_project: policy.max_bytes_per_project,
    authorized_scope: policy.authorized_scope,
  };
}

export type TrafficAuditPolicyPatch = Partial<{
  enabled: boolean;
  allow_tls_decryption: boolean;
  authorized_scope: TrafficAuditPolicy["authorized_scope"];
  retention_days: number;
  max_bytes_per_attempt: number;
  max_bytes_per_project: number;
}>;

export type TrafficAuditPolicyBasis = "caller_supplied_on_project_create";

export async function upsertProjectTrafficAuditPolicyInTx(
  tx: Db,
  projectId: string,
  patch: TrafficAuditPolicyPatch,
  actorName: string,
  req?: FastifyRequest,
  options?: { policyBasis?: TrafficAuditPolicyBasis },
): Promise<TrafficAuditPolicy | null> {
  const [project] = await tx`SELECT id FROM projects WHERE id = ${projectId} FOR SHARE`;
  if (!project) return null;
  const [existing] = await tx`SELECT * FROM project_traffic_audit_policies WHERE project_id = ${projectId} FOR UPDATE`;
  const before = mapPolicyRow(projectId, existing as Record<string, unknown> | undefined);
  const enabled = patch.enabled ?? before.enabled;
  const allowTlsDecryption = enabled ? (patch.allow_tls_decryption ?? before.allow_tls_decryption) : false;
  const authorizedScope = patch.authorized_scope ?? before.authorized_scope;
  const retentionDays = patch.retention_days ?? before.retention_days;
  const maxBytesPerAttempt = patch.max_bytes_per_attempt ?? before.max_bytes_per_attempt;
  const maxBytesPerProject = patch.max_bytes_per_project ?? before.max_bytes_per_project;
  if (maxBytesPerAttempt > maxBytesPerProject) {
    throw Object.assign(new Error("max_bytes_per_attempt cannot exceed max_bytes_per_project"), {
      statusCode: 400,
      code: "INVALID_TRAFFIC_QUOTA",
    });
  }
  const [saved] = await tx`
    INSERT INTO project_traffic_audit_policies (
      project_id, enabled, allow_tls_decryption, authorized_scope_json,
      retention_days, max_bytes_per_attempt, max_bytes_per_project, updated_by, updated_at
    ) VALUES (
      ${projectId}, ${enabled}, ${allowTlsDecryption}, ${tx.json(authorizedScope as never)},
      ${retentionDays}, ${maxBytesPerAttempt}, ${maxBytesPerProject}, ${actorName}, now()
    )
    ON CONFLICT (project_id) DO UPDATE SET
      enabled = EXCLUDED.enabled,
      allow_tls_decryption = EXCLUDED.allow_tls_decryption,
      authorized_scope_json = EXCLUDED.authorized_scope_json,
      retention_days = EXCLUDED.retention_days,
      max_bytes_per_attempt = EXCLUDED.max_bytes_per_attempt,
      max_bytes_per_project = EXCLUDED.max_bytes_per_project,
      updated_by = EXCLUDED.updated_by,
      updated_at = now()
    RETURNING *`;
  const after = mapPolicyRow(projectId, saved as Record<string, unknown>);
  const auditAfter = options?.policyBasis
    ? { ...after, policy_basis: options.policyBasis }
    : after;
  if (req) {
    await recordDurableAudit(req, {
      action: "traffic_audit.policy.update",
      projectId,
      resourceType: "project_traffic_audit_policy",
      resourceId: projectId,
      before,
      after: auditAfter,
    }, tx);
  } else {
    await recordDurableSystemAudit({
      action: "traffic_audit.policy.update",
      actorId: actorName,
      projectId,
      resourceType: "project_traffic_audit_policy",
      resourceId: projectId,
      before,
      after: auditAfter,
    }, tx);
  }
  return after;
}

export async function upsertProjectTrafficAuditPolicy(
  projectId: string,
  patch: TrafficAuditPolicyPatch,
  actorName: string,
  req?: FastifyRequest,
  db: Db = defaultSql,
): Promise<TrafficAuditPolicy | null> {
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    return upsertProjectTrafficAuditPolicyInTx(tx, projectId, patch, actorName, req);
  });
}

export async function openTrafficCaptureSession(
  input: {
    projectId: string;
    canvasId: string;
    jobId: string;
    attemptId: string;
    agentInstanceId?: string | null;
    agentRole?: string;
    captureMode: CaptureMode;
    status?: CaptureSessionStatus;
    decryptionAuthorized: boolean;
    bytesLimit?: number;
    policySnapshot?: Record<string, unknown>;
    alertCode?: string | null;
    alertMessage?: string | null;
  },
  db: Db = defaultSql,
): Promise<TrafficCaptureSessionRecord> {
  const status: CaptureSessionStatus = input.status ?? (input.captureMode === "disabled" ? "not_attached" : "active");
  const [row] = await db`
    INSERT INTO traffic_capture_sessions (
      project_id, canvas_id, job_id, attempt_id, agent_instance_id, agent_role,
      capture_mode, status, decryption_authorized, bytes_limit, policy_snapshot_json,
      alert_code, alert_message
    ) VALUES (
      ${input.projectId}, ${input.canvasId}, ${input.jobId}, ${input.attemptId},
      ${input.agentInstanceId ?? null}, ${input.agentRole ?? "unknown"},
      ${input.captureMode}, ${status}, ${input.decryptionAuthorized},
      ${input.bytesLimit ?? DEFAULT_MAX_BYTES_PER_ATTEMPT},
      ${db.json((input.policySnapshot ?? {}) as never)},
      ${input.alertCode ?? null}, ${input.alertMessage ?? null}
    )
    ON CONFLICT (job_id, attempt_id) DO UPDATE SET
      capture_mode = EXCLUDED.capture_mode,
      status = EXCLUDED.status,
      decryption_authorized = EXCLUDED.decryption_authorized,
      bytes_limit = EXCLUDED.bytes_limit,
      alert_code = COALESCE(EXCLUDED.alert_code, traffic_capture_sessions.alert_code),
      alert_message = COALESCE(EXCLUDED.alert_message, traffic_capture_sessions.alert_message),
      updated_at = now()
    RETURNING *`;
  return mapSessionRow(row as Record<string, unknown>);
}

export async function recordTrafficCaptureAlert(
  input: {
    jobId: string;
    attemptId: string;
    status: Exclude<CaptureSessionStatus, "active" | "complete">;
    alertCode: string;
    alertMessage: string;
    recordsDroppedDelta?: number;
  },
  db: Db = defaultSql,
): Promise<TrafficCaptureSessionRecord | null> {
  const [row] = await db`
    UPDATE traffic_capture_sessions
    SET status = ${input.status},
        alert_code = ${input.alertCode},
        alert_message = ${input.alertMessage},
        records_dropped = records_dropped + ${Math.max(0, input.recordsDroppedDelta ?? 0)},
        updated_at = now()
    WHERE job_id = ${input.jobId} AND attempt_id = ${input.attemptId}
    RETURNING *`;
  return row ? mapSessionRow(row as Record<string, unknown>) : null;
}

export async function finalizeTrafficCaptureSession(
  jobId: string,
  attemptId: string,
  db: Db = defaultSql,
  attached = true,
): Promise<TrafficCaptureSessionRecord | null> {
  const [row] = await db`
    UPDATE traffic_capture_sessions
    SET status = CASE
          WHEN status = 'active' AND ${attached} = false AND records_captured = 0 THEN 'not_attached'
          WHEN status = 'active' AND records_dropped = 0 AND alert_code IS NULL THEN 'complete'
          WHEN status = 'active' THEN 'incomplete'
          ELSE status
        END,
        ended_at = COALESCE(ended_at, now()),
        updated_at = now()
    WHERE job_id = ${jobId} AND attempt_id = ${attemptId}
    RETURNING *`;
  return row ? mapSessionRow(row as Record<string, unknown>) : null;
}

export interface IngestTrafficRecordResult {
  record: TrafficEvidenceSummary;
  outcome: "inserted" | "duplicate" | "degraded_duplicate";
}

export async function ingestTrafficRecordIdempotent(
  input: IngestTrafficRecordInput,
  options: { db?: Db; blobStore?: BlobStore; retentionDays?: number; maxBytesPerAttempt?: number; maxBytesPerProject?: number } = {},
): Promise<IngestTrafficRecordResult> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const policy = await getProjectTrafficAuditPolicy(input.projectId, db);
  const retentionDays = options.retentionDays ?? policy?.retention_days ?? DEFAULT_RETENTION_DAYS;
  const maxAttemptBytes = options.maxBytesPerAttempt ?? policy?.max_bytes_per_attempt ?? DEFAULT_MAX_BYTES_PER_ATTEMPT;
  const maxProjectBytes = options.maxBytesPerProject ?? policy?.max_bytes_per_project ?? DEFAULT_MAX_BYTES_PER_PROJECT;

  const { agentInstanceId, attributionStatus } = resolveAttribution(input.agentInstanceId, input.attributionStatus);
  const pathEvidence = normalizePathEvidence(input.pathEvidence, input.targetHost, input.targetPort);
  const cleanedPathQuery = input.pathQuery ?? null;
  const scrubbedSummary = { ...(input.summary ?? {}) } as Record<string, unknown>;
  const scrubbedDns = input.dnsEvidence ?? null;
  const scrubbedPayload: RawTrafficPayload | null = input.rawPayload ?? null;
  scrubbedSummary.response_mime = classifyMimeCategory(
    extractResponseContentType(scrubbedPayload),
    input.protocol,
    cleanedPathQuery,
  );
  scrubbedSummary.has_params = detectHasParams(cleanedPathQuery, scrubbedSummary, scrubbedPayload);

  const serializedPayload = scrubbedPayload ? Buffer.from(JSON.stringify(scrubbedPayload), "utf8") : null;
  const candidateBlobSha256 = serializedPayload
    ? createHash("sha256").update(serializedPayload).digest("hex")
    : null;
  const incomingFingerprint: IncomingTrafficRecordFingerprint = {
    agentInstanceId,
    agentRole: input.agentRole ?? "unknown",
    attributionStatus,
    observedAt: input.observedAt ?? null,
    trafficClass: input.trafficClass,
    protocol: input.protocol,
    captureStatus: input.captureStatus,
    visibilityReason: input.visibilityReason ?? null,
    method: input.method ?? null,
    scheme: input.scheme ?? null,
    targetHost: pathEvidence.target_host,
    targetPort: pathEvidence.target_port,
    pathQuery: cleanedPathQuery,
    statusCode: input.statusCode ?? null,
    dnsEvidence: scrubbedDns as Record<string, unknown> | null,
    blobSha256: candidateBlobSha256,
  };

  // Fast idempotency check before evaluating quotas or writing blobs: an already-committed
  // identical seq is acknowledged once without double-charging quota or session counters,
  // while differing attribution, observed_at, metadata, or payload fails explicitly with 409.
  const [existingBefore] = await db`
    SELECT * FROM traffic_evidence_records
    WHERE job_id = ${input.jobId} AND attempt_id = ${input.attemptId} AND seq = ${input.seq}
    LIMIT 1`;
  if (existingBefore) {
    const verdict = compareExistingTrafficRecord(existingBefore as Record<string, unknown>, incomingFingerprint);
    if (verdict.kind === "conflict") {
      throw new TrafficAuditSeqConflictError(input.jobId, input.attemptId, input.seq, verdict.mismatchedFields);
    }
    return {
      record: mapEvidenceRow(existingBefore as Record<string, unknown>),
      outcome: verdict.kind === "degraded_duplicate" ? "degraded_duplicate" : "duplicate",
    };
  }

  // Check bounded storage quota before writing blob bytes.
  const [usage] = await db`
    SELECT
      COALESCE(SUM(blob_bytes) FILTER (WHERE job_id = ${input.jobId} AND attempt_id = ${input.attemptId}), 0)::bigint AS attempt_bytes,
      COALESCE(SUM(blob_bytes), 0)::bigint AS project_bytes
    FROM traffic_evidence_records
    WHERE project_id = ${input.projectId} AND deleted_at IS NULL AND blob_key IS NOT NULL`;
  const attemptBytes = Number(usage?.attempt_bytes ?? 0);
  const projectBytes = Number(usage?.project_bytes ?? 0);

  let blobKey: string | null = null;
  let blobSha256: string | null = null;
  let blobBytes = 0;
  let captureStatus: CaptureStatus = input.captureStatus;
  let visibilityReason = input.visibilityReason ?? null;
  let quotaHit: "attempt" | "project" | null = null;

  if (serializedPayload && candidateBlobSha256) {
    if (attemptBytes + serializedPayload.byteLength > maxAttemptBytes) {
      quotaHit = "attempt";
    } else if (projectBytes + serializedPayload.byteLength > maxProjectBytes) {
      quotaHit = "project";
    } else {
      blobSha256 = candidateBlobSha256;
      blobKey = trafficEvidenceBlobUri(input.projectId, input.attemptId, blobSha256);
      await store.put(blobKey, serializedPayload, { contentType: "application/json" });
      blobBytes = serializedPayload.byteLength;
    }
  }

  if (quotaHit) {
    captureStatus = "truncated";
    visibilityReason = quotaHit === "attempt" ? "attempt_storage_quota_exceeded" : "project_storage_quota_exceeded";
    if (candidateBlobSha256) {
      // Preserve the unpersisted payload digest so retries can cryptographically prove
      // identical input vs differing body on the same seq without storing the oversized blob.
      scrubbedSummary.unpersisted_payload_sha256 = candidateBlobSha256;
    }
  }

  const observedAt = input.observedAt ? new Date(input.observedAt) : new Date();
  const expiresAt = new Date(observedAt.getTime() + retentionDays * 86_400_000);

  const txResult = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [row] = await tx`
      INSERT INTO traffic_evidence_records (
        project_id, canvas_id, job_id, attempt_id, seq,
        agent_instance_id, agent_role, attribution_status,
        traffic_class, protocol, capture_status, visibility_reason,
        method, scheme, target_host, target_port, path_query, status_code,
        observed_proxy_entry, observed_target_ip, observed_egress_ip,
        path_evidence_json, dns_evidence_json, summary_json,
        blob_key, blob_sha256, blob_bytes, expires_at, observed_at
      ) VALUES (
        ${input.projectId}, ${input.canvasId}, ${input.jobId}, ${input.attemptId}, ${input.seq},
        ${agentInstanceId}, ${input.agentRole ?? "unknown"}, ${attributionStatus},
        ${input.trafficClass}, ${input.protocol}, ${captureStatus}, ${visibilityReason},
        ${input.method ?? null}, ${input.scheme ?? null},
        ${pathEvidence.target_host}, ${pathEvidence.target_port},
        ${cleanedPathQuery}, ${input.statusCode ?? null},
        ${pathEvidence.observed_proxy_entry},
        ${pathEvidence.observed_target_ip === "unknown" ? null : pathEvidence.observed_target_ip},
        ${pathEvidence.observed_egress_ip === "unknown" ? null : pathEvidence.observed_egress_ip},
        ${tx.json(pathEvidence as never)},
        ${scrubbedDns ? tx.json(scrubbedDns as never) : null},
        ${tx.json(scrubbedSummary as never)},
        ${blobKey}, ${blobSha256}, ${blobBytes}, ${expiresAt}, ${observedAt}
      )
      ON CONFLICT (job_id, attempt_id, seq) DO NOTHING
      RETURNING *`;

    if (!row) {
      const [existingRace] = await tx`
        SELECT * FROM traffic_evidence_records
        WHERE job_id = ${input.jobId} AND attempt_id = ${input.attemptId} AND seq = ${input.seq}
        LIMIT 1`;
      if (!existingRace) {
        throw new Error(`traffic evidence seq ${input.seq} conflict lookup returned no row`);
      }
      const verdict = compareExistingTrafficRecord(existingRace as Record<string, unknown>, incomingFingerprint);
      if (verdict.kind === "conflict") {
        throw new TrafficAuditSeqConflictError(input.jobId, input.attemptId, input.seq, verdict.mismatchedFields);
      }
      return {
        row: existingRace as Record<string, unknown>,
        outcome: verdict.kind === "degraded_duplicate" ? ("degraded_duplicate" as const) : ("duplicate" as const),
      };
    }

    await tx`
      INSERT INTO traffic_capture_sessions (
        project_id, canvas_id, job_id, attempt_id, agent_instance_id, agent_role,
        capture_mode, status, decryption_authorized,
        records_captured, records_dropped, bytes_captured, bytes_limit,
        alert_code, alert_message
      ) VALUES (
        ${input.projectId}, ${input.canvasId}, ${input.jobId}, ${input.attemptId},
        ${agentInstanceId}, ${input.agentRole ?? "unknown"},
        ${policy?.allow_tls_decryption ? "mitmproxy_transparent" : "metadata_only"},
        ${quotaHit ? "storage_full" : captureStatus === "capture_failed" ? "failed" : captureStatus === "truncated" ? "incomplete" : "active"},
        ${Boolean(policy?.allow_tls_decryption)},
        1, ${quotaHit ? 1 : 0}, ${blobBytes}, ${maxAttemptBytes},
        ${quotaHit ? visibilityReason : null},
        ${quotaHit ? `已达到存储上限（${quotaHit}），后续原文已截断` : null}
      )
      ON CONFLICT (job_id, attempt_id) DO UPDATE SET
        records_captured = traffic_capture_sessions.records_captured + 1,
        records_dropped = traffic_capture_sessions.records_dropped + ${quotaHit ? 1 : 0},
        bytes_captured = traffic_capture_sessions.bytes_captured + ${blobBytes},
        status = CASE
          WHEN ${Boolean(quotaHit)} THEN 'storage_full'
          WHEN ${captureStatus === "capture_failed"} THEN 'failed'
          WHEN ${captureStatus === "truncated"} AND traffic_capture_sessions.status = 'active' THEN 'incomplete'
          ELSE traffic_capture_sessions.status
        END,
        alert_code = COALESCE(${quotaHit ? visibilityReason : null}, traffic_capture_sessions.alert_code),
        alert_message = COALESCE(
          ${quotaHit ? `已达到存储上限（${quotaHit}），后续原文已截断` : null},
          traffic_capture_sessions.alert_message
        ),
        updated_at = now()`;

    return { row: row as Record<string, unknown>, outcome: "inserted" as const };
  });

  return {
    record: mapEvidenceRow(txResult.row),
    outcome: txResult.outcome,
  };
}

export async function ingestTrafficRecord(
  input: IngestTrafficRecordInput,
  options: { db?: Db; blobStore?: BlobStore; retentionDays?: number; maxBytesPerAttempt?: number; maxBytesPerProject?: number } = {},
): Promise<TrafficEvidenceSummary> {
  return (await ingestTrafficRecordIdempotent(input, options)).record;
}

function computeCaptureState(
  total: number,
  sessions: readonly TrafficCaptureSessionRecord[],
): TaskTrafficCaptureState {
  if (sessions.some((s) => s.status === "failed")) return "failed";
  if (sessions.some((s) => s.status === "storage_full" || s.status === "incomplete" || s.status === "restarted" || s.records_dropped > 0)) {
    return "incomplete";
  }
  if (total > 0) return "observed";
  if (sessions.length === 0 || sessions.every((s) => s.status === "not_attached" || s.capture_mode === "disabled" || s.capture_mode === "unavailable")) {
    return "not_attached";
  }
  return "no_traffic_observed";
}

export async function queryTrafficEvidence(
  filters: TrafficQueryFilters,
  db: Db = defaultSql,
  blobStore?: BlobStore,
): Promise<TrafficQueryResult> {
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  const sortDir: TrafficSortDir = filters.sortDir === "asc" ? "asc" : "desc";
  if (filters.cursor && filters.offset !== undefined) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "cursor and offset cannot be combined");
  }
  const decodedCursor = filters.cursor ? decodeTrafficCursor(filters.cursor, sortDir) : null;
  const offset = decodedCursor ? 0 : Math.max(0, filters.offset ?? 0);
  // Compile & validate regex before querying so malformed patterns fail fast with 400.
  const searchMatcher = compileSearchMatcher({
    q: filters.q,
    regex: filters.regex,
    caseSensitive: filters.caseSensitive,
  });
  // Project-scoped actors are strictly confined to their own project; never trust query projectIds.
  const resolvedScope = resolveTrafficScope({
    actorProjectId: filters.actorProjectId,
    lockedProjectId: filters.lockedProjectId,
    lockedCanvasId: filters.lockedCanvasId,
    projectId: filters.projectId,
    projectIds: filters.projectIds,
    canvasId: filters.canvasId,
    canvasIds: filters.canvasIds,
    jobId: filters.jobId,
    jobIds: filters.jobIds,
    attemptId: filters.attemptId,
    attemptIds: filters.attemptIds,
  });
  const targetHostPattern = filters.targetHost?.trim() ? `%${filters.targetHost.trim()}%` : null;
  const ipFilter = filters.proxyOrEgressIp?.trim() || null;
  const fromTs = filters.from ? new Date(filters.from) : null;
  const toTs = filters.to ? new Date(filters.to) : null;

  const hasBurpPostFilter = Boolean(
    searchMatcher
    || (filters.historyTab && filters.historyTab !== "all")
    || filters.inScopeOnly
    || filters.hasParams
    || (filters.methods && filters.methods.length > 0)
    || (filters.statusClasses && filters.statusClasses.length > 0)
    || (filters.mimeTypes && filters.mimeTypes.length > 0)
    || (filters.showExtensions && filters.showExtensions.length > 0)
    || (filters.hideExtensions && filters.hideExtensions.length > 0)
    || (filters.targetIps && filters.targetIps.length > 0)
    || (filters.egressIps && filters.egressIps.length > 0)
    || (filters.targetHosts && filters.targetHosts.length > 0)
    || (filters.protocols && filters.protocols.length > 0)
    || (filters.captureStatuses && filters.captureStatuses.length > 0)
    || (filters.trafficClasses && filters.trafficClasses.length > 0)
    || (filters.agentInstanceIds && filters.agentInstanceIds.length > 0),
  );
  const scanLimit = TRAFFIC_POST_FILTER_SCAN_LIMIT;
  // Post-filter queries scan a fixed newest-first window without SQL cursor narrowing;
  // cursor filtering is then applied in memory so sort_dir flips never change scan coverage.
  const sqlCursor = hasBurpPostFilter ? null : decodedCursor;
  const cursorObservedAtUs = sqlCursor?.observedAtUs ?? null;
  const cursorSeq = sqlCursor?.seq ?? null;
  const cursorId = sqlCursor?.id ?? null;
  const fetchLimit = hasBurpPostFilter ? scanLimit : limit + 1;
  const fetchOffset = hasBurpPostFilter || sqlCursor ? 0 : offset;

  // Post-filter queries always scan a fixed newest-first candidate window so switching display
  // sort_dir reverses presentation order without changing which records are searched (#1609).
  const orderByClause = !hasBurpPostFilter && sortDir === "asc"
    ? db`ORDER BY r.observed_at ASC, r.seq ASC, r.id ASC`
    : db`ORDER BY r.observed_at DESC, r.seq DESC, r.id DESC`;

  // Task view covers selected canvases plus any child jobs whose parent_job_id belongs to them.
  const rows = await db`
    SELECT
      r.*,
      to_char(r.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_observed_at,
      p.name AS project_name,
      c.title AS canvas_title,
      j.type AS job_type,
      NULLIF(j.agent_snapshot_json->>'name', '') AS job_role_name,
      a.attempt_no AS attempt_no,
      COUNT(*) OVER()::int AS _total
    FROM traffic_evidence_records r
    LEFT JOIN projects p ON p.id = r.project_id
    LEFT JOIN canvases c ON c.id = r.canvas_id
    LEFT JOIN jobs j ON j.id = r.job_id
    LEFT JOIN job_attempts a ON a.id = r.attempt_id
    WHERE (${resolvedScope.projectIds}::uuid[] IS NULL OR r.project_id = ANY(${resolvedScope.projectIds}::uuid[]))
      AND (
        ${resolvedScope.canvasIds}::text[] IS NULL
        OR r.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
        OR r.job_id IN (
          SELECT child.id FROM jobs child
          JOIN jobs parent ON parent.id = child.parent_job_id
          WHERE parent.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
        )
      )
      AND (${resolvedScope.jobIds}::uuid[] IS NULL OR r.job_id = ANY(${resolvedScope.jobIds}::uuid[]))
      AND (${resolvedScope.attemptIds}::uuid[] IS NULL OR r.attempt_id = ANY(${resolvedScope.attemptIds}::uuid[]))
      AND (
        ${filters.agentInstanceId ?? null}::text IS NULL
        OR (${filters.agentInstanceId ?? null} = '__unknown__' AND r.agent_instance_id IS NULL)
        OR r.agent_instance_id = ${filters.agentInstanceId ?? null}
      )
      AND (${filters.attributionStatus ?? null}::text IS NULL OR r.attribution_status = ${filters.attributionStatus ?? null})
      AND (${filters.trafficClass ?? null}::text IS NULL OR r.traffic_class = ${filters.trafficClass ?? null})
      AND (${filters.protocol ?? null}::text IS NULL OR r.protocol = ${filters.protocol ?? null})
      AND (${filters.captureStatus ?? null}::text IS NULL OR r.capture_status = ${filters.captureStatus ?? null})
      AND (${targetHostPattern}::text IS NULL OR r.target_host ILIKE ${targetHostPattern})
      AND (
        ${ipFilter}::text IS NULL
        OR r.observed_proxy_entry ILIKE ${ipFilter ? `%${ipFilter}%` : null}
        OR r.observed_egress_ip = ${ipFilter}
        OR r.observed_target_ip = ${ipFilter}
      )
      AND (${fromTs}::timestamptz IS NULL OR r.observed_at >= ${fromTs})
      AND (${toTs}::timestamptz IS NULL OR r.observed_at <= ${toTs})
      AND (
        ${cursorObservedAtUs}::timestamptz IS NULL
        OR (${sortDir === "asc"}::boolean AND (r.observed_at, r.seq, r.id) > (${cursorObservedAtUs}::timestamptz, ${cursorSeq}::integer, ${cursorId}::uuid))
        OR (${sortDir === "desc"}::boolean AND (r.observed_at, r.seq, r.id) < (${cursorObservedAtUs}::timestamptz, ${cursorSeq}::integer, ${cursorId}::uuid))
      )
    ${orderByClause}
    LIMIT ${fetchLimit} OFFSET ${fetchOffset}`;

  let total: number;
  let items: TrafficEvidenceSummary[];
  let hasMore: boolean;
  let nextCursor: string | null = null;
  let searchWindow: TrafficSearchWindowMeta | undefined;
  let scopeTotalCandidates = rows.length > 0 ? Number((rows[0] as Record<string, unknown>)._total ?? rows.length) : 0;

  if (!hasBurpPostFilter) {
    hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    total = scopeTotalCandidates;
    items = pageRows.map((row) => mapEvidenceRow(row as Record<string, unknown>));
    if (hasMore && pageRows.length > 0) {
      const tailKey = extractRowCursorKey(pageRows[pageRows.length - 1] as Record<string, unknown>);
      nextCursor = encodeTrafficCursor({ ...tailKey, sortDir });
    }
  } else {
    const scopeTargetsByProject = new Map<string, string[]>();
    if (filters.inScopeOnly) {
      const projectIds = [...new Set(rows.map((r) => String(r.project_id)))];
      if (projectIds.length > 0) {
        const policies = await db`
          SELECT project_id, authorized_scope_json
          FROM project_traffic_audit_policies
          WHERE project_id = ANY(${projectIds}::uuid[])`;
        for (const p of policies) {
          const targets = (p.authorized_scope_json as { targets?: unknown } | null)?.targets;
          if (Array.isArray(targets)) {
            scopeTargetsByProject.set(String(p.project_id), targets.filter((t): t is string => typeof t === "string"));
          }
        }
      }
    }

    const needPayload = needsPayloadForBurpFilter({
      q: filters.q,
      searchIn: filters.searchIn,
      mimeTypes: filters.mimeTypes,
    });
    const store = needPayload ? (blobStore ?? getTrafficEvidenceBlobStore()) : null;
    const matched: Array<{ item: TrafficEvidenceSummary; cursorKey: TrafficCursorKey }> = [];

    for (const rawRow of rows) {
      const row = rawRow as Record<string, unknown>;
      const mapped = mapEvidenceRow(row);
      let payload: RawTrafficPayload | null = null;
      if (store && mapped.has_raw_payload && row.blob_key) {
        try {
          const bytes = await store.get(String(row.blob_key));
          payload = JSON.parse(bytes.toString("utf8")) as RawTrafficPayload;
        } catch {
          payload = null;
        }
      }
      const verdict = evaluateBurpFilters(
        mapped,
        payload,
        {
          historyTab: filters.historyTab,
          inScopeOnly: filters.inScopeOnly,
          authorizedTargets: scopeTargetsByProject.get(mapped.project_id),
          hasParams: filters.hasParams,
          methods: filters.methods,
          statusClasses: filters.statusClasses,
          mimeTypes: filters.mimeTypes,
          showExtensions: filters.showExtensions,
          hideExtensions: filters.hideExtensions,
          targetIps: filters.targetIps,
          egressIps: filters.egressIps,
          targetHosts: filters.targetHosts,
          protocols: filters.protocols,
          captureStatuses: filters.captureStatuses,
          trafficClasses: filters.trafficClasses,
          agentInstanceIds: filters.agentInstanceIds,
          q: filters.q,
          searchIn: filters.searchIn,
          regex: filters.regex,
          caseSensitive: filters.caseSensitive,
          negativeSearch: filters.negativeSearch,
        },
        searchMatcher,
      );
      if (verdict.matched) {
        matched.push({
          item: verdict.matchedIn.length > 0 ? { ...mapped, matched_in: verdict.matchedIn } : mapped,
          cursorKey: extractRowCursorKey(row),
        });
      }
    }
    if (sortDir === "asc") {
      matched.reverse();
    }
    total = matched.length;
    const pageCandidates = decodedCursor
      ? matched.filter((entry) => isAfterTrafficCursor(entry.cursorKey, decodedCursor)).slice(0, limit + 1)
      : matched.slice(offset, offset + limit + 1);
    hasMore = pageCandidates.length > limit;
    const pageEntries = hasMore ? pageCandidates.slice(0, limit) : pageCandidates;
    items = pageEntries.map((entry) => entry.item);
    if (hasMore && pageEntries.length > 0) {
      nextCursor = encodeTrafficCursor({ ...pageEntries[pageEntries.length - 1]!.cursorKey, sortDir });
    }
    searchWindow = {
      truncated: scopeTotalCandidates > rows.length,
      scanned_records: rows.length,
      total_candidates: scopeTotalCandidates,
      scan_limit: scanLimit,
      window_order: "newest_first",
    };
  }

  const [sessionRows, facetRows, scopeFacets, fullCountRows] = await Promise.all([
    db`
      SELECT * FROM traffic_capture_sessions s
      WHERE (${resolvedScope.projectIds}::uuid[] IS NULL OR s.project_id = ANY(${resolvedScope.projectIds}::uuid[]))
        AND (
          ${resolvedScope.canvasIds}::text[] IS NULL
          OR s.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
          OR s.job_id IN (
            SELECT child.id FROM jobs child
            JOIN jobs parent ON parent.id = child.parent_job_id
            WHERE parent.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
          )
        )
        AND (${resolvedScope.jobIds}::uuid[] IS NULL OR s.job_id = ANY(${resolvedScope.jobIds}::uuid[]))
        AND (${resolvedScope.attemptIds}::uuid[] IS NULL OR s.attempt_id = ANY(${resolvedScope.attemptIds}::uuid[]))
      ORDER BY s.started_at DESC
      LIMIT 100`,
    db`
      SELECT DISTINCT
        COALESCE(r.observed_target_ip, '__unknown__') AS target_ip,
        COALESCE(r.observed_egress_ip, '__unknown__') AS egress_ip,
        r.observed_proxy_entry AS proxy_entry,
        r.target_host AS target_host,
        COALESCE(r.agent_instance_id, '__unknown__') AS agent_instance_id,
        r.job_id::text AS job_id,
        r.attempt_id::text AS attempt_id
      FROM traffic_evidence_records r
      WHERE (${resolvedScope.projectIds}::uuid[] IS NULL OR r.project_id = ANY(${resolvedScope.projectIds}::uuid[]))
        AND (
          ${resolvedScope.canvasIds}::text[] IS NULL
          OR r.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
          OR r.job_id IN (
            SELECT child.id FROM jobs child
            JOIN jobs parent ON parent.id = child.parent_job_id
            WHERE parent.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
          )
        )
        AND (${resolvedScope.jobIds}::uuid[] IS NULL OR r.job_id = ANY(${resolvedScope.jobIds}::uuid[]))
        AND (${resolvedScope.attemptIds}::uuid[] IS NULL OR r.attempt_id = ANY(${resolvedScope.attemptIds}::uuid[]))
      LIMIT 500`,
    queryTrafficScopeFacets(db, resolvedScope),
    sqlCursor
      ? db`
          SELECT COUNT(*)::int AS total
          FROM traffic_evidence_records r
          WHERE (${resolvedScope.projectIds}::uuid[] IS NULL OR r.project_id = ANY(${resolvedScope.projectIds}::uuid[]))
            AND (
              ${resolvedScope.canvasIds}::text[] IS NULL
              OR r.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
              OR r.job_id IN (
                SELECT child.id FROM jobs child
                JOIN jobs parent ON parent.id = child.parent_job_id
                WHERE parent.canvas_id = ANY(${resolvedScope.canvasIds}::text[])
              )
            )
            AND (${resolvedScope.jobIds}::uuid[] IS NULL OR r.job_id = ANY(${resolvedScope.jobIds}::uuid[]))
            AND (${resolvedScope.attemptIds}::uuid[] IS NULL OR r.attempt_id = ANY(${resolvedScope.attemptIds}::uuid[]))
            AND (
              ${filters.agentInstanceId ?? null}::text IS NULL
              OR (${filters.agentInstanceId ?? null} = '__unknown__' AND r.agent_instance_id IS NULL)
              OR r.agent_instance_id = ${filters.agentInstanceId ?? null}
            )
            AND (${filters.attributionStatus ?? null}::text IS NULL OR r.attribution_status = ${filters.attributionStatus ?? null})
            AND (${filters.trafficClass ?? null}::text IS NULL OR r.traffic_class = ${filters.trafficClass ?? null})
            AND (${filters.protocol ?? null}::text IS NULL OR r.protocol = ${filters.protocol ?? null})
            AND (${filters.captureStatus ?? null}::text IS NULL OR r.capture_status = ${filters.captureStatus ?? null})
            AND (${targetHostPattern}::text IS NULL OR r.target_host ILIKE ${targetHostPattern})
            AND (
              ${ipFilter}::text IS NULL
              OR r.observed_proxy_entry ILIKE ${ipFilter ? `%${ipFilter}%` : null}
              OR r.observed_egress_ip = ${ipFilter}
              OR r.observed_target_ip = ${ipFilter}
            )
            AND (${fromTs}::timestamptz IS NULL OR r.observed_at >= ${fromTs})
            AND (${toTs}::timestamptz IS NULL OR r.observed_at <= ${toTs})`
      : Promise.resolve(null),
  ]);
  if (sqlCursor && fullCountRows && fullCountRows.length > 0) {
    scopeTotalCandidates = Number((fullCountRows[0] as Record<string, unknown>).total ?? 0);
    total = scopeTotalCandidates;
  }
  const sessions = sessionRows.map((row) => mapSessionRow(row as Record<string, unknown>));
  const collectUnique = (key: string) =>
    [...new Set(facetRows.map((r) => (r as Record<string, unknown>)[key]).filter((v): v is string => typeof v === "string" && v.length > 0))].sort();
  const facets: TrafficQueryFacets = {
    target_ips: collectUnique("target_ip"),
    egress_ips: collectUnique("egress_ip"),
    proxy_entries: collectUnique("proxy_entry"),
    target_hosts: collectUnique("target_host"),
    agent_instance_ids: collectUnique("agent_instance_id"),
    job_ids: collectUnique("job_id"),
    attempt_ids: collectUnique("attempt_id"),
    projects: scopeFacets.projects,
    canvases: scopeFacets.canvases,
    jobs: scopeFacets.jobs,
    attempts: scopeFacets.attempts,
  };

  return {
    items,
    total,
    has_more: hasMore,
    next_cursor: nextCursor,
    capture_state: computeCaptureState(Math.max(total, scopeTotalCandidates), sessions),
    sessions,
    facets,
    ...(searchWindow ? { search_window: searchWindow } : {}),
  };
}

export async function getTrafficEvidenceDetail(
  evidenceId: string,
  actorProjectId: string | null | undefined,
  options: { db?: Db; blobStore?: BlobStore } = {},
): Promise<{ status: "ok"; record: TrafficEvidenceDetail } | { status: "not_found" } | { status: "forbidden" }> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const [row] = await db`
    SELECT
      r.*,
      p.name AS project_name,
      c.title AS canvas_title,
      j.type AS job_type,
      NULLIF(j.agent_snapshot_json->>'name', '') AS job_role_name,
      a.attempt_no AS attempt_no
    FROM traffic_evidence_records r
    LEFT JOIN projects p ON p.id = r.project_id
    LEFT JOIN canvases c ON c.id = r.canvas_id
    LEFT JOIN jobs j ON j.id = r.job_id
    LEFT JOIN job_attempts a ON a.id = r.attempt_id
    WHERE r.id = ${evidenceId}`;
  if (!row) return { status: "not_found" };
  if (!projectScopeAllows(actorProjectId, String(row.project_id))) return { status: "forbidden" };

  const summary = mapEvidenceRow(row as Record<string, unknown>);
  let rawVisibility: TrafficEvidenceDetail["raw_visibility"] = "metadata_only";
  if (summary.deleted_at || summary.capture_status === "deleted") {
    rawVisibility = "deleted";
  } else if (summary.capture_status === "expired") {
    rawVisibility = "expired";
  } else if (row.blob_key) {
    const exists = await store.exists(String(row.blob_key)).catch(() => false);
    rawVisibility = exists ? "available" : "unavailable";
  }
  return { status: "ok", record: { ...summary, raw_visibility: rawVisibility } };
}

export async function readTrafficEvidenceRaw(
  evidenceId: string,
  actorProjectId: string | null | undefined,
  options: { db?: Db; blobStore?: BlobStore } = {},
): Promise<
  | { status: "ok"; record: TrafficEvidenceSummary; payload: RawTrafficPayload; sha256: string }
  | { status: "not_found" | "forbidden" | "expired" | "deleted" | "unavailable" | "metadata_only" }
> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const [row] = await db`
    SELECT
      r.*,
      p.name AS project_name,
      c.title AS canvas_title,
      j.type AS job_type,
      NULLIF(j.agent_snapshot_json->>'name', '') AS job_role_name,
      a.attempt_no AS attempt_no
    FROM traffic_evidence_records r
    LEFT JOIN projects p ON p.id = r.project_id
    LEFT JOIN canvases c ON c.id = r.canvas_id
    LEFT JOIN jobs j ON j.id = r.job_id
    LEFT JOIN job_attempts a ON a.id = r.attempt_id
    WHERE r.id = ${evidenceId}`;
  if (!row) return { status: "not_found" };
  if (!projectScopeAllows(actorProjectId, String(row.project_id))) return { status: "forbidden" };
  const summary = mapEvidenceRow(row as Record<string, unknown>);
  if (summary.deleted_at || summary.capture_status === "deleted") return { status: "deleted" };
  if (summary.capture_status === "expired") return { status: "expired" };
  if (!row.blob_key) return { status: "metadata_only" };

  const key = String(row.blob_key);
  if (!(await store.exists(key).catch(() => false))) return { status: "unavailable" };
  const bytes = await store.get(key);
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (row.blob_sha256 && actualSha !== String(row.blob_sha256)) {
    return { status: "unavailable" };
  }
  const payload = JSON.parse(bytes.toString("utf8")) as RawTrafficPayload;
  return { status: "ok", record: summary, payload, sha256: actualSha };
}

export async function deleteTrafficEvidence(
  evidenceId: string,
  actorProjectId: string | null | undefined,
  actorName: string,
  reason: string,
  options: { req?: FastifyRequest; db?: Db; blobStore?: BlobStore } = {},
): Promise<{ status: "ok"; record: TrafficEvidenceSummary; blobDeleted: boolean } | { status: "not_found" | "forbidden" }> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [row] = await tx`SELECT * FROM traffic_evidence_records WHERE id = ${evidenceId} FOR UPDATE`;
    if (!row) return { status: "not_found" as const };
    if (!projectScopeAllows(actorProjectId, String(row.project_id))) return { status: "forbidden" as const };

    const blobKey = row.blob_key ? String(row.blob_key) : null;
    let blobDeleted = false;
    if (blobKey && store.delete) {
      blobDeleted = await store.delete(blobKey);
    }
    const [updated] = await tx`
      UPDATE traffic_evidence_records
      SET capture_status = 'deleted',
          visibility_reason = ${reason},
          blob_key = NULL,
          blob_bytes = 0,
          deleted_at = COALESCE(deleted_at, now()),
          deleted_by = ${actorName},
          deletion_reason = ${reason}
      WHERE id = ${evidenceId}
      RETURNING *`;

    const auditEntry = {
      action: "traffic_audit.evidence.delete",
      projectId: String(row.project_id),
      resourceType: "traffic_evidence",
      resourceId: evidenceId,
      before: { capture_status: row.capture_status, blob_sha256: row.blob_sha256, blob_bytes: row.blob_bytes },
      after: { capture_status: "deleted", deletion_reason: reason, blob_deleted: blobDeleted },
    };
    if (options.req) {
      await recordDurableAudit(options.req, auditEntry, tx);
    } else {
      await recordDurableSystemAudit({ ...auditEntry, actorId: actorName }, tx);
    }
    return { status: "ok" as const, record: mapEvidenceRow(updated as Record<string, unknown>), blobDeleted };
  });
}

export async function purgeExpiredTrafficEvidence(
  options: { now?: Date; limit?: number; actorId?: string; db?: Db; blobStore?: BlobStore } = {},
): Promise<{ expiredCount: number; blobsDeleted: number }> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const now = options.now ?? new Date();
  const limit = Math.min(500, Math.max(1, options.limit ?? 200));

  // 先在事务内通过 FOR UPDATE SKIP LOCKED 锁定并原子标记到期行，仅在事务提交后再删除
  // 已确认脱钩且不再被任何活跃记录引用的 Blob，避免并发写入/恢复窗口误删原文字节。
  const claimed = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const rows = await tx<Array<{ id: string; blob_key: string | null }>>`
      WITH candidates AS (
        SELECT id, blob_key
        FROM traffic_evidence_records
        WHERE expires_at <= ${now}
          AND deleted_at IS NULL
          AND (blob_key IS NOT NULL OR capture_status <> 'expired')
        ORDER BY expires_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE traffic_evidence_records target
      SET capture_status = 'expired',
          visibility_reason = COALESCE(target.visibility_reason, 'retention_expired'),
          blob_key = NULL,
          blob_bytes = 0
      FROM candidates
      WHERE target.id = candidates.id
      RETURNING target.id, candidates.blob_key`;

    if (rows.length === 0) {
      return { expiredCount: 0, blobKeysToDelete: [] as string[] };
    }

    const uniqueKeys = [...new Set(rows.map((row) => row.blob_key).filter((key): key is string => Boolean(key)))];
    let blobKeysToDelete = uniqueKeys;
    if (uniqueKeys.length > 0) {
      const stillReferenced = await tx<Array<{ blob_key: string }>>`
        SELECT DISTINCT blob_key
        FROM traffic_evidence_records
        WHERE blob_key = ANY(${uniqueKeys}::text[])
          AND deleted_at IS NULL`;
      const referencedSet = new Set(stillReferenced.map((row) => String(row.blob_key)));
      blobKeysToDelete = uniqueKeys.filter((key) => !referencedSet.has(key));
    }

    await recordDurableSystemAudit({
      action: "traffic_audit.retention.purge",
      actorId: options.actorId ?? "retention_sweeper",
      resourceType: "traffic_evidence",
      after: {
        expired_count: rows.length,
        blobs_claimed: blobKeysToDelete.length,
        cutoff: now.toISOString(),
      },
    }, tx);

    return { expiredCount: rows.length, blobKeysToDelete };
  });

  if (claimed.expiredCount === 0) return { expiredCount: 0, blobsDeleted: 0 };

  let blobsDeleted = 0;
  if (store.delete) {
    for (const key of claimed.blobKeysToDelete) {
      if (await store.delete(key).catch(() => false)) {
        blobsDeleted += 1;
      }
    }
  }

  return { expiredCount: claimed.expiredCount, blobsDeleted };
}
