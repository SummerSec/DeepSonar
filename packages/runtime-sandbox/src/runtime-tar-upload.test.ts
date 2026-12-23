import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { RuntimeHost, RuntimeProcess, RuntimeProcessChunk } from "./runtime-host.js";
import {
  DEFAULT_TAR_FILE_MODE,
  TAR_BLOCK_SIZE,
  TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE,
  TAR_PRECHECK_SYMLINK_EXIT_CODE,
  TarArchiveValidationError,
  buildWorkspaceTarArchive,
  buildWorkspaceTarBase64ExtractCommand,
  buildWorkspaceTarExtractCommand,
  buildWorkspaceTarPrecheckCommand,
  inspectWorkspaceTarArchive,
  normalizeWorkspaceTarRelativePath,
  sanitizeTarFileMode,
  splitUstarPath,
  uploadWorkspaceFilesViaTar,
} from "./runtime-tar-upload.js";

async function extractTarWithSystemTar(archive: Buffer, targetDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["-xf", "-", "-C", targetDir], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`system tar failed (code=${code}): ${stderr}`));
    });
    child.stdin.end(archive);
  });
}

test("buildWorkspaceTarArchive 生成标准 POSIX USTAR 归档并经真实系统 tar 无损解包", async () => {
  const longDir = `${"dir-segment/".repeat(9)}sub`; // > 100 bytes，触发 USTAR prefix 字段拆分
  const longPath = `/workspace/${longDir}/script-with-中文.sh`;
  const binaryContent = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0xde, 0xad, 0xbe, 0xef]);
  const exactBlockContent = Buffer.alloc(TAR_BLOCK_SIZE, 0x41);
  const emptyContent = Buffer.alloc(0);

  const built = buildWorkspaceTarArchive([
    { destPath: "/workspace/AGENTS.md", content: "# 工作区指引\n" },
    { destPath: "/workspace/.pi/bin/run.sh", content: "#!/bin/sh\necho ok\n", mode: 0o755 },
    { destPath: "/workspace/.deepsonar/secret.txt", content: "private-cfg", mode: 0o600 },
    { destPath: "/workspace/bin/raw.bin", content: binaryContent },
    { destPath: "/workspace/exact-512.dat", content: exactBlockContent },
    { destPath: "/workspace/empty.txt", content: emptyContent },
    { destPath: longPath, content: "echo long-path\n", mode: 0o755 },
  ]);

  assert.equal(built.fileCount, 7);
  assert.equal(built.archive.length % TAR_BLOCK_SIZE, 0);

  // 1. 纯 TS 归档审计器无损还原全部条目。
  const inspected = inspectWorkspaceTarArchive(built.archive);
  assert.equal(inspected.length, 7);
  assert.equal(inspected[0]!.relativePath, "AGENTS.md");
  assert.equal(inspected[0]!.mode, DEFAULT_TAR_FILE_MODE);
  assert.equal(inspected[1]!.mode, 0o755);
  assert.equal(inspected[2]!.mode, 0o600);
  assert.deepEqual(inspected[3]!.content, binaryContent);
  assert.deepEqual(inspected[4]!.content, exactBlockContent);
  assert.equal(inspected[5]!.size, 0);
  assert.equal(inspected[6]!.relativePath, `${longDir}/script-with-中文.sh`);

  // 2. 用宿主机真实系统 `tar -xf - -C <tmpDir>` 端到端解包验证兼容性与二进制内容。
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-tar-extract-"));
  try {
    await extractTarWithSystemTar(built.archive, tmpDir);
    assert.equal(await readFile(path.join(tmpDir, "AGENTS.md"), "utf8"), "# 工作区指引\n");
    assert.deepEqual(await readFile(path.join(tmpDir, "bin/raw.bin")), binaryContent);
    assert.deepEqual(await readFile(path.join(tmpDir, "exact-512.dat")), exactBlockContent);
    assert.equal((await readFile(path.join(tmpDir, "empty.txt"))).length, 0);
    assert.equal(await readFile(path.join(tmpDir, longDir, "script-with-中文.sh"), "utf8"), "echo long-path\n");
    const runStat = await stat(path.join(tmpDir, ".pi/bin/run.sh"));
    assert.equal((runStat.mode & 0o100) !== 0, true, "0o755 可执行脚本应保留属主执行位");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("路径穿越、符号链接、危险权限掩码、重复路径与前缀冲突全部 fail-closed 拒绝", () => {
  // 1. 路径穿越、绝对非 workspace 路径、反斜杠、控制字符、尾斜杠。
  for (const badPath of [
    "",
    "relative.txt",
    "/etc/passwd",
    "/workspace",
    "/workspace/",
    "/workspace/../etc/passwd",
    "/workspace/a/../b.txt",
    "/workspace/a/./b.txt",
    "/workspace/a//b.txt",
    "/workspace/a\\b.txt",
    "/workspace/a\0b.txt",
    "/workspace/a\nb.txt",
    "/workspace/dir/",
  ]) {
    assert.throws(
      () => normalizeWorkspaceTarRelativePath(badPath),
      (err: unknown) => err instanceof TarArchiveValidationError && err.code === "INVALID_PATH",
      `path should be rejected: ${JSON.stringify(badPath)}`,
    );
  }

  // 2. 符号链接/硬链接拒绝（打包入口 + 归档审计器双重拒绝）。
  assert.throws(
    () => buildWorkspaceTarArchive([{ destPath: "/workspace/a", content: "x", entryType: "symlink" as never }]),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "UNSUPPORTED_ENTRY_TYPE",
  );
  assert.throws(
    () => buildWorkspaceTarArchive([{ destPath: "/workspace/a", content: "x", linkTarget: "/etc/passwd" as never }]),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "UNSUPPORTED_ENTRY_TYPE",
  );

  // 手工篡改归档头部 typeflag 为 '2'（符号链接）并重算校验和，inspectWorkspaceTarArchive 必须拒绝！
  const valid = buildWorkspaceTarArchive([{ destPath: "/workspace/safe.txt", content: "ok" }]);
  const tampered = Buffer.from(valid.archive);
  tampered[156] = "2".charCodeAt(0);
  tampered.write("/etc/passwd", 157, "ascii");
  tampered.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) sum += tampered[i]!;
  tampered.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  tampered[154] = 0;
  tampered[155] = 0x20;
  assert.throws(
    () => inspectWorkspaceTarArchive(tampered),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "UNSUPPORTED_ENTRY_TYPE",
  );

  // 3. 危险权限掩码（setuid/setgid/sticky、组可写、他可写、属主不可读）。
  for (const badMode of [0o4755, 0o2755, 0o1777, 0o666, 0o664, 0o777, 0o000, 0o200, -1, 0o10000]) {
    assert.throws(
      () => sanitizeTarFileMode(badMode),
      (err: unknown) => err instanceof TarArchiveValidationError && err.code === "UNSAFE_MODE",
      `mode should be rejected: 0o${badMode.toString(8)}`,
    );
  }
  assert.equal(sanitizeTarFileMode(undefined), 0o644);
  assert.equal(sanitizeTarFileMode(0o600), 0o600);
  assert.equal(sanitizeTarFileMode(0o755), 0o755);

  // 4. 重复路径、文件与目录前缀冲突、超长路径、大小/数量上限。
  assert.throws(
    () => buildWorkspaceTarArchive([
      { destPath: "/workspace/a.txt", content: "1" },
      { destPath: "/workspace/a.txt", content: "2" },
    ]),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "DUPLICATE_PATH",
  );
  assert.throws(
    () => buildWorkspaceTarArchive([
      { destPath: "/workspace/a", content: "file" },
      { destPath: "/workspace/a/child.txt", content: "nested" },
    ]),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "PATH_PREFIX_CONFLICT",
  );
  assert.throws(
    () => splitUstarPath(`${"x".repeat(120)}/file.txt`.replace("/", "")),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "PATH_TOO_LONG",
  );
  assert.throws(
    () => buildWorkspaceTarArchive(
      [{ destPath: "/workspace/big.bin", content: Buffer.alloc(1024) }],
      { maxFileBytes: 512 },
    ),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "SIZE_LIMIT_EXCEEDED",
  );
  assert.throws(
    () => buildWorkspaceTarArchive(
      [
        { destPath: "/workspace/1.bin", content: Buffer.alloc(300) },
        { destPath: "/workspace/2.bin", content: Buffer.alloc(300) },
      ],
      { maxTotalBytes: 500 },
    ),
    (err: unknown) => err instanceof TarArchiveValidationError && err.code === "SIZE_LIMIT_EXCEEDED",
  );
});

test("uploadWorkspaceFilesViaTar 支持原生二进制 stdin、base64 runAsync 单次流写盘、空批次零往返与受控回退", async () => {
  const uploadedSingle: Array<{ destPath: string; content: string | Buffer }> = [];
  const runAsyncCommands: string[] = [];
  let writtenBase64 = "";
  let nextExitCode = 0;

  const fakeHost: Pick<RuntimeHost, "runAsync" | "uploadFile"> = {
    async uploadFile(content, destPath) {
      uploadedSingle.push({ destPath, content });
    },
    async runAsync(command) {
      runAsyncCommands.push(command);
      let closed = false;
      const chunks: RuntimeProcessChunk[] = [];
      const proc: RuntimeProcess = {
        get stdinClosed() { return closed; },
        async write(data) { writtenBase64 += data; },
        async closeStdin() {
          closed = true;
          if (nextExitCode !== 0) {
            chunks.push({ type: "stderr", chunk: "tar: command not found\n" });
          }
          chunks.push({ type: "exit", exitCode: nextExitCode });
        },
        async kill() { closed = true; },
        async *[Symbol.asyncIterator]() {
          while (!closed) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          for (const chunk of chunks) yield chunk;
        },
      };
      return proc;
    },
  };

  // 1. 空批次：0 往返。
  const noopRes = await uploadWorkspaceFilesViaTar(fakeHost, []);
  assert.deepEqual(noopRes, { uploaded: 0, method: "noop", archiveBytes: 0, payloadBytes: 0 });
  assert.equal(runAsyncCommands.length, 0);

  // 2. 原生二进制 stdin 直通模式：仅 1 次命令调用，接收完整 USTAR Buffer。
  let receivedBinary: Buffer | null = null;
  let receivedCommand = "";
  const binRes = await uploadWorkspaceFilesViaTar(
    fakeHost,
    [
      { destPath: "/workspace/a.txt", content: "hello" },
      { destPath: "/workspace/sub/b.bin", content: Buffer.from([1, 2, 3, 255]) },
    ],
    {
      execBinaryStdin: async (command, stdin) => {
        receivedCommand = command;
        receivedBinary = stdin;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(binRes.method, "tar_stdin_binary");
  assert.equal(binRes.uploaded, 2);
  assert.equal(receivedCommand, buildWorkspaceTarExtractCommand(["a.txt", "sub/b.bin"]));
  assert.ok(receivedBinary);
  const parsedBinary = inspectWorkspaceTarArchive(receivedBinary);
  assert.deepEqual(parsedBinary.map((e) => e.relativePath), ["a.txt", "sub/b.bin"]);

  // 3. 通用 RuntimeHost base64 分块单次 runAsync 写盘模式（校验 >64KiB 分块无损还原）。
  writtenBase64 = "";
  const largePayload = Buffer.alloc(100_000, 0x5a);
  const base64Res = await uploadWorkspaceFilesViaTar(fakeHost, [
    { destPath: "/workspace/large.bin", content: largePayload },
    { destPath: "/workspace/meta.json", content: '{"ok":true}\n' },
  ]);
  assert.equal(base64Res.method, "tar_stdin_base64");
  assert.equal(base64Res.uploaded, 2);
  assert.equal(runAsyncCommands.length, 1);
  assert.equal(runAsyncCommands[0], buildWorkspaceTarBase64ExtractCommand(["large.bin", "meta.json"]));
  const decodedArchive = Buffer.from(writtenBase64, "base64");
  const parsedBase64 = inspectWorkspaceTarArchive(decodedArchive);
  assert.equal(parsedBase64.length, 2);
  assert.deepEqual(parsedBase64[0]!.content, largePayload);

  // 4. 命令失败默认 fail-closed 抛错；显式开启 fallbackToIndividualUploads 且全部默认权限时才回退逐文件上传。
  nextExitCode = 127;
  await assert.rejects(
    uploadWorkspaceFilesViaTar(fakeHost, [{ destPath: "/workspace/fail.txt", content: "x" }]),
    /tar 批量上传解压失败（exitCode=127）/,
  );
  assert.equal(uploadedSingle.length, 0);

  const fallbackRes = await uploadWorkspaceFilesViaTar(
    fakeHost,
    [{ destPath: "/workspace/fb.txt", content: "fallback-ok" }],
    { fallbackToIndividualUploads: true },
  );
  assert.equal(fallbackRes.method, "fallback_individual");
  assert.equal(fallbackRes.uploaded, 1);
  assert.deepEqual(uploadedSingle, [{ destPath: "/workspace/fb.txt", content: "fallback-ok" }]);
});

test("对抗回归：POSIX /bin/sh 反既有目录/文件软链、双退出码防 base64 吞错、远端早退写错捕获与自定义权限禁止静默降级回退", async () => {
  // 1. 真实在 /bin/sh 下运行反软链前置校验与 POSIX fd3/fd4 base64|tar 管道：
  //    ① 目标祖先目录是指向 workspace 外的符号链接 → 必须 exit 65 阻断且外部目录零写入；
  //    ② 目标路径是指向外部文件的符号链接 → 必须 exit 65 阻断；
  //    ③ 非法 base64 输入（上游失败）→ 在无 pipefail 的 /bin/sh 下仍返回非零退出码！
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-tar-sec-"));
  try {
    const fakeWorkspace = path.join(tmpRoot, "workspace");
    const outsideDir = path.join(tmpRoot, "outside");
    await mkdir(fakeWorkspace, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, path.join(fakeWorkspace, "escape-dir"));
    await writeFile(path.join(outsideDir, "victim.txt"), "original");
    await symlink(path.join(outsideDir, "victim.txt"), path.join(fakeWorkspace, "escape-file.txt"));

    const runSh = async (script: string, stdin: Buffer): Promise<{ exitCode: number; stderr: string }> => {
      return await new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", script], { stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ exitCode: code ?? -1, stderr }));
        child.stdin.on("error", () => {});
        child.stdin.end(stdin);
      });
    };

    const escapeArchive = buildWorkspaceTarArchive([
      { destPath: "/workspace/escape-dir/pwned.txt", content: "escaped!" },
    ]);
    const dirEscapeCmd = buildWorkspaceTarBase64ExtractCommand(escapeArchive.relativePaths)
      .replaceAll("'/workspace", `'${fakeWorkspace}`);
    const dirEscapeRes = await runSh(dirEscapeCmd, Buffer.from(escapeArchive.archive.toString("base64"), "ascii"));
    assert.equal(dirEscapeRes.exitCode, 65, "既有目录符号链接必须在前置校验中被 exit 65 阻断");
    assert.equal(existsSync(path.join(outsideDir, "pwned.txt")), false, "外部目录严禁落盘任何文件");

    const fileEscapeArchive = buildWorkspaceTarArchive([
      { destPath: "/workspace/escape-file.txt", content: "overwritten!" },
    ]);
    const fileEscapeCmd = buildWorkspaceTarExtractCommand(fileEscapeArchive.relativePaths)
      .replaceAll("'/workspace", `'${fakeWorkspace}`);
    const fileEscapeRes = await runSh(fileEscapeCmd, fileEscapeArchive.archive);
    assert.equal(fileEscapeRes.exitCode, 65, "既有文件符号链接必须在前置校验中被 exit 65 阻断");
    assert.equal(await readFile(path.join(outsideDir, "victim.txt"), "utf8"), "original");

    // 纯 POSIX sh 下验证非法 base64 触发非零退出码（不被右侧 tar 吞掉）。
    const normalCmd = buildWorkspaceTarBase64ExtractCommand(["ok.txt"])
      .replaceAll("'/workspace", `'${fakeWorkspace}`);
    const badB64Res = await runSh(normalCmd, Buffer.from("!!!not-valid-base64!!!", "ascii"));
    assert.notEqual(badB64Res.exitCode, 0, "上游 base64 -d 失败绝不能被 POSIX 管道右侧掩盖");

    // 正常归档通过同一纯 POSIX base64|tar 命令成功解包。
    const goodArchive = buildWorkspaceTarArchive([{ destPath: "/workspace/sub/ok.txt", content: "clean-ok" }]);
    const goodCmd = buildWorkspaceTarBase64ExtractCommand(goodArchive.relativePaths)
      .replaceAll("'/workspace", `'${fakeWorkspace}`);
    const goodRes = await runSh(goodCmd, Buffer.from(goodArchive.archive.toString("base64"), "ascii"));
    assert.equal(goodRes.exitCode, 0, `正常 POSIX base64|tar 解包失败: ${goodRes.stderr}`);
    assert.equal(await readFile(path.join(fakeWorkspace, "sub", "ok.txt"), "utf8"), "clean-ok");
    assert.match(buildWorkspaceTarPrecheckCommand(["a/b/c.txt"]), /'\/workspace\/a'.*'\/workspace\/a\/b'.*'\/workspace\/a\/b\/c\.txt'/);

    // P0 回归 1：/workspace 根本身为指向外部目录的符号链接且 relativePaths 非空时，
    // 不得因 POSIX `;` 与 `&&` 优先级被绕过，必须直接以 exit 65 阻断且外部目录零写入！
    const outsideRootTarget = path.join(tmpRoot, "outside-root");
    await mkdir(outsideRootTarget, { recursive: true });
    const symlinkWorkspace = path.join(tmpRoot, "ws-symlink");
    await symlink(outsideRootTarget, symlinkWorkspace);
    const rootEscapeArchive = buildWorkspaceTarArchive([
      { destPath: "/workspace/sub/pwn.txt", content: "root-symlink-escape!" },
    ]);
    const rootEscapeCmd = buildWorkspaceTarBase64ExtractCommand(rootEscapeArchive.relativePaths)
      .replaceAll("'/workspace", `'${symlinkWorkspace}`);
    const rootEscapeRes = await runSh(rootEscapeCmd, Buffer.from(rootEscapeArchive.archive.toString("base64"), "ascii"));
    assert.equal(rootEscapeRes.exitCode, TAR_PRECHECK_SYMLINK_EXIT_CODE, "/workspace 根为符号链接时必须返回 exit 65 阻断");
    assert.equal(existsSync(path.join(outsideRootTarget, "sub", "pwn.txt")), false, "外部目录严禁落盘任何文件");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }

  // P0 回归 2：安全前置校验拦截（exit 65 符号链接 / exit 66 路径冲突）即使开启 fallbackToIndividualUploads=true
  // 且全部为默认 0o644 权限，也一律 fail-closed 抛错且 uploadFile 调用次数必须为 0！
  for (const [securityExitCode, expectedErrCode] of [
    [TAR_PRECHECK_SYMLINK_EXIT_CODE, "INVALID_PATH"],
    [TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE, "PATH_PREFIX_CONFLICT"],
  ] as const) {
    let singleUploadCalls = 0;
    const secHost: Pick<RuntimeHost, "runAsync" | "uploadFile"> = {
      async uploadFile() { singleUploadCalls += 1; },
      async runAsync() {
        return {
          get stdinClosed() { return true; },
          async write() {},
          async closeStdin() {},
          async kill() {},
          async *[Symbol.asyncIterator]() {
            yield { type: "exit", exitCode: securityExitCode };
          },
        };
      },
    };
    await assert.rejects(
      uploadWorkspaceFilesViaTar(
        secHost,
        [{ destPath: "/workspace/default-mode.txt", content: "should-not-fallback" }],
        { fallbackToIndividualUploads: true },
      ),
      (err: unknown) => err instanceof TarArchiveValidationError && err.code === expectedErrCode,
    );
    assert.equal(singleUploadCalls, 0, `安全拦截 exit=${securityExitCode} 绝不可触发 uploadFile 回退`);
  }

  // 2. 远端早退（>64KiB 归档在第 2 次 proc.write 抛出 EPIPE，远端真实退出码为 127）：
  //    ① 默认权限允许受控回退；② 含 0o600 / 0o755 自定义权限时必须 fail-closed 拒绝回退，绝不降级权限！
  const fallbackUploaded: string[] = [];
  const makeEarlyExitHost = (): Pick<RuntimeHost, "runAsync" | "uploadFile"> => ({
    async uploadFile(_content, destPath) {
      fallbackUploaded.push(destPath);
    },
    async runAsync() {
      let writeCalls = 0;
      let closed = false;
      const proc: RuntimeProcess = {
        get stdinClosed() { return closed; },
        async write() {
          writeCalls += 1;
          if (writeCalls >= 2) {
            closed = true;
            throw new Error("write EPIPE: remote tar missing");
          }
        },
        async closeStdin() { closed = true; },
        async kill() { closed = true; },
        async *[Symbol.asyncIterator]() {
          yield { type: "stderr", chunk: "sh: tar: not found\n" };
          yield { type: "exit", exitCode: 127 };
        },
      };
      return proc;
    },
  });

  const bigDefaultEntry = { destPath: "/workspace/big-default.bin", content: Buffer.alloc(90_000, 0x31) };
  const recovered = await uploadWorkspaceFilesViaTar(
    makeEarlyExitHost(),
    [bigDefaultEntry],
    { fallbackToIndividualUploads: true },
  );
  assert.equal(recovered.method, "fallback_individual");
  assert.deepEqual(fallbackUploaded, ["/workspace/big-default.bin"]);

  fallbackUploaded.length = 0;
  for (const mode of [0o600, 0o755]) {
    await assert.rejects(
      uploadWorkspaceFilesViaTar(
        makeEarlyExitHost(),
        [{ destPath: "/workspace/priv.dat", content: Buffer.alloc(90_000, 0x32), mode }],
        { fallbackToIndividualUploads: true },
      ),
      /拒绝回退到不保留 POSIX 权限的 uploadFile/,
    );
  }
  assert.equal(fallbackUploaded.length, 0, "包含自定义权限的文件绝不可静默降级回退到 uploadFile");
});
