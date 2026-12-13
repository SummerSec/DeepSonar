import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { materializePtyCheckpoint, type CheckpointSource, type SourceManifestFile } from "./pty-checkpoint-restore.js";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;

function source(overrides: {
  files?: Buffer[];
  paths?: string[];
  sessionContent?: string;
  declaredBytes?: number;
} = {}): CheckpointSource {
  const payloads = overrides.files ?? [Buffer.from("restored notes\n")];
  const manifestFiles: SourceManifestFile[] = payloads.map((bytes, index) => ({
    path: overrides.paths?.[index] ?? `notes-${index}.txt`,
    bytes: overrides.declaredBytes ?? bytes.length,
    sha256: sha(bytes),
    mode: 0o600,
  }));
  const content = overrides.sessionContent ?? '{"type":"session","version":3}\n';
  const digest = "a".repeat(64);
  return {
    manifest: {
      schema: "deepsonar.pty-checkpoint/v1", checkpoint_id: id(1), job_id: id(2), attempt_id: id(3),
      project_id: id(4), canvas_id: id(5), sandbox_id: "sandbox-test", session_id: id(6),
      cli: "pi", adapter_version: "1.6.0", snapshot_sha256: digest, payload_sha256: digest,
      canvas_target_sha256: digest, consent_sha256: digest, other_effects_sha256: digest,
      usage_sha256: digest, events_sha256: digest, observation_audit_id: "1",
      deadline: "2026-12-02T12:00:00.000Z",
      session: { bytes: Buffer.byteLength(content), sha256: sha(Buffer.from(content)) },
      files: manifestFiles,
    },
    nativeSession: { cli: "pi", version: "1.6.0", sessionId: id(6), content },
    readFile: async file => payloads[manifestFiles.findIndex(entry => entry.path === file.path)],
  };
}

test("#1181 断点还原绑定完整清单与会话字节，独立持有文件", async () => {
  const bytes = Buffer.from("restored notes\n");
  const input = source({ files: [bytes], paths: ["a/a/notes.txt"] });
  const restored = await materializePtyCheckpoint(input);
  assert.ok(restored);
  assert.equal(restored.checkpointId, input.manifest.checkpoint_id);
  assert.equal(restored.manifestSha256, controlInputDigest(input.manifest));
  assert.equal(restored.files[0].path, "a/a/notes.txt");
  assert.equal(restored.files[0].mode, 0o600);
  assert.deepEqual(restored.session, input.nativeSession);
  bytes.fill(0);
  assert.equal(restored.files[0].bytes.toString(), "restored notes\n");
});

test("#1181 文件长度、摘要、会话身份或会话字节不符 fail closed", async () => {
  assert.equal(await materializePtyCheckpoint(source({ declaredBytes: 99 })), null);
  const input = source();
  input.manifest.files[0].sha256 = "b".repeat(64);
  assert.equal(await materializePtyCheckpoint(input), null);
  for (const nativeSession of [
    { ...source().nativeSession, cli: "dsh" as unknown as "pi" },
    { ...source().nativeSession, version: "wrong" },
    { ...source().nativeSession, sessionId: id(7) },
    { ...source().nativeSession, content: "" },
    { ...source().nativeSession, content: source().nativeSession.content.replace("3", "4") },
  ]) {
    assert.equal(await materializePtyCheckpoint({ ...source(), nativeSession }), null);
  }
  assert.equal(await materializePtyCheckpoint(source({ sessionContent: "" })), null);
});

test("#1181 使用封存端同一清单 schema 和文件上限", async () => {
  const missing = source();
  const { consent_sha256: _consent, ...partial } = missing.manifest;
  assert.equal(await materializePtyCheckpoint({ ...missing, manifest: partial as CheckpointSource["manifest"] }), null);
  const invalid = source();
  const wrongMode = { ...invalid.manifest.files[0], mode: 0o644 };
  assert.equal(await materializePtyCheckpoint({ ...invalid, manifest: { ...invalid.manifest, files: [wrongMode as SourceManifestFile] } }), null);
  assert.equal(await materializePtyCheckpoint(source({ declaredBytes: 8 * 1024 * 1024 + 1 })), null);
  assert.equal(await materializePtyCheckpoint(source({ files: Array.from({ length: 257 }, () => Buffer.alloc(0)) })), null);
  // The old helper incorrectly rejected a legitimate producer material >16 MiB.
  const large = Buffer.alloc(6 * 1024 * 1024, 1);
  assert.ok(await materializePtyCheckpoint(source({ files: [large, large, large] })));
  assert.equal(await materializePtyCheckpoint(null), null);
});

test("#1181 拒绝生产端禁止的路径、重复文件及不相邻的目录冲突", async () => {
  for (const path of ["/etc/passwd", "./notes", "a/../b", "notes/", "a//b", ".git/config",
    ".deepsonar-control", ".env", "a/secrets.json", "a\\b", "a\u0000b", "a:b"]) {
    assert.equal(await materializePtyCheckpoint(source({ paths: [path] })), null, path);
  }
  const files = [Buffer.from("a"), Buffer.from("b"), Buffer.from("c")];
  assert.equal(await materializePtyCheckpoint(source({ files, paths: ["dir", "dir-other", "dir/inner.txt"] })), null);
  assert.equal(await materializePtyCheckpoint(source({ files, paths: ["dir", "dir", "other"] })), null);
  assert.ok(await materializePtyCheckpoint(source({ files, paths: ["dir.txt", "dir-other", "dir/inner.txt"] })));
});

test("#1181 读取异常不产出部分还原", async () => {
  const input = source({ files: [Buffer.from("a"), Buffer.from("b")] });
  const read = input.readFile;
  input.readFile = async file => {
    if (file.path === "notes-1.txt") throw new Error("unavailable");
    return read(file);
  };
  assert.equal(await materializePtyCheckpoint(input), null);
});
