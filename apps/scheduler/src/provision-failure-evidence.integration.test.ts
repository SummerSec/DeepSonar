import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { OpenSandboxRunner, type OpenSandboxClient } from "@deepsonar/runtime-sandbox";

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();
test("provision diagnostics commit before cleanup and read back only through their original Job/Attempt", {
  skip: !databaseUrl, timeout: 120_000,
}, async () => {
  const adminUrl = new URL(databaseUrl!); adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const name = `provision_evidence_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const isolated = new URL(databaseUrl!); isolated.pathname = `/${name}`;
  process.env.DATABASE_URL = isolated.toString(); process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_AUTH_REQUIRED = "false"; process.env.DEEPSONAR_MASTER_KEY = "44".repeat(32);
  let close = async () => {};
  try {
    const [fastify, websocket, db, routes, attempts, evidence, audit, lifecycle, adoption] = await Promise.all([
      import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./routes.js"),
      import("./domains/job-attempt/application.js"), import("./provision-failure-evidence.js"), import("./audit.js"),
      import("./domains/job-lifecycle/application.js"), import("./provision-adoption.js"),
    ]);
    const { sql } = db;
    await db.migrate();
    const app = fastify.default({ logger: false }); await app.register(websocket.default);
    routes.registerRoutes(app); await app.ready();
    close = async () => { await app.close(); await sql.end({ timeout: 5 }); };
    const projectId = randomUUID(), otherProjectId = randomUUID();
    await sql`INSERT INTO projects(id,name) VALUES(${projectId},'provision evidence'),(${otherProjectId},'other evidence')`;
    const create = async (project = projectId) => {
      const jobId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,lease_expires_at)
        VALUES(${jobId},${project},'audit','provisioning',${sql.json({ agent_cli: "pi", model: "fixture" })},now(),now()+interval '1 hour')`;
      const attempt = await sql.begin(tx => attempts.createAttempt(tx as unknown as typeof sql, jobId));
      const attemptId = String(attempt.id);
      await sql.begin(tx => attempts.beginEffect(tx as unknown as typeof sql, attemptId, {
        effectId: "provision:1", kind: "provision", step: 1, replayPolicy: "never", resourceIdentity: { job_id: jobId, attempt_id: attemptId },
      }));
      return { jobId, projectId: project, attemptId };
    };
    const detail = async (jobId: string) => {
      const response = await app.inject({ method: "GET", url: `/jobs/${jobId}` });
      assert.equal(response.statusCode, 200, response.payload); return response.json();
    };
    const diagnostic = { stage: "create", session_observed: false, cancelled: false, http_status: 500,
      signals: { execd_distribution_failed: true, broken_pipe: true, connection_reset: false, timeout: false } };
    const limits = { cpu: 1, memoryMiB: 128, pidsLimit: 64 };
    const f = await create();
    const before = await sql`SELECT * FROM job_attempts WHERE id=${f.attemptId}`;
    const effectsBefore = await sql`SELECT * FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`;
    let alive = true, destroys = 0, observedBeforeDestroy = false;
    let diagnosticFailure: unknown, cleanupReadFailure: unknown;
    const client = {
      create: async () => ({ id: "fixture-provision-sandbox", run: async () => ({ exitCode: 1, stdout: "", stderr: "synthetic-secret" }),
        runAsync: async () => { throw new Error("not used"); }, writeFile: async () => {}, readFile: async () => Buffer.alloc(0),
        getState: async () => "Running", kill: async () => {}, close: async () => {} }),
      connect: async () => undefined,
      list: async () => alive ? [{ resourceId: "fixture-provision-sandbox", jobId: f.jobId, attemptId: f.attemptId }] : [],
      destroy: async () => {
        try {
          const data = await detail(f.jobId);
          assert.equal(data.provision_diagnostics.length, 1);
          assert.equal(data.provision_diagnostics[0].stage, "runtime_contract");
          assert.equal(data.provision_diagnostics[0].session_observed, true);
          assert.equal(JSON.stringify(data.provision_diagnostics).includes("synthetic-secret"), false);
          observedBeforeDestroy = true; destroys++; alive = false;
        } catch (error) { cleanupReadFailure = error; throw error; }
      },
    } as OpenSandboxClient;
    const runner = new OpenSandboxRunner(client);
    await assert.rejects(runner.provision({ jobId: f.jobId, attemptId: f.attemptId, limits, image: "fixture-image", network: "none",
      env: { SYNTHETIC_SECRET: "synthetic-secret" }, onFailure: async d => {
        try { await evidence.recordProvisionFailureEvidence(sql, { ...f, diagnostic: d }); }
        catch (error) { diagnosticFailure = error; throw error; }
      } }), /runtime image missing/);
    if (diagnosticFailure !== undefined) throw diagnosticFailure;
    if (cleanupReadFailure !== undefined) throw cleanupReadFailure;
    assert.equal(observedBeforeDestroy, true); assert.equal(destroys, 1); assert.equal(alive, false);
    const first = (await detail(f.jobId)).provision_diagnostics[0];
    assert.deepEqual((await detail(f.jobId.toUpperCase())).provision_diagnostics, [first],
      "the same UUID has the same diagnostic regardless of URL casing");
    assert.equal(first.source, "scheduler_audit"); assert.equal(first.attempt_id, f.attemptId);
    assert.equal(first.evidence_scope, "structured_host_diagnostic");
      // #1309：只记录「本地有没有句柄」；缺席不等于未创建（响应可能丢失）。
      const recordedSandbox = (before[0]!.state_json as { sandbox_id?: string | null }).sandbox_id;
      const expectedHandle = typeof recordedSandbox === "string" && recordedSandbox.length > 0 ? "recorded" : "unrecorded";
      assert.equal(first.sandbox_handle, expectedHandle, "sandbox_handle 必须与 Attempt 记录的 sandbox_id 一致");
      assert.equal("sandbox_outcome" in first, false, "不得用本地缺席推断「未创建」");
      // #1309：没有记录句柄的 Attempt 也必须显式给出 unrecorded（字段缺失同样算违约）。
      const handleless = await create();
      await evidence.recordProvisionFailureEvidence(sql, { ...handleless, diagnostic });
      const handlelessRow = (await detail(handleless.jobId)).provision_diagnostics[0];
      assert.equal(Object.hasOwn(handlelessRow, "sandbox_handle"), true, "sandbox_handle 必须始终存在");
      assert.equal(handlelessRow.sandbox_handle, "unrecorded", "未记录句柄时返回 unrecorded，而不是省略或 null");
      // #1309：独立夹具先用现有状态写入入口写入本地句柄，读详情必须直接给出 recorded。
      // 只断言「平台本地是否留下句柄」，不据此推断宿主是否创建或清理。
      const handled = await create();
      await attempts.updateAttemptResource(sql, handled.attemptId, { sandboxId: "fixture-handle-1309" });
      await evidence.recordProvisionFailureEvidence(sql, { ...handled, diagnostic });
      const handledRow = (await detail(handled.jobId)).provision_diagnostics[0];
      assert.equal(handledRow.sandbox_handle, "recorded", "写入本地句柄后必须给出 recorded");
    const [after] = await sql`SELECT * FROM job_attempts WHERE id=${f.attemptId}`;
    const oldState = { ...after.state_json }; delete oldState.provision_failure_audit_id;
    assert.deepEqual(oldState, before[0]!.state_json);
    assert.deepEqual({ ...after, state_json: before[0]!.state_json, updated_at: before[0]!.updated_at }, before[0]);
    assert.deepEqual(await sql`SELECT * FROM job_attempt_effects WHERE attempt_id=${f.attemptId}`, effectsBefore,
      "diagnostic capture never settles unknown effects or grants replay");
    assert.equal(await evidence.recordProvisionFailureEvidence(sql, { ...f, diagnostic }), first.audit_id);
    assert.deepEqual((await detail(f.jobId)).provision_diagnostics[0], first, "the first immutable diagnostic is not overwritten");

    const noHandle = await create(); let cleanupObserved = false;
    const failure = Object.assign(new Error("DOCKER::SANDBOX_EXECD_DISTRIBUTION_FAILED broken pipe synthetic-secret"), { statusCode: 500 });
    const failedRunner = new OpenSandboxRunner({ create: async () => { throw failure; }, connect: async () => undefined,
      list: async () => { cleanupObserved = true; assert.equal((await detail(noHandle.jobId)).provision_diagnostics[0].session_observed, false); return []; },
    });
    await assert.rejects(failedRunner.provision({ jobId: noHandle.jobId, attemptId: noHandle.attemptId, limits, image: "fixture-image", network: "none",
      onFailure: async d => { await evidence.recordProvisionFailureEvidence(sql, { ...noHandle, diagnostic: d }); } }), error => error === failure);
    assert.equal(cleanupObserved, true);
    const noHandleData = (await detail(noHandle.jobId)).provision_diagnostics[0];
    assert.equal(noHandleData.broken_pipe, undefined); assert.equal(noHandleData.signals.broken_pipe, true);
    assert.equal(JSON.stringify(noHandleData).includes("synthetic-secret"), false);

    const foreign = await create(otherProjectId);
    await evidence.recordProvisionFailureEvidence(sql, { ...foreign, diagnostic });
    const [foreignAttempt] = await sql`SELECT state_json FROM job_attempts WHERE id=${foreign.attemptId}`;
    const forged = await create();
    await sql`UPDATE job_attempts SET state_json=state_json || ${sql.json({ provision_failure_audit_id: foreignAttempt.state_json.provision_failure_audit_id })} WHERE id=${forged.attemptId}`;
    assert.deepEqual((await detail(forged.jobId)).provision_diagnostics, []);
    await assert.rejects(evidence.recordProvisionFailureEvidence(sql, { ...forged, attemptId: foreign.attemptId, diagnostic }), /scope mismatch/);
    await sql`UPDATE job_attempts SET state_json=state_json || ${sql.json({ provision_failure_audit_id: "9999999999999999999" })} WHERE id=${forged.attemptId}`;
    assert.deepEqual((await detail(forged.jobId)).provision_diagnostics, [], "bad references do not become casts or evidence");
    for (const actorId of ["scheduler", "not-scheduler"]) {
      const ref = await audit.recordDurableSystemAudit({ action: "job.provision_failed", actorId, projectId,
        resourceType: "job", resourceId: forged.jobId, result: "error", errorCode: "SANDBOX_PROVISION_FAILED",
        after: { schema: actorId === "scheduler" ? "invalid" : "deepsonar.provision-failure/v1", attempt_id: forged.attemptId, ...diagnostic } }, sql);
      await sql`UPDATE job_attempts SET state_json=state_json || ${sql.json({ provision_failure_audit_id: ref })} WHERE id=${forged.attemptId}`;
      assert.deepEqual((await detail(forged.jobId)).provision_diagnostics, [], "an audit ID alone is not scheduler diagnostic authority");
    }

    const rollback = await create();
    await sql.unsafe(`CREATE FUNCTION reject_provision_ref() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture pointer failure'; END $$`);
    await sql.unsafe(`CREATE TRIGGER reject_provision_ref BEFORE UPDATE ON job_attempts FOR EACH ROW WHEN (NEW.id='${rollback.attemptId}'::uuid) EXECUTE FUNCTION reject_provision_ref()`);
    await assert.rejects(evidence.recordProvisionFailureEvidence(sql, { ...rollback, diagnostic }), /fixture pointer failure/);
    let failedPersistenceCleanup = 0;
    const persistenceRunner = new OpenSandboxRunner({ create: async () => { throw failure; }, connect: async () => undefined,
      list: async () => { failedPersistenceCleanup++; return []; } });
    await assert.rejects(persistenceRunner.provision({ jobId: rollback.jobId, attemptId: rollback.attemptId, limits, image: "fixture-image", network: "none",
      onFailure: async d => { await evidence.recordProvisionFailureEvidence(sql, { ...rollback, diagnostic: d }); } }), error => error === failure);
    assert.ok(failedPersistenceCleanup > 0, "failed evidence persistence must not retain resources or mask the original fault");
    assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${rollback.jobId}`).length, 0);
    assert.deepEqual((await detail(rollback.jobId)).provision_diagnostics, []);
    await sql.unsafe("DROP TRIGGER reject_provision_ref ON job_attempts; DROP FUNCTION reject_provision_ref()");
    const hostile = { ...diagnostic, message: "synthetic-secret", credentials: { key: "synthetic-secret" } };
    await evidence.recordProvisionFailureEvidence(sql, { ...rollback, diagnostic: hostile });
    assert.equal(JSON.stringify((await detail(rollback.jobId)).provision_diagnostics).includes("synthetic-secret"), false);
    assert.equal(evidence.projectProvisionFailure({ ...diagnostic, http_status: 700 }), null);
    assert.equal(evidence.projectProvisionFailure({ ...diagnostic, signals: {} }), null);

    for (const order of ["cancel_first", "diagnostic_first"]) {
      const race = await create();
      const cancelDb = postgres(isolated.toString(), { max: 1 });
      const diagnosticDb = postgres(isolated.toString(), { max: 1 });
      const cancelName = `cancel_${race.jobId}`, diagnosticName = `diagnostic_${race.jobId}`;
      await cancelDb`SELECT set_config('application_name',${cancelName},false)`;
      await diagnosticDb`SELECT set_config('application_name',${diagnosticName},false)`;
      let cancel!: Promise<unknown>, capture!: Promise<string>;
      try {
        await sql.begin(async tx => {
          await tx`SELECT id FROM jobs WHERE id=${race.jobId} FOR UPDATE`;
          const startCancel = () => { cancel = cancelDb.begin(async cancelTx => {
            return lifecycle.createSqlJobLifecycleApplication(cancelTx as unknown as typeof sql)
              .cancelJob(race.jobId, "concurrent provision cancellation");
          }); };
          const startCapture = () => { capture = evidence.recordProvisionFailureEvidence(diagnosticDb as unknown as typeof sql,
            { ...race, diagnostic }); };
          if (order === "cancel_first") { startCancel(); startCapture(); } else { startCapture(); startCancel(); }
          const deadline = Date.now() + 5_000;
          let waiting = false;
          while (Date.now() < deadline) {
            await tx`SELECT pg_stat_clear_snapshot()`;
            const [row] = await tx`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE application_name IN (${cancelName},${diagnosticName}) AND wait_event_type='Lock'`;
            if (Number(row.n) === 2) { waiting = true; break; }
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.equal(waiting, true, "both paths must wait on the original Job fence");
          await tx`SELECT id FROM job_attempts WHERE id=${race.attemptId} FOR UPDATE NOWAIT`;
          // This NOWAIT succeeds only if cancellation has not inverted the order by holding Attempt first.
        });
        await Promise.all([cancel, capture]);
        const state = await detail(race.jobId);
        assert.equal(state.job.status, "cancelled");
        assert.equal(state.attempts[0].cancel_requested, true);
        assert.ok(state.attempts[0].cancel_requested_at);
        assert.equal(state.provision_diagnostics.length, 1);
        assert.equal(state.effects[0].status, "unknown");
        assert.equal(state.effects[0].replay_policy, "never");
        assert.deepEqual(state.job.agent_snapshot_json, { agent_cli: "pi", model: "fixture" });
        assert.equal(state.usage.length, 0);
        assert.equal(await evidence.recordProvisionFailureEvidence(sql, { ...race, diagnostic }), await capture);
        assert.equal((await sql`SELECT id FROM audit_logs WHERE action='job.provision_failed' AND resource_id=${race.jobId}`).length, 1);
      } finally {
        await Promise.all([cancelDb.end({ timeout: 5 }), diagnosticDb.end({ timeout: 5 })]);
      }
    }

    // Read multiple Attempt references as bigint values without JavaScript number rounding.
    const large = await create();
    assert.deepEqual((await detail(large.jobId)).provision_diagnostics, []);
    await sql`SELECT setval(pg_get_serial_sequence('audit_logs','id'), '9007199254740992'::bigint, true)`;
    const firstLarge = await evidence.recordProvisionFailureEvidence(sql, { ...large, diagnostic });
    assert.equal(firstLarge, "9007199254740993");
    assert.equal((await detail(large.jobId)).provision_diagnostics[0].audit_id, firstLarge);
    await sql.begin(tx => attempts.settleAttemptTerminal(tx as unknown as typeof sql, large.jobId, "failed"));
    const successor = await sql.begin(tx => attempts.createAttempt(tx as unknown as typeof sql, large.jobId));
    const secondLarge = await evidence.recordProvisionFailureEvidence(sql, {
      ...large, attemptId: String(successor.id), diagnostic: { ...diagnostic, stage: "gateway" },
    });
    assert.equal(secondLarge, "9007199254740994");
    const multiple = (await detail(large.jobId)).provision_diagnostics;
    assert.deepEqual(multiple.map((row: { audit_id: string }) => row.audit_id), [secondLarge, firstLarge]);
    assert.deepEqual(multiple.map((row: { attempt_id: string }) => row.attempt_id), [String(successor.id), large.attemptId]);

    const cancelled = await create();
    await sql.begin(tx => attempts.requestAttemptCancel(tx as unknown as typeof sql, cancelled.jobId, "fixture cancel"));
    await evidence.recordProvisionFailureEvidence(sql, { ...cancelled, diagnostic: { ...diagnostic, cancelled: true, signals: { ...diagnostic.signals, timeout: true } } });
    const cancelledData = (await detail(cancelled.jobId)).provision_diagnostics[0];
    assert.equal(cancelledData.cancelled, true); assert.equal(cancelledData.signals.timeout, true);
    const [pending] = await sql`SELECT status,replay_policy FROM job_attempt_effects WHERE attempt_id=${cancelled.attemptId}`;
    assert.deepEqual(pending, { status: "effect_pending", replay_policy: "never" });

    // #1309：创建响应丢失后按标记反查，只采纳唯一且归属完全匹配的沙箱。
    const adoptionProject = randomUUID();
    await sql`INSERT INTO projects(id,name) VALUES(${adoptionProject},'provision adoption')`;
    const adoptJob = async () => {
      const adoptionJobId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at)
        VALUES(${adoptionJobId},${adoptionProject},'audit','provisioning',${sql.json({ agent_cli: "pi" })},now())`;
      const adoptionAttempt = await sql.begin(tx => attempts.createAttempt(tx as unknown as typeof sql, adoptionJobId));
      return { jobId: adoptionJobId, attemptId: String(adoptionAttempt.id) };
    };
    // 只提供「原创建宿主」这一条查询：listResources 一旦被调用就失败，证明不存在跨宿主兜底。
    const adoptionRunner = (items: { resourceId: string; jobId: string; attemptId: string }[]) => ({
      listOnCreateHost: async (filter: { jobId: string; attemptId: string }) => items.filter((resource) =>
        resource.jobId === filter.jobId && resource.attemptId === filter.attemptId),
      listResources: async () => { throw new Error("不得回退到跨宿主列表"); },
    }) as unknown as Parameters<typeof adoption.adoptUnknownProvisionSandbox>[0]["runner"];

    const unaudited = await adoptJob();
    await sql`ALTER TABLE audit_logs ADD CONSTRAINT test_reject_adoption
      CHECK (action <> 'job.provision_adopted' OR after_json->>'outcome' <> 'adopted') NOT VALID`;
    try {
      await assert.rejects(adoption.adoptUnknownProvisionSandbox({
        runner: adoptionRunner([{ resourceId: "fixture-sandbox", ...unaudited }]),
        ...unaudited, projectId: adoptionProject,
      }), (error: { code?: string }) => error.code === "23514");
      const [pointers] = await sql`SELECT j.sandbox_id AS job, a.sandbox_id AS attempt
        FROM jobs j JOIN job_attempts a ON a.job_id=j.id WHERE a.id=${unaudited.attemptId}`;
      assert.deepEqual(pointers, { job: null, attempt: null });
      const unauditedAudits = await sql`SELECT id FROM audit_logs
        WHERE resource_id = ${unaudited.jobId} AND action = 'job.provision_adopted'`;
      assert.equal(unauditedAudits.length, 0);
    } finally {
      await sql`ALTER TABLE audit_logs DROP CONSTRAINT test_reject_adoption`;
    }

    const uniqueJob = await adoptJob();
    assert.equal(await adoption.adoptUnknownProvisionSandbox({
      runner: adoptionRunner([{ resourceId: "sbx-a", ...uniqueJob }]),
      jobId: uniqueJob.jobId, attemptId: uniqueJob.attemptId, projectId: adoptionProject,
    }), "adopted");
    const [bound] = await sql`SELECT j.status AS job, j.sandbox_id AS job_sandbox, a.sandbox_id AS attempt_sandbox
      FROM jobs j JOIN job_attempts a ON a.job_id = j.id AND a.status = 'active' WHERE j.id = ${uniqueJob.jobId}`;
    assert.deepEqual({ ...bound }, { job: "provisioning", job_sandbox: "sbx-a", attempt_sandbox: "sbx-a" },
      "采纳只补归属：Job 仍是 provisioning，不恢复执行");
    const [adoptionAudit] = await sql`SELECT after_json FROM audit_logs
      WHERE action = 'job.provision_adopted' AND resource_id = ${uniqueJob.jobId}`;
    assert.equal(adoptionAudit.after_json.outcome, "adopted");
    assert.equal(adoptionAudit.after_json.sandbox_id, "sbx-a");
    assert.equal(adoptionAudit.after_json.attempt_id, uniqueJob.attemptId);

    const duplicatedJob = await adoptJob();
    assert.equal(await adoption.adoptUnknownProvisionSandbox({
      runner: adoptionRunner([{ resourceId: "sbx-b1", ...duplicatedJob }, { resourceId: "sbx-b2", ...duplicatedJob }]),
      jobId: duplicatedJob.jobId, attemptId: duplicatedJob.attemptId, projectId: adoptionProject,
    }), "duplicate");
    const [untouched] = await sql`SELECT sandbox_id FROM jobs WHERE id = ${duplicatedJob.jobId}`;
    assert.equal(untouched.sandbox_id, null, "查到多个不得挑一个写成结论");

    const missingJob = await adoptJob();
    assert.equal(await adoption.adoptUnknownProvisionSandbox({
      runner: adoptionRunner([]), jobId: missingJob.jobId, attemptId: missingJob.attemptId, projectId: adoptionProject,
    }), "absent");
    const [stillUnknown] = await sql`SELECT sandbox_id FROM jobs WHERE id = ${missingJob.jobId}`;
    assert.equal(stillUnknown.sandbox_id, null, "查不到就保持未知，不重试创建");
    // 原宿主无法确认（没有该能力 / 无法定位宿主）→ 不写归属，也不看别处是否只有一个匹配。
    const unconfirmedJob = await adoptJob();
    assert.equal(await adoption.adoptUnknownProvisionSandbox({
      runner: { listResources: async () => { throw new Error("不得回退到跨宿主列表"); } } as never,
      jobId: unconfirmedJob.jobId, attemptId: unconfirmedJob.attemptId, projectId: adoptionProject,
    }), "unconfirmed");
    const [unconfirmedRow] = await sql`SELECT j.sandbox_id AS job_sandbox, a.sandbox_id AS attempt_sandbox
      FROM jobs j JOIN job_attempts a ON a.job_id = j.id WHERE j.id = ${unconfirmedJob.jobId}`;
    assert.deepEqual({ ...unconfirmedRow }, { job_sandbox: null, attempt_sandbox: null },
      "原宿主无法确认时不得写入沙箱归属");

    // 拒绝写回：Job 已不是 provisioning 时两边都不动，效果仍是未知。
    const refusedJob = await adoptJob();
    await sql.begin(tx => attempts.beginEffect(tx as unknown as typeof sql, refusedJob.attemptId, {
      effectId: "provision:1", kind: "provision", step: 1, replayPolicy: "never",
      resourceIdentity: { job_id: refusedJob.jobId, attempt_id: refusedJob.attemptId },
    }));
    await sql`UPDATE jobs SET status = 'cancelled', finished_at = now(), error = '测试取消' WHERE id = ${refusedJob.jobId}`;
    assert.equal(await adoption.adoptUnknownProvisionSandbox({
      runner: adoptionRunner([{ resourceId: "sbx-c", ...refusedJob }]),
      jobId: refusedJob.jobId, attemptId: refusedJob.attemptId, projectId: adoptionProject,
    }), "not_recorded");
    const [refused] = await sql`SELECT j.status AS job, j.sandbox_id AS job_sandbox, a.sandbox_id AS attempt_sandbox
      FROM jobs j JOIN job_attempts a ON a.job_id = j.id WHERE j.id = ${refusedJob.jobId}`;
    assert.deepEqual({ ...refused }, { job: "cancelled", job_sandbox: null, attempt_sandbox: null },
      "拒绝写回时 Job 与 Attempt 都不得改动");
    const [refusedEffect] = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id = ${refusedJob.attemptId}`;
    assert.equal(refusedEffect.status, "effect_pending", "拒绝写回不得改动效果状态");

    const mismatchedJob = await adoptJob();
    await assert.rejects(adoption.adoptUnknownProvisionSandbox({
      runner: adoptionRunner([{ resourceId: "sbx-mismatch", ...mismatchedJob }]),
      ...mismatchedJob, projectId: otherProjectId,
    }), /PROVISION_ADOPTION_PROJECT_MISMATCH/);
    const [mismatched] = await sql`SELECT j.sandbox_id AS job_sandbox, a.sandbox_id AS attempt_sandbox
      FROM jobs j JOIN job_attempts a ON a.job_id = j.id WHERE j.id = ${mismatchedJob.jobId}`;
    assert.deepEqual({ ...mismatched }, { job_sandbox: null, attempt_sandbox: null });
    assert.equal((await sql`SELECT id FROM audit_logs
      WHERE resource_id = ${mismatchedJob.jobId} AND action = 'job.provision_adopted'`).length, 0);

    // #1838：晚到孤儿容器安全收养（严格终态 + sandbox_id IS NULL + 非 never_started +
    // 原创建宿主唯一精确匹配 + recordAdoptedLease 返回 true）。
    const lateOrphanRunner = (
      items: { resourceId: string; jobId: string; attemptId: string }[] | null,
      leaseOk = true,
      recordedLeases: { sandboxId: string; jobId: string; attemptId: string }[] = [],
    ) => ({
      listOnCreateHost: async (filter: { jobId: string; attemptId: string }) => (
        items === null ? null : items.filter((resource) =>
          resource.jobId === filter.jobId && resource.attemptId === filter.attemptId)
      ),
      recordAdoptedLease: async (input: { sandboxId: string; jobId: string; attemptId: string }) => {
        if (leaseOk) recordedLeases.push(input);
        return leaseOk;
      },
      listResources: async () => { throw new Error("不得回退到跨宿主列表"); },
    }) as unknown as Parameters<typeof adoption.adoptLateOrphanProvisionSandbox>[0]["runner"];

    const terminalLateJob = async (effect?: { status: "effect_pending" | "unknown" | "settled"; outcome?: Record<string, unknown> }) => {
      const job = await adoptJob();
      if (effect) {
        await sql.begin(tx => attempts.beginEffect(tx as unknown as typeof sql, job.attemptId, {
          effectId: "provision:1", kind: "provision", step: 1, replayPolicy: "never",
          resourceIdentity: { job_id: job.jobId, attempt_id: job.attemptId },
        }));
        if (effect.status !== "effect_pending") {
          await sql`UPDATE job_attempt_effects SET status = ${effect.status},
            settlement_json = ${sql.json((effect.outcome ?? {}) as never)}
            WHERE attempt_id = ${job.attemptId} AND effect_id = 'provision:1'`;
        }
      }
      await sql`UPDATE jobs SET status = 'failed', finished_at = now(), error = 'timed out' WHERE id = ${job.jobId}`;
      await sql`UPDATE job_attempts SET status = 'failed', phase = 'terminal', finished_at = now() WHERE id = ${job.attemptId}`;
      return job;
    };

    // 成功路径：effect 已被 reconcile 结算为 not_applied，仍可安全收养并仅写回 job_attempts.sandbox_id。
    const lateOk = await terminalLateJob({ status: "settled", outcome: { outcome: "not_applied" } });
    const recordedLeases: { sandboxId: string; jobId: string; attemptId: string }[] = [];
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-late-ok", ...lateOk }], true, recordedLeases),
      jobId: lateOk.jobId, attemptId: lateOk.attemptId, resourceId: "sbx-late-ok",
    }), "adopted_late_orphan");
    assert.deepEqual(recordedLeases, [{ sandboxId: "sbx-late-ok", jobId: lateOk.jobId, attemptId: lateOk.attemptId }]);
    const [lateRow] = await sql`
      SELECT j.status AS job_status, j.sandbox_id AS job_sandbox, j.agent_snapshot_json,
             a.status AS attempt_status, a.sandbox_id AS attempt_sandbox
        FROM jobs j JOIN job_attempts a ON a.job_id = j.id WHERE a.id = ${lateOk.attemptId}`;
    assert.equal(lateRow.job_status, "failed");
    assert.equal(lateRow.job_sandbox, null, "晚到孤儿收养只更新 job_attempts.sandbox_id");
    assert.deepEqual(lateRow.agent_snapshot_json, { agent_cli: "pi" });
    assert.equal(lateRow.attempt_status, "failed");
    assert.equal(lateRow.attempt_sandbox, "sbx-late-ok");
    const [lateAudit] = await sql`SELECT after_json FROM audit_logs
      WHERE action = 'job.provision_adopted' AND resource_id = ${lateOk.jobId}`;
    assert.equal(lateAudit.after_json.outcome, "adopted_late_orphan");
    assert.equal(lateAudit.after_json.sandbox_id, "sbx-late-ok");
    assert.equal(lateAudit.after_json.create_host_scope, "in_memory_only");

    // 拒绝：never_started / external_effect=false、无 effect、非终态、已有 sandbox_id。
    const neverStarted = await terminalLateJob({ status: "settled", outcome: { result: "never_started", external_effect: false } });
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-never", ...neverStarted }]),
      jobId: neverStarted.jobId, attemptId: neverStarted.attemptId, resourceId: "sbx-never",
    }), "not_recorded");
    const noEffect = await terminalLateJob();
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-no-effect", ...noEffect }]),
      jobId: noEffect.jobId, attemptId: noEffect.attemptId, resourceId: "sbx-no-effect",
    }), "not_recorded");
    const activeLate = await adoptJob();
    await sql.begin(tx => attempts.beginEffect(tx as unknown as typeof sql, activeLate.attemptId, {
      effectId: "provision:1", kind: "provision", step: 1, replayPolicy: "never",
      resourceIdentity: { job_id: activeLate.jobId, attempt_id: activeLate.attemptId },
    }));
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-active", ...activeLate }]),
      jobId: activeLate.jobId, attemptId: activeLate.attemptId, resourceId: "sbx-active",
    }), "not_recorded");
    const boundLate = await terminalLateJob({ status: "unknown", outcome: { result: "unknown_effect" } });
    await sql`UPDATE job_attempts SET sandbox_id = 'sbx-existing' WHERE id = ${boundLate.attemptId}`;
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-other", ...boundLate }]),
      jobId: boundLate.jobId, attemptId: boundLate.attemptId, resourceId: "sbx-other",
    }), "not_recorded");

    // 拒绝：原创建宿主未知、不存在、重复匹配、resourceId 不匹配、recordAdoptedLease 返回 false。
    const leaseFail = await terminalLateJob({ status: "unknown", outcome: { result: "unknown_effect" } });
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner(null),
      jobId: leaseFail.jobId, attemptId: leaseFail.attemptId, resourceId: "sbx-lf",
    }), "unconfirmed");
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([]),
      jobId: leaseFail.jobId, attemptId: leaseFail.attemptId, resourceId: "sbx-lf",
    }), "absent");
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-lf-1", ...leaseFail }, { resourceId: "sbx-lf-2", ...leaseFail }]),
      jobId: leaseFail.jobId, attemptId: leaseFail.attemptId, resourceId: "sbx-lf-1",
    }), "duplicate");
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-different", ...leaseFail }]),
      jobId: leaseFail.jobId, attemptId: leaseFail.attemptId, resourceId: "sbx-lf",
    }), "not_recorded");
    assert.equal(await adoption.adoptLateOrphanProvisionSandbox({
      runner: lateOrphanRunner([{ resourceId: "sbx-lf", ...leaseFail }], false),
      jobId: leaseFail.jobId, attemptId: leaseFail.attemptId, resourceId: "sbx-lf",
    }), "unconfirmed");
    const [leaseFailRow] = await sql`SELECT sandbox_id FROM job_attempts WHERE id = ${leaseFail.attemptId}`;
    assert.equal(leaseFailRow.sandbox_id, null);
    assert.equal((await sql`SELECT id FROM audit_logs
      WHERE resource_id = ${leaseFail.jobId} AND action = 'job.provision_adopted'`).length, 0);

    // 审计失败时原子回滚 job_attempts.sandbox_id。
    const lateUnaudited = await terminalLateJob({ status: "unknown", outcome: { result: "unknown_effect" } });
    await sql`ALTER TABLE audit_logs ADD CONSTRAINT test_reject_late_adoption
      CHECK (action <> 'job.provision_adopted' OR after_json->>'outcome' <> 'adopted_late_orphan') NOT VALID`;
    try {
      await assert.rejects(adoption.adoptLateOrphanProvisionSandbox({
        runner: lateOrphanRunner([{ resourceId: "sbx-late-rb", ...lateUnaudited }]),
        jobId: lateUnaudited.jobId, attemptId: lateUnaudited.attemptId, resourceId: "sbx-late-rb",
      }), (error: { code?: string }) => error.code === "23514");
      const [rbRow] = await sql`SELECT sandbox_id FROM job_attempts WHERE id = ${lateUnaudited.attemptId}`;
      assert.equal(rbRow.sandbox_id, null);
    } finally {
      await sql`ALTER TABLE audit_logs DROP CONSTRAINT test_reject_late_adoption`;
    }

    // 采纳写的是持续审计，项目只能留壳，不能硬删（gate-contract 棘轮）。
    const { deleteProjectsLeavingAuditShells } = await import("./test-project-teardown.js");
    await sql`DELETE FROM jobs WHERE project_id = ${adoptionProject}`;
    await deleteProjectsLeavingAuditShells(sql, [adoptionProject]);
  } finally {
    await close(); await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 });
  }
});
