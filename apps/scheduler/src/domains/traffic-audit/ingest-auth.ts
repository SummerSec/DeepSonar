import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "ds_ta_";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export interface AttemptUploadedBlob {
  blobKey: string;
  sha256: string;
  bytes: number;
  contentType: string | null;
  committed: boolean;
}

export interface AttemptIngestLease {
  projectId: string;
  canvasId: string;
  jobId: string;
  attemptId: string;
  agentInstanceId: string | null;
  agentRole: string;
  tokenHash: Buffer;
  issuedAt: number;
  expiresAt: number;
  attached: boolean;
  attachedAt: string | null;
  lastSeenAt: string | null;
  lastActivityMs: number;
  inFlightRequests: number;
  draining: boolean;
  ingestedCount: number;
  appliedShipperDroppedTotal: number;
  dropChain: Promise<void>;
  uploadedBlobs: Map<string, AttemptUploadedBlob>;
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
    tokenHash: sha256(token),
    issuedAt: now,
    expiresAt: now + Math.max(60_000, input.ttlMs ?? DEFAULT_TTL_MS),
    attached: false,
    attachedAt: null,
    lastSeenAt: null,
    lastActivityMs: 0,
    inFlightRequests: 0,
    draining: false,
    ingestedCount: 0,
    appliedShipperDroppedTotal: 0,
    dropChain: Promise.resolve(),
    uploadedBlobs: new Map(),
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
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  if (!lease.attached) {
    lease.attached = true;
    lease.attachedAt = nowIso;
  }
  lease.lastSeenAt = nowIso;
  lease.lastActivityMs = now;
  if (ingestedDelta > 0) lease.ingestedCount += ingestedDelta;
  return lease;
}

export function beginTrafficAuditIngestRequest(attemptId: string): () => void {
  const lease = activeLeases.get(attemptId);
  if (!lease) return () => {};
  lease.inFlightRequests += 1;
  lease.lastActivityMs = Date.now();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    lease.inFlightRequests = Math.max(0, lease.inFlightRequests - 1);
    lease.lastActivityMs = Date.now();
  };
}

export function markTrafficAuditAttemptDraining(attemptId: string, draining: boolean): void {
  const lease = activeLeases.get(attemptId);
  if (!lease) return;
  lease.draining = draining;
  if (draining) lease.lastActivityMs = Date.now();
}

/** 返回仍在排空或有在途 ingest/blob 请求的 Attempt ID，避免周期 Reaper 抢关会话。 */
export function listActiveDrainingTrafficAuditAttemptIds(): string[] {
  const out: string[] = [];
  const now = Date.now();
  for (const [attemptId, lease] of activeLeases.entries()) {
    if (now > lease.expiresAt) continue;
    if (lease.draining || lease.inFlightRequests > 0) {
      out.push(attemptId);
    }
  }
  return out;
}

export function registerTrafficAuditUploadedBlob(
  attemptId: string,
  blob: Omit<AttemptUploadedBlob, "committed">,
): void {
  const lease = activeLeases.get(attemptId);
  if (!lease) return;
  lease.uploadedBlobs.set(blob.blobKey, { ...blob, committed: false });
  lease.lastActivityMs = Date.now();
}

export function getTrafficAuditUploadedBlob(attemptId: string, blobKey: string): AttemptUploadedBlob | null {
  return activeLeases.get(attemptId)?.uploadedBlobs.get(blobKey) ?? null;
}

export function markTrafficAuditUploadedBlobCommitted(attemptId: string, blobKey: string): void {
  const entry = activeLeases.get(attemptId)?.uploadedBlobs.get(blobKey);
  if (entry) entry.committed = true;
}

export function listUncommittedTrafficAuditUploadedBlobs(attemptId: string): string[] {
  const lease = activeLeases.get(attemptId);
  if (!lease) return [];
  const out: string[] = [];
  for (const [key, value] of lease.uploadedBlobs.entries()) {
    if (!value.committed) out.push(key);
  }
  return out;
}

/**
 * Wait briefly for in-flight sidecar uploads/batches on an Attempt lease to finish
 * before sandbox destruction or ingest token revocation.
 * Returns immediately (0 ms) when no lease exists, sidecar never attached, or no recent activity.
 */
export async function waitForTrafficAuditIngestQuiescence(
  attemptId: string,
  options: { quietMs?: number; maxWaitMs?: number; pollMs?: number } = {},
): Promise<void> {
  const lease = activeLeases.get(attemptId);
  if (!lease || (!lease.attached && lease.inFlightRequests === 0)) return;
  const maxWaitMs = Math.max(0, Math.trunc(options.maxWaitMs ?? 15_000));
  if (maxWaitMs === 0) return;
  const quietMs = Math.max(0, Math.trunc(options.quietMs ?? 500));
  const pollMs = Math.max(20, Math.min(250, Math.trunc(options.pollMs ?? 50)));
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const current = activeLeases.get(attemptId);
    if (!current) return;
    const idleFor = current.lastActivityMs > 0 ? Date.now() - current.lastActivityMs : quietMs;
    if (current.inFlightRequests === 0 && idleFor >= quietMs) {
      return;
    }
    const waitFor = Math.min(pollMs, Math.max(10, deadline - Date.now()));
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, waitFor);
      t.unref?.();
    });
  }
}

export function isTrafficAuditAttemptAttached(attemptId: string): boolean {
  const lease = activeLeases.get(attemptId);
  return Boolean(lease?.attached);
}

/**
 * Serialize monotonic shipper drop-total accounting on the Attempt lease so retried or
 * concurrent batches never double-count `records_dropped`, and failed DB writes never
 * advance the watermark.
 */
export async function applyIdempotentShipperDropTotal<T>(
  attemptId: string,
  droppedTotal: number,
  applyDelta: (effectiveDelta: number, previousTotal: number) => Promise<T>,
): Promise<{ effectiveDelta: number; previousTotal: number; result: T | null }> {
  const lease = activeLeases.get(attemptId);
  if (!lease) return { effectiveDelta: 0, previousTotal: 0, result: null };
  const target = Math.max(0, Math.floor(droppedTotal));
  let outcome: { effectiveDelta: number; previousTotal: number; result: T | null } = {
    effectiveDelta: 0,
    previousTotal: lease.appliedShipperDroppedTotal,
    result: null,
  };
  const next = lease.dropChain.catch(() => undefined).then(async () => {
    const previousTotal = lease.appliedShipperDroppedTotal;
    const effectiveDelta = Math.max(0, target - previousTotal);
    const result = await applyDelta(effectiveDelta, previousTotal);
    if (target > lease.appliedShipperDroppedTotal) {
      lease.appliedShipperDroppedTotal = target;
    }
    outcome = { effectiveDelta, previousTotal, result };
  });
  lease.dropChain = next;
  await next;
  return outcome;
}

/** Serialize legacy `dropped_delta`-only calls on the same lease watermark. */
export async function recordLegacyShipperDropDelta<T>(
  attemptId: string,
  droppedDelta: number,
  applyDelta: (delta: number) => Promise<T>,
): Promise<T | null> {
  const lease = activeLeases.get(attemptId);
  if (!lease) return null;
  const delta = Math.max(0, Math.floor(droppedDelta));
  let result: T | null = null;
  const next = lease.dropChain.catch(() => undefined).then(async () => {
    result = await applyDelta(delta);
    if (delta > 0) lease.appliedShipperDroppedTotal += delta;
  });
  lease.dropChain = next;
  await next;
  return result;
}

export function revokeTrafficAuditIngestToken(attemptId: string): boolean {
  return activeLeases.delete(attemptId);
}

export function clearTrafficAuditIngestTokensForTests(): void {
  activeLeases.clear();
}
