/**
 * Per-worker PTY stream transport circuit breaker (#1339).
 *
 * Isolation rules:
 * - State is keyed strictly by the platform-assigned worker node ID persisted in
 *   `worker_sandbox_leases` (never guessed from proxy/API URLs or error text).
 * - Unknown hosts (`workerId === null`, e.g. Kubernetes or missing lease) are counted
 *   in a separate read-only bucket and NEVER trip or block any worker or global dispatch.
 * - Only host-observed post-connect PTY stream transport terminations
 *   (`source="opensandbox_pty"`, `phase="stream"`, `termination="transport_error"|"transport_closed"`,
 *   `close_requested !== true`) increment a worker's failure window. Create/connect errors,
 *   normal `process_exit`, `host_kill`, and intentional host closes are ignored.
 * - Tripping a worker only skips THAT worker in `claimWorkerForDispatch` for future
 *   sandboxes; healthy workers keep serving normally and already-running Jobs are never
 *   killed, stopped, or replayed.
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
  probeInFlight: boolean;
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
        probeInFlight: false,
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

    if (entry.state === "half_open") {
      entry.cooldownMs = Math.min(this.maxCooldownMs, entry.cooldownMs * 2);
      entry.state = "open";
      entry.openedAtMs = now;
      entry.probeInFlight = false;
      inc("deepsonar_worker_pty_circuit_trips_total", { trigger: "half_open_failed" });
      console.warn(`[worker-pty-circuit] reopened worker=${workerId} cooldown_ms=${entry.cooldownMs}`);
    } else if (entry.state === "closed" && entry.failureTimes.length >= this.failuresToTrip) {
      entry.state = "open";
      entry.openedAtMs = now;
      entry.probeInFlight = false;
      inc("deepsonar_worker_pty_circuit_trips_total", { trigger: "window_threshold" });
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
    entry.probeInFlight = false;
  }

  /** Read-only check used by worker selection (does not reserve a half-open probe seat). */
  canDispatch(workerIdRaw: string, now = Date.now(), activeSandboxes = 0): boolean {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    if (!workerId) return true;
    const entry = this.entries.get(workerId);
    if (!entry || entry.state === "closed") return true;
    if (entry.state === "open") {
      if (entry.openedAtMs != null && now - entry.openedAtMs >= entry.cooldownMs) {
        return activeSandboxes === 0 && !entry.probeInFlight;
      }
      return false;
    }
    // half_open: admit at most one probe sandbox on this worker.
    return activeSandboxes === 0 && !entry.probeInFlight;
  }

  /**
   * Called by `claimWorkerForDispatch` once a worker has been chosen for dispatch.
   * Transitions an elapsed `open` circuit to `half_open` and marks the single probe seat occupied.
   */
  tryAcquireDispatch(workerIdRaw: string, now = Date.now(), activeSandboxes = 0): boolean {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    if (!workerId) return true;
    const entry = this.entries.get(workerId);
    if (!entry || entry.state === "closed") return true;
    if (entry.state === "open") {
      if (entry.openedAtMs == null || now - entry.openedAtMs < entry.cooldownMs) return false;
      if (activeSandboxes > 0 || entry.probeInFlight) return false;
      entry.state = "half_open";
      entry.probeInFlight = true;
      return true;
    }
    if (activeSandboxes > 0 || entry.probeInFlight) return false;
    entry.probeInFlight = true;
    return true;
  }

  /** Release a half-open probe seat if sandbox creation failed before starting PTY or lease was released. */
  releaseHalfOpenProbe(workerIdRaw: string | null | undefined): void {
    const workerId = normalizeObservedWorkerId(workerIdRaw);
    if (!workerId) return;
    const entry = this.entries.get(workerId);
    if (!entry || entry.state !== "half_open") return;
    entry.probeInFlight = false;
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
