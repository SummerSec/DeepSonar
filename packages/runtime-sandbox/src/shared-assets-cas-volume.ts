import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, rm, writeFile, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertSafeOnDemandAssetRelativePath,
  SHARED_ASSETS_HOST_META_SUBDIR,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
} from "./shared-assets-on-demand-volume.js";
import {
  DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS,
  SHARED_ASSETS_COPY_RETRY_BACKOFF_MS,
  SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS,
  assertSharedAssetManifestPaths,
  execDockerWithBudget,
  isDockerCommandTimeout,
  isExternalSignalTermination,
  isMissingResourceError,
  isRetryableCopyTimeoutError,
  sharedAssetsCopyTimeoutMs,
  type SharedAssetVolumeFile,
} from "./shared-assets-volume.js";

export const SHARED_ASSETS_CAS_SCHEMA = "deepsonar.shared-assets.cas/v1";
export const SHARED_ASSETS_CAS_VOLUME_LABEL = "deepsonar.shared_assets.cas";
export const SHARED_ASSETS_CAS_SCHEMA_LABEL = "deepsonar.shared_assets.cas_schema";
export const SHARED_ASSETS_CAS_SCOPE_HASH_LABEL = "deepsonar.shared_assets.cas_scope_hash";
export const SHARED_ASSETS_CAS_DIGEST_LABEL = "deepsonar.shared_assets.cas_digest";
export const SHARED_ASSETS_CAS_CATALOG_SHA_LABEL = "deepsonar.shared_assets.cas_catalog_sha256";
export const SHARED_ASSETS_CAS_FILE_COUNT_LABEL = "deepsonar.shared_assets.cas_file_count";
export const SHARED_ASSETS_CAS_READY_FILE = "cas-ready.json";

const CAS_VOLUME_NAME_RE = /^deepsonar-assets-cas-g([0-9a-f]{32})$/;
const CAS_RESERVED_ROOT_SEGMENTS = new Set(["staging", ".staging", SHARED_ASSETS_HOST_META_SUBDIR, SHARED_ASSETS_PUBLISHED_SUBDIR]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const OCI_NAME_COMPONENT_RE = "[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?";
const IMMUTABLE_OCI_REF_RE = new RegExp(
  `^(?:${OCI_NAME_COMPONENT_RE}(?::[0-9]+)?/)*${OCI_NAME_COMPONENT_RE}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$`,
);
const VOLUME_REMOVE_MAX_ATTEMPTS = 3;
const VOLUME_REMOVE_RETRY_BASE_DELAY_MS = 100;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const COPY_BUFFER_BYTES = 64 * 1024;

type DockerCommand = (...args: string[]) => Promise<string>;
type Sleep = (ms: number) => Promise<void>;
type AssertPermitted = () => Promise<void>;

export interface SharedAssetsCasFileInput {
  sourcePath: string;
  relativePath: string;
  sha256: string;
  byteLength: number;
  versionId?: string;
}

export interface EnsureSharedAssetsCasVolumeInput {
  /**
   * 租户/项目级隔离作用域键（如 `project:<uuid>`）。
   * 相同文件内容在不同作用域下必须映射到不同 CAS 卷，严禁跨项目共享卷。
   */
  scopeKey: string;
  files: readonly SharedAssetsCasFileInput[];
  catalog: unknown;
  assertCurrent?: AssertPermitted;
  onProgress?: (phase: "copy_started" | "copy_completed") => void;
  reserveCasVolume?: (volumeName: string) => Promise<void>;
}

export interface SharedAssetsCasDigestResult {
  digest: string;
  scopeHash: string;
  catalogSha256: string;
  catalogJson: string;
  volumeName: string;
  files: ReadonlyArray<{
    sourcePath: string;
    relativePath: string;
    sha256: string;
    byteLength: number;
  }>;
}

export interface EnsureSharedAssetsCasVolumeResult {
  volumeName: string;
  digest: string;
  scopeHash: string;
  reused: boolean;
  verifiedViaHelper: boolean;
}

export interface ManagedSharedAssetsCasVolume {
  volumeName: string;
  digest: string;
  scopeHash: string;
  catalogSha256: string;
  fileCount: number;
  createdAt?: string;
}

export interface SharedAssetsCasVolumeManager {
  ensure(input: EnsureSharedAssetsCasVolumeInput): Promise<EnsureSharedAssetsCasVolumeResult>;
  listManaged(): Promise<ManagedSharedAssetsCasVolume[]>;
  removeVolume(volumeName: string, assertPermitted?: AssertPermitted): Promise<void>;
}

interface CasReadyManifest {
  schema: typeof SHARED_ASSETS_CAS_SCHEMA;
  digest: string;
  scope_hash: string;
  catalog_sha256: string;
  file_count: number;
  files: Array<{ path: string; sha256: string; bytes: number }>;
}

interface DockerVolumeInspection {
  Name?: unknown;
  Driver?: unknown;
  Scope?: unknown;
  Labels?: unknown;
  CreatedAt?: unknown;
}

function defaultDocker(...args: string[]): Promise<string> {
  return execDockerWithBudget("docker", args, SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS);
}

function defaultDockerCopy(...args: string[]): Promise<string> {
  const timeoutMs = sharedAssetsCopyTimeoutMs();
  return execDockerWithBudget("docker", args, timeoutMs > 0 ? timeoutMs : DEFAULT_SHARED_ASSETS_COPY_TIMEOUT_MS);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertSafeScopeKey(scopeKey: string): string {
  const trimmed = scopeKey.trim();
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("shared_assets_cas_invalid_scope: CAS 共享资产作用域键不合法");
  }
  return trimmed;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 递归稳定化 JSON 键序，保证同语义目录生成唯一确定字节与 SHA-256。 */
function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort(compareCodePoint)) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) sorted[key] = canonicalizeJsonValue(entry);
  }
  return sorted;
}

export function sharedAssetsCasVolumeName(digest: string): string {
  const normalized = digest.trim().toLowerCase();
  if (!SHA256_RE.test(normalized)) {
    throw new Error("shared_assets_cas_invalid_digest: CAS 摘要必须为 64 位小写十六进制 SHA-256");
  }
  return `deepsonar-assets-cas-g${normalized.slice(0, 32)}`;
}

export function isSharedAssetsCasVolumeName(name: string): boolean {
  return CAS_VOLUME_NAME_RE.test(name);
}

/** 判定普通准备输入是否具备启用不可变 CAS 只读卷的全部安全前提。 */
export function isEligibleForSharedAssetsCas(input: {
  onDemandEnabled?: boolean;
  casScopeKey?: string;
  files: readonly SharedAssetVolumeFile[];
}): input is {
  onDemandEnabled?: false;
  casScopeKey: string;
  files: SharedAssetsCasFileInput[];
} {
  if (input.onDemandEnabled === true) return false;
  if (typeof input.casScopeKey !== "string" || !input.casScopeKey.trim()) return false;
  if (input.files.length === 0) return false;
  for (const file of input.files) {
    if (typeof file.sha256 !== "string" || !SHA256_RE.test(file.sha256.trim().toLowerCase())) return false;
    if (typeof file.byteLength !== "number" || !Number.isSafeInteger(file.byteLength) || file.byteLength < 0) {
      return false;
    }
  }
  return true;
}

/** 计算 CAS 共享资产卷使用的项目/Finding 隔离作用域 SHA-256 哈希。 */
export function computeSharedAssetsCasScopeHash(scopeKey: string): string {
  return sha256Hex(assertSafeScopeKey(scopeKey));
}

/**
 * 计算不可变只读共享资产集合的内容寻址摘要。
 * 摘要绑定：协议版本 + 租户/项目 scopeHash + catalog.json 确定字节摘要 + 排序后的文件清单。
 */
export function computeSharedAssetsCasDigest(input: {
  scopeKey: string;
  files: readonly SharedAssetsCasFileInput[];
  catalog: unknown;
}): SharedAssetsCasDigestResult {
  const scopeKey = assertSafeScopeKey(input.scopeKey);
  if (input.files.length === 0) {
    throw new Error("shared_assets_cas_empty_files: CAS 只读共享资产卷不允许空文件集合");
  }

  const normalizedFiles = input.files.map((file) => {
    const relativePath = assertSafeOnDemandAssetRelativePath(file.relativePath);
    const rootSegment = relativePath.split("/")[0] ?? "";
    if (CAS_RESERVED_ROOT_SEGMENTS.has(rootSegment)) {
      throw new Error(`shared_assets_cas_reserved_root: 相对路径 ${relativePath} 不允许使用保留根目录 ${rootSegment}`);
    }
    const sha256 = file.sha256.trim().toLowerCase();
    if (!SHA256_RE.test(sha256)) {
      throw new Error(`shared_assets_cas_invalid_sha256: 文件 ${relativePath} 缺少有效的 64 位小写 SHA-256`);
    }
    if (!Number.isSafeInteger(file.byteLength) || file.byteLength < 0) {
      throw new Error(`shared_assets_cas_invalid_bytes: 文件 ${relativePath} 字节数非法`);
    }
    if (!file.sourcePath || CONTROL_CHAR_RE.test(file.sourcePath)) {
      throw new Error(`shared_assets_cas_invalid_source: 文件 ${relativePath} 缺少有效源路径`);
    }
    return {
      sourcePath: file.sourcePath,
      relativePath,
      sha256,
      byteLength: file.byteLength,
    };
  });

  const seenPaths = new Set<string>();
  for (const file of normalizedFiles) {
    if (seenPaths.has(file.relativePath)) {
      throw new Error(`shared_assets_cas_duplicate_path: 共享资产清单包含重复相对路径 ${file.relativePath}`);
    }
    seenPaths.add(file.relativePath);
  }
  assertSharedAssetManifestPaths(normalizedFiles.map((file) => file.relativePath));
  normalizedFiles.sort((a, b) => compareCodePoint(a.relativePath, b.relativePath));

  const scopeHash = computeSharedAssetsCasScopeHash(scopeKey);
  const catalogJson = `${JSON.stringify(canonicalizeJsonValue(input.catalog), null, 2)}\n`;
  const catalogSha256 = sha256Hex(catalogJson);
  const digestPayload = JSON.stringify({
    schema: SHARED_ASSETS_CAS_SCHEMA,
    scope_hash: scopeHash,
    catalog_sha256: catalogSha256,
    files: normalizedFiles.map((file) => ({
      path: file.relativePath,
      sha256: file.sha256,
      bytes: file.byteLength,
    })),
  });
  const digest = sha256Hex(digestPayload);
  return {
    digest,
    scopeHash,
    catalogSha256,
    catalogJson,
    volumeName: sharedAssetsCasVolumeName(digest),
    files: normalizedFiles,
  };
}

function labelsRecord(labels: unknown): Record<string, string> | null {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function assertSharedAssetsCasVolumeOwnership(
  inspected: DockerVolumeInspection,
  expected: {
    volumeName: string;
    digest?: string;
    scopeHash?: string;
    catalogSha256?: string;
    fileCount?: number;
  },
): ManagedSharedAssetsCasVolume {
  const labels = labelsRecord(inspected.Labels);
  if (
    inspected.Name !== expected.volumeName
    || inspected.Driver !== "local"
    || inspected.Scope !== "local"
    || !CAS_VOLUME_NAME_RE.test(expected.volumeName)
    || !labels
    || labels[SHARED_ASSETS_CAS_VOLUME_LABEL] !== "true"
    || labels[SHARED_ASSETS_CAS_SCHEMA_LABEL] !== SHARED_ASSETS_CAS_SCHEMA
  ) {
    throw new Error(`shared_assets_cas_ownership_mismatch: 卷 ${expected.volumeName} 不是本地调度器受管 CAS 共享资产卷`);
  }
  const digest = labels[SHARED_ASSETS_CAS_DIGEST_LABEL] ?? "";
  const scopeHash = labels[SHARED_ASSETS_CAS_SCOPE_HASH_LABEL] ?? "";
  const catalogSha256 = labels[SHARED_ASSETS_CAS_CATALOG_SHA_LABEL] ?? "";
  const fileCount = Number(labels[SHARED_ASSETS_CAS_FILE_COUNT_LABEL] ?? "");
  if (
    !SHA256_RE.test(digest)
    || sharedAssetsCasVolumeName(digest) !== expected.volumeName
    || !SHA256_RE.test(scopeHash)
    || !SHA256_RE.test(catalogSha256)
    || !Number.isSafeInteger(fileCount)
    || fileCount <= 0
  ) {
    throw new Error(`shared_assets_cas_labels_invalid: CAS 卷 ${expected.volumeName} 归属标签不完整或已损坏`);
  }
  if (expected.digest && digest !== expected.digest) {
    throw new Error(`shared_assets_cas_digest_mismatch: CAS 卷 ${expected.volumeName} 摘要与期望不一致`);
  }
  if (expected.scopeHash && scopeHash !== expected.scopeHash) {
    throw new Error(`shared_assets_cas_scope_mismatch: CAS 卷 ${expected.volumeName} 作用域与当前项目不匹配`);
  }
  if (expected.catalogSha256 && catalogSha256 !== expected.catalogSha256) {
    throw new Error(`shared_assets_cas_catalog_mismatch: CAS 卷 ${expected.volumeName} 目录摘要与期望不一致`);
  }
  if (expected.fileCount !== undefined && fileCount !== expected.fileCount) {
    throw new Error(`shared_assets_cas_count_mismatch: CAS 卷 ${expected.volumeName} 文件数与期望不一致`);
  }
  return {
    volumeName: expected.volumeName,
    digest,
    scopeHash,
    catalogSha256,
    fileCount,
    ...(typeof inspected.CreatedAt === "string" && inspected.CreatedAt ? { createdAt: inspected.CreatedAt } : {}),
  };
}

async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("shared_assets_cas_short_write: 写入 CAS 暂存文件返回 0 字节");
    }
    offset += bytesWritten;
  }
}

async function ensurePublishedSubdirsMode(publishedRoot: string, relativeFilePath: string): Promise<void> {
  const segments = relativeFilePath.split("/").slice(0, -1);
  let current = publishedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    await mkdir(current, { recursive: true, mode: 0o755 });
    if (process.platform !== "win32") {
      await chmod(current, 0o755);
    }
  }
}

/**
 * 防符号链接跟随与 TOCTOU 的安全拷贝校验：
 * - `lstat` 拒绝符号链接与非普通文件；
 * - `open(O_RDONLY | O_NOFOLLOW)` 后立即 `fstat` 复核普通文件；
 * - 使用 64 KiB 缓冲循环 `read` + `writeAll` 处理短写并流式校验精确字节长度与 SHA-256；
 * - 显式 `chmod` 覆盖严格宿主 `umask`，确保非 root 沙箱对 `published/` 只读可访问。
 */
async function copyAndVerifyRegularFile(
  sourcePath: string,
  publishedRoot: string,
  relativePath: string,
  expectedSha256: string,
  expectedByteLength: number,
): Promise<void> {
  const sourceStats = await lstat(sourcePath);
  if (sourceStats.isSymbolicLink() || !sourceStats.isFile()) {
    throw new Error("shared_assets_cas_source_not_file: 源文件必须是常规文件，严禁符号链接或目录");
  }
  await ensurePublishedSubdirsMode(publishedRoot, relativePath);
  const targetPath = path.join(publishedRoot, ...relativePath.split("/"));

  let sourceHandle: FileHandle | undefined;
  let outHandle: FileHandle | undefined;
  try {
    sourceHandle = await open(sourcePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const openedStats = await sourceHandle.stat();
    if (!openedStats.isFile()) {
      throw new Error("shared_assets_cas_source_not_file: 打开后的源文件描述符不是常规文件");
    }
    outHandle = await open(targetPath, "wx", 0o444);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      bytes += bytesRead;
      if (bytes > expectedByteLength) {
        throw new Error("shared_assets_cas_source_size_mismatch: 源文件字节数超出声明上限");
      }
      const chunk = buffer.subarray(0, bytesRead);
      await writeAll(outHandle, chunk);
      hash.update(chunk);
    }
    const actualSha = hash.digest("hex");
    if (bytes !== expectedByteLength || actualSha !== expectedSha256) {
      throw new Error(
        `shared_assets_cas_source_digest_mismatch: 源文件内容与冻结摘要不一致（bytes=${bytes}/${expectedByteLength}）`,
      );
    }
    await outHandle.sync();
    if (process.platform !== "win32") {
      await outHandle.chmod(0o444);
    }
  } finally {
    if (outHandle) await outHandle.close();
    if (sourceHandle) await sourceHandle.close();
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * 构造只读 helper 完整性校验脚本：
 * 1. 验证 `/assets/published` 与 `/assets/host-meta` 为真实目录（非软链），且 `published/` 下不含 `staging` / `host-meta` / `.staging`（含悬空软链）；
 * 2. 验证 `/assets/published/catalog.json` 为真实常规文件、字节数一致且 `sha256sum` 与冻结 `catalogSha256` 一致；
 * 3. 验证 `/assets/host-meta/cas-ready.json` 为真实常规文件并原样输出到 stdout 供宿主做完整字段比对；
 * 4. 对每个目标只读文件逐层验证所有中间祖先目录为真实目录（非软链），并验证末级常规文件字节数与 `sha256sum` 精确匹配。
 */
export function buildCasReadonlyVerifyScript(spec: SharedAssetsCasDigestResult): string {
  const catalogPath = `/assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/catalog.json`;
  const lines: string[] = [
    "set -eu",
    `test -d /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR} && test ! -L /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}`,
    `test -d /assets/${SHARED_ASSETS_HOST_META_SUBDIR} && test ! -L /assets/${SHARED_ASSETS_HOST_META_SUBDIR}`,
    `test ! -e /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/staging && test ! -L /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/staging`,
    `test ! -e /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/${SHARED_ASSETS_HOST_META_SUBDIR} && test ! -L /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/${SHARED_ASSETS_HOST_META_SUBDIR}`,
    `test ! -e /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/.staging && test ! -L /assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/.staging`,
    `test -f ${shellSingleQuote(catalogPath)} && test ! -L ${shellSingleQuote(catalogPath)}`,
    `test "$(wc -c < ${shellSingleQuote(catalogPath)} | tr -d '[:space:]')" = '${Buffer.byteLength(spec.catalogJson, "utf8")}'`,
    `cat_sha=$(sha256sum ${shellSingleQuote(catalogPath)}); test "\${cat_sha%% *}" = '${spec.catalogSha256}'`,
    `test -f /assets/${SHARED_ASSETS_HOST_META_SUBDIR}/${SHARED_ASSETS_CAS_READY_FILE} && test ! -L /assets/${SHARED_ASSETS_HOST_META_SUBDIR}/${SHARED_ASSETS_CAS_READY_FILE}`,
  ];
  const checkedAncestors = new Set<string>();
  for (const file of spec.files) {
    const segments = file.relativePath.split("/");
    let dirAcc = `/assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}`;
    for (let i = 0; i < segments.length - 1; i += 1) {
      dirAcc = `${dirAcc}/${segments[i]}`;
      if (checkedAncestors.has(dirAcc)) continue;
      checkedAncestors.add(dirAcc);
      const qDir = shellSingleQuote(dirAcc);
      lines.push(`test -d ${qDir} && test ! -L ${qDir}`);
    }
    const guestPath = `/assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/${file.relativePath}`;
    const quoted = shellSingleQuote(guestPath);
    lines.push(`test -f ${quoted} && test ! -L ${quoted}`);
    lines.push(`test "$(wc -c < ${quoted} | tr -d '[:space:]')" = '${file.byteLength}'`);
    lines.push(`f_sha=$(sha256sum ${quoted}); test "\${f_sha%% *}" = '${file.sha256}'`);
  }
  lines.push(`cat /assets/${SHARED_ASSETS_HOST_META_SUBDIR}/${SHARED_ASSETS_CAS_READY_FILE}`);
  return lines.join("\n");
}

function isCasReadyManifestValid(rawText: string, expected: SharedAssetsCasDigestResult): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const manifest = parsed as Partial<CasReadyManifest>;
  if (
    manifest.schema !== SHARED_ASSETS_CAS_SCHEMA
    || manifest.digest !== expected.digest
    || manifest.scope_hash !== expected.scopeHash
    || manifest.catalog_sha256 !== expected.catalogSha256
    || manifest.file_count !== expected.files.length
    || !Array.isArray(manifest.files)
    || manifest.files.length !== expected.files.length
  ) {
    return false;
  }
  for (let i = 0; i < expected.files.length; i += 1) {
    const actual = manifest.files[i];
    const want = expected.files[i]!;
    if (
      !actual
      || actual.path !== want.relativePath
      || actual.sha256 !== want.sha256
      || actual.bytes !== want.byteLength
    ) {
      return false;
    }
  }
  return true;
}

export class NoopSharedAssetsCasVolumeManager implements SharedAssetsCasVolumeManager {
  async ensure(input: EnsureSharedAssetsCasVolumeInput): Promise<EnsureSharedAssetsCasVolumeResult> {
    const spec = computeSharedAssetsCasDigest(input);
    return {
      volumeName: spec.volumeName,
      digest: spec.digest,
      scopeHash: spec.scopeHash,
      reused: false,
      verifiedViaHelper: false,
    };
  }
  async listManaged(): Promise<ManagedSharedAssetsCasVolume[]> {
    return [];
  }
  async removeVolume(): Promise<void> {}
}

/**
 * 不可变只读共享资产内容寻址（CAS）卷管理器：
 * - 仅适用于 `onDemandEnabled !== true` 且带显式 `scopeKey` 的确定性只读共享资产集合；
 * - 进程内命中已验证卷时仅执行 1 次轻量 `docker volume inspect`（0 busybox 容器、0 拷贝）；
 * - 进程重启后冷发现已有卷时执行 1 次只读 helper 完整性校验，防止复挂崩溃半成品卷；
 * - 同一 CAS 卷的并发请求合并单飞，避免重复创建/竞争删卷。
 */
export class DockerSharedAssetsCasVolumeManager implements SharedAssetsCasVolumeManager {
  private readonly verifiedVolumes = new Map<string, ManagedSharedAssetsCasVolume>();
  private readonly inFlight = new Map<string, Promise<EnsureSharedAssetsCasVolumeResult>>();

  constructor(
    private readonly helperImage: string,
    private readonly executeDocker: DockerCommand = defaultDocker,
    private readonly wait: Sleep = defaultSleep,
    private readonly executeCopy: DockerCommand = defaultDockerCopy,
  ) {
    if (!IMMUTABLE_OCI_REF_RE.test(helperImage)) {
      throw new Error("CAS 共享资产 helper 镜像必须是带小写 sha256 digest 的不可变 OCI 引用");
    }
  }

  async ensure(input: EnsureSharedAssetsCasVolumeInput): Promise<EnsureSharedAssetsCasVolumeResult> {
    const spec = computeSharedAssetsCasDigest(input);
    if (input.reserveCasVolume) await input.reserveCasVolume(spec.volumeName);
    await input.assertCurrent?.();

    const cached = this.verifiedVolumes.get(spec.volumeName);
    if (
      cached
      && cached.digest === spec.digest
      && cached.scopeHash === spec.scopeHash
      && cached.catalogSha256 === spec.catalogSha256
      && cached.fileCount === spec.files.length
    ) {
      const inspected = await this.inspectVolume(spec.volumeName);
      if (inspected) {
        assertSharedAssetsCasVolumeOwnership(inspected, {
          volumeName: spec.volumeName,
          digest: spec.digest,
          scopeHash: spec.scopeHash,
          catalogSha256: spec.catalogSha256,
          fileCount: spec.files.length,
        });
        await input.assertCurrent?.();
        return {
          volumeName: spec.volumeName,
          digest: spec.digest,
          scopeHash: spec.scopeHash,
          reused: true,
          verifiedViaHelper: false,
        };
      }
      this.verifiedVolumes.delete(spec.volumeName);
    }

    const existingPromise = this.inFlight.get(spec.volumeName);
    if (existingPromise) {
      const joined = await existingPromise;
      await input.assertCurrent?.();
      return {
        volumeName: joined.volumeName,
        digest: joined.digest,
        scopeHash: joined.scopeHash,
        reused: true,
        verifiedViaHelper: false,
      };
    }

    const task = this.ensureSingleFlight(spec, input.onProgress).finally(() => {
      if (this.inFlight.get(spec.volumeName) === task) {
        this.inFlight.delete(spec.volumeName);
      }
    });
    this.inFlight.set(spec.volumeName, task);
    const outcome = await task;
    await input.assertCurrent?.();
    return outcome;
  }

  private async ensureSingleFlight(
    spec: SharedAssetsCasDigestResult,
    onProgress?: (phase: "copy_started" | "copy_completed") => void,
  ): Promise<EnsureSharedAssetsCasVolumeResult> {
    const existing = await this.inspectVolume(spec.volumeName);
    if (existing) {
      const owned = assertSharedAssetsCasVolumeOwnership(existing, {
        volumeName: spec.volumeName,
        digest: spec.digest,
        scopeHash: spec.scopeHash,
        catalogSha256: spec.catalogSha256,
        fileCount: spec.files.length,
      });
      const intact = await this.verifyExistingVolumeIntegrity(spec);
      if (intact) {
        this.verifiedVolumes.set(spec.volumeName, owned);
        return {
          volumeName: spec.volumeName,
          digest: spec.digest,
          scopeHash: spec.scopeHash,
          reused: true,
          verifiedViaHelper: true,
        };
      }
      // 崩溃遗留的半成品 CAS 卷：每次删前重新校验完整归属与摘要标签后移除再重建，绝不复挂或误删外部卷。
      await this.removeOwnedVolumeWithRetry(spec.volumeName, {
        expected: {
          digest: spec.digest,
          scopeHash: spec.scopeHash,
          catalogSha256: spec.catalogSha256,
          fileCount: spec.files.length,
        },
      });
    }

    await this.materializeVolume(spec, onProgress);
    const verified: ManagedSharedAssetsCasVolume = {
      volumeName: spec.volumeName,
      digest: spec.digest,
      scopeHash: spec.scopeHash,
      catalogSha256: spec.catalogSha256,
      fileCount: spec.files.length,
    };
    this.verifiedVolumes.set(spec.volumeName, verified);
    return {
      volumeName: spec.volumeName,
      digest: spec.digest,
      scopeHash: spec.scopeHash,
      reused: false,
      verifiedViaHelper: false,
    };
  }

  private async verifyExistingVolumeIntegrity(spec: SharedAssetsCasDigestResult): Promise<boolean> {
    await this.executeDocker("image", "inspect", this.helperImage);
    const verifyName = `deepsonar-assets-cas-verify-${spec.digest.slice(0, 12)}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const script = buildCasReadonlyVerifyScript(spec);
    try {
      const stdout = await this.executeDocker(
        "run", "--rm", "--pull=never", "--name", verifyName,
        "--network", "none",
        "--cap-drop", "ALL",
        "--cap-add", "DAC_READ_SEARCH",
        "--security-opt", "no-new-privileges",
        "--read-only",
        "-v", `${spec.volumeName}:/assets:ro`,
        "--entrypoint", "/bin/sh",
        this.helperImage, "-c", script,
      );
      return isCasReadyManifestValid(stdout, spec);
    } catch (error) {
      if (isDockerCommandTimeout(error) || isExternalSignalTermination(error)) throw error;
      return false;
    }
  }

  private async materializeVolume(
    spec: SharedAssetsCasDigestResult,
    onProgress?: (phase: "copy_started" | "copy_completed") => void,
  ): Promise<void> {
    try {
      await this.materializeVolumeOnce(spec, onProgress);
    } catch (error) {
      if (!isRetryableCopyTimeoutError(error)) throw error;
      await this.wait(SHARED_ASSETS_COPY_RETRY_BACKOFF_MS);
      await this.materializeVolumeOnce(spec, onProgress);
    }
  }

  private async materializeVolumeOnce(
    spec: SharedAssetsCasDigestResult,
    onProgress?: (phase: "copy_started" | "copy_completed") => void,
  ): Promise<void> {
    await this.executeDocker("image", "inspect", this.helperImage);
    const writerName = `deepsonar-assets-cas-writer-${spec.digest.slice(0, 12)}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const labels = [
      "--label", `${SHARED_ASSETS_CAS_VOLUME_LABEL}=true`,
      "--label", `${SHARED_ASSETS_CAS_SCHEMA_LABEL}=${SHARED_ASSETS_CAS_SCHEMA}`,
      "--label", `${SHARED_ASSETS_CAS_SCOPE_HASH_LABEL}=${spec.scopeHash}`,
      "--label", `${SHARED_ASSETS_CAS_DIGEST_LABEL}=${spec.digest}`,
      "--label", `${SHARED_ASSETS_CAS_CATALOG_SHA_LABEL}=${spec.catalogSha256}`,
      "--label", `${SHARED_ASSETS_CAS_FILE_COUNT_LABEL}=${spec.files.length}`,
    ];
    const staging = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-cas-"));
    let volumeCleanupRequired = false;
    let writerCleanupRequired = false;
    let primaryFailed = false;
    let primaryError: unknown;
    let cleanupFailed = false;
    let cleanupError: unknown;

    const expectedOwnership = {
      digest: spec.digest,
      scopeHash: spec.scopeHash,
      catalogSha256: spec.catalogSha256,
      fileCount: spec.files.length,
    };

    try {
      const publishedDir = path.join(staging, SHARED_ASSETS_PUBLISHED_SUBDIR);
      const hostMetaDir = path.join(staging, SHARED_ASSETS_HOST_META_SUBDIR);
      await mkdir(publishedDir, { recursive: true, mode: 0o755 });
      await mkdir(hostMetaDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(publishedDir, 0o755);
        await chmod(hostMetaDir, 0o700);
      }

      for (const file of spec.files) {
        await copyAndVerifyRegularFile(file.sourcePath, publishedDir, file.relativePath, file.sha256, file.byteLength);
      }
      const catalogTargetPath = path.join(publishedDir, "catalog.json");
      await writeFile(catalogTargetPath, spec.catalogJson, { flag: "wx", mode: 0o444 });
      if (process.platform !== "win32") {
        await chmod(catalogTargetPath, 0o444);
      }
      const readyManifest: CasReadyManifest = {
        schema: SHARED_ASSETS_CAS_SCHEMA,
        digest: spec.digest,
        scope_hash: spec.scopeHash,
        catalog_sha256: spec.catalogSha256,
        file_count: spec.files.length,
        files: spec.files.map((file) => ({
          path: file.relativePath,
          sha256: file.sha256,
          bytes: file.byteLength,
        })),
      };
      const readyTargetPath = path.join(hostMetaDir, SHARED_ASSETS_CAS_READY_FILE);
      await writeFile(
        readyTargetPath,
        `${JSON.stringify(readyManifest, null, 2)}\n`,
        { flag: "wx", mode: 0o400 },
      );
      if (process.platform !== "win32") {
        await chmod(readyTargetPath, 0o400);
      }

      // 建卷前先检查宿主机是否已存在同名异属卷：docker volume create 对同名卷幂等不改标签，
      // 严禁对非受管外部卷置 volumeCleanupRequired 或尝试删除。
      const preExisting = await this.inspectVolume(spec.volumeName);
      if (preExisting) {
        assertSharedAssetsCasVolumeOwnership(preExisting, { volumeName: spec.volumeName, ...expectedOwnership });
      }
      volumeCleanupRequired = true;
      await this.executeDocker("volume", "create", "--driver", "local", ...labels, spec.volumeName);
      await this.requireOwnedVolume(spec);

      writerCleanupRequired = true;
      await this.executeDocker(
        "create", "--pull=never", "--name", writerName, ...labels,
        "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
        "-v", `${spec.volumeName}:/assets`,
        this.helperImage,
      );
      const writerId = await this.inspectWriterContainer(writerName, spec);
      await this.requireOwnedVolume(spec);

      onProgress?.("copy_started");
      await this.executeCopy("cp", `${staging}${path.sep}.`, `${writerId}:/assets`);
      onProgress?.("copy_completed");
      await this.requireOwnedVolume(spec);
    } catch (error) {
      primaryFailed = true;
      primaryError = error;
    }

    if (writerCleanupRequired) {
      try {
        await this.removeWriterContainer(writerName, spec);
      } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
        volumeCleanupRequired = true;
      }
    }

    if (!primaryFailed && !cleanupFailed) {
      try {
        await this.requireOwnedVolume(spec);
        volumeCleanupRequired = false;
      } catch (error) {
        primaryFailed = true;
        primaryError = error;
      }
    }

    if (volumeCleanupRequired) {
      try {
        await this.removeOwnedVolumeWithRetry(spec.volumeName, {
          expected: expectedOwnership,
          skipIfForeign: primaryFailed,
        });
      } catch (error) {
        if (!cleanupFailed) {
          cleanupFailed = true;
          cleanupError = error;
        }
      }
    }

    try {
      await rm(staging, { recursive: true, force: true });
    } catch (error) {
      if (!cleanupFailed) {
        cleanupFailed = true;
        cleanupError = error;
      }
    }

    if (primaryFailed && cleanupFailed) {
      throw new AggregateError([primaryError, cleanupError], "shared assets CAS volume preparation and cleanup failed", {
        cause: primaryError,
      });
    }
    if (primaryFailed) throw primaryError;
    if (cleanupFailed) throw cleanupError;
  }

  async listManaged(): Promise<ManagedSharedAssetsCasVolume[]> {
    const raw = await this.executeDocker(
      "volume", "ls", "--filter", `label=${SHARED_ASSETS_CAS_VOLUME_LABEL}=true`, "--format", "{{.Name}}",
    );
    const names = raw.split(/\r?\n/).map((line) => line.trim()).filter((name) => CAS_VOLUME_NAME_RE.test(name));
    const managed: ManagedSharedAssetsCasVolume[] = [];
    for (const name of names) {
      const inspected = await this.inspectVolume(name);
      if (!inspected) continue;
      try {
        managed.push(assertSharedAssetsCasVolumeOwnership(inspected, { volumeName: name }));
      } catch {
        // 忽略不满足完整归属标签的同名/异常卷，不纳入受管列表。
      }
    }
    return managed;
  }

  async removeVolume(volumeName: string, assertPermitted?: AssertPermitted): Promise<void> {
    if (!CAS_VOLUME_NAME_RE.test(volumeName)) {
      throw new Error(`shared_assets_cas_invalid_volume_name: 非法 CAS 卷名 ${volumeName}`);
    }
    await this.removeOwnedVolumeWithRetry(volumeName, { assertPermitted });
    this.verifiedVolumes.delete(volumeName);
  }

  private async inspectVolume(volumeName: string): Promise<DockerVolumeInspection | null> {
    try {
      const raw = await this.executeDocker("volume", "inspect", volumeName, "--format", "{{json .}}");
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as DockerVolumeInspection
        : null;
    } catch (error) {
      if (isMissingResourceError(error, "volume", volumeName)) return null;
      throw error;
    }
  }

  private async requireOwnedVolume(spec: SharedAssetsCasDigestResult): Promise<ManagedSharedAssetsCasVolume> {
    const inspected = await this.inspectVolume(spec.volumeName);
    if (!inspected) {
      throw new Error(`shared_assets_cas_volume_missing: CAS 卷 ${spec.volumeName} 意外消失`);
    }
    return assertSharedAssetsCasVolumeOwnership(inspected, {
      volumeName: spec.volumeName,
      digest: spec.digest,
      scopeHash: spec.scopeHash,
      catalogSha256: spec.catalogSha256,
      fileCount: spec.files.length,
    });
  }

  private async inspectWriterContainerOrNull(
    writerName: string,
    spec: SharedAssetsCasDigestResult,
  ): Promise<string | null> {
    let raw: string;
    try {
      raw = await this.executeDocker("container", "inspect", writerName, "--format", "{{json .}}");
    } catch (error) {
      if (isMissingResourceError(error, "container", writerName)) return null;
      throw error;
    }
    const parsed = JSON.parse(raw) as {
      Id?: unknown;
      Name?: unknown;
      Config?: { Labels?: unknown };
      State?: { Running?: unknown };
    };
    const labels = labelsRecord(parsed.Config?.Labels);
    if (
      typeof parsed.Id !== "string"
      || !SHA256_RE.test(parsed.Id.toLowerCase())
      || (parsed.Name !== writerName && parsed.Name !== `/${writerName}`)
      || parsed.State?.Running === true
      || !labels
      || labels[SHARED_ASSETS_CAS_VOLUME_LABEL] !== "true"
      || labels[SHARED_ASSETS_CAS_DIGEST_LABEL] !== spec.digest
      || labels[SHARED_ASSETS_CAS_SCOPE_HASH_LABEL] !== spec.scopeHash
    ) {
      throw new Error(`shared_assets_cas_writer_invalid: 写入容器 ${writerName} 归属或运行状态异常`);
    }
    return parsed.Id;
  }

  private async inspectWriterContainer(writerName: string, spec: SharedAssetsCasDigestResult): Promise<string> {
    const id = await this.inspectWriterContainerOrNull(writerName, spec);
    if (!id) {
      throw new Error(`shared_assets_cas_writer_missing: 写入容器 ${writerName} 意外消失`);
    }
    return id;
  }

  private async removeWriterContainer(writerName: string, spec: SharedAssetsCasDigestResult): Promise<void> {
    // 严格先检容器归属并取不可变 daemon ID 删除，严禁按可变容器名盲删外部或同名替身容器。
    const writerId = await this.inspectWriterContainerOrNull(writerName, spec);
    if (!writerId) return;
    try {
      await this.executeDocker("rm", "-f", writerId);
    } catch (error) {
      if (!isMissingResourceError(error, "container", writerId)) throw error;
    }
  }

  private async removeOwnedVolumeWithRetry(
    volumeName: string,
    options: {
      expected?: {
        digest?: string;
        scopeHash?: string;
        catalogSha256?: string;
        fileCount?: number;
      };
      assertPermitted?: AssertPermitted;
      skipIfForeign?: boolean;
    } = {},
  ): Promise<void> {
    for (let attempt = 1; attempt <= VOLUME_REMOVE_MAX_ATTEMPTS; attempt += 1) {
      // 每次删除尝试前（含 busy 重试后）都必须重新 inspect 核验完整归属标签与删除许可，严禁误删外部/同名替身卷。
      const inspected = await this.inspectVolume(volumeName);
      if (!inspected) return;
      try {
        assertSharedAssetsCasVolumeOwnership(inspected, { volumeName, ...options.expected });
      } catch (ownershipError) {
        if (options.skipIfForeign) return;
        throw ownershipError;
      }
      await options.assertPermitted?.();
      try {
        await this.executeDocker("volume", "rm", volumeName);
        return;
      } catch (error) {
        if (isMissingResourceError(error, "volume", volumeName)) return;
        if (attempt >= VOLUME_REMOVE_MAX_ATTEMPTS) throw error;
        await this.wait(VOLUME_REMOVE_RETRY_BASE_DELAY_MS * attempt);
      }
    }
  }
}
