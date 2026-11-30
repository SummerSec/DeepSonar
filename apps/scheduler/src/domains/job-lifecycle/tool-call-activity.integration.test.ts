import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deleteProjectsLeavingAuditShells } from "../../test-project-teardown.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

// #1304：单元用例只证明记录器「发出」，这里证明它真的写进库里。
test("#1304 238 对密集短调用必须真实落库且最终标记被清除", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.AGENT_MODE = "fake";
  const { migrate, sql } = await import("../../db.js");
  const { createToolCallActivityRecorder } = await import("./tool-call-activity.js");
  await migrate();

  const projectId = randomUUID();
  const canvasId = `tool-call-activity-${randomUUID()}`;
  const jobId = randomUUID();
  let emitted = 0;
  try {
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'tool call activity')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'tool call activity')`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({} as never)})`;

    const record = createToolCallActivityRecorder({
      db: sql,
      jobId,
      emit: () => { emitted += 1; },
      scrub: (toolName) => toolName,
    });

    // 238 对短调用，全部落在 20 秒节流窗口内，且每对都用稳定的 callId 配对。
    for (let index = 0; index < 238; index += 1) {
      const callId = `call-${index}`;
      record("started", "Bash", callId);
      record("completed", "Bash", callId);
    }
    // 记录器内部是「投递即写」，等最后一次 payload 落库。
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.equal(emitted, 476, "238 对短调用必须各投递一次 started 与 completed");

    const [row] = await sql`
      SELECT payload_json #>> '{runtime_activity,inflight_tool}' AS inflight,
             payload_json #>> '{runtime_activity,phase}' AS phase
      FROM jobs WHERE id = ${jobId}`;
    assert.equal(row.inflight, null, "最后一对完成后不得残留 in-flight 标记");
    assert.equal(row.phase, "completed", "最终阶段必须记为 completed");
  } finally {
    await sql`DELETE FROM jobs WHERE id = ${jobId}`;
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
    await deleteProjectsLeavingAuditShells(sql, [projectId]);
  }
});