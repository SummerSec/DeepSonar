import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import type { MigrationConnection } from "../../migration-runner.js";
import {
  buildPlatformClaimsSnapshotSql,
  GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL,
  supportsAwaitingUsageProbeResult,
} from "../../../../../deploy/effect-usage-sql-contract.mjs";

const databaseUrl = process.env.TEST_DATABASE_URL;

test(
  "#1975 跨入口三类样本契约回归（完成/计划/知识、恢复/诊断、升级排空/对账、GET /jobs/:id）与 6 项实证缺陷",
  { skip: !databaseUrl },
  async (t) => {
    const adminUrl = new URL(databaseUrl!);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const dbName = `effect_contract_1975_${process.pid}_${Date.now()}`;
    const legacyDbName = `effect_contract_1975_s61_${process.pid}_${Date.now()}`;
    let endSql: (() => Promise<void>) | undefined;
    let closeApp: (() => Promise<unknown>) | null = null;
    let created = false;
    let createdLegacy = false;

    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;
      const url = new URL(databaseUrl!);
      url.pathname = `/${dbName}`;
      process.env.DATABASE_URL = url.toString();
      process.env.BLOB_DIR = `/tmp/effect-contract-1975-${process.pid}`;
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";

      const [
        { default: Fastify },
        dbModule,
        routesModule,
        { readRecoveryDiagnostics },
        { createAttempt },
        { countUnsettledEffects, runEffectReconcile },
        {
          drainBlockingEffectConditionSql,
          isActiveInflightEffect,
          projectionBlockingEffectConditionSql,
          projectionBlockingEffectForOwnerConditionSql,
        },
        { assertGatewayRecoveryAllowed },
        { persistNoEffectReceipt },
      ] = await Promise.all([
        import("fastify"),
        import("../../db.js"),
        import("../job-control/routes.js"),
        import("../job-control/recovery-diagnostics.js"),
        import("./application.js"),
        import("./reconcile-effects-runner.js"),
        import("./effect-status-predicates.js"),
        import("../../gateway-recovery-admission.js"),
        import("../../gateway-admission-receipt.js"),
      ]);

      const { sql, migrate } = dbModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      app.addHook("onRequest", (await import("../../auth.js")).authHook);
      routesModule.registerJobControlRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const migration = sql as unknown as MigrationConnection;
      const projectId = randomUUID();
      const canvasId = `canvas-1975-${projectId.slice(0, 8)}`;
      await sql`INSERT INTO projects(id, name) VALUES(${projectId}, 'effect-contract-1975')`;
      await sql`INSERT INTO canvases(id, project_id, title) VALUES(${canvasId}, ${projectId}, 'contract canvas')`;

      const resetEffects = async () => {
        await sql`DELETE FROM job_usage_ledger`;
        await sql`DELETE FROM job_attempt_effects`;
        await sql`DELETE FROM job_tokens`;
        await sql`DELETE FROM job_attempts`;
        await sql`DELETE FROM jobs`;
      };

      const seedJob = async (status: string, type = "explore") => {
        const jobId = randomUUID();
        await sql`INSERT INTO jobs(
          id, project_id, canvas_id, type, status, lease_expires_at, started_at, timeout_sec, agent_snapshot_json
        ) VALUES(
          ${jobId}, ${projectId}, ${canvasId}, ${type}, ${status},
          now() + interval '10 minutes', now(), 600,
          ${sql.json({ gateway_model_recovery: { enabled: true, max_retries: 2 } })}
        )`;
        return jobId;
      };

      const seedAwaitingUsageEffect = async (jobId: string, attemptId: string, requestNo = 1) => {
        const tokenId = randomUUID();
        const effectId = `gateway_model_request:tok:${requestNo}`;
        await sql`INSERT INTO job_tokens(
          id, job_id, project_id, token_prefix, token_hash, max_requests, workload, status, expires_at
        ) VALUES(
          ${tokenId}, ${jobId}, ${projectId}, ${`tok_${tokenId.slice(0, 8)}`}, 'hash', 100, 'main', 'revoked', now() + interval '1 hour'
        )`;
        await sql`INSERT INTO job_attempt_effects(
          attempt_id, job_id, effect_id, effect_kind, status, replay_policy,
          intent_json, resource_identity_json, settlement_json
        ) VALUES(
          ${attemptId}, ${jobId}, ${effectId}, 'gateway_model_request', 'unknown', 'never',
          ${sql.json({ workload: "main", recovery_policy_version: "1" })},
          ${sql.json({ job_token_id: tokenId, request_no: requestNo })},
          ${sql.json({ result: "unknown_effect" })}
        )`;
        await sql`INSERT INTO job_usage_ledger(
          job_id, project_id, attempt_id, job_token_id, effect_id, request_no, provider, settlement_status, source, workload
        ) VALUES(
          ${jobId}, ${projectId}, ${attemptId}, ${tokenId}, ${effectId}, ${requestNo}, 'openai', 'unknown', 'gateway_error', 'main'
        )`;
        return { tokenId, effectId };
      };

      await t.test("缺陷 1：Schema 61-75 缺 job_token_id/workload 列时宿主机探测 fail-closed 回退不报错", async () => {
        await admin.unsafe(`CREATE DATABASE "${legacyDbName}"`);
        createdLegacy = true;
        const legacyUrl = new URL(databaseUrl!);
        legacyUrl.pathname = `/${legacyDbName}`;
        const legacyDb = postgres(legacyUrl.toString(), { max: 1 });
        try {
          // 模拟 Schema 61 源库最小结构：job_usage_ledger 缺 job_token_id 与 workload
          await legacyDb.unsafe(`
            CREATE TABLE global_settings (id text PRIMARY KEY, claims_paused boolean NOT NULL, claims_pause_reason text);
            INSERT INTO global_settings VALUES ('global', true, 'platform_upgrade');
            CREATE TABLE jobs (id uuid PRIMARY KEY, project_id uuid NOT NULL, status text NOT NULL, agent_snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb);
            CREATE TABLE job_attempt_effects (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              attempt_id uuid NOT NULL,
              effect_id text NOT NULL,
              job_id uuid NOT NULL,
              effect_kind text NOT NULL,
              status text NOT NULL,
              intent_json jsonb NOT NULL DEFAULT '{}'::jsonb,
              resource_identity_json jsonb NOT NULL DEFAULT '{}'::jsonb,
              settlement_json jsonb NOT NULL DEFAULT '{}'::jsonb
            );
            CREATE TABLE job_usage_ledger (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              attempt_id uuid NOT NULL,
              effect_id text NOT NULL,
              job_id uuid NOT NULL,
              project_id uuid NOT NULL,
              request_no int NOT NULL,
              settlement_status text NOT NULL,
              source text NOT NULL
            );
          `);
          const jobId = randomUUID();
          await legacyDb`INSERT INTO jobs(id, project_id, status, agent_snapshot_json) VALUES(${jobId}, ${projectId}, 'succeeded', '{}'::jsonb)`;
          await legacyDb`INSERT INTO job_attempt_effects(attempt_id, effect_id, job_id, effect_kind, status)
            VALUES(${randomUUID()}, 'gw:1', ${jobId}, 'gateway_model_request', 'unknown')`;

          const [probe] = (await legacyDb.unsafe(GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL)) as {
            supports_awaiting_usage: boolean;
          }[];
          const supported = supportsAwaitingUsageProbeResult(probe?.supports_awaiting_usage);
          assert.equal(supported, false, "Schema 61 缺列源库探测必须返回 false");

          const snapshotSql = buildPlatformClaimsSnapshotSql({ supportsAwaitingUsage: supported });
          const [snap] = (await legacyDb.unsafe(snapshotSql)) as { json_build_object: Record<string, unknown> }[];
          assert.equal(snap.json_build_object.unknown_effect_attempts, 1, "缺列源库必须 fail-closed 计入全部 unknown");
          assert.equal(snap.json_build_object.effect_pending_attempts, 0);
        } finally {
          await legacyDb.end({ timeout: 5 });
        }
      });

      await t.test("缺陷 2：运行中 Job 正常在途 effect_pending 不进入 GET /jobs/:id 与 recovery-diagnostics 阻塞列表，非豁免种类与旧 Attempt 仍阻断", async () => {
        await resetEffects();
        const runningJob = await seedJob("running");
        const activeAttempt = String((await createAttempt(sql, runningJob)).id);
        await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status, replay_policy)
          VALUES(${activeAttempt}, ${runningJob}, 'agent_run:1', 'agent_run', 'effect_pending', 'never'),
                (${activeAttempt}, ${runningJob}, 'gw:1', 'gateway_model_request', 'effect_pending', 'never')`;

        const res = await app.inject({ method: "GET", url: `/jobs/${runningJob}` });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.deepEqual(body.effect_reconciliation.blocking_effects, [], "运行中正常在途 agent_run/gateway_model_request 不得误报阻塞");
        assert.deepEqual(body.effect_reconciliation.usage_awaiting_verification, []);

        const diag = await readRecoveryDiagnostics(sql, runningJob);
        assert.ok(diag);
        assert.deepEqual(diag.unresolved_effects, [], "recovery-diagnostics 不得误报运行中正常在途 effect_pending");

        // 加入非豁免种类 provision effect_pending：必须立即进入阻塞列表
        await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status, replay_policy)
          VALUES(${activeAttempt}, ${runningJob}, 'provision:1', 'provision', 'effect_pending', 'safe')`;
        const resProvision = await app.inject({ method: "GET", url: `/jobs/${runningJob}` });
        assert.equal(resProvision.json().effect_reconciliation.blocking_effects.length, 1);
        assert.equal(resProvision.json().effect_reconciliation.blocking_effects[0].effect_kind, "provision");
        const diagProvision = await readRecoveryDiagnostics(sql, runningJob);
        assert.equal(diagProvision?.unresolved_effects.length, 1);
        assert.equal(diagProvision?.unresolved_effects[0]?.effect_kind, "provision");

        await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=${runningJob}`;
        const expired = await app.inject({ method: "GET", url: `/jobs/${runningJob}` });
        assert.equal(expired.json().effect_reconciliation.blocking_effects.length, 3, "运行租约过期不得再视为正常在途");
        assert.equal((await readRecoveryDiagnostics(sql, runningJob))?.unresolved_effects.length, 3);
      });

      await t.test("#2100 准备阶段仅从详情和诊断排除正常在途效果，排空和收口仍阻塞", async () => {
        await resetEffects();
        const job = await seedJob("provisioning");
        const attempt = String((await createAttempt(sql, job)).id);
        const kinds = ["provision", "shared_asset_deliver"];
        await sql`UPDATE jobs SET claimed_at=now(), started_at=NULL, lease_expires_at=NULL,
          agent_snapshot_json=${sql.json({ runtime_knobs: { provision_timeout_sec: 60 } })} WHERE id=${job}`;
        await sql`UPDATE job_attempts SET phase='provision.effect_pending' WHERE id=${attempt}`;
        for (const kind of kinds) {
          await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status, effect_started_at)
            VALUES(${attempt}, ${job}, ${kind}, ${kind}, 'effect_pending', now())`;
          assert.equal(isActiveInflightEffect({ jobStatus: "provisioning", attemptStatus: "active",
            attemptCancelRequested: false, effectStatus: "effect_pending", effectKind: kind,
            effectAttemptId: attempt, attemptId: attempt }), false);
        }
        const blocked = await sql`SELECT e.effect_kind, ${drainBlockingEffectConditionSql(sql)} AS drain,
            ${projectionBlockingEffectConditionSql(sql)} AS closeout
          FROM job_attempt_effects e JOIN jobs j ON j.id=e.job_id JOIN job_attempts a ON a.id=e.attempt_id
          LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id WHERE e.job_id=${job}`;
        assert.equal(blocked.length, 2);
        assert.ok(blocked.every(row => row.drain === true && row.closeout === true));

        const check = async (expected: string[], reason: string) => {
          const detail = await app.inject({ method: "GET", url: `/jobs/${job}` });
          const recovery = await app.inject({ method: "GET", url: `/jobs/${job}/recovery-diagnostics` });
          assert.equal(detail.statusCode, 200, reason);
          assert.equal(recovery.statusCode, 200, reason);
          const body = detail.json();
          const diag = recovery.json();
          const effectKinds = (rows: { effect_kind: string }[]) => rows.map(row => row.effect_kind).sort();
          assert.ok(body.effects.length >= 2, "不得过滤原始账本");
          assert.ok(!("visible_unsettled" in body.effects[0]), "仅在内部使用展示谓词");
          assert.deepEqual(effectKinds(body.effect_reconciliation.blocking_effects), expected, reason);
          assert.deepEqual(effectKinds(diag.unresolved_effects), expected, reason);
          assert.equal(diag.classification.signals.unresolved_effect_count, expected.length, reason);
          assert.deepEqual(diag.classification.signals.unresolved_effect_kinds, expected, reason);
          assert.equal(diag.next_actions.filter((row: { action: string }) => row.action === "settle_effect").length, expected.length, reason);
        };
        await check([], "领取后、运行租约签发前");
        await sql`UPDATE jobs SET lease_expires_at=now()+interval '1 minute' WHERE id=${job}`;
        await check([], "租约有效");
        await sql`UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=${job}`;
        await check(kinds, "过期租约");
        await sql`UPDATE jobs SET lease_expires_at=NULL, claimed_at=now()-interval '80 seconds' WHERE id=${job}`;
        await check(kinds, "超过冻结准备时限");
        await sql`UPDATE job_attempts SET state_json=${sql.json({ provision_copy_active_at: new Date().toISOString() })} WHERE id=${attempt}`;
        await check([], "宿主仍在拷贝");
        await sql`UPDATE jobs SET claimed_at=now()-interval '130 seconds' WHERE id=${job}`;
        await check(kinds, "拷贝也不得超过硬上限");
        await sql`UPDATE jobs SET claimed_at=now(), error='准备失败' WHERE id=${job}`;
        await check(kinds, "准备故障");
        await sql`UPDATE jobs SET error=NULL, execution_deadline_at=now()-interval '1 second' WHERE id=${job}`;
        await check(kinds, "执行截止时间已过");
        await sql`UPDATE jobs SET execution_deadline_at=NULL WHERE id=${job}`;
        await sql`UPDATE job_attempt_effects SET error='投递失败' WHERE effect_kind='shared_asset_deliver'`;
        await check(["shared_asset_deliver"], "投递故障");
        await sql`UPDATE job_attempt_effects SET error=NULL WHERE job_id=${job}`;
        await sql`UPDATE job_attempts SET phase='terminal' WHERE id=${attempt}`;
        await check(kinds, "终态阶段残留");
        await sql`UPDATE job_attempts SET phase='preparing', cancel_requested=true, cancel_requested_at=now() WHERE id=${attempt}`;
        await check(kinds, "已请求取消");
        await sql`UPDATE job_attempts SET cancel_requested=false, cancel_requested_at=NULL, status='interrupted' WHERE id=${attempt}`;
        await check(kinds, "失联的旧执行");
        await sql`UPDATE job_attempts SET status='active' WHERE id=${attempt}`;
        for (const status of ["failed", "timeout", "orphan", "running"]) {
          await sql`UPDATE jobs SET status=${status} WHERE id=${job}`;
          await check(kinds, status);
        }
        await sql`UPDATE jobs SET status='provisioning' WHERE id=${job}`;
        await sql`UPDATE job_attempt_effects SET status='unknown' WHERE effect_kind='provision'`;
        await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status)
          VALUES(${attempt}, ${job}, 'destroy', 'sandbox_destroy', 'effect_pending')`;
        await check(["provision", "sandbox_destroy"], "不隐藏未知结果或其他类型的未决操作");
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${job}`;
        await check(["provision", "sandbox_destroy", "shared_asset_deliver"], "终态残留");
      });

      await t.test("缺陷 3 & 5：仅剩待核实用量时，排空/知识收口/对账 CLI 均不阻断且显式区分 unblocked_awaiting_usage", async () => {
        await resetEffects();
        const doneJob = await seedJob("succeeded");
        const attemptId = String((await createAttempt(sql, doneJob)).id);
        await sql`UPDATE job_attempts SET status='succeeded', finished_at=now() WHERE id=${attemptId}`;
        await seedAwaitingUsageEffect(doneJob, attemptId, 1);

        // 1) 排空/知识收口共享谓词：0 阻断
        const [drainBlocked] = await sql`SELECT 1 FROM job_attempt_effects e
          LEFT JOIN job_usage_ledger l
            ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id AND l.job_id=e.job_id AND l.project_id=${projectId}
          WHERE e.job_id=${doneJob} AND ${drainBlockingEffectConditionSql(sql)} LIMIT 1`;
        assert.equal(drainBlocked, undefined, "待核实用量不得阻塞知识收口与排空");

        // 2) 宿主机当前 schema 探测 + 快照 SQL：unknown_effect_attempts=0
        const [probe] = (await sql.unsafe(GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL)) as {
          supports_awaiting_usage: boolean;
        }[];
        assert.equal(supportsAwaitingUsageProbeResult(probe?.supports_awaiting_usage), true);
        const [snap] = (await sql.unsafe(buildPlatformClaimsSnapshotSql({ supportsAwaitingUsage: true }))) as {
          json_build_object: Record<string, unknown>;
        }[];
        assert.equal(snap.json_build_object.unknown_effect_attempts, 0);

        // 3) 对账 CLI runner：ok=true 且明确标识 backlog_clear=false, settlement_state=unblocked_awaiting_usage
        const scan = await runEffectReconcile(migration, { action: "scan", operation_id: "op-1975-scan" });
        assert.equal(scan.ok, true);
        assert.equal(scan.blocking_undecided_count, 0);
        assert.equal(scan.usage_awaiting_verification_count, 1);
        assert.equal(scan.backlog_clear, false);
        assert.equal(scan.settlement_state, "unblocked_awaiting_usage");

        assert.deepEqual(await countUnsettledEffects(migration), {
          total: 1,
          blocking: 0,
          usage_awaiting_verification: 1,
        });

        // 4) GET /jobs/:id：归入 usage_awaiting_verification，blocking_effects 为空
        const detailRes = await app.inject({ method: "GET", url: `/jobs/${doneJob}` });
        assert.equal(detailRes.json().effect_reconciliation.blocking_effects.length, 0);
        assert.equal(detailRes.json().effect_reconciliation.usage_awaiting_verification.length, 1);
      });

      await t.test("缺陷 4：旧失败 Attempt 遗留 effect_pending 不会被同 Job 新活跃 running Attempt 遮蔽", async () => {
        await resetEffects();
        const jobId = await seedJob("running");
        const oldAttempt = String((await createAttempt(sql, jobId)).id);
        await sql`UPDATE job_attempts SET status='failed', finished_at=now() WHERE id=${oldAttempt}`;
        await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status, replay_policy)
          VALUES(${oldAttempt}, ${jobId}, 'agent_run:1', 'agent_run', 'effect_pending', 'never')`;
        // 新建活跃 running Attempt #2
        const activeAttempt = String((await createAttempt(sql, jobId)).id);
        await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status, replay_policy)
          VALUES(${activeAttempt}, ${jobId}, 'agent_run:2', 'agent_run', 'effect_pending', 'never')`;

        const joinedRows = await sql`SELECT e.effect_id FROM job_attempt_effects e
          JOIN jobs j ON j.id=e.job_id
          LEFT JOIN job_attempts a ON a.id=e.attempt_id AND a.job_id=e.job_id
          LEFT JOIN job_usage_ledger l
            ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id AND l.job_id=e.job_id AND l.project_id=j.project_id
          WHERE j.id=${jobId} AND ${projectionBlockingEffectConditionSql(sql)}`;
        assert.deepEqual(joinedRows.map((r) => r.effect_id), ["agent_run:1"], "旧失败 Attempt 的 effect_pending 必须保持阻断，不被新 Attempt 遮蔽");

        const ownerRows = await sql`SELECT e.effect_id FROM job_attempt_effects e
          JOIN jobs owner ON owner.id=e.job_id
          LEFT JOIN job_usage_ledger l
            ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id AND l.job_id=e.job_id AND l.project_id=owner.project_id
          WHERE owner.id=${jobId} AND ${projectionBlockingEffectForOwnerConditionSql(sql)}`;
        assert.deepEqual(ownerRows.map((r) => r.effect_id), ["agent_run:1"], "owner 谓词同样不得被新活跃 Attempt 遮蔽");

        // 标记新 Attempt cancel_requested=true 后，连同 agent_run:2 也转为阻断
        await sql`UPDATE job_attempts SET cancel_requested=true, cancel_requested_at=now() WHERE id=${activeAttempt}`;
        const cancelledRows = await sql`SELECT e.effect_id FROM job_attempt_effects e
          JOIN jobs j ON j.id=e.job_id
          LEFT JOIN job_attempts a ON a.id=e.attempt_id AND a.job_id=e.job_id
          LEFT JOIN job_usage_ledger l
            ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id AND l.job_id=e.job_id AND l.project_id=j.project_id
          WHERE j.id=${jobId} AND ${projectionBlockingEffectConditionSql(sql)}
          ORDER BY e.effect_id`;
        assert.deepEqual(cancelledRows.map((r) => r.effect_id), ["agent_run:1", "agent_run:2"]);
      });

      await t.test("缺陷 6：网关瞬时恢复准入豁免当前活动 Attempt 的 agent_resume，且对 unknown 严守 fail-closed", async () => {
        await resetEffects();
        const jobId = await seedJob("running");
        const attemptId = String((await createAttempt(sql, jobId)).id);
        const credentialId = randomUUID();
        const tokenId = randomUUID();
        const req1 = randomUUID();
        const req2 = randomUUID();
        const req3 = randomUUID();
        await sql`INSERT INTO credentials(
          id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4
        ) VALUES(
          ${credentialId}, 'fixture-cred', 'llm_provider', 'openai', ${projectId}, 'cipher', 'nonce', 'tag', ${credentialId}, '1234'
        )`;
        await sql`INSERT INTO job_tokens(
          id, job_id, project_id, credential_id, token_prefix, token_hash, max_requests, workload, status, expires_at
        ) VALUES(
          ${tokenId}, ${jobId}, ${projectId}, ${credentialId}, ${`tok_${tokenId.slice(0, 8)}`}, 'hash', 100, 'main', 'active', now() + interval '1 hour'
        )`;
        await sql`INSERT INTO job_attempt_effects(attempt_id, job_id, effect_id, effect_kind, status, replay_policy)
          VALUES(${attemptId}, ${jobId}, 'agent_resume:1', 'agent_resume', 'effect_pending', 'never')`;

        const inputDigest = "a".repeat(64);
        const persisted = await persistNoEffectReceipt(sql, {
          jobId,
          attemptId,
          tokenId,
          workload: "main",
          requestId: req1,
          reason: "gateway_transient",
        });
        assert.equal(persisted, true, "no-effect receipt 必须持久化成功");

        const snapshot = { runtime_knobs: { gateway_model_retries: 2 } };
        await assert.doesNotReject(
          assertGatewayRecoveryAllowed(
            sql,
            {
              jobId,
              attemptId,
              tokenId,
              requestId: req2,
              retryOf: req1,
              provider: "openai",
              model: "gpt-4o",
              method: "POST",
              upstreamPath: "/v1/responses",
              inputDigest,
            },
            snapshot,
          ),
          "活动 Attempt 的 agent_resume effect_pending 必须被网关瞬时恢复准入放行",
        );

        // 红线：即使存在待核实用量 unknown，网关瞬时恢复准入也必须严守 fail-closed 拒绝重放
        await seedAwaitingUsageEffect(jobId, attemptId, 99);
        await assert.rejects(
          assertGatewayRecoveryAllowed(
            sql,
            {
              jobId,
              attemptId,
              tokenId,
              requestId: req3,
              retryOf: req1,
              provider: "openai",
              model: "gpt-4o",
              method: "POST",
              upstreamPath: "/v1/responses",
              inputDigest,
            },
            snapshot,
          ),
          (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "gateway_recovery_effect_unresolved"),
          "严守未知外部效果禁止自动重放红线",
        );
      });
    } finally {
      await closeApp?.();
      await endSql?.();
      if (created) {
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${dbName}' AND pid <> pg_backend_pid()`);
        await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      }
      if (createdLegacy) {
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${legacyDbName}' AND pid <> pg_backend_pid()`);
        await admin.unsafe(`DROP DATABASE IF EXISTS "${legacyDbName}"`);
      }
      await admin.end({ timeout: 5 });
    }
  },
);
