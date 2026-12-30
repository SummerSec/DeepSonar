import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("traffic-audit session closeout integration skipped without TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  test("#1920 启动对账与 Reaper 幂等补结遗留 active 流量采集会话，保留已有告警/计数且不回退已关闭会话", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, connect_timeout: 5 });
    const dbName = `traffic_closeout_${process.pid}_${randomUUID().replaceAll("-", "")}`;
    const isolatedUrl = new URL(testDatabaseUrl);
    isolatedUrl.pathname = `/${dbName}`;
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-traffic-closeout-"));

    let dbCreated = false;
    let endSql: (() => Promise<void>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      dbCreated = true;

      process.env.DATABASE_URL = isolatedUrl.toString();
      process.env.AGENT_MODE = "fake";

      const { sql, migrate } = await import("../../db.js");
      endSql = async () => { await sql.end({ timeout: 5 }); };
      await migrate();

      const { LocalBlobStore } = await import("../../blob-store/local.js");
      const { finalizeBootOrphanJobs } = await import("../../reconcile.js");
      const { reapOnce } = await import("../../reaper.js");
      const {
        clearTrafficAuditIngestTokensForTests,
        issueTrafficAuditIngestToken,
        verifyTrafficAuditIngestToken,
      } = await import("./ingest-auth.js");
      const {
        countStaleActiveTrafficCaptureSessions,
        finalizeTrafficCaptureSession,
        ingestTrafficRecordIdempotent,
        openTrafficCaptureSession,
        reconcileTerminatedTrafficCaptureSessions,
        recordTrafficCaptureAlert,
      } = await import("./store.js");

      const blobStore = new LocalBlobStore(blobDir);
      const projectId = randomUUID();
      const canvasId = `canvas-closeout-${randomUUID()}`;
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'Traffic Closeout Project')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'Closeout Canvas', '{}'::jsonb)`;

      const createJobWithAttempt = async (opts: {
        jobStatus: string;
        attemptStatus: string;
        attemptNo?: number;
        attemptFinishedAt?: string | null;
        jobFinishedAt?: string | null;
        existingJobId?: string;
        captureMode?: "metadata_only" | "mitmproxy_transparent";
      }) => {
        const jobId = opts.existingJobId ?? randomUUID();
        const attemptId = randomUUID();
        if (!opts.existingJobId) {
          const isRunning = opts.jobStatus === "running";
          await sql`
            INSERT INTO jobs (
              id, project_id, canvas_id, type, status, agent_snapshot_json,
              started_at, finished_at, execution_deadline_at, lease_expires_at, heartbeat_at, timeout_sec
            )
            VALUES (
              ${jobId}, ${projectId}, ${canvasId}, 'audit', ${opts.jobStatus}, '{}'::jsonb,
              ${isRunning ? new Date() : new Date("2026-12-20T01:00:00.000Z")},
              ${opts.jobFinishedAt ? new Date(opts.jobFinishedAt) : null},
              ${isRunning ? new Date(Date.now() + 3_600_000) : null},
              ${isRunning ? new Date(Date.now() + 3_600_000) : null},
              ${isRunning ? new Date() : null},
              3600
            )`;
        }
        await sql`
          INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, finished_at)
          VALUES (
            ${attemptId}, ${jobId}, ${opts.attemptNo ?? 1}, ${opts.attemptStatus},
            ${opts.attemptStatus === "active" ? "agent.ready" : "terminal"},
            ${opts.attemptFinishedAt ? new Date(opts.attemptFinishedAt) : null}
          )`;
        await openTrafficCaptureSession({
          projectId,
          canvasId,
          jobId,
          attemptId,
          captureMode: opts.captureMode ?? "metadata_only",
          decryptionAuthorized: opts.captureMode === "mitmproxy_transparent",
        }, sql);
        return { jobId, attemptId };
      };

      // 1) Boot reconcile 场景：orphan Job + orphan Attempt（0 记录），ended_at 必须保留 attempt.finished_at
      const orphanFinishedAt = "2026-12-20T02:15:30.000Z";
      const bootOrphan = await createJobWithAttempt({
        jobStatus: "orphan",
        attemptStatus: "orphan",
        attemptFinishedAt: orphanFinishedAt,
        jobFinishedAt: "2026-12-20T02:16:00.000Z",
      });

      // 2) Reaper 场景：timeout Job + timeout Attempt（无 attempt.finished_at，使用 job.finished_at）
      const reaperJobFinishedAt = "2026-12-21T03:00:00.000Z";
      const reaperTimeout = await createJobWithAttempt({
        jobStatus: "timeout",
        attemptStatus: "timeout",
        attemptFinishedAt: null,
        jobFinishedAt: reaperJobFinishedAt,
      });
      const { token: reaperToken } = issueTrafficAuditIngestToken({
        projectId,
        canvasId,
        jobId: reaperTimeout.jobId,
        attemptId: reaperTimeout.attemptId,
      });
      assert.ok(verifyTrafficAuditIngestToken(reaperTimeout.attemptId, `Bearer ${reaperToken}`));

      // 3) 已有告警和计数不得被覆盖
      const withAlert = await createJobWithAttempt({
        jobStatus: "orphan",
        attemptStatus: "orphan",
        attemptFinishedAt: "2026-12-22T04:00:00.000Z",
      });
      await sql`
        UPDATE traffic_capture_sessions
        SET records_captured = 7,
            records_dropped = 3,
            bytes_captured = 4096,
            alert_code = 'existing_alert',
            alert_message = 'preserve me'
        WHERE job_id = ${withAlert.jobId} AND attempt_id = ${withAlert.attemptId}`;

      // 4) 同 Job 旧 Attempt 已 orphan，但新 Attempt 仍处于 active（running Job）
      const sharedJobOld = await createJobWithAttempt({
        jobStatus: "running",
        attemptStatus: "orphan",
        attemptNo: 1,
        attemptFinishedAt: "2026-12-23T05:00:00.000Z",
      });
      const sharedJobNew = await createJobWithAttempt({
        existingJobId: sharedJobOld.jobId,
        jobStatus: "running",
        attemptStatus: "active",
        attemptNo: 2,
      });

      // 只读统计：4 条 stale active（bootOrphan, reaperTimeout, withAlert, sharedJobOld），不包含 sharedJobNew
      assert.equal(await countStaleActiveTrafficCaptureSessions(sql), 4);

      // 5) 启动对账（finalizeBootOrphanJobs）：关闭 bootOrphan 与 withAlert，不碰 sharedJobNew
      await finalizeBootOrphanJobs([
        { id: bootOrphan.jobId, canvas_id: canvasId, type: "audit", error: "orphan_reconcile" },
        { id: withAlert.jobId, canvas_id: canvasId, type: "audit", error: "orphan_reconcile" },
      ]);

      const [bootRow] = await sql`
        SELECT * FROM traffic_capture_sessions
        WHERE job_id = ${bootOrphan.jobId} AND attempt_id = ${bootOrphan.attemptId}`;
      assert.equal(bootRow.status, "restarted");
      assert.equal(new Date(String(bootRow.ended_at)).toISOString(), orphanFinishedAt);
      assert.equal(bootRow.alert_code, "boot_reconcile_orphan");
      assert.ok(String(bootRow.alert_message).includes("ended_at=attempt_finished_at"));
      assert.ok(String(bootRow.alert_message).includes("reconciled_at="));

      const [alertRow] = await sql`
        SELECT * FROM traffic_capture_sessions
        WHERE job_id = ${withAlert.jobId} AND attempt_id = ${withAlert.attemptId}`;
      assert.equal(alertRow.status, "restarted");
      assert.equal(Number(alertRow.records_captured), 7);
      assert.equal(Number(alertRow.records_dropped), 3);
      assert.equal(Number(alertRow.bytes_captured), 4096);
      assert.equal(alertRow.alert_code, "existing_alert");
      assert.equal(alertRow.alert_message, "preserve me");

      // 重复对账幂等：返回空数组，updated_at 不变
      const bootUpdatedAt = new Date(String(bootRow.updated_at)).toISOString();
      const repeatBoot = await reconcileTerminatedTrafficCaptureSessions(sql, {
        reason: "boot_reconcile",
        jobIds: [bootOrphan.jobId, withAlert.jobId],
      });
      assert.equal(repeatBoot.length, 0);
      const [bootRowAfterRepeat] = await sql`
        SELECT status, ended_at, updated_at FROM traffic_capture_sessions
        WHERE job_id = ${bootOrphan.jobId} AND attempt_id = ${bootOrphan.attemptId}`;
      assert.equal(bootRowAfterRepeat.status, "restarted");
      assert.equal(new Date(String(bootRowAfterRepeat.updated_at)).toISOString(), bootUpdatedAt);

      // 6) 并发正常 finalize / 迟到 alert / 迟到 capture_failed ingest 均不得回退或覆盖已关闭会话
      assert.equal(await finalizeTrafficCaptureSession(bootOrphan.jobId, bootOrphan.attemptId, sql, true), null);
      assert.equal(
        await recordTrafficCaptureAlert({
          jobId: bootOrphan.jobId,
          attemptId: bootOrphan.attemptId,
          status: "failed",
          alertCode: "late_alert",
          alertMessage: "should not overwrite",
          recordsDroppedDelta: 9,
        }, sql),
        null,
      );
      await ingestTrafficRecordIdempotent({
        projectId,
        canvasId,
        jobId: bootOrphan.jobId,
        attemptId: bootOrphan.attemptId,
        seq: 0,
        agentInstanceId: "audit:late",
        agentRole: "audit",
        trafficClass: "target",
        protocol: "https",
        captureStatus: "capture_failed",
        visibilityReason: "late_write",
        method: "GET",
        scheme: "https",
        targetHost: "late.lab.internal",
        targetPort: 443,
        pathQuery: "/late",
        statusCode: null,
      }, { db: sql, blobStore });

      const [bootRowAfterLate] = await sql`
        SELECT status, ended_at, alert_code, alert_message, records_dropped
        FROM traffic_capture_sessions
        WHERE job_id = ${bootOrphan.jobId} AND attempt_id = ${bootOrphan.attemptId}`;
      assert.equal(bootRowAfterLate.status, "restarted");
      assert.equal(new Date(String(bootRowAfterLate.ended_at)).toISOString(), orphanFinishedAt);
      assert.equal(bootRowAfterLate.alert_code, "boot_reconcile_orphan");
      assert.equal(Number(bootRowAfterLate.records_dropped), 0);

      // 7) 剩余 2 条（reaperTimeout + sharedJobOld）由 reapOnce 补结为 incomplete 并吊销内存 ingest token
      assert.equal(await countStaleActiveTrafficCaptureSessions(sql), 2);
      await reapOnce();
      assert.equal(await countStaleActiveTrafficCaptureSessions(sql), 0);
      assert.equal(verifyTrafficAuditIngestToken(reaperTimeout.attemptId, `Bearer ${reaperToken}`), null);

      const [reaperRow] = await sql`
        SELECT status, ended_at, alert_code, alert_message
        FROM traffic_capture_sessions
        WHERE job_id = ${reaperTimeout.jobId} AND attempt_id = ${reaperTimeout.attemptId}`;
      assert.equal(reaperRow.status, "incomplete");
      assert.equal(new Date(String(reaperRow.ended_at)).toISOString(), reaperJobFinishedAt);
      assert.equal(reaperRow.alert_code, "reaper_terminated");
      assert.ok(String(reaperRow.alert_message).includes("ended_at=job_finished_at"));

      const [oldAttemptRow] = await sql`
        SELECT status FROM traffic_capture_sessions
        WHERE job_id = ${sharedJobOld.jobId} AND attempt_id = ${sharedJobOld.attemptId}`;
      const [newAttemptRow] = await sql`
        SELECT status, ended_at FROM traffic_capture_sessions
        WHERE job_id = ${sharedJobNew.jobId} AND attempt_id = ${sharedJobNew.attemptId}`;
      assert.equal(oldAttemptRow.status, "incomplete");
      assert.equal(newAttemptRow.status, "active");
      assert.equal(newAttemptRow.ended_at, null);

      // 8) 并发 reconcile + finalize 竞态收敛到单一终态且不回退
      const raceCase = await createJobWithAttempt({
        jobStatus: "orphan",
        attemptStatus: "orphan",
        attemptFinishedAt: "2026-12-24T06:00:00.000Z",
      });
      await Promise.all([
        reconcileTerminatedTrafficCaptureSessions(sql, { reason: "boot_reconcile", jobIds: [raceCase.jobId] }),
        finalizeTrafficCaptureSession(raceCase.jobId, raceCase.attemptId, sql, true),
      ]);
      const [raceRow] = await sql`
        SELECT status, ended_at FROM traffic_capture_sessions
        WHERE job_id = ${raceCase.jobId} AND attempt_id = ${raceCase.attemptId}`;
      assert.ok(["restarted", "complete"].includes(String(raceRow.status)));
      assert.ok(raceRow.ended_at !== null);
      const raceEndedAt = new Date(String(raceRow.ended_at)).toISOString();
      await finalizeTrafficCaptureSession(raceCase.jobId, raceCase.attemptId, sql, false);
      await reconcileTerminatedTrafficCaptureSessions(sql, { reason: "reaper", jobIds: [raceCase.jobId] });
      const [raceRowAfter] = await sql`
        SELECT status, ended_at FROM traffic_capture_sessions
        WHERE job_id = ${raceCase.jobId} AND attempt_id = ${raceCase.attemptId}`;
      assert.equal(raceRowAfter.status, raceRow.status);
      assert.equal(new Date(String(raceRowAfter.ended_at)).toISOString(), raceEndedAt);

      // 9) #2019 周期扫掠宽限期与排除列表：刚结束或正在排空的会话不被 Reaper 抢关；无宽限期/未排除后可正常补结
      const recentGrace = await createJobWithAttempt({
        jobStatus: "succeeded",
        attemptStatus: "succeeded",
        attemptFinishedAt: new Date(Date.now() - 10_000).toISOString(),
      });
      const drainingOld = await createJobWithAttempt({
        jobStatus: "succeeded",
        attemptStatus: "succeeded",
        attemptFinishedAt: "2026-12-24T05:00:00.000Z",
      });
      const skipped = await reconcileTerminatedTrafficCaptureSessions(sql, {
        reason: "reaper",
        minTerminatedAgeSec: 90,
        excludeAttemptIds: [drainingOld.attemptId],
      });
      assert.equal(skipped.length, 0);
      const afterSkipRows = await sql`
        SELECT attempt_id, status FROM traffic_capture_sessions
        WHERE attempt_id = ANY(${[recentGrace.attemptId, drainingOld.attemptId]}::uuid[])`;
      assert.equal(afterSkipRows.length, 2);
      for (const r of afterSkipRows) assert.equal(r.status, "active");

      const released = await reconcileTerminatedTrafficCaptureSessions(sql, {
        reason: "reaper",
        minTerminatedAgeSec: 90,
      });
      assert.deepEqual(released.map((s) => s.attempt_id), [drainingOld.attemptId]);

      clearTrafficAuditIngestTokensForTests();
    } finally {
      if (endSql) await endSql();
      if (dbCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
