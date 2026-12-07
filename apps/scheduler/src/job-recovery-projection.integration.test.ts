import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

/**
 * #1473：Job 详情里的 recovery 只能按「这次失败」自己的证据说恢复方式。
 * 混合历史：Attempt 1 自动 provision 重试得到 2，2 失败后人工重跑得到 3。
 * 名单里只有 Job 级 job.rerun_current 审计，没有按次绑定，所以 2 必须是 unknown，
 * 非失败 Attempt 不参与判定（null）。
 */
if (testDatabaseUrl) {
  test("job detail only claims per-attempt recovery evidence", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_recovery_projection_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      const [fastifyModule, websocketModule, dbModule, routesModule, authModule] = await Promise.all([
        import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./routes.js"), import("./auth.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { sql, migrate } = dbModule;
      const { generateToken } = authModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const projectId = randomUUID();
      const canvasId = `recovery-${randomUUID()}`;
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, '恢复方式投影', ${sql.json({} as never)})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, '混合历史', ${sql.json({} as never)})`;
      const jobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'test', 'failed', ${sql.json({} as never)}, ${sql.json({ name: "test" } as never)})`;
      const [a1, a2, a3] = [randomUUID(), randomUUID(), randomUUID()];
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, outcome_json, finished_at)
        VALUES (${a1}, ${jobId}, 1, 'failed', ${sql.json({ reason: "provision_retry" } as never)}, now())`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, outcome_json, finished_at)
        VALUES (${a2}, ${jobId}, 2, 'failed', ${sql.json({ reason: "sandbox_start_failed" } as never)}, now())`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, created_at)
        VALUES (${a3}, ${jobId}, 3, 'active', now())`;
      // 人工重跑过，但审计只有 Job 级，没有绑定到具体 Attempt。
      await sql`
        INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, project_id)
        VALUES ('user', 'tester', 'job.rerun_current', 'job', ${jobId}, ${projectId})`;

      const token = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('恢复投影 Token', ${projectId}, ${token.prefix}, ${token.hash}, ${["tasks:read"]})`;
      const app = Fastify({ logger: false });
      await app.register(websocket);
      routesModule.registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const response = await app.inject({
        method: "GET", url: `/jobs/${jobId}`, headers: { authorization: `Bearer ${token.plaintext}` },
      });
      assert.equal(response.statusCode, 200);
      // recovery 是 device_binding 下的按 Attempt 投影；顶层 attempts 是原始行，没有这个字段。
      const payload = response.json() as { device_binding?: { attempts?: Array<Record<string, unknown>> } };
      const attempts = (payload.device_binding?.attempts ?? [])
        .map((attempt) => [Number(attempt.attempt_no), attempt.status, attempt.recovery])
        .sort((left, right) => Number(left[0]) - Number(right[0]));
      assert.deepEqual(attempts, [
        [1, "failed", "auto_provision_retry"],
        [2, "failed", "unknown"],
        [3, "active", null],
      ], "时间窗与 Job 级审计都不能把 2 说成人工恢复；非失败 Attempt 不判定");
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  });
}
