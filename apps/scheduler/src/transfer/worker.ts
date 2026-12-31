/**
 * Transfer Worker：处理待导出任务，回收失去租约的导入和导出。
 */
import { sql } from "../db.js";
import { warnSwallowedError } from "../safe-error-log.js";
import { runExport } from "./export.js";
import { runPlatformExport } from "./platform.js";

export async function processExportRow(id: string, scope?: string): Promise<void> {
  const [row] = await sql`SELECT id, scope FROM data_exports WHERE id = ${id}`;
  if (!row) return;
  if ((row.scope as string) === "platform" || scope === "platform") {
    await runPlatformExport(id);
  } else {
    await runExport(id);
  }
}

export function startTransferWorker(): () => void {
  let reaping = false;
  let exporting = false;
  const reap = async () => {
    if (reaping) return;
    reaping = true;
    try {
      // 只结算失败，不自动重放导入。旧进程遗留的无租约中间态也没有有效认领者。
      await sql`UPDATE data_exports SET status = 'failed', error_code = 'LEASE_EXPIRED',
        error = '导出执行已中断，请重新导出。', finished_at = clock_timestamp(), lease_expires_at = null
        WHERE status IN ('collecting','packaging') AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())`;
      await sql`UPDATE data_imports SET status = 'failed', error_code = 'LEASE_EXPIRED',
        error = '导入执行已中断，请重新预览或应用。', finished_at = clock_timestamp(), lease_expires_at = null
        WHERE status IN ('validating','applying') AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())`;
    } catch (error) {
      warnSwallowedError("transfer", "reap_expired_leases", error);
    } finally {
      reaping = false;
    }
  };

  const exportPending = async () => {
    if (exporting) return;
    exporting = true;
    try {
      const pending = await sql`
        SELECT id, scope FROM data_exports
        WHERE status = 'pending'
        ORDER BY created_at ASC LIMIT 3`;
      for (const row of pending) {
        await processExportRow(row.id as string, row.scope as string);
      }
    } catch (error) {
      warnSwallowedError("transfer", "process_pending_exports", error);
    } finally {
      exporting = false;
    }
  };

  const tick = () => {
    void reap();
    void exportPending();
  };
  tick();
  const timer = setInterval(tick, 2000);
  return () => clearInterval(timer);
}
