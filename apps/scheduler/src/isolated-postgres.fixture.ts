import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import postgres, { type TransactionSql } from "postgres";

/** 每个测试文件独占一个进程；必须在加载调度器配置前建库。 */
export async function isolatedPostgres(t: TestContext) {
  const target = new URL(process.env.TEST_DATABASE_URL ?? "");
  assert.ok(["postgres:", "postgresql:"].includes(target.protocol) && target.hostname === "127.0.0.1" && !target.search,
    "只允许本次测试的回环 PostgreSQL，禁止附加连接参数");
  target.pathname = "/postgres";
  const admin = postgres(target.href, { max: 1 });
  const name = `reliability_${randomUUID().replaceAll("-", "")}`;
  const dir = await mkdtemp(join(tmpdir(), "ds-reliability-"));
  let created = false;
  let pool: typeof import("./db.js").sql | undefined;
  t.after(async () => {
    try {
      await pool?.end({ timeout: 5 });
    } finally {
      try {
        if (created) await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
      } finally {
        await Promise.all([admin.end({ timeout: 5 }), rm(dir, { recursive: true, force: true })]);
      }
    }
  });
  await admin`CREATE DATABASE ${admin(name)}`;
  created = true;
  target.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: target.href, BLOB_DIR: dir, AGENT_MODE: "fake", DEEPSONAR_VULNOLOGY_ENABLED: "false" });
  const { sql, migrate } = await import("./db.js");
  pool = sql;
  await migrate();
  return sql;
}

/** 用独立连接观察真实等待关系，不按耗时猜测事务到了哪一步。 */
export async function waitForBlockedQueries(holder: TransactionSql, statement: string, count = 1) {
  const { sql } = await import("./db.js");
  const [lock] = await holder`SELECT pg_backend_pid() AS pid`;
  const guard = AbortSignal.timeout(30_000);
  while (!guard.aborted) {
    const blocked = await sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
      AND ${lock.pid} = ANY(pg_blocking_pids(pid)) AND query ILIKE ${`%${statement}%`}`;
    if (blocked.length === count) return;
  }
  assert.fail(`未观察到本测试的 ${count} 条 ${statement} 语句等待锁`);
}
