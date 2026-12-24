import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const routes = readFileSync(new URL("./domains/canvas/routes.ts", import.meta.url), "utf8");

test("canvas snapshots expose deterministic creation order for projection inputs", () => {
  // GET /projects/:id/canvas 已于 135dccfcb 移除；现存全画布快照仅 GET /canvases/:id 与 GET /canvases/:id/summary 两处。
  assert.equal(
    routes.match(/FROM canvas_nodes WHERE canvas_id = \$\{id\} ORDER BY created_at, id/g)?.length,
    2,
  );
  assert.equal(
    routes.match(/FROM canvas_edges WHERE canvas_id = \$\{id\} ORDER BY created_at, id/g)?.length,
    2,
  );
  // 防止未来新增整画布快照查询时漏掉 ORDER BY created_at, id
  assert.equal(
    routes.match(/FROM canvas_nodes WHERE canvas_id = \$\{id\}(?! ORDER BY created_at, id)/g)?.length ?? 0,
    0,
  );
  assert.equal(
    routes.match(/FROM canvas_edges WHERE canvas_id = \$\{id\}(?! ORDER BY created_at, id)/g)?.length ?? 0,
    0,
  );
});
