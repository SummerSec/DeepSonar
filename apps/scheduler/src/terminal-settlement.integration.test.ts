import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();

test("#2200 终态提交、审计隔离与沙箱清理", { skip: !databaseUrl }, async t => {
  const admin = postgres(databaseUrl!, { max: 1 });
  const name = `terminal_${process.pid}_${Date.now()}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(databaseUrl!);
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
  process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_VULNOLOGY_ENABLED = "false"; // 只测本地数据库，不启动外部验证。
  const { asSqlExecutor } = await import("./db-types.js");
  const { recordJobStatusTransitionAudit } = await import("./domains/job-lifecycle/transition-audit.js");
  const { migrate, sql } = await import("./db.js");
  t.after(async () => {
    await sql.end();
    await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  });
  await migrate();
  const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/application.js");
  const { createAttempt, updateAttemptResource } = await import("./domains/job-attempt/index.js");
  const { ingestEvent, recoverVerifyJobTerminal, resolveAgentSnapshotForJob } = await import("./core.js");
  const { reconcileOnBoot } = await import("./reconcile.js");
  const { freezeAgentSnapshotNetworkPolicy } = await import("./domains/role-runtime-snapshot/index.js");
  const { freezeJobRuntimeConfiguration } = await import("./job-runtime-freeze.js");
  const { dispatchOnce, drainInFlight } = await import("./dispatcher.js");
  const { runner } = await import("./runtime.js");
  const { reapOnce, startReaper } = await import("./reaper.js");
  const projectId = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES(${projectId},'终态测试')`;
  // 不可解密的合成记录。只验证终态撤销，不签发或读取实际凭据。
  const credentialId = randomUUID();
  await sql`INSERT INTO credentials(id,name,kind,provider,project_id,ciphertext,nonce,auth_tag,fingerprint,last4)
    VALUES(${credentialId},'占位','llm_provider','openai',${projectId},'invalid','invalid','invalid','invalid','none')`;
  const lifecycle = createSqlJobLifecycleApplication();
  const destroyed: string[] = [];
  const deps = {
    destroySandbox: async (id: string) => { destroyed.push(id); },
    cleanupSharedAssets: async () => {},
    loadGlobalRules: async () => ({ provisionTimeoutSec: 300, stallSec: 0 }),
    shouldCleanup: () => false,
  };
  const { cleanupDispatcherSandbox } = await import("./dispatcher-human-wait.js");
  const tick = () => reapOnce(null, null, deps);
  async function finishDispatcher(id: string) {
    await cleanupDispatcherSandbox(sql, { destroy: h => deps.destroySandbox(h.sandboxId) }, {
      jobId: id, attemptId: (await state(id)).attempt_id, sandboxId: id,
    });
    assert.equal(destroyed.filter(x => x === id).length, 1);
  }
  async function insertJob(status: "running" | "pending" = "running", type: "audit" | "verify_finding" | "review" = "audit") {
    const jobId = randomUUID(), canvasId = randomUUID();
    await sql`INSERT INTO canvases(id,project_id,title,target_json)
      VALUES(${canvasId},${projectId},'终态测试',${sql.json({ network_policy: { allow_egress: false } })})`;
    const resolved = await freezeAgentSnapshotNetworkPolicy(sql, canvasId, await resolveAgentSnapshotForJob(sql, projectId, type));
    const { snapshotWithKnobs } = await freezeJobRuntimeConfiguration(sql, { projectId, type, timeoutSec: 3600 }, resolved);
    await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,timeout_sec)
      VALUES(${jobId},${projectId},${canvasId},${type},${status},${sql.json(snapshotWithKnobs as never)},3600)`;
    await sql`INSERT INTO job_tokens(job_id,project_id,credential_id,token_prefix,token_hash,max_requests,expires_at,
        workload,expected_provider,expected_model,expected_route)
      SELECT ${jobId},${projectId},${credentialId},gen_random_uuid()::text,'invalid',1,now()+interval '1 hour',
        w,'fixture','fixture','v1/responses' FROM unnest(ARRAY['main','observational_memory']) w`;
    await sql`INSERT INTO job_capability_tokens(job_id,project_id,canvas_id,role_name,snapshot_sha256,token_prefix,token_hash,operation_ids,expires_at)
      VALUES(${jobId},${projectId},${canvasId},${type === "verify_finding" ? "verify" : type},'invalid',${randomUUID()},'invalid',ARRAY['mark_job_done'],now()+interval '1 hour')`;
    if (status === "running") {
      await sql`UPDATE jobs SET sandbox_id=${jobId},started_at=now(),lease_expires_at=now()+interval '1 hour' WHERE id=${jobId}`;
      const attempt = await createAttempt(sql, jobId);
      await updateAttemptResource(sql, String(attempt.id), { sandboxId: jobId, phase: "provisioned" });
      await check(jobId, "running", 0);
    }
    return jobId;
  }
  async function state(id: string) {
    const [row] = await sql`SELECT j.status, a.status AS attempt, a.id AS attempt_id, j.sandbox_id, j.error,
        j.payload_json->'reaper_terminal_closeout'->>'status' AS closeout,
        (SELECT count(*)::int FROM events WHERE job_id=j.id AND type='done') AS done,
        (SELECT count(*)::int FROM audit_logs WHERE resource_id=j.id::text AND action='job.status_transition'
          AND after_json->>'to_status' IN ('failed','succeeded','timeout','orphan')) AS audits,
        (SELECT count(*)::int FROM job_snapshots WHERE job_id=j.id) AS snapshots
      FROM jobs j JOIN job_attempts a ON a.job_id=j.id WHERE j.id=${id}`;
    assert.ok(row, id);
    return row;
  }
  async function check(id: string, status: string, audits: number, revocations = audits * 2) {
    const row = await state(id);
    const terminal = status !== "running" && status !== "provisioning";
    assert.deepEqual([row.status, row.attempt, row.done, row.audits, row.snapshots],
      [status, terminal ? status : "active", Number(status === "succeeded"), audits, Number(terminal)],
      JSON.stringify(row));
    const grants = await sql`SELECT m.workload, m.status, m.revoked_at, m.revoke_reason,
        c.revoked_at AS control_at, c.revoke_reason AS control_reason,
        (SELECT count(*)::int FROM audit_logs l WHERE l.action='job_token.revoke' AND l.resource_id=m.id::text
           AND l.after_json->>'job_id'=m.job_id::text AND l.after_json->>'reason'=m.revoke_reason) AS receipts
      FROM job_tokens m JOIN job_capability_tokens c ON c.job_id=m.job_id WHERE m.job_id=${id} ORDER BY m.workload`;
    assert.deepEqual(grants.map(g => g.workload), ["main", "observational_memory"]);
    for (const grant of grants) {
      assert.equal(grant.status, terminal ? "revoked" : "active");
      assert.equal(Boolean(grant.revoked_at), terminal);
      assert.equal(Boolean(grant.revoke_reason), terminal);
      assert.deepEqual(grant.control_at, grant.revoked_at);
      assert.equal(grant.control_reason, grant.revoke_reason);
      assert.equal(grant.receipts, revocations / 2);
    }
  }
  async function expire(id: string, timeout: boolean) {
    await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 minute', heartbeat_at=NULL,
      started_at=now()-interval '2 minutes', execution_deadline_at=now()+${timeout ? -60 : 600}*interval '1 second' WHERE id=${id}`;
  }
  await sql`CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    RAISE EXCEPTION '受控审计写失败' USING ERRCODE=TG_ARGV[0]; END $$`;
  async function withAuditFault(fault: "XX000" | "维护锁", work: () => Promise<void>) {
    if (fault === "XX000") {
      await sql`CREATE TRIGGER reject_writes BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_audit('XX000')`;
      try { await work(); } finally { await sql`DROP TRIGGER reject_writes ON audit_logs`; }
      return;
    }
    let running: Promise<void> | undefined;
    try {
      await sql.begin(async blocker => {
        await blocker`LOCK TABLE audit_logs IN SHARE MODE`;
        running = work();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([running, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("终态仍在等待审计表维护锁")), 2_000);
          })]);
        } finally { clearTimeout(timer); }
      });
    } finally {
      // 失败也要先释放维护锁、等本次操作结束，不能把启动对账带进下一条用例。
      if (running) await Promise.allSettled([running]);
    }
  }
  for (const fault of ["XX000", "维护锁"] as const) {
    await t.test(`启动对账在${fault}下将运行中和已绑定沙箱的准备任务一次性收为孤儿`, async ctx => {
      const running = await insertJob(), provisioning = await insertJob();
      await sql`UPDATE jobs SET status='provisioning',started_at=NULL WHERE id=${provisioning}`;
      const removed: string[] = [];
      ctx.mock.method(runner, "destroyResource", async ({ resourceId }: { resourceId: string }) => { removed.push(resourceId); });
      await withAuditFault(fault, reconcileOnBoot);
      await reconcileOnBoot();
      for (const id of [running, provisioning]) {
        await check(id, "orphan", 0);
        assert.equal(removed.filter(value => value === id).length, 1);
      }
    });
  }
  await t.test("启动对账发生真实撤权或审计权限错误时两条孤儿路径均回滚", async () => {
    const running = await insertJob(), provisioning = await insertJob();
    await sql`UPDATE jobs SET status='provisioning',started_at=NULL WHERE id=${provisioning}`;
    for (const [table, code] of [["job_capability_tokens", "XX000"], ["audit_logs", "42501"]] as const) {
      const operation = table === "audit_logs" ? "INSERT" : "UPDATE";
      await sql.unsafe(`CREATE TRIGGER reject_boot BEFORE ${operation} ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_audit('${code}')`);
      try {
        await assert.rejects(lifecycle.reconcileProvisioning(), { code });
        await assert.rejects(lifecycle.reconcileRunning(), { code });
        await check(provisioning, "provisioning", 0);
        await check(running, "running", 0);
      } finally { await sql`DROP TRIGGER reject_boot ON ${sql(table)}`; }
    }
    await reconcileOnBoot();
    for (const id of [running, provisioning]) await check(id, "orphan", 1);
  });
  await t.test("启动重排和人工取消的强制审计仍失败关闭", async () => {
    const pending = await insertJob("pending"), running = await insertJob();
    await sql`UPDATE jobs SET status='provisioning',claimed_at=now() WHERE id=${pending}`;
    await createAttempt(sql, pending);
    await withAuditFault("XX000", async () => {
      await assert.rejects(lifecycle.reconcileProvisioning(), { code: "XX000" });
      await assert.rejects(lifecycle.cancelJob(running, "受控取消"), { code: "XX000" });
    });
    const before = await state(pending);
    assert.deepEqual([before.status, before.attempt, before.snapshots], ["provisioning", "active", 0]);
    await check(running, "running", 0);
    assert.equal((await lifecycle.reconcileProvisioning()).requeued.some(job => job.id === pending), true);
    assert.ok(await lifecycle.cancelJob(running, "受控取消"));
  });

  async function verification(followup: boolean) {
    const id = await insertJob("running", followup ? "review" : "verify_finding");
    const origin = randomUUID(), finding = randomUUID();
    await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
      SELECT ${origin},project_id,canvas_id,'audit','succeeded','{}' FROM jobs WHERE id=${id}`;
    await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title,severity,verify_status,raw_json)
      VALUES(${finding},${projectId},${origin},${finding},'合成记录','high','pending','{}')`;
    if (followup) {
      await sql`UPDATE jobs SET payload_json=${sql.json({ verification_followup: { finding_id: finding, scheduler_owned: true } })} WHERE id=${id}`;
    } else {
      await sql`UPDATE jobs SET finding_id=${finding} WHERE id=${id}`;
      await sql`INSERT INTO finding_verification_rounds(finding_id,attempt,verify_job_id,status)
        VALUES(${finding},1,${id},'running')`;
    }
    const eventId = randomUUID(), attempt = (await state(id)).attempt_id;
    const complete = (escalate = false) => ingestEvent(id, { v: 1, type: "done", event_id: eventId,
      payload: { summary: "受控处理结束，等待补齐材料。", ...(followup ? {} : escalate
        ? { verdict: "needs_human", category: "risk_acceptance", single_decision: "是否接受当前结果？" }
        : { verdict: "rework", missing_evidence: ["review"] }) } }, attempt);
    const rounds = () => sql`SELECT r.status, r.finished_at, r.requirements_json->>'eligibility' AS eligibility,
        f.verify_status, (SELECT count(*)::int FROM audit_logs WHERE resource_id=f.id::text AND action='finding.verify_gate') AS audits
      FROM finding_verification_rounds r JOIN findings f ON f.id=r.finding_id WHERE f.id=${finding}`;
    return { id, origin, finding, complete, rounds };
  }

  async function pairedFacts(followup = false) {
    const { id, origin, finding, rounds } = await verification(followup);
    const [{ canvas_id }] = await sql`SELECT canvas_id FROM jobs WHERE id=${id}`;
    if (followup) await sql`INSERT INTO finding_verification_rounds(finding_id,attempt,status,requirements_json)
      VALUES(${finding},1,'pending','{"eligibility":"waiting_evidence"}')`;
    const anchors = { review_fact_id: randomUUID(), test_fact_id: randomUUID() };
    const fields = { subject_revision: "revision-2", scope: { canvas_id, source_job_id: origin, asset_version_ids: [] }, anchors };
    const original = { change_id: randomUUID(), reversible: true, fields: { ...fields, subject_revision: "revision-1" } };
    await sql`UPDATE findings SET profile='quality.bug',raw_json=${sql.json({ verification_metadata: original })} WHERE id=${finding}`;
    for (const kind of ["review", "test"] as const) {
      const source = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${source},${projectId},${canvas_id},${kind},'succeeded','{}')`;
      await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,status,body_json,verification_status)
        VALUES(${anchors[`${kind}_fact_id`]},${canvas_id},${source},'fact','合成记录','succeeded',${sql.json({ verification: {
          finding_id: finding, evidence_kind: kind, subject_revision: fields.subject_revision, outcome: "supports",
          expected: "合计为三", actual: "合计为四", steps: ["合并两条样例记录"],
        } })},'unverified')`;
    }
    const event_id = randomUUID(), owner = (await state(id)).attempt_id;
    const finish = () => ingestEvent(id, { v: 1, type: "done", event_id,
      payload: { summary: "合成记录已处理完毕。", ...(followup ? {} : { verdict: "confirmed" }) } }, owner);
    const read = async () => {
      const [row] = await sql`SELECT raw_json->'verification_metadata' AS metadata FROM findings WHERE id=${finding}`;
      const audits = await sql`SELECT action,before_json,after_json FROM audit_logs WHERE resource_id=${finding}
        AND action IN ('finding.verification_metadata.correct','finding.verification_metadata.revert') ORDER BY id`;
      return { metadata: row.metadata, audits: [...audits] };
    };
    return { id, finding, rounds, finish, original, fields, read };
  }

  for (const fault of ["正常", "XX000", "维护锁"] as const) {
    for (const route of ["验证完成", "补证完成", "超时恢复"] as const) {
      await t.test(`双事实描述同步：${route} / ${fault}`, async ctx => {
        const errors = ctx.mock.method(console, "error", () => {});
        const { id, finding, rounds, finish, original, fields, read } = await pairedFacts(route === "补证完成");
        const recover = route === "超时恢复";
        if (recover) await expire(id, true);
        const close = async () => {
          if (recover) assert.deepEqual((await tick()).failedSteps, []);
          else await finish();
        };
        if (fault === "正常") await close();
        else await withAuditFault(fault, close);
        const status = recover ? "timeout" : "succeeded";
        await check(id, status, Number(fault === "正常"));
        const result = await read();
        if (fault === "正常") {
          assert.deepEqual(result.metadata.fields, fields);
          assert.equal(result.metadata.reversible, true);
          assert.notEqual(result.metadata.change_id, original.change_id);
          assert.deepEqual(result.audits, [{ action: "finding.verification_metadata.correct", before_json: original, after_json: result.metadata }]);
        } else {
          assert.deepEqual(result, { metadata: original, audits: [] });
          assert.ok(errors.mock.calls.some(({ arguments: [, entry] }) => entry?.action === "finding.verification_metadata.correct"
            && entry.findingId === finding && entry.jobId === id && entry.code === (fault === "XX000" ? fault : "55P03")));
        }
        const before = await rounds();
        assert.equal(before.length, 1);
        assert.ok(before[0].finished_at);
        assert.equal(before[0].status, recover ? "failed" : "confirmed");
        assert.equal(before[0].verify_status, recover ? "pending" : "confirmed");
        if (recover) {
          assert.equal((await state(id)).closeout, "completed");
          await recoverVerifyJobTerminal(id, "timeout");
        }
        await close();
        await check(id, status, Number(fault === "正常"));
        assert.deepEqual(await read(), result);
        assert.deepEqual([...await rounds()], [...before]);
        if (recover) assert.equal(destroyed.filter(x => x === id).length, 1);
      });
    }
  }
  await t.test("自动描述的业务写入、权限、连接和结构错误均须回滚主事务", async () => {
    const { id, read, finish, original, rounds } = await pairedFacts();
    for (const [table, code] of [
      ["findings", "XX000"], ["findings", "55P03"], ["audit_logs", "42501"], ["audit_logs", "42P01"],
      ["audit_logs", "08006"], ["audit_logs", "57P01"], ["audit_logs", "23514"],
    ] as const) {
      const change = table === "findings" ? "UPDATE OF raw_json" : "INSERT";
      const condition = table === "findings" ? "OLD.raw_json->'verification_metadata' IS DISTINCT FROM NEW.raw_json->'verification_metadata'"
        : "NEW.action='finding.verification_metadata.correct'";
      await sql.unsafe(`CREATE TRIGGER reject_metadata BEFORE ${change} ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION reject_audit('${code}')`);
      try {
        if (code === "55P03") {
          await assert.rejects(finish(), error => error instanceof Error && "code" in error && error.code === "DATABASE_CONFLICT_EXHAUSTED"
            && error.cause instanceof Error && "code" in error.cause && error.cause.code === code);
        } else await assert.rejects(finish(), { code });
        await check(id, "running", 0);
        assert.deepEqual(await read(), { metadata: original, audits: [] });
        assert.equal((await rounds())[0].status, "running");
      } finally { await sql`DROP TRIGGER reject_metadata ON ${sql(table)}`; }
    }
    await sql`CREATE FUNCTION omit_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`;
    await sql`CREATE TRIGGER omit_metadata BEFORE INSERT ON audit_logs FOR EACH ROW
      WHEN (NEW.action='finding.verification_metadata.correct') EXECUTE FUNCTION omit_audit()`;
    try {
      await assert.rejects(finish(), /终态审计未返回写入凭证/);
      await check(id, "running", 0);
      assert.deepEqual(await read(), { metadata: original, audits: [] });
    } finally { await sql`DROP TRIGGER omit_metadata ON audit_logs`; }
    await finish();
    await check(id, "succeeded", 1);
  });
  await t.test("描述沿用外层锁等待，仅审计插入临时缩短，成功和回滚后都恢复", async () => {
    const { changeVerificationMetadata } = await import("./verify-metadata.js");
    const { lockCanvasForConvergence } = await import("./core.js");
    const { id, finding, fields, original, read } = await pairedFacts();
    const source = { projectId, findingId: finding, canvasId: fields.scope.canvas_id };
    await sql`CREATE FUNCTION check_projection_timeout() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF current_setting('lock_timeout') <> '317ms' THEN RAISE EXCEPTION '描述更新错误地使用了审计超时'; END IF;
      RETURN NEW; END $$`;
    await sql`CREATE TRIGGER check_timeout BEFORE UPDATE OF raw_json ON findings FOR EACH ROW EXECUTE FUNCTION check_projection_timeout()`;
    try {
      for (const fault of ["53100", "58030", null]) {
        await sql.begin(async tx => {
          await tx`SET LOCAL lock_timeout='317ms'`;
          if (fault) await tx.unsafe(`CREATE TRIGGER reject_projection_audit BEFORE INSERT ON audit_logs FOR EACH ROW
            WHEN (NEW.action='finding.verification_metadata.correct') EXECUTE FUNCTION reject_audit('${fault}')`);
          assert.ok(await lockCanvasForConvergence(asSqlExecutor(tx), source.canvasId));
          const changed = await changeVerificationMetadata(tx, source, { jobId: id });
          assert.equal(Boolean(changed), !fault);
          assert.equal((await tx`SHOW lock_timeout`)[0].lock_timeout, "317ms");
          if (fault) await tx`DROP TRIGGER reject_projection_audit ON audit_logs`;
        });
        const result = await read();
        if (fault) assert.deepEqual(result, { metadata: original, audits: [] });
        else {
          assert.deepEqual(result.metadata.fields, fields);
          assert.equal(result.audits.length, 1);
        }
      }
    } finally { await sql`DROP TRIGGER check_timeout ON findings`; }
  });
  await t.test("人工修改和回退均要求对应审计成功", async ctx => {
    const { default: Fastify } = await import("fastify");
    const { registerFindingVerificationRoutes } = await import("./domains/finding-verification/routes.js");
    const { finding, fields, original, read } = await pairedFacts();
    const app = Fastify();
    ctx.after(() => app.close());
    app.addHook("onRequest", async request => {
      request.actor = { type: "user", id: "fixture", name: "fixture", projectId, scopes: ["findings:read", "findings:write"] };
    });
    registerFindingVerificationRoutes(app);
    for (const action of ["correct", "revert"]) {
      const before = await read();
      const post = () => app.inject({ method: "POST", url: `/findings/${finding}/verification-metadata`,
        payload: { action, expected_change_id: before.metadata.change_id, ...(action === "correct" ? { fields } : {}) } });
      await withAuditFault("XX000", async () => { assert.equal((await post()).statusCode, 500); });
      assert.deepEqual(await read(), before);
      assert.equal((await post()).statusCode, 200);
      const after = await read();
      assert.equal(after.audits.length, before.audits.length + 1);
      assert.deepEqual(after.metadata.fields, action === "correct" ? fields : original.fields);
      assert.equal(after.metadata.reversible, action === "correct");
    }
  });
  await t.test("升级决策读取审计受阻时，不把未知日计数当成零", async () => {
    const { assessEscalation } = await import("./verify-escalation.js");
    await sql.begin(async blocker => {
      await blocker`LOCK TABLE audit_logs IN ACCESS EXCLUSIVE MODE`;
      await assert.rejects(sql.begin(async tx => {
        await tx`SET LOCAL lock_timeout='100ms'`;
        await assessEscalation(tx, { projectId, findingId: randomUUID(), reason: "verify_needs_human", status: "needs_human" });
      }), { code: "55P03" });
    });
  });
  await t.test("验证门禁结构或连接异常必须回滚；升级日计数写入同样失败关闭", async () => {
    const { id, complete, rounds, finding } = await verification(false);
    for (const [action, code] of [["finding.verify_gate", "42P01"], ["finding.verify_gate", "08006"], ["finding.verification_escalation", "XX000"]]) {
      await sql.unsafe(`CREATE TRIGGER reject_one_audit BEFORE INSERT ON audit_logs FOR EACH ROW
        WHEN (NEW.action='${action}') EXECUTE FUNCTION reject_audit('${code}')`);
      try {
        await assert.rejects(complete(action === "finding.verification_escalation"), { code });
        await check(id, "running", 0);
        const [round] = await rounds();
        assert.deepEqual([round.status, round.finished_at, round.audits], ["running", null, 0]);
      } finally { await sql`DROP TRIGGER reject_one_audit ON audit_logs`; }
    }
    await complete(true);
    await complete(true);
    await check(id, "succeeded", 1);
    const [round] = await rounds();
    assert.equal(round.audits, 1);
    assert.ok(round.finished_at);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${finding} AND action='finding.verification_escalation'`;
    assert.equal(n, 1);
  });
  for (const fault of ["XX000", "维护锁"] as const) {
    for (const route of ["验证完成", "补证完成", "超时恢复"] as const) {
      await t.test(`${route}在${fault}下提交终态、撤权和轮次，不重复收口`, async ctx => {
        const errors = ctx.mock.method(console, "error", () => {});
        const { id, finding, complete, rounds } = await verification(route === "补证完成");
        const recover = route === "超时恢复";
        if (recover) await expire(id, true);
        await withAuditFault(fault, async () => {
          if (recover) assert.deepEqual((await tick()).failedSteps, []);
          else await complete();
        });
        await check(id, recover ? "timeout" : "succeeded", 0);
        const before = await rounds();
        assert.equal(before.length, 1);
        assert.equal(before[0].status, recover ? "failed" : route === "验证完成" ? "rework" : "pending");
        assert.equal(before[0].verify_status, "pending");
        assert.equal(before[0].audits, 0);
        assert.ok(errors.mock.calls.some(({ arguments: [, fields] }) => fields?.action === "finding.verify_gate"
          && fields.resourceId === finding && fields.jobId === id && fields.code === (fault === "XX000" ? fault : "55P03")));
        if (route === "补证完成") assert.equal(before[0].eligibility, "waiting_evidence");
        else assert.ok(before[0].finished_at);
        if (recover) {
          assert.equal((await state(id)).closeout, "completed");
          await recoverVerifyJobTerminal(id, "timeout");
          await tick();
          assert.equal(destroyed.filter(x => x === id).length, 1);
        } else await complete();
        await check(id, recover ? "timeout" : "succeeded", 0);
        assert.deepEqual([...await rounds()], [...before]);
      });
    }
  }
  await sql`CREATE TRIGGER reject_all_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_audit('XX000')`;
  await t.test("提交完成事件不受状态审计异常影响，重复摄入不增加终态", async () => {
    const done = await insertJob();
    const event = { v: 1, type: "done", event_id: randomUUID(), payload: { summary: "已经完成本轮检查，未发现需要处理的结果。" } } as const;
    const attempt = (await state(done)).attempt_id;
    await ingestEvent(done, event, attempt);
    await ingestEvent(done, event, attempt);
    await check(done, "succeeded", 0);
    await finishDispatcher(done);
  });
  await t.test("失败结算不受状态审计异常影响，重复调用不增加终态", async ctx => {
    const errors = ctx.mock.method(console, "error", () => {});
    const failed = await insertJob();
    const owner = (await state(failed)).attempt_id;
    const fail = () => lifecycle.failExecution(failed, owner, "受控失败", { reason: "exception" });
    assert.ok(await fail());
    assert.equal(await fail(), null);
    await check(failed, "failed", 0);
    assert.ok(errors.mock.calls.some(({ arguments: [, fields] }) => fields?.jobId === failed
      && fields.attemptId === owner && fields.code === "XX000" && fields.to === "failed"));
    const warnings = errors.mock.calls.filter(({ arguments: [, fields] }) => fields?.jobId === failed
      && fields.action === "job_token.revoke" && fields.code === "XX000");
    assert.equal(new Set(warnings.map(call => call.arguments[1].resourceId)).size, 2);
    await finishDispatcher(failed);
  });
  await t.test("状态审计故障下两种回收均提交，重复扫描不重复销毁", async () => {
    const timeout = await insertJob(), orphan = await insertJob();
    await expire(timeout, true);
    await expire(orphan, false);
    const first = await tick();
    assert.deepEqual([first.timeouts, first.orphans, first.failedSteps], [1, 1, []]);
    await tick();
    for (const [id, status] of [[timeout, "timeout"], [orphan, "orphan"]]) {
      await check(id, status, 0);
      assert.equal((await state(id)).closeout, "completed");
      assert.equal(destroyed.filter(x => x === id).length, 1);
      // 迟到的执行器退出也会进入 Dispatcher 的 finally，不能再次清理 Reaper 接管的沙箱。
      await finishDispatcher(id);
    }
  });
  await sql`DROP TRIGGER reject_all_audit ON audit_logs`;
  await t.test("只拦截状态审计时仍完整记录两条撤销审计", async () => {
    const id = await insertJob();
    await sql`CREATE TRIGGER reject_transition BEFORE INSERT ON audit_logs FOR EACH ROW
      WHEN (NEW.action='job.status_transition') EXECUTE FUNCTION reject_audit('XX000')`;
    try {
      assert.ok(await lifecycle.failExecution(id, (await state(id)).attempt_id, "失败", { reason: "exception" }));
      await check(id, "failed", 0, 2);
    } finally { await sql`DROP TRIGGER reject_transition ON audit_logs`; }
  });
  await t.test("撤销审计遇到存储故障仍保留两类撤销证据，强制审计和主动撤销不降级", async () => {
    const { revokeJobTokensInTransaction } = await import("./gateway-token-revocation.js");
    const id = await insertJob();
    await sql`CREATE TRIGGER reject_revocation BEFORE INSERT ON audit_logs FOR EACH ROW
      WHEN (NEW.action='job_token.revoke') EXECUTE FUNCTION reject_audit('58030')`;
    try {
      await assert.rejects(sql.begin(tx => revokeJobTokensInTransaction(asSqlExecutor(tx), id, "主动撤销")), { code: "58030" });
      await check(id, "running", 0);
      assert.ok(await lifecycle.failExecution(id, (await state(id)).attempt_id, "失败", { reason: "exception" }));
      await check(id, "failed", 1, 0);
    } finally { await sql`DROP TRIGGER reject_revocation ON audit_logs`; }
  });
  await t.test("审计表维护锁不阻塞成功、失败、超时和孤儿回收", async () => {
    const [done, failed, timeout, orphan] = await Promise.all(Array.from({ length: 4 }, () => insertJob()));
    await expire(timeout, true);
    await expire(orphan, false);
    await withAuditFault("维护锁", async () => {
      const [, , reaped] = await Promise.all([
        ingestEvent(done, { v: 1, type: "done", event_id: randomUUID(), payload: { summary: "维护期间已经完成本轮检查。" } }, (await state(done)).attempt_id),
        lifecycle.failExecution(failed, (await state(failed)).attempt_id, "锁测试", { reason: "exception" }),
        tick(),
      ]);
      assert.deepEqual(reaped.failedSteps, []);
    });
    for (const [id, status, cleanups] of [[done, "succeeded", 0], [failed, "failed", 0], [timeout, "timeout", 1], [orphan, "orphan", 1]] as const) {
      await check(id, status, 0);
      assert.equal(destroyed.filter(x => x === id).length, cleanups);
      await finishDispatcher(id);
    }
  });
  await t.test("只追加权限可写状态审计，成功和异常都不改变调用事务的锁超时", async () => {
    const id = await insertJob();
    const role = sql(`terminal_writer_${process.pid}_${Date.now()}`);
    const input = { jobId: id, projectId, trigger: "dispatcher", reason: "exception", fromStatus: "running", toStatus: "failed" } as const;
    await sql.begin(async tx => {
      await tx`CREATE ROLE ${role} NOLOGIN`;
      await tx`GRANT SELECT, INSERT ON audit_logs TO ${role}`;
      await tx`SET LOCAL lock_timeout = '137ms'`;
      await tx`SET LOCAL ROLE ${role}`;
      await recordJobStatusTransitionAudit(asSqlExecutor(tx), input);
      assert.equal((await tx`SHOW lock_timeout`)[0].lock_timeout, "137ms");
      await tx`RESET ROLE`;
      assert.equal((await tx`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${id}`)[0].n, 1);
      await tx`CREATE TRIGGER fault BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_audit('XX000')`;
      await recordJobStatusTransitionAudit(asSqlExecutor(tx), input);
      assert.equal((await tx`SHOW lock_timeout`)[0].lock_timeout, "137ms");
      await tx`DROP TRIGGER fault ON audit_logs`;
      await tx`REVOKE SELECT, INSERT ON audit_logs FROM ${role}`;
      await assert.rejects(tx.savepoint(async sp => {
        await sp`SET LOCAL ROLE ${role}`;
        await recordJobStatusTransitionAudit(asSqlExecutor(sp), input);
      }), { code: "42501" });
      await tx`DROP ROLE ${role}`;
    });
  });
  await t.test("连接、权限、结构和强制约束错误不降级，真实撤权失败回滚全部写入", async () => {
    const id = await insertJob();
    const owner = (await state(id)).attempt_id;
    const fail = () => lifecycle.failExecution(id, owner, "失败", { reason: "exception" });
    for (const code of ["08006", "57P01", "42501", "42P01", "22023", "23514", "P0001"]) {
      await sql.unsafe(`CREATE TRIGGER fault BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action='job.status_transition') EXECUTE FUNCTION reject_audit('${code}')`);
      try {
        await assert.rejects(fail(), { code });
        await check(id, "running", 0);
      } finally { await sql`DROP TRIGGER fault ON audit_logs`; }
    }
    for (const table of ["job_tokens", "job_capability_tokens"]) {
      await sql`CREATE TRIGGER fault BEFORE UPDATE ON ${sql(table)} FOR EACH ROW EXECUTE FUNCTION reject_audit('XX000')`;
      try {
        await assert.rejects(fail(), { code: "XX000" });
        await check(id, "running", 0);
      } finally { await sql`DROP TRIGGER fault ON ${sql(table)}`; }
    }
    assert.ok(await fail());
    await check(id, "failed", 1);
  });
  await t.test("快照归档失败回滚任务、执行、完成事件与审计，解除故障后同一事件可提交", async () => {
    const id = await insertJob();
    const owner = (await state(id)).attempt_id;
    const done = { v: 1, type: "done", event_id: randomUUID(), payload: { summary: "本轮检查已经完成，结果已核对。" } } as const;
    await sql`CREATE FUNCTION reject_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '快照失败'; END $$`;
    await sql`CREATE TRIGGER reject_snapshot BEFORE INSERT ON job_snapshots FOR EACH ROW EXECUTE FUNCTION reject_snapshot()`;
    try {
      await assert.rejects(ingestEvent(id, done, owner), /快照失败/);
      await check(id, "running", 0);
    } finally {
      await sql`DROP TRIGGER reject_snapshot ON job_snapshots`;
    }
    await ingestEvent(id, done, owner);
    await check(id, "succeeded", 1);
  });
  await t.test("收尾回滚后重试收尾，不重复销毁或释放共享资源", async () => {
    const id = await insertJob();
    await expire(id, true);
    let releases = 0;
    const reap = () => reapOnce(null, null, { ...deps, cleanupSharedAssets: async () => { releases++; } });
    await sql`CREATE TRIGGER reject_closeout BEFORE UPDATE ON jobs FOR EACH ROW
      WHEN (NEW.payload_json->'reaper_terminal_closeout'->>'status'='completed') EXECUTE FUNCTION reject_snapshot()`;
    try {
      assert.ok((await reap()).failedSteps.some(failure => failure.step === "post_reap_closeout"));
      assert.equal((await state(id)).closeout, "pending");
    } finally {
      await sql`DROP TRIGGER reject_closeout ON jobs`;
    }
    await reap();
    await check(id, "timeout", 1);
    assert.equal((await state(id)).closeout, "completed");
    assert.equal(destroyed.filter(x => x === id).length, 1);
    assert.equal(releases, 1);
  });
  async function stall(id: string, expired: boolean, inflight: boolean) {
    await sql`UPDATE jobs SET started_at=now()-interval '5 hours',
        execution_deadline_at=now()+${expired ? -60 : 600}*interval '1 second',
        payload_json=CASE WHEN ${inflight} THEN jsonb_build_object('runtime_activity',
          jsonb_build_object('inflight_tool','fixture','at',now()-interval '4 hours')) ELSE payload_json END
      WHERE id=${id}`;
  }
  await t.test("普通与在途停滞批次回滚后逐行收口，故障行和已超时任务不被误收", async () => {
    for (const inflight of [false, true]) {
      const [bad, healthy, expired] = await Promise.all(Array.from({ length: 3 }, () => insertJob()));
      for (const id of [bad, healthy, expired]) await stall(id, id === expired, inflight);
      // 故障发生在批次已选完候选、开始撤销凭据之后，迫使本批回滚并逐行重算。
      await sql.unsafe(`CREATE TRIGGER reject_one BEFORE UPDATE ON job_capability_tokens FOR EACH ROW
        WHEN (OLD.job_id='${bad}'::uuid) EXECUTE FUNCTION reject_audit('XX000')`);
      try {
        const stalled = await lifecycle.reapStalledExecution(900);
        assert.deepEqual(stalled.map(row => row.id), [healthy]);
        await check(healthy, "failed", 1);
        for (const id of [bad, expired]) await check(id, "running", 0);
      } finally { await sql`DROP TRIGGER reject_one ON job_capability_tokens`; }
      await tick();
      await check(expired, "timeout", 1);
      await check(bad, "failed", 1);
      for (const id of [bad, healthy, expired]) assert.equal(destroyed.filter(x => x === id).length, 1);
    }
  });
  await t.test("同轮租约与停滞扫描先到，过期只记超时，未到截止仍按停滞收口", { timeout: 15_000 }, async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => insertJob()));
    for (const id of ids) await expire(id, true);
    await sql`UPDATE jobs SET started_at=now()-interval '5 hours', execution_deadline_at=NULL WHERE id=${ids[0]}`;
    const live = await Promise.all(Array.from({ length: 4 }, () => insertJob()));
    for (const [index, id] of live.entries()) await stall(id, index < 2, index % 2 === 1);
    // 固定最坏调度顺序，不能靠扫描启动的微秒差碰运气。
    let releaseLease!: () => void, releaseStall!: () => void;
    const leaseScanned = new Promise<void>(resolve => { releaseLease = resolve; });
    const stallScanned = new Promise<void>(resolve => { releaseStall = resolve; });
    let finish!: () => void;
    const completed = new Promise<void>(resolve => { finish = resolve; });
    const closed = new Set<string>();
    const { defaultConvergeTerminalJob } = await import("./reaper.js");
    const stop = startReaper({ ...deps, intervalMs: 25,
      createLifecycle: () => ({ ...lifecycle,
        reapExecutionTimeout: async () => { await Promise.all([leaseScanned, stallScanned]); return lifecycle.reapExecutionTimeout(); },
        reapLeaseOrphans: () => lifecycle.reapLeaseOrphans().finally(releaseLease),
        reapStalledExecution: sec => lifecycle.reapStalledExecution(sec).finally(releaseStall),
      }),
      convergeTerminalJob: async (...args) => {
        await defaultConvergeTerminalJob(...args);
        closed.add(String(args[0].id));
        if ([...ids, ...live].every(id => closed.has(id))) finish();
      },
    });
    try { await completed; } finally { stop(); }
    await tick();
    for (const id of [...ids, ...live.slice(0, 2)]) {
      await check(id, "timeout", 1);
      assert.equal(destroyed.filter(x => x === id).length, 1);
    }
    for (const [i, id] of live.slice(2).entries()) {
      await check(id, "failed", 1);
      assert.equal(destroyed.filter(x => x === id).length, 1);
      const [row] = await sql`SELECT outcome_json->>'reason' AS reason FROM job_attempts WHERE job_id=${id}`;
      assert.equal(row.reason, i ? "reaper_inflight_tool_stalled" : "reaper_stall");
    }
  });

  // 合成宿主观测。执行器发出首条进度时故障，走 dispatchOnce 的真实异常和 finally 路径。
  await sql`CREATE FUNCTION observe_run() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE audit_id text; BEGIN
    INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,after_json,result)
      SELECT 'system','scheduler','job.runtime_process',project_id,'job',id::text,jsonb_build_object(
        'schema','deepsonar.runtime-process/v1','job_id',id,'attempt_id',NEW.attempt_id,'effect_id',NEW.effect_id,
        'sandbox_id',sandbox_id,'process_sequence',1,'process_id','fixture'),'ok' FROM jobs WHERE id=NEW.job_id
      RETURNING id::text INTO audit_id;
    NEW.intent_json := NEW.intent_json || jsonb_build_object('host_process_audits', jsonb_build_array(
      jsonb_build_object('sequence',1,'process_id','fixture','audit_id',audit_id)));
    RETURN NEW; END $$`;
  await sql`CREATE TRIGGER observe_run BEFORE INSERT ON job_attempt_effects FOR EACH ROW
    WHEN (NEW.effect_kind='agent_run') EXECUTE FUNCTION observe_run()`;
  await sql`CREATE FUNCTION reject_progress() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '执行器受控失败'; END $$`;
  await sql`CREATE TRIGGER reject_progress BEFORE INSERT ON events FOR EACH ROW WHEN (NEW.type='progress') EXECUTE FUNCTION reject_progress()`;
  await sql`CREATE SEQUENCE failures`;
  await sql`CREATE FUNCTION reject_terminal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('failures') <= TG_ARGV[0]::int THEN RAISE EXCEPTION '终态事务回滚' USING ERRCODE='XX000'; END IF;
    RETURN NEW; END $$`;
  for (const transient of [true, false]) {
    await t.test(transient ? "首次提交回滚后只重试事务，提交后才销毁" : "持续回滚有界退出，不销毁，交还 Reaper", async ctx => {
      // 隔离先前画布自动生成的待领任务，只派发当前夹具。
      await sql`UPDATE jobs SET status='cancelled',finished_at=now() WHERE project_id=${projectId} AND status='pending'`;
      const id = await insertJob("pending");
      const calls: string[] = [];
      ctx.mock.method(runner, "destroy", async () => { calls.push((await state(id)).status); });
      await sql`ALTER SEQUENCE failures RESTART`;
      await sql.unsafe(`CREATE CONSTRAINT TRIGGER reject_terminal AFTER UPDATE ON jobs DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (OLD.status='running' AND NEW.status='failed') EXECUTE FUNCTION reject_terminal('${transient ? 1 : 100}')`);
      try {
        const claimed = await dispatchOnce();
        await drainInFlight();
        assert.equal(claimed, 1);
      } finally {
        await sql`DROP TRIGGER reject_terminal ON jobs`;
      }
      const [count] = await sql`SELECT last_value::int AS n FROM failures`;
      assert.deepEqual(calls, transient ? ["failed"] : []);
      assert.equal(count.n, transient ? 2 : 3);
      await check(id, transient ? "failed" : "running", Number(transient));
      const [effect] = await sql`SELECT status FROM job_attempt_effects WHERE job_id=${id} AND effect_kind='agent_run'`;
      assert.equal(effect.status, transient ? "settled" : "effect_pending");
      if (!transient) {
        const sandbox = (await state(id)).sandbox_id;
        assert.ok(sandbox);
        await expire(id, true);
        await reapOnce(null, null, { ...deps, destroySandbox: undefined });
        await reapOnce(null, null, { ...deps, destroySandbox: undefined });
        await check(id, "timeout", 1);
        assert.deepEqual(calls, ["timeout"]);
        assert.equal((await state(id)).sandbox_id, null);
      }
    });
  }
});
