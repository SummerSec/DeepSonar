import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import {
  CompletionPolicy,
  EmitFactDirectPayload,
  EmitFactPayload,
  FactPayload,
  FactPreconditions,
  ListCoverageFrontierPayload,
  PlanV2,
  UpsertCoverageItemsPayload,
  VERIFY_REPORT_PLATFORM_TOOLS,
  resolvePlanConvergenceMode,
} from "@deepsonar/shared-types";
import { requiredScopeForRoute } from "../../auth.js";
import { projectedFactPreconditions } from "../../graph.js";
import { projectNodeBody } from "../../graph-query.js";
import { factProposalToArtifact } from "../artifacts/model.js";
import { hubDecisionRevisionFromState } from "../hub-orchestration/decision-revision.js";
import { applyPlanObjectivePatch, type PersistedPlanObjective, type PlanExecutionState } from "../plan-protocol/objective.js";
import {
  COVERAGE_DEDUPE_HINT_MAX_CANVAS_IDS,
  buildCoverageDedupeHint,
  escapeCoverageLikePattern,
  evaluateCoverageCloseGateFromState,
  isPlanBudgetExhausted,
  isValidCoverageStatusTransition,
  summarizeCoverageStatusRows,
} from "./model.js";
import { listProjectCoverageFrontier, type CoverageDb } from "./store.js";
import { executeAgentListCoverageFrontier, isBlindCoverageScope } from "./runtime-bridge.js";
import { registerCanvasCoverageRoutes } from "./routes.js";

const OBJECTIVE_ID = "00000000-0000-4000-8000-000000000101";
const PLAN_JOB_ID = "00000000-0000-4000-8000-000000000102";
const FACT_ID = "00000000-0000-4000-8000-000000000103";

function makeObjective(convergenceMode: "reachability" | "coverage"): PersistedPlanObjective {
  return {
    v: 1,
    objective_id: OBJECTIVE_ID,
    revision: "1",
    origin: "user",
    require_operator_attestation: true,
    goal: "Audit every exposed API endpoint with evidence",
    completion: CompletionPolicy.parse({
      mode: "all_tasks",
      convergence_mode: convergenceMode,
      description: "All target surfaces must be audited and evidenced",
      required_outputs: ["coverage-ledger"],
    }),
    budget: {
      max_tasks: 5,
      max_rounds: 4,
      max_no_progress_rounds: 2,
      max_parallel_tasks: 2,
    },
    input_sha256: "a".repeat(64),
    status: "active",
    updated_at: "2026-12-13T00:00:00.000Z",
  };
}

function makeExecution(overrides?: Partial<PlanExecutionState>): PlanExecutionState {
  return {
    v: 1,
    objective_id: OBJECTIVE_ID,
    objective_revision: "1",
    plan_job_id: PLAN_JOB_ID,
    route_revision: "1",
    lifetime_tasks_dispatched: 1,
    lifetime_rounds: 1,
    no_progress_rounds: 0,
    last_progress_at: "2026-12-13T00:00:00.000Z",
    stop_reason: null,
    stopped_at: null,
    ...overrides,
  };
}

test("#1579 CompletionPolicy defaults to reachability with zero extra required fields and locks coverage in CAS", () => {
  const defaultPolicy = CompletionPolicy.parse({
    mode: "all_tasks",
    description: "Ordinary reachability task without extra inputs",
  });
  assert.equal(defaultPolicy.convergence_mode, undefined);
  assert.equal(resolvePlanConvergenceMode(defaultPolicy), "reachability");

  const coveragePolicy = CompletionPolicy.parse({
    mode: "all_tasks",
    convergence_mode: "coverage",
    description: "Exhaustive surface coverage goal",
  });
  assert.equal(coveragePolicy.convergence_mode, "coverage");

  assert.equal(
    CompletionPolicy.safeParse({
      mode: "all_tasks",
      convergence_mode: "exhaustive",
      description: "Invalid mode should be rejected",
    }).success,
    false,
  );

  // User CAS stores coverage_mode durably
  const applied = applyPlanObjectivePatch({
    title: "Coverage Task",
    target: { kind: "source" },
    patch: {
      expected_revision: null,
      goal: "Cover all administrative API endpoints",
      completion: coveragePolicy,
      budget: { max_tasks: 6, max_rounds: 4, max_no_progress_rounds: 2, max_parallel_tasks: 2 },
    },
  });
  assert.equal(applied.objective.completion.convergence_mode, "coverage");

  // PlanV2 validates convergence_mode identically
  const parsedPlan = PlanV2.safeParse({
    v: 2,
    objective_id: applied.objective.objective_id,
    objective_revision: applied.objective.revision,
    route_revision: "1",
    goal: applied.objective.goal,
    tasks: [
      {
        id: "explore-surface",
        title: "Enumerate admin API endpoints",
        role: "explore",
        description: "Map all admin routes and register coverage items",
        prompt: "Inspect routing table and register every admin endpoint via upsert_coverage_items",
        expected_outputs: ["endpoint inventory"],
      },
    ],
    completion: applied.objective.completion,
    budget: applied.objective.budget,
  });
  assert.equal(parsedPlan.success, true);
  if (parsedPlan.success) {
    assert.equal(parsedPlan.data.completion.convergence_mode, "coverage");
  }
});

test("#1579 FactPreconditions strict validation, reject-fix-accept loop, and graph/artifact projection", () => {
  // Reject empty preconditions and unknown keys
  assert.equal(FactPreconditions.safeParse({}).success, false);
  assert.equal(FactPreconditions.safeParse({ identity: "guest", unknown_flag: true }).success, false);
  assert.equal(
    EmitFactPayload.safeParse({
      title: "Admin API returned 403",
      description: "Anonymous request received HTTP 403 on POST /api/admin/export",
      preconditions: {},
    }).success,
    false,
  );

  // Fixed payload accepted across FactPayload, EmitFactDirectPayload, EmitFactPayload
  const validFact = {
    title: "Admin API returned 403 under anonymous identity",
    description: "Anonymous request received HTTP 403 on POST /api/admin/export; privileged roles remain untested.",
    preconditions: {
      identity: "anonymous",
      role: "guest",
      environment: "staging-default",
      request_context: "POST /api/admin/export without session cookie",
      blocking_reason: "HTTP 403 Forbidden",
      untested_dimensions: ["tenant_member", "project_admin"],
    },
  };
  for (const schema of [FactPayload, EmitFactDirectPayload, EmitFactPayload]) {
    const res = schema.safeParse(validFact);
    assert.equal(res.success, true);
  }

  // Artifact & Graph projections retain preconditions without losing untested dimensions
  const artifact = factProposalToArtifact(FactPayload.parse(validFact));
  assert.deepEqual(artifact.body.preconditions, validFact.preconditions);

  const projected = projectedFactPreconditions({ preconditions: validFact.preconditions });
  assert.equal(projected?.identity, "anonymous");
  assert.deepEqual(projected?.untested_dimensions, ["tenant_member", "project_admin"]);

  const nodeProjection = projectNodeBody(
    [
      {
        id: FACT_ID,
        node_type: "fact",
        title: validFact.title,
        body_json: { description: validFact.description, preconditions: validFact.preconditions },
        status: "open",
        verification_status: "unverified",
        job_id: null,
        created_at: "2026-12-13T00:00:00.000Z",
      },
    ],
    [],
    [FACT_ID],
  );
  const firstNode = nodeProjection.items[0] as Record<string, unknown>;
  assert.deepEqual((firstNode.preconditions as Record<string, unknown>).untested_dimensions, [
    "tenant_member",
    "project_admin",
  ]);
});

test("#1579 Coverage payload validation, state transitions, and tool/route authorization boundaries", () => {
  // Valid payload passes
  assert.equal(
    UpsertCoverageItemsPayload.safeParse({
      items: [
        { item_key: "POST /api/v1/orders", surface_kind: "endpoint", status: "untested" },
        { item_key: "authz/tenant-isolation", surface_kind: "boundary", status: "in_progress" },
      ],
    }).success,
    true,
  );
  // Reject duplicate keys and forbidden scope overrides (canvas_id/project_id)
  assert.equal(
    UpsertCoverageItemsPayload.safeParse({
      items: [
        { item_key: "POST /api/v1/orders", surface_kind: "endpoint", status: "untested" },
        { item_key: "POST /api/v1/orders ", surface_kind: "endpoint", status: "tested" },
      ],
    }).success,
    false,
  );
  assert.equal(
    UpsertCoverageItemsPayload.safeParse({
      canvas_id: "cross-canvas",
      items: [{ item_key: "x", surface_kind: "endpoint", status: "untested" }],
    }).success,
    false,
  );
  assert.equal(ListCoverageFrontierPayload.safeParse({ status: "untested", limit: 25 }).success, true);
  assert.equal(ListCoverageFrontierPayload.safeParse({ canvas_id: "other" }).success, false);

  // State machine rules
  assert.equal(isValidCoverageStatusTransition("untested", "in_progress"), true);
  assert.equal(isValidCoverageStatusTransition("in_progress", "tested"), true);
  assert.equal(isValidCoverageStatusTransition("blocked", "in_progress"), true);
  assert.equal(isValidCoverageStatusTransition("tested", "in_progress"), true);
  assert.equal(isValidCoverageStatusTransition("ruled_out", "in_progress"), true);
  // Disallowed direct jumps
  assert.equal(isValidCoverageStatusTransition("tested", "untested"), false);
  assert.equal(isValidCoverageStatusTransition("tested", "ruled_out"), false);
  assert.equal(isValidCoverageStatusTransition("ruled_out", "tested"), false);
  assert.equal(isValidCoverageStatusTransition("blocked", "untested"), false);

  // System roles verify/report never get write access to coverage frontier
  assert.equal(VERIFY_REPORT_PLATFORM_TOOLS.includes("upsert_coverage_items"), false);
  assert.equal(requiredScopeForRoute("GET", "/canvases/:id/coverage"), "tasks:read");
});

test("#1579 Coverage close gate blocks only coverage mode with open items and remaining budget", () => {
  const openCounts = summarizeCoverageStatusRows([
    { status: "untested", count: 2 },
    { status: "in_progress", count: 1 },
    { status: "tested", count: 3 },
  ]);
  const closedCounts = summarizeCoverageStatusRows([
    { status: "tested", count: 4 },
    { status: "blocked", count: 1 },
    { status: "ruled_out", count: 1 },
  ]);

  // reachability mode never blocks even with open items
  const reachabilityEval = evaluateCoverageCloseGateFromState({
    objective: makeObjective("reachability"),
    execution: makeExecution(),
    counts: openCounts,
  });
  assert.equal(reachabilityEval.blocked, false);
  assert.deepEqual(reachabilityEval.blockers, []);

  // No objective defaults to reachability
  const noObjEval = evaluateCoverageCloseGateFromState({
    objective: null,
    execution: null,
    counts: openCounts,
  });
  assert.equal(noObjEval.blocked, false);

  // coverage mode + open items + remaining budget -> blocked
  const coverageBlocked = evaluateCoverageCloseGateFromState({
    objective: makeObjective("coverage"),
    execution: makeExecution(),
    counts: openCounts,
  });
  assert.equal(coverageBlocked.blocked, true);
  assert.deepEqual(coverageBlocked.blockers, ["coverage_frontier_incomplete"]);
  assert.equal(coverageBlocked.summary.untested, 2);
  assert.equal(coverageBlocked.summary.in_progress, 1);

  // coverage mode + cleared frontier -> unblocked
  const coverageCleared = evaluateCoverageCloseGateFromState({
    objective: makeObjective("coverage"),
    execution: makeExecution(),
    counts: closedCounts,
  });
  assert.equal(coverageCleared.blocked, false);

  // coverage mode + budget exhausted -> unblocked so existing gates can settle
  assert.equal(isPlanBudgetExhausted(makeObjective("coverage"), makeExecution({ lifetime_tasks_dispatched: 5 })), true);
  assert.equal(isPlanBudgetExhausted(makeObjective("coverage"), makeExecution({ stop_reason: "budget_exhausted" })), true);
  assert.equal(isPlanBudgetExhausted(makeObjective("coverage"), makeExecution({ stop_reason: "no_progress" })), true);
  // stop_reason=complete is a completion claim, NOT budget exhaustion: coverage gate MUST still block open items
  assert.equal(isPlanBudgetExhausted(makeObjective("coverage"), makeExecution({ stop_reason: "complete" })), false);
  const completeClaimBlocked = evaluateCoverageCloseGateFromState({
    objective: makeObjective("coverage"),
    execution: makeExecution({ stop_reason: "complete" }),
    counts: openCounts,
  });
  assert.equal(completeClaimBlocked.blocked, true);
  assert.deepEqual(completeClaimBlocked.blockers, ["coverage_frontier_incomplete"]);

  const budgetExhausted = evaluateCoverageCloseGateFromState({
    objective: makeObjective("coverage"),
    execution: makeExecution({ lifetime_rounds: 4 }),
    counts: openCounts,
  });
  assert.equal(budgetExhausted.budget_exhausted, true);
  assert.equal(budgetExhausted.blocked, false);
});

test("#1579 hubDecisionRevisionFromState reacts deterministically to coverage frontier transitions", () => {
  const baseState = {
    jobs: [],
    nodes: [],
    findings: [],
    humanRequests: [],
    workspaceSnapshots: [],
    coverageItems: [
      { id: "cov-2", item_key: "GET /b", status: "untested", evidence_fact_id: null, updated_at: "2026-12-13T00:00:00.000Z" },
      { id: "cov-1", item_key: "GET /a", status: "in_progress", evidence_fact_id: null, updated_at: "2026-12-13T00:00:00.000Z" },
    ],
  };
  const rev1 = hubDecisionRevisionFromState(baseState);
  const revReordered = hubDecisionRevisionFromState({
    ...baseState,
    coverageItems: [...baseState.coverageItems].reverse(),
  });
  assert.equal(rev1, revReordered);

  const revTransitioned = hubDecisionRevisionFromState({
    ...baseState,
    coverageItems: [
      baseState.coverageItems[0]!,
      { ...baseState.coverageItems[1]!, status: "tested", evidence_fact_id: FACT_ID, updated_at: "2026-12-13T00:05:00.000Z" },
    ],
  });
  assert.notEqual(revTransitioned, rev1);
});

test("#1849 P2-2 项目级共享覆盖面视图契约、LIKE 转义与跨画布去重提示", () => {
  // scope="canvas"（默认）上限 100，禁止 q
  assert.equal(ListCoverageFrontierPayload.safeParse({ status: "untested", limit: 100 }).success, true);
  assert.equal(ListCoverageFrontierPayload.safeParse({ status: "untested", limit: 101 }).success, false);
  assert.equal(ListCoverageFrontierPayload.safeParse({ q: "/api/" }).success, false);
  // scope="project" 支持 q，上限 200，仍禁止 canvas_id / project_id / 未知 scope
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "project", q: "/api/orders", limit: 200 }).success, true);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "project", limit: 201 }).success, false);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "global" }).success, false);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "project", project_id: "p1" }).success, false);
  assert.equal(ListCoverageFrontierPayload.safeParse({ scope: "project", canvas_id: "c1" }).success, false);

  // LIKE 通配符安全转义
  assert.equal(escapeCoverageLikePattern("a%b_c\\d"), "a\\%b\\_c\\\\d");

  // 跨画布去重提示截断 canvas_ids 上限、汇总真实五态并判定 already_covered
  const manyCanvases = Array.from({ length: COVERAGE_DEDUPE_HINT_MAX_CANVAS_IDS + 5 }, (_, i) => `canvas-${i}`);
  const hint = buildCoverageDedupeHint({
    item_key: "GET /api/v1/users",
    surface_kind: "endpoint",
    canvas_count: manyCanvases.length,
    canvas_ids: manyCanvases,
    untested_count: 1,
    in_progress_count: 2,
    tested_count: 3,
    blocked_count: 4,
    ruled_out_count: 5,
    latest_updated_at: "2026-12-26T00:00:00.000Z",
  });
  assert.equal(hint.canvas_count, COVERAGE_DEDUPE_HINT_MAX_CANVAS_IDS + 5);
  assert.equal(hint.canvas_ids.length, COVERAGE_DEDUPE_HINT_MAX_CANVAS_IDS);
  assert.deepEqual(hint.status_counts, {
    untested: 1,
    in_progress: 2,
    tested: 3,
    blocked: 4,
    ruled_out: 5,
    total: 15,
  });
  assert.equal(hint.already_covered, true);

  const openOnlyHint = buildCoverageDedupeHint({
    item_key: "POST /api/v1/login",
    surface_kind: "endpoint",
    canvas_count: 2,
    canvas_ids: ["canvas-a", "canvas-b"],
    untested_count: 2,
    in_progress_count: 0,
    tested_count: 0,
    blocked_count: 0,
    ruled_out_count: 0,
  });
  assert.equal(openOnlyHint.already_covered, false);

  // 管理端项目级路由鉴权登记
  assert.equal(requiredScopeForRoute("GET", "/projects/:id/coverage"), "tasks:read");
});

test("#1849 P2-2 listProjectCoverageFrontier 筛选、分页上限 200、项目级汇总与去重提示", async () => {
  const projectId = "00000000-0000-4000-8000-000000000201";
  const canvasA = "canvas-a";
  const canvasB = "canvas-b";
  const capturedQueries: Array<{ text: string; values: unknown[] }> = [];
  const mockDb = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    capturedQueries.push({ text, values });
    if (text.includes("COUNT(*)::int AS total")) {
      return [{ total: 3 }];
    }
    if (text.includes("GROUP BY item_key")) {
      return [
        {
          item_key: "GET /api/orders",
          surface_kind: "endpoint",
          canvas_count: 2,
          canvas_ids: [canvasA, canvasB],
          untested_count: 1,
          in_progress_count: 0,
          tested_count: 1,
          blocked_count: 0,
          ruled_out_count: 0,
          latest_updated_at: "2026-12-26T01:00:00.000Z",
        },
      ];
    }
    if (text.includes("GROUP BY status")) {
      return [
        { status: "untested", count: 1 },
        { status: "tested", count: 2 },
      ];
    }
    return [
      {
        id: "00000000-0000-4000-8000-000000000301",
        project_id: projectId,
        canvas_id: canvasB,
        item_key: "GET /api/orders",
        surface_kind: "endpoint",
        title: "Orders list",
        status: "untested",
        source_job_id: null,
        last_job_id: null,
        evidence_fact_id: null,
        details_json: {},
        created_at: "2026-12-26T00:00:00.000Z",
        updated_at: "2026-12-26T01:00:00.000Z",
      },
    ];
  }) as unknown as CoverageDb;

  const res = await listProjectCoverageFrontier(mockDb, projectId, {
    status: "untested",
    surface_kind: "endpoint",
    canvas_id: canvasB,
    exclude_canvas_id: canvasA,
    q: "orders_100%",
    limit: 500,
    offset: 1,
    dedupe_hints_limit: 250,
  });

  // 分页上限被安全截断到 200；dedupe_hints 上限截断到 100
  assert.equal(res.limit, 200);
  assert.equal(res.offset, 1);
  assert.equal(res.filtered_total, 3);
  assert.equal(res.has_more, true);
  assert.deepEqual(res.summary, {
    untested: 1,
    in_progress: 0,
    tested: 2,
    blocked: 0,
    ruled_out: 0,
    total: 3,
  });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0]?.item_key, "GET /api/orders");
  assert.equal(res.dedupe_hints.length, 1);
  assert.equal(res.dedupe_hints[0]?.already_covered, true);

  // 验证所有 4 条 SQL 均绑定 project_id，且通配符被安全转义
  assert.equal(capturedQueries.length, 4);
  for (const query of capturedQueries) {
    assert.ok(query.text.includes("project_id ="));
    assert.ok(query.values.includes(projectId));
  }
  const selectQuery = capturedQueries[1]!;
  assert.ok(selectQuery.values.includes("%orders\\_100\\%%"));
  assert.ok(selectQuery.values.includes(200));
  const hintQuery = capturedQueries[2]!;
  assert.ok(hintQuery.values.includes(100));
  assert.ok(hintQuery.text.includes("status IN ('tested', 'ruled_out')"));
});

test("#1849 P2-2 Control API list_coverage_frontier(scope='project') 盲审隔离与只读放行", async () => {
  const projectId = "00000000-0000-4000-8000-000000000202";
  const canvasId = "canvas-current";
  const mockDb = (async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes("COUNT(*)::int AS total")) return [{ total: 0 }];
    if (text.includes("GROUP BY item_key")) return [];
    if (text.includes("GROUP BY status")) return [];
    return [];
  }) as unknown as CoverageDb;

  // 各类盲审上下文均判定为盲审并 fail closed（422、retryable=false）
  const blindCases = [
    { jobType: "verify_finding", graphScope: "verify", roleName: "verify", isolationMode: "independent_review" },
    { jobType: "verify_finding", graphScope: "agent", roleName: "audit", isolationMode: "standard" },
    { jobType: "review", graphScope: "agent", roleName: "audit", isolationMode: "standard" },
    { jobType: "explore", graphScope: "verify", roleName: "audit", isolationMode: "standard" },
    { jobType: "explore", graphScope: "agent", roleName: "review", isolationMode: "standard" },
    { jobType: "explore", graphScope: "agent", roleName: "audit", isolationMode: "independent_review" },
  ];
  for (const ctx of blindCases) {
    assert.equal(isBlindCoverageScope(ctx), true);
    await assert.rejects(
      executeAgentListCoverageFrontier({
        canvasId,
        projectId,
        ...ctx,
        rawPayload: { scope: "project" },
        db: mockDb,
      }),
      (error: unknown) =>
        error instanceof PlatformRuntimeHandlerError &&
        error.code === "OPERATION_REJECTED" &&
        error.rejection?.statusCode === 422 &&
        error.rejection?.errorCode === "invalid_payload" &&
        error.rejection?.retryable === false &&
        error.rejection?.path === "scope",
    );
  }

  // 非盲审 Job 允许只读读取项目级覆盖面
  const nonBlind = { jobType: "hub_reason", graphScope: "hub", roleName: "hub", isolationMode: "catalog_readonly" };
  assert.equal(isBlindCoverageScope(nonBlind), false);
  const projectRes = await executeAgentListCoverageFrontier({
    canvasId,
    projectId,
    ...nonBlind,
    rawPayload: { scope: "project", q: "/api/", limit: 150 },
    db: mockDb,
  });
  assert.equal(projectRes.scope, "project");
  assert.equal(projectRes.project_id, projectId);
  assert.equal(projectRes.limit, 150);
  assert.deepEqual(projectRes.dedupe_hints, []);

  // 缺 projectId 时拒绝 scope='project'
  await assert.rejects(
    executeAgentListCoverageFrontier({
      canvasId,
      projectId: null,
      ...nonBlind,
      rawPayload: { scope: "project" },
      db: mockDb,
    }),
    /Project/,
  );

  // 默认 scope='canvas' 不受盲审限制且维持原有画布查询路径
  const canvasRes = await executeAgentListCoverageFrontier({
    canvasId,
    projectId,
    jobType: "verify_finding",
    graphScope: "verify",
    rawPayload: { status: "untested", limit: 10 },
    db: mockDb,
  });
  assert.equal(canvasRes.limit, 10);
  assert.equal("dedupe_hints" in canvasRes, false);
});

test("#1849 P2-2 GET /projects/:id/coverage 跨项目 403 隔离与非法参数 400", async () => {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const projectScope = req.headers["x-test-project-scope"];
    if (typeof projectScope === "string") {
      req.actor = { projectId: projectScope } as unknown as typeof req.actor;
    }
  });
  registerCanvasCoverageRoutes(app);
  await app.ready();
  try {
    const forbidden = await app.inject({
      method: "GET",
      url: "/projects/00000000-0000-4000-8000-000000000902/coverage",
      headers: { "x-test-project-scope": "00000000-0000-4000-8000-000000000901" },
    });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.json().error_code, "PROJECT_MISMATCH");

    const invalidLimit = await app.inject({
      method: "GET",
      url: "/projects/00000000-0000-4000-8000-000000000901/coverage?limit=201",
      headers: { "x-test-project-scope": "00000000-0000-4000-8000-000000000901" },
    });
    assert.equal(invalidLimit.statusCode, 400);
    assert.equal(invalidLimit.json().error_code, "INVALID_QUERY");

    const unknownQuery = await app.inject({
      method: "GET",
      url: "/projects/00000000-0000-4000-8000-000000000901/coverage?project_id=hack",
      headers: { "x-test-project-scope": "00000000-0000-4000-8000-000000000901" },
    });
    assert.equal(unknownQuery.statusCode, 400);
  } finally {
    await app.close();
  }
});
