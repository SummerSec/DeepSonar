import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("Job lifecycle integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("Job lifecycle CAS, recovery exceptions, metadata, and bulk cancellation", async () => {
    // Install the explicit URL before importing config/db so a local .env can
    // never redirect this integration run to a shared scheduler database.
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../../db.js");
    const { createSqlJobLifecycleApplication } = await import("./application.js");
    const { beginEffect, createAttempt } = await import("../job-attempt/application.js");
    const { completionDoneEventId, completionReceiptId } = await import("../event-ingestion/completion-receipt.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `job-lifecycle-${randomUUID()}`;
    const app = createSqlJobLifecycleApplication(sql);
    const jobIds: string[] = [];
    const snapshot = { agent_cli: "claude-code", credential_provider: "", credential_id: null, model: "" };

    try {
      await sql`
        INSERT INTO projects (id, name)
        VALUES (${projectId}, 'job-lifecycle integration')`;
      await sql`
        INSERT INTO canvases (id, project_id, title)
        VALUES (${canvasId}, ${projectId}, 'job-lifecycle integration')`;

    const insertJob = async (status: string) => {
        const id = randomUUID();
        jobIds.push(id);
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${id}, ${projectId}, ${canvasId}, 'audit', ${status}, ${sql.json(snapshot as never)})`;
        return id;
      };

      // #1315 r20：延时依据只认当前 active Attempt 的宿主记录，正例夹具必须写进 Attempt。
      const openAttempt = async (jobId: string) => {
        const attemptId = randomUUID();
        await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, state_json)
          VALUES (${attemptId}, ${jobId}, 1, 'active', 'preparing',
            ${sql.json({ version: 1, job_id: jobId, attempt_id: attemptId } as never)})`;
        return attemptId;
      };
      const markAttempt = async (jobId: string, patch: Record<string, unknown>) => {
        await sql`UPDATE job_attempts SET state_json = state_json || ${sql.json(patch as never)}
          WHERE job_id = ${jobId} AND status = 'active'`;
      };

      const claimId = await insertJob("pending");
      const claimed = await Promise.all([app.claimPendingJob(claimId), app.claimPendingJob(claimId)]);
      assert.equal(claimed.filter(Boolean).length, 1, "one concurrent claim must lose the pending CAS");
      const [claimedRow] = await sql`SELECT status, claimed_at FROM jobs WHERE id = ${claimId}`;
      assert.equal(claimedRow.status, "claimed");
      assert.ok(claimedRow.claimed_at);

      await sql`UPDATE jobs SET status = 'provisioning' WHERE id = ${claimId}`;
      const startedAt = new Date(Date.now() - 1_000);
      const running = await app.transitionJob(claimId, "running", {
        started_at: startedAt,
        lease_expires_at: new Date(Date.now() + 60_000),
      });
      assert.equal(running?.status, "running");
      assert.equal(await app.transitionJob(claimId, "running"), null, "duplicate transition is a no-op");

      const failure = { reason: "executor_error" };
      const old = await createAttempt(sql, claimId);
      await sql`UPDATE job_attempts SET status='interrupted',phase='interrupted',finished_at=now() WHERE id=${String(old.id)}`;
      const owner = await createAttempt(sql, claimId);
      const prefix = randomUUID();
      await sql`INSERT INTO job_capability_tokens(job_id,project_id,role_name,snapshot_sha256,token_prefix,token_hash,operation_ids,expires_at)
        VALUES(${claimId},${projectId},'report','fixture',${prefix},'fixture',ARRAY['mark_job_done'],now()+interval '1 hour')`;
      assert.equal(await app.failExecution(claimId, String(old.id), "迟到异常", failure), null);
      const [liveToken] = await sql`SELECT revoked_at FROM job_capability_tokens WHERE token_prefix=${prefix}`;
      assert.equal(liveToken.revoked_at, null, "旧执行的失败不得吊销当前凭据");
      const [untouched] = await sql`SELECT status,error FROM jobs WHERE id=${claimId}`;
      assert.deepEqual({ status: untouched.status, error: untouched.error }, { status: "running", error: null });
      const failed = await app.failExecution(claimId, String(owner.id), "executor fixture failure", failure);
      const [settled] = await sql`SELECT status,outcome_json FROM job_attempts WHERE id=${String(owner.id)}`;
      assert.equal(settled.status, "failed");
      assert.deepEqual(settled.outcome_json, failure);
      const [revoked] = await sql`SELECT revoke_reason FROM job_capability_tokens WHERE token_prefix=${prefix}`;
      assert.equal(revoked.revoke_reason, failure.reason);
      assert.equal(await app.failExecution(claimId, String(owner.id), "重复异常", failure), null);
      assert.equal(failed?.id, claimId);
      const [failedRow] = await sql`SELECT status, finished_at, error FROM jobs WHERE id = ${claimId}`;
      assert.deepEqual(
        { status: failedRow.status, error: failedRow.error },
        { status: "failed", error: "executor fixture failure" },
      );
      assert.ok(failedRow.finished_at);

      const timeoutId = await insertJob("running");
      await sql`
        UPDATE jobs SET started_at = now() - interval '10 seconds', timeout_sec = 1
        WHERE id = ${timeoutId}`;
      const provisionId = await insertJob("provisioning");
      await sql`
        UPDATE jobs SET claimed_at = now() - interval '10 seconds'
        WHERE id = ${provisionId}`;
      const orphanId = await insertJob("running");
      await sql`
        UPDATE jobs SET lease_expires_at = now() - interval '10 seconds'
        WHERE id = ${orphanId}`;
      const heartbeatGuardId = await insertJob("running");
      await sql`
        UPDATE jobs
        SET lease_expires_at = now() - interval '10 seconds',
            heartbeat_at = now() - interval '1 second'
        WHERE id = ${heartbeatGuardId}`;
      const eventGuardId = await insertJob("running");
      await sql`
        UPDATE jobs SET lease_expires_at = now() - interval '10 seconds'
        WHERE id = ${eventGuardId}`;
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json, created_at)
        VALUES (
          ${eventGuardId}, ${randomUUID()}, 1, 'progress',
          ${sql.json({ message: "tool.call.started bash" } as never)},
          now() - interval '1 second'
        )`;
      const orphans = await app.reapLeaseOrphans();
      const orphanedIds = new Set(orphans.map((row) => row.id));
      assert.equal((await app.reapExecutionTimeout()).some((row) => row.id === timeoutId), true);
      assert.equal((await app.reapProvisionTimeout(1)).some((row) => row.id === provisionId), true);
      assert.equal(orphanedIds.has(orphanId), true, "expired lease without heartbeat or events is orphaned");
      assert.equal(orphanedIds.has(heartbeatGuardId), false, "fresh heartbeat after expired lease is kept");
      assert.equal(orphanedIds.has(eventGuardId), false, "fresh event after expired lease is kept");
      const [keptHeartbeat] = await sql`SELECT status FROM jobs WHERE id = ${heartbeatGuardId}`;
      const [keptEvent] = await sql`SELECT status FROM jobs WHERE id = ${eventGuardId}`;
      assert.equal(keptHeartbeat.status, "running");
      assert.equal(keptEvent.status, "running");

      // #1315：资产拷贝可能耗掉整个 provision 预算，超时必须从「最近进度」起算。
      const progressId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '400 seconds' WHERE id = ${progressId}`;
      await openAttempt(progressId);
      await markAttempt(progressId, { provision_progress_at: new Date(Date.now() - 5_000).toISOString() });
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === progressId), false,
        "进度判定必须真正生效：已过基础预算、仅靠进度才不被收口");

      // 普通心跳不得被当成拷贝进度（评审 r1）。
      const heartbeatOnlyId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '450 seconds',
                heartbeat_at = now() - interval '5 seconds', payload_json = '{}'::jsonb
                WHERE id = ${heartbeatOnlyId}`;
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === heartbeatOnlyId), true,
        "只有心跳、没有拷贝进度的旧 claimed 仍必须收口");

      // 业务 payload 里的进度一律不算宿主来源：用**合法且在窗口内**的时间证明是来源问题，
      // 而不是「时间无效」才被忽略（评审 r20）。
      const forgedPayloadId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '450 seconds',
                payload_json = ${sql.json({ provision_progress_at: new Date(Date.now() - 5_000).toISOString() })}
                WHERE id = ${forgedPayloadId}`;
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === forgedPayloadId), true,
        "业务 payload 里的合法进度也不得延长预算（只看宿主 Attempt 记录）");

      // 绝对截止：即使仍有新进度，总时长超过两倍预算也必须收口（评审 r7/r8）。
      const runawayId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '700 seconds' WHERE id = ${runawayId}`;
      await openAttempt(runawayId);
      await markAttempt(runawayId, { provision_progress_at: new Date(Date.now() - 5_000).toISOString() });
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === runawayId), true,
        "总时长超过两倍预算时，再新的进度也必须收口");

      // 300–600 秒区间内的过期进度：标记本身已超预算，不得续期（评审 r8）。
      const expiredProgressId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '550 seconds' WHERE id = ${expiredProgressId}`;
      await openAttempt(expiredProgressId);
      await markAttempt(expiredProgressId, { provision_progress_at: new Date(Date.now() - 500_000).toISOString() });
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === expiredProgressId), true,
        "窗口内但已超预算的进度标记仍必须收口");

      // r13：拷贝「进行中」时基础预算不得先收口（否则长拷贝永远等不到完成）。
      const copyActiveId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '400 seconds' WHERE id = ${copyActiveId}`;
      await openAttempt(copyActiveId);
      await markAttempt(copyActiveId, { provision_copy_active_at: new Date(Date.now() - 10_000).toISOString() });
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === copyActiveId), false,
        "拷贝进行中且未超两倍预算时不得按基础预算收口");

      // 但「进行中」同样受 2× 绝对截止约束：超了必须收口。
      const copyActiveExpiredId = await insertJob("pending");
      await sql`UPDATE jobs SET status = 'claimed', claimed_at = now() - interval '700 seconds' WHERE id = ${copyActiveExpiredId}`;
      await openAttempt(copyActiveExpiredId);
      await markAttempt(copyActiveExpiredId, { provision_copy_active_at: new Date(Date.now() - 5_000).toISOString() });
      assert.equal((await app.reapProvisionTimeout(300)).some((row) => row.id === copyActiveExpiredId), true,
        "总时长超过两倍预算时，进行中的拷贝也必须收口");

      // 这些夹具是 claimed 状态，留到后面会让整生命周期断言从 Set(2) 变 Set(3)，用完即删。
      await sql`DELETE FROM jobs WHERE id = ANY(${
        [progressId, heartbeatOnlyId, forgedPayloadId, runawayId, expiredProgressId, copyActiveId, copyActiveExpiredId]
      }::uuid[])`;

      const waitingFreshId = await insertJob("waiting_human");
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json, created_at)
        VALUES (
          ${waitingFreshId}, ${randomUUID()}, 1, 'human',
          ${sql.json({ reason: "需要授权" } as never)},
          now() - interval '1 second'
        )`;
      const waitingStaleId = await insertJob("waiting_human");
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json, created_at)
        VALUES (
          ${waitingStaleId}, ${randomUUID()}, 1, 'human',
          ${sql.json({ reason: "需要授权" } as never)},
          now() - interval '10 seconds'
        )`;
      assert.equal((await app.reapWaitingHumanTimeout(0)).length, 0, "0 disables waiting_human timeout");
      const [keptFreshBefore] = await sql`SELECT status FROM jobs WHERE id = ${waitingFreshId}`;
      assert.equal(keptFreshBefore.status, "waiting_human");
      const humanTimedOut = await app.reapWaitingHumanTimeout(2);
      const humanTimedOutIds = new Set(humanTimedOut.map((row) => row.id));
      assert.equal(humanTimedOutIds.has(waitingStaleId), false, "human response latency cannot fail a Job");
      assert.equal(humanTimedOutIds.has(waitingFreshId), false, "fresh human event is kept");
      const [staleHuman] = await sql`SELECT status, error FROM jobs WHERE id = ${waitingStaleId}`;
      const [freshHuman] = await sql`SELECT status FROM jobs WHERE id = ${waitingFreshId}`;
      assert.equal(staleHuman.status, "waiting_human");
      assert.equal(staleHuman.error, null);
      assert.equal(freshHuman.status, "waiting_human");

      // The reconcile scan omits active Attempts and planned effects. They must
      // still block the timeout; an empty scan is not a settled Job.
      for (const active of [false, true]) {
        for (const effectStatus of ["planned", "effect_pending", "unknown"] as const) {
          const blockedId = await insertJob("waiting_human");
          await sql`INSERT INTO events(job_id,event_id,job_seq,type,payload_json,created_at)
            VALUES(${blockedId},${randomUUID()},1,'human',${sql.json({ reason: "effect blocker fixture" })},now()-interval '10 seconds')`;
          const attempt = await createAttempt(sql, blockedId, { agent_cli: "claude-code" });
          if (!active) {
            const { markAttemptInterrupted } = await import("../job-attempt/application.js");
            await markAttemptInterrupted(sql, blockedId, "inactive effect fixture");
          }
          const effectId = randomUUID();
          await sql`INSERT INTO job_attempt_effects(id,attempt_id,job_id,effect_id,effect_kind,status,replay_policy)
            VALUES(${effectId},${String(attempt.id)},${blockedId},'agent_run:fixture','agent_run',${effectStatus},'never')`;
          const beforeJob = [...await sql`SELECT * FROM jobs WHERE id=${blockedId}`];
          const beforeAttempt = [...await sql`SELECT * FROM job_attempts WHERE job_id=${blockedId}`];
          const beforeEffect = [...await sql`SELECT * FROM job_attempt_effects WHERE id=${effectId}`];
          for (let tick = 0; tick < 2; tick += 1) {
            const reaped = await app.reapWaitingHumanTimeout(2);
            assert.equal(reaped.some(row => row.id === blockedId), false, `${active}/${effectStatus}`);
            assert.deepEqual([...await sql`SELECT * FROM jobs WHERE id=${blockedId}`], beforeJob);
            assert.deepEqual([...await sql`SELECT * FROM job_attempts WHERE job_id=${blockedId}`], beforeAttempt);
            assert.deepEqual([...await sql`SELECT * FROM job_attempt_effects WHERE id=${effectId}`], beforeEffect);
          }
          // Explicit kernel/operator settlement, not the timeout, removes the blocker.
          await sql`UPDATE job_attempt_effects SET status='settled',settlement_json=${sql.json({ outcome: "not_applied", evidence: "isolated test fixture" })}
            WHERE id=${effectId}`;
          assert.equal((await app.reapWaitingHumanTimeout(2)).some(row => row.id === blockedId), false);
          assert.equal((await sql`SELECT status FROM jobs WHERE id=${blockedId}`)[0].status, "waiting_human");
        }
      }

      const resetClaimed = await insertJob("claimed");
      const resetProvision = await insertJob("provisioning");
      const safeRequeue = await insertJob("provisioning");
      await createAttempt(sql, safeRequeue, { agent_cli: "claude-code" });
      const reset = await app.reconcileProvisioning();
      assert.deepEqual(new Set(reset.requeued.map((row) => row.id)), new Set([safeRequeue]));
      assert.deepEqual(new Set(reset.orphaned.map((row) => row.id)), new Set([resetClaimed, resetProvision]));
      const [resetRow] = await sql`SELECT status, claimed_at, lease_expires_at FROM jobs WHERE id = ${resetClaimed}`;
      assert.deepEqual(
        { status: resetRow.status, claimed_at: resetRow.claimed_at, lease_expires_at: resetRow.lease_expires_at },
        { status: "orphan", claimed_at: null, lease_expires_at: null },
      );

      const bootRunningId = await insertJob("running");
      const bootOrphaned = await app.reconcileRunning();
      assert.equal(bootOrphaned.some((row) => row.id === bootRunningId), true);
      const [bootRow] = await sql`SELECT status, error FROM jobs WHERE id = ${bootRunningId}`;
      assert.deepEqual(
        { status: bootRow.status, error: bootRow.error },
        { status: "orphan", error: "调度器重启（执行中断）" },
      );

      const runtimeVersionId = randomUUID();
      const runtimeImageJob = await insertJob("running");
      await sql`
        UPDATE jobs SET agent_snapshot_json = ${sql.json({
          ...snapshot,
          runtime_image: { runtime_image_version_id: runtimeVersionId },
        } as never)}
        WHERE id = ${runtimeImageJob}`;
      const imageCancelled = await app.cancelJobsForRuntimeImageVersion(runtimeVersionId, "image revoked");
      assert.deepEqual(imageCancelled.map((row) => row.id), [runtimeImageJob]);
      const [imageRow] = await sql`SELECT status, error FROM jobs WHERE id = ${runtimeImageJob}`;
      assert.deepEqual({ status: imageRow.status, error: imageRow.error }, { status: "cancelled", error: "image revoked" });
      assert.deepEqual(await app.cancelJobsForRuntimeImageVersion(runtimeVersionId, "late revoke"), []);

      const cancelA = await insertJob("pending");
      const cancelB = await insertJob("running");
      const cancelled = await app.cancelJobsOnCanvas(canvasId, "bulk fixture cancel");
      const cancelledIds = new Set(cancelled.map((row) => row.id));
      assert.equal(cancelledIds.has(cancelA), true);
      assert.equal(cancelledIds.has(cancelB), true);
      const [cancelledRow] = await sql`SELECT status, error, lease_expires_at, heartbeat_at FROM jobs WHERE id = ${cancelB}`;
      assert.deepEqual(
        {
          status: cancelledRow.status,
          error: cancelledRow.error,
          lease_expires_at: cancelledRow.lease_expires_at,
          heartbeat_at: cancelledRow.heartbeat_at,
        },
        { status: "cancelled", error: "bulk fixture cancel", lease_expires_at: null, heartbeat_at: null },
      );
      assert.equal(await app.cancelJob(cancelA, "late cancel"), null, "cancelled Job is a no-op");
      assert.deepEqual(await app.cancelJobsOnCanvas(canvasId, "late bulk cancel"), [], "bulk cancel is a zero-row no-op");

      const insertRunning = async (imageKey: string | null, extra?: { payload?: Record<string, unknown> }) => {
        const id = randomUUID();
        jobIds.push(id);
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, started_at, lease_expires_at, agent_snapshot_json, payload_json)
          VALUES (
            ${id}, ${projectId}, ${canvasId}, 'audit', 'running',
            now() - interval '1000 seconds', now() + interval '60 seconds',
            ${sql.json({
              ...snapshot,
              ...(imageKey ? { runtime_image: { image_key: imageKey } } : {}),
            } as never)},
            ${sql.json((extra?.payload ?? {}) as never)}
          )`;
        return id;
      };

      const silentAudit = await insertRunning("deepsonar-audit");
      const chromeAuditTool = await insertRunning("deepsonar-chrome-audit");
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json, created_at)
        VALUES (
          ${chromeAuditTool}, ${randomUUID()}, 1, 'progress',
          ${sql.json({ message: "tool.call.started Bash" } as never)},
          now() - interval '1000 seconds'
        )`;
      const chromeFuzzInflight = await insertRunning("deepsonar-chrome-fuzz", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started" } },
      });
      const silentChromeNoTool = await insertRunning("deepsonar-chrome-audit");
      // #1306 评审 r4：延长等待需要可信时间。这条要证明「预算内仍在飞」，
      // 因此必须带新鲜可信 at；缺 at 的行不再享有延长（见后面 1000s 对照）。
      const longToolAudit = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: new Date(Date.now() - 5 * 60_000).toISOString() } },
      });
      // #1086/#1304：in-flight 豁免有上限，且信号自身超过预算即失效；把 started_at 推到 1h 预算之外。
      // #1306 评审：工具超时「原因归类」必须由可信标记时间证明，坏值/缺时间不能写成
      // 已确认的工具超时；这条有效租约的行虽然有可信但早已过预算的标记，仍然属于在飞。
      const hungToolAudit = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: new Date(Date.now() - 3900_000).toISOString() } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${hungToolAudit}`;
      // #1304 评审：历史脏数据里的 runtime_activity.at 可能是不可解析的值。它只能让
      // 这一行失去可信时间，绝不能让整批清理事务回滚。
      const dirtyAtAudit = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "not-a-timestamp" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${dirtyAtAudit}`;
      await createAttempt(sql, dirtyAtAudit, { agent_cli: "claude-code" });
      // 特殊时间值同样不能当作可信时间：infinity 恒过预算比较，now 每次重新解释。
      const infinityAtAudit = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "infinity" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${infinityAtAudit}`;
      await createAttempt(sql, infinityAtAudit, { agent_cli: "claude-code" });
      // 形似 ISO 但日历上不存在的值：能过正则，只有 pg_input_is_valid 会拒绝，
      // 是这条风险最直接的对照（数字/对象连正则都过不了）。
      const invalidDateAudit = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "2026-02-31T12:00:00Z" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${invalidDateAudit}`;
      await createAttempt(sql, invalidDateAudit, { agent_cli: "claude-code" });
      const relativeAtAudit = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "now" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${relativeAtAudit}`;
      await createAttempt(sql, relativeAtAudit, { agent_cli: "claude-code" });
      const independentAudit = await insertRunning("deepsonar-audit");
      // 普通停滞的对照行也要有 active Attempt，否则 reason 无处落库。
      await createAttempt(sql, independentAudit, { agent_cli: "claude-code" });
      // Reaper 通过 settleAttemptTerminal 收口：必须先有 active Attempt，否则 reason 无处落库。
      await createAttempt(sql, hungToolAudit, { agent_cli: "claude-code" });
      // 评审 P1：stall_sec=0 是明确关闭；Chrome/Hub floor 不得把它重新打开。
      const disabledChrome = await insertRunning("deepsonar-chrome-audit");
      await sql`UPDATE jobs SET started_at = now() - interval '6000 seconds',
          agent_snapshot_json = agent_snapshot_json || ${sql.json({ runtime_knobs: { stall_sec: 0 } } as never)}
        WHERE id = ${disabledChrome}`;

      const stalled = await app.reapStalledExecution(900);
      const stalledIds = new Set(stalled.map((row) => row.id));
      assert.equal(stalledIds.has(silentAudit), true, "silent non-chrome job is reaped after 900s");
      assert.equal(stalledIds.has(chromeAuditTool), false, "#1304 事件侧 started 不再作为 in-flight 证据，仅由 chrome floor 保留");
      assert.equal(stalledIds.has(chromeFuzzInflight), false, "chrome-fuzz with in-flight tool + live lease is kept");
      assert.equal(stalledIds.has(silentChromeNoTool), false, "chrome-audit uses the 5400s stall floor");
      assert.equal(stalledIds.has(longToolAudit), false, "non-chrome in-flight tool + live lease is kept");
      assert.equal(stalledIds.has(hungToolAudit), true, "an in-flight tool beyond its 1h budget is reaped");
      // 脏 at 值：不抛错，退回 started_at 判定，同期独立任务照常收口。
      assert.equal(stalledIds.has(independentAudit), true,
        "脏 runtime_activity.at 不得让整批清理事务回滚（独立应收口任务必须被收口）");
      // 有工具信号但时间不可信：仍然属于「工具有始无终」，必须记成工具超时，
      // 不能和真的没有产出的 Job 混成一个原因（#1304 follow-up）。
      const oddAtReasons = await sql`SELECT a.outcome_json->>'reason' AS reason, count(*)::int AS count
        FROM jobs JOIN job_attempts a ON a.job_id = jobs.id
        WHERE jobs.id IN (${dirtyAtAudit}, ${infinityAtAudit}, ${invalidDateAudit}, ${relativeAtAudit})
          AND a.status = 'failed'
        GROUP BY 1`;
      // #1306 评审：能否确认是工具超时要求「可信标记时间」；这四条 bad marker
      // （not-a-timestamp / infinity / 日历不存在 / now）都不延长等待，也不写成工具超时。
      assert.deepEqual(oddAtReasons.map((row) => [row.reason, Number(row.count)]),
        [["reaper_stall", 4]],
        "坏标记（脏值/特殊值）必须落到普通停滞原因，不写成已确认的工具超时");
      // 评审要求：租约过期/为空但留下旧信号的 Job 必须由普通停滞兜底，不能因为
      // 「有工具标记」就永远没人清理；同时它不算已确认的工具超时。
      const expiredLeaseSignal = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "2026-01-01T00:00:00.000Z" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds',
          lease_expires_at = now() - interval '10 seconds' WHERE id = ${expiredLeaseSignal}`;
      await createAttempt(sql, expiredLeaseSignal, { agent_cli: "claude-code" });
      const leaseGone = await app.reapStalledExecution(900);
      assert.equal(new Set(leaseGone.map((row) => row.id)).has(expiredLeaseSignal), true,
        "租约失效但留下旧工具信号的 Job 仍必须被普通停滞清理");
      const [leaseGoneAttempt] = await sql`SELECT outcome_json->>'reason' AS reason
        FROM job_attempts WHERE job_id = ${expiredLeaseSignal} ORDER BY attempt_no DESC LIMIT 1`;
      assert.equal(leaseGoneAttempt.reason, "reaper_stall",
        "没有有效租约时不得把旧信号记成已确认的工具超时");
      // 评审反例：有效租约 + 已静默 1000s + 标记时间是 2 小时前。旧标记不是「工具在飞」，
      // 不能把等待延长到 3600s；按主线 900s 阈值走普通停滞收口。
      const staleMarkerLiveLease = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "2026-01-01T00:00:00.000Z" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '1000 seconds' WHERE id = ${staleMarkerLiveLease}`;
      await createAttempt(sql, staleMarkerLiveLease, { agent_cli: "claude-code" });
      const staleReaped = await app.reapStalledExecution(900);
      assert.equal(new Set(staleReaped.map((row) => row.id)).has(staleMarkerLiveLease), true,
        "旧标记不得让有效租约的行多等 in-flight 预算");
      const [staleMarkerAttempt] = await sql`SELECT outcome_json->>'reason' AS reason
        FROM job_attempts WHERE job_id = ${staleMarkerLiveLease} ORDER BY attempt_no DESC LIMIT 1`;
      assert.equal(staleMarkerAttempt.reason, "reaper_stall",
        "失效标记不得写成已确认的工具超时");
      // 评审 r4/1000s 静默 + 坏值/缺失时间：三条都不能「延长等待」也已经不能冒充
      // 「已确认工具超时」；必须在 900s 普通阈值上被普通停滞收口。
      const badNowMarker = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "now" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '1000 seconds' WHERE id = ${badNowMarker}`;
      await createAttempt(sql, badNowMarker, { agent_cli: "claude-code" });
      const missingTimeMarker = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '1000 seconds' WHERE id = ${missingTimeMarker}`;
      await createAttempt(sql, missingTimeMarker, { agent_cli: "claude-code" });
      const bad1000Reaped = await app.reapStalledExecution(900);
      const bad1000Ids = new Set(bad1000Reaped.map((row) => row.id));
      assert.ok(bad1000Ids.has(badNowMarker) && bad1000Ids.has(missingTimeMarker),
        "1000s 静默 + 坏值/缺失时间必须按普通阈值收口，不能多等预算");
      for (const jobId of [badNowMarker, missingTimeMarker]) {
        const [attempt] = await sql`SELECT outcome_json->>'reason' AS reason
          FROM job_attempts WHERE job_id = ${jobId} ORDER BY attempt_no DESC LIMIT 1`;
        assert.equal(attempt.reason, "reaper_stall",
          "超过工具预算的坏值/缺失时间也不得被写成已确认的工具超时");
      }
      // 评审 r6：标记刚写入（at≈now）但 Job 已沉默 1000s，说明工具刚启动而任务暂无产出；
      // 不能把它立刻记成「已确认工具超时」，也不该在 900s 就收口。
      // 评审 r8：静默必须**超过** 3600 秒工具预算，否则拿掉「标记自身时钟」条件这条用例也会通过。
      // 标记仍写成刚写入（接近当下），于是只有 trustedMarkerAt + inflightBudget > now() 能解释「继续等待」。
      const freshMarkerOldSilence = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: new Date().toISOString() } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${freshMarkerOldSilence}`;
      await createAttempt(sql, freshMarkerOldSilence, { agent_cli: "claude-code" });
      const freshReaped = await app.reapStalledExecution(900);
      assert.equal(new Set(freshReaped.map((row) => row.id)).has(freshMarkerOldSilence), false,
        "标记时钟仍在预算内（尽管最后一次活动已超预算）时必须继续等待，不能记成工具超时");
      const [freshAttempt] = await sql`SELECT status FROM job_attempts WHERE job_id = ${freshMarkerOldSilence}
        ORDER BY attempt_no DESC LIMIT 1`;
      assert.equal(freshAttempt.status, "active", "该行必须仍未被收口，证明确实是标记自身时钟在决定");
      const [freshRow] = await sql`SELECT status FROM jobs WHERE id = ${freshMarkerOldSilence}`;
      assert.equal(freshRow.status, "running", "标记新鲜时不得被普通停滞或工具超时收口");
      // 结构化坏值（数字而不是时间字符串）：只影响该行判定，不得抛错拖垮整批清理。
      const structuredBadAt = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: 12345 } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${structuredBadAt}`;
      await createAttempt(sql, structuredBadAt, { agent_cli: "claude-code" });
      const structuredReaped = await app.reapStalledExecution(900);
      assert.equal(new Set(structuredReaped.map((row) => row.id)).has(structuredBadAt), true,
        "坏时间值不得让整批清理失败，也不得挡住宿主行收口");
      const [structuredAttempt] = await sql`SELECT outcome_json->>'reason' AS reason
        FROM job_attempts WHERE job_id = ${structuredBadAt} ORDER BY attempt_no DESC LIMIT 1`;
      assert.equal(structuredAttempt.reason, "reaper_stall",
        "结构化坏值只能落普通停滞，不能冒充已确认工具超时");
      // 评审 r5：标记必须可归属本次执行。启动前的旧标记与未来时间都不能证明本次工具在跑，
      // 也不得阻止普通清理，更不能写成「已确认工具超时」。
      const preStartMarker = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: "2026-01-01T00:00:00.000Z" } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${preStartMarker}`;
      await createAttempt(sql, preStartMarker, { agent_cli: "claude-code" });
      const futureMarker = await insertRunning("deepsonar-audit", {
        payload: { runtime_activity: { inflight_tool: "Bash", phase: "started", at: new Date(Date.now() + 3600_000).toISOString() } },
      });
      await sql`UPDATE jobs SET started_at = now() - interval '4000 seconds' WHERE id = ${futureMarker}`;
      await createAttempt(sql, futureMarker, { agent_cli: "claude-code" });
      const unattributable = await app.reapStalledExecution(900);
      const unattributableIds = new Set(unattributable.map((row) => row.id));
      assert.ok(unattributableIds.has(preStartMarker) && unattributableIds.has(futureMarker),
        "启动前 / 未来时间的标记必须按普通停滞收口，不能挡住清理");
      for (const jobId of [preStartMarker, futureMarker]) {
        const [attempt] = await sql`SELECT outcome_json->>'reason' AS reason
          FROM job_attempts WHERE job_id = ${jobId} ORDER BY attempt_no DESC LIMIT 1`;
        assert.equal(attempt.reason, "reaper_stall",
          "不可归属本次执行的标记不得写成已确认的工具超时");
      }
      const [hungRow] = await sql`SELECT status, error FROM jobs WHERE id = ${hungToolAudit}`;
      assert.equal(hungRow.status, "failed");
      // 工具超时与普通停滞必须是两个可区分的原因：这条有信号，落工具超时。
      assert.match(String(hungRow.error), /in-flight tool 超出预算/);
      assert.match(String(hungRow.error), /tool=Bash/);
      const [hungAttempt] = await sql`SELECT status, outcome_json->>'reason' AS reason
        FROM job_attempts WHERE job_id = ${hungToolAudit} ORDER BY attempt_no DESC LIMIT 1`;
      assert.deepEqual({ status: hungAttempt.status, reason: hungAttempt.reason },
        { status: "failed", reason: "reaper_inflight_tool_stalled" });
      // 真的没有工具信号的 Job 才是普通停滞。
      const [independentAttempt] = await sql`SELECT outcome_json->>'reason' AS reason
        FROM job_attempts WHERE job_id = ${independentAudit} ORDER BY attempt_no DESC LIMIT 1`;
      assert.equal(independentAttempt.reason, "reaper_stall",
        "没有任何工具信号的 Job 才能记成普通停滞");

      assert.equal(stalledIds.has(disabledChrome), false,
        "runtime_knobs.stall_sec=0 的 chrome Job 保持关闭，不被 per-image floor 重新启用");
      assert.deepEqual(await app.reapStalledExecution(0), [], "平台 stall=0 同样关闭 watchdog");

      const [silentRow] = await sql`SELECT status, error FROM jobs WHERE id = ${silentAudit}`;
      assert.equal(silentRow.status, "failed");
      assert.equal(silentRow.error, "产出停滞（Reaper 判定）");

      const priorErrorStall = await insertRunning("deepsonar-audit");
      await sql`UPDATE jobs SET error = '先前错误' WHERE id = ${priorErrorStall}`;
      await createAttempt(sql, priorErrorStall, { agent_cli: "claude-code" });
      const priorErrorReaped = await app.reapStalledExecution(900);
      assert.ok(priorErrorReaped.some((row) => row.id === priorErrorStall));
      const [priorErrorRow] = await sql`SELECT status, error FROM jobs WHERE id = ${priorErrorStall}`;
      assert.equal(priorErrorRow.status, "failed");
      assert.equal(priorErrorRow.error, "先前错误\n产出停滞（Reaper 判定）");

      const { expireDanglingHumanNodes } = await import("../canvas/human-node-expire.js");
      // cancelJobsOnCanvas 会收走 waitingFreshId；live 请求必须绑一条仍为 waiting_human 的 Job。
      const liveWaitingJob = await insertJob("waiting_human");
      const deadJob = waitingStaleId;
      const liveFindingId = randomUUID();
      const deadFindingId = randomUUID();
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, verify_status)
        VALUES
          (${liveFindingId}, ${projectId}, ${liveWaitingJob}, ${`live-${liveFindingId}`}, '仍需人', 'high', 'needs_human'),
          (${deadFindingId}, ${projectId}, ${deadJob}, ${`dead-${deadFindingId}`}, '已自动收口', 'high', 'inconclusive')`;
      const liveRequestId = randomUUID();
      const deadRequestId = randomUUID();
      const liveBlockerId = randomUUID();
      const deadBlockerId = randomUUID();
      const commentId = randomUUID();
      const danglingId = randomUUID();
      const ignoredId = randomUUID();
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, status, body_json)
        VALUES
          (${liveRequestId}, ${canvasId}, ${liveWaitingJob}, 'human', '仍在等人', 'open', ${sql.json({ reason: "需要授权" } as never)}),
          (${deadRequestId}, ${canvasId}, ${deadJob}, 'human', 'Job 已失败', 'open', ${sql.json({ reason: "需要授权" } as never)}),
          (${liveBlockerId}, ${canvasId}, null, 'human', '验证阻塞', 'open', ${sql.json({ kind: "verification_blocker", finding_id: liveFindingId } as never)}),
          (${deadBlockerId}, ${canvasId}, null, 'human', '预算 blocker', 'open', ${sql.json({ kind: "verification_blocker", finding_id: deadFindingId } as never)}),
          (${commentId}, ${canvasId}, null, 'human', '评论投影', 'open', ${sql.json({ kind: "finding_comment", finding_id: liveFindingId } as never)}),
          (${danglingId}, ${canvasId}, null, 'human', '脱钩垃圾', 'open', ${sql.json({ reason: "环境说明" } as never)}),
          (${ignoredId}, ${canvasId}, ${deadJob}, 'human', '人已忽略', 'ignored', ${sql.json({ resolution: "ignored" } as never)})`;
      const expiredCount = await sql.begin(async (txRaw) => {
        const tx = txRaw as unknown as typeof sql;
        return expireDanglingHumanNodes(tx, canvasId);
      });
      assert.equal(expiredCount, 3);
      const statuses = Object.fromEntries(
        (await sql`
          SELECT id, status, body_json->>'expired_reason' AS expired_reason
          FROM canvas_nodes
          WHERE id = ANY(${[liveRequestId, deadRequestId, liveBlockerId, deadBlockerId, commentId, danglingId, ignoredId]})
        `).map((row) => [String(row.id), { status: String(row.status), reason: row.expired_reason ? String(row.expired_reason) : null }]),
      );
      assert.deepEqual(statuses[liveRequestId], { status: "open", reason: null });
      assert.deepEqual(statuses[deadRequestId], { status: "expired", reason: "job_not_waiting_human" });
      assert.deepEqual(statuses[liveBlockerId], { status: "open", reason: null });
      assert.deepEqual(statuses[deadBlockerId], { status: "expired", reason: "finding_not_needs_human" });
      assert.deepEqual(statuses[commentId], { status: "open", reason: null });
      assert.deepEqual(statuses[danglingId], { status: "expired", reason: "dangling_human_node" });
      assert.deepEqual(statuses[ignoredId], { status: "ignored", reason: null });
      const [liveFinding] = await sql`SELECT verify_status FROM findings WHERE id = ${liveFindingId}`;
      assert.equal(liveFinding.verify_status, "needs_human");

      // #1508：单行被并发事务持锁时，Reaper 必须跳过被锁行并立即收口其他已到期 Job，绝不整批阻塞/回滚。
      const lockedTimeoutId = await insertJob("running");
      const unlockedTimeoutId = await insertJob("running");
      await sql`
        UPDATE jobs
           SET started_at = now() - interval '20 seconds', timeout_sec = 1
         WHERE id = ANY(${[lockedTimeoutId, unlockedTimeoutId]}::uuid[])`;
      await createAttempt(sql, lockedTimeoutId, { agent_cli: "claude-code" });
      await createAttempt(sql, unlockedTimeoutId, { agent_cli: "claude-code" });

      let releaseRowLock!: () => void;
      let lockTxDone!: Promise<unknown>;
      const rowLockHeld = new Promise<void>((resolve) => {
        lockTxDone = sql.begin(async (lockTxRaw) => {
          const lockTx = lockTxRaw as unknown as typeof sql;
          await lockTx`SELECT id FROM jobs WHERE id = ${lockedTimeoutId} FOR UPDATE`;
          resolve();
          await new Promise<void>((done) => { releaseRowLock = done; });
        });
      });
      await rowLockHeld;
      try {
        const reapedWhileLocked = await app.reapExecutionTimeout();
        const reapedWhileLockedIds = new Set(reapedWhileLocked.map((row) => String(row.id)));
        assert.equal(reapedWhileLockedIds.has(unlockedTimeoutId), true,
          "未锁定的到期 Job 必须在持锁并发下立即收口");
        assert.equal(reapedWhileLockedIds.has(lockedTimeoutId), false,
          "被并发事务持锁的 Job 必须被 SKIP LOCKED 跳过而非拖死整批");
      } finally {
        releaseRowLock();
        await lockTxDone;
      }
      // 释放锁后下一轮立刻收口原本被锁的 Job。
      const reapedAfterUnlock = await app.reapExecutionTimeout();
      assert.equal(reapedAfterUnlock.some((row) => String(row.id) === lockedTimeoutId), true,
        "释放行锁后下一轮必须立即收口该到期 Job");

      // #1508：租约孤儿扫描同样在单行持锁下跳过被锁 Job，立即收口未锁定的过期租约 Job。
      const lockedLeaseId = await insertJob("running");
      const unlockedLeaseId = await insertJob("running");
      await sql`
        UPDATE jobs
           SET lease_expires_at = now() - interval '20 seconds',
               heartbeat_at = now() - interval '30 seconds'
         WHERE id = ANY(${[lockedLeaseId, unlockedLeaseId]}::uuid[])`;
      await createAttempt(sql, lockedLeaseId, { agent_cli: "claude-code" });
      await createAttempt(sql, unlockedLeaseId, { agent_cli: "claude-code" });
      let releaseLeaseLock!: () => void;
      let leaseLockTxDone!: Promise<unknown>;
      const leaseLockHeld = new Promise<void>((resolve) => {
        leaseLockTxDone = sql.begin(async (lockTxRaw) => {
          const lockTx = lockTxRaw as unknown as typeof sql;
          await lockTx`SELECT id FROM jobs WHERE id = ${lockedLeaseId} FOR UPDATE`;
          resolve();
          await new Promise<void>((done) => { releaseLeaseLock = done; });
        });
      });
      await leaseLockHeld;
      try {
        const reapedLeaseWhileLocked = await app.reapLeaseOrphans();
        const reapedLeaseIds = new Set(reapedLeaseWhileLocked.map((row) => String(row.id)));
        assert.equal(reapedLeaseIds.has(unlockedLeaseId), true,
          "租约扫描必须在单行持锁并发下立即收口未锁定的过期租约 Job");
        assert.equal(reapedLeaseIds.has(lockedLeaseId), false,
          "租约扫描必须跳过持锁 Job 行而非整批阻塞");
      } finally {
        releaseLeaseLock();
        await leaseLockTxDone;
      }
      const reapedLeaseAfterUnlock = await app.reapLeaseOrphans();
      assert.equal(reapedLeaseAfterUnlock.some((row) => String(row.id) === lockedLeaseId), true,
        "释放租约行锁后下一轮必须立即收口该孤儿 Job");

      // #1508：若持锁的是收尾 Attempt 行（而非 Job 行），批次 savepoint 隔离必须让健康同伴仍能提交，
      // 不会因为单个被锁 Attempt 反复整批回滚健康 Job。
      const attemptLockedJobId = await insertJob("running");
      const healthySiblingJobId = await insertJob("running");
      await sql`
        UPDATE jobs
           SET started_at = now() - interval '20 seconds', timeout_sec = 1
         WHERE id = ANY(${[attemptLockedJobId, healthySiblingJobId]}::uuid[])`;
      const lockedAttemptRow = await createAttempt(sql, attemptLockedJobId, { agent_cli: "claude-code" });
      const lockedAttemptId = String(lockedAttemptRow.id);
      await createAttempt(sql, healthySiblingJobId, { agent_cli: "claude-code" });
      const shortLockApp = createSqlJobLifecycleApplication(sql, { reaperLockTimeoutMs: 250 });

      let releaseAttemptLock!: () => void;
      let attemptLockTxDone!: Promise<unknown>;
      const attemptLockHeld = new Promise<void>((resolve) => {
        attemptLockTxDone = sql.begin(async (lockTxRaw) => {
          const lockTx = lockTxRaw as unknown as typeof sql;
          await lockTx`SELECT id FROM job_attempts WHERE id = ${lockedAttemptId} FOR UPDATE`;
          resolve();
          await new Promise<void>((done) => { releaseAttemptLock = done; });
        });
      });
      await attemptLockHeld;
      try {
        const isolated = await shortLockApp.reapExecutionTimeout();
        const isolatedIds = new Set(isolated.map((row) => String(row.id)));
        assert.equal(isolatedIds.has(healthySiblingJobId), true,
          "单行 Attempt 锁超时不得回滚同批健康 Job");
        assert.equal(isolatedIds.has(attemptLockedJobId), false,
          "Attempt 被持锁的 Job 本轮应回滚到 savepoint 保持 running");
        const [stillRunning] = await sql`SELECT status FROM jobs WHERE id = ${attemptLockedJobId}`;
        const [healthyTimedOut] = await sql`SELECT status FROM jobs WHERE id = ${healthySiblingJobId}`;
        assert.equal(stillRunning.status, "running");
        assert.equal(healthyTimedOut.status, "timeout");
      } finally {
        releaseAttemptLock();
        await attemptLockTxDone;
      }
      const attemptRecovered = await shortLockApp.reapExecutionTimeout();
      assert.equal(attemptRecovered.some((row) => String(row.id) === attemptLockedJobId), true,
        "Attempt 锁释放后下一轮必须正常收口该 Job");

      // #1508：权威 Attempt 级 mark_job_done（persisted_deferred）核验 + A/B 轮次隔离 + 无效回执负例。
      const insertAuthoritativeReceipt = async (
        targetJobId: string,
        targetAttemptId: string,
        seq: number,
        overrides: { eventId?: string; withDedup?: boolean; result?: Record<string, unknown> | null } = {},
      ) => {
        const key = randomUUID();
        const eventId = overrides.eventId ?? completionReceiptId(targetJobId, key);
        if (overrides.withDedup !== false) {
          await sql`INSERT INTO event_dedup (event_id, job_id) VALUES (${eventId}, ${targetJobId})`;
        }
        const payload: Record<string, unknown> = {
          v: 1,
          operation: "mark_job_done",
          status: "persisted_deferred",
          idempotency_key: key,
          proposal_revision: 0,
          attempt_id: targetAttemptId,
          ...(overrides.result === null ? {} : {
            result: overrides.result ?? {
              statusCode: 200,
              body: {
                accepted: true,
                operation: "mark_job_done",
                receipt_ref: eventId,
                receipt_status: "persisted_deferred",
                proposal_revision: 0,
              },
            },
          }),
        };
        await sql`
          INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
          VALUES (${targetJobId}, ${targetAttemptId}, ${eventId}, ${seq}, 'control_receipt', ${sql.json(payload as never)})`;
        return { key, eventId };
      };

      // 用例 1：当前 active Attempt 有权威未结算回执 → 保持 orphan 与 unknown 效果，显式补标。
      const deferredReconcileId = await insertJob("running");
      const deferredAttempt = await createAttempt(sql, deferredReconcileId, { agent_cli: "claude-code" });
      const deferredAttemptId = String(deferredAttempt.id);
      await beginEffect(sql, deferredAttemptId, { effectId: "agent-run-1508", kind: "agent_run", replayPolicy: "never" });
      await beginEffect(sql, deferredAttemptId, { effectId: "gw-req-1508", kind: "gateway_model_request", replayPolicy: "never" });
      const { eventId: deferredReceiptId } = await insertAuthoritativeReceipt(deferredReconcileId, deferredAttemptId, 1);

      // 用例 2：A/B 轮次隔离——旧 Attempt A 有有效回执，新 active Attempt B 未提交完成 → B 不得被补标。
      const crossAttemptJobId = await insertJob("running");
      const attemptA = await createAttempt(sql, crossAttemptJobId, { agent_cli: "claude-code" });
      const attemptAId = String(attemptA.id);
      await insertAuthoritativeReceipt(crossAttemptJobId, attemptAId, 1);
      await sql`UPDATE job_attempts SET status = 'interrupted', phase = 'interrupted' WHERE id = ${attemptAId}`;
      const attemptB = await createAttempt(sql, crossAttemptJobId, { agent_cli: "claude-code" });
      const attemptBId = String(attemptB.id);

      // 用例 3：无效回执负例（缺少接受结果 / 非确定性 event_id）→ 不得补标。
      const invalidReceiptJobId = await insertJob("running");
      const invalidAttempt = await createAttempt(sql, invalidReceiptJobId, { agent_cli: "claude-code" });
      const invalidAttemptId = String(invalidAttempt.id);
      await insertAuthoritativeReceipt(invalidReceiptJobId, invalidAttemptId, 1, { result: null });
      await insertAuthoritativeReceipt(invalidReceiptJobId, invalidAttemptId, 2, { eventId: randomUUID() });

      // 用例 4：同一 Attempt 已有对应 done 事件 → 已结算，不得再标「结算未完成」。
      const settledDoneJobId = await insertJob("running");
      const settledAttempt = await createAttempt(sql, settledDoneJobId, { agent_cli: "claude-code" });
      const settledAttemptId = String(settledAttempt.id);
      const { key: settledKey } = await insertAuthoritativeReceipt(settledDoneJobId, settledAttemptId, 1);
      const settledDoneEventId = completionDoneEventId(settledDoneJobId, settledKey);
      await sql`INSERT INTO event_dedup (event_id, job_id) VALUES (${settledDoneEventId}, ${settledDoneJobId})`;
      await sql`
        INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
        VALUES (${settledDoneJobId}, ${settledAttemptId}, ${settledDoneEventId}, 2, 'done', ${sql.json({ summary: "settled" } as never)})`;

      // 用例 5：普通 running Job（无完成回执）→ 保持原错误文案与 outcome。
      const plainReconcileId = await insertJob("running");
      await createAttempt(sql, plainReconcileId, { agent_cli: "claude-code" });

      const reconciled = await app.reconcileRunning();
      for (const id of [deferredReconcileId, crossAttemptJobId, invalidReceiptJobId, settledDoneJobId, plainReconcileId]) {
        assert.equal(reconciled.some((row) => String(row.id) === id), true);
      }

      const [deferredJobRow] = await sql`SELECT status, error FROM jobs WHERE id = ${deferredReconcileId}`;
      assert.equal(deferredJobRow.status, "orphan", "persisted_deferred 不得被 boot reconcile 伪造成 succeeded");
      assert.match(String(deferredJobRow.error), /完成回执已接受但结算未完成/);
      assert.match(String(deferredJobRow.error), new RegExp(deferredReceiptId));

      const [deferredAttemptRow] = await sql`SELECT status, outcome_json FROM job_attempts WHERE id = ${deferredAttemptId}`;
      assert.equal(deferredAttemptRow.status, "orphan");
      assert.equal((deferredAttemptRow.outcome_json as Record<string, unknown>).completion_receipt_accepted, true);
      assert.equal((deferredAttemptRow.outcome_json as Record<string, unknown>).completion_settlement_status, "unsettled");
      assert.equal((deferredAttemptRow.outcome_json as Record<string, unknown>).accepted_completion_receipt_ref, deferredReceiptId);

      const deferredEffects = await sql`SELECT effect_kind, status FROM job_attempt_effects WHERE attempt_id = ${deferredAttemptId} ORDER BY effect_kind`;
      assert.deepEqual(
        deferredEffects.map((row) => ({ kind: row.effect_kind, status: row.status })),
        [
          { kind: "agent_run", status: "unknown" },
          { kind: "gateway_model_request", status: "unknown" },
        ],
        "未结算的外部效果必须保持 unknown，不得因 persisted_deferred 跳过未知效果保护",
      );

      for (const [label, targetJobId, targetAttemptId] of [
        ["cross-attempt B", crossAttemptJobId, attemptBId],
        ["invalid receipt", invalidReceiptJobId, invalidAttemptId],
        ["settled done", settledDoneJobId, settledAttemptId],
      ] as const) {
        const [jobRow] = await sql`SELECT status, error FROM jobs WHERE id = ${targetJobId}`;
        assert.equal(jobRow.status, "orphan", `${label} must be orphan`);
        assert.equal(jobRow.error, "调度器重启（执行中断）", `${label} must not be annotated as unsettled accepted completion`);
        const [attemptRow] = await sql`SELECT outcome_json FROM job_attempts WHERE id = ${targetAttemptId}`;
        assert.equal((attemptRow.outcome_json as Record<string, unknown>).completion_receipt_accepted, undefined, `${label} outcome must not set completion_receipt_accepted`);
      }

      const [plainJobRow] = await sql`SELECT status, error FROM jobs WHERE id = ${plainReconcileId}`;
      assert.equal(plainJobRow.status, "orphan");
      assert.equal(plainJobRow.error, "调度器重启（执行中断）");

      // 用例 6（#1508 评审 P1）：提交终态后、排空前重启 + 第一次收尾事务失败后仍能从持久凭证收口，且绝不重放未知外部效果。
      const { listPendingTerminalCloseouts } = await import("./reaper-closeout.js");
      const { defaultConvergeTerminalJob, reapOnce } = await import("../../reaper.js");
      const closeoutJobId = await insertJob("running");
      const closeoutAttempt = await createAttempt(sql, closeoutJobId, { agent_cli: "claude-code" });
      await beginEffect(sql, String(closeoutAttempt.id), { effectId: "gw-unknown-closeout-1508", kind: "gateway_model_request", replayPolicy: "never" });
      await sql`UPDATE jobs SET started_at = now() - interval '2 hours', timeout_sec = 60, lease_expires_at = now() + interval '1 hour' WHERE id = ${closeoutJobId}`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, job_id, title, status, body_json)
        VALUES (${canvasId}, 'job', ${closeoutJobId}, 'closeout-fixture', 'running', ${sql.json({})})`;

      // 仅执行终态提交（不触发内存排空），模拟提交终态后、收尾前调度器重启。
      const reapedCloseout = await app.reapExecutionTimeout();
      const closeoutRow = reapedCloseout.find((row) => String(row.id) === closeoutJobId);
      assert.ok(closeoutRow, "expired job must be reaped to timeout");
      const pendingBeforeDrain = await listPendingTerminalCloseouts(sql);
      const pendingRecord = pendingBeforeDrain.find((item) => item.jobId === closeoutJobId);
      assert.ok(pendingRecord, "pending terminal closeout receipt must be persisted atomically with timeout status");
      assert.equal(pendingRecord.terminalStatus, "timeout");
      assert.equal(pendingRecord.terminalAt, String(closeoutRow.terminal_at));

      // 模拟重启后首次收尾事务失败：凭据不被删除、画布节点仍未收口。
      const failedCloseoutTick = await reapOnce(null, null, {
        pumpCompletionRecoveries: async () => ({ cursor: null, scanned: 0, woken: 0, failed: 0, stoppedJobs: [] }),
        stopPlatformBlockedHubs: async () => ({ stoppedJobs: [], nextJobId: null }),
        destroySandbox: async () => {},
        cleanupSharedAssets: async () => {},
        releaseOrphanSandboxLeases: async () => 0,
        reapExpiredDeviceLeases: async () => 0,
        reapExpiredHumanNodes: async () => 0,
        convergeTerminalJob: async () => {
          throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        },
      });
      assert.ok(failedCloseoutTick.failedSteps.some((step) => step.step === "post_reap_closeout"));
      assert.ok((await listPendingTerminalCloseouts(sql)).some((item) => item.jobId === closeoutJobId),
        "failed convergence must leave durable pending closeout intact for retry");

      // 下一次收尾使用真实数据库收敛事务：画布节点标 failed、持久待收尾凭证清除、未知外部效果保持 unknown 不重放。
      await defaultConvergeTerminalJob(
        { id: pendingRecord.jobId, sandbox_id: pendingRecord.sandboxId, terminal_at: pendingRecord.terminalAt },
        pendingRecord.terminalStatus,
        pendingRecord.isPlatformStop,
        pendingRecord.reason,
      );
      const [closedNode] = await sql`SELECT status FROM canvas_nodes WHERE canvas_id = ${canvasId} AND job_id = ${closeoutJobId}`;
      assert.equal(closedNode?.status, "failed", "persisted closeout recovery must advance canvas_nodes to failed");
      assert.equal((await listPendingTerminalCloseouts(sql)).some((item) => item.jobId === closeoutJobId), false,
        "completed closeout receipt must remove job from pending closeouts");
      const [unknownEffect] = await sql`SELECT status FROM job_attempt_effects WHERE attempt_id = ${String(closeoutAttempt.id)} AND effect_id = 'gw-unknown-closeout-1508'`;
      assert.equal(unknownEffect?.status, "unknown", "closeout recovery must never replay or clear unknown external effects");

      // 用例 7（#1508 竞态回归）：带有未关闭 completion_recovery 的超时 Job 不得被 reapExecutionTimeout 抢先标成 timeout。
      const guardedRecoveryJobId = await insertJob("running");
      const guardedAttempt = await createAttempt(sql, guardedRecoveryJobId, { agent_cli: "claude-code" });
      await sql`UPDATE jobs SET started_at = now() - interval '2 hours', timeout_sec = 60, lease_expires_at = now() + interval '1 hour' WHERE id = ${guardedRecoveryJobId}`;
      await sql`
        INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
        VALUES (
          ${guardedRecoveryJobId},
          ${String(guardedAttempt.id)},
          ${randomUUID()},
          1,
          'control_receipt',
          ${sql.json({ v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state", status: "needed", target_job_id: guardedRecoveryJobId, target_attempt_id: String(guardedAttempt.id) } as never)}
        )`;
      const skippedByTimeout = await app.reapExecutionTimeout();
      assert.equal(skippedByTimeout.some((row) => String(row.id) === guardedRecoveryJobId), false,
        "reapExecutionTimeout must not preempt an open completion_recovery execution");
      const [guardedJobRow] = await sql`SELECT status FROM jobs WHERE id = ${guardedRecoveryJobId}`;
      assert.equal(guardedJobRow?.status, "running");

      // #1950 用例 1：已完成 finalize 的 hub_reason Job 不会被任何 Reaper 误判为 orphan/timeout/stalled。
      const { finalizeJob } = await import("../../core.js");
      const insertHubRunningJob = async (expiredLease: boolean) => {
        const id = randomUUID();
        jobIds.push(id);
        await sql`
          INSERT INTO jobs (
            id, project_id, canvas_id, type, status,
            started_at, timeout_sec, lease_expires_at, heartbeat_at, agent_snapshot_json
          ) VALUES (
            ${id}, ${projectId}, ${canvasId}, 'hub_reason', 'running',
            now() - interval '60 seconds', 3600,
            ${expiredLease ? sql`now() - interval '10 seconds'` : sql`now() + interval '60 seconds'`},
            ${expiredLease ? sql`now() - interval '20 seconds'` : sql`now()`},
            ${sql.json(snapshot as never)}
          )`;
        const attempt = await createAttempt(sql, id, { agent_cli: "claude-code" });
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, job_id, title, status, body_json)
          VALUES (${canvasId}, 'job', ${id}, 'hub-1950-fixture', 'running', ${sql.json({})})`;
        return { id, attemptId: String(attempt.id) };
      };

      const hubDone = await insertHubRunningJob(false);
      await sql`
        INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
        VALUES
          (${hubDone.id}, ${hubDone.attemptId}, ${randomUUID()}, 1, 'done', ${sql.json({ summary: "hub done" } as never)}),
          (${hubDone.id}, ${hubDone.attemptId}, ${randomUUID()}, 2, 'hub_decision', ${sql.json({ decision: "continue" } as never)})`;
      const finalizedHub = await sql.begin(async (txRaw) =>
        finalizeJob(txRaw as unknown as Parameters<typeof finalizeJob>[0], hubDone.id, "succeeded", { summary: "hub done" }),
      );
      assert.equal(finalizedHub, true, "hub_reason job must finalize to succeeded");

      const [hubJobAfterFinalize] = await sql`
        SELECT status, lease_expires_at, heartbeat_at FROM jobs WHERE id = ${hubDone.id}`;
      assert.equal(hubJobAfterFinalize?.status, "succeeded");
      assert.equal(hubJobAfterFinalize?.lease_expires_at, null, "finalizeJob must clear lease_expires_at");
      assert.equal(hubJobAfterFinalize?.heartbeat_at, null, "finalizeJob must clear heartbeat_at");
      const [hubAttemptAfterFinalize] = await sql`SELECT status FROM job_attempts WHERE id = ${hubDone.attemptId}`;
      assert.equal(hubAttemptAfterFinalize?.status, "succeeded");
      const [hubNodeAfterFinalize] = await sql`SELECT status FROM canvas_nodes WHERE canvas_id = ${canvasId} AND job_id = ${hubDone.id}`;
      assert.equal(hubNodeAfterFinalize?.status, "succeeded");
      const hubAudits = await sql`
        SELECT before_json, after_json FROM audit_logs
        WHERE action = 'job.status_transition' AND resource_id = ${hubDone.id}
        ORDER BY id DESC LIMIT 1`;
      assert.equal(hubAudits.length, 1, "finalizeJob must record job.status_transition audit");
      assert.equal((hubAudits[0]?.before_json as Record<string, unknown>).status, "running");
      assert.equal((hubAudits[0]?.after_json as Record<string, unknown>).from_status, "running");
      assert.equal((hubAudits[0]?.after_json as Record<string, unknown>).to_status, "succeeded");
      assert.equal((hubAudits[0]?.after_json as Record<string, unknown>).trigger, "finalize");

      // 注入已过期租约与超时时间，确认所有 Reaper 均不会改写已终态化的 Job / Attempt / 画布节点。
      await sql`
        UPDATE jobs
           SET lease_expires_at = now() - interval '10 seconds',
               started_at = now() - interval '2 hours',
               timeout_sec = 60
         WHERE id = ${hubDone.id}`;
      assert.equal((await app.reapLeaseOrphans()).some((row) => String(row.id) === hubDone.id), false);
      assert.equal((await app.reapExecutionTimeout()).some((row) => String(row.id) === hubDone.id), false);
      assert.equal((await app.reapStalledExecution(900)).some((row) => String(row.id) === hubDone.id), false);
      const [hubJobAfterReap] = await sql`SELECT status FROM jobs WHERE id = ${hubDone.id}`;
      const [hubAttemptAfterReap] = await sql`SELECT status FROM job_attempts WHERE id = ${hubDone.attemptId}`;
      const [hubNodeAfterReap] = await sql`SELECT status FROM canvas_nodes WHERE canvas_id = ${canvasId} AND job_id = ${hubDone.id}`;
      assert.equal(hubJobAfterReap?.status, "succeeded");
      assert.equal(hubAttemptAfterReap?.status, "succeeded");
      assert.equal(hubNodeAfterReap?.status, "succeeded");

      // #1950 用例 2：finalizeJob 与 reapLeaseOrphans 并发竞争过期 running Job 时终态必须一致。
      const raceJob = await insertHubRunningJob(true);
      await Promise.all([
        sql.begin(async (txRaw) =>
          finalizeJob(txRaw as unknown as Parameters<typeof finalizeJob>[0], raceJob.id, "succeeded", { summary: "race done" }),
        ),
        app.reapLeaseOrphans(),
      ]);
      const [raceJobRow] = await sql`SELECT status FROM jobs WHERE id = ${raceJob.id}`;
      const [raceAttemptRow] = await sql`SELECT status FROM job_attempts WHERE id = ${raceJob.attemptId}`;
      const [raceNodeRow] = await sql`SELECT status FROM canvas_nodes WHERE canvas_id = ${canvasId} AND job_id = ${raceJob.id}`;
      assert.ok(
        !(raceAttemptRow?.status === "succeeded" && raceJobRow?.status === "orphan"),
        "concurrent finalize/reap must never produce succeeded Attempt with orphan Job",
      );
      if (raceJobRow?.status === "succeeded") {
        assert.equal(raceAttemptRow?.status, "succeeded");
        assert.equal(raceNodeRow?.status, "succeeded");
      } else {
        assert.equal(raceJobRow?.status, "orphan");
        assert.equal(raceAttemptRow?.status, "orphan");
      }

      // 确定性双向锁兼容回归：Session A 持有 lockCanvasForConvergence（FOR NO KEY UPDATE）时，
      // Session B 对同画布过期 running Job 执行 UPDATE jobs 持锁后，先唤醒 Session A
      // 发起 jobs FOR UPDATE 并确认其在 pg_stat_activity 上被 Session B 真实阻塞，再执行
      // recordPendingTerminalCloseout（触发 RI_FKey_check_upd 外键 FOR KEY SHARE 检查）并提交，
      // 验证双向持锁重叠窗口下不会触发 40P01 死锁或超时。
      const lockCompatJob = await insertHubRunningJob(true);
      const { lockCanvasForConvergence } = await import("../../core.js");
      const { recordPendingTerminalCloseout } = await import("./reaper-closeout.js");
      const postgresLib = (await import("postgres")).default;
      const sessionA = postgresLib(testDatabaseUrl, {
        max: 1, connect_timeout: 5, max_lifetime: 0,
        connection: { application_name: "convergence-lock-a", statement_timeout: 8_000, lock_timeout: 4_000 },
      });
      const sessionB = postgresLib(testDatabaseUrl, {
        max: 1, connect_timeout: 5, max_lifetime: 0,
        connection: { application_name: "reaper-closeout-b", statement_timeout: 8_000, lock_timeout: 4_000 },
      });
      let aPid = 0;
      let sessionBAborted = false;
      let txASettled = false;
      let canvasLocked!: () => void;
      const canvasLockedPromise = new Promise<void>((resolve) => { canvasLocked = resolve; });
      let sessionBUpdated!: () => void;
      const sessionBUpdatedPromise = new Promise<void>((resolve) => { sessionBUpdated = resolve; });
      const txAOutcome = sessionA.begin(async (rawA) => {
        const txA = rawA as unknown as typeof sql;
        const [pidRow] = await txA<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        aPid = Number(pidRow?.pid ?? 0);
        assert.ok(aPid > 0, "expected valid sessionA backend pid");
        const locked = await lockCanvasForConvergence(txA as unknown as Parameters<typeof lockCanvasForConvergence>[0], canvasId);
        assert.equal(locked, true);
        canvasLocked();
        await sessionBUpdatedPromise;
        if (sessionBAborted) return;
        const [jobAfterB] = await txA`SELECT id, status FROM jobs WHERE id = ${lockCompatJob.id} FOR UPDATE`;
        assert.equal(jobAfterB?.status, "orphan");
      }).then(
        () => {
          txASettled = true;
          return { status: "fulfilled" as const };
        },
        (reason: unknown) => {
          txASettled = true;
          return { status: "rejected" as const, reason };
        },
      );
      try {
        const firstSignal = await Promise.race([
          canvasLockedPromise.then(() => ({ kind: "locked" as const })),
          txAOutcome.then((outcome) => ({ kind: "txA" as const, outcome })),
        ]);
        if (firstSignal.kind === "txA") {
          if (firstSignal.outcome.status === "rejected") throw firstSignal.outcome.reason;
          assert.fail("txA exited before acquiring Canvas lock");
        }
        await sessionB.begin(async (rawB) => {
          const txB = rawB as unknown as typeof sql;
          const [pidRow] = await txB<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          const bPid = Number(pidRow?.pid ?? 0);
          assert.ok(bPid > 0, "expected valid sessionB backend pid");
          const [updated] = await txB`
            UPDATE jobs SET status = 'orphan', finished_at = now(),
                            lease_expires_at = NULL, heartbeat_at = NULL,
                            error = 'lock compat regression'
            WHERE id = ${lockCompatJob.id} AND status = 'running'
            RETURNING id, sandbox_id, EXTRACT(EPOCH FROM finished_at)::text AS terminal_at`;
          assert.ok(updated);
          sessionBUpdated();
          const deadline = Date.now() + 2_500;
          let observedLockWait = false;
          while (Date.now() < deadline && !txASettled) {
            const [activity] = await sql<Array<{ wait_event_type: string | null; blockers: number[] | null }>>`
              SELECT wait_event_type, pg_blocking_pids(pid) AS blockers
              FROM pg_stat_activity
              WHERE pid = ${aPid}`;
            if (activity?.wait_event_type === "Lock" && Array.isArray(activity.blockers) && activity.blockers.map(Number).includes(bPid)) {
              observedLockWait = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(observedLockWait, true, "expected sessionA FOR UPDATE to block on sessionB jobs lock before closeout");
          await recordPendingTerminalCloseout(txB, {
            jobId: String(updated.id),
            terminalStatus: "orphan",
            terminalAt: String(updated.terminal_at ?? ""),
            reason: "orphan",
            isPlatformStop: false,
            sandboxId: updated.sandbox_id ? String(updated.sandbox_id) : null,
          });
        });
        const outcome = await txAOutcome;
        if (outcome.status === "rejected") throw outcome.reason;
        const [compatRow] = await sql`SELECT status, payload_json->'reaper_terminal_closeout'->>'status' AS closeout_status FROM jobs WHERE id = ${lockCompatJob.id}`;
        assert.equal(compatRow?.status, "orphan");
        assert.equal(compatRow?.closeout_status, "pending");
      } finally {
        sessionBAborted = true;
        sessionBUpdated();
        await Promise.allSettled([txAOutcome]);
        await Promise.allSettled([
          sessionA.end({ timeout: 2 }),
          sessionB.end({ timeout: 2 }),
        ]);
      }

      // #1950 用例 3：succeeded 终态不可通过应用层或直连 SQL 迁出（触发器拒绝 23514）。
      assert.equal(await app.transitionJob(hubDone.id, "running"), null);
      await assert.rejects(
        () => sql`UPDATE jobs SET status = 'running' WHERE id = ${hubDone.id}`,
        (err: unknown) => (err as { code?: string })?.code === "23514",
        "jobs_guard_terminal_status trigger must reject transitions away from succeeded with 23514",
      );

      // #1950 用例 4：无 done 事件且无 succeeded Attempt 的真实过期 Job 仍会被收口为 orphan 并写入审计。
      const genuineOrphan = await insertHubRunningJob(true);
      const genuineReaped = await app.reapLeaseOrphans();
      assert.equal(genuineReaped.some((row) => String(row.id) === genuineOrphan.id), true);
      const [genuineJobRow] = await sql`SELECT status, lease_expires_at, heartbeat_at FROM jobs WHERE id = ${genuineOrphan.id}`;
      assert.equal(genuineJobRow?.status, "orphan");
      assert.equal(genuineJobRow?.lease_expires_at, null);
      assert.equal(genuineJobRow?.heartbeat_at, null);
      const orphanAudits = await sql`
        SELECT before_json, after_json FROM audit_logs
        WHERE action = 'job.status_transition' AND resource_id = ${genuineOrphan.id}
        ORDER BY id DESC LIMIT 1`;
      assert.equal(orphanAudits.length, 1, "reapLeaseOrphans must record job.status_transition audit");
      assert.equal((orphanAudits[0]?.before_json as Record<string, unknown>).status, "running");
      assert.equal((orphanAudits[0]?.after_json as Record<string, unknown>).to_status, "orphan");
      assert.equal((orphanAudits[0]?.after_json as Record<string, unknown>).trigger, "reaper");
      assert.equal((orphanAudits[0]?.after_json as Record<string, unknown>).reason, "lease_expired");
    } finally {
      await sql`DELETE FROM canvas_edges WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM events WHERE job_id = ANY(${jobIds})`;
      await sql`DELETE FROM event_dedup WHERE job_id = ANY(${jobIds})`;
      await sql`DELETE FROM jobs WHERE id = ANY(${jobIds})`;
      await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  });
}
