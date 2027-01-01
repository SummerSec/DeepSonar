import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { STDIN_CLOSED_BEFORE_WRITE_CODE, StdinClosedBeforeWriteError } from "@deepsonar/runtime-sandbox";
import postgres from "postgres";

const baseUrl = process.env.TEST_DATABASE_URL;

// #1446：生产投递写入端是否真的记下本轮 Attempt。human-messages 用的是模块级 sql，
// 在导入时就绑死 DATABASE_URL，所以本文件必须在任何动态导入之前把 DATABASE_URL 指向一次性库。
test(
  "human message delivery records the attempt binding through the production writer",
  { skip: baseUrl ? false : "TEST_DATABASE_URL unset" },
  async () => {
    const name = `deepsonar_human_binding_${randomBytes(8).toString("hex")}`;
    const admin = postgres(baseUrl!, { max: 1 });
    await admin`CREATE DATABASE ${admin(name)}`;
    const url = new URL(baseUrl!);
    url.pathname = `/${name}`;
    const blobDir = mkdtempSync(path.join(os.tmpdir(), "deepsonar-hm-binding-blobs-"));
    process.env.DATABASE_URL = url.toString();
    process.env.AGENT_MODE = "fake";
    process.env.BLOB_STORE = "fs";
    process.env.BLOB_DIR = blobDir;
    const { sql, migrate } = await import("./db.js");
    try {
      await migrate();
      const { beginEffect, createAttempt, settleAttemptTerminal, settleInterruptedEffects } =
        await import("./domains/job-attempt/application.js");
      const { createSharedAsset } = await import("./domains/shared-assets/index.js");
      const { createHumanMessage, deliverHumanMessage, registerHumanMessageRuntime } = await import(
        "./domains/canvas/human-messages.js"
      );
      const project = randomUUID();
      const job = randomUUID();
      const canvas = `hm-${job.slice(0, 8)}`;
      await sql`INSERT INTO projects(id,name) VALUES(${project},'binding project') ON CONFLICT (id) DO NOTHING`;
      await sql`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'binding canvas')`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${job},${project},${canvas},'explore','running','{}')`;
      const [node] = await sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,job_id)
        VALUES(${randomUUID()},${canvas},'job','投递目标节点',${job}) RETURNING id`;
      const message = randomUUID();
      await createHumanMessage({
        id: message,
        canvasId: canvas,
        target: { kind: "job", node_id: String(node.id) },
        body: "生产投递入口写入轮次绑定",
        attachmentVersionIds: [],
      });
      const sent: string[] = [];
      const withoutAttempt = await deliverHumanMessage(message, {
        sendMessage: async content => { sent.push(content); },
        writeWorkspaceFile: async () => assert.fail("unexpected attachment write"),
      });
      assert.equal(withoutAttempt, "planned");
      assert.equal(sent.length, 0);
      const [waiting] = await sql`SELECT delivery_status, delivery_started_at, delivered_at, attempt_id
        FROM human_messages WHERE id=${message}`;
      assert.deepEqual({ ...waiting }, {
        delivery_status: "planned", delivery_started_at: null, delivered_at: null, attempt_id: null,
      });
      const { listHumanMessages, expirePlannedDeliveries } = await import("./domains/canvas/human-messages.js");
      const queued = await listHumanMessages(canvas, 20);
      assert.equal((queued.items[0] as { delivery_blocked_reason: string }).delivery_blocked_reason, "no_active_attempt");
      const stale = randomUUID(), staleNode = randomUUID();
      await sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,status)
        VALUES(${staleNode},${canvas},'human','未投递','planned')`;
      await sql`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body,planned_at)
        VALUES(${stale},${canvas},${staleNode},'job',${job},'待投递',now()-interval '11 minutes')`;
      assert.equal(await expirePlannedDeliveries(), 1);
      assert.equal(await expirePlannedDeliveries(), 0);
      const [expired] = await sql`SELECT delivery_status,error,delivered_at FROM human_messages WHERE id=${stale}`;
      assert.equal(expired.delivery_status, "failed");
      assert.match(expired.error, /投递超时/);
      assert.equal(expired.delivered_at, null);
      const { renderMetrics } = await import("./metrics.js");
      assert.match(await renderMetrics(), /deepsonar_human_delivery_blocked_total\{reason="planned_timeout"\} 1/);
      const attemptId = await sql.begin(async (tx) => {
        const kernel = tx as unknown as typeof sql;
        return String((await createAttempt(kernel, job)).id);
      });
      const unregister = await registerHumanMessageRuntime(
        job,
        {
          sendMessage: async (content) => {
            sent.push(content);
          },
          writeWorkspaceFile: async () => {},
        },
        attemptId,
      );
      try {
        const [row] = await sql`SELECT delivery_status, attempt_id FROM human_messages WHERE id=${message}`;
        assert.equal(String(row.delivery_status), "injected", "生产投递必须完成注入");
        assert.equal(
          String(row.attempt_id ?? ""),
          attemptId,
          "轮次归属必须由生产投递写入端产生，而不是测试填的",
        );
        assert.equal(sent.length, 1, "投递必须真的调用一次发送");
      } finally {
        unregister();
      }

      // Deliver the duplicate while the first send is still in flight.
      for (const sendRejects of [false, true]) {
        const contested = randomUUID();
        const humanNode = randomUUID();
        await sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,status)
          VALUES(${humanNode},${canvas},'human','并发投递','planned')`;
        await sql`INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body)
          VALUES(${contested},${canvas},${humanNode},'job',${job},'并发投递')`;
        let sends = 0;
        let duplicateStatus: string | undefined;
        const status = await deliverHumanMessage(contested, {
          sendMessage: async () => {
            sends++;
            duplicateStatus = await deliverHumanMessage(contested);
            if (sendRejects) throw new Error("fixture send result unavailable");
          },
          writeWorkspaceFile: async () => {},
        });
        assert.equal(sends, 1);
        assert.equal(duplicateStatus, "unknown");
        assert.equal(status, "unknown", "a late send must not manufacture a receipt");
        const [ledger] = await sql`SELECT m.delivery_status, m.delivered_at, m.attempt_id,
            n.status AS node_status, e.status AS effect_status
          FROM human_messages m JOIN canvas_nodes n ON n.id=m.human_node_id
          JOIN job_attempt_effects e ON e.attempt_id=${attemptId} AND e.effect_id='human_message:' || m.id::text
          WHERE m.id=${contested}`;
        assert.deepEqual({ ...ledger }, {
          delivery_status: "unknown", delivered_at: null, attempt_id: null,
          node_status: "unknown", effect_status: "unknown",
        });
      }

      // #1671 [P1]: attachment written into workspace before sendMessage throws StdinClosedBeforeWriteError
      // MUST stay unknown (never settled with external_effect=false) and MUST NOT replay.
      {
        const dummyAsset = await createSharedAsset({
          scope: "project",
          projectId: project,
          key: "inbox/dummy-note.txt",
          contentType: "text/plain",
          bytes: Buffer.from("harmless dummy attachment", "utf8"),
          actor: "test",
          origin: "human",
        });
        const withAttachment = randomUUID();
        await createHumanMessage({
          id: withAttachment,
          canvasId: canvas,
          target: { kind: "job", node_id: String(node.id) },
          body: "带附件但写前 stdin 已关闭",
          attachmentVersionIds: [String(dummyAsset.version_id)],
        });
        const writtenPaths: string[] = [];
        let sends = 0;
        const firstStatus = await deliverHumanMessage(withAttachment, {
          writeWorkspaceFile: async (workspacePath) => { writtenPaths.push(workspacePath); },
          sendMessage: async () => { sends += 1; throw new StdinClosedBeforeWriteError(); },
        });
        const replayStatus = await deliverHumanMessage(withAttachment, {
          writeWorkspaceFile: async (workspacePath) => { writtenPaths.push(workspacePath); },
          sendMessage: async () => { sends += 1; },
        });
        assert.equal(writtenPaths.length, 1);
        assert.equal(sends, 1);
        assert.equal(firstStatus, "unknown");
        assert.equal(replayStatus, "unknown");
        const [attLedger] = await sql`SELECT m.delivery_status, n.status AS node_status,
            e.status AS effect_status, e.settlement_json
          FROM human_messages m JOIN canvas_nodes n ON n.id=m.human_node_id
          JOIN job_attempt_effects e ON e.attempt_id=${attemptId} AND e.effect_id='human_message:' || m.id::text
          WHERE m.id=${withAttachment}`;
        assert.deepEqual({ ...attLedger }, {
          delivery_status: "unknown",
          node_status: "unknown",
          effect_status: "unknown",
          settlement_json: { result: "unknown_effect" },
        });

        // #1671 [P2]: failure during workspace attachment write MUST already be bound to effect_pending
        // and stay unknown (never ordinary failed) without replaying.
        const partialWriteMsg = randomUUID();
        await createHumanMessage({
          id: partialWriteMsg,
          canvasId: canvas,
          target: { kind: "job", node_id: String(node.id) },
          body: "附件写入中途异常必须保留 unknown 且禁止重放",
          attachmentVersionIds: [String(dummyAsset.version_id)],
        });
        let partialWrites = 0;
        let partialSends = 0;
        const partialStatus = await deliverHumanMessage(partialWriteMsg, {
          writeWorkspaceFile: async () => {
            partialWrites += 1;
            throw new Error("synthetic workspace write interrupted");
          },
          sendMessage: async () => { partialSends += 1; },
        });
        const partialReplay = await deliverHumanMessage(partialWriteMsg, {
          writeWorkspaceFile: async () => { partialWrites += 1; },
          sendMessage: async () => { partialSends += 1; },
        });
        assert.equal(partialWrites, 1);
        assert.equal(partialSends, 0);
        assert.equal(partialStatus, "unknown");
        assert.equal(partialReplay, "unknown");
        const [partialLedger] = await sql`SELECT m.delivery_status, n.status AS node_status,
            e.status AS effect_status, e.settlement_json
          FROM human_messages m JOIN canvas_nodes n ON n.id=m.human_node_id
          JOIN job_attempt_effects e ON e.attempt_id=${attemptId} AND e.effect_id='human_message:' || m.id::text
          WHERE m.id=${partialWriteMsg}`;
        assert.deepEqual({ ...partialLedger }, {
          delivery_status: "unknown",
          node_status: "unknown",
          effect_status: "unknown",
          settlement_json: { result: "unknown_effect" },
        });
      }

      // #1671: zero-attachment genuine StdinClosedBeforeWriteError settles as failed + settled(external_effect=false)
      // without replaying, whereas a forged Error with identical fields MUST stay unknown.
      {
        const zeroAttMsg = randomUUID();
        await createHumanMessage({
          id: zeroAttMsg,
          canvasId: canvas,
          target: { kind: "job", node_id: String(node.id) },
          body: "无附件写前 stdin 已关闭",
          attachmentVersionIds: [],
        });
        let genuineSends = 0;
        const genuineStatus = await deliverHumanMessage(zeroAttMsg, {
          writeWorkspaceFile: async () => assert.fail("unexpected attachment write"),
          sendMessage: async () => { genuineSends += 1; throw new StdinClosedBeforeWriteError(); },
        });
        const genuineReplay = await deliverHumanMessage(zeroAttMsg, {
          writeWorkspaceFile: async () => assert.fail("unexpected attachment write"),
          sendMessage: async () => { genuineSends += 1; },
        });
        assert.equal(genuineSends, 1);
        assert.equal(genuineStatus, "failed");
        assert.equal(genuineReplay, "failed");
        const [genuineLedger] = await sql`SELECT m.delivery_status, n.status AS node_status,
            e.status AS effect_status, e.settlement_json
          FROM human_messages m JOIN canvas_nodes n ON n.id=m.human_node_id
          JOIN job_attempt_effects e ON e.attempt_id=${attemptId} AND e.effect_id='human_message:' || m.id::text
          WHERE m.id=${zeroAttMsg}`;
        assert.deepEqual({ ...genuineLedger }, {
          delivery_status: "failed",
          node_status: "failed",
          effect_status: "settled",
          settlement_json: {
            delivery_status: "not_sent",
            external_effect: false,
            reason: "stdin_closed_before_write",
          },
        });

        const forgedMsg = randomUUID();
        await createHumanMessage({
          id: forgedMsg,
          canvasId: canvas,
          target: { kind: "job", node_id: String(node.id) },
          body: "伪造写前关闭错误必须保持 unknown",
          attachmentVersionIds: [],
        });
        let forgedSends = 0;
        const forgedStatus = await deliverHumanMessage(forgedMsg, {
          writeWorkspaceFile: async () => assert.fail("unexpected attachment write"),
          sendMessage: async () => {
            forgedSends += 1;
            throw Object.assign(new Error("agent stdin 已关闭，无法追加消息"), {
              code: STDIN_CLOSED_BEFORE_WRITE_CODE,
              externalEffect: false,
            });
          },
        });
        const forgedReplay = await deliverHumanMessage(forgedMsg, {
          writeWorkspaceFile: async () => assert.fail("unexpected attachment write"),
          sendMessage: async () => { forgedSends += 1; },
        });
        assert.equal(forgedSends, 1);
        assert.equal(forgedStatus, "unknown");
        assert.equal(forgedReplay, "unknown");
        const [forgedLedger] = await sql`SELECT m.delivery_status, n.status AS node_status,
            e.status AS effect_status, e.settlement_json
          FROM human_messages m JOIN canvas_nodes n ON n.id=m.human_node_id
          JOIN job_attempt_effects e ON e.attempt_id=${attemptId} AND e.effect_id='human_message:' || m.id::text
          WHERE m.id=${forgedMsg}`;
        assert.deepEqual({ ...forgedLedger }, {
          delivery_status: "unknown",
          node_status: "unknown",
          effect_status: "unknown",
          settlement_json: { result: "unknown_effect" },
        });
      }

      // Keep the genuine first-round receipt and reuse its effect ID on round two.
      const effectId = `human_message:${message}`;
      await sql.begin(async tx => {
        const kernel = tx as unknown as typeof sql;
        await settleAttemptTerminal(kernel, job, "failed");
        const next = await createAttempt(kernel, job);
        assert.equal(next.attempt_no, 2);
        assert.ok(await beginEffect(kernel, String(next.id), { kind: "canvas_delivery", effectId }));
        assert.deepEqual(await settleInterruptedEffects(kernel, String(next.id)), { settled: 0, unknown: 1 });
        const rows = await tx`SELECT a.id, e.status FROM job_attempts a
          JOIN job_attempt_effects e ON e.attempt_id=a.id AND e.effect_id=${effectId}
          WHERE a.job_id=${job} ORDER BY a.attempt_no`;
        assert.deepEqual(rows.map(r => [r.id, r.status]), [[attemptId, "settled"], [next.id, "unknown"]]);
      });
    } finally {
      await sql.end({ timeout: 5 });
      await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
      await admin.end({ timeout: 5 });
      rmSync(blobDir, { recursive: true, force: true });
    }
  },
);
