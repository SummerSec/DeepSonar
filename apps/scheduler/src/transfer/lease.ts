import type { Row } from "postgres";
import { sql } from "../db.js";
import { warnSwallowedError } from "../safe-error-log.js";

export type TransferRow = Row & { id: string; scope: "project" | "platform"; status: string; attempts: number };
const leaseSeconds = 120;
const renew = sql`heartbeat_at = clock_timestamp(),
  lease_expires_at = clock_timestamp() + ${leaseSeconds} * interval '1 second'`;

// 每次认领递增 attempts。即使同一导入已被回收并重试，旧执行者也无法写回。
export function ownsLease(row: TransferRow) {
  return sql`id = ${row.id} AND attempts = ${row.attempts} AND lease_expires_at > clock_timestamp()`;
}

function heartbeat(table: "data_imports" | "data_exports", row: TransferRow) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const updated = await sql`UPDATE ${sql(table)} SET ${renew}
        WHERE ${ownsLease(row)} AND status IN ('validating','applying','collecting','packaging')`;
      if (!updated.count) clearInterval(timer);
    } catch (error) {
      warnSwallowedError("transfer", `renew_${table}_${row.id}`, error);
    } finally {
      busy = false;
    }
  }, leaseSeconds * 1000 / 3);
  return timer;
}

export function badStatus() {
  return Object.assign(new Error("导入状态已变化，请查看导入记录。"), { code: "BAD_STATUS" });
}

export async function readImport(id: string, scope: TransferRow["scope"]) {
  const [row] = await sql<TransferRow[]>`SELECT * FROM data_imports WHERE id = ${id} AND scope = ${scope}`;
  if (!row) throw Object.assign(new Error("找不到导入记录。"), { code: "NOT_FOUND" });
  return row;
}

export async function withImportLease<T>(
  row: TransferRow,
  mode: "merge_platform" | "merge_configuration" | "create_new" | null,
  run: (claim: TransferRow) => Promise<T>,
): Promise<T> {
  if (!["uploaded", "preview_ready", "failed"].includes(row.status)) throw badStatus();
  const status = mode ? "applying" : "validating";
  const [claim] = await sql<TransferRow[]>`
    UPDATE data_imports SET status = ${status}, mode = ${mode}, attempts = attempts + 1,
      claimed_at = clock_timestamp(), started_at = coalesce(started_at, now()), ${renew},
      finished_at = null, error = null, error_code = null
    WHERE id = ${row.id} AND scope = ${row.scope} AND attempts = ${row.attempts}
      AND status IN ('uploaded','preview_ready','failed') RETURNING *`;
  if (!claim) throw badStatus();
  const timer = heartbeat("data_imports", claim);
  try {
    return await run(claim);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : mode ? "APPLY_FAILED" : "PREVIEW_FAILED";
    try {
      await sql`UPDATE data_imports SET status = 'failed', error = ${message}, error_code = ${code},
        finished_at = clock_timestamp(), lease_expires_at = null
        WHERE ${ownsLease(claim)} AND status = ${status}`;
    } catch (writeError) {
      warnSwallowedError("transfer", "record_import_failure", writeError, { importId: claim.id, attempt: claim.attempts });
    }
    throw error;
  } finally {
    clearInterval(timer);
  }
}

export async function withExportLease(
  id: string, scope: TransferRow["scope"], run: (claim: TransferRow) => Promise<void>,
): Promise<void> {
  const [claim] = await sql<TransferRow[]>`
    UPDATE data_exports SET status = 'collecting', started_at = coalesce(started_at, now()),
      claimed_at = clock_timestamp(), ${renew}, attempts = attempts + 1
    WHERE id = ${id} AND scope = ${scope} AND status = 'pending' RETURNING *`;
  if (!claim) return;
  const timer = heartbeat("data_exports", claim);
  try {
    await run(claim);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "EXPORT_FAILED";
    try {
      await sql`UPDATE data_exports SET status = 'failed', error = ${message}, error_code = ${code},
        finished_at = clock_timestamp(), heartbeat_at = clock_timestamp(), lease_expires_at = null
        WHERE ${ownsLease(claim)} AND status IN ('collecting','packaging')`;
    } catch (writeError) {
      warnSwallowedError("transfer", "record_export_failure", writeError, { exportId: id, attempt: claim.attempts });
    }
  } finally {
    clearInterval(timer);
  }
}
