import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  deriveTaskGoalCriteria,
  normalizeTaskContract,
  type DeliverySummaryResponse,
  type ProjectGoalAutopilotResponse,
} from "@deepsonar/shared-types";
import { taskContractDigest } from "../../task-outcome-snapshot.js";
import { runGoalSelfHealIntegrationScenarios } from "./goal-self-heal.fixture.test.js";

function makeReadOnlyContract(delivery?: {
  delivery_batch?: string;
  object_key?: string;
  target_asset_id?: string;
  target_version?: string;
  check_item_key?: string;
}) {
  return normalizeTaskContract({
    schema_version: 1,
    template_id: "whitebox",
    template_version: 1,
    objective: "按本期基线执行只读交付核对",
    targets: ["project-release-spec"],
    ...(delivery ? { delivery } : {}),
    scope: ["只读基线核对"],
    exclusions: [],
    acceptance: ["核对指定基线版本并保留可追溯证据"],
    evidence: ["共享资产版本引用与独立评审"],
    stop_conditions: ["遇到权限不足或前置缺失停止"],
    cleanup: [],
    materials: [],
    hypotheses: [],
    allowed_actions: ["read"],
    required_actions: ["read"],
    forbidden_actions: ["write"],
    credential_refs: [],
    prerequisites: [],
  });
}

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("ADR-0034 & Phase 2 delivery summary SQL/HTTP integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("ADR-0034 目标驱动全链路（默认开启/任务数量/等待人工与恢复等待隔离/旧修订防覆写/平台阻塞熔断）与只读交付摘要权限隔离", async () => {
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
        { ingestEvent },
        { freezeGoalReviewAssignment },
        sharedAssets,
        { pausePlatformClaims, resumePlatformClaims },
        goalAutopilot,
        jobAttempts,
        jobLifecycle,
        jobControlRecovery,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../auth.js"),
        import("../../core.js"),
        import("../../task-goal-review-source.js"),
        import("../shared-assets/application.js"),
        import("../platform-claims/store.js"),
        import("../project-goal-autopilot/index.js"),
        import("../job-attempt/index.js"),
        import("../job-lifecycle/index.js"),
        import("../job-control/recovery.js"),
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
      const [projBTokenRow] = await sql<{ id: string }[]>`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('project-b-only', ${projectB}, ${projBTok.prefix}, ${projBTok.hash}, ${["tasks:read"]})
        RETURNING id::text AS id`;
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
      assert.equal(initialView.slots.project_limit, 1);
      assert.equal(initialView.slots.free_slots, 1);

      // 2. 首次填写目标：默认开启自动推进，默认并发任务上限为 1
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
      assert.equal(createdView.current_round?.max_concurrent_tasks, 1);

      // 3. 修改目标时不传 max_concurrent_tasks 保持原值；显式传 2 时更新并递增 revision；传旧字段被严格拒绝
      const legacyFieldRes = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "拒绝旧字段", max_dispatch_per_wake: 2 },
      });
      assert.equal(legacyFieldRes.statusCode, 400);

      const editKeepRes = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "完成认证、支付与订单模块安全审计" },
      });
      assert.equal(editKeepRes.statusCode, 200);
      assert.equal((editKeepRes.json() as ProjectGoalAutopilotResponse).current_round?.revision, 2);
      assert.equal((editKeepRes.json() as ProjectGoalAutopilotResponse).current_round?.max_concurrent_tasks, 1);

      const editCapRes = await app.inject({
        method: "PUT",
        url: `/projects/${projectA}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "完成认证、支付与订单模块安全审计（可并行 2 项）", max_concurrent_tasks: 2 },
      });
      assert.equal(editCapRes.statusCode, 200);
      const rev3View = editCapRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(rev3View.current_round?.revision, 3);
      assert.equal(rev3View.current_round?.max_concurrent_tasks, 2);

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

      // 模拟认领运行中的 goal_dispatcher 并写入进度事件，核对 GET /projects/:id/goal-autopilot 返回实时阶段与最新动态
      await sql`UPDATE jobs SET status = 'running', started_at = now() WHERE id = ${eval1.jobId!}::uuid`;
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, type, payload_json)
        VALUES (${eval1.jobId!}::uuid, 'ev-goal-progress-1', 1, 'progress', '{"message":"正在核对未覆盖的支付回调模块"}'::jsonb)`;
      const inFlightRes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/goal-autopilot`,
        headers: globalHeaders,
      });
      assert.equal(inFlightRes.statusCode, 200);
      const inFlightView = inFlightRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(inFlightView.in_flight_decision_job?.id, eval1.jobId);
      assert.equal(inFlightView.in_flight_decision_job?.status, "running");
      assert.equal(inFlightView.in_flight_decision_job?.trigger_signal, "manual_recheck");
      assert.equal(inFlightView.in_flight_decision_job?.latest_event_message, "正在核对未覆盖的支付回调模块");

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
          summary: "派发支付回调审计任务",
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

      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${eval1.jobId!}::uuid`;
      const postDispatchRes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/goal-autopilot`,
        headers: globalHeaders,
      });
      assert.equal(postDispatchRes.statusCode, 200);
      const postDispatchView = postDispatchRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(postDispatchView.in_flight_decision_job, null);
      assert.equal(postDispatchView.latest_decision?.outcome, "dispatched");
      assert.equal(postDispatchView.latest_decision?.decision_job_status, "succeeded");
      assert.deepEqual(postDispatchView.latest_decision?.dispatched_tasks, [
        { canvas_id: dispatchedCanvasId, title: "审计支付回调签名校验" },
      ]);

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
      const reqId = randomUUID();
      const reqEventId = `evt-${randomUUID()}`;
      const attemptId = randomUUID();
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status)
        VALUES (${attemptId}::uuid, ${dispatchedHubJob.id}::uuid, 1, 'active')`;
      await sql`
        INSERT INTO events (job_id, event_id, job_seq, attempt_id, type, payload_json)
        VALUES (
          ${dispatchedHubJob.id}::uuid, ${reqEventId}, 1, ${attemptId}::uuid,
          'human_request', ${sql.json({ reason: "需要测试环境只读凭据" } as never)}
        )`;
      await sql`
        INSERT INTO human_requests (
          id, source_event_id, project_id, canvas_id, job_id, attempt_id, payload_json, status
        ) VALUES (
          ${reqId}::uuid, ${reqEventId}, ${projectA}::uuid, ${dispatchedCanvasId}, ${dispatchedHubJob.id}::uuid,
          ${attemptId}::uuid, ${sql.json({ reason: "需要测试环境只读凭据" } as never)}, 'open'
        )`;
      const realWaitView = await goalAutopilot.readProjectGoalAutopilotView(sql, projectA);
      assert.equal(realWaitView?.slots.occupied_slots, 0, "waiting_human 不占并发槽位");
      assert.equal(realWaitView?.slots.free_slots, 2);
      assert.equal(realWaitView?.slots.waiting_human_count, 1);
      assert.equal(realWaitView?.waiting_human_tasks.length, 1);
      assert.equal(realWaitView?.waiting_human_tasks[0]?.canvas_id, dispatchedCanvasId);

      // 结清 step 6 插入的模拟人工请求与作业状态，避免残留 waiting_human 污染后续 7a–7d 目标态断言
      await sql`UPDATE human_requests SET status = 'answered' WHERE id = ${reqId}::uuid`;
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${dispatchedHubJob.id}::uuid`;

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
        rawPayload: {
          reason_code: "goal_achieved",
          reason_detail: "旧修订以为已完成",
          achievement_basis: {
            kind: "deliverable_completed",
            completed_canvas_ids: [dispatchedCanvasId],
          },
        },
      });
      assert.equal(staleSleep.stale, true);
      assert.equal(staleSleep.applied, false);
      const afterStaleSleep = await goalAutopilot.readProjectGoalAutopilotView(sql, projectA);
      assert.equal(afterStaleSleep?.current_round?.status, "active", "旧修订休眠不得把新修订标为 achieved");
      assert.equal(afterStaleSleep?.current_round?.sleep_reason_code, null);
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${eval3.jobId!}::uuid`;

      // 7b. 新材料发布早于旧休眠返回：旧 goal_dispatcher 基于状态 A 返回 enter_idle_sleep 时不得把最新状态 B 标为已休眠
      const snapBeforeAsset = await goalAutopilot.readProjectAutopilotSnapshot(sql, projectA);
      assert.ok(snapBeforeAsset?.stateFingerprint);
      const evalAssetRace = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(evalAssetRace.action, "spawned");
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${evalAssetRace.jobId!}::uuid`;

      // 调度运行期间发布新的项目共享资产（状态指纹从 A 变为 B）
      const assetSha = "b".repeat(64);
      const assetId = randomUUID();
      const assetVersionId = randomUUID();
      await sql`
        INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri)
        VALUES (${assetSha}, 16, 'application/json', ${`shared-assets/sha256/${assetSha}`})`;
      await sql`
        INSERT INTO shared_assets (id, scope_type, project_id, logical_key, origin, status, current_version)
        VALUES (${assetId}::uuid, 'project', ${projectA}::uuid, 'specs/webhook-auth.json', 'human', 'active', 1)`;
      await sql`
        INSERT INTO shared_asset_versions (id, asset_id, version, content_sha256, bytes, content_type, origin)
        VALUES (${assetVersionId}::uuid, ${assetId}::uuid, 1, ${assetSha}, 16, 'application/json', 'human')`;

      const snapAfterAsset = await goalAutopilot.readProjectAutopilotSnapshot(sql, projectA);
      assert.ok(snapAfterAsset?.stateFingerprint);
      assert.notEqual(snapAfterAsset.stateFingerprint, snapBeforeAsset.stateFingerprint, "新共享资产必须改变状态指纹");

      // 在途期间收到的材料通知因串行锁被跳过
      const skippedWhileInFlight = await goalAutopilot.evaluateProjectGoalAutopilot(
        sql,
        projectA,
        "asset_published",
        null,
      );
      assert.equal(skippedWhileInFlight.action, "skipped");
      assert.equal(skippedWhileInFlight.reason, "in_flight_decision");

      // 旧调度任务随后按状态 A 提交 enter_idle_sleep：必须识别为过期并丢弃，不得写入 B 的休眠指纹
      const staleFingerprintSleep = await goalAutopilot.executeAgentEnterIdleSleep({
        jobId: evalAssetRace.jobId!,
        projectId: projectA,
        rawPayload: { reason_code: "insufficient_inputs", reason_detail: "状态 A 缺少 Webhook 规范材料" },
      });
      assert.equal(staleFingerprintSleep.stale, true);
      assert.equal(staleFingerprintSleep.applied, false);
      assert.equal(staleFingerprintSleep.reason_code, "stale_state_fingerprint");

      const roundAfterStaleFp = await goalAutopilot.readProjectAutopilotSnapshot(sql, projectA);
      assert.equal(roundAfterStaleFp?.currentRound?.sleep_state_fingerprint, null, "过期休眠不得覆盖最新状态 B 的休眠指纹");

      // 模拟旧有效决策已过冷却期，仅本次刚写入的 stale_state_fingerprint 记录仍在当前时刻
      await sql`
        UPDATE project_autodispatch_decisions
        SET created_at = now() - interval '60 seconds'
        WHERE project_id = ${projectA}::uuid
          AND reason_code IS DISTINCT FROM 'stale_state_fingerprint'`;
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${evalAssetRace.jobId!}::uuid`;
      await sql.begin(async (tx) => {
        await goalAutopilot.onGoalDispatcherJobTerminal(
          tx as unknown as typeof sql,
          { id: evalAssetRace.jobId!, project_id: projectA },
          "succeeded",
        );
      });

      // 终态后立即以非强制信号重评状态 B：不得被 sleep_fingerprint_unchanged 或自身过期记录冷却阻塞
      const rewakeOnStateB = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "project_idle", null);
      assert.equal(rewakeOnStateB.action, "spawned");
      const [rewakeJob] = await sql<{
        payload_json: {
          state_fingerprint?: string;
          project_summary?: { active_shared_assets?: Array<{ logical_key: string }> };
        };
      }[]>`SELECT payload_json FROM jobs WHERE id = ${rewakeOnStateB.jobId!}::uuid`;
      assert.equal(rewakeJob?.payload_json?.state_fingerprint, snapAfterAsset.stateFingerprint);
      assert.equal(
        rewakeJob?.payload_json?.project_summary?.active_shared_assets?.some((a) => a.logical_key === "specs/webhook-auth.json"),
        true,
        "重评任务摘要必须包含已发布的新共享资产",
      );
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${rewakeOnStateB.jobId!}::uuid`;

      // 7c. 加锁前并发发布材料窗口：preSnapshot 读完后、获取咨询锁前发布新资产，锁内建单必须同时包含新摘要与新指纹
      const locker = (await import("postgres")).default(targetUrl.toString(), { max: 1 });
      try {
        await locker`SELECT pg_advisory_lock(883401, hashtext(${projectA}))`;
        const pendingEval = goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
        // 等待 evaluateProjectGoalAutopilot 完成 preSnapshot 并阻塞在当前项目的 pg_advisory_xact_lock 上
        let observedLockWait = false;
        const waitDeadline = Date.now() + 5_000;
        while (Date.now() < waitDeadline) {
          const [waiting] = await locker<{ cnt: number }[]>`
            SELECT COUNT(*)::int AS cnt
            FROM pg_locks
            WHERE locktype = 'advisory'
              AND classid = 883401
              AND objid::bigint = CASE
                WHEN hashtext(${projectA}) < 0 THEN hashtext(${projectA})::bigint + 4294967296
                ELSE hashtext(${projectA})::bigint
              END
              AND NOT granted`;
          if (Number(waiting?.cnt ?? 0) > 0) {
            observedLockWait = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(observedLockWait, true, "必须先观察到当前项目的咨询锁等待后再发布新共享资产");

        const raceAssetSha = "c".repeat(64);
        const raceAssetId = randomUUID();
        const raceVersionId = randomUUID();
        await locker`
          INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri)
          VALUES (${raceAssetSha}, 24, 'application/json', ${`shared-assets/sha256/${raceAssetSha}`})`;
        await locker`
          INSERT INTO shared_assets (id, scope_type, project_id, logical_key, origin, status, current_version)
          VALUES (${raceAssetId}::uuid, 'project', ${projectA}::uuid, 'specs/pre-lock-race.json', 'human', 'active', 1)`;
        await locker`
          INSERT INTO shared_asset_versions (id, asset_id, version, content_sha256, bytes, content_type, origin)
          VALUES (${raceVersionId}::uuid, ${raceAssetId}::uuid, 1, ${raceAssetSha}, 24, 'application/json', 'human')`;
        await locker`SELECT pg_advisory_unlock(883401, hashtext(${projectA}))`;

        const raceResult = await pendingEval;
        assert.equal(raceResult.action, "spawned");
        const snapWithTwoAssets = await goalAutopilot.readProjectAutopilotSnapshot(sql, projectA);
        const [raceJob] = await sql<{
          payload_json: {
            state_fingerprint?: string;
            project_summary?: { active_shared_assets?: Array<{ logical_key: string }> };
          };
        }[]>`SELECT payload_json FROM jobs WHERE id = ${raceResult.jobId!}::uuid`;
        assert.equal(raceJob?.payload_json?.state_fingerprint, snapWithTwoAssets?.stateFingerprint);
        assert.equal(
          raceJob?.payload_json?.project_summary?.active_shared_assets?.some((a) => a.logical_key === "specs/pre-lock-race.json"),
          true,
          "加锁前发布的新共享资产必须进入锁内生成的 project_summary，不得复用过期 preSnapshot 摘要",
        );
        await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${raceResult.jobId!}::uuid`;
      } finally {
        await locker`SELECT pg_advisory_unlock_all()`.catch(() => {});
        await locker.end({ timeout: 5 }).catch(() => {});
      }

      // 7d. goal_dispatcher 因缺少输入休眠进入 waiting_human 后，人工经 POST /goal-autopilot/messages 补充回复：
      //     清空休眠指纹、绕过冷却立即唤醒新 goal_dispatcher 且将本轮 goal_messages 注入其只读摘要；同时验证幂等与跨项目隔离。
      const evalNeedHuman = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(evalNeedHuman.action, "spawned");
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${evalNeedHuman.jobId!}::uuid`;
      await goalAutopilot.executeAgentEnterIdleSleep({
        jobId: evalNeedHuman.jobId!,
        projectId: projectA,
        rawPayload: {
          reason_code: "insufficient_inputs",
          reason_detail: "缺少测试账号凭据引用，请补充后再继续自动派发。",
        },
      });
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${evalNeedHuman.jobId!}::uuid`;

      const beforeReplyView = (await app.inject({
        method: "GET",
        url: `/projects/${projectA}/goal-autopilot`,
        headers: globalHeaders,
      })).json() as ProjectGoalAutopilotResponse;
      assert.equal(beforeReplyView.ui_mode, "waiting_human");
      assert.equal(beforeReplyView.current_round?.sleep_reason_code, "insufficient_inputs");

      const replyMessageId = randomUUID();
      const replyRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/goal-autopilot/messages`,
        headers: globalHeaders,
        payload: {
          message_id: replyMessageId,
          goal_round_id: beforeReplyView.current_round!.id,
          body: "已使用测试凭据 ref-staging-01，优先核查支付回调验签。",
        },
      });
      assert.equal(replyRes.statusCode, 201, replyRes.payload);
      const afterReplyView = replyRes.json() as ProjectGoalAutopilotResponse;
      assert.equal(afterReplyView.ui_mode, "active");
      assert.equal(afterReplyView.current_round?.sleep_reason_code, null);
      assert.equal(afterReplyView.messages.length, 1);
      assert.equal(afterReplyView.messages[0]?.id, replyMessageId);
      assert.match(afterReplyView.messages[0]?.body ?? "", /ref-staging-01/);

      // 幂等重放返回 200 且不重复插表；跨项目 token 被 403 拒绝
      const replayReplyRes = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/goal-autopilot/messages`,
        headers: globalHeaders,
        payload: {
          message_id: replyMessageId,
          goal_round_id: beforeReplyView.current_round!.id,
          body: "已使用测试凭据 ref-staging-01，优先核查支付回调验签。",
        },
      });
      assert.equal(replayReplyRes.statusCode, 200);
      assert.equal((replayReplyRes.json() as ProjectGoalAutopilotResponse).messages.length, 1);

      const crossProjectReply = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/goal-autopilot/messages`,
        headers: projBHeaders,
        payload: { body: "越权回复" },
      });
      assert.equal(crossProjectReply.statusCode, 403);

      // 只读 token（仅 tasks:read）不得发送补充回复
      const readOnlyTok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('proj-a-readonly', ${projectA}, ${readOnlyTok.prefix}, ${readOnlyTok.hash}, ${["tasks:read"]})`;
      const readOnlyReply = await app.inject({
        method: "POST",
        url: `/projects/${projectA}/goal-autopilot/messages`,
        headers: { authorization: `Bearer ${readOnlyTok.plaintext}` },
        payload: { body: "只读 token 不应写入" },
      });
      assert.equal(readOnlyReply.statusCode, 403);

      // write-only token（仅 tasks:write，无 tasks:read）在独立项目 C 上调用 4 个写路由仅返回最小回执（view_omitted: true），不得泄露正文/历史/槽位
      const projectC = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectC}, 'Project Gamma WriteOnly', ${sql.json({ rules: { maxConcurrentJobs: 1 } } as never)})`;
      const writeOnlyTok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('proj-c-writeonly', ${projectC}, ${writeOnlyTok.prefix}, ${writeOnlyTok.hash}, ${["tasks:write"]})`;
      const writeOnlyHeaders = { authorization: `Bearer ${writeOnlyTok.plaintext}` };

      const writeOnlyGet = await app.inject({
        method: "GET",
        url: `/projects/${projectC}/goal-autopilot`,
        headers: writeOnlyHeaders,
      });
      assert.equal(writeOnlyGet.statusCode, 403);

      const assertMinimalReceipt = (payload: Record<string, unknown>, label: string) => {
        assert.equal(payload.view_omitted, true, `${label} 必须返回最小回执`);
        for (const forbidden of ["messages", "sent_by", "goal_text", "decisions", "past_rounds", "slots", "waiting_human_tasks"]) {
          assert.equal(forbidden in payload, false, `${label} 不得包含 ${forbidden}`);
        }
      };

      const woGoal = await app.inject({
        method: "PUT",
        url: `/projects/${projectC}/goal-autopilot/goal`,
        headers: writeOnlyHeaders,
        payload: { goal_text: "write-only 初始目标" },
      });
      assert.equal(woGoal.statusCode, 201, woGoal.payload);
      assertMinimalReceipt(woGoal.json() as Record<string, unknown>, "PUT /goal");

      const woMsg = await app.inject({
        method: "POST",
        url: `/projects/${projectC}/goal-autopilot/messages`,
        headers: writeOnlyHeaders,
        payload: { body: "write-only 补充消息" },
      });
      assert.equal(woMsg.statusCode, 201, woMsg.payload);
      assertMinimalReceipt(woMsg.json() as Record<string, unknown>, "POST /messages");

      const woState = await app.inject({
        method: "PATCH",
        url: `/projects/${projectC}/goal-autopilot/state`,
        headers: writeOnlyHeaders,
        payload: { action: "pause" },
      });
      assert.equal(woState.statusCode, 200, woState.payload);
      assertMinimalReceipt(woState.json() as Record<string, unknown>, "PATCH /state");

      const woRound = await app.inject({
        method: "POST",
        url: `/projects/${projectC}/goal-autopilot/rounds`,
        headers: writeOnlyHeaders,
        payload: { goal_text: "write-only 新轮次目标" },
      });
      assert.equal(woRound.statusCode, 201, woRound.payload);
      assertMinimalReceipt(woRound.json() as Record<string, unknown>, "POST /rounds");

      // 审计日志不得写入消息正文
      const auditRows = await sql<{ after_json: unknown }[]>`
        SELECT after_json FROM audit_logs
        WHERE project_id IN (${projectA}::uuid, ${projectC}::uuid) AND action = 'project_goal.reply'`;
      assert.ok(auditRows.length >= 2);
      for (const row of auditRows) {
        const serialized = JSON.stringify(row.after_json ?? {});
        assert.equal(serialized.includes("ref-staging-01"), false, "审计日志不得包含消息正文");
        assert.equal(serialized.includes("write-only 补充消息"), false, "审计日志不得包含消息正文");
      }

      // 清理独立项目 C 的任务、目标轮次与令牌（保留仅追加审计与项目壳，避免影响 step 8b 定时补扫轮转断言）
      await sql`DELETE FROM jobs WHERE project_id = ${projectC}::uuid`;
      await sql`DELETE FROM project_goal_rounds WHERE project_id = ${projectC}::uuid`;
      await sql`DELETE FROM api_tokens WHERE project_id = ${projectC}::uuid`;
      const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
      await deleteProjectsLeavingAuditShells(sql, [projectC]);

      // 立即以 human_replied 触发评估（即便距上次休眠不足 15s 冷却）：必须立即派生新 goal_dispatcher 并带上 goal_messages
      const wakeAfterReply = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "human_replied", null);
      assert.equal(wakeAfterReply.action, "spawned");
      const [replyAwakeJob] = await sql<{
        payload_json: {
          project_summary?: { goal_messages?: Array<{ id: string; body: string }> };
        };
      }[]>`SELECT payload_json FROM jobs WHERE id = ${wakeAfterReply.jobId!}::uuid`;
      assert.equal(
        replyAwakeJob?.payload_json?.project_summary?.goal_messages?.some(
          (m) => m.id === replyMessageId && m.body.includes("ref-staging-01"),
        ),
        true,
        "新唤醒的 goal_dispatcher 摘要必须包含本轮人工补充回复",
      );
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${wakeAfterReply.jobId!}::uuid`;

      // 8. 正常 goal_achieved（deliverable_completed）+ 开启第 2 轮目标保留第 1 轮历史
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        SELECT ${dispatchedCanvasId}, 'root', '审计支付回调签名校验', 'succeeded', ${sql.json({} as never)}
        WHERE NOT EXISTS (
          SELECT 1 FROM canvas_nodes WHERE canvas_id = ${dispatchedCanvasId} AND node_type = 'root'
        )`;
      await sql`
        UPDATE canvas_nodes
        SET status = 'succeeded', updated_at = now()
        WHERE canvas_id = ${dispatchedCanvasId} AND node_type = 'root'`;
      const eval4 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectA, "manual_recheck", null);
      assert.equal(eval4.action, "spawned");
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval4.jobId!}::uuid`;
      const achieved = await goalAutopilot.executeAgentEnterIdleSleep({
        jobId: eval4.jobId!,
        projectId: projectA,
        rawPayload: {
          reason_code: "goal_achieved",
          reason_detail: "第一轮目标已完整覆盖并验证。",
          achievement_basis: {
            kind: "deliverable_completed",
            completed_canvas_ids: [dispatchedCanvasId],
          },
        },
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
        payload: { goal_text: "第二轮：深入审计供应链依赖与导出接口权限", max_concurrent_tasks: 2 },
      });
      assert.equal(round2Res.statusCode, 201);
      const round2View = round2Res.json() as ProjectGoalAutopilotResponse;
      assert.equal(round2View.current_round?.round_number, 2);
      assert.equal(round2View.current_round?.autopilot_enabled, true);
      assert.equal(round2View.current_round?.max_concurrent_tasks, 2);
      assert.equal(round2View.past_rounds.length, 1);
      assert.equal(round2View.past_rounds[0]?.status, "achieved");

      // 8b. 定时补扫按 (updated_at, id) 微秒键集分页轮转：固定非整毫秒时间，前排项目休眠不变时不得重复命中也不得饿死后排项目
      const snapA = await goalAutopilot.readProjectAutopilotSnapshot(sql, projectA);
      assert.ok(snapA?.currentRound && snapA.stateFingerprint);
      await sql`
        UPDATE project_goal_rounds
        SET sleep_reason_code = 'waiting_human',
            sleep_reason_detail = '前排项目持续休眠',
            sleep_state_fingerprint = ${snapA.stateFingerprint},
            updated_at = '2026-01-01T00:00:00.123456Z'::timestamptz
        WHERE id = ${snapA.currentRound.id}::uuid`;

      const setGoalB = await app.inject({
        method: "PUT",
        url: `/projects/${projectB}/goal-autopilot/goal`,
        headers: globalHeaders,
        payload: { goal_text: "后排项目待评估目标", max_concurrent_tasks: 1 },
      });
      assert.equal(setGoalB.statusCode, 201, setGoalB.payload);
      const page1 = await goalAutopilot.sweepActiveProjectGoalAutopilot(sql, { pageSize: 1 });
      assert.equal(page1.scanned, 1);
      assert.deepEqual(page1.scannedProjectIds, [projectA], "第 1 页必须命中前排休眠项目 A");
      assert.equal(page1.spawned, 0, "前排休眠项目应被跳过");
      assert.ok(page1.nextCursor, "仍有靠后项目时必须返回下一页游标");
      assert.match(page1.nextCursor.updatedAt, /\.123456/, "游标必须保留微秒精度");

      const page2 = await goalAutopilot.sweepActiveProjectGoalAutopilot(sql, {
        pageSize: 1,
        cursor: page1.nextCursor,
      });
      assert.equal(page2.scanned, 1);
      assert.deepEqual(page2.scannedProjectIds, [projectB], "第 2 页必须跨过微秒时间戳命中后排项目 B");
      assert.equal(page2.spawned, 1, "第 2 页必须扫描并唤醒靠后项目");
      assert.equal(page2.nextCursor, null, "到达末尾后游标归零以供下轮循环");

      // 8c. goal_dispatcher 快照零共享资产隔离 + 非 finalize 失败/取消闭环（无 unknown 泄漏 + 3 次熔断停机）
      const [spawnedBJob] = await sql<{
        id: string;
        agent_snapshot_json: {
          shared_assets?: unknown[];
          shared_assets_isolation_mode?: string;
          shared_assets_policy?: { allow_initial_delivery?: boolean; can_list_catalog?: boolean; can_request_assets?: boolean };
        };
        payload_json: unknown;
      }[]>`
        SELECT id::text AS id, agent_snapshot_json, payload_json
        FROM jobs
        WHERE project_id = ${projectB}::uuid AND type = 'goal_dispatcher'
        ORDER BY created_at DESC
        LIMIT 1`;
      assert.ok(spawnedBJob);
      assert.deepEqual(spawnedBJob.agent_snapshot_json.shared_assets, [], "goal_dispatcher 快照不得冻结无用项目共享资产");
      assert.equal(spawnedBJob.agent_snapshot_json.shared_assets_isolation_mode, "system_asset_free");
      assert.equal(spawnedBJob.agent_snapshot_json.shared_assets_policy?.allow_initial_delivery, false);

      // 模拟第 1 次失败：pre-launch 异常前先结算未启动 agent_run，再 failExecution + onGoalDispatcherJobTerminal
      const attB1 = await jobAttempts.createOrGetActiveAttempt(sql, spawnedBJob.id, { agent_cli: "pi" }, {});
      const attB1Id = String(attB1.id);
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${spawnedBJob.id}::uuid`;
      await jobAttempts.beginEffect(sql, attB1Id, {
        effectId: `agent_run:${String(attB1.attempt_no)}`,
        kind: "agent_run",
        intent: { runner: "real", job_type: "goal_dispatcher" },
      });
      await sql.begin(async (txRaw) => {
        const tx = txRaw as unknown as typeof sql;
        assert.equal(await jobLifecycle.lockActiveExecution(tx, spawnedBJob.id, attB1Id), true);
        await jobAttempts.settleUnstartedAgentRunEffect(tx, attB1Id, `agent_run:${String(attB1.attempt_no)}`, "SIMULATED_PRELAUNCH_ERROR");
        const failedRow = await jobLifecycle.createSqlJobLifecycleApplication(tx).failExecution(
          spawnedBJob.id,
          attB1Id,
          "SIMULATED_PRELAUNCH_ERROR",
          { reason: "exception" },
        );
        assert.ok(failedRow);
        await goalAutopilot.onGoalDispatcherJobTerminal(
          tx,
          { id: spawnedBJob.id, project_id: projectB, payload_json: spawnedBJob.payload_json },
          "failed",
          "SIMULATED_PRELAUNCH_ERROR",
        );
      });
      const [effB1] = await sql<{ status: string; settlement_json: { result?: string; external_effect?: boolean } }[]>`
        SELECT status, settlement_json FROM job_attempt_effects
        WHERE attempt_id = ${attB1Id}::uuid AND effect_kind = 'agent_run'`;
      assert.equal(effB1?.status, "settled", "pre-launch 失败不得遗留 unknown agent_run");
      assert.equal(effB1?.settlement_json?.result, "never_started");
      assert.equal(effB1?.settlement_json?.external_effect, false);
      assert.equal((await goalAutopilot.readProjectGoalAutopilotView(sql, projectB))?.current_round?.consecutive_no_progress, 1);

      // 模拟第 2 次失败：通过 cancelJob（返回行不含 payload_json）+ recoverCancelledDerivedJob 收口
      const evalB2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectB, "manual_recheck", null);
      assert.equal(evalB2.action, "spawned");
      const cancelledB2 = await jobLifecycle.createSqlJobLifecycleApplication().cancelJob(evalB2.jobId!, "operator_cancel");
      assert.ok(cancelledB2);
      await jobControlRecovery.recoverCancelledDerivedJob(cancelledB2, "operator_cancel");
      assert.equal((await goalAutopilot.readProjectGoalAutopilotView(sql, projectB))?.current_round?.consecutive_no_progress, 2);

      // 模拟第 3 次失败后，下一次评估必须熔断为 halted_no_progress，停止无限派发
      const evalB3 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectB, "manual_recheck", null);
      assert.equal(evalB3.action, "spawned");
      await sql.begin(async (txRaw) => {
        const tx = txRaw as unknown as typeof sql;
        await tx`UPDATE jobs SET status = 'timeout', finished_at = now(), error = 'reaper_timeout' WHERE id = ${evalB3.jobId!}::uuid`;
        await goalAutopilot.onGoalDispatcherJobTerminal(tx, { id: evalB3.jobId! }, "timeout", "reaper_timeout");
      });
      const haltedB = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectB, "project_idle", null);
      assert.equal(haltedB.action, "halted_no_progress", "连续 3 次非 finalize 终态失败后必须触发无进展停机熔断");
      const viewAfterHaltB = await goalAutopilot.readProjectGoalAutopilotView(sql, projectB);
      assert.equal(viewAfterHaltB?.current_round?.sleep_reason_code, "no_progress_halted");
      assert.equal(viewAfterHaltB?.decisions.filter((d) => d.outcome === "failed").length, 3);

      // 8c. 同轮修改目标递增 revision 后，旧版在途 goal_dispatcher 超时不得污染新版 consecutive_no_progress，且重复回调幂等
      await goalAutopilot.upsertProjectGoal(sql, projectB, {
        goal_text: "修订目标 v2：验证旧版调度任务超时不计入新版无进展次数",
        max_concurrent_tasks: 1,
      }, "operator");
      const evalBRev2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectB, "goal_updated", null);
      assert.equal(evalBRev2.action, "spawned");
      await goalAutopilot.upsertProjectGoal(sql, projectB, {
        goal_text: "修订目标 v3：旧版任务仍在途时再次修改同轮目标",
        max_concurrent_tasks: 1,
      }, "operator");
      await sql.begin(async (txRaw) => {
        const tx = txRaw as unknown as typeof sql;
        await tx`UPDATE jobs SET status = 'timeout', finished_at = now(), error = 'stale_reaper_timeout' WHERE id = ${evalBRev2.jobId!}::uuid`;
        await goalAutopilot.onGoalDispatcherJobTerminal(tx, { id: evalBRev2.jobId! }, "timeout", "stale_reaper_timeout");
        await goalAutopilot.onGoalDispatcherJobTerminal(tx, { id: evalBRev2.jobId! }, "timeout", "stale_reaper_timeout");
      });
      const viewAfterStaleTimeout = await goalAutopilot.readProjectGoalAutopilotView(sql, projectB);
      assert.equal(viewAfterStaleTimeout?.current_round?.revision, 3);
      assert.equal(viewAfterStaleTimeout?.current_round?.consecutive_no_progress, 0, "旧版超时不得递增新版无进展计数");
      const staleDecisions = (viewAfterStaleTimeout?.decisions ?? []).filter(
        (d) => d.decision_job_id === evalBRev2.jobId,
      );
      assert.equal(staleDecisions.length, 1, "重复终态回调不得重复记账");
      assert.equal(staleDecisions[0]?.goal_revision, 2);
      assert.equal(staleDecisions[0]?.outcome, "skipped_no_change");
      assert.equal(staleDecisions[0]?.reason_code, "stale_goal_revision");

      // 8d. P0-3a: goal_dispatcher 摘要仅包含已确认且按簇/duplicate_of 去重的发现，不泄漏未验证、rejected_fp 或跨项目记录
      const projectFindings = randomUUID();
      const canvasC = `canvas-p03a-${randomUUID().slice(0, 8)}`;
      const jobC = randomUUID();
      const canvasBTemp = `canvas-p03a-b-${randomUUID().slice(0, 8)}`;
      const jobBTemp = randomUUID();
      try {
        await sql`
          INSERT INTO projects (id, name, config_json)
          VALUES (${projectFindings}::uuid, 'Project Gamma Confirmed Findings', ${sql.json({ rules: { maxConcurrentJobs: 2 } } as never)})`;
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json)
          VALUES
            (${canvasC}, ${projectFindings}::uuid, 'Gamma Audit Canvas', ${sql.json({} as never)}),
            (${canvasBTemp}, ${projectB}::uuid, 'Beta Isolation Canvas', ${sql.json({} as never)})`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
          VALUES
            (${canvasC}, 'root', 'Gamma Audit Canvas', 'succeeded', ${sql.json({} as never)}),
            (${canvasBTemp}, 'root', 'Beta Isolation Canvas', 'succeeded', ${sql.json({} as never)})`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES
            (${jobC}::uuid, ${projectFindings}::uuid, ${canvasC}, 'audit', 'succeeded', ${sql.json({} as never)}),
            (${jobBTemp}::uuid, ${projectB}::uuid, ${canvasBTemp}, 'audit', 'succeeded', ${sql.json({} as never)})`;

        const insertFinding = async (params: {
          projectId: string;
          jobId: string;
          title: string;
          severity: string;
          verifyStatus: string;
          disposition?: string;
          duplicateOf?: string | null;
          createdAtOffsetSeconds?: number;
        }): Promise<string> => {
          const offsetSec = params.createdAtOffsetSeconds ?? 0;
          const [row] = await sql<{ id: string }[]>`
            INSERT INTO findings (
              project_id, job_id, fingerprint, title, severity, verify_status, disposition, duplicate_of, created_at
            ) VALUES (
              ${params.projectId}::uuid,
              ${params.jobId}::uuid,
              ${`fp-p03a-${randomUUID()}`},
              ${params.title},
              ${params.severity},
              ${params.verifyStatus},
              ${params.disposition ?? "open"},
              ${params.duplicateOf ?? null},
              now() + make_interval(secs => ${offsetSec})
            )
            RETURNING id::text AS id`;
          return row.id;
        };

        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Pending Finding", severity: "critical", verifyStatus: "pending", createdAtOffsetSeconds: 10 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Verifying Finding", severity: "high", verifyStatus: "verifying", createdAtOffsetSeconds: 11 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Needs Human Finding", severity: "high", verifyStatus: "needs_human", createdAtOffsetSeconds: 12 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Refuted Finding", severity: "medium", verifyStatus: "refuted", createdAtOffsetSeconds: 13 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "False Positive Finding", severity: "low", verifyStatus: "false_positive", createdAtOffsetSeconds: 14 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Inconclusive Finding", severity: "medium", verifyStatus: "inconclusive", createdAtOffsetSeconds: 15 });
        const fRejFp = await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Confirmed But Rejected FP", severity: "critical", verifyStatus: "confirmed", disposition: "rejected_fp", createdAtOffsetSeconds: 16 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Dup Of Rejected FP", severity: "critical", verifyStatus: "confirmed", disposition: "duplicate", duplicateOf: fRejFp, createdAtOffsetSeconds: 17 });

        // Cluster C1: 2 confirmed findings (canonical + non-canonical) -> collapse to 1 (canonical wins)
        const fC1Canon = await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Cluster 1 Canonical Confirmed", severity: "medium", verifyStatus: "confirmed", createdAtOffsetSeconds: 20 });
        const fC1Dup = await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Cluster 1 Member Confirmed", severity: "high", verifyStatus: "confirmed", createdAtOffsetSeconds: 21 });
        const clusterC1 = randomUUID();
        await sql`
          INSERT INTO finding_dedupe_clusters (id, canvas_id, project_id, canonical_finding_id)
          VALUES (${clusterC1}::uuid, ${canvasC}, ${projectFindings}::uuid, ${fC1Canon}::uuid)`;
        await sql`
          INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical)
          VALUES
            (${fC1Canon}::uuid, ${projectFindings}::uuid, ${canvasC}, ${clusterC1}::uuid, ${fC1Canon}::uuid, true),
            (${fC1Dup}::uuid, ${projectFindings}::uuid, ${canvasC}, ${clusterC1}::uuid, ${fC1Canon}::uuid, false)`;

        // Cluster C2: canonical is pending, non-canonical member is confirmed -> must NOT be dropped
        const fC2CanonPending = await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Cluster 2 Canonical Pending", severity: "high", verifyStatus: "pending", createdAtOffsetSeconds: 30 });
        const fC2MemberConfirmed = await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Cluster 2 Member Confirmed", severity: "high", verifyStatus: "confirmed", createdAtOffsetSeconds: 31 });
        const clusterC2 = randomUUID();
        await sql`
          INSERT INTO finding_dedupe_clusters (id, canvas_id, project_id, canonical_finding_id)
          VALUES (${clusterC2}::uuid, ${canvasC}, ${projectFindings}::uuid, ${fC2CanonPending}::uuid)`;
        await sql`
          INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical)
          VALUES
            (${fC2CanonPending}::uuid, ${projectFindings}::uuid, ${canvasC}, ${clusterC2}::uuid, ${fC2CanonPending}::uuid, true),
            (${fC2MemberConfirmed}::uuid, ${projectFindings}::uuid, ${canvasC}, ${clusterC2}::uuid, ${fC2CanonPending}::uuid, false)`;

        // Human duplicate pair without research row -> collapse to primary confirmed finding
        const fPrimary = await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Primary Human Pair Confirmed", severity: "low", verifyStatus: "confirmed", createdAtOffsetSeconds: 40 });
        await insertFinding({ projectId: projectFindings, jobId: jobC, title: "Human Duplicate Confirmed", severity: "critical", verifyStatus: "confirmed", disposition: "duplicate", duplicateOf: fPrimary, createdAtOffsetSeconds: 41 });

        // Cross-project confirmed finding in projectB must not leak into projectFindings summary
        await insertFinding({ projectId: projectB, jobId: jobBTemp, title: "Cross Project Secret Confirmed", severity: "critical", verifyStatus: "confirmed", createdAtOffsetSeconds: 50 });

        await goalAutopilot.upsertProjectGoal(sql, projectFindings, {
          goal_text: "验证 P0-3a 已确认与去重发现摘要",
          max_concurrent_tasks: 1,
        }, "operator");
        const evalC = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectFindings, "manual_recheck", null);
        assert.equal(evalC.action, "spawned");
        const [jobCDispatcher] = await sql<{
          payload_json: {
            project_summary?: {
              recent_findings?: unknown;
              findings_summary?: {
                confirmed_distinct_clusters: number;
                confirmed_raw_count: number;
                active_confirmed_distinct_clusters: number;
                archived_confirmed_distinct_clusters: number;
                active_confirmed_by_severity: { critical: number; high: number; medium: number; low: number; unset: number };
                current_round: {
                  round_id: string;
                  round_number: number;
                  round_started_at: string;
                  dispatched_canvas_count: number;
                  completed_canvas_count: number;
                  active_confirmed_distinct_clusters: number;
                  active_confirmed_by_severity: { critical: number; high: number; medium: number; low: number; unset: number };
                } | null;
                pending_or_verifying_count: number;
                needs_human_count: number;
                refuted_or_false_positive_count: number;
                inconclusive_count: number;
                truncated: boolean;
              };
              recent_confirmed_findings?: Array<{
                id: string;
                title: string;
                verify_status: string;
                disposition: string;
                in_current_round: boolean;
                canvas_id: string | null;
                dedupe_cluster_id: string | null;
                cluster_confirmed_count: number;
              }>;
            };
          };
        }[]>`SELECT payload_json FROM jobs WHERE id = ${evalC.jobId!}::uuid`;

        const summaryC = jobCDispatcher?.payload_json?.project_summary;
        assert.ok(summaryC, "goal_dispatcher 必须携带 project_summary");
        assert.equal("recent_findings" in summaryC, false, "不得保留旧 recent_findings 字段");
        assert.ok(summaryC.findings_summary?.current_round, "存在当前轮次时必须返回 current_round");
        assert.equal(summaryC.findings_summary?.current_round?.round_number, 1);
        assert.equal(summaryC.findings_summary?.current_round?.dispatched_canvas_count, 0);
        assert.equal(summaryC.findings_summary?.current_round?.completed_canvas_count, 0);
        assert.equal(summaryC.findings_summary?.current_round?.active_confirmed_distinct_clusters, 3);
        assert.deepEqual(summaryC.findings_summary?.current_round?.active_confirmed_by_severity, { critical: 1, high: 2, medium: 0, low: 0, unset: 0 });
        assert.deepEqual(summaryC.findings_summary, {
          confirmed_distinct_clusters: 3,
          confirmed_raw_count: 5,
          active_confirmed_distinct_clusters: 3,
          archived_confirmed_distinct_clusters: 0,
          active_confirmed_by_severity: { critical: 1, high: 2, medium: 0, low: 0, unset: 0 },
          current_round: summaryC.findings_summary?.current_round ?? null,
          pending_or_verifying_count: 3,
          needs_human_count: 1,
          refuted_or_false_positive_count: 4,
          inconclusive_count: 1,
          truncated: false,
        });

        const confirmedItems = summaryC.recent_confirmed_findings ?? [];
        assert.equal(confirmedItems.length, 3);
        assert.ok(confirmedItems.every((item) => item.verify_status === "confirmed"));
        assert.ok(confirmedItems.every((item) => item.in_current_round === true));
        assert.ok(confirmedItems.every((item) => item.disposition === "open"));
        assert.ok(confirmedItems.every((item) => !item.title.includes("Cross Project Secret Confirmed")));

        const byId = new Map(confirmedItems.map((item) => [item.id, item]));
        assert.deepEqual(
          {
            dedupe_cluster_id: byId.get(fC1Canon)?.dedupe_cluster_id,
            cluster_confirmed_count: byId.get(fC1Canon)?.cluster_confirmed_count,
          },
          { dedupe_cluster_id: clusterC1, cluster_confirmed_count: 2 },
        );
        assert.deepEqual(
          {
            dedupe_cluster_id: byId.get(fC2MemberConfirmed)?.dedupe_cluster_id,
            cluster_confirmed_count: byId.get(fC2MemberConfirmed)?.cluster_confirmed_count,
          },
          { dedupe_cluster_id: clusterC2, cluster_confirmed_count: 1 },
        );
        assert.deepEqual(
          {
            dedupe_cluster_id: byId.get(fPrimary)?.dedupe_cluster_id,
            cluster_confirmed_count: byId.get(fPrimary)?.cluster_confirmed_count,
          },
          { dedupe_cluster_id: null, cluster_confirmed_count: 2 },
        );
      } finally {
        await sql`DELETE FROM findings WHERE project_id = ${projectFindings}::uuid OR job_id = ${jobBTemp}::uuid`;
        await sql`DELETE FROM jobs WHERE project_id = ${projectFindings}::uuid OR id = ${jobBTemp}::uuid`;
        await sql`DELETE FROM canvases WHERE project_id = ${projectFindings}::uuid OR id = ${canvasBTemp}`;
        const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
        await deleteProjectsLeavingAuditShells(sql, [projectFindings]);
      }

      // 9. Phase 2 只读交付摘要（绑定验收报告达标 vs 同画布旧报告/错契约/仅挂载材料不达标、零写入不变量、automation_origin 与最小权限隔离）
      const assetA = await sharedAssets.createSharedAsset({
        scope: "project",
        projectId: projectA,
        key: "release/spec.md",
        bytes: Buffer.from("spec v1 content"),
        contentType: "text/markdown",
        origin: "human",
        actor: "operator",
      });
      const assetAv2 = await sharedAssets.updateSharedAsset({
        id: String(assetA.id),
        expectedVersion: 1,
        expectedMetadataEtag: String(assetA.metadata_etag),
        content: "spec v2 content",
        contentType: "text/markdown",
        actor: "operator",
      });
      await sharedAssets.updateSharedAsset({
        id: String(assetA.id),
        expectedVersion: 2,
        expectedMetadataEtag: String(assetAv2.metadata_etag),
        content: "spec v3 newer catalog content",
        contentType: "text/markdown",
        actor: "operator",
      });
      const assetB = await sharedAssets.createSharedAsset({
        scope: "project",
        projectId: projectA,
        key: "release/other.md",
        bytes: Buffer.from("other v1"),
        contentType: "text/markdown",
        origin: "human",
        actor: "operator",
      });
      await sharedAssets.updateSharedAsset({
        id: String(assetB.id),
        expectedVersion: 1,
        expectedMetadataEtag: String(assetB.metadata_etag),
        content: "other v2",
        contentType: "text/markdown",
        actor: "operator",
      });

      const assetAId = String(assetA.id);
      const assetBId = String(assetB.id);
      const [verA1] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetAId}::uuid AND version = 1`;
      const [verA2] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetAId}::uuid AND version = 2`;
      const [verA3] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetAId}::uuid AND version = 3`;
      const [verB2] = await sql`SELECT id, content_sha256, bytes FROM shared_asset_versions WHERE asset_id = ${assetBId}::uuid AND version = 2`;

      const fixtureProtocol = {
        mode: "hybrid",
        default_profile: "general",
        allowed_profiles: ["general", "security.vulnerability"],
        scoring: {
          default_standard: "CVSS",
          default_version: "3.1",
          accepted_versions: ["3.1", "4.0"],
          require_scoring_for_profiles: [],
        },
        display_name: "fixture",
        source: "task",
      };

      const createDeliveryFixtureTask = async (opts: {
        projectId: string;
        title: string;
        delivery?: { delivery_batch?: string; object_key?: string; target_asset_id?: string; target_version?: string; check_item_key?: string };
        legacyBaseline?: string;
        goalReviewed?: boolean;
        declaredResultBaseline?: string;
        findingVerifyStatus?: "confirmed" | "needs_human";
        mountedVersion?: { versionId: string; sha256: string; mountPath: string; alsoOnReviewer?: boolean };
        extraFailedJobMount?: { versionId: string; sha256: string; mountPath: string };
        extraOldContractFindingReport?: { versionId: string; sha256: string; bytes: number; version: number; filename: string };
        citedTaskReport?: {
          versionId: string;
          sha256: string;
          bytes: number;
          version: number;
          filename: string;
          summaryJson?: Record<string, unknown> | ((ctx: { contractDigest: string | null; criteriaCount: number }) => Record<string, unknown>);
          earlierThanReview?: boolean;
        };
        citedFindingReport?: {
          versionId: string;
          sha256: string;
          bytes: number;
          version: number;
          filename: string;
          summaryJson?: Record<string, unknown> | ((ctx: { findingId: string; fingerprint: string; contractDigest: string | null }) => Record<string, unknown>);
        };
      }) => {
        const cid = randomUUID();
        const jid = randomUUID();
        const contract = opts.delivery || opts.legacyBaseline
          ? normalizeTaskContract({
              ...makeReadOnlyContract(opts.delivery),
              ...(opts.legacyBaseline ? { baseline: opts.legacyBaseline } : {}),
            })
          : null;
        const contractDigest = contract ? taskContractDigest(contract) : null;
        const criteriaIds = contract ? deriveTaskGoalCriteria(contract).map((c) => c.id) : [];
        const baseSnapshot = {
          name: "audit",
          role_kind: "role",
          ...(contract ? { task_contract: contract } : {}),
          platform_tools: ["emit_fact", "emit_finding", "mark_job_done"],
          network_policy: { allow_egress: false },
        };
        const target = contract
          ? { title: opts.title, task_contract: contract, effective_finding_protocol: fixtureProtocol, network_policy: { allow_egress: false } }
          : { title: opts.title };
        await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${cid}, ${opts.projectId}::uuid, ${opts.title}, ${sql.json(target as never)})`;
        await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json) VALUES (${cid}, 'root', ${opts.title}, 'succeeded', '{}'::jsonb)`;

        let findingId: string | null = null;
        let findingFp = `fp-${cid}`;
        let reviewerJobId: string | null = null;
        let failedJobId: string | null = null;

        if (opts.goalReviewed && contract && contractDigest) {
          const makerAttemptId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
            VALUES (${jid}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'running', ${sql.json(baseSnapshot as never)}, '{}'::jsonb)`;
          await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
            VALUES (${makerAttemptId}::uuid, ${jid}::uuid, 1, 'active', 'agent.ready')`;
          await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status)
            VALUES (${cid}, ${jid}::uuid, 'intent', 'maker fixture', 'running')`;

          const obsEventId = randomUUID();
          await ingestEvent(jid, {
            v: 1,
            event_id: obsEventId,
            type: "fact",
            payload: {
              title: "Observed delivery baseline fixture",
              description: "The delivery baseline fixture returned the measured behavior recorded by this isolated test.",
            },
          } as never);
          const [obsRow] = await sql`SELECT node_id FROM artifacts WHERE source_event_id = ${obsEventId} AND job_id = ${jid}::uuid`;
          assert.ok(obsRow?.node_id);
          const obsFactId = String(obsRow.node_id);

          const claim = {
            schema_version: 1,
            task_contract_sha256: contractDigest,
            target: "project-release-spec",
            ...(contract.baseline ? { baseline: contract.baseline } : {}),
            evidence_refs: [obsFactId],
            criterion_assessments: criteriaIds.map((criterion_id) => ({
              criterion_id,
              result: "matches",
              evidence_refs: [obsFactId],
            })),
          };
          await ingestEvent(jid, {
            v: 1,
            event_id: randomUUID(),
            type: "finding",
            payload: {
              title: `Secret Finding ${cid}`,
              summary: "The delivery baseline fixture returned a measurable verified finding in this isolated integration test.",
              profile: "general",
              outcome_claim: claim,
            },
          } as never);
          await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${makerAttemptId}::uuid`;
          await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${jid}::uuid`;
          await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE job_id = ${jid}::uuid AND node_type = 'intent'`;

          const [fRow] = await sql<{ id: string; artifact_id: string; fingerprint: string }[]>`
            SELECT id::text AS id, artifact_id::text AS artifact_id, fingerprint FROM findings WHERE job_id = ${jid}::uuid`;
          assert.ok(fRow);
          findingId = fRow.id;
          findingFp = fRow.fingerprint;
          await sql`UPDATE findings SET verify_status = 'confirmed' WHERE id = ${findingId}::uuid`;

          const reviewRequest = {
            schema_version: 1 as const,
            finding_id: findingId,
            candidate_artifact_id: fRow.artifact_id,
            task_contract_sha256: contractDigest,
            criterion_ids: criteriaIds,
          };
          const frozenReviewer = await freezeGoalReviewAssignment(sql, opts.projectId, cid, baseSnapshot, reviewRequest);
          reviewerJobId = randomUUID();
          const revAttemptId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
            VALUES (${reviewerJobId}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'running', ${sql.json(frozenReviewer as never)}, '{}'::jsonb)`;
          await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
            VALUES (${revAttemptId}::uuid, ${reviewerJobId}::uuid, 1, 'active', 'agent.ready')`;
          await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status)
            VALUES (${cid}, ${reviewerJobId}::uuid, 'intent', 'reviewer fixture', 'running')`;

          const relative = `attempts/${revAttemptId}/result.txt`;
          const bytes = Buffer.from("independent delivery review retained output: all criteria satisfied\n");
          const hash = createHash("sha256").update(bytes).digest("hex");
          const dir = path.join(blobDir, "jobs", reviewerJobId);
          const file = path.join(dir, relative);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, bytes);
          await writeFile(
            path.join(dir, "manifest.json"),
            JSON.stringify({ v: 1, job_id: reviewerJobId, finalized_at: new Date().toISOString(), files: [{ path: relative, bytes: bytes.length, sha256: hash }] }),
          );

          const proofEventId = randomUUID();
          await ingestEvent(reviewerJobId, {
            v: 1,
            event_id: proofEventId,
            type: "fact",
            payload: {
              title: "Independent delivery review observation",
              description: "Independent reviewer observed and retained the full delivery output in this isolated test.",
              artifact: {
                evidence: [{ kind: "runtime.result", statement: "Retained independent delivery output", uri: `jobs/${reviewerJobId}/${relative}`, sha256: hash }],
              },
            },
          } as never);
          const [proofRow] = await sql`SELECT node_id FROM artifacts WHERE source_event_id = ${proofEventId} AND job_id = ${reviewerJobId}::uuid`;
          assert.ok(proofRow?.node_id);
          const proofFactId = String(proofRow.node_id);

          await ingestEvent(reviewerJobId, {
            v: 1,
            event_id: randomUUID(),
            type: "fact",
            payload: {
              title: "Independent criterion evaluation",
              description: "This independent evaluator compares every frozen contract criterion with its own retained evidence.",
              artifact: {
                goal_review: {
                  schema_version: 1,
                  assignment_sha256: frozenReviewer.task_goal_review.assignment_sha256,
                  criteria: criteriaIds.map((criterion_id) => ({
                    criterion_id,
                    scope: "entire_criterion",
                    assessment: "satisfied",
                    expected: "Frozen delivery criterion is satisfied",
                    actual: "Retained independent delivery review output",
                    rationale: "Compared complete frozen criterion against retained independent observation",
                    limitations: [],
                    evidence_refs: [proofFactId],
                  })),
                },
              },
            },
          } as never);

          await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${revAttemptId}::uuid`;
          await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${reviewerJobId}::uuid`;
          await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE job_id = ${reviewerJobId}::uuid AND node_type = 'intent'`;
        } else {
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${jid}::uuid, ${opts.projectId}::uuid, ${cid}, 'hub_reason', 'succeeded', ${sql.json(baseSnapshot as never)})`;
          if (opts.findingVerifyStatus) {
            const [fRow] = await sql<{ id: string }[]>`
              INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status)
              VALUES (${opts.projectId}::uuid, ${jid}::uuid, ${findingFp}, ${`Secret Finding ${cid}`}, 'high', ${opts.findingVerifyStatus})
              RETURNING id::text AS id`;
            findingId = fRow.id;
          }
        }

        if (opts.mountedVersion) {
          await sql`
            INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
            VALUES (${jid}::uuid, ${opts.mountedVersion.versionId}::uuid, ${opts.mountedVersion.mountPath}, ${opts.mountedVersion.sha256})`;
          if (opts.mountedVersion.alsoOnReviewer && reviewerJobId) {
            await sql`
              INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
              VALUES (${reviewerJobId}::uuid, ${opts.mountedVersion.versionId}::uuid, ${opts.mountedVersion.mountPath}, ${opts.mountedVersion.sha256})`;
          }
        }
        if (opts.extraFailedJobMount) {
          failedJobId = randomUUID();
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, error, agent_snapshot_json)
            VALUES (${failedJobId}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'failed', 'job failed before delivery', '{}'::jsonb)`;
          await sql`
            INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
            VALUES (${failedJobId}::uuid, ${opts.extraFailedJobMount.versionId}::uuid, ${opts.extraFailedJobMount.mountPath}, ${opts.extraFailedJobMount.sha256})`;
        }
        if (opts.extraOldContractFindingReport) {
          const oldJobId = randomUUID();
          const oldContract = makeReadOnlyContract({ delivery_batch: "2026-W50", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-old" });
          const oldDigest = taskContractDigest(oldContract);
          await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
            VALUES (${oldJobId}::uuid, ${opts.projectId}::uuid, ${cid}, 'audit', 'succeeded', ${sql.json({ task_contract: oldContract } as never)})`;
          const oldFp = `fp-old-${cid}`;
          const [oldFinding] = await sql<{ id: string }[]>`
            INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status)
            VALUES (${opts.projectId}::uuid, ${oldJobId}::uuid, ${oldFp}, 'Old Contract Finding', 'high', 'confirmed')
            RETURNING id::text AS id`;
          const oldFrId = randomUUID();
          await sql`
            INSERT INTO finding_reports (id, finding_id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, created_at)
            VALUES (
              ${oldFrId}::uuid, ${oldFinding.id}::uuid, ${cid}, ${opts.projectId}::uuid, 1, 'succeeded',
              ${`finding-reports/${oldFinding.id}/v1/input.json`}, ${"c".repeat(64)},
              ${sql.json({ asset_citations_recorded: true, finding_id: oldFinding.id, fingerprint: oldFp, task_outcome: { task_contract_sha256: oldDigest } } as never)},
              now() + interval '5 seconds'
            )`;
          await sql`
            INSERT INTO report_asset_citations (finding_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
            VALUES (
              ${oldFrId}::uuid, 'summary', ${opts.extraOldContractFindingReport.versionId}::uuid, 'project',
              ${opts.extraOldContractFindingReport.version}, ${opts.extraOldContractFindingReport.filename},
              ${opts.extraOldContractFindingReport.sha256}, ${opts.extraOldContractFindingReport.bytes}, 0
            )`;
        }
        if (opts.declaredResultBaseline) {
          await sql`
            INSERT INTO artifacts (project_id, canvas_id, job_id, artifact_key, kind, source_operation, extensions_json)
            VALUES (
              ${opts.projectId}::uuid, ${cid}, ${jid}::uuid, ${`task-result:${jid}`}, 'task.result', 'emit_fact',
              ${sql.json({
                task_result: {
                  proposal: { kind: "delivery", target: "legacy-target", baseline: opts.declaredResultBaseline },
                },
              } as never)}
            )`;
        }
        if (opts.citedTaskReport) {
          const reportId = randomUUID();
          const summaryJson = typeof opts.citedTaskReport.summaryJson === "function"
            ? opts.citedTaskReport.summaryJson({ contractDigest, criteriaCount: criteriaIds.length })
            : (opts.citedTaskReport.summaryJson ?? {
                asset_citations_recorded: true,
                ...(contractDigest
                  ? {
                      task_outcome: {
                        ...(opts.goalReviewed
                          ? { result_semantics: "task_outcome_review", satisfied_criterion_count: criteriaIds.length }
                          : {}),
                        task_contract_sha256: contractDigest,
                      },
                    }
                  : {}),
              });
          await sql`
            INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, created_at)
            VALUES (
              ${reportId}::uuid, ${cid}, ${opts.projectId}::uuid, 1, 'succeeded',
              ${`reports/${cid}/v1/input.json`}, ${"a".repeat(64)},
              ${sql.json(summaryJson as never)},
              ${opts.citedTaskReport.earlierThanReview ? sql`now() - interval '1 hour'` : sql`now() + interval '5 seconds'`}
            )`;
          await sql`
            INSERT INTO report_asset_citations (task_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
            VALUES (
              ${reportId}::uuid, 'summary', ${opts.citedTaskReport.versionId}::uuid, 'project',
              ${opts.citedTaskReport.version}, ${opts.citedTaskReport.filename},
              ${opts.citedTaskReport.sha256}, ${opts.citedTaskReport.bytes}, 0
            )`;
        }
        if (opts.citedFindingReport && findingId) {
          const frId = randomUUID();
          const frSummaryJson = typeof opts.citedFindingReport.summaryJson === "function"
            ? opts.citedFindingReport.summaryJson({ findingId, fingerprint: findingFp, contractDigest })
            : (opts.citedFindingReport.summaryJson ?? {
                asset_citations_recorded: true,
                finding_id: findingId,
                fingerprint: findingFp,
                ...(contractDigest ? { task_outcome: { task_contract_sha256: contractDigest } } : {}),
              });
          await sql`
            INSERT INTO finding_reports (id, finding_id, canvas_id, project_id, version, status, input_uri, input_sha256, summary_json, created_at)
            VALUES (
              ${frId}::uuid, ${findingId}::uuid, ${cid}, ${opts.projectId}::uuid, 1, 'succeeded',
              ${`finding-reports/${findingId}/v1/input.json`}, ${"b".repeat(64)},
              ${sql.json(frSummaryJson as never)},
              now() + interval '5 seconds'
            )`;
          await sql`
            INSERT INTO report_asset_citations (finding_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
            VALUES (
              ${frId}::uuid, 'summary', ${opts.citedFindingReport.versionId}::uuid, 'project',
              ${opts.citedFindingReport.version}, ${opts.citedFindingReport.filename},
              ${opts.citedFindingReport.sha256}, ${opts.citedFindingReport.bytes}, 0
            )`;
        }
        return { cid, jid, findingId, contractDigest, failedJobId };
      };

      const taskMatchedNoReview = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-合规v2-缺独立评审",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v2", check_item_key: "item-1" },
        citedTaskReport: { versionId: String(verA2.id), sha256: String(verA2.content_sha256), bytes: Number(verA2.bytes), version: 2, filename: "spec.md" },
      });
      const taskVersionMismatch = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-旧版v1缺口",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v2", check_item_key: "item-2" },
        citedTaskReport: { versionId: String(verA1.id), sha256: String(verA1.content_sha256), bytes: Number(verA1.bytes), version: 1, filename: "spec.md" },
      });
      const taskObjectMismatch = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-错引资产B的v2",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v2", check_item_key: "item-3" },
        citedTaskReport: { versionId: String(verB2.id), sha256: String(verB2.content_sha256), bytes: Number(verB2.bytes), version: 2, filename: "other.md" },
      });
      const taskNoBaseline = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-未声明基线任务",
      });
      const taskSelfDeclaredOnlyV3 = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-仅自述v3无实际引用",
        legacyBaseline: "v3",
        goalReviewed: true,
        declaredResultBaseline: "v3",
      });
      const taskVerifiedFindingReportV3 = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-绑定Finding报告引用v3且已验收",
        legacyBaseline: "v3",
        goalReviewed: true,
        declaredResultBaseline: "v3",
        citedFindingReport: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), bytes: Number(verA3.bytes), version: 3, filename: "spec.md" },
      });
      const taskVerifiedTaskReportV3 = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-绑定任务报告引用v3且已验收",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-bound-tr" },
        goalReviewed: true,
        citedTaskReport: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), bytes: Number(verA3.bytes), version: 3, filename: "spec.md" },
      });
      const taskMountedOnlyWithoutCitation = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-作业仅挂载v3未引用",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-mount-only" },
        goalReviewed: true,
        mountedVersion: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), mountPath: "/workspace/.deepsonar/shared/project/release/spec.md", alsoOnReviewer: true },
      });
      const taskUnboundEarlierReport = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-同画布旧报告引v3未绑定本次验收",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-stale-report" },
        goalReviewed: true,
        citedTaskReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          earlierThanReview: true,
        },
      });
      const taskWrongDigestReport = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-任务报告旧契约指纹不匹配",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-wrong-digest" },
        goalReviewed: true,
        citedTaskReport: {
          versionId: String(verA3.id),
          sha256: String(verA3.content_sha256),
          bytes: Number(verA3.bytes),
          version: 3,
          filename: "spec.md",
          summaryJson: ({ criteriaCount }) => ({
            asset_citations_recorded: true,
            task_outcome: {
              result_semantics: "task_outcome_review",
              satisfied_criterion_count: criteriaCount,
              task_contract_sha256: `sha256:${"e".repeat(64)}`,
            },
          }),
        },
      });
      const taskFindingOldJobContract = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-Finding来源作业为旧契约",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r5-old-job-contract" },
        goalReviewed: true,
        extraOldContractFindingReport: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), bytes: Number(verA3.bytes), version: 3, filename: "spec.md" },
      });
      const taskFailedJobMountedAcceptedOther = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-失败Job绑v3但验收Job无引用",
        delivery: { delivery_batch: "2026-W51", object_key: "release/spec.md", target_asset_id: assetAId, target_version: "v3", check_item_key: "item-r3-neg" },
        goalReviewed: true,
        extraFailedJobMount: { versionId: String(verA3.id), sha256: String(verA3.content_sha256), mountPath: "/workspace/.deepsonar/shared/project/release/spec.md" },
      });
      const taskFindingNeedsHuman = await createDeliveryFixtureTask({
        projectId: projectA,
        title: "A-含待人工Finding任务",
        findingVerifyStatus: "needs_human",
      });
      const taskProjB = await createDeliveryFixtureTask({
        projectId: projectB,
        title: "B-专属交付任务",
        delivery: { delivery_batch: "2026-W51", object_key: "beta/doc.md", target_version: "v1" },
      });

      const beforeSummaryHash = createHash("sha256")
        .update(JSON.stringify(await sql`SELECT id, target_json, change_revision FROM canvases ORDER BY id`))
        .digest("hex");

      const summaryProjARes = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/delivery-summary`,
        headers: globalHeaders,
      });
      assert.equal(summaryProjARes.statusCode, 200, summaryProjARes.payload);
      const summaryA = summaryProjARes.json() as DeliverySummaryResponse;
      assert.equal(summaryA.scope.mode, "project");
      assert.equal(summaryA.scope.project_id, projectA);
      const projAByCanvas = new Map(summaryA.items.map((item) => [item.canvas_id, item]));
      const autoSummaryItem = projAByCanvas.get(dispatchedCanvasId);
      assert.ok(autoSummaryItem, "项目交付摘要必须包含目标驱动创建的画布");
      assert.deepEqual(autoSummaryItem.automation_origin, {
        rule_id: createdView.current_round!.id,
        receipt_id: String(accepted.decision_id),
        trigger_kind: "manual_recheck",
      });

      const globalSummaryRes = await app.inject({
        method: "GET",
        url: "/delivery-summary",
        headers: globalHeaders,
      });
      assert.equal(globalSummaryRes.statusCode, 200, globalSummaryRes.payload);
      const globalSummary = globalSummaryRes.json() as DeliverySummaryResponse;
      assert.deepEqual(globalSummary.source_access, {
        assets_readable: true,
        findings_readable: true,
        platform_ops_readable: true,
      });
      const byCanvas = new Map(globalSummary.items.map((item) => [item.canvas_id, item]));

      const matchedNoReviewItem = byCanvas.get(taskMatchedNoReview.cid)!;
      assert.equal(matchedNoReviewItem.baseline_status, "matched", "目录升到 v3 后引用 v2 仍符合本期冻结基线");
      assert.equal(matchedNoReviewItem.catalog_latest.current_version, 3);
      assert.equal(matchedNoReviewItem.catalog_latest.newer_than_expected, true);
      assert.equal(matchedNoReviewItem.delivery_verdict, "insufficient_evidence");
      assert.equal(matchedNoReviewItem.period_compliant, false);

      assert.equal(byCanvas.get(taskVersionMismatch.cid)!.baseline_status, "version_mismatch");
      assert.equal(byCanvas.get(taskObjectMismatch.cid)!.baseline_status, "object_mismatch");
      assert.equal(byCanvas.get(taskNoBaseline.cid)!.baseline_status, "unverified_missing_baseline");

      const selfDeclItem = byCanvas.get(taskSelfDeclaredOnlyV3.cid)!;
      assert.equal(selfDeclItem.declared_baseline, "v3");
      assert.equal(selfDeclItem.baseline_status, "unverified_missing_version");
      assert.equal(selfDeclItem.delivery_verdict, "accepted");
      assert.equal(selfDeclItem.period_compliant, false);

      const verifiedFrItem = byCanvas.get(taskVerifiedFindingReportV3.cid)!;
      assert.equal(verifiedFrItem.baseline_status, "matched");
      assert.equal(verifiedFrItem.delivery_verdict, "accepted");
      assert.equal(verifiedFrItem.period_compliant, true);

      const verifiedTrItem = byCanvas.get(taskVerifiedTaskReportV3.cid)!;
      assert.equal(verifiedTrItem.delivery_verdict, "accepted");
      assert.equal(verifiedTrItem.baseline_status, "matched");
      assert.equal(verifiedTrItem.period_compliant, true);
      assert.equal(verifiedTrItem.actual_citation.citations.length, 1);
      assert.equal(verifiedTrItem.context_asset_bindings.length, 0);

      const mountOnlyItem = byCanvas.get(taskMountedOnlyWithoutCitation.cid)!;
      assert.equal(mountOnlyItem.delivery_verdict, "accepted");
      assert.equal(mountOnlyItem.baseline_status, "unverified_missing_version");
      assert.equal(mountOnlyItem.period_compliant, false);
      assert.equal(mountOnlyItem.actual_citation.citations.length, 0);
      assert.equal(mountOnlyItem.context_asset_bindings.length, 2);
      assert.ok(mountOnlyItem.context_asset_bindings.every((b) => b.source === "job_shared_asset" && b.version === 3));

      const staleReportItem = byCanvas.get(taskUnboundEarlierReport.cid)!;
      assert.equal(staleReportItem.delivery_verdict, "accepted");
      assert.equal(staleReportItem.baseline_status, "unverified_missing_version");
      assert.equal(staleReportItem.period_compliant, false);
      assert.equal(staleReportItem.actual_citation.citations.length, 0);
      assert.equal(staleReportItem.context_asset_bindings.length, 1);
      assert.equal(staleReportItem.context_asset_bindings[0].source, "report_citation");
      assert.equal(staleReportItem.context_asset_bindings[0].version, 3);

      const wrongDigestItem = byCanvas.get(taskWrongDigestReport.cid)!;
      assert.equal(wrongDigestItem.delivery_verdict, "accepted");
      assert.equal(wrongDigestItem.baseline_status, "unverified_missing_version");
      assert.equal(wrongDigestItem.period_compliant, false);
      assert.equal(wrongDigestItem.actual_citation.citations.length, 0);
      assert.equal(wrongDigestItem.context_asset_bindings.length, 1);
      assert.equal(wrongDigestItem.context_asset_bindings[0].source, "report_citation");
      assert.equal(wrongDigestItem.context_asset_bindings[0].version, 3);

      const oldJobContractItem = byCanvas.get(taskFindingOldJobContract.cid)!;
      assert.equal(oldJobContractItem.delivery_verdict, "accepted");
      assert.equal(oldJobContractItem.baseline_status, "unverified_missing_version", "旧契约来源作业的 Finding 报告不得绑定本期交付");
      assert.equal(oldJobContractItem.period_compliant, false);
      assert.equal(oldJobContractItem.actual_citation.citations.length, 0);
      assert.equal(oldJobContractItem.context_asset_bindings.length, 1);
      assert.equal(oldJobContractItem.context_asset_bindings[0].source, "report_citation");
      assert.equal(oldJobContractItem.context_asset_bindings[0].version, 3);

      const crossJobItem = byCanvas.get(taskFailedJobMountedAcceptedOther.cid)!;
      assert.equal(crossJobItem.delivery_verdict, "accepted");
      assert.equal(crossJobItem.baseline_status, "unverified_missing_version", "同画布失败 Job 绑定的 v3 不得归属给无引用的验收 Job");
      assert.equal(crossJobItem.period_compliant, false);
      assert.equal(crossJobItem.actual_citation.citations.length, 0);
      assert.equal(crossJobItem.context_asset_bindings.length, 1);
      assert.equal(crossJobItem.context_asset_bindings[0].source, "job_shared_asset");
      assert.equal(crossJobItem.context_asset_bindings[0].version, 3);
      assert.equal(crossJobItem.context_asset_bindings[0].job_id, taskFailedJobMountedAcceptedOther.failedJobId);

      assert.equal(byCanvas.get(taskFindingNeedsHuman.cid)!.delivery_verdict, "needs_human");
      assert.equal(byCanvas.has(taskProjB.cid), true, "全局身份应同时可见项目 A 与项目 B");

      // 只读零写入不变量：读取交付摘要前后画布目标和修订号必须完全一致
      const afterSummaryHash = createHash("sha256")
        .update(JSON.stringify(await sql`SELECT id, target_json, change_revision FROM canvases ORDER BY id`))
        .digest("hex");
      assert.equal(afterSummaryHash, beforeSummaryHash, "只读交付摘要严禁改写任何画布或历史记录");

      // 最小权限 tasks:read 隔离：不得泄露资产引用、目录版本、Finding、项目名称或平台状态
      const projATasksOnlyTok = generateToken();
      const [projATasksOnlyRow] = await sql<{ id: string }[]>`
        INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
        VALUES ('project-a-tasks-only', ${projectA}, ${projATasksOnlyTok.prefix}, ${projATasksOnlyTok.hash}, ${["tasks:read"]})
        RETURNING id::text AS id`;
      const projATasksOnlyHeaders = { authorization: `Bearer ${projATasksOnlyTok.plaintext}` };

      for (const routeUrl of [`/projects/${projectA}/delivery-summary`, "/delivery-summary"]) {
        const res = await app.inject({ method: "GET", url: routeUrl, headers: projATasksOnlyHeaders });
        assert.equal(res.statusCode, 200, `${routeUrl}: ${res.payload}`);
        const body = res.json() as DeliverySummaryResponse;
        assert.deepEqual(body.source_access, {
          assets_readable: false,
          findings_readable: false,
          platform_ops_readable: false,
        });
        assert.equal(body.shared_blockers.length, 0);
        assert.ok(body.items.every((item) => item.project_id === projectA));
        assert.ok(body.items.every((item) => item.actual_citation.citations.length === 0));
        assert.ok(body.items.every((item) => item.catalog_latest.current_version === null));
        const serialized = JSON.stringify(body);
        assert.equal(serialized.includes("Project Alpha Autopilot"), false, "缺 projects:read 不得暴露项目名称");
        assert.equal(serialized.includes("release/other.md"), false, "缺 assets:read 不得暴露引用文件名");
        assert.equal(serialized.includes("Secret Finding"), false, "缺 findings:read 不得暴露 Finding 信息");

        const map = new Map(body.items.map((item) => [item.canvas_id, item]));
        assert.equal(map.get(taskMatchedNoReview.cid)!.baseline_status, "unverified_missing_version");
        assert.match(map.get(taskMatchedNoReview.cid)!.baseline_reason, /assets:read/);
        assert.equal(map.get(taskVerifiedFindingReportV3.cid)!.delivery_verdict, "insufficient_evidence");
        assert.equal(map.get(taskVerifiedFindingReportV3.cid)!.period_compliant, false);
        assert.equal(map.get(taskFindingNeedsHuman.cid)!.delivery_verdict, "insufficient_evidence");
        assert.match(map.get(taskFindingNeedsHuman.cid)!.verdict_reason, /findings:read/);
      }

      await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${projATasksOnlyRow.id}::uuid`;
      assert.equal((await app.inject({ method: "GET", url: `/projects/${projectA}/delivery-summary`, headers: projATasksOnlyHeaders })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/delivery-summary", headers: projATasksOnlyHeaders })).statusCode, 401);

      // 跨项目隔离与 Token 吊销
      const projBSummaryRes = await app.inject({
        method: "GET",
        url: "/delivery-summary",
        headers: projBHeaders,
      });
      assert.equal(projBSummaryRes.statusCode, 200, projBSummaryRes.payload);
      const projBSummary = projBSummaryRes.json() as DeliverySummaryResponse;
      assert.equal(projBSummary.scope.project_id, projectB);
      assert.ok(projBSummary.items.every((item) => item.project_id === projectB));
      assert.equal(JSON.stringify(projBSummary).includes("Project Alpha Autopilot"), false);

      assert.equal((await app.inject({ method: "GET", url: `/projects/${projectA}/delivery-summary`, headers: projBHeaders })).statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: `/delivery-summary?project_id=${projectA}`, headers: projBHeaders })).statusCode, 403);

      await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${projBTokenRow.id}::uuid`;
      assert.equal((await app.inject({ method: "GET", url: "/delivery-summary", headers: projBHeaders })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: `/projects/${projectB}/delivery-summary`, headers: projBHeaders })).statusCode, 401);

      await runGoalSelfHealIntegrationScenarios({ sql, goalAutopilot, jobAttempts });

      // #1970: 解耦画布并发上限与 Agent 并发上限（maxConcurrentJobs=8, max_concurrent_tasks=2）
      const projectConc = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectConc}::uuid, 'Project Concurrency Decoupled', ${sql.json({ rules: { maxConcurrentJobs: 8 } } as never)})`;
      await goalAutopilot.upsertProjectGoal(sql, projectConc, {
        goal_text: "验证同时最多 2 个画布且与 Agent 并发 8 解耦",
        max_concurrent_tasks: 2,
      }, "operator");
      const concViewInit = await goalAutopilot.readProjectGoalAutopilotView(sql, projectConc);
      assert.equal(concViewInit?.slots.project_limit, 2, "画布并发上限必须取 max_concurrent_tasks=2，不得取 maxConcurrentJobs=8");
      assert.equal(concViewInit?.slots.free_slots, 2);

      const concEval1 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectConc, "goal_updated", null);
      assert.equal(concEval1.action, "spawned");
      assert.equal(concEval1.allowedDispatchCount, 2);

      const cConc1 = `canvas-conc-1-${randomUUID().slice(0, 8)}`;
      const cConc2 = `canvas-conc-2-${randomUUID().slice(0, 8)}`;
      const jConc1 = randomUUID();
      const jConc2 = randomUUID();
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${concEval1.jobId!}::uuid`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES
          (${cConc1}, ${projectConc}::uuid, 'Concurrent Task 1', ${sql.json({} as never)}),
          (${cConc2}, ${projectConc}::uuid, 'Concurrent Task 2', ${sql.json({} as never)})`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json)
        VALUES
          (${cConc1}, 'root', 'Concurrent Task 1', 'active', ${sql.json({} as never)}),
          (${cConc2}, 'root', 'Concurrent Task 2', 'active', ${sql.json({} as never)})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES
          (${jConc1}::uuid, ${projectConc}::uuid, ${cConc1}, 'audit', 'running', ${sql.json({} as never)}),
          (${jConc2}::uuid, ${projectConc}::uuid, ${cConc2}, 'audit', 'running', ${sql.json({} as never)})`;

      const concIdleSkip = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectConc, "project_idle", null);
      assert.deepEqual(concIdleSkip, { action: "skipped", reason: "no_free_slots" }, "在途 2/2 时 project_idle 巡检不得继续派发");

      // 完成 1 个画布后仅允许补派 1 个
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${jConc1}::uuid`;
      await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE canvas_id = ${cConc1} AND node_type = 'root'`;
      const concEvalAfterOne = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectConc, "task_completed", cConc1);
      assert.equal(concEvalAfterOne.action, "spawned");
      assert.equal(concEvalAfterOne.allowedDispatchCount, 1, "释放 1 个画布后仅可补派 1 个");

      // 完成第 2 个画布后允许补派 2 个
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${concEvalAfterOne.jobId!}::uuid`;
      await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${jConc2}::uuid`;
      await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE canvas_id = ${cConc2} AND node_type = 'root'`;
      const concEvalAfterTwo = await goalAutopilot.evaluateProjectGoalAutopilot(sql, projectConc, "task_completed", cConc2);
      assert.equal(concEvalAfterTwo.action, "spawned");
      assert.equal(concEvalAfterTwo.allowedDispatchCount, 2, "释放全部 2 个画布后最多补派 2 个");

      // 11. #2004 生产事故闭环：97 medium + 8 high（5 archived / 3 active）+ 0 critical，第 2 轮拦截误标 goal_achieved 并同会话改派新任务
      const project2004 = randomUUID();
      const canvasHist = `canvas-hist-2004-${randomUUID().slice(0, 8)}`;
      const jobHist = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${project2004}::uuid, 'Goal Achieved Guard 2004')`;
      try {
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json, created_at)
          VALUES (${canvasHist}, ${project2004}::uuid, '历史分析画布', ${sql.json({} as never)}, now() - interval '2 hours')`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json, updated_at)
          VALUES (${canvasHist}, 'root', '历史分析画布', 'succeeded', ${sql.json({} as never)}, now() - interval '2 hours')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, finished_at)
          VALUES (${jobHist}::uuid, ${project2004}::uuid, ${canvasHist}, 'audit', 'succeeded', ${sql.json({} as never)}, now() - interval '2 hours', now() - interval '2 hours')`;

        // 97 medium active + 5 high archived + 3 high active + 1 high rejected_fp
        for (let i = 0; i < 97; i += 1) {
          await sql`
            INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status, disposition, created_at)
            VALUES (${project2004}::uuid, ${jobHist}::uuid, ${`fp-m-${i}`}, ${`Medium ${i}`}, 'medium', 'confirmed', 'open', now() - interval '1 hour')`;
        }
        for (let i = 0; i < 5; i += 1) {
          await sql`
            INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status, disposition, created_at)
            VALUES (${project2004}::uuid, ${jobHist}::uuid, ${`fp-ha-${i}`}, ${`Archived High ${i}`}, 'high', 'confirmed', 'archived', now() - interval '1 hour')`;
        }
        for (let i = 0; i < 3; i += 1) {
          await sql`
            INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status, disposition, created_at)
            VALUES (${project2004}::uuid, ${jobHist}::uuid, ${`fp-h-${i}`}, ${`Active High ${i}`}, 'high', 'confirmed', 'open', now() - interval '1 hour')`;
        }
        await sql`
          INSERT INTO findings (project_id, job_id, fingerprint, title, severity, verify_status, disposition, created_at)
          VALUES (${project2004}::uuid, ${jobHist}::uuid, 'fp-hr-0', 'Rejected FP High', 'high', 'confirmed', 'rejected_fp', now() - interval '1 hour')`;

        // 第 1 轮通过 deliverable_completed 正常达成
        await goalAutopilot.upsertProjectGoal(sql, project2004, { goal_text: "第 1 轮完成历史模块分析", max_concurrent_tasks: 1 }, "operator");
        const r1Eval = await goalAutopilot.evaluateProjectGoalAutopilot(sql, project2004, "goal_updated", null);
        assert.equal(r1Eval.action, "spawned");
        await sql`UPDATE jobs SET status = 'running' WHERE id = ${r1Eval.jobId!}::uuid`;
        const r1Achieved = await goalAutopilot.executeAgentEnterIdleSleep({
          jobId: r1Eval.jobId!,
          projectId: project2004,
          rawPayload: {
            reason_code: "goal_achieved",
            reason_detail: "第 1 轮已完成历史分析画布交付。",
            achievement_basis: { kind: "deliverable_completed", completed_canvas_ids: [canvasHist] },
          },
        });
        assert.equal(r1Achieved.status, "achieved");
        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${r1Eval.jobId!}::uuid`;

        // 开启第 2 轮目标：要求 100 条高危/严重
        await goalAutopilot.startNextGoalRound(sql, project2004, {
          goal_text: "第 2 轮：发现至少 100 条高危/严重有效漏洞",
          max_concurrent_tasks: 1,
        }, "operator");

        const r2View = await goalAutopilot.readProjectGoalAutopilotView(sql, project2004);
        assert.equal(r2View?.findings_summary?.confirmed_distinct_clusters, 105);
        assert.equal(r2View?.findings_summary?.active_confirmed_distinct_clusters, 100);
        assert.equal(r2View?.findings_summary?.archived_confirmed_distinct_clusters, 5);
        assert.deepEqual(r2View?.findings_summary?.active_confirmed_by_severity, { critical: 0, high: 3, medium: 97, low: 0, unset: 0 });
        assert.equal(r2View?.findings_summary?.current_round?.round_number, 2);
        assert.equal(r2View?.findings_summary?.current_round?.active_confirmed_distinct_clusters, 0);

        const r2Eval = await goalAutopilot.evaluateProjectGoalAutopilot(sql, project2004, "goal_round_started", null);
        assert.equal(r2Eval.action, "spawned");
        await sql`UPDATE jobs SET status = 'running' WHERE id = ${r2Eval.jobId!}::uuid`;

        // 1) 误申报 finding_threshold claimed_count=105 -> ControlInputError 且包含真实计数 3
        await assert.rejects(
          goalAutopilot.executeAgentEnterIdleSleep({
            jobId: r2Eval.jobId!,
            projectId: project2004,
            rawPayload: {
              reason_code: "goal_achieved",
              reason_detail: "误将总数 105 当作高危达成",
              achievement_basis: { kind: "finding_threshold", scope: "project_cumulative", severities: ["critical", "high"], claimed_count: 105 },
            },
          }),
          (err: unknown) => err instanceof Error && /真实数量为 3/.test(err.message),
        );

        // 2) 第 2 轮零派发零新完成画布，仅引用第 1 轮历史画布 -> ControlInputError 拦截
        await assert.rejects(
          goalAutopilot.executeAgentEnterIdleSleep({
            jobId: r2Eval.jobId!,
            projectId: project2004,
            rawPayload: {
              reason_code: "goal_achieved",
              reason_detail: "误复用第 1 轮已完成画布秒结第 2 轮",
              achievement_basis: { kind: "deliverable_completed", completed_canvas_ids: [canvasHist] },
            },
          }),
          (err: unknown) => err instanceof Error && /第 2 轮/.test(err.message) && /dispatched_canvas_count=0/.test(err.message),
        );

        // 目标轮次仍保持 active 且 autopilot_enabled=true
        const stillActive = await goalAutopilot.readProjectGoalAutopilotView(sql, project2004);
        assert.equal(stillActive?.current_round?.status, "active");
        assert.equal(stillActive?.current_round?.autopilot_enabled, true);

        // 3) 收到 RepairFeedback 后同会话改调 propose_next_tasks 成功派发新任务
        const recoveryDispatch = await goalAutopilot.executeAgentProposeNextTasks({
          jobId: r2Eval.jobId!,
          projectId: project2004,
          rawPayload: {
            tasks: [{
              title: "深挖支付与后台权限高危漏洞",
              content: "当前有效高危/严重仅 3 条，继续审计核心接口寻找高危/严重漏洞。",
              dedupe_rationale: "第 2 轮首项增量任务",
            }],
            summary: "收到 RepairFeedback 后继续派发新任务",
          },
        });
        assert.equal(recoveryDispatch.dispatched_count, 1);
      } finally {
        await sql`DELETE FROM findings WHERE project_id = ${project2004}::uuid`;
        await sql`DELETE FROM canvas_edges WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${project2004}::uuid)`;
        await sql`DELETE FROM canvas_nodes WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${project2004}::uuid)`;
        await sql`DELETE FROM jobs WHERE project_id = ${project2004}::uuid`;
        await sql`DELETE FROM project_goal_rounds WHERE project_id = ${project2004}::uuid`;
        await sql`DELETE FROM canvases WHERE project_id = ${project2004}::uuid`;
        const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
        await deleteProjectsLeavingAuditShells(sql, [project2004]);
      }

      // 12. #2017 阶段 3：composable_primitive_groups 聚合 + goal_dispatcher 受控 compose 派发 3 道防空转硬门 + 冷却解除 + 组合发现入独立 Verify
      const project2017 = randomUUID();
      const canvas2017Src = `canvas-src-2017-${randomUUID().slice(0, 8)}`;
      const job2017Src = randomUUID();
      const pLowA = randomUUID();
      const pLowADup = randomUUID();
      const pMedB = randomUUID();
      const pRefuted = randomUUID();
      const pHigh = randomUUID();
      const pUnrelated = randomUUID();
      const clusterA = randomUUID();
      const clusterB = randomUUID();
      const clusterRefuted = randomUUID();
      const clusterHigh = randomUUID();
      const clusterUnrelated = randomUUID();
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${project2017}::uuid, 'Compose Loop 2017', ${sql.json({ rules: { maxConcurrentJobs: 3, minVerifySeverity: "high" } } as never)})`;
      try {
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json, created_at)
          VALUES (${canvas2017Src}, ${project2017}::uuid, '源码原语扫描画布', ${sql.json({} as never)}, now() - interval '3 hours')`;
        await sql`
          INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json, updated_at)
          VALUES (${canvas2017Src}, 'root', '源码原语扫描画布', 'succeeded', ${sql.json({} as never)}, now() - interval '3 hours')`;
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, created_at, finished_at)
          VALUES (${job2017Src}::uuid, ${project2017}::uuid, ${canvas2017Src}, 'audit', 'succeeded', ${sql.json({} as never)}, now() - interval '3 hours', now() - interval '3 hours')`;
        await sql`
          INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, verify_status, disposition, created_at)
          VALUES
            (${pLowA}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-a1', 'Session cookie lacks SameSite', 'low', 'acme/api:src/auth/session.ts:20', 'cookie primitive A', 'pending', 'open', now() - interval '2 hours'),
            (${pLowADup}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-a2', 'Session cookie SameSite duplicate', 'low', 'acme/api:src/auth/session.ts:22', 'duplicate of A', 'pending', 'open', now() - interval '110 minutes'),
            (${pMedB}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-b1', 'Open redirect on auth callback', 'medium', 'acme/api:src/auth/callback.ts:45', 'redirect primitive B', 'pending', 'open', now() - interval '100 minutes'),
            (${pRefuted}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-r1', 'Refuted auth header issue', 'low', 'acme/api:src/auth/header.ts:10', 'already refuted', 'refuted', 'rejected_fp', now() - interval '95 minutes'),
            (${pHigh}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-h1', 'Auth bypass high finding', 'high', 'acme/api:src/auth/token.ts:12', 'already meets threshold', 'pending', 'open', now() - interval '90 minutes'),
            (${pUnrelated}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-u1', 'Billing log leak', 'low', 'acme/billing:src/invoice/pdf.ts:88', 'unrelated surface', 'pending', 'open', now() - interval '85 minutes')`;
        await sql`
          INSERT INTO finding_dedupe_clusters (id, project_id, canvas_id, canonical_finding_id)
          VALUES
            (${clusterA}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pLowA}::uuid),
            (${clusterB}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pMedB}::uuid),
            (${clusterRefuted}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pRefuted}::uuid),
            (${clusterHigh}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pHigh}::uuid),
            (${clusterUnrelated}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pUnrelated}::uuid)`;
        await sql`
          INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical)
          VALUES
            (${pLowA}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterA}::uuid, ${pLowA}::uuid, true),
            (${pLowADup}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterA}::uuid, ${pLowA}::uuid, false),
            (${pMedB}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterB}::uuid, ${pMedB}::uuid, true),
            (${pRefuted}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterRefuted}::uuid, ${pRefuted}::uuid, true),
            (${pHigh}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterHigh}::uuid, ${pHigh}::uuid, true),
            (${pUnrelated}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterUnrelated}::uuid, ${pUnrelated}::uuid, true)`;

        await goalAutopilot.upsertProjectGoal(sql, project2017, { goal_text: "串链低中危认证原语产出高危组合漏洞", max_concurrent_tasks: 3 }, "operator");
        const eval1 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, project2017, "goal_updated", null);
        assert.equal(eval1.action, "spawned");
        const [dispJob1] = await sql<{ payload_json: Record<string, unknown> }[]>`
          SELECT payload_json FROM jobs WHERE id = ${eval1.jobId!}::uuid`;
        const summary1 = (dispJob1?.payload_json?.project_summary ?? {}) as {
          min_verify_severity?: string;
          composable_primitive_groups?: Array<{
            asset_key: string;
            distinct_cluster_count: number;
            suggested_seed_finding_ids: string[];
          }>;
        };
        assert.equal(summary1.min_verify_severity, "high");
        const groups1 = summary1.composable_primitive_groups ?? [];
        assert.equal(groups1.length, 1, "仅同攻击面 acme/api:src/auth 形成 1 组可串链原语");
        assert.equal(groups1[0]?.distinct_cluster_count, 2);
        assert.deepEqual(groups1[0]?.suggested_seed_finding_ids, [pLowA, pMedB].sort());

        await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval1.jobId!}::uuid`;

        // 硬门 1a：同 cluster 种子拒绝（可修正 ControlInputError）
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval1.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "同簇串链错误尝试",
                content: "尝试仅用同簇重复原语发起 compose",
                dedupe_rationale: "test same cluster rejection",
                kind: "compose",
                seed_finding_ids: [pLowA, pLowADup],
              }],
              summary: "same cluster test",
            },
          }),
          (err: unknown) => err instanceof Error && /distinct_clusters=1/.test(err.message),
        );

        // 硬门 1b：不连通攻击面拒绝
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval1.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "无关面串链错误尝试",
                content: "尝试用不连通攻击面发起 compose",
                dedupe_rationale: "test disconnected rejection",
                kind: "compose",
                seed_finding_ids: [pLowA, pUnrelated],
              }],
              summary: "disconnected test",
            },
          }),
          (err: unknown) => err instanceof Error && /connected=false/.test(err.message),
        );

        // 硬门 2：单次唤醒提案 2 个 compose 任务拒绝
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval1.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [
                {
                  title: "组合链 1",
                  content: "尝试并发派发第 1 个 compose",
                  dedupe_rationale: "test two compose 1",
                  kind: "compose",
                  seed_finding_ids: [pLowA, pMedB],
                },
                {
                  title: "组合链 2",
                  content: "尝试并发派发第 2 个 compose",
                  dedupe_rationale: "test two compose 2",
                  kind: "compose",
                  seed_finding_ids: [pLowA, pMedB],
                },
              ],
              summary: "two compose test",
            },
          }),
          (err: unknown) => err instanceof Error && /最多.*1.*compose/.test(err.message),
        );

        // 合法 1 个 compose 任务通过，冻结 target_json.kind=compose、seed_finding_ids、seed_findings 并写入只读 imported seed 节点
        const composeDispatch = await goalAutopilot.executeAgentProposeNextTasks({
          jobId: eval1.jobId!,
          projectId: project2017,
          rawPayload: {
            tasks: [{
              title: "串链认证 Cookie 与回调跳转构造账号接管",
              content: "验证 pLowA 与 pMedB 组合是否形成高危账号接管链。",
              dedupe_rationale: "2017 compose happy path",
              kind: "compose",
              seed_finding_ids: [pLowA, pMedB],
            }],
            summary: "dispatch one compose task",
          },
        });
        assert.equal(composeDispatch.dispatched_count, 1);
        const composeCanvasId = (composeDispatch.dispatched_canvas_ids as string[])[0];
        const composeJobId = (composeDispatch.dispatched_job_ids as string[])[0];
        const [composeCanvasRow] = await sql<{ target_json: Record<string, unknown> }[]>`
          SELECT target_json FROM canvases WHERE id = ${composeCanvasId}`;
        assert.equal(composeCanvasRow?.target_json?.kind, "compose");
        assert.deepEqual(composeCanvasRow?.target_json?.seed_finding_ids, [pLowA, pMedB].sort());
        assert.equal((composeCanvasRow?.target_json?.seed_findings as unknown[])?.length, 2);
        const importedSeedNodes = await sql`
          SELECT id, title, body_json FROM canvas_nodes
          WHERE canvas_id = ${composeCanvasId}
            AND node_type = 'finding'
            AND status = 'imported'
            AND body_json->>'origin' = 'seed'
            AND body_json->>'readonly' = 'true'`;
        assert.equal(importedSeedNodes.length, 2, "compose 新画布必须写入 2 个只读 imported seed 节点");

        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${eval1.jobId!}::uuid`;

        // 硬门 3a：活跃 compose 画布存在期间，再次派发同种子指纹拒绝
        const eval2 = await goalAutopilot.evaluateProjectGoalAutopilot(sql, project2017, "project_idle", null);
        assert.equal(eval2.action, "spawned");
        await sql`UPDATE jobs SET status = 'running' WHERE id = ${eval2.jobId!}::uuid`;
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval2.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "活跃期重复串链",
                content: "活跃期不得重派相同种子组合",
                dedupe_rationale: "active duplicate test",
                kind: "compose",
                seed_finding_ids: [pLowA, pMedB],
              }],
              summary: "active dup test",
            },
          }),
          (err: unknown) => err instanceof Error && /已存在活跃.*compose/.test(err.message),
        );

        // compose 画布终态未产出达标 confirmed 发现 -> 进入冷却期
        await sql`UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE id = ${composeJobId}::uuid`;
        await sql`UPDATE canvas_nodes SET status = 'succeeded' WHERE canvas_id = ${composeCanvasId} AND node_type = 'root'`;
        await assert.rejects(
          goalAutopilot.executeAgentProposeNextTasks({
            jobId: eval2.jobId!,
            projectId: project2017,
            rawPayload: {
              tasks: [{
                title: "冷却期重复串链",
                content: "无新原语时不得重派相同种子组合",
                dedupe_rationale: "cooldown test",
                kind: "compose",
                seed_finding_ids: [pLowA, pMedB],
              }],
              summary: "cooldown test",
            },
          }),
          (err: unknown) => err instanceof Error && /冷却期/.test(err.message),
        );

        // 在同一攻击面新增 1 条更新的非否定原语 -> 解除冷却并允许再次派发 compose
        const pMedC = randomUUID();
        const clusterC = randomUUID();
        await sql`
          INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, location, summary, verify_status, disposition, created_at)
          VALUES (${pMedC}::uuid, ${project2017}::uuid, ${job2017Src}::uuid, 'fp-2017-c1', 'CSRF token missing on auth bind', 'medium', 'acme/api:src/auth/bind.ts:31', 'new primitive breaks cooldown', 'pending', 'open', now() + interval '1 minute')`;
        await sql`
          INSERT INTO finding_dedupe_clusters (id, project_id, canvas_id, canonical_finding_id)
          VALUES (${clusterC}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${pMedC}::uuid)`;
        await sql`
          INSERT INTO finding_research (finding_id, project_id, canvas_id, dedupe_cluster_id, canonical_finding_id, is_canonical)
          VALUES (${pMedC}::uuid, ${project2017}::uuid, ${canvas2017Src}, ${clusterC}::uuid, ${pMedC}::uuid, true)`;

        const composeReDispatch = await goalAutopilot.executeAgentProposeNextTasks({
          jobId: eval2.jobId!,
          projectId: project2017,
          rawPayload: {
            tasks: [{
              title: "新原语到账后重新串链认证组合",
              content: "同攻击面出现新原语后解除冷却重新验证。",
              dedupe_rationale: "cooldown lifted test",
              kind: "compose",
              seed_finding_ids: [pLowA, pMedB],
            }],
            summary: "re-dispatch after new primitive",
          },
        });
        assert.equal(composeReDispatch.dispatched_count, 1);
        const composeCanvas2Id = (composeReDispatch.dispatched_canvas_ids as string[])[0];

        // 在 composeCanvas2Id 上挂载 audit Worker Job，通过标准 ingestEvent 提交带 derived_from_finding_ids 指向冻结种子的高危组合发现
        const composeAuditJobId = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
          VALUES (${composeAuditJobId}::uuid, ${project2017}::uuid, ${composeCanvas2Id}, 'audit', 'running', ${sql.json({ role_name: "audit", role_kind: "role" } as never)}, '{}'::jsonb)`;
        await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${randomUUID()}::uuid, ${composeAuditJobId}::uuid, 1, 'active', 'agent.ready')`;
        await sql`INSERT INTO canvas_nodes (canvas_id, job_id, node_type, title, status) VALUES (${composeCanvas2Id}, ${composeAuditJobId}::uuid, 'intent', 'compose-audit-node', 'running')`;
        await ingestEvent(composeAuditJobId, {
          v: 1,
          event_id: randomUUID(),
          type: "finding",
          payload: {
            title: "Composed Account Takeover via Cookie + Redirect",
            summary: "Combining missing SameSite on session cookie and open redirect on auth callback yields a high severity account takeover chain.",
            severity: "high",
            location: "acme/api:src/auth/account-takeover.ts:10",
            profile: "general",
            derived_from_finding_ids: [pLowA, pMedB].sort(),
          },
        } as never);
        const [composedFinding] = await sql<{ id: string; severity: string; verify_status: string; raw_json: { derived_from_finding_ids?: string[] } }[]>`
          SELECT id::text AS id, severity, verify_status, raw_json
          FROM findings
          WHERE job_id = ${composeAuditJobId}::uuid
          LIMIT 1`;
        assert.ok(composedFinding, "compose 画布应成功落库组合发现");
        assert.equal(composedFinding.severity, "high");
        assert.equal(composedFinding.verify_status, "pending", "达到 minVerifySeverity=high 的组合发现必须进入独立 Verify 作用域");
        assert.deepEqual(composedFinding.raw_json?.derived_from_finding_ids, [pLowA, pMedB].sort());

        const sourcePrimitivesAfter = await sql<{ id: string; severity: string; verify_status: string; disposition: string }[]>`
          SELECT id::text AS id, severity, verify_status, disposition
          FROM findings
          WHERE id = ANY(${[pLowA, pMedB]}::uuid[])
          ORDER BY id`;
        assert.equal(sourcePrimitivesAfter.length, 2);
        const sourceById = new Map(sourcePrimitivesAfter.map((r) => [r.id, r]));
        assert.equal(sourceById.get(pLowA)?.severity, "low", "来源低危原语 severity 不得被改写");
        assert.equal(sourceById.get(pLowA)?.verify_status, "pending", "来源低危原语 verify_status 不得被改写");
        assert.equal(sourceById.get(pMedB)?.severity, "medium", "来源中危原语 severity 不得被改写");
        assert.equal(sourceById.get(pMedB)?.verify_status, "pending", "来源中危原语 verify_status 不得被改写");
      } finally {
        await sql`DELETE FROM findings WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM finding_research WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM finding_dedupe_clusters WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM canvas_edges WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM canvas_nodes WHERE canvas_id IN (SELECT id FROM canvases WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${project2017}::uuid)`;
        await sql`DELETE FROM jobs WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM project_autodispatch_decisions WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM project_goal_rounds WHERE project_id = ${project2017}::uuid`;
        await sql`DELETE FROM canvases WHERE project_id = ${project2017}::uuid`;
        const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
        await deleteProjectsLeavingAuditShells(sql, [project2017]);
      }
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
