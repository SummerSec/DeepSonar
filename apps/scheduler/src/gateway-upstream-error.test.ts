import assert from "node:assert/strict";
import test from "node:test";
import { formatUpstreamError, stableUpstreamCode } from "./gateway-upstream-error.js";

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

test("#1346 日志只含状态、稳定码、字节数与请求 id，不含上游文本", () => {
  const line = formatUpstreamError({
    status: 400,
    code: "gateway_upstream_rejected",
    body_bytes: 123,
    request_id: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(line,
    "[gateway] upstream_error status=400 code=gateway_upstream_rejected bytes=123 request_id=11111111-1111-4111-8111-111111111111");
  assert.equal(line.includes(synthetic), false, "上游文本不得进入日志");
});

test("#1346 没有请求 id 时用占位符，不编造关联标识", () => {
  const line = formatUpstreamError({ status: 503, code: "gateway_upstream_unavailable", body_bytes: 0, request_id: null });
  assert.match(line, /bytes=0 request_id=-$/u);
});
