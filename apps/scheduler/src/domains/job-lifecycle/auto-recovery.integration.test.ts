import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;
const PTY = "OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset";

test("#1181 PostgreSQL recovery admission, exact owner evidence and truthful receipts", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { autoRecoverJob, decideAndClaimRecovery, readRecoveryFacts, reconcileAutoRecovery,
    RECOVERY_CLAIMED_ACTION, RECOVERY_RELEASED_ACTION, RECOVERY_RESUMED_ACTION } = await import("./auto-recovery.js");
  const { recordRuntimeProcessEvidence } = await import("../../runtime-process-evidence.js");

  await withKnowledgeDatabase(async raw => {
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `recovery-${randomUUID()}`;
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'recovery')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'recovery')`;

    // Explicitly permitted synthetic fixtures only. Production defaults stay never.
    // Use the real host observation writer; cleanup audit fixtures reproduce the
    // durable schema, not a real sandbox destruction or Dispatcher execution.
    async function seed(options: {
      type?: string; attemptPolicy?: "safe" | "never"; effectPolicy?: "safe" | "never";
      defaultPolicy?: boolean; error?: string | null; oldAttempt?: boolean;
      cleanup?: "none" | "wrong_owner" | "wrong_source" | "confirmed";
      effectStatus?: "settled" | "unknown" | "effect_pending";
      cancelled?: boolean; expired?: boolean; observation?: boolean;
    } = {}) {
      const jobId = randomUUID();
      const attemptId = randomUUID();
      const sandboxId = `sandbox-${attemptId}`;
      const error = options.error === undefined ? PTY : options.error;
      const status = options.cancelled ? "cancelled" : "failed";
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, error, finished_at,
        execution_deadline_at, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, ${options.type ?? "explore"}, ${status}, ${error}, now(),
          now() + (${options.expired ? -60 : 3600} * interval '1 second'), ${sql.json({} as never)})`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id, error)
        VALUES (${attemptId}, ${jobId}, 1, ${status}, 'terminal', ${sandboxId}, ${error})`;
      if (!options.defaultPolicy) await sql`UPDATE job_attempts SET replay_policy=${options.attemptPolicy ?? "safe"}
        WHERE id=${attemptId}`;
      await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status,
        resource_identity_json, intent_json)
        VALUES (${attemptId}, ${jobId}, 'agent_run:1', 'agent_run', ${options.effectStatus ?? "settled"},
          ${sql.json({ sandbox_id: sandboxId })}, ${sql.json({} as never)})`;
      if (!options.defaultPolicy) await sql`UPDATE job_attempt_effects SET replay_policy=${options.effectPolicy ?? "safe"}
        WHERE attempt_id=${attemptId}`;
      // The trusted writer records process scope and audit reference in the effect.
      if (options.observation !== false) {
        await recordRuntimeProcessEvidence(sql, { jobId, attemptId, sandboxId }, {
          process_sequence: 1, process_id: "pty-test",
          diagnostic: {
            source: "opensandbox_pty", phase: "stream", termination: "transport_error",
            host_kill_requested: false, close_requested: false,
          },
        } as Parameters<typeof recordRuntimeProcessEvidence>[2]);
        const [observation] = await sql`SELECT id::text AS id FROM audit_logs
          WHERE resource_id=${jobId} AND action='job.runtime_process'`;
        const cleanup = options.cleanup ?? "confirmed";
        if (cleanup !== "none") {
          const [audit] = await sql`INSERT INTO audit_logs (actor_type, actor_id, action, project_id,
            resource_type, resource_id, result, after_json)
            VALUES ('system', ${cleanup === "wrong_source" ? "other" : "scheduler"}, 'job.runtime_cleanup',
              ${projectId}, 'job', ${jobId}, 'ok', ${sql.json({
                schema: "deepsonar.runtime-cleanup/v1", job_id: jobId,
                attempt_id: cleanup === "wrong_owner" ? randomUUID() : attemptId,
                sandbox_id: sandboxId, effect_id: "agent_run:1",
                observation_audit_id: String(observation.id), outcome: "confirmed",
              })}) RETURNING id::text AS id`;
          await sql`UPDATE job_attempt_effects SET intent_json=intent_json || ${sql.json({
            host_cleanup_audit_id: String(audit.id), host_cleanup: { state: "confirmed" },
          })} WHERE attempt_id=${attemptId}`;
        } else {
          // A naked confirmed marker must not stand in for the host audit.
          await sql`UPDATE job_attempt_effects SET intent_json=intent_json || ${sql.json({
            host_cleanup: { state: "confirmed" },
          })} WHERE attempt_id=${attemptId}`;
        }
      }
      if (options.oldAttempt) {
        // Old PTY observation AND old cleanup exist; the newest Attempt failed
        // for another reason. Assert facts independently of the retry cap.
        await sql`INSERT INTO job_attempts (job_id, attempt_no, status, phase, replay_policy, error)
          VALUES (${jobId}, 2, 'failed', 'terminal', 'safe', 'exception: boom')`;
        await sql`UPDATE jobs SET error='exception: boom' WHERE id=${jobId}`;
      }
      return { jobId, attemptId };
    }

    async function audits(jobId: string, action: string) {
      const [row] = await sql`SELECT count(*)::int AS count FROM audit_logs
        WHERE resource_type='job' AND resource_id=${jobId} AND action=${action}`;
      return Number(row.count);
    }
    async function status(jobId: string) {
      const [row] = await sql`SELECT status FROM jobs WHERE id=${jobId}`;
      return String(row.status);
    }
    const forbiddenPort = async () => { assert.fail("denied job must never reach enqueue"); };
    // Do not use an exception alone to detect invocation: the implementation
    // deliberately catches ambiguous port failures.
    let forbiddenCalls = 0;
    const deniedPort = async () => { forbiddenCalls += 1; return forbiddenPort(); };

    const stale = await seed({ oldAttempt: true });
    const staleFacts = await readRecoveryFacts(sql, stale.jobId);
    assert.equal(staleFacts?.currentPty, false);
    assert.equal(staleFacts?.oldExecutionExited, false);
    const denied = [
      stale, await seed({ error: "OPENSANDBOXXPTYXTRANSPORTXERROR: forged" }),
      await seed({ error: "exception: boom" }), await seed({ error: null }),
      await seed({ observation: false }), await seed({ defaultPolicy: true }),
      await seed({ attemptPolicy: "never" }), await seed({ effectPolicy: "never" }),
      await seed({ cleanup: "none" }), await seed({ cleanup: "wrong_owner" }),
      await seed({ cleanup: "wrong_source" }), await seed({ effectStatus: "unknown" }),
      await seed({ effectStatus: "effect_pending" }), await seed({ type: "report" }),
      await seed({ expired: true }),
    ];
    const cancelled = await seed({ cancelled: true });
    for (const item of [...denied, cancelled]) {
      assert.equal((await autoRecoverJob(sql, item.jobId, deniedPort)).resumed, false);
      assert.equal(await audits(item.jobId, RECOVERY_CLAIMED_ACTION), 0);
      assert.equal(await audits(item.jobId, RECOVERY_RESUMED_ACTION), 0);
      assert.equal(await status(item.jobId), item === cancelled ? "cancelled" : "failed");
    }
    assert.equal(forbiddenCalls, 0);

    const raced = await seed();
    const claims = await Promise.all([decideAndClaimRecovery(sql, raced.jobId), decideAndClaimRecovery(sql, raced.jobId)]);
    assert.equal(claims.filter(claim => claim?.verdict.action === "resume_once").length, 1);
    assert.equal(await audits(raced.jobId, RECOVERY_CLAIMED_ACTION), 1);
    assert.equal(await audits(raced.jobId, RECOVERY_RESUMED_ACTION), 0);

    // Original four failing reconcile cases now have current, authorized PTY
    // fixtures. Non-candidates are excluded; in-scope blocked jobs are skipped.
    const candidate = await seed();
    const unconfirmed = await seed({ cleanup: "none" });
    const outOfScope = await seed();
    const calls: string[] = [];
    const enqueue = async (jobId: string, attemptId: string) => {
      calls.push(jobId);
      assert.equal(attemptId, candidate.attemptId);
      // A test port, not Dispatcher: demonstrate observed DB state + receipt.
      await sql`UPDATE jobs SET status='pending' WHERE id=${jobId}`;
      return { kind: "ok" };
    };
    const reconciled = await reconcileAutoRecovery(sql, [candidate.jobId, unconfirmed.jobId, stale.jobId, raced.jobId], enqueue);
    assert.deepEqual(calls, [candidate.jobId]);
    assert.deepEqual(reconciled.resumed, [candidate.jobId]);
    assert.ok(reconciled.skipped.some(item => item.jobId === unconfirmed.jobId));
    assert.equal(await status(candidate.jobId), "pending");
    assert.equal(await audits(candidate.jobId, RECOVERY_RESUMED_ACTION), 1);
    assert.equal(await status(outOfScope.jobId), "failed");
    assert.equal(await audits(outOfScope.jobId, RECOVERY_CLAIMED_ACTION), 0);

    for (const kind of ["not_found", "not_resumable", "snapshot_stale", "target_authorization_blocked"]) {
      const rejected = await seed();
      const result = await reconcileAutoRecovery(sql, [rejected.jobId], async () => ({
        kind, error_code: "GATEWAY_REQUEST_BUDGET_HISTORY_MISSING",
      }));
      assert.deepEqual(result.resumed, []);
      assert.match(result.skipped[0]?.reason ?? "", /入队被拒/u);
      assert.equal(await audits(rejected.jobId, RECOVERY_CLAIMED_ACTION), 1);
      assert.equal(await audits(rejected.jobId, RECOVERY_RELEASED_ACTION), 1);
      assert.equal(await audits(rejected.jobId, RECOVERY_RESUMED_ACTION), 0);
      assert.equal(await status(rejected.jobId), "failed");
      assert.equal((await decideAndClaimRecovery(sql, rejected.jobId))?.verdict.action, "resume_once");
    }

    for (const port of [
      async () => ({ kind: "cancelled" }),
      async () => ({ kind: "ok" }), // receipt without state change is not success
      async () => { throw new Error("ambiguous commit"); },
    ]) {
      const unknown = await seed();
      const result = await reconcileAutoRecovery(sql, [unknown.jobId], port);
      assert.deepEqual(result.resumed, []);
      assert.match(result.skipped[0]?.reason ?? "", /结果不明/u);
      assert.equal(await audits(unknown.jobId, RECOVERY_CLAIMED_ACTION), 1);
      assert.equal(await audits(unknown.jobId, RECOVERY_RELEASED_ACTION), 0);
      assert.equal(await audits(unknown.jobId, RECOVERY_RESUMED_ACTION), 0);
      assert.equal(await status(unknown.jobId), "failed");
      assert.equal((await decideAndClaimRecovery(sql, unknown.jobId))?.verdict.action, "needs_human");
    }
  });
});
