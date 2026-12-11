import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { decodeCursor, encodeCursor } from "./pagination.js";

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

      // 故意打乱时间与 ID 的顺序，同微秒记录用 ID 决定先后。
      const jobFixtures = [
        { id: "00000000-0000-4000-8000-000000000001", created_at: "2026-08-04T12:00:00.502789Z" },
        { id: "00000000-0000-4000-8000-000000000002", created_at: "2026-08-04T12:00:00.501456Z" },
        { id: "00000000-0000-4000-8000-000000000003", created_at: "2026-08-04T12:00:00.501456Z" },
        { id: "00000000-0000-4000-8000-000000000004", created_at: "2026-08-04T12:00:00.501923Z" },
        { id: "00000000-0000-4000-8000-000000000005", created_at: "2026-08-04T12:00:00.501123Z" },
      ];
      // 先绑定文本，避免 postgres.js 把 timestamptz 参数转成毫秒精度的 Date。
      for (const fixture of jobFixtures) {
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json, created_at)
          VALUES (
            ${fixture.id}::uuid, ${projectId}::uuid, ${canvasId}::uuid, 'audit', 'succeeded',
            ${sql.json(baseSnapshot)}, ${sql.json({})}, ${fixture.created_at}::text::timestamptz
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
            'open', 'unverified', ${sql.json({ description: `Fact ${index + 1}` })}, ${fixture.created_at}::text::timestamptz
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
          VALUES (${randomUUID()}::uuid, ${originJobId}::uuid, ${index + 1}, 'progress', ${sql.json({ step: index + 1 })}, ${stamp}::text::timestamptz)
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
            ${fixture.created_at}::text::timestamptz
          )`;
      }

      type Fixture = { id: string; created_at: string };
      // 不使用分页路由或游标计算来确定顺序。回读文本也避开 Date 的毫秒精度。
      const stamp = sql`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const cases = [
        { kind: "jobs", url: `/jobs?canvas_id=${canvasId}`, fixtures: jobFixtures, sorted: await sql<Fixture[]>`
          SELECT id, ${stamp} AS created_at FROM jobs WHERE canvas_id = ${canvasId} ORDER BY jobs.created_at DESC, id DESC` },
        { kind: "facts", url: `/canvases/${canvasId}/facts`, fixtures: factFixtures, sorted: await sql<Fixture[]>`
          SELECT id, ${stamp} AS created_at FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'fact'
          ORDER BY canvas_nodes.created_at DESC, id DESC` },
        { kind: "events", url: `/jobs/${originJobId}/events`, fixtures: eventTimestamps.map((created_at, i) => ({ id: insertedEventIds[i], created_at })), sorted: await sql<Fixture[]>`
          SELECT id::text AS id, ${stamp} AS created_at FROM events WHERE job_id = ${originJobId}
          ORDER BY events.created_at ASC, events.id ASC` },
        { kind: "findings", url: `/findings?canvas_id=${canvasId}`, fixtures: findingFixtures, sorted: await sql<Fixture[]>`
          SELECT id, ${stamp} AS created_at FROM findings WHERE project_id = ${projectId} ORDER BY findings.created_at DESC, id DESC` },
      ];
      for (const { kind, url, fixtures, sorted } of cases) {
        const stampsById = (rows: Fixture[]) => new Map(rows.map((row) => [row.id, row.created_at]));
        assert.deepEqual(stampsById(sorted), stampsById(fixtures), `${kind} stored timestamps retain all six digits`);
        for (const limit of [1, 2]) {
          const ids: string[] = [];
          let cursor: string | null = null;
          const separator = url.includes("?") ? "&" : "?";
          do {
            assert.ok(ids.length < sorted.length, `${kind} cursor did not terminate`);
            const pageUrl: string = `${url}${separator}limit=${limit}${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`;
            const res = await app.inject({ method: "GET", url: pageUrl });
            assert.equal(res.statusCode, 200, `${pageUrl} returned ${res.statusCode}: ${res.body}`);
            const body = res.json() as PageResponse<Record<string, unknown>>;
            const expected = sorted.slice(ids.length, ids.length + limit);
            assert.deepEqual(body.items.map((item) => String(item.id)), expected.map((item) => item.id), `${kind} limit=${limit} boundary`);
            for (const item of body.items) assert.equal("cursor_created_at" in item, false, kind);
            ids.push(...body.items.map((item) => String(item.id)));
            assert.equal(body.has_more, ids.length < sorted.length, kind);
            if (body.has_more) {
              const last = expected.at(-1)!;
              assert.deepEqual(decodeCursor(body.next_cursor, kind), { v: 1, kind, ...last }, `${kind} cursor preserves time and ID`);
            } else {
              assert.equal(body.next_cursor, null, kind);
            }
            cursor = body.next_cursor;
          } while (cursor);
          assert.deepEqual(ids, sorted.map((item) => item.id), `${kind} limit=${limit}`);
        }

        const first = fixtures[0];
        const legacyCursor = encodeCursor({ kind, id: first.id, created_at: first.created_at.replace(/\d{3}Z$/, "Z") });
        const separator = url.includes("?") ? "&" : "?";
        const res = await app.inject({ method: "GET", url: `${url}${separator}limit=1&after=${encodeURIComponent(legacyCursor)}` });
        assert.equal(res.statusCode, 400, `${kind} legacy 3-digit ms cursor must return 400`);
        assert.equal((res.json() as { error_code?: string }).error_code, "INVALID_CURSOR", `${kind} error_code`);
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
