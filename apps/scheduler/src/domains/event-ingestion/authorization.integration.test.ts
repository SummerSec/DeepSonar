import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";
import { authorizationPayloadFor as payloadFor } from "./authorization-event-test-fixture.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("semantic event authorization integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("semantic event authority rejects stale/malformed Jobs and preserves terminal ordering", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const { ingestEvent, ingestEventBundle } = await import("../../core.js");
    const { ControlInputError } = await import("../../control-input.js");
    const { DatabaseConflictExhaustedError } = await import("../../db-conflict-retry.js");
    const { createAttempt, markAttemptInterrupted } = await import("../job-attempt/application.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `event-authority-${randomUUID()}`;
    const jobIds: string[] = [];
const extraCanvasIds: string[] = [];
    const workerSnapshot = {
      name: "review",
      role_kind: "role",
      platform_tools: ["emit_progress", "emit_fact", "mark_job_done", "request_human"],
    };
    const auditSnapshot = {
      name: "audit",
      role_kind: "role",
      platform_tools: ["emit_progress", "emit_finding", "mark_job_done"],
    };
    const hubSnapshot = {
      name: "hub_reason",
      role_kind: "hub",
      platform_tools: ["list_available_roles", "emit_progress", "submit_hub_decision", "mark_job_done"],
    };

    await sql`
      INSERT INTO projects (id, name, config_json)
      VALUES (${projectId}, 'event-authority', ${sql.json({ rules: { hubEnabled: false } })})`;
    await sql`
      INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (
        ${canvasId}, ${projectId}, 'event-authority',
        ${sql.json({ network_policy: { allow_egress: false } })}
      )`;
    await sql`
      INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
      VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({})})`;

    const makeJob = async (
      type: string,
      status: string,
      snapshot: unknown,
    ): Promise<string> => {
      const id = randomUUID();
      jobIds.push(id);
      const encodedSnapshot = snapshot === null ? sql.unsafe("'null'::jsonb") : sql.json(snapshot as never);
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${id}, ${projectId}, ${canvasId}, ${type}, ${status}, ${encodedSnapshot}, ${sql.json({})})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
        VALUES (${canvasId}, ${id}, 'job', ${`${type}-${id.slice(0, 8)}`}, ${status}, ${sql.json({ baseline: true })})`;
      return id;
    };

    const assertRejectedWithoutWrites = async (jobId: string, type: string, code: string) => {
      const eventId = randomUUID();
      const [before] = await sql<{ events: number; dedup: number; limits: number; nodes: number; findings: number }[]>`
        SELECT
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${jobId}) AS events,
          (SELECT COUNT(*)::int FROM event_dedup WHERE job_id = ${jobId}) AS dedup,
          (SELECT COUNT(*)::int FROM job_event_rate_limits WHERE job_id = ${jobId}) AS limits,
          (SELECT COUNT(*)::int FROM canvas_nodes WHERE job_id = ${jobId}) AS nodes,
          (SELECT COUNT(*)::int FROM findings WHERE job_id = ${jobId}) AS findings`;
      await assert.rejects(
        ingestEvent(jobId, { v: 1, event_id: eventId, type: type as never, payload: payloadFor(type, jobId) as never }),
        (error: unknown) => {
          assert.ok(error instanceof ControlInputError, `${type}: expected ControlInputError`);
          assert.equal(error.code, code, `${type}: stable error code`);
          return true;
        },
      );
      const [after] = await sql<{ events: number; dedup: number; limits: number; nodes: number; findings: number }[]>`
        SELECT
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${jobId}) AS events,
          (SELECT COUNT(*)::int FROM event_dedup WHERE job_id = ${jobId}) AS dedup,
          (SELECT COUNT(*)::int FROM job_event_rate_limits WHERE job_id = ${jobId}) AS limits,
          (SELECT COUNT(*)::int FROM canvas_nodes WHERE job_id = ${jobId}) AS nodes,
          (SELECT COUNT(*)::int FROM findings WHERE job_id = ${jobId}) AS findings`;
      assert.deepEqual(after, before, `${type}: rejected event must roll back dedup/quota/event/Canvas writes`);
      const [dedup] = await sql`SELECT 1 FROM event_dedup WHERE job_id = ${jobId} AND event_id = ${eventId}`;
      assert.equal(dedup, undefined, `${type}: rejected event id must remain retryable`);
    };

    try {
      const staleJobs = ["succeeded", "waiting_human", "cancelled", "timeout", "orphan"].map(async (status) => ({
        status,
        jobId: await makeJob("review", status, workerSnapshot),
      }));
      const stale = await Promise.all(staleJobs);
      for (const { jobId } of stale) {
        for (const type of ["progress", "fact", "finding", "hub_decision", "plan", "plan_result", "human", "done"]) {
          await assertRejectedWithoutWrites(jobId, type, "job_not_running");
        }
      }

      const auditJob = await makeJob("audit", "running", auditSnapshot);
      await assertRejectedWithoutWrites(auditJob, "fact", "tool_not_allowed");
      const workerJob = await makeJob("review", "running", workerSnapshot);
      await assertRejectedWithoutWrites(workerJob, "finding", "tool_not_allowed");
      const restrictedJob = await makeJob("review", "running", {
        name: "review",
        role_kind: "role",
        platform_tools: ["emit_progress", "mark_job_done"],
      });
      await assertRejectedWithoutWrites(restrictedJob, "fact", "tool_not_allowed");

      const legacyAuditJob = await makeJob("audit_module", "running", {
        name: "audit_module",
        agent_cli: "claude-code",
        credential_id: null,
        model: null,
      });
      await assertRejectedWithoutWrites(legacyAuditJob, "progress", "tool_not_allowed");

      const customJob = await makeJob("explore", "running", {
        agent_cli: "claude-code",
        credential_id: null,
        model: null,
      });
      const customAccepted = await ingestEvent(customJob, {
        v: 1,
        event_id: randomUUID(),
        type: "fact",
        payload: { title: "custom role fact", description: "custom role is still a role" },
      });
      assert.equal(customAccepted.deduped, false);

      for (const [type, snapshot] of [
        ["verify_finding", { name: "verify", role_kind: "role" }],
        ["hub_reason", { name: "hub_reason", role_kind: "role" }],
        ["audit", { name: "audit", role_kind: "hub" }],
      ] as const) {
        const malformedJob = await makeJob(type, "running", snapshot);
        const eventType = type === "verify_finding" ? "progress" : type === "hub_reason" ? "hub_decision" : "progress";
        await assertRejectedWithoutWrites(malformedJob, eventType, "tool_not_allowed");
      }
      const reviewAsAuditJob = await makeJob("review", "running", { name: "audit", role_kind: "role" });
      await assertRejectedWithoutWrites(reviewAsAuditJob, "finding", "tool_not_allowed");
      const auditAsReviewJob = await makeJob("audit", "running", { name: "review", role_kind: "role" });
      await assertRejectedWithoutWrites(auditAsReviewJob, "progress", "tool_not_allowed");
      const hubNameMismatchJob = await makeJob("hub_reason", "running", { name: "review", role_kind: "hub" });
      await assertRejectedWithoutWrites(hubNameMismatchJob, "hub_decision", "tool_not_allowed");
      for (const snapshot of [null, ["not-an-object"], "not-an-object", 42]) {
        const malformedJsonJob = await makeJob("review", "running", snapshot);
        await assertRejectedWithoutWrites(malformedJsonJob, "progress", "tool_not_allowed");
      }
      const emptyTypeJob = await makeJob("", "running", {});
      await assertRejectedWithoutWrites(emptyTypeJob, "progress", "tool_not_allowed");
      const unknownWithoutNameJob = await makeJob("custom_missing_name", "running", {});
      await assertRejectedWithoutWrites(unknownWithoutNameJob, "progress", "tool_not_allowed");
      const customType = "custom_authorized_role";
      const customMatchingJob = await makeJob(customType, "running", {
        name: customType,
        role_kind: "role",
        platform_tools: ["emit_progress", "emit_fact", "mark_job_done"],
      });
      const customFact = await ingestEvent(customMatchingJob, {
        v: 1,
        event_id: randomUUID(),
        type: "fact",
        payload: { title: "custom authorized fact", description: "custom snapshot contract" },
      });
      assert.equal(customFact.deduped, false);
      const customDone = await ingestEvent(customMatchingJob, {
        v: 1,
        event_id: randomUUID(),
        type: "done",
        payload: { summary: "custom authorized done" },
      });
      assert.equal(customDone.deduped, false);
      const customMismatchJob = await makeJob("custom_name_mismatch", "running", {
        name: "different_custom_role",
        role_kind: "role",
        platform_tools: ["emit_progress", "emit_fact", "mark_job_done"],
      });
      await assertRejectedWithoutWrites(customMismatchJob, "fact", "tool_not_allowed");
      const customMissingToolsJob = await makeJob("custom_missing_tools", "running", {
        name: "custom_missing_tools",
        role_kind: "role",
      });
      await assertRejectedWithoutWrites(customMissingToolsJob, "fact", "tool_not_allowed");

      const verifyHumanJob = await makeJob("verify_finding", "running", {
        name: "verify",
        role_kind: "system",
        platform_tools: ["emit_progress", "mark_job_done"],
      });
      await assertRejectedWithoutWrites(verifyHumanJob, "human", "tool_not_allowed");
      const reportHumanJob = await makeJob("report", "running", {
        name: "report",
        role_kind: "system",
        platform_tools: ["emit_progress", "mark_job_done"],
      });
      await assertRejectedWithoutWrites(reportHumanJob, "human", "tool_not_allowed");
      const workerHubJob = await makeJob("review", "running", workerSnapshot);
      await assertRejectedWithoutWrites(workerHubJob, "hub_decision", "tool_not_allowed");

      // The Hub complete gate is intentionally independent of authorization:
      // close the helper Jobs used above so only the legal Hub under test is
      // active on this Canvas.
      await sql`
        UPDATE jobs SET status = 'succeeded'
        WHERE project_id = ${projectId}
          AND status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')`;
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal', finished_at = now()
        WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${projectId})
          AND status = 'active'`;
      await sql`
        UPDATE canvas_nodes SET status = 'succeeded'
        WHERE canvas_id = ${canvasId} AND job_id IS NOT NULL AND status = 'running'`;

      const hubJob = await makeJob("hub_reason", "running", {
        ...hubSnapshot,
        name: "hub_reason",
      });
      const hubDecisionEventId = randomUUID();
      const hubDecision = await ingestEvent(hubJob, {
        v: 1,
        event_id: hubDecisionEventId,
        type: "hub_decision",
        payload: { complete: { from: [], description: "legal Hub decision" } },
      });
      assert.equal(hubDecision.deduped, false);
      const hubDone = await ingestEvent(hubJob, {
        v: 1,
        event_id: randomUUID(),
        type: "done",
        payload: { summary: "legal Hub completion" },
      });
      assert.equal(hubDone.deduped, false);
      const [hubState] = await sql<{ status: string; events: number }[]>`
        SELECT status, (SELECT COUNT(*)::int FROM events WHERE job_id = ${hubJob}) AS events
        FROM jobs WHERE id = ${hubJob}`;
      assert.deepEqual(hubState, { status: "succeeded", events: 2 });
      const hubReplay = await ingestEvent(hubJob, {
        v: 1,
        event_id: hubDecisionEventId,
        type: "hub_decision",
        payload: { complete: { from: [], description: "replayed after terminal" } },
      });
      assert.deepEqual(hubReplay, { deduped: true }, "dedup must win before status/history on a terminal replay");

      const humanPayload = {
        reason: "operator review",
        guidance: {
          question: "Please decide whether this scoped business review can proceed.",
          required_action: "Review the exact current Job decision and select an allowed outcome.",
          reply_instructions: "Reply with continue or stop and identify the reviewed item.",
          after_reply: "The Scheduler will recheck the original scope; the reply is not an ACK or completion.",
        },
        subject: { type: "platform_blocker", kind: "business_decision" },
      };
      const ingestHuman = (jobId: string) => ingestEvent(jobId, {
        v: 1,
        event_id: randomUUID(),
        type: "human",
        payload: humanPayload,
      });
      const ingestDone = (jobId: string, summary: string) => ingestEvent(jobId, {
        v: 1,
        event_id: randomUUID(),
        type: "done",
        payload: { summary },
      });
      const resumeFrozenAttempt = async (jobId: string) => {
        await markAttemptInterrupted(sql, jobId, "使用旧冻结快照重新执行");
        const attempt = await createAttempt(sql, jobId, { agent_cli: "claude-code" });
        await sql`
          UPDATE jobs
          SET status = 'running', error = NULL, finished_at = NULL
          WHERE id = ${jobId}`;
        return attempt;
      };

      const humanJob = await makeJob("review", "running", workerSnapshot);
      await ingestHuman(humanJob);
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${humanJob}`;
      await assertRejectedWithoutWrites(humanJob, "done", "duplicate_tool_call");

      const sameAttemptHumanJob = await makeJob("review", "running", workerSnapshot);
      await createAttempt(sql, sameAttemptHumanJob, { agent_cli: "claude-code" });
      await ingestHuman(sameAttemptHumanJob);
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${sameAttemptHumanJob}`;
      await assertRejectedWithoutWrites(sameAttemptHumanJob, "done", "duplicate_tool_call");

      const sameIngestHumanJob = await makeJob("review", "running", workerSnapshot);
      await createAttempt(sql, sameIngestHumanJob, { agent_cli: "claude-code" });
      const lateDoneAfterHumanId = randomUUID();
      const sameIngestHuman = await ingestEventBundle(sameIngestHumanJob, [
        {
          v: 1,
          event_id: randomUUID(),
          type: "human",
          payload: humanPayload,
        },
        {
          v: 1,
          event_id: lateDoneAfterHumanId,
          type: "done",
          payload: { summary: "late mark_job_done after request_human" },
        },
      ]);
      assert.equal(sameIngestHuman[0]?.deduped, false);
      assert.equal(sameIngestHuman[1]?.deduped, true, "same-ingest done after accepted request_human is a no-op");
      const [sameIngestHumanState] = await sql<{ status: string; human_events: number; done_events: number; late_done: number }[]>`
        SELECT
          status,
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${sameIngestHumanJob} AND type = 'human') AS human_events,
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${sameIngestHumanJob} AND type = 'done') AS done_events,
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${sameIngestHumanJob} AND event_id = ${lateDoneAfterHumanId}) AS late_done
        FROM jobs WHERE id = ${sameIngestHumanJob}`;
      assert.deepEqual(sameIngestHumanState, {
        status: "waiting_human",
        human_events: 1,
        done_events: 0,
        late_done: 0,
      });

      const sameIngestHubJob = await makeJob("hub_reason", "running", {
        ...hubSnapshot,
        name: "hub_reason",
        platform_tools: ["list_available_roles", "emit_progress", "submit_hub_decision", "mark_job_done", "request_human"],
      });
      await createAttempt(sql, sameIngestHubJob, { agent_cli: "claude-code" });
      const lateHubAfterHumanId = randomUUID();
      const sameIngestHub = await ingestEventBundle(sameIngestHubJob, [
        {
          v: 1,
          event_id: randomUUID(),
          type: "human",
          payload: humanPayload,
        },
        {
          v: 1,
          event_id: lateHubAfterHumanId,
          type: "hub_decision",
          payload: { complete: { from: [], description: "late hub after request_human" } },
        },
      ]);
      assert.equal(sameIngestHub[0]?.deduped, false);
      assert.equal(sameIngestHub[1]?.deduped, true, "same-ingest hub after accepted request_human is a no-op");
      const [sameIngestHubState] = await sql<{ status: string; late_hub: number }[]>`
        SELECT
          status,
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${sameIngestHubJob} AND event_id = ${lateHubAfterHumanId}) AS late_hub
        FROM jobs WHERE id = ${sameIngestHubJob}`;
      assert.deepEqual(sameIngestHubState, { status: "waiting_human", late_hub: 0 });

      const resumedHumanJob = await makeJob("review", "running", workerSnapshot);
      await createAttempt(sql, resumedHumanJob, { agent_cli: "claude-code" });
      await ingestHuman(resumedHumanJob);
      await resumeFrozenAttempt(resumedHumanJob);
      const resumedDone = await ingestDone(resumedHumanJob, "resume after request_human");
      assert.equal(resumedDone.deduped, false);
      const [resumedState] = await sql<{ status: string }[]>`
        SELECT status FROM jobs WHERE id = ${resumedHumanJob}`;
      assert.equal(resumedState.status, "succeeded");

      await sql`
        UPDATE jobs SET status = 'succeeded'
        WHERE project_id = ${projectId}
          AND status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')`;
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal', finished_at = now()
        WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${projectId})
          AND status = 'active'`;
      const hubResumeSnapshot = {
        ...hubSnapshot,
        name: "hub_reason",
        platform_tools: ["list_available_roles", "emit_progress", "submit_hub_decision", "mark_job_done", "request_human"],
      };
      const resumedHubJob = await makeJob("hub_reason", "running", hubResumeSnapshot);
      await createAttempt(sql, resumedHubJob, { agent_cli: "claude-code" });
      await ingestHuman(resumedHubJob);
      await resumeFrozenAttempt(resumedHubJob);
      const resumedHubDecision = await ingestEvent(resumedHubJob, {
        v: 1,
        event_id: randomUUID(),
        type: "hub_decision",
        payload: { complete: { from: [], description: "resume after request_human" } },
      });
      assert.equal(resumedHubDecision.deduped, false);
      const resumedHubDone = await ingestDone(resumedHubJob, "hub resume completion");
      assert.equal(resumedHubDone.deduped, false);
      const [resumedHubState] = await sql<{ status: string }[]>`
        SELECT status FROM jobs WHERE id = ${resumedHubJob}`;
      assert.equal(resumedHubState.status, "succeeded");

      await sql`
        UPDATE jobs SET status = 'succeeded'
        WHERE project_id = ${projectId}
          AND status IN ('pending', 'claimed', 'provisioning', 'running', 'waiting_human')`;
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal', finished_at = now()
        WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${projectId})
          AND status = 'active'`;
      const humanCloseSnapshot = {
        ...hubSnapshot,
        name: "hub_reason",
        platform_tools: ["list_available_roles", "emit_progress", "submit_hub_decision", "mark_job_done", "request_human"],
      };
      const sameTurnCloseJob = await makeJob("hub_reason", "running", humanCloseSnapshot);
      await createAttempt(sql, sameTurnCloseJob, { agent_cli: "claude-code" });
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json)
        VALUES (
          ${sameTurnCloseJob}, ${randomUUID()}, 1, 'human_message_acknowledged',
          ${sql.json({ message_id: randomUUID(), summary: "ack close instruction" })}
        )`;
      const sameTurnClose = await ingestEventBundle(sameTurnCloseJob, [
        {
          v: 1,
          event_id: randomUUID(),
          type: "hub_decision",
          payload: { complete: { from: [], description: "human asked to close the audit" } },
        },
        {
          v: 1,
          event_id: randomUUID(),
          type: "done",
          payload: { summary: "closed after human message" },
        },
      ]);
      assert.deepEqual(sameTurnClose.map((result) => result.deduped), [false, false]);
      const [sameTurnState] = await sql<{ status: string; events: number }[]>`
        SELECT status, (SELECT COUNT(*)::int FROM events WHERE job_id = ${sameTurnCloseJob} AND type IN ('hub_decision', 'done')) AS events
        FROM jobs WHERE id = ${sameTurnCloseJob}`;
      assert.deepEqual(sameTurnState, { status: "succeeded", events: 2 });

      // #1431：Hub 决策与 done 作为同一事务提交；done 写入遇死锁（40P01）时整组重试，
      // 重试成功只留一组终态；持续死锁时整组回滚，决策副作用（Canvas 根节点结论）一并回滚。
      const clearDoneConflict = async () => {
        await sql.unsafe("DROP TRIGGER IF EXISTS test_hub_bundle_conflict ON events").catch(() => undefined);
        await sql.unsafe("DROP FUNCTION IF EXISTS test_hub_bundle_conflict()").catch(() => undefined);
        await sql.unsafe("DROP SEQUENCE IF EXISTS test_hub_bundle_conflict_seq").catch(() => undefined);
      };
      // 非事务计数器（sequence）：回滚不会清零，所以「尝试次数」可核。
      const installDoneConflict = async (mode: "once" | "always", targetJobId: string) => {
        await clearDoneConflict();
        await sql.unsafe("CREATE SEQUENCE test_hub_bundle_conflict_seq");
        await sql.unsafe(`CREATE FUNCTION test_hub_bundle_conflict() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.type = 'done' AND NEW.job_id = '${targetJobId}'::uuid THEN
              IF ${mode === "always"
                ? "nextval('test_hub_bundle_conflict_seq') >= 1"
                : "nextval('test_hub_bundle_conflict_seq') = 1"} THEN
                RAISE EXCEPTION USING ERRCODE='40P01', MESSAGE='fixture deadlock on done';
              END IF;
            END IF;
            RETURN NEW;
          END; $$`);
        await sql.unsafe("CREATE TRIGGER test_hub_bundle_conflict BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION test_hub_bundle_conflict()");
      };
      const bundleAttempts = async (): Promise<number> => {
        const [row] = await sql<{ n: number }[]>`SELECT last_value::int AS n FROM test_hub_bundle_conflict_seq`;
        return Number(row?.n ?? 0);
      };
      // 独立 Canvas + 根节点：Hub 的 complete 分支会改根节点 status 与 body_json.conclusion。
      // 同时补一条同画布「已成功的普通角色 Job」，否则真实完成门会以 no_role_work 拒绝决策。
      const makeBundleCanvasJob = async (): Promise<{ jobId: string; canvasId: string; rootId: string }> => {
        const bundleCanvasId = `hub-bundle-${randomUUID()}`;
        extraCanvasIds.push(bundleCanvasId);
        const rootId = randomUUID();
        const bundleJobId = randomUUID();
        jobIds.push(bundleJobId);
        // Hub 终态会派发 Report，冻结网络策略要求 canvas target_json 带 network_policy.allow_egress。
        await sql`INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${bundleCanvasId}, ${projectId}, 'Hub 成组终态',
            ${sql.json({ network_policy: { allow_egress: false } } as never)})`;
        await sql`INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
          VALUES (${rootId}, ${bundleCanvasId}, 'root', 'root', 'pending', '{}'::jsonb)`;
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          VALUES (${bundleJobId}, ${projectId}, ${bundleCanvasId}, 'hub_reason', 'running',
            ${sql.json(humanCloseSnapshot as never)}, ${sql.json({})})`;
        const roleJobId = randomUUID();
        jobIds.push(roleJobId);
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          VALUES (${roleJobId}, ${projectId}, ${bundleCanvasId}, 'audit', 'succeeded',
            ${sql.json(humanCloseSnapshot as never)}, ${sql.json({})})`;
        return { jobId: bundleJobId, canvasId: bundleCanvasId, rootId };
      };
      const rootState = async (rootId: string) => {
        const [row] = await sql<{ status: string; conclusion: string | null }[]>`
          SELECT status, body_json->>'conclusion' AS conclusion FROM canvas_nodes WHERE id = ${rootId}`;
        return row;
      };
      const jobState = async (jobId: string) => {
        const [row] = await sql<{ status: string; events: number; attempt: string | null }[]>`
          SELECT j.status,
                 (SELECT COUNT(*)::int FROM events e WHERE e.job_id = j.id) AS events,
                 (SELECT max(a.status) FROM job_attempts a WHERE a.job_id = j.id) AS attempt
          FROM jobs j WHERE j.id = ${jobId}`;
        return row;
      };
      try {
        // 1) done 第一次写入死锁 ⇒ 整组重试成功（恰好 2 次尝试），根节点写入本用例独有的结论。
        const retried = await makeBundleCanvasJob();
        await createAttempt(sql, retried.jobId, { agent_cli: "claude-code" });
        const retriedIds = { hub: randomUUID(), done: randomUUID() };
        const retriedConclusion = `bundle deadlock conclusion ${retriedIds.hub}`;
        await installDoneConflict("once", retried.jobId);
        const retriedResults = await ingestEventBundle(retried.jobId, [
          { v: 1, event_id: retriedIds.hub, type: "hub_decision", payload: { complete: { from: [], description: retriedConclusion } } },
          { v: 1, event_id: retriedIds.done, type: "done", payload: { summary: "bundle deadlock fixture done" } },
        ]);
        assert.deepEqual(retriedResults.map((result) => result.deduped), [false, false], "整组重试后两条事件都必须落库");
        assert.equal(await bundleAttempts(), 2, "一次死锁只应多一次尝试（单层重试）");
        const [retriedCounts] = await sql<{ status: string; hub: number; done: number }[]>`
          SELECT j.status,
                 (SELECT COUNT(*)::int FROM events e WHERE e.job_id = j.id AND e.event_id = ${retriedIds.hub}) AS hub,
                 (SELECT COUNT(*)::int FROM events e WHERE e.job_id = j.id AND e.event_id = ${retriedIds.done}) AS done
          FROM jobs j WHERE j.id = ${retried.jobId}`;
        assert.deepEqual(retriedCounts, { status: "succeeded", hub: 1, done: 1 }, "重试后每条事件各落一次，终态只有一组");
        const retriedRoot = await rootState(retried.rootId);
        assert.equal(retriedRoot?.conclusion, retriedConclusion, "重试成功后根节点必须写入本用例的结论");
        // 终态后 Hub 会继续派发 Report，根节点状态会从 analysis_complete 推进到 reporting；
        // 这里只断言「不再是 pending」，不锁死后续状态机。
        assert.notEqual(retriedRoot?.status, "pending", "决策提交后根节点不得仍停留在 pending");

        // 2) done 持续死锁 ⇒ 整组回滚（恰好 3 次尝试后明确抛错），根节点结论与状态保持注入前的值。
        const rolledBack = await makeBundleCanvasJob();
        await createAttempt(sql, rolledBack.jobId, { agent_cli: "claude-code" });
        const beforeRoot = await rootState(rolledBack.rootId);
        const beforeJob = await jobState(rolledBack.jobId);
        const rollbackConclusion = `bundle rollback conclusion ${randomUUID()}`;
        await installDoneConflict("always", rolledBack.jobId);
        await assert.rejects(
          ingestEventBundle(rolledBack.jobId, [
            { v: 1, event_id: randomUUID(), type: "hub_decision", payload: { complete: { from: [], description: rollbackConclusion } } },
            { v: 1, event_id: randomUUID(), type: "done", payload: { summary: "bundle rollback fixture done" } },
          ]),
          (error: unknown) =>
            error instanceof DatabaseConflictExhaustedError
            && error.code === "DATABASE_CONFLICT_EXHAUSTED"
            && (error.cause as { code?: unknown } | undefined)?.code === "40P01",
          "耗尽后必须抛出 DatabaseConflictExhaustedError 并保留底层 40P01 死锁原因",
        );
        assert.equal(await bundleAttempts(), 3, "持续死锁的尝试次数必须恰好 3 次（耗尽边界）");
        assert.deepEqual(await rootState(rolledBack.rootId), beforeRoot,
          "整组回滚后根节点状态与结论必须保持原样（决策副作用不得漏提交）");
        assert.equal((await rootState(rolledBack.rootId))?.conclusion, null, "回滚后不得残留本次结论");
        assert.deepEqual(await jobState(rolledBack.jobId), beforeJob,
          "整组回滚后 Job 状态、事件与 Attempt 都必须保持原样");
      } finally {
        await clearDoneConflict();
      }


      const doneFirstCloseJob = await makeJob("hub_reason", "running", humanCloseSnapshot);
      await createAttempt(sql, doneFirstCloseJob, { agent_cli: "claude-code" });
      const lateDoneId = randomUUID();
      const doneFirstClose = await ingestEventBundle(doneFirstCloseJob, [
        {
          v: 1,
          event_id: randomUUID(),
          type: "done",
          payload: { summary: "first terminal in the same turn" },
        },
        {
          v: 1,
          event_id: randomUUID(),
          type: "hub_decision",
          payload: { complete: { from: [], description: "decision after mark_job_done in the same turn" } },
        },
        {
          v: 1,
          event_id: lateDoneId,
          type: "done",
          payload: { summary: "late mark_job_done after successful close" },
        },
      ]);
      assert.equal(doneFirstClose[0]?.deduped, false);
      assert.equal(doneFirstClose[1]?.deduped, false);
      assert.equal(doneFirstClose[2]?.deduped, true, "late same-ingest mark_job_done is a no-op");
      const [doneFirstState] = await sql<{ status: string; events: number; late_done: number }[]>`
        SELECT
          status,
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${doneFirstCloseJob} AND type IN ('hub_decision', 'done')) AS events,
          (SELECT COUNT(*)::int FROM events WHERE job_id = ${doneFirstCloseJob} AND event_id = ${lateDoneId}) AS late_done
        FROM jobs WHERE id = ${doneFirstCloseJob}`;
      assert.deepEqual(doneFirstState, { status: "succeeded", events: 2, late_done: 0 });

      const priorTerminalJob = await makeJob("hub_reason", "succeeded", humanCloseSnapshot);
      await assertRejectedWithoutWrites(priorTerminalJob, "done", "job_not_running");
      await assertRejectedWithoutWrites(priorTerminalJob, "hub_decision", "job_not_running");

      const duplicateDoneJob = await makeJob("review", "running", workerSnapshot);
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json)
        VALUES (${duplicateDoneJob}, ${randomUUID()}, 1, 'done', ${sql.json({ summary: "first done" })})`;
      await assertRejectedWithoutWrites(duplicateDoneJob, "done", "duplicate_tool_call");

      const doneThenHubJob = await makeJob("hub_reason", "running", hubSnapshot);
      // Seed an accepted done history row while keeping the Job running so the
      // history guard rejects the impossible done -> hub order without bypassing
      // the terminal-status DB trigger.
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json)
        VALUES (${doneThenHubJob}, ${randomUUID()}, 1, 'done', ${sql.json({ summary: "done before Hub" })})`;
      await assertRejectedWithoutWrites(doneThenHubJob, "hub_decision", "duplicate_tool_call");
    } finally {
      const allCanvasIds = [canvasId, ...extraCanvasIds];
      await sql`DELETE FROM canvas_edges WHERE canvas_id = ANY(${allCanvasIds}::text[])`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id = ANY(${allCanvasIds}::text[])`;
      await sql`DELETE FROM task_reports WHERE project_id = ${projectId}`;
      await sql`DELETE FROM finding_verification_rounds WHERE finding_id IN (SELECT id FROM findings WHERE project_id = ${projectId})`;
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM artifacts WHERE project_id = ${projectId}`;
      await sql`DELETE FROM event_dedup WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${projectId})`;
      await sql`DELETE FROM events WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${projectId})`;
      await sql`UPDATE jobs SET parent_job_id = NULL WHERE project_id = ${projectId}`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE id = ANY(${allCanvasIds}::text[])`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql.end({ timeout: 5 });
    }
  });
}
