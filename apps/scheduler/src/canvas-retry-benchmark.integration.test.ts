import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { runCanvasRetryDeleteBenchmark } from "./canvas-retry-benchmark.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  "#2105 B: large-canvas retry DELETE EXPLAIN (ANALYZE, BUFFERS) uses FK indexes and avoids full Seq Scan",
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

      const result = await runCanvasRetryDeleteBenchmark(sql, { unrelatedRowsPerTable: 10_000 });
      assert.equal(result.unrelated_rows_per_table, 10_000);
      assert.equal(result.indexed.uses_index, true, "indexed DELETE must use an index scan");
      assert.equal(result.indexed.has_seq_scan, false, "indexed DELETE must not fall back to Seq Scan");
      assert.equal(result.unindexed.has_seq_scan, true, "unindexed baseline must confirm Seq Scan");
      assert.ok(
        result.indexed.shared_hit_blocks + result.indexed.shared_read_blocks
          < result.unindexed.shared_hit_blocks + result.unindexed.shared_read_blocks,
        "indexed DELETE must touch strictly fewer buffer blocks than unindexed DELETE",
      );
      assert.ok(Number.isFinite(result.indexed.lock_wait_ms) && result.indexed.lock_wait_ms >= 0);
    } finally {
      if (endSql) await endSql().catch(() => undefined);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  },
);
