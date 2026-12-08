/**
 * #1478：随发行版携带的官方 Skill 目录的格式与内容摘要校验。
 *
 * 这里只证明**结构与摘要自洽**：schema/publisher/channel 是固定的发行口径字符串，
 * 每个模块的文件内容与元数据能对上 sha256，整份目录能对上 content_hash。它**不能**
 * 证明这份目录真的来自官方发布渠道——任意伪造但自洽的 JSON 同样能通过；来源证明要靠
 * 随已验证镜像打包的只读产物或发布清单摘要，本片不提供。
 *
 * 「内容没被改过」与「来自官方发布」是两个结论，调用方不得把前者当成后者。
 * 是否允许自动发布、要不要覆盖已有停用/撤销状态，也不在这里判断：那属于
 * skill_sources 的生命周期，必须尊重既有 trust/revocation 状态。
 */
import { createHash } from "node:crypto";

export const OFFICIAL_CATALOG_SCHEMA = "deepsonar.official-skill-catalog/1";
/** 目录自报的发布方；只是格式字段，不是签名。 */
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

/**
 * 摘要的规范编码：结构化 JSON，字段顺序固定。
 * 不用 NUL 拼接：自由文本里本身就可能有 NUL，拼接后字段边界不唯一，不同内容会算出同一份待哈希字节。
 * 生成器 agent-harness/generate-official-skill-catalog.mjs 必须有逐字节一致的实现。
 */
export function moduleDigest(module: Pick<OfficialCatalogModule, "id" | "kind" | "plugin" | "name" | "description" | "files">): string {
  const canonical = JSON.stringify([
    module.id,
    module.kind,
    module.plugin,
    module.name,
    module.description,
    Object.keys(module.files).sort().map((path) => [path, module.files[path]]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** 目录摘要覆盖 schema/publisher/channel/version 与每个模块的元数据和摘要。 */
function catalogDigest(catalog: Pick<OfficialCatalog, "schema" | "publisher" | "channel" | "version" | "modules">): string {
  const canonical = JSON.stringify([
    catalog.schema,
    catalog.publisher,
    catalog.channel,
    catalog.version,
    catalog.modules.map((module) =>
      [module.id, module.kind, module.plugin, module.name, module.description, module.sha256]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** 文件键必须是模块内相对路径：拒绝空串、绝对路径、反斜杠、NUL 与 `..` 穿越。 */
function safeRelativePath(path: string): boolean {
  if (!path || path.length > 256 || path.includes("\\") || path.includes("\u0000")) return false;
  if (path.startsWith("/") || /^[a-z]:/iu.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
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
      if (!safeRelativePath(path)) return { ok: false, reason: "module_file_path_unsafe" };
      if (typeof content !== "string") return { ok: false, reason: "module_file_not_text" };
      contents[path] = content;
    }
    const parsed: OfficialCatalogModule = {
      id: module.id,
      kind: module.kind,
      plugin: typeof module.plugin === "string" ? module.plugin : "(root)",
      name: typeof module.name === "string" ? module.name : module.id,
      description: typeof module.description === "string" ? module.description : "",
      files: contents,
      sha256: module.sha256,
    };
    // 内容或元数据被改过就与摘要对不上：不接受「摘要正确但文件/字段被替换」的目录。
    if (moduleDigest(parsed) !== parsed.sha256) return { ok: false, reason: "module_digest_mismatch" };
    modules.push(parsed);
  }
  const parsedCatalog: OfficialCatalog = {
    schema: OFFICIAL_CATALOG_SCHEMA,
    publisher: OFFICIAL_CATALOG_PUBLISHER,
    channel: "release",
    version: Number(catalog.version),
    content_hash: catalog.content_hash,
    modules,
  };
  if (catalogDigest(parsedCatalog) !== parsedCatalog.content_hash) return { ok: false, reason: "catalog_digest_mismatch" };
  return { ok: true, catalog: parsedCatalog };
}