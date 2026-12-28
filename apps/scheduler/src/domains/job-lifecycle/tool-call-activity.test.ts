import assert from "node:assert/strict";
import test from "node:test";
import { createToolCallActivityRecorder } from "./tool-call-activity.js";

function fixture() {
  const queries: string[] = [];
  const events: string[] = [];
  const db = ((strings: TemplateStringsArray) => {
    queries.push(strings.join("?"));
    return Promise.resolve([]);
  }) as unknown as Parameters<typeof createToolCallActivityRecorder>[0]["db"];
  (db as unknown as { json: (value: unknown) => unknown }).json = (value: unknown) => value;
  const record = createToolCallActivityRecorder({
    db, jobId: "job-1", emit: (_type, payload) => { events.push(payload.message); return Promise.resolve(true); },
    scrub: (name) => name,
  });
  return { record, queries, events };
}

test("#1304 started 与对应的 completed 成对投递，不因 20s 节流被吞", () => {
  const { record, events } = fixture();
  record("started", "bash", "call-1");
  record("completed", "bash", "call-1");
  assert.equal(events.length, 2, "短工具的 completed 必须投递");
  assert.match(events[0]!, /tool\.call\.started/);
  assert.match(events[1]!, /tool\.call\.completed/);
});

test("#1304 同一 callId 的重复事件只投递一次", () => {
  const { record, events } = fixture();
  record("started", "bash", "call-1");
  record("started", "bash", "call-1");
  assert.equal(events.length, 1, "重复 started 被去重");
});

test("#1304 两相都写 payload，供 Reaper 读取权威信号", () => {
  const { record, queries } = fixture();
  record("started", "bash", "call-1");
  record("completed", "bash", "call-1");
  assert.equal(queries.length, 2, "started 与 completed 各写一次 runtime_activity");
  assert.match(queries[0]!, /payload_json/);
});

test("#1304 started 之后的无关 completed 仍受 20s 节流约束", () => {
  const { record, events } = fixture();
  record("started", "bash", "call-1");
  record("completed", "bash", "call-1");
  record("completed", "grep", "call-2");
  assert.equal(events.length, 2, "未配对的 completed 仍按节流丢弃，避免实时流噪声");
});

test("#1304 238 对密集短调用的 completed 记录器全部发出，不复现 238/0", () => {
  const { record, events, queries } = fixture();
  const total = 238;
  for (let i = 0; i < total; i += 1) {
    const callId = `call-${i}`;
    record("started", "bash", callId);
    record("completed", "bash", callId);
  }
  const started = events.filter((message) => message.includes("tool.call.started")).length;
  const completed = events.filter((message) => message.includes("tool.call.completed")).length;
  assert.equal(started, total, "每对调用都要有 started");
  assert.equal(completed, total,
    "现场 238 started / 0 completed 的反例不得复现：completed 不能被节流吞掉（本用例只证明记录器发出）");
  assert.equal(queries.length, total * 2, "两相各写一次 runtime_activity");
});

test("#1951 persist_runtime_activity retries transient 40P01 conflict", async (t) => {
  t.mock.method(console, "warn", () => {});
  let calls = 0;
  const db = ((_strings: TemplateStringsArray) => {
    calls += 1;
    if (calls < 3) return Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
    return Promise.resolve([]);
  }) as unknown as Parameters<typeof createToolCallActivityRecorder>[0]["db"];
  (db as unknown as { json: (value: unknown) => unknown }).json = (value: unknown) => value;
  const record = createToolCallActivityRecorder({
    db, jobId: "job-1951", emit: () => Promise.resolve(true), scrub: (name) => name,
  });
  record("started", "bash", "call-1951");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(calls, 3, "瞬态 40P01 必须在有界重试后成功落库");
});
