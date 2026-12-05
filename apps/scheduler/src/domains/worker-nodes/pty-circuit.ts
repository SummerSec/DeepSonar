/**
 * Per-worker PTY stream transport failure ATTRIBUTION 与宿主隔离（#1339）。
 *
 * 归因口径：
 * - 状态严格按 `worker_sandbox_leases` 里由平台分配的 worker 节点 ID 归集，
 *   绝不从代理/API URL 或错误文本反推宿主身份；
 * - 未知宿主（`workerId === null`，例如 K8s 或无租约）单独计数，永不归到任何 worker，
 *   也永不触发任何停派；
 * - 只有宿主观测到的建连后 PTY 流失效（`source="opensandbox_pty"`、`phase="stream"`、
 *   `termination="transport_error"|"transport_closed"`、`close_requested !== true`）进入失败窗口；
 *   建连错误、正常 `process_exit`、`host_kill`、宿主主动关闭都不计入。
 *
 * 隔离口径（首版）：
 * - 只有**同一宿主**在窗口内出现**多个不同任务**的断连，才进入「待独立健康检查」；
 *   单个任务反复失败、归属不明都不触发；
 * - 健康检查失败才**暂停向该宿主派新任务**；已运行的 Job、已建立的会话一律不动；
 * - 检查连续通过设定次数后自动恢复接单。
 */
import type { RuntimeProcessObservation } from "@deepsonar/runtime-sandbox";
import { inc } from "../../metrics.js";

/** 触发独立健康检查所需的「不同任务」数（同一 Job 反复断连不计数）。 */
export const WORKER_PTY_CIRCUIT_DISTINCT_JOBS_TO_CHECK = 2;
export const WORKER_PTY_CIRCUIT_WINDOW_MS = 60_000;
/** 恢复前需要的连续通过次数。 */
export const WORKER_PTY_CIRCUIT_RESUME_PASSES = 2;

const WORKER_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/u;

export type WorkerPtyCircuitState = "closed" | "pending_check" | "paused";

export type WorkerPtyCircuitConfig = {
  distinctJobsToCheck?: number;
  windowMs?: number;
  resumePasses?: number;
};

export type WorkerPtyCircuitView = {
  state: WorkerPtyCircuitState;
  /** 窗口内的失败观测数（同一 Job 多次也各计一次）。 */
  recent_failures: number;
  /** 窗口内出现过的不同任务数，只有它达到阈值才触发健康检查。 */
  recent_distinct_jobs: number;
  paused_at: string | null;
  consecutive_passes: number;
};

type WorkerFailure = { at: number; jobId: string | null };

type WorkerCircuitEntry = {
  state: WorkerPtyCircuitState;
  failures: WorkerFailure[];
  pausedAtMs: number | null;
  consecutivePasses: number;
};

export function normalizeObservedWorkerId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return WORKER_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Only post-connect PTY stream transport terminations that were NOT requested by the host
 * qualify as worker-plane PTY transport failures. Never inspect error message strings.
 */
export function isWorkerPtyStreamTransportFailure(
  observation: Pick<RuntimeProcessObservation, "diagnostic">,
): boolean {
  const d = observation.diagnostic;
  return d.source === "opensandbox_pty"
    && d.phase === "stream"
    && (d.termination === "transport_error" || d.termination === "transport_closed")
    && d.close_requested !== true;
}

export class WorkerPtyCircuitRegistry {
  private readonly entries = new Map<string, WorkerCircuitEntry>();
  private unknownFailureTimes: number[] = [];
  private readonly distinctJobsToCheck: number;
  private readonly windowMs: number;
  private readonly resumePasses: number;

  constructor(config: WorkerPtyCircuitConfig = {}) {
    this.distinctJobsToCheck = Math.max(2, Math.trunc(config.distinctJobsToCheck ?? WORKER_PTY_CIRCUIT_DISTINCT_JOBS_TO_CHECK));
    this.windowMs = Math.max(1_000, Math.trunc(config.windowMs ?? WORKER_PTY_CIRCUIT_WINDOW_MS));
    this.resumePasses = Math.max(1, Math.trunc(config.resumePasses ?? WORKER_PTY_CIRCUIT_RESUME_PASSES));
  }

  private prune(failures: WorkerFailure[], now: number): WorkerFailure[] {
    return failures.filter((failure) => now - failure.at <= this.windowMs);
  }

  private getOrCreate(workerId: string): WorkerCircuitEntry {
    let entry = this.entries.get(workerId);
    if (!entry) {
      entry = { state: "closed", failures: [], pausedAtMs: null, consecutivePasses: 0 };
      this.entries.set(workerId, entry);
    }
    return entry;
  }

  private distinctJobs(entry: WorkerCircuitEntry): number {
    return new Set(entry.failures.map((failure) => failure.jobId).filter((id): id is string => id !== null)).size;
  }

  /**
   * Record a host-observed PTY termination. Returns the updated view for a known worker,
   * or `null` when ignored or attributed to an unknown host (which never pauses anything).
   */
  recordObservation(
    workerIdRaw: string | null | undefined,
    observation: Pick<RuntimeProcessObservation, "diagnostic">,
    now = Date.now(),
    jobId?: string | null,
  ): WorkerPtyCircuitView | null {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    const d = observation.diagnostic;
    if (d.source !== "opensandbox_pty") return null;

    if (d.phase === "stream" && d.termination === "process_exit") {
      if (!workerId) return null;
      const entry = this.getOrCreate(workerId);
      entry.consecutivePasses += 1;
      if (entry.state !== "closed" && entry.consecutivePasses >= this.resumePasses) {
        entry.state = "closed";
        entry.failures = [];
        entry.pausedAtMs = null;
      }
      return this.statusFor(workerId, now);
    }

    if (!isWorkerPtyStreamTransportFailure(observation)) return null;

    if (!workerId) {
      this.unknownFailureTimes.push(now);
      this.unknownFailureTimes = this.unknownFailureTimes.filter((at) => now - at <= this.windowMs);
      inc("deepsonar_worker_pty_transport_failures_total", { scope: "unknown", termination: d.termination });
      return null;
    }

    inc("deepsonar_worker_pty_transport_failures_total", { scope: "worker", termination: d.termination });
    const entry = this.getOrCreate(workerId);
    entry.failures = this.prune([...entry.failures, { at: now, jobId: jobId ?? null }], now);
    entry.consecutivePasses = 0;
    if (entry.state === "closed" && this.distinctJobs(entry) >= this.distinctJobsToCheck) {
      entry.state = "pending_check";
      inc("deepsonar_worker_pty_health_check_requested_total");
      console.warn(`[worker-pty-circuit] health check requested worker=${workerId} distinct_jobs=${this.distinctJobs(entry)}`);
    }
    return this.statusFor(workerId, now);
  }

  /** 待独立健康检查（或已暂停后仍在复检）的 worker。 */
  workersNeedingHealthCheck(): string[] {
    return [...this.entries.entries()]
      .filter(([, entry]) => entry.state !== "closed")
      .map(([workerId]) => workerId);
  }

  /** 已暂停派发新任务的 worker（调用方用于排除候选）。 */
  pausedWorkerIds(): string[] {
    return [...this.entries.entries()].filter(([, entry]) => entry.state === "paused").map(([workerId]) => workerId);
  }

  /**
   * Apply one independent health check result.
   * 失败立即暂停；通过则累计，达到设定次数后自动恢复；待检查状态下通过即取消请求。
   */
  applyHealthCheck(workerIdRaw: string, healthy: boolean, now = Date.now()): WorkerPtyCircuitView | null {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    if (!workerId) return null;
    const entry = this.getOrCreate(workerId);
    if (!healthy) {
      entry.state = "paused";
      entry.pausedAtMs = now;
      entry.consecutivePasses = 0;
      inc("deepsonar_worker_pty_paused_total");
      console.warn(`[worker-pty-circuit] paused worker=${workerId} distinct_jobs=${this.distinctJobs(entry)}`);
      return this.statusFor(workerId, now);
    }
    entry.consecutivePasses += 1;
    if (entry.state === "pending_check" || (entry.state === "paused" && entry.consecutivePasses >= this.resumePasses)) {
      entry.state = "closed";
      entry.failures = [];
      entry.pausedAtMs = null;
      entry.consecutivePasses = 0;
    }
    return this.statusFor(workerId, now);
  }

  statusFor(workerIdRaw: string, now = Date.now()): WorkerPtyCircuitView {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    const entry = workerId ? this.entries.get(workerId) : undefined;
    if (!entry) {
      return { state: "closed", recent_failures: 0, recent_distinct_jobs: 0, paused_at: null, consecutive_passes: 0 };
    }
    entry.failures = this.prune(entry.failures, now);
    return {
      state: entry.state,
      recent_failures: entry.failures.length,
      recent_distinct_jobs: this.distinctJobs(entry),
      paused_at: entry.pausedAtMs != null ? new Date(entry.pausedAtMs).toISOString() : null,
      consecutive_passes: entry.consecutivePasses,
    };
  }

  unknownRecentFailures(now = Date.now()): number {
    this.unknownFailureTimes = this.unknownFailureTimes.filter((at) => now - at <= this.windowMs);
    return this.unknownFailureTimes.length;
  }

  forget(workerIdRaw: string): void {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    if (workerId) this.entries.delete(workerId);
  }

  reset(): void {
    this.entries.clear();
    this.unknownFailureTimes = [];
  }
}

export const workerPtyCircuit = new WorkerPtyCircuitRegistry();

export function resetWorkerPtyCircuitForTests(): void {
  workerPtyCircuit.reset();
}
