import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { PlanObjective } from "@deepsonar/shared-types";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";
import {
  createPlanExecutionFixture,
  executionObjective,
} from "./plan-execution-test-fixture.js";

type PlanFixture = Awaited<ReturnType<typeof createPlanExecutionFixture>>;
type FixtureCanvas = Awaited<ReturnType<PlanFixture["fixture"]>>;
type JsonObject = Record<string, unknown>;

const FIXTURE_GRAPH_MAX_BYTES = 1024 * 1024;
const GRAPH_QUERY_RESPONSE_LIMIT = 512_000;

function maximumObjective() {
  const objective = executionObjective();
  objective.goal = "g" + "\u0001".repeat(3_999);
  objective.completion.description = "c" + "\u0002".repeat(3_999);
  (objective.completion.required_outputs as unknown as string[]) = Array.from({ length: 32 }, (_, index) => {
    const prefix = `required-output-${index}-`;
    return prefix + "\u0003".repeat(500 - prefix.length);
  });
  return objective;
}

function responseBody(response: { json(): unknown }): JsonObject {
  return response.json() as JsonObject;
}

async function readCurrentObjective(h: PlanFixture, jobId: string): Promise<{
  response: Awaited<ReturnType<PlanFixture["invoke"]>>;
  body: JsonObject;
  objective: PlanObjective;
}> {
  const response = await h.invoke(jobId, "graph_query", { kind: "plan_objective" });
  assert.equal(response.statusCode, 200, response.payload);
  const body = responseBody(response);
  const items = body.items;
  assert.ok(Array.isArray(items) && items.length === 1, response.payload);
  return { response, body, objective: items[0] as PlanObjective };
}

async function assertNoPlanWork(h: PlanFixture, fixture: FixtureCanvas): Promise<void> {
  assert.equal((await h.children(fixture.hub)).length, 0, "rejected bootstrap must not admit a child Job");
  const [row] = await h.sql`
    SELECT count(*)::int AS count
    FROM events e
    JOIN jobs j ON j.id = e.job_id
    WHERE j.canvas_id = ${fixture.canvas} AND e.type = 'plan'`;
  assert.equal(Number(row?.count ?? 0), 0, "rejected bootstrap must not persist a Plan event");
}

async function postGraphQuery(
  h: PlanFixture,
  jobId: string,
  token: string | undefined,
  payload: unknown,
) {
  const headers: Record<string, string> = { "idempotency-key": randomUUID() };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return h.app.inject({
    method: "POST",
    url: `/control/v1/jobs/${jobId}/operations/graph_query`,
    headers,
    payload: payload as never,
  });
}

async function addHubOverviewFiller(h: PlanFixture, canvasId: string): Promise<void> {
  for (let index = 0; index < 40; index += 1) {
    await h.sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,status,verification_status,body_json)
      VALUES(${randomUUID()},${canvasId},'fact',${`bootstrap filler ${index}`},'active','unverified','{}')`;
  }
}

function assertRejectedGraphQuery(response: { statusCode: number; json(): unknown }, expectedCode?: string): JsonObject {
  assert.ok(response.statusCode >= 400 && response.statusCode < 500, JSON.stringify(response.json()));
  const body = responseBody(response);
  assert.notEqual(body.accepted, true);
  assert.equal(body.items, undefined);
  assert.equal(body.target, undefined);
  assert.equal(body.catalog, undefined);
  if (expectedCode !== undefined) assert.equal(body.error_code, expectedCode, JSON.stringify(body));
  return body;
}

function assertCompleteObjectiveEnvelope(body: JsonObject, wireBytes: number): PlanObjective {
  assert.equal(body.accepted, true);
  assert.equal(body.operation, "graph_query");
  assert.equal(body.kind, "plan_objective");
  assert.equal(body.truncated, false);
  assert.deepEqual(body.omitted, {});
  assert.deepEqual(body.referable_ids, []);
  assert.equal(body.next_cursor, undefined);
  assert.equal(body.plan_read, undefined);
  assert.equal(body.refs, undefined);
  assert.equal(body.counters, undefined);
  assert.equal(typeof body.note, "string");
  assert.ok((body.note as string).length > 0);
  assert.deepEqual(
    Object.keys(body).sort(),
    ["accepted", "budget", "items", "kind", "note", "omitted", "operation", "referable_ids", "truncated"].sort(),
  );
  assert.ok(Array.isArray(body.items) && body.items.length === 1);
  const item = body.items[0] as PlanObjective;
  assert.deepEqual(
    Object.keys(item).sort(),
    [
      "v",
      "objective_id",
      "revision",
      "origin",
      "require_operator_attestation",
      "goal",
      "completion",
      "budget",
      "input_sha256",
      "status",
      "updated_at",
    ].sort(),
  );
  const budget = body.budget as { calls_left: number | null; bytes_left: number | null };
  assert.equal(budget.calls_left, 99);
  assert.equal(typeof budget.bytes_left, "number");
  assert.ok(wireBytes <= FIXTURE_GRAPH_MAX_BYTES - (budget.bytes_left as number));
  assert.ok(wireBytes < GRAPH_QUERY_RESPONSE_LIMIT);
  return item;
}

test(
  "Plan bootstrap reads the complete maximum objective and admits exactly one first route",
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const h = await createPlanExecutionFixture();
    try {
      const objectivePatch = maximumObjective();
      const fixture = await h.fixture(objectivePatch);

      // Force the actual Hub bootstrap projection through its L0 overview
      // branch. The objective remains a handle here; the full tuple must come
      // from the authenticated Job-scoped read below.
      await addHubOverviewFiller(h, fixture.canvas);
      const { buildGraphSnapshot } = await import("./graph.js");
      const initial = await buildGraphSnapshot(fixture.canvas, "hub", { maxYamlChars: 512 });
      assert.equal(initial.truncated, true);
      assert.ok(initial.yamlChars <= 512, `initial Hub projection exceeded its bound: ${initial.yamlChars}`);
      const handleLine = initial.yaml.split("\n").find((line) => line.startsWith("plan_objective: "));
      assert.ok(handleLine, initial.yaml);
      const handle = JSON.parse(handleLine.slice("plan_objective: ".length)) as JsonObject;
      assert.deepEqual(handle, {
        kind: "plan_objective",
        available: true,
        objective_id: handle.objective_id,
        revision: "1",
        origin: "user",
        require_operator_attestation: true,
        status: "active",
      });
      assert.equal(typeof handle.objective_id, "string");
      assert.ok(!initial.yaml.includes(objectivePatch.completion.description));

      const [beforePlan] = await h.sql`
        SELECT count(*)::int AS count
        FROM events e JOIN jobs j ON j.id=e.job_id
        WHERE j.canvas_id=${fixture.canvas} AND e.type='plan'`;
      assert.equal(Number(beforePlan?.count ?? 0), 0);

      // The accepted-Plan criteria reader is intentionally separate from the
      // current-objective bootstrap reader and must refuse before any Plan
      // exists, without creating a plan_read proof or spending a successful
      // graph-query budget unit.
      const prePlanGap = await h.invoke(fixture.hub, "graph_query", { kind: "plan_gap" });
      const prePlanGapBody = assertRejectedGraphQuery(prePlanGap, "invalid_payload");
      assert.equal(prePlanGapBody.plan_read, undefined);
      const [prePlanGapStateRow] = await h.sql`SELECT payload_json->'graph_query' AS state FROM jobs WHERE id=${fixture.hub}`;
      const prePlanGapState = (prePlanGapStateRow?.state ?? {}) as JsonObject;
      assert.equal(Number(prePlanGapState.calls ?? 0), 0);
      assert.equal(Number(prePlanGapState.bytes ?? 0), 0);

      // Add large unrelated task text after the first objective write, then
      // refresh the objective through its authorized CAS. The objective
      // reader must expose the current tuple without leaking a bounded target
      // preview or replacing the objective goal with target.goal/content.
      const unrelatedMarker = "UNRELATED_TARGET_SENTINEL";
      const unrelatedContent = "unrelated-content-" + "x".repeat(2_400) + unrelatedMarker;
      const unrelatedGoal = "unrelated-goal-" + "y".repeat(2_400) + unrelatedMarker;
      await h.sql`UPDATE canvases
        SET target_json = target_json || ${h.sql.json({ content: unrelatedContent, goal: unrelatedGoal } as never)}
        WHERE id=${fixture.canvas}`;
      const refreshed = await h.app.inject({
        method: "PATCH",
        url: `/tasks/${fixture.canvas}`,
        payload: {
          plan_objective: {
            expected_revision: "1",
            goal: objectivePatch.goal,
            completion: objectivePatch.completion,
            budget: objectivePatch.budget,
          },
        },
      });
      assert.equal(refreshed.statusCode, 200, refreshed.payload);
      const refreshedSnapshot = await buildGraphSnapshot(fixture.canvas, "hub", { maxYamlChars: 12_000 });
      assert.equal(refreshedSnapshot.goal, objectivePatch.goal);
      assert.equal(refreshedSnapshot.yaml.includes(unrelatedMarker), false);
      const refreshedHandleLine = refreshedSnapshot.yaml.split("\n").find((line) => line.startsWith("plan_objective: "));
      assert.ok(refreshedHandleLine, refreshedSnapshot.yaml);
      const refreshedHandle = JSON.parse(refreshedHandleLine.slice("plan_objective: ".length)) as JsonObject;

      const read = await readCurrentObjective(h, fixture.hub);
      const wireBytes = Buffer.byteLength(read.response.payload, "utf8");
      const discovered = assertCompleteObjectiveEnvelope(read.body, wireBytes);
      assert.equal(discovered.objective_id, handle.objective_id);
      assert.equal(refreshedHandle.objective_id, discovered.objective_id);
      assert.equal(refreshedHandle.revision, discovered.revision);
      assert.equal(refreshedHandle.status, discovered.status);
      assert.deepEqual(discovered.goal, objectivePatch.goal);
      assert.deepEqual(discovered.completion, objectivePatch.completion);
      assert.deepEqual(discovered.budget, objectivePatch.budget);
      assert.equal(discovered.status, "active");
      assert.equal(discovered.revision, "2");
      assert.equal(JSON.stringify(read.body).includes(unrelatedMarker), false);
      assert.equal(JSON.stringify(read.body).includes(fixture.canvas), false);
      assert.equal(JSON.stringify(read.body).includes(fixture.project), false);
      const [httpStateRow] = await h.sql`SELECT payload_json->'graph_query' AS state FROM jobs WHERE id=${fixture.hub}`;
      const httpState = (httpStateRow?.state ?? {}) as JsonObject;
      assert.equal(Number(httpState.bytes ?? 0), wireBytes);

      // This is intentionally constructed only from the Job read result. The
      // fixture's management PATCH response is not used as Plan authority.
      const submitted = await h.invoke(
        fixture.hub,
        "submit_plan",
        h.proposal({ ...fixture, objective: discovered }),
      );
      assert.equal(submitted.statusCode, 200, submitted.payload);
      const children = await h.children(fixture.hub);
      assert.equal(children.length, 1, "the first accepted route admits exactly one ready Worker Job");
      assert.equal(children[0]?.payload_json.plan_context.objective_id, discovered.objective_id);
      assert.equal(children[0]?.payload_json.plan_context.objective_revision, discovered.revision);
      const [afterPlan] = await h.sql`
        SELECT count(*)::int AS count
        FROM events e JOIN jobs j ON j.id=e.job_id
        WHERE j.canvas_id=${fixture.canvas} AND e.type='plan'`;
      assert.equal(Number(afterPlan?.count ?? 0), 1);

      // Exercise the same SQL reader's explicit call/byte bounds. A positive
      // response is accepted only when the final serialized result fits; an
      // insufficient positive budget is reported as budget exhaustion.
      const overviewFixture = await h.fixture(executionObjective());
      await addHubOverviewFiller(h, overviewFixture.canvas);
      const shortOverview = await buildGraphSnapshot(overviewFixture.canvas, "hub", { maxYamlChars: 2_000 });
      assert.match(shortOverview.yaml, /projection_mode: "L0_overview"/);
      const budgetFixture = await h.fixture(maximumObjective());
      const { executeGraphQuery: directExecute } = await import("./graph-query.js");
      await assert.rejects(
        () => directExecute({
          jobId: budgetFixture.hub,
          canvasId: budgetFixture.canvas,
          payload: { kind: "plan_objective" },
          maxCalls: 1,
          maxBytes: 1,
        }),
        (error: unknown) => {
          assert.ok(error instanceof PlatformRuntimeHandlerError);
          assert.equal(error.rejection?.errorCode, "graph_query_budget_exceeded");
          return true;
        },
      );
      const [smallBudgetStateRow] = await h.sql`SELECT payload_json->'graph_query' AS state FROM jobs WHERE id=${budgetFixture.hub}`;
      const smallBudgetState = (smallBudgetStateRow?.state ?? {}) as JsonObject;
      assert.equal(Number(smallBudgetState.calls ?? 0), 0);
      assert.equal(Number(smallBudgetState.bytes ?? 0), 0);
      const direct = await directExecute({
        jobId: budgetFixture.hub,
        canvasId: budgetFixture.canvas,
        payload: { kind: "plan_objective" },
        maxCalls: 1,
        maxBytes: GRAPH_QUERY_RESPONSE_LIMIT,
      });
      const directBytes = Buffer.byteLength(JSON.stringify(direct), "utf8");
      assert.equal(direct.truncated, false);
      assert.deepEqual(direct.referable_ids, []);
      assert.equal(direct.budget.calls_left, 0);
      assert.equal(direct.budget.bytes_left, GRAPH_QUERY_RESPONSE_LIMIT - directBytes);
      assert.ok(directBytes <= GRAPH_QUERY_RESPONSE_LIMIT);
      const [directStateRow] = await h.sql`SELECT payload_json->'graph_query' AS state FROM jobs WHERE id=${budgetFixture.hub}`;
      const directState = (directStateRow?.state ?? {}) as JsonObject;
      assert.equal(Number(directState.bytes ?? 0), directBytes);

      await runCreationBootstrapMatrix(h);
      await runAutonomousDagDecouplingMatrix(h);
      await runNegativeBootstrapMatrix(h);
    } finally {
      await h.close();
    }
  },
);

async function runCreationBootstrapMatrix(h: PlanFixture): Promise<void> {
  const source = await h.fixture();
  const findingId = randomUUID(), findingNode = randomUUID();
  await h.sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,status,body_json)
    VALUES(${findingNode},${source.canvas},'finding','Historical seed','active','{}')`;
  await h.sql`INSERT INTO findings(id,project_id,job_id,node_id,fingerprint,title,severity,profile,summary,verify_status,disposition)
    VALUES(${findingId},${source.project},${source.hub},${findingNode},${findingId},'Historical seed','medium',
      'security.vulnerability','Frozen seed summary','pending','open')`;
  const { taskInputSha256 } = await import("./domains/plan-protocol/task-input.js");
  const cases = [
    {},
    { kind: "standard", allow_egress: false },
    { kind: "compose", seed_finding_ids: [findingId.toUpperCase()] },
  ];
  for (const [index, options] of cases.entries()) {
    const title = `REST objective bootstrap ${index}`;
    const created = await h.app.inject({
      method: "POST", url: `/projects/${source.project}/tasks`,
      payload: { title, content: "Retain the scoped REST creation evidence", ...options, plan_objective: executionObjective() },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const canvas = String(created.json().canvas_id), hub = String(created.json().job.id);
    const [stored] = await h.sql`SELECT title,target_json FROM canvases WHERE id=${canvas}`;
    const [root] = await h.sql`SELECT id,body_json FROM canvas_nodes WHERE canvas_id=${canvas} AND node_type='root'`;
    assert.deepEqual(root.body_json.target, stored.target_json, "root and Canvas must share the final frozen objective");
    assert.ok(stored.target_json.effective_finding_protocol);
    assert.equal(typeof stored.target_json.network_policy.allow_egress, "boolean");
    if (options.allow_egress === false) assert.equal(stored.target_json.network_policy.allow_egress, false);
    if (options.kind === "compose") {
      assert.deepEqual(stored.target_json.seed_finding_ids, [findingId]);
      assert.equal(stored.target_json.seed_findings[0].summary, "Frozen seed summary");
      await h.sql`UPDATE findings SET summary='Later project history' WHERE id=${findingId}`;
    }
    await h.start(hub);
    const overview = await h.invoke(hub, "graph_query", { kind: "overview" });
    assert.equal(overview.statusCode, 200, overview.payload);
    const read = await readCurrentObjective(h, hub);
    assert.equal(read.objective.revision, "1", "creation needs no repair PATCH before bootstrap");
    assert.equal(read.objective.input_sha256, taskInputSha256(stored.title, stored.target_json));
    assert.deepEqual(read.objective, stored.target_json.plan_objective);
    const fixture = { project: source.project, canvas, hub, root: String(root.id), objective: read.objective };
    let scopeFrom = fixture.root;
    if (options.kind === "compose") {
      const seeds = await h.invoke(hub, "graph_query", { kind: "findings" });
      assert.equal(seeds.statusCode, 200, seeds.payload);
      const items = responseBody(seeds).items;
      assert.ok(Array.isArray(items), seeds.payload);
      const seed = (items as JsonObject[]).find((item) => item.imported === true);
      assert.ok(seed, "compose must read its Canvas-local imported seed before proposing work");
      assert.equal(seed.readonly, true);
      assert.notEqual(seed.id, findingId, "project Finding IDs are not Canvas node references");
      scopeFrom = String(seed.id);
    }
    const proposal = h.proposal(fixture, [h.task("collect", scopeFrom)]);
    const key = randomUUID();
    const submit = await h.invoke(hub, "submit_plan", proposal, key);
    assert.equal(submit.statusCode, 200, submit.payload);
    const replay = await h.invoke(hub, "submit_plan", proposal, key);
    assert.equal(replay.statusCode, 200, replay.payload);
    assert.equal((await h.children(hub)).length, 1, "transport replay must not admit a second Worker");
    const [events] = await h.sql`SELECT count(*)::int AS count FROM events WHERE job_id=${hub} AND type='plan'`;
    assert.equal(events.count, 1);
    await h.sql`UPDATE canvases SET target_json=target_json || ${h.sql.json({ content: "Changed actual task input" })} WHERE id=${canvas}`;
    const drift = await h.invoke(hub, "graph_query", { kind: "plan_objective" });
    assertRejectedGraphQuery(drift, "plan_stale_revision");
    assert.deepEqual((await h.state(canvas)).plan_objective, read.objective, "input drift must not silently rewrite a persisted objective");
    assert.equal((await h.children(hub)).length, 1);
  }
}

async function runAutonomousDagDecouplingMatrix(h: PlanFixture): Promise<void> {
  const { buildGraphSnapshot } = await import("./graph.js");
  const { planCompletionBlockers } = await import("./domains/plan-protocol/decision.js");
  const { readPersistedPlanObjective } = await import("./domains/plan-protocol/objective.js");

  // 1. Fresh Canvas without user plan_objective: Hub can autonomously read the
  //    kernel-derived default objective without mutating DB, submit a 2-step DAG,
  //    let Scheduler drive dependencies, and complete without manual operator_attestation.
  const auto = await h.fixture();
  await h.sql`UPDATE canvases SET target_json = target_json - 'plan_objective' WHERE id = ${auto.canvas}`;
  const snapshot = await buildGraphSnapshot(auto.canvas, "hub", { maxYamlChars: 4_000 });
  const handleLine = snapshot.yaml.split("\n").find((line) => line.startsWith("plan_objective: "));
  assert.ok(handleLine, snapshot.yaml);
  assert.deepEqual(JSON.parse(handleLine.slice("plan_objective: ".length)), {
    kind: "plan_objective",
    available: false,
    autonomous_allowed: true,
  });

  const read = await readCurrentObjective(h, auto.hub);
  const derived = assertCompleteObjectiveEnvelope(read.body, Buffer.byteLength(read.response.payload, "utf8"));
  assert.equal(derived.origin, "scheduler_default");
  assert.equal(derived.require_operator_attestation, false);
  assert.equal(derived.revision, "1");
  assert.equal(readPersistedPlanObjective(await h.state(auto.canvas)), null,
    "graph_query(plan_objective) must remain read-only before submit_plan");

  // Tampering with kernel-derived budget or goal is rejected and leaves no persisted objective.
  const tampered = h.proposal({ ...auto, objective: { ...derived, budget: { ...derived.budget, max_tasks: derived.budget.max_tasks + 1 } } });
  const tamperedRes = await h.invoke(auto.hub, "submit_plan", tampered);
  assertRejectedGraphQuery(tamperedRes, "invalid_payload");
  await assertNoPlanWork(h, auto);
  assert.equal(readPersistedPlanObjective(await h.state(auto.canvas)), null);

  // Valid autonomous submit_plan atomically persists scheduler_default objective and dispatches root.
  const validAutoPlan = h.proposal({ ...auto, objective: derived });
  const accepted = await h.invoke(auto.hub, "submit_plan", validAutoPlan);
  assert.equal(accepted.statusCode, 200, accepted.payload);
  const persistedAuto = readPersistedPlanObjective(await h.state(auto.canvas));
  assert.deepEqual(persistedAuto, derived);

  // While DAG is active, ordinary submit_hub_decision cannot bypass dependencies/budget,
  // and planCompletionBlockers keeps blocking premature completion.
  const bypassWhileActive = await h.invoke(auto.hub, "submit_hub_decision", {
    intents: [{ role: "explore", from: [auto.root], description: "Bypass active Plan", prompt: "Bypass active autonomous DAG plan via ordinary intent." }],
  });
  assertRejectedGraphQuery(bypassWhileActive, "plan_context_required");
  assert.deepEqual(await planCompletionBlockers(h.sql, auto.canvas), ["plan_criteria_unproven"]);

  // Advance 2-step DAG to completion via real retained outputs.
  await h.finish(auto.hub);
  const firstChild = String((await h.children(auto.hub))[0].id);
  const firstOutput = await h.emit(firstChild);
  await h.finish(firstChild);
  const afterFirstChildren = await h.children(auto.hub);
  const secondChildRow = afterFirstChildren.find((job) => String(job.id) !== firstChild);
  if (!secondChildRow) {
    const afterFirstState = await h.state(auto.canvas);
    assert.fail(
      `Expected secondChild after finishing ${firstChild}; children=${JSON.stringify(afterFirstChildren.map((job) => ({ id: String(job.id), status: job.status })))} plan_execution=${JSON.stringify(afterFirstState.plan_execution)} plan_objective_status=${JSON.stringify(afterFirstState.plan_objective?.status)}`,
    );
  }
  const secondChild = String(secondChildRow.id);
  const secondOutput = await h.emit(secondChild);
  await h.finish(secondChild);
  const afterDag = await h.state(auto.canvas);
  assert.equal(afterDag.plan_execution.stop_reason, "complete");
  assert.equal(afterDag.plan_objective.status, "completed");

  // Decoupled gate: require_operator_attestation=false unblocks completion & Verify rework
  // without requiring manual operator_attestation bindings.
  assert.deepEqual(await planCompletionBlockers(h.sql, auto.canvas), []);
  const spawnHub = async () => {
    const id = randomUUID();
    const operations = ["submit_plan", "submit_plan_result", "submit_hub_decision", "graph_query", "emit_fact", "mark_job_done", "request_human"];
    await h.sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json)
      VALUES(${id},${auto.project},${auto.canvas},'hub_reason','pending',
        ${h.sql.json({ name: "hub_reason", role_kind: "hub", platform_tools: operations, network_policy: { allow_egress: false } })},
        ${h.sql.json({ graph_query: { projected_node_ids: [auto.root] } })})`;
    await h.start(id);
    return id;
  };
  const reworkHub = await spawnHub();
  assert.equal((await h.invoke(reworkHub, "graph_query", { kind: "node", ids: [firstOutput.node_id, secondOutput.node_id] })).statusCode, 200);
  const reworkIntent = await h.invoke(reworkHub, "submit_hub_decision", {
    intents: [{
      role: "review",
      from: [firstOutput.node_id],
      description: "Independent Verify rework after autonomous Plan DAG completion",
      prompt: "Independently review the retained DAG evidence and emit a structured review fact.",
    }],
  });
  assert.equal(reworkIntent.statusCode, 200, reworkIntent.payload);
  await h.finish(reworkHub);
  const reworkChild = String((await h.children(reworkHub))[0].id);
  await h.finish(reworkChild);
  const closingHub = await spawnHub();
  assert.equal((await h.invoke(closingHub, "graph_query", { kind: "node", ids: [secondOutput.node_id] })).statusCode, 200);
  const autoComplete = await h.invoke(closingHub, "submit_hub_decision", {
    complete: { from: [secondOutput.node_id], description: "Autonomous Plan DAG and follow-up review completed" },
  });
  assert.equal(autoComplete.statusCode, 200, autoComplete.payload);
  await h.finish(closingHub);

  // 2. Authorized user CAS can take over a scheduler_default objective and turn on
  //    require_operator_attestation=true without resetting lifetime_tasks_dispatched.
  const takeover = await h.app.inject({
    method: "PATCH",
    url: `/tasks/${auto.canvas}`,
    payload: {
      plan_objective: {
        expected_revision: "1",
        goal: "User takes over autonomous plan with strict operator attestation",
        completion: derived.completion,
        budget: { ...derived.budget, max_tasks: Math.max(derived.budget.max_tasks, 10) },
        require_operator_attestation: true,
      },
    },
  });
  assert.equal(takeover.statusCode, 200, takeover.payload);
  assert.equal(takeover.json().plan_objective.origin, "user");
  assert.equal(takeover.json().plan_objective.revision, "2");
  assert.equal(takeover.json().plan_objective.objective_id, derived.objective_id);
  assert.equal(takeover.json().plan_objective.require_operator_attestation, true);
  assert.equal((await h.state(auto.canvas)).plan_execution.lifetime_tasks_dispatched, 2);
  assert.deepEqual(await planCompletionBlockers(h.sql, auto.canvas), ["plan_objective_unavailable"]);

  // 3. Explicit user objective with default require_operator_attestation=true stays strict.
  const strictUser = await h.fixture(executionObjective());
  assert.equal(strictUser.objective.origin, "user");
  assert.equal(strictUser.objective.require_operator_attestation, true);
  const strictPlan = h.proposal(strictUser, [h.task("only", strictUser.root)]);
  assert.equal((await h.invoke(strictUser.hub, "submit_plan", strictPlan)).statusCode, 200);
  const strictChild = String((await h.children(strictUser.hub))[0].id);
  const strictOutput = await h.emit(strictChild);
  await h.finish(strictChild);
  assert.deepEqual(await planCompletionBlockers(h.sql, strictUser.canvas), ["plan_criteria_unproven"]);
  assert.equal((await h.invoke(strictUser.hub, "graph_query", { kind: "node", ids: [strictOutput.node_id] })).statusCode, 200);
  const blockedComplete = await h.invoke(strictUser.hub, "submit_hub_decision", {
    complete: { from: [strictOutput.node_id], description: "Attempt to skip operator attestation" },
  });
  assertRejectedGraphQuery(blockedComplete, "plan_context_required");
}

async function runNegativeBootstrapMatrix(h: PlanFixture): Promise<void> {
  const fixture = await h.fixture(executionObjective());
  const other = await h.fixture(executionObjective());
  const ownerGrant = await h.api.mintJobCapabilityToken(fixture.hub);
  const otherGrant = await h.api.mintJobCapabilityToken(other.hub);

  const before = await readCurrentObjective(h, fixture.hub);
  const staleProposal = h.proposal({ ...fixture, objective: before.objective });
  const revisedGoal = "A revised objective must invalidate the previously read route";
  const revised = await h.app.inject({
    method: "PATCH",
    url: `/tasks/${fixture.canvas}`,
    payload: {
      plan_objective: {
        expected_revision: before.objective.revision,
        goal: revisedGoal,
        completion: before.objective.completion,
        budget: before.objective.budget,
      },
    },
  });
  assert.equal(revised.statusCode, 200, revised.payload);
  const staleSubmit = await h.invoke(fixture.hub, "submit_plan", staleProposal);
  assertRejectedGraphQuery(staleSubmit, "plan_stale_revision");
  await assertNoPlanWork(h, fixture);
  const afterCas = await readCurrentObjective(h, fixture.hub);
  assert.equal(afterCas.objective.revision, "2");
  assert.equal(afterCas.objective.objective_id, before.objective.objective_id);
  assert.equal(afterCas.objective.goal, revisedGoal);

  const drift = await h.fixture(executionObjective());
  await h.sql`UPDATE canvases SET title=${"drifted task title"} WHERE id=${drift.canvas}`;
  const driftRead = await h.invoke(drift.hub, "graph_query", { kind: "plan_objective" });
  assertRejectedGraphQuery(driftRead, "plan_stale_revision");
  await assertNoPlanWork(h, drift);

  const invalid = await h.fixture(executionObjective());
  const invalidObjective = {
    ...(await readCurrentObjective(h, invalid.hub)).objective,
    revision: "0",
  };
  await h.sql`UPDATE canvases
    SET target_json = target_json || ${h.sql.json({ plan_objective: invalidObjective } as never)}
    WHERE id=${invalid.canvas}`;
  const invalidRead = await h.invoke(invalid.hub, "graph_query", { kind: "plan_objective" });
  assertRejectedGraphQuery(invalidRead, "invalid_payload");
  await assertNoPlanWork(h, invalid);

  const oversized = await h.fixture(executionObjective());
  const oversizedObjective = {
    ...(await readCurrentObjective(h, oversized.hub)).objective,
    updated_at: `2026-10-31T00:00:00.${"1".repeat(50)}Z`,
  };
  await h.sql`UPDATE canvases
    SET target_json = target_json || ${h.sql.json({ plan_objective: oversizedObjective } as never)}
    WHERE id=${oversized.canvas}`;
  const oversizedRead = await h.invoke(oversized.hub, "graph_query", { kind: "plan_objective" });
  assertRejectedGraphQuery(oversizedRead, "invalid_payload");
  await assertNoPlanWork(h, oversized);

  const selectors: Array<[string, unknown]> = [
    ["id", fixture.root],
    ["project_id", other.project],
    ["canvas_id", other.canvas],
    ["node_type", "root"],
    ["status", "active"],
    ["since", new Date().toISOString()],
    ["cursor", fixture.root],
    ["limit", 1],
    ["ids", [fixture.root]],
    ["direction", "both"],
    ["edge_type", "from"],
    ["verify_status", "pending"],
    ["unconverged_only", true],
    ["finding_id", fixture.root],
  ];
  for (const [field, value] of selectors) {
    const response = await postGraphQuery(h, fixture.hub, ownerGrant.token, { kind: "plan_objective", [field]: value });
    assertRejectedGraphQuery(response);
  }

  const missingToken = await postGraphQuery(h, fixture.hub, undefined, { kind: "plan_objective" });
  const missingBody = assertRejectedGraphQuery(missingToken);
  assert.equal(missingToken.statusCode, 401);
  assert.equal(missingBody.error_code, "CAPABILITY_TOKEN_REQUIRED");

  const nonJobBearer = await postGraphQuery(h, fixture.hub, "not-a-job-capability-token", { kind: "plan_objective" });
  const nonJobBody = assertRejectedGraphQuery(nonJobBearer);
  assert.equal(nonJobBearer.statusCode, 401);
  assert.equal(nonJobBody.error_code, "CAPABILITY_TOKEN_INVALID");

  const otherJobBearer = await postGraphQuery(h, fixture.hub, otherGrant.token, { kind: "plan_objective" });
  const otherJobBody = assertRejectedGraphQuery(otherJobBearer);
  assert.equal(otherJobBearer.statusCode, 401);
  assert.equal(otherJobBody.error_code, "CAPABILITY_TOKEN_INVALID");

  await h.sql`UPDATE job_capability_tokens
    SET issued_at=now()-interval '2 seconds', expires_at=now()-interval '1 second'
    WHERE id=${ownerGrant.id}`;
  const expired = await postGraphQuery(h, fixture.hub, ownerGrant.token, { kind: "plan_objective" });
  const expiredBody = assertRejectedGraphQuery(expired);
  assert.equal(expired.statusCode, 401);
  assert.equal(expiredBody.error_code, "CAPABILITY_TOKEN_EXPIRED");

  const { executeGraphQuery: directExecute } = await import("./graph-query.js");
  await assert.rejects(
    () => directExecute({
      jobId: fixture.hub,
      canvasId: other.canvas,
      payload: { kind: "plan_objective" },
      maxCalls: 0,
      maxBytes: GRAPH_QUERY_RESPONSE_LIMIT,
    }),
    (error: unknown) => {
      assert.ok(error instanceof PlatformRuntimeHandlerError);
      assert.equal(error.rejection?.errorCode, "invalid_payload");
      return true;
    },
  );

  // A matching Canvas id is not sufficient: the Job and Canvas must remain
  // in the same project for the authoritative SQL read.
  await h.sql`UPDATE jobs SET project_id=${other.project} WHERE id=${fixture.hub}`;
  await assert.rejects(
    () => directExecute({
      jobId: fixture.hub,
      canvasId: fixture.canvas,
      payload: { kind: "plan_objective" },
      maxCalls: 0,
      maxBytes: GRAPH_QUERY_RESPONSE_LIMIT,
    }),
    (error: unknown) => {
      assert.ok(error instanceof PlatformRuntimeHandlerError);
      assert.equal(error.rejection?.errorCode, "invalid_payload");
      return true;
    },
  );
}
