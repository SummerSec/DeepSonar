import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { createHash } from "node:crypto";

import { readPtyCheckpointMaterial, readPtyCheckpointSealed } from "./pty-checkpoint.js";
import { readPtySuccessorAuthorization } from "./pty-recovery-successor.js";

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
export type SourceManifestFile = { path: string; bytes: number; sha256: string; mode: 0o600 | 0o700 };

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
    // 与 #1371 写入 receipt 的摘要同源：canonical JSON，而不是 JSON.stringify。
    manifestSha256: controlInputDigest(manifest),
    session,
    files,
  };
}

/** IO 薄封装：读回断点材料后交给纯判定；读不到就是 null（不是「空还原」）。 */
export async function restorePtyCheckpoint(
  db: Parameters<typeof readPtyCheckpointMaterial>[0],
  input: Parameters<typeof readPtyCheckpointMaterial>[1],
): Promise<RestoredPtyCheckpoint | null> {
  // 用不重跑旧终态谓词的读取：新 Attempt 领取后 captureBoundary(true) 必然为假。
  const material = await readPtyCheckpointSealed(db, input).catch(() => null);
  if (!material) return null;
  // Material 的 manifest 字段多于还原所需；结构子类型直接可赋值，无需断言。
  return materializePtyCheckpoint(material);
}
/**
 * #1181：判定「本次 Attempt 是不是某次受治理续做」，并据此还原断点。
 *
 * 唯一的持久标记是 `#1371` 写入的 `job.recovery_resumed` 审计（`after_json` 里带
 * 前驱 `attempt_id` 与 `target_attempt_no`）。没有把 recoveryAttemptId 另存一列：
 * 审计本身就是不可变凭据，再造一个可写列会让二者可能不一致。
 */
export async function resolvePtyRecoveryRestore(
  db: Parameters<typeof readPtyCheckpointMaterial>[0],
  input: { jobId: string; attemptNo: number },
): Promise<RestoredPtyCheckpoint | null> {
  const rows = await db<Array<{ predecessor: string | null; checkpoint_id: string | null }>>`
    SELECT after_json->>'attempt_id' AS predecessor, after_json->>'checkpoint_id' AS checkpoint_id
    FROM audit_logs
    WHERE action = 'job.recovery_resumed' AND result = 'ok'
      AND actor_type = 'system' AND actor_id = 'scheduler'
      AND resource_type = 'job' AND resource_id = ${input.jobId}
      AND after_json->>'schema' = 'deepsonar.pty-recovery/v1'
      AND project_id = (SELECT project_id FROM jobs WHERE id = ${input.jobId})
      AND after_json->>'target_attempt_no' ~ '^[0-9]{1,9}$'
      AND (after_json->>'target_attempt_no')::int = ${input.attemptNo}
    ORDER BY id DESC
    LIMIT 2
  `;
  if (rows.length > 1) throw new Error("PTY_RECOVERY_RECEIPT_AMBIGUOUS");
  const predecessor = rows[0]?.predecessor;
  if (!predecessor) return null;
  const [attempt] = await db<Array<{ sandbox_id: string | null; session_id: string | null }>>`
    SELECT sandbox_id, session_id FROM job_attempts
    WHERE id = ${predecessor} AND job_id = ${input.jobId}
  `;
  if (!attempt?.sandbox_id || !attempt.session_id) return null;
  return restorePtyCheckpoint(db, {
    jobId: input.jobId,
    attemptId: predecessor,
    sandboxId: attempt.sandbox_id,
    sessionId: attempt.session_id,
  });
}

/** 沙箱兜底命令：还原要 cos 目录/shell 引号安全，统一走 posix.quote。 */
function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// 执行器在 provision 阶段写入的固定文件：断点不得覆盖它们。
const RESERVED_WORKSPACE_PATHS: ReadonlySet<string> = new Set([
  "/workspace/AGENTS.md",
  "/workspace/.deeponar/runtime-manifest.json",
]);

function workspacePath(relativePath: string): string {
  // 封存路径必须是 /workspace 内的相对路径：绝对路径或含 .. 一律拒绝，
  // 不做「剥掉前导斜杠」的静默纠正（那会把 /etc/passwd 变成 /workspace/etc/passwd）。
  if (!relativePath || relativePath.startsWith("/")) throw new Error("PTY_CHECKPOINT_PATH_INVALID");
  const segments = relativePath.split("/");
  if (segments.includes("..") || segments.includes("")) throw new Error("PTY_CHECKPOINT_PATH_INVALID");
  return `/workspace/${relativePath}`;
}

/**
 * #1181 执行侧接线：把还原结果真正写进新沙箱。
 *
 * - 先建目录再上传，最后按清单 mode 收紧权限（0o600 / 0o700）；
 * - 任一文件写失败即抛出：调用方必须 fail closed（不带着半套现场启动 CLI）；
 * - 返回可交给 `spec.humanSession` 的会话（与封存身份一致，已由纯判定核过）。
 */
export async function applyPtyRecoveryRestore(
  restored: RestoredPtyCheckpoint,
  host: { run: (command: string) => Promise<unknown>; uploadFile: (bytes: Buffer, destPath: string) => Promise<void> },
): Promise<RestoredCheckpointSession> {
  for (const file of restored.files) {
    const target = workspacePath(file.path);
    // 执行器自己的控制文件不许被断点覆盖：那是本次运行的授权与指令来源。
    if (RESERVED_WORKSPACE_PATHS.has(target) || target.startsWith("/workspace/.deeponar/")
      || target.startsWith("/workspace/.deeponar-home/")) {
      throw new Error("PTY_CHECKPOINT_PATH_RESERVED");
    }
    const parent = target.slice(0, target.lastIndexOf("/"));
    if (!parent) throw new Error("PTY_CHECKPOINT_PATH_INVALID");
    await host.run(`mkdir -p -- ${quote(parent)}`);
    // 落盘前探测：目标或其父目录是符号链接、或目标存在但不是普通文件，都不写。
    const probe = String(await host.run(
      `if [ -L ${quote(parent)} ] || [ -L ${quote(target)} ]; then echo link; `
      + `elif [ -e ${quote(target)} ] && [ ! -f ${quote(target)} ]; then echo notfile; fi`,
    )).trim();
    if (probe === "link") throw new Error("PTY_CHECKPOINT_PATH_SYMLINK");
    if (probe === "notfile") throw new Error("PTY_CHECKPOINT_PATH_NOT_FILE");
    await host.uploadFile(file.bytes, target);
    await host.run(`chmod ${file.mode.toString(8)} -- ${quote(target)}`);
    // 写后回读：上传成功不等于字节正确（部分 host 会静默截断）。
    const readBack = String(await host.run(`sha256sum -- ${quote(target)}`)).trim().split(/\s+/u)[0];
    if (readBack !== digest(file.bytes)) throw new Error("PTY_CHECKPOINT_WRITE_MISMATCH");
  }
  return restored.session;
}

/**
 * 续做现场不可用：必须让 Job 失败并留下稳定 code，
 * 而不是退化成「从头再跑一遍」（#1181 要禁止的重复执行）。
 */
export class PtyCheckpointRestoreError extends Error {
  readonly code = "PTY_RECOVERY_CHECKPOINT_UNUSABLE";

  constructor(reason: string) {
    super(`PTY_RECOVERY_CHECKPOINT_UNUSABLE: ${reason}`);
    this.name = "PtyCheckpointRestoreError";
  }
}

/** 本次 Attempt 是否挂在一份 `job.recovery_resumed` 审计上（决定要不要还原）。 */
export async function hasPtyRecoveryReceipt(
  db: Parameters<typeof readPtyCheckpointMaterial>[0],
  input: { jobId: string; attemptNo: number },
): Promise<boolean> {
  const rows = await db<Array<{ present: number }>>`
    SELECT 1 AS present
    FROM audit_logs
    WHERE action = 'job.recovery_resumed' AND result = 'ok'
      AND actor_type = 'system' AND actor_id = 'scheduler'
      AND resource_type = 'job' AND resource_id = ${input.jobId}
      -- 只认 #1371 的 pty-recovery 凭据；schema 不符的审计不当续做依据
      AND after_json->>'schema' = 'deepsonar.pty-recovery/v1'
      AND project_id = (SELECT project_id FROM jobs WHERE id = ${input.jobId})
      AND after_json->>'target_attempt_no' ~ '^[0-9]{1,9}$'
      AND (after_json->>'target_attempt_no')::int = ${input.attemptNo}
    -- 同一 Attempt 出现多条续做凭据时视为歧义：不猜哪一条有效
    LIMIT 2
  `;
  if (rows.length > 1) throw new Error("PTY_RECOVERY_RECEIPT_AMBIGUOUS");
  return rows.length === 1;
}

/**
 * 执行侧唯一入口：只认**一次性后继授权**，不把「续做审计存在」当许可。
 *
 * - 没有后继授权 → 返回 null（这不是续做 Attempt，照常新开现场）；
 * - 有授权但封存材料读不出、或 checkpoint_id/摘要与授权不符 → 抛错；
 * - 成功则把文件与会话落进新沙箱，返回可交给 `spec.humanSession` 的会话。
 */
export async function restorePtySuccessorSession(
  db: Parameters<typeof readPtyCheckpointMaterial>[0],
  input: {
    jobId: string;
    attemptNo: number;
    host: { run: (command: string) => Promise<unknown>; uploadFile: (bytes: Buffer, destPath: string) => Promise<void> };
  },
): Promise<RestoredCheckpointSession | null> {
  const authorization = await readPtySuccessorAuthorization(db, input).catch((error: unknown) => {
    throw error instanceof Error ? error : new Error("PTY_SUCCESSOR_INVALID");
  });
  if (!authorization) return null;
  const [attempt] = await db<Array<{ sandbox_id: string | null; session_id: string | null }>>`
    SELECT sandbox_id, session_id FROM job_attempts
    WHERE id = ${authorization.predecessor_attempt_id} AND job_id = ${input.jobId}
  `;
  if (!attempt?.sandbox_id || !attempt.session_id) throw new PtyCheckpointRestoreError("前驱 Attempt 缺少沙箱或会话");
  const restored = await restorePtyCheckpoint(db, {
    jobId: input.jobId,
    attemptId: authorization.predecessor_attempt_id,
    sandboxId: attempt.sandbox_id,
    sessionId: attempt.session_id,
  });
  if (!restored) throw new PtyCheckpointRestoreError("断点封存不可读");
  if (restored.checkpointId.toLowerCase() !== authorization.checkpoint_id
    || restored.manifestSha256 !== authorization.checkpoint_sha256) {
    throw new PtyCheckpointRestoreError("封存与后继授权不符");
  }
  return applyPtyRecoveryRestore(restored, input.host);
}
