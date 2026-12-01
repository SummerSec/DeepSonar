import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1338 第二项：一次合成的 allowance 拒绝要「贯穿到 Job 终态落盘」。
 *
 * 覆盖的是后续层会不会把信息吃掉：CLI 报错文本 → dispatcher 失败归类与文案
 * （formatDispatcherFailureMessage + sanitizeTerminalMessage）→ Attempt 结算
 * （sanitizeError）→ jobs.error。断言 HTTP 状态与安全原因（拒绝码）在终态里仍然
 * 可读，且不夹带上游正文。
 */
test(
  "#1338 合成 allowance 拒绝的 HTTP 状态与拒绝码在 Job 终态里仍然可读",
  { skip: databaseUrl ? false : "TEST_DATABASE_URL unset" },
  async () => {
    const admin = postgres(databaseUrl!, { max: 1 });
    const dbName = `deepsonar_allowance_terminal_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`.toLowerCase();
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const target = new URL(databaseUrl!);
    target.pathname = `/${dbName}`;
    process.env.DATABASE_URL = target.toString();
    process.env.AGENT_MODE = "fake";

    const { sql, migrate } = await import("./db.js");
    const { formatDispatcherFailureMessage, classifyDispatcherFailure } = await import("./dispatcher.js");
    const { sanitizeTerminalMessage } = await import("./db-conflict-retry.js");
    const attempts = await import("./domains/job-attempt/index.js");
    const lifecycle = await import("./domains/job-lifecycle/index.js");

    try {
      await migrate();

      const projectId = randomUUID();
      const canvasId = randomUUID();
      const jobId = randomUUID();
      await sql`INSERT INTO projects (id, name, status) VALUES (${projectId}, 'allowance-terminal', 'active')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'terminal', ${sql.json({})})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({})}, ${sql.json({ name: "audit" })})`;
      await attempts.createAttempt(sql, jobId, { agent_cli: "pi" } as never);

      // 与 CLI 端一致的合成拒绝：HTTP 429 + 明确的额度耗尽原因。
      const raw = new Error(
        'agent 运行失败: Pi message ended: error: PI_MAIN_BUDGET_ALLOWANCE_DENIED; diagnostic={"version":1,"stage":"allowance","category":"permanent_failure","status":429,"type":"JOB_REQUEST_EXHAUSTED"}',
      );
      const classified = classifyDispatcherFailure(raw);
      const msg = sanitizeTerminalMessage(formatDispatcherFailureMessage(raw).trim() || classified.message.trim(), raw);

      // 第一层：终态文案本身不能丢状态与拒绝码。
      assert.match(msg, /"status":429/u, "终态文案必须保留 HTTP 状态");
      assert.match(msg, /JOB_REQUEST_EXHAUSTED/u, "终态文案必须保留拒绝码");

      await sql.begin(async (tx) => {
        await attempts.settleAttemptTerminal(tx as never, jobId, "failed", { reason: classified.reason }, msg);
      });
      const app = lifecycle.createSqlJobLifecycleApplication(sql);
      await app.failExecution(jobId, msg);

      // 第二层：落盘之后仍然可读，且不夹带上游正文。
      const [job] = await sql<{ status: string; error: string | null }[]>`
        SELECT status, error FROM jobs WHERE id = ${jobId}`;
      assert.equal(job.status, "failed");
      assert.match(String(job.error), /"status":429/u, "jobs.error 必须保留 HTTP 状态");
      assert.match(String(job.error), /JOB_REQUEST_EXHAUSTED/u, "jobs.error 必须保留拒绝码");

      const [attempt] = await sql<{ status: string; error: string | null; outcome: unknown }[]>`
        SELECT status, error, outcome_json AS outcome FROM job_attempts WHERE job_id = ${jobId} ORDER BY attempt_no DESC LIMIT 1`;
      assert.equal(attempt.status, "failed");
      assert.match(String(attempt.error), /"status":429/u, "Attempt.error 必须保留 HTTP 状态");
      assert.match(String(attempt.error), /JOB_REQUEST_EXHAUSTED/u, "Attempt.error 必须保留拒绝码");
      assert.equal(
        (attempt.outcome as { reason?: string }).reason,
        classified.reason,
        "Attempt 终态原因要与归类一致",
      );
      assert.doesNotMatch(String(job.error), /Bearer|sk-secret/iu, "终态文案不得夹带凭据或上游正文");
    } finally {
      await sql.end();
      const admin2 = postgres(databaseUrl!, { max: 1 });
      await admin2.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin2.end();
      await admin.end();
    }
  },
);