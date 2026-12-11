import { readFile } from "node:fs/promises";
import path from "node:path";
import { sql } from "../../db.js";
import type { CaptureStatus, IngestTrafficRecordInput, TrafficClass, TrafficProtocol } from "./contract.js";
import { ingestTrafficRecord } from "./store.js";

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
    targetPort: typeof row.target_port === "number" ? row.target_port : null,
    pathQuery: typeof row.path_query === "string" ? row.path_query : null,
    statusCode: typeof row.status_code === "number" ? row.status_code : null,
    pathEvidence: row.path_evidence && typeof row.path_evidence === "object"
      ? row.path_evidence as IngestTrafficRecordInput["pathEvidence"]
      : undefined,
    summary: row.summary && typeof row.summary === "object" ? row.summary as Record<string, unknown> : {},
    observedAt: typeof row.observed_at === "string" ? row.observed_at : undefined,
  };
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
    await ingestTrafficRecord(input);
    ingested += 1;
  }
  return { ingested, skipped };
}
