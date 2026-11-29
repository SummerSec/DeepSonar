import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("terminal snapshot archive integration (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("#1260 terminal transitions archive the frozen snapshot and never split it from the status", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_snapshot_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
    process.env.DATABASE_URL = targetUrl.toString();
    process.env.AGENT_MODE = "fake";

    const [{ migrate, sql }, { createSqlJobLifecycleApplication }, { hashJobSnapshot }, { drainNonGateVerifies }] = await Promise.all([
      import("./db.js"),
      import("./domains/job-lifecycle/index.js"),
      import("./domains/platform-api/tokens.js"),
      import("./core.js"),
    ]);
    try {
      await migrate();
      const projectId = randomUUID();
      const canvasId = randomUUID();
      const jobId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, ${"snapshot-archive"})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, ${"快照归档"}, ${sql.json({})})`;
      const seed = async (snapshot: Record<string, unknown>) => {
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
          VALUES (${jobId}, ${projectId}, ${canvasId}, ${"explore"}, ${"running"}, ${sql.json({})}, ${sql.json(snapshot as never)})`;
      };
      const archived = async () => {
        const [row] = await sql<{ sha256: string; snapshot: unknown }[]>`SELECT sha256, snapshot FROM job_snapshots WHERE job_id = ${jobId}`;
        return row ?? null;
      };
      const app = createSqlJobLifecycleApplication();

      // A：首个终态把当时冻结的快照归档。
      const first = { model: "gpt-a", credential_id: randomUUID() };
      await seed(first);
      const a = await app.transitionJob(jobId, "failed");
      assert.equal(String(a?.status), "failed", "首个终态应落库");
      assert.equal((await archived())?.sha256, hashJobSnapshot(first), "归档哈希必须等于冻结快照");

      // B：换配置后再次终态，归档刷新为最新快照，不保留旧 A。
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${jobId}`;
      const second = { model: "gpt-b", credential_id: randomUUID() };
      await sql`UPDATE jobs SET agent_snapshot_json = ${sql.json(second as never)} WHERE id = ${jobId}`;
      const b = await app.transitionJob(jobId, "succeeded");
      assert.equal(String(b?.status), "succeeded");
      assert.equal((await archived())?.sha256, hashJobSnapshot(second), "换配置后归档必须更新为最新快照");
      assert.deepEqual((await archived())?.snapshot, second, "归档内容必须是最新快照，而不是旧 A");

      // C：归档写入失败时状态不得先落库（同事务回滚）。
      await sql`UPDATE jobs SET status = 'running' WHERE id = ${jobId}`;
      await sql`CREATE OR REPLACE FUNCTION fixture_fail_snapshot() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'fixture: archive write blocked'; END $$ LANGUAGE plpgsql`;
      await sql`CREATE TRIGGER fixture_fail_snapshot BEFORE INSERT OR UPDATE ON job_snapshots
        FOR EACH ROW EXECUTE FUNCTION fixture_fail_snapshot()`;
      try {
        await assert.rejects(
          sql.begin(async (tx) => {
            const txApp = createSqlJobLifecycleApplication(tx as unknown as typeof sql);
            await txApp.transitionJob(jobId, "failed");
          }),
          /archive write blocked/u,
          "归档写入失败必须向上抛出",
        );
      } finally {
        await sql`DROP TRIGGER fixture_fail_snapshot ON job_snapshots`;
        await sql`DROP FUNCTION fixture_fail_snapshot()`;
      }
      const [after] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${jobId}`;
      assert.equal(after?.status, "running", "归档失败时状态必须一起回滚，不能出现已终态却无归档");
      assert.equal((await archived())?.sha256, hashJobSnapshot(second), "回滚不得破坏既有归档");

      // D：默认适配器的 failExecution 自己开事务（调用方不外包 sql.begin），同样不得半截落库。
      await sql`UPDATE jobs SET status = 'running', finished_at = NULL, error = NULL WHERE id = ${jobId}`;
      await sql`CREATE OR REPLACE FUNCTION fixture_fail_snapshot() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'fixture: archive write blocked'; END $$ LANGUAGE plpgsql`;
      await sql`CREATE TRIGGER fixture_fail_snapshot BEFORE INSERT OR UPDATE ON job_snapshots
        FOR EACH ROW EXECUTE FUNCTION fixture_fail_snapshot()`;
      try {
        await assert.rejects(
          app.failExecution(jobId, "fixture failure"),
          /archive write blocked/u,
          "默认 failExecution 的归档失败必须向上抛出",
        );
      } finally {
        await sql`DROP TRIGGER fixture_fail_snapshot ON job_snapshots`;
        await sql`DROP FUNCTION fixture_fail_snapshot()`;
      }
      const [afterFail] = await sql<{ status: string; error: string | null }[]>`SELECT status, error FROM jobs WHERE id = ${jobId}`;
      assert.equal(afterFail?.status, "running", "failExecution 归档失败时状态必须一起回滚");
      assert.equal(afterFail?.error, null, "回滚不得留下失败原因");
      assert.equal((await archived())?.sha256, hashJobSnapshot(second), "failExecution 回滚不得破坏既有归档");

      // E：drain-priority 取消也是终态，状态与归档必须同事务写入。
      const drainJobId = randomUUID();
      const drainFindingId = randomUUID();
      const drainSnapshot = { model: "gpt-drain", credential_id: randomUUID() };
      // 先有 Job 才能插 findings（findings.job_id 有外键），再回填 finding_id。
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${drainJobId}, ${projectId}, ${canvasId}, ${"verify_finding"}, ${"pending"}, ${sql.json({})}, ${sql.json(drainSnapshot as never)})`;
      await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, verify_status)
        VALUES (${drainFindingId}, ${projectId}, ${drainJobId}, ${"drain-fp"}, ${"drain 取消归档"}, ${"low"}, ${"pending"})`;
      await sql`UPDATE jobs SET finding_id = ${drainFindingId} WHERE id = ${drainJobId}`;
      const drained = await drainNonGateVerifies(sql, canvasId, ["critical"]);
      assert.equal(drained.cancelled >= 1, true, "drain 应取消非门控 pending verify");
      const [drainRow] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${drainJobId}`;
      assert.equal(drainRow?.status, "cancelled");
      const [drainArchive] = await sql<{ sha256: string }[]>`SELECT sha256 FROM job_snapshots WHERE job_id = ${drainJobId}`;
      assert.equal(drainArchive?.sha256, hashJobSnapshot(drainSnapshot), "取消与归档必须同事务写入");

      // E2：归档写入失败时，取消必须一起回滚（Job 仍是 pending）。
      const drainJobId2 = randomUUID();
      const drainFindingId2 = randomUUID();
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${drainJobId2}, ${projectId}, ${canvasId}, ${"verify_finding"}, ${"pending"}, ${sql.json({})}, ${sql.json({ model: "gpt-drain-2" } as never)})`;
      await sql`INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, verify_status)
        VALUES (${drainFindingId2}, ${projectId}, ${drainJobId2}, ${"drain-fp-2"}, ${"drain 回滚"}, ${"low"}, ${"pending"})`;
      await sql`UPDATE jobs SET finding_id = ${drainFindingId2} WHERE id = ${drainJobId2}`;
      await sql`CREATE OR REPLACE FUNCTION fixture_fail_snapshot() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'fixture: archive write blocked'; END $$ LANGUAGE plpgsql`;
      await sql`CREATE TRIGGER fixture_fail_snapshot BEFORE INSERT OR UPDATE ON job_snapshots
        FOR EACH ROW EXECUTE FUNCTION fixture_fail_snapshot()`;
      try {
        await assert.rejects(
          drainNonGateVerifies(sql, canvasId, ["critical"]),
          /archive write blocked/u,
          "归档失败必须让取消一起回滚",
        );
      } finally {
        await sql`DROP TRIGGER fixture_fail_snapshot ON job_snapshots`;
        await sql`DROP FUNCTION fixture_fail_snapshot()`;
      }
      const [drainRow2] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE id = ${drainJobId2}`;
      assert.equal(drainRow2?.status, "pending", "取消与归档必须同事务，归档失败不得留下已取消的 Job");
    } finally {
      await sql.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await admin.end();
    }
  });
}