import { assertWorkspaceWritePath, shellQuote, type RuntimeCommandResult, type RuntimeHost } from "./runtime-host.js";

export const WORKSPACE_ROOT = "/workspace";
export const TAR_BLOCK_SIZE = 512;
export const DEFAULT_TAR_FILE_MODE = 0o644;
export const TAR_PRECHECK_SYMLINK_EXIT_CODE = 65;
export const TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE = 66;
export const DEFAULT_TAR_MAX_FILES = 2_000;
export const DEFAULT_TAR_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_TAR_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** POSIX USTAR 11 位八进制大小字段上限（8 GiB - 1）。 */
const USTAR_MAX_FILE_BYTES = 0o77777777777;
const USTAR_MAX_NAME_BYTES = 100;
const USTAR_MAX_PREFIX_BYTES = 155;
const SAFE_MODE_MASK = 0o755;
const BASE64_CHUNK_CHARS = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * 构造解包前的纯 POSIX `sh` 安全前置校验命令（阻断 GNU `tar` 穿过既有目录/文件符号链接向 `/workspace` 外逃逸写）：
 * - 每条检查均为独立的 `if ...; then exit 65/66; fi` 复合命令原子项，绝不混用顶层裸 `;` 与 `&&` 避免优先级绕过；
 * - 校验 `/workspace` 根为真实目录且非符号链接（不满足直接 exit 65）；
 * - 逐层校验本批次所有目标祖先目录：严禁符号链接（exit 65），若已存在则必须为目录（exit 66）；
 * - 校验本批次所有目标文件路径：严禁符号链接（exit 65），且不得覆盖既有目录（exit 66）。
 */
export function buildWorkspaceTarPrecheckCommand(relativePaths: readonly string[] = []): string {
  const qRoot = shellQuote(WORKSPACE_ROOT);
  const checks: string[] = [
    `if [ ! -d ${qRoot} ] || [ -L ${qRoot} ]; then exit ${TAR_PRECHECK_SYMLINK_EXIT_CODE}; fi`,
  ];
  const ancestorSet = new Set<string>();
  const normalizedPaths: string[] = [];
  for (const rel of relativePaths) {
    const safeRel = normalizeWorkspaceTarRelativePath(`${WORKSPACE_ROOT}/${rel}`);
    normalizedPaths.push(safeRel);
    const segments = safeRel.split("/");
    for (let i = 1; i < segments.length; i += 1) {
      ancestorSet.add(segments.slice(0, i).join("/"));
    }
  }
  const sortedAncestors = [...ancestorSet].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));
  for (const dirRel of sortedAncestors) {
    const qDir = shellQuote(`${WORKSPACE_ROOT}/${dirRel}`);
    checks.push(`if [ -L ${qDir} ]; then exit ${TAR_PRECHECK_SYMLINK_EXIT_CODE}; fi`);
    checks.push(`if [ -e ${qDir} ] && [ ! -d ${qDir} ]; then exit ${TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE}; fi`);
  }
  for (const fileRel of normalizedPaths) {
    const qFile = shellQuote(`${WORKSPACE_ROOT}/${fileRel}`);
    checks.push(`if [ -L ${qFile} ]; then exit ${TAR_PRECHECK_SYMLINK_EXIT_CODE}; fi`);
    checks.push(`if [ -d ${qFile} ]; then exit ${TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE}; fi`);
  }
  return checks.join(" && ");
}

/** 构造单次原生二进制 stdin 解包命令（含反软链前置校验）。 */
export function buildWorkspaceTarExtractCommand(relativePaths: readonly string[] = []): string {
  const precheck = buildWorkspaceTarPrecheckCommand(relativePaths);
  return `${precheck} && tar -xf - -C ${shellQuote(WORKSPACE_ROOT)}`;
}

/**
 * 构造纯 POSIX `sh` base64 管道解包命令（零临时文件，兼容 `--read-only` 根文件系统与无 `pipefail` 的 Debian `dash`）：
 * 通过 fd3/fd4 同时捕获 `base64 -d` 与 `tar -xf -` 两者退出码，任一失败均以非零退出。
 */
export function buildWorkspaceTarBase64ExtractCommand(relativePaths: readonly string[] = []): string {
  const precheck = buildWorkspaceTarPrecheckCommand(relativePaths);
  const tarCmd = `tar -xf - -C ${shellQuote(WORKSPACE_ROOT)}`;
  const pipeline = [
    "exec 4>&1",
    `_b64_rc=$({ { base64 -d; printf '%s' "$?" >&3; } 4>&- | ${tarCmd} 1>&4 3>&-; } 3>&1)`,
    "_tar_rc=$?",
    "exec 4>&-",
    '[ "$_b64_rc" = 0 ] || exit "${_b64_rc:-1}"',
    'exit "$_tar_rc"',
  ].join("; ");
  return `${precheck} && { ${pipeline}; }`;
}

export const WORKSPACE_TAR_EXTRACT_COMMAND = buildWorkspaceTarExtractCommand();

export const WORKSPACE_TAR_BASE64_EXTRACT_COMMAND = buildWorkspaceTarBase64ExtractCommand();

export type TarArchiveValidationErrorCode =
  | "INVALID_PATH"
  | "UNSAFE_MODE"
  | "UNSUPPORTED_ENTRY_TYPE"
  | "PATH_TOO_LONG"
  | "DUPLICATE_PATH"
  | "PATH_PREFIX_CONFLICT"
  | "SIZE_LIMIT_EXCEEDED"
  | "MALFORMED_ARCHIVE";

export class TarArchiveValidationError extends Error {
  constructor(
    readonly code: TarArchiveValidationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TarArchiveValidationError";
  }
}

export interface WorkspaceTarUploadEntry {
  /** 必须是以 `/workspace/` 开头的规范绝对路径（严禁相对路径或路径穿越）。 */
  destPath: string;
  content: string | Buffer;
  /** 允许的安全常规文件权限位（仅允许属主/组/他读与执行子集 0o400..0o755，默认 0o644，严禁 setuid/setgid/sticky/可写组他位）。 */
  mode?: number;
  /** 可选确定性修改时间（Unix 秒），默认 0 以保证归档字节确定性。 */
  mtimeSec?: number;
  /** 仅允许常规文件；显式传入 symlink/hardlink/dir 等其他类型时 fail-closed 拒绝。 */
  entryType?: "file";
  /** 严禁构造符号链接或硬链接；出现任何非空值立即拒绝。 */
  linkTarget?: never;
}

export interface BuildWorkspaceTarOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface BuiltWorkspaceTarArchive {
  archive: Buffer;
  fileCount: number;
  payloadBytes: number;
  relativePaths: string[];
}

export interface ParsedWorkspaceTarEntry {
  relativePath: string;
  mode: number;
  size: number;
  mtimeSec: number;
  content: Buffer;
}

export type BinaryTarStdinExecutor = (
  command: string,
  stdin: Buffer,
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<RuntimeCommandResult>;

export interface UploadWorkspaceFilesViaTarOptions extends BuildWorkspaceTarOptions {
  timeoutMs?: number;
  /** 可选原生二进制 stdin 执行器；提供时零 base64 膨胀直通 `tar -xf - -C /workspace`。 */
  execBinaryStdin?: BinaryTarStdinExecutor;
  /**
   * 沙箱不支持 `tar`/`base64` 管道失败时是否回退到逐文件 `host.uploadFile`。
   * 默认 `false`（fail closed 抛错，避免掩盖命令异常）。
   */
  fallbackToIndividualUploads?: boolean;
}

export interface UploadWorkspaceFilesViaTarResult {
  uploaded: number;
  method: "noop" | "tar_stdin_binary" | "tar_stdin_base64" | "fallback_individual";
  archiveBytes: number;
  payloadBytes: number;
}

/** 校验并提取相对 `/workspace/` 的安全 POSIX 路径，拒绝穿越、反斜杠、控制字符与符号链接语义。 */
export function normalizeWorkspaceTarRelativePath(destPath: string): string {
  if (typeof destPath !== "string" || !destPath) {
    throw new TarArchiveValidationError("INVALID_PATH", "tar 上传目标路径不能为空");
  }
  if (destPath.includes("\\") || CONTROL_CHAR_RE.test(destPath) || destPath.endsWith("/")) {
    throw new TarArchiveValidationError("INVALID_PATH", `tar 上传目标路径包含非法字符或尾斜杠: ${destPath}`);
  }
  let normalized: string;
  try {
    normalized = assertWorkspaceWritePath(destPath);
  } catch (error) {
    throw new TarArchiveValidationError(
      "INVALID_PATH",
      error instanceof Error ? error.message : `拒绝写入非法工作区路径: ${destPath}`,
    );
  }
  const relative = normalized.slice(`${WORKSPACE_ROOT}/`.length);
  if (!relative) {
    throw new TarArchiveValidationError("INVALID_PATH", `tar 上传目标路径缺少文件名: ${destPath}`);
  }
  const segments = relative.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new TarArchiveValidationError("INVALID_PATH", `tar 上传目标路径包含非法路径段: ${destPath}`);
    }
  }
  return relative;
}

/** 校验并规范化常规文件权限掩码，严禁 setuid/setgid/sticky 与组/他写位。 */
export function sanitizeTarFileMode(mode?: number): number {
  const effective = mode === undefined ? DEFAULT_TAR_FILE_MODE : mode;
  if (!Number.isSafeInteger(effective) || effective < 0 || effective > 0o7777) {
    throw new TarArchiveValidationError("UNSAFE_MODE", `非法的 tar 文件权限位: ${String(mode)}`);
  }
  if ((effective & 0o7000) !== 0) {
    throw new TarArchiveValidationError("UNSAFE_MODE", `禁止在 tar 条目中设置 setuid/setgid/sticky 位: 0o${effective.toString(8)}`);
  }
  if ((effective & ~SAFE_MODE_MASK) !== 0 || (effective & 0o400) === 0) {
    throw new TarArchiveValidationError(
      "UNSAFE_MODE",
      `tar 文件权限位超出安全掩码（仅允许属主可读且禁止组/他可写 0o400..0o755）: 0o${effective.toString(8)}`,
    );
  }
  return effective;
}

/** 按 POSIX USTAR 字节边界拆分 `prefix`(<=155B) 与 `name`(<=100B)，绝不截断路径。 */
export function splitUstarPath(relativePath: string): { prefix: string; name: string } {
  const fullBytes = Buffer.byteLength(relativePath, "utf8");
  if (fullBytes <= USTAR_MAX_NAME_BYTES) {
    return { prefix: "", name: relativePath };
  }
  if (fullBytes > USTAR_MAX_NAME_BYTES + 1 + USTAR_MAX_PREFIX_BYTES) {
    throw new TarArchiveValidationError(
      "PATH_TOO_LONG",
      `tar 相对路径超出 POSIX USTAR 256 字节上限（${fullBytes} 字节）: ${relativePath}`,
    );
  }
  // 从右向左在 `/` 边界切分，使右侧 name <= 100B 且左侧 prefix <= 155B。
  for (let slash = relativePath.indexOf("/"); slash >= 0; slash = relativePath.indexOf("/", slash + 1)) {
    const prefix = relativePath.slice(0, slash);
    const name = relativePath.slice(slash + 1);
    if (!prefix || !name) continue;
    if (
      Buffer.byteLength(prefix, "utf8") <= USTAR_MAX_PREFIX_BYTES
      && Buffer.byteLength(name, "utf8") <= USTAR_MAX_NAME_BYTES
    ) {
      return { prefix, name };
    }
  }
  throw new TarArchiveValidationError(
    "PATH_TOO_LONG",
    `tar 相对路径无法在 USTAR prefix(155B)/name(100B) 边界无损拆分: ${relativePath}`,
  );
}

function writeAsciiString(target: Buffer, offset: number, maxBytes: number, value: string): void {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length > maxBytes) {
    throw new TarArchiveValidationError("PATH_TOO_LONG", `USTAR 字段写入超长（${encoded.length} > ${maxBytes}）`);
  }
  encoded.copy(target, offset);
}

function writeOctalField(target: Buffer, offset: number, width: number, value: number): void {
  const digits = width - 1;
  const octal = value.toString(8);
  if (octal.length > digits) {
    throw new TarArchiveValidationError("SIZE_LIMIT_EXCEEDED", `USTAR 八进制字段溢出: ${value}`);
  }
  const padded = octal.padStart(digits, "0");
  target.write(padded, offset, digits, "ascii");
  target[offset + digits] = 0;
}

function buildUstarFileHeader(input: {
  prefix: string;
  name: string;
  mode: number;
  size: number;
  mtimeSec: number;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  writeAsciiString(header, 0, USTAR_MAX_NAME_BYTES, input.name);
  writeOctalField(header, 100, 8, input.mode);
  writeOctalField(header, 108, 8, 0); // uid = 0 (extract 不保留 owner)
  writeOctalField(header, 116, 8, 0); // gid = 0
  writeOctalField(header, 124, 12, input.size);
  writeOctalField(header, 136, 12, input.mtimeSec);
  // 校验和字段（148..155）计算时必须填 8 个 ASCII 空格（0x20）。
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // typeflag = '0'（常规文件，严禁符号链接/硬链接/设备节点）
  // magic = "ustar\0" (257..262), version = "00" (263..264)
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (input.prefix) {
    writeAsciiString(header, 345, USTAR_MAX_PREFIX_BYTES, input.prefix);
  }

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    checksum += header[i]!;
  }
  const chksumOctal = checksum.toString(8).padStart(6, "0");
  header.write(chksumOctal, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/**
 * 零外部依赖的纯 TypeScript USTAR 内存 tar 打包器：
 * - 所有路径与权限在打包前原子校验；
 * - 拒绝路径穿越、符号链接/硬链接、重复路径、文件与目录前缀冲突及超额字节；
 * - 生成可被 GNU tar / BSD tar / BusyBox tar 无损解包的标准 512 字节块对齐归档。
 */
export function buildWorkspaceTarArchive(
  entries: readonly WorkspaceTarUploadEntry[],
  options: BuildWorkspaceTarOptions = {},
): BuiltWorkspaceTarArchive {
  const maxFiles = options.maxFiles ?? DEFAULT_TAR_MAX_FILES;
  const maxFileBytes = Math.min(options.maxFileBytes ?? DEFAULT_TAR_MAX_FILE_BYTES, USTAR_MAX_FILE_BYTES);
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_TAR_MAX_TOTAL_BYTES;

  if (entries.length > maxFiles) {
    throw new TarArchiveValidationError(
      "SIZE_LIMIT_EXCEEDED",
      `tar 批量上传文件数超出上限（${entries.length} > ${maxFiles}）`,
    );
  }

  const prepared: Array<{
    relativePath: string;
    prefix: string;
    name: string;
    mode: number;
    mtimeSec: number;
    data: Buffer;
  }> = [];
  const seenPaths = new Set<string>();
  let payloadBytes = 0;

  for (const rawEntry of entries) {
    const entry = rawEntry as WorkspaceTarUploadEntry & { entryType?: unknown; linkTarget?: unknown };
    if (entry.entryType !== undefined && entry.entryType !== "file") {
      throw new TarArchiveValidationError(
        "UNSUPPORTED_ENTRY_TYPE",
        `tar 上传仅允许常规文件，拒绝条目类型: ${String(entry.entryType)}`,
      );
    }
    if (entry.linkTarget !== undefined && entry.linkTarget !== "") {
      throw new TarArchiveValidationError("UNSUPPORTED_ENTRY_TYPE", "tar 上传严禁包含符号链接或硬链接目标");
    }
    const relativePath = normalizeWorkspaceTarRelativePath(entry.destPath);
    if (seenPaths.has(relativePath)) {
      throw new TarArchiveValidationError("DUPLICATE_PATH", `tar 上传批次包含重复路径: ${entry.destPath}`);
    }
    seenPaths.add(relativePath);
    const { prefix, name } = splitUstarPath(relativePath);
    const mode = sanitizeTarFileMode(entry.mode);
    const mtimeSec = entry.mtimeSec ?? 0;
    if (!Number.isSafeInteger(mtimeSec) || mtimeSec < 0 || mtimeSec > 0o77777777777) {
      throw new TarArchiveValidationError("MALFORMED_ARCHIVE", `非法的 tar mtimeSec: ${String(entry.mtimeSec)}`);
    }
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    if (data.length > maxFileBytes) {
      throw new TarArchiveValidationError(
        "SIZE_LIMIT_EXCEEDED",
        `单文件超出 tar 上传大小上限（${data.length} > ${maxFileBytes}）: ${entry.destPath}`,
      );
    }
    payloadBytes += data.length;
    if (payloadBytes > maxTotalBytes) {
      throw new TarArchiveValidationError(
        "SIZE_LIMIT_EXCEEDED",
        `tar 批量上传总字节超出上限（${payloadBytes} > ${maxTotalBytes}）`,
      );
    }
    prepared.push({ relativePath, prefix, name, mode, mtimeSec, data });
  }

  // 检查同批次内的文件/目录前缀冲突（例如 a 与 a/b）。
  for (const item of prepared) {
    const segments = item.relativePath.split("/");
    for (let i = 1; i < segments.length; i += 1) {
      const ancestor = segments.slice(0, i).join("/");
      if (seenPaths.has(ancestor)) {
        throw new TarArchiveValidationError(
          "PATH_PREFIX_CONFLICT",
          `tar 上传批次存在文件与目录前缀冲突: ${ancestor} 与 ${item.relativePath}`,
        );
      }
    }
  }

  const chunks: Buffer[] = [];
  for (const item of prepared) {
    chunks.push(buildUstarFileHeader({
      prefix: item.prefix,
      name: item.name,
      mode: item.mode,
      size: item.data.length,
      mtimeSec: item.mtimeSec,
    }));
    if (item.data.length > 0) {
      chunks.push(item.data);
      const remainder = item.data.length % TAR_BLOCK_SIZE;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0));
      }
    }
  }
  // POSIX tar 结尾：2 个 512 字节全零块。
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));

  return {
    archive: Buffer.concat(chunks),
    fileCount: prepared.length,
    payloadBytes,
    relativePaths: prepared.map((item) => item.relativePath),
  };
}

function readNullTerminatedUtf8(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return (zero >= 0 ? slice.subarray(0, zero) : slice).toString("utf8");
}

function parseOctalField(buf: Buffer, start: number, length: number, fieldName: string): number {
  const raw = readNullTerminatedUtf8(buf, start, length).trim();
  if (!raw || !/^[0-7]+$/.test(raw)) {
    throw new TarArchiveValidationError("MALFORMED_ARCHIVE", `USTAR 字段 ${fieldName} 八进制格式非法: ${raw}`);
  }
  return Number.parseInt(raw, 8);
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

/** 校验并解析内存 USTAR 归档：严禁非常规文件、校验和错误、路径穿越或危险权限位。 */
export function inspectWorkspaceTarArchive(archive: Buffer): ParsedWorkspaceTarEntry[] {
  if (archive.length < TAR_BLOCK_SIZE * 2 || archive.length % TAR_BLOCK_SIZE !== 0) {
    throw new TarArchiveValidationError("MALFORMED_ARCHIVE", "tar 归档字节长度不是 512 字节块对齐或缺少 EOF 块");
  }
  const entries: ParsedWorkspaceTarEntry[] = [];
  let offset = 0;
  while (offset + TAR_BLOCK_SIZE <= archive.length) {
    if (isZeroBlock(archive, offset)) {
      if (offset + TAR_BLOCK_SIZE * 2 <= archive.length && isZeroBlock(archive, offset + TAR_BLOCK_SIZE)) {
        return entries;
      }
      throw new TarArchiveValidationError("MALFORMED_ARCHIVE", "tar 归档 EOF 块不完整");
    }
    const header = archive.subarray(offset, offset + TAR_BLOCK_SIZE);
    const storedChecksum = parseOctalField(header, 148, 8, "chksum");
    let actualChecksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
      actualChecksum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    if (actualChecksum !== storedChecksum) {
      throw new TarArchiveValidationError("MALFORMED_ARCHIVE", "tar 头部校验和不匹配");
    }
    const magic = header.subarray(257, 263).toString("ascii");
    if (magic !== "ustar\0" && magic !== "ustar ") {
      throw new TarArchiveValidationError("MALFORMED_ARCHIVE", `不支持非 USTAR 格式 tar 头部: ${magic}`);
    }
    const typeflag = String.fromCharCode(header[156]!);
    if (typeflag !== "0" && header[156] !== 0) {
      throw new TarArchiveValidationError("UNSUPPORTED_ENTRY_TYPE", `tar 归档包含被禁止的非常规文件条目类型: ${typeflag}`);
    }
    const linkname = readNullTerminatedUtf8(header, 157, 100);
    if (linkname.length > 0) {
      throw new TarArchiveValidationError("UNSUPPORTED_ENTRY_TYPE", "tar 归档包含被禁止的链接目标");
    }
    const name = readNullTerminatedUtf8(header, 0, USTAR_MAX_NAME_BYTES);
    const prefix = readNullTerminatedUtf8(header, 345, USTAR_MAX_PREFIX_BYTES);
    const relativePath = prefix ? `${prefix}/${name}` : name;
    normalizeWorkspaceTarRelativePath(`${WORKSPACE_ROOT}/${relativePath}`);
    const mode = sanitizeTarFileMode(parseOctalField(header, 100, 8, "mode"));
    const size = parseOctalField(header, 124, 12, "size");
    const mtimeSec = parseOctalField(header, 136, 12, "mtime");

    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    if (dataStart + paddedSize > archive.length) {
      throw new TarArchiveValidationError("MALFORMED_ARCHIVE", `tar 条目 ${relativePath} 数据块被截断`);
    }
    entries.push({
      relativePath,
      mode,
      size,
      mtimeSec,
      content: Buffer.from(archive.subarray(dataStart, dataEnd)),
    });
    offset = dataStart + paddedSize;
  }
  throw new TarArchiveValidationError("MALFORMED_ARCHIVE", "tar 归档缺少结尾双全零块");
}

async function runTarViaRuntimeHostBase64(
  host: Pick<RuntimeHost, "runAsync">,
  archive: Buffer,
  relativePaths: readonly string[],
  timeoutMs?: number,
): Promise<RuntimeCommandResult> {
  const command = buildWorkspaceTarBase64ExtractCommand(relativePaths);
  const proc = await host.runAsync(command, {
    cwd: WORKSPACE_ROOT,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  let exitReceived = false;
  const consumeOutput = (async () => {
    for await (const chunk of proc) {
      if (chunk.type === "stdout") stdout += chunk.chunk;
      else if (chunk.type === "stderr") stderr += chunk.chunk;
      else if (chunk.type === "exit") {
        exitCode = chunk.exitCode;
        exitReceived = true;
      }
    }
  })();

  const encoded = archive.toString("base64");
  let writeError: unknown;
  try {
    for (let offset = 0; offset < encoded.length; offset += BASE64_CHUNK_CHARS) {
      await proc.write(encoded.slice(offset, offset + BASE64_CHUNK_CHARS));
    }
    await proc.closeStdin();
  } catch (error) {
    // 远端进程可能因前置检查失败或缺少 tar/base64 提前退出并关闭 stdin：
    // 先消费输出流读取真实 exitCode，避免跳过错误分类或受控回退。
    writeError = error;
  }

  try {
    await consumeOutput;
  } catch (consumeError) {
    await proc.kill().catch(() => { /* best-effort: upload process may already have exited before cleanup kill */ });
    throw writeError ?? consumeError;
  }

  if (writeError !== undefined) {
    if (exitReceived && exitCode !== 0) {
      return { exitCode, stdout, stderr };
    }
    await proc.kill().catch(() => { /* best-effort: upload process may already have exited after write failure */ });
    throw writeError;
  }
  return { exitCode, stdout, stderr };
}

/**
 * 通过单次内存 USTAR tar stdin 流将多文件批次原子校验并一次性写盘至沙箱 `/workspace`。
 * - 解包前强制校验所有目标祖先目录与目标路径非符号链接，阻断 GNU tar 穿透既有软链写盘；
 * - 优先使用 `options.execBinaryStdin` 直通二进制流（零 base64 膨胀）；
 * - 否则经 `host.runAsync` 通过纯 POSIX 双退出码 `base64 -d | tar -xf - -C /workspace` 一次性流式落盘；
 * - 仅当 `options.fallbackToIndividualUploads === true`、远端命令返回非零退出码且批次全部使用默认权限（0o644）时，
 *   允许回退逐文件 `host.uploadFile`；若批次含自定义权限（如 0o600 / 0o755），严禁静默降级权限，直接 fail-closed 抛错。
 */
export async function uploadWorkspaceFilesViaTar(
  host: Pick<RuntimeHost, "runAsync" | "uploadFile">,
  entries: readonly WorkspaceTarUploadEntry[],
  options: UploadWorkspaceFilesViaTarOptions = {},
): Promise<UploadWorkspaceFilesViaTarResult> {
  if (entries.length === 0) {
    return { uploaded: 0, method: "noop", archiveBytes: 0, payloadBytes: 0 };
  }
  const built = buildWorkspaceTarArchive(entries, options);
  const result = options.execBinaryStdin
    ? await options.execBinaryStdin(buildWorkspaceTarExtractCommand(built.relativePaths), built.archive, {
      cwd: WORKSPACE_ROOT,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    : await runTarViaRuntimeHostBase64(host, built.archive, built.relativePaths, options.timeoutMs);

  if (result.exitCode === 0) {
    return {
      uploaded: built.fileCount,
      method: options.execBinaryStdin ? "tar_stdin_binary" : "tar_stdin_base64",
      archiveBytes: built.archive.length,
      payloadBytes: built.payloadBytes,
    };
  }

  // 安全前置校验触发的符号链接拦截（65）或路径类型冲突（66）一律 fail-closed，严禁回退到 uploadFile 绕过安全门禁。
  if (result.exitCode === TAR_PRECHECK_SYMLINK_EXIT_CODE) {
    throw new TarArchiveValidationError(
      "INVALID_PATH",
      `tar 批量上传被安全前置校验拦截（exitCode=${TAR_PRECHECK_SYMLINK_EXIT_CODE}）：目标根目录、祖先目录或文件为符号链接，禁止回退写入`,
    );
  }
  if (result.exitCode === TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE) {
    throw new TarArchiveValidationError(
      "PATH_PREFIX_CONFLICT",
      `tar 批量上传被安全前置校验拦截（exitCode=${TAR_PRECHECK_PATH_CONFLICT_EXIT_CODE}）：目标路径存在文件与目录类型冲突，禁止回退写入`,
    );
  }

  if (options.fallbackToIndividualUploads === true) {
    const customModeEntries = entries.filter(
      (entry) => entry.mode !== undefined && sanitizeTarFileMode(entry.mode) !== DEFAULT_TAR_FILE_MODE,
    );
    if (customModeEntries.length > 0) {
      const paths = customModeEntries
        .slice(0, 5)
        .map((e) => `${e.destPath}(0o${sanitizeTarFileMode(e.mode).toString(8)})`)
        .join(", ");
      throw new Error(
        `tar 批量上传失败（exitCode=${result.exitCode}），且批次包含自定义权限文件（${paths}），`
        + "拒绝回退到不保留 POSIX 权限的 uploadFile 以防权限外泄或丢失可执行位",
      );
    }
    for (const entry of entries) {
      await host.uploadFile(entry.content, entry.destPath);
    }
    return {
      uploaded: built.fileCount,
      method: "fallback_individual",
      archiveBytes: built.archive.length,
      payloadBytes: built.payloadBytes,
    };
  }

  const detail = (result.stderr || result.stdout).trim().slice(0, 240);
  throw new Error(
    `tar 批量上传解压失败（exitCode=${result.exitCode}）${detail ? `: ${detail}` : ""}`,
  );
}
