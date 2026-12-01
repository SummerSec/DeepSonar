/**
 * #1339：PTY 传输失败的按宿主短窗口观测。
 *
 * 评审约束（#1342 r1）：
 * - 状态必须按宿主隔离：一个故障宿主不能暂停同一 Scheduler 下健康宿主的新任务；
 * - 不能用格式化后的错误文案做判定：只认结构化的 `code`/`name` 以 OPENSANDBOX_PTY_ 开头；
 * - 本轮只做观测（计数 + 稳定状态），不改准入。即便限制新领取也挽不回已经中断的任务，
 *   真正的恢复仍走 #1181 的受治理路径。
 *
 * 纯逻辑 + 可注入时钟，便于确定性测试；无 IO、无数据库写入。
 */
export const OPENSANDBOX_PTY_OBSERVED = "opensandbox_pty_transport_observed";

/** 窗口内达到该次数即视为该宿主「近期 PTY 抖动」。 */
export const PTY_WINDOW_FAILURES_TO_FLAG = 2;
/** 滑动窗口（ms）。 */
export const PTY_WINDOW_MS = 60_000;

const PTY_CODE_RE = /^OPENSANDBOX_PTY_[A-Z_]+$/u;

/** 只认结构化错误标识；文案不参与判定。 */
export function isOpenSandboxPtyTransportError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; name?: unknown };
  return (typeof record.code === "string" && PTY_CODE_RE.test(record.code))
    || (typeof record.name === "string" && PTY_CODE_RE.test(record.name));
}

export type PtyHostStatus = {
  host: string;
  failures: number;
  flagged: boolean;
  last_at: string | null;
};

type Entry = { failures: number[] };

const hosts = new Map<string, Entry>();

function prune(entry: Entry, now: number): void {
  entry.failures = entry.failures.filter((at) => now - at <= PTY_WINDOW_MS);
}

/** 记录某宿主的一次 PTY 传输失败；只影响该宿主的计数。 */
export function notePtyTransportFailure(host: string, now = Date.now()): void {
  const key = host && host.trim() ? host : "unknown";
  const entry = hosts.get(key) ?? { failures: [] };
  prune(entry, now);
  entry.failures.push(now);
  hosts.set(key, entry);
}

export function ptyHostStatus(host: string, now = Date.now()): PtyHostStatus {
  const key = host && host.trim() ? host : "unknown";
  const entry = hosts.get(key);
  if (!entry) return { host: key, failures: 0, flagged: false, last_at: null };
  prune(entry, now);
  const last = entry.failures.at(-1) ?? null;
  return {
    host: key,
    failures: entry.failures.length,
    flagged: entry.failures.length >= PTY_WINDOW_FAILURES_TO_FLAG,
    last_at: last === null ? null : new Date(last).toISOString(),
  };
}

/** 只读快照：供日志与 /health 类观测使用，不参与准入。 */
export function ptyHostSnapshot(now = Date.now()): PtyHostStatus[] {
  return [...hosts.keys()].map((host) => ptyHostStatus(host, now)).sort((a, b) => b.failures - a.failures);
}

export function resetPtyCircuitForTests(): void {
  hosts.clear();
}
