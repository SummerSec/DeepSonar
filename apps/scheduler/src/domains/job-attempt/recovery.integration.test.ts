import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { z } from "zod";
import type { CompletionRecoveryState } from "./recovery.js";
import type { EffectKind } from "./model.js";
import { runHubPlatformStopFixtures } from "./hub-platform-stop.fixture.js";

type Db = typeof import("../../db.js").sql;
const databaseUrl = process.env.TEST_DATABASE_URL?.trim();

test("completion recovery: durable PostgreSQL authority, directed admission, reconciliation and bounded stop", { skip: !databaseUrl }, async t => {
  const adminUrl = new URL(databaseUrl!); adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1, connect_timeout: 5 });
  const name = `recovery_${process.pid}_${randomUUID().replaceAll("-", "")}`;
  const isolatedUrl = new URL(databaseUrl!); isolatedUrl.pathname = `/${name}`;
  let created = false;
  let database: Db | undefined;
  let cleanupRuntime: (() => Promise<void>) | undefined;
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    created = true;
    // Scheduler config/db must see the isolated DB and fake mode on their FIRST import.
    process.env.DATABASE_URL = isolatedUrl.toString();
    process.env.AGENT_MODE = "fake";
    const { sql, migrate } = await import("../../db.js");
    database = sql;
    await migrate();
    const recovery = await import("./recovery.js");
    const attempts = await import("./application.js");
    const completion = await import("../event-ingestion/completion-receipt.js");
    const { controlInputDigest } = await import("../event-ingestion/control-receipt.js");
    const { createHubOrchestrationApplication } = await import("../hub-orchestration/application.js");
    const api = await import("../platform-api/index.js");
    const { ControlInputError } = await import("../../control-input.js");
    const core = await import("../../core.js");
    const { freezeRuntimeKnobs, resolveRuntimeKnobs } = await import("../../runtime-knobs.js");
    const { default: Fastify } = await import("fastify");
    const app = Fastify();
    const registered = new Set<string>();
    cleanupRuntime = async () => {
      for (const id of registered) api.unregisterRuntimeHandler(id);
      await app.close();
    };
    api.registerPlatformControlRoutes(app);
    await app.ready();
    const targetSnapshot = { name: "audit", agent_cli: "pi", pi_extensions: [], platform_tools: ["mark_job_done"], network_policy: { allow_egress: false } };
    // This resolver fixture must supply the same frozen creation contract as core.
    const hubSnapshot = { name: "hub_reason", role_kind: "hub", agent_cli: "pi", pi_extensions: [], platform_tools: ["submit_hub_decision", "mark_job_done"],
      network_policy: { allow_egress: false },
      runtime_knobs: freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "hub_reason", job: { timeoutSec: 3600 } })) };
    const readJob = async (id: string, db = sql) => (await db`SELECT * FROM jobs WHERE id=${id}`)[0]!;
    const lock = async (db: Db, id: string) => {
      const job = await readJob(id, db);
      await db`SELECT id FROM canvases WHERE id=${job.canvas_id} FOR UPDATE`;
      await db`SELECT id FROM jobs WHERE id=${id} FOR UPDATE`;
      return job;
    };
    // Real orchestration SQL; only snapshot resolution and unused external/domain ports are fixtures.
    const orchestration = createHubOrchestrationApplication({
      rulesForProject: async () => ({ minVerifySeverity: "high", auditTimeoutSec: 3600, hubEnabled: true, maxHubRounds: 10 }),
      lockCanvasForConvergence: async (db, id) => (await db`SELECT id FROM canvases WHERE id=${id!} FOR UPDATE`).length === 1,
      readCanvasConvergence: async (db, id) => {
        const [row] = await db`SELECT target_json->'convergence' AS c FROM canvases WHERE id=${id}`;
        return { hub_paused: row.c?.hub_paused === true, auto_stopped: row.c?.auto_stopped === true };
      },
      resolveAgentSnapshotForJob: async () => hubSnapshot,
      recordJobSharedAssets: async () => {},
      fixedPriorityForJob: () => 0,
      insertEdgeIfAbsent: async (db, canvas, from, to, kind) => {
        await db`INSERT INTO canvas_edges(canvas_id,from_node_id,to_node_id,edge_type) VALUES(${canvas},${from},${to},${kind})`;
      },
      careSeverities: () => [],
      patchCanvasConvergence: async () => { throw new Error("recovery must not rewrite convergence"); },
      settleCanvasFindingsAtGuardrail: async () => { throw new Error("no guardrail side channel"); },
      evaluateAnalysisCompleteGate: async () => { throw new Error("no automatic completion"); },
      hasSucceededRoleWork: async () => false,
      maybeDispatchReport: async () => { throw new Error("no automatic report"); },
      settleStalledFinding: async () => { throw new Error("no implicit human verdict"); },
    });
    const setup = async (jobId = randomUUID(), projectId = randomUUID()) => {
      const canvasId = `recovery-${randomUUID()}`;
      await sql`INSERT INTO projects(id,name) VALUES(${projectId},'completion recovery integration') ON CONFLICT (id) DO NOTHING`;
      await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'recovery',
        '{"network_policy":{"allow_egress":false},"content":"integration"}')`;
      await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status) VALUES(${canvasId},'root','root','active')`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${jobId},${projectId},${canvasId},'audit','running',${sql.json(targetSnapshot)},clock_timestamp(),3600,clock_timestamp()+interval '1 hour')`;
      const attempt = await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, jobId, { agent_cli: "claude-code" }));
      await sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title,status) VALUES(${canvasId},${jobId},'job','target','running')`;
      return { projectId, canvasId, jobId, attemptId: String(attempt.id) };
    };
    type Fixture = Awaited<ReturnType<typeof setup>>;
    const effect = async (f: Fixture, id = "gateway:1", kind: EffectKind = "gateway_model_request", status = "unknown", intent = {}) => {
      await sql.begin(async raw => {
        const db = raw as unknown as Db;
        await db`SELECT id FROM jobs WHERE id=${f.jobId} FOR UPDATE`;
        await attempts.beginEffect(db, f.attemptId, { effectId: id, kind, intent });
        if (status === "unknown") await attempts.settleEffect(db, f.attemptId, id, { status: "unknown", outcome: { result: "interrupted", reported_tokens: 0 } });
      });
    };
    const ledger = async (f: Fixture, id = "gateway:1", status = "settled") => {
      await sql`INSERT INTO job_usage_ledger(job_id,project_id,attempt_id,effect_id,request_no,provider,model,input_tokens,output_tokens,total_tokens,settlement_status)
        VALUES(${f.jobId},${f.projectId},${f.attemptId},${id},1,'integration','integration',5,3,8,${status})`;
    };
    const observe = async (f: Fixture) => sql.begin(async raw => {
      const db = raw as unknown as Db;
      const job = await lock(db, f.jobId);
      await db`SELECT id FROM job_attempts WHERE id=${f.attemptId} FOR UPDATE`;
      const evidence = await recovery.readCompletionRecoveryEvidence(db, job, f.attemptId);
      return recovery.recordCompletionRecovery(db, job, f.attemptId, randomUUID(), "COMPLETION_EFFECT_UNKNOWN", evidence);
    });
    const wake = async (db: Db, job: Record<string, unknown>, state: CompletionRecoveryState) => orchestration.triggerCompletionRecovery(db, job, state);
    const queue = async (f: Fixture) => sql.begin(async raw => {
      const db = raw as unknown as Db;
      const job = await lock(db, f.jobId);
      const state = (await recovery.readCompletionRecovery(db, f.jobId, f.attemptId))!;
      return wake(db, job, state);
    });
    const hubFor = async (f: Fixture, expectedHubId: string | null = null) => {
      const [hub] = await sql`SELECT * FROM jobs WHERE canvas_id=${f.canvasId} AND type='hub_reason'
        AND (${expectedHubId}::uuid IS NULL OR id=${expectedHubId}::uuid) ORDER BY created_at DESC,id DESC LIMIT 1`;
      assert.ok(hub);
      assert.deepEqual(hub.agent_snapshot_json.runtime_knobs, hubSnapshot.runtime_knobs);
      assert.equal(hub.timeout_sec, hubSnapshot.runtime_knobs.timeout_sec);
      return hub;
    };
    const decisionFor = (state: CompletionRecoveryState, action = "reconcile_effects") => ({ recovery_ref: state.recovery_ref,
      target_job_id: state.target_job_id, target_attempt_id: state.target_attempt_id, expected_recovery_revision: state.recovery_revision,
      expected_evidence_sha256: state.evidence_sha256, action, reason: "Model reason is not evidence; consult the exact durable ledger" });
    const runHub = async (f: Fixture, expectedHubId: string | null = null) => {
      const hub = await hubFor(f, expectedHubId);
      await sql`UPDATE jobs SET status='running',started_at=clock_timestamp(),lease_expires_at=clock_timestamp()+interval '1 hour' WHERE id=${hub.id}`;
      await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, String(hub.id)));
      const token = await api.mintJobCapabilityToken(String(hub.id));
      registered.add(String(hub.id));
      api.registerRuntimeHandler(String(hub.id), async context => {
        if (context.completionPhase === "prepare") return { completion_prepared: true };
        if (context.completionPhase === "commit" || context.completionPhase === "abort") return {};
        if (context.planPhase === "validate") {
          try { await core.preflightDeferredSemanticEvent(String(hub.id), "hub_decision", context.input); }
          catch (error) {
            // Match executor-real's controlled adapter; registry sanitizes all unwrapped handler errors.
            if (!(error instanceof ControlInputError)) throw error;
            throw new api.PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
              statusCode: error.retryable ? 422 : 409, errorCode: error.code, retryable: error.retryable,
              ...(error.path ? { path: error.path } : {}), ...(error.details ? { details: error.details } : {}),
            });
          }
          return {};
        }
        if (context.planPhase === "prepare") return { plan_prepared: true };
        if (context.planPhase === "commit" || context.planPhase === "abort") return {};
        assert.fail("unexpected runtime operation");
      }, ["submit_hub_decision", "mark_job_done"]);
      const post = (payload: unknown, key = randomUUID()) => app.inject({ method: "POST",
        url: `/control/v1/jobs/${hub.id}/operations/submit_hub_decision`,
        headers: { authorization: `Bearer ${token.token}`, "idempotency-key": key, "content-type": "application/json" }, payload: JSON.stringify(payload) });
      return { hub: await readJob(String(hub.id)), token, post };
    };
    const finalApply = async (hubId: string, payload: ReturnType<typeof decisionFor>, eventId: string) => {
      await core.ingestEvent(hubId, { v: 1, event_id: eventId, type: "hub_decision", payload: { recovery: payload } });
    };
    const pump = async (f: Fixture, stop: Parameters<typeof recovery.pumpCompletionRecoveries>[0]["stop"] = async () => null, db = sql) => {
      const [root] = await db`SELECT id::text AS id FROM events WHERE job_id=${f.jobId} AND event_id=${recovery.completionRecoveryIdentity(f.jobId, f.attemptId)}`;
      return recovery.pumpCompletionRecoveries({ db, cursor: String(BigInt(root.id) - 1n), limit: 1, wake, stop });
    };
    const assertCode = (code: string) => (error: unknown) => error instanceof Error && "code" in error && error.code === code;

    await runHubPlatformStopFixtures(t, { db: sql, setup, app,
      setJobStatus: async (jobId, status) => { await sql`UPDATE jobs SET status=${status} WHERE id=${jobId}`; },
      directedHub: async order => {
      // Minimal/maximal UUIDv4 values force both Canvas Job sort orders; the
      // actual Hub still gets its normal generated ID and frozen grant.
      const target = await setup(order === "target_first" ? "00000000-0000-4000-8000-000000000000" : "ffffffff-ffff-4fff-bfff-ffffffffffff");
      await effect(target); await observe(target); assert.equal(await queue(target), true);
      const { hub } = await runHub(target);
      assert.equal(target.jobId < String(hub.id), order === "target_first");
      const [attempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${String(hub.id)} AND status='active'`;
      return { target, hub: { projectId: target.projectId, canvasId: target.canvasId,
        jobId: String(hub.id), attemptId: String(attempt.id) } };
    } });

    await t.test("real reapOnce stop adapter closes Attempt, revokes both token classes, audits and projects Canvas/Plan", async () => {
      const f = await setup();
      await effect(f, "agent:run", "agent_run", "effect_pending"); await effect(f);
      const { PlanV2, PlanAuditRecord } = await import("@deepsonar/shared-types");
      const { applyPlanObjectivePatch } = await import("../plan-protocol/objective.js");
      const { contentSha256 } = await import("../plan-protocol/criterion-model.js");
      const [canvas] = await sql`SELECT title,target_json FROM canvases WHERE id=${f.canvasId}`;
      const [root] = await sql`SELECT id FROM canvas_nodes WHERE canvas_id=${f.canvasId} AND node_type='root'`;
      const { target, objective } = applyPlanObjectivePatch({ title: canvas.title, target: canvas.target_json, patch: {
        expected_revision: null, goal: "Retain scoped recovery evidence", completion: { mode: "all_tasks", description: "Retain the scoped task output", required_outputs: [] },
        budget: { max_tasks: 2, max_rounds: 2, max_no_progress_rounds: 1, max_parallel_tasks: 1 },
      } });
      const planOwner = randomUUID();
      const plan = PlanV2.parse({ v: 2, objective_id: objective.objective_id, objective_revision: objective.revision, route_revision: "1",
        goal: objective.goal, assumptions: [], tasks: [{ id: "recover", title: "Scoped recovery task", role: "audit",
          description: "Retain the scoped recovery evidence", prompt: "Inspect only this Canvas and retain its evidence.",
          from: [String(root.id)], depends_on: [], inputs: [], expected_outputs: ["recovery evidence"] }],
        completion: objective.completion, budget: objective.budget, open_questions: [] });
      const planAudit = PlanAuditRecord.parse({ v: 2, source: "submit_plan", raw: plan, trimmed: plan,
        trim_reasons: [], result: null, termination_reason: null, updated_at: new Date().toISOString() });
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json)
        VALUES(${planOwner},${f.projectId},${f.canvasId},'hub_reason','succeeded',${sql.json(z.json().parse(hubSnapshot))},${sql.json({ plan_protocol: planAudit })})`;
      await sql`UPDATE canvases SET target_json=${sql.json(z.json().parse(target))} WHERE id=${f.canvasId}`;
      const [persistedTarget] = await sql`SELECT jsonb_typeof(target_json) AS kind,target_json FROM canvases WHERE id=${f.canvasId}`;
      assert.equal(persistedTarget.kind, "object", "Plan fixture must retain a JSON object, not a pre-serialized JSON string");
      assert.deepEqual(persistedTarget.target_json.network_policy, targetSnapshot.network_policy);
      assert.deepEqual(persistedTarget.target_json.plan_objective, objective);
      await sql`UPDATE jobs SET parent_job_id=${planOwner},payload_json=${sql.json({ plan_context: { protocol: 2, scheduler_owned: true,
        plan_job_id: planOwner, plan_sha256: contentSha256(plan), objective_id: objective.objective_id, objective_revision: objective.revision,
        task_id: "recover", task_sha256: contentSha256(plan.tasks[0]), route_revision: "1", dependency_outputs: [], dispatch_event_id: null } })} WHERE id=${f.jobId}`;
      const state = await observe(f); assert.equal(await queue(f), true);
      const { hub, post } = await runHub(f), key = randomUUID(), decision = decisionFor(state, "stop");
      const response = await post({ recovery: decision }, key); assert.equal(response.statusCode, 200, response.body);
      await finalApply(String(hub.id), decision, key);
      await sql`UPDATE jobs SET status='failed' WHERE id=${hub.id}`;
      // No follow-on model Job is admitted; the real Reaper still runs its production terminal projection hooks.
      await sql`UPDATE projects SET config_json='{"rules":{"hubEnabled":false}}' WHERE id=${f.projectId}`;
      const capability = await api.mintJobCapabilityToken(f.jobId);
      const credential = randomUUID(), modelToken = randomUUID();
      await sql`INSERT INTO credentials(id,project_id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,status)
        VALUES(${credential},${f.projectId},'unused FK fixture','llm_provider','openai','fixture-not-a-secret','fixture','fixture',${randomUUID()},'test','disabled')`;
      await sql`INSERT INTO job_tokens(id,job_id,project_id,credential_id,token_prefix,token_hash,max_requests,expires_at)
        VALUES(${modelToken},${f.jobId},${f.projectId},${credential},${randomUUID()},${controlInputDigest(randomUUID())},1,clock_timestamp()+interval '1 hour')`;
      const { reapOnce } = await import("../../reaper.js");
      assert.equal(process.env.AGENT_MODE, "fake");
      const result = await reapOnce(); assert.equal(result.recoveryStops, 1);
      const job = await readJob(f.jobId);
      assert.equal(job.status, "failed"); assert.equal(job.error, "platform_recovery_stop"); assert.ok(job.finished_at);
      const [attempt] = await sql`SELECT status,phase,state_json,outcome_json FROM job_attempts WHERE id=${f.attemptId}`;
      assert.equal(attempt.status, "failed"); assert.equal(attempt.phase, "terminal"); assert.equal(attempt.state_json.phase, "terminal");
      assert.equal(attempt.outcome_json.recovery_ref, state.recovery_ref);
      const effects = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`;
      assert.equal(effects.length, 2); assert.ok(effects.every(row => row.status === "unknown"));
      const [tokens] = await sql`SELECT t.status,t.revoke_reason,c.revoked_at AS control_revoked,c.revoke_reason AS control_reason
        FROM job_tokens t JOIN job_capability_tokens c ON c.id=${capability.id} WHERE t.id=${modelToken}`;
      assert.equal(tokens.status, "revoked"); assert.equal(tokens.revoke_reason, "platform_recovery_stop");
      assert.ok(tokens.control_revoked); assert.equal(tokens.control_reason, "platform_recovery_stop");
      const audits = await sql`SELECT action,after_json FROM audit_logs WHERE resource_id=${modelToken} AND action='job_token.revoke'`;
      assert.equal(audits.length, 1); assert.equal(audits[0].after_json.reason, "platform_recovery_stop");
      const [projection] = await sql`SELECT status,body_json FROM canvas_nodes WHERE canvas_id=${f.canvasId} AND job_id=${f.jobId} AND node_type='job'`;
      assert.equal(projection.status, "failed"); assert.equal(projection.body_json.recovery.status, "closed");
      const [projectedCanvas] = await sql`SELECT target_json FROM canvases WHERE id=${f.canvasId}`;
      assert.equal(projectedCanvas.target_json.plan_objective.status, "stopped");
      assert.equal(projectedCanvas.target_json.plan_execution.stop_reason, "unknown_external_effect");
      assert.equal(projectedCanvas.target_json.plan_execution.plan_job_id, planOwner);
      const again = await reapOnce(); assert.equal(again.recoveryStops, 0);
      assert.equal((await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${modelToken} AND action='job_token.revoke'`)[0].n, 1);

      const liveOriginalHub = await setup(); await effect(liveOriginalHub);
      await sql`UPDATE jobs SET type='hub_reason',agent_snapshot_json=${sql.json({ ...targetSnapshot, name: "hub_reason", role_kind: "hub" })} WHERE id=${liveOriginalHub.jobId}`;
      await observe(liveOriginalHub);
      assert.equal(await queue(liveOriginalHub), false, "an active original Hub with valid lease/deadline cannot queue a second Hub");
      assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE canvas_id=${liveOriginalHub.canvasId} AND type='hub_reason'`)[0].n, 1);
      const originalHub = await setup(); await effect(originalHub);
      await sql`UPDATE jobs SET type='hub_reason',started_at=started_at-interval '2 hours',
        agent_snapshot_json=${sql.json({ ...targetSnapshot, name: "hub_reason", role_kind: "hub" })} WHERE id=${originalHub.jobId}`;
      await sql`UPDATE projects SET config_json='{"rules":{"hubEnabled":false}}' WHERE id=${originalHub.projectId}`;
      await observe(originalHub);
      assert.equal(await queue(originalHub), false, "a still-active original Hub never authorizes a parallel recovery Hub");
      assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE canvas_id=${originalHub.canvasId} AND type='hub_reason'`)[0].n, 1);
      const hubDeadline = await reapOnce(); assert.equal(hubDeadline.recoveryStops, 1);
      assert.equal((await readJob(originalHub.jobId)).status, "failed");
      assert.equal((await readJob(originalHub.jobId)).error, "platform_recovery_deadline");
      assert.equal((await sql`SELECT status FROM job_attempts WHERE id=${originalHub.attemptId}`)[0].status, "failed");
      assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${originalHub.attemptId}`)[0].status, "unknown");

      const pendingDeadline = await setup(); await effect(pendingDeadline);
      const pendingState = await observe(pendingDeadline); assert.equal(await queue(pendingDeadline), true);
      const pending = await hubFor(pendingDeadline);
      await sql`UPDATE projects SET config_json='{"rules":{"hubEnabled":false}}' WHERE id=${pendingDeadline.projectId}`;
      const clock = t.mock.method(Date, "now", () => Date.parse(pendingState.deadline) + 1);
      try { await reapOnce(); } finally { clock.mock.restore(); }
      assert.equal((await readJob(String(pending.id))).status, "cancelled", "deadline alone invalidates an unstarted grant");
      assert.equal((await readJob(pendingDeadline.jobId)).error, "platform_recovery_deadline");
      assert.equal((await readJob(pendingDeadline.jobId)).status, "failed");
      assert.equal((await sql`SELECT status FROM job_attempts WHERE id=${pendingDeadline.attemptId}`)[0].status, "failed");
      const deadlineState = (await recovery.readCompletionRecovery(sql, pendingDeadline.jobId, pendingDeadline.attemptId))!;
      assert.equal(deadlineState.status, "closed"); assert.equal(deadlineState.wakes_used, 1); assert.equal(deadlineState.deadline, pendingState.deadline);
      assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE canvas_id=${pendingDeadline.canvasId} AND type='hub_reason'`)[0].n, 1);
    });

    await t.test("late ledger retires only the stale unstarted Hub; new grant reconciles via HTTP while negative receipts remain immutable", async () => {
      const f = await setup(); await effect(f);
      const token = await api.mintJobCapabilityToken(f.jobId);
      registered.add(f.jobId);
      let prepared = 0;
      api.registerRuntimeHandler(f.jobId, context => {
        if (context.completionPhase === "prepare") { prepared++; return { completion_prepared: true }; }
        if (context.completionPhase === "commit" || context.completionPhase === "abort") return {};
        assert.fail("unexpected completion operation");
      }, ["mark_job_done"]);
      const done = { summary: "Evidence is now settled; original active Attempt submits again." };
      const postDone = (key: string, revision: number) => app.inject({ method: "POST",
        url: `/control/v1/jobs/${f.jobId}/operations/mark_job_done`, payload: done,
        headers: { authorization: `Bearer ${token.token}`, "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) } });
      const oldKey = randomUUID();
      const refused = await postDone(oldKey, 0);
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json().error_code, "COMPLETION_EFFECT_UNKNOWN");
      assert.equal(refused.json().repair.category, "unknown_external_effect");
      assert.equal(prepared, 0);
      const oldReceipt = await completion.readCompletionReceipt(sql, f.jobId, oldKey);
      assert.equal(oldReceipt?.status, "rejected");
      const original = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.equal(original.recovery_ref, recovery.completionRecoveryIdentity(f.jobId, f.attemptId));
      assert.equal(await queue(f), true);
      const pendingHub = await hubFor(f);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, pendingHub), f.jobId, "no Hub Attempt/token exists at pending claim");
      assert.equal((await pump(f)).woken, 0, "a still-current pending grant retains ownership");
      await ledger(f);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, pendingHub), null);
      const nextKey = randomUUID(), nextRefused = await postDone(nextKey, 1);
      assert.equal(nextRefused.statusCode, 409);
      const nextReceipt = await completion.readCompletionReceipt(sql, f.jobId, nextKey);
      assert.equal((await pump(f)).woken, 1);
      assert.equal((await readJob(String(pendingHub.id))).status, "cancelled");
      assert.equal((await sql`SELECT status FROM canvas_nodes WHERE job_id=${pendingHub.id} AND node_type='job'`)[0].status, "cancelled");
      assert.equal((await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${pendingHub.id}`)[0].n, 0);
      const refreshed = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.equal(refreshed.wakes_used, 2); assert.equal(refreshed.deadline, original.deadline);
      assert.equal(refreshed.first_observed_at, original.first_observed_at);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, pendingHub), null, "retirement never relaxes the old grant");
      const replacement = await hubFor(f); assert.notEqual(replacement.id, pendingHub.id);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, replacement), f.jobId);
      const { hub, post } = await runHub(f);
      const decision = decisionFor(refreshed), key = randomUUID();
      const oldGrant = await post({ recovery: decisionFor(original) });
      assert.equal(oldGrant.statusCode, 409, oldGrant.body);
      assert.equal(oldGrant.json().error_code, "recovery_not_authorized", oldGrant.body);
      await assert.rejects(finalApply(String(hub.id), decision, randomUUID()), assertCode("recovery_not_authorized"));
      const accepted = await post({ recovery: decision }, key);
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.equal(accepted.json().receipt_status, "persisted_deferred");
      const [before] = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`;
      assert.equal(before.status, "unknown", "200 persisted_deferred does not execute reconciliation");
      await finalApply(String(hub.id), decision, key);
      await finalApply(String(hub.id), decision, key);
      const [settled] = await sql`SELECT status,settlement_json FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`;
      assert.equal(settled.status, "settled");
      assert.equal(settled.settlement_json.reconciled_by, "completion-recovery");
      assert.equal((await readJob(f.jobId)).status, "running", "reconcile never marks the target succeeded");
      assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "awaiting_completion");
      assert.equal((await postDone(randomUUID(), 0)).json().error_code, "COMPLETION_REVISION_CONFLICT");
      const repaired = await postDone(randomUUID(), 2);
      assert.equal(repaired.statusCode, 200, repaired.body);
      assert.equal(repaired.json().receipt_status, "persisted_deferred");
      assert.equal(prepared, 1);
      api.clearPlatformApiIdempotencyCache();
      assert.deepEqual((await postDone(oldKey, 0)).json(), refused.json());
      assert.deepEqual(await completion.readCompletionReceipt(sql, f.jobId, oldKey), oldReceipt);
      assert.deepEqual((await postDone(nextKey, 1)).json(), nextRefused.json());
      assert.deepEqual(await completion.readCompletionReceipt(sql, f.jobId, nextKey), nextReceipt);
      const current = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.equal(current.deadline, original.deadline);
      assert.equal(current.first_observed_at, original.first_observed_at);
      assert.equal(current.status, "completion_accepted");
    });

    await t.test("started stale Hub withdraws its original grant, finishes normally, then Scheduler grants one bounded replacement", async () => {
      const f = await setup(); await effect(f);
      const first = await observe(f); assert.equal(await queue(f), true);
      const { hub, token, post } = await runHub(f);
      const [hubAttempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${hub.id} AND status='active'`;
      await sql.begin(tx => attempts.beginEffect(tx as unknown as Db, String(hubAttempt.id), { effectId: "agent:run", kind: "agent_run" }));
      const release = decisionFor(first, "release_stale");
      assert.equal((await post({ recovery: release })).statusCode, 409, "a current grant must not manufacture a replacement wake");
      await ledger(f); // Host evidence changes while the first directed Hub is executing.
      assert.equal((await pump(f)).woken, 0, "an executing Hub retains ownership until its normal settlement");
      const refreshed = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.notEqual(refreshed.evidence_sha256, first.evidence_sha256);
      const stale = await post({ recovery: decisionFor(first) });
      assert.equal(stale.statusCode, 422, stale.body);
      assert.equal(stale.json().error_code, "recovery_stale");
      assert.equal(stale.json().repair.category, "model_correctable");
      assert.match(stale.json().repair.next_action, /release_stale/);
      const unauthorized = await post({ recovery: decisionFor(refreshed, "release_stale") });
      assert.equal(unauthorized.statusCode, 409, unauthorized.body);
      assert.equal(unauthorized.json().error_code, "recovery_not_authorized", "reading a new projection never expands the frozen grant");
      const key = randomUUID(), accepted = await post({ recovery: release }, key);
      assert.equal(accepted.statusCode, 200, accepted.body);
      const [receipt] = await sql`SELECT payload_json FROM events WHERE job_id=${hub.id} AND payload_json->>'idempotency_key'=${key}`;
      const before = await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId);
      await finalApply(String(hub.id), release, key);
      await finalApply(String(hub.id), release, key);
      assert.deepEqual(await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId), before, "withdrawal does not rewrite target recovery or settle its unknown effect");
      assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`)[0].status, "unknown");
      assert.equal((await pump(f)).woken, 0, "an accepted withdrawal is not yet a completed Hub");
      const doneKey = randomUUID(), done = { summary: "Original recovery grant became stale; withdrawing without target effects." };
      const completed = await app.inject({ method: "POST", url: `/control/v1/jobs/${hub.id}/operations/mark_job_done`, payload: done,
        headers: { authorization: `Bearer ${token.token}`, "idempotency-key": doneKey, "x-deepsonar-proposal-revision": "0" } });
      assert.equal(completed.statusCode, 200, completed.body);
      await core.ingestEvent(String(hub.id), { v: 1, event_id: completion.completionDoneEventId(String(hub.id), doneKey), type: "done", payload: done });
      assert.equal((await readJob(String(hub.id))).status, "succeeded");
      assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${hubAttempt.id} AND effect_id='agent:run'`)[0].status, "settled");
      const restarted = postgres(isolatedUrl.toString(), { max: 1, connect_timeout: 5 });
      try { assert.equal((await pump(f, undefined, restarted as unknown as Db)).woken, 1); }
      finally { await restarted.end({ timeout: 5 }); }
      assert.equal((await pump(f)).woken, 0, "repeated tick cannot duplicate the new directed grant");
      const replacement = await hubFor(f);
      assert.notEqual(replacement.id, hub.id);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, replacement), f.jobId);
      const current = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.equal(current.wakes_used, 2); assert.equal(current.deadline, first.deadline);
      assert.deepEqual((await sql`SELECT payload_json FROM events WHERE job_id=${hub.id} AND payload_json->>'idempotency_key'=${key}`)[0].payload_json, receipt.payload_json);
      assert.equal((await readJob(f.jobId)).status, "running");
    });

    await t.test("stale withdrawal preserves unknown Hub effects and cannot forge grant proof or survive token revocation", async () => {
      for (const gate of ["unknown", "revoked"]) {
        const f = await setup(); await effect(f);
        const first = await observe(f); assert.equal(await queue(f), true);
        const { hub, token, post } = await runHub(f);
        const [hubAttempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${hub.id} AND status='active'`;
        await sql.begin(async tx => {
          await attempts.beginEffect(tx as unknown as Db, String(hubAttempt.id), { effectId: "gateway:unknown", kind: "gateway_model_request" });
          await attempts.settleEffect(tx as unknown as Db, String(hubAttempt.id), "gateway:unknown", { status: "unknown" });
        });
        await ledger(f); await pump(f);
        const release = decisionFor(first, "release_stale"), key = randomUUID();
        const accepted = await post({ recovery: release }, key);
        assert.equal(accepted.statusCode, 200, accepted.body);
        if (gate === "revoked") {
          await api.revokeJobCapabilityTokens(String(hub.id), "fixture revocation");
          await assert.rejects(finalApply(String(hub.id), release, key), assertCode("recovery_not_authorized"));
          assert.ok((await sql`SELECT revoked_at FROM job_capability_tokens WHERE id=${token.id}`)[0].revoked_at);
        } else {
          await finalApply(String(hub.id), release, key);
          const done = await app.inject({ method: "POST", url: `/control/v1/jobs/${hub.id}/operations/mark_job_done`,
            payload: { summary: "Withdrawal cannot erase unresolved execution effects." },
            headers: { authorization: `Bearer ${token.token}`, "idempotency-key": randomUUID(), "x-deepsonar-proposal-revision": "0" } });
          assert.equal(done.statusCode, 409, done.body);
          assert.equal(done.json().error_code, "COMPLETION_EFFECT_UNKNOWN");
        }
        await sql.begin(async raw => {
          const db = raw as unknown as Db;
          await db`SELECT id FROM jobs WHERE id=${hub.id} FOR UPDATE`;
          await attempts.settleAttemptTerminal(db, String(hub.id), "failed", {}, "fixture stopped");
          await db`UPDATE jobs SET status='failed',finished_at=clock_timestamp() WHERE id=${hub.id}`;
        });
        const result = await pump(f);
        assert.equal(result.woken, 0, "unknown Hub effects still prevent a new directed wake");
        assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${hubAttempt.id}`)[0].status, "unknown");
        assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!.wakes_used, 1);
      }
    });

    await t.test("pending admission denies ordinary/forged/cross-scope/snapshot/Attempt refs and stale live evidence", async () => {
      const f = await setup(); await effect(f);
      const state = await observe(f); assert.equal(await queue(f), true);
      const hub = await hubFor(f), id = String(hub.id), payload = hub.payload_json;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, hub), f.jobId);
      // #1326：整段拒绝矩阵都不得改动目标 Job 的状态与预算。
      const jobStateSnapshot = async () => (await sql`SELECT status, execution_deadline_at, budget_owner_job_id,
        budget_execution_job_id FROM jobs WHERE id=${f.jobId}`)[0];
      const jobStateBefore = await jobStateSnapshot();
      const grant = payload.trigger.recovery_refs[0];
      for (const patch of [{ project_id: randomUUID() }, { canvas_id: "other" }, { target_job_id: randomUUID() },
        { target_attempt_id: randomUUID() }, { snapshot_sha256: "b".repeat(64) }, { recovery_revision: state.recovery_revision + 1 },
        { evidence_sha256: "c".repeat(64) }, { extra_authority: true }]) {
        await sql`UPDATE jobs SET payload_json=${sql.json({ trigger: { kind: "completion_recovery", recovery_refs: [{ ...grant, ...patch }] } })} WHERE id=${id}`;
        assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id }), null, JSON.stringify(patch));
      }
      await sql`UPDATE jobs SET payload_json='{"trigger":{"kind":"graph_progress"}}' WHERE id=${id}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id, ...{ payload_json: payload } }), null, "caller cannot forge the persisted trigger");
      await sql`UPDATE jobs SET payload_json=${sql.json(payload)} WHERE id=${id}`;
      const forged = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json)
        VALUES(${forged},${f.projectId},${f.canvasId},'hub_reason','pending',${sql.json(z.json().parse(hubSnapshot))},${sql.json(payload)})`;
      await sql`UPDATE jobs SET status='failed' WHERE id=${id}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id: forged }), null, "with no other active Hub, copying a grant still cannot copy its durable wake binding");
      await sql`UPDATE jobs SET status='failed' WHERE id=${forged}`;
      await sql`UPDATE jobs SET status='pending' WHERE id=${id}`;
      await sql`UPDATE jobs SET agent_snapshot_json=agent_snapshot_json || '{"changed":true}' WHERE id=${f.jobId}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id }), null);
      await sql`UPDATE jobs SET agent_snapshot_json=${sql.json(targetSnapshot)} WHERE id=${f.jobId}`;
      await sql`UPDATE jobs SET lease_expires_at=lease_expires_at-interval '2 hours' WHERE id=${f.jobId}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id }), null, "expired original lease cannot authorize claim");
      await sql`UPDATE jobs SET lease_expires_at=lease_expires_at+interval '2 hours',started_at=started_at-interval '2 hours' WHERE id=${f.jobId}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id }), null, "the live original deadline remains a gate");
      await sql`UPDATE jobs SET started_at=started_at+interval '2 hours' WHERE id=${f.jobId}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id }), f.jobId);
      await ledger(f);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, { id }), null, "a newly arrived ledger invalidates the frozen evidence hash");
      const refreshed = await observe(f);
      assert.ok(refreshed.recovery_revision > state.recovery_revision);
      // The newer forged clone remains denied; run the original Scheduler-bound Hub.
      const { hub: running } = await runHub(f, id);
      await assert.rejects(recovery.validateCompletionRecoveryDecision(sql, running, decisionFor(state)), assertCode("recovery_stale"));
      await sql.begin(tx => attempts.markAttemptInterrupted(tx as unknown as Db, f.jobId, "session exited"));
      await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, f.jobId));
      await assert.rejects(recovery.validateCompletionRecoveryDecision(sql, running, decisionFor(refreshed)), assertCode("recovery_not_authorized"));
      const newDone = await completion.recordCompletionProposal({ jobId: f.jobId, projectId: f.projectId,
        snapshotDigest: controlInputDigest(targetSnapshot), key: randomUUID(), revision: 0, rawInput: { summary: "new Attempt" },
        prepare: async () => ({ statusCode: 200, body: { completion_prepared: true } }) });
      assert.equal(newDone.statusCode, 409, "another Attempt's unresolved effects cannot become completion evidence");
      // #1326：整段拒绝矩阵都不得改动目标 Job 的状态与预算。
      assert.deepEqual(await jobStateSnapshot(), jobStateBefore, "拒绝不得改动目标 Job 的状态或预算");
    });

    await t.test("stale retirement preserves started, unrelated and unproven Hubs", async () => {
      for (const gate of ["claimed", "provisioning", "running", "waiting_human", "active_attempt", "terminal_attempt", "effect",
        "ordinary", "forged", "wake_dedup", "root_dedup", "claimed_at", "started_at", "sandbox_id", "lease", "heartbeat", "finished", "transcript"]) {
        const f = await setup(); await effect(f); const first = await observe(f);
        assert.equal(await queue(f), true);
        let hub = await hubFor(f);
        if (["claimed", "provisioning", "running", "waiting_human"].includes(gate)) await sql`UPDATE jobs SET status=${gate} WHERE id=${hub.id}`;
        if (["active_attempt", "terminal_attempt", "effect"].includes(gate)) {
          const a = await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, String(hub.id)));
          if (gate === "effect") await sql.begin(tx => attempts.beginEffect(tx as unknown as Db, String(a.id), { effectId: "started", kind: "provision" }));
          if (gate !== "active_attempt") await sql.begin(tx => attempts.settleAttemptTerminal(tx as unknown as Db, String(hub.id), "failed"));
        }
        if (gate === "ordinary") await sql`UPDATE jobs SET payload_json='{"trigger":{"kind":"graph_progress"}}' WHERE id=${hub.id}`;
        if (gate === "forged") {
          const id = randomUUID();
          await sql`UPDATE jobs SET status='cancelled' WHERE id=${hub.id}`;
          await sql`INSERT INTO jobs(id,project_id,canvas_id,type,agent_snapshot_json,payload_json)
            VALUES(${id},${f.projectId},${f.canvasId},'hub_reason',${sql.json(z.json().parse(hubSnapshot))},${sql.json(hub.payload_json)})`;
          hub = await readJob(id);
        }
        if (gate === "wake_dedup") await sql`DELETE FROM event_dedup WHERE job_id=${f.jobId} AND event_id=${recovery.completionRecoveryIdentity(f.jobId, f.attemptId, `wake:${first.evidence_sha256}`)}`;
        if (gate === "root_dedup") await sql`DELETE FROM event_dedup WHERE job_id=${f.jobId} AND event_id=${first.recovery_ref}`;
        if (gate === "claimed_at") await sql`UPDATE jobs SET claimed_at=clock_timestamp() WHERE id=${hub.id}`;
        if (gate === "started_at") await sql`UPDATE jobs SET started_at=clock_timestamp() WHERE id=${hub.id}`;
        if (gate === "sandbox_id") await sql`UPDATE jobs SET sandbox_id='observed-runtime' WHERE id=${hub.id}`;
        if (gate === "lease") await sql`UPDATE jobs SET lease_expires_at=clock_timestamp() WHERE id=${hub.id}`;
        if (gate === "heartbeat") await sql`UPDATE jobs SET heartbeat_at=clock_timestamp() WHERE id=${hub.id}`;
        if (gate === "finished") await sql`UPDATE jobs SET finished_at=clock_timestamp() WHERE id=${hub.id}`;
        if (gate === "transcript") await sql`UPDATE jobs SET transcript_uri='observed-session' WHERE id=${hub.id}`;
        const before = (await readJob(String(hub.id))).status;
        await ledger(f);
        const result = await pump(f); assert.equal(result.failed, 0, gate); assert.equal(result.woken, 0, gate);
        assert.equal((await readJob(String(hub.id))).status, before, gate);
        const current = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
        assert.equal(current.wakes_used, 1, gate); assert.equal(current.deadline, first.deadline, gate);
      }
    });

    await t.test("closed original executions retire only their empty bound pending Hub, including later closed-root sweeps", async () => {
      for (const gate of ["terminal", "interrupted", "already_closed", "claimed_hub", "terminal_hub_attempt", "new_attempt_snapshot"]) {
        const f = await setup(); await effect(f); const first = await observe(f); assert.equal(await queue(f), true);
        const hub = await hubFor(f);
        if (gate === "claimed_hub") await sql`UPDATE jobs SET status='claimed',claimed_at=clock_timestamp() WHERE id=${hub.id}`;
        if (gate === "terminal_hub_attempt") {
          await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, String(hub.id)));
          await sql.begin(tx => attempts.settleAttemptTerminal(tx as unknown as Db, String(hub.id), "failed"));
        }
        if (gate === "interrupted" || gate === "new_attempt_snapshot") await sql.begin(tx => attempts.markAttemptInterrupted(tx as unknown as Db, f.jobId, "original exited"));
        else await sql`UPDATE jobs SET status='failed' WHERE id=${f.jobId}`;
        if (gate === "new_attempt_snapshot") {
          await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, f.jobId));
          await sql`UPDATE jobs SET agent_snapshot_json=agent_snapshot_json || '{"new_generation":true}' WHERE id=${f.jobId}`;
          await sql`UPDATE canvas_nodes SET body_json=body_json || '{"recovery":{"owner":"new-attempt"}}' WHERE job_id=${f.jobId}`;
        }
        if (gate === "already_closed") {
          await sql`UPDATE jobs SET status='waiting_human' WHERE id=${hub.id}`;
          await pump(f);
          await sql`UPDATE jobs SET status='pending' WHERE id=${hub.id}`;
        }
        let stops = 0;
        const result = await pump(f, async () => { stops++; return null; });
        assert.equal(result.failed, 0, gate); assert.equal(result.woken, 0, gate); assert.equal(stops, 0, gate);
        assert.equal((await readJob(String(hub.id))).status,
          gate === "claimed_hub" ? "claimed" : gate === "terminal_hub_attempt" ? "pending" : "cancelled", gate);
        const current = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
        assert.equal(current.status, "closed"); assert.equal(current.wakes_used, 1); assert.equal(current.deadline, first.deadline);
        if (gate === "new_attempt_snapshot") assert.deepEqual(
          (await sql`SELECT body_json->'recovery' AS recovery FROM canvas_nodes WHERE job_id=${f.jobId}`)[0].recovery,
          { owner: "new-attempt" }, "an old recovery root must not overwrite the new Attempt projection");
      }
    });

    await t.test("stale pending replacement keeps cumulative wakes and the original deadline", async () => {
      for (const gate of ["exhausted", "deadline"]) {
        const f = await setup(); await effect(f); const first = await observe(f);
        for (let round = 1; round <= first.wake_limit; round++) {
          if (gate === "deadline" && round > 1) break;
          assert.equal((await pump(f)).woken, 1);
          const hub = await hubFor(f);
          if (gate === "exhausted") await sql`UPDATE job_attempt_effects SET settlement_json=settlement_json || ${sql.json({ host_observation: round })},updated_at=clock_timestamp()
            WHERE attempt_id=${f.attemptId}`;
          if (gate === "deadline" || round === first.wake_limit) {
            const clock = gate === "deadline" ? t.mock.method(Date, "now", () => Date.parse(first.deadline) + 1) : undefined;
            let stops = 0;
            try {
              const result = await pump(f, async (_db, _job, request) => {
                stops++; assert.equal(request.reason, gate === "deadline" ? "platform_recovery_deadline" : "platform_recovery_exhausted"); return null;
              });
              assert.equal(result.woken, 0); assert.equal(result.failed, 0); assert.equal(stops, 1);
            } finally { clock?.mock.restore(); }
            assert.equal((await readJob(String(hub.id))).status, "cancelled");
            const current = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
            assert.equal(current.wakes_used, round); assert.equal(current.deadline, first.deadline);
            assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE canvas_id=${f.canvasId} AND type='hub_reason'`)[0].n, round);
          }
        }
      }
    });

    await t.test("final apply rechecks manual pause, live evidence CAS, capability and original Attempt after 200 receipt", async () => {
      for (const gate of ["manual_pause", "evidence", "capability", "attempt"]) {
        const f = await setup(); await effect(f); await ledger(f);
        const state = await observe(f); assert.equal(await queue(f), true);
        const { hub, token, post } = await runHub(f), key = randomUUID(), decision = decisionFor(state);
        const accepted = await post({ recovery: decision }, key); assert.equal(accepted.statusCode, 200, accepted.body);
        const before = (await sql`SELECT payload_json FROM events WHERE job_id=${hub.id} AND payload_json->>'idempotency_key'=${key}`)[0].payload_json;
        if (gate === "manual_pause") await sql`UPDATE canvases SET target_json=target_json || '{"execution_control":{"paused":true}}' WHERE id=${f.canvasId}`;
        if (gate === "evidence") await sql`UPDATE job_usage_ledger SET settlement_status='not_reported' WHERE attempt_id=${f.attemptId}`;
        if (gate === "capability") await api.revokeJobCapabilityTokens(String(hub.id), "fixture revocation");
        if (gate === "attempt") await sql.begin(tx => attempts.markAttemptInterrupted(tx as unknown as Db, f.jobId, "session exited after acceptance"));
        const code = gate === "manual_pause" ? "recovery_paused" : gate === "evidence" ? "recovery_stale"
          : gate === "capability" ? "recovery_not_authorized" : "recovery_inactive";
        await assert.rejects(finalApply(String(hub.id), decision, key), assertCode(code));
        const [events] = await sql`SELECT count(*)::int AS n FROM events WHERE job_id=${hub.id} AND event_id=${key}`;
        const [dedup] = await sql`SELECT count(*)::int AS n FROM event_dedup WHERE job_id=${hub.id} AND event_id=${key}`;
        assert.equal(events.n, 0); assert.equal(dedup.n, 0, "failed apply rolls back semantic event and dedup together");
        assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`)[0].status, "unknown");
        assert.deepEqual((await sql`SELECT payload_json FROM events WHERE job_id=${hub.id} AND payload_json->>'idempotency_key'=${key}`)[0].payload_json, before);
        assert.equal((await readJob(f.jobId)).status, "running");
        if (gate === "capability") assert.ok((await sql`SELECT revoked_at FROM job_capability_tokens WHERE id=${token.id}`)[0].revoked_at);
      }
    });

    await t.test("repair usage unknown persists in the Job transaction; another Attempt cannot resume its negative receipt", async () => {
      const f = await setup();
      const firstKey = randomUUID();
      const propose = (key: string, revision: number, invalid = false) => completion.recordCompletionProposal({
        jobId: f.jobId, projectId: f.projectId, snapshotDigest: controlInputDigest(targetSnapshot), key, revision,
        rawInput: { summary: invalid ? "invalid proposal" : "same active session repaired" },
        ...(invalid ? { schemaFailure: { statusCode: 422, body: { accepted: false, error_code: "invalid_done" } } } : {}),
        prepare: async () => ({ statusCode: 200, body: { completion_prepared: true } }),
      });
      assert.equal((await propose(firstKey, 0, true)).statusCode, 422);
      const first = await completion.readCompletionReceipt(sql, f.jobId, firstKey);
      await effect(f, "gateway:repair", "gateway_model_request", "unknown", { repair_receipt_ref: completion.completionReceiptId(f.jobId, firstKey) });
      await ledger(f, "gateway:repair");
      // Force sub-millisecond precision so a JS Date round trip cannot accidentally satisfy the effect CAS.
      const [observedEffect] = await sql`UPDATE job_attempt_effects
        SET updated_at=date_trunc('milliseconds',clock_timestamp())+interval '321 microseconds'
        WHERE job_id=${f.jobId} AND attempt_id=${f.attemptId} AND effect_id='gateway:repair'
        RETURNING id,updated_at::text AS observed_updated_at`;
      assert.match(observedEffect.observed_updated_at, /\.\d{3}321(?:[+-]|$)/);
      const [exactLedger] = await sql`SELECT id FROM job_usage_ledger
        WHERE job_id=${f.jobId} AND project_id=${f.projectId} AND attempt_id=${f.attemptId} AND effect_id='gateway:repair'`;
      const unknownKey = randomUUID(), refused = await propose(unknownKey, 1);
      assert.equal(refused.statusCode, 409); assert.equal(refused.body.error_code, "REPAIR_USAGE_UNKNOWN");
      assert.equal((refused.body.repair as { category: string }).category, "unknown_external_effect");
      const state = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.equal(state.code, "REPAIR_USAGE_UNKNOWN");
      assert.equal(await queue(f), true);
      const { hub, post } = await runHub(f), key = randomUUID(), decision = decisionFor(state);
      assert.equal((await post({ recovery: decision }, key)).statusCode, 200);
      await finalApply(String(hub.id), decision, key);
      const [settledRepair] = await sql`SELECT status,settlement_json FROM job_attempt_effects WHERE id=${observedEffect.id}`;
      assert.equal(settledRepair.status, "settled", "exact microsecond observation must satisfy the effect CAS");
      assert.equal(settledRepair.settlement_json.usage_ledger_id, exactLedger.id);
      assert.equal(settledRepair.settlement_json.reconciled_by, "completion-recovery");
      assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "awaiting_completion");
      await sql.begin(tx => attempts.markAttemptInterrupted(tx as unknown as Db, f.jobId, "original session exited"));
      await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, f.jobId));
      const blocked = await propose(randomUUID(), 2);
      assert.equal(blocked.body.error_code, "COMPLETION_ATTEMPT_CHANGED");
      assert.deepEqual(await completion.readCompletionReceipt(sql, f.jobId, firstKey), first);
      assert.equal((await completion.readCompletionReceipt(sql, f.jobId, unknownKey))?.result.body.error_code, "REPAIR_USAGE_UNKNOWN");
    });

    await t.test("pending/not_reported/self-reported zero, interrupted Agent and absent sandbox never settle", async () => {
      const f = await setup();
      await effect(f, "gateway:pending", "gateway_model_request", "effect_pending"); await ledger(f, "gateway:pending");
      await effect(f, "gateway:missing");
      await effect(f, "gateway:unreported"); await ledger(f, "gateway:unreported", "not_reported");
      await effect(f, "gateway:unknown"); await ledger(f, "gateway:unknown", "unknown");
      await effect(f, "agent:interrupted", "agent_run");
      const state = await observe(f); assert.equal(await queue(f), true);
      const { hub, post } = await runHub(f), key = randomUUID(), decision = decisionFor(state);
      const response = await post({ recovery: decision }, key); assert.equal(response.statusCode, 200, response.body);
      await finalApply(String(hub.id), decision, key);
      const rows = await sql`SELECT status,settlement_json FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`;
      assert.equal(rows.length, 5);
      assert.equal(rows.filter(row => row.status === "settled").length, 0);
      assert.ok(rows.every(row => row.settlement_json.reconciled_by === undefined));
      assert.equal((await readJob(f.jobId)).sandbox_id, null);
      assert.equal((await readJob(f.jobId)).status, "running");
      assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "needed");
    });

    await t.test("manual execution pause, hub pause, auto-stop, real human, Verify and foreign work/effects retain their gates", async () => {
      const f = await setup(); await effect(f); const state = await observe(f);
      for (const policy of [{ execution_control: { paused: true } }, { convergence: { hub_paused: true } }, { convergence: { auto_stopped: true } }]) {
        await sql`UPDATE canvases SET target_json=target_json || ${sql.json(policy)} WHERE id=${f.canvasId}`;
        assert.equal(await queue(f), false, JSON.stringify(policy));
        await sql`UPDATE canvases SET target_json=target_json - 'execution_control' - 'convergence' WHERE id=${f.canvasId}`;
      }
      assert.equal(await queue(f), true);
      const hub = await hubFor(f);
      for (const policy of [{ execution_control: { paused: true } }, { convergence: { hub_paused: true } }, { convergence: { auto_stopped: true } }]) {
        await sql`UPDATE canvases SET target_json=target_json || ${sql.json(policy)} WHERE id=${f.canvasId}`;
        assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, hub), null);
        await assert.rejects(recovery.validateCompletionRecoveryDecision(sql, hub, decisionFor(state)), assertCode("recovery_paused"));
        let stopped = 0;
        await pump(f, async () => { stopped++; return null; }); assert.equal(stopped, 0);
        await sql`UPDATE canvases SET target_json=target_json - 'execution_control' - 'convergence' WHERE id=${f.canvasId}`;
      }
      const foreign = randomUUID();
      for (const type of ["audit", "verify_finding", "hub_reason"]) {
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${foreign},${f.projectId},${f.canvasId},${type},'pending','{}')`;
        assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, hub), null, type);
        await sql`DELETE FROM jobs WHERE id=${foreign}`;
      }
      await sql`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json)
        SELECT ${f.jobId},${randomUUID()},MAX(job_seq)+1,${f.attemptId},'human','{"subject":{"type":"approval"}}' FROM events WHERE job_id=${f.jobId}`;
      await sql`UPDATE jobs SET status='waiting_human' WHERE id=${f.jobId}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, hub), null);
      await sql`UPDATE jobs SET status='running' WHERE id=${f.jobId}`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${foreign},${f.projectId},${f.canvasId},'audit','running','{}')`;
      const a = await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, foreign));
      await sql.begin(tx => attempts.beginEffect(tx as unknown as Db, String(a.id), { effectId: "foreign:unknown", kind: "gateway_model_request" }));
      await sql`UPDATE jobs SET status='failed' WHERE id=${foreign}`;
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, hub), null, "foreign pending external effect remains a blocker after its Job exits");
    });

    await t.test("wake fingerprints survive a new connection; failed Hubs count, deadline stays frozen, null stop persists", async () => {
      const f = await setup(); await effect(f); const first = await observe(f);
      const restarted = postgres(isolatedUrl.toString(), { max: 1, connect_timeout: 5 });
      try {
        for (let round = 1; round <= first.wake_limit; round++) {
          const result = await pump(f, undefined, restarted as unknown as Db);
          assert.equal(result.woken, 1);
          assert.equal((await recovery.readCompletionRecovery(restarted as unknown as Db, f.jobId, f.attemptId))?.wakes_used, round);
          assert.equal(await queue(f), false, "active directed Hub cannot duplicate its fingerprint");
          await sql`UPDATE jobs SET status='failed' WHERE canvas_id=${f.canvasId} AND type='hub_reason'`;
          assert.equal(await queue(f), false, "failed Hub still consumes its durable wake");
          if (round < first.wake_limit) {
            await sql`UPDATE job_attempt_effects SET settlement_json=settlement_json || ${sql.json({ host_observation: round })},updated_at=clock_timestamp() WHERE attempt_id=${f.attemptId}`;
            const next = await observe(f);
            assert.equal(next.deadline, first.deadline);
            assert.equal(next.first_observed_at, first.first_observed_at);
          }
        }
        let requests = 0;
        await pump(f, async (_db, _job, request) => { requests++; assert.equal(request.reason, "platform_recovery_exhausted"); return null; });
        assert.equal(requests, 1);
        assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "stop_requested");
        await pump(f, async () => { requests++; return null; });
        assert.equal(requests, 2, "a null lifecycle CAS retains the durable stop request across ticks");
        assert.equal((await readJob(f.jobId)).status, "running");
        await sql`UPDATE jobs SET started_at=started_at+interval '1 hour',timeout_sec=7200 WHERE id=${f.jobId}`;
        assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.deadline, first.deadline, "mutable timeout never extends frozen recovery deadline");
      } finally { await restarted.end({ timeout: 5 }); }
    });

    await t.test("explicit stop is durable; stop CAS settles claimed/provisioning/running total state and never resurrects", async () => {
      for (const status of ["claimed", "provisioning", "running"]) {
        const f = await setup(); await effect(f, "agent:run", "agent_run", "effect_pending"); await effect(f);
        const state = await observe(f); assert.equal(await queue(f), true);
        const { hub, post } = await runHub(f), key = randomUUID(), decision = decisionFor(state, "stop");
        const response = await post({ recovery: decision }, key); assert.equal(response.statusCode, 200, response.body);
        await finalApply(String(hub.id), decision, key);
        assert.equal((await readJob(f.jobId)).status, "running", "stop proposal only persists its request");
        if (status === "running") {
          let forbiddenStops = 0;
          await pump(f, async () => { forbiddenStops++; return null; });
          await sql`UPDATE jobs SET status='waiting_human' WHERE id=${hub.id}`;
          await pump(f, async () => { forbiddenStops++; return null; });
          assert.equal(forbiddenStops, 0, "another running or waiting_human Hub retains ownership even after an explicit stop request");
          assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "stop_requested");
        }
        await sql`UPDATE jobs SET status='failed' WHERE id=${hub.id}`;
        await sql`UPDATE jobs SET status=${status} WHERE id=${f.jobId}`;
        let calls = 0;
        const stop = async (db: Db, job: Record<string, unknown>) => {
          calls++;
          const [row] = await db`UPDATE jobs SET status='failed',finished_at=clock_timestamp() WHERE id=${f.jobId}
            AND status IN ('claimed','provisioning','running') RETURNING *`;
          if (!row) return null;
          await attempts.settleAttemptTerminal(db, f.jobId, "failed", { reason: "platform_recovery_stop" });
          return { ...job, ...row };
        };
        assert.equal((await pump(f, stop)).stoppedJobs.length, 1);
        const [a] = await sql`SELECT status,phase,state_json FROM job_attempts WHERE id=${f.attemptId}`;
        assert.equal(a.status, "failed"); assert.equal(a.phase, "terminal"); assert.equal(a.state_json.attempt_id, f.attemptId);
        assert.equal(a.state_json.phase, "terminal");
        assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "closed");
        await pump(f, stop); assert.equal(calls, 1);
        assert.equal((await readJob(f.jobId)).status, "failed");
        const [e] = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f.attemptId} AND effect_id='agent:run'`;
        assert.equal(e.status, "unknown", "terminal stop never proves interrupted Agent effects were absent");
      }
    });

    await t.test("expired original deadline stops without extension; paused/Verify/other active Hub defer stop; bad head cannot starve keyset", async () => {
      const expired = await setup(); await effect(expired);
      await sql`UPDATE jobs SET started_at=clock_timestamp()-interval '2 hours' WHERE id=${expired.jobId}`;
      await observe(expired);
      let stops = 0;
      const stop = async (_db: Db, _job: Record<string, unknown>, request: { reason: string }) => { stops++; assert.equal(request.reason, "platform_recovery_deadline"); return null; };
      for (const policy of [{ execution_control: { paused: true } }, { convergence: { hub_paused: true } }, { convergence: { auto_stopped: true } }]) {
        await sql`UPDATE canvases SET target_json=target_json || ${sql.json(policy)} WHERE id=${expired.canvasId}`;
        await pump(expired, stop); assert.equal(stops, 0);
        await sql`UPDATE canvases SET target_json=target_json - 'execution_control' - 'convergence' WHERE id=${expired.canvasId}`;
      }
      const blocker = randomUUID();
      for (const type of ["hub_reason", "verify_finding"]) {
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${blocker},${expired.projectId},${expired.canvasId},${type},'pending','{}')`;
        await pump(expired, stop); assert.equal(stops, 0);
        await sql`DELETE FROM jobs WHERE id=${blocker}`;
      }
      const finding = randomUUID();
      await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title,severity,summary,raw_json)
        VALUES(${finding},${expired.projectId},${expired.jobId},${finding},'Verify waiting evidence','high','Missing independent evidence','{}')`;
      await sql`INSERT INTO finding_verification_rounds(finding_id,attempt,status,requirements_json)
        VALUES(${finding},1,'pending','{"eligibility":"waiting_evidence"}')`;
      // #1771: 无验证作业（verify_job_id IS NULL）的被动 waiting_evidence 轮次等待普通 Hub 补证，
      // 不得阻断 completion_recovery 的有界到期止损，且该验证轮记录保持原样。
      await pump(expired, stop); assert.equal(stops, 1, "passive waiting_evidence round without a verify_finding Job must not deadlock deadline stop");
      assert.equal((await recovery.readCompletionRecovery(sql, expired.jobId, expired.attemptId))?.status, "stop_requested");
      const [roundAfterStop] = await sql`SELECT status,requirements_json->>'eligibility' AS eligibility FROM finding_verification_rounds WHERE finding_id=${finding}`;
      assert.equal(roundAfterStop?.status, "pending");
      assert.equal(roundAfterStop?.eligibility, "waiting_evidence");
      const bad = await setup(); await effect(bad); await observe(bad);
      const good = await setup(); await effect(good); await observe(good);
      await sql`UPDATE jobs SET agent_snapshot_json=agent_snapshot_json || '{"changed":true}' WHERE id=${bad.jobId}`;
      const [root] = await sql`SELECT id::text AS id FROM events WHERE job_id=${bad.jobId} AND event_id=${recovery.completionRecoveryIdentity(bad.jobId,bad.attemptId)}`;
      const page1 = await recovery.pumpCompletionRecoveries({ cursor: String(BigInt(root.id)-1n), limit: 1, wake, stop: async () => null });
      assert.equal(page1.failed, 1); assert.equal(page1.cursor, root.id);
      const page2 = await recovery.pumpCompletionRecoveries({ cursor: page1.cursor, limit: 1, wake, stop: async () => null });
      assert.equal(page2.woken, 1);
      assert.equal((await hubFor(good)).status, "pending");
    });

    await t.test("#1326 prompt grant round trip through Control HTTP and semantic PostgreSQL authority", async () => {
      const { completionRecoveryInstruction } = await import("../../completion-recovery-instruction.js");
      const target = await setup();
      const otherCanvas = await setup(randomUUID(), target.projectId);
      const otherProject = await setup();
      // Real target and foreign rows, with nonzero cumulative budgets. No
      // external model/runner calls: this suite owns a disposable database.
      for (const f of [target, otherCanvas, otherProject]) {
        await effect(f);
        await ledger(f);
        await sql`INSERT INTO job_tokens(job_id,project_id,token_prefix,token_hash,max_requests,
          max_tokens,used_requests,used_tokens,status,expires_at)
          VALUES(${f.jobId},${f.projectId},${randomUUID()},${controlInputDigest(randomUUID())},
            10,1000,2,8,'revoked',clock_timestamp()+interval '1 hour')`;
        await sql`INSERT INTO job_execution_clocks(job_id,budget_ms,used_ms,attempt_id)
          VALUES(${f.jobId},3600000,12000,${f.attemptId})`;
      }
      // Only the effect with exact settled usage may be reconciled.
      await effect(target, "gateway:unresolved");
      const state = await observe(target);
      const otherCanvasState = await observe(otherCanvas);
      const otherProjectState = await observe(otherProject);
      assert.equal(await queue(target), true);
      const { hub, post, token } = await runHub(target);
      const hubId = String(hub.id);
      const payload = hub.payload_json;
      const grant = payload.trigger.recovery_refs[0];
      const binding = { project_id: target.projectId, canvas_id: target.canvasId };
      const prompt = completionRecoveryInstruction(payload.trigger.recovery_refs, binding);
      const json = /```json\n([\s\S]+?)\n```/u.exec(prompt);
      assert.ok(json?.[1], "the Scheduler-frozen grant must render a submit-ready example");
      const proposal = JSON.parse(json[1]) as { recovery: ReturnType<typeof decisionFor> };
      const decision = proposal.recovery;
      assert.deepEqual(decision, { ...decisionFor(state), reason: decision.reason });
      for (const hidden of [grant.project_id, grant.canvas_id, grant.snapshot_sha256, token.token]) {
        assert.ok(!prompt.includes(hidden), "prompt must not expose private grant metadata or capability");
      }

      const ids = [target.jobId, otherCanvas.jobId, otherProject.jobId];
      const canvasIds = [target.canvasId, otherCanvas.canvasId, otherProject.canvasId];
      const budget = async () => ({
        tokens: await sql`SELECT to_jsonb(t) AS row FROM job_tokens t
          WHERE job_id=ANY(${ids}::uuid[]) ORDER BY id`,
        clocks: await sql`SELECT to_jsonb(c) AS row FROM job_execution_clocks c
          WHERE job_id=ANY(${ids}::uuid[]) ORDER BY job_id`,
        usage: await sql`SELECT to_jsonb(l) AS row FROM job_usage_ledger l
          WHERE job_id=ANY(${ids}::uuid[]) ORDER BY id`,
      });
      const execution = async () => ({
        jobs: await sql`SELECT to_jsonb(j) AS row FROM jobs j
          WHERE canvas_id=ANY(${canvasIds}::text[]) AND id<>${hubId} ORDER BY id`,
        attempts: await sql`SELECT to_jsonb(a) AS row FROM job_attempts a JOIN jobs j ON j.id=a.job_id
          WHERE j.canvas_id=ANY(${canvasIds}::text[]) ORDER BY a.id`,
      });
      const protectedState = async () => ({
        execution: await execution(),
        budget: await budget(),
        effects: await sql`SELECT to_jsonb(e) AS row FROM job_attempt_effects e JOIN jobs j ON j.id=e.job_id
          WHERE j.canvas_id=ANY(${canvasIds}::text[]) ORDER BY e.id`,
        receipts: await sql`SELECT to_jsonb(e) AS row FROM events e
          WHERE job_id=ANY(${ids}::uuid[]) ORDER BY id`,
        hubReceipts: await sql`SELECT to_jsonb(e) AS row FROM events e WHERE job_id=${hubId}
          AND type IN ('control_receipt','hub_decision') ORDER BY id`,
        canvasNodes: await sql`SELECT to_jsonb(n) AS row FROM canvas_nodes n
          WHERE canvas_id=ANY(${canvasIds}::text[]) ORDER BY id`,
      });
      const deny = async (label: string, input: unknown, code?: string) => {
        const before = await protectedState();
        const key = randomUUID();
        const response = await post(input, key);
        if (code) {
          // model_correctable/retryable 的拒绝按平台约定是 422，终态拒绝是 409；
          // 这里只约束错误码，状态按类别放开（recovery_stale 属前者）。
          assert.ok([409, 422].includes(response.statusCode), label + ": " + response.body);
          assert.equal(response.json().error_code, code, label);
        } else {
          assert.equal(response.statusCode, 422, label + ": " + response.body);
        }
        assert.notEqual(response.json().accepted, true, label);
        assert.ok(!response.body.includes(token.token), "must not echo the capability");
        assert.deepEqual(await protectedState(), before, label + ": rejection must not change state, budget, receipts, effects, or execution");
        assert.equal((await sql`SELECT event_id FROM event_dedup WHERE job_id=${hubId} AND event_id=${key}`).length, 0, label);
      };

      await deny("missing decision fields", { recovery: { ...decision, recovery_ref: undefined } });
      await deny("malformed decision", { recovery: { ...decision, target_attempt_id: "invalid" } });
      for (const [label, change] of [
        ["wrong recovery ref", { recovery_ref: randomUUID() }],
        ["wrong revision", { expected_recovery_revision: state.recovery_revision + 1 }],
        ["wrong evidence", { expected_evidence_sha256: "c".repeat(64) }],
        ["wrong Attempt", { target_attempt_id: otherCanvas.attemptId }],
        ["wrong Job", { target_job_id: otherCanvas.jobId }],
        ["cross Canvas proposal", decisionFor(otherCanvasState)],
        ["cross project proposal", decisionFor(otherProjectState)],
      ] as const) {
        await deny(label, { recovery: { ...decision, ...change } }, "recovery_not_authorized");
      }

      // Mutate only the isolated fixture's persisted grant, not a production
      // row. Even a syntactically valid proposal cannot replace Scheduler scope
      // or its immutable wake binding. Restore the original after each case.
      const setRefs = async (refs: unknown[]) => {
        await sql`UPDATE jobs SET payload_json=${sql.json({ ...payload, trigger: {
          ...payload.trigger, recovery_refs: refs,
        } } as never)} WHERE id=${hubId}`;
      };
      for (const [label, refs] of [
        ["missing frozen grant", []],
        ["ambiguous frozen grant", [grant, grant]],
        ["malformed frozen grant", [{ ...grant, extra_authority: true }]],
        ["cross Canvas frozen grant", [{ ...grant, canvas_id: otherCanvas.canvasId }]],
        ["cross project frozen grant", [{ ...grant, project_id: otherProject.projectId }]],
      ] as const) {
        try {
          await setRefs([...refs]);
          const hidden = completionRecoveryInstruction(refs, binding);
          assert.doesNotMatch(hidden, /"recovery"\s*:/u, label);
          for (const id of [grant.recovery_ref, grant.target_job_id, grant.target_attempt_id]) {
            assert.ok(!hidden.includes(id), label + ": must not expose internal identifiers");
          }
          await deny(label, proposal, "recovery_not_authorized");
        } finally { await setRefs([grant]); }
      }
      for (const [label, foreign, foreignState] of [
        ["forged same-scope grant for another Canvas", otherCanvas, otherCanvasState],
        ["forged same-scope grant for another project", otherProject, otherProjectState],
      ] as const) {
        try {
          const forgedDecision = decisionFor(foreignState);
          await setRefs([{ ...grant, recovery_ref: foreignState.recovery_ref,
            target_job_id: foreign.jobId, target_attempt_id: foreign.attemptId,
            recovery_revision: foreignState.recovery_revision, evidence_sha256: foreignState.evidence_sha256 }]);
          await deny(label, { recovery: forgedDecision }, "recovery_not_authorized");
        } finally { await setRefs([grant]); }
      }

      // Expiry and live evidence change after rendering the otherwise valid
      // grant. Capture the baseline after injecting each adverse condition.
      const [original] = await sql`SELECT execution_deadline_at,lease_expires_at FROM jobs WHERE id=${target.jobId}`;
      try {
        await sql`UPDATE jobs SET execution_deadline_at=clock_timestamp()-interval '1 second' WHERE id=${target.jobId}`;
        await deny("expired original deadline", proposal, "recovery_inactive");
        await sql`UPDATE jobs SET execution_deadline_at=${original.execution_deadline_at} WHERE id=${target.jobId}`;
        await sql`UPDATE jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=${target.jobId}`;
        await deny("expired original lease", proposal, "recovery_inactive");
      } finally {
        await sql`UPDATE jobs SET execution_deadline_at=${original.execution_deadline_at},
          lease_expires_at=${original.lease_expires_at} WHERE id=${target.jobId}`;
      }
      try {
        await sql`UPDATE job_usage_ledger SET settlement_status='not_reported' WHERE job_id=${target.jobId}`;
        await deny("stale live evidence after prompt rendering", proposal, "recovery_stale");
      } finally {
        await sql`UPDATE job_usage_ledger SET settlement_status='settled' WHERE job_id=${target.jobId}`;
      }

      // Direct semantic submission without a matching durable HTTP receipt
      // is also denied and cannot spend budget or append a terminal event.
      const bypassKey = randomUUID();
      const beforeBypass = await protectedState();
      await assert.rejects(finalApply(hubId, decision, bypassKey), assertCode("recovery_not_authorized"));
      assert.deepEqual(await protectedState(), beforeBypass);
      assert.equal((await sql`SELECT event_id FROM event_dedup WHERE job_id=${hubId} AND event_id=${bypassKey}`).length, 0);

      // Positive control: submit the actual rendered JSON, then apply through
      // the real semantic ingestion transaction, not a fake enqueue port.
      const beforeExecution = await execution(), beforeBudget = await budget();
      const key = randomUUID();
      const accepted = await post(proposal, key);
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.equal(accepted.json().receipt_status, "persisted_deferred");
      assert.deepEqual((await post(proposal, key)).json(), accepted.json());
      assert.deepEqual(await execution(), beforeExecution);
      assert.deepEqual(await budget(), beforeBudget);
      const beforeEffects = await sql`SELECT status FROM job_attempt_effects WHERE job_id=${target.jobId} ORDER BY effect_id`;
      assert.deepEqual(beforeEffects.map(row => row.status), ["unknown", "unknown"]);
      const foreignBefore = await sql`SELECT to_jsonb(e) AS row FROM job_attempt_effects e
        WHERE job_id=ANY(${[otherCanvas.jobId, otherProject.jobId]}::uuid[]) ORDER BY id`;
      await finalApply(hubId, decision, key);
      const once = await protectedState();
      await finalApply(hubId, decision, key);
      assert.deepEqual(await protectedState(), once, "same receipt must be idempotent");
      assert.deepEqual(await execution(), beforeExecution, "no successor Job or Attempt, no target completion");
      assert.deepEqual(await budget(), beforeBudget, "reconciliation does not reset or consume execution/model budget");
      const effects = await sql`SELECT effect_id,status,settlement_json FROM job_attempt_effects
        WHERE job_id=${target.jobId} ORDER BY effect_id`;
      assert.equal(effects[0].effect_id, "gateway:1");
      assert.equal(effects[0].status, "settled");
      assert.equal(effects[0].settlement_json.reconciled_by, "completion-recovery");
      assert.equal(effects[1].effect_id, "gateway:unresolved");
      assert.equal(effects[1].status, "unknown");
      assert.deepEqual(await sql`SELECT to_jsonb(e) AS row FROM job_attempt_effects e
        WHERE job_id=ANY(${[otherCanvas.jobId, otherProject.jobId]}::uuid[]) ORDER BY id`, foreignBefore);
      assert.equal((await readJob(target.jobId)).status, "running");
      const current = (await recovery.readCompletionRecovery(sql, target.jobId, target.attemptId))!;
      assert.equal(current.deadline, state.deadline);
      assert.equal(current.wakes_used, 1);
      assert.equal(current.status, "needed", "an independently unknown effect still blocks completion");
    });

    await t.test("#1518 active in-flight gateway_model_request does not churn recovery evidence, cancel Hubs, or exhaust wakes", async () => {
      // 1. Concurrent active-attempt gateway_model_request at mark_job_done returns transient_retryable without creating a recovery root.
      const f = await setup();
      const token = await api.mintJobCapabilityToken(f.jobId);
      registered.add(f.jobId);
      let prepared = 0;
      api.registerRuntimeHandler(f.jobId, context => {
        if (context.completionPhase === "prepare") { prepared++; return { completion_prepared: true }; }
        if (context.completionPhase === "commit" || context.completionPhase === "abort") return {};
        assert.fail("unexpected completion operation");
      }, ["mark_job_done"]);
      const postDone = (key: string, revision: number) => app.inject({ method: "POST",
        url: `/control/v1/jobs/${f.jobId}/operations/mark_job_done`, payload: { summary: "Done after subagent finishes" },
        headers: { authorization: `Bearer ${token.token}`, "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) } });
      await effect(f, "gateway:subagent-1", "gateway_model_request", "effect_pending");
      const key = randomUUID();
      const transient = await postDone(key, 0);
      assert.equal(transient.statusCode, 409, transient.body);
      assert.equal(transient.json().error_code, "COMPLETION_GATEWAY_REQUEST_INFLIGHT");
      assert.equal(transient.json().retryable, true);
      assert.equal(transient.json().repair.category, "transient_retryable");
      assert.equal(prepared, 0);
      assert.equal(await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId), null, "transient in-flight request must not create a recovery root");
      // Once settled, retrying with the same key and revision 0 succeeds.
      await sql`UPDATE job_attempt_effects SET status='settled',settled_at=now(),updated_at=now() WHERE attempt_id=${f.attemptId} AND effect_id='gateway:subagent-1'`;
      const accepted = await postDone(key, 0);
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.equal(prepared, 1);

      // 2. When a real unknown effect DOES exist, concurrent active-attempt gateway_model_request traffic must not churn evidence_sha256,
      // cancel pending recovery Hubs as completion_recovery_grant_stale, or exhaust wake_limit / kill the healthy Job.
      const r = await setup();
      await effect(r, "gateway:real-unknown", "gateway_model_request", "unknown");
      const initial = await observe(r);
      assert.equal(initial.status, "needed");
      assert.deepEqual(initial.blocking, { unknown: 1, pending: 0 });
      assert.equal((await pump(r)).woken, 1);
      const hub = await hubFor(r);
      let stops = 0;
      for (let i = 1; i <= 5; i++) {
        await effect(r, `gateway:subagent-live-${i}`, "gateway_model_request", "effect_pending");
        const sweep = await pump(r, async () => { stops++; return null; });
        assert.equal(sweep.woken, 0, `round ${i} in-flight request must not wake another Hub`);
        assert.equal(sweep.failed, 0);
        await sql`UPDATE job_attempt_effects SET status='settled',settled_at=now(),updated_at=now()
          WHERE attempt_id=${r.attemptId} AND effect_id=${`gateway:subagent-live-${i}`}`;
        await ledger(r, `gateway:subagent-live-${i}`, "settled");
        const afterSettle = await pump(r, async () => { stops++; return null; });
        assert.equal(afterSettle.woken, 0, `round ${i} settled ordinary request must not wake another Hub`);
      }
      assert.equal(stops, 0, "healthy Job with active subagent requests must not be stopped");
      assert.equal((await readJob(String(hub.id))).status, "pending", "pending recovery Hub must not be cancelled as completion_recovery_grant_stale");
      assert.equal((await readJob(r.jobId)).status, "running");
      const steady = (await recovery.readCompletionRecovery(sql, r.jobId, r.attemptId))!;
      assert.equal(steady.evidence_sha256, initial.evidence_sha256);
      assert.equal(steady.wakes_used, 1);

      // 3. Genuine evidence change on the unknown effect STILL refreshes evidence_sha256 and retires the stale pending Hub.
      await ledger(r, "gateway:real-unknown", "settled");
      const refreshedSweep = await pump(r, async () => { stops++; return null; });
      assert.equal(refreshedSweep.woken, 1);
      assert.equal((await readJob(String(hub.id))).status, "cancelled");
      assert.equal((await readJob(String(hub.id))).error, "completion_recovery_grant_stale");
      assert.equal((await recovery.readCompletionRecovery(sql, r.jobId, r.attemptId))!.wakes_used, 2);

      // 4. An effect_pending gateway_model_request on a cancel_requested or prior Attempt still counts as blocking.pending.
      const prior = await setup();
      await effect(prior, "gateway:cancel-requested-pending", "gateway_model_request", "effect_pending");
      await sql`UPDATE job_attempts SET cancel_requested=true,cancel_requested_at=now() WHERE id=${prior.attemptId}`;
      const cancelledEvidence = await recovery.readCompletionRecoveryEvidence(sql, await readJob(prior.jobId), prior.attemptId);
      assert.deepEqual(cancelledEvidence.blocking, { unknown: 0, pending: 1 });
      assert.equal(cancelledEvidence.inflightGatewayPending, 0);
      await sql.begin(tx => attempts.markAttemptInterrupted(tx as unknown as Db, prior.jobId, "old attempt interrupted"));
      const nextAttempt = await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, prior.jobId));
      await sql`UPDATE job_attempt_effects SET status='effect_pending' WHERE attempt_id=${prior.attemptId} AND effect_id='gateway:cancel-requested-pending'`;
      const priorEvidence = await recovery.readCompletionRecoveryEvidence(sql, await readJob(prior.jobId), String(nextAttempt.id));
      assert.deepEqual(priorEvidence.blocking, { unknown: 0, pending: 1 });
      assert.equal(priorEvidence.inflightGatewayPending, 0);
    });

    await t.test("#1518 repair-window active in-flight gateway_model_request returns transient_retryable while cancelled/prior-Attempt/unknown fail closed", async () => {
      const { admitRepairGeneration } = await import("./repair-generation.js");
      const { readCompletionExecutionState } = await import("../platform-api/completion-state.js");
      // 1. Prior rejected mark_job_done -> in-flight current-Attempt gateway_model_request with repair_receipt_ref
      // returns 409 COMPLETION_GATEWAY_REQUEST_INFLIGHT (no negative receipt, no recovery root) -> settles -> same key/revision succeeds.
      const f = await setup();
      const token = await api.mintJobCapabilityToken(f.jobId);
      registered.add(f.jobId);
      let prepared = 0;
      api.registerRuntimeHandler(f.jobId, context => {
        if (context.completionPhase === "prepare") { prepared++; return { completion_prepared: true }; }
        if (context.completionPhase === "commit" || context.completionPhase === "abort") return {};
        assert.fail("unexpected completion operation");
      }, ["mark_job_done"]);
      const postDone = (key: string, revision: number, summary = "Corrected done after repair request settles") => app.inject({
        method: "POST",
        url: `/control/v1/jobs/${f.jobId}/operations/mark_job_done`,
        payload: { summary },
        headers: { authorization: `Bearer ${token.token}`, "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) },
      });
      const firstKey = randomUUID();
      const firstRejected = await postDone(firstKey, 0, "x".repeat(8193));
      assert.equal(firstRejected.statusCode, 422, firstRejected.body);
      const firstReceiptRef = completion.completionReceiptId(f.jobId, firstKey);
      assert.equal((await completion.readCompletionReceipt(sql, f.jobId, firstKey))?.status, "rejected");

      await effect(f, "gateway:repair-inflight-1", "gateway_model_request", "effect_pending", { repair_receipt_ref: firstReceiptRef });
      const repairInflightState = await readCompletionExecutionState(sql, f.jobId);
      assert.notEqual(repairInflightState?.blocker, "effects_require_reconciliation", "active repair-window in-flight gateway request must not report effects_require_reconciliation");
      const retryKey = randomUUID();
      const inflight = await postDone(retryKey, 1);
      assert.equal(inflight.statusCode, 409, inflight.body);
      assert.equal(inflight.json().error_code, "COMPLETION_GATEWAY_REQUEST_INFLIGHT");
      assert.equal(inflight.json().retryable, true);
      assert.equal(inflight.json().repair.category, "transient_retryable");
      assert.equal(prepared, 0);
      assert.equal(await completion.readCompletionReceipt(sql, f.jobId, retryKey), null, "transient in-flight rejection must not persist a negative receipt");
      const receiptsBeforeSettle = await sql`SELECT count(*)::int AS n FROM events
        WHERE job_id=${f.jobId} AND type='control_receipt' AND payload_json->>'operation'='mark_job_done'`;
      assert.equal(receiptsBeforeSettle[0].n, 1, "COMPLETION_REPAIR_LIMIT must not be consumed by in-flight gateway request");
      assert.equal(await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId), null, "transient in-flight repair request must not create a recovery root");

      // After settlement, retrying with the same key and revision 1 succeeds.
      await sql`UPDATE job_attempt_effects SET status='settled',settled_at=now(),updated_at=now()
        WHERE attempt_id=${f.attemptId} AND effect_id='gateway:repair-inflight-1'`;
      await ledger(f, "gateway:repair-inflight-1", "settled");
      const accepted = await postDone(retryKey, 1);
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.equal(accepted.json().receipt_status, "persisted_deferred");
      assert.equal(prepared, 1);

      // 2. Cancelled active Attempt with repair_receipt_ref effect_pending fails closed (not COMPLETION_GATEWAY_REQUEST_INFLIGHT).
      const cancelled = await setup();
      const cancelledToken = await api.mintJobCapabilityToken(cancelled.jobId);
      registered.add(cancelled.jobId);
      api.registerRuntimeHandler(cancelled.jobId, () => ({ completion_prepared: true }), ["mark_job_done"]);
      const cKey0 = randomUUID();
      const cRej = await app.inject({
        method: "POST", url: `/control/v1/jobs/${cancelled.jobId}/operations/mark_job_done`,
        payload: { summary: "x".repeat(8193) },
        headers: { authorization: `Bearer ${cancelledToken.token}`, "idempotency-key": cKey0, "x-deepsonar-proposal-revision": "0" },
      });
      assert.equal(cRej.statusCode, 422, cRej.body);
      await effect(cancelled, "gateway:repair-cancelled", "gateway_model_request", "effect_pending", {
        repair_receipt_ref: completion.completionReceiptId(cancelled.jobId, cKey0),
      });
      await sql`UPDATE job_attempts SET cancel_requested=true,cancel_requested_at=now() WHERE id=${cancelled.attemptId}`;
      const cancelledExecState = await readCompletionExecutionState(sql, cancelled.jobId);
      assert.equal(cancelledExecState?.blocker, "effects_require_reconciliation", "cancelled Attempt pending repair request must report effects_require_reconciliation");
      const cAfterCancel = await app.inject({
        method: "POST", url: `/control/v1/jobs/${cancelled.jobId}/operations/mark_job_done`,
        payload: { summary: "Done after cancel" },
        headers: { authorization: `Bearer ${cancelledToken.token}`, "idempotency-key": randomUUID(), "x-deepsonar-proposal-revision": "1" },
      });
      assert.equal(cAfterCancel.statusCode, 409, cAfterCancel.body);
      assert.equal(cAfterCancel.json().error_code, "COMPLETION_ATTEMPT_INACTIVE");

      // 3. Prior-Attempt repair_receipt_ref effect_pending fails closed via recordCompletionRecovery (status: needed),
      // even when the new authorized active Attempt also has an in-flight gateway_model_request.
      const prior = await setup();
      const priorToken = await api.mintJobCapabilityToken(prior.jobId);
      registered.add(prior.jobId);
      api.registerRuntimeHandler(prior.jobId, () => ({ completion_prepared: true }), ["mark_job_done"]);
      const pKey0 = randomUUID();
      const pRej = await app.inject({
        method: "POST", url: `/control/v1/jobs/${prior.jobId}/operations/mark_job_done`,
        payload: { summary: "x".repeat(8193) },
        headers: { authorization: `Bearer ${priorToken.token}`, "idempotency-key": pKey0, "x-deepsonar-proposal-revision": "0" },
      });
      assert.equal(pRej.statusCode, 422, pRej.body);
      const priorReceiptRef = completion.completionReceiptId(prior.jobId, pKey0);
      await effect(prior, "gateway:repair-prior-attempt", "gateway_model_request", "effect_pending", { repair_receipt_ref: priorReceiptRef });
      await sql.begin(async raw => {
        const db = raw as unknown as Db;
        await db`SELECT id FROM jobs WHERE id=${prior.jobId} FOR UPDATE`;
        await admitRepairGeneration(db, prior.jobId, priorReceiptRef, new Date(Date.now() + 3600_000).toISOString(), "resume-frozen");
        await attempts.markAttemptInterrupted(db, prior.jobId, "interrupted before successor attempt");
        await attempts.createAttempt(db, prior.jobId, { agent_cli: "claude-code" });
      });
      const [nextAttempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${prior.jobId} AND status='active'`;
      await sql`UPDATE job_attempt_effects SET status='effect_pending' WHERE attempt_id=${prior.attemptId} AND effect_id='gateway:repair-prior-attempt'`;
      await sql.begin(async raw => {
        const db = raw as unknown as Db;
        await db`SELECT id FROM jobs WHERE id=${prior.jobId} FOR UPDATE`;
        await attempts.beginEffect(db, String(nextAttempt.id), { effectId: "gateway:repair-current-inflight", kind: "gateway_model_request", intent: { repair_receipt_ref: priorReceiptRef } });
      });
      const pBlocked = await app.inject({
        method: "POST", url: `/control/v1/jobs/${prior.jobId}/operations/mark_job_done`,
        payload: { summary: "Done while prior attempt repair effect is still pending" },
        headers: { authorization: `Bearer ${priorToken.token}`, "idempotency-key": randomUUID(), "x-deepsonar-proposal-revision": "1" },
      });
      assert.equal(pBlocked.statusCode, 409, pBlocked.body);
      assert.equal(pBlocked.json().error_code, "REPAIR_USAGE_PENDING");
      assert.equal(pBlocked.json().retryable, false);
      const priorRecovery = await recovery.readCompletionRecovery(sql, prior.jobId, String(nextAttempt.id));
      assert.equal(priorRecovery?.status, "needed", "prior-Attempt repair_receipt_ref effect_pending must fail closed into needed recovery");
      const priorExecState = await readCompletionExecutionState(sql, prior.jobId);
      assert.equal(priorExecState?.blocker, "effects_require_reconciliation", "prior-Attempt pending repair request must report effects_require_reconciliation");

      // 4. Repair-window unknown usage alongside an active in-flight request still fails closed (repairUsageStatus === "unknown").
      const mixed = await setup();
      const mixedToken = await api.mintJobCapabilityToken(mixed.jobId);
      registered.add(mixed.jobId);
      api.registerRuntimeHandler(mixed.jobId, () => ({ completion_prepared: true }), ["mark_job_done"]);
      const mKey0 = randomUUID();
      const mRej = await app.inject({
        method: "POST", url: `/control/v1/jobs/${mixed.jobId}/operations/mark_job_done`,
        payload: { summary: "x".repeat(8193) },
        headers: { authorization: `Bearer ${mixedToken.token}`, "idempotency-key": mKey0, "x-deepsonar-proposal-revision": "0" },
      });
      assert.equal(mRej.statusCode, 422, mRej.body);
      const mixedReceiptRef = completion.completionReceiptId(mixed.jobId, mKey0);
      await effect(mixed, "gateway:repair-unknown", "gateway_model_request", "unknown", { repair_receipt_ref: mixedReceiptRef });
      await effect(mixed, "gateway:repair-inflight-2", "gateway_model_request", "effect_pending", { repair_receipt_ref: mixedReceiptRef });
      const mBlocked = await app.inject({
        method: "POST", url: `/control/v1/jobs/${mixed.jobId}/operations/mark_job_done`,
        payload: { summary: "Done with both unknown and inflight repair requests" },
        headers: { authorization: `Bearer ${mixedToken.token}`, "idempotency-key": randomUUID(), "x-deepsonar-proposal-revision": "1" },
      });
      assert.equal(mBlocked.statusCode, 409, mBlocked.body);
      assert.equal(mBlocked.json().error_code, "REPAIR_USAGE_PENDING");
      assert.equal(mBlocked.json().retryable, false);
      const mixedRecovery = await recovery.readCompletionRecovery(sql, mixed.jobId, mixed.attemptId);
      assert.equal(mixedRecovery?.status, "needed", "unknown repair usage alongside in-flight request must fail closed into needed recovery");
    });

    await t.test("#1749 platform completion blocker handoff keeps recovery pump alive, reconciles without auto-succeeding, admits frozen recovery, and enforces bounded stop", async () => {
      const { handoffJobToCompletionRecoveryWait } = await import("./completion-recovery-handoff.js");
      const { destroyAndSettleCompletionRecoveryHandoffRun } = await import("../../dispatcher-human-wait.js");
      const { readCompletionExecutionState } = await import("../platform-api/completion-state.js");
      const { requeueJob } = await import("../job-control/rerun.js");
      const { readRepairTokenBudget } = await import("../event-ingestion/repair-token-budget.js");
      const snapshots = await import("../role-runtime-snapshot/index.js");
      const { freezeJobRuntimeConfiguration } = await import("../../job-runtime-freeze.js");
      const { reapOnce } = await import("../../reaper.js");

      // 1. 业务 Job 持有正规冻结快照与沙箱资源绑定，存在未决未知效果，mark_job_done 返回 409 COMPLETION_EFFECT_UNKNOWN 后会话退出并移交平台阻塞等待态。
      const f = await setup();
      const resolvedSnapshot = await snapshots.freezeAgentSnapshotNetworkPolicy(
        sql,
        f.canvasId,
        await core.resolveAgentSnapshotForJob(sql, f.projectId, "audit"),
      );
      const { snapshotWithKnobs } = await freezeJobRuntimeConfiguration(
        sql,
        { projectId: f.projectId, type: "audit", timeoutSec: 3600 },
        resolvedSnapshot,
      );
      await sql`UPDATE jobs SET agent_snapshot_json=${sql.json(snapshotWithKnobs as never)} WHERE id=${f.jobId}`;

      const sandboxId = `sandbox-handoff-${randomUUID()}`;
      await sql.begin(async raw => {
        const db = raw as unknown as Db;
        await db`SELECT id FROM jobs WHERE id=${f.jobId} FOR UPDATE`;
        await db`UPDATE jobs SET sandbox_id=${sandboxId} WHERE id=${f.jobId}`;
        await attempts.updateAttemptResource(db, f.attemptId, { sandboxId, phase: "provisioned" });
        await attempts.beginEffect(db, f.attemptId, {
          effectId: "agent_run:1",
          kind: "agent_run",
          resourceIdentity: { job_id: f.jobId, attempt_id: f.attemptId, sandbox_id: sandboxId },
        });
      });
      const [boundAttempt] = await sql`SELECT sandbox_id, state_json FROM job_attempts WHERE id=${f.attemptId}`;
      assert.equal(boundAttempt.sandbox_id, sandboxId, "job_attempts.sandbox_id column must stay bound after beginEffect");
      assert.equal(boundAttempt.state_json?.sandbox_id, sandboxId, "job_attempts.state_json.sandbox_id must stay bound after beginEffect");
      await effect(f, "gateway:1", "gateway_model_request", "unknown");

      const token = await api.mintJobCapabilityToken(f.jobId);
      registered.add(f.jobId);
      api.registerRuntimeHandler(f.jobId, () => ({ completion_prepared: true }), ["mark_job_done"]);
      const doneKey = randomUUID();
      const refused = await app.inject({
        method: "POST",
        url: `/control/v1/jobs/${f.jobId}/operations/mark_job_done`,
        payload: { summary: "Business artifacts and findings already submitted." },
        headers: { authorization: `Bearer ${token.token}`, "idempotency-key": doneKey, "x-deepsonar-proposal-revision": "0" },
      });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json().error_code, "COMPLETION_EFFECT_UNKNOWN");
      const originalReceipt = await completion.readCompletionReceipt(sql, f.jobId, doneKey);
      assert.equal(originalReceipt?.status, "rejected");

      const handoff = await handoffJobToCompletionRecoveryWait(sql, {
        jobId: f.jobId,
        attemptId: f.attemptId,
        errorMessage: `PLATFORM_COMPLETION_BLOCKED: recovery_ref=${recovery.completionRecoveryIdentity(f.jobId, f.attemptId)}`,
      });
      assert.equal(handoff.handedOff, true);
      assert.equal((await readJob(f.jobId)).sandbox_id, sandboxId);
      assert.equal((await sql`SELECT sandbox_id FROM job_attempts WHERE id=${f.attemptId}`)[0].sandbox_id, sandboxId);
      assert.equal(await recovery.hasActiveCompletionRecoveryHandoff(sql, f.jobId, f.attemptId), true);

      let destroyedSandbox: string | null = null;
      const cleaned = await destroyAndSettleCompletionRecoveryHandoffRun(sql, {
        destroy: async ({ sandboxId: id }) => { destroyedSandbox = id; },
      }, { jobId: f.jobId, attemptId: f.attemptId, sandboxId });
      assert.equal(cleaned, true);
      assert.equal(destroyedSandbox, sandboxId);

      // 核对移交后持久态：waiting_human（无人工请求/无 human 事件）、Attempt 保持 active、agent_run 结清、未知效果保持 unknown。
      const afterHandoffJob = await readJob(f.jobId);
      assert.equal(afterHandoffJob.status, "waiting_human");
      assert.match(String(afterHandoffJob.error), /^PLATFORM_COMPLETION_BLOCKED:/);
      assert.doesNotMatch(String(afterHandoffJob.error), /AGENT_COMPLETION_UNOBSERVED/);
      assert.equal(afterHandoffJob.sandbox_id, null);
      assert.equal(afterHandoffJob.lease_expires_at, null);
      assert.equal((await sql`SELECT count(*)::int AS n FROM events WHERE job_id=${f.jobId} AND type='human'`)[0].n, 0);
      assert.equal((await sql`SELECT count(*)::int AS n FROM human_requests WHERE job_id=${f.jobId}`)[0].n, 0);
      assert.equal((await sql`SELECT status FROM job_attempts WHERE id=${f.attemptId}`)[0].status, "active");
      const effectsAfterCleanup = await sql`SELECT effect_id,status FROM job_attempt_effects WHERE attempt_id=${f.attemptId} ORDER BY effect_id`;
      assert.deepEqual(effectsAfterCleanup.map(r => ({ id: r.effect_id, status: r.status })), [
        { id: "agent_run:1", status: "settled" },
        { id: "gateway:1", status: "unknown" },
      ]);
      const stateWhileBlocked = await readCompletionExecutionState(sql, f.jobId);
      assert.equal(stateWhileBlocked?.blocker, "effects_require_reconciliation");
      assert.deepEqual(stateWhileBlocked?.allowed_actions, ["reconcile_effects"]);
      assert.equal(stateWhileBlocked?.accepted_terminal, null);

      // 2. 恢复泵不把移交态提前关闭为 RECOVERY_ORIGINAL_EXECUTION_CLOSED，并正常唤醒定向恢复 Hub。
      const firstPump = await pump(f);
      assert.equal(firstPump.woken, 1, "handoff waiting Job must wake directed recovery Hub instead of closing as RECOVERY_ORIGINAL_EXECUTION_CLOSED");
      const firstRecovery = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      assert.equal(firstRecovery.status, "needed");
      assert.notEqual(firstRecovery.code, "RECOVERY_ORIGINAL_EXECUTION_CLOSED");
      const pendingHub = await hubFor(f);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, pendingHub), f.jobId);

      // 3. 补齐权威已结算账本 -> 恢复泵退休旧 pending Hub 并唤醒新定向 Hub -> 执行 reconcile_effects（不自动 succeeded）。
      await ledger(f, "gateway:1", "settled");
      const secondPump = await pump(f);
      assert.equal(secondPump.woken, 1);
      const refreshedRecovery = (await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))!;
      const { hub, post } = await runHub(f);
      const decision = decisionFor(refreshedRecovery, "reconcile_effects");
      const recKey = randomUUID();
      const accepted = await post({ recovery: decision }, recKey);
      assert.equal(accepted.statusCode, 200, accepted.body);
      await finalApply(String(hub.id), decision, recKey);

      const [reconciledEffect] = await sql`SELECT status,settlement_json FROM job_attempt_effects WHERE attempt_id=${f.attemptId} AND effect_id='gateway:1'`;
      assert.equal(reconciledEffect.status, "settled");
      assert.equal(reconciledEffect.settlement_json.reconciled_by, "completion-recovery");
      assert.equal((await readJob(f.jobId)).status, "waiting_human", "reconcile must never auto-transition target Job to succeeded");
      assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "awaiting_completion");
      // 原负回执保持不可变。
      assert.deepEqual(await completion.readCompletionReceipt(sql, f.jobId, doneKey), originalReceipt);
      // 对账完成后执行态暴露显式恢复准入（request_recovery），且绝不误标为人工请求。
      const stateAfterReconcile = await readCompletionExecutionState(sql, f.jobId);
      assert.equal(stateAfterReconcile?.accepted_terminal, null);
      assert.equal(stateAfterReconcile?.human_wait_kind, null);
      assert.ok(stateAfterReconcile?.allowed_actions.includes("request_recovery"));

      // 4. 实际调用冻结快照恢复入口（resume-frozen）：成功入队新执行代际、前一轮 Attempt 正确结束、历史回执与累计额度全部保留。
      const budgetBeforeRequeue = await readRepairTokenBudget(sql, f.jobId);
      assert.ok(budgetBeforeRequeue, "rejected completion must retain repair token budget before explicit recovery");
      assert.equal(budgetBeforeRequeue.usage_status, "known");
      const resumed = await requeueJob(f.jobId, "resume-frozen");
      assert.equal(resumed.kind, "ok", `requeueJob(resume-frozen) must succeed after reconciliation: ${JSON.stringify(resumed)}`);
      assert.equal(resumed.from_status, "waiting_human");
      assert.equal(resumed.snapshot_refreshed, false);
      const resumedJob = await readJob(f.jobId);
      assert.equal(resumedJob.status, "pending");
      assert.equal(resumedJob.error, null);
      assert.equal(resumedJob.sandbox_id, null);
      assert.equal(resumedJob.lease_expires_at, null);
      assert.equal(controlInputDigest(resumedJob.agent_snapshot_json), controlInputDigest(snapshotWithKnobs));
      const [prevAttempt] = await sql`SELECT status, phase, finished_at FROM job_attempts WHERE id=${f.attemptId}`;
      assert.equal(prevAttempt.status, "interrupted");
      assert.equal(prevAttempt.phase, "interrupted");
      assert.ok(prevAttempt.finished_at);
      const [revokedCap] = await sql`SELECT revoked_at FROM job_capability_tokens WHERE id=${token.id}`;
      assert.ok(revokedCap?.revoked_at, "old runtime capability token must remain revoked");
      assert.deepEqual(await completion.readCompletionReceipt(sql, f.jobId, doneKey), originalReceipt, "historical negative receipt must stay immutable after requeue");
      const budgetAfterRequeue = await readRepairTokenBudget(sql, f.jobId);
      assert.equal(budgetAfterRequeue?.receipt_ref, budgetBeforeRequeue.receipt_ref);
      assert.equal(budgetAfterRequeue?.limit_tokens, budgetBeforeRequeue.limit_tokens);
      assert.equal(budgetAfterRequeue?.known_tokens, budgetBeforeRequeue.known_tokens);
      assert.ok(budgetAfterRequeue?.generation_ref, "explicit recovery must admit a #903 repair_generation");
      assert.ok(budgetAfterRequeue?.deadline, "original frozen deadline must be preserved on repair_generation");
      assert.ok(Math.abs(Date.parse(budgetAfterRequeue.deadline) - Date.parse(firstRecovery.deadline)) <= 1000);
      const [genEvent] = await sql`SELECT payload_json FROM events WHERE job_id=${f.jobId}
        AND type='control_receipt' AND payload_json->>'subtype'='repair_generation' ORDER BY job_seq DESC LIMIT 1`;
      assert.equal(genEvent?.payload_json?.mode, "resume-frozen");
      assert.equal(genEvent?.payload_json?.supersedes_attempt_id, f.attemptId);
      assert.equal(genEvent?.payload_json?.target_attempt_no, 2);
      assert.equal(genEvent?.payload_json?.root_receipt_ref, budgetBeforeRequeue.receipt_ref);
      assert.equal((await sql`SELECT count(*)::int AS n FROM events WHERE job_id=${f.jobId}
        AND type='control_receipt' AND payload_json->>'operation'='gateway_request_budget'`)[0].n, 1);
      const stateAfterRequeue = await readCompletionExecutionState(sql, f.jobId);
      assert.equal(stateAfterRequeue?.status, "pending");
      assert.equal(stateAfterRequeue?.next_proposal_revision, 1);
      assert.equal(stateAfterRequeue?.remaining_attempts, stateAfterReconcile?.remaining_attempts);
      // 原 Attempt 已由新代际接替后，恢复泵正常关闭旧 Attempt 的 completion_recovery。
      await pump(f);
      assert.equal((await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId))?.status, "closed");

      // 5. 平台移交等待态在到达原冻结 deadline 时，reapOnce 必须有界停止（不会因 waiting_human 永久挂死）。
      const expiredHandoff = await setup();
      await effect(expiredHandoff, "gateway:1", "gateway_model_request", "unknown");
      const expiredState = await observe(expiredHandoff);
      const expiredHanded = await handoffJobToCompletionRecoveryWait(sql, {
        jobId: expiredHandoff.jobId,
        attemptId: expiredHandoff.attemptId,
        errorMessage: "PLATFORM_COMPLETION_BLOCKED: deadline bound fixture",
      });
      assert.equal(expiredHanded.handedOff, true);
      await sql`UPDATE jobs SET lease_expires_at=NULL WHERE id=${expiredHandoff.jobId}`;
      await sql`UPDATE projects SET config_json='{"rules":{"hubEnabled":false}}' WHERE id=${expiredHandoff.projectId}`;
      const [expiredRoot] = await sql`SELECT id::text AS id FROM events WHERE job_id=${expiredHandoff.jobId}
        AND event_id=${recovery.completionRecoveryIdentity(expiredHandoff.jobId, expiredHandoff.attemptId)}`;
      assert.ok(expiredRoot?.id);
      const clock = t.mock.method(Date, "now", () => Date.parse(expiredState.deadline) + 1);
      try {
        // 显式传入游标定位至本子用例恢复根，避免隔离库前序子用例 >32 个恢复根占满单页扫描预算。
        const reaped = await reapOnce(String(BigInt(expiredRoot.id) - 1n));
        assert.equal(reaped.recoveryStops, 1, "expired handoff wait must be stopped boundedly by recovery pump");
      } finally {
        clock.mock.restore();
      }
      assert.equal((await readJob(expiredHandoff.jobId)).status, "failed");
      assert.equal((await readJob(expiredHandoff.jobId)).error, "platform_recovery_deadline");
      assert.equal((await sql`SELECT status FROM job_attempts WHERE id=${expiredHandoff.attemptId}`)[0].status, "failed");
      assert.equal((await recovery.readCompletionRecovery(sql, expiredHandoff.jobId, expiredHandoff.attemptId))?.status, "closed");
    });

    await t.test("#1753 recovery Hub hubGate and foreignEffect exempt active running gateway_model_request while blocking cancelled/exited/non-exempt effects", async () => {
      const f = await setup();
      await effect(f);
      await ledger(f);
      const state = await observe(f);
      assert.equal(await queue(f), true);
      const { hub, post } = await runHub(f);
      const [hubAttempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${hub.id} AND status='active'`;
      // 运行中的恢复 Hub 自身存在活动在途 gateway_model_request（effect_pending）时，hubGate 不得误判为 recovery_inactive
      await sql.begin(tx => attempts.beginEffect(tx as unknown as Db, String(hubAttempt.id), {
        effectId: "gateway:hub-inflight", kind: "gateway_model_request",
      }));
      const decision = decisionFor(state);
      const validated = await recovery.validateCompletionRecoveryDecision(sql, hub, decision);
      assert.equal(validated.grant.recovery_ref, state.recovery_ref);
      const accepted = await post({ recovery: decision }, randomUUID());
      assert.equal(accepted.statusCode, 200, accepted.body);

      // 反例 1：非豁免效果（provision / shared_asset_deliver）在同画布上仍阻塞 hubGate
      for (const kind of ["provision", "shared_asset_deliver"] as const) {
        await sql.begin(tx => attempts.beginEffect(tx as unknown as Db, String(hubAttempt.id), {
          effectId: `hub-blocker:${kind}`, kind,
        }));
        await assert.rejects(
          recovery.validateCompletionRecoveryDecision(sql, hub, decision),
          assertCode("recovery_inactive"),
          `${kind} effect_pending must still block recovery hubGate`,
        );
        await sql`DELETE FROM job_attempt_effects WHERE attempt_id=${hubAttempt.id} AND effect_id=${`hub-blocker:${kind}`}`;
      }

      // 反例 2：同画布已失败兄弟 Job 遗留 effect_pending 的 gateway_model_request 仍阻塞 triggerCompletionRecovery 与 hubGate
      const f2 = await setup();
      await effect(f2);
      await observe(f2);
      const exitedPeer = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${exitedPeer},${f2.projectId},${f2.canvasId},'audit','running','{}')`;
      const peerAttempt = await sql.begin(tx => attempts.createAttempt(tx as unknown as Db, exitedPeer));
      await sql.begin(tx => attempts.beginEffect(tx as unknown as Db, String(peerAttempt.id), {
        effectId: "gateway:exited-peer", kind: "gateway_model_request",
      }));
      await sql`UPDATE jobs SET status='failed' WHERE id=${exitedPeer}`;
      assert.equal(await queue(f2), false, "exited sibling Job pending gateway_model_request must block triggerCompletionRecovery");
    });

    await t.test("#1771 completion_recovery handoff breaks waiting_evidence and ordinary pending Hub deadlocks while keeping real human-wait and started-Hub gates", async () => {
      const { handoffJobToCompletionRecoveryWait } = await import("./completion-recovery-handoff.js");
      const { reapOnce } = await import("../../reaper.js");

      // 1) 主死锁解除：画布存在多个 pending + verify_job_id IS NULL + eligibility='waiting_evidence' 验证轮，
      // 目标 test job 因未知 shared_asset_deliver 移交到 handoff waiting_human 后：
      // 恢复泵必须能唤醒定向恢复 Hub（且不误设 auto_stopped、不改写验证轮），Dispatcher 认领校验放行该定向恢复 Hub，
      // 并在到达 deadline 时有界停止目标、未知效果保持 unknown。
      const f1 = await setup();
      await effect(f1, "shared_asset_deliver:1", "shared_asset_deliver", "unknown");
      const state1 = await observe(f1);
      const handed1 = await handoffJobToCompletionRecoveryWait(sql, {
        jobId: f1.jobId,
        attemptId: f1.attemptId,
        errorMessage: "PLATFORM_COMPLETION_BLOCKED: shared_asset_deliver unknown",
      });
      assert.equal(handed1.handedOff, true);
      await sql`UPDATE jobs SET lease_expires_at=NULL WHERE id=${f1.jobId}`;
      const finding1 = randomUUID();
      await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title,severity,summary,raw_json)
        VALUES(${finding1},${f1.projectId},${f1.jobId},${finding1},'Waiting evidence finding','high','Needs verify rework','{}')`;
      await sql`INSERT INTO finding_verification_rounds(finding_id,attempt,status,requirements_json)
        VALUES(${finding1},1,'pending','{"eligibility":"waiting_evidence"}')`;

      const pumped1 = await pump(f1);
      assert.equal(pumped1.woken, 1, "handoff target with passive waiting_evidence rounds must wake directed recovery Hub");
      const [canvasAfterWake] = await sql`SELECT target_json->'convergence' AS c FROM canvases WHERE id=${f1.canvasId}`;
      assert.notEqual(canvasAfterWake?.c?.auto_stopped, true, "directed recovery wake must not trigger stopHubForUnclosedVerify");
      const [roundStillPending] = await sql`SELECT status,verify_job_id FROM finding_verification_rounds WHERE finding_id=${finding1}`;
      assert.equal(roundStillPending?.status, "pending");
      assert.equal(roundStillPending?.verify_job_id, null);

      const directedHub1 = await hubFor(f1);
      assert.equal(
        await recovery.pendingCompletionRecoveryClaimTarget(sql, directedHub1),
        f1.jobId,
        "directed recovery Hub must remain claimable despite passive waiting_evidence rounds",
      );

      // 到期后，reapOnce 必须退休过期的 pending 定向恢复 Hub 并将移交等待态有界停止为 failed（未知效果保持 unknown）。
      await sql`UPDATE projects SET config_json='{"rules":{"hubEnabled":false}}' WHERE id=${f1.projectId}`;
      const [root1] = await sql`SELECT id::text AS id FROM events WHERE job_id=${f1.jobId}
        AND event_id=${recovery.completionRecoveryIdentity(f1.jobId, f1.attemptId)}`;
      const clock1 = t.mock.method(Date, "now", () => Date.parse(state1.deadline) + 1);
      try {
        const reaped1 = await reapOnce(String(BigInt(root1.id) - 1n));
        assert.equal(reaped1.recoveryStops, 1, "expired handoff target with waiting_evidence rounds must stop boundedly");
      } finally {
        clock1.mock.restore();
      }
      assert.equal((await readJob(f1.jobId)).status, "failed");
      assert.equal((await readJob(f1.jobId)).error, "platform_recovery_deadline");
      assert.equal((await readJob(String(directedHub1.id))).status, "cancelled");
      assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f1.attemptId} AND effect_id='shared_asset_deliver:1'`)[0].status, "unknown");
      assert.equal((await recovery.readCompletionRecovery(sql, f1.jobId, f1.attemptId))?.status, "closed");

      // 2) 叠加死锁解除：移交等待态 + 普通 pending Hub（如 manual_run_hub_now）排队。
      // 期限内不重复插第二个 Hub、不取消普通 Hub；到期后目标有界停止、普通 Hub 仍保持 pending 可被调度。
      const f2 = await setup();
      await effect(f2, "shared_asset_deliver:2", "shared_asset_deliver", "unknown");
      const state2 = await observe(f2);
      assert.equal((await handoffJobToCompletionRecoveryWait(sql, {
        jobId: f2.jobId,
        attemptId: f2.attemptId,
        errorMessage: "PLATFORM_COMPLETION_BLOCKED: ordinary pending hub fixture",
      })).handedOff, true);
      await sql`UPDATE jobs SET lease_expires_at=NULL WHERE id=${f2.jobId}`;
      const ordinaryHubId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,payload_json,agent_snapshot_json)
        VALUES(${ordinaryHubId},${f2.projectId},${f2.canvasId},'hub_reason','pending',
          '{"trigger":{"kind":"manual_run_hub_now"}}',${sql.json(hubSnapshot as never)})`;

      // 期限内：既不重复唤醒第二个 Hub，也不取消普通 Hub
      const livePump2 = await pump(f2);
      assert.equal(livePump2.woken, 0);
      assert.equal((await readJob(ordinaryHubId)).status, "pending");

      // 对照：若该普通 Hub 已开始运行，即使过 deadline 也保留其所有权不停止目标
      await sql`UPDATE jobs SET status='running' WHERE id=${ordinaryHubId}`;
      let startedHubStops = 0;
      const clockStarted = t.mock.method(Date, "now", () => Date.parse(state2.deadline) + 1);
      try {
        await pump(f2, async () => { startedHubStops += 1; return null; });
        assert.equal(startedHubStops, 0, "started Hub must retain ownership even after deadline");
      } finally {
        clockStarted.mock.restore();
      }
      await sql`UPDATE jobs SET status='pending' WHERE id=${ordinaryHubId}`;

      // 普通 Hub 仍处于未启动 pending 且目标过 deadline：reapOnce 按期停止目标，普通 Hub 保持 pending 不被取消
      await sql`UPDATE projects SET config_json='{"rules":{"hubEnabled":false}}' WHERE id=${f2.projectId}`;
      const [root2] = await sql`SELECT id::text AS id FROM events WHERE job_id=${f2.jobId}
        AND event_id=${recovery.completionRecoveryIdentity(f2.jobId, f2.attemptId)}`;
      const clock2 = t.mock.method(Date, "now", () => Date.parse(state2.deadline) + 1);
      try {
        const reaped2 = await reapOnce(String(BigInt(root2.id) - 1n));
        assert.equal(reaped2.recoveryStops, 1, "expired handoff target with ordinary pending Hub must stop boundedly");
      } finally {
        clock2.mock.restore();
      }
      assert.equal((await readJob(f2.jobId)).status, "failed");
      assert.equal((await readJob(f2.jobId)).error, "platform_recovery_deadline");
      assert.equal((await readJob(ordinaryHubId)).status, "pending", "ordinary pending Hub must stay pending and unblock after target stops");
      assert.equal((await sql`SELECT status FROM job_attempt_effects WHERE attempt_id=${f2.attemptId} AND effect_id='shared_asset_deliver:2'`)[0].status, "unknown");

      // 3) 安全红线反例：同画布另有真实人工等待 Job B 时，不得唤醒定向恢复 Hub，也不得放行定向恢复 Hub 认领
      const f3 = await setup();
      await effect(f3, "shared_asset_deliver:3", "shared_asset_deliver", "unknown");
      await observe(f3);
      assert.equal((await handoffJobToCompletionRecoveryWait(sql, {
        jobId: f3.jobId,
        attemptId: f3.attemptId,
        errorMessage: "PLATFORM_COMPLETION_BLOCKED: sibling human wait redline",
      })).handedOff, true);
      await sql`UPDATE jobs SET lease_expires_at=NULL WHERE id=${f3.jobId}`;
      const humanSiblingId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${humanSiblingId},${f3.projectId},${f3.canvasId},'audit','waiting_human','{}')`;
      assert.equal((await pump(f3)).woken, 0, "real waiting_human sibling must block directed recovery Hub wake");
      // 即使提前已有 pending 定向恢复 Hub，在出现真实人工等待兄弟后认领校验也必须拒绝
      await sql`UPDATE jobs SET status='succeeded' WHERE id=${humanSiblingId}`;
      assert.equal((await pump(f3)).woken, 1, "directed recovery Hub wakes once real waiting_human sibling finishes");
      const pendingDirected3 = await hubFor(f3);
      assert.equal(await recovery.pendingCompletionRecoveryClaimTarget(sql, pendingDirected3), f3.jobId);
      const humanSibling2Id = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${humanSibling2Id},${f3.projectId},${f3.canvasId},'audit','waiting_human','{}')`;
      assert.equal(
        await recovery.pendingCompletionRecoveryClaimTarget(sql, pendingDirected3),
        null,
        "real waiting_human sibling must block directed recovery Hub claim",
      );
    });

    await t.test("#2197 定向恢复决策失效后只能用新版本重提，重读旧回执不能恢复旧事件", async () => {
      const { computeHubDecisionRevision } = await import("../hub-orchestration/decision-revision.js");
      const f = await setup();
      await effect(f, "shared_asset_deliver:2197", "shared_asset_deliver", "unknown");
      await observe(f);
      assert.equal(await queue(f), true);
      const { hub, post } = await runHub(f);
      const id = String(hub.id);
      const state = await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId);
      assert.ok(state);
      const staleKey = randomUUID();
      const proposal = { recovery: decisionFor(state, "reconcile_effects"), expected_revision: await computeHubDecisionRevision(sql, f.canvasId, id) };
      const saved = await post(proposal, staleKey);
      assert.equal(saved.statusCode, 200, saved.body);
      await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,verification_status) VALUES(${f.canvasId},'fact','外部记录','unverified')`;
      const rejected = await completion.recordCompletionProposal({
        db: sql, jobId: id, projectId: f.projectId, snapshotDigest: controlInputDigest(hub.agent_snapshot_json),
        key: randomUUID(), revision: 0, rawInput: { summary: "核对本轮恢复决定。" },
        prepare: async () => ({ statusCode: 200, body: { completion_prepared: true, hub_event_id: staleKey, expected_revision: proposal.expected_revision } }),
      });
      assert.equal(rejected.body.error_code, "hub_decision_revision_conflict");
      assert.doesNotMatch(JSON.stringify(rejected.body.repair), /operations\/graph_query/);
      const revised = { ...proposal, expected_revision: await computeHubDecisionRevision(sql, f.canvasId, id) };
      const accepted = await post(revised);
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.deepEqual((await post(proposal, staleKey)).json(), saved.json());
      assert.equal((await post(revised)).json().error_code, "PLAN_DECISION_ALREADY_ACCEPTED");
      await assert.rejects(core.ingestEvent(id, { v: 1, type: "hub_decision", event_id: staleKey, payload: proposal }), /已失效/);
    });

    await t.test("#1782 directed recovery Hub with expected_revision preserves settlement_digest and settles hub_decision + done", async () => {
      const { computeHubDecisionRevision } = await import("../hub-orchestration/decision-revision.js");
      const { parseHubDecisionPayload } = await import("../../graph.js");
      const { buildDeferredSemanticTerminalEvents } = await import("../../executor-real.js");
      const { planSettlementDigest } = await import("../event-ingestion/control-receipt.js");
      const { readPlanReceipt } = await import("../platform-api/plan-receipt.js");
      const f = await setup();
      await effect(f, "shared_asset_deliver:1782", "shared_asset_deliver", "unknown");
      await observe(f);
      assert.equal(await queue(f), true);
      const { hub, token, post } = await runHub(f);
      const hubId = String(hub.id);
      const [hubAttempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${hubId} AND status='active'`;
      assert.ok(hubAttempt);
      const state = await recovery.readCompletionRecovery(sql, f.jobId, f.attemptId);
      assert.ok(state);
      const liveRev = await computeHubDecisionRevision(sql as never, f.canvasId, hubId);
      const decisionPayload = { recovery: decisionFor(state, "reconcile_effects"), expected_revision: liveRev };
      const hubKey = randomUUID();
      const doneKey = randomUUID();

      // 1) 提交带顶层 expected_revision 的恢复决策（不使用 payload_file）与独立幂等键的 mark_job_done
      const hubResp = await post(decisionPayload, hubKey);
      assert.equal(hubResp.statusCode, 200, hubResp.body);
      assert.equal(hubResp.json().accepted, true);
      assert.equal(hubResp.json().receipt_status, "persisted_deferred");

      const doneSummary = "Directed recovery Hub submitted reconcile_effects with expected_revision.";
      const doneResp = await app.inject({
        method: "POST",
        url: `/control/v1/jobs/${hubId}/operations/mark_job_done`,
        headers: {
          authorization: `Bearer ${token.token}`,
          "idempotency-key": doneKey,
          "x-deepsonar-proposal-revision": "0",
          "content-type": "application/json",
        },
        payload: JSON.stringify({ summary: doneSummary }),
      });
      assert.equal(doneResp.statusCode, 200, doneResp.body);
      assert.equal(doneResp.json().accepted, true);
      assert.equal(doneResp.json().receipt_status, "persisted_deferred");

      // 2) 由真实执行器构造延迟终态事件，校验 hub_decision 摘要与已受理回执完全一致
      const storedReceipt = await readPlanReceipt(sql, hubId, hubKey);
      assert.ok(storedReceipt);
      const parsedDecision = parseHubDecisionPayload(decisionPayload);
      const deferredEvents = buildDeferredSemanticTerminalEvents({
        state: {
          hub: { eventId: hubKey, payload: decisionPayload },
          done: { eventId: completion.completionDoneEventId(hubId, doneKey), summary: doneSummary },
          human: null,
        },
        isHub: true,
        isVerify: false,
        hubDecision: parsedDecision,
        maxIntentsPerDecision: 10,
        factCount: 0,
        findingCount: 0,
      });
      assert.deepEqual(deferredEvents.map(event => event.type), ["hub_decision", "done"]);
      assert.equal((deferredEvents[0]!.payload as Record<string, unknown>).expected_revision, liveRev);
      assert.equal(
        planSettlementDigest("submit_hub_decision", deferredEvents[0]!.payload),
        storedReceipt.settlement_digest,
      );

      // 3) 负例：篡改 expected_revision 仍被入库摘要校验拒绝，不落事件
      await assert.rejects(
        () => core.ingestEventBundle(hubId, [
          { v: 1, event_id: hubKey, type: "hub_decision", payload: { recovery: decisionPayload.recovery, expected_revision: "hrev:0000000000000000" } },
          deferredEvents[1]!,
        ]),
        (error: unknown) => error instanceof ControlInputError && /different accepted control proposal/.test(error.message),
      );

      // 4) 正例：真实终态事件包整包原子入库成功，hub_decision 与 done 均落地且 Hub 收口成功
      await core.ingestEventBundle(hubId, deferredEvents);
      const committedTypes = (await sql`SELECT type FROM events WHERE job_id=${hubId} AND type IN ('hub_decision','done') ORDER BY job_seq ASC`)
        .map(row => String(row.type));
      assert.deepEqual(committedTypes, ["hub_decision", "done"]);
      assert.equal((await readJob(hubId)).status, "succeeded");
      assert.equal((await sql`SELECT status FROM job_attempts WHERE id=${hubAttempt.id}`)[0]!.status, "succeeded");
    });
  } finally {
    // Every failure path (including CREATE/import/migrate/assertion failures) releases all acquired handles.
    try { await cleanupRuntime?.(); }
    finally {
      try { await database?.end({ timeout: 5 }); }
      finally {
        try { if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); }
        finally { await admin.end({ timeout: 5 }); }
      }
    }
  }
});
