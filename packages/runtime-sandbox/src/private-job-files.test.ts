import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFile, spawn } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PRIVATE_JOB_FILES_SCRIPT, materializePrivateJobFiles, privateCredentialEnvironment, privateFilesDeadlineMs, waitForSandboxReady } from "./private-job-files.js";
import { PRIVATE_CREDENTIAL_READER_SOURCE } from "./private-credential-reader.js";
import { privateJobFixture } from "./private-job-fixture.js";
import type { RuntimeHost, RuntimeProcess } from "./runtime-host.js";

const identity = "11111111-1111-4111-8111-111111111111";
const token = "ephemeral-fixture-token";
const linux = process.platform === "linux";

test("#1032 CLI environment carries paths and removes gateway, control, provider and telemetry values", () => {
  const base = `/workspace/.deepsonar-credentials-${identity}`;
  const environment = privateCredentialEnvironment({
    DEEPSONAR_API_TOKEN: token, DEEPSONAR_GATEWAY_TOKEN: token, DEEPSONAR_OM_GATEWAY_TOKEN: token,
    ANTHROPIC_AUTH_TOKEN: token, OPENAI_API_KEY: token, DEEPSEEK_API_KEY: token,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}`, HOME: "home", MODEL: "model",
  }, { paths: { "control-token": `${base}/control-token`, "gateway-token": `${base}/gateway-token` } });
  assert.deepEqual(environment, { HOME: "home", MODEL: "model",
    DEEPSONAR_CONTROL_TOKEN_FILE: `${base}/control-token`, DEEPSONAR_GATEWAY_TOKEN_FILE: `${base}/gateway-token` });
  assert.ok(!JSON.stringify(environment).includes(token));
});

function protocol(root: string, operation: string, files: Record<string, string> = { "gateway-token": token }, source = PRIVATE_JOB_FILES_SCRIPT): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("python3", ["-c", source, root, operation, identity], (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin!.on("error", reject);
    child.stdin!.end(`${JSON.stringify(files)}\n`);
  });
}

test("#1032 failure writing the second credential rolls back the first secret through held descriptors", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-partial-"));
  const inject = String.raw`
import os
real_write = os.write
writes = 0
def fail_second(fd, data):
    global writes
    writes += 1
    if writes == 2: raise OSError("synthetic second write failure")
    return real_write(fd, data)
os.write = fail_second
`;
  try {
    await assert.rejects(protocol(root, "create", { "control-token": "first-secret", "gateway-token": "second-secret" }, inject + PRIVATE_JOB_FILES_SCRIPT));
    assert.deepEqual(await readdir(root), [], "both partial and completed credential files must be removed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 failed creation never removes a replaced private directory", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-replaced-"));
  const inject = String.raw`
import os, sys
real_write = os.write
writes = 0
def replace_second(fd, data):
    global writes
    writes += 1
    if writes == 2:
        leaf = sys.argv[1] + "/.deepsonar-credentials-" + sys.argv[3]
        os.rename(leaf, leaf + "-moved")
        os.mkdir(leaf, 0o700)
        with open(leaf + "/unrelated", "w") as replacement: replacement.write("keep")
        raise OSError("synthetic replacement")
    return real_write(fd, data)
os.write = replace_second
`;
  try {
    await assert.rejects(protocol(root, "create", { "control-token": "first-secret", "gateway-token": "second-secret" }, inject + PRIVATE_JOB_FILES_SCRIPT));
    const leaf = path.join(root, `.deepsonar-credentials-${identity}`);
    assert.equal(await readFile(path.join(leaf, "unrelated"), "utf8"), "keep");
    assert.deepEqual(await readdir(leaf + "-moved"), [], "held directory loses its created secrets even after a rename");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 private credentials are created 0600 inside a fresh 0700 directory and cleaned exactly", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-"));
  const directory = path.join(root, `.deepsonar-credentials-${identity}`);
  try {
    assert.equal(await protocol(root, "create"), "ok\n");
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const file = path.join(directory, "gateway-token");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(file)).nlink, 1);
    assert.equal(await readFile(file, "utf8"), token);
    await assert.rejects(protocol(root, "create"), "existing private directories must never be reused");
    assert.equal(await readFile(file, "utf8"), token);
    assert.equal(await protocol(root, "check"), "ok\n");
    assert.equal(await protocol(root, "cleanup"), "ok\n");
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 first write already has private permissions and Pi auth copies use exclusive creation", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-window-"));
  const auth = JSON.stringify({ fixture: { type: "api_key", key: token } });
  const payload = { "gateway-token": token, "pi-auth.json": auth };
  const inspect = String.raw`
import os, stat
real_write = os.write
def inspect_write(fd, data):
    info = os.fstat(fd)
    assert stat.S_IMODE(info.st_mode) == 0o600
    assert info.st_uid == os.geteuid() and info.st_nlink == 1
    return real_write(fd, data)
os.write = inspect_write
`;
  try {
    await protocol(root, "create", payload, inspect + PRIVATE_JOB_FILES_SCRIPT);
    await protocol(root, "pi-auth", payload, inspect + PRIVATE_JOB_FILES_SCRIPT);
    const copy = path.join(root, ".deepsonar-home/.pi/agent/auth.json");
    assert.equal(await readFile(copy, "utf8"), auth);
    assert.equal((await stat(copy)).mode & 0o777, 0o600);
    await assert.rejects(protocol(root, "pi-auth", payload), "an existing auth file must not be overwritten");
    assert.equal(await readFile(copy, "utf8"), auth);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 Linux trusted reader rejects changed file permissions and links", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-reader-"));
  const reader = await import(`data:text/javascript;base64,${Buffer.from(PRIVATE_CREDENTIAL_READER_SOURCE).toString("base64")}`);
  try {
    await protocol(root, "create");
    const file = path.join(root, `.deepsonar-credentials-${identity}`, "gateway-token");
    assert.equal(reader.readPrivateCredential(file), token);
    await chmod(file, 0o644);
    assert.throws(() => reader.readPrivateCredential(file), /PRIVATE_CREDENTIAL_REJECTED/u);
    await chmod(file, 0o600);
    await link(file, path.join(root, "linked"));
    assert.throws(() => reader.readPrivateCredential(file), /PRIVATE_CREDENTIAL_REJECTED/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 private writes reject symlink parents and preexisting private directories", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-links-"));
  try {
    const real = path.join(root, "real");
    await mkdir(real, { mode: 0o700 });
    const alias = path.join(root, "alias");
    await symlink(real, alias);
    await assert.rejects(protocol(alias, "create"));
    await assert.rejects(protocol(path.join(alias, "nested"), "create"));
    const directory = path.join(real, `.deepsonar-credentials-${identity}`);
    await mkdir(directory, { mode: 0o700 });
    await writeFile(path.join(directory, "gateway-token"), "unchanged", { mode: 0o600 });
    await assert.rejects(protocol(real, "create"));
    assert.equal(await readFile(path.join(directory, "gateway-token"), "utf8"), "unchanged");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 reads and cleanup reject hardlinks, symlinks, permissive modes and unexpected entries", { skip: !linux }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-private-tamper-"));
  try {
    await protocol(root, "create");
    const directory = path.join(root, `.deepsonar-credentials-${identity}`);
    const file = path.join(directory, "gateway-token");
    const outside = path.join(root, "outside");
    await link(file, outside);
    await assert.rejects(protocol(root, "check"));
    await assert.rejects(protocol(root, "cleanup"));
    assert.equal(await readFile(outside, "utf8"), token);
    await rm(outside);
    await chmod(file, 0o644);
    await assert.rejects(protocol(root, "check"));
    await chmod(file, 0o600);
    await chmod(directory, 0o755);
    await assert.rejects(protocol(root, "check"));
    await chmod(directory, 0o700);
    await writeFile(outside, "outside");
    await rm(file);
    await symlink(outside, file);
    await assert.rejects(protocol(root, "check"));
    await assert.rejects(protocol(root, "cleanup"));
    assert.equal(await readFile(outside, "utf8"), "outside");
    await rm(file);
    await writeFile(file, token, { mode: 0o600 });
    await writeFile(path.join(directory, "unexpected"), "keep");
    await assert.rejects(protocol(root, "cleanup"));
    assert.equal(await readFile(file, "utf8"), token, "validate the entire directory before deleting any file");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("#1032 credential payload travels only through live stdin and writer failure blocks startup", async () => {
  const commands: string[] = [];
  const inputs: string[] = [];
  let exitCode = 0;
  const host = {
    async runAsync(command: string, options: unknown) {
      commands.push(command, JSON.stringify((options as { env?: unknown }).env) ?? "");
      return {
        stdinClosed: false,
        async write(value: string) { inputs.push(value); },
        async closeStdin() {},
        async kill() {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout", chunk: "ok\n" };
          yield { type: "exit", exitCode };
        },
      } as RuntimeProcess;
    },
    async uploadFile() { assert.fail("credential writes must not use uploadFile or its temporary files"); },
  } as unknown as RuntimeHost;
  const result = await materializePrivateJobFiles(host, { "gateway-token": token });
  assert.match(result.directory, /^\/workspace\/\.deepsonar-credentials-[a-f0-9-]+$/u);
  assert.equal(inputs[0], `${JSON.stringify({ "gateway-token": token })}\n`);
  assert.ok(commands.every(command => !command.includes(token)));
  exitCode = 1;
  await assert.rejects(materializePrivateJobFiles(host, { "gateway-token": token }), /PRIVATE_JOB_FILES_REJECTED/u);
});

test("#1032 trusted readers reject arbitrary paths and missing file sources", async () => {
  const reader = await import(`data:text/javascript;base64,${Buffer.from(PRIVATE_CREDENTIAL_READER_SOURCE).toString("base64")}`);
  for (const file of [undefined, "/tmp/token", "/workspace/.deepsonar/gateway-token",
    "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/../gateway-token"]) {
    assert.throws(() => reader.readPrivateCredential(file), /PRIVATE_CREDENTIAL_REJECTED/u);
  }
  assert.equal(reader.readPrivateCredential(undefined, true), undefined);
  assert.throws(() => reader.readPrivateCredential("", true), /PRIVATE_CREDENTIAL_REJECTED/u);
});

/** #1311：私有文件协议的 5 种失败必须各自可辨识，且不泄漏文件名与凭据。 */
/** 替身失败输出里真的写入一段"像凭据"的文本：负向断言必须对真实出现过的内容生效。 */
const FAIL_SECRET = "synthetic-fail-secret-e7c1";

function fakeHost(chunks: Array<Record<string, unknown>>, failAfterFirst = false): RuntimeHost {
  const fail: Array<Record<string, unknown>> = [
    { type: "stderr", chunk: `boom ${FAIL_SECRET}` },
    { type: "exit", exitCode: 3 },
  ];
  let runs = 0;
  // SAFETY: 只用到 runAsync 一个方法，测试替身无需实现 RuntimeHost 的其余能力。
  return { runAsync: async () => {
    const use = failAfterFirst && runs++ > 0 ? fail : chunks;
    return {
      async *[Symbol.asyncIterator]() { for (const chunk of use) yield chunk; },
      write: async () => {},
      kill: async () => {},
    };
  } } as unknown as RuntimeHost;
}

test("#1311 五类失败只暴露代码定义的 reason/operation 与数字或布尔量", async () => {
  const secret = "synthetic-control-token";
  const cases: Array<[Array<Record<string, unknown>>, RegExp, string]> = [
    [[{ type: "stderr", chunk: `Traceback ValueError: ${secret}` }, { type: "exit", exitCode: 3 }],
      /^PRIVATE_JOB_FILES_REJECTED reason=exit_nonzero operation=create detail=exit=3,stderr_present=true$/u, "exit_nonzero"],
    [[{ type: "stderr", chunk: `${secret} 不可写` }, { type: "stdout", chunk: "nope\n" }, { type: "exit", exitCode: 0 }],
      /^PRIVATE_JOB_FILES_REJECTED reason=protocol_unexpected operation=create detail=exited=true,stderr_present=true$/u, "protocol_unexpected"],
  ];
  for (const [chunks, shape, label] of cases) {
    await assert.rejects(materializePrivateJobFiles(fakeHost(chunks), { "control-token": secret }),
      (error: Error) => {
        assert.match(error.message, shape, label);
        assert.ok(!error.message.includes(secret), `${label} 不得带出凭据原文`);
        assert.ok(!/Traceback|不可写/u.test(error.message), `${label} 不得带出自由文本`);
        return true;
      });
  }
});

test("#1311 三个后续阶段同样不带自由文本", async () => {
  const secret = "synthetic-control-token";
  const created = await materializePrivateJobFiles(
    fakeHost([{ type: "stdout", chunk: "ok\n" }, { type: "exit", exitCode: 0 }], true), { "control-token": secret });
  for (const [label, operation, invoke] of [
    ["check", "check", () => created.check()],
    ["cleanup", "cleanup", () => created.cleanup()],
    ["installPiAuth", "pi-auth", () => created.installPiAuth()],
  ] as const) {
    await assert.rejects(invoke,
      (error: Error) => {
        // 三个阶段各自断言精确的 reason / operation，而不是只看前缀。
        assert.match(error.message,
          new RegExp(`^PRIVATE_JOB_FILES_REJECTED reason=exit_nonzero operation=${operation} detail=exit=3,stderr_present=true$`, "u"),
          label);
        assert.ok(!error.message.includes(secret), `${label} 不得带出凭据原文`);
        // 替身 stderr 里确实出现过这些内容：错误文本必须只留代码定义的字段。
        assert.ok(!error.message.includes(FAIL_SECRET), `${label} 不得带出 stderr 原文`);
        assert.ok(!/boom/u.test(error.message), `${label} 不得带出 stderr 自由文本`);
        return true;
      });
  }
});

test("#1311 非法文件名只报个数，不把名字写进错误", async () => {
  await assert.rejects(materializePrivateJobFiles(fakeHost([]), { "secret-name-xyz": "value" }),
    (error: Error) => /reason=invalid_names operation=create detail=count=1$/u.test(error.message)
      && !error.message.includes("secret-name-xyz"));
});

test("#1311 宿主启动、写入与读流异常归为传输不可达，不带原始文本", async () => {
  const secret = "{{SECRET_x3j5vp7q}}";
  const protocolError = (message: string, operation: string) => ({
    message,
    check: (error: Error) => {
      assert.match(error.message,
        new RegExp(`^PRIVATE_JOB_FILES_REJECTED reason=transport_unreachable operation=${operation} detail=exited=false,stderr_present=false$`, "u"));
      assert.ok(!error.message.includes(secret), "不得带出宿主原始文本");
      return true;
    },
  });

  // 启动就抛：以前 runAsync 在 try 外，原始消息会直接冒出来。
  const startFailure = protocolError(`spawn 失败：${secret}`, "create");
  await assert.rejects(
    materializePrivateJobFiles({ runAsync: async () => { throw new Error(startFailure.message); } } as never,
      { "control-token": secret }),
    startFailure.check,
  );

  // 写入抛错：同样是协议异常，不泄露写入内容。
  const writeFailure = protocolError(`write 失败：${secret}`, "create");
  const okChunks = [{ type: "stdout", chunk: "ok\n" }, { type: "exit", exitCode: 0 }];
  await assert.rejects(
    materializePrivateJobFiles({
      runAsync: async () => ({
        async *[Symbol.asyncIterator]() { for (const chunk of okChunks) yield chunk; },
        write: async () => { throw new Error(writeFailure.message); },
        kill: async () => {},
      }),
    } as never, { "control-token": secret }),
    writeFailure.check,
  );

  // 读流抛错：仍然是协议异常，不把驱动消息原样上抛。
  const readFailure = protocolError(`stream 失败：${secret}`, "create");
  await assert.rejects(
    materializePrivateJobFiles({
      runAsync: async () => ({
        async *[Symbol.asyncIterator]() { throw new Error(readFailure.message); },
        write: async () => {},
        kill: async () => {},
      }),
    } as never, { "control-token": secret }),
    readFailure.check,
  );
});

test("#1311 截止时间覆盖宿主启动：runAsync 卡住也按 timeout 失败", async () => {
  const previous = process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
  // 收紧到下限，避免用例等满 15 秒；上限/下限由 privateFilesDeadlineMs 校验。
  process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = "100";
  try {
    await assert.rejects(
      materializePrivateJobFiles({ runAsync: () => new Promise<never>(() => {}) } as never,
        { "control-token": token }),
      (error: Error) => {
        assert.match(error.message, /^PRIVATE_JOB_FILES_REJECTED reason=timeout operation=create/u,
          "宿主启动阶段卡住时也必须归为 timeout，而不是无限等待");
        assert.match(error.message, /timeout_ms=100/u);
        return true;
      },
    );
  } finally {
    if (previous === undefined) delete process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
    else process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = previous;
  }
});

test("#1311 超时后迟到的句柄不写入、只清理一次", async () => {
  const previous = process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
  process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = "100";
  const writes: string[] = [];
  let kills = 0;
  try {
    const lateHost = {
      runAsync: () => new Promise((resolve) => {
        setTimeout(() => resolve({
          async *[Symbol.asyncIterator]() {
            yield { type: "stdout", chunk: "ok\n" };
            yield { type: "exit", exitCode: 0 };
          },
          write: async (chunk: string) => { writes.push(chunk); },
          kill: async () => { kills += 1; },
        }), 250);
      }),
    };
    await assert.rejects(
      materializePrivateJobFiles(lateHost as never, { "control-token": token }),
      (error: Error) => {
        assert.match(error.message, /^PRIVATE_JOB_FILES_REJECTED reason=timeout/u);
        return true;
      },
    );
    // 等迟到句柄真的返回，验证它既没写入、也只被清理一次。
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(writes.length, 0, "超时后迟到的句柄不得写入");
    assert.equal(kills, 1, "清理只做一次");
  } finally {
    if (previous === undefined) delete process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
    else process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = previous;
  }
});

test("#1311 清理同步抛错不得把超时改成协议异常，也不回显原始信息", async () => {
  const previous = process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
  process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = "100";
  try {
    const host = { runAsync: () => new Promise((resolve) => setTimeout(() => resolve({
      async *[Symbol.asyncIterator]() { yield { type: "exit", exitCode: 0 }; },
      write: async () => {},
      kill: () => { throw new Error("kill 同步失败 synthetic-${'x'}"); },
    }), 250)) };
    await assert.rejects(
      materializePrivateJobFiles(host as never, { "control-token": token }),
      (error: Error) => {
        assert.match(error.message, /^PRIVATE_JOB_FILES_REJECTED reason=timeout/u, "主错误必须是超时");
        assert.ok(!error.message.includes("kill 同步失败"), "不得回显清理失败原文");
        return true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    if (previous === undefined) delete process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
    else process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = previous;
  }
});

test("#1311 截止时间只允许收紧，不接受放宽到 15 秒以上", () => {
  assert.equal(privateFilesDeadlineMs({ DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS: "60000" }), 15_000);
  assert.equal(privateFilesDeadlineMs({ DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS: "100" }), 100);
  assert.equal(privateFilesDeadlineMs({}), 15_000);
});

/** #1394：按调用次序返回不同输出的宿主替身，并记录实际调用次数。 */
function sequencedHost(outputs: Array<Array<Record<string, unknown>>>): { host: RuntimeHost; runs: () => number } {
  let runs = 0;
  // SAFETY: 只用到 runAsync 一个方法，测试替身无需实现 RuntimeHost 的其余能力。
  const host = { runAsync: async () => {
    const chunks = outputs[Math.min(runs, outputs.length - 1)]!;
    runs += 1;
    return {
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
      write: async () => {},
      kill: async () => {},
    };
  } } as unknown as RuntimeHost;
  return { host, runs: () => runs };
}

test("#1394 缺 exit 帧不重试：未知写入结果不得自动重复 create", async () => {
  // 该合成帧只证明没收到结束通知，不证明宿主未执行或未落盘；create 在成功回执前已写凭据，
  // 因此在未知写入结果后不自动重试，只保留脱敏归因。
  const { host, runs } = sequencedHost([[{ type: "stdout", chunk: '{"partial":1}\n' }]]);
  await assert.rejects(
    materializePrivateJobFiles(host, { "control-token": "synthetic-create-retry" }),
    /^Error: PRIVATE_JOB_FILES_REJECTED reason=transport_unreachable operation=create/u,
  );
  assert.equal(runs(), 1, "未知写入结果后不得自动重试");
});

test("#1394 有 exit 帧但输出不符属真实协议不符，不重试", async () => {
  const { host, runs } = sequencedHost([[{ type: "stdout", chunk: "not-ok\n" }, { type: "exit", exitCode: 0 }]]);
  await assert.rejects(
    materializePrivateJobFiles(host, { "control-token": "synthetic-create-retry" }),
    /^Error: PRIVATE_JOB_FILES_REJECTED reason=protocol_unexpected operation=create detail=exited=true/u,
  );
  assert.equal(runs(), 1, "协议不符不得被当成传输抖动重试");
});

test("#1394 冷启动探活在预算内重试，宿主可用后照常写凭据", async () => {
  let probes = 0;
  let writes = 0;
  const host = {
    // 前两次探活失败（execd 还没监听），第三次起可用。
    run: async () => {
      probes += 1;
      if (probes <= 2) throw new Error("connection refused");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async (command: string) => {
      if (command === "true") {
        return {
          stdinClosed: false,
          write: async () => {},
          closeStdin: async () => {},
          kill: async () => {},
          async *[Symbol.asyncIterator]() {
            yield { type: "exit", exitCode: 0 };
          },
        };
      }
      writes += 1;
      // 完整 RuntimeProcess 形状：协议要写 stdin 才能走完 create。
      return {
        stdinClosed: false,
        write: async () => {},
        closeStdin: async () => {},
        kill: async () => {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout", chunk: "ok\n" };
          yield { type: "exit", exitCode: 0 };
        },
      };
    },
  };
  const files = await materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" });
  assert.equal(probes, 3, "探活必须重试到可用为止");
  assert.equal(writes, 1, "可用后只发起一次 create");
  assert.equal(files.paths["control-token"], `${files.directory}/control-token`);
});

test("#1394 探活持续失败按传输不可用失败，且一次 create 都不发起", async () => {
  const previous = process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
  process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = "1000";
  let writes = 0;
  try {
    const host = {
      run: async () => { throw new Error("connection refused"); },
      runAsync: async () => { writes += 1; return (async function* () { yield { type: "exit", exitCode: 0 }; })(); },
    };
    await assert.rejects(
      materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" }),
      /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create/u,
    );
    assert.equal(writes, 0, "宿主一直不可用时不得尝试写凭据");
  } finally {
    if (previous === undefined) delete process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
    else process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = previous;
  }
});

// #1394 关单条件：超过期限还没就绪就必须停，且不写任何凭据。
// 旧实现只在 catch 里看表，探活卡住时永远等不到结论；超期后才返回的成功还会继续写凭据。
async function withProbeBudget<T>(timeoutMs: number, run: () => Promise<T>): Promise<T> {
  const previous = process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
  process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = String(timeoutMs);
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
    else process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = previous;
  }
}

test("#1394 探活卡住时按期限停止，不无限等也不写凭据", async () => {
  let writes = 0;
  const startedAt = Date.now();
  await withProbeBudget(300, async () => {
    const host = {
      run: () => new Promise<never>(() => {}),
      runAsync: async () => { writes += 1; return (async function* () { yield { type: "exit", exitCode: 0 }; })(); },
    };
    await assert.rejects(
      materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" }),
      /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create detail=timeout_ms=300/u,
    );
  });
  assert.equal(writes, 0, "探活没结论时不得尝试写凭据");
  assert.ok(Date.now() - startedAt < 5_000, "探活卡住必须按期限返回，不能挂住任务");
});

test("#1394 探活超期后才成功也不算就绪，不写凭据", async () => {
  let writes = 0;
  await withProbeBudget(200, async () => {
    const host = {
      // 400ms 后才返回成功，但预算只有 200ms：迟到的成功不得改判为已就绪。
      run: () => new Promise<never>(resolve => setTimeout(() => {
        (resolve as unknown as (value: unknown) => void)({ exitCode: 0, stdout: "", stderr: "" });
      }, 400)),
      runAsync: async () => { writes += 1; return (async function* () { yield { type: "exit", exitCode: 0 }; })(); },
    };
    await assert.rejects(
      materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" }),
      /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create/u,
    );
  });
  assert.equal(writes, 0, "超期后返回的成功不得继续写凭据");
});

test("#1394 探活退出码非零不算就绪，重试到零才写凭据", async () => {
  let writes = 0;
  let probes = 0;
  const host = {
    run: async () => {
      probes += 1;
      return { exitCode: probes <= 2 ? 1 : 0, stdout: "", stderr: "" };
    },
    runAsync: async (command: string) => {
      if (command === "true") {
        return {
          stdinClosed: false,
          write: async () => {},
          closeStdin: async () => {},
          kill: async () => {},
          async *[Symbol.asyncIterator]() {
            yield { type: "exit", exitCode: 0 };
          },
        };
      }
      writes += 1;
      // 完整 RuntimeProcess 形状：协议要写 stdin 才能走完 create。
      return {
        stdinClosed: false,
        write: async () => {},
        closeStdin: async () => {},
        kill: async () => {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout", chunk: "ok\n" };
          yield { type: "exit", exitCode: 0 };
        },
      };
    },
  };
  await materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" });
  assert.equal(probes, 3, "退出码非零属未就绪，必须重试");
  assert.equal(writes, 1, "真正就绪后只发起一次 create");
});

test("PTY 只读探活失败时继续退避，PTY 就绪前不得发起 create", async () => {
  let commandProbes = 0;
  let ptyProbes = 0;
  let creates = 0;
  const host = {
    run: async () => {
      commandProbes += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async (command: string) => {
      if (command === "true") {
        ptyProbes += 1;
        if (ptyProbes <= 2) throw new Error("OPENSANDBOX_PTY_CREATE_FAILED HTTP_502");
        return {
          stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
          async *[Symbol.asyncIterator]() { yield { type: "exit", exitCode: 0 }; },
        };
      }
      creates += 1;
      return {
        stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout", chunk: "ok\n" };
          yield { type: "exit", exitCode: 0 };
        },
      };
    },
  };
  await materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" });
  assert.equal(commandProbes, 1, "HTTP /command 就绪后无需重复探活");
  assert.equal(ptyProbes, 3, "PTY 通道前两次 502 后在第三次就绪");
  assert.equal(creates, 1, "PTY 就绪后只发起一次 create");
});

test("PTY 只读探活持续失败或超时时按 host_unavailable 终止，绝不发起 create", async () => {
  let creates = 0;
  let probeKills = 0;
  await withProbeBudget(250, async () => {
    const host = {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runAsync: async (command: string) => {
        if (command === "true") {
          return {
            stdinClosed: false, write: async () => {}, closeStdin: async () => {},
            kill: async () => { probeKills += 1; },
            async *[Symbol.asyncIterator]() { await new Promise<never>(() => {}); },
          };
        }
        creates += 1;
        return {
          stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
          async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok\n" }; yield { type: "exit", exitCode: 0 }; },
        };
      },
    };
    await assert.rejects(
      materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" }),
      /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create/u,
    );
  });
  assert.equal(creates, 0, "PTY 探活未通过时不得发起 create");
  assert.ok(probeKills >= 1, "超时挂死的探活句柄必须被清理");
});

test("create 握手阶段（write 之前）瞬时失败在预算内自动重试并成功，write 后断连仍绝不重试", async () => {
  let handshakeAttempts = 0;
  const writes: string[] = [];
  const host = {
    runAsync: async () => {
      handshakeAttempts += 1;
      if (handshakeAttempts <= 2) throw new Error("OPENSANDBOX_PTY_TRANSPORT_ERROR");
      return {
        stdinClosed: false,
        write: async (data: string) => { writes.push(data); },
        closeStdin: async () => {},
        kill: async () => {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout", chunk: "ok\n" };
          yield { type: "exit", exitCode: 0 };
        },
      };
    },
  };
  const files = await materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" });
  assert.equal(handshakeAttempts, 3, "write 前握手失败允许在退避内重试");
  assert.equal(writes.length, 1, "凭据只发送一次");
  assert.ok(files.paths["control-token"]);

  let postWriteRuns = 0;
  let postWriteSent = 0;
  const failAfterWriteHost = {
    runAsync: async () => {
      postWriteRuns += 1;
      return {
        stdinClosed: false,
        write: async () => { postWriteSent += 1; },
        closeStdin: async () => {},
        kill: async () => {},
        async *[Symbol.asyncIterator]() { /* 缺 exit 帧 */ },
      };
    },
  };
  await assert.rejects(
    materializePrivateJobFiles(failAfterWriteHost as never, { "control-token": "synthetic-control" }),
    /^Error: PRIVATE_JOB_FILES_REJECTED reason=transport_unreachable operation=create detail=exited=false,stderr_present=false$/u,
  );
  assert.equal(postWriteSent, 1);
  assert.equal(postWriteRuns, 1, "凭据发出后断连必须保持 fail closed，绝不重试");
});

test("waitForSandboxReady 在 commandReady 后 PTY 探活超期时不泄漏 unhandledRejection 并取消信号", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const seenOptions: Array<{ connectTimeoutMs?: number; signal?: AbortSignal }> = [];
  let commandRuns = 0;
  let createCalls = 0;
  try {
    await withProbeBudget(180, async () => {
      const host = {
        run: async (_command: string, options?: { timeoutMs?: number; idempotent?: boolean }) => {
          commandRuns += 1;
          assert.equal(options?.idempotent, true, "只读 /command 探活必须标记 idempotent");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        runAsync: async (command: string, options?: { connectTimeoutMs?: number; signal?: AbortSignal }) => {
          if (command === "true") {
            seenOptions.push({ connectTimeoutMs: options?.connectTimeoutMs, signal: options?.signal });
            return await new Promise<never>(() => {});
          }
          createCalls += 1;
          return {
            stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
            async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok\n" }; yield { type: "exit", exitCode: 0 }; },
          };
        },
      };
      await assert.rejects(
        materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" }),
        /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create detail=timeout_ms=180,count=1$/u,
      );
    });
    // 等待额外微任务与定时器周期，确保没有迟到的未捕获 rejected promise。
    await new Promise(resolve => setTimeout(resolve, 60));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(commandRuns, 1);
  assert.equal(createCalls, 0);
  assert.equal(unhandled.length, 0, "commandReady 后不得残留无人 await 的 rejected timer promise");
  assert.equal(seenOptions.length, 1);
  assert.ok(seenOptions[0]!.connectTimeoutMs !== undefined && seenOptions[0]!.connectTimeoutMs! <= 180);
  assert.equal(seenOptions[0]!.signal?.aborted, true, "总预算到期时必须中止 PTY 探活信号");
});

test("probePtyReady 在单次短建连超时后继续重试并在预算内成功", async () => {
  let ptyProbes = 0;
  let creates = 0;
  const seenConnectTimeouts: number[] = [];
  await withProbeBudget(4_500, async () => {
    const host = {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runAsync: async (command: string, options?: { connectTimeoutMs?: number; signal?: AbortSignal }) => {
        if (command === "true") {
          ptyProbes += 1;
          if (options?.connectTimeoutMs !== undefined) seenConnectTimeouts.push(options.connectTimeoutMs);
          if (ptyProbes === 1) {
            throw new Error("OPENSANDBOX_PTY_CONNECT_TIMEOUT");
          }
          return {
            stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
            async *[Symbol.asyncIterator]() { yield { type: "exit", exitCode: 0 }; },
          };
        }
        creates += 1;
        return {
          stdinClosed: false, write: async () => {}, closeStdin: async () => {}, kill: async () => {},
          async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok\n" }; yield { type: "exit", exitCode: 0 }; },
        };
      },
    };
    await materializePrivateJobFiles(host as never, { "control-token": "synthetic-control" });
  });
  assert.equal(ptyProbes, 2);
  assert.equal(creates, 1);
  assert.ok(seenConnectTimeouts.length === 2 && seenConnectTimeouts.every((v) => v <= 4_000));
});

function createSortedVirtualClock(t: TestContext, startMs: number) {
  let now = startMs;
  const sleeps: number[] = [];
  interface PendingTimer {
    handle: ReturnType<typeof setTimeout>;
    dueAt: number;
    delay: number;
    cancelled: boolean;
    run: () => void;
  }
  const queue: PendingTimer[] = [];
  let scheduled = false;
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const byHandle = new Map<ReturnType<typeof setTimeout>, PendingTimer>();

  const flushNext = () => {
    scheduled = false;
    while (queue.length > 0 && queue[0]!.cancelled) queue.shift();
    const next = queue.shift();
    if (!next) return;
    byHandle.delete(next.handle);
    if (next.dueAt > now) now = next.dueAt;
    sleeps.push(next.delay);
    next.run();
    if (queue.length > 0) {
      scheduled = true;
      realSetTimeout(flushNext, 0);
    }
  };

  const mockSetTimeout = Object.assign(
    (fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const ms = Math.max(0, Number(delay ?? 0));
      const handle = realSetTimeout(() => {}, 0);
      realClearTimeout(handle);
      const entry: PendingTimer = {
        handle,
        dueAt: now + ms,
        delay: ms,
        cancelled: false,
        run: () => fn(...args),
      };
      byHandle.set(handle, entry);
      let insertAt = queue.length;
      while (insertAt > 0 && queue[insertAt - 1]!.dueAt > entry.dueAt) insertAt -= 1;
      queue.splice(insertAt, 0, entry);
      if (!scheduled) {
        scheduled = true;
        realSetTimeout(flushNext, 0);
      }
      return handle;
    },
    { __promisify__: realSetTimeout.__promisify__ },
  );

  const mockClearTimeout: typeof clearTimeout = (handle) => {
    if (typeof handle === "object" && handle !== null) {
      const entry = byHandle.get(handle);
      if (entry) {
        entry.cancelled = true;
        byHandle.delete(handle);
        return;
      }
    }
    realClearTimeout(handle);
  };

  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", mockSetTimeout as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", mockClearTimeout);
  return {
    now: () => now,
    elapsed: () => now - startMs,
    sleeps,
  };
}

function okProcess(): RuntimeProcess {
  return {
    stdinClosed: false,
    write: async () => {},
    closeStdin: async () => {},
    kill: async () => {},
    async *[Symbol.asyncIterator]() {
      yield { type: "stdout", chunk: "ok\n" };
      yield { type: "exit", exitCode: 0 };
    },
  };
}

test("#2085 waitForSandboxReady 对非有限或非正 deadlineMs 立即 fail closed", async () => {
  let probes = 0;
  const host: Pick<RuntimeHost, "run" | "runAsync"> = {
    run: async () => {
      probes += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async () => okProcess(),
  };
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
    await assert.rejects(
      waitForSandboxReady(host as RuntimeHost, invalid),
      /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create detail=timeout_ms=[^,]+,count=0$/u,
    );
  }
  assert.equal(probes, 0);
});

test("#2085 冷态 materializePrivateJobFiles：/command 快速拒绝 ECONNREFUSED 持续 4.5s 后恢复，走完 3200ms 退避并仅写入一次", async (t) => {
  const clock = createSortedVirtualClock(t, 1_000_000);
  const seenTimeoutMs: Array<{ elapsed: number; timeoutMs: number }> = [];
  let probes = 0;
  let creates = 0;
  const host: Pick<RuntimeHost, "run" | "runAsync"> = {
    run: async (_command, options) => {
      probes += 1;
      seenTimeoutMs.push({ elapsed: clock.elapsed(), timeoutMs: options?.timeoutMs ?? -1 });
      if (clock.elapsed() < 4_500) {
        assert.equal(creates, 0, "恢复前不得发起任何 create 写入");
        throw new Error("ECONNREFUSED");
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async (command) => {
      if (command !== "true") creates += 1;
      return okProcess();
    },
  };

  await materializePrivateJobFiles(host as RuntimeHost, { "control-token": "synthetic-control" });
  assert.equal(probes, 8);
  assert.equal(creates, 1);
  assert.deepEqual(clock.sleeps, [50, 100, 200, 400, 800, 1600, 3200]);
  assert.equal(clock.elapsed(), 6_350);
  for (const entry of seenTimeoutMs) {
    assert.ok(entry.timeoutMs <= Math.min(5_000, Math.max(1, 15_000 - entry.elapsed)));
  }
});

test("#2085 冷态 materializePrivateJobFiles：/command 立即就绪但 PTY 持续拒绝 4.5s 后恢复，仅探测一次 /command 并物化一次", async (t) => {
  const clock = createSortedVirtualClock(t, 1_500_000);
  let commandProbes = 0;
  let ptyProbes = 0;
  let creates = 0;
  const host: Pick<RuntimeHost, "run" | "runAsync"> = {
    run: async () => {
      commandProbes += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async (command) => {
      if (command === "true") {
        ptyProbes += 1;
        if (clock.elapsed() < 4_500) {
          assert.equal(creates, 0, "PTY 恢复前不得发起任何 create 写入");
          throw new Error("ECONNREFUSED");
        }
        return okProcess();
      }
      creates += 1;
      return okProcess();
    },
  };

  await materializePrivateJobFiles(host as RuntimeHost, { "control-token": "synthetic-control" });
  assert.equal(commandProbes, 1);
  assert.equal(ptyProbes, 8);
  assert.equal(creates, 1);
  assert.deepEqual(clock.sleeps, [50, 100, 200, 400, 800, 1600, 3200]);
  assert.equal(clock.elapsed(), 6_350);
});

test("#2085 冷态 materializePrivateJobFiles：持续 502 超过 15s 预算后用尽预算、收紧后期 timeoutMs 并零写入", async (t) => {
  const clock = createSortedVirtualClock(t, 2_000_000);
  const seenTimeoutMs: number[] = [];
  let probes = 0;
  let creates = 0;
  const host: Pick<RuntimeHost, "run" | "runAsync"> = {
    run: async (_command, options) => {
      probes += 1;
      seenTimeoutMs.push(options?.timeoutMs ?? -1);
      throw new Error("HTTP 502 Bad Gateway");
    },
    runAsync: async () => {
      creates += 1;
      return okProcess();
    },
  };

  await assert.rejects(
    materializePrivateJobFiles(host as RuntimeHost, { "control-token": "synthetic-control" }),
    /^Error: PRIVATE_JOB_FILES_REJECTED reason=host_unavailable operation=create detail=timeout_ms=15000,count=10$/u,
  );
  assert.equal(probes, 10);
  assert.equal(creates, 0);
  assert.deepEqual(clock.sleeps, [50, 100, 200, 400, 800, 1600, 3200, 3200, 3200, 2250]);
  assert.equal(clock.elapsed(), 15_000);
  assert.equal(seenTimeoutMs.at(-1), 2_250, "第 10 次探测（t=12750ms）传入 host.run 的 timeoutMs 必须收紧至剩余预算 2250ms");
});

test("#2122 onFailure reports fixed { operation, reason } for create/check/cleanup/pi-auth and ignores spoofed errors", async () => {
  const { parsePrivateJobFilesRejection } = await import("./private-job-files.js");
  const observed: Array<{ operation: string; reason: string }> = [];

  // Spoofed error with matching message text must NOT be parsed as a protocol rejection.
  assert.equal(
    parsePrivateJobFilesRejection(new Error("PRIVATE_JOB_FILES_REJECTED reason=exit_nonzero operation=create detail=exit=1")),
    null,
  );

  // invalid_names triggers onFailure once even when callback throws.
  await assert.rejects(
    materializePrivateJobFiles(
      fakeHost([]),
      { "bad-name-secret": "value" },
      {
        onFailure: (event) => {
          observed.push(event);
          throw new Error("callback failure must not override rejection");
        },
      },
    ),
    /^Error: PRIVATE_JOB_FILES_REJECTED reason=invalid_names operation=create detail=count=1$/u,
  );

  // check / cleanup / pi-auth failures each report their exact operation & reason.
  let callIndex = 0;
  const host = {
    runAsync: async (command: string) => {
      callIndex += 1;
      if (callIndex === 1) return fakeHost([{ type: "stdout", chunk: "ok\n" }, { type: "exit", exitCode: 0 }]).runAsync(command);
      return fakeHost([
        { type: "stderr", chunk: "sensitive-stderr-text" },
        { type: "exit", exitCode: 3 },
      ]).runAsync(command);
    },
  } as unknown as RuntimeHost;
  const files = await materializePrivateJobFiles(host, { "control-token": "synthetic" }, {
    onFailure: (event) => { observed.push(event); },
  });
  await assert.rejects(files.check(), /reason=exit_nonzero operation=check/u);
  await assert.rejects(files.cleanup(), /reason=exit_nonzero operation=cleanup/u);
  await assert.rejects(files.installPiAuth(), /reason=exit_nonzero operation=pi-auth/u);

  assert.deepEqual(observed, [
    { operation: "create", reason: "invalid_names" },
    { operation: "check", reason: "exit_nonzero" },
    { operation: "cleanup", reason: "exit_nonzero" },
    { operation: "pi-auth", reason: "exit_nonzero" },
  ]);

  // Remaining 5 fixed reasons via real protocol failure paths.
  const remainingObserved: Array<{ operation: string; reason: string }> = [];
  const onFailure = (event: { operation: string; reason: string }) => { remainingObserved.push(event); };

  // stdout_too_long
  await assert.rejects(
    materializePrivateJobFiles(
      fakeHost([{ type: "stdout", chunk: "x".repeat(129) }, { type: "exit", exitCode: 0 }]),
      { "control-token": "synthetic" },
      { onFailure },
    ),
    /reason=stdout_too_long operation=create/u,
  );
  // protocol_unexpected
  await assert.rejects(
    materializePrivateJobFiles(
      fakeHost([{ type: "stdout", chunk: "bad\n" }, { type: "exit", exitCode: 0 }]),
      { "control-token": "synthetic" },
      { onFailure },
    ),
    /reason=protocol_unexpected operation=create/u,
  );
  // transport_unreachable (no exit frame after write) + zero post-write retries
  let writeDisconnectCalls = 0;
  const writeDisconnectHost = {
    runAsync: async (command: string) => {
      if (command.includes("python3 -c ")) writeDisconnectCalls += 1;
      const proc = fakeHost([]).runAsync(command);
      return proc;
    },
  } as unknown as RuntimeHost;
  await assert.rejects(
    materializePrivateJobFiles(writeDisconnectHost, { "control-token": "synthetic" }, { onFailure }),
    /reason=transport_unreachable operation=create/u,
  );
  assert.equal(writeDisconnectCalls, 1, "write 后断连不得自动重试 create");
  // host_unavailable (waitForSandboxReady exhausted)
  const prevTimeout = process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
  process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = "100";
  try {
    await assert.rejects(
      materializePrivateJobFiles(
        { run: async () => { throw new Error("ECONNREFUSED"); } } as unknown as RuntimeHost,
        { "control-token": "synthetic" },
        { onFailure },
      ),
      /reason=host_unavailable operation=create/u,
    );
    // timeout (hung runAsync)
    await assert.rejects(
      materializePrivateJobFiles(
        { runAsync: () => new Promise<never>(() => {}) } as unknown as RuntimeHost,
        { "control-token": "synthetic" },
        { onFailure },
      ),
      /reason=timeout operation=create/u,
    );
  } finally {
    if (prevTimeout === undefined) delete process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS;
    else process.env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS = prevTimeout;
  }

  assert.deepEqual(remainingObserved, [
    { operation: "create", reason: "stdout_too_long" },
    { operation: "create", reason: "protocol_unexpected" },
    { operation: "create", reason: "transport_unreachable" },
    { operation: "create", reason: "host_unavailable" },
    { operation: "create", reason: "timeout" },
  ]);

  // Pre-write transient handshake retry that succeeds must emit 0 onFailure events.
  const recoveryObserved: Array<{ operation: string; reason: string }> = [];
  let startAttempts = 0;
  const recoveringHost = {
    runAsync: async (command: string) => {
      startAttempts += 1;
      if (startAttempts === 1) throw new Error("ECONNRESET before write");
      return fakeHost([{ type: "stdout", chunk: "ok\n" }, { type: "exit", exitCode: 0 }]).runAsync(command);
    },
  } as unknown as RuntimeHost;
  await materializePrivateJobFiles(recoveringHost, { "control-token": "synthetic" }, {
    onFailure: (event) => { recoveryObserved.push(event); },
  });
  assert.equal(startAttempts, 2);
  assert.deepEqual(recoveryObserved, []);

  // waitForSandboxReady transient probe failure recovery (with host.run) must emit 0 onFailure events.
  const probeRecoveryObserved: Array<{ operation: string; reason: string }> = [];
  let probeAttempts = 0;
  const probeRecoveringHost = {
    run: async () => {
      probeAttempts += 1;
      if (probeAttempts === 1) throw new Error("ECONNREFUSED during probe");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async (command: string) =>
      fakeHost([{ type: "stdout", chunk: "ok\n" }, { type: "exit", exitCode: 0 }]).runAsync(command),
  } as unknown as RuntimeHost;
  await materializePrivateJobFiles(probeRecoveringHost, { "control-token": "synthetic" }, {
    onFailure: (event) => { probeRecoveryObserved.push(event); },
  });
  assert.equal(probeAttempts, 2);
  assert.deepEqual(probeRecoveryObserved, []);
});
