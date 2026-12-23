import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { recordDurableAudit, recordDurableSystemAudit } from "../../audit.js";
import { getTrafficEvidenceBlobStore, type BlobStore } from "../../blob-store/index.js";
import { sql as defaultSql } from "../../db.js";
import { projectScopeAllows } from "../../project-scope.js";
import {
  TRAFFIC_RAW_PREVIEW_BODY_MAX_BYTES,
  type RawTrafficPayload,
} from "./contract.js";
import {
  mapEvidenceRow,
  type TrafficEvidenceDetail,
  type TrafficEvidenceSummary,
} from "./mappers.js";

type Db = typeof defaultSql;

const INLINE_PREVIEW_TRUNCATE_THRESHOLD_BYTES = 1024 * 1024;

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

/** 读取用于检索或详情预览的受控 RawTrafficPayload（大 body_blob 只读取前 256 KiB）。 */
export async function hydrateRawPayloadPreview(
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
