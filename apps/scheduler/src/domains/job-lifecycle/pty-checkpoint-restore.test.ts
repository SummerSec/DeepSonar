import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { checkpointPathProblem, materializePtyCheckpoint, type CheckpointSource, type SourceManifestFile } from "./pty-checkpoint-restore.js";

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

test("#1181 清单路径必须规范：拒绝绝对路径、`.`、`..`、重复段与目录前缀冲突", async () => {
  for (const bad of ["/etc/passwd", "./notes.txt", "a/../b", "notes.txt/", "a//b", "a/a"]) {
    assert.equal(checkpointPathProblem(bad), "PTY_CHECKPOINT_PATH_INVALID", `${bad} 必须判为非法`);
  }
  assert.equal(checkpointPathProblem("notes-0.txt"), null);
  // 目录前缀冲突：一个文件路径是另一个的前缀目录。
  const conflict = source({ files: [Buffer.from("a"), Buffer.from("b")] });
  const patched = {
    ...conflict,
    manifest: { ...conflict.manifest, files: [
      { path: "dir", bytes: 1, sha256: sha(Buffer.from("a")), mode: 0o600 as const },
      { path: "dir/inner.txt", bytes: 1, sha256: sha(Buffer.from("b")), mode: 0o600 as const },
    ] },
  };
  assert.equal(await materializePtyCheckpoint(patched), null, "目录/文件前缀冲突必须拒绝");
});

test("#1181 清单 mode 只接受 0o600 / 0o700", async () => {
  const base = source();
  const patched = {
    ...base,
    manifest: { ...base.manifest, files: [{ path: "notes-0.txt", bytes: base.manifest.files[0].bytes, sha256: base.manifest.files[0].sha256, mode: 0o644 as unknown as 0o600 }] },
  };
  assert.equal(await materializePtyCheckpoint(patched), null, "非法 mode 必须拒绝");
});
