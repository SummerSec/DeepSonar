import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  detectEmbeddedCredentialsInContent,
  detectForbiddenSnapshotPath,
  normalizeSnapshotEntryPath,
  WorkspaceSnapshotError,
  type WorkspaceSnapshotLimits,
} from "./policy.js";

const TAR_BLOCK_SIZE = 512;
const COMPRESSION_RATIO_ENFORCE_FLOOR_BYTES = 64 * 1024;

export interface SnapshotArchiveFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface InspectedWorkspaceSnapshotArchive {
  archiveBytes: Buffer;
  contentSha256: string;
  manifestSha256: string;
  unpackedBytes: number;
  fileCount: number;
  files: SnapshotArchiveFileEntry[];
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, "0");
  if (encoded.length > length - 1) {
    throw new WorkspaceSnapshotError("workspace_snapshot_tar_overflow", "归档条目尺寸超出 ustar 限制。", {
      statusCode: 400,
    });
  }
  target.write(encoded, offset, length - 1, "ascii");
  target[offset + length - 1] = 0;
}

function readCString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString("utf8");
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  const text = readCString(buf, offset, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new WorkspaceSnapshotError("workspace_snapshot_corrupt_archive", "归档头包含非法八进制字段。", {
      statusCode: 400,
    });
  }
  return Number.parseInt(text, 8);
}

function splitUstarName(filePath: string): { prefix: string; name: string } {
  if (Buffer.byteLength(filePath, "utf8") <= 100) {
    return { prefix: "", name: filePath };
  }
  const parts = filePath.split("/");
  for (let split = parts.length - 1; split >= 1; split -= 1) {
    const prefix = parts.slice(0, split).join("/");
    const name = parts.slice(split).join("/");
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { prefix, name };
    }
  }
  throw new WorkspaceSnapshotError("workspace_snapshot_path_too_long", "快照条目路径超出 POSIX ustar 编码上限。", {
    statusCode: 400,
    retryable: true,
    path: "source_dir",
  });
}

function buildUstarHeader(filePath: string, byteLength: number): Buffer {
  const { prefix, name } = splitUstarName(filePath);
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, byteLength);
  writeOctal(header, 136, 12, 0); // 固定 mtime=0 保证确定性摘要
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' 普通文件
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) checksum += header[i]!;
  const checksumStr = checksum.toString(8).padStart(6, "0");
  header.write(checksumStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function verifyHeaderChecksum(header: Buffer): void {
  const expected = readOctal(header, 148, 8);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (sum !== expected) {
    throw new WorkspaceSnapshotError("workspace_snapshot_corrupt_archive", "归档头校验和不匹配。", {
      statusCode: 400,
    });
  }
}

function assertNoFileDirectoryPrefixConflict(sortedPaths: readonly string[]): void {
  const seen = new Set<string>();
  for (const filePath of sortedPaths) {
    if (seen.has(filePath)) {
      throw new WorkspaceSnapshotError("workspace_snapshot_duplicate_path", `快照归档包含重复路径：${filePath}`, {
        statusCode: 400,
      });
    }
    const parts = filePath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (seen.has(ancestor)) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_path_conflict",
          `快照路径 ${filePath} 与文件 ${ancestor} 发生文件/目录冲突。`,
          { statusCode: 400 },
        );
      }
    }
    seen.add(filePath);
  }
}

export function computeWorkspaceSnapshotManifestSha256(files: readonly SnapshotArchiveFileEntry[]): string {
  const canonical = JSON.stringify(
    [...files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((entry) => [entry.path, entry.bytes, entry.sha256]),
  );
  return createHash("sha256").update(canonical).digest("hex");
}

function enforceCompressionRatio(archiveBytes: number, unpackedBytes: number, limits: WorkspaceSnapshotLimits): void {
  if (unpackedBytes <= COMPRESSION_RATIO_ENFORCE_FLOOR_BYTES) return;
  const ratio = unpackedBytes / Math.max(archiveBytes, 1);
  if (ratio > limits.maxCompressionRatio) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_compression_ratio_exceeded",
      `快照解压膨胀比超过上限（${limits.maxCompressionRatio}x），已拒绝潜在炸弹归档。`,
      { statusCode: 413 },
    );
  }
}

/**
 * 将内存中的普通文件集合打包为确定性、经全量安全校验的 canonical `tar.gz`。
 * 任意违规条目直接抛错，不跳过、不落盘。
 */
export function packFilesToWorkspaceSnapshotArchive(
  inputFiles: ReadonlyArray<{ path: string; bytes: Buffer }>,
  limits: WorkspaceSnapshotLimits,
  managedSecrets: readonly string[] = [],
): InspectedWorkspaceSnapshotArchive {
  if (inputFiles.length === 0) {
    throw new WorkspaceSnapshotError("workspace_snapshot_empty", "工作区快照至少必须包含一个普通文件。", {
      statusCode: 400,
      retryable: true,
      path: "source_dir",
    });
  }
  if (inputFiles.length > limits.maxFileCount) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_file_limit_exceeded",
      `快照文件数量超过上限（${limits.maxFileCount}）。`,
      { statusCode: 413, retryable: true, path: "source_dir" },
    );
  }

  const normalized = inputFiles.map((item) => {
    const safePath = normalizeSnapshotEntryPath(item.path, limits.maxPathDepth);
    const pathViolation = detectForbiddenSnapshotPath(safePath);
    if (pathViolation) {
      throw new WorkspaceSnapshotError(
        pathViolation,
        `快照包含禁止持久化的路径（规则 ${pathViolation}）：${safePath}`,
        { statusCode: 400, retryable: true, path: "source_dir", details: { rule: pathViolation, entry_path: safePath } },
      );
    }
    const secretViolation = detectEmbeddedCredentialsInContent(safePath, item.bytes, managedSecrets);
    if (secretViolation) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_credential_detected",
        `快照文件命中凭据阻断规则（${secretViolation}）：${safePath}；已拒绝持久化。`,
        { statusCode: 400, retryable: true, path: "source_dir", details: { rule: secretViolation, entry_path: safePath } },
      );
    }
    return { path: safePath, bytes: item.bytes };
  });

  normalized.sort((a, b) => a.path.localeCompare(b.path));
  assertNoFileDirectoryPrefixConflict(normalized.map((item) => item.path));

  let unpackedBytes = 0;
  const manifestFiles: SnapshotArchiveFileEntry[] = [];
  const tarChunks: Buffer[] = [];
  for (const item of normalized) {
    unpackedBytes += item.bytes.byteLength;
    if (unpackedBytes > limits.maxUnpackedBytes) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_unpacked_quota_exceeded",
        `快照解压总大小超过上限（${limits.maxUnpackedBytes} 字节）。`,
        { statusCode: 413, retryable: true, path: "source_dir" },
      );
    }
    manifestFiles.push({
      path: item.path,
      bytes: item.bytes.byteLength,
      sha256: createHash("sha256").update(item.bytes).digest("hex"),
    });
    tarChunks.push(buildUstarHeader(item.path, item.bytes.byteLength));
    tarChunks.push(item.bytes);
    const pad = (TAR_BLOCK_SIZE - (item.bytes.byteLength % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
    if (pad > 0) tarChunks.push(Buffer.alloc(pad, 0));
  }
  tarChunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));

  const tarBuffer = Buffer.concat(tarChunks);
  const archiveBytes = gzipSync(tarBuffer, { level: 6, mtime: 0 } as Parameters<typeof gzipSync>[1]);
  if (archiveBytes.byteLength > limits.maxArchiveBytes) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_archive_quota_exceeded",
      `快照归档大小超过上限（${limits.maxArchiveBytes} 字节）。`,
      { statusCode: 413, retryable: true, path: "source_dir" },
    );
  }
  enforceCompressionRatio(archiveBytes.byteLength, unpackedBytes, limits);

  const contentSha256 = createHash("sha256").update(archiveBytes).digest("hex");
  const manifestSha256 = computeWorkspaceSnapshotManifestSha256(manifestFiles);
  return {
    archiveBytes,
    contentSha256,
    manifestSha256,
    unpackedBytes,
    fileCount: manifestFiles.length,
    files: manifestFiles,
  };
}

/**
 * 在宿主目录递归采集普通文件并生成确定性安全归档。
 * 使用 lstat 不跟随 symlink，拒绝 hardlink/device/FIFO/特殊权限位，任意违例整次拒绝。
 */
export async function packDirectoryToWorkspaceSnapshotArchive(
  sourceDir: string,
  limits: WorkspaceSnapshotLimits,
  managedSecrets: readonly string[] = [],
): Promise<InspectedWorkspaceSnapshotArchive> {
  const rootResolved = path.resolve(sourceDir);
  const rootStat = await lstat(rootResolved).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkspaceSnapshotError("workspace_snapshot_source_not_directory", "快照来源目录不存在或不是普通目录。", {
      statusCode: 400,
      retryable: true,
      path: "source_dir",
    });
  }

  const collected: Array<{ path: string; bytes: Buffer }> = [];
  let runningBytes = 0;

  async function walk(currentDir: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > limits.maxPathDepth) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_path_too_deep",
        `快照目录深度超过上限（${limits.maxPathDepth}）。`,
        { statusCode: 400, retryable: true, path: "source_dir" },
      );
    }
    const entries = (await readdir(currentDir)).sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      const fullPath = path.join(currentDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const safePath = normalizeSnapshotEntryPath(relPath, limits.maxPathDepth);
      const pathViolation = detectForbiddenSnapshotPath(safePath);
      if (pathViolation) {
        throw new WorkspaceSnapshotError(
          pathViolation,
          `快照包含禁止持久化的路径（规则 ${pathViolation}）：${safePath}`,
          { statusCode: 400, retryable: true, path: "source_dir", details: { rule: pathViolation, entry_path: safePath } },
        );
      }
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_symlink_forbidden",
          `快照禁止包含符号链接：${safePath}`,
          { statusCode: 400, retryable: true, path: "source_dir", details: { entry_path: safePath } },
        );
      }
      if ((st.mode & 0o7000) !== 0) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_special_mode_forbidden",
          `快照禁止包含特殊权限位文件：${safePath}`,
          { statusCode: 400, retryable: true, path: "source_dir", details: { entry_path: safePath } },
        );
      }
      if (st.isDirectory()) {
        await walk(fullPath, safePath, depth + 1);
        continue;
      }
      if (!st.isFile()) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_special_file_forbidden",
          `快照仅允许普通文件与目录，拒绝特殊文件：${safePath}`,
          { statusCode: 400, retryable: true, path: "source_dir", details: { entry_path: safePath } },
        );
      }
      if (st.nlink > 1) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_hardlink_forbidden",
          `快照禁止包含硬链接：${safePath}`,
          { statusCode: 400, retryable: true, path: "source_dir", details: { entry_path: safePath } },
        );
      }
      if (collected.length + 1 > limits.maxFileCount) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_file_limit_exceeded",
          `快照文件数量超过上限（${limits.maxFileCount}）。`,
          { statusCode: 413, retryable: true, path: "source_dir" },
        );
      }
      runningBytes += st.size;
      if (runningBytes > limits.maxUnpackedBytes) {
        throw new WorkspaceSnapshotError(
          "workspace_snapshot_unpacked_quota_exceeded",
          `快照解压总大小超过上限（${limits.maxUnpackedBytes} 字节）。`,
          { statusCode: 413, retryable: true, path: "source_dir" },
        );
      }
      const bytes = await readFile(fullPath);
      collected.push({ path: safePath, bytes });
    }
  }

  await walk(rootResolved, "", 0);
  return packFilesToWorkspaceSnapshotArchive(collected, limits, managedSecrets);
}

/**
 * 校验外部上传或 CAS 读取的 `tar.gz` 归档，拒绝 symlink/hardlink/设备节点/炸弹/凭据，
 * 重新输出规范确定性归档；提供 `extractToDir` 时安全落盘至指定空目录。
 */
export async function inspectAndNormalizeWorkspaceSnapshotArchive(
  rawArchive: Buffer,
  limits: WorkspaceSnapshotLimits,
  options: {
    managedSecrets?: readonly string[];
    extractToDir?: string;
    expectedContentSha256?: string;
  } = {},
): Promise<InspectedWorkspaceSnapshotArchive> {
  if (rawArchive.byteLength === 0) {
    throw new WorkspaceSnapshotError("workspace_snapshot_empty", "归档内容不能为空。", { statusCode: 400 });
  }
  if (rawArchive.byteLength > limits.maxArchiveBytes) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_archive_quota_exceeded",
      `快照归档大小超过上限（${limits.maxArchiveBytes} 字节）。`,
      { statusCode: 413 },
    );
  }
  if (options.expectedContentSha256) {
    const actualSha = createHash("sha256").update(rawArchive).digest("hex");
    if (actualSha !== options.expectedContentSha256) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_digest_mismatch",
        "归档内容 SHA-256 校验失败。",
        { statusCode: 409 },
      );
    }
  }

  // 解压上限为 maxUnpackedBytes 加上合理 tar header 开销（每文件 1024 字节 + 结尾块），防 gunzip 内存炸弹。
  const maxTarBufferBytes = limits.maxUnpackedBytes + limits.maxFileCount * (TAR_BLOCK_SIZE * 2) + TAR_BLOCK_SIZE * 4;
  let tarBuffer: Buffer;
  try {
    tarBuffer = gunzipSync(rawArchive, { maxOutputLength: maxTarBufferBytes });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_compression_ratio_exceeded",
        "归档解压字节超出安全内存上限，已拒绝潜在炸弹归档。",
        { statusCode: 413 },
      );
    }
    throw new WorkspaceSnapshotError("workspace_snapshot_corrupt_archive", "无法解析 gzip 归档内容。", {
      statusCode: 400,
    });
  }

  if (tarBuffer.byteLength < TAR_BLOCK_SIZE || tarBuffer.byteLength % TAR_BLOCK_SIZE !== 0) {
    throw new WorkspaceSnapshotError("workspace_snapshot_corrupt_archive", "tar 归档未按 512 字节块对齐。", {
      statusCode: 400,
    });
  }

  const parsedFiles: Array<{ path: string; bytes: Buffer }> = [];
  let unpackedBytes = 0;
  let offset = 0;

  while (offset + TAR_BLOCK_SIZE <= tarBuffer.byteLength) {
    const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((b) => b === 0)) {
      break;
    }
    verifyHeaderChecksum(header);
    const typeFlag = String.fromCharCode(header[156]!);
    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    const combinedName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const mode = readOctal(header, 100, 8);
    const size = readOctal(header, 124, 12);
    offset += TAR_BLOCK_SIZE;

    if (typeFlag === "2") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_symlink_forbidden",
        `快照归档禁止符号链接：${combinedName}`,
        { statusCode: 400 },
      );
    }
    if (typeFlag === "1") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_hardlink_forbidden",
        `快照归档禁止硬链接：${combinedName}`,
        { statusCode: 400 },
      );
    }
    if (typeFlag === "5") {
      // 目录条目仍须校验路径安全与无特殊权限位，但不直接计入文件数。
      if (size !== 0) {
        throw new WorkspaceSnapshotError("workspace_snapshot_corrupt_archive", "目录条目不得携带数据体。", {
          statusCode: 400,
        });
      }
      if ((mode & 0o7000) !== 0) {
        throw new WorkspaceSnapshotError("workspace_snapshot_special_mode_forbidden", "目录条目禁止特殊权限位。", {
          statusCode: 400,
        });
      }
      const trimmedDir = combinedName.replace(/\/+$/u, "");
      if (trimmedDir && trimmedDir !== ".") {
        const safeDir = normalizeSnapshotEntryPath(trimmedDir, limits.maxPathDepth);
        const dirViolation = detectForbiddenSnapshotPath(safeDir);
        if (dirViolation) {
          throw new WorkspaceSnapshotError(
            dirViolation,
            `快照归档包含禁止目录（规则 ${dirViolation}）：${safeDir}`,
            { statusCode: 400 },
          );
        }
      }
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_special_file_forbidden",
        `快照归档仅允许普通文件与目录，拒绝类型 ${JSON.stringify(typeFlag)}。`,
        { statusCode: 400 },
      );
    }
    if ((mode & 0o7000) !== 0) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_special_mode_forbidden",
        `快照归档禁止特殊权限位：${combinedName}`,
        { statusCode: 400 },
      );
    }
    if (offset + size > tarBuffer.byteLength) {
      throw new WorkspaceSnapshotError("workspace_snapshot_corrupt_archive", "tar 归档条目数据被截断。", {
        statusCode: 400,
      });
    }
    unpackedBytes += size;
    if (unpackedBytes > limits.maxUnpackedBytes) {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_unpacked_quota_exceeded",
        `快照解压总大小超过上限（${limits.maxUnpackedBytes} 字节）。`,
        { statusCode: 413 },
      );
    }
    enforceCompressionRatio(rawArchive.byteLength, unpackedBytes, limits);
    const data = Buffer.from(tarBuffer.subarray(offset, offset + size));
    const padded = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    offset += padded;
    parsedFiles.push({ path: combinedName, bytes: data });
  }

  const normalized = packFilesToWorkspaceSnapshotArchive(parsedFiles, limits, options.managedSecrets);

  if (options.extractToDir) {
    const destRoot = path.resolve(options.extractToDir);
    await mkdir(destRoot, { recursive: true });
    const fileMap = new Map(parsedFiles.map((item) => [normalizeSnapshotEntryPath(item.path, limits.maxPathDepth), item.bytes]));
    for (const entry of normalized.files) {
      const targetPath = path.resolve(destRoot, ...entry.path.split("/"));
      if (!targetPath.startsWith(destRoot + path.sep)) {
        throw new WorkspaceSnapshotError("workspace_snapshot_path_traversal", "解包目标路径越界。", {
          statusCode: 400,
        });
      }
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, fileMap.get(entry.path)!, { mode: 0o444 });
    }
  }

  return normalized;
}
