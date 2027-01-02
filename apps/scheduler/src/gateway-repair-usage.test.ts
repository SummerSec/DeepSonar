import assert from "node:assert/strict";
import test from "node:test";
import { createRepairUsageScanner } from "./gateway-repair-usage.js";

// Offline provider protocol fixtures, not model-quality or paid-provider tests.
const oaUsage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 3 } };
const oa = { object: "chat.completion", choices: [{ finish_reason: "stop", message: { content: "ok" } }], usage: oaUsage };
const anthropic = { type: "message", role: "assistant", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } };
const response = { object: "response", status: "completed", usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 3 } } };
const event = (value: unknown, name?: string) => `${name ? `event: ${name}\n` : ""}data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
function scan(path: string, value: unknown, sse = false, chunk = 7) {
  const scanner = createRepairUsageScanner(path, sse);
  const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  for (let i = 0; i < bytes.length; i += chunk) scanner.push(bytes.subarray(i, i + chunk));
  return scanner.finish();
}
const chatEnd = { object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null };
const chatUsage = { object: "chat.completion.chunk", choices: [], usage: oaUsage };
const chatStream = event(chatEnd) + event(chatUsage) + event("[DONE]");
const antStart = { type: "message_start", message: { ...anthropic, stop_reason: null, usage: { ...anthropic.usage, output_tokens: 1 } } };
const antDelta = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } };
const antStop = { type: "message_stop" };
const antStream = event(antStart, "message_start") + event(antDelta, "message_delta") + event(antStop, "message_stop");

test("strict JSON protocols retain provider cache accounting and zero usage", () => {
  assert.deepEqual(scan("/v1/chat/completions", oa), { input: 10, output: 4, total: 14, cacheRead: 3, cacheWrite: 0 });
  assert.deepEqual(scan("v1/completions", { ...oa, object: "text_completion" }), { input: 10, output: 4, total: 14, cacheRead: 3, cacheWrite: 0 });
  assert.deepEqual(scan("responses", response), { input: 10, output: 4, total: 14, cacheRead: 3, cacheWrite: 0 });
  assert.deepEqual(scan("v1/messages", anthropic), { input: 10, output: 4, total: 19, cacheRead: 3, cacheWrite: 2 });
  assert.deepEqual(scan("chat/completions", { ...oa, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }), { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 });
});

test("JSON ignores assistant/tool self-reported usage and requires complete envelopes", () => {
  for (const value of [
    { ...oa, usage: undefined, choices: [{ finish_reason: "stop", message: { content: '{"usage":{"prompt_tokens":2,"completion_tokens":1}}' } }] },
    { ...oa, usage: undefined, tool: { usage: oaUsage } },
    { ...oa, error: { message: "failed" } }, { ...oa, choices: [{ finish_reason: null }] },
  ]) assert.equal(scan("chat/completions", value), null);
  assert.equal(scan("responses", { ...response, status: "incomplete" }), null);
  assert.equal(scan("messages", { ...anthropic, stop_reason: null }), null);
  assert.equal(scan("other", oa), null);
  assert.equal(scan("chat/completions", JSON.stringify(oa).slice(0, -1)), null);
});

test("invalid, missing, unsafe and contradictory counts are unknown", () => {
  for (const bad of [null, -1, 1.5, "4", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(scan("chat/completions", { ...oa, usage: { ...oaUsage, completion_tokens: bad } }), null);
  }
  assert.equal(scan("chat/completions", { ...oa, usage: { prompt_tokens: 10, total_tokens: 10 } }), null);
  assert.equal(scan("chat/completions", { ...oa, usage: { ...oaUsage, total_tokens: 999 } }), null);
  assert.equal(scan("chat/completions", { ...oa, usage: { ...oaUsage, prompt_tokens_details: { cached_tokens: 11 } } }), null);
  assert.equal(scan("messages", { ...anthropic, usage: { ...anthropic.usage, cache_creation: { ephemeral_5m_input_tokens: 9 } } }), null);
});

test("OpenAI SSE requires DONE and finished choices, deduplicates cumulative usage", () => {
  const expected = scan("chat/completions", oa);
  assert.deepEqual(scan("chat/completions", chatStream, true), expected);
  assert.deepEqual(scan("chat/completions", event(chatEnd) + event(chatUsage) + event(chatUsage) + event("[DONE]"), true), expected);
  assert.equal(scan("chat/completions", event(chatEnd) + event(chatUsage), true), null);
  assert.equal(scan("chat/completions", event(chatUsage) + event("[DONE]"), true), null);
  assert.equal(scan("chat/completions", chatStream + event(chatUsage), true), null);
  assert.equal(scan("chat/completions", event({ ...chatEnd, choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }) + event(chatUsage) + event("[DONE]"), true), null);
});

test("Responses SSE accepts only completed response usage, not text deltas", () => {
  const stream = event({ type: "response.output_text.delta", delta: '{"usage":{"input_tokens":1}}' }) + event({ type: "response.completed", response });
  assert.deepEqual(scan("v1/responses", stream, true), scan("responses", response));
  for (const type of ["response.failed", "response.incomplete", "error"]) {
    assert.equal(scan("responses", event({ type }) + stream, true), null);
  }
  assert.equal(scan("responses", event({ type: "response.output_text.delta", usage: response.usage }), true), null);
});

test("Anthropic SSE joins start input and final cumulative output with stop", () => {
  const expected = scan("messages", anthropic);
  assert.deepEqual(scan("messages", antStream, true), expected);
  assert.deepEqual(scan("messages", event(antStart) + event(antDelta) + event(antDelta) + event(antStop), true), expected);
  assert.equal(scan("messages", event(antStart) + event(antDelta), true), null);
  assert.equal(scan("messages", event(antStart) + event(antStop), true), null);
  assert.equal(scan("messages", event(antStart) + event(antDelta) + event({ ...antDelta, usage: { output_tokens: 2 } }) + event(antStop), true), null);
  assert.equal(scan("messages", event({ type: "error", error: { type: "overloaded_error" } }) + antStream, true), null);
});

test("#1252 Responses accepts one trailing DONE only after verified final usage", () => {
  const completed = event({ type: "response.completed", response }, "response.completed");
  const expected = scan("responses", response);
  for (const chunk of [1, 7, 65536]) {
    assert.deepEqual(scan("responses", completed + event("[DONE]"), true, chunk), expected);
    assert.deepEqual(scan("responses", (completed + event("[DONE]")).replaceAll("\n", "\r\n"), true, chunk), expected);
    assert.equal(scan("responses", event("[DONE]"), true, chunk), null);
    assert.equal(scan("responses", completed + event("[DONE]") + event("[DONE]"), true, chunk), null);
    assert.equal(scan("responses", completed + event("[DONE]", "error"), true, chunk), null);
    assert.equal(scan("responses", completed + completed, true, chunk), null);
    assert.equal(scan("responses", completed + event("[DONE]") + event({ type: "response.output_text.delta" }), true, chunk), null);
    assert.equal(scan("responses", completed + "data: [DONE]\n", true, chunk), null);
    for (const tail of [
      event({ type: "response.failed", response: { status: "failed" } }),
      completed,
      event({ type: "response.output_text.delta", delta: "late" }),
    ]) assert.equal(scan("responses", completed + tail.trimEnd(), true, chunk), null);
    for (const type of ["response.output_item.done", "response.content_part.done", "response.output_text.done"]) {
      assert.equal(scan("responses", completed + event({ type, output_index: 0 }), true, chunk), null);
    }
    assert.equal(scan("responses", event({ type: "response.completed", response: { ...response, usage: undefined } }) + event("[DONE]"), true, chunk), null);
    assert.equal(scan("responses", event({ type: "response.failed", response: { ...response, status: "failed" } }) + event("[DONE]"), true, chunk), null);
    assert.equal(scan("messages", antStream + event("[DONE]"), true, chunk), null);
  }
  const scanner = createRepairUsageScanner("responses", true);
  scanner.push(completed);
  assert.equal(scanner.hasCompletedResponse(), true);
  scanner.push(event("[DONE]"));
  assert.deepEqual(scanner.finish(), expected);
  scanner.push(event("[DONE]"));
  assert.equal(scanner.hasCompletedResponse(), false);
  assert.equal(scanner.finish(), null);
});

test("#1059: start snapshot without output_tokens defers to the cumulative delta, supplied fields still validate", () => {
  // 现场形态：聚合路由的 `message_start.usage` 只带 input/cache 字段，output 在 message_delta。
  const pendingStart = event(
    { type: "message_start", message: { ...anthropic, stop_reason: null, usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } },
    "message_start",
  );
  const expected = scan("messages", anthropic);
  assert.deepEqual(scan("messages", pendingStart + event(antDelta, "message_delta") + event(antStop, "message_stop"), true), expected);
  assert.deepEqual(
    scan("messages", pendingStart + event({ ...antDelta, usage: { output_tokens: 4, input_tokens: 10 } }, "message_delta") + event(antStop, "message_stop"), true),
    expected,
  );
  // 补到 delta 之前只许 ping / content_block / message_delta，未知帧仍拒信。
  assert.equal(scan("messages", pendingStart + event({ type: "response.completed" }) + event(antDelta) + event(antStop), true), null);
  // partial snapshot 缺 output 只是暂缓，不是免校准：非法 input/cache 字段仍拒信。
  for (const usageShape of [
    { input_tokens: -1, cache_read_input_tokens: 3 },
    { input_tokens: 1.5 },
    { input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: "x" } } as unknown as Record<string, unknown>,
    {} as Record<string, unknown>,
  ]) {
    assert.equal(
      scan("messages", event({ type: "message_start", message: { ...anthropic, stop_reason: null, usage: usageShape } }, "message_start") + event(antDelta) + event(antStop), true),
      null,
      JSON.stringify(usageShape),
    );
  }
  // 缺 usage 对象与「pending 后无 delta 收尾」仍然 fail closed。
  assert.equal(
    scan("messages", event({ type: "message_start", message: { ...anthropic, stop_reason: null, usage: undefined } }, "message_start") + event(antDelta) + event(antStop), true),
    null,
  );
  assert.equal(scan("messages", pendingStart + event(antStop, "message_stop"), true), null);
  // 评审 #1061：pending start 已公布的 input/cache 是单调性基线，后续 delta 不得回退。
  for (const undercount of [
    { input_tokens: 0, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    { output_tokens: 4, cache_read_input_tokens: 0 },
    { output_tokens: 4, cache_creation_input_tokens: 1 },
  ]) {
    assert.equal(
      scan("messages", pendingStart + event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: undercount }, "message_delta") + event(antStop, "message_stop"), true),
      null,
      JSON.stringify(undercount),
    );
  }
  // 连续两个 message_start 依旧拒绝。
  assert.equal(scan("messages", pendingStart + pendingStart + event(antDelta) + event(antStop), true), null);
});

test("truncated SSE, malformed UTF8, mismatched events and bounded input fail closed", () => {
  assert.equal(scan("messages", antStream.slice(0, -2), true), null);
  assert.equal(scan("messages", "event: error\n\n" + antStream, true), null);
  assert.equal(scan("messages", event(antStart, "error") + event(antDelta) + event(antStop), true), null);
  const scanner = createRepairUsageScanner("chat/completions", true);
  scanner.push(Buffer.from([0xc3, 0x28])); scanner.push(chatStream);
  assert.equal(scanner.finish(), null);
  assert.equal(scan("chat/completions", "x".repeat(1_048_577), false, 65536), null);
  assert.equal(scan("chat/completions", `data: ${"x".repeat(1_048_577)}`, true, 65536), null);
});

test("SSE CRLF, UTF8 split boundaries and repeated finish preserve results", () => {
  const stream = event({ ...chatEnd, choices: [{ index: 0, delta: { content: "修正" }, finish_reason: "stop" }] }) + event(chatUsage) + event("[DONE]");
  assert.deepEqual(scan("chat/completions", stream.replaceAll("\n", "\r\n"), true, 1), scan("chat/completions", oa));
  const scanner = createRepairUsageScanner("chat/completions", true);
  scanner.push(chatStream);
  assert.deepEqual(scanner.finish(), scanner.finish());
  scanner.push("late");
  assert.equal(scanner.finish(), null);
});


test("Anthropic delta input/cache snapshots cannot be silently undercounted", () => {
  const revised = { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 8, cache_creation_input_tokens: 6 };
  const update = { ...antDelta, usage: revised };
  const nextOutput = { ...antDelta, usage: { output_tokens: 7 } };
  const stream = event(antStart) + event(update) + event(update) + event(nextOutput) + event(antStop);
  assert.deepEqual(scan("messages", stream, true), { input: 12, output: 7, total: 33, cacheRead: 8, cacheWrite: 6 });
  for (const [field, value] of [["input_tokens", 9], ["cache_read_input_tokens", 2], ["cache_creation_input_tokens", 1]]) {
    assert.equal(scan("messages", event(antStart) + event({ ...antDelta, usage: { output_tokens: 4, [field]: value } }) + event(antStop), true), null);
  }
  // Nested cache details are also validated rather than discarded.
  assert.equal(scan("messages", event(antStart) + event({ ...antDelta, usage: { output_tokens: 4, cache_creation: { ephemeral_5m_input_tokens: 9 } } }) + event(antStop), true), null);
  for (const field of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
    for (const invalid of [null, -1, 1.5, "5", Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(scan("messages", event(antStart) + event({ ...antDelta, usage: { output_tokens: 4, [field]: invalid } }) + event(antStop), true), null);
    }
  }
});

test("stream zero usage is known, and fractional usage is unknown across protocols", () => {
  const zero = { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 };
  const zeroChat = { ...chatUsage, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
  assert.deepEqual(scan("chat/completions", event(chatEnd) + event(zeroChat) + event(zeroChat) + event("[DONE]"), true), zero);
  const zeroResponse = { ...response, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
  assert.deepEqual(scan("responses", event({ type: "response.completed", response: zeroResponse }), true), zero);
  const zeroStart = { ...antStart, message: { ...antStart.message, usage: { input_tokens: 0, output_tokens: 0 } } };
  const zeroDelta = { ...antDelta, usage: { output_tokens: 0 } };
  assert.deepEqual(scan("messages", event(zeroStart) + event(zeroDelta) + event(zeroDelta) + event(antStop), true), zero);
  assert.equal(scan("chat/completions", event(chatEnd) + event({ ...zeroChat, usage: { ...zeroChat.usage, prompt_tokens: 0.5 } }) + event("[DONE]"), true), null);
  assert.equal(scan("responses", event({ type: "response.completed", response: { ...zeroResponse, usage: { ...zeroResponse.usage, output_tokens: 0.5 } } }), true), null);
});

test("#1082 conservative B requires final delta evidence and tolerates only absent usage", () => {
  const content = event({ type: "content_block_delta", delta: { type: "text_delta", text: "generated after initial usage" } });
  const noUsage = event({ type: "message_delta", delta: { stop_reason: "end_turn" } });
  for (const middle of ["", content, noUsage, content + noUsage]) {
    assert.equal(scan("messages", event(antStart) + middle + event(antStop), true), null);
  }
  const complete = event(antStart) + content + noUsage + event(antDelta) + noUsage + event(antStop);
  assert.deepEqual(scan("messages", complete, true), scan("messages", anthropic));
  for (const broken of [null, [], "secret-value", 7, {}, { input_tokens: 10 }]) {
    assert.equal(scan("messages", event(antStart) + event(antDelta) + event({ type: "message_delta", usage: broken }) + event(antStop), true), null);
  }
  assert.equal(scan("messages", event(antStart) + event(antDelta) + content + event(antStop), true), null,
    "content after final usage invalidates its finality");
  const pending = { ...antStart, message: { ...antStart.message, usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } };
  assert.equal(scan("messages", event(pending) + noUsage + event(antStop), true), null);
  assert.deepEqual(scan("messages", event(pending) + noUsage + event(antDelta) + event(antStop), true), scan("messages", anthropic));
});

test("#1082 diagnostics contain only fixed shapes, bounded counts and a non-content digest", () => {
  const diagnose = (stream: string, chunk: number) => {
    const scanner = createRepairUsageScanner("messages", true);
    const bytes = Buffer.from(stream);
    for (let i = 0; i < bytes.length; i += chunk) scanner.push(bytes.subarray(i, i + chunk));
    scanner.finish();
    assert.deepEqual(scanner.diagnostic(), scanner.diagnostic());
    return scanner.diagnostic();
  };
  const stream = (secret: string) => event(antStart) + event({ type: "content_block_delta",
    delta: { type: "text_delta", text: secret }, [secret]: { [secret]: secret } }) + event(antStop);
  const first = diagnose(stream("SECRET_A_BEARER_PRIVATE_KEY"), 1);
  const second = diagnose(stream("SECRET_B_BEARER_PRIVATE_KEY"), 16384);
  assert.equal(first.reason, "missing_final_usage");
  assert.equal(first.final_usage_seen, false);
  assert.equal(first.events.content_block_delta, 1);
  assert.deepEqual(first, second, "chunking, unknown keys and content values never enter the shape hash");
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 2048);
  assert.doesNotMatch(JSON.stringify(first), /SECRET_|PRIVATE_KEY|text_delta|generated/);
  const unknown = diagnose(event({ type: "SECRET_UNKNOWN_EVENT", SECRET_KEY: "SECRET_VALUE" }, "SECRET_UNKNOWN_EVENT"), 7);
  assert.equal(unknown.reason, "unknown_event");
  assert.equal(unknown.events.other, 1);
  assert.doesNotMatch(JSON.stringify(unknown), /SECRET/);
  const mismatch = diagnose(event(antStart, "message_delta"), 7);
  assert.equal(mismatch.reason, "event_mismatch");
  const long = diagnose(event(antStart) + event({ type: "ping" }).repeat(4000) + event(antStop), 65536);
  assert.equal(long.events.ping, 4000);
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= 2048);
});

test("#2199 只接受当前推理模型明确不存在的 404，不从路径或权限错误推断下线", () => {
  const model = "group/sample";
  const missing = `this magpie doesn't serve "${model}" now; pick a model it does`;
  const detect = (status: number, body: string, path = "/v1/responses") => {
    const scanner = createRepairUsageScanner(path, false, model);
    for (const char of body) scanner.push(char);
    scanner.finish();
    assert.doesNotMatch(JSON.stringify(scanner.diagnostic()), /magpie|group\/sample/);
    return scanner.modelNotFound(status);
  };
  const envelope = (error: object) => JSON.stringify({ error });
  for (const body of [missing, envelope({ message: missing }), envelope({ code: "model_not_found" }),
    envelope({ code: "model_not_found", message: `Model not found: ${model}` }),
    envelope({ type: "not_found_error", message: `model: ${model}` })]) {
    assert.equal(detect(404, body), true);
    for (const status of [200, 401, 403, 429, 500]) assert.equal(detect(status, body), false);
    assert.equal(detect(404, body, "/v1/models"), false);
  }
  for (const body of ["Not Found", "<html>404</html>", envelope({ type: "not_found_error", message: "Unknown endpoint" }),
    envelope({ message: missing.replace(model, "group/other") }), envelope({ code: "model_not_found", model: "other" }),
    envelope({ code: "model_not_found", model_id: "other" }), envelope({ code: "model_not_found", message: { reason: "auth" } }),
    envelope({ code: "model_not_found", message: `The model ${model} does not exist or you do not have access to it.` }),
    envelope({ type: "permission_error", message: missing }), envelope({ message: "model unavailable" }),
    envelope({ code: "model_not_found" }).slice(0, -1), JSON.stringify({ text: missing })]) {
    assert.equal(detect(404, body), false, body);
  }
});

test("#1665 queue hints require the first structured error and a matching gateway status", () => {
  const queue = { type: "WaitingInLine", code: "406", message: "synthetic-private" };
  for (const [body, status, sse, expected] of [
    [JSON.stringify({ error: queue }), 406, false, true],
    [event({ error: { ...queue, code: 429 } }), 429, true, true],
    [JSON.stringify({ error: { ...queue, type: "NotAcceptable" } }), 406, false, false],
    [JSON.stringify({ error: { message: "WaitingInLine", code: 406 } }), 406, false, false],
    [JSON.stringify({ error: queue }), 429, false, false],
    [JSON.stringify({ error: queue }), 200, false, false],
    [JSON.stringify({ error: queue }).slice(0, -1), 406, false, false],
    [event({ type: "response.created" }) + event({ error: queue }), 406, true, false],
  ] as const) {
    const scanner = createRepairUsageScanner("/v1/responses", sse);
    for (const char of body) scanner.push(char);
    assert.equal(scanner.queueReported(status), false);
    assert.equal(scanner.finish(), null);
    assert.equal(scanner.queueReported(status), expected);
    assert.doesNotMatch(JSON.stringify(scanner.diagnostic()), /synthetic-private|WaitingInLine/);
  }
});
