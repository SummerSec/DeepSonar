/**
 * image-admission 对 `/opt/deepsonar/tool-manifest.json` 的工具清单规范化与强校验。
 * 同时兼容对象条目（base/audit/kali-minimal）与字符串条目（chrome/mobile/openharmony/reverse），
 * 统一产出 `{ name, version, capabilities?, source? }[]` 供数据库 `tools_json` 与调度器消费。
 */

export interface AdmissionToolEntry {
  name: string;
  version: string;
  capabilities?: string[];
  source?: string;
}

const MAX_TOOLS = 128;
const MAX_NAME_CHARS = 128;
const MAX_VERSION_CHARS = 128;
const MAX_CAPABILITY_CHARS = 96;
const MAX_CAPABILITIES = 24;
const MAX_SOURCE_CHARS = 96;

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars).trim();
}

function isInternalSubpackage(name: string): boolean {
  return name.startsWith("@deepseek-ai/dsh-");
}

function normalizeCapabilities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cap = cleanText(item, MAX_CAPABILITY_CHARS);
    if (!cap || seen.has(cap)) continue;
    seen.add(cap);
    out.push(cap);
    if (out.length >= MAX_CAPABILITIES) break;
  }
  return out.length > 0 ? out : undefined;
}

function extractVersion(raw: Record<string, unknown>): string {
  const direct = cleanText(raw.version, MAX_VERSION_CHARS);
  if (direct) return direct;
  const fallback = cleanText(raw.default, MAX_VERSION_CHARS);
  if (fallback) return fallback;
  if (Array.isArray(raw.versions) && raw.versions.length > 0) {
    const labels: string[] = [];
    for (const item of raw.versions) {
      if (typeof item === "string") {
        const cleaned = cleanText(item, 32);
        if (cleaned) labels.push(cleaned);
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const label = cleanText(rec.major ?? rec.version, 32);
        if (label) labels.push(label);
      }
      if (labels.length >= 6) break;
    }
    if (labels.length > 0) return cleanText(labels.join("/"), MAX_VERSION_CHARS);
  }
  return "bundled";
}

function parseEntry(raw: unknown): AdmissionToolEntry | null {
  if (typeof raw === "string") {
    const cleaned = cleanText(raw, MAX_NAME_CHARS + MAX_VERSION_CHARS + 2);
    if (!cleaned) return null;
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
    name = cleanText(name, MAX_NAME_CHARS);
    version = cleanText(version, MAX_VERSION_CHARS) || "bundled";
    if (!name || isInternalSubpackage(name)) return null;
    return { name, version };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const name = cleanText(rec.name, MAX_NAME_CHARS);
  if (!name || isInternalSubpackage(name)) return null;
  const version = extractVersion(rec);
  const capabilities = normalizeCapabilities(rec.capabilities);
  const source = cleanText(rec.source, MAX_SOURCE_CHARS) || undefined;
  return {
    name,
    version,
    ...(capabilities ? { capabilities } : {}),
    ...(source ? { source } : {}),
  };
}

/** 规范化并强制要求 `tool-manifest.json` 的 `tools` 至少包含一个有效工具条目。 */
export function normalizeAdmissionToolsManifest(raw: unknown): AdmissionToolEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error("invalid tool manifest contract: tools must be an array");
  }
  const byName = new Map<string, AdmissionToolEntry>();
  for (const item of raw) {
    const parsed = parseEntry(item);
    if (!parsed) continue;
    const key = parsed.name.toLowerCase();
    const existing = byName.get(key);
    if (!existing) {
      if (byName.size >= MAX_TOOLS) break;
      byName.set(key, parsed);
      continue;
    }
    const mergedCaps = normalizeCapabilities([
      ...(existing.capabilities ?? []),
      ...(parsed.capabilities ?? []),
    ]);
    byName.set(key, {
      name: existing.name,
      version: existing.version === "bundled" && parsed.version !== "bundled" ? parsed.version : existing.version,
      ...(mergedCaps ? { capabilities: mergedCaps } : {}),
      ...(existing.source ?? parsed.source ? { source: existing.source ?? parsed.source } : {}),
    });
  }
  const normalized = [...byName.values()];
  if (normalized.length === 0) {
    throw new Error("invalid tool manifest contract: tools must contain at least one tool entry");
  }
  return normalized;
}
