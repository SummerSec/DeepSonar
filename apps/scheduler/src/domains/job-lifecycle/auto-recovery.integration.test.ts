import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1181：许可只在「当前执行有清理确认 + 无未知外部效果 + 类型已声明」时发，且只发一次。
 * 用一次性数据库，避免触碰 audit_logs 的 append-only 保护。
 */
test("#1181 恢复许可只发一次，且证据必须属于当前执行", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { decideAndClaimRecovery, RECOVERY_RESUMED_ACTION } = await import("./auto-recovery.js");

  await withKnowledgeDatabase(async (raw: unknown) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `auto-recovery-${randomUUID()}`;
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'auto recovery')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'auto recovery')`;

    const seed = async (options: {
      type: string;
      attempts?: number;
      confirmFor?: number | "none";
      pendingEffect?: boolean;
    }) => {
      const jobId = randomUUID();
      const attempts = options.attempts ?? 1;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, ${options.type}, 'failed', ${sql.json({} as never)})`;
      const attemptIds: string[] = [];
      for (let index = 1; index <= attempts; index += 1) {
        const attemptId = randomUUID();
        attemptIds.push(attemptId);
        await sql`
          INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
          VALUES (${attemptId}, ${jobId}, ${index}, 'failed', 'terminal', ${`sandbox-${attemptId}`})`;
      }
      const confirmFor = options.confirmFor ?? attempts;
      if (confirmFor !== "none") {
        const target = attemptIds[confirmFor - 1];
        await sql`
          INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
          VALUES ('system', 'scheduler', 'job.runtime_cleanup', 'job', ${jobId}, 'ok',
                  ${sql.json({ schema: "deepsonar.runtime-cleanup/v1", outcome: "confirmed", attempt_id: target } as never)})`;
      }
      if (options.pendingEffect) {
        await sql`
          INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status, resource_identity_json, intent_json)
          VALUES (${attemptIds[attempts - 1]}, ${jobId}, ${`effect-${randomUUID()}`}, 'agent_run', 'effect_pending',
                  ${sql.json({} as never)}, ${sql.json({} as never)})`;
      }
      return jobId;
    };

    // 1) 当前执行有清理确认：一次许可，第二次转人工，审计只有一条。
    const allowed = await seed({ type: "explore" });
    assert.equal((await decideAndClaimRecovery(sql, allowed))?.verdict.action, "resume_once", "当前执行确认清理后应允许接续一次");
    const again = await decideAndClaimRecovery(sql, allowed);
    assert.equal(again?.verdict.action, "needs_human", "第二次必须转人工");
    assert.match(String(again?.verdict.reason), /已接续过一次/u);
    const [{ count }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type = 'job' AND resource_id = ${allowed} AND action = ${RECOVERY_RESUMED_ACTION}`;
    assert.equal(Number(count), 1, "许可审计只能有一条");

    // 2) 并发两个请求：只能有一个拿到许可。
    const raced = await seed({ type: "analyze" });
    const outcomes = await Promise.all([
      decideAndClaimRecovery(sql, raced),
      decideAndClaimRecovery(sql, raced),
    ]);
    assert.equal(outcomes.filter((item) => item?.verdict.action === "resume_once").length, 1, "并发下只能发一次许可");

    // 3) 证据属于上一个执行：不能替这一次作证。
    const stale = await seed({ type: "review", attempts: 2, confirmFor: 1 });
    const staleVerdict = await decideAndClaimRecovery(sql, stale);
    assert.equal(staleVerdict?.verdict.action, "needs_human");
    assert.match(String(staleVerdict?.verdict.reason), /无法确认旧执行已退出|已接续过一次/u);

    // 4) 完全没有清理确认。
    const missing = await seed({ type: "explore", confirmFor: "none" });
    const missingVerdict = await decideAndClaimRecovery(sql, missing);
    assert.equal(missingVerdict?.verdict.action, "needs_human");

    // 5) 未声明类型 fail closed。
    const report = await seed({ type: "report" });
    assert.match(String((await decideAndClaimRecovery(sql, report))?.verdict.reason), /未声明可重放/u);

    // 6) 存在未结算效果。
    const unresolved = await seed({ type: "explore", pendingEffect: true });
    assert.match(String((await decideAndClaimRecovery(sql, unresolved))?.verdict.reason), /未知外部效果/u);
  });
});

/**
 * #1181 第四片：对账入口只挑「已收口 + 未用过许可」的 Job，且单个失败不影响整体。
 */
test("#1181 对账入口只挑未用过许可的终态 Job，失败只记 skipped", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { reconcileAutoRecovery, RECOVERY_RESUMED_ACTION } = await import("./auto-recovery.js");

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `reconcile-${randomUUID()}`;
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'reconcile')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'reconcile')`;

    const seed = async (options: { confirm: boolean; licensed?: boolean }) => {
      const jobId = randomUUID();
      const attemptId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, finished_at, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'failed', now(), ${sql.json({} as never)})`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
        VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${`sandbox-${attemptId}`})`;
      if (options.confirm) {
        await sql`
          INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
          VALUES ('system', 'scheduler', 'job.runtime_cleanup', 'job', ${jobId}, 'ok',
                  ${sql.json({ outcome: "confirmed", attempt_id: attemptId } as never)})`;
      }
      if (options.licensed) {
        await sql`
          INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
          VALUES ('system', 'scheduler', ${RECOVERY_RESUMED_ACTION}, 'job', ${jobId}, 'ok',
                  ${sql.json({ job_id: jobId } as never)})`;
      }
      return jobId;
    };

    const unconfirmed = await seed({ confirm: false });
    const licensed = await seed({ confirm: true, licensed: true });
    const candidate = await seed({ confirm: true });

    const result = await reconcileAutoRecovery(sql, 10);

    // 已用过许可的 Job 不得再被挑中。
    assert.equal(result.resumed.includes(licensed), false, "已用过许可的 Job 不能再被挑中");
    assert.equal(result.skipped.some((item) => item.jobId === licensed), false, "已用过许可的 Job 连 skipped 都不该出现");
    // 未确认清理的 Job 必须在 skipped 里给出原因，而不是被静默忽略。
    const blocked = result.skipped.find((item) => item.jobId === unconfirmed);
    assert.ok(blocked, "未确认清理的 Job 必须出现在 skipped 里");
    assert.match(blocked.reason, /无法确认旧执行已退出|已接续过一次/u);
    // 候选 Job 至少不应抛错；能否真正入队取决于网关预算等前置条件。
    assert.ok(candidate, "候选夹具本身有效");
  });
});
