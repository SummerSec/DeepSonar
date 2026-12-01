/**
 * #1339：PTY 传输失败的短窗口熔断（宿主级防护）。
 *
 * PTY 断开发生在沙箱已经创建之后，`runtime-error-classification` 里它是不可恢复的，
 * 于是一次宿主抖动就会按「一个 Job 一个沙箱」的形式连续丢掉多个任务。创建路径已有
 * 熔断（opensandbox-create-circuit），这里补同样的短窗口判定：窗口内失败达到阈值即
 * 拒绝新的领取，冷却后放行单个探针，探针成功才恢复。
 *
 * 纯逻辑 + 可注入时钟，便于在单元测试里确定性地跨窗口/冷却。
 */
import { config } from "./config.js";

export const OPENSANDBOX_PTY_CIRCUIT_OPEN = "opensandbox_pty_circuit_open";

/** Dispatcher 观测到的 PTY 传输失败次数达到该值即熔断。 */
export const PTY_CIRCUIT_FAILURES_TO_TRIP = config.runtime.openSandbox.createCircuit.failuresToTrip;
/** 滑动窗口（ms）。 */
export const PTY_CIRCUIT_WINDOW_MS = config.runtime.openSandbox.createCircuit.windowMs;
/** 熔断后进入半开前的最短冷却（ms）。 */
export const PTY_CIRCUIT_COOLDOWN_MS = config.runtime.openSandbox.createCircuit.cooldownMs;
export const PTY_CIRCUIT_MAX_COOLDOWN_MS = config.runtime.openSandbox.createCircuit.maxCooldownMs;

/** 只有 PTY 传输类错误进入该熔断；其它失败仍走既有分类。 */
const PTY_TRANSPORT_RE = /\bOPENSANDBOX_PTY_[A-Z_]+\b/u;

export function isOpenSandboxPtyTransportFailure(text: string): boolean {
  return PTY_TRANSPORT_RE.test(text);
}

export type PtyCircuitState = "closed" | "open";

const FAILURES_TO_TRIP = PTY_CIRCUIT_FAILURES_TO_TRIP;
const WINDOW_MS = PTY_CIRCUIT_WINDOW_MS;

let state: PtyCircuitState = "closed";
let openedAt: number | null = null;
let failures: number[] = [];

function cooldownMs(): number {
  return PTY_CIRCUIT_COOLDOWN_MS;
}

function prune(now: number): void {
  failures = failures.filter((at) => now - at <= WINDOW_MS);
}

/** 冷却到期即自动闭合，无需成功回调；这也避免把「没再失败」误当成探测成功。 */
function settle(now: number): void {
  if (state === "open" && openedAt !== null && now - openedAt >= cooldownMs()) {
    state = "closed";
    openedAt = null;
    failures = [];
  }
}

/** 记录一次 PTY 传输失败；窗口内达到阈值即熔断。 */
export function notePtyTransportFailure(now = Date.now()): void {
  settle(now);
  prune(now);
  failures.push(now);
  if (state === "closed" && failures.length >= FAILURES_TO_TRIP) {
    state = "open";
    openedAt = now;
  }
}

/** 领取前判定：熔断期间拒绝新领取。 */
export function ptyCircuitAllowsClaim(now = Date.now()): boolean {
  settle(now);
  return state === "closed";
}

export function ptyCircuitStatus(now = Date.now()): {
  state: PtyCircuitState;
  failures: number;
  cooldown_ms: number;
  opened_at: string | null;
} {
  settle(now);
  prune(now);
  return {
    state,
    failures: failures.length,
    cooldown_ms: cooldownMs(),
    opened_at: openedAt === null ? null : new Date(openedAt).toISOString(),
  };
}

export function resetPtyCircuitForTests(): void {
  state = "closed";
  openedAt = null;
  failures = [];
}
