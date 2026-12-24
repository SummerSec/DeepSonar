import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { isOfficialRuntimeImageKey } from "./runtime-image-manual.js";
import { normalizeToolsManifestSha256 } from "./runtime-image-manifest-hash.js";
import { normalizeRuntimeImageTools, type RuntimeImageToolEntry } from "./runtime-image-tools.js";

const execFileP = promisify(execFile);
const INSPECT_MAX_BYTES = 512 * 1024;
const INSPECT_TIMEOUT_MS = 10_000;
const TOOL_MANIFEST_PATH = "/opt/deepsonar/tool-manifest.json";
const TOOL_MANIFEST_ENTRY_NAME = "tool-manifest.json";
const TOOL_MANIFEST_MAX_BYTES = INSPECT_MAX_BYTES;
const TOOL_MANIFEST_PAX_MAX_BYTES = 64 * 1024;
const TOOL_MANIFEST_TAR_MAX_BYTES = TOOL_MANIFEST_MAX_BYTES + TOOL_MANIFEST_PAX_MAX_BYTES;
const TOOL_MANIFEST_PROBE_TIMEOUT_MS = 20_000;
const CONTAINER_ID_RE = /^[a-z0-9][a-z0-9_.-]{5,127}$/i;
const RUNTIME_IMAGE_CONTRACT = "deepsonar.runtime.contract/v1";
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;

function localImageDigest(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return DIGEST_RE.test(normalized) ? normalized : null;
}

function immutableDigest(value: string): string | null {
  const match = value.trim().match(/@?(sha256:[0-9a-f]{64})$/i);
  return match?.[1]?.toLowerCase() ?? null;
}

function sanitizeRuntimeImageError(value: unknown, maxBytes = 8 * 1024): string {
  let text = value instanceof Error ? value.message : String(value ?? "");
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+)(?::[^\s/@]*)?@/gi, "$1<redacted>@");
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return `${text.slice(0, Math.floor(maxBytes * 0.9))} …[truncated]`;
}

export interface RuntimeImageLocalInspection {
  image_ref: string;
  exists: boolean;
  image_id: string | null;
  repo_digests: string[];
  os: string | null;
  arch: string | null;
  labels: {
    contract: string | null;
    image_key: string | null;
    tool_manifest: string | null;
    tool_manifest_label: "io.deepsonar.tool-manifest" | "io.deepsonar.tools-manifest" | null;
    manual_index: string | null;
    toolset: string | null;
  };
  contract_matches: boolean;
  matches_product: boolean;
  tool_manifest_matches: boolean;
  manual_index_matches: boolean;
  immutable_ref: string | null;
  can_adopt: boolean;
  reasons: string[];
  error: string | null;
}

const TOOLSET_TO_RUNTIME_IMAGE_KEY: Record<string, string> = {
  base: "deepsonar-base",
  audit: "deepsonar-audit",
  "kali-minimal": "deepsonar-kali-minimal",
  "openharmony-test": "deepsonar-openharmony-test",
  "openharmony-audit": "deepsonar-openharmony-audit",
  "openharmony-fuzz": "deepsonar-openharmony-fuzz",
  "chrome-audit": "deepsonar-chrome-audit",
  "chrome-test": "deepsonar-chrome-test",
  "chrome-fuzz": "deepsonar-chrome-fuzz",
  mobile: "deepsonar-mobile",
  reverse: "deepsonar-reverse",
};

function imageRepository(imageRef: string): string | null {
  const value = imageRef.trim().replace(/@sha256:[0-9a-f]{64}$/i, "");
  if (!value) return null;
  const lastSlash = value.lastIndexOf("/");
  const lastColon = value.lastIndexOf(":");
  return (lastColon > lastSlash ? value.slice(0, lastColon) : value).toLowerCase();
}

function localInspectionSkeleton(imageRef: string, reasons: string[], error: string | null): RuntimeImageLocalInspection {
  return {
    image_ref: imageRef,
    exists: false,
    image_id: null,
    repo_digests: [],
    os: null,
    arch: null,
    labels: { contract: null, image_key: null, tool_manifest: null, tool_manifest_label: null, manual_index: null, toolset: null },
    contract_matches: false,
    matches_product: false,
    tool_manifest_matches: false,
    manual_index_matches: false,
    immutable_ref: null,
    can_adopt: false,
    reasons,
    error,
  };
}

/** Read-only Docker label inspection; adoption also requires the canonical manual label for official products. */
export async function inspectLocalRuntimeImage(
  imageRef: string,
  productKey: string,
  knownImageRefs: string[] = [],
): Promise<RuntimeImageLocalInspection> {
  const normalizedRef = imageRef.trim();
  try {
    const result = await execFileP("docker", ["image", "inspect", normalizedRef], {
      shell: false,
      windowsHide: true,
      timeout: INSPECT_TIMEOUT_MS,
      maxBuffer: INSPECT_MAX_BYTES,
    });
    const parsed = JSON.parse(result.stdout) as unknown;
    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!item || typeof item !== "object") throw new Error("docker image inspect returned an invalid shape");
    const raw = item as Record<string, unknown>;
    const config = raw.Config && typeof raw.Config === "object" ? raw.Config as Record<string, unknown> : {};
    const rawLabels = config.Labels && typeof config.Labels === "object" ? config.Labels as Record<string, unknown> : {};
    const labels = Object.fromEntries(Object.entries(rawLabels).filter(([, value]) => typeof value === "string")) as Record<string, string>;
    const imageId = typeof raw.Id === "string" && localImageDigest(raw.Id) ? raw.Id.toLowerCase() : null;
    const repoDigests = Array.isArray(raw.RepoDigests)
      ? raw.RepoDigests.filter((value): value is string => typeof value === "string" && immutableDigest(value) !== null)
      : [];
    const contract = labels["io.deepsonar.contract"] ?? null;
    const explicitImageKey = labels["io.deepsonar.image-key"] ?? null;
    const toolset = labels["io.deepsonar.toolset"] ?? null;
    const toolManifestLabel = labels["io.deepsonar.tool-manifest"] !== undefined
      ? "io.deepsonar.tool-manifest"
      : labels["io.deepsonar.tools-manifest"] !== undefined ? "io.deepsonar.tools-manifest" : null;
    const toolManifest = toolManifestLabel ? labels[toolManifestLabel] ?? null : null;
    const manualIndex = labels["io.deepsonar.manuals"] ?? null;
    const compatibleImageKey = explicitImageKey ?? (toolset ? TOOLSET_TO_RUNTIME_IMAGE_KEY[toolset] ?? null : null);
    const knownRepositories = knownImageRefs.map(imageRepository).filter((value): value is string => Boolean(value));
    const matchingRepoDigest = repoDigests.find((value) => {
      const repository = imageRepository(value);
      return repository !== null && knownRepositories.includes(repository);
    }) ?? null;
    const immutableRef = matchingRepoDigest ?? imageId;
    const reasons: string[] = [];
    const contractMatches = contract === RUNTIME_IMAGE_CONTRACT;
    const matchesProduct = compatibleImageKey === productKey;
    const toolManifestMatches = toolManifest === "/opt/deepsonar/tool-manifest.json";
    const manualIndexMatches = manualIndex === "/opt/deepsonar/manuals/index.json";
    const manualRequired = isOfficialRuntimeImageKey(productKey);
    if (!contractMatches) reasons.push("contract_mismatch");
    if (!matchesProduct) reasons.push(explicitImageKey ? "image_key_mismatch" : toolset ? "toolset_mismatch" : "image_key_and_toolset_missing");
    if (!toolManifestMatches) reasons.push("tool_manifest_mismatch");
    if (manualRequired && !manualIndexMatches) reasons.push("manual_index_mismatch");
    if (!matchingRepoDigest && !imageId) reasons.push("immutable_ref_unavailable");
    if (!explicitImageKey && compatibleImageKey === productKey) reasons.push("legacy_toolset_label_accepted");
    const canAdopt = Boolean(imageId && immutableRef && contractMatches && matchesProduct && toolManifestMatches && (!manualRequired || manualIndexMatches));
    if (canAdopt) reasons.push("ready_for_adoption");
    return {
      image_ref: normalizedRef,
      exists: true,
      image_id: imageId,
      repo_digests: repoDigests,
      os: typeof raw.Os === "string" ? raw.Os : null,
      arch: typeof raw.Architecture === "string" ? raw.Architecture : null,
      labels: {
        contract,
        image_key: explicitImageKey,
        tool_manifest: toolManifest,
        tool_manifest_label: toolManifestLabel,
        manual_index: manualIndex,
        toolset,
      },
      contract_matches: contractMatches,
      matches_product: matchesProduct,
      tool_manifest_matches: toolManifestMatches,
      manual_index_matches: manualIndexMatches,
      immutable_ref: immutableRef,
      can_adopt: canAdopt,
      reasons,
      error: null,
    };
  } catch (error) {
    const rawError = error as { stderr?: unknown };
    const detail = sanitizeRuntimeImageError(rawError.stderr || error);
    const notFound = /no such (image|object)|unable to find image|not found/i.test(detail);
    return localInspectionSkeleton(normalizedRef, [notFound ? "image_not_found" : "docker_inspect_failed"], detail || "docker image inspect failed");
  }
}

export interface LocalRuntimeImageToolsManifestProbe {
  tools: RuntimeImageToolEntry[];
  tools_manifest_sha256: string | null;
  error: string | null;
}

export interface LocalToolManifestDockerRunner {
  createContainer(imageRef: string): Promise<string>;
  copyToolManifestTar(containerId: string, maxBytes: number): Promise<Buffer>;
  removeContainer(containerId: string): Promise<void>;
}

function isZeroTarBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  const sliceEnd = end === -1 || end > offset + length ? offset + length : end;
  return buf.subarray(offset, sliceEnd).toString("utf8");
}

function parseTarOctal(buf: Buffer, offset: number, length: number, allowEmpty: boolean): number {
  if ((buf[offset]! & 0x80) !== 0) {
    throw new Error("unsupported binary tar field");
  }
  const raw = readTarString(buf, offset, length).trim();
  if (!raw) {
    if (allowEmpty) return 0;
    throw new Error("missing tar octal field");
  }
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error("invalid tar octal field");
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("tar octal field out of range");
  }
  return value;
}

function verifyTarHeaderChecksum(buf: Buffer, offset: number): void {
  const expected = parseTarOctal(buf, offset + 148, 8, false);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : buf[offset + i]!;
  }
  if (sum !== expected) {
    throw new Error("invalid tar header checksum");
  }
}

function parsePaxHeader(payload: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {};
  let offset = 0;
  while (offset < payload.length) {
    const spaceIdx = payload.indexOf(0x20, offset);
    if (spaceIdx <= offset) throw new Error("invalid pax header record");
    const lengthStr = payload.subarray(offset, spaceIdx).toString("ascii");
    if (!/^\d+$/.test(lengthStr)) throw new Error("invalid pax header length");
    const recordLen = Number.parseInt(lengthStr, 10);
    if (!Number.isSafeInteger(recordLen) || recordLen <= spaceIdx - offset + 1 || offset + recordLen > payload.length) {
      throw new Error("pax header record out of bounds");
    }
    if (payload[offset + recordLen - 1] !== 0x0a) {
      throw new Error("unterminated pax header record");
    }
    const body = payload.subarray(spaceIdx + 1, offset + recordLen - 1).toString("utf8");
    const eqIdx = body.indexOf("=");
    if (eqIdx > 0) {
      const key = body.slice(0, eqIdx);
      const value = body.slice(eqIdx + 1);
      if (key === "path") {
        result.path = value;
      } else if (key === "size") {
        if (!/^\d+$/.test(value)) throw new Error("invalid pax size");
        const parsedSize = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) throw new Error("pax size out of range");
        result.size = parsedSize;
      }
    }
    offset += recordLen;
  }
  return result;
}

/**
 * 从 `docker cp <container>:/opt/deepsonar/tool-manifest.json -` 返回的 POSIX/PAX tar 流中，
 * 有界提取唯一目标常规文件字节，严格拒绝符号链接、硬链接、目录、设备、多文件夹带与超限文件。
 */
export function extractSingleRegularFileFromTar(
  tarBytes: Buffer,
  expectedEntryName = TOOL_MANIFEST_ENTRY_NAME,
  maxFileBytes = TOOL_MANIFEST_MAX_BYTES,
): Buffer {
  if (tarBytes.length < 512) {
    throw new Error("invalid tar archive: truncated header");
  }
  let offset = 0;
  let extracted: Buffer | null = null;
  let paxNext: { path?: string; size?: number } | null = null;

  while (offset + 512 <= tarBytes.length) {
    if (isZeroTarBlock(tarBytes, offset)) break;
    verifyTarHeaderChecksum(tarBytes, offset);

    const headerName = readTarString(tarBytes, offset, 100);
    const headerPrefix = readTarString(tarBytes, offset + 345, 155);
    const headerPath = headerPrefix ? `${headerPrefix}/${headerName}` : headerName;
    const typeFlag = String.fromCharCode(tarBytes[offset + 156]!);
    const headerSize = parseTarOctal(tarBytes, offset + 124, 12, true);
    const entrySize = paxNext?.size !== undefined ? paxNext.size : headerSize;
    const entryPath = paxNext?.path ?? headerPath;

    if (!Number.isSafeInteger(entrySize) || entrySize < 0) {
      throw new Error("invalid tar entry size");
    }
    const dataStart = offset + 512;
    const paddedSize = Math.ceil(entrySize / 512) * 512;

    if (typeFlag === "x" || typeFlag === "g") {
      if (entrySize > TOOL_MANIFEST_PAX_MAX_BYTES) {
        throw new Error("tool-manifest pax header exceeds size limit");
      }
      if (dataStart + entrySize > tarBytes.length) {
        throw new Error("truncated pax header in tar archive");
      }
      if (typeFlag === "x") {
        paxNext = parsePaxHeader(tarBytes.subarray(dataStart, dataStart + entrySize));
      }
      offset = dataStart + paddedSize;
      continue;
    }

    paxNext = null;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error("tool-manifest symlink or hardlink is forbidden");
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error("tool-manifest must be a regular file");
    }
    if (entrySize > maxFileBytes) {
      throw new Error("tool-manifest exceeds size limit");
    }
    if (dataStart + entrySize > tarBytes.length) {
      throw new Error("truncated tool-manifest tar archive");
    }

    const normalizedPath = entryPath.replace(/^(?:\.\/)+/, "");
    if (normalizedPath !== expectedEntryName) {
      throw new Error("unexpected tar entry path");
    }
    if (extracted !== null) {
      throw new Error("unexpected multiple files in tool-manifest tar archive");
    }
    extracted = Buffer.from(tarBytes.subarray(dataStart, dataStart + entrySize));
    offset = dataStart + paddedSize;
  }

  if (extracted === null) {
    throw new Error("tool-manifest entry missing from tar archive");
  }
  return extracted;
}

function defaultLocalToolManifestDockerRunner(): LocalToolManifestDockerRunner {
  return {
    async createContainer(imageRef: string): Promise<string> {
      const result = await execFileP(
        "docker",
        ["create", "--pull=never", "--entrypoint", "/", "--", imageRef],
        {
          shell: false,
          windowsHide: true,
          timeout: INSPECT_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
        },
      );
      return String(result.stdout ?? "").trim();
    },

    copyToolManifestTar(containerId: string, maxBytes: number): Promise<Buffer> {
      return new Promise((resolve, reject) => {
        const child = spawn("docker", ["cp", `${containerId}:${TOOL_MANIFEST_PATH}`, "-"], {
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let failureReason: Error | null = null;

        const finish = (error: Error | null, output?: Buffer): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(output ?? Buffer.alloc(0));
        };

        const timer = setTimeout(() => {
          failureReason = new Error("docker cp tool-manifest timed out");
          child.stdout.destroy();
          child.kill("SIGKILL");
        }, TOOL_MANIFEST_PROBE_TIMEOUT_MS);

        child.stdout.on("data", (chunk: Buffer) => {
          if (failureReason) return;
          stdoutBytes += chunk.length;
          if (stdoutBytes > maxBytes) {
            failureReason = new Error("tool-manifest tar stream exceeds size limit");
            child.stdout.destroy();
            child.kill("SIGKILL");
            return;
          }
          stdoutChunks.push(chunk);
        });

        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes >= 16 * 1024) return;
          const remaining = 16 * 1024 - stderrBytes;
          const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        });

        child.on("error", (error) => {
          finish(failureReason ?? error);
        });

        child.on("close", (code, signal) => {
          if (failureReason) {
            finish(failureReason);
            return;
          }
          if (code !== 0) {
            const stderrText = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
            finish(new Error(stderrText || `docker cp failed (code=${String(code)}, signal=${String(signal)})`));
            return;
          }
          finish(null, Buffer.concat(stdoutChunks, stdoutBytes));
        });
      });
    },

    async removeContainer(containerId: string): Promise<void> {
      await execFileP(
        "docker",
        ["rm", "-f", containerId],
        {
          shell: false,
          windowsHide: true,
          timeout: INSPECT_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
        },
      );
    },
  };
}

/**
 * 零进程执行只读提取本地镜像中的 `/opt/deepsonar/tool-manifest.json`：
 * 1. `docker create --pull=never --entrypoint / -- <imageRef>` 创建未启动容器（绝不执行镜像内任何二进制）；
 * 2. `docker cp <container>:/opt/deepsonar/tool-manifest.json -` 有界读取 tar 流并仅提取常规文件，拒绝符号链接/超大文件；
 * 3. `finally` 必执行 `docker rm -f <container>` 清理临时容器；
 * 4. 以实际读取字节的 `fileSha` 为唯一权威 `tools_manifest_sha256`；若 JSON 存在自声明 `sha256`，
 *    必须与移除 `sha256` 字段后的规范主体摘要严格一致（否则 fail closed 拒绝，绝不采信未经核验的自声明摘要）。
 */
export async function probeLocalRuntimeImageTools(
  imageRef: string,
  runner: LocalToolManifestDockerRunner = defaultLocalToolManifestDockerRunner(),
): Promise<LocalRuntimeImageToolsManifestProbe> {
  const normalizedRef = imageRef.trim();
  if (!normalizedRef) return { tools: [], tools_manifest_sha256: null, error: "missing image ref" };
  let containerId: string | null = null;
  try {
    const createdId = (await runner.createContainer(normalizedRef)).trim();
    if (!CONTAINER_ID_RE.test(createdId)) {
      return { tools: [], tools_manifest_sha256: null, error: "invalid container id from docker create" };
    }
    containerId = createdId;
    const tarBytes = await runner.copyToolManifestTar(containerId, TOOL_MANIFEST_TAR_MAX_BYTES);
    const bytes = extractSingleRegularFileFromTar(tarBytes, TOOL_MANIFEST_ENTRY_NAME, TOOL_MANIFEST_MAX_BYTES);
    if (bytes.length === 0) return { tools: [], tools_manifest_sha256: null, error: "empty tool-manifest.json" };

    const fileSha = createHash("sha256").update(bytes).digest("hex");
    const parsedUnknown: unknown = JSON.parse(bytes.toString("utf8"));
    if (!parsedUnknown || typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
      return { tools: [], tools_manifest_sha256: null, error: "invalid tool-manifest.json structure" };
    }
    const parsed = parsedUnknown as Record<string, unknown>;
    if (parsed.sha256 !== undefined) {
      const embeddedSha = typeof parsed.sha256 === "string" ? normalizeToolsManifestSha256(parsed.sha256) : null;
      if (!embeddedSha) {
        return { tools: [], tools_manifest_sha256: null, error: "invalid embedded tool-manifest sha256" };
      }
      const bodyWithoutSha = { ...parsed };
      delete bodyWithoutSha.sha256;
      const expectedBodySha = createHash("sha256").update(JSON.stringify(bodyWithoutSha)).digest("hex");
      if (embeddedSha !== expectedBodySha) {
        return { tools: [], tools_manifest_sha256: null, error: "tool-manifest embedded sha256 mismatch" };
      }
    }
    return {
      tools: normalizeRuntimeImageTools(parsed.tools),
      tools_manifest_sha256: fileSha,
      error: null,
    };
  } catch (error) {
    const rawError = error as { stderr?: unknown };
    const detail = sanitizeRuntimeImageError(rawError.stderr || error);
    return {
      tools: [],
      tools_manifest_sha256: null,
      error: detail || "local tool-manifest probe failed",
    };
  } finally {
    if (containerId) {
      try {
        await runner.removeContainer(containerId);
      } catch {
        console.warn("[runtime-images] local tool-manifest probe container cleanup failed", {
          reason: "docker_rm_failed",
        });
      }
    }
  }
}
