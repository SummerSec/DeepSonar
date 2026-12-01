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
 * #1181 第四片：对账入口只挑「已收口 + 未用过许可」的 Job。
 * 重新入队通过注入端口完成，避免测试触到隔离库以外的全局连接。
 */
test("#1181 对账入口只挑未用过许可的终态 Job，且不改动被拒任务", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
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
      return { jobId, attemptId };
    };

    const unconfirmed = await seed({ confirm: false });
    const licensed = await seed({ confirm: true, licensed: true });
    const candidate = await seed({ confirm: true });

    const requeued: string[] = [];
    const result = await reconcileAutoRecovery(sql, 10, async (jobId) => {
      requeued.push(jobId);
      return { kind: "ok" };
    });

    // 候选只可能是「已确认清理且未用过许可」那一个。
    assert.deepEqual(requeued, [candidate.jobId], "只有候选 Job 应进入重新入队端口");
    assert.deepEqual(result.resumed, [candidate.jobId]);
    assert.equal(result.skipped.some((item) => item.jobId === licensed.jobId), false, "已用过许可的 Job 连 skipped 都不该出现");
    const blocked = result.skipped.find((item) => item.jobId === unconfirmed.jobId);
    assert.ok(blocked, "未确认清理的 Job 必须出现在 skipped 里");
    assert.match(blocked.reason, /无法确认旧执行已退出|已接续过一次/u);

    // 被拒任务不得改变状态、不得留下成功审计。
    const [unconfirmedJob] = await sql`SELECT status FROM jobs WHERE id = ${unconfirmed.jobId}`;
    assert.equal(String(unconfirmedJob.status), "failed", "被拒任务的状态不得改变");
    const [{ count: unconfirmedAudits }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type = 'job' AND resource_id = ${unconfirmed.jobId} AND action = ${RECOVERY_RESUMED_ACTION}`;
    assert.equal(Number(unconfirmedAudits), 0, "被拒任务不得写入许可审计");
    // 端口被调用即代表许可已占位，审计必须恰好一条。
    const [{ count: candidateAudits }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type = 'job' AND resource_id = ${candidate.jobId} AND action = ${RECOVERY_RESUMED_ACTION}`;
    assert.equal(Number(candidateAudits), 1, "候选 Job 的许可审计应恰好一条");
    // 隔离库内状态未变：真正的入队被端口拦截，证明用例不触到全局连接。
    const [candidateJob] = await sql`SELECT status FROM jobs WHERE id = ${candidate.jobId}`;
    assert.equal(String(candidateJob.status), "failed", "端口未真正入队，隔离库状态应保持 failed");
  });
});

/**
 * #1181：入队被拒不是「恢复成功」，也不能把许可占死。
 * 写释放审计后，下一次对账仍能真正接续一次。
 */
test("#1181 入队被拒时不得算作恢复成功，且许可可再次使用", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { reconcileAutoRecovery, RECOVERY_RESUMED_ACTION, RECOVERY_RELEASED_ACTION } =
    await import("./auto-recovery.js");

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `recovery-reject-${randomUUID()}`;
    const jobId = randomUUID();
    const attemptId = randomUUID();
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'recovery-reject')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'recovery-reject')`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, finished_at, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'failed', now(), ${sql.json({} as never)})`;
    await sql`
      INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
      VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${`sandbox-${attemptId}`})`;
    await sql`
      INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
      VALUES ('system', 'scheduler', 'job.runtime_cleanup', 'job', ${jobId}, 'ok',
              ${sql.json({ outcome: "confirmed", attempt_id: attemptId } as never)})`;

    // 第一次：入队被拒。
    const rejected = await reconcileAutoRecovery(sql, 10, async () => ({
      kind: "not_resumable",
      status: "failed",
      error_code: "GATEWAY_REQUEST_BUDGET_HISTORY_MISSING",
    }));
    assert.deepEqual(rejected.resumed, [], "入队被拒不得出现在 resumed 里");
    const blocked = rejected.skipped.find((item) => item.jobId === jobId);
    assert.ok(blocked, "入队被拒必须出现在 skipped 里");
    assert.match(blocked.reason, /入队被拒/u);
    assert.match(blocked.reason, /GATEWAY_REQUEST_BUDGET_HISTORY_MISSING/u);

    const [{ count: releasedCount }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type = 'job' AND resource_id = ${jobId} AND action = ${RECOVERY_RELEASED_ACTION}`;
    assert.equal(Number(releasedCount), 1, "入队被拒必须写一条释放审计");

    // 第二次：同一次性库内换个可用端口，必须还能真正接续一次。
    const resumedAgain: string[] = [];
    const recordResume = async (id: string): Promise<{ kind: string }> => {
      resumedAgain.push(id);
      return { kind: "ok" };
    };
    const second = await reconcileAutoRecovery(sql, 10, recordResume);
    assert.deepEqual(resumedAgain, [jobId], "释放后的许可必须允许下一次真正接续");
    assert.deepEqual(second.resumed, [jobId]);

    // 第三次：许可已真正用掉，不得再接续。
    const third = await reconcileAutoRecovery(sql, 10, recordResume);
    assert.deepEqual(third.resumed, []);
    assert.equal(resumedAgain.length, 1, "许可只能真正用掉一次");

    const [{ count: licenceCount }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type = 'job' AND resource_id = ${jobId} AND action = ${RECOVERY_RESUMED_ACTION}`;
    assert.equal(Number(licenceCount), 2, "一次占位 + 一次真正使用，共两条许可审计");
  });
});

test("#1181 入队返回未知 kind 时算结果不明，不释放许可也不让再接续", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { reconcileAutoRecovery, RECOVERY_RELEASED_ACTION, RECOVERY_RESUMED_ACTION } =
    await import("./auto-recovery.js");

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `recovery-unknown-${randomUUID()}`;
    const jobId = randomUUID();
    const attemptId = randomUUID();
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'recovery-unknown')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'recovery-unknown')`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, finished_at, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'failed', now(), ${sql.json({} as never)})`;
    await sql`
      INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
      VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${`sandbox-${attemptId}`})`;
    await sql`
      INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
      VALUES ('system', 'scheduler', 'job.runtime_cleanup', 'job', ${jobId}, 'ok',
              ${sql.json({ outcome: "confirmed", attempt_id: attemptId } as never)})`;

    const unknownOutcome = await reconcileAutoRecovery(sql, 10, async () => ({ kind: "cancelled" }));
    assert.deepEqual(unknownOutcome.resumed, [], "未知 kind 不得报恢复成功");
    const blocked = unknownOutcome.skipped.find((item) => item.jobId === jobId);
    assert.ok(blocked, "未知 kind 必须出现在 skipped");
    assert.match(blocked.reason, /结果不明/u);

    const [{ count: released }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type='job' AND resource_id=${jobId} AND action=${RECOVERY_RELEASED_ACTION}`;
    assert.equal(Number(released), 0, "结果不明不得释放许可/解除一次性保护");
    const [{ count: licence }] = await sql`
      SELECT count(*)::int AS count FROM audit_logs
      WHERE resource_type='job' AND resource_id=${jobId} AND action=${RECOVERY_RESUMED_ACTION}`;
    assert.equal(Number(licence), 1, "许可保持占用");

    const [{ status }] = await sql`SELECT status FROM jobs WHERE id=${jobId}`;
    assert.equal(String(status), "failed", "结果不明时 Job 状态不得改变");
  });
});

test("#1181 生产拒绝 kind（snapshot_stale / target_authorization_blocked）按入队被拒处理并释放许可", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { reconcileAutoRecovery, RECOVERY_RELEASED_ACTION } = await import("./auto-recovery.js");

  for (const kind of ["snapshot_stale", "target_authorization_blocked"]) {
    await withKnowledgeDatabase(async (raw) => {
      // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
      const sql = raw as unknown as typeof import("../../db.js").sql;
      const projectId = randomUUID();
      const canvasId = `recovery-${kind}-${randomUUID()}`;
      const jobId = randomUUID();
      const attemptId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, ${kind})`;
      await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, ${kind})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, finished_at, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'failed', now(), ${sql.json({} as never)})`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
        VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${`sandbox-${attemptId}`})`;
      await sql`
        INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
        VALUES ('system', 'scheduler', 'job.runtime_cleanup', 'job', ${jobId}, 'ok',
                ${sql.json({ outcome: "confirmed", attempt_id: attemptId } as never)})`;

      const result = await reconcileAutoRecovery(sql, 10, async () => ({ kind }));
      assert.deepEqual(result.resumed, [], `${kind} 不得报成功`);
      const blocked = result.skipped.find((item) => item.jobId === jobId);
      assert.ok(blocked, `${kind} 必须出现在 skipped`);
      assert.match(blocked.reason, /入队被拒/u);
      const [{ count }] = await sql`
        SELECT count(*)::int AS count FROM audit_logs
        WHERE resource_type='job' AND resource_id=${jobId} AND action=${RECOVERY_RELEASED_ACTION}`;
      assert.equal(Number(count), 1, `${kind} 必须释放一次性许可`);
    });
  }
});

/**
 * #1336：对账候选只认「已记录的 PTY 传输中断」。
 * 非 PTY 终止与未知原因必须保持原终态，不重新入队、不写许可审计、也不出现在 skipped。
 */
test("#1336 候选只认已记录的 PTY 传输中断", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { reconcileAutoRecovery, RECOVERY_RESUMED_ACTION } = await import("./auto-recovery.js");

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `pty-${randomUUID()}`;
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'pty binding')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'pty binding')`;

    const seed = async (error: string | null) => {
      const jobId = randomUUID();
      const attemptId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, finished_at, error, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'failed', now(),
                ${error}, ${sql.json({} as never)})`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id)
        VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', ${`sandbox-${attemptId}`})`;
      await sql`
        INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
        VALUES ('system', 'scheduler', 'job.runtime_cleanup', 'job', ${jobId}, 'ok',
                ${sql.json({ outcome: "confirmed", attempt_id: attemptId } as never)})`;
      return { jobId };
    };

    const pty = await seed("OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset");
    const nonPty = await seed("exception: boom");
    const unknown = await seed(null);

    const requeued: string[] = [];
    const result = await reconcileAutoRecovery(sql, 10, async (jobId) => {
      requeued.push(jobId);
      return { kind: "ok" };
    });

    assert.deepEqual(requeued, [pty.jobId], "只有带 PTY 证据的 Job 才进入重新入队端口");
    assert.deepEqual(result.resumed, [pty.jobId]);
    for (const untouched of [nonPty, unknown]) {
      assert.equal(result.resumed.includes(untouched.jobId), false, "非候选项不得被算作恢复");
      assert.equal(result.skipped.some((item) => item.jobId === untouched.jobId), false,
        "非 PTY 终止与未知原因不进候选，连 skipped 都不该出现");
      const [row] = await sql`SELECT status FROM jobs WHERE id = ${untouched.jobId}`;
      assert.equal(String(row.status), "failed", "非候选项必须保持原终态");
      const [{ count }] = await sql`
        SELECT count(*)::int AS count FROM audit_logs
        WHERE resource_type = 'job' AND resource_id = ${untouched.jobId}
          AND action = ${RECOVERY_RESUMED_ACTION}`;
      assert.equal(Number(count), 0, "非候选项不得写许可审计");
    }
  });
});
