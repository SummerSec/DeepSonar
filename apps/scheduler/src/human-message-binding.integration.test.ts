import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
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
    process.env.DATABASE_URL = url.toString();
    process.env.AGENT_MODE = "fake";
    const { sql, migrate } = await import("./db.js");
    try {
      await migrate();
      const { beginEffect, createAttempt, settleAttemptTerminal, settleInterruptedEffects } =
        await import("./domains/job-attempt/application.js");
      const { createHumanMessage, deliverHumanMessage, registerHumanMessageRuntime } = await import(
        "./domains/canvas/human-messages.js"
      );
      const project = randomUUID();
      const job = randomUUID();
      const canvas = `hm-${job.slice(0, 8)}`;
      await sql`INSERT INTO projects(id,name) VALUES(${project},'binding project') ON CONFLICT (id) DO NOTHING`;
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json) VALUES(${job},${project},'explore','running','{}')`;
      await sql`INSERT INTO canvases(id,project_id,title) VALUES(${canvas},${project},'binding canvas')`;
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
    }
  },
);
