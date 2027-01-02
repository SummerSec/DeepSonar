import {
  WARM_POOL_JOB_META,
  validSandboxId,
  WorkerPlaneNoCapacityError,
  type OpenSandboxClient,
  type OpenSandboxConnection,
} from "@deepsonar/runtime-sandbox";
import { createPlacement, remoteGatewayIp, workerRank, workerSecurityBackend } from "./placement.js";
import { sql } from "../../db.js";
import { pickRoundRobinWorker, workerIsDispatchable, type DispatchableWorker } from "./model.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import {
  claimWorkerForDispatch,
  finalizeSandboxLease,
  listWorkerNodes,
  lookupSandboxLease,
  lookupProvisionLease,
  rebindSandboxLease,
  recordSandboxLease,
  releaseSandboxLease,
  workerApiKey,
  workerPlaneCandidates,
  workerStaleAfterMs,
  type ClaimWorkerOptions,
  type WorkerDispatchClaim,
  type WorkerLeaseSource,
} from "./registry.js";

export type WorkerClientFactory = (connection: OpenSandboxConnection) => OpenSandboxClient;

// 预热池把列表中的原对象交回销毁；来源只在本进程传递，不能由宿主标签声明。
const listedWorker = Symbol("listedWorker");

export type WorkerPlaneDeps = {
  createClient: WorkerClientFactory;
  now?: () => number;
  listWorkers?: () => Promise<DispatchableWorker[]>;
  claimWorker?: (options: ClaimWorkerOptions) => Promise<WorkerDispatchClaim | null>;
  finalizeLease?: (input: {
    reservationId: string;
    sandboxId: string;
    workerId: string;
    jobId?: string;
    attemptId?: string;
  }) => Promise<void>;
  recordLease?: (input: { sandboxId: string; workerId: string; jobId?: string; attemptId?: string }) => Promise<void>;
  lookupLease?: (sandboxId: string) => Promise<string | null>;
  lookupProvisionLease?: typeof lookupProvisionLease;
  rebindLease?: (input: { sandboxId: string; jobId: string; attemptId: string }) => Promise<void>;
  releaseLease?: typeof releaseSandboxLease;
  apiKeyOf?: (workerId: string) => string | undefined;
};

function connectionOf(
  node: DispatchableWorker,
  apiKeyOf: (workerId: string) => string | undefined,
): OpenSandboxConnection | null {
  const apiKey = apiKeyOf(node.id);
  if (!apiKey) return null;
  return {
    domain: node.endpoint,
    securityBackend: workerSecurityBackend(node),
    apiKey,
    protocol: node.protocol,
    useServerProxy: true,
  };
}

async function matchingReceipts(client: OpenSandboxClient, filter: { jobId: string; attemptId: string }) {
  const listed = await client.list(filter);
  const matches = listed.filter(item => item.jobId === filter.jobId && item.attemptId === filter.attemptId);
  if (matches.some(item => !validSandboxId(item.resourceId))) return null;
  if (matches.length === 1 && listed.filter(item => item.resourceId === matches[0].resourceId).length !== 1) return null;
  return matches;
}

export function createWorkerPlaneOpenSandboxClient(options: WorkerPlaneDeps): OpenSandboxClient & WorkerLeaseSource {
  const inflightReservations = new Set<string>();
  const clients = new Map<string, { connection: OpenSandboxConnection; client: OpenSandboxClient }>();
  // #1309：记录单次 create 尝试命中的精确 worker，供 verifyAbsent 直接查询该 worker（绝不跨节点漏查）。
  const attemptedCreateWorkers = new Map<string, { workerId: string; sandboxId?: string }>();
  const listWorkers = options.listWorkers ?? listWorkerNodes;
  const claimWorker = options.claimWorker ?? claimWorkerForDispatch;
  const finalizeLease = options.finalizeLease ?? finalizeSandboxLease;
  const recordLease = options.recordLease ?? recordSandboxLease;
  const lookupLease = options.lookupLease ?? lookupSandboxLease;
  const rebindLease = options.rebindLease ?? rebindSandboxLease;
  const releaseLease = options.releaseLease ?? releaseSandboxLease;
  const apiKeyOf = options.apiKeyOf ?? workerApiKey;

  async function createOwner(filter: { jobId: string; attemptId: string }) {
    const attempted = attemptedCreateWorkers.get(`${filter.jobId}:${filter.attemptId}`);
    const lease = await (options.lookupProvisionLease ?? lookupProvisionLease)(filter);
    if (lease === null) return undefined;
    if (!lease) return attempted?.sandboxId === undefined ? attempted : undefined;
    if (!validSandboxId(lease.sandboxId) || (attempted && lease.workerId !== attempted.workerId)
      || (attempted?.sandboxId !== undefined && lease.sandboxId !== attempted.sandboxId)) return undefined;
    return lease;
  }

  function clientFor(node: DispatchableWorker): OpenSandboxClient | null {
    const connection = connectionOf(node, apiKeyOf);
    if (!connection) return null;
    const cached = clients.get(node.id);
    if (cached && cached.connection.securityBackend === connection.securityBackend && cached.connection.domain === connection.domain
      && cached.connection.protocol === connection.protocol && cached.connection.apiKey === connection.apiKey) return cached.client;
    const created = options.createClient(connection);
    clients.set(node.id, { connection, client: created });
    return created;
  }

  return {
    managesOutboundCreateFence: true,
    inflightReservations,
    async listOnWorker(workerId) {
      const [node, duplicate] = (await listWorkers()).filter(node => node.id === workerId);
      if (!node || duplicate) return null;
      const client = clientFor(node);
      return client ? client.list() : null;
    },
    async create(input) {
      const placement = createPlacement(input);
      const jobId = input.metadata["deepsonar.job"];
      const attemptId = input.metadata["deepsonar.attempt"];
      const claimed = await claimWorker({ placement, now: options.now?.(), jobId, attemptId });
      if (!claimed) throw new WorkerPlaneNoCapacityError();
      if (!workerSecurityBackend(claimed)) {
        await releaseLease(claimed.reservationId);
        throw new WorkerPlaneNoCapacityError();
      }
      const key = jobId && attemptId && jobId !== WARM_POOL_JOB_META ? `${jobId}:${attemptId}` : undefined;
      const owner: { workerId: string; sandboxId?: string } = { workerId: claimed.id };
      if (key) {
        if (attemptedCreateWorkers.size >= 1024) {
          const oldest = attemptedCreateWorkers.keys().next().value;
          if (oldest !== undefined) attemptedCreateWorkers.delete(oldest);
        }
        attemptedCreateWorkers.set(key, owner);
      }
      let reserved: string | undefined = claimed.reservationId;
      inflightReservations.add(reserved);
      try {
        const gatewayIp = claimed.kind === "remote" && placement === "gateway" ? remoteGatewayIp(claimed) : undefined;
        if (claimed.kind === "remote" && placement !== "isolated" && !gatewayIp) throw new WorkerPlaneNoCapacityError();
        const client = clientFor(claimed);
        if (!client) throw new Error(`WORKER_PLANE_API_KEY_MISSING: ${claimed.id}`);
        const { onBeforeOutboundCreate, ...outboundInput } = input;
        if (outboundInput.signal?.aborted) throw new Error("provision 已取消");
        onBeforeOutboundCreate?.();
        const session = await client.create(outboundInput);
        try {
          await finalizeLease({
            reservationId: claimed.reservationId,
            sandboxId: session.id,
            workerId: claimed.id,
            jobId,
            attemptId,
          });
          // 写入租约不等于交付。准入拒绝且清理未确认时仍需原宿主和精确句柄对账。
          owner.sandboxId = session.id;
          if (key) session.onDelivered = () => {
            if (attemptedCreateWorkers.get(key) === owner) attemptedCreateWorkers.delete(key);
          };
          reserved = undefined;
        } catch (error) {
          if (validSandboxId(session.id)) {
            await session.kill().catch((err) => warnSwallowedError("worker-nodes-multiplex", "rollback_session_kill", err, { workerId: claimed.id }));
          }
          await session.close().catch((err) => warnSwallowedError("worker-nodes-multiplex", "rollback_session_close", err, { workerId: claimed.id }));
          throw error;
        }
        if (gatewayIp) session.remoteGatewayIp = gatewayIp;
        return session;
      } finally {
        inflightReservations.delete(claimed.reservationId);
        if (reserved) await releaseLease(reserved).catch((err) => warnSwallowedError("worker-nodes-multiplex", "release_lease", err, { workerId: claimed.id }));
      }
    },
    async preferredEvictions(input, idleIds) {
      const nodes = await workerPlaneCandidates(sql, "admission");
      const placement = createPlacement(input);
      const now = options.now?.() ?? Date.now();
      const stale = workerStaleAfterMs();
      const next = pickRoundRobinWorker(nodes, now, stale, placement);
      if (!next) return new Set<string>();
      const rank = workerRank(next);
      return new Set(nodes.flatMap(node => workerRank(node) === rank && workerIsDispatchable(node, now, stale, placement)
        ? node.idleSandboxIds.filter(id => idleIds.includes(id)) : []));
    },
    async canReuse(session, input) {
      const owner = await lookupLease(session.id);
      const placement = createPlacement(input);
      const nodes = await workerPlaneCandidates(sql, { reuse: session.id });
      const now = options.now?.() ?? Date.now();
      const stale = workerStaleAfterMs();
      const node = nodes.find(item => item.id === owner);
      if (!node || !workerIsDispatchable(node, now, stale, placement)) return false;
      const next = pickRoundRobinWorker(nodes, now, stale, placement);
      if (!next || workerRank(next) !== workerRank(node)) return false;
      return placement !== "gateway" || remoteGatewayIp(node) === session.remoteGatewayIp;
    },
    async connect(id) {
      const workerId = await lookupLease(id);
      const nodes = await listWorkers();
      const ordered = workerId ? nodes.filter((node) => node.id === workerId) : nodes;
      for (const node of ordered) {
        const client = clientFor(node);
        if (!client) continue;
        const session = await client.connect(id);
        if (session) {
          if (!workerId) await recordLease({ sandboxId: id, workerId: node.id }).catch((err) => warnSwallowedError("worker-nodes-multiplex", "record_discovered_lease", err, { workerId: node.id }));
          return session;
        }
      }
      return undefined;
    },
    async destroy(id, expected) {
      if (!validSandboxId(id)) throw new Error("WORKER_PLANE_INVALID_SANDBOX_ID");
      const workerId = await lookupLease(id);
      if (!workerId || (expected && listedWorker in expected && expected[listedWorker] !== workerId)) {
        throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNKNOWN");
      }
      const [node, duplicate] = (await listWorkers()).filter(node => node.id === workerId);
      if (!node || duplicate) throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNAVAILABLE");
      const client = clientFor(node);
      if (!client) throw new Error("WORKER_PLANE_API_KEY_MISSING");
      if (!client.destroy) throw new Error("WORKER_PLANE_DESTROY_UNSUPPORTED");
      if (expected) {
        const lease = await (options.lookupProvisionLease ?? lookupProvisionLease)(expected);
        if (lease?.workerId !== workerId || lease.sandboxId !== id) throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNKNOWN");
        // 过滤列表为空不能证明同名异标资源不存在。完整列表只允许唯一精确匹配或确实缺席。
        const related = (await client.list()).filter(item => item.resourceId === id
          || (item.jobId === expected.jobId && item.attemptId === expected.attemptId));
        if (related.length > 1 || related.some(item => item.resourceId !== id
          || item.jobId !== expected.jobId || item.attemptId !== expected.attemptId)) {
          throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNKNOWN");
        }
      }
      await client.destroy(id);
      // Only this persisted owner is authoritative. A partial multi-worker list
      // (especially before remote keys return after restart) cannot prove exit.
      if ((await client.list()).some(resource => resource.resourceId === id)) {
        throw new Error("WORKER_PLANE_RESOURCE_STILL_PRESENT");
      }
      // Failed/unconfirmed destroys keep ownership and capacity. The registry
      // also retains a waiting_human run's lease until its SQL settlement commits.
      await releaseLease(id, { workerId, expected });
    },
    async rebindLease(input) {
      await rebindLease(input);
    },
    async list(filter) {
      const items = [];
      for (const node of await listWorkers()) {
        const client = clientFor(node);
        if (!client) continue;
        for (const item of await client.list(filter)) {
          items.push(item.jobId === WARM_POOL_JOB_META ? { ...item, [listedWorker]: node.id } : item);
        }
      }
      return items;
    },
    /**
     * #1309：只查本次 create 命中的那台 worker。宿主未知（没有记录、节点已下线、
     * 缺 API key）一律返回 null，调用方不得据此在任何其它宿主上采纳匹配。
     */
    async listOnCreateHost(filter) {
      const owner = await createOwner(filter);
      if (!owner) return null;
      const node = (await listWorkers()).find(item => item.id === owner.workerId);
      const client = node && clientFor(node);
      if (!client) return null;
      const matches = await matchingReceipts(client, filter);
      if (!matches) return null;
      if (owner.sandboxId !== undefined && (matches.length > 1
        || matches.some(item => item.resourceId !== owner.sandboxId))) return null;
      return matches;
    },
    /**
     * #1838：为经原创建宿主单宿主核验采纳的沙箱补齐 worker_sandbox_leases 租约，
     * 使受管清理可通过权威租约定向销毁。原创建宿主未知或已下线时一律 fail closed 返回 false。
     */
    async recordAdoptedLease(input) {
      if (!validSandboxId(input.sandboxId)) return false;
      const owner = await createOwner(input);
      if (!owner || (owner.sandboxId !== undefined && input.sandboxId !== owner.sandboxId)) return false;
      const scoped = await this.listOnCreateHost?.({ jobId: input.jobId, attemptId: input.attemptId });
      if (scoped?.length !== 1 || scoped[0]?.resourceId !== input.sandboxId) return false;
      const node = (await listWorkers()).find((item) => item.id === owner.workerId);
      if (!node) return false;
      const existingWorkerId = await lookupLease(input.sandboxId);
      if (existingWorkerId) return existingWorkerId === node.id && owner.sandboxId === input.sandboxId;
      await recordLease({
        sandboxId: input.sandboxId,
        workerId: node.id,
        jobId: input.jobId,
        attemptId: input.attemptId,
      });
      return true;
    },
    async verifyAbsent(filter) {
      const key = `${filter.jobId}:${filter.attemptId}`;
      const workerId = attemptedCreateWorkers.get(key)?.workerId;
      // #1838：保留 attemptedCreateWorkers（由 1024 上限与成功交付回收），
      // 避免 create 超时后服务端晚到启动孤儿容器时丢失原创建宿主证明。
      if (!workerId) return false;
      const node = (await listWorkers()).find((item) => item.id === workerId);
      if (!node) return false;
      const client = clientFor(node);
      if (!client) return false;
      if (client.verifyAbsent) return client.verifyAbsent(filter);
      return (await client.list(filter)).length === 0;
    },
  };
}
