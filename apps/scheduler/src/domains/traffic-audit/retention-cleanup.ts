import { config } from "../../config.js";
import { purgeExpiredTrafficEvidence } from "./store.js";

/** 单批清理的到期流量证据条数上限。 */
export const TRAFFIC_AUDIT_CLEANUP_BATCH_LIMIT = 200;
/** 单轮后台清理最多连续执行的批次数，避免长尾积压独占数据库与 I/O。 */
export const TRAFFIC_AUDIT_CLEANUP_MAX_BATCHES_PER_PASS = 20;

export interface TrafficAuditRetentionCleanupPassResult {
  batches: number;
  expiredCount: number;
  blobsDeleted: number;
  hasMore: boolean;
}

export interface TrafficAuditRetentionCleanupPassOptions {
  now?: Date;
  limit?: number;
  maxBatches?: number;
  actorId?: string;
  stopped?: () => boolean;
  purge?: (options: { now?: Date; limit?: number; actorId?: string }) => Promise<{
    expiredCount: number;
    blobsDeleted: number;
  }>;
}

/**
 * 执行一轮有界到期流量证据清理。
 * 连续按批推进直到当前无到期记录、达到单轮批次上限或收到停止信号。
 */
export async function runTrafficAuditRetentionCleanupPass(
  options: TrafficAuditRetentionCleanupPassOptions = {},
): Promise<TrafficAuditRetentionCleanupPassResult> {
  const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? TRAFFIC_AUDIT_CLEANUP_BATCH_LIMIT)));
  const maxBatches = Math.max(1, Math.trunc(options.maxBatches ?? TRAFFIC_AUDIT_CLEANUP_MAX_BATCHES_PER_PASS));
  const stopped = options.stopped ?? (() => false);
  const purge = options.purge ?? ((args) => purgeExpiredTrafficEvidence(args));
  const actorId = options.actorId ?? "retention_sweeper";

  let batches = 0;
  let expiredCount = 0;
  let blobsDeleted = 0;
  let hasMore = false;

  while (batches < maxBatches && !stopped()) {
    const batch = await purge({ now: options.now, limit, actorId });
    batches += 1;
    expiredCount += batch.expiredCount;
    blobsDeleted += batch.blobsDeleted;
    if (batch.expiredCount < limit) {
      hasMore = false;
      break;
    }
    hasMore = batches >= maxBatches;
  }

  return { batches, expiredCount, blobsDeleted, hasMore };
}

export interface StartTrafficAuditRetentionCleanupOptions {
  intervalSec?: number;
  runPass?: (stopped: () => boolean) => Promise<TrafficAuditRetentionCleanupPassResult>;
  log?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/**
 * 启动网络流量审计过期证据后台自动清理循环。
 * 默认按 `DEEPSONAR_TRAFFIC_AUDIT_CLEANUP_INTERVAL_SEC`（默认 3600 秒）运行；设为 0 时关闭。
 */
export function startTrafficAuditRetentionCleanup(
  options: StartTrafficAuditRetentionCleanupOptions = {},
): () => void {
  const intervalSec = options.intervalSec ?? config.trafficAudit.cleanupIntervalSec;
  if (intervalSec <= 0) {
    return () => {};
  }

  const runPass = options.runPass ?? ((stopped) => runTrafficAuditRetentionCleanupPass({ stopped }));
  const log = options.log ?? ((message) => console.log(message));
  const onError = options.onError ?? ((error) => console.error("[traffic-audit-cleanup]", error));

  let stopped = false;
  let running = false;

  const run = () => {
    if (stopped || running) return;
    running = true;
    void runPass(() => stopped)
      .then((result) => {
        if (result.expiredCount > 0 || result.blobsDeleted > 0) {
          log(
            `[traffic-audit-cleanup] expired=${result.expiredCount} blobs_deleted=${result.blobsDeleted} ` +
              `batches=${result.batches}${result.hasMore ? " has_more=true" : ""}`,
          );
        }
      })
      .catch((error) => {
        onError(error);
      })
      .finally(() => {
        running = false;
      });
  };

  run();
  const timer = setInterval(run, intervalSec * 1000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
