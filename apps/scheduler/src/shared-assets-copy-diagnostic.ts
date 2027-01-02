import { isRetryableCopyTimeoutError } from "@deepsonar/runtime-sandbox";
import { refreshHostDiskPressure, type HostDiskPressureStatus } from "./host-disk.js";

/**
 * Matches a shared-asset `docker cp` timeout directly or wrapped inside an
 * `AggregateError` (when cleanup also failed). Never matches `rm` or `run` timeouts.
 */
export function containsCopyTimeoutError(error: unknown): boolean {
  if (isRetryableCopyTimeoutError(error)) return true;
  if (error instanceof AggregateError) {
    return error.errors.some((item) => isRetryableCopyTimeoutError(item));
  }
  return false;
}

/**
 * Appends live host-disk watermark context when a `docker cp` timeout occurs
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

/** Refreshes host-disk pressure on demand only when a `docker cp` timeout failed. */
export async function decorateCopyTimeoutWithHostDisk(
  message: string,
  error: unknown,
  refresh: () => Promise<HostDiskPressureStatus> = refreshHostDiskPressure,
): Promise<string> {
  if (!containsCopyTimeoutError(error)) return message;
  const disk = await refresh().catch(() => null);
  return disk ? appendHostDiskPressureToCopyTimeout(message, error, disk) : message;
}
