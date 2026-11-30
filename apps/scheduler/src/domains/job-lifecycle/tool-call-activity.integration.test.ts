import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1304：现场是 251,415 条 started 对 983 条 completed（0.39%）。
 *
 * 这里用真实 PostgreSQL 证明：238 对密集短调用**每一笔都真的写库**，
 * completed 不再被 20 秒节流吞掉。
 *
 * 注意刻意不断言「结束时 inflight_tool 一定为 null」——recorder 的写库是
 * fire-and-forget 的并发 UPDATE，先后顺序没有保证，最后落库的可能是某次
 * started；Reaper 判定依赖 runtime_activity.at 的时间戳而不是标记是否被清空。
 * 终态顺序问题单独跟踪。
 */
test("#1304 238 对密集短调用每笔都落库，completed 不再被节流吞掉", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.AGENT_MODE = "fake";
  const { migrate, sql } = await import("../../db.js");
  const { createToolCallActivityRecorder } = await import("./tool-call-activity.js");
  const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
  await migrate();

  const projectId = randomUUID();
  const canvasId = `tool-call-activity-${randomUUID()}`;
  const jobId = randomUUID();
  const pending: Promise<unknown>[] = [];
  const startedPatches: unknown[] = [];
  const completedPatches: unknown[] = [];
  let emitted = 0;

  // 包装 db：照常执行真实 SQL，同时把每次写入的 promise 收起来等它落库。
  // SAFETY: 这里只把 postgres.js tag 当作「接收模板 + 参数、返回 promise」的函数来收集 promise，
  // 运行时签名与类型声明一致，不改变 SQL 语义。
  const tag = sql as unknown as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  const wrapped = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const promise = tag(strings, ...values);
      pending.push(promise);
      return promise;
    },
    { json: sql.json },
  ) as unknown as typeof sql;

  try {
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'tool call activity')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'tool call activity')`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', ${sql.json({} as never)})`;

    const record = createToolCallActivityRecorder({
      db: wrapped,
      jobId,
      emit: () => { emitted += 1; },
      scrub: (toolName) => toolName,
    });
    const originalJson = wrapped.json;
    wrapped.json = ((value: unknown) => {
      if (value && typeof value === "object" && "runtime_activity" in value) {
        const activity = (value as { runtime_activity: { phase?: string } }).runtime_activity;
        if (activity.phase === "started") startedPatches.push(value);
        if (activity.phase === "completed") completedPatches.push(value);
      }
      return originalJson(value as never);
    }) as typeof wrapped.json;

    for (let index = 0; index < 238; index += 1) {
      const callId = `call-${index}`;
      record("started", "Bash", callId);
      record("completed", "Bash", callId);
    }
    await Promise.all(pending);

    assert.equal(startedPatches.length, 238, "238 次 started 都必须写库");
    assert.equal(completedPatches.length, 238, "238 次 completed 都必须写库（旧实现被节流吞掉）");
    assert.equal(emitted, 476, "238 对短调用必须各投递一次 started 与 completed");

    // 至少证明写库确实落到 payload_json 上，而不是只构造了 patch。
    const [row] = await sql`
      SELECT payload_json #>> '{runtime_activity,at}' AS at
      FROM jobs WHERE id = ${jobId}`;
    assert.match(String(row.at ?? ""), /^\d{4}-\d{2}-\d{2}T/u, "payload_json 必须留有运行活动时间戳");
  } finally {
    await sql`DELETE FROM jobs WHERE id = ${jobId}`;
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
    await deleteProjectsLeavingAuditShells(sql, [projectId]);
  }
});