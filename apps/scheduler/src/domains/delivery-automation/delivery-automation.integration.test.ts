import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { DeliverySummaryResponse, ProjectGoalAutopilotResponse } from "@deepsonar/shared-types";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("ADR-0034 & Phase 2 delivery summary SQL/HTTP integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("ADR-0034 目标自动补位全链路（默认开启/任务数量/等待人工与恢复等待隔离/旧修订防覆写/平台阻塞熔断）与只读交付摘要权限隔离", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_ga_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "goal-autopilot-"));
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
      process.env.BLOB_DIR = blobDir;

      const [
        { default: Fastify },
        { default: websocket },
        { migrate, sql },
        { registerRoutes },
        { generateToken },
        { pausePlatformClaims, resumePlatformClaims },
        goalAutopilot,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../auth.js"),
        import("../platform-claims/store.js"),
        import("../project-goal-autopilot/index.js"),
      ]);

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectA = randomUUID();
      const projectB = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json) VALUES
          (${projectA}, 'Project Alpha Autopilot', ${sql.json({ rules: { maxConcurrentJobs: 2 } } as never)}),
          (${projectB}, 'Project Beta Isolated', ${sql.json({ rules: { maxConcurrentJobs: 2 } } as never)})`;

      const globalTok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('global-admin', NULL, ${globalTok.prefix}, ${globalTok.hash}, ${["admin", "tasks:read", "tasks:write", "assets:read", "assets:write"]})`;
      const globalHeaders = { authorization: `Bearer ${globalTok.plaintext}` };

      const projBTok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('project-b-only', ${projectB}, ${projBTok.prefix}, ${projBTok.hash}, ${["tasks:read"]})`;
      const projBHeaders = { authorization: `Bearer ${projBTok.plaintext}` };

      // 1. 初始未设目标状态 + 项目作用域隔离（Project B Token 访问 Project A 返回 403）
      const forbiddenRes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/goal-autopilot`,
        headers: projBHeaders,
      });
      assert.equal(forbiddenRes.statusCode, 403);

      const initialRes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/goal-autopilot`,
        headers: globalHeaders,
      });
      assert.equal(initialRes.statusCode, 200);
      const initialView = initialRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(initialView.ui_mode, "unset");
      assert.equal(initialView.current_round, null);
      assert.equal(initialView.slots.project_limit, 2);
      assert.equal(initialView.slots.free_slots, 2);

      // 2. 首次填写目标：默认开启自动推进，默认任务数量为 1
      const createRes = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "完成认证与支付模块的静态与动态安全审计" },
      });
      assert.equal(createRes.statusCode, 201, createRes.payload);
      const createdView = createRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(createdView.ui_mode, "active");
      assert.equal(createdView.current_round?.round_number, 1);
      assert.equal(createdView.current_round?.revision, 1);
      assert.equal(createdView.current_round?.autopilot_enabled, true);
      assert.equal(createdView.current_round?.max_dispatch_per_wake, 1);

      // 3. 修改目标时不传 max_dispatch_per_wake 保持原值；显式传 2 时更新并递增 revision
      const editKeepRes = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "完成认证、支付与订单模块安全审计" },
      });
      assert.equal(editKeepRes.statusCode, 200);
      assert.equal((editKeepRes.json() as ProjectGoalAutopilotResponse).current_round?.revision, 2);
      assert.equal((editKeepRes.json() as ProjectGoalAutopilotResponse).current_round?.max_dispatch_per_wake, 1);

      const editCapRes = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "完成认证、支付与订单模块安全审计（可并行 2 项）", max_dispatch_per_wake: 2 },
      });
      assert.equal(editCapRes.statusCode, 200);
      const rev3View = editCapRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(rev3View.current_round?.revision, 3);
      assert.equal(rev3View.current_round?.max_dispatch_per_wake, 2);

      // 4. 平台阻塞零 LLM 熔断：暂停平台认领后评估器记录 suspended_platform 且不建 goal_dispatcher Job
      await pausePlatformClaims(sql, { reason: "maintenance", note: "ci test", actor: "admin" });
      const blockedEval = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "project_idle", null);
      assert.equal(blockedEval.action, "suspended_platform");
      const [dispatcherCountDuringBlock] = await sql<{ cnt: number }[]>`
        SELECT COUNT(*)::int AS cnt FROM jobs WHERE project_id = ${projectA}::uuid AND type = 'goal_dispatcher'`;
      assert.equal(dispatcherCountDuringBlock.cnt, 0);
      await resumePlatformClaims(sql, { reason: "maintenance" });

      // 5. 恢复平台后评估器派生 1 个 goal_dispatcher Job，并验证 RepairFeedback -> 修正 -> 原子建单
      const eval1 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(eval1.action, "spawned");
      assert.ok(eval1.jobId);
      assert.equal(eval1.allowedDispatchCount, 2);

      // 模拟认领运行中的 goal_dispatcher
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval1.jobId!}::uuid`;

      // 超额提交（3 > 2）返回可修正拒绝（ControlInputError retryable），0 个新建画布
      await assert.rejects(
        () => goalAutopilot.executeAgentProposeNextTasks({
          jobId: eval1.jobId!,
          projectId: projectA,
          rawPayload: {
            tasks: [
              { title: "任务 1", content: "核查登录认证", dedupe_rationale: "未覆盖" },
              { title: "任务 2", content: "核查支付回调", dedupe_rationale: "未覆盖" },
              { title: "任务 3", content: "核查订单越权", dedupe_rationale: "未覆盖" },
            ],
            summary: "超额提案",
          },
        }),
        (err: unknown) => Boolean((err as { retryable?: boolean })?.retryable === true),
      );

      // 修正为 1 项后提交成功，创建 Canvas（trigger_source='goal_autodispatch'）与 hub_reason Job
      const accepted = await goalAutopilot.executeAgentProposeNextTasks({
        jobId: eval1.jobId!,
        projectId: projectA,
        rawPayload: {
          tasks: [
            { title: "审计支付回调签名校验", content: "核查支付回调验签与重放保护。", dedupe_rationale: "尚未审计支付模块" },
          ],
          summary: "补位支付回调审计任务",
        },
      });
      assert.equal(accepted.dispatched_count, 1);
      const dispatchedCanvasId = (accepted.dispatched_canvas_ids as string[])[0];
      assert.ok(dispatchedCanvasId);

      // GET /projects/:id/canvases 返回 trigger_source='goal_autodispatch'
      const canvasesRes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/canvases`,
        headers: globalHeaders,
      });
      assert.equal(canvasesRes.statusCode, 200);
      const canvases = canvasesRes.json() as Array<{ id: string; trigger_source?: string | null }>;
      const autoCanvas = canvases.find((c) => c.id === dispatchedCanvasId);
      assert.equal(autoCanvas?.trigger_source, "goal_autodispatch");

      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${eval1.jobId!}::uuid`;

      // 6. #1759 区分：真实 open human_requests vs 0 条 open human_requests 的单任务恢复等待
      const [dispatchedHubJob] = await sql<{ id: string }[]>`
        SELECT id::text AS id FROM jobs WHERE canvas_id = ${dispatchedCanvasId} LIMIT 1`;
      // 先设为 waiting_human 但不插 human_requests（模拟 #1759 平台恢复等待）
      await sql`UPDATE jobs SET status = 'waiting_human' WHERE id = ${dispatchedHubJob.id}::uuid`;
      const recoveryView = await goalAutopilot.readProjectGoalAutopilotView(sql, projectA);
      assert.equal(recoveryView?.slots.occupied_slots, 0, "单任务恢复等待不占并发槽位");
      assert.equal(recoveryView?.slots.waiting_human_count, 0, "0 条 open human_requests 不计入人工等待");
      assert.equal(recoveryView?.waiting_human_tasks.length, 0, "不得展示不存在的人工处理入口");
      assert.equal(recoveryView?.ui_mode, "active");

      // 再插入 1 条真实 open human_requests：仍不占并发槽位，但进入 waiting_human_tasks
      const reqEventId = randomUUID();
      const attemptId = randomUUID();
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status)
        VALUES (${attemptId}::uuid, ${dispatchedHubJob.id}::uuid, 1, 'active')`;
      await sql`
        INSERT INTO human_requests (
          source_event_id, project_id, canvas_id, job_id, attempt_id, payload_json, status
        ) VALUES (
          ${reqEventId}::uuid, ${projectA}::uuid, ${dispatchedCanvasId}, ${dispatchedHubJob.id}::uuid,
          ${attemptId}::uuid, ${sql.json({ reason: "需要测试环境只读凭据" } as never)}, 'open'
        )`;
      const realWaitView = await goalAutopilot.readProjectGoalAutopilotView(sql, projectA);
      assert.equal(realWaitView?.slots.occupied_slots, 0, "waiting_human 不占并发槽位");
      assert.equal(realWaitView?.slots.free_slots, 2);
      assert.equal(realWaitView?.slots.waiting_human_count, 1);
      assert.equal(realWaitView?.waiting_human_tasks.length, 1);
      assert.equal(realWaitView?.waiting_human_tasks[0]?.canvas_id, dispatchedCanvasId);

      // 7. 旧修订防覆写：goal_dispatcher 读取 v3 后，用户修改目标到 v4，旧提案不得建单、旧休眠不得让 v4 休眠
      const eval2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(eval2.action, "spawned");
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval2.jobId!}::uuid`;

      const editRev4Res = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "改为优先核查第三方 Webhook 权限边界" },
      });
      assert.equal(editRev4Res.statusCode, 200);
      assert.equal((editRev4Res.json() as ProjectGoalAutopilotResponse).current_round?.revision, 4);

      const stalePropose = await goalAutopilot.executeAgentProposeNextTasks({
        jobId: eval2.jobId!,
        projectId: projectA,
        rawPayload: {
          tasks: [{ title: "旧目标遗留任务", content: "按旧目标执行", dedupe_rationale: "旧修订提案" }],
          summary: "旧修订提案",
        },
      });
      assert.equal(stalePropose.stale, true);
      assert.equal(stalePropose.dispatched_count, 0, "旧修订提案必须新增 0 个画布");
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${eval2.jobId!}::uuid`;

      // 再测旧修订 enter_idle_sleep 不得让新目标休眠
      const eval3 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(eval3.action, "spawned");
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval3.jobId!}::uuid`;
      await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "继续核查 Webhook 与签名重放（修订 v5）" },
      });
      const staleSleep = await goalAutopilot.executeAgentEnterIdleSleep({
        jobId: eval3.jobId!,
        projectId: projectA,
        rawPayload: { reason_code: "goal_achieved", reason_detail: "旧修订以为已完成" },
      });
      assert.equal(staleSleep.stale, true);
      assert.equal(staleSleep.applied, false);
      const afterStaleSleep = await goalAutopilot.readProjectGoalAutopilotView(sql, projectA);
      assert.equal(afterStaleSleep?.current_round?.status, "active", "旧修订休眠不得把新修订标为 achieved");
      assert.equal(afterStaleSleep?.current_round?.sleep_reason_code, null);
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${eval3.jobId!}::uuid`;

      // 8. 正常 goal_achieved + 开启第 2 轮目标保留第 1 轮历史
      const eval4 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(eval4.action, "spawned");
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval4.jobId!}::uuid`;
      const achieved = await goalAutopilot.executeAgentEnterIdleSleep({
        jobId: eval4.jobId!,
        projectId: projectA,
        rawPayload: { reason_code: "goal_achieved", reason_detail: "第一轮目标已完整覆盖并验证。" },
      });
      assert.equal(achieved.status, "achieved");
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${eval4.jobId!}::uuid`;

      const achievedEval = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "project_idle", null);
      assert.equal(achievedEval.action, "skipped");
      assert.equal(achievedEval.reason, "round_not_active");

      const round2Res = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/goal-autopilot/rounds`,
        headers: globalHeaders,
        payload: { goal_text: "第二轮：深入审计供应链依赖与导出接口权限", max_dispatch_per_wake: 2 },
      });
      assert.equal(round2Res.statusCode, 201);
      const round2View = round2Res.json() as ProjectGoalAutopilotResponse;
      assert.equal(round2View.current_round?.round_number, 2);
      assert.equal(round2View.current_round?.autopilot_enabled, true);
      assert.equal(round2View.current_round?.max_dispatch_per_wake, 2);
      assert.equal(round2View.past_rounds.length, 1);
      assert.equal(round2View.past_rounds[0]?.status, "achieved");

      // 9. Phase 2 只读交付摘要（零写入 + project-scope 隔离 + 识别 goal_autodispatch 来源）
      const summaryProjARes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/delivery-summary`,
        headers: globalHeaders,
      });
      assert.equal(summaryProjARes.statusCode, 200);
      const summaryA = summaryProjARes.json() as DeliverySummaryResponse;
      assert.equal(summaryA.scope, "project");
      assert.equal(summaryA.items.some((item) => item.canvas_id === dispatchedCanvasId), true);

      const summaryProjBForbidden = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/delivery-summary`,
        headers: projBHeaders,
      });
      assert.equal(summaryProjBForbidden.statusCode, 403);
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`).catch(() => {});
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
      await rm(blobDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
