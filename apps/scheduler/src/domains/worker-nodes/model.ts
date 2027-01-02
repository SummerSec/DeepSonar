import { supportsPlacement, workerRank, workerSecurityBackend, type WorkerPlacement } from "./placement.js";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const API_KEY_FINGERPRINT_SALT = "deepsonar-worker-api-key-fingerprint-v1";

export const WORKER_NODE_STALE_DEFAULT_SEC = 45;
/** Registration-agent protocol; unrelated to the OpenSandbox server version. */
export const WORKER_PROTOCOL_VERSION = 1;
export const LOCAL_WORKER_ID = "local";
export const RESERVED_WORKER_NODE_IDS = [LOCAL_WORKER_ID] as const;

export class WorkerNodeError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = "WorkerNodeError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type WorkerKind = "local" | "remote";
export type WorkerStatus = "online" | "stale" | "unavailable";
export type WorkerProtocol = "http" | "https";

export interface WorkerCapacity {
  maxSandboxes: number;
  memoryMib: number;
  cpu: number;
}

export interface WorkerNodeRecord {
  id: string;
  endpoint: string;
  protocol: WorkerProtocol;
  kind: WorkerKind;
  status: WorkerStatus;
  protocolVersion: number;
  platformVersion: string;
  deploymentGeneration: string;
  apiKeyFingerprint: string;
  nodeTokenHash: string;
  nodeTokenPrefix: string;
  capacity: WorkerCapacity;
  labels: Record<string, string>;
  lastHeartbeatAt: number;
  lastDispatchAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DispatchableWorker extends WorkerNodeRecord {
  activeSandboxes: number;
  hasApiKey: boolean;
}

const NODE_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;

export function parseWorkerNodeId(raw: string): string {
  const id = raw.trim();
  if (!NODE_ID_RE.test(id)) throw new WorkerNodeError("WORKER_NODE_ID_INVALID", "invalid worker node id", 400);
  return id;
}

export function isReservedWorkerNodeId(id: string, extra: readonly string[] = []): boolean {
  const needle = id.trim().toLowerCase();
  if (!needle) return false;
  if ((RESERVED_WORKER_NODE_IDS as readonly string[]).includes(needle)) return true;
  return extra.some((value) => value.trim().toLowerCase() === needle);
}

export function shouldReuseLocalWorkerToken(
  existing: { kind: WorkerKind; endpoint: string } | null,
  specEndpoint: string,
): boolean {
  return Boolean(existing && existing.kind === "local" && existing.endpoint === specEndpoint);
}

/** Syntax-only host:port. Remote register applies parseRemoteWorkerEndpoint. */
export function parseWorkerEndpoint(raw: string): string {
  const endpoint = raw.trim();
  if (
    !endpoint
    || endpoint.length > 256
    || endpoint.includes("://")
    || endpoint.includes("/")
    || endpoint.includes("?")
    || endpoint.includes("#")
    || endpoint.includes("@")
    || /\s/.test(endpoint)
  ) {
    throw new WorkerNodeError("WORKER_ENDPOINT_INVALID", "invalid worker endpoint", 400);
  }
  if (endpoint.startsWith("[")) {
    if (!/^\[[0-9a-fA-F:.]+\]:\d{1,5}$/.test(endpoint)) {
      throw new WorkerNodeError("WORKER_ENDPOINT_INVALID", "invalid worker endpoint", 400);
    }
  } else if (!/^[^:[\]]+:\d{1,5}$/.test(endpoint)) {
    throw new WorkerNodeError("WORKER_ENDPOINT_INVALID", "invalid worker endpoint", 400);
  }
  const port = Number(endpoint.slice(endpoint.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new WorkerNodeError("WORKER_ENDPOINT_INVALID", "invalid worker endpoint", 400);
  }
  return endpoint;
}

export function parseWorkerCapacity(input: {
  maxSandboxes?: number;
  memoryMib?: number;
  cpu?: number;
}): WorkerCapacity {
  const maxSandboxes = Math.trunc(input.maxSandboxes ?? 8);
  const memoryMib = Math.trunc(input.memoryMib ?? 16_384);
  const cpu = Math.trunc(input.cpu ?? 8);
  if (maxSandboxes < 1 || maxSandboxes > 1_000) throw new Error("invalid worker max_sandboxes");
  if (memoryMib < 256 || memoryMib > 1_000_000) throw new Error("invalid worker memory_mib");
  if (cpu < 1 || cpu > 512) throw new Error("invalid worker cpu");
  return { maxSandboxes, memoryMib, cpu };
}

export function parseWorkerLabels(input: Record<string, string> | undefined): Record<string, string> {
  const labels = input ?? {};
  const entries = Object.entries(labels);
  if (entries.length > 16) throw new Error("invalid worker labels");
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!key || key.length > 64 || value.length > 128) throw new Error("invalid worker labels");
    out[key] = value;
  }
  return out;
}

export function fingerprintApiKey(apiKey: string): string {
  return scryptSync(apiKey, API_KEY_FINGERPRINT_SALT, 8, { N: 16384, r: 8, p: 1 }).toString("hex");
}

export function hashWorkerToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateWorkerNodeToken(): { plaintext: string; prefix: string; hash: string } {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(24).toString("base64url");
  const plaintext = `deepsonar_wnode_${prefix}_${secret}`;
  return { plaintext, prefix, hash: hashWorkerToken(plaintext) };
}

export function workerTokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function effectiveWorkerStatus(
  node: Pick<WorkerNodeRecord, "kind" | "status" | "lastHeartbeatAt">,
  now: number,
  staleAfterMs: number,
): WorkerStatus {
  if (node.status === "unavailable") return "unavailable";
  if (node.kind === "local") return "online";
  if (now - node.lastHeartbeatAt > staleAfterMs) return "stale";
  return "online";
}

export function workerIsDispatchable(
  node: DispatchableWorker,
  now: number,
  staleAfterMs: number,
  placement: WorkerPlacement,
): boolean {
  if (!workerSecurityBackend(node) || !supportsPlacement(node, placement)) return false;
  if (!node.hasApiKey) return false;
  if (effectiveWorkerStatus(node, now, staleAfterMs) !== "online") return false;
  return node.activeSandboxes < node.capacity.maxSandboxes;
}

/** 同一能力档按上次派发时间轮转。 */
export function pickRoundRobinWorker(
  nodes: DispatchableWorker[],
  now: number,
  staleAfterMs: number,
  placement: WorkerPlacement,
): DispatchableWorker | null {
  const ready = nodes.filter((node) => workerIsDispatchable(node, now, staleAfterMs, placement));
  ready.sort((a, b) => {
    const rank = workerRank(a) - workerRank(b);
    if (rank !== 0) return rank;
    const left = a.lastDispatchAt ?? 0;
    const right = b.lastDispatchAt ?? 0;
    if (left !== right) return left - right;
    return a.id.localeCompare(b.id);
  });
  return ready[0] ?? null;
}

export function localWorkerFromEnv(input: {
  nodeId?: string;
  endpoint: string;
  protocol: WorkerProtocol;
  apiKey: string;
  maxSandboxes?: number;
  memoryMib?: number;
  cpu?: number;
  now?: number;
}): Omit<WorkerNodeRecord, "nodeTokenHash" | "nodeTokenPrefix"> & { apiKey: string } {
  const now = input.now ?? Date.now();
  return {
    id: parseWorkerNodeId(input.nodeId?.trim() || LOCAL_WORKER_ID),
    endpoint: parseWorkerEndpoint(input.endpoint),
    protocol: input.protocol,
    kind: "local",
    status: "online",
    protocolVersion: WORKER_PROTOCOL_VERSION,
    platformVersion: process.env.DEEPSONAR_VERSION?.trim() ?? "",
    deploymentGeneration: process.env.DEEPSONAR_DEPLOYMENT_GENERATION?.trim() ?? "",
    apiKeyFingerprint: fingerprintApiKey(input.apiKey),
    capacity: parseWorkerCapacity({
      maxSandboxes: input.maxSandboxes,
      memoryMib: input.memoryMib,
      cpu: input.cpu,
    }),
    labels: { kind: "local" },
    lastHeartbeatAt: now,
    lastDispatchAt: null,
    createdAt: now,
    updatedAt: now,
    apiKey: input.apiKey,
  };
}

export function publicWorkerView(node: DispatchableWorker, now: number, staleAfterMs: number) {
  return {
    id: node.id,
    endpoint: node.endpoint,
    protocol: node.protocol,
    kind: node.kind,
    protocol_version: node.protocolVersion,
    platform_version: node.platformVersion,
    deployment_generation: node.deploymentGeneration,
    status: effectiveWorkerStatus(node, now, staleAfterMs),
    capacity: {
      max_sandboxes: node.capacity.maxSandboxes,
      memory_mib: node.capacity.memoryMib,
      cpu: node.capacity.cpu,
    },
    labels: node.labels,
    active_sandboxes: node.activeSandboxes,
    last_heartbeat_at: new Date(node.lastHeartbeatAt).toISOString(),
    last_dispatch_at: node.lastDispatchAt ? new Date(node.lastDispatchAt).toISOString() : null,
  };
}
