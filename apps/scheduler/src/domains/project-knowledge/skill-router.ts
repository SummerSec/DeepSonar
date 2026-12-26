import type { KnowledgeJobAssignment } from "@deepsonar/shared-types";
import { countFrozenJobSkillCatalog, loadJobSkillCatalog, type FrozenJobSkillCatalog } from "../../job-skill-catalog.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import type { SkillSourceCatalogView } from "../../skill-sources.js";
import {
  projectSkillSelector,
  visibleKnowledgeEntries,
  type FrozenKnowledgeCatalog,
  type KnowledgeCatalogEntry,
} from "./catalog-snapshot.js";
import type { KnowledgeDb } from "./types.js";

/**
 * #1873 混合 Skill 路由（受检 slug 白名单索引）：
 * 仅允许严格 ASCII kebab-case slug 进入内置 `deepsonar-skill-discovery` 的 frontmatter `description`，
 * 禁止任何自由文本描述、标题、空格、标点、换行、YAML 语法或中文注入。
 */
export const SKILL_ROUTER_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PROJECT_LOGICAL_KEY_PATH_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/u;
export const SKILL_ROUTER_SLUG_MAX_LENGTH = 64;
/** 严格对齐 Agent Skills 规范（Pi/DSH 前端解析）：frontmatter description ≤ 1024 UTF-16 code units。 */
export const SKILL_ROUTER_DESCRIPTION_MAX_UTF16 = 1024;
export const SKILL_ROUTER_BASE_DESCRIPTION =
  "Use when a DeepSonar Job needs to discover, reuse or give feedback on a Skill or project Memory.";

export interface SkillRouterIndex {
  /** 已通过严格正则与长度校验并按确定性顺序去重后的 slug 列表。 */
  readonly slugs: readonly string[];
  /** 当前 Job 冻结且实时可见的授权业务 Skill 总数（含因格式不合规或重名而未展开的条目）。 */
  readonly totalCount: number;
  readonly hasSearchSkills?: boolean;
  readonly hasListSkills?: boolean;
}

/** JavaScript 字符串 `.length` 即 UTF-16 code unit 计数，显式封装便于契约测试覆盖代理对场景。 */
export function utf16Length(value: string): number {
  return value.length;
}

/** 校验单个候选 slug；非字符串、超长或含任何白名单外字符一律 fail closed 返回 null。 */
export function normalizeRouterSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > SKILL_ROUTER_SLUG_MAX_LENGTH) return null;
  return SKILL_ROUTER_SLUG_RE.test(raw) ? raw : null;
}

/**
 * 校验项目 Skill 的 `logical_key`：
 * 支持裸 kebab-case slug（如 `web-authz`）或严格斜杠命名空间（如 `skill/web-authz` 取末段）；
 * 绝不读取 `title`、`summary`、`description` 或 `keywords` 等自由文本字段。
 */
export function normalizeProjectSkillRouterSlug(logicalKey: unknown): string | null {
  const direct = normalizeRouterSlug(logicalKey);
  if (direct) return direct;
  if (typeof logicalKey !== "string" || !PROJECT_LOGICAL_KEY_PATH_RE.test(logicalKey)) return null;
  const leaf = logicalKey.slice(logicalKey.lastIndexOf("/") + 1);
  return normalizeRouterSlug(leaf);
}

/** 从实时可用的外部 Skill 源与项目 Skill 集合中提取确定性受检 slug 路由索引。 */
export function extractSkillRouterIndex(
  externalSources: readonly SkillSourceCatalogView[],
  projectSkills: readonly Pick<KnowledgeCatalogEntry, "item_id" | "version" | "kind" | "logical_key">[],
  options: { readonly hasSearchSkills?: boolean; readonly hasListSkills?: boolean } = {},
): SkillRouterIndex | undefined {
  const entries: Array<{ selector: string; slug: string | null }> = [];
  for (const source of externalSources) {
    for (const mod of source.catalog) {
      if (mod.kind !== "skill") continue;
      entries.push({
        selector: `${source.id}:${mod.id}`,
        slug: normalizeRouterSlug(mod.name),
      });
    }
  }
  for (const entry of projectSkills) {
    if (entry.kind !== "skill") continue;
    entries.push({
      selector: projectSkillSelector(entry as KnowledgeCatalogEntry),
      slug: normalizeProjectSkillRouterSlug(entry.logical_key),
    });
  }
  if (entries.length === 0) return undefined;

  entries.sort((left, right) => left.selector.localeCompare(right.selector));
  const seen = new Set<string>();
  const slugs: string[] = [];
  for (const entry of entries) {
    if (!entry.slug || seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    slugs.push(entry.slug);
  }
  return {
    slugs,
    totalCount: entries.length,
    ...(options.hasSearchSkills !== undefined ? { hasSearchSkills: options.hasSearchSkills } : {}),
    ...(options.hasListSkills !== undefined ? { hasListSkills: options.hasListSkills } : {}),
  };
}

function skillRouterToolSentence(index: Pick<SkillRouterIndex, "hasSearchSkills" | "hasListSkills">): string {
  const hasSearch = index.hasSearchSkills ?? true;
  const hasList = index.hasListSkills ?? true;
  if (hasSearch && hasList) return "Call search_skills or list_available_skills to inspect descriptions, then pull_skill only if relevant.";
  if (hasSearch) return "Call search_skills to inspect descriptions, then pull_skill only if relevant.";
  if (hasList) return "Call list_available_skills to inspect descriptions, then pull_skill only if relevant.";
  return "Call search_skills or list_available_skills to inspect descriptions, then pull_skill only if relevant.";
}

/**
 * 构造 `deepsonar-skill-discovery` 的 YAML-safe 单行 frontmatter `description`：
 * - 不含 `: `、`#`、引号、括号语法或换行，兼容严格 YAML 1.2 与正则解析器；
 * - 严格 ≤ `maxUtf16Length`（默认 1024 UTF-16 code units），绝不在 slug 中途截断；
 * - 防御性二次校验每个 slug，拒绝绕过调用方直接注入自由文本。
 */
export function buildSkillRouterDescription(
  index?: SkillRouterIndex,
  maxUtf16Length = SKILL_ROUTER_DESCRIPTION_MAX_UTF16,
): string {
  if (!index || !Number.isSafeInteger(index.totalCount) || index.totalCount <= 0) {
    return SKILL_ROUTER_BASE_DESCRIPTION;
  }
  const seen = new Set<string>();
  const validSlugs: string[] = [];
  for (const candidate of index.slugs) {
    const slug = normalizeRouterSlug(candidate);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    validSlugs.push(slug);
  }
  const totalCount = Math.max(index.totalCount, validSlugs.length);
  const toolSentence = skillRouterToolSentence(index);
  const prefix = `${SKILL_ROUTER_BASE_DESCRIPTION} Available skills (${totalCount}) - `;
  const suffix = `. ${toolSentence}`;

  const shown: string[] = [];
  for (const slug of validSlugs) {
    const nextShown = [...shown, slug];
    const remaining = totalCount - nextShown.length;
    const moreClause = remaining > 0 ? `, +${remaining} more` : "";
    const candidate = `${prefix}${nextShown.join(", ")}${moreClause}${suffix}`;
    if (utf16Length(candidate) <= maxUtf16Length) {
      shown.push(slug);
    } else {
      break;
    }
  }

  if (shown.length > 0) {
    const omitted = totalCount - shown.length;
    const moreClause = omitted > 0 ? `, +${omitted} more` : "";
    return `${prefix}${shown.join(", ")}${moreClause}${suffix}`;
  }

  const countOnly = `${SKILL_ROUTER_BASE_DESCRIPTION} Available skills (${totalCount}). ${toolSentence}`;
  if (utf16Length(countOnly) <= maxUtf16Length) return countOnly;
  return SKILL_ROUTER_BASE_DESCRIPTION.slice(0, Math.max(0, maxUtf16Length));
}

export interface ResolveJobSkillRouterInput {
  readonly projectId: string;
  readonly snapshot: {
    readonly knowledge_assignment?: KnowledgeJobAssignment;
    readonly platform_tools?: readonly string[];
    readonly job_skill_catalog?: FrozenJobSkillCatalog | null;
    readonly project_knowledge_catalog?: FrozenKnowledgeCatalog | null;
  };
}

/**
 * 为已授权的非 `trial` Job 解析首轮受检 slug 路由索引（实时交叉校验撤销状态）。
 * 任何目录读取或完整性异常均告警并安全降级为空，绝不阻塞 Job 启动。
 */
export async function resolveJobSkillRouterIndex(
  db: KnowledgeDb,
  input: ResolveJobSkillRouterInput,
): Promise<SkillRouterIndex | undefined> {
  if (input.snapshot.knowledge_assignment?.stage === "trial") return undefined;
  const projectId = input.projectId.trim();
  if (!projectId) return undefined;

  const tools = input.snapshot.platform_tools ?? [];
  const hasSearchSkills = tools.includes("search_skills");
  const hasListSkills = tools.includes("list_available_skills");
  const hasPullSkill = tools.includes("pull_skill");
  if ((!hasSearchSkills && !hasListSkills) || !hasPullSkill) return undefined;

  let externalSources: SkillSourceCatalogView[] = [];
  const externalCounts = countFrozenJobSkillCatalog(input.snapshot.job_skill_catalog, projectId);
  if (externalCounts.moduleCount > 0 && input.snapshot.job_skill_catalog) {
    try {
      externalSources = await loadJobSkillCatalog(db as never, projectId, input.snapshot.job_skill_catalog);
    } catch (error) {
      warnSwallowedError("project-knowledge", "skill_router_load_external_catalog", error, { projectId });
      externalSources = [];
    }
  }

  let projectSkills: KnowledgeCatalogEntry[] = [];
  const pkCatalog = input.snapshot.project_knowledge_catalog;
  if (pkCatalog && Array.isArray(pkCatalog.entries) && pkCatalog.entries.some((entry) => entry.kind === "skill")) {
    try {
      projectSkills = (await visibleKnowledgeEntries(db, projectId, pkCatalog))
        .filter((entry) => entry.kind === "skill");
    } catch (error) {
      warnSwallowedError("project-knowledge", "skill_router_load_project_skills", error, { projectId });
      projectSkills = [];
    }
  }

  return extractSkillRouterIndex(externalSources, projectSkills, { hasSearchSkills, hasListSkills });
}
