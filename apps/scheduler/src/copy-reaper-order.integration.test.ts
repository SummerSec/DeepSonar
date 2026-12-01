import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1315 后续验收（受控夹具）：拷贝进度必须真的影响 Reaper 的判定窗口。
 *
 * 评审 r1：原用例第一次 Reaper 落在基础预算内、第二次直接跨到 2× 硬上限，
 * 删掉两个标记断言仍成立。现在把判定放在「**基础截止已过、2× 硬上限未到**」
 * 的窗口里，并加入同时刻的无标记对照：
 *   - 有可信进度标记 → 不得收口；
 *   - 同一时刻无标记 → 必须收口。
 * 边界：这里记录的是平台可观测的判定结果（Job/Attempt 终态）；真实子进程退出码
 * 由哪条时钟触发、真实沙箱由谁清理仍需要受控 sandbox 环境，未在此证明。
 */
test(
  "#1315 基础截止已过、硬上限未到时，只有带可信进度的 Job 不被收口",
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
      const seed = async (claimedSecondsAgo: number) => {
        const jobId = randomUUID();
        const attemptId = randomUUID();
        await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,payload_json,agent_snapshot_json,claimed_at)
          VALUES(${jobId},${projectId},${canvasId},'audit','provisioning',${db.json({})},
                 ${db.json({ runtime_knobs: { provision_timeout_sec: 60 } })},
                 now() - (${claimedSecondsAgo}::int * interval '1 second'))`;
        await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json,claimed_at)
          VALUES(${attemptId},${jobId},1,'active','preparing',
                 ${db.json({ version: 1, attempt_id: attemptId, job_id: jobId })},
                 now() - (${claimedSecondsAgo}::int * interval '1 second'))`;
        return { jobId, attemptId };
      };

      await db`INSERT INTO projects(id,name) VALUES(${projectId},'copy-window')`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'copy-window')`;

      // 两个 Job 同一时点：基础截止（60s）已过，2× 硬上限（120s）未到。
      const withProgress = await seed(90);
      const withoutProgress = await seed(90);
      // 评审 r2：另一个 Job 只写 started、不写 finished——即「拷贝仍在进行中」时跨过基础截止。
      const copyingOnly = await seed(90);
      await noteCopyMarker(db, { ...copyingOnly, phase: "started" });
      // 有进度的那个走生产写入器：started + finished（finished 会写进度时间并清活动标记）。
      await noteCopyMarker(db, { ...withProgress, phase: "started" });
      await noteCopyMarker(db, { ...withProgress, phase: "finished" });

      const reaped = await lifecycle.reapProvisionTimeout(60);
      const reapedIds = reaped.map((row) => String(row.id));

      assert.equal(reapedIds.includes(withoutProgress.jobId), true,
        "同一时刻没有可信进度的 Job 必须收口（说明窗口本身真的到期）");
      assert.equal(reapedIds.includes(withProgress.jobId), false,
        "带可信进度的 Job 不得在基础截止刚过时被收口（进度必须生效）");
      assert.equal(reapedIds.includes(copyingOnly.jobId), false,
        "拷贝仍在进行中（只有 started）时跨过基础截止也不得被收口");

      const [stillCopying] = await db<{ status: string }[]>`SELECT status FROM jobs WHERE id=${copyingOnly.jobId}`;
      assert.equal(stillCopying.status, "provisioning", "拷贝进行中的 Job 必须仍是 provisioning");
      const [kept] = await db<{ status: string }[]>`SELECT status FROM jobs WHERE id=${withProgress.jobId}`;
      const [gone] = await db<{ status: string; error: string | null }[]>`
        SELECT status, error FROM jobs WHERE id=${withoutProgress.jobId}`;
      assert.equal(kept.status, "provisioning");
      assert.equal(gone.status, "failed");
      assert.match(String(gone.error), /provision 超时（Reaper 判定）/u);

      // 再推到 2× 硬上限之外：进度不可再延长，必须收口。
      await db`UPDATE jobs SET claimed_at = now() - interval '200 seconds' WHERE id=${withProgress.jobId}`;
      const capped = await lifecycle.reapProvisionTimeout(60);
      assert.equal(capped.map((row) => String(row.id)).includes(withProgress.jobId), true,
        "超过 2× 硬上限后必须收口");
      const [attempt] = await db<{ status: string; outcome: unknown }[]>`
        SELECT status, outcome_json AS outcome FROM job_attempts WHERE id=${withProgress.attemptId}`;
      assert.equal(attempt.status, "failed");
      assert.equal((attempt.outcome as { reason?: string }).reason, "provision_timeout");
    });
  },
);
