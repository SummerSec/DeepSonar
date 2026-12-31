import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ALL_PLATFORM_TOOLS,
  ControlToolInputSchemasJson,
  GRAPH_QUERY_LIMITS,
  GraphQueryPayload,
  PlanObjective as PlanObjectiveSchema,
  requiredPlatformTools,
  resolvePlatformTools,
  toMcpToolInputSchema,
} from "@deepsonar/shared-types";
import type { PlanObjective } from "@deepsonar/shared-types";
import { normalizeCanvasSourceRole, parseHubDecisionPayload } from "./graph.js";
import {
  executeGraphQuery,
  GRAPH_QUERY_MAX_RESPONSE_BYTES,
  projectEdges,
  projectIntentFrontier,
  projectNodeBody,
  projectNodeIndex,
  projectOverview,
  projectPlanObjective,
  seedProjectedNodeIds,
  type CanvasGraph,
  type GraphQueryState,
  type GraphQueryStore,
} from "./graph-query.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";
import {
  projectCoverageFrontierForScope,
  projectWorkspaceSnapshotsForScope,
} from "./graph-context-projections.js";
import { PLATFORM_OPERATION_IDS } from "./domains/platform-api/operations.js";
import { buildAgentOperationNote } from "./domains/platform-api/agent-note.js";
import { controlRuntimeRejection } from "./domains/platform-api/repair.js";
import { PersistedPlanObjective } from "./domains/plan-protocol/objective.js";
import { ControlInputError } from "./control-input.js";
import { projectScopedGraphDelta, type ScopedGraphDeltaSource } from "./graph-query-delta.js";
import {
  projectProjectFindingDetail,
  stripFindingDetailSecrets,
} from "./domains/finding-research/index.js";
import {
  composeStablePrompt,
  extractStaticPromptPrefix,
  stableJsonStringify,
} from "./prompt-prefix-stability.js";

const ROOT = "00000000-0000-4000-8000-000000000001";
const FACT = "00000000-0000-4000-8000-000000000002";
const HIDDEN = "00000000-0000-4000-8000-000000000003";
const FINDING_NODE = "00000000-0000-4000-8000-000000000004";
const FINDING_ID = "00000000-0000-4000-8000-000000000014";
const INTENT = "00000000-0000-4000-8000-000000000005";
const JOB = "00000000-0000-4000-8000-0000000000aa";
const CANVAS = "00000000-0000-4000-8000-0000000000bb";

function id(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

const OBJECTIVE: PlanObjective = {
  v: 1,
  objective_id: id(6),
  revision: "1",
  origin: "user",
  require_operator_attestation: true,
  goal: "Read the complete current objective before planning",
  completion: {
    mode: "all_tasks",
    description: "Every required output is retained",
    required_outputs: ["bootstrap tuple"],
  },
  budget: {
    max_tasks: 4,
    max_rounds: 2,
    max_no_progress_rounds: 1,
    max_parallel_tasks: 1,
  },
  input_sha256: "a".repeat(64),
  status: "active",
  updated_at: "2026-10-31T00:00:00.000Z",
};

function node(input: {
  id: string;
  type: string;
  title?: string;
  status?: string | null;
  body?: Record<string, unknown>;
  verification_status?: string | null;
  source_role?: string | null;
  created_at?: string;
}) {
  return {
    id: input.id,
    node_type: input.type,
    title: input.title ?? input.type,
    body_json: input.body ?? {},
    status: input.status ?? "open",
    verification_status: input.verification_status ?? null,
    job_id: null,
    ...(input.source_role !== undefined ? { source_role: input.source_role } : {}),
    created_at: input.created_at ?? "2026-01-01T00:00:00.000Z",
  };
}

function fixtureGraph(): CanvasGraph {
  return {
    canvasId: CANVAS,
    goal: "confirm platform entry",
    target: { kind: "source", title: "android" },
    promptTarget: { kind: "source", title: "android" },
    nodes: [
      node({ id: ROOT, type: "root", title: "root", status: "running" }),
      node({
        id: FACT,
        type: "fact",
        title: "visible fact",
        body: { description: "entry located", api_key: "sk-live-should-not-leak", password: "hunter2" },
        verification_status: "unverified",
      }),
      node({ id: HIDDEN, type: "fact", title: "hidden fact", body: { description: "not in overview" } }),
      node({
        id: FINDING_NODE,
        type: "finding",
        title: "sample finding",
        body: { summary: "authz gap", location: "Foo.java:12" },
      }),
      node({
        id: INTENT,
        type: "intent",
        title: "continue",
        status: "running",
        body: { role: "explore", description: "keep checking" },
      }),
    ],
    edges: [
      { from_node_id: ROOT, to_node_id: INTENT, edge_type: "from" },
      { from_node_id: FACT, to_node_id: FINDING_NODE, edge_type: "supports" },
    ],
    findings: [
      {
        id: FINDING_ID,
        node_id: FINDING_NODE,
        title: "sample finding",
        severity: "high",
        location: "Foo.java:12",
        summary: "authz gap",
        verify_status: "pending",
        imported: false,
      },
    ],
    verificationSummaries: new Map([[FINDING_ID, { verification_attempt: 1, missing_evidence: ["runtime_test"] }]]),
  };
}

function memoryStore(graph: CanvasGraph, initial?: Partial<GraphQueryState>): GraphQueryStore & { snapshot: () => GraphQueryState } {
  let state: GraphQueryState = {
    calls: 0,
    bytes: 0,
    projected_node_ids: [],
    blocked: false,
    trail: [],
    ...initial,
  };
  return {
    async loadCanvas() { return graph; },
    async loadState() {
      return {
        ...state,
        projected_node_ids: [...state.projected_node_ids],
        trail: state.trail.map((entry) => ({ ...entry })),
      };
    },
    async saveState(_jobId, next) {
      state = {
        ...next,
        projected_node_ids: [...next.projected_node_ids],
        trail: next.trail.map((entry) => ({ ...entry })),
      };
    },
    snapshot() { return state; },
  };
}

test("graph_query MCP schema stays a single strict object and rejects canvas_id/project_id", () => {
  const schema = ControlToolInputSchemasJson.graph_query;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.equal(Array.isArray(schema.anyOf), false);
  assert.equal(Array.isArray(schema.oneOf), false);
  assert.doesNotThrow(() => toMcpToolInputSchema(GraphQueryPayload));
  assert.equal(GraphQueryPayload.safeParse({ kind: "overview" }).success, true);
  assert.equal(GraphQueryPayload.safeParse({ kind: "plan_objective" }).success, true);
  assert.equal(GraphQueryPayload.safeParse({ kind: "plan_objective", id: ROOT }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "overview", canvas_id: CANVAS }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "index", project_id: CANVAS }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "node" }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "edges", id: ROOT, limit: GRAPH_QUERY_LIMITS.edges }).success, true);
  assert.equal(GraphQueryPayload.safeParse({ kind: "edges", id: ROOT, limit: GRAPH_QUERY_LIMITS.edges + 1 }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "index", limit: GRAPH_QUERY_LIMITS.index + 1 }).success, false);
  assert.deepEqual(PLATFORM_OPERATION_IDS.filter((id) => id !== "read_project_memory"), ALL_PLATFORM_TOOLS);
  assert.ok(ALL_PLATFORM_TOOLS.includes("graph_query"));
});

test("Hub cannot disable graph_query", () => {
  assert.deepEqual(requiredPlatformTools("hub"), ["mark_job_done", "ack_human_message", "graph_query"]);
  assert.ok(resolvePlatformTools("hub_reason", "hub", { graph_query: false }).includes("graph_query"));
  assert.equal(requiredPlatformTools("role").includes("graph_query"), false);
});

test("T1 overview then index then node returns bounded envelopes", async () => {
  const store = memoryStore(fixtureGraph());
  const live = new Set<string>();
  const overview = await executeGraphQuery({
    jobId: JOB, canvasId: CANVAS, payload: { kind: "overview" }, store, liveProjectedIds: live,
  });
  assert.equal(overview.accepted, true);
  assert.equal(overview.kind, "overview");
  assert.equal(overview.truncated, false);
  assert.deepEqual(overview.referable_ids, [ROOT]);
  assert.equal(overview.budget.calls_left, null);
  assert.equal(overview.budget.bytes_left, null);

  const index = await executeGraphQuery({
    jobId: JOB, canvasId: CANVAS, payload: { kind: "index", node_type: "fact", limit: 50 }, store, liveProjectedIds: live,
  });
  assert.equal(index.kind, "index");
  assert.ok(index.items.some((item) => (item as { id: string }).id === FACT));
  assert.ok(index.referable_ids.includes(FACT));

  const body = await executeGraphQuery({
    jobId: JOB, canvasId: CANVAS, payload: { kind: "node", ids: [FACT] }, store, liveProjectedIds: live,
  });
  assert.equal(body.kind, "node");
  assert.equal((body.items[0] as { id: string }).id, FACT);
  assert.ok(live.has(ROOT));
  assert.ok(live.has(FACT));
  assert.equal(store.snapshot().calls, 3);
});

test("current plan objective has a bounded handle and a complete graph read", async () => {
  const graph = fixtureGraph();
  graph.target = { ...graph.target, plan_objective: OBJECTIVE };
  graph.promptTarget = { ...graph.promptTarget, plan_objective: OBJECTIVE };
  const overview = projectOverview(graph);
  assert.deepEqual((overview.items[0] as Record<string, unknown>).plan_objective, {
    kind: "plan_objective",
    available: true,
    objective_id: OBJECTIVE.objective_id,
    revision: OBJECTIVE.revision,
    origin: OBJECTIVE.origin,
    require_operator_attestation: OBJECTIVE.require_operator_attestation,
    status: OBJECTIVE.status,
  });

  const cleanGraph = fixtureGraph();
  const cleanOverview = projectOverview(cleanGraph);
  assert.deepEqual((cleanOverview.items[0] as Record<string, unknown>).plan_objective, {
    kind: "plan_objective",
    available: false,
    autonomous_allowed: true,
  });

  const corruptGraph = fixtureGraph();
  corruptGraph.target = { ...corruptGraph.target, plan_objective: { revision: "0" } };
  const corruptOverview = projectOverview(corruptGraph);
  assert.deepEqual((corruptOverview.items[0] as Record<string, unknown>).plan_objective, {
    kind: "plan_objective",
    available: false,
    autonomous_allowed: false,
  });

  const store = memoryStore(graph);
  store.loadCanvas = async () => { throw new Error("plan_objective must not load the whole Canvas"); };
  store.loadPlanObjective = async () => projectPlanObjective(OBJECTIVE);
  const result = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "plan_objective" },
    store,
    maxCalls: 1,
    maxBytes: 512_000,
  });
  assert.equal(result.truncated, false);
  assert.deepEqual(result.items[0], OBJECTIVE);
  assert.deepEqual(result.referable_ids, []);
  assert.equal(store.snapshot().calls, 1);
  assert.ok(store.snapshot().bytes < 512_000);

  const maxObjective: PlanObjective = {
    ...OBJECTIVE,
    revision: "9".repeat(20),
    goal: "\u0001".repeat(3_999) + "G",
    completion: {
      mode: "explicit_result",
      description: "\u0002".repeat(3_999) + "D",
      required_outputs: Array.from({ length: 32 }, () => "\u0003".repeat(499) + "O"),
    },
    updated_at: "2026-10-31T00:00:00." + "0".repeat(43) + "Z",
  };
  const sharedMaxObjective = PlanObjectiveSchema.parse(maxObjective);
  const persistedMaxObjective = PersistedPlanObjective.parse(maxObjective);
  assert.deepEqual(sharedMaxObjective, persistedMaxObjective);
  const maxStore = memoryStore(graph);
  maxStore.loadCanvas = async () => { throw new Error("plan_objective must not load the whole Canvas"); };
  maxStore.loadPlanObjective = async () => projectPlanObjective(persistedMaxObjective);
  const maxResult = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "plan_objective" },
    store: maxStore,
    maxCalls: 1,
    maxBytes: 512_000,
  });
  assert.deepEqual(maxResult.items[0], persistedMaxObjective);
  assert.equal(maxResult.truncated, false);
  assert.ok(maxStore.snapshot().bytes < 512_000);
});

test("objective timestamp bounds keep every valid tuple below the graph response cap", () => {
  const bounded = "2026-10-31T00:00:00." + "0".repeat(43) + "Z";
  const oversized = "2026-10-31T00:00:00." + "0".repeat(44) + "Z";
  assert.equal(bounded.length, 64);
  assert.equal(PlanObjectiveSchema.shape.updated_at.safeParse(bounded).success, true);
  assert.equal(PersistedPlanObjective.shape.updated_at.safeParse(bounded).success, true);
  assert.equal(PlanObjectiveSchema.shape.updated_at.safeParse(oversized).success, false);
  assert.equal(PersistedPlanObjective.shape.updated_at.safeParse(oversized).success, false);
});

test("T3 index truncation reports omitted and next_cursor", () => {
  const nodes = Array.from({ length: 60 }, (_, index) => node({
    id: id(index + 20),
    type: "fact",
    title: "fact-" + index,
    created_at: "2026-01-01T00:00:" + String(index).padStart(2, "0") + ".000Z",
  }));
  const projection = projectNodeIndex(nodes, { limit: 50 });
  assert.equal(projection.items.length, 50);
  assert.equal(projection.truncated, true);
  assert.equal(projection.omitted.nodes, 10);
  assert.equal(projection.next_cursor, nodes[49]!.id);
});

test("T4 per-Job call budget returns graph_query_budget_exceeded", async () => {
  const store = memoryStore(fixtureGraph());
  await executeGraphQuery({
    jobId: JOB, canvasId: CANVAS, payload: { kind: "overview" }, store, maxCalls: 1, maxBytes: 512_000,
  });
  await assert.rejects(
    () => executeGraphQuery({
      jobId: JOB, canvasId: CANVAS, payload: { kind: "overview" }, store, maxCalls: 1, maxBytes: 512_000,
    }),
    (error: unknown) => {
      assert.ok(error instanceof PlatformRuntimeHandlerError);
      assert.equal(error.rejection?.errorCode, "graph_query_budget_exceeded");
      assert.equal(error.rejection?.retryable, true);
      const details = error.rejection?.details as { remaining?: { calls: number } };
      assert.equal(details.remaining?.calls, 0);
      const body = controlRuntimeRejection({
        operation: "graph_query",
        code: error.rejection!.errorCode,
        message: error.message,
        retryable: true,
        details: error.rejection?.details,
      });
      assert.equal(body.error_code, "graph_query_budget_exceeded");
      assert.equal(body.repair.category, "model_correctable");
      assert.match(body.repair.next_action ?? "", /停止 graph_query/);
      return true;
    },
  );
  assert.equal(store.snapshot().blocked, true);
  assert.equal(store.snapshot().calls, 1);
});

test("T5 Hub from-ref rejects ids that this Job has not projected", () => {
  const projected = new Set([ROOT, FACT]);
  const ok = parseHubDecisionPayload(
    { complete: { from: [ROOT], description: "当前目标已经由引用证据完整覆盖" } },
    projected,
  );
  assert.equal(ok.complete?.from[0], ROOT);
  assert.throws(
    () => parseHubDecisionPayload(
      { complete: { from: [HIDDEN], description: "当前目标已经由引用证据完整覆盖" } },
      projected,
    ),
    (error: unknown) => error instanceof Error && error.message.includes("invalid_node_ref"),
  );
});

test("T6 node projection strips secret-shaped keys", () => {
  const projection = projectNodeBody(
    [node({
      id: FACT,
      type: "fact",
      title: "visible fact",
      body: { description: "entry located", api_key: "sk-live-should-not-leak", token: "secret-token" },
    })],
    [],
    [FACT],
  );
  const encoded = JSON.stringify(projection);
  assert.equal(encoded.includes("sk-live"), false);
  assert.equal(encoded.includes("secret-token"), false);
  assert.equal((projection.items[0] as { summary: string }).summary.includes("entry located"), true);
});

test("T9 all seven kinds carry kind/truncated/omitted/referable_ids/budget", async () => {
  const store = memoryStore(fixtureGraph());
  const payloads = [
    { kind: "overview" },
    { kind: "index", node_type: "fact" },
    { kind: "node", ids: [FACT] },
    { kind: "edges", id: ROOT, direction: "out" },
    { kind: "findings", unconverged_only: true },
    { kind: "evidence", finding_id: FINDING_ID },
    { kind: "intents", status: "running" },
  ] as const;
  for (const payload of payloads) {
    const result = await executeGraphQuery({ jobId: JOB, canvasId: CANVAS, payload, store });
    assert.equal(result.kind, payload.kind);
    assert.equal(typeof result.truncated, "boolean");
    assert.equal(typeof result.omitted, "object");
    assert.ok(Array.isArray(result.items));
    assert.ok(Array.isArray(result.referable_ids));
    assert.equal(result.budget.calls_left, null);
    assert.equal(result.budget.bytes_left, null);
  }
});

test("edges and intents stay bounded", () => {
  const edges = Array.from({ length: 250 }, (_, index) => ({
    from_node_id: ROOT, to_node_id: id(index + 30), edge_type: "from",
  }));
  const edgePage = projectEdges(edges, ROOT, "out", undefined, 200);
  assert.equal(edgePage.items.length, 200);
  assert.equal(edgePage.truncated, true);
  assert.equal(edgePage.omitted.edges, 50);
  const intents = Array.from({ length: 80 }, (_, index) => node({
    id: id(index + 80), type: "intent", status: "pending", body: { role: "explore", description: "more work" },
  }));
  const frontier = projectIntentFrontier(intents, [], { limit: 50 });
  assert.equal(frontier.items.length, 50);
  assert.equal(frontier.truncated, true);
});

test("T10 seedProjectedNodeIds unions YAML ids with later query ids", () => {
  assert.deepEqual(
    seedProjectedNodeIds({ graph_query: { projected_node_ids: [ROOT] } }, [FACT, "not-a-uuid"]),
    [ROOT, FACT],
  );
});

test("phase 1 keeps YAML injection and short-circuits graph_query before unknown operations", () => {
  const executor = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  assert.match(executor, /await buildGraphSnapshot\(canvasId, graphScope/);
  assert.doesNotMatch(executor, /DEEPSONAR_GRAPH_ON_DEMAND|graph\.onDemand/);
  const queryAt = executor.indexOf('if (operation === "graph_query")');
  const unknownAt = executor.indexOf("unknown platform operation");
  assert.ok(queryAt > 0 && unknownAt > queryAt);
  assert.match(executor, /parseHubDecisionPayload\(payload, graph \? hubProjectedIds/);
  assert.match(executor, /liveProjectedIds: hubProjectedIds/);
  assert.match(executor, /seedGraphQueryProjectedIds\(jobId, graph\.projectedReferableIds\)/);
});


test("unlimited graph quotas preserve accounting beyond previous defaults", async () => {
  for (const explicit of [false, true]) {
    const store = memoryStore(fixtureGraph(), { calls: 40, bytes: 512_000 });
    const result = await executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
      payload: { kind: "overview" }, store, ...(explicit ? { maxCalls: 0, maxBytes: 0 } : {}) });
    assert.deepEqual(result.budget, { calls_left: null, bytes_left: null });
    assert.equal(store.snapshot().calls, 41);
    assert.ok(store.snapshot().bytes > 512_000);
    assert.equal(store.snapshot().blocked, false);
    assert.deepEqual(JSON.parse(JSON.stringify(result)).budget, result.budget);
  }
});

test("graph cumulative quotas can be configured independently", async () => {
  const calls = memoryStore(fixtureGraph());
  const result = await executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
    payload: { kind: "overview" }, store: calls, maxCalls: 1, maxBytes: 0 });
  assert.deepEqual(result.budget, { calls_left: 0, bytes_left: null });
  await assert.rejects(() => executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
    payload: { kind: "overview" }, store: calls, maxCalls: 1, maxBytes: 0 }),
    /graph_query_budget_exceeded/);
  const bytes = memoryStore(fixtureGraph());
  await assert.rejects(() => executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
    payload: { kind: "overview" }, store: bytes, maxCalls: 0, maxBytes: 1 }),
    /graph_query_budget_exceeded/);
  assert.equal(bytes.snapshot().calls, 0, "oversized response is not admitted");
  assert.equal(bytes.snapshot().bytes, 0);
});

test("unlimited config does not reset a previously blocked graph query session", async () => {
  const store = memoryStore(fixtureGraph(), { calls: 40, bytes: 512_000, blocked: true });
  await assert.rejects(() => executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
    payload: { kind: "overview" }, store, maxCalls: 0, maxBytes: 0 }), /graph_query_budget_exceeded/);
  assert.equal(store.snapshot().blocked, true);
  assert.equal(store.snapshot().calls, 40);
});


test("large evidence previews do not authorize omitted Fact IDs", async () => {
  const graph = fixtureGraph();
  const facts = Array.from({ length: 20_000 }, (_, i) => node({ id: id(i + 100), type: "fact",
    body: { verification: { finding_id: FINDING_ID, actual: "observed" } } }));
  graph.nodes.push(...facts);
  const store = memoryStore(graph), live = new Set<string>();
  const result = await executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
    payload: { kind: "evidence", finding_id: FINDING_ID }, store, liveProjectedIds: live, maxCalls: 0, maxBytes: 0 });
  assert.equal(result.truncated, true);
  assert.deepEqual(result.referable_ids, []);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= GRAPH_QUERY_MAX_RESPONSE_BYTES);
  assert.deepEqual(store.snapshot().projected_node_ids, []);
  assert.equal(live.size, 0);
  assert.equal(store.snapshot().calls, 1);
  assert.throws(() => parseHubDecisionPayload({ complete: { from: [facts[0]!.id], description: "引用被截断的证据" } }, live), /invalid_node_ref/);
  await executeGraphQuery({ jobId: JOB, canvasId: CANVAS, payload: { kind: "node", ids: [facts[0]!.id] },
    store, liveProjectedIds: live, maxCalls: 0, maxBytes: 0 });
  assert.doesNotThrow(() => parseHubDecisionPayload({ complete: { from: [facts[0]!.id], description: "引用已读取的完整证据" } }, live));
});

test("single-response byte boundary rejects UTF-8 items, reference lists and metadata before authorization", async () => {
  const graph = fixtureGraph();
  const ids = Array.from({ length: 20_000 }, (_, i) => id(i + 100));
  graph.nodes.push(...ids.map(id => node({ id, type: "fact" })));
  for (const oversized of [
    { items: [{ text: "界".repeat(200_000) }] },
    { referable_ids: ids },
    { omitted: { ["m".repeat(GRAPH_QUERY_MAX_RESPONSE_BYTES)]: 1 } },
    { next_cursor: "c".repeat(GRAPH_QUERY_MAX_RESPONSE_BYTES) },
  ]) {
    const store = memoryStore(graph), live = new Set([ROOT]);
    const before = structuredClone(store.snapshot());
    let saves = 0;
    const save = store.saveState;
    store.saveState = async (...args) => { saves++; await save(...args); };
    store.loadPlanGap = async () => ({ items: [], referable_ids: [FACT], truncated: false, omitted: {},
      ...oversized, plan_read: { projection_sha256: "fixture", criterion_ids: ["must-not-authorize"] } });
    await assert.rejects(() => executeGraphQuery({ jobId: JOB, canvasId: CANVAS,
      payload: { kind: "plan_gap" }, store, liveProjectedIds: live, maxCalls: 0, maxBytes: 0 }), (error: unknown) => {
      assert.ok(error instanceof PlatformRuntimeHandlerError);
      assert.equal(error.rejection?.statusCode, 422);
      assert.equal(error.rejection?.errorCode, "graph_query_response_too_large");
      return true;
    });
    assert.equal(saves, 0, "no counters, authorization or Plan read proof is persisted");
    assert.deepEqual(store.snapshot(), before);
    assert.deepEqual([...live], [ROOT]);
  }
});

test("accepted bounded Plan page retains pagination and read proof", async () => {
  const store = memoryStore(fixtureGraph());
  store.loadPlanGap = async () => ({ items: [{ fact_id: FACT }], referable_ids: [FACT], truncated: true,
    omitted: { criteria: 1 }, next_cursor: "1", plan_read: { projection_sha256: "fixture", criterion_ids: ["seen"] } });
  const result = await executeGraphQuery({ jobId: JOB, canvasId: CANVAS, payload: { kind: "plan_gap" }, store });
  assert.equal(result.next_cursor, "1");
  assert.deepEqual(store.snapshot().plan_read, { projection_sha256: "fixture", criterion_ids: ["seen"] });
  assert.deepEqual(store.snapshot().projected_node_ids, [FACT]);
});


test("finite cumulative accounting counts the final serialized UTF-8 envelope", async () => {
  const store = memoryStore(fixtureGraph());
  const result = await executeGraphQuery({ jobId: JOB, canvasId: CANVAS, payload: { kind: "overview" },
    store, maxCalls: 0, maxBytes: 10_000 });
  const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  assert.equal(store.snapshot().bytes, bytes);
  assert.ok(result.budget.bytes_left! <= 10_000 - bytes, "feedback cannot overstate remaining allowance");
});


test("oversized overview metadata is rejected before writing graph authorization", async () => {
  const graph = fixtureGraph();
  graph.nodes.push(node({ id: id(99), type: "界".repeat(200_000) }));
  const store = memoryStore(graph), live = new Set<string>();
  const before = structuredClone(store.snapshot());
  await assert.rejects(() => executeGraphQuery({ jobId: JOB, canvasId: CANVAS, payload: { kind: "overview" },
    store, liveProjectedIds: live, maxCalls: 0, maxBytes: 0 }), (error: unknown) => {
    assert.ok(error instanceof PlatformRuntimeHandlerError);
    assert.equal(error.rejection?.errorCode, "graph_query_response_too_large");
    return true;
  });
  assert.deepEqual(store.snapshot(), before);
  assert.equal(live.size, 0);
});

test("#1543 graph_query exposes hub_decision_revision and accounts its bytes in budget", async () => {
  const store = memoryStore(fixtureGraph());
  store.loadHubDecisionRevision = async (canvasId, excludeJobId) => {
    assert.equal(canvasId, CANVAS);
    assert.equal(excludeJobId, JOB);
    return "hrev:0123456789abcdef";
  };
  const result = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "overview" },
    store,
    maxCalls: 0,
    maxBytes: 10_000,
  });
  assert.equal(result.hub_decision_revision, "hrev:0123456789abcdef");
  assert.equal(store.snapshot().bytes, Buffer.byteLength(JSON.stringify(result), "utf8"));

  // plan_objective must not read canvas state or emit hub_decision_revision
  const objStore = memoryStore(fixtureGraph());
  objStore.loadPlanObjective = async () => projectPlanObjective(OBJECTIVE);
  objStore.loadHubDecisionRevision = async () => { throw new Error("plan_objective must not compute hub_decision_revision"); };
  const objResult = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "plan_objective" },
    store: objStore,
    maxCalls: 0,
    maxBytes: 10_000,
  });
  assert.equal(objResult.hub_decision_revision, undefined);
});

test("Fact 节点在 index 与 node 投影中保留来源角色以区分 explore 与 audit", async () => {
  assert.equal(normalizeCanvasSourceRole("verify_finding"), "verify");
  assert.equal(normalizeCanvasSourceRole("  explore\r\n "), "explore");
  assert.equal(normalizeCanvasSourceRole("   "), null);

  const exploreFact = node({
    id: id(201),
    type: "fact",
    title: "explore 资产收敛",
    source_role: "explore",
    body: { description: "只做被动资产侦察" },
  });
  const auditFact = node({
    id: id(202),
    type: "fact",
    title: "audit 深挖观察",
    source_role: "audit",
    body: { description: "接口鉴权边界测试" },
  });
  const unattributedFact = node({
    id: id(203),
    type: "fact",
    title: "无来源角色事实",
    source_role: null,
    body: { description: "历史或系统节点" },
  });

  const indexProjection = projectNodeIndex([exploreFact, auditFact, unattributedFact], { node_type: "fact", limit: 10 });
  const indexItems = indexProjection.items as Array<Record<string, unknown>>;
  assert.equal(indexItems[0]?.source_role, "explore");
  assert.equal(indexItems[1]?.source_role, "audit");
  assert.equal(Object.hasOwn(indexItems[2]!, "source_role"), false);

  const bodyProjection = projectNodeBody([exploreFact, auditFact, unattributedFact], [], [exploreFact.id, auditFact.id, unattributedFact.id]);
  const bodyItems = bodyProjection.items as Array<Record<string, unknown>>;
  assert.equal(bodyItems[0]?.source_role, "explore");
  assert.equal(bodyItems[1]?.source_role, "audit");
  assert.equal(Object.hasOwn(bodyItems[2]!, "source_role"), false);

  const graph = fixtureGraph();
  graph.nodes.push(exploreFact, auditFact);
  const store = memoryStore(graph);
  const indexResult = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "index", node_type: "fact", limit: 20 },
    store,
  });
  const byId = new Map((indexResult.items as Array<Record<string, unknown>>).map((item) => [String(item.id), item]));
  assert.equal(byId.get(exploreFact.id)?.source_role, "explore");
  assert.equal(byId.get(auditFact.id)?.source_role, "audit");

  const graphSource = readFileSync(new URL("./graph.ts", import.meta.url), "utf8");
  const graphQuerySource = readFileSync(new URL("./graph-query.ts", import.meta.url), "utf8");
  assert.match(graphSource, /agent_snapshot_json->>'name'.*AS source_role/);
  assert.match(graphQuerySource, /agent_snapshot_json->>'name'.*AS source_role/);
  assert.doesNotMatch(graphSource, /SELECT[\s\S]*agent_snapshot_json\s+AS/);
  assert.doesNotMatch(graphQuerySource, /SELECT[\s\S]*agent_snapshot_json\s+AS/);
});

test("#1580 GraphQueryPayload strictly validates kind=delta and since_revision", () => {
  assert.equal(GRAPH_QUERY_LIMITS.delta, 50);
  const ok = GraphQueryPayload.safeParse({ kind: "delta", since_revision: "12", limit: 20 });
  assert.equal(ok.success, true);

  assert.equal(GraphQueryPayload.safeParse({ kind: "delta" }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "delta", since_revision: "-1" }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "delta", since_revision: "abc" }).success, false);
  assert.equal(
    GraphQueryPayload.safeParse({ kind: "delta", since_revision: "1", ids: [FACT] }).success,
    false,
  );
  assert.equal(
    GraphQueryPayload.safeParse({ kind: "overview", since_revision: "1" }).success,
    false,
  );
});

test("#1580 projectOverview exposes canvas_revision cursor", () => {
  const graph = { ...fixtureGraph(), canvasRevision: "42" };
  const overview = projectOverview(graph);
  const first = overview.items[0] as Record<string, unknown>;
  assert.equal(first.canvas_revision, "42");
});

test("#1580 projectScopedGraphDelta enforces scope redaction, secret stripping and referable_ids", () => {
  const hiddenJobNodeId = id(301);
  const source: ScopedGraphDeltaSource = {
    canvasId: CANVAS,
    upperRevision: "10",
    floorRevision: "5",
    sourceRoles: new Map([[JOB, "audit"]]),
    rows: [
      {
        revision: "6",
        entity_type: "node",
        entity_id: FACT,
        op: "upsert",
        projection_json: {
          id: FACT,
          node_type: "fact",
          title: "SQLi sink confirmed",
          status: "open",
          verification_status: "unverified",
          job_id: JOB,
          body_json: { description: "user input reaches query", api_key: "sk-leak-999" },
          updated_at: "2026-12-13T00:00:00.000Z",
        },
      },
      {
        revision: "7",
        entity_type: "node",
        entity_id: FINDING_NODE,
        op: "upsert",
        projection_json: {
          id: FINDING_NODE,
          node_type: "finding",
          title: "Maker secret title",
          status: "open",
          verification_status: "pending",
          job_id: JOB,
          body_json: { summary: "maker detailed guess", severity: "critical" },
          updated_at: "2026-12-13T00:01:00.000Z",
        },
      },
      {
        revision: "8",
        entity_type: "node",
        entity_id: hiddenJobNodeId,
        op: "upsert",
        projection_json: {
          id: hiddenJobNodeId,
          node_type: "job",
          title: "internal job row",
          body_json: {},
        },
      },
    ],
    findings: [
      {
        id: FINDING_ID,
        node_id: FINDING_NODE,
        title: "Maker secret title",
        severity: "critical",
        verify_status: "pending",
        disposition: "open",
        updated_at: "2026-12-13T00:01:00.000Z",
      },
    ],
  };

  // Hub scope sees fact + finding (with source_role), strips job node and api_key
  const hubDelta = projectScopedGraphDelta({ source, sinceRevision: "5", scope: "hub", limit: 20 });
  assert.equal(hubDelta.truncated, false);
  const hubEnvelope = hubDelta.items[0] as Record<string, unknown>;
  assert.equal(hubEnvelope.since_revision, "5");
  assert.equal(hubEnvelope.upper_revision, "10");
  assert.equal(hubEnvelope.has_changes, true);
  assert.equal(JSON.stringify(hubEnvelope).includes("sk-leak-999"), false);
  assert.equal(JSON.stringify(hubEnvelope).includes(hiddenJobNodeId), false);
  const hubNodes = hubEnvelope.upsert_nodes as Array<Record<string, unknown>>;
  assert.equal(hubNodes.length, 2);
  assert.equal(hubNodes.find((n) => n.id === FACT)?.source_role, "audit");
  assert.deepEqual(hubDelta.referable_ids.sort(), [FACT, FINDING_NODE].sort());

  // Verify scope blindly redacts maker title, summary and severity on finding nodes & findings
  const verifyDelta = projectScopedGraphDelta({ source, sinceRevision: "5", scope: "verify", limit: 20 });
  const verifyJson = JSON.stringify(verifyDelta);
  assert.equal(verifyJson.includes("Maker secret title"), false);
  assert.equal(verifyJson.includes("maker detailed guess"), false);
  assert.equal(verifyJson.includes("critical"), false);
  const verifyEnvelope = verifyDelta.items[0] as Record<string, unknown>;
  const verifyFindings = verifyEnvelope.changed_findings as Array<Record<string, unknown>>;
  assert.equal(verifyFindings[0]?.blind_redacted, true);

  // Cursor gap (below floor or above upper) throws retryable ControlInputError
  for (const badCursor of ["4", "11"]) {
    assert.throws(
      () => projectScopedGraphDelta({ source, sinceRevision: badCursor, scope: "hub" }),
      (error: unknown) => {
        assert.ok(error instanceof ControlInputError);
        assert.equal(error.code, "graph_query_cursor_gap");
        assert.equal(error.retryable, true);
        return true;
      },
    );
  }
});

test("#1580 executeGraphQuery kind=delta passes scope, updates projected_node_ids and accounts bytes", async () => {
  const store = memoryStore(fixtureGraph());
  let capturedScope: string | undefined;
  let capturedSince: string | undefined;
  store.loadCanvasDelta = async (_canvasId, sinceRevision, scope, limit) => {
    capturedSince = sinceRevision;
    capturedScope = scope;
    return projectScopedGraphDelta({
      source: {
        canvasId: CANVAS,
        upperRevision: "9",
        floorRevision: "0",
        rows: [
          {
            revision: "9",
            entity_type: "node",
            entity_id: FACT,
            op: "upsert",
            projection_json: {
              id: FACT,
              node_type: "fact",
              title: "new delta fact",
              status: "open",
              verification_status: "verified",
              body_json: { description: "observed" },
            },
          },
        ],
        findings: [],
      },
      sinceRevision,
      scope,
      limit,
    });
  };
  const live = new Set<string>();
  const result = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "delta", since_revision: "8" },
    scope: "hub",
    store,
    liveProjectedIds: live,
  });
  assert.equal(capturedScope, "hub");
  assert.equal(capturedSince, "8");
  assert.equal(result.kind, "delta");
  assert.deepEqual(result.referable_ids, [FACT]);
  assert.equal(live.has(FACT), true);
  assert.deepEqual(store.snapshot().projected_node_ids, [FACT]);
});

test("#1580 stableJsonStringify and composeStablePrompt keep static prompt prefix byte-identical", () => {
  const a = stableJsonStringify({ z: 1, a: { d: 4, b: [3, 2, 1] } });
  const b = stableJsonStringify({ a: { b: [3, 2, 1], d: 4 }, z: 1 });
  assert.equal(a, b);

  const round1 = composeStablePrompt({
    staticPrefix: ["## 协议\n规则固定", "## 目标\n完成审计"],
    dynamicSuffix: ["## 画布（YAML）\ncanvas_revision: \"1\"\nnodes: []", "当轮事件：job_1 completed"],
  });
  const round2 = composeStablePrompt({
    staticPrefix: ["## 协议\n规则固定", "## 目标\n完成审计"],
    dynamicSuffix: ["## 画布（YAML）\ncanvas_revision: \"7\"\nnodes:\n  - id: f1", "当轮事件：job_2 completed"],
  });
  assert.equal(round1.prefixSha256, round2.prefixSha256);
  assert.equal(round1.staticPrefix, round2.staticPrefix);
  assert.equal(extractStaticPromptPrefix(round1.prompt).prefixSha256, round2.prefixSha256);
  assert.notEqual(round1.prompt, round2.prompt);
});

test("#1580 P1-1 delta paginates 51 changes by delivered_revision without skipping any record and preserves cursor on byte-limit rejection", async () => {
  const rows = Array.from({ length: 51 }, (_, idx) => {
    const rev = idx + 1;
    const nodeId = id(500 + rev);
    return {
      revision: String(rev),
      entity_type: "node" as const,
      entity_id: nodeId,
      op: "upsert" as const,
      projection_json: {
        id: nodeId,
        node_type: "fact",
        title: `fact-${rev}`,
        status: "open",
        verification_status: "unverified",
        body_json: { description: `observed-${rev}` },
        updated_at: "2026-12-13T00:00:00.000Z",
      },
    };
  });
  const baseSource: ScopedGraphDeltaSource = {
    canvasId: CANVAS,
    upperRevision: "51",
    floorRevision: "0",
    rows,
    findings: [],
    hubDecisionRevision: "hrev:5151515151515151",
  };

  // Page 1: cap=50 delivers revisions 1..50, sets delivered_revision="50" and MUST NOT issue hub_decision_revision
  const page1 = projectScopedGraphDelta({ source: baseSource, sinceRevision: "0", scope: "hub", limit: 50 });
  assert.equal(page1.truncated, true);
  assert.equal(page1.next_cursor, "50");
  assert.equal(page1.omitted.changes, 1);
  assert.equal(page1.hub_decision_revision, undefined);
  const env1 = page1.items[0] as Record<string, unknown>;
  assert.equal(env1.delivered_revision, "50");
  assert.equal(env1.upper_revision, "51");
  assert.equal(env1.has_more, true);
  assert.equal(env1.resync_required, false);
  const page1Nodes = env1.upsert_nodes as Array<Record<string, unknown>>;
  assert.equal(page1Nodes.length, 50);

  // Page 2: resume from delivered_revision="50" receives the 51st record and NOW issues the same-snapshot HREV
  const page2Source: ScopedGraphDeltaSource = {
    ...baseSource,
    rows: rows.filter((r) => BigInt(r.revision) > 50n),
  };
  const page2 = projectScopedGraphDelta({ source: page2Source, sinceRevision: "50", scope: "hub", limit: 50 });
  assert.equal(page2.truncated, false);
  assert.equal(page2.next_cursor, undefined);
  assert.equal(page2.hub_decision_revision, "hrev:5151515151515151");
  const env2 = page2.items[0] as Record<string, unknown>;
  assert.equal(env2.delivered_revision, "51");
  assert.equal(env2.has_more, false);
  const page2Nodes = env2.upsert_nodes as Array<Record<string, unknown>>;
  assert.equal(page2Nodes.length, 1);
  const combinedIds = new Set([...page1Nodes, ...page2Nodes].map((n) => String(n.id)));
  assert.equal(combinedIds.size, 51);

  // Through executeGraphQuery: incomplete page1 and resync_required MUST NOT emit HREV or fall back to loadHubDecisionRevision
  const pagingStore = memoryStore(fixtureGraph());
  pagingStore.loadCanvas = async () => {
    throw new Error("delta must never call loadCanvas");
  };
  pagingStore.loadHubDecisionRevision = async () => {
    throw new Error("delta must never fall back to out-of-snapshot loadHubDecisionRevision");
  };
  pagingStore.loadCanvasDelta = async (_canvasId, sinceRevision, scope, limit) => {
    if (sinceRevision === "99") {
      return projectScopedGraphDelta({
        source: {
          canvasId: CANVAS,
          upperRevision: "99",
          floorRevision: "0",
          sinceChangedAt: "2026-12-13T00:00:00.000Z",
          rows: [],
          findings: [
            {
              id: id(801),
              node_id: id(901),
              title: "f1",
              severity: "high",
              verify_status: "pending",
              disposition: "open",
              updated_at: "2026-12-13T00:01:00.000Z",
            },
            {
              id: id(802),
              node_id: id(902),
              title: "f2",
              severity: "high",
              verify_status: "pending",
              disposition: "open",
              updated_at: "2026-12-13T00:02:00.000Z",
            },
          ],
          hubDecisionRevision: "hrev:9999999999999999",
        },
        sinceRevision: "99",
        scope,
        limit,
      });
    }
    return projectScopedGraphDelta({
      source: sinceRevision === "50" ? page2Source : baseSource,
      sinceRevision,
      scope,
      limit,
    });
  };
  const qPage1 = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "delta", since_revision: "0", limit: 50 },
    scope: "hub",
    store: pagingStore,
  });
  assert.equal(qPage1.hub_decision_revision, undefined);
  assert.equal(qPage1.next_cursor, "50");

  const qResync = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "delta", since_revision: "99", limit: 1 },
    scope: "hub",
    store: pagingStore,
  });
  assert.equal((qResync.items[0] as Record<string, unknown>).resync_required, true);
  assert.equal(qResync.hub_decision_revision, undefined);

  const qPage2 = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "delta", since_revision: "50", limit: 50 },
    scope: "hub",
    store: pagingStore,
  });
  assert.equal(qPage2.hub_decision_revision, "hrev:5151515151515151");

  // Oversized byte payload rejects before authorizing referable_ids or persisting counters
  const oversizedStore = memoryStore(fixtureGraph());
  const live = new Set<string>();
  let saveCalls = 0;
  const origSave = oversizedStore.saveState;
  oversizedStore.saveState = async (...args) => {
    saveCalls += 1;
    await origSave(...args);
  };
  oversizedStore.loadCanvas = async () => {
    throw new Error("delta must never call loadCanvas");
  };
  oversizedStore.loadCanvasDelta = async () => ({
    items: [{ since_revision: "0", delivered_revision: "1", huge: "界".repeat(200_000) }],
    truncated: false,
    omitted: {},
    referable_ids: [FACT],
    hub_decision_revision: "hrev:1111111111111111",
  });
  await assert.rejects(
    () =>
      executeGraphQuery({
        jobId: JOB,
        canvasId: CANVAS,
        payload: { kind: "delta", since_revision: "0" },
        scope: "hub",
        store: oversizedStore,
        liveProjectedIds: live,
      }),
    (error: unknown) =>
      error instanceof PlatformRuntimeHandlerError &&
      error.rejection?.statusCode === 422 &&
      error.rejection?.errorCode === "graph_query_response_too_large",
  );
  assert.equal(saveCalls, 0);
  assert.equal(live.size, 0);
});

test("#1580 P1-2 delta surfaces human disposition changes via meta row and updated_at fallback", () => {
  const metaSource: ScopedGraphDeltaSource = {
    canvasId: CANVAS,
    upperRevision: "11",
    floorRevision: "0",
    rows: [
      {
        revision: "11",
        entity_type: "meta",
        entity_id: FINDING_ID,
        op: "upsert",
        projection_json: {
          kind: "finding_disposition",
          finding_id: FINDING_ID,
          node_id: FINDING_NODE,
          disposition: "rejected_fp",
          verify_status: "pending",
        },
      },
    ],
    findings: [
      {
        id: FINDING_ID,
        node_id: FINDING_NODE,
        title: "sample finding",
        severity: "high",
        verify_status: "pending",
        disposition: "rejected_fp",
        updated_at: "2026-12-13T01:00:00.000Z",
      },
    ],
  };
  const fromMeta = projectScopedGraphDelta({ source: metaSource, sinceRevision: "10", scope: "hub" });
  const envMeta = fromMeta.items[0] as Record<string, unknown>;
  assert.equal(envMeta.has_changes, true);
  assert.equal(envMeta.delivered_revision, "11");
  const metaFindings = envMeta.changed_findings as Array<Record<string, unknown>>;
  assert.equal(metaFindings.length, 1);
  assert.equal(metaFindings[0]?.disposition, "rejected_fp");

  // Even without a meta row, updated_at > sinceChangedAt fallback surfaces disposition change
  const fallbackSource: ScopedGraphDeltaSource = {
    canvasId: CANVAS,
    upperRevision: "10",
    floorRevision: "0",
    sinceChangedAt: "2026-12-13T00:30:00.000Z",
    rows: [],
    findings: metaSource.findings,
  };
  const fromFallback = projectScopedGraphDelta({ source: fallbackSource, sinceRevision: "10", scope: "hub" });
  const envFallback = fromFallback.items[0] as Record<string, unknown>;
  assert.equal(envFallback.has_changes, true);
  assert.equal((envFallback.changed_findings as Array<Record<string, unknown>>)[0]?.disposition, "rejected_fp");
});

test("#1580 P1-3 delta skips full loadCanvas and binds hub_decision_revision to the same snapshot", async () => {
  const store = memoryStore(fixtureGraph());
  let externalLiveHrev = "hrev:snap111111111111";
  store.loadCanvas = async () => {
    throw new Error("kind=delta must never invoke full loadCanvas");
  };
  store.loadHubDecisionRevision = async () => externalLiveHrev;
  store.loadCanvasDelta = async (_canvasId, sinceRevision, scope, limit) => {
    const projected = projectScopedGraphDelta({
      source: {
        canvasId: CANVAS,
        upperRevision: "5",
        floorRevision: "0",
        hubDecisionRevision: "hrev:snap111111111111",
        rows: [
          {
            revision: "5",
            entity_type: "node",
            entity_id: FACT,
            op: "upsert",
            projection_json: {
              id: FACT,
              node_type: "fact",
              title: "snap1 fact",
              status: "open",
              body_json: { description: "captured at snap1" },
            },
          },
        ],
        findings: [],
      },
      sinceRevision,
      scope,
      limit,
    });
    // Simulate a concurrent write advancing the external HREV immediately after snapshot read
    externalLiveHrev = "hrev:snap222222222222";
    return projected;
  };
  const result = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "delta", since_revision: "4" },
    scope: "hub",
    store,
  });
  assert.equal(
    result.hub_decision_revision,
    "hrev:snap111111111111",
    "delta must return the HREV captured in the same snapshot rather than a later concurrent HREV",
  );
});

test("#1725 GraphQueryPayload 严格校验 findings 的 scope/query/location 并继续拒绝 canvas_id/project_id", () => {
  assert.equal(
    GraphQueryPayload.safeParse({
      kind: "findings",
      scope: "project",
      query: "crbug 40068234",
      location: "third_party/blink/node.cc:120",
      limit: 10,
    }).success,
    true,
  );
  assert.equal(GraphQueryPayload.safeParse({ kind: "findings", scope: "canvas" }).success, true);
  assert.equal(GraphQueryPayload.safeParse({ kind: "findings", scope: "global" }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "findings", scope: "project", project_id: CANVAS }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "findings", scope: "project", canvas_id: CANVAS }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "overview", scope: "project" }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "index", query: "crbug" }).success, false);
  assert.equal(GraphQueryPayload.safeParse({ kind: "node", ids: [FACT], location: "a.cc" }).success, false);
});

test("#1725 graph_query(kind=findings, scope=project) 跳过全图加载、拒绝 verify 盲审且跨画布条目不入 referable_ids", async () => {
  const store = memoryStore(fixtureGraph());
  store.loadCanvas = async () => {
    throw new Error("scope=project findings lookup must not load the whole Canvas");
  };
  const crossFindingId = id(901);
  store.loadProjectFindings = async (jobId, canvasId, input) => {
    assert.equal(jobId, JOB);
    assert.equal(canvasId, CANVAS);
    assert.equal(input.scope, "project");
    assert.equal(input.query, "crbug 40068234");
    return {
      items: [
        {
          finding_id: crossFindingId,
          canvas_id: id(902),
          same_canvas: false,
          title: "往轮已排除的同源缺陷（crbug 40068234）",
          location: "third_party/blink/node.cc:120",
          severity: "high",
          verify_status: "refuted",
          disposition: "rejected_fp",
          duplicate_of: null,
          canonical_finding_id: crossFindingId,
          is_canonical: true,
          created_at: "2026-12-01T00:00:00.000Z",
          matched_anchors: ["bug:40068234"],
          match_reasons: ["upstream_anchor"],
        },
        {
          finding_id: FINDING_ID,
          node_id: FINDING_NODE,
          canvas_id: CANVAS,
          same_canvas: true,
          title: "sample finding",
          location: "Foo.java:12",
          severity: "high",
          verify_status: "pending",
          disposition: "open",
          duplicate_of: null,
          canonical_finding_id: FINDING_ID,
          is_canonical: true,
          created_at: "2026-12-02T00:00:00.000Z",
        },
      ],
      truncated: false,
      omitted: {},
      referable_ids: [FINDING_NODE],
    };
  };

  const live = new Set<string>();
  const result = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "findings", scope: "project", query: "crbug 40068234", limit: 10 },
    scope: "agent",
    store,
    liveProjectedIds: live,
  });
  assert.equal(result.accepted, true);
  assert.equal(result.kind, "findings");
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.referable_ids, [FINDING_NODE], "只有本画布节点可进入 referable_ids");
  assert.equal(live.has(crossFindingId), false, "跨画布 finding id 不得进入可引用集合");

  // verify 盲审 scope 严禁跨画布查重
  await assert.rejects(
    () =>
      executeGraphQuery({
        jobId: JOB,
        canvasId: CANVAS,
        payload: { kind: "findings", scope: "project", query: "crbug 40068234" },
        scope: "verify",
        store,
      }),
    (error: unknown) =>
      error instanceof PlatformRuntimeHandlerError && error.rejection?.errorCode === "invalid_payload",
  );
});

test("#2055 / #2146 盲审拒绝项目级列表和详情后，按同一条反馈改查当前画布", async () => {
  for (const context of [
    { roleName: "review", isolationMode: "standard" },
    { jobType: "review" },
    { jobType: "verify" },
    { roleName: "audit", isolationMode: "independent_review" },
    { jobType: "verify_finding", roleName: "audit", isolationMode: "standard" },
  ] as const) {
    const store = memoryStore(fixtureGraph());
    store.loadProjectFindings = async () => assert.fail("盲审不得读取项目 Finding 列表");
    store.loadProjectFindingDetail = async () => assert.fail("盲审不得读取项目 Finding 详情或报告");
    const job = { jobId: JOB, canvasId: CANVAS, store, ...context };
    for (const payload of [
      { kind: "findings", scope: "project" },
      { kind: "finding_detail", scope: "project", finding_id: FINDING_ID },
    ]) {
      await assert.rejects(executeGraphQuery({ ...job, payload }), (error: unknown) => {
        assert.ok(error instanceof PlatformRuntimeHandlerError);
        assert.equal(error.code, "OPERATION_REJECTED");
        const rejection = error.rejection;
        assert.ok(rejection);
        assert.equal(rejection.statusCode, 422);
        const body = controlRuntimeRejection({
          ...rejection,
          operation: "graph_query",
          code: rejection.errorCode,
          message: error.message,
          rawInput: payload,
        });
        const note = buildAgentOperationNote({
          operationId: "graph_query", statusCode: rejection.statusCode, body: { ...body }, allowedOperationIds: ["graph_query"],
        });
        assert.equal(body.error_code, "invalid_payload");
        assert.equal(body.path, "scope");
        assert.equal(body.repair.category, "model_correctable");
        assert.equal(body.retryable, true);
        assert.match(body.error, /盲审.*项目级.*kind="findings".*scope="canvas".*当前画布/);
        assert.equal(body.repair.next_action, body.error);
        assert.equal(note, body.error);
        assert.doesNotMatch(note, /修复 Job 权限|request_human/);
        return true;
      });
    }
    assert.equal(store.snapshot().calls, 0);
    const local = await executeGraphQuery({ ...job, payload: { kind: "findings", scope: "canvas" } });
    assert.equal(local.items.length, 1);
    assert.deepEqual(local.referable_ids, [FINDING_NODE]);
  }
});

test("#1725 graph_query(kind=findings, scope=canvas) 支持按 query 与归一化 location 过滤", async () => {
  const graph = fixtureGraph();
  graph.findings.push({
    id: id(910),
    node_id: id(911),
    title: "Blink UAF in node teardown (crbug.com/40068234)",
    severity: "high",
    location: "chromium/src@9f8e7d6c5b4a:third_party/blink/node.cc:120",
    summary: "upstream bug 40068234",
    verify_status: "pending",
    imported: false,
  });
  graph.nodes.push(node({ id: id(911), type: "finding", title: "Blink UAF in node teardown (crbug.com/40068234)" }));
  const store = memoryStore(graph);
  const byAnchor = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "findings", query: "上游 Bug #40068234" },
    store,
  });
  assert.equal(byAnchor.items.length, 1);
  assert.equal((byAnchor.items[0] as { finding_id: string }).finding_id, id(910));

  const byLocation = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "findings", location: "third_party/blink/node.cc:120 (M159 9f8e7d6c5b4a)" },
    store,
  });
  assert.equal(byLocation.items.length, 1);
  assert.equal((byLocation.items[0] as { finding_id: string }).finding_id, id(910));
});

test("A-T2: workspace_snapshots and coverage_frontier project into hub/agent overview and stay isolated from verify/report", async () => {
  const snapshots = projectWorkspaceSnapshotsForScope(
    [
      {
        id: id(920),
        kind: "source_baseline",
        snapshot_version: 2,
        content_sha256: "a".repeat(64),
        origin: "agent",
        status: "active",
        file_count: 140,
        archive_bytes: 20480,
        source_meta_json: { source_revision: "main@abc1234" },
      },
      {
        id: id(921),
        kind: "analysis_context",
        snapshot_version: 1,
        content_sha256: "b".repeat(64),
        origin: "agent",
        status: "revoked",
        file_count: 3,
        archive_bytes: 512,
      },
    ],
    "hub",
  );
  assert.equal(snapshots.length, 1, "only active snapshots should be projected");
  assert.equal(snapshots[0]?.snapshot_id, id(920));
  assert.equal(snapshots[0]?.source_revision, "main@abc1234");
  assert.equal("blob_uri" in (snapshots[0] as unknown as Record<string, unknown>), false);
  assert.deepEqual(projectWorkspaceSnapshotsForScope([{ id: id(920), kind: "source_baseline", snapshot_version: 1, content_sha256: "a".repeat(64), status: "active" }], "verify"), []);
  assert.deepEqual(projectWorkspaceSnapshotsForScope([{ id: id(920), kind: "source_baseline", snapshot_version: 1, content_sha256: "a".repeat(64), status: "active" }], "report"), []);

  const coverage = projectCoverageFrontierForScope(
    {
      counts: { total: 4, untested: 1, in_progress: 1, tested: 1, blocked: 1, ruled_out: 0 },
      openRows: [
        { item_key: "POST /pay", surface_kind: "endpoint", status: "blocked", title: "缺少支付沙箱" },
        { item_key: "GET /me", surface_kind: "endpoint", status: "untested", title: "个人信息接口" },
        { item_key: "POST /login", surface_kind: "endpoint", status: "in_progress", title: "登录接口" },
      ],
    },
    "hub",
    2,
  );
  assert.ok(coverage);
  assert.deepEqual(coverage.open_items.map((i) => i.status), ["in_progress", "untested"]);
  assert.equal(coverage.omitted_open_items, 1);
  assert.equal(
    projectCoverageFrontierForScope(
      { counts: { total: 2, untested: 2, in_progress: 0, tested: 0, blocked: 0, ruled_out: 0 }, openRows: [] },
      "verify",
    ),
    null,
  );
  assert.equal(
    projectCoverageFrontierForScope(
      { counts: { total: 0, untested: 0, in_progress: 0, tested: 0, blocked: 0, ruled_out: 0 }, openRows: [] },
      "hub",
    ),
    null,
  );

  // graph_query overview: hub/agent sees both projections; verify strictly omits both
  const graph = fixtureGraph();
  graph.workspaceSnapshots = snapshots;
  graph.coverageFrontier = coverage;

  const hubOverview = projectOverview(graph, "hub");
  const hubItem = hubOverview.items[0] as Record<string, unknown>;
  assert.equal((hubItem.workspace_snapshots as unknown[]).length, 1);
  assert.ok(hubItem.coverage_frontier);

  const verifyOverview = projectOverview(graph, "verify");
  const verifyItem = verifyOverview.items[0] as Record<string, unknown>;
  assert.equal("workspace_snapshots" in verifyItem, false);
  assert.equal("coverage_frontier" in verifyItem, false);

  const store = memoryStore(graph);
  const executedVerify = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "overview" },
    scope: "verify",
    store,
  });
  const executedVerifyItem = executedVerify.items[0] as Record<string, unknown>;
  assert.equal("workspace_snapshots" in executedVerifyItem, false);
  assert.equal("coverage_frontier" in executedVerifyItem, false);
});

test("A-T2 P0: independent review role under agent graph scope filters out maker analysis_context and agent build cache", async () => {
  const mixedRows = [
    {
      id: id(930),
      kind: "source_baseline",
      snapshot_version: 1,
      content_sha256: "1".repeat(64),
      origin: "agent",
      status: "active",
      file_count: 100,
      archive_bytes: 4096,
    },
    {
      id: id(931),
      kind: "build_and_index_cache",
      snapshot_version: 1,
      content_sha256: "2".repeat(64),
      origin: "agent",
      status: "active",
      file_count: 50,
      archive_bytes: 8192,
    },
    {
      id: id(932),
      kind: "build_and_index_cache",
      snapshot_version: 2,
      content_sha256: "3".repeat(64),
      origin: "system",
      status: "active",
      file_count: 60,
      archive_bytes: 9000,
    },
    {
      id: id(933),
      kind: "analysis_context",
      snapshot_version: 1,
      content_sha256: "4".repeat(64),
      origin: "agent",
      status: "active",
      file_count: 5,
      archive_bytes: 1024,
    },
  ];

  // audit role sees all 4 active snapshots
  const auditProjected = projectWorkspaceSnapshotsForScope(mixedRows, "agent", 8, {
    roleKind: "role",
    roleName: "audit",
  });
  assert.equal(auditProjected.length, 4);

  // review role (independent reviewer) must NEVER see analysis_context or agent build_and_index_cache
  const reviewProjected = projectWorkspaceSnapshotsForScope(mixedRows, "agent", 8, {
    roleKind: "role",
    roleName: "review",
  });
  assert.deepEqual(
    reviewProjected.map((item) => item.snapshot_id),
    [id(930), id(932)],
  );

  // Defense-in-depth in projectOverview & executeGraphQuery even when loadCanvas returns unfiltered snapshots
  const graph = fixtureGraph();
  graph.workspaceSnapshots = auditProjected;
  const reviewOverview = projectOverview(graph, "agent", { roleKind: "role", roleName: "review" });
  const reviewSnapshots = (reviewOverview.items[0] as Record<string, unknown>).workspace_snapshots as Array<{
    snapshot_id: string;
    kind: string;
    origin: string;
  }>;
  assert.deepEqual(
    reviewSnapshots.map((item) => item.snapshot_id),
    [id(930), id(932)],
  );

  let capturedLoadOptions: { scope?: string; roleKind?: string | null; roleName?: string | null } | undefined;
  const store = memoryStore(graph);
  const baseLoadCanvas = store.loadCanvas.bind(store);
  store.loadCanvas = async (canvasId, excludeJobId, options) => {
    capturedLoadOptions = options;
    return baseLoadCanvas(canvasId, excludeJobId, options);
  };
  const executedReview = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "overview" },
    scope: "agent",
    roleKind: "role",
    roleName: "review",
    store,
  });
  assert.deepEqual(capturedLoadOptions, { scope: "agent", roleKind: "role", roleName: "review" });
  const executedReviewSnapshots = (executedReview.items[0] as Record<string, unknown>).workspace_snapshots as Array<{
    snapshot_id: string;
  }>;
  assert.deepEqual(
    executedReviewSnapshots.map((item) => item.snapshot_id),
    [id(930), id(932)],
  );

  // 执行器传入冻结角色和隔离模式，不能从查询参数取值。
  const executorSource = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  assert.match(executorSource, /buildGraphSnapshot\(canvasId,\s*graphScope,\s*\{[\s\S]*?roleKind:\s*snapshot\.role_kind,\s*roleName:\s*snapshot\.name,/);
  assert.match(executorSource, /const isolationMode = snapshot\.shared_assets_isolation_mode \?\? snapshot\.shared_assets_policy\?\.isolation_mode \?\? null;/);
  assert.match(executorSource, /executeGraphQuery\(\{[\s\S]*?scope:\s*graphScope \?\? "agent",\s*jobType:\s*type,\s*roleKind:\s*snapshot\.role_kind,\s*roleName:\s*snapshot\.name,\s*isolationMode,/);
});

test("#2017 finding_detail schema, secret stripping, blind-scope rejection, referable isolation, and budget", async () => {
  // 1. 严格契约校验
  assert.equal(
    GraphQueryPayload.safeParse({ kind: "finding_detail", scope: "project", finding_id: FINDING_ID }).success,
    true,
  );
  assert.equal(GraphQueryPayload.safeParse({ kind: "finding_detail", finding_id: FINDING_ID }).success, false);
  assert.equal(
    GraphQueryPayload.safeParse({ kind: "finding_detail", scope: "canvas", finding_id: FINDING_ID }).success,
    false,
  );
  assert.equal(GraphQueryPayload.safeParse({ kind: "finding_detail", scope: "project" }).success, false);
  assert.equal(
    GraphQueryPayload.safeParse({
      kind: "finding_detail",
      scope: "project",
      finding_id: FINDING_ID,
      project_id: id(99),
    }).success,
    false,
  );
  assert.equal(
    GraphQueryPayload.safeParse({
      kind: "finding_detail",
      scope: "project",
      finding_id: FINDING_ID,
      canvas_id: CANVAS,
    }).success,
    false,
  );
  assert.equal(
    GraphQueryPayload.safeParse({
      kind: "finding_detail",
      scope: "project",
      finding_id: FINDING_ID,
      query: "foo",
    }).success,
    false,
  );
  assert.equal(
    GraphQueryPayload.safeParse({
      kind: "finding_detail",
      scope: "project",
      finding_id: FINDING_ID,
      limit: 5,
    }).success,
    false,
  );

  // 2. stripFindingDetailSecrets 过滤全部 7 类凭据键
  const sanitized = stripFindingDetailSecrets({
    keep: "ok",
    token: "t",
    secret: "s",
    password: "p",
    authorization: "Bearer x",
    credential: "c",
    api_key: "k1",
    "api-key": "k2",
    cookie: "sid=1",
    nested: { accessToken: "t2", okNested: 1 },
  }) as Record<string, unknown>;
  assert.deepEqual(sanitized, { keep: "ok", nested: { okNested: 1 } });

  // 3. projectProjectFindingDetail 字段白名单、报告优先与截断
  const baseRow = {
    id: FINDING_ID,
    title: "低危原语",
    severity: "low",
    profile: "security.vulnerability",
    category: "info_leak",
    tags_json: ["primitive"],
    location: "acme/app:src/auth/info.ts:12",
    summary: "原始摘要",
    evidence_refs_json: [{ path: "ev/1.log", token: "should-strip", api_key: "strip-me" }],
    verify_status: "pending",
    disposition: "open",
    origin_job_id: id(20),
    origin_canvas_id: id(21),
    report_version: 2,
    markdown_uri: "reports/f1.md",
    markdown_sha256: "abc",
    raw_json: { leaked: "must-not-appear" },
  };
  const fromReport = projectProjectFindingDetail({
    row: baseRow,
    currentCanvasId: CANVAS,
    reportMarkdown: "R".repeat(GRAPH_QUERY_LIMITS.findingDetailChars + 25),
  });
  assert.equal(fromReport.item.content_source, "finding_report");
  assert.equal(fromReport.item.report_version, 2);
  assert.equal(fromReport.item.same_canvas, false);
  assert.equal(fromReport.item.summary?.length, GRAPH_QUERY_LIMITS.findingDetailChars);
  assert.equal(fromReport.truncated, true);
  assert.equal(fromReport.omitted.summary_chars, 25);
  assert.deepEqual(fromReport.item.evidence_refs, [{ path: "ev/1.log" }]);
  assert.equal("raw_json" in fromReport.item, false);
  assert.equal("node_id" in fromReport.item, false);

  const fallback = projectProjectFindingDetail({
    row: baseRow,
    currentCanvasId: id(21),
    reportFallbackReason: "sha256_mismatch",
  });
  assert.equal(fallback.item.content_source, "finding_summary");
  assert.equal(fallback.item.same_canvas, true);
  assert.equal(fallback.item.summary, "原始摘要");
  assert.equal(fallback.omitted.report_fallback, 1);

  // 4. executeGraphQuery：verify 盲审 422 拒绝、不读 loadCanvas、强制 referable_ids 为空、防御脱敏、预算计数
  let loadCanvasCalled = false;
  const store = memoryStore(fixtureGraph());
  store.loadCanvas = async () => {
    loadCanvasCalled = true;
    return fixtureGraph();
  };
  store.loadProjectFindingDetail = async () => ({
    items: [{
      ...fromReport.item,
      summary: "short summary",
      cookie: "leak-cookie",
      authorization: "Bearer leak",
    } as unknown as Record<string, unknown>],
    truncated: false,
    omitted: {},
    referable_ids: [FINDING_ID, FACT],
  });

  await assert.rejects(
    () => executeGraphQuery({
      jobId: JOB,
      canvasId: CANVAS,
      payload: { kind: "finding_detail", scope: "project", finding_id: FINDING_ID },
      scope: "verify",
      store,
    }),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError && err.rejection?.statusCode === 422,
  );
  await assert.rejects(
    () => executeGraphQuery({
      jobId: JOB,
      canvasId: CANVAS,
      payload: { kind: "finding_detail", scope: "project", finding_id: FINDING_ID },
      scope: "agent",
      roleName: "verify",
      store,
    }),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError && err.rejection?.statusCode === 422,
  );

  const ok = await executeGraphQuery({
    jobId: JOB,
    canvasId: CANVAS,
    payload: { kind: "finding_detail", scope: "project", finding_id: FINDING_ID },
    scope: "hub",
    store,
    maxCalls: 2,
    maxBytes: 10_000,
  });
  assert.equal(loadCanvasCalled, false);
  assert.deepEqual(ok.referable_ids, []);
  assert.equal(ok.budget.calls_left, 1);
  assert.equal(typeof ok.budget.bytes_left, "number");
  const item = ok.items[0] as Record<string, unknown>;
  assert.equal("cookie" in item, false);
  assert.equal("authorization" in item, false);

  // 跨项目/不存在错误映射为 422 invalid_payload
  store.loadProjectFindingDetail = async () => {
    throw new ControlInputError("invalid_payload", "未在当前项目中找到目标 Finding；跨项目 Finding 不允许查询。", "finding_id");
  };
  await assert.rejects(
    () => executeGraphQuery({
      jobId: JOB,
      canvasId: CANVAS,
      payload: { kind: "finding_detail", scope: "project", finding_id: FINDING_ID },
      scope: "hub",
      store,
      maxCalls: 5,
      maxBytes: 10_000,
    }),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError && err.rejection?.statusCode === 422,
  );

  // 次数预算耗尽拒绝
  await assert.rejects(
    () => executeGraphQuery({
      jobId: JOB,
      canvasId: CANVAS,
      payload: { kind: "finding_detail", scope: "project", finding_id: FINDING_ID },
      scope: "hub",
      store,
      maxCalls: 1,
      maxBytes: 10_000,
    }),
    (err: unknown) => err instanceof PlatformRuntimeHandlerError && err.rejection?.errorCode === "graph_query_budget_exceeded",
  );
});
