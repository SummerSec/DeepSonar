import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import {
  issuePtySuccessorAuthorization,
  readPtySuccessorAuthorization,
  PTY_CHECKPOINT_ACTION,
} from "./pty-recovery-successor.js";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "";

test("#1181 后继授权在真实 PostgreSQL 上一次性签发、可复核，且篡改后拒绝", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { sql } = await import("../../db.js");

  await withKnowledgeDatabase(async (db) => {
    const projectId = randomUUID();
    const canvasId = randomUUID();
    const jobId = randomUUID();
    const attemptId = randomUUID();
    const checkpointId = randomUUID();
    const manifest = {
      checkpoint_id: checkpointId,
      job_id: jobId,
      attempt_id: attemptId,
      sandbox_id: "sandbox-1",
      session_id: "session-1",
      cli: "pi",
      adapter_version: "1.6.0",
    };
    const manifestSha = controlInputDigest(manifest);

    await db`INSERT INTO projects (id, name) VALUES (${projectId}, 'fixture-successor')`;
    await db`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${canvasId}, ${projectId}, 'fixture', '{}'::jsonb)`;
    await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json,
        execution_deadline_at, finished_at, error)
      VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'failed', '{}'::jsonb, '{}'::jsonb,
        now() + interval '30 minutes', now(), 'OPENSANDBOX_PTY_TRANSPORT_CLOSED')`;
    await db`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id, session_id,
        state_json, error)
      VALUES (${attemptId}, ${jobId}, 1, 'failed', 'terminal', 'sandbox-1', 'session-1',
        ${db.json({ version: 1, attempt_id: attemptId, job_id: jobId } as never)}, 'OPENSANDBOX_PTY_TRANSPORT_CLOSED')`;
    // 封存凭据：与 #1345 seal 写入同形（system/scheduler + manifest + canonical 摘要）。
    await db`INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, result, after_json)
      VALUES ('system', 'scheduler', ${PTY_CHECKPOINT_ACTION}, ${projectId}, 'job', ${jobId}, 'ok',
        ${db.json({ manifest, manifest_sha256: manifestSha } as never)})`;

    const input = {
      job_id: jobId,
      project_id: projectId,
      predecessor_attempt_id: attemptId,
      successor_attempt_no: 2,
      checkpoint_id: checkpointId,
      checkpoint_sha256: manifestSha,
      snapshot_sha256: controlInputDigest({}),
      payload_sha256: controlInputDigest({}),
      deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
    };

    const issued = await db.begin((tx) => issuePtySuccessorAuthorization(tx as never, input));
    assert.equal(issued.authorization.successor_attempt_no, 2);
    assert.equal(issued.authorization.checkpoint_id, checkpointId);

    // 第二次签发必须被拒：一次性。
    await assert.rejects(
      db.begin((tx) => issuePtySuccessorAuthorization(tx as never, input)),
      /PTY_SUCCESSOR_ALREADY_ISSUED/u,
    );

    // 并发：同一前驱同时签发两次，只能成功一次（咨询锁串行化）。
    const concurrentAttempt = randomUUID();
    await db`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id, session_id, state_json)
      VALUES (${concurrentAttempt}, ${jobId}, 2, 'failed', 'terminal', 'sandbox-2', 'session-2',
        ${db.json({ version: 1, attempt_id: concurrentAttempt, job_id: jobId } as never)})`;
    const concurrentInput = { ...input, predecessor_attempt_id: concurrentAttempt, successor_attempt_no: 3 };
    const results = await Promise.allSettled([
      db.begin((tx) => issuePtySuccessorAuthorization(tx as never, concurrentInput)),
      db.begin((tx) => issuePtySuccessorAuthorization(tx as never, concurrentInput)),
    ]);
    const fulfilled = results.filter((entry) => entry.status === "fulfilled");
    assert.equal(fulfilled.length, 1, "并发签发只能成功一次");
    const rejected = results.filter((entry) => entry.status === "rejected") as PromiseRejectedResult[];
    assert.match(String(rejected[0]?.reason), /PTY_SUCCESSOR_ALREADY_ISSUED|PTY_SUCCESSOR_PREDECESSOR_NOT_TERMINAL/u);
    const rows = await db`SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'job.pty_recovery_successor' AND resource_id = ${jobId}`;
    assert.equal(Number(rows[0].n), 2, "一条前驱一条，各一份");

    // 读回：字段与摘要一致。
    const read = await readPtySuccessorAuthorization(db as never, { jobId, attemptNo: 2 });
    assert.ok(read, "授权必须可读回");
    assert.equal(read.checkpoint_sha256, manifestSha);
    assert.equal(read.predecessor_attempt_id, attemptId);

    // 篡改审计里的摘要后，读取必须拒绝（不能靠字段存在就算数）。
    await db`UPDATE audit_logs SET after_json = after_json || '{"checkpoint_sha256":"deadbeef"}'::jsonb
      WHERE action = 'job.pty_recovery_successor' AND resource_id = ${jobId}`;
    await assert.rejects(
      readPtySuccessorAuthorization(db as never, { jobId, attemptNo: 2 }),
      /PTY_SUCCESSOR_DIGEST_MISMATCH|PTY_SUCCESSOR_INVALID/u,
    );

    // 清场：审计不可删（append-only），这里只删业务行，审计留在一次性库里随库丢弃。
    await db`DELETE FROM job_attempts WHERE job_id = ${jobId}`;
    await db`DELETE FROM jobs WHERE id = ${jobId}`;
    await db`DELETE FROM canvases WHERE id = ${canvasId}`;
    await db`DELETE FROM projects WHERE id = ${projectId}`;
  });
  await sql.end().catch(() => undefined);
});