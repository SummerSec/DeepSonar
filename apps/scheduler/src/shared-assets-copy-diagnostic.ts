import { statfs } from "node:fs/promises";
import { isRetryableCopyTimeoutError } from "@deepsonar/runtime-sandbox";
import { config, managesHostDockerRuntime } from "./config.js";
import { hostDiskPressureStatus, type HostDiskPressureStatus } from "./host-disk.js";

const HOST_DISK_DIAGNOSTIC_PROBE_TIMEOUT_MS = 500;

/**
 * Matches any bare or `AggregateError`-wrapped `DockerCommandTimeoutError(["cp", ...])`,
 * covering both shared-asset volume preparation and workspace-snapshot `docker cp` timeouts.
 * Never matches `rm` or `run` timeouts.
 */
export function containsCopyTimeoutError(error: unknown): boolean {
  if (isRetryableCopyTimeoutError(error)) return true;
  if (error instanceof AggregateError) {
    return error.errors.some((item) => isRetryableCopyTimeoutError(item));
  }
  return false;
}

/**
 * Appends host-disk watermark context when a `docker cp` timeout occurs
 * under `warning` or `error` pressure. Idempotent.
 */
export function appendHostDiskPressureToCopyTimeout(
  message: string,
  error: unknown,
  disk: HostDiskPressureStatus,
): string {
  if (!containsCopyTimeoutError(error)) return message;
  if (disk.level !== "warning" && disk.level !== "error") return message;
  if (message.includes("host-disk warning:") || message.includes("host-disk error:")) return message;
  const threshold = disk.level === "error" ? disk.errorPercent : disk.warningPercent;
  const used = disk.usedPercent !== null ? `${disk.usedPercent.toFixed(1)}%` : "unknown";
  return `${message} (host-disk ${disk.level}: ${used} >= ${threshold}%, path=${disk.path})`;
}

/**
 * Read-only bounded `statfs` probe for timeout diagnostics.
 * Never mutates global `host-disk.ts` circuit state or metrics, and never throws.
 */
async function probeHostDiskPressureReadOnly(
  timeoutMs = HOST_DISK_DIAGNOSTIC_PROBE_TIMEOUT_MS,
): Promise<HostDiskPressureStatus | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stats = await Promise.race([
      statfs(config.hostDisk.path, { bigint: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("statfs diagnostic timeout")), timeoutMs);
      }),
    ]);
    if (stats.blocks <= 0n || stats.bavail < 0n || stats.bavail > stats.blocks) return null;
    const usedBasisPoints = Number(((stats.blocks - stats.bavail) * 10_000n) / stats.blocks);
    const usedPercent = usedBasisPoints / 100;
    const level = usedPercent >= config.hostDisk.errorPercent
      ? "error"
      : usedPercent >= config.hostDisk.warningPercent
        ? "warning"
        : "ok";
    return {
      level,
      path: config.hostDisk.path,
      usedPercent,
      warningPercent: config.hostDisk.warningPercent,
      errorPercent: config.hostDisk.errorPercent,
      checkedAt: new Date().toISOString(),
      error: null,
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Decorates a `docker cp` timeout message with host-disk `warning`/`error` watermark context.
 * Only performs a read-only bounded `statfs` probe when `managesHostDockerRuntime()` is true;
 * falls back to cached `hostDiskPressureStatus()` if unavailable, disabled, or `unknown`.
 */
export async function decorateCopyTimeoutWithHostDisk(
  message: string,
  error: unknown,
  options?: {
    isHostDockerRuntime?: boolean;
    probe?: () => Promise<HostDiskPressureStatus | null>;
    getCachedStatus?: () => HostDiskPressureStatus;
  },
): Promise<string> {
  if (!containsCopyTimeoutError(error)) return message;
  const cached = (options?.getCachedStatus ?? hostDiskPressureStatus)();
  const shouldProbe = options?.isHostDockerRuntime ?? managesHostDockerRuntime();
  if (!shouldProbe) {
    return appendHostDiskPressureToCopyTimeout(message, error, cached);
  }
  const probed = await (options?.probe ?? probeHostDiskPressureReadOnly)();
  const effective = probed && probed.level !== "unknown" ? probed : cached;
  return appendHostDiskPressureToCopyTimeout(message, error, effective);
}
