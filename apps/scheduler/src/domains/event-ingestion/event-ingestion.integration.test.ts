import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("event-ingestion integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("event append, duplicate replay, concurrent sequencing, rollback, and finalize lock order", async () => {
    // Install the explicit URL before importing db/core so a developer .env
    // cannot redirect this integration run to an existing database.
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const { createEventIngestionApplication } = await import("./application.js");
    const { createAttempt } = await import("../job-attempt/application.js");
    const { finalizeJob, ingestEvent, lockCanvasForConvergence, preflightDeferredSemanticEvent } = await import("../../core.js");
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
    const fixture = {
      jobId,
      projectId,
      canvasId,
      eventIds: [] as string[],
    };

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
      fixture.eventIds.push(duplicateId);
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

      // Verification binding failures must reject the whole fact event.  The
      // fact node, event row and dedup marker are all inside one transaction;
      // no ordinary fact may survive a failed evidence attachment.
      const invalidVerificationEventId = randomUUID();
      fixture.eventIds.push(invalidVerificationEventId);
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
      const [rolledBackFactEvent] = await sql`SELECT 1 FROM events WHERE event_id = ${invalidVerificationEventId}`;
      const [rolledBackFactDedup] = await sql`SELECT 1 FROM event_dedup WHERE event_id = ${invalidVerificationEventId}`;
      assert.equal(rolledBackFact, undefined);
      assert.equal(rolledBackFactEvent, undefined);
      assert.equal(rolledBackFactDedup, undefined);

      // The current Job, its scheduler-owned follow-up target, and the
      // Finding's project/origin Job must agree.  A foreign-project Finding is
      // rejected before its evidence node can commit.
      const foreignProjectEventId = randomUUID();
      fixture.eventIds.push(foreignProjectEventId);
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
      fixture.eventIds.push(wrongKindEventId);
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
      fixture.eventIds.push(validVerificationEventId);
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
      fixture.eventIds.push(verifyMissingVerdictId);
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
      fixture.eventIds.push(verifyWhitespaceEvidenceId);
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
      fixture.eventIds.push(nonVerifyVerdictId);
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
      fixture.eventIds.push(oversizedDoneId);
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
      const [oversizedDoneEvent] = await sql`SELECT 1 FROM events WHERE event_id = ${oversizedDoneId}`;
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
      fixture.eventIds.push(repointEventId);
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
      fixture.eventIds.push(factRepointEventId);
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
      fixture.eventIds.push(legacyEventId);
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
      fixture.eventIds.push(...concurrentIds);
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
      fixture.eventIds.push(retryId);
      await assert.rejects(
        failingApp.ingestEvent(jobId, {
          v: 1,
          event_id: retryId,
          type: "progress",
          payload: { message: "rollback" },
        }),
        /simulated semantic crash/,
      );
      const [rolledBackEvent] = await sql`SELECT 1 FROM events WHERE event_id = ${retryId}`;
      const [rolledBackDedup] = await sql`SELECT 1 FROM event_dedup WHERE event_id = ${retryId}`;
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
      fixture.eventIds.push(terminalEventId);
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
      const [terminalEvent] = await sql`SELECT 1 FROM events WHERE event_id = ${terminalEventId}`;
      const [terminalDedup] = await sql`SELECT 1 FROM event_dedup WHERE event_id = ${terminalEventId}`;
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
      fixture.eventIds.push(...progressIds);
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
      fixture.eventIds.push(nulEventId);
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
      // 2) reconcileCanvasEffects 自动结算可证明的 provision，同时保持 undecided agent_run 与 replay_policy='never' 不变；
      // 3) 经真实 Fastify HTTP 路由验证 GET /jobs/:id、GET /canvases/:id/report（503/409 unavailable 分列与截断）与
      //    POST /jobs/:id/effects/:effectId/settlement 的服务端鉴权（401/403 拒绝、admin 200 结清）→ 收口门放行。
      const [provEffect] = await sql<{ id: string }[]>`
        INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, step, replay_policy, status, created_at)
        VALUES (${probeAttempt.id}, ${probeAttemptJobId}, 'provision:auto-reconcile-1624', 'provision', 4, 'never', 'unknown', now() + interval '2 minutes')
        RETURNING id`;
      const { reconcileCanvasEffects } = await import("../job-attempt/reconcile-effects-runner.js");
      const autoRec = await reconcileCanvasEffects(sql as never, canvasId, jobId, `test-1624-${randomUUID().slice(0, 8)}`);
      assert.equal(autoRec.applied, 1, "provable provision effect must be settled by reconcileCanvasEffects");
      assert.equal(autoRec.remaining, 1, "only non-usage undecided effect must count as remaining");
      assert.deepEqual(autoRec.remainingKinds, ["agent_run"], "undecided agent_run must remain unsettled without counting awaiting-usage rows");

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
        assert.equal(jobJson.effect_reconciliation.blocking_effects.length, 1);
        assert.equal(jobJson.effect_reconciliation.blocking_effects[0].effect_row_id, unmatchedUnknown.id);
        assert.equal(jobJson.effect_reconciliation.usage_awaiting_verification.length, 25);

        const availBefore = await getTaskReportAvailability(canvasId);
        assert.equal(availBefore.blockers.includes("unsettled_effect"), true);
        assert.equal(availBefore.blocking_effects?.length, 1);
        assert.equal(availBefore.blocking_effects?.[0]?.effect_row_id, unmatchedUnknown.id);
        assert.equal(availBefore.usage_awaiting_verification?.length, 20);
        assert.equal(availBefore.usage_awaiting_verification_truncated, true);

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

        // 结清唯一阻塞外部效果后，尽管仍有 25 条待核实用量，收口门与 execution_state 与 recovery-diagnostics 全部不再判阻塞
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
    } finally {
      for (const eventId of fixture.eventIds) {
        await sql`DELETE FROM event_dedup WHERE event_id = ${eventId}`;
        await sql`DELETE FROM events WHERE event_id = ${eventId}`;
      }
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

  test("#1997 submit_plan preflight reuses fresh snapshots with 0 tx-local prepares, rejects tail index, and falls back on drift", async () => {
    const { createPlanExecutionFixture } = await import("../../plan-execution-test-fixture.js");
    const { createEventIngestionApplication } = await import("./application.js");
    const { createEventIngestionSideEffectApplication } = await import("./side-effects.js");
    const { ControlInputError } = await import("../../control-input.js");
    const core = await import("../../core.js");
    const { sql } = await import("../../db.js");
    const findingVerification = await import("../../verify.js");
    const { recordJobSharedAssets } = await import("../shared-assets/index.js");

    const h = await createPlanExecutionFixture();
    try {
      const f = await h.fixture();
      const base = h.proposal(f);
      const tasks = Array.from({ length: 6 }, (_, i) => ({
        ...base.plan.tasks[0]!,
        id: `t${i + 1}`,
        description: `Preflight reuse task ${i + 1}`,
        depends_on: i === 0 ? [] : [`t${i}`],
      }));
      const multiProposal = {
        ...base,
        plan: { ...base.plan, tasks, budget: { ...base.plan.budget, max_tasks: 8, max_parallel_tasks: 1 } },
      };

      const outsideCalls: string[] = [];
      const insideTxCalls: string[] = [];
      let inTx = false;
      const sideEffects: ReturnType<typeof createEventIngestionSideEffectApplication> = createEventIngestionSideEffectApplication({
        findingVerification,
        rulesForProject: (tx, pid) => core.rulesForProject(tx as never, pid),
        rolesForProject: (tx, pid) => core.rolesForProject(tx as never, pid),
        resolveAgentSnapshotForJob: async (tx, pid, type, findingIds, opts) => {
          (inTx ? insideTxCalls : outsideCalls).push(type);
          return core.resolveAgentSnapshotForJob(tx as never, pid, type, findingIds, opts);
        },
        recordJobSharedAssets: (tx, jid, assets, opts) => recordJobSharedAssets(tx as never, jid, assets, opts),
        fixedPriorityForJob: core.fixedPriorityForJob,
        insertEdgeIfAbsent: async () => undefined,
        insertEdgesIfAbsentBatch: (tx, edges) => core.insertEdgesIfAbsentBatch(tx as never, edges),
        findingProtocolForJob: async () => { throw new Error("unexpected findingProtocolForJob in plan test"); },
        finalizeJob: (tx, jid, status, result) => core.finalizeJob(tx as never, jid, status, result),
        planExecution: { materializePlanTask: (tx, input) => sideEffects.materializePlanTask(tx, input) },
      });

      const app = createEventIngestionApplication(
        sql,
        async (tx, jid, envelope, ingest) => {
          inTx = true;
          try {
            await sideEffects.applySideEffects(tx, jid, envelope.type, envelope.payload, {
              jobStatusAtLock: ingest?.jobStatusAtLock,
              attemptId: ingest?.attemptId,
              eventId: envelope.event_id,
              ...(ingest?.preflightedPlan ? { preflightedPlan: ingest.preflightedPlan } : {}),
            });
          } finally { inTx = false; }
        },
        {
          preflightPlan: async (db, jid, envelope) =>
            sideEffects.preflightPlanSideEffects(db, jid, envelope.payload, { eventId: envelope.event_id }),
        },
      );

      // 1. Tail task forbidden role: rejected before write tx (and direct apply rolls back) with plan.tasks.5.role.
      const badTail = {
        ...multiProposal,
        plan: { ...multiProposal.plan, tasks: tasks.map((t, i) => (i === 5 ? { ...t, role: "hub_reason" } : t)) },
      };
      await assert.rejects(
        () => app.ingestEvent(f.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: badTail } as never),
        (err: unknown) => err instanceof ControlInputError && err.path === "plan.tasks.5.role",
      );
      assert.equal(insideTxCalls.length, 0, "tail rejection must happen before entering write tx");
      assert.equal((await h.children(f.hub)).length, 0);

      await assert.rejects(
        () => sql.begin((tx) => sideEffects.applySideEffects(tx as never, f.hub, "plan", badTail, { eventId: randomUUID() })),
        (err: unknown) => err instanceof ControlInputError && err.path === "plan.tasks.5.role",
      );
      assert.equal((await h.children(f.hub)).length, 0);

      // 2. Fresh 6-task single-root plan: 6 prepares outside tx, 0 inside write tx, 1 root dispatched.
      outsideCalls.length = 0;
      insideTxCalls.length = 0;
      await app.ingestEvent(f.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: multiProposal } as never);
      assert.equal(outsideCalls.length, 6, "all 6 tasks must prepare outside the write tx");
      assert.equal(insideTxCalls.length, 0, "fresh preflight must result in 0 prepares inside write tx");
      assert.equal((await h.children(f.hub)).length, 1, "only root task t1 is dispatched immediately");

      // 3. Stale stamp (canvas.change_revision mutated between preflight and apply) falls back to tx-local prepare.
      const f2 = await h.fixture();
      const base2 = h.proposal(f2);
      const driftTasks = Array.from({ length: 3 }, (_, i) => ({
        ...base2.plan.tasks[0]!,
        id: `d${i + 1}`,
        description: `Drift fallback task ${i + 1}`,
        depends_on: i === 0 ? [] : [`d${i}`],
      }));
      const driftProposal = {
        ...base2,
        plan: { ...base2.plan, tasks: driftTasks, budget: { ...base2.plan.budget, max_tasks: 6, max_parallel_tasks: 1 } },
      };
      outsideCalls.length = 0;
      insideTxCalls.length = 0;
      const driftApp = createEventIngestionApplication(
        sql,
        async (tx, jid, envelope, ingest) => {
          inTx = true;
          try {
            await sideEffects.applySideEffects(tx, jid, envelope.type, envelope.payload, {
              jobStatusAtLock: ingest?.jobStatusAtLock,
              attemptId: ingest?.attemptId,
              eventId: envelope.event_id,
              ...(ingest?.preflightedPlan ? { preflightedPlan: ingest.preflightedPlan } : {}),
            });
          } finally { inTx = false; }
        },
        {
          preflightPlan: async (db, jid, envelope) => {
            const res = await sideEffects.preflightPlanSideEffects(db, jid, envelope.payload, { eventId: envelope.event_id });
            await db`UPDATE canvases SET change_revision = change_revision + 1 WHERE id = ${f2.canvas}`;
            return res;
          },
        },
      );
      await driftApp.ingestEvent(f2.hub, { v: 1, event_id: randomUUID(), type: "plan", payload: driftProposal } as never);
      assert.equal(outsideCalls.length, 3);
      assert.equal(insideTxCalls.length, 3, "stale stamp must fall back to tx-local prepare");
      assert.equal((await h.children(f2.hub)).length, 1);
    } finally {
      await h.close();
    }
  });
}
