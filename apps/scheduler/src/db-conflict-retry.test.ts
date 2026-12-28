import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  DB_CONFLICT_MAX_ATTEMPTS,
  DatabaseConflictExhaustedError,
  conflictSqlstateLabel,
  databaseConflictSummary,
  sanitizeTerminalMessage,
  isRetryableDatabaseConflict,
  withDatabaseConflictRetry,
  withOperationConflictRetry,
} from "./db-conflict-retry.js";

const conflict = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

test("only deadlock, serialization and lock-timeout errors are retryable", () => {
  for (const code of ["40P01", "40001", "55P03"]) {
    assert.equal(isRetryableDatabaseConflict(conflict(code)), true, `${code} must be retryable`);
  }
  for (const code of ["23505", "23503", "25P02", "42P01", "57014", "08006"]) {
    assert.equal(isRetryableDatabaseConflict(conflict(code)), false, `${code} must not be retried`);
  }
  assert.equal(isRetryableDatabaseConflict(null), false);
  assert.equal(isRetryableDatabaseConflict(new Error("plain")), false);
  // postgres.js occasionally wraps the driver error.
  assert.equal(isRetryableDatabaseConflict({ code: "XX000", cause: conflict("40P01") }), true);
});

test("a recoverable conflict is retried and the successful result is returned", async () => {
  const delays: number[] = [];
  const conflicts: number[] = [];
  let calls = 0;
  const result = await withDatabaseConflictRetry(async (attempt) => {
    calls += 1;
    if (attempt < 3) throw conflict("40P01");
    return `ok-${attempt}`;
  }, {
    sleep: async (ms) => { delays.push(ms); },
    onConflict: (_error, attempt) => { conflicts.push(attempt); },
  });
  assert.equal(result, "ok-3");
  assert.equal(calls, 3);
  assert.deepEqual(conflicts, [1, 2], "each retried conflict is reported");
  assert.deepEqual(delays, [25, 50], "backoff doubles between attempts");
});

test("a non-conflict error is thrown immediately without retrying", async () => {
  let calls = 0;
  await assert.rejects(
    () => withDatabaseConflictRetry(async () => {
      calls += 1;
      throw conflict("23505");
    }, { sleep: async () => {} }),
    (error: unknown) => (error as { code?: string }).code === "23505",
  );
  assert.equal(calls, 1, "unique-violation must not be retried");
});

test("exhaustion surfaces a stable code instead of a bare driver error", async () => {
  let calls = 0;
  await assert.rejects(
    () => withDatabaseConflictRetry(async () => {
      calls += 1;
      throw conflict("40P01");
    }, { sleep: async () => {} }),
    (error: unknown) => {
      assert.ok(error instanceof DatabaseConflictExhaustedError);
      assert.equal(error.code, "DATABASE_CONFLICT_EXHAUSTED");
      assert.equal(error.attempts, DB_CONFLICT_MAX_ATTEMPTS);
      return true;
    },
  );
  assert.equal(calls, DB_CONFLICT_MAX_ATTEMPTS, "retries are bounded, not unbounded");
});

test("the attempt index lets the transaction re-read state on each retry", async () => {
  const seen: number[] = [];
  await withDatabaseConflictRetry(async (attempt) => {
    seen.push(attempt);
    if (attempt === 1) throw conflict("40001");
    return attempt;
  }, { sleep: async () => {} });
  assert.deepEqual(seen, [1, 2]);
});

// #945: deadlocks on platform-owned transactions used to fail the whole Job.
test("#945 the operation wrapper retries conflicts and returns the committed result", async () => {
  const conflicts: number[] = [];
  let calls = 0;
  const result = await withOperationConflictRetry("unit_probe", async (attempt) => {
    calls += 1;
    if (attempt < 2) throw conflict("40P01");
    return "committed";
  }, {
    sleep: async () => {},
    onConflict: (_error, attempt) => { conflicts.push(attempt); },
  });
  assert.equal(result, "committed");
  assert.equal(calls, 2);
  assert.deepEqual(conflicts, [1], "caller-visible conflicts still fire for extra context");
});

test("#945 the operation wrapper never retries a non-conflict error", async () => {
  let calls = 0;
  await assert.rejects(
    () => withOperationConflictRetry("unit_probe", async () => {
      calls += 1;
      throw conflict("23505");
    }, { sleep: async () => {} }),
    (error: unknown) => (error as { code?: string }).code === "23505",
  );
  assert.equal(calls, 1);
});

test("#945 exhaustion surfaces DATABASE_CONFLICT_EXHAUSTED, not a driver error", async () => {
  await assert.rejects(
    () => withOperationConflictRetry("unit_probe", async () => {
      throw conflict("40001");
    }, { sleep: async () => {} }),
    (error: unknown) => error instanceof DatabaseConflictExhaustedError
      && error.code === "DATABASE_CONFLICT_EXHAUSTED",
  );
});

test("#945 the Job-facing transaction entrances stay wrapped", () => {
  const core = readFileSync(new URL("./core.ts", import.meta.url), "utf8");
  const reconcile = readFileSync(new URL("./reconcile.ts", import.meta.url), "utf8");
  for (const [source, operation] of [
    [core, "preflight_deferred_side_effects"],
    [core, "create_job"],
    [core, "ensure_canvas_for_task"],
    [core, "recover_verify_terminal"],
    [reconcile, "close_orphan_job"],
  ]) {
    assert.ok(
      source.includes(`withOperationConflictRetry("${operation}"`),
      `${operation} must stay wrapped in the bounded database-conflict retry`,
    );
  }
  assert.doesNotMatch(core, /withOperationConflictRetry\("verify_terminal_recovery"/u);
  assert.doesNotMatch(reconcile, /withOperationConflictRetry\("reconcile_close_orphan_job"/u);
  // External IO is still forbidden inside these SQL retry callbacks.
  assert.doesNotMatch(core, /await sql\.begin\(\(tx\) => createJobInTransaction/u);
  assert.doesNotMatch(core, /return sql\.begin\(\(tx\) => ensureCanvasForTaskInTransaction/u);
});

test("#1314 冲突摘要只认可信 SQLSTATE，没有类别时只脱敏不臆测", () => {
  const raw = "deadlock detected (40P01; Process 123 waits for ShareLock on transaction 456; blocked by process 789)";
  const direct = Object.assign(new Error(raw), { code: "40P01" });
  const wrapped = new Error("DatabaseConflictExhaustedError", { cause: Object.assign(new Error(raw), { code: "40P01" }) });

  for (const [label, error] of [["直接错误", direct], ["包装错误", wrapped]] as const) {
    const message = sanitizeTerminalMessage(error.message, error);
    assert.match(message, /数据库冲突：死锁（40P01）/u, `${label} 必须归到稳定类别`);
    assert.doesNotMatch(message, /Process|transaction \d+|blocked by|PID/u, `${label} 不得保留内部标识`);
    assert.doesNotMatch(message, /未留下外部效果|可重试/u, `${label} 不得承诺无外部效果或可重试`);
  }

  // 明确非冲突 SQLSTATE + 含等待细节：保留原类别，只脱敏，不改报死锁。
  const nonConflict = Object.assign(new Error("duplicate key value violates unique constraint; Process 42 waits for ShareLock on transaction 99"), { code: "23505" });
  const nonConflictMessage = sanitizeTerminalMessage(nonConflict.message, nonConflict);
  assert.match(nonConflictMessage, /duplicate key value/u, "非冲突错误必须保留原文类别");
  assert.doesNotMatch(nonConflictMessage, /40P01|数据库冲突/u, "不得把非冲突 SQLSTATE 改报成死锁");
  assert.doesNotMatch(nonConflictMessage, /Process \d+|transaction \d+/u, "内部标识仍要脱敏");

  // 没有可信 code、只有等待细节：脱敏但不臆测类别。
  const noCode = new Error("waits for ShareLock on transaction 777; blocked by process 888");
  const noCodeMessage = sanitizeTerminalMessage(noCode.message, noCode);
  assert.doesNotMatch(noCodeMessage, /transaction \d+|process \d+/u);
  assert.doesNotMatch(noCodeMessage, /40P01|数据库冲突/u, "没有可信类别时不得捏造 40P01");

  // 无关错误原样返回。
  const other = new Error("plain failure");
  assert.equal(sanitizeTerminalMessage(other.message, other), other.message);

  // 摘要映射必须是显式白名单。
  assert.equal(databaseConflictSummary(Object.assign(new Error("x"), { code: "toString" })), null, "不得取继承属性当摘要");
  assert.equal(databaseConflictSummary(Object.assign(new Error("x"), { code: "40001" }))?.includes("40001"), true);
  assert.equal(databaseConflictSummary(Object.assign(new Error("x"), { code: "55P03" }))?.includes("55P03"), true);
});

test("#1951 conflict retry correlates Job/Attempt/Canvas context and unwraps cause SQLSTATE", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  assert.equal(conflictSqlstateLabel({ code: "XX000", cause: conflict("40P01") }), "40P01");
  assert.equal(conflictSqlstateLabel({ code: "23505" }), "unknown");

  let calls = 0;
  const result = await withOperationConflictRetry("ctx_probe", async () => {
    calls += 1;
    if (calls === 1) throw { code: "XX000", cause: conflict("55P03") };
    return "ok";
  }, {
    sleep: async () => {},
    context: { jobId: "job-1951", attemptId: "att-1951", canvasId: "canvas-1951" },
  });
  assert.equal(result, "ok");
  assert.equal(calls, 2);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0]?.[1], {
    operation: "ctx_probe",
    code: "55P03",
    attempt: 1,
    exhausted: false,
    jobId: "job-1951",
    attemptId: "att-1951",
    canvasId: "canvas-1951",
  });

  // Static contract guards for #1951 hot paths and canvas triggers.
  const attemptLease = readFileSync(new URL("./attempt-lease.ts", import.meta.url), "utf8");
  const toolActivity = readFileSync(new URL("./domains/job-lifecycle/tool-call-activity.ts", import.meta.url), "utf8");
  const gateway = readFileSync(new URL("./gateway.ts", import.meta.url), "utf8");
  const canvasUpdates = readFileSync(new URL("./canvas-updates.ts", import.meta.url), "utf8");
  const schema = readFileSync(new URL("../../../database/schema.sql", import.meta.url), "utf8");

  assert.match(attemptLease, /withOperationConflictRetry\(\s*"attempt_lease_renewal"/u);
  assert.match(toolActivity, /withOperationConflictRetry\(\s*"persist_runtime_activity"/u);
  assert.match(gateway, /withOperationConflictRetry\(\s*"gateway_usage_settlement"/u);
  assert.match(gateway, /withOperationConflictRetry\(\s*"gateway_no_external_usage_settlement"/u);
  assert.match(canvasUpdates, /ORDER BY id FOR NO KEY UPDATE NOWAIT/u);
  assert.match(canvasUpdates, /AND NOT cancel_requested FOR NO KEY UPDATE NOWAIT/u);

  const triggerMatch = schema.match(/CREATE OR REPLACE FUNCTION deepsonar_canvas_record_change[\s\S]*?CREATE TRIGGER canvas_nodes_revision_change/u);
  assert.ok(triggerMatch, "canvas revision trigger functions must exist");
  assert.doesNotMatch(triggerMatch[0], /PERFORM 1 FROM canvases WHERE id = [^;]+FOR UPDATE(?:\s+NOWAIT)?;/u,
    "canvas revision triggers must use FOR NO KEY UPDATE instead of FOR UPDATE to prevent 40P01 upgrades");
  assert.match(triggerMatch[0], /FOR NO KEY UPDATE NOWAIT;/u);
});
