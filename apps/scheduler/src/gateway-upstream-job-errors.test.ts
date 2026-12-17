import assert from "node:assert/strict";
import test from "node:test";
import { projectGatewayUpstreamError } from "./gateway-upstream-job-errors.js";

const AT = "2026-12-02T00:00:00.000Z";
const ATTEMPT = "3f1d2c4b-5a69-4e78-9b01-2c3d4e5f6a7b";
const CALLER = "0b7c9d2e-4a1f-4c3b-9d5e-6f7a8b9c0d1e";

test("#1346 平台稳定码与关联标识按白名单投影，未知值整行丢弃", () => {
  const row = projectGatewayUpstreamError({
    status: 400,
    code: "gateway_upstream_rejected",
    body_state: "observed",
    caller_request_id: CALLER.toUpperCase(),
    attempt_id: ATTEMPT,
    body: "上游正文不得出站",
  }, AT);
  assert.deepEqual(row, {
    status: 400,
    code: "gateway_upstream_rejected",
    body_state: "observed",
    caller_request_id: CALLER,
    attempt_id: ATTEMPT,
    at: AT,
  });
  assert.equal(Object.hasOwn(row ?? {}, "body"), false, "上游正文不得出现在投影里");
});

test("#1346 未登记的码、越界状态码与未知 body_state 一律丢弃", () => {
  const base = { status: 502, code: "gateway_upstream_unavailable", body_state: "incomplete" };
  assert.equal(projectGatewayUpstreamError({ ...base, code: "upstream_teapot" }, AT), null);
  assert.equal(projectGatewayUpstreamError({ ...base, status: 99 }, AT), null);
  assert.equal(projectGatewayUpstreamError({ ...base, status: 600 }, AT), null);
  assert.equal(projectGatewayUpstreamError({ ...base, status: "502" }, AT), null);
  assert.equal(projectGatewayUpstreamError({ ...base, body_state: "guessed" }, AT), null);
  assert.equal(projectGatewayUpstreamError(base, undefined), null, "缺失观测时间不得出站");
  assert.equal(projectGatewayUpstreamError("not-an-object", AT), null);
});

test("#1346 非 UUID 的关联标识降级为 null，但保留平台稳定码", () => {
  const row = projectGatewayUpstreamError({
    status: 429,
    code: "gateway_upstream_rejected",
    body_state: "not_counted",
    caller_request_id: "Bearer sk-secret",
    attempt_id: "not-a-uuid",
  }, new Date("2026-12-02T01:02:03.000Z"));
  assert.equal(row?.caller_request_id, null);
  assert.equal(row?.attempt_id, null);
  assert.equal(row?.code, "gateway_upstream_rejected");
  assert.equal(row?.at, "2026-12-02T01:02:03.000Z");
});

test("#1665 only completed observations of 406/429 may carry a queue hint", () => {
  const row = { code: "gateway_upstream_queue_reported", status: 406, body_state: "observed" };
  assert.equal(projectGatewayUpstreamError(row, AT)?.code, row.code);
  assert.equal(projectGatewayUpstreamError({ ...row, status: 429 }, AT)?.code, row.code);
  assert.equal(projectGatewayUpstreamError({ ...row, status: 503 }, AT), null);
  assert.equal(projectGatewayUpstreamError({ ...row, body_state: "incomplete" }, AT), null);
});
