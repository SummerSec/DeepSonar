import assert from "node:assert/strict";
import test from "node:test";
import { formatUpstreamError, summarizeUpstreamError, UPSTREAM_ERROR_BODY_LIMIT } from "./gateway-upstream-error.js";

const syntheticSecret = "synthetic-marker-value";

test("#1346 已知 type 记值，code/param 只记有无，且正文不外泄", () => {
  const body = Buffer.from(JSON.stringify({ error: { type: "invalid_request_error", code: syntheticSecret,
    param: `input.${syntheticSecret}.content`, message: `bad ${syntheticSecret}` } }));
  const shape = summarizeUpstreamError(400, body);
  assert.deepEqual(shape, { status: 400, type: "invalid_request_error", code: "present", param: "present",
    body_bytes: body.length });
  const text = JSON.stringify(shape) + formatUpstreamError(shape!);
  assert.equal(text.includes(syntheticSecret), false, "code/param 的值与正文都不得进入摘要或日志");
});

test("#1346 未知 type 记 unlisted，外部可控值不进日志", () => {
  const shape = summarizeUpstreamError(400, Buffer.from(JSON.stringify({ error: { type: syntheticSecret } })));
  assert.equal(shape?.type, "unlisted");
  assert.equal(formatUpstreamError(shape!).includes(syntheticSecret), false);
});

test("#1346 非 JSON 错误体只保留状态与字节数", () => {
  const body = Buffer.from(`<html>upstream ${syntheticSecret}</html>`);
  assert.deepEqual(summarizeUpstreamError(502, body), { status: 502, type: "absent", code: "absent",
    param: "absent", body_bytes: body.length });
});

test("#1346 成功状态与非法状态码不产生摘要", () => {
  assert.equal(summarizeUpstreamError(200, Buffer.from("{}")), null);
  assert.equal(summarizeUpstreamError(399, Buffer.from("{}")), null);
  assert.equal(summarizeUpstreamError(Number.NaN, Buffer.from("{}")), null);
  assert.equal(UPSTREAM_ERROR_BODY_LIMIT, 8 * 1024);
});
