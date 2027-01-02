import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("credential health writes are optimistic (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("/test and /models never overwrite concurrent PATCH or rotate", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_credential_race_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;
    const originalFetch = globalThis.fetch;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";

      const [fastifyModule, websocketModule, dbModule, routesModule, credentialsModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./credentials.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { encryptSecret } = credentialsModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const request = async (method: "POST" | "PATCH", url: string, payload?: unknown) =>
        app.inject({
          method,
          url,
          headers: payload === undefined ? undefined : { "content-type": "application/json" },
          payload: payload === undefined ? undefined : JSON.stringify(payload),
        });

      const createCredential = async (name: string) => {
        const id = randomUUID();
        const encrypted = encryptSecret(`${name}-original-secret`);
        await sql`
          INSERT INTO credentials (id, name, kind, provider, ciphertext, nonce, auth_tag,
            public_metadata_json, fingerprint, last4)
          VALUES (${id}, ${name}, 'llm_provider', 'openai', ${encrypted.ciphertext}, ${encrypted.nonce},
            ${encrypted.auth_tag}, ${sql.json({ base_url: "http://127.0.0.1/v1" } as never)},
            ${`${name}-fingerprint`}, 'cret')`;
        await sql`
          UPDATE credentials
          SET settings_config_json = ${sql.json({ models: { "model-original": {} } } as never)}
          WHERE id = ${id}`;
        return id;
      };

      const runStaleWrite = async (endpoint: "/test" | "/models", mutation: "patch" | "rotate" | "settings") => {
        const id = await createCredential(`${endpoint.slice(1)}-${mutation}`);
        let releaseFetch!: () => void;
        let markFetchStarted!: () => void;
        const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
        const fetchRelease = new Promise<void>((resolve) => { releaseFetch = resolve; });
        globalThis.fetch = (async () => {
          markFetchStarted();
          await fetchRelease;
          return new Response(JSON.stringify({ data: [{ id: "model-a" }] }), { status: 200 });
        }) as typeof fetch;

        const healthRequest = request("POST", `/credentials/${id}${endpoint}`, {});
        await fetchStarted;
        if (mutation === "patch") {
          const patched = await request("PATCH", `/credentials/${id}`, {
            metadata: { base_url: "http://127.0.0.1:18083/v1" },
          });
          assert.equal(patched.statusCode, 200, patched.payload);
        } else if (mutation === "rotate") {
          const rotated = await request("POST", `/credentials/${id}/rotate`, { secret: "rotated-secret" });
          assert.equal(rotated.statusCode, 200, rotated.payload);
        } else {
          const patched = await request("PATCH", `/credentials/${id}`, {
            settings_config: { models: { "model-new": {} } },
          });
          assert.equal(patched.statusCode, 200, patched.payload);
        }
        releaseFetch();
        const stale = await healthRequest;
        assert.equal(stale.statusCode, 409, `${endpoint}/${mutation}: ${stale.payload}`);
        const [row] = await sql`
          SELECT key_version, provider, public_metadata_json, settings_config_json, health_status, model_catalog_json
          FROM credentials WHERE id = ${id}`;
        assert.equal(row.provider, "openai");
        if (mutation === "patch") {
          assert.deepEqual(row.public_metadata_json, { base_url: "http://127.0.0.1:18083/v1" });
        } else if (mutation === "rotate") {
          assert.equal(Number(row.key_version), 2);
          assert.deepEqual(row.public_metadata_json, { base_url: "http://127.0.0.1/v1" });
        } else {
          assert.equal(Number(row.key_version), 1);
          assert.deepEqual(row.public_metadata_json, { base_url: "http://127.0.0.1/v1" });
          assert.deepEqual(row.settings_config_json, { models: { "model-new": {} } });
        }
        assert.equal(row.health_status, "unknown");
        assert.deepEqual(row.model_catalog_json, []);
      };

      for (const endpoint of ["/test", "/models"] as const) {
        for (const mutation of ["patch", "rotate", "settings"] as const) {
          await runStaleWrite(endpoint, mutation);
        }
      }

      await t.test("#2199 过期目录异步合并刷新，失败退避，过时的响应不能覆盖新目录", { timeout: 15_000 }, async (t) => {
        const { listHubProviderCatalog } = await import("./domains/project-agent-allowlist/catalog.js");
        const projectId = randomUUID();
        const id = await createCredential("selected"), excluded = await createCredential("excluded");
        await sql`INSERT INTO projects(id,name,config_json) VALUES (${projectId},'目录刷新',${sql.json({ enabled_credential_ids: [id] })})`;
        await sql`UPDATE credentials SET model_catalog_json='["previous"]',model_catalog_fetched_at=now()-interval '2 days',health_status='ok'
          WHERE id IN (${id},${excluded})`;
        const now = Date.now();
        let elapsed = 0;
        t.mock.method(Date, "now", () => now + elapsed);
        let count = 0;
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        globalThis.fetch = async () => {
          count++;
          if (count === 1) { await blocked; return new Response(null, { status: 429 }); }
          if (count === 2) throw new TypeError("合成网络故障");
          return Response.json({ data: [{ id: "current" }] });
        };
        const read = async () => (await listHubProviderCatalog(sql, projectId))[0].models[0];
        const completed = (expected: number) => t.waitFor(async () => {
          const rows = await sql`SELECT id FROM audit_logs WHERE action='credential.models_discover' AND resource_id=${id}`;
          assert.equal(rows.length, expected);
        });
        const getCatalog = async () => (await app.inject({ method: "GET", url: `/credentials/${id}/models` })).json();
        const before = await getCatalog();
        assert.equal(before.catalog_health_status, "stale");
        assert.equal(before.connection_health.status, "ok");
        assert.equal(before.model_descriptors[0].health_status, "stale");
        assert.equal(count, 0);
        const results = await Promise.all(Array.from({ length: 8 }, read));
        assert.ok(results.every(row => row.health_status === "stale" && row.model_id === "previous"));
        await t.waitFor(() => assert.equal(count, 1));
        release();
        await completed(1);
        assert.equal((await read()).health_status, "stale");
        assert.equal(count, 1);
        elapsed += 60_000;
        assert.equal((await read()).model_id, "previous");
        await completed(2);
        elapsed += 60_000;
        assert.equal((await read()).model_id, "previous");
        await completed(3);
        assert.equal((await read()).model_id, "current");
        assert.equal((await read()).health_status, "verified");
        assert.equal(count, 3);
        const [unchanged] = await sql`SELECT model_catalog_json,health_status FROM credentials WHERE id=${excluded}`;
        assert.deepEqual(unchanged.model_catalog_json, ["previous"]);
        assert.equal(unchanged.health_status, "ok");

        elapsed += 2 * 60 * 60_000;
        const pending = new Promise<void>(resolve => { release = resolve; });
        globalThis.fetch = async () => { count++; await pending; return Response.json({ data: [{ id: "late" }] }); };
        assert.equal((await read()).health_status, "stale");
        await t.waitFor(() => assert.equal(count, 4));
        await sql`UPDATE credentials SET model_catalog_json='["manual"]',model_catalog_fetched_at=now() WHERE id=${id}`;
        release();
        await completed(4);
        const [saved] = await sql`SELECT model_catalog_json FROM credentials WHERE id=${id}`;
        assert.deepEqual(saved.model_catalog_json, ["manual"]);
        await sql`UPDATE credentials SET health_status='error' WHERE id=${id}`;
        assert.equal((await getCatalog()).catalog_health_status, "probe_failed");
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });
}
