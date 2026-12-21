import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SHARED_ASSETS_JOB_LABEL,
  SHARED_ASSETS_MOUNT_PATH,
  SHARED_ASSETS_VOLUME_LABEL,
} from "./runtime-shared.js";
import { SHARED_ASSETS_GENERATION_LABEL } from "./shared-assets-volume.js";
import {
  OnDemandPublishError,
  OnDemandVolumeAdmissionError,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  SHARED_ASSETS_STAGING_SUBDIR,
  assertDockerOnDemandContainerMount,
  assertDockerOnDemandVolumeOwnership,
  assertIsolatedOnDemandVolumeLayout,
  assertKubernetesOnDemandPodMount,
  assertNoOnDemandPathPrefixConflict,
  assertSafeOnDemandAssetRelativePath,
  buildDockerOnDemandMountSpec,
  buildKubernetesOnDemandMountSpec,
  evaluateOnDemandVolumeNeed,
  initializeOnDemandVolumeLayout,
  onDemandSharedAssetsVolumeName,
  publishFrozenAssetOnce,
  publishFrozenAssetOnceWithHooksForTests,
  reconcilePendingPublish,
  resolveOnDemandVolumeLayout,
  verifyOnDemandVolumeLayoutOnDisk,
  type PrePublishDenialReason,
} from "./shared-assets-on-demand-volume.js";

const JOB_ID = "123e4567-e89b-12d3-a456-426614174000";
const OTHER_JOB_ID = "223e4567-e89b-12d3-a456-426614174000";
const ATTEMPT_ID = "attempt-001";
const OTHER_ATTEMPT_ID = "attempt-002";
const GEN_1 = "123e4567-e89b-12d3-a456-426614174001";
const GEN_2 = "123e4567-e89b-12d3-a456-426614174002";
const VOL_NAME_1 = onDemandSharedAssetsVolumeName(GEN_1);

function sha256Hex(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-on-demand-vol-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withInitializedVolume(
  run: (ctx: { root: string; publishedDir: string; stagingDir: string; outsideDir: string }) => Promise<void>,
  overrides?: { jobId?: string; attemptId?: string; volumeGeneration?: string },
): Promise<void> {
  await withTempDir(async (baseDir) => {
    const root = path.join(baseDir, "volume-root");
    const outsideDir = path.join(baseDir, "outside");
    await mkdir(outsideDir, { recursive: true });
    const layout = await initializeOnDemandVolumeLayout({
      volumeRoot: root,
      jobId: overrides?.jobId ?? JOB_ID,
      attemptId: overrides?.attemptId ?? ATTEMPT_ID,
      volumeGeneration: overrides?.volumeGeneration ?? GEN_1,
    });
    await run({
      root: layout.volumeRoot,
      publishedDir: layout.publishedDir,
      stagingDir: layout.stagingDir,
      outsideDir,
    });
  });
}

test("发布子树与宿主暂存区隔离声明式校验：拒绝暴露卷根与 published/.staging 冒充隔离", () => {
  const volumeRoot = path.resolve("/var/lib/deepsonar/volumes/gen-1");
  const layout = resolveOnDemandVolumeLayout(volumeRoot);
  assert.equal(layout.publishedDir, path.join(volumeRoot, SHARED_ASSETS_PUBLISHED_SUBDIR));
  assert.equal(layout.stagingDir, path.join(volumeRoot, SHARED_ASSETS_STAGING_SUBDIR));

  assert.doesNotThrow(() => assertIsolatedOnDemandVolumeLayout({
    volumeRoot,
    guestMountSource: layout.publishedDir,
    stagingDir: layout.stagingDir,
  }));

  // 关键反例 1：直接暴露整个卷根
  assert.throws(
    () => assertIsolatedOnDemandVolumeLayout({
      volumeRoot,
      guestMountSource: volumeRoot,
      stagingDir: layout.stagingDir,
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );

  // 关键反例 2：挂载卷根的上级目录
  assert.throws(
    () => assertIsolatedOnDemandVolumeLayout({
      volumeRoot,
      guestMountSource: path.dirname(volumeRoot),
      stagingDir: layout.stagingDir,
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );

  // 关键反例 3：在发布子树内放置隐藏目录 .staging 冒充不可见
  assert.throws(
    () => assertIsolatedOnDemandVolumeLayout({
      volumeRoot,
      guestMountSource: layout.publishedDir,
      stagingDir: path.join(layout.publishedDir, ".staging"),
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "STAGING_INSIDE_GUEST_MOUNT",
  );

  // 关键反例 4：暂存区脱离卷根（无法保证同文件系统硬链接）
  assert.throws(
    () => assertIsolatedOnDemandVolumeLayout({
      volumeRoot,
      guestMountSource: layout.publishedDir,
      stagingDir: path.resolve("/tmp/unrelated-staging"),
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "STAGING_OUTSIDE_VOLUME_ROOT",
  );
});

test("磁盘布局核验拒绝符号链接目录、缺失目录以及 published/.staging 隐藏目录", async () => {
  await withTempDir(async (baseDir) => {
    const uninitialized = path.join(baseDir, "empty-root");
    await mkdir(uninitialized, { recursive: true });
    await assert.rejects(
      verifyOnDemandVolumeLayoutOnDisk(uninitialized),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_LAYOUT_INVALID",
    );

    // 存在 published/.staging 必须 fail closed
    const badHiddenRoot = path.join(baseDir, "hidden-staging-root");
    await initializeOnDemandVolumeLayout({
      volumeRoot: badHiddenRoot,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
    });
    await mkdir(path.join(badHiddenRoot, "published", ".staging"), { recursive: true });
    await assert.rejects(
      verifyOnDemandVolumeLayoutOnDisk(badHiddenRoot),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "STAGING_INSIDE_GUEST_MOUNT",
    );

    // published 或 staging 为符号链接必须 fail closed
    const symlinkRoot = path.join(baseDir, "symlink-root");
    const targetDir = path.join(baseDir, "real-target");
    await mkdir(symlinkRoot, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await symlink(targetDir, path.join(symlinkRoot, "published"));
    await mkdir(path.join(symlinkRoot, "staging"));
    await assert.rejects(
      verifyOnDemandVolumeLayoutOnDisk(symlinkRoot),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_LAYOUT_INVALID",
    );
  });
});

test("无候选作业不创建空卷；有候选但零初始文件且启用按需交付时必须建卷", () => {
  assert.deepEqual(
    evaluateOnDemandVolumeNeed({ candidateCount: 0, initialFileCount: 0, onDemandEnabled: true }),
    { createVolume: false, reason: "no_candidates" },
  );
  assert.deepEqual(
    evaluateOnDemandVolumeNeed({ candidateCount: 3, initialFileCount: 0, onDemandEnabled: true }),
    { createVolume: true, reason: "on_demand_candidates" },
  );
  assert.deepEqual(
    evaluateOnDemandVolumeNeed({ candidateCount: 3, initialFileCount: 0, onDemandEnabled: false }),
    { createVolume: false, reason: "no_files_and_on_demand_disabled" },
  );
  assert.deepEqual(
    evaluateOnDemandVolumeNeed({ candidateCount: 3, initialFileCount: 1, onDemandEnabled: false }),
    { createVolume: true, reason: "initial_files_only" },
  );
  assert.throws(
    () => evaluateOnDemandVolumeNeed({ candidateCount: -1, onDemandEnabled: true }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "INVALID_ADMISSION_INPUT",
  );
  assert.throws(
    () => evaluateOnDemandVolumeNeed({ candidateCount: 1, initialFileCount: 2, onDemandEnabled: true }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "INVALID_ADMISSION_INPUT",
  );
});

test("Docker 发布子树挂载规范构造与准入校验：无候选返回 null，暴露卷根或不支持 subpath 时 fail closed", () => {
  // 无候选绝不建空卷
  assert.equal(
    buildDockerOnDemandMountSpec({
      jobId: JOB_ID,
      volumeGeneration: GEN_1,
      candidateCount: 0,
      onDemandEnabled: true,
      strategy: { kind: "whole_volume", volumeName: VOL_NAME_1 },
    }),
    null,
  );

  // 整卷挂载一律 fail closed
  assert.throws(
    () => buildDockerOnDemandMountSpec({
      jobId: JOB_ID,
      volumeGeneration: GEN_1,
      candidateCount: 2,
      onDemandEnabled: true,
      strategy: { kind: "whole_volume", volumeName: VOL_NAME_1 },
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );

  // daemon 未证实支持 volume-subpath 时 fail closed
  assert.throws(
    () => buildDockerOnDemandMountSpec({
      jobId: JOB_ID,
      volumeGeneration: GEN_1,
      candidateCount: 2,
      onDemandEnabled: true,
      strategy: { kind: "volume_subpath", volumeName: VOL_NAME_1, daemonSupportsVolumeSubpath: false },
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "RUNTIME_SUBPATH_UNSUPPORTED",
  );

  // volume_subpath 合法构造与容器 inspect 校验
  const volSpec = buildDockerOnDemandMountSpec({
    jobId: JOB_ID,
    volumeGeneration: GEN_1,
    candidateCount: 2,
    initialFileCount: 0,
    onDemandEnabled: true,
    strategy: { kind: "volume_subpath", volumeName: VOL_NAME_1, daemonSupportsVolumeSubpath: true },
  });
  assert.ok(volSpec && volSpec.kind === "volume_subpath");
  assert.equal(volSpec.readOnly, true);
  assert.equal(volSpec.subpath, "published");
  assert.equal(
    volSpec.mountArg,
    `type=volume,source=${VOL_NAME_1},target=${SHARED_ASSETS_MOUNT_PATH},readonly,volume-subpath=published`,
  );

  assert.doesNotThrow(() => assertDockerOnDemandContainerMount(
    {
      Mounts: [{
        Type: "volume",
        Name: VOL_NAME_1,
        Destination: SHARED_ASSETS_MOUNT_PATH,
        RW: false,
        Subpath: "published",
      }],
    },
    { kind: "volume_subpath", volumeName: VOL_NAME_1 },
  ));

  // inspect 缺少 Subpath（旧整卷挂载）必须 fail closed（即使 Source 路径含 /published 后缀也不得猜测放行）
  assert.throws(
    () => assertDockerOnDemandContainerMount(
      {
        Mounts: [{
          Type: "volume",
          Name: VOL_NAME_1,
          Source: `/var/lib/docker/volumes/${VOL_NAME_1}/_data/published`,
          Destination: SHARED_ASSETS_MOUNT_PATH,
          RW: false,
        }],
      },
      { kind: "volume_subpath", volumeName: VOL_NAME_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );

  // Docker Engine 26+/27+ 真实 inspect：顶层 Mounts[] 无 Subpath，仅 HostConfig.Mounts[] 精确唯一匹配时放行
  const docker26TopMount = {
    Type: "volume",
    Name: VOL_NAME_1,
    Source: `/var/lib/docker/volumes/${VOL_NAME_1}/_data/published`,
    Destination: SHARED_ASSETS_MOUNT_PATH,
    Driver: "local",
    RW: false,
  };
  assert.doesNotThrow(() => assertDockerOnDemandContainerMount(
    {
      Mounts: [docker26TopMount],
      HostConfig: {
        Mounts: [
          { Type: "bind", Source: "/tmp/other-workspace", Target: "/workspace", ReadOnly: false },
          {
            Type: "volume",
            Source: VOL_NAME_1,
            Target: SHARED_ASSETS_MOUNT_PATH,
            ReadOnly: true,
            VolumeOptions: { Subpath: "published" },
          },
        ],
      },
    },
    { kind: "volume_subpath", volumeName: VOL_NAME_1 },
  ));

  // Docker 26+ HostConfig.Mounts 反例：缺 Subpath / 非只读 / 源卷名不符 / 多条冲突一律 fail closed 抛 VOLUME_ROOT_EXPOSED
  for (const badHostMounts of [
    [{ Type: "volume", Source: VOL_NAME_1, Target: SHARED_ASSETS_MOUNT_PATH, ReadOnly: true }],
    [{ Type: "volume", Source: VOL_NAME_1, Target: SHARED_ASSETS_MOUNT_PATH, ReadOnly: false, VolumeOptions: { Subpath: "published" } }],
    [{ Type: "volume", Source: onDemandSharedAssetsVolumeName(GEN_2), Target: SHARED_ASSETS_MOUNT_PATH, ReadOnly: true, VolumeOptions: { Subpath: "published" } }],
    [
      { Type: "volume", Source: VOL_NAME_1, Target: SHARED_ASSETS_MOUNT_PATH, ReadOnly: true, VolumeOptions: { Subpath: "published" } },
      { Type: "volume", Source: VOL_NAME_1, Target: "/tmp/extra-mount", ReadOnly: true },
    ],
  ]) {
    assert.throws(
      () => assertDockerOnDemandContainerMount(
        { Mounts: [docker26TopMount], HostConfig: { Mounts: badHostMounts } },
        { kind: "volume_subpath", volumeName: VOL_NAME_1 },
      ),
      (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
    );
  }
  // HostConfig.Mounts 子路径非法（如 staging）必抛 INVALID_PUBLISHED_SUBPATH
  assert.throws(
    () => assertDockerOnDemandContainerMount(
      {
        Mounts: [docker26TopMount],
        HostConfig: {
          Mounts: [{
            Type: "volume",
            Source: VOL_NAME_1,
            Target: SHARED_ASSETS_MOUNT_PATH,
            ReadOnly: true,
            VolumeOptions: { Subpath: "staging" },
          }],
        },
      },
      { kind: "volume_subpath", volumeName: VOL_NAME_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "INVALID_PUBLISHED_SUBPATH",
  );

  // inspect 可写挂载（RW=true）或额外挂载同一卷必须 fail closed
  assert.throws(
    () => assertDockerOnDemandContainerMount(
      { Mounts: [{ Type: "volume", Name: VOL_NAME_1, Destination: SHARED_ASSETS_MOUNT_PATH, RW: true, Subpath: "published" }] },
      { kind: "volume_subpath", volumeName: VOL_NAME_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "GUEST_MOUNT_NOT_READONLY",
  );
  assert.throws(
    () => assertDockerOnDemandContainerMount(
      {
        Mounts: [
          { Type: "volume", Name: VOL_NAME_1, Destination: SHARED_ASSETS_MOUNT_PATH, RW: false, Subpath: "published" },
          { Type: "volume", Name: VOL_NAME_1, Destination: "/tmp/leak", RW: false },
        ],
      },
      { kind: "volume_subpath", volumeName: VOL_NAME_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );

  // bind_published_subtree 合法构造与容器 inspect 防泄漏校验
  const bindRoot = path.resolve("/var/lib/deepsonar/shared-assets/gen-1");
  const bindSpec = buildDockerOnDemandMountSpec({
    jobId: JOB_ID,
    volumeGeneration: GEN_1,
    candidateCount: 1,
    onDemandEnabled: true,
    strategy: { kind: "bind_published_subtree", volumeRoot: bindRoot },
  });
  assert.ok(bindSpec && bindSpec.kind === "bind_published_subtree");
  assert.equal(bindSpec.source, path.join(bindRoot, "published"));

  assert.doesNotThrow(() => assertDockerOnDemandContainerMount(
    {
      Mounts: [{
        Type: "bind",
        Source: path.join(bindRoot, "published"),
        Destination: SHARED_ASSETS_MOUNT_PATH,
        RW: false,
      }],
    },
    { kind: "bind_published_subtree", volumeRoot: bindRoot },
  ));

  // bind 挂载误暴露整个卷根或额外挂载暴露 staging 必须 fail closed
  assert.throws(
    () => assertDockerOnDemandContainerMount(
      { Mounts: [{ Type: "bind", Source: bindRoot, Destination: SHARED_ASSETS_MOUNT_PATH, RW: false }] },
      { kind: "bind_published_subtree", volumeRoot: bindRoot },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );
  assert.throws(
    () => assertDockerOnDemandContainerMount(
      {
        Mounts: [
          { Type: "bind", Source: path.join(bindRoot, "published"), Destination: SHARED_ASSETS_MOUNT_PATH, RW: false },
          { Type: "bind", Source: path.join(bindRoot, "staging"), Destination: "/tmp/staging", RW: false },
        ],
      },
      { kind: "bind_published_subtree", volumeRoot: bindRoot },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "STAGING_INSIDE_GUEST_MOUNT",
  );

  // 卷归属与代际标签校验
  assert.doesNotThrow(() => assertDockerOnDemandVolumeOwnership(
    {
      Name: VOL_NAME_1,
      Driver: "local",
      Scope: "local",
      Labels: {
        [SHARED_ASSETS_VOLUME_LABEL]: "true",
        [SHARED_ASSETS_JOB_LABEL]: JOB_ID,
        [SHARED_ASSETS_GENERATION_LABEL]: GEN_1,
      },
    },
    { jobId: JOB_ID, volumeGeneration: GEN_1 },
  ));
  assert.throws(
    () => assertDockerOnDemandVolumeOwnership(
      {
        Name: VOL_NAME_1,
        Driver: "local",
        Scope: "local",
        Labels: {
          [SHARED_ASSETS_VOLUME_LABEL]: "true",
          [SHARED_ASSETS_JOB_LABEL]: JOB_ID,
          [SHARED_ASSETS_GENERATION_LABEL]: GEN_2,
        },
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_OWNERSHIP_INVALID",
  );
});

test("Kubernetes subPath=published + readOnly=true 挂载规范构造与准入 fail-closed", () => {
  // 无候选作业不创建空 PVC
  assert.equal(
    buildKubernetesOnDemandMountSpec({
      jobId: JOB_ID,
      volumeGeneration: GEN_1,
      candidateCount: 0,
      onDemandEnabled: true,
      runtimeSupportsSubPath: false,
    }),
    null,
  );

  // 执行端未证实支持 subPath 时 fail closed
  assert.throws(
    () => buildKubernetesOnDemandMountSpec({
      jobId: JOB_ID,
      volumeGeneration: GEN_1,
      candidateCount: 2,
      onDemandEnabled: true,
      runtimeSupportsSubPath: false,
    }),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "RUNTIME_SUBPATH_UNSUPPORTED",
  );

  // 合法构造
  const spec = buildKubernetesOnDemandMountSpec({
    jobId: JOB_ID,
    volumeGeneration: GEN_1,
    candidateCount: 2,
    initialFileCount: 0,
    onDemandEnabled: true,
    runtimeSupportsSubPath: true,
  });
  assert.ok(spec);
  assert.equal(spec.volume.persistentVolumeClaim.claimName, VOL_NAME_1);
  assert.equal(spec.volume.persistentVolumeClaim.readOnly, true);
  assert.equal(spec.volumeMount.mountPath, SHARED_ASSETS_MOUNT_PATH);
  assert.equal(spec.volumeMount.subPath, "published");
  assert.equal(spec.volumeMount.readOnly, true);

  const validPvc = {
    metadata: {
      name: VOL_NAME_1,
      labels: spec.pvcLabels,
    },
  };
  assert.doesNotThrow(() => assertKubernetesOnDemandPodMount(
    { volumes: [spec.volume], volumeMounts: [spec.volumeMount], pvc: validPvc },
    { jobId: JOB_ID, volumeGeneration: GEN_1 },
  ));

  // 缺少 subPath（暴露整个 PVC 卷根）必须 fail closed
  assert.throws(
    () => assertKubernetesOnDemandPodMount(
      {
        volumes: [spec.volume],
        volumeMounts: [{ name: spec.volume.name, mountPath: SHARED_ASSETS_MOUNT_PATH, readOnly: true }],
        pvc: validPvc,
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );

  // subPath 为 staging 或使用 subPathExpr 必须 fail closed
  assert.throws(
    () => assertKubernetesOnDemandPodMount(
      {
        volumes: [spec.volume],
        volumeMounts: [{ ...spec.volumeMount, subPath: "staging" }],
        pvc: validPvc,
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "INVALID_PUBLISHED_SUBPATH",
  );
  assert.throws(
    () => assertKubernetesOnDemandPodMount(
      {
        volumes: [spec.volume],
        volumeMounts: [{ ...spec.volumeMount, subPathExpr: "$(ASSET_SUBDIR)" }],
        pvc: validPvc,
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "INVALID_PUBLISHED_SUBPATH",
  );

  // PVC 或 VolumeMount 非只读、额外挂载同一 PVC、或 PVC 归属不匹配必须 fail closed
  assert.throws(
    () => assertKubernetesOnDemandPodMount(
      {
        volumes: [{ name: spec.volume.name, persistentVolumeClaim: { claimName: VOL_NAME_1, readOnly: false } }],
        volumeMounts: [spec.volumeMount],
        pvc: validPvc,
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "GUEST_MOUNT_NOT_READONLY",
  );
  assert.throws(
    () => assertKubernetesOnDemandPodMount(
      {
        volumes: [spec.volume],
        volumeMounts: [
          spec.volumeMount,
          { name: spec.volume.name, mountPath: "/tmp/raw-pvc", readOnly: true },
        ],
        pvc: validPvc,
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_ROOT_EXPOSED",
  );
  assert.throws(
    () => assertKubernetesOnDemandPodMount(
      {
        volumes: [spec.volume],
        volumeMounts: [spec.volumeMount],
        pvc: {
          metadata: {
            name: VOL_NAME_1,
            labels: { ...spec.pvcLabels, [SHARED_ASSETS_JOB_LABEL]: OTHER_JOB_ID },
          },
        },
      },
      { jobId: JOB_ID, volumeGeneration: GEN_1 },
    ),
    (error: unknown) => error instanceof OnDemandVolumeAdmissionError && error.code === "VOLUME_OWNERSHIP_INVALID",
  );
});

test("正常首次原子发布：先写 staging 并核验后进临界区，仅以硬链接曝光且绝不使用 rename", async () => {
  // 静态契约断言：实现代码（去除注释后）绝不导入或调用可覆盖目标的 rename/renameSync。
  const implPath = fileURLToPath(new URL("./shared-assets-on-demand-volume.ts", import.meta.url));
  const implSource = await readFile(implPath, "utf8");
  const implCodeOnly = implSource
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\/\/[^\n]*/gu, "");
  assert.equal(/\brename(?:Sync)?\b/u.test(implCodeOnly), false, "不可覆盖发布原语代码绝不得引用或调用 rename/renameSync");

  await withInitializedVolume(async ({ root, publishedDir, stagingDir, outsideDir }) => {
    const payload = Buffer.from("{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Orders\"}}\n", "utf8");
    const digest = sha256Hex(payload);
    let sawStagedTempDuringCriticalSection = false;
    let publishedWasEmptyDuringCriticalSection = false;

    const first = await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-003",
      relativePath: "project/api/orders.openapi.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
      source: { kind: "bytes", content: payload },
      verifyBeforePublish: async (ctx) => {
        assert.equal(ctx.volumeGeneration, GEN_1);
        assert.equal(ctx.expectedSha256, digest);
        const stagingEntries = await readdir(stagingDir);
        const publishedEntries = await readdir(publishedDir);
        sawStagedTempDuringCriticalSection = stagingEntries.some((entry) => entry.endsWith(".part"));
        publishedWasEmptyDuringCriticalSection = publishedEntries.length === 0;
        return { ok: true, observedGeneration: GEN_1 };
      },
    });

    assert.equal(sawStagedTempDuringCriticalSection, true, "进入临界区前必须已在宿主私有 staging 完成写入与校验");
    assert.equal(publishedWasEmptyDuringCriticalSection, true, "进入临界区前发布子树必须对来宾完全零残留");
    assert.equal(first.status, "published");
    assert.equal(first.newlyPublished, true);
    assert.equal(first.countedBytes, payload.byteLength);
    assert.equal(first.guestReadPath, `${SHARED_ASSETS_MOUNT_PATH}/project/api/orders.openapi.json`);
    assert.deepEqual(await readFile(first.publishedPath), payload);
    assert.deepEqual(await readdir(stagingDir), [], "发布完成后 staging/ 必须清理本次独占暂存文件");

    if (process.platform !== "win32") {
      const targetStat = await stat(first.publishedPath);
      assert.equal(targetStat.mode & 0o777, 0o444, "POSIX 下已发布文件权限应为只读 0o444");
    }

    // 文件来源（kind: "file"）与 0 字节空文件均可正常发布
    const sourceFile = path.join(outsideDir, "blob.bin");
    const filePayload = Buffer.from("binary-chunk-1234567890", "utf8");
    await writeFile(sourceFile, filePayload);
    const second = await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-file-1",
      relativePath: "platform/docs/guide.bin",
      expectedSha256: sha256Hex(filePayload),
      expectedByteLength: filePayload.byteLength,
      source: { kind: "file", sourcePath: sourceFile },
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(second.status, "published");
    assert.deepEqual(await readFile(second.publishedPath), filePayload);

    const emptyDigest = sha256Hex(Buffer.alloc(0));
    const emptyResult = await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-empty-1",
      relativePath: "project/empty.txt",
      expectedSha256: emptyDigest,
      expectedByteLength: 0,
      source: { kind: "bytes", content: new Uint8Array(0) },
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(emptyResult.status, "published");
    assert.equal(emptyResult.countedBytes, 0);
    assert.deepEqual(await readdir(stagingDir), []);
  });
});

test("硬链接不可覆盖、同版本幂等不重计（含并发）与异内容/异版本冲突 fail-closed", async () => {
  await withInitializedVolume(async ({ root, stagingDir }) => {
    const payloadA = Buffer.from("frozen-v3-content\n", "utf8");
    const shaA = sha256Hex(payloadA);
    const payloadB = Buffer.from("tampered-v4-content\n", "utf8");
    const shaB = sha256Hex(payloadB);

    // 并发 6 次交付同一 Attempt 的同一版本：仅 1 次首次曝光计字节，其余幂等不重计
    const concurrentResults = await Promise.all(
      Array.from({ length: 6 }, () => publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-3",
        relativePath: "project/spec.yaml",
        expectedSha256: shaA,
        expectedByteLength: payloadA.byteLength,
        source: { kind: "bytes", content: payloadA },
        verifyBeforePublish: () => ({ ok: true }),
      })),
    );
    const newlyPublished = concurrentResults.filter((item) => item.newlyPublished);
    const alreadyPublished = concurrentResults.filter((item) => !item.newlyPublished);
    assert.equal(newlyPublished.length, 1);
    assert.equal(alreadyPublished.length, 5);
    assert.equal(
      concurrentResults.reduce((sum, item) => sum + item.countedBytes, 0),
      payloadA.byteLength,
      "并发重复交付总计费字节必须严格等于单份文件大小",
    );

    const publishedPath = newlyPublished[0]!.publishedPath;
    const originalInode = (await stat(publishedPath)).ino;

    // 顺序重复交付：幂等返回 already_published，inode 不变，计字节为 0
    const repeat = await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-3",
      relativePath: "project/spec.yaml",
      expectedSha256: shaA,
      expectedByteLength: payloadA.byteLength,
      source: { kind: "bytes", content: payloadA },
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(repeat.status, "already_published");
    assert.equal(repeat.newlyPublished, false);
    assert.equal(repeat.countedBytes, 0);
    assert.equal((await stat(publishedPath)).ino, originalInode);

    // 异内容冲突：fail closed 拒绝，绝不覆盖既有文件
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-4",
        relativePath: "project/spec.yaml",
        expectedSha256: shaB,
        expectedByteLength: payloadB.byteLength,
        source: { kind: "bytes", content: payloadB },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError
        && (error.code === "TARGET_CONTENT_CONFLICT" || error.code === "TARGET_VERSION_CONFLICT"),
    );
    assert.equal((await stat(publishedPath)).ino, originalInode);
    assert.deepEqual(await readFile(publishedPath), payloadA);

    // 同内容但异 versionId 冲突：fail closed 拒绝，绝不静默复用
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-999-different",
        relativePath: "project/spec.yaml",
        expectedSha256: shaA,
        expectedByteLength: payloadA.byteLength,
        source: { kind: "bytes", content: payloadA },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_VERSION_CONFLICT",
    );
    assert.equal((await stat(publishedPath)).ino, originalInode);
    assert.deepEqual(await readdir(stagingDir), []);
  });

  // 目标路径预先存在异内容文件且无宿主原始归属时，直接 fail closed 拒绝，绝不覆盖且不写任何归属记录
  await withInitializedVolume(async ({ root, publishedDir, stagingDir }) => {
    const layout = resolveOnDemandVolumeLayout(root);
    const existingContent = Buffer.from("seeded-initial-v1", "utf8");
    const targetPath = path.join(publishedDir, "initial.txt");
    await writeFile(targetPath, existingContent);
    const originalInode = (await stat(targetPath)).ino;

    const conflicting = Buffer.from("conflicting-v2", "utf8");
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-2",
        relativePath: "initial.txt",
        expectedSha256: sha256Hex(conflicting),
        expectedByteLength: conflicting.byteLength,
        source: { kind: "bytes", content: conflicting },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_PROVENANCE_UNVERIFIED",
    );
    assert.equal((await stat(targetPath)).ino, originalInode);
    assert.deepEqual(await readFile(targetPath), existingContent);
    assert.deepEqual(await readdir(layout.claimsDir), []);
    assert.deepEqual(await readdir(layout.attemptsDir), []);
    assert.deepEqual(await readdir(layout.deliveredDir), []);
    assert.deepEqual(await readdir(stagingDir), []);
  });
});

test("SHA-256 或字节长度不符、源文件异常时在进临界区前拒绝且无半成品残留", async () => {
  await withInitializedVolume(async ({ root, publishedDir, stagingDir, outsideDir }) => {
    let criticalSectionCalls = 0;
    const payload = Buffer.from("real-bytes-12345", "utf8");
    const realSha = sha256Hex(payload);
    const wrongSha = sha256Hex(Buffer.from("other-bytes-1234", "utf8"));

    // 长度不符（bytes 来源）
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-len",
        relativePath: "project/bad-len.txt",
        expectedSha256: realSha,
        expectedByteLength: payload.byteLength + 1,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => {
          criticalSectionCalls += 1;
          return { ok: true };
        },
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "BYTE_LENGTH_MISMATCH",
    );

    // 长度超限（file 来源）
    const oversizedFile = path.join(outsideDir, "oversized.bin");
    await writeFile(oversizedFile, Buffer.alloc(128, 0x61));
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-over",
        relativePath: "project/oversized.bin",
        expectedSha256: sha256Hex(Buffer.alloc(64, 0x61)),
        expectedByteLength: 64,
        source: { kind: "file", sourcePath: oversizedFile },
        verifyBeforePublish: () => {
          criticalSectionCalls += 1;
          return { ok: true };
        },
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "BYTE_LENGTH_MISMATCH",
    );

    // 长度一致但 SHA-256 摘要不符
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-sha",
        relativePath: "project/bad-sha.txt",
        expectedSha256: wrongSha,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => {
          criticalSectionCalls += 1;
          return { ok: true };
        },
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "SHA256_MISMATCH",
    );

    // 源文件为符号链接必须拒绝
    const realSource = path.join(outsideDir, "real.txt");
    const linkSource = path.join(outsideDir, "link.txt");
    await writeFile(realSource, payload);
    await symlink(realSource, linkSource);
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-link-src",
        relativePath: "project/from-link.txt",
        expectedSha256: realSha,
        expectedByteLength: payload.byteLength,
        source: { kind: "file", sourcePath: linkSource },
        verifyBeforePublish: () => {
          criticalSectionCalls += 1;
          return { ok: true };
        },
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "SOURCE_INVALID",
    );

    assert.equal(criticalSectionCalls, 0, "暂存与摘要校验失败时不得进入发布临界区");
    assert.deepEqual(await readdir(stagingDir), [], "任何失败都必须清理 staging/ 暂存文件");
    assert.deepEqual(await readdir(publishedDir), [], "published/ 不得出现半成品文件或空目录");
  });
});

test("路径穿越、控制字符、符号链接穿透与既有文件/目录前缀冲突严格拒绝", async () => {
  for (const invalidPath of [
    "",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "../escape.txt",
    "project/../escape.txt",
    "project/./file.txt",
    "project//file.txt",
    "project/dir/",
    "project\\nested.txt",
    "project/null\0byte.txt",
    "project/line\nbreak.txt",
    "catalog.json",
    "a".repeat(321),
    `project/${"b".repeat(256)}`,
  ]) {
    assert.throws(
      () => assertSafeOnDemandAssetRelativePath(invalidPath),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "INVALID_RELATIVE_PATH",
      `非法路径 ${JSON.stringify(invalidPath)} 必须被拒绝`,
    );
  }

  assert.throws(
    () => assertNoOnDemandPathPrefixConflict(["a/b.json", "a/b.json/c.csv"]),
    (error: unknown) => error instanceof OnDemandPublishError && error.code === "PATH_PREFIX_CONFLICT",
  );
  assert.throws(
    () => assertNoOnDemandPathPrefixConflict(["a/b.json/c.csv", "a/b.json"]),
    (error: unknown) => error instanceof OnDemandPublishError && error.code === "PATH_PREFIX_CONFLICT",
  );

  await withInitializedVolume(async ({ root, publishedDir, stagingDir, outsideDir }) => {
    const bytes = Buffer.from("content", "utf8");
    const digest = sha256Hex(bytes);

    // 符号链接目录穿透拒绝
    await symlink(outsideDir, path.join(publishedDir, "escaped"));
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-sym-dir",
        relativePath: "escaped/pwned.txt",
        expectedSha256: digest,
        expectedByteLength: bytes.byteLength,
        source: { kind: "bytes", content: bytes },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "SYMLINK_TRAVERSAL_REJECTED",
    );
    assert.deepEqual(await readdir(outsideDir), [], "符号链接穿透绝不得向卷外目录写入文件");

    // 目标文件本身为符号链接拒绝
    await mkdir(path.join(publishedDir, "symfile"), { recursive: true });
    await symlink(path.join(outsideDir, "outside.txt"), path.join(publishedDir, "symfile", "target.txt"));
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-sym-file",
        relativePath: "symfile/target.txt",
        expectedSha256: digest,
        expectedByteLength: bytes.byteLength,
        source: { kind: "bytes", content: bytes },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "SYMLINK_TRAVERSAL_REJECTED",
    );

    // 既有文件前缀冲突：先发布 a/b.json，再发布 a/b.json/c.csv
    await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-prefix-1",
      relativePath: "a/b.json",
      expectedSha256: digest,
      expectedByteLength: bytes.byteLength,
      source: { kind: "bytes", content: bytes },
      verifyBeforePublish: () => ({ ok: true }),
    });
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-prefix-2",
        relativePath: "a/b.json/c.csv",
        expectedSha256: digest,
        expectedByteLength: bytes.byteLength,
        source: { kind: "bytes", content: bytes },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "PATH_PREFIX_CONFLICT",
    );

    // 反向目录前缀冲突：先发布 d/e.json/c.csv，再发布 d/e.json
    await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-prefix-3",
      relativePath: "d/e.json/c.csv",
      expectedSha256: digest,
      expectedByteLength: bytes.byteLength,
      source: { kind: "bytes", content: bytes },
      verifyBeforePublish: () => ({ ok: true }),
    });
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-prefix-4",
        relativePath: "d/e.json",
        expectedSha256: digest,
        expectedByteLength: bytes.byteLength,
        source: { kind: "bytes", content: bytes },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "PATH_PREFIX_CONFLICT",
    );

    assert.deepEqual(await readdir(stagingDir), []);
  });
});

test("发布前临界区撤权、隔离、取消、租约失效与卷换代阻断，且 published/ 零残留", async () => {
  const denialReasons: PrePublishDenialReason[] = [
    "revoked",
    "quarantined",
    "archived",
    "cancelled",
    "lease_expired",
    "generation_mismatch",
    "unauthorized",
  ];
  await withInitializedVolume(async ({ root, publishedDir, stagingDir }) => {
    const payload = Buffer.from("sensitive-spec", "utf8");
    const digest = sha256Hex(payload);

    for (const reason of denialReasons) {
      await assert.rejects(
        publishFrozenAssetOnce({
          volumeRoot: root,
          jobId: JOB_ID,
          attemptId: ATTEMPT_ID,
          volumeGeneration: GEN_1,
          versionId: `ver-${reason}`,
          relativePath: `project/deep/${reason}/spec.json`,
          expectedSha256: digest,
          expectedByteLength: payload.byteLength,
          source: { kind: "bytes", content: payload },
          verifyBeforePublish: () => ({ ok: false, reason }),
        }),
        (error: unknown) => error instanceof OnDemandPublishError
          && error.code === "PRE_PUBLISH_CHECK_REJECTED"
          && error.reason === reason,
      );
    }

    // 临界区返回了新代际（发生换代）同样必须阻断
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-observed-gen",
        relativePath: "project/deep/gen/spec.json",
        expectedSha256: digest,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => ({ ok: true, observedGeneration: GEN_2 }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_GENERATION_MISMATCH",
    );

    // 卷根与请求代际不匹配（旧 Attempt 试图写入新卷）直接阻断
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_2,
        versionId: "ver-stale-gen",
        relativePath: "project/stale.json",
        expectedSha256: digest,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_GENERATION_MISMATCH",
    );

    // 钩子抛出未捕获异常也必须清理暂存文件且不在 published/ 残留
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-throw",
        relativePath: "project/deep/throw/spec.json",
        expectedSha256: digest,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => { throw new Error("lease store unavailable"); },
      }),
      /lease store unavailable/,
    );

    assert.deepEqual(await readdir(stagingDir), [], "临界区阻断后 staging/ 必须零残留");
    assert.deepEqual(await readdir(publishedDir), [], "临界区阻断后 published/ 必须零文件且零空目录残留");
  });
});

test("effect_pending 崩溃后对账：已可见 vs 未可见 vs 摘要/长度/版本不符 vs 证据不足保持 unknown", async () => {
  await withInitializedVolume(async ({ root, publishedDir, stagingDir }) => {
    const payload = Buffer.from("delivered-before-crash\n", "utf8");
    const digest = sha256Hex(payload);

    // 1. 崩溃发生在硬链接之后（文件已可见，回执未写库）-> visible_verified
    const published = await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
      source: { kind: "bytes", content: payload },
      verifyBeforePublish: () => ({ ok: true }),
    });
    const verified = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(verified.status, "visible_verified");
    assert.equal(verified.canSettleDelivered, true);
    assert.equal(verified.autoReplayAllowed, false);
    assert.equal(verified.guestReadPath, published.guestReadPath);
    assert.equal(verified.observedSha256, digest);
    assert.equal(verified.observedByteLength, payload.byteLength);

    // 1b. 同字节但无任何原始归属记录（claims/、attempts/、delivered/ 均缺失）：
    // 对账必须返回 unknown 且 canSettleDelivered=false，发布亦必须 fail closed 且不补造任何归属文件。
    const layout = resolveOnDemandVolumeLayout(root);
    const rawStage = path.join(stagingDir, "manual-unclaimed.part");
    const rawTarget = path.join(publishedDir, "project", "manual.txt");
    await writeFile(rawStage, payload);
    await link(rawStage, rawTarget);
    await rm(rawStage);
    const claimsBefore = await readdir(layout.claimsDir);
    const attemptsBefore = await readdir(layout.attemptsDir);
    const deliveredBefore = await readdir(layout.deliveredDir);

    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root, jobId: JOB_ID, attemptId: ATTEMPT_ID, volumeGeneration: GEN_1,
        versionId: "ver-no-claim", relativePath: "project/manual.txt",
        expectedSha256: digest, expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload }, verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_PROVENANCE_UNVERIFIED",
    );
    assert.deepEqual(await readdir(layout.claimsDir), claimsBefore, "禁止为无原始归属文件补写 claims/");
    assert.deepEqual(await readdir(layout.attemptsDir), attemptsBefore, "禁止为无原始归属文件补写 attempts/");
    assert.deepEqual(await readdir(layout.deliveredDir), deliveredBefore, "禁止为无原始归属文件补写 delivered/");

    const unverifiedWithoutClaim = await reconcilePendingPublish({
      volumeRoot: root, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-no-claim", relativePath: "project/manual.txt",
      expectedSha256: digest, expectedByteLength: payload.byteLength,
    });
    assert.equal(unverifiedWithoutClaim.status, "unknown");
    assert.equal(unverifiedWithoutClaim.reason, "provenance_missing");
    assert.equal(unverifiedWithoutClaim.canSettleDelivered, false);
    assert.equal(unverifiedWithoutClaim.autoReplayAllowed, false);

    // 符号链接目标返回 unknown，目录类型冲突返回 mismatch
    await symlink(published.publishedPath, path.join(publishedDir, "doc-link.txt"));
    const symReconcile = await reconcilePendingPublish({
      volumeRoot: root, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1", relativePath: "doc-link.txt",
      expectedSha256: digest, expectedByteLength: payload.byteLength,
    });
    assert.equal(symReconcile.status, "unknown");
    assert.equal(symReconcile.reason, "volume_layout_invalid");
    assert.equal(symReconcile.autoReplayAllowed, false);

    await mkdir(path.join(publishedDir, "is-dir"));
    const dirReconcile = await reconcilePendingPublish({
      volumeRoot: root, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1", relativePath: "is-dir",
      expectedSha256: digest, expectedByteLength: payload.byteLength,
    });
    assert.equal(dirReconcile.status, "mismatch");
    assert.equal(dirReconcile.reason, "path_type_mismatch");
    assert.equal(dirReconcile.autoReplayAllowed, false);

    // 2. 崩溃发生在硬链接之前（文件未出现在 published/，即使 staging 有残留）-> not_visible
    await writeFile(path.join(stagingDir, "orphan-before-link.part"), payload);
    const absent = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-not-linked",
      relativePath: "project/never-published.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(absent.status, "not_visible");
    assert.equal(absent.reason, "target_absent");
    assert.equal(absent.canSettleDelivered, false);
    assert.equal(absent.autoReplayAllowed, false);

    // 3. 卷已被外部权威确认不存在 -> not_visible (volume_absent)
    const volAbsent = await reconcilePendingPublish({
      volumeConfirmedAbsent: true,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-vol-gone",
      relativePath: "project/any.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(volAbsent.status, "not_visible");
    assert.equal(volAbsent.reason, "volume_absent");
    assert.equal(volAbsent.autoReplayAllowed, false);

    // 4. 摘要不符 / 长度不符 / 版本不符 -> mismatch（绝不结算成功，绝不自动重放）
    const wrongShaResult = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: sha256Hex(Buffer.from("X".repeat(payload.byteLength), "utf8")),
      expectedByteLength: payload.byteLength,
    });
    assert.equal(wrongShaResult.status, "mismatch");
    assert.equal(wrongShaResult.reason, "sha256_mismatch");
    assert.equal(wrongShaResult.canSettleDelivered, false);
    assert.equal(wrongShaResult.autoReplayAllowed, false);

    const wrongLenResult = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength + 10,
    });
    assert.equal(wrongLenResult.status, "mismatch");
    assert.equal(wrongLenResult.reason, "byte_length_mismatch");
    assert.equal(wrongLenResult.autoReplayAllowed, false);

    const wrongVerResult = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-other",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(wrongVerResult.status, "mismatch");
    assert.equal(wrongVerResult.reason, "version_mismatch");
    assert.equal(wrongVerResult.observedVersionId, "ver-crash-1");
    assert.equal(wrongVerResult.autoReplayAllowed, false);

    // 5. 卷代际不匹配 / 归属不匹配 / 卷不可访问 -> 保持 unknown 且严禁自动重放
    const genMismatch = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_2,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(genMismatch.status, "unknown");
    assert.equal(genMismatch.reason, "volume_generation_mismatch");
    assert.equal(genMismatch.observedVolumeGeneration, GEN_1);
    assert.equal(genMismatch.canSettleDelivered, false);
    assert.equal(genMismatch.autoReplayAllowed, false);

    const ownerMismatch = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: OTHER_ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(ownerMismatch.status, "unknown");
    assert.equal(ownerMismatch.reason, "volume_ownership_mismatch");
    assert.equal(ownerMismatch.autoReplayAllowed, false);

    const unaccessible = await reconcilePendingPublish({
      volumeRoot: path.join(root, "does-not-exist"),
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1",
      relativePath: "project/api/schema.json",
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(unaccessible.status, "unknown");
    assert.equal(unaccessible.reason, "volume_unaccessible");
    assert.equal(unaccessible.autoReplayAllowed, false);
  });

  // 6. 磁盘缺少 host-meta/volume-meta.json（即便字节一致且传入外部 observedVolumeGeneration）必须全部 fail closed
  await withTempDir(async (baseDir) => {
    const manualRoot = path.join(baseDir, "no-meta-vol");
    await mkdir(path.join(manualRoot, "published"), { recursive: true });
    await mkdir(path.join(manualRoot, "staging"), { recursive: true });
    const content = Buffer.from("unverified-gen", "utf8");
    const digest = sha256Hex(content);
    await writeFile(path.join(manualRoot, "published", "doc.txt"), content);

    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: manualRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, volumeGeneration: GEN_1,
        versionId: "ver-1", relativePath: "project/new.txt",
        expectedSha256: digest, expectedByteLength: content.byteLength,
        source: { kind: "bytes", content }, verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_METADATA_MISSING",
    );

    for (const observedVolumeGeneration of [undefined, GEN_1] as const) {
      const unverified = await reconcilePendingPublish({
        volumeRoot: manualRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
        observedVolumeGeneration, versionId: "ver-1", relativePath: "doc.txt",
        expectedSha256: digest, expectedByteLength: content.byteLength,
      });
      assert.equal(unverified.status, "unknown");
      assert.equal(unverified.reason, "volume_metadata_missing");
      assert.equal(unverified.canSettleDelivered, false);
      assert.equal(unverified.autoReplayAllowed, false);
    }
  });
});

test("[P1 回归] 同版本双并发发布时，创建 claim 一方在 link 失败不得误删成功方归属记录", async () => {
  const relativePath = "project/concurrent/report.json";
  const keyFileName = `${sha256Hex(relativePath)}.json`;
  const payload = Buffer.from("{\"ok\":true,\"version\":7}\n", "utf8");
  const digest = sha256Hex(payload);

  // 场景 A：同进程并发，Call A 先创建 claim 后在 link 失败，Call B 随后成功发布。
  await withInitializedVolume(async ({ root, stagingDir }) => {
    const layout = resolveOnDemandVolumeLayout(root);
    let callAEnteredLink!: () => void;
    const callAAtLink = new Promise<void>((resolve) => { callAEnteredLink = resolve; });

    const callA = publishFrozenAssetOnceWithHooksForTests(
      {
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-7",
        relativePath,
        expectedSha256: digest,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => ({ ok: true }),
      },
      {
        linkFile: async () => {
          callAEnteredLink();
          await new Promise((resolve) => setTimeout(resolve, 25));
          throw Object.assign(new Error("injected link failure"), { code: "EIO" });
        },
      },
    );

    await callAAtLink;
    const callB = publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-7",
      relativePath,
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
      source: { kind: "bytes", content: payload },
      verifyBeforePublish: () => ({ ok: true }),
    });

    const [resultA, resultB] = await Promise.allSettled([callA, callB]);
    assert.equal(resultA.status, "rejected");
    assert.equal(resultB.status, "fulfilled");
    if (resultB.status === "fulfilled") {
      assert.equal(resultB.value.status, "published");
      assert.deepEqual(await readFile(resultB.value.publishedPath), payload);
    }

    const claimRaw = JSON.parse(await readFile(path.join(layout.claimsDir, keyFileName), "utf8")) as Record<string, unknown>;
    assert.equal(claimRaw.versionId, "ver-7");
    assert.equal(claimRaw.volumeGeneration, GEN_1);
    assert.equal(claimRaw.sha256, digest);
    const deliveredRaw = JSON.parse(await readFile(path.join(layout.deliveredDir, keyFileName), "utf8")) as Record<string, unknown>;
    assert.equal(deliveredRaw.attemptId, ATTEMPT_ID);
    assert.equal(deliveredRaw.versionId, "ver-7");

    const reconciled = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-7",
      relativePath,
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(reconciled.status, "visible_verified");
    assert.equal(reconciled.canSettleDelivered, true);

    const wrongVersion = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-other",
      relativePath,
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(wrongVersion.status, "mismatch");
    assert.equal(wrongVersion.reason, "version_mismatch");
    assert.equal(wrongVersion.observedVersionId, "ver-7");
    assert.deepEqual(await readdir(stagingDir), []);
  });

  // 场景 B（跨进程无共享队列交错）：Call A 创建 claim 后在 link 前暂停，Call B 并发完成发布，
  // Call A 恢复并在 link 中抛错进入 catch；因归属记录不可变永不删除，成功方文件与 claim/delivered 均完好。
  await withInitializedVolume(async ({ root, stagingDir }) => {
    const layout = resolveOnDemandVolumeLayout(root);
    let callACreatedClaim!: () => void;
    let releaseCallA!: () => void;
    const waitCallAClaim = new Promise<void>((resolve) => { callACreatedClaim = resolve; });
    const waitCallBFinish = new Promise<void>((resolve) => { releaseCallA = resolve; });

    const callA = publishFrozenAssetOnceWithHooksForTests(
      {
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-7",
        relativePath,
        expectedSha256: digest,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => ({ ok: true }),
      },
      {
        bypassInProcessQueueForTest: true,
        linkFile: async () => {
          callACreatedClaim();
          await waitCallBFinish;
          throw Object.assign(new Error("late link I/O error"), { code: "EIO" });
        },
      },
    );

    await waitCallAClaim;
    const resultB = await publishFrozenAssetOnceWithHooksForTests(
      {
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-7",
        relativePath,
        expectedSha256: digest,
        expectedByteLength: payload.byteLength,
        source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => ({ ok: true }),
      },
      { bypassInProcessQueueForTest: true },
    );
    assert.equal(resultB.status, "published");
    releaseCallA();
    await assert.rejects(callA, /late link I\/O error/);

    assert.deepEqual(await readFile(resultB.publishedPath), payload);
    const survivingClaim = JSON.parse(await readFile(path.join(layout.claimsDir, keyFileName), "utf8")) as Record<string, unknown>;
    assert.equal(survivingClaim.versionId, "ver-7");
    assert.equal(survivingClaim.sha256, digest);
    const survivingDelivered = JSON.parse(await readFile(path.join(layout.deliveredDir, keyFileName), "utf8")) as Record<string, unknown>;
    assert.equal(survivingDelivered.attemptId, ATTEMPT_ID);

    const verified = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-7",
      relativePath,
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(verified.status, "visible_verified");
    assert.equal(verified.canSettleDelivered, true);

    const mismatchByClaim = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-impostor",
      relativePath,
      expectedSha256: digest,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(mismatchByClaim.status, "mismatch");
    assert.equal(mismatchByClaim.reason, "version_mismatch");
    assert.deepEqual(await readdir(stagingDir), []);
  });
});

test("[P1 回归] 单次失败且目标不存在时回滚空目录与暂存，同版本重试正常且异版本仍 fail-closed", async () => {
  await withInitializedVolume(async ({ root, publishedDir, stagingDir }) => {
    const layout = resolveOnDemandVolumeLayout(root);
    const relativePath = "project/deep/nested/retryable.json";
    const payloadV1 = Buffer.from("attempt-v1", "utf8");
    const shaV1 = sha256Hex(payloadV1);

    await assert.rejects(
      publishFrozenAssetOnceWithHooksForTests(
        {
          volumeRoot: root,
          jobId: JOB_ID,
          attemptId: ATTEMPT_ID,
          volumeGeneration: GEN_1,
          versionId: "ver-frozen-1",
          relativePath,
          expectedSha256: shaV1,
          expectedByteLength: payloadV1.byteLength,
          source: { kind: "bytes", content: payloadV1 },
          verifyBeforePublish: () => ({ ok: true }),
        },
        {
          linkFile: async () => {
            throw Object.assign(new Error("transient ENOSPC"), { code: "ENOSPC" });
          },
        },
      ),
      /transient ENOSPC/,
    );

    assert.deepEqual(await readdir(publishedDir), [], "失败且目标不存在时不得遗留空父目录");
    assert.deepEqual(await readdir(stagingDir), [], "失败时必须清理独占暂存文件");
    assert.deepEqual(await readdir(layout.deliveredDir), [], "未成功硬链接不得产生 delivered 记录");

    // 对账必须如实判定未可见且绝不自动重放，不能被不可变 claim 误导为已发布
    const reconciledBeforeRetry = await reconcilePendingPublish({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      expectedVolumeGeneration: GEN_1,
      versionId: "ver-frozen-1",
      relativePath,
      expectedSha256: shaV1,
      expectedByteLength: payloadV1.byteLength,
    });
    assert.equal(reconciledBeforeRetry.status, "not_visible");
    assert.equal(reconciledBeforeRetry.reason, "target_absent");
    assert.equal(reconciledBeforeRetry.canSettleDelivered, false);
    assert.equal(reconciledBeforeRetry.autoReplayAllowed, false);

    // 同代际内试图向该已冻结路径发布异版本必须 fail closed
    const otherPayload = Buffer.from("other-version-bytes", "utf8");
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot: root,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        volumeGeneration: GEN_1,
        versionId: "ver-different-2",
        relativePath,
        expectedSha256: sha256Hex(otherPayload),
        expectedByteLength: otherPayload.byteLength,
        source: { kind: "bytes", content: otherPayload },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_VERSION_CONFLICT",
    );

    // 显式重试同一冻结版本可干净完成首次发布
    const retried = await publishFrozenAssetOnce({
      volumeRoot: root,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      volumeGeneration: GEN_1,
      versionId: "ver-frozen-1",
      relativePath,
      expectedSha256: shaV1,
      expectedByteLength: payloadV1.byteLength,
      source: { kind: "bytes", content: payloadV1 },
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(retried.status, "published");
    assert.equal(retried.countedBytes, payloadV1.byteLength);
    assert.deepEqual(await readFile(retried.publishedPath), payloadV1);
  });
});

function tsxLoaderArgs(): string[] {
  const args: string[] = [];
  for (let i = 0; i < process.execArgv.length; i += 1) {
    const flag = process.execArgv[i]!;
    if ((flag === "--require" || flag === "--import") && i + 1 < process.execArgv.length) {
      args.push(flag, process.execArgv[i + 1]!);
      i += 1;
    }
  }
  return args;
}

async function runSigkillCrashChild(input: {
  scriptDir: string;
  volumeRoot: string;
  attemptId: string;
  versionId: string;
  relativePath: string;
  payloadText: string;
  crashPoint: "before_link" | "after_link";
}): Promise<void> {
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("./shared-assets-on-demand-volume.ts", import.meta.url))).href;
  const driverPath = path.join(input.scriptDir, `crash-${input.crashPoint}-${Date.now()}.mts`);
  const script = `
import { createHash } from "node:crypto";
import { link } from "node:fs/promises";
import { publishFrozenAssetOnceWithHooksForTests } from ${JSON.stringify(moduleUrl)};

const payload = Buffer.from(${JSON.stringify(input.payloadText)}, "utf8");
const digest = createHash("sha256").update(payload).digest("hex");

await publishFrozenAssetOnceWithHooksForTests(
  {
    volumeRoot: ${JSON.stringify(input.volumeRoot)},
    jobId: ${JSON.stringify(JOB_ID)},
    attemptId: ${JSON.stringify(input.attemptId)},
    volumeGeneration: ${JSON.stringify(GEN_1)},
    versionId: ${JSON.stringify(input.versionId)},
    relativePath: ${JSON.stringify(input.relativePath)},
    expectedSha256: digest,
    expectedByteLength: payload.byteLength,
    source: { kind: "bytes", content: payload },
    verifyBeforePublish: () => ({ ok: true }),
  },
  {
    linkFile: async (stagingPath, targetPath) => {
      if (${JSON.stringify(input.crashPoint)} === "after_link") {
        await link(stagingPath, targetPath);
      }
      process.stdout.write("READY_FOR_SIGKILL\\n");
      await new Promise(() => {});
    },
  },
);
`;
  await writeFile(driverPath, script, "utf8");
  const child = spawn(process.execPath, [...tsxLoaderArgs(), driverPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const exitPromise = once(child, "exit");
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    const onData = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes("READY_FOR_SIGKILL")) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`崩溃子进程未到达强杀点即退出 (code=${code}, signal=${signal}): ${stderr}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(new Error(`崩溃子进程等待超时: ${stderr}`));
    }, 15_000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });

  child.kill("SIGKILL");
  const [, signal] = await exitPromise;
  assert.equal(signal, "SIGKILL", "子进程必须由真实 SIGKILL 强杀以绕过 finally 清理");
}

test("[P1 回归] 真实子进程 SIGKILL 崩溃残局、唯一意向恢复与多意向冲突拒绝", async () => {
  await withTempDir(async (baseDir) => {
    // 使用带合法 host-meta/volume-meta.json 的代际级卷布局（绑定 jobId + volumeGeneration，不锁死单一 attemptId）。
    const scriptDir = path.join(baseDir, "scripts");
    await mkdir(scriptDir, { recursive: true });
    const layout = await initializeOnDemandVolumeLayout({
      volumeRoot: path.join(baseDir, "crash-vol"),
      jobId: JOB_ID,
      volumeGeneration: GEN_1,
    });
    const volumeRoot = layout.volumeRoot;
    const relativePath = "project/crash/spec.json";
    const keyFileName = `${sha256Hex(relativePath)}.json`;
    const payloadText = "{\"endpoint\":\"/v1/orders\"}\n";
    const payload = Buffer.from(payloadText, "utf8");
    const digest = sha256Hex(payload);

    // 1. 子进程在写入 claim 与 attempt 意向后、执行 link() 前被真实 SIGKILL 强杀
    await runSigkillCrashChild({
      scriptDir, volumeRoot, attemptId: ATTEMPT_ID, versionId: "ver-crash-1",
      relativePath, payloadText, crashPoint: "before_link",
    });

    assert.equal((await readdir(layout.stagingDir)).some((name) => name.endsWith(".part")), true);
    assert.equal((await readdir(layout.claimsDir)).includes(keyFileName), true);
    assert.equal((await readdir(layout.attemptsDir)).some((name) => name.startsWith(`${sha256Hex(relativePath)}--`)), true);
    assert.deepEqual(await readdir(layout.deliveredDir), []);
    assert.equal((await readdir(layout.hostMetaDir)).includes("locks"), false);

    // 只读对账如实判定未见于 published/ 且绝不自动重放
    const beforeLinkRec = await reconcilePendingPublish({
      volumeRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1", relativePath, expectedSha256: digest, expectedByteLength: payload.byteLength,
    });
    assert.equal(beforeLinkRec.status, "not_visible");
    assert.equal(beforeLinkRec.reason, "target_absent");
    assert.equal(beforeLinkRec.canSettleDelivered, false);
    assert.equal(beforeLinkRec.autoReplayAllowed, false);

    // 异版本仍 fail closed；同代际新 Attempt 接续同一冻结版本可干净发布
    const badBytes = Buffer.from("{\"endpoint\":\"/v2/evil\"}\n", "utf8");
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot, jobId: JOB_ID, attemptId: OTHER_ATTEMPT_ID, volumeGeneration: GEN_1,
        versionId: "ver-crash-evil", relativePath, expectedSha256: sha256Hex(badBytes),
        expectedByteLength: badBytes.byteLength, source: { kind: "bytes", content: badBytes },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_VERSION_CONFLICT",
    );

    const recovered = await publishFrozenAssetOnce({
      volumeRoot, jobId: JOB_ID, attemptId: OTHER_ATTEMPT_ID, volumeGeneration: GEN_1,
      versionId: "ver-crash-1", relativePath, expectedSha256: digest,
      expectedByteLength: payload.byteLength, source: { kind: "bytes", content: payload },
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(recovered.status, "published");
    assert.equal(recovered.countedBytes, payload.byteLength);
    assert.deepEqual(await readFile(recovered.publishedPath), payload);

    // 已由 att2 真实发布并写入 delivered/ 后，att1 不可跨 Attempt 复用且对账报 attempt_mismatch
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, volumeGeneration: GEN_1,
        versionId: "ver-crash-1", relativePath, expectedSha256: digest,
        expectedByteLength: payload.byteLength, source: { kind: "bytes", content: payload },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_ATTEMPT_CONFLICT",
    );
    const verifiedAtt2 = await reconcilePendingPublish({
      volumeRoot, jobId: JOB_ID, attemptId: OTHER_ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1", relativePath, expectedSha256: digest, expectedByteLength: payload.byteLength,
    });
    assert.equal(verifiedAtt2.status, "visible_verified");
    assert.equal(verifiedAtt2.canSettleDelivered, true);
    const wrongAttRec = await reconcilePendingPublish({
      volumeRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-crash-1", relativePath, expectedSha256: digest, expectedByteLength: payload.byteLength,
    });
    assert.equal(wrongAttRec.status, "mismatch");
    assert.equal(wrongAttRec.reason, "attempt_mismatch");

    // 2. 写 delivered/ 前真实 SIGKILL 崩溃（仅 att1 有 claims/ + attempts/ 唯一意向）：
    // att1 可唯一证明归属结算并幂等补落 delivered/；att2 对账与发布必须拒绝且不写任何记录。
    const uniquePath = "project/crash/unique-post-link.json";
    const uniqueText = "{\"postLink\":true}\n";
    const uniqueBuf = Buffer.from(uniqueText, "utf8");
    const uniqueSha = sha256Hex(uniqueBuf);
    await runSigkillCrashChild({
      scriptDir, volumeRoot, attemptId: ATTEMPT_ID, versionId: "ver-post-link",
      relativePath: uniquePath, payloadText: uniqueText, crashPoint: "after_link",
    });

    const uniqueRecAtt1 = await reconcilePendingPublish({
      volumeRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-post-link", relativePath: uniquePath, expectedSha256: uniqueSha, expectedByteLength: uniqueBuf.byteLength,
    });
    assert.equal(uniqueRecAtt1.status, "visible_verified");
    assert.equal(uniqueRecAtt1.canSettleDelivered, true);
    assert.equal(uniqueRecAtt1.autoReplayAllowed, false);

    const uniqueRecAtt2 = await reconcilePendingPublish({
      volumeRoot, jobId: JOB_ID, attemptId: OTHER_ATTEMPT_ID, expectedVolumeGeneration: GEN_1,
      versionId: "ver-post-link", relativePath: uniquePath, expectedSha256: uniqueSha, expectedByteLength: uniqueBuf.byteLength,
    });
    assert.equal(uniqueRecAtt2.canSettleDelivered, false);
    assert.equal(uniqueRecAtt2.autoReplayAllowed, false);

    const attemptsBeforeAtt2 = await readdir(layout.attemptsDir);
    await assert.rejects(
      publishFrozenAssetOnce({
        volumeRoot, jobId: JOB_ID, attemptId: OTHER_ATTEMPT_ID, volumeGeneration: GEN_1,
        versionId: "ver-post-link", relativePath: uniquePath, expectedSha256: uniqueSha,
        expectedByteLength: uniqueBuf.byteLength, source: { kind: "bytes", content: uniqueBuf },
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_ATTEMPT_CONFLICT",
    );
    assert.deepEqual(await readdir(layout.attemptsDir), attemptsBeforeAtt2, "att2 被拒时不得污染 attempts/");
    assert.equal((await readdir(layout.deliveredDir)).includes(`${sha256Hex(uniquePath)}.json`), false);

    const idempotentAtt1 = await publishFrozenAssetOnce({
      volumeRoot, jobId: JOB_ID, attemptId: ATTEMPT_ID, volumeGeneration: GEN_1,
      versionId: "ver-post-link", relativePath: uniquePath, expectedSha256: uniqueSha,
      expectedByteLength: uniqueBuf.byteLength, source: { kind: "bytes", content: uniqueBuf },
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(idempotentAtt1.status, "already_published");
    assert.equal(idempotentAtt1.countedBytes, 0);
    assert.equal((await readdir(layout.deliveredDir)).includes(`${sha256Hex(uniquePath)}.json`), true);

    // 3. 同时存在 att1 与 att2 两条意向且无 delivered/（att1 link 前崩溃，att2 link 后写 delivered 前崩溃）：
    // 对账与发布对两者均无法唯一证明归属，必须返回 unknown / fail closed 且不补写 delivered/。
    const ambPath = "project/crash/ambiguous-intents.json";
    const ambText = "{\"ambiguous\":true}\n";
    const ambBuf = Buffer.from(ambText, "utf8");
    const ambSha = sha256Hex(ambBuf);
    await runSigkillCrashChild({
      scriptDir, volumeRoot, attemptId: ATTEMPT_ID, versionId: "ver-amb",
      relativePath: ambPath, payloadText: ambText, crashPoint: "before_link",
    });
    await runSigkillCrashChild({
      scriptDir, volumeRoot, attemptId: OTHER_ATTEMPT_ID, versionId: "ver-amb",
      relativePath: ambPath, payloadText: ambText, crashPoint: "after_link",
    });

    for (const candidateAttempt of [ATTEMPT_ID, OTHER_ATTEMPT_ID]) {
      const ambRec = await reconcilePendingPublish({
        volumeRoot, jobId: JOB_ID, attemptId: candidateAttempt, expectedVolumeGeneration: GEN_1,
        versionId: "ver-amb", relativePath: ambPath, expectedSha256: ambSha, expectedByteLength: ambBuf.byteLength,
      });
      assert.equal(ambRec.status, "unknown");
      assert.equal(ambRec.reason, "provenance_ambiguous");
      assert.equal(ambRec.canSettleDelivered, false);
      assert.equal(ambRec.autoReplayAllowed, false);

      await assert.rejects(
        publishFrozenAssetOnce({
          volumeRoot, jobId: JOB_ID, attemptId: candidateAttempt, volumeGeneration: GEN_1,
          versionId: "ver-amb", relativePath: ambPath, expectedSha256: ambSha,
          expectedByteLength: ambBuf.byteLength, source: { kind: "bytes", content: ambBuf },
          verifyBeforePublish: () => ({ ok: true }),
        }),
        (error: unknown) => error instanceof OnDemandPublishError && error.code === "TARGET_PROVENANCE_UNVERIFIED",
      );
    }
    assert.equal((await readdir(layout.deliveredDir)).includes(`${sha256Hex(ambPath)}.json`), false, "归属不明绝不得补写 delivered/");
  });
});
