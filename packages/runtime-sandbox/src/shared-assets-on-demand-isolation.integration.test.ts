/**
 * 提案 #1668 反例 10 / 14 / 20 与 ADR-0033 §7：
 * 真实 Docker 守护进程下的「发布子树只读挂载隔离与来宾首次可见性」实证（mount-isolation probe）。
 *
 * 诚实范围边界：
 * - 本测试验证真实 Docker daemon 下 bind `published/` 与原生命名卷 `volume-subpath=published` 的
 *   只读挂载隔离、兄弟 `staging/` 与 `host-meta/` 对来宾不可见、不重启来宾容器下的同文件系统硬链接
 *   首次曝光与 `EEXIST` 不可覆盖、摘要不符写前拒绝零残留，以及双代际卷隔离与重复清理；
 * - 本测试不以无归属字节比对或局部布尔量冒充 `#1734` 三层归属链（`publishFrozenAssetOnce` /
 *   `reconcilePendingPublish`）与阶段 C 数据库撤权事务交错验收；控制面撤权与 `job_attempt_effects`
 *   禁重放对账待 `#1734` 与阶段 C PR 合入 `main` 后接入真实原语端到端实证。
 *
 * 运行前提：RUN_DOCKER_SHARED_ASSETS_TEST=1 且宿主机具备可用 Docker daemon。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  SHARED_ASSETS_GENERATION_LABEL,
} from "./shared-assets-volume.js";
import {
  SHARED_ASSETS_JOB_LABEL,
  SHARED_ASSETS_MOUNT_PATH,
  SHARED_ASSETS_VOLUME_LABEL,
} from "./runtime-shared.js";

const execFileP = promisify(execFile);
const enabled = process.env.RUN_DOCKER_SHARED_ASSETS_TEST === "1";

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 仅用于挂载隔离探针的同卷硬链接曝光步骤：先写兄弟 staging 并校验长度/SHA-256，仅以 link() 首次曝光。 */
async function stageAndHardlinkOnce(input: {
  volumeRoot: string;
  relativePath: string;
  bytes: Buffer;
  expectedSha256: string;
}): Promise<"published" | "sha_mismatch" | "exists"> {
  const stagingDir = path.join(input.volumeRoot, "staging");
  const publishedDir = path.join(input.volumeRoot, "published");
  const stagedPath = path.join(stagingDir, `stage-${randomUUID()}.tmp`);
  const targetPath = path.join(publishedDir, ...input.relativePath.split("/"));

  await writeFile(stagedPath, input.bytes, { flag: "wx" });
  try {
    const written = await readFile(stagedPath);
    if (written.length !== input.bytes.length || sha256Hex(written) !== input.expectedSha256) {
      await unlink(stagedPath).catch(() => undefined);
      return "sha_mismatch";
    }
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await link(stagedPath, targetPath);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : "";
      if (code === "EEXIST") {
        await unlink(stagedPath).catch(() => undefined);
        return "exists";
      }
      throw error;
    }
    await unlink(stagedPath);
    return "published";
  } catch (error) {
    await unlink(stagedPath).catch(() => undefined);
    throw error;
  }
}

async function execGuest(containerId: string, script: string): Promise<string> {
  const { stdout } = await execFileP("docker", ["exec", containerId, "/bin/sh", "-eu", "-c", script]);
  return stdout;
}

test(
  "Docker 挂载隔离实证（bind）：published/ 只读子树隔离、兄弟 staging 不可见、硬链接实时曝光、不可覆盖与摘要不符零残留（反例 10/14/20）",
  { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" },
  async () => {
    await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
    const volumeRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-docker-ondemand-"));
    const publishedDir = path.join(volumeRoot, "published");
    const stagingDir = path.join(volumeRoot, "staging");
    const hostMetaDir = path.join(volumeRoot, "host-meta");
    let containerId = "";

    try {
      await mkdir(publishedDir, { recursive: true });
      await mkdir(stagingDir, { recursive: true });
      await mkdir(hostMetaDir, { recursive: true });

      // 写入兄弟 staging 探针与宿主私有元数据，验证来宾永远无法触达
      await writeFile(path.join(stagingDir, "secret-staging.tmp"), "host-only-staging-probe\n", "utf8");
      await writeFile(path.join(hostMetaDir, "volume-meta.json"), JSON.stringify({ generation: "gen-1" }), "utf8");
      // 初始 0 必需文件：静态清单仅记录初始空集，绝不暴露候选全集
      await writeFile(
        path.join(publishedDir, "catalog.json"),
        JSON.stringify({ version: 2, readonly: true, initial_delivered: [] }),
        "utf8",
      );

      const { stdout: cid } = await execFileP("docker", [
        "run", "--pull=never", "-d", "--network", "none",
        "--mount", `type=bind,source=${publishedDir},target=${SHARED_ASSETS_MOUNT_PATH},readonly`,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-c", "sleep 180",
      ]);
      containerId = cid.trim();

      // 1. 核验 docker inspect 挂载表严格仅暴露 published/ 且只读
      const { stdout: inspectRaw } = await execFileP("docker", ["inspect", containerId]);
      const inspected = JSON.parse(inspectRaw) as Array<{
        Mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }>;
      }>;
      const mounts = inspected[0]!.Mounts;
      const sharedMounts = mounts.filter((m) => m.Destination === SHARED_ASSETS_MOUNT_PATH);
      assert.equal(sharedMounts.length, 1);
      assert.equal(sharedMounts[0]!.RW, false);
      assert.equal(path.resolve(sharedMounts[0]!.Source), path.resolve(publishedDir));
      assert.equal(mounts.some((m) => path.resolve(m.Source) === path.resolve(volumeRoot)), false);
      assert.equal(mounts.some((m) => path.resolve(m.Source).startsWith(path.resolve(stagingDir))), false);

      // 2. 来宾侧初始核验：零初始原件、兄弟 staging 与 host-meta 均不可见、只读不可写
      const initialProbe = await execGuest(
        containerId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/catalog.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/staging/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../staging/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../host-meta/volume-meta.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/.staging`,
          `if echo tamper > ${SHARED_ASSETS_MOUNT_PATH}/tamper.txt 2>/dev/null; then exit 91; fi`,
          "echo INITIAL_ISOLATION_OK",
        ].join(" && "),
      );
      assert.match(initialProbe, /INITIAL_ISOLATION_OK/);

      // 3. 摘要不符（反例 14）：在进 published/ 前拒绝，来宾不可见且 staging 无残留新临时文件
      const badContent = Buffer.from("corrupted-bytes-fixture", "utf8");
      const badPublish = await stageAndHardlinkOnce({
        volumeRoot,
        relativePath: "project/bad.bin",
        bytes: badContent,
        expectedSha256: sha256Hex("expected-other-bytes"),
      });
      assert.equal(badPublish, "sha_mismatch");
      const badProbe = await execGuest(
        containerId,
        `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/bad.bin && echo BAD_ABSENT_OK`,
      );
      assert.match(badProbe, /BAD_ABSENT_OK/);
      assert.deepEqual(await readdir(stagingDir), ["secret-staging.tmp"]);

      // 4. 运行中同文件系统硬链接曝光：不重启来宾容器即可直接读到精确字节
      const ordersPayload = Buffer.from(
        JSON.stringify({ openapi: "3.1.0", info: { title: "Synthetic Orders", version: "3.0.0" }, paths: {} }),
        "utf8",
      );
      const ordersSha = sha256Hex(ordersPayload);
      const published = await stageAndHardlinkOnce({
        volumeRoot,
        relativePath: "project/orders.openapi.json",
        bytes: ordersPayload,
        expectedSha256: ordersSha,
      });
      assert.equal(published, "published");

      const guestRead = await execGuest(
        containerId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/project/unused-candidate.bin`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/staging/secret-staging.tmp`,
        ].join(" && "),
      );
      assert.equal(sha256Hex(guestRead), ordersSha);
      assert.deepEqual(await readdir(stagingDir), ["secret-staging.tmp"]);

      // 5. 不可覆盖：再次以异内容硬链接同一目标路径必被内核拒绝（EEXIST），来宾所见原字节不受污染
      const overwrite = await stageAndHardlinkOnce({
        volumeRoot,
        relativePath: "project/orders.openapi.json",
        bytes: Buffer.from("{\"tampered\":true}", "utf8"),
        expectedSha256: sha256Hex("{\"tampered\":true}"),
      });
      assert.equal(overwrite, "exists");
      const guestAfterOverwrite = await execGuest(
        containerId,
        `cat ${SHARED_ASSETS_MOUNT_PATH}/project/orders.openapi.json`,
      );
      assert.equal(sha256Hex(guestAfterOverwrite), ordersSha);
    } finally {
      if (containerId) await execFileP("docker", ["rm", "-f", containerId]).catch(() => undefined);
      await rm(volumeRoot, { recursive: true, force: true });
    }
  },
);

test(
  "Docker 挂载隔离实证（volume-subpath）：原生命名卷 published 子树只读隔离、硬链接实时曝光与双代际清理（反例 10/20）",
  { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" },
  async () => {
    await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
    const jobId = randomUUID();
    const gen1 = randomUUID();
    const gen2 = randomUUID();
    const vol1 = `deepsonar-assets-g${gen1.replaceAll("-", "")}`;
    const vol2 = `deepsonar-assets-g${gen2.replaceAll("-", "")}`;
    let guestId = "";

    const createLabeledVolume = async (name: string, generation: string) => {
      await execFileP("docker", [
        "volume", "create", "--driver", "local",
        "--label", `${SHARED_ASSETS_VOLUME_LABEL}=true`,
        "--label", `${SHARED_ASSETS_JOB_LABEL}=${jobId}`,
        "--label", `${SHARED_ASSETS_GENERATION_LABEL}=${generation}`,
        name,
      ]);
    };

    try {
      await createLabeledVolume(vol1, gen1);
      await createLabeledVolume(vol2, gen2);

      // 宿主 helper 在 vol2 卷根初始化 published/、staging/、host-meta/
      await execFileP("docker", [
        "run", "--pull=never", "--rm", "--network", "none",
        "-v", `${vol2}:/vol`,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-eu", "-c",
        [
          "mkdir -p /vol/published /vol/staging /vol/host-meta",
          "printf 'secret-staging-in-volume\\n' > /vol/staging/secret-staging.tmp",
          `printf '{"generation":"${gen2}"}\\n' > /vol/host-meta/volume-meta.json`,
          "printf '{\"version\":2,\"readonly\":true,\"initial_delivered\":[]}\\n' > /vol/published/catalog.json",
        ].join(" && "),
      ]);

      // 启动来宾容器：仅以 volume-subpath=published 只读挂载发布子树
      const { stdout: cid } = await execFileP("docker", [
        "run", "--pull=never", "-d", "--network", "none",
        "--mount", `type=volume,source=${vol2},target=${SHARED_ASSETS_MOUNT_PATH},readonly,volume-subpath=published`,
        "--entrypoint", "/bin/sh",
        DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
        "-c", "sleep 180",
      ]);
      guestId = cid.trim();

      // 核对 docker inspect 含 published subpath 且 RW=false
      const { stdout: inspectRaw } = await execFileP("docker", ["inspect", guestId]);
      const inspected = JSON.parse(inspectRaw) as Array<{
        Mounts: Array<{ Type: string; Name?: string; Destination: string; RW: boolean; Subpath?: string; VolumeOptions?: { Subpath?: string } }>;
      }>;
      const mount = inspected[0]!.Mounts.find((m) => m.Destination === SHARED_ASSETS_MOUNT_PATH);
      assert.ok(mount, "来宾容器必须存在共享资产挂载点");
      assert.equal(mount.Type, "volume");
      assert.equal(mount.Name, vol2);
      assert.equal(mount.RW, false);
      const observedSubpath = mount.Subpath ?? mount.VolumeOptions?.Subpath;
      assert.equal(observedSubpath, "published");

      // 来宾侧验证 staging 与 host-meta 不可见、挂载点只读
      const isolated = await execGuest(
        guestId,
        [
          `cat ${SHARED_ASSETS_MOUNT_PATH}/catalog.json`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/staging/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../staging/secret-staging.tmp`,
          `test ! -e ${SHARED_ASSETS_MOUNT_PATH}/../host-meta/volume-meta.json`,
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
          `printf '%s' '${syntheticLive}' > /vol/staging/live.tmp`,
          "mkdir -p /vol/published/project",
          "ln /vol/staging/live.tmp /vol/published/project/live.txt",
          "rm /vol/staging/live.tmp",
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
