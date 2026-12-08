/**
 * #1339：单台 worker 的独立健康检查。
 *
 * 探针不借用任何业务沙箱、也不看沙箱列表：在该宿主上起一个一次性探测沙箱，跑一次
 * `pty=true` 的往返，然后销毁。宿主空闲（最后一个业务任务已结束）时也能独立验证并恢复接单；
 * 探测过程不碰已运行 Job、不改任何租约。
 *
 * 判定只看 PTY 进程是否正常退出；轮次/连续通过次数与停派状态都在库里（见 registry），
 * 迟到的旧结果不能改写新一轮的隔离状态。
 */
import { OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META, createSdkOpenSandboxClient } from "@deepsonar/runtime-sandbox";
import { config } from "../../config.js";
import { inc } from "../../metrics.js";
import { workerPtyCircuit, WORKER_PTY_CIRCUIT_RESUME_PASSES } from "./pty-circuit.js";
import {
  applyWorkerHealthCheck,
  claimWorkerHealthProbe,
  listDispatchPausedWorkerIds,
  listWorkerNodes,
  markWorkerProbeAttempted,
  markWorkerProbeUnknown,
  releaseWorkerHealthProbe,
  workerApiKey,
  type WorkerHealthOutcome,
  type WorkerHealthRound,
} from "./registry.js";

export const WORKER_HEALTH_TIMEOUT_MS = 5_000;
/** 探测沙箱的服务端有限租期：客户端拿不到句柄时宿主也会自己回收。 */
export const WORKER_HEALTH_PROBE_TTL_SECONDS = 120;
/** 创建结果未知（受理后响应丢失/超时）后多久不再对该宿主发起新探针。 */
export const WORKER_HEALTH_UNKNOWN_COOLDOWN_MS = 5 * 60_000;
/** 测试钩子：清空单飞与冷却状态，避免用例之间互相影响。 */
export function resetWorkerHealthProbeStateForTests(): void {
  probesInFlight.clear();
  probeCooldownUntil.clear();
}
/**
 * 探针租约：领取到才建探测沙箱；超时未回写则允许别的副本接手。
 *
 * 租约必须**严格大于**「客户端建沙箱超时 + 宿主侧沙箱硬期限」：结果未知时我们保留租约，
 * 靠的就是这个不等式——接手时最早那个探针沙箱已被宿主按 TTL 回收，不会与新的探针重叠。
 * 反过来，如果租约比这个下界短，过期就不证明首个探针已消失，不能据此接手。
 */
export const WORKER_HEALTH_PROBE_LEASE_MS = 2 * WORKER_HEALTH_PROBE_TTL_SECONDS * 1_000;
/** 同一宿主同时只允许一个探针，避免调度循环把探针堆起来。 */
const probesInFlight = new Set<string>();
/** 探针沙箱的宿主侧标记值：按它反查残留探针。 */
const PROBE_JOB_META = "pty-health-probe";
const probeCooldownUntil = new Map<string, number>();

export type WorkerHealthProbe = {
  healthy: boolean;
  /** false = 这一轮没有可用的验证手段，结果不得改写停派状态。 */
  verifiable: boolean;
  /**
   * true = 一次 create 都没发出（前置检查/配置失败）。此时调用方不需要写 attempted，
   * 也不应该把这次记为「已发起」。该轮失败按「有效失败」计：宿主停派状态保持原样。
   */
  notStarted?: boolean;
  /**
   * 创建结果未知（宿主可能已受理但客户端没拿到句柄）。此时不能清掉库里的探针租约，
   * 否则另一个调度器会立刻再建一个探针；让租约自然过期更安全。
   */
  outcomeUnknown?: boolean;
  reason: string;
};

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
 * 检查宿主能否重新接单：在该宿主上起一个一次性探测沙箱，跑一次真实 PTY 往返。
 *
 * - 不读沙箱列表、不借用业务沙箱：空宿主（最后一个任务已结束）同样能验证；
 * - 超时会中止创建并销毁探测沙箱，失败也一定回收，不留下多余沙箱；
 * - 没配置探测镜像时如实回「无法验证」，不改动任何停派状态。
 */
export async function probeWorkerHealth(
  workerId: string,
  timeoutMs = WORKER_HEALTH_TIMEOUT_MS,
  deps: {
    createClient?: typeof createSdkOpenSandboxClient;
    findWorker?: (workerId: string) => Promise<{ id: string; endpoint: string; protocol: "http" | "https" } | undefined>;
    apiKey?: (workerId: string) => string | undefined;
    probeImage?: string;
  } = {},
): Promise<WorkerHealthProbe> {
  const node = deps.findWorker
    ? await deps.findWorker(workerId)
    : (await listWorkerNodes()).find((item) => item.id === workerId);
  const apiKey = (deps.apiKey ?? workerApiKey)(workerId);
  if (!node || !apiKey) return { healthy: false, verifiable: false, reason: "worker endpoint or api key unavailable" };
  const image = (deps.probeImage ?? config.runtime.openSandbox.ptyProbeImage ?? "").trim();
  if (!image) {
    return { healthy: false, verifiable: false, reason: "DEEPSONAR_OPENSANDBOX_PTY_PROBE_IMAGE 为空，无法验证 PTY 通路" };
  }
  const client = (deps.createClient ?? createSdkOpenSandboxClient)({
    domain: node.endpoint,
    apiKey,
    protocol: node.protocol,
    useServerProxy: true,
  });
  // 宿主侧终态证据：建之前先看这台宿主上还有没有没结束的探针沙箱（上一轮超时后残留、
  // 或别的副本刚建的）。有就不建第二个：
  //   仍能确认「没发出去过」-> 只返回 not_reachable（结果可定，调用方按失败处理或还原轮次）；
  //   列表本身失败 -> 连接成疑问，如实标 verifiable=false，绝不能算「发起后结果未知」。
  try {
    const leftovers = await withTimeout(client.list({ jobId: PROBE_JOB_META }), timeoutMs, "WORKER_HEALTH_LIST");
    if (leftovers.length > 0) {
      return { healthy: false, verifiable: false, outcomeUnknown: true, reason: `宿主上仍有 ${leftovers.length} 个未结束的探针沙箱，本轮不新建` };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 前置 list 失败：一次 create 都没发出。它与「已发出但没拿到回执」是两种状态，必须区分：
    // 让调度循环按「未发起的有效失败」处理（不标 attempted），并继续去检查其它宿主。
    return { healthy: false, verifiable: false, notStarted: true, reason: `无法确认宿主上是否仍有探针沙箱（前置检查失败）：${message}` };
  }
  const controller = new AbortController();
  // 计时器自己记一笔：靠错误文案判断「是否超时」不可靠（AbortError 文案随运行时变化）。
  let createTimedOut = false;
  const timer = setTimeout(() => { createTimedOut = true; controller.abort(); }, timeoutMs);
  let session: Awaited<ReturnType<typeof client.create>> | undefined;
  let cleanupFailed = false;
  /** 建完后发现宿主上有多个探针沙箱：说明有更早的请求迟到了。 */
  let overlappingProbes = 0;
  /** 建完后的复查没拿到结果：不知道有没有重叠，按结果未知处理。 */
  let relistUnconfirmed = false;
  let outcome: WorkerHealthProbe;
  try {
    session = await withTimeout(client.create({
      image,
      env: {},
      metadata: {
        "deepsonar.probe": "pty-health",
        [OPENSANDBOX_JOB_META]: PROBE_JOB_META,
        [OPENSANDBOX_ATTEMPT_META]: PROBE_JOB_META,
      },
      resource: { cpu: "500m", memory: "256Mi" },
      timeoutSeconds: WORKER_HEALTH_PROBE_TTL_SECONDS,
      networkPolicy: { defaultAction: "deny", egress: [] },
      volumes: [],
      signal: controller.signal,
    }), timeoutMs, "WORKER_HEALTH_CREATE");
    // 建完之后再数一次：旧请求若在我们查空之后才落地，这里会看到两个探针沙箱。
    // 这次查询失败只说明「不知道」，不能落进外层 catch 当成确定失败去停派健康宿主。
    try {
      const live = await withTimeout(client.list({ jobId: PROBE_JOB_META }), timeoutMs, "WORKER_HEALTH_RELIST");
      overlappingProbes = live.length > 1 ? live.length : 0;
    } catch {
      relistUnconfirmed = true;
    }
    const handle = await withTimeout(session.runAsync("true", { pty: true }), timeoutMs, "WORKER_HEALTH_PTY");
    await withTimeout(drainPty(handle), timeoutMs, "WORKER_HEALTH_PTY");
    const termination = handle.getTerminationDiagnostic?.()?.termination;
    outcome = termination !== "process_exit"
      ? { healthy: false, verifiable: true, reason: `pty terminated by ${termination ?? "unknown"}` }
      : { healthy: true, verifiable: true, reason: `pty probe ok on ${workerId}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 没拿到句柄时默认按「结果未知」处理：只有能证明宿主压根没受理的错误才当确定失败。
    // 连接被重置、响应中途断开（ECONNRESET / socket hang up）都无法证明宿主没建出沙箱。
    const hostRejected = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/iu.test(message);
    const outcomeUnknown = !session && (createTimedOut || !hostRejected);
    if (outcomeUnknown) {
      probeCooldownUntil.set(workerId, Date.now() + WORKER_HEALTH_UNKNOWN_COOLDOWN_MS);
      console.warn(`[worker-pty-circuit] probe outcome unknown worker=${workerId}; cooling down ${WORKER_HEALTH_UNKNOWN_COOLDOWN_MS}ms`);
    }
    outcome = { healthy: false, verifiable: true, outcomeUnknown, reason: `pty probe failed: ${message}` };
  } finally {
    clearTimeout(timer);
    if (session) {
      // 无论成功、失败还是超时都销毁探测沙箱，避免探针自己制造残留。
      // 清理失败时不回写：保留探针租约，免得别的调度器在残留沙箱还在时又建一个。
      cleanupFailed = await session.kill().then(() => false, () => true);
      if (!cleanupFailed) cleanupFailed = await session.close().then(() => false, () => true);
      else await session.close().catch(() => undefined);
    }
  }
  // 探针沙箱没清掉时不能回写：保留租约，等它到期再让别人接手，别在残留沙箱旁边再建一个。
  if (cleanupFailed) {
    return { ...outcome, outcomeUnknown: true, reason: `${outcome.reason} (probe sandbox cleanup failed)` };
  }
  if (relistUnconfirmed) {
    return { healthy: false, verifiable: false, outcomeUnknown: true, reason: "建完探针后无法确认宿主上的探针数量，不据此判定" };
  }
  if (overlappingProbes > 1) {
    return { healthy: false, verifiable: false, outcomeUnknown: true, reason: `宿主上出现 ${overlappingProbes} 个探针沙箱：有更早的请求迟到了，本轮不据此判定` };
  }
  return outcome;
}

/**
 * 处理当前所有待检查或已暂停的 worker；返回本轮真正验证过的数量。
 *
 * 待检查名单 = 进程内的 pending_check ∪ 库里已暂停的宿主：调度器重启不会忘记停派，
 * 重启后仍会复检这些宿主。
 * 停派与恢复都以库里的记录为准（registry.applyWorkerHealthCheck）：
 * - 不健康：只有晚于当前停派时间的检查才能写入/续期，迟到旧失败不改写新隔离；
 * - 健康：只有同样新鲜的检查才计数，连续通过 resumePasses 次才解除；
 * - 无法验证（如未配置探测镜像）：如实跳过，不改动停派状态。
 */
export async function runPendingWorkerHealthChecks(deps: {
  probe?: (workerId: string) => Promise<WorkerHealthProbe>;
  circuit?: Pick<typeof workerPtyCircuit, "workersNeedingHealthCheck" | "forget">;
  listPaused?: () => Promise<string[]>;
  apply?: (workerId: string, healthy: boolean, round: WorkerHealthRound, resumePasses: number) => Promise<WorkerHealthOutcome>;
  claimProbe?: (workerId: string, leaseMs: number) => Promise<WorkerHealthRound | null>;
  /** 释放本轮探针租约（不改停派状态）。 */
  releaseProbe?: (workerId: string, round: WorkerHealthRound) => Promise<boolean>;
  /** 把「创建结果未知」记成宿主级持久状态，宿主给出结束证据前不再自动建探针。 */
  markUnknown?: (workerId: string, round: WorkerHealthRound) => Promise<boolean>;
  /** 外部创建前先落「已发起」：发出去就崩的副本不能让别的副本按租约过期接手。 */
  markAttempted?: (workerId: string, round: WorkerHealthRound) => Promise<boolean>;
  /** 测试钩子：清空单飞与冷却状态。 */
  resetProbeState?: () => void;
  resumePasses?: number;
} = {}): Promise<number> {
  const probe = deps.probe ?? probeWorkerHealth;
  const circuit = deps.circuit ?? workerPtyCircuit;
  const listPaused = deps.listPaused ?? listDispatchPausedWorkerIds;
  const apply = deps.apply ?? applyWorkerHealthCheck;
  const claimProbe = deps.claimProbe ?? claimWorkerHealthProbe;
  const releaseProbe = deps.releaseProbe ?? releaseWorkerHealthProbe;
  const markUnknown = deps.markUnknown ?? markWorkerProbeUnknown;
  const markAttempted = deps.markAttempted ?? markWorkerProbeAttempted;
  const resumePasses = deps.resumePasses ?? WORKER_PTY_CIRCUIT_RESUME_PASSES;
  const workers = [...new Set([...circuit.workersNeedingHealthCheck(), ...await listPaused()])];
  let verified = 0;
  for (const workerId of workers) {
    // 单飞 + 结果未知后的冷却：同一宿主不会同时有两个探针，也不会在被受理后反复重发。
    // 占坑必须发生在任何 await 之前，否则两个并发的调度循环都会进到这里。
    if (probesInFlight.has(workerId)) continue;
    const cooldownUntil = probeCooldownUntil.get(workerId) ?? 0;
    if (cooldownUntil > Date.now()) continue;
    probesInFlight.add(workerId);
    let result: WorkerHealthProbe;
    let round: WorkerHealthRound | null;
    try {
      round = await claimProbe(workerId, WORKER_HEALTH_PROBE_LEASE_MS);
      if (!round) continue;
      result = await probe(workerId);
      // 外部创建前必须先把「已发起」写进库：否则本进程崩在 create 与写回之间，
      // 别的副本会在租约过期后当成「没发过」再建一只。真正要发 create 的轮次才标。
      if (!result.notStarted && !(await markAttempted(workerId, round))) {
        continue;
      }
      verified += 1;
    } finally {
      probesInFlight.delete(workerId);
    }
    // 顺序要紧：
    // 1) notStarted（一次 create 都没发出去）→ 还租约，不给这台宿主写「已发起」，
    //    也不让它占着「检查过一轮」的预算——它根本没验证，下一轮还要再试。
    // 2) outcomeUnknown（已发起、结果没拿到）→ 保留租约，并记成宿主级持久状态，
    //    防止其它副本在租约过期后把它当「没发过」而重复建探针。
    // 3) verifiable=false 但没有上述两类（如未配置探针镜像）→ 同样还租约，下一轮再试。
    if (result.notStarted) {
      verified -= 1;
      console.warn(`[worker-pty-circuit] health check not started worker=${workerId}: ${result.reason}`);
      await releaseProbe(workerId, round);
      continue;
    }
    if (result.outcomeUnknown) {
      // 没发起检查（宿主持有残留探针）就不算这一轮验证过；发起但结果未知仍算发过。
      if (!result.verifiable) verified -= 1;
      // 结果未知时既不能判健康也不能判坏：记成宿主级未知，之后不再自动建探针，
      // 直到人工确认宿主侧已没有那次遗留的探针（clearWorkerProbeUnknown）。
      const marked = await markUnknown(workerId, round);
      console.warn(`[worker-pty-circuit] probe outcome unknown worker=${workerId}; marked=${marked}（等待人工确认后再恢复自动检查）`);
      continue;
    }
    if (!result.verifiable) {
      verified -= 1;
      console.warn(`[worker-pty-circuit] health check unverifiable worker=${workerId}: ${result.reason}`);
      // 检查没发起也要还租约，否则这台宿主在本轮窗口内领不到下一次复查。
      await releaseProbe(workerId, round);
      continue;
    }
    const outcome = await apply(workerId, result.healthy, round, resumePasses);
    // 健康宿主检查完就停：这一轮验证通过后不再重复探它（已停派的仍会由 listPaused 带回来复检）。
    if (result.healthy) circuit.forget(workerId);
    else if (outcome === "resumed") circuit.forget(workerId);
    inc("deepsonar_worker_pty_health_check_total", { result: result.healthy ? "healthy" : "unhealthy" });
  }
  return verified;
}
