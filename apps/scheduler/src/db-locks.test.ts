import assert from "node:assert/strict";
import test from "node:test";
import type { TransactionSql } from "postgres";
import type { sql } from "./db.js";
import { drainNonGateVerifies } from "./core.js";
import {
  lockCanvasInTransaction,
  withCanvasLock,
  type CanvasLockedTx,
} from "./db-locks.js";

function requireCanvasLock(tx: CanvasLockedTx): string {
  return tx.lockedCanvasId;
}

/**
 * 编译期能力类型锁令牌拦截校验（由 `tsc --noEmit` 强验证）：
 * 任何未经过 `withCanvasLock` / `lockCanvasInTransaction` 的句柄都必须编译失败。
 */
export function verifyCompileTimeCanvasLockGuards(
  rawDb: typeof sql,
  unlockedTx: TransactionSql,
  lockedTx: CanvasLockedTx,
): string {
  // @ts-expect-error 普通根连接 sql 未持有画布排他锁，不得传给要求 CanvasLockedTx 的写函数
  requireCanvasLock(rawDb);
  // @ts-expect-error 未锁 canvases 的原始 TransactionSql 不得传给要求 CanvasLockedTx 的写函数
  requireCanvasLock(unlockedTx);
  // @ts-expect-error 手工附加 lockedCanvasId 的对象缺少私有品牌符号，仍必须被编译期拒绝
  requireCanvasLock(Object.assign(rawDb, { lockedCanvasId: "forged-canvas" }));
  return requireCanvasLock(lockedTx);
}

interface RecordedSql {
  text: string;
  values: unknown[];
}

function createFakeDb(options: {
  canvasExists: boolean;
  onTxQuery?: (text: string, values: unknown[]) => unknown[] | Promise<unknown[]>;
}) {
  const txQueries: RecordedSql[] = [];
  let beginCount = 0;
  let committed = 0;
  let rolledBack = 0;
  let bareDbCalls = 0;

  const rawTxFn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    txQueries.push({ text, values });
    if (text === "SELECT id FROM canvases WHERE id = ? FOR UPDATE") {
      return Promise.resolve(options.canvasExists ? [{ id: values[0] }] : []);
    }
    if (options.onTxQuery) {
      return Promise.resolve(options.onTxQuery(text, values));
    }
    return Promise.resolve([]);
  };

  const fakeTx = Object.assign(rawTxFn, {
    json: (value: unknown) => ({ __json: value }),
  }) as unknown as TransactionSql;

  const bareDbFn = () => {
    bareDbCalls += 1;
    throw new Error("forbidden bare db write outside transaction");
  };

  const fakeDb = Object.assign(bareDbFn, {
    begin: async <T>(cb: (tx: TransactionSql) => Promise<T>): Promise<T> => {
      beginCount += 1;
      try {
        const result = await cb(fakeTx);
        committed += 1;
        return result;
      } catch (error) {
        rolledBack += 1;
        throw error;
      }
    },
    json: (value: unknown) => ({ __json: value }),
  }) as unknown as typeof sql;

  return {
    fakeDb,
    fakeTx,
    txQueries,
    stats: () => ({ beginCount, committed, rolledBack, bareDbCalls }),
  };
}

test("lockCanvasInTransaction 按 Canvas-first 锁序铸造令牌并在缺失或空 ID 时返回 null", async () => {
  const canvasId = "11111111-1111-4111-8111-111111111111";
  const present = createFakeDb({ canvasExists: true });
  const locked = await lockCanvasInTransaction(present.fakeTx, canvasId);
  assert.ok(locked);
  assert.equal(locked.lockedCanvasId, canvasId);
  assert.equal(requireCanvasLock(locked), canvasId);
  assert.deepEqual(locked.json({ ok: true }), { __json: { ok: true } });
  assert.equal(present.txQueries[0]?.text, "SELECT id FROM canvases WHERE id = ? FOR UPDATE");
  assert.deepEqual(present.txQueries[0]?.values, [canvasId]);

  const missing = createFakeDb({ canvasExists: false });
  assert.equal(await lockCanvasInTransaction(missing.fakeTx, canvasId), null);

  const blank = createFakeDb({ canvasExists: true });
  assert.equal(await lockCanvasInTransaction(blank.fakeTx, "   "), null);
  assert.equal(blank.txQueries.length, 0);

  // 冻结的事务句柄（不可配置且只读的方法属性）同样不得触发 Proxy invariant TypeError。
  const frozenFixture = createFakeDb({ canvasExists: true });
  Object.freeze(frozenFixture.fakeTx);
  const frozenLocked = await lockCanvasInTransaction(frozenFixture.fakeTx, canvasId);
  assert.ok(frozenLocked);
  assert.equal(frozenLocked.lockedCanvasId, canvasId);
  assert.deepEqual(frozenLocked.json({ frozen: true }), { __json: { frozen: true } });
});

test("withCanvasLock 在单事务内先锁 canvases 再执行回调，画布不存在时跳过回调", async () => {
  const canvasId = "22222222-2222-4222-8222-222222222222";
  const okFixture = createFakeDb({ canvasExists: true });
  const value = await withCanvasLock(okFixture.fakeDb, canvasId, async (tx) => {
    assert.equal(tx.lockedCanvasId, canvasId);
    await tx`UPDATE jobs SET error = 'test' WHERE canvas_id = ${canvasId}`;
    return "locked-ok";
  });
  assert.equal(value, "locked-ok");
  assert.deepEqual(
    okFixture.txQueries.map((q) => q.text),
    [
      "SELECT id FROM canvases WHERE id = ? FOR UPDATE",
      "UPDATE jobs SET error = 'test' WHERE canvas_id = ?",
    ],
  );
  assert.deepEqual(okFixture.stats(), { beginCount: 1, committed: 1, rolledBack: 0, bareDbCalls: 0 });

  const missingFixture = createFakeDb({ canvasExists: false });
  let callbackInvoked = false;
  const missingResult = await withCanvasLock(missingFixture.fakeDb, canvasId, async () => {
    callbackInvoked = true;
    return "unreachable";
  });
  assert.equal(missingResult, null);
  assert.equal(callbackInvoked, false);
  assert.deepEqual(missingFixture.stats(), { beginCount: 1, committed: 1, rolledBack: 0, bareDbCalls: 0 });
});

test("drainNonGateVerifies 在 withCanvasLock 单个事务内按 Canvas-first 锁序原子更新 jobs / canvas_nodes / findings 且零事务外裸写", async () => {
  const canvasId = "33333333-3333-4333-8333-333333333333";
  const jobId = "44444444-4444-4444-8444-444444444444";
  const findingId = "55555555-5555-4555-8555-555555555555";

  const fixture = createFakeDb({
    canvasExists: true,
    onTxQuery(text) {
      if (text.startsWith("UPDATE jobs j SET status = 'cancelled'")) {
        return [{ id: jobId, finding_id: findingId }];
      }
      // archiveTerminalSnapshot 首句查 jobs.agent_snapshot_json；返回空数组即可安全完成归档无副作用路径。
      if (text.includes("FROM jobs") && text.includes("agent_snapshot_json")) {
        return [];
      }
      return [];
    },
  });

  const result = await drainNonGateVerifies(fixture.fakeDb, canvasId, ["Critical", "HIGH"]);
  assert.deepEqual(result, { cancelled: 1 });
  assert.deepEqual(fixture.stats(), { beginCount: 1, committed: 1, rolledBack: 0, bareDbCalls: 0 });

  const texts = fixture.txQueries.map((q) => q.text);
  assert.equal(
    texts[0],
    "SELECT id FROM canvases WHERE id = ? FOR UPDATE",
    "第一条语句必须先锁 canvases 行（Canvas-first）",
  );
  const jobUpdateIdx = texts.findIndex((t) => t.startsWith("UPDATE jobs j SET status = 'cancelled'"));
  const jobNodeUpdateIdx = texts.findIndex((t) =>
    t.startsWith("UPDATE canvas_nodes SET status = 'cancelled'"),
  );
  const findingUpdateIdx = texts.findIndex((t) =>
    t.startsWith("UPDATE findings SET verify_status = 'pending'"),
  );
  const findingNodeUpdateIdx = texts.findIndex((t) =>
    t.startsWith("UPDATE canvas_nodes n SET status = 'open'"),
  );

  assert.equal(jobUpdateIdx, 1, "紧随 canvases 排他锁之后更新 jobs 状态");
  assert.ok(jobNodeUpdateIdx > jobUpdateIdx, "canvas_nodes (job/intent) 更新必须在同一事务内紧随 jobs 更新之后");
  assert.ok(findingUpdateIdx > jobNodeUpdateIdx, "findings.verify_status 回退必须在同一事务内完成");
  assert.ok(findingNodeUpdateIdx > findingUpdateIdx, "finding 节点 status 回退必须在同一事务内完成");
});

test("drainNonGateVerifies 事务内回退 findings 失败时整体回滚，画布不存在时返回 0", async () => {
  const canvasId = "66666666-6666-4666-8666-666666666666";
  const jobId = "77777777-7777-4777-8777-777777777777";
  const findingId = "88888888-8888-4888-8888-888888888888";

  const failing = createFakeDb({
    canvasExists: true,
    onTxQuery(text) {
      if (text.startsWith("UPDATE jobs j SET status = 'cancelled'")) {
        return [{ id: jobId, finding_id: findingId }];
      }
      if (text.startsWith("UPDATE findings SET verify_status = 'pending'")) {
        throw new Error("simulated finding update failure");
      }
      return [];
    },
  });

  await assert.rejects(
    drainNonGateVerifies(failing.fakeDb, canvasId, ["critical"]),
    /simulated finding update failure/,
  );
  assert.deepEqual(failing.stats(), { beginCount: 1, committed: 0, rolledBack: 1, bareDbCalls: 0 });

  const missing = createFakeDb({ canvasExists: false });
  assert.deepEqual(await drainNonGateVerifies(missing.fakeDb, canvasId, ["critical"]), { cancelled: 0 });
  assert.equal(missing.txQueries.length, 1);
  assert.deepEqual(missing.stats(), { beginCount: 1, committed: 1, rolledBack: 0, bareDbCalls: 0 });
});
