import { createHash } from "node:crypto";

import { readPtyCheckpointMaterial } from "./pty-checkpoint.js";

/**
 * #1181：把宿主封存的 PTY 断点还原成「新 Attempt 可以落盘的东西」。
 *
 * 与准入（`readRecoveryFacts` / `recoveryAdmission`）分开：准入只回答「能不能续」，
 * 这里回答「续的时候到底要写什么」。任何一项不成立都 fail closed（返回 null），
 * 绝不用「部分还原」冒充续做成功。
 */

const SUPPORTED_CHECKPOINT_CLIS = ["pi", "claude-code"] as const;

export type RestoredCheckpointSession = {
  cli: "pi" | "claude-code";
  version: string;
  sessionId: string;
  content: string;
};

export type RestoredCheckpointFile = {
  path: string;
  mode: 0o600 | 0o700;
  bytes: Buffer;
};

export type RestoredPtyCheckpoint = {
  checkpointId: string;
  manifestSha256: string;
  session: RestoredCheckpointSession;
  files: readonly RestoredCheckpointFile[];
};

// mode 必须与封存侧一致（0o600 / 0o700）：写成 number 会让 readFile 的参数逆变不兼容。
type SourceManifestFile = { path: string; bytes: number; sha256: string; mode: 0o600 | 0o700 };

/** 结构性只取还原需要的最小字段，避免把整个 manifest 的类型泄露给调用方。 */
export type CheckpointSource = {
  manifest: {
    checkpoint_id: string;
    cli: string;
    adapter_version: string;
    session_id: string;
    files: readonly SourceManifestFile[];
  };
  nativeSession: { cli: string; version: string; sessionId: string; content: string };
  readFile: (file: SourceManifestFile) => Promise<Buffer>;
};

const MAX_RESTORE_FILES = 512;
const MAX_RESTORE_BYTES = 16 * 1024 * 1024;

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 会话身份必须与清单一致：不同 CLI/版本/会话 id 的存档不能拼到一次续做里。 */
function supportedCli(value: unknown): value is "pi" | "claude-code" {
  return typeof value === "string" && (SUPPORTED_CHECKPOINT_CLIS as readonly string[]).includes(value);
}

function sessionMatchesManifest(
  session: { cli: string; version: string; sessionId: string; content: string },
  manifest: CheckpointSource["manifest"],
): session is RestoredCheckpointSession {
  // CLI 必须在白名单内：未知 CLI 的存档无法证明能被 adapter 续用。
  if (!supportedCli(session.cli) || !supportedCli(manifest.cli) || session.cli !== manifest.cli) return false;
  return session.version === manifest.adapter_version
    && session.sessionId === manifest.session_id
    && session.content.length > 0;
}

/**
 * 纯判定：给定一份已读出的断点材料，产出要写入沙箱的文件与会话。
 * 越界、摘要不符、身份不符、会话为空一律返回 null。
 */
export async function materializePtyCheckpoint(source: CheckpointSource | null): Promise<RestoredPtyCheckpoint | null> {
  if (!source) return null;
  const { manifest, nativeSession } = source;
  if (!Array.isArray(manifest.files) || manifest.files.length > MAX_RESTORE_FILES) return null;
  const session = nativeSession;
  if (!sessionMatchesManifest(session, manifest)) return null;
  const declared = manifest.files.reduce((total, file) => total + file.bytes, 0);
  if (!Number.isSafeInteger(declared) || declared > MAX_RESTORE_BYTES) return null;

  const files: RestoredCheckpointFile[] = [];
  const seen = new Set<string>();
  for (const file of manifest.files) {
    if (seen.has(file.path)) return null;
    seen.add(file.path);
    const bytes = await source.readFile(file).catch(() => null);
    // 长度和摘要都要核：只核长度会让「同长度不同内容」通过。
    if (!bytes || bytes.length !== file.bytes || digest(bytes) !== file.sha256) return null;
    files.push({ path: file.path, mode: file.mode, bytes });
  }

  return {
    checkpointId: manifest.checkpoint_id,
    manifestSha256: digest(Buffer.from(JSON.stringify(manifest), "utf8")),
    session,
    files,
  };
}

/** IO 薄封装：读回断点材料后交给纯判定；读不到就是 null（不是「空还原」）。 */
export async function restorePtyCheckpoint(
  db: Parameters<typeof readPtyCheckpointMaterial>[0],
  input: Parameters<typeof readPtyCheckpointMaterial>[1],
): Promise<RestoredPtyCheckpoint | null> {
  const material = await readPtyCheckpointMaterial(db, input).catch(() => null);
  if (!material) return null;
  // Material 的 manifest 字段多于还原所需；结构子类型直接可赋值，无需断言。
  return materializePtyCheckpoint(material);
}