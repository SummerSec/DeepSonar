import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "../../apps/scheduler/src/db.js";
import { dispatchOnce, drainInFlight } from "../../apps/scheduler/src/dispatcher.js";
import { reconcileOnBoot } from "../../apps/scheduler/src/reconcile.js";
import { seedLocalWorkerNode } from "../../apps/scheduler/src/domains/worker-nodes/index.js";
import { ingestEvent } from "../../apps/scheduler/src/core.js";

const [jobId, predecessorId] = process.argv.slice(2);
assert.ok(jobId && predecessorId && process.env.DATABASE_URL && process.env.AGENT_MODE === "real");
try {
  assert.ok(await seedLocalWorkerNode());
  await reconcileOnBoot();
  await reconcileOnBoot();
  const [queued] = await sql`SELECT status FROM jobs WHERE id=${jobId}`;
  assert.equal(queued?.status, "pending");
  const received = await Promise.all([dispatchOnce(), dispatchOnce()]);
  assert.equal(received.reduce((total, value) => total + value, 0), 1);
  const lateId = randomUUID();
  const stale = await ingestEvent(jobId, { v: 1, event_id: lateId, type: "done",
    payload: { summary: "上一轮执行的迟到完成回执" } }, predecessorId);
  assert.equal(stale.deduped, true);
  assert.equal((await sql`SELECT event_id FROM events WHERE job_id=${jobId} AND event_id=${lateId}`).length, 0);
  assert.equal((await sql`SELECT event_id FROM event_dedup WHERE job_id=${jobId} AND event_id=${lateId}`).length, 0);
  await drainInFlight(90_000);
  await reconcileOnBoot();
  assert.equal(await dispatchOnce(), 0);
} finally {
  await drainInFlight(90_000);
  await sql.end({ timeout: 2 });
}
