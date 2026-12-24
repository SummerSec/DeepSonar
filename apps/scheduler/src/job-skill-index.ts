/**
 * 目标感知的渐进式 Skill 目录索引（1 行/Skill，`selector | name | 简短触发条件`）。
 *
 * 安全与架构边界：
 * 1. 只消费本 Job 已冻结的 `job_skill_catalog`（并与实时撤销纪元取交集）与
 *    `project_knowledge_catalog`（已校验内容哈希与实时撤销），绝不突破权限边界；
 * 2. 只输出元数据摘要（selector、name、简短触发条件），绝不注入 `SKILL.md` 正文或参考文件；
 * 3. 严格受条目数与 UTF-8 字节硬上限约束，且置于动态尾段（`PROMPT_DYNAMIC_BOUNDARY` 之后）
 *    以保护上游 Prompt Cache 前缀稳定；
 * 4. 严格排除 `verify_finding` / `verify` / `independent_review` / `report` / `goal_dispatcher`
 *    与知识治理作业（`knowledge_assignment`），保持盲审与治理隔离；
 * 5. 100% 域无关：按当前任务目标与已授权 Skill 元数据的通用词项相关性排序，不硬编码单一领域。
 */
import type { RoleRuntimeSnapshotTransaction } from "./domains/role-runtime-snapshot/ports.js";
import {
  projectSkillMetadata,
  visibleKnowledgeEntries,
  type FrozenKnowledgeCatalog,
} from "./domains/project-knowledge/catalog-snapshot.js";
import { loadJobSkillCatalog, type FrozenJobSkillCatalog } from "./job-skill-catalog.js";
import { availableSkillEntries, type AvailableSkill } from "./skill-sources.js";

export const SKILL_INDEX_DEFAULT_MAX_ITEMS = 28;
export const SKILL_INDEX_DEFAULT_MAX_BYTES = 3_200;
const SKILL_NAME_MAX_CHARS = 48;
const SKILL_TRIGGER_MAX_CHARS = 96;

const ISOLATED_JOB_TYPES = new Set([
  "verify_finding",
  "verify",
  "independent_review",
  "review",
  "report",
  "goal_dispatcher",
]);

const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9._+-]{1,31}/giu;
const CJK_RUN_RE = /[\p{Script=Han}]{2,}/gu;

export interface ProgressiveSkillIndexEntry {
  readonly selector: string;
  readonly name: string;
  readonly description: string;
  readonly plugin?: string;
}

export interface ProgressiveSkillIndexEligibilityInput {
  readonly jobType: string;
  readonly roleName?: string | null;
  readonly hasKnowledgeAssignment?: boolean;
  readonly controlToolNames: readonly string[];
}

export function isEligibleForProgressiveSkillIndex(
  input: ProgressiveSkillIndexEligibilityInput,
): boolean {
  if (input.hasKnowledgeAssignment) return false;
  const normalizedType = input.jobType.trim().toLowerCase();
  if (ISOLATED_JOB_TYPES.has(normalizedType)) return false;
  const normalizedRole = input.roleName?.trim().toLowerCase() ?? "";
  if (normalizedRole && ISOLATED_JOB_TYPES.has(normalizedRole)) return false;
  return input.controlToolNames.includes("pull_skill")
    && (input.controlToolNames.includes("search_skills") || input.controlToolNames.includes("list_available_skills"));
}

function cleanField(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trim()}…`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

/** 通用中英文分词（100% 域无关，用于按任务目标和角色相关性给已启用 Skill 排序）。 */
export function extractDomainAgnosticTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const normalized = text.toLowerCase();
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0];
    if (token.length >= 2) terms.add(token);
    for (const part of token.split(/[._+-]+/)) {
      if (part.length >= 2) terms.add(part);
    }
  }
  for (const match of normalized.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    terms.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      terms.add(run.slice(i, i + 2));
    }
  }
  return terms;
}

function scoreSkillRelevance(
  entry: ProgressiveSkillIndexEntry,
  contextTerms: ReadonlySet<string>,
  roleName: string,
): number {
  let score = 0;
  const haystackText = `${entry.name} ${entry.plugin ?? ""} ${entry.description}`.toLowerCase();
  const entryTerms = extractDomainAgnosticTerms(haystackText);
  for (const term of contextTerms) {
    if (entryTerms.has(term)) {
      score += term.length >= 4 ? 3 : 2;
    } else if (term.length >= 3 && haystackText.includes(term)) {
      score += 1;
    }
  }
  // 角色名自然匹配（例如 hub_reason 匹配含 hub 的编排 Skill），不做单一安全领域硬编码。
  const roleParts = roleName.toLowerCase().split(/[_-]+/).filter((p) => p.length >= 3);
  for (const part of roleParts) {
    if (entry.name.toLowerCase().includes(part)) score += 4;
    else if (entry.description.toLowerCase().includes(part)) score += 2;
  }
  return score;
}

/**
 * 将已授权 Skill 元数据按目标相关性排序并格式化为有界的 1 行式索引：
 * `- <selector> | <name> | <简短触发条件>`
 * 严格不含 `SKILL.md` 正文，不超条目与字节预算。
 */
export function formatProgressiveSkillIndex(
  entries: readonly ProgressiveSkillIndexEntry[],
  options: {
    readonly contextText?: string;
    readonly roleName?: string;
    readonly maxItems?: number;
    readonly maxBytes?: number;
  } = {},
): string {
  if (entries.length === 0) return "";
  const maxItems = Math.max(1, options.maxItems ?? SKILL_INDEX_DEFAULT_MAX_ITEMS);
  const maxBytes = Math.max(256, options.maxBytes ?? SKILL_INDEX_DEFAULT_MAX_BYTES);
  const roleName = options.roleName?.trim() ?? "";
  const contextTerms = extractDomainAgnosticTerms(options.contextText ?? "");

  const deduped = new Map<string, ProgressiveSkillIndexEntry>();
  for (const entry of entries) {
    const selector = entry.selector.trim();
    if (!selector || deduped.has(selector)) continue;
    deduped.set(selector, entry);
  }
  const ranked = [...deduped.values()].sort((left, right) => {
    const diff = scoreSkillRelevance(right, contextTerms, roleName)
      - scoreSkillRelevance(left, contextTerms, roleName);
    if (diff !== 0) return diff;
    return left.selector.localeCompare(right.selector);
  });

  const header = [
    `## 本 Job 已启用 Skill 目录索引（共 ${ranked.length} 个，按需拉取，不含正文）`,
    "格式：`selector | name | 简短触发条件`；命中本轮任务时先调 search_skills(query=<name>) 获取精确 content_hash，再调 pull_skill(selector, expected_content_hash) 拉取正文，不拉取无关条目：",
  ].join("\n");

  const lines: string[] = [header];
  let usedBytes = Buffer.byteLength(header, "utf8");
  let included = 0;
  // 预留折叠尾注空间，确保因预算提前截断时必然能向 Agent 明确提示仍有更多 Skill 可检索。
  const reserveFooterBytes = Buffer.byteLength(
    `\n（其余 ${ranked.length} 个已启用 Skill 已按预算折叠，请调用 search_skills 或 list_available_skills 按需检索）`,
    "utf8",
  );

  for (const entry of ranked) {
    if (included >= maxItems) break;
    const name = cleanField(entry.name || entry.selector, SKILL_NAME_MAX_CHARS);
    const trigger = cleanField(entry.description || entry.plugin || "按任务关键词检索适用性", SKILL_TRIGGER_MAX_CHARS);
    const line = `- ${entry.selector} | ${name} | ${trigger}`;
    const lineBytes = Buffer.byteLength(`\n${line}`, "utf8");
    const isLastOverall = included + 1 === ranked.length;
    const effectiveLimit = isLastOverall ? maxBytes : Math.max(usedBytes, maxBytes - reserveFooterBytes);
    if (usedBytes + lineBytes > effectiveLimit) break;
    lines.push(line);
    usedBytes += lineBytes;
    included += 1;
  }

  if (included === 0) return "";
  const omitted = ranked.length - included;
  if (omitted > 0) {
    const footer = `（其余 ${omitted} 个已启用 Skill 已按预算折叠，请调用 search_skills 或 list_available_skills 按需检索）`;
    if (usedBytes + Buffer.byteLength(`\n${footer}`, "utf8") <= maxBytes) {
      lines.push(footer);
    }
  }
  return truncateUtf8(lines.join("\n"), maxBytes);
}

export interface LoadJobProgressiveSkillIndexInput {
  readonly projectId: string;
  readonly jobType: string;
  readonly roleName?: string | null;
  readonly contextText?: string;
  readonly controlToolNames: readonly string[];
  readonly snapshot: {
    readonly knowledge_assignment?: unknown;
    readonly job_skill_catalog?: FrozenJobSkillCatalog;
    readonly project_knowledge_catalog?: FrozenKnowledgeCatalog;
  };
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

/**
 * 从冻结且经实时撤销过滤的 Skill 源目录与项目 Skill 目录加载有界索引。
 * 任何目录缺失或瞬时异常只记日志并安全降级为空串，不阻断 Job 启动。
 */
export async function loadJobProgressiveSkillIndexPrompt(
  db: RoleRuntimeSnapshotTransaction,
  input: LoadJobProgressiveSkillIndexInput,
  loaders?: {
    readonly loadFrozenSources?: (
      database: RoleRuntimeSnapshotTransaction,
      projectId: string,
      frozen: FrozenJobSkillCatalog | undefined,
    ) => Promise<AvailableSkill[]>;
    readonly loadProjectSkills?: (
      database: RoleRuntimeSnapshotTransaction,
      projectId: string,
      catalog: FrozenKnowledgeCatalog | undefined,
    ) => Promise<AvailableSkill[]>;
  },
): Promise<string> {
  if (!isEligibleForProgressiveSkillIndex({
    jobType: input.jobType,
    roleName: input.roleName,
    hasKnowledgeAssignment: Boolean(input.snapshot.knowledge_assignment),
    controlToolNames: input.controlToolNames,
  })) {
    return "";
  }

  const collected: ProgressiveSkillIndexEntry[] = [];
  if (input.snapshot.job_skill_catalog && input.snapshot.job_skill_catalog.sources.length > 0) {
    try {
      const fromSources = loaders?.loadFrozenSources
        ? await loaders.loadFrozenSources(db, input.projectId, input.snapshot.job_skill_catalog)
        : availableSkillEntries(await loadJobSkillCatalog(db, input.projectId, input.snapshot.job_skill_catalog));
      collected.push(...fromSources);
    } catch (error) {
      console.warn("[job-skill-index] failed to load frozen skill sources for prompt index", {
        projectId: input.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const projectCatalog = input.snapshot.project_knowledge_catalog;
  if (projectCatalog && Array.isArray(projectCatalog.entries) && projectCatalog.entries.some((entry) => entry.kind === "skill")) {
    try {
      const fromProject = loaders?.loadProjectSkills
        ? await loaders.loadProjectSkills(db, input.projectId, projectCatalog)
        : (await visibleKnowledgeEntries(db as never, input.projectId, projectCatalog))
          .filter((entry) => entry.kind === "skill")
          .map(projectSkillMetadata);
      collected.push(...fromProject);
    } catch (error) {
      console.warn("[job-skill-index] failed to load project skills for prompt index", {
        projectId: input.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return formatProgressiveSkillIndex(collected, {
    contextText: input.contextText,
    roleName: input.roleName ?? input.jobType,
    maxItems: input.maxItems,
    maxBytes: input.maxBytes,
  });
}
