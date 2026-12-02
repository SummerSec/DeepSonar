import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { applyPtyRecoveryRestore, materializePtyCheckpoint, type CheckpointSource, type SourceManifestFile } from "./pty-checkpoint-restore.js";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function source(overrides: {
  files?: Buffer[];
  sessionContent?: string;
  sessionCli?: string;
  manifestCli?: string;
  duplicatePath?: boolean;
  declaredBytes?: number;
} = {}): CheckpointSource & { uploads: Array<{ path: string; bytes: Buffer }> } {
  const payloads = overrides.files ?? [Buffer.from("restored notes\n")];
  const manifestFiles: SourceManifestFile[] = payloads.map((bytes, index) => ({
    path: overrides.duplicatePath ? "notes.txt" : `notes-${index}.txt`,
    bytes: overrides.declaredBytes ?? bytes.length,
    sha256: sha(bytes),
    mode: 0o600 as const,
  }));
  return {
    manifest: {
      checkpoint_id: "11111111-1111-4111-8111-111111111111",
      cli: overrides.manifestCli ?? "pi",
      adapter_version: "1.6.0",
      session_id: "22222222-2222-4222-8222-222222222222",
      files: manifestFiles,
    },
    nativeSession: {
      cli: overrides.sessionCli ?? "pi",
      version: "1.6.0",
      sessionId: "22222222-2222-4222-8222-222222222222",
      content: overrides.sessionContent ?? '{"type":"session","version":3}\n',
    },
    readFile: async (file) => payloads[manifestFiles.indexOf(file)],
    uploads: [],
  };
}

test("#1181 断点还原产出与会话身份一致的 workspace 文件", async () => {
  const input = source();
  const restored = await materializePtyCheckpoint(input);
  assert.ok(restored, "合法材料必须能还原");
  assert.equal(restored.checkpointId, "11111111-1111-4111-8111-111111111111");
  assert.equal(restored.files.length, 1);
  assert.equal(restored.files[0].bytes.toString(), "restored notes\n");
  assert.equal(restored.files[0].mode, 0o600);
  assert.equal(restored.session.cli, "pi");
  assert.equal(restored.session.sessionId, "22222222-2222-4222-8222-222222222222");
  // 清单摘要来自实际内容：同一材料两次还原得到同一摘要。
  const again = await materializePtyCheckpoint(source());
  assert.equal(restored.manifestSha256, again?.manifestSha256);
});

test("#1181 长度或摘要不符的断点一律 fail closed", async () => {
  assert.equal(await materializePtyCheckpoint(source({ declaredBytes: 99 })), null, "长度不符必须拒绝");
  const tampered = source();
  const wrongSha = {
    ...tampered,
    manifest: { ...tampered.manifest, files: [{ ...tampered.manifest.files[0], sha256: "a".repeat(64) }] },
  };
  assert.equal(await materializePtyCheckpoint(wrongSha), null, "同长度但摘要不符也必须拒绝");
});

test("#1181 会话身份与清单不一致、或会话为空，都不算还原成功", async () => {
  assert.equal(await materializePtyCheckpoint(source({ sessionCli: "claude-code" })), null, "CLI 必须与清单一致");
  assert.equal(await materializePtyCheckpoint(source({ manifestCli: "dsh" })), null, "未知 CLI 不在白名单");
  assert.equal(await materializePtyCheckpoint(source({ sessionContent: "" })), null, "空会话不能续做");
});

test("#1181 路径重复或超出上限的断点拒绝还原", async () => {
  // 重复路径必须至少两个条目才能构造（单文件的 items 不存在重复）。
  const duplicated = source({ duplicatePath: true, files: [Buffer.from("a"), Buffer.from("b")] });
  assert.equal(await materializePtyCheckpoint(duplicated), null, "重复路径必须拒绝");
  const huge = source({ declaredBytes: 17 * 1024 * 1024 });
  assert.equal(await materializePtyCheckpoint(huge), null, "声明总量超上限必须拒绝");
  const many = source({ files: Array.from({ length: 513 }, (_, index) => Buffer.from(`file-${index}`)) });
  assert.equal(await materializePtyCheckpoint(many), null, "文件数超上限必须拒绝");
  assert.equal(await materializePtyCheckpoint(null), null, "读不到材料就是 null，不是空还原");
});
test("#1181 还原结果按清单写入沙箱：建目录、上传字节、收紧 mode", async () => {
  const restored = await materializePtyCheckpoint(source({ files: [Buffer.from("a"), Buffer.from("bb")] }));
  assert.ok(restored);
  const calls: string[] = [];
  const uploads: Array<{ bytes: string; destPath: string }> = [];
  const host = {
    run: async (command: string) => { calls.push(command); },
    uploadFile: async (bytes: Buffer, destPath: string) => { uploads.push({ bytes: bytes.toString(), destPath }); },
  };
  const session = await applyPtyRecoveryRestore(restored, host);
  assert.equal(session.sessionId, "22222222-2222-4222-8222-222222222222");
  assert.deepEqual(uploads.map(upload => upload.destPath), ["/workspace/notes-0.txt", "/workspace/notes-1.txt"]);
  assert.deepEqual(uploads.map(upload => upload.bytes), ["a", "bb"]);
  // 先建父目录再上传、最后按 0o600 收紧；不接受默认权限。
  assert.deepEqual(calls, [
    "mkdir -p -- '/workspace'",
    "chmod 600 -- '/workspace/notes-0.txt'",
    "mkdir -p -- '/workspace'",
    "chmod 600 -- '/workspace/notes-1.txt'",
  ]);
});

test("#1181 还原时拒绝越权路径，不做静默跳过", async () => {
  const restored = await materializePtyCheckpoint(source());
  assert.ok(restored);
  const host = { run: async () => {}, uploadFile: async () => {} };
  const escaped = { ...restored, files: [{ path: "../etc/passwd", mode: 0o600 as const, bytes: Buffer.from("x") }] };
  await assert.rejects(applyPtyRecoveryRestore(escaped, host), /PTY_CHECKPOINT_PATH_INVALID/u);
  const absolute = { ...restored, files: [{ path: "/etc/passwd", mode: 0o600 as const, bytes: Buffer.from("x") }] };
  await assert.rejects(applyPtyRecoveryRestore(absolute, host), /PTY_CHECKPOINT_PATH_INVALID/u);
});
