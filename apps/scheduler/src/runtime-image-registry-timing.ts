/** Node clamps overflowing or sub-millisecond timeouts to 1 ms. */
export const RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS = 2 ** 31 - 1;
export const RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC = Math.floor(RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS / 1000);
export const RUNTIME_IMAGE_REGISTRY_DEFAULT_SYNC_SEC = 3600;
const RUNTIME_IMAGE_REGISTRY_RETRY_MS = 60_000;

/** Both normal refresh and fallback retries must remain safe timer inputs. */
export function runtimeImageRegistryNextSyncDelayMs(syncIntervalMs: number, fallback: boolean): number {
  const interval = Number.isSafeInteger(syncIntervalMs)
    && syncIntervalMs >= 1000 && syncIntervalMs <= RUNTIME_IMAGE_REGISTRY_MAX_DELAY_MS
    ? syncIntervalMs
    : RUNTIME_IMAGE_REGISTRY_DEFAULT_SYNC_SEC * 1000;
  return fallback ? Math.min(interval, RUNTIME_IMAGE_REGISTRY_RETRY_MS) : interval;
}
