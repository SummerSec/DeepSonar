import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL;

test("waiting classification and recovery diagnostics expose the #1036 A/D operator surface", { skip: !databaseUrl },
  async () => {
    const adminUrl = new URL(databaseUrl!);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `recovery_diagnostics_${process.pid}_${Date.now()}`;
    let endSql: (() => Promise<void>) | undefined;
    let closeApp: (() => Promise<unknown>) | null = null;
    let created = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      created = true;
      const url = new URL(databaseUrl!);
      url.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = url.toString();
      process.env.BLOB_DIR = "/tmp/recovery-diagnostics-blobs";
      process.env.AGENT_MODE = "fake";
      // #1036 review：企 401/鉴权拒绝必须在鉴权启用时断言；不设这个环境变量时
      // 无 Token 请求会拿到 INTERNAL 匿名 admin，断言会掩盖真实边界。
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      const [
        { default: Fastify },
        dbModule,
        routesModule,
        authModule,
        { createAttempt },
        receiptModule,
        recoveryModule,
        repairModule,
        { DonePayload },
      ] = await Promise.all([
        import("fastify"),
        import("../../db.js"),
        import("./routes.js"),
        import("../../auth.js"),
        import("../job-attempt/application.js"),
        import("../event-ingestion/completion-receipt.js"),
        import("../job-attempt/recovery.js"),
        import("../platform-api/repair.js"),
        import("@deepsonar/shared-types"),
      ]);
      const { sql, migrate } = dbModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false });
      app.addHook("onRequest", authModule.authHook);
      routesModule.registerJobControlRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID(), otherProjectId = randomUUID();
      const stoppedCanvas = randomUUID(), canvasId = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES (${projectId},'recovery diag'), (${otherProjectId},'other')`;
      await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES
        (${stoppedCanvas},${projectId},'stopped',${sql.json({ plan_objective: { status: "stopped" } })}),
        (${canvasId},${projectId},'normal',${sql.json({})})`;

      const authorizationJob = randomUUID(), businessJob = randomUUID(), stoppedJob = randomUUID(), silentJob = randomUUID();
      const runningJob = randomUUID(), otherProjectJob = randomUUID();
      const platformExhaustedJob = randomUUID(), modelExhaustedJob = randomUUID();
      const unconfirmedExhaustedJob = randomUUID(), recoveryFailedJob = randomUUID(), spoofedJob = randomUUID();
      const defaultSnapshot = { name: "audit" };
      for (const [id, canvas] of [
        [authorizationJob, canvasId], [businessJob, canvasId], [stoppedJob, stoppedCanvas],
        [silentJob, canvasId], [runningJob, canvasId], [otherProjectJob, null],
        [platformExhaustedJob, canvasId], [modelExhaustedJob, canvasId],
        [unconfirmedExhaustedJob, canvasId], [recoveryFailedJob, canvasId], [spoofedJob, canvasId],
      ] as const) {
        const initialStatus = id === runningJob || id === modelExhaustedJob ? "running" : "waiting_human";
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,lease_expires_at)
          VALUES(${id},${id === otherProjectJob ? otherProjectId : projectId},${canvas},'audit',
          ${initialStatus},${sql.json(defaultSnapshot)},
          ${id === otherProjectJob ? null : sql`now()`},${id === otherProjectJob ? null : sql`now() + interval '1 hour'`})`;
      }
      const authorizationAttempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, authorizationJob));
      await sql`INSERT INTO events(job_id,attempt_id,event_id,job_seq,type,payload_json)
        VALUES(${authorizationJob},${String(authorizationAttempt.id)},${randomUUID()},1,'human',${sql.json({
          reason: `RECOVERY_TEST_REDACTIONS_NONSENSITIVE_${process.pid}`, subject: { type: "platform_blocker", kind: "authorization" },
        })})`;
      // 诊断面与 operator settlement 都以 job_attempt_effects.id 为准，effect_id 只是外部标识。
      const authorizationEffectOne = randomUUID();
      const authorizationEffectTwo = randomUUID();
      const [{ id: authorizationEffectRowOne }] = await sql<{ id: string }[]>`INSERT INTO job_attempt_effects(job_id,attempt_id,effect_id,effect_kind,status,replay_policy)
        VALUES(${authorizationJob},${String(authorizationAttempt.id)},${authorizationEffectOne},'gateway_model_request','unknown','never')
        RETURNING id::text AS id`;
      const [{ id: authorizationEffectRowTwo }] = await sql<{ id: string }[]>`INSERT INTO job_attempt_effects(job_id,attempt_id,effect_id,effect_kind,status,replay_policy)
        VALUES(${authorizationJob},${String(authorizationAttempt.id)},${authorizationEffectTwo},'agent_run','effect_pending','never')
        RETURNING id::text AS id`;
      const businessAttempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, businessJob));
      await sql`INSERT INTO events(job_id,attempt_id,event_id,job_seq,type,payload_json)
        VALUES(${businessJob},${String(businessAttempt.id)},${randomUUID()},1,'human',${sql.json({
          reason: `RECOVERY_TEST_REDACTIONS_NONSENSITIVE_${process.pid}`,
          // 真实 Finding subject 契约：只有 type/finding_id/subject_revision，没有 kind。
          subject: { type: "finding", finding_id: randomUUID(), subject_revision: 1 },
        })})`;

      // #1036 A + #1752：区分回执身份核对与拒绝归因：
      // 1) platformExhaustedJob：8 条内核身份齐全的平台阻塞拒绝码 -> confirmed_platform_dead_end；
      // 2) modelExhaustedJob：走真实 recordCompletionProposal 写入 8 次不同超长摘要 invalid_done 拒绝 -> model_repair_exhausted；
      // 3) unconfirmedExhaustedJob：8 条历史无 error_code 的合法拒绝 -> unconfirmed_repair_exhausted（次数耗尽、原因未确认）；
      // 4) recoveryFailedJob：仅 1 次拒绝但最新 Attempt 有内核确认的 completion_recovery 失败停止 -> confirmed_platform_dead_end；
      // 5) spoofedJob：仅形状相似、缺 event_dedup/派生 ID（即便带平台阻塞码）-> no_signal + verified=false。
      const limit = receiptModule.COMPLETION_REPAIR_LIMIT;
      for (const [jobId, kernelValid, errorCodeForIndex] of [
        [platformExhaustedJob, true, (index: number) => (index % 2 === 0 ? "COMPLETION_EFFECT_UNKNOWN" : "REPAIR_USAGE_UNKNOWN")],
        [unconfirmedExhaustedJob, true, () => undefined],
        [spoofedJob, false, () => "COMPLETION_EFFECT_UNKNOWN"],
      ] as const) {
        const attempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
        for (let index = 0; index < limit; index += 1) {
          const key = `diag-repair-${jobId}-${index}`;
          const eventId = kernelValid ? receiptModule.completionReceiptId(jobId, key) : randomUUID();
          const errorCode = errorCodeForIndex(index);
          const body = errorCode !== undefined
            ? { accepted: false, error_code: errorCode }
            : { accepted: false };
          const payload = {
            v: 1, operation: "mark_job_done", idempotency_key: key,
            input_digest: "a".repeat(64), snapshot_digest: "b".repeat(64), proposal_revision: index,
            attempt_id: String(attempt.id), repair_token_limit: null,
            status: "rejected", result: { statusCode: 409, body },
          };
          if (kernelValid) {
            // 其他项目的同名标记不得增加回执计数或干扰归属核对。
            await sql`INSERT INTO event_dedup(job_id,event_id) VALUES
              (${jobId},${eventId}), (${otherProjectJob},${eventId})`;
          }
          await sql`INSERT INTO events(job_id,attempt_id,event_id,job_seq,type,payload_json)
            VALUES(${jobId},${String(attempt.id)},${eventId},${index + 1},'control_receipt',${sql.json(payload)})`;
        }
      }

      // 复用 completion.integration.test.ts 的 8 次超长摘要样本走真实 recordCompletionProposal 落库。
      await sql.begin(tx => createAttempt(tx as unknown as typeof sql, modelExhaustedJob));
      const snapshotDigest = receiptModule.completionInputDigest(defaultSnapshot);
      for (let revision = 0; revision < limit; revision += 1) {
        const key = randomUUID();
        const rawInput = { summary: "x".repeat(8193 + revision) };
        const parsedDone = DonePayload.safeParse(rawInput);
        assert.equal(parsedDone.success, false, "oversized summary must fail DonePayload schema validation");
        const schemaFailureBody = repairModule.controlSchemaRejection({
          operation: "mark_job_done",
          code: "invalid_done",
          issues: parsedDone.error.issues,
          rawInput,
          idempotencyKey: key,
        });
        const proposed = await receiptModule.recordCompletionProposal({
          db: sql,
          jobId: modelExhaustedJob,
          projectId,
          snapshotDigest,
          key,
          revision,
          rawInput,
          schemaFailure: { statusCode: 422, body: { ...schemaFailureBody } },
          prepare: async () => ({ statusCode: 200, body: { completion_prepared: true } }),
        });
        assert.equal(proposed.statusCode, 422);
        assert.equal(proposed.body.error_code, "invalid_done");
      }
      const ninth = await receiptModule.recordCompletionProposal({
        db: sql,
        jobId: modelExhaustedJob,
        projectId,
        snapshotDigest,
        key: randomUUID(),
        revision: limit,
        rawInput: { summary: "valid completion after budget exhausted" },
        prepare: async () => ({ statusCode: 200, body: { completion_prepared: true } }),
      });
      assert.equal(ninth.body.error_code, "COMPLETION_REPAIR_EXHAUSTED");
      await sql`UPDATE jobs SET status='waiting_human' WHERE id=${modelExhaustedJob}`;

      // 最新 Attempt 的内核 completion_recovery 持久停止事实（无未决效果但恢复已耗尽停止）-> confirmed_platform_dead_end。
      const recoveryFailedAttempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, recoveryFailedJob));
      const recoveryAttemptId = String(recoveryFailedAttempt.id);
      const recoveryRef = recoveryModule.completionRecoveryIdentity(recoveryFailedJob, recoveryAttemptId);
      const closedRecoveryEventId = recoveryModule.completionRecoveryIdentity(
        recoveryFailedJob,
        recoveryAttemptId,
        "state:1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:closed:platform_recovery_exhausted",
      );
      const recoveryBase = {
        v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
        recovery_ref: recoveryRef, target_job_id: recoveryFailedJob, target_attempt_id: recoveryAttemptId,
        project_id: projectId, canvas_id: canvasId, snapshot_sha256: snapshotDigest,
        evidence_sha256: "a".repeat(64), receipt_ref: randomUUID(),
        first_observed_at: new Date().toISOString(), deadline: new Date().toISOString(),
        wake_limit: 3, wakes_used: 3, blocking: { unknown: 0, pending: 0 }, effects: [],
        truncated: false, remaining: 0,
      };
      await sql`INSERT INTO event_dedup(job_id,event_id) VALUES
        (${recoveryFailedJob},${recoveryRef}), (${recoveryFailedJob},${closedRecoveryEventId}),
        (${otherProjectJob},${closedRecoveryEventId})`;
      await sql`INSERT INTO events(job_id,attempt_id,event_id,job_seq,type,payload_json) VALUES
        (${recoveryFailedJob},${recoveryAttemptId},${recoveryRef},1,'control_receipt',${sql.json({
          ...recoveryBase, recovery_revision: 1, status: "needed", code: "COMPLETION_EFFECT_UNKNOWN",
        })}),
        (${recoveryFailedJob},${recoveryAttemptId},${closedRecoveryEventId},2,'control_receipt',${sql.json({
          ...recoveryBase, recovery_revision: 2, status: "closed", code: "platform_recovery_exhausted",
          stop_reason: "platform_recovery_exhausted",
        })})`;

      const adminToken = authModule.generateToken();
      await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
        VALUES ('diag-admin',NULL,${adminToken.prefix},${adminToken.hash},${["admin"]})`;
      const projectToken = authModule.generateToken();
      await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
        VALUES ('diag-project',${projectId},${projectToken.prefix},${projectToken.hash},${["jobs:read","jobs:control"]})`;
      // 项目内的 admin：用于证明多 project_id 时逐个做范围校验，而不是只看第一个。
      const scopedAdminToken = authModule.generateToken();
      await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
        VALUES ('diag-scoped-admin',${projectId},${scopedAdminToken.prefix},${scopedAdminToken.hash},${["admin"]})`;
      const scopedAdminHeaders = { authorization: `Bearer ${scopedAdminToken.plaintext}` };
      const adminHeaders = { authorization: `Bearer ${adminToken.plaintext}` };
      const projectHeaders = { authorization: `Bearer ${projectToken.plaintext}` };

      const list = await app.inject({ method: "GET", url: "/jobs/waiting-classification", headers: adminHeaders });
      assert.equal(list.statusCode, 200, list.body);
      const items = list.json().items as Array<Record<string, any>>;
      assert.equal(items.length, 10, "unfiltered: nine target-project waits plus the other-project wait; running stays outside");
      const byId = new Map(items.map((row) => [row.job_id, row] as const));
      assert.equal(byId.get(authorizationJob)?.category, "unknown_effects");
      assert.deepEqual(byId.get(authorizationJob)?.signals.unresolved_effect_kinds, ["agent_run", "gateway_model_request"],
        "kind list is sorted so the projection does not depend on array_agg order");
      assert.equal(byId.get(authorizationJob)?.signals.human_subject_kind, "authorization",
        "unknown effects win precedence, human signal stays populated");
      assert.equal(byId.get(businessJob)?.category, "human_decision");
      assert.equal(byId.get(stoppedJob)?.category, "confirmed_platform_dead_end");
      assert.equal(byId.get(stoppedJob)?.signals.plan_objective_stopped, true);
      assert.equal(byId.get(platformExhaustedJob)?.category, "confirmed_platform_dead_end",
        "内核身份齐全且全部为平台阻塞码的连续拒绝回执才构成平台死路");
      assert.equal(byId.get(platformExhaustedJob)?.signals.rejected_completion_verified, true);
      assert.equal(byId.get(platformExhaustedJob)?.signals.rejected_completion_cause, "platform_blocker");
      assert.deepEqual(
        byId.get(platformExhaustedJob)?.signals.rejected_completion_error_codes,
        ["COMPLETION_EFFECT_UNKNOWN", "REPAIR_USAGE_UNKNOWN"],
      );
      assert.equal(byId.get(modelExhaustedJob)?.category, "model_repair_exhausted",
        "8 次模型可修正 invalid_done 拒绝耗尽必须归为 model_repair_exhausted，不得标为平台死路");
      assert.equal(byId.get(modelExhaustedJob)?.signals.rejected_completion_verified, true);
      assert.equal(byId.get(modelExhaustedJob)?.signals.rejected_completion_cause, "model_correctable");
      assert.deepEqual(byId.get(modelExhaustedJob)?.signals.rejected_completion_error_codes, ["invalid_done"]);
      assert.equal(byId.get(unconfirmedExhaustedJob)?.category, "unconfirmed_repair_exhausted",
        "8 次无 error_code 的历史回执身份虽核对通过，但归因未确认，不得标为 confirmed_platform_dead_end");
      assert.equal(byId.get(unconfirmedExhaustedJob)?.signals.rejected_completion_verified, true);
      assert.equal(byId.get(unconfirmedExhaustedJob)?.signals.rejected_completion_cause, "unconfirmed");
      assert.deepEqual(byId.get(unconfirmedExhaustedJob)?.signals.rejected_completion_error_codes, []);
      assert.equal(byId.get(recoveryFailedJob)?.category, "confirmed_platform_dead_end",
        "最新 Attempt 存在经内核核验的 completion_recovery 失败停止时归为 confirmed_platform_dead_end");
      assert.equal(byId.get(recoveryFailedJob)?.signals.platform_recovery_failed, true);
      assert.equal(byId.get(spoofedJob)?.category, "no_signal",
        "只有回执形状、没有 event_dedup/派生事件 ID/Attempt 归属时不得判死路或耗尽");
      assert.equal(byId.get(spoofedJob)?.signals.rejected_completion_verified, false);
      assert.equal(byId.get(spoofedJob)?.signals.rejected_completion_cause, null);
      assert.deepEqual(byId.get(spoofedJob)?.signals.rejected_completion_error_codes, []);
      assert.equal(byId.get(spoofedJob)?.signals.rejected_completion_count, limit);
      assert.equal(byId.get(silentJob)?.category, "no_signal");
      const serialized = list.body;
      assert.ok(!serialized.includes(`RECOVERY_TEST_REDACTIONS_NONSENSITIVE_${process.pid}`),
        "the diagnosis endpoint never echoes business payload text");
      assert.ok(!serialized.includes("reason"), "no payload fields (reason/title/message) leave the surface");

      const scoped = await app.inject({
        method: "GET", url: `/jobs/waiting-classification?project_id=${projectId}`, headers: adminHeaders,
      });
      assert.equal(scoped.statusCode, 200, scoped.body);
      const scopedItems = scoped.json().items as Array<Record<string, any>>;
      assert.equal(scopedItems.length, 9, "the nine target-project waiting jobs stay, running/other-project excluded");
      assert.ok(scopedItems.every((row) => row.project_id === projectId),
        "?project_id is an inclusion filter: every returned row belongs to that project");
      assert.ok(!scopedItems.some((row) => row.job_id === otherProjectJob), "other-project job never appears");
      const inScopeAdmin = await app.inject({
        method: "GET", url: `/jobs/waiting-classification?project_id=${projectId}`, headers: scopedAdminHeaders,
      });
      assert.equal(inScopeAdmin.statusCode, 200, inScopeAdmin.body);
      const wrongProject = await app.inject({
        method: "GET", url: `/jobs/waiting-classification?project_id=${otherProjectId}`, headers: scopedAdminHeaders,
      });
      assert.equal(wrongProject.statusCode, 403, wrongProject.body);
      const multiProject = await app.inject({
        method: "GET", url: `/jobs/waiting-classification?project_id=${projectId},${otherProjectId}`, headers: scopedAdminHeaders,
      });
      assert.equal(multiProject.statusCode, 403, "every requested project id is scope-checked, not only the first");
      assert.equal(multiProject.json().error_code, "PROJECT_MISMATCH", multiProject.body);
      // #1036 review P1：项目限定的 admin 在不带 project_id 时也不能盘点到全平台——
      // 过滤值永远不是授权，范围必须强制收敛到 admin 自身项目。
      const scopedList = await app.inject({ method: "GET", url: "/jobs/waiting-classification", headers: scopedAdminHeaders });
      assert.equal(scopedList.statusCode, 200, scopedList.body);
      const scopedListItems = scopedList.json().items as Array<{ job_id: string; project_id: string }>;
      assert.ok(scopedListItems.length > 0, "forced self-project scoping still returns rows");
      assert.ok(scopedListItems.every((row) => row.project_id === projectId),
        "a project-bound admin without ?project_id only sees its own project");
      assert.ok(!scopedListItems.some((row) => row.job_id === otherProjectJob), "other-project job never appears");
      assert.equal(scopedList.json().project_scoped, true, "forced scoping is still reported as scoped");
      const filtered = await app.inject({
        method: "GET", url: "/jobs/waiting-classification?status=failed,timeout", headers: adminHeaders,
      });
      assert.equal(filtered.statusCode, 200, filtered.body);
      assert.equal((filtered.json().items as unknown[]).length, 0);
      const badStatus = await app.inject({
        method: "GET", url: "/jobs/waiting-classification?status=running", headers: adminHeaders,
      });
      assert.equal(badStatus.statusCode, 400, badStatus.body);
      const badLimit = await app.inject({
        method: "GET", url: "/jobs/waiting-classification?limit=0", headers: adminHeaders,
      });
      assert.equal(badLimit.statusCode, 400, badLimit.body);
      const forbidden = await app.inject({
        method: "GET", url: "/jobs/waiting-classification", headers: projectHeaders,
      });
      assert.equal(forbidden.statusCode, 403, forbidden.body);

      const detail = await app.inject({
        method: "GET", url: `/jobs/${authorizationJob}/recovery-diagnostics`, headers: adminHeaders,
      });
      assert.equal(detail.statusCode, 200, detail.body);
      const diagnostics = detail.json();
      assert.equal(diagnostics.classification.category, "unknown_effects");
      assert.equal(diagnostics.unresolved_effects.length, 2);
      assert.equal(diagnostics.unresolved_effects[0].status, "unknown");
      const settle = diagnostics.next_actions.find((a: { action: string }) => a.action === "settle_effect");
      assert.ok(settle);
      assert.ok((settle as { path: string }).path.includes(`/jobs/${authorizationJob}/effects/`));
      assert.equal(diagnostics.repair_budget, null, "no repair receipts inserted -> no budget row");

      const noEffects = await app.inject({
        method: "GET", url: `/jobs/${businessJob}/recovery-diagnostics`, headers: adminHeaders,
      });
      assert.equal(noEffects.statusCode, 200, noEffects.body);
      assert.equal((noEffects.json().classification as { category: string }).category, "human_decision");
      assert.equal((noEffects.json().unresolved_effects as unknown[]).length, 0);

      for (const [targetId, expectedCategory, expectedCause] of [
        [platformExhaustedJob, "confirmed_platform_dead_end", "platform_blocker"],
        [modelExhaustedJob, "model_repair_exhausted", "model_correctable"],
        [unconfirmedExhaustedJob, "unconfirmed_repair_exhausted", "unconfirmed"],
        [recoveryFailedJob, "confirmed_platform_dead_end", null],
      ] as const) {
        const diagRes = await app.inject({
          method: "GET", url: `/jobs/${targetId}/recovery-diagnostics`, headers: adminHeaders,
        });
        assert.equal(diagRes.statusCode, 200, diagRes.body);
        const body = diagRes.json();
        assert.equal(body.classification.category, expectedCategory, targetId);
        assert.equal(body.classification.signals.rejected_completion_cause, expectedCause, targetId);
        assert.ok(!diagRes.body.includes("reason"), "single-job recovery diagnostics never leaks reason field");
      }
      const missing = await app.inject({
        method: "GET", url: `/jobs/${randomUUID()}/recovery-diagnostics`, headers: adminHeaders,
      });
      assert.equal(missing.statusCode, 404, missing.body);
      const disabled = await app.inject({
        method: "GET", url: `/jobs/${authorizationJob}/recovery-diagnostics`, headers: projectHeaders,
      });
      assert.equal(disabled.statusCode, 403, disabled.body);
      const anonymous = await app.inject({ method: "GET", url: `/jobs/${authorizationJob}/recovery-diagnostics` });
      assert.equal(anonymous.statusCode, 401, anonymous.body);

      // #1036 D3 评审回归：人工结清后用量仍未知的效果必须留在诊断面里，且不再建议
      // 重复结清；先把 attempt 置为非 active，让真实 operator settlement 可以通过。
      await sql`UPDATE job_attempts SET status='failed' WHERE id=${String(authorizationAttempt.id)}`;
      const { settleEffectByOperator } = await import("../job-attempt/reconcile-effects-runner.js");
      const settled = await settleEffectByOperator(sql as unknown as never, {
        effect_id: authorizationEffectRowOne, outcome: "not_applied",
        evidence: `recovery diagnostics regression ${process.pid}`,
        operation_id: `diag-settle-${process.pid}`,
      });
      assert.equal(settled.settled, true, "fixture settlement must go through the real operator path");
      const afterSettle = await app.inject({
        method: "GET", url: `/jobs/${authorizationJob}/recovery-diagnostics`, headers: adminHeaders,
      });
      assert.equal(afterSettle.statusCode, 200, afterSettle.body);
      const after = afterSettle.json() as {
        unresolved_effects: { effect_id: string }[];
        settled_usage_unknown: { effect_id: string; settled_via: string; ledger_settlement_status: string | null }[];
        next_actions: { action: string; path: string }[];
      };
      assert.deepEqual(
        [...after.unresolved_effects.map((row) => row.effect_id)].sort(),
        [authorizationEffectRowTwo],
        "the settled effect leaves the pending list while the other stays (order-safe)",
      );
      assert.deepEqual(after.settled_usage_unknown.map((row) => row.effect_id), [authorizationEffectRowOne],
        "operator-settled effect with a missing usage ledger stays visible");
      assert.equal(after.settled_usage_unknown[0]?.settled_via, "operator-settlement");
      assert.equal(after.settled_usage_unknown[0]?.ledger_settlement_status, null, "no usage ledger row was written by settlement");
      assert.ok(!after.next_actions.some((a) => a.action === "settle_effect" && a.path.includes(authorizationEffectRowOne)),
        "一个已人工结清的效果不再出现在结清建议里");
      assert.ok(after.next_actions.some((a) => a.action === "settle_effect" && a.path.includes(authorizationEffectRowTwo)),
        "still-unsettled effects keep their settlement action");
      assert.ok(after.next_actions.some((a) => a.action === "inspect_usage"), "missing usage gets its own safe read entry");

      // #2105 A2: historical waiting_human confirmed_platform_dead_end governed closeout via real HTTP route
      const deadEndDiag = await app.inject({
        method: "GET", url: `/jobs/${stoppedJob}/recovery-diagnostics`, headers: adminHeaders,
      });
      assert.equal(deadEndDiag.statusCode, 200, deadEndDiag.body);
      const deadEndActions = (deadEndDiag.json() as { next_actions: Array<{ action: string; method?: string; path: string }> }).next_actions;
      assert.ok(
        deadEndActions.some((a) => a.action === "close_dead_end_job" && a.method === "POST" && a.path === `/jobs/${stoppedJob}/dead-end-closeout`),
        "confirmed_platform_dead_end waiting_human without unresolved effects must offer close_dead_end_job",
      );
      for (const nonDeadEnd of [authorizationJob, businessJob, modelExhaustedJob, unconfirmedExhaustedJob]) {
        const res = await app.inject({
          method: "GET", url: `/jobs/${nonDeadEnd}/recovery-diagnostics`, headers: adminHeaders,
        });
        assert.equal(res.statusCode, 200, res.body);
        const actions = (res.json() as { next_actions: Array<{ action: string }> }).next_actions;
        assert.ok(
          !actions.some((a) => a.action === "close_dead_end_job"),
          `non-dead-end job ${nonDeadEnd} must not offer close_dead_end_job`,
        );
      }
      const unauth = await app.inject({ method: "POST", url: `/jobs/${stoppedJob}/dead-end-closeout`, payload: {} });
      assert.equal(unauth.statusCode, 401);
      const operatorRes = await app.inject({
        method: "POST", url: `/jobs/${stoppedJob}/dead-end-closeout`, headers: projectHeaders, payload: {},
      });
      assert.equal(operatorRes.statusCode, 403);
      const refusedUnknown = await app.inject({
        method: "POST", url: `/jobs/${authorizationJob}/dead-end-closeout`, headers: adminHeaders, payload: {},
      });
      assert.equal(refusedUnknown.statusCode, 409);
      assert.equal(refusedUnknown.json().error_code, "UNRESOLVED_EFFECTS_PRESENT");
      const refusedBusiness = await app.inject({
        method: "POST", url: `/jobs/${businessJob}/dead-end-closeout`, headers: adminHeaders, payload: {},
      });
      assert.equal(refusedBusiness.statusCode, 409);
      assert.equal(refusedBusiness.json().error_code, "NOT_PLATFORM_DEAD_END");
      const refusedModel = await app.inject({
        method: "POST", url: `/jobs/${modelExhaustedJob}/dead-end-closeout`, headers: adminHeaders, payload: {},
      });
      assert.equal(refusedModel.statusCode, 409);
      assert.equal(refusedModel.json().error_code, "NOT_PLATFORM_DEAD_END");
      const closedDeadEnd = await app.inject({
        method: "POST",
        url: `/jobs/${stoppedJob}/dead-end-closeout`,
        headers: adminHeaders,
        payload: { reason: "operator_closed_platform_dead_end" },
      });
      assert.equal(closedDeadEnd.statusCode, 200, closedDeadEnd.body);
      assert.equal(closedDeadEnd.json().status, "cancelled");
      const [stoppedRow] = await sql`SELECT status FROM jobs WHERE id=${stoppedJob}`;
      assert.equal(String(stoppedRow.status), "cancelled");
      const reclose = await app.inject({
        method: "POST", url: `/jobs/${stoppedJob}/dead-end-closeout`, headers: adminHeaders, payload: {},
      });
      assert.equal(reclose.statusCode, 409);
      assert.equal(reclose.json().error_code, "NOT_WAITING_HUMAN");
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end();
    }
  });
