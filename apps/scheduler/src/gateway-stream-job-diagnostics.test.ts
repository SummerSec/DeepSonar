import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyClientStreamError,
  classifyGatewayStreamCategory,
  correlateGatewayStreamFailureDiagnostic,
  projectGatewayUsageUnconfirmedAudit,
  readGatewayStreamFailureDiagnostic,
} from "./gateway-stream-job-diagnostics.js";

const mainRequest = { effect_kind: "gateway_model_request", intent_json: { workload: "main" } };

test("#1677 网关流诊断映射区分上游报错、流截断与非法 JSON，并保留 Pi 错误类别", () => {
  assert.equal(classifyGatewayStreamCategory("upstream_error"), "upstream_error");
  assert.equal(classifyGatewayStreamCategory("truncated"), "stream_truncated");
  assert.equal(classifyGatewayStreamCategory("invalid_json"), "malformed_json");
  assert.equal(classifyGatewayStreamCategory("missing_final_usage"), "other_stream_diagnostic");

  assert.equal(classifyClientStreamError("Pi message ended: error: Error reading response: malformed server-sent event JSON."), "malformed_sse_json");
  for (const kind of ["Summarization", "Turn prefix summarization"]) {
    assert.equal(classifyClientStreamError(`Auto-compaction failed: ${kind} failed: Error reading response: malformed server-sent event JSON.`), "compaction_failed");
  }
  assert.equal(classifyClientStreamError("Pi context compaction failed"), "compaction_failed");
  assert.equal(classifyClientStreamError("upstream timeout"), "runner_error");
  assert.equal(classifyClientStreamError(null), "none");
});

test("#1677 同 Attempt 同请求唯一匹配返回脱敏计数，无法唯一匹配或先失败后成功时明确返回 unknown", () => {
  const attemptId = "00000000-0000-4000-8000-000000000001";
  const otherAttemptId = "00000000-0000-4000-8000-000000000002";
  const makeAudit = (overrides: Record<string, unknown> = {}) => {
    const projected = projectGatewayUsageUnconfirmedAudit({
      attempt_id: attemptId,
      effect_id: "gateway_model_request:tok:1",
      request_no: 1,
      workload: "main",
      http_status: 200,
      scan: {
        protocol: "responses",
        sse: true,
        reason: "upstream_error",
        observed_bytes: 128,
        scanned_frames: 2,
        final_usage_seen: false,
        stopped_early: true,
      },
      ...overrides,
    }, "2026-12-17T08:00:00.000Z");
    assert.ok(projected);
    return projected;
  };

  // 1. 唯一匹配：同 Attempt、同最后一次请求
  const matched = correlateGatewayStreamFailureDiagnostic({
    attempt: { id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." },
    effects: [{ attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", ...mainRequest, status: "settled", ledger_settlement_status: "not_reported" }],
    audits: [makeAudit()],
  });
  assert.ok(matched);
  assert.equal(matched.match_status, "matched");
  assert.equal(matched.category, "upstream_error");
  assert.equal(matched.gateway_reason, "upstream_error");
  assert.equal(matched.client_error_category, "malformed_sse_json");
  assert.equal(matched.observed_bytes, 128);
  assert.equal(matched.scanned_frames, 2);

  // 2. 先失败后成功：请求 1 有 upstream_error，请求 2 成功无 usage_unconfirmed；绝不挪用请求 1 的原因。
  const failThenSucceed = correlateGatewayStreamFailureDiagnostic({
    attempt: { id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." },
    effects: [
      { attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", ...mainRequest, status: "settled", ledger_settlement_status: "not_reported" },
      { attempt_id: attemptId, effect_id: "gateway_model_request:tok:2", ...mainRequest, status: "settled", ledger_settlement_status: "settled" },
    ],
    audits: [makeAudit({ effect_id: "gateway_model_request:tok:1", request_no: 1 })],
  });
  assert.ok(failThenSucceed);
  assert.equal(failThenSucceed.match_status, "unknown");
  assert.equal(failThenSucceed.gateway_reason, "unknown");
  assert.equal(failThenSucceed.category, "unknown");
  assert.equal(failThenSucceed.unmatched_reason, "no_matching_gateway_diagnostic");
  assert.equal(failThenSucceed.effect_id, "gateway_model_request:tok:2");

  // 3. 历史 Attempt 的诊断不得匹配当前 Attempt
  const crossAttempt = correlateGatewayStreamFailureDiagnostic({
    attempt: { id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." },
    effects: [{ attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", ...mainRequest, status: "unknown", ledger_settlement_status: "unknown" }],
    audits: [makeAudit({ attempt_id: otherAttemptId })],
  });
  assert.equal(crossAttempt?.match_status, "unknown");
  assert.equal(crossAttempt?.unmatched_reason, "no_matching_gateway_diagnostic");

  // 4. 同一 effect 出现多条冲突审计 -> ambiguous -> unknown
  const ambiguous = correlateGatewayStreamFailureDiagnostic({
    attempt: { id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." },
    effects: [{ attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", ...mainRequest, status: "settled", ledger_settlement_status: "not_reported" }],
    audits: [
      makeAudit({ scan: { protocol: "responses", sse: true, reason: "upstream_error", observed_bytes: 12, scanned_frames: 1, final_usage_seen: false, stopped_early: true } }),
      makeAudit({ scan: { protocol: "responses", sse: true, reason: "truncated", observed_bytes: 12, scanned_frames: 1, final_usage_seen: false, stopped_early: false } }),
    ],
  });
  assert.equal(ambiguous?.match_status, "unknown");
  assert.equal(ambiguous?.unmatched_reason, "ambiguous_gateway_diagnostic");

  // 5. 成功 Attempt 不产出失败诊断
  assert.equal(correlateGatewayStreamFailureDiagnostic({
    attempt: { id: attemptId, status: "succeeded", error: null },
    effects: [],
    audits: [],
  }), null);
});

test("#1683 末次主请求之后的观察记忆不覆盖排队提示，身份不明或冲突时不回推", () => {
  const attempt = { id: "attempt", status: "failed" };
  const main = {
    attempt_id: attempt.id, effect_kind: "gateway_model_request", effect_id: "main:2",
    intent_json: { workload: "main" }, status: "unknown", ledger_settlement_status: "unknown",
  };
  const memory = { ...main, effect_id: "memory:1", intent_json: { workload: "observational_memory" } };
  const queued = projectGatewayUsageUnconfirmedAudit({
    attempt_id: attempt.id, effect_id: main.effect_id, workload: "main", request_no: 2,
    http_status: 406, queue_reported: true, scan: { reason: "upstream_error" },
  }, "2026-12-18T00:00:00Z")!;
  const result = correlateGatewayStreamFailureDiagnostic({
    attempt, effects: [main, memory],
    audits: [queued, { ...queued, effect_id: memory.effect_id, workload: "observational_memory", queue_reported: false }],
  });
  assert.equal(result?.category, "upstream_queue_reported");
  assert.equal(result?.effect_id, main.effect_id);
  assert.equal(result?.workload, "main");
  assert.equal(result?.request_no, 2);
  for (const effects of [
    [memory],
    [main, { ...memory, intent_json: {} }],
    [main, { ...memory, intent_json: { workload: "unrecognized" } }],
    [main, { ...main, effect_id: "main:3" }, memory],
  ]) {
    const diagnostic = correlateGatewayStreamFailureDiagnostic({ attempt, effects, audits: [queued] });
    assert.equal(diagnostic?.match_status, "unknown");
    assert.equal(diagnostic?.category, "unknown");
  }
  for (const workload of ["unknown", "observational_memory"] as const) {
    const mismatch = correlateGatewayStreamFailureDiagnostic({
      attempt, effects: [main], audits: [{ ...queued, workload }],
    });
    assert.equal(mismatch?.match_status, "unknown");
    assert.equal(mismatch?.http_status, null);
  }
});

test("#1677 readGatewayStreamFailureDiagnostic 在 LIMIT 前按项目/Job/Attempt/effect 收窄，超 20 条无关审计下准确区分唯一与冲突", async () => {
  const projectId = "00000000-0000-4000-8000-000000000100";
  const otherProjectId = "00000000-0000-4000-8000-000000000101";
  const jobId = "00000000-0000-4000-8000-000000000200";
  const attemptId = "00000000-0000-4000-8000-000000000301";
  const otherAttemptId = "00000000-0000-4000-8000-000000000302";
  const targetEffectId = "gateway_model_request:tok:target";
  const since = "2026-12-17T07:00:00.000Z";

  type AuditFixture = {
    id: number;
    action: string;
    resource_type: string;
    project_id: string;
    resource_id: string;
    at: string;
    after_json: Record<string, unknown>;
  };

  let auditTable: AuditFixture[] = [];
  let queryCount = 0;
  let lastSql = "";

  const mockDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    queryCount += 1;
    lastSql = strings.join("?").replace(/\s+/gu, " ").trim();
    assert.match(lastSql, /after_json->>'attempt_id'\s*=\s*\?/u, "SQL 必须在 LIMIT 前按 attempt_id 收窄");
    assert.match(lastSql, /after_json->>'effect_id'\s*=\s*\?/u, "SQL 必须在 LIMIT 前按 effect_id 收窄");
    const [qProjectId, qJobId, qSince, qAttemptId, qEffectId, qLimit] = values as [
      string, string, string | Date, string, string, number,
    ];
    const sinceMs = Date.parse(String(qSince));
    const filtered = auditTable
      .filter((row) => row.action === "gateway.usage_unconfirmed"
        && row.resource_type === "job"
        && row.project_id === qProjectId
        && row.resource_id === qJobId
        && Date.parse(row.at) >= sinceMs
        && row.after_json.attempt_id === qAttemptId
        && row.after_json.effect_id === qEffectId)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id)
      .slice(0, qLimit)
      .map((row) => ({ after_json: row.after_json, at: row.at }));
    return Promise.resolve(filtered);
  }) as unknown as Parameters<typeof readGatewayStreamFailureDiagnostic>[0];

  const makeRow = (id: number, overrides: Partial<AuditFixture> = {}, afterOverrides: Record<string, unknown> = {}): AuditFixture => ({
    id,
    action: "gateway.usage_unconfirmed",
    resource_type: "job",
    project_id: projectId,
    resource_id: jobId,
    at: new Date(Date.parse("2026-12-17T08:00:00.000Z") + id * 1000).toISOString(),
    after_json: {
      attempt_id: attemptId,
      effect_id: targetEffectId,
      request_no: id,
      workload: "main",
      http_status: 200,
      scan: {
        protocol: "responses",
        sse: true,
        reason: "truncated",
        observed_bytes: 512,
        scanned_frames: 4,
        final_usage_seen: false,
        stopped_early: false,
      },
      ...afterOverrides,
    },
    ...overrides,
  });

  // 1. 当前 Attempt 无模型请求时直接返回 unknown，不触发 audit_logs 查询
  queryCount = 0;
  const noReq = await readGatewayStreamFailureDiagnostic(mockDb, {
    jobId, projectId, since,
    attempts: [{ id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." }],
    effects: [{ attempt_id: otherAttemptId, effect_id: "gateway_model_request:tok:old", ...mainRequest, status: "settled" }],
  });
  assert.equal(queryCount, 0);
  assert.equal(noReq?.match_status, "unknown");
  assert.equal(noReq?.unmatched_reason, "no_attempt_gateway_request");

  // 2. 超过 20 条（25 条）较新的不相关审计，不会把早期唯一目标挤出窗口
  auditTable = [
    makeRow(1, {}, { scan: { protocol: "responses", sse: true, reason: "upstream_error", observed_bytes: 64, scanned_frames: 1, final_usage_seen: false, stopped_early: true } }),
    makeRow(2, { project_id: otherProjectId }),
    ...Array.from({ length: 25 }, (_, i) => makeRow(10 + i, {}, {
      attempt_id: i % 2 === 0 ? attemptId : otherAttemptId,
      effect_id: `gateway_model_request:tok:noise-${i}`,
    })),
  ];
  const uniqueOver20 = await readGatewayStreamFailureDiagnostic(mockDb, {
    jobId, projectId, since,
    attempts: [{ id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." }],
    effects: [{ attempt_id: attemptId, effect_id: targetEffectId, ...mainRequest, status: "settled", ledger_settlement_status: "not_reported" }],
  });
  assert.equal(uniqueOver20?.match_status, "matched");
  assert.equal(uniqueOver20?.category, "upstream_error");
  assert.equal(uniqueOver20?.gateway_reason, "upstream_error");
  assert.equal(uniqueOver20?.observed_bytes, 64);

  // 3. 同一目标的两条冲突审计中间被 25 条无关审计隔开：必须判定 ambiguous -> unknown，绝不误报 matched
  auditTable = [
    makeRow(1, {}, { scan: { protocol: "responses", sse: true, reason: "upstream_error", observed_bytes: 64, scanned_frames: 1, final_usage_seen: false, stopped_early: true } }),
    ...Array.from({ length: 25 }, (_, i) => makeRow(10 + i, {}, { effect_id: `gateway_model_request:tok:noise-${i}` })),
    makeRow(50, {}, { scan: { protocol: "responses", sse: true, reason: "truncated", observed_bytes: 96, scanned_frames: 2, final_usage_seen: false, stopped_early: false } }),
  ];
  const conflictOver20 = await readGatewayStreamFailureDiagnostic(mockDb, {
    jobId, projectId, since,
    attempts: [{ id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." }],
    effects: [{ attempt_id: attemptId, effect_id: targetEffectId, ...mainRequest, status: "unknown", ledger_settlement_status: "unknown" }],
  });
  assert.equal(conflictOver20?.match_status, "unknown");
  assert.equal(conflictOver20?.gateway_reason, "unknown");
  assert.equal(conflictOver20?.category, "unknown");
  assert.equal(conflictOver20?.unmatched_reason, "ambiguous_gateway_diagnostic");

  // 4. 同一目标 1 条合法 + 1 条损坏审计：仍视为冲突（unknown），绝不因丢弃损坏行而误判唯一匹配
  auditTable = [
    makeRow(1),
    makeRow(2, {}, { scan: { protocol: "responses", sse: true, reason: "not_a_known_reason", observed_bytes: -1, scanned_frames: 0 } }),
  ];
  const partialCorruptConflict = await readGatewayStreamFailureDiagnostic(mockDb, {
    jobId, projectId, since,
    attempts: [{ id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." }],
    effects: [{ attempt_id: attemptId, effect_id: targetEffectId, ...mainRequest, status: "unknown", ledger_settlement_status: "unknown" }],
  });
  assert.equal(partialCorruptConflict?.match_status, "unknown");
  assert.equal(partialCorruptConflict?.unmatched_reason, "ambiguous_gateway_diagnostic");

  // 5. 唯一同身份审计但缺少或类型错误的布尔/计数字段：不得伪造为 false 或 0，必须保持 null（未记录）
  auditTable = [
    makeRow(1, {}, {
      scan: {
        reason: "truncated",
        protocol: "",
        sse: "yes",
        observed_bytes: "invalid",
        scanned_frames: null,
        final_usage_seen: undefined,
        stopped_early: "no",
      },
    }),
  ];
  const incompleteFields = await readGatewayStreamFailureDiagnostic(mockDb, {
    jobId, projectId, since,
    attempts: [{ id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." }],
    effects: [{ attempt_id: attemptId, effect_id: targetEffectId, ...mainRequest, status: "unknown", ledger_settlement_status: "unknown" }],
  });
  assert.equal(incompleteFields?.match_status, "matched");
  assert.equal(incompleteFields?.category, "stream_truncated");
  assert.equal(incompleteFields?.protocol, null);
  assert.equal(incompleteFields?.sse, null);
  assert.equal(incompleteFields?.observed_bytes, null);
  assert.equal(incompleteFields?.scanned_frames, null);
  assert.equal(incompleteFields?.final_usage_seen, null);
  assert.equal(incompleteFields?.stopped_early, null);
});
