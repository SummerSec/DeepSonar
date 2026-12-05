/**
 * #1339：单台 worker 的独立健康检查。
 *
 * 只读列一次沙箱来判定宿主是否还能接单；检查失败才允许暂停向该 worker 派新任务，
 * 检查本身不动任何已运行 Job，也不删除或重建沙箱。
 */
import { createSdkOpenSandboxClient } from "@deepsonar/runtime-sandbox";
import { inc } from "../../metrics.js";
import { workerPtyCircuit } from "./pty-circuit.js";
import { listWorkerNodes, workerApiKey } from "./registry.js";

export const WORKER_HEALTH_TIMEOUT_MS = 5_000;

/** true = 检查通过（宿主仍可接单）；任何无法完成查询的情况都算失败。 */
export async function probeWorkerHealth(workerId: string, timeoutMs = WORKER_HEALTH_TIMEOUT_MS): Promise<boolean> {
  const node = (await listWorkerNodes()).find((item) => item.id === workerId);
  const apiKey = workerApiKey(workerId);
  if (!node || !apiKey) return false;
  const client = createSdkOpenSandboxClient({
    domain: node.endpoint,
    apiKey,
    protocol: node.protocol,
    useServerProxy: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("WORKER_HEALTH_TIMEOUT")), timeoutMs);
    });
    await Promise.race([client.list(), timeout]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 处理当前所有待检查或已暂停的 worker；返回本轮实际检查的数量。 */
export async function runPendingWorkerHealthChecks(deps: {
  probe?: (workerId: string) => Promise<boolean>;
  circuit?: Pick<typeof workerPtyCircuit, "workersNeedingHealthCheck" | "applyHealthCheck">;
} = {}): Promise<number> {
  const probe = deps.probe ?? probeWorkerHealth;
  const circuit = deps.circuit ?? workerPtyCircuit;
  const workers = circuit.workersNeedingHealthCheck();
  for (const workerId of workers) {
    const healthy = await probe(workerId);
    circuit.applyHealthCheck(workerId, healthy);
    inc("deepsonar_worker_pty_health_check_total", { result: healthy ? "healthy" : "unhealthy" });
  }
  return workers.length;
}
