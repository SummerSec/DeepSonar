import { randomUUID } from "node:crypto";
import { validSandboxId, type RuntimeResource } from "@deepsonar/runtime-sandbox";
import { resolveProductVersion } from "../../product-version.js";
import { workerAdmissionMatches, workerGenerationTokenMatches, WORKER_PROTOCOL_VERSION, type WorkerAdmission, type WorkerUpgradeState } from "./admission.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import type { SqlExecutor } from "../../db-types.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { parseRemoteWorkerEndpoint, type WorkerEndpointPolicy } from "./endpoint.js";
import { workerRank, type WorkerPlacement } from "./placement.js";
import { workerPtyCircuit } from "./pty-circuit.js";
import {
  fingerprintApiKey,
  generateWorkerNodeToken,
  hashWorkerToken,
  isReservedWorkerNodeId,
  localWorkerFromEnv,
  parseWorkerCapacity,
  parseWorkerEndpoint,
  parseWorkerLabels,
  parseWorkerNodeId,
  pickRoundRobinWorker,
  shouldReuseLocalWorkerToken,
  WorkerNodeError,
  workerTokensEqual,
  type DispatchableWorker,
  type WorkerCapacity,
  type WorkerKind,
  type WorkerNodeRecord,
  type WorkerProtocol,
  type WorkerStatus,
} from "./model.js";

export type WorkerDispatchClaim = DispatchableWorker & { reservationId: string };

export type ClaimWorkerOptions = {
  placement: WorkerPlacement;
  now?: number;
  jobId?: string;
  attemptId?: string;
};

const apiKeys = new Map<string, string>();

type WorkerRow = {
  id: string;
  endpoint: string;
  protocol: WorkerProtocol;
  kind: WorkerKind;
  status: WorkerStatus;
  protocol_version: number;
  platform_version: string;
  deployment_generation: string;
  api_key_fingerprint: string;
  node_token_hash: string;
  node_token_prefix: string;
  capacity_json: { max_sandboxes?: number; memory_mib?: number; cpu?: number };
  labels_json: Record<string, string>;
  last_heartbeat_at: Date | string;
  last_dispatch_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  active_sandboxes?: number | string;
};

function at(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function fromRow(row: WorkerRow, activeSandboxes = 0): DispatchableWorker {
  return {
    id: row.id,
    endpoint: row.endpoint,
    protocol: row.protocol,
    kind: row.kind,
    status: row.status,
    protocolVersion: row.protocol_version,
    platformVersion: row.platform_version,
    deploymentGeneration: row.deployment_generation,
    apiKeyFingerprint: row.api_key_fingerprint,
    nodeTokenHash: row.node_token_hash,
    nodeTokenPrefix: row.node_token_prefix,
    capacity: parseWorkerCapacity({
      maxSandboxes: row.capacity_json?.max_sandboxes,
      memoryMib: row.capacity_json?.memory_mib,
      cpu: row.capacity_json?.cpu,
    }),
    labels: row.labels_json ?? {},
    lastHeartbeatAt: at(row.last_heartbeat_at) ?? Date.now(),
    lastDispatchAt: at(row.last_dispatch_at),
    createdAt: at(row.created_at) ?? Date.now(),
    updatedAt: at(row.updated_at) ?? Date.now(),
    activeSandboxes: Number(row.active_sandboxes ?? activeSandboxes) || 0,
    hasApiKey: apiKeys.has(row.id),
  };
}

export function rememberWorkerApiKey(nodeId: string, apiKey: string): void {
  apiKeys.set(nodeId, apiKey);
}

export function workerApiKey(nodeId: string): string | undefined {
  return apiKeys.get(nodeId);
}

export function clearWorkerApiKeysForTests(): void {
  apiKeys.clear();
}

export function workerStaleAfterMs(): number {
  return config.runtime.workerNodes.staleAfterSec * 1000;
}

export function configuredWorkerBootstrapToken(): string {
  return (process.env.DEEPSONAR_WORKER_BOOTSTRAP_TOKEN ?? "").trim()
    || config.runtime.workerNodes.bootstrapToken.trim();
}

export function bootstrapTokenConfigured(): boolean {
  return configuredWorkerBootstrapToken().length > 0;
}

export function bootstrapTokenMatches(token: string): boolean {
  const expected = configuredWorkerBootstrapToken();
  if (!expected) return false;
  return workerTokensEqual(hashWorkerToken(token), hashWorkerToken(expected));
}

export function remoteWorkerEndpointPolicy(): WorkerEndpointPolicy {
  const cidrs = config.runtime.workerNodes.endpointAllowCidrs;
  const hosts = config.runtime.workerNodes.endpointAllowHosts;
  return {
    allowlistConfigured: cidrs.configured || hosts.configured,
    allowCidrs: cidrs.values,
    allowHosts: hosts.values,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code: string }).code === "23505");
}

async function leaseCounts(): Promise<Map<string, number>> {
  const rows = await sql<{ worker_id: string; n: number }[]>`
    SELECT worker_id, count(*)::int AS n FROM worker_sandbox_leases GROUP BY worker_id`;
  return new Map(rows.map((row) => [row.worker_id, Number(row.n)]));
}

export async function listWorkerNodes(): Promise<DispatchableWorker[]> {
  const rows = await sql<WorkerRow[]>`
    SELECT w.*, coalesce(l.n, 0)::int AS active_sandboxes
      FROM worker_nodes w
      LEFT JOIN (
        SELECT worker_id, count(*)::int AS n FROM worker_sandbox_leases GROUP BY worker_id
      ) l ON l.worker_id = w.id
     ORDER BY w.id`;
  return rows.map((row) => fromRow(row, Number(row.active_sandboxes ?? 0)));
}

export async function getWorkerNode(id: string): Promise<DispatchableWorker | null> {
  const [row] = await sql<WorkerRow[]>`
    SELECT w.*, coalesce(l.n, 0)::int AS active_sandboxes
      FROM worker_nodes w
      LEFT JOIN (
        SELECT worker_id, count(*)::int AS n FROM worker_sandbox_leases GROUP BY worker_id
      ) l ON l.worker_id = w.id
     WHERE w.id = ${id}`;
  return row ? fromRow(row, Number(row.active_sandboxes ?? 0)) : null;
}

type PersistNodeInput = {
  id: string;
  endpoint: string;
  protocol: WorkerProtocol;
  kind: WorkerKind;
  apiKey: string;
  capacity: WorkerCapacity;
  labels: Record<string, string>;
  token: { hash: string; prefix: string };
};

function capacityJson(capacity: WorkerCapacity) {
  return {
    max_sandboxes: capacity.maxSandboxes,
    memory_mib: capacity.memoryMib,
    cpu: capacity.cpu,
  };
}

/** Scheduler-owned local seed only. Remote register must not take this path. */
async function upsertLocalNode(input: PersistNodeInput): Promise<DispatchableWorker> {
  const row = await sql.begin(async tx => {
    // Establish the row before locking it, including concurrent first seeds.
    // The FK then serializes new lease inserts with this endpoint change.
    await tx`INSERT INTO worker_nodes(id,endpoint,api_key_fingerprint,node_token_hash,node_token_prefix)
      VALUES(${input.id},${input.endpoint},${fingerprintApiKey(input.apiKey)},${input.token.hash},${input.token.prefix})
      ON CONFLICT(id) DO NOTHING`;
    await tx`SELECT id FROM worker_nodes WHERE id=${input.id} FOR UPDATE`;
    const [upserted] = await tx<WorkerRow[]>`
    INSERT INTO worker_nodes (
      id, endpoint, protocol, kind, status, api_key_fingerprint,
      node_token_hash, node_token_prefix, capacity_json, labels_json,
      last_heartbeat_at, updated_at, protocol_version, platform_version, deployment_generation
    ) VALUES (
      ${input.id}, ${input.endpoint}, ${input.protocol}, ${input.kind}, 'online',
      ${fingerprintApiKey(input.apiKey)}, ${input.token.hash}, ${input.token.prefix},
      ${sql.json(capacityJson(input.capacity))}, ${sql.json(input.labels)}, now(), now(),
      ${WORKER_PROTOCOL_VERSION}, ${resolveProductVersion()}, ${process.env.DEEPSONAR_UPGRADE_GENERATION ?? ""}
    )
    ON CONFLICT (id) DO UPDATE SET
      endpoint = excluded.endpoint,
      protocol = excluded.protocol,
      kind = 'local',
      status = 'online',
      api_key_fingerprint = excluded.api_key_fingerprint,
      node_token_hash = excluded.node_token_hash,
      node_token_prefix = excluded.node_token_prefix,
      capacity_json = excluded.capacity_json,
      labels_json = excluded.labels_json,
      protocol_version = excluded.protocol_version, platform_version = excluded.platform_version,
      deployment_generation = excluded.deployment_generation, last_heartbeat_at = now(),
      updated_at = now()
    WHERE (worker_nodes.endpoint = excluded.endpoint AND worker_nodes.protocol = excluded.protocol)
      OR NOT EXISTS (SELECT 1 FROM worker_sandbox_leases WHERE worker_id = worker_nodes.id)
    RETURNING *`;
    if (!upserted) throw new WorkerNodeError("WORKER_NODE_BUSY", "worker endpoint cannot change while sandbox ownership is retained", 409);
    return upserted;
  });
  rememberWorkerApiKey(input.id, input.apiKey);
  await notifyWorkerCapacityAvailable();
  const counts = await leaseCounts();
  return fromRow(row, counts.get(row.id) ?? 0);
}

async function notifyWorkerCapacityAvailable(): Promise<void> {
  try {
    await sql`SELECT pg_notify('deepsonar_jobs', 'worker_capacity_available')`;
  } catch (error) {
    warnSwallowedError("worker-nodes-registry", "notify_worker_capacity", error);
  }
}

export async function registerRemoteWorker(input: WorkerAdmission & {
  nodeId: string;
  endpoint: string;
  protocol?: WorkerProtocol;
  apiKey: string;
  capacity: WorkerCapacity;
  labels?: Record<string, string>;
  generationToken?: string;
  existingNodeToken?: string;
}): Promise<{ node: DispatchableWorker; nodeToken: string }> {
  const id = parseWorkerNodeId(input.nodeId);
  if (isReservedWorkerNodeId(id, [config.runtime.workerNodes.localNodeId])) {
    throw new WorkerNodeError("WORKER_NODE_RESERVED", "reserved worker node id cannot be registered remotely", 403);
  }
  const endpoint = parseRemoteWorkerEndpoint(input.endpoint, remoteWorkerEndpointPolicy());
  const protocol = input.protocol ?? "http";
  const token = generateWorkerNodeToken();
  try {
    const result = await sql.begin(async (tx) => {
      const [state] = await tx<WorkerUpgradeState[]>`SELECT * FROM platform_upgrade_state WHERE id = 'global' FOR SHARE`;
      if (!state || state.phase !== "active") throw new WorkerNodeError("WORKER_UPGRADE_FENCED", "worker enrollment is paused", 503);
      if (!workerAdmissionMatches(state, input, resolveProductVersion()) || !workerGenerationTokenMatches(state, input.generationToken)) {
        throw new WorkerNodeError("WORKER_GENERATION_REJECTED", "worker release, protocol or enrollment generation is not admitted", 403);
      }
      const [existing] = await tx<WorkerRow[]>`SELECT * FROM worker_nodes WHERE id = ${id} FOR UPDATE`;
      if (existing && (!input.existingNodeToken || existing.kind !== "remote" ||
        !workerTokensEqual(hashWorkerToken(input.existingNodeToken), existing.node_token_hash))) {
        throw new WorkerNodeError("WORKER_NODE_EXISTS", "worker node already exists; authenticated re-enrollment required", 409);
      }
      if (existing && (existing.endpoint !== endpoint || existing.protocol !== protocol)) {
        throw new WorkerNodeError("WORKER_HEARTBEAT_OWNERSHIP", "re-enrollment cannot change worker endpoint or ownership", 409);
      }
      const [row] = await tx<WorkerRow[]>`
        INSERT INTO worker_nodes (id, endpoint, protocol, kind, status, api_key_fingerprint,
          node_token_hash, node_token_prefix, capacity_json, labels_json, protocol_version, platform_version, deployment_generation)
        VALUES (${id}, ${endpoint}, ${protocol}, 'remote', 'online', ${fingerprintApiKey(input.apiKey)},
          ${existing?.node_token_hash ?? token.hash}, ${existing?.node_token_prefix ?? token.prefix},
          ${sql.json(capacityJson(input.capacity))}, ${sql.json(parseWorkerLabels(input.labels))},
          ${input.protocolVersion!}, ${input.platformVersion!}, ${input.deploymentGeneration!})
        ON CONFLICT (id) DO UPDATE SET status = 'online', api_key_fingerprint = excluded.api_key_fingerprint,
          capacity_json = excluded.capacity_json, labels_json = excluded.labels_json,
          protocol_version = excluded.protocol_version, platform_version = excluded.platform_version,
          deployment_generation = excluded.deployment_generation, last_heartbeat_at = now(), updated_at = now()
        WHERE worker_nodes.node_token_hash = excluded.node_token_hash
        RETURNING *`;
      if (!row) throw new WorkerNodeError("WORKER_NODE_EXISTS", "worker node already exists", 409);
      return { row, nodeToken: existing ? input.existingNodeToken! : token.plaintext };
    });
    rememberWorkerApiKey(id, input.apiKey);
    await notifyWorkerCapacityAvailable();
    const counts = await leaseCounts();
    return { node: fromRow(result.row, counts.get(id) ?? 0), nodeToken: result.nodeToken };
  } catch (error) {
    if (isUniqueViolation(error)) throw new WorkerNodeError("WORKER_NODE_EXISTS", "worker node already exists", 409);
    throw error;
  }
}

export async function heartbeatWorker(input: WorkerAdmission & {
  token: string;
  nodeId?: string;
  endpoint?: string;
  protocol?: WorkerProtocol;
  apiKey?: string;
  capacity?: WorkerCapacity;
  labels?: Record<string, string>;
}): Promise<DispatchableWorker | null> {
  const result = await sql.begin(async (tx) => {
    const [state] = await tx<WorkerUpgradeState[]>`SELECT * FROM platform_upgrade_state WHERE id = 'global' FOR SHARE`;
    const hash = hashWorkerToken(input.token);
    const [row] = await tx<WorkerRow[]>`SELECT * FROM worker_nodes WHERE node_token_hash = ${hash} FOR UPDATE`;
    if (!row) return null;
    if (input.nodeId && input.nodeId !== row.id) return null;

    if (input.endpoint) {
      const endpoint = row.kind === "remote"
        ? parseRemoteWorkerEndpoint(input.endpoint, remoteWorkerEndpointPolicy())
        : parseWorkerEndpoint(input.endpoint);
      if (endpoint !== row.endpoint) {
        throw new WorkerNodeError("WORKER_HEARTBEAT_OWNERSHIP", "heartbeat cannot change worker endpoint or ownership", 409);
      }
    }
    if (input.protocol && input.protocol !== row.protocol) {
      throw new WorkerNodeError("WORKER_HEARTBEAT_OWNERSHIP", "heartbeat cannot change worker endpoint or ownership", 409);
    }
    const admitted = row.status !== "unavailable" && workerAdmissionMatches(state, input, resolveProductVersion()) &&
      Boolean(state && workerGenerationTokenMatches(state, input.generationToken)) &&
      row.protocol_version === input.protocolVersion && row.platform_version === input.platformVersion &&
      row.deployment_generation === input.deploymentGeneration;
    const capacity = input.capacity ?? parseWorkerCapacity({
      maxSandboxes: row.capacity_json?.max_sandboxes,
      memoryMib: row.capacity_json?.memory_mib,
      cpu: row.capacity_json?.cpu,
    });
    const labels = input.labels ? parseWorkerLabels(input.labels) : { ...row.labels_json };
    if (!input.labels) delete labels.gateway_ipv4;
    const [updated] = await tx<WorkerRow[]>`
      UPDATE worker_nodes SET
        status = ${admitted ? 'online' : 'unavailable'},
        api_key_fingerprint = ${admitted && input.apiKey ? fingerprintApiKey(input.apiKey) : row.api_key_fingerprint},
        capacity_json = ${sql.json({
          max_sandboxes: capacity.maxSandboxes,
          memory_mib: capacity.memoryMib,
          cpu: capacity.cpu,
        })},
        labels_json = ${sql.json(labels)},
        last_heartbeat_at = now(),
        updated_at = now()
       WHERE id = ${row.id} AND kind = ${row.kind}
       RETURNING *`;
    if (!updated) {
      throw new WorkerNodeError("WORKER_HEARTBEAT_OWNERSHIP", "heartbeat cannot change worker endpoint or ownership", 409);
    }
    return updated;
  });
  if (!result) return null;
  if (result.status === "online") {
    if (input.apiKey) rememberWorkerApiKey(result.id, input.apiKey);
    await notifyWorkerCapacityAvailable();
  }
  const counts = await leaseCounts();
  return fromRow(result, counts.get(result.id) ?? 0);
}

export async function applyLocalWorkerSeed(
  spec: ReturnType<typeof localWorkerFromEnv> & { apiKey: string },
): Promise<DispatchableWorker> {
  const existing = await getWorkerNode(spec.id);
  const token = shouldReuseLocalWorkerToken(existing, spec.endpoint) && existing
    ? { hash: existing.nodeTokenHash, prefix: existing.nodeTokenPrefix }
    : generateWorkerNodeToken();
  return upsertLocalNode({
    id: spec.id,
    endpoint: spec.endpoint,
    protocol: spec.protocol,
    kind: "local",
    apiKey: spec.apiKey,
    capacity: spec.capacity,
    labels: spec.labels,
    token,
  });
}

export async function seedLocalWorkerNode(now = Date.now()): Promise<WorkerNodeRecord | null> {
  const runtime = config.runtime;
  if (runtime.agentMode !== "real" || runtime.provider !== "opensandbox") return null;
  if (runtime.openSandbox.kubernetes) return null;
  if (!runtime.workerNodes.seedLocal) return null;
  const apiKey = runtime.openSandbox.apiKey.trim();
  if (!apiKey) return null;
  return applyLocalWorkerSeed(localWorkerFromEnv({
    nodeId: runtime.workerNodes.localNodeId,
    endpoint: runtime.openSandbox.domain,
    protocol: runtime.openSandbox.protocol,
    apiKey,
    maxSandboxes: runtime.workerNodes.maxSandboxes,
    memoryMib: runtime.workerNodes.memoryMib,
    cpu: runtime.workerNodes.cpu,
    now,
  }));
}

export async function forgetWorkerNode(id: string): Promise<DispatchableWorker | null> {
  const node = await getWorkerNode(id);
  if (!node) return null;
  await sql.begin(async (tx) => {
    await tx`SELECT id FROM worker_nodes WHERE id = ${id} FOR UPDATE`;
    const [lease] = await tx`SELECT sandbox_id FROM worker_sandbox_leases WHERE worker_id = ${id} LIMIT 1`;
    if (lease) throw new WorkerNodeError("WORKER_NODE_BUSY", "worker still owns sandbox leases", 409);
    await tx`DELETE FROM worker_nodes WHERE id = ${id}`;
  });
  apiKeys.delete(id);
  workerPtyCircuit.forget(id);
  return node;
}

/** 预检和预留共用节点集。预留先按固定顺序锁节点，再用新语句复读租约，避免并发超卖。 */
export async function workerPlaneCandidates(
  db: SqlExecutor, mode: "admission" | "reserve" | { reuse: string },
): Promise<(DispatchableWorker & { occupied: number; idleSandboxIds: string[] })[]> {
  const knownIds = [...apiKeys.keys()];
  if (!knownIds.length) return [];
  const [state] = await db<WorkerUpgradeState[]>`SELECT * FROM platform_upgrade_state WHERE id = 'global'
    ${mode === "reserve" ? db`FOR SHARE` : db``}`;
  const version = resolveProductVersion();
  if (!state || state.phase !== "active" || (state.target_version && state.target_version !== version)) return [];
  const rows = await db<WorkerRow[]>`
    SELECT * FROM worker_nodes WHERE id = ANY(${knownIds})
      AND status = 'online' AND dispatch_paused_at IS NULL
    ORDER BY id ${mode === "reserve" ? db`FOR UPDATE` : db``}`;
  const evictable = [...warmPoolLeaseProtectionProvider().idleSandboxIds];
  if (typeof mode === "object") evictable.push(mode.reuse);
  const leases = await db<{ worker_id: string; occupied: number; idle: string[] | null }[]>`
    SELECT worker_id, count(*)::int AS occupied,
           array_agg(sandbox_id) FILTER (WHERE job_id = 'warm-pool' AND sandbox_id = ANY(${evictable}::text[])) AS idle
    FROM worker_sandbox_leases WHERE worker_id = ANY(${knownIds}) GROUP BY worker_id`;
  const counts = new Map(leases.map(row => [row.worker_id, row]));
  return rows.map(row => {
    const lease = counts.get(row.id);
    const occupied = lease?.occupied ?? 0;
    const idleSandboxIds = lease?.idle ?? [];
    return { ...fromRow(row, occupied - idleSandboxIds.length), occupied, idleSandboxIds };
  }).filter(node => node.kind === "local" || workerAdmissionMatches(state, node, version));
}

export async function claimWorkerForDispatch(options: ClaimWorkerOptions): Promise<WorkerDispatchClaim | null> {
  return sql.begin(async tx => {
    const nodes = await workerPlaneCandidates(tx, "reserve");
    const now = options.now ?? Date.now();
    const stale = workerStaleAfterMs();
    const preferred = pickRoundRobinWorker(nodes, now, stale, options.placement);
    if (!preferred) return null;
    // 冷创建不能为躲开可驱逐的远端预热租约而抢走本地独占任务的槽位。
    const rank = workerRank(preferred);
    const physical = nodes.filter(node => workerRank(node) === rank)
      .map(node => ({ ...node, activeSandboxes: node.occupied }));
    const worker = pickRoundRobinWorker(physical, now, stale, options.placement);
    if (!worker) return null;
    if (options.jobId === "warm-pool") {
      // 补池只用确定的余量。不能抢在并发冷创建之前消耗最后的槽位。
      const [pending] = await tx`SELECT count(*)::int AS n FROM jobs j WHERE status IN ('claimed','provisioning')
        AND NOT EXISTS (SELECT 1 FROM worker_sandbox_leases l WHERE l.job_id = j.id::text)`;
      if (worker.activeSandboxes + Number(pending.n) >= worker.capacity.maxSandboxes) return null;
    }
    const reservationId = `reserve:${randomUUID()}`;
    await tx`INSERT INTO worker_sandbox_leases (sandbox_id, worker_id, job_id, attempt_id)
      VALUES (${reservationId}, ${worker.id}, ${options.jobId ?? null}, ${options.attemptId ?? null})`;
    await tx`UPDATE worker_nodes SET last_dispatch_at = now(), updated_at = now() WHERE id = ${worker.id}`;
    return { ...worker, activeSandboxes: worker.activeSandboxes + 1, lastDispatchAt: now, reservationId };
  });
}

export async function recordSandboxLease(input: {
  sandboxId: string;
  workerId: string;
  jobId?: string;
  attemptId?: string;
}): Promise<void> {
  const rows = await sql`
    INSERT INTO worker_sandbox_leases (sandbox_id, worker_id, job_id, attempt_id)
    VALUES (${input.sandboxId}, ${input.workerId}, ${input.jobId ?? null}, ${input.attemptId ?? null})
    ON CONFLICT (sandbox_id) DO NOTHING RETURNING sandbox_id`;
  if (!rows.length) throw new Error("WORKER_PLANE_LEASE_CONFLICT");
}

export async function finalizeSandboxLease(input: {
  reservationId: string;
  sandboxId: string;
  workerId: string;
  jobId?: string;
  attemptId?: string;
}): Promise<void> {
  const rows = await sql`
    UPDATE worker_sandbox_leases
       SET sandbox_id = ${input.sandboxId},
           job_id = ${input.jobId ?? null},
           attempt_id = ${input.attemptId ?? null}
     WHERE sandbox_id = ${input.reservationId} AND worker_id = ${input.workerId}
    RETURNING sandbox_id`;
  if (rows.length === 0) {
    throw new Error(`WORKER_PLANE_LEASE_MISSING: ${input.reservationId}`);
  }
}

/** 进程重启后只认同一轮唯一落库的实际句柄；预留号不是沙箱。 */
export async function lookupProvisionLease(input: { jobId: string; attemptId: string }) {
  const rows = await sql<{ workerId: string; sandboxId: string }[]>`
    SELECT worker_id AS "workerId", sandbox_id AS "sandboxId" FROM worker_sandbox_leases
    WHERE job_id=${input.jobId} AND attempt_id=${input.attemptId} AND sandbox_id NOT LIKE 'reserve:%'
    LIMIT 2`;
  // null 表示冲突，不能把它当成尚未取得创建句柄。
  return rows.length > 1 ? null : rows.at(0);
}

export async function lookupSandboxLease(sandboxId: string): Promise<string | null> {
  const [row] = await sql<{ worker_id: string }[]>`
    SELECT worker_id FROM worker_sandbox_leases WHERE sandbox_id = ${sandboxId}`;
  return row?.worker_id ?? null;
}

/** 从洁净预热池移交容器给真实 Job 时，原子将租约归属改绑到真实 (jobId, attemptId)。 */
export async function rebindSandboxLease(input: {
  sandboxId: string;
  jobId: string;
  attemptId: string;
}): Promise<void> {
  const rows = await sql`
    UPDATE worker_sandbox_leases
       SET job_id = ${input.jobId},
           attempt_id = ${input.attemptId}
     WHERE sandbox_id = ${input.sandboxId}
    RETURNING sandbox_id`;
  if (rows.length === 0) {
    throw new Error(`WORKER_PLANE_LEASE_MISSING: ${input.sandboxId}`);
  }
}

export interface WarmPoolProtectedLeaseState {
  readonly idleSandboxIds: readonly string[];
  readonly sandboxIds: readonly string[];
  readonly inflightAttemptIds: readonly string[];
  readonly onReleased?: (sandboxId: string) => void;
}

let warmPoolLeaseProtectionProvider: () => WarmPoolProtectedLeaseState = () => ({
  sandboxIds: [],
  idleSandboxIds: [],
  inflightAttemptIds: [],
});

/** 注册当前进程预热池受保护租约句柄提供者（空闲容器 + 移交在途 + 补池在途 attempt_id）。 */
export function registerWarmPoolLeaseProtectionProvider(
  provider: () => WarmPoolProtectedLeaseState,
): void {
  warmPoolLeaseProtectionProvider = provider;
}

let warmPoolImageInvalidator: ((imageRefOrDigest: string) => Promise<number>) | null = null;

/** 注册预热池镜像失效回调，供镜像刷新、降级、撤销与 GC 路径即时清退旧镜像桶。 */
export function registerWarmPoolImageInvalidator(
  invalidator: ((imageRefOrDigest: string) => Promise<number>) | null,
): void {
  warmPoolImageInvalidator = invalidator;
}

/** 触发已注册的预热池镜像失效逻辑（未启用预热池时返回 0）。 */
export async function invalidateWarmPoolImageRef(imageRefOrDigest: string): Promise<number> {
  const target = imageRefOrDigest.trim();
  if (!target || !warmPoolImageInvalidator) return 0;
  return warmPoolImageInvalidator(target);
}

/** 纯逻辑判定一条 warm-pool 租约行是否处于当前活池保护范围内（供单测与巡检对齐）。 */
export function isWarmPoolLeaseProtected(
  lease: { jobId: string | null; sandboxId: string; attemptId: string | null },
  protectedState: WarmPoolProtectedLeaseState = warmPoolLeaseProtectionProvider(),
): boolean {
  if (lease.jobId !== "warm-pool") return false;
  if (protectedState.sandboxIds.includes(lease.sandboxId)) return true;
  if (lease.attemptId && protectedState.inflightAttemptIds.includes(lease.attemptId)) return true;
  return false;
}

export async function releaseSandboxLease(
  sandboxId: string, owner?: { workerId: string; expected?: Pick<RuntimeResource, "jobId" | "attemptId"> },
): Promise<void> {
  // Retain the exact owner across destroy -> failed run-settlement commit. A
  // restarted Scheduler must never infer disappearance from a missing API key.
  // Boot may destroy before the explicit cleanup intent is prepared. New host
  // observations already require this owner to survive that release attempt.
  const rows = await sql<{ worker_id: string }[]>`DELETE FROM worker_sandbox_leases l WHERE l.sandbox_id = ${sandboxId}
    ${owner ? sql`AND l.worker_id=${owner.workerId}` : sql``}
    ${owner?.expected ? sql`AND l.job_id=${owner.expected.jobId} AND l.attempt_id=${owner.expected.attemptId}` : sql``}
    AND NOT EXISTS (SELECT 1 FROM jobs j JOIN job_attempt_effects e ON e.job_id=j.id
      WHERE ((j.status='waiting_human' AND e.status<>'settled')
          OR (e.intent_json->'host_cleanup'->>'schema'='deepsonar.runtime-cleanup/v1'
            AND e.intent_json->'host_cleanup'->>'state'='pending')
          OR (jsonb_array_length(COALESCE(e.intent_json->'host_process_audits','[]'::jsonb))>0
            AND COALESCE(e.intent_json->'host_cleanup'->>'state','pending')='pending'
            AND e.job_id::text=l.job_id AND e.attempt_id::text=l.attempt_id)) AND j.sandbox_id=l.sandbox_id
        AND e.effect_kind='agent_run'
        AND e.resource_identity_json->>'sandbox_id'=l.sandbox_id
        AND (l.attempt_id IS NULL OR e.attempt_id::text=l.attempt_id))
    RETURNING l.worker_id`;
  if (rows.length > 0) await notifyWorkerCapacityAvailable();
}

/** Job statuses that may still hold a live sandbox and therefore a lease. */
export const SANDBOX_LEASE_HOLDING_JOB_STATUSES = [
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
] as const;

/** #1339：哪些宿主当前被停派（库里的持久状态，不是进程内名单）。 */
export async function listDispatchPausedWorkerIds(): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM worker_nodes WHERE dispatch_paused_at IS NOT NULL ORDER BY id`;
  return rows.map((row) => row.id);
}

export type WorkerHealthOutcome = "paused" | "resumed" | "counted" | "verified" | "stale";

/** 检查轮次：令牌用于写回 CAS，paused 表示领到时该宿主是否已停派。 */
export type WorkerHealthRound = { token: string; paused: boolean };

/**
 * 领取一次探针租约（#1339）。多调度器同时看到同一台宿主时只有一台能领到，
 * 避免重复建探测沙箱；租约过期（探针崩溃/被杀）后别的副本可以接手。
 */
export async function claimWorkerHealthProbe(workerId: string, leaseMs: number): Promise<WorkerHealthRound | null> {
  const [row] = await sql<{ dispatch_check_token: string; dispatch_paused_at: Date | null }[]>`
    UPDATE worker_nodes
       SET dispatch_probe_started_at = now(),
           dispatch_check_token = dispatch_check_token + 1,
           updated_at = now()
     WHERE id = ${workerId}
       AND dispatch_probe_unknown_at IS NULL
       AND (dispatch_reprobe_after IS NULL OR dispatch_reprobe_after <= now())
       AND (
         dispatch_probe_started_at IS NULL
         OR (
           -- 只接过「领了租约但从没发出创建请求」的轮次。已经发出去的轮次，
           -- 过期不证明宿主侧没有沙箱，必须人工确认。
           dispatch_probe_attempted_at IS NULL
           AND dispatch_probe_started_at < now() - (${Math.max(1, Math.trunc(leaseMs))} * interval '1 millisecond')
         )
       )
    RETURNING dispatch_check_token, dispatch_paused_at`;
  if (!row) return null;
  return { token: String(row.dispatch_check_token), paused: row.dispatch_paused_at !== null };
}

/**
 * 释放租约与写入最早可复检时刻必须在**同一条** UPDATE 里（#1339 评审 f8b39af2）：
 * 分成两条 SQL 时，另一个副本能在中间领到检查，最小间隔就形同不存在。
 * `reprobeMs <= 0` 表示不设窗口。
 */
function reprobeWindowSql(reprobeMs: number) {
  const ms = Math.max(0, Math.trunc(reprobeMs));
  return ms > 0
    ? sql`now() + (${ms} * interval '1 millisecond')`
    : sql`dispatch_reprobe_after`;
}

/**
 * 记录一次宿主健康检查结果（#1339）。
 *
 * 计数、解除与写入是**一条**原子 UPDATE，并用检查开始时读到的轮次令牌做 CAS：
 * - 期间任何其它副本改了状态（新的失败、恢复、又一轮检查），令牌就变了，这次结果作废；
 * - 因此「先计数、再被别的副本写失败、最后只按 id 清空」这种交错不可能发生，
 *   也不会出现「恢复之后旧失败又把宿主停派」。
 * 健康时要连续通过 `resumePasses` 次才解除，被一次失败打断就清零。
 */
export async function applyWorkerHealthCheck(
  workerId: string,
  healthy: boolean,
  round: WorkerHealthRound,
  resumePasses: number,
  reprobeMs = 0,
): Promise<WorkerHealthOutcome> {
  const need = Math.max(1, Math.trunc(resumePasses));
  if (!healthy) {
    const rows = await sql<{ id: string }[]>`
      UPDATE worker_nodes
         SET dispatch_paused_at = now(),
             dispatch_pause_reason = '宿主级 PTY 检查未通过，暂停向该宿主派新任务',
             dispatch_resume_passes = 0,
             dispatch_check_token = dispatch_check_token + 1,
             dispatch_probe_started_at = NULL,
             dispatch_reprobe_after = ${reprobeWindowSql(reprobeMs)},
             dispatch_probe_attempted_at = NULL,
             updated_at = now()
       WHERE id = ${workerId} AND dispatch_check_token = ${round.token}
      RETURNING id`;
    return rows.length > 0 ? "paused" : "stale";
  }
  // 领租约时还没停派：这次通过只算「验证过了」，没有可解除的停派状态。
  // 也必须清回探针租约，否则该宿主接下来一整个租约窗口都领不到复查。
  if (!round.paused) {
    return (await releaseWorkerHealthProbe(workerId, round, reprobeMs)) ? "verified" : "stale";
  }
  const rows = await sql<{ resumed: boolean }[]>`
    UPDATE worker_nodes
       SET dispatch_resume_passes = CASE WHEN dispatch_resume_passes + 1 >= ${need} THEN 0 ELSE dispatch_resume_passes + 1 END,
           dispatch_paused_at = CASE WHEN dispatch_resume_passes + 1 >= ${need} THEN NULL ELSE dispatch_paused_at END,
           dispatch_pause_reason = CASE WHEN dispatch_resume_passes + 1 >= ${need} THEN NULL ELSE dispatch_pause_reason END,
           dispatch_check_token = dispatch_check_token + 1,
           dispatch_probe_started_at = NULL,
           dispatch_probe_attempted_at = NULL,
           dispatch_reprobe_after = ${reprobeWindowSql(reprobeMs)},
           updated_at = now()
     WHERE id = ${workerId}
       AND dispatch_check_token = ${round.token}
       AND dispatch_paused_at IS NOT NULL
     RETURNING dispatch_paused_at IS NULL AS resumed`;
  const row = rows[0];
  if (!row) return "stale";
  if (row.resumed) await notifyWorkerCapacityAvailable();
  return row.resumed ? "resumed" : "counted";
}

/**
 * 记下一次「创建结果未知」的探针轮次（#1339）。
 *
 * 未知不等于失败：宿主可能已经建出探针沙箱，而我们没有句柄。这时既不能判健康，
 * 也不能判坏，更不能让下一个副本在租约过期后假设「旧探针已经没了」。所以把未知
 * 记成宿主级持久状态：之后谁都不自动建探针，直到人工确认宿主已结束那一次创建。
 */
export async function markWorkerProbeAttempted(workerId: string, round: WorkerHealthRound): Promise<boolean> {
  const rows = await sql<{ dispatch_check_token: string }[]>`
    UPDATE worker_nodes
       SET dispatch_probe_attempted_at = now(),
           dispatch_probe_started_at = now(),
           dispatch_check_token = dispatch_check_token + 1,
           updated_at = now()
     WHERE id = ${workerId} AND dispatch_check_token = ${round.token}
    RETURNING dispatch_check_token`;
  if (rows.length === 0) return false;
  // 令牌变了：后续写回必须用数据库返回的新令牌（bigint 文本），否则 CAS 永远不命中。
  round.token = String(rows[0]!.dispatch_check_token);
  return true;
}

export async function markWorkerProbeUnknown(workerId: string, round: WorkerHealthRound, reprobeMs = 0): Promise<boolean> {
  const rows = await sql<{ dispatch_check_token: string }[]>`
    UPDATE worker_nodes
       SET dispatch_probe_unknown_at = now(),
           dispatch_probe_started_at = NULL,
           dispatch_probe_attempted_at = NULL,
           dispatch_check_token = dispatch_check_token + 1,
           dispatch_reprobe_after = ${reprobeWindowSql(reprobeMs)},
           updated_at = now()
     WHERE id = ${workerId} AND dispatch_check_token = ${round.token}
    RETURNING dispatch_check_token`;
  if (rows.length === 0) return false;
  round.token = String(rows[0]!.dispatch_check_token);
  return true;
}

/** 只读：这台宿主的探针轮次状态，供维护者判断卡在哪一轮（#1339）。 */
export async function readWorkerProbeState(workerId: string): Promise<{
  worker_id: string;
  check_token: string;
  probe_started_at: Date | null;
  probe_attempted_at: Date | null;
  probe_unknown_at: Date | null;
  paused_at: Date | null;
  pause_reason: string | null;
  resume_passes: number;
} | null> {
  const [row] = await sql<{
    id: string; dispatch_check_token: string; dispatch_probe_started_at: Date | null;
    dispatch_probe_attempted_at: Date | null; dispatch_probe_unknown_at: Date | null;
    dispatch_paused_at: Date | null; dispatch_pause_reason: string | null; dispatch_resume_passes: number;
  }[]>`
    SELECT id, dispatch_check_token, dispatch_probe_started_at, dispatch_probe_attempted_at,
           dispatch_probe_unknown_at, dispatch_paused_at, dispatch_pause_reason, dispatch_resume_passes
      FROM worker_nodes WHERE id = ${workerId}`;
  if (!row) return null;
  return {
    worker_id: row.id,
    check_token: String(row.dispatch_check_token),
    probe_started_at: row.dispatch_probe_started_at,
    probe_attempted_at: row.dispatch_probe_attempted_at,
    probe_unknown_at: row.dispatch_probe_unknown_at,
    paused_at: row.dispatch_paused_at,
    pause_reason: row.dispatch_pause_reason,
    resume_passes: row.dispatch_resume_passes,
  };
}

/**
 * 清掉滞留的探针轮次（#1339）：结果未知，或创建已发出但进程崩了、连未知都没来得及写。
 * 只能由人工/维护流程在确认宿主侧已没有遗留探针后调用。
 * 必须带上人工核对时的轮次令牌：迟到的旧清除不能抹掉下一轮。
 */
export async function clearWorkerProbeUnknown(workerId: string, expectedToken: string, db: SqlExecutor = sql): Promise<boolean> {
  const rows = await db<{ id: string }[]>`
    UPDATE worker_nodes
       SET dispatch_probe_unknown_at = NULL,
           dispatch_probe_started_at = NULL,
           dispatch_probe_attempted_at = NULL,
           dispatch_check_token = dispatch_check_token + 1,
           updated_at = now()
     WHERE id = ${workerId}
       AND (dispatch_probe_unknown_at IS NOT NULL OR dispatch_probe_attempted_at IS NOT NULL)
       AND dispatch_check_token = ${expectedToken}
    RETURNING id`;
  return rows.length > 0;
}

/**
 * 释放本轮探针租约而不改动停派状态（#1339）。
 *
 * 用于两种情况：检查没发起（无法验证）、以及宿主本来就没停派却验证通过了。
 * 不释放的话这台宿主在租约到期前领不到下一次复查。令牌 CAS 保证不会清掉别人领的租约。
 */
export async function releaseWorkerHealthProbe(workerId: string, round: WorkerHealthRound, reprobeMs = 0): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    UPDATE worker_nodes
       SET dispatch_probe_started_at = NULL,
           dispatch_probe_attempted_at = NULL,
           dispatch_check_token = dispatch_check_token + 1,
           dispatch_reprobe_after = ${reprobeWindowSql(reprobeMs)},
           updated_at = now()
     WHERE id = ${workerId} AND dispatch_check_token = ${round.token}
    RETURNING id`;
  return rows.length > 0;
}

export interface WorkerLeaseSource {
  readonly inflightReservations: ReadonlySet<string>;
  listOnWorker(workerId: string): Promise<RuntimeResource[] | null>;
}

/** 预留号不是沙箱。真实的预热或未知句柄则必须由持久化的原宿主证明缺席。 */
export async function releaseOrphanSandboxLeases(source?: WorkerLeaseSource): Promise<number> {
  const orphan = sql`NOT EXISTS (SELECT 1 FROM job_attempt_effects e
       WHERE e.effect_kind='agent_run' AND e.resource_identity_json->>'sandbox_id'=l.sandbox_id
         AND e.attempt_id::text=l.attempt_id AND e.job_id::text=l.job_id
         AND jsonb_array_length(COALESCE(e.intent_json->'host_process_audits','[]'::jsonb))>0
         AND COALESCE(e.intent_json->'host_cleanup'->>'state','pending')='pending')
     AND NOT EXISTS (
       SELECT 1 FROM jobs j
        WHERE j.status = ANY(${[...SANDBOX_LEASE_HOLDING_JOB_STATUSES]})
          AND (j.id::text = l.job_id OR j.sandbox_id = l.sandbox_id)
     )
     AND (l.sandbox_id LIKE 'reserve:%' OR NOT EXISTS (
       SELECT 1 FROM worker_sandbox_leases other
        WHERE other.job_id=l.job_id AND other.attempt_id=l.attempt_id
          AND other.sandbox_id<>l.sandbox_id AND other.sandbox_id NOT LIKE 'reserve:%'
     ))`;
  const needsHost = sql`l.sandbox_id NOT LIKE 'reserve:%' AND (l.job_id IS NULL OR l.job_id='warm-pool' OR EXISTS (
       SELECT 1 FROM job_attempt_effects e
       WHERE e.job_id::text=l.job_id AND e.attempt_id::text=l.attempt_id AND e.effect_kind='provision'
         AND (e.status IN ('unknown','effect_pending')
           OR (e.status='settled' AND e.settlement_json->>'result'='unknown_effect'))
     ))`;
  const candidates = await sql<{
    sandboxId: string; workerId: string; jobId: string | null; attemptId: string | null; version: string; needsHost: boolean;
  }[]>`SELECT l.sandbox_id AS "sandboxId", l.worker_id AS "workerId", l.job_id AS "jobId", l.attempt_id AS "attemptId",
      l.xmin::text AS version, (${needsHost}) AS "needsHost" FROM worker_sandbox_leases l WHERE ${orphan}`;
  const warm = warmPoolLeaseProtectionProvider();
  const lists = new Map<string, RuntimeResource[] | null>();
  const releasable = [];
  for (const lease of candidates) {
    const { sandboxId, workerId, jobId, attemptId, version, needsHost } = lease;
    if (source?.inflightReservations.has(sandboxId) || isWarmPoolLeaseProtected(lease, warm)) continue;
    if (needsHost) {
      if (!source || !jobId || !attemptId || !validSandboxId(sandboxId)) continue;
      let resources = lists.get(workerId);
      if (resources === undefined) {
        resources = await source.listOnWorker(workerId).catch(error => {
          warnSwallowedError("worker-nodes", "list_lease_owner", error, { workerId });
          return null;
        });
        lists.set(workerId, resources);
      }
      if (!resources || resources.some(item => item.resourceId === sandboxId
        || (item.jobId === jobId && item.attemptId === attemptId))) continue;
    }
    releasable.push({ id: sandboxId, version, confirmed: needsHost });
  }
  if (!releasable.length) return 0;
  // 查宿主期间不持有数据库锁。删除前复查任务、冲突和行版本，防止误删改绑或重建的租约。
  const rows = await sql<{ sandbox_id: string }[]>`
    DELETE FROM worker_sandbox_leases l
    USING jsonb_to_recordset(${sql.json(releasable)}) AS r(id text, version text, confirmed boolean)
    WHERE l.sandbox_id=r.id AND l.xmin::text=r.version AND ${orphan} AND (r.confirmed OR NOT (${needsHost}))
    RETURNING l.sandbox_id`;
  if (rows.length > 0) await notifyWorkerCapacityAvailable();
  for (const row of rows) warm.onReleased?.(row.sandbox_id);
  return rows.length;
}
