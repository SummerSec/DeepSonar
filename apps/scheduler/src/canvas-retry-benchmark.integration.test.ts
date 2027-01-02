import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { runCanvasRetryDeleteBenchmark } from "./canvas-retry-benchmark.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  "#2105 B: large-canvas retry DELETE EXPLAIN (ANALYZE, BUFFERS) keeps fk_check and delete_nodes separate, reports Triggers, and measures real lock wait",
  { skip: !testDatabaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const adminUrl = new URL(testDatabaseUrl!);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const dbName = `deepsonar_retry_bench_${process.pid}_${Date.now()}_${randomUUID().slice(0, 6)}`;
    let endSql: (() => Promise<void>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      const targetUrl = new URL(testDatabaseUrl!);
      targetUrl.pathname = `/${dbName}`;
      targetUrl.search = "";
      process.env.DATABASE_URL = targetUrl.toString();
      const { sql, migrate } = await import("./db.js");
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const result = await runCanvasRetryDeleteBenchmark(sql, {
        targetNodes: 64,
        unrelatedRowsPerTable: 10_000,
        lockHoldMs: 80,
      });
      console.log("[canvas-retry-benchmark]", JSON.stringify(result));
      assert.equal(result.target_nodes, 64);
      assert.equal(result.unrelated_rows_per_table, 10_000);
      assert.ok(result.indexed.fk_check.index_names.includes("canvas_edges_from_node_idx"),
        `expected canvas_edges_from_node_idx in ${JSON.stringify(result.indexed.fk_check.index_names)}`);
      assert.equal(result.indexed.fk_check.has_seq_scan, false, "indexed FK check must not fall back to Seq Scan");
      assert.equal(result.unindexed.fk_check.has_seq_scan, true, "unindexed FK check baseline must confirm Seq Scan");
      assert.ok(result.indexed.delete_nodes.trigger_count > 0, "DELETE FROM canvas_nodes must record FK Triggers");
      assert.ok(
        result.indexed.fk_check.shared_hit_blocks + result.indexed.fk_check.shared_read_blocks
          < result.unindexed.fk_check.shared_hit_blocks + result.unindexed.fk_check.shared_read_blocks,
        "indexed FK check must touch strictly fewer buffer blocks than unindexed FK check",
      );
      assert.ok(
        result.lock_wait_contended_ms > result.lock_wait_unlocked_ms,
        `expected real 2-connection lock wait (${result.lock_wait_contended_ms}ms) > unlocked (${result.lock_wait_unlocked_ms}ms)`,
      );
      const [leftover] = await sql`SELECT count(*)::int AS n FROM projects WHERE name IN ('bench-canvas-retry', 'bench-lock-project')`;
      assert.equal(leftover.n, 0, "benchmark must leave zero orphan rows behind");
    } finally {
      if (endSql) await endSql().catch(() => undefined);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  },
);
