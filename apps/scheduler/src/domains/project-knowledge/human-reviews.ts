import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../../audit.js";
import { actorHasScope, type Actor } from "../../auth.js";
import { sql } from "../../db.js";
import { validationHttpError } from "../../http-validation-error.js";
import { projectScopeAllows } from "../../project-scope.js";
import { CLOSEOUT_EVALUATION_PREFIX } from "./closeout-evaluation-key.js";
import type { KnowledgeDb } from "./types.js";
import { readableVersionKeysJson, readableVersionSources } from "./version-visibility.js";

export const HUMAN_REVIEW_VOTES = ["up", "down"] as const;
export type HumanReviewVote = (typeof HUMAN_REVIEW_VOTES)[number];

export interface HumanReviewSummary {
  up: number;
  down: number;
  comment_count: number;
  my_vote: HumanReviewVote | null;
  my_comment: string | null;
}

export interface HumanReviewItem {
  id: string;
  actor_name: string;
  vote: HumanReviewVote;
  comment: string | null;
  is_mine: boolean;
  created_at: string;
  updated_at: string;
}

export const EMPTY_HUMAN_REVIEW_SUMMARY: HumanReviewSummary = {
  up: 0,
  down: 0,
  comment_count: 0,
  my_vote: null,
  my_comment: null,
};

const Id = z.string().uuid();
const Page = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const HumanReviewUpsertBody = z.object({
  vote: z.enum(HUMAN_REVIEW_VOTES),
  comment: z.string().trim().max(1000).nullable().optional(),
}).strict();

export function normalizeHumanReviewComment(
  comment: string | null | undefined,
): { provided: boolean; value: string | null } {
  if (comment === undefined) return { provided: false, value: null };
  if (comment === null) return { provided: true, value: null };
  const trimmed = comment.trim();
  return { provided: true, value: trimmed.length > 0 ? trimmed : null };
}

export function humanReviewActorIdentity(actor: Pick<Actor, "type" | "id" | "name">): {
  key: string;
  name: string;
} {
  const rawId = (actor.id ?? actor.name).trim();
  const key = `${actor.type}:${rawId || "unknown"}`.slice(0, 200);
  const name = (actor.name.trim() || actor.id?.trim() || actor.type).slice(0, 200);
  return { key, name };
}

function access(req: FastifyRequest, reply: FastifyReply, projectId: string, write = false): boolean {
  if (
    !projectScopeAllows(req.actor?.projectId ?? null, projectId)
    || !req.actor
    || !actorHasScope(req.actor, write ? "projects:write" : "projects:read")
    || (write && req.actor.role === "viewer")
  ) {
    reply.code(403).send({ error_code: "KNOWLEDGE_SCOPE_DENIED", error: "项目知识访问被拒绝" });
    return false;
  }
  return true;
}

function errorReply(reply: FastifyReply, error: unknown): FastifyReply {
  const validation = validationHttpError(error);
  if (validation) return reply.code(validation.statusCode).send(validation.body);
  return reply.code(500).send({ error_code: "KNOWLEDGE_MANAGEMENT_ERROR", error: "知识管理请求失败" });
}

function publicKnowledgeVersionSql(db: KnowledgeDb) {
  return db`NOT EXISTS (SELECT 1 FROM project_knowledge_proposals p JOIN project_knowledge_work w ON w.id=p.work_id
    WHERE p.project_id=v.project_id AND p.candidate_version_id=v.id AND w.trigger_key LIKE ${CLOSEOUT_EVALUATION_PREFIX + "%"})`;
}

function publicKnowledgeItemSql(db: KnowledgeDb) {
  return db`(i.active_version_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM project_knowledge_versions v WHERE v.project_id=i.project_id AND v.item_id=i.id AND NOT (${publicKnowledgeVersionSql(db)})))`;
}

async function itemVisibleForActor(
  db: KnowledgeDb,
  projectId: string,
  itemId: string,
  actor: Actor | undefined,
): Promise<boolean> {
  const [item] = await db<Array<{ id: string; active_version_id: string | null }>>`
    SELECT i.id, i.active_version_id
    FROM project_knowledge_items i
    WHERE i.project_id = ${projectId}
      AND i.id = ${itemId}
      AND ${publicKnowledgeItemSql(db)}`;
  if (!item) return false;
  if (!item.active_version_id) return true;
  const keysText = await readableVersionKeysJson(db, actor, projectId);
  const [visible] = await db<Array<{ ok: boolean }>>`
    SELECT ${readableVersionSources(db, keysText)} AS ok
    FROM project_knowledge_versions v
    WHERE v.id = ${item.active_version_id}`;
  return Boolean(visible?.ok);
}

/**
 * 批量读取知识条目的人工点赞/踩/评语摘要与当前操作者投票状态。
 * 与 Agent 使用记录（project_knowledge_usages）和自动淘汰完全隔离。
 */
export async function readHumanReviewSummaries(
  db: KnowledgeDb,
  projectId: string,
  itemIds: string[],
  actor: Actor | undefined,
): Promise<Map<string, HumanReviewSummary>> {
  const summaries = new Map<string, HumanReviewSummary>();
  if (!itemIds.length) return summaries;
  const actorKey = actor ? humanReviewActorIdentity(actor).key : "";
  const rows = await db<Array<{
    item_id: string;
    up_count: number;
    down_count: number;
    comment_count: number;
    my_vote: string | null;
    my_comment: string | null;
  }>>`
    SELECT
      item_id::text AS item_id,
      count(*) FILTER (WHERE vote = 'up')::int AS up_count,
      count(*) FILTER (WHERE vote = 'down')::int AS down_count,
      count(*) FILTER (WHERE comment IS NOT NULL)::int AS comment_count,
      max(vote) FILTER (WHERE actor_key = ${actorKey}) AS my_vote,
      max(comment) FILTER (WHERE actor_key = ${actorKey}) AS my_comment
    FROM project_knowledge_human_reviews
    WHERE project_id = ${projectId}
      AND item_id = ANY(${itemIds}::uuid[])
    GROUP BY item_id`;
  for (const row of rows) {
    summaries.set(String(row.item_id), {
      up: Number(row.up_count) || 0,
      down: Number(row.down_count) || 0,
      comment_count: Number(row.comment_count) || 0,
      my_vote: row.my_vote === "up" || row.my_vote === "down" ? row.my_vote : null,
      my_comment: typeof row.my_comment === "string" ? row.my_comment : null,
    });
  }
  return summaries;
}

/** 知识条目人工点赞、踩与评语路由：读取要求 projects:read，写入要求 projects:write 且非 viewer。 */
export function registerHumanKnowledgeReviewRoutes(
  app: FastifyInstance,
  deps: { db?: KnowledgeDb; recordAudit?: typeof audit } = {},
): void {
  const db = deps.db ?? sql;
  const recordAudit = deps.recordAudit ?? audit;

  app.get("/projects/:id/knowledge/:itemId/human-reviews", async (req, reply) => {
    try {
      const { id, itemId } = req.params as { id: string; itemId: string };
      const projectId = Id.parse(id);
      const parsedItemId = Id.parse(itemId);
      if (!access(req, reply, projectId)) return;
      if (!(await itemVisibleForActor(db, projectId, parsedItemId, req.actor))) {
        return reply.code(404).send({ error_code: "KNOWLEDGE_ITEM_NOT_FOUND" });
      }
      const page = Page.parse(req.query);
      const actorKey = req.actor ? humanReviewActorIdentity(req.actor).key : "";
      const summary = (await readHumanReviewSummaries(db, projectId, [parsedItemId], req.actor)).get(parsedItemId)
        ?? { ...EMPTY_HUMAN_REVIEW_SUMMARY };
      const rows = await db<Array<{
        id: string;
        actor_key: string;
        actor_name: string;
        vote: HumanReviewVote;
        comment: string | null;
        created_at: string;
        updated_at: string;
      }>>`
        SELECT id, actor_key, actor_name, vote, comment, created_at, updated_at
        FROM project_knowledge_human_reviews
        WHERE project_id = ${projectId}
          AND item_id = ${parsedItemId}
        ORDER BY updated_at DESC, id DESC
        LIMIT ${page.limit + 1} OFFSET ${page.offset}`;
      const items: HumanReviewItem[] = rows.slice(0, page.limit).map((row) => ({
        id: String(row.id),
        actor_name: String(row.actor_name),
        vote: row.vote,
        comment: row.comment ?? null,
        is_mine: row.actor_key === actorKey,
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
      }));
      return {
        summary,
        items,
        next_offset: rows.length > page.limit ? page.offset + page.limit : null,
      };
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.put("/projects/:id/knowledge/:itemId/human-review", async (req, reply) => {
    try {
      const { id, itemId } = req.params as { id: string; itemId: string };
      const projectId = Id.parse(id);
      const parsedItemId = Id.parse(itemId);
      if (!access(req, reply, projectId, true)) return;
      if (!(await itemVisibleForActor(db, projectId, parsedItemId, req.actor))) {
        return reply.code(404).send({ error_code: "KNOWLEDGE_ITEM_NOT_FOUND" });
      }
      const body = HumanReviewUpsertBody.parse(req.body ?? {});
      const comment = normalizeHumanReviewComment(body.comment);
      const identity = humanReviewActorIdentity(req.actor!);
      const [saved] = await db<Array<{
        id: string;
        actor_name: string;
        vote: HumanReviewVote;
        comment: string | null;
        created_at: string;
        updated_at: string;
      }>>`
        INSERT INTO project_knowledge_human_reviews (project_id, item_id, actor_key, actor_name, vote, comment)
        VALUES (${projectId}, ${parsedItemId}, ${identity.key}, ${identity.name}, ${body.vote}, ${comment.value})
        ON CONFLICT (project_id, item_id, actor_key) DO UPDATE SET
          actor_name = EXCLUDED.actor_name,
          vote = EXCLUDED.vote,
          comment = CASE WHEN ${comment.provided} THEN EXCLUDED.comment ELSE project_knowledge_human_reviews.comment END,
          updated_at = now()
        RETURNING id, actor_name, vote, comment, created_at, updated_at`;
      const summary = (await readHumanReviewSummaries(db, projectId, [parsedItemId], req.actor)).get(parsedItemId)
        ?? { ...EMPTY_HUMAN_REVIEW_SUMMARY };
      await recordAudit(req, {
        action: "project_knowledge.human_review_upsert",
        projectId,
        resourceType: "project_knowledge_item",
        resourceId: parsedItemId,
        after: {
          review_id: String(saved!.id),
          vote: saved!.vote,
          has_comment: saved!.comment !== null,
        },
      });
      return {
        summary,
        review: {
          id: String(saved!.id),
          actor_name: String(saved!.actor_name),
          vote: saved!.vote,
          comment: saved!.comment ?? null,
          is_mine: true,
          created_at: String(saved!.created_at),
          updated_at: String(saved!.updated_at),
        },
      };
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.delete("/projects/:id/knowledge/:itemId/human-review", async (req, reply) => {
    try {
      const { id, itemId } = req.params as { id: string; itemId: string };
      const projectId = Id.parse(id);
      const parsedItemId = Id.parse(itemId);
      if (!access(req, reply, projectId, true)) return;
      if (!(await itemVisibleForActor(db, projectId, parsedItemId, req.actor))) {
        return reply.code(404).send({ error_code: "KNOWLEDGE_ITEM_NOT_FOUND" });
      }
      const identity = humanReviewActorIdentity(req.actor!);
      const [deleted] = await db<Array<{ id: string; vote: HumanReviewVote }>>`
        DELETE FROM project_knowledge_human_reviews
        WHERE project_id = ${projectId}
          AND item_id = ${parsedItemId}
          AND actor_key = ${identity.key}
        RETURNING id, vote`;
      const summary = (await readHumanReviewSummaries(db, projectId, [parsedItemId], req.actor)).get(parsedItemId)
        ?? { ...EMPTY_HUMAN_REVIEW_SUMMARY };
      if (deleted) {
        await recordAudit(req, {
          action: "project_knowledge.human_review_delete",
          projectId,
          resourceType: "project_knowledge_item",
          resourceId: parsedItemId,
          after: { review_id: String(deleted.id), previous_vote: deleted.vote },
        });
      }
      return { summary, removed: Boolean(deleted) };
    } catch (error) {
      return errorReply(reply, error);
    }
  });
}
