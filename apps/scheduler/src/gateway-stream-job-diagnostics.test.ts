import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyClientStreamError,
  classifyGatewayStreamCategory,
  correlateGatewayStreamFailureDiagnostic,
  projectGatewayUsageUnconfirmedAudit,
} from "./gateway-stream-job-diagnostics.js";

test("#1677 网关流诊断映射区分上游报错、流截断与非法 JSON，并保留 Pi 错误类别", () => {
  assert.equal(classifyGatewayStreamCategory("upstream_error"), "upstream_error");
  assert.equal(classifyGatewayStreamCategory("truncated"), "stream_truncated");
  assert.equal(classifyGatewayStreamCategory("invalid_json"), "malformed_json");
  assert.equal(classifyGatewayStreamCategory("missing_final_usage"), "other_stream_diagnostic");

  assert.equal(classifyClientStreamError("Pi message ended: error: Error reading response: malformed server-sent event JSON."), "malformed_sse_json");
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
    effects: [{ attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", effect_kind: "gateway_model_request", status: "settled", ledger_settlement_status: "not_reported" }],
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
      { attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", effect_kind: "gateway_model_request", status: "settled", ledger_settlement_status: "not_reported" },
      { attempt_id: attemptId, effect_id: "gateway_model_request:tok:2", effect_kind: "gateway_model_request", status: "settled", ledger_settlement_status: "settled" },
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
    effects: [{ attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", effect_kind: "gateway_model_request", status: "unknown", ledger_settlement_status: "unknown" }],
    audits: [makeAudit({ attempt_id: otherAttemptId })],
  });
  assert.equal(crossAttempt?.match_status, "unknown");
  assert.equal(crossAttempt?.unmatched_reason, "no_matching_gateway_diagnostic");

  // 4. 同一 effect 出现多条冲突审计 -> ambiguous -> unknown
  const ambiguous = correlateGatewayStreamFailureDiagnostic({
    attempt: { id: attemptId, status: "failed", error: "Error reading response: malformed server-sent event JSON." },
    effects: [{ attempt_id: attemptId, effect_id: "gateway_model_request:tok:1", effect_kind: "gateway_model_request", status: "settled", ledger_settlement_status: "not_reported" }],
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
