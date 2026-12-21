import { sql } from "../../db.js";
import { readClassification, saveClassification } from "./classification.js";
import { ASSET_INSPECTION_MAX_BYTES, ASSET_RULE_REVISION, inspectAsset, unknownAsset } from "./recognition.js";
import { withVerifiedAssetRead } from "./verified-read.js";
import type { AssetObservations } from "@deepsonar/shared-types";

async function observe(row: Record<string, unknown>, signal: AbortSignal): Promise<AssetObservations | undefined> {
  const size = Number(row.bytes);
  if (size > ASSET_INSPECTION_MAX_BYTES) return { ...unknownAsset(), evidence: "limit" };
  let observed: AssetObservations | undefined;
  await withVerifiedAssetRead({
    uri: String(row.blob_uri), size, sha256: String(row.content_sha256), operation: "backfill", signal,
  }, async (result) => {
    if ("prefix" in result) observed = await inspectAsset(result.prefix);
  });
  return observed;
}

// 只补算活跃资产的当前版本。用数据库原精度的时间游标，缺件不占住整批的队首。
export async function backfillAssetClassifications(signal: AbortSignal) {
  let cursor: { at: string; id: string } | undefined;
  let skipped = 0;
  while (!signal.aborted) {
    const after = cursor ? sql`AND (v.created_at,v.id) < (${cursor.at}::timestamptz,${cursor.id}::uuid)` : sql``;
    const rows: Record<string, unknown>[] = await sql`
      SELECT v.id, v.asset_id, v.content_sha256, v.bytes, v.created_at::text AS at, b.blob_uri
        FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id AND v.version=a.current_version
        JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256 AND b.bytes=v.bytes
        LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
       WHERE a.status='active' AND COALESCE(c.rule_revision,0)<${ASSET_RULE_REVISION} ${after}
       ORDER BY v.created_at DESC,v.id DESC LIMIT 16`;
    if (!rows.length) break;
    for (const row of rows) {
      if (signal.aborted) break;
      const id = String(row.id);
      cursor = { at: String(row.at), id };
      try {
        const observed = await observe(row, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        if (signal.aborted) break;
        if (!observed) { skipped++; continue; }
        await sql.begin(async (tx) => {
          const [live] = await tx`SELECT a.id FROM shared_assets a JOIN shared_asset_versions v
            ON v.asset_id=a.id AND v.version=a.current_version
            WHERE a.id=${String(row.asset_id)} AND a.status='active' AND v.id=${id}
              AND v.content_sha256=${String(row.content_sha256)} FOR UPDATE OF a`;
          if (!live || signal.aborted) return;
          await saveClassification(tx, id, { observed }, await readClassification(tx, id));
        });
      } catch {
        // 本条事务独立回滚。游标已前进，下一轮只重查仍待补算的版本。
        if (signal.aborted) break;
        skipped++;
      }
    }
  }
  return skipped;
}

// 维护门打开时执行一次。临时失败只重试未完成的条目，不阻塞服务启动或用户上传。
export function startAssetClassificationBackfill() {
  const controller = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  async function run(last: boolean) {
    try {
      const skipped = await backfillAssetClassifications(controller.signal);
      if (!skipped || controller.signal.aborted) return;
      console.warn("[共享资产] 本轮有 %d 个版本尚不能完成分类", skipped);
    } catch {
      if (controller.signal.aborted) return;
      console.warn("[共享资产] 存量分类暂不可用，现有文件仍可按名称查找");
    }
    if (!last) retry = setTimeout(() => void run(true), 30_000);
  }
  void run(false);
  return () => { controller.abort(); clearTimeout(retry); };
}
