import assert from "node:assert/strict";
import test from "node:test";
import type { ManagedSharedAssetsCasVolume, SharedAssetsCasVolumeManager } from "@deepsonar/runtime-sandbox";
import { listDockerMountedVolumeNames, runSharedAssetsCasVolumeGcPass, startSharedAssetsCasVolumeGc } from "./shared-assets-cas-gc.js";

function makeCasManager(volumes: ManagedSharedAssetsCasVolume[], removed: string[]): SharedAssetsCasVolumeManager {
  return {
    ensure: async () => { throw new Error("not used"); },
    listManaged: async () => volumes,
    removeVolume: async (volumeName, assertPermitted) => {
      await assertPermitted?.();
      removed.push(volumeName);
    },
  };
}

function casVol(suffixChar: string, createdAt: string, volumeName?: string): ManagedSharedAssetsCasVolume {
  return {
    volumeName: volumeName ?? `deepsonar-assets-cas-g${suffixChar.repeat(32)}`,
    digest: suffixChar.repeat(64),
    scopeHash: suffixChar.repeat(64),
    catalogSha256: suffixChar.repeat(64),
    fileCount: 1,
    createdAt,
  };
}

test("#2147 单个短命容器消失不影响其余挂载，非权威缺失仍阻止回收", async () => {
  const volumes = await listDockerMountedVolumeNames(async args => {
    if (args[0] === "ps") return "gone\nlive";
    if (args.at(-1) === "gone") throw new Error("Error: No such container: gone");
    return "one\ntwo\n";
  });
  assert.deepEqual([...volumes], ["one", "two"]);
  await assert.rejects(listDockerMountedVolumeNames(async args => {
    if (args[0] === "ps") return "live";
    throw new Error("Error: No such container: other");
  }), /other/);
});

test("#1797/#2014 CAS 卷 GC 探测失败 fail closed，定时任务支持关闭", async () => {
  const casManager = makeCasManager([
    casVol("f", "2026-01-01T00:00:00Z"),
  ], []);
  await assert.rejects(
    runSharedAssetsCasVolumeGcPass({
      casManager,
      listMountedVolumes: async () => { throw new Error("docker daemon unavailable"); },
    }),
    /docker daemon unavailable/,
  );

  let ticks = 0;
  const stopDisabled = startSharedAssetsCasVolumeGc({
    enabled: false,
    intervalSec: 1,
    runPass: async () => {
      ticks += 1;
      return { scanned: 0, removedCount: 0, skippedInUse: 0, skippedFresh: 0, failedCount: 0, removedVolumes: [] };
    },
  });
  stopDisabled();
  const stopZero = startSharedAssetsCasVolumeGc({
    enabled: true,
    intervalSec: 0,
    runPass: async () => {
      ticks += 1;
      return { scanned: 0, removedCount: 0, skippedInUse: 0, skippedFresh: 0, failedCount: 0, removedVolumes: [] };
    },
  });
  stopZero();
  assert.equal(ticks, 0);
});
