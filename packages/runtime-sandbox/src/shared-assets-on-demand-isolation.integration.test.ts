/**
 * 提案 #1668 反例 10 / 11 / 13 / 14 / 20 与 ADR-0033 §7：
 * 真实 Docker 守护进程下的「发布子树只读挂载隔离、#1734 三层归属链发布与只读对账」实证。
 *
 * 诚实范围边界：
 * - 本测试直接调用已合入 main 的 `#1734` 生产原语（`initializeOnDemandVolumeLayout`、
 *   `buildDockerOnDemandMountSpec`、`assertDockerOnDemandVolumeOwnership`、
 *   `assertDockerOnDemandContainerMount`、`publishFrozenAssetOnce`、`reconcilePendingPublish`），
 *   在真实 Docker daemon 的 bind `published/` 与原生命名卷 `volume-subpath=published` 两种模式下，
 *   验证发布子树只读隔离、兄弟 `staging/` 与 `host-meta/` 对来宾不可见、不重启容器下的同文件系统硬链接
 *   首次曝光、同 Attempt 幂等零重复计费、异版本/异 Attempt 不可覆盖、短临界区拒绝零残留、
 *   摘要不符写前拒绝零残留、无归属文件对账返回 `unknown(provenance_missing)` 且 `autoReplayAllowed=false`，
 *   以及双代际卷隔离与清理；
 * - Scheduler 控制面 `request_shared_asset` 与 PostgreSQL 撤权/租约/取消事务及 `job_attempt_effects`
 *   的并发交错端到端联调待阶段 C 控制面 PR（#1739）合入 `main` 后补跑总回归。
 *
 * 运行前提：RUN_DOCKER_SHARED_ASSETS_TEST=1 且宿主机具备可用 Docker daemon。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  DockerSharedAssetsVolumeManager,
} from "./shared-assets-volume.js";
import { SHARED_ASSETS_MOUNT_PATH } from "./runtime-shared.js";
import {
  OnDemandPublishError,
  OnDemandVolumeAdmissionError,
  SHARED_ASSETS_HOST_META_SUBDIR,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  SHARED_ASSETS_STAGING_SUBDIR,
  SHARED_ASSETS_VOLUME_META_SCHEMA,
  assertDockerOnDemandContainerMount,
  assertDockerOnDemandVolumeOwnership,
  buildDockerOnDemandMountSpec,
  claimFileNameFor,
  initializeOnDemandVolumeLayout,
  onDemandSharedAssetsVolumeName,
  publishFrozenAssetOnce,
  reconcilePendingPublish,
} from "./shared-assets-on-demand-volume.js";

const execFileP = promisify(execFile);
const enabled = process.env.RUN_DOCKER_SHARED_ASSETS_TEST === "1";

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function execGuest(containerId: string, script: string): Promise<string> {
  const { stdout } = await execFileP("docker", ["exec", containerId, "/bin/sh", "-eu", "-c", script]);
  return stdout;
}

test(
  "Docker 实证（bind + #1734 原语）：发布子树隔离、硬链接曝光、幂等零重复计费、临界区拒发与三层归属链对账（反例 10/11/13/14/20）",
  { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" },
  async () => {
    await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
    const volumeRootRaw = await mkdtemp(path.join(os.tmpdir(), "deepsonar-docker-ondemand-"));
    const jobId = randomUUID();
    const gen1 = randomUUID();
    const attempt1 = `att-${randomUUID()}`;
    const attempt2 = `att-${randomUUID()}`;
    const version1 = randomUUID();
    const version2 = randomUUID();
    let containerId = "";

    try {
      // 0. 声明式准入 fail closed 验证：无候选不建卷；整卷暴露或未证实 volume-subpath 必拒
      assert.equal(
        buildDockerOnDemandMountSpec({
          jobId,
          volumeGeneration: gen1,
          candidateCount: 0,
          onDemandEnabled: true,
          strategy: { kind: "bind_published_subtree", volumeRoot: volumeRootRaw },
        }),
        null,
      );
      assert.throws(
        () => buildDockerOnDemandMountSpec({
          jobId,
          volumeGeneration: gen1,
          candidateCount: 1,
          onDemandEnabled: true,
          strategy: { kind: "whole_volume", volumeName: onDemandSharedAssetsVolumeName(gen1) },
        }),
        (err: unknown) => err instanceof OnDemandVolumeAdmissionError && err.code === "VOLUME_ROOT_EXPOSED",
      );
      assert.throws(
        () => buildDockerOnDemandMountSpec({
          jobId,
          volumeGeneration: gen1,
          candidateCount: 1,
          onDemandEnabled: true,
          strategy: {
            kind: "volume_subpath",
            volumeName: onDemandSharedAssetsVolumeName(gen1),
            daemonSupportsVolumeSubpath: false,
          },
        }),
        (err: unknown) => err instanceof OnDemandVolumeAdmissionError && err.code === "RUNTIME_SUBPATH_UNSUPPORTED",
      );

      // 1. 使用 #1734 真实原语初始化代际级卷布局（published/、staging/、host-meta/volume-meta.json + claims/attempts/delivered）
      const layout = await initializeOnDemandVolumeLayout({
        volumeRoot: volumeRootRaw,
        jobId,
        volumeGeneration: gen1,
      });
      await writeFile(path.join(layout.stagingDir, "secret-staging.tmp"), "host-only-staging-probe\n", "utf8");
      await writeFile(
        path.join(layout.publishedDir, "catalog.json"),
        JSON.stringify({ version: 2, readonly: true, initial_delivered: [] }),
        "utf8",
      );

      const mountSpec = buildDockerOnDemandMountSpec({
        jobId,
        volumeGeneration: gen1,
        candidateCount: 2,
        initialFileCount: 0,
        onDemandEnabled: true,
        strategy: { kind: "bind_published_subtree", volumeRoot: layout.volumeRoot },
      });
      assert.ok(mountSpec && mountSpec.kind === "bind_published_subtree");

      const { stdout: cid } = await execFileP("docker", [
        "run", "--pull=never", "-d", "--network", "none",
        "--mount", mountSpec.mountArg,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-c", "sleep 180",
      ]);
      containerId = cid.trim();

      // 2. 使用 #1734 assertDockerOnDemandContainerMount 核验真实 docker inspect 挂载表
      const { stdout: inspectRaw } = await execFileP("docker", ["inspect", containerId]);
      const inspected = JSON.parse(inspectRaw) as Array<{
        Mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }>;
      }>;
      assertDockerOnDemandContainerMount(inspected[0]!, {
        kind: "bind_published_subtree",
        volumeRoot: layout.volumeRoot,
      });

      // 3. 来宾侧初始核验：零初始原件、兄弟 staging 与 host-meta 均不可见、只读不可写
      const initialProbe = await execGuest(
        containerId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/catalog.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../${SHARED_ASSETS_HOST_META_SUBDIR}/volume-meta.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/.staging`,
          `if echo tamper > ${SHARED_ASSETS_MOUNT_PATH}/tamper.txt 2>/dev/null; then exit 91; fi`,
          "echo INITIAL_ISOLATION_OK",
        ].join(" && "),
      );
      assert.match(initialProbe, /INITIAL_ISOLATION_OK/);

      // 4. 短临界区复核拒绝（反例 13，卷层原语）：revoked 拒绝后发布子树与 staging 零残留
      const revokedPayload = Buffer.from("revoked-before-link", "utf8");
      await assert.rejects(
        () => publishFrozenAssetOnce({
          volumeRoot: layout.volumeRoot,
          jobId,
          attemptId: attempt1,
          volumeGeneration: gen1,
          versionId: randomUUID(),
          relativePath: "project/revoked.txt",
          expectedSha256: sha256Hex(revokedPayload),
          expectedByteLength: revokedPayload.byteLength,
          source: { kind: "bytes", content: revokedPayload },
          verifyBeforePublish: () => ({ ok: false, reason: "revoked" }),
        }),
        (err: unknown) => err instanceof OnDemandPublishError && err.code === "PRE_PUBLISH_CHECK_REJECTED" && err.reason === "revoked",
      );
      const revokedProbe = await execGuest(
        containerId,
        `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/revoked.txt && echo REVOKED_ABSENT_OK`,
      );
      assert.match(revokedProbe, /REVOKED_ABSENT_OK/);
      assert.deepEqual(await readdir(layout.stagingDir), ["secret-staging.tmp"]);

      // 5. 摘要不符拒绝（反例 14）：在进 published/ 前拒绝，来宾不可见且 staging 零残留
      const badContent = Buffer.from("corrupted-bytes-fixture", "utf8");
      await assert.rejects(
        () => publishFrozenAssetOnce({
          volumeRoot: layout.volumeRoot,
          jobId,
          attemptId: attempt1,
          volumeGeneration: gen1,
          versionId: randomUUID(),
          relativePath: "project/bad.bin",
          expectedSha256: sha256Hex("expected-other-bytes"),
          expectedByteLength: badContent.byteLength,
          source: { kind: "bytes", content: badContent },
          verifyBeforePublish: () => ({ ok: true, observedGeneration: gen1 }),
        }),
        (err: unknown) => err instanceof OnDemandPublishError && err.code === "SHA256_MISMATCH",
      );
      const badProbe = await execGuest(
        containerId,
        `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/bad.bin && echo BAD_ABSENT_OK`,
      );
      assert.match(badProbe, /BAD_ABSENT_OK/);
      assert.deepEqual(await readdir(layout.stagingDir), ["secret-staging.tmp"]);

      // 6. 运行中 #1734 原语硬链接曝光（反例 10/20）：不重启来宾容器即读到精确字节
      const ordersPayload = Buffer.from(
        JSON.stringify({ openapi: "3.1.0", info: { title: "Synthetic Orders", version: "3.0.0" }, paths: {} }),
        "utf8",
      );
      const ordersSha = sha256Hex(ordersPayload);
      const firstPublish = await publishFrozenAssetOnce({
        volumeRoot: layout.volumeRoot,
        jobId,
        attemptId: attempt1,
        volumeGeneration: gen1,
        versionId: version1,
        relativePath: "project/orders.openapi.json",
        expectedSha256: ordersSha,
        expectedByteLength: ordersPayload.byteLength,
        source: { kind: "bytes", content: ordersPayload },
        verifyBeforePublish: () => ({ ok: true, observedGeneration: gen1 }),
      });
      assert.equal(firstPublish.status, "published");
      assert.equal(firstPublish.newlyPublished, true);
      assert.equal(firstPublish.countedBytes, ordersPayload.byteLength);

      const guestRead = await execGuest(
        containerId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/unused-candidate.bin`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
        ].join(" && "),
      );
      assert.equal(sha256Hex(guestRead), ordersSha);
      assert.deepEqual(await readdir(layout.stagingDir), ["secret-staging.tmp"]);

      // 7. 同 Attempt 幂等重复交付（反例 11）：零重复计费
      const idempotentPublish = await publishFrozenAssetOnce({
        volumeRoot: layout.volumeRoot,
        jobId,
        attemptId: attempt1,
        volumeGeneration: gen1,
        versionId: version1,
        relativePath: "project/orders.openapi.json",
        expectedSha256: ordersSha,
        expectedByteLength: ordersPayload.byteLength,
        source: { kind: "bytes", content: ordersPayload },
        verifyBeforePublish: () => ({ ok: true, observedGeneration: gen1 }),
      });
      assert.equal(idempotentPublish.status, "already_published");
      assert.equal(idempotentPublish.newlyPublished, false);
      assert.equal(idempotentPublish.countedBytes, 0);

      // 8. 异版本与异 Attempt 不可覆盖（反例 10/20）：严格拒绝且来宾原文件字节不受污染
      const tamperedPayload = Buffer.from("{\"tampered\":true}", "utf8");
      await assert.rejects(
        () => publishFrozenAssetOnce({
          volumeRoot: layout.volumeRoot,
          jobId,
          attemptId: attempt1,
          volumeGeneration: gen1,
          versionId: version2,
          relativePath: "project/orders.openapi.json",
          expectedSha256: sha256Hex(tamperedPayload),
          expectedByteLength: tamperedPayload.byteLength,
          source: { kind: "bytes", content: tamperedPayload },
          verifyBeforePublish: () => ({ ok: true, observedGeneration: gen1 }),
        }),
        (err: unknown) => err instanceof OnDemandPublishError && err.code === "TARGET_VERSION_CONFLICT",
      );
      await assert.rejects(
        () => publishFrozenAssetOnce({
          volumeRoot: layout.volumeRoot,
          jobId,
          attemptId: attempt2,
          volumeGeneration: gen1,
          versionId: version1,
          relativePath: "project/orders.openapi.json",
          expectedSha256: ordersSha,
          expectedByteLength: ordersPayload.byteLength,
          source: { kind: "bytes", content: ordersPayload },
          verifyBeforePublish: () => ({ ok: true, observedGeneration: gen1 }),
        }),
        (err: unknown) => err instanceof OnDemandPublishError && err.code === "TARGET_ATTEMPT_CONFLICT",
      );
      const guestAfterOverwrite = await execGuest(
        containerId,
        `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
      );
      assert.equal(sha256Hex(guestAfterOverwrite), ordersSha);

      // 9. #1734 三层归属链只读对账与禁自动重放（反例 14）
      const reconciledOk = await reconcilePendingPublish({
        volumeRoot: layout.volumeRoot,
        jobId,
        attemptId: attempt1,
        expectedVolumeGeneration: gen1,
        observedVolumeGeneration: gen1,
        versionId: version1,
        relativePath: "project/orders.openapi.json",
        expectedSha256: ordersSha,
        expectedByteLength: ordersPayload.byteLength,
      });
      assert.equal(reconciledOk.status, "visible_verified");
      assert.equal(reconciledOk.canSettleDelivered, true);
      assert.equal(reconciledOk.autoReplayAllowed, false);

      const reconciledWrongAttempt = await reconcilePendingPublish({
        volumeRoot: layout.volumeRoot,
        jobId,
        attemptId: attempt2,
        expectedVolumeGeneration: gen1,
        observedVolumeGeneration: gen1,
        versionId: version1,
        relativePath: "project/orders.openapi.json",
        expectedSha256: ordersSha,
        expectedByteLength: ordersPayload.byteLength,
      });
      assert.equal(reconciledWrongAttempt.status, "mismatch");
      assert.equal(reconciledWrongAttempt.reason, "attempt_mismatch");
      assert.equal(reconciledWrongAttempt.canSettleDelivered, false);
      assert.equal(reconciledWrongAttempt.autoReplayAllowed, false);

      // 绕过归属链直接写入 published/ 的孤儿文件：即便字节一致也必须返回 unknown(provenance_missing)，严禁凭字节放行
      const untrackedPayload = Buffer.from("untracked-bypass-bytes", "utf8");
      await writeFile(path.join(layout.publishedDir, "project", "untracked.txt"), untrackedPayload);
      const reconciledUntracked = await reconcilePendingPublish({
        volumeRoot: layout.volumeRoot,
        jobId,
        attemptId: attempt1,
        expectedVolumeGeneration: gen1,
        observedVolumeGeneration: gen1,
        versionId: randomUUID(),
        relativePath: "project/untracked.txt",
        expectedSha256: sha256Hex(untrackedPayload),
        expectedByteLength: untrackedPayload.byteLength,
      });
      assert.equal(reconciledUntracked.status, "unknown");
      assert.equal(reconciledUntracked.reason, "provenance_missing");
      assert.equal(reconciledUntracked.canSettleDelivered, false);
      assert.equal(reconciledUntracked.autoReplayAllowed, false);
    } finally {
      if (containerId) await execFileP("docker", ["rm", "-f", containerId]).catch(() => undefined);
      await rm(volumeRootRaw, { recursive: true, force: true });
    }
  },
);

test(
  "Docker 实证（volume-subpath + #1734 准入校验）：原生命名卷 published 子树只读隔离、硬链接实时曝光与双代际清理（反例 10/20）",
  { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" },
  async () => {
    await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
    const jobId = randomUUID();
    const gen1 = randomUUID();
    const gen2 = randomUUID();
    const vol1 = onDemandSharedAssetsVolumeName(gen1);
    const vol2 = onDemandSharedAssetsVolumeName(gen2);
    let guestId = "";

    const spec1 = buildDockerOnDemandMountSpec({
      jobId,
      volumeGeneration: gen1,
      candidateCount: 1,
      onDemandEnabled: true,
      strategy: { kind: "volume_subpath", volumeName: vol1, daemonSupportsVolumeSubpath: true },
    });
    const spec2 = buildDockerOnDemandMountSpec({
      jobId,
      volumeGeneration: gen2,
      candidateCount: 1,
      onDemandEnabled: true,
      strategy: { kind: "volume_subpath", volumeName: vol2, daemonSupportsVolumeSubpath: true },
    });
    assert.ok(spec1 && spec1.kind === "volume_subpath");
    assert.ok(spec2 && spec2.kind === "volume_subpath");

    const createLabeledVolume = async (name: string, labels: Record<string, string>) => {
      const labelArgs = Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
      await execFileP("docker", ["volume", "create", "--driver", "local", ...labelArgs, name]);
    };

    try {
      await createLabeledVolume(vol1, spec1.volumeLabels);
      await createLabeledVolume(vol2, spec2.volumeLabels);

      // 使用 #1734 assertDockerOnDemandVolumeOwnership 核验真实 docker volume inspect 归属与代际标签
      const { stdout: volInspectRaw } = await execFileP("docker", ["volume", "inspect", vol2]);
      const volInspected = JSON.parse(volInspectRaw) as Array<{
        Name?: unknown;
        Driver?: unknown;
        Scope?: unknown;
        Labels?: unknown;
      }>;
      assertDockerOnDemandVolumeOwnership(volInspected[0]!, {
        jobId,
        volumeGeneration: gen2,
        volumeName: vol2,
      });

      // 宿主 helper 在 vol2 卷根初始化 published/、staging/、host-meta/
      await execFileP("docker", [
        "run", "--pull=never", "--rm", "--network", "none",
        "-v", `${vol2}:/vol`,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-eu", "-c",
        [
          `mkdir -p /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR} /vol/${SHARED_ASSETS_STAGING_SUBDIR} /vol/${SHARED_ASSETS_HOST_META_SUBDIR}`,
          `printf 'secret-staging-in-volume\\n' > /vol/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `printf '{"schema":1,"jobId":"${jobId}","volumeGeneration":"${gen2}"}\\n' > /vol/${SHARED_ASSETS_HOST_META_SUBDIR}/volume-meta.json`,
          `printf '{"version":2,"readonly":true,"initial_delivered":[]}\\n' > /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/catalog.json`,
        ].join(" && "),
      ]);

      // 启动来宾容器：使用 #1734 生成的 volume-subpath=published 只读挂载参数
      const { stdout: cid } = await execFileP("docker", [
        "run", "--pull=never", "-d", "--network", "none",
        "--mount", spec2.mountArg,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-c", "sleep 180",
      ]);
      guestId = cid.trim();

      // 使用 #1734 assertDockerOnDemandContainerMount 校验真实 docker inspect（含 HostConfig.Mounts）
      const { stdout: inspectRaw } = await execFileP("docker", ["inspect", guestId]);
      const inspected = JSON.parse(inspectRaw) as Array<{
        Mounts?: unknown;
        HostConfig?: { Mounts?: unknown } | null;
      }>;
      assertDockerOnDemandContainerMount(inspected[0]!, {
        kind: "volume_subpath",
        volumeName: vol2,
      });
      // 否定对照：剥离 HostConfig 与 Subpath 字段后仅保留真实 Source 路径，绝不凭路径后缀猜测放行
      const mountsWithoutSubpath = Array.isArray(inspected[0]!.Mounts)
        ? inspected[0]!.Mounts.map((entry) => {
          if (!entry || typeof entry !== "object") return entry;
          const copy = { ...(entry as Record<string, unknown>) };
          delete copy.Subpath;
          delete copy.VolumeOptions;
          return copy;
        })
        : [];
      assert.throws(
        () => assertDockerOnDemandContainerMount(
          { Mounts: mountsWithoutSubpath },
          { kind: "volume_subpath", volumeName: vol2 },
        ),
        (err: unknown) => err instanceof OnDemandVolumeAdmissionError && err.code === "VOLUME_ROOT_EXPOSED",
      );

      // 来宾侧验证 staging 与 host-meta 不可见、挂载点只读
      const isolated = await execGuest(
        guestId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/catalog.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../${SHARED_ASSETS_STAGING_SUBDIR}/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../${SHARED_ASSETS_HOST_META_SUBDIR}/volume-meta.json`,
          `if echo x > ${SHARED_ASSETS_MOUNT_PATH}/readonly-check.txt 2>/dev/null; then exit 91; fi`,
          "echo VOLUME_SUBPATH_ISOLATED_OK",
        ].join(" && "),
      );
      assert.match(isolated, /VOLUME_SUBPATH_ISOLATED_OK/);

      // 同卷宿主 helper 执行 staging -> 同文件系统硬链接曝光至 published/
      const syntheticLive = "synthetic-docker-volume-subpath-live-payload";
      await execFileP("docker", [
        "run", "--pull=never", "--rm", "--network", "none",
        "-v", `${vol2}:/vol`,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-eu", "-c",
        [
          `printf '%s' '${syntheticLive}' > /vol/${SHARED_ASSETS_STAGING_SUBDIR}/live.tmp`,
          `mkdir -p /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/project`,
          `ln /vol/${SHARED_ASSETS_STAGING_SUBDIR}/live.tmp /vol/${SHARED_ASSETS_PUBLISHED_SUBDIR}/project/live.txt`,
          `rm /vol/${SHARED_ASSETS_STAGING_SUBDIR}/live.tmp`,
        ].join(" && "),
      ]);

      // 不重启来宾容器，直接从来宾侧观测实时首次可见且内容完整
      const liveObserved = await execGuest(guestId, `cat ${SHARED_ASSETS_MOUNT_PATH}/project/live.txt`);
      assert.equal(liveObserved, syntheticLive);

      // 双代际隔离：清理旧代际 vol1 不影响正在挂载 vol2 的运行中容器；vol2 挂载期间受保护
      await execFileP("docker", ["volume", "rm", vol1]);
      await assert.rejects(execFileP("docker", ["volume", "rm", vol2]));
      assert.equal(await execGuest(guestId, `cat ${SHARED_ASSETS_MOUNT_PATH}/project/live.txt`), syntheticLive);

      // 容器销毁后清理 vol2 并核验不存在
      await execFileP("docker", ["rm", "-f", guestId]);
      guestId = "";
      await execFileP("docker", ["volume", "rm", vol2]);
      await assert.rejects(execFileP("docker", ["volume", "inspect", vol2]));
    } finally {
      if (guestId) await execFileP("docker", ["rm", "-f", guestId]).catch(() => undefined);
      await execFileP("docker", ["volume", "rm", vol1]).catch(() => undefined);
      await execFileP("docker", ["volume", "rm", vol2]).catch(() => undefined);
    }
  },
);

test(
  "#1773 真实 Docker（无 volumeRootResolver）经单卷隔离 busybox helper 执行 publishOnDemand、实时只读可见与 reconcileOnDemand",
  { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" },
  async () => {
    await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
    const manager = new DockerSharedAssetsVolumeManager(DEFAULT_SHARED_ASSETS_HELPER_IMAGE);
    const jobId = randomUUID();
    const attemptId = `attempt-${randomUUID()}`;
    const generation = randomUUID();
    const allocationReceipt = "1773001";
    const versionId = randomUUID();
    const temp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-docker-1773-"));
    const payload = Buffer.from("real-docker-helper-publish-on-demand-1773\n", "utf8");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const sourcePath = path.join(temp, "report-asset.txt");
    await writeFile(sourcePath, payload);

    let guestId = "";
    let preparedVolume: string | null = null;
    try {
      preparedVolume = await manager.prepare({
        jobId,
        attemptId,
        generation,
        allocationReceipt,
        candidateCount: 2,
        onDemandEnabled: true,
        files: [],
        catalog: { version: 2, readonly: true, candidate_count: 2, initial_delivered_count: 0, assets: [] },
      });
      assert.equal(preparedVolume, onDemandSharedAssetsVolumeName(generation));

      const spec = buildDockerOnDemandMountSpec({
        jobId,
        volumeGeneration: generation,
        candidateCount: 2,
        initialFileCount: 0,
        onDemandEnabled: true,
        strategy: { kind: "volume_subpath", volumeName: preparedVolume!, daemonSupportsVolumeSubpath: true },
      });
      assert.ok(spec && spec.kind === "volume_subpath");

      const { stdout: cid } = await execFileP("docker", [
        "run", "--pull=never", "-d", "--network", "none",
        "--mount", spec.mountArg,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-c", "sleep 180",
      ]);
      guestId = cid.trim();

      // 1. 通过真实 DockerSharedAssetsVolumeManager.publishOnDemand（不依赖宿主机 Mountpoint）原子发布
      const published = await manager.publishOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt,
        versionId,
        relativePath: "project/nested/report-asset.txt",
        expectedSha256: sha256,
        expectedByteLength: payload.byteLength,
        sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      });
      assert.equal(published.status, "published");
      assert.equal(published.newlyPublished, true);
      assert.equal(published.countedBytes, payload.byteLength);

      // 2. 来宾容器无需重启即刻可读，且仍隔离 staging/host-meta 与只读边界
      const guestCheck = await execGuest(
        guestId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/project/nested/report-asset.txt`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_STAGING_SUBDIR}`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/${SHARED_ASSETS_HOST_META_SUBDIR}`,
          `if echo mutate > ${SHARED_ASSETS_MOUNT_PATH}/project/nested/report-asset.txt 2>/dev/null; then exit 91; fi`,
        ].join(" && "),
      );
      assert.equal(guestCheck, "real-docker-helper-publish-on-demand-1773");

      // 3. 同 Attempt 幂等重放
      const replay = await manager.publishOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt,
        versionId,
        relativePath: "project/nested/report-asset.txt",
        expectedSha256: sha256,
        expectedByteLength: payload.byteLength,
        sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      });
      assert.equal(replay.status, "already_published");
      assert.equal(replay.newlyPublished, false);
      assert.equal(replay.countedBytes, 0);

      // 4. 临界区复核拒绝：published/ 零残留
      await assert.rejects(
        manager.publishOnDemand({
          jobId,
          attemptId,
          generation,
          allocationReceipt,
          versionId: randomUUID(),
          relativePath: "project/blocked/denied.txt",
          expectedSha256: sha256,
          expectedByteLength: payload.byteLength,
          sourcePath,
          verifyBeforePublish: () => ({ ok: false, reason: "revoked" }),
        }),
        (err: unknown) => err instanceof OnDemandPublishError && err.code === "PRE_PUBLISH_CHECK_REJECTED",
      );
      const absentCheck = await execGuest(
        guestId,
        `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/blocked && echo CLEAN_REJECT`,
      );
      assert.equal(absentCheck, "CLEAN_REJECT");

      // 5. 只读对账（-v <vol>:/assets:ro）验证已交付与未交付
      const reconciled = await manager.reconcileOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt,
        versionId,
        relativePath: "project/nested/report-asset.txt",
        expectedSha256: sha256,
        expectedByteLength: payload.byteLength,
      });
      assert.equal(reconciled.status, "visible_verified");
      assert.equal(reconciled.canSettleDelivered, true);
      assert.equal(reconciled.autoReplayAllowed, false);

      const reconciledAbsent = await manager.reconcileOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt,
        versionId: randomUUID(),
        relativePath: "project/blocked/denied.txt",
        expectedSha256: sha256,
        expectedByteLength: payload.byteLength,
      });
      assert.equal(reconciledAbsent.status, "not_visible");
      assert.equal(reconciledAbsent.reason, "target_absent");
      assert.equal(reconciledAbsent.autoReplayAllowed, false);

      // 6. 真实 Docker 崩溃恢复顺序：卷里仅存在版本 A 的 claim -> 拒绝版本 B 且不留新 attempt -> A 可恢复发布
      const crashRelPath = "project/crash-recovery/item.txt";
      const crashVersionA = randomUUID();
      const crashVersionB = randomUUID();
      const crashClaimFile = claimFileNameFor(crashRelPath);
      const crashClaimJson = JSON.stringify({
        schema: SHARED_ASSETS_VOLUME_META_SCHEMA,
        jobId,
        volumeGeneration: generation,
        versionId: crashVersionA,
        relativePath: crashRelPath,
        sha256,
        byteLength: payload.byteLength,
      });
      await execFileP("docker", [
        "run", "--pull=never", "--rm", "--network", "none",
        "-v", `${preparedVolume!}:/assets`,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-eu", "-c",
        `mkdir -p /assets/${SHARED_ASSETS_HOST_META_SUBDIR}/claims && printf '%s\\n' "$1" > "/assets/${SHARED_ASSETS_HOST_META_SUBDIR}/claims/$2"`,
        "seed",
        crashClaimJson,
        crashClaimFile,
      ]);
      await assert.rejects(
        manager.publishOnDemand({
          jobId,
          attemptId,
          generation,
          allocationReceipt,
          versionId: crashVersionB,
          relativePath: crashRelPath,
          expectedSha256: sha256,
          expectedByteLength: payload.byteLength,
          sourcePath,
          verifyBeforePublish: () => ({ ok: true }),
        }),
        (err: unknown) => err instanceof OnDemandPublishError && err.code === "TARGET_VERSION_CONFLICT",
      );
      const recoveredReal = await manager.publishOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt,
        versionId: crashVersionA,
        relativePath: crashRelPath,
        expectedSha256: sha256,
        expectedByteLength: payload.byteLength,
        sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      });
      assert.equal(recoveredReal.status, "published");
      assert.equal(recoveredReal.newlyPublished, true);
      assert.equal(
        await execGuest(guestId, `cat ${SHARED_ASSETS_MOUNT_PATH}/${crashRelPath}`),
        "real-docker-helper-publish-on-demand-1773",
      );

      await execFileP("docker", ["rm", "-f", guestId]);
      guestId = "";
      await manager.removeForJob(jobId, generation, undefined, allocationReceipt);
      preparedVolume = null;
      await assert.rejects(execFileP("docker", ["volume", "inspect", onDemandSharedAssetsVolumeName(generation)]));
    } finally {
      if (guestId) await execFileP("docker", ["rm", "-f", guestId]).catch(() => undefined);
      if (preparedVolume) await manager.removeForJob(jobId, generation, undefined, allocationReceipt).catch(() => undefined);
      await rm(temp, { recursive: true, force: true });
    }
  },
);
