import assert from "node:assert/strict";
import test from "node:test";
import type { ManagedSharedAssetsCasVolume, SharedAssetsCasVolumeManager } from "@deepsonar/runtime-sandbox";
import { runSharedAssetsCasVolumeGcPass, startSharedAssetsCasVolumeGc } from "./shared-assets-cas-gc.js";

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

test("#1797/#2014 CAS 卷 GC 跳过挂载中与未满空闲窗口卷，且删除前 TOCTOU 二次复查阻断误删", async () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const idleOld = `deepsonar-assets-cas-g${"a".repeat(32)}`;
  const inUseOld = `deepsonar-assets-cas-g${"b".repeat(32)}`;
  const freshOld = `deepsonar-assets-cas-g${"c".repeat(32)}`;
  const raceInUse = `deepsonar-assets-cas-g${"d".repeat(32)}`;

  const removed: string[] = [];
  let listCalls = 0;
  const casManager = makeCasManager([
    casVol("a", new Date(now.getTime() - 48 * 3600_000).toISOString(), idleOld),
    casVol("b", new Date(now.getTime() - 48 * 3600_000).toISOString(), inUseOld),
    casVol("c", new Date(now.getTime() - 10 * 60_000).toISOString(), freshOld),
    casVol("d", new Date(now.getTime() - 48 * 3600_000).toISOString(), raceInUse),
    casVol("e", new Date(now.getTime() - 48 * 3600_000).toISOString(), "unrelated-user-volume"),
  ], removed);

  const res = await runSharedAssetsCasVolumeGcPass({
    casManager,
    maxIdleSec: 86_400,
    now,
    listMountedVolumes: async () => {
      listCalls += 1;
      // 初次枚举仅看到 inUseOld；在 removeVolume assertPermitted 二次检查时 raceInUse 被新容器挂载。
      return listCalls === 1 ? new Set([inUseOld]) : new Set([inUseOld, raceInUse]);
    },
  });

  assert.equal(res.scanned, 5);
  assert.equal(res.removedCount, 1);
  assert.deepEqual(res.removedVolumes, [idleOld]);
  assert.deepEqual(removed, [idleOld]);
  assert.equal(res.skippedInUse, 2);
  assert.equal(res.skippedFresh, 1);
  assert.equal(res.failedCount, 0);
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
