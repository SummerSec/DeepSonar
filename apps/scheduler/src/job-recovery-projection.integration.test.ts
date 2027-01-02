import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { z } from "zod";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (testDatabaseUrl) {
  test("人工重跑只归属同一作业的前次失败，详情、运营指标与监控口径一致", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_recovery_projection_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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
      const [{ default: Fastify }, { default: websocket }, { sql, migrate }, { registerRoutes }, { generateToken }] = await Promise.all([
        import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./routes.js"), import("./auth.js"),
      ]);
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const projectId = randomUUID(), otherProject = randomUUID(), canvasId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, '恢复方式投影'), (${otherProject}, '隔离项目')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, '混合历史', ${sql.json({ network_policy: { allow_egress: false } })})`;
      const { encryptSecret } = await import("./credentials.js");
      const { freezeJobRuntimeConfiguration } = await import("./job-runtime-freeze.js");
      const { resolveAgentSnapshotForJob } = await import("./core.js");
      const { freezeAgentSnapshotNetworkPolicy } = await import("./domains/role-runtime-snapshot/index.js");
      const secret = encryptSecret(randomUUID());
      await sql`UPDATE role_configs SET model='local-model', agent_cli='pi' WHERE role_id=(SELECT id FROM agent_roles WHERE name='test')`;
      await sql`INSERT INTO credentials (name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4, status, agent_cli, settings_config_json)
        VALUES ('合成配置', 'llm_provider', 'anthropic', ${projectId}, ${secret.ciphertext}, ${secret.nonce}, ${secret.auth_tag},
          'fixture', 'test', 'active', 'pi', ${sql.json({ provider: 'anthropic', api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:9', models: [{ id: 'local-model' }] })})`;
      const resolved = await freezeAgentSnapshotNetworkPolicy(sql, canvasId, await resolveAgentSnapshotForJob(sql, projectId, "test"));
      const { snapshotWithKnobs } = await freezeJobRuntimeConfiguration(sql, { projectId, type: "test" }, resolved);
      const jobId = randomUUID();
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, error, finished_at, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'test', 'failed', 'PRIVATE_JOB_TEXT', now(), ${JSON.stringify(snapshotWithKnobs)}::text::jsonb)`;
      const { ensureGatewayRequestBudget } = await import("./gateway-request-policy.js");
      await ensureGatewayRequestBudget(sql, jobId, snapshotWithKnobs);
      const { createAttempt, settleAttemptTerminal } = await import("./domains/job-attempt/index.js");
      const { asSqlExecutor } = await import("./db-types.js");
      const [a1, a2, a3] = [randomUUID(), randomUUID(), randomUUID()];
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, outcome_json, finished_at) VALUES
        (${a1}, ${jobId}, 1, 'failed', ${sql.json({ reason: "provision_retry" })}, now()),
        (${a2}, ${jobId}, 2, 'failed', ${sql.json({ reason: "sandbox_start_failed" })}, now()),
        (${a3}, ${jobId}, 3, 'failed', ${sql.json({ reason: "egress_port_conflict" })}, now())`;
      const action = "job.rerun_current";
      // 同一时间的旧审计、错误的目标轮次、拒绝和其他项目的审计都不是本次重跑的证据。
      const binding = { source_attempt_id: a2, target_attempt_no: 3, status: "pending" };
      for (const [project, result, after] of [
        [projectId, "ok", {}], [projectId, "ok", { ...binding, target_attempt_no: 4 }],
        [projectId, "denied", binding], [otherProject, "ok", binding],
        [projectId, "ok", { ...binding, source_attempt_id: a1, target_attempt_no: 2 }],
      ] as const) {
        await sql`INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, project_id, result, after_json)
          VALUES ('user', 'tester', ${action}, 'job', ${jobId}, ${project}, ${result}, ${sql.json(after)})`;
      }
      const issue = async (project: string | null, scopes: string[]) => {
        const token = generateToken();
        await sql`INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
          VALUES (${randomUUID()}, ${project}, ${token.prefix}, ${token.hash}, ${scopes})`;
        return { authorization: `Bearer ${token.plaintext}` };
      };
      const operator = await issue(projectId, ["tasks:read", "jobs:control", "projects:read"]);
      const reader = await issue(projectId, ["tasks:read"]);
      const outside = await issue(otherProject, ["admin"]);
      const global = await issue(null, ["admin"]);
      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      closeApp = () => app.close();
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const path = `/jobs/${jobId}`;
      const post = (route: string, headers = operator) => fetch(`${origin}${path}/${route}`, { method: "POST", headers });
      const get = async (url: string, headers = operator) => {
        const response = await fetch(origin + url, { headers });
        assert.equal(response.status, 200);
        return response.json();
      };
      const attempts = z.array(z.object({ attempt_no: z.number(), failure_reason: z.string().nullable(), recovery: z.string().nullable() }));
      const detailSchema = z.object({ attempts, device_binding: z.object({ attempts }) });
      const opsSchema = z.object({ jobs: z.object({
        failure_reasons: z.array(z.object({ key: z.string(), count: z.number() })),
        manual_recovery: z.object({ manual_rerun: z.number(), recovered: z.number(), ratio: z.number().nullable() }),
      }) });
      const ops = async (headers = operator) => opsSchema.parse(await get("/dashboard/ops", headers)).jobs;
      await t.test("无权限、跨项目和没有成功后继的执行不产生恢复", async () => {
        assert.equal((await post("rerun-current", reader)).status, 403);
        assert.equal((await post("rerun-current", outside)).status, 403);
        assert.equal((await fetch(origin + path, { headers: outside })).status, 403);
        assert.equal((await fetch(origin + "/metrics", { headers: outside })).status, 403);
        assert.deepEqual((await ops(outside)).failure_reasons, []);
        assert.deepEqual((await ops()).manual_recovery, { manual_rerun: 0, recovered: 0, ratio: null });
      });
      await t.test("审计写入失败时回滚入队和执行状态", async () => {
        await sql`CREATE FUNCTION reject_rerun() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$`;
        await sql`CREATE TRIGGER reject_rerun BEFORE INSERT ON audit_logs FOR EACH ROW
          WHEN (NEW.action='job.rerun_current') EXECUTE FUNCTION reject_rerun()`;
        try {
          assert.equal((await post("rerun-current")).status, 500);
          const [job] = await sql`SELECT status, error FROM jobs WHERE id=${jobId}`;
          assert.equal(job.status, "failed");
          assert.equal(job.error, "PRIVATE_JOB_TEXT");
        } finally {
          await sql`DROP TRIGGER reject_rerun ON audit_logs`;
        }
      });
      await t.test("按当前配置重跑，重复入队只留下一个绑定，尚未领取时没有后继", async () => {
        const responses = await Promise.all([post("rerun-current"), post("rerun-current")]);
        assert.deepEqual(responses.map(r => r.status).sort(), [200, 409], (await responses[0].text()).slice(0, 350));
        const rows = await sql`SELECT after_json FROM audit_logs WHERE resource_id=${jobId} AND action=${action}
          AND after_json->>'source_attempt_id'=${a3} AND result='ok'`;
        assert.deepEqual(rows.map(row => row.after_json.target_attempt_no), [4]);
        assert.equal(detailSchema.parse(await get(path)).device_binding.attempts[0].recovery, "none");
      });
      const a4 = String((await createAttempt(sql, jobId)).id);
      await t.test("重跑开始后标明来源，不把在途执行计为成功恢复", async () => {
        const { attempts } = detailSchema.parse(await get(path));
        assert.equal(attempts[0].recovery, null);
        assert.equal(attempts[1].recovery, "manual_rerun");
        assert.equal((await ops()).manual_recovery.ratio, null);
      });
      await sql.begin(async tx => {
        await settleAttemptTerminal(asSqlExecutor(tx), jobId, "failed", { reason: "PRIVATE_ATTEMPT_TEXT" });
        await tx`UPDATE jobs SET status='failed', finished_at=now() WHERE id=${jobId}`;
      });
      await t.test("首次人工重跑又失败，不属于成功恢复；冻结快照重跑同样要求控制权限", async () => {
        assert.equal((await post("rerun", reader)).status, 403);
        assert.equal((await post("rerun", outside)).status, 403);
        assert.equal((await ops()).manual_recovery.recovered, 0);
        const response = await post("rerun");
        assert.equal(response.status, 200, (await response.text()).slice(0, 350));
        assert.equal((await post("rerun")).status, 409);
      });
      await sql.begin(async tx => {
        await createAttempt(asSqlExecutor(tx), jobId);
        await settleAttemptTerminal(asSqlExecutor(tx), jobId, "succeeded");
        await tx`UPDATE jobs SET status='succeeded', finished_at=now() WHERE id=${jobId}`;
      });
      assert.equal((await post("rerun")).status, 409);
      await t.test("执行账本与设备诊断按执行逐条一致，成功轮次不判定", async () => {
        const detail = detailSchema.parse(await get(path, reader));
        for (const rows of [detail.attempts, detail.device_binding.attempts]) {
          assert.deepEqual(rows.map(row => [row.attempt_no, row.failure_reason, row.recovery]), [
            [5, null, null], [4, "other", "manual_rerun"], [3, "egress_port_conflict", "manual_rerun"],
            [2, "sandbox_start_failed", "unknown"], [1, "provision_retry", "auto_provision_retry"],
          ]);
        }
      });
      await t.test("按失败执行统计，直接后继成功且来源确定才进入比例；指标不含原文和身份", async () => {
        const second = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${second}, ${projectId}, ${canvasId}, 'test', 'succeeded', ${sql.json({})})`;
        await sql`INSERT INTO job_attempts (job_id, attempt_no, status, outcome_json, finished_at) VALUES
          (${second}, 1, 'failed', ${sql.json({ reason: "exception" })}, now() - interval '9 days'),
          (${second}, 2, 'failed', ${sql.json({ reason: "provision_retry" })}, now()),
          (${second}, 3, 'succeeded', ${sql.json({})}, now()),
          (${second}, 4, 'failed', ${sql.json({ reason: "sandbox_start_failed" })}, now()),
          (${second}, 5, 'succeeded', ${sql.json({})}, now())`;
        // 重复审计不放大计数，别的作业即使轮次相同也不能继承证据。
        await sql`INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, project_id, after_json)
          SELECT actor_type, actor_id, action, resource_type, resource_id, project_id, after_json FROM audit_logs
          WHERE resource_id=${jobId} AND action='job.rerun' AND after_json->>'source_attempt_id'=${a4}`;
        const summary = await ops();
        assert.deepEqual(summary.manual_recovery, { manual_rerun: 1, recovered: 2, ratio: 0.5 });
        assert.deepEqual(summary.failure_reasons, [
          { key: "provision_retry", count: 2 }, { key: "sandbox_start_failed", count: 2 },
          { key: "egress_port_conflict", count: 1 }, { key: "other", count: 1 },
        ]);
        const response = await fetch(origin + "/metrics", { headers: global });
        assert.equal(response.status, 200);
        const metrics = await response.text();
        assert.match(metrics, /deepsonar_job_attempt_failures_7d\{failure_code="other",recovered="true",recovery="manual_rerun"\} 1/);
        assert.match(metrics, /failure_code="egress_port_conflict",recovered="false",recovery="manual_rerun"/);
        assert.doesNotMatch(metrics + JSON.stringify(summary), new RegExp(`PRIVATE_|${jobId}|${a4}|${projectId}`));
      });
      await t.test("人工重跑的直接后继结果未确认，更晚成功也不能补算为恢复", async () => {
        const before = (await ops()).manual_recovery;
        const id = randomUUID(), source = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${id}, ${projectId}, ${canvasId}, 'test', 'succeeded', ${sql.json({})})`;
        await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, finished_at) VALUES
          (${source}, ${id}, 1, 'failed', now()), (${randomUUID()}, ${id}, 2, 'unknown', now()),
          (${randomUUID()}, ${id}, 3, 'succeeded', now())`;
        await sql`INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, project_id, after_json)
          VALUES ('user', 'tester', ${action}, 'job', ${id}, ${projectId},
            ${sql.json({ status: "pending", source_attempt_id: source, target_attempt_no: 2 })})`;
        const { attempts } = detailSchema.parse(await get(`/jobs/${id}`));
        assert.deepEqual(attempts.map(row => row.recovery), [null, null, "manual_rerun"]);
        assert.deepEqual((await ops()).manual_recovery, before);
      });
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }).catch(() => undefined);
    }
  });
}
