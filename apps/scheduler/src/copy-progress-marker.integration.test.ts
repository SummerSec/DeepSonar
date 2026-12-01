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
    const marker = async () => (await db`SELECT payload_json #>> '{provision_copy_active_at}' AS active,
      payload_json #>> '{provision_copy_attempt_id}' AS owner,
      payload_json #>> '{provision_progress_at}' AS progress,
      payload_json #>> '{provision_copy_settled_at}' AS settled FROM jobs WHERE id=${jobId}`)[0];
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
  });
});
