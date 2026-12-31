import { KnowledgeCandidate } from "@deepsonar/shared-types";
import type { Actor } from "../../auth.js";
import { recordDurableSystemAudit } from "../../audit.js";
import { readKnowledgeVersionContent, registerKnowledgeBlob, writeKnowledgeBlob } from "./blobs.js";
import { computeGraceWindow, normalizeKnowledgeBody } from "./eligibility.js";
import {
  AUTO_RETIRED_REASONS,
  KNOWLEDGE_AUDIT_RESTORED,
  readGlobalRetirementPolicy,
  readItemRetiredAt,
  recordVersionPolishAudit,
  RESTORABLE_RETIRED_REASONS,
} from "./retirement.js";
import { canonical, KnowledgeOperationError, sha256, type KnowledgeDb } from "./types.js";
import { publicKnowledgeItem, publicKnowledgeVersion, readableVersionKeysJson, readableVersionSources } from "./version-visibility.js";

/** 人类（Web 操作员）在项目内维护知识时的身份；没有 Job/Attempt，因此单独记录作者。 */
export interface KnowledgeAuthor {
  projectId: string;
  id: string;
  actor: Actor;
}

export interface KnowledgeWriteResult {
  item_ref: string;
  version_ref: string;
  version: number;
}


/** 撤回的条目禁止任何维护；已下架的条目必须先恢复，编辑不能把它偷偷重新生效。 */
function refuseClosed(status: unknown): void {
  if (status === "revoked") {
    throw new KnowledgeOperationError("KNOWLEDGE_REVOKED", "该知识条目已被撤回，不能再维护", "permanent_failure", "停止维护这个条目；需要新内容请新建条目。");
  }
  if (status === "retired") {
    throw new KnowledgeOperationError("KNOWLEDGE_ITEM_ARCHIVED", "该知识条目已下架，编辑不会让它重新生效", "model_correctable", "先恢复这个条目，再基于它的当前版本提交编辑；不要用编辑绕过下架。");
  }
}

const notFound = (): never => {
  throw new KnowledgeOperationError("KNOWLEDGE_ITEM_NOT_FOUND", "知识条目不存在或已被撤销", "permanent_failure", "刷新项目知识列表后重试；不要假设该条目仍然存在。");
};

/** 人类写入没有治理流程，用内容与身份的确定性摘要占位，保持既有的 64 位十六进制约束。 */
function humanGovernanceHash(input: { projectId: string; itemId: string; version: number; contentHash: string }): string {
  return sha256(canonical({ kind: "human-authored", ...input }));
}

export async function createHumanKnowledgeItem(db: KnowledgeDb, author: KnowledgeAuthor, candidate: KnowledgeCandidate): Promise<KnowledgeWriteResult> {
  const blob = await writeKnowledgeBlob(db, candidate);
  return db.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`knowledge-human:${author.projectId}:${candidate.kind}:${candidate.logical_key}`}))`;
    const [existing] = await tx`SELECT id FROM project_knowledge_items
      WHERE project_id=${author.projectId} AND kind=${candidate.kind} AND logical_key=${candidate.logical_key}`;
    if (existing) {
      throw new KnowledgeOperationError("KNOWLEDGE_BASE_CONFLICT", "同名标识的知识已存在，请改用编辑或换一个标识", "model_correctable", "改用已有条目编辑入口，或换一个 logically unique 的 logical_key 后重试。");
    }
    const [item] = await tx`INSERT INTO project_knowledge_items(project_id,kind,logical_key,title,keywords_json)
      VALUES(${author.projectId},${candidate.kind},${candidate.logical_key},${candidate.title},${tx.json(candidate.keywords ?? [])}) RETURNING id`;
    const itemId = String(item!.id);
    // SAFETY: postgres.js 的事务句柄与连接句柄共用同一 SQL 接口；这里只借用它写同一事务内的 blob 元数据。
    const blobDb = tx as unknown as KnowledgeDb;
    await registerKnowledgeBlob(blobDb, blob.hash, blob.bytes);
    const [version] = await tx`INSERT INTO project_knowledge_versions(project_id,item_id,version,content_sha256,created_by_type,created_by,sources_json,governance_hash)
      VALUES(${author.projectId},${itemId},1,${blob.hash},'human',${author.id},'[]'::jsonb,${humanGovernanceHash({ projectId: author.projectId, itemId, version: 1, contentHash: blob.hash })}) RETURNING id,version`;
    await tx`UPDATE project_knowledge_items SET status='active',active_version_id=${String(version!.id)},generation=generation+1,updated_at=now() WHERE id=${itemId}`;
    return { item_ref: itemId, version_ref: String(version!.id), version: Number(version!.version) };
  });
}

export interface KnowledgeRevisionInput {
  title: string;
  content?: string;
  files?: unknown;
  /** 未传表示沿用基准版本的关键词；显式 [] 才表示清空。 */
  keywords?: string[];
  /** 可选的修订原因：仅在提供时与版本一起保存，不强制填写。 */
  reason?: string;
}

async function readableHumanItem(db: KnowledgeDb, author: KnowledgeAuthor, itemId: string) {
  const keys = await readableVersionKeysJson(db, author.actor, author.projectId);
  const [item] = await db<Array<{
    kind: string; logical_key: string; status: string; active_version_id: string | null;
    retired_reason: string | null; updated_at: Date; base_version: number | null; base_revoked_at: Date | null;
  }>>`SELECT i.kind, i.logical_key, i.status, i.active_version_id, i.retired_reason, i.updated_at,
      v.version AS base_version, v.revoked_at AS base_revoked_at
    FROM project_knowledge_items i
    LEFT JOIN project_knowledge_versions v ON v.project_id=i.project_id AND v.item_id=i.id AND v.id=i.active_version_id
    WHERE i.project_id=${author.projectId} AND i.id=${itemId} AND ${publicKnowledgeItem(db)}
      AND (i.active_version_id IS NULL OR (v.id IS NOT NULL AND ${publicKnowledgeVersion(db)}))
      AND NOT EXISTS (
        SELECT 1 FROM project_knowledge_versions v WHERE v.project_id=i.project_id AND v.item_id=i.id
          AND (i.active_version_id IS NULL OR v.id=i.active_version_id)
          AND NOT (${readableVersionSources(db, keys)})
      )`;
  return item ?? notFound();
}

async function lockReadableHumanItem(tx: KnowledgeDb, author: KnowledgeAuthor, itemId: string) {
  const [locked] = await tx`SELECT id FROM project_knowledge_items WHERE project_id=${author.projectId} AND id=${itemId} FOR UPDATE`;
  if (!locked) return notFound();
  // 先拿到条目锁，再用新语句核对当前生效版本和来源，避免沿用等锁前的快照。
  return readableHumanItem(tx, author, itemId);
}

export async function reviseHumanKnowledgeItem(
  db: KnowledgeDb, author: KnowledgeAuthor, itemId: string, expectedVersion: number, input: KnowledgeRevisionInput,
): Promise<KnowledgeWriteResult> {
  // 读取正文和写入 CAS 前先校验来源，不持有条目锁。
  const snapshot = await readableHumanItem(db, author, itemId);
  refuseClosed(snapshot.status);
  if (!snapshot.active_version_id || !snapshot.base_version) {
    throw new KnowledgeOperationError("KNOWLEDGE_ITEM_NOT_FOUND", "知识条目没有可编辑的生效版本", "permanent_failure", "刷新条目后重试；没有生效版本时请新建条目。");
  }
  if (snapshot.base_revoked_at) {
    throw new KnowledgeOperationError("KNOWLEDGE_REVOKED", "基准版本已被撤回，不能再基于它编辑", "permanent_failure", "停止基于这个版本编辑；需要新内容请新建条目。");
  }
  // 读基准版本用于继承关键词与判断是否「仅元数据润色」（只改标题/关键词不清空负评票与闲置起点；
  // 正文或 Skill 附件发生任何字符/缩进变化一律按实质修订开启新一轮票池）。
  // 基准正文读失败必须让整笔编辑失败，不能静默清空关键词或把润色误判为实质修订。
  const baseCandidate = await readKnowledgeVersionContent(db, String(snapshot.active_version_id));
  const inherited = input.keywords ?? (Array.isArray(baseCandidate.keywords) ? baseCandidate.keywords : []);
  const candidate = KnowledgeCandidate.parse({
    kind: snapshot.kind, logical_key: snapshot.logical_key, title: input.title, keywords: inherited,
    ...(input.content === undefined ? {} : { content: input.content }),
    ...(input.files === undefined ? {} : { files: input.files }),
  });
  const isPolish = normalizeKnowledgeBody(baseCandidate) === normalizeKnowledgeBody(candidate);
  // CAS 写在锁外完成；事务内只登记元数据并切换生效版本。
  const blob = await writeKnowledgeBlob(db, candidate);
  const version = expectedVersion + 1;
  return db.begin(async (tx) => {
    // 加锁顺序与「版本撤回」一致：先锁版本行、再锁条目行，避免撤回与编辑互等。
    const [base] = await tx`SELECT version, revoked_at FROM project_knowledge_versions
      WHERE project_id=${author.projectId} AND id=${String(snapshot.active_version_id)} FOR UPDATE`;
    // SAFETY: 事务句柄支持下列查询与元数据登记，所有操作都在同一事务中。
    const blobDb = tx as unknown as KnowledgeDb;
    const locked = await lockReadableHumanItem(blobDb, author, itemId);
    refuseClosed(locked.status);
    if (String(locked.active_version_id ?? "") !== String(snapshot.active_version_id)
      || locked.kind !== snapshot.kind || locked.logical_key !== snapshot.logical_key) {
      throw new KnowledgeOperationError("KNOWLEDGE_VERSION_CONFLICT", "知识已被其他修改更新，请重新读取最新版本后再提交", "model_correctable", "重新读取条目最新版本，确认差异后用新的 expected_version 重新提交。");
    }
    if (!base || Number(base.version) !== expectedVersion || base.revoked_at) {
      throw new KnowledgeOperationError(base?.revoked_at ? "KNOWLEDGE_REVOKED" : "KNOWLEDGE_VERSION_CONFLICT",
        base?.revoked_at ? "基准版本已被撤回，不能再基于它编辑" : "知识已被其他修改更新，请重新读取最新版本后再提交",
        base?.revoked_at ? "permanent_failure" : "model_correctable",
        base?.revoked_at ? "停止基于这个版本编辑；需要新内容请新建条目。" : "重新读取条目最新版本，确认差异后用新的 expected_version 重新提交。");
    }
    await registerKnowledgeBlob(blobDb, blob.hash, blob.bytes);
    const [created] = await tx`INSERT INTO project_knowledge_versions(project_id,item_id,version,content_sha256,created_by_type,created_by,revision_reason,sources_json,governance_hash)
      SELECT project_id,item_id,${version},${blob.hash},'human',${author.id},${input.reason ?? null},sources_json,
        ${humanGovernanceHash({ projectId: author.projectId, itemId, version, contentHash: blob.hash })}
      FROM project_knowledge_versions WHERE project_id=${author.projectId} AND item_id=${itemId} AND id=${snapshot.active_version_id}
      RETURNING id,version`;
    if (isPolish) {
      await recordVersionPolishAudit(blobDb, {
        projectId: author.projectId,
        itemId,
        baseVersionId: String(snapshot.active_version_id),
        newVersionId: String(created!.id),
        actorId: `human:${author.id}`,
      });
    }
    await tx`UPDATE project_knowledge_items SET status='active',retired_reason=NULL,active_version_id=${String(created!.id)},title=${candidate.title},keywords_json=${tx.json(candidate.keywords ?? [])},generation=generation+1,updated_at=now() WHERE id=${itemId}`;
    return { item_ref: itemId, version_ref: String(created!.id), version: Number(created!.version) };
  });
}

export async function archiveHumanKnowledgeItem(db: KnowledgeDb, author: KnowledgeAuthor, itemId: string): Promise<{ item_ref: string; status: "retired" }> {
  await readableHumanItem(db, author, itemId);
  return db.begin(async (txRaw) => {
    // SAFETY: 只借用事务句柄执行 SQL 和写入同一事务的审计，不在其中开启新事务。
    const tx = txRaw as unknown as KnowledgeDb;
    const item = await lockReadableHumanItem(tx, author, itemId);
    if (item.status === "draft") return notFound();
    if (item.status === "revoked") {
      throw new KnowledgeOperationError("KNOWLEDGE_REVOKED", "该知识条目已被撤回，不能再下架", "permanent_failure", "停止操作这个条目；撤回由安全流程处理，不能通过下架绕过。");
    }
    if (item.status === "retired") return { item_ref: itemId, status: "retired" as const };
    await tx`UPDATE project_knowledge_items SET status='retired',retired_reason='archived_by_user',generation=generation+1,updated_at=now() WHERE id=${itemId}`;
    await recordDurableSystemAudit({
      action: "project_knowledge.archived",
      projectId: author.projectId,
      resourceType: "project_knowledge_item",
      resourceId: itemId,
      actorId: `human:${author.id}`,
      before: { status: item.status },
      after: { status: "retired", retired_reason: "archived_by_user" },
    }, tx);
    return { item_ref: itemId, status: "retired" as const };
  });
}

export async function restoreHumanKnowledgeItem(
  db: KnowledgeDb,
  author: KnowledgeAuthor,
  itemId: string,
  options: { reason?: string; now?: Date } = {},
): Promise<{ item_ref: string; status: "active" }> {
  await readableHumanItem(db, author, itemId);
  const now = options.now ?? new Date();
  return db.begin(async (txRaw) => {
    const tx = txRaw as unknown as KnowledgeDb;
    const item = await lockReadableHumanItem(tx, author, itemId);
    if (item.status !== "retired" || !item.active_version_id
      || !item.retired_reason || !RESTORABLE_RETIRED_REASONS.has(item.retired_reason)) {
      throw new KnowledgeOperationError("KNOWLEDGE_RESTORE_DENIED", "只有用户下架或宽限期内自动下架的条目可以恢复；评测淘汰或撤回的条目不能直接恢复", "permanent_failure", "不要通过恢复绕过评测淘汰或安全撤回；需要新内容请新建条目。");
    }
    const [version] = await tx<Array<{ id: string; revoked_at: Date | null }>>`
      SELECT id, revoked_at FROM project_knowledge_versions
      WHERE project_id=${author.projectId} AND id=${item.active_version_id} FOR SHARE`;
    if (!version || version.revoked_at) {
      throw new KnowledgeOperationError("KNOWLEDGE_RESTORE_DENIED", "活跃版本已被撤回或不可用，无法恢复", "permanent_failure", "停止恢复这个条目；需要新内容请新建条目。");
    }
    if (AUTO_RETIRED_REASONS.has(item.retired_reason)) {
      const policy = await readGlobalRetirementPolicy(tx, now);
      const retiredAt = await readItemRetiredAt(tx, author.projectId, itemId, new Date(item.updated_at));
      const grace = computeGraceWindow(retiredAt, policy.graceDays, now);
      if (!grace.in_grace_period) {
        throw new KnowledgeOperationError("KNOWLEDGE_GRACE_EXPIRED", "自动下架已超过宽限期，不能直接恢复", "permanent_failure", "宽限期已过；如需重新启用该知识请新建条目并经过正常评审。");
      }
    }
    await tx`UPDATE project_knowledge_items SET status='active',retired_reason=NULL,generation=generation+1,updated_at=now() WHERE id=${itemId}`;
    await recordDurableSystemAudit({
      action: KNOWLEDGE_AUDIT_RESTORED,
      projectId: author.projectId,
      resourceType: "project_knowledge_item",
      resourceId: itemId,
      actorId: `human:${author.id}`,
      before: { status: "retired", retired_reason: item.retired_reason, active_version_id: item.active_version_id },
      after: {
        status: "active",
        previous_retired_reason: item.retired_reason,
        active_version_id: item.active_version_id,
        reason: options.reason ?? null,
      },
    }, tx);
    return { item_ref: itemId, status: "active" as const };
  });
}
