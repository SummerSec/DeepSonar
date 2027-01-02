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
  const { migrate, sql } = await import("./db.js");
  t.after(async () => {
    await sql.end();
    await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  });
  await migrate();
  const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/application.js");
  const { createAttempt } = await import("./domains/job-attempt/index.js");
  const { ingestEvent, resolveAgentSnapshotForJob } = await import("./core.js");
  const { freezeAgentSnapshotNetworkPolicy } = await import("./domains/role-runtime-snapshot/index.js");
  const { freezeJobRuntimeConfiguration } = await import("./job-runtime-freeze.js");
  const { dispatchOnce, drainInFlight } = await import("./dispatcher.js");
  const { runner } = await import("./runtime.js");
  const { reapOnce, startReaper } = await import("./reaper.js");
  const projectId = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES(${projectId},'终态测试')`;
  const lifecycle = createSqlJobLifecycleApplication();
  const destroyed: string[] = [];
  const deps = {
    destroySandbox: async (id: string) => { destroyed.push(id); },
    cleanupSharedAssets: async () => {},
    loadGlobalRules: async () => ({ provisionTimeoutSec: 300, stallSec: 0 }),
    shouldCleanup: () => false,
  };
  const tick = () => reapOnce(null, null, deps);
  async function insertJob(status: "running" | "pending" = "running") {
    const jobId = randomUUID(), canvasId = randomUUID();
    await sql`INSERT INTO canvases(id,project_id,title,target_json)
      VALUES(${canvasId},${projectId},'终态测试',${sql.json({ network_policy: { allow_egress: false } })})`;
    const resolved = await freezeAgentSnapshotNetworkPolicy(sql, canvasId, await resolveAgentSnapshotForJob(sql, projectId, "audit"));
    const { snapshotWithKnobs } = await freezeJobRuntimeConfiguration(sql, { projectId, type: "audit", timeoutSec: 3600 }, resolved);
    await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,timeout_sec)
      VALUES(${jobId},${projectId},${canvasId},'audit',${status},${sql.json(snapshotWithKnobs as never)},3600)`;
    if (status === "running") {
      await sql`UPDATE jobs SET sandbox_id=${jobId},started_at=now(),lease_expires_at=now()+interval '1 hour' WHERE id=${jobId}`;
      await createAttempt(sql, jobId);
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
  async function check(id: string, status: string, audits: number) {
    const row = await state(id);
    assert.deepEqual([row.status, row.attempt, row.done, row.audits, row.snapshots],
      [status, status === "running" ? "active" : status, Number(status === "succeeded"), audits, Number(status !== "running")],
      JSON.stringify(row));
  }
  async function expire(id: string, timeout: boolean) {
    await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 minute', heartbeat_at=NULL,
      started_at=now()-interval '2 minutes', execution_deadline_at=now()+${timeout ? -60 : 600}*interval '1 second' WHERE id=${id}`;
  }
  await sql`CREATE FUNCTION reject_transition() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.action='job.status_transition' AND NEW.after_json->>'to_status' IN ('failed','succeeded','timeout','orphan') THEN
      RAISE EXCEPTION '测试状态审计写失败' USING ERRCODE='XX000';
    END IF; RETURN NEW; END $$`;
  await sql`CREATE TRIGGER reject_transition BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_transition()`;
  await t.test("提交完成事件不受状态审计异常影响，重复摄入不增加终态", async () => {
    const done = await insertJob();
    const event = { v: 1, type: "done", event_id: randomUUID(), payload: { summary: "已经完成本轮检查，未发现需要处理的结果。" } } as const;
    const attempt = (await state(done)).attempt_id;
    await ingestEvent(done, event, attempt);
    await ingestEvent(done, event, attempt);
    await check(done, "succeeded", 0);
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
  });
  await t.test("状态审计故障下两种回收均提交，重复扫描不重复销毁", async () => {
    const timeout = await insertJob(), orphan = await insertJob();
    await expire(timeout, true);
    await expire(orphan, false);
    const first = await tick();
    assert.deepEqual([first.timeouts, first.orphans, first.failedSteps], [1, 1, []]);
    await tick();
    const { cleanupDispatcherSandbox } = await import("./dispatcher-human-wait.js");
    for (const [id, status] of [[timeout, "timeout"], [orphan, "orphan"]]) {
      await check(id, status, 0);
      const row = await state(id);
      assert.equal(row.closeout, "completed");
      // 迟到的执行器退出也会进入 Dispatcher 的 finally，不能再次清理 Reaper 接管的沙箱。
      await cleanupDispatcherSandbox(sql, { destroy: h => deps.destroySandbox(h.sandboxId) }, {
        jobId: id, attemptId: row.attempt_id, sandboxId: id,
      });
      assert.equal(destroyed.filter(x => x === id).length, 1);
    }
  });
  await sql`DROP TRIGGER reject_transition ON audit_logs`;
  await t.test("审计表维护锁不阻塞终态，释放后正常记录审计", async () => {
    const id = await insertJob();
    const owner = (await state(id)).attempt_id;
    await sql.begin(async blocker => {
      await blocker`LOCK TABLE audit_logs IN SHARE MODE`;
      const failed = lifecycle.failExecution(id, owner, "锁测试", { reason: "exception" });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        assert.ok(await Promise.race([failed, new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), 2_000);
        })]), "审计写入仍在等待维护锁");
      } finally { clearTimeout(timer); }
    });
    await check(id, "failed", 0);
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
  await t.test("同轮租约扫描先到，双过期仍只按执行超时回收", { timeout: 10_000 }, async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => insertJob()));
    for (const id of ids) await expire(id, true);
    await sql`UPDATE jobs SET started_at=now()-interval '5 hours', execution_deadline_at=NULL WHERE id=${ids[0]}`;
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
        if (ids.every(id => closed.has(id))) finish();
      },
    });
    try { await completed; } finally { stop(); }
    await tick();
    for (const id of ids) {
      await check(id, "timeout", 1);
      assert.equal(destroyed.filter(x => x === id).length, 1);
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
