import type { OpenSandboxClient, OpenSandboxConnection, OpenSandboxCreateInput } from "@deepsonar/runtime-sandbox";
import type { DispatchableWorker } from "./model.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import {
  claimWorkerForDispatch,
  finalizeSandboxLease,
  listWorkerNodes,
  lookupSandboxLease,
  rebindSandboxLease,
  recordSandboxLease,
  releaseSandboxLease,
  workerApiKey,
  type ClaimWorkerOptions,
  type WorkerDispatchClaim,
} from "./registry.js";

export type WorkerClientFactory = (connection: OpenSandboxConnection) => OpenSandboxClient;

export type WorkerPlaneDeps = {
  createClient: WorkerClientFactory;
  now?: () => number;
  listWorkers?: () => Promise<DispatchableWorker[]>;
  claimWorker?: (options?: ClaimWorkerOptions) => Promise<WorkerDispatchClaim | null>;
  finalizeLease?: (input: {
    reservationId: string;
    sandboxId: string;
    workerId: string;
    jobId?: string;
    attemptId?: string;
  }) => Promise<void>;
  recordLease?: (input: { sandboxId: string; workerId: string; jobId?: string; attemptId?: string }) => Promise<void>;
  lookupLease?: (sandboxId: string) => Promise<string | null>;
  rebindLease?: (input: { sandboxId: string; jobId: string; attemptId: string }) => Promise<void>;
  releaseLease?: (sandboxId: string) => Promise<void>;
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
    apiKey,
    protocol: node.protocol,
    useServerProxy: true,
  };
}

export function createNeedsLocalWorker(input: Pick<OpenSandboxCreateInput, "volumes" | "networkPolicy">): boolean {
  return input.volumes.length > 0
    || input.networkPolicy.defaultAction === "allow"
    || input.networkPolicy.egress.length > 0;
}

const MAX_ATTEMPTED_CREATE_WORKERS = 1024;

function attemptedCreateKey(jobId: string, attemptId: string): string {
  return `${jobId.toLowerCase()}:${attemptId.toLowerCase()}`;
}

export function createWorkerPlaneOpenSandboxClient(options: WorkerPlaneDeps): OpenSandboxClient {
  const clients = new Map<string, { connection: OpenSandboxConnection; client: OpenSandboxClient }>();
  // #1309 / #1838：记录单次 create 尝试命中的精确 worker，供 listOnCreateHost / verifyAbsent /
  // recordAdoptedLease 直接定位原创建宿主（绝不跨节点兜底）。
  // 该映射仅驻留进程内存（上限 1024 LRU），仅覆盖未重启且未淘汰窗口；重启或淘汰后保守返回 null/false。
  const attemptedCreateWorkers = new Map<string, string>();
  const listWorkers = options.listWorkers ?? listWorkerNodes;
  const claimWorker = options.claimWorker ?? claimWorkerForDispatch;
  const finalizeLease = options.finalizeLease ?? finalizeSandboxLease;
  const recordLease = options.recordLease ?? recordSandboxLease;
  const lookupLease = options.lookupLease ?? lookupSandboxLease;
  const rebindLease = options.rebindLease ?? rebindSandboxLease;
  const releaseLease = options.releaseLease ?? releaseSandboxLease;
  const apiKeyOf = options.apiKeyOf ?? workerApiKey;

  function clientFor(node: DispatchableWorker): OpenSandboxClient | null {
    const connection = connectionOf(node, apiKeyOf);
    if (!connection) return null;
    const cached = clients.get(node.id);
    if (cached && cached.connection.domain === connection.domain
      && cached.connection.protocol === connection.protocol && cached.connection.apiKey === connection.apiKey) return cached.client;
    const created = options.createClient(connection);
    clients.set(node.id, { connection, client: created });
    return created;
  }

  return {
    async create(input) {
      const requireLocal = createNeedsLocalWorker(input);
      const jobId = input.metadata["deepsonar.job"];
      const attemptId = input.metadata["deepsonar.attempt"];
      const claimed = await claimWorker({ requireLocal, now: options.now?.(), jobId, attemptId });
      if (!claimed) throw new Error("WORKER_PLANE_NO_CAPACITY");
      if (jobId && attemptId) {
        const key = attemptedCreateKey(jobId, attemptId);
        if (attemptedCreateWorkers.has(key)) attemptedCreateWorkers.delete(key);
        if (attemptedCreateWorkers.size >= MAX_ATTEMPTED_CREATE_WORKERS) {
          const oldest = attemptedCreateWorkers.keys().next().value;
          if (oldest !== undefined) attemptedCreateWorkers.delete(oldest);
        }
        attemptedCreateWorkers.set(key, claimed.id);
      }
      let reserved: string | undefined = claimed.reservationId;
      try {
        const client = clientFor(claimed);
        if (!client) throw new Error(`WORKER_PLANE_API_KEY_MISSING: ${claimed.id}`);
        const session = await client.create(input);
        try {
          await finalizeLease({
            reservationId: claimed.reservationId,
            sandboxId: session.id,
            workerId: claimed.id,
            jobId,
            attemptId,
          });
          reserved = undefined;
          // 租约已持久化落库，此时才释放内存中的 create 宿主跟踪。
          if (jobId && attemptId) attemptedCreateWorkers.delete(attemptedCreateKey(jobId, attemptId));
        } catch (error) {
          await session.kill().catch((err) => warnSwallowedError("worker-nodes-multiplex", "rollback_session_kill", err, { workerId: claimed.id }));
          await session.close().catch((err) => warnSwallowedError("worker-nodes-multiplex", "rollback_session_close", err, { workerId: claimed.id }));
          throw error;
        }
        return session;
      } finally {
        if (reserved) await releaseLease(reserved).catch((err) => warnSwallowedError("worker-nodes-multiplex", "release_lease", err, { workerId: claimed.id }));
      }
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
    async destroy(id) {
      const workerId = await lookupLease(id);
      if (!workerId) throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNKNOWN");
      const node = (await listWorkers()).find(item => item.id === workerId);
      if (!node) throw new Error("WORKER_PLANE_SANDBOX_OWNER_UNAVAILABLE");
      const client = clientFor(node);
      if (!client) throw new Error("WORKER_PLANE_API_KEY_MISSING");
      if (!client.destroy) throw new Error("WORKER_PLANE_DESTROY_UNSUPPORTED");
      await client.destroy(id);
      // Only this persisted owner is authoritative. A partial multi-worker list
      // (especially before remote keys return after restart) cannot prove exit.
      if ((await client.list()).some(resource => resource.resourceId === id)) {
        throw new Error("WORKER_PLANE_RESOURCE_STILL_PRESENT");
      }
      // Failed/unconfirmed destroys keep ownership and capacity. The registry
      // also retains a waiting_human run's lease until its SQL settlement commits.
      await releaseLease(id);
    },
    async rebindLease(input) {
      await rebindLease(input);
    },
    async list(filter) {
      const items = [];
      for (const node of await listWorkers()) {
        const client = clientFor(node);
        if (!client) continue;
        items.push(...await client.list(filter));
      }
      return items;
    },
    /**
     * #1309：只查本次 create 命中的那台 worker。宿主未知（没有记录、节点已下线、
     * 缺 API key）一律返回 null，调用方不得据此在任何其它宿主上采纳匹配。
     */
    async listOnCreateHost(filter) {
      const workerId = attemptedCreateWorkers.get(attemptedCreateKey(filter.jobId, filter.attemptId));
      if (!workerId) return null;
      const node = (await listWorkers()).find((item) => item.id === workerId);
      if (!node) return null;
      const client = clientFor(node);
      if (!client) return null;
      return client.list(filter);
    },
    /**
     * #1838：将晚到孤儿沙箱租约补记回原创建宿主；仅当进程内 create 归属仍存在且
     * 节点可用并完成落库后才删除追踪项并返回 true，否则 fail-closed 返回 false。
     */
    async recordAdoptedLease(input) {
      const key = attemptedCreateKey(input.jobId, input.attemptId);
      const workerId = attemptedCreateWorkers.get(key);
      if (!workerId) return false;
      const node = (await listWorkers()).find((item) => item.id === workerId);
      if (!node) return false;
      await recordLease({
        sandboxId: input.sandboxId,
        workerId: node.id,
        jobId: input.jobId,
        attemptId: input.attemptId,
      });
      attemptedCreateWorkers.delete(key);
      return true;
    },
    async verifyAbsent(filter) {
      const workerId = attemptedCreateWorkers.get(attemptedCreateKey(filter.jobId, filter.attemptId));
      // #1838：verifyAbsent 仅代表瞬时观测；create 超时后服务端仍可能晚到创建容器，
      // 保留 attemptedCreateWorkers 直到 finalizeLease 成功、孤儿收养落库或 LRU 淘汰。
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
