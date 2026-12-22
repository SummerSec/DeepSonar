import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { recordDurableAudit, recordDurableSystemAudit } from "../../audit.js";
import {
  assertTrafficEvidenceBlobUri,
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
  DEFAULT_RETENTION_DAYS,
  TRAFFIC_POST_FILTER_SCAN_LIMIT,
  TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES,
  normalizePathEvidence,
  resolveAttribution,
  resolveGlobalTrafficAuditRetentionDays,
  type CaptureMode,
  type CaptureSessionStatus,
  type CaptureStatus,
  type FrozenTrafficAuditSnapshot,
  type IngestTrafficRecordInput,
  type RawTrafficPayload,
  type TrafficAuditPolicy,
  type TrafficBodyBlobRef,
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
  getTrafficAuditUploadedBlob,
  markTrafficAuditUploadedBlobCommitted,
} from "./ingest-auth.js";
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
  type TrafficFacetsResult,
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
  TrafficFacetsResult,
  TrafficQueryFacets,
  TrafficQueryFilters,
  TrafficQueryResult,
};

type Db = typeof defaultSql;

const PAYLOAD_SEARCH_CONCURRENCY = 8;
const INLINE_PREVIEW_TRUNCATE_THRESHOLD_BYTES = 1024 * 1024;
const BATCH_BLOB_PUT_CONCURRENCY = 8;

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

/** 读取 Blob 前 `maxBytes` 字节（优先走流式读取并提前中止，避免为大文件分配整件内存）。 */
export async function readBlobPrefix(
  store: BlobStore,
  key: string,
  maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  const cap = Math.max(0, Math.trunc(maxBytes));
  if (store.readStream) {
    const controller = new AbortController();
    const chunks: Buffer[] = [];
    let collected = 0;
    let truncated = false;
    try {
      for await (const rawChunk of store.readStream(key, controller.signal)) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.byteLength === 0) continue;
        if (collected + chunk.byteLength > cap) {
          const take = cap - collected;
          if (take > 0) chunks.push(chunk.subarray(0, take));
          collected = cap;
          truncated = true;
          controller.abort();
          break;
        }
        chunks.push(chunk);
        collected += chunk.byteLength;
      }
    } catch (error) {
      if (!truncated || !(error instanceof Error && error.name === "AbortError")) {
        if (!controller.signal.aborted) throw error;
      }
    }
    return { buffer: Buffer.concat(chunks, collected), truncated };
  }
  const full = await store.get(key);
  if (full.byteLength <= cap) return { buffer: full, truncated: false };
  return { buffer: full.subarray(0, cap), truncated: true };
}

/** 将外部流直接写入流量审计 CAS BlobStore（本地/S3 均流式落盘哈希，O(1) 内存）。 */
export async function putTrafficBodyBlobStream(
  projectId: string,
  attemptId: string,
  stream: AsyncIterable<Uint8Array>,
  options: { blobStore?: BlobStore; contentType?: string } = {},
): Promise<{ blobKey: string; sha256: string; bytes: number }> {
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const keyForDigest = (sha256: string) => trafficEvidenceBlobUri(projectId, attemptId, sha256);
  if (store.putStream) {
    const result = await store.putStream(keyForDigest, stream, {
      contentType: options.contentType || "application/octet-stream",
    });
    return { blobKey: result.key, sha256: result.sha256, bytes: result.bytes };
  }
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (chunk.byteLength === 0) continue;
    hash.update(chunk);
    bytes += chunk.byteLength;
    chunks.push(chunk);
  }
  const sha256 = hash.digest("hex");
  const blobKey = keyForDigest(sha256);
  await store.put(blobKey, Buffer.concat(chunks, bytes), {
    contentType: options.contentType || "application/octet-stream",
  });
  return { blobKey, sha256, bytes };
}

export async function getGlobalTrafficAuditRetentionDays(db: Db = defaultSql): Promise<number> {
  const rows = await db<Array<{ rules_json?: unknown }>>`
    SELECT rules_json FROM global_settings WHERE id = 'global'`;
  return resolveGlobalTrafficAuditRetentionDays(rows?.[0]?.rules_json);
}

export async function getProjectTrafficAuditPolicy(
  projectId: string,
  db: Db = defaultSql,
): Promise<TrafficAuditPolicy | null> {
  const [projectRows, policyRows, globalRetentionDays] = await Promise.all([
    db`SELECT id FROM projects WHERE id = ${projectId}`,
    db`SELECT * FROM project_traffic_audit_policies WHERE project_id = ${projectId}`,
    getGlobalTrafficAuditRetentionDays(db),
  ]);
  if (!projectRows?.[0]) return null;
  return mapPolicyRow(projectId, policyRows?.[0] as Record<string, unknown> | undefined, globalRetentionDays);
}

export async function freezeTrafficAuditPolicyForProject(
  projectId: string,
  allowEgress: boolean,
  db: Db = defaultSql,
): Promise<FrozenTrafficAuditSnapshot> {
  const [policyRows, globalRetentionDays] = await Promise.all([
    db`SELECT * FROM project_traffic_audit_policies WHERE project_id = ${projectId}`,
    getGlobalTrafficAuditRetentionDays(db),
  ]);
  const policy = mapPolicyRow(projectId, policyRows?.[0] as Record<string, unknown> | undefined, globalRetentionDays);
  // Never expand allow_egress; if egress is disabled, traffic audit stays off for target traffic.
  const effectiveEnabled = allowEgress && policy.enabled;
  return {
    enabled: effectiveEnabled,
    allow_tls_decryption: effectiveEnabled && policy.allow_tls_decryption,
    retention_days: policy.retention_days,
    retention_days_source: policy.retention_days_source,
    authorized_scope: policy.authorized_scope,
  };
}

export type TrafficAuditPolicyPatch = Partial<{
  enabled: boolean;
  allow_tls_decryption: boolean;
  authorized_scope: TrafficAuditPolicy["authorized_scope"];
  /** 整数 1..3650 设置项目级覆盖；null 清除覆盖并继承全局配置。 */
  retention_days: number | null;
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
  const [existingRows, globalRetentionDays] = await Promise.all([
    tx`SELECT * FROM project_traffic_audit_policies WHERE project_id = ${projectId} FOR UPDATE`,
    getGlobalTrafficAuditRetentionDays(tx),
  ]);
  const before = mapPolicyRow(
    projectId,
    existingRows?.[0] as Record<string, unknown> | undefined,
    globalRetentionDays,
  );
  const enabled = patch.enabled ?? before.enabled;
  const allowTlsDecryption = enabled ? (patch.allow_tls_decryption ?? before.allow_tls_decryption) : false;
  const authorizedScope = patch.authorized_scope ?? before.authorized_scope;
  const retentionDaysOverride = patch.retention_days === undefined
    ? before.retention_days_override
    : patch.retention_days;
  const [saved] = await tx`
    INSERT INTO project_traffic_audit_policies (
      project_id, enabled, allow_tls_decryption, authorized_scope_json,
      retention_days, updated_by, updated_at
    ) VALUES (
      ${projectId}, ${enabled}, ${allowTlsDecryption}, ${tx.json(authorizedScope as never)},
      ${retentionDaysOverride}, ${actorName}, now()
    )
    ON CONFLICT (project_id) DO UPDATE SET
      enabled = EXCLUDED.enabled,
      allow_tls_decryption = EXCLUDED.allow_tls_decryption,
      authorized_scope_json = EXCLUDED.authorized_scope_json,
      retention_days = EXCLUDED.retention_days,
      updated_by = EXCLUDED.updated_by,
      updated_at = now()
    RETURNING *`;
  const after = mapPolicyRow(projectId, saved as Record<string, unknown>, globalRetentionDays);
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
      capture_mode, status, decryption_authorized, policy_snapshot_json,
      alert_code, alert_message
    ) VALUES (
      ${input.projectId}, ${input.canvasId}, ${input.jobId}, ${input.attemptId},
      ${input.agentInstanceId ?? null}, ${input.agentRole ?? "unknown"},
      ${input.captureMode}, ${status}, ${input.decryptionAuthorized},
      ${db.json((input.policySnapshot ?? {}) as never)},
      ${input.alertCode ?? null}, ${input.alertMessage ?? null}
    )
    ON CONFLICT (job_id, attempt_id) DO UPDATE SET
      capture_mode = EXCLUDED.capture_mode,
      status = EXCLUDED.status,
      decryption_authorized = EXCLUDED.decryption_authorized,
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

async function validateBodyBlobRef(
  ref: TrafficBodyBlobRef | null | undefined,
  projectId: string,
  attemptId: string,
  store: BlobStore,
): Promise<TrafficBodyBlobRef | null> {
  if (!ref) return null;
  const safeKey = assertTrafficEvidenceBlobUri(String(ref.blob_key ?? ""));
  const expectedPrefix = `traffic-evidence/${projectId.toLowerCase()}/${attemptId.toLowerCase()}/`;
  if (!safeKey.startsWith(expectedPrefix)) {
    throw new Error("traffic_body_blob_scope_mismatch");
  }
  const sha = String(ref.sha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) {
    throw new Error("traffic_body_blob_invalid_sha256");
  }
  if (!safeKey.endsWith(`/${sha}`)) {
    throw new Error("traffic_body_blob_digest_mismatch");
  }
  const bytes = Number(ref.bytes);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("traffic_body_blob_invalid_bytes");
  }
  const uploaded = getTrafficAuditUploadedBlob(attemptId, safeKey);
  if (uploaded) {
    if (uploaded.sha256 !== sha || uploaded.bytes !== bytes) {
      throw new Error("traffic_body_blob_metadata_mismatch");
    }
  } else {
    const exists = await store.exists(safeKey).catch(() => false);
    if (!exists) {
      throw new Error("traffic_body_blob_not_found");
    }
  }
  return {
    blob_key: safeKey,
    sha256: sha,
    bytes,
    ...(ref.content_type !== undefined ? { content_type: ref.content_type } : {}),
  };
}

async function normalizeAndValidateRawPayload(
  rawPayload: RawTrafficPayload | null | undefined,
  projectId: string,
  attemptId: string,
  store: BlobStore,
): Promise<{ payload: RawTrafficPayload | null; auxiliaryBlobKeys: string[]; auxiliaryBlobBytes: number }> {
  if (!rawPayload) {
    return { payload: null, auxiliaryBlobKeys: [], auxiliaryBlobBytes: 0 };
  }
  const auxKeys: string[] = [];
  let auxBytes = 0;
  let nextPayload: RawTrafficPayload = rawPayload;
  if (rawPayload.request?.body_blob) {
    const validated = await validateBodyBlobRef(rawPayload.request.body_blob, projectId, attemptId, store);
    if (validated) {
      auxKeys.push(validated.blob_key);
      auxBytes += validated.bytes;
      nextPayload = {
        ...nextPayload,
        request: {
          ...nextPayload.request,
          body_blob: validated,
          body_bytes: validated.bytes,
        },
      };
    }
  }
  if (rawPayload.response?.body_blob) {
    const validated = await validateBodyBlobRef(rawPayload.response.body_blob, projectId, attemptId, store);
    if (validated) {
      if (!auxKeys.includes(validated.blob_key)) auxKeys.push(validated.blob_key);
      auxBytes += validated.bytes;
      nextPayload = {
        ...nextPayload,
        response: {
          ...nextPayload.response,
          body_blob: validated,
          body_bytes: validated.bytes,
        },
      };
    }
  }
  return { payload: nextPayload, auxiliaryBlobKeys: auxKeys, auxiliaryBlobBytes: auxBytes };
}

export async function ingestTrafficRecordIdempotent(
  input: IngestTrafficRecordInput,
  options: {
    db?: Db;
    blobStore?: BlobStore;
    retentionDays?: number;
    preloadedPolicy?: TrafficAuditPolicy | null;
  } = {},
): Promise<IngestTrafficRecordResult> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const policy = options.preloadedPolicy !== undefined
    ? options.preloadedPolicy
    : await getProjectTrafficAuditPolicy(input.projectId, db);
  const retentionDays = options.retentionDays ?? policy?.retention_days ?? DEFAULT_RETENTION_DAYS;

  const { agentInstanceId, attributionStatus } = resolveAttribution(input.agentInstanceId, input.attributionStatus);
  const pathEvidence = normalizePathEvidence(input.pathEvidence, input.targetHost, input.targetPort);
  const cleanedPathQuery = input.pathQuery ?? null;
  const scrubbedSummary = { ...(input.summary ?? {}) } as Record<string, unknown>;
  const scrubbedDns = input.dnsEvidence ?? null;
  const { payload: scrubbedPayload, auxiliaryBlobKeys, auxiliaryBlobBytes } = await normalizeAndValidateRawPayload(
    input.rawPayload,
    input.projectId,
    input.attemptId,
    store,
  );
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

  // Fast idempotency check before writing blobs: an already-committed identical seq
  // is acknowledged once without double-charging session counters, while differing
  // attribution, observed_at, metadata, or payload fails explicitly with 409.
  const [existingBefore] = await db`
    SELECT * FROM traffic_evidence_records
    WHERE job_id = ${input.jobId} AND attempt_id = ${input.attemptId} AND seq = ${input.seq}
    LIMIT 1`;
  if (existingBefore) {
    const verdict = compareExistingTrafficRecord(existingBefore as Record<string, unknown>, incomingFingerprint);
    if (verdict.kind === "conflict") {
      throw new TrafficAuditSeqConflictError(input.jobId, input.attemptId, input.seq, verdict.mismatchedFields);
    }
    for (const key of auxiliaryBlobKeys) {
      markTrafficAuditUploadedBlobCommitted(input.attemptId, key);
    }
    return {
      record: mapEvidenceRow(existingBefore as Record<string, unknown>),
      outcome: verdict.kind === "degraded_duplicate" ? "degraded_duplicate" : "duplicate",
    };
  }

  // Within the configured retention window, store all traffic regardless of payload size.
  let blobKey: string | null = null;
  let blobSha256: string | null = null;
  let blobBytes = auxiliaryBlobBytes;
  const captureStatus: CaptureStatus = input.captureStatus;
  const visibilityReason = input.visibilityReason ?? null;

  if (serializedPayload && candidateBlobSha256) {
    blobSha256 = candidateBlobSha256;
    blobKey = trafficEvidenceBlobUri(input.projectId, input.attemptId, blobSha256);
    await store.put(blobKey, serializedPayload, { contentType: "application/json" });
    blobBytes += serializedPayload.byteLength;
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
        blob_key, auxiliary_blob_keys, blob_sha256, blob_bytes, expires_at, observed_at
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
        ${blobKey}, ${auxiliaryBlobKeys}::text[], ${blobSha256}, ${blobBytes}, ${expiresAt}, ${observedAt}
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
        records_captured, records_dropped, bytes_captured,
        alert_code, alert_message
      ) VALUES (
        ${input.projectId}, ${input.canvasId}, ${input.jobId}, ${input.attemptId},
        ${agentInstanceId}, ${input.agentRole ?? "unknown"},
        ${policy?.allow_tls_decryption ? "mitmproxy_transparent" : "metadata_only"},
        ${captureStatus === "capture_failed" ? "failed" : captureStatus === "truncated" ? "incomplete" : "active"},
        ${Boolean(policy?.allow_tls_decryption)},
        1, 0, ${blobBytes},
        ${null}, ${null}
      )
      ON CONFLICT (job_id, attempt_id) DO UPDATE SET
        records_captured = traffic_capture_sessions.records_captured + 1,
        bytes_captured = traffic_capture_sessions.bytes_captured + ${blobBytes},
        status = CASE
          WHEN ${captureStatus === "capture_failed"} THEN 'failed'
          WHEN ${captureStatus === "truncated"} AND traffic_capture_sessions.status = 'active' THEN 'incomplete'
          ELSE traffic_capture_sessions.status
        END,
        updated_at = now()`;

    return { row: row as Record<string, unknown>, outcome: "inserted" as const };
  });

  for (const key of auxiliaryBlobKeys) {
    markTrafficAuditUploadedBlobCommitted(input.attemptId, key);
  }

  return {
    record: mapEvidenceRow(txResult.row),
    outcome: txResult.outcome,
  };
}

/**
 * 批量高效写入一个 sidecar 批次：
 * 1) 整个批次只查询一次项目保留策略与全局默认值；
 * 2) 并发写小信封到 BlobStore（无全表 SUM 扫描），显著降低批次耗时避免 shipper 超时丢包；
 * 3) 按序保持每条记录的 409 seq 冲突语义与幂等计数。
 */
export async function ingestTrafficRecordsBatch(
  records: readonly IngestTrafficRecordInput[],
  options: { db?: Db; blobStore?: BlobStore; retentionDays?: number } = {},
): Promise<{
  ingested: number;
  duplicates: number;
  degradedDuplicates: number;
  conflict?: TrafficAuditSeqConflictError;
}> {
  if (records.length === 0) {
    return { ingested: 0, duplicates: 0, degradedDuplicates: 0 };
  }
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const first = records[0]!;
  const policy = await getProjectTrafficAuditPolicy(first.projectId, db);
  const retentionDays = options.retentionDays ?? policy?.retention_days ?? DEFAULT_RETENTION_DAYS;

  // Pre-prepare & upload envelopes concurrently with bounded parallelism before sequential DB commits.
  const prepared = await runWithConcurrency(records, BATCH_BLOB_PUT_CONCURRENCY, async (item) => {
    const { payload, auxiliaryBlobKeys, auxiliaryBlobBytes } = await normalizeAndValidateRawPayload(
      item.rawPayload,
      item.projectId,
      item.attemptId,
      store,
    );
    const serialized = payload ? Buffer.from(JSON.stringify(payload), "utf8") : null;
    const sha256 = serialized ? createHash("sha256").update(serialized).digest("hex") : null;
    let blobKey: string | null = null;
    if (serialized && sha256) {
      blobKey = trafficEvidenceBlobUri(item.projectId, item.attemptId, sha256);
      await store.put(blobKey, serialized, { contentType: "application/json" });
    }
    return { item, payload, serialized, sha256, blobKey, auxiliaryBlobKeys, auxiliaryBlobBytes };
  });

  let ingested = 0;
  let duplicates = 0;
  let degradedDuplicates = 0;

  for (const entry of prepared) {
    const { item, payload, serialized, sha256, blobKey, auxiliaryBlobKeys, auxiliaryBlobBytes } = entry;
    const { agentInstanceId, attributionStatus } = resolveAttribution(item.agentInstanceId, item.attributionStatus);
    const pathEvidence = normalizePathEvidence(item.pathEvidence, item.targetHost, item.targetPort);
    const cleanedPathQuery = item.pathQuery ?? null;
    const scrubbedSummary = { ...(item.summary ?? {}) } as Record<string, unknown>;
    const scrubbedDns = item.dnsEvidence ?? null;
    scrubbedSummary.response_mime = classifyMimeCategory(
      extractResponseContentType(payload),
      item.protocol,
      cleanedPathQuery,
    );
    scrubbedSummary.has_params = detectHasParams(cleanedPathQuery, scrubbedSummary, payload);
    const blobBytes = auxiliaryBlobBytes + (serialized?.byteLength ?? 0);

    const incomingFingerprint: IncomingTrafficRecordFingerprint = {
      agentInstanceId,
      agentRole: item.agentRole ?? "unknown",
      attributionStatus,
      observedAt: item.observedAt ?? null,
      trafficClass: item.trafficClass,
      protocol: item.protocol,
      captureStatus: item.captureStatus,
      visibilityReason: item.visibilityReason ?? null,
      method: item.method ?? null,
      scheme: item.scheme ?? null,
      targetHost: pathEvidence.target_host,
      targetPort: pathEvidence.target_port,
      pathQuery: cleanedPathQuery,
      statusCode: item.statusCode ?? null,
      dnsEvidence: scrubbedDns as Record<string, unknown> | null,
      blobSha256: sha256,
    };

    const observedAt = item.observedAt ? new Date(item.observedAt) : new Date();
    const expiresAt = new Date(observedAt.getTime() + retentionDays * 86_400_000);

    try {
      const outcome = await db.begin(async (txRaw) => {
        const tx = txRaw as unknown as Db;
        const [row] = await tx`
          INSERT INTO traffic_evidence_records (
            project_id, canvas_id, job_id, attempt_id, seq,
            agent_instance_id, agent_role, attribution_status,
            traffic_class, protocol, capture_status, visibility_reason,
            method, scheme, target_host, target_port, path_query, status_code,
            observed_proxy_entry, observed_target_ip, observed_egress_ip,
            path_evidence_json, dns_evidence_json, summary_json,
            blob_key, auxiliary_blob_keys, blob_sha256, blob_bytes, expires_at, observed_at
          ) VALUES (
            ${item.projectId}, ${item.canvasId}, ${item.jobId}, ${item.attemptId}, ${item.seq},
            ${agentInstanceId}, ${item.agentRole ?? "unknown"}, ${attributionStatus},
            ${item.trafficClass}, ${item.protocol}, ${item.captureStatus}, ${item.visibilityReason ?? null},
            ${item.method ?? null}, ${item.scheme ?? null},
            ${pathEvidence.target_host}, ${pathEvidence.target_port},
            ${cleanedPathQuery}, ${item.statusCode ?? null},
            ${pathEvidence.observed_proxy_entry},
            ${pathEvidence.observed_target_ip === "unknown" ? null : pathEvidence.observed_target_ip},
            ${pathEvidence.observed_egress_ip === "unknown" ? null : pathEvidence.observed_egress_ip},
            ${tx.json(pathEvidence as never)},
            ${scrubbedDns ? tx.json(scrubbedDns as never) : null},
            ${tx.json(scrubbedSummary as never)},
            ${blobKey}, ${auxiliaryBlobKeys}::text[], ${sha256}, ${blobBytes}, ${expiresAt}, ${observedAt}
          )
          ON CONFLICT (job_id, attempt_id, seq) DO NOTHING
          RETURNING id`;

        if (!row) {
          const [existingRace] = await tx`
            SELECT * FROM traffic_evidence_records
            WHERE job_id = ${item.jobId} AND attempt_id = ${item.attemptId} AND seq = ${item.seq}
            LIMIT 1`;
          if (!existingRace) {
            throw new Error(`traffic evidence seq ${item.seq} conflict lookup returned no row`);
          }
          const verdict = compareExistingTrafficRecord(existingRace as Record<string, unknown>, incomingFingerprint);
          if (verdict.kind === "conflict") {
            throw new TrafficAuditSeqConflictError(item.jobId, item.attemptId, item.seq, verdict.mismatchedFields);
          }
          return verdict.kind === "degraded_duplicate" ? ("degraded_duplicate" as const) : ("duplicate" as const);
        }

        await tx`
          INSERT INTO traffic_capture_sessions (
            project_id, canvas_id, job_id, attempt_id, agent_instance_id, agent_role,
            capture_mode, status, decryption_authorized,
            records_captured, records_dropped, bytes_captured,
            alert_code, alert_message
          ) VALUES (
            ${item.projectId}, ${item.canvasId}, ${item.jobId}, ${item.attemptId},
            ${agentInstanceId}, ${item.agentRole ?? "unknown"},
            ${policy?.allow_tls_decryption ? "mitmproxy_transparent" : "metadata_only"},
            ${item.captureStatus === "capture_failed" ? "failed" : item.captureStatus === "truncated" ? "incomplete" : "active"},
            ${Boolean(policy?.allow_tls_decryption)},
            1, 0, ${blobBytes},
            ${null}, ${null}
          )
          ON CONFLICT (job_id, attempt_id) DO UPDATE SET
            records_captured = traffic_capture_sessions.records_captured + 1,
            bytes_captured = traffic_capture_sessions.bytes_captured + ${blobBytes},
            status = CASE
              WHEN ${item.captureStatus === "capture_failed"} THEN 'failed'
              WHEN ${item.captureStatus === "truncated"} AND traffic_capture_sessions.status = 'active' THEN 'incomplete'
              ELSE traffic_capture_sessions.status
            END,
            updated_at = now()`;

        return "inserted" as const;
      });
      for (const key of auxiliaryBlobKeys) {
        markTrafficAuditUploadedBlobCommitted(item.attemptId, key);
      }
      if (outcome === "inserted") ingested += 1;
      else if (outcome === "degraded_duplicate") degradedDuplicates += 1;
      else duplicates += 1;
    } catch (error) {
      if (error instanceof TrafficAuditSeqConflictError) {
        return { ingested, duplicates, degradedDuplicates, conflict: error };
      }
      throw error;
    }
  }

  return { ingested, duplicates, degradedDuplicates };
}

export async function ingestTrafficRecord(
  input: IngestTrafficRecordInput,
  options: { db?: Db; blobStore?: BlobStore; retentionDays?: number } = {},
): Promise<TrafficEvidenceSummary> {
  return (await ingestTrafficRecordIdempotent(input, options)).record;
}

function computeCaptureState(
  observedCount: number,
  sessions: readonly TrafficCaptureSessionRecord[],
): TaskTrafficCaptureState {
  if (sessions.some((s) => s.status === "failed")) return "failed";
  if (sessions.some((s) => s.status === "storage_full" || s.status === "incomplete" || s.status === "restarted" || s.records_dropped > 0)) {
    return "incomplete";
  }
  if (observedCount > 0) return "observed";
  if (sessions.length === 0 || sessions.every((s) => s.status === "not_attached" || s.capture_mode === "disabled" || s.capture_mode === "unavailable")) {
    return "not_attached";
  }
  return "no_traffic_observed";
}

function historyTabProtocols(tab: TrafficQueryFilters["historyTab"]): string[] | null {
  if (!tab || tab === "all") return null;
  if (tab === "http") return ["http", "https", "sse"];
  if (tab === "websocket") return ["ws", "wss"];
  if (tab === "dns") return ["dns_udp", "dns_tcp", "doh_dot"];
  return ["tcp", "udp", "unknown"];
}

type SqlFragment = ReturnType<Db>;

function joinSqlConditions(db: Db, fragments: SqlFragment[]): SqlFragment | null {
  if (fragments.length === 0) return null;
  return fragments.reduce((acc, cur) => db`${acc} ${cur}`);
}

/** 将所有非正文全文检索类 Burp 筛选下推到 SQL，彻底消除 500 行上限与不必要的 Blob 读盘。 */
function buildBurpSqlPredicate(db: Db, filters: TrafficQueryFilters): SqlFragment | null {
  const parts: SqlFragment[] = [];

  const tabProtos = historyTabProtocols(filters.historyTab);
  if (tabProtos) {
    parts.push(db`AND r.protocol = ANY(${tabProtos}::text[])`);
  }

  if (filters.methods && filters.methods.length > 0) {
    const methods = [...new Set(filters.methods.map((m) => m.toUpperCase()))];
    parts.push(db`AND UPPER(COALESCE(r.method, '')) = ANY(${methods}::text[])`);
  }

  if (filters.statusClasses && filters.statusClasses.length > 0) {
    const branches: SqlFragment[] = [];
    for (const cls of filters.statusClasses) {
      if (cls === "2xx") branches.push(db`(r.status_code >= 200 AND r.status_code < 300)`);
      else if (cls === "3xx") branches.push(db`(r.status_code >= 300 AND r.status_code < 400)`);
      else if (cls === "4xx") branches.push(db`(r.status_code >= 400 AND r.status_code < 500)`);
      else if (cls === "5xx") branches.push(db`(r.status_code >= 500 AND r.status_code < 600)`);
      else branches.push(db`(r.status_code IS NULL OR r.status_code < 200 OR r.status_code >= 600)`);
    }
    if (branches.length > 0) {
      const joined = branches.reduce((acc, cur) => db`${acc} OR ${cur}`);
      parts.push(db`AND (${joined})`);
    }
  }

  if (filters.protocols && filters.protocols.length > 0) {
    parts.push(db`AND r.protocol = ANY(${filters.protocols}::text[])`);
  }

  if (filters.captureStatuses && filters.captureStatuses.length > 0) {
    parts.push(db`AND (
      CASE
        WHEN r.deleted_at IS NOT NULL THEN 'deleted'
        WHEN r.expires_at <= now() THEN 'expired'
        ELSE r.capture_status
      END
    ) = ANY(${filters.captureStatuses}::text[])`);
  }

  if (filters.trafficClasses && filters.trafficClasses.length > 0) {
    parts.push(db`AND r.traffic_class = ANY(${filters.trafficClasses}::text[])`);
  }

  if (filters.targetHosts && filters.targetHosts.length > 0) {
    const hosts = [...new Set(filters.targetHosts.map((h) => h.toLowerCase()))];
    parts.push(db`AND LOWER(COALESCE(r.target_host, '')) = ANY(${hosts}::text[])`);
  }

  if (filters.targetIps && filters.targetIps.length > 0) {
    const includeUnknown = filters.targetIps.includes("__unknown__") || filters.targetIps.includes("unknown");
    const concrete = filters.targetIps.filter((v) => v !== "__unknown__" && v !== "unknown");
    if (includeUnknown && concrete.length > 0) {
      parts.push(db`AND (r.observed_target_ip IS NULL OR r.observed_target_ip = ANY(${concrete}::text[]))`);
    } else if (includeUnknown) {
      parts.push(db`AND r.observed_target_ip IS NULL`);
    } else if (concrete.length > 0) {
      parts.push(db`AND r.observed_target_ip = ANY(${concrete}::text[])`);
    }
  }

  if (filters.egressIps && filters.egressIps.length > 0) {
    const includeUnknown = filters.egressIps.includes("__unknown__") || filters.egressIps.includes("unknown");
    const concrete = filters.egressIps.filter((v) => v !== "__unknown__" && v !== "unknown");
    if (includeUnknown && concrete.length > 0) {
      parts.push(db`AND (r.observed_egress_ip IS NULL OR r.observed_egress_ip = ANY(${concrete}::text[]))`);
    } else if (includeUnknown) {
      parts.push(db`AND r.observed_egress_ip IS NULL`);
    } else if (concrete.length > 0) {
      parts.push(db`AND r.observed_egress_ip = ANY(${concrete}::text[])`);
    }
  }

  if (filters.agentInstanceIds && filters.agentInstanceIds.length > 0) {
    const includeUnknown = filters.agentInstanceIds.includes("__unknown__");
    const concrete = filters.agentInstanceIds.filter((v) => v !== "__unknown__");
    if (includeUnknown && concrete.length > 0) {
      parts.push(db`AND (r.agent_instance_id IS NULL OR r.agent_instance_id = ANY(${concrete}::text[]))`);
    } else if (includeUnknown) {
      parts.push(db`AND r.agent_instance_id IS NULL`);
    } else if (concrete.length > 0) {
      parts.push(db`AND r.agent_instance_id = ANY(${concrete}::text[])`);
    }
  }

  if (filters.hasParams) {
    parts.push(db`AND (
      (r.summary_json->>'has_params') = 'true'
      OR (r.path_query LIKE '%?%' AND NULLIF(BTRIM(split_part(r.path_query, '?', 2)), '') IS NOT NULL)
      OR (CASE WHEN (r.summary_json->>'request_bytes') ~ '^[0-9]+$' THEN (r.summary_json->>'request_bytes')::bigint > 0 ELSE false END)
    )`);
  }

  if (filters.mimeTypes && filters.mimeTypes.length > 0) {
    parts.push(db`AND COALESCE(r.summary_json->>'response_mime', 'other') = ANY(${filters.mimeTypes}::text[])`);
  }

  if (filters.showExtensions && filters.showExtensions.length > 0) {
    const allowed = [...new Set(filters.showExtensions.map((e) => e.replace(/^\./, "").toLowerCase()).filter(Boolean))];
    if (allowed.length > 0) {
      parts.push(db`AND LOWER((regexp_match(regexp_replace(split_part(split_part(COALESCE(r.path_query, ''), '?', 1), '#', 1), '^.*/', ''), '^.+\\.([A-Za-z0-9]{1,12})$'))[1]) = ANY(${allowed}::text[])`);
    }
  }

  if (filters.hideExtensions && filters.hideExtensions.length > 0) {
    const hidden = [...new Set(filters.hideExtensions.map((e) => e.replace(/^\./, "").toLowerCase()).filter(Boolean))];
    if (hidden.length > 0) {
      parts.push(db`AND (
        LOWER((regexp_match(regexp_replace(split_part(split_part(COALESCE(r.path_query, ''), '?', 1), '#', 1), '^.*/', ''), '^.+\\.([A-Za-z0-9]{1,12})$'))[1]) IS NULL
        OR NOT (LOWER((regexp_match(regexp_replace(split_part(split_part(COALESCE(r.path_query, ''), '?', 1), '#', 1), '^.*/', ''), '^.+\\.([A-Za-z0-9]{1,12})$'))[1]) = ANY(${hidden}::text[]))
      )`);
    }
  }

  if (filters.inScopeOnly) {
    parts.push(db`AND r.traffic_class = 'target'
      AND NOT EXISTS (
        SELECT 1
        FROM project_traffic_audit_policies p_scope
        WHERE p_scope.project_id = r.project_id
          AND jsonb_typeof(p_scope.authorized_scope_json->'targets') = 'array'
          AND jsonb_array_length(p_scope.authorized_scope_json->'targets') > 0
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(p_scope.authorized_scope_json->'targets') AS t(pattern)
            WHERE BTRIM(t.pattern) <> ''
              AND r.target_host IS NOT NULL
              AND (
                (LOWER(BTRIM(t.pattern)) LIKE '*.%'
                  AND LOWER(BTRIM(r.target_host)) LIKE '%' || SUBSTRING(LOWER(BTRIM(t.pattern)) FROM 2)
                  AND LENGTH(LOWER(BTRIM(r.target_host))) > LENGTH(SUBSTRING(LOWER(BTRIM(t.pattern)) FROM 2)))
                OR LOWER(BTRIM(r.target_host)) = LOWER(BTRIM(t.pattern))
              )
          )
      )`);
  }

  return joinSqlConditions(db, parts);
}

async function queryTrafficSessionsForScope(
  db: Db,
  resolvedScope: ReturnType<typeof resolveTrafficScope>,
): Promise<TrafficCaptureSessionRecord[]> {
  const sessionRows = await db`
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
    LIMIT 100`;
  return sessionRows.map((row) => mapSessionRow(row as Record<string, unknown>));
}

async function queryTrafficFacetsPayload(
  db: Db,
  resolvedScope: ReturnType<typeof resolveTrafficScope>,
): Promise<TrafficQueryFacets> {
  const [facetRows, scopeFacets] = await Promise.all([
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
  ]);
  const collectUnique = (key: string) =>
    [...new Set(facetRows.map((r) => (r as Record<string, unknown>)[key]).filter((v): v is string => typeof v === "string" && v.length > 0))].sort();
  return {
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
}

/** 独立 Facets / 会话 / 精确总数查询接口，供前端异步拉取而不阻塞主列表首屏与滚动翻页。 */
export async function queryTrafficFacets(
  filters: TrafficQueryFilters,
  db: Db = defaultSql,
): Promise<TrafficFacetsResult> {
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
  const extraSql = buildBurpSqlPredicate(db, filters);

  const countQuery = extraSql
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
          AND (${toTs}::timestamptz IS NULL OR r.observed_at <= ${toTs})
          ${extraSql}`
    : db`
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
          AND (${toTs}::timestamptz IS NULL OR r.observed_at <= ${toTs})`;

  const [sessions, facets, countRows] = await Promise.all([
    queryTrafficSessionsForScope(db, resolvedScope),
    queryTrafficFacetsPayload(db, resolvedScope),
    countQuery,
  ]);
  const total = Number((countRows?.[0] as Record<string, unknown> | undefined)?.total ?? 0);
  return {
    total,
    capture_state: computeCaptureState(total, sessions),
    sessions,
    facets,
  };
}

/** 读取用于检索或详情预览的受控 RawTrafficPayload（大 body_blob 只读取前 256 KiB）。 */
async function hydrateRawPayloadPreview(
  store: BlobStore,
  envelopeKey: string,
  expectedSha256: string | null,
  maxPreviewBytes = TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES,
): Promise<{ payload: RawTrafficPayload; sha256: string } | null> {
  const bytes = await store.get(envelopeKey);
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 && actualSha !== expectedSha256) {
    return null;
  }
  const payload = JSON.parse(bytes.toString("utf8")) as RawTrafficPayload;

  const hydratePart = async (
    part: RawTrafficPayload["request"] | RawTrafficPayload["response"] | null | undefined,
  ) => {
    if (!part) return part;
    if (part.body_blob?.blob_key) {
      try {
        const { buffer, truncated } = await readBlobPrefix(store, part.body_blob.blob_key, maxPreviewBytes);
        return {
          ...part,
          body_base64: buffer.toString("base64"),
          body_bytes: part.body_blob.bytes,
          body_truncated: truncated || part.body_blob.bytes > buffer.byteLength,
        };
      } catch {
        return {
          ...part,
          body_base64: null,
          body_bytes: part.body_blob.bytes,
          body_truncated: true,
        };
      }
    }
    if (part.body_base64) {
      const approxRawBytes = Math.floor((part.body_base64.length * 3) / 4);
      if (approxRawBytes > INLINE_PREVIEW_TRUNCATE_THRESHOLD_BYTES) {
        const decoded = Buffer.from(part.body_base64, "base64");
        if (decoded.byteLength > maxPreviewBytes) {
          return {
            ...part,
            body_base64: decoded.subarray(0, maxPreviewBytes).toString("base64"),
            body_bytes: decoded.byteLength,
            body_truncated: true,
          };
        }
      }
    }
    return part;
  };

  const hydratedRequest = payload.request ? await hydratePart(payload.request) : payload.request;
  const hydratedResponse = payload.response ? await hydratePart(payload.response) : payload.response;
  return {
    payload: {
      ...payload,
      ...(hydratedRequest !== undefined ? { request: hydratedRequest as RawTrafficPayload["request"] } : {}),
      ...(hydratedResponse !== undefined ? { response: hydratedResponse as RawTrafficPayload["response"] } : {}),
    },
    sha256: actualSha,
  };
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

  // All structured Burp filters (tabs, methods, statusClasses, mimeTypes, extensions,
  // target/egress IPs, hosts, protocols, captureStatuses, trafficClasses, hasParams,
  // inScopeOnly) run directly in SQL with full index & cursor pagination support.
  // Only free-text/regex `q` search runs a bounded newest-first post-filter window (#1609).
  const hasBurpPostFilter = Boolean(searchMatcher);
  const includeFacets = filters.includeFacets !== false;
  const includeTotal = filters.includeTotal !== false;
  const needWindowCount = hasBurpPostFilter || includeTotal;
  const extraSql = buildBurpSqlPredicate(db, filters);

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

  const runMainQuery = () => {
    if (needWindowCount && !extraSql) {
      return db`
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
    }
    if (needWindowCount && extraSql) {
      return db`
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
          ${extraSql}
          AND (
            ${cursorObservedAtUs}::timestamptz IS NULL
            OR (${sortDir === "asc"}::boolean AND (r.observed_at, r.seq, r.id) > (${cursorObservedAtUs}::timestamptz, ${cursorSeq}::integer, ${cursorId}::uuid))
            OR (${sortDir === "desc"}::boolean AND (r.observed_at, r.seq, r.id) < (${cursorObservedAtUs}::timestamptz, ${cursorSeq}::integer, ${cursorId}::uuid))
          )
        ${orderByClause}
        LIMIT ${fetchLimit} OFFSET ${fetchOffset}`;
    }
    // Fast index-backed lazy-load path: NO COUNT(*) OVER(), pure LIMIT limit + 1 seek!
    if (extraSql) {
      return db`
        SELECT
          r.*,
          to_char(r.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_observed_at,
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
          ${extraSql}
          AND (
            ${cursorObservedAtUs}::timestamptz IS NULL
            OR (${sortDir === "asc"}::boolean AND (r.observed_at, r.seq, r.id) > (${cursorObservedAtUs}::timestamptz, ${cursorSeq}::integer, ${cursorId}::uuid))
            OR (${sortDir === "desc"}::boolean AND (r.observed_at, r.seq, r.id) < (${cursorObservedAtUs}::timestamptz, ${cursorSeq}::integer, ${cursorId}::uuid))
          )
        ${orderByClause}
        LIMIT ${fetchLimit} OFFSET ${fetchOffset}`;
    }
    return db`
      SELECT
        r.*,
        to_char(r.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_observed_at,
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
  };

  const rows = await runMainQuery();

  let total: number | null;
  let items: TrafficEvidenceSummary[];
  let hasMore: boolean;
  let nextCursor: string | null = null;
  let searchWindow: TrafficSearchWindowMeta | undefined;
  let scopeTotalCandidates = needWindowCount
    ? (rows.length > 0 ? Number((rows[0] as Record<string, unknown>)._total ?? rows.length) : 0)
    : rows.length;

  if (!hasBurpPostFilter) {
    hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    total = includeTotal ? scopeTotalCandidates : null;
    items = pageRows.map((row) => mapEvidenceRow(row as Record<string, unknown>));
    if (hasMore && pageRows.length > 0) {
      const tailKey = extractRowCursorKey(pageRows[pageRows.length - 1] as Record<string, unknown>);
      nextCursor = encodeTrafficCursor({ ...tailKey, sortDir });
    }
  } else {
    const needPayload = needsPayloadForBurpFilter({
      q: filters.q,
      searchIn: filters.searchIn,
    });
    const store = needPayload ? (blobStore ?? getTrafficEvidenceBlobStore()) : null;

    const evaluated = await runWithConcurrency(
      rows as Array<Record<string, unknown>>,
      store ? PAYLOAD_SEARCH_CONCURRENCY : 1,
      async (row) => {
        const mapped = mapEvidenceRow(row);
        let payload: RawTrafficPayload | null = null;
        if (store && mapped.has_raw_payload && row.blob_key) {
          try {
            const hydrated = await hydrateRawPayloadPreview(
              store,
              String(row.blob_key),
              null,
              TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES,
            );
            payload = hydrated?.payload ?? null;
          } catch {
            payload = null;
          }
        }
        const verdict = evaluateBurpFilters(
          mapped,
          payload,
          {
            q: filters.q,
            searchIn: filters.searchIn,
            regex: filters.regex,
            caseSensitive: filters.caseSensitive,
            negativeSearch: filters.negativeSearch,
          },
          searchMatcher,
        );
        if (!verdict.matched) return null;
        return {
          item: verdict.matchedIn.length > 0 ? { ...mapped, matched_in: verdict.matchedIn } : mapped,
          cursorKey: extractRowCursorKey(row),
        };
      },
    );

    const matched = evaluated.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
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

  const needSessions = includeFacets || !decodedCursor;
  const needFullCount = Boolean(sqlCursor && includeTotal);

  const [sessions, facets, fullCountRows] = await Promise.all([
    needSessions ? queryTrafficSessionsForScope(db, resolvedScope) : Promise.resolve([] as TrafficCaptureSessionRecord[]),
    includeFacets ? queryTrafficFacetsPayload(db, resolvedScope) : Promise.resolve(undefined),
    needFullCount
      ? (extraSql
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
              AND (${toTs}::timestamptz IS NULL OR r.observed_at <= ${toTs})
              ${extraSql}`
        : db`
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
              AND (${toTs}::timestamptz IS NULL OR r.observed_at <= ${toTs})`)
      : Promise.resolve(null),
  ]);
  if (needFullCount && fullCountRows && fullCountRows.length > 0) {
    scopeTotalCandidates = Number((fullCountRows[0] as Record<string, unknown>).total ?? 0);
    total = scopeTotalCandidates;
  }

  return {
    items,
    total,
    has_more: hasMore,
    next_cursor: nextCursor,
    capture_state: computeCaptureState(Math.max(total ?? 0, items.length, scopeTotalCandidates), sessions),
    sessions,
    ...(facets ? { facets } : {}),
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
  options: { db?: Db; blobStore?: BlobStore; maxPreviewBytes?: number } = {},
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
  const hydrated = await hydrateRawPayloadPreview(
    store,
    key,
    row.blob_sha256 ? String(row.blob_sha256) : null,
    options.maxPreviewBytes ?? TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES,
  );
  if (!hydrated) return { status: "unavailable" };
  return { status: "ok", record: summary, payload: hydrated.payload, sha256: hydrated.sha256 };
}

export type TrafficDownloadPart = "envelope" | "request" | "response";

/** 流式下载原始流量证据或超大请求/响应体（零整件内存缓冲）。 */
export async function openTrafficEvidenceDownload(
  evidenceId: string,
  actorProjectId: string | null | undefined,
  part: TrafficDownloadPart,
  signal: AbortSignal,
  options: { db?: Db; blobStore?: BlobStore } = {},
): Promise<
  | {
    status: "ok";
    stream: AsyncIterable<Uint8Array>;
    contentType: string;
    filename: string;
    contentLength?: number;
  }
  | { status: "not_found" | "forbidden" | "expired" | "deleted" | "unavailable" | "metadata_only" }
> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const [row] = await db`SELECT * FROM traffic_evidence_records WHERE id = ${evidenceId}`;
  if (!row) return { status: "not_found" };
  if (!projectScopeAllows(actorProjectId, String(row.project_id))) return { status: "forbidden" };
  const summary = mapEvidenceRow(row as Record<string, unknown>);
  if (summary.deleted_at || summary.capture_status === "deleted") return { status: "deleted" };
  if (summary.capture_status === "expired") return { status: "expired" };
  if (!row.blob_key) return { status: "metadata_only" };

  const envelopeKey = String(row.blob_key);
  if (!(await store.exists(envelopeKey).catch(() => false))) return { status: "unavailable" };

  const openBlobIterable = (key: string): AsyncIterable<Uint8Array> => {
    if (store.readStream) return store.readStream(key, signal);
    return (async function* () {
      yield await store.get(key);
    })();
  };

  if (part === "envelope") {
    return {
      status: "ok",
      stream: openBlobIterable(envelopeKey),
      contentType: "application/json; charset=utf-8",
      filename: `traffic-${summary.id}.json`,
    };
  }

  const envelopeBytes = await store.get(envelopeKey);
  const actualSha = createHash("sha256").update(envelopeBytes).digest("hex");
  if (row.blob_sha256 && actualSha !== String(row.blob_sha256)) {
    return { status: "unavailable" };
  }
  const payload = JSON.parse(envelopeBytes.toString("utf8")) as RawTrafficPayload;
  const section = part === "request" ? payload.request : payload.response;
  if (!section) return { status: "metadata_only" };

  const headerCt = section.headers?.find(([k]) => k.toLowerCase() === "content-type")?.[1]?.split(";")[0]?.trim();
  const contentType = section.body_blob?.content_type || headerCt || "application/octet-stream";

  if (section.body_blob?.blob_key) {
    const bodyKey = section.body_blob.blob_key;
    if (!(await store.exists(bodyKey).catch(() => false))) return { status: "unavailable" };
    return {
      status: "ok",
      stream: openBlobIterable(bodyKey),
      contentType,
      filename: `traffic-${summary.id}-${part}.bin`,
      contentLength: section.body_blob.bytes,
    };
  }

  if (section.body_base64) {
    const buf = Buffer.from(section.body_base64, "base64");
    return {
      status: "ok",
      stream: (async function* () {
        yield buf;
      })(),
      contentType,
      filename: `traffic-${summary.id}-${part}.bin`,
      contentLength: buf.byteLength,
    };
  }

  return { status: "metadata_only" };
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
  const result = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const [row] = await tx`SELECT * FROM traffic_evidence_records WHERE id = ${evidenceId} FOR UPDATE`;
    if (!row) return { status: "not_found" as const };
    if (!projectScopeAllows(actorProjectId, String(row.project_id))) return { status: "forbidden" as const };

    const candidateKeys: string[] = [];
    if (row.blob_key) candidateKeys.push(String(row.blob_key));
    if (Array.isArray(row.auxiliary_blob_keys)) {
      for (const aux of row.auxiliary_blob_keys) {
        if (typeof aux === "string" && aux && !candidateKeys.includes(aux)) candidateKeys.push(aux);
      }
    }

    const [updated] = await tx`
      UPDATE traffic_evidence_records
      SET capture_status = 'deleted',
          visibility_reason = ${reason},
          blob_key = NULL,
          auxiliary_blob_keys = '{}',
          blob_bytes = 0,
          deleted_at = COALESCE(deleted_at, now()),
          deleted_by = ${actorName},
          deletion_reason = ${reason}
      WHERE id = ${evidenceId}
      RETURNING *`;

    let keysToDelete = candidateKeys;
    if (candidateKeys.length > 0) {
      const stillReferenced = await tx<Array<{ blob_key: string }>>`
        SELECT DISTINCT ref_key AS blob_key
        FROM (
          SELECT blob_key AS ref_key FROM traffic_evidence_records
          WHERE blob_key = ANY(${candidateKeys}::text[]) AND deleted_at IS NULL
          UNION ALL
          SELECT unnest(auxiliary_blob_keys) AS ref_key FROM traffic_evidence_records
          WHERE auxiliary_blob_keys && ${candidateKeys}::text[] AND deleted_at IS NULL
        ) refs
        WHERE ref_key = ANY(${candidateKeys}::text[])`;
      const referencedSet = new Set(stillReferenced.map((r) => String(r.blob_key)));
      keysToDelete = candidateKeys.filter((k) => !referencedSet.has(k));
    }

    const auditEntry = {
      action: "traffic_audit.evidence.delete",
      projectId: String(row.project_id),
      resourceType: "traffic_evidence",
      resourceId: evidenceId,
      before: { capture_status: row.capture_status, blob_sha256: row.blob_sha256, blob_bytes: row.blob_bytes },
      after: { capture_status: "deleted", deletion_reason: reason, blobs_claimed: keysToDelete.length },
    };
    if (options.req) {
      await recordDurableAudit(options.req, auditEntry, tx);
    } else {
      await recordDurableSystemAudit({ ...auditEntry, actorId: actorName }, tx);
    }
    return { status: "ok" as const, record: mapEvidenceRow(updated as Record<string, unknown>), keysToDelete };
  });

  if (result.status !== "ok") return result;

  let blobDeleted = false;
  if (store.delete) {
    for (const key of result.keysToDelete) {
      if (await store.delete(key).catch(() => false)) {
        blobDeleted = true;
      }
    }
  }
  return { status: "ok", record: result.record, blobDeleted };
}

export async function purgeExpiredTrafficEvidence(
  options: { now?: Date; limit?: number; actorId?: string; db?: Db; blobStore?: BlobStore } = {},
): Promise<{ expiredCount: number; blobsDeleted: number }> {
  const db = options.db ?? defaultSql;
  const store = options.blobStore ?? getTrafficEvidenceBlobStore();
  const now = options.now ?? new Date();
  const limit = Math.min(500, Math.max(1, options.limit ?? 200));

  // 到期记录按保留策略执行物理删除：先在事务内通过 FOR UPDATE SKIP LOCKED 锁定并删除
  // 到期的 traffic_evidence_records 行，汇总主信封与外部流式 body Blob 键，仅在事务提交后
  // 删除不再被任何活跃记录引用的 Blob，避免并发写入/恢复窗口误删原文字节。
  const claimed = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const rows = await tx<Array<{ id: string; blob_key: string | null; auxiliary_blob_keys?: string[] | null }>>`
      WITH candidates AS (
        SELECT id, blob_key, auxiliary_blob_keys
        FROM traffic_evidence_records
        WHERE expires_at <= ${now}
          AND deleted_at IS NULL
        ORDER BY expires_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM traffic_evidence_records target
      USING candidates
      WHERE target.id = candidates.id
      RETURNING target.id, candidates.blob_key, candidates.auxiliary_blob_keys`;

    if (rows.length === 0) {
      return { expiredCount: 0, blobKeysToDelete: [] as string[] };
    }

    const keySet = new Set<string>();
    for (const row of rows) {
      if (row.blob_key) keySet.add(String(row.blob_key));
      if (Array.isArray(row.auxiliary_blob_keys)) {
        for (const aux of row.auxiliary_blob_keys) {
          if (typeof aux === "string" && aux) keySet.add(aux);
        }
      }
    }
    const uniqueKeys = [...keySet];
    let blobKeysToDelete = uniqueKeys;
    if (uniqueKeys.length > 0) {
      const stillReferenced = await tx<Array<{ blob_key: string }>>`
        SELECT DISTINCT ref_key AS blob_key
        FROM (
          SELECT blob_key AS ref_key
          FROM traffic_evidence_records
          WHERE blob_key = ANY(${uniqueKeys}::text[])
            AND deleted_at IS NULL
          UNION ALL
          SELECT unnest(auxiliary_blob_keys) AS ref_key
          FROM traffic_evidence_records
          WHERE auxiliary_blob_keys && ${uniqueKeys}::text[]
            AND deleted_at IS NULL
        ) refs
        WHERE ref_key = ANY(${uniqueKeys}::text[])`;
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
        physical_delete: true,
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
