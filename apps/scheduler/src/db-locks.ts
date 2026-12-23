import type { TransactionSql } from "postgres";
import type { sql as rootSql } from "./db.js";

/**
 * 私有编译期品牌符号：仅 `lockCanvasInTransaction` 与 `withCanvasLock` 可在
 * 真实获取 `canvases FOR UPDATE` 排他锁后铸造 `CanvasLockedTx`，确保绕过
 * Canvas-first 锁序或在事务外直接裸写的代码在 `tsc --noEmit` 阶段直接失败。
 */
declare const CANVAS_LOCK_BRAND: unique symbol;

export type DbHandle = typeof rootSql;

/**
 * 能力类型（Capability-Typed）画布排他锁事务句柄。
 *
 * - 编译期：普通 `typeof sql` 或未锁画布的 `TransactionSql` 均无法赋值给本类型；
 * - 运行时：透明转发底层 PostgreSQL 事务句柄的全部模板查询及辅助方法，并暴露只读 `lockedCanvasId`。
 */
export type CanvasLockedTx = DbHandle & {
  readonly [CANVAS_LOCK_BRAND]: true;
  readonly lockedCanvasId: string;
};

/** 兼容真实 `typeof sql` 以及测试替身的事务开启接口。 */
export type CanvasLockDb =
  | Pick<DbHandle, "begin">
  | {
      begin<T>(cb: (tx: TransactionSql) => Promise<T> | T): Promise<T>;
    };

function brandCanvasLockedTx(tx: TransactionSql | DbHandle, canvasId: string): CanvasLockedTx {
  return new Proxy(tx as unknown as DbHandle, {
    get(target, prop, receiver) {
      if (prop === "lockedCanvasId") return canvasId;
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
      if (descriptor && !descriptor.configurable && !descriptor.writable) {
        return descriptor.value;
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as CanvasLockedTx;
}

/**
 * 在已有事务中按 Canvas-first 锁序对目标 `canvases` 行加排他锁（`FOR UPDATE`）。
 * 画布不存在或 ID 为空时返回 `null`，绝不铸造锁令牌。
 */
export async function lockCanvasInTransaction(
  tx: TransactionSql | DbHandle,
  canvasId: string,
): Promise<CanvasLockedTx | null> {
  const normalizedId = canvasId.trim();
  if (!normalizedId) return null;
  const query = tx as unknown as DbHandle;
  const [canvas] = await query`SELECT id FROM canvases WHERE id = ${normalizedId} FOR UPDATE`;
  if (!canvas) return null;
  return brandCanvasLockedTx(tx, String(canvas.id ?? normalizedId));
}

/**
 * 开启单个 PostgreSQL 事务并强制先锁 `canvases` 行（Canvas-first），
 * 随后以 `CanvasLockedTx` 执行回调 `fn` 原子提交或整体回滚。
 * 画布不存在或 ID 为空时返回 `null` 且绝不执行回调。
 */
export async function withCanvasLock<T>(
  db: CanvasLockDb,
  canvasId: string,
  fn: (tx: CanvasLockedTx) => Promise<T>,
): Promise<T | null> {
  const normalizedId = canvasId.trim();
  if (!normalizedId) return null;
  const runner = db as {
    begin: (cb: (tx: TransactionSql) => Promise<T | null>) => Promise<T | null>;
  };
  return runner.begin(async (rawTx) => {
    const lockedTx = await lockCanvasInTransaction(rawTx, normalizedId);
    if (!lockedTx) return null;
    return fn(lockedTx);
  });
}
