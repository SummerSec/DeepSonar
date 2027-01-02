import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { config } from "./config.js";
import { workerIsDispatchable } from "./domains/worker-nodes/model.js";
import { listWorkerNodes, workerStaleAfterMs } from "./domains/worker-nodes/registry.js";
import { inc, setGauge } from "./metrics.js";
import { setManagementRetryWake } from "./schedule-wake.js";

export type OpenSandboxServerLevel = "ok" | "error" | "unconfigured" | "skipped";

export interface OpenSandboxServerStatus {
  level: OpenSandboxServerLevel;
  domain: string;
  checkedAt: string | null;
  error: string | null;
}

export type OpenSandboxHealthRuntime = {
  agentMode: string;
  provider: string;
  domain: string;
  apiKey: string;
};

const CACHE_MS = 5_000;
// 所有重试共用一个截止时间，给 Compose 的健康检查留出响应时间。
const PROBE_TIMEOUT_MS = 4_000;
const listResponse = z.object({ items: z.array(z.unknown()) });
/** Extra attempts after the first failure; total tries = 1 + length. */
const DEFAULT_PROBE_RETRY_DELAYS_MS = [150, 150] as const;

let current: OpenSandboxServerStatus = {
  level: "skipped",
  domain: "",
  checkedAt: null,
  error: null,
};
let checkedAtMs = 0;
let refreshRunning: Promise<OpenSandboxServerStatus> | null = null;

export function openSandboxServerStatus(): OpenSandboxServerStatus {
  return { ...current };
}

export function openSandboxAllowsDispatch(status: OpenSandboxServerStatus = current): boolean {
  return status.level === "ok" || status.level === "skipped";
}

let pauseReason: string | null = null;

export function resetOpenSandboxClaimGate(): void {
  setManagementRetryWake(null);
  pauseReason = null;
  setGauge("deepsonar_opensandbox_management_claims_paused", 0);
}

// 只有领取入口能改变暂停状态。每次未通过都续一次唤醒，避免依赖新任务的通知。
export function recordOpenSandboxClaimGate(reason: string | null, checkedAt: string | null): void {
  const previous = pauseReason;
  pauseReason = reason;
  setManagementRetryWake(reason === null ? null : CACHE_MS);
  if ((previous === null) === (reason === null)) return;
  const state = reason === null ? "resumed" : "paused";
  setGauge("deepsonar_opensandbox_management_claims_paused", reason === null ? 0 : 1);
  inc("deepsonar_opensandbox_management_claim_transitions_total", { state });
  const event = JSON.stringify({ ops_event: `opensandbox.management.claims_${state}`, checkedAt, reason: reason ?? previous });
  if (reason === null) console.info(event);
  else console.error(event);
}

export function resetOpenSandboxServerStatusForTests(): void {
  resetOpenSandboxClaimGate();
  current = { level: "skipped", domain: "", checkedAt: null, error: null };
  checkedAtMs = 0;
  refreshRunning = null;
}

// 公开健康接口和调度日志只接受固定原因码，不透传异常文本或连接信息。
export function sanitizeOpenSandboxHealthError(error: unknown): string {
  const message = error instanceof Error ? error.message : error;
  return typeof message === "string" && /^OPENSANDBOX_MANAGEMENT_(TIMEOUT|HTTP_[1-5]\d{2}|INVALID_RESPONSE|KEY_MISSING)$/.test(message)
    ? message : "OPENSANDBOX_MANAGEMENT_UNAVAILABLE";
}

function defaultRuntime(): OpenSandboxHealthRuntime {
  return {
    agentMode: config.runtime.agentMode,
    provider: config.runtime.provider,
    domain: config.runtime.openSandbox.domain,
    apiKey: config.runtime.openSandbox.apiKey,
  };
}

/** Same authenticated, read-only List contract as deploy/opensandbox/management-health.py.
 * A healthy management API does not prove sandbox creation or clear the create circuit. */
export async function probeOpenSandboxManagement(
  input: { domain: string; apiKey: string; protocol: string },
  signal = AbortSignal.timeout(PROBE_TIMEOUT_MS),
): Promise<void> {
  if (!input.apiKey.trim()) throw new Error("OPENSANDBOX_MANAGEMENT_KEY_MISSING");
  try {
    const response = await fetch(`${input.protocol}://${input.domain}/v1/sandboxes?page=1&pageSize=1`, {
      method: "GET", headers: { "OPEN-SANDBOX-API-KEY": input.apiKey }, redirect: "manual", signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`OPENSANDBOX_MANAGEMENT_HTTP_${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("OPENSANDBOX_MANAGEMENT_INVALID_RESPONSE");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 65536) throw new Error("OPENSANDBOX_MANAGEMENT_INVALID_RESPONSE");
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel();
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!listResponse.safeParse(body).success) throw new Error("OPENSANDBOX_MANAGEMENT_INVALID_RESPONSE");
  } catch (error) {
    if (signal.aborted) throw new Error("OPENSANDBOX_MANAGEMENT_TIMEOUT");
    if (error instanceof SyntaxError) throw new Error("OPENSANDBOX_MANAGEMENT_INVALID_RESPONSE");
    throw new Error(sanitizeOpenSandboxHealthError(error));
  }
}

async function defaultProbe(signal: AbortSignal): Promise<void> {
  await probeOpenSandboxManagement(config.runtime.openSandbox, signal);
}

export type OpenSandboxHealthRefreshOptions = {
  /** Delays between retries after a failed probe; empty = single attempt. */
  retryDelaysMs?: readonly number[];
};

async function probeWithBoundedRetries(
  probe: typeof defaultProbe,
  options: OpenSandboxHealthRefreshOptions = {},
): Promise<void> {
  const delays = options.retryDelaysMs ?? DEFAULT_PROBE_RETRY_DELAYS_MS;
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  for (let attempt = 0; ; attempt++) {
    try {
      await probe(signal);
      return;
    } catch (error) {
      const reason = sanitizeOpenSandboxHealthError(error);
      const retryable = reason === "OPENSANDBOX_MANAGEMENT_UNAVAILABLE" || reason.startsWith("OPENSANDBOX_MANAGEMENT_HTTP_5");
      const wait = delays[attempt];
      if (!retryable || signal.aborted || wait === undefined) throw error;
      // 退避耗尽预算时保留上一次实际结果，不向已取消的信号再发请求。
      await delay(wait, undefined, { signal }).catch(() => { throw error; });
      if (signal.aborted) throw error;
    }
  }
}

function recordCheck(status: Omit<OpenSandboxServerStatus, "checkedAt">): OpenSandboxServerStatus {
  checkedAtMs = Date.now();
  current = { ...status, checkedAt: new Date(checkedAtMs).toISOString() };
  return { ...current };
}

export async function refreshOpenSandboxServerStatus(
  probe: typeof defaultProbe = defaultProbe,
  runtime: OpenSandboxHealthRuntime = defaultRuntime(),
  options: OpenSandboxHealthRefreshOptions = {},
): Promise<OpenSandboxServerStatus> {
  if (runtime.agentMode !== "real" || runtime.provider !== "opensandbox") {
    current = { level: "skipped", domain: runtime.domain, checkedAt: null, error: null };
    return { ...current };
  }
  if (refreshRunning) return refreshRunning;
  if (
    current.level !== "skipped"
    && current.domain === runtime.domain
    && Date.now() - checkedAtMs < CACHE_MS
  ) {
    return { ...current };
  }
  refreshRunning = (async () => {
    if (probe === defaultProbe && runtime.provider === "opensandbox" && !config.runtime.openSandbox.kubernetes) {
      try {
        const now = Date.now();
        const staleAfterMs = workerStaleAfterMs();
        const ready = (await listWorkerNodes()).filter((node) => workerIsDispatchable(node, now, staleAfterMs, "isolated"));
        const remotes = ready.filter((node) => node.kind === "remote");
        if (remotes.length > 0) {
          return recordCheck({
            level: "ok", domain: remotes.length === 1 ? remotes[0]!.endpoint : "registry", error: null,
          });
        }
      } catch {
        /* fall through to the single-endpoint probe */
      }
    }
    if (!runtime.apiKey.trim()) {
      return recordCheck({ level: "unconfigured", domain: runtime.domain, error: "OPENSANDBOX_MANAGEMENT_KEY_MISSING" });
    }
    try {
      await probeWithBoundedRetries(probe, options);
      return recordCheck({ level: "ok", domain: runtime.domain, error: null });
    } catch (error) {
      return recordCheck({ level: "error", domain: runtime.domain, error: sanitizeOpenSandboxHealthError(error) });
    }
  })();
  try {
    return await refreshRunning;
  } finally {
    refreshRunning = null;
  }
}
