import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { encodeCursor } from "./pagination.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

interface PageResponse<T> {
  items: T[];
  after: string | null;
  next_cursor: string | null;
  has_more: boolean;
}

if (!testDatabaseUrl) {
  test("pagination microsecond keyset integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("jobs/facts/events/findings keyset pagination preserves PostgreSQL microseconds and rejects legacy 3-digit ms cursors", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_pagination_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";
      process.env.AGENT_MODE = "fake";

      const [fastifyModule, websocketModule, dbModule, routesModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID();
      const canvasId = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'Pagination integration', ${sql.json({ rules: { hubEnabled: false } })})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'Pagination canvas', ${sql.json({ network_policy: { allow_egress: false } })})`;

      const baseSnapshot = { name: "audit", role_kind: "role", platform_tools: ["emit_finding", "mark_job_done"] };

      // Timestamps sharing the same millisecond (different non-zero microseconds) and same microsecond (different IDs).
      const jobFixtures = [
        { id: "00000000-0000-4000-8000-000000000001", created_at: "2026-08-04T12:00:00.501123Z" },
        { id: "00000000-0000-4000-8000-000000000002", created_at: "2026-08-04T12:00:00.501456Z" },
        { id: "00000000-0000-4000-8000-000000000003", created_at: "2026-08-04T12:00:00.501456Z" },
        { id: "00000000-0000-4000-8000-000000000004", created_at: "2026-08-04T12:00:00.501923Z" },
        { id: "00000000-0000-4000-8000-000000000005", created_at: "2026-08-04T12:00:00.502789Z" },
      ];
      for (const fixture of jobFixtures) {
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json, created_at)
          VALUES (
            ${fixture.id}::uuid, ${projectId}::uuid, ${canvasId}::uuid, 'audit', 'succeeded',
            ${sql.json(baseSnapshot)}, ${sql.json({})}, ${fixture.created_at}::timestamptz
          )`;
      }

      const originJobId = jobFixtures[0].id;

      // Facts in the same ms / same us.
      const factFixtures = [
        { id: "10000000-0000-4000-8000-000000000001", created_at: "2026-08-04T12:01:00.501100Z" },
        { id: "10000000-0000-4000-8000-000000000002", created_at: "2026-08-04T12:01:00.501500Z" },
        { id: "10000000-0000-4000-8000-000000000003", created_at: "2026-08-04T12:01:00.501500Z" },
        { id: "10000000-0000-4000-8000-000000000004", created_at: "2026-08-04T12:01:00.501987Z" },
      ];
      for (const [index, fixture] of factFixtures.entries()) {
        await sql`
          INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, status, verification_status, body_json, created_at)
          VALUES (
            ${fixture.id}::uuid, ${canvasId}::uuid, ${originJobId}::uuid, 'fact', ${`Fact ${index + 1}`},
            'open', 'unverified', ${sql.json({ description: `Fact ${index + 1}` })}, ${fixture.created_at}::timestamptz
          )`;
      }

      // Events in the same ms / same us (ASC order; previously looped on limit=1 when microseconds != 0).
      const eventTimestamps = [
        "2026-08-04T12:02:00.501111Z",
        "2026-08-04T12:02:00.501555Z",
        "2026-08-04T12:02:00.501555Z",
        "2026-08-04T12:02:00.501999Z",
      ];
      const insertedEventIds: string[] = [];
      for (const [index, stamp] of eventTimestamps.entries()) {
        const [row] = await sql<{ id: string }[]>`
          INSERT INTO events (event_id, job_id, job_seq, type, payload_json, created_at)
          VALUES (${randomUUID()}::uuid, ${originJobId}::uuid, ${index + 1}, 'progress', ${sql.json({ step: index + 1 })}, ${stamp}::timestamptz)
          RETURNING id::text AS id`;
        insertedEventIds.push(row.id);
      }

      // Findings in the same ms / same us.
      const findingFixtures = [
        { id: "20000000-0000-4000-8000-000000000001", created_at: "2026-08-04T12:03:00.501200Z" },
        { id: "20000000-0000-4000-8000-000000000002", created_at: "2026-08-04T12:03:00.501600Z" },
        { id: "20000000-0000-4000-8000-000000000003", created_at: "2026-08-04T12:03:00.501600Z" },
        { id: "20000000-0000-4000-8000-000000000004", created_at: "2026-08-04T12:03:00.501900Z" },
      ];
      for (const [index, fixture] of findingFixtures.entries()) {
        const [node] = await sql<{ id: string }[]>`
          INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (${canvasId}::uuid, ${originJobId}::uuid, 'finding', ${`Finding ${index + 1}`}, 'open', ${sql.json({ severity: "high" })})
          RETURNING id`;
        await sql`
          INSERT INTO findings (id, project_id, job_id, node_id, fingerprint, title, severity, profile, created_at)
          VALUES (
            ${fixture.id}::uuid, ${projectId}::uuid, ${originJobId}::uuid, ${node.id}::uuid,
            ${`fp-${index + 1}`}, ${`Finding ${index + 1}`}, 'high', 'security.vulnerability',
            ${fixture.created_at}::timestamptz
          )`;
      }

      async function walkPages(baseUrl: string, limit: number, maxPages = 20): Promise<Array<Record<string, unknown>>> {
        const collected: Array<Record<string, unknown>> = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          assert.ok(++pages <= maxPages, `pagination for ${baseUrl} exceeded ${maxPages} pages (possible loop)`);
          const sep = baseUrl.includes("?") ? "&" : "?";
          const url: string = `${baseUrl}${sep}limit=${limit}${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`;
          const res = await app.inject({ method: "GET", url });
          assert.equal(res.statusCode, 200, `${url} returned ${res.statusCode}: ${res.body}`);
          const body = res.json() as PageResponse<Record<string, unknown>>;
          for (const item of body.items) {
            assert.equal("cursor_created_at" in item, false, `cursor_created_at must be stripped from ${baseUrl}`);
          }
          collected.push(...body.items);
          if (body.has_more) {
            assert.ok(body.next_cursor, `${url} has_more=true must return next_cursor`);
          } else {
            assert.equal(body.next_cursor, null, `${url} has_more=false must return next_cursor=null`);
          }
          cursor = body.next_cursor;
        } while (cursor);
        return collected;
      }

      // 1. Jobs DESC: limit=1 and limit=2 must match exact order without skipping same-ms rows.
      const expectedJobIds = [...jobFixtures].reverse().map((item) => item.id);
      for (const limit of [1, 2]) {
        const walked = await walkPages(`/jobs?canvas_id=${canvasId}`, limit);
        assert.deepEqual(walked.map((row) => row.id), expectedJobIds, `jobs limit=${limit}`);
      }

      // 2. Facts DESC: limit=1 and limit=2.
      const expectedFactIds = [...factFixtures].reverse().map((item) => item.id);
      for (const limit of [1, 2]) {
        const walked = await walkPages(`/canvases/${canvasId}/facts`, limit);
        assert.deepEqual(walked.map((row) => row.id), expectedFactIds, `facts limit=${limit}`);
      }

      // 3. Events ASC: limit=1 must strictly advance and terminate with exact IDs.
      for (const limit of [1, 2]) {
        const walked = await walkPages(`/jobs/${originJobId}/events`, limit);
        assert.deepEqual(walked.map((row) => String(row.id)), insertedEventIds, `events limit=${limit}`);
      }

      // 4. Findings DESC: limit=1 and limit=2.
      const expectedFindingIds = [...findingFixtures].reverse().map((item) => item.id);
      for (const limit of [1, 2]) {
        const walked = await walkPages(`/findings?canvas_id=${canvasId}`, limit);
        assert.deepEqual(walked.map((row) => row.id), expectedFindingIds, `findings limit=${limit}`);
      }

      // 5. Legacy 3-digit millisecond cursors must deterministically fail closed with 400 INVALID_CURSOR.
      const legacyCases = [
        {
          name: "jobs",
          url: `/jobs?canvas_id=${canvasId}&limit=1&after=${encodeURIComponent(
            encodeCursor({ kind: "jobs", id: jobFixtures[3].id, created_at: "2026-08-04T12:00:00.501Z" }),
          )}`,
        },
        {
          name: "facts",
          url: `/canvases/${canvasId}/facts?limit=1&after=${encodeURIComponent(
            encodeCursor({ kind: "facts", id: factFixtures[3].id, created_at: "2026-08-04T12:01:00.501Z" }),
          )}`,
        },
        {
          name: "events",
          url: `/jobs/${originJobId}/events?limit=1&after=${encodeURIComponent(
            encodeCursor({ kind: "events", id: insertedEventIds[0], created_at: "2026-08-04T12:02:00.501Z" }),
          )}`,
        },
        {
          name: "findings",
          url: `/findings?canvas_id=${canvasId}&limit=1&after=${encodeURIComponent(
            encodeCursor({ kind: "findings", id: findingFixtures[3].id, created_at: "2026-08-04T12:03:00.501Z" }),
          )}`,
        },
      ];
      for (const legacy of legacyCases) {
        const res = await app.inject({ method: "GET", url: legacy.url });
        assert.equal(res.statusCode, 400, `${legacy.name} legacy 3-digit ms cursor must return 400`);
        assert.equal((res.json() as { error_code?: string }).error_code, "INVALID_CURSOR", `${legacy.name} error_code`);
      }
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`).catch(() => {});
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
    }
  });
}
