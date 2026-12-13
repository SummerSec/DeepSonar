import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_AUTONOMOUS_PLAN_COMPLETION_DESCRIPTION,
  DEFAULT_AUTONOMOUS_PLAN_MAX_ROUNDS,
  DEFAULT_AUTONOMOUS_PLAN_MAX_TASKS,
  PersistedPlanObjective,
  PlanExecutionState,
  PlanObjectivePatch,
  applyPlanObjectivePatch,
  assessPlanNoProgress,
  defaultPlanObjectiveId,
  deriveDefaultPlanObjective,
  readPersistedPlanObjective,
  readPlanExecutionState,
} from "./domains/plan-protocol/objective.js";
import { taskInputSha256 } from "./domains/plan-protocol/task-input.js";

const OBJECTIVE_PATCH = {
  expected_revision: null,
  goal: "Collect and verify the scoped execution evidence",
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
};

test("authorized objective CAS creates a durable revision without changing task input identity", () => {
  const target = {
    content: "The saved task boundary remains unchanged",
    network_policy: { allow_egress: false },
    plan_execution: {
      v: 1,
      objective_id: "11111111-1111-4111-8111-111111111111",
      objective_revision: "7",
      plan_job_id: "22222222-2222-4222-8222-222222222222",
      route_revision: "3",
      lifetime_tasks_dispatched: 4,
      lifetime_rounds: 3,
      no_progress_rounds: 1,
      last_progress_at: "2026-10-31T00:00:00.000Z",
      stop_reason: null,
      stopped_at: null,
    },
  };
  const first = applyPlanObjectivePatch({
    title: "Scoped execution",
    target,
    patch: OBJECTIVE_PATCH,
    now: "2026-10-31T00:00:01.000Z",
  });
  assert.equal(first.objective.revision, "1");
  assert.equal(first.objective.origin, "user");
  assert.equal(first.objective.require_operator_attestation, true);
  assert.equal(first.objective.status, "active");
  assert.equal(readPersistedPlanObjective(first.target)?.objective_id, first.objective.objective_id);

  const second = applyPlanObjectivePatch({
    title: "Scoped execution",
    target: first.target,
    patch: {
      ...OBJECTIVE_PATCH,
      expected_revision: "1",
      goal: "Collect and verify the revised scoped evidence",
      require_operator_attestation: false,
    },
    now: "2026-10-31T00:00:02.000Z",
  });
  assert.equal(second.objective.revision, "2");
  assert.equal(second.objective.origin, "user");
  assert.equal(second.objective.require_operator_attestation, false);
  assert.equal(second.objective.objective_id, first.objective.objective_id);
  assert.equal(second.objective.input_sha256, first.objective.input_sha256);
  assert.deepEqual(second.target.plan_execution, target.plan_execution);
});

test("scheduler_default objective is deterministic, kernel-budgeted, and can be superseded by user CAS", () => {
  const canvasId = "33333333-3333-4333-8333-333333333333";
  const target = {
    content: "审计认证与会话校验逻辑并复现高危问题",
    network_policy: { allow_egress: false },
    task_contract: {
      objective: "确认认证绕过链路并产出可复查证据",
      acceptance: ["定位鉴权绕过入口", "产出可重复复现证据"],
    },
  };
  const derivedA = deriveDefaultPlanObjective({
    canvasId,
    title: "认证审计",
    target,
    rules: { maxFollowupsPerJob: 60, maxHubRounds: 0, maxIntentsPerDecision: 6, maxNoProgressRounds: 2 },
    updatedAt: "2026-12-13T10:00:00.000Z",
  });
  const derivedB = deriveDefaultPlanObjective({
    canvasId,
    title: "认证审计",
    target,
    rules: { maxFollowupsPerJob: 60, maxHubRounds: 0, maxIntentsPerDecision: 6, maxNoProgressRounds: 2 },
    updatedAt: new Date("2026-12-13T10:00:00.000Z"),
  });
  assert.deepEqual(derivedA, derivedB);
  assert.equal(derivedA.objective_id, defaultPlanObjectiveId(canvasId));
  assert.equal(derivedA.origin, "scheduler_default");
  assert.equal(derivedA.require_operator_attestation, false);
  assert.equal(derivedA.revision, "1");
  assert.equal(derivedA.goal, "确认认证绕过链路并产出可复查证据");
  assert.equal(derivedA.completion.mode, "all_tasks");
  assert.equal(derivedA.completion.description, "定位鉴权绕过入口；产出可重复复现证据");
  assert.deepEqual(derivedA.budget, {
    max_tasks: 60,
    max_rounds: DEFAULT_AUTONOMOUS_PLAN_MAX_ROUNDS,
    max_no_progress_rounds: 2,
    max_parallel_tasks: 6,
  });
  assert.equal(derivedA.input_sha256, taskInputSha256("认证审计", target));

  // Short title without contract pads safely to >= 8 chars and clamps zero/huge rules.
  const minimal = deriveDefaultPlanObjective({
    canvasId,
    title: "audit",
    target: {},
    rules: { maxFollowupsPerJob: 0, maxHubRounds: 9999, maxIntentsPerDecision: 99, maxNoProgressRounds: 999 },
  });
  assert.ok(minimal.goal.length >= 8);
  assert.equal(minimal.completion.description, DEFAULT_AUTONOMOUS_PLAN_COMPLETION_DESCRIPTION);
  assert.deepEqual(minimal.budget, {
    max_tasks: DEFAULT_AUTONOMOUS_PLAN_MAX_TASKS,
    max_rounds: 1_000,
    max_no_progress_rounds: 100,
    max_parallel_tasks: 32,
  });

  // PersistedPlanObjective fails closed if origin or require_operator_attestation is omitted.
  const { origin: _dropOrigin, ...withoutOrigin } = derivedA;
  assert.equal(PersistedPlanObjective.safeParse(withoutOrigin).success, false);
  const { require_operator_attestation: _dropAttestation, ...withoutAttestation } = derivedA;
  assert.equal(PersistedPlanObjective.safeParse(withoutAttestation).success, false);

  // Authorized user CAS can take over a scheduler_default objective while keeping identity & lifetime execution.
  const execution = PlanExecutionState.parse({
    v: 1, objective_id: derivedA.objective_id, objective_revision: "1",
    plan_job_id: "44444444-4444-4444-8444-444444444444", route_revision: "1",
    lifetime_tasks_dispatched: 3, lifetime_rounds: 1, no_progress_rounds: 0,
    last_progress_at: "2026-12-13T10:05:00.000Z", stop_reason: null, stopped_at: null,
  });
  const takenOver = applyPlanObjectivePatch({
    title: "认证审计",
    target: { ...target, plan_objective: derivedA, plan_execution: execution },
    patch: { ...OBJECTIVE_PATCH, expected_revision: "1", require_operator_attestation: true },
    now: "2026-12-13T10:10:00.000Z",
  });
  assert.equal(takenOver.objective.objective_id, derivedA.objective_id);
  assert.equal(takenOver.objective.revision, "2");
  assert.equal(takenOver.objective.origin, "user");
  assert.equal(takenOver.objective.require_operator_attestation, true);
  assert.deepEqual(takenOver.target.plan_execution, execution);
});

test("objective CAS rejects stale writers and models cannot use the user patch schema", () => {
  const parsed = PlanObjectivePatch.safeParse(OBJECTIVE_PATCH);
  assert.equal(parsed.success, true);
  const first = applyPlanObjectivePatch({
    title: "Scoped execution",
    target: {},
    patch: OBJECTIVE_PATCH,
    now: "2026-10-31T00:00:01.000Z",
  });
  assert.throws(
    () => applyPlanObjectivePatch({
      title: "Scoped execution",
      target: first.target,
      patch: OBJECTIVE_PATCH,
      now: "2026-10-31T00:00:02.000Z",
    }),
    (error: unknown) => error instanceof Error && error.message.includes("revision"),
  );
  assert.equal(PlanObjectivePatch.safeParse({ ...OBJECTIVE_PATCH, next_goal: "weaken the criteria" }).success, false);
});

test("execution state is strict and restart-readable", () => {
  const state = {
    v: 1 as const,
    objective_id: "11111111-1111-4111-8111-111111111111",
    objective_revision: "2",
    plan_job_id: "22222222-2222-4222-8222-222222222222",
    route_revision: "4",
    lifetime_tasks_dispatched: 6,
    lifetime_rounds: 4,
    no_progress_rounds: 2,
    last_progress_at: "2026-10-31T00:00:00.000Z",
    stop_reason: "budget_exhausted",
    stopped_at: "2026-10-31T00:01:00.000Z",
  };
  assert.deepEqual(PlanExecutionState.parse(state), state);
  assert.equal(PlanExecutionState.safeParse({ ...state, lifetime_tasks_dispatched: -1 }).success, false);
  assert.equal(PlanExecutionState.safeParse({ ...state, unexpected: true }).success, false);
  assert.equal(PlanExecutionState.safeParse({ ...state, last_no_progress_result_event_id: "9007199254740993" }).success, true);
  for (const invalid of [9007199254740992, "0", "-1", "01", "foreign-event"]) {
    assert.equal(PlanExecutionState.safeParse({ ...state, last_no_progress_result_event_id: invalid }).success, false);
  }
});

const idleExecutionState = () => PlanExecutionState.parse({
  v: 1, objective_id: "11111111-1111-4111-8111-111111111111", objective_revision: "1",
  plan_job_id: "22222222-2222-4222-8222-222222222222", route_revision: "1",
  lifetime_tasks_dispatched: 1, lifetime_rounds: 1, no_progress_rounds: 0,
  last_progress_at: "2026-10-31T00:00:00.000Z", stop_reason: null, stopped_at: null,
});
const idleSignal = { newRoute: false, progress: false, canAssessNoProgress: true,
  continueResultEventId: "9007199254740992" };

test("continue no-progress consumption survives replay/restart and distinguishes the next semantic event", () => {
  const first = assessPlanNoProgress(idleExecutionState(), idleSignal);
  assert.equal(first.noProgressSignal, true);
  assert.equal(first.state.no_progress_rounds, 1);
  assert.equal(first.state.last_no_progress_result_event_id, idleSignal.continueResultEventId);
  const restarted = readPlanExecutionState(JSON.parse(JSON.stringify({ plan_execution: first.state })))!;
  const replay = assessPlanNoProgress(restarted, idleSignal);
  assert.equal(replay.noProgressSignal, false);
  assert.deepEqual(replay.state, first.state);
  const next = assessPlanNoProgress(replay.state, { ...idleSignal, continueResultEventId: "9007199254740993" });
  assert.equal(next.noProgressSignal, true);
  assert.equal(next.state.no_progress_rounds, 2);
  assert.equal(next.state.last_no_progress_result_event_id, "9007199254740993");
  assert.deepEqual(assessPlanNoProgress(next.state, idleSignal).state, next.state, "older result cannot regress the watermark");
  assert.deepEqual(assessPlanNoProgress(next.state, { ...idleSignal, continueResultEventId: "9007199254740993" }).state, next.state);
  assert.equal(next.state.lifetime_tasks_dispatched, 1);
  assert.equal(next.state.lifetime_rounds, 1);
});

test("continue assessment defers active/ready work without resetting lifetime no-progress accounting", () => {
  for (const signal of [{ ...idleSignal, canAssessNoProgress: false }, { ...idleSignal, progress: true }]) {
    const deferred = assessPlanNoProgress(idleExecutionState(), signal);
    assert.equal(deferred.noProgressSignal, false);
    assert.deepEqual(deferred.state, idleExecutionState());
    assert.equal(assessPlanNoProgress(deferred.state, idleSignal).state.no_progress_rounds, 1);
  }
  const first = assessPlanNoProgress(idleExecutionState(), idleSignal).state;
  const rerouted = { ...first, objective_revision: "2", route_revision: "2",
    plan_job_id: "33333333-3333-4333-8333-333333333333", lifetime_rounds: 2 };
  const route = assessPlanNoProgress(rerouted, { ...idleSignal, newRoute: true, continueResultEventId: null });
  assert.equal(route.state.no_progress_rounds, 2);
  assert.equal(route.state.last_no_progress_result_event_id, first.last_no_progress_result_event_id);
  assert.equal(assessPlanNoProgress(route.state, idleSignal).noProgressSignal, false);
  const combined = assessPlanNoProgress(idleExecutionState(), { ...idleSignal, newRoute: true });
  assert.equal(combined.state.no_progress_rounds, 1, "route and result are one assessment, not two charges");
});
