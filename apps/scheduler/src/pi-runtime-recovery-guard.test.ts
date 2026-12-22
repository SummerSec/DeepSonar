import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { sql } from "./db.js";
import { createCompletionNudgeDecision, evaluateCompletionNudgeDecision } from "./completion-nudge-guard.js";
import { isActiveInflightPendingEffect } from "./domains/job-attempt/active-inflight-effect.js";
import { completionRecoveryIdentity } from "./domains/job-attempt/recovery.js";
import { createPiRuntimeRecoveryGuard, piRecoveryPermission } from "./pi-runtime-recovery-guard.js";
import { registerRuntimeHandler, unregisterRuntimeHandler } from "./domains/platform-api/registry.js";

type State = NonNullable<Parameters<typeof piRecoveryPermission>[0]>;
const attemptId = randomUUID();
const live = (): State => ({ authority: "scheduler", status: "running", active_attempt_id: attemptId,
  accepted_terminal: null, accepted_history_ref: null, human_wait_kind: null, wait_owner: null, allowed_actions: ["correct_proposal"], blocker: null,
  next_proposal_revision: 0, remaining_attempts: 3, current_state_ref: "/control/v1/jobs/fixture/operations/mark_job_done",
  recovery_requires_admission: true, receipt_is_historical: true });

test("#958 Pi recovery uses the existing completion authority and exact Attempt", () => {
  assert.deepEqual(piRecoveryPermission(live(), attemptId), { allowed: true });
  assert.deepEqual(piRecoveryPermission(live(), ""), { allowed: false, reason: "attempt_identity_missing" });
  assert.deepEqual(piRecoveryPermission(live(), randomUUID()), { allowed: false, reason: "attempt_identity_mismatch" });
  for (const state of [null, { ...live(), active_attempt_id: randomUUID() },
    { ...live(), status: "pending" }, { ...live(), allowed_actions: [] },
    { ...live(), blocker: "execution_inactive" }, { ...live(), blocker: "repair_generation_not_owned" }]) {
    assert.equal(piRecoveryPermission(state, attemptId).allowed, false);
  }
  const blocked: Array<[Partial<State>, string]> = [
    [{ accepted_terminal: "human" }, "waiting_human"],
    [{ accepted_terminal: "done" }, "completion_accepted"],
    [{ blocker: "effects_require_reconciliation" }, "unknown_external_effect"],
    [{ blocker: "repair_deadline_exhausted" }, "timeout"],
    [{ blocker: "repair_budget_exhausted" }, "budget_exhausted"],
    [{ status: "cancelled" }, "cancelled"],
  ];
  for (const [patch, reason] of blocked) assert.deepEqual(piRecoveryPermission({ ...live(), ...patch }, attemptId), { allowed: false, reason });
});

test("#958 accepted or prepared terminal prevents even a recovery SQL read", async () => {
  const db = (() => { throw new Error("must not query after terminal acceptance or without identity"); }) as unknown as typeof sql;
  assert.deepEqual(await createPiRuntimeRecoveryGuard(db, randomUUID(), "", () => ({ done: null, human: null, prepared: false }))(),
    { allowed: false, reason: "attempt_identity_missing" });
  for (const [terminal, reason] of [
    [{ done: null, human: {}, prepared: false }, "waiting_human"],
    [{ done: {}, human: null, prepared: false }, "completion_accepted"],
    [{ done: null, human: null, prepared: true }, "terminal_prepared"],
  ] as const) {
    const guard = createPiRuntimeRecoveryGuard(db, randomUUID(), attemptId, () => terminal);
    assert.deepEqual(await guard(), { allowed: false, reason });
  }
});

function storage(onRead: () => void, override: Record<string, unknown> = {}, members: string[] = []) {
  const db = Object.assign(async (strings: TemplateStringsArray,...parameters:unknown[]) => {
    const query = strings.join("?").replace(/\s+/g, " ");
    if (query.includes("COALESCE(budget_owner_job_id,id) AS root")) return [{ root: String(parameters[0]) }];
    if (query.includes("SELECT id FROM jobs WHERE id=")) return (members.length ? members : [String(parameters[0])]).map(id => ({ id }));
    if (query.includes("FROM job_continuations")) return [];
    if (query.includes("AS revision")) return [{ count: 0, revision: null, ...override }];
    if (query.includes("payload_json->>'subtype'=") && query.includes("payload_json->>'kind'='state'")) {
      return override.recoveryRow ? [override.recoveryRow] : [];
    }
    if (query.includes("payload_json->>'subtype'=") && query.includes("payload_json->>'kind'='wake'")) {
      return [{ count: override.wakes_used ?? 0 }];
    }
    if (query.includes("payload_json->>'status'='rejected'")) {
      return override.rejectedReceipt ? [override.rejectedReceipt] : [];
    }
    if (query.includes("FROM job_attempt_effects e JOIN jobs j")) {
      return (override.repairUsageRows as unknown[]) ?? [];
    }
    if (query.includes("FROM job_attempt_effects e LEFT JOIN job_usage_ledger l") && query.includes("AND e.job_id<>")) {
      return override.foreignPendingRepairEffect ? [{ "?column?": 1 }] : [];
    }
    if (query.includes("FROM events")||query.includes("FROM human_requests")) return [];
    if (query.includes("COALESCE(e.status='unknown'")) return [];
    if (query.includes("e.effect_kind IN ('agent_run','agent_resume','gateway_model_request')")) return [];
    if (query.includes("SELECT id,project_id,status,lease_expires_at")) {
      onRead(); return [{ id:String(parameters[0]),project_id: randomUUID(),status: "running", leased: true, within_time: true, ...override }];
    }
    if (query.includes("SELECT id,status,cancel_requested")) return [{ id: attemptId, status: "active", cancel_requested: false, ...override }];
    if (query.includes("SELECT COUNT(*)::int AS count FROM job_attempt_effects")) {
      if (Array.isArray(override.effects)) {
        const jobStatus = override.status ?? "running";
        const attemptStatus = override.attempt_status ?? "active";
        const cancelRequested = override.cancel_requested === true;
        const currentAttemptId = typeof override.id === "string" ? override.id : attemptId;
        const blockingCount = (override.effects as Array<{ status: string; effect_kind: string; attempt_id?: string }>).filter((row) =>
          row.status === "unknown"
          || (row.status === "effect_pending" && !isActiveInflightPendingEffect({
            jobStatus,
            attemptStatus,
            attemptCancelRequested: cancelRequested,
            effectStatus: row.status,
            effectKind: row.effect_kind,
            effectAttemptId: row.attempt_id ?? currentAttemptId,
            attemptId: currentAttemptId,
          })),
        ).length;
        return [{ count: blockingCount }];
      }
      return [{ count: override.effect_count ?? 0 }];
    }
    throw new Error(`unexpected query: ${query}`);
  }, { begin: async (callback: (tx: unknown) => Promise<unknown>) => callback(db) }) as unknown as typeof sql;
  return db;
}

test("#958 recovery rereads live lease/deadline/cancel and terminal after awaiting SQL", async () => {
  const jobId = randomUUID();
  let terminal = { done: null as unknown, human: null as unknown, prepared: false };
  registerRuntimeHandler(jobId, async () => ({}), ["mark_job_done"]);
  try {
    assert.deepEqual(await createPiRuntimeRecoveryGuard(storage(() => {}), jobId, attemptId, () => terminal)(), { allowed: true });
    assert.deepEqual(await createPiRuntimeRecoveryGuard(storage(() => {}, {}, [randomUUID(),jobId]), jobId, attemptId, () => terminal)(), { allowed: true },
      "trusted multi-member budget reads preserve live execution checks");
    for (const override of [{ leased: false }, { within_time: false }, { cancel_requested: true }, { status: "cancelled" }]) {
      assert.equal((await createPiRuntimeRecoveryGuard(storage(() => {}, override), jobId, attemptId, () => terminal)()).allowed, false);
    }
    assert.deepEqual(await createPiRuntimeRecoveryGuard(storage(() => {}, { effect_count: 1 }), jobId, attemptId, () => terminal)(),
      { allowed: false, reason: "unknown_external_effect" });
    assert.deepEqual(await createPiRuntimeRecoveryGuard(storage(() => {}, { count: 10_000 }), jobId, attemptId, () => terminal)(),
      { allowed: false, reason: "budget_exhausted" });
    assert.deepEqual(await createPiRuntimeRecoveryGuard(storage(() => {}, { id: randomUUID() }), jobId, attemptId, () => terminal)(),
      { allowed: false, reason: "attempt_identity_mismatch" });
    const guard = createPiRuntimeRecoveryGuard(storage(() => { terminal = { ...terminal, human: {} }; }), jobId, attemptId, () => terminal);
    assert.deepEqual(await guard(), { allowed: false, reason: "waiting_human" });
  } finally { unregisterRuntimeHandler(jobId); }
});

test("#1750 evaluateCompletionNudgeDecision 区分平台未决效果阻塞与正常未提交/模型可修正拒绝", () => {
  // 真正未提交完成或普通模型可修正拒绝（无平台阻塞，allowed_actions 包含 correct_proposal）继续催促。
  assert.deepEqual(evaluateCompletionNudgeDecision(live(), null, attemptId), { allowed: true });
  assert.deepEqual(
    evaluateCompletionNudgeDecision(
      { ...live(), next_proposal_revision: 1, remaining_attempts: 7 },
      null,
      attemptId,
    ),
    { allowed: true },
  );
  // 对账完成后 completion_recovery 进入 awaiting_completion，无新阻塞时恢复允许催促。
  assert.deepEqual(evaluateCompletionNudgeDecision(live(), { status: "awaiting_completion" }, attemptId), { allowed: true });

  // 平台未决外部效果与持久化 completion_recovery 阻塞必须停止催促。
  assert.deepEqual(
    evaluateCompletionNudgeDecision({ ...live(), blocker: "effects_require_reconciliation", allowed_actions: ["reconcile_effects"] }, null, attemptId),
    { allowed: false, reason: "unknown_external_effect" },
  );
  assert.deepEqual(
    evaluateCompletionNudgeDecision(live(), { status: "needed" }, attemptId),
    { allowed: false, reason: "unknown_external_effect" },
  );
  for (const status of ["stop_requested", "closed"] as const) {
    assert.deepEqual(
      evaluateCompletionNudgeDecision(live(), { status }, attemptId),
      { allowed: false, reason: "completion_recovery_stopped" },
    );
  }
  assert.deepEqual(
    evaluateCompletionNudgeDecision(live(), { status: "completion_accepted" }, attemptId),
    { allowed: false, reason: "completion_accepted" },
  );

  // 终态、预算/超时、取消与 Attempt 身份不匹配同样停止催促。
  assert.deepEqual(evaluateCompletionNudgeDecision(live(), null, ""), { allowed: false, reason: "attempt_identity_missing" });
  assert.deepEqual(evaluateCompletionNudgeDecision(live(), null, randomUUID()), { allowed: false, reason: "attempt_identity_mismatch" });
  const blocked: Array<[Partial<State>, string]> = [
    [{ accepted_terminal: "human" }, "waiting_human"],
    [{ accepted_terminal: "done" }, "completion_accepted"],
    [{ blocker: "completion_already_accepted" }, "completion_accepted"],
    [{ blocker: "repair_deadline_exhausted" }, "timeout"],
    [{ status: "timeout" }, "timeout"],
    [{ blocker: "repair_budget_exhausted" }, "budget_exhausted"],
    [{ status: "cancelled" }, "cancelled"],
    [{ blocker: "execution_inactive", allowed_actions: ["inspect_state"] }, "inactive"],
  ];
  for (const [patch, reason] of blocked) {
    assert.deepEqual(evaluateCompletionNudgeDecision({ ...live(), ...patch }, null, attemptId), { allowed: false, reason });
  }
});

function recoveryStateRow(jobId: string, status: "needed" | "awaiting_completion" | "stop_requested" | "closed" | "completion_accepted") {
  return {
    job_seq: 7,
    payload_json: {
      v: 1,
      authority: "scheduler",
      subtype: "completion_recovery",
      kind: "state",
      recovery_ref: completionRecoveryIdentity(jobId, attemptId),
      target_job_id: jobId,
      target_attempt_id: attemptId,
      project_id: randomUUID(),
      canvas_id: randomUUID(),
      snapshot_sha256: "a".repeat(64),
      recovery_revision: 7,
      evidence_sha256: "b".repeat(64),
      status,
      code: "COMPLETION_EFFECT_UNKNOWN",
      receipt_ref: randomUUID(),
      first_observed_at: new Date().toISOString(),
      deadline: new Date(Date.now() + 60_000).toISOString(),
      wake_limit: 3,
      wakes_used: 0,
      blocking: { unknown: status === "needed" ? 1 : 0, pending: 0 },
      effects: [],
      truncated: false,
      remaining: 0,
    },
  };
}

test("#1750 createCompletionNudgeDecision 复用同源完成态与持久化 completion_recovery，并处理本地终态竞态", async () => {
  const noQueryDb = (() => { throw new Error("must not query after local terminal or missing identity"); }) as unknown as typeof sql;
  assert.deepEqual(
    await createCompletionNudgeDecision(noQueryDb, randomUUID(), "", () => ({ done: null, human: null, prepared: false }))(),
    { allowed: false, reason: "attempt_identity_missing" },
  );
  for (const [terminal, reason] of [
    [{ done: null, human: {}, prepared: false }, "waiting_human"],
    [{ done: {}, human: null, prepared: false }, "completion_accepted"],
    [{ done: null, human: null, prepared: true }, "terminal_prepared"],
  ] as const) {
    assert.deepEqual(
      await createCompletionNudgeDecision(noQueryDb, randomUUID(), attemptId, () => terminal)(),
      { allowed: false, reason },
    );
  }

  const jobId = randomUUID();
  let terminal = { done: null as unknown, human: null as unknown, prepared: false };
  registerRuntimeHandler(jobId, async () => ({}), ["mark_job_done"]);
  try {
    // 真正未提交完成 -> 允许催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(storage(() => {}), jobId, attemptId, () => terminal)(),
      { allowed: true },
    );
    // 普通模型可修正拒绝（存在 1 条 rejected 回执，修复用量已知、无未决效果、无 completion_recovery）-> 继续允许催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, {
          count: 1,
          revision: 0,
          effect_count: 0,
          rejectedReceipt: {
            event_id: randomUUID(),
            payload_json: {
              attempt_id: attemptId,
              repair_token_limit: 0,
              execution_deadline: new Date(Date.now() + 60_000).toISOString(),
            },
          },
          repairUsageRows: [{ status: "settled", settlement_status: "settled", total_tokens: 100 }],
        }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: true },
    );
    // 存在未决外部效果（effects_require_reconciliation）-> 停止催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(storage(() => {}, { effect_count: 1 }), jobId, attemptId, () => terminal)(),
      { allowed: false, reason: "unknown_external_effect" },
    );
    // 持久化 completion_recovery=needed -> 停止催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, { effect_count: 0, recoveryRow: recoveryStateRow(jobId, "needed") }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: false, reason: "unknown_external_effect" },
    );
    // 持久化 completion_recovery=stop_requested -> 停止催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, { effect_count: 0, recoveryRow: recoveryStateRow(jobId, "stop_requested") }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: false, reason: "completion_recovery_stopped" },
    );
    // 持久化 completion_recovery=awaiting_completion 且无阻塞效果 -> 允许催促补交合法完成。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, { effect_count: 0, recoveryRow: recoveryStateRow(jobId, "awaiting_completion") }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: true },
    );
    // 异步读取期间本地 done 已落定 -> 以本地终态为准，停止催促。
    const racingDecision = createCompletionNudgeDecision(
      storage(() => { terminal = { ...terminal, done: { summary: "accepted during SQL read" } }; }),
      jobId,
      attemptId,
      () => terminal,
    );
    assert.deepEqual(await racingDecision(), { allowed: false, reason: "completion_accepted" });
  } finally {
    unregisterRuntimeHandler(jobId);
  }
});

test("#1750 / #1758 createCompletionNudgeDecision 联动活动在途 gateway_model_request 豁免与落账结算，同时拦截真实未知外部效果", async () => {
  const jobId = randomUUID();
  const receiptId = randomUUID();
  const terminal = { done: null as unknown, human: null as unknown, prepared: false };
  const rejectedReceipt = {
    event_id: receiptId,
    payload_json: {
      attempt_id: attemptId,
      repair_token_limit: 0,
      execution_deadline: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  registerRuntimeHandler(jobId, async () => ({}), ["mark_job_done"]);
  try {
    // 1) 仅有当前活动未取消 Attempt 的在途 gateway_model_request（含修复窗口 pending）：豁免对账阻塞，不提前停催。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, {
          count: 1,
          revision: 0,
          rejectedReceipt,
          effects: [{ status: "effect_pending", effect_kind: "gateway_model_request", attempt_id: attemptId }],
          repairUsageRows: [{ status: "effect_pending", settlement_status: null, total_tokens: null }],
        }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: true },
    );

    // 2) 该请求从在途变为落账结算（settled）后，继续放行正常补交催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, {
          count: 1,
          revision: 0,
          rejectedReceipt,
          effects: [{ status: "settled", effect_kind: "gateway_model_request", attempt_id: attemptId }],
          repairUsageRows: [{ status: "settled", settlement_status: "settled", total_tokens: 120 }],
        }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: true },
    );

    // 3) 混入真正未知外部效果、非豁免在途效果（如 shared_asset_deliver）或历史 Attempt 在途请求时，仍严格停催。
    for (const blockerEffect of [
      { status: "unknown", effect_kind: "gateway_model_request", attempt_id: attemptId },
      { status: "effect_pending", effect_kind: "shared_asset_deliver", attempt_id: attemptId },
      { status: "effect_pending", effect_kind: "gateway_model_request", attempt_id: randomUUID() },
    ]) {
      assert.deepEqual(
        await createCompletionNudgeDecision(
          storage(() => {}, {
            count: 1,
            revision: 0,
            rejectedReceipt,
            effects: [
              { status: "effect_pending", effect_kind: "gateway_model_request", attempt_id: attemptId },
              blockerEffect,
            ],
            repairUsageRows: [{ status: "effect_pending", settlement_status: null, total_tokens: null }],
          }),
          jobId,
          attemptId,
          () => terminal,
        )(),
        { allowed: false, reason: "unknown_external_effect" },
      );
    }

    // 4) 跨续跑链其他 Job 仍有 pending 修复请求或修复窗口存在 unknown 用量时，仍严格停催。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, {
          count: 1,
          revision: 0,
          rejectedReceipt,
          effects: [{ status: "effect_pending", effect_kind: "gateway_model_request", attempt_id: attemptId }],
          repairUsageRows: [{ status: "effect_pending", settlement_status: null, total_tokens: null }],
          foreignPendingRepairEffect: true,
        }, [randomUUID(), jobId]),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: false, reason: "unknown_external_effect" },
    );
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, {
          count: 1,
          revision: 0,
          rejectedReceipt,
          effects: [],
          repairUsageRows: [{ status: "unknown", settlement_status: "unknown", total_tokens: null }],
        }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: false, reason: "unknown_external_effect" },
    );

    // 5) 当前 Attempt 已请求取消时，即使仅有在途 gateway_model_request 也不得豁免继续催促。
    assert.deepEqual(
      await createCompletionNudgeDecision(
        storage(() => {}, {
          cancel_requested: true,
          count: 1,
          revision: 0,
          rejectedReceipt,
          effects: [{ status: "effect_pending", effect_kind: "gateway_model_request", attempt_id: attemptId }],
          repairUsageRows: [{ status: "effect_pending", settlement_status: null, total_tokens: null }],
        }),
        jobId,
        attemptId,
        () => terminal,
      )(),
      { allowed: false, reason: "unknown_external_effect" },
    );
  } finally {
    unregisterRuntimeHandler(jobId);
  }
});
