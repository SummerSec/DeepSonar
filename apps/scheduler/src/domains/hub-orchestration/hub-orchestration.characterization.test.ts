import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { withOperationConflictRetry } from "../../db-conflict-retry.js";
import { applyPlanObjectivePatch } from "../plan-protocol/objective.js";
import type { HubCanvasConvergence, HubOrchestrationPorts, HubOrchestrationTransaction } from "./ports.js";
import {
  createHubOrchestrationApplication,
  formatVerifyUnclosedPausedReason,
  hubRoundLimitLabel,
  INCONCLUSIVE_ESCALATE_AFTER_HUB_ROUNDS,
  isHubRoundWithinBudget,
  parseHubMaxRounds,
  parseHubMaxRoundsEnv,
  shouldConsiderHubTrigger,
  shouldEscalateUnclosedVerify,
  shouldWakeEvidenceHub,
  UNLIMITED_HUB_ROUNDS,
} from "./application.js";
import { hubDecisionRevisionFromState } from "./decision-revision.js";
import { evaluateAttemptAndEffectCloseBlockers, readCanvasEffectCloseSummary } from "./close-gate.js";
import { describeMissingEffectEvidence, isGatewayUsageAwaitingVerification } from "../job-attempt/gateway-usage-evidence.js";
import { parseHubDecisionPayload } from "../../graph.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { completionRecoveryIdentity, readCompletionRecoveryEvidence } from "../job-attempt/recovery.js";
import { controlRuntimeRejection, withScopedReferenceRefresh } from "../platform-api/repair.js";

test("Hub evidence wakeups and round budgets remain edge-triggered", () => {
  assert.equal(shouldWakeEvidenceHub(null, "evidence-v1"), true);
  assert.equal(shouldWakeEvidenceHub("evidence-v1", "evidence-v1"), false);
  assert.equal(shouldWakeEvidenceHub("evidence-v1", "evidence-v2"), true);
  assert.equal(
    shouldWakeEvidenceHub("evidence-v1", "evidence-v2", {
      lastGateFingerprint: "aaaa",
      gateFingerprint: "aaaa",
    }),
    false,
    "unchanged gate fingerprint is not progress even when the evidence signature grows",
  );
  assert.equal(
    shouldWakeEvidenceHub("evidence-v1", "evidence-v2", {
      lastGateFingerprint: "aaaa",
      gateFingerprint: "bbbb",
    }),
    true,
  );
  assert.equal(isHubRoundWithinBudget(0, 1), true);
  assert.equal(isHubRoundWithinBudget(1, 1), false);
  assert.equal(isHubRoundWithinBudget(5, 3), false);
  assert.equal(isHubRoundWithinBudget(0, 0), true, "0 is unlimited");
  assert.equal(isHubRoundWithinBudget(20, 0), true, "unlimited never exhausts on round count");
});

test("never-verified pending wakes even when evidence signature is unchanged (#574)", () => {
  assert.equal(
    shouldWakeEvidenceHub("same", "same", { neverVerified: true }),
    true,
    "signature gate must not suppress never-verified pending wakeup",
  );
  assert.equal(
    shouldWakeEvidenceHub("same", "same", { neverVerified: false }),
    false,
  );
  assert.equal(
    shouldWakeEvidenceHub("old", "new", {
      neverVerified: true,
      lastGateFingerprint: "fp",
      gateFingerprint: "fp",
    }),
    true,
    "never-verified bypasses fingerprint sameness as well",
  );
});

test("inconclusive / unclosed verify escalates after documented N hub rounds (#574)", () => {
  assert.equal(INCONCLUSIVE_ESCALATE_AFTER_HUB_ROUNDS, 2);
  assert.equal(shouldEscalateUnclosedVerify(0), false);
  assert.equal(shouldEscalateUnclosedVerify(1), false);
  assert.equal(shouldEscalateUnclosedVerify(2), true);
  assert.equal(shouldEscalateUnclosedVerify(5), true);
  assert.equal(
    formatVerifyUnclosedPausedReason({ inconclusive: 4, pending: 1 }),
    "verify_unclosed:high=5(inconclusive=4,pending=1)",
  );
});

test("Hub round budget parses unlimited without silently substituting 20", () => {
  assert.equal(parseHubMaxRounds(undefined), null);
  assert.equal(parseHubMaxRounds("unlimited"), UNLIMITED_HUB_ROUNDS);
  assert.equal(parseHubMaxRounds("UNLIMITED"), UNLIMITED_HUB_ROUNDS);
  assert.equal(parseHubMaxRounds(0), UNLIMITED_HUB_ROUNDS);
  assert.equal(parseHubMaxRounds("0"), UNLIMITED_HUB_ROUNDS);
  assert.equal(parseHubMaxRounds(3), 3);
  assert.equal(parseHubMaxRounds(-1), null);
  assert.equal(parseHubMaxRounds("abc"), null);
  assert.equal(parseHubMaxRounds(true), null);
  assert.equal(parseHubMaxRounds({}), null);
  assert.equal(parseHubMaxRoundsEnv(undefined, UNLIMITED_HUB_ROUNDS).value, UNLIMITED_HUB_ROUNDS);
  assert.equal(parseHubMaxRoundsEnv(undefined, UNLIMITED_HUB_ROUNDS).invalid, false);
  assert.equal(parseHubMaxRoundsEnv("abc", UNLIMITED_HUB_ROUNDS).invalid, true);
  assert.equal(hubRoundLimitLabel(0), "unlimited");
  assert.equal(hubRoundLimitLabel(20), "20");
});

test("Hub trigger policy preserves non-recursive and explicit wake paths", () => {
  assert.equal(shouldConsiderHubTrigger("hub_reason", {}), false);
  assert.equal(shouldConsiderHubTrigger("hub_reason", { idleWake: true }), true);
  assert.equal(shouldConsiderHubTrigger("hub_reason", { force: true }), true);
  assert.equal(shouldConsiderHubTrigger("audit", {}), true);
});

test("Hub application keeps no-op guards before touching the transaction", async () => {
  let queryCount = 0;
  const fakeTx = ((..._args: unknown[]) => {
    queryCount += 1;
    return Promise.resolve([]);
  }) as never;
  const app = createHubOrchestrationApplication(fakeTx, {
    rulesForProject: async () => ({
      minVerifySeverity: "high",
      auditTimeoutSec: 60,
      hubEnabled: true,
      maxHubRounds: 3,
    }),
    lockCanvasForConvergence: async () => true,
    readCanvasConvergence: async () => ({ hub_paused: false, auto_stopped: false }),
    patchCanvasConvergence: async () => ({ hub_paused: false, auto_stopped: false }),
    careSeverities: () => ["critical", "high"],
    resolveAgentSnapshotForJob: async () => ({}),
    recordJobSharedAssets: async () => {},
    fixedPriorityForJob: () => 500,
    insertEdgeIfAbsent: async () => undefined,
    settleCanvasFindingsAtGuardrail: async () => undefined,
    evaluateAnalysisCompleteGate: async () => ({ ok: false, blockers: ["fixture"] }),
    hasSucceededRoleWork: async () => false,
    maybeDispatchReport: async () => undefined,
    settleStalledFinding: async () => true,
  });

  await app.maybeTriggerHub(fakeTx, undefined);
  await app.maybeTriggerHub(fakeTx, {
    id: "hub",
    project_id: "project",
    canvas_id: "canvas",
    type: "hub_reason",
  });
  assert.equal(queryCount, 0, "invalid and recursive Hub wakeups must stop before SQL");
});

test("stopped objectives suppress automatic and forced Hub wakes without resetting or completing the goal", async () => {
  const { objective } = applyPlanObjectivePatch({ title: "Stopped goal", target: {}, patch: {
    expected_revision: null, goal: "Retain scoped output",
    completion: { mode: "all_tasks", description: "Retain every planned output", required_outputs: [] },
    budget: { max_tasks: 2, max_rounds: 2, max_no_progress_rounds: 1, max_parallel_tasks: 1 },
  } });
  for (const status of [undefined, "active", "completed", "stopped"] as const) {
    for (const options of [{}, { idleWake: true }, { force: true }, { manual: true }]) {
      const target = status ? { plan_objective: { ...objective, status } } : {};
      const original = structuredClone(target);
      const continued = new Error("continued existing Hub admission");
      let locked = false;
      const query = async (strings: TemplateStringsArray) => {
        assert.ok(locked, "objective admission is serialized by the Canvas lock");
        const text = strings.join("?").replace(/\s+/gu, " ").trim();
        if (text.startsWith("SELECT status FROM canvas_nodes")) return [{ status: "active" }];
        if (text.startsWith("SELECT target_json FROM canvases")) return [{ target_json: target }];
        throw continued;
      };
      const tx = Object.assign(query, { json: (value: unknown) => value }) as unknown as HubOrchestrationTransaction;
      const app = createHubOrchestrationApplication(tx, {
        rulesForProject: async () => ({ minVerifySeverity: "high", auditTimeoutSec: 60, hubEnabled: true, maxHubRounds: 3 }),
        lockCanvasForConvergence: async () => { locked = true; return true; },
        readCanvasConvergence: async () => { throw continued; },
        patchCanvasConvergence: async () => { throw new Error("wake must not rewrite convergence"); },
        careSeverities: () => ["critical", "high"],
        resolveAgentSnapshotForJob: async () => { throw new Error("wake must not spend a model budget"); },
        recordJobSharedAssets: async () => {}, fixedPriorityForJob: () => 500, insertEdgeIfAbsent: async () => {},
        settleCanvasFindingsAtGuardrail: async () => { throw new Error("wake must not settle Findings"); },
        evaluateAnalysisCompleteGate: async () => { throw continued; }, hasSucceededRoleWork: async () => false,
        maybeDispatchReport: async () => { throw new Error("stopped does not mean complete"); }, settleStalledFinding: async () => false,
      });
      const wake = () => app.maybeTriggerHub(tx, { id: "worker", project_id: "project", canvas_id: "canvas", type: "explore" }, options);
      if (status === "stopped" && !("manual" in options)) await wake();
      else await assert.rejects(wake, (error: unknown) => error === continued);
      assert.deepEqual(target, original, "wake cannot change objective revision, budget or terminal meaning");
    }
  }
});

function settlementFixture(branch: "stalled" | "guardrail" | "report-dispatch", failure: unknown, abortOnFailure = true) {
  let remainingFailures = 1;
  let attempts = 0;
  let settlementCalls = 0;
  let reportCalls = 0;
  let queriesAfterAbort = 0;
  let gateCalls = 0;
  const patches: Array<Partial<HubCanvasConvergence>> = [];
  const run = async () => {
    attempts += 1;
    let aborted = false; // Each run models a fresh outer transaction.
    const query = async (strings: TemplateStringsArray) => {
      const text = strings.join("?").replace(/\s+/gu, " ").trim();
      if (aborted) {
        queriesAfterAbort += 1;
        throw Object.assign(new Error("current transaction is aborted"), { code: "25P02" });
      }
      if (text === "SELECT fixture_settle" || text === "SELECT fixture_report") {
        if (text === "SELECT fixture_report") reportCalls += 1;
        else settlementCalls += 1;
        const injectFailure = branch === "report-dispatch" ? text === "SELECT fixture_report" : text === "SELECT fixture_settle";
        if (injectFailure && remainingFailures > 0) {
          remainingFailures -= 1;
          aborted = abortOnFailure;
          throw failure;
        }
        return [];
      }
      if (text.startsWith("SELECT status FROM canvas_nodes")) return [{ status: "running" }];
      if (text.startsWith("SELECT target_json FROM canvases")) return [{ target_json: {} }];
      if (text.startsWith("SELECT r.id, r.finding_id")) return [];
      if (text.startsWith("SELECT 1 FROM finding_verification_rounds")) return branch === "stalled" ? [{ found: 1 }] : [];
      if (text.includes("AS hub_rounds FROM jobs")) return [{ hub_rounds: 3 }];
      if (text.startsWith("SELECT f.id, f.verify_status")) return [{ id: "finding", verify_status: "pending", requirements_json: {}, evidence_snapshot_json: {} }];
      if (text.includes("AS count FROM jobs")) return [{ count: 3 }];
      if (text.startsWith("SELECT 1 FROM jobs")) return [];
      if (text === "SELECT fixture_gate" || text === "UPDATE fixture_convergence" || text.startsWith("UPDATE canvas_nodes SET")) return [];
      throw new Error(`unexpected fixture SQL: ${text}`);
    };
    const tx = Object.assign(query, { json: (value: unknown) => value }) as unknown as HubOrchestrationTransaction;
    const settle = (inner: HubOrchestrationTransaction) => inner`SELECT fixture_settle`;
    const ports: HubOrchestrationPorts = {
      rulesForProject: async () => ({ minVerifySeverity: "high", auditTimeoutSec: 60, hubEnabled: true, maxHubRounds: 3 }),
      lockCanvasForConvergence: async () => true,
      readCanvasConvergence: async () => ({ hub_paused: false, auto_stopped: false }),
      patchCanvasConvergence: async (inner, _id, patch) => {
        await inner`UPDATE fixture_convergence`;
        patches.push(patch);
        return { hub_paused: false, auto_stopped: false, ...patch };
      },
      careSeverities: () => ["critical", "high"],
      resolveAgentSnapshotForJob: async () => { throw new Error("settlement branch must not create a Hub Job"); },
      recordJobSharedAssets: async () => {},
      fixedPriorityForJob: () => 500,
      insertEdgeIfAbsent: async () => {},
      settleCanvasFindingsAtGuardrail: settle,
      evaluateAnalysisCompleteGate: async (inner) => {
        await inner`SELECT fixture_gate`;
        gateCalls += 1;
        return { ok: branch === "report-dispatch", blockers: branch === "report-dispatch" ? [] : ["fixture"] };
      },
      hasSucceededRoleWork: async () => false,
      maybeDispatchReport: async (inner) => {
        if (branch !== "report-dispatch") throw new Error("blocked gate must not dispatch a Report");
        await inner`SELECT fixture_report`;
      },
      settleStalledFinding: async (inner) => { await settle(inner); return true; },
    };
    const app = createHubOrchestrationApplication(tx, ports);
    await app.maybeTriggerHub(tx, { id: "worker", project_id: "project", canvas_id: "canvas", type: "audit" });
  };
  return { run, patches, reportCalls: () => reportCalls, counts: () => ({ attempts, settlementCalls, queriesAfterAbort, gateCalls }) };
}

// The retry examples below use SQL-only stub ports, not production Report I/O.
for (const branch of ["stalled", "guardrail", "report-dispatch"] as const) {
  for (const code of ["40P01", "40001", "55P03"]) {
    for (const wrapped of [false, true]) {
      test(`#945 ${branch} preserves ${wrapped ? "wrapped " : ""}${code} for the outer transaction`, async () => {
        const conflict = Object.assign(new Error(`fixture ${code}`), { code });
        const failure = wrapped ? new Error("fixture wrapper", { cause: conflict }) : conflict;
        const fixture = settlementFixture(branch, failure);
        await assert.rejects(fixture.run, (error: unknown) => error === failure);
        assert.deepEqual(fixture.counts(), { attempts: 1, settlementCalls: 1, queriesAfterAbort: 0, gateCalls: branch === "report-dispatch" ? 1 : 0 });
        assert.equal(fixture.reportCalls(), branch === "report-dispatch" ? 1 : 0);
        assert.deepEqual(fixture.patches, [], "failed operation must not fall through to convergence updates");
      });

      test(`#945 ${branch} recovers through the outer retry after ${wrapped ? "wrapped " : ""}${code}`, async () => {
        const conflict = Object.assign(new Error(`fixture ${code}`), { code });
        const failure = wrapped ? new Error("fixture wrapper", { cause: conflict }) : conflict;
        const fixture = settlementFixture(branch, failure);
        const observed: unknown[] = [];
        await withOperationConflictRetry("unit_hub_settlement", fixture.run, {
          sleep: async () => {},
          onConflict: (error) => { observed.push(error); },
        });
        assert.equal(observed.length, 1);
        assert.equal(observed[0], failure, "the retry receives the original error object");
        assert.deepEqual(fixture.counts(), { attempts: 2, settlementCalls: 2, queriesAfterAbort: 0, gateCalls: branch === "report-dispatch" ? 2 : branch === "guardrail" ? 1 : 0 });
        if (branch === "report-dispatch") {
          assert.equal(fixture.reportCalls(), 2, "the SQL-only report stub succeeds in the fresh transaction");
          assert.deepEqual(fixture.patches, []);
        } else {
          assert.equal(fixture.patches.length, 1, "only the successful transaction advances convergence");
          assert.equal(fixture.patches[0].auto_stopped, true);
        }
      });
    }
  }

  test(`#945 ${branch} still isolates non-conflict business errors`, async () => {
    const failure = new Error("fixture business settlement failure");
    const fixture = settlementFixture(branch, failure, false);
    await withOperationConflictRetry("unit_hub_settlement", fixture.run, { sleep: async () => {} });
    assert.deepEqual(fixture.counts(), { attempts: 1, settlementCalls: 1, queriesAfterAbort: 0, gateCalls: branch !== "stalled" ? 1 : 0 });
    if (branch === "report-dispatch") {
      assert.equal(fixture.reportCalls(), 1, "non-conflict report errors remain isolated without an outer retry");
      assert.deepEqual(fixture.patches, []);
    } else {
      assert.equal(fixture.patches.length, 1);
      assert.equal(fixture.patches[0].auto_stopped, true);
      assert.match(fixture.patches[0].paused_reason!, branch === "stalled" ? /^verify_unclosed:/u : /^budget_exhausted:/u);
    }
  });
}

test("Hub application stop path writes paused_reason for verify-unclosed (#574)", () => {
  const application = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
  assert.match(application, /stopHubForUnclosedVerify/);
  assert.match(application, /formatVerifyUnclosedPausedReason/);
  // #890: stalled Findings settle through the reason classifier instead of being
  // escalated to a human Action unconditionally.
  assert.match(application, /settleStalledFinding/);
  assert.match(application, /hub_wake_attempts/);
  assert.match(application, /neverVerified: allowNeverVerifiedWake/);
  assert.match(application, /paused_reason: pausedReason/);
  assert.match(application, /hub_stop: "verify_unclosed"/);
  assert.match(application, /INCONCLUSIVE_ESCALATE_AFTER_HUB_ROUNDS/);
});

test("core composition root wires Hub orchestration without owning eligibility SQL", () => {
  const source = readFileSync(new URL("../../core.ts", import.meta.url), "utf8");
  const application = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
  assert.match(source, /createHubOrchestrationApplication/);
  assert.match(source, /hubOrchestrationApplication\.maybeTriggerHub/);
  assert.match(source, /hubOrchestrationApplication\.advanceCanvasAfterTerminalJob/);
  assert.match(source, /hubOrchestrationApplication\.triggerHubFromHumanComment/);
  assert.match(source, /export async function maybeTriggerHub\([\s\S]*?return hubOrchestrationApplication\.maybeTriggerHub/);
  assert.match(source, /settleStalledFinding/);
  assert.ok(
    application.indexOf("ports.lockCanvasForConvergence(tx, canvasId)") <
      application.indexOf("const activeHub"),
    "Hub eligibility must lock the canvas before checking duplicate active Hub jobs",
  );
  assert.doesNotMatch(application, /assertFrozenRuntimeImageLocal|runtimeImageNotLocalCanvasBlock|RuntimeImageNotLocalError/);
  assert.match(application, /isHubRoundWithinBudget\(Number\(count\), rules\.maxHubRounds\)/);
  assert.match(application, /budget_exhausted:incomplete:\$\{limitLabel\}/);
  assert.match(application, /deepsonar_hub_budget_exhausted_total/);
  assert.doesNotMatch(application, /max_hub_rounds_incomplete/);
  assert.match(source, /const maxHubRounds = parseHubMaxRounds\(raw\.maxHubRounds\)/);
  assert.match(source, /maxHubRounds: maxHubRounds \?\? base\.maxHubRounds/);
  assert.match(application, /dispatched_prompt: extractDispatchPrompt\("hub_reason"/);
  assert.match(
    application,
    /requirements_json = \(requirements_json - 'hub_evidence_signature'\) - 'hub_gate_fingerprint'/,
  );
  assert.match(application, /root\?\.status === "report_failed"/);
});

test("#1543 hubDecisionRevisionFromState is deterministic and reacts only to decision-relevant facts", () => {
  const base = {
    jobs: [
      { id: "job-b", type: "audit", status: "running", finished_at: null },
      { id: "job-a", type: "explore", status: "succeeded", finished_at: "2026-12-12T10:00:00.000Z" },
    ],
    nodes: [
      { id: "node-2", node_type: "fact", status: "open", verification_status: "unverified", updated_at: "2026-12-12T10:00:01.000Z" },
      { id: "node-1", node_type: "root", status: "open", verification_status: null, updated_at: "2026-12-12T10:00:00.000Z" },
    ],
    findings: [
      { id: "finding-1", verify_status: "pending", disposition: "open", updated_at: "2026-12-12T10:00:02.000Z" },
    ],
    humanRequests: [],
    workspaceSnapshots: [
      { id: "snap-1", kind: "source_baseline", snapshot_version: 1, status: "active", revoked_at: null, archived_at: null },
    ],
  };
  const rev1 = hubDecisionRevisionFromState(base);
  assert.match(rev1, /^hrev:[0-9a-f]{16}$/);
  // Row ordering does not alter revision
  const reordered = { ...base, jobs: [...base.jobs].reverse(), nodes: [...base.nodes].reverse() };
  assert.equal(hubDecisionRevisionFromState(reordered), rev1);
  // Worker completion advances revision
  const afterJobDone = {
    ...base,
    jobs: [
      { id: "job-b", type: "audit", status: "succeeded", finished_at: "2026-12-12T10:05:00.000Z" },
      base.jobs[1]!,
    ],
  };
  assert.notEqual(hubDecisionRevisionFromState(afterJobDone), rev1);
  // Workspace snapshot publication advances revision
  const afterSnap = {
    ...base,
    workspaceSnapshots: [
      ...base.workspaceSnapshots,
      { id: "snap-2", kind: "analysis_context", snapshot_version: 1, status: "active", revoked_at: null, archived_at: null },
    ],
  };
  assert.notEqual(hubDecisionRevisionFromState(afterSnap), rev1);
  // Finding verify_status transition advances revision
  const afterVerify = {
    ...base,
    findings: [{ ...base.findings[0]!, verify_status: "confirmed" }],
  };
  assert.notEqual(hubDecisionRevisionFromState(afterVerify), rev1);
});

test("#1543 expected_revision parsing and hub_decision_revision_conflict same-session RepairFeedback", () => {
  const rootId = "11111111-1111-4111-8111-111111111111";
  const rev = "hrev:0123456789abcdef";
  const parsed = parseHubDecisionPayload({
    expected_revision: rev,
    complete: { from: [rootId], description: "All findings converged." },
  });
  assert.equal(parsed.expected_revision, rev);
  assert.throws(
    () => parseHubDecisionPayload({
      expected_revision: "not-a-valid-rev",
      complete: { from: [rootId], description: "bad revision" },
    }),
    /invalid_payload/,
  );

  const rawBody = controlRuntimeRejection({
    operation: "submit_hub_decision",
    code: "hub_decision_revision_conflict",
    message: "画布决策态已变更",
    retryable: true,
    statusCode: 422,
    path: "expected_revision",
    details: {
      expected_revision: rev,
      current_revision: "hrev:fedcba9876543210",
      expected: { kind: "hub_decision_revision", current_revision: "hrev:fedcba9876543210" },
    },
  });
  assert.equal(rawBody.repair.category, "model_correctable");
  assert.equal(rawBody.details?.expected_revision, rev);
  assert.equal(rawBody.details?.current_revision, "hrev:fedcba9876543210");

  const withQuery = withScopedReferenceRefresh(rawBody, {
    jobId: "22222222-2222-4222-8222-222222222222",
    canvasId: "canvas-1",
    operationIds: ["submit_hub_decision", "graph_query"],
  });
  assert.equal(withQuery.repair.current_state_ref, "/control/v1/jobs/22222222-2222-4222-8222-222222222222/operations/graph_query");
  assert.match(withQuery.repair.next_action ?? "", /hub_decision_revision/);

  const withoutQuery = withScopedReferenceRefresh(rawBody, {
    jobId: "22222222-2222-4222-8222-222222222222",
    canvasId: "canvas-1",
    operationIds: ["submit_hub_decision"],
  });
  assert.equal(withoutQuery.repair.current_state_ref, undefined);
  assert.match(withoutQuery.repair.next_action ?? "", /没有可用的画布查询权限/);
});

test("#1543 / #1624 evaluateAttemptAndEffectCloseBlockers detects active_attempt and unsettled_effect with NFR-REL-009 gateway predicate", async () => {
  const mainQueries: string[] = [];
  const fragments: string[] = [];
  const fakeTx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join(" ");
    if (sqlText.includes("FROM job_attempts") || sqlText.includes("FROM job_attempt_effects")) {
      mainQueries.push(sqlText);
      return Promise.resolve([{ "?column?": 1 }]);
    }
    fragments.push(sqlText);
    return { sqlText, values };
  }) as never;

  const result = await evaluateAttemptAndEffectCloseBlockers(fakeTx, "canvas-1", "hub-job-1");
  assert.deepEqual(result.blockers, ["active_attempt", "unsettled_effect"]);
  assert.equal(result.problems.length, 2);
  assert.equal(mainQueries.length, 2);
  assert.ok(mainQueries.every((q) => q.includes("j.id <>")), "must exclude current Hub job to prevent self-deadlock");
  assert.ok(
    mainQueries[1]!.includes("LEFT JOIN job_usage_ledger l") && mainQueries[1]!.includes("AND NOT"),
    "hasUnsettledWorkEffects must exclude gatewayUsageAwaitingVerification via LEFT JOIN job_usage_ledger",
  );
  assert.ok(
    fragments.some((f) => f.includes("gateway_model_request") && f.includes("unknown_effect") && f.includes("settlement_status='unknown'")),
    "must reuse gatewayUsageAwaitingVerification predicate",
  );
});

test("#1624 isGatewayUsageAwaitingVerification enforces exact ledger/effect binding and never sweeps unrelated unknown effects", () => {
  const tokenId = "11111111-1111-4111-8111-111111111111";
  const baseEffect = {
    job_id: "job-1",
    attempt_id: "attempt-1",
    effect_id: `gateway_model_request:${tokenId}:103`,
    effect_kind: "gateway_model_request",
    status: "unknown",
    settlement_json: { result: "unknown_effect" },
    resource_identity_json: { job_token_id: tokenId, request_no: 103 },
    intent_json: { workload: "main" },
  };
  const baseLedger = {
    job_id: "job-1",
    attempt_id: "attempt-1",
    effect_id: `gateway_model_request:${tokenId}:103`,
    settlement_status: "unknown",
    source: "gateway_stream",
    job_token_id: tokenId,
    request_no: 103,
    workload: "main",
  };

  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, baseLedger), true);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, source: "gateway_response" }), true);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, source: "gateway_error" }), true);

  // 反例：缺失账本、非网关效果、effect_pending、终态 fence 覆盖、字段错配均不得放行
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, null), false);
  assert.equal(isGatewayUsageAwaitingVerification({ ...baseEffect, effect_kind: "agent_run" }, baseLedger), false);
  assert.equal(isGatewayUsageAwaitingVerification({ ...baseEffect, status: "effect_pending" }, baseLedger), false);
  assert.equal(isGatewayUsageAwaitingVerification({ ...baseEffect, settlement_json: { job_status: "failed" } }, baseLedger), false);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, settlement_status: "not_reported" }), false);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, settlement_status: "settled" }), false);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, request_no: 104 }), false);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, workload: "observational_memory" }), false);
  assert.equal(isGatewayUsageAwaitingVerification(baseEffect, { ...baseLedger, job_id: "job-other" }), false);

  assert.equal(describeMissingEffectEvidence("gateway_model_request", "unknown", true), "job_usage_ledger_settled");
  assert.equal(describeMissingEffectEvidence("gateway_model_request", "unknown", false), "job_usage_ledger_row");
  assert.equal(describeMissingEffectEvidence("agent_run", "unknown", false), "exact_host_destroy_receipt");
  for (const status of ["unknown", "effect_pending"]) {
    assert.equal(describeMissingEffectEvidence("provision", status, false, "sb-2050"), "exact_host_destroy_receipt");
    assert.equal(describeMissingEffectEvidence("provision", status, false, null), "host_provision_terminal_receipt");
    assert.equal(describeMissingEffectEvidence("provision", status, false, "  "), "host_provision_terminal_receipt");
  }
  assert.equal(describeMissingEffectEvidence("external_write", "effect_pending", false), "effect_settlement_receipt");
});

test("#1624 readCanvasEffectCloseSummary queries blocking and awaiting-usage sets independently with explicit truncation", async () => {
  const olderAwaitingRows = Array.from({ length: 25 }, (_, i) => ({
    effect_row_id: `62dc74f4-cd7f-4681-bba2-${String(i + 1).padStart(12, "0")}`,
    effect_id: `gateway_model_request:tok-1:${i + 1}`,
    job_id: "c390407b-b7b4-4cf1-a301-046ae4098dbd",
    job_type: "audit",
    job_status: "succeeded",
    attempt_id: "a1000000-0000-4000-8000-000000000001",
    effect_kind: "gateway_model_request",
    status: "unknown",
    replay_policy: "never",
    ledger_settlement_status: "unknown",
  }));
  const newerBlockingRow = {
    effect_row_id: "72dc74f4-cd7f-4681-bba2-55dab682d652",
    effect_id: "agent_run:run-2",
    job_id: "d390407b-b7b4-4cf1-a301-046ae4098dbe",
    job_type: "audit",
    job_status: "failed",
    attempt_id: "a1000000-0000-4000-8000-000000000002",
    effect_kind: "agent_run",
    status: "unknown",
    replay_policy: "never",
    ledger_settlement_status: null,
  };
  const mainQueries: string[] = [];
  const fakeTx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join(" ");
    if (sqlText.includes("FROM job_attempt_effects")) {
      mainQueries.push(sqlText);
      const probeLimit = Number(values[values.length - 1]);
      if (sqlText.includes("AND NOT")) {
        return Promise.resolve([newerBlockingRow].slice(0, probeLimit));
      }
      return Promise.resolve(olderAwaitingRows.slice(0, probeLimit));
    }
    return { sqlText };
  }) as never;

  const summary = await readCanvasEffectCloseSummary(fakeTx, "canvas-1", { limit: 20 });
  assert.equal(mainQueries.length, 2, "must execute two independent bounded queries so awaiting usage cannot crowd out blocking effects");
  assert.equal(summary.usage_awaiting_verification.length, 20);
  assert.equal(summary.usage_awaiting_verification_truncated, true);
  assert.equal(summary.usage_awaiting_verification[0]?.status, "unknown");
  assert.equal(summary.usage_awaiting_verification[0]?.replay_policy, "never");
  assert.equal(summary.usage_awaiting_verification[0]?.missing_evidence, "job_usage_ledger_settled");
  assert.equal(summary.usage_awaiting_verification[0]?.owner_role, "platform_administrator");
  assert.equal(summary.usage_awaiting_verification[0]?.settlement_path, null);

  assert.equal(summary.blocking_effects.length, 1);
  assert.equal(summary.blocking_effects_truncated, false);
  assert.equal(summary.blocking_effects[0]?.effect_row_id, "72dc74f4-cd7f-4681-bba2-55dab682d652");
  assert.equal(summary.blocking_effects[0]?.missing_evidence, "exact_host_destroy_receipt");
  assert.equal(summary.blocking_effects[0]?.owner_role, "admin");
  assert.equal(
    summary.blocking_effects[0]?.settlement_path,
    "/jobs/d390407b-b7b4-4cf1-a301-046ae4098dbe/effects/72dc74f4-cd7f-4681-bba2-55dab682d652/settlement",
  );
});

test("#1753 triggerCompletionRecovery foreignEffect reuses activeInflightPendingEffectForOwnerSql alongside gatewayUsageAwaitingVerification", () => {
  const applicationSource = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
  assert.match(applicationSource, /activeInflightPendingEffectForOwnerSql/);
  assert.doesNotMatch(applicationSource, /effect_kind IN \('agent_run','agent_resume'\)/);
});

test("#1771 maybeTriggerHub 在 completionRecovery 唤醒时不被被动 waiting_evidence 阻断，也绝不误调 stopHubForUnclosedVerify", async () => {
  const applicationSource = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
  assert.doesNotMatch(applicationSource, /if\s*\(\s*options\.completionRecovery\s*&&\s*await\s+hasWaitingEvidenceRound/);
  assert.match(applicationSource, /!waiting\s*&&\s*!options\.manual\s*&&\s*!options\.completionRecovery\s*&&\s*\(await\s+hasWaitingEvidenceRound/);

  let patchedConvergence = 0;
  let reachedSnapshotResolution = false;
  const continued = new Error("reached Hub snapshot creation past verify gates");
  const snapshot = { name: "test", agent_cli: "pi", network_policy: { allow_egress: false } };
  const snapSha = controlInputDigest(snapshot);
  const jobId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const projectId = "33333333-3333-4333-8333-333333333333";
  const receiptRef = "44444444-4444-4444-8444-444444444444";
  const recoveryRef = completionRecoveryIdentity(jobId, attemptId);
  const effectsSha = "b".repeat(64);
  const futureDeadline = new Date(Date.now() + 3600_000).toISOString();
  const baseJobRow = {
    id: jobId, project_id: projectId, canvas_id: "canvas-1", type: "test", status: "waiting_human",
    agent_snapshot_json: snapshot, started_at: new Date(), timeout_sec: 3600, lease_expires_at: null,
  };
  type HubTriggerOptions = NonNullable<Parameters<ReturnType<typeof createHubOrchestrationApplication>["maybeTriggerHub"]>[2]>;
  let recoveryState: NonNullable<HubTriggerOptions["completionRecovery"]>;

  const fakeTx = Object.assign(
    async (strings: TemplateStringsArray) => {
      const q = strings.join("?").replace(/\s+/g, " ").trim();
      if (q.includes("FROM canvases")) {
        return [{ status: "active", project_id: projectId, target_json: { network_policy: { allow_egress: false } } }];
      }
      if (q.startsWith("SELECT * FROM jobs WHERE id=")) return [baseJobRow];
      if (q.startsWith("SELECT id FROM job_attempts WHERE job_id=")) return [{ id: attemptId }];
      if (q.startsWith("SELECT payload_json,job_seq FROM events")) return [{ job_seq: 1, payload_json: recoveryState }];
      if (q.startsWith("SELECT count(*)::int AS count FROM events")) return [{ count: 0 }];
      if (q.includes("kind'='handoff'")) return [{ job_seq: 5 }];
      if (q.startsWith("SELECT id FROM jobs WHERE id=") && q.includes("execution_deadline_at")) return [{ id: jobId }];
      if (q.startsWith("SELECT event_id FROM events WHERE job_id=")) return [];
      if (q.startsWith("SELECT status,cancel_requested FROM job_attempts")) return [{ status: "active", cancel_requested: false }];
      if (q.includes("AS completion_blocking_unknown")) {
        return [{ unknown: 1, completion_blocking_unknown: 1, pending: 0, inflight_gateway_pending: 0, accepted: 0, effects_sha256: effectsSha }];
      }
      if (q.includes("budget_owner_job_id")) return [{ id: jobId, budget_owner_job_id: null }];
      if (q.includes("clock_timestamp() AS observed_at")) return [{ observed_at: new Date(), deadline: new Date(futureDeadline) }];
      if (q.includes("FROM finding_verification_rounds") && q.includes("verify_job_id IS NULL")) {
        // 模拟画布上存在 pending、verify_job_id IS NULL、eligibility='waiting_evidence' 的被动轮次
        return [{ "?column?": 1 }];
      }
      if (q.includes("COUNT(*)::int AS count FROM jobs")) return [{ count: 0 }];
      return [];
    },
    { json: (v: unknown) => v },
  ) as unknown as HubOrchestrationTransaction;

  const evidence = await readCompletionRecoveryEvidence(fakeTx as never, baseJobRow as never, attemptId);
  recoveryState = {
    v: 1,
    authority: "scheduler",
    subtype: "completion_recovery",
    kind: "state",
    recovery_ref: recoveryRef,
    target_job_id: jobId,
    target_attempt_id: attemptId,
    project_id: projectId,
    canvas_id: "canvas-1",
    snapshot_sha256: snapSha,
    recovery_revision: 1,
    evidence_sha256: evidence.sha256,
    status: "needed",
    code: "COMPLETION_EFFECT_UNKNOWN",
    receipt_ref: receiptRef,
    first_observed_at: "2026-12-23T00:00:00.000Z",
    deadline: futureDeadline,
    wake_limit: 3,
    wakes_used: 0,
    blocking: { unknown: 1, pending: 0 },
    effects: [],
    truncated: false,
    remaining: 0,
  };

  const app = createHubOrchestrationApplication(fakeTx, {
    rulesForProject: async () => ({
      minVerifySeverity: "high",
      auditTimeoutSec: 60,
      hubEnabled: true,
      maxHubRounds: 3,
    }),
    lockCanvasForConvergence: async () => true,
    readCanvasConvergence: async () => ({ hub_paused: false, auto_stopped: false }),
    patchCanvasConvergence: async () => {
      patchedConvergence += 1;
      throw new Error("completionRecovery 唤醒绝不得调用 stopHubForUnclosedVerify / patchCanvasConvergence");
    },
    careSeverities: () => ["critical", "high"],
    resolveAgentSnapshotForJob: async () => {
      reachedSnapshotResolution = true;
      throw continued;
    },
    recordJobSharedAssets: async () => {},
    fixedPriorityForJob: () => 500,
    insertEdgeIfAbsent: async () => undefined,
    settleCanvasFindingsAtGuardrail: async () => undefined,
    evaluateAnalysisCompleteGate: async () => ({ ok: false, blockers: [] }),
    hasSucceededRoleWork: async () => false,
    maybeDispatchReport: async () => undefined,
    settleStalledFinding: async () => true,
  });

  await assert.rejects(
    app.maybeTriggerHub(
      fakeTx,
      { id: jobId, project_id: projectId, canvas_id: "canvas-1", type: "test" },
      {
        completionRecovery: recoveryState,
        trigger: { kind: "completion_recovery", recovery_refs: [] },
      },
    ),
    (err) => err === continued,
  );
  assert.equal(patchedConvergence, 0);
  assert.equal(reachedSnapshotResolution, true);
});

test("hasActiveRunnableJobs 在 idleWake 路径排除在飞 report Job，避免报告阻塞画布收敛唤醒", async () => {
  for (const jobId of ["worker-job-1", undefined] as const) {
    const runnableQueries: string[] = [];
    const continued = new Error("idleWake passed hasActiveRunnableJobs");
    let hasNonReportRunnable = false;

    const run = async (activeJobs: Array<{ id: string; type: string; status: string }>) => {
      runnableQueries.length = 0;
      const query = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?").replace(/\s+/gu, " ").trim();
        if (text.startsWith("SELECT status FROM canvas_nodes")) return [{ status: "running" }];
        if (text.startsWith("SELECT target_json FROM canvases")) return [{ target_json: {} }];
        if (text.startsWith("SELECT 1 FROM jobs WHERE canvas_id = ? AND type = 'hub_reason'")) {
          return [];
        }
        if (text.startsWith("SELECT 1 FROM jobs WHERE canvas_id = ?")) {
          runnableQueries.push(text);
          const excludeId = text.includes("AND id <> ?") ? String(values[1]) : null;
          const excludesReport = text.includes("AND type <> 'report'");
          const matched = activeJobs.filter(
            (item) =>
              (!excludeId || item.id !== excludeId) &&
              (!excludesReport || item.type !== "report") &&
              ["pending", "claimed", "provisioning", "running", "waiting_human"].includes(item.status),
          );
          hasNonReportRunnable = matched.length > 0;
          return matched.length > 0 ? [{ "?column?": 1 }] : [];
        }
        throw continued;
      };
      const tx = Object.assign(query, { json: (value: unknown) => value }) as unknown as HubOrchestrationTransaction;
      const app = createHubOrchestrationApplication(tx, {
        rulesForProject: async () => ({
          minVerifySeverity: "high",
          auditTimeoutSec: 60,
          hubEnabled: true,
          maxHubRounds: 3,
        }),
        lockCanvasForConvergence: async () => true,
        readCanvasConvergence: async () => ({ hub_paused: false, auto_stopped: false }),
        patchCanvasConvergence: async () => ({ hub_paused: false, auto_stopped: false }),
        careSeverities: () => ["critical", "high"],
        resolveAgentSnapshotForJob: async () => {
          throw continued;
        },
        recordJobSharedAssets: async () => {},
        fixedPriorityForJob: () => 500,
        insertEdgeIfAbsent: async () => undefined,
        settleCanvasFindingsAtGuardrail: async () => undefined,
        evaluateAnalysisCompleteGate: async () => ({ ok: false, blockers: [] }),
        hasSucceededRoleWork: async () => false,
        maybeDispatchReport: async () => undefined,
        settleStalledFinding: async () => true,
      });

      return app.maybeTriggerHub(
        tx,
        { id: jobId, project_id: "project-1", canvas_id: "canvas-1", type: "audit" },
        { idleWake: true },
      );
    };

    // 仅存在在飞的 report Job 时不得阻断 idleWake，应继续进入后续 Hub 判定。
    await assert.rejects(
      run([{ id: "report-job-1", type: "report", status: "running" }]),
      (err) => err === continued,
    );
    assert.equal(runnableQueries.length, 1);
    assert.match(runnableQueries[0]!, /AND type <> 'report'/);
    assert.equal(hasNonReportRunnable, false);

    // 存在在飞的非 report Job（例如 audit）时仍正常阻断 idleWake（直接返回而不触发 Hub）。
    await run([
      { id: "report-job-1", type: "report", status: "running" },
      { id: "audit-job-2", type: "audit", status: "running" },
    ]);
    assert.equal(runnableQueries.length, 1);
    assert.equal(hasNonReportRunnable, true);
  }
});
