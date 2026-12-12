import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_SHARED_ASSETS_HELPER_IMAGE } from "./shared-assets-volume.js";
import { mapOpenSandboxCreateInput, OpenSandboxRunner } from "./opensandbox.js";
import {
  DockerWorkspaceSnapshotVolumeManager,
  WORKSPACE_SNAPSHOT_GENERATION_LABEL,
  WORKSPACE_SNAPSHOT_ID_LABEL,
  WORKSPACE_SNAPSHOT_RECEIPT_LABEL,
  WORKSPACE_SNAPSHOT_SHA_LABEL,
  WORKSPACE_SNAPSHOT_SOURCE_BASELINE_MOUNT_PATH,
  WORKSPACE_SNAPSHOT_VOLUME_LABEL,
  workspaceSnapshotVolumeName,
} from "./workspace-snapshot-volume.js";

test("DockerWorkspaceSnapshotVolumeManager creates, reuses across concurrent jobs, and enforces generation fencing on removal", async () => {
  const snapshotId = randomUUID();
  const sha = "b".repeat(64);
  const volumes = new Map<string, { Name: string; Labels: Record<string, string>; CreatedAt: string }>();
  const commands: string[][] = [];

  const execDocker = async (...args: string[]): Promise<string> => {
    commands.push(args);
    if (args[0] === "volume" && args[1] === "ls") {
      return [...volumes.keys()].join("\n");
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      const targetNames = args.slice(2);
      const found = targetNames.map((name) => volumes.get(name)).filter(Boolean);
      if (found.length === 0) {
        throw new Error(`Error response from daemon: get ${targetNames[0]}: no such volume`);
      }
      return JSON.stringify(found);
    }
    if (args[0] === "image" && args[1] === "inspect") return "[]";
    if (args[0] === "volume" && args[1] === "create") {
      const name = args[args.length - 1]!;
      const labels: Record<string, string> = {};
      for (let i = 2; i < args.length - 1; i += 1) {
        if (args[i] === "--label") {
          const [k, v] = args[i + 1]!.split("=");
          labels[k!] = v!;
          i += 1;
        }
      }
      volumes.set(name, { Name: name, Labels: labels, CreatedAt: new Date().toISOString() });
      return name;
    }
    if (args[0] === "create") return "helper-container-id-123";
    if (args[0] === "rm") return "";
    if (args[0] === "volume" && args[1] === "rm") {
      const name = args[2]!;
      if (!volumes.has(name)) {
        throw new Error(`Error response from daemon: get ${name}: no such volume`);
      }
      volumes.delete(name);
      return name;
    }
    return "";
  };

  const manager = new DockerWorkspaceSnapshotVolumeManager(DEFAULT_SHARED_ASSETS_HELPER_IMAGE, execDocker, execDocker);

  // 1. 首次准备：写分配回执，使用 --pull=never helper 复制并清理 helper
  let stagingCalls = 0;
  const first = await manager.ensurePrepared({
    snapshotId,
    contentSha256: sha,
    assertActive: async () => undefined,
    recordAllocation: async () => "701",
    prepareStagingDir: async () => {
      stagingCalls += 1;
      const dir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-vol-stage-"));
      await writeFile(path.join(dir, "main.ts"), "export const x = 1;\n");
      return dir;
    },
  });
  assert.equal(first.reused, false);
  assert.equal(stagingCalls, 1);
  assert.ok(commands.some((cmd) => cmd[0] === "create" && cmd.includes("--pull=never")));
  assert.ok(commands.some((cmd) => cmd[0] === "rm" && cmd.includes("helper-container-id-123")));

  // 2. 同快照二次准备：零解包直接复用现有只读卷
  const second = await manager.ensurePrepared({
    snapshotId,
    contentSha256: sha,
    assertActive: async () => undefined,
    recordAllocation: async () => "702",
    prepareStagingDir: async () => {
      stagingCalls += 1;
      throw new Error("should not unpack on reuse");
    },
  });
  assert.equal(second.reused, true);
  assert.equal(second.volumeName, first.volumeName);
  assert.equal(stagingCalls, 1);

  const listed = await manager.listManaged();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.allocationReceipt, "701");

  // 3. 活跃引用阻断删除（assertPermitted 抛错时不执行 docker volume rm）
  await assert.rejects(
    () =>
      manager.removeVolume(
        {
          volumeName: first.volumeName,
          snapshotId,
          generation: listed[0]!.generation,
          allocationReceipt: "701",
        },
        async () => {
          throw new Error("active_refs");
        },
      ),
    /active_refs/,
  );
  assert.equal(volumes.size, 1);

  // 4. 通过许可后以非 force 删除卷，二次删除保持幂等
  await manager.removeVolume(
    {
      volumeName: first.volumeName,
      snapshotId,
      generation: listed[0]!.generation,
      allocationReceipt: "701",
    },
    async () => undefined,
  );
  assert.equal(volumes.size, 0);
  await manager.removeVolume(
    {
      volumeName: first.volumeName,
      snapshotId,
      generation: listed[0]!.generation,
      allocationReceipt: "701",
    },
    async () => undefined,
  );

  // 5. 拒绝可变 tag 的 helper 镜像
  assert.throws(
    () => new DockerWorkspaceSnapshotVolumeManager("docker.io/library/busybox:latest", execDocker, execDocker),
    /sha256 digest/,
  );
});

test("OpenSandbox mapping mounts multi-kind workspaceSnapshotMounts read-only and rejects kubernetes mode fail-closed", async () => {
  const baselineVol = workspaceSnapshotVolumeName(randomUUID());
  const cacheVol = workspaceSnapshotVolumeName(randomUUID());
  const contextVol = workspaceSnapshotVolumeName(randomUUID());
  const snapshotId = randomUUID();

  const mapped = mapOpenSandboxCreateInput({
    jobId: randomUUID(),
    attemptId: randomUUID(),
    image: "deepsonar/base@sha256:" + "1".repeat(64),
    network: "restricted",
    gatewayUpstreamUrl: "http://127.0.0.1:3100",
    limits: { cpu: 2, memoryMiB: 2048, pidsLimit: 512 },
    workspaceSnapshotMounts: [
      {
        volumeName: baselineVol,
        snapshotId,
        kind: "source_baseline",
        contentSha256: "c".repeat(64),
        mountPath: WORKSPACE_SNAPSHOT_SOURCE_BASELINE_MOUNT_PATH,
      },
      {
        volumeName: cacheVol,
        snapshotId: randomUUID(),
        kind: "build_and_index_cache",
        contentSha256: "d".repeat(64),
        mountPath: "/workspace/.deepsonar/snapshots/build_and_index_cache",
      },
      {
        volumeName: contextVol,
        snapshotId: randomUUID(),
        kind: "analysis_context",
        contentSha256: "e".repeat(64),
        mountPath: "/workspace/.deepsonar/snapshots/analysis_context",
      },
    ],
  });
  assert.equal(mapped.volumes?.length, 3);
  assert.deepEqual(
    mapped.volumes?.map((vol) => [vol.name, vol.mountPath, vol.readOnly]),
    [
      [baselineVol, WORKSPACE_SNAPSHOT_SOURCE_BASELINE_MOUNT_PATH, true],
      [cacheVol, "/workspace/.deepsonar/snapshots/build_and_index_cache", true],
      [contextVol, "/workspace/.deepsonar/snapshots/analysis_context", true],
    ],
  );

  const runner = new OpenSandboxRunner(
    {
      create: () => {
        throw new Error("should fail closed before client.create");
      },
      destroy: async () => undefined,
      list: async () => [],
      get: async () => {
        throw new Error("unused");
      },
    } as never,
    undefined,
    { kubernetesResources: true },
  );
  await assert.rejects(
    () =>
      runner.provision({
        jobId: randomUUID(),
        attemptId: randomUUID(),
        image: "deepsonar/base@sha256:" + "1".repeat(64),
        network: "restricted",
        workspaceSnapshotMounts: [
          {
            volumeName: baselineVol,
            snapshotId,
            kind: "source_baseline",
            contentSha256: "c".repeat(64),
            mountPath: WORKSPACE_SNAPSHOT_SOURCE_BASELINE_MOUNT_PATH,
          },
        ],
      }),
    /workspace_snapshot_runtime_unsupported/,
  );
});
