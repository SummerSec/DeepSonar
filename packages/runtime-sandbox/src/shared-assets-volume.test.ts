import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SHARED_ASSETS_JOB_LABEL, SHARED_ASSETS_VOLUME_LABEL } from "./runtime-shared.js";
import {
  OnDemandPublishError,
  SHARED_ASSETS_VOLUME_META_SCHEMA,
  claimFileNameFor,
  initializeOnDemandVolumeLayout,
} from "./shared-assets-on-demand-volume.js";
import { computeOpHelperKeepaliveSeconds } from "./shared-assets-docker-helper.js";
import {
  isMissingResourceError,
  DockerCommandOutputLimitError,
  DockerCommandExitError,
  execDockerWithBudget,
  isExternalSignalTermination,
  DockerCommandSignalError,
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  DockerCommandTimeoutError,
  DockerSharedAssetsVolumeManager,
  SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS,
  DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS,
  sharedAssetsCopyTimeoutMs,
  SHARED_ASSETS_GENERATION_LABEL,
  isDockerCommandTimeout,
} from "./shared-assets-volume.js";

const jobId = "123e4567-e89b-12d3-a456-426614174000";
const helperImage = DEFAULT_SHARED_ASSETS_HELPER_IMAGE;
const generation = "123e4567-e89b-12d3-a456-426614174001";
const nextGeneration = "123e4567-e89b-12d3-a456-426614174002";
const nameFor = (value: string) => `deepsonar-assets-g${value.replaceAll("-", "")}`;
const volumeName = nameFor(generation);
const helperName = `deepsonar-assets-writer-g${generation.replaceAll("-", "")}`;
const helperId = "a".repeat(64);

test("Docker 命令超时具有稳定错误类别，不与普通 provision 超时混淆", () => {
  const command = ["create", "--pull=never", helperImage];
  const error = new DockerCommandTimeoutError(command, SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS);
  assert.equal(error.code, "DOCKER_COMMAND_TIMEOUT");
  assert.equal(error.name, "DockerCommandTimeoutError");
  assert.equal(error.timeoutMs, 60_000);
  assert.equal(error.subcommand, "create");
  assert.match(error.message, /Docker 命令超时/);
  assert.doesNotMatch(error.message, /--pull=never|sha256:|\//u, "用户可见文案不得带命令行参数或镜像/路径");
  assert.equal(isDockerCommandTimeout(error), true);
  assert.equal(isDockerCommandTimeout(Object.assign(new Error("child timeout"), { code: "ETIMEDOUT" })), true);
  assert.equal(isDockerCommandTimeout(new Error("provision 超时")), false);
});

function ownedLabels(value = generation, owner = jobId): Record<string, string> {
  return {
    [SHARED_ASSETS_VOLUME_LABEL]: "true",
    [SHARED_ASSETS_JOB_LABEL]: owner,
    [SHARED_ASSETS_GENERATION_LABEL]: value,
  };
}

function volumeInspection(labels: unknown = ownedLabels(), name = volumeName): Record<string, unknown> {
  return { Name: name, Driver: "local", Scope: "local", Labels: labels };
}

function helperInspection(labels: unknown = ownedLabels(), id = helperId): Record<string, unknown> {
  return { Id: id, Name: `/${helperName}`, Config: { Labels: labels } };
}

interface Daemon {
  calls: string[][];
  volume: Record<string, unknown> | null;
  helper: Record<string, unknown> | null;
  before?: (args: string[]) => Promise<string | void> | string | void;
  execute: (...args: string[]) => Promise<string>;
}

/** Multiple generations coexist; accessors let barriers replace the most recently touched resource. */
function daemon(volume: Record<string, unknown> | null = null): Daemon {
  const volumes = new Map<string, Record<string, unknown>>();
  const helpers = new Map<string, Record<string, unknown>>();
  let currentVolume = String(volume?.Name ?? volumeName);
  let currentHelper = helperName;
  if (volume) volumes.set(currentVolume, volume);
  const state: Daemon = {
    calls: [],
    get volume() { return volumes.get(currentVolume) ?? null; },
    set volume(value) { if (value) volumes.set(currentVolume, value); else volumes.delete(currentVolume); },
    get helper() { return helpers.get(currentHelper) ?? null; },
    set helper(value) { if (value) helpers.set(currentHelper, value); else helpers.delete(currentHelper); },
    execute: async (...args) => {
      state.calls.push(args);
      if (args[0] === "volume" && ["inspect", "rm"].includes(args[1]!)) currentVolume = args[2]!;
      if (args[0] === "container" && args[1] === "inspect") currentHelper = args[2]!;
      const overridden = await state.before?.(args);
      if (typeof overridden === "string") return overridden;
      if (args[0] === "image" && args[1] === "inspect") return "{}";
      if (args[0] === "volume" && args[1] === "inspect") {
        if (!state.volume) throw new Error(`Error response from daemon: get ${args[2]}: no such volume`);
        return JSON.stringify(state.volume);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        if (!state.helper) throw new Error(`Error response from daemon: No such container: ${args[2]}`);
        return JSON.stringify(state.helper);
      }
      if (args[0] === "volume" && args[1] === "ls") return [...volumes.keys()].join("\n");
      if (args[0] === "ps") {
        const genFilter = args.find((arg) => arg.startsWith(`label=${SHARED_ASSETS_GENERATION_LABEL}=`));
        const expectedGen = genFilter?.split("=")[2];
        return [...helpers.entries()]
          .filter(([, value]) => {
            const labels = (value.Config as { Labels?: Record<string, unknown> } | undefined)?.Labels;
            return !expectedGen || labels?.[SHARED_ASSETS_GENERATION_LABEL] === expectedGen;
          })
          .map(([name]) => name)
          .join("\n");
      }
      if (args[0] === "volume" && args[1] === "create") {
        const labels: Record<string, string> = {};
        args.forEach((arg, index) => {
          if (arg === "--label") {
            const [key, value] = args[index + 1]!.split("=");
            labels[key!] = value!;
          }
        });
        currentVolume = args.at(-1)!;
        state.volume ??= volumeInspection(labels, currentVolume);
        return currentVolume;
      }
      if (args[0] === "create") {
        currentHelper = args[args.indexOf("--name") + 1]!;
        assert.equal(state.helper, null, "helper name collision");
        // Docker/Podman may implicitly create a missing named mount without labels.
        state.volume ??= volumeInspection(null);
        const labels: Record<string, string> = {};
        args.forEach((arg, index) => {
          if (arg === "--label") {
            const [key, value] = args[index + 1]!.split("=");
            labels[key!] = value!;
          }
        });
        state.helper = { ...helperInspection(labels), Name: `/${currentHelper}` };
        return helperId;
      }
      if (args[0] === "cp") {
        assert.equal(args[2], `${state.helper?.Id}:/assets`, "copy must target the inspected daemon identity");
        return "";
      }
      if (args[0] === "rm") {
        assert.equal(args[2], helperId, "never remove a helper by its reusable name");
        if (state.helper?.Id !== args[2]) throw new Error(`Error response from daemon: No such container: ${args[2]}`);
        state.helper = null;
        return "";
      }
      if (args[0] === "volume" && args[1] === "rm") {
        assert.deepEqual(args, ["volume", "rm", currentVolume], "never force-detach a busy volume");
        if (helpers.size) throw new Error("volume is in use by a helper");
        state.volume = null;
        return "";
      }
      throw new Error(`unexpected docker command: ${args.join(" ")}`);
    },
  };
  return state;
}

async function withSource(run: (sourcePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-unit-"));
  const sourcePath = path.join(directory, "fixture.txt");
  try {
    await writeFile(sourcePath, "fixture\n", "utf8");
    await run(sourcePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("Docker inventory carries the allocation receipt and cleanup refuses a replacement", async () => {
  await withSource(async source => {
    const state = daemon();
    const volumes = manager(state);
    await volumes.prepare({ ...prepareInput(source), allocationReceipt: "42" });
    assert.deepEqual(await volumes.listManaged(), [{ volumeName, jobId, generation, allocationReceipt: "42" }]);
    state.helper = helperInspection();
    await assert.rejects(volumes.removeForJob(jobId, generation, undefined, "42"), /helper is not owned/);
    assert.ok(state.helper);
    state.helper = null;
    state.volume = volumeInspection();
    await assert.rejects(volumes.removeForJob(jobId, generation, undefined, "42"), /receipt changed/);
    assert.ok(state.volume);
  });
});

test("带 allocationReceipt 的卷可正常删除且重复删除幂等；缺 generation 时拒绝仅传回执", async () => {
  await withSource(async (source) => {
    const state = daemon();
    const volumes = manager(state);
    await volumes.prepare({ ...prepareInput(source), allocationReceipt: "42" });
    await assert.rejects(
      volumes.removeForJob(jobId, undefined, undefined, "42"),
      /requires an explicit shared-assets generation/,
    );
    assert.ok(state.volume, "拒绝缺少 generation 的删除不得删卷");
    await volumes.removeForJob(jobId, generation, undefined, "42");
    assert.equal(state.volume, null);
    assert.deepEqual(await volumes.listManaged(), []);
    const callsAfterFirstRemove = state.calls.length;
    await volumes.removeForJob(jobId, generation, undefined, "42");
    assert.equal(
      state.calls.slice(callsAfterFirstRemove).some((args) => args[0] === "volume" && args[1] === "rm"),
      false,
      "重复删除不存在的卷必须幂等成功且不触发 volume rm",
    );
  });
});

test("prepare 在任何 Docker 副作用之前拒绝非法 allocationReceipt，并接受 int64 上界", async () => {
  await withSource(async (source) => {
    for (const invalid of ["", "0", "-1", "042", "abc", "42\nextra", "9223372036854775808"]) {
      const state = daemon();
      await assert.rejects(
        manager(state).prepare({ ...prepareInput(source), allocationReceipt: invalid }),
        /invalid shared-assets allocation receipt/,
      );
      assert.deepEqual(state.calls, [], `非法回执 ${JSON.stringify(invalid)} 必须在任何 docker 调用前拒绝`);
    }
    const validState = daemon();
    const volumes = manager(validState);
    const maxInt64 = "9223372036854775807";
    await volumes.prepare({ ...prepareInput(source), allocationReceipt: maxInt64 });
    assert.deepEqual(await volumes.listManaged(), [{ volumeName, jobId, generation, allocationReceipt: maxInt64 }]);
  });
});

test("带 allocationReceipt 的 prepare 中途失败时按回执回滚，且不误删被替换的卷", async () => {
  await withSource(async (source) => {
    const state = daemon();
    const copyError = new Error("copy failed mid-prepare");
    state.before = (args) => { if (args[0] === "cp") throw copyError; };
    await assert.rejects(
      manager(state).prepare({ ...prepareInput(source), allocationReceipt: "42" }),
      (error: unknown) => error === copyError,
    );
    assert.equal(state.helper, null);
    assert.equal(state.volume, null);
    assert.equal(state.calls.filter((args) => args[0] === "volume" && args[1] === "rm").length, 1);

    // 若拷贝失败后卷已被不同回执的同代卷替换，回滚必须拒绝删除替换卷。
    const replaced = daemon();
    replaced.before = (args) => {
      if (args[0] === "cp") {
        replaced.volume = volumeInspection({
          ...ownedLabels(),
          "deepsonar.shared_assets.allocation_receipt": "43",
        });
        throw copyError;
      }
    };
    await assert.rejects(
      manager(replaced).prepare({ ...prepareInput(source), allocationReceipt: "42" }),
      /shared assets preparation and cleanup failed/,
    );
    assert.equal(replaced.helper, null);
    assert.equal(
      (replaced.volume?.Labels as Record<string, string> | undefined)?.["deepsonar.shared_assets.allocation_receipt"],
      "43",
    );
    assert.equal(replaced.calls.some((args) => args[0] === "volume" && args[1] === "rm"), false);
  });
});

function prepareInput(sourcePath: string, value = generation) {
  return { jobId, generation: value, files: [{ sourcePath, relativePath: "fixture.txt" }], catalog: { version: 1 } };
}

function manager(state: Daemon, wait: (delay: number) => Promise<void> = async () => {}) {
  return new DockerSharedAssetsVolumeManager(helperImage, state.execute, wait, state.execute);
}

test("构造器只接受带小写 sha256 digest 的不可变 OCI helper 镜像", () => {
  for (const image of [
    "docker.io/library/busybox:latest",
    `docker.io/library/busybox@sha256:${"A".repeat(64)}`,
    `docker.io/library/busybox@sha256:${"a".repeat(63)}`,
    "docker.io/library/busybox",
  ]) {
    assert.throws(() => new DockerSharedAssetsVolumeManager(image), /带小写 sha256 digest 的不可变 OCI 引用/);
  }
  assert.doesNotThrow(() => new DockerSharedAssetsVolumeManager(helperImage));
  assert.doesNotThrow(() => new DockerSharedAssetsVolumeManager(`ghcr.io/summersec/deepsonar-assets-helper@sha256:${"a".repeat(64)}`));
});

test("helper image inspect 失败时不产生 helper 或卷副作用", async () => {
  const state = daemon();
  const error = new Error("helper 镜像不在本地");
  state.before = () => { throw error; };
  await assert.rejects(manager(state).prepare(prepareInput("/missing/fixture.txt")), (value: unknown) => value === error);
  assert.deepEqual(state.calls, [["image", "inspect", helperImage]]);
});

test("先 stage 全部字节，再创建带 generation 卷；helper 前后重新 inspect，按 ID 清理", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    state.before = async (args) => {
      if (args[0] === "create") {
        assert.deepEqual(state.volume?.Labels, ownedLabels());
        const create = state.calls.findIndex((call) => call[0] === "volume" && call[1] === "create");
        assert.ok(state.calls.slice(create + 1).some((call) => call[0] === "volume" && call[1] === "inspect"));
      }
      if (args[0] === "cp") {
        const staged = args[1]!.slice(0, -2);
        assert.equal(await readFile(path.join(staged, "published", "fixture.txt"), "utf8"), "fixture\n");
        assert.deepEqual(JSON.parse(await readFile(path.join(staged, "published", "catalog.json"), "utf8")), { version: 1 });
        const meta = JSON.parse(await readFile(path.join(staged, "host-meta", "volume-meta.json"), "utf8")) as {
          jobId: string;
          volumeGeneration: string;
        };
        assert.equal(meta.jobId, jobId);
        assert.equal(meta.volumeGeneration, generation);
      }
    };
    assert.equal(await manager(state).prepare(prepareInput(sourcePath)), volumeName);
    const create = state.calls.find((args) => args[0] === "create")!;
    assert.ok(create.includes("--pull=never"));
    assert.ok(create.includes("--read-only"));
    assert.ok(create.includes("--cap-drop"));
    assert.equal(create.includes("--entrypoint"), false);
    const copy = state.calls.findIndex((args) => args[0] === "cp");
    assert.deepEqual(state.calls[copy - 1]?.slice(0, 2), ["volume", "inspect"]);
    assert.deepEqual(state.calls[copy + 1]?.slice(0, 2), ["volume", "inspect"]);
    assert.deepEqual(state.calls.at(-1)?.slice(0, 2), ["volume", "inspect"]);
    assert.equal(state.helper, null);
    assert.deepEqual(state.volume?.Labels, ownedLabels());
  });
});

test("input stage 失败不能先清理旧卷或创建新卷", async () => {
  const state = daemon(volumeInspection());
  await assert.rejects(manager(state).prepare(prepareInput("/missing/fixture.txt")), /ENOENT/);
  assert.deepEqual(state.calls, [["image", "inspect", helperImage]]);
  assert.deepEqual(state.volume?.Labels, ownedLabels());
});

test("相对路径和 catalog 冲突在任何卷副作用之前拒绝", async () => {
  await withSource(async (sourcePath) => {
    for (const relativePath of ["../outside", "nested//file", "catalog.json"]) {
      const state = daemon(volumeInspection());
      await assert.rejects(manager(state).prepare({ ...prepareInput(sourcePath), files: [{ sourcePath, relativePath }] }));
      assert.deepEqual(state.calls, [["image", "inspect", helperImage]]);
    }
  });
});

test("#1144 清单内文件/目录前缀冲突在任何卷副作用之前以具名键拒绝", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    await assert.rejects(
      manager(state).prepare({
        ...prepareInput(sourcePath),
        files: [
          { sourcePath, relativePath: "project/poc/round74-scope.json" },
          { sourcePath, relativePath: "project/poc/round74-scope.json/pool.csv" },
        ],
      }),
      (error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        // 结构化错误必须给出两个冲突键，且不泄露随机 staging 路径。
        assert.match(detail, /shared_assets_manifest_conflict/);
        assert.match(detail, /project\/poc\/round74-scope\.json/);
        assert.match(detail, /project\/poc\/round74-scope\.json\/pool\.csv/);
        assert.doesNotMatch(detail, /deepsonar-assets-/);
        assert.doesNotMatch(detail, /EEXIST/);
        return true;
      },
    );
    assert.deepEqual(state.calls, [["image", "inspect", helperImage]]);
    assert.equal(state.volume, null);
    assert.equal(state.helper, null);

    // 冲突键反向（后到的是父路径）同样拒绝，且不同作用域的同名前缀不算冲突。
    await assert.rejects(
      manager(daemon(volumeInspection())).prepare({
        ...prepareInput(sourcePath),
        files: [
          { sourcePath, relativePath: "project/poc/round74-scope.json/pool.csv" },
          { sourcePath, relativePath: "project/poc/round74-scope.json" },
        ],
      }),
      /shared_assets_manifest_conflict/,
    );
    const namespaced = daemon(volumeInspection());
    assert.equal(
      await manager(namespaced).prepare({
        ...prepareInput(sourcePath),
        files: [
          { sourcePath, relativePath: "project/poc/a.json" },
          { sourcePath, relativePath: "finding/123e4567-e89b-12d3-a456-426614174000/poc/a.json/b.csv" },
        ],
      }),
      volumeName,
    );
  });
});

test("docker create 超时后按已 inspect 的身份补偿可能已创建的 helper 和卷", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const error = new DockerCommandTimeoutError(["create"], 60_000);
    state.before = (args) => {
      if (args[0] === "create") {
        state.helper = helperInspection();
        throw error;
      }
    };
    await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), (value: unknown) => value === error);
    assert.equal(state.helper, null);
    assert.equal(state.volume, null);
    const helperRemove = state.calls.findIndex((args) => args[0] === "rm");
    const volumeRemove = state.calls.findIndex((args) => args[0] === "volume" && args[1] === "rm");
    assert.ok(volumeRemove > helperRemove);
  });
});

test("复制失败与 helper cleanup 失败均保留，不伪装 prepare 成功", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const copyError = new Error("复制失败");
    const cleanupError = new Error("helper 清理失败");
    state.before = (args) => {
      if (args[0] === "cp") throw copyError;
      if (args[0] === "rm") throw cleanupError;
    };
    await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [copyError, cleanupError]);
      assert.equal(error.cause, copyError);
      return true;
    });
    assert.ok(state.calls.some((args) => args[0] === "volume" && args[1] === "rm"));
    assert.ok(state.volume, "busy volume stays attached; no force cleanup");
  });
});

test("复制成功但 helper cleanup 失败必须抛错，busy 卷不 force 删除", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const cleanupError = new Error("helper 清理失败");
    state.before = (args) => { if (args[0] === "rm") throw cleanupError; };
    await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), (error: unknown) => error === cleanupError);
    assert.ok(state.volume);
    assert.equal(state.calls.filter((args) => args[0] === "volume" && args[1] === "rm").length, 3);
  });
});

test("未指定 generation 的合法调用每次创建新的 UUID generation", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const volumeManager = manager(state);
    const { files, catalog } = prepareInput(sourcePath);
    await volumeManager.prepare({ jobId, files, catalog });
    const first = (state.volume?.Labels as Record<string, string>)[SHARED_ASSETS_GENERATION_LABEL]!;
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await volumeManager.prepare({ jobId, files, catalog });
    const second = (state.volume?.Labels as Record<string, string>)[SHARED_ASSETS_GENERATION_LABEL]!;
    assert.notEqual(second, first);
  });
});

test("下一次 prepare 使用新 generation；旧 finally 不能清理新一代卷", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const volumeManager = manager(state);
    await volumeManager.prepare(prepareInput(sourcePath));
    await volumeManager.prepare(prepareInput(sourcePath, nextGeneration));
    assert.deepEqual((await volumeManager.listManaged()).map((item) => item.volumeName), [volumeName, nameFor(nextGeneration)]);
    await volumeManager.removeForJob(jobId, generation);
    assert.deepEqual(await volumeManager.listManaged(), [{ volumeName: nameFor(nextGeneration), jobId, generation: nextGeneration }]);
    assert.deepEqual(state.volume?.Labels, ownedLabels(nextGeneration));
    await volumeManager.removeForJob(jobId, nextGeneration);
    assert.equal(state.volume, null);
  });
});

for (const timing of ["before-helper", "after-helper", "after-copy", "after-helper-cleanup"] as const) {
  test(`helper 身份窗口 ${timing} 卷被替换时拒绝复制/交接，不重贴或删除未知卷`, async () => {
    await withSource(async (sourcePath) => {
      const state = daemon();
      let replaced = false;
      state.before = (args) => {
        const replace = !replaced && (
          (timing === "before-helper" && args[0] === "create")
          || (timing === "after-helper" && args[0] === "container" && state.helper !== null)
          || (timing === "after-copy" && args[0] === "cp")
          || (timing === "after-helper-cleanup" && args[0] === "rm")
        );
        if (replace) {
          replaced = true;
          state.volume = volumeInspection(null);
        }
      };
      await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), /shared assets preparation and cleanup failed/);
      assert.equal(replaced, true);
      assert.equal(state.volume?.Labels, null);
      assert.equal(state.calls.some((args) => args[0] === "volume" && args[1] === "rm"), false);
      const copies = state.calls.filter((args) => args[0] === "cp").length;
      assert.equal(copies, timing === "before-helper" || timing === "after-helper" ? 0 : 1);
    });
  });
}

test("helper create 时缺卷可被引擎隐式创建，但 helper 后校验禁止使用无标签替身", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    state.before = (args) => { if (args[0] === "create") state.volume = null; };
    await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), /shared assets preparation and cleanup failed/);
    assert.equal(state.volume?.Labels, null);
    assert.equal(state.calls.some((args) => args[0] === "cp"), false);
    assert.equal(state.calls.some((args) => args[0] === "volume" && args[1] === "rm"), false);
  });
});

test("helper cleanup 根据旧 ID 删除，不能删除复用同名的新 helper", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const replacementId = "b".repeat(64);
    state.before = (args) => {
      if (args[0] === "rm") {
        state.helper = helperInspection(ownedLabels(nextGeneration), replacementId);
        state.volume = volumeInspection(ownedLabels(nextGeneration));
      }
    };
    await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), /shared assets preparation and cleanup failed/);
    assert.equal(state.helper?.Id, replacementId);
    assert.deepEqual(state.volume?.Labels, ownedLabels(nextGeneration));
    assert.equal(state.calls.some((args) => args[0] === "rm" && args[2] === helperName), false);
  });
});

for (const labels of [
  null,
  { [SHARED_ASSETS_JOB_LABEL]: jobId, [SHARED_ASSETS_GENERATION_LABEL]: generation },
  { [SHARED_ASSETS_VOLUME_LABEL]: "true", [SHARED_ASSETS_JOB_LABEL]: jobId },
  ownedLabels("not-a-generation"),
]) {
  test(`缺失/错误 ownership labels 必须 fail closed: ${JSON.stringify(labels)}`, async () => {
    await withSource(async (sourcePath) => {
      const state = daemon(volumeInspection(labels));
      await assert.rejects(manager(state).prepare(prepareInput(sourcePath)), /preparation and cleanup failed/);
      await assert.rejects(manager(state).removeForJob(jobId, generation), /本地调度器管理卷/);
      await manager(state).removeForJob(jobId); // Discovery never adopts an unowned resource.
      assert.deepEqual(await manager(state).listManaged(), []);
      assert.equal(state.calls.some((args) => args[0] === "rm" || args[1] === "rm"), false);
      assert.ok(state.volume);
    });
  });
}

test("其他 Job 的合法卷可被全局发现，当前 Job 不得采纳或删除", async () => {
  await withSource(async (sourcePath) => {
    const otherJobId = "223e4567-e89b-12d3-a456-426614174000";
    const state = daemon(volumeInspection(ownedLabels(generation, otherJobId)));
    const volumes = manager(state);
    await assert.rejects(volumes.prepare(prepareInput(sourcePath)), /preparation and cleanup failed/);
    await assert.rejects(volumes.removeForJob(jobId, generation), /本地调度器管理卷/);
    await volumes.removeForJob(jobId);
    assert.deepEqual(await volumes.listManaged(), [{ volumeName, jobId: otherJobId, generation }]);
    assert.equal(state.calls.some((args) => args[0] === "rm" || args[1] === "rm"), false);
    assert.ok(state.volume);
  });
});

test("未知 helper 保持原样，不按固定名字强删", async () => {
  const state = daemon(volumeInspection());
  state.helper = helperInspection(null);
  await assert.rejects(manager(state).removeForJob(jobId), /helper is not owned/);
  assert.equal(state.calls.some((args) => args[0] === "rm" || args[1] === "rm"), false);
});

test("removeForJob busy 卷有限重试，每次重新 inspect，耗尽保留原错误", async () => {
  const state = daemon(volumeInspection());
  const error = new Error("volume is in use");
  const delays: number[] = [];
  state.before = (args) => { if (args[0] === "volume" && args[1] === "rm") throw error; };
  await assert.rejects(manager(state, async (delay) => { delays.push(delay); }).removeForJob(jobId), (value: unknown) => value === error);
  const removes = state.calls.filter((args) => args[0] === "volume" && args[1] === "rm");
  assert.equal(removes.length, 3);
  assert.ok(removes.every((args) => !args.includes("-f")));
  for (const [index, args] of state.calls.entries()) {
    if (args[0] === "volume" && args[1] === "rm") assert.deepEqual(state.calls[index - 1]?.slice(0, 2), ["volume", "inspect"]);
  }
  assert.deepEqual(delays, [100, 200]);
  assert.ok(state.volume);
});

test("removeForJob 重试后恢复成功，并保留有界退避", async () => {
  const state = daemon(volumeInspection());
  let removes = 0;
  const delays: number[] = [];
  state.before = (args) => { if (args[0] === "volume" && args[1] === "rm" && ++removes < 3) throw new Error("busy"); };
  await manager(state, async (delay) => { delays.push(delay); }).removeForJob(jobId);
  assert.equal(removes, 3);
  assert.deepEqual(delays, [100, 200]);
  assert.equal(state.volume, null);
});

test("删除重试前 generation 变化时停止，不能删同名替身", async () => {
  const state = daemon(volumeInspection());
  state.before = (args) => { if (args[0] === "volume" && args[1] === "rm") throw new Error("busy"); };
  await assert.rejects(manager(state, async () => {
    state.volume = volumeInspection(ownedLabels(nextGeneration));
  }).removeForJob(jobId, generation), /本地调度器管理卷|generation changed/);
  assert.equal(state.calls.filter((args) => args[0] === "volume" && args[1] === "rm").length, 1);
  assert.deepEqual(state.volume?.Labels, ownedLabels(nextGeneration));
});

test("removeForJob 只认精确、权威的不存在诊断，volume/container 缺失均幂等", async () => {
  const state = daemon();
  await manager(state).removeForJob(jobId, generation);
  assert.equal(state.calls.some((args) => args[0] === "rm" || args[1] === "rm"), false);
  const present = daemon(volumeInspection());
  present.before = (args) => {
    if (args[0] === "volume" && args[1] === "rm") {
      present.volume = null;
      throw Object.assign(new Error("Command failed"), { stderr: `Error: no volume with name "${volumeName}" found: no such volume\n` });
    }
  };
  await manager(present).removeForJob(jobId);
  assert.equal(present.volume, null);
});

for (const prefix of ["Error response from daemon: ", "Error: "]) {
  for (const goneAt of ["inspect", "rm"] as const) {
    test(`#1039 ${prefix}missing helper at ${goneAt} continues volume cleanup without retry or rediscovery`, async () => {
      const state = daemon(volumeInspection());
      if (goneAt === "rm") state.helper = helperInspection();
      const delays: number[] = [];
      state.before = (args) => {
        const missing = goneAt === "inspect" ? args[0] === "container" : args[0] === "rm";
        if (missing) {
          const expected = goneAt === "inspect" ? helperName : helperId;
          assert.equal(args[2], expected);
          state.helper = null;
          throw Object.assign(new Error("Command failed: docker"), {
            stderr: `${prefix}no container with name or ID "${expected}" found: no such container\n`,
          });
        }
      };
      const volumes = manager(state, async delay => { delays.push(delay); });
      await volumes.removeForJob(jobId);
      assert.equal(state.helper, null); assert.equal(state.volume, null);
      assert.equal(state.calls.filter(args => args[0] === "container").length, 1);
      assert.deepEqual(state.calls.filter(args => args[0] === "rm"), goneAt === "rm" ? [["rm", "-f", helperId]] : []);
      assert.deepEqual(state.calls.filter(args => args[0] === "volume" && args[1] === "rm"), [["volume", "rm", volumeName]]);
      const cleaned = state.calls.length;
      await volumes.removeForJob(jobId);
      assert.ok(state.calls.slice(cleaned).every(args => args[0] === "volume" && args[1] === "ls"),
        "fresh discovery does not retain an already removed helper/volume");
      await volumes.removeForJob(jobId, generation); // Explicit repeat also remains idempotent.
      assert.deepEqual(delays, []);
    });
  }
}

for (const stage of ["inspect", "rm"] as const) {
  const target = stage === "inspect" ? helperName : helperId;
  const missing = `Error response from daemon: no container with name or ID "${target}" found: no such container`;
  const cases = [
    ["other identity", missing.replace(target, `${target}-other`)],
    ["other kind", missing.replaceAll("container", "volume")],
    ["permission", `permission denied: ${missing}`],
    ["daemon unavailable", "Cannot connect to the Docker daemon"],
    ["mixed prefix", `transport failed\n${missing}`],
    ["mixed suffix", `${missing}\npermission denied`],
    ["incomplete", "no such container"],
    ["missing prefix", missing.replace("Error response from daemon: ", "")],
    ["timeout", missing],
  ];
  for (const [kind, stderr] of cases) {
    test(`#1039 ${stage} ${kind} is not authoritative absence`, async () => {
      const state = daemon(volumeInspection());
      state.helper = helperInspection();
      const error = Object.assign(new Error(missing), { stderr, ...(kind === "timeout" ? { code: "ETIMEDOUT" } : {}) });
      const delays: number[] = [];
      state.before = args => {
        if (stage === "inspect" ? args[0] === "container" : args[0] === "rm") throw error;
      };
      await assert.rejects(manager(state, async delay => { delays.push(delay); }).removeForJob(jobId, generation),
        (value: unknown) => value === error);
      assert.ok(state.volume); assert.equal(state.helper?.Id, helperId);
      assert.equal(state.calls.some(args => args[0] === "volume" && args[1] === "rm"), false);
      assert.equal(state.calls.filter(args => stage === "inspect" ? args[0] === "container" : args[0] === "rm").length,
        stage === "inspect" ? 3 : 1);
      assert.deepEqual(delays, stage === "inspect" ? [100, 200] : []);
    });
  }
}

for (const error of [
  new Error("no such volume"),
  new Error("volume backend not found"),
  new Error("Error: No such volume: deepsonar-assets-223e4567-e89b-12d3-a456-426614174000"),
  Object.assign(new Error(`Error: No such volume: ${volumeName}`), { stderr: "transport unavailable" }),
  Object.assign(new Error("mixed diagnostic"), { stderr: `transport unavailable\nError: No such volume: ${volumeName}` }),
  new DockerCommandTimeoutError(["volume", "inspect", volumeName], 60_000),
]) {
  test(`模糊缺失/基础设施错误不得冒充不存在: ${error.message}`, async () => {
    const state = daemon();
    state.before = (args) => { if (args[0] === "volume" && args[1] === "inspect") throw error; };
    await assert.rejects(manager(state).removeForJob(jobId, generation), (value: unknown) => value === error);
    assert.equal(state.calls.filter((args) => args[0] === "volume" && args[1] === "inspect").length, 3);
    assert.equal(state.calls.some((args) => args[0] === "rm" || args[1] === "rm"), false);
  });
}

for (const body of ["null", "[]", "broken-json"]) {
  test(`inspect 成功但响应无权威对象时 fail closed: ${body}`, async () => {
    const state = daemon();
    state.before = (args) => args[0] === "volume" && args[1] === "inspect" ? body : undefined;
    await assert.rejects(manager(state).removeForJob(jobId, generation));
    assert.equal(state.calls.some((args) => args[0] === "rm" || args[1] === "rm"), false);
  });
}

test("inspect 基础设施错误恢复后继续删除，所有删除前仍重新 inspect", async () => {
  const state = daemon(volumeInspection());
  let inspects = 0;
  const delays: number[] = [];
  state.before = (args) => {
    if (args[0] === "volume" && args[1] === "inspect" && ++inspects < 3) throw new Error("Docker daemon unavailable");
  };
  await manager(state, async (delay) => { delays.push(delay); }).removeForJob(jobId, generation);
  assert.equal(inspects, 4);
  assert.deepEqual(delays, [100, 200]);
  assert.equal(state.volume, null);
});

test("listManaged 合并 label/名称扫描并去重，仅返回严格 owner/generation 与创建时间", async () => {
  const secondJobId = "223e4567-e89b-12d3-a456-426614174000";
  const secondVolume = nameFor(nextGeneration);
  const unknownVolume = nameFor("323e4567-e89b-12d3-a456-426614174000");
  const createdAt = "2026-08-12T03:00:00Z";
  const state = daemon(volumeInspection());
  state.before = (args) => {
    if (args[0] === "volume" && args[1] === "ls") return args[3]?.startsWith("label=")
      ? `${volumeName}\n${secondVolume}\n` : `${volumeName}\n${unknownVolume}\n${volumeName}-extra\n`;
    if (args[0] === "volume" && args[1] === "inspect") {
      if (args[2] === secondVolume) return JSON.stringify({ ...volumeInspection(ownedLabels(nextGeneration, secondJobId), secondVolume), CreatedAt: createdAt });
      if (args[2] === unknownVolume) return JSON.stringify(volumeInspection(null, unknownVolume));
    }
  };
  assert.deepEqual(await manager(state).listManaged(), [
    { volumeName, jobId, generation },
    { volumeName: secondVolume, jobId: secondJobId, generation: nextGeneration, createdAt },
  ]);
  assert.equal(state.calls.filter((args) => args[0] === "volume" && args[1] === "inspect").length, 3);
});

test("staging 后失锁且新 Attempt 已准备 G2，旧 prepare 不创建也不删除任何 G2 资源", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const volumes = manager(state);
    const lost = new Error("lifecycle backend lost");
    await assert.rejects(volumes.prepare({
      ...prepareInput(sourcePath),
      assertCurrent: async () => {
        await volumes.prepare(prepareInput(sourcePath, nextGeneration));
        throw lost;
      },
    }), (error: unknown) => error === lost);
    assert.deepEqual(await volumes.listManaged(), [{ volumeName: nameFor(nextGeneration), jobId, generation: nextGeneration }]);
    assert.equal(state.calls.some((args) => args[1] === "create" && args.at(-1) === volumeName), false);
    assert.equal(state.calls.some((args) => args[1] === "rm"), false);
  });
});

test("Job cleanup freezes generation names before permit and cannot adopt G2 published during permit", async () => {
  await withSource(async (sourcePath) => {
    const state = daemon();
    const volumes = manager(state);
    await volumes.prepare(prepareInput(sourcePath));
    let checked = false;
    await volumes.removeForJob(jobId, undefined, async () => {
      if (checked) return;
      checked = true;
      await volumes.prepare(prepareInput(sourcePath, nextGeneration));
    });
    assert.deepEqual(await volumes.listManaged(), [{ volumeName: nameFor(nextGeneration), jobId, generation: nextGeneration }]);
    assert.equal(state.calls.some((args) => args[1] === "rm" && args[2] === nameFor(nextGeneration)), false);
  });
});

test("cleanup loses permit after snapshot or during busy retry: no subsequent destructive call", async () => {
  for (const loseOnRetry of [false, true]) {
    const state = daemon(volumeInspection());
    const lost = new Error("lifecycle backend lost");
    let valid = true;
    state.before = (args) => {
      if (!loseOnRetry && args[0] === "container") valid = false;
      if (loseOnRetry && args[1] === "rm") throw new Error("busy");
    };
    const volumes = manager(state, async () => { valid = false; });
    await assert.rejects(volumes.removeForJob(jobId, generation, async () => {
      if (!valid) throw lost;
    }), (error: unknown) => error === lost);
    assert.equal(state.calls.filter((args) => args[1] === "rm").length, loseOnRetry ? 1 : 0);
    assert.ok(state.volume);
  }
});

for (const command of ["ls", "inspect"] as const) {
  test(`listManaged ${command} 错误 fail closed，不能返回伪空列表`, async () => {
    const state = daemon(volumeInspection());
    const error = new Error("Docker daemon unavailable");
    state.before = (args) => { if (args[0] === "volume" && args[1] === command) throw error; };
    await assert.rejects(manager(state).listManaged(), (value: unknown) => value === error);
  });
}

test("#1315 资产拷贝用独立超时，并路由到拷贝命令", async () => {
  assert.equal(sharedAssetsCopyTimeoutMs({} as NodeJS.ProcessEnv), DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS);
  assert.equal(sharedAssetsCopyTimeoutMs({ DEEPSONAR_ASSET_COPY_TIMEOUT_MS: "120000" } as NodeJS.ProcessEnv), 120_000);
  for (const bad of ["0", "999", "abc", "3600001"]) {
    assert.equal(sharedAssetsCopyTimeoutMs({ DEEPSONAR_ASSET_COPY_TIMEOUT_MS: bad } as NodeJS.ProcessEnv), DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS, `非法值 ${bad} 必须回落到默认`);
  }
  await withSource(async (sourcePath) => {
    const state = daemon();
    const copied: string[][] = [];
    const manager = new DockerSharedAssetsVolumeManager(helperImage, state.execute, async () => {},
      async (...args: string[]) => { copied.push(args); return state.execute(...args); });
    await manager.prepare(prepareInput(sourcePath));
    assert.equal(copied.length, 1, "docker cp 必须走拷贝命令");
    assert.equal(copied[0]![0], "cp");
    assert.equal(copied[0]![2], `${helperId}:/assets`, "拷贝目标必须是 inspect 到的 daemon 身份");
  });
});

test("#1315 本地计时器与外部 SIGTERM 分开归类，且都只暴露固定字段", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  let timerError: unknown;
  try {
    await run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 150 });
  } catch (error) { timerError = error; }
  assert.equal(isDockerCommandTimeout(timerError), true, "本地计时器触发必须归为超时");
  assert.equal(isExternalSignalTermination(timerError), false, "本地计时器不得归为外部信号");
  const timerFailure = new DockerCommandTimeoutError(["cp", "/tmp/deepsonar-assets-abc/.", "cid:/assets"], 300_000, timerError);
  assert.equal(timerFailure.code, "DOCKER_COMMAND_TIMEOUT");
  assert.equal(timerFailure.timeoutMs, 300_000);
  assert.equal(timerFailure.subcommand, "cp");
  assert.doesNotMatch(timerFailure.message, /deepsonar-assets|cid:\/assets/u, "不得泄露 staging 路径与容器标识");

  let signalError: unknown;
  try {
    await run(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
  } catch (error) { signalError = error; }
  assert.equal(isExternalSignalTermination(signalError), true, "外部 SIGTERM 必须归为外部信号");
  assert.equal(isDockerCommandTimeout(signalError), false, "外部 SIGTERM 不是本地超时");
  const signalFailure = new DockerCommandSignalError(["cp", "/tmp/deepsonar-assets-abc/."], null, "SIGTERM", signalError);
  assert.equal(signalFailure.code, "DOCKER_COMMAND_SIGNAL");
  assert.equal(signalFailure.signal, "SIGTERM", "必须保留真实信号名");
  assert.match(signalFailure.message, /SIGTERM/u);
  assert.doesNotMatch(signalFailure.message, /deepsonar-assets/u);
});

test("#1315 本地计时器、真实信号与普通非零退出分开归类", async () => {
  const budget = 300;
  const node = process.execPath;
  assert.equal(await execDockerWithBudget(node, ["-e", "process.stdout.write('ok')"], 5_000), "ok");

  // 计时器确实触发（子进程吞掉 SIGTERM 并退 0）→ 必须算本地超时。
  await assert.rejects(
    execDockerWithBudget(node, ["-e", "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 9000)"], budget),
    (error: unknown) => error instanceof DockerCommandTimeoutError && error.timeoutMs === budget,
    "计时器触发后子进程退 0 仍是本地超时",
  );

  // 计时器触发后子进程以 143 退出 → 仍是本地超时（计时事实优先于退出码）。
  await assert.rejects(
    execDockerWithBudget(node, ["-e", "process.on('SIGTERM', () => process.exit(143)); setTimeout(() => {}, 9000)"], budget),
    (error: unknown) => error instanceof DockerCommandTimeoutError,
    "退 143 且计时器已触发仍是本地超时",
  );

  // 未到期自行以 143 退出：只是退出码，不能断言为外部信号，也不能算超时。
  await assert.rejects(
    execDockerWithBudget(node, ["-e", "setTimeout(() => process.exit(143), 10)"], 5_000),
    (error: unknown) => error instanceof DockerCommandExitError && error.exitCode === 143,
    "未到期自行退 143 必须归为普通非零退出",
  );

  // 真正的信号终止（不是退出码）：归为外部信号。
  await assert.rejects(
    execDockerWithBudget(node, ["-e", "setTimeout(() => process.kill(process.pid, 'SIGTERM'), 10)"], 5_000),
    (error: unknown) => error instanceof DockerCommandSignalError,
    "被真实信号终止才是外部信号",
  );

  // 文案与 cause 都不带命令行原文。
  const failure = new DockerCommandTimeoutError(["cp", "/tmp/deepsonar-assets-secret/.", "cid:/assets"], 300_000);
  assert.equal(failure.subcommand, "cp");
  assert.doesNotMatch(failure.message, /deepsonar-assets|\/assets/u);
  assert.equal(failure.cause, undefined, "超时错误不得把驱动原文挂在 cause 上");
});

test("#1315 SIGTERM 与 SIGKILL 区分，输出超限一律失败", async () => {
  const node = process.execPath;
  const terminateWith = async (signal: "SIGTERM" | "SIGKILL") => {
    try {
      await execDockerWithBudget(node, ["-e", `setTimeout(() => process.kill(process.pid, '${signal}'), 10)`], 5_000);
      return null;
    } catch (error) { return error; }
  };
  const term = await terminateWith("SIGTERM");
  const kill = await terminateWith("SIGKILL");
  assert.equal(term instanceof DockerCommandSignalError, true);
  assert.equal(kill instanceof DockerCommandSignalError, true);
  if (term instanceof DockerCommandSignalError && kill instanceof DockerCommandSignalError) {
    assert.equal(term.signal, "SIGTERM");
    assert.equal(kill.signal, "SIGKILL");
    assert.notEqual(term.message, kill.message, "不同信号不得呈现为同一错误");
    assert.match(term.message, /SIGTERM/u);
    assert.match(kill.message, /SIGKILL/u);
  }

  // 输出超限：绝不返回部分结果（卷列表回收不能把截断列表当完整结果）。
  await assert.rejects(
    execDockerWithBudget(node, ["-e", "process.stdout.write('x'.repeat(9 * 1024 * 1024))"], 15_000),
    (error: unknown) => error instanceof DockerCommandOutputLimitError && error.limitBytes > 0,
    "超限必须失败而不是静默截尾",
  );

  // 持续输出：必须在命令预算之前收口（真实字节上限），且不留残留子进程。
  const startedAt = Date.now();
  const endless = "let n=0; const t=setInterval(()=>{ process.stdout.write('y'.repeat(65536)); if(++n>10000) clearInterval(t); }, 1);";
  await assert.rejects(
    execDockerWithBudget(node, ["-e", endless], 60_000),
    (error: unknown) => error instanceof DockerCommandOutputLimitError,
    "持续输出必须在上限处收口",
  );
  assert.ok(Date.now() - startedAt < 20_000, "收口必须早于命令预算，不能等子进程自行结束");
});

test("#1315 成功时只返回 stdout，不拼 stderr", async () => {
  const out = await execDockerWithBudget(process.execPath, ["-e", "process.stderr.write('WARNING: deprecated flag\\n'); process.stdout.write(JSON.stringify([{Name:'vol-a'}]))"], 5_000);
  assert.deepEqual(JSON.parse(out), [{ Name: "vol-a" }]);
  assert.doesNotMatch(out, /WARNING/u);
});

test("#1315 失败时只用真实 stderr 判定资源不存在", async () => {
  let err: unknown;
  try {
    await execDockerWithBudget(process.execPath, ["-e", "process.stdout.write('no such volume: vol-a\\n'); process.exit(1)"], 5_000);
  } catch (error) { err = error; }
  assert.equal(err instanceof DockerCommandExitError, true, "非零退出必须抛 DockerCommandExitError");
  if (err instanceof DockerCommandExitError) {
    assert.equal(isMissingResourceError(err, "volume", "vol-a"), false, "stdout 不参与资源不存在判定");
  }

  let err2: unknown;
  try {
    await execDockerWithBudget(process.execPath, ["-e", "process.stdout.write('noise'); process.stderr.write('Error response from daemon: get vol-a: no such volume\\n'); process.exit(1)"], 5_000);
  } catch (error) { err2 = error; }
  assert.equal(err2 instanceof DockerCommandExitError, true);
  if (err2 instanceof DockerCommandExitError) {
    assert.equal(isMissingResourceError(err2, "volume", "vol-a"), true, "真实 stderr 的精确诊断仍然有效");
  }
});

test("#1315 先超限后跨过截止时间退出，仍按超限报告", async () => {
  // 子进程立刻写满 9MiB（触发超限），吞掉 SIGTERM，直到原预算之后才退出。
  const script = "process.on('SIGTERM', () => {}); process.stdout.write('z'.repeat(9 * 1024 * 1024)); setTimeout(() => process.exit(0), 2500);";
  const startedAt = Date.now();
  let caught: unknown;
  try {
    await execDockerWithBudget(process.execPath, ["-e", script], 1_500);
  } catch (error) { caught = error; }
  const elapsed = Date.now() - startedAt;
  assert.equal(caught instanceof DockerCommandOutputLimitError, true, "先触发的超限不得被后面的计时器覆盖成超时");
  assert.equal(caught instanceof DockerCommandTimeoutError, false);
  assert.ok(elapsed >= 2_000, `必须等子进程真正退出后再返回（实测 ${elapsed}ms）`);
});

test("#1333 onProgress 只报真实复制：成功两次、拷贝失败不报完成", async () => {
  // 成功路径：docker cp 前后各一次。
  await withSource(async (sourcePath) => {
    const phases: string[] = [];
    const state = daemon();
    await manager(state).prepare({ ...prepareInput(sourcePath), onProgress: (phase) => { phases.push(phase); } });
    assert.deepEqual(phases, ["copy_started", "copy_completed"], "只有真实拷贝才产生两个时点");
  });

  // 失败路径：cp 抛错时不得出现 copy_completed（失败不能被记成进度）。
  await withSource(async (sourcePath) => {
    const phases: string[] = [];
    const state = daemon();
    // 只让「拷贝执行器」（构造器第 4 个参数）失败，其余 docker 命令仍走夹具。
    const failingCopy = async () => { throw new Error("synthetic copy failure"); };
    const broken = new DockerSharedAssetsVolumeManager(helperImage, state.execute, async () => {}, failingCopy);
    await assert.rejects(
      broken.prepare({ ...prepareInput(sourcePath), onProgress: (phase) => { phases.push(phase); } }),
      /synthetic copy failure/,
    );
    assert.deepEqual(phases, ["copy_started"], "拷贝失败不得报 copy_completed");
    // 语义补充（#1333 r12）：进度只认 copy_completed，失败时调度侧不写库。
  });
});

test("ADR-0033 无候选作业不建空卷；有候选零初始文件时建立 published/ 隔离卷并支持按需发布与只读对账", async () => {
  const attemptId = "123e4567-e89b-12d3-a456-426614174099";
  const versionId = "123e4567-e89b-12d3-a456-426614174088";

  // 1. 无候选且无初始文件时严禁建卷（零 docker 调用）。
  const idleState = daemon();
  const idleVolume = await manager(idleState).prepare({
    jobId,
    attemptId,
    generation,
    candidateCount: 0,
    onDemandEnabled: true,
    files: [],
    catalog: { version: 2, assets: [] },
  });
  assert.equal(idleVolume, null);
  assert.deepEqual(idleState.calls, []);

  // 2. 有候选且开启按需交付、初始 0 文件时仍创建代际卷，供运行期按需原子发布。
  const onDemandState = daemon();
  const prepared = await manager(onDemandState).prepare({
    jobId,
    attemptId,
    generation,
    allocationReceipt: "55",
    candidateCount: 3,
    onDemandEnabled: true,
    files: [],
    catalog: { version: 2, candidate_count: 3, initial_delivered_count: 0, assets: [] },
  });
  assert.equal(prepared, volumeName);

  // 3. 绑定宿主机卷根后执行单文件按需发布、重复幂等交付与只读对账（绝不自动重放）。
  const volumeRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-docker-ondemand-root-"));
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-docker-ondemand-src-"));
  try {
    await initializeOnDemandVolumeLayout({ volumeRoot, jobId, attemptId, volumeGeneration: generation });
    const payload = Buffer.from("docker-on-demand-content\n", "utf8");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const sourcePath = path.join(sourceDir, "spec.md");
    await writeFile(sourcePath, payload);

    const onDemandManager = new DockerSharedAssetsVolumeManager(
      helperImage,
      onDemandState.execute,
      async () => {},
      onDemandState.execute,
      () => volumeRoot,
    );

    const first = await onDemandManager.publishOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "55",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: payload.byteLength,
      sourcePath,
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(first.status, "published");
    assert.equal(first.newlyPublished, true);
    assert.equal(first.countedBytes, payload.byteLength);
    assert.equal(await readFile(path.join(volumeRoot, "published", "project", "spec.md"), "utf8"), "docker-on-demand-content\n");

    const second = await onDemandManager.publishOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "55",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: payload.byteLength,
      sourcePath,
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(second.status, "already_published");
    assert.equal(second.newlyPublished, false);
    assert.equal(second.countedBytes, 0);

    const verified = await onDemandManager.reconcileOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "55",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(verified.status, "visible_verified");
    assert.equal(verified.canSettleDelivered, true);
    assert.equal(verified.autoReplayAllowed, false);

    // 4. 卷已被不同回执替换时拒绝发布且对账返回 unknown。
    onDemandState.volume = volumeInspection({
      ...ownedLabels(),
      "deepsonar.shared_assets.allocation_receipt": "99",
    });
    await assert.rejects(
      onDemandManager.publishOnDemand({
        jobId,
        attemptId,
        generation,
        allocationReceipt: "55",
        versionId,
        relativePath: "project/spec.md",
        expectedSha256: sha256,
        expectedByteLength: payload.byteLength,
        sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (error: unknown) => error instanceof OnDemandPublishError && error.code === "VOLUME_OWNERSHIP_MISMATCH",
    );
    const mismatch = await onDemandManager.reconcileOnDemand({
      jobId,
      attemptId,
      generation,
      allocationReceipt: "55",
      versionId,
      relativePath: "project/spec.md",
      expectedSha256: sha256,
      expectedByteLength: payload.byteLength,
    });
    assert.equal(mismatch.status, "unknown");
    assert.equal(mismatch.canSettleDelivered, false);
    assert.equal(mismatch.autoReplayAllowed, false);
  } finally {
    await rm(volumeRoot, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test("#1773 无 volumeRootResolver 时经单卷隔离 helper 容器执行按需硬链接发布、复核拒绝零残留、只读对账与残留 helper 清理", async () => {
  const attemptId = "attempt-helper-1773";
  const versionId = "123e4567-e89b-12d3-a456-426614174773";
  const volumeRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-helper-vol-"));
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-helper-src-"));
  try {
    await initializeOnDemandVolumeLayout({ volumeRoot, jobId, attemptId, volumeGeneration: generation });
    const payload = Buffer.from("containerized-scheduler-on-demand-payload\n", "utf8");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const sourcePath = path.join(sourceDir, "spec.md");
    await writeFile(sourcePath, payload);

    const containers = new Map<string, {
      id: string;
      name: string;
      labels: Record<string, string>;
      readOnly: boolean;
      started: boolean;
      keepaliveSeconds: number;
      createdAtSec: number;
    }>();
    const byId = new Map<string, string>();
    let seq = 1;
    let volumePresent = true;
    let simulatedClockSec = 0;
    let simulatedCopyAdvanceSec = 0;
    const calls: string[][] = [];

    const resolveContainerPath = (containerPath: string) => {
      assert.ok(containerPath === "/assets" || containerPath.startsWith("/assets/"), `helper 只允许操作 /assets: ${containerPath}`);
      const rel = containerPath.slice("/assets".length).replace(/^\/+/, "");
      return rel ? path.join(volumeRoot, ...rel.split("/")) : volumeRoot;
    };

    const runMockHelperExec = async (readOnly: boolean, script: string, scriptArgs: string[]): Promise<string> => {
      // 使用宿主文件系统模拟 busybox sh 在单卷 /assets 下的精确行为（校验只读挂载、硬链接、元数据和布局）
      const hashFile = async (p: string) => {
        const buf = await readFile(p);
        return { size: buf.byteLength, sha: createHash("sha256").update(buf).digest("hex") };
      };
      const b64File = async (p: string) => {
        try {
          const st = await lstat(p);
          if (st.isSymbolicLink() || !st.isFile()) return { err: "VOLUME_LAYOUT_INVALID" as const };
          return { b64: (await readFile(p)).toString("base64") };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return { b64: "" };
          throw err;
        }
      };
      const collectProvenance = async (th: string, cf: string, df: string): Promise<string[]> => {
        const out: string[] = [];
        const c = await b64File(path.join(volumeRoot, "host-meta", "claims", cf));
        if (c.b64) out.push(`CLAIM_B64=${c.b64}`);
        const d = await b64File(path.join(volumeRoot, "host-meta", "delivered", df));
        if (d.b64) out.push(`DELIVERED_B64=${d.b64}`);
        const attemptsDir = path.join(volumeRoot, "host-meta", "attempts");
        try {
          const names = (await readdir(attemptsDir)).filter((n) => n.startsWith(`${th}--`) && n.endsWith(".json")).sort();
          for (const n of names) {
            const a = await b64File(path.join(attemptsDir, n));
            if (a.b64) out.push(`ATTEMPT_B64=${a.b64}`);
          }
        } catch { /* absent */ }
        return out;
      };

      if (script.startsWith("rm -f ")) {
        assert.equal(readOnly, false);
        for (const name of scriptArgs) {
          await rm(path.join(volumeRoot, "staging", name), { force: true });
        }
        return "";
      }
      if (script.includes("STAGED_SIZE=")) {
        assert.equal(readOnly, false);
        const [rel, part] = scriptArgs;
        const meta = await b64File(path.join(volumeRoot, "host-meta", "volume-meta.json"));
        const staged = path.join(volumeRoot, "staging", part!);
        const { size, sha } = await hashFile(staged);
        return [
          ...(meta.b64 ? [`META_B64=${meta.b64}`] : []),
          "STATUS=OK",
          `STAGED_SIZE=${size}`,
          `STAGED_SHA=${sha}`,
        ].join("\n");
      }
      if (script.includes("STATUS=CLAIM_RESERVED")) {
        assert.equal(readOnly, false);
        const [rel, th, cf, df, ctmp] = scriptArgs;
        const dst = path.join(volumeRoot, "published", ...rel!.split("/"));
        try {
          const st = await lstat(dst);
          if (st.isFile()) {
            const { size, sha } = await hashFile(dst);
            return [
              "STATUS=TARGET_EXISTS",
              `TARGET_SIZE=${size}`,
              `TARGET_SHA=${sha}`,
              ...(await collectProvenance(th!, cf!, df!)),
            ].join("\n");
          }
        } catch { /* absent */ }
        const { link } = await import("node:fs/promises");
        const lines: string[] = [];
        try {
          await link(path.join(volumeRoot, "staging", ctmp!), path.join(volumeRoot, "host-meta", "claims", cf!));
          lines.push("CLAIM_STATUS=created");
        } catch {
          lines.push("CLAIM_STATUS=exists");
          const c = await b64File(path.join(volumeRoot, "host-meta", "claims", cf!));
          if (c.b64) lines.push(`CLAIM_B64=${c.b64}`);
        }
        lines.push("STATUS=CLAIM_RESERVED");
        return lines.join("\n");
      }
      if (script.includes("STATUS=ATTEMPT_RESERVED")) {
        assert.equal(readOnly, false);
        const [af, atmp] = scriptArgs;
        const { link } = await import("node:fs/promises");
        const lines: string[] = [];
        try {
          await link(path.join(volumeRoot, "staging", atmp!), path.join(volumeRoot, "host-meta", "attempts", af!));
          lines.push("ATTEMPT_STATUS=created");
        } catch {
          lines.push("ATTEMPT_STATUS=exists");
          const a = await b64File(path.join(volumeRoot, "host-meta", "attempts", af!));
          if (a.b64) lines.push(`ATTEMPT_B64=${a.b64}`);
        }
        lines.push("STATUS=ATTEMPT_RESERVED");
        return lines.join("\n");
      }
      if (script.includes("STATUS=PUBLISHED")) {
        assert.equal(readOnly, false);
        const [rel, _th, part, _cf, df, dtmp] = scriptArgs;
        const dst = path.join(volumeRoot, "published", ...rel!.split("/"));
        await mkdir(path.dirname(dst), { recursive: true });
        const { link } = await import("node:fs/promises");
        await link(path.join(volumeRoot, "staging", part!), dst);
        const lines: string[] = [];
        try {
          await link(path.join(volumeRoot, "staging", dtmp!), path.join(volumeRoot, "host-meta", "delivered", df!));
          lines.push("DELIVERED_STATUS=created");
        } catch {
          lines.push("DELIVERED_STATUS=exists");
          const d = await b64File(path.join(volumeRoot, "host-meta", "delivered", df!));
          if (d.b64) lines.push(`DELIVERED_B64=${d.b64}`);
        }
        lines.push("STATUS=PUBLISHED");
        return lines.join("\n");
      }
      if (script.includes("TARGET_STATE=")) {
        assert.equal(readOnly, true, "reconcileOnDemand 必须使用只读挂载 :ro");
        const [rel, th, cf, df] = scriptArgs;
        const meta = await b64File(path.join(volumeRoot, "host-meta", "volume-meta.json"));
        const lines = meta.b64 ? [`META_B64=${meta.b64}`] : [];
        const dst = path.join(volumeRoot, "published", ...rel!.split("/"));
        try {
          const st = await lstat(dst);
          if (st.isSymbolicLink()) return [...lines, "TARGET_STATE=LAYOUT_INVALID"].join("\n");
          if (!st.isFile()) return [...lines, "TARGET_STATE=PATH_TYPE_MISMATCH"].join("\n");
          const { size, sha } = await hashFile(dst);
          return [
            ...lines,
            "TARGET_STATE=FILE",
            `TARGET_SIZE=${size}`,
            `TARGET_SHA=${sha}`,
            ...(await collectProvenance(th!, cf!, df!)),
          ].join("\n");
        } catch {
          return [...lines, "TARGET_STATE=ABSENT"].join("\n");
        }
      }
      throw new Error(`unexpected helper script: ${script.slice(0, 80)}`);
    };

    const fakeDocker = async (...args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "image" && args[1] === "inspect") return "{}";
      if (args[0] === "volume" && args[1] === "inspect") {
        if (!volumePresent) throw new Error(`Error response from daemon: get ${args[2]}: no such volume`);
        // 故意返回容器内绝不存在的宿主机 Podman Mountpoint，证明新路径不再 lstat Mountpoint
        return JSON.stringify({
          ...volumeInspection({ ...ownedLabels(), "deepsonar.shared_assets.allocation_receipt": "77" }),
          Mountpoint: "/nonexistent-host-podman-root/volumes/deepsonar-assets/_data",
        });
      }
      if (args[0] === "create") {
        assert.ok(args.includes("--pull=never"));
        assert.ok(args.includes("--network") && args[args.indexOf("--network") + 1] === "none");
        assert.ok(args.includes("--cap-drop") && args[args.indexOf("--cap-drop") + 1] === "ALL");
        assert.ok(args.includes("--read-only"));
        const name = args[args.indexOf("--name") + 1]!;
        const volArg = args[args.indexOf("-v") + 1]!;
        assert.ok(volArg === `${volumeName}:/assets` || volArg === `${volumeName}:/assets:ro`);
        const isRo = volArg.endsWith(":ro");
        const capAdds: string[] = [];
        args.forEach((arg, idx) => {
          if (arg === "--cap-add") capAdds.push(args[idx + 1]!);
        });
        assert.deepEqual(
          capAdds,
          isRo ? ["DAC_READ_SEARCH"] : ["DAC_OVERRIDE", "FOWNER"],
          "helper 容器仅授予最小单卷 DAC/硬链接能力",
        );
        const keepaliveCmd = args[args.indexOf("-c") + 1]!;
        const sleepMatch = /sleep (\d+)/.exec(keepaliveCmd);
        assert.ok(sleepMatch, `keepalive 命令必须包含显式 sleep 秒数: ${keepaliveCmd}`);
        const keepaliveSeconds = Number(sleepMatch![1]);
        const labels: Record<string, string> = {};
        args.forEach((arg, idx) => {
          if (arg === "--label") {
            const [k, v] = args[idx + 1]!.split("=");
            labels[k!] = v!;
          }
        });
        const id = (seq++).toString(16).padStart(64, "b");
        containers.set(name, {
          id,
          name,
          labels,
          readOnly: isRo,
          started: false,
          keepaliveSeconds,
          createdAtSec: simulatedClockSec,
        });
        byId.set(id, name);
        return id;
      }
      if (args[0] === "container" && args[1] === "inspect") {
        const target = args[2]!;
        const c = containers.get(target) ?? (byId.get(target) ? containers.get(byId.get(target)!) : undefined);
        if (!c) throw new Error(`Error response from daemon: No such container: ${target}`);
        return JSON.stringify({ Id: c.id, Name: `/${c.name}`, Config: { Labels: c.labels } });
      }
      if (args[0] === "start") {
        const name = byId.get(args[1]!)!;
        containers.get(name)!.started = true;
        return args[1]!;
      }
      if (args[0] === "cp") {
        const [src, dstSpec] = [args[1]!, args[2]!];
        const [cid, cpath] = dstSpec.split(":");
        const c = containers.get(byId.get(cid!)!)!;
        assert.equal(c.readOnly, false);
        assert.ok(cpath!.startsWith("/assets/staging"), `docker cp 绝不得直写 published/: ${cpath}`);
        if (simulatedCopyAdvanceSec > 0) {
          simulatedClockSec += simulatedCopyAdvanceSec;
        }
        const destFs = resolveContainerPath(cpath!);
        if (src.endsWith(`${path.sep}.`)) {
          const dir = src.slice(0, -2);
          for (const entry of await readdir(dir)) {
            await cp(path.join(dir, entry), path.join(destFs, entry));
          }
        } else {
          await cp(src, destFs);
        }
        return "";
      }
      if (args[0] === "exec") {
        const cid = args[1]!;
        const c = containers.get(byId.get(cid)!)!;
        assert.equal(c.started, true);
        if (simulatedClockSec - c.createdAtSec >= c.keepaliveSeconds) {
          throw new Error(`Error response from daemon: Container ${cid} is not running`);
        }
        const cIdx = args.indexOf("-c");
        const script = args[cIdx + 1]!;
        assert.equal(args[cIdx + 2], "helper", "sh -c 的 $0 必须使用非连字符标识，避免 -- 解析歧义");
        const scriptArgs = args.slice(cIdx + 3);
        return runMockHelperExec(c.readOnly, script, scriptArgs);
      }
      if (args[0] === "ps") {
        return [...containers.keys()].join("\n");
      }
      if (args[0] === "rm") {
        const cid = args[2]!;
        const name = byId.get(cid);
        if (!name) throw new Error(`Error response from daemon: No such container: ${cid}`);
        byId.delete(cid);
        containers.delete(name);
        return "";
      }
      if (args[0] === "volume" && args[1] === "rm") {
        assert.equal(containers.size, 0, "删除卷前必须先清理所有 writer 与 op helper 容器");
        volumePresent = false;
        return "";
      }
      throw new Error(`unexpected docker command: ${args.join(" ")}`);
    };

    // 关键：不传 volumeRootResolver，与生产 apps/scheduler/src/runtime.ts 完全一致！
    const managerNoResolver = new DockerSharedAssetsVolumeManager(helperImage, fakeDocker, async () => {}, fakeDocker);

    // 1. 首次按需发布成功，staging 零残留，helper 自动清理
    const first = await managerNoResolver.publishOnDemand({
      jobId, attemptId, generation, allocationReceipt: "77",
      versionId, relativePath: "project/spec.md",
      expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(first.status, "published");
    assert.equal(first.newlyPublished, true);
    assert.equal(first.countedBytes, payload.byteLength);
    assert.equal(await readFile(path.join(volumeRoot, "published", "project", "spec.md"), "utf8"), payload.toString("utf8"));
    assert.deepEqual(await readdir(path.join(volumeRoot, "staging")), []);
    assert.equal(containers.size, 0);

    // 2. 同 Attempt 幂等重放：不计费且不覆盖
    const second = await managerNoResolver.publishOnDemand({
      jobId, attemptId, generation, allocationReceipt: "77",
      versionId, relativePath: "project/spec.md",
      expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(second.status, "already_published");
    assert.equal(second.newlyPublished, false);
    assert.equal(second.countedBytes, 0);
    assert.equal(containers.size, 0);

    // 3. 临界区复核拒绝：published/ 与 staging/ 零残留
    await assert.rejects(
      managerNoResolver.publishOnDemand({
        jobId, attemptId, generation, allocationReceipt: "77",
        versionId: randomUUID(), relativePath: "project/rejected/file.txt",
        expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
        verifyBeforePublish: () => ({ ok: false, reason: "revoked" }),
      }),
      (err: unknown) => err instanceof OnDemandPublishError && err.code === "PRE_PUBLISH_CHECK_REJECTED",
    );
    await assert.rejects(stat(path.join(volumeRoot, "published", "project", "rejected")));
    assert.deepEqual(await readdir(path.join(volumeRoot, "staging")), []);
    assert.equal(containers.size, 0);

    // 4. 异版本冲突拒绝且不覆盖原文件
    await assert.rejects(
      managerNoResolver.publishOnDemand({
        jobId, attemptId, generation, allocationReceipt: "77",
        versionId: randomUUID(), relativePath: "project/spec.md",
        expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (err: unknown) => err instanceof OnDemandPublishError && err.code === "TARGET_VERSION_CONFLICT",
    );

    // 5. 只读对账（-v <vol>:/assets:ro）：已发布返回 visible_verified，未发布返回 target_absent，无归属返回 provenance_missing
    const verified = await managerNoResolver.reconcileOnDemand({
      jobId, attemptId, generation, allocationReceipt: "77",
      versionId, relativePath: "project/spec.md",
      expectedSha256: sha256, expectedByteLength: payload.byteLength,
    });
    assert.equal(verified.status, "visible_verified");
    assert.equal(verified.canSettleDelivered, true);
    assert.equal(verified.autoReplayAllowed, false);

    const absent = await managerNoResolver.reconcileOnDemand({
      jobId, attemptId, generation, allocationReceipt: "77",
      versionId, relativePath: "project/missing.md",
      expectedSha256: sha256, expectedByteLength: payload.byteLength,
    });
    assert.equal(absent.status, "not_visible");
    assert.equal(absent.reason, "target_absent");
    assert.equal(absent.autoReplayAllowed, false);

    await writeFile(path.join(volumeRoot, "published", "project", "unverified.md"), payload);
    const unverified = await managerNoResolver.reconcileOnDemand({
      jobId, attemptId, generation, allocationReceipt: "77",
      versionId, relativePath: "project/unverified.md",
      expectedSha256: sha256, expectedByteLength: payload.byteLength,
    });
    assert.equal(unverified.status, "unknown");
    assert.equal(unverified.reason, "provenance_missing");
    assert.equal(unverified.autoReplayAllowed, false);

    // 6. 崩溃恢复顺序（先核验 claims/ 再写 attempts/）：卷里仅有版本 A 的 claim 且未发布目标时，
    //    同路径同 Attempt 请求版本 B 必须直接拒绝且不留任何 B 的 attempt 意向，随后重试 A 可正常恢复发布。
    const recoverRelPath = "project/recover-order.md";
    const versionA = randomUUID();
    const versionB = randomUUID();
    const claimAFile = claimFileNameFor(recoverRelPath);
    await writeFile(
      path.join(volumeRoot, "host-meta", "claims", claimAFile),
      `${JSON.stringify({
        schema: SHARED_ASSETS_VOLUME_META_SCHEMA,
        jobId,
        volumeGeneration: generation,
        versionId: versionA,
        relativePath: recoverRelPath,
        sha256,
        byteLength: payload.byteLength,
      })}\n`,
      { mode: 0o600 },
    );
    const attemptsBeforeConflict = await readdir(path.join(volumeRoot, "host-meta", "attempts"));
    await assert.rejects(
      managerNoResolver.publishOnDemand({
        jobId, attemptId, generation, allocationReceipt: "77",
        versionId: versionB, relativePath: recoverRelPath,
        expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      }),
      (err: unknown) => err instanceof OnDemandPublishError && err.code === "TARGET_VERSION_CONFLICT",
    );
    assert.deepEqual(
      await readdir(path.join(volumeRoot, "host-meta", "attempts")),
      attemptsBeforeConflict,
      "claim 不匹配时不得抢先写入新 attempt 意向污染后续恢复",
    );
    const recoveredA = await managerNoResolver.publishOnDemand({
      jobId, attemptId, generation, allocationReceipt: "77",
      versionId: versionA, relativePath: recoverRelPath,
      expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
      verifyBeforePublish: () => ({ ok: true }),
    });
    assert.equal(recoveredA.status, "published");
    assert.equal(recoveredA.newlyPublished, true);
    assert.equal(recoveredA.versionId, versionA);
    assert.equal(containers.size, 0);

    // 7. 慢拷贝模拟时钟：配置 DEEPSONAR_ASSET_COPY_TIMEOUT_MS=600000 且两次拷贝累计耗时 620 秒（超过旧 300 秒上限）时，
    //    辅助容器存活时间覆盖整次操作预算，交付成功且 finally 仍立即清理容器。
    const prevCopyTimeout = process.env.DEEPSONAR_ASSET_COPY_TIMEOUT_MS;
    process.env.DEEPSONAR_ASSET_COPY_TIMEOUT_MS = "600000";
    simulatedCopyAdvanceSec = 310;
    try {
      assert.ok(
        computeOpHelperKeepaliveSeconds({
          copyTimeoutMs: 600_000,
          commandTimeoutMs: SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS,
          readOnly: false,
        }) >= 1560,
      );
      const slowPublished = await managerNoResolver.publishOnDemand({
        jobId, attemptId, generation, allocationReceipt: "77",
        versionId: randomUUID(), relativePath: "project/slow-copy.md",
        expectedSha256: sha256, expectedByteLength: payload.byteLength, sourcePath,
        verifyBeforePublish: () => ({ ok: true }),
      });
      assert.equal(slowPublished.status, "published");
      assert.equal(slowPublished.newlyPublished, true);
      assert.equal(containers.size, 0, "慢拷贝完成后 finally 仍立即删除 helper 容器");
    } finally {
      simulatedCopyAdvanceSec = 0;
      if (prevCopyTimeout === undefined) delete process.env.DEEPSONAR_ASSET_COPY_TIMEOUT_MS;
      else process.env.DEEPSONAR_ASSET_COPY_TIMEOUT_MS = prevCopyTimeout;
    }

    // 8. 模拟上次崩溃遗留的 op helper 容器，验证 removeForJob 先按归属清理 op helper 再删除卷
    const leakedName = `deepsonar-assets-op-g${generation.replaceAll("-", "")}-deadbeef0001`;
    const leakedId = "c".repeat(64);
    containers.set(leakedName, {
      id: leakedId,
      name: leakedName,
      labels: { ...ownedLabels(), "deepsonar.shared_assets.allocation_receipt": "77" },
      readOnly: false,
      started: true,
      keepaliveSeconds: 600,
      createdAtSec: simulatedClockSec,
    });
    byId.set(leakedId, leakedName);
    await managerNoResolver.removeForJob(jobId, generation, undefined, "77");
    assert.equal(containers.size, 0);
    assert.equal(volumePresent, false);
  } finally {
    await rm(volumeRoot, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test("#2121 每作业卷 prepare() docker cp 超时 1 次有界重试、租约中止与负向禁止重试", async () => {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-job-vol-retry-"));
  const sourcePath = path.join(sourceDir, "note.txt");
  const payload = Buffer.from("per-job volume retry payload", "utf8");
  await writeFile(sourcePath, payload);
  const sha = createHash("sha256").update(payload).digest("hex");

  const makeHarness = (opts: {
    failCpAttempts?: number[];
    failRm?: boolean;
    failRmWithTimeout?: boolean;
  } = {}) => {
    const volumes = new Map<string, Record<string, unknown>>();
    const containers = new Map<string, { id: string; name: string; labels: Record<string, string> }>();
    let cpCalls = 0;
    let createCalls = 0;
    let allocateCalls = 0;
    const sleeps: number[] = [];
    const progress: string[] = [];

    const executeDocker = async (...args: string[]): Promise<string> => {
      if (args[0] === "image" && args[1] === "inspect") return "{}";
      if (args[0] === "volume" && args[1] === "create") {
        const name = args[args.length - 1]!;
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length - 1; i += 1) {
          if (args[i] === "--label") {
            const [k, v] = args[i + 1]!.split("=");
            labels[k!] = v ?? "";
          }
        }
        volumes.set(name, { Name: name, Driver: "local", Scope: "local", Labels: labels });
        return `${name}\n`;
      }
      if (args[0] === "volume" && args[1] === "inspect") {
        const name = args[2]!;
        const vol = volumes.get(name);
        if (!vol) throw new Error(`Error: No such volume: ${name}`);
        return args.includes("--format") ? JSON.stringify(vol) : JSON.stringify([vol]);
      }
      if (args[0] === "volume" && args[1] === "rm") {
        const name = args[args.length - 1]!;
        if (opts.failRm) throw new Error("volume remove failed");
        volumes.delete(name);
        return `${name}\n`;
      }
      if (args[0] === "create") {
        createCalls += 1;
        const nameIdx = args.indexOf("--name");
        const name = args[nameIdx + 1]!;
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length - 1; i += 1) {
          if (args[i] === "--label") {
            const [k, v] = args[i + 1]!.split("=");
            labels[k!] = v ?? "";
          }
        }
        const id = createHash("sha256").update(`${name}-${createCalls}`).digest("hex");
        containers.set(name, { id, name, labels });
        return `${id}\n`;
      }
      if (args[0] === "ps") {
        return [...containers.values()].map((c) => c.id).join("\n");
      }
      if ((args[0] === "container" && args[1] === "inspect") || args[0] === "inspect") {
        const target = args[0] === "container" ? args[2]! : args[1]!;
        const hit = [...containers.values()].find((c) => c.id === target || c.name === target);
        if (!hit) throw new Error(`No such container: ${target}`);
        const obj = {
          Id: hit.id,
          Name: `/${hit.name}`,
          Config: { Labels: hit.labels },
          HostConfig: { ReadonlyRootfs: true, NetworkMode: "none" },
          State: { Running: false },
          Mounts: [],
        };
        return args.includes("--format") ? JSON.stringify(obj) : JSON.stringify([obj]);
      }
      if (args[0] === "rm") {
        if (opts.failRmWithTimeout) throw new DockerCommandTimeoutError(args, 60_000);
        const target = args[args.length - 1]!;
        for (const [k, v] of containers) {
          if (k === target || v.id === target) containers.delete(k);
        }
        return `${target}\n`;
      }
      throw new Error(`unexpected docker command: ${args.join(" ")}`);
    };

    const executeCopy = async (...args: string[]): Promise<string> => {
      cpCalls += 1;
      if (opts.failCpAttempts?.includes(cpCalls)) {
        throw new DockerCommandTimeoutError(args, 300_000);
      }
      return "";
    };

    const manager = new DockerSharedAssetsVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      executeDocker,
      async (ms) => { sleeps.push(ms); },
      executeCopy,
    );

    const baseInput = {
      jobId: randomUUID(),
      attemptId: randomUUID(),
      onDemandEnabled: true,
      candidateCount: 1,
      files: [{
        sourcePath,
        relativePath: "project/note.txt",
        versionId: randomUUID(),
        sha256: sha,
        byteLength: payload.byteLength,
      }],
      catalog: { rev: 1 },
      allocateVolume: async () => {
        allocateCalls += 1;
        return String(100 + allocateCalls);
      },
      onProgress: (phase: "copy_started" | "copy_completed") => { progress.push(phase); },
    };

    return {
      manager,
      baseInput,
      volumes,
      containers,
      sleeps,
      progress,
      executeDocker,
      executeCopy,
      stats: () => ({ cpCalls, createCalls, allocateCalls }),
    };
  };

  try {
    // 1) 首次 cp 超时 -> 清理 -> 退避 1.5s -> 第二次成功
    const h1 = makeHarness({ failCpAttempts: [1] });
    const volumeName = await h1.manager.prepare(h1.baseInput);
    assert.ok(volumeName);
    assert.equal(h1.stats().cpCalls, 2);
    assert.equal(h1.stats().allocateCalls, 1, "重试不得重复调用 allocateVolume");
    assert.deepEqual(h1.sleeps, [1_500]);
    assert.deepEqual(h1.progress, ["copy_started", "copy_started", "copy_completed"]);
    assert.equal(h1.containers.size, 0, "不得遗留 helper 容器");
    assert.equal(h1.volumes.size, 1, "仅保留最终 1 个卷");

    // 2) 连续 2 次 cp 超时 -> 终态抛 DockerCommandTimeoutError，0 孤儿 helper / 0 残留卷
    const h2 = makeHarness({ failCpAttempts: [1, 2] });
    await assert.rejects(
      h2.manager.prepare(h2.baseInput),
      (err: unknown) => err instanceof DockerCommandTimeoutError && err.subcommand === "cp",
    );
    assert.equal(h2.stats().cpCalls, 2);
    assert.deepEqual(h2.sleeps, [1_500]);
    assert.equal(h2.containers.size, 0);
    assert.equal(h2.volumes.size, 0);

    // 3) 退避前 assertCurrent 抛错 -> 立即中止，不得启动第二次 prepareOnce
    const h3 = makeHarness({ failCpAttempts: [1] });
    let failPermitAfterCopy = false;
    await assert.rejects(
      h3.manager.prepare({
        ...h3.baseInput,
        onProgress: (phase) => {
          h3.progress.push(phase);
          if (phase === "copy_started") failPermitAfterCopy = true;
        },
        assertCurrent: async () => {
          if (failPermitAfterCopy) throw new Error("lease_lost_before_retry");
        },
      }),
      (err: unknown) => err instanceof AggregateError
        && err.errors.some((item) => item instanceof Error && /lease_lost_before_retry/.test(item.message)),
    );
    assert.equal(h3.stats().cpCalls, 1);
    assert.deepEqual(h3.sleeps, []);

    // 4) 退避后 assertCurrent 抛错 -> 不得启动第二次 prepareOnce
    const h4 = makeHarness({ failCpAttempts: [1] });
    let slept = false;
    const h4Manager = new DockerSharedAssetsVolumeManager(
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
      h4.executeDocker,
      async (ms) => {
        h4.sleeps.push(ms);
        slept = true;
      },
      h4.executeCopy,
    );
    await assert.rejects(
      h4Manager.prepare({
        ...h4.baseInput,
        assertCurrent: async () => {
          if (slept) throw new Error("lease_lost_after_backoff");
        },
      }),
      /lease_lost_after_backoff/,
    );
    assert.equal(h4.stats().cpCalls, 1);
    assert.deepEqual(h4.sleeps, [1_500]);

    // 5) 清理同时失败（AggregateError）-> 严禁重试
    const h5 = makeHarness({ failCpAttempts: [1], failRm: true });
    await assert.rejects(
      h5.manager.prepare(h5.baseInput),
      AggregateError,
    );
    assert.equal(h5.stats().cpCalls, 1);
    assert.equal(h5.sleeps.includes(1_500), false, "清理同时失败时不得进入 cp 重试退避");

    // 6) removeWriterHelper 的 rm 超时 -> 严禁重试
    const h6 = makeHarness({ failRmWithTimeout: true });
    await assert.rejects(
      h6.manager.prepare(h6.baseInput),
      (err: unknown) => err instanceof DockerCommandTimeoutError && err.subcommand === "rm",
    );
    assert.equal(h6.stats().cpCalls, 1);
    assert.deepEqual(h6.sleeps, []);
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
  }
});
