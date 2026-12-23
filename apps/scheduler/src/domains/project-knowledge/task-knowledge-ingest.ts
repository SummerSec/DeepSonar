import type { SubmitTaskKnowledgeSuggestionPayload } from "@deepsonar/shared-types";
import { readKnowledgeVersionContent, registerKnowledgeBlob, writeKnowledgeBlob } from "./blobs.js";
import { normalizeKnowledgeBody } from "./eligibility.js";
import { recordVersionPolishAudit } from "./retirement.js";
import { canonicalDeclaration } from "./software-version.js";
import { canonical, sha256, type KnowledgeDb } from "./types.js";

type SuggestionItem = SubmitTaskKnowledgeSuggestionPayload["items"][number];

export type IngestOwner = { projectId: string; jobId: string; attemptId: string; canvasId: string };

/** 调用方已校验过的修订目标；只有明确指向某条目时才允许追加版本。 */
export type IngestTarget = { item_ref: string; version_ref: string };

export type IngestOutcome = {
  item_ref: string; version_ref: string; version: number; logical_key: string;
  outcome: "created" | "revised" | "unchanged" | "skipped";
  reason?: string;
};

/** 标题归一化成稳定逻辑键：小写、非字母数字折叠成单横线，最长 120 字符。 */
export function taskKnowledgeLogicalKey(title: string): string {
  // 逻辑键要落进 knowledge 契约（^[a-zA-Z0-9][a-zA-Z0-9._/-]*$），所以标题先做 NFKC
  // 兼容归一，再把非 ASCII 字母数字折叠成 '-'：中文标题不拼拼音，只留稳定可读的前缀。
  const slug = title.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "").slice(0, 120);
  return `task/${slug || "untitled"}`;
}

/**
 * 只有 memory 类沉淀走这条确定性入库路径。Skill 需要文件包与显式送评
 * （#1219 明确保留「Skill 显式送评」），因此这里跳过、由既有链路处理。
 */
export function ingestibleSuggestions(items: readonly SuggestionItem[]): SuggestionItem[] {
  return items.filter((item) => item.kind === "memory");
}

/**
 * 把任务内沉淀的记忆直接写成可检索的知识条目与版本（#1219 第一步：能记、能查、能读、能改）。
 *
 * 不经过 maker→evaluator→reviewer 的模型评测：内容是 Agent 在本次会话里带证据记下的观察，
 * 评测只会再起模型任务。同标题再次沉淀时追加新版本并把新版本置为 active，形成可追溯的修订。
 * 写入范围仍受调用方已校验的 Job/Attempt/Canvas/项目约束，本函数不读也不放宽任何权限。
 */
export async function ingestTaskKnowledgeSuggestions(
  tx: KnowledgeDb,
  owner: IngestOwner,
  items: readonly SuggestionItem[],
  evidenceHashes: readonly (readonly string[])[],
  targets: readonly (IngestTarget | null)[] = [],
): Promise<IngestOutcome[]> {
  const outcomes: IngestOutcome[] = [];
  for (const item of items) {
    if (item.kind !== "memory") continue;
    const index = items.indexOf(item);
    const logicalKey = taskKnowledgeLogicalKey(item.title);
    const target = targets[index] ?? null;
    // 修订只改正文时必须继承已有的适用声明与普通关键词，否则 v2 会被当成通用知识。
    // 没有修订目标时不借用别人的关键词：同项目同 logical_key 的 Skill 可以合法存在。
    const keywords = mergeTaskKeywords(
      target ? await readExistingKeywords(tx, owner.projectId, target) : [], item.scope);
    const sources = [
      ...item.evidence_refs.map((ref, position) => ({ kind: ref.kind, ref: ref.ref,
        integrity_hash: evidenceHashes[index]?.[position] ?? null })),
      { kind: "task", job_id: owner.jobId, canvas_id: owner.canvasId, attempt_id: owner.attemptId, scope: item.scope },
    ];
    // 版本 CAS 字节必须是完整的 KnowledgeCandidate（strict）：来源与任务归属单独进
    // sources_json，不能混进正文，否则读取侧 KnowledgeCandidate.parse 会直接拒绝。
    const blob = await writeKnowledgeBlob(tx, { kind: "memory", logical_key: logicalKey,
      title: item.title.slice(0, 200), keywords, content: item.content });
    await registerKnowledgeBlob(tx, blob.hash, blob.bytes);
    const governanceHash = sha256(canonical({ project_id: owner.projectId, job_id: owner.jobId,
      attempt_id: owner.attemptId, operation: "submit_task_knowledge_suggestion", logical_key: logicalKey,
      content_hash: blob.hash }));
    const resolution = await resolveIngestItem(tx, owner, { target,
      logicalKey, title: item.title, keywords, hash: blob.hash });
    if (resolution.kind === "skip") {
      outcomes.push(resolution.outcome);
      continue;
    }
    const { itemId, itemKey, version, mode } = resolution;
    let isPolish = false;
    if (mode === "revised" && target) {
      try {
        const baseCandidate = await readKnowledgeVersionContent(tx, target.version_ref);
        isPolish = normalizeKnowledgeBody(baseCandidate) === normalizeKnowledgeBody({ kind: "memory", content: item.content });
      } catch {
        isPolish = false;
      }
    }
    const [created] = await tx`INSERT INTO project_knowledge_versions
      (project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${owner.projectId},${itemId},${version},${blob.hash},${owner.jobId},${owner.attemptId},
        ${tx.json(sources)},${governanceHash}) RETURNING id`;
    if (isPolish && target && created?.id) {
      await recordVersionPolishAudit(tx, {
        projectId: owner.projectId,
        itemId,
        baseVersionId: target.version_ref,
        newVersionId: String(created.id),
        actorId: `job:${owner.jobId}`,
      });
    }
    // 适用声明随活动版本一起换：目录从条目拿 keywords_json，不同步会把新正文配旧适用版本。
    // 已冻结的目录是历史快照，不回写。
    await tx`UPDATE project_knowledge_items SET active_version_id=${String(created?.id)},status='active',
      title=${item.title.slice(0, 200)},keywords_json=${tx.json(keywords)},
      generation=generation+1,updated_at=now()
      WHERE project_id=${owner.projectId} AND id=${itemId}`;
    outcomes.push({ item_ref: itemId, version_ref: String(created?.id), version,
      logical_key: itemKey, outcome: mode });
  }
  return outcomes;
}

type ItemResolution =
  | { kind: "skip"; outcome: IngestOutcome }
  | { kind: "use"; itemId: string; itemKey: string; version: number; mode: "created" | "revised" };

/**
 * 决定这次沉淀落到哪一条目：显式 target 走修订（条目锁内按基线复核），
 * 否则按逻辑键判重并新建。返回 skip 表示这次不该写，原因写进 outcome。
 */
async function resolveIngestItem(
  tx: KnowledgeDb,
  owner: IngestOwner,
  input: { target: IngestTarget | null; logicalKey: string; title: string; keywords: readonly string[]; hash: string },
): Promise<ItemResolution> {
  if (input.target) return resolveRevisionTarget(tx, owner, input.target, input.logicalKey);
  // 先在数据库里按 (项目,kind,逻辑键) 串行化：对新行 FOR UPDATE 加不上锁，
  // 两个不同画布的投稿会同时通过存在性查询再撞唯一键。事务级 advisory lock 覆盖两者。
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`knowledge-ingest:${owner.projectId}:memory:${input.logicalKey}`}))`;
  const [existing] = await tx`SELECT i.id, i.status, i.active_version_id, v.content_sha256 AS active_hash
    FROM project_knowledge_items i
    LEFT JOIN project_knowledge_versions v ON v.id=i.active_version_id AND v.project_id=i.project_id
    WHERE i.project_id=${owner.projectId} AND i.kind='memory' AND i.logical_key=${input.logicalKey}
    FOR UPDATE OF i`;
  if (existing) {
    const itemRef = String(existing.id);
    const versionRef = String(existing.active_version_id ?? "");
    if (String(existing.active_hash ?? "") === input.hash) {
      return { kind: "skip", outcome: { item_ref: itemRef, version_ref: versionRef, version: 0,
        logical_key: input.logicalKey, outcome: "unchanged" } };
    }
    return { kind: "skip", outcome: { item_ref: itemRef, version_ref: versionRef, version: 0,
      logical_key: input.logicalKey, outcome: "skipped", reason: "同名条目已存在且内容不同；修订需要显式 target 基线" } };
  }
  const [created] = await tx`INSERT INTO project_knowledge_items(project_id,kind,logical_key,title,keywords_json)
    VALUES(${owner.projectId},'memory',${input.logicalKey},${input.title.slice(0, 200)},${tx.json([...input.keywords])})
    RETURNING id`;
  return { kind: "use", itemId: String(created?.id), itemKey: input.logicalKey, version: 1, mode: "created" };
}

/** 显式修订：条目锁内按 (item_ref, version_ref) 复核，基线过期或撤销一律 skip。 */
async function resolveRevisionTarget(
  tx: KnowledgeDb,
  owner: IngestOwner,
  target: IngestTarget,
  logicalKey: string,
): Promise<ItemResolution> {
  const [current] = await tx`SELECT i.id, i.status, i.active_version_id, i.logical_key, v.revoked_at
    FROM project_knowledge_items i
    LEFT JOIN project_knowledge_versions v ON v.id=${target.version_ref} AND v.item_id=i.id
    WHERE i.project_id=${owner.projectId} AND i.id=${target.item_ref} AND i.kind='memory'
    FOR UPDATE OF i`;
  const skip = (reason: string, key = logicalKey): ItemResolution => ({ kind: "skip",
    outcome: { item_ref: target.item_ref, version_ref: target.version_ref, version: 0,
      logical_key: key, outcome: "skipped", reason } });
  if (!current || current.status !== "active") return skip("修订目标条目已不处于 active");
  const currentKey = String(current.logical_key ?? logicalKey);
  // 同一基线被两个任务同时修订时，只有先取得锁的那份能生效。
  if (String(current.active_version_id ?? "") !== target.version_ref) return skip("修订基线已被别的版本取代", currentKey);
  if (current.revoked_at) return skip("修订基线版本已撤销", currentKey);
  const [number] = await tx`SELECT COALESCE(MAX(version),0)+1 AS next
    FROM project_knowledge_versions WHERE item_id=${target.item_ref}`;
  return { kind: "use", itemId: target.item_ref, itemKey: currentKey,
    version: Number(number?.next ?? 1), mode: "revised" };
}

export const TASK_SCOPE_SHORT_TAG_MAX_CHARS = 24;
export const TASK_SCOPE_MAX_EXTRACTED_TAGS = 10;

const SCOPE_DELIMITER_RE = /[\s,，、;；|()（）[\]【】{}<>《》"'“”‘’。？！?!~`/\\]+/gu;
const SCOPE_HAS_DELIMITER_RE = /[\s,，、;；|()（）[\]【】{}<>《》"'“”‘’。？！?!~`/\\]/u;
const SCOPE_CONNECTOR_RE = /(?:仅适用于|不适用于|适用于|仅用于|用于|针对|覆盖|面向|以及|并且|同时|包括|包含|的|与|及|和|或)+/gu;
const SCOPE_TOKEN_SPLIT_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|(?:(?![\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[\p{L}\p{N}])+(?:[-_.:](?:(?![\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[\p{L}\p{N}])+)+|(?:(?![\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[\p{L}\p{N}])+/gu;
const CJK_ONLY_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/u;
const ASCII_ONLY_RE = /^[\x20-\x7e]+$/u;

export interface ParsedTaskScope {
  readonly declarations: readonly string[];
  readonly malformedDeclarations: readonly string[];
  readonly tags: readonly string[];
}

/**
 * #1790：将任务沉淀的 `item.scope` 分离为：
 * 1. 结构化软件版本声明（`sw:<software>:<version>` / `sw:<version>`）与非法声明标记；
 * 2. 短标签集合（单标签 ≤ 24 字符、最多 10 个）；
 * 完整适用边界描述原样保留在 `project_knowledge_versions.sources_json[].scope`，不再把整段 80 字句子塞成单个 `keywords_json` 元素。
 */
export function extractTaskScopeTags(scope: string): ParsedTaskScope {
  const trimmed = scope.normalize("NFKC").trim();
  if (!trimmed) return { declarations: [], malformedDeclarations: [], tags: [] };

  // 整体就是一条 sw: 声明（或非法声明如 "sw:" / "sw::16.0"）时按原契约精确保留。
  if (/^sw:/iu.test(trimmed) && !SCOPE_HAS_DELIMITER_RE.test(trimmed)) {
    const declared = canonicalDeclaration(trimmed.slice(0, 80));
    return declared
      ? { declarations: [declared], malformedDeclarations: [], tags: [] }
      : { declarations: [], malformedDeclarations: [trimmed.slice(0, 80)], tags: [] };
  }

  const declarations: string[] = [];
  const malformedDeclarations: string[] = [];
  const tags: string[] = [];
  const seenTagKeys = new Set<string>();
  const pushTag = (raw: string, allowSingleChar: boolean) => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const value = ASCII_ONLY_RE.test(cleaned) ? cleaned.toLowerCase() : cleaned;
    const length = [...value].length;
    if (length > TASK_SCOPE_SHORT_TAG_MAX_CHARS) return;
    if (!allowSingleChar && length < 2) return;
    const key = value.toLocaleLowerCase();
    if (seenTagKeys.has(key)) return;
    if (tags.length >= TASK_SCOPE_MAX_EXTRACTED_TAGS) return;
    seenTagKeys.add(key);
    tags.push(value);
  };

  const segments = trimmed.split(SCOPE_DELIMITER_RE).filter(Boolean);
  const singleSegment = segments.length === 1;
  for (const segment of segments) {
    if (/^sw:/iu.test(segment)) {
      const declared = canonicalDeclaration(segment.slice(0, 80));
      if (declared) {
        if (!declarations.includes(declared)) declarations.push(declared);
      } else {
        const bad = segment.slice(0, 80);
        if (!malformedDeclarations.includes(bad)) malformedDeclarations.push(bad);
      }
      continue;
    }
    const subTokens = segment.match(SCOPE_TOKEN_SPLIT_RE) ?? [segment];
    const allowSingle = singleSegment && subTokens.length === 1;
    for (const token of subTokens) {
      if (CJK_ONLY_RE.test(token)) {
        const pieces = token.split(SCOPE_CONNECTOR_RE).filter(Boolean);
        for (const piece of pieces) pushTag(piece, allowSingle && pieces.length === 1);
      } else {
        pushTag(token, allowSingle);
      }
    }
  }
  return { declarations, malformedDeclarations, tags };
}

/**
 * 修订时的关键词合并：显式给 `sw:` 声明才算修改适用范围，普通 scope 拆分为结构化短标签补充进关键词，
 * 既有的适用声明与普通关键词都要继承——否则「只修正文」会把 16.0 限制抹成通用知识。
 */
export function mergeTaskKeywords(existing: readonly string[], scope: string): string[] {
  const clean = (value: string) => value.trim().slice(0, 80);
  const parsedScope = extractTaskScopeTags(scope);
  const kept: string[] = [];
  const ordinary: string[] = [];
  const invalid: string[] = [];
  const seenOrdinary = new Set<string>();
  const addOrdinary = (value: string) => {
    const key = value.toLocaleLowerCase();
    if (!key || seenOrdinary.has(key)) return;
    seenOrdinary.add(key);
    ordinary.push(value);
  };

  for (const value of existing.map(clean)) {
    if (!value) continue;
    const declared = canonicalDeclaration(value);
    if (declared) { if (!kept.includes(declared)) kept.push(declared); continue; }
    // 声明写错的词原样留着：检索会把它判成「未知」，不会变成通用知识。
    if (/^sw:/iu.test(value)) { if (!invalid.includes(value)) invalid.push(value); continue; }
    if ([...value].length > TASK_SCOPE_SHORT_TAG_MAX_CHARS) {
      for (const tag of extractTaskScopeTags(value).tags) addOrdinary(tag);
    } else {
      addOrdinary(value);
    }
  }

  const declarations = parsedScope.declarations.length > 0 ? [...parsedScope.declarations] : kept;
  const malformedToKeep =
    parsedScope.declarations.length === 0 && kept.length === 0
      ? [...invalid, ...parsedScope.malformedDeclarations]
      : [...invalid];
  for (const tag of parsedScope.tags) addOrdinary(tag);

  const merged: string[] = [];
  for (const value of [...declarations, ...malformedToKeep, ...ordinary]) {
    if (!merged.includes(value)) merged.push(value);
  }
  return merged.slice(0, 20);
}

/** 读条目当前关键词；没有条目（新建）时返回空，新建仍只写这次 scope。 */
async function readExistingKeywords(
  db: KnowledgeDb, projectId: string, target: IngestTarget,
): Promise<string[]> {
  const [row] = await db`SELECT keywords_json FROM project_knowledge_items
    WHERE project_id=${projectId} AND id=${target.item_ref} AND kind='memory'`;
  const value = row?.keywords_json;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}
