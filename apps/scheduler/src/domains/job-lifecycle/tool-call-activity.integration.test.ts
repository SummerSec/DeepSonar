import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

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

/**
 * #1304：并发写入下，运行中标记必须能被最后一对 completed 清掉。
 *
 * 现场问题不是「completed 没写」，而是 476 次 fire-and-forget UPDATE 无序落库，
 * 先到的 started 可能后落库，于是标记长期留在 Bash 上。写入加单调条件后，
 * 只有时间戳不早于已存值的写入生效，最后一对 completed 必然赢。
 */
test("#1304 并发写入下最终运行中标记必须被清空（单调生效）", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.AGENT_MODE = "fake";
  const { migrate, sql } = await import("../../db.js");
  const { createToolCallActivityRecorder } = await import("./tool-call-activity.js");
  const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
  await migrate();

  const projectId = randomUUID();
  const canvasId = `tool-call-monotonic-${randomUUID()}`;
  const jobId = randomUUID();
  try {
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'tool-call-monotonic')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'tool-call-monotonic')`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'running', '{}'::jsonb, ${sql.json({} as never)})`;

    // 固定同一毫秒：靠 seq 双键分先后，最坏情况下时间戳完全相等。
    const frozen = new Date();
    // 收集每次写入的 promise：只有全部 UPDATE 结束后的状态才算「最终状态」。
    const writes: Promise<unknown>[] = [];
    // SAFETY: 只把 postgres.js tag 当作「接收模板 + 参数、返回 promise」的函数来收集 promise，
    // 运行时签名与类型声明一致，不改变 SQL 语义。
    const tag = sql as unknown as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const tracked = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const promise = tag(strings, ...values);
        writes.push(promise);
        return promise;
      },
      { json: sql.json },
    ) as unknown as typeof sql;
    const record = createToolCallActivityRecorder({
      db: tracked,
      jobId,
      emit: () => undefined,
      scrub: (tool: string) => tool,
      clock: () => frozen,
    });

    // 238 对短调用，callId 各不相同，全部落在 20 秒节流窗口内。
    for (let i = 0; i < 238; i += 1) {
      const callId = `call-${i}`;
      record("started", "Bash", callId);
      record("completed", "Bash", callId);
    }

    // 关键：先等所有写入结束，再读最终状态（评审要求的「全部写入完成后」）。
    await Promise.allSettled(writes);

    let inflight: string | null = "未读取";
    let phase: string | null = null;
    for (let i = 0; i < 100; i += 1) {
      const [row] = await sql`
        SELECT payload_json #>> '{runtime_activity,inflight_tool}' AS inflight,
               payload_json #>> '{runtime_activity,phase}' AS phase
        FROM jobs WHERE id = ${jobId}`;
      inflight = row.inflight === null ? null : String(row.inflight);
      phase = row.phase === null ? null : String(row.phase);
      if (inflight === null && phase === "completed") {
        // 再读一次，确认没有晚到的写入把状态改回去。
        await new Promise((resolve) => setTimeout(resolve, 150));
        const [again] = await sql`
          SELECT payload_json #>> '{runtime_activity,inflight_tool}' AS inflight,
                 payload_json #>> '{runtime_activity,phase}' AS phase
          FROM jobs WHERE id = ${jobId}`;
        if ((again.inflight === null || again.inflight === undefined) && String(again.phase) === "completed") break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(inflight, null, "最后一对 completed 之后运行中标记必须被清空，不能被先到的 started 覆盖");
    assert.equal(phase, "completed", "最终相位必须是 completed");
  } finally {
    await sql`DELETE FROM jobs WHERE id = ${jobId}`;
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
    await deleteProjectsLeavingAuditShells(sql, [projectId]);
  }
});

/**
 * #1304：固定逆序落库——先发出的 started 即使最后写入，也不能把 completed 覆盖回去。
 *
 * 做法：把 recorder 的 UPDATE 先收集起来不执行，再按相反顺序逐条打到真实 PostgreSQL，
 * 全部结束后才读状态。若没有 (at, seq) 单调判定，这种顺序会把标记改回运行中。
 */
test("#1304 固定逆序落库时 started 不得覆盖 completed", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.AGENT_MODE = "fake";
  const { migrate, sql } = await import("../../db.js");
  const { createToolCallActivityRecorder } = await import("./tool-call-activity.js");
  const { deleteProjectsLeavingAuditShells } = await import("../../test-project-teardown.js");
  await migrate();

  const projectId = randomUUID();
  const canvasId = `tool-call-reverse-${randomUUID()}`;
  const jobId = randomUUID();
  try {
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'tool-call-reverse')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'tool-call-reverse')`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'explore', 'running', '{}'::jsonb, ${sql.json({} as never)})`;

    // SAFETY: 这里把 postgres.js tag 当作「接收模板 + 参数、返回 promise」的函数，只收集不执行。
    const tag = sql as unknown as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const deferred: Array<{ strings: TemplateStringsArray; values: unknown[] }> = [];
    const collecting = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        deferred.push({ strings, values });
        return Promise.resolve(undefined);
      },
      { json: sql.json },
    ) as unknown as typeof sql;

    const frozen = new Date();
    const record = createToolCallActivityRecorder({
      db: collecting,
      jobId,
      emit: () => undefined,
      scrub: (tool: string) => tool,
      clock: () => frozen,
    });

    // 三对写入，全部同一毫秒；seq 随发送顺序递增。
    for (let i = 0; i < 3; i += 1) {
      record("started", "Bash", `call-${i}`);
      record("completed", "Bash", `call-${i}`);
    }
    assert.equal(deferred.length, 6, "三对应产生六次写入");

    // 按相反顺序真正落库：最后发出的 completed 先写，最早的 started 最后写。
    for (const call of [...deferred].reverse()) {
      await tag(call.strings, ...call.values);
    }

    const [row] = await sql`
      SELECT payload_json #>> '{runtime_activity,inflight_tool}' AS inflight,
             payload_json #>> '{runtime_activity,phase}' AS phase,
             payload_json #>> '{runtime_activity,seq}' AS seq
      FROM jobs WHERE id = ${jobId}`;
    assert.equal(row.inflight === null ? null : String(row.inflight), null,
      "逆序落库后最后写入的 started 不得把运行中标记改回去");
    assert.equal(String(row.phase), "completed", "最终相位必须是 completed");
  } finally {
    await sql`DELETE FROM jobs WHERE id = ${jobId}`;
    await sql`DELETE FROM canvases WHERE id = ${canvasId}`;
    await deleteProjectsLeavingAuditShells(sql, [projectId]);
  }
});

if (databaseUrl) {
  after(async () => {
    const { sql } = await import("../../db.js");
    await sql.end({ timeout: 5 });
  });
}
