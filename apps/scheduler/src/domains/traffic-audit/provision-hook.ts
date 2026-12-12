import type { TrafficAuditProvisionConfig } from "@deepsonar/runtime-sandbox";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { issueTrafficAuditIngestToken } from "./ingest-auth.js";
import { freezeTrafficAuditPolicyForProject, openTrafficCaptureSession } from "./store.js";

function resolveSidecarIngestBaseUrl(attemptId: string): string {
  const candidates = [config.platformApi.sandboxUrl, config.gateway.sandboxUrl];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const origin = new URL(raw).origin;
      if (origin && origin !== "null") {
        return `${origin}/internal/traffic-audit/v1/attempts/${encodeURIComponent(attemptId)}`;
      }
    } catch {
      // ignore invalid URL candidate
    }
  }
  return `http://deepsonar-gateway-proxy:3100/internal/traffic-audit/v1/attempts/${encodeURIComponent(attemptId)}`;
}

/**
 * Resolve the project's traffic-audit policy for a single Attempt at provision time
 * and record its durable capture session without mutating the Job's frozen snapshot.
 */
export async function prepareAttemptTrafficAudit(input: {
  projectId: string;
  canvasId: string | null;
  jobId: string;
  attemptId: string;
  allowEgress: boolean;
  agentRole: string;
  db?: typeof sql;
}): Promise<TrafficAuditProvisionConfig | undefined> {
  // Traffic capture sessions and evidence rows require a non-null canvas FK.
  // Short-circuit canvas-less Jobs at entry so no orphan sidecar capture is enabled.
  if (!input.canvasId) return undefined;
  const db = input.db ?? sql;
  const frozen = await freezeTrafficAuditPolicyForProject(input.projectId, input.allowEgress, db);
  const agentInstanceId = `${input.agentRole}:${input.jobId.slice(0, 8)}:${input.attemptId.slice(0, 8)}`;
  await openTrafficCaptureSession({
    projectId: input.projectId,
    canvasId: input.canvasId,
    jobId: input.jobId,
    attemptId: input.attemptId,
    agentInstanceId,
    agentRole: input.agentRole,
    captureMode: !frozen.enabled
      ? "disabled"
      : frozen.allow_tls_decryption
        ? "mitmproxy_transparent"
        : "metadata_only",
    status: frozen.enabled ? "active" : "not_attached",
    decryptionAuthorized: frozen.allow_tls_decryption,
    bytesLimit: frozen.max_bytes_per_attempt,
    policySnapshot: frozen as unknown as Record<string, unknown>,
  }, db);

  if (!frozen.enabled) return undefined;
  const platformHosts: string[] = ["deepsonar-gateway-proxy"];
  for (const rawUrl of [config.gateway.proxyUpstreamUrl, process.env.DEEPSONAR_API_BASE_URL]) {
    if (!rawUrl) continue;
    try {
      const host = new URL(rawUrl).hostname;
      if (host && !platformHosts.includes(host)) platformHosts.push(host);
    } catch {
      // ignore invalid optional URL
    }
  }
  const { token: ingestToken } = issueTrafficAuditIngestToken({
    projectId: input.projectId,
    canvasId: input.canvasId,
    jobId: input.jobId,
    attemptId: input.attemptId,
    agentInstanceId,
    agentRole: input.agentRole,
    maxBytes: frozen.max_bytes_per_attempt,
  });
  return {
    enabled: true,
    allowTlsDecryption: frozen.allow_tls_decryption,
    maxBytes: frozen.max_bytes_per_attempt,
    platformHosts,
    agentInstanceId,
    agentRole: input.agentRole,
    ingestUrl: resolveSidecarIngestBaseUrl(input.attemptId),
    ingestToken,
  };
}
