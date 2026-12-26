import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_KNOWLEDGE_LIST_ORDER,
  DEFAULT_KNOWLEDGE_LIST_SORT,
  KNOWLEDGE_LIST_SORTS,
  KnowledgeListOrderSchema,
  KnowledgeListSortSchema,
  knowledgeSortJoinSql,
  knowledgeSortOrderSql,
} from "./list-sort.js";
import type { KnowledgeDb } from "./types.js";

function createMockSqlDb() {
  return ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let out = "";
    for (let i = 0; i < strings.length; i += 1) {
      out += strings[i] ?? "";
      if (i < values.length) out += String(values[i]);
    }
    return out;
  }) as unknown as KnowledgeDb;
}

test("project knowledge list sort defaults to helpful desc with tie-breaker on updated_at desc", () => {
  assert.equal(DEFAULT_KNOWLEDGE_LIST_SORT, "helpful");
  assert.equal(DEFAULT_KNOWLEDGE_LIST_ORDER, "desc");
  assert.equal(KNOWLEDGE_LIST_SORTS[0], "helpful");

  for (const sort of KNOWLEDGE_LIST_SORTS) {
    assert.equal(KnowledgeListSortSchema.parse(sort), sort);
  }
  assert.throws(() => KnowledgeListSortSchema.parse("invalid_sort"));

  assert.equal(KnowledgeListOrderSchema.parse("desc"), "desc");
  assert.equal(KnowledgeListOrderSchema.parse("asc"), "asc");
  assert.throws(() => KnowledgeListOrderSchema.parse("sideways"));

  const db = createMockSqlDb();
  const helpfulJoin = String(knowledgeSortJoinSql(db, "helpful"));
  assert.match(helpfulJoin, /LEFT JOIN LATERAL/u);
  assert.match(helpfulJoin, /FROM project_knowledge_usages u/u);
  assert.match(helpfulJoin, /helpful_count/u);
  assert.equal(String(knowledgeSortJoinSql(db, "updated")), "");

  assert.equal(
    String(knowledgeSortOrderSql(db, "helpful")),
    "COALESCE(sort_metrics.helpful_count, 0) DESC, i.updated_at DESC, i.id DESC",
  );
  assert.equal(
    String(knowledgeSortOrderSql(db, "helpful", "asc")),
    "COALESCE(sort_metrics.helpful_count, 0) ASC, i.updated_at DESC, i.id DESC",
  );
});
