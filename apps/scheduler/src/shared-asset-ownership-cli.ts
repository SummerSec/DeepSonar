import { config } from "./config.js";
import { sql } from "./db.js";

try {
  if (config.runtime.agentMode === "real" && !config.runtime.openSandbox.kubernetes) {
    const { inspectSharedAssetsOrphanVolumes } = await import("./reconcile.js");
    const volumes = await inspectSharedAssetsOrphanVolumes();
    process.stdout.write(`${JSON.stringify(volumes, null, 2)}\n`);
  } else {
    console.error("共享资产卷归属核对必须在使用 Docker 的 real Scheduler 环境中执行。");
    process.exitCode = 1;
  }
} catch {
  console.error("共享资产卷归属核对失败。请检查 Scheduler 的数据库和运行时连接。");
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
