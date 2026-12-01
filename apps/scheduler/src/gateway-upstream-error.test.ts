import assert from "node:assert/strict";
import test from "node:test";
import { formatUpstreamError, safeCallerRequestId, stableUpstreamCode } from "./gateway-upstream-error.js";

const synthetic = "synthetic-marker-value";

test("#1346 HTTP 状态映射到平台稳定码，未知状态不产出码", () => {
  assert.equal(stableUpstreamCode(400), "gateway_upstream_rejected");
  assert.equal(stableUpstreamCode(429), "gateway_upstream_rejected");
  assert.equal(stableUpstreamCode(499), "gateway_upstream_rejected");
  assert.equal(stableUpstreamCode(500), "gateway_upstream_unavailable");
  assert.equal(stableUpstreamCode(502), "gateway_upstream_unavailable");
  assert.equal(stableUpstreamCode(200), null);
  assert.equal(stableUpstreamCode(399), null);
  assert.equal(stableUpstreamCode(600), null);
  assert.equal(stableUpstreamCode(Number.NaN), null);
  assert.equal(stableUpstreamCode(400.5), null);
});

test("#1346 日志区分字节语义，并标明是调用方 ID 而非网关签发", () => {
  const observed = formatUpstreamError({ status: 400, code: "gateway_upstream_rejected", body_bytes: 123,
    body_state: "observed", caller_request_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(observed,
    "[gateway] upstream_error status=400 code=gateway_upstream_rejected bytes=123 body_state=observed caller_request_id=11111111-1111-4111-8111-111111111111");
  assert.equal(observed.includes(synthetic), false, "上游文本不得进入日志");
  const compressed = formatUpstreamError({ status: 502, code: "gateway_upstream_unavailable", body_bytes: 0,
    body_state: "not_counted", caller_request_id: null });
  assert.match(compressed, /bytes=0 body_state=not_counted caller_request_id=-$/u,
    "压缩体必须显式标成未计数，不能与空响应混为一谈");
  const cut = formatUpstreamError({ status: 503, code: "gateway_upstream_unavailable", body_bytes: 640,
    body_state: "incomplete", caller_request_id: "abc" });
  assert.match(cut, /body_state=incomplete/u, "中断必须与完整观测区分");
});

test("#1346 调用方 ID 只保留 UUID 形状，任意文本一律丢弃", () => {
  assert.equal(safeCallerRequestId("11111111-1111-4111-8111-111111111111"),
    "11111111-1111-4111-8111-111111111111");
  assert.equal(safeCallerRequestId("11111111-1111-4111-8111-11111111111A"),
    "11111111-1111-4111-8111-11111111111a", "大小写归一");
  for (const bad of ["", "x", "not-a-uuid", "Bearer sk-secret", "1111", null, undefined, 7,
    "11111111-1111-4111-8111-111111111111 extra"]) {
    assert.equal(safeCallerRequestId(bad), null, `非 UUID 形状必须丢弃：${String(bad)}`);
  }
});
