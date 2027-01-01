import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("canvas lifecycle projections (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("list/detail/summary/delta share the lifecycle rollup across active, terminal, and null transitions", async (t) => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const [{ default: Fastify }, { default: websocket }, { migrate, sql }, { registerRoutes }] = await Promise.all([
      import("fastify"),
      import("@fastify/websocket"),
      import("./db.js"),
      import("./routes.js"),
    ]);
    await migrate();
    const app = Fastify({ logger: false });
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const fields = ["active_count", "job_count", "has_running_job", "started_at", "ended_at", "root_status", "report_status",
      "last_terminal_job_id", "last_terminal_job_status"] as const;
    const read = async (path: string): Promise<Record<string, any>> => {
      const response = await app.inject({ method: "GET", url: path });
      assert.equal(response.statusCode, 200, `${path}: ${response.payload}`);
      return JSON.parse(response.payload) as Record<string, any>;
    };
    const lifecycle = (row: Record<string, any>): Record<string, any> =>
      Object.fromEntries(fields.map((field) => [field, row[field]]));

    try {
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'lifecycle projection integration')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json, created_at)
        VALUES (${canvasId}, ${projectId}, 'lifecycle', ${sql.json({})}, '2026-08-05T00:00:00Z')`;
      await t.test("#1821 任务跨页按结束时间聚合，并发同刻结束时按创建时间和 ID 稳定选取同一项", async (t) => {
        t.after(async () => { await sql`DELETE FROM jobs WHERE canvas_id = ${canvasId}`; });
        const { loadDashboardOverview } = await import("./domains/dashboard/overview.js");
        const assertBucket = async (expected: string) => {
          const { distributions } = await loadDashboardOverview(projectId);
          assert.deepEqual(distributions.tasks.filter(({ count }) => count), [{ key: expected, count: 1 }]);
        };
        const [lowerId, winnerId, earlierId] = [randomUUID(), randomUUID(), randomUUID()].sort();
        const newestId = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at)
          VALUES
            (${earlierId}, ${projectId}, ${canvasId}, 'review', 'succeeded', '{}', '2026-08-05 01:01Z', '2026-08-05 01:01Z', '2026-08-05 01:06Z'),
            (${lowerId}, ${projectId}, ${canvasId}, 'review', 'succeeded', '{}', '2026-08-05 01:02Z', '2026-08-05 01:02Z', '2026-08-05 01:06Z'),
            (${winnerId}, ${projectId}, ${canvasId}, 'review', 'orphan', '{}', '2026-08-05 01:02Z', '2026-08-05 01:02Z', '2026-08-05 01:06Z'),
            (${newestId}, ${projectId}, ${canvasId}, 'review', 'succeeded', '{}', '2026-08-05 01:04Z', '2026-08-05 01:04Z', '2026-08-05 01:05Z')`;
        const jobsPath = `/jobs?canvas_id=${canvasId}&limit=1`;
        const first = await read(jobsPath);
        assert.equal(first.items[0].id, newestId);
        assert.equal((await read(`${jobsPath}&cursor=${first.next_cursor}`)).items[0].id, winnerId);
        const listPath = `/projects/${projectId}/canvases`;
        const item = (await read(listPath))[0];
        assert.equal(item.last_job_id, newestId);
        assert.equal(item.last_job_status, "succeeded");
        for (const row of [
          item, (await read(`/canvases/${canvasId}`)).canvas,
          (await read(`/canvases/${canvasId}/summary`)).canvas,
          await read(`/canvases/${canvasId}/delta?since=0`), (await read(listPath))[0],
        ]) {
          assert.equal(row.last_terminal_job_id, winnerId);
          assert.equal(row.last_terminal_job_status, "orphan");
        }
        await assertBucket("failed");
        const [next] = await sql`INSERT INTO jobs (project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at)
          VALUES (${projectId}, ${canvasId}, 'review', 'waiting_human', '{}', '2026-08-05 01:07Z', '2026-08-05 01:07Z') RETURNING id`;
        await assertBucket("running");
        const waiting = (await read(listPath))[0];
        assert.equal(waiting.last_terminal_job_status, "orphan");
        assert.equal(waiting.active_count, 1);
        assert.equal(waiting.ended_at, null);
        await sql`UPDATE jobs SET status = 'failed', finished_at = '2026-08-05 01:08Z' WHERE id = ${next.id}`;
        await assertBucket("failed");
        const [retry] = await sql`INSERT INTO jobs (project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at)
          VALUES (${projectId}, ${canvasId}, 'review', 'running', '{}', '2026-08-05 01:09Z', '2026-08-05 01:09Z') RETURNING id`;
        await assertBucket("running");
        const running = (await read(listPath))[0];
        assert.equal(running.last_terminal_job_status, "failed");
        assert.equal(running.has_running_job, true);
        assert.equal(running.ended_at, null);
        await sql`UPDATE jobs SET status = 'succeeded', finished_at = '2026-08-05 01:10Z' WHERE id = ${retry.id}`;
        await assertBucket("unfinished");
        assert.equal((await read(listPath))[0].last_terminal_job_status, "succeeded");
        const delta = await read(`/canvases/${canvasId}/delta?since=0`);
        assert.equal(delta.last_terminal_job_id, retry.id);
        assert.equal(delta.last_terminal_job_status, "succeeded");
        const [node] = await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
          VALUES (${canvasId}, 'report', '示例报告', 'succeeded', '{}') RETURNING id`;
        await assertBucket("completed");
        assert.equal((await read(listPath))[0].report_status, "succeeded");
        await sql`DELETE FROM canvas_nodes WHERE id = ${node.id}`;
      });
      await t.test("#1822 未收尾任务只读诊断覆盖反序、异常态、暂停、等待人工、未结清外部效果与补报告收口", async (t) => {
        t.after(async () => {
          await sql`DELETE FROM job_usage_ledger WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
          await sql`DELETE FROM job_tokens WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
          await sql`DELETE FROM job_attempt_effects WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
          await sql`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
          await sql`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
          await sql`DELETE FROM jobs WHERE canvas_id = ${canvasId}`;
          await sql`UPDATE canvases SET status = 'active', archived_at = NULL, target_json = ${sql.json({})} WHERE id = ${canvasId}`;
        });
        const listOne = async () => (await read(`/projects/${projectId}/canvases?status=all`))[0];
        const detailOne = async () => (await read(`/canvases/${canvasId}`)).canvas;
        const assertNoInternalFields = (row: Record<string, any>) => {
          assert.equal(Object.hasOwn(row, "waiting_human_count"), false, "对外响应不得透传内部字段 waiting_human_count");
          assert.equal(Object.hasOwn(row, "has_unsettled_effect"), false, "对外响应不得透传内部字段 has_unsettled_effect");
        };

        // A 先创建后结束成功，B 后创建先结束失败，无完成记录/报告
        const jobA = randomUUID();
        const jobB = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at)
          VALUES
            (${jobA}, ${projectId}, ${canvasId}, 'audit', 'succeeded', '{}', '2026-08-06 01:00Z', '2026-08-06 01:00Z', '2026-08-06 01:10Z'),
            (${jobB}, ${projectId}, ${canvasId}, 'audit', 'failed', '{}', '2026-08-06 01:02Z', '2026-08-06 01:02Z', '2026-08-06 01:05Z')`;
        for (const row of [await listOne(), await detailOne()]) {
          assertNoInternalFields(row);
          const d = row.unfinished_diagnostic;
          assert.equal(d.kind, "succeeded_unreported");
          assert.equal(d.created_vs_finished_diverged, true);
          assert.equal(d.last_terminal_job_id, jobA);
          assert.equal(d.last_terminal_job_status, "succeeded");
          assert.equal(d.last_created_job_id, jobB);
          assert.equal(d.last_created_job_status, "failed");
          assert.equal(d.read_only, true);
          assert.equal(d.authorizes_retry, false);
        }

        // 未结清外部效果优先
        const [attempt] = await sql`INSERT INTO job_attempts (job_id, attempt_no, status, phase, finished_at)
          VALUES (${jobA}, 1, 'succeeded', 'terminal', '2026-08-06 01:10Z') RETURNING id`;
        await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status, replay_policy)
          VALUES (${attempt.id}, ${jobA}, 'eff-1', 'sandbox_command', 'effect_pending', 'never')`;
        assert.equal((await listOne()).unfinished_diagnostic.kind, "unsettled_effect");
        await sql`DELETE FROM job_attempt_effects WHERE attempt_id = ${attempt.id}`;

        // 失败 / 失联 / 超时 / 取消（保持 jobA 终态不变，另插探针行按合法状态顺序验证）
        const jobStatusProbe = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at)
          VALUES (${jobStatusProbe}, ${projectId}, ${canvasId}, 'audit', 'failed', '{}', '2026-08-06 01:03Z', '2026-08-06 01:03Z', '2026-08-06 01:11Z')`;
        for (const [st, expectedKind] of [
          ["failed", "interrupted"],
          ["orphan", "interrupted"],
          ["timeout", "interrupted"],
          ["cancelled", "cancelled_unreported"],
        ] as const) {
          await sql`UPDATE jobs SET status = ${st} WHERE id = ${jobStatusProbe}`;
          const d = (await listOne()).unfinished_diagnostic;
          assert.equal(d.kind, expectedKind);
          assert.equal(d.authorizes_retry, false);
        }

        // 暂停门禁
        await sql`UPDATE canvases SET target_json = ${sql.json({ execution_control: { paused: true } })} WHERE id = ${canvasId}`;
        assert.equal((await listOne()).unfinished_diagnostic.kind, "paused");
        await sql`UPDATE canvases SET target_json = ${sql.json({})} WHERE id = ${canvasId}`;

        // 等待人工：裸 waiting_human（无开放人工请求或恢复移交回执）归为待核对
        const jobC = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at)
          VALUES (${jobC}, ${projectId}, ${canvasId}, 'audit', 'waiting_human', '{}', '2026-08-06 01:12Z', '2026-08-06 01:12Z')`;
        const unattributedRow = await listOne();
        assert.equal(unattributedRow.open_human_request_count, 0);
        assert.equal(unattributedRow.answered_human_resume_count, 0);
        assert.equal(unattributedRow.platform_recovery_wait_count, 0);
        assert.equal(unattributedRow.unfinished_diagnostic.kind, "waiting_state_unattributed");
        assert.equal(unattributedRow.unfinished_diagnostic.owner, "平台管理员");

        // 补入真实开放 human_requests 后：开放计数为 1，诊断转为 waiting_human
        const [jobCAttempt] = await sql`INSERT INTO job_attempts (job_id, attempt_no, status)
          VALUES (${jobC}, 1, 'active') RETURNING id`;
        const humanEventId = `evt-human-${randomUUID()}`;
        await sql`INSERT INTO events (job_id, event_id, job_seq, attempt_id, type, payload_json)
          VALUES (${jobC}, ${humanEventId}, 1, ${jobCAttempt.id}, 'human', ${sql.json({ reason: "需要测试环境确认" })})`;
        await sql`INSERT INTO human_requests (id, source_event_id, project_id, canvas_id, job_id, attempt_id, payload_json, status)
          VALUES (${randomUUID()}, ${humanEventId}, ${projectId}, ${canvasId}, ${jobC}, ${jobCAttempt.id}, ${sql.json({ reason: "需要测试环境确认" })}, 'open')`;
        for (const row of [await listOne(), await detailOne()]) {
          assertNoInternalFields(row);
          assert.equal(row.open_human_request_count, 1);
          assert.equal(row.answered_human_resume_count, 0);
          assert.equal(row.platform_recovery_wait_count, 0);
          assert.equal(row.unfinished_diagnostic.kind, "waiting_human");
          assert.equal(row.unfinished_diagnostic.owner, "任务负责人");
        }
        await sql`DELETE FROM human_requests WHERE job_id = ${jobC}`;
        await sql`DELETE FROM events WHERE job_id = ${jobC}`;
        await sql`DELETE FROM job_attempts WHERE job_id = ${jobC}`;
        await sql`DELETE FROM jobs WHERE id = ${jobC}`;

        // active_count=0 + 最后运行终止 + 报告标签仍 generating：列表与详情均不得声称仍在执行或无需处理
        await sql`DELETE FROM jobs WHERE id = ${jobStatusProbe}`;
        const jobFailedProbe = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, started_at, finished_at)
          VALUES (${jobFailedProbe}, ${projectId}, ${canvasId}, 'audit', 'failed', '{}', '2026-08-06 01:03Z', '2026-08-06 01:03Z', '2026-08-06 01:11Z')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
          VALUES (${canvasId}, 'report', '陈旧生成中标签', 'generating', '{}')`;
        for (const row of [await listOne(), await detailOne()]) {
          const d = row.unfinished_diagnostic;
          assert.equal(d.kind, "interrupted");
          assert.notEqual(d.owner, "无需处理");
          assert.doesNotMatch(d.stop_reason, /正在生成报告/);
          assert.match(d.missing_evidence ?? "", /历史标签「generating」，当前无活动运行/);
        }

        // 恢复为成功并补入有效报告 -> 收口为 none（移除失败探针，由原 succeeded jobA 作为最近终态）
        await sql`DELETE FROM jobs WHERE id = ${jobFailedProbe}`;
        await sql`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'report'`;
        assert.equal((await listOne()).unfinished_diagnostic.kind, "succeeded_unreported");
        // 仅含待核实网关用量时：列表与详情一致剔除内部字段，不宣称账目已结清
        const [usageToken] = await sql`INSERT INTO job_tokens(job_id,project_id,token_prefix,token_hash,max_requests,expires_at,status)
          VALUES(${jobA},${projectId},${"fixture-" + randomUUID()},${"hash-" + randomUUID()},10,now()+interval '1 hour','revoked') RETURNING id`;
        const usageEffectId = "gateway_model_request:1";
        await sql`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status,
            resource_identity_json,intent_json,settlement_json)
          VALUES(${attempt.id},${jobA},${usageEffectId},'gateway_model_request','unknown',
            ${sql.json({ job_token_id: String(usageToken.id), request_no: 1 })},${sql.json({ workload: "main" })},
            ${sql.json({ result: "unknown_effect" })})`;
        await sql`INSERT INTO job_usage_ledger(job_id,project_id,attempt_id,job_token_id,effect_id,request_no,
            provider,settlement_status,source,workload)
          VALUES(${jobA},${projectId},${attempt.id},${usageToken.id},${usageEffectId},1,
            'openai','unknown','gateway_error','main')`;
        for (const row of [await listOne(), await detailOne()]) {
          assertNoInternalFields(row);
          assert.equal(row.unfinished_diagnostic.kind, "succeeded_unreported");
          assert.equal(row.unfinished_diagnostic.authorizes_retry, false);
          assert.doesNotMatch(row.unfinished_diagnostic.stop_reason, /(?<!不代表)所有账目已结清/);
        }
        await sql`UPDATE canvases SET status = 'archived', archived_at = now() WHERE id = ${canvasId}`;
        for (const row of [await listOne(), await detailOne()]) {
          assertNoInternalFields(row);
          assert.equal(row.unfinished_diagnostic.kind, "none");
          assert.match(row.unfinished_diagnostic.stop_reason, /任务已归档，停止调度/);
          assert.doesNotMatch(row.unfinished_diagnostic.stop_reason, /所有账目已结清/);
        }
        await sql`UPDATE canvases SET status = 'active', archived_at = NULL WHERE id = ${canvasId}`;
        await sql`DELETE FROM job_usage_ledger WHERE attempt_id = ${attempt.id}`;
        await sql`DELETE FROM job_tokens WHERE id = ${usageToken.id}`;
        await sql`DELETE FROM job_attempt_effects WHERE attempt_id = ${attempt.id}`;
        await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
          VALUES (${canvasId}, 'report', '报告', 'succeeded', '{}')`;
        assert.equal((await listOne()).unfinished_diagnostic.kind, "none");
      });
      const [job] = await sql`
        INSERT INTO jobs (project_id, canvas_id, type, status, agent_snapshot_json, started_at)
        VALUES (${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({})}, '2026-08-05T01:00:00.000Z')
        RETURNING id`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
        VALUES
          (${canvasId}, ${job.id}, 'root', 'root', 'running', ${sql.json({ summary: 'active' })}),
          (${canvasId}, ${job.id}, 'report', 'report', 'pending', ${sql.json({ summary: 'pending' })}),
          (${canvasId}, ${job.id}, 'job', 'review job', 'running', ${sql.json({
            type: 'review', role: 'review', ui_color: '#ABCDEF', summary: 'role job',
          })}),
          (${canvasId}, ${job.id}, 'intent', 'review intent', 'pending', ${sql.json({
            role: 'review', ui_color: 'not-a-color', summary: 'role intent',
          })})`;

      const listActive = (await read(`/projects/${projectId}/canvases?status=all`))[0] as Record<string, any>;
      await t.test("日期范围与任务状态共同筛选，保留实际运行标记，包含起点并排除终点", async () => {
        const list = (status: string, from: string, before: string) =>
          read(`/projects/${projectId}/canvases?status=${status}&time_from=${from}&time_before=${before}`);
        const start = "2026-08-05T00:00:00.000Z";
        const end = "2026-08-06T00:00:00.000Z";
        const matches = await list("active", start, end);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].id, canvasId);
        assert.equal(matches[0].has_running_job, true);
        assert.deepEqual(await list("archived", start, end), []);
        assert.deepEqual(await list("active", "2026-08-04T00:00:00.000Z", start), []);
      });
      const detailActive = (await read(`/canvases/${canvasId}`)).canvas as Record<string, any>;
      const findingNode = randomUUID(), findingId = randomUUID();
      await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,body_json)
        VALUES(${findingNode},${canvasId},${job.id},'finding','historic',${sql.json({ finding_id: randomUUID() })})`;
      await sql`INSERT INTO findings(id,project_id,job_id,node_id,fingerprint,title)
        VALUES(${findingId},${projectId},${job.id},${findingNode},${findingId},'historic')`;
      const summaryResponse = await read(`/canvases/${canvasId}/summary`);
      const summaryActive = summaryResponse.canvas as Record<string, any>;
      const deltaActive = await read(`/canvases/${canvasId}/delta?since=0`);
      for (const response of [listActive, detailActive, summaryActive, deltaActive]) {
        assert.deepEqual(lifecycle(response), {
          active_count: 1,
          job_count: 1,
          has_running_job: true,
          started_at: "2026-08-05T01:00:00.000Z",
          ended_at: null,
          root_status: "running",
          report_status: "pending",
          last_terminal_job_id: null,
          last_terminal_job_status: null,
        });
      }
      for (const nodes of [summaryResponse.nodes, deltaActive.upsert_nodes]) {
        const linked = nodes.find((node: Record<string, unknown>) => node.id === findingNode);
        assert.equal(linked.body_json.finding_id, findingId);
      }
      const summaryRoleJob = summaryResponse.nodes.find((node: Record<string, any>) => node.node_type === "job");
      const summaryRoleIntent = summaryResponse.nodes.find((node: Record<string, any>) => node.node_type === "intent");
      assert.equal(summaryRoleJob.body_json.ui_color, "#abcdef");
      assert.equal(Object.hasOwn(summaryRoleIntent.body_json, "ui_color"), false);
      const deltaRoleJob = deltaActive.upsert_nodes.find((node: Record<string, any>) => node.node_type === "job");
      const deltaRoleIntent = deltaActive.upsert_nodes.find((node: Record<string, any>) => node.node_type === "intent");
      assert.equal(deltaRoleJob.body_json.ui_color, "#abcdef");
      assert.equal(Object.hasOwn(deltaRoleIntent.body_json, "ui_color"), false);
      const activeRevision = deltaActive.upper_revision;

      const [roleJobNode] = await sql`
        SELECT id FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'job'`;
      await sql`
        UPDATE canvas_nodes SET body_json = ${sql.json({
          type: 'review', role: 'review', ui_color: '#FEDCBA', summary: 'role job updated',
        })} WHERE id = ${roleJobNode.id}`;
      const colorDelta = await read(`/canvases/${canvasId}/delta?since=${activeRevision}`);
      const colorRoleJob = colorDelta.upsert_nodes.find((node: Record<string, any>) => node.node_type === "job");
      assert.equal(colorRoleJob.body_json.ui_color, "#fedcba");

      await sql`UPDATE jobs SET status = 'succeeded', finished_at = '2026-08-05T01:05:00.000Z' WHERE id = ${job.id}`;
      await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE canvas_id = ${canvasId} AND node_type IN ('root', 'report')`;
      const listTerminal = (await read(`/projects/${projectId}/canvases?status=all`))[0] as Record<string, any>;
      const detailTerminal = (await read(`/canvases/${canvasId}`)).canvas as Record<string, any>;
      const summaryTerminal = (await read(`/canvases/${canvasId}/summary`)).canvas as Record<string, any>;
      const deltaTerminal = await read(`/canvases/${canvasId}/delta?since=${activeRevision}`);
      for (const response of [listTerminal, detailTerminal, summaryTerminal, deltaTerminal]) {
        assert.deepEqual(lifecycle(response), {
          active_count: 0,
          job_count: 1,
          has_running_job: false,
          started_at: "2026-08-05T01:00:00.000Z",
          ended_at: "2026-08-05T01:05:00.000Z",
          root_status: "succeeded",
          report_status: "succeeded",
          last_terminal_job_id: job.id,
          last_terminal_job_status: "succeeded",
        });
      }
      const terminalRevision = deltaTerminal.upper_revision;

      await sql`
        INSERT INTO jobs (project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${projectId}, ${canvasId}, 'review', 'pending', ${sql.json({})})`;
      await sql`UPDATE canvas_nodes SET status = 'running' WHERE canvas_id = ${canvasId} AND node_type = 'root'`;
      await sql`UPDATE canvas_nodes SET status = 'generating' WHERE canvas_id = ${canvasId} AND node_type = 'report'`;
      const deltaNull = await read(`/canvases/${canvasId}/delta?since=${terminalRevision}`);
      assert.deepEqual(lifecycle(deltaNull), {
        active_count: 1,
        job_count: 2,
        has_running_job: false,
        started_at: "2026-08-05T01:00:00.000Z",
        ended_at: null,
        root_status: "running",
        report_status: "generating",
        last_terminal_job_id: job.id,
        last_terminal_job_status: "succeeded",
      });
      await t.test("task lists separate only settled project knowledge history without writing Canvas state", async () => {
        const historyProjectId = randomUUID();
        const otherProjectId = randomUUID();
        const projects = [historyProjectId, otherProjectId];
        const digest = "a".repeat(64);
        const addCanvas = async (state: string, options: {
          unlinked?: boolean; archived?: boolean; jobStatus?: string; unsettled?: boolean;
          reviewPending?: boolean; otherProject?: boolean; ordinary?: boolean; targetMismatch?: boolean;
        } = {}) => {
          const id = randomUUID(), workId = randomUUID();
          await sql`INSERT INTO canvases (id,project_id,title,trigger_source,trigger_event_id,target_json,status,archived_at)
            VALUES (${id},${historyProjectId},'knowledge list fixture',${options.ordinary ? 'manual' : 'project_knowledge'},
              ${workId},${sql.json({ knowledge_work_id: options.targetMismatch ? randomUUID() : workId })},
              ${options.archived ? 'archived' : 'active'},${options.archived ? new Date() : null})`;
          await sql`INSERT INTO project_knowledge_work (id,project_id,trigger_key,state,canvas_id,governance_hash)
            VALUES (${workId},${options.otherProject ? otherProjectId : historyProjectId},${workId},${state},
              ${options.unlinked ? null : id},${digest})`;
          if (options.jobStatus) {
            const [job] = await sql`INSERT INTO jobs (project_id,canvas_id,type,status,agent_snapshot_json)
              VALUES (${historyProjectId},${id},'code',${options.jobStatus},'{}') RETURNING id`;
            if (options.unsettled) {
              const [attempt] = await sql`INSERT INTO job_attempts (job_id,attempt_no,status) VALUES (${job.id},1,'failed') RETURNING id`;
              await sql`INSERT INTO job_attempt_effects (job_id,attempt_id,effect_kind,effect_id,status)
                VALUES (${job.id},${attempt.id},'fixture','fixture','unknown')`;
            }
            if (options.reviewPending) {
              await sql`INSERT INTO project_knowledge_proposals (project_id,work_id,action,state,revision,maker_job_id,
                  idempotency_key,request_digest,input_digest,reason)
                VALUES (${historyProjectId},${workId},'create','review_pending',1,${job.id},${randomUUID()},${digest},${digest},'fixture')`;
            }
          }
          return id;
        };
        const list = `/projects/${historyProjectId}/canvases`;
        const ids = async (query = "") => (await read(list + query) as unknown as Array<{id: string}>)
          .map(row => row.id).sort();
        try {
          for (const id of projects) await sql`INSERT INTO projects (id,name) VALUES (${id},'knowledge history fixture')`;
          const history = [await addCanvas('blocked', { jobStatus: 'failed' }), await addCanvas('cancelled'),
            await addCanvas('completed'), await addCanvas('blocked', { unlinked: true })].sort();
          const visible = [await addCanvas('pending', { jobStatus: 'failed' }), await addCanvas('running'),
            await addCanvas('blocked', { jobStatus: 'waiting_human' }), await addCanvas('blocked', { jobStatus: 'failed', unsettled: true }),
            await addCanvas('blocked', { jobStatus: 'succeeded', reviewPending: true }),
            await addCanvas('blocked', { unlinked: true, jobStatus: 'failed' }),
            await addCanvas('blocked', { otherProject: true }), await addCanvas('blocked', { ordinary: true }),
            await addCanvas('blocked', { targetMismatch: true })].sort();
          const archived = await addCanvas('cancelled', { archived: true });
          assert.deepEqual(await ids(), visible);
          assert.deepEqual(await ids('?status=active'), visible);
          assert.deepEqual(await ids('?status=knowledge_history'), history);
          assert.deepEqual(await ids('?status=archived'), [archived]);
          assert.deepEqual(await ids('?status=all'), [...visible, ...history, archived].sort());
          const detail = (await read(`/canvases/${history[0]}`)).canvas;
          assert.equal(detail.status, 'active');
          assert.equal(detail.archived_at, null);
          assert.deepEqual(await ids('?status=knowledge_history'), history);
        } finally {
          await sql`DELETE FROM project_knowledge_proposals WHERE project_id=${historyProjectId}`;
          await sql`DELETE FROM project_knowledge_work WHERE project_id=ANY(${projects}::uuid[])`;
          await sql`DELETE FROM jobs WHERE project_id=${historyProjectId}`;
          await sql`DELETE FROM canvases WHERE project_id=${historyProjectId}`;
          await deleteProjectsLeavingAuditShells(sql, projects);
        }
      });
    } finally {
      await sql`DELETE FROM canvas_edges WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM jobs WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await app.close();
      await sql.end({ timeout: 5 });
    }
  });
}
