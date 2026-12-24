/**
 * 运行时镜像工具清单（`tool-manifest.json` / `runtime_image_versions.tools_json`）的规范化、
 * 契约校验、入库合并与 Hub 紧凑展示辅助模块。
 */

export interface RuntimeImageToolEntry {
  name: string;
  version: string;
  capabilities?: string[];
  source?: string;
}

export const RUNTIME_IMAGE_TOOLS_MAX_ITEMS = 128;
const TOOL_NAME_MAX_CHARS = 128;
const TOOL_VERSION_MAX_CHARS = 128;
const TOOL_CAPABILITY_MAX_CHARS = 96;
const TOOL_CAPABILITIES_MAX_ITEMS = 24;
const TOOL_SOURCE_MAX_CHARS = 96;
const ALLOWED_REGISTRY_TOOL_KEYS = new Set(["name", "version", "capabilities", "source"]);

/** 过滤仅用于 DSH 运行时内部依赖的子包，保留主 CLI 与面向 Agent 的工具。 */
export function isInternalRuntimeSubpackageName(name: string): boolean {
  return name.startsWith("@deepseek-ai/dsh-");
}

function cleanSingleLine(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars).trim();
}

function normalizeCapabilities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cap = cleanSingleLine(item, TOOL_CAPABILITY_MAX_CHARS);
    if (!cap || seen.has(cap)) continue;
    seen.add(cap);
    out.push(cap);
    if (out.length >= TOOL_CAPABILITIES_MAX_ITEMS) break;
  }
  return out.length > 0 ? out : undefined;
}

function parseStringToolEntry(raw: string): RuntimeImageToolEntry | null {
  const cleaned = cleanSingleLine(raw, TOOL_NAME_MAX_CHARS + TOOL_VERSION_MAX_CHARS + 2);
  if (!cleaned) return null;
  // 处理如 "chromium@151.0.7922.71" 与 scoped npm "@scope/pkg@1.2.3"。
  const at = cleaned.lastIndexOf("@");
  let name = cleaned;
  let version = "bundled";
  if (at > 0) {
    const candidateName = cleaned.slice(0, at).trim();
    const candidateVersion = cleaned.slice(at + 1).trim();
    if (candidateName && candidateVersion) {
      name = candidateName;
      version = candidateVersion;
    }
  }
  name = cleanSingleLine(name, TOOL_NAME_MAX_CHARS);
  version = cleanSingleLine(version, TOOL_VERSION_MAX_CHARS) || "bundled";
  if (!name || isInternalRuntimeSubpackageName(name)) return null;
  return { name, version };
}

function extractVersionFromObject(item: Record<string, unknown>): string {
  const direct = cleanSingleLine(item.version, TOOL_VERSION_MAX_CHARS);
  if (direct) return direct;
  const fallbackDefault = cleanSingleLine(item.default, TOOL_VERSION_MAX_CHARS);
  if (fallbackDefault) return fallbackDefault;
  if (Array.isArray(item.versions) && item.versions.length > 0) {
    const labels: string[] = [];
    for (const entry of item.versions) {
      if (typeof entry === "string") {
        const cleaned = cleanSingleLine(entry, 32);
        if (cleaned) labels.push(cleaned);
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const label = cleanSingleLine(rec.major ?? rec.version, 32);
        if (label) labels.push(label);
      }
      if (labels.length >= 6) break;
    }
    if (labels.length > 0) return cleanSingleLine(labels.join("/"), TOOL_VERSION_MAX_CHARS);
  }
  return "bundled";
}

function parseObjectToolEntry(raw: Record<string, unknown>): RuntimeImageToolEntry | null {
  const name = cleanSingleLine(raw.name, TOOL_NAME_MAX_CHARS);
  if (!name || isInternalRuntimeSubpackageName(name)) return null;
  const version = extractVersionFromObject(raw);
  const capabilities = normalizeCapabilities(raw.capabilities);
  const source = cleanSingleLine(raw.source, TOOL_SOURCE_MAX_CHARS) || undefined;
  return {
    name,
    version,
    ...(capabilities ? { capabilities } : {}),
    ...(source ? { source } : {}),
  };
}

/**
 * 将 `tool-manifest.json` 或 `runtime_image_versions.tools_json` 中的原始工具数组
 * 统一规范为 `{ name, version, capabilities?, source? }[]`，去重并有界裁剪。
 */
export function normalizeRuntimeImageTools(raw: unknown): RuntimeImageToolEntry[] {
  if (!Array.isArray(raw)) return [];
  const byName = new Map<string, RuntimeImageToolEntry>();
  for (const item of raw) {
    let parsed: RuntimeImageToolEntry | null = null;
    if (typeof item === "string") {
      parsed = parseStringToolEntry(item);
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      parsed = parseObjectToolEntry(item as Record<string, unknown>);
    }
    if (!parsed) continue;
    const key = parsed.name.toLowerCase();
    const existing = byName.get(key);
    if (!existing) {
      if (byName.size >= RUNTIME_IMAGE_TOOLS_MAX_ITEMS) break;
      byName.set(key, parsed);
      continue;
    }
    // 同名项出现多次时合并 capabilities，并用显式版本覆盖 bundled 占位值。
    const mergedCaps = normalizeCapabilities([
      ...(existing.capabilities ?? []),
      ...(parsed.capabilities ?? []),
    ]);
    const nextVersion = existing.version === "bundled" && parsed.version !== "bundled"
      ? parsed.version
      : existing.version;
    const nextSource = existing.source ?? parsed.source;
    byName.set(key, {
      name: existing.name,
      version: nextVersion,
      ...(mergedCaps ? { capabilities: mergedCaps } : {}),
      ...(nextSource ? { source: nextSource } : {}),
    });
  }
  return [...byName.values()];
}

/**
 * 校验官方镜像目录（`runtime-image-registry.json`）中的 `versions[].tools` 字段。
 * 缺省返回 `undefined`；一旦提供则必须为非空规范数组，严格拒绝未知键或非法值（fail closed）。
 */
export function parseRegistryVersionTools(
  raw: unknown,
  imageKey: string,
  version: string,
  fail: (message: string) => never,
): RuntimeImageToolEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > RUNTIME_IMAGE_TOOLS_MAX_ITEMS) {
    fail(`${imageKey} ${version} tools must be a non-empty array of at most ${RUNTIME_IMAGE_TOOLS_MAX_ITEMS} entries`);
  }
  const seen = new Set<string>();
  const normalized: RuntimeImageToolEntry[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(`${imageKey} ${version} tools[${index}] must be an object`);
    }
    const item = entry as Record<string, unknown>;
    const unknown = Object.keys(item).filter((key) => !ALLOWED_REGISTRY_TOOL_KEYS.has(key));
    if (unknown.length > 0) {
      fail(`${imageKey} ${version} tools[${index}] contains unknown fields: ${unknown.join(", ")}`);
    }
    if (typeof item.name !== "string" || item.name.trim().length === 0 || item.name.trim() !== item.name || item.name.length > TOOL_NAME_MAX_CHARS) {
      fail(`${imageKey} ${version} tools[${index}].name is invalid`);
    }
    if (typeof item.version !== "string" || item.version.trim().length === 0 || item.version.trim() !== item.version || item.version.length > TOOL_VERSION_MAX_CHARS) {
      fail(`${imageKey} ${version} tools[${index}].version is invalid`);
    }
    const dedupKey = item.name.toLowerCase();
    if (seen.has(dedupKey)) {
      fail(`${imageKey} ${version} tools contains duplicate name ${item.name}`);
    }
    seen.add(dedupKey);
    let capabilities: string[] | undefined;
    if (item.capabilities !== undefined) {
      if (!Array.isArray(item.capabilities) || item.capabilities.length > TOOL_CAPABILITIES_MAX_ITEMS) {
        fail(`${imageKey} ${version} tools[${index}].capabilities is invalid`);
      }
      const capSeen = new Set<string>();
      capabilities = [];
      for (const cap of item.capabilities) {
        if (typeof cap !== "string" || cap.trim().length === 0 || cap.trim() !== cap || cap.length > TOOL_CAPABILITY_MAX_CHARS) {
          fail(`${imageKey} ${version} tools[${index}].capabilities contains an invalid entry`);
        }
        if (capSeen.has(cap)) continue;
        capSeen.add(cap);
        capabilities.push(cap);
      }
      if (capabilities.length === 0) capabilities = undefined;
    }
    let source: string | undefined;
    if (item.source !== undefined) {
      if (typeof item.source !== "string" || item.source.trim().length === 0 || item.source.trim() !== item.source || item.source.length > TOOL_SOURCE_MAX_CHARS) {
        fail(`${imageKey} ${version} tools[${index}].source is invalid`);
      }
      source = item.source;
    }
    normalized.push({
      name: item.name,
      version: item.version,
      ...(capabilities ? { capabilities } : {}),
      ...(source ? { source } : {}),
    });
  }
  return normalized;
}

/** 同步入库合并规则：新清单非空时覆盖，空清单时保留数据库中已有非空清单。 */
export function coalesceRuntimeImageTools(
  incoming: readonly RuntimeImageToolEntry[] | null | undefined,
  existing: readonly RuntimeImageToolEntry[] | null | undefined,
): RuntimeImageToolEntry[] {
  const next = normalizeRuntimeImageTools(incoming ?? []);
  if (next.length > 0) return next;
  return normalizeRuntimeImageTools(existing ?? []);
}

const RUNTIME_SCAFFOLD_TOOL_NAMES = new Set([
  "ca-certificates",
  "pi-observational-memory",
  "pi-observational-memory-governed",
  "pi-web-access",
  "@earendil-works/pi-coding-agent",
  "@deepseek-ai/dsh",
  "pi",
]);

function displayToolName(entry: RuntimeImageToolEntry): string {
  if (entry.name === "ripgrep") return "rg";
  if (entry.name === "netcat-openbsd") return "nc";
  if (entry.name === "bind9-dnsutils") return "dig";
  if (entry.name === "golang-go") return "go";
  if (entry.name === "xz-utils") return "xz";
  return entry.name;
}

/** 从规范化的 `tools_json` 提取面向 Agent / Hub 的紧凑工具名列表（优先业务工具，再补运行时基础工具）。 */
export function formatRuntimeImageToolNames(
  rawTools: unknown,
  maxItems = 24,
): string[] {
  const entries = normalizeRuntimeImageTools(rawTools);
  if (entries.length === 0 || maxItems <= 0) return [];
  const primary: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const label = displayToolName(entry);
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (RUNTIME_SCAFFOLD_TOOL_NAMES.has(entry.name.toLowerCase())) {
      secondary.push(label);
    } else {
      primary.push(label);
    }
  }
  return [...primary, ...secondary].slice(0, maxItems);
}

/** 将真实 `tools_json` 压缩为单行工具摘要（用于第三方镜像或 Hub 能力摘要）。 */
export function summarizeRuntimeImageTools(
  rawTools: unknown,
  maxItems = 12,
): string {
  const names = formatRuntimeImageToolNames(rawTools, maxItems + 1);
  if (names.length === 0) return "";
  if (names.length > maxItems) {
    return `${names.slice(0, maxItems).join(", ")} 等`;
  }
  return names.join(", ");
}

/**
 * 当远端发布清单中某官方镜像版本缺少 `tools` 字段，但随包内置目录包含同一不可变
 * `(image_key, digest)` 或 `(image_key, tools_manifest_sha256)` 的声明时，补充其工具清单。
 */
export function enrichRegistryVersionsWithBundledTools<
  TVersion extends {
    digest?: string;
    tools_manifest_sha256?: string;
    tools?: RuntimeImageToolEntry[];
  },
  TImage extends {
    image_key: string;
    versions: TVersion[];
  },
>(remoteImages: readonly TImage[], bundledImages: readonly TImage[]): TImage[] {
  const byDigest = new Map<string, RuntimeImageToolEntry[]>();
  const byManifestSha = new Map<string, RuntimeImageToolEntry[]>();
  for (const image of bundledImages) {
    for (const version of image.versions) {
      const tools = normalizeRuntimeImageTools(version.tools);
      if (tools.length === 0) continue;
      if (version.digest) byDigest.set(`${image.image_key}\u0000${version.digest}`, tools);
      if (version.tools_manifest_sha256) {
        byManifestSha.set(`${image.image_key}\u0000${version.tools_manifest_sha256}`, tools);
      }
    }
  }
  if (byDigest.size === 0 && byManifestSha.size === 0) return [...remoteImages];
  return remoteImages.map((image) => {
    let changed = false;
    const versions = image.versions.map((version) => {
      if (Array.isArray(version.tools) && version.tools.length > 0) return version;
      const matched = (version.digest ? byDigest.get(`${image.image_key}\u0000${version.digest}`) : undefined)
        ?? (version.tools_manifest_sha256 ? byManifestSha.get(`${image.image_key}\u0000${version.tools_manifest_sha256}`) : undefined);
      if (!matched || matched.length === 0) return version;
      changed = true;
      return { ...version, tools: matched };
    });
    return changed ? { ...image, versions } : image;
  });
}
