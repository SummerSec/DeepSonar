import assert from "node:assert/strict";
import test from "node:test";
import { classifyDispatcherFailure, formatDispatcherFailureMessage } from "./dispatcher.js";
import { EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE, EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON, isPgInputErrorMessage, pgInputRejection } from "./pg-input-error.js";
import { CREDENTIAL_IN_BUSINESS_DATA_REASON } from "./credential-refusal.js";
import { CONTEXT_WINDOW_EXCEEDED_REASON } from "./context-window-exceeded.js";
import { PI_STREAM_TRUNCATED_REASON } from "./pi-stream-truncation.js";

test("22P05 输入拒绝分类为稳定 reason 且不回显数据库原文", () => {
  const incident = new Error(
    "agent 运行失败: agent CLI 退出码 1: unsupported Unicode escape sequence (22P05; \u0000 cannot be converted to text.)",
  );
  const classified = classifyDispatcherFailure(incident);
  assert.equal(classified.reason, EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON);
  assert.equal(classified.message, EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE);
  assert.match(classified.message, /^event_payload_control_characters: /u);
  assert.doesNotMatch(classified.message, /cannot be converted to text|unsupported Unicode escape/u);
  assert.doesNotMatch(classified.message, /\u0000/u);
});

test("裸 22P05 代码与嵌套错误体同样分类", () => {
  assert.equal(
    classifyDispatcherFailure(new Error("insert into events failed (22P05)")).reason,
    EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON,
  );
  const nested = Object.assign(new Error("event ingestion failed"), {
    error: { message: "unsupported Unicode escape sequence: \u0000 cannot be converted to text." },
  });
  assert.equal(classifyDispatcherFailure(nested).reason, EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON);
});

test("#2054 TEXT 拒绝 NUL 时，错误码、原文和嵌套异常都只返回稳定原因", () => {
  const pgMessage = 'invalid byte sequence for encoding "UTF8": 0x00';
  for (const error of [
    new Error(pgMessage),
    new Error("22021"),
    new Error("写入失败 (22021)"),
    new Error("SQLSTATE 22021: 数据库内部详情"),
    Object.assign(new Error("数据库内部详情"), { code: "22021" }),
    Object.assign(new Error("写入失败", { cause: { code: "22021", detail: "数据库内部详情" } }), { code: "PLATFORM_HANDLER_FAILED" }),
    Object.assign(new Error(`写入失败：${pgMessage}`), { code: "PLATFORM_HANDLER_FAILED" }),
  ]) {
    assert.equal(formatDispatcherFailureMessage(error), EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE);
    assert.deepEqual(classifyDispatcherFailure(error), {
      reason: EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON,
      message: EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE,
    });
  }
});

test("#2054 控制面将残余的 PG 写入错误转为可修正拒绝，转交调度器时保留分类", () => {
  for (const error of [
    { code: "22021", message: "数据库内部详情" },
    { code: "22P05", detail: "数据库内部详情" },
    new Error('invalid byte sequence for encoding "UTF8": 0x00'),
  ]) {
    const rejection = pgInputRejection(error);
    assert.ok(rejection?.retryable);
    assert.equal(rejection.code, "invalid_payload");
    assert.equal(rejection.path, "payload");
    assert.equal(rejection.message, `[invalid_payload] ${EVENT_PAYLOAD_CONTROL_CHARACTERS_MESSAGE}`);
    assert.equal(classifyDispatcherFailure(rejection).reason, EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON);
  }
  assert.equal(pgInputRejection({ code: "23505" }), undefined);
});

test("#2054 已知失败分类优先于文本或嵌套字段中的 PostgreSQL 错误", () => {
  for (const marker of ["SQLSTATE 22021", "22P05"]) {
    const credential = new Error(`error: 400: Job credential in body (${marker})`);
    assert.equal(classifyDispatcherFailure(credential).reason, CREDENTIAL_IN_BUSINESS_DATA_REASON);
    const wrappedCredential = new Error('API Error: 400 {"error":{"type":"credential_in_business_data"}}', { cause: new Error(marker) });
    assert.equal(classifyDispatcherFailure(wrappedCredential).reason, CREDENTIAL_IN_BUSINESS_DATA_REASON);
    const blocked = Object.assign(new Error(`平台阻塞 ${marker}`), { code: "PLATFORM_COMPLETION_BLOCKED" });
    assert.equal(classifyDispatcherFailure(blocked).reason, "platform_completion_blocked");
    const context = new Error(`Prompt is too long: context window exceeded ${marker}`);
    assert.equal(classifyDispatcherFailure(context).reason, CONTEXT_WINDOW_EXCEEDED_REASON);
    const stream = new Error("Pi stream truncated before message_stop", { cause: new Error(marker) });
    assert.equal(classifyDispatcherFailure(stream).reason, PI_STREAM_TRUNCATED_REASON);
    for (const error of [credential, wrappedCredential, blocked, context, stream]) {
      assert.doesNotMatch(formatDispatcherFailureMessage(error), /22P05|22021|event_payload_control_characters/);
    }
  }
});

test("#2054 非 NUL 字节、端口号和耗时不得穿透平台错误分类", () => {
  const invalidUtf8 = { code: "22021", message: 'invalid byte sequence for encoding "UTF8": 0xff' };
  for (const error of [
    invalidUtf8,
    new Error("连接端口 (22021) 超时"),
    new Error("22021 ms elapsed"),
    new Error('SQLSTATE 22021: invalid byte sequence for encoding "UTF8": 0xc0 0x80'),
  ]) {
    assert.equal(isPgInputErrorMessage(error), false);
    assert.equal(pgInputRejection(error), undefined);
    assert.equal(classifyDispatcherFailure(error).reason, "exception");
    const handler = Object.assign(new Error(error.message, { cause: error }), { code: "PLATFORM_HANDLER_FAILED" });
    assert.equal(classifyDispatcherFailure(handler).reason, "platform_handler_failed");
  }
});

test("#2054 有界遍历 cause 和 error，拒绝循环引用且保留真实输入拒绝", () => {
  const wrapped = new Error("回调失败", { cause: { error: { cause: { code: "22021" } } } });
  assert.equal(pgInputRejection(wrapped)?.code, "invalid_payload");
  assert.equal(classifyDispatcherFailure(wrapped).reason, EVENT_PAYLOAD_CONTROL_CHARACTERS_REASON);
  const cyclic: { cause?: unknown; error?: unknown } = {};
  cyclic.cause = cyclic;
  assert.equal(isPgInputErrorMessage(cyclic), false);
  cyclic.error = wrapped;
  assert.equal(isPgInputErrorMessage(cyclic), true);
  let deep: unknown = { code: "22P05" };
  for (let i = 0; i < 100; i++) deep = { cause: deep };
  assert.equal(isPgInputErrorMessage(deep), false);
});

test("无关错误保持既有分类", () => {
  assert.equal(classifyDispatcherFailure(new Error("连接端口 22021 超时")).reason, "exception");
  assert.equal(classifyDispatcherFailure(new Error('invalid byte sequence for encoding "UTF8": 0xff')).reason, "exception");
  assert.equal(classifyDispatcherFailure(new Error("agent CLI 退出码 1: 500 upstream error")).reason, "exception");
  assert.equal(
    classifyDispatcherFailure(new Error("Pi message ended: error: 400: Job credential in body")).reason,
    CREDENTIAL_IN_BUSINESS_DATA_REASON,
  );
  assert.equal(
    classifyDispatcherFailure(new Error("Prompt is too long: context window exceeded")).reason,
    CONTEXT_WINDOW_EXCEEDED_REASON,
  );
  assert.equal(classifyDispatcherFailure(new Error("Pi stream truncated before message_stop")).reason, PI_STREAM_TRUNCATED_REASON);
});