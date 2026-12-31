import assert from "node:assert/strict";
import test from "node:test";
import { DonePayload, OPENUI_REPORT_MAX_BYTES, validateOpenUIReportSource } from "@deepsonar/shared-types";
import { NUL_REPLACEMENT, findPayloadNul, fitPostgresText, payloadNulPolicy, scrubPostgresJson, storedEvent } from "./pg-text-safety.js";

test("scrubPostgresJson 只替换 U+0000，保留换行、制表符与对象键", () => {
  const scrubbed = scrubPostgresJson({ message: "a\u0000b\nc\td", percent: 30, nested: "\u0000", ["k\u0000"]: 1 });
  assert.deepEqual(scrubbed, {
    message: `a${NUL_REPLACEMENT}b\nc\td`,
    percent: 30,
    nested: NUL_REPLACEMENT,
    ["k\u0000"]: 1,
  });
  assert.doesNotMatch(scrubbed.message, /\u0000/u);
});

test("scrubPostgresJson 深度清洗数组与嵌套值，不修改入参", () => {
  const input = { title: "x\u0000y", items: [{ body: "\u0000start" }, "plain"], keep: null };
  const scrubbed = scrubPostgresJson(input);
  assert.deepEqual(scrubbed, {
    title: `x${NUL_REPLACEMENT}y`,
    items: [{ body: `${NUL_REPLACEMENT}start` }, "plain"],
    keep: null,
  });
  assert.equal(input.title, "x\u0000y", "the accepted payload object must stay untouched for digest verification");
});

test("scrubPostgresJson 保持非普通对象（日期/类实例）引用不变", () => {
  const at = new Date("2026-11-11T00:00:00.000Z");
  const scrubbed = scrubPostgresJson({ at, flag: true, count: 2 });
  assert.equal(scrubbed.at, at);
  assert.deepEqual(scrubbed, { at, flag: true, count: 2 });
});

test("payloadNulPolicy 拒绝对象键里的 U+0000，避免替换后键碰撞丢字段", () => {
  const colliding = { raw: { ["a\u0000b"]: 1, ["a\\0b"]: 2 } };
  const found = payloadNulPolicy("finding", colliding);
  assert.deepEqual(found, { kind: "key", path: "payload.raw.<nul-key>" });
  assert.deepEqual(payloadNulPolicy("progress", { nested: [{ "\u0000": true }] })?.kind, "key");
  assert.equal(payloadNulPolicy("finding", { raw: { "a\\0b": 2 } }), null, "literal backslash-zero keys are untouched");
});

test("payloadNulPolicy 只在 plan 这类身份敏感载荷上拒绝字符串值", () => {
  assert.deepEqual(payloadNulPolicy("plan", { revision: { rationale: "why\u0000now" } }), {
    kind: "value",
    path: "payload.revision.rationale",
  });
  assert.equal(payloadNulPolicy("progress", { message: "chunk\u0000with nul" }), null, "ordinary text keeps flowing and is scrubbed at storage");
  assert.equal(payloadNulPolicy("plan", { revision: { rationale: "literal \\0 only" } }), null);
});

test("#2054 仅对数组内扩写超限的字段使用单字节标记，保留字面反斜线和其余字段", () => {
  const description = `${"字".repeat(1996)}\\0\u0000尾`;
  const prompt = "请核对样本\u0000中的字段，逐条比对输入和输出记录，说明是否有内容缺失。";
  const intent = { from: [], role: "review", description, prompt };
  const payload = { intents: [intent] };
  const stored = storedEvent({ type: "hub_decision", payload });
  assert.equal(stored.payload.intents[0].description, `${"字".repeat(1996)}\\0?尾`);
  assert.equal(stored.payload.intents[0].prompt, prompt.replace("\u0000", "\\0"));
  assert.equal(intent.description, description);
  assert.equal(intent.prompt, prompt);
});

test("findPayloadNul 报告数组下标路径", () => {
  assert.deepEqual(findPayloadNul({ list: ["ok", "bad\u0000"] }, true), { kind: "value", path: "payload.list[1]" });
  assert.equal(findPayloadNul({ list: ["ok", "bad\u0000"] }, false), null);
});

test("#2152 storedEvent 对贴近 OPENUI_REPORT_MAX_BYTES 且含 U+0000 的 done.openui 使用等宽问号回退", () => {
  const prefix = 'root = ReportDocument("';
  const suffix = '\\0\u0000尾", "v1", "low", "summary", [m])\nm = MetricGrid([{label: "数量", value: "1", tone: "danger"}])';
  const fillerLen = OPENUI_REPORT_MAX_BYTES - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
  const openui = `${prefix}${"a".repeat(fillerLen)}${suffix}`;
  assert.equal(Buffer.byteLength(openui, "utf8"), OPENUI_REPORT_MAX_BYTES);
  const event = {
    v: 1 as const,
    event_id: "33333333-3333-4333-8333-333333333333",
    type: "done" as const,
    payload: { summary: "报告已完成，结果已核对\u0000", openui },
  };
  const stored = storedEvent(event);
  const expectedOpenUI = openui.replace("\u0000", "?");
  assert.equal(stored.payload.openui, expectedOpenUI);
  assert.equal(Buffer.byteLength(stored.payload.openui, "utf8"), OPENUI_REPORT_MAX_BYTES);
  assert.doesNotMatch(stored.payload.openui, /\u0000/u);
  assert.equal(stored.payload.summary, "报告已完成，结果已核对\\0", "其他字段保留字面 \\0 转义");
  assert.equal(event.payload.openui, openui, "不修改原始输入");
  assert.equal(DonePayload.safeParse(stored.payload).success, true);
  assert.equal(validateOpenUIReportSource(stored.payload.openui).ok, true);
});

test("#2152 fitPostgresText 默认写入字面 \\0，贴近上限时改用等宽问号并保留字面反斜线", () => {
  assert.equal(fitPostgresText("plain text", 500), "plain text");
  assert.equal(fitPostgresText("a\u0000b", 500), "a\\0b");
  const nearLimit = `${"x".repeat(496)}\\0\u0000尾`;
  assert.equal(nearLimit.length, 500);
  assert.equal(fitPostgresText(nearLimit, 500), `${"x".repeat(496)}\\0?尾`);
  assert.equal(fitPostgresText(nearLimit, 500).length, 500);
});
