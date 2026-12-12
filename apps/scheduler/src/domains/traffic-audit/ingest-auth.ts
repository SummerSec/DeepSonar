import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "ds_ta_";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export interface AttemptIngestLease {
  projectId: string;
  canvasId: string;
  jobId: string;
  attemptId: string;
  agentInstanceId: string | null;
  agentRole: string;
  maxBytes: number;
  tokenHash: Buffer;
  issuedAt: number;
  expiresAt: number;
  attached: boolean;
  attachedAt: string | null;
  lastSeenAt: string | null;
  ingestedCount: number;
}

const activeLeases = new Map<string, AttemptIngestLease>();

function sha256(raw: string): Buffer {
  return createHash("sha256").update(raw, "utf8").digest();
}

export function extractBearerToken(authorizationHeader: string | undefined): string {
  if (!authorizationHeader) return "";
  const trimmed = authorizationHeader.trim();
  if (!trimmed.startsWith("Bearer ")) return "";
  return trimmed.slice("Bearer ".length).trim();
}

/**
 * Issue a short-lived, Attempt-scoped ingest token held strictly in Scheduler memory.
 * The plaintext token must be delivered only to the isolated egress sidecar, never
 * into the main sandbox env, frozen Job snapshots, or persisted evidence.
 */
export function issueTrafficAuditIngestToken(input: {
  projectId: string;
  canvasId: string;
  jobId: string;
  attemptId: string;
  agentInstanceId?: string | null;
  agentRole?: string;
  maxBytes: number;
  ttlMs?: number;
}): { token: string; lease: AttemptIngestLease } {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  const now = Date.now();
  const lease: AttemptIngestLease = {
    projectId: input.projectId,
    canvasId: input.canvasId,
    jobId: input.jobId,
    attemptId: input.attemptId,
    agentInstanceId: input.agentInstanceId ?? null,
    agentRole: input.agentRole ?? "unknown",
    maxBytes: input.maxBytes,
    tokenHash: sha256(token),
    issuedAt: now,
    expiresAt: now + Math.max(60_000, input.ttlMs ?? DEFAULT_TTL_MS),
    attached: false,
    attachedAt: null,
    lastSeenAt: null,
    ingestedCount: 0,
  };
  activeLeases.set(input.attemptId, lease);
  return { token, lease };
}

export function verifyTrafficAuditIngestToken(
  attemptId: string,
  authorizationHeader: string | undefined,
): AttemptIngestLease | null {
  if (!attemptId) return null;
  const lease = activeLeases.get(attemptId);
  if (!lease) return null;
  if (Date.now() > lease.expiresAt) {
    activeLeases.delete(attemptId);
    return null;
  }
  const token = extractBearerToken(authorizationHeader);
  if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
  const candidateHash = sha256(token);
  if (candidateHash.length !== lease.tokenHash.length) return null;
  if (!timingSafeEqual(candidateHash, lease.tokenHash)) return null;
  return lease;
}

export function markTrafficAuditAttemptAttached(attemptId: string, ingestedDelta = 0): AttemptIngestLease | null {
  const lease = activeLeases.get(attemptId);
  if (!lease) return null;
  const nowIso = new Date().toISOString();
  if (!lease.attached) {
    lease.attached = true;
    lease.attachedAt = nowIso;
  }
  lease.lastSeenAt = nowIso;
  if (ingestedDelta > 0) lease.ingestedCount += ingestedDelta;
  return lease;
}

export function isTrafficAuditAttemptAttached(attemptId: string): boolean {
  const lease = activeLeases.get(attemptId);
  return Boolean(lease?.attached);
}

export function revokeTrafficAuditIngestToken(attemptId: string): boolean {
  return activeLeases.delete(attemptId);
}

export function clearTrafficAuditIngestTokensForTests(): void {
  activeLeases.clear();
}
