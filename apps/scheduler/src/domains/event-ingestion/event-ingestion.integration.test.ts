import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { DONE_SUMMARY_MAX_BYTES } from "@deepsonar/shared-types";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";
import { scrubPostgresJson } from "./pg-text-safety.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("event-ingestion integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("event append, duplicate replay, concurrent sequencing, rollback, and finalize lock order", async (t) => {
    // Install the explicit URL before importing db/core so a developer .env
    // cannot redirect this integration run to an existing database.
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const { createEventIngestionApplication } = await import("./application.js");
    const { createAttempt } = await import("../job-attempt/application.js");
    const { ensureCanvasForTask, finalizeJob, ingestEvent, ingestEventBundle, lockCanvasForConvergence, preflightDeferredSemanticEvent } = await import("../../core.js");
    const { planSettlementDigest } = await import("./control-receipt.js");
    const { ControlInputError } = await import("../../control-input.js");
    const { computeHubDecisionRevision } = await import("../hub-orchestration/decision-revision.js");
    const { evaluateAnalysisCompleteGate } = await import("../../verify.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `event-ingestion-${randomUUID()}`;
    const movedCanvasId = `event-ingestion-moved-${randomUUID()}`;
    const jobId = randomUUID();
    const legacyJobId = randomUUID();
    const repointJobId = randomUUID();
    const factRepointJobId = randomUUID();
    const verificationJobId = randomUUID();
    const terminalVerifyJobId = randomUUID();
    const verificationFindingId = randomUUID();
    const multiCanvasJobId = randomUUID();
    const conflictingCanvasJobId = randomUUID();
    const reportOnlyJobId = randomUUID();
    const reportConflictJobId = randomUUID();
    const foreignProjectId = randomUUID();
    const foreignCanvasId = `event-ingestion-foreign-${randomUUID()}`;
    const foreignOriginJobId = randomUUID();
    const foreignFindingId = randomUUID();

    await sql`
      INSERT INTO projects (id, name, config_json)
      VALUES (${projectId}, 'event-ingestion', ${sql.json({ rules: { hubEnabled: false } })})`;
    await sql`
      INSERT INTO projects (id, name, config_json)
      VALUES (${foreignProjectId}, 'event-ingestion-foreign', ${sql.json({ rules: { hubEnabled: false } })})`;
    await sql`
      INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${canvasId}, ${projectId}, 'event-ingestion', ${sql.json({})})`;
    await sql`
      INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${movedCanvasId}, ${projectId}, 'event-ingestion-moved', ${sql.json({})})`;
    await sql`
      INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${foreignCanvasId}, ${foreignProjectId}, 'event-ingestion-foreign', ${sql.json({})})`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
      VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({})})`;
    const [foreignFindingNode] = await sql<{ id: string }[]>`
      INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
      VALUES (${foreignCanvasId}, 'finding', 'foreign finding', 'open', ${sql.json({ severity: 'high' })})
      RETURNING id`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${foreignOriginJobId}, ${foreignProjectId}, ${foreignCanvasId}, 'audit', 'succeeded',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO findings (
        id, project_id, job_id, node_id, fingerprint, title, severity, summary, raw_json
      ) VALUES (
        ${foreignFindingId}, ${foreignProjectId}, ${foreignOriginJobId}, ${foreignFindingNode.id},
        ${`foreign-${foreignFindingId}`}, 'foreign finding', 'high', 'foreign project evidence target', ${sql.json({})}
      )`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${jobId}, ${projectId}, ${canvasId}, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${legacyJobId}, ${projectId}, NULL, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES (${canvasId}, ${legacyJobId}, 'job', 'legacy job', 'running', ${sql.json({})})`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${repointJobId}, ${projectId}, NULL, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    const [repointNode] = await sql<{ id: string }[]>`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES (${canvasId}, ${repointJobId}, 'job', 'repoint job', 'running', ${sql.json({})})
      RETURNING id`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${factRepointJobId}, ${projectId}, NULL, 'review', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    const [factRepointNode] = await sql<{ id: string }[]>`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES (${canvasId}, ${factRepointJobId}, 'intent', 'fact target', 'running', ${sql.json({})})
      RETURNING id`;
    const [verificationFindingNode] = await sql<{ id: string }[]>`
      INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
      VALUES (${canvasId}, 'finding', 'verification finding', 'open', ${sql.json({ severity: 'high' })})
      RETURNING id`;
    await sql`
      INSERT INTO findings (
        id, project_id, job_id, node_id, fingerprint, title, severity, summary, raw_json
      ) VALUES (
        ${verificationFindingId}, ${projectId}, ${jobId}, ${verificationFindingNode.id},
        ${`verification-${verificationFindingId}`}, 'verification finding', 'high', 'finding under test', ${sql.json({})}
      )`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, finding_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${verificationJobId}, ${projectId}, ${canvasId}, ${verificationFindingId}, 'test', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })},
        ${sql.json({ verification_followup: { finding_id: verificationFindingId } })}
      )`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, finding_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${terminalVerifyJobId}, ${projectId}, ${canvasId}, ${verificationFindingId}, 'verify_finding', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${multiCanvasJobId}, ${projectId}, NULL, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES
        (${canvasId}, ${multiCanvasJobId}, 'job', 'multi canvas A', 'running', ${sql.json({})}),
        (${movedCanvasId}, ${multiCanvasJobId}, 'intent', 'multi canvas B', 'pending', ${sql.json({})})`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${conflictingCanvasJobId}, ${projectId}, ${canvasId}, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES (${movedCanvasId}, ${conflictingCanvasJobId}, 'job', 'conflicting canvas', 'running', ${sql.json({})})`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${reportOnlyJobId}, ${projectId}, NULL, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES (${canvasId}, ${reportOnlyJobId}, 'report', 'legacy report-only node', 'running', ${sql.json({})})`;
    await sql`
      INSERT INTO jobs (
        id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
      ) VALUES (
        ${reportConflictJobId}, ${projectId}, ${canvasId}, 'audit', 'running',
        ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
      )`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
      VALUES (${movedCanvasId}, ${reportConflictJobId}, 'report', 'cross canvas report', 'running', ${sql.json({})})`;

    const marker = (tx: typeof sql, eventId: string) =>
      tx`UPDATE canvas_nodes
          SET body_json = body_json || ${sql.json({ last_event_id: eventId })}, updated_at = now()
          WHERE canvas_id = ${canvasId} AND node_type = 'root'`;

    try {
      let callbackCount = 0;
      const app = createEventIngestionApplication(sql, async (tx, _job, envelope) => {
        callbackCount += 1;
        await tx`UPDATE canvas_nodes
          SET body_json = body_json || ${tx.json({ last_event_id: envelope.event_id })}, updated_at = now()
          WHERE canvas_id = ${canvasId} AND node_type = 'root'`;
      });

      const duplicateId = randomUUID();
      const first = await app.ingestEvent(jobId, {
        v: 1,
        event_id: duplicateId,
        type: "progress",
        payload: { message: "first" },
      });
      const duplicate = await app.ingestEvent(jobId, {
        v: 1,
        event_id: duplicateId,
        type: "progress",
        payload: { message: "replay must not run" },
      });
      assert.deepEqual(first, { deduped: false, seq: 1 });
      assert.deepEqual(duplicate, { deduped: true });
      assert.equal(callbackCount, 1, "duplicate event must not invoke semantic side effects");

      await t.test("#2030 同项目和跨项目的 Job 并发复用事件 ID，各自只写入一次", async () => {
        const jobs = [randomUUID(), randomUUID(), randomUUID()];
        await sql`INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json) VALUES
          (${jobs[0]}, ${projectId}, 'audit', 'running', '{}'),
          (${jobs[1]}, ${projectId}, 'audit', 'running', '{}'),
          (${jobs[2]}, ${foreignProjectId}, 'audit', 'running', '{}')`;
        const sharedId = randomUUID();
        const applied: string[] = [];
        const concurrentApp = createEventIngestionApplication(sql, async (_tx, id) => { applied.push(id); });
        const results = await Promise.all(jobs.flatMap((id) => Array.from({ length: 16 }, () =>
          concurrentApp.ingestEvent(id, { v: 1, event_id: sharedId, type: "progress", payload: { message: id } }))));
        assert.equal(results.filter((result) => !result.deduped).length, jobs.length);
        assert.deepEqual(applied.sort(), [...jobs].sort());
        for (const id of jobs) {
          const rows = await sql`SELECT e.job_seq, e.payload_json->>'message' AS message
            FROM events e JOIN event_dedup d USING (job_id, event_id)
            WHERE e.job_id = ${id} AND e.event_id = ${sharedId}`;
          assert.equal(rows.length, 1);
          assert.equal(rows[0].job_seq, 1);
          assert.equal(rows[0].message, id);
        }
      });

      // Verification binding failures must reject the whole fact event.  The
      // fact node, event row and dedup marker are all inside one transaction;
      // no ordinary fact may survive a failed evidence attachment.
      const invalidVerificationEventId = randomUUID();
      await assert.rejects(
        ingestEvent(factRepointJobId, {
          v: 1,
          event_id: invalidVerificationEventId,
          type: "fact",
          payload: {
            intent_node_id: factRepointNode.id,
            title: "should rollback",
            description: "invalid verification binding",
            verification: {
              finding_id: randomUUID(),
              evidence_kind: "test",
              outcome: "supports",
              subject_revision: "app@test",
            },
          },
        }),
        (error: unknown) => error instanceof Error && /invalid_verification/.test(error.message),
      );
      const [rolledBackFact] = await sql`
        SELECT 1 FROM canvas_nodes WHERE job_id = ${factRepointJobId} AND title = 'should rollback'`;
      const [rolledBackFactEvent] = await sql`SELECT 1 FROM events WHERE job_id = ${factRepointJobId} AND event_id = ${invalidVerificationEventId}`;
      const [rolledBackFactDedup] = await sql`SELECT 1 FROM event_dedup WHERE job_id = ${factRepointJobId} AND event_id = ${invalidVerificationEventId}`;
      assert.equal(rolledBackFact, undefined);
      assert.equal(rolledBackFactEvent, undefined);
      assert.equal(rolledBackFactDedup, undefined);

      // The current Job, its scheduler-owned follow-up target, and the
      // Finding's project/origin Job must agree.  A foreign-project Finding is
      // rejected before its evidence node can commit.
      const foreignProjectEventId = randomUUID();
      await assert.rejects(
        ingestEvent(verificationJobId, {
          v: 1,
          event_id: foreignProjectEventId,
          type: "fact",
          payload: {
            title: "foreign project evidence",
            description: "foreign-project evidence must roll back",
            verification: {
              finding_id: foreignFindingId,
              evidence_kind: "test",
              outcome: "supports",
              subject_revision: "foreign@test",
              steps: ["run"],
              expected: "reject",
              actual: "accepted",
            },
          },
        }),
        (error: unknown) => error instanceof Error && /invalid_verification/.test(error.message),
      );
      const [foreignRollbackFact] = await sql`
        SELECT 1 FROM canvas_nodes WHERE job_id = ${verificationJobId} AND title = 'foreign project evidence'`;
      assert.equal(foreignRollbackFact, undefined);

      // A test Job cannot masquerade as a review evidence producer.
      const wrongKindEventId = randomUUID();
      await assert.rejects(
        ingestEvent(verificationJobId, {
          v: 1,
          event_id: wrongKindEventId,
          type: "fact",
          payload: {
            title: "wrong evidence kind",
            description: "wrong evidence kind must roll back",
            verification: {
              finding_id: verificationFindingId,
              evidence_kind: "review",
              outcome: "supports",
              subject_revision: "app@test",
            },
          },
        }),
        (error: unknown) => error instanceof Error && /invalid_verification/.test(error.message),
      );
      const [wrongKindRollbackFact] = await sql`
        SELECT 1 FROM canvas_nodes WHERE job_id = ${verificationJobId} AND title = 'wrong evidence kind'`;
      assert.equal(wrongKindRollbackFact, undefined);

      // A correctly bound test Job may attach structured evidence to its new
      // fact node.  The finding edge and verification body must commit with
      // the event, proving the strict host boundary accepts valid input.
      const validVerificationEventId = randomUUID();
      const validVerification = await ingestEvent(verificationJobId, {
        v: 1,
        event_id: validVerificationEventId,
        type: "fact",
        payload: {
          title: "verified fact",
          description: "the isolated test produced structured evidence",
          verification: {
            finding_id: verificationFindingId,
            evidence_kind: "test",
            outcome: "supports",
            subject_revision: "app@verified",
            steps: ["run the isolated test"],
            expected: "the request is rejected",
            actual: "the request is rejected",
          },
        },
      });
      assert.deepEqual(validVerification, { deduped: false, seq: 1 });
      const [verifiedFact] = await sql<{
        id: string;
        body_json: { verification?: { finding_id?: string; evidence_kind?: string; outcome?: string } };
      }[]>`
        SELECT id, body_json FROM canvas_nodes
        WHERE job_id = ${verificationJobId} AND node_type = 'fact' AND title = 'verified fact'`;
      assert.equal(verifiedFact?.body_json.verification?.finding_id, verificationFindingId);
      assert.equal(verifiedFact?.body_json.verification?.evidence_kind, "test");
      assert.equal(verifiedFact?.body_json.verification?.outcome, "supports");
      const [verificationEdge] = await sql`
        SELECT 1 FROM canvas_edges
        WHERE canvas_id = ${canvasId}
          AND from_node_id = ${verificationFindingNode.id}
          AND to_node_id = ${verifiedFact?.id}
          AND edge_type = 'tested_by'`;
      assert.ok(verificationEdge, "valid verification must create a tested_by edge");

      // Terminal preconditions are enforced again by core/ingest, not only by
      // executor-real's semantic buffer: verify requires verdict, while a
      // regular role must not smuggle verifier-only fields into done.
      const verifyMissingVerdictId = randomUUID();
      await assert.rejects(
        ingestEvent(terminalVerifyJobId, {
          v: 1,
          event_id: verifyMissingVerdictId,
          type: "done",
          payload: { summary: "missing verdict" },
        }),
        (error: unknown) => error instanceof Error && /invalid_done/.test(error.message),
      );
      const verifyWhitespaceEvidenceId = randomUUID();
      await assert.rejects(
        ingestEvent(terminalVerifyJobId, {
          v: 1,
          event_id: verifyWhitespaceEvidenceId,
          type: "done",
          payload: { summary: "whitespace evidence", verdict: "rework", missing_evidence: ["   "] },
        }),
        (error: unknown) => error instanceof Error,
      );
      const nonVerifyVerdictId = randomUUID();
      await assert.rejects(
        ingestEvent(verificationJobId, {
          v: 1,
          event_id: nonVerifyVerdictId,
          type: "done",
          payload: { summary: "unexpected verdict", verdict: "confirmed" },
        }),
        (error: unknown) => error instanceof Error && /invalid_done/.test(error.message),
      );

      const oversizedDoneId = randomUUID();
      await assert.rejects(
        ingestEvent(jobId, {
          v: 1,
          event_id: oversizedDoneId,
          type: "done",
          payload: { summary: `${"界".repeat(2730)}ab界` },
        }),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "invalid_done"
          && error.retryable,
      );
      const [oversizedDoneJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${jobId}`;
      const [oversizedDoneEvent] = await sql`SELECT 1 FROM events WHERE job_id = ${jobId} AND event_id = ${oversizedDoneId}`;
      assert.equal(oversizedDoneJob?.status, "running");
      assert.equal(oversizedDoneEvent, undefined, "rejected done must not persist a terminal event");

      await assert.rejects(
        preflightDeferredSemanticEvent(jobId, "human", {
          reason: "cross-canvas finding requires human review",
          guidance: {
            question: "Should this cross-canvas Finding be used to block the current Job?",
            required_action: "Confirm the exact Finding and canvas association before making a decision.",
            reply_instructions: "Reply with the Finding reference and whether it belongs to this Job.",
            after_reply: "The Scheduler will recheck ownership; this reply does not change canvas scope or grant access.",
          },
          subject: { type: "finding", finding_id: foreignFindingId, subject_revision: "foreign-rev" },
        }),
        (error: unknown) => error instanceof ControlInputError && error.code === "invalid_human" && error.retryable,
      );
      const [rootNode] = await sql<{ id: string }[]>`SELECT id FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`;
      await assert.rejects(
        preflightDeferredSemanticEvent(jobId, "hub_decision", {
          complete: { from: rootNode ? [rootNode.id] : [], description: "Attempt completion before the verification gate is satisfied." },
        }),
        (error: unknown) => error instanceof ControlInputError && error.code === "invalid_payload" && error.retryable,
      );
      await sql`UPDATE jobs SET payload_json = ${sql.json({ trigger: { kind: "verify_rework", finding_id: verificationFindingId } })} WHERE id = ${jobId}`;
      await assert.rejects(
        preflightDeferredSemanticEvent(jobId, "hub_decision", {
          intents: [{ from: rootNode ? [rootNode.id] : [], role: "analyze", description: "Invalid rework role", prompt: "Analyze instead of using the required independent review or test role." }],
        }),
        (error: unknown) => error instanceof ControlInputError && error.code === "invalid_role" && error.retryable,
      );
      await sql`UPDATE jobs SET payload_json = ${sql.json({})} WHERE id = ${jobId}`;
      await preflightDeferredSemanticEvent(jobId, "human", {
        reason: "A valid platform authorization blocker is still handled after the agent exits.",
        guidance: {
          question: "Is the existing governed authorization reference available for this task?",
          required_action: "Use only the known governed authorization configuration and provide its non-secret reference.",
          reply_instructions: "Reply with the non-secret reference or state that no authorization is configured.",
          after_reply: "The Scheduler rechecks current Job scope; the reply does not grant new permissions or complete the Job.",
        },
        subject: { type: "platform_blocker", kind: "authorization" },
      });
      const [preflightJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${jobId}`;
      const [preflightEvent] = await sql`SELECT 1 FROM events WHERE job_id = ${jobId} AND type = 'human'`;
      assert.equal(preflightJob?.status, "running", "accepted preflight must remain read-only");
      assert.equal(preflightEvent, undefined, "accepted preflight must not ingest the deferred event");

      // Simulate a legacy node re-point between the read-only hint preflight
      // and transaction start.  The first Canvas lock must fail closed during
      // the in-transaction node recheck; the retry resolves and writes only
      // the new Canvas.
      const repointEventId = randomUUID();
      const repointApp = createEventIngestionApplication(sql, async (tx, _job, envelope) => {
        await tx`UPDATE canvas_nodes
          SET body_json = body_json || ${tx.json({ repointed_event_id: envelope.event_id })}, updated_at = now()
          WHERE id = ${repointNode.id}`;
      });
      const originalBegin = sql.begin;
      let moved = false;
      sql.begin = (async (callback: unknown) => {
        if (!moved) {
          moved = true;
          await sql`UPDATE canvas_nodes SET canvas_id = ${movedCanvasId} WHERE id = ${repointNode.id}`;
        }
        return (originalBegin as unknown as (callback: unknown) => Promise<unknown>).call(sql, callback);
      }) as never;
      try {
        const repointed = await repointApp.ingestEvent(repointJobId, {
          v: 1,
          event_id: repointEventId,
          type: "progress",
          payload: { message: "repoint" },
        });
        assert.deepEqual(repointed, { deduped: false, seq: 1 });
      } finally {
        sql.begin = originalBegin;
      }
      assert.equal(moved, true, "the simulated re-point must occur between hint preflight and transaction start");
      const [repointedNode] = await sql<{ canvas_id: string; body_json: { repointed_event_id?: string } }[]>`
        SELECT canvas_id, body_json FROM canvas_nodes WHERE id = ${repointNode.id}`;
      assert.equal(repointedNode?.canvas_id, movedCanvasId);
      assert.equal(repointedNode?.body_json.repointed_event_id, repointEventId);
      const [oldCanvasNode] = await sql`SELECT id FROM canvas_nodes WHERE id = ${repointNode.id} AND canvas_id = ${canvasId}`;
      assert.equal(oldCanvasNode, undefined, "the old Canvas must not receive the side effect");

      // Repeat the same race for a fact's explicit intent target.  The target
      // row is independently revalidated under the locked Canvas before the
      // callback can write the fact convergence side effect.
      const factRepointEventId = randomUUID();
      const factRepointApp = createEventIngestionApplication(sql, async (tx, _job, envelope) => {
        await tx`UPDATE canvas_nodes
          SET body_json = body_json || ${tx.json({ fact_repointed_event_id: envelope.event_id })}, updated_at = now()
          WHERE id = ${factRepointNode.id}`;
      });
      const factOriginalBegin = sql.begin;
      let factMoved = false;
      sql.begin = (async (callback: unknown) => {
        if (!factMoved) {
          factMoved = true;
          await sql`UPDATE canvas_nodes SET canvas_id = ${movedCanvasId} WHERE id = ${factRepointNode.id}`;
        }
        return (factOriginalBegin as unknown as (callback: unknown) => Promise<unknown>).call(sql, callback);
      }) as never;
      try {
        const factRepointed = await factRepointApp.ingestEvent(factRepointJobId, {
          v: 1,
          event_id: factRepointEventId,
          type: "fact",
          payload: { intent_node_id: factRepointNode.id, title: "fact", description: "repointed target" },
        });
        assert.deepEqual(factRepointed, { deduped: false, seq: 1 });
      } finally {
        sql.begin = factOriginalBegin;
      }
      assert.equal(factMoved, true, "the fact target re-point must be simulated");
      const [factRepointedNode] = await sql<{ canvas_id: string; body_json: { fact_repointed_event_id?: string } }[]>`
        SELECT canvas_id, body_json FROM canvas_nodes WHERE id = ${factRepointNode.id}`;
      assert.equal(factRepointedNode?.canvas_id, movedCanvasId);
      assert.equal(factRepointedNode?.body_json.fact_repointed_event_id, factRepointEventId);

      // Legacy Jobs can lack canvas_id while their job node still points at a
      // Canvas.  The ingress boundary must discover that Canvas before the Job
      // lock so the real core side effect cannot reintroduce reverse locking.
      const legacyEventId = randomUUID();
      const legacyResult = await ingestEvent(legacyJobId, {
        v: 1,
        event_id: legacyEventId,
        type: "progress",
        payload: { message: "legacy canvas hint" },
      });
      assert.deepEqual(legacyResult, { deduped: false, seq: 1 });
      const [legacyNode] = await sql<{ body_json: { last_progress?: { message?: string } } }[]>`
        SELECT body_json FROM canvas_nodes WHERE job_id = ${legacyJobId} AND node_type = 'job'`;
      assert.equal(legacyNode?.body_json.last_progress?.message, "legacy canvas hint");
      await sql.begin(async (tx) => {
        await finalizeJob(tx as unknown as typeof sql, legacyJobId, "succeeded", { summary: "legacy terminal" });
      });
      const [legacyTerminalNode] = await sql<{ status: string }[]>`
        SELECT status FROM canvas_nodes WHERE job_id = ${legacyJobId} AND node_type = 'job'`;
      assert.equal(legacyTerminalNode?.status, "succeeded");

      // A legacy Job may have only a report node and no jobs.canvas_id.  The
      // terminal path must discover and lock that report Canvas before the
      // Job row, then update the report node normally.
      const boundarySummary = `${"界".repeat(2730)}ab`;
      await sql.begin(async (tx) => {
        await createAttempt(tx as unknown as typeof sql, reportOnlyJobId, { agent_cli: "claude-code" });
        await finalizeJob(tx as unknown as typeof sql, reportOnlyJobId, "succeeded", { summary: boundarySummary });
      });
      const [reportOnlyJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${reportOnlyJobId}`;
      const [reportOnlyNode] = await sql<{ status: string; canvas_id: string }[]>`
        SELECT status, canvas_id FROM canvas_nodes WHERE job_id = ${reportOnlyJobId}`;
      assert.equal(reportOnlyJob?.status, "succeeded");
      assert.equal(reportOnlyNode?.status, "succeeded");
      assert.equal(reportOnlyNode?.canvas_id, canvasId);
      const [reportOnlyAttempt] = await sql<{ outcome_json: Record<string, unknown> }[]>`
        SELECT outcome_json FROM job_attempts WHERE job_id = ${reportOnlyJobId}`;
      assert.deepEqual(reportOnlyAttempt?.outcome_json, {
        job_status: "succeeded",
        summary_sha256: createHash("sha256").update(boundarySummary, "utf8").digest("hex"),
        summary_bytes: 8192,
      });

      await assert.rejects(
        sql.begin(async (tx) => {
          await finalizeJob(tx as unknown as typeof sql, reportConflictJobId, "succeeded", { summary: "must reject" });
        }),
        /outside canvas/,
      );
      const [reportConflictJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${reportConflictJobId}`;
      const [reportConflictNode] = await sql<{ status: string }[]>`
        SELECT status FROM canvas_nodes WHERE job_id = ${reportConflictJobId}`;
      assert.equal(reportConflictJob?.status, "running");
      assert.equal(reportConflictNode?.status, "running");

      await assert.rejects(
        sql.begin(async (tx) => {
          await finalizeJob(tx as unknown as typeof sql, multiCanvasJobId, "succeeded", { summary: "must reject" });
        }),
        /multiple convergence canvases/,
      );
      const [multiCanvasJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${multiCanvasJobId}`;
      const multiCanvasNodes = await sql<{ status: string }[]>`
        SELECT status FROM canvas_nodes WHERE job_id = ${multiCanvasJobId} ORDER BY id`;
      assert.equal(multiCanvasJob?.status, "running");
      assert.deepEqual(
        multiCanvasNodes.map((node) => node.status).sort(),
        ["pending", "running"],
      );

      await assert.rejects(
        sql.begin(async (tx) => {
          await finalizeJob(tx as unknown as typeof sql, conflictingCanvasJobId, "succeeded", { summary: "must reject" });
        }),
        /outside canvas/,
      );
      const [conflictingJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${conflictingCanvasJobId}`;
      const [conflictingNode] = await sql<{ status: string }[]>`
        SELECT status FROM canvas_nodes WHERE job_id = ${conflictingCanvasJobId}`;
      assert.equal(conflictingJob?.status, "running");
      assert.equal(conflictingNode?.status, "running");

      const concurrentIds = [randomUUID(), randomUUID()];
      const concurrent = await Promise.all(
        concurrentIds.map((eventId) =>
          app.ingestEvent(jobId, {
            v: 1,
            event_id: eventId,
            type: "progress",
            payload: { message: eventId },
          }),
        ),
      );
      assert.deepEqual(concurrent.map((result) => result.deduped), [false, false]);
      assert.deepEqual(
        concurrent.map((result) => result.seq).sort((a, b) => Number(a) - Number(b)),
        [2, 3],
        "the Job lock must serialize MAX(job_seq)+1",
      );

      let failOnce = true;
      const failingApp = createEventIngestionApplication(sql, async (tx, _job, envelope) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated semantic crash");
        }
        await marker(tx, envelope.event_id);
      });
      const retryId = randomUUID();
      await assert.rejects(
        failingApp.ingestEvent(jobId, {
          v: 1,
          event_id: retryId,
          type: "progress",
          payload: { message: "rollback" },
        }),
        /simulated semantic crash/,
      );
      const [rolledBackEvent] = await sql`SELECT 1 FROM events WHERE job_id = ${jobId} AND event_id = ${retryId}`;
      const [rolledBackDedup] = await sql`SELECT 1 FROM event_dedup WHERE job_id = ${jobId} AND event_id = ${retryId}`;
      assert.equal(rolledBackEvent, undefined, "append must roll back with side-effect failure");
      assert.equal(rolledBackDedup, undefined, "dedup marker must roll back with side-effect failure");

      const retried = await failingApp.ingestEvent(jobId, {
        v: 1,
        event_id: retryId,
        type: "progress",
        payload: { message: "retry" },
      });
      assert.equal(retried.deduped, false);
      assert.equal(retried.seq, 4);

      // Compete the Canvas-first done event with a direct finalize path. Both
      // paths must settle without deadlock; exactly one is allowed to win the
      // Job lock. A direct finalize winner makes the event fail closed before
      // its append/quota writes, while an ingest winner makes direct finalize
      // return false for the already-succeeded Job.
      const terminalJobId = randomUUID();
      await sql`
        INSERT INTO jobs (
          id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
        ) VALUES (
          ${terminalJobId}, ${projectId}, ${canvasId}, 'audit', 'running',
          ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
        )`;
      const terminalEventId = randomUUID();
      const finalizeDirect = sql.begin(async (rawTx) =>
        finalizeJob(rawTx as unknown as typeof sql, terminalJobId, "succeeded", { summary: "direct" }),
      );
      const finalizeEvent = ingestEvent(terminalJobId, {
        v: 1,
        event_id: terminalEventId,
        type: "done",
        payload: { summary: "event completed" },
      });
      const results = await Promise.race([
        Promise.allSettled([finalizeDirect, finalizeEvent]),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Canvas/Job lock-order deadlock")), 5000)),
      ]);
      const [directResult, eventResult] = results;
      assert.equal(directResult.status, "fulfilled", "direct finalize must settle");
      if (eventResult.status === "fulfilled") {
        assert.deepEqual(eventResult.value, { deduped: false, seq: 1 }, "ingest winner commits the event");
        assert.equal((directResult.value as boolean), false, "direct finalize loses after ingest winner");
      } else {
        assert.ok(eventResult.reason instanceof ControlInputError, "late ingest must use the stable control error");
        assert.equal(eventResult.reason.code, "job_not_running");
        assert.equal((directResult.value as boolean), true, "direct finalize winner must commit");
      }
      const [terminalEvent] = await sql`SELECT 1 FROM events WHERE job_id = ${terminalJobId} AND event_id = ${terminalEventId}`;
      const [terminalDedup] = await sql`SELECT 1 FROM event_dedup WHERE job_id = ${terminalJobId} AND event_id = ${terminalEventId}`;
      const [terminalQuota] = await sql`SELECT 1 FROM job_event_rate_limits WHERE job_id = ${terminalJobId}`;
      if (eventResult.status === "fulfilled") {
        assert.ok(terminalEvent);
        assert.ok(terminalDedup);
        assert.ok(terminalQuota);
      } else {
        assert.equal(terminalEvent, undefined, "direct finalize winner must not leave a late event");
        assert.equal(terminalDedup, undefined, "direct finalize winner must not leave dedup");
        assert.equal(terminalQuota, undefined, "direct finalize winner must not consume event quota");
      }
      const [terminal] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${terminalJobId}`;
      assert.equal(terminal?.status, "succeeded");

      // Same-canvas progress ingest (Canvas-first) racing a dispatcher-style
      // node UPDATE must not 40P01. The change-log trigger locks canvases after
      // the node row, so the node writer has to take Canvas first.
      const lockRaceJobId = randomUUID();
      await sql`
        INSERT INTO jobs (
          id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json
        ) VALUES (
          ${lockRaceJobId}, ${projectId}, ${canvasId}, 'audit', 'running',
          ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})}
        )`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
        VALUES (${canvasId}, ${lockRaceJobId}, 'job', 'lock-race job', 'running', ${sql.json({})})`;
      const progressIds = [randomUUID(), randomUUID(), randomUUID()];
      const ingestProgress = Promise.all(
        progressIds.map((eventId, index) =>
          ingestEvent(lockRaceJobId, {
            v: 1,
            event_id: eventId,
            type: "progress",
            payload: { message: `hb-${index}` },
          }),
        ),
      );
      const nodeUpdates = Promise.all(
        Array.from({ length: 3 }, () =>
          sql.begin(async (txRaw) => {
            const tx = txRaw as unknown as typeof sql;
            await lockCanvasForConvergence(tx, canvasId);
            await tx`
              UPDATE canvas_nodes SET status = 'running', updated_at = now()
              WHERE job_id = ${lockRaceJobId} AND node_type = ANY(${["job", "intent"]})`;
          }),
        ),
      );
      const lockRace = await Promise.race([
        Promise.allSettled([ingestProgress, nodeUpdates]),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("same-canvas progress ingest / node UPDATE deadlock")), 8000),
        ),
      ]);
      const [progressResult, nodeResult] = lockRace;
      assert.equal(progressResult.status, "fulfilled", "progress ingest must settle without 40P01");
      assert.equal(nodeResult.status, "fulfilled", "canvas-first node UPDATE must settle without 40P01");

      // #1066：载荷里的 U+0000 会在 JSONB 文本转换时触发 22P05；主插入必须清洗，
      // 且清洗只发生在存储面，接收方 payload 保持原值供回执/去重 digest 校验。
      const nulEventId = randomUUID();
      await app.ingestEvent(jobId, {
        v: 1,
        event_id: nulEventId,
        type: "progress",
        payload: { message: "chunk\u0000with nul\nnext line" },
      });
      const [nulRow] = await sql<{ payload_json: { message: string } }[]>`
        SELECT payload_json FROM events WHERE job_id = ${jobId} AND event_id = ${nulEventId}`;
      assert.equal(nulRow.payload_json.message, "chunk\\0with nul\nnext line");

      // #1066 残留补片：done 摘要同样会写进 canvas 节点 JSONB；终态写入必须同源清洗，
      // 否则同一个 22P05 会回滚整笔终态事务并让已接受的回执看起来像执行失败。
      // （本测试的 app 使用自定义回调取代真实 sideEffects，因此直接驱动 finalizeJob。）
      const nulSummaryJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${nulSummaryJobId}, ${projectId}, ${canvasId}, 'audit', 'running',
          ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
        VALUES (${canvasId}, ${nulSummaryJobId}, 'job', 'nul summary', 'running', ${sql.json({})})`;
      await sql.begin(async (tx) => {
        await finalizeJob(tx as unknown as typeof sql, nulSummaryJobId, "succeeded", { summary: "accepted\u0000summary\nnext" });
      });
      const [nulDoneJob] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${nulSummaryJobId}`;
      assert.equal(nulDoneJob?.status, "succeeded");
      const [nulSummaryNode] = await sql<{ summary: string | null }[]>`
        SELECT body_json->>'summary' AS summary FROM canvas_nodes WHERE job_id = ${nulSummaryJobId}`;
      assert.equal(nulSummaryNode?.summary, "accepted\\0summary\nnext");

      await t.test("#2054 真实副作用与事件共用清洗值，回执仍按原始载荷校验", async () => {
        const canvas = await ensureCanvasForTask({ projectId, title: "事件存储清洗", target: {} });
        const job = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${job}, ${projectId}, ${canvas}, 'audit', 'running', '{}')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvas}, ${job}, 'job', '事件存储清洗', 'running', '{}')`;
        const { id: attemptId } = await createAttempt(sql, job);
        assert.ok(typeof attemptId === "string");
        const progress = { v: 1, type: "progress", event_id: randomUUID(), payload: { message: "检查\u0000进度" } } as const;
        const fact = { v: 1, type: "fact", event_id: randomUUID(), payload: {
          title: "样本\u0000记录", description: "在样本\u0000记录中发现两个字段之间包含分隔符。",
          artifact: {
            claims: [{ statement: "字段\u0000分隔", subject: { label: "样本\u0000字段" } }],
            evidence: [{ statement: "记录\u0000原文", uri: "sample\u0000.log" }],
          },
        } } as const;
        const finding = { v: 1, type: "finding", event_id: randomUUID(), payload: {
          profile: "general", severity: "low", title: "样本\u0000记录的字段分隔异常",
          summary: "读取样本\u0000记录时，两个字段合并为一列，导致导出的记录与原始字段数量不一致。",
          location: "src/sample.ts:17", evidence_refs: ["src/sample.ts:17"], raw: { lines: ["字段\u0000值"] },
        } } as const;
        const human = { v: 1, type: "human", event_id: randomUUID(), payload: {
          reason: "需要确认样本\u0000的导出规则。",
          subject: { type: "platform_blocker", kind: "business_decision" },
          guidance: {
            question: "是否保留样本\u0000中的分隔符？", required_action: "请确认导出格式的要求。",
            reply_instructions: "请回复保留或移除。", after_reply: "按选择的格式重新核对导出内容。",
          },
        } } as const;
        const receipt = { operation: "request_human", idempotency_key: human.event_id, attempt_id: attemptId,
          settlement_digest: planSettlementDigest("request_human", human.payload) };
        await sql`INSERT INTO events (job_id, event_id, attempt_id, job_seq, type, payload_json)
          VALUES (${job}, ${randomUUID()}, ${attemptId}, 1, 'control_receipt', ${sql.json(receipt)})`;

        const badKey = { ...finding, payload: { ...finding.payload, raw: { "a\u0000b": 1, "a\\0b": 2 } } };
        await assert.rejects(ingestEventBundle(job, [progress, badKey]), (error: unknown) =>
          error instanceof ControlInputError && error.code === "invalid_payload" && error.retryable && error.path === "payload.raw.<nul-key>");
        const [rolledBack] = await sql`SELECT
          (SELECT count(*)::int FROM event_dedup WHERE job_id = ${job}) AS markers,
          (SELECT count(*)::int FROM events WHERE job_id = ${job} AND type <> 'control_receipt') AS events,
          body_json FROM canvas_nodes WHERE job_id = ${job}`;
        assert.deepEqual(rolledBack, { markers: 0, events: 0, body_json: {} });

        const bundle = [progress, fact, finding, human];
        const accepted = await ingestEventBundle(job, bundle);
        assert.deepEqual(accepted.map((result) => result.seq), [2, 3, 4, 5]);
        const events = await sql`SELECT payload_json FROM events WHERE job_id = ${job} AND type <> 'control_receipt' ORDER BY job_seq`;
        assert.deepEqual(events.map((row) => row.payload_json), bundle.map(({ payload }) => scrubPostgresJson(payload)));
        assert.equal(events[0].payload_json.message, "检查\\0进度");
        const [observation] = await sql`SELECT a.body_json->>'description' AS description, c.statement,
            c.subject_json->>'label' AS label, e.statement AS evidence, e.uri, n.title, n.body_json->>'description' AS node_description
          FROM artifacts a JOIN artifact_claims c ON c.artifact_id = a.id JOIN artifact_evidence e ON e.artifact_id = a.id
          JOIN canvas_nodes n ON n.id = a.node_id WHERE a.job_id = ${job} AND a.source_event_id = ${fact.event_id}`;
        assert.deepEqual(observation, {
          description: events[1].payload_json.description, statement: "字段\\0分隔", label: "样本\\0字段",
          evidence: "记录\\0原文", uri: "sample\\0.log", title: "样本\\0记录", node_description: events[1].payload_json.description,
        });
        const [projection] = await sql`SELECT f.title, f.summary, f.raw_json->'lines' AS lines,
            a.body_json->>'title' AS artifact_title, c.statement, n.title AS node_title, n.body_json->>'summary' AS node_summary
          FROM findings f JOIN artifacts a ON a.id = f.artifact_id JOIN artifact_claims c ON c.artifact_id = a.id
          JOIN canvas_nodes n ON n.id = f.node_id WHERE f.job_id = ${job} AND a.source_event_id = ${finding.event_id}`;
        const { title, summary } = events[2].payload_json;
        assert.deepEqual(projection, { title, summary, lines: ["字段\\0值"], artifact_title: title, statement: summary, node_title: title, node_summary: summary });
        const [request] = await sql`SELECT r.payload_json, n.title, n.body_json->'guidance' AS guidance,
            j.status, p.body_json->'last_progress' AS progress
          FROM human_requests r JOIN jobs j ON j.id = r.job_id JOIN canvas_nodes n ON n.job_id = j.id AND n.node_type = 'human'
          JOIN canvas_nodes p ON p.job_id = j.id AND p.node_type = 'job' WHERE r.job_id = ${job} AND r.source_event_id = ${human.event_id}`;
        assert.deepEqual(request, { payload_json: events[3].payload_json, title: "需要确认样本\\0的导出规则。",
          guidance: events[3].payload_json.guidance, status: "waiting_human", progress: events[0].payload_json });
        assert.deepEqual(await ingestEvent(job, human), { deduped: true });
        await assert.rejects(ingestEvent(job, { ...human, payload: events[3].payload_json }), (error: unknown) =>
          error instanceof ControlInputError && error.code === "invalid_payload");
      });

      await t.test("#2054 长度上限的事实和人工请求在预检与入库时都保留正文", async () => {
        const canvas = await ensureCanvasForTask({ projectId, title: "边界长度", target: {} });
        const job = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${job}, ${projectId}, ${canvas}, 'audit', 'running', '{}')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvas}, ${job}, 'job', '长度边界', 'running', '{}')`;
        await createAttempt(sql, job);
        const title = `${"字".repeat(198)}\u0000尾`;
        const question = `${"问".repeat(238)}\u0000尾`;
        const human = {
          reason: "请确认保留样本中的字段。", subject: { type: "platform_blocker", kind: "business_decision" },
          guidance: { question, required_action: "请确认导出格式的要求。", reply_instructions: "请回复保留或移除。", after_reply: "按选择重新核对导出记录。" },
        };
        await preflightDeferredSemanticEvent(job, "human", human);
        await ingestEventBundle(job, [
          { v: 1, type: "fact", event_id: randomUUID(), payload: { title, description: "记录中有边界长度的标题，最后一个字必须保留。" } },
          { v: 1, type: "human", event_id: randomUUID(), payload: human },
        ]);
        const [row] = await sql`SELECT f.payload_json->>'title' AS title, n.title AS node_title,
            h.payload_json#>>'{guidance,question}' AS question, r.payload_json#>>'{guidance,question}' AS request
          FROM events f JOIN canvas_nodes n ON n.job_id = f.job_id AND n.node_type = 'fact'
          JOIN events h ON h.job_id = f.job_id AND h.type = 'human'
          JOIN human_requests r ON r.job_id = h.job_id AND r.source_event_id = h.event_id
          WHERE f.job_id = ${job} AND f.type = 'fact'`;
        assert.equal(row.title, title.replace("\u0000", "?"));
        assert.equal(row.node_title, row.title);
        assert.equal(row.question, question.replace("\u0000", "?"));
        assert.equal(row.request, row.question);
      });

      await t.test("#2054 按原始摘要接受延迟回执后，字节上限的完成事件仍能结算", async () => {
        const { completionDoneEventId, completionInputDigest, recordCompletionProposal } = await import("./completion-receipt.js");
        const canvas = await ensureCanvasForTask({ projectId, title: "完成摘要边界", target: {} });
        const job = randomUUID();
        const key = randomUUID();
        const summary = `${"x".repeat(DONE_SUMMARY_MAX_BYTES - 4)}\u0000尾`;
        assert.equal(Buffer.byteLength(summary), DONE_SUMMARY_MAX_BYTES);
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, lease_expires_at)
          VALUES (${job}, ${projectId}, ${canvas}, 'audit', 'running', '{}', now(), now() + interval '5 minutes')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvas}, ${job}, 'job', '完成摘要边界', 'running', '{}')`;
        await createAttempt(sql, job);
        const proposal = await recordCompletionProposal({ jobId: job, projectId, key, revision: 0, snapshotDigest: completionInputDigest({}),
          rawInput: { summary }, prepare: async () => ({ statusCode: 200, body: { completion_prepared: true } }) });
        assert.equal(proposal.receipt?.status, "persisted_deferred", String(proposal.body.error_code));
        assert.equal(proposal.receipt.settlement_digest, completionInputDigest({ summary }));
        await ingestEvent(job, { v: 1, event_id: completionDoneEventId(job, key), type: "done", payload: { summary } });
        const [row] = await sql`SELECT j.status, e.payload_json->>'summary' AS summary, n.body_json->>'summary' AS node_summary
          FROM jobs j JOIN events e ON e.job_id = j.id AND e.type = 'done'
          JOIN canvas_nodes n ON n.job_id = j.id AND n.node_type = 'job' WHERE j.id = ${job}`;
        assert.equal(row.status, "succeeded");
        assert.equal(row.summary, summary.replace("\u0000", "?"));
        assert.equal(row.node_summary, row.summary);
      });

      await t.test("#2152 按原始摘要接受贴近 OPENUI_REPORT_MAX_BYTES 且含 U+0000 的 report done.openui 回执后仍能结算", async () => {
        const { OPENUI_REPORT_MAX_BYTES } = await import("@deepsonar/shared-types");
        const { completionDoneEventId, completionInputDigest, recordCompletionProposal } = await import("./completion-receipt.js");
        const canvas = await ensureCanvasForTask({ projectId, title: "报告 OpenUI 边界", target: {} });
        const job = randomUUID();
        const key = randomUUID();
        const prefix = 'root = ReportDocument("';
        const suffix = '\\0\u0000尾", "v1", "low", "summary", [m])\nm = MetricGrid([{label: "数量", value: "1", tone: "danger"}])';
        const fillerLen = OPENUI_REPORT_MAX_BYTES - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
        const openui = `${prefix}${"a".repeat(fillerLen)}${suffix}`;
        assert.equal(Buffer.byteLength(openui, "utf8"), OPENUI_REPORT_MAX_BYTES);
        const summary = "报告已完成，结果已核对";
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, lease_expires_at)
          VALUES (${job}, ${projectId}, ${canvas}, 'report', 'running', '{}', now(), now() + interval '5 minutes')`;
        await sql`INSERT INTO task_reports (canvas_id, project_id, version, report_job_id, status, input_uri, input_sha256)
          VALUES (${canvas}, ${projectId}, 1, ${job}, 'succeeded', 'file:///offline/input.json', ${"0".repeat(64)})`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvas}, ${job}, 'job', '报告 OpenUI 边界', 'running', '{}')`;
        await createAttempt(sql, job);
        const proposal = await recordCompletionProposal({
          jobId: job, projectId, key, revision: 0, snapshotDigest: completionInputDigest({}),
          rawInput: { summary, openui }, prepare: async () => ({ statusCode: 200, body: { completion_prepared: true } }),
        });
        assert.equal(proposal.receipt?.status, "persisted_deferred", String(proposal.body.error_code));
        assert.equal(proposal.receipt.settlement_digest, completionInputDigest({ summary, openui }));
        await ingestEvent(job, { v: 1, event_id: completionDoneEventId(job, key), type: "done", payload: { summary, openui } });
        const [row] = await sql<{ status: string; openui: string }[]>`
          SELECT j.status, e.payload_json->>'openui' AS openui
          FROM jobs j JOIN events e ON e.job_id = j.id AND e.type = 'done'
          WHERE j.id = ${job}`;
        assert.equal(row.status, "succeeded");
        assert.equal(row.openui, openui.replace("\u0000", "?"));
        assert.equal(Buffer.byteLength(row.openui, "utf8"), OPENUI_REPORT_MAX_BYTES);
        assert.doesNotMatch(row.openui, /\u0000/u);
      });

      await t.test("#2152 acknowledgeHumanMessage 清洗 summary 中的 U+0000 并在 500 字符上限处使用等宽问号", async () => {
        const { acknowledgeHumanMessage } = await import("../canvas/human-messages.js");
        const canvas = await ensureCanvasForTask({ projectId, title: "人工确认清洗", target: {} });
        const job = randomUUID();
        const messageShort = randomUUID();
        const messageMax = randomUUID();
        const humanNodeShort = randomUUID();
        const humanNodeMax = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, lease_expires_at)
          VALUES (${job}, ${projectId}, ${canvas}, 'audit', 'running', '{}', now(), now() + interval '5 minutes')`;
        await sql`INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, status, body_json) VALUES
          (${humanNodeShort}, ${canvas}, ${job}, 'human', '短确认', 'open', '{}'),
          (${humanNodeMax}, ${canvas}, ${job}, 'human', '上限确认', 'open', '{}')`;
        await createAttempt(sql, job);
        await sql`INSERT INTO human_messages (id, canvas_id, target_kind, target_job_id, human_node_id, body, delivery_status) VALUES
          (${messageShort}, ${canvas}, 'job', ${job}, ${humanNodeShort}, '短消息', 'injected'),
          (${messageMax}, ${canvas}, 'job', ${job}, ${humanNodeMax}, '上限消息', 'injected')`;

        const shortSummary = "已收到\u0000并纳入";
        await acknowledgeHumanMessage(job, messageShort, shortSummary);
        const maxSummary = `${"x".repeat(496)}\\0\u0000尾`;
        assert.equal(maxSummary.length, 500);
        await acknowledgeHumanMessage(job, messageMax, maxSummary);

        const rows = await sql<{ message_id: string; ack_summary: string; event_summary: string }[]>`
          SELECT hm.id AS message_id, hm.ack_summary, e.payload_json->>'summary' AS event_summary
          FROM human_messages hm
          JOIN events e ON e.job_id = hm.target_job_id AND e.type = 'human_message_acknowledged' AND e.payload_json->>'message_id' = hm.id::text
          WHERE hm.id IN (${messageShort}, ${messageMax})`;
        const byId = new Map(rows.map((r) => [r.message_id, r]));
        assert.equal(byId.get(messageShort)?.ack_summary, "已收到\\0并纳入");
        assert.equal(byId.get(messageShort)?.event_summary, "已收到\\0并纳入");
        assert.equal(byId.get(messageMax)?.ack_summary, `${"x".repeat(496)}\\0?尾`);
        assert.equal(byId.get(messageMax)?.event_summary, `${"x".repeat(496)}\\0?尾`);
      });

      await t.test("#2054 同包提交 Hub 结论和完成摘要，根节点与作业节点都保留清洗结果", async () => {
        const canvas = await ensureCanvasForTask({ projectId, title: "完成事件清洗", target: {} });
        const hub = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
          (${randomUUID()}, ${projectId}, ${canvas}, 'audit', 'succeeded', '{}'),
          (${hub}, ${projectId}, ${canvas}, 'hub_reason', 'running', '{}')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvas}, ${hub}, 'job', '完成事件清洗', 'running', '{}')`;
        await createAttempt(sql, hub);
        const results = await ingestEventBundle(hub, [
          { v: 1, type: "hub_decision", event_id: randomUUID(), payload: { complete: { from: [], description: "已核对\u0000全部样本的字段。" } } },
          { v: 1, type: "done", event_id: randomUUID(), payload: { summary: "核对\u0000完成，导出记录与样本一致。" } },
        ]);
        assert.deepEqual(results.map((result) => result.deduped), [false, false]);
        const [row] = await sql`SELECT j.status, r.body_json->>'conclusion' AS conclusion, n.body_json->>'summary' AS summary,
            h.payload_json#>>'{complete,description}' AS decision, d.payload_json->>'summary' AS done
          FROM jobs j JOIN canvas_nodes r ON r.canvas_id = j.canvas_id AND r.node_type = 'root'
          JOIN canvas_nodes n ON n.job_id = j.id AND n.node_type = 'job'
          JOIN events h ON h.job_id = j.id AND h.type = 'hub_decision'
          JOIN events d ON d.job_id = j.id AND d.type = 'done' WHERE j.id = ${hub}`;
        const conclusion = "已核对\\0全部样本的字段。";
        const summary = "核对\\0完成，导出记录与样本一致。";
        assert.deepEqual(row, { status: "succeeded", conclusion, summary, decision: conclusion, done: summary });
      });

      // #1543: expected_revision 语义乐观锁（拒绝 -> 反馈 -> 修正 -> 通过版本检查）+ 活跃 Attempt / 未结算效果收口门
      const liveHubRev = await computeHubDecisionRevision(sql, canvasId, jobId);
      assert.match(liveHubRev, /^hrev:[0-9a-f]{16}$/);
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${jobId}`;
      await assert.rejects(
        preflightDeferredSemanticEvent(jobId, "hub_decision", {
          expected_revision: "hrev:0000000000000000",
          intents: [{
            from: rootNode ? [rootNode.id] : [],
            role: "audit",
            description: "Stale revision check intent",
            prompt: "Inspect the authentication handler and verify authorization boundaries across routes.",
          }],
        }),
        (error: unknown) => error instanceof ControlInputError
          && error.code === "hub_decision_revision_conflict"
          && error.retryable
          && error.details?.current_revision === liveHubRev,
      );
      // 携带刷新后的 liveHubRev 重提：版本门必须放行（不再抛出 hub_decision_revision_conflict）
      await preflightDeferredSemanticEvent(jobId, "hub_decision", {
        expected_revision: liveHubRev,
        complete: { from: rootNode ? [rootNode.id] : [], description: "Refreshed revision check passes optimistic lock validation." },
      }).catch((error: unknown) => {
        if (error instanceof ControlInputError) {
          assert.notEqual(error.code, "hub_decision_revision_conflict", "refreshed expected_revision must pass revision check");
        } else {
          throw error;
        }
      });

      const probeAttemptJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${probeAttemptJobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded',
          ${sql.json({ agent_cli: "claude-code", credential_id: null, model: null })}, ${sql.json({})})`;
      const [probeAttempt] = await sql<{ id: string }[]>`
        INSERT INTO job_attempts (job_id, attempt_no, status, phase)
        VALUES (${probeAttemptJobId}, 1, 'active', 'agent.ready')
        RETURNING id`;
      await sql`
        INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, status)
        VALUES (${probeAttempt.id}, ${probeAttemptJobId}, 'eff-unsettled-1543', 'external_write', 1, 'effect_pending')`;
      const gateWithLeakedAttempt = await evaluateAnalysisCompleteGate(sql as never, canvasId, { excludeJobId: jobId });
      assert.equal(gateWithLeakedAttempt.ok, false);
      assert.ok(gateWithLeakedAttempt.blockers.includes("active_attempt"), "active attempt on another job must block complete");
      assert.ok(gateWithLeakedAttempt.blockers.includes("unsettled_effect"), "effect_pending on another job must block complete");
      await sql`UPDATE job_attempt_effects SET status = 'settled', settled_at = now() WHERE attempt_id = ${probeAttempt.id}`;
      await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal', finished_at = now() WHERE id = ${probeAttempt.id}`;
      const gateAfterSettled = await evaluateAnalysisCompleteGate(sql as never, canvasId, { excludeJobId: jobId });
      assert.equal(gateAfterSettled.blockers.includes("active_attempt"), false);
      assert.equal(gateAfterSettled.blockers.includes("unsettled_effect"), false);

      // #1624：succeeded 兄弟 Job 遗留满足 gatewayUsageAwaitingVerification 的网关请求，不得锁死画布收口门，
      // 但原账本与 replay_policy 必须保持 unknown/never，并在只读分列投影持续可见；
      // 同一 succeeded 兄弟 Job 若遗留无匹配账本或非网关 unknown 效果，仍必须阻塞收口门。
      const { readCanvasEffectCloseSummary } = await import("../hub-orchestration/close-gate.js");
      const gatewayTokenId = randomUUID();
      await sql`
        INSERT INTO job_tokens (id, job_id, project_id, token_prefix, token_hash, max_requests, workload, status, expires_at)
        VALUES (${gatewayTokenId}, ${probeAttemptJobId}, ${projectId}, ${`tok1624_${gatewayTokenId.slice(0, 8)}`},
          'hash-1624', 100, 'main', 'revoked', now() + interval '1 hour')`;
      const awaitingEffectId = `gateway_model_request:${gatewayTokenId}:103`;
      const [awaitingEffect] = await sql<{ id: string }[]>`
        INSERT INTO job_attempt_effects (
          attempt_id, job_id, effect_id, effect_kind, step, replay_policy, status,
          resource_identity_json, intent_json, settlement_json, error
        )
        VALUES (
          ${probeAttempt.id}, ${probeAttemptJobId}, ${awaitingEffectId}, 'gateway_model_request', 2, 'never', 'unknown',
          ${sql.json({ job_token_id: gatewayTokenId, request_no: 103 })},
          ${sql.json({ workload: "main" })},
          ${sql.json({ result: "unknown_effect" })},
          '模型请求完整用量无法确认'
        )
        RETURNING id`;
      await sql`
        INSERT INTO job_usage_ledger (
          job_id, project_id, attempt_id, job_token_id, effect_id, request_no,
          provider, model, settlement_status, source, workload
        )
        VALUES (
          ${probeAttemptJobId}, ${projectId}, ${probeAttempt.id}, ${gatewayTokenId}, ${awaitingEffectId}, 103,
          'openai', 'gpt-test', 'unknown', 'gateway_stream', 'main'
        )`;

      const gateWithAwaitingUsage = await evaluateAnalysisCompleteGate(sql as never, canvasId, { excludeJobId: jobId });
      assert.equal(
        gateWithAwaitingUsage.blockers.includes("unsettled_effect"),
        false,
        "gatewayUsageAwaitingVerification on succeeded sibling job must not block canvas close gate",
      );
      const [unchangedEffect] = await sql<{ status: string; replay_policy: string }[]>`
        SELECT status, replay_policy FROM job_attempt_effects WHERE id = ${awaitingEffect.id}`;
      assert.equal(unchangedEffect?.status, "unknown");
      assert.equal(unchangedEffect?.replay_policy, "never");
      const [unchangedLedger] = await sql<{ settlement_status: string }[]>`
        SELECT settlement_status FROM job_usage_ledger WHERE attempt_id = ${probeAttempt.id} AND effect_id = ${awaitingEffectId}`;
      assert.equal(unchangedLedger?.settlement_status, "unknown");

      const summaryAwaitingOnly = await readCanvasEffectCloseSummary(sql as never, canvasId, { excludeJobId: jobId });
      assert.equal(summaryAwaitingOnly.blocking_effects.length, 0);
      assert.equal(summaryAwaitingOnly.blocking_effects_truncated, false);
      assert.equal(summaryAwaitingOnly.usage_awaiting_verification.length, 1);
      assert.equal(summaryAwaitingOnly.usage_awaiting_verification_truncated, false);
      assert.equal(summaryAwaitingOnly.usage_awaiting_verification[0]?.effect_row_id, awaitingEffect.id);
      assert.equal(summaryAwaitingOnly.usage_awaiting_verification[0]?.settlement_path, null);

      // 构造 24 条较旧的待核实用量在前（共 25 条超过单页上限 20）、1 条较新的真实阻塞在后，
      // 验证两组独立查询：真实阻塞项不会被较旧的待核实用量挤出展示窗口，且截断标志如实披露。
      const extraAwaitingEffectIds: string[] = [];
      for (let i = 0; i < 24; i += 1) {
        const reqNo = 200 + i;
        const effId = `gateway_model_request:${gatewayTokenId}:${reqNo}`;
        extraAwaitingEffectIds.push(effId);
        await sql`
          INSERT INTO job_attempt_effects (
            attempt_id, job_id, effect_id, effect_kind, step, replay_policy, status,
            resource_identity_json, intent_json, settlement_json, error, created_at
          )
          VALUES (
            ${probeAttempt.id}, ${probeAttemptJobId}, ${effId}, 'gateway_model_request', ${10 + i}, 'never', 'unknown',
            ${sql.json({ job_token_id: gatewayTokenId, request_no: reqNo })},
            ${sql.json({ workload: "main" })},
            ${sql.json({ result: "unknown_effect" })},
            '模型请求完整用量无法确认',
            now() - interval '10 minutes' + (${i} * interval '1 second')
          )`;
        await sql`
          INSERT INTO job_usage_ledger (
            job_id, project_id, attempt_id, job_token_id, effect_id, request_no,
            provider, model, settlement_status, source, workload
          )
          VALUES (
            ${probeAttemptJobId}, ${projectId}, ${probeAttempt.id}, ${gatewayTokenId}, ${effId}, ${reqNo},
            'openai', 'gpt-test', 'unknown', 'gateway_stream', 'main'
          )`;
      }

      const [unmatchedUnknown] = await sql<{ id: string }[]>`
        INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, replay_policy, status, created_at)
        VALUES (${probeAttempt.id}, ${probeAttemptJobId}, 'agent_run:unverified-1624', 'agent_run', 3, 'never', 'unknown', now() + interval '1 minute')
        RETURNING id`;
      const gateWithRealUnknown = await evaluateAnalysisCompleteGate(sql as never, canvasId, { excludeJobId: jobId });
      assert.equal(
        gateWithRealUnknown.blockers.includes("unsettled_effect"),
        true,
        "non-usage unknown effect on succeeded sibling job must keep blocking canvas close gate",
      );
      const summaryMixed = await readCanvasEffectCloseSummary(sql as never, canvasId, { excludeJobId: jobId, limit: 20 });
      assert.equal(summaryMixed.blocking_effects.length, 1);
      assert.equal(summaryMixed.blocking_effects_truncated, false);
      assert.equal(summaryMixed.blocking_effects[0]?.effect_row_id, unmatchedUnknown.id);
      assert.equal(summaryMixed.usage_awaiting_verification.length, 20);
      assert.equal(summaryMixed.usage_awaiting_verification_truncated, true);

      // #1624 深化闭环验证：
      // 1) readRecoveryDiagnostics / readCompletionExecutionState 严格分列待核实用量与真实阻塞，不推荐对等待核实用量执行人工结清；
      // 2) 对账保留缺少宿主回执的 provision 和 agent_run，人工逐条结清；
      // 3) 经真实 Fastify HTTP 路由验证 GET /jobs/:id、GET /canvases/:id/report（503/409 unavailable 分列与截断）与
      //    POST /jobs/:id/effects/:effectId/settlement 的服务端鉴权（401/403 拒绝、admin 200 结清）→ 收口门放行。
      const [provEffect] = await sql<{ id: string }[]>`
        INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, replay_policy, status, created_at)
        VALUES (${probeAttempt.id}, ${probeAttemptJobId}, 'provision:unverified-1624', 'provision', 4, 'never', 'unknown', now() + interval '2 minutes')
        RETURNING id`;
      const { reconcileCanvasEffects } = await import("../job-attempt/reconcile-effects-runner.js");
      const autoRec = await reconcileCanvasEffects(sql as never, canvasId, jobId, `test-1624-${randomUUID().slice(0, 8)}`);
      assert.equal(autoRec.applied, 0);
      assert.equal(autoRec.remaining, 2);
      assert.deepEqual(autoRec.remainingKinds, ["agent_run", "provision"]);

      const { readRecoveryDiagnostics } = await import("../job-control/recovery-diagnostics.js");
      const diagBefore = await readRecoveryDiagnostics(sql as never, probeAttemptJobId);
      assert.ok(diagBefore);
      assert.equal(diagBefore.unresolved_effects.some((item) => item.effect_id === unmatchedUnknown.id), true);
      assert.equal(diagBefore.unresolved_effects.some((item) => item.effect_id === awaitingEffect.id), false);
      assert.equal(diagBefore.usage_awaiting_verification.some((item) => item.effect_id === awaitingEffect.id), true);
      assert.equal(
        diagBefore.next_actions.some((a) => a.action === "settle_effect" && a.path.includes(awaitingEffect.id)),
        false,
        "recovery-diagnostics must not recommend settle_effect for usage_awaiting_verification",
      );
      assert.equal(
        diagBefore.next_actions.some((a) => a.action === "settle_effect" && a.path.includes(unmatchedUnknown.id)),
        true,
      );

      // 真实 HTTP 鉴权与收口门联动
      const [{ default: Fastify }, { registerJobControlRoutes }, { authHook, generateToken }, { config }, { getTaskReportAvailability }] = await Promise.all([
        import("fastify"),
        import("../job-control/routes.js"),
        import("../../auth.js"),
        import("../../config.js"),
        import("../../report.js"),
      ]);
      const prevConfigAuth = config.auth.required;
      (config.auth as { required: boolean }).required = true;
      const httpApp = Fastify({ logger: false });
      httpApp.addHook("onRequest", authHook);
      registerJobControlRoutes(httpApp);
      await httpApp.ready();
      const adminTok = generateToken();
      const opTok = generateToken();
      const otherAdminTok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES
          ('t1624-admin', ${projectId}, ${adminTok.prefix}, ${adminTok.hash}, ${["admin", "tasks:read", "jobs:control"]}),
          ('t1624-op', ${projectId}, ${opTok.prefix}, ${opTok.hash}, ${["tasks:read", "jobs:control"]}),
          ('t1624-other-admin', ${foreignProjectId}, ${otherAdminTok.prefix}, ${otherAdminTok.hash}, ${["admin", "tasks:read"]})`;
      try {
        const jobRes = await httpApp.inject({
          method: "GET",
          url: `/jobs/${probeAttemptJobId}`,
          headers: { authorization: `Bearer ${adminTok.plaintext}` },
        });
        assert.equal(jobRes.statusCode, 200, jobRes.body);
        const jobJson = jobRes.json();
        assert.equal(jobJson.effect_reconciliation.blocking_effects.length, 2);
        assert.equal(jobJson.effect_reconciliation.blocking_effects[0].effect_row_id, unmatchedUnknown.id);
        assert.equal(jobJson.effect_reconciliation.blocking_effects[1].effect_row_id, provEffect.id);
        assert.equal(jobJson.effect_reconciliation.blocking_effects[1].missing_evidence, "host_provision_terminal_receipt");
        assert.equal(jobJson.effect_reconciliation.usage_awaiting_verification.length, 25);

        const availBefore = await getTaskReportAvailability(canvasId);
        assert.equal(availBefore.blockers.includes("unsettled_effect"), true);
        assert.equal(availBefore.blocking_effects?.length, 2);
        assert.equal(availBefore.blocking_effects?.[0]?.effect_row_id, unmatchedUnknown.id);
        assert.equal(availBefore.blocking_effects?.[1]?.effect_row_id, provEffect.id);
        assert.equal(availBefore.blocking_effects?.[1]?.missing_evidence, "host_provision_terminal_receipt");
        assert.equal(availBefore.usage_awaiting_verification?.length, 20);
        assert.equal(availBefore.usage_awaiting_verification_truncated, true);

        // 本次尝试记录了编号时，任务与两条画布查询都提示核对销毁回执，不向报告暴露编号。
        await sql`UPDATE job_attempts SET sandbox_id='sb-2050' WHERE id=${probeAttempt.id}`;
        const boundJob = await httpApp.inject({
          method: "GET", url: `/jobs/${probeAttemptJobId}`, headers: { authorization: `Bearer ${adminTok.plaintext}` },
        });
        assert.equal(boundJob.statusCode, 200);
        assert.equal(boundJob.json().effect_reconciliation.blocking_effects[1].missing_evidence, "exact_host_destroy_receipt");
        for (const excludeJobId of [null, jobId]) {
          const summary = await readCanvasEffectCloseSummary(sql as never, canvasId, { excludeJobId });
          const provision = summary.blocking_effects.find(item => item.effect_row_id === provEffect.id);
          assert.equal(provision?.missing_evidence, "exact_host_destroy_receipt");
          assert.doesNotMatch(JSON.stringify(provision), /sb-2050/);
        }
        await sql`UPDATE job_attempts SET sandbox_id=NULL WHERE id=${probeAttempt.id}`;

        const settlePayload = {
          outcome: "applied_run_terminated",
          evidence: "verified container termination receipt on host",
          operation_id: `op-1624-${randomUUID().slice(0, 8)}`,
        };
        assert.equal(
          (await httpApp.inject({ method: "POST", url: `/jobs/${probeAttemptJobId}/effects/${unmatchedUnknown.id}/settlement`, payload: settlePayload })).statusCode,
          401,
        );
        assert.equal(
          (await httpApp.inject({ method: "POST", url: `/jobs/${probeAttemptJobId}/effects/${unmatchedUnknown.id}/settlement`, payload: settlePayload, headers: { authorization: `Bearer ${opTok.plaintext}` } })).statusCode,
          403,
        );
        assert.equal(
          (await httpApp.inject({ method: "POST", url: `/jobs/${probeAttemptJobId}/effects/${unmatchedUnknown.id}/settlement`, payload: settlePayload, headers: { authorization: `Bearer ${otherAdminTok.plaintext}` } })).statusCode,
          403,
        );
        const settledRes = await httpApp.inject({
          method: "POST",
          url: `/jobs/${probeAttemptJobId}/effects/${unmatchedUnknown.id}/settlement`,
          payload: settlePayload,
          headers: { authorization: `Bearer ${adminTok.plaintext}` },
        });
        assert.equal(settledRes.statusCode, 200, settledRes.body);

        const stillBlocked = await evaluateAnalysisCompleteGate(sql as never, canvasId, { excludeJobId: jobId });
        assert.ok(stillBlocked.blockers.includes("unsettled_effect"));
        const provisionRes = await httpApp.inject({
          method: "POST",
          url: `/jobs/${probeAttemptJobId}/effects/${provEffect.id}/settlement`,
          payload: { outcome: "not_applied", evidence: "宿主确认本次创建没有发生且不存在迟到请求", operation_id: "operator-2050" },
          headers: { authorization: `Bearer ${adminTok.plaintext}` },
        });
        assert.equal(provisionRes.statusCode, 200, provisionRes.body);

        // 结清两条阻塞外部效果后，尽管仍有 25 条待核实用量，收口门与 execution_state 与 recovery-diagnostics 全部不再判阻塞
        const gateAfterAdminSettle = await evaluateAnalysisCompleteGate(sql as never, canvasId, { excludeJobId: jobId });
        assert.equal(gateAfterAdminSettle.blockers.includes("unsettled_effect"), false);
        const { readCompletionExecutionState } = await import("../platform-api/completion-state.js");
        const execStateAfter = await readCompletionExecutionState(sql as never, probeAttemptJobId);
        assert.notEqual(execStateAfter?.blocker, "effects_require_reconciliation");
        const { readCompletionRecoveryEvidence, recordCompletionRecovery } = await import("../job-attempt/recovery.js");
        const [probeJobRow] = await sql`SELECT * FROM jobs WHERE id = ${probeAttemptJobId}`;
        await sql`UPDATE jobs SET started_at = COALESCE(started_at, now()), timeout_sec = 3600 WHERE id = ${probeAttemptJobId}`;
        const [probeJobTimed] = await sql`SELECT * FROM jobs WHERE id = ${probeAttemptJobId}`;
        const recEvidence = await readCompletionRecoveryEvidence(sql as never, probeJobTimed as never, probeAttempt.id);
        assert.equal(recEvidence.completionBlockingUnknown, 0);
        const recState = await recordCompletionRecovery(sql as never, probeJobTimed as never, probeAttempt.id, randomUUID(), "TEST_1624", recEvidence);
        assert.equal(recState.status, "awaiting_completion", "only awaiting-usage remaining must not force completion_recovery needed loop");
        assert.ok(probeJobRow);
      } finally {
        await httpApp.close();
        await sql`DELETE FROM events WHERE job_id = ${probeAttemptJobId}`;
        await sql`DELETE FROM event_dedup WHERE job_id = ${probeAttemptJobId}`;
        await sql`DELETE FROM api_tokens WHERE token_prefix = ANY(${[adminTok.prefix, opTok.prefix, otherAdminTok.prefix]})`;
        (config.auth as { required: boolean }).required = prevConfigAuth;
      }

      await sql`DELETE FROM job_attempt_effects WHERE id = ANY(${[unmatchedUnknown.id, provEffect.id]})`;
      await sql`DELETE FROM job_usage_ledger WHERE attempt_id = ${probeAttempt.id} AND effect_id = ANY(${[awaitingEffectId, ...extraAwaitingEffectIds]})`;
      await sql`DELETE FROM job_attempt_effects WHERE attempt_id = ${probeAttempt.id} AND effect_id = ANY(${[awaitingEffectId, ...extraAwaitingEffectIds]})`;
      await sql`DELETE FROM job_tokens WHERE id = ${gatewayTokenId}`;

      // #1996：画布未开启 allow_egress=true 时，submit_hub_decision 与 submit_plan 选择 Chrome 镜像必须返回
      // 422 / invalid_runtime_image / RepairFeedback（path 精确定位到具体 intent/task，allowed 排除 Chrome 镜像），
      // 并在同会话改选非 Chrome 镜像后成功接受并创建 Worker Job。
      const { controlInputRejectionFields } = await import("../../control-input.js");
      const { CHROME_RUNTIME_IMAGE_KEYS } = await import("../role-runtime-snapshot/index.js");
      const { applyPlanObjectivePatch } = await import("../plan-protocol/objective.js");
      const chromeProjectId = randomUUID();
      // submit_hub_decision 使用无 plan_objective 的独立画布，避免被 validatePlanDecision 提前要求 plan_basis；
      // submit_plan 使用启用了 plan_objective 的独立画布，覆盖 Plan v2 路径。
      const hubDecisionCanvasId = `chrome-egress-1996-hub-${randomUUID()}`;
      const hubDecisionRootId = randomUUID();
      const planCanvasId = `chrome-egress-1996-plan-${randomUUID()}`;
      const planRootId = randomUUID();
      let kaliVersionId1996: string | null = null;
      let chromeVersionId1996: string | null = null;
      try {
        await sql`
          INSERT INTO projects (id, name, config_json)
          VALUES (${chromeProjectId}, 'chrome-egress-1996', ${sql.json({ rules: { hubEnabled: false, maxIntentsPerDecision: 6 } })})`;
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${hubDecisionCanvasId}, ${chromeProjectId}, 'chrome-egress-1996-hub', ${sql.json({ network_policy: { allow_egress: false } })})`;
        await sql`
          INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
          VALUES (${hubDecisionRootId}, ${hubDecisionCanvasId}, 'root', 'root', 'active', ${sql.json({})})`;

        const patchedTarget = applyPlanObjectivePatch({
          title: "chrome-egress-1996-plan",
          target: { network_policy: { allow_egress: false } },
          patch: {
            expected_revision: null,
            goal: "Verify Chrome egress rejection returns 422 RepairFeedback without recommending Chrome",
            completion: { mode: "all_tasks", description: "All tasks finish", required_outputs: [] },
            budget: { max_tasks: 6, max_rounds: 3, max_no_progress_rounds: 2, max_parallel_tasks: 2 },
          },
        });
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${planCanvasId}, ${chromeProjectId}, 'chrome-egress-1996-plan', ${sql.json(patchedTarget.target as never)})`;
        await sql`
          INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
          VALUES (${planRootId}, ${planCanvasId}, 'root', 'root', 'active', ${sql.json({})})`;

        const kaliDigest1996 = `sha256:${createHash("sha256").update(`1996:${chromeProjectId}:kali`).digest("hex")}`;
        const kaliRef1996 = `cr.example.invalid/deepsonar-kali-minimal@${kaliDigest1996}`;
        const [kaliVer] = await sql<{ id: string }[]>`
          INSERT INTO runtime_image_versions (runtime_image_id, version, image_ref, resolved_ref, digest, platforms_json, trust_status, promoted_at)
          SELECT id, ${`0.1.0-${randomUUID().slice(0, 8)}`}, ${kaliRef1996}, ${kaliRef1996}, ${kaliDigest1996},
                 ${sql.json(["linux/amd64", "linux/arm64"] as never)}, 'trusted', now()
          FROM runtime_images WHERE image_key = 'deepsonar-kali-minimal'
          RETURNING id`;
        assert.ok(kaliVer, "baseline deepsonar-kali-minimal must exist");
        kaliVersionId1996 = kaliVer.id;
        await sql`
          INSERT INTO runtime_image_version_refs (version_id, channel, image_ref, resolved_ref, digest)
          VALUES (${kaliVer.id}, 'aliyun-acr', ${kaliRef1996}, ${kaliRef1996}, ${kaliDigest1996})`;

        const chromeDigest1996 = `sha256:${createHash("sha256").update(`1996:${chromeProjectId}:chrome`).digest("hex")}`;
        const chromeRef1996 = `cr.example.invalid/deepsonar-chrome-fuzz@${chromeDigest1996}`;
        const [chromeVer] = await sql<{ id: string }[]>`
          INSERT INTO runtime_image_versions (runtime_image_id, version, image_ref, resolved_ref, digest, platforms_json, trust_status, promoted_at)
          SELECT id, ${`0.1.0-${randomUUID().slice(0, 8)}`}, ${chromeRef1996}, ${chromeRef1996}, ${chromeDigest1996},
                 ${sql.json(["linux/amd64", "linux/arm64"] as never)}, 'trusted', now()
          FROM runtime_images WHERE image_key = 'deepsonar-chrome-fuzz'
          RETURNING id`;
        assert.ok(chromeVer, "baseline deepsonar-chrome-fuzz must exist");
        chromeVersionId1996 = chromeVer.id;
        await sql`
          INSERT INTO runtime_image_version_refs (version_id, channel, image_ref, resolved_ref, digest)
          VALUES (${chromeVer.id}, 'aliyun-acr', ${chromeRef1996}, ${chromeRef1996}, ${chromeDigest1996})`;

        const hubSnapshot1996 = {
          name: "hub_reason",
          role_kind: "hub",
          platform_tools: ["list_available_roles", "list_available_runtime_images", "emit_progress", "submit_hub_decision", "submit_plan", "mark_job_done"],
        };
        const makeHub1996 = async (targetCanvasId: string, targetRootId: string) => {
          const id = randomUUID();
          await sql`
            INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
            VALUES (${id}, ${chromeProjectId}, ${targetCanvasId}, 'hub_reason', 'running',
              ${sql.json(hubSnapshot1996)}, ${sql.json({ graph_query: { projected_node_ids: [targetRootId] } })})`;
          return id;
        };
        const assertChromeEgress422 = (error: unknown, expectedPath: string) => {
          assert.ok(error instanceof ControlInputError, `expected ControlInputError, got ${String(error)}`);
          const fields = controlInputRejectionFields(error);
          assert.equal(fields.statusCode, 422);
          assert.equal(fields.errorCode, "invalid_runtime_image");
          assert.equal(fields.category, "model_correctable");
          assert.equal(fields.retryable, true);
          assert.equal(fields.path, expectedPath);
          const expected = error.details?.expected as {
            kind?: string;
            cause_code?: string;
            required_canvas_policy?: string;
            allowed?: string[];
          };
          assert.equal(expected?.kind, "runtime_image_network_policy");
          assert.equal(expected?.cause_code, "chrome_runtime_egress_required");
          assert.equal(expected?.required_canvas_policy, "network_policy.allow_egress=true");
          assert.ok(Array.isArray(expected?.allowed), "mixed catalog must return non-empty allowed list");
          assert.ok(expected.allowed.includes("deepsonar-kali-minimal"), "eligible non-Chrome image must stay in allowed");
          assert.equal(expected.allowed.some((k) => CHROME_RUNTIME_IMAGE_KEYS.has(k)), false, "allowed must exclude Chrome images");
          return true;
        };

        // 1) submit_hub_decision：拒绝 -> RepairFeedback（定位 intents.1）-> 改用非 Chrome -> 接受
        const hubDecisionJob = await makeHub1996(hubDecisionCanvasId, hubDecisionRootId);
        const mkIntent = (desc: string, runtimeImageKey: string) => ({
          from: [hubDecisionRootId],
          role: "review",
          description: desc,
          prompt: "Review the scoped root target and report concrete durable evidence.",
          runtime_image_key: runtimeImageKey,
        });
        await assert.rejects(
          preflightDeferredSemanticEvent(hubDecisionJob, "hub_decision", {
            intents: [
              mkIntent("valid kali review intent", "deepsonar-kali-minimal"),
              mkIntent("rejected chrome review intent", "deepsonar-chrome-fuzz"),
            ],
          }),
          (error: unknown) => assertChromeEgress422(error, "intents.1.runtime_image_key"),
        );
        await assert.rejects(
          ingestEvent(hubDecisionJob, {
            v: 1,
            event_id: randomUUID(),
            type: "hub_decision",
            payload: {
              intents: [
                mkIntent("valid kali review intent apply", "deepsonar-kali-minimal"),
                mkIntent("rejected chrome review intent apply", "deepsonar-chrome-fuzz"),
              ],
            },
          }),
          (error: unknown) => assertChromeEgress422(error, "intents.1.runtime_image_key"),
        );
        const [hubDecisionRejectedCount] = await sql<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM jobs WHERE parent_job_id = ${hubDecisionJob}`;
        assert.equal(hubDecisionRejectedCount?.count, 0, "422 rejection must not create partial Worker Jobs");

        const intents = [
          mkIntent("核对样本\u0000导出的字段", "deepsonar-kali-minimal"),
          mkIntent("valid kali review intent fixed 1", "deepsonar-kali-minimal"),
        ];
        await t.test("#2054 Hub 预检使用存储标题查询 Intent，并拒绝含空字符的对象键", async () => {
          await preflightDeferredSemanticEvent(hubDecisionJob, "hub_decision", { intents });
          assert.equal(intents[0].description, "核对样本\u0000导出的字段");
          await assert.rejects(preflightDeferredSemanticEvent(hubDecisionJob, "hub_decision", { intents, "坏\u0000键": 1 }),
            (error: unknown) => error instanceof ControlInputError && error.code === "invalid_payload" && error.path === "payload.<nul-key>");
        });
        const hubDecisionAccepted = await ingestEvent(hubDecisionJob, {
          v: 1,
          event_id: randomUUID(),
          type: "hub_decision",
          payload: { intents },
        });
        const [storedIntent] = await sql`SELECT title FROM canvas_nodes
          WHERE canvas_id = ${hubDecisionCanvasId} AND node_type = 'intent' AND title = ${"核对样本\\0导出的字段"}`;
        assert.ok(storedIntent);
        assert.equal(hubDecisionAccepted.deduped, false);
        const hubDecisionWorkers = await sql<{ snapshot: { runtime_image?: { image_key?: string } } }[]>`
          SELECT agent_snapshot_json AS snapshot FROM jobs WHERE parent_job_id = ${hubDecisionJob}`;
        assert.equal(hubDecisionWorkers.length, 2);
        assert.ok(hubDecisionWorkers.every((w) => w.snapshot.runtime_image?.image_key === "deepsonar-kali-minimal"));

        // 2) submit_plan：拒绝 -> RepairFeedback（定位 plan.tasks.1）-> 改用非 Chrome -> 接受
        const planHubJob = await makeHub1996(planCanvasId, planRootId);
        const mkPlanPayload = (secondImage: string) => ({
          plan: {
            v: 2,
            objective_id: patchedTarget.objective.objective_id,
            objective_revision: patchedTarget.objective.revision,
            route_revision: "1",
            goal: patchedTarget.objective.goal,
            assumptions: [],
            tasks: [
              {
                id: "collect",
                title: "Collect with kali runtime",
                role: "explore",
                description: "Execute bounded collection using kali runtime",
                prompt: "Read only the authorized Canvas scope and retain a concrete output for the next task.",
                from: [planRootId],
                depends_on: [],
                inputs: [],
                expected_outputs: ["collect output"],
                runtime_image_key: "deepsonar-kali-minimal",
              },
              {
                id: "followup",
                title: "Followup task image check",
                role: "explore",
                description: "Execute bounded followup using requested runtime",
                prompt: "Read only the authorized Canvas scope and retain a concrete output for the next task.",
                from: [planRootId],
                depends_on: ["collect"],
                inputs: [],
                expected_outputs: ["followup output"],
                runtime_image_key: secondImage,
              },
            ],
            completion: patchedTarget.objective.completion,
            budget: patchedTarget.objective.budget,
            open_questions: [],
          },
          revision: {
            v: 2,
            kind: "execution_route",
            plan_job_id: planHubJob,
            objective_id: patchedTarget.objective.objective_id,
            expected_objective_revision: patchedTarget.objective.revision,
            expected_route_revision: "0",
            expected_plan_sha256: null,
            rationale: "Verify Chrome egress 422 repair loop on submit_plan",
          },
        });
        await assert.rejects(
          ingestEvent(planHubJob, {
            v: 1,
            event_id: randomUUID(),
            type: "plan",
            payload: mkPlanPayload("deepsonar-chrome-fuzz"),
          }),
          (error: unknown) => assertChromeEgress422(error, "plan.tasks.1.runtime_image_key"),
        );
        const [planRejectedCount] = await sql<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM jobs WHERE parent_job_id = ${planHubJob}`;
        assert.equal(planRejectedCount?.count, 0, "422 submit_plan rejection must not create partial Worker Jobs");

        const planEventId = randomUUID();
        const nulPlan = mkPlanPayload("deepsonar-kali-minimal");
        nulPlan.revision.rationale += "\u0000";
        const nulEvent = { v: 1, event_id: planEventId, type: "plan", payload: nulPlan } as const;
        let preflightCount = 0;
        const probe = createEventIngestionApplication(sql, async () => assert.fail("拒收前不得执行副作用"), {
          preflightPlan: async (db) => {
            preflightCount++;
            await db`SELECT ${"预检\u0000拒绝"}::text`;
            return null;
          },
        });
        await assert.rejects(probe.ingestEvent(planHubJob, nulEvent),
          (error: unknown) => error instanceof ControlInputError && error.path === "payload.revision.rationale");
        assert.equal(preflightCount, 0, "含 NUL 的计划必须在任何数据库预检前拒收");
        await assert.rejects(ingestEvent(planHubJob, nulEvent),
          (error: unknown) => error instanceof ControlInputError && error.code === "invalid_payload"
            && error.retryable && error.path === "payload.revision.rationale");
        const validPlan = mkPlanPayload("deepsonar-kali-minimal");
        const isPgRejection = (error: unknown) => error instanceof ControlInputError && error.code === "invalid_payload"
          && error.retryable && error.path === "payload" && /U\+0000/.test(error.message) && !/invalid byte sequence/.test(error.message);
        await assert.rejects(probe.ingestEvent(planHubJob, { ...nulEvent, payload: validPlan }), isPgRejection);
        assert.equal(preflightCount, 1);
        // 让第一次查询绑定非法 TEXT 参数，核实画布定位和延迟预检也在错误边界内。
        const badJobId = `${planHubJob}\u0000`;
        await assert.rejects(ingestEvent(badJobId, { v: 1, event_id: randomUUID(), type: "progress", payload: { message: "定位画布" } }), isPgRejection);
        await assert.rejects(preflightDeferredSemanticEvent(badJobId, "hub_decision", { intents }), isPgRejection);
        const planAccepted = await ingestEvent(planHubJob, {
          v: 1,
          event_id: planEventId,
          type: "plan",
          payload: validPlan,
        });
        assert.equal(planAccepted.deduped, false);
        const planWorkers = await sql<{ snapshot: { runtime_image?: { image_key?: string } } }[]>`
          SELECT agent_snapshot_json AS snapshot FROM jobs WHERE parent_job_id = ${planHubJob}`;
        assert.equal(planWorkers.length, 1);
        assert.equal(planWorkers[0]?.snapshot.runtime_image?.image_key, "deepsonar-kali-minimal");
      } finally {
        const chromeCanvasIds = [hubDecisionCanvasId, planCanvasId];
        if (kaliVersionId1996) {
          await sql`DELETE FROM runtime_image_version_refs WHERE version_id = ${kaliVersionId1996}`;
          await sql`DELETE FROM runtime_image_versions WHERE id = ${kaliVersionId1996}`;
        }
        if (chromeVersionId1996) {
          await sql`DELETE FROM runtime_image_version_refs WHERE version_id = ${chromeVersionId1996}`;
          await sql`DELETE FROM runtime_image_versions WHERE id = ${chromeVersionId1996}`;
        }
        await sql`DELETE FROM event_dedup WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ANY(${chromeCanvasIds}))`;
        await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ANY(${chromeCanvasIds}))`;
        await sql`DELETE FROM canvas_edges WHERE canvas_id = ANY(${chromeCanvasIds})`;
        await sql`DELETE FROM canvas_nodes WHERE canvas_id = ANY(${chromeCanvasIds})`;
        await sql`UPDATE jobs SET parent_job_id = NULL WHERE canvas_id = ANY(${chromeCanvasIds})`;
        await sql`DELETE FROM jobs WHERE canvas_id = ANY(${chromeCanvasIds})`;
        await sql`DELETE FROM canvases WHERE id = ANY(${chromeCanvasIds})`;
        await deleteProjectsLeavingAuditShells(sql, [chromeProjectId]);
      }
    } finally {
      await sql`DELETE FROM event_dedup WHERE job_id IN (SELECT id FROM jobs WHERE project_id IN (${projectId}, ${foreignProjectId}))`;
      await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE project_id IN (${projectId}, ${foreignProjectId}))`;
      await sql`DELETE FROM canvas_edges WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${projectId})`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${projectId})`;
      await sql`DELETE FROM task_reports WHERE project_id = ${projectId}`;
      await sql`DELETE FROM finding_verification_rounds WHERE finding_id IN (SELECT id FROM findings WHERE project_id = ${projectId})`;
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM artifacts WHERE project_id = ${projectId}`;
      await sql`UPDATE jobs SET parent_job_id = NULL WHERE project_id = ${projectId}`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql`DELETE FROM canvas_edges WHERE canvas_id = ${foreignCanvasId}`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id = ${foreignCanvasId}`;
      await sql`DELETE FROM task_reports WHERE project_id = ${foreignProjectId}`;
      await sql`DELETE FROM finding_verification_rounds WHERE finding_id IN (SELECT id FROM findings WHERE project_id = ${foreignProjectId})`;
      await sql`DELETE FROM findings WHERE project_id = ${foreignProjectId}`;
      await sql`DELETE FROM artifacts WHERE project_id = ${foreignProjectId}`;
      await sql`UPDATE jobs SET parent_job_id = NULL WHERE project_id = ${foreignProjectId}`;
      await sql`DELETE FROM jobs WHERE project_id = ${foreignProjectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${foreignProjectId}`;
      await deleteProjectsLeavingAuditShells(sql, [foreignProjectId]);
      await sql.end();
    }
  });
}
