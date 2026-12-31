import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  isSharedAssetsCasVolumeName,
  isMissingResourceError,
  type ManagedSharedAssetsCasVolume,
  type SharedAssetsCasVolumeManager,
} from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import { sql } from "./db.js";
import { warnSwallowedError } from "./safe-error-log.js";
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

export async function listDockerMountedVolumeNames(
  run = async (args: string[]) => (await execFileAsync("docker", args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })).stdout,
): Promise<Set<string>> {
  const ids = (await run(["ps", "-a", "-q", "--no-trunc"])).trim().split(/\s+/).filter(Boolean);
  const mounted = new Set<string>();
  for (const id of ids) {
    try {
      const names = await run(["inspect", "--type", "container", "--format",
        '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}\n{{end}}{{end}}', id]);
      for (const name of names.split(/\s+/)) if (name) mounted.add(name);
    } catch (error) {
      // 仅忽略本次枚举后消失的同一容器；权限、超时和守护进程故障仍中止回收。
      if (!isMissingResourceError(error, "container", id)) throw error;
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
    const name = vol.volumeName;
    try {
      const outcome = await sql.begin(async tx => {
        const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${"shared-asset-cas:" + name}, 0)) AS acquired`;
        if (!lock?.acquired) return "busy";
        if (mounted.has(name)) {
          await tx`DELETE FROM shared_asset_cas_idle WHERE volume_name = ${name}`;
          return "busy";
        }
        await tx`INSERT INTO shared_asset_cas_idle (volume_name, idle_since)
          VALUES (${name}, ${now}) ON CONFLICT DO NOTHING`;
        const [idle] = await tx`SELECT idle_since FROM shared_asset_cas_idle WHERE volume_name = ${name}`;
        if (!idle || idle.idle_since.getTime() > cutoffMs) return "fresh";
        try {
          await casManager.removeVolume(name, async () => {
            if ((await listMountedVolumes()).has(name)) throw new Error("shared_assets_cas_volume_in_use");
          });
        } catch (error) {
          if (!(error instanceof Error && error.message === "shared_assets_cas_volume_in_use")) throw error;
          await tx`DELETE FROM shared_asset_cas_idle WHERE volume_name = ${name}`;
          return "busy";
        }
        await tx`DELETE FROM shared_asset_cas_idle WHERE volume_name = ${name}`;
        return "removed";
      });
      if (outcome === "busy") result.skippedInUse++;
      else if (outcome === "fresh") result.skippedFresh++;
      else {
        result.removedCount++;
        result.removedVolumes.push(name);
      }
    } catch (error) {
      warnSwallowedError("shared-assets", "cas_gc", error, { volume: name });
      result.failedCount++;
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
