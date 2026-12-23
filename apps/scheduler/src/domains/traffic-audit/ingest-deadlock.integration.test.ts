import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

function makeRecord(seq: number, pathQuery: string, scope: {
  projectId: string;
  canvasId: string;
  jobId: string;
  attemptId: string;
}) {
  return {
    ...scope,
    seq,
    agentInstanceId: "audit:deadlock-test",
    agentRole: "audit",
    trafficClass: "target" as const,
    protocol: "https" as const,
    captureStatus: "complete" as const,
    visibilityReason: null,
    method: "GET",
    scheme: "https",
    targetHost: "deadlock.lab.internal",
    targetPort: 443,
    pathQuery,
    statusCode: 200,
    observedAt: "2026-12-23T06:44:36.000Z",
    rawPayload: {
      kind: "https" as const,
      request: {
        method: "GET",
        url: `https://deadlock.lab.internal${pathQuery}`,
        headers: [["Host", "deadlock.lab.internal"]] as [string, string][],
        body_base64: "",
      },
      response: {
        status_code: 200,
        headers: [["Content-Type", "application/json"]] as [string, string][],
        body_base64: Buffer.from(`{"seq":${seq}}`, "utf8").toString("base64"),
      },
    },
  };
}

if (!testDatabaseUrl) {
  test("traffic-audit ingest deadlock integration skipped without TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  test("#1772 并发 traffic-audit ingest 与心跳/人工消息确认/网关修补竞争同 Job 零 40P01 死锁，部分批次遇 40P01 重试精确一致", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, connect_timeout: 5 });
    const dbName = `traffic_deadlock_${process.pid}_${randomUUID().replaceAll("-", "")}`;
    const isolatedUrl = new URL(testDatabaseUrl);
    isolatedUrl.pathname = `/${dbName}`;
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-traffic-deadlock-"));

    let dbCreated = false;
    let endSql: (() => Promise<void>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      dbCreated = true;

      process.env.DATABASE_URL = isolatedUrl.toString();
      process.env.AGENT_MODE = "fake";

      const { sql, migrate } = await import("../../db.js");
      endSql = async () => { await sql.end({ timeout: 5 }); };
      await migrate();

      const { LocalBlobStore } = await import("../../blob-store/local.js");
      const { renewCurrentAttemptLease } = await import("../../attempt-lease.js");
      const { acknowledgeHumanMessage } = await import("../canvas/human-messages.js");
      const { admitGatewayRepair } = await import("../event-ingestion/repair-token-budget.js");
      const { ingestTrafficRecord, ingestTrafficRecordsBatch, openTrafficCaptureSession } = await import("./store.js");

      const blobStore = new LocalBlobStore(blobDir);
      const projectId = randomUUID();
      const canvasId = `canvas-deadlock-${randomUUID()}`;
      const jobId = randomUUID();
      const attemptId = randomUUID();
      const sandboxId = `sandbox-${randomUUID()}`;

      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'Traffic Deadlock Project')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'Deadlock Canvas', '{}'::jsonb)`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, agent_snapshot_json, started_at, timeout_sec, lease_expires_at)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sandboxId}, '{}'::jsonb, clock_timestamp(), 3600, clock_timestamp() + interval '1 hour')`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
        VALUES (${attemptId}, ${jobId}, 1, 'active', 'agent.ready', ${sandboxId})`;
      await openTrafficCaptureSession({
        projectId,
        canvasId,
        jobId,
        attemptId,
        agentInstanceId: "audit:deadlock-test",
        agentRole: "audit",
        captureMode: "mitmproxy_transparent",
        decryptionAuthorized: true,
      }, sql);

      // 准备 10 条已注入的人工消息供并发 acknowledgeHumanMessage（原锁环 A 触发点：jobs -> canvas_nodes -> canvases）
      const messageIds: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const nodeId = randomUUID();
        const msgId = randomUUID();
        await sql`INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${nodeId}, ${canvasId}, ${jobId}, 'human', ${`msg-${i}`}, 'injected', '{}'::jsonb)`;
        await sql`INSERT INTO human_messages (id, canvas_id, human_node_id, target_kind, target_job_id, body, delivery_status, attempt_id, delivered_at)
          VALUES (${msgId}, ${canvasId}, ${nodeId}, 'job', ${jobId}, ${`content-${i}`}, 'injected', ${attemptId}, now())`;
        messageIds.push(msgId);
      }

      const scope = { projectId, canvasId, jobId, attemptId };
      const batches = Array.from({ length: 6 }, (_, batchIdx) =>
        Array.from({ length: 10 }, (__, offset) => {
          const seq = batchIdx * 10 + offset;
          return makeRecord(seq, `/concurrent/${seq}`, scope);
        }),
      );

      // 并发发射：6 批 traffic-audit ingest（60 条）+ 15 次心跳 renewCurrentAttemptLease + 10 次 acknowledgeHumanMessage + 15 次 admitGatewayRepair
      const [ingestResults] = await Promise.all([
        Promise.all(batches.map((batch) => ingestTrafficRecordsBatch(batch, { db: sql, blobStore }))),
        Promise.all(Array.from({ length: 15 }, () => renewCurrentAttemptLease(sql, { jobId, attemptId, sandboxId }, 600))),
        Promise.all(messageIds.map((msgId) => acknowledgeHumanMessage(jobId, msgId, "ack-ok"))),
        Promise.all(Array.from({ length: 15 }, () => sql.begin((tx) => admitGatewayRepair(tx as unknown as typeof sql, jobId, attemptId)))),
      ]);

      const totalIngested = ingestResults.reduce((acc, r) => acc + r.ingested, 0);
      assert.equal(totalIngested, 60);
      assert.equal(ingestResults.some((r) => r.conflict), false);

      const persistedRows = await sql<{ seq: number; blob_bytes: number }[]>`
        SELECT seq, blob_bytes FROM traffic_evidence_records
        WHERE job_id = ${jobId} AND attempt_id = ${attemptId}
        ORDER BY seq ASC`;
      assert.equal(persistedRows.length, 60);
      assert.deepEqual(
        persistedRows.map((r) => Number(r.seq)),
        Array.from({ length: 60 }, (_, i) => i),
      );
      const exactBytes = persistedRows.reduce((sum, r) => sum + Number(r.blob_bytes), 0);
      const [sessionRow] = await sql<{ records_captured: number; bytes_captured: number }[]>`
        SELECT records_captured, bytes_captured FROM traffic_capture_sessions
        WHERE job_id = ${jobId} AND attempt_id = ${attemptId}`;
      assert.equal(Number(sessionRow?.records_captured), 60);
      assert.equal(Number(sessionRow?.bytes_captured), exactBytes);

      // 用例 2（部分批次已提交 + 事务 SQL 执行完但在提交前遇 40P01 强制 PG 回滚再重试）：
      // 先验证部分已提交去重（rec60 已落库，rec61 新增），再验证全新两笔（rec62/rec63）在真实 SQL 写入后回滚、重试前零新增、重试后精确计一次。
      const rec60 = makeRecord(60, "/partial-retry/60", scope);
      const rec61 = makeRecord(61, "/partial-retry/61", scope);
      await ingestTrafficRecord(rec60, { db: sql, blobStore });

      let injectedAfterSql = false;
      const rollbackVerifyProxy = new Proxy(sql, {
        get(target, prop, receiver) {
          if (prop !== "begin") return Reflect.get(target, prop, receiver);
          return (cb: (tx: unknown) => Promise<unknown>) => target.begin(async (rawTx) => {
            const res = await cb(rawTx);
            if (!injectedAfterSql) {
              injectedAfterSql = true;
              throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
            }
            return res;
          });
        },
      }) as unknown as typeof sql;

      const retryRes = await ingestTrafficRecordsBatch([rec60, rec61], { db: rollbackVerifyProxy, blobStore });
      assert.equal(injectedAfterSql, true);
      assert.deepEqual(retryRes, { ingested: 1, duplicates: 1, degradedDuplicates: 0 });

      const afterRetryRows = await sql<{ seq: number; blob_bytes: number }[]>`
        SELECT seq, blob_bytes FROM traffic_evidence_records
        WHERE job_id = ${jobId} AND attempt_id = ${attemptId}
        ORDER BY seq ASC`;
      assert.deepEqual(
        afterRetryRows.map((r) => Number(r.seq)),
        Array.from({ length: 62 }, (_, i) => i),
      );
      const exactBytesAfter = afterRetryRows.reduce((sum, r) => sum + Number(r.blob_bytes), 0);
      const [sessionAfter] = await sql<{ records_captured: number; bytes_captured: number }[]>`
        SELECT records_captured, bytes_captured FROM traffic_capture_sessions
        WHERE job_id = ${jobId} AND attempt_id = ${attemptId}`;
      assert.equal(Number(sessionAfter?.records_captured), 62);
      assert.equal(Number(sessionAfter?.bytes_captured), exactBytesAfter);

      // 用例 3：全新两笔（rec62/rec63）在事务内完成 INSERT 与 session UPSERT 后提交前抛 40P01，
      // 在下一次重试开始前单独观测真实 PostgreSQL 已回滚（行与会话增量均为 0），重试提交后精确计入 2 条。
      const rec62 = makeRecord(62, "/rollback-check/62", scope);
      const rec63 = makeRecord(63, "/rollback-check/63", scope);
      let rollbackAttempts = 0;
      let observedCleanRollback = false;
      const rollbackProbeProxy = new Proxy(sql, {
        get(target, prop, receiver) {
          if (prop !== "begin") return Reflect.get(target, prop, receiver);
          return (cb: (tx: unknown) => Promise<unknown>) => {
            rollbackAttempts += 1;
            const currentAttempt = rollbackAttempts;
            if (currentAttempt === 2) {
              // 重试开始前先用外层连接核实第一次事务已完全回滚
              return (async () => {
                const [midCount] = await target<{ cnt: number }[]>`
                  SELECT COUNT(*)::int AS cnt FROM traffic_evidence_records
                  WHERE job_id = ${jobId} AND attempt_id = ${attemptId}`;
                const [midSession] = await target<{ records_captured: number }[]>`
                  SELECT records_captured FROM traffic_capture_sessions
                  WHERE job_id = ${jobId} AND attempt_id = ${attemptId}`;
                assert.equal(Number(midCount?.cnt), 62, "第一次 40P01 回滚后新增行必须为 0");
                assert.equal(Number(midSession?.records_captured), 62, "第一次 40P01 回滚后会话计数增量必须为 0");
                observedCleanRollback = true;
                return target.begin(cb as never);
              })();
            }
            return target.begin(async (rawTx) => {
              const res = await cb(rawTx);
              if (currentAttempt === 1) {
                throw Object.assign(new Error("deadlock detected after batch SQL"), { code: "40P01" });
              }
              return res;
            });
          };
        },
      }) as unknown as typeof sql;

      const rollbackRes = await ingestTrafficRecordsBatch([rec62, rec63], { db: rollbackProbeProxy, blobStore });
      assert.equal(observedCleanRollback, true);
      assert.equal(rollbackAttempts, 2);
      assert.deepEqual(rollbackRes, { ingested: 2, duplicates: 0, degradedDuplicates: 0 });

      const finalRows = await sql<{ seq: number; blob_bytes: number }[]>`
        SELECT seq, blob_bytes FROM traffic_evidence_records
        WHERE job_id = ${jobId} AND attempt_id = ${attemptId}
        ORDER BY seq ASC`;
      assert.deepEqual(finalRows.map((r) => Number(r.seq)), Array.from({ length: 64 }, (_, i) => i));
      const finalBytes = finalRows.reduce((sum, r) => sum + Number(r.blob_bytes), 0);
      const [finalSession] = await sql<{ records_captured: number; bytes_captured: number }[]>`
        SELECT records_captured, bytes_captured FROM traffic_capture_sessions
        WHERE job_id = ${jobId} AND attempt_id = ${attemptId}`;
      assert.equal(Number(finalSession?.records_captured), 64);
      assert.equal(Number(finalSession?.bytes_captured), finalBytes);
    } finally {
      if (endSql) await endSql();
      if (dbCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
