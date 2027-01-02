import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

type SqlClient = typeof import("./db.js").sql;

const FK_INDEXES = [
  ["canvas_edges", "from_node_id", "canvas_edges_from_node_idx"],
  ["canvas_edges", "to_node_id", "canvas_edges_to_node_idx"],
  ["human_messages", "human_node_id", "human_messages_human_node_idx"],
  ["human_messages", "target_node_id", "human_messages_target_node_idx"],
] as const;

export interface ExplainDeleteMetrics {
  planning_ms: number;
  execution_ms: number;
  shared_hit_blocks: number;
  shared_read_blocks: number;
  uses_index: boolean;
  has_seq_scan: boolean;
  lock_wait_ms: number;
}

export interface CanvasRetryDeleteBenchmarkResult {
  unrelated_rows_per_table: number;
  indexed: ExplainDeleteMetrics;
  unindexed: ExplainDeleteMetrics;
}

function summarizeExplainPlan(rawPlan: unknown, lockWaitMs: number): ExplainDeleteMetrics {
  const arr = Array.isArray(rawPlan) ? rawPlan : [];
  const top = (arr[0] ?? {}) as Record<string, unknown>;
  const rootPlan = (top.Plan ?? {}) as Record<string, unknown>;
  let usesIndex = false;
  let hasSeqScan = false;
  const walk = (node: Record<string, unknown>) => {
    const nodeType = typeof node["Node Type"] === "string" ? node["Node Type"] : "";
    if (nodeType.includes("Index Scan") || nodeType.includes("Index Only Scan") || nodeType.includes("Bitmap Index Scan")) {
      usesIndex = true;
    }
    if (nodeType === "Seq Scan") {
      hasSeqScan = true;
    }
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) {
        if (child && typeof child === "object") walk(child as Record<string, unknown>);
      }
    }
  };
  walk(rootPlan);
  return {
    planning_ms: Number(top["Planning Time"] ?? 0),
    execution_ms: Number(top["Execution Time"] ?? 0),
    shared_hit_blocks: Number(rootPlan["Shared Hit Blocks"] ?? 0),
    shared_read_blocks: Number(rootPlan["Shared Read Blocks"] ?? 0),
    uses_index: usesIndex,
    has_seq_scan: hasSeqScan,
    lock_wait_ms: lockWaitMs,
  };
}

/**
 * #2105 B (#1036 P1-6): Reproducible offline synthetic large-canvas DELETE
 * EXPLAIN (ANALYZE, BUFFERS) benchmark comparing the current indexed FK layout
 * against the unindexed baseline inside rolled-back SAVEPOINTs.
 * Contains zero PII or production data.
 */
export async function runCanvasRetryDeleteBenchmark(
  db: SqlClient,
  options: { unrelatedRowsPerTable?: number } = {},
): Promise<CanvasRetryDeleteBenchmarkResult> {
  const unrelatedRows = options.unrelatedRowsPerTable ?? Number(process.env.CANVAS_RETRY_BENCH_ROWS || 10_000);
  if (!Number.isSafeInteger(unrelatedRows) || unrelatedRows < 1_000) {
    throw new Error(`CANVAS_RETRY_BENCH_ROWS must be an integer >= 1000 (got ${unrelatedRows})`);
  }

  const projectId = randomUUID();
  const targetCanvasId = randomUUID();
  const otherCanvasId = randomUUID();
  const targetJobId = randomUUID();
  const otherJobId = randomUUID();
  const targetHumanId = randomUUID();
  const targetNodeId = randomUUID();
  const otherHumanId = randomUUID();
  const otherNodeId = randomUUID();

  await db`INSERT INTO projects(id, name) VALUES(${projectId}, 'bench-canvas-retry')`;
  await db`INSERT INTO canvases(id, project_id, title) VALUES(${targetCanvasId}, ${projectId}, 'bench-target'), (${otherCanvasId}, ${projectId}, 'bench-unrelated')`;
  await db`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
    VALUES(${targetJobId}, ${projectId}, ${targetCanvasId}, 'explore', 'succeeded', '{}'::jsonb),
          (${otherJobId}, ${projectId}, ${otherCanvasId}, 'explore', 'succeeded', '{}'::jsonb)`;
  await db`INSERT INTO canvas_nodes(id, canvas_id, node_type, title)
    VALUES(${targetHumanId}, ${targetCanvasId}, 'human', 'bench-human'),
          (${targetNodeId}, ${targetCanvasId}, 'analysis', 'bench-node'),
          (${otherHumanId}, ${otherCanvasId}, 'human', 'bench-other-human'),
          (${otherNodeId}, ${otherCanvasId}, 'analysis', 'bench-other-node')`;
  await db`INSERT INTO canvas_edges(canvas_id, from_node_id, to_node_id, edge_type)
    VALUES(${targetCanvasId}, ${targetHumanId}, ${targetNodeId}, 'bench-edge')`;
  await db`INSERT INTO human_messages(id, canvas_id, human_node_id, target_kind, target_node_id, target_job_id, body)
    VALUES(${randomUUID()}, ${targetCanvasId}, ${targetHumanId}, 'job', ${targetNodeId}, ${targetJobId}, 'bench-msg')`;
  await db`INSERT INTO canvas_edges(canvas_id, from_node_id, to_node_id, edge_type)
    SELECT ${otherCanvasId}, ${otherHumanId}::uuid, ${otherNodeId}::uuid, 'bench-unrelated'
    FROM generate_series(1, ${unrelatedRows})`;
  await db`INSERT INTO human_messages(id, canvas_id, human_node_id, target_kind, target_node_id, target_job_id, body)
    SELECT gen_random_uuid(), ${otherCanvasId}, ${otherHumanId}::uuid, 'job', ${otherNodeId}::uuid, ${otherJobId}::uuid, 'bench-unrelated'
    FROM generate_series(1, ${unrelatedRows})`;
  await db.unsafe("ANALYZE canvas_edges; ANALYZE human_messages; ANALYZE canvas_nodes");

  const measureDelete = async (tx: SqlClient, label: string): Promise<ExplainDeleteMetrics> => {
    await tx.unsafe(`SAVEPOINT ${label}`);
    const t0 = performance.now();
    await tx.unsafe("SET LOCAL lock_timeout = '5s'");
    await tx.unsafe("SELECT id FROM canvases WHERE id = $1 FOR UPDATE", [targetCanvasId]);
    const lockWaitMs = performance.now() - t0;
    const [row] = await tx.unsafe(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) DELETE FROM canvas_edges WHERE from_node_id = $1",
      [targetHumanId],
    );
    const metrics = summarizeExplainPlan(row?.["QUERY PLAN"], lockWaitMs);
    await tx.unsafe(`ROLLBACK TO SAVEPOINT ${label}`);
    await tx.unsafe(`RELEASE SAVEPOINT ${label}`);
    return metrics;
  };

  return await db.begin(async (raw) => {
    const tx = raw as unknown as SqlClient;
    const indexed = await measureDelete(tx, "bench_indexed");
    await tx.unsafe("SAVEPOINT bench_drop_indexes");
    for (const [, , index] of FK_INDEXES) {
      await tx.unsafe(`DROP INDEX ${index}`);
    }
    const unindexed = await measureDelete(tx, "bench_unindexed");
    await tx.unsafe("ROLLBACK TO SAVEPOINT bench_drop_indexes");
    await tx.unsafe("RELEASE SAVEPOINT bench_drop_indexes");
    return {
      unrelated_rows_per_table: unrelatedRows,
      indexed,
      unindexed,
    };
  });
}
