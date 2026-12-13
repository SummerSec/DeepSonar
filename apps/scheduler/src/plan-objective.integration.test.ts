import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import postgres from "postgres";
import { PlanAuditRecordV2, SubmitPlanPayload } from "@deepsonar/shared-types";
import type { MigrationConnection } from "./migration-runner.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import { taskInputSha256 } from "./domains/plan-protocol/task-input.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
const V084_COMMIT = "300d46be31b05a979b8b271752012478292e690e";
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const objective = (expected_revision: string | null, goal = "Collect and verify the scoped execution evidence") => ({
  expected_revision,
  goal,
  completion: {
    mode: "all_tasks" as const,
    description: "Every planned task must have a retained output",
    required_outputs: [],
  },
  budget: {
    max_tasks: 8,
    max_rounds: 4,
    max_no_progress_rounds: 2,
    max_parallel_tasks: 1,
  },
});

if (!testDatabaseUrl) {
  test("Plan objective HTTP CAS integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("PATCH /tasks/:canvasId persists objective revisions and rejects stale concurrent input", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_plan_objective_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    await admin.unsafe(`CREATE DATABASE "${databaseName}"`);

    // #1589: bootstrap from real v0.8.4 (schema 90) with a legacy pre-v91 plan_objective
    // (missing origin / require_operator_attestation), rebuild to v91, then verify HTTP & Control API.
    const legacyProjectId = randomUUID();
    const legacyCanvasId = randomUUID();
    const legacyRootId = randomUUID();
    const legacyHubId = randomUUID();
    const legacyObjectiveId = randomUUID();
    const legacyBaseTarget = { content: "v0.8.4 attested scope", network_policy: { allow_egress: false } };
    const legacyObjective = {
      v: 1 as const,
      objective_id: legacyObjectiveId,
      revision: "1",
      goal: "Collect v0.8.4 evidence and keep strict operator attestation",
      completion: { mode: "all_tasks" as const, description: "Operator must attest every legacy task", required_outputs: [] as string[] },
      budget: { max_tasks: 4, max_rounds: 4, max_no_progress_rounds: 2, max_parallel_tasks: 1 },
      input_sha256: taskInputSha256("Legacy v0.8.4 task", legacyBaseTarget),
      status: "completed" as const,
      updated_at: "2026-12-13T00:00:00.000Z",
    };
    const legacySubmission = SubmitPlanPayload.parse({
      plan: {
        v: 2,
        objective_id: legacyObjectiveId,
        objective_revision: "1",
        route_revision: "1",
        goal: legacyObjective.goal,
        assumptions: [],
        tasks: [{
          id: "collect",
          title: "Collect v0.8.4 output",
          role: "explore",
          description: "Execute bounded v0.8.4 collection step",
          prompt: "Read only the authorized v0.8.4 Canvas scope and retain verifiable output.",
          from: [legacyRootId],
          depends_on: [],
          inputs: [],
          expected_outputs: ["v0.8.4 output"],
        }],
        completion: legacyObjective.completion,
        budget: legacyObjective.budget,
        open_questions: [],
      },
      revision: {
        v: 2,
        kind: "execution_route",
        plan_job_id: legacyHubId,
        objective_id: legacyObjectiveId,
        expected_objective_revision: "1",
        expected_route_revision: "0",
        expected_plan_sha256: null,
        rationale: "Seed legacy v0.8.4 execution route",
      },
    });
    const legacyPlanAudit = PlanAuditRecordV2.parse({
      v: 2,
      source: "submit_plan",
      raw: legacySubmission.plan,
      trimmed: legacySubmission.plan,
      trim_reasons: [],
      result: null,
      termination_reason: null,
      updated_at: "2026-12-13T00:00:00.000Z",
    });
    const legacyTarget = {
      ...legacyBaseTarget,
      plan_objective: legacyObjective,
      plan_execution: {
        v: 1,
        objective_id: legacyObjectiveId,
        objective_revision: "1",
        plan_job_id: legacyHubId,
        route_revision: "1",
        lifetime_tasks_dispatched: 1,
        lifetime_rounds: 1,
        no_progress_rounds: 0,
        last_progress_at: "2026-12-13T00:00:00.000Z",
        stop_reason: "complete",
        stopped_at: "2026-12-13T00:00:00.000Z",
      },
    };
    const v084SchemaSql = execFileSync("git", ["show", `${V084_COMMIT}:database/schema.sql`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    const legacyDb = postgres(targetUrl.toString(), { max: 1 });
    try {
      await legacyDb.unsafe(v084SchemaSql);
      const [metaBefore] = await legacyDb`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(metaBefore?.version), 90);
      await legacyDb`INSERT INTO projects (id, name, config_json)
        VALUES (${legacyProjectId}, 'v0.8.4-upgrade-http', ${legacyDb.json({ rules: { hubEnabled: false } })})`;
      await legacyDb`INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${legacyCanvasId}, ${legacyProjectId}, 'Legacy v0.8.4 task', ${legacyDb.json(legacyTarget as never)})`;
      await legacyDb`INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
        VALUES (${legacyRootId}, ${legacyCanvasId}, 'root', 'Legacy v0.8.4 task', 'active', ${legacyDb.json({ target: legacyTarget } as never)})`;
      await legacyDb`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${legacyHubId}, ${legacyProjectId}, ${legacyCanvasId}, 'hub_reason', 'succeeded',
          ${legacyDb.json({ name: "hub_reason", role_kind: "hub" })},
          ${legacyDb.json({
            plan_protocol: legacyPlanAudit,
            plan_input_sha256: legacyObjective.input_sha256,
          } as never)})`;
      await legacyDb`INSERT INTO events (job_id, event_id, job_seq, type, payload_json)
        VALUES (${legacyHubId}, ${randomUUID()}, 1, 'plan', ${legacyDb.json(legacySubmission as never)})`;
      await legacyDb`INSERT INTO audit_logs (project_id, actor_type, actor_id, action, resource_type, resource_id, after_json, result)
        VALUES (${legacyProjectId}, 'user', 'v084-operator', 'task.plan_objective.update', 'canvas', ${legacyCanvasId},
          ${legacyDb.json({ plan_objective: legacyObjective } as never)}, 'ok')`;
      const rebuilt = await rebuildSchemaOnReservedSession(
        () => legacyDb.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
        { mode: "apply", dump: false, terminateScheduler: false },
      );
      assert.equal(rebuilt.applied, true);
      assert.equal(rebuilt.plan.currentVersion, 90);
      assert.equal(rebuilt.plan.targetVersion, SCHEMA_VERSION);
    } finally {
      await legacyDb.end();
    }

    process.env.DATABASE_URL = targetUrl.toString();
    process.env.AGENT_MODE = "fake";
    process.env.DEEPSONAR_AUTH_REQUIRED = "true";
    process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);

    const Fastify = (await import("fastify")).default;
    const websocket = (await import("@fastify/websocket")).default;
    const { migrate, sql } = await import("./db.js");
    const { registerRoutes } = await import("./routes.js");
    const { generateToken } = await import("./auth.js");
    const api = await import("./domains/platform-api/index.js");
    const { executeGraphQuery } = await import("./graph-query.js");
    const { preflightDeferredSemanticEvent, ingestEvent } = await import("./core.js");
    const { ControlInputError } = await import("./control-input.js");
    const { createAttempt } = await import("./domains/job-attempt/application.js");
    await migrate();
    const app = Fastify({ logger: false });
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const probeHubId = randomUUID();
    try {
      const writer = generateToken(), reader = generateToken();
      await sql`INSERT INTO api_tokens(name,token_prefix,token_hash,scopes) VALUES
        ('objective writer',${writer.prefix},${writer.hash},${["tasks:write", "tasks:read"]}),
        ('objective reader',${reader.prefix},${reader.hash},${["tasks:read"]})`;
      const headers = { authorization: `Bearer ${writer.plaintext}` };

      // Verify upgraded v0.8.4 legacy objective through real HTTP & Control API before fresh tests.
      const legacyDetail = await app.inject({ method: "GET", url: `/canvases/${legacyCanvasId}`, headers });
      assert.equal(legacyDetail.statusCode, 200, legacyDetail.payload);
      assert.equal(legacyDetail.json().canvas.target_json.plan_objective.objective_id, legacyObjectiveId);
      assert.equal(legacyDetail.json().canvas.target_json.plan_objective.revision, "1");
      assert.equal(legacyDetail.json().canvas.target_json.plan_objective.origin, "user");
      assert.equal(legacyDetail.json().canvas.target_json.plan_objective.require_operator_attestation, true);

      const probeOps = ["graph_query", "submit_hub_decision"];
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${probeHubId}, ${legacyProjectId}, ${legacyCanvasId}, 'hub_reason', 'provisioning',
          ${sql.json({ name: "hub_reason", role_kind: "hub", platform_tools: probeOps })},
          ${sql.json({ graph_query: { projected_node_ids: [legacyRootId] } })})`;
      await createAttempt(sql, probeHubId);
      const probeGrant = await api.mintJobCapabilityToken(probeHubId);
      await sql`UPDATE jobs SET status='running', started_at=now(), lease_expires_at=now()+interval '5 minutes' WHERE id=${probeHubId}`;
      await api.activateProvisionedJobCapabilityTokens(probeHubId);
      api.registerRuntimeHandler(probeHubId, async (context) => {
        try {
          if (context.planPhase === "abort") return {};
          if (context.planPhase === "prepare") return { plan_prepared: true };
          if (context.operationId === "graph_query") {
            return executeGraphQuery({ jobId: probeHubId, canvasId: legacyCanvasId, payload: context.input });
          }
          if (context.planPhase === "validate") {
            await preflightDeferredSemanticEvent(probeHubId, "hub_decision", context.input);
            return {};
          }
          await ingestEvent(probeHubId, { v: 1, event_id: context.eventId, type: "hub_decision", payload: context.input } as never);
          return { accepted: true, event_id: context.eventId };
        } catch (error) {
          if (error instanceof ControlInputError) {
            throw new api.PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
              statusCode: error.retryable ? 422 : 409, errorCode: error.code, retryable: error.retryable, path: error.path,
            });
          }
          throw error;
        }
      }, probeOps);
      try {
        const readLegacy = await app.inject({
          method: "POST",
          url: `/control/v1/jobs/${probeHubId}/operations/graph_query`,
          headers: { authorization: `Bearer ${probeGrant.token}`, "idempotency-key": randomUUID() },
          payload: { kind: "plan_objective" },
        });
        assert.equal(readLegacy.statusCode, 200, readLegacy.payload);
        const readItem = readLegacy.json().items[0];
        assert.equal(readItem.objective_id, legacyObjectiveId);
        assert.equal(readItem.revision, "1");
        assert.equal(readItem.origin, "user");
        assert.equal(readItem.require_operator_attestation, true);

        const skipAttestation = await app.inject({
          method: "POST",
          url: `/control/v1/jobs/${probeHubId}/operations/submit_hub_decision`,
          headers: { authorization: `Bearer ${probeGrant.token}`, "idempotency-key": randomUUID() },
          payload: { complete: { from: [legacyRootId], description: "Must not skip legacy operator attestation" } },
        });
        assert.equal(skipAttestation.statusCode, 422, skipAttestation.payload);
        assert.equal(skipAttestation.json().error_code, "plan_context_required");
      } finally {
        api.unregisterRuntimeHandler(probeHubId);
      }

      const staleLegacyCas = await app.inject({
        method: "PATCH",
        url: `/tasks/${legacyCanvasId}`,
        headers,
        payload: { plan_objective: objective(null, "Stale null revision on upgraded legacy objective") },
      });
      assert.equal(staleLegacyCas.statusCode, 409, staleLegacyCas.payload);
      assert.equal(staleLegacyCas.json().error_code, "plan_stale_revision");

      const normalLegacyCas = await app.inject({
        method: "PATCH",
        url: `/tasks/${legacyCanvasId}`,
        headers,
        payload: { plan_objective: objective("1", "Normal CAS update on upgraded v0.8.4 objective") },
      });
      assert.equal(normalLegacyCas.statusCode, 200, normalLegacyCas.payload);
      assert.equal(normalLegacyCas.json().plan_objective.objective_id, legacyObjectiveId);
      assert.equal(normalLegacyCas.json().plan_objective.revision, "2");
      assert.equal(normalLegacyCas.json().plan_objective.origin, "user");
      assert.equal(normalLegacyCas.json().plan_objective.require_operator_attestation, true);
      const [legacyAudit] = await sql`
        SELECT count(*)::int AS count FROM audit_logs
        WHERE project_id=${legacyProjectId} AND resource_id=${legacyCanvasId}
          AND action='task.plan_objective.update' AND actor_id='v084-operator'`;
      assert.equal(Number(legacyAudit?.count), 1, "legacy audit_logs row must remain preserved");
      const [casAudit] = await sql`
        SELECT after_json->>'objective_revision' AS revision FROM audit_logs
        WHERE project_id=${legacyProjectId} AND resource_id=${legacyCanvasId}
          AND action='task.update_intent'
        ORDER BY id DESC LIMIT 1`;
      assert.equal(casAudit?.revision, "2", "normal CAS update must append a fresh audit row");

      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'plan-objective-http')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'Scoped execution', ${sql.json({ network_policy: { allow_egress: false } })})`;
      await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'root', 'Scoped execution', 'active', ${sql.json({})})`;
      const anonymous = await app.inject({ method: "PATCH", url: `/tasks/${canvasId}`, payload: { plan_objective: objective(null) } });
      assert.equal(anonymous.statusCode, 401);
      const denied = await app.inject({ method: "PATCH", url: `/tasks/${canvasId}`, headers: { authorization: `Bearer ${reader.plaintext}` }, payload: { plan_objective: objective(null) } });
      assert.equal(denied.statusCode, 403);

      // #887: creating a task through the REST entry can initialise the same
      // user-owned objective, so a fresh Plan v2 task does not need a second PATCH
      // before it can submit its first plan.
      const createdTask = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/tasks`,
        headers,
        payload: { title: "Created with an objective", content: "REST creation carries the user objective", plan_objective: objective(null) },
      });
      assert.equal(createdTask.statusCode, 201, createdTask.payload);
      const createdCanvasId = createdTask.json().canvas_id as string;
      const [createdCanvas] = await sql`SELECT target_json FROM canvases WHERE id = ${createdCanvasId}`;
      const { readPersistedPlanObjective } = await import("./domains/plan-protocol/objective.js");
      const { taskInputSha256 } = await import("./domains/plan-protocol/task-input.js");
      const createdObjective = readPersistedPlanObjective(createdCanvas.target_json);
      assert.ok(createdObjective, "the creation request must persist the user objective");
      assert.equal(createdObjective.revision, "1", "a first objective starts at revision 1");
      assert.equal(createdObjective.input_sha256, taskInputSha256("Created with an objective", createdCanvas.target_json),
        "creation must hash the complete persisted target, including frozen protocol and network policy");
      const [createdRoot] = await sql`SELECT body_json FROM canvas_nodes WHERE canvas_id=${createdCanvasId} AND node_type='root'`;
      assert.deepEqual(createdRoot.body_json.target, createdCanvas.target_json);
      assert.match(String(createdObjective.goal), /scoped execution evidence/u, createdObjective.goal);
      // The authenticated user owns it, so the PATCH entry can keep revising it with CAS.
      const reviseCreated = await app.inject({
        method: "PATCH",
        url: `/tasks/${createdCanvasId}`,
        headers,
        payload: { plan_objective: objective("1", "Collect and verify the revised creation objective") },
      });
      assert.equal(reviseCreated.statusCode, 200, reviseCreated.payload);
      assert.equal(reviseCreated.json().plan_objective.revision, "2");
      assert.equal(reviseCreated.json().plan_objective.objective_id, createdObjective.objective_id,
        "the creation and PATCH paths must agree on the objective identity");
      const [beforeRejectedCreation] = await sql`SELECT count(*)::int AS count FROM canvases WHERE project_id=${projectId}`;
      const staleCreation = await app.inject({
        method: "POST", url: `/projects/${projectId}/tasks`, headers,
        payload: { title: "Invalid initial revision", content: "No existing objective can have revision one", plan_objective: objective("1") },
      });
      assert.equal(staleCreation.statusCode, 409, staleCreation.payload);
      assert.equal(staleCreation.json().error_code, "plan_stale_revision");
      const [afterRejectedCreation] = await sql`SELECT count(*)::int AS count FROM canvases WHERE project_id=${projectId}`;
      assert.equal(afterRejectedCreation.count, beforeRejectedCreation.count, "rejected initial CAS creates no Canvas or root");
      // A creation request that omits the objective behaves exactly as before.
      const withoutObjective = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/tasks`,
        headers,
        payload: { title: "No objective yet", content: "The caller may add it later" },
      });
      assert.equal(withoutObjective.statusCode, 201, withoutObjective.payload);
      const [noObjectiveCanvas] = await sql`SELECT target_json FROM canvases WHERE id = ${withoutObjective.json().canvas_id as string}`;
      assert.equal(readPersistedPlanObjective(noObjectiveCanvas.target_json), null,
        "omitting the objective must not invent one");

      const first = await app.inject({
        method: "PATCH",
        url: `/tasks/${canvasId}`,
        headers,
        payload: { plan_objective: objective(null) },
      });
      assert.equal(first.statusCode, 200, first.payload);
      assert.equal(first.json().plan_objective.revision, "1");
      const firstObjectiveId = first.json().plan_objective.objective_id;

      const stale = await app.inject({
        method: "PATCH",
        url: `/tasks/${canvasId}`,
        headers,
        payload: { plan_objective: objective(null, "A stale writer must not replace the current user objective") },
      });
      assert.equal(stale.statusCode, 409, stale.payload);
      assert.equal(stale.json().error_code, "plan_stale_revision");

      const second = await app.inject({
        method: "PATCH",
        url: `/tasks/${canvasId}`,
        headers,
        payload: { plan_objective: objective("1", "Collect and verify the revised scoped execution evidence") },
      });
      assert.equal(second.statusCode, 200, second.payload);
      assert.equal(second.json().plan_objective.revision, "2");
      assert.equal(second.json().plan_objective.objective_id, firstObjectiveId);

      const concurrentPatch = objective("2", "Collect and verify the concurrently revised evidence");
      const concurrent = await Promise.all([
        app.inject({ method: "PATCH", url: `/tasks/${canvasId}`, headers, payload: { plan_objective: concurrentPatch } }),
        app.inject({ method: "PATCH", url: `/tasks/${canvasId}`, headers, payload: { plan_objective: concurrentPatch } }),
      ]);
      assert.deepEqual(
        concurrent.map((response) => response.statusCode).sort((a, b) => a - b),
        [200, 409],
        "Canvas row locking must make concurrent objective CAS single-winner",
      );
      const detail = await app.inject({ method: "GET", url: `/canvases/${canvasId}`, headers });
      assert.equal(detail.statusCode, 200, detail.payload);
      assert.equal(detail.json().canvas.target_json.plan_objective.revision, "3");

      const [canvas] = await sql`SELECT target_json FROM canvases WHERE id=${canvasId}`;
      assert.equal(canvas.target_json.plan_objective.revision, "3");
      const [root] = await sql`SELECT body_json FROM canvas_nodes WHERE canvas_id=${canvasId} AND node_type='root'`;
      assert.equal(root.body_json.target.plan_objective.revision, "3");
    } finally {
      await app.close().catch(() => undefined);
      await sql.end({ timeout: 5 }).catch(() => undefined);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });
}
