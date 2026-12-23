import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  DockerCommandExitError,
  DockerCommandTimeoutError,
  DockerSharedAssetsVolumeManager,
} from "./shared-assets-volume.js";
import {
  SHARED_ASSETS_HOST_META_SUBDIR,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
} from "./shared-assets-on-demand-volume.js";
import {
  DockerSharedAssetsCasVolumeManager,
  SHARED_ASSETS_CAS_CATALOG_SHA_LABEL,
  SHARED_ASSETS_CAS_DIGEST_LABEL,
  SHARED_ASSETS_CAS_FILE_COUNT_LABEL,
  SHARED_ASSETS_CAS_READY_FILE,
  SHARED_ASSETS_CAS_SCHEMA,
  SHARED_ASSETS_CAS_SCHEMA_LABEL,
  SHARED_ASSETS_CAS_SCOPE_HASH_LABEL,
  SHARED_ASSETS_CAS_VOLUME_LABEL,
  assertSharedAssetsCasVolumeOwnership,
  buildCasReadonlyVerifyScript,
  computeSharedAssetsCasDigest,
  isEligibleForSharedAssetsCas,
  isSharedAssetsCasVolumeName,
  sharedAssetsCasVolumeName,
} from "./shared-assets-cas-volume.js";

const JOB_A = "11111111-1111-4111-8111-111111111111";
const JOB_B = "22222222-2222-4222-8222-222222222222";

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

interface FakeDockerVolume {
  Name: string;
  Driver: string;
  Scope: string;
  Labels: Record<string, string>;
  CreatedAt: string;
  stagedFiles?: Map<string, Buffer>;
}

function createFakeDockerHarness() {
  const volumes = new Map<string, FakeDockerVolume>();
  const containers = new Map<string, { id: string; name: string; labels: Record<string, string>; volumeName: string }>();
  const calls: string[][] = [];
  const copyCalls: string[][] = [];
  let verifyStdoutOverride: ((volume: FakeDockerVolume, script: string) => Promise<string> | string) | null = null;
  let copyFailOnce = false;
  let removeVolumeFail = false;

  const parseLabels = (args: string[]): Record<string, string> => {
    const labels: Record<string, string> = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--label" && i + 1 < args.length) {
        const raw = args[i + 1]!;
        const eq = raw.indexOf("=");
        if (eq > 0) labels[raw.slice(0, eq)] = raw.slice(eq + 1);
      }
    }
    return labels;
  };

  const executeDocker = async (...args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "inspect") return "[]";
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      volumes.set(name, {
        Name: name,
        Driver: "local",
        Scope: "local",
        Labels: parseLabels(args),
        CreatedAt: "2026-12-24T00:00:00Z",
      });
      return name;
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      const name = args[2]!;
      const vol = volumes.get(name);
      if (!vol) throw new DockerCommandExitError(args, 1, `Error: No such volume: ${name}`);
      return JSON.stringify(vol);
    }
    if (args[0] === "volume" && args[1] === "ls") {
      const filterIdx = args.indexOf("--filter");
      const filter = filterIdx >= 0 ? args[filterIdx + 1] : "";
      const names = [...volumes.values()]
        .filter((vol) => {
          if (!filter?.startsWith("label=")) return true;
          const [k, v] = filter.slice("label=".length).split("=");
          return k ? vol.Labels[k] === v : true;
        })
        .map((vol) => vol.Name);
      return names.join("\n");
    }
    if (args[0] === "volume" && args[1] === "rm") {
      const name = args[2]!;
      if (removeVolumeFail) throw new DockerCommandExitError(args, 1, `volume ${name} is in use`);
      if (!volumes.has(name)) throw new DockerCommandExitError(args, 1, `Error: No such volume: ${name}`);
      volumes.delete(name);
      return name;
    }
    if (args[0] === "create") {
      const nameIdx = args.indexOf("--name");
      const name = args[nameIdx + 1]!;
      const volIdx = args.indexOf("-v");
      const volSpec = args[volIdx + 1] ?? "";
      const volumeName = volSpec.split(":")[0]!;
      const id = sha256(`container:${name}`);
      containers.set(name, { id, name, labels: parseLabels(args), volumeName });
      return id;
    }
    if (args[0] === "inspect" || (args[0] === "container" && args[1] === "inspect")) {
      const name = args[0] === "container" ? args[2]! : args[1]!;
      const ctr = containers.get(name);
      if (!ctr) throw new DockerCommandExitError(args, 1, `Error: No such container: ${name}`);
      return JSON.stringify({
        Id: ctr.id,
        Name: `/${ctr.name}`,
        Config: { Labels: ctr.labels, Image: DEFAULT_SHARED_ASSETS_HELPER_IMAGE },
        Mounts: [{ Type: "volume", Name: ctr.volumeName, Destination: "/assets" }],
        State: { Running: false },
      });
    }
    if (args[0] === "rm") {
      const target = args.at(-1)!;
      let removed = false;
      for (const [k, v] of containers.entries()) {
        if (k === target || v.id === target) {
          containers.delete(k);
          removed = true;
        }
      }
      if (!removed) throw new DockerCommandExitError(args, 1, `Error: No such container: ${target}`);
      return target;
    }
    if (args[0] === "run") {
      const volIdx = args.indexOf("-v");
      const volSpec = args[volIdx + 1] ?? "";
      const volumeName = volSpec.split(":")[0]!;
      const vol = volumes.get(volumeName);
      if (!vol) throw new DockerCommandExitError(args, 1, `Error: No such volume: ${volumeName}`);
      const script = args.at(-1)!;
      if (verifyStdoutOverride) return await verifyStdoutOverride(vol, script);
      const ready = vol.stagedFiles?.get(`${SHARED_ASSETS_HOST_META_SUBDIR}/${SHARED_ASSETS_CAS_READY_FILE}`);
      if (!ready) throw new DockerCommandExitError(args, 1, "missing cas-ready.json");
      return ready.toString("utf8");
    }
    throw new Error(`unexpected docker command: ${args.join(" ")}`);
  };

  const executeCopy = async (...args: string[]): Promise<string> => {
    copyCalls.push(args);
    if (copyFailOnce) {
      copyFailOnce = false;
      throw new DockerCommandExitError(args, 1, "simulated docker cp disk failure");
    }
    const srcArg = args[1]!;
    const dstArg = args[2]!;
    const stagingDir = srcArg.endsWith(`${path.sep}.`) ? srcArg.slice(0, -2) : srcArg;
    const containerId = dstArg.split(":")[0]!;
    const ctr = [...containers.values()].find((item) => item.id === containerId || item.name === containerId);
    assert.ok(ctr, `copy target container ${containerId} must exist`);
    const vol = volumes.get(ctr.volumeName);
    assert.ok(vol, `copy target volume ${ctr.volumeName} must exist`);
    // 验证 published 与 host-meta 物理分离：published 下严禁包含 host-meta / staging / .staging
    const publishedDir = path.join(stagingDir, SHARED_ASSETS_PUBLISHED_SUBDIR);
    assert.equal(existsSync(path.join(publishedDir, SHARED_ASSETS_HOST_META_SUBDIR)), false);
    assert.equal(existsSync(path.join(publishedDir, "staging")), false);
    assert.equal(existsSync(path.join(publishedDir, ".staging")), false);
    const readyPath = path.join(stagingDir, SHARED_ASSETS_HOST_META_SUBDIR, SHARED_ASSETS_CAS_READY_FILE);
    const catalogPath = path.join(publishedDir, "catalog.json");
    const stagedFiles = new Map<string, Buffer>();
    if (existsSync(readyPath)) {
      stagedFiles.set(`${SHARED_ASSETS_HOST_META_SUBDIR}/${SHARED_ASSETS_CAS_READY_FILE}`, await readFile(readyPath));
    }
    stagedFiles.set(`${SHARED_ASSETS_PUBLISHED_SUBDIR}/catalog.json`, await readFile(catalogPath));
    vol.stagedFiles = stagedFiles;
    return "";
  };

  return {
    volumes,
    containers,
    calls,
    copyCalls,
    executeDocker,
    executeCopy,
    setVerifyOverride(fn: ((volume: FakeDockerVolume, script: string) => Promise<string> | string) | null) {
      verifyStdoutOverride = fn;
    },
    failNextCopy() {
      copyFailOnce = true;
    },
    setRemoveVolumeFail(flag: boolean) {
      removeVolumeFail = flag;
    },
  };
}

test("CAS 摘要计算具备确定性、项目作用域隔离并拒绝非法路径与冲突清单", () => {
  const fileA = { sourcePath: "/tmp/a", relativePath: "project/specs/auth.md", sha256: "a".repeat(64), byteLength: 100 };
  const fileB = { sourcePath: "/tmp/b", relativePath: "project/bin/app.so", sha256: "b".repeat(64), byteLength: 2048 };
  const d1 = computeSharedAssetsCasDigest({
    scopeKey: "project:00000000-0000-4000-8000-000000000001",
    files: [fileB, fileA],
    catalog: { b: 2, a: 1 },
  });
  const d2 = computeSharedAssetsCasDigest({
    scopeKey: "project:00000000-0000-4000-8000-000000000001",
    files: [fileA, fileB],
    catalog: { a: 1, b: 2 },
  });
  assert.equal(d1.digest, d2.digest);
  assert.equal(d1.volumeName, d2.volumeName);
  assert.equal(isSharedAssetsCasVolumeName(d1.volumeName), true);
  assert.equal(sharedAssetsCasVolumeName(d1.digest), d1.volumeName);

  // 不同项目 scopeKey 即使文件与 catalog 完全一致，也必须映射到不同 CAS 卷（严禁跨项目复挂）。
  const otherProject = computeSharedAssetsCasDigest({
    scopeKey: "project:00000000-0000-4000-8000-000000000002",
    files: [fileA, fileB],
    catalog: { a: 1, b: 2 },
  });
  assert.notEqual(otherProject.digest, d1.digest);
  assert.notEqual(otherProject.volumeName, d1.volumeName);

  // catalog 任意变化必须触发不同摘要。
  const changedCatalog = computeSharedAssetsCasDigest({
    scopeKey: "project:00000000-0000-4000-8000-000000000001",
    files: [fileA, fileB],
    catalog: { a: 1, b: 3 },
  });
  assert.notEqual(changedCatalog.digest, d1.digest);

  // 拒绝路径穿越、保留前缀、重复路径、文件与目录前缀冲突。
  assert.throws(() => computeSharedAssetsCasDigest({
    scopeKey: "project:1",
    files: [{ ...fileA, relativePath: "../etc/passwd" }],
    catalog: {},
  }));
  assert.throws(() => computeSharedAssetsCasDigest({
    scopeKey: "project:1",
    files: [{ ...fileA, relativePath: "catalog.json" }],
    catalog: {},
  }));
  assert.throws(() => computeSharedAssetsCasDigest({
    scopeKey: "project:1",
    files: [{ ...fileA, relativePath: "host-meta/cas-ready.json" }],
    catalog: {},
  }));
  assert.throws(() => computeSharedAssetsCasDigest({
    scopeKey: "project:1",
    files: [fileA, { ...fileA }],
    catalog: {},
  }), /duplicate_path/);
  assert.throws(() => computeSharedAssetsCasDigest({
    scopeKey: "project:1",
    files: [
      { ...fileA, relativePath: "project/a" },
      { ...fileB, relativePath: "project/a/child.txt" },
    ],
    catalog: {},
  }), /shared_assets_manifest_conflict/);
});

test("DockerSharedAssetsCasVolumeManager 拒绝可变 helper 镜像、首次安全物化且热命中实现 0 busybox / 0 拷贝复挂", async () => {
  assert.throws(() => new DockerSharedAssetsCasVolumeManager("busybox:latest"), /不可变 OCI/);

  const tmp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-cas-test-"));
  try {
    const content = Buffer.from("immutable readonly security asset\n", "utf8");
    const sourcePath = path.join(tmp, "spec.md");
    await writeFile(sourcePath, content);
    const digestHex = sha256(content);

    const docker = createFakeDockerHarness();
    const manager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      docker.executeCopy,
    );

    const progress: string[] = [];
    const first = await manager.ensure({
      scopeKey: "project:00000000-0000-4000-8000-000000000001",
      files: [{ sourcePath, relativePath: "project/specs/spec.md", sha256: digestHex, byteLength: content.length }],
      catalog: { version: 1, count: 1 },
      onProgress: (phase) => progress.push(phase),
    });
    assert.equal(first.reused, false);
    assert.equal(first.verifiedViaHelper, false);
    assert.deepEqual(progress, ["copy_started", "copy_completed"]);
    assert.equal(docker.copyCalls.length, 1);
    assert.equal(docker.containers.size, 0, "物化完成后必须清理临时 writer 容器");

    const createCmd = docker.calls.find((args) => args[0] === "create");
    assert.ok(createCmd, "首次物化应创建临时 writer 容器");
    assert.ok(createCmd.includes("--pull=never"));
    assert.ok(createCmd.includes("--network") && createCmd.includes("none"));
    assert.ok(createCmd.includes("--cap-drop") && createCmd.includes("ALL"));
    assert.ok(createCmd.includes("--security-opt") && createCmd.includes("no-new-privileges"));
    assert.ok(createCmd.includes("--read-only"));

    // 第二次同摘要请求：仅 1 次 volume inspect，0 次 create、0 次 run、0 次 cp。
    const callsBeforeHit = docker.calls.length;
    const progressHit: string[] = [];
    const second = await manager.ensure({
      scopeKey: "project:00000000-0000-4000-8000-000000000001",
      files: [{ sourcePath, relativePath: "project/specs/spec.md", sha256: digestHex, byteLength: content.length }],
      catalog: { count: 1, version: 1 },
      onProgress: (phase) => progressHit.push(phase),
    });
    assert.equal(second.reused, true);
    assert.equal(second.verifiedViaHelper, false);
    assert.equal(second.volumeName, first.volumeName);
    assert.deepEqual(progressHit, []);
    assert.equal(docker.copyCalls.length, 1);
    const deltaCalls = docker.calls.slice(callsBeforeHit);
    assert.equal(deltaCalls.length, 1);
    assert.equal(deltaCalls[0]![0], "volume");
    assert.equal(deltaCalls[0]![1], "inspect");

    // 校验源文件被篡改时在本地即拒绝，不触发任何卷创建。
    await writeFile(sourcePath, "tampered bytes!");
    const badScopeCallsBefore = docker.calls.length;
    await assert.rejects(
      manager.ensure({
        scopeKey: "project:00000000-0000-4000-8000-000000000009",
        files: [{ sourcePath, relativePath: "project/specs/spec.md", sha256: digestHex, byteLength: content.length }],
        catalog: { version: 1 },
      }),
      /source_digest_mismatch|source_size_mismatch/,
    );
    const badCreates = docker.calls.slice(badScopeCallsBefore).filter((c) => c[0] === "volume" && c[1] === "create");
    assert.equal(badCreates.length, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("进程重启冷发现已有 CAS 卷先执行一次性只读完整性校验，损坏卷自动重建且超时不误删", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-cas-cold-"));
  try {
    const content = Buffer.from("cold discovery asset payload", "utf8");
    const sourcePath = path.join(tmp, "payload.bin");
    await writeFile(sourcePath, content);
    const fileInput = {
      sourcePath,
      relativePath: "project/payload.bin",
      sha256: sha256(content),
      byteLength: content.length,
    };
    const docker = createFakeDockerHarness();
    const firstManager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      docker.executeCopy,
    );
    const created = await firstManager.ensure({
      scopeKey: "project:cold-1",
      files: [fileInput],
      catalog: { rev: "r1" },
    });

    // 模拟进程重启：新建 manager 实例（进程内缓存为空）。
    const restartedManager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      docker.executeCopy,
    );
    const coldHit = await restartedManager.ensure({
      scopeKey: "project:cold-1",
      files: [fileInput],
      catalog: { rev: "r1" },
    });
    assert.equal(coldHit.reused, true);
    assert.equal(coldHit.verifiedViaHelper, true);
    assert.equal(coldHit.volumeName, created.volumeName);
    const verifyRun = docker.calls.find((c) => c[0] === "run");
    assert.ok(verifyRun, "冷发现必须通过只读 helper 验证 published/ 与 cas-ready.json");
    assert.ok(verifyRun.includes("-v") && verifyRun.includes(`${created.volumeName}:/assets:ro`));
    assert.ok(verifyRun.includes("--read-only") && verifyRun.includes("--network") && verifyRun.includes("none"));

    // 验证校验脚本检查了 published 非软链、不含 staging/host-meta 与目标文件字节数。
    const spec = computeSharedAssetsCasDigest({ scopeKey: "project:cold-1", files: [fileInput], catalog: { rev: "r1" } });
    const script = buildCasReadonlyVerifyScript(spec);
    assert.match(script, /test ! -e \/assets\/published\/host-meta/);
    assert.match(script, /test ! -e \/assets\/published\/staging/);
    assert.match(script, /test ! -L '\/assets\/published\/project\/payload\.bin'/);

    // 模拟半成品损坏卷（cas-ready.json 丢失）：必须删除半成品卷并重新物化。
    const thirdManager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      docker.executeCopy,
    );
    docker.volumes.get(created.volumeName)!.stagedFiles?.delete(`${SHARED_ASSETS_HOST_META_SUBDIR}/${SHARED_ASSETS_CAS_READY_FILE}`);
    const copyBeforeRebuild = docker.copyCalls.length;
    const rebuilt = await thirdManager.ensure({
      scopeKey: "project:cold-1",
      files: [fileInput],
      catalog: { rev: "r1" },
    });
    assert.equal(rebuilt.reused, false);
    assert.equal(docker.copyCalls.length, copyBeforeRebuild + 1);

    // 模拟只读校验超时：绝不能当作损坏把在用卷删掉。
    const fourthManager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      docker.executeCopy,
    );
    docker.setVerifyOverride(() => {
      throw new DockerCommandTimeoutError(["run"], 60_000);
    });
    await assert.rejects(
      fourthManager.ensure({ scopeKey: "project:cold-1", files: [fileInput], catalog: { rev: "r1" } }),
      DockerCommandTimeoutError,
    );
    assert.equal(docker.volumes.has(created.volumeName), true, "校验超时时不得误删现有 CAS 卷");

    // 模拟卷归属被篡改：fail-closed 拒绝复挂。
    docker.setVerifyOverride(null);
    docker.volumes.get(created.volumeName)!.Labels[SHARED_ASSETS_CAS_SCOPE_HASH_LABEL] = "f".repeat(64);
    await assert.rejects(
      fourthManager.ensure({ scopeKey: "project:cold-1", files: [fileInput], catalog: { rev: "r1" } }),
      /scope_mismatch/,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("并发单飞去重与失败原子回滚、归属清理栅栏", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-cas-race-"));
  try {
    const content = Buffer.from("concurrent single-flight payload", "utf8");
    const sourcePath = path.join(tmp, "shared.txt");
    await writeFile(sourcePath, content);
    const fileInput = {
      sourcePath,
      relativePath: "project/shared.txt",
      sha256: sha256(content),
      byteLength: content.length,
    };
    const docker = createFakeDockerHarness();
    let releaseCopy!: () => void;
    const copyGate = new Promise<void>((resolve) => { releaseCopy = resolve; });
    const slowCopy = async (...args: string[]): Promise<string> => {
      await copyGate;
      return docker.executeCopy(...args);
    };
    const manager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      slowCopy,
    );

    const p1 = manager.ensure({ scopeKey: "project:race", files: [fileInput], catalog: { n: 1 } });
    let failSecond = false;
    const p2 = manager.ensure({
      scopeKey: "project:race",
      files: [fileInput],
      catalog: { n: 1 },
      assertCurrent: async () => {
        if (failSecond) throw new Error("stale_attempt_2");
      },
    });
    failSecond = true;
    releaseCopy();

    const r1 = await p1;
    assert.equal(r1.reused, false);
    await assert.rejects(p2, /stale_attempt_2/);
    assert.equal(docker.copyCalls.length, 1, "并发请求同一 CAS 摘要必须单飞仅拷贝 1 次");
    assert.equal(docker.volumes.has(r1.volumeName), true, "第二方租约失效不得删毁共享 CAS 卷");

    // 列表与归属清理栅栏。
    const managed = await manager.listManaged();
    assert.equal(managed.length, 1);
    assert.equal(managed[0]!.volumeName, r1.volumeName);
    await assert.rejects(
      manager.removeVolume(r1.volumeName, async () => { throw new Error("volume_still_in_use"); }),
      /volume_still_in_use/,
    );
    assert.equal(docker.volumes.has(r1.volumeName), true);
    await manager.removeVolume(r1.volumeName);
    assert.equal(docker.volumes.has(r1.volumeName), false);

    // 写入拷贝失败时必须回滚半成品卷；若删卷也失败则抛出 AggregateError。
    const failManager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      docker.executeDocker,
      async () => {},
      docker.executeCopy,
    );
    docker.failNextCopy();
    await assert.rejects(
      failManager.ensure({ scopeKey: "project:rollback", files: [fileInput], catalog: { n: 2 } }),
      /Docker 命令失败/,
    );
    assert.equal(docker.volumes.size, 0, "copy 失败必须原子回滚半成品 CAS 卷");
    assert.equal(docker.containers.size, 0, "copy 失败必须清理临时 writer 容器");

    docker.failNextCopy();
    docker.setRemoveVolumeFail(true);
    await assert.rejects(
      failManager.ensure({ scopeKey: "project:rollback-agg", files: [fileInput], catalog: { n: 3 } }),
      AggregateError,
    );
    docker.setRemoveVolumeFail(false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("DockerSharedAssetsVolumeManager 可选接入 CAS：仅确定性只读集走 CAS，按需动态交付强制走单 Job 隔离卷", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-cas-integration-"));
  try {
    const content = Buffer.from("report readonly evidence", "utf8");
    const sourcePath = path.join(tmp, "evidence.txt");
    await writeFile(sourcePath, content);
    const digestHex = sha256(content);
    const file = {
      sourcePath,
      relativePath: "project/evidence.txt",
      versionId: "33333333-3333-4333-8333-333333333333",
      sha256: digestHex,
      byteLength: content.length,
    };

    assert.equal(isEligibleForSharedAssetsCas({ onDemandEnabled: false, casScopeKey: "project:p1", files: [file] }), true);
    assert.equal(isEligibleForSharedAssetsCas({ onDemandEnabled: true, casScopeKey: "project:p1", files: [file] }), false);
    assert.equal(isEligibleForSharedAssetsCas({ onDemandEnabled: false, casScopeKey: "", files: [file] }), false);
    assert.equal(isEligibleForSharedAssetsCas({ onDemandEnabled: false, casScopeKey: "project:p1", files: [] }), false);

    const casDocker = createFakeDockerHarness();
    const casManager = new DockerSharedAssetsCasVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      casDocker.executeDocker,
      async () => {},
      casDocker.executeCopy,
    );
    const jobDocker = createFakeDockerHarness();
    const volumeManager = new DockerSharedAssetsVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      jobDocker.executeDocker,
      async () => {},
      jobDocker.executeCopy,
      undefined,
      casManager,
    );

    // 1. 两个只读非按需作业（如相同只读输入的 report/verify）：均走 CAS，第二次 0 busybox / 0 拷贝。
    const vol1 = await volumeManager.prepare({
      jobId: JOB_A,
      attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      candidateCount: 1,
      onDemandEnabled: false,
      casScopeKey: "project:00000000-0000-4000-8000-000000000001",
      files: [file],
      catalog: { assets: ["evidence.txt"] },
    });
    const vol2 = await volumeManager.prepare({
      jobId: JOB_B,
      attemptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      candidateCount: 1,
      onDemandEnabled: false,
      casScopeKey: "project:00000000-0000-4000-8000-000000000001",
      files: [file],
      catalog: { assets: ["evidence.txt"] },
    });
    assert.ok(vol1 && isSharedAssetsCasVolumeName(vol1));
    assert.equal(vol2, vol1);
    assert.equal(casDocker.copyCalls.length, 1);
    assert.equal(jobDocker.calls.length, 0, "走 CAS 路径时不得误建 per-job 卷");

    // 2. 按需动态交付（onDemandEnabled: true）强制绕过 CAS，走原单 Job 代际隔离卷。
    const onDemandVol = await volumeManager.prepare({
      jobId: JOB_A,
      attemptId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      generation: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      candidateCount: 2,
      onDemandEnabled: true,
      casScopeKey: "project:00000000-0000-4000-8000-000000000001",
      files: [file],
      catalog: { assets: ["evidence.txt"] },
    });
    assert.equal(onDemandVol, "deepsonar-assets-gdddddddddddd4ddd8ddddddddddddddd");
    assert.equal(isSharedAssetsCasVolumeName(onDemandVol!), false);
    assert.equal(casDocker.copyCalls.length, 1, "onDemandEnabled=true 绝不可触发 CAS");

    // 3. 归属校验拒绝非 CAS 标签卷。
    assert.throws(() => assertSharedAssetsCasVolumeOwnership({
      Name: vol1!,
      Driver: "local",
      Scope: "local",
      Labels: {
        [SHARED_ASSETS_CAS_VOLUME_LABEL]: "true",
        [SHARED_ASSETS_CAS_SCHEMA_LABEL]: SHARED_ASSETS_CAS_SCHEMA,
        [SHARED_ASSETS_CAS_DIGEST_LABEL]: "not-a-sha",
        [SHARED_ASSETS_CAS_SCOPE_HASH_LABEL]: "a".repeat(64),
        [SHARED_ASSETS_CAS_CATALOG_SHA_LABEL]: "b".repeat(64),
        [SHARED_ASSETS_CAS_FILE_COUNT_LABEL]: "1",
      },
    }, { volumeName: vol1! }), /labels_invalid/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
