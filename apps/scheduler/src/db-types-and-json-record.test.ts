import assert from "node:assert/strict";
import test from "node:test";
import type postgres from "postgres";
import { asSqlExecutor, type SqlExecutor } from "./db-types.js";
import {
  asJsonRecord,
  asJsonRecordOrNull,
  isJsonRecord,
  readNonNegativeInt,
  readStringField,
  readTrimmedString,
} from "./json-record.js";

test("asSqlExecutor 原样返回合法查询执行器引用且满足 SqlExecutor 兼容边界", () => {
  const fakeTx = Object.assign(
    (() => Promise.resolve([])) as unknown as postgres.TransactionSql,
    { json: (v: unknown) => v },
  );
  const narrowed = asSqlExecutor(fakeTx);
  assert.equal(narrowed, fakeTx);
  const executor: SqlExecutor = fakeTx;
  assert.equal(asSqlExecutor(executor), fakeTx);
});

test("isJsonRecord / asJsonRecord / asJsonRecordOrNull 严防 null、数组、Date 与二进制视图误判为对象", () => {
  const plain = { a: 1, nested: { ok: true } };
  assert.equal(isJsonRecord(plain), true);
  assert.equal(asJsonRecord(plain), plain);
  assert.equal(asJsonRecordOrNull(plain), plain);

  for (const invalid of [null, undefined, "text", 42, true, [], ["a"], new Date(), Buffer.from("x"), new Uint8Array(2)]) {
    assert.equal(isJsonRecord(invalid), false, `expected false for ${String(invalid)}`);
    assert.deepEqual(asJsonRecord(invalid), {});
    assert.equal(asJsonRecordOrNull(invalid), null);
  }
});

test("readTrimmedString 与 readStringField 正确区分去空白与保原样模式", () => {
  assert.equal(readTrimmedString("  2026-W52  "), "2026-W52");
  assert.equal(readTrimmedString("   "), null);
  assert.equal(readTrimmedString(""), null);
  assert.equal(readTrimmedString(123), null);
  assert.equal(readTrimmedString(null), null);

  const row = {
    code: "  err_1  ",
    blank: "   ",
    sig: " {\"review\":[]} ",
    num: 123,
  };
  assert.equal(readStringField(row, "code"), "err_1");
  assert.equal(readStringField(row, "blank"), null);
  assert.equal(readStringField(row, "missing"), null);
  assert.equal(readStringField(row, "num"), null);
  assert.equal(readStringField(null, "code"), null);
  assert.equal(readStringField(row, "sig", { trim: false }), " {\"review\":[]} ");
  assert.equal(readStringField({ empty: "" }, "empty", { trim: false }), null);
});

test("readNonNegativeInt 拒绝 NaN、Infinity、空串、对象并截断负数为 0", () => {
  assert.equal(readNonNegativeInt(5), 5);
  assert.equal(readNonNegativeInt(3.9), 3);
  assert.equal(readNonNegativeInt(" 42 "), 42);
  assert.equal(readNonNegativeInt(-7), 0);
  assert.equal(readNonNegativeInt("-3"), 0);
  assert.equal(readNonNegativeInt("0"), 0);

  for (const invalid of [null, undefined, "", "   ", "abc", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}, []]) {
    assert.equal(readNonNegativeInt(invalid), 0, `fallback 0 for ${String(invalid)}`);
    assert.equal(readNonNegativeInt(invalid, 1), 1, `custom fallback 1 for ${String(invalid)}`);
  }
});
