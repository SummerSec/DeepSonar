import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (testDatabaseUrl) {
  // #1431 验收二（前半）：Hub 终态的事件写入是纯数据库事务，死锁/序列化失败必须在本事务内
  // 有界重试（只重跑未提交的事务），重试成功时只落一次；耗尽时明确失败且不留半个终态。
  test("#1431 事件摄入遇序列化失败时有界重试，耗尽时明确失败且不落半条", { timeout: 120_000 }, async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("./db.js");
    const { ingestEvent } = await import("./core.js");
    const { DatabaseConflictExhaustedError } = await import("./db-conflict-retry.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `ingest-retry-${randomUUID()}`;
    const jobId = randomUUID();
    const attemptId = randomUUID();
    const snapshot = {
      name: "audit",
      role_kind: "role",
      platform_tools: ["emit_progress"],
      network_policy: { allow_egress: false },
    };

    const installFault = async (mode: "once" | "always") => {
      await sql.unsafe("DROP TRIGGER IF EXISTS test_ingest_conflict ON events");
      await sql.unsafe("DROP FUNCTION IF EXISTS test_ingest_conflict()");
      await sql.unsafe("DROP SEQUENCE IF EXISTS test_ingest_conflict_seq");
      await sql.unsafe("CREATE SEQUENCE test_ingest_conflict_seq");
      await sql.unsafe(`CREATE FUNCTION test_ingest_conflict() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${mode === "always"
            ? "nextval('test_ingest_conflict_seq') >= 1"
            : "nextval('test_ingest_conflict_seq') = 1"} THEN
            RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='fixture serialization failure';
          END IF;
          RETURN NEW;
        END; $$`);
      await sql.unsafe("CREATE TRIGGER test_ingest_conflict BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION test_ingest_conflict()");
    };

    try {
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, ${`ingest-retry-${projectId.slice(0, 8)}`})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, '事件重试', '{}'::jsonb)`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json(snapshot as never)}, '{}'::jsonb)`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, state_json)
        VALUES (${attemptId}, ${jobId}, 1, 'active', 'agent.ready',
          ${sql.json({ version: 1, attempt_id: attemptId, job_id: jobId } as never)})`;
      await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status)
        VALUES (${canvasId}, ${jobId}, 'intent', '事件重试', 'pending')`;

      // 1) 首次冲突 → 有界重试成功，事件只落一条。
      await installFault("once");
      const eventId = randomUUID();
      const result = await ingestEvent(jobId, {
        v: 1, event_id: eventId, type: "progress", payload: { message: "retry fixture progress" },
      }, attemptId);
      assert.equal(result.deduped, false, `首次冲突必须由重试吸收：${JSON.stringify(result)}`);
      assert.equal(Number.isSafeInteger(result.seq), true, "重试成功后必须落成本轮新事件（有 job_seq）");
      const landed = await sql`SELECT count(*)::int AS n FROM events WHERE job_id = ${jobId} AND type = 'progress'`;
      assert.equal(Number(landed[0]?.n ?? 0), 1, "重试成功后只允许落一条事件");
      const tries = await sql`SELECT last_value::int AS n FROM test_ingest_conflict_seq`;
      assert.equal(Number(tries[0]?.n ?? 0), 2, "一次冲突只应多一次尝试（内层单层重试）");

      // 2) 持续冲突 → 内层重试（MAX_INGEST_LOCK_ATTEMPTS = 3）耗尽后明确失败，
      //    冲突次数必须恰好 3 次：证明只有一层重试，没有外层叠加放大。
      await installFault("always");
      const rejectedId = randomUUID();
      await assert.rejects(
        ingestEvent(jobId, { v: 1, event_id: rejectedId, type: "progress", payload: { message: "never lands" } }, attemptId),
        (error: unknown) =>
          error instanceof DatabaseConflictExhaustedError
          && error.code === "DATABASE_CONFLICT_EXHAUSTED"
          && (error.cause as { code?: unknown } | undefined)?.code === "40001",
        "耗尽时必须抛出 DatabaseConflictExhaustedError 并保留底层 40001 序列化冲突原因，而不是静默成功",
      );
      const conflicts = await sql`SELECT last_value::int AS n FROM test_ingest_conflict_seq`;
      assert.equal(Number(conflicts[0]?.n ?? 0), 3, "冲突次数必须恰好 3 次：重试只应有一层");
      const leaked = await sql`SELECT count(*)::int AS n FROM events WHERE job_id = ${jobId}`;
      assert.equal(Number(leaked[0]?.n ?? 0), 1, "耗尽失败后不得留下半条事件（仍只有前一条）");
      const status = await sql`SELECT status FROM jobs WHERE id = ${jobId}`;
      assert.equal(String(status[0]?.status), "running", "事件写入失败不得改变 Job 终态");
    } finally {
      await sql.unsafe("DROP TRIGGER IF EXISTS test_ingest_conflict ON events").catch(() => undefined);
      await sql.unsafe("DROP FUNCTION IF EXISTS test_ingest_conflict()").catch(() => undefined);
      await sql.unsafe("DROP SEQUENCE IF EXISTS test_ingest_conflict_seq").catch(() => undefined);
      await sql`DELETE FROM jobs WHERE id = ${jobId}`.catch(() => undefined);
      await deleteProjectsLeavingAuditShells(sql as never, [projectId]).catch(() => undefined);
      await sql.end({ timeout: 5 });
    }
  });
} else {
  test("event ingest conflict retry (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
}
