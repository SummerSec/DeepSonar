import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("dashboard overview (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("GET /dashboard/overview returns P0 totals from the live tables", async (t) => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const [{ default: Fastify }, { default: websocket }, { migrate, sql }, { registerRoutes }] = await Promise.all([
      import("fastify"),
      import("@fastify/websocket"),
      import("../../db.js"),
      import("../../routes.js"),
    ]);
    await migrate();
    const app = Fastify({ logger: false });
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const jobId = randomUUID();
    try {
      await sql`INSERT INTO projects (id, name, status) VALUES (${projectId}, 'overview project', 'active')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json, created_at)
        VALUES (${canvasId}, ${projectId}, 'overview task', ${sql.json({})}, ${"2026-08-19T01:00:00.000Z"})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({})}, ${"2026-08-19T01:05:00.000Z"}, ${"2026-08-19T01:06:00.000Z"})`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, verify_status, created_at)
        VALUES (${randomUUID()}, ${projectId}, ${jobId}, ${`fp-${canvasId}`}, 'demo finding', 'pending', ${"2026-08-19T01:10:00.000Z"})`;

      const response = await app.inject({ method: "GET", url: "/dashboard/overview" });
      assert.equal(response.statusCode, 200, response.payload);
      const body = JSON.parse(response.payload) as {
        totals: { projects: number; tasks: number; jobs: number; findings: number };
        calendar_timezone: string;
        distributions: { jobs: Array<{ key: string; count: number }> };
        active_projects: Array<{ id: string; active_jobs: number }>;
      };
      assert.equal(body.calendar_timezone, "Asia/Shanghai");
      assert.ok(body.totals.projects >= 1);
      assert.ok(body.totals.tasks >= 1);
      assert.ok(body.totals.jobs >= 1);
      assert.ok(body.totals.findings >= 1);
      assert.ok((body.distributions.jobs.find((item) => item.key === "running")?.count ?? 0) >= 1);
      assert.ok(body.active_projects.some((project) => project.id === projectId && project.active_jobs >= 1));
      await t.test("#1825 相邻账期按观测时间只计一次，期前未确认遵守项目与任务范围", async (t) => {
        const { registerDashboardRoutes } = await import("./routes.js");
        const { projectScopeHook } = await import("../../project-scope-hook.js");
        const scoped = Fastify({ logger: false });
        let scopes = ["projects:read", "tasks:read"];
        scoped.addHook("onRequest", async (req) => {
          req.actor = { type: "api_token", id: null, name: "测试", projectId, scopes };
        });
        scoped.addHook("preHandler", projectScopeHook);
        registerDashboardRoutes(scoped);
        const otherProject = randomUUID(), otherCanvas = randomUUID(), otherJob = randomUUID();
        t.after(async () => {
          await scoped.close();
          await sql`DELETE FROM jobs WHERE project_id = ${otherProject}`;
          await sql`DELETE FROM canvases WHERE project_id = ${otherProject}`;
          await deleteProjectsLeavingAuditShells(sql, [otherProject]);
        });
        await sql`INSERT INTO projects (id, name) VALUES (${otherProject}, '其他项目')`;
        await sql`INSERT INTO canvases (id, project_id, title) VALUES (${otherCanvas}, ${otherProject}, '其他任务')`;
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, agent_snapshot_json)
          VALUES (${otherJob}, ${otherProject}, ${otherCanvas}, 'review', '{}')`;
        for (const [project, job] of [[projectId, jobId], [otherProject, otherJob]]) {
          const attempt = randomUUID();
          await sql`INSERT INTO job_attempts (id, job_id, attempt_no) VALUES (${attempt}, ${job}, 1)`;
          await sql`INSERT INTO job_usage_ledger
            (job_id, project_id, attempt_id, effect_id, request_no, provider, settlement_status, source, observed_at)
            VALUES
              (${job}, ${project}, ${attempt}, 'test.1', 1, 'sample', 'unknown', 'gateway_error', '2026-08-18 15:59:59.999999Z'),
              (${job}, ${project}, ${attempt}, 'test.2', 2, 'sample', 'not_reported', 'gateway_stream', '2026-08-18 16:00:00Z'),
              (${job}, ${project}, ${attempt}, 'test.3', 3, 'sample', 'settled', 'gateway_response', '2026-08-18 17:00:00Z')`;
        }
        const query = async (day: string, extra = "") => {
          const res = await scoped.inject({ method: "GET", url: `/dashboard/usage?period=custom&from=${day}&to=${day}${extra}` });
          assert.equal(res.statusCode, 200, res.payload);
          return res.json<import("./usage.js").DashboardUsage>();
        };
        const first = await query("2026-08-18");
        const second = await query("2026-08-19");
        assert.deepEqual([first.totals.requests, second.totals.requests], [1, 2]);
        assert.equal(first.totals.unknown, 1);
        assert.equal(second.totals.not_reported, 1);
        assert.equal(second.reconciliation.settled_zero, 1);
        assert.deepEqual(second.reconciliation.prior, { unknown: 1, not_reported: 0 });
        assert.deepEqual(second.tasks.map(item => item.canvas_id), [canvasId]);
        assert.deepEqual(second.reconciliation.affected_tasks.map(item => item.canvas_id), [canvasId]);
        assert.deepEqual((await query("2026-08-19")).reconciliation, second.reconciliation);
        assert.ok((await query("2026-08-19", `&canvas_id=${canvasId}`)).task_context_trend);
        const get = (query: string) => scoped.inject({ method: "GET", url: `/dashboard/usage?${query}` });
        assert.equal((await get(`canvas_id=${otherCanvas}`)).statusCode, 403);
        assert.equal((await get(`project_id=${otherProject}`)).statusCode, 403);
        scopes = ["projects:read"];
        const summary = await query("2026-08-19");
        assert.deepEqual(summary.totals, second.totals);
        assert.deepEqual(summary.reconciliation, { ...second.reconciliation, affected_tasks: [] });
        assert.equal(second.task_details_visible, true);
        assert.equal(summary.task_details_visible, false);
        assert.deepEqual(summary.tasks, []);
        assert.doesNotMatch(JSON.stringify(summary), /canvas_id|overview task|task_context_trend|last_observed_at/);
        for (const id of [canvasId, otherCanvas, randomUUID()]) {
          const denied = await get(`canvas_id=${id}`);
          assert.equal(denied.statusCode, 403);
          assert.equal(denied.json().error_code, "USAGE_SCOPE_DENIED");
        }
        scopes = ["tasks:read"];
        assert.equal((await get("period=day")).statusCode, 403);
        scopes = ["admin"];
        const history = await query("2026-08-18");
        assert.deepEqual(history.reconciliation.affected_tasks.map(item => item.canvas_id), [canvasId]);
        assert.deepEqual(history.reconciliation.prior, { unknown: 0, not_reported: 0 });
      });
    } finally {
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await app.close();
      await sql.end({ timeout: 5 });
    }
  });
}
