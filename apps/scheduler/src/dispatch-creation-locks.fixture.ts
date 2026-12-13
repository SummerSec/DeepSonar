import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { sql } from "./db.js";
import { createJobInTransaction } from "./core.js";

// This fixture owns the disposable database supplied by the channel integration test.
export async function verifyDispatchCreationLocks(db: typeof sql, projectId: string) {
  const canvasId = randomUUID();
  const pendingId = randomUUID();
  await db`UPDATE global_settings SET runtime_registry_channel = 'github' WHERE id = 'global'`;
  await db`UPDATE projects SET config_json = ${db.json({ rules: { maxConcurrentJobs: 0 } })} WHERE id = ${projectId}`;
  await db`INSERT INTO canvases (id, project_id, title, target_json) VALUES
    (${canvasId}, ${projectId}, 'dispatch lock test', ${db.json({ network_policy: { allow_egress: false } })})`;
  await db`INSERT INTO credentials (name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint,
      last4, agent_cli, settings_config_json)
    VALUES ('fixture', 'llm_provider', 'anthropic', ${projectId}, 'fixture', 'fixture', 'fixture', ${randomUUID()},
      'test', 'pi', ${db.json({ provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", models: [{ id: "claude-sonnet-4" }] })})`;
  await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
    VALUES (${pendingId}, ${projectId}, ${canvasId}, 'audit', 'pending', '{}')`;

  // Stop the real creation transaction immediately before the Job's FK checks.
  // The dispatcher can now acquire the project row and reach the global cursor write.
  await db`CREATE FUNCTION hold_job_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(1314, 1); RETURN NEW; END $$`;
  await db`CREATE TRIGGER hold_job_insert BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION hold_job_insert()`;
  const blocker = await db.reserve();
  const observer = new AbortController();
  const waitForBlocked = async (blockerPid: number, queryPrefix: string) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      // Autocommit gives each observation a new pg_stat_activity snapshot.
      const [row] = await db`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND ${blockerPid} = ANY(pg_blocking_pids(pid))
        AND ltrim(query) ILIKE ${queryPrefix}`;
      if (row) return Number(row.pid);
      await delay(20, undefined, { signal: observer.signal });
    }
    throw new Error(`Expected backend blocked by ${blockerPid} on ${queryPrefix}`);
  };
  let creation: Promise<unknown> | undefined;
  let dispatch: Promise<unknown> | undefined;
  let lockHeld = false;
  try {
    await blocker`BEGIN`;
    lockHeld = true;
    const [holder] = await blocker`SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(1314, 1)`;
    creation = db.begin(async tx => {
      // SAFETY: postgres.js transaction handles implement the tagged SQL interface used by core.
      return createJobInTransaction(tx as unknown as typeof sql, { projectId, canvasId, type: "audit" });
    });
    const creatorPid = await Promise.race([waitForBlocked(Number(holder.pid), "INSERT INTO jobs%"),
      creation.then(() => { throw new Error("Job creation completed before the insert barrier"); })]);

    // The separate process uses the same database and SQL claim path. Fake mode skips
    // host health probes while the creator above uses real registry/snapshot resolution.
    const source = `import { claimPendingJobs } from ${JSON.stringify(new URL("./dispatcher.ts", import.meta.url).href)};
      import { sql } from ${JSON.stringify(new URL("./db.ts", import.meta.url).href)};
      try { if ((await claimPendingJobs()).length) throw Error("paused project claimed a Job"); }
      finally { await sql.end(); }`;
    dispatch = promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source],
      { env: { ...process.env, AGENT_MODE: "fake" }, timeout: 30_000 });
    await Promise.race([waitForBlocked(creatorPid, "UPDATE global_settings SET dispatch_scan_served%"),
      dispatch.then(() => { throw new Error("Dispatch completed before the cursor write barrier"); })]);
    await assert.rejects(() => db`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE NOWAIT`,
      { code: "55P03" }, "the unclaimed visit must still hold the project lock at the cursor write");
    await blocker`COMMIT`;
    lockHeld = false;
    await Promise.all([creation, dispatch]);

    const jobs = await db`SELECT id, status FROM jobs WHERE project_id = ${projectId}`;
    assert.equal(jobs.length, 2);
    assert.ok(jobs.some(job => job.id === pendingId));
    assert.ok(jobs.every(job => job.status === "pending"));
    const attempts = await db`SELECT id FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${projectId})`;
    assert.equal(attempts.length, 0);
    const [cursor] = await db`SELECT dispatch_scan_project_id FROM global_settings WHERE id = 'global'`;
    assert.equal(cursor.dispatch_scan_project_id, projectId);
  } finally {
    observer.abort();
    if (lockHeld) await blocker`ROLLBACK`;
    blocker.release();
    await Promise.allSettled([creation, dispatch]);
  }
}
