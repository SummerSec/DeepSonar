import { z } from "zod";
import type { KnowledgeDb } from "./types.js";

export const KNOWLEDGE_LIST_SORTS = [
  "helpful",
  "updated",
  "human_up",
  "human_down",
  "adoptions",
  "hits",
  "reads",
  "inapplicable",
  "failure",
  "unrated",
] as const;

export const KNOWLEDGE_LIST_ORDERS = ["desc", "asc"] as const;

export type KnowledgeListSort = (typeof KNOWLEDGE_LIST_SORTS)[number];
export type KnowledgeListOrder = (typeof KNOWLEDGE_LIST_ORDERS)[number];

export const DEFAULT_KNOWLEDGE_LIST_SORT: KnowledgeListSort = "helpful";
export const DEFAULT_KNOWLEDGE_LIST_ORDER: KnowledgeListOrder = "desc";

export const KnowledgeListSortSchema = z.enum(KNOWLEDGE_LIST_SORTS);
export const KnowledgeListOrderSchema = z.enum(KNOWLEDGE_LIST_ORDERS);

/**
 * 知识目录排序聚合：
 * - `human_up` / `human_down` 聚合条目人工点赞与点踩（project_knowledge_human_reviews）；
 * - `hits` 聚合当前可见生效版本的搜索命中数（project_knowledge_search_hits）；
 * - `helpful` / `inapplicable` / `failure` / `unrated` / `adoptions` / `reads`
 *   与卡片 `feedback` / `usage` 同口径，仅统计当前可见生效版本且归属项目自身的使用记录。
 * 排序在分页（LIMIT / OFFSET）前下推到 SQL，不跨项目混票、不改变权限过滤。
 */
export function knowledgeSortJoinSql(db: KnowledgeDb, sort: KnowledgeListSort) {
  if (sort === "updated") return db``;
  if (sort === "human_up" || sort === "human_down") {
    return db`LEFT JOIN LATERAL (
      SELECT
        count(*) FILTER (WHERE hr.vote = 'up')::int AS human_up_count,
        count(*) FILTER (WHERE hr.vote = 'down')::int AS human_down_count
      FROM project_knowledge_human_reviews hr
      WHERE hr.project_id = i.project_id
        AND hr.item_id = i.id
    ) sort_metrics ON true`;
  }
  if (sort === "hits") {
    return db`LEFT JOIN LATERAL (
      SELECT
        count(*)::int AS hit_count
      FROM project_knowledge_search_hits h
      WHERE v.id IS NOT NULL
        AND h.project_id = i.project_id
        AND h.version_id = v.id
    ) sort_metrics ON true`;
  }
  return db`LEFT JOIN LATERAL (
    SELECT
      count(*)::int AS read_count,
      count(*) FILTER (WHERE u.feedback_json->>'outcome' = 'success')::int AS helpful_count,
      count(*) FILTER (WHERE u.feedback_json->>'outcome' = 'inapplicable')::int AS inapplicable_count,
      count(*) FILTER (WHERE u.feedback_json->>'outcome' = 'failure')::int AS failure_count,
      count(*) FILTER (
        WHERE u.feedback_json IS NULL
           OR COALESCE(u.feedback_json->>'outcome', '') NOT IN ('success', 'failure', 'inapplicable')
      )::int AS unrated_count,
      count(*) FILTER (
        WHERE u.feedback_json->'adopted' = 'true'::jsonb
          AND jsonb_array_length(
            CASE WHEN jsonb_typeof(u.feedback_json->'evidence_refs') = 'array'
              THEN u.feedback_json->'evidence_refs'
              ELSE '[]'::jsonb
            END
          ) > 0
      )::int AS adoption_count
    FROM project_knowledge_usages u
    WHERE v.id IS NOT NULL
      AND u.project_id = i.project_id
      AND u.owner_project_id = i.project_id
      AND u.version_id = v.id
  ) sort_metrics ON true`;
}

export function knowledgeSortOrderSql(
  db: KnowledgeDb,
  sort: KnowledgeListSort,
  order: KnowledgeListOrder = DEFAULT_KNOWLEDGE_LIST_ORDER,
) {
  const asc = order === "asc";
  switch (sort) {
    case "human_up":
      return asc
        ? db`COALESCE(sort_metrics.human_up_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.human_up_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "human_down":
      return asc
        ? db`COALESCE(sort_metrics.human_down_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.human_down_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "hits":
      return asc
        ? db`COALESCE(sort_metrics.hit_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.hit_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "helpful":
      return asc
        ? db`COALESCE(sort_metrics.helpful_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.helpful_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "inapplicable":
      return asc
        ? db`COALESCE(sort_metrics.inapplicable_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.inapplicable_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "adoptions":
      return asc
        ? db`COALESCE(sort_metrics.adoption_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.adoption_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "reads":
      return asc
        ? db`COALESCE(sort_metrics.read_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.read_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "failure":
      return asc
        ? db`COALESCE(sort_metrics.failure_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.failure_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "unrated":
      return asc
        ? db`COALESCE(sort_metrics.unrated_count, 0) ASC, i.updated_at DESC, i.id DESC`
        : db`COALESCE(sort_metrics.unrated_count, 0) DESC, i.updated_at DESC, i.id DESC`;
    case "updated":
      return asc
        ? db`i.updated_at ASC, i.id ASC`
        : db`i.updated_at DESC, i.id DESC`;
  }
}
