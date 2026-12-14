import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { config } from "./config.js";
import {
  JobEvidenceWriter,
  clearJobEvidenceSecrets,
  clearJobEvidenceWritersForTests,
  inspectProcessStreamWriter,
  readNormalizedStreamPage,
  redactJobEvidenceValue,
  registerJobEvidenceSecrets,
} from "./evidence.js";
import { encodeCursor } from "./pagination.js";
import {
  mergeCatchupAndPending,
  processStreamItemKey,
  subscribeThenCatchUp,
} from "./process-stream-live.js";
import {
  WsSendQueue,
  type WsSendSocket,
} from "./ws-send-queue.js";
import {
  STREAM_SUBSCRIBER_QUEUE_MAX,
  clearStreamForTests,
  publishStream,
  streamBuffer,
  streamCursor,
  subscribeStream,
  type StreamItem,
} from "./stream-bus.js";
import {
  buildInjectedMessageEvent,
  buildToolProgressStreamFrame,
  buildUserMessageStreamFrame,
  projectSafeNormalizedStreamFrame,
} from "./process-stream-events.js";
import {
  PROCESS_STREAM_TOPOLOGY_CONCLUSIONS,
  STREAM_WS_UNAVAILABLE_CODE,
  STREAM_WS_UNAVAILABLE_REASON,
  shouldCloseStreamWsForVisibility,
  processStreamTopologyConclusion,
} from "./process-stream-policy.js";

const JOB_A = "00000000-0000-0000-0000-000000000388";
const JOB_B = "00000000-0000-0000-0000-000000000389";
const JOB_C = "00000000-0000-0000-0000-000000000390";
const JOB_D = "00000000-0000-0000-0000-000000000391";
const JOB_E = "00000000-0000-0000-0000-000000000392";
const JOB_F = "00000000-0000-0000-0000-000000000393";

async function wipe(jobId: string): Promise<void> {
  clearStreamForTests();
  clearJobEvidenceWritersForTests();
  await rm(path.join(config.storage.blobDir, "jobs", jobId), { recursive: true, force: true });
}

test("restart: bus eviction still catch-up from confirmed evidence", async () => {
  await wipe(JOB_A);
  const writer = new JobEvidenceWriter(JOB_A, "test", "attempt-restart");
  const seq = await writer.appendNormalized({ type: "text.delta", delta: "persisted" });
  publishStream(JOB_A, { type: "text.delta", delta: "persisted" }, writer.attemptId, seq);
  assert.equal(streamBuffer(JOB_A).length, 1);
  clearStreamForTests();
  assert.equal(streamBuffer(JOB_A).length, 0);

  const page = await readNormalizedStreamPage(JOB_A, { expectLocal: true, live: true });
  assert.equal(page.source, "evidence");
  assert.equal(page.visibility, "local");
  assert.equal(page.unpersisted, undefined);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.seq, 1);

  const opened = await subscribeThenCatchUp(JOB_A, { expectLocal: true, live: true, limit: 50 });
  assert.equal(opened.snapshot.items.length, 1);
  assert.equal(opened.snapshot.source, "evidence");
  opened.startLive(() => {});
  opened.unsubscribe();
  await wipe(JOB_A);
});

test("reconnect after cursor reads only newer confirmed frames", async () => {
  await wipe(JOB_B);
  const writer = new JobEvidenceWriter(JOB_B, "test", "attempt-reconnect");
  await writer.appendNormalized({ type: "text.delta", delta: "one" });
  await writer.appendNormalized({ type: "text.delta", delta: "two" });
  const after = encodeCursor({ kind: "stream", attempt_id: writer.attemptId, seq: 1 });
  const page = await readNormalizedStreamPage(JOB_B, { after, expectLocal: true });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.seq, 2);
  assert.equal(page.visibility, "local");
  await wipe(JOB_B);
});

test("subscribe-then-catch-up race does not duplicate frames", async () => {
  await wipe(JOB_C);
  const writer = new JobEvidenceWriter(JOB_C, "test", "attempt-race");
  await writer.appendNormalized({ type: "text.delta", delta: "before" });
  publishStream(JOB_C, { type: "text.delta", delta: "before" }, writer.attemptId, 1);

  const live: Array<{ seq?: unknown }> = [];
  const opened = await subscribeThenCatchUp(JOB_C, { expectLocal: true, live: true, limit: 50 });
  await writer.appendNormalized({ type: "text.delta", delta: "during" }).then((seq) => {
    publishStream(JOB_C, { type: "text.delta", delta: "during" }, writer.attemptId, seq);
  });
  opened.startLive((item) => live.push(item));
  const extras = mergeCatchupAndPending(opened.snapshot.items, live);
  const keys = new Set([
    ...opened.snapshot.items.map((item) => processStreamItemKey(item)),
    ...live.map((item) => processStreamItemKey(item)),
  ]);
  assert.ok(keys.size >= 1);
  assert.equal(keys.size, opened.snapshot.items.length + extras.length);
  opened.unsubscribe();
  await wipe(JOB_C);
});

test("mergeCatchupAndPending drops frames the snapshot already confirmed", () => {
  const snapshot = [{ attempt_id: "a", seq: 1 }, { attempt_id: "a", seq: 2 }];
  const pending = [{ attempt_id: "a", seq: 2 }, { attempt_id: "a", seq: 3 }];
  assert.deepEqual(mergeCatchupAndPending(snapshot, pending), [{ attempt_id: "a", seq: 3 }]);
});

test("multi-replica: missing local BLOB_DIR is unavailable, not CURSOR_GAP", async () => {
  const foreign = "00000000-0000-0000-0000-000000000399";
  await wipe(foreign);
  const after = encodeCursor({ kind: "stream", attempt_id: "attempt-other", seq: 4 });
  const page = await readNormalizedStreamPage(foreign, { after, expectLocal: true, live: true });
  assert.equal(page.items.length, 0);
  assert.equal(page.source, "evidence");
  assert.equal(page.visibility, "unavailable");
  assert.equal(page.unpersisted, undefined);
});

test("pending job without evidence stays local empty, not unavailable", async () => {
  const idle = "00000000-0000-0000-0000-000000000398";
  await wipe(idle);
  const page = await readNormalizedStreamPage(idle, { expectLocal: false });
  assert.equal(page.visibility, "local");
  assert.equal(page.items.length, 0);
});

test("unpersisted writer window is explicit and not treated as confirmed", async () => {
  await wipe(JOB_D);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const writer = new JobEvidenceWriter(JOB_D, "test", "attempt-pending");
  (writer as unknown as { queue: Promise<void> }).queue = delayed;
  const persisted = writer.appendNormalized({ type: "text.delta", delta: "queued" });
  await Promise.resolve();
  assert.equal(inspectProcessStreamWriter(JOB_D).unpersisted, true);
  const inflight = await readNormalizedStreamPage(JOB_D, { expectLocal: true, live: true });
  assert.equal(inflight.visibility, "local");
  assert.equal(inflight.unpersisted, true);
  assert.equal(inflight.items.length, 0);
  release();
  await persisted;
  const confirmed = await readNormalizedStreamPage(JOB_D, { expectLocal: true, live: true });
  assert.equal(confirmed.unpersisted, undefined);
  assert.equal(confirmed.items.length, 1);
  await wipe(JOB_D);
});

test("terminal archive handoff reads gzip after raw is removed", async () => {
  await wipe(JOB_E);
  const writer = new JobEvidenceWriter(JOB_E, "test", "attempt-final");
  await writer.appendNormalized({ type: "text.delta", delta: "done" });
  const raw = path.join(config.storage.blobDir, "jobs", JOB_E, "attempts", writer.attemptId, "stream.ndjson");
  assert.equal(existsSync(raw), true);
  await writer.finalize();
  assert.equal(existsSync(raw), false);
  assert.equal(inspectProcessStreamWriter(JOB_E).active, false);
  const page = await readNormalizedStreamPage(JOB_E, { expectLocal: true, live: false });
  assert.equal(page.live, false);
  assert.equal(page.visibility, "local");
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.seq, 1);
  await wipe(JOB_E);
});

test("slow consumer 1013 still catch-up from evidence", async () => {
  await wipe(JOB_A);
  const writer = new JobEvidenceWriter(JOB_A, "test", "attempt-slow");
  for (let seq = 0; seq < 4; seq += 1) {
    await writer.appendNormalized({ type: "text.delta", delta: `n${seq}` });
  }
  let closed: [number, string] | undefined;
  const socket: WsSendSocket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send() { /* withhold callback so the bounded queue fills */ },
    close(code, reason) { closed = [code, reason]; },
  };
  const queue = new WsSendQueue(socket, {
    maxItems: 2,
    maxBytes: 1024,
    onClose: () => {},
  });
  assert.equal(queue.enqueue({ items: [{ seq: 1 }] }), true);
  assert.equal(queue.enqueue({ items: [{ seq: 2 }] }), true);
  assert.equal(queue.enqueue({ items: [{ seq: 3 }] }), false);
  assert.deepEqual(closed, [1013, "stream backpressure"]);
  const page = await readNormalizedStreamPage(JOB_A, { expectLocal: true, tail: true, limit: 2 });
  assert.ok(page.items.length >= 1);
  assert.equal(page.source, "evidence");
  await wipe(JOB_A);
});

test("WS live path catch-up is evidence, not the bus window", () => {
  const source = readFileSync(new URL("./domains/stream/routes.ts", import.meta.url), "utf8");
  assert.match(source, /subscribeThenCatchUp/);
  assert.match(source, /expectLocal: true/);
  assert.doesNotMatch(source, /streamWindow\(/);
  assert.doesNotMatch(source, /ingestEvent|applySideEffects|ingestSemantic/);
});

test("HTTP process stream does not re-enter the semantic ledger", () => {
  const source = readFileSync(new URL("./domains/job-control/routes.ts", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf('app.get("/jobs/:id/evidence/stream"'));
  assert.match(handler, /readNormalizedStreamPage/);
  assert.match(handler, /expectLocal/);
  assert.doesNotMatch(handler.slice(0, 800), /ingestEvent|applySideEffects/);
});

test("bus queue bound matches the live WS sender", () => {
  assert.equal(STREAM_SUBSCRIBER_QUEUE_MAX, 128);
  const cursor = streamCursor({ attempt_id: "attempt", seq: 1 });
  assert.match(cursor, /^[A-Za-z0-9_-]+$/);
});

test("shared BLOB_DIR replica can backfill confirmed frames without a local writer", async () => {
  const shared = "00000000-0000-0000-0000-000000000393";
  await wipe(shared);
  const writer = new JobEvidenceWriter(shared, "test", "attempt-shared");
  await writer.appendNormalized({ type: "text.delta", delta: "shared-disk" });
  clearJobEvidenceWritersForTests();
  clearStreamForTests();
  assert.equal(inspectProcessStreamWriter(shared).active, false);
  const page = await readNormalizedStreamPage(shared, { expectLocal: true, live: true });
  assert.equal(page.visibility, "local");
  assert.equal(page.source, "evidence");
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.delta, "shared-disk");
  await wipe(shared);
});

test("WS fail-closed policy for unavailable visibility", () => {
  assert.equal(shouldCloseStreamWsForVisibility("unavailable"), true);
  assert.equal(shouldCloseStreamWsForVisibility("local"), false);
  assert.equal(shouldCloseStreamWsForVisibility(undefined), false);
  assert.equal(STREAM_WS_UNAVAILABLE_CODE, 4415);
  assert.equal(STREAM_WS_UNAVAILABLE_REASON, "STREAM_UNAVAILABLE");
  const source = readFileSync(new URL("./domains/stream/routes.ts", import.meta.url), "utf8");
  assert.match(source, /shouldCloseStreamWsForVisibility/);
  assert.match(source, /STREAM_WS_UNAVAILABLE_CODE/);
  assert.doesNotMatch(source, /file-tail|fileTail/);
});

test("topology recoverability conclusions are explicit and refuse zero-loss", () => {
  assert.equal(PROCESS_STREAM_TOPOLOGY_CONCLUSIONS.length, 3);
  const single = processStreamTopologyConclusion("single_scheduler_local_blob");
  const shared = processStreamTopologyConclusion("multi_scheduler_shared_blob");
  const isolated = processStreamTopologyConclusion("multi_scheduler_local_blob");
  assert.equal(single.supported, true);
  assert.equal(shared.supported, true);
  assert.equal(isolated.supported, false);
  for (const row of PROCESS_STREAM_TOPOLOGY_CONCLUSIONS) {
    assert.match(row.claim, /no zero-loss claim/i);
    assert.doesNotMatch(row.claim, /zero loss guaranteed|保证零丢失/);
  }
  assert.match(isolated.live_delivery, /4415/);
  assert.match(isolated.backfill_confirmed, /unavailable/);
});

test("publish path waits for persistence ack and projects live frames only from redacted safeEvent", () => {
  const source = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
  const eventsSource = readFileSync(new URL("./process-stream-events.ts", import.meta.url), "utf8");
  assert.match(source, /appendNormalizedPersisted\(e\)/);
  assert.match(source, /streamPublishTail[\s\S]*?persisted[\s\S]*?safeEvent[\s\S]*?projectSafeNormalizedStreamFrame\(safeEvent[\s\S]*?publishStream/);
  assert.match(source, /evidenceSeq/);
  assert.match(source, /buildInjectedMessageEvent\(source,\s*content,\s*\(value\)\s*=>\s*redactJobEvidenceValue\(jobId,\s*value\)\)/);
  assert.match(eventsSource, /type === "tool\.call\.progress"/);
  assert.match(eventsSource, /type === "message\.user"/);
});

test("process-stream-events projects bounded tool progress and injected human/broadcast messages", () => {
  const progress = buildToolProgressStreamFrame({
    callId: "call-42",
    toolName: "bash",
    content: { content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }] },
  });
  assert.deepEqual(progress, {
    type: "tool.call.progress",
    callId: "call-42",
    toolName: "bash",
    content: "line 1\nline 2",
  });

  const human = buildInjectedMessageEvent(
    "human",
    "[DeepSonar 人工消息]\nmessage_id: msg-1\n\n请重点检查 /api/admin 鉴权\n\n不可变附件：\n无\n\n请明确处理",
  );
  assert.deepEqual(human, {
    type: "message.user",
    source: "human",
    sender: "人工",
    messageId: "msg-1",
    text: "请重点检查 /api/admin 鉴权",
  });

  const broadcast = buildInjectedMessageEvent(
    "broadcast",
    "[DeepSonar 画布增量通知]\nnode_id: n1\ntitle: 发现越权入口\nsource_job_id: j1\nsource_role: recon\ncreated_at: 2026-12-14\ndata: {\"path\":\"/admin\"}",
  );
  assert.deepEqual(buildUserMessageStreamFrame(broadcast), {
    type: "message.user",
    source: "broadcast",
    sender: "recon",
    title: "发现越权入口",
    text: "{\"path\":\"/admin\"}",
  });
});

test("live subscription and HTTP replay share identical secret redaction for human/broadcast messages and tool progress", async () => {
  await wipe(JOB_F);
  const secretPrimary = "synth_cap_secret_primary_9f8e7d6c5b4a";
  const secretBoundary = "synth_cap_secret_boundary_1a2b3c4d5e6f";
  registerJobEvidenceSecrets(JOB_F, [secretPrimary, secretBoundary]);
  const writer = new JobEvidenceWriter(JOB_F, "pi", "attempt-redact-parity");
  const liveItems: StreamItem[] = [];
  const unsubscribe = subscribeStream(JOB_F, (item) => liveItems.push(item));
  const redact = (value: string) => redactJobEvidenceValue(JOB_F, value);

  try {
    const emitLikeExecutor = async (event: Record<string, unknown>) => {
      const { seq, event: safeEvent } = await writer.appendNormalizedPersisted(event);
      const projected = projectSafeNormalizedStreamFrame(safeEvent);
      assert.ok(projected.frame, `expected frame for ${String(event.type)}`);
      publishStream(JOB_F, projected.frame, writer.attemptId, seq);
    };

    await emitLikeExecutor(
      buildInjectedMessageEvent(
        "human",
        `[DeepSonar 人工消息]\nmessage_id: msg-redact-1\n\n请核查鉴权路径，凭据=${secretPrimary}\n\n不可变附件：\n无\n\n请明确处理`,
        redact,
      ),
    );
    await emitLikeExecutor(
      buildInjectedMessageEvent(
        "human",
        `[DeepSonar 人工消息]\nmessage_id: msg-redact-boundary\n\n${"x".repeat(3985)}${secretBoundary}保留前缀不可截断泄露\n\n不可变附件：\n无`,
        redact,
      ),
    );
    await emitLikeExecutor(
      buildInjectedMessageEvent(
        "broadcast",
        `[DeepSonar 画布增量通知]\nnode_id: n-bc-1\ntitle: 发现鉴权异常 ${secretPrimary} 保留标题\nsource_job_id: j-recon\nsource_role: recon\ncreated_at: 2026-12-14\ndata: {"token":"${secretBoundary}","note":"保留普通广播说明"}`,
        redact,
      ),
    );
    await emitLikeExecutor({
      type: "tool.call.progress",
      callId: "call-redact-1",
      toolName: "bash",
      content: `stdout 正常输出 token=${secretPrimary}`,
    });

    const replay = await readNormalizedStreamPage(JOB_F, { expectLocal: true, live: true, limit: 50 });
    assert.equal(liveItems.length, 4);
    assert.equal(replay.items.length, 4);

    const liveSerialized = JSON.stringify(liveItems);
    const replaySerialized = JSON.stringify(replay.items);
    for (const serialized of [liveSerialized, replaySerialized]) {
      assert.equal(serialized.includes(secretPrimary), false, "primary secret leaked");
      assert.equal(serialized.includes(secretBoundary), false, "boundary secret leaked");
      assert.equal(serialized.includes(secretBoundary.slice(0, 16)), false, "truncated boundary secret prefix leaked");
      assert.equal(serialized.includes("[REDACTED]"), true, "redaction marker missing");
    }

    // 校验人工消息与广播消息的普通文字、角色元数据与投递关联键（messageId）在实时和回放均一致保留
    const checkPair = (index: number) => {
      const liveItem = liveItems[index] as Record<string, unknown>;
      const replayItem = replay.items[index] as Record<string, unknown>;
      assert.equal(liveItem.seq, replayItem.seq);
      assert.equal(liveItem.attempt_id, replayItem.attempt_id);
      assert.equal(liveItem.type, replayItem.type);
      return { liveItem, replayItem };
    };

    const humanPair = checkPair(0);
    for (const item of [humanPair.liveItem, humanPair.replayItem]) {
      assert.equal(item.source, "human");
      assert.equal(item.sender, "人工");
      assert.equal(item.messageId, "msg-redact-1");
      assert.equal(item.text, "请核查鉴权路径，凭据=[REDACTED]");
    }

    const boundaryPair = checkPair(1);
    for (const item of [boundaryPair.liveItem, boundaryPair.replayItem]) {
      assert.equal(item.source, "human");
      assert.equal(item.messageId, "msg-redact-boundary");
      assert.match(String(item.text), /\[REDACTED\]/);
    }

    const broadcastPair = checkPair(2);
    for (const item of [broadcastPair.liveItem, broadcastPair.replayItem]) {
      assert.equal(item.source, "broadcast");
      assert.equal(item.sender, "recon");
      assert.equal(item.title, "发现鉴权异常 [REDACTED] 保留标题");
      assert.equal(item.text, "{\"token\":\"[REDACTED]\",\"note\":\"保留普通广播说明\"}");
    }

    const progressPair = checkPair(3);
    for (const item of [progressPair.liveItem, progressPair.replayItem]) {
      assert.equal(item.callId, "call-redact-1");
      assert.equal(item.toolName, "bash");
      assert.equal(item.content, "stdout 正常输出 token=[REDACTED]");
    }

    // 校验实时总线超体积降级仍保留 messageId / source / sender / title
    publishStream(
      JOB_F,
      {
        type: "message.user",
        source: "human",
        sender: "人工",
        messageId: "msg-oversized-1",
        title: "超长消息",
        text: "普通文字".repeat(4000),
        extra: "e".repeat(20_000),
      },
      writer.attemptId,
      99,
    );
    const oversized = liveItems.at(-1) as Record<string, unknown>;
    assert.equal(oversized.source, "human");
    assert.equal(oversized.sender, "人工");
    assert.equal(oversized.messageId, "msg-oversized-1");
    assert.equal(oversized.title, "超长消息");
  } finally {
    unsubscribe();
    clearJobEvidenceSecrets(JOB_F);
    await wipe(JOB_F);
  }
});
