import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SHARED_ASSETS_JOB_LABEL, SHARED_ASSETS_VOLUME_LABEL } from "./runtime-shared.js";
import { KubernetesSharedAssetsVolumeManager, readDefaultStorageClass } from "./kubernetes-shared-assets-volume.js";
import {
  OnDemandPublishError,
  OnDemandVolumeAdmissionError,
  initializeOnDemandVolumeLayout,
  onDemandSharedAssetsVolumeName,
} from "./shared-assets-on-demand-volume.js";
import { DEFAULT_SHARED_ASSETS_HELPER_IMAGE, SHARED_ASSETS_GENERATION_LABEL } from "./shared-assets-volume.js";

const jobId = "123e4567-e89b-12d3-a456-426614174000";
const attemptId = "123e4567-e89b-12d3-a456-426614174009";
const generation = "123e4567-e89b-12d3-a456-426614174001";
const versionId = "123e4567-e89b-12d3-a456-426614174011";
const claim = onDemandSharedAssetsVolumeName(generation);
const helperImage = DEFAULT_SHARED_ASSETS_HELPER_IMAGE;

function ownedPvc(overrides?: { jobId?: string; generation?: string; receipt?: string }) {
  const gen = overrides?.generation ?? generation;
  const name = onDemandSharedAssetsVolumeName(gen);
  return JSON.stringify({
    metadata: {
      name,
      labels: {
        [SHARED_ASSETS_VOLUME_LABEL]: "true",
        [SHARED_ASSETS_JOB_LABEL]: overrides?.jobId ?? jobId,
        [SHARED_ASSETS_GENERATION_LABEL]: gen,
        ...(overrides?.receipt ? { "deepsonar.shared_assets.allocation_receipt": overrides.receipt } : {}),
      },
      creationTimestamp: "2026-08-28T00:00:00Z",
    },
    status: { phase: "Bound" },
  });
}

async function sourceFile(content = "fixture\n"): Promise<{ directory: string; sourcePath: string; sha256: string; byteLength: number }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "deepsonar-k8s-assets-unit-"));
  const sourcePath = path.join(directory, "fixture.txt");
  const bytes = Buffer.from(content, "utf8");
  await writeFile(sourcePath, bytes);
  return {
    directory,
    sourcePath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
  };
}

test("Kubernetes shared-assets manager requires an immutable helper digest and kubeconfig", () => {
  assert.throws(
    () => new KubernetesSharedAssetsVolumeManager({ helperImage: "busybox:latest", kubeconfig: "/tmp/kube" }),
    /不可变 OCI 引用/,
  );
  assert.throws(
    () => new KubernetesSharedAssetsVolumeManager({ helperImage }),
    /KUBECONFIG/,
  );
  assert.doesNotThrow(() => new KubernetesSharedAssetsVolumeManager({
    helperImage,
    kubectl: async () => "{}",
  }));
  assert.equal(readDefaultStorageClass({ items: [{ metadata: { name: "local-path" } }] }), "local-path");
});

test("Kubernetes shared-assets manager skips empty PVC for candidate-free jobs and fail-closes when subPath unsupported", async () => {
  const calls: string[][] = [];
  const manager = new KubernetesSharedAssetsVolumeManager({
    helperImage,
    kubectl: async (args) => {
      calls.push(args);
      return "{}";
    },
  });
  const skipped = await manager.prepare({
    jobId,
    attemptId,
    generation,
    candidateCount: 0,
    allocateVolume: async () => assert.fail("无候选时不得签发分配回执"),
    onDemandEnabled: true,
    files: [],
    catalog: { version: 2, assets: [] },
  });
  assert.equal(skipped, null);
  await assert.rejects(manager.prepare({
    jobId, attemptId, generation, candidateCount: 1, onDemandEnabled: true, files: [], catalog: {},
    allocateVolume: async () => "0",
  }), /invalid shared-assets allocation receipt/);
  assert.equal(calls.length, 0);

  const unsupported = new KubernetesSharedAssetsVolumeManager({
    helperImage,
    runtimeSupportsSubPath: false,
    kubectl: async (args) => {
      calls.push(args);
      return "{}";
    },
  });
  await assert.rejects(
    unsupported.prepare({
      jobId,
      attemptId,
      generation,
      candidateCount: 2,
      onDemandEnabled: true,
      files: [],
      catalog: { version: 2, assets: [] },
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "RUNTIME_SUBPATH_UNSUPPORTED",
  );
  assert.equal(calls.length, 0);
});

test("Kubernetes shared-assets manager seeds a generation-isolated PVC with published/ layout, lists and removes it", async () => {
  const calls: string[][] = [];
  const kubectl = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "get" && args[1] === "storageclass") {
      return JSON.stringify({ items: [{ metadata: { name: "local-path" } }] });
    }
    if (args[0] === "get" && args[1] === "pod") {
      return JSON.stringify({ status: { phase: "Running" } });
    }
    if (args[0] === "get" && args[1] === "pvc" && args[2] === claim) {
      return ownedPvc({ receipt: "77" });
    }
    if (args[0] === "get" && args[1] === "pvc" && args.includes("-l")) {
      return JSON.stringify({ items: [JSON.parse(ownedPvc({ receipt: "77" }))] });
    }
    return "{}";
  };
  const manager = new KubernetesSharedAssetsVolumeManager({ helperImage, kubectl });
  const { directory, sourcePath, sha256, byteLength } = await sourceFile();
  try {
    const name = await manager.prepare({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "77",
      candidateCount: 3,
      onDemandEnabled: true,
      files: [{ sourcePath, relativePath: "project/fixture.txt", versionId, sha256, byteLength }],
      catalog: { version: 2, candidate_count: 3, initial_delivered_count: 1 },
    });
    assert.equal(name, claim);
    assert.ok(calls.some((args) => args[0] === "apply"));
    assert.ok(calls.some((args) => args[0] === "cp" && args[2]?.endsWith(":/assets")));
    const listed = await manager.listManaged();
    assert.deepEqual(listed, [{
      volumeName: claim,
      jobId,
      generation,
      allocationReceipt: "77",
      createdAt: "2026-08-28T00:00:00Z",
    }]);
    await manager.removeForJob(jobId, generation, undefined, "77");
    assert.ok(calls.some((args) => args[0] === "delete" && args[1] === "pvc" && args[2] === claim));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Kubernetes shared-assets manager publishes on demand and reconciles read-only without auto-replay", async () => {
  const volumeRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-k8s-pvc-root-"));
  const { directory, sourcePath, sha256, byteLength } = await sourceFile("on-demand-k8s-bytes\n");
  let pvcPresent = true;
  const manager = new KubernetesSharedAssetsVolumeManager({
    helperImage,
    volumeRootResolver: () => volumeRoot,
    kubectl: async (args) => {
      if (args[0] === "get" && args[1] === "pvc" && args[2] === claim) {
        if (!pvcPresent) throw new Error("Error from server (NotFound): persistentvolumeclaims not found");
        return ownedPvc({ receipt: "88" });
      }
      return "{}";
    },
  });
  try {
    await initializeOnDemandVolumeLayout({ volumeRoot, jobId, attemptId, volumeGeneration: generation });
    const published = await manager.publishOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "88",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: byteLength,
      sourcePath,
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(published.status, "published");
    assert.equal(published.newlyPublished, true);
    assert.equal(published.countedBytes, byteLength);
    assert.equal(await readFile(path.join(volumeRoot, "published", "project", "spec.md"), "utf8"), "on-demand-k8s-bytes\n");

    const reconciled = await manager.reconcileOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "88",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: byteLength,
    });
    assert.equal(reconciled.status, "visible_verified");
    assert.equal(reconciled.canSettleDelivered, true);
    assert.equal(reconciled.autoReplayAllowed, false);

    pvcPresent = false;
    const absent = await manager.reconcileOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "88",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: byteLength,
    });
    assert.equal(absent.status, "not_visible");
    if (absent.status === "not_visible") assert.equal(absent.reason, "volume_absent");
    assert.equal(absent.autoReplayAllowed, false);

    await assert.rejects(
      manager.publishOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt: "88",
        versionId,
        relativePath: "project/spec.md",
        expectedSha256: sha256,
        expectedByteLength: byteLength,
        sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_OWNERSHIP_MISMATCH",
    );
  } finally {
    await rm(volumeRoot, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});

test("Kubernetes shared-assets manager refuses a PVC it does not own", async () => {
  const manager = new KubernetesSharedAssetsVolumeManager({
    helperImage,
    kubectl: async (args) => {
      if (args[0] === "get" && args[1] === "pvc") {
        return ownedPvc({ jobId: "99999999-9999-4999-8999-999999999999" });
      }
      return "{}";
    },
  });
  await assert.rejects(() => manager.removeForJob(jobId, generation), /调度器管理卷/);
});

test("Kubernetes prepare 拷贝失败且回滚删除 PVC 也失败时抛出 AggregateError（禁止静默吞掉清理失败）", async () => {
  const copyError = new Error("kubectl cp interrupted");
  const pvcDeleteError = new Error("apiserver refused pvc delete");
  const { directory, sourcePath, sha256, byteLength } = await sourceFile("k8s-fail-bytes\n");
  try {
    let pvcDeleted = false;
    const manager = new KubernetesSharedAssetsVolumeManager({
      helperImage,
      kubectl: async (args) => {
        if (args[0] === "get" && args[1] === "storageclass") {
          return JSON.stringify({ items: [{ metadata: { name: "local-path" } }] });
        }
        if (args[0] === "get" && args[1] === "pod") {
          return JSON.stringify({ status: { phase: "Running" } });
        }
        if (args[0] === "cp") {
          throw copyError;
        }
        if (args[0] === "delete" && args[1] === "pvc" && args[2] === claim) {
          throw pvcDeleteError;
        }
        if (args[0] === "get" && args[1] === "pvc" && args[2] === claim) {
          if (pvcDeleted) throw new Error("Error from server (NotFound): persistentvolumeclaims not found");
          return ownedPvc({ receipt: "91" });
        }
        return "{}";
      },
    });
    const phases: string[] = [];
    await assert.rejects(
      manager.prepare({
        jobId,
        attemptId,
        generation,
        allocationReceipt: "91",
        candidateCount: 1,
        onDemandEnabled: true,
        files: [{ sourcePath, relativePath: "project/fixture.txt", versionId, sha256, byteLength }],
        catalog: { version: 2, candidate_count: 1, initial_delivered_count: 1 },
        onProgress: (phase) => { phases.push(phase); },
      }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError, "PVC 清理失败必须以 AggregateError 向上暴露");
        assert.equal(error.cause, copyError);
        assert.deepEqual(error.errors, [copyError, pvcDeleteError]);
        return true;
      },
    );
    assert.deepEqual(phases, ["copy_started"]);

    // 对照：若回滚删除 PVC 真正成功，prepare 抛出原始 copyError，且只读对账可权威证实 volume_absent。
    const cleanManager = new KubernetesSharedAssetsVolumeManager({
      helperImage,
      kubectl: async (args) => {
        if (args[0] === "get" && args[1] === "storageclass") {
          return JSON.stringify({ items: [{ metadata: { name: "local-path" } }] });
        }
        if (args[0] === "get" && args[1] === "pod") {
          return JSON.stringify({ status: { phase: "Running" } });
        }
        if (args[0] === "cp") {
          throw copyError;
        }
        if (args[0] === "delete" && args[1] === "pvc" && args[2] === claim) {
          pvcDeleted = true;
          return `persistentvolumeclaim/${claim} deleted`;
        }
        if (args[0] === "get" && args[1] === "pvc" && args[2] === claim) {
          if (pvcDeleted) throw new Error("Error from server (NotFound): persistentvolumeclaims not found");
          return ownedPvc({ receipt: "91" });
        }
        return "{}";
      },
    });
    await assert.rejects(
      cleanManager.prepare({
        jobId,
        attemptId,
        generation,
        allocationReceipt: "91",
        candidateCount: 1,
        onDemandEnabled: true,
        files: [{ sourcePath, relativePath: "project/fixture.txt", versionId, sha256, byteLength }],
        catalog: { version: 2, candidate_count: 1, initial_delivered_count: 1 },
      }),
      (error: unknown) => error === copyError,
    );
    const reconciled = await cleanManager.reconcileOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "91",
      versionId,
      relativePath: "project/fixture.txt",
      expectedSha256: sha256,
      expectedByteLength: byteLength,
    });
    assert.equal(reconciled.status, "not_visible");
    if (reconciled.status === "not_visible") assert.equal(reconciled.reason, "volume_absent");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
