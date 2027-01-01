import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { deleteProjectsLeavingAuditShells } from "./test-project-teardown.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("knowledge wake claim integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("通知连接重建后从数据库恢复提前的定时，不依赖另一条通知", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const { migrate, sql } = await import("./db.js");
    const postgres = (await import("postgres")).default;
    const { armedUntilForTests, bindScheduleWake, listenForJobSchedules, unbindScheduleWake } = await import("./schedule-wake.js");
    await migrate();
    const name = "wake-" + randomUUID();
    const db = postgres(testDatabaseUrl, { connection: { application_name: name } });
    const project = randomUUID();
    const canvas = randomUUID();
    const later = Date.now() + 120_000, earlier = later - 60_000;
    const schedule = (timestamp: number) => db.json({ schedule: { start_at: new Date(timestamp).toISOString() } });
    const waitFor = async (predicate: () => boolean) => {
      const end = Date.now() + 10_000;
      while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(predicate(), "在期限内应重新装好已持久化的定时器");
    };
    let stopListening: (() => Promise<unknown>) | undefined;
    bindScheduleWake(() => {});
    try {
      await db`INSERT INTO projects(id,name) VALUES(${project},'定时重连')`;
      await db`INSERT INTO canvases(id,project_id,title,target_json,status) VALUES(${canvas},${project},'定时重连',${schedule(later)},'active')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES(${randomUUID()},${project},${canvas},'report','pending','{}')`;
      let registrations = 0;
      stopListening = listenForJobSchedules(db, () => { registrations++; });
      await waitFor(() => armedUntilForTests() === later);
      const [listener] = await db`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND application_name=${name} AND lower(query) LIKE 'listen %'`;
      assert.ok(listener?.pid, "只中断本用例独享的 LISTEN 连接");
      await db`UPDATE canvases SET target_json=${schedule(earlier)} WHERE id=${canvas}`;
      assert.equal(armedUntilForTests(), later);
      await db`SELECT pg_terminate_backend(${listener.pid})`;
      await waitFor(() => registrations >= 2 && armedUntilForTests() === earlier);
    } finally {
      await stopListening?.();
      unbindScheduleWake();
      await db`DELETE FROM jobs WHERE project_id=${project}`;
      await db`DELETE FROM canvases WHERE project_id=${project}`;
      await deleteProjectsLeavingAuditShells(sql, [project]);
      await db.end({ timeout: 2 });
    }
  });

  test("#1287 知识探测挂住时，两个未来普通任务仍按各自时间被真实领取", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("./db.js");
    const { claimPendingJobs } = await import("./dispatcher.js");
    const { bindScheduleWake, clearScheduleWake, refreshScheduleWakeFromDb, resetKnowledgeWakeForTests,
      setKnowledgeWakeProbeForTests } = await import("./schedule-wake.js");
    await migrate();

    const projectId = randomUUID();
    const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };
    const jobIds: string[] = [];
    const schedule = async (startInMs: number): Promise<string> => {
      const canvasId = `knowledge-wake-claim-${randomUUID()}`;
      const jobId = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES(${projectId},'knowledge wake claim') ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO canvases(id,project_id,title,target_json,status) VALUES(${canvasId},${projectId},'sched',
        ${sql.json({ schedule: { start_at: new Date(Date.now() + startInMs).toISOString() } })},'active')`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,payload_json,agent_snapshot_json)
        VALUES(${jobId},${projectId},${canvasId},'explore','pending','{}'::jsonb,${sql.json(snapshot)})`;
      jobIds.push(jobId);
      return jobId;
    };
    try {
      await schedule(1_000);
      await schedule(2_000);
      const claimed: string[] = [];
      bindScheduleWake(() => {
        void (async () => {
          try {
            for (const row of await claimPendingJobs()) claimed.push(row.id);
          } catch { /* 领取失败会让下面的断言暴露 */ }
        })();
      });
      clearScheduleWake();
      resetKnowledgeWakeForTests();
      // 知识探测永远挂住：普通任务的领取不能依赖它返回。
      setKnowledgeWakeProbeForTests(() => new Promise<Date | null>(() => undefined));
      await refreshScheduleWakeFromDb({ kickDueTasks: true });
      const deadline = Date.now() + 12_000;
      while (jobIds.some(id => !claimed.includes(id)) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      for (const id of jobIds) {
        assert.ok(claimed.includes(id), `Job ${id} 必须在知识探测挂住期间按自己的时间被领取（已领取 ${claimed.length} 个）`);
      }
      const rows = await sql`SELECT id,status FROM jobs WHERE id = ANY(${sql.array(jobIds)}::uuid[])`;
      for (const row of rows) assert.notEqual(row.status, "pending", `Job ${String(row.id)} 不能还是 pending`);
      const attempts = await sql`SELECT id,job_id FROM job_attempts WHERE job_id=ANY(${jobIds}::uuid[]) AND status=\'active\'`;
      assert.equal(attempts.length, jobIds.length);
    } finally {
      setKnowledgeWakeProbeForTests(null);
      clearScheduleWake();
      bindScheduleWake(() => undefined);
      resetKnowledgeWakeForTests();
      // 画布先删，否则 projects 的删除会被 canvases_project_id_fkey 挡住。
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
    }
  });

  test("重连后的定时只请求领取仍合格的 Job：暂停、归档、已取消与结果不明的都不启动", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";
    const { migrate, sql } = await import("./db.js");
    const { claimPendingJobs } = await import("./dispatcher.js");
    const { bindScheduleWake, clearScheduleWake, refreshScheduleWakeFromDb } = await import("./schedule-wake.js");
    await migrate();

    const projectId = randomUUID();
    const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };
    const due = () => new Date(Date.now() - 5_000).toISOString();
    const addJob = async (input: { status: string; canvasStatus?: "active" | "archived"; paused?: boolean }) => {
      const canvasId = `wake-ineligible-${randomUUID()}`;
      const jobId = randomUUID();
      const target = input.paused
        ? { schedule: { start_at: due() }, execution_control: { paused: true, paused_at: due(), paused_by: "isolated-test", reason: "paused" } }
        : { schedule: { start_at: due() } };
      await sql`INSERT INTO canvases(id,project_id,title,target_json,status) VALUES(${canvasId},${projectId},'唤醒资格',
        ${sql.json(target)},${input.canvasStatus ?? "active"})`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,payload_json,agent_snapshot_json)
        VALUES(${jobId},${projectId},${canvasId},'explore',${input.status},'{}'::jsonb,${sql.json(snapshot)})`;
      return jobId;
    };
    try {
      await sql`INSERT INTO projects(id,name) VALUES(${projectId},'wake ineligible')`;
      const pausedJob = await addJob({ status: "pending", paused: true });
      const archivedJob = await addJob({ status: "pending", canvasStatus: "archived" });
      const cancelledJob = await addJob({ status: "cancelled" });
      // 执行结果不明：上一轮效果仍挂起，重连后的定时不得再开一轮。
      const unknownJob = await addJob({ status: "claimed" });
      const unknownAttempt = randomUUID();
      await sql`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase) VALUES(${unknownAttempt},${unknownJob},1,'active','agent.effect_pending')`;
      await sql`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status)
        VALUES(${unknownAttempt},${unknownJob},'agent_run:1','agent_run','effect_pending')`;
      // 同一项目里确实有资格的一行，证明这轮唤醒真的跑过领取，而不是什么都没发生。
      const eligibleJob = await addJob({ status: "pending" });

      const claimed: string[] = [];
      bindScheduleWake(() => {
        void (async () => {
          try {
            for (const row of await claimPendingJobs()) claimed.push(row.id);
          } catch { /* 领取失败会让下面的断言暴露 */ }
        })();
      });
      // 断开再重建：定时从持久记录恢复后按到期时间唤起。
      clearScheduleWake();
      await refreshScheduleWakeFromDb({ kickDueTasks: true });
      const deadline = Date.now() + 12_000;
      while (!claimed.includes(eligibleJob) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(claimed.includes(eligibleJob), "有资格的到期 Job 必须被领取，否则本用例没有守住任何东西");
      for (const id of [pausedJob, archivedJob, cancelledJob, unknownJob]) {
        assert.ok(!claimed.includes(id), `Job ${id} 不满足领取条件，不能出现在领取结果里`);
      }

      const guarded = [pausedJob, archivedJob, cancelledJob, unknownJob];
      const rows = await sql`SELECT id,status FROM jobs WHERE id = ANY(${sql.array(guarded)}::uuid[])`;
      const statuses = new Map(rows.map((row) => [String(row.id), String(row.status)]));
      assert.equal(statuses.get(pausedJob), "pending", "暂停画布里的 pending Job 只能继续等");
      assert.equal(statuses.get(archivedJob), "pending", "归档画布里的 Job 不能被定时唤起启动");
      assert.equal(statuses.get(cancelledJob), "cancelled", "已取消的 Job 不能被重新启动");
      assert.equal(statuses.get(unknownJob), "claimed", "结果不明的 Job 保持原状态，不能开新一轮");

      // 撤权：活动画布上原本有资格的到期 Job，冻结的运行镜像被撤销后取消，重连后的定时不得再启动它。
      const revokedJob = await addJob({ status: "pending" });
      const revokedVersion = randomUUID();
      await sql`UPDATE jobs SET agent_snapshot_json = ${sql.json({
        ...snapshot, runtime_image: { runtime_image_version_id: revokedVersion },
      })} WHERE id = ${revokedJob}`;
      const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/index.js");
      const cancelledByRevocation = await createSqlJobLifecycleApplication(sql)
        .cancelJobsForRuntimeImageVersion(revokedVersion, "运行镜像已撤销");
      assert.equal(cancelledByRevocation.length, 1, "撤销必须取消冻结在这版镜像上的 pending Job");
      clearScheduleWake();
      await refreshScheduleWakeFromDb({ kickDueTasks: true });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const [revokedRow] = await sql`SELECT status FROM jobs WHERE id = ${revokedJob}`;
      assert.equal(revokedRow?.status, "cancelled", "撤销后的 Job 不能被重连的定时重新启动");
      const revokedAttempts = await sql`SELECT id FROM job_attempts WHERE job_id = ${revokedJob}`;
      assert.equal(revokedAttempts.length, 0, "被撤销的 Job 不得产生 Attempt");

      const attempts = await sql`SELECT id,job_id FROM job_attempts
        WHERE job_id = ANY(${sql.array([...guarded, revokedJob, eligibleJob])}::uuid[])`;
      assert.equal(attempts.filter((row) => String(row.job_id) === unknownJob).length, 1,
        "结果不明的 Job 只能有原来那一个 Attempt");
      for (const row of attempts) {
        assert.ok(([unknownJob, eligibleJob] as string[]).includes(String(row.job_id)),
          `只有结果不明与有资格的 Job 允许有 Attempt，实际出现 ${String(row.job_id)}`);
      }
    } finally {
      clearScheduleWake();
      bindScheduleWake(() => undefined);
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
    }
  });

  after(async () => {
    const { sql } = await import("./db.js");
    await sql.end({ timeout: 5 });
  });
}
