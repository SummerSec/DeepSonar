import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

// #1181：恢复许可必须真的只发一次，且只在「旧执行已确认退出 + 无未知外部效果」时发。
test("#1181 自动恢复只发一次许可，且只在退出确认后", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.AGENT_MODE = "fake";
  const { migrate, sql } = await import("../../db.js");
  const { decideAndClaimRecovery, RECOVERY_RESUMED_ACTION } = await import("./auto-recovery.js");
  const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
  await migrate();

  const projectId = randomUUID();
  const canvasId = `auto-recovery-${randomUUID()}`;
  const jobIds: string[] = [];

  const seed = async (options: { type: string; cleanup: "confirmed" | "none"; sandbox?: string }) => {
    const jobId = randomUUID();
    const attemptId = randomUUID();
    const sandboxId = options.sandbox ?? `sandbox-${randomUUID()}`;
    jobIds.push(jobId);
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, agent_snapshot_json, runtime_cleanup)
      VALUES (${jobId}, ${projectId}, ${canvasId}, ${options.type}, 'failed', ${sandboxId},
              ${sql.json({} as never)},
              ${options.cleanup === "confirmed" ? sql.json({ state: "confirmed" } as never) : sql.json({} as never)})`;
    await sql`
      INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
      VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${sandboxId})`;
    return jobId;
  };

  try {
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'auto recovery')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'auto recovery')`;

    // 1) 允许类型 + 清理确认：第一次给许可，第二次转人工。
    const confirmed = await seed({ type: "explore", cleanup: "confirmed" });
    const first = await decideAndClaimRecovery(sql, confirmed);
    assert.equal(first?.verdict.action, "resume_once", "清理确认后应允许接续一次");
    const second = await decideAndClaimRecovery(sql, confirmed);
    assert.equal(second?.verdict.action, "needs_human", "第二次必须转人工");
    assert.match(String(second?.verdict.reason), /已接续过一次/u);
    const [{ count }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type = 'job' AND resource_id = ${confirmed} AND action = ${RECOVERY_RESUMED_ACTION}`;
    assert.equal(Number(count), 1, "许可审计只能有一条");

    // 2) 清理未确认：即便类型允许也不得重跑。
    const unconfirmed = await seed({ type: "analyze", cleanup: "none" });
    const blocked = await decideAndClaimRecovery(sql, unconfirmed);
    assert.equal(blocked?.verdict.action, "needs_human");
    assert.match(String(blocked?.verdict.reason), /无法确认旧执行已退出/u);

    // 3) 未声明类型：fail closed。
    const report = await seed({ type: "report", cleanup: "confirmed" });
    const refused = await decideAndClaimRecovery(sql, report);
    assert.equal(refused?.verdict.action, "needs_human");
    assert.match(String(refused?.verdict.reason), /未声明可重放/u);

    // 4) 存在未结算效果：不得重跑。
    const pendingEffect = await seed({ type: "review", cleanup: "confirmed" });
    const [attempt] = await sql`
      SELECT id FROM job_attempts WHERE job_id = ${pendingEffect} ORDER BY attempt_no DESC LIMIT 1`;
    await sql`
      INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status, resource_identity_json, intent_json)
      VALUES (${String(attempt.id)}, ${pendingEffect}, ${`effect-${randomUUID()}`}, 'agent_run', 'effect_pending',
              ${sql.json({} as never)}, ${sql.json({} as never)})`;
    const unresolved = await decideAndClaimRecovery(sql, pendingEffect);
    assert.equal(unresolved?.verdict.action, "needs_human");
    assert.match(String(unresolved?.verdict.reason), /未知外部效果/u);
  } finally {
    await sql`DELETE FROM job_attempt_effects WHERE job_id = ANY(${jobIds}::uuid[])`;
    await sql`DELETE FROM audit_logs WHERE resource_type = 'job' AND resource_id = ANY(${jobIds})`;
    await sql`DELETE FROM job_attempts WHERE job_id = ANY(${jobIds}::uuid[])`;
    await sql`DELETE FROM jobs WHERE id = ANY(${jobIds}::uuid[])`;
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
    await deleteProjectsLeavingAuditShells(sql, [projectId]);
  }
});