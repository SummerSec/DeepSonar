import { recordHumanSearch } from "./human-access.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorHasScope } from "../../auth.js";
import { sql } from "../../db.js";
import { projectScopeAllows } from "../../project-scope.js";
import { readStoredKnowledgeBlob } from "./blobs.js";
import { EMPTY_HUMAN_REVIEW_SUMMARY, readHumanReviewSummaries } from "./human-reviews.js";
import {
  DEFAULT_KNOWLEDGE_LIST_ORDER,
  DEFAULT_KNOWLEDGE_LIST_SORT,
  KnowledgeListOrderSchema,
  KnowledgeListSortSchema,
  knowledgeSortJoinSql,
  knowledgeSortOrderSql,
} from "./list-sort.js";
import {
  EMPTY_ELIGIBILITY,
  EMPTY_FEEDBACK,
  errorReply,
  knowledgeCardFacts,
  recordField,
} from "./routes.js";
import type { KnowledgeDb } from "./types.js";
import { EMPTY_VERSION_USAGE, UNAVAILABLE_VERSION_USAGE, type VersionUsage } from "./version-usage.js";
import {
  publicKnowledgeItem, publicKnowledgeVersion, readableGlobalVersionKeysJson, readableVersionKeysJson, readableVersionSources,
} from "./version-visibility.js";

const Id = z.string().uuid();
const CanvasId = z.string().trim().min(1).max(200);
const Page = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
const GlobalList = Page.extend({
  project_id: Id.optional(),
  kind: z.enum(["memory", "skill"]).optional(),
  status: z.enum(["draft", "active", "stale", "retired", "revoked"]).optional(),
  query: z.string().trim().max(200).optional(),
  sort: KnowledgeListSortSchema.default(DEFAULT_KNOWLEDGE_LIST_SORT),
  order: KnowledgeListOrderSchema.default(DEFAULT_KNOWLEDGE_LIST_ORDER),
});
const TaskList = Page.extend({
  kind: z.enum(["memory", "skill"]).optional(),
  query: z.string().trim().max(200).optional(),
});

type Row = Record<string, unknown>;

function escapeLike(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

export function matchesTaskKnowledgeQuery(
  item: { pinned_title: string | null; current_title: string | null; logical_key: string },
  query: string,
): boolean {
  const needle = query.toLowerCase();
  return [item.pinned_title, item.current_title, item.logical_key].some((field) => field?.toLowerCase().includes(needle));
}

function summaryFromCandidate(candidate: unknown): string | null {
  if (typeof candidate !== "object" || candidate === null || !("content" in candidate)) return null;
  const content = (candidate as { content?: unknown }).content;
  if (typeof content !== "string") return null;
  const trimmed = content.replace(/\s+/gu, " ").trim();
  return trimmed ? trimmed.slice(0, 240) : null;
}

/**
 * #1609 P2-8 / #1257：全局与任务视角的只读知识目录入口。
 *
 * - `GET /knowledge`：按当前身份授权范围跨项目查询知识目录，项目作用域与版本来源可见性一律下推到分页前；
 * - `GET /canvases/:id/knowledge`：按任务画布返回本轮创建、修订与使用的固定版本（pinned version），
 *   后续对当前版本的编辑不会改写任务视角的历史版本指针与历史正文。
 */
export function registerKnowledgeMultiViewRoutes(
  app: FastifyInstance,
  deps: { db?: KnowledgeDb } = {},
): void {
  const db = deps.db ?? sql;

  app.get("/knowledge", async (req, reply) => {
    try {
      if (!req.actor || !actorHasScope(req.actor, "projects:read")) {
        return reply.code(403).send({ error_code: "KNOWLEDGE_SCOPE_DENIED", error: "跨项目知识访问被拒绝" });
      }
      const input = GlobalList.parse(req.query);
      const actorProjectId = req.actor.projectId ?? null;
      if (input.project_id && !projectScopeAllows(actorProjectId, input.project_id)) {
        return reply.code(403).send({ error_code: "KNOWLEDGE_SCOPE_DENIED", error: "项目知识访问被拒绝" });
      }
      const effectiveProjectId = input.project_id ?? actorProjectId;
      const pattern = input.query ? escapeLike(input.query) : null;
      const keysText = await readableGlobalVersionKeysJson(db, req.actor, effectiveProjectId);

      const rows = await db<Row[]>`SELECT i.id,i.project_id,p.name AS project_name,i.kind,i.logical_key,i.title,i.keywords_json,
          i.status,i.active_version_id,i.generation,i.created_at,i.updated_at,
          v.version,v.content_sha256
        FROM project_knowledge_items i
        JOIN projects p ON p.id=i.project_id AND p.status<>'archived'
        LEFT JOIN project_knowledge_versions v ON v.id=i.active_version_id AND v.project_id=i.project_id
          AND ${publicKnowledgeVersion(db)}
        ${knowledgeSortJoinSql(db, input.sort)}
        WHERE (${effectiveProjectId}::uuid IS NULL OR i.project_id=${effectiveProjectId})
          AND ${publicKnowledgeItem(db)}
          AND (
            i.active_version_id IS NULL
            OR (v.id IS NOT NULL AND ${readableVersionSources(db, keysText)})
            OR (v.id IS NULL AND EXISTS (SELECT 1 FROM project_knowledge_versions v
              WHERE v.id=i.active_version_id AND ${readableVersionSources(db, keysText)}))
          )
          AND (${input.kind ?? null}::text IS NULL OR i.kind=${input.kind ?? null})
          AND (${input.status ?? null}::text IS NULL OR i.status=${input.status ?? null})
          AND (${pattern}::text IS NULL OR i.title ILIKE ${pattern} ESCAPE '\\'
            OR i.logical_key ILIKE ${pattern} ESCAPE '\\'
            OR p.name ILIKE ${pattern} ESCAPE '\\'
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(i.keywords_json) kw WHERE kw ILIKE ${pattern} ESCAPE '\\'))
        ORDER BY ${knowledgeSortOrderSql(db, input.sort, input.order)} LIMIT ${input.limit + 1} OFFSET ${input.offset}`;

      const page = rows.slice(0, input.limit);
      const byProject = new Map<string, Row[]>();
      for (const row of page) {
        const pid = String(row.project_id);
        const list = byProject.get(pid);
        if (list) list.push(row);
        else byProject.set(pid, [row]);
      }

      const hydratedById = new Map<string, Row>();
      await Promise.all(
        [...byProject.entries()].map(async ([pid, group]) => {
          const [{ summaries, feedback, eligibility, usage, usageAvailable }, humanReviews] = await Promise.all([
            knowledgeCardFacts(db, pid, group),
            readHumanReviewSummaries(
              db,
              pid,
              group.map((row) => String(row.id)),
              req.actor,
            ),
          ]);
          const usageFor = (versionId: string | null): VersionUsage =>
            !usageAvailable
              ? UNAVAILABLE_VERSION_USAGE
              : versionId ? usage.get(versionId) ?? EMPTY_VERSION_USAGE : EMPTY_VERSION_USAGE;
          for (const row of group) {
            const activeVersionId = typeof row.active_version_id === "string" ? String(row.active_version_id) : null;
            hydratedById.set(String(row.id), {
              ...row,
              project_name: String(row.project_name),
              summary: typeof row.content_sha256 === "string" ? summaries.get(row.content_sha256) ?? null : null,
              feedback: activeVersionId ? feedback.get(activeVersionId) ?? EMPTY_FEEDBACK : EMPTY_FEEDBACK,
              eligibility: activeVersionId ? eligibility.get(activeVersionId) ?? EMPTY_ELIGIBILITY : EMPTY_ELIGIBILITY,
              usage: usageFor(activeVersionId),
              human_reviews: humanReviews.get(String(row.id)) ?? { ...EMPTY_HUMAN_REVIEW_SUMMARY },
            });
          }
        }),
      );

      const items = page.map((row) => hydratedById.get(String(row.id)) ?? row);
      const accessStatus = await recordHumanSearch(db, req.actor, input.query, page);
      return { ...accessStatus, items, next_offset: rows.length > input.limit ? input.offset + input.limit : null };
    } catch (error) {
      return errorReply(reply, error);
    }
  });

  app.get("/canvases/:id/knowledge", async (req, reply) => {
    try {
      const canvasId = CanvasId.parse((req.params as { id: string }).id);
      const [canvas] = await db<Array<{ id: string; project_id: string; project_name: string }>>`
        SELECT c.id, c.project_id, p.name AS project_name
        FROM canvases c
        JOIN projects p ON p.id = c.project_id
        WHERE c.id = ${canvasId}`;
      if (!canvas) {
        return reply.code(404).send({ error_code: "CANVAS_NOT_FOUND", error: "任务画布不存在" });
      }
      const projectId = String(canvas.project_id);
      if (!req.actor || !actorHasScope(req.actor, "projects:read") || !projectScopeAllows(req.actor.projectId ?? null, projectId)) {
        return reply.code(403).send({ error_code: "KNOWLEDGE_SCOPE_DENIED", error: "项目知识访问被拒绝" });
      }
      const input = TaskList.parse(req.query);
      const keysText = await readableVersionKeysJson(db, req.actor, projectId);

      // 固定版本决定行是否可见；当前版本只在独立授权后补充元数据。
      const rows = db<Row[]>`
        WITH task_links AS (
          SELECT v.item_id, v.id AS pinned_version_id,
            CASE WHEN v.version = 1 THEN 'created' ELSE 'revised' END AS relation,
            false AS adopted,
            v.created_at AS linked_at
          FROM project_knowledge_versions v
          JOIN jobs j ON j.id = v.creator_job_id AND j.project_id = v.project_id
          WHERE j.canvas_id = ${canvasId} AND v.project_id = ${projectId}
          UNION ALL
          SELECT v.item_id, v.id AS pinned_version_id,
            'used' AS relation,
            COALESCE(u.feedback_json->'adopted' = 'true'::jsonb, false) AS adopted,
            u.created_at AS linked_at
          FROM project_knowledge_usages u
          JOIN jobs j ON j.id = u.job_id AND j.project_id = u.project_id
          JOIN project_knowledge_versions v ON v.id = u.version_id AND v.project_id = u.owner_project_id
          WHERE j.canvas_id = ${canvasId}
            AND u.project_id = ${projectId}
            AND u.owner_project_id = ${projectId}
        ),
        grouped AS (
          SELECT item_id, pinned_version_id,
            array_agg(DISTINCT relation ORDER BY relation) AS relations,
            bool_or(adopted) AS adopted,
            max(linked_at) AS linked_at
          FROM task_links
          GROUP BY item_id, pinned_version_id
        )
        SELECT i.id, i.project_id, i.kind, i.logical_key,
          av.title AS current_title, av.status AS current_status, av.id AS current_active_version_id,
          av.generation, av.updated_at, av.version AS current_version,
          v.id AS pinned_version_id, v.version AS pinned_version, v.content_sha256 AS pinned_content_sha256,
          v.created_at AS pinned_created_at, v.revoked_at AS pinned_revoked_at,
          b.blob_uri, b.bytes, g.relations, g.adopted, g.linked_at
        FROM grouped g
        JOIN project_knowledge_items i ON i.id = g.item_id AND i.project_id = ${projectId}
        JOIN project_knowledge_versions v ON v.id = g.pinned_version_id AND v.project_id = i.project_id
          AND ${publicKnowledgeVersion(db)}
          AND ${readableVersionSources(db, keysText)}
        LEFT JOIN shared_asset_blobs b ON b.content_sha256 = v.content_sha256
        LEFT JOIN LATERAL (
          SELECT v.id, v.version, i.title, i.status, i.generation, i.updated_at
          FROM project_knowledge_versions v
          WHERE v.id = i.active_version_id
            AND v.project_id = i.project_id
            AND ${publicKnowledgeVersion(db)}
            AND ${readableVersionSources(db, keysText)}
        ) av ON true
        WHERE ${publicKnowledgeItem(db)}
          AND (${input.kind ?? null}::text IS NULL OR i.kind = ${input.kind ?? null})
        ORDER BY g.linked_at DESC, i.id DESC, v.version DESC
        LIMIT ${input.query ? null : input.limit + 1} OFFSET ${input.query ? 0 : input.offset}`;

      // 历史标题只在原文中。搜索时按序分批读，先匹配可见字段，再跳过命中项，读到下一页首条即停。
      const items = [];
      let skip = input.query ? input.offset : 0;
      let missingTitle = false;
      let more = false;
      batches: for await (const batch of rows.cursor(8)) {
        const candidates = new Map<string, Promise<unknown>>();
        const page = await Promise.all(batch.map(async (row) => {
          const hash = String(row.pinned_content_sha256);
          if (!candidates.has(hash) && typeof row.blob_uri === "string" && row.bytes != null) {
            candidates.set(hash, readStoredKnowledgeBlob({
              hash, uri: row.blob_uri, bytes: Number(row.bytes),
            }).catch(() => null));
          }
          const candidate = await candidates.get(hash);
          const pinnedTitle = recordField(candidate, "title");
          return {
            id: String(row.id),
            project_id: String(row.project_id),
            project_name: canvas.project_name,
            canvas_id: canvasId,
            kind: String(row.kind),
            logical_key: String(row.logical_key),
            title: pinnedTitle,
            pinned_title: pinnedTitle,
            pinned_content_missing: pinnedTitle === null,
            pinned_summary: pinnedTitle === null ? null : summaryFromCandidate(candidate),
            pinned_version_id: String(row.pinned_version_id),
            pinned_version: Number(row.pinned_version),
            pinned_content_sha256: hash,
            pinned_created_at: row.pinned_created_at,
            pinned_revoked_at: row.pinned_revoked_at,
            current_title: recordField(row, "current_title"),
            current_status: row.current_status,
            current_active_version_id: row.current_active_version_id,
            current_version: row.current_version,
            generation: row.generation === null ? null : Number(row.generation),
            updated_at: row.updated_at,
            relations: Array.isArray(row.relations) ? row.relations.map(String) : [],
            adopted: Boolean(row.adopted),
            linked_at: row.linked_at,
          };
        }));
        for (const item of page) {
          missingTitle ||= item.pinned_content_missing;
          if (input.query && !matchesTaskKnowledgeQuery(item, input.query)) continue;
          if (skip > 0) {
            skip -= 1;
            continue;
          }
          if (items.length === input.limit) { more = true; break batches; }
          items.push(item);
        }
      }
      const accessStatus = await recordHumanSearch(db, req.actor, input.query, items);
      if (more) return { ...accessStatus, items, next_offset: input.offset + input.limit };
      // 仅首次搜索确无命中时，说明已授权记录中有标题未能核对，不暴露数量或标识。
      if (input.query && !input.offset && !items.length && missingTitle) {
        return { items, next_offset: null, search_incomplete: true };
      }
      return { ...accessStatus, items, next_offset: null };
    } catch (error) {
      return errorReply(reply, error);
    }
  });
}
