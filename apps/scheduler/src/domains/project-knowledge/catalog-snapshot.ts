import { KNOWLEDGE_LIMITS } from "@deepsonar/shared-types";
import type { AvailableSkill } from "../../skill-sources.js";
import { getSharedAssetBlobStore, sharedAssetBlobUri } from "../../blob-store/index.js";
import { canonical, reject, sha256, type KnowledgeDb } from "./types.js";
import { readKnowledgeVersionContent } from "./blobs.js";
import { approvedKnowledgeVersion, grantableSkillVersion } from "./grant-policy.js";
import { publicKnowledgeVersion, readableVersionSources } from "./version-visibility.js";

/** #1790：单条冻结目录摘要字符上限、UTF-8 字节上限与整份目录摘要累计字节硬封顶，防止 `agent_snapshot_json` 膨胀。 */
export const KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS = 160;
export const KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES = 240;
export const KNOWLEDGE_CATALOG_TOTAL_SUMMARY_MAX_BYTES = 64 * 1024;

export interface KnowledgeCatalogEntry {
  item_id: string; owner_project_id: string; version_id: string; version: number;
  kind: "memory" | "skill"; hash: string; grant_id?: string;
  title: string; logical_key: string; keywords: string[];
  summary?: string;
  prompt_visible?: boolean;
}
export interface FrozenKnowledgeCatalog { entries: KnowledgeCatalogEntry[]; hash: string }

export interface KnowledgePromptCatalog {
  readonly entries?: readonly { readonly kind?: string; readonly prompt_visible?: boolean }[];
  readonly hash?: string;
}

/** 提示只计入冻结时明确对普通任务可见的条目。缺少标记的历史快照不推断权限。 */
export function countFrozenKnowledgeForPrompt(catalog: KnowledgePromptCatalog | null | undefined) {
  const counts = { memory: 0, skill: 0 };
  if (!Array.isArray(catalog?.entries) || catalog.hash !== sha256(canonical(catalog.entries))) return counts;
  for (const entry of catalog.entries) {
    if (entry.prompt_visible !== true) continue;
    if (entry.kind === "memory") counts.memory++;
    if (entry.kind === "skill") counts.skill++;
  }
  return counts;
}

/** 将文本压平空白并按字符数 + UTF-8 字节数双重硬截断（不切破多字节字符）。 */
export function truncateBoundedKnowledgeSummary(
  raw: string | null | undefined,
  maxChars = KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS,
  maxBytes = KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES,
): string | undefined {
  const collapsed = String(raw ?? "").replace(/\s+/gu, " ").trim();
  if (!collapsed || maxChars <= 0 || maxBytes <= 0) return undefined;
  let out = "";
  let chars = 0;
  let bytes = 0;
  for (const ch of collapsed) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (chars + 1 > maxChars || bytes + chBytes > maxBytes) break;
    out += ch;
    chars += 1;
    bytes += chBytes;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 从已解析的 KnowledgeCandidate 中提取有界检索摘要（Memory 取正文开头，Skill 取 SKILL.md 描述与正文开头）。 */
export function extractBoundedKnowledgeSummary(
  candidate: unknown,
  maxChars = KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS,
  maxBytes = KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES,
): string | undefined {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
  const record = candidate as { content?: unknown; files?: unknown };
  if (typeof record.content === "string") {
    return truncateBoundedKnowledgeSummary(record.content, maxChars, maxBytes);
  }
  if (record.files && typeof record.files === "object" && !Array.isArray(record.files)) {
    const skillMd = (record.files as Record<string, unknown>)["SKILL.md"];
    if (typeof skillMd === "string") {
      const frontmatterMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(skillMd);
      if (frontmatterMatch) {
        const desc = /^description:\s*(.+)$/mu.exec(frontmatterMatch[1] ?? "")?.[1]?.trim() ?? "";
        const body = (frontmatterMatch[2] ?? "").replace(/^#+\s*/gmu, "").trim();
        return truncateBoundedKnowledgeSummary([desc, body].filter(Boolean).join(" "), maxChars, maxBytes);
      }
      return truncateBoundedKnowledgeSummary(skillMd.replace(/^#+\s*/gmu, ""), maxChars, maxBytes);
    }
  }
  return undefined;
}

/** 将原始目录行与可选摘要映射拼装为严格封顶的冻结目录条目（总摘要字节不超过 `maxTotalSummaryBytes`）。 */
export function buildBoundedKnowledgeCatalogEntries(
  rows: readonly Omit<KnowledgeCatalogEntry, "summary">[],
  summariesByHash?: ReadonlyMap<string, string>,
  options: {
    readonly maxEntryChars?: number;
    readonly maxEntryBytes?: number;
    readonly maxTotalSummaryBytes?: number;
    readonly skipSummaryVersionIds?: ReadonlySet<string>;
  } = {},
): KnowledgeCatalogEntry[] {
  const maxEntryChars = options.maxEntryChars ?? KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS;
  const maxEntryBytes = options.maxEntryBytes ?? KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES;
  const maxTotalSummaryBytes = options.maxTotalSummaryBytes ?? KNOWLEDGE_CATALOG_TOTAL_SUMMARY_MAX_BYTES;
  const skipVersionIds = options.skipSummaryVersionIds;
  let usedSummaryBytes = 0;
  return rows.map((row) => {
    if (skipVersionIds?.has(row.version_id)) return { ...row };
    const rawSummary = summariesByHash?.get(row.hash);
    const bounded = rawSummary ? truncateBoundedKnowledgeSummary(rawSummary, maxEntryChars, maxEntryBytes) : undefined;
    if (bounded) {
      const summaryBytes = Buffer.byteLength(bounded, "utf8");
      if (usedSummaryBytes + summaryBytes <= maxTotalSummaryBytes) {
        usedSummaryBytes += summaryBytes;
        return { ...row, summary: bounded };
      }
    }
    return { ...row };
  });
}

async function loadBoundedSummariesByHash(
  rows: readonly { hash: string; blobUri: string | null; bytes: number; skipSummary?: boolean }[],
): Promise<Map<string, string>> {
  const summaries = new Map<string, string>();
  const unique = new Map<string, { blobUri: string; bytes: number }>();
  for (const row of rows) {
    if (row.skipSummary || !row.blobUri || unique.has(row.hash)) continue;
    // 跳过非标准 CAS URI（如最小测试夹具）与超预算大对象，避免无效 I/O 或快照膨胀。
    if (row.blobUri !== sharedAssetBlobUri(row.hash)) continue;
    if (!Number.isSafeInteger(row.bytes) || row.bytes <= 0 || row.bytes > KNOWLEDGE_LIMITS.bundleBytes * 3) continue;
    unique.set(row.hash, { blobUri: row.blobUri, bytes: row.bytes });
  }
  if (unique.size === 0) return summaries;

  const store = getSharedAssetBlobStore();
  const pending = [...unique.entries()];
  const batchSize = 16;
  let estimatedSummaryBytes = 0;
  for (let i = 0; i < pending.length && estimatedSummaryBytes < KNOWLEDGE_CATALOG_TOTAL_SUMMARY_MAX_BYTES; i += batchSize) {
    const batch = pending.slice(i, i + batchSize);
    const loaded = await Promise.all(batch.map(async ([hash, meta]) => {
      try {
        if (!(await store.exists(meta.blobUri))) return null;
        const buf = await store.get(meta.blobUri);
        if (buf.length !== meta.bytes || sha256(buf) !== hash) {
          console.warn("[project-knowledge] catalog summary skipped due to CAS integrity mismatch", { hash });
          return null;
        }
        const parsed = JSON.parse(buf.toString("utf8")) as unknown;
        const summary = extractBoundedKnowledgeSummary(parsed);
        return summary ? ([hash, summary] as const) : null;
      } catch (error) {
        console.warn("[project-knowledge] catalog summary read degraded", {
          hash,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }));
    for (const item of loaded) {
      if (!item) continue;
      const [hash, summary] = item;
      const bytes = Buffer.byteLength(summary, "utf8");
      if (estimatedSummaryBytes + bytes > KNOWLEDGE_CATALOG_TOTAL_SUMMARY_MAX_BYTES) break;
      summaries.set(hash, summary);
      estimatedSummaryBytes += bytes;
    }
  }
  return summaries;
}

/** 冻结和预检复核共用同一份可见性判定，不在水印查询中读取对象存储。 */
export function projectKnowledgeCatalogRows(db: KnowledgeDb, projectId: string) {
  return db`
    SELECT i.id AS item_id,i.project_id AS owner_project_id,v.id AS version_id,v.version,
      i.kind,v.content_sha256 AS hash,i.title,i.logical_key,i.keywords_json,NULL::uuid AS grant_id,
      b.blob_uri,b.bytes,
      (${publicKnowledgeVersion(db)} AND ${readableVersionSources(db, "")}) AS prompt_visible
    FROM project_knowledge_items i JOIN project_knowledge_versions v ON v.id=i.active_version_id
      LEFT JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256
    WHERE i.project_id=${projectId} AND i.status='active' AND v.revoked_at IS NULL
    UNION ALL
    SELECT i.id,i.project_id,v.id,v.version,i.kind,v.content_sha256,i.title,i.logical_key,i.keywords_json,g.id,
      NULL::text,0::bigint,true
    FROM project_knowledge_grants g JOIN project_knowledge_items i ON i.id=g.item_id
      JOIN project_knowledge_versions v ON v.id=g.version_id
    WHERE g.grantee_project_id=${projectId} AND g.revoked_at IS NULL AND i.status='active'
      AND ${grantableSkillVersion(db)}
    ORDER BY item_id,version_id LIMIT 1001`;
}

/** Metadata + bounded retrieval summary for same-project unrestricted entries only. Exact grants never read or copy source-project content. */
export async function freezeProjectKnowledgeCatalog(db: KnowledgeDb, projectId: string): Promise<FrozenKnowledgeCatalog> {
  const rows = await projectKnowledgeCatalogRows(db, projectId);
  if (rows.length > 1000) return reject("KNOWLEDGE_CATALOG_LIMIT", "Project knowledge catalog exceeds the Job snapshot budget");
  const baseEntries: Array<Omit<KnowledgeCatalogEntry, "summary">> = rows.map((row) => ({
    item_id: String(row.item_id), owner_project_id: String(row.owner_project_id),
    version_id: String(row.version_id), version: Number(row.version),
    kind: row.kind as "skill" | "memory", hash: String(row.hash), title: String(row.title),
    logical_key: String(row.logical_key), keywords: row.keywords_json as string[], prompt_visible: row.prompt_visible === true,
    ...(row.grant_id ? { grant_id: String(row.grant_id) } : {}),
  }));
  const restrictedVersionIds = new Set<string>();
  const summaryRows = rows.map((row) => {
    const hash = String(row.hash);
    const ownerProjectId = String(row.owner_project_id);
    const skipSummary = row.prompt_visible !== true || Boolean(row.grant_id) || ownerProjectId !== projectId;
    if (skipSummary) restrictedVersionIds.add(String(row.version_id));
    return {
      hash,
      blobUri: skipSummary ? null : (typeof row.blob_uri === "string" ? row.blob_uri : null),
      bytes: skipSummary ? 0 : Number(row.bytes ?? 0),
      skipSummary,
    };
  });
  const summaries = await loadBoundedSummariesByHash(summaryRows);
  const entries = buildBoundedKnowledgeCatalogEntries(baseEntries, summaries, {
    skipSummaryVersionIds: restrictedVersionIds,
  });
  return { entries, hash: sha256(canonical(entries)) };
}

export async function knowledgeEntryAvailable(db: KnowledgeDb, projectId: string, entry: KnowledgeCatalogEntry): Promise<boolean> {
  if (entry.owner_project_id !== projectId && (entry.kind !== "skill" || !entry.grant_id)) return false;
  // 通用目录没有治理 Job 的清单，不能凭同项目身份发现或拉取受限版本。
  const [version] = await db`SELECT v.id FROM project_knowledge_versions v WHERE v.id=${entry.version_id}
    AND v.project_id=${entry.owner_project_id} AND v.item_id=${entry.item_id} AND v.version=${entry.version}
    AND v.content_sha256=${entry.hash} AND v.revoked_at IS NULL
    AND ${publicKnowledgeVersion(db)} AND ${readableVersionSources(db, "")}`;
  if (!version) return false;
  if (entry.owner_project_id === projectId) return true;
  if (!(await approvedKnowledgeVersion(db, entry.owner_project_id, entry.version_id))) return false;
  const [grant] = await db`SELECT id FROM project_knowledge_grants WHERE id=${entry.grant_id!}
    AND owner_project_id=${entry.owner_project_id} AND grantee_project_id=${projectId}
    AND item_id=${entry.item_id} AND version_id=${entry.version_id} AND revoked_at IS NULL`;
  return Boolean(grant);
}

export async function visibleKnowledgeEntries(db: KnowledgeDb, projectId: string, catalog?: FrozenKnowledgeCatalog): Promise<KnowledgeCatalogEntry[]> {
  if (!catalog || !Array.isArray(catalog.entries) || catalog.hash !== sha256(canonical(catalog.entries)))
    return reject("KNOWLEDGE_SNAPSHOT_INVALID", "Project knowledge snapshot is missing or invalid");
  const available = await Promise.all(catalog.entries.map((entry) => knowledgeEntryAvailable(db, projectId, entry)));
  return catalog.entries.filter((_entry, index) => available[index]);
}
export const projectSkillSelector = (entry: KnowledgeCatalogEntry): string => `project:${entry.item_id}@${entry.version}`;
export function projectSkillMetadata(entry: KnowledgeCatalogEntry): AvailableSkill {
  const keywordsText = entry.keywords.join(" ").trim();
  const summaryText = entry.summary?.trim() ?? "";
  const description = summaryText && keywordsText
    ? `${summaryText} [${keywordsText}]`
    : summaryText || keywordsText;
  return { selector: projectSkillSelector(entry), source_id: entry.owner_project_id,
    module_id: entry.logical_key, plugin: "project", name: entry.title,
    description, content_hash: entry.hash, commit_sha: null };
}

export async function pullProjectSkill(db: KnowledgeDb, projectId: string, catalog: FrozenKnowledgeCatalog | undefined, selector: string, hash: string) {
  const entries = await visibleKnowledgeEntries(db, projectId, catalog);
  const entry = entries.find((item) => item.kind === "skill" && projectSkillSelector(item) === selector);
  if (!entry) return reject("KNOWLEDGE_REVOKED", "Skill is absent from the authorized Job snapshot or revoked");
  if (entry.hash !== hash) return reject("KNOWLEDGE_HASH_MISMATCH", "Use the exact hash returned by Skill discovery");
  const content = await readKnowledgeVersionContent(db, entry.version_id);
  if (!content.files || !(await knowledgeEntryAvailable(db, projectId, entry))) return reject("KNOWLEDGE_REVOKED", "Skill authorization was revoked");
  return { entry, skill: { ...projectSkillMetadata(entry), files: content.files } };
}
