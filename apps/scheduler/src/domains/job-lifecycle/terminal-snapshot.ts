import type { sql } from "../../db.js";
import { hashJobSnapshot } from "../platform-api/tokens.js";

type JobLifecycleDatabase = typeof sql;

export async function archiveTerminalSnapshot(db: JobLifecycleDatabase, jobId: string): Promise<void> {
  const [row] = await db`SELECT agent_snapshot_json FROM jobs WHERE id = ${jobId}`;
  if (!row) return;
  const snapshot = (row as { agent_snapshot_json?: unknown }).agent_snapshot_json ?? {};
  await db`INSERT INTO job_snapshots (job_id, snapshot, sha256, size_bytes)
    VALUES (${jobId}, ${db.json(snapshot as never)}, ${hashJobSnapshot(snapshot)},
      ${Buffer.byteLength(JSON.stringify(snapshot))})
    ON CONFLICT (job_id) DO UPDATE SET snapshot = EXCLUDED.snapshot, sha256 = EXCLUDED.sha256,
      size_bytes = EXCLUDED.size_bytes, created_at = now()
      WHERE job_snapshots.sha256 <> EXCLUDED.sha256`;
}

