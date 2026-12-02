// #1181 端到端证据链：旧执行确实结束 → 只恢复一次 → 沿用原预算与截止时间 → 不重放旧操作
// → 无法确认的任务不自动恢复。全部基于本分支已有的受治理入口（recoveryAdmission / requeuePtyRecovery）。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withKnowledgeDatabase } from "../project-knowledge/test-support.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const PTY = "OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset";

type Seeded = {
  jobId: string; attemptId: string; projectId: string;
  deadline: string; effectCount: number;
};

async function seedJob(
  db: any,
  options: { cleanup?: "confirmed" | "none"; effectStatus?: "settled" | "unknown"; expired?: boolean } = {},
): Promise<Seeded> {
  const projectId = randomUUID();
  const canvasId = randomUUID();
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const sandboxId = `sandbox-${attemptId}`;
  await db`INSERT INTO projects(id,name) VALUES(${projectId},'pty resume evidence')`;
  await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'pty resume','{}'::jsonb)`;
  await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, error, finished_at,
      execution_deadline_at, agent_snapshot_json)
    VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'failed', ${PTY}, now(),
      now() + (${options.expired ? -60 : 3600} * interval '1 second'), ${db.json({} as never)})`;
  await db`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id, error)
    VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${sandboxId}, ${PTY})`;
  await db`UPDATE job_attempts SET replay_policy='safe' WHERE id=${attemptId}`;
  await db`INSERT INTO job_attempt_effects (id, attempt_id, job_id, effect_id, effect_kind, step, status,
      replay_policy, resource_identity_json, intent_json)
    VALUES (${randomUUID()}, ${attemptId}, ${jobId}, 'agent_run:1', 'agent_run', 1,
      ${options.effectStatus ?? "settled"}, 'safe', ${db.json({ sandbox_id: sandboxId })}, ${db.json({} as never)})`;
  // 旧执行的退出证据：宿主观测 + 已确认的清理审计。
  const cleanup = options.cleanup ?? "confirmed";
  if (cleanup === "confirmed") {
    await db`INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id,
        result, after_json)
      VALUES ('system','scheduler','job.runtime_cleanup',${projectId},'job',${jobId},'ok',
        ${db.json({
          schema: "deepsonar.runtime-cleanup/v1", job_id: jobId, attempt_id: attemptId,
          sandbox_id: sandboxId, effect_id: "agent_run:1", outcome: "confirmed",
        })})`;
  }
  const [job] = await db`SELECT execution_deadline_at FROM jobs WHERE id=${jobId}`;
  const [{ count }] = await db`SELECT count(*)::int AS count FROM job_attempt_effects WHERE job_id=${jobId}`;
  return {
    jobId, attemptId, projectId,
    deadline: new Date(job.execution_deadline_at).toISOString(),
    effectCount: Number(count),
  };
}

test("#1181 中断后的续做端到端证据：只恢复一次、截止时间与旧效果不变",
  { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL", timeout: 120_000 }, async () => {
    await withKnowledgeDatabase(async (db) => {
      process.env.AGENT_MODE = "fake";
      const recovery = await import("./auto-recovery.js");
      const { requeuePtyRecovery } = await import("../job-control/rerun.js");
      const f = await seedJob(db, { cleanup: "confirmed", effectStatus: "settled" });

      // ① 旧执行确实结束：有已确认的清理证据，准入判为可续做一次。
      const facts = await recovery.readRecoveryFacts(db as never, f.jobId);
      assert.equal(facts?.oldExecutionExited, true, "旧执行的退出必须有可信证据");
      assert.equal(facts?.alreadyResumed, false);
      assert.equal(facts?.unknownExternalEffect, false);
      assert.equal(recovery.recoveryAdmission(facts, f.attemptId).action, "resume_once");

      // ② 只恢复一次。
      const first = await requeuePtyRecovery(db as never, f.jobId, f.attemptId);
      assert.equal(first.kind, "ok", `首次恢复必须入队：${JSON.stringify(first)}`);

      // ③ 沿用原预算与截止时间（不重置）。
      const [after] = await db`SELECT status, sandbox_id, execution_deadline_at FROM jobs WHERE id=${f.jobId}`;
      assert.equal(after.status, "pending");
      assert.equal(after.sandbox_id, null);
      assert.equal(new Date(after.execution_deadline_at).toISOString(), f.deadline,
        "续做必须沿用原截止时间，不能重置");

      // ④ 不重放旧操作：旧效果仍只有一条且仍是同一个已结算状态。
      const [{ count }] = await db`SELECT count(*)::int AS count FROM job_attempt_effects WHERE job_id=${f.jobId}`;
      assert.equal(Number(count), f.effectCount, "不得为续做重放旧效果行");
      const [effect] = await db`SELECT status FROM job_attempt_effects WHERE job_id=${f.jobId}`;
      assert.equal(effect.status, "settled");

      // ⑤ 第二次不得再恢复。
      const again = await recovery.recoveryAdmission(
        await recovery.readRecoveryFacts(db as never, f.jobId), f.attemptId,
      );
      assert.equal(again.action, "needs_human", "同一中断只能恢复一次");
      assert.equal((await requeuePtyRecovery(db as never, f.jobId, f.attemptId)).kind !== "ok", true);
    });
  });

test("#1181 无法确认旧执行退出的任务不自动恢复",
  { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL", timeout: 120_000 }, async () => {
    await withKnowledgeDatabase(async (db) => {
      process.env.AGENT_MODE = "fake";
      const recovery = await import("./auto-recovery.js");
      // 没有清理证据：退出来源不可信。
      const noCleanup = await seedJob(db, { cleanup: "none" });
      const verdictA = recovery.recoveryAdmission(
        await recovery.readRecoveryFacts(db as never, noCleanup.jobId), noCleanup.attemptId,
      );
      assert.equal(verdictA.action, "needs_human", "无清理证据不得自动恢复");

      // 有未知结果的外部效果：同样不得自动恢复。
      const unknownEffect = await seedJob(db, { cleanup: "confirmed", effectStatus: "unknown" });
      const verdictB = recovery.recoveryAdmission(
        await recovery.readRecoveryFacts(db as never, unknownEffect.jobId), unknownEffect.attemptId,
      );
      assert.equal(verdictB.action, "needs_human", "未知外部效果不得自动恢复");

      // 截止时间已过：不得恢复。
      const expired = await seedJob(db, { cleanup: "confirmed", expired: true });
      const verdictC = recovery.recoveryAdmission(
        await recovery.readRecoveryFacts(db as never, expired.jobId), expired.attemptId,
      );
      assert.equal(verdictC.action, "needs_human", "已过截止时间不得恢复");
    });
  });
