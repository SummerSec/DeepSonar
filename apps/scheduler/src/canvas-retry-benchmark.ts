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
  trigger_time_ms: number;
  trigger_count: number;
  shared_hit_blocks: number;
  shared_read_blocks: number;
  index_names: string[];
  uses_index: boolean;
  has_seq_scan: boolean;
}

export interface CanvasRetryDeleteBenchmarkResult {
  pg_version: string;
  unrelated_rows_per_table: number;
  indexed: ExplainDeleteMetrics;
  unindexed: ExplainDeleteMetrics;
  lock_wait_unlocked_ms: number;
  lock_wait_contended_ms: number;
}

function summarizeExplainPlan(rawPlan: unknown): ExplainDeleteMetrics {
  const arr = Array.isArray(rawPlan) ? rawPlan : [];
  const top = (arr[0] ?? {}) as Record<string, unknown>;
  const rootPlan = (top.Plan ?? {}) as Record<string, unknown>;
  const triggers = Array.isArray(top.Triggers) ? top.Triggers as Array<Record<string, unknown>> : [];
  let triggerTimeMs = 0;
  for (const trg of triggers) {
    triggerTimeMs += Number(trg.Time ?? 0);
  }
  const indexNames = new Set<string>();
  let hasSeqScan = false;
  const walk = (node: Record<string, unknown>) => {
    const nodeType = typeof node["Node Type"] === "string" ? node["Node Type"] : "";
    if (typeof node["Index Name"] === "string") {
      indexNames.add(node["Index Name"]);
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
    trigger_time_ms: triggerTimeMs,
    trigger_count: triggers.length,
    shared_hit_blocks: Number(rootPlan["Shared Hit Blocks"] ?? 0),
    shared_read_blocks: Number(rootPlan["Shared Read Blocks"] ?? 0),
    index_names: [...indexNames].sort(),
    uses_index: indexNames.size > 0,
    has_seq_scan: hasSeqScan,
  };
}

/**
 * #2105 B (#1036 P1-6): Reproducible offline synthetic large-canvas retry
 * DELETE EXPLAIN (ANALYZE, BUFFERS) benchmark using the real
 * `wipeCanvasRuntimeData` SQL statements (`DELETE FROM canvas_nodes WHERE canvas_id = $1`,
 * firing FK trigger checks on `canvas_edges` and `human_messages`).
 *
 * All synthetic data is inserted inside a rolled-back transaction (zero orphan
 * rows left even on a shared database). Lock contention is measured with a real
 * two-connection `FOR UPDATE` hold vs unlocked baseline.
 */
export async function runCanvasRetryDeleteBenchmark(
  db: SqlClient,
  options: { unrelatedRowsPerTable?: number; lockHoldMs?: number } = {},
): Promise<CanvasRetryDeleteBenchmarkResult> {
  const unrelatedRows = options.unrelatedRowsPerTable ?? Number(process.env.CANVAS_RETRY_BENCH_ROWS || 10_000);
  const lockHoldMs = options.lockHoldMs ?? 80;
  if (!Number.isSafeInteger(unrelatedRows) || unrelatedRows < 1_000) {
    throw new Error(`CANVAS_RETRY_BENCH_ROWS must be an integer >= 1000 (got ${unrelatedRows})`);
  }

  const [verRow] = await db`SELECT version() AS version`;
  const pgVersion = String(verRow?.version ?? "unknown");

  // Measure real 2-connection lock wait on a tiny committed canvas row, cleaned up immediately.
  const lockProjectId = randomUUID();
  const lockCanvasId = randomUUID();
  await db`INSERT INTO projects(id, name) VALUES(${lockProjectId}, 'bench-lock-project')`;
  await db`INSERT INTO canvases(id, project_id, title) VALUES(${lockCanvasId}, ${lockProjectId}, 'bench-lock-canvas')`;
  let lockWaitUnlockedMs = 0;
  let lockWaitContendedMs = 0;
  try {
    const tUnlocked = performance.now();
    await db.begin(async (raw) => {
      const tx = raw as unknown as SqlClient;
      await tx.unsafe("SELECT id FROM canvases WHERE id = $1 FOR UPDATE", [lockCanvasId]);
    });
    lockWaitUnlockedMs = performance.now() - tUnlocked;

    let releaseHolder!: () => void;
    let holderAcquired!: () => void;
    const holderReady = new Promise<void>((resolve) => { holderAcquired = resolve; });
    const holderDone = db.begin(async (raw) => {
      const tx = raw as unknown as SqlClient;
      await tx.unsafe("SELECT id FROM canvases WHERE id = $1 FOR UPDATE", [lockCanvasId]);
      holderAcquired();
      await new Promise<void>((resolve) => {
        releaseHolder = resolve;
        setTimeout(resolve, lockHoldMs);
      });
    });
    await holderReady;
    const tContended = performance.now();
    await db.begin(async (raw) => {
      const tx = raw as unknown as SqlClient;
      await tx.unsafe("SET LOCAL lock_timeout = '5s'");
      await tx.unsafe("SELECT id FROM canvases WHERE id = $1 FOR UPDATE", [lockCanvasId]);
    });
    lockWaitContendedMs = performance.now() - tContended;
    releaseHolder();
    await holderDone;
  } finally {
    await db`DELETE FROM canvases WHERE id = ${lockCanvasId}`.catch(() => undefined);
    await db`DELETE FROM projects WHERE id = ${lockProjectId}`.catch(() => undefined);
  }

  // Run the entire synthetic fixture + EXPLAIN (ANALYZE, BUFFERS) inside a rolled-back transaction.
  const ROLLBACK_SENTINEL = Symbol("bench_rollback");
  let captured: { indexed: ExplainDeleteMetrics; unindexed: ExplainDeleteMetrics } | null = null;
  try {
    await db.begin(async (raw) => {
      const tx = raw as unknown as SqlClient;
      const projectId = randomUUID();
      const targetCanvasId = randomUUID();
      const otherCanvasId = randomUUID();
      const targetJobId = randomUUID();
      const otherJobId = randomUUID();
      const targetHumanId = randomUUID();
      const targetNodeId = randomUUID();
      const otherHumanId = randomUUID();
      const otherNodeId = randomUUID();

      await tx`INSERT INTO projects(id, name) VALUES(${projectId}, 'bench-canvas-retry')`;
      await tx`INSERT INTO canvases(id, project_id, title) VALUES(${targetCanvasId}, ${projectId}, 'bench-target'), (${otherCanvasId}, ${projectId}, 'bench-unrelated')`;
      await tx`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES(${targetJobId}, ${projectId}, ${targetCanvasId}, 'explore', 'succeeded', '{}'::jsonb),
              (${otherJobId}, ${projectId}, ${otherCanvasId}, 'explore', 'succeeded', '{}'::jsonb)`;
      await tx`INSERT INTO canvas_nodes(id, canvas_id, node_type, title)
        VALUES(${targetHumanId}, ${targetCanvasId}, 'human', 'bench-human'),
              (${targetNodeId}, ${targetCanvasId}, 'analysis', 'bench-node'),
              (${otherHumanId}, ${otherCanvasId}, 'human', 'bench-other-human'),
              (${otherNodeId}, ${otherCanvasId}, 'analysis', 'bench-other-node')`;
      await tx`INSERT INTO canvas_edges(canvas_id, from_node_id, to_node_id, edge_type)
        SELECT ${otherCanvasId}, ${otherHumanId}::uuid, ${otherNodeId}::uuid, 'bench-unrelated'
        FROM generate_series(1, ${unrelatedRows})`;
      await tx`INSERT INTO human_messages(id, canvas_id, human_node_id, target_kind, target_node_id, target_job_id, body)
        SELECT gen_random_uuid(), ${otherCanvasId}, ${otherHumanId}::uuid, 'job', ${otherNodeId}::uuid, ${otherJobId}::uuid, 'bench-unrelated'
        FROM generate_series(1, ${unrelatedRows})`;
      await tx.unsafe("ANALYZE canvas_edges; ANALYZE human_messages; ANALYZE canvas_nodes");

      const probe = async (label: string): Promise<ExplainDeleteMetrics> => {
        await tx.unsafe(`SAVEPOINT ${label}`);
        const [row] = await tx.unsafe(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1 FROM ONLY public.canvas_edges x WHERE from_node_id = $1 FOR KEY SHARE OF x",
          [targetHumanId],
        );
        const [delRow] = await tx.unsafe(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) DELETE FROM canvas_nodes WHERE canvas_id = $1",
          [targetCanvasId],
        );
        const fkMetrics = summarizeExplainPlan(row?.["QUERY PLAN"]);
        const delMetrics = summarizeExplainPlan(delRow?.["QUERY PLAN"]);
        await tx.unsafe(`ROLLBACK TO SAVEPOINT ${label}`);
        await tx.unsafe(`RELEASE SAVEPOINT ${label}`);
        return {
          planning_ms: fkMetrics.planning_ms + delMetrics.planning_ms,
          execution_ms: fkMetrics.execution_ms + delMetrics.execution_ms,
          trigger_time_ms: delMetrics.trigger_time_ms,
          trigger_count: delMetrics.trigger_count,
          shared_hit_blocks: fkMetrics.shared_hit_blocks + delMetrics.shared_hit_blocks,
          shared_read_blocks: fkMetrics.shared_read_blocks + delMetrics.shared_read_blocks,
          index_names: [...new Set([...fkMetrics.index_names, ...delMetrics.index_names])].sort(),
          uses_index: fkMetrics.uses_index,
          has_seq_scan: fkMetrics.has_seq_scan,
        };
      };

      const indexed = await probe("bench_indexed");
      for (const [, , index] of FK_INDEXES) {
        await tx.unsafe(`DROP INDEX ${index}`);
      }
      const unindexed = await probe("bench_unindexed");
      captured = { indexed, unindexed };
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }

  return {
    pg_version: pgVersion,
    unrelated_rows_per_table: unrelatedRows,
    indexed: captured!.indexed,
    unindexed: captured!.unindexed,
    lock_wait_unlocked_ms: lockWaitUnlockedMs,
    lock_wait_contended_ms: lockWaitContendedMs,
  };
}
