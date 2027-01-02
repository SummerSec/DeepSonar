import type { MigrationConnection } from "./migration-runner.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import postgres from "postgres";
import { z } from "zod";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("Job rerun integration requires TEST_DATABASE_URL", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("resume and rerun-current preserve history while governing snapshot identity", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_rerun_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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

      const [
        fastifyModule,
        websocketModule,
        dbModule,
        routesModule,
        coreModule,
        snapshotModule,
        attemptModule,
        dispatcherModule,
        credentialsModule,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./core.js"),
        import("./domains/role-runtime-snapshot/index.js"),
        import("./domains/job-attempt/index.js"),
        import("./dispatcher.js"),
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
      const canvasId = `rerun-${randomUUID()}`;
      const roleId = randomUUID();
      const roleConfigId = randomUUID();
      const roleName = `rerun_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'Job rerun integration', ${sql.json({
          // #674: project image/identity strategy removed; governed model/CLI
          // live on the global RoleConfig below so resume can still 409 on drift.
        })})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'Job rerun integration', ${sql.json({
          network_policy: { allow_egress: false },
        })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({ marker: "keep-root" })})`;
      const { allocateRoleUiColor } = await import("./role-colors.js");
      await sql.begin(async tx => {
        const color = await allocateRoleUiColor(tx as unknown as typeof sql);
        await tx`INSERT INTO agent_roles (id, name, title, description, builtin, kind, ui_color)
          VALUES (${roleId}, ${roleName}, 'Rerun fixture', 'Issue 202 fixture', false, 'role', ${color})`;
      });
      await sql`
        INSERT INTO role_configs (id, role_id, project_id, agent_cli, model)
        VALUES (${roleConfigId}, ${roleId}, NULL, 'pi', 'model-a')`;

      // #757: explicit models require actual eligible credentials. Two CLI pins
      // make the global CLI preference meaningful without changing account ownership.
      const baselineCredentialId = randomUUID();
      const dshCredentialId = randomUUID();
      const encrypted = credentialsModule.encryptSecret("rerun-integration-secret");
      for (const [id, cli, provider, settings] of [
        [baselineCredentialId, "pi", "anthropic", {
          provider: "anthropic", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9",
          models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-current" }],
        }],
        [dshCredentialId, "dsh", "openai", {
          config: "llm-pi-ai:\n  providers:\n    openai:\n      api: openai-responses\n      baseURL: http://127.0.0.1:9\n      models:\n        - id: model-a\nagent-default-model:\n  provider: openai\n  model: model-a\n",
        }],
      ] as const) {
        await sql`INSERT INTO credentials (
          id, name, kind, provider, project_id, ciphertext, nonce, auth_tag,
          fingerprint, last4, status, agent_cli, settings_config_json
        ) VALUES (${id}, ${`rerun-${cli}`}, 'llm_provider', ${provider}, ${projectId},
          ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.auth_tag},
          ${id.slice(0, 16)}, 'cret', 'active', ${cli}, ${sql.json(settings)})`;
      }

      const { freezeJobRuntimeConfiguration } = await import("./job-runtime-freeze.js");
      const currentSnapshot = async (targetCanvasId = canvasId) => {
        const resolved = await snapshotModule.freezeAgentSnapshotNetworkPolicy(sql, targetCanvasId,
          await coreModule.resolveAgentSnapshotForJob(sql, projectId, roleName));
        return (await freezeJobRuntimeConfiguration(sql, { projectId, type: roleName }, resolved)).snapshotWithKnobs;
      };
      // Normalize postgres.js Result arrays before comparing the persisted
      // JSONB snapshot with the creation-time value.
      const baselineSnapshot = JSON.parse(
        JSON.stringify(await currentSnapshot()),
      ) as Awaited<ReturnType<typeof currentSnapshot>>;
      await t.test("#1119 actual create 500 records failures and pauses PostgreSQL claims with bounded backoff", async () => {
        const { runCreateFailureDispatchFixture } = await import("./dispatch-create-circuit.fixture.js");
        await runCreateFailureDispatchFixture(sql, projectId, roleName, baselineSnapshot);
      });
      await t.test("#1032 Claude credential refusal persists through actual Dispatcher failure", async () => {
        const { runCredentialRefusalDispatchFixture } = await import("./dispatch-credential-refusal.fixture.js");
        await runCredentialRefusalDispatchFixture(sql, projectId, roleName, baselineSnapshot);
      });
      await t.test("#1181 Management creation requires authenticated human consent and never grants effect replay", async () => {
        const { issueUserSession, hashPassword } = await import("./users.js");
        const { readPtyContinuationConsent } = await import("./domains/job-lifecycle/pty-continuation-consent.js");
        const secret=hashPassword(randomUUID());
        const [adminUser]=await sql`INSERT INTO users(username,password_hash,password_salt,role,status)
          VALUES('pty-consent-admin',${secret.hash},${secret.salt},'admin','active') RETURNING id`;
        const [operator]=await sql`INSERT INTO users(username,password_hash,password_salt,role,status)
          VALUES('pty-consent-operator',${secret.hash},${secret.salt},'operator','active') RETURNING id`;
        const adminSession=await issueUserSession(String(adminUser.id)), operatorSession=await issueUserSession(String(operator.id));
        const body={project_id:projectId,type:"explore",title:"offline checkpoint consent fixture",
          payload:{content:"Inspect only the supplied offline fixture.",network_policy:{allow_egress:false}},
          pty_continuation:"checkpoint_once"};
        const counts=async()=>({
          jobs:(await sql`SELECT id FROM jobs WHERE project_id=${projectId}`).length,
          canvases:(await sql`SELECT id FROM canvases WHERE project_id=${projectId}`).length,
        });
        const before=await counts();
        for(const headers of [{},{authorization:"Bearer "+operatorSession.token}]) {
          const denied=await app.inject({method:"POST",url:"/jobs",headers,payload:body});
          assert.equal(denied.statusCode,403,denied.payload);
          assert.equal(denied.json().error_code,"PTY_CONTINUATION_CONSENT_DENIED");
          assert.deepEqual(await counts(),before);
        }
        const headers={authorization:"Bearer "+adminSession.token};
        const denied=await app.inject({method:"POST",url:"/jobs",headers,payload:{...body,type:roleName}});
        assert.equal(denied.statusCode,409,denied.payload);
        assert.deepEqual(await counts(),before);
        for(const key of ["runtime_evidence","runtime_activity","dispatched_prompt"]) {
          const reserved=await app.inject({method:"POST",url:"/jobs",headers,
            payload:{...body,payload:{...body.payload,[key]:"untrusted"}}});
          assert.equal(reserved.statusCode,409,reserved.payload);
          assert.equal(reserved.json().error_code,"PTY_CONTINUATION_CONSENT_DENIED");
          assert.deepEqual(await counts(),before);
        }
        const [exploreConfig]=await sql`SELECT rc.id,rc.agent_cli,rc.model FROM role_configs rc JOIN agent_roles r ON r.id=rc.role_id
          WHERE r.name='explore' AND rc.project_id IS NULL`;
        assert.ok(exploreConfig);
        try {
          await sql`UPDATE role_configs SET agent_cli='pi',model='model-a' WHERE id=${exploreConfig.id}`;
          const accepted=await app.inject({method:"POST",url:"/jobs",headers,payload:body});
          assert.equal(accepted.statusCode,201,accepted.payload);
          const id=String(accepted.json().id);
          const consent=await readPtyContinuationConsent(sql,id);
          assert.ok(consent);
          assert.equal(consent.actor_user_id,String(adminUser.id));
          const [created]=await sql`SELECT status,agent_snapshot_json FROM jobs WHERE id=${id}`;
          assert.equal(created.status,"pending");
          assert.equal(created.agent_snapshot_json.job_replay_policy.replay_policy,"never");
          assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${id}`).length,0);
          // Explicit successful rerun is not an automatic recovery; it must
          // invalidate the original consent and never add an Attempt by itself.
          await sql`UPDATE jobs SET status='failed',finished_at=now() WHERE id=${id}`;
          const manual=await app.inject({method:"POST",url:"/jobs/"+id+"/rerun-current",headers});
          assert.equal(manual.statusCode,200,manual.payload);
          assert.equal(await readPtyContinuationConsent(sql,id),null);
          assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${id}`).length,0);
          await sql`UPDATE jobs SET status='cancelled',finished_at=now() WHERE id=${id}`;
        } finally {
          await sql`UPDATE role_configs SET agent_cli=${exploreConfig.agent_cli},model=${exploreConfig.model}
            WHERE id=${exploreConfig.id}`;
        }
      });
      const attemptIdentity = (
        snapshot: Awaited<ReturnType<typeof currentSnapshot>>,
      ) => ({
        agent_cli: snapshot.agent_cli,
        adapter_id: snapshot.agent_runtime.adapter_id,
        adapter_version: snapshot.agent_runtime.adapter_version,
        runtime_image_ref: snapshot.runtime_image.image_ref,
        ...(snapshot.runtime_image_key ? { runtime_image_key: snapshot.runtime_image_key } : {}),
      });

      const insertJob = async (options: {
        canvas?: string;
        status: string;
        snapshot?: unknown;
        parentJobId?: string | null;
        payload?: Record<string, unknown>;
        sandboxId?: string | null;
        error?: string | null;
      }) => {
        const id = randomUUID();
        const targetCanvas = options.canvas ?? canvasId;
        const [job] = await sql`
          INSERT INTO jobs (
            id, project_id, canvas_id, parent_job_id, type, status, payload_json,
            agent_snapshot_json, sandbox_id, error, claimed_at, started_at,
            finished_at, heartbeat_at, lease_expires_at
          ) VALUES (
            ${id}, ${projectId}, ${targetCanvas}, ${options.parentJobId ?? null},
            ${roleName}, ${options.status}, ${sql.json((options.payload ?? {}) as never)},
            ${sql.json((options.snapshot ?? baselineSnapshot) as never)},
            ${options.sandboxId ?? null}, ${options.error ?? `${options.status} fixture`},
            now() - interval '4 minutes', now() - interval '3 minutes',
            now() - interval '2 minutes', now() - interval '1 minute',
            now() + interval '1 minute'
          )
          RETURNING *`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status, body_json)
          VALUES (
            ${targetCanvas}, ${id}, 'intent', ${`intent-${id}`}, ${options.status},
            ${sql.json({ marker: `intent-${id}` } as never)}
          )`;
        return job as Record<string, unknown>;
      };
      const post = (jobId: string, action: "resume" | "rerun-current") =>
        app.inject({ method: "POST", url: `/jobs/${jobId}/${action}` });

      // First-Attempt missing knobs remain a read-only rejection, even if a
      // freshly resolved snapshot exists: absence of ledger rows is not proof of no effect.
      const { runtime_knobs: _missingKnobs, ...unfrozenSnapshot } = baselineSnapshot;
      const unfrozenJob = await insertJob({ status: "failed", snapshot: unfrozenSnapshot });
      const beforeUnfrozen = [...await sql`SELECT * FROM jobs WHERE id=${String(unfrozenJob.id)}`];
      for (const action of ["resume", "rerun-current"] as const) {
        const denied = await post(String(unfrozenJob.id), action);
        assert.equal(denied.statusCode, 409, denied.payload);
        assert.equal(denied.json().error_code, action === "resume" ? "GATEWAY_REQUEST_BUDGET_INVALID" : "GATEWAY_REQUEST_BUDGET_HISTORY_MISSING");
        assert.deepEqual(denied.json().missing_fields, ["agent_snapshot_json.runtime_knobs"]);
        assert.equal(denied.json().next_action, "inspect-job-recovery");
        assert.deepEqual([...await sql`SELECT * FROM jobs WHERE id=${String(unfrozenJob.id)}`], beforeUnfrozen);
        for (const table of ["job_attempts", "job_tokens", "events"] as const) {
          const [count] = await sql`SELECT count(*)::int AS n FROM ${sql(table)} WHERE job_id=${String(unfrozenJob.id)}`;
          assert.equal(count.n, 0, `${action}: ${table} must not gain guessed history`);
        }
      }

      const budgetModule = await import("./gateway-request-policy.js");
      const noStartModule = await import("./gateway-snapshot-no-start.js");
      const gatewayModule = await import("./gateway.js");
      const recoveryState = async (jobId: string) => {
        const state: Record<string, unknown> = {};
        for (const table of ["jobs", "job_attempts", "job_attempt_effects", "job_tokens", "job_capability_tokens",
          "events", "event_dedup", "job_usage_ledger", "canvas_nodes"] as const) {
          state[table] = [...await sql`SELECT * FROM ${sql(table)} WHERE ${sql(table === "jobs" ? "id" : "job_id")}=${jobId}`];
        }
        return state;
      };
      // Exercise the real dispatch checkpoint, not only its SQL seam. The
      // existing fake runner is fenced by a sentinel: no sandbox/model IO may run.
      const checkpointCanvas = `checkpoint-${randomUUID()}`;
      await sql`INSERT INTO canvases(id,project_id,title,target_json)
        VALUES(${checkpointCanvas},${projectId},'checkpoint fixture',${sql.json({ network_policy: { allow_egress: false } })})`;
      const checkpointJob = await insertJob({ canvas: checkpointCanvas, status: "pending", snapshot: unfrozenSnapshot });
      const checkpointId = String(checkpointJob.id);
      await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${checkpointId}`;
      const { config } = await import("./config.js");
      const { runner } = await import("./runtime.js");
      // Run real preflight with the already-created fake runner; do not probe
      // a nonexistent OpenSandbox server before the malformed Job is claimed.
      const fixtureRuntime = config.runtime as { agentMode: string; provider: string };
      const previousMode = fixtureRuntime.agentMode, previousProvider = fixtureRuntime.provider;
      const previousProvision = runner.provision;
      let provisionCalls = 0;
      fixtureRuntime.agentMode = "real";
      fixtureRuntime.provider = "fake";
      runner.provision = async () => { provisionCalls += 1; throw new Error("preflight must fence runtime IO"); };
      try {
        assert.equal(await dispatcherModule.dispatchOnce(), 1);
        await dispatcherModule.drainInFlight();
      } finally {
        fixtureRuntime.agentMode = previousMode;
        fixtureRuntime.provider = previousProvider;
        runner.provision = previousProvision;
      }
      assert.equal(provisionCalls, 0);
      const [checkpointState] = await sql`SELECT status,error,agent_snapshot_json FROM jobs WHERE id=${checkpointId}`;
      assert.equal(checkpointState.status, "failed", String(checkpointState.error));
      assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE canvas_id=${checkpointCanvas} AND type='hub_reason'`)[0].n, 0,
        "a rejected snapshot must settle terminal state without implicitly dispatching a Hub");
      assert.match(String(checkpointState.error), /runtime_knobs/);
      const checkpointReceipts = [...await sql`SELECT payload_json FROM events WHERE job_id=${checkpointId}
        AND payload_json->>'operation'='gateway_snapshot_preflight'`];
      assert.equal(checkpointReceipts.length, 1);
      assert.equal(checkpointReceipts[0].payload_json.status, "not_started");
      assert.ok(await noStartModule.hasGatewaySnapshotNoStartProof(sql, checkpointId, checkpointState.agent_snapshot_json));
      await sql`UPDATE jobs SET status='cancelled' WHERE canvas_id=${checkpointCanvas} AND status='pending'`;

      for (const afterRestart of [false, true]) await t.test(
        `#1181 调度器拒绝只有续做审计的后继执行（${afterRestart ? "重启后" : "直接领取"}）`, async () => {
        const { RECOVERY_RESUMED_ACTION } = await import("./domains/job-lifecycle/auto-recovery.js");
        const job = await insertJob({ canvas: checkpointCanvas, status: afterRestart ? "claimed" : "pending", snapshot: baselineSnapshot });
        const jobId = String(job.id);
        const predecessorId = randomUUID();
        const deadline = new Date(Date.now() + 60_000);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL,execution_deadline_at=${deadline} WHERE id=${jobId}`;
        await sql`INSERT INTO job_attempts (id,job_id,attempt_no,status,phase)
          VALUES (${predecessorId},${jobId},1,'failed','terminal')`;
        if (afterRestart) await attemptModule.createAttempt(sql, jobId);
        await sql`INSERT INTO audit_logs (actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
          VALUES ('system','scheduler',${RECOVERY_RESUMED_ACTION},${projectId},'job',${jobId},'ok',
            ${sql.json({ schema: "deepsonar.pty-recovery/v1", job_id: jobId, attempt_id: predecessorId,
              target_attempt_no: 2, deadline: deadline.toISOString() })})`;
        let sandboxStarts = 0;
        runner.provision = async () => { sandboxStarts += 1; throw new Error("PTY_RECOVERY_TEST_SANDBOX_STARTED"); };
        let claimed: number;
        try {
          if (afterRestart) await (await import("./reconcile.js")).reconcileOnBoot();
          claimed = await dispatcherModule.dispatchOnce();
          await dispatcherModule.drainInFlight();
        } finally {
          runner.provision = previousProvision;
        }
        assert.equal(sandboxStarts, 0, "只有审计时不得启动沙箱");
        assert.equal(claimed, afterRestart ? 0 : 1, "启动对账不得重新排队");
        const [after] = await sql`SELECT status,error,execution_deadline_at FROM jobs WHERE id=${jobId}`;
        assert.equal(after.status, afterRestart ? "orphan" : "failed");
        assert.match(String(after.error), /PTY_RECOVERY_EXECUTION_UNAUTHORIZED/u);
        assert.equal(new Date(after.execution_deadline_at).getTime(), deadline.getTime());
        const [successor] = await sql`SELECT status,phase FROM job_attempts WHERE job_id=${jobId} AND attempt_no=2`;
        assert.equal(successor?.status, after.status);
        assert.equal(successor?.phase, "terminal");
        assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${jobId}`).length, 2);
        assert.equal((await sql`SELECT id FROM job_attempt_effects WHERE job_id=${jobId}`).length, 0);
        assert.equal((await sql`SELECT id FROM job_tokens WHERE job_id=${jobId}`).length, 0);
        assert.equal((await sql`SELECT id FROM job_capability_tokens WHERE job_id=${jobId}`).length, 0);
        assert.equal(await dispatcherModule.dispatchOnce(), 0, "拒绝后不得重排或触发后继 Job");
      });

      await t.test("#1181 平台状态摘要在调度器重启后从已封存结果续做一次", async () => {
        const { enqueuePlatformStatusSummary, capturePlatformStatusSummary } = await import("./domains/job-lifecycle/platform-status-summary.js");
        const { reconcileOnBoot } = await import("./reconcile.js");
        const summaryProject = randomUUID();
        await sql`INSERT INTO projects(id,name) VALUES (${summaryProject},'只读摘要验收')`;
        const jobId = await enqueuePlatformStatusSummary(summaryProject);
        const [counter] = await sql`INSERT INTO jobs(project_id,type,status,agent_snapshot_json)
          VALUES (${summaryProject},'fixture','failed','{}') RETURNING id`;
        const child = (source: string) => promisify(execFile)(process.execPath,
          ["--import", "tsx", "--input-type=module", "--eval", source], {
            cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 30_000,
            env: { ...process.env, DATABASE_URL: targetUrl.toString(), SUMMARY_JOB_ID: jobId, SUMMARY_COUNTER_ID: String(counter.id) },
          });
        await child(`
          import assert from 'node:assert/strict';
          import { sql } from './src/db.ts';
          import { claimPendingJobs } from './src/dispatcher.ts';
          import { getActiveAttempt } from './src/domains/job-attempt/index.ts';
          import { capturePlatformStatusSummary } from './src/domains/job-lifecycle/platform-status-summary.ts';
          const jobId = process.env.SUMMARY_JOB_ID;
          assert.deepEqual((await claimPendingJobs()).map(job => job.id), [jobId]);
          const attempt = await getActiveAttempt(sql, jobId);
          assert.ok(attempt);
          await sql\`UPDATE jobs SET status='pending' WHERE id=\${process.env.SUMMARY_COUNTER_ID}\`;
          await capturePlatformStatusSummary(jobId, attempt.id);
          process.exit(0);
        `);
        const [before] = await sql`SELECT j.status,j.execution_deadline_at,c.budget_ms,c.used_ms
          FROM jobs j JOIN job_execution_clocks c ON c.job_id=j.id WHERE j.id=${jobId}`;
        assert.equal(before.status,"running");
        assert.ok(Number(before.used_ms)>0);
        await sql`UPDATE jobs SET status='cancelled' WHERE id=${String(counter.id)}`;
        await child(`
          import assert from 'node:assert/strict';
          import { sql } from './src/db.ts';
          import { dispatchOnce, drainInFlight } from './src/dispatcher.ts';
          import { reconcileOnBoot } from './src/reconcile.ts';
          await Promise.all([reconcileOnBoot(), reconcileOnBoot()]);
          const [pending] = await sql\`SELECT status FROM jobs WHERE id=\${process.env.SUMMARY_JOB_ID}\`;
          assert.equal(pending.status, 'pending');
          const received = await Promise.all([dispatchOnce(), dispatchOnce()]);
          await drainInFlight();
          assert.equal(received.reduce((total, count) => total + count, 0), 1);
          await reconcileOnBoot();
          assert.equal(await dispatchOnce(), 0);
          process.exit(0);
        `);
        const [after] = await sql`SELECT j.status,j.execution_deadline_at,c.budget_ms,c.used_ms,c.attempt_id
          FROM jobs j JOIN job_execution_clocks c ON c.job_id=j.id WHERE j.id=${jobId}`;
        assert.equal(after.status,"succeeded");
        assert.equal(String(after.execution_deadline_at),String(before.execution_deadline_at));
        assert.equal(after.budget_ms,before.budget_ms);
        assert.ok(Number(after.used_ms)>Number(before.used_ms));
        const attempts = await sql`SELECT id,attempt_no,status,outcome_json FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no`;
        assert.deepEqual(attempts.map(attempt => [attempt.attempt_no,attempt.status]),[[1,"interrupted"],[2,"succeeded"]]);
        assert.equal(String(after.attempt_id),String(attempts[1]!.id));
        const published = await sql`SELECT after_json FROM audit_logs WHERE resource_id=${jobId} AND action='job.platform_status_completed'`;
        assert.equal(published.length,1);
        assert.deepEqual(published[0]!.after_json, { attempt_id: attempts[1]!.id,
          checkpoint_audit_id: attempts[1]!.outcome_json.checkpoint_audit_id,pending:1,running:0 });
        assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${jobId} AND action='job.platform_status_resume'`).length,1);
        assert.equal((await sql`SELECT id FROM job_attempt_effects WHERE job_id=${jobId}`).length,0);

        const unregistered = randomUUID();
        await sql`INSERT INTO jobs(id,project_id,type,agent_snapshot_json)
          VALUES (${unregistered},${summaryProject},'platform_status_summary','{}')`;
        assert.equal(await dispatcherModule.dispatchOnce(),1);
        await dispatcherModule.drainInFlight();
        const [rejected] = await sql`SELECT status,error FROM jobs WHERE id=${unregistered}`;
        assert.equal(rejected.status,"failed");
        assert.match(String(rejected.error),/PLATFORM_STATUS_SUMMARY_UNAUTHORIZED/u);
        assert.equal((await sql`SELECT id FROM job_attempt_effects WHERE job_id=${unregistered}`).length,0);

        const interrupted = await enqueuePlatformStatusSummary(summaryProject);
        assert.deepEqual((await dispatcherModule.claimPendingJobs()).map(job => job.id), [interrupted]);
        const original = await attemptModule.getActiveAttempt(sql, interrupted);
        assert.ok(original);
        await capturePlatformStatusSummary(interrupted, String(original.id));
        await reconcileOnBoot();
        assert.deepEqual((await dispatcherModule.claimPendingJobs()).map(job => job.id), [interrupted]);
        await reconcileOnBoot();
        assert.equal(await dispatcherModule.dispatchOnce(),0);
        const [stopped] = await sql`SELECT status,error FROM jobs WHERE id=${interrupted}`;
        assert.equal(stopped.status,"orphan");
        assert.equal(stopped.error,"PLATFORM_STATUS_SUMMARY_INTERRUPTED_AFTER_CLAIM");
        assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${interrupted}`).length,2);
        assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${interrupted} AND action='job.platform_status_completed'`).length,0);
      });

      await t.test("#1181 损坏摘要及真实事务回滚不阻塞其他任务或常规启动对账", async () => {
        const { enqueuePlatformStatusSummary, capturePlatformStatusSummary } = await import("./domains/job-lifecycle/platform-status-summary.js");
        const { reconcileOnBoot } = await import("./reconcile.js");
        const summaryProject = randomUUID();
        await sql`INSERT INTO projects(id,name) VALUES (${summaryProject},'摘要审计隔离验收')`;
        const checkpointJob = async () => {
          const id = await enqueuePlatformStatusSummary(summaryProject);
          assert.deepEqual((await dispatcherModule.claimPendingJobs()).map(job => job.id), [id]);
          const attempt = await attemptModule.getActiveAttempt(sql, id);
          assert.ok(attempt);
          await capturePlatformStatusSummary(id, String(attempt.id));
          return id;
        };
        const damaged = await checkpointJob();
        // 在隔离库追加损坏记录，保留原审计的只追加约束。
        await sql`INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
          SELECT actor_type,actor_id,action,project_id,resource_type,resource_id,result,
            after_json || '{"pending":"invalid"}'::jsonb
          FROM audit_logs WHERE resource_id=${damaged} AND action='job.platform_status_checkpoint'`;
        // The first valid candidate fails inside the resume transaction, after
        // owner/state changes but before the durable receipt commits.
        const [failed, intact] = [await checkpointJob(), await checkpointJob()].sort() as [string, string];
        const [ordinary] = await sql`INSERT INTO jobs(project_id,type,status,agent_snapshot_json)
          VALUES (${summaryProject},'fixture','running','{}') RETURNING id`;
        await sql`CREATE SEQUENCE summary_resume_fault_seen`;
        await sql`CREATE FUNCTION reject_summary_resume_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM nextval('summary_resume_fault_seen');
            RAISE EXCEPTION 'summary resume fixture failure';
          END; $$`;
        assert.match(failed,/^[0-9a-f-]{36}$/u);
        await sql.unsafe(`CREATE TRIGGER reject_summary_resume_fixture BEFORE INSERT ON audit_logs
          FOR EACH ROW WHEN (NEW.action='job.platform_status_resume' AND NEW.resource_id='${failed}')
          EXECUTE FUNCTION reject_summary_resume_fixture()`);
        try {
          await reconcileOnBoot();
        } finally {
          await sql`DROP TRIGGER reject_summary_resume_fixture ON audit_logs`;
          await sql`DROP FUNCTION reject_summary_resume_fixture()`;
        }
        const [seen] = await sql`SELECT is_called FROM summary_resume_fault_seen`;
        assert.equal(seen.is_called,true, "must exercise a real PostgreSQL transaction failure");
        await sql`DROP SEQUENCE summary_resume_fault_seen`;
        assert.equal(await dispatcherModule.dispatchOnce(),1);
        await dispatcherModule.drainInFlight();
        const [good] = await sql`SELECT status FROM jobs WHERE id=${intact}`;
        assert.equal(good.status,"succeeded");
        for (const id of [damaged, failed, String(ordinary.id)]) {
          const [bad] = await sql`SELECT status FROM jobs WHERE id=${id}`;
          assert.equal(bad.status,"orphan");
          assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${id}
            AND action IN ('job.platform_status_resume','job.platform_status_completed')`).length,0);
        }
        const attempts = await sql`SELECT attempt_no,status FROM job_attempts WHERE job_id=${failed}`;
        assert.deepEqual(attempts.map(a => [a.attempt_no,a.status]),[[1,"orphan"]]);
      });

      // Verify has a separate terminal recovery transaction. It must close its
      // round/Finding without resolving or creating a replacement Hub after preflight.
      const [projectBeforeVerify] = await sql`SELECT config_json FROM projects WHERE id=${projectId}`;
      try {
        for (const resolvableHub of [false, true]) {
          const projectConfig = { ...projectBeforeVerify.config_json, rules: { maxVerificationRounds: 0, maxAutoRetries: 3 },
            ...(resolvableHub ? { default_credential_id: baselineCredentialId, default_model_ref: "model-a" } : {}) };
          await sql`UPDATE projects SET config_json=${sql.json(projectConfig)} WHERE id=${projectId}`;
          if (resolvableHub) {
            assert.ok(await coreModule.resolveAgentSnapshotForJob(sql, projectId, "hub_reason"));
          } else {
            await assert.rejects(coreModule.resolveAgentSnapshotForJob(sql, projectId, "hub_reason"), /凭据|credential/i);
          }
          const verifyCanvas = `verify-preflight-${randomUUID()}`;
          await sql`INSERT INTO canvases(id,project_id,title,target_json)
            VALUES(${verifyCanvas},${projectId},'Verify preflight fixture',${sql.json({ network_policy: { allow_egress: false } })})`;
          const origin = await insertJob({ canvas: verifyCanvas, status: "succeeded" });
          const findingId = randomUUID();
          await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title,severity,verify_status,raw_json)
            VALUES(${findingId},${projectId},${String(origin.id)},${findingId},'Verify preflight fixture','medium','verifying',${sql.json({})})`;
          const verify = await insertJob({ canvas: verifyCanvas, status: "pending", snapshot: unfrozenSnapshot });
          const verifyId = String(verify.id);
          await sql`UPDATE jobs SET type='verify_finding',finding_id=${findingId},started_at=NULL,finished_at=NULL,error=NULL WHERE id=${verifyId}`;
          await sql`INSERT INTO finding_verification_rounds(finding_id,attempt,verify_job_id,status,requirements_json,evidence_snapshot_json)
            VALUES(${findingId},1,${verifyId},'running',${sql.json({})},${sql.json({})})`;
          provisionCalls = 0;
          fixtureRuntime.agentMode = "real";
          fixtureRuntime.provider = "fake";
          runner.provision = async () => { provisionCalls += 1; throw new Error("preflight must fence Verify runtime IO"); };
          try {
            assert.equal(await dispatcherModule.dispatchOnce(), 1);
            await dispatcherModule.drainInFlight();
          } finally {
            fixtureRuntime.agentMode = previousMode;
            fixtureRuntime.provider = previousProvider;
            runner.provision = previousProvision;
          }
          assert.equal(provisionCalls, 0);
          const [terminalVerify] = await sql`SELECT status,error FROM jobs WHERE id=${verifyId}`;
          assert.equal(terminalVerify.status, "failed", String(terminalVerify.error));
          const [round] = await sql`SELECT status,finished_at,error FROM finding_verification_rounds WHERE verify_job_id=${verifyId}`;
          assert.equal(round.status, "failed");
          assert.ok(round.finished_at);
          assert.match(String(round.error), /runtime_knobs/);
          assert.equal((await sql`SELECT verify_status FROM findings WHERE id=${findingId}`)[0].verify_status, "pending");
          assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE canvas_id=${verifyCanvas} AND type='hub_reason'`)[0].n, 0);
          const beforeDuplicate = [...await sql`SELECT * FROM finding_verification_rounds WHERE verify_job_id=${verifyId}`];
          await coreModule.recoverVerifyJobTerminal(verifyId, "failed", "duplicate preflight callback", { deferHub: true });
          assert.deepEqual([...await sql`SELECT * FROM finding_verification_rounds WHERE verify_job_id=${verifyId}`], beforeDuplicate);
        }
      } finally {
        await sql`UPDATE projects SET config_json=${sql.json(projectBeforeVerify.config_json)} WHERE id=${projectId}`;
      }

      // 参数化 no-start 夹具：环境快照与本用例必须走完全相同的内核校验路径。
      const preflightFailureWith = async (candidate: Record<string, unknown>) => {
        const job = await insertJob({ status: "claimed", snapshot: candidate });
        const id = String(job.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${id}`;
        const attempt = await attemptModule.createAttempt(sql, id, attemptIdentity(candidate as never));
        const [frozen] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${id}`;
        await noStartModule.recordGatewaySnapshotNoStart(sql, { jobId: id, attemptId: String(attempt.id), snapshot: frozen.agent_snapshot_json });
        await noStartModule.recordGatewaySnapshotNoStart(sql, { jobId: id, attemptId: String(attempt.id), snapshot: frozen.agent_snapshot_json });
        await sql.begin(async rawTx => {
          const tx = rawTx as unknown as typeof sql;
          await coreModule.lockCanvasForConvergence(tx, canvasId);
          await tx`SELECT id FROM jobs WHERE id=${id} FOR UPDATE`;
          await tx`UPDATE jobs SET status='failed',error='snapshot preflight fixture',finished_at=now() WHERE id=${id}`;
          await attemptModule.settleAttemptTerminal(tx, id, "failed", { reason: "snapshot_preflight" });
        });
        return { id, attemptId: String(attempt.id) };
      };
      const firstPreflightFailure = () => preflightFailureWith(unfrozenSnapshot);

      // Real production checkpoint helper -> HTTP feedback -> explicit rerun ->
      // production claim/Attempt -> production Gateway mint; no upstream request.
      const proved = await firstPreflightFailure();
      const provedBefore = await recoveryState(proved.id);
      const diagnosed = await post(proved.id, "resume");
      assert.equal(diagnosed.statusCode, 409, diagnosed.payload);
      assert.equal(diagnosed.json().error_code, "GATEWAY_REQUEST_BUDGET_INVALID");
      assert.equal(diagnosed.json().next_action, "rerun-current");
      assert.deepEqual(await recoveryState(proved.id), provedBefore);
      const recovered = await post(proved.id, "rerun-current");
      assert.equal(recovered.statusCode, 200, recovered.payload);
      const [refrozen] = await sql`SELECT * FROM jobs WHERE id=${proved.id}`;
      assert.equal(refrozen.status, "pending");
      assert.ok(refrozen.agent_snapshot_json.runtime_knobs);
      assert.deepEqual([...await sql`SELECT * FROM job_attempts WHERE job_id=${proved.id}`], provedBefore.job_attempts);
      const [proofCount] = await sql`SELECT count(*)::int AS n FROM events WHERE job_id=${proved.id}
        AND payload_json->>'operation'='gateway_snapshot_preflight'`;
      assert.equal(proofCount.n, 1, "duplicate checkpoint must not append a second authority");
      const repeatedBefore = await recoveryState(proved.id);
      assert.equal((await post(proved.id, "rerun-current")).statusCode, 409);
      assert.deepEqual(await recoveryState(proved.id), repeatedBefore);
      const claims = await dispatcherModule.claimPendingJobs();
      assert.ok(claims.some(row => row.id === proved.id));
      const attemptsAfterClaim = [...await sql`SELECT * FROM job_attempts WHERE job_id=${proved.id} ORDER BY attempt_no`];
      assert.equal(attemptsAfterClaim.length, 2);
      assert.deepEqual(attemptsAfterClaim[0], (provedBefore.job_attempts as unknown[])[0]);
      const minted = await gatewayModule.mintJobToken({ jobId: proved.id, projectId,
        credentialId: String(refrozen.agent_snapshot_json.credential_id) });
      assert.ok(minted.id, "new production Gateway preparation must not fail again on missing knobs");
      await sql.begin(async rawTx => {
        const tx = rawTx as unknown as typeof sql;
        await coreModule.lockCanvasForConvergence(tx, canvasId);
        await tx`SELECT id FROM jobs WHERE id=${proved.id} FOR UPDATE`;
        await tx`UPDATE jobs SET status='failed',error='fixture closed without upstream IO' WHERE id=${proved.id}`;
        await attemptModule.settleAttemptTerminal(tx, proved.id, "failed", { fixture: "no upstream IO" });
      });
      await gatewayModule.revokeJobTokens(proved.id, "fixture closed");

      // The durable witness is not reusable after altered identity, new Attempts,
      // model grants, or even a planned/unknown external effect appears.
      for (const corruption of ["snapshot", "authority", "attempt", "effect_pending", "unknown"] as const) {
        const fixture = await firstPreflightFailure();
        if (corruption === "snapshot") {
          await sql`UPDATE jobs SET agent_snapshot_json=agent_snapshot_json || ${sql.json({ module_content_hash: "changed-after-proof" })} WHERE id=${fixture.id}`;
        } else if (corruption === "authority") {
          await sql`UPDATE events SET payload_json=payload_json || ${sql.json({ authority: "agent" })}
            WHERE job_id=${fixture.id} AND payload_json->>'operation'='gateway_snapshot_preflight'`;
        } else if (corruption === "attempt") {
          await attemptModule.createAttempt(sql, fixture.id, attemptIdentity(baselineSnapshot));
          await attemptModule.settleAttemptTerminal(sql, fixture.id, "failed", { fixture: "unattested generation" });
        } else {
          await sql`INSERT INTO job_attempt_effects(job_id,attempt_id,effect_id,effect_kind,status)
            VALUES(${fixture.id},${fixture.attemptId},${randomUUID()},'provision',${corruption})`;
        }
        const before = await recoveryState(fixture.id);
        const denied = await post(fixture.id, "rerun-current");
        assert.equal(denied.statusCode, 409, denied.payload);
        assert.equal(denied.json().error_code, "GATEWAY_REQUEST_BUDGET_HISTORY_MISSING");
        assert.equal(denied.json().next_action, "inspect-job-recovery");
        assert.deepEqual(await recoveryState(fixture.id), before, `${corruption}: refusal must not alter history or expose pending`);
      }

      // A valid immutable policy receipt is independent authority even if the old
      // runtime knobs become incomplete. The newly unlimited current config must
      // retain the original finite ceiling and every original receipt/Attempt.
      const finiteSnapshot = { ...baselineSnapshot, runtime_knobs: { ...baselineSnapshot.runtime_knobs, job_token_max_requests: 6 } };
      const receiptJob = await insertJob({ status: "failed", snapshot: finiteSnapshot });
      const receiptId = String(receiptJob.id);
      await attemptModule.createAttempt(sql, receiptId, attemptIdentity(finiteSnapshot));
      await attemptModule.settleAttemptTerminal(sql, receiptId, "failed", { fixture: "historical policy" });
      await sql.begin(async rawTx => {
        const tx = rawTx as unknown as typeof sql;
        await coreModule.lockCanvasForConvergence(tx, canvasId);
        const [job] = await tx`SELECT agent_snapshot_json FROM jobs WHERE id=${receiptId} FOR UPDATE`;
        await budgetModule.ensureGatewayRequestBudget(tx, receiptId, job.agent_snapshot_json);
      });
      await sql`UPDATE jobs SET agent_snapshot_json=agent_snapshot_json-'runtime_knobs' WHERE id=${receiptId}`;
      const historicalBefore = await recoveryState(receiptId);
      assert.equal((await post(receiptId, "resume")).json().next_action, "rerun-current");
      const receiptRecovered = await post(receiptId, "rerun-current");
      assert.equal(receiptRecovered.statusCode, 200, receiptRecovered.payload);
      const [receiptFrozen] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${receiptId}`;
      assert.equal((await budgetModule.inspectGatewayRequestBudget(sql, receiptId, receiptFrozen.agent_snapshot_json)).total_requests, 6);
      assert.deepEqual([...await sql`SELECT * FROM job_attempts WHERE job_id=${receiptId}`], historicalBefore.job_attempts);
      assert.deepEqual([...await sql`SELECT * FROM events WHERE job_id=${receiptId}`], historicalBefore.events);
      const historicToken = await gatewayModule.mintJobToken({ jobId: receiptId, projectId,
        credentialId: String(receiptFrozen.agent_snapshot_json.credential_id), maxRequests: 99 });
      const [limitedToken] = await sql`SELECT max_requests,request_total_limit FROM job_tokens WHERE id=${historicToken.id}`;
      assert.equal(limitedToken.max_requests, 6);
      assert.equal(limitedToken.request_total_limit, 6);
      await sql`UPDATE job_tokens SET used_requests=6 WHERE id=${historicToken.id}`;
      await gatewayModule.revokeJobTokens(receiptId, "exhausted historical fixture");
      await sql`UPDATE jobs SET status='failed',agent_snapshot_json=agent_snapshot_json-'runtime_knobs' WHERE id=${receiptId}`;
      const exhaustedBefore = await recoveryState(receiptId);
      const exhausted = await post(receiptId, "rerun-current");
      assert.equal(exhausted.statusCode, 409, exhausted.payload);
      assert.equal(exhausted.json().error_code, "REPAIR_REQUESTS_EXHAUSTED");
      assert.deepEqual(await recoveryState(receiptId), exhaustedBefore, "revocation/new config cannot refresh consumed original ceiling");

      // Pre-binding Jobs cannot resume into a later Gateway rejection. Refusal is
      // read-only: migration must use the explicit governed recovery operation.
      const legacySnapshot = { ...baselineSnapshot };
      delete legacySnapshot.gateway_provider_binding;
      delete legacySnapshot.job_replay_policy;
      const legacyJob = await insertJob({ status: "failed", snapshot: legacySnapshot });
      const legacyRefused = await post(String(legacyJob.id), "resume");
      assert.equal(legacyRefused.statusCode, 409, legacyRefused.payload);
      assert.ok(legacyRefused.json().stale_fields.includes("gateway_provider_binding_fingerprint"));
      const [legacyAfter] = await sql`SELECT status, agent_snapshot_json FROM jobs WHERE id=${String(legacyJob.id)}`;
      assert.equal(legacyAfter.status, "failed");
      assert.deepEqual(legacyAfter.agent_snapshot_json, legacySnapshot);
      const [legacyAttempts] = await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${String(legacyJob.id)}`;
      assert.equal(legacyAttempts.n, 0);
      const legacyRefrozen = await post(String(legacyJob.id), "rerun-current");
      assert.equal(legacyRefrozen.statusCode, 200, legacyRefrozen.payload);
      const [legacyReady] = await sql`SELECT id, status, agent_snapshot_json FROM jobs WHERE id=${String(legacyJob.id)}`;
      assert.equal(legacyReady.id, legacyJob.id);
      assert.equal(legacyReady.status, "pending");
      assert.deepEqual(legacyReady.agent_snapshot_json.gateway_provider_binding, baselineSnapshot.gateway_provider_binding);
      assert.equal(legacyReady.agent_snapshot_json.job_replay_policy, undefined, "actual rerun-current cannot backfill historical replay authority");
      assert.equal((await sql`SELECT id FROM job_attempts WHERE job_id=${String(legacyJob.id)}`).length, 0);
      assert.equal((await sql`SELECT id FROM job_tokens WHERE job_id=${String(legacyJob.id)}`).length, 0);
      // This fixture has never run and has no effects or repair receipts. It is
      // not evidence that an unknown-effect execution can safely be replayed.
      await sql`UPDATE jobs SET status='cancelled',finished_at=now() WHERE id=${String(legacyJob.id)}`;


      // #914: rerun-current cannot repair dangling current configuration itself.
      // Repeated refusal preserves the frozen snapshot and creates no Attempt;
      // only an explicit settings repair permits the user's subsequent rerun.
      const staleCredentialId = randomUUID();
      // #2107 创建时明确关闭分片。设置修复与普通恢复均不得重写原快照。
      const previousRpcSnapshot = { ...baselineSnapshot, runtime_knobs: { ...baselineSnapshot.runtime_knobs,
        rpc_chunking: false, rpc_chunk_bytes: 65536, rpc_max_event_bytes: 1024 * 1024 } };
      const staleConfigJob = await insertJob({ status: "failed", snapshot: previousRpcSnapshot, payload: { marker: "stale-config" } });
      const staleConfigJobId = String(staleConfigJob.id);
      for (const currentConfig of [
        { enabled_credential_ids: [baselineCredentialId, staleCredentialId] },
        { default_credential_id: staleCredentialId },
        { enabled_credential_ids: [baselineCredentialId, staleCredentialId], default_credential_id: staleCredentialId },
      ]) {
        await sql`UPDATE projects SET config_json = ${sql.json(currentConfig)} WHERE id = ${projectId}`;
        for (let retry = 0; retry < 2; retry += 1) {
          const refused = await post(staleConfigJobId, "rerun-current");
          assert.equal(refused.statusCode, 409, refused.payload);
          assert.equal(refused.json().error_code, "SNAPSHOT_STALE");
          assert.equal(refused.json().next_action, "fix-current-configuration");
          assert.deepEqual(refused.json().stale_fields, ["current_snapshot_unresolvable"]);
          assert.equal(refused.json().repair.code, "provider_credential_allowlist_stale");
          assert.equal(refused.json().repair.next_action, "repair_project_credential_allowlist");
        }
        const [unchanged] = await sql`SELECT status, agent_snapshot_json, payload_json FROM jobs WHERE id = ${staleConfigJobId}`;
        assert.equal(unchanged.status, "failed");
        assert.deepEqual(unchanged.agent_snapshot_json, previousRpcSnapshot);
        assert.deepEqual(unchanged.payload_json, { marker: "stale-config" });
        const [attemptCount] = await sql`SELECT count(*)::int AS count FROM job_attempts WHERE job_id = ${staleConfigJobId}`;
        assert.equal(attemptCount.count, 0);
      }
      const repaired = await app.inject({
        method: "PATCH", url: `/projects/${projectId}/settings`,
        payload: { enabled_credential_ids: [baselineCredentialId], default_credential_id: baselineCredentialId },
      });
      assert.equal(repaired.statusCode, 200, repaired.payload);
      const [stillFailed] = await sql`SELECT status, agent_snapshot_json, payload_json FROM jobs WHERE id = ${staleConfigJobId}`;
      assert.equal(stillFailed.status, "failed", "settings repair must not automatically rerun a Job");
      assert.deepEqual(stillFailed.agent_snapshot_json, previousRpcSnapshot, "设置修复不得重写原快照");
      assert.deepEqual(stillFailed.payload_json, { marker: "stale-config" });
      const explicitlyRerun = await post(staleConfigJobId, "rerun-current");
      assert.equal(explicitlyRerun.statusCode, 200, explicitlyRerun.payload);
      const [repairedJob] = await sql`SELECT status, agent_snapshot_json FROM jobs WHERE id = ${staleConfigJobId}`;
      assert.equal(repairedJob.status, "pending");
      assert.equal(repairedJob.agent_snapshot_json.credential_id, baselineCredentialId);
      assert.deepEqual(repairedJob.agent_snapshot_json.runtime_knobs, {
        ...baselineSnapshot.runtime_knobs, timeout_sec: staleConfigJob.timeout_sec,
        sources: { ...baselineSnapshot.runtime_knobs.sources, timeoutSec: "job" },
      }, "明确按当前配置重跑才重新冻结传输设置，原 Job 超时仍优先");
      await sql`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = ${staleConfigJobId}`;
      await sql`UPDATE projects SET config_json = '{}'::jsonb WHERE id = ${projectId}`;

      // Model, CLI, and Credential drift all reject old-snapshot resume.
      // #674: governed identity comes from the global RoleConfig (project rows
      // no longer supply model/CLI). After restoring the exact identity, the
      // same Job is re-enqueued and Dispatcher creates Attempt 2 without
      // replacing the frozen snapshot.
      const resumeJob = await insertJob({ status: "failed", snapshot: previousRpcSnapshot, sandboxId: "old-failed-sandbox" });
      const resumeJobId = String(resumeJob.id);
      const firstResumeAttempt = await attemptModule.createAttempt(
        sql,
        resumeJobId,
        attemptIdentity(previousRpcSnapshot),
      );
      await attemptModule.settleAttemptTerminal(
        sql,
        resumeJobId,
        "failed",
        { reason: "fixture" },
        "fixture",
      );

      await sql`UPDATE role_configs SET model = 'model-b', version = version + 1 WHERE id = ${roleConfigId}`;
      const modelDrift = await post(resumeJobId, "resume");
      assert.equal(modelDrift.statusCode, 409, modelDrift.payload);
      assert.equal(modelDrift.json().error_code, "SNAPSHOT_STALE");
      assert.ok(modelDrift.json().stale_fields.includes("model"));
      assert.deepEqual(modelDrift.json().job_ids, [resumeJobId]);

      await sql`UPDATE role_configs SET model = 'model-a', agent_cli = 'dsh', version = version + 1 WHERE id = ${roleConfigId}`;
      const cliDrift = await post(resumeJobId, "resume");
      assert.equal(cliDrift.statusCode, 409, cliDrift.payload);
      assert.equal(cliDrift.json().error_code, "SNAPSHOT_STALE");
      assert.ok(cliDrift.json().stale_fields.includes("agent_cli"));

      await sql`UPDATE role_configs SET agent_cli = 'pi', version = version + 1 WHERE id = ${roleConfigId}`;
      // Disable the baseline account: the sole remaining Pi/OpenAI credential
      // now determines identity, including provider, regardless of soft CLI preference.
      await sql`UPDATE credentials SET status = 'disabled' WHERE id = ${baselineCredentialId}`;
      const credentialDrift = await post(resumeJobId, "resume");
      assert.equal(credentialDrift.statusCode, 409, credentialDrift.payload);
      assert.equal(credentialDrift.json().error_code, "SNAPSHOT_STALE");
      assert.ok(
        credentialDrift.json().stale_fields.includes("credential_id"),
        credentialDrift.payload,
      );
      assert.ok(
        credentialDrift.json().stale_fields.includes("credential_provider"),
        credentialDrift.payload,
      );
      // Restore the exact baseline credential without rewriting historical snapshots.
      await sql`UPDATE credentials SET status = 'active' WHERE id = ${baselineCredentialId}`;

      const resumed = await post(resumeJobId, "resume");
      assert.equal(resumed.statusCode, 200, resumed.payload);
      assert.equal(resumed.json().execution, "frozen_snapshot");
      const [resumedRow] = await sql`SELECT * FROM jobs WHERE id = ${resumeJobId}`;
      assert.equal(resumedRow.status, "pending");
      assert.deepEqual(resumedRow.agent_snapshot_json, previousRpcSnapshot);
      for (const field of [
        "sandbox_id",
        "lease_expires_at",
        "claimed_at",
        "started_at",
        "finished_at",
        "heartbeat_at",
        "error",
      ]) {
        assert.equal(resumedRow[field], null, `${field} must be cleared`);
      }
      const resumeClaims = await dispatcherModule.claimPendingJobs();
      assert.deepEqual(resumeClaims.map((job) => job.id), [resumeJobId]);
      const resumeAttempts = await sql`
        SELECT id, attempt_no, status FROM job_attempts
        WHERE job_id = ${resumeJobId} ORDER BY attempt_no`;
      assert.equal(String(resumeAttempts[0].id), String(firstResumeAttempt.id));
      assert.deepEqual(resumeAttempts.map((attempt) => Number(attempt.attempt_no)), [1, 2]);
      assert.deepEqual(resumeAttempts.map((attempt) => attempt.status), ["failed", "active"]);
      await attemptModule.settleAttemptTerminal(sql, resumeJobId, "succeeded", { reason: "fixture" });
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${resumeJobId}`;

      // rerun-current replaces only the snapshot/execution state. Payload,
      // parent linkage and Canvas graph remain exact; unknown effects require explicit reconciliation.
      const parent = await insertJob({ status: "succeeded", payload: { marker: "parent" } });
      const rerunJob = await insertJob({
        status: "orphan",
        parentJobId: String(parent.id),
        payload: { marker: "keep-payload", related_finding_ids: [] },
        sandboxId: "old-orphan-sandbox",
      });
      const rerunJobId = String(rerunJob.id);
      const factNodeId = randomUUID();
      await sql`
        INSERT INTO canvas_nodes (
          id, canvas_id, node_type, title, status, verification_status, body_json
        ) VALUES (
          ${factNodeId}, ${canvasId}, 'fact', 'keep fact', 'verified', 'verified',
          ${sql.json({ marker: "keep-fact" })}
        )`;
      const oldAttempt = await attemptModule.createAttempt(
        sql,
        rerunJobId,
        attemptIdentity(baselineSnapshot),
      );
      await attemptModule.beginEffect(sql, String(oldAttempt.id), {
        effectId: "agent-run",
        kind: "agent_run",
        step: 1,
        replayPolicy: "never",
        intent: { marker: "do-not-replay" },
      });
      await attemptModule.markAttemptInterrupted(sql, rerunJobId, "fixture orphan");
      const [attemptBefore] = await sql`
        SELECT status, phase, outcome_json, error, finished_at, updated_at
        FROM job_attempts WHERE id = ${String(oldAttempt.id)}`;
      await sql`UPDATE role_configs SET model = 'model-current', version = version + 1 WHERE id = ${roleConfigId}`;
      const stateBeforeBlockedRerun = await recoveryState(rerunJobId);
      const blocked = await post(rerunJobId, "rerun-current");
      assert.equal(blocked.statusCode, 409, blocked.payload);
      assert.equal(blocked.json().error_code, "REPAIR_EFFECT_UNRESOLVED");
      assert.deepEqual(await recoveryState(rerunJobId), stateBeforeBlockedRerun, "unknown-effect refusal must preserve original Job, budget and execution history");
      const { settleEffectByOperator } = await import("./domains/job-attempt/reconcile-effects-runner.js");
      const [unknownEffect] = await sql`SELECT id FROM job_attempt_effects
        WHERE attempt_id=${String(oldAttempt.id)} AND effect_id='agent-run'`;
      assert.equal((await settleEffectByOperator(sql as unknown as MigrationConnection, { effect_id: String(unknownEffect.id), outcome: "applied_run_terminated",
        operation_id: "synthetic-rerun-exit", evidence: "Synthetic fixture runner exited; no external execution was started." })).settled, true);
      const [effectBefore] = await sql`
        SELECT status, replay_policy, settlement_json, error, settled_at, updated_at
        FROM job_attempt_effects
        WHERE attempt_id = ${String(oldAttempt.id)} AND effect_id = 'agent-run'`;
      const rerunCurrent = await post(rerunJobId, "rerun-current");
      assert.equal(rerunCurrent.statusCode, 200, rerunCurrent.payload);
      assert.equal(rerunCurrent.json().execution, "current_snapshot");
      const [rerunRow] = await sql`
        SELECT status, project_id, canvas_id, parent_job_id, payload_json,
               agent_snapshot_json, sandbox_id, error, claimed_at, started_at,
               finished_at, heartbeat_at, lease_expires_at
        FROM jobs WHERE id = ${rerunJobId}`;
      assert.equal(rerunRow.status, "pending");
      assert.equal(rerunRow.parent_job_id, parent.id);
      assert.equal(rerunRow.canvas_id, canvasId);
      assert.deepEqual(rerunRow.payload_json, { marker: "keep-payload", related_finding_ids: [] });
      assert.equal(rerunRow.agent_snapshot_json.model, "model-current");
      assert.deepEqual(rerunRow.agent_snapshot_json.job_replay_policy, baselineSnapshot.job_replay_policy,
        "actual rerun preserves the creation declaration without upgrading it");
      assert.equal(rerunRow.agent_snapshot_json.job_replay_policy?.replay_policy, "never");
      assert.notDeepEqual(rerunRow.agent_snapshot_json, baselineSnapshot);
      for (const field of [
        "sandbox_id",
        "lease_expires_at",
        "claimed_at",
        "started_at",
        "finished_at",
        "heartbeat_at",
        "error",
      ]) {
        assert.equal(rerunRow[field], null, `${field} must be cleared`);
      }
      const [factAfter] = await sql`
        SELECT title, status, verification_status, body_json
        FROM canvas_nodes WHERE id = ${factNodeId}`;
      assert.deepEqual(factAfter, {
        title: "keep fact",
        status: "verified",
        verification_status: "verified",
        body_json: { marker: "keep-fact" },
      });
      const [intentAfter] = await sql`
        SELECT status, body_json FROM canvas_nodes
        WHERE job_id = ${rerunJobId} AND node_type = 'intent'`;
      assert.equal(intentAfter.status, "pending");
      assert.equal(intentAfter.body_json.marker, `intent-${rerunJobId}`);
      const [attemptAfter] = await sql`
        SELECT status, phase, outcome_json, error, finished_at, updated_at
        FROM job_attempts WHERE id = ${String(oldAttempt.id)}`;
      const [effectAfter] = await sql`
        SELECT status, replay_policy, settlement_json, error, settled_at, updated_at
        FROM job_attempt_effects
        WHERE attempt_id = ${String(oldAttempt.id)} AND effect_id = 'agent-run'`;
      assert.deepEqual(attemptAfter, attemptBefore);
      assert.deepEqual(effectAfter, effectBefore);

      const concurrentClaims = await Promise.all([
        dispatcherModule.claimPendingJobs(),
        dispatcherModule.claimPendingJobs(),
      ]);
      assert.equal(
        concurrentClaims.flat().filter((job) => job.id === rerunJobId).length,
        1,
        "two Dispatcher loops must claim a rerun Job once",
      );
      const [claimedRerun] = await sql`SELECT status FROM jobs WHERE id = ${rerunJobId}`;
      assert.equal(claimedRerun.status, "claimed");
      const rerunAttempts = await sql`
        SELECT attempt_no, status FROM job_attempts
        WHERE job_id = ${rerunJobId} ORDER BY attempt_no`;
      assert.deepEqual(rerunAttempts.map((attempt) => Number(attempt.attempt_no)), [1, 2]);
      assert.deepEqual(rerunAttempts.map((attempt) => attempt.status), ["interrupted", "active"]);
      assert.ok((await sql`SELECT replay_policy FROM job_attempts WHERE job_id=${rerunJobId}`).every(row => row.replay_policy === "never"));
      await attemptModule.settleAttemptTerminal(sql, rerunJobId, "succeeded", { reason: "fixture" });
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${rerunJobId}`;

      // A re-freeze racing both dispatcher loops is serialized by the shared
      // advisory lock. Regardless of who acquires it first, exactly one claim
      // occurs and no pending snapshot can be claimed half-written.
      const raceSnapshot = await currentSnapshot();
      const raceJob = await insertJob({ status: "orphan", snapshot: raceSnapshot });
      const raceJobId = String(raceJob.id);
      const [raceResponse, raceClaimA, raceClaimB] = await Promise.all([
        post(raceJobId, "rerun-current"),
        dispatcherModule.claimPendingJobs(),
        dispatcherModule.claimPendingJobs(),
      ]);
      assert.equal(raceResponse.statusCode, 200, raceResponse.payload);
      const [raceState] = await sql`SELECT status FROM jobs WHERE id = ${raceJobId}`;
      const finalRaceClaims = raceState.status === "pending"
        ? await dispatcherModule.claimPendingJobs()
        : [];
      assert.equal(
        [...raceClaimA, ...raceClaimB, ...finalRaceClaims].filter((job) => job.id === raceJobId).length,
        1,
      );
      const [raceClaimed] = await sql`SELECT status, agent_snapshot_json FROM jobs WHERE id = ${raceJobId}`;
      assert.equal(raceClaimed.status, "claimed");
      assert.equal(raceClaimed.agent_snapshot_json.model, "model-current");
      await attemptModule.settleAttemptTerminal(sql, raceJobId, "succeeded", { reason: "fixture" });
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${raceJobId}`;

      // waiting_human owns a live Attempt. Pending effects first block recovery;
      // only after the fake runner reports exit may requeue close ownership.
      const waitingSnapshot = await currentSnapshot();
      const waitingJob = await insertJob({
        status: "waiting_human",
        snapshot: waitingSnapshot,
        sandboxId: "waiting-human-sandbox",
      });
      const waitingJobId = String(waitingJob.id);
      const waitingAttempt = await attemptModule.createAttempt(
        sql,
        waitingJobId,
        attemptIdentity(waitingSnapshot),
      );
      await attemptModule.beginEffect(sql, String(waitingAttempt.id), {
        effectId: "waiting-agent-run",
        kind: "agent_run",
        step: 1,
        replayPolicy: "never",
      });
      const waitingBlocked = await post(waitingJobId, "rerun-current");
      assert.equal(waitingBlocked.statusCode, 409, waitingBlocked.payload);
      assert.equal(waitingBlocked.json().error_code, "REPAIR_EFFECT_UNRESOLVED");
      await attemptModule.settleEffect(sql, String(waitingAttempt.id), "waiting-agent-run", {
        status: "settled", outcome: { fixture: "fake runner exit observed" },
      });
      const waitingResponse = await post(waitingJobId, "rerun-current");
      assert.equal(waitingResponse.statusCode, 409, waitingResponse.payload);
      assert.equal(waitingResponse.json().error_code,"HUMAN_REPLY_REQUIRED");
      const [waitingAfter] = await sql`SELECT status, sandbox_id FROM jobs WHERE id = ${waitingJobId}`;
      const [waitingAttemptAfter] = await sql`
        SELECT status, phase FROM job_attempts WHERE id = ${String(waitingAttempt.id)}`;
      const [waitingEffectAfter] = await sql`
        SELECT status, replay_policy FROM job_attempt_effects
        WHERE attempt_id = ${String(waitingAttempt.id)} AND effect_id = 'waiting-agent-run'`;
      assert.deepEqual(waitingAfter, { status: "waiting_human", sandbox_id: "waiting-human-sandbox" });
      assert.equal(waitingAttemptAfter.status,"active");
      assert.deepEqual(waitingEffectAfter, { status: "settled", replay_policy: "never" });
      await sql`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = ${waitingJobId}`;

      const taskWaitingCanvasId = randomUUID();
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${taskWaitingCanvasId}, ${projectId}, 'waiting human task resume', ${sql.json({
          network_policy: { allow_egress: false },
        })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${taskWaitingCanvasId}, 'root', 'root', 'active', ${sql.json({})})`;
      const taskWaitingSnapshot = await currentSnapshot(taskWaitingCanvasId);
      const taskWaitingJob = await insertJob({
        canvas: taskWaitingCanvasId,
        status: "waiting_human",
        snapshot: taskWaitingSnapshot,
      });
      const taskWaitingJobId = String(taskWaitingJob.id);
      const taskWaitingAttempt = await attemptModule.createAttempt(
        sql,
        taskWaitingJobId,
        attemptIdentity(taskWaitingSnapshot),
      );
      await attemptModule.beginEffect(sql, String(taskWaitingAttempt.id), {
        effectId: "task-waiting-agent-run",
        kind: "agent_run",
        step: 1,
        replayPolicy: "never",
      });
      const taskWaitingBlocked = await app.inject({ method: "POST", url: `/tasks/${taskWaitingCanvasId}/resume-session` });
      assert.equal(taskWaitingBlocked.statusCode, 409, taskWaitingBlocked.payload);
      assert.equal(taskWaitingBlocked.json().error_code, "REPAIR_EFFECT_UNRESOLVED");
      await attemptModule.settleEffect(sql, String(taskWaitingAttempt.id), "task-waiting-agent-run", {
        status: "settled", outcome: { fixture: "fake runner exit observed" },
      });
      const taskWaitingResume = await app.inject({
        method: "POST",
        url: `/tasks/${taskWaitingCanvasId}/resume-session`,
      });
      assert.equal(taskWaitingResume.statusCode, 409, taskWaitingResume.payload);
      assert.equal(taskWaitingResume.json().error_code,"HUMAN_REPLY_REQUIRED");
      const [taskWaitingAfter] = await sql`SELECT status FROM jobs WHERE id = ${taskWaitingJobId}`;
      const [taskWaitingAttemptAfter] = await sql`
        SELECT status FROM job_attempts WHERE id = ${String(taskWaitingAttempt.id)}`;
      assert.equal(taskWaitingAfter.status, "waiting_human");
      assert.equal(taskWaitingAttemptAfter.status, "active");
      await sql`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = ${taskWaitingJobId}`;
      // #490: a terminal Job must answer with a stable error_code, not a bare 409.
      const terminalCancel = await app.inject({
        method: "POST",
        url: `/jobs/${taskWaitingJobId}/cancel`,
      });
      assert.equal(terminalCancel.statusCode, 409, terminalCancel.payload);
      assert.equal(terminalCancel.json().error_code, "JOB_NOT_CANCELLABLE");
      // 201 is outside every scheduling class, so the class guard rejects it
      // before the pending-status check.
      const fixedPriority = await app.inject({
        method: "PATCH",
        url: `/jobs/${taskWaitingJobId}/priority`,
        headers: { "content-type": "application/json" },
        payload: { priority: coreModule.FIXED_PRIORITY.role + 1 },
      });
      assert.equal(fixedPriority.statusCode, 409, fixedPriority.payload);
      assert.equal(fixedPriority.json().error_code, "PRIORITY_FIXED");

      // Every non-recoverable state is rejected before snapshot resolution or
      // mutation. In particular, running work cannot be re-frozen in place.
      for (const status of ["pending", "claimed", "provisioning", "running"]) {
        const restricted = await insertJob({ status, snapshot: waitingSnapshot });
        const restrictedId = String(restricted.id);
        const before = restricted.agent_snapshot_json;
        const response = await post(restrictedId, "rerun-current");
        assert.equal(response.statusCode, 409, `${status}: ${response.payload}`);
        assert.equal(response.json().error_code, "JOB_NOT_RESUMABLE");
        const [after] = await sql`
          SELECT status, agent_snapshot_json FROM jobs WHERE id = ${restrictedId}`;
        assert.equal(after.status, status);
        assert.deepEqual(after.agent_snapshot_json, before);
        await sql`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = ${restrictedId}`;
      }

      // Task-level interrupted batches and the single-Job fallback both use
      // frozen snapshots. One stale member rejects the entire batch and lists
      // the exact Job IDs; no sibling is partially re-enqueued.
      const batchCanvasId = randomUUID();
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${batchCanvasId}, ${projectId}, 'stale batch', ${sql.json({
          network_policy: { allow_egress: false },
        })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${batchCanvasId}, 'root', 'root', 'active', ${sql.json({})})`;
      const batchCurrentSnapshot = await currentSnapshot(batchCanvasId);
      const staleBatchSnapshot = {
        ...batchCurrentSnapshot,
        model: "model-before-current",
        upstream_model: "model-before-current",
      };
      const freshBatchJob = await insertJob({
        canvas: batchCanvasId,
        status: "orphan",
        snapshot: batchCurrentSnapshot,
        error: "调度器重启（执行中断）",
      });
      const staleBatchJob = await insertJob({
        canvas: batchCanvasId,
        status: "orphan",
        snapshot: staleBatchSnapshot,
        error: "调度器重启（执行中断）",
      });
      for (const job of [freshBatchJob, staleBatchJob]) {
        await sql`
          INSERT INTO job_attempts (
            job_id, attempt_no, status, phase, snapshot_identity_json,
            state_json, outcome_json, error, started_at, finished_at
          ) VALUES (
            ${String(job.id)}, 1, 'orphan', 'terminal', ${sql.json({})},
            ${sql.json({})}, ${sql.json({ reason: "scheduler_restart" })},
            'scheduler restart', now() - interval '2 minutes', now() - interval '1 minute'
          )`;
      }
      const batchResume = await app.inject({
        method: "POST",
        url: `/tasks/${batchCanvasId}/resume-session`,
      });
      assert.equal(batchResume.statusCode, 409, batchResume.payload);
      assert.equal(batchResume.json().error_code, "SNAPSHOT_STALE");
      assert.deepEqual(batchResume.json().job_ids, [String(staleBatchJob.id)]);
      const batchStates = await sql`
        SELECT id, status FROM jobs
        WHERE id = ANY(${[String(freshBatchJob.id), String(staleBatchJob.id)]}::uuid[])
        ORDER BY id`;
      assert.ok(batchStates.every((job) => job.status === "orphan"));

      const singleCanvasId = randomUUID();
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${singleCanvasId}, ${projectId}, 'stale single', ${sql.json({
          network_policy: { allow_egress: false },
        })})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES (${singleCanvasId}, 'root', 'root', 'active', ${sql.json({})})`;
      const singleJob = await insertJob({
        canvas: singleCanvasId,
        status: "failed",
        snapshot: staleBatchSnapshot,
      });
      const singleResume = await app.inject({
        method: "POST",
        url: `/tasks/${singleCanvasId}/resume-session`,
      });
      assert.equal(singleResume.statusCode, 409, singleResume.payload);
      assert.equal(singleResume.json().error_code, "SNAPSHOT_STALE");
      assert.deepEqual(singleResume.json().job_ids, [String(singleJob.id)]);
      const [singleAfter] = await sql`SELECT status FROM jobs WHERE id = ${String(singleJob.id)}`;
      assert.equal(singleAfter.status, "failed");

      // #928: exercise the actual recovery route before issuing a replacement
      // ordinary token. The frozen Job-wide cap and its consumed 19/20 survive.
      const { mintJobToken } = await import("./gateway.js");
      const quotaUpstream = fastifyModule.default();
      let quotaUpstreamCalls = 0;
      quotaUpstream.post("/v1/messages", async () => {
        quotaUpstreamCalls++;
        return { id: "offline-quota", type: "message", role: "assistant", model: "model-a",
          content: [{ type: "text", text: "offline" }], stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 } };
      });
      const quotaUrl = await quotaUpstream.listen({ host: "127.0.0.1", port: 0 });
      try {
        await sql`UPDATE credentials
          SET public_metadata_json=${sql.json({ base_url: quotaUrl })},
              settings_config_json=jsonb_set(COALESCE(settings_config_json, '{}'::jsonb), '{baseUrl}', to_jsonb(${quotaUrl}::text))
          WHERE id=${baselineCredentialId}`;
        const quotaRoleId = randomUUID(), quotaConfigId = randomUUID();
        const quotaRole = `quota_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        await sql.begin(async tx => {
          const color = await allocateRoleUiColor(tx as unknown as typeof sql);
          await tx`INSERT INTO agent_roles(id,name,title,description,builtin,kind,ui_color)
            VALUES(${quotaRoleId},${quotaRole},'Quota recovery','Offline quota recovery',false,'role',${color})`;
        });
        await sql`INSERT INTO role_configs(id,role_id,agent_cli,model,runtime_knobs_json)
          VALUES(${quotaConfigId},${quotaRoleId},'pi','model-a',${sql.json({ jobTokenMaxRequests: 20 })})`;
        for (const replacementCap of [0, 20]) {
          await sql`UPDATE role_configs SET runtime_knobs_json=${sql.json({ jobTokenMaxRequests: 20 })},version=version+1 WHERE id=${quotaConfigId}`;
          const quotaCanvas = randomUUID(), quotaJob = randomUUID();
          await sql`INSERT INTO canvases(id,project_id,title,target_json)
            VALUES(${quotaCanvas},${projectId},'Quota recovery',${sql.json({ network_policy: { allow_egress: false } })})`;
          await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status,body_json)
            VALUES(${quotaCanvas},'root','Quota recovery','active','{}')`;
          const resolved = await snapshotModule.freezeAgentSnapshotNetworkPolicy(sql, quotaCanvas,
            await coreModule.resolveAgentSnapshotForJob(sql, projectId, quotaRole));
          const { snapshotWithKnobs: frozen } = await freezeJobRuntimeConfiguration(sql,
            { projectId, type: quotaRole, timeoutSec: 3600, maxRequests: 20 }, resolved);
          await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
            VALUES(${quotaJob},${projectId},${quotaCanvas},${quotaRole},'running',${sql.json(frozen as never)},now(),3600,now()+interval '1 hour')`;
          await sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title,status,body_json)
            VALUES(${quotaCanvas},${quotaJob},'intent','Quota recovery','running','{}')`;
          const oldQuotaAttempt = await attemptModule.createAttempt(sql, quotaJob, attemptIdentity(frozen));
          const oldToken = await mintJobToken({ jobId: quotaJob, projectId, credentialId: baselineCredentialId, maxRequests: 20 });
          const send = (plaintext: string) => app.inject({ method: "POST", url: "/gateway/v1/messages",
            headers: { authorization: `Bearer ${plaintext}` }, payload: { model: "model-a", max_tokens: 1, messages: [] } });
          for (let i = 0; i < 19; i++) {
            const response = await send(oldToken.plaintext);
            assert.equal(response.statusCode, 200, response.body);
          }
          const waitForQuotaSettlement = async (expected: number) => {
            for (let poll = 0; poll < 200; poll++) {
              const [row] = await sql`SELECT count(*)::int AS n FROM job_usage_ledger WHERE job_id=${quotaJob} AND settlement_status='settled'`;
              if (row.n === expected) return;
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.fail(`quota fixture expected ${expected} settled requests`);
          };
          await waitForQuotaSettlement(19);
          await attemptModule.markAttemptInterrupted(sql, quotaJob, "quota recovery fixture");
          await sql`UPDATE jobs SET status='orphan',finished_at=now() WHERE id=${quotaJob}`;
          await sql`UPDATE role_configs SET runtime_knobs_json=${sql.json({ jobTokenMaxRequests: replacementCap })},version=version+1 WHERE id=${quotaConfigId}`;
          const [oldAttemptEvidence] = await sql`SELECT * FROM job_attempts WHERE id=${String(oldQuotaAttempt.id)}`;
          const oldEffects = [...await sql`SELECT * FROM job_attempt_effects WHERE attempt_id=${String(oldQuotaAttempt.id)} ORDER BY id`];
          const oldPolicies = [...await sql`SELECT event_id,payload_json FROM events WHERE job_id=${quotaJob}
            AND type='control_receipt' AND payload_json->>'operation'='gateway_request_budget' ORDER BY job_seq`];
          assert.ok(oldPolicies.length > 0, "first mint durably freezes the request policy");
          const recovery = await post(quotaJob, "rerun-current");
          assert.equal(recovery.statusCode, 200, recovery.body);
          const [requeued] = await sql`SELECT status,agent_snapshot_json FROM jobs WHERE id=${quotaJob}`;
          assert.equal(requeued.status, "pending");
          const [revoked] = await sql`SELECT status,used_requests FROM job_tokens WHERE id=${oldToken.id}`;
          assert.equal(revoked.status, "revoked"); assert.equal(revoked.used_requests, 19);
          const claims = await dispatcherModule.claimPendingJobs();
          assert.equal(claims.filter(job => job.id === quotaJob).length, 1);
          const [activeQuotaAttempt] = await sql`SELECT id,attempt_no FROM job_attempts WHERE job_id=${quotaJob} AND status='active'`;
          assert.ok(activeQuotaAttempt); assert.equal(activeQuotaAttempt.attempt_no, 2);
          await sql`UPDATE jobs SET status='running',started_at=now(),lease_expires_at=now()+interval '1 hour' WHERE id=${quotaJob}`;
          const replacement = await mintJobToken({ jobId: quotaJob, projectId, credentialId: baselineCredentialId, maxRequests: replacementCap });
          const [limits] = await sql`SELECT max_requests,request_total_limit FROM job_tokens WHERE id=${replacement.id}`;
          assert.equal(limits.max_requests, 20); assert.equal(limits.request_total_limit, 20);
          const beforeCalls = quotaUpstreamCalls;
          const responses = await Promise.all([send(replacement.plaintext), send(replacement.plaintext)]);
          assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 429]);
          assert.equal(quotaUpstreamCalls, beforeCalls + 1);
          const state = async () => ({
            tokens: [...await sql`SELECT id,used_requests,used_tokens FROM job_tokens WHERE job_id=${quotaJob} ORDER BY id`],
            effects: [...await sql`SELECT * FROM job_attempt_effects WHERE job_id=${quotaJob} ORDER BY id`],
            ledger: [...await sql`SELECT * FROM job_usage_ledger WHERE job_id=${quotaJob} ORDER BY id`],
          });
          await waitForQuotaSettlement(20);
          const beforeDenied = await state();
          assert.equal((await send(replacement.plaintext)).statusCode, 429);
          assert.deepEqual(await state(), beforeDenied);
          assert.equal(quotaUpstreamCalls, beforeCalls + 1);
          const [oldAttemptAfter] = await sql`SELECT * FROM job_attempts WHERE id=${String(oldQuotaAttempt.id)}`;
          assert.deepEqual(oldAttemptAfter, oldAttemptEvidence);
          const policiesAfter = [...await sql`SELECT event_id,payload_json FROM events WHERE job_id=${quotaJob}
            AND type='control_receipt' AND payload_json->>'operation'='gateway_request_budget' ORDER BY job_seq`];
          for (const oldPolicy of oldPolicies) assert.deepEqual(policiesAfter.find(row => row.event_id === oldPolicy.event_id), oldPolicy);

          assert.deepEqual([...await sql`SELECT * FROM job_attempt_effects WHERE attempt_id=${String(oldQuotaAttempt.id)} ORDER BY id`], oldEffects);
          await attemptModule.settleAttemptTerminal(sql, quotaJob, "succeeded", { reason: "fixture" });
          await sql`UPDATE jobs SET status='succeeded',finished_at=now() WHERE id=${quotaJob}`;
        }
      } finally { await quotaUpstream.close(); }

      // #951: real SQL proves current-Attempt attribution and immutable receipt observations.
      {
        const { readCompletionFailureDiagnostic } = await import("./completion-failure-diagnostic.js");
        const { completionInputDigest, completionReceiptId, completionDoneEventId } = await import("./domains/event-ingestion/completion-receipt.js");
        const fixture = await insertJob({ status: "running" });
        const id = String(fixture.id);
        const prior = await attemptModule.createAttempt(sql, id, attemptIdentity(baselineSnapshot));
        const addEvent = async (attempt: string, eventId: string, type: string, payload: Record<string, unknown> = {}) => {
          const [{ seq }] = await sql`SELECT COALESCE(MAX(job_seq),0)+1 AS seq FROM events WHERE job_id=${id}`;
          await sql`INSERT INTO events(job_id,attempt_id,event_id,job_seq,type,payload_json)
            VALUES(${id},${attempt},${eventId},${seq},${type},${sql.json(z.json().parse(payload))})`;
        };
        const addFinding = async (attempt: string) => {
          const eventId = randomUUID(), artifactId = randomUUID(), finding = randomUUID();
          await addEvent(attempt, eventId, "finding");
          await sql`INSERT INTO artifacts(id,project_id,canvas_id,job_id,artifact_key,kind,source_event_id,source_operation)
            VALUES(${artifactId},${projectId},${canvasId},${id},${`diagnostic:${artifactId}`},'finding',${eventId},'emit_finding')`;
          await sql`INSERT INTO findings(id,project_id,job_id,artifact_id,fingerprint,title)
            VALUES(${finding},${projectId},${id},${artifactId},${finding},'Synthetic diagnostic output')`;
        };
        await addFinding(String(prior.id));
        await attemptModule.markAttemptInterrupted(sql, id, "diagnostic fixture rollover");
        const current = await attemptModule.createAttempt(sql, id, attemptIdentity(baselineSnapshot));
        await addFinding(String(current.id));
        await addEvent(String(current.id), randomUUID(), "fact");
        await sql`INSERT INTO artifacts(project_id,canvas_id,job_id,artifact_key,kind,source_operation)
          VALUES(${projectId},${canvasId},${id},${`unattributed:${randomUUID()}`},'finding','emit_finding')`;
        const beforeJob = [...await sql`SELECT * FROM jobs WHERE id=${id}`];
        const beforeAttempts = [...await sql`SELECT * FROM job_attempts WHERE job_id=${id} ORDER BY attempt_no`];
        const input = { jobId: id, attemptId: String(current.id), snapshot: baselineSnapshot };
        const read = () => readCompletionFailureDiagnostic(input, sql);
        const first = await read();
        assert.equal(first.completion_state, "no_durable_receipt_observed");
        assert.deepEqual(first.output_counts, { scope: "event_attributed_current_attempt", artifacts: 1, findings: 1, facts: 1,
          reports: null, report_attribution: "report tables have no Attempt identity", unattributed_job_artifacts: 1 });
        const appendReceipt = async (key: string, accepted: boolean) => {
          await addEvent(String(current.id), completionReceiptId(id, key), "control_receipt", {
            v: 1, operation: "mark_job_done", idempotency_key: key, proposal_revision: accepted ? 1 : 0,
            attempt_id: String(current.id), snapshot_digest: completionInputDigest(baselineSnapshot), status: accepted ? "persisted_deferred" : "rejected",
            result: { statusCode: accepted ? 200 : 409, body: { accepted, error_code: accepted ? "" : "invalid_done", summary: "do not expose raw summary" } },
          });
        };
        const rejectedKey = randomUUID(), acceptedKey = randomUUID();
        await appendReceipt(rejectedKey, false);
        const [originalReceipt] = await sql`SELECT * FROM events WHERE job_id=${id} AND event_id=${completionReceiptId(id, rejectedKey)}`;
        assert.equal((await read()).completion_state, "rejected");
        await appendReceipt(acceptedKey, true);
        const accepted = await read();
        assert.equal(accepted.completion_state, "accepted_awaiting_settlement");
        assert.ok(JSON.stringify(accepted.references).includes(`receipt_key=${acceptedKey}`));
        assert.ok(!JSON.stringify(accepted).includes("do not expose raw summary"));
        await addEvent(String(current.id), completionDoneEventId(id, acceptedKey), "done");
        assert.equal((await read()).completion_state, "done_event_persisted");
        assert.deepEqual([...await sql`SELECT * FROM jobs WHERE id=${id}`], beforeJob);
        assert.deepEqual([...await sql`SELECT * FROM job_attempts WHERE job_id=${id} ORDER BY attempt_no`], beforeAttempts);
        const [unchangedReceipt] = await sql`SELECT * FROM events WHERE job_id=${id} AND event_id=${completionReceiptId(id, rejectedKey)}`;
        assert.deepEqual(unchangedReceipt, originalReceipt);
      }

      // #1320：只换模型重跑，必须保留创建期冻结的目标环境（2.0），否则 2.0 任务会搜到 1.0 的知识。
      const targetedSnapshot = { ...unfrozenSnapshot, environment: { software: "openharmony", version: "2.0" } };
      const targeted = await preflightFailureWith(targetedSnapshot);
      const targetedRerun = await post(targeted.id, "rerun-current");
      assert.equal(targetedRerun.statusCode, 200, targetedRerun.payload);
      const [targetedRow] = await sql`SELECT agent_snapshot_json, status FROM jobs WHERE id=${targeted.id}`;
      assert.equal(targetedRow.status, "pending");
      assert.deepEqual((targetedRow.agent_snapshot_json as Record<string, unknown>).environment,
        { software: "openharmony", version: "2.0" },
        "换模型重跑必须保留创建期冻结的目标环境");

      // 仅旧字段 target_environment=2.0、Canvas 为 1.0：重跑也必须写回 2.0（评审 r3 的第二条对照）。
      const legacyEnvSnapshot = { ...unfrozenSnapshot, target_environment: { software: "openharmony", version: "2.0" } };
      const legacyTarget = await preflightFailureWith(legacyEnvSnapshot);
      await sql`UPDATE canvases SET target_json = COALESCE(target_json, '{}'::jsonb)
          || ${sql.json({ target_environment: { software: "openharmony", version: "1.0" } } as never)}
        WHERE id = ${canvasId}`;
      const legacyRerun = await post(legacyTarget.id, "rerun-current");
      assert.equal(legacyRerun.statusCode, 200, legacyRerun.payload);
      const [legacyRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${legacyTarget.id}`;
      assert.deepEqual((legacyRow.agent_snapshot_json as Record<string, unknown>).environment,
        { software: "openharmony", version: "2.0" },
        "只有旧字段时也必须保留 2.0，不能被 Canvas 的 1.0 覆盖");

      // #1618：provision 前置失败/自动重试与启动 reconcileProvisioning 在创建 Attempt 2 前必须
      // 持有内核 gateway_request_budget 回执，避免后继 Attempt 在 mintJobToken 永久撞
      // GATEWAY_REQUEST_BUDGET_HISTORY_MISSING；同时无回执多 Attempt 仍严格 fail closed。
      await t.test("#1618 pre-IO 预算回执覆盖 provision 重试、reconcileProvisioning 且保持缺历史 fail-closed", async () => {
        // 清理前序用例遗留的 pending/claimed/provisioning 任务，隔离 dispatchOnce 与 reconcileProvisioning。
        await sql`UPDATE jobs SET status='cancelled', finished_at=COALESCE(finished_at, now())
          WHERE status IN ('pending', 'claimed', 'provisioning')`;
        const readyTimeoutCanvas = `issue1618-timeout-${randomUUID()}`;
        const deferredCanvas = `issue1618-deferred-${randomUUID()}`;
        for (const [cid, title] of [
          [readyTimeoutCanvas, "1618 timeout fixture"],
          [deferredCanvas, "1618 deferred fixture"],
        ] as const) {
          await sql`INSERT INTO canvases(id,project_id,title,target_json)
            VALUES(${cid},${projectId},${title},${sql.json({ network_policy: { allow_egress: false } })})`;
        }
        const current1618 = JSON.parse(
          JSON.stringify(await currentSnapshot(deferredCanvas)),
        ) as Awaited<ReturnType<typeof currentSnapshot>>;
        const finite1618 = { ...current1618, runtime_knobs: { ...current1618.runtime_knobs, job_token_max_requests: 5 } };
        const budgetReceipts = (jobId: string) => sql`SELECT event_id, payload_json FROM events
          WHERE job_id=${jobId} AND type='control_receipt' AND payload_json->>'operation'='gateway_request_budget' ORDER BY job_seq`;

        // 1) 真实 dispatchOnce 遇 provision READY_TIMEOUT：首个 pre-call 检查点在 provision 之前
        //    即落盘 gateway_request_budget 回执，后续 resume/rerun 与 mintJobToken 保留上限 5。
        const timeoutJob = await insertJob({ canvas: readyTimeoutCanvas, status: "pending", snapshot: finite1618 });
        const timeoutId = String(timeoutJob.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${timeoutId}`;
        let timeoutProvisions = 0;
        const previousHubEnabled = config.hub.enabled;
        const [savedGlobalSettings] = await sql`SELECT rules_json FROM global_settings WHERE id='global'`;
        fixtureRuntime.agentMode = "real";
        fixtureRuntime.provider = "fake";
        Object.assign(config.hub, { enabled: false });
        await sql`UPDATE global_settings SET rules_json=${sql.json({ ...savedGlobalSettings!.rules_json, hubEnabled: false })} WHERE id='global'`;
        runner.provision = async () => {
          timeoutProvisions += 1;
          // 断言回执已在进入 runner.provision 之前落库。
          const seen = await budgetReceipts(timeoutId);
          assert.equal(seen.length, 1, "gateway_request_budget 回执必须在 provision 之前写入");
          throw new Error("Sandbox health check timed out after 30s");
        };
        try {
          assert.equal(await dispatcherModule.dispatchOnce(), 1);
        } finally {
          await dispatcherModule.drainInFlight();
          await sql`UPDATE global_settings SET rules_json=${sql.json(savedGlobalSettings!.rules_json)} WHERE id='global'`;
          Object.assign(config.hub, { enabled: previousHubEnabled });
          fixtureRuntime.agentMode = previousMode;
          fixtureRuntime.provider = previousProvider;
          runner.provision = previousProvision;
        }
        assert.equal(timeoutProvisions, 1);
        assert.equal((await sql`SELECT status FROM jobs WHERE id=${timeoutId}`)[0].status, "failed");
        assert.equal((await budgetReceipts(timeoutId)).length, 1);

        // 2) 自动 provision 重试（provision_admission_deferred）：Attempt 1 经过 pre-call 检查点
        //    后由 retryProvisioningJob 创建 Attempt 2，Attempt 2 经 dispatch 预检与 mintJobToken 均通过。
        const deferredJob = await insertJob({ canvas: deferredCanvas, status: "claimed", snapshot: finite1618 });
        const deferredId = String(deferredJob.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${deferredId}`;
        const firstAttempt = await attemptModule.createAttempt(sql, deferredId, attemptIdentity(finite1618));
        assert.equal(await budgetModule.ensureDispatchGatewayRequestBudget(sql, {
          jobId: deferredId, attemptId: String(firstAttempt.id), snapshot: finite1618,
        }), true);
        await sql`UPDATE jobs SET status='provisioning' WHERE id=${deferredId}`;
        assert.equal(await dispatcherModule.retryProvisioningJob(
          deferredId, firstAttempt as unknown as Record<string, unknown>, "create admission expired", "provision_admission_deferred",
        ), true);
        assert.equal((await sql`SELECT count(*)::int AS n FROM job_attempts WHERE job_id=${deferredId}`)[0].n, 2);
        const [secondAttempt] = await sql`SELECT id FROM job_attempts WHERE job_id=${deferredId} AND attempt_no=2`;
        await sql`UPDATE jobs SET status='claimed' WHERE id=${deferredId}`;
        assert.equal(await budgetModule.ensureDispatchGatewayRequestBudget(sql, {
          jobId: deferredId, attemptId: String(secondAttempt.id), snapshot: finite1618,
        }), true);
        await sql`UPDATE jobs SET status='running',started_at=now(),lease_expires_at=now()+interval '1 hour' WHERE id=${deferredId}`;
        const deferredToken = await gatewayModule.mintJobToken({
          jobId: deferredId, projectId, credentialId: baselineCredentialId, maxRequests: 99,
        });
        const [deferredCap] = await sql`SELECT max_requests,request_total_limit FROM job_tokens WHERE id=${deferredToken.id}`;
        assert.equal(deferredCap.max_requests, 5);
        assert.equal(deferredCap.request_total_limit, 5);
        assert.equal((await budgetReceipts(deferredId)).length, 1, "重复 ensure 不产生重复回执");

        // 3) 直接调用 retryProvisioningJob（尚未运行 pre-call 检查点的 Attempt 1）也会在建 Attempt 2 前落回执。
        const directRetryJob = await insertJob({ canvas: deferredCanvas, status: "provisioning", snapshot: finite1618 });
        const directRetryId = String(directRetryJob.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${directRetryId}`;
        const directA1 = await attemptModule.createAttempt(sql, directRetryId, attemptIdentity(finite1618));
        assert.equal((await budgetReceipts(directRetryId)).length, 0);
        assert.equal(await dispatcherModule.retryProvisioningJob(
          directRetryId, directA1 as unknown as Record<string, unknown>, "transient pre-create failure", "provision_retry",
        ), true);
        assert.equal((await budgetReceipts(directRetryId)).length, 1);
        await sql`UPDATE jobs SET status='running',started_at=now(),lease_expires_at=now()+interval '1 hour' WHERE id=${directRetryId}`;
        const directToken = await gatewayModule.mintJobToken({
          jobId: directRetryId, projectId, credentialId: baselineCredentialId, maxRequests: 99,
        });
        assert.equal((await sql`SELECT request_total_limit FROM job_tokens WHERE id=${directToken.id}`)[0].request_total_limit, 5);

        // 4) 启动 reconcileProvisioning 覆盖 claim -> pre-call 之间的崩溃窗口：重排回 pending 前先落回执。
        const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/index.js");
        const lifecycleApp = createSqlJobLifecycleApplication();
        const bootCrashJob = await insertJob({ canvas: deferredCanvas, status: "claimed", snapshot: finite1618 });
        const bootCrashId = String(bootCrashJob.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${bootCrashId}`;
        await attemptModule.createAttempt(sql, bootCrashId, attemptIdentity(finite1618));
        const reconciled = await lifecycleApp.reconcileProvisioning();
        assert.equal(reconciled.requeued.some((r) => String(r.id) === bootCrashId), true);
        assert.equal((await budgetReceipts(bootCrashId)).length, 1);
        const bootA2 = await attemptModule.createAttempt(sql, bootCrashId, attemptIdentity(finite1618));
        await sql`UPDATE jobs SET status='claimed' WHERE id=${bootCrashId}`;
        assert.equal(await budgetModule.ensureDispatchGatewayRequestBudget(sql, {
          jobId: bootCrashId, attemptId: String(bootA2.id), snapshot: finite1618,
        }), true);
        await sql`UPDATE jobs SET status='running',started_at=now(),lease_expires_at=now()+interval '1 hour' WHERE id=${bootCrashId}`;
        const bootToken = await gatewayModule.mintJobToken({
          jobId: bootCrashId, projectId, credentialId: baselineCredentialId, maxRequests: 99,
        });
        assert.equal((await sql`SELECT request_total_limit FROM job_tokens WHERE id=${bootToken.id}`)[0].request_total_limit, 5);

        // 5) 负例：无回执多 Attempt（篡改/丢失历史）仍严格 fail closed，不得放行重试、启动对账、dispatch 或 rerun。
        const missingHistoryJob = await insertJob({ canvas: deferredCanvas, status: "claimed", snapshot: finite1618 });
        const missingId = String(missingHistoryJob.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${missingId}`;
        await attemptModule.createAttempt(sql, missingId, attemptIdentity(finite1618));
        await attemptModule.settleAttemptTerminal(sql, missingId, "failed", { reason: "unreceipted_legacy" });
        const missingA2 = await attemptModule.createAttempt(sql, missingId, attemptIdentity(finite1618));
        await assert.rejects(
          budgetModule.ensureDispatchGatewayRequestBudget(sql, {
            jobId: missingId, attemptId: String(missingA2.id), snapshot: finite1618,
          }),
          /GATEWAY_REQUEST_BUDGET_HISTORY_MISSING/,
        );
        await sql`UPDATE jobs SET status='provisioning' WHERE id=${missingId}`;
        assert.equal(await dispatcherModule.retryProvisioningJob(
          missingId, missingA2 as unknown as Record<string, unknown>, "should refuse", "provision_admission_deferred",
        ), false, "无回执多 Attempt 不得放行自动 provision 重试");
        const orphanReconciled = await lifecycleApp.reconcileProvisioning();
        assert.equal(orphanReconciled.orphaned.some((r) => String(r.id) === missingId), true);
        assert.equal(orphanReconciled.requeued.some((r) => String(r.id) === missingId), false);
        const [orphanedMissing] = await sql`SELECT status, error FROM jobs WHERE id=${missingId}`;
        assert.equal(orphanedMissing.status, "orphan");
        assert.match(String(orphanedMissing.error), /GATEWAY_REQUEST_BUDGET_HISTORY_MISSING/);
        for (const action of ["resume", "rerun-current"] as const) {
          const denied = await post(missingId, action);
          assert.equal(denied.statusCode, 409, denied.payload);
          assert.equal(denied.json().error_code, "GATEWAY_REQUEST_BUDGET_HISTORY_MISSING");
        }

        // 6) 过期/已取消 Attempt 调用 ensureDispatchGatewayRequestBudget 返回 false 且不落回执。
        const staleJob = await insertJob({ canvas: deferredCanvas, status: "claimed", snapshot: finite1618 });
        const staleId = String(staleJob.id);
        await sql`UPDATE jobs SET started_at=NULL,finished_at=NULL,error=NULL WHERE id=${staleId}`;
        const staleAttempt = await attemptModule.createAttempt(sql, staleId, attemptIdentity(finite1618));
        assert.equal(await budgetModule.ensureDispatchGatewayRequestBudget(sql, {
          jobId: staleId, attemptId: randomUUID(), snapshot: finite1618,
        }), false);
        await sql`UPDATE job_attempts SET cancel_requested=true, cancel_requested_at=now() WHERE id=${String(staleAttempt.id)}`;
        assert.equal(await budgetModule.ensureDispatchGatewayRequestBudget(sql, {
          jobId: staleId, attemptId: String(staleAttempt.id), snapshot: finite1618,
        }), false);
        assert.equal((await budgetReceipts(staleId)).length, 0);
      });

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
