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