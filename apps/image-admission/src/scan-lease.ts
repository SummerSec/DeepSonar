import { once } from "node:events";
import type postgres from "postgres";

export type ClaimedScan = Record<string, unknown> & { scan_id: string; worker_id: string; lease_token: string; id: string };
export type ScanOutcome = { status: "succeeded"; result: Record<string, unknown> } | { status: "failed"; error: string; code?: string };
const leaseSeconds = 120;
export const heartbeatMs = leaseSeconds * 1000 / 3;

export class ScanLeaseExpired extends Error {
  readonly code = "SCAN_LEASE_EXPIRED";
  constructor(scanId: string, cause?: unknown) {
    super(`SCAN_LEASE_EXPIRED: ${scanId}`, { cause });
  }
}

export function leaseTimes(tx: postgres.TransactionSql) {
  return tx`heartbeat_at = clock_timestamp(),
    lease_expires_at = clock_timestamp() + ${leaseSeconds} * interval '1 second'`;
}

function ownsLease(tx: postgres.TransactionSql, row: ClaimedScan) {
  return tx`id = ${row.scan_id} AND runtime_image_version_id = ${row.id}
    AND worker_id = ${row.worker_id} AND lease_token = ${row.lease_token}
    AND status IN ('claimed', 'running') AND lease_expires_at > clock_timestamp()`;
}

export async function renewScan(tx: postgres.TransactionSql, row: ClaimedScan) {
  // 凭据检查只锁行、不改行时，UPDATE 等锁后不会重算过期时间。先等锁，再按实时时钟验租。
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SELECT id FROM runtime_image_scans WHERE id = ${row.scan_id} FOR UPDATE`;
  const updated = await tx`UPDATE runtime_image_scans SET status = 'running', ${leaseTimes(tx)}
    WHERE ${ownsLease(tx, row)}`;
  if (!updated.count) throw new ScanLeaseExpired(row.scan_id);
}

// 先锁住扫描，再写版本。等版本锁期间也可能过期，提交前用数据库实时时钟再次校验。
export async function settleScan(
  tx: postgres.TransactionSql,
  row: ClaimedScan,
  outcome: ScanOutcome,
  updateVersion?: (tx: postgres.TransactionSql) => Promise<void>,
) {
  const [owned] = await tx`SELECT id FROM runtime_image_scans WHERE ${ownsLease(tx, row)} FOR UPDATE`;
  if (!owned) throw new ScanLeaseExpired(row.scan_id);
  await updateVersion?.(tx);
  const result = outcome.status === "succeeded" ? tx`${tx.json(outcome.result as never)}`
    : outcome.code ? tx`result_json || ${tx.json({ error_code: outcome.code })}` : tx`result_json`;
  const updated = await tx`UPDATE runtime_image_scans SET status = ${outcome.status},
    result_json = ${result}, error = ${outcome.status === "failed" ? outcome.error : null},
    finished_at = clock_timestamp(), lease_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL
    WHERE ${ownsLease(tx, row)}`;
  if (!updated.count) throw new ScanLeaseExpired(row.scan_id);
}

export async function reapExpiredScans(tx: postgres.TransactionSql) {
  const versions = await tx<{ id: string }[]>`
    WITH reaped AS (
      UPDATE runtime_image_scans SET status = 'failed', error = 'SCAN_LEASE_EXPIRED',
        result_json = result_json || '{"error_code":"SCAN_LEASE_EXPIRED"}'::jsonb, finished_at = clock_timestamp(),
        lease_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL
      WHERE id IN (
        SELECT id FROM runtime_image_scans WHERE status IN ('claimed','running')
          AND (lease_expires_at <= now() OR (lease_expires_at IS NULL
            AND COALESCE(started_at, created_at) <= now() - ${leaseSeconds} * interval '1 second'))
        ORDER BY id FOR UPDATE SKIP LOCKED
      )
      RETURNING runtime_image_version_id
    )
    SELECT id FROM runtime_image_versions
    WHERE id IN (SELECT DISTINCT runtime_image_version_id FROM reaped) AND trust_status = 'scanning'
    ORDER BY id FOR UPDATE`;
  if (!versions.length) return;

  // 同一语句的快照仍能看到刚回收的在途行。锁定版本后另起语句复核，保留原隔离原因。
  await tx`UPDATE runtime_image_versions SET trust_status = 'quarantined', updated_at = clock_timestamp()
    WHERE id = ANY(${versions.map(v => v.id)}::uuid[]) AND trust_status = 'scanning'
      AND NOT EXISTS (
        SELECT 1 FROM runtime_image_scans s WHERE s.runtime_image_version_id = runtime_image_versions.id
          AND s.status IN ('queued','claimed','running')
      )`;
}

/** 续期串行执行；上一次仍无响应时停止扫描，不让挂起的数据库请求拖过租期。 */
export async function withScanHeartbeat<T>(scanId: string, renew: () => Promise<void>, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let pending: Promise<void> | undefined;
  const stop = (cause?: unknown) => controller.abort(new ScanLeaseExpired(scanId, cause));
  const timer = setInterval(() => {
    if (controller.signal.aborted) return;
    if (pending) return stop();
    pending = renew().catch(stop).finally(() => { pending = undefined; });
  }, heartbeatMs);
  try {
    return await run(controller.signal);
  } finally {
    if (pending && !controller.signal.aborted) await Promise.race([pending, once(controller.signal, "abort")]);
    clearInterval(timer);
    controller.signal.throwIfAborted();
  }
}
