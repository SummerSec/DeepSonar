import assert from "node:assert/strict";
import test from "node:test";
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
  evaluateCoverageCloseGateFromState,
  isPlanBudgetExhausted,
  isValidCoverageStatusTransition,
  summarizeCoverageStatusRows,
} from "./model.js";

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
