/**
 * #1478：随发行版携带的官方 Skill 目录的格式与完整性校验。
 *
 * 只做「这份目录能不能被信任为本次发行的一部分」：
 * - schema / publisher / channel 必须是固定的发行口径（不接受 main、可编辑 URL、同名仓库自称）；
 * - 每个模块的文件内容重新求摘要，必须与模块 sha256 一致；
 * - 整份目录的 content_hash 必须与模块列表一致。
 *
 * 是否允许自动发布、要不要覆盖已有停用/撤销状态，不在这里判断：
 * 那属于 skill_sources 的生命周期，必须尊重既有 trust/revocation 状态。
 */
import { createHash } from "node:crypto";

export const OFFICIAL_CATALOG_SCHEMA = "deepsonar.official-skill-catalog/1";
/** 只有这个发布者带着 release 渠道才算官方目录。 */
export const OFFICIAL_CATALOG_PUBLISHER = "DeepSonar-Skills";

export interface OfficialCatalogModule {
  id: string;
  kind: "skill" | "command";
  plugin: string;
  name: string;
  description: string;
  files: Record<string, string>;
  sha256: string;
}

export interface OfficialCatalog {
  schema: typeof OFFICIAL_CATALOG_SCHEMA;
  publisher: typeof OFFICIAL_CATALOG_PUBLISHER;
  channel: "release";
  version: number;
  content_hash: string;
  modules: OfficialCatalogModule[];
}

export type OfficialCatalogResult =
  | { ok: true; catalog: OfficialCatalog }
  | { ok: false; reason: string };

const SHA256 = /^[0-9a-f]{64}$/u;

export function moduleDigest(files: Record<string, string>): string {
  const canonical = Object.keys(files).sort().map((path) => `${path}\u0000${files[path]}`).join("\u0000");
  return createHash("sha256").update(canonical).digest("hex");
}

function catalogDigest(modules: readonly OfficialCatalogModule[]): string {
  return createHash("sha256")
    .update(modules.map((module) => `${module.id}\u0000${module.sha256}`).join("\u0000"))
    .digest("hex");
}

export function parseOfficialCatalog(value: unknown): OfficialCatalogResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "catalog_not_object" };
  const catalog = value as Record<string, unknown>;
  if (catalog.schema !== OFFICIAL_CATALOG_SCHEMA) return { ok: false, reason: "catalog_schema_unsupported" };
  if (catalog.publisher !== OFFICIAL_CATALOG_PUBLISHER) return { ok: false, reason: "catalog_publisher_not_official" };
  // main / 可编辑 URL / 同名仓库都不算发布授权：只认 release 渠道的不可变产物。
  if (catalog.channel !== "release") return { ok: false, reason: "catalog_channel_not_release" };
  if (!Number.isSafeInteger(catalog.version) || Number(catalog.version) < 1) return { ok: false, reason: "catalog_version_invalid" };
  if (typeof catalog.content_hash !== "string" || !SHA256.test(catalog.content_hash)) {
    return { ok: false, reason: "catalog_content_hash_malformed" };
  }
  if (!Array.isArray(catalog.modules) || catalog.modules.length === 0) return { ok: false, reason: "catalog_modules_empty" };

  const modules: OfficialCatalogModule[] = [];
  const seen = new Set<string>();
  for (const raw of catalog.modules) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "module_not_object" };
    const module = raw as Record<string, unknown>;
    if (typeof module.id !== "string" || !module.id.trim()) return { ok: false, reason: "module_id_missing" };
    if (seen.has(module.id)) return { ok: false, reason: "module_id_duplicated" };
    seen.add(module.id);
    if (module.kind !== "skill" && module.kind !== "command") return { ok: false, reason: "module_kind_unsupported" };
    if (typeof module.sha256 !== "string" || !SHA256.test(module.sha256)) return { ok: false, reason: "module_sha256_malformed" };
    if (!module.files || typeof module.files !== "object" || Array.isArray(module.files)) return { ok: false, reason: "module_files_missing" };
    const files = module.files as Record<string, unknown>;
    const contents: Record<string, string> = {};
    for (const [path, content] of Object.entries(files)) {
      if (typeof content !== "string") return { ok: false, reason: "module_file_not_text" };
      contents[path] = content;
    }
    // 内容被改过就与摘要对不上：不接受「摘要正确但文件被替换」的目录。
    if (moduleDigest(contents) !== module.sha256) return { ok: false, reason: "module_digest_mismatch" };
    modules.push({
      id: module.id,
      kind: module.kind,
      plugin: typeof module.plugin === "string" ? module.plugin : "(root)",
      name: typeof module.name === "string" ? module.name : module.id,
      description: typeof module.description === "string" ? module.description : "",
      files: contents,
      sha256: module.sha256,
    });
  }
  if (catalogDigest(modules) !== catalog.content_hash) return { ok: false, reason: "catalog_digest_mismatch" };
  return {
    ok: true,
    catalog: {
      schema: OFFICIAL_CATALOG_SCHEMA,
      publisher: OFFICIAL_CATALOG_PUBLISHER,
      channel: "release",
      version: Number(catalog.version),
      content_hash: catalog.content_hash,
      modules,
    },
  };
}