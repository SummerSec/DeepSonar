import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { getTrafficEvidenceBlobStore } from "../../blob-store/index.js";
import { sql } from "../../db.js";
import { DnsEvidenceSchema, PathEvidenceInputSchema, type CaptureStatus, type IngestTrafficRecordInput, type RawTrafficPayload, type TrafficClass, type TrafficProtocol } from "./contract.js";
import {
  isTrafficAuditAttemptAttached,
  listUncommittedTrafficAuditUploadedBlobs,
  markTrafficAuditAttemptDraining,
  revokeTrafficAuditIngestToken,
  waitForTrafficAuditIngestQuiescence,
} from "./ingest-auth.js";
import { finalizeTrafficCaptureSession, ingestTrafficRecordIdempotent } from "./store.js";

const CLASSES = new Set(["target", "platform_control", "model_gateway", "dns", "other"]);
const PROTOCOLS = new Set(["http", "https", "ws", "wss", "sse", "dns_udp", "dns_tcp", "doh_dot", "tcp", "udp", "unknown"]);
const STATUSES = new Set([
  "complete", "truncated", "interrupted", "handshake_only", "control_frames_omitted",
  "capture_failed", "plaintext_unavailable", "expired", "deleted",
]);

export function addonLineToIngest(
  line: unknown,
  scope: { projectId: string; canvasId: string; jobId: string; attemptId: string },
): IngestTrafficRecordInput | null {
  if (!line || typeof line !== "object") return null;
  const row = line as Record<string, unknown>;
  const trafficClass = String(row.traffic_class ?? "");
  const protocol = String(row.protocol ?? "");
  const captureStatus = String(row.capture_status ?? "");
  if (!CLASSES.has(trafficClass) || !PROTOCOLS.has(protocol) || !STATUSES.has(captureStatus)) return null;
  const seq = Number(row.seq);
  if (!Number.isInteger(seq) || seq < 0) return null;
  const parsedDns = row.dns_evidence && typeof row.dns_evidence === "object"
    ? DnsEvidenceSchema.safeParse(row.dns_evidence)
    : null;
  const parsedPathEvidence = row.path_evidence && typeof row.path_evidence === "object"
    ? PathEvidenceInputSchema.safeParse(row.path_evidence)
    : null;
  const targetPort = typeof row.target_port === "number"
    && Number.isInteger(row.target_port)
    && row.target_port >= 0
    && row.target_port <= 65_535
    ? row.target_port
    : null;
  const statusCode = typeof row.status_code === "number"
    && Number.isInteger(row.status_code)
    && row.status_code >= -2_147_483_648
    && row.status_code <= 2_147_483_647
    ? row.status_code
    : null;
  const observedAt = typeof row.observed_at === "string" && !Number.isNaN(Date.parse(row.observed_at))
    ? row.observed_at
    : undefined;
  return {
    projectId: scope.projectId,
    canvasId: scope.canvasId,
    jobId: scope.jobId,
    attemptId: scope.attemptId,
    seq,
    agentInstanceId: typeof row.agent_instance_id === "string" ? row.agent_instance_id : null,
    agentRole: typeof row.agent_role === "string" ? row.agent_role : "unknown",
    trafficClass: trafficClass as TrafficClass,
    protocol: protocol as TrafficProtocol,
    captureStatus: captureStatus as CaptureStatus,
    visibilityReason: typeof row.visibility_reason === "string" ? row.visibility_reason : null,
    method: typeof row.method === "string" ? row.method : null,
    scheme: typeof row.scheme === "string" ? row.scheme : null,
    targetHost: typeof row.target_host === "string" ? row.target_host : null,
    targetPort,
    pathQuery: typeof row.path_query === "string" ? row.path_query : null,
    statusCode,
    pathEvidence: parsedPathEvidence?.success ? parsedPathEvidence.data : undefined,
    dnsEvidence: parsedDns?.success ? parsedDns.data : null,
    summary: row.summary && typeof row.summary === "object" ? row.summary as Record<string, unknown> : {},
    observedAt,
    rawPayload: row.rawPayload && typeof row.rawPayload === "object"
      ? row.rawPayload as RawTrafficPayload
      : row.raw_payload && typeof row.raw_payload === "object"
        ? row.raw_payload as RawTrafficPayload
        : null,
  };
}

/** Read a plugin blob only when the resolved file stays inside this Attempt directory. */
export async function readAddonBlob(attemptDir: string, blobPath: string): Promise<RawTrafficPayload | null> {
  const root = path.resolve(attemptDir);
  const candidates = [
    path.resolve(blobPath),
    path.resolve(root, blobPath),
    path.resolve(root, "blobs", path.basename(blobPath)),
  ];
  for (const file of candidates) {
    if (file !== root && !file.startsWith(root + path.sep)) continue;
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object") return parsed as RawTrafficPayload;
    } catch {
      // Try the next candidate. A missing sidecar path is not an ingest failure.
    }
  }
  return null;
}

/** Read one Attempt's addon NDJSON from a shared capture directory and store metadata rows. */
export async function ingestTrafficAuditCaptureDir(
  root: string,
  attemptId: string,
): Promise<{ ingested: number; skipped: number }> {
  const base = path.resolve(root);
  const file = path.resolve(base, attemptId, "records.ndjson");
  if (!file.startsWith(base + path.sep)) throw new Error("invalid_capture_path");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { ingested: 0, skipped: 0 };
  }
  const [job] = await sql`
    SELECT j.project_id, j.canvas_id, j.id AS job_id
    FROM job_attempts a
    JOIN jobs j ON j.id = a.job_id
    WHERE a.id = ${attemptId}`;
  const canvasId = job?.canvas_id ? String(job.canvas_id) : "";
  if (!job || !canvasId) return { ingested: 0, skipped: 0 };
  const scope = {
    projectId: String(job.project_id),
    canvasId,
    jobId: String(job.job_id),
    attemptId,
  };
  let ingested = 0;
  let skipped = 0;
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skipped += 1;
      continue;
    }
    const input = addonLineToIngest(parsed, scope);
    if (!input) {
      skipped += 1;
      continue;
    }
    const blobPath = parsed && typeof parsed === "object" && typeof (parsed as { blob_path?: unknown }).blob_path === "string"
      ? (parsed as { blob_path: string }).blob_path
      : "";
    if (blobPath && !input.rawPayload) input.rawPayload = await readAddonBlob(path.dirname(file), blobPath);
    const result = await ingestTrafficRecordIdempotent(input);
    if (result.outcome === "inserted") ingested += 1;
  }
  return { ingested, skipped };
}

/** The addon creates this directory on startup, including when it sees no egress. */
export async function captureAttemptAttached(root: string, attemptId: string): Promise<boolean> {
  if (!attemptId || attemptId.includes("/") || attemptId.includes("\\") || attemptId.includes("..")) return false;
  const base = path.resolve(root);
  const dir = path.resolve(base, attemptId);
  if (!dir.startsWith(base + path.sep)) return false;
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

function parseDrainGraceMs(): number {
  const raw = process.env.DEEPSONAR_TRAFFIC_AUDIT_DRAIN_MS;
  if (raw === undefined || raw.trim() === "") return 15_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 15_000;
  return Math.min(60_000, Math.trunc(parsed));
}

/**
 * Give an attached egress sidecar a bounded quiescence window to finish streaming
 * in-flight large blobs or tail batches before the sandbox container is destroyed.
 * Returns immediately when no sidecar attached or no recent upload activity is running.
 */
export async function drainTrafficAuditAttemptBeforeDestroy(attemptId: string): Promise<void> {
  const maxWaitMs = parseDrainGraceMs();
  if (maxWaitMs <= 0) return;
  markTrafficAuditAttemptDraining(attemptId, true);
  try {
    await waitForTrafficAuditIngestQuiescence(attemptId, {
      quietMs: 500,
      maxWaitMs,
    });
  } finally {
    markTrafficAuditAttemptDraining(attemptId, false);
  }
}

/** Ingest any shared capture directory, close the Attempt session, and revoke the short-lived sidecar token. */
export async function closeTrafficAuditAttempt(jobId: string, attemptId: string): Promise<void> {
  markTrafficAuditAttemptDraining(attemptId, true);
  try {
    // Wait for any already-accepted HTTP request on this Attempt lease to finish before revoking its token.
    await waitForTrafficAuditIngestQuiescence(attemptId, { quietMs: 0, maxWaitMs: 5_000 });
    const captureDir = process.env.DEEPSONAR_TRAFFIC_AUDIT_CAPTURE_DIR;
    const dirAttached = captureDir ? await captureAttemptAttached(captureDir, attemptId) : false;
    const pushAttached = isTrafficAuditAttemptAttached(attemptId);
    const attached = pushAttached || dirAttached;
    if (dirAttached && captureDir) {
      await ingestTrafficAuditCaptureDir(captureDir, attemptId).catch((error) => {
        console.error(`[traffic-audit] ingest failed ${jobId}:`, error);
      });
    }
    await finalizeTrafficCaptureSession(jobId, attemptId, undefined, attached).catch((error) => {
      console.error(`[traffic-audit] session close failed ${jobId}:`, error);
    });
    const orphanKeys = listUncommittedTrafficAuditUploadedBlobs(attemptId);
    if (orphanKeys.length > 0) {
      const store = getTrafficEvidenceBlobStore();
      if (store.delete) {
        const referenced = await sql<Array<{ ref_key: string }>>`
          SELECT DISTINCT ref_key FROM (
            SELECT blob_key AS ref_key FROM traffic_evidence_records
            WHERE blob_key = ANY(${orphanKeys}::text[])
            UNION ALL
            SELECT unnest(auxiliary_blob_keys) AS ref_key FROM traffic_evidence_records
            WHERE auxiliary_blob_keys && ${orphanKeys}::text[]
          ) refs
          WHERE ref_key = ANY(${orphanKeys}::text[])`.catch(() => [] as Array<{ ref_key: string }>);
        const refSet = new Set(referenced.map((r) => String(r.ref_key)));
        for (const key of orphanKeys) {
          if (!refSet.has(key)) {
            await store.delete(key).catch(() => undefined);
          }
        }
      }
    }
  } finally {
    revokeTrafficAuditIngestToken(attemptId);
  }
}
