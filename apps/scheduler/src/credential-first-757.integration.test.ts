import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("#757 credential-first integration requires an isolated TEST_DATABASE_URL", {
    skip: "TEST_DATABASE_URL is not set; refusing the scheduler default database",
  }, () => {});
} else {
  test("#757 credential selection, readiness, preferences and immutable history", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_757_${process.pid}_${Date.now()}`;
    const targetUrl = new URL(adminUrl);
    targetUrl.pathname = `/${databaseName}`;
    let created = false;
    let endSql: (() => Promise<unknown>) | undefined;
    let closeApp: (() => Promise<unknown>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      created = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";
      process.env.AGENT_MODE = "fake";
      const [dbModule, snapshotModule, readinessModule, credentialModule, fastifyModule, websocketModule, routesModule] = await Promise.all([
        import("./db.js"), import("./domains/role-runtime-snapshot/application.js"),
        import("./readiness.js"), import("./credentials.js"), import("fastify"),
        import("@fastify/websocket"), import("./routes.js"),
      ]);
      const { sql, migrate } = dbModule;
      const { resolveAgentSnapshotForJob, SnapshotUnresolvableError } = snapshotModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = fastifyModule.default({ logger: false });
      await app.register(websocketModule.default);
      routesModule.registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();
      const projectId = randomUUID();
      const otherProjectId = randomUUID();
      const canvasId = randomUUID();
      const jobId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, '757 isolated'), (${otherProjectId}, '757 other scope')`;
      const [role] = await sql`SELECT id FROM agent_roles WHERE name = 'audit' AND project_id IS NULL`;
      const [seed] = await sql`SELECT agent_cli FROM role_configs WHERE role_id = ${role.id} AND project_id IS NULL`;
      assert.equal(seed.agent_cli, null, "system seed is not an explicit user preference");
      const setConfig = async (value: Record<string, unknown>) => {
        await sql`UPDATE projects SET config_json = ${sql.json(value as never)} WHERE id = ${projectId}`;
      };
      const insertCredential = async (cli: "pi" | "dsh", scope = projectId, model = "claude-sonnet-4", plaintext = "757-fake-test-secret") => {
        const id = randomUUID();
        const secret = credentialModule.encryptSecret(plaintext);
        const settings = cli === "pi"
          ? { provider: "anthropic", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9", models: [{ id: model }] }
          : { config: `llm-pi-ai:\n  providers:\n    anthropic:\n      api: anthropic-messages\n      baseURL: http://127.0.0.1:9\n      models:\n        - id: ${model}\nagent-default-model:\n  provider: anthropic\n  model: ${model}\n` };
        await sql`INSERT INTO credentials (id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4, status, agent_cli, settings_config_json)
          VALUES (${id}, ${`757-${cli}-${id}`}, 'llm_provider', 'anthropic', ${scope}, ${secret.ciphertext}, ${secret.nonce}, ${secret.auth_tag}, ${id}, 'fake', 'active', ${cli}, ${sql.json(settings as never)})`;
        return id;
      };
      const snapshot = (options?: Parameters<typeof resolveAgentSnapshotForJob>[3]) => resolveAgentSnapshotForJob(sql as unknown as Parameters<typeof resolveAgentSnapshotForJob>[0], projectId, "audit", options);
      const assertResolveError = async (code: string, options?: Parameters<typeof resolveAgentSnapshotForJob>[3]) => {
        await assert.rejects(() => snapshot(options), (error: unknown) => {
          assert.ok(error instanceof SnapshotUnresolvableError);
          assert.equal(error.code, code);
          assert.ok(error.repair?.next_action);
          assert.equal(error.repair?.category, code === "provider_credential_cli_mismatch" || code === "provider_credential_allowlist_stale" ? "permanent_failure" : "model_correctable");
          assert.equal(JSON.stringify(error.repair).includes("757-fake-test-secret"), false);
          return true;
        });
      };
      const assertReadinessCli = async (cli: string) => {
        const readiness = await readinessModule.loadReadiness(sql, { projectId });
        const checks = readiness.checks.filter((check) => check.role?.name === "audit");
        assert.ok(checks.length > 0);
        assert.ok(checks.every((check) => check.role?.agent_cli === cli), JSON.stringify(checks));
      };
      const assertReadinessError = async (code: string) => {
        const readiness = await readinessModule.loadReadiness(sql, { projectId });
        const check = readiness.checks.find((item) => item.role?.name === "audit" && item.repair?.code === code);
        assert.ok(check, JSON.stringify(readiness.checks));
        assert.equal(check.state, "fail");
        assert.ok(check.repair?.next_action);
      };
      const piId = await insertCredential("pi");
      await insertCredential("dsh", otherProjectId);
      const first = await snapshot();
      assert.equal(first.agent_cli, "pi");
      assert.equal(first.credential_id, piId);
      await assertReadinessCli("pi");
      const settingsRead = await app.inject({ method: "GET", url: `/projects/${projectId}/settings` });
      assert.equal(settingsRead.statusCode, 200, settingsRead.payload);
      const [afterRead] = await sql`SELECT config_json FROM projects WHERE id = ${projectId}`;
      assert.equal(afterRead.config_json.enabled_credential_ids, undefined, "reads never seed credential IDs");
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, '757 history', ${sql.json({})})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded', ${sql.json(first as never)})`;
      await assertResolveError("provider_credential_cli_mismatch", { agentCli: "dsh" });

      const modelOnlyId = await insertCredential("dsh", projectId, "claude-opus-4");
      assert.equal((await snapshot({ modelRef: "claude-sonnet-4" })).credential_id, piId, "model filters candidates before CLI preference");
      assert.equal((await snapshot({ modelRef: "claude-opus-4" })).credential_id, modelOnlyId);
      await sql`DELETE FROM credentials WHERE id = ${modelOnlyId}`;
      const dshId = await insertCredential("dsh");
      await assertResolveError("provider_credential_multi_match");
      await assertReadinessError("provider_credential_multi_match");
      await setConfig({ default_agent_cli: "pi" });
      assert.equal((await snapshot()).credential_id, piId);
      await assertReadinessCli("pi");
      assert.equal((await snapshot({ agentCli: "dsh" })).credential_id, dshId);
      await setConfig({});
      await sql`UPDATE role_configs SET agent_cli = 'dsh' WHERE role_id = ${role.id} AND project_id IS NULL`;
      assert.equal((await snapshot()).credential_id, dshId, "explicit DSH preference differs from NULL seed");
      await assertReadinessCli("dsh");
      await sql`UPDATE credentials SET status = 'disabled' WHERE id = ${dshId}`;
      assert.equal((await snapshot()).credential_id, piId, "soft global preference cannot exclude unique credential");
      await assertReadinessCli("pi");
      await setConfig({ enabled_credential_ids: [dshId] });
      await assertResolveError("provider_credential_allowlist_stale");
      await assertReadinessError("provider_credential_allowlist_stale");
      await sql`DELETE FROM credentials WHERE id = ${dshId}`;
      await assertResolveError("provider_credential_allowlist_stale");
      await assertReadinessError("provider_credential_allowlist_stale");
      await sql`UPDATE role_configs SET agent_cli = NULL WHERE role_id = ${role.id} AND project_id IS NULL`;
      await setConfig({ enabled_credential_ids: [] });
      assert.equal((await snapshot()).credential_id, null, "fake mode may run without a provider but must never widen an empty whitelist");
      await setConfig({});
      await sql`DELETE FROM credentials WHERE id = ${piId}`;
      const replacement = await insertCredential("pi");
      assert.equal((await snapshot()).credential_id, replacement, "unrestricted project sees replacement without repair of an auto-seeded ID");
      await assertReadinessCli("pi");
      const [historical] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${jobId}`;
      assert.deepEqual(historical.agent_snapshot_json, JSON.parse(JSON.stringify(first)), "credential/settings changes never rewrite historical snapshots");
      const projectRoleWrite = await app.inject({ method: "PUT", url: `/projects/${projectId}/role-configs/${role.id}`, payload: { agent_cli: "pi", model: "claude-sonnet-4" } });
      assert.equal(projectRoleWrite.statusCode, 400, projectRoleWrite.payload);
      await t.test("#1002 two same-project pool accounts freeze independently and execute through the real Gateway", async () => {
        const [http, core, gateway, dispatcher, recovery] = await Promise.all([
          import("node:http"), import("./core.js"), import("./gateway.js"),
          import("./dispatcher.js"), import("./domains/job-control/rerun.js"),
        ]);
        const seenKeys: string[] = [];
        const upstream = http.createServer((request, response) => {
          seenKeys.push(String(request.headers["x-api-key"] ?? ""));
          request.resume();
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ id: "pool-fixture", type: "message", role: "assistant", model: "claude-sonnet-4",
            content: [{ type: "text", text: "fixture result" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
        });
        const gatewayApp = fastifyModule.default({ logger: false });
        try {
          await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
          const address = upstream.address();
          assert.ok(address && typeof address !== "string");
          gateway.registerGateway(gatewayApp);
          await gatewayApp.ready();
          const keys = ["1002-pool-a-fake-secret", "1002-pool-b-fake-secret"];
          const ids = await Promise.all(keys.map(key => insertCredential("pi", projectId, "claude-sonnet-4", key)));
          const settings = { provider: "anthropic", api: "anthropic-messages", baseUrl: `http://127.0.0.1:${address.port}`, models: [{ id: "claude-sonnet-4" }] };
          for (const id of ids) await sql`UPDATE credentials SET settings_config_json=${sql.json(settings)} WHERE id=${id}`;
          await setConfig({ enabled_credential_ids: ids, default_agent_cli: "pi", default_model_ref: "claude-sonnet-4" });
          await sql`UPDATE canvases SET target_json=${sql.json({ network_policy: { allow_egress: false } })} WHERE id=${canvasId}`;
          const firstJob = (await core.createJob({ projectId, canvasId, type: "audit", maxRequests: 2 })).job;
          const secondJob = (await core.createJob({ projectId, canvasId, type: "audit", maxRequests: 2 })).job;
          assert.ok(firstJob, "first pool Job must be created");
          assert.ok(secondJob, "second pool Job must be created");
          const selected = [firstJob, secondJob].map(job => String(job.agent_snapshot_json.credential_id));
          assert.deepEqual([...selected].sort(), [...ids].sort(), "both accounts are used without changing the project default");
          const before = [firstJob, secondJob].map(job => structuredClone(job.agent_snapshot_json));
          // #2058：迁移被拒后，原任务必须仍能凭完整的冻结配置通过下方 Gateway 请求。
          assert.equal(firstJob.status, "pending");
          const migration = await app.inject({ method: "PATCH", url: `/credentials/${selected[0]}`, payload: { provider: "gateway" } });
          assert.equal(migration.statusCode, 409, migration.payload);
          assert.equal(migration.json().error_code, "CREDENTIAL_IN_USE_BY_RUNNING_JOBS");
          assert.deepEqual(migration.json().affected_jobs, [{ id: firstJob.id, status: "pending" }]);
          const [unchanged] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${firstJob.id}`;
          assert.deepEqual(unchanged.agent_snapshot_json, before[0]);
          const claimed = await dispatcher.claimPendingJobs();
          assert.deepEqual(claimed.map(job => job.id).sort(), [firstJob.id, secondJob.id].sort());
          await assertReadinessCli("pi");
          await core.createJob({ projectId, canvasId, type: "audit", maxRequests: 2 });
          const refreshed = await recovery.resolveCurrentSnapshotForExistingJob(sql, firstJob);
          assert.equal(refreshed.credential_id, selected[0], "existing Job recovery preserves its still-authorized account despite changed load");
          for (const [index, job] of [firstJob, secondJob].entries()) {
            const credentialId = selected[index]!;
            assert.equal(job.agent_snapshot_json.runtime_profile.provider_ref.credential_id, credentialId);
            await sql`UPDATE jobs SET status='running', started_at=now(), lease_expires_at=now()+interval '1 hour' WHERE id=${job.id}`;
            const token = await gateway.mintJobToken({ jobId: String(job.id), projectId, credentialId, workload: "main", ttlSec: 3600, maxRequests: 2 });
            const response = await gatewayApp.inject({ method: "POST", url: "/gateway/v1/messages",
              headers: { authorization: `Bearer ${token.plaintext}`, "x-deepsonar-request-id": randomUUID(), "x-deepsonar-workload": "main" },
              payload: { model: "claude-sonnet-4", max_tokens: 1, messages: [{ role: "user", content: "fixture request" }] } });
            assert.equal(response.statusCode, 200, response.payload);
            const [usage] = await sql`SELECT count(*)::int AS entries FROM job_usage_ledger l JOIN job_tokens tok ON tok.id=l.job_token_id
              WHERE l.job_id=${job.id} AND l.project_id=${projectId} AND tok.credential_id=${credentialId} AND l.settlement_status='settled'`;
            assert.equal(usage.entries, 1, "execution settles usage against its own frozen account");
            await assert.rejects(() => gateway.mintJobToken({ jobId: String(job.id), projectId,
              credentialId: selected[1-index]!, workload: "main", ttlSec: 3600 }), "another pool account cannot replace this Job's frozen identity");
            const [stored] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${job.id}`;
            assert.deepEqual(stored.agent_snapshot_json, before[index], "readiness, load and execution do not rewrite the snapshot or budgets");
          }
          assert.deepEqual([...seenKeys].sort(), [...keys].sort(), "the real upstream receives the two distinct test keys");
          await sql`UPDATE credentials SET status='disabled' WHERE id=${selected[0]}`;
          await assertResolveError("provider_credential_allowlist_stale");
          const [stored] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${firstJob.id}`;
          assert.deepEqual(stored.agent_snapshot_json, before[0], "disabling an account does not switch a running Job");
        } finally {
          await gatewayApp.close();
          await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
        }
      });
      // #1096：缺省满额时选了余量同伴并冻结，缺省之后腾出容量也不得把恢复 Job 换回缺省。
      const defaultFull = await insertCredential("pi");
      const frozenPeer = await insertCredential("pi");
      const quotaUpdate = await app.inject({ method: "PATCH", url: `/credentials/${defaultFull}`,
        payload: { metadata: { max_concurrent: 1 } } });
      assert.equal(quotaUpdate.statusCode, 200, quotaUpdate.payload);
      await setConfig({ enabled_credential_ids: [defaultFull, frozenPeer], default_agent_cli: "pi",
        default_model_ref: "claude-sonnet-4", default_credential_id: defaultFull });
      const fillDefault = await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${randomUUID()}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({ credential_id: defaultFull } as never)}) RETURNING id`;
      assert.equal((await snapshot()).credential_id, frozenPeer, "a full default yields the roomy peer");
      await sql`UPDATE jobs SET status='succeeded' WHERE id=${fillDefault[0].id}`;
      assert.equal((await snapshot({ existingCredentialId: frozenPeer })).credential_id, frozenPeer,
        "a freed default must not rotate the frozen recovery identity");
      assert.equal((await snapshot()).credential_id, frozenPeer, "new Jobs rank equal spare capacity by historical assignments before default");
      await t.test("#1078 capacity follows global running occupancy, not project pending/human assignments", async () => {
        // A global credential can be occupied by another project. Its quota is saved through the management API.
        await sql`UPDATE credentials SET project_id=NULL WHERE id=${defaultFull}`;
        const otherCanvas = randomUUID();
        await sql`INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${otherCanvas}, ${otherProjectId}, '1078 other project', ${sql.json({})})`;
        const occupyingJob = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${occupyingJob}, ${otherProjectId}, ${otherCanvas}, 'audit', 'running',
            ${sql.json({ credential_id: defaultFull } as never)})`;
        assert.equal((await snapshot()).credential_id, frozenPeer, "another project's running Job fills the global credential");
        for (const status of ["pending", "waiting_human"]) {
          await sql`UPDATE jobs SET status=${status} WHERE id=${occupyingJob}`;
          assert.equal((await snapshot({ existingCredentialId: defaultFull })).credential_selection?.candidates
            .find(row => row.credential_id === defaultFull)?.capacity?.credential.in_use, 0, `${status} does not occupy a dispatch slot`);
        }
        for (const status of ["pending", "waiting_human"]) {
          const queuedJob = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${queuedJob}, ${projectId}, ${canvasId}, 'audit', ${status},
              ${sql.json({ credential_id: defaultFull } as never)})`;
        }
        assert.equal((await snapshot({ existingCredentialId: defaultFull })).credential_selection?.candidates
          .find(row => row.credential_id === defaultFull)?.capacity?.credential.in_use, 0,
        "local pending and human-wait Jobs do not consume running capacity");
        assert.equal((await snapshot({ existingCredentialId: defaultFull })).credential_id, defaultFull);
        for (const status of ["claimed", "provisioning", "running"]) {
          await sql`UPDATE jobs SET status=${status} WHERE id=${occupyingJob}`;
          assert.equal((await snapshot()).credential_id, frozenPeer, `${status} occupies the same credential slot as admission`);
        }
        const { resolveCurrentSnapshotForExistingJob } = await import("./domains/job-control/rerun.js");
        const frozenDefault = await snapshot({ existingCredentialId: defaultFull, existingJobId: occupyingJob });
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${occupyingJob}`;
        assert.equal((await snapshot({ existingCredentialId: defaultFull })).credential_selection?.candidates
          .find(row => row.credential_id === defaultFull)?.capacity?.credential.in_use, 0, "succeeded does not occupy a dispatch slot");
        const ownJobId = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${ownJobId}, ${projectId}, ${canvasId}, 'audit', 'claimed', ${sql.json(frozenDefault as never)})`;
        const [ownJob] = await sql`SELECT * FROM jobs WHERE id=${ownJobId}`;
        assert.equal((await resolveCurrentSnapshotForExistingJob(sql, ownJob)).credential_id, defaultFull,
          "post-claim recovery excludes its own occupied slot without excluding other Jobs");
        assert.equal((await snapshot()).credential_id, frozenPeer, "new Jobs still count that claimed slot");
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${ownJobId}`;
        assert.equal((await snapshot({ existingCredentialId: frozenPeer })).credential_id, frozenPeer,
          "freeing the global default keeps the still-authorized frozen peer");
      });
      await t.test("#1078 health, model/Provider capacity and frozen audit use real SQL", async () => {
        await sql`UPDATE credentials SET health_status='error',health_error_category='network' WHERE id=${defaultFull}`;
        const healthy = await snapshot();
        assert.equal(healthy.credential_id, frozenPeer);
        assert.equal(healthy.credential_selection?.candidates.find(row => row.credential_id === defaultFull)?.skipped, "health_error");
        await sql`UPDATE credentials SET health_status='ok', public_metadata_json=${sql.json({ model_concurrency: { "claude-sonnet-4": 1 } })}
          WHERE id=${defaultFull}`;
        const activeId = randomUUID();
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
          VALUES(${activeId},${projectId},${canvasId},'audit','running',
            ${sql.json({ credential_id: defaultFull, credential_provider: "anthropic", model: "sonnet", upstream_model: "claude-sonnet-4" })})`;
        const modelSelected = await snapshot();
        assert.equal(modelSelected.credential_id, frozenPeer);
        assert.deepEqual(modelSelected.credential_selection?.candidates.find(row => row.credential_id === defaultFull)?.capacity?.blocked_by, ["model"]);
        const [beforeRules] = await sql`SELECT rules_json FROM global_settings WHERE id='global'`;
        try {
          await sql`UPDATE global_settings SET rules_json=${sql.json({ ...beforeRules.rules_json, maxConcurrentByProvider: { anthropic: 1 } })} WHERE id='global'`;
          const waiting = await snapshot();
          assert.equal(waiting.credential_selection?.error_code, "provider_credential_all_at_capacity");
          const { createJob } = await import("./core.js");
          const queued = (await createJob({ projectId, canvasId, type: "audit" })).job!;
          assert.equal(queued.status, "pending", "capacity does not drop the Job");
          const decision = structuredClone(queued.agent_snapshot_json.credential_selection);
          assert.equal(decision.error_code, "provider_credential_all_at_capacity");
          assert.equal(JSON.stringify(decision).includes("757-fake-test-secret"), false);
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${activeId}`;
          const [stored] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${queued.id}`;
          assert.deepEqual(stored.agent_snapshot_json.credential_selection, decision, "release never rewrites the frozen decision");
        } finally {
          await sql`UPDATE global_settings SET rules_json=${sql.json(beforeRules.rules_json)} WHERE id='global'`;
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${activeId}`;
        }
      });
      await t.test("#1078 fallback model capacity matches the final frozen upstream model", async () => {
        const fallbackSettings = { provider: "anthropic", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9", models: [{ id: "primary" }, { id: "fallback" }] };
        await sql`UPDATE credentials SET settings_config_json=${sql.json(fallbackSettings)},
          public_metadata_json=${sql.json({ model_concurrency: { fallback: 0 } })} WHERE id=${defaultFull}`;
        await sql`UPDATE credentials SET settings_config_json=${sql.json(fallbackSettings)}, public_metadata_json='{}'::jsonb
          WHERE id=${frozenPeer}`;
        await setConfig({ enabled_credential_ids: [defaultFull, frozenPeer], default_agent_cli: "pi",
          default_credential_id: defaultFull, fallback_model_refs: ["fallback"] });
        const selected = await snapshot();
        assert.equal(selected.credential_id, frozenPeer);
        assert.equal(selected.upstream_model, "fallback");
        assert.equal(selected.credential_selection?.candidates.find(row => row.credential_id === defaultFull)?.capacity?.model.id, "fallback");
        assert.deepEqual(selected.credential_selection?.candidates.find(row => row.credential_id === defaultFull)?.capacity?.blocked_by, ["model"]);
        await sql`UPDATE credentials SET public_metadata_json='{}'::jsonb,
          settings_config_json=${sql.json({ ...fallbackSettings, context_window_tokens: 4096 })} WHERE id=${defaultFull}`;
        await sql`UPDATE credentials SET settings_config_json=${sql.json({ ...fallbackSettings, context_window_tokens: 16384 })}
          WHERE id=${frozenPeer}`;
        const capable = await snapshot({ modelRequirements: { min_context_window: 8192 } });
        assert.equal(capable.credential_id, frozenPeer, "an incompatible peer cannot reject the capable candidate");
        assert.equal(capable.credential_selection?.candidates.find(row => row.credential_id === defaultFull)?.skipped, "model_incompatible");
      });
      await sql`UPDATE credentials SET status='disabled' WHERE id IN (${defaultFull}, ${frozenPeer})`;
      await t.test("#1078 ten sequential creations use both 3/10 pools and concurrent claims respect their limits", async () => {
        const { createJob } = await import("./core.js");
        const { claimPendingJobs } = await import("./dispatcher.js");
        const ids = [await insertCredential("pi"), await insertCredential("pi")];
        const limits = [3, 10];
        const [beforeRules] = await sql`SELECT rules_json FROM global_settings WHERE id='global'`;
        // Only this isolated test database is affected. Earlier fixture Jobs cannot compete for slots.
        await sql`UPDATE jobs SET status='succeeded' WHERE status IN ('pending','claimed','provisioning','running','waiting_human')`;
        try {
          await sql`UPDATE global_settings SET rules_json=${sql.json({ ...beforeRules.rules_json,
            maxGlobalJobs: 20, maxJobsPerProject: 20, maxConcurrentProvisioning: 20,
            maxConcurrentByAgentCli: { pi: 20 }, maxConcurrentByProvider: { anthropic: 20 },
          })} WHERE id='global'`;
          for (const [index, id] of ids.entries()) {
            await sql`UPDATE credentials SET public_metadata_json=${sql.json({ max_concurrent: limits[index] })} WHERE id=${id}`;
          }
          await setConfig({ enabled_credential_ids: ids, default_credential_id: ids[0],
            default_agent_cli: "pi", default_model_ref: "claude-sonnet-4" });
          const selected: string[] = [];
          for (let index = 0; index < 10; index++) {
            const job = (await createJob({ projectId, canvasId, type: "audit" })).job!;
            selected.push(String(job.agent_snapshot_json.credential_id));
            const competing = await Promise.all([claimPendingJobs(), claimPendingJobs()]);
            assert.deepEqual(competing.flat().map(row => row.id), [String(job.id)], "exactly one claimant acquires each new Job");
            const active = await sql`SELECT agent_snapshot_json->>'credential_id' AS credential_id, count(*)::int AS count
              FROM jobs WHERE status IN ('claimed','provisioning','running') GROUP BY agent_snapshot_json->>'credential_id'`;
            for (const [slot, id] of ids.entries()) {
              assert.ok(Number(active.find(row => row.credential_id === id)?.count ?? 0) <= limits[slot]!, "claim never exceeds a credential limit");
            }
          }
          assert.deepEqual([...new Set(selected)].sort(), [...ids].sort(), "both authorized accounts are used");
          assert.equal(selected.filter(id => id === ids[0]).length, 3);
          assert.equal(selected.filter(id => id === ids[1]).length, 7);
        } finally {
          await sql`UPDATE jobs SET status='succeeded' WHERE agent_snapshot_json->>'credential_id'=ANY(${ids}::text[])`;
          await sql`UPDATE global_settings SET rules_json=${sql.json(beforeRules.rules_json)} WHERE id='global'`;
        }
      });
      await t.test("#1078 full homogeneous pool freezes a releasable peer rather than a paused default", async () => {
        const { createJob } = await import("./core.js");
        const { claimPendingJobs } = await import("./dispatcher.js");
        const paused = await insertCredential("pi");
        const busy = await insertCredential("pi");
        await setConfig({ enabled_credential_ids: [paused, busy], default_credential_id: paused,
          default_agent_cli: "pi", default_model_ref: "claude-sonnet-4" });
        await sql`UPDATE credentials SET public_metadata_json='{"max_concurrent":1}' WHERE id=${busy}`;
        try {
          for (const metadata of [{ max_concurrent: 0 }, { model_concurrency: { "claude-sonnet-4": 0 } }]) {
            await sql`UPDATE credentials SET public_metadata_json=${sql.json(metadata as never)} WHERE id=${paused}`;
            const occupying = (await createJob({ projectId, canvasId, type: "audit" })).job!;
            assert.equal(occupying.agent_snapshot_json.credential_id, busy);
            assert.ok((await claimPendingJobs()).some(row => row.id === occupying.id));
            const queued = (await createJob({ projectId, canvasId, type: "audit" })).job!;
            assert.equal(queued.status, "pending");
            assert.equal(queued.agent_snapshot_json.credential_id, busy);
            const decision = queued.agent_snapshot_json.credential_selection;
            assert.equal(decision.reason, "capacity_wait");
            assert.equal(decision.selected_credential_id, busy);
            assert.ok(!(await claimPendingJobs()).some(row => row.id === queued.id), "the peer is still full");
            await sql`UPDATE jobs SET status='succeeded' WHERE id=${occupying.id}`;
            assert.ok((await claimPendingJobs()).some(row => row.id === queued.id), "the queued Job can use the released slot");
            const [stored] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${queued.id}`;
            assert.deepEqual(stored.agent_snapshot_json.credential_selection, decision, "claim does not rewrite the frozen route");
            await sql`UPDATE jobs SET status='succeeded' WHERE id=${queued.id}`;
          }
        } finally {
          await sql`UPDATE jobs SET status='succeeded' WHERE agent_snapshot_json->>'credential_id'=ANY(${[paused, busy]}::text[])`;
        }
      });
      await t.test("#1078 concurrent creation, transaction rollback and duplicate ingress preserve claim capacity", async () => {
        const { createJob, createJobInTransaction } = await import("./core.js");
        const { claimPendingJobs } = await import("./dispatcher.js");
        const credentialId = await insertCredential("pi");
        const [beforeRules] = await sql`SELECT rules_json FROM global_settings WHERE id='global'`;
        await sql`UPDATE jobs SET status='succeeded' WHERE status IN ('pending','claimed','provisioning','running','waiting_human')`;
        await sql`UPDATE credentials SET public_metadata_json='{"max_concurrent":1}' WHERE id=${credentialId}`;
        await setConfig({ enabled_credential_ids: [credentialId], default_credential_id: credentialId,
          default_agent_cli: "pi", default_model_ref: "claude-sonnet-4" });
        try {
          await sql`UPDATE global_settings SET rules_json=${sql.json({ ...beforeRules.rules_json,
            maxGlobalJobs: 8, maxJobsPerProject: 8, maxConcurrentProvisioning: 8,
            maxConcurrentByAgentCli: { pi: 8 }, maxConcurrentByProvider: { anthropic: 1 },
          })} WHERE id='global'`;
          const beforeCapacity = (await snapshot()).credential_selection?.candidates[0]?.capacity;
          assert.equal(beforeCapacity?.credential.in_use, 0);
          const rolledBackIngress = randomUUID();
          const rollbackFailure = new Error("1078 rollback after credential selection and Job insertion");
          let rolledBackJobId = "";
          await assert.rejects(() => sql.begin(async tx => {
            const prepared = await createJobInTransaction(tx as unknown as typeof sql,
              { projectId, canvasId, type: "audit", ingressKey: rolledBackIngress });
            rolledBackJobId = String(prepared.created.id);
            assert.equal(prepared.snapshotWithKnobs.credential_id, credentialId);
            assert.equal((await tx`SELECT id FROM jobs WHERE id=${rolledBackJobId}`).length, 1);
            throw rollbackFailure;
          }), error => error === rollbackFailure);
          assert.ok(rolledBackJobId, "failure occurs after a real Job insert");
          assert.equal((await sql`SELECT id FROM jobs WHERE id=${rolledBackJobId}
            OR (project_id=${projectId} AND ingress_key=${rolledBackIngress})`).length, 0);
          assert.deepEqual((await snapshot()).credential_selection?.candidates[0]?.capacity, beforeCapacity,
            "rollback leaves all three running-capacity counts unchanged");

          const ingressKeys = [rolledBackIngress, randomUUID()];
          const created = await Promise.all(ingressKeys.map(ingressKey =>
            createJob({ projectId, canvasId, type: "audit", ingressKey })));
          const jobs = created.map(result => {
            assert.equal(result.duplicated, false);
            assert.ok(result.job);
            assert.equal(result.job.status, "pending");
            assert.equal(result.job.agent_snapshot_json.credential_id, credentialId);
            return result.job;
          });
          const decisions = new Map(jobs.map(job => [String(job.id), structuredClone(job.agent_snapshot_json.credential_selection)]));
          assert.deepEqual((await snapshot()).credential_selection?.candidates[0]?.capacity, beforeCapacity,
            "concurrent pending creations do not reserve running slots");
          const duplicate = await createJob({ projectId, canvasId, type: "audit", ingressKey: ingressKeys[0] });
          assert.equal(duplicate.duplicated, true);
          assert.equal(duplicate.job, null);
          assert.equal((await sql`SELECT id FROM jobs WHERE project_id=${projectId}
            AND ingress_key=ANY(${ingressKeys}::text[])`).length, 2);

          const claims = (await Promise.all([claimPendingJobs(), claimPendingJobs()])).flat();
          assert.equal(claims.length, 1, "concurrent claimers share the single credential and Provider slot");
          const [active] = await sql`SELECT count(*)::int AS count FROM jobs
            WHERE status IN ('claimed','provisioning','running')
              AND agent_snapshot_json->>'credential_id'=${credentialId}`;
          assert.equal(active.count, 1);
          assert.deepEqual(await claimPendingJobs(), []);
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${claims[0]!.id}`;
          const released = await claimPendingJobs();
          assert.equal(released.length, 1, "the remaining pending Job claims the released capacity");
          assert.notEqual(released[0]!.id, claims[0]!.id);
          const stored = await sql`SELECT id,agent_snapshot_json FROM jobs
            WHERE project_id=${projectId} AND ingress_key=ANY(${ingressKeys}::text[])`;
          for (const job of stored) assert.deepEqual(job.agent_snapshot_json.credential_selection, decisions.get(String(job.id)),
            "rollback, duplicate ingress and claims preserve each original selection receipt");
        } finally {
          await sql`UPDATE jobs SET status='succeeded' WHERE agent_snapshot_json->>'credential_id'=${credentialId}`;
          await sql`UPDATE global_settings SET rules_json=${sql.json(beforeRules.rules_json)} WHERE id='global'`;
        }
      });
      await t.test("#2199 同模型池查询负载后进入冷却，不可二次选到零容量模型", async () => {
        const { coolDownModel } = await import("./domains/provider-adapter/model-catalog-health.js");
        const ids = [await insertCredential("pi"), await insertCredential("pi")];
        const settings = { providers: { route: { api: "anthropic-messages", baseUrl: "http://127.0.0.1:9",
          models: [{ id: "main" }, { id: "limited" }] } } };
        await sql`UPDATE credentials SET settings_config_json=${sql.json(settings)},
          public_metadata_json='{"model_concurrency":{"limited":0}}' WHERE id=ANY(${ids}::uuid[])`;
        await setConfig({ enabled_credential_ids: ids, default_credential_id: ids[0], fallback_model_refs: ["route/main", "limited"] });
        const db = sql as unknown as NonNullable<Parameters<typeof resolveAgentSnapshotForJob>[0]>;
        let loads = 0;
        // 执行真实 SQL，在负载读取完成、解析器接收结果前注入冷却。
        const duringLoad: typeof db = async (strings, ...values) => {
          const rows = await db(strings, ...values);
          if (strings.join("").includes("AS assigned_jobs")) {
            loads++;
            coolDownModel(ids[0], "main");
          }
          return rows;
        };
        const outcome = await resolveAgentSnapshotForJob(duringLoad, projectId, "audit").then(
          result => ({ model: result.model, capacity: result.credential_selection?.candidates[0].capacity?.model.id }),
          (error: unknown) => error,
        );
        assert.equal(loads, 1);
        assert.ok(outcome instanceof SnapshotUnresolvableError, JSON.stringify(outcome));
        assert.equal(outcome.code, "provider_credential_health_unavailable");
        assert.equal(outcome.repair?.path, "model_ref");
        await assertResolveError("provider_credential_health_unavailable", { existingCredentialId: ids[0], modelRef: "route/main" });
        const next = await snapshot({ modelRef: "route/main" });
        assert.equal(next.credential_id, ids[1]);
        assert.equal(next.model, "main");
        assert.equal(next.pi_provider, "route");
      });
      await t.test("#2199 管理入口创建原生摘要时按账号冷却选模，拒绝不落库", async (t) => {
        const { config } = await import("./config.js");
        const { createUser, issueUserSession } = await import("./users.js");
        const { coolDownModel } = await import("./domains/provider-adapter/model-catalog-health.js");
        const { NATIVE_PLATFORM_STATUS_SUMMARY: type } = await import("./domains/job-lifecycle/replay-licence.js");
        const admin = await createUser({ username: "summary-admin", password: randomUUID(), role: "admin" });
        const { token } = await issueUserSession(admin.id);
        const id = await insertCredential("pi", projectId, "cold");
        const foreign = await insertCredential("pi", otherProjectId, "cold");
        const policy = { enabled_agent_clis: ["pi"], enabled_credential_ids: [id] };
        const request = async (authorized = true) => app.inject({ method: "POST", url: "/jobs",
          headers: authorized ? { authorization: `Bearer ${token}` } : {},
          payload: { project_id: projectId, type, pty_continuation: "checkpoint_once" } });
        const counts = async () => (await sql`SELECT
          (SELECT count(*) FROM jobs WHERE project_id=${projectId}) AS jobs,
          (SELECT count(*) FROM canvases WHERE project_id=${projectId}) AS canvases,
          (SELECT count(*) FROM audit_logs WHERE project_id=${projectId}
            AND action IN ('job.pty_continuation_consent','job.native_status_summary_registered')) AS permits`)[0];
        const unavailable = async () => {
          const before = await counts();
          const response = await request();
          assert.equal(response.statusCode, 409, response.payload);
          assert.equal(response.json().error_code, "NATIVE_STATUS_SUMMARY_UNAVAILABLE");
          assert.deepEqual(await counts(), before);
        };
        // 只运行创建事务，不启动 Dispatcher、沙箱或模型调用。
        const previousMode = config.runtime.agentMode;
        Object.assign(config.runtime, { agentMode: "real" });
        t.after(() => { Object.assign(config.runtime, { agentMode: previousMode }); });
        const digest = `sha256:${"a".repeat(64)}`;
        const ref = `127.0.0.1/base@${digest}`;
        const manual = { contract: "deepsonar.runtime.manuals/v1", path: "/opt/deepsonar/manuals/index.json",
          version: "2199.0.0", sha256: "a".repeat(64), count: 1 };
        const [version] = await sql`INSERT INTO runtime_image_versions(runtime_image_id,version,image_ref,resolved_ref,digest,platforms_json,trust_status,promoted_at,scan_summary_json)
          SELECT id,'2199.0.0',${ref},${ref},${digest},'["linux/arm64","linux/amd64"]','trusted',now(),${sql.json({ manual })}
          FROM runtime_images WHERE image_key='deepsonar-base' RETURNING id`;
        await sql`INSERT INTO runtime_image_version_refs(version_id,channel,image_ref,resolved_ref,digest)
          VALUES(${version.id},'aliyun-acr',${ref},${ref},${digest})`;
        await setConfig(policy);
        assert.equal((await request(false)).statusCode, 403);
        coolDownModel(id, "cold");
        const cold = { models: [{ id: "cold" }] };
        const healthy = { providers: { anthropic: { models: [{ id: "cold" }, { id: "group/cold" }] } } };
        await t.test("仅元数据声明的模型冷却", async () => {
          await sql`UPDATE credentials SET settings_config_json='{}',public_metadata_json='{"default_model":"cold","base_url":"http://127.0.0.1:9"}' WHERE id=${id}`;
          await unavailable();
        });
        await t.test("同名多路由全部冷却", async () => {
          await sql`UPDATE credentials SET public_metadata_json='{"base_url":"http://127.0.0.1:9"}',
            settings_config_json=${sql.json({ providers: { anthropic: cold, other: cold } })} WHERE id=${id}`;
          await unavailable();
        });
        await t.test("显式指定同名多路由冷却模型", async () => {
          await setConfig({ ...policy, default_credential_id: id, default_model_ref: "cold" });
          await unavailable();
        });
        await sql`UPDATE credentials SET settings_config_json=${sql.json(healthy)} WHERE id=${id}`;
        await t.test("不绕过显式模型、白名单和项目边界", async () => {
          await setConfig({ ...policy, default_credential_id: id, default_model_ref: "anthropic/cold" });
          await unavailable();
          await setConfig({ ...policy, enabled_credential_ids: [] });
          await unavailable();
          await setConfig({ ...policy, enabled_credential_ids: [foreign] });
          await unavailable();
        });
        await setConfig(policy);
        await t.test("无指定模型时跳过冷却项，保留斜杠模型名", async () => {
          const result = await request();
          assert.equal(result.statusCode, 201, result.payload);
          const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${result.json().id}`;
          assert.equal(job.agent_snapshot_json.credential_id, id);
          assert.equal(job.agent_snapshot_json.model, "group/cold");
          assert.equal(job.agent_snapshot_json.runtime_profile.model_ref, "group/cold");
        });
        await t.test("存储故障仍返回 500 并回滚画布、任务和许可", async () => {
          await sql`CREATE FUNCTION fail_summary_clock() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic storage failure'; END $$`;
          await sql`CREATE TRIGGER fail_summary_clock BEFORE INSERT ON job_execution_clocks FOR EACH ROW EXECUTE FUNCTION fail_summary_clock()`;
          const before = await counts();
          try {
            assert.equal((await request()).statusCode, 500);
            assert.deepEqual(await counts(), before);
          } finally { await sql`DROP TRIGGER fail_summary_clock ON job_execution_clocks`; }
        });
        await t.test("解析后、冻结前进入冷却，拒绝而不换模型", async (t) => {
          await sql`UPDATE credentials SET settings_config_json=${sql.json({ models: [{ id: "late" }, { id: "other" }] })} WHERE id=${id}`;
          const before = await counts();
          const { pending } = await sql.begin(async tx => {
            await tx`LOCK TABLE runtime_images IN ACCESS EXCLUSIVE MODE`;
            const response = request();
            await t.waitFor(async () => {
              const locks = await tx`SELECT 1 FROM pg_locks WHERE relation='runtime_images'::regclass AND NOT granted`;
              assert.ok(locks.length);
            });
            coolDownModel(id, "late");
            return { pending: response };
          });
          const response = await pending;
          assert.equal(response.statusCode, 409, response.payload);
          assert.equal(response.json().error_code, "NATIVE_STATUS_SUMMARY_UNAVAILABLE");
          assert.deepEqual(await counts(), before);
        });
      });
      await t.test("#2199 管理端与 Hub 在选模后冻结前拒绝冷却，修正模型后可重提", async (t) => {
        const { coolDownModel } = await import("./domains/provider-adapter/model-catalog-health.js");
        const { ControlInputError } = await import("./control-input.js");
        const coreModule = await import("./core.js");
        const { controlInputRuntimeRejection } = await import("./executor-real.js");
        const api = await import("./domains/platform-api/index.js");
        const id = await insertCredential("pi");
        const models = ["ordinary", "hub", "apply", "group/ok"];
        const route = { api: "anthropic-messages", baseUrl: "http://127.0.0.1:9", models: models.map(id => ({ id })) };
        await sql`UPDATE credentials SET settings_config_json=${sql.json({ providers: { chosen: route,
          other: { ...route, models: [{ id: "group/ok" }] } } })}, model_catalog_json=${sql.json(models)},
          model_catalog_fetched_at=now()-interval '1 minute', health_status='ok' WHERE id=${id}`;
        const policy = { enabled_credential_ids: [id], default_credential_id: id, default_agent_cli: "pi" };
        await setConfig({ ...policy, default_model_ref: "chosen/ordinary" });
        const counts = async () => (await sql`SELECT
          (SELECT count(*) FROM jobs WHERE project_id=${projectId}) AS jobs,
          (SELECT count(*) FROM canvases WHERE project_id=${projectId}) AS canvases,
          (SELECT count(*) FROM canvas_nodes WHERE canvas_id=${canvasId}) AS nodes`)[0];
        const duringFreeze = async <T>(model: string, run: () => Promise<T>) => {
          const { pending } = await sql.begin(async tx => {
            await tx`LOCK TABLE role_config_files IN ACCESS EXCLUSIVE MODE`;
            const pending = run();
            await t.waitFor(async () => {
              const locks = await tx`SELECT 1 FROM pg_locks WHERE relation='role_config_files'::regclass AND NOT granted
                AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`;
              assert.ok(locks.length);
            }, { timeout: 5000 });
            coolDownModel(id, model);
            return { pending };
          });
          return pending;
        };
        await t.test("POST /jobs 返回可修正的 409，无新画布或任务", async () => {
          const request = async () => app.inject({ method: "POST", url: "/jobs",
            payload: { project_id: projectId, type: "audit", payload: { content: "只读核对本地合成数据" } } });
          const before = await counts();
          const rejected = await duringFreeze("ordinary", request);
          assert.equal(rejected.statusCode, 409, rejected.payload);
          assert.equal(rejected.json().repair.category, "model_correctable");
          assert.equal(rejected.json().repair.next_action, "list_available_providers_and_resubmit");
          assert.deepEqual(await counts(), before);
          await setConfig({ ...policy, default_model_ref: "chosen/group/ok" });
          const accepted = await request();
          assert.equal(accepted.statusCode, 201, accepted.payload);
          const [row] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${accepted.json().id}`;
          assert.equal(row.agent_snapshot_json.pi_provider, "chosen");
          assert.equal(row.agent_snapshot_json.upstream_model, "group/ok");
        });
        await setConfig(policy);
        const hub = randomUUID();
        const [root] = await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status,body_json)
          VALUES(${canvasId},'root','冷却回归','active','{}') RETURNING id`;
        const operations = ["submit_hub_decision"];
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
          VALUES(${hub},${projectId},${canvasId},'hub_reason','running',
            ${sql.json({ name: "hub_reason", role_kind: "hub", platform_tools: operations })},now(),3600,now()+interval '1 hour')`;
        const grant = await api.mintJobCapabilityToken(hub, { operationIds: operations });
        api.registerRuntimeHandler(hub, async context => {
          try {
            await coreModule.preflightDeferredSemanticEvent(hub, "hub_decision", context.input);
            return { preflight_passed: true };
          } catch (error) {
            if (error instanceof ControlInputError) throw controlInputRuntimeRejection(error);
            throw error;
          }
        }, operations);
        t.after(() => { api.unregisterRuntimeHandler(hub); });
        const proposal = (model_ref: string) => ({ intents: [{ from: [root.id], role: "audit", provider: "anthropic", model_ref,
          description: "核对本次合成数据的统计结果", prompt: "仅核对本地合成数据中的统计结果，记录核对步骤和结论，不访问任何外部服务。" }] });
        const post = async (model: string) => app.inject({ method: "POST", url: `/control/v1/jobs/${hub}/operations/submit_hub_decision`,
          headers: { authorization: `Bearer ${grant.token}`, "idempotency-key": randomUUID() }, payload: proposal(model) });
        const apply = (model: string) => coreModule.ingestEvent(hub, { v: 1, type: "hub_decision", event_id: randomUUID(), payload: proposal(model) });
        await t.test("Hub HTTP 预检拒绝空白引用，冷却时返回 422 和修正路径", async () => {
          const before = await counts();
          const blank = await post("   ");
          assert.equal(blank.statusCode, 422, blank.body);
          assert.equal(blank.json().repair.category, "model_correctable");
          const rejected = await duringFreeze("hub", () => post("chosen/hub"));
          assert.equal(rejected.statusCode, 422, rejected.body);
          assert.equal(rejected.json().error_code, "invalid_model");
          assert.equal(rejected.json().repair.category, "model_correctable");
          assert.equal(rejected.json().path, "intents.0.model_ref");
          assert.equal(rejected.json().repair.next_action, "list_available_providers_and_resubmit");
          assert.equal(rejected.json().retryable, true);
          assert.deepEqual(await counts(), before);
          const fixed = await post("chosen/group/ok");
          assert.equal(fixed.statusCode, 200, fixed.body);
        });
        await t.test("Hub 写入失败保留数据库异常，不冒充可修正的模型拒绝", async () => {
          const before = await counts();
          await sql`CREATE FUNCTION fail_worker_insert() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic worker write failure'; END $$`;
          await sql`CREATE TRIGGER fail_worker_insert BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION fail_worker_insert()`;
          try {
            await assert.rejects(apply("chosen/group/ok"), { code: "P0001" });
            assert.deepEqual(await counts(), before);
          } finally { await sql`DROP TRIGGER fail_worker_insert ON jobs`; }
        });
        await t.test("Hub 落库重新检查，冷却拒绝后再选原生路由，事务无残留", async () => {
          const before = await counts();
          await assert.rejects(duringFreeze("apply", () => apply("chosen/apply")),
            (error: unknown) => error instanceof ControlInputError && error.code === "invalid_model" && error.retryable);
          assert.deepEqual(await counts(), before);
          assert.equal((await sql`SELECT id FROM events WHERE job_id=${hub} AND type='hub_decision'`).length, 0);
          await apply("chosen/group/ok");
          const workers = await sql`SELECT agent_snapshot_json FROM jobs WHERE parent_job_id=${hub}`;
          assert.equal(workers.length, 1);
          assert.equal(workers[0].agent_snapshot_json.pi_provider, "chosen");
          assert.equal(workers[0].agent_snapshot_json.model, "group/ok");
        });
      });
      const { HubIntentPayload } = await import("@deepsonar/shared-types");
      const intent = { from: [], role: "audit", description: "Inspect the test fixture", prompt: "Inspect this isolated test fixture and record structured evidence." };
      assert.equal(HubIntentPayload.safeParse(intent).success, true);
      assert.equal(HubIntentPayload.safeParse({ ...intent, credential_id: replacement }).success, false);
      assert.equal(HubIntentPayload.safeParse({ ...intent, runtime_image_key: "registry.invalid/unauthorized:latest" }).success, false);
      for (const forbidden of [{ credential_id: replacement }, { runtime_image_ref: "registry.invalid/unauthorized:latest" }]) {
        const result = await app.inject({ method: "PUT", url: `/projects/${projectId}/role-configs/${role.id}`, payload: forbidden });
        assert.equal(result.statusCode, 400, result.payload);
      }
    } finally {
      await closeApp?.().catch(() => undefined);
      await endSql?.().catch(() => undefined);
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end();
    }
  });
}
