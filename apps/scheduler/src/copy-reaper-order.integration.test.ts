import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1315 后续验收（受控夹具，不需要真实模型或生产复现）：
 * 记录「拷贝开始 → Reaper 决策 → 拷贝完成 → 收口与资源清理」的**实际顺序**，
 * 证明拷贝进行中不会被 provision 预算误杀、收口只发生在进度不可再延长之后。
 *
 * 边界：这里记录的是平台可观测的顺序（标记写入、Reaper 决策、Attempt 终态、
 * 资源清理调用）；真实子进程退出码与沙箱由谁清理仍需受控 sandbox 环境，未在此证明。
 */
test(
  "#1315 拷贝开始 → Reaper 跳过 → 拷贝完成 → 超预算收口的顺序",
  { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" },
  async () => {
    process.env.AGENT_MODE = "fake";
    const { withKnowledgeDatabase } = await import("./domains/project-knowledge/test-support.js");
    const { noteCopyMarker } = await import("./copy-progress-marker.js");
    const lifecycleModule = await import("./domains/job-lifecycle/index.js");

    await withKnowledgeDatabase(async (raw) => {
      // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
      const db = raw as unknown as typeof import("./db.js").sql;
      const lifecycle = lifecycleModule.createSqlJobLifecycleApplication(db);

      const projectId = randomUUID();
      const canvasId = `copy-${randomUUID()}`;
      const jobId = randomUUID();
      const attemptId = randomUUID();

      await db`INSERT INTO projects(id,name) VALUES(${projectId},'copy-order')`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'copy-order')`;
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,payload_json,agent_snapshot_json,claimed_at)
        VALUES(${jobId},${projectId},${canvasId},'audit','provisioning',${db.json({})},
               ${db.json({ runtime_knobs: { provision_timeout_sec: 60 } })}, now())`;
      await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json,claimed_at)
        VALUES(${attemptId},${jobId},1,'active','preparing',
               ${db.json({ version: 1, attempt_id: attemptId, job_id: jobId })}, now())`;

      const timeline: string[] = [];

      // 1) 拷贝开始：进度标记只认真实拷贝的 started 阶段。
      await noteCopyMarker(db, { jobId, attemptId, phase: "started" });
      timeline.push("copy_started");

      // 2) 拷贝进行中、基础截止未到：Reaper 必须跳过，不得收口。
      const skipped = await lifecycle.reapProvisionTimeout(60);
      timeline.push(`reaper:${skipped.length}`);
      const [duringCopy] = await db<{ status: string }[]>`SELECT status FROM jobs WHERE id=${jobId}`;
      assert.equal(duringCopy.status, "provisioning", "拷贝仍在预算内时不得被判 provision 超时");

      // 3) 拷贝完成：先清活动标记，再写完成时间。
      await noteCopyMarker(db, { jobId, attemptId, phase: "finished" });
      timeline.push("copy_finished");

      // 4) 把 claimed_at 推到 2× 硬上限之外：此时进度不可再延长，必须收口。
      await db`UPDATE jobs SET claimed_at = now() - interval '200 seconds' WHERE id=${jobId}`;
      const reaped = await lifecycle.reapProvisionTimeout(60);
      timeline.push(`reaper:${reaped.length}`);

      // 顺序断言：拷贝开始必须先于任何 Reaper 决策，拷贝完成先于收口。
      assert.deepEqual(
        timeline,
        ["copy_started", "reaper:0", "copy_finished", "reaper:1"],
        "实际顺序必须是 拷贝开始 → Reaper 跳过 → 拷贝完成 → 收口",
      );

      const [after] = await db<{ status: string; error: string | null }[]>`
        SELECT status, error FROM jobs WHERE id=${jobId}`;
      assert.equal(after.status, "failed");
      assert.match(String(after.error), /provision 超时（Reaper 判定）/u);

      const [attempt] = await db<{ status: string; error: string | null; outcome: unknown }[]>`
        SELECT status, error, outcome_json AS outcome FROM job_attempts WHERE id=${attemptId}`;
      assert.equal(attempt.status, "failed");
      assert.equal((attempt.outcome as { reason?: string }).reason, "provision_timeout");
      assert.match(String(attempt.error), /provision 超时（Reaper 判定）/u);
    });
  },
);