import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  isSharedAssetsCasVolumeName,
  type ManagedSharedAssetsCasVolume,
  type SharedAssetsCasVolumeManager,
} from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import { managesHostDockerRuntime } from "./config.js";
import { sharedAssetsCasVolumeManager } from "./runtime.js";

const execFileAsync = promisify(execFile);

export interface CasVolumeGcResult {
  scanned: number;
  removedCount: number;
  skippedInUse: number;
  skippedFresh: number;
  failedCount: number;
  removedVolumes: string[];
}

async function listDockerMountedVolumeNames(): Promise<Set<string>> {
  const { stdout: idsRaw } = await execFileAsync("docker", ["ps", "-a", "-q"], {
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const ids = idsRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (ids.length === 0) return new Set();
  const mounted = new Set<string>();
  const chunkSize = 64;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const { stdout } = await execFileAsync(
      "docker",
      ["inspect", "--format", "{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}}\n{{end}}{{end}}", ...chunk],
      { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const name = line.trim();
      if (name) mounted.add(name);
    }
  }
  return mounted;
}

/**
 * 回收空闲且无任何容器挂载的受管共享资产 CAS 卷（#1797 / #2014）。
 * - 枚举失败或挂载探测失败时直接抛出，宁漏不误删；
 * - 每次 removeVolume 前在 assertPermitted 内二次复查挂载集，正被占用的卷安全跳过。
 */
export async function runSharedAssetsCasVolumeGcPass(options: {
  casManager?: SharedAssetsCasVolumeManager;
  listMountedVolumes?: () => Promise<Set<string>>;
  maxIdleSec?: number;
  now?: Date;
  signal?: AbortSignal;
} = {}): Promise<CasVolumeGcResult> {
  const casManager = options.casManager ?? sharedAssetsCasVolumeManager;
  const listMountedVolumes = options.listMountedVolumes ?? listDockerMountedVolumeNames;
  const maxIdleSec = options.maxIdleSec ?? config.sharedAssets.casVolumeMaxIdleSec;
  const now = options.now ?? new Date();
  const cutoffMs = now.getTime() - Math.max(maxIdleSec, 0) * 1000;

  const volumes: ManagedSharedAssetsCasVolume[] = await casManager.listManaged();
  const result: CasVolumeGcResult = {
    scanned: volumes.length,
    removedCount: 0,
    skippedInUse: 0,
    skippedFresh: 0,
    failedCount: 0,
    removedVolumes: [],
  };
  if (volumes.length === 0) return result;

  const mounted = await listMountedVolumes();

  for (const vol of volumes) {
    if (options.signal?.aborted) break;
    if (!isSharedAssetsCasVolumeName(vol.volumeName)) continue;
    if (mounted.has(vol.volumeName)) {
      result.skippedInUse += 1;
      continue;
    }
    if (maxIdleSec > 0) {
      const createdAtMs = vol.createdAt ? Date.parse(vol.createdAt) : NaN;
      if (!Number.isFinite(createdAtMs) || createdAtMs > cutoffMs) {
        result.skippedFresh += 1;
        continue;
      }
    }
    try {
      await casManager.removeVolume(vol.volumeName, async () => {
        const freshMounted = await listMountedVolumes();
        if (freshMounted.has(vol.volumeName)) {
          throw new Error("shared_assets_cas_volume_in_use");
        }
      });
      result.removedCount += 1;
      result.removedVolumes.push(vol.volumeName);
    } catch (error) {
      if (error instanceof Error && error.message === "shared_assets_cas_volume_in_use") {
        result.skippedInUse += 1;
      } else {
        result.failedCount += 1;
      }
    }
  }

  return result;
}

export function startSharedAssetsCasVolumeGc(options: {
  intervalSec?: number;
  enabled?: boolean;
  runPass?: (signal: AbortSignal) => Promise<CasVolumeGcResult>;
  onError?: (error: unknown) => void;
} = {}): () => void {
  const enabled = options.enabled ?? (
    managesHostDockerRuntime()
    && config.runtime.agentMode === "real"
    && !config.runtime.openSandbox.kubernetes
  );
  const intervalSec = options.intervalSec ?? config.sharedAssets.casVolumeGcIntervalSec;
  if (!enabled || intervalSec <= 0) return () => {};

  const controller = new AbortController();
  const runPass = options.runPass ?? ((signal) => runSharedAssetsCasVolumeGcPass({ signal }));
  const onError = options.onError ?? ((error) => console.error("[shared-assets-cas-gc]", error));
  let running = false;

  const tick = () => {
    if (controller.signal.aborted || running) return;
    running = true;
    void runPass(controller.signal)
      .then((res) => {
        if (res.removedCount > 0 || res.failedCount > 0) {
          console.log(
            `[shared-assets-cas-gc] scanned=${res.scanned} removed=${res.removedCount} in_use=${res.skippedInUse} fresh=${res.skippedFresh} failed=${res.failedCount}`,
          );
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) onError(error);
      })
      .finally(() => {
        running = false;
      });
  };

  const timer = setInterval(tick, intervalSec * 1000);
  timer.unref();
  return () => {
    controller.abort();
    clearInterval(timer);
  };
}
