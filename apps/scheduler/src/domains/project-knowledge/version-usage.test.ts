import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_VERSION_USAGE, UNAVAILABLE_VERSION_USAGE, versionUsageFromRows,
} from "./version-usage.js";
import {
  EMPTY_HUMAN_REVIEW_SUMMARY,
  HumanReviewUpsertBody,
  humanReviewActorIdentity,
  normalizeHumanReviewComment,
} from "./human-reviews.js";
import {
  KNOWLEDGE_LIST_ORDERS,
  KNOWLEDGE_LIST_SORTS,
  KnowledgeListOrderSchema,
  KnowledgeListSortSchema,
  knowledgeSortJoinSql,
  knowledgeSortOrderSql,
} from "./list-sort.js";
import type { KnowledgeDb } from "./types.js";

test("知识列表排序契约：全部排序条件与升降序校验、默认不额外连接、带稳定次级键", () => {
  assert.deepEqual([...KNOWLEDGE_LIST_SORTS], [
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
  ]);
  assert.deepEqual([...KNOWLEDGE_LIST_ORDERS], ["desc", "asc"]);
  for (const sort of KNOWLEDGE_LIST_SORTS) {
    assert.equal(KnowledgeListSortSchema.parse(sort), sort);
  }
  for (const order of KNOWLEDGE_LIST_ORDERS) {
    assert.equal(KnowledgeListOrderSchema.parse(order), order);
  }
  assert.throws(() => KnowledgeListSortSchema.parse("likes"));
  assert.throws(() => KnowledgeListOrderSchema.parse("random"));

  const fakeDb = ((strings: TemplateStringsArray) => strings.join("")) as unknown as KnowledgeDb;
  assert.equal(String(knowledgeSortJoinSql(fakeDb, "updated")), "");
  assert.match(String(knowledgeSortJoinSql(fakeDb, "human_up")), /FROM project_knowledge_human_reviews hr/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "human_down")), /hr\.vote = 'down'/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "hits")), /FROM project_knowledge_search_hits h/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "helpful")), /LEFT JOIN LATERAL/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "inapplicable")), /outcome' = 'inapplicable'/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "unrated")), /NOT IN \('success', 'failure', 'inapplicable'\)/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "reads")), /count\(\*\)::int AS read_count/u);
  assert.match(String(knowledgeSortJoinSql(fakeDb, "helpful")), /u\.owner_project_id = i\.project_id/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "updated", "desc")), /^i\.updated_at DESC, i\.id DESC$/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "updated", "asc")), /^i\.updated_at ASC, i\.id ASC$/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "human_up", "desc")), /human_up_count, 0\) DESC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "human_down", "asc")), /human_down_count, 0\) ASC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "hits", "desc")), /hit_count, 0\) DESC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "hits", "asc")), /hit_count, 0\) ASC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "helpful", "desc")), /helpful_count, 0\) DESC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "inapplicable", "desc")), /inapplicable_count, 0\) DESC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "unrated", "asc")), /unrated_count, 0\) ASC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "adoptions", "asc")), /adoption_count, 0\) ASC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "reads", "desc")), /read_count, 0\) DESC, i\.updated_at DESC, i\.id DESC/u);
  assert.match(String(knowledgeSortOrderSql(fakeDb, "failure", "asc")), /failure_count, 0\) ASC, i\.updated_at DESC, i\.id DESC/u);
});

test("人工点赞评价契约：严格字段校验、评语空白收敛、操作者身份稳定隔离", () => {
  assert.deepEqual(EMPTY_HUMAN_REVIEW_SUMMARY, {
    up: 0,
    down: 0,
    comment_count: 0,
    my_vote: null,
    my_comment: null,
  });
  assert.deepEqual(HumanReviewUpsertBody.parse({ vote: "up" }), { vote: "up" });
  assert.deepEqual(HumanReviewUpsertBody.parse({ vote: "down", comment: "  已过期，需核对  " }), {
    vote: "down",
    comment: "已过期，需核对",
  });
  assert.deepEqual(HumanReviewUpsertBody.parse({ vote: "up", comment: null }), { vote: "up", comment: null });
  assert.throws(() => HumanReviewUpsertBody.parse({ vote: "neutral" }));
  assert.throws(() => HumanReviewUpsertBody.parse({ vote: "up", extra: true }));
  assert.throws(() => HumanReviewUpsertBody.parse({ vote: "up", comment: "x".repeat(1001) }));

  assert.deepEqual(normalizeHumanReviewComment(undefined), { provided: false, value: null });
  assert.deepEqual(normalizeHumanReviewComment(null), { provided: true, value: null });
  assert.deepEqual(normalizeHumanReviewComment("   "), { provided: true, value: null });
  assert.deepEqual(normalizeHumanReviewComment(" 有效评语 "), { provided: true, value: "有效评语" });

  assert.deepEqual(
    humanReviewActorIdentity({ type: "user", id: "user-1", name: "Alice" }),
    { key: "user:user-1", name: "Alice" },
  );
  assert.deepEqual(
    humanReviewActorIdentity({ type: "api_token", id: "user-1", name: "TokenA" }),
    { key: "api_token:user-1", name: "TokenA" },
  );
  assert.deepEqual(
    humanReviewActorIdentity({ type: "bootstrap_admin", id: null, name: "bootstrap_admin" }),
    { key: "bootstrap_admin:bootstrap_admin", name: "bootstrap_admin" },
  );
});

test("#1321 版本使用统计：计数收敛、采纳不超过阅读、非法 id 丢弃", () => {
  const usage = versionUsageFromRows([
    { version_id: "v-1", reads: 4, adoptions: 2, hits: 7 },
    { version_id: "v-2", reads: "3", adoptions: "9", hits: "5" },
    { version_id: "v-3", reads: -5, adoptions: 1, hits: -1 },
    { version_id: "v-4", reads: 2.9, adoptions: 0 },
    { version_id: "", reads: 1, adoptions: 1 },
    { version_id: null, reads: 1, adoptions: 1 },
  ]);
  assert.deepEqual(usage.get("v-1"), { available: true, reads: 4, adoptions: 2, hits: 7 });
  assert.deepEqual(usage.get("v-2"), { available: true, reads: 3, adoptions: 3, hits: 5 }, "采纳数不得超过阅读数；命中与阅读分列");
  assert.deepEqual(usage.get("v-3"), { available: true, reads: 0, adoptions: 0, hits: 0 }, "负数不得变成计数");
  assert.deepEqual(usage.get("v-4"), { available: true, reads: 2, adoptions: 0, hits: 0 }, "小数向下取整；缺 hits 视为 0");
  assert.equal(usage.has(""), false);
  assert.equal(usage.size, 4);
});

test("#1321 真实零次与统计不可用必须可区分", () => {
  assert.deepEqual(EMPTY_VERSION_USAGE, { available: true, reads: 0, adoptions: 0, hits: 0 }, "零次使用是已知的 0");
  assert.deepEqual(UNAVAILABLE_VERSION_USAGE, { available: false, reads: null, adoptions: null, hits: null }, "统计失败不得报成 0");
  assert.equal(versionUsageFromRows([]).size, 0);
});
