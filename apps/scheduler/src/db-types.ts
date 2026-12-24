/**
 * PostgreSQL 查询执行器与事务句柄收敛类型工具。
 *
 * 目的：
 * 1. `SqlExecutor` 同时兼容连接池 `sql`、`sql.begin(tx => ...)` 的 `TransactionSql` 与 `ReservedSql`，
 *    供纯查询/事务内函数直接声明参数类型，避免向调用方强索连接池 `typeof sql`。
 * 2. `asSqlExecutor(tx)` 在编译期限定输入必须是合法的 `postgres.js` 查询/事务句柄，
 *    收敛散落在各处的 `txRaw as unknown as typeof sql` 样板，杜绝任意 `unknown` 强转。
 */
import type postgres from "postgres";
import type { sql } from "./db.js";

/** 通用 PostgreSQL 查询执行器（兼容 `sql`、`TransactionSql` 与 `ReservedSql`）。 */
export type SqlExecutor = postgres.ISql;

/** 可安全桥接为 `typeof sql` 兼容执行器的合法 `postgres.js` 句柄联合类型。 */
export type SqlTransactionHandle =
  | typeof sql
  | postgres.TransactionSql
  | postgres.ReservedSql
  | postgres.ISql;

/**
 * 将 `postgres.js` 事务或查询句柄转为与既有 `typeof sql` 参数签名兼容的执行器。
 * 仅在单连接查询或已开启事务回调内透传，不得对事务句柄再次调用 `.begin()`。
 */
export function asSqlExecutor(tx: SqlTransactionHandle): typeof sql {
  return tx as unknown as typeof sql;
}
