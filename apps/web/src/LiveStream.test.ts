import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { classifyWsTicketFailure, describeProcessStreamPage, describeStartingJobStatus, filterStreamBlocks, isStartingJobStatus, recordsToStreamBlocks, reduceStreamItem, redactToolValue, streamItemKey, StreamView, type StreamItem } from "./LiveStream.js";
import { ApiRequestError } from "./login-error.js";
import {
  computeToolStepDurationMs,
  formatPiToolHeadline,
  formatToolDuration,
  prettyFormatToolText,
  resolveToolStepStatus,
  splitToolDetails,
  ToolTraceGroupCard,
} from "./components/interactions/StreamTraceBlocks.js";

const item = (attempt_id: string, seq: number, delta: string): StreamItem => ({
  attempt_id,
  seq,
  at: seq,
  type: "text.delta",
  delta,
});

test("stream keys include attempt identity when sequence numbers restart", () => {
  const first = item("attempt-a", 1, "a");
  const retry = item("attempt-b", 1, "b");
  assert.notEqual(streamItemKey(first), streamItemKey(retry));
  const blocks = reduceStreamItem(reduceStreamItem([], first), retry);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks.map((block) => block.key), ["attempt-a:1", "attempt-b:1"]);
});

test("archived records retain tool input and bounded completion details", () => {
  const blocks = recordsToStreamBlocks([
    { type: "tool.call.started", attempt_id: "a", seq: 1, toolName: "Bash", action: "cat /workspace/app.ts", input: { command: "cat /workspace/app.ts", token: "secret" } },
    { type: "tool.call.completed", attempt_id: "a", seq: 2, toolName: "Bash", result: "found output", exit: 0 },
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "tool");
  if (blocks[0]?.kind !== "tool") return;
  assert.match(blocks[0].input ?? "", /REDACTED/);
  assert.equal(blocks[0].result, "found output");
  assert.equal(blocks[0].exit, 0);
  assert.equal(blocks[0].done, true);
});

test("live and archived reasoning stays distinct from answer text and empty deltas are ignored", () => {
  const live = reduceStreamItem([], { type: "reasoning.delta", seq: 1, at: 1, delta: "先判断" });
  const withAnswer = reduceStreamItem(live, { type: "text.delta", seq: 2, at: 2, delta: "答案" });
  assert.equal(withAnswer.length, 2);
  assert.equal(withAnswer[0]?.kind, "text");
  assert.equal(withAnswer[0]?.kind === "text" ? withAnswer[0].reasoning : false, true);
  assert.equal(filterStreamBlocks(withAnswer, "reasoning", "").length, 1);
  assert.equal(filterStreamBlocks(withAnswer, "text", "").length, 1);
  assert.equal(filterStreamBlocks(withAnswer, "reasoning", "答案").length, 0);
  assert.deepEqual(reduceStreamItem(withAnswer, { type: "reasoning.delta", seq: 3, at: 3 }), withAnswer);

  const archived = recordsToStreamBlocks([
    { type: "reasoning.delta", seq: 1, delta: "归档思考" },
    { type: "text.delta", seq: 2, delta: "归档回答" },
  ]);
  assert.equal(filterStreamBlocks(archived, "reasoning", "").length, 1);
  assert.equal(filterStreamBlocks(archived, "text", "").length, 1);
});

test("tool search includes input, result, error, and exit fields", () => {
  const blocks = recordsToStreamBlocks([
    { type: "tool.call.started", seq: 1, toolName: "Bash", action: "run", input: { path: "/workspace/needle.ts" } },
    { type: "tool.call.completed", seq: 2, result: "stdout needle", error: "stderr warning", exit: 7 },
  ]);
  assert.equal(filterStreamBlocks(blocks, "all", "needle").length, 1);
  assert.equal(filterStreamBlocks(blocks, "all", "warning").length, 1);
  assert.equal(filterStreamBlocks(blocks, "all", "7").length, 1);
});

test("process stream notices report unavailable and unpersisted windows", () => {
  assert.equal(
    describeProcessStreamPage({ visibility: "unavailable" }),
    "本副本看不到已确认的过程证据（未共享 BLOB_DIR，或 Job 在其他 Scheduler）",
  );
  assert.equal(describeProcessStreamPage({ unpersisted: true }), "仍有未落盘窗口，不保证零丢失");
  assert.equal(describeProcessStreamPage({}), null);
});

test("live reconnect catch-up and 4409 archive handoff stay on evidence HTTP", () => {
  const source = readFileSync(new URL("./LiveStream.tsx", import.meta.url), "utf8");
  assert.match(source, /api\.jobStreamPage\(jobId/);
  assert.match(source, /event\.code === 4409/);
  assert.match(source, /event\.code === 4415/);
  assert.match(source, /visibility === "unavailable"/);
  assert.match(source, /4415/);
  assert.match(source, /jobStreamPage\(jobId, \{ after: cursor, limit: 50 \}\)/);
  assert.match(source, /describeProcessStreamPage/);
});

test("live stream pages only read canonical items", () => {
  const source = readFileSync(new URL("./LiveStream.tsx", import.meta.url), "utf8");
  const api = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /page\.events|StreamPage\)\.events/);
  assert.doesNotMatch(api, /events\?: Array<Record<string, unknown>>/);
  assert.doesNotMatch(api, /jobStream:/);
});

test("display redaction removes secret-like keys and bearer values", () => {
  const value = redactToolValue({
    api_key: "top-secret",
    command: "curl -H 'Authorization: Bearer abc123' -H x-token:deepsonar_prod_12345678_abcdefghijklmnop",
  });
  assert.deepEqual(value, {
    api_key: "[REDACTED]",
    command: "curl -H 'Authorization: Bearer [REDACTED]' -H x-token:[REDACTED]",
  });
});

test("duplicate tool.call.started frames with the same callId coalesce and close on a single completion", () => {
  const blocks = recordsToStreamBlocks([
    { type: "tool.call.started", attempt_id: "att-1", seq: 1, callId: "call-dup", toolName: "bash", input: { command: "ls" } },
    { type: "tool.call.started", attempt_id: "att-1", seq: 2, callId: "call-dup", toolName: "bash", action: "ls", input: { command: "ls" } },
    { type: "tool.call.completed", attempt_id: "att-1", seq: 3, callId: "call-dup", toolName: "bash", result: "ok", exit: 0 },
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "tool");
  if (blocks[0]?.kind !== "tool") return;
  assert.equal(blocks[0].done, true);
  assert.equal(blocks[0].action, "ls");
  assert.equal(blocks[0].result, "ok");
  assert.equal(blocks[0].exit, 0);
});

test("terminal run events settle unclosed tool calls as incomplete instead of spinning forever", () => {
  const blocks = recordsToStreamBlocks([
    { type: "tool.call.started", attempt_id: "att-1", seq: 1, callId: "call-open", toolName: "bash", action: "sleep 60" },
    { type: "run.settled", attempt_id: "att-1", seq: 2 },
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "tool");
  if (blocks[0]?.kind !== "tool") return;
  assert.equal(blocks[0].done, false);
  assert.equal(blocks[0].endedWithoutResult, true);
  assert.equal(resolveToolStepStatus(blocks[0]), "incomplete");

  const endedHtml = renderToStaticMarkup(createElement(ToolTraceGroupCard, {
    steps: [blocks[0]],
    expandedStepKeys: new Set<string>(),
    onToggleStep: () => {},
    runEnded: true,
    hasMore: false,
  }));
  assert.doesNotMatch(endedHtml, /工具调用进行中|animate-spin/);
  assert.match(endedHtml, /未收到结束回执/);

  const paginatedHtml = renderToStaticMarkup(createElement(ToolTraceGroupCard, {
    steps: [{ kind: "tool", key: "att-2:1", callId: "c2", name: "bash", action: "rg", done: false }],
    expandedStepKeys: new Set<string>(),
    onToggleStep: () => {},
    runEnded: true,
    hasMore: true,
  }));
  assert.doesNotMatch(paginatedHtml, /工具调用进行中|animate-spin/);
  assert.match(paginatedHtml, /待加载后续页/);
});

test("Pi conversation stream renders live tool progress, human messages with honest delivery status, and broadcast cards", () => {
  const blocks = recordsToStreamBlocks([
    { type: "message.user", attempt_id: "att-1", seq: 1, source: "human", sender: "人工", messageId: "m-1", text: "请重点看鉴权绕过（凭据=[REDACTED]）" },
    { type: "tool.call.started", attempt_id: "att-1", seq: 2, callId: "c-bash", toolName: "bash", action: "bash rg -n auth", input: { command: "rg -n auth" } },
    { type: "tool.call.progress", attempt_id: "att-1", seq: 3, callId: "c-bash", toolName: "bash", content: "src/auth.ts:12: bypass" },
    { type: "message.user", attempt_id: "att-1", seq: 4, source: "broadcast", sender: "recon", title: "新发现接口", text: "{\"path\":\"/admin\"}" },
  ]);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[1]?.kind, "tool");
  if (blocks[1]?.kind !== "tool") return;
  assert.equal(blocks[1].partialOutput, "src/auth.ts:12: bypass");
  assert.equal(formatPiToolHeadline(blocks[1]), "$ rg -n auth");
  assert.equal(filterStreamBlocks(blocks, "user", "").length, 2);

  const html = renderToStaticMarkup(createElement(StreamView, {
    blocks,
    live: true,
    connected: true,
    agentLabel: "pi · audit",
    modelLabel: "claude-sonnet",
    humanMessages: [{
      id: "m-1",
      canvas_id: "c-1",
      human_node_id: "hn-1",
      target_kind: "job",
      target_node_id: "n-1",
      target_job_id: "j-1",
      body: "请重点看鉴权绕过",
      status: "injected",
      planned_at: "2026-12-14T10:00:00.000Z",
      delivered_at: "2026-12-14T10:00:01.000Z",
      acknowledged_at: null,
      ack_summary: null,
      error: null,
      attachments: [],
    }],
  }));
  assert.match(html, /\$ rg -n auth/);
  assert.match(html, /src\/auth\.ts:12: bypass/);
  assert.match(html, /请重点看鉴权绕过/);
  assert.match(html, /\[REDACTED\]/);
  assert.match(html, /已注入会话，等待 Agent 确认/);
  assert.match(html, /协同广播 · recon/);
  assert.match(html, /pi · audit/);
});

test("starting job statuses never misclassify 409 JOB_NOT_RUNNING as runEnded", () => {
  assert.equal(isStartingJobStatus("pending"), true);
  assert.equal(isStartingJobStatus("claimed"), true);
  assert.equal(isStartingJobStatus("provisioning"), true);
  assert.equal(isStartingJobStatus("running"), false);
  assert.equal(isStartingJobStatus("succeeded"), false);

  const pendingErr = new ApiRequestError({
    method: "POST",
    path: "/auth/ws-ticket",
    status: 409,
    errorCode: "JOB_NOT_RUNNING",
    serverMessage: "job is not running",
    jobStatus: "pending",
  });
  const pendingResult = classifyWsTicketFailure(pendingErr);
  assert.equal(pendingResult.runEnded, false);
  assert.equal(pendingResult.retryable, true);
  assert.match(pendingResult.statusText, /等待调度认领/);

  const pausedPending = classifyWsTicketFailure(pendingErr, { canvasPaused: true });
  assert.equal(pausedPending.runEnded, false);
  assert.equal(pausedPending.retryable, true);
  assert.match(pausedPending.statusText, /任务处于暂停状态/);
  assert.doesNotMatch(pausedPending.statusText, /恢复执行后将自动启动/);

  const provisioningResult = classifyWsTicketFailure(new Error("JOB_NOT_RUNNING"), { jobStatus: "provisioning" });
  assert.equal(provisioningResult.runEnded, false);
  assert.equal(provisioningResult.retryable, true);
  assert.match(provisioningResult.statusText, /准备沙箱/);

  const terminalErr = new ApiRequestError({
    method: "POST",
    path: "/auth/ws-ticket",
    status: 409,
    errorCode: "JOB_NOT_RUNNING",
    serverMessage: "job is not running",
    jobStatus: "succeeded",
  });
  const terminalResult = classifyWsTicketFailure(terminalErr);
  assert.equal(terminalResult.runEnded, true);
  assert.equal(terminalResult.retryable, false);
  assert.match(terminalResult.statusText, /Job 已结束/);

  const startingHtml = renderToStaticMarkup(createElement(StreamView, {
    blocks: [],
    live: true,
    connected: false,
    runEnded: false,
    pendingStatusLabel: describeStartingJobStatus("provisioning"),
    emptyHint: describeStartingJobStatus("provisioning") ?? undefined,
  }));
  assert.match(startingHtml, /启动中/);
  assert.match(startingHtml, /准备沙箱/);
  assert.doesNotMatch(startingHtml, /会话已结束|连接重连中/);
});

test("tool trace computes honest durations and splits structured input/result/error sections", () => {
  assert.equal(formatToolDuration(420), "420ms");
  assert.equal(formatToolDuration(2350), "2.4s");
  assert.equal(formatToolDuration(75_000), "1m 15s");
  assert.equal(formatToolDuration(null), null);

  const blocks = recordsToStreamBlocks([
    { type: "tool.call.started", attempt_id: "att-3", seq: 1, at: 1_760_000_000_000, callId: "c-1", toolName: "bash", action: "curl /health", input: { url: "https://example.com/health" } },
    { type: "tool.call.completed", attempt_id: "att-3", seq: 2, at: 1_760_000_002_400, callId: "c-1", toolName: "bash", result: "{\"ok\":true}", exit: 0 },
  ]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "tool");
  if (blocks[0]?.kind !== "tool") return;
  assert.equal(computeToolStepDurationMs(blocks[0], "succeeded", 1_760_000_010_000), 2400);
  const sections = splitToolDetails(blocks[0]);
  assert.deepEqual(sections.map((s) => s.label), ["输入参数", "执行结果"]);
  assert.match(prettyFormatToolText("{\"ok\":true}"), /"ok": true/);

  const html = renderToStaticMarkup(createElement(ToolTraceGroupCard, {
    steps: [blocks[0]],
    expandedStepKeys: new Set([blocks[0].key]),
    onToggleStep: () => {},
    runEnded: true,
    hasMore: false,
  }));
  assert.match(html, /2\.4s/);
  assert.match(html, /输入参数/);
  assert.match(html, /执行结果/);
});
