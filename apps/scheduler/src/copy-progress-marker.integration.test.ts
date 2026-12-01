import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { sql } from "./db.js";
import { withKnowledgeDatabase } from "./domains/project-knowledge/test-support.js";
import { noteCopyMarker } from "./copy-progress-marker.js";

/**
 * #1315 r15：进度标记的真实写入路径。
 * 复制中 → 持有 active 标记；复制结束（成功或失败）→ 标记被清除；迟到回调不清新执行的标记。
 */
test("#1315 拷贝进行中标记只属于发起它的 Attempt，结束即清除", async () => {
  await withKnowledgeDatabase(async db => {
    const projectId = randomUUID(), canvasId = randomUUID(), jobId = randomUUID(), latest = randomUUID();
    await db`INSERT INTO projects(id,name,status,config_json) VALUES(${projectId},'p','active','{}'::jsonb)`;
    await db`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'c','{}'::jsonb)`;
    await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json)
      VALUES(${jobId},${projectId},${canvasId},'audit','provisioning','{}'::jsonb,'{}'::jsonb)`;
    await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,state_json)
      VALUES(${latest},${jobId},2,'active','preparing',${db.json({ version: 1, job_id: jobId, attempt_id: latest } as never)})`;
    const marker = async () => (await db`SELECT payload_json #>> '{provision_copy_active_at}' AS active,
      payload_json #>> '{provision_copy_attempt_id}' AS owner,
      payload_json #>> '{provision_progress_at}' AS progress FROM jobs WHERE id=${jobId}`)[0];

    const first = randomUUID(), second = randomUUID();
    await noteCopyMarker(db as typeof sql, { jobId, attemptId: first, phase: "started",
      at: new Date("2026-12-01T00:00:00.000Z") });
    const started = await marker();
    assert.equal(started.owner, first, "进行中标记必须记下发起的 Attempt");
    assert.equal(started.active, "2026-12-01T00:00:00.000Z");
    assert.equal(started.progress, null);

    // 迟到的 finished（另一个 Attempt）不得清除当前标记。
    await noteCopyMarker(db as typeof sql, { jobId, attemptId: second, phase: "finished" });
    assert.equal((await marker()).active, "2026-12-01T00:00:00.000Z", "迟到回调不得抹掉新执行的标记");

    // 自己的 finished 清除标记并留下真实进度。
    await noteCopyMarker(db as typeof sql, { jobId, attemptId: first, phase: "finished",
      at: new Date("2026-12-01T00:05:00.000Z") });
    const finished = await marker();
    assert.equal(finished.active, null, "复制结束后不得再持有进行中标记");
    assert.equal(finished.progress, "2026-12-01T00:05:00.000Z");
  });
});
