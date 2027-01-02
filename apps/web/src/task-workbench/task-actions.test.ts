import assert from "node:assert/strict";
import test from "node:test";
import {
  dedupeTaskActions,
  isInterruptedJobReplaySafe,
  projectDashboardActions,
  projectFindingActions,
  projectJobActions,
  projectTaskActions,
  projectUnknownEffectAction,
  sortTaskActions,
} from "./task-actions";
import type { EffectReconciliationItem, JobEffectSummary } from "../api";
import type { TaskAction } from "./types";

test("a current terminal projection suppresses guessed timeout work while preserving permitted recovery", () => {
  const job = { id: "ended", status: "timeout", error: "timeout 503 retry", execution_state: {
    authority: "scheduler" as const, status: "timeout", allowed_actions: ["inspect_state"], blocker: "execution_inactive",
  } };
  assert.deepEqual(projectJobActions({ job, effects: [] }).actions, []);
  job.execution_state.allowed_actions = ["request_recovery"];
  assert.equal(projectJobActions({ job, effects: [] }).actions[0]?.recommended_action, "request_recovery");
  job.execution_state.allowed_actions = ["inspect_state"];
  assert.equal(projectJobActions({ job, effects: [{ effect_id: "run", effect_kind: "agent_run", status: "unknown" }] })
    .actions[0]?.kind, "unknown_effect");
  assert.equal(projectJobActions({ job: { ...job, execution_state: { ...job.execution_state, blocker: null } },
    effects: [{ effect_id: "run", effect_kind: "agent_run", status: "unknown" }] }).actions[0]?.kind, "unknown_effect");
});

function action(partial: Partial<TaskAction> & Pick<TaskAction, "id" | "kind" | "priority">): TaskAction {
  return {
    title: partial.id,
    reason: "r",
    impact: "i",
    evidence_refs: partial.evidence_refs ?? [],
    recommended_action: "review_evidence",
    reversible: true,
    next_state: "needs_human",
    ...partial,
  };
}

test("actions classify conflict, human, repair, retry and unknown effect", () => {
  const rows = projectTaskActions({
    findings: [
      { id: "f1", title: "登录绕过", verify_status: "confirmed" },
      { id: "f2", title: "待确认项", verify_status: "needs_human" },
    ],
    facts: [
      { id: "a", verification: { finding_id: "f1", outcome: "supports" } },
      { id: "b", verification: { finding_id: "f1", outcome: "refutes" } },
      { id: "c", verification_status: "needs_human", finding: { id: "f2" } },
    ],
    jobs: [
      { id: "j1", type: "review", status: "waiting_human" },
      { id: "j2", type: "test", status: "failed", error: "schema mismatch" },
      { id: "j3", type: "explore", status: "timeout", replay_safe: true },
    ],
    interventions: [{ id: "h1", reason: "请确认复现步骤", findingId: "f2", jobId: "j1", pending: true }],
    reportStale: true,
  });

  assert.equal(rows[0]?.kind, "human_decision");
  assert.equal(rows[0]?.priority, "critical");
  assert.match(rows[0]?.title ?? "", /冲突/);
  assert.ok(!rows.some((row) => row.id === "finding:f2:needs_human"), "the concrete request replaces its generic Finding wait");
  assert.ok(rows.some((row) => row.id === "human:h1"));
  assert.ok(rows.some((row) => row.recommended_action === "reply_to_agent"));
  assert.ok(rows.some((row) => row.kind === "platform_blocker"));
  assert.ok(rows.some((row) => row.kind === "transient_retry"));
  assert.ok(rows.some((row) => row.id === "report:stale"));

  const unknown = projectUnknownEffectAction({ jobId: "j9", effectId: "e1", effectKind: "http_request" });
  assert.equal(unknown.kind, "unknown_effect");
  assert.equal(unknown.reversible, false);
  assert.equal(unknown.recommended_action, "confirm_unknown_effect");
  assert.equal(unknown.next_state, "needs_confirmation");
  assert.doesNotMatch(unknown.title, /失败/);
});

test("timeout or orphan without a proven effect ledger needs confirmation, not retry", () => {
  assert.equal(isInterruptedJobReplaySafe({ id: "j", status: "timeout" }), false);
  assert.equal(isInterruptedJobReplaySafe({
    id: "j",
    status: "timeout",
    replay_safe: true,
    unknown_effects: [{ effect_id: "e1", status: "unknown" }],
  }), false);
  assert.equal(isInterruptedJobReplaySafe({ id: "j", status: "orphan", replay_safe: true }), true);

  const unproven = projectTaskActions({
    jobs: [
      { id: "t1", type: "explore", status: "timeout" },
      { id: "o1", type: "review", status: "orphan" },
      {
        id: "t2",
        type: "test",
        status: "timeout",
        unknown_effects: [{ effect_id: "e9", effect_kind: "http_request", status: "effect_pending" }],
      },
    ],
  });
  assert.equal(unproven.length, 3);
  for (const row of unproven) {
    assert.equal(row.kind, "unknown_effect");
    assert.equal(row.recommended_action, "needs_confirmation");
    assert.equal(row.next_state, "needs_confirmation");
    assert.equal(row.reversible, false);
    assert.notEqual(row.recommended_action, "retry_same_session");
    assert.doesNotMatch(row.title, /可安全重试/);
  }
  assert.ok(unproven.some((row) => row.evidence_refs.includes("effect:e9")));

  const proven = projectTaskActions({
    jobs: [{ id: "t3", type: "explore", status: "timeout", replay_safe: true }],
  });
  assert.equal(proven[0]?.kind, "transient_retry");
  assert.equal(proven[0]?.recommended_action, "inspect_recovery");
});

test("dashboard and job projectors keep unproven timeout in needs_confirmation", () => {
  const dashboard = projectDashboardActions({
    jobs: [{ id: "j5", project_id: "p1", canvas_id: "c1", type: "test", status: "orphan" }],
    findings: [],
  });
  assert.equal(dashboard[0]?.kind, "unknown_effect");
  assert.equal(dashboard[0]?.recommended_action, "needs_confirmation");
  assert.equal(dashboard[0]?.href, "/projects/p1/tasks/c1?tab=jobs&job=j5");

  const job = projectJobActions({
    job: { id: "j6", type: "test", status: "timeout", error: "gateway timeout" },
    effects: [{ effect_id: "eff", effect_kind: "egress", status: "unknown" }],
  });
  assert.equal(job.repair?.category, "unknown_external_effect");
  assert.equal(job.actions[0]?.next_state, "needs_confirmation");
  assert.equal(job.actions[0]?.recommended_action, "needs_confirmation");

  const provenJob = projectJobActions({
    job: { id: "j7", type: "test", status: "timeout" },
    effects: [],
  });
  assert.equal(provenJob.repair?.category, "permanent_failure");
  assert.equal(provenJob.actions[0]?.recommended_action, "inspect_recovery");

  assert.equal(projectFindingActions({
    finding: { id: "f9", title: "旧失败", verify_status: "pending" },
    jobError: "old boom",
    jobStatus: "failed",
  })[0]?.kind, "human_decision");

  const settledProvision = projectJobActions({
    job: { id: "j8", type: "audit", status: "failed", error: "DOCKER::SANDBOX_START_FAILED" },
    effects: [{ effect_id: "provision:1", effect_kind: "provision", status: "settled" }],
  });
  assert.notEqual(settledProvision.repair?.category, "unknown_external_effect");
  assert.deepEqual(settledProvision.repair?.accepted_effects, ["沙箱准备 ×1"]);
  assert.equal(settledProvision.repair?.unknown_effects.length, 0);
});

test("sort and dedupe keep a single highest-priority action per evidence", () => {
  const sorted = sortTaskActions([
    action({ id: "b", kind: "transient_retry", priority: "normal" }),
    action({ id: "a", kind: "human_decision", priority: "critical" }),
    action({ id: "c", kind: "model_repair", priority: "high" }),
  ]);
  assert.deepEqual(sorted.map((row) => row.id), ["a", "c", "b"]);

  const deduped = dedupeTaskActions([
    action({ id: "x", kind: "human_decision", priority: "high", evidence_refs: ["finding:1"] }),
    action({ id: "y", kind: "human_decision", priority: "normal", evidence_refs: ["finding:1"] }),
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]?.id, "x");
});


test("host current projection governs repair, human wait and recovery independently of historical errors", () => {
  const project = (status: string, allowed_actions: string[], blocker: string | null, error = "schema mismatch") =>
    projectTaskActions({ jobs: [{ id: "job", status, error,
      execution_state: { authority: "scheduler", status, allowed_actions, blocker } }] })[0];
  assert.equal(project("running", ["correct_proposal"], null)?.recommended_action, "correct_proposal");
  assert.equal(project("waiting_human", ["reconcile_effects"], "effects_require_reconciliation")?.kind, "unknown_effect");
  assert.equal(project("waiting_human", ["wait_for_human"], "human_already_accepted")?.recommended_action, "inspect_recovery", "without a human node, inspect the current state instead of guessing a reply");
  const platform = project("waiting_human", ["wait_for_platform", "request_recovery"], "platform_blocker_accepted");
  assert.equal(platform?.kind, "platform_blocker");
  assert.equal(platform?.recommended_action, "inspect_recovery", "configuration/authority repair is not an Agent reply or automatic resume");
  assert.notEqual(project("waiting_human", ["inspect_state"], "wait_subject_unknown")?.recommended_action, "reply_to_agent");
  assert.equal(project("failed", ["request_recovery"], "execution_inactive")?.recommended_action, "request_recovery");
  assert.equal(project("failed", ["inspect_state"], "REPAIR_DEADLINE_EXHAUSTED")?.recommended_action, "inspect_recovery");
  const ended = projectTaskActions({ jobs: [{ id: "ended", status: "failed", error: "invalid_payload" }] })[0];
  assert.equal(ended?.kind, "platform_blocker");
  assert.notEqual(ended?.recommended_action, "retry_same_session");
  assert.equal(ended?.next_state, "failed");
});

test("an accepted human request replaces its duplicate waiting_human projection", () => {
  const guidance = {
    question: "是否允许这项任务继续？",
    required_action: "在平台中确认授权范围",
    reply_instructions: "回复确认的范围，不要粘贴秘密",
    after_reply: "Agent 会按宿主准入重新提交",
  };
  const rows = projectTaskActions({
    jobs: [{
      id: "job-human",
      status: "waiting_human",
      execution_state: { authority: "scheduler", status: "waiting_human", allowed_actions: ["wait_for_human"], blocker: "human_already_accepted" },
    }],
    interventions: [{ id: "human-2", reason: "完整请求原因", findingId: "finding-2", jobId: "job-human", pending: true, guidance, guidanceStatus: "available", subjectKind: "business_decision", subjectLabel: "业务决定" }],
  });
  const humanBlockers = rows.filter((row) => row.evidence_refs.includes("job:job-human") && row.kind === "human_decision");
  assert.equal(humanBlockers.length, 1);
  assert.equal(humanBlockers[0]?.id, "human:human-2");
  assert.deepEqual(humanBlockers[0]?.human_request?.guidance, guidance);
  assert.ok(!humanBlockers[0].title.includes(guidance.question));
  assert.ok(!humanBlockers[0].reason.includes(guidance.question));

  const missingRequest = projectTaskActions({ jobs: [{ id: "job-without-node", status: "waiting_human" }] });
  assert.equal(missingRequest[0]?.recommended_action, "inspect_recovery", "a missing human node must keep the real recovery projection visible");
});

test("unknown effects and independent finding conflicts survive human-request deduplication", () => {
  const human = { id: "human-3", reason: "授权请求", findingId: "finding-3", jobId: "job-3", pending: true };
  const reconciliation = projectTaskActions({
    jobs: [{
      id: "job-3",
      status: "waiting_human",
      execution_state: {
        authority: "scheduler",
        status: "waiting_human",
        allowed_actions: ["wait_for_human", "reconcile_effects"],
        blocker: "effects_require_reconciliation",
      },
    }],
    interventions: [human],
  });
  assert.equal(reconciliation[0]?.kind, "unknown_effect", "effect reconciliation keeps its higher priority");
  assert.ok(reconciliation.some((row) => row.id === "human:human-3"));

  const conflict = projectTaskActions({
    facts: [
      { id: "supports", verification: { finding_id: "finding-4", outcome: "supports" } },
      { id: "refutes", verification: { finding_id: "finding-4", outcome: "refutes" } },
    ],
    interventions: [{ id: "human-finding", reason: "请检查证据", findingId: "finding-4", pending: true }],
  });
  assert.ok(conflict.some((row) => row.id === "finding:finding-4:conflict"));
  assert.ok(conflict.some((row) => row.id === "human:human-finding"));
});

test("a finding request replaces its generic needs_human card while conflict evidence stays separate", () => {
  const rows = projectTaskActions({
    findings: [{ id: "finding-request", title: "待人工项目", verify_status: "needs_human" }],
    facts: [
      { id: "finding-support", verification: { finding_id: "finding-request", outcome: "supports" } },
      { id: "finding-refute", verification: { finding_id: "finding-request", outcome: "refutes" } },
    ],
    interventions: [{
      id: "human-finding-request",
      reason: "请先核对该 Finding 的复现路径",
      findingId: "finding-request",
      pending: true,
      subjectKind: "finding",
      subjectLabel: "证据判断",
    }],
  });
  assert.ok(rows.some((row) => row.id === "human:human-finding-request"));
  assert.ok(rows.some((row) => row.id === "finding:finding-request:conflict"));
  assert.ok(!rows.some((row) => row.id === "finding:finding-request:needs_human"));
});

test("credential and authorization blockers merge with the accepted human request card", () => {
  for (const [kind, subjectLabel] of [["credential", "凭据配置"], ["authorization", "授权确认"]] as const) {
    const rows = projectTaskActions({
      jobs: [{
        id: `job-${kind}`,
        status: "waiting_human",
        execution_state: {
          authority: "scheduler",
          status: "waiting_human",
          allowed_actions: ["wait_for_platform"],
          blocker: "platform_blocker_accepted",
        },
      }],
      interventions: [{
        id: `human-${kind}`,
        reason: "平台等待当前配置或授权请求",
        jobId: `job-${kind}`,
        pending: true,
        subjectKind: kind,
        subjectLabel,
      }],
    });
    const blockers = rows.filter((row) => row.evidence_refs.includes(`job:job-${kind}`));
    assert.equal(blockers.length, 1, `${kind} request and host projection represent one blocker`);
    assert.equal(blockers[0]?.kind, "platform_blocker");
    assert.equal(blockers[0]?.human_request?.subjectLabel, subjectLabel);
    assert.equal(blockers[0]?.recommended_action, "reply_to_agent");
  }
});

test("a human wait without a pending intervention asks to read details instead of claiming missing content", () => {
  const rows = projectTaskActions({ jobs: [{ id: "job-details", status: "waiting_human", execution_state: {
    authority: "scheduler", status: "waiting_human", allowed_actions: ["wait_for_human"], blocker: "human_already_accepted",
  } }], interventions: [{ id: "old-human", jobId: "job-details", reason: "已处理的历史问题", pending: false }] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "需要读取人工请求详情");
  assert.equal(rows[0].recommended_action, "inspect_recovery");
  assert.doesNotMatch(rows[0].title, /缺少|缺失/);
});

test("a pending intervention whose details have not loaded does not claim its instructions are absent", () => {
  for (const detailStatus of ["loading", "error"] as const) {
    const rows = projectTaskActions({ interventions: [{ id: "unread", pending: true, reason: "摘要", detailStatus }] });
    assert.doesNotMatch(rows[0].impact, /没有完整操作指引|缺少|缺失/);
    assert.equal(rows[0].human_request?.guidanceStatus, detailStatus);
  }
});

test("terminal human history never becomes a pending reply even with a stale intervention and wait permission", () => {
  for (const status of ["succeeded", "failed", "timeout", "cancelled", "orphan"]) {
    for (const allowed_actions of [["inspect_state", "read_receipt"], ["wait_for_human", "request_recovery"]]) {
      const rows = projectTaskActions({ jobs: [{ id: "job-closed", status, execution_state: {
        authority: "scheduler", status, allowed_actions, blocker: "human_request_closed",
      } }], interventions: [{ id: "stale-human", jobId: "job-closed", reason: "原请求", pending: true }] });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].kind, "platform_blocker");
      assert.match(rows[0].title, /历史人工请求/);
      assert.equal(rows[0].recommended_action, "inspect_recovery");
      assert.equal(rows[0].next_state, status);
      assert.equal(rows[0].human_request, undefined);
      assert.doesNotMatch(rows[0].title, /等待处理|等待人工|等待配置/);
    }
  }
});

test("terminal wait_for_human projection cannot create a human action even when the blocker is stale", () => {
  const rows = projectTaskActions({ jobs: [{ id: "ended", status: "failed", execution_state: {
    authority: "scheduler", status: "failed", allowed_actions: ["wait_for_human"], blocker: "human_already_accepted",
  } }] });
  assert.equal(rows[0]?.kind, "platform_blocker");
  assert.equal(rows[0]?.recommended_action, "inspect_recovery");
  assert.match(rows[0]?.title ?? "", /历史人工请求/);
});

test("terminal stale correct_proposal permission and an error cannot suggest model correction", () => {
  for (const status of ["succeeded", "failed", "timeout", "cancelled", "orphan"]) {
    for (const blocker of [null, "execution_inactive"]) {
      const rows = projectTaskActions({ jobs: [{ id: "ended-correction", status, error: "schema mismatch", execution_state: {
        authority: "scheduler", status, allowed_actions: ["correct_proposal"], blocker,
      } }] });
      assert.ok(rows.every((row) => row.recommended_action !== "correct_proposal" && row.kind !== "model_repair"));
    }
  }
});

test("terminal stale platform waits describe historical requests instead of waiting for configuration", () => {
  for (const status of ["succeeded", "failed", "timeout", "cancelled", "orphan"]) {
    const rows = projectTaskActions({ jobs: [{ id: "ended-platform", status, execution_state: {
      authority: "scheduler", status, allowed_actions: ["wait_for_platform"], blocker: "platform_blocker_accepted",
    } }] });
    assert.equal(rows[0]?.recommended_action, "inspect_recovery");
    assert.match(rows[0]?.title ?? "", /历史人工请求/);
    assert.doesNotMatch(rows[0]?.title ?? "", /等待配置|等待处理/);
  }
});

test("terminal human history keeps unresolved effects ahead of read-only history", () => {
  for (const status of ["unknown", "effect_pending"]) {
    const result = projectJobActions({ job: { id: "job-effects", status: "failed", execution_state: {
      authority: "scheduler", status: "failed", allowed_actions: ["inspect_state", "read_receipt"], blocker: "human_request_closed",
    } }, effects: [{ effect_id: "outstanding", effect_kind: "agent_run", status }] });
    assert.equal(result.actions[0]?.kind, "unknown_effect");
    assert.equal(result.actions[0]?.recommended_action, "confirm_unknown_effect");
    assert.match(result.actions[0]?.title ?? "", /对账/);
    assert.equal(result.repair?.category, "unknown_external_effect");
  }
  const rows = projectTaskActions({ jobs: [{ id: "job-reconcile", status: "timeout", execution_state: {
    authority: "scheduler", status: "timeout", allowed_actions: ["wait_for_human", "reconcile_effects"], blocker: "effects_require_reconciliation",
  } }], interventions: [{ id: "stale", jobId: "job-reconcile", reason: "原请求", pending: true }] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "unknown_effect");
  assert.equal(rows[0].recommended_action, "confirm_unknown_effect");
  assert.doesNotMatch(rows[0].title, /等待人工|等待处理/);
});

const rowId = "f712b031-44bd-4fca-a32b-81128b50b351";
const active = { id: "current", status: "active", finished_at: null, cancel_requested: false, error: null };
const inactive = { authority: "scheduler", status: "provisioning", blocker: "execution_inactive", allowed_actions: ["inspect_state"] } as const;
const reconcile = { ...inactive, blocker: "effects_require_reconciliation", allowed_actions: ["reconcile_effects"] };

function pendingEffect(kind: string, status = "provisioning") {
  const effect: JobEffectSummary = {
    id: rowId, attempt_id: active.id, effect_id: `${kind}:1`, effect_kind: kind, status: "effect_pending",
    error: null, effect_started_at: "2027-01-01T00:00:00Z", settled_at: null,
  };
  const item: EffectReconciliationItem = {
    effect_row_id: rowId, job_id: "job", job_type: "audit", job_status: status, attempt_id: active.id,
    effect_id: effect.effect_id, effect_kind: kind, status: "effect_pending", replay_policy: "never",
    ledger_settlement_status: null, missing_evidence: "effect_settlement_receipt", owner_role: "admin",
    diagnostics_path: "/jobs/job/recovery-diagnostics", settlement_path: `/jobs/job/effects/${rowId}/settlement`,
  };
  return { effect, item };
}

test("#2215 过期运行租约和异常准备操作按权威清单生成同一条紧急待办与修复反馈", () => {
  for (const [kind, status, attempt] of [
    ["agent_run", "running", active],
    ["provision", "provisioning", active],
    ["shared_asset_deliver", "provisioning", { ...active, cancel_requested: true }],
    ["sandbox_destroy", "provisioning", active],
  ] as const) {
    const { effect, item } = pendingEffect(kind, status);
    const state = status === "running" ? { ...inactive, status } : reconcile;
    for (const execution_state of [state, null, { ...state, status: "claimed" }]) {
      const job = { id: item.job_id, status, execution_state };
      const result = projectJobActions({ job, effects: [effect], attempts: [attempt], blockingEffects: [item] });
      assert.deepEqual(result.actions, projectTaskActions({ jobs: [{ ...job, attempts: [attempt],
        unknown_effects: [effect], blocking_effects: [item] }] }));
      assert.equal(result.actions.length, 1, kind);
      const [action] = result.actions;
      assert.equal(action.kind, "unknown_effect", kind);
      assert.equal(action.priority, "critical");
      assert.equal(action.reversible, false);
      assert.equal(action.recommended_action, "confirm_unknown_effect");
      assert.deepEqual(action.evidence_refs, ["job:job", `effect:${rowId}`]);
      assert.doesNotMatch(action.reason, /execution_inactive|effects_require_reconciliation|sandbox_destroy/);
      assert.equal(result.repair?.category, "unknown_external_effect");
      assert.deepEqual(result.repair?.unknown_effects.map(row => row.effect_kind), [kind]);
    }
  }
});

test("#2215 空清单覆盖缺失和滞后的执行记录，旧入口仍按原始效果保守判断", () => {
  const { effect } = pendingEffect("provision");
  const job = { id: "job", status: "provisioning", execution_state: reconcile };
  const stale = { ...active, id: "previous", status: "failed", error: "上次失败" };
  for (const attempts of [undefined, [], [stale], [active, stale]]) {
    assert.deepEqual(projectJobActions({ job, effects: [effect], attempts, blockingEffects: [] }), { actions: [], repair: null });
  }
  const legacy = projectJobActions({ job: { id: "job", status: "provisioning" }, effects: [effect] });
  assert.deepEqual(legacy.actions[0]?.evidence_refs, ["job:job", `effect:${rowId}`]);
  assert.equal(legacy.repair?.category, "unknown_external_effect");
  const stopped = projectJobActions({ job: { id: "job", status: "timeout", replay_safe: true }, effects: [effect], blockingEffects: [] });
  assert.equal(stopped.actions[0]?.recommended_action, "needs_confirmation");
  assert.equal(stopped.actions[0]?.reversible, false);
  assert.deepEqual(stopped.actions[0]?.evidence_refs, ["job:job"]);
  assert.deepEqual(stopped.repair?.unknown_effects, []);
});

test("#2215 仅正常准备可隐藏收口提示，最新执行异常和用量待核实仍可见", () => {
  const job = { id: "job", status: "provisioning", execution_state: inactive };
  const normal = { job, effects: [], blockingEffects: [], attempts: [active] };
  assert.deepEqual(projectJobActions(normal), { actions: [], repair: null });
  for (const change of [{ cancel_requested: true }, { status: "interrupted" }, { error: "准备失败" }, { finished_at: "2027-01-01T00:01:00Z" }]) {
    const latest = { ...active, ...change };
    for (const execution_state of [inactive, null]) {
      const result = projectJobActions({ ...normal, job: { ...job, execution_state }, attempts: [latest, { ...active, id: "previous" }] });
      assert.equal(result.actions[0]?.kind, "platform_blocker", JSON.stringify(change));
      assert.doesNotMatch(result.actions[0].reason, /execution_inactive/);
    }
  }
  const { item } = pendingEffect("gateway_model_request");
  const usage: EffectReconciliationItem = { ...item, status: "unknown", ledger_settlement_status: "unknown",
    missing_evidence: "job_usage_ledger_settled", owner_role: "platform_administrator", settlement_path: null };
  const result = projectJobActions({ ...normal, job: { ...job, execution_state: reconcile }, usageAwaitingVerification: [usage] });
  assert.match(result.actions[0]?.reason ?? "", /核实.*用量|用量.*核实/);
  assert.notEqual(result.repair?.category, "unknown_external_effect");
  assert.deepEqual(result.actions[0].evidence_refs, ["job:job"]);
  const ended = projectJobActions({ ...normal, job: { ...job, status: "timeout", execution_state: { ...reconcile, status: "timeout" } },
    usageAwaitingVerification: [usage] });
  assert.notEqual(ended.repair?.category, "unknown_external_effect");
  assert.deepEqual(ended.repair?.unknown_effects, []);
  assert.match(ended.actions[0].reason, /用量/);
});

test("#2215 真实阻塞不能被与动作不同步的原始账本或等待态覆盖", () => {
  const { item } = pendingEffect("sandbox_destroy", "waiting_human");
  for (const status of ["waiting_human", "failed", "orphan"]) {
    const [action] = projectTaskActions({ jobs: [{ id: "job", status, unknown_effects: [], blocking_effects: [item], replay_safe: true }] });
    assert.equal(action.kind, "unknown_effect");
    assert.equal(action.reversible, false);
    assert.deepEqual(action.evidence_refs, ["job:job", `effect:${rowId}`]);
  }
});

test("active job with in-flight effect_pending entries never triggers false-positive diagnostics", () => {
  const activeAttempt = { id: "att-active", status: "active", finished_at: null };
  const inFlightEffects = [
    { effect_id: "agent_run:1", attempt_id: "att-active", effect_kind: "agent_run", status: "effect_pending" },
    { effect_id: "gateway_model_request:1", attempt_id: "att-active", effect_kind: "gateway_model_request", status: "effect_pending" },
  ];
  const running = projectJobActions({
    job: { id: "job-running", status: "running", error: null },
    attempts: [activeAttempt],
    effects: inFlightEffects,
  });
  assert.deepEqual(running, { actions: [], repair: null });

  const waitingHuman = projectJobActions({
    job: { id: "job-wait", status: "waiting_human", error: null },
    attempts: [activeAttempt],
    effects: inFlightEffects,
  });
  assert.deepEqual(waitingHuman, { actions: [], repair: null });

  // 混合历史状态：活跃 Job 下历史已结束 Attempt 的 effect_pending 仍必须报错且保留对账入口
  const mixed = projectJobActions({
    job: { id: "job-mixed", status: "running", error: null },
    attempts: [
      { id: "att-old", status: "failed", finished_at: "2026-12-26T00:00:00.000Z" },
      { id: "att-cur", status: "active", finished_at: null },
    ],
    effects: [
      { effect_id: "agent_run:old", attempt_id: "att-old", effect_kind: "agent_run", status: "effect_pending" },
      { effect_id: "agent_run:cur", attempt_id: "att-cur", effect_kind: "agent_run", status: "effect_pending" },
    ],
  });
  assert.equal(mixed.actions[0]?.kind, "unknown_effect");
  assert.equal(mixed.repair?.category, "unknown_external_effect");
  assert.deepEqual(
    mixed.repair?.unknown_effects.map((e) => e.effect_id),
    ["agent_run:old"],
  );

  // 缺少 Attempt 证据、缺失 attempt_id 或 Attempt 已有 finished_at 时必须 fail closed
  const missingAttempts = projectJobActions({
    job: { id: "job-no-attempts", status: "running", error: null },
    effects: [{ effect_id: "agent_run:1", attempt_id: "att-active", effect_kind: "agent_run", status: "effect_pending" }],
  });
  assert.equal(missingAttempts.actions[0]?.kind, "unknown_effect");

  const missingAttemptId = projectJobActions({
    job: { id: "job-no-att-id", status: "running", error: null },
    attempts: [activeAttempt],
    effects: [{ effect_id: "agent_run:1", effect_kind: "agent_run", status: "effect_pending" }],
  });
  assert.equal(missingAttemptId.actions[0]?.kind, "unknown_effect");

  const finishedActiveAttempt = projectJobActions({
    job: { id: "job-finished-att", status: "running", error: null },
    attempts: [{ id: "att-active", status: "active", finished_at: "2026-12-26T00:01:00.000Z" }],
    effects: [{ effect_id: "agent_run:1", attempt_id: "att-active", effect_kind: "agent_run", status: "effect_pending" }],
  });
  assert.equal(finishedActiveAttempt.actions[0]?.kind, "unknown_effect");

  // 仅含待核实网关用量的 unknown 效果不得被误判为 replay_safe=true
  const timeoutWithUsageUnknown = projectJobActions({
    job: { id: "job-timeout-usage", status: "timeout", error: null },
    effects: [{
      effect_id: "gateway_model_request:1",
      attempt_id: "att-old",
      effect_kind: "gateway_model_request",
      status: "unknown",
      usage_awaiting_verification: true,
    }],
  });
  assert.equal(timeoutWithUsageUnknown.actions[0]?.kind, "unknown_effect");
  assert.notEqual(timeoutWithUsageUnknown.actions[0]?.kind, "transient_retry");
  assert.doesNotMatch(timeoutWithUsageUnknown.actions[0]?.reason ?? "", /证明没有未决外部效果/);

  // 终态遗留相同 effect_pending 仍必须报错并拦截自动重试
  for (const terminalStatus of ["failed", "timeout"] as const) {
    const ended = projectJobActions({
      job: { id: `job-${terminalStatus}`, status: terminalStatus, error: null },
      attempts: [activeAttempt],
      effects: inFlightEffects,
    });
    assert.equal(ended.actions[0]?.kind, "unknown_effect");
    assert.equal(ended.repair?.category, "unknown_external_effect");
  }

  // 活跃 Job 中明确为 unknown 的效果仍需警示
  const runningUnknown = projectJobActions({
    job: { id: "job-running-unknown", status: "running", error: null },
    attempts: [activeAttempt],
    effects: [{ effect_id: "agent_run:1", attempt_id: "att-active", effect_kind: "agent_run", status: "unknown" }],
  });
  assert.equal(runningUnknown.actions[0]?.kind, "unknown_effect");
  assert.equal(runningUnknown.repair?.category, "unknown_external_effect");
});

test("#1995 closed and non-open dispositions (including confirmed_vuln) and refuted/false_positive are excluded without suppressing independent human requests", () => {
  const closedDispositions = ["archived", "rejected_fp", "resolved", "duplicate", "confirmed_vuln"] as const;
  const findings = [
    ...closedDispositions.map((disposition) => ({
      id: `hr-${disposition}`,
      title: `已处置高危-${disposition}`,
      severity: "critical",
      verify_status: "pending",
      disposition,
      project_id: "p1",
      canvas_id: "c1",
    })),
    ...closedDispositions.map((disposition) => ({
      id: `nh-${disposition}`,
      title: `待人工非开放-${disposition}`,
      severity: "high",
      verify_status: "needs_human",
      disposition,
      project_id: "p1",
      canvas_id: "c1",
    })),
    {
      id: "hr-refuted",
      title: "已反驳高危",
      severity: "critical",
      verify_status: "refuted",
      disposition: "open",
      project_id: "p1",
      canvas_id: "c1",
    },
    {
      id: "hr-fp",
      title: "历史误报高危",
      severity: "high",
      verify_status: "false_positive",
      disposition: "open",
      project_id: "p1",
      canvas_id: "c1",
    },
    // 仍应保留的开放项（含缺省 disposition 为 null/undefined 与普通严重度开放待人工）
    {
      id: "hr-open",
      title: "开放严重",
      severity: "critical",
      verify_status: "pending",
      disposition: "open",
      project_id: "p1",
      canvas_id: "c1",
    },
    {
      id: "hr-accepted",
      title: "已接受高危",
      severity: "high",
      verify_status: "verifying",
      disposition: "accepted",
      project_id: "p1",
      canvas_id: "c1",
    },
    {
      id: "hr-reproducing",
      title: "复现中高危",
      severity: "high",
      verify_status: "needs_human",
      disposition: "human_reproducing",
      project_id: "p1",
      canvas_id: "c1",
    },
    {
      id: "hr-null-disp",
      title: "缺省处置高危",
      severity: "HIGH",
      verify_status: "needs_human",
      disposition: null,
      project_id: "p1",
      canvas_id: "c1",
    },
    {
      id: "hr-null-pending",
      title: "缺省处置待验证高危",
      severity: "high",
      verify_status: "pending",
      disposition: null,
      project_id: "p1",
      canvas_id: "c1",
    },
    {
      id: "med-undef-disp",
      title: "普通严重度缺省待人工",
      severity: "medium",
      verify_status: "needs_human",
      project_id: "p1",
      canvas_id: "c1",
    },
  ];

  const taskRows = projectTaskActions({
    findings,
    jobs: [{ id: "j-wait", status: "waiting_human" }],
    interventions: [{
      id: "h-indep",
      reason: "即使关联发现已是 confirmed_vuln，独立人工请求仍需处理",
      findingId: "nh-confirmed_vuln",
      pending: true,
    }],
  });

  for (const disposition of closedDispositions) {
    assert.ok(
      !taskRows.some((row) => row.id === `finding:nh-${disposition}:needs_human`),
      `needs_human + ${disposition} 不得生成 finding 待办`,
    );
  }
  assert.ok(taskRows.some((row) => row.id === "finding:hr-reproducing:needs_human"));
  assert.ok(taskRows.some((row) => row.id === "finding:hr-null-disp:needs_human"));
  assert.ok(taskRows.some((row) => row.id === "finding:med-undef-disp:needs_human"));
  assert.ok(taskRows.some((row) => row.id === "human:h-indep"), "独立人工请求不得被关联发现处置状态压制");
  assert.ok(taskRows.some((row) => row.id === "job:j-wait:waiting_human"), "独立 waiting_human 任务不得被压制");

  const dashboardRows = projectDashboardActions({
    jobs: [],
    findings,
  });
  for (const disposition of closedDispositions) {
    assert.ok(!dashboardRows.some((row) => row.id === `finding:hr-${disposition}:risk`), `closed ${disposition} 不得进入高危风险待办`);
    assert.ok(!dashboardRows.some((row) => row.id === `finding:nh-${disposition}:risk`), `needs_human + ${disposition} 不得进入高危风险待办`);
    assert.ok(!dashboardRows.some((row) => row.id === `finding:nh-${disposition}:needs_human`), `needs_human + ${disposition} 不得进入待人工待办`);
  }
  assert.ok(!dashboardRows.some((row) => row.id === "finding:hr-refuted:risk"));
  assert.ok(!dashboardRows.some((row) => row.id === "finding:hr-fp:risk"));
  assert.ok(dashboardRows.some((row) => row.id === "finding:hr-open:risk"));
  assert.ok(dashboardRows.some((row) => row.id === "finding:hr-accepted:risk"));
  assert.ok(dashboardRows.some((row) => row.id === "finding:hr-null-pending:risk"));
  // needs_human 的开放高危发现会先由 projectTaskActions 生成 needs_human 动作并按 evidence_refs 去重为单条。
  assert.equal(dashboardRows.filter((row) => row.evidence_refs.includes("finding:hr-reproducing")).length, 1);
  assert.equal(dashboardRows.filter((row) => row.evidence_refs.includes("finding:hr-null-disp")).length, 1);
  assert.equal(dashboardRows.find((row) => row.id === "finding:hr-open:risk")?.priority, "critical");
  assert.equal(dashboardRows.find((row) => row.evidence_refs.includes("finding:hr-null-disp"))?.priority, "high");
  assert.ok(dashboardRows.some((row) => row.id === "finding:med-undef-disp:needs_human"));
});
