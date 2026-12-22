import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyRejectedCompletionErrorCodes,
  isVerifiedPlatformRecoveryFailure,
  verifyCompletionRepairExhausted,
  verifyCompletionRepairReceipts,
  waitingRowToEntry,
  type ControlReceiptHistoryRow,
  type PlatformRecoveryStateRow,
  type WaitingRow,
} from "./recovery-diagnostics.js";
import { COMPLETION_REPAIR_LIMIT, completionReceiptId } from "../event-ingestion/completion-receipt.js";
import { completionRecoveryIdentity } from "../job-attempt/recovery.js";

const JOB_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000000003";

const template = (over: Partial<WaitingRow>): WaitingRow => ({
  id: JOB_ID, project_id: PROJECT_ID,
  canvas_id: null, type: "audit", status: "waiting_human", created_at: new Date("2026-01-01T00:00:00Z"),
  started_at: new Date("2026-01-01T00:00:01Z"), finished_at: null, human_subject_kind: null, human_subject_type: null,
  rejected_completions: 0, last_completion_receipt: null, unresolved_effects: 0,
  unresolved_effect_kinds: null, objective_raw_status: null, objective_stopped: false,
  ...over,
});
const budgetNull = null;

function buildReceiptHistory(
  codes: readonly (string | null | undefined)[],
  opts: { jobId?: string; attemptId?: string; statusCode?: number; tamperIndex?: number; tamperField?: "dedup" | "event_id" | "status" } = {},
): ControlReceiptHistoryRow[] {
  const jobId = opts.jobId ?? JOB_ID;
  const attemptId = opts.attemptId ?? ATTEMPT_ID;
  return codes.map((errorCode, index) => {
    const key = `diag-unit-key-${index}`;
    const tampered = opts.tamperIndex === index;
    const status = tampered && opts.tamperField === "status" ? "persisted_deferred" : "rejected";
    const body: { accepted: boolean; error_code?: unknown } = { accepted: status === "persisted_deferred" };
    if (errorCode !== undefined) body.error_code = errorCode;
    return {
      event_id: tampered && opts.tamperField === "event_id" ? "00000000-0000-4000-8000-ffffffffffff" : completionReceiptId(jobId, key),
      attempt_id: attemptId,
      attempt_job_id: jobId,
      dedup_job_id: tampered && opts.tamperField === "dedup" ? null : jobId,
      payload_json: {
        v: 1,
        status,
        operation: "mark_job_done",
        idempotency_key: key,
        proposal_revision: index,
        input_digest: "a".repeat(64),
        snapshot_digest: "b".repeat(64),
        attempt_id: attemptId,
        result: {
          statusCode: opts.statusCode ?? (errorCode === "invalid_done" ? 422 : 409),
          body,
        },
      },
    };
  });
}

test("waiting classification keeps #1036 A precedence and distinguishes exhaustion causes (#1752)", () => {
  const unknown = waitingRowToEntry(
    template({
      unresolved_effects: 2,
      unresolved_effect_kinds: ["gateway_model_request", "gateway_model_request"],
      objective_stopped: true,
      rejected_completions: COMPLETION_REPAIR_LIMIT,
    }),
    budgetNull,
    {
      rejectedCompletion: { verified: true, cause: "platform_blocker", error_codes: ["COMPLETION_EFFECT_UNKNOWN"] },
      platformRecoveryFailed: true,
    },
  );
  assert.equal(unknown.category, "unknown_effects", "unknown_effects stays highest precedence");
  assert.deepEqual(unknown.signals.unresolved_effect_kinds, ["gateway_model_request"], "duplicate kinds collapse");
  assert.equal(unknown.signals.unresolved_effect_count, 2);
  assert.equal(unknown.signals.platform_recovery_failed, true);
  assert.equal(unknown.signals.rejected_completion_cause, "platform_blocker");

  const stopped = waitingRowToEntry(template({ objective_stopped: true }), budgetNull);
  assert.equal(stopped.category, "confirmed_platform_dead_end");

  const recoveryFailed = waitingRowToEntry(
    template({ rejected_completions: 1, human_subject_kind: "business_decision" }),
    budgetNull,
    { platformRecoveryFailed: true },
  );
  assert.equal(recoveryFailed.category, "confirmed_platform_dead_end");
  assert.equal(recoveryFailed.signals.platform_recovery_failed, true);

  // 未核对（null）不得仅凭计数达到上限就判平台死路。
  const unverifiedCount = waitingRowToEntry(template({ rejected_completions: COMPLETION_REPAIR_LIMIT }), budgetNull);
  assert.equal(unverifiedCount.category, "no_signal");
  assert.equal(unverifiedCount.signals.rejected_completion_verified, null, "below-threshold或未核对时为 null");
  assert.equal(unverifiedCount.signals.rejected_completion_cause, null);
  assert.deepEqual(unverifiedCount.signals.rejected_completion_error_codes, []);

  // 回执形状达标但内核身份不成立（event_dedup/Attempt 归属或事件 ID 不符）时不得判死路或耗尽。
  const shapeOnly = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT, human_subject_kind: "business_decision" }),
    budgetNull,
    { rejectedCompletion: { verified: false, cause: null, error_codes: [] } },
  );
  assert.equal(shapeOnly.category, "human_decision");
  assert.equal(shapeOnly.signals.rejected_completion_verified, false);
  assert.equal(shapeOnly.signals.rejected_completion_cause, null);
  assert.equal(shapeOnly.signals.rejected_completion_count, COMPLETION_REPAIR_LIMIT);

  // 8 次平台阻塞码 -> confirmed_platform_dead_end
  const platformVerified = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT, human_subject_kind: "business_decision" }),
    budgetNull,
    { rejectedCompletion: { verified: true, cause: "platform_blocker", error_codes: ["COMPLETION_EFFECT_UNKNOWN"] } },
  );
  assert.equal(platformVerified.category, "confirmed_platform_dead_end");
  assert.equal(platformVerified.signals.rejected_completion_verified, true);
  assert.equal(platformVerified.signals.rejected_completion_cause, "platform_blocker");
  assert.deepEqual(platformVerified.signals.rejected_completion_error_codes, ["COMPLETION_EFFECT_UNKNOWN"]);

  // 8 次模型可修正码 -> model_repair_exhausted（不得标为平台死路）
  const modelExhausted = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT, human_subject_kind: "business_decision" }),
    budgetNull,
    { rejectedCompletion: { verified: true, cause: "model_correctable", error_codes: ["invalid_done"] } },
  );
  assert.equal(modelExhausted.category, "model_repair_exhausted");
  assert.equal(modelExhausted.signals.rejected_completion_verified, true);
  assert.equal(modelExhausted.signals.rejected_completion_cause, "model_correctable");
  assert.deepEqual(modelExhausted.signals.rejected_completion_error_codes, ["invalid_done"]);

  // 8 次无错误码历史回执 -> unconfirmed_repair_exhausted（次数已耗尽、原因未确认，不得标为平台死路）
  const unconfirmedExhausted = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    { rejectedCompletion: { verified: true, cause: "unconfirmed", error_codes: [] } },
  );
  assert.equal(unconfirmedExhausted.category, "unconfirmed_repair_exhausted");
  assert.equal(unconfirmedExhausted.signals.rejected_completion_verified, true);
  assert.equal(unconfirmedExhausted.signals.rejected_completion_cause, "unconfirmed");
  assert.deepEqual(unconfirmedExhausted.signals.rejected_completion_error_codes, []);

  // 不足阈值不触发耗尽分类
  const almost = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT - 1 }),
    budgetNull,
    { rejectedCompletion: { verified: true, cause: "platform_blocker", error_codes: ["COMPLETION_EFFECT_UNKNOWN"] } },
  );
  assert.equal(almost.category, "no_signal");
  assert.equal(almost.signals.rejected_completion_cause, null);

  const authorized = waitingRowToEntry(template({ human_subject_kind: "authorization" }), budgetNull);
  assert.equal(authorized.category, "authorized_operator");
  const credential = waitingRowToEntry(template({ human_subject_kind: "credential" }), budgetNull);
  assert.equal(credential.category, "authorized_operator");

  for (const kind of ["business_decision", "high_risk_action", "finding"]) {
    const decision = waitingRowToEntry(template({ human_subject_kind: kind }), budgetNull);
    assert.equal(decision.category, "human_decision", kind);
  }

  const silent = waitingRowToEntry(template({}), budgetNull);
  assert.equal(silent.category, "no_signal");
  assert.equal(silent.signals.completion_accepted, false);
  assert.equal(silent.signals.platform_recovery_failed, false);
});

test("#1752 receipt verification reads controlled error_code and isolates platform, model, historical missing and mixed causes", async () => {
  // 1) 8 条平台阻塞码（含多种平台账本阻塞码）
  const platformHistory = buildReceiptHistory([
    "COMPLETION_EFFECT_UNKNOWN",
    "REPAIR_USAGE_UNKNOWN",
    "REPAIR_USAGE_PENDING",
    "COMPLETION_EFFECT_UNKNOWN",
    "COMPLETION_EFFECT_UNKNOWN",
    "REPAIR_USAGE_UNKNOWN",
    "COMPLETION_ATTEMPT_CHANGED",
    "COMPLETION_EFFECT_UNKNOWN",
  ]);
  const platformVerdict = verifyCompletionRepairReceipts(JOB_ID, platformHistory);
  assert.deepEqual(platformVerdict, {
    verified: true,
    cause: "platform_blocker",
    error_codes: [
      "COMPLETION_ATTEMPT_CHANGED",
      "COMPLETION_EFFECT_UNKNOWN",
      "REPAIR_USAGE_PENDING",
      "REPAIR_USAGE_UNKNOWN",
    ],
  });
  const platformEntry = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    { rejectedCompletion: platformVerdict },
  );
  assert.equal(platformEntry.category, "confirmed_platform_dead_end");

  // 2) 8 条模型可修正拒绝码（含 invalid_done / INVALID_REPORT_CITATIONS / HUMAN_REPLY_ACK_REQUIRED / COMPLETION_REVISION_CONFLICT）
  const modelHistory = buildReceiptHistory([
    "invalid_done",
    "invalid_done",
    "INVALID_REPORT_CITATIONS",
    "HUMAN_REPLY_ACK_REQUIRED",
    "COMPLETION_REVISION_CONFLICT",
    "invalid_done",
    "invalid_done",
    "invalid_done",
  ]);
  const modelVerdict = verifyCompletionRepairReceipts(JOB_ID, modelHistory);
  assert.deepEqual(modelVerdict, {
    verified: true,
    cause: "model_correctable",
    error_codes: [
      "COMPLETION_REVISION_CONFLICT",
      "HUMAN_REPLY_ACK_REQUIRED",
      "INVALID_REPORT_CITATIONS",
      "invalid_done",
    ],
  });
  const modelEntry = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    { rejectedCompletion: modelVerdict },
  );
  assert.equal(modelEntry.category, "model_repair_exhausted");
  assert.equal(modelEntry.signals.rejected_completion_verified, true);
  assert.equal(modelEntry.signals.rejected_completion_cause, "model_correctable");

  // 3) 8 条历史无 error_code 的拒绝回执 -> 身份核对通过，但归因保持 unconfirmed，不得判 confirmed_platform_dead_end
  const historicalNoCode = buildReceiptHistory(Array(COMPLETION_REPAIR_LIMIT).fill(undefined));
  const historicalVerdict = verifyCompletionRepairReceipts(JOB_ID, historicalNoCode);
  assert.deepEqual(historicalVerdict, {
    verified: true,
    cause: "unconfirmed",
    error_codes: [],
  });
  const historicalEntry = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    { rejectedCompletion: historicalVerdict },
  );
  assert.equal(historicalEntry.category, "unconfirmed_repair_exhausted");
  assert.equal(historicalEntry.signals.rejected_completion_verified, true);
  assert.equal(historicalEntry.signals.rejected_completion_cause, "unconfirmed");

  // 4) 混合场景：7 条 invalid_done + 1 条 COMPLETION_EFFECT_UNKNOWN -> mixed + unconfirmed_repair_exhausted
  const mixedHistory = buildReceiptHistory([
    ...Array(COMPLETION_REPAIR_LIMIT - 1).fill("invalid_done"),
    "COMPLETION_EFFECT_UNKNOWN",
  ]);
  const mixedVerdict = verifyCompletionRepairReceipts(JOB_ID, mixedHistory);
  assert.deepEqual(mixedVerdict, {
    verified: true,
    cause: "mixed",
    error_codes: ["COMPLETION_EFFECT_UNKNOWN", "invalid_done"],
  });
  const mixedEntry = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    { rejectedCompletion: mixedVerdict },
  );
  assert.equal(mixedEntry.category, "unconfirmed_repair_exhausted");
  assert.equal(mixedEntry.signals.rejected_completion_cause, "mixed");

  // 混合场景但叠加内核确认的平台恢复停止事实 -> confirmed_platform_dead_end，同时如实保留 mixed 信号
  const mixedWithRecoveryStop = waitingRowToEntry(
    template({ rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    { rejectedCompletion: mixedVerdict, platformRecoveryFailed: true },
  );
  assert.equal(mixedWithRecoveryStop.category, "confirmed_platform_dead_end");
  assert.equal(mixedWithRecoveryStop.signals.platform_recovery_failed, true);
  assert.equal(mixedWithRecoveryStop.signals.rejected_completion_cause, "mixed");

  // 5) 部分缺码或含未识别/恶意错误码：fail-closed 为 unconfirmed 且不回显未受控文本
  assert.deepEqual(
    classifyRejectedCompletionErrorCodes([...Array(7).fill("COMPLETION_EFFECT_UNKNOWN"), undefined]),
    { cause: "unconfirmed", error_codes: ["COMPLETION_EFFECT_UNKNOWN"] },
  );
  assert.deepEqual(
    classifyRejectedCompletionErrorCodes([...Array(7).fill("invalid_done"), null]),
    { cause: "unconfirmed", error_codes: ["invalid_done"] },
  );
  const hostileVerdict = verifyCompletionRepairReceipts(
    JOB_ID,
    buildReceiptHistory(Array(COMPLETION_REPAIR_LIMIT).fill("DROP TABLE users; secret=top")),
  );
  assert.deepEqual(hostileVerdict, { verified: true, cause: "unconfirmed", error_codes: [] });
  assert.ok(!JSON.stringify(hostileVerdict).includes("DROP TABLE"));

  // 6) 任一条内核身份核对失败（缺 event_dedup / 事件 ID 不符 / 出现 persisted_deferred）即整组 verified=false
  for (const tamperField of ["dedup", "event_id", "status"] as const) {
    const tampered = buildReceiptHistory(Array(COMPLETION_REPAIR_LIMIT).fill("COMPLETION_EFFECT_UNKNOWN"), {
      tamperIndex: 3,
      tamperField,
    });
    assert.deepEqual(
      verifyCompletionRepairReceipts(JOB_ID, tampered),
      { verified: false, cause: null, error_codes: [] },
      tamperField,
    );
  }

  // 7) 通过模拟 DB 验证 verifyCompletionRepairExhausted 异步查询入口（同 Barry04 复现方式）
  const fakeDb = (async () => modelHistory) as unknown as Parameters<typeof verifyCompletionRepairExhausted>[0];
  assert.deepEqual(await verifyCompletionRepairExhausted(fakeDb, JOB_ID), modelVerdict);
});

test("#1752 platform recovery failure verification enforces kernel identity and ignores normal closures", () => {
  const recoveryRef = completionRecoveryIdentity(JOB_ID, ATTEMPT_ID);
  const validRow = (over: Partial<PlatformRecoveryStateRow["payload_json"]> = {}, rowOver: Partial<PlatformRecoveryStateRow> = {}): PlatformRecoveryStateRow => ({
    event_id: completionRecoveryIdentity(JOB_ID, ATTEMPT_ID, "state:1:abc:closed:platform_recovery_exhausted"),
    attempt_id: ATTEMPT_ID,
    job_seq: 5,
    attempt_job_id: JOB_ID,
    dedup_job_id: JOB_ID,
    root_verified: true,
    payload_json: {
      v: 1,
      authority: "scheduler",
      subtype: "completion_recovery",
      kind: "state",
      recovery_ref: recoveryRef,
      target_job_id: JOB_ID,
      target_attempt_id: ATTEMPT_ID,
      recovery_revision: 5,
      status: "closed",
      code: "platform_recovery_exhausted",
      stop_reason: "platform_recovery_exhausted",
      ...over,
    },
    ...rowOver,
  });

  for (const code of ["platform_recovery_stop", "platform_recovery_deadline", "platform_recovery_exhausted"] as const) {
    assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ status: "stop_requested", code, stop_reason: code })), true, code);
    assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ status: "closed", code, stop_reason: code })), true, code);
  }
  // 先前进入 stop_requested 留下 stop_reason、后续被原执行关闭收口仍保留平台停止事实
  assert.equal(
    isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ status: "closed", code: "RECOVERY_ORIGINAL_EXECUTION_CLOSED", stop_reason: "platform_recovery_stop" })),
    true,
  );
  // 正常关闭（无 stop_reason）、进行中或已完成接受不得误判为平台恢复失败
  assert.equal(
    isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ status: "closed", code: "RECOVERY_ORIGINAL_EXECUTION_CLOSED", stop_reason: undefined })),
    false,
  );
  assert.equal(
    isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ status: "needed", code: "COMPLETION_EFFECT_UNKNOWN", stop_reason: undefined })),
    false,
  );
  assert.equal(
    isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ status: "completion_accepted", code: "COMPLETION_PERSISTED_DEFERRED", stop_reason: undefined })),
    false,
  );
  // 任一内核身份字段不成立（缺少 root / 缺 event_dedup / recovery_ref 不符 / revision 不等于 job_seq / Attempt 归属不符）即拒绝
  assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({}, { root_verified: false })), false);
  assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({}, { dedup_job_id: null })), false);
  assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ recovery_ref: "00000000-0000-4000-8000-ffffffffffff" })), false);
  assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({ recovery_revision: 4 })), false);
  assert.equal(isVerifiedPlatformRecoveryFailure(JOB_ID, ATTEMPT_ID, validRow({}, { attempt_job_id: PROJECT_ID })), false);
});

test("waiting classification adds settled completion signal without breaking the category", () => {
  const done = waitingRowToEntry(template({ last_completion_receipt: "persisted_deferred", status: "failed" }), budgetNull);
  assert.equal(done.signals.completion_accepted, true);
  // Accepted completion + rejected history below the limit stays a human/no-signal family result.
  assert.equal(done.category, "no_signal");
  // Evidence completion, once accepted, does not override unknown effects.
  const doneEffects = waitingRowToEntry(template({ last_completion_receipt: "persisted_deferred", unresolved_effects: 1, status: "failed" }), budgetNull);
  assert.equal(doneEffects.category, "unknown_effects");
});

test("budget fields are enumerated with bounded deadline and exhaust flags, unknown usage included", () => {
  const unknownUsage = waitingRowToEntry(template({ unresolved_effects: 1 }), {
    receipt_ref: "r", attempt_id: "a", limit_tokens: null, known_tokens: 0, remaining_tokens: null, usage_status: "unknown",
  });
  assert.equal(unknownUsage.category, "unknown_effects");
  assert.equal(unknownUsage.budget?.usage_status, "unknown");
  assert.equal(unknownUsage.budget?.remaining_tokens, null);

  const spent = waitingRowToEntry(template({}), {
    receipt_ref: "r", attempt_id: "a", limit_tokens: 10, known_tokens: 10, remaining_tokens: 0, usage_status: "known",
  });
  assert.equal(spent.budget?.remaining_tokens, 0);

  const stale = waitingRowToEntry(template({}), {
    receipt_ref: "r", attempt_id: "a", limit_tokens: 10, known_tokens: 0, remaining_tokens: 10, usage_status: "known",
    deadline: new Date(Date.now() - 10_000).toISOString(),
  });
  assert.equal(stale.budget?.deadline_exhausted, true);
});

test("waiting classification never echoes business payloads; subject kinds and rejection codes are reduced to allowlists", () => {
  const row = waitingRowToEntry(
    template({ human_subject_kind: "business_decision", rejected_completions: COMPLETION_REPAIR_LIMIT }),
    budgetNull,
    {
      rejectedCompletion: {
        verified: true,
        cause: "model_correctable",
        error_codes: ["invalid_done", "RAW_FREE_TEXT_SECRET"],
      },
    },
  );
  const serialized = JSON.stringify(row);
  assert.ok(!serialized.includes("summary"));
  assert.ok(!serialized.includes("reason"));
  assert.ok(!serialized.includes("RAW_FREE_TEXT_SECRET"));
  assert.deepEqual(row.signals.rejected_completion_error_codes, ["invalid_done"]);
  for (const key of ["title", "description", "message", "reason", "payload", "error_text"]) {
    assert.ok(!Object.hasOwn(row.signals as unknown as Record<string, unknown>, key), key);
  }
  assert.equal(row.signals.human_subject_kind, "business_decision");
  const malformed = waitingRowToEntry(template({ human_subject_kind: "DROP TABLE users" }), budgetNull);
  assert.equal(malformed.signals.human_subject_kind, null, "non-enum subject text reduced to null");
});

test("waiting classification projects the real human subject contract: finding type before kind", () => {
  // 真实 Finding subject 的形状是 {type:"finding", finding_id, subject_revision}，没有 kind。
  const findingOnly = waitingRowToEntry(template({ human_subject_type: "finding", human_subject_kind: null }), budgetNull);
  assert.equal(findingOnly.category, "human_decision", "finding type alone is a business decision wait");
  assert.equal(findingOnly.signals.human_subject_kind, "finding");
  // finding 即使带着旧 kind 也必须按 type 投影，不能退化成旧枚举。
  const findingWithKind = waitingRowToEntry(template({ human_subject_type: "finding", human_subject_kind: "business_decision" }), budgetNull);
  assert.equal(findingWithKind.signals.human_subject_kind, "finding");
  const authorization = waitingRowToEntry(template({ human_subject_type: "platform_blocker", human_subject_kind: "authorization" }), budgetNull);
  assert.equal(authorization.category, "authorized_operator");
  // 平台阻塞只接受合法 kind；其它 type 与非法 kind 一律不猜。
  const illegalKind = waitingRowToEntry(template({ human_subject_type: "platform_blocker", human_subject_kind: "DROP TABLE users" }), budgetNull);
  assert.equal(illegalKind.signals.human_subject_kind, null);
  assert.equal(illegalKind.category, "no_signal");
  const otherType = waitingRowToEntry(template({ human_subject_type: "runtime_subject", human_subject_kind: "authorization" }), budgetNull);
  assert.equal(otherType.signals.human_subject_kind, null, "non platform_blocker/finding types are not classified by kind");
  assert.equal(otherType.category, "no_signal");
});
