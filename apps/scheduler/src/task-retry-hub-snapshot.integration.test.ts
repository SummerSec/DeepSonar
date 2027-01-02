import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { canvasScheduleBlocksDispatch } from "./task-schedule.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("Hub force-wake snapshot stale integration requires TEST_DATABASE_URL", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("resume-session Hub force-wake and retry map unresolvable current config to 409 SNAPSHOT_STALE", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_hub_stale_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";
      process.env.DEEPSONAR_MASTER_KEY = "22".repeat(32);

      const [fastifyModule, websocketModule, dbModule, routesModule, credentialsModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./credentials.js"),
      ]);
      const { sql, migrate } = dbModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = fastifyModule.default({ logger: false });
      await app.register(websocketModule.default);
      routesModule.registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID();
      const canvasId = randomUUID();
      const succeededJobId = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'Hub snapshot stale', ${sql.json({ enabled_agent_clis: ["pi"] })})`;
      for (const enqueue of [true, false]) {
        const obsolete = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`,
          payload: { title: "Removed input", content: "Reject obsolete task creation fields", enqueue } });
        assert.equal(obsolete.statusCode, 400, obsolete.payload);
      }
      assert.equal((await sql`SELECT count(*)::int AS n FROM canvases WHERE project_id=${projectId}`)[0].n, 0,
        "rejected task input cannot create a Canvas or Job");
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'Hub snapshot stale', ${sql.json({
          content: "keep-intent",
          network_policy: { allow_egress: false },
        })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json, finished_at)
        VALUES (
          ${succeededJobId}, ${projectId}, ${canvasId}, 'hub_reason', 'succeeded',
          ${sql.json({})}, ${sql.json({ name: "hub_reason" })}, now()
        )`;

      await sql`
        UPDATE role_configs SET agent_cli = 'claude-code', version = version + 1
        WHERE project_id IS NULL
          AND role_id = (SELECT id FROM agent_roles WHERE name = 'hub_reason')`;
      const [hubConfig] = await sql`
        SELECT id FROM role_configs
        WHERE project_id IS NULL
          AND role_id = (SELECT id FROM agent_roles WHERE name = 'hub_reason')`;
      const credentialId = randomUUID();
      const encrypted = credentialsModule.encryptSecret("hub-stale-secret");
      await sql`
        INSERT INTO credentials (
          id, name, kind, provider, project_id, ciphertext, nonce, auth_tag,
          fingerprint, last4, status, agent_cli, settings_config_json
        ) VALUES (
          ${credentialId}, 'hub stale credential', 'llm_provider', 'openai', null,
          ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.auth_tag},
          ${credentialId.slice(0, 16)}, 'hubs', 'active', 'claude-code',
          ${sql.json({ env: { ANTHROPIC_MODEL: "gpt-5.6" } })}
        )`;
      // 项目只启用 pi，唯一凭据却绑定了 claude-code。

      const taskUrl = `/projects/${projectId}/tasks`;
      const taskPayload = { title: "快照冲突", content: "验证入口任务的冻结配置" };
      const eventUrl = `/projects/${projectId}/events`;
      const eventPayload = { source: "ci", event_type: "build", event_id: randomUUID() };
      const jobPayload = { project_id: projectId, type: "explore" };
      const assertStale = async (url: string, payload?: Record<string, unknown>) => {
        const response = await app.inject({ method: "POST", url, payload });
        assert.equal(response.statusCode, 409, `${url} ${response.payload}`);
        const body = response.json();
        assert.equal(body.error_code, "SNAPSHOT_STALE", response.payload);
        assert.equal(body.next_action, "fix-current-configuration");
        assert.deepEqual(body.stale_fields, ["current_snapshot_unresolvable"]);
        assert.equal(body.repair?.code, "provider_credential_cli_mismatch", response.payload);
        assert.equal(body.resolution_error, body.repair.message);
        assert.match(body.resolution_error, /没有兼容当前已启用 Agent CLI 的凭据/);
      };
      await assertStale(`/tasks/${canvasId}/resume-session`);
      const [wakeJob] = await sql`SELECT count(*)::int AS count FROM jobs WHERE canvas_id = ${canvasId}`;
      assert.equal(wakeJob.count, 1, "force-wake must not insert a Hub Job when the snapshot is unresolvable");

      await assertStale(`/tasks/${canvasId}/retry`);
      const [retryJob] = await sql`SELECT id, status FROM jobs WHERE id = ${succeededJobId}`;
      assert.equal(retryJob.status, "succeeded", "retry must not wipe the canvas when the Hub snapshot is unresolvable");

      await t.test("#2067 建单和唤醒返回同一快照诊断，回滚画布、暂停状态和人工输入", async (t) => {
        const messageId = randomUUID();
        const [original] = await sql`SELECT target_json FROM canvases WHERE id=${canvasId}`;
        const [finding] = await sql`INSERT INTO findings(project_id,job_id,fingerprint,title,verify_status)
          VALUES (${projectId},${succeededJobId},'snapshot','评论唤醒','confirmed') RETURNING id`;
        await sql`UPDATE canvases SET target_json=target_json || ${sql.json({
          execution_control: { paused: true }, convergence: { auto_stopped: true, paused_reason: "保留暂停原因" },
        })} WHERE id=${canvasId}`;
        t.after(async () => {
          await sql`DELETE FROM findings WHERE id=${finding.id}`;
          await sql`UPDATE canvases SET target_json=${sql.json(original.target_json)} WHERE id=${canvasId}`;
        });
        const state = () => sql`SELECT id, target_json,
          (SELECT count(*) FROM jobs WHERE project_id=${projectId}) AS jobs,
          (SELECT count(*) FROM canvas_nodes WHERE canvas_id=${canvasId}) AS nodes,
          (SELECT count(*) FROM human_messages WHERE canvas_id=${canvasId}) AS messages,
          (SELECT count(*) FROM finding_comments WHERE finding_id=${finding.id}) AS comments
          FROM canvases WHERE project_id=${projectId}`;
        const before = await state();
        const entries: [string, Record<string, unknown>?][] = [
          [`/tasks/${canvasId}/start`],
          [`/canvases/${canvasId}/convergence/run-hub-now`],
          [`/canvases/${canvasId}/convergence/resume`, { force_hub: true }],
          [eventUrl, eventPayload], [taskUrl, taskPayload], ["/jobs", jobPayload],
          [`/canvases/${canvasId}/messages`, { message_id: messageId, target: { kind: "hub" }, body: "继续任务" }],
          [`/findings/${finding.id}/comments`, { body: "请复查" }],
        ];
        for (const [url, payload] of entries) {
          await assertStale(url, payload);
          assert.deepEqual(await state(), before, url);
        }
        const [audit] = await sql`SELECT error_code FROM audit_logs
          WHERE action='canvas.human_message.create' AND resource_id=${messageId} AND result='error'`;
        assert.equal(audit?.error_code, "SNAPSHOT_STALE");
      });

      // The project default must retain slash-containing catalog IDs through both task entry points.
      const modelId = "vendor/model-a";
      await sql`UPDATE role_configs SET agent_cli = 'pi', model = 'fable' WHERE id = ${hubConfig.id}`;
      await sql`UPDATE credentials SET agent_cli = 'pi', settings_config_json = ${sql.json({
        providers: { custom: { api: "openai-completions", models: [{ id: modelId }] } },
      })} WHERE id = ${credentialId}`;
      await sql`UPDATE role_configs SET runtime_knobs_json=${sql.json({
        stallSec: 300, jobTokenMaxRequests: 80, timeoutSec: 7_200,
      })} WHERE id=${hubConfig.id}`;
      await sql`UPDATE global_settings SET rules_json=rules_json || ${sql.json({
        stallSec: 900, jobTokenMaxRequests: 200, auditTimeoutSec: 18_000, provisionTimeoutSec: 900,
      })} WHERE id='global'`;
      await sql`UPDATE projects SET config_json = ${sql.json({
        enabled_agent_clis: ["pi"], default_agent_cli: "pi",
        default_credential_id: credentialId, default_model_ref: modelId,
        rules: { stallSec: 200, jobTokenMaxRequests: 50, auditTimeoutSec: 5_000 },
      })} WHERE id = ${projectId}`;
      await t.test("#2067 任务预检通过后凭据发生冲突，创建事务回滚", async () => {
        await sql.unsafe(`CREATE FUNCTION mismatch_on_canvas() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE credentials SET agent_cli='claude-code' WHERE name='hub stale credential'; RETURN NEW;
        END $$; CREATE TRIGGER mismatch_on_canvas AFTER INSERT ON canvases FOR EACH ROW EXECUTE FUNCTION mismatch_on_canvas()`);
        try {
          await assertStale(taskUrl, taskPayload);
          assert.equal((await sql`SELECT id FROM canvases WHERE project_id=${projectId}`).length, 1);
        } finally {
          await sql.unsafe("DROP TRIGGER mismatch_on_canvas ON canvases; DROP FUNCTION mismatch_on_canvas()");
        }
      });
      const created = await app.inject({
        method: "POST", url: `/projects/${projectId}/tasks`,
        payload: {
          title: "Pi slash model", content: "Verify the configured model identity", allow_egress: false,
          scheduled_start_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
      assert.equal(created.statusCode, 201, created.payload);
      const { prepareCanvasRetryFkFixture, assertCanvasRetryReferences } = await import("./canvas-retry-fk-fixture.js");
      const fkFixture = await prepareCanvasRetryFkFixture(sql, canvasId, succeededJobId);
      // A failure after the reset must roll the whole transaction back.
      const beforeReset = [...await sql`SELECT * FROM canvas_nodes WHERE canvas_id=${canvasId} ORDER BY id`];
      await sql.unsafe(`CREATE FUNCTION reject_retry_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.payload_json #>> '{trigger,restart}' = 'true' THEN RAISE EXCEPTION 'retry insert fixture'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER reject_retry_fixture BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION reject_retry_fixture()`);
      const rolledBack = await app.inject({ method: "POST", url: `/tasks/${canvasId}/retry` });
      assert.equal(rolledBack.statusCode, 500, rolledBack.payload);
      assert.deepEqual([...await sql`SELECT * FROM canvas_nodes WHERE canvas_id=${canvasId} ORDER BY id`], beforeReset);
      assert.equal((await sql`SELECT status FROM jobs WHERE id=${succeededJobId}`)[0]?.status, "succeeded");
      await assertCanvasRetryReferences(sql, fkFixture, false);
      await sql.unsafe("DROP TRIGGER reject_retry_fixture ON jobs; DROP FUNCTION reject_retry_fixture()");
      await t.test("#2031 手动重试清除旧定时和收敛状态，仅认领重试任务的新 Hub", async () => {
        const { claimPendingJobs } = await import("./dispatcher.js");
        const [control] = await sql`
          SELECT c.target_json, j.status FROM jobs j JOIN canvases c ON c.id = j.canvas_id
          WHERE j.id = ${created.json().job.id}`;
        assert.equal(control.status, "pending");
        assert.equal(canvasScheduleBlocksDispatch(control.target_json), true);
        assert.deepEqual(await claimPendingJobs(), []);

        const [original] = await sql`SELECT target_json FROM canvases WHERE id = ${canvasId}`;
        await sql`UPDATE canvases SET target_json = target_json || ${sql.json({
          schedule: control.target_json.schedule, convergence: { hub_paused: true },
        })} WHERE id = ${canvasId}`;
        const retried = await app.inject({ method: "POST", url: `/tasks/${canvasId}/retry` });
        assert.equal(retried.statusCode, 201, retried.payload);
        assert.equal(retried.json().type, "hub_reason");
        const [state] = await sql`
          SELECT c.target_json, n.body_json->'target' AS root_target
          FROM canvases c JOIN canvas_nodes n ON n.canvas_id = c.id
          WHERE c.id = ${canvasId} AND n.node_type = 'root'`;
        assert.deepEqual(state.target_json, original.target_json);
        assert.deepEqual(state.root_target, original.target_json);
        assert.equal(canvasScheduleBlocksDispatch(state.target_json), false);
        assert.deepEqual((await claimPendingJobs()).map(job => job.id), [retried.json().id]);
      });
      await assertCanvasRetryReferences(sql, fkFixture, true);
      const snapshots = await sql`SELECT id,timeout_sec,agent_snapshot_json FROM jobs WHERE project_id = ${projectId}`;
      assert.equal(snapshots.length, 2);
      const { inspectGatewayRequestBudget, ensureGatewayRequestBudget } = await import("./gateway-request-policy.js");
      const expectedKnobs = {
        rpc_chunking: true, rpc_chunk_bytes: 4 * 1024 * 1024, rpc_max_event_bytes: 8 * 1024 * 1024,
        gateway_model_retries: 29,
        stall_sec: 300, job_token_max_requests: 80, timeout_sec: 7_200, provision_timeout_sec: 900, shell_command_timeout_sec: 300,
        sources: { stallSec: "role", jobTokenMaxRequests: "role", timeoutSec: "role", provisionTimeoutSec: "platform", shellCommandTimeoutSec: "env" },
      };
      for (const row of snapshots) {
        assert.equal(row.agent_snapshot_json.model, modelId);
        assert.equal(row.agent_snapshot_json.upstream_model, modelId);
        assert.equal(row.agent_snapshot_json.pi_provider, "custom");
        assert.deepEqual(row.agent_snapshot_json.runtime_knobs, expectedKnobs);
        assert.equal(row.timeout_sec, expectedKnobs.timeout_sec);
        assert.equal(row.agent_snapshot_json.network_policy.allow_egress, false);
        const expectedPolicy = { version: 1, total_requests: 80, main_requests: 80, background_requests: 0 };
        assert.deepEqual(await inspectGatewayRequestBudget(sql, String(row.id), row.agent_snapshot_json), expectedPolicy);
        await sql.begin(async rawTx => {
          // SAFETY: postgres.js transaction handles have the same tagged-template interface.
          const tx = rawTx as unknown as typeof sql;
          await tx`SELECT id FROM jobs WHERE id=${String(row.id)} FOR UPDATE`;
          assert.deepEqual(await ensureGatewayRequestBudget(tx, String(row.id), row.agent_snapshot_json), expectedPolicy);
        });
      }
      // Automatic Hub wakeups go through the same frozen contract.
      await sql`UPDATE jobs SET status='succeeded',finished_at=now() WHERE canvas_id=${canvasId}`;
      const autoWake = await app.inject({ method: "POST", url: `/tasks/${canvasId}/resume-session` });
      assert.equal(autoWake.statusCode, 200, autoWake.payload);
      const [woken] = await sql`SELECT agent_snapshot_json,timeout_sec FROM jobs WHERE canvas_id=${canvasId} AND status='pending'`;
      assert.ok(woken, autoWake.payload);
      assert.deepEqual(woken.agent_snapshot_json.runtime_knobs, expectedKnobs);
      assert.equal(woken.timeout_sec, expectedKnobs.timeout_sec);

      // A failed restart must roll back the wipe, including original Jobs and graph history.
      const taskA = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`,
        payload: { title: "Retry A", content: "Restart this task independently", allow_egress: false } });
      assert.equal(taskA.statusCode, 201, taskA.payload);
      const aCanvas = String(taskA.json().canvas_id), aJob = String(taskA.json().job.id);
      const taskB = await app.inject({ method: "POST", url: `/projects/${projectId}/tasks`,
        payload: { title: "Independent B", content: "Keep this task unchanged", allow_egress: false } });
      assert.equal(taskB.statusCode, 201, taskB.payload);
      const bCanvas = String(taskB.json().canvas_id);
      // 两个入口都必须清除 Job → Finding → 来源 Job 的引用环，以及原有节点和边。
      for (const [owner, source] of [[aCanvas, aJob], [bCanvas, String(taskB.json().job.id)]]) {
        const [finding] = await sql`INSERT INTO findings(project_id,job_id,fingerprint,title)
          VALUES (${projectId},${source},'retry','任务清理') RETURNING id`;
        const [report] = await sql`INSERT INTO jobs(project_id,canvas_id,finding_id,type,status,agent_snapshot_json)
          VALUES (${projectId},${owner},${finding.id},'report','succeeded','{}') RETURNING id`;
        const [node] = await sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title)
          VALUES (${owner},${report.id},'job','报告') RETURNING id`;
        const edges = await sql`INSERT INTO canvas_edges(canvas_id,from_node_id,to_node_id,edge_type)
          SELECT canvas_id,id,${node.id},'contains' FROM canvas_nodes WHERE canvas_id=${owner} AND node_type='root'`;
        assert.equal(edges.count, 1);
      }
      await sql`UPDATE jobs SET status='failed',finished_at=clock_timestamp() WHERE id=${aJob}`;
      await sql`UPDATE canvas_nodes SET status='failed',updated_at=clock_timestamp() WHERE canvas_id=${aCanvas} AND node_type='root'`;
      const jobsBefore = await sql`SELECT * FROM jobs WHERE canvas_id=${aCanvas} ORDER BY id`;
      const nodesBefore = await sql`SELECT * FROM canvas_nodes WHERE canvas_id=${aCanvas} ORDER BY id`;
      const bBefore = await sql`SELECT * FROM jobs WHERE canvas_id=${bCanvas} ORDER BY id`;
      await sql.unsafe(`CREATE FUNCTION task_retry_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.payload_json #>> '{trigger,restart}' = 'true' THEN RAISE EXCEPTION 'task retry rollback'; END IF;
        RETURN NEW; END $$; CREATE TRIGGER task_retry_failure BEFORE INSERT ON jobs
        FOR EACH ROW EXECUTE FUNCTION task_retry_failure()`);
      const rejected = await app.inject({ method: "POST", url: `/tasks/${aCanvas}/retry` });
      assert.equal(rejected.statusCode, 500, rejected.payload);
      assert.deepEqual(await sql`SELECT * FROM jobs WHERE canvas_id=${aCanvas} ORDER BY id`, jobsBefore);
      assert.deepEqual(await sql`SELECT * FROM canvas_nodes WHERE canvas_id=${aCanvas} ORDER BY id`, nodesBefore);
      await sql.unsafe("DROP TRIGGER task_retry_failure ON jobs; DROP FUNCTION task_retry_failure()");
      const restarted = await app.inject({ method: "POST", url: `/tasks/${aCanvas}/retry` });
      assert.equal(restarted.statusCode, 201, restarted.payload);
      const [newJob] = await sql`SELECT id,status,agent_snapshot_json FROM jobs WHERE canvas_id=${aCanvas}`;
      assert.notEqual(newJob.id, aJob);
      assert.equal(newJob.status, "pending");
      assert.deepEqual(newJob.agent_snapshot_json.runtime_knobs, expectedKnobs);
      assert.deepEqual(await sql`SELECT * FROM jobs WHERE canvas_id=${bCanvas} ORDER BY id`, bBefore,
        "restarting A cannot change another task's execution or history");

      assert.equal((await sql`SELECT id FROM findings WHERE job_id=${aJob}`).length, 0);
      assert.equal((await sql`SELECT id FROM jobs WHERE canvas_id=${aCanvas}`).length, 1);
      const [linked] = await sql`INSERT INTO jobs(project_id,canvas_id,finding_id,type,status,agent_snapshot_json)
        SELECT project_id,${aCanvas},id,'report','succeeded','{}' FROM findings
        WHERE job_id=${String(taskB.json().job.id)} RETURNING id`;
      const deleted = await app.inject({ method: "DELETE", url: `/tasks/${bCanvas}` });
      assert.equal(deleted.statusCode, 200, deleted.payload);
      assert.equal(deleted.json().deleted, true);
      assert.equal((await sql`SELECT id FROM canvases WHERE id=${bCanvas}`).length, 0);
      const [survivor] = await sql`SELECT canvas_id,finding_id FROM jobs WHERE id=${linked.id}`;
      assert.equal(survivor.canvas_id, aCanvas);
      assert.equal(survivor.finding_id, null);

      await t.test("#2067 配置修复后可建单，同一事件只创建一个任务", async () => {
        const job = await app.inject({ method: "POST", url: "/jobs", payload: jobPayload });
        assert.equal(job.statusCode, 201, job.payload);
        const event = await app.inject({ method: "POST", url: eventUrl, payload: eventPayload });
        assert.equal(event.statusCode, 201, event.payload);
        const duplicate = await app.inject({ method: "POST", url: eventUrl, payload: eventPayload });
        assert.equal(duplicate.statusCode, 200, duplicate.payload);
        assert.equal(duplicate.json().duplicated, true);
        assert.equal(duplicate.json().canvas_id, event.json().canvas_id);
        assert.equal(duplicate.json().job.id, event.json().job.id);

        const source = event.json().job.id;
        await sql`UPDATE jobs SET status='succeeded', finished_at=now() WHERE id=${source}`;
        const [finding] = await sql`INSERT INTO findings(project_id,job_id,fingerprint,title,verify_status)
          VALUES (${projectId},${source},'snapshot','评论唤醒','confirmed') RETURNING id`;
        const comment = await app.inject({ method: "POST", url: `/findings/${finding.id}/comments`, payload: { body: "请复查" } });
        assert.equal(comment.statusCode, 201, comment.payload);
        assert.equal(comment.json().hub.hub_queued, true);
        const [saved] = await sql`SELECT c.id FROM finding_comments c JOIN jobs j
          ON j.payload_json #>> '{trigger,comment_id}'=c.id::text WHERE j.id=${comment.json().hub.hub_job_id}`;
        assert.equal(saved?.id, comment.json().id);
      });

      // #490: an archived canvas must answer retry/resume with a stable error_code.
      await sql`UPDATE canvases SET status = 'archived', archived_at = now() WHERE id = ${canvasId}`;
      for (const url of [`/tasks/${canvasId}/retry`, `/tasks/${canvasId}/resume-session`]) {
        const archived = await app.inject({ method: "POST", url });
        assert.equal(archived.statusCode, 409, `${url} ${archived.payload}`);
        assert.equal(archived.json().error_code, "TASK_ARCHIVED", url);
      }
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`,
        ).catch(() => {});
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
    }
  });
}
