/**
 * Per-worker PTY stream transport failure ATTRIBUTION (#1339, 只读归因).
 *
 * 只做观测与归因，不做任何派发隔离：
 * - 状态严格按 `worker_sandbox_leases` 里由平台分配的 worker 节点 ID 归集，
 *   绝不从代理/API URL 或错误文本反推宿主身份；
 * - 未知宿主（`workerId === null`，例如 K8s 或无租约）单独计数，永不归到任何 worker；
 * - 只有宿主观测到的建连后 PTY 流失效（`source="opensandbox_pty"`、`phase="stream"`、
 *   `termination="transport_error"|"transport_closed"`、`close_requested !== true`）进入失败窗口；
 *   建连错误、正常 `process_exit`、`host_kill`、宿主主动关闭都不计入；
 * - 越过观测阈值只写日志与内存状态（`state="open"`），**不跳过、不重试、不停止任何派发**。
 */
import type { RuntimeProcessObservation } from "@deepsonar/runtime-sandbox";
import { inc } from "../../metrics.js";

export const WORKER_PTY_CIRCUIT_FAILURES_TO_TRIP = 3;
export const WORKER_PTY_CIRCUIT_WINDOW_MS = 60_000;
export const WORKER_PTY_CIRCUIT_COOLDOWN_MS = 60_000;
export const WORKER_PTY_CIRCUIT_MAX_COOLDOWN_MS = 300_000;

const WORKER_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/u;

export type WorkerPtyCircuitState = "closed" | "open" | "half_open";

export type WorkerPtyCircuitConfig = {
  failuresToTrip?: number;
  windowMs?: number;
  cooldownMs?: number;
  maxCooldownMs?: number;
};

export type WorkerPtyCircuitView = {
  state: WorkerPtyCircuitState;
  recent_failures: number;
  opened_at: string | null;
  cooldown_until: string | null;
};

type WorkerCircuitEntry = {
  state: WorkerPtyCircuitState;
  failureTimes: number[];
  openedAtMs: number | null;
  cooldownMs: number;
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
  private readonly failuresToTrip: number;
  private readonly windowMs: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;

  constructor(config: WorkerPtyCircuitConfig = {}) {
    this.failuresToTrip = Math.max(1, Math.trunc(config.failuresToTrip ?? WORKER_PTY_CIRCUIT_FAILURES_TO_TRIP));
    this.windowMs = Math.max(1_000, Math.trunc(config.windowMs ?? WORKER_PTY_CIRCUIT_WINDOW_MS));
    this.baseCooldownMs = Math.max(1_000, Math.trunc(config.cooldownMs ?? WORKER_PTY_CIRCUIT_COOLDOWN_MS));
    this.maxCooldownMs = Math.max(this.baseCooldownMs, Math.trunc(config.maxCooldownMs ?? WORKER_PTY_CIRCUIT_MAX_COOLDOWN_MS));
  }

  private prune(times: number[], now: number): number[] {
    return times.filter((at) => now - at <= this.windowMs);
  }

  private getOrCreate(workerId: string): WorkerCircuitEntry {
    let entry = this.entries.get(workerId);
    if (!entry) {
      entry = {
        state: "closed",
        failureTimes: [],
        openedAtMs: null,
        cooldownMs: this.baseCooldownMs,
      };
      this.entries.set(workerId, entry);
    }
    return entry;
  }

  /**
   * Record a host-observed PTY termination. Returns the updated state for a known worker,
   * or `null` when ignored or attributed to an unknown host (which never trips any worker).
   */
  recordObservation(
    workerIdRaw: string | null | undefined,
    observation: Pick<RuntimeProcessObservation, "diagnostic">,
    now = Date.now(),
  ): WorkerPtyCircuitView | null {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    const d = observation.diagnostic;
    if (d.source !== "opensandbox_pty") return null;

    // A clean process_exit after connecting proves this worker's PTY stream completed normally.
    if (d.phase === "stream" && d.termination === "process_exit") {
      if (workerId) this.recordSuccess(workerId);
      return workerId ? this.statusFor(workerId, now) : null;
    }

    if (!isWorkerPtyStreamTransportFailure(observation)) return null;

    if (!workerId) {
      // Unknown host is tracked strictly as read-only observation; NEVER trips any worker.
      this.unknownFailureTimes.push(now);
      this.unknownFailureTimes = this.prune(this.unknownFailureTimes, now);
      inc("deepsonar_worker_pty_transport_failures_total", { scope: "unknown", termination: d.termination });
      return null;
    }

    const entry = this.getOrCreate(workerId);
    entry.failureTimes.push(now);
    entry.failureTimes = this.prune(entry.failureTimes, now);
    inc("deepsonar_worker_pty_transport_failures_total", { scope: "worker", termination: d.termination });

    if (entry.state === "closed" && entry.failureTimes.length >= this.failuresToTrip) {
      entry.state = "open";
      entry.openedAtMs = now;
      inc("deepsonar_worker_pty_threshold_crossed_total", { trigger: "window_threshold" });
      console.warn(
        `[worker-pty-circuit] opened worker=${workerId} failures=${entry.failureTimes.length} cooldown_ms=${entry.cooldownMs}`,
      );
    }

    return this.statusFor(workerId, now);
  }

  /** Close a half-open or recovering worker circuit after a confirmed healthy PTY run. */
  recordSuccess(workerIdRaw: string | null | undefined): void {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    if (!workerId) return;
    const entry = this.entries.get(workerId);
    if (!entry) return;
    entry.state = "closed";
    entry.failureTimes = [];
    entry.openedAtMs = null;
    entry.cooldownMs = this.baseCooldownMs;
  }

  statusFor(workerIdRaw: string, now = Date.now()): WorkerPtyCircuitView {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    const entry = workerId ? this.entries.get(workerId) : undefined;
    if (!entry) {
      return { state: "closed", recent_failures: 0, opened_at: null, cooldown_until: null };
    }
    entry.failureTimes = this.prune(entry.failureTimes, now);
    const effectiveState: WorkerPtyCircuitState = entry.state === "open"
      && entry.openedAtMs != null && now - entry.openedAtMs >= entry.cooldownMs
      ? "half_open"
      : entry.state;
    const cooldownUntilMs = effectiveState === "open" && entry.openedAtMs != null
      ? entry.openedAtMs + entry.cooldownMs
      : null;
    return {
      state: effectiveState,
      recent_failures: entry.failureTimes.length,
      opened_at: entry.openedAtMs != null ? new Date(entry.openedAtMs).toISOString() : null,
      cooldown_until: cooldownUntilMs != null ? new Date(cooldownUntilMs).toISOString() : null,
    };
  }

  unknownRecentFailures(now = Date.now()): number {
    this.unknownFailureTimes = this.prune(this.unknownFailureTimes, now);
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
