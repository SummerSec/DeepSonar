import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  DockerSharedAssetsVolumeManager,
  SHARED_ASSETS_GENERATION_LABEL,
} from "./shared-assets-volume.js";
import { SHARED_ASSETS_JOB_LABEL, SHARED_ASSETS_VOLUME_LABEL } from "./runtime-shared.js";
import { readDockerWorkspaceFile } from "./runtime-docker.js";

const execFileP = promisify(execFile);
const enabled = process.env.RUN_DOCKER_SHARED_ASSETS_TEST === "1";

test("Docker shared-assets volume is labeled, mounted read-only, and removed", { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" }, async () => {
  await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
  const manager = new DockerSharedAssetsVolumeManager(DEFAULT_SHARED_ASSETS_HELPER_IMAGE);
  const jobId = randomUUID();
  const generation = randomUUID();
  const expectedName = `deepsonar-assets-g${generation.replaceAll("-", "")}`;
  const temp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-test-"));
  const source = path.join(temp, "fixture.txt");
  await writeFile(source, "immutable fixture\n", "utf8");
  let volume: string | null = null;
  try {
    volume = await manager.prepare({
      jobId, generation,
      files: [{ sourcePath: source, relativePath: "project/fixture.txt" }],
      catalog: { version: 1, readonly: true, assets: [{ key: "fixture.txt" }] },
    });
    assert.equal(volume, expectedName);
    const { stdout } = await execFileP("docker", [
      "run", "--pull=never", "--rm",
      "--mount", `type=volume,source=${volume},target=/workspace/.deepsonar/shared,readonly,volume-subpath=published`,
      "--entrypoint", "/bin/sh",
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      "-c",
      "cat /workspace/.deepsonar/shared/project/fixture.txt; cat /workspace/.deepsonar/shared/catalog.json; if test -e /workspace/.deepsonar/shared/staging || test -e /workspace/.deepsonar/shared/host-meta; then exit 92; fi; if echo changed > /workspace/.deepsonar/shared/project/fixture.txt 2>/dev/null; then exit 91; fi",
    ]);
    assert.match(stdout, /immutable fixture/);
    assert.match(stdout, /\"readonly\": true/);
    assert.equal((await manager.listManaged()).some((item) => item.jobId === jobId), true);
    await manager.removeForJob(jobId);
    volume = null;
    await assert.rejects(execFileP("docker", ["volume", "inspect", expectedName]));
  } finally {
    if (volume) await manager.removeForJob(jobId).catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
  }
});

test("Docker generations coexist; stale prepare/cleanup cannot remove the new mounted volume", { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" }, async () => {
  await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
  const manager = new DockerSharedAssetsVolumeManager(DEFAULT_SHARED_ASSETS_HELPER_IMAGE);
  const jobId = randomUUID();
  const firstGeneration = randomUUID();
  const nextGeneration = randomUUID();
  const temp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-generations-"));
  const sourcePath = path.join(temp, "fixture.txt");
  await writeFile(sourcePath, "generation-safe\n");
  const input = { jobId, files: [{ sourcePath, relativePath: "fixture.txt" }], catalog: {} };
  let containerId = "";
  try {
    const first = await manager.prepare({ ...input, generation: firstGeneration });
    const second = await manager.prepare({ ...input, generation: nextGeneration });
    assert.notEqual(first, second);
    assert.equal((await manager.listManaged()).filter((item) => item.jobId === jobId).length, 2);
    const container = await execFileP("docker", ["create", "--pull=never", "--network", "none", "-v", `${second}:/assets:ro`, DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
    containerId = container.stdout.trim();
    await manager.removeForJob(jobId, firstGeneration);
    const lost = new Error("lifecycle session lost");
    await assert.rejects(manager.prepare({ ...input, generation: randomUUID(), assertCurrent: async () => { throw lost; } }), (error: unknown) => error === lost);
    await assert.rejects(manager.removeForJob(jobId, nextGeneration, async () => { throw lost; }), (error: unknown) => error === lost);
    assert.deepEqual((await manager.listManaged()).filter((item) => item.jobId === jobId).map((item) => item.volumeName), [second]);
    await execFileP("docker", ["start", "-a", containerId]);
    await execFileP("docker", ["volume", "inspect", second!]);
  } finally {
    if (containerId) await execFileP("docker", ["rm", "-f", containerId]);
    await manager.removeForJob(jobId);
    await rm(temp, { recursive: true, force: true });
  }
});

test("Docker Agent publish reads one bounded regular-file descriptor", { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" }, async () => {
  await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
  const name = `deepsonar-assets-read-${randomUUID()}`;
  let containerId = "";
  try {
    const { stdout } = await execFileP("docker", [
      "run", "--pull=never", "-d", "--name", name, "--network", "none", "--entrypoint", "/bin/sh", DEFAULT_SHARED_ASSETS_HELPER_IMAGE, "-c",
      "mkdir -p /workspace/.deepsonar/shared; printf safe-file > /workspace/result.txt; printf secret > /workspace/.deepsonar/shared/secret.txt; ln -s /workspace/.deepsonar/shared/secret.txt /workspace/link.txt; dd if=/dev/zero of=/workspace/large.bin bs=32 count=1 2>/dev/null; sleep 120",
    ]);
    containerId = stdout.trim();
    await execFileP("docker", ["exec", containerId, "/bin/sh", "-c", "for i in $(seq 1 50); do test -f /workspace/result.txt && exit 0; sleep 0.1; done; exit 1"]);
    assert.equal((await readDockerWorkspaceFile(containerId, "/workspace/result.txt", 32)).toString("utf8"), "safe-file");
    await assert.rejects(readDockerWorkspaceFile(containerId, "/workspace/large.bin", 16), /asset_file_too_large/);
    await assert.rejects(readDockerWorkspaceFile(containerId, "/workspace/link.txt", 32), /shared_asset_source_not_regular_file|shared_asset_source_path_forbidden/);
  } finally {
    if (containerId) await execFileP("docker", ["rm", "-f", containerId]).catch(() => undefined);
  }
});

test("Docker allocation receipt protects mounted volumes, rejects mismatches/replacements, and reclaims idempotently", { skip: enabled ? false : "set RUN_DOCKER_SHARED_ASSETS_TEST=1" }, async () => {
  await execFileP("docker", ["pull", DEFAULT_SHARED_ASSETS_HELPER_IMAGE]);
  const manager = new DockerSharedAssetsVolumeManager(DEFAULT_SHARED_ASSETS_HELPER_IMAGE);
  const jobId = randomUUID();
  const generation = randomUUID();
  const allocationReceipt = "1489001";
  const wrongReceipt = "1489002";
  const expectedName = `deepsonar-assets-g${generation.replaceAll("-", "")}`;
  const temp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-receipt-"));
  const sourcePath = path.join(temp, "fixture.txt");
  await writeFile(sourcePath, "receipt-protected\n", "utf8");
  let containerId = "";
  try {
    // 1. prepare 写入标签后，真实 listManaged() 准确读回 allocationReceipt、jobId、generation
    const prepared = await manager.prepare({
      jobId,
      generation,
      allocationReceipt,
      files: [{ sourcePath, relativePath: "project/fixture.txt" }],
      catalog: { version: 1, readonly: true },
    });
    assert.equal(prepared, expectedName);
    const found = (await manager.listManaged()).find((item) => item.volumeName === expectedName);
    assert.ok(found, "prepared volume must appear in real Docker listManaged()");
    assert.equal(found.jobId, jobId);
    assert.equal(found.generation, generation);
    assert.equal(found.allocationReceipt, allocationReceipt);

    // 2. 真实容器只读挂载该卷期间，removeForJob 必须失败（非强制 docker volume rm 保护已挂载卷）且卷仍然存在
    const { stdout: cid } = await execFileP("docker", [
      "run", "--pull=never", "-d", "--network", "none",
      "-v", `${expectedName}:/workspace/.deepsonar/shared:ro`,
      "--entrypoint", "/bin/sh",
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      "-c", "sleep 120",
    ]);
    containerId = cid.trim();
    let assertCalls = 0;
    await assert.rejects(
      manager.removeForJob(jobId, generation, async () => { assertCalls += 1; }, allocationReceipt),
    );
    assert.ok(assertCalls >= 1);
    await execFileP("docker", ["volume", "inspect", expectedName]);

    // 3. 容器销毁卸载后，传入错误 allocationReceipt 时 removeForJob 抛错拒绝删除且卷仍存在
    await execFileP("docker", ["rm", "-f", containerId]);
    containerId = "";
    await assert.rejects(
      manager.removeForJob(jobId, generation, async () => {}, wrongReceipt),
      /allocation receipt changed/,
    );
    await execFileP("docker", ["volume", "inspect", expectedName]);

    // 4. 传入匹配 allocationReceipt 时 removeForJob 成功回收卷，再次调用幂等成功
    await manager.removeForJob(jobId, generation, async () => {}, allocationReceipt);
    await assert.rejects(execFileP("docker", ["volume", "inspect", expectedName]));
    await manager.removeForJob(jobId, generation, async () => {}, allocationReceipt);

    // 5. 创建无回执或不同回执的同代替换卷时，凭原 allocationReceipt 调用 removeForJob 拒绝删除并保留替换卷
    await execFileP("docker", [
      "volume", "create", "--driver", "local",
      "--label", `${SHARED_ASSETS_VOLUME_LABEL}=true`,
      "--label", `${SHARED_ASSETS_JOB_LABEL}=${jobId}`,
      "--label", `${SHARED_ASSETS_GENERATION_LABEL}=${generation}`,
      expectedName,
    ]);
    const unlabeledReplacement = (await manager.listManaged()).find((item) => item.volumeName === expectedName);
    assert.ok(unlabeledReplacement);
    assert.equal(unlabeledReplacement.allocationReceipt, undefined);
    await assert.rejects(
      manager.removeForJob(jobId, generation, async () => {}, allocationReceipt),
      /allocation receipt changed/,
    );
    await execFileP("docker", ["volume", "inspect", expectedName]);

    await execFileP("docker", ["volume", "rm", expectedName]);
    await manager.prepare({
      jobId,
      generation,
      allocationReceipt: wrongReceipt,
      files: [{ sourcePath, relativePath: "project/fixture.txt" }],
      catalog: { version: 1, readonly: true },
    });
    await assert.rejects(
      manager.removeForJob(jobId, generation, async () => {}, allocationReceipt),
      /allocation receipt changed/,
    );
    await execFileP("docker", ["volume", "inspect", expectedName]);
  } finally {
    if (containerId) await execFileP("docker", ["rm", "-f", containerId]).catch(() => undefined);
    await execFileP("docker", ["volume", "rm", expectedName]).catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
  }
});
