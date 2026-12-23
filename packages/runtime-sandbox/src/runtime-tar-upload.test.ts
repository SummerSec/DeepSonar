import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { RuntimeHost, RuntimeProcess, RuntimeProcessChunk } from "./runtime-host.js";
import {
  DEFAULT_TAR_FILE_MODE,
  TAR_BLOCK_SIZE,
  TarArchiveValidationError,
  WORKSPACE_TAR_BASE64_EXTRACT_COMMAND,
  WORKSPACE_TAR_EXTRACT_COMMAND,
  buildWorkspaceTarArchive,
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
  assert.equal(receivedCommand, WORKSPACE_TAR_EXTRACT_COMMAND);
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
  assert.equal(runAsyncCommands[0], WORKSPACE_TAR_BASE64_EXTRACT_COMMAND);
  const decodedArchive = Buffer.from(writtenBase64, "base64");
  const parsedBase64 = inspectWorkspaceTarArchive(decodedArchive);
  assert.equal(parsedBase64.length, 2);
  assert.deepEqual(parsedBase64[0]!.content, largePayload);

  // 4. 命令失败默认 fail-closed 抛错；显式开启 fallbackToIndividualUploads 才回退逐文件上传。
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
