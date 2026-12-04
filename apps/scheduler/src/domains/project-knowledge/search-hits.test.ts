import assert from "node:assert/strict";
import test from "node:test";
import { searchHitRows } from "./search-hits.js";

// #1321：命中记账按「本次返回页」的精确版本记账，序号是页内位置；同名不同来源条目各自成行。
test("#1321 命中按返回页精确版本记账，同名不同来源各自成行", () => {
  const rows = searchHitRows([
    { item_id: "i-a", owner_project_id: "p-a", version_id: "v-a2", version: 2, kind: "skill" },
    { item_id: "i-b", owner_project_id: "p-b", version_id: "v-b1", version: 1, kind: "skill" },
  ], 20);
  assert.deepEqual(rows, [
    { itemId: "i-a", ownerProjectId: "p-a", versionId: "v-a2", version: 2, kind: "skill", pageOffset: 20, ordinal: 0 },
    { itemId: "i-b", ownerProjectId: "p-b", versionId: "v-b1", version: 1, kind: "skill", pageOffset: 20, ordinal: 1 },
  ]);
});

test("#1321 空返回页不产生记账行", () => {
  assert.deepEqual(searchHitRows([], 0), []);
});
