import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
const sampleVersion = "1.0.0";
const orderSamples = [
  ["report", "succeeded", 1], ["pause-resume", "pending", 0], ["waiting-human", "waiting_human", 0],
  ["cancelled", "cancelled", 0], ["service-recovered", "failed", 1], ["no-contract", "succeeded", 1],
] as const;

if (!testDatabaseUrl) {
  test("dashboard overview (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
  for (const [project, count] of [["web-orders", orderSamples.length], ["web-stock", 1]]) {
    test(`#1824 ${project} ${sampleVersion} 样本 ${count}，通过 0，失败 0，跳过 ${count}`, {
      skip: "未指定 TEST_DATABASE_URL，拒绝使用默认数据库",
    }, () => {});
  }
  test("#1916 dashboard/list/detail parity for paused, pausing, and stale phases (set TEST_DATABASE_URL to run)", {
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
        totals: { projects: number; tasks: number; jobs: number; findings: number; open_needs_human_findings: number };
        calendar_timezone: string;
        distributions: { jobs: Array<{ key: string; count: number }> };
        active_projects: Array<{ id: string; active_jobs: number }>;
      };
      assert.equal(body.calendar_timezone, "Asia/Shanghai");
      assert.ok(body.totals.projects >= 1);
      assert.ok(body.totals.tasks >= 1);
      assert.ok(body.totals.jobs >= 1);
      assert.ok(body.totals.findings >= 1);
      assert.ok(body.totals.open_needs_human_findings >= 0);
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
    }
  });

  test("#1824 合成 Web 预置记录仅经只读接口核对，不执行任务或恢复", async (t) => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const [{ default: Fastify }, { default: websocket }, { migrate, sql }, { registerRoutes },
      { normalizeTaskContract }, { loadTaskOutcomeReport }, { outcomeSarifProperties }, { generateToken }] = await Promise.all([
      import("fastify"), import("@fastify/websocket"), import("../../db.js"), import("../../routes.js"),
      import("@deepsonar/shared-types"), import("../../task-outcome-report.js"), import("../../report-outcome-projection.js"),
      import("../../auth.js"),
    ]);
    await migrate();
    const app = Fastify({ logger: false });
    const orders = randomUUID(), stock = randomUUID();
    const projects = [orders, stock];
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    try {
      await sql`INSERT INTO projects (id, name) VALUES (${orders}, 'web-orders'), (${stock}, 'web-stock')`;
      const fixtures = [];
      for (const projectId of [stock, orders]) {
        const token = generateToken();
        await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
          VALUES ('只读样本', ${projectId}, ${token.prefix}, ${token.hash}, ${["projects:read", "tasks:read"]})`;
        const read = async (url: string, expectedStatus = 200) => {
          const response = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token.plaintext}` } });
          assert.equal(response.statusCode, expectedStatus, url);
          return response.json();
        };
        const name = projectId === orders ? "web-orders" : "web-stock";
        const samples = projectId === orders ? orderSamples : [orderSamples[0]];
        const environment = { software: name, version: sampleVersion };
        const ids: string[] = [];
        const jobIds: string[] = [];
        let passed = 0;
        for (const [key, status, reportCount] of samples) {
          const title = `${name} ${sampleVersion} · ${key}`;
          await t.test(title, async () => {
            const id = randomUUID(), jobId = randomUUID();
            ids.push(id);
            jobIds.push(jobId);
            const contract = key === "no-contract" ? {} : { task_contract: normalizeTaskContract({
              schema_version: 1, template_id: "engineering", template_version: 1, objective: "汇总本地示例页",
              targets: [name], scope: [name], acceptance: ["保留原始数量"], evidence: ["页面正文"],
              stop_conditions: ["完成汇总"], required_actions: ["read"], allowed_actions: ["read"],
            }) };
            const target = { content: title, target_environment: environment, ...contract,
              execution_control: { paused: status === "pending" } };
            const active = status === "pending" || status === "waiting_human";
            await sql`INSERT INTO canvases (id, project_id, title, target_json)
              VALUES (${id}, ${projectId}, ${title}, ${sql.json(target)})`;
            await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status)
              VALUES (${id}, 'root', ${title}, ${status === "succeeded" ? "succeeded" : "active"})`;
            await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at, error)
              VALUES (${jobId}, ${projectId}, ${id}, 'analyze', ${status}, ${sql.json(contract)}, '2026-12-20T10:00:00Z',
                ${status === "pending" ? null : "2026-12-20T10:00:00Z"}, ${active ? null : "2026-12-20T10:05:00Z"},
                ${status === "failed" ? "示例服务暂不可用" : null})`;

            const check = async (lastId: string, lastStatus: string, paused: boolean, count: number) => {
              const job = (await read(`/jobs/${lastId}`)).job;
              assert.deepEqual([job.project_id, job.canvas_id, job.status], [projectId, id, lastStatus]);
              if (lastStatus === "failed") assert.equal(job.error, "示例服务暂不可用");
              const history = await read(`/jobs?project_id=${projectId}&canvas_id=${id}`);
              assert.deepEqual(history.items.map((row: { id: string; status: string }) => [row.id, row.status]),
                lastId === jobId ? [[jobId, lastStatus]] : [[lastId, lastStatus], [jobId, "failed"]]);
              const list = await read(`/projects/${projectId}/canvases`);
              const item = list.find((row: { id: string }) => row.id === id);
              assert.deepEqual([item.last_job_id, item.last_job_status], [lastId, lastStatus]);
              const summary = (await read(`/canvases/${id}/summary`)).canvas;
              assert.equal(summary.project_id, projectId);
              for (const row of [item, summary]) {
                assert.equal(row.title, title);
                assert.deepEqual(row.target_json.target_environment, environment);
                assert.equal(row.target_json.execution_control.paused, paused);
                assert.equal(row.execution_state, paused ? "paused" : "running");
                assert.equal(row.root_status, lastStatus === "succeeded" ? "succeeded" : "active");
                assert.equal(row.report_status, count ? "succeeded" : null);
                assert.equal(row.job_count, lastId === jobId ? 1 : 2);
                assert.equal(row.active_count, Number(active));
                assert.equal(row.execution_active_count, Number(lastStatus === "waiting_human"));
                assert.equal(row.pending_count, Number(lastStatus === "pending"));
                assert.equal(row.has_running_job, false);
              }
              const reports = await read(`/canvases/${id}/reports`);
              assert.equal(reports.length, count);
              const project = await read(`/projects/${projectId}/reports?canvas_id=${id}`);
              assert.deepEqual(project.tasks.map((row: { canvas_id: string }) => row.canvas_id), [id]);
              assert.deepEqual(project.tasks[0].task_reports, reports);
              assert.deepEqual(await read(`/canvases/${id}/reports`), reports);
              if (count) {
                const report = reports[0];
                assert.deepEqual([report.project_id, report.canvas_id, report.version, report.status], [projectId, id, 1, "succeeded"]);
                const outcome = report.summary_json.task_outcome;
                assert.equal(outcome.task_contract_sha256 === null, key === "no-contract");
                if (key === "no-contract") assert.equal(outcome.task_assessment, "not_assessed");
              }
            };
            // 同一任务的前后记录由夹具写入。没有调用继续、恢复、生成报告等操作。
            let lastId = jobId;
            if (key === "pause-resume") {
              await check(jobId, "pending", true, 0);
              await sql`UPDATE canvases SET target_json=jsonb_set(target_json, '{execution_control,paused}', 'false') WHERE id=${id}`;
            }
            if (key === "service-recovered") {
              await check(jobId, "failed", false, 0);
              lastId = randomUUID();
              jobIds.push(lastId);
              await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at)
                VALUES (${lastId}, ${projectId}, ${id}, 'analyze', 'succeeded', ${sql.json(contract)},
                  '2026-12-20T10:06:00Z', '2026-12-20T10:06:00Z', '2026-12-20T10:07:00Z')`;
              await sql`UPDATE canvas_nodes SET status='succeeded' WHERE canvas_id=${id} AND node_type='root'`;
            }
            if (reportCount) {
              const task_outcome = outcomeSarifProperties(await loadTaskOutcomeReport(sql, id, projectId));
              await sql`INSERT INTO task_reports (canvas_id, project_id, version, status, input_uri, input_sha256, summary_json)
                VALUES (${id}, ${projectId}, 1, 'succeeded', ${`sample/${id}/input`}, ${"a".repeat(64)}, ${sql.json({ task_outcome })})`;
              await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status)
                VALUES (${id}, 'report', ${title}, 'succeeded')`;
            }
            await check(lastId, reportCount ? "succeeded" : status, false, reportCount);
            passed++;
          });
        }
        t.diagnostic(`${name} ${sampleVersion} 样本 ${samples.length}，通过 ${passed}，失败 ${samples.length - passed}，跳过 0。真实运行质量未评估。`);
        fixtures.push({ projectId, name, samples, ids, jobIds, read });
      }

      // 双方各有成功任务和报告后，再用同一对只读身份核对访问边界及汇总。
      const [inventory, ordersView] = fixtures;
      for (const [own, other] of [[inventory, ordersView], [ordersView, inventory]]) {
        const { projectId, name, samples, ids, jobIds, read } = own;
        await t.test(`${name} ${sampleVersion} 只读身份不能查看 ${other.name} 的详情和报告`, async () => {
          assert.equal((await read(`/projects/${projectId}`)).name, name);
          for (const url of [`/projects/${other.projectId}`, `/projects/${other.projectId}/reports`,
            `/jobs/${other.jobIds[0]}`, `/canvases/${other.ids[0]}/summary`, `/canvases/${other.ids[0]}/reports`]) {
            assert.equal((await read(url, 403)).error_code, "PROJECT_MISMATCH", url);
          }
        });
        const overview: import("./overview.js").DashboardOverview = await read("/dashboard/overview");
        const jobs = projectId === orders ? 7 : 1;
        assert.deepEqual(overview.totals, {
          projects: 1,
          tasks: samples.length,
          jobs,
          findings: 0,
          open_needs_human_findings: 0,
          below_threshold_findings: 0,
          excluded_or_archived_findings: 0,
        });
        assert.deepEqual(overview.active_projects.map(row => [row.id, row.name, row.task_count]), [[projectId, name, samples.length]]);
        assert.ok(overview.recent_activity.length > 0);
        for (const row of overview.recent_activity) {
          assert.equal(row.project_id, projectId);
          assert.equal(row.project_name, name);
          assert.ok(row.canvas_id && ids.includes(row.canvas_id));
          assert.ok((row.kind === "task" ? ids : jobIds).includes(row.id));
          assert.ok(!row.title.includes(other.name));
        }
        assert.deepEqual(Object.fromEntries(overview.distributions.jobs.filter(row => row.count).map(row => [row.key, row.count])),
          projectId === orders ? { succeeded: 3, pending: 1, waiting_human: 1, cancelled: 1, failed: 1 } : { succeeded: 1 });
        const list = await read(`/projects/${projectId}/canvases`);
        const ownIds = [...ids].sort();
        assert.deepEqual(list.map((row: { id: string }) => row.id).sort(), ownIds);
        assert.deepEqual(list.map((row: { title: string }) => row.title).sort(),
          samples.map(([key]) => `${name} ${sampleVersion} · ${key}`).sort());
        const reports = await read(`/projects/${projectId}/reports`);
        assert.deepEqual(reports.tasks.map((row: { canvas_id: string }) => row.canvas_id).sort(), ownIds);
        assert.equal(reports.project_id, projectId);
        for (const task of reports.tasks) {
          const [key, , count] = samples[ids.indexOf(task.canvas_id)];
          assert.equal(task.title, `${name} ${sampleVersion} · ${key}`);
          assert.equal(task.task_reports.length, count);
          for (const report of task.task_reports) assert.deepEqual([report.project_id, report.canvas_id], [projectId, task.canvas_id]);
        }
        const [total] = await sql`SELECT count(*)::int AS n FROM task_reports WHERE project_id=${projectId}`;
        assert.equal(total.n, projectId === orders ? 3 : 1);
      }
    } finally {
      await sql`DELETE FROM api_tokens WHERE project_id=ANY(${projects}::uuid[])`;
      await sql`DELETE FROM task_reports WHERE project_id=ANY(${projects}::uuid[])`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id=ANY(${projects}::uuid[]))`;
      await sql`DELETE FROM jobs WHERE project_id=ANY(${projects}::uuid[])`;
      await sql`DELETE FROM canvases WHERE project_id=ANY(${projects}::uuid[])`;
      await deleteProjectsLeavingAuditShells(sql, projects);
      await app.close();
    }
  });

  test("#1916 dashboard/list/detail parity for paused, pausing, and stale phases", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const [{ default: Fastify }, { default: websocket }, { migrate, sql }, { registerRoutes }, { generateToken }] = await Promise.all([
      import("fastify"),
      import("@fastify/websocket"),
      import("../../db.js"),
      import("../../routes.js"),
      import("../../auth.js"),
    ]);
    await migrate();
    const app = Fastify({ logger: false });
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const token = generateToken();
    const createdCanvasIds: string[] = [];
    const read = async (url: string) => {
      const response = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${token.plaintext}` },
      });
      assert.equal(response.statusCode, 200, `${url}: ${response.payload}`);
      return response.json();
    };

    try {
      await sql`INSERT INTO projects (id, name, status) VALUES (${projectId}, 'parity-1916', 'active')`;
      await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('只读对账-1916', ${projectId}, ${token.prefix}, ${token.hash}, ${["projects:read", "tasks:read"]})`;

      const fixtures: Array<{
        key: string;
        target: { execution_control?: { paused: boolean }; schedule?: { start_at: string } };
        rootStatus: string | null;
        reportStatus: string | null;
        jobs: Array<{ status: string; started: boolean; finished: boolean }>;
        expectedExecutionState: "paused" | "pausing" | "running";
        expectedExecutionActive: number;
        expectedPending: number;
      }> = [
        {
          key: "paused-pending",
          target: { execution_control: { paused: true } },
          rootStatus: "active",
          reportStatus: null,
          jobs: [{ status: "pending", started: false, finished: false }],
          expectedExecutionState: "paused",
          expectedExecutionActive: 0,
          expectedPending: 1,
        },
        {
          key: "paused-empty",
          target: { execution_control: { paused: true } },
          rootStatus: null,
          reportStatus: null,
          jobs: [],
          expectedExecutionState: "paused",
          expectedExecutionActive: 0,
          expectedPending: 0,
        },
        {
          key: "pausing-waiting-human",
          target: { execution_control: { paused: true } },
          rootStatus: "active",
          reportStatus: null,
          jobs: [{ status: "waiting_human", started: true, finished: false }],
          expectedExecutionState: "pausing",
          expectedExecutionActive: 1,
          expectedPending: 0,
        },
        {
          key: "pausing-parallel-drain",
          target: { execution_control: { paused: true } },
          rootStatus: "active",
          reportStatus: null,
          jobs: [
            { status: "running", started: true, finished: false },
            { status: "pending", started: false, finished: false },
          ],
          expectedExecutionState: "pausing",
          expectedExecutionActive: 1,
          expectedPending: 1,
        },
        {
          key: "failed-stale-generating",
          target: {},
          rootStatus: "active",
          reportStatus: "generating",
          jobs: [{ status: "failed", started: true, finished: true }],
          expectedExecutionState: "running",
          expectedExecutionActive: 0,
          expectedPending: 0,
        },
        {
          key: "succeeded-stale-analysis-complete",
          target: {},
          rootStatus: "analysis_complete",
          reportStatus: null,
          jobs: [{ status: "succeeded", started: true, finished: true }],
          expectedExecutionState: "running",
          expectedExecutionActive: 0,
          expectedPending: 0,
        },
        {
          key: "completed-report",
          target: {},
          rootStatus: "active",
          reportStatus: "succeeded",
          jobs: [{ status: "succeeded", started: true, finished: true }],
          expectedExecutionState: "running",
          expectedExecutionActive: 0,
          expectedPending: 0,
        },
        {
          key: "scheduled-waiting",
          target: { schedule: { start_at: "2099-01-01T00:00:00.000Z" } },
          rootStatus: "pending",
          reportStatus: null,
          jobs: [{ status: "pending", started: false, finished: false }],
          expectedExecutionState: "running",
          expectedExecutionActive: 0,
          expectedPending: 1,
        },
        {
          key: "cancelled-started",
          target: {},
          rootStatus: "active",
          reportStatus: null,
          jobs: [{ status: "cancelled", started: true, finished: true }],
          expectedExecutionState: "running",
          expectedExecutionActive: 0,
          expectedPending: 0,
        },
      ];

      const canvasByKey = new Map<string, string>();
      for (const fixture of fixtures) {
        const canvasId = randomUUID();
        createdCanvasIds.push(canvasId);
        canvasByKey.set(fixture.key, canvasId);
        await sql`INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${canvasId}, ${projectId}, ${fixture.key}, ${sql.json(fixture.target)})`;
        if (fixture.rootStatus) {
          await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status)
            VALUES (${canvasId}, 'root', ${fixture.key}, ${fixture.rootStatus})`;
        }
        if (fixture.reportStatus) {
          await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status)
            VALUES (${canvasId}, 'report', ${fixture.key}, ${fixture.reportStatus})`;
        }
        for (const job of fixture.jobs) {
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at)
            VALUES (${randomUUID()}, ${projectId}, ${canvasId}, 'analyze', ${job.status}, ${sql.json({})},
              '2026-12-20T10:00:00Z', ${job.started ? "2026-12-20T10:01:00Z" : null},
              ${job.finished ? "2026-12-20T10:05:00Z" : null})`;
        }
      }

      const list = await read(`/projects/${projectId}/canvases`) as Array<Record<string, unknown>>;
      for (const fixture of fixtures) {
        const canvasId = canvasByKey.get(fixture.key)!;
        const listItem = list.find((row) => row.id === canvasId);
        assert.ok(listItem, `${fixture.key} missing from list`);
        const detail = (await read(`/canvases/${canvasId}`)).canvas as Record<string, unknown>;
        for (const row of [listItem, detail]) {
          assert.equal(row.execution_state, fixture.expectedExecutionState, `${fixture.key} execution_state`);
          assert.equal(row.execution_active_count, fixture.expectedExecutionActive, `${fixture.key} execution_active_count`);
          assert.equal(row.pending_count, fixture.expectedPending, `${fixture.key} pending_count`);
          assert.equal(row.active_count, fixture.expectedExecutionActive + fixture.expectedPending, `${fixture.key} active_count`);
        }
      }

      const overview = await read("/dashboard/overview") as import("./overview.js").DashboardOverview;
      assert.equal(overview.totals.tasks, fixtures.length);
      const taskBuckets = Object.fromEntries(
        overview.distributions.tasks.filter((bucket) => bucket.count > 0).map((bucket) => [bucket.key, bucket.count]),
      );
      assert.deepEqual(taskBuckets, {
        paused: 2,
        pausing: 2,
        running: 1,
        failed: 1,
        unfinished: 1,
        completed: 1,
        idle: 1,
      });
    } finally {
      await sql`DELETE FROM api_tokens WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id = ANY(${createdCanvasIds}::text[])`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await app.close();
    }
  });

  test("#1995 GET /dashboard/overview open_needs_human_findings filters by open dispositions while keeping raw verify_status distribution", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const [
      { default: Fastify },
      { default: websocket },
      { migrate, sql },
      { registerRoutes },
      { generateToken },
    ] = await Promise.all([
      import("fastify"),
      import("@fastify/websocket"),
      import("../../db.js"),
      import("../../routes.js"),
      import("../../auth.js"),
    ]);
    await migrate();
    const app = Fastify({ logger: false });
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const jobId = randomUUID();
    const openFindingId = randomUUID();
    const archivedFindingId = randomUUID();
    const confirmedVulnFindingId = randomUUID();
    const token = generateToken();

    try {
      await sql`INSERT INTO projects (id, name, status) VALUES (${projectId}, 'overview-open-needs-human', 'active')`;
      await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('overview-1995-readonly', ${projectId}, ${token.prefix}, ${token.hash}, ${["projects:read"]})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'overview-1995-task', ${sql.json({})})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded', ${sql.json({})})`;
      await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title, verify_status, disposition)
        VALUES
          (${openFindingId}, ${projectId}, ${jobId}, ${`fp-open-${canvasId}`}, 'open needs_human', 'needs_human', 'open'),
          (${archivedFindingId}, ${projectId}, ${jobId}, ${`fp-archived-${canvasId}`}, 'archived needs_human', 'needs_human', 'archived'),
          (${confirmedVulnFindingId}, ${projectId}, ${jobId}, ${`fp-confirmed-vuln-${canvasId}`}, 'confirmed_vuln needs_human', 'needs_human', 'confirmed_vuln')`;

      const readOverview = async () => {
        const res = await app.inject({
          method: "GET",
          url: "/dashboard/overview",
          headers: { authorization: `Bearer ${token.plaintext}` },
        });
        assert.equal(res.statusCode, 200, res.payload);
        return res.json<import("./overview.js").DashboardOverview>();
      };

      const first = await readOverview();
      assert.equal(first.totals.findings, 2);
      assert.equal(first.totals.excluded_or_archived_findings, 1);
      assert.equal(first.distributions.findings.find((item) => item.key === "needs_human")?.count, 2);
      assert.equal(first.totals.open_needs_human_findings, 1);

      await sql`UPDATE findings SET disposition = 'archived' WHERE id = ${openFindingId}`;
      const second = await readOverview();
      assert.equal(second.totals.findings, 1);
      assert.equal(second.totals.excluded_or_archived_findings, 2);
      assert.equal(second.distributions.findings.find((item) => item.key === "needs_human")?.count, 1);
      assert.equal(second.totals.open_needs_human_findings, 0);
    } finally {
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM api_tokens WHERE project_id = ${projectId}`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await app.close();
    }
  });

  after(async () => {
    const { sql } = await import("../../db.js");
    await sql.end({ timeout: 5 });
  });
}
