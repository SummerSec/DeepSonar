import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

/**
 * #1339：宿主是平台级资源，探针轮次状态不能给项目限定 token 或非 admin 看。
 * 这里在真实 PG + 真实 HTTP 上验证：无 token 401、非 admin 403、项目管理员 403 + 拒绝审计、
 * 平台管理员 200、宿主不存在 404。
 */
if (testDatabaseUrl) {
  test("probe-state 只对未绑定项目的管理员开放", async () => {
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
      await sql`
        UPDATE worker_nodes
           SET dispatch_probe_attempted_at = now(), dispatch_check_token = dispatch_check_token + 1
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

      const allowed = await read(platformToken.plaintext, nodeId);
      assert.equal(allowed.statusCode, 200);
      const state = allowed.json<{ probe_attempted_at: string | null; probe_unknown_at: string | null; check_token: string }>();
      assert.ok(state.probe_attempted_at, "已发起未写回的轮次必须可见");
      assert.equal(state.probe_unknown_at, null);
      assert.equal(state.check_token, "1");

      const missing = await read(platformToken.plaintext, "wn-missing");
      assert.equal(missing.statusCode, 404);
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  });
}
