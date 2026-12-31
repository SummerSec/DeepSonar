import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

/**
 * #1339、#2052：在隔离的 PostgreSQL 上验证真实路由、权限、审计和解锁后的调度复检。
 */
if (testDatabaseUrl) {
  test("Worker 探针状态只允许平台管理员查阅与按轮次解锁", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_probe_state_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../auth.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { sql, migrate } = dbModule;
      const { generateToken } = authModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const projectId = randomUUID();
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, '探针状态', ${sql.json({} as never)})`;
      const nodeId = `wn-probe-${randomUUID().slice(0, 8)}`;
      await sql`
        INSERT INTO worker_nodes (id, endpoint, kind, status, api_key_fingerprint, node_token_hash, node_token_prefix)
        VALUES (${nodeId}, '10.0.0.44:18081', 'local', 'online', 'fp-probe', 'hash-probe', 'pre-probe')`;
      const initialToken = 2n ** 53n + 1n;
      await sql`
        UPDATE worker_nodes
           SET dispatch_paused_at = now(), dispatch_probe_started_at = now() - interval '1 hour',
               dispatch_probe_attempted_at = now() - interval '1 hour', dispatch_check_token = ${String(initialToken)}
         WHERE id = ${nodeId}`;

      const readerToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('只读操作员', ${null}, ${readerToken.prefix}, ${readerToken.hash}, ${["tasks:read"]})`;
      const projectToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('项目管理员', ${projectId}, ${projectToken.prefix}, ${projectToken.hash}, ${["admin"]})`;
      const platformToken = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('平台管理员', ${null}, ${platformToken.prefix}, ${platformToken.hash}, ${["admin"]})`;

      const app = Fastify({ logger: false });
      await app.register(websocket);
      routesModule.registerRoutes(app);
      closeApp = () => app.close();

      const read = (token: string | null, id: string) => app.inject({
        method: "GET",
        url: `/workers/${id}/probe-state`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });

      const clear = (token: string | null, payload: Record<string, unknown>, id = nodeId) => app.inject({
        method: "POST",
        url: `/workers/${id}/probe-state/clear`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        payload,
      });
      const platform = platformToken.plaintext;
      const current = async () => {
        const response = await read(platform, nodeId);
        assert.equal(response.statusCode, 200);
        return response.json<{
          check_token: string; probe_started_at: string | null; probe_attempted_at: string | null;
          probe_unknown_at: string | null; paused_at: string | null; resume_passes: number;
        }>();
      };

      const unauth = await read(null, nodeId);
      assert.equal(unauth.statusCode, 401, "未认证请求必须返回 401");

      const nonAdmin = await read(readerToken.plaintext, nodeId);
      assert.equal(nonAdmin.statusCode, 403, "非 admin scope 不得读取宿主探针状态");

      const denied = await read(projectToken.plaintext, nodeId);
      assert.equal(denied.statusCode, 403, "项目限定管理员不得读取平台级宿主状态");
      assert.equal(denied.json<{ error_code: string }>().error_code, "PROJECT_SCOPE_FORBIDDEN");
      const [deniedAudit] = await sql<{ action: string; resource_id: string | null; result: string; error_code: string | null }[]>`
        SELECT action, resource_id, result, error_code
          FROM audit_logs
         WHERE action = 'worker.probe_state' AND resource_id = ${nodeId}
         ORDER BY id DESC LIMIT 1`;
      assert.deepEqual(deniedAudit, {
        action: "worker.probe_state",
        resource_id: nodeId,
        result: "denied",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      }, "项目限定 token 越权访问探针状态必须留存拒绝审计");

      const state = await current();
      assert.ok(state.probe_attempted_at, "已发起未写回的轮次必须可见");
      assert.equal(state.probe_unknown_at, null);
      assert.equal(state.check_token, String(initialToken));

      const missing = await read(platform, "wn-missing");
      assert.equal(missing.statusCode, 404);
      const body = { expected_token: state.check_token };

      await t.test("#2052 拒绝未认证、非管理员及项目管理员，先判权限再校验轮次", async () => {
        assert.equal((await clear(null, body)).statusCode, 401);
        assert.equal((await clear(readerToken.plaintext, body)).statusCode, 403);
        for (const payload of [body, {}]) {
          const response = await clear(projectToken.plaintext, payload);
          assert.equal(response.statusCode, 403);
          assert.equal(response.json().error_code, "PROJECT_SCOPE_FORBIDDEN");
        }
        const [audit] = await sql`
          SELECT actor_id, result, error_code FROM audit_logs
           WHERE action = 'worker.probe_state.clear' AND resource_id = ${nodeId}`;
        assert.deepEqual(audit, { actor_id: "项目管理员", result: "denied", error_code: "PROJECT_SCOPE_FORBIDDEN" });
        assert.deepEqual(await current(), state);
      });

      await t.test("#2052 关闭强制鉴权也不允许内部身份或只读令牌解锁", async (t) => {
        const { config } = await import("../../config.js");
        const { required } = config.auth;
        t.after(() => { Object.assign(config.auth, { required }); });
        Object.assign(config.auth, { required: false });
        assert.equal((await clear(null, body)).statusCode, 403);
        assert.equal((await clear(readerToken.plaintext, body)).statusCode, 403);
        assert.deepEqual(await current(), state);
      });

      await t.test("#2052 只接受精确十进制字符串，区分参数错误、节点缺失与旧轮次", async () => {
        for (const payload of [{}, { expected_token: 1 }, { expected_token: "" }, { expected_token: "01" },
          { expected_token: String(2n ** 63n) }, { ...body, force: true }]) {
          assert.equal((await clear(platform, payload)).statusCode, 400);
        }
        assert.equal((await clear(platform, body, "wn-missing")).statusCode, 404);
        const stale = await clear(platform, { expected_token: String(initialToken - 1n) });
        assert.equal(stale.statusCode, 409);
        assert.equal(stale.json().error_code, "WORKER_PROBE_STATE_CONFLICT");
        assert.deepEqual(await current(), state);
      });

      await t.test("#2052 解锁和审计同事务，写审计失败则保留滞留状态", async () => {
        await sql`ALTER TABLE audit_logs ADD CONSTRAINT fail_clear_audit
          CHECK (action <> 'worker.probe_state.clear' OR result <> 'ok') NOT VALID`;
        try {
          assert.equal((await clear(platform, body)).statusCode, 500);
          assert.deepEqual(await current(), state);
        } finally {
          await sql`ALTER TABLE audit_logs DROP CONSTRAINT fail_clear_audit`;
        }
      });

      await t.test("#2052 并发解锁已发出未写回的轮次仅一次成功，非滞留态不能再清", async () => {
        const results = await Promise.all([clear(platform, body), clear(platform, body)]);
        assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
        const audits = await sql`
          SELECT actor_id, after_json->>'expected_token' AS expected_token FROM audit_logs
           WHERE action = 'worker.probe_state.clear' AND resource_id = ${nodeId} AND result = 'ok'`;
        assert.deepEqual([...audits], [{ actor_id: "平台管理员", expected_token: state.check_token }]);
        const cleared = await current();
        assert.deepEqual(cleared, { ...state, probe_started_at: null, probe_attempted_at: null, check_token: String(initialToken + 1n) });
        const conflict = await clear(platform, { expected_token: cleared.check_token });
        assert.equal(conflict.statusCode, 409);
        assert.equal(conflict.json().error_code, "WORKER_PROBE_STATE_CONFLICT");
        assert.deepEqual(await current(), cleared);
      });

      await t.test("#2052 未知轮次阻止自动复检，解锁后仍须连续通过才能恢复派发", async () => {
        const { runPendingWorkerHealthChecks } = await import("./health.js");
        const check = (unknown = false) => runPendingWorkerHealthChecks({
          minReprobeIntervalMs: 0,
          probe: async (id, options) => {
            assert.equal(id, nodeId);
            assert.ok(await options?.beforeCreate?.());
            return { healthy: !unknown, verifiable: true, outcomeUnknown: unknown, reason: "模拟宿主响应" };
          },
        });
        assert.equal(await check(true), 1);
        const stuck = await current();
        assert.ok(stuck.probe_unknown_at);
        assert.equal(await check(), 0);
        assert.equal((await clear(platform, body)).statusCode, 409);
        assert.deepEqual(await current(), stuck);
        const result = await clear(platform, { expected_token: stuck.check_token });
        assert.equal(result.statusCode, 200);
        assert.deepEqual(result.json(), { cleared: true });
        assert.deepEqual(await current(), {
          ...stuck, probe_unknown_at: null, check_token: String(BigInt(stuck.check_token) + 1n),
        });
        assert.equal(await check(), 1);
        const first = await current();
        assert.ok(first.paused_at);
        assert.equal(first.resume_passes, 1);
        assert.equal(await check(), 1);
        assert.equal((await current()).paused_at, null);
      });
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  });
}
