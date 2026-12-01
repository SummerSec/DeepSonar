import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { sql } from "./db.js";
import { withKnowledgeDatabase } from "./domains/project-knowledge/test-support.js";
import { noteCopyMarker } from "./copy-progress-marker.js";

/**
 * #1315 r16：真实写入路径上的标记生命周期。
 * 只允许当前 active Attempt 写；失败只清理；成功一次性结算且幂等；迟到的旧 Attempt 一律不生效。
 */
test("#1315 拷贝标记只属于当前 active Attempt，成功一次性结算、失败只清理", async () => {
  await withKnowledgeDatabase(async db => {
    const projectId = randomUUID(), canvasId = randomUUID(), jobId = randomUUID();
    const oldAttempt = randomUUID(), current = randomUUID();
    await db`INSERT INTO projects(id,name,status,config_json) VALUES(${projectId},'p','active','{}'::jsonb)`;
    await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'c','{}'::jsonb)`;
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json)
      VALUES(${jobId},${projectId},${canvasId},'audit','provisioning','{}'::jsonb,'{}'::jsonb)`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${oldAttempt},${jobId},1,'interrupted','terminal',${db.json({ version: 1, job_id: jobId, attempt_id: oldAttempt } as never)})`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${current},${jobId},2,'active','preparing',${db.json({ version: 1, job_id: jobId, attempt_id: current } as never)})`;
    // r19：标记写在宿主专用的 Attempt 记录里，业务 payload 不可伪造。
    const marker = async (attemptId = current) => (await db`SELECT state_json #>> '{provision_copy_active_at}' AS active,
      state_json #>> '{provision_copy_attempt_id}' AS owner,
      state_json #>> '{provision_progress_at}' AS progress,
      state_json #>> '{provision_copy_settled_at}' AS settled FROM job_attempts WHERE id=${attemptId}`)[0];
    const run = (phase: "started" | "finished" | "failed", attemptId: string, iso?: string) =>
      noteCopyMarker(db as typeof sql, { jobId, attemptId, phase, at: iso ? new Date(iso) : undefined });

    // 当前 Attempt：started 写入 owner 与 active。
    await run("started", current, "2026-12-01T00:00:00.000Z");
    assert.deepEqual({ ...await marker() }, { active: "2026-12-01T00:00:00.000Z", owner: current,
      progress: null, settled: null });

    // 旧 Attempt 的 started / finished / failed 都不得影响当前执行。
    await run("started", oldAttempt, "2026-12-01T00:01:00.000Z");
    await run("finished", oldAttempt, "2026-12-01T00:02:00.000Z");
    await run("failed", oldAttempt);
    assert.equal((await marker()).active, "2026-12-01T00:00:00.000Z", "旧 Attempt 不得改写当前标记");

    // 当前 Attempt：finished 一次性结算（写进度 + 清 active + settled）。
    await run("finished", current, "2026-12-01T00:05:00.000Z");
    const settled = await marker();
    assert.equal(settled.active, null, "成功结算后不得再持有进行中标记");
    assert.equal(settled.progress, "2026-12-01T00:05:00.000Z");
    assert.equal(settled.settled, "2026-12-01T00:05:00.000Z");

    // 重复 finished 幂等：时间不变；失败清理也不会把进度写坏。
    await run("finished", current, "2026-12-01T00:09:00.000Z");
    await run("failed", current);
    const after = await marker();
    assert.equal(after.progress, "2026-12-01T00:05:00.000Z", "结算必须幂等，重复回调不得改进度时间");
    assert.equal(after.active, null);

    // 确定性倒序（评审 r17）：已结算的同一 Attempt，迟到 started 不得重新打开。
    await run("started", current, "2026-12-01T00:10:00.000Z");
    assert.equal((await marker()).active, null, "已结算的执行不得被迟到的 started 重新打开");

    // 失败也是本次执行的终点：只清理，不得被记成「拷贝完成」（评审 r16）。
    await run("failed", current);
    const failedState = await marker();
    assert.equal(failedState.progress, "2026-12-01T00:05:00.000Z", "失败不得写入新的完成时间");
    await run("started", current, "2026-12-01T00:11:00.000Z");
    assert.equal((await marker()).active, null, "失败后迟到的 started 不得重开标记");

    // 新 Attempt 不被旧标记挡住：结算按 Attempt 计。
    await db`UPDATE job_attempts SET status='failed', phase='terminal' WHERE id=${current}`;
    const next = randomUUID();
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${next},${jobId},3,'active','preparing',${db.json({ version: 1, job_id: jobId, attempt_id: next } as never)})`;
    await run("started", next, "2026-12-01T00:20:00.000Z");
    // marker() 缺省读 current（旧 Attempt）；这里必须显式读 next，否则断言无从证明新执行。
    assert.equal((await marker(next)).active, "2026-12-01T00:20:00.000Z", "新 Attempt 必须能重新开始拷贝标记");
    assert.equal((await marker(next)).owner, next, "标记必须归属新的 Attempt");
    assert.equal((await marker()).active, null, "旧 Attempt 的记录不得被新执行的写入改动");
  });
});

/**
 * #1315 r19：延时依据只来自当前 active Attempt 的宿主记录。
 * 业务 payload 是创建入口写入的，伪造同名字段不得改变回收时钟；
 * 上一个 Attempt 的标记同样不得影响新的 Attempt。
 */
test("#1315 用户 payload 与旧 Attempt 标记都不能改变回收时钟", async () => {
  await withKnowledgeDatabase(async db => {
    const lifecycle = await import("./domains/job-lifecycle/index.js");
    const projectId = randomUUID(), canvasId = randomUUID();
    await db`INSERT INTO projects(id,name,status,config_json) VALUES(${projectId},'p2','active','{}'::jsonb)`;
    await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'c2','{}'::jsonb)`;
    const snapshot = { runtime_knobs: { provision_timeout_sec: 300 } };

    // ① 用户 payload 伪造「有进度」：claimed_at 已过 20 分钟，必须照常收口。
    const forged = randomUUID();
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json,claimed_at)
      VALUES(${forged},${projectId},${canvasId},'audit','provisioning',${db.json(snapshot as never)},
      ${db.json({ provision_progress_at: new Date(Date.now() + 3_600_000).toISOString(),
        provision_copy_active_at: new Date().toISOString() } as never)}, now() - interval '20 minutes')`;
    const forgedAttempt = randomUUID();
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${forgedAttempt},${forged},1,'active','provisioned',${db.json({ version: 1, job_id: forged, attempt_id: forgedAttempt } as never)})`;
    const app = lifecycle.createSqlJobLifecycleApplication(db as never);
    const reaped = await app.reapProvisionTimeout(300);
    assert.ok(reaped.some(row => String(row.id) === forged), "用户 payload 不得延迟回收");
    const [afterForged] = await db`SELECT status FROM jobs WHERE id=${forged}`;
    assert.equal(afterForged!.status, "failed");

    // ② 旧 Attempt 的标记不得影响新 Attempt：claimed 已过 8 分钟（超基础 300s、未到 600s 上限），
    //    旧 Attempt 有「刚有进度」的宿主记录，当前 Attempt 没有任何标记 → 必须收口。
    const legacy = randomUUID();
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json,claimed_at)
      VALUES(${legacy},${projectId},${canvasId},'audit','provisioning',${db.json(snapshot as never)},'{}'::jsonb,
      now() - interval '8 minutes')`;
    const oldAttempt = randomUUID(), newAttempt = randomUUID();
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${oldAttempt},${legacy},1,'interrupted','terminal',
      ${db.json({ version: 1, job_id: legacy, attempt_id: oldAttempt,
        provision_progress_at: new Date(Date.now() - 60_000).toISOString() } as never)})`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${newAttempt},${legacy},2,'active','provisioned',
      ${db.json({ version: 1, job_id: legacy, attempt_id: newAttempt } as never)})`;
    const reaped2 = await app.reapProvisionTimeout(300);
    assert.ok(reaped2.some(row => String(row.id) === legacy), "旧 Attempt 的标记不得延长新执行的预算");
  });
});

/**
 * #1315 r20：标记写入与回收判定串行在同一 Job 行锁上。
 * 若两者不串行，「判定为超时 → 真实进度到达」的竞态就会把仍在推进的执行误杀。
 */
test("#1315 标记写入排在 Job 行锁之后，释放后才落库", async () => {
  await withKnowledgeDatabase(async db => {
    const projectId = randomUUID(), canvasId = randomUUID(), jobId = randomUUID(), attemptId = randomUUID();
    await db`INSERT INTO projects(id,name,status,config_json) VALUES(${projectId},'p3','active','{}'::jsonb)`;
    await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'c3','{}'::jsonb)`;
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json)
      VALUES(${jobId},${projectId},${canvasId},'audit','provisioning','{}'::jsonb,'{}'::jsonb)`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${attemptId},${jobId},1,'active','provisioned',
      ${db.json({ version: 1, job_id: jobId, attempt_id: attemptId } as never)})`;

    const holder = await db.reserve();
    try {
      await holder.unsafe("BEGIN");
      await holder`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
      let written = false;
      const pending = noteCopyMarker(db as typeof sql, { jobId, attemptId, phase: "started" })
        .then(() => { written = true; });
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(written, false, "Job 行被持锁时，标记写入必须排队而不是抢先落库");
      await holder.unsafe("ROLLBACK");
      await pending;
      assert.equal(written, true, "释放锁后标记必须落库");
      const [row] = await db`SELECT state_json #>> '{provision_copy_active_at}' AS active
        FROM job_attempts WHERE id=${attemptId}`;
      assert.ok(row!.active, "标记最终写入当前 Attempt 的宿主记录");
    } finally {
      holder.release();
    }
  });
});

/**
 * #1315 r21：Reaper 取得 Job 行锁后必须**重读**当前 Attempt 记录。
 * 构造方式：另一条连接持锁并写入「窗口内进度」，Reaper 在锁上等待；对方提交后
 * Reaper 才能继续。若只看等锁前那条语句的快照，就会把仍在推进的执行误杀。
 */
test("#1315 等锁期间写入的进度必须被重读，不得误杀", async () => {
  await withKnowledgeDatabase(async db => {
    const projectId = randomUUID(), canvasId = randomUUID(), jobId = randomUUID(), attemptId = randomUUID();
    await db`INSERT INTO projects(id,name,status,config_json) VALUES(${projectId},'p4','active','{}'::jsonb)`;
    await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'c4','{}'::jsonb)`;
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json,claimed_at)
      VALUES(${jobId},${projectId},${canvasId},'audit','provisioning',
      ${db.json({ runtime_knobs: { provision_timeout_sec: 300 } } as never)},'{}'::jsonb, now() - interval '400 seconds')`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${attemptId},${jobId},1,'active','provisioned',
      ${db.json({ version: 1, job_id: jobId, attempt_id: attemptId } as never)})`;

    const lifecycle = await import("./domains/job-lifecycle/index.js");
    const app = lifecycle.createSqlJobLifecycleApplication(db as never);
    const holder = await db.reserve();
    try {
      await holder.unsafe("BEGIN");
      await holder`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
      await holder`UPDATE job_attempts
        SET state_json = state_json || ${db.json({ provision_progress_at: new Date().toISOString() } as never)}
        WHERE id=${attemptId}`;
      let done = false;
      const reaping = app.reapProvisionTimeout(300).then((rows) => { done = true; return rows; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(done, false, "Reaper 必须先等 Job 行锁");
      await holder.unsafe("COMMIT");
      const reaped = await reaping;
      assert.equal(reaped.some((row) => String(row.id) === jobId), false,
        "锁等待期间写入的窗口内进度必须被重读，不得误杀");
      const [after] = await db`SELECT status FROM jobs WHERE id=${jobId}`;
      assert.equal(after!.status, "provisioning", "Job 必须仍在 provision 状态");
    } finally {
      holder.release();
    }
  });
});

/**
 * #1315 r22/r23：批次必须让「已过硬上限」的任务优先收口，且不被大量「基础截止已过、
 * 但因拷贝仍在预算内」的任务挡住；同时覆盖分页上限（前排超过一页）。
 */
test("#1315 基础截止已过但仍在拷贝预算内的任务，不得挡住已过硬上限的任务", async () => {
  await withKnowledgeDatabase(async db => {
    const projectId = randomUUID(), canvasId = randomUUID();
    await db`INSERT INTO projects(id,name,status,config_json) VALUES(${projectId},'p5','active','{}'::jsonb)`;
    await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'c5','{}'::jsonb)`;
    const snapshot = { runtime_knobs: { provision_timeout_sec: 300 } };
    const slowSnapshot = { runtime_knobs: { provision_timeout_sec: 60 } };
    // 前排：claim 400s 前（基础 300s **已过**），但拷贝进行中 → 截止被放到 2× (600s) 内，仍未到期。
    const claimedFront = new Date(Date.now() - 400_000).toISOString();
    const copyActive = new Date(Date.now() - 390_000).toISOString();
    const many = Array.from({ length: 210 }, () => ({ id: randomUUID(), project_id: projectId,
      canvas_id: canvasId, type: "audit", status: "provisioning",
      agent_snapshot_json: snapshot, payload_json: {}, claimed_at: claimedFront }));
    await db`INSERT INTO jobs ${db(many, "id", "project_id", "canvas_id", "type", "status", "agent_snapshot_json", "payload_json", "claimed_at")}`;
    const attempts = many.map((row) => {
      const attemptId = randomUUID();
      return { id: attemptId, job_id: row.id, attempt_no: 1, status: "active", phase: "provisioned",
        state_json: { version: 1, job_id: row.id, attempt_id: attemptId, provision_copy_active_at: copyActive } };
    });
    await db`INSERT INTO job_attempts ${db(attempts, "id", "job_id", "attempt_no", "status", "phase", "state_json")}`;

    // 后排：claim 125s 前、预算 60s → 已过 2× 硬上限（120s），必须同轮收口。
    const overCapId = randomUUID(), overCapAttempt = randomUUID();
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json,claimed_at)
      VALUES(${overCapId},${projectId},${canvasId},'audit','provisioning',${db.json(slowSnapshot as never)},'{}'::jsonb,
      now() - interval '125 seconds')`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${overCapAttempt},${overCapId},1,'active','provisioned',
      ${db.json({ version: 1, job_id: overCapId, attempt_id: overCapAttempt } as never)})`;

    const lifecycle = await import("./domains/job-lifecycle/index.js");
    const app = lifecycle.createSqlJobLifecycleApplication(db as never);
    const reaped = await app.reapProvisionTimeout(300);
    const reapedIds = new Set(reaped.map((row) => String(row.id)));
    assert.equal(reapedIds.has(overCapId), true, "已过硬上限的任务必须同轮收口（前排超一页也不得遮挡）");
    assert.equal(reapedIds.size, 1, "基础截止已过但仍在拷贝预算内的任务不得被误收");
    const [{ count }] = await db`SELECT count(*)::int AS count FROM jobs
      WHERE project_id = ${projectId} AND status = 'provisioning'`;
    assert.equal(count, 210, "210 个仍在拷贝预算内的任务必须保持 provisioning");
  });
});
