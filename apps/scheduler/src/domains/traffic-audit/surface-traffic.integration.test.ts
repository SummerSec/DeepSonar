import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("#1698 surface-traffic & coverage project scope integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("#1698 GET /canvases/:id/surface-traffic 与 GET /canvases/:id/coverage 严格执行项目隔离、脱敏聚合与零覆盖回写", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_surface_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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

      const [fastifyMod, wsMod, dbMod, routesMod, authMod] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../auth.js"),
      ]);

      const { default: Fastify } = fastifyMod;
      const { default: websocket } = wsMod;
      const { migrate, sql } = dbMod;
      const { registerRoutes } = routesMod;
      const { generateToken } = authMod;

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectA = randomUUID();
      const projectB = randomUUID();
      const canvasA = randomUUID();
      const canvasB = randomUUID();
      const jobA = randomUUID();
      const jobB = randomUUID();
      const attA = randomUUID();
      const attB = randomUUID();

      await sql`INSERT INTO projects (id, name) VALUES (${projectA}, 'Surface Project A'), (${projectB}, 'Surface Project B')`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json) VALUES
          (${canvasA}, ${projectA}, 'Canvas A', '{}'::jsonb),
          (${canvasB}, ${projectB}, 'Canvas B', '{}'::jsonb)`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
          (${jobA}, ${projectA}, ${canvasA}, 'audit', 'running', '{}'::jsonb),
          (${jobB}, ${projectB}, ${canvasB}, 'audit', 'running', '{}'::jsonb)`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES
          (${attA}, ${jobA}, 1, 'active', 'agent.ready'),
          (${attB}, ${jobB}, 1, 'active', 'agent.ready')`;

      // 预置普通覆盖条目（无公开分类依据），其中包含无害合成短标记 mk-cov-priv-7a，
      // 用于回归验证：即便合成标记同时出现在观测与普通未授权公开的覆盖条目里，surface-traffic 接口也绝不展开或回显
      await sql`
        INSERT INTO canvas_coverage_items (
          project_id, canvas_id, item_key, surface_kind, title, status, source_job_id, last_job_id
        ) VALUES (
          ${projectA}, ${canvasA}, 'GET /api/private/mk-cov-priv-7a/orders', 'endpoint', '普通覆盖条目', 'tested', ${jobA}, ${jobA}
        )`;

      // 插入：命中普通覆盖条目的合成标记路径、普通/百分号编码未知路径、含未知方法合成标记、非 target (model_gateway) 与另一项目记录
      await sql`
        INSERT INTO traffic_evidence_records (
          project_id, canvas_id, job_id, attempt_id, seq,
          agent_instance_id, agent_role, attribution_status,
          traffic_class, protocol, capture_status, method, scheme,
          target_host, target_port, path_query, status_code, observed_at, expires_at
        ) VALUES
          (${projectA}, ${canvasA}, ${jobA}, ${attA}, 1, 'audit:1', 'audit', 'verified',
           'target', 'https', 'complete', 'GET', 'https',
           'api.a.local', 443, '/api/private/mk-cov-priv-7a/orders?token=SUPER_SECRET_A', 200,
           '2026-12-18T10:00:00Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz),
          (${projectA}, ${canvasA}, ${jobA}, ${attA}, 2, 'audit:1', 'audit', 'verified',
           'target', 'https', 'complete', 'POST', 'https',
           'api.a.local', 443, '/api/orders/mk-slug-1?api_key=ANOTHER_SECRET', 403,
           '2026-12-18T10:01:00Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz),
          (${projectA}, ${canvasA}, ${jobA}, ${attA}, 3, 'audit:1', 'audit', 'verified',
           'target', 'https', 'complete', 'MKMETH7A', 'https',
           'api.a.local', 443, '/unlisted/mk-plain-7a/detail', 200,
           '2026-12-18T10:01:30Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz),
          (${projectA}, ${canvasA}, ${jobA}, ${attA}, 4, 'audit:1', 'audit', 'verified',
           'target', 'https', 'complete', 'GET', 'https',
           'api.a.local', 443, '/unlisted/mk%2Denc%2D9b/detail', 404,
           '2026-12-18T10:01:45Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz),
          (${projectA}, ${canvasA}, ${jobA}, ${attA}, 5, 'audit:1', 'audit', 'verified',
           'model_gateway', 'https', 'complete', 'POST', 'https',
           'llm.internal', 443, '/v1/responses?secret=LLM_SECRET', 200,
           '2026-12-18T10:02:00Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz),
          (${projectB}, ${canvasB}, ${jobB}, ${attB}, 1, 'audit:2', 'audit', 'verified',
           'target', 'https', 'complete', 'GET', 'https',
           'api.b.local', 443, '/api/project-b/secret', 200,
           '2026-12-18T10:03:00Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz)`;

      const makeTok = async (scopes: string[], projectId: string | null) => {
        const tok = generateToken();
        await sql`
          INSERT INTO api_tokens (name, token_prefix, token_hash, project_id, scopes)
          VALUES ('surface-test', ${tok.prefix}, ${tok.hash}, ${projectId}, ${scopes})`;
        return { authorization: `Bearer ${tok.plaintext}` };
      };

      const tokenAOnlyTasks = await makeTok(["tasks:read"], projectA);
      const tokenBOnlyTasks = await makeTok(["tasks:read"], projectB);
      const tokenAOnlyFindings = await makeTok(["findings:read"], projectA);

      // 1. 仅具备 tasks:read 的项目 A 令牌可读取 surface-traffic：
      //    无明确公开模板来源时仅返回粗粒度合计，普通覆盖条目与未知路径/未知方法合成标记均绝不回显
      const resA = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA}/surface-traffic`,
        headers: tokenAOnlyTasks,
      });
      assert.equal(resA.statusCode, 200, resA.payload);
      const bodyA = resA.json();
      assert.equal(bodyA.readonly, true);
      assert.equal(bodyA.source, "traffic_audit_target");
      assert.equal(bodyA.total_paths, 0);
      assert.deepEqual(bodyA.items, []);
      assert.equal(bodyA.total_observations, 4);
      assert.equal(bodyA.matched_observations, 0);
      assert.equal(bodyA.unmatched_observations, 4);
      assert.equal(bodyA.unmatched_summary.observation_count, 4);
      assert.deepEqual(bodyA.unmatched_summary.methods, ["GET", "POST", "OTHER"]);
      assert.deepEqual(bodyA.unmatched_summary.status_classes, ["2xx", "4xx"]);
      assert.doesNotMatch(
        resA.payload,
        /SUPER_SECRET_A|ANOTHER_SECRET|LLM_SECRET|api\.b\.local|mk-cov-priv-7a|mk-slug-1|mk-plain-7a|mk-enc-9b|mk%2Denc%2D9b|MKMETH7A|unlisted|private/i,
      );

      // 2. 零副作用：读取 surface-traffic 绝不向 canvas_coverage_items 追加任何新行
      const coverageCount = await sql`SELECT COUNT(*)::int AS cnt FROM canvas_coverage_items WHERE canvas_id = ${canvasA}`;
      assert.equal(Number(coverageCount[0].cnt), 1);

      // 3. 权限与跨项目隔离（surface-traffic & coverage 双向验证）
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/surface-traffic` })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/surface-traffic`, headers: tokenAOnlyFindings })).statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/surface-traffic`, headers: tokenBOnlyTasks })).statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/coverage`, headers: tokenBOnlyTasks })).statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/coverage`, headers: tokenAOnlyTasks })).statusCode, 200);

      // 4. 非法 limit 参数被 400 拒绝
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/surface-traffic?limit=0`, headers: tokenAOnlyTasks })).statusCode, 400);
      assert.equal((await app.inject({ method: "GET", url: `/canvases/${canvasA}/surface-traffic?limit=abc`, headers: tokenAOnlyTasks })).statusCode, 400);
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 });
    }
  });
}
