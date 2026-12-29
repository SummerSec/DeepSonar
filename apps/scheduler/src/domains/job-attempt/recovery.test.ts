import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { CompletionRecoveryDecision, repairFeedbackFromControlRejection } from "@deepsonar/shared-types";
import { ControlInputError } from "../../control-input.js";
import type { sql } from "../../db.js";
import { destroyAndSettleCompletionRecoveryHandoffRun } from "../../dispatcher-human-wait.js";
import {
  ACTIVE_INFLIGHT_PENDING_EFFECT_KINDS,
  activeInflightPendingEffectForAttemptSql,
  activeInflightPendingEffectForJoinedAttemptSql,
  activeInflightPendingEffectForOwnerSql,
  isActiveInflightPendingEffect,
  isActiveRunningAttempt,
} from "./active-inflight-effect.js";
import { beginEffect, updateAttemptResource } from "./application.js";
import { buildAttemptState } from "./model.js";
import {
  completionRecoveryFeedback,
  completionRecoveryIdentity,
  pumpCompletionRecoveries,
  recoveryGrantForHub,
  recoveryUsageIsKnown,
  type CompletionRecoveryEvidence,
  type CompletionRecoveryState,
} from "./recovery.js";
import { handoffJobToCompletionRecoveryWait } from "./completion-recovery-handoff.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";

const job = "11111111-1111-4111-8111-111111111111";
const attempt = "22222222-2222-4222-8222-222222222222";
const project = "33333333-3333-4333-8333-333333333333";
const sha = "a".repeat(64);
const decision = CompletionRecoveryDecision.parse({ recovery_ref: completionRecoveryIdentity(job, attempt), target_job_id: job,
  target_attempt_id: attempt, expected_recovery_revision: 3, expected_evidence_sha256: sha, action: "reconcile_effects", reason: "Observe exact usage" });
const grant = { recovery_ref: decision.recovery_ref, target_job_id: job, target_attempt_id: attempt, project_id: project,
  canvas_id: "canvas-recovery", snapshot_sha256: sha, recovery_revision: 3, evidence_sha256: sha };
const hub = { id: project, type: "hub_reason", project_id: project, canvas_id: grant.canvas_id,
  payload_json: { trigger: { kind: "completion_recovery", recovery_refs: [grant] } } };

const known = { effect_kind: "gateway_model_request", status: "unknown", ledger_id: job, settlement_status: "settled",
  input_tokens: "5", output_tokens: "3", total_tokens: "8", cache_read_input_tokens: "0", cache_creation_input_tokens: "0", adjustment_tokens: "0" };

test("the root is deterministic Job+Attempt identity, not the changing client key", () => {
  assert.equal(completionRecoveryIdentity(job, attempt), completionRecoveryIdentity(job, attempt));
  assert.match(completionRecoveryIdentity(job, attempt), /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(completionRecoveryIdentity(job, attempt), completionRecoveryIdentity(job, project));
  assert.notEqual(completionRecoveryIdentity(job, attempt), completionRecoveryIdentity(project, attempt));
  assert.notEqual(completionRecoveryIdentity(job, attempt), completionRecoveryIdentity(job, attempt, "wake:" + sha));
});

test("only a directed exact frozen Hub grant allows a recovery proposal", () => {
  assert.deepEqual(recoveryGrantForHub(hub, decision), grant);
  for (const replacement of [
    { ...hub, type: "audit" }, { ...hub, project_id: job }, { ...hub, canvas_id: "other-canvas" },
    { ...hub, payload_json: { trigger: { kind: "graph_progress", recovery_refs: [grant] } } },
    { ...hub, payload_json: { trigger: { kind: "completion_recovery", recovery_refs: [] } } },
    { ...hub, payload_json: { trigger: { kind: "completion_recovery", recovery_refs: [grant, grant] } } },
    { ...hub, payload_json: { trigger: { kind: "completion_recovery", recovery_refs: [{ ...grant, replay: true }] } } },
  ]) assert.throws(() => recoveryGrantForHub(replacement, decision), /recovery_not_authorized/);
  for (const changed of [
    { ...decision, target_job_id: project }, { ...decision, target_attempt_id: project },
    { ...decision, expected_recovery_revision: 4 }, { ...decision, expected_evidence_sha256: "b".repeat(64) },
  ]) assert.throws(() => recoveryGrantForHub(hub, changed), /recovery_not_authorized/);
});

test("only unknown exact Gateway effects with safe known settled usage qualify", () => {
  assert.equal(recoveryUsageIsKnown(known), true);
  assert.equal(recoveryUsageIsKnown({ ...known, input_tokens: 5n, output_tokens: 3, total_tokens: 8, adjustment_tokens: -1 }), true);
  for (const patch of [
    { status: "effect_pending" }, { status: "settled" }, { ledger_id: null }, { settlement_status: "unknown" },
    { settlement_status: "not_reported" }, { input_tokens: null }, { input_tokens: true }, { input_tokens: "" },
    { input_tokens: "1.5" }, { input_tokens: -1 }, { input_tokens: Infinity }, { input_tokens: 9007199254740992n },
    { total_tokens: 7 }, { adjustment_tokens: -9 }, { adjustment_tokens: "1.1" }, { cache_read_input_tokens: -1 },
  ]) assert.equal(recoveryUsageIsKnown({ ...known, ...patch }), false, JSON.stringify(patch, (_, value) => typeof value === "bigint" ? String(value) : value));
  for (const kind of ["agent_run", "agent_resume", "provision", "sandbox_destroy", "canvas_delivery"]) {
    assert.equal(recoveryUsageIsKnown({ ...known, effect_kind: kind }), false, "resource/session/exit text does not prove " + kind);
  }
});

test("unknown-effect feedback preserves key/revision/bounds and reports omitted accepted effects", () => {
  const state: CompletionRecoveryState = { v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
    ...grant, recovery_revision: 3, evidence_sha256: sha, target_job_id: job, target_attempt_id: attempt,
    status: "needed", code: "COMPLETION_EFFECT_UNKNOWN", receipt_ref: project, first_observed_at: "2026-11-03T00:00:00.000Z",
    deadline: "2026-11-03T01:00:00.000Z", wake_limit: 3, wakes_used: 2, blocking: { unknown: 1, pending: 1 }, effects: [], truncated: true, remaining: 2 };
  const evidence: CompletionRecoveryEvidence = { sha256: sha, blocking: state.blocking, effects: [],
    acceptedEffects: [{ effect_id: attempt, status: "settled" }], acceptedTotal: 40, truncated: true, remaining: 2, repairUsageStatus: "unknown", completionBlockingUnknown: 1, inflightGatewayPending: 0 };
  const feedback = completionRecoveryFeedback({ key: job, revision: 4, repairAttempt: 5, remainingAttempts: 3,
    state, evidence, remainingTokens: null, remainingWallTime: 10 });
  assert.equal(feedback.category, "unknown_external_effect");
  assert.equal(feedback.idempotency_key, job); assert.equal(feedback.proposal_revision, 4); assert.equal(feedback.repair_attempt, 5);
  assert.deepEqual(feedback.remaining_budget, { attempts: 3, wall_time_sec: 10 });
  assert.deepEqual(feedback.accepted_effects, evidence.acceptedEffects);
  assert.equal((feedback.expected as Record<string, unknown>).accepted_effects_remaining, 39);
  assert.match(feedback.next_action!, /新 key|不要重放/);
});

// The runner must receive a correctable withdrawal instruction, never a new grant.
test("stale recovery feedback permits only an original-grant withdrawal", () => {
  const error = new ControlInputError("recovery_stale", "Frozen recovery observation changed", "recovery");
  assert.equal(error.retryable, true);
  const feedback = repairFeedbackFromControlRejection({ operation: "submit_hub_decision", code: error.code,
    message: error.message, retryable: error.retryable, statusCode: 422 });
  assert.equal(feedback.category, "model_correctable");
  assert.match(feedback.next_action!, /release_stale/);
  assert.match(feedback.next_action!, /原冻结 grant/);
  assert.deepEqual(recoveryGrantForHub(hub, { ...decision, action: "release_stale" }), grant);
  assert.throws(() => recoveryGrantForHub(hub, { ...decision, action: "release_stale", expected_recovery_revision: 4 }), /recovery_not_authorized/);
});

test("#1518 active in-flight gateway completion rejection is classified as transient_retryable", () => {
  const feedback = repairFeedbackFromControlRejection({
    operation: "mark_job_done",
    code: "COMPLETION_GATEWAY_REQUEST_INFLIGHT",
    message: "Active Attempt still has in-flight model requests; wait for them to settle before completing.",
    retryable: true,
    statusCode: 409,
  });
  assert.equal(feedback.category, "transient_retryable");
});

test("#1749 completionRecoveryFeedback 区分活跃会话重提与会话退出后的显式代际恢复边界，handoff 身份独立确定", () => {
  assert.equal(completionRecoveryIdentity(job, attempt, "handoff"), completionRecoveryIdentity(job, attempt, "handoff"));
  assert.notEqual(completionRecoveryIdentity(job, attempt, "handoff"), completionRecoveryIdentity(job, attempt));
  assert.notEqual(completionRecoveryIdentity(job, attempt, "handoff"), completionRecoveryIdentity(job, attempt, "wake:" + sha));

  const state: CompletionRecoveryState = {
    v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
    ...grant, recovery_revision: 3, evidence_sha256: sha, target_job_id: job, target_attempt_id: attempt,
    status: "needed", code: "COMPLETION_EFFECT_UNKNOWN", receipt_ref: project, first_observed_at: "2026-11-03T00:00:00.000Z",
    deadline: "2026-11-03T01:00:00.000Z", wake_limit: 3, wakes_used: 0, blocking: { unknown: 1, pending: 0 }, effects: [], truncated: false, remaining: 0,
  };
  const evidence: CompletionRecoveryEvidence = {
    sha256: sha, blocking: state.blocking, effects: [],
    acceptedEffects: [], acceptedTotal: 0, truncated: false, remaining: 0,
    repairUsageStatus: "known", completionBlockingUnknown: 1, inflightGatewayPending: 0,
  };
  const feedback = completionRecoveryFeedback({
    key: job, revision: 0, repairAttempt: 1, remainingAttempts: 7,
    state, evidence, remainingTokens: null, remainingWallTime: 600,
  });
  assert.match(feedback.next_action!, /原 Attempt 会话仍活动/);
  assert.match(feedback.next_action!, /新执行代际/);
  assert.match(feedback.next_action!, /旧 key 永远保留原结果/);
});

test("#1749 handoffJobToCompletionRecoveryWait 仅在绑定画布且存在有效 needed 恢复根时移交 waiting_human（不伪造人工请求）", async () => {
  const snapshot = { name: "audit", agent_cli: "pi" };
  const snapSha = controlInputDigest(snapshot);
  const recoveryRef = completionRecoveryIdentity(job, attempt);
  const futureDeadline = new Date(Date.now() + 3600_000).toISOString();

  const makeDb = (opts: { canvasId?: string | null; status?: string; blockingUnknown?: number; deadline?: string } = {}) => {
    const writes: string[] = [];
    const tx = Object.assign(
      (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
        if (!Array.isArray(strings)) return strings;
        return (async () => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT canvas_id, project_id FROM jobs")) {
          return [{ canvas_id: opts.canvasId === undefined ? "canvas-1749" : opts.canvasId, project_id: project }];
        }
        if (q.startsWith("SELECT id FROM canvases")) return [{ id: "canvas-1749" }];
        if (q.startsWith("SELECT * FROM jobs")) {
          return [{
            id: job, project_id: project, canvas_id: "canvas-1749", status: "running",
            agent_snapshot_json: snapshot, started_at: new Date(), timeout_sec: 3600,
          }];
        }
        if (q.includes("COALESCE(execution_deadline_at")) return [{ id: job }];
        if (q.startsWith("SELECT id, status, cancel_requested FROM job_attempts")) {
          return [{ id: attempt, status: "active", cancel_requested: false }];
        }
        if (q.startsWith("SELECT 1 FROM events")) return [];
        if (q.startsWith("SELECT payload_json,job_seq FROM events")) {
          return [{
            job_seq: 4,
            payload_json: {
              v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
              recovery_ref: recoveryRef, target_job_id: job, target_attempt_id: attempt,
              project_id: project, canvas_id: "canvas-1749", snapshot_sha256: snapSha,
              recovery_revision: 4, evidence_sha256: sha, status: opts.status ?? "needed",
              code: "COMPLETION_EFFECT_UNKNOWN", receipt_ref: project,
              first_observed_at: "2026-12-22T09:00:00.000Z", deadline: opts.deadline ?? futureDeadline,
              wake_limit: 3, wakes_used: 0, blocking: { unknown: opts.blockingUnknown ?? 1, pending: 0 },
              effects: [], truncated: false, remaining: 0,
            },
          }];
        }
        if (q.startsWith("SELECT count(*)::int AS count FROM events")) return [{ count: 0 }];
        if (q.startsWith("SELECT status,cancel_requested FROM job_attempts")) return [{ status: "active", cancel_requested: false }];
        if (q.includes("AS completion_blocking_unknown")) {
          return [{ unknown: opts.blockingUnknown ?? 1, completion_blocking_unknown: opts.blockingUnknown ?? 1, pending: 0, inflight_gateway_pending: 0, accepted: 0, effects_sha256: sha }];
        }
        if (q.startsWith("SELECT id,effect_kind,status FROM job_attempt_effects")) return [];
        if (q.startsWith("SELECT id,status FROM job_attempt_effects")) return [];
        if (q.includes("FROM events") && q.includes("repair_token_limit")) return [];
        if (q.startsWith("SELECT event_id FROM events WHERE job_id=")) return [];
        if (q.startsWith("SELECT COALESCE(MAX(job_seq)")) return [{ next: 5 }];
        if (q.startsWith("INSERT INTO event_dedup") || q.startsWith("INSERT INTO events")) {
          writes.push(q);
          return [];
        }
        if (q.includes("UPDATE jobs SET")) {
          writes.push(q);
          return [{ id: job, status: "waiting_human", prev_status: "running", project_id: project }];
        }
        if (q.startsWith("INSERT INTO audit_logs")) {
          writes.push(`${q} action=${String(values[2] ?? "")}`);
          return [];
        }
        if (q.startsWith("UPDATE canvas_nodes")) {
          writes.push(q);
          return [];
        }
        if (q.includes("budget_owner_job_id")) return [{ id: job, budget_owner_job_id: null }];
        return [];
        })();
      },
      {
        json: (v: unknown) => v,
        begin: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx),
      },
    );
    return { db: tx as never, writes };
  };

  // 无绑定画布不移交（防止无恢复泵可唤醒导致永久挂死）
  const noCanvas = makeDb({ canvasId: null });
  assert.deepEqual(await handoffJobToCompletionRecoveryWait(noCanvas.db, {
    jobId: job, attemptId: attempt, errorMessage: "PLATFORM_COMPLETION_BLOCKED: test",
  }), { handedOff: false });
  assert.equal(noCanvas.writes.length, 0);

  // 已过 deadline 不移交
  const expired = makeDb({ deadline: "2020-01-01T00:00:00.000Z" });
  assert.deepEqual(await handoffJobToCompletionRecoveryWait(expired.db, {
    jobId: job, attemptId: attempt, errorMessage: "PLATFORM_COMPLETION_BLOCKED: test",
  }), { handedOff: false });
  assert.equal(expired.writes.length, 0);

  // 正常平台阻塞移交：写 handoff 回执并经 lifecycle 转入 waiting_human，绝不创建 human 事件或 human_requests
  const ok = makeDb();
  const res = await handoffJobToCompletionRecoveryWait(ok.db, {
    jobId: job, attemptId: attempt, errorMessage: "PLATFORM_COMPLETION_BLOCKED: test",
  });
  assert.equal(res.handedOff, true);
  assert.ok(ok.writes.some((w) => w.includes("INSERT INTO events") && w.includes("'control_receipt'")));
  assert.ok(ok.writes.some((w) => w.includes("UPDATE jobs SET")));
  assert.ok(ok.writes.some((w) => w.includes("INSERT INTO audit_logs") && w.includes("job.status_transition")));
  assert.ok(!ok.writes.some((w) => w.includes("human_requests") || w.includes("'human'")));
});

test("#1749 pumpCompletionRecoveries 对平台移交等待态可唤醒且到达 deadline/额度耗尽时有界停止，真实人工等待仍不触发自动停止", async () => {
  const snapshot = { name: "audit", agent_cli: "pi" };
  const snapSha = controlInputDigest(snapshot);
  const recoveryRef = completionRecoveryIdentity(job, attempt);
  const runPumpCase = async (opts: {
    handoff: boolean;
    deadline: string;
    wakesUsed?: number;
    humanSubjectType?: string;
    status?: "needed" | "stop_requested";
    hubRows?: Array<{ id: string; status: string; trigger_kind: string | null }>;
  }) => {
    let woken = 0;
    let stoppedReasons: string[] = [];
    let closedAppended = false;
    const statePayload = {
      v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
      recovery_ref: recoveryRef, target_job_id: job, target_attempt_id: attempt,
      project_id: project, canvas_id: "canvas-1749", snapshot_sha256: snapSha,
      recovery_revision: 4, evidence_sha256: sha, status: opts.status ?? "needed",
      code: "COMPLETION_EFFECT_UNKNOWN", receipt_ref: project,
      first_observed_at: "2026-12-22T09:00:00.000Z", deadline: opts.deadline,
      wake_limit: 3, wakes_used: opts.wakesUsed ?? 0, blocking: { unknown: 1, pending: 0 },
      effects: [], truncated: false, remaining: 0,
      ...(opts.status === "stop_requested" ? { stop_reason: "platform_recovery_stop" } : {}),
    };
    const tx = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT e.id::text AS cursor")) {
          return [{ cursor: "10", job_id: job, attempt_id: attempt, canvas_id: "canvas-1749" }];
        }
        if (q.startsWith("SELECT id FROM canvases")) return [{ id: "canvas-1749" }];
        if (q.startsWith("SELECT * FROM jobs")) {
          const requestedId = String(values[0] ?? "");
          const matchingHub = opts.hubRows?.find((h) => h.id === requestedId);
          if (matchingHub) {
            return [{
              id: matchingHub.id, project_id: project, canvas_id: "canvas-1749",
              type: "hub_reason", status: matchingHub.status,
              payload_json: matchingHub.trigger_kind ? { trigger: { kind: matchingHub.trigger_kind } } : {},
            }];
          }
          return [{
            id: job, project_id: project, canvas_id: "canvas-1749", status: "waiting_human",
            agent_snapshot_json: snapshot, started_at: new Date(), timeout_sec: 3600, lease_expires_at: null,
          }];
        }
        if (q.startsWith("SELECT * FROM job_attempts")) {
          return [{ id: attempt, job_id: job, status: "active", cancel_requested: false }];
        }
        if (q.startsWith("SELECT payload_json,job_seq FROM events")) {
          return [{ job_seq: 4, payload_json: statePayload }];
        }
        if (q.startsWith("SELECT count(*)::int AS count FROM events")) {
          return [{ count: opts.wakesUsed ?? 0 }];
        }
        if (q.startsWith("SELECT status,cancel_requested FROM job_attempts")) {
          return [{ status: "active", cancel_requested: false }];
        }
        if (q.includes("AS completion_blocking_unknown")) {
          return [{ unknown: 1, completion_blocking_unknown: 1, pending: 0, inflight_gateway_pending: 0, accepted: 0, effects_sha256: sha }];
        }
        if (q.startsWith("SELECT id,effect_kind,status FROM job_attempt_effects")) return [];
        if (q.startsWith("SELECT id,status FROM job_attempt_effects")) return [];
        if (q.includes("repair_token_limit")) return [];
        if (q.includes("budget_owner_job_id")) return [{ id: job, budget_owner_job_id: null }];
        if (q.includes("clock_timestamp() AS observed_at")) return [{ observed_at: new Date(), deadline: new Date(opts.deadline) }];
        if (q.startsWith("SELECT status,target_json,target_json->'convergence'")) {
          return [{ status: "active", target_json: {}, convergence_json: {} }];
        }
        if (q.includes("AS blocked")) return [{ blocked: false }];
        if (q.includes("type='hub_reason'")) return opts.hubRows ?? [];
        if (q.includes("kind'='handoff'")) return opts.handoff ? [{ job_seq: 5 }] : [];
        if (q.includes("AND type='human'")) {
          return opts.humanSubjectType ? [{ payload_json: { subject: { type: opts.humanSubjectType } } }] : [];
        }
        if (q.startsWith("SELECT payload_json FROM events WHERE job_id=")) return [];
        if (q.startsWith("SELECT COALESCE(MAX(job_seq)")) return [{ next: 6 }];
        if (q.startsWith("INSERT INTO events")) {
          const payload = values.at(-1) as { status?: string } | undefined;
          if (payload?.status === "closed") closedAppended = true;
          return [];
        }
        return [];
      },
      {
        json: (v: unknown) => v,
        begin: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx),
      },
    );
    const result = await pumpCompletionRecoveries({
      db: tx as never,
      wake: async () => { woken += 1; return true; },
      stop: async (_db, targetJob, req) => { stoppedReasons.push(req.reason); return { ...targetJob, status: "failed" }; },
    });
    return { result, woken, stoppedReasons, closedAppended };
  };

  // 1. 移交等待态在有效期内：正常唤醒定向恢复 Hub，不提前关闭为 RECOVERY_ORIGINAL_EXECUTION_CLOSED
  const liveHandoff = await runPumpCase({ handoff: true, deadline: new Date(Date.now() + 3600_000).toISOString(), wakesUsed: 0 });
  assert.equal(liveHandoff.woken, 1);
  assert.deepEqual(liveHandoff.stoppedReasons, []);
  assert.equal(liveHandoff.closedAppended, false);

  // 2. 移交等待态到达原冻结 deadline：必须按有界规则停止，绝不无限挂死
  const expiredHandoff = await runPumpCase({ handoff: true, deadline: "2020-01-01T00:00:00.000Z", wakesUsed: 1 });
  assert.equal(expiredHandoff.woken, 0);
  assert.deepEqual(expiredHandoff.stoppedReasons, ["platform_recovery_deadline"]);
  assert.equal(expiredHandoff.closedAppended, true);

  // 3. 移交等待态唤醒额度耗尽：必须按有界规则停止
  const exhaustedHandoff = await runPumpCase({ handoff: true, deadline: new Date(Date.now() + 3600_000).toISOString(), wakesUsed: 3 });
  assert.equal(exhaustedHandoff.woken, 0);
  assert.deepEqual(exhaustedHandoff.stoppedReasons, ["platform_recovery_exhausted"]);
  assert.equal(exhaustedHandoff.closedAppended, true);

  // 4. 真实人工等待态（无 handoff，human subject 为 finding）：绝不触发自动停止或唤醒
  const realHuman = await runPumpCase({ handoff: false, deadline: "2020-01-01T00:00:00.000Z", humanSubjectType: "finding" });
  assert.equal(realHuman.woken, 0);
  assert.deepEqual(realHuman.stoppedReasons, []);

  // 5. #1771 移交等待态 + 同画布普通 pending Hub 排队：期限内不重复插第二个 Hub，到期/耗尽/stop_requested 必须按期止损
  const ordinaryPendingHub = [{ id: "hub-ordinary-pending", status: "pending", trigger_kind: "manual_run_hub_now" }];
  const liveWithOrdinaryHub = await runPumpCase({
    handoff: true, deadline: new Date(Date.now() + 3600_000).toISOString(), wakesUsed: 0, hubRows: ordinaryPendingHub,
  });
  assert.equal(liveWithOrdinaryHub.woken, 0);
  assert.deepEqual(liveWithOrdinaryHub.stoppedReasons, []);

  const expiredWithOrdinaryHub = await runPumpCase({
    handoff: true, deadline: "2020-01-01T00:00:00.000Z", wakesUsed: 0, hubRows: ordinaryPendingHub,
  });
  assert.equal(expiredWithOrdinaryHub.woken, 0);
  assert.deepEqual(expiredWithOrdinaryHub.stoppedReasons, ["platform_recovery_deadline"]);
  assert.equal(expiredWithOrdinaryHub.closedAppended, true);

  const stopReqWithOrdinaryHub = await runPumpCase({
    handoff: true, deadline: new Date(Date.now() + 3600_000).toISOString(), status: "stop_requested", hubRows: ordinaryPendingHub,
  });
  assert.deepEqual(stopReqWithOrdinaryHub.stoppedReasons, ["platform_recovery_stop"]);

  // 6. #1771 有效未过期 pending 定向恢复 Hub（wakes_used=3）与已启动 running/waiting_human Hub 必须保留所有权，不提前止损
  const activeDirectedPending = await runPumpCase({
    handoff: true, deadline: new Date(Date.now() + 3600_000).toISOString(), wakesUsed: 3,
    hubRows: [{ id: "hub-directed-pending", status: "pending", trigger_kind: "completion_recovery" }],
  });
  assert.equal(activeDirectedPending.woken, 0);
  assert.deepEqual(activeDirectedPending.stoppedReasons, []);

  for (const startedStatus of ["running", "waiting_human"] as const) {
    const startedHubCase = await runPumpCase({
      handoff: true, deadline: "2020-01-01T00:00:00.000Z", wakesUsed: 3,
      hubRows: [
        ...ordinaryPendingHub,
        { id: `hub-${startedStatus}`, status: startedStatus, trigger_kind: "manual_run_hub_now" },
      ],
    });
    assert.equal(startedHubCase.woken, 0);
    assert.deepEqual(startedHubCase.stoppedReasons, [], `${startedStatus} Hub 必须继续保留所有权`);
  }

  // 7. #1771 真实人工等待 + 普通 pending Hub + 过期：绝不触发自动停止
  const realHumanWithOrdinaryHub = await runPumpCase({
    handoff: false, deadline: "2020-01-01T00:00:00.000Z", humanSubjectType: "finding", hubRows: ordinaryPendingHub,
  });
  assert.equal(realHumanWithOrdinaryHub.woken, 0);
  assert.deepEqual(realHumanWithOrdinaryHub.stoppedReasons, []);
});

test("#1749 updateAttemptResource 与 beginEffect 保持 job_attempts.sandbox_id 与 state_json.sandbox_id 一致，未同步列会被 state_json 覆盖", async () => {
  const sandboxId = "sandbox-sync-1749";
  const runBindFlow = async (mode: "via_update_resource" | "column_only_drift") => {
    let row: Record<string, unknown> = {
      id: attempt,
      job_id: job,
      attempt_no: 1,
      status: "active",
      phase: "preparing",
      cancel_requested: false,
      sandbox_id: null,
      session_id: null,
      state_json: buildAttemptState({ attemptId: attempt, jobId: job, attemptNo: 1 }),
    };
    const db = Object.assign(
      async (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
        if (!Array.isArray(strings)) return strings;
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT * FROM job_attempts WHERE id =")) return [row];
        if (q.startsWith("INSERT INTO job_attempt_effects")) return [{ id: "eff-agent-run-1" }];
        if (q.startsWith("UPDATE job_attempts SET")) {
          row = {
            ...row,
            phase: values[0],
            cancel_requested: values[1],
            sandbox_id: values[3],
            session_id: values[4],
            state_json: values[5],
          };
          return [row];
        }
        return [];
      },
      { json: (v: unknown) => v },
    );

    if (mode === "via_update_resource") {
      await updateAttemptResource(db as never, attempt, { sandboxId, phase: "provisioned" });
    } else {
      // 模拟只改列未改 state_json 的非法旁路：随后 beginEffect -> updateState 会以 state_json 回写列。
      row = { ...row, sandbox_id: sandboxId };
    }
    await beginEffect(db as never, attempt, {
      effectId: "agent_run:1",
      kind: "agent_run",
      resourceIdentity: { job_id: job, attempt_id: attempt, sandbox_id: sandboxId },
    });
    return row;
  };

  const synced = await runBindFlow("via_update_resource");
  assert.equal(synced.sandbox_id, sandboxId);
  assert.equal((synced.state_json as { sandbox_id?: string | null }).sandbox_id, sandboxId);
  assert.equal(synced.phase, "agent.effect_pending");

  const drifted = await runBindFlow("column_only_drift");
  assert.equal(drifted.sandbox_id, null);
  assert.equal((drifted.state_json as { sandbox_id?: string | null }).sandbox_id, null);
});

test("#1749 destroyAndSettleCompletionRecoveryHandoffRun 严格校验沙箱归属、无人工事件与 handoff 回执后才销毁并结清 agent_run", async () => {
  const sandboxId = "sandbox-handoff-1749";
  const snapshot = { name: "audit", agent_cli: "pi" };
  const snapSha = controlInputDigest(snapshot);
  const recoveryRef = completionRecoveryIdentity(job, attempt);
  const statePayload = {
    v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
    recovery_ref: recoveryRef, target_job_id: job, target_attempt_id: attempt,
    project_id: project, canvas_id: "canvas-1749", snapshot_sha256: snapSha,
    recovery_revision: 4, evidence_sha256: sha, status: "needed",
    code: "COMPLETION_EFFECT_UNKNOWN", receipt_ref: project,
    first_observed_at: "2026-12-22T09:00:00.000Z",
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    wake_limit: 3, wakes_used: 0, blocking: { unknown: 1, pending: 0 },
    effects: [], truncated: false, remaining: 0,
  };

  const runCleanup = async (opts: {
    attemptSandboxId?: string | null;
    hasHumanEvent?: boolean;
    hasHandoffReceipt?: boolean;
  } = {}) => {
    let destroyed: string | null = null;
    const writes: string[] = [];
    let attemptRow: Record<string, unknown> = {
      id: attempt,
      job_id: job,
      attempt_no: 1,
      status: "active",
      phase: "agent.effect_pending",
      cancel_requested: false,
      sandbox_id: opts.attemptSandboxId !== undefined ? opts.attemptSandboxId : sandboxId,
      session_id: null,
      state_json: {
        ...buildAttemptState({ attemptId: attempt, jobId: job, attemptNo: 1, phase: "agent.effect_pending" }),
        sandbox_id: opts.attemptSandboxId !== undefined ? opts.attemptSandboxId : sandboxId,
      },
    };
    const tx = Object.assign(
      async (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
        if (!Array.isArray(strings)) return strings;
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT canvas_id FROM jobs")) return [{ canvas_id: "canvas-1749" }];
        if (q.startsWith("SELECT id FROM canvases")) return [{ id: "canvas-1749" }];
        if (q.startsWith("SELECT status,canvas_id,sandbox_id FROM jobs")) {
          return [{ status: "waiting_human", canvas_id: "canvas-1749", sandbox_id: sandboxId }];
        }
        if (q.startsWith("SELECT id,attempt_no,status,cancel_requested,sandbox_id FROM job_attempts")) {
          return [attemptRow];
        }
        if (q.startsWith("SELECT event_id FROM events") && q.includes("type='human'")) {
          return opts.hasHumanEvent ? [{ event_id: "human-evt-1" }] : [];
        }
        if (q.startsWith("SELECT payload_json,job_seq FROM events")) {
          return [{ job_seq: 4, payload_json: statePayload }];
        }
        if (q.startsWith("SELECT count(*)::int AS count FROM events")) return [{ count: 0 }];
        if (q.includes("kind'='handoff'")) return opts.hasHandoffReceipt === false ? [] : [{ job_seq: 5 }];
        if (q.startsWith("SELECT id FROM job_attempt_effects")) return [{ id: "eff-agent-run-1" }];
        if (q.startsWith("SELECT job_id,attempt_id FROM worker_sandbox_leases")) return [];
        if (q.startsWith("SELECT * FROM job_attempts WHERE id =")) return [attemptRow];
        if (q.startsWith("UPDATE job_attempt_effects SET status =")) {
          writes.push("settle_agent_run");
          return [{ effect_kind: "agent_run" }];
        }
        if (q.startsWith("UPDATE job_attempts SET")) {
          writes.push("update_attempt_state");
          attemptRow = { ...attemptRow, phase: values[0], sandbox_id: values[3], state_json: values[5] };
          return [attemptRow];
        }
        if (q.startsWith("UPDATE job_tokens")) { writes.push("revoke_job_tokens"); return []; }
        if (q.startsWith("UPDATE job_capability_tokens")) { writes.push("revoke_capability_tokens"); return []; }
        if (q.startsWith("UPDATE job_attempt_effects SET intent_json=")) { writes.push("mark_host_cleanup"); return []; }
        if (q.includes("budget_owner_job_id")) return [{ root_id: job, id: job }];
        if (q.startsWith("SELECT id FROM jobs WHERE id=")) return [{ id: job }];
        if (q.startsWith("UPDATE jobs SET sandbox_id=NULL")) { writes.push("clear_job_sandbox_and_lease"); return []; }
        if (q.startsWith("DELETE FROM worker_sandbox_leases")) { writes.push("delete_sandbox_lease"); return []; }
        return [];
      },
      {
        json: (v: unknown) => v,
        begin: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx),
      },
    );
    const cleaned = await destroyAndSettleCompletionRecoveryHandoffRun(
      tx as never,
      { destroy: async ({ sandboxId: id }) => { destroyed = id; } },
      { jobId: job, attemptId: attempt, sandboxId },
    );
    return { cleaned, destroyed, writes, attemptRow };
  };

  // 1. 合法移交等待态：销毁沙箱、撤销 grants、结清 agent_run、清理 Job 沙箱/租约，并保持 Attempt active
  const ok = await runCleanup();
  assert.equal(ok.cleaned, true);
  assert.equal(ok.destroyed, sandboxId);
  assert.equal(ok.attemptRow.status, "active");
  assert.equal(ok.attemptRow.phase, "settling");
  assert.ok(ok.writes.includes("revoke_job_tokens"));
  assert.ok(ok.writes.includes("revoke_capability_tokens"));
  assert.ok(ok.writes.includes("settle_agent_run"));
  assert.ok(ok.writes.includes("mark_host_cleanup"));
  assert.ok(ok.writes.includes("clear_job_sandbox_and_lease"));
  assert.ok(ok.writes.includes("delete_sandbox_lease"));

  // 2. 反例：Attempt 沙箱编号为 null 或漂移（如未通过 updateAttemptResource 同步）时必须 fail-closed，绝不销毁沙箱
  for (const badSandbox of [null, "sandbox-other"]) {
    const mismatched = await runCleanup({ attemptSandboxId: badSandbox });
    assert.equal(mismatched.cleaned, false);
    assert.equal(mismatched.destroyed, null);
    assert.deepEqual(mismatched.writes, []);
  }

  // 3. 反例：存在 human 事件或缺少 handoff 回执时必须拒绝，避免误清理真实人工等待
  const withHuman = await runCleanup({ hasHumanEvent: true });
  assert.equal(withHuman.cleaned, false);
  assert.equal(withHuman.destroyed, null);

  const withoutHandoff = await runCleanup({ hasHandoffReceipt: false });
  assert.equal(withoutHandoff.cleaned, false);
  assert.equal(withoutHandoff.destroyed, null);
});

test("#1753 active in-flight pending effect predicate strictly binds running Job and active uncancelled Attempt", () => {
  assert.deepEqual([...ACTIVE_INFLIGHT_PENDING_EFFECT_KINDS], ["agent_run", "agent_resume", "gateway_model_request"]);
  const base = {
    effectStatus: "effect_pending",
    effectKind: "gateway_model_request",
    effectAttemptId: attempt,
    jobStatus: "running",
    attemptId: attempt,
    attemptStatus: "active",
    attemptCancelRequested: false,
  };
  assert.equal(isActiveRunningAttempt(base), true);
  for (const kind of ACTIVE_INFLIGHT_PENDING_EFFECT_KINDS) {
    assert.equal(isActiveInflightPendingEffect({ ...base, effectKind: kind }), true, `active ${kind} effect_pending must be exempt`);
  }
  // 非豁免效果种类、非 effect_pending 状态均严禁放行
  for (const kind of ["provision", "shared_asset_deliver", "canvas_delivery", "sandbox_destroy", "external_write", "", null]) {
    assert.equal(isActiveInflightPendingEffect({ ...base, effectKind: kind }), false, `${String(kind)} must never be exempt`);
  }
  for (const status of ["unknown", "settled", "planned", null]) {
    assert.equal(isActiveInflightPendingEffect({ ...base, effectStatus: status }), false, `status=${String(status)} must never be exempt`);
  }
  // 反例：已取消 Attempt、非活动 Attempt、已换代（历史 Attempt）、终态/非运行 Job 均不得豁免
  for (const patch of [
    { attemptCancelRequested: true },
    { attemptCancelRequested: undefined },
    { attemptCancelRequested: null },
    { attemptStatus: "interrupted" },
    { attemptStatus: "failed" },
    { attemptStatus: "cancelled" },
    { attemptStatus: "succeeded" },
    { attemptStatus: null },
    { jobStatus: "waiting_human" },
    { jobStatus: "failed" },
    { jobStatus: "timeout" },
    { jobStatus: "cancelled" },
    { jobStatus: "orphan" },
    { jobStatus: "succeeded" },
    { jobStatus: "pending" },
    { effectAttemptId: project },
    { attemptId: project },
    { effectAttemptId: null },
    { attemptId: null },
  ]) {
    assert.equal(isActiveInflightPendingEffect({ ...base, ...patch }), false, `must fail closed for ${JSON.stringify(patch)}`);
  }
});

test("#1753 SQL active-inflight predicates stay unified across recovery, hub-orchestration, completion-state and completion", () => {
  const capture = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    sql: strings.join("?").replace(/\s+/g, " ").trim(),
    values,
  });
  const fakeDb = capture as unknown as typeof sql;
  const attemptFrag = activeInflightPendingEffectForAttemptSql(fakeDb, true, attempt) as unknown as { sql: string; values: unknown[] };
  assert.match(attemptFrag.sql, /^COALESCE\(\? AND e\.attempt_id=\? AND e\.effect_kind IN \('agent_run','agent_resume','gateway_model_request'\),false\)$/);
  assert.deepEqual(attemptFrag.values, [true, attempt]);

  const ownerFrag = activeInflightPendingEffectForOwnerSql(fakeDb) as unknown as { sql: string; values: unknown[] };
  assert.match(ownerFrag.sql, /COALESCE\(owner\.status='running' AND e\.effect_kind IN \('agent_run','agent_resume','gateway_model_request'\)/);
  assert.match(ownerFrag.sql, /active\.status='active' AND NOT active\.cancel_requested/);
  assert.doesNotMatch(ownerFrag.sql, /provision|shared_asset_deliver/);

  const joinedFrag = activeInflightPendingEffectForJoinedAttemptSql(fakeDb) as unknown as { sql: string; values: unknown[] };
  assert.match(joinedFrag.sql, /COALESCE\(j\.status='running' AND a\.status='active' AND NOT a\.cancel_requested AND e\.attempt_id=a\.id AND e\.effect_kind IN \('agent_run','agent_resume','gateway_model_request'\),false\)/);
  assert.doesNotMatch(joinedFrag.sql, /provision|shared_asset_deliver/);

  const domainsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  for (const rel of [
    "job-attempt/recovery.ts",
    "hub-orchestration/application.ts",
    "platform-api/completion-state.ts",
    "platform-api/completion.ts",
  ]) {
    const src = readFileSync(path.join(domainsDir, rel), "utf8");
    assert.match(src, /active-inflight-effect\.js/, `${rel} must import the unified active-inflight predicate`);
    assert.doesNotMatch(src, /IN\s*\(\s*'agent_run'\s*,\s*'agent_resume'\s*\)/, `${rel} must not drift back to omitting gateway_model_request`);
  }
});
