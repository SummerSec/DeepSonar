/**
 * #1339：单台 worker 的独立健康检查。
 *
 * 在该宿主正在跑的沙箱上开一次真实 PTY 往返来判定终端通路是否恢复；检查失败才允许
 * 继续暂停向该 worker 派新任务，检查本身不动任何已运行 Job，也不删除或重建沙箱。
 */
import { createSdkOpenSandboxClient } from "@deepsonar/runtime-sandbox";
import { inc } from "../../metrics.js";
import { workerPtyCircuit } from "./pty-circuit.js";
import { listWorkerNodes, liveSandboxOnWorker, workerApiKey } from "./registry.js";

export const WORKER_HEALTH_TIMEOUT_MS = 5_000;

export type WorkerHealthProbe = { healthy: boolean; reason: string };

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

/** 消费到进程退出：PTY 通路的失败正是建连后读流失效，只看列表看不出来。 */
async function drainPty(handle: AsyncIterable<unknown>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  for await (const _chunk of handle) { /* PTY 输出不参与健康判定 */ }
}

/**
 * 检查宿主能否重新接单：在它正在跑的沙箱上开一次真实 PTY 往返。
 *
 * 不读沙箱列表充数——列表正常不代表 execd 的终端通路正常（#1339 评审 r4）。
 * 宿主上没有活着的沙箱时无从验证，如实回不健康，让暂停继续生效。
 */
export async function probeWorkerHealth(
  workerId: string,
  timeoutMs = WORKER_HEALTH_TIMEOUT_MS,
  deps: {
    findSandbox?: (workerId: string) => Promise<string | null>;
    createClient?: typeof createSdkOpenSandboxClient;
    findWorker?: (workerId: string) => Promise<{ id: string; endpoint: string; protocol: "http" | "https" } | undefined>;
    apiKey?: (workerId: string) => string | undefined;
  } = {},
): Promise<WorkerHealthProbe> {
  const node = deps.findWorker
    ? await deps.findWorker(workerId)
    : (await listWorkerNodes()).find((item) => item.id === workerId);
  const apiKey = (deps.apiKey ?? workerApiKey)(workerId);
  if (!node || !apiKey) return { healthy: false, reason: "worker endpoint or api key unavailable" };
  const sandboxId = await (deps.findSandbox ?? liveSandboxOnWorker)(workerId);
  if (!sandboxId) {
    return { healthy: false, reason: "no live sandbox on this worker; the PTY path cannot be verified" };
  }
  const client = (deps.createClient ?? createSdkOpenSandboxClient)({
    domain: node.endpoint,
    apiKey,
    protocol: node.protocol,
    useServerProxy: true,
  });
  try {
    const session = await withTimeout(client.connect(sandboxId), timeoutMs, "WORKER_HEALTH_CONNECT");
    if (!session) return { healthy: false, reason: `sandbox ${sandboxId} is gone` };
    try {
      const handle = await withTimeout(session.runAsync("true", { pty: true }), timeoutMs, "WORKER_HEALTH_PTY");
      await withTimeout(drainPty(handle), timeoutMs, "WORKER_HEALTH_PTY");
      const termination = handle.getTerminationDiagnostic?.()?.termination;
      if (termination !== "process_exit") {
        return { healthy: false, reason: `pty terminated by ${termination ?? "unknown"}` };
      }
      return { healthy: true, reason: `pty round-trip ok on ${sandboxId}` };
    } finally {
      await session.close().catch(() => undefined);
    }
  } catch (error) {
    return { healthy: false, reason: `pty probe failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 处理当前所有待检查或已暂停的 worker；返回本轮实际检查的数量。 */
export async function runPendingWorkerHealthChecks(deps: {
  probe?: (workerId: string) => Promise<boolean>;
  circuit?: Pick<typeof workerPtyCircuit, "workersNeedingHealthCheck" | "applyHealthCheck">;
} = {}): Promise<number> {
  const probe = deps.probe ?? (async (workerId: string) => (await probeWorkerHealth(workerId)).healthy);
  const circuit = deps.circuit ?? workerPtyCircuit;
  const workers = circuit.workersNeedingHealthCheck();
  for (const workerId of workers) {
    const healthy = await probe(workerId);
    circuit.applyHealthCheck(workerId, healthy);
    inc("deepsonar_worker_pty_health_check_total", { result: healthy ? "healthy" : "unhealthy" });
  }
  return workers.length;
}
