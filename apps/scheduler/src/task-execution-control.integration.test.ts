import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("task execution control integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("pause/start are idempotent, database-authoritative, drain-safe, and schedule-safe", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_execution_control_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    await admin.unsafe(`CREATE DATABASE "${databaseName}"`);

    process.env.DATABASE_URL = targetUrl.toString();
    process.env.AGENT_MODE = "fake";

    const Fastify = (await import("fastify")).default;
    const websocket = (await import("@fastify/websocket")).default;
    const { migrate, sql } = await import("./db.js");
    const { registerRoutes } = await import("./routes.js");
    const { claimPendingJobs } = await import("./dispatcher.js");
    const authoritySql = postgres(targetUrl.toString(), { max: 1 });
    await migrate();

    const app = Fastify();
    await app.register(websocket);
    registerRoutes(app);
    await app.ready();

    const projectId = randomUUID();
    const scheduledCanvasId = randomUUID();
    const runnableCanvasId = randomUUID();
    const idleCanvasId = randomUUID();
    const interruptedCanvasId = randomUUID();
    const archivedCanvasId = randomUUID();
    const scheduledPendingId = randomUUID();
    const drainingId = randomUUID();
    const waitingHumanId = randomUUID();
    const failedId = randomUUID();
    const orphanId = randomUUID();
    const interruptedWorkerId = randomUUID();
    const runnablePendingId = randomUUID();
    const schedule = {
      start_at: "2099-08-20T00:00:00.000Z",
      timezone: "Asia/Shanghai",
      preset: "custom",
    };
    const rulesBefore = await sql`SELECT rules_json FROM global_settings WHERE id = 'global'`;
    const originalRules = rulesBefore[0]?.rules_json ?? {};
    let stopListening: (() => Promise<void>) | null = null;

    const post = (canvasId: string, action: "pause" | "start") =>
      app.inject({ method: "POST", url: `/tasks/${canvasId}/${action}` });

    try {
      await sql`
        INSERT INTO projects (id, name)
        VALUES (${projectId}, ${`issue-188-${randomUUID()}`})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES
          (${scheduledCanvasId}, ${projectId}, 'scheduled drain', ${sql.json({ schedule } as never)}),
          (${runnableCanvasId}, ${projectId}, 'runnable gate', ${sql.json({
            execution_control: {
              paused: true,
              paused_at: "2026-08-18T09:00:00.000Z",
              paused_by: "operator",
              reason: "manual_pause",
            },
          } as never)}),
          (${idleCanvasId}, ${projectId}, 'idle wake', ${sql.json({
            network_policy: { allow_egress: true },
            execution_control: {
              paused: true,
              paused_at: "2026-08-18T09:00:00.000Z",
              paused_by: "operator",
              reason: "manual_pause",
            },
          } as never)}),
          (${interruptedCanvasId}, ${projectId}, 'interrupted recovery', ${sql.json({
            network_policy: { allow_egress: true },
            execution_control: {
              paused: true,
              paused_at: "2026-08-18T09:00:00.000Z",
              paused_by: "operator",
              reason: "manual_pause",
            },
          } as never)}),
          (${archivedCanvasId}, ${projectId}, 'archived gate', ${sql.json({
            execution_control: {
              paused: true,
              paused_at: "2026-08-18T09:00:00.000Z",
              paused_by: "operator",
              reason: "manual_pause",
            },
          } as never)})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES
          (${idleCanvasId}, 'root', 'idle wake', 'active', '{}'::jsonb),
          (${interruptedCanvasId}, 'root', 'interrupted recovery', 'active', '{}'::jsonb)`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, priority, agent_snapshot_json)
        VALUES
          (${scheduledPendingId}, ${projectId}, ${scheduledCanvasId}, 'explore', 'pending', 0, '{}'::jsonb),
          (${drainingId}, ${projectId}, ${scheduledCanvasId}, 'explore', 'running', 0, '{}'::jsonb),
          (${waitingHumanId}, ${projectId}, ${scheduledCanvasId}, 'explore', 'waiting_human', 0, '{}'::jsonb),
          (${failedId}, ${projectId}, ${scheduledCanvasId}, 'explore', 'failed', 0, '{}'::jsonb),
          (${orphanId}, ${projectId}, ${scheduledCanvasId}, 'explore', 'orphan', 0, '{}'::jsonb),
          (${interruptedWorkerId}, ${projectId}, ${interruptedCanvasId}, 'explore', 'orphan', 0,
            ${sql.json({ role_kind: "role" } as never)}),
          (${runnablePendingId}, ${projectId}, ${runnableCanvasId}, 'explore', 'pending', 0, '{}'::jsonb)`;
      await sql`
        UPDATE jobs SET error = '调度器重启（执行中断）'
        WHERE id = ${interruptedWorkerId}`;
      await sql`
        UPDATE global_settings SET rules_json = ${sql.json({
          ...originalRules as Record<string, unknown>,
          maxGlobalJobs: 8,
          maxJobsPerProject: 8,
          maxConcurrentProvisioning: 8,
        } as never)}
        WHERE id = 'global'`;

      const firstPause = await post(scheduledCanvasId, "pause");
      assert.equal(firstPause.statusCode, 200);
      assert.deepEqual(firstPause.json(), {
        canvas_id: scheduledCanvasId,
        execution_state: "pausing",
        active_count: 2,
        pending_count: 1,
        changed: true,
      });
      const [pausedTarget] = await sql`
        SELECT target_json FROM canvases WHERE id = ${scheduledCanvasId}`;
      const pausedAt = pausedTarget.target_json.execution_control.paused_at;
      assert.equal(pausedTarget.target_json.execution_control.reason, "manual_pause");
      assert.deepEqual(pausedTarget.target_json.schedule, schedule);
      const [authorityView] = await authoritySql`
        SELECT target_json FROM canvases WHERE id = ${scheduledCanvasId}`;
      assert.equal(
        authorityView.target_json.execution_control.paused,
        true,
        "a separate Scheduler database connection must observe the committed pause gate",
      );

      const duplicatePause = await post(scheduledCanvasId, "pause");
      assert.equal(duplicatePause.statusCode, 200);
      assert.equal(duplicatePause.json().changed, false);
      const [duplicateTarget] = await sql`
        SELECT target_json FROM canvases WHERE id = ${scheduledCanvasId}`;
      assert.equal(duplicateTarget.target_json.execution_control.paused_at, pausedAt);

      // A second Scheduler process sees the committed JSONB gate through the
      // same database claim transaction; pending remains durable.
      const pausedClaims = await Promise.all([claimPendingJobs(), claimPendingJobs()]);
      assert.equal(pausedClaims.flat().some((row) => row.id === scheduledPendingId), false);
      const [stillPending] = await sql`SELECT status FROM jobs WHERE id = ${scheduledPendingId}`;
      assert.equal(stillPending.status, "pending");

      await sql`
        UPDATE jobs SET status = 'succeeded', finished_at = now()
        WHERE id IN (${drainingId}, ${waitingHumanId})`;
      const settledPause = await post(scheduledCanvasId, "pause");
      assert.deepEqual(settledPause.json(), {
        canvas_id: scheduledCanvasId,
        execution_state: "paused",
        active_count: 0,
        pending_count: 1,
        changed: false,
      });

      let startNotified = false;
      let resolveNotification!: () => void;
      const notification = new Promise<void>((resolve) => {
        resolveNotification = resolve;
      });
      const listener = await authoritySql.listen("deepsonar_jobs", (payload) => {
        if (payload === "task_start") {
          startNotified = true;
          resolveNotification();
        }
      });
      stopListening = () => listener.unlisten();

      const firstStart = await post(scheduledCanvasId, "start");
      assert.deepEqual(firstStart.json(), {
        canvas_id: scheduledCanvasId,
        execution_state: "running",
        active_count: 0,
        pending_count: 1,
        changed: true,
      });
      await Promise.race([
        notification,
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ]);
      assert.equal(startNotified, true, "start must notify all Scheduler dispatch loops");
      const duplicateStart = await post(scheduledCanvasId, "start");
      assert.equal(duplicateStart.json().changed, false);
      const [startedTarget] = await sql`
        SELECT target_json FROM canvases WHERE id = ${scheduledCanvasId}`;
      assert.deepEqual(startedTarget.target_json.schedule, schedule, "ordinary start must not clear schedule");
      const [failedAfterStart] = await sql`SELECT status FROM jobs WHERE id = ${failedId}`;
      assert.equal(failedAfterStart.status, "failed", "start must not retry failed Jobs");
      const [orphanAfterStart] = await sql`SELECT status FROM jobs WHERE id = ${orphanId}`;
      assert.equal(orphanAfterStart.status, "orphan", "start must not retry orphan Jobs");
      const scheduledClaims = await claimPendingJobs();
      assert.equal(scheduledClaims.some((row) => row.id === scheduledPendingId), false);

      await post(runnableCanvasId, "pause");
      assert.equal((await claimPendingJobs()).some((row) => row.id === runnablePendingId), false);
      const runnableStart = await post(runnableCanvasId, "start");
      assert.equal(runnableStart.json().pending_count, 1);
      const concurrentClaims = await Promise.all([claimPendingJobs(), claimPendingJobs()]);
      assert.equal(
        concurrentClaims.flat().filter((row) => row.id === runnablePendingId).length,
        1,
        "two Scheduler claim loops may claim the resumed pending Job only once",
      );

      const idleStarts = await Promise.all([
        post(idleCanvasId, "start"),
        post(idleCanvasId, "start"),
      ]);
      for (const response of idleStarts) {
        assert.equal(response.statusCode, 200, response.payload);
      }
      assert.deepEqual(
        idleStarts.map((response) => response.json().changed).sort(),
        [false, true],
      );
      const [idleHubCount] = await sql`
        SELECT COUNT(*)::int AS count
        FROM jobs
        WHERE canvas_id = ${idleCanvasId} AND type = 'hub_reason'
          AND status IN ('pending','claimed','provisioning','running')`;
      assert.equal(Number(idleHubCount.count), 1, "concurrent start must wake an idle Hub exactly once");

      const interruptedStart = await post(interruptedCanvasId, "start");
      assert.equal(interruptedStart.statusCode, 200, interruptedStart.payload);
      const [interruptedHubCount] = await sql`
        SELECT COUNT(*)::int AS count
        FROM jobs
        WHERE canvas_id = ${interruptedCanvasId} AND type = 'hub_reason'`;
      assert.equal(Number(interruptedHubCount.count), 0, "start must not let a new Hub steal interrupted Worker recovery");
      const [interruptedWorker] = await sql`SELECT status FROM jobs WHERE id = ${interruptedWorkerId}`;
      assert.equal(interruptedWorker.status, "orphan", "start must not retry interrupted Workers");

      await sql`UPDATE canvases SET status = 'archived', archived_at = now() WHERE id = ${archivedCanvasId}`;
      const archivedStart = await post(archivedCanvasId, "start");
      assert.equal(archivedStart.statusCode, 409);
      assert.equal(archivedStart.json().error_code, "TASK_ARCHIVED");

      const list = await app.inject({
        method: "GET",
        url: `/projects/${projectId}/canvases?status=all`,
      });
      const scheduledProjection = list.json().find((row: { id: string }) => row.id === scheduledCanvasId);
      assert.equal(scheduledProjection.execution_state, "running");
      assert.equal(scheduledProjection.pending_count, 1);
      assert.equal(scheduledProjection.execution_active_count, 0);
      assert.equal(scheduledProjection.has_running_job, false);

      // #1761 成对回归 + 准备态/暂停收尾反例：验证数据库只读聚合严格以 jobs.status = 'running' 判定 has_running_job
      const runningProjectId = randomUUID();
      const canvasRunningAndWaiting = randomUUID();
      const canvasWaitingOnly = randomUUID();
      const canvasPreparingOnly = randomUUID();
      const canvasPausingRunning = randomUUID();
      const canvasMultiRunning = randomUUID();
      const canvasIdle = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${runningProjectId}, ${`issue-1761-${randomUUID()}`})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES
          (${canvasRunningAndWaiting}, ${runningProjectId}, 'running + waiting', '{}'::jsonb),
          (${canvasWaitingOnly}, ${runningProjectId}, 'waiting + waiting', '{}'::jsonb),
          (${canvasPreparingOnly}, ${runningProjectId}, 'claimed + provisioning', '{}'::jsonb),
          (${canvasPausingRunning}, ${runningProjectId}, 'pausing + running', ${sql.json({
            execution_control: {
              paused: true,
              paused_at: "2026-12-22T00:00:00.000Z",
              paused_by: "operator",
              reason: "manual_pause",
            },
          } as never)}),
          (${canvasMultiRunning}, ${runningProjectId}, 'multi running', '{}'::jsonb),
          (${canvasIdle}, ${runningProjectId}, 'idle', '{}'::jsonb)`;
      await sql`
        INSERT INTO jobs (project_id, canvas_id, type, status, priority, agent_snapshot_json, created_at)
        VALUES
          (${runningProjectId}, ${canvasRunningAndWaiting}, 'explore', 'running', 0, '{}'::jsonb, '2026-12-22T00:00:01.000Z'),
          (${runningProjectId}, ${canvasRunningAndWaiting}, 'explore', 'waiting_human', 0, '{}'::jsonb, '2026-12-22T00:00:02.000Z'),
          (${runningProjectId}, ${canvasWaitingOnly}, 'explore', 'waiting_human', 0, '{}'::jsonb, '2026-12-22T00:00:01.000Z'),
          (${runningProjectId}, ${canvasWaitingOnly}, 'explore', 'waiting_human', 0, '{}'::jsonb, '2026-12-22T00:00:02.000Z'),
          (${runningProjectId}, ${canvasPreparingOnly}, 'explore', 'claimed', 0, '{}'::jsonb, '2026-12-22T00:00:01.000Z'),
          (${runningProjectId}, ${canvasPreparingOnly}, 'explore', 'provisioning', 0, '{}'::jsonb, '2026-12-22T00:00:02.000Z'),
          (${runningProjectId}, ${canvasPausingRunning}, 'explore', 'running', 0, '{}'::jsonb, '2026-12-22T00:00:01.000Z'),
          (${runningProjectId}, ${canvasMultiRunning}, 'explore', 'running', 0, '{}'::jsonb, '2026-12-22T00:00:01.000Z'),
          (${runningProjectId}, ${canvasMultiRunning}, 'analyze', 'running', 0, '{}'::jsonb, '2026-12-22T00:00:02.000Z')`;
      const runningListRes = await app.inject({
        method: "GET",
        url: `/projects/${runningProjectId}/canvases`,
      });
      assert.equal(runningListRes.statusCode, 200);
      const byId = new Map(
        (runningListRes.json() as Array<Record<string, unknown>>).map((row) => [String(row.id), row]),
      );
      // 成对回归：最新 Job 都是 waiting_human、execution_active_count 都是 2、execution_state 都是 running，但 has_running_job 精确区分
      assert.equal(byId.get(canvasRunningAndWaiting)?.last_job_status, "waiting_human");
      assert.equal(byId.get(canvasRunningAndWaiting)?.execution_active_count, 2);
      assert.equal(byId.get(canvasRunningAndWaiting)?.execution_state, "running");
      assert.equal(byId.get(canvasRunningAndWaiting)?.has_running_job, true);

      assert.equal(byId.get(canvasWaitingOnly)?.last_job_status, "waiting_human");
      assert.equal(byId.get(canvasWaitingOnly)?.execution_active_count, 2);
      assert.equal(byId.get(canvasWaitingOnly)?.execution_state, "running");
      assert.equal(byId.get(canvasWaitingOnly)?.has_running_job, false);

      // 仅 claimed + provisioning 不计为实际运行中
      assert.equal(byId.get(canvasPreparingOnly)?.execution_active_count, 2);
      assert.equal(byId.get(canvasPreparingOnly)?.has_running_job, false);

      // 已请求暂停但仍有 running：pausing + has_running_job=true
      assert.equal(byId.get(canvasPausingRunning)?.execution_state, "pausing");
      assert.equal(byId.get(canvasPausingRunning)?.has_running_job, true);

      // 同画布多项 running：单画布布尔 true，空闲画布 false
      assert.equal(byId.get(canvasMultiRunning)?.has_running_job, true);
      assert.equal(byId.get(canvasIdle)?.has_running_job, false);
    } finally {
      if (stopListening) await stopListening().catch(() => undefined);
      await app.close().catch(() => undefined);
      await sql.end({ timeout: 5 }).catch(() => undefined);
      await authoritySql.end({ timeout: 5 }).catch(() => undefined);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });
}
