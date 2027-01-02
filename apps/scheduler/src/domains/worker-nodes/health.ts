/**
 * #1339：单台 worker 的独立健康检查。
 *
 * 探针不借用任何业务沙箱：先按探针标记（`jobId=pty-health-probe`）做前置只读列表核对，
 * 确认无残留后才落库「已发起」并在该宿主上起一个一次性探测沙箱，跑一次 `pty=true` 往返，
 * 然后销毁。宿主空闲（最后一个业务任务已结束）时也能由定时复检循环独立验证并恢复接单；
 * 探测过程不碰已运行 Job、不改任何业务租约。
 *
 * 判定只看 PTY 进程是否正常退出（或前置只读检查命中明确不可达错误）；轮次/连续通过次数、
 * 停派状态与未知状态都在库里（见 registry），迟到的旧结果不能改写新一轮的隔离状态。
 */
import { OPENSANDBOX_ATTEMPT_META, OPENSANDBOX_JOB_META, createSdkOpenSandboxClient, openSandboxSecurityViolation, validSandboxId } from "@deepsonar/runtime-sandbox";
import { workerSecurityBackend } from "./placement.js";
import type { WorkerNodeRecord } from "./model.js";
import { config } from "../../config.js";
import { isJsonRecord } from "../../json-record.js";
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
/** 创建结果未知（受理后响应丢失/超时）后本地进程内冷却时长。 */
export const WORKER_HEALTH_UNKNOWN_COOLDOWN_MS = 5 * 60_000;
/** 同一宿主两次自动复检之间的最小间隔，兼作空闲停派宿主定时复检周期。 */
export const WORKER_HEALTH_REPROBE_INTERVAL_MS = 30_000;
/**
 * 探针租约：领取到才允许推进探测流程；仅当尚未进入创建阶段（`dispatch_probe_attempted_at IS NULL`）
 * 且租约过期时允许别的副本接手。
 *
 * 租约同时保持严格大于「客户端建沙箱超时 + 宿主侧沙箱硬期限」，作为宿主侧回收的下界兜底；
 * 一旦进入创建阶段或结果未知，则由持久列 `dispatch_probe_attempted_at` / `dispatch_probe_unknown_at`
 * 阻断自动接手，直到人工核对并显式清除（`clearWorkerProbeUnknown`）。
 */
export const WORKER_HEALTH_PROBE_LEASE_MS = 2 * WORKER_HEALTH_PROBE_TTL_SECONDS * 1_000;
/** 同一宿主同时只允许一个探针，避免调度循环把探针堆起来。 */
const probesInFlight = new Set<string>();
/** 探针沙箱的宿主侧标记值：按它反查残留探针。 */
const PROBE_JOB_META = "pty-health-probe";
const probeCooldownUntil = new Map<string, number>();
const nextReprobeAt = new Map<string, number>();
const HOST_REJECTION_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

/** 只认完整的 Node 建连或解析错误，不从 HTTP 正文、断连提示等任意文案中提取错误码。 */
function isHostRejectionLeaf(code: unknown, message: unknown): boolean {
  if (message === undefined || message === "") return typeof code === "string" && HOST_REJECTION_CODES.has(code);
  if (typeof message !== "string") return false;
  const messageCode = /^(?:connect )?([A-Z_]+)(?: [\da-fA-F:.]+:\d+(?: - Local \([\da-fA-F:.]+\))?)?$/u.exec(message)?.[1]
    ?? /^getaddrinfo (ENOTFOUND|EAI_AGAIN) [\w.-]+$/u.exec(message)?.[1];
  return messageCode !== undefined && HOST_REJECTION_CODES.has(messageCode) && (code === undefined || code === messageCode);
}

/** 必须能核实每个分支都在建连前失败。超出遍历边界时不能只采信已读到的部分。 */
function isDefiniteHostRejection(error: unknown, path = new Set<object>()): boolean {
  if (!isJsonRecord(error) || path.size > 4 || path.has(error)) return false;
  const { name, message, code, status, statusCode, errors, cause } = error;
  if (typeof status === "number" || typeof statusCode === "number") return false;
  if (name !== undefined && name !== "Error" && name !== "TypeError" && name !== "AggregateError") return false;
  if (name === "AggregateError" && !Array.isArray(errors)) return false;
  if (errors === undefined && cause === undefined) return isHostRejectionLeaf(code, message);

  // 原生 fetch 和 AggregateError 包装可以不带错误码，不能掩盖外层的冲突信号。
  if (code !== undefined && (typeof code !== "string" || !HOST_REJECTION_CODES.has(code))) return false;
  if (message !== undefined && message !== "" && message !== "fetch failed") return false;
  const next = new Set(path).add(error);
  if (errors !== undefined) {
    if (!Array.isArray(errors) || errors.length === 0 || errors.length > 4) return false;
    for (const child of errors) {
      if (!isDefiniteHostRejection(child, next)) return false;
    }
  }
  return cause === undefined || isDefiniteHostRejection(cause, next);
}

/** 测试钩子：清空单飞、冷却与最小复检间隔状态，避免用例之间互相影响。 */
export function resetWorkerHealthProbeStateForTests(): void {
  probesInFlight.clear();
  probeCooldownUntil.clear();
  nextReprobeAt.clear();
}

export type WorkerHealthProbe = {
  healthy: boolean;
  /** false = 这一轮没有可用的验证手段，结果不得改写停派状态。 */
  verifiable: boolean;
  /**
   * 宿主侧探针状态未知（例如前置发现残留探针、创建后响应丢失/超时、建后复查失败或清理失败）。
   * 此时必须由外层落库 `dispatch_probe_unknown_at`，阻断自动重试直到人工核对并显式清除。
   */
  outcomeUnknown?: boolean;
  reason: string;
};

export type WorkerHealthProbeOptions = {
  /** 在前置只读检查确认无残留后、即将调用 `client.create()` 前调用。返回 false 表示轮次已失效。 */
  beforeCreate?: () => Promise<boolean>;
};

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT`)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** 消费到进程退出：PTY 通路的失败正是建连后读流失效，只看列表看不出来。 */
async function drainPty(handle: AsyncIterable<unknown>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  for await (const _chunk of handle) { /* PTY 输出不参与健康判定 */ }
}

/**
 * 检查宿主能否重新接单：先按探针标记做前置只读检查，确认无残留后再起一次性探测沙箱，
 * 跑一次真实 PTY 往返并回收。
 *
 * - 不借用业务沙箱：空宿主（最后一个任务已结束）同样能独立验证；
 * - 前置只读 `list()` 失败尚未调用 `create()`：命中明确不可达错误直接判不健康，其它瞬态错误回不可验证，不误锁 `unknown`；
 * - 真正 `create()` 前通过 `beforeCreate` 落库「已发起」，创建超时先中止再拒绝，失败或复查异常都销毁探测沙箱；
 * - 没配置探测镜像时如实回「无法验证」，不改动任何停派状态。
 */
export async function probeWorkerHealth(
  workerId: string,
  timeoutMs = WORKER_HEALTH_TIMEOUT_MS,
  deps: {
    createClient?: typeof createSdkOpenSandboxClient;
    findWorker?: (workerId: string) => Promise<Pick<WorkerNodeRecord, "id" | "endpoint" | "protocol" | "kind"> | undefined>;
    apiKey?: (workerId: string) => string | undefined;
    probeImage?: string;
    beforeCreate?: () => Promise<boolean>;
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
  const securityBackend = workerSecurityBackend(node);
  if (!securityBackend) return { healthy: false, verifiable: false, reason: "无法读取远端宿主安全配置" };
  const client = (deps.createClient ?? createSdkOpenSandboxClient)({
    securityBackend,
    domain: node.endpoint,
    apiKey,
    protocol: node.protocol,
    useServerProxy: true,
  });
  // 宿主侧终态证据：建之前先看这台宿主上还有没有没结束的探针沙箱（上一轮超时后残留、
  // 或别的副本刚建的）。确认有残留才锁 unknown；此时尚未发起 create()，list() 失败不误锁 unknown：
  // 明确主机不可达走确定不健康（可停派），其余瞬态失败回不可验证（释放租约等待下轮重试）。
  try {
    const leftovers = await withTimeout(client.list({ jobId: PROBE_JOB_META }), timeoutMs, "WORKER_HEALTH_LIST");
    if (leftovers.length > 0) {
      return {
        healthy: false,
        verifiable: false,
        outcomeUnknown: true,
        reason: `宿主上仍有 ${leftovers.length} 个未结束的探针沙箱，本轮不新建`,
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isDefiniteHostRejection(error)) {
      return {
        healthy: false,
        verifiable: true,
        outcomeUnknown: false,
        reason: `前置探针列表检查确认宿主不可达：${message}`,
      };
    }
    return {
      healthy: false,
      verifiable: false,
      outcomeUnknown: false,
      reason: `无法确认宿主上是否仍有探针沙箱：${message}`,
    };
  }
  if (deps.beforeCreate && !(await deps.beforeCreate())) {
    return { healthy: false, verifiable: false, reason: "probe round lost before create" };
  }
  const controller = new AbortController();
  // 计时器自己记一笔：靠错误文案判断「是否超时」不可靠（AbortError 文案随运行时变化）。
  let createTimedOut = false;
  let createTimer: ReturnType<typeof setTimeout> | undefined;
  let session: Awaited<ReturnType<typeof client.create>> | undefined;
  let cleanupFailed = false;
  /** 建完后发现宿主上有多个探针沙箱：说明有更早的请求迟到了。 */
  let overlappingProbes = 0;
  /** 建完后的复查没拿到结果：不知道有没有重叠，按结果未知处理。 */
  let relistUnconfirmed = false;
  let outcome: WorkerHealthProbe;
  try {
    const createPromise = client.create({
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
    });
    // 单一定时器确保先 abort() 再 reject，create 完成后立即清理，避免后续阶段被误中止。
    try {
      session = await Promise.race([
        createPromise,
        new Promise<never>((_, reject) => {
          createTimer = setTimeout(() => {
            createTimedOut = true;
            controller.abort();
            reject(new Error("WORKER_HEALTH_CREATE_TIMEOUT"));
          }, timeoutMs);
          createTimer.unref?.();
        }),
      ]);
    } finally {
      if (createTimer !== undefined) {
        clearTimeout(createTimer);
        createTimer = undefined;
      }
    }
    // 建完之后再数一次：旧请求若在我们查空之后才落地，这里会看到两个探针沙箱。
    // 这次查询失败只说明「不知道」，不能落进外层 catch 当成确定失败去停派健康宿主。
    try {
      const live = await withTimeout(client.list({ jobId: PROBE_JOB_META }), timeoutMs, "WORKER_HEALTH_RELIST");
      overlappingProbes = live.length > 1 ? live.length : 0;
    } catch {
      relistUnconfirmed = true;
    }
    if (relistUnconfirmed) {
      outcome = {
        healthy: false,
        verifiable: false,
        outcomeUnknown: true,
        reason: "建完探针后无法确认宿主上的探针数量，不据此判定",
      };
    } else if (overlappingProbes > 1) {
      outcome = {
        healthy: false,
        verifiable: false,
        outcomeUnknown: true,
        reason: `宿主上出现 ${overlappingProbes} 个探针沙箱：有更早的请求迟到了，本轮不据此判定`,
      };
    } else {
      const reason = await withTimeout(
        openSandboxSecurityViolation(session, securityBackend, AbortSignal.timeout(timeoutMs)), timeoutMs, "WORKER_HEALTH_INSPECT",
      ).catch(() => "inspect");
      if (reason) {
        outcome = {
          healthy: false, verifiable: reason !== "inspect" && reason !== "identity",
          reason: `OPENSANDBOX_SECURITY_REJECTED: ${securityBackend} ${reason}`,
        };
      } else {
        const handle = await withTimeout(session.runAsync("true", { pty: true }), timeoutMs, "WORKER_HEALTH_PTY");
        await withTimeout(drainPty(handle), timeoutMs, "WORKER_HEALTH_PTY");
        const termination = handle.getTerminationDiagnostic?.()?.termination;
        outcome = termination !== "process_exit"
          ? { healthy: false, verifiable: true, reason: `pty terminated by ${termination ?? "unknown"}` }
          : { healthy: true, verifiable: true, reason: `pty probe ok on ${workerId}` };
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcomeUnknown = !session && (createTimedOut || !isDefiniteHostRejection(error));
    if (outcomeUnknown) {
      probeCooldownUntil.set(workerId, Date.now() + WORKER_HEALTH_UNKNOWN_COOLDOWN_MS);
      console.warn(`[worker-pty-circuit] probe outcome unknown worker=${workerId}; cooling down ${WORKER_HEALTH_UNKNOWN_COOLDOWN_MS}ms`);
    }
    outcome = { healthy: false, verifiable: true, outcomeUnknown, reason: `pty probe failed: ${message}` };
  } finally {
    if (createTimer !== undefined) clearTimeout(createTimer);
    if (session) {
      // 无论成功、失败还是超时都销毁探测沙箱，避免探针自己制造残留。
      // 清理失败或超时时不回写健康/停派：记为结果未知，阻断自动重试直到人工核对。
      cleanupFailed = !validSandboxId(session.id)
        || await withTimeout(session.kill(), timeoutMs, "WORKER_HEALTH_KILL").then(() => false, () => true);
      await withTimeout(session.close(), timeoutMs, "WORKER_HEALTH_CLOSE").catch(() => { cleanupFailed = true; });
    }
  }
  // 探针沙箱没清掉时不能回写正常结论：由外层落库未知状态，避免在残留沙箱旁边再建一个。
  if (cleanupFailed) {
    return { ...outcome, outcomeUnknown: true, reason: `${outcome.reason} (probe sandbox cleanup failed)` };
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
 * - 无法验证（如未配置探测镜像或前置只读瞬态失败）：如实释放租约并跳过，不改动停派状态。
 */
export async function runPendingWorkerHealthChecks(deps: {
  probe?: (workerId: string, options?: WorkerHealthProbeOptions) => Promise<WorkerHealthProbe>;
  circuit?: Pick<typeof workerPtyCircuit, "workersNeedingHealthCheck" | "forget">;
  listPaused?: () => Promise<string[]>;
  apply?: (workerId: string, healthy: boolean, round: WorkerHealthRound, resumePasses: number, reprobeMs?: number) => Promise<WorkerHealthOutcome>;
  claimProbe?: (workerId: string, leaseMs: number) => Promise<WorkerHealthRound | null>;
  /** 释放本轮探针租约（不改停派状态）。 */
  releaseProbe?: (workerId: string, round: WorkerHealthRound, reprobeMs?: number) => Promise<boolean>;
  /** 把「创建结果未知」记成宿主级持久状态，宿主给出结束证据前不再自动建探针。 */
  markUnknown?: (workerId: string, round: WorkerHealthRound, reprobeMs?: number) => Promise<boolean>;
  /** 外部创建前先落「已发起」：发出去就崩的副本不能让别的副本按租约过期接手。 */
  markAttempted?: (workerId: string, round: WorkerHealthRound) => Promise<boolean>;
  resumePasses?: number;
  /** 同一宿主两次自动复检的最小间隔（毫秒）；0 表示不限流（测试用）。 */
  minReprobeIntervalMs?: number;
  now?: () => number;
} = {}): Promise<number> {
  const probe = deps.probe
    ?? ((workerId: string, options?: WorkerHealthProbeOptions) =>
      probeWorkerHealth(workerId, WORKER_HEALTH_TIMEOUT_MS, { beforeCreate: options?.beforeCreate }));
  const circuit = deps.circuit ?? workerPtyCircuit;
  const listPaused = deps.listPaused ?? listDispatchPausedWorkerIds;
  const apply = deps.apply ?? applyWorkerHealthCheck;
  const claimProbe = deps.claimProbe ?? claimWorkerHealthProbe;
  const releaseProbe = deps.releaseProbe ?? releaseWorkerHealthProbe;
  const markUnknown = deps.markUnknown ?? markWorkerProbeUnknown;
  const markAttempted = deps.markAttempted ?? markWorkerProbeAttempted;
  const resumePasses = deps.resumePasses ?? WORKER_PTY_CIRCUIT_RESUME_PASSES;
  const minReprobeIntervalMs = deps.minReprobeIntervalMs ?? WORKER_HEALTH_REPROBE_INTERVAL_MS;
  const now = deps.now ?? Date.now;
  const workers = [...new Set([...circuit.workersNeedingHealthCheck(), ...await listPaused()])];
  let verified = 0;
  for (const workerId of workers) {
    // 单飞 + 结果未知冷却 + 最小复检间隔：同一宿主不会并发探针，也不会高频刷探针。
    // 占坑必须发生在任何 await 之前，否则两个并发的调度循环都会进到这里。
    const nowMs = now();
    if (probesInFlight.has(workerId)) continue;
    if ((probeCooldownUntil.get(workerId) ?? 0) > nowMs) continue;
    if (minReprobeIntervalMs > 0 && (nextReprobeAt.get(workerId) ?? 0) > nowMs) continue;
    probesInFlight.add(workerId);
    let round: WorkerHealthRound | null = null;
    let attempted = false;
    let countedVerified = false;
    try {
      round = await claimProbe(workerId, WORKER_HEALTH_PROBE_LEASE_MS);
      if (!round) continue;
      const claimedRound = round;
      const beforeCreate = async (): Promise<boolean> => {
        // 外部创建前必须先把「已发起」写进库：否则本进程崩在 create 与写回之间，
        // 别的副本会在租约过期后当成「没发过」再建一只。
        const ok = await markAttempted(workerId, claimedRound);
        if (ok) attempted = true;
        return ok;
      };
      const result = await probe(workerId, { beforeCreate });
      // 顺序要紧：outcomeUnknown 先判。宿主可能还有未结束的探针时，这一轮**没发起**检查
      // （verifiable=false），但必须落库未知状态——先走不可验证分支会把租约还掉，别的副本立刻重试。
      if (result.outcomeUnknown) {
        // 没发起检查（宿主持有残留探针）就不算这一轮验证过；发起但结果未知仍算发过。
        if (result.verifiable) {
          verified += 1;
          countedVerified = true;
        }
        // 结果未知时既不能判健康也不能判坏：记成宿主级未知，之后不再自动建探针，
        // 直到人工确认宿主侧已没有那次遗留的探针（clearWorkerProbeUnknown）。
        const marked = await markUnknown(workerId, claimedRound, minReprobeIntervalMs);
        console.warn(`[worker-pty-circuit] probe outcome unknown worker=${workerId}; marked=${marked}（等待人工确认后再恢复自动检查）`);
        continue;
      }
      if (!result.verifiable) {
        console.warn(`[worker-pty-circuit] health check unverifiable worker=${workerId}: ${result.reason}`);
        // 检查没发起也要还租约，否则这台宿主在本轮窗口内领不到下一次复查。
        await releaseProbe(workerId, claimedRound, minReprobeIntervalMs);
        continue;
      }
      verified += 1;
      countedVerified = true;
      const outcome = await apply(workerId, result.healthy, claimedRound, resumePasses, minReprobeIntervalMs);
      // 明确落地结果（验证健康、已恢复或已落库停派）后清理内存待检标记，
      // 已停派宿主后续由库里的 listPaused 驱动复检；counted/stale 保持原状。
      if (outcome === "verified" || outcome === "resumed" || outcome === "paused") {
        circuit.forget(workerId);
      }
      inc("deepsonar_worker_pty_health_check_total", { result: result.healthy ? "healthy" : "unhealthy" });
    } catch (error) {
      if (countedVerified) verified -= 1;
      console.error(`[worker-pty-circuit] health check failed for worker=${workerId}:`, error);
      // 仅在尚未进入创建阶段时尽力释放本轮租约；已落 attempted 时保留现场，防多副本误接手。
      if (round && !attempted) {
        await releaseProbe(workerId, round, minReprobeIntervalMs).catch((releaseError) => {
          console.error(`[worker-pty-circuit] failed to release probe lease worker=${workerId}:`, releaseError);
        });
      }
    } finally {
      if (round && minReprobeIntervalMs > 0) {
        // 跨副本的最小间隔由写回语句自己落库（租约释放与窗口同一条 UPDATE），
        // 这里只记进程内的时间戳，省掉一次查询。
        nextReprobeAt.set(workerId, now() + minReprobeIntervalMs);
      }
      probesInFlight.delete(workerId);
    }
  }
  return verified;
}

/**
 * #1339：空闲停派宿主的定时复检循环。
 *
 * 事件驱动的 `dispatchOnce()` 在没有新任务事件时不会触发；这里按复检周期扫一次待检与已停派宿主，
 * 并在调度器停止时通过返回的清理函数立即停掉定时器。
 */
export function startWorkerHealthCheckLoop(options: {
  intervalMs?: number;
  run?: () => Promise<number>;
} = {}): () => void {
  const intervalMs = Math.max(10, Math.trunc(options.intervalMs ?? WORKER_HEALTH_REPROBE_INTERVAL_MS));
  const run = options.run ?? (() => runPendingWorkerHealthChecks());
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      void run()
        .catch((error) => console.error("[worker-pty-circuit] periodic health check failed:", error))
        .finally(() => { schedule(); });
    }, intervalMs);
    timer.unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}
